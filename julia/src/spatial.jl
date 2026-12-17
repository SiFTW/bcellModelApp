# spatial.jl -- spatial (2D hex/square grid or 3D organoid) agent-based B-cell lymphoma model.
#
# Tumour cells carry the unchanged TF5 intracellular ODE model (core_setup.jl, extracted
# verbatim from the Julia-1.13.5 TF5 sheet). Each macro-step (default 60 min) every living
# tumour cell is integrated for one step with LOCAL inputs: NIK level from stromal signal
# fields (distance-decayed, consumer-diluted), global TLR/BCR pulse curves, plus optional
# contact-dependent BCR boost (C3d/FDC). Division/death use the core callbacks and the
# same post-step logic as runCell (Mass/GM halving, switches reset). Newborn daughters are
# placed either side of the mother and all cells are relaxed with short-range repulsion
# (physics-based pushing apart; stromal cells are fixed anchors).
#
# Usage: JULIA_NUM_THREADS=8 julia --project=. src/spatial.jl configs/<example>.jl
# Config is a Dict `cfg` (see configs/). Outputs stream to outputs/<run>/ as CSVs:
# snapshots.csv, summary.csv, events.csv, plus SSDoutputs/spatial/{cell_events,accurateCellCounts}.csv
# (packaged format, so tools/lineage_full.py works on them).

using Dates, Random, Statistics, Printf, Serialization
const T_START_WALL = time()  # for timing.txt (wall time + threads per run)

const SPATIAL_ROOT = normpath(joinpath(@__DIR__, ".."))
cfgfile = isempty(ARGS) ? error("config file required") : abspath(ARGS[1])
include(cfgfile)  # defines cfg::Dict

getc(k, d) = get(cfg, k, d)
const DIM        = Int(getc("dim", 2))
const GRID       = String(getc("grid", DIM == 3 ? "cubic" : "hex"))
const DOMAIN_UM  = Float64(getc("domain_um", 600.0))
const PITCH      = Float64(getc("pitch_um", 11.0))
const ARCHETYPE  = String(getc("archetype", "follicle"))
const N_TUMOUR   = Int(getc("n_tumour", 200))
const DURATION_H = Float64(getc("duration_h", 72.0))
const DT_MIN     = Float64(getc("dt_min", 60.0))
const SP_DIVCV   = Float64(getc("divCV", 0.072))
const SEED       = Int(getc("seed", 123))
const MAX_CELLS  = Int(getc("max_cells", 4000))
const OUTROOT    = getc("outdir", joinpath(SPATIAL_ROOT, "outputs"))
const RUNNAME    = String(getc("runname", "spatial"))
const TLR_NAME   = String(getc("tlr_curve", "none"))   # "none" | "CpG"
const BCR_NAME   = String(getc("bcr_curve", "none"))   # "none" | "BCR"
const SIGNALS    = getc("signals", [
    Dict("name" => "CD40", "source" => "Tfh", "amplitude" => 1.0, "lambda_um" => 15.0, "weight_nik" => 1.0, "contact" => true),
    Dict("name" => "BAFF", "source" => "FDC", "amplitude" => 0.5, "lambda_um" => 200.0, "weight_nik" => 0.3, "contact" => false),
])
const C3D_BOOST  = Float64(getc("c3d_bcr_boost", 0.0))  # BCR amplitude multiplier at FDC contact (0 = off)
const PARAM_MODS = getc("param_mods", Dict{String,Any}())  # global tumour multipliers, e.g. mutations/treatments (v1)
# --- Treatments (research/treatments_mutations.md priors; static from t=0 in v1) ---
# mods: parameter multipliers; bcr_scale; nik_scale: multiplies stromal NIK dose c (NIK inhibitors);
# hazard_h: additive per-hour death probability (cytotoxic components). R-CHOP DNA-damage maps to
# BIM/PUMA/NOXA synthesis x3 (k1_109/111/113_IC-apoptosis-new -- the cryptically-named Exp-2-param
# production rates for Bim/Puma/Noxa in the combined model) + sensitisation x0.5 + hazard.
const TREATMENTS = Dict(
  # div_suppress: fraction of division events arrested (vincristine M-arrest in R-CHOP;
  # pola-R-CHP has NO vincristine — only weak MMAE cycle effect). hazard_bcr_gated:
  # payload hazard only while BCR/CD79b input is on (polatuzumab targeting).
  "none"        => Dict("mods" => Dict{String,Any}(), "bcr_scale" => 1.0, "nik_scale" => 1.0, "hazard_h" => 0.0, "div_suppress" => 0.0, "hazard_bcr_gated" => false),
  "venetoclax"  => Dict("mods" => Dict("k1_bcl2Exp-linking" => 0.1), "bcr_scale" => 1.0, "nik_scale" => 1.0, "hazard_h" => 0.0, "div_suppress" => 0.0, "hazard_bcr_gated" => false),
  "rchop"       => Dict("mods" => Dict("k1_109_IC-apoptosis-new" => 3.0, "k1_111_IC-apoptosis-new" => 3.0, "k1_113_IC-apoptosis-new" => 3.0, "k1_bcl2Exp-linking" => 0.5, "k1_mcl1Exp-linking" => 0.5, "k1_bclxlExp-linking" => 0.5), "bcr_scale" => 1.0, "nik_scale" => 1.0, "hazard_h" => 0.008, "div_suppress" => 0.7, "hazard_bcr_gated" => false),
  "rchop_ven"   => Dict("mods" => Dict("k1_109_IC-apoptosis-new" => 3.0, "k1_111_IC-apoptosis-new" => 3.0, "k1_113_IC-apoptosis-new" => 3.0, "k1_bcl2Exp-linking" => 0.05, "k1_mcl1Exp-linking" => 0.5, "k1_bclxlExp-linking" => 0.5), "bcr_scale" => 1.0, "nik_scale" => 1.0, "hazard_h" => 0.008, "div_suppress" => 0.7, "hazard_bcr_gated" => false),
  "pola_rchp"   => Dict("mods" => Dict("k1_109_IC-apoptosis-new" => 3.0, "k1_111_IC-apoptosis-new" => 3.0, "k1_113_IC-apoptosis-new" => 3.0, "k1_bcl2Exp-linking" => 0.5, "k1_mcl1Exp-linking" => 0.5, "k1_bclxlExp-linking" => 0.5), "bcr_scale" => 1.0, "nik_scale" => 1.0, "hazard_h" => 0.012, "div_suppress" => 0.15, "hazard_bcr_gated" => true),
  "nikinh"      => Dict("mods" => Dict{String,Any}(), "bcr_scale" => 1.0, "nik_scale" => 0.05, "hazard_h" => 0.0, "div_suppress" => 0.0, "hazard_bcr_gated" => false),
  "nikinh_ven"  => Dict("mods" => Dict("k1_bcl2Exp-linking" => 0.1), "bcr_scale" => 1.0, "nik_scale" => 0.05, "hazard_h" => 0.0, "div_suppress" => 0.0, "hazard_bcr_gated" => false),
)
const TREATMENT = String(getc("treatment", "none"))
const _trt = get(TREATMENTS, TREATMENT, TREATMENTS["none"])
const TREAT_MODS = _trt["mods"]
const TREAT_BCR_SCALE = Float64(_trt["bcr_scale"])
const NIK_DOSE_SCALE = Float64(_trt["nik_scale"])
const HAZARD_H = Float64(_trt["hazard_h"])
const TREAT_DIV_SUPPRESS = Float64(get(_trt, "div_suppress", 0.0))
const TREAT_HAZARD_GATED = Bool(get(_trt, "hazard_bcr_gated", false))
const SCREEN_AUTONOMOUS = Bool(getc("screen_autonomous", true))  # reject founder draws that proliferate with NO stimulus/mutations (see founder setup)
const RB_SINGLE_MODE = get(ENV, "SPATIAL_RB_SINGLE", "0") == "1"  # diagnostic/alternative: one-sided Rb callback + boundary downcrossing update
const TREAT_START_MIN = Float64(getc("treatment_start_h", 0.0)) * 60.0  # 0 = throughout; 144*60 = added at 144 h
const START_H = Float64(getc("start_h", 0.0))              # resume time (chunked runs: fresh process per chunk bounds memory)
const CKPT_IN = String(getc("checkpoint_in", ""))          # checkpoint .bin to resume from (empty = fresh founders)
const CKPT_EVERY_H = Float64(getc("checkpoint_every_h", 0.0))  # >0: save checkpoint every N sim-hours (and at end)
const BCR_SCALE  = Float64(getc("bcr_scale", 1.0))        # treatment scaling of BCR input (e.g. BTK inhibitor 0.05-0.2)
const MUT_MODS = Dict{String,Float64}()                   # from mutations_tsv (param<TAB>factor per line, header skipped)
let _mp = String(getc("mutations_tsv", ""))
    if !isempty(_mp)
        for line in eachline(_mp)
            s = strip(line); (isempty(s) || startswith(s, "#")) && continue
            parts = split(s, '\t')
            length(parts) < 2 && (parts = split(s))
            length(parts) < 2 && continue
            fac = tryparse(Float64, strip(parts[end]))
            fac === nothing && continue  # header row
            p = strip(parts[end - 1])
            MUT_MODS[p] = get(MUT_MODS, p, 1.0) * fac
        end
        println("mutations_tsv: ", MUT_MODS)
    end
