# run_bulk.jl -- bulk (non-spatial) driver for the B-cell model.
#
# Usage:
#   JULIA_NUM_THREADS=4 julia --project=<repo>/julia \
#       julia/tools/run_bulk.jl <config.json> <outdir>
#
# config.json keys: {name, n_founders, divCV, duration_h, seed,
#   screen (bool, default true), max_gens (default 12),
#   curves:{TLR:{SS:[[tmin,v],...],TC:[[tmin,v],...]},BCR:{...},NIK:{...}},
#   treatment:{name,start_h,targets:[[parameterName,multiplier],...]}}
# Curve times are minutes (absolute model time); values are linearly
# interpolated between points and held constant outside the point range.
#
# Method mirrors src/spatial.jl: one shared core setup (prepareForSim),
# founder steady states via findSSOfCell, hourly macro-steps, per-step
# threaded cell solves, serial division/death post-processing.
# Outputs in <outdir>: series.csv, events.csv, config.json (copy),
# timing.txt.  Core run artefacts go under <outdir> via SPATIAL_OUTDIR.

using Dates, Random, Statistics

const T_START_WALL = time()

# ---------------------------------------------------------------------------
# Tiny JSON parser (fixed schema; JSON3/JSON are not in this env -- checked:
# JSON3 absent from Project/Manifest, `using JSON3` fails under --project).
# Supports objects, arrays, strings (with escapes), numbers, true/false/null.
# ---------------------------------------------------------------------------
mutable struct BulkJSONParser
    chars::Vector{Char}
    i::Int
end
_bjp_skip(p::BulkJSONParser) = begin
    while p.i <= length(p.chars) && isspace(p.chars[p.i]); p.i += 1; end
end
function _bjp_string(p::BulkJSONParser)
    # p.i at opening quote
    p.i += 1
    out = IOBuffer()
    while p.i <= length(p.chars)
        c = p.chars[p.i]; p.i += 1
        if c == '"'
            return String(take!(out))
        elseif c == '\\'
            p.i > length(p.chars) && error("bad JSON escape")
            e = p.chars[p.i]; p.i += 1
            if e == '"'; print(out, '"')
            elseif e == '\\'; print(out, '\\')
            elseif e == '/'; print(out, '/')
            elseif e == 'b'; print(out, '\b')
            elseif e == 'f'; print(out, '\f')
            elseif e == 'n'; print(out, '\n')
            elseif e == 'r'; print(out, '\r')
            elseif e == 't'; print(out, '\t')
            elseif e == 'u'
                hex = join(p.chars[p.i:p.i + 3]); p.i += 4
                print(out, Char(parse(UInt32, hex; base = 16)))
            else
                error("unsupported JSON escape \\$e")
            end
        else
            print(out, c)
        end
    end
    error("unterminated JSON string")
end
function _bjp_value(p::BulkJSONParser)
    _bjp_skip(p)
    p.i > length(p.chars) && error("unexpected end of JSON")
    c = p.chars[p.i]
    if c == '{'
        p.i += 1
        d = Dict{String,Any}()
        _bjp_skip(p)
        if p.i <= length(p.chars) && p.chars[p.i] == '}'
            p.i += 1; return d
        end
        while true
            _bjp_skip(p); k = _bjp_string(p); _bjp_skip(p)
            (p.i <= length(p.chars) && p.chars[p.i] == ':') || error("expected ':' in JSON object")
            p.i += 1
            d[k] = _bjp_value(p)
            _bjp_skip(p)
            if p.i <= length(p.chars) && p.chars[p.i] == ','
                p.i += 1; continue
            elseif p.i <= length(p.chars) && p.chars[p.i] == '}'
                p.i += 1; return d
            else
                error("expected ',' or '}' in JSON object")
            end
        end
    elseif c == '['
        p.i += 1
        a = Any[]
        _bjp_skip(p)
        if p.i <= length(p.chars) && p.chars[p.i] == ']'
            p.i += 1; return a
        end
        while true
            push!(a, _bjp_value(p))
            _bjp_skip(p)
            if p.i <= length(p.chars) && p.chars[p.i] == ','
                p.i += 1; continue
            elseif p.i <= length(p.chars) && p.chars[p.i] == ']'
                p.i += 1; return a
            else
                error("expected ',' or ']' in JSON array")
            end
        end
    elseif c == '"'
        return _bjp_string(p)
    elseif c == 't'
        startswith(join(p.chars[p.i:min(end, p.i + 3)]), "true") || error("bad JSON literal")
        p.i += 4; return true
    elseif c == 'f'
        startswith(join(p.chars[p.i:min(end, p.i + 4)]), "false") || error("bad JSON literal")
        p.i += 5; return false
    elseif c == 'n'
        startswith(join(p.chars[p.i:min(end, p.i + 3)]), "null") || error("bad JSON literal")
        p.i += 4; return nothing
    else
        j = p.i
        while j <= length(p.chars) && p.chars[j] in "-+0123456789.eE"; j += 1; end
        j == p.i && error("bad JSON value at char $(p.i)")
        v = parse(Float64, join(p.chars[p.i:j - 1])); p.i = j; return v
    end
end
function bulk_parse_json_file(path)
    p = BulkJSONParser(collect(read(path, String)), 1)
    v = _bjp_value(p)
    _bjp_skip(p)
    p.i <= length(p.chars) && error("trailing characters in JSON config")
    return v
end

_bcfg_f(x, dflt) = x isa Real ? Float64(x) :
                     (x isa AbstractString && !isnothing(tryparse(Float64, x)) ? parse(Float64, x) : dflt)
_bcfg_i(x, dflt) = x isa Real ? round(Int, Float64(x)) : dflt
_bcfg_b(x, dflt) = x isa Bool ? x :
                     (x isa AbstractString ? lowercase(strip(x)) in ("true", "1", "yes") : dflt)