end

# Mutated parameters (app mutation_mods / mutations_tsv) are NOT distributed across founders:
# every founder receives the base parameter value with the mutation multiplier applied.
const MUTATION_PNAMES = let s = Set{String}()
    for k in keys(getc("mutation_mods", Dict{String,Any}())); push!(s, String(k)); end
    for k in keys(MUT_MODS); push!(s, String(k)); end
    s
end
isempty(MUTATION_PNAMES) || println("mutated parameters excluded from founder distribution: ", join(sort(collect(MUTATION_PNAMES)), ", "))

const RUNID = RUNNAME * "_" * string(Dates.now())
const RUNDIR = String(getc("rundir", joinpath(OUTROOT, RUNID)))  # fixed rundir when chunking (same dir across chunks)
mkpath(RUNDIR)
mkpath(joinpath(RUNDIR, "SSDoutputs", "spatial"))
ENV["SPATIAL_OUTDIR"] = RUNDIR
cd(SPATIAL_ROOT)
include(joinpath(SPATIAL_ROOT, "core_setup.jl"))  # defines core model fn/gobals; FileName = RUNDIR/Overexpression... (SimName from cell 4)
global maxGens = Int(getc("max_gens", 25))  # spatial override: agents are real cells (core sheet cap 12 truncates fast clones; organoid already hits gen 11 by 72 h)
println("spatial run: dim=$DIM grid=$GRID archetype=$ARCHETYPE n_tumour=$N_TUMOUR dur=$(DURATION_H)h dt=$(DT_MIN)min threads=$(Threads.nthreads()) maxGens=$maxGens")
println("RUNDIR = ", RUNDIR, " (core FileName dir: ", FileName, ")")

# NOTE: core_setup's prepareForSim writes its model files under FileName (cell-4 name in
# SPATIAL_OUTDIR). We call it with a single dummy condition to build the combined model,
# indexes, InitConds and sparse ODE functions; spatial cells then use those directly.
# APP-COPY PATCH: optional custom callbacks (switch/division/death) from the web app custom-model editor.
global CBK_HAS_DIVISION = false
const CBK_CUSTOM = haskey(ENV, "BCELL_CALLBACKS_FILE") && isfile(get(ENV, "BCELL_CALLBACKS_FILE", ""))
if CBK_CUSTOM
    include(ENV["BCELL_CALLBACKS_FILE"])
    println("custom callbacks loaded: ", get(ENV, "BCELL_CALLBACKS_FILE", ""))
end
# APP-COPY PATCH: extra cell-death callbacks (e.g. pMLKL) imported from notebook sheets.
if !isdefined(@__MODULE__, :CBK_EXTRA_DEATHS)
    global CBK_EXTRA_DEATHS = Tuple{Function,Function}[]
end
const CBK_EXTRA_DEATH_CBS = Tuple(ContinuousCallback(c, a, nothing, save_positions = (false, false)) for (c, a) in CBK_EXTRA_DEATHS)
_cbset(parts...) = CallbackSet(parts..., CBK_EXTRA_DEATH_CBS...)
_sig_params_cfg = getc("signal_parameters", nothing)
if _sig_params_cfg isa AbstractDict
    for (sig, pname) in _sig_params_cfg
        tdParamDict[String(sig)] = String(pname)
    end
end
prepareForSim(SimName, ["spatial"], [["k1_MYD88SELFACTIVATION-TLR"]], [[0.0]])
const TC_ALG = make_strategyA_solver(tcSolverAlg; autodiff = useAutodiff)
const SS_ALG = make_strategyA_solver(ssSolverAlg; autodiff = useAutodiff)
const IDX_CYTO = findfirst(==("cCytoC"), syms)
const IDX_SMAC = findfirst(==("cSmac"), syms)
# APP-COPY PATCH: selectable stored species (cfg store_all_species / store_species list).
const _storeAllSp = Bool(getc("store_all_species", false))
const _storeListSp = getc("store_species", nothing)
const KEY_SPECIES = _storeAllSp ? String.(collect(syms)) : (_storeListSp === nothing ? ["cMyc", "Bcl2c", "BclxL", "Mcl1", "RelAnp50n", "cRelnp50n", "RelBnp52n", "CPARP"] : [String(s) for s in _storeListSp])
# Cell-cycle marker columns are ALWAYS stored in spatial snapshots (required by the
# Python cell-cycle analysis backend: Get_CC_transitions uses Cdh1/cycA/cycB/cycE/Mass).
# Preserve the user-selected species columns first (and legacy cCytoC placement), then append
# any missing markers, removing duplicates so header order stays consistent with each row.
const CC_MARKER_SPECIES_SP = ("Cdh1", "cycA", "cycE", "cycB", "cycD", "Mass")
const AVAILABLE_CC_MARKERS_SP = String[s for s in CC_MARKER_SPECIES_SP if findfirst(==(s), syms) !== nothing]
if length(AVAILABLE_CC_MARKERS_SP) < length(CC_MARKER_SPECIES_SP)
    @warn "spatial snapshots: cell-cycle marker species missing from model syms; only storing available markers" missing=setdiff(collect(CC_MARKER_SPECIES_SP), AVAILABLE_CC_MARKERS_SP)
end
const CONC_COLS_SP = unique(vcat(KEY_SPECIES, ["cCytoC"], AVAILABLE_CC_MARKERS_SP))
const KEY_IDX = Dict(s => findfirst(==(s), syms) for s in CONC_COLS_SP)

# ---------------- spatial agents ----------------
mutable struct SCell
    id::Int; founder::Int; gen::Int; parent::Int
    pos::Vector{Float64}
    y::Vector{Float64}
    params::Vector{Any}
    alive::Bool; tbirth::Float64; tdeath::Float64; cause::String
    cb::Any  # per-cell callback set cached at birth
end
struct Stromal
    id::Int; typ::String; pos::Vector{Float64}
end

# Feeder-layer label used in arrangement templates maps to the model's CD40L source
# ("Tfh") for signal-field lookup; the original label is kept for snapshots/metadata.
const STROMAL_SIGNAL_ALIASES = Dict(
    "cd40 feeder" => "Tfh", "cd40-feeder" => "Tfh",
    "cd40l feeder" => "Tfh", "feeder" => "Tfh",
)
canonical_stromal_type(typ) = get(STROMAL_SIGNAL_ALIASES, lowercase(strip(String(typ))), strip(String(typ)))

# ---------------- seeding ----------------
function hex_lattice_points(rng, centre, radius, pitch, dim)
    pts = Vector{Float64}[]
    if dim == 2
        dy = pitch * sqrt(3) / 2
        row = 0
        y = centre[2] - radius
        while y <= centre[2] + radius
            offset = isodd(row) ? pitch / 2 : 0.0
            x = centre[1] - radius + offset
            while x <= centre[1] + radius
                p = [x, y]
                if sum(abs2, p .- centre) <= radius^2
                    push!(pts, p .+ (rand(rng, 2) .- 0.5) .* (pitch * 0.3))
                end
                x += pitch
            end
            y += dy; row += 1
        end
    else # 3D cubic lattice with jitter (organoid sphere)
        n = ceil(Int, 2radius / pitch)
        for ix in 0:n, iy in 0:n, iz in 0:n
            p = centre .+ (rand(rng, 3) .- 0.5) .* pitch .+ ([ix, iy, iz] .* pitch .- radius)
            sum(abs2, p .- centre) <= radius^2 && push!(pts, p)
        end
    end
    return pts
end

function seed_layout(rng)
    # Template CSV (reproducible initial condition): columns x_um,y_um[,z_um],type.
    # Tumour rows are shuffled with the run seed and subsampled to n_tumour, so the same
    # template + seed always gives the same founders (treatments differ only afterwards).
    _trc = String(getc("template_csv", ""))
    if !isempty(_trc)
        df = CSV.read(_trc, DataFrame)
        tpos = Vector{Float64}[]
        strom = Stromal[]
        nid = 10_000_000
        for r in eachrow(df)
            pos = DIM == 3 ? [Float64(r.x_um), Float64(r.y_um), Float64(get(r, :z_um, 0.0))] :
                             [Float64(r.x_um), Float64(r.y_um)]
            if String(r.type) == "tumour"
                push!(tpos, pos)
            else
                nid += 1; push!(strom, Stromal(nid, String(r.type), pos))
            end
        end
        shuffle!(rng, tpos)
        return tpos[1:min(N_TUMOUR, length(tpos))], strom
    end
    tumour_pos = Vector{Float64}[]
    stromal = Stromal[]
    nextid = 10_000_000
    add_stromal!(typ, pos) = (nextid += 1; push!(stromal, Stromal(nextid, typ, pos)))
    centre = DIM == 2 ? [0.0, 0.0] : [0.0, 0.0, 0.0]
    R = DOMAIN_UM / 2
    if ARCHETYPE == "follicle"
        lattice = hex_lattice_points(rng, centre, R, PITCH, DIM)
        shuffle!(rng, lattice)
        append!(tumour_pos, lattice[1:min(N_TUMOUR, length(lattice))])
        # FDC lattice (spacing 40 um) inside the follicle
        for p in hex_lattice_points(rng, centre, R * 0.95, 40.0, DIM)[1:3:end]
            rand(rng) < 0.5 && add_stromal!("FDC", p)
        end
        # Tfh clusters (6-10 um jittered clusters, Townsend/Schnotalle)
        for _ in 1:6
            cc = (rand(rng, DIM) .* 2 .- 1) .* R .* 0.7
            for _ in 1:8
                add_stromal!("Tfh", cc .+ (rand(rng, DIM) .- 0.5) .* 16.0)
            end
        end
        # sparse macrophages + inert T ring outside
        for _ in 1:max(1, round(Int, 0.02 * N_TUMOUR))
            add_stromal!("Macrophage", centre .+ (rand(rng, DIM) .* 2 .- 1) .* R .* 0.9)
        end
        for _ in 1:round(Int, 0.15 * N_TUMOUR)
            th = rand(rng) * 2π; rr = R * (1.05 + 0.3 * rand(rng))
            add_stromal!("T", DIM == 2 ? [rr * cos(th), rr * sin(th)] : [rr * cos(th), rr * sin(th), (rand(rng) - 0.5) * R])
        end
    elseif ARCHETYPE == "dispersed"
        for _ in 1:N_TUMOUR
            push!(tumour_pos, (rand(rng, DIM) .* 2 .- 1) .* R)
        end
        for (typ, frac) in [("Tfh", 0.03), ("FDC", 0.01), ("Macrophage", 0.05), ("CAF", 0.06)]
            for _ in 1:round(Int, frac * N_TUMOUR)
                add_stromal!(typ, (rand(rng, DIM) .* 2 .- 1) .* R)
            end
        end
    elseif ARCHETYPE == "excluded"
        for nc in [[-R * 0.45, 0.0], [R * 0.45, R * 0.3], [R * 0.1, -R * 0.55]]
            c2 = DIM == 2 ? nc : vcat(nc, 0.0)
            pts = hex_lattice_points(rng, c2, R * 0.38, PITCH, DIM)
            shuffle!(rng, pts)
            append!(tumour_pos, pts[1:ceil(Int, N_TUMOUR / 3)])
        end
        for _ in 1:round(Int, 0.30 * N_TUMOUR)  # CAF bands between/around nests
            th = rand(rng) * 2π; rr = R * (0.85 + 0.3 * rand(rng))
            add_stromal!("CAF", DIM == 2 ? [rr * cos(th), rr * sin(th)] : [rr * cos(th), rr * sin(th), (rand(rng) - 0.5) * R * 0.5])
        end
        for _ in 1:round(Int, 0.05 * N_TUMOUR)
            add_stromal!("Tfh", (rand(rng, DIM) .* 2 .- 1) .* R)
        end
    elseif ARCHETYPE == "organoid"
        lattice = hex_lattice_points(rng, centre, R, PITCH, 3)
        shuffle!(rng, lattice)
        append!(tumour_pos, lattice[1:min(N_TUMOUR, length(lattice))])
        for p in hex_lattice_points(rng, centre, R * 0.9, 40.0, 3)[1:4:end]
            rand(rng) < 0.4 && add_stromal!("FDC", p)
        end
        for _ in 1:round(Int, 0.08 * N_TUMOUR)
            add_stromal!("Tfh", (rand(rng, 3) .* 2 .- 1) .* R .* 0.8)
        end
    elseif ARCHETYPE == "image_csv"
        # CSV with columns x_um,y_um[,z_um],type ; type in {tumour,Tfh,FDC,Macrophage,CAF,T}
        path = String(getc("image_csv", ""))
        isempty(path) && error("archetype=image_csv needs cfg[\"image_csv\"] path")
        df = CSV.read(path, DataFrame)
        for r in eachrow(df)
            pos = DIM == 3 ? [Float64(r.x_um), Float64(r.y_um), Float64(get(r, :z_um, 0.0))] : [Float64(r.x_um), Float64(r.y_um)]
            if r.type == "tumour"
                push!(tumour_pos, pos)
            else
                add_stromal!(String(r.type), pos)
            end
        end
        isempty(tumour_pos) && error("image_csv: no tumour rows")
    else
        error("unknown archetype $ARCHETYPE")
    end
    return tumour_pos, stromal
end

# ---------------- stromal signal fields ----------------
# Global consumer density (tumour cells per um^dim) -> lambda_eff = lambda0 * sqrt(rho_ref/rho)
# (report convention). Contact signals: neighbours only (<= 2*lambda), saturating.
function nik_level(pos, stromal_by_type, signals, tumour_density, pitch)
    # CD40 and BAFF both stabilise NIK (BAFF-R -> TRAF3 degradation -> NIK accumulation):
    # full agonists (weight 1.0), combined by OR-saturation: c = 1 - prod(1 - c_s),
    # so either saturating signal alone can fully activate NIK (modifier -> 0).
    surv = 1.0
    rho_ref = 1.0 / pitch^DIM
    for sig in signals
        srcs = get(stromal_by_type, sig["source"], Stromal[])
        lam0 = Float64(sig["lambda_um"]); amp = Float64(get(sig, "amplitude", 1.0))
        weight = Float64(get(sig, "weight_nik", 0.0))
        weight == 0 && continue
        contact = Bool(get(sig, "contact", false))
        lam_eff = contact ? lam0 : lam0 * sqrt(rho_ref / max(tumour_density, 1e-12))
        cutoff = contact ? 2.5 * lam0 : 3.0 * lam_eff
        field = 0.0
        for s in srcs
            d2 = sum(abs2, s.pos .- pos)
            d2 <= cutoff^2 && (field += amp * exp(-sqrt(d2) / lam_eff))
        end
        surv *= (1.0 - clamp(weight * (field / (1.0 + field)), 0.0, 1.0))
    end
    c = 1.0 - surv
    return 0.75 * (1.0 - c), c
end

function fdc_contact(pos, fdc_list)
    f = 0.0
    for s in fdc_list
        d = sqrt(sum(abs2, s.pos .- pos))
        d <= 25.0 && (f += exp(-d / 15.0))
    end
    return min(1.0, f)