# Linear-interpolation curve closure, constant outside the point range.
function bulk_make_curve(pts::Vector{Vector{Float64}})
    isempty(pts) && return (t -> 0.0)
    order = sortperm([p[1] for p in pts])
    ts = Float64[pts[k][1] for k in order]
    vs = Float64[pts[k][2] for k in order]
    return function (t)
        t <= ts[1] && return vs[1]
        t >= ts[end] && return vs[end]
        for k in 1:(length(ts) - 1)
            if ts[k] <= t <= ts[k + 1]
                ts[k + 1] == ts[k] && return vs[k + 1]
                f = (t - ts[k]) / (ts[k + 1] - ts[k])
                return vs[k] + f * (vs[k + 1] - vs[k])
            end
        end
        return vs[end]
    end
end
function bulk_curve_points(curves, sig::AbstractString, phase::AbstractString)
    pts = Vector{Vector{Float64}}()
    curves isa AbstractDict || return pts
    d = get(curves, sig, nothing)
    d isa AbstractDict || return pts
    raw = get(d, phase, nothing)
    if raw isa AbstractDict
        raw = get(raw, "points", nothing)
    end
    raw isa AbstractVector || return pts
    for p in raw
        if p isa AbstractVector && length(p) >= 2
            push!(pts, [_bcfg_f(p[1], 0.0), _bcfg_f(p[2], 0.0)])
        end
    end
    return pts
end

# ---------------- arguments / config ----------------
length(ARGS) >= 2 || error("usage: run_bulk.jl <config.json> <outdir>")
const CONFIG_IN = abspath(ARGS[1])
const OUTDIR = abspath(ARGS[2])
mkpath(OUTDIR)
const CFG_RAW = bulk_parse_json_file(CONFIG_IN)
CFG_RAW isa AbstractDict || error("config JSON must be an object")
cfgget(k, dflt = nothing) = get(CFG_RAW, k, dflt)
const CFG_STEP_MIN = _bcfg_f(cfgget("step_min", 60.0), 60.0)
const BULK_DT_MIN = CFG_STEP_MIN > 0 ? CFG_STEP_MIN : 60.0
const CFG_PRE_SIM_TIME_MIN = _bcfg_f(cfgget("pre_sim_time_min", 60.0 * 24.0), 60.0 * 24.0)
const CFG_RNG_MODE = lowercase(String(cfgget("rng_mode", "legacy")))
const CFG_DRAW_MODE = lowercase(String(cfgget("param_draw_mode", "all")))
const CFG_INIT_CONDS = cfgget("initial_conditions", nothing)
# The packaged default B-cell conditions force MYD88 self-activation to 0.
# Imported/published models keep their own parameter files unless explicitly disabled.
const CFG_ZERO_MYD88 = _bcfg_b(cfgget("zero_myd88", true), true)

const CFG_NAME = String(string(cfgget("name", "bulk")))
const CFG_NFOUNDERS = _bcfg_i(cfgget("n_founders", cfgget("nFounders", 1)), 1)
const CFG_DIVCV = _bcfg_f(cfgget("divCV", 0.072), 0.072)
# With divCV=0 both daughters are identical.  In the well-mixed bulk model
# they remain identical for the rest of the run, so simulate one representative
# daughter per lineage and weight counts/means/SDs by represented cells.
const FOLD_BULK_DIV = CFG_DIVCV == 0.0
const CFG_DURATION_H = _bcfg_f(cfgget("duration_h", 24.0), 24.0)
const CFG_SEED = _bcfg_i(cfgget("seed", 123), 123)
const CFG_SCREEN = _bcfg_b(cfgget("screen", true), true)
const CFG_STORE_ALL = _bcfg_b(cfgget("store_all_species", false), false)
const CFG_STORE_SPECIES = cfgget("store_species", nothing)  # vector of species names or nothing
const CFG_MAX_GENS = _bcfg_i(cfgget("max_gens", cfgget("maxGens", 12)), 12)
const CFG_CURVES = cfgget("curves", Dict{String,Any}())
const CFG_SIGNAL_PARAMS = cfgget("signal_parameters", Dict{String,Any}())
const TREAT_RAW = cfgget("treatment", nothing)
const CFG_TREAT_NAME = (TREAT_RAW isa AbstractDict && haskey(TREAT_RAW, "name")) ? String(string(TREAT_RAW["name"])) : "none"
const CFG_TREAT_START_H = (TREAT_RAW isa AbstractDict) ? _bcfg_f(get(TREAT_RAW, "start_h", 0.0), 0.0) : 0.0
const CFG_TREAT_START_MIN = CFG_TREAT_START_H * 60.0
const CFG_TREAT_TARGETS = Tuple{String,Float64}[]  # filled below (before core include, plain data)
if TREAT_RAW isa AbstractDict
    for tg in get(TREAT_RAW, "targets", Any[])
        if tg isa AbstractVector && length(tg) >= 2
            push!(CFG_TREAT_TARGETS, (String(string(tg[1])), _bcfg_f(tg[2], 1.0)))
        end
    end
end

# Mutations: parameter multipliers applied from founder creation (after screening).
const CFG_MUTATIONS = Tuple{String,Float64}[]
for tg in cfgget("mutations", Any[])
    if tg isa AbstractVector && length(tg) >= 2
        push!(CFG_MUTATIONS, (String(string(tg[1])), _bcfg_f(tg[2], 1.0)))
    end
end
# Custom model staging (env read by core_setup at include/prepare time).
const CFG_MODEL_MODULES_DIR = cfgget("model_modules_dir", nothing)
const CFG_MODEL_MODULES = cfgget("model_modules", nothing)
const CFG_MODEL_LINKING = cfgget("model_linking", nothing)

# Copy of input config to outdir/config.json (guard identical path).
_dst_cfg = joinpath(OUTDIR, "config.json")
abspath(_dst_cfg) != CONFIG_IN && cp(CONFIG_IN, _dst_cfg; force = true)

println("bulk run: name=$CFG_NAME n_founders=$CFG_NFOUNDERS duration_h=$(CFG_DURATION_H) " *
        "divCV=$CFG_DIVCV seed=$CFG_SEED screen=$CFG_SCREEN max_gens=$CFG_MAX_GENS " *
        "threads=$(Threads.nthreads()) treatment=$CFG_TREAT_NAME start_h=$CFG_TREAT_START_H")
flush(stdout)

# ---------------- core setup (confined to OUTDIR) ----------------
CFG_MODEL_MODULES_DIR !== nothing && (ENV["BCELL_MODEL_MODULES_DIR"] = String(CFG_MODEL_MODULES_DIR))
CFG_MODEL_MODULES !== nothing && (ENV["BCELL_MODEL_MODULES"] = join([String(s) for s in CFG_MODEL_MODULES], ","))
CFG_MODEL_LINKING !== nothing && (ENV["BCELL_MODEL_LINKING"] = String(CFG_MODEL_LINKING))
ENV["SPATIAL_OUTDIR"] = OUTDIR
cd(OUTDIR)
include(joinpath(@__DIR__, "..", "core_setup.jl"))
if CFG_SIGNAL_PARAMS isa AbstractDict
    for (sig, pname) in CFG_SIGNAL_PARAMS
        tdParamDict[String(sig)] = String(pname)
    end
end
global maxGens = CFG_MAX_GENS          # spatial override pattern
global maxTimeTC = CFG_DURATION_H * 60.0
global preSimTime = CFG_PRE_SIM_TIME_MIN
global divCV = CFG_DIVCV
# APP-COPY PATCH: optional custom callbacks (switch/division/death) from the web app custom-model editor.
global CBK_HAS_DIVISION = false
const CBK_CUSTOM = haskey(ENV, "BCELL_CALLBACKS_FILE") && isfile(get(ENV, "BCELL_CALLBACKS_FILE", ""))
if CBK_CUSTOM
    include(ENV["BCELL_CALLBACKS_FILE"])
    println("custom callbacks loaded: ", get(ENV, "BCELL_CALLBACKS_FILE", ""))
    flush(stdout)
end
# APP-COPY PATCH: extra cell-death callbacks (e.g. pMLKL) imported from notebook sheets.
if !isdefined(@__MODULE__, :CBK_EXTRA_DEATHS)
    global CBK_EXTRA_DEATHS = Tuple{Function,Function}[]
end
const CBK_EXTRA_DEATH_CBS = Tuple(ContinuousCallback(c, a, nothing, save_positions = (false, false)) for (c, a) in CBK_EXTRA_DEATHS)
_cbset(parts...) = CallbackSet(parts..., CBK_EXTRA_DEATH_CBS...)
prepareForSim(SimName, ["bulk"], [["k1_MYD88SELFACTIVATION-TLR"]], [[0.0]])
# Optional manual initial-condition overrides for imported paper models (all
# unspecified species become zero; values are matched by species name).
if CFG_INIT_CONDS isa AbstractDict
    fill!(InitConds, 0.0)
    for (nm, val) in CFG_INIT_CONDS
        j = findfirst(==(String(nm)), syms)
        j === nothing || (InitConds[j] = _bcfg_f(val, 0.0))
    end
    println("Applied custom initial_conditions for ", length(CFG_INIT_CONDS), " species")
end
const TC_ALG = make_strategyA_solver(tcSolverAlg; autodiff = useAutodiff)
const HAS_CC_BULK = indexOfRb !== nothing && indexOfCdh1 !== nothing && indexOfCPARP !== nothing &&
                    indexOfMass !== nothing && indexOfFateSwitch !== nothing &&
                    indexOfSwitch !== nothing && indexOfNewSwitch !== nothing

# Verified core_setup globals (prepareForSim): indexOfRb, indexOfE2FRb,
# indexOfpE2FRb, indexOfHypoPRb, indexOfSwitch, indexOfCdh1, indexOfFateSwitch,
# indexOfCPARP, indexOfMass, indexOfGM, indexOfIRF4, indexOfAID, indexOfBlimp1,
# indexOfPax5, indexOfBcl6, indexOfBcl2t, indexOfBclxLt, indexOfMcl1t,
# indexOfLigand, indexOfNIK, indexOfNewSwitch.  No indexOfcMyc etc. globals
# exist, so mean-species indexes are looked up in `syms` (as spatial.jl).
const KEY_SPECIES_BULK = CFG_STORE_ALL ? String.(collect(syms)) : (CFG_STORE_SPECIES === nothing ? ["cMyc", "Bcl2c", "BclxL", "Mcl1", "RelAnp50n", "cRelnp50n", "RelBnp52n", "CPARP"] : [String(s) for s in CFG_STORE_SPECIES])
const KEY_IDX_BULK = Dict(s => findfirst(==(s), syms) for s in KEY_SPECIES_BULK)
# Full-model population mean ± SD series for on-demand diagram concentration/flux plots.
const ALL_SPECIES_BULK = String.(collect(syms))
const ALL_IDX_BULK = [findfirst(==(s), syms) for s in ALL_SPECIES_BULK]
for s in KEY_SPECIES_BULK
    KEY_IDX_BULK[s] === nothing && println("WARNING: species $s not in syms; mean_$s will be NaN")
end
const IDX_CYTO_BULK = findfirst(==("cCytoC"), syms)
const IDX_SMAC_BULK = findfirst(==("cSmac"), syms)
# Cell-cycle marker species recorded per cell into cell_markers.csv for birth-synchronised
# marker trajectory plots and better bulk cell-cycle phase detection.
const MARKER_NAMES_BULK = ("Cdh1", "cycA", "cycE", "cycB", "cycD", "Mass")
const MARKER_IDX_BULK = [findfirst(==(m), syms) for m in MARKER_NAMES_BULK]

# Spatial setup pattern: basal fixed values in the shared initial conditions.
indexOfBcl2t !== nothing && (InitConds[indexOfBcl2t] = 277.0)
indexOfBclxLt !== nothing && (InitConds[indexOfBclxLt] = 277.0)
indexOfMcl1t !== nothing && (InitConds[indexOfMcl1t] = 277.0)
indexOfLigand !== nothing && (InitConds[indexOfLigand] = 0.0)

# ---------------- input curves (TLR/BCR/NIK + any imported extra signals) ----------------
const SS_SIG = Dict{String,Any}()
const TC_SIG = Dict{String,Any}()
for sig in ("TLR", "BCR", "NIK")
    SS_SIG[sig] = bulk_make_curve(bulk_curve_points(CFG_CURVES, sig, "SS"))
    TC_SIG[sig] = bulk_make_curve(bulk_curve_points(CFG_CURVES, sig, "TC"))