end

# ---------------- physics relaxation ----------------
function relax!(cells, stromal, pitch, domain_R, iters=25)
    # tumour cells only move; stromal are fixed anchors. Short-range repulsion via grid buckets.
    idx = [i for i in eachindex(cells) if cells[i].alive]
    isempty(idx) && return 0.0
    bkey(p) = (floor(Int, p[1] / pitch), floor(Int, p[2] / pitch), DIM == 3 ? floor(Int, p[3] / pitch) : 0)
    dzrange = DIM == 3 ? (-1:1) : (0:0)
    max_overlap = 0.0
    for _ in 1:iters
        buckets = Dict{NTuple{3,Int},Vector{Int}}()
        for i in idx
            push!(get!(buckets, bkey(cells[i].pos), Int[]), i)
        end
        moved = false
        max_overlap = 0.0
        for i in idx
            ci = cells[i]; bi = bkey(ci.pos)
            for dx in -1:1, dy in -1:1, dz in dzrange
                key2 = (bi[1] + dx, bi[2] + dy, DIM == 3 ? bi[3] + dz : 0)
                for j in get(buckets, key2, Int[])
                    j <= i && continue
                    cj = cells[j]
                    delta = cj.pos .- ci.pos
                    d2 = sum(abs2, delta)
                    if d2 < (1.05 * pitch)^2 && d2 > 1e-12
                        d = sqrt(d2); overlap = 1.05 * pitch - d
                        max_overlap = max(max_overlap, overlap)
                        pushdir = delta ./ d
                        ci.pos .-= pushdir .* (overlap / 2)
                        cj.pos .+= pushdir .* (overlap / 2)
                        moved = true
                    end
                end
            end
            # tumour vs stromal (fixed anchors): push tumour out fully (once per iteration)
            for s in stromal
                delta = ci.pos .- s.pos
                d2 = sum(abs2, delta)
                if d2 < pitch^2 && d2 > 1e-12
                    d = sqrt(d2); pushdir = delta ./ d
                    ci.pos .+= pushdir .* (pitch - d)
                    moved = true
                end
            end
        end
        # clamp to domain
        for i in idx
            p = cells[i].pos
            if ARCHETYPE == "organoid" || ARCHETYPE == "follicle"
                r = sqrt(sum(abs2, p))
                if r > domain_R
                    cells[i].pos .= p .* (domain_R / r)
                end
            else
                cells[i].pos .= clamp.(p, -domain_R, domain_R)
            end
        end
        moved || break
    end
    return max_overlap
end

# Spatial callback set: identical to core getCallbackSets except the Cdh1-division
# guard uses the CELL's birth time (closure) instead of prob.tspan[1] (which, in
# macro-stepping, is the step start). Core ODEs/callback logic otherwise unchanged.
function spatial_callbacks(tbirth::Float64, allow_division::Bool)
    if get(ENV, "SPATIAL_DISCRETE_CB", "0") == "1"  # diagnostic/alternative: discrete callbacks (no root-finding machinery)
        # NOTE: DiscreteCallback in this SciMLBase version needs Bool conditions and
        # save_positions=false hits a constructor bug -- use defaults (no kwarg).
        rb_ratio(u) = (u[indexOfRb] + u[indexOfE2FRb] + u[indexOfpE2FRb]) /
                      (u[indexOfRb] + u[indexOfE2FRb] + u[indexOfpE2FRb] + u[indexOfHypoPRb])
        cbR = DiscreteCallback((u, t, integ) -> rb_ratio(u) >= 0.8,
                               function (integrator)
                                   integrator.u[indexOfSwitch] = 0
                               end)
        cbR2 = DiscreteCallback((u, t, integ) -> rb_ratio(u) < 0.8,
                                function (integrator)
                                    integrator.u[indexOfSwitch] = 1
                                end)
        affectCdh_sp = function (integrator)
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
        affectCPARP_sp = function (integrator)
            integrator.uprev[indexOfFateSwitch] = 2
            integrator.u[indexOfFateSwitch] = 2
            terminate!(integrator)
        end
        cb2d = DiscreteCallback((u, t, integ) -> u[indexOfCdh1] < 0.2, affectCdh_sp); cb3d = DiscreteCallback((u, t, integ) -> u[indexOfCPARP] >= 2500, affectCPARP_sp)
        return allow_division ? _cbset(cbR, cbR2, cb2d, cb3d) : _cbset(cbR, cbR2, cb3d)
    end
    cb = ContinuousCallback(condition, affect!, affectNeg!, save_positions = (false, false))  # NEW: positions not needed (sol.u[end] only); (true,true) retained ~138KB/solve -> OOM
    affectCdh_sp = function (integrator)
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
    end : affectCdh_sp
    cb2 = ContinuousCallback(conditionCdh, affectCdh_use, nothing, save_positions = (false, false))  # NEW: see cb above
    cb3 = ContinuousCallback(conditionCPARP, affectCPARP!, nothing, save_positions = (false, false))  # NEW: see cb above
    if get(ENV, "SPATIAL_RB_CONTINUOUS", "0") != "1"  # DEFAULT: Rb switch via DiscreteCallbacks (Bool conditions; flat RSS, dynamics match continuous — see rb_continuous_vs_discrete.png). Set SPATIAL_RB_CONTINUOUS=1 for core continuous Rb.
        _rb(u) = (u[indexOfRb] + u[indexOfE2FRb] + u[indexOfpE2FRb]) /
                 (u[indexOfRb] + u[indexOfE2FRb] + u[indexOfpE2FRb] + u[indexOfHypoPRb])
        cbR = DiscreteCallback((u, t, integ) -> _rb(u) >= 0.8, function (integrator)
            integrator.u[indexOfSwitch] = 0
        end)
        cbR2 = DiscreteCallback((u, t, integ) -> _rb(u) < 0.8, function (integrator)
            integrator.u[indexOfSwitch] = 1
        end)
        return allow_division ? _cbset(cbR, cbR2, cb2, cb3) : _cbset(cbR, cbR2, cb3)
    end
    if RB_SINGLE_MODE  # one-sided Rb callback (upcrossing only); downcrossing applied at macro-step boundary in step loop
        cb1 = ContinuousCallback(condition, affect!, nothing, save_positions = (false, false))
        return allow_division ? _cbset(cb1, cb2, cb3) : _cbset(cb1, cb3)
    end
    if get(ENV, "SPATIAL_NO_RB_CB", "0") == "1"  # diagnostic: drop Rb-switch callback (fires constantly; leak suspect)
        return allow_division ? _cbset(cb2, cb3) : _cbset(cb3)
    end
    return allow_division ? _cbset(cb, cb2, cb3) : _cbset(cb, cb3)
end

# ---------------- setup founders ----------------
rng = MersenneTwister(SEED)
Random.seed!(SEED)  # global RNG for downstream rand() calls (matches core runAllConds pattern)
tumour_pos, stromal = seed_layout(rng)
nF = length(tumour_pos)
println("seeded tumour=$nF stromal=$(length(stromal))")

# run metadata: exact config, signal table, and the USED initial layout (template.csv)
open(joinpath(RUNDIR, "config.txt"), "w") do io; println(io, repr(cfg)); end
open(joinpath(RUNDIR, "signals.csv"), "w") do io
    println(io, "name,source,amplitude,lambda_um,weight_nik,contact")
    for s in SIGNALS
        println(io, "$(s["name"]),$(s["source"]),$(get(s,"amplitude",1.0)),$(s["lambda_um"]),$(get(s,"weight_nik",0.0)),$(get(s,"contact",false))")
    end
    # synthetic rows recording treatment-level scalars used by the step loop
    println(io, "TREATMENT_BCR_SCALE,,$(TREAT_BCR_SCALE),,,")
    println(io, "TREATMENT_NIK_SCALE,,$(NIK_DOSE_SCALE),,,")
    println(io, "TREATMENT_HAZARD_H,,$(HAZARD_H),,,")
    println(io, "TREATMENT_DIV_SUPPRESS,,$(TREAT_DIV_SUPPRESS),,,")
    println(io, "TREATMENT_HAZARD_BCR_GATED,,$(TREAT_HAZARD_GATED),,,")