end
if CFG_CURVES isa AbstractDict
    for sig in keys(CFG_CURVES)
        sname = String(sig)
        haskey(SS_SIG, sname) && continue
        SS_SIG[sname] = bulk_make_curve(bulk_curve_points(CFG_CURVES, sname, "SS"))
        TC_SIG[sname] = bulk_make_curve(bulk_curve_points(CFG_CURVES, sname, "TC"))
    end
end
for sig in keys(tdParamDict)
    sname = String(sig)
    haskey(SS_SIG, sname) || (SS_SIG[sname] = (t -> 0.0))
    haskey(TC_SIG, sname) || (TC_SIG[sname] = (t -> 0.0))
end
const SS_TLR = SS_SIG["TLR"]
const SS_BCR = SS_SIG["BCR"]
const SS_NIK = SS_SIG["NIK"]
const TC_TLR = TC_SIG["TLR"]
const TC_BCR = TC_SIG["BCR"]
const TC_NIK = TC_SIG["NIK"]
const TC_DICT = TC_SIG
# SS phase uses SS curves via inputFuncDict (findSSOfCell packs from it);
# restored to TC closures after all founder SS solves below.
for (sig, fn) in SS_SIG
    inputFuncDict[sig] = fn
end

# ---------------- callbacks ----------------
# Continuous core callbacks. NOTE (deviation forced by macro-stepping, same
# fix as spatial.jl's spatial_callbacks): core affectCdh! guards on
# integrator.sol.prob.tspan[1], which in an hourly macro-step is the step
# start, so it would suppress every Cdh1 crossing. The Cdh1 affect below
# therefore replicates core affectCdh! verbatim except the guard uses the
# cell's birth time (closure), constructed once per cell at birth and reused
# for that cell's hourly steps. Rb/CPARP callbacks are the core functions.
const CB_NODIV_BULK = HAS_CC_BULK ? _cbset(
    ContinuousCallback(condition, affect!, affectNeg!, save_positions = (false, false)),
    ContinuousCallback(conditionCPARP, affectCPARP!, nothing, save_positions = (false, false))) : CallbackSet()
function bulk_callbacks(tbirth::Float64, allow_division::Bool)
    HAS_CC_BULK || return CallbackSet()
    allow_division || return CB_NODIV_BULK
    cbRb = ContinuousCallback(condition, affect!, affectNeg!, save_positions = (false, false))
    affectCdh_bulk = function (integrator)
        if (integrator.t - tbirth) < 60.0
            return
        end
        if integrator.u[indexOfMass] < 1.0
            integrator.uprev[indexOfNewSwitch] = 0
            integrator.u[indexOfNewSwitch] = 0
            auto_dt_reset!(integrator)
        else
            integrator.uprev[indexOfNewSwitch] = 1
            integrator.u[indexOfNewSwitch] = 1
            integrator.uprev[indexOfFateSwitch] = 1
            integrator.u[indexOfFateSwitch] = 1
            terminate!(integrator)
        end
    end
    # APP-COPY PATCH: custom division callback (if supplied) replaces the internal closure, keeping the 60-min birth guard.
    affectCdh_use = CBK_HAS_DIVISION ? function (integrator)
        (integrator.t - tbirth) < 60.0 && return
        affectCdh!(integrator)
    end : affectCdh_bulk
    cbCdh = ContinuousCallback(conditionCdh, affectCdh_use, nothing, save_positions = (false, false))
    cbCPARP = ContinuousCallback(conditionCPARP, affectCPARP!, nothing, save_positions = (false, false))
    return _cbset(cbRb, cbCdh, cbCPARP)
end

# ---------------- founder parameter draws ----------------
# Julia 1.8's Random.randn tail branch uses log(u); Julia 1.13 changed the
# unlikely-branch transform to log1p(-u). Raw uniforms are identical, but the
# rare >3.65-sigma draws differ (e.g. 2 of 1175 draws at seed 123), which matters
# for published-output reproduction. Port the Julia 1.8 tail transform exactly.
@inline function bulk_randn_julia18(rng::AbstractRNG)
    r = rand(rng, Random.UInt52())
    rabs = Int64(r >> 1)
    idx = rabs & 0xFF
    x = ifelse(r % Bool, -rabs, rabs) * Random.wi[idx + 1]
    rabs < Random.ki[idx + 1] && return x
    return bulk_randn_julia18_unlikely(rng, idx, rabs, x)
end
@noinline function bulk_randn_julia18_unlikely(rng, idx, rabs, x)
    if idx == 0
        while true
            xx = -Random.ziggurat_nor_inv_r * log(rand(rng))
            yy = -log(rand(rng))
            yy + yy > xx * xx &&
                return (rabs >> 8) % Bool ? -Random.ziggurat_nor_r - xx : Random.ziggurat_nor_r + xx
        end
    elseif (Random.fi[idx] - Random.fi[idx + 1]) * rand(rng) + Random.fi[idx + 1] < exp(-0.5 * x * x)
        return x
    else
        return bulk_randn_julia18(rng)
    end
end
function bulk_param_draws(seed::Integer, dims...)
    if CFG_RNG_MODE in ("julia18", "xoshiro")
        Random.seed!(Int(seed))
        rng = Random.default_rng()
        A = Array{Float64}(undef, dims...)
        for k in eachindex(A)
            while true
                x = 1.0 + preCV * bulk_randn_julia18(rng)
                if x > 0.0
                    A[k] = x
                    break
                end
            end
        end
        return A
    elseif CFG_RNG_MODE == "default"
        Random.seed!(Int(seed))
        d = Truncated(Normal(1.0, preCV), 0.0, Inf)
        return rand(d, dims...)
    end
    return legacy_truncated_normal(legacy_mersenne_twister(seed), 1.0, preCV, 0.0, Inf, dims...)
end
const MYD88_IDX = findfirst(==("k1_MYD88SELFACTIVATION-TLR"), parameterNameList)
# Mutated parameters are NOT distributed across founders (mutation multiplier applies to the
# base value for every founder). The mutated multiplier itself is applied later per founder.
const MUTATED_PNAMES = Set{String}([String(m[1]) for m in CFG_MUTATIONS])
isempty(MUTATED_PNAMES) || println("mutated parameters excluded from founder distribution: ", join(sort(collect(MUTATED_PNAMES)), ", ")); flush(stdout)
const DIST_IDX = begin
    v = Int[]
    _include_mut = get(ENV, "BCELL_DISTRIBUTE_MUTATED", "0") == "1"
    for (pname, distbool) in distributeDict
        distbool == 1 || continue
        if !_include_mut && String(pname) in MUTATED_PNAMES
            continue  # packaged TF7 sheet excludes mutated params from founder draws
        end
        j = findfirst(==(pname), parameterNameList)
        j !== nothing && push!(v, j)
    end
    sort!(v)  # preserve combined-parameter CSV order (needed for sequential distributed-only draws)
    v
end
const _DISTRIBUTED_ONLY_DRAWS = CFG_DRAW_MODE in ("distributed", "distributed_only")
const PARAM_DRAW_DIM1 = _DISTRIBUTED_ONLY_DRAWS ? length(DIST_IDX) : length(paramVals)
function _bulk_parse_founder_draws(raw)
    raw isa AbstractVector || error("founder_draws must be a 2D JSON array")
    nrows = length(raw)
    ncols = nrows == 0 ? 0 : (raw[1] isa AbstractVector ? length(raw[1]) : 0)
    M = Matrix{Float64}(undef, nrows, ncols)
    for i in 1:nrows
        row = raw[i]
        (row isa AbstractVector && length(row) == ncols) ||
            error("founder_draws row $i must have $ncols values")
        for j in 1:ncols
            v = _bcfg_f(row[j], NaN)
            isfinite(v) || error("founder_draws[$i,$j] is not numeric")
            M[i, j] = v
        end
    end
    return M
end
const CFG_FOUNDER_DRAWS_RAW = cfgget("founder_draws", nothing)
const PARAM_DISTRIBUTIONS = if CFG_FOUNDER_DRAWS_RAW === nothing
    bulk_param_draws(CFG_SEED, PARAM_DRAW_DIM1, CFG_NFOUNDERS)
else
    _M = _bulk_parse_founder_draws(CFG_FOUNDER_DRAWS_RAW)
    size(_M) == (PARAM_DRAW_DIM1, CFG_NFOUNDERS) ||
        error("founder_draws must have size $(PARAM_DRAW_DIM1) x $(CFG_NFOUNDERS); got $(size(_M))")
    _M
end
function _param_name_candidates(s::String)
    cands = String[]
    j = findlast('-', s)
    j === nothing && return cands
    base = s[1:prevind(s, j)]
    suf = s[nextind(s, j):end]
    sufs = String[suf]
    endswith(suf, "-new") ? push!(sufs, chop(suf; tail=4)) : push!(sufs, suf * "-new")
    bases = String[base]
    endswith(base, "_old") ? push!(bases, chop(base; tail=4)) : push!(bases, base * "_old")
    endswith(base, "_new") ? push!(bases, chop(base; tail=4)) : push!(bases, base * "_new")
    for sf in sufs, bs in bases
        cand = bs * "-" * sf
        cand == s || push!(cands, cand)
    end
    return cands
end
function find_param_index(name)
    s = String(name)
    j = findfirst(==(s), parameterNameList)
    j !== nothing && return j
    # tolerate a preset/legacy name without its "-module" suffix when unique
    hits = findall(x -> startswith(x, s * "-"), parameterNameList)
    length(hits) == 1 && return hits[1]
    # legacy module/parameter aliases (e.g. k1_81-apoptosis -> k1_81_old-apoptosis-new)
    for cand in _param_name_candidates(s)
        jj = findfirst(==(cand), parameterNameList)
        if jj !== nothing
            println("parameter alias: $s -> $cand")
            return jj
        end
    end
    return nothing
end
const TREAT_IDX = begin
    v = Tuple{Int,Float64}[]
    for (pname, mult) in CFG_TREAT_TARGETS
        j = find_param_index(pname)
        if j === nothing
            println("WARNING: treatment target parameter not found: $pname (skipped)")
        elseif !(paramVals[j] isa Real)
            println("WARNING: treatment target parameter is not numeric: $pname (skipped)")
        else
            push!(v, (j, mult))
        end
    end
    v
end
const MUT_IDX = begin
    v = Tuple{Int,Float64}[]
    for (pname, mult) in CFG_MUTATIONS
        j = find_param_index(pname)
        if j === nothing
            println("WARNING: mutation parameter not found: $pname (skipped)")
        elseif !(paramVals[j] isa Real)
            println("WARNING: mutation parameter is not numeric: $pname (skipped)")
        else
            push!(v, (j, mult))
        end
    end
    v
end
isempty(CFG_MUTATIONS) || println("MUTATIONS APPLIED: ", join(["$p x$m" for (p, m) in CFG_MUTATIONS], ", "))

function bulk_founder_base_params(i::Int, attempt::Int)
    pv = deepcopy(paramVals)
    if CFG_ZERO_MYD88 && MYD88_IDX !== nothing && pv[MYD88_IDX] isa Real
        pv[MYD88_IDX] = pv[MYD88_IDX] * 0.0
    end
    mults = attempt == 1 ? view(PARAM_DISTRIBUTIONS, :, i) :
            bulk_param_draws(hash((CFG_SEED, i, attempt + 1)), PARAM_DRAW_DIM1)
    for (di, j) in enumerate(DIST_IDX)
        mult = _DISTRIBUTED_ONLY_DRAWS ? mults[di] : mults[j]
        pv[j] isa Real && (pv[j] = pv[j] * mult)
    end
    return pv
end
function bulk_apply_treatment!(pv)
    for (j, mult) in TREAT_IDX
        pv[j] isa Real && (pv[j] = pv[j] * mult)
    end
    return pv
end

mutable struct BCell
    id::Int; founder::Int; gen::Int; parent::Int
    y::Vector{Float64}
    params::Vector{Any}
    alive::Bool; tbirth::Float64; tdeath::Float64; tcur::Float64; cause::String
    cb::Any
    treated::Bool
    represented::Int64