end
open(joinpath(RUNDIR, "template.csv"), "w") do io
    println(io, DIM == 3 ? "x_um,y_um,z_um,type" : "x_um,y_um,type")
    for p in tumour_pos
        println(io, DIM == 3 ? "$(p[1]),$(p[2]),$(p[3]),tumour" : "$(p[1]),$(p[2]),tumour")
    end
    for s in stromal
        println(io, DIM == 3 ? "$(s.pos[1]),$(s.pos[2]),$(s.pos[3]),$(s.typ)" : "$(s.pos[1]),$(s.pos[2]),$(s.typ)")
    end
end

# SS input functions (as in packaged runAllConds): SS-phase inputs from cell-14 globals

# APP-COPY PATCH: custom input curves from cfg point lists [[tmin,v],...] (linear interp).
function _appCurve(pts)
    if pts isa AbstractDict
        pts = get(pts, "points", Any[])
    end
    xs = Float64[p[1] for p in pts]; ys = Float64[p[2] for p in pts]
    return tau -> (tau <= xs[1] ? ys[1] : tau >= xs[end] ? ys[end] :
        (i = findlast(x -> x <= tau, xs); ys[i] + (ys[i + 1] - ys[i]) * (tau - xs[i]) / max(xs[i + 1] - xs[i], 1e-12)))
end

_tlrSSpts = getc("tlr_ss_points", nothing); _bcrSSpts = getc("bcr_ss_points", nothing); _nikSSpts = getc("nik_ss_points", nothing)
inputFuncDict["TLR"] = _tlrSSpts === nothing ? tlrSignalSS : _appCurve(_tlrSSpts)
inputFuncDict["BCR"] = _bcrSSpts === nothing ? bcrSignalSS : _appCurve(_bcrSSpts)
inputFuncDict["NIK"] = _nikSSpts === nothing ? nikSignalSS : _appCurve(_nikSSpts)
# APP-COPY PATCH: arbitrary imported signals (e.g. TNF, GR) from cfg["signal_curves"].
const _SIG_CURVES_CFG = getc("signal_curves", nothing)
for sig in keys(tdParamDict)
    sname = String(sig)
    haskey(inputFuncDict, sname) || (inputFuncDict[sname] = zeroFunc)
end
if _SIG_CURVES_CFG isa AbstractDict
    for (sig, phs) in _SIG_CURVES_CFG
        phs isa AbstractDict || continue
        pts = get(phs, "SS", nothing)
        if pts isa AbstractDict
            pts = get(pts, "points", nothing)
        end
        if pts isa AbstractVector && !isempty(pts)
            inputFuncDict[String(sig)] = _appCurve(pts)
        end
    end
end

# per-founder distributed parameters (same construction as initialiseFirstCells)
thisDist = truncated(Normal(1.0, preCV); lower = 0.0)
param_dist = rand(thisDist, length(paramVals), nF)
function founder_base_params(i, attempt)
    # Unmutated, untreated founder draw: MYD88 forced 0 (as in packaged conditions) +
    # distributed parameters. Attempt 1 uses the pre-drawn param_dist column (same draws
    # as unscreened runs); later attempts draw fresh multipliers from a per-founder RNG.
    pv = deepcopy(paramVals)
    _mj = findfirst(==("k1_MYD88SELFACTIVATION-TLR"), parameterNameList)
    _mj !== nothing && (pv[_mj] = pv[_mj] * 0.0)
    mults = attempt == 1 ? view(param_dist, :, i) :
            rand(MersenneTwister(hash((SEED, i, attempt))), thisDist, length(paramVals))
    for (pname, distbool) in distributeDict
        if distbool == 1 && !(String(pname) in MUTATION_PNAMES)  # mutated parameters are no longer distributed
            j = findfirst(==(pname), parameterNameList)
            j !== nothing && (pv[j] = pv[j] * mults[j])
        end
    end
    return pv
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

function apply_user_mods!(pv)
    # mutations/treatments actually used for this run (applied AFTER screening, on accepted draws)
    for (k, mult) in PARAM_MODS
        j = find_param_index(k)
        j !== nothing && (pv[j] = pv[j] * Float64(mult))
    end
    for (k, mult) in MUT_MODS
        j = find_param_index(k)
        j !== nothing && (pv[j] = pv[j] * mult)
    end
    if TREAT_START_MIN == 0.0  # throughout mode: treatment mods apply from founder creation (incl. SS)
        for (k, mult) in TREAT_MODS
            j = find_param_index(k)
            j !== nothing && (pv[j] = pv[j] * Float64(mult))
        end
    end
    return pv
end

# Autonomous-proliferation screen: simulate this BASE draw's lineage (no mutations/treatment,
# no stimulus: TLR/BCR 0, NIK 0.75) for 144 h in 1 h macro-steps. Returns true only for
# SUSTAINED proliferation (>=4 divisions, or >=6 cells alive at once, or generation >=4) --
# a single division followed by death/quiescence passes, per requirements.
function autonomous_draw(pv_base, i)
    y0 = findSSOfCell(InitConds, false, preSimTime, distributeDict, pv_base, parameterNameList, i)
    y0 = reset_birth_apoptosis!(y0)
    local_dict = Dict("TLR" => zeroFunc, "BCR" => zeroFunc, "NIK" => (tau -> 0.75))
    for sig in keys(tdParamDict)
        sname = String(sig)
        haskey(local_dict, sname) || (local_dict[sname] = (tau -> 0.0))
    end
    typed = pack_typed_params(pv_base, parameterNameList, odeMetaTC.td_indices, tdParamDict, local_dict)
    # lineage cells: (y, tbirth, gen, cb, tempid)
    lin = [(y = Float64.(vec(y0)), tb = 0.0, gen = 1, cb = spatial_callbacks(0.0, true), id = 1_000_000 + i)]
    ndiv = 0; maxgen = 1; nextid = 1_000_000 + i
    for t in 0.0:60.0:8639.0
        isempty(lin) && break
        newlin = typeof(lin[1])[]
        for c in lin
            prob = ODEProblem(odeFuncTC, c.y, (t, t + 60.0), typed)
            sol = try
                solve(prob, TC_ALG, callback = c.cb, abstol = 1e-6, reltol = 1e-3,
                      save_everystep = false, dt = 0.1, maxiters = 10^7, force_dtmin = true)
            catch
                nothing
            end
            sol === nothing && continue
            uend = sol.u[end]; tend = sol.t[end]
            fate = Int(round(uend[indexOfFateSwitch]))
            if sol.retcode == ReturnCode.Terminated && fate == 1 && c.gen <Int(maxGens)
                ndiv += 1
                uNew = copy(uend); uNew[uNew .< 1e-12] .= 0
                uL, uR = sampleInit(uNew, SP_DIVCV, hash((i, c.gen, c.id)))
                for u in (uL, uR)
                    u[indexOfMass] *= 0.5; u[indexOfGM] *= 0.5
                    u[indexOfSwitch] = 1; u[indexOfFateSwitch] = 0; u[indexOfCPARP] = 0; u[indexOfCdh1] = 1.0
                end
                maxgen = max(maxgen, c.gen + 1)
                nextid += 1; push!(newlin, (y = Float64.(uL), tb = tend, gen = c.gen + 1, cb = spatial_callbacks(tend, c.gen + 1 < maxGens), id = nextid))
                nextid += 1; push!(newlin, (y = Float64.(uR), tb = tend, gen = c.gen + 1, cb = spatial_callbacks(tend, c.gen + 1 < maxGens), id = nextid))
                (ndiv >= 4 || maxgen >= 4) && return true
            elseif sol.retcode == ReturnCode.Terminated && fate == 2
                # died: lineage branch ends
            else
                push!(newlin, (y = Float64.(uend), tb = c.tb, gen = c.gen, cb = c.cb, id = c.id))
            end
        end
        lin = newlin
        length(lin) >= 6 && return true  # sustained expansion
    end
    return false
end