end
mutable struct BulkScreenCell
    y::Vector{Float64}; tb::Float64; gen::Int; cb::Any; id::Int
end

# Autonomous-proliferation screen (like spatial autonomous_draw, but with the
# continuous bulk callbacks above): base draw, NO stimulus (TLR/BCR zero via
# core zeroFunc, NIK constant 0.75 via core nikOffFunc), hourly macro-steps
# for min(144h, duration). Sustained = >=4 divisions OR generation >=4.
function bulk_autonomous_draw(pv_base, i::Int)
    HAS_CC_BULK || return false
    y0 = findSSOfCell(InitConds, false, preSimTime, distributeDict, pv_base, parameterNameList, i)
    y0 = reset_birth_apoptosis!(y0)
    local_dict = Dict("TLR" => zeroFunc, "BCR" => zeroFunc, "NIK" => nikOffFunc)
    for sig in keys(tdParamDict)
        sname = String(sig)
        haskey(local_dict, sname) || (local_dict[sname] = zeroFunc)
    end
    typed = pack_typed_params(pv_base, parameterNameList, odeMetaTC.td_indices, tdParamDict, local_dict)
    lin = BulkScreenCell[BulkScreenCell(Float64.(vec(y0)), 0.0, 1, bulk_callbacks(0.0, 1 < CFG_MAX_GENS), 1_000_000 + i)]
    ndiv = 0; maxgen = 1; nextid = 1_000_000 + i
    nsteps_screen = round(Int, min(144.0, CFG_DURATION_H) * 60.0 / BULK_DT_MIN)
    for s in 1:nsteps_screen
        isempty(lin) && break
        t = (s - 1) * BULK_DT_MIN
        newlin = BulkScreenCell[]
        for c in lin
            prob = ODEProblem(odeFuncTC, c.y, (t, t + BULK_DT_MIN), typed)
            sol = try
                solve(prob, TC_ALG, callback = c.cb, abstol = 1e-6, reltol = 1e-3,
                      save_everystep = false, dt = 0.1, maxiters = 10^7, force_dtmin = true)
            catch
                nothing
            end
            sol === nothing && continue
            # Treat solver failures/unstable states as dead branches rather than
            # keeping NaN cells that would poison species means for the whole run.
            if isempty(sol.t) || !(sol.retcode == ReturnCode.Success || sol.retcode == ReturnCode.Terminated) ||
               !all(isfinite, sol.u[end])
                continue
            end
            uend = sol.u[end]; tend = sol.t[end]
            fate = indexOfFateSwitch === nothing ? 0 : Int(round(uend[indexOfFateSwitch]))
            if sol.retcode == ReturnCode.Terminated && fate == 1 && c.gen < CFG_MAX_GENS
                ndiv += 1
                uNew = copy(uend); uNew[uNew .< 1e-12] .= 0
                uL, uR = sampleInit(uNew, CFG_DIVCV, hash((i, c.gen, c.id)))
                for u in (uL, uR)
                    u[indexOfMass] *= 0.5; u[indexOfGM] *= 0.5
                    u[indexOfSwitch] = 1; u[indexOfFateSwitch] = 0; u[indexOfCPARP] = 0; u[indexOfCdh1] = 1.0
                end
                maxgen = max(maxgen, c.gen + 1)
                nextid += 1; push!(newlin, BulkScreenCell(Float64.(uL), tend, c.gen + 1,
                    bulk_callbacks(tend, c.gen + 1 < CFG_MAX_GENS), nextid))
                if !FOLD_BULK_DIV
                    nextid += 1; push!(newlin, BulkScreenCell(Float64.(uR), tend, c.gen + 1,
                        bulk_callbacks(tend, c.gen + 1 < CFG_MAX_GENS), nextid))
                end
                (ndiv >= 4 || maxgen >= 4) && return true
            elseif sol.retcode == ReturnCode.Terminated && fate == 2
                # died: branch ends
            else
                push!(newlin, BulkScreenCell(Float64.(uend), c.tb, c.gen, c.cb, c.id))
            end
        end
        lin = newlin
    end
    return false
end

# ---------------- founders (threaded SS + screen) ----------------
cells = Vector{BCell}(undef, CFG_NFOUNDERS)
Threads.@threads for i in 1:CFG_NFOUNDERS
    pv_base = nothing
    if CFG_SCREEN
        accepted = false
        for attempt in 1:5
            cand = bulk_founder_base_params(i, attempt)
            if bulk_autonomous_draw(cand, i)
                println("SCREEN founder $i rejected (autonomous proliferation, attempt $attempt)")
                flush(stdout)
            else
                pv_base = cand; accepted = true; break
            end
            pv_base = cand  # fallback candidate if all attempts rejected
        end
        if !accepted
            println("SCREEN founder $i accepted after 5 attempts (fallback)")
            flush(stdout)
        end
    else
        pv_base = bulk_founder_base_params(i, 1)
    end
    pv = deepcopy(pv_base)
    for (j, mult) in MUT_IDX
        pv[j] = pv[j] * mult
    end
    treated = false
    if CFG_TREAT_START_MIN == 0.0  # treatment from founder creation (incl. SS)
        bulk_apply_treatment!(pv); treated = true
    end
    y0 = findSSOfCell(InitConds, false, preSimTime, distributeDict, pv, parameterNameList, i)
    y0 = reset_birth_apoptosis!(y0)
    cells[i] = BCell(i, i, 1, 0, Float64.(vec(y0)), pv, true, 0.0, 0.0, 0.0, "",
                     bulk_callbacks(0.0, 1 < CFG_MAX_GENS), treated, 1)
end

# Per-cell steady-state (t=0) values for steady-state box plots.
# Every founder cell is recorded before the first time step, including
# pre-treatment steady states. One row per founder/replicate cell.
steady_io = open(joinpath(OUTDIR, "steady_cells.csv"), "w")
println(steady_io, "cell,replicate,founder," * join(ALL_SPECIES_BULK, ","))
for c in cells
    vals = String[]
    for k in 1:length(ALL_SPECIES_BULK)
        j = ALL_IDX_BULK[k]
        push!(vals, j === nothing ? "" : string(c.y[j]))
    end
    println(steady_io, "$(c.id),1,$(c.founder)," * join(vals, ","))
end
close(steady_io)

# Restore TC curves in the global dict after founder SS (main loop also
# packs TC_DICT explicitly per cell).
for (sig, fn) in TC_SIG
    inputFuncDict[sig] = fn
end

const NEXT_ID = Threads.Atomic{Int}(CFG_NFOUNDERS + 1)

# ---------------- recording ----------------
series_io = open(joinpath(OUTDIR, "series.csv"), "w")
species_io = open(joinpath(OUTDIR, "species_series.csv"), "w")
ev_io = open(joinpath(OUTDIR, "events.csv"), "w")
markers_io = open(joinpath(OUTDIR, "cell_markers.csv"), "w")
println(series_io, "time_h,n_tumour,n_genmax,births,deaths_mito,deaths_other," *
        join(["mean_" * s for s in KEY_SPECIES_BULK], ","))
println(species_io, "time_h," * join(["mean_" * s for s in ALL_SPECIES_BULK], ",") * "," *
        join(["sd_" * s for s in ALL_SPECIES_BULK], ","))
println(ev_io, "time_h,id,parent,event,cause,gen,founder")
println(markers_io, "time_h,id,founder,gen,parent," * join(MARKER_NAMES_BULK, ","))
function bulk_write_cell_markers(t_h, alive_now)
    for c in alive_now
        vals = [j === nothing ? "" : string(c.y[j]) for j in MARKER_IDX_BULK]
        println(markers_io, "$t_h,$(c.id),$(c.founder),$(c.gen),$(c.parent)," * join(vals, ","))
    end
    flush(markers_io)
end

function bulk_alive_weight(alive_now)
    total = Int64(0)
    for c in alive_now
        total += c.represented
    end
    return total
end
function bulk_means(alive_now)
    vals = Float64[]
    total_w = FOLD_BULK_DIV ? bulk_alive_weight(alive_now) : length(alive_now)
    for s in KEY_SPECIES_BULK
        j = KEY_IDX_BULK[s]
        if j === nothing || isempty(alive_now)
            push!(vals, NaN)
        elseif FOLD_BULK_DIV
            acc = 0.0
            for c in alive_now
                acc += c.represented * c.y[j]
            end
            push!(vals, acc / total_w)
        else
            push!(vals, mean(c.y[j] for c in alive_now))
        end
    end
    return vals
end
function bulk_all_stats(alive_now)
    nsp = length(ALL_SPECIES_BULK)
    means = Vector{Float64}(undef, nsp)
    sds = Vector{Float64}(undef, nsp)
    if isempty(alive_now)
        fill!(means, NaN); fill!(sds, NaN)
        return means, sds
    end
    total_w = FOLD_BULK_DIV ? bulk_alive_weight(alive_now) : length(alive_now)
    for k in 1:nsp
        j = ALL_IDX_BULK[k]
        if j === nothing
            means[k] = NaN; sds[k] = NaN
        elseif FOLD_BULK_DIV
            acc = 0.0
            for c in alive_now
                acc += c.represented * c.y[j]
            end
            mu = acc / total_w
            means[k] = mu
            if total_w > 1
                ss = 0.0
                for c in alive_now
                    d = c.y[j] - mu
                    ss += c.represented * d * d
                end
                sds[k] = sqrt(ss / (total_w - 1))
            else
                sds[k] = 0.0
            end
        else
            vals = [c.y[j] for c in alive_now]
            means[k] = mean(vals)
            sds[k] = length(vals) > 1 ? std(vals) : 0.0
        end
    end
    return means, sds
end
function bulk_write_series(t_h, births, deaths_mito, deaths_other)
    alive_now = [c for c in cells if c.alive]
    gmax = isempty(alive_now) ? 0 : maximum(c.gen for c in alive_now)
    n_alive = FOLD_BULK_DIV ? bulk_alive_weight(alive_now) : length(alive_now)
    println(series_io, "$t_h,$n_alive,$gmax,$births,$deaths_mito,$deaths_other," *
            join(string.(bulk_means(alive_now)), ","))
    means, sds = bulk_all_stats(alive_now)
    println(species_io, "$t_h," * join(string.(means), ",") * "," * join(string.(sds), ","))
    bulk_write_cell_markers(t_h, alive_now)
    flush(series_io); flush(species_io)
    return alive_now
end

bulk_write_series(0.0, 0, 0, 0)