# checkpoint save/load (plain arrays only; params stored numeric-only, td slots rebuilt from paramVals template)
function save_checkpoint(path)
    alive = [c for c in cells if c.alive]; dead = [c for c in cells if !c.alive]
    apos = isempty(alive) ? zeros(0, DIM) : permutedims(reduce(hcat, [c.pos for c in alive]))
    ay = isempty(alive) ? zeros(0, length(InitConds)) : permutedims(reduce(hcat, [c.y for c in alive]))
    apar = fill(NaN, length(alive), length(paramVals))
    for i in eachindex(alive), j in eachindex(alive[i].params)
        v = alive[i].params[j]; v isa Real && (apar[i, j] = Float64(v))
    end
    ameta = isempty(alive) ? zeros(0, 5) : permutedims(reduce(hcat, [[Float64(c.id), Float64(c.founder), Float64(c.gen), Float64(c.parent), c.tbirth] for c in alive]))
    dmeta = isempty(dead) ? zeros(0, 6) : permutedims(reduce(hcat, [[Float64(c.id), Float64(c.founder), Float64(c.gen), Float64(c.parent), c.tbirth, c.tdeath] for c in dead]))
    spos = isempty(stromal) ? zeros(0, DIM) : permutedims(reduce(hcat, [s.pos for s in stromal]))
    payload = (apos = apos, ay = ay, apar = apar, ameta = ameta, dmeta = dmeta,
               dcause = [c.cause for c in dead], spos = spos,
               stypes = [s.typ for s in stromal], sids = [s.id for s in stromal], nextid = Int(NEXT_ID[]))
    open(path, "w") do io; Serialization.serialize(io, payload); end
    println("checkpoint saved: ", path, " alive=", length(alive), " dead=", length(dead))
end

cells = SCell[]
start_nextid = nF + 1
if isempty(CKPT_IN)
    resize!(cells, nF)
    Threads.@threads for i in 1:nF
        pv_base = nothing
        if SCREEN_AUTONOMOUS
            for attempt in 1:5
                cand = founder_base_params(i, attempt)
                if autonomous_draw(cand, i)
                    println("screen: founder $i rejected (autonomous proliferation, attempt $attempt)")
                else
                    pv_base = cand; break
                end
            end
            pv_base === nothing && (pv_base = founder_base_params(i, 1); println("screen: founder $i accepted after 5 attempts (fallback)"))
        else
            pv_base = founder_base_params(i, 1)
        end
        pv = apply_user_mods!(deepcopy(pv_base))
        y0 = findSSOfCell(InitConds, false, preSimTime, distributeDict, pv, parameterNameList, i)
        y0 = reset_birth_apoptosis!(y0)
        cells[i] = SCell(i, i, 1, 0, copy(tumour_pos[i]), Float64.(vec(y0)), pv, true, 0.0, 0.0, "", spatial_callbacks(0.0, true))
    end
else
    _pl = Serialization.deserialize(CKPT_IN)
    for i in 1:size(_pl.dmeta, 1)
        _m = _pl.dmeta[i, :]
        push!(cells, SCell(Int(_m[1]), Int(_m[2]), Int(_m[3]), Int(_m[4]), zeros(DIM), zeros(length(InitConds)),
                           deepcopy(paramVals), false, _m[5], _m[6], _pl.dcause[i], spatial_callbacks(_m[5], false)))
    end
    for i in 1:size(_pl.apos, 1)
        _m = _pl.ameta[i, :]
        pv = deepcopy(paramVals)
        for j in eachindex(pv)
            v = _pl.apar[i, j]; isnan(v) || (pv[j] = v)
        end
        push!(cells, SCell(Int(_m[1]), Int(_m[2]), Int(_m[3]), Int(_m[4]), _pl.apos[i, :], _pl.ay[i, :], pv,
                           true, _m[5], 0.0, "", spatial_callbacks(_m[5], Int(_m[3]) < maxGens)))
    end
    if size(_pl.spos, 1) > 0
        stromal = [Stromal(_pl.sids[i], _pl.stypes[i], _pl.spos[i, :]) for i in 1:length(_pl.sids)]
    end
    start_nextid = _pl.nextid
    println("resumed from checkpoint ", CKPT_IN, ": ", length(cells), " cells (", count(c -> c.alive, cells), " alive)")
end
const NEXT_ID = Threads.Atomic{Int}(start_nextid)
stromal_by_type = Dict{String,Vector{Stromal}}()
for s in stromal
    push!(get!(stromal_by_type, s.typ, Stromal[]), s)
    ctyp = canonical_stromal_type(s.typ)
    ctyp != s.typ && push!(get!(stromal_by_type, ctyp, Stromal[]), s)
end
const FDC_LIST = get(stromal_by_type, "FDC", Stromal[])

tlr_global = TLR_NAME == "CpG" ? CpGFunc : zeroFunc
bcr_global = BCR_NAME == "BCR" ? BCRFunc : zeroFunc
# APP-COPY PATCH: custom TC curves + NIK basal curve (default (tau->0.75) preserves legacy behaviour exactly)
_tlrTCpts = getc("tlr_tc_points", nothing); _tlrTCpts !== nothing && (tlr_global = _appCurve(_tlrTCpts))
_bcrTCpts = getc("bcr_tc_points", nothing); _bcrTCpts !== nothing && (bcr_global = _appCurve(_bcrTCpts))
_nikTCpts = getc("nik_tc_points", nothing)
nik_tc_global = _nikTCpts === nothing ? (tau -> 0.75) : _appCurve(_nikTCpts)
# extra imported signal TC curves
const SIGNAL_TC_FUNCS = Dict{String,Any}()
if _SIG_CURVES_CFG isa AbstractDict
    for (sig, phs) in _SIG_CURVES_CFG
        phs isa AbstractDict || continue
        pts = get(phs, "TC", nothing)
        if pts isa AbstractDict
            pts = get(pts, "points", nothing)
        end
        if pts isa AbstractVector && !isempty(pts)
            SIGNAL_TC_FUNCS[String(sig)] = _appCurve(pts)
        end
    end
end

# ---------------- recording setup ----------------
_rec_append = START_H > 0 && isfile(joinpath(RUNDIR, "snapshots.csv"))
snap_io = open(joinpath(RUNDIR, "snapshots.csv"), _rec_append ? "a" : "w")
_rec_append || println(snap_io, "step,time_h,id,type,founder,gen,parent,x,y,z," * join(CONC_COLS_SP, ","))
summ_io = open(joinpath(RUNDIR, "summary.csv"), _rec_append ? "a" : "w")
_rec_append || println(summ_io, "time_h,n_tumour,n_genmax,births,deaths_mito,deaths_other,suppressed_div," *
    join(["mean_" * s for s in KEY_SPECIES], ",") * "," * join(["sd_" * s for s in KEY_SPECIES], ",") *
    ",n_stromal")
# Full-model population mean ± SD series for on-demand diagram concentration/flux plots.
const ALL_SPECIES_SP = String.(collect(syms))
species_io = open(joinpath(RUNDIR, "species_series.csv"), _rec_append ? "a" : "w")
_rec_append || println(species_io, "time_h," * join(["mean_" * s for s in ALL_SPECIES_SP], ",") * "," *
    join(["sd_" * s for s in ALL_SPECIES_SP], ","))
ev_io = open(joinpath(RUNDIR, "events.csv"), _rec_append ? "a" : "w")
_rec_append || println(ev_io, "time_h,id,parent,event,cause,gen,founder")

kidx(k) = KEY_IDX[k]
function write_snapshot(step, t_h, cells, stromal)
    for s in stromal
        z = DIM == 3 ? s.pos[3] : 0.0
        println(snap_io, "$step,$t_h,$(s.id),$(s.typ),0,0,0,$(s.pos[1]),$(s.pos[2]),$z," * join(fill("", length(CONC_COLS_SP)), ","))
    end
    for c in cells
        c.alive || continue
        z = DIM == 3 ? c.pos[3] : 0.0
        vals = [c.y[kidx(k)] for k in CONC_COLS_SP]
        println(snap_io, "$step,$t_h,$(c.id),tumour,$(c.founder),$(c.gen),$(c.parent),$(c.pos[1]),$(c.pos[2]),$z," * join(vals, ","))
    end
end