# ---------------- main macro-step loop (hourly recording, no positions) ----------------
nsteps = round(Int, CFG_DURATION_H * 60.0 / BULK_DT_MIN)
for step in 1:nsteps
    t = (step - 1) * BULK_DT_MIN       # recording-hour start (min, absolute)
    t_end = step * BULK_DT_MIN         # recording-hour end
    if t >= CFG_TREAT_START_MIN
        applied_any = false
        for c in cells
            c.alive || continue
            c.treated && continue
            bulk_apply_treatment!(c.params); c.treated = true; applied_any = true
        end
        if applied_any || step == 1
            println("TREATMENT APPLIED at t=$(t / 60)h: $CFG_TREAT_NAME")
            flush(stdout)
        end
    end
    births = 0; deaths_mito = 0; deaths_other = 0
    newcells = BCell[]
    # Every cell advances from its own current time (newborns start at their
    # mother's division time, not the next hourly boundary) to t_end.  Daughters
    # born mid-hour are advanced for the remainder of the hour in the next pass,
    # matching the continuous NB02 solver instead of skipping up to an hour per
    # division.
    pending = BCell[c for c in cells if c.alive && c.tcur < t_end - 1e-9]
    while !isempty(pending)
        base_n = length(pending)
        outcomes = Vector{Any}(undef, base_n)
        Threads.@threads for ii in 1:base_n
            ci = pending[ii]
            typed = pack_typed_params(ci.params, parameterNameList, odeMetaTC.td_indices, tdParamDict, TC_DICT)
            prob = ODEProblem(odeFuncTC, ci.y, (ci.tcur, t_end), typed)
            sol = try
                solve(prob, TC_ALG, callback = ci.cb, abstol = 1e-6, reltol = 1e-3,
                      save_everystep = false, dt = 0.1, maxiters = 10^7, force_dtmin = true)
            catch
                nothing
            end
            # Only accept finite, successful/terminated solves. An Unstable
            # retcode can still carry a NaN state vector; keeping it alive would
            # turn every weighted species mean into NaN for the rest of the run.
            sol_ok = sol !== nothing && !isempty(sol.t) &&
                     (sol.retcode == ReturnCode.Success || sol.retcode == ReturnCode.Terminated) &&
                     all(isfinite, sol.u[end])
            outcomes[ii] = sol_ok ? (u = copy(sol.u[end]), tend = sol.t[end],
                                     terminated = sol.retcode == ReturnCode.Terminated) : nothing
        end
        next_pending = BCell[]
        for ii in 1:base_n
            ci = pending[ii]
            res = outcomes[ii]
            if res === nothing
                ci.alive = false; ci.tdeath = t_end; ci.tcur = t_end; ci.cause = "solverfail"
                deaths_other += ci.represented
                println(ev_io, "$(ci.tdeath / 60),$(ci.id),$(ci.parent),death,solverfail,$(ci.gen),$(ci.founder)")
                continue
            end
            uend = res.u
            fate = indexOfFateSwitch === nothing ? 0 : Int(round(uend[indexOfFateSwitch]))
            tend = res.tend
            terminated = res.terminated
            if indexOfFateSwitch !== nothing && terminated && fate == 1 && ci.gen < CFG_MAX_GENS
                uNew = copy(uend); uNew[uNew .< 1e-12] .= 0
                dseed = hash((ci.founder, ci.gen, ci.id))
                uL, uR = sampleInit(uNew, CFG_DIVCV, dseed)
                for u in (uL, uR)
                    u[indexOfMass] *= 0.5; u[indexOfGM] *= 0.5
                    u[indexOfSwitch] = 1; u[indexOfFateSwitch] = 0; u[indexOfCPARP] = 0; u[indexOfCdh1] = 1.0
                end
                if FOLD_BULK_DIV
                    idL = Threads.atomic_add!(NEXT_ID, 1)
                    dL = BCell(idL, ci.founder, ci.gen + 1, ci.id, Float64.(uL), deepcopy(ci.params),
                               true, tend, 0.0, tend, "", bulk_callbacks(tend, ci.gen + 1 < CFG_MAX_GENS),
                               ci.treated, ci.represented * 2)
                    push!(newcells, dL)
                    tend < t_end - 1e-9 && push!(next_pending, dL)
                    ci.alive = false; ci.tdeath = tend; ci.tcur = tend; ci.cause = "division"
                    births += ci.represented
                else
                    idL = Threads.atomic_add!(NEXT_ID, 1); idR = Threads.atomic_add!(NEXT_ID, 1)
                    dL = BCell(idL, ci.founder, ci.gen + 1, ci.id, Float64.(uL), deepcopy(ci.params),
                               true, tend, 0.0, tend, "", bulk_callbacks(tend, ci.gen + 1 < CFG_MAX_GENS),
                               ci.treated, 1)
                    dR = BCell(idR, ci.founder, ci.gen + 1, ci.id, Float64.(uR), deepcopy(ci.params),
                               true, tend, 0.0, tend, "", bulk_callbacks(tend, ci.gen + 1 < CFG_MAX_GENS),
                               ci.treated, 1)
                    push!(newcells, dL); push!(newcells, dR)
                    tend < t_end - 1e-9 && (push!(next_pending, dL); push!(next_pending, dR))
                    ci.alive = false; ci.tdeath = tend; ci.tcur = tend; ci.cause = "division"
                    births += 1
                end
                println(ev_io, "$(tend / 60),$(ci.id),$(ci.parent),division,,$(ci.gen),$(ci.founder)")
            elseif indexOfFateSwitch !== nothing && terminated && fate == 2
                mito = (IDX_CYTO_BULK !== nothing && uend[IDX_CYTO_BULK] >= 1000) ||
                       (IDX_SMAC_BULK !== nothing && uend[IDX_SMAC_BULK] >= 50)
                ci.alive = false; ci.tdeath = tend; ci.tcur = tend; ci.cause = mito ? "mito" : "other"
                mito ? (deaths_mito += ci.represented) : (deaths_other += ci.represented)
                println(ev_io, "$(tend / 60),$(ci.id),$(ci.parent),death,$(ci.cause),$(ci.gen),$(ci.founder)")
            else
                ci.y = Float64.(uend)
                ci.tcur = terminated ? tend : t_end
                if ci.tcur < t_end - 1e-9
                    push!(next_pending, ci)
                end
            end
        end
        pending = next_pending
    end
    append!(cells, newcells)
    flush(ev_io)
    alive_now = bulk_write_series(step * BULK_DT_MIN / 60, births, deaths_mito, deaths_other)
    alive_count = FOLD_BULK_DIV ? bulk_alive_weight(alive_now) : length(alive_now)
    println("step $step/$nsteps t=$(step * BULK_DT_MIN / 60)h alive=$alive_count " *
            "births=$births deaths_mito=$deaths_mito deaths_other=$deaths_other")
    flush(stdout)
end
close(series_io); close(species_io); close(ev_io); close(markers_io)

open(joinpath(OUTDIR, "timing.txt"), "w") do io
    println(io, "wall_seconds=", round(time() - T_START_WALL, digits = 1))
    println(io, "threads=", Threads.nthreads())
    println(io, "finish=", Dates.now())
    println(io, "julia=", VERSION)
    println(io, "name=", CFG_NAME)
    println(io, "n_founders=", CFG_NFOUNDERS)
    println(io, "duration_h=", CFG_DURATION_H)
    println(io, "max_gens=", CFG_MAX_GENS)
    println(io, "treatment=", CFG_TREAT_NAME)
    println(io, "treatment_start_h=", CFG_TREAT_START_H)
end
cells_ever = FOLD_BULK_DIV ? bulk_alive_weight(cells) : length(cells)
println("BULK RUN COMPLETE: ", CFG_NAME, " cells_ever=", cells_ever, " -> ", OUTDIR)