# Treat non-finite solver output as a failed solve (rather than a live NaN cell that
# poisons all population means). Retry once with tighter tolerances/smaller initial dt.
function _solution_finite(sol)
    sol === nothing && return false
    try
        return !isempty(sol.u) && all(isfinite, sol.u[end])
    catch
        return false
    end
end

# Mean and sample SD over finite entries only (non-finite cells are omitted per species
# rather than poisoning the population mean/SD for the whole time course).
function _finite_mean_sd(vals)
    isempty(vals) && return (0.0, 0.0)  # no living cells
    fv = Float64[v for v in vals if isfinite(v)]
    isempty(fv) && return (NaN, NaN)    # living cells exist but none finite for this species
    return (mean(fv), length(fv) > 1 ? std(fv) : 0.0)
end

function _write_population_stats(step_num, t_h, cells, births, deaths_mito, deaths_other, suppressed)
    alive_now = [c for c in cells if c.alive]
    means = Float64[]; sds = Float64[]
    for k in KEY_SPECIES
        j = kidx(k)
        mn, sdv = _finite_mean_sd([c.y[j] for c in alive_now])
        push!(means, mn); push!(sds, sdv)
    end
    gmax = isempty(alive_now) ? 0 : maximum(c.gen for c in alive_now)
    println(summ_io, "$t_h,$(length(alive_now)),$gmax,$births,$deaths_mito,$deaths_other,$suppressed," *
        join(means, ",") * "," * join(sds, ",") * ",$(length(stromal))")
    all_means = Float64[]; all_sds = Float64[]
    for j in 1:length(syms)
        mn, sdv = _finite_mean_sd([c.y[j] for c in alive_now])
        push!(all_means, mn); push!(all_sds, sdv)
    end
    println(species_io, "$t_h," * join(all_means, ",") * "," * join(all_sds, ","))
    return alive_now
end

# ---------------- macro-step loop ----------------
nsteps = round(Int, DURATION_H * 60 / DT_MIN)
step0 = round(Int, START_H * 60 / DT_MIN)
if START_H == 0.0
    write_snapshot(0, 0.0, cells, stromal)
    _write_population_stats(0, 0.0, cells, 0, 0, 0, 0)
    flush(summ_io); flush(species_io); flush(snap_io)
end
header_done = false
treat_done = Ref(TREAT_START_MIN == 0.0 || START_H * 60 > TREAT_START_MIN)  # chunk starting exactly at TREAT_START must still apply mods on its first step
for step in (step0 + 1):nsteps
    t = (step - 1) * DT_MIN            # macro-step start (min, absolute)
    if !treat_done[] && t >= TREAT_START_MIN
        # delayed treatment: scale every alive cell's parameters once, now
        for c in cells
            c.alive || continue
            for (k, mult) in TREAT_MODS
                j = find_param_index(k)
                j === nothing && continue
                c.params[j] = c.params[j] * Float64(mult)
                # (per-solve packing picks up c.params on the next step; nothing else to sync)
            end
        end
        treat_done[] = true
        println("TREATMENT APPLIED at t=$(t/60)h: $TREATMENT")
    end
    treat_on = t >= TREAT_START_MIN
    alive_idx = [i for i in eachindex(cells) if cells[i].alive]
    isempty(alive_idx) && break
    domain_area = DIM == 2 ? π * (DOMAIN_UM / 2)^2 : (4 / 3) * π * (DOMAIN_UM / 2)^3
    tumour_density = length(alive_idx) / domain_area
    base_n = length(alive_idx)
    outcomes = Vector{Any}(undef, base_n)
    Threads.@threads for ii in 1:base_n
        ci = cells[alive_idx[ii]]
        _nikbase, _dose = nik_level(ci.pos, stromal_by_type, SIGNALS, tumour_density, PITCH)
        niklev = nik_tc_global(t) * (1.0 - clamp(_dose * (treat_on ? NIK_DOSE_SCALE : 1.0), 0.0, 1.0))  # NIK-inhibitor treatments scale the dose
        bcr_mult = 1.0
        if C3D_BOOST > 0 && !isempty(FDC_LIST)
            bcr_mult = 1.0 + C3D_BOOST * fdc_contact(ci.pos, FDC_LIST)
        end
        local_dict = Dict{String,Any}("TLR" => tlr_global,
                          "BCR" => (tau -> bcr_global(tau) * bcr_mult * BCR_SCALE * (treat_on ? TREAT_BCR_SCALE : 1.0)),
                          "NIK" => (tau -> niklev))
        for sig in keys(tdParamDict)
            sname = String(sig)
            if !haskey(local_dict, sname)
                local_dict[sname] = get(SIGNAL_TC_FUNCS, sname, zeroFunc)
            end
        end
        typed = pack_typed_params(ci.params, parameterNameList, odeMetaTC.td_indices, tdParamDict, local_dict)
        prob = ODEProblem(odeFuncTC, ci.y, (t, t + DT_MIN), typed)
        sol = try
            if get(ENV, "SPATIAL_NO_CALLBACKS", "0") == "1"  # diagnostic only
                solve(prob, TC_ALG, abstol = 1e-6, reltol = 1e-3,
                      save_everystep = false, dt = 0.1, maxiters = 10^7, force_dtmin = true)
            else
                solve(prob, TC_ALG, callback = ci.cb, abstol = 1e-6, reltol = 1e-3,
                      save_everystep = false, dt = 0.1, maxiters = 10^7, force_dtmin = true)
            end
        catch err
            nothing
        end
        if !_solution_finite(sol)
            sol = try
                if get(ENV, "SPATIAL_NO_CALLBACKS", "0") == "1"
                    solve(prob, TC_ALG, abstol = 1e-7, reltol = 1e-4,
                          save_everystep = false, dt = 0.01, maxiters = 10^7, force_dtmin = true)
                else
                    solve(prob, TC_ALG, callback = ci.cb, abstol = 1e-7, reltol = 1e-4,
                          save_everystep = false, dt = 0.01, maxiters = 10^7, force_dtmin = true)
                end
            catch err
                nothing
            end
        end
        if !_solution_finite(sol)
            sol = nothing
        end
        res = sol === nothing ? nothing :
              (u = copy(sol.u[end]), tend = sol.t[end], terminated = sol.retcode == ReturnCode.Terminated)
        outcomes[ii] = res
    end
    births = 0; deaths_mito = 0; deaths_other = 0; suppressed = 0
    alive_n = base_n  # capacity counts ALIVE cells (dead records are retained for lineage)
    newcells = SCell[]
    for ii in 1:base_n
        ci = cells[alive_idx[ii]]
        res = outcomes[ii]
        _hz = (treat_on ? HAZARD_H : 0.0) * (TREAT_HAZARD_GATED ? (bcr_global(t) > 0 ? 1.0 : 0.3) : 1.0)
        if _hz > 0 && rand(MersenneTwister(hash((ci.id, step, "hazard")))) < _hz * (DT_MIN / 60)
            ci.alive = false; ci.tdeath = t + DT_MIN; ci.cause = "treatment"
            alive_n -= 1; deaths_other += 1
            println(ev_io, "$(ci.tdeath/60),$(ci.id),$(ci.parent),death,treatment,$(ci.gen),$(ci.founder)")
            continue
        end
        if res === nothing
            ci.alive = false; ci.tdeath = t + DT_MIN; ci.cause = "solverfail"
            alive_n -= 1
            deaths_other += 1
            println(ev_io, "$(ci.tdeath/60),$(ci.id),$(ci.parent),death,solverfail,$(ci.gen),$(ci.founder)")
            continue
        end
        uend = res.u
        fate = Int(round(uend[indexOfFateSwitch]))
        tend = res.tend
        # Only callback terminations count as division/death (as in the core full solve);
        # fateSwitch read at a macro-step boundary without termination means "continue".
        terminated = res.terminated
        if terminated && fate == 1 && ci.gen < maxGens
            if treat_on && TREAT_DIV_SUPPRESS > 0 && rand(MersenneTwister(hash((ci.id, step, "divsupp")))) < TREAT_DIV_SUPPRESS
                # Mitotic arrest (vincristine/MMAE): reset cycle state, no daughters (as affectCdhNoNewCells!)
                uend[indexOfMass] *= 0.5; uend[indexOfGM] *= 0.5; uend[indexOfSwitch] = 1
                uend[indexOfBcl2t] = 277; uend[indexOfBclxLt] = 277; uend[indexOfMcl1t] = 277
                uend[indexOfCdh1] = 1.0; uend[indexOfFateSwitch] = 0
                ci.y = Float64.(uend); suppressed += 1
                continue
            end
            if alive_n + 1 > MAX_CELLS
                # Capacity suppression: reset cycle state (as affectCdhNoNewCells!) so the cell
                # keeps cycling without dividing. Without this, Cdh1 stays <0.2 with fateSwitch=1
                # and the Cdh1 callback re-terminates the solve every step (cell frozen, counter inflated).
                suppressed += 1
                uend[indexOfMass] *= 0.5; uend[indexOfGM] *= 0.5; uend[indexOfSwitch] = 1
                uend[indexOfBcl2t] = 277; uend[indexOfBclxLt] = 277; uend[indexOfMcl1t] = 277
                uend[indexOfCdh1] = 1.0; uend[indexOfFateSwitch] = 0
                ci.y = Float64.(uend)
                continue
            end
            uNew = copy(uend); uNew[uNew .< 1e-12] .= 0
            dseed = hash((ci.founder, ci.gen, ci.id))
            uL, uR = sampleInit(uNew, SP_DIVCV, dseed)
            for u in (uL, uR)
                u[indexOfMass] *= 0.5; u[indexOfGM] *= 0.5
                u[indexOfSwitch] = 1; u[indexOfFateSwitch] = 0; u[indexOfCPARP] = 0; u[indexOfCdh1] = 1.0
            end
            # random division direction (reproducible per cell/step)
            drng = MersenneTwister(hash((ci.id, step)))
            dir = randn(drng, DIM); dir ./= sqrt(sum(abs2, dir))
            off = dir .* (PITCH * 0.55)
            idL = Threads.atomic_add!(NEXT_ID, 1); idR = Threads.atomic_add!(NEXT_ID, 1)
            push!(newcells, SCell(idL, ci.founder, ci.gen + 1, ci.id, ci.pos .+ off, Float64.(uL), deepcopy(ci.params), true, tend, 0.0, "", spatial_callbacks(tend, ci.gen + 1 < maxGens)))
            push!(newcells, SCell(idR, ci.founder, ci.gen + 1, ci.id, ci.pos .- off, Float64.(uR), deepcopy(ci.params), true, tend, 0.0, "", spatial_callbacks(tend, ci.gen + 1 < maxGens)))
            ci.alive = false; ci.tdeath = tend; ci.cause = "division"
            alive_n += 1  # -1 mother +2 daughters
            births += 1
            println(ev_io, "$(tend/60),$(ci.id),$(ci.parent),division,,$(ci.gen),$(ci.founder)")
        elseif terminated && fate == 2
            mito = (IDX_CYTO !== nothing && uend[IDX_CYTO] >= 1000) || (IDX_SMAC !== nothing && uend[IDX_SMAC] >= 50)
            ci.alive = false; ci.tdeath = tend; ci.cause = mito ? "mito" : "other"
            alive_n -= 1
            mito ? (deaths_mito += 1) : (deaths_other += 1)
            println(ev_io, "$(tend/60),$(ci.id),$(ci.parent),death,$(ci.cause),$(ci.gen),$(ci.founder)")
        else
            ci.y = Float64.(uend)
            if RB_SINGLE_MODE
                # downcrossing catch-up (affectNeg! equivalent, at macro-step boundary)
                _num = ci.y[indexOfRb] + ci.y[indexOfE2FRb] + ci.y[indexOfpE2FRb]
                (_num / (_num + ci.y[indexOfHypoPRb])) < 0.8 && (ci.y[indexOfSwitch] = 1)
            end
        end
    end
    append!(cells, newcells)
    relax!(cells, stromal, PITCH, DOMAIN_UM / 2)
    # summary for this step (finite entries only per species)
    alive_now = _write_population_stats(step, step * DT_MIN / 60, cells, births, deaths_mito, deaths_other, suppressed)
    flush(species_io)
    if get(ENV, "SPATIAL_NO_RECORD", "0") != "1"  # diagnostic toggle: skip snapshot/summary IO
        flush(snap_io); flush(summ_io); flush(ev_io)
        write_snapshot(step, step * DT_MIN / 60, cells, stromal)
    end
    if get(ENV, "SPATIAL_FORCE_GC", "0") == "1"
        GC.gc(true)  # diagnostic: does explicit collection flatten RSS? (see README)
    end
    if CKPT_EVERY_H > 0 && (step % round(Int, CKPT_EVERY_H * 60 / DT_MIN) == 0 || step == nsteps)
        save_checkpoint(joinpath(RUNDIR, "checkpoint_$(Int(step * DT_MIN / 60))h.bin"))
    end
    if step % 12 == 0 || step == nsteps
        _rss = get(ENV, "SPATIAL_DEBUG_RSS", "0") == "1" ? begin
            for _ln in eachline("/proc/self/status")
                startswith(_ln, "VmRSS") && println("RSS ", _ln)
            end
        end : nothing
        println("step $step/$nsteps t=$(step*DT_MIN/60)h alive=$(length(alive_now)) births=$births deaths_mito=$deaths_mito")
    end
end
close(snap_io); close(summ_io); close(species_io); close(ev_io)
if CKPT_EVERY_H > 0
    # final checkpoint at the chunk boundary even if the population went extinct mid-chunk
    save_checkpoint(joinpath(RUNDIR, "checkpoint_$(Int(nsteps * DT_MIN / 60))h.bin"))
end

# ---- packaged-format cell_events + accurate counts (for lineage_full.py compatibility) ----
evdir = joinpath(RUNDIR, "SSDoutputs", "spatial"); mkpath(evdir)
ev = DataFrame(ID=Int[], motherID=Int[], founderID=Int[], generation=Int[],
               tBirth=Float64[], tDeath=Float64[], fate=Int[], cellsRepresented=Int[], tEnd=Float64[])
TMAX = DURATION_H * 60
for c in cells
    fate = c.cause == "division" ? 1 : (c.alive ? 0 : 2)
    push!(ev, (c.id, c.parent, c.founder, c.gen, c.tbirth, c.tdeath == 0 ? TMAX : c.tdeath,
               fate, 1, c.alive ? TMAX : c.tdeath))
end
sort!(ev, :ID)
CSV.write(joinpath(evdir, "cell_events.csv"), ev)
TmaxI = Int(round(TMAX))
total = zeros(Int, TmaxI); ngen = isempty(ev) ? 0 : maximum(ev.generation)
bygen = zeros(Int, TmaxI, max(ngen, 1))
for r in eachrow(ev)
    lo = max(1, Int(round(r.tBirth))); hi = r.fate == 0 ? TmaxI : min(TmaxI, Int(round(r.tEnd)) - 1)
    hi >= lo && (total[lo:hi] .+= r.cellsRepresented; bygen[lo:hi, r.generation] .+= r.cellsRepresented)
end
outdf = DataFrame("Time_min" => collect(1:TmaxI), "total_cells" => total)
for g in 1:size(bygen, 2); outdf[!, "gen_$(g)"] = bygen[:, g]; end
CSV.write(joinpath(evdir, "accurateCellCounts.csv"), outdf)
_prevwall = 0.0
_tf = joinpath(RUNDIR, "timing.txt")
if START_H > 0 && isfile(_tf)  # accumulate across chunks
    for _ln in eachline(_tf)
        startswith(_ln, "wall_seconds=") && (_prevwall = parse(Float64, split(_ln, "=")[2]))
    end
end
open(_tf, "w") do io
    println(io, "wall_seconds=", round(_prevwall + (time() - T_START_WALL), digits = 1))
    println(io, "threads=", Threads.nthreads())
    println(io, "julia=", VERSION)
    println(io, "runname=", RUNNAME)
    println(io, "treatment=", TREATMENT)
    println(io, "treatment_start_h=", TREAT_START_MIN / 60)
    println(io, "finish=", Dates.now())
end
println("SPATIAL RUN COMPLETE: ", RUNID, " cells_ever=", nrow(ev), " -> ", RUNDIR)
