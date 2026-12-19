# Core multiscale model code extracted from the Julia 1.13.5 TF5 sheet, with
# subsequent compatibility patches for the web app's bulk/spatial drivers
# (RNG compatibility, callbacks, model-module loading and species overrides).
# Equations are unchanged from the upstream TF5 model; review diffs against the
# sheet when updating.

# ===== TF5 sheet cell 2 =====
# this is just to know how long it takes to run the whole worksheet
OverallStartTime = time()

################################################
### all the packages we need are defined here ##
################################################
using Logging
using Dates
using CSV
using DataFrames
using JLD2
using FileIO
using DifferentialEquations, DataFrames
using OrdinaryDiffEqRosenbrock, LinearSolve  # NEW (Julia 1.13): Rodas4/KLUFactorization now live in these split packages (DifferentialEquations no longer re-exports them)
using Plots 
using CSV
using Distributions
using Random
# using SmoothingSplines  # NEW: unused anywhere in this sheet; not in the Julia 1.13 env
using Tables
using DelimitedFiles
using Base.Threads
using BSON: @save, @load
# using Interpolations  # NEW: not available in this env; only saveSpecies (unused now) needed it

using LinearAlgebra
BLAS.set_num_threads(1)
# Add this line to force BLAS to be strictly serial:
LinearAlgebra.BLAS.set_num_threads(1)

const CSV_LOCK = ReentrantLock()

# ===== TF5 sheet cell 4 =====
###########################################################################
### Simulation Parameters #################################################
###########################################################################

###########################################################################
### Simulation File Names #################################################
###########################################################################

global uniqid = string(Dates.now())
global SimName = "Overexpression_and_NIK_stab_100_cells"
global FileName = haskey(ENV, "SPATIAL_OUTDIR") ? joinpath(ENV["SPATIAL_OUTDIR"], SimName*"_"*uniqid) : SimName*"_"*uniqid  # spatial: redirect run dir
 mkpath(FileName)
SaveTiming = false

# check if folders to save outputs exist and generate them if not
if isdir("Downloads/Timings")
else
    mkpath("Downloads/Timings")
end

if isdir("Downloads/Plots")
else
    mkpath("Downloads/Plots")
end

###########################################################################
### Simulation Size #######################################################
###########################################################################
### do we want to incude delays?
delay=false # should we do ODEs or DDEs?

numCells=100 # number of starting cells
global maxTimeTC=float(60*144) # how long should the entire simulation run  # NEW: 144 h to match the packaged reproduction (was 100 h)
maxGens=12 # maximum number of gens in total  # NEW: 12 to match the packaged reproduction (was 8)
startGen=1 # what gen to start out
preSimTime=60*24.0
bcrSignalEnd=12*60

maxTimeToWait=60*60*4; #Maximum number of seconds to wait after sending the
# last cell before giving up
SaveAllCells=true #saving all cell objects generates massive data, if you 
# only care about cell numnbers set this to false
ssSolverAlg = :Rodas4    # Use sparse KLU Rodas4 solver for steady-state solves (faster on sparse ODEs)
tcSolverAlg = :Rodas4    # Use sparse KLU Rodas4 solver for time-course solves (faster on sparse ODEs)
useAutodiff = true  # NEW (Julia 1.13 speed): AutoForwardDiff coloured Jacobian. The finite-diff path (false) is >10x slower on 1.13 (subset: >30 min timeout vs 2.5 min)      # Use colored sparse finite-diff Jacobian (~20 evals instead of full dense Jacobian)
saveSSPerCellCSV = false # Skip per-cell steady-state CSV writes by default to reduce local disk I/O
writeCellCounts = false # NEW (speed): don't write cellCounts.csv (unused downstream; accurate counts are rebuilt from events at export). See updatePlotToCSVNew.
###########################################################################

###########################################################################
### Heterogeiety parameters ###############################################
###########################################################################
preCV=0.11 # how much should we distribute starting parameters for each cell
#preCV=0.0 # how much should we distribute starting parameters for each cell
divCV=0 # If you set this to 0, only a single cell will be simulated for 
#divCV=0.072 # CV of asymmetric division.
# each lineage, which is a good approximation

###########################################################################

###########################################################################
### IKK stuff #############################################################
###########################################################################
# totalIKK=280 #total IKK, IKK cruve scales between 0 and 100% of this value
# basalIKK=totalIKK/100 # 1% at basal and at steady state phase
# # basalIKK=totalIKK/2 # 1% at basal and at steady state phase

# IKKMultiplier=1 # this can be used to scale IKK

# #paramTime=[0,15,30,45,60,90,120,240,360,600,1440,3000,maxTimeTC]
# #paramVals=[0,5,  10,13,19,32, 29, 27, 25, 20,  14,  12, 10]./100
# # IKKParamVals=([1, 2, 7, 13, 19, 32, 29, 27, 25,
# #         20, 14, 12, 10, 8, 4, 2, 1])./100 # IKK activity percentage

# # IKKParamTime=[0, 15, 30 , 45, 60, 90, 120, 240, 360,
# #     600, 1440, 1440*2, 1440*3, 1440*4, 1440*5, 1440*6, 1440*10] # Time 

# IKKParamVals = [1, 1, 2, 7,13,19,  32, 29,  27,  20,  10,   1,     0,      0,      0,      0,      0]./100;
# IKKParamTime = [0, 15,30,45,60,90, 120,240, 360, 600, 1440, 1440*2, 1440*3, 1440*4, 1440*5, 1440*6, 1440*10]; 

# IKKParamVals = [1, 1, 2, 7,13,19,  32, 32,  32,  32,  32,   32,     32,      32,      32,      32,      32]./100;
# IKKParamTime = [0, 15,30,45,60,90, 120,240, 360, 600, 1440, 1440*2, 1440*3, 1440*4, 1440*5, 1440*6, 1440*10]; 

# IKKParamVals = [1, 1, 1, 1,1,1,  1, 1,  1,  1,  1,   1,     1,      1,      1,      1,      1]./100;
# IKKParamTime = [0, 15,30,45,60,90, 120,240, 360, 600, 1440, 1440*2, 1440*3, 1440*4, 1440*5, 1440*6, 1440*10]; 


# IKKParamVals = [50,50,50]./100;
# IKKParamTime = [0, 1440, 1440*10]; 
    # points for the above percentages
###########################################################################

###########################################################################
### Death stuff ##########################################################
##########################################################################
ligandDose = 1.0 #the default value is 1.0, this provides a basal death 
# signal that will lead to cell death unless balanced by a survival signal
###########################################################################


###########################################################################
### Plotting parameters ###################################################
###########################################################################
plotSpacing=0.25 # how to space out the lineage tree
crossSize=0.1; # how big the crosses should be when a cell dies
###########################################################################

###########################################################################
### File locations  ######################################################
###########################################################################
### set up where CSV2Julia is
locationOfCSV2Julia=joinpath(@__DIR__,"multiscaleModel_TF7_fast","csv2Julia","csv2model-multiscale.py")  # NEW: path (sheet now lives in folder root)
#we use the same initial conditions at the PNAS paper 2019 Mitchell Roy et al.
fullModelInitFile=joinpath(@__DIR__,"multiscaleModel_TF7_fast","initialConditions","fullModelInits-Copy1.csv")  # NEW: path
moduleDefinitionFilesFolder=joinpath(@__DIR__,"multiscaleModel_TF7_fast","moduleDefinitionFiles")*"/"  # NEW: path (an overrides cell below repoints this to a run-local copy)
global locationOfFixSpecies=joinpath(@__DIR__,"multiscaleModel_TF7_fast","utilityFunctions")*"/"  # NEW: path

###########################################################################
### Plotting options  #####################################################
###########################################################################
#colour for lineage tree output plot
thisColorPalette=palette(:seaborn_colorblind,maxGens);

# ===== TF5 sheet cell 6 =====
###########################################################################
### Mutation stuff ########################################################
### In this part down here, all the SimNames are defined, so in this ###### 
### case the simulation equals a SimName. Before the variable was called ##
### patient, but this was confusing then simulating normal B-cells ########
###########################################################################
### I left in one example, but in the original file there were much #######
### more different conditions which can be looked at as examples ##########
###########################################################################

# SimName = "test_141222b"

# conditions=["WT","Myc_x1.5","Bcl2_x1.5","double hit"]
# paramsToChange=[["k2_scalingNumber-NFkB"],
#                 ["k1_mycExp-linking","k2_scalingNumber-NFkB"],
#                 ["k1_bcl2Exp-linking","k2_scalingNumber-NFkB"],
#                 ["k1_bcl2Exp-linking","k1_mycExp-linking","k2_scalingNumber-NFkB"]]
# modifyAmount=[[1.0],[1.5,1.0],[1.5,1.0],[1.5,1.5,1.0]]

###########################################################################

# ===== TF5 sheet cell 8 =====
################################################
### function to generate mutation combos #######
################################################
function generateScanCombos(DoseRange,ParamRange,ConditionNames,conditions,paramsToChange,modifyAmount,SSCondition)
    for i in DoseRange
        for j in DoseRange
            push!(modifyAmount,vcat(repeat([i],1,length(ParamRange[1][:]))',repeat([j],1,length(ParamRange[2][:]))')) 
            push!(paramsToChange,vcat(ParamRange[1][:],ParamRange[2][:]))
            if i==1 && j==1
                push!(conditions,SSCondition)
            elseif i==1
                push!(conditions,ConditionNames[2]*"_"*string(j))
            elseif j==1
                push!(conditions,ConditionNames[1]*"_"*string(i))
            else
                push!(conditions,ConditionNames[3]*"_"*string(i)*"_"*string(j))
            end
        end
    end
    (conditions,paramsToChange,modifyAmount)
end

# ===== TF5 sheet cell 10 =====
function myLogNormal(m,std)
    γ = 1+std^2/m^2
    μ = log(m/sqrt(γ))
    σ = sqrt(log(γ))

    return LogNormal(μ,σ)
end

# ===== TF5 sheet cell 12 =====
using Random # ensure this is imported at the top

# Julia 1.6 used MersenneTwister as the default RNG and seeded integer seeds via
# make_seed(n) = [UInt32(n)] (little-endian words) passed straight to dSFMT.
# Julia 1.13 seeds MersenneTwister through SeedHasher instead, which gives a
# different founder parameter cohort for the same seed.  Reproduce the Julia 1.6
# stream so seed=123 matches the packaged NB02/NB06 reference runs.
function legacy_seed_words(n::Integer)
    n < 0 && throw(DomainError(n, "seed must be non-negative"))
    words = UInt32[]
    while true
        push!(words, UInt32(n & 0xffffffff))
        n >>= 32
        n == 0 && break
    end
    return words
end

function legacy_mersenne_twister(seed::Integer)
    r = MersenneTwister(0)
    words = legacy_seed_words(seed)
    if isdefined(Random, :initstate!)
        Random.initstate!(r, words, seed)
    else
        Random.seed!(r, words)
    end
    return r
end

# Julia 1.6's Ziggurat normal sampler (log-based tail branch, as shipped with
# Distributions 0.25.45 used by the NB02 pipeline). Recent Julia/Distributions
# use log1p and a dedicated truncated-normal sampler, which changes the founder
# parameter matrix even if the uniform stream is identical.
function legacy_randn_unlikely(rng, idx, rabs, x)
    if idx == 0
        while true
            xx = -Random.ziggurat_nor_inv_r * log(rand(rng))
            yy = -log(rand(rng))
            yy + yy > xx * xx && return (rabs >> 8) % Bool ? -Random.ziggurat_nor_r - xx : Random.ziggurat_nor_r + xx
        end
    elseif (Random.fi[idx] - Random.fi[idx+1]) * rand(rng) + Random.fi[idx+1] < exp(-0.5 * x * x)
        return x
    else
        return legacy_randn(rng)
    end
end

function legacy_randn(rng::AbstractRNG)
    r = Random.rand(rng, Random.UInt52Raw())
    r &= 0x000fffffffffffff
    rabs = Int64(r >> 1)
    idx = rabs & 0xFF
    x = ifelse(r % Bool, -rabs, rabs) * Random.wi[idx+1]
    rabs < Random.ki[idx+1] && return Float64(x)
    return legacy_randn_unlikely(rng, idx, rabs, x)
end

function legacy_truncated_normal(rng::AbstractRNG, mu::Float64, sigma::Float64,
                                 lower::Float64, upper::Float64, dims::Int...)
    A = Array{Float64}(undef, dims...)
    for i in eachindex(A)
        while true
            x = mu + sigma * legacy_randn(rng)
            if lower <= x <= upper
                A[i] = x
                break
            end
        end
    end
    return A
end

function sampleInit(y0, cv, seedID)
    distribution = Truncated(myLogNormal(1, cv), 0, Inf)
    
    # Mix the cell ID and thread ID to guarantee a unique, isolated seed per execution
    combined_seed = hash(seedID, hash(Threads.threadid()))
    rng = MersenneTwister(combined_seed) 
    
    scaling = rand(rng, distribution)
    
    ynew = y0 .* scaling
    scalingInv = 1 + (1 - scaling)
    ynewinv = y0 .* scalingInv
    
    return abs.(ynew), abs.(ynewinv)
end

# ===== TF5 sheet cell 14 =====
# these are the functions that simon tested to prevent proliferation of a small population of cells forever
# i removed the old functions here for simplicity but they can be found in the original file

function inputFunc(t) 
#     return maximum([-(atan((t/2)-20)-1.5)/25,0])
#    return -(atan((t/10)-20))/3+(π/2)/3
    return  -(atan((t-240)*0.1))/30+(π/2)/30
end

function inputFuncSS(t)
        return 0    
end

function inputFuncHigh(t)
#    return -(atan((t-1)*20)/30) +  (π/2)/30
    return -(atan((t-240)*3)/300) +  (π/2)/300 
end



function NIKinputFunc2(t)
    if (t/480)<=2*π
        return (3*(cos(t/480))/8)+0.375
    else
        return 0.75
    end
end
    
function NIKFuncSS(t)
    return 0.75
end

bcrSignalSS=inputFuncSS
tlrSignalSS=inputFuncSS
bcrSignalTC=inputFunc
tlrSignalTC=inputFuncHigh
nikSignalSS=NIKFuncSS
nikSignalTC=NIKinputFunc2

# ===== TF5 sheet cell 16 =====
tdParamDict=Dict("TLR"=>"k2_LPSmod-TLR",
    "BCR"=>"k3_signal-BCR",
#     "RASBCR"=>"k3_RasBCRsignal-Ras",
    "NIK"=>"nik_deg_mod-NFkB-new")

# these global placeholder functions are overwritten and represent the current functions for the current condition
#inputFuncDict=Dict("TLR"=>t->0,"BCR"=>t->0,"RASBCR"=>t->0,"NIK"=>t->0)
inputFuncDict=Dict("TLR"=>t->0,"BCR"=>t->0,"NIK"=>t->0)

# ===== TF5 sheet cell 18 =====
function combineModels()
    ################################################
    ### Create a combined model from the modules ###
    ################################################
    #first lets tell Julia where the files are
    # APP-COPY PATCH: module list / linking module overridable via env (custom models), defaults = TF7 combined.
    modulesToInclude=isempty(get(ENV, "BCELL_MODEL_MODULES", "")) ? ["TLR","BCR","NFkB-new","cellCycle","apoptosis-new","differentiation"] : split(get(ENV, "BCELL_MODEL_MODULES", ""), ",")
    linkingModuleName=get(ENV, "BCELL_MODEL_LINKING", "linking2023")
    combinedModelLocation=FileName*"/combinedModelDefinitionFiles/"
    mkpath(combinedModelLocation)


    #first lets load the linking file so we know to skip any reactions 
    #which are doubly described by the linking file and one of the modules
    linkingReactions=""
    if(delay)
        linkingReactions = DataFrame(CSV.File(moduleDefinitionFilesFolder*linkingModuleName*"/reactions_withDelay.csv",stringtype=String,types=String))
    else
        linkingReactions = DataFrame(CSV.File(moduleDefinitionFilesFolder*linkingModuleName*"/reactions.csv",stringtype=String,types=String))
    end
    linkingParameters = DataFrame(CSV.File(moduleDefinitionFilesFolder*linkingModuleName*"/parameters.csv",stringtype=String,types=String))
    linkingrateLaws = DataFrame(CSV.File(moduleDefinitionFilesFolder*linkingModuleName*"/rateLaws.csv",stringtype=String,types=String))

    #missing values mess things up so replace with empty strings
    replace!(linkingReactions.Substrate, missing => "")
    replace!(linkingReactions.Products, missing => "")

    #we know we need all the linking reactions in the combined model
    reactionsCombined=linkingReactions
    parametersCombined=linkingParameters
    linkingParameters[:,1]=linkingParameters[:,1].*("-"*"linking")
    theseParams=linkingReactions.Parameters
    replacementParams=""
    newParams=theseParams
    thisLine=1
    for param in theseParams
        if ismissing(param)
            thisLine=thisLine+1
        else
            eachParam=split(param," ")
            eachParam=[i*"-"*"linking" for i in eachParam]
            replacementParams=join(eachParam," ")
            newParams[thisLine]=replacementParams
            thisLine=thisLine+1
        end
    end
    linkingReactions.Parameters=newParams
    rateLawsCombined=linkingrateLaws

    # loop through each model
    for mod in modulesToInclude
        print("adding $(mod) module\n")

        thisModule=moduleDefinitionFilesFolder*mod
        #the NFkB file can have delays but the rest do not
        reactionFile=""
        if mod=="NFkB-new" && delay
            reactionFile=thisModule*"/reactions_withDelay.csv"
        else
            reactionFile=thisModule*"/reactions.csv"
        end
        parameterFile=thisModule*"/parameters.csv"
        rateLawsFile=thisModule*"/rateLaws.csv"

        parameterDF = CSV.read(parameterFile,DataFrame,stringtype=String,types=String)
        rateLawDF = CSV.read(rateLawsFile,DataFrame,stringtype=String,types=String)
        reactionDF = CSV.read(reactionFile,DataFrame,stringtype=String,types=String)
        #not every entry in the reaction database is filled in and missing data can cause a problem
        replace!(reactionDF.Substrate, missing => "")
        replace!(reactionDF.Products, missing => "")

        #keep track of rows to remove
        #these are rows that appear in individual module reaction files 
        #and are replaced by reactions in the linking module.
        rowsToRemove=[]
        thisRow=1
        for row in eachrow(reactionDF)
            if nrow(linkingReactions[(linkingReactions[!,"Substrate"].==row.Substrate).&(linkingReactions[!,"Products"].==row.Products),:])>0
                println("removing: $(row.Substrate) -> $(row.Products) as it is included in linking file\n")
                push!(rowsToRemove,thisRow)
            end
            thisRow=thisRow+1
        end
        delete!(reactionDF, rowsToRemove)
        print("adding module $(mod) to combined reaction array\n")

        #we need to append a module ID on each parameter name in the reactions file 
        #because some parameters have the same name in multiple modules
        theseParams=reactionDF.Parameters
        replacementParams=""
        newParams=theseParams
        thisLine=1
        for param in theseParams
            eachParam=split(param," ")
            eachParam=[i*"-"*mod for i in eachParam]
            replacementParams=join(eachParam," ")
            newParams[thisLine]=replacementParams
            thisLine=thisLine+1
        end
        reactionDF.Parameters=newParams
        append!(reactionsCombined,reactionDF)

        #do the same, prepending in the parameters file for the combined model
        parameterDF = CSV.read(parameterFile,DataFrame,stringtype=String,types=String)
        rowsToRemove=[]
        thisRow=1
        for row in eachrow(parameterDF)
            if nrow(linkingParameters[(linkingParameters[!,"parameter"].==row.parameter),:])>0
                print("removing: $(row.parameter) as it is included in linking file\n")
                push!(rowsToRemove,thisRow)
            elseif occursin("p[",row.value)
                print("removing: $(row.parameter) as it includes p[t]\n")
                push!(rowsToRemove,thisRow)
            end

            thisRow=thisRow+1
        end
        delete!(parameterDF, rowsToRemove)

        theseParams=parameterDF.parameter
        parameterDF.parameter=parameterDF.parameter.*("-"*mod)

        append!(parametersCombined,parameterDF)

        #rate law duplication seems ok and unambiguous for now
        rateLawsDF=CSV.read(rateLawsFile,DataFrame;stringtype=String,types=String)
        append!(rateLawsCombined,rateLawsDF)

        print("finished $(mod)\n\n")
    end
    #write out the combined model
    CSV.write(combinedModelLocation*"reactions.csv", reactionsCombined)
    CSV.write(combinedModelLocation*"parameters.csv", parametersCombined)
    CSV.write(combinedModelLocation*"rateLaws.csv", rateLawsCombined)
    print("finished combining all modules\n")
    return combinedModelLocation
end

# ===== TF5 sheet cell 20 =====
function getWhichParamsToDistribute(combinedModelLocation)
    ################################################
    ###### Create distributed starting states ######
    ################################################
    distributeDict=Dict()
    #reload parameter file from CSV
    parametersFile = DataFrame(CSV.File(combinedModelLocation*"parameters.csv",types=Dict(:parameter=>String, :value=>String, :distribute=>Int64)))
    thisDist=truncated(Normal(1.0, preCV); lower=0.0)
    #     mkpath(distributedCombinedModelLocation)
    #     #for every starting cell required
    thisParams=deepcopy(parametersFile)
    originalParams=deepcopy(thisParams)

    distributedCombinedModelLocation="distrbutedCombinedModelDefinitionFiles/"
    #mkpath(distributedCombinedModelLocation)
   # println(thisParams[thisParams.parameter .== paramsToChange[1],"value"])
    totalParameters=0
    #loop through every parameter and determine if it is meant to be distributed
    for j in 1:size(thisParams,1)
        global distributeDict[thisParams[j,1]]=thisParams[j,3]
        totalParameters+=1
    end
    @info("identifying which params to distribute \n");flush(io)
    println("identifying which params to distribute\n")
    return distributeDict,totalParameters
end

# ===== TF5 sheet cell 22 =====
function buildModels(combinedModelLocation)
    ################################################
    ############### build the model(s) #############
    ################################################
    mkpath(FileName*"/modelFiles/")

    #identify the three CSV sheets that describe the model
    reactionsFile=combinedModelLocation*"reactions.csv"
    parametersFile=combinedModelLocation*"parameters.csv"
    rateLawsFile=combinedModelLocation*"rateLaws.csv"


    #build a command to execute csv2julia
    location=[locationOfCSV2Julia]
    arguments=[reactionsFile, parametersFile, rateLawsFile,"odeMultiscaleModelTC.jl","param"]
    cmd=`python3 $locationOfCSV2Julia $arguments`

    #lets run csv2julia (requires python to be installed)
    run(cmd)
    
    #pop the outputs in a modelFiles folder
    mv("odeMultiscaleModelTC.jl",FileName*"/modelFiles/odeMultiscaleModelTC.jl", force=true)
    mv("scanIncludes.jl",FileName*"/modelFiles/scanIncludes.jl", force=true)
    mv("variableNames.jl",FileName*"/modelFiles/variableNames.jl", force=true);

    # let's regenerate a model to be used with the SS too.
    arguments=[reactionsFile, parametersFile, rateLawsFile,"odeMultiscaleModelSS.jl","param"]
    cmd=`python3 $locationOfCSV2Julia $arguments`
    # run csv2julia
    run(cmd)
    mv("odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl", force=true)
end

# ===== TF5 sheet cell 24 =====
function loadInitialConditions()
################################################
########## Load the initial conditions #########
################################################
    include(FileName*"/modelFiles/variableNames.jl")
    InitConds=zeros(Float64, length(syms)) # Store initial conditions as a 1D vector for sparse KLU solver compatibility

    fullModelInits=CSV.read(fullModelInitFile,DataFrame)
    for i=1:size(fullModelInits,1)
        #printlnf(fullModelInits[i,1])
        indexOfThisVar=findfirst(x->fullModelInits[i,1]==x,syms)
        if indexOfThisVar !== nothing
            InitConds[indexOfThisVar]=fullModelInits[i,2]
        end
    end


    #all initial conditions loaded, saving to a CSV file for future reference.
    df=DataFrame(x1=InitConds) # Match 1D InitConds vector when building the DataFrame
    insertcols!(df, 1, :names=>syms)
    mkpath(FileName*"/SSDoutputs/")
    mkpath(FileName*"/SSDoutputs/processedCells")
    mkpath(FileName*"/SSDoutputs/unprocessedCells")
    mkpath(FileName*"/SSDoutputs/cellsInProgress")
    CSV.write(FileName*"/SSDoutputs/initialConditions.csv",df);
    println("Initial conditions loaded")
    return InitConds
end

# ===== TF5 sheet cell 26 =====
################################################
###### define a structure to store cells #######
################################################
mutable struct cell
    generation::Int64
    ID::Int64
    motherCellID::Int64
    founderCellID::Int64
    ODEFile::String
    fate::Int64 #0 = unknown, 1 = division, 2 = death
    tBirth::Float64
    tDeath::Float64
    solutionObject #the entire solution object. If you don't need this comment it out for efficiency.
    y0::AbstractArray{Float64} #initial conditions (accepts 1D Vector for sparse solver and 2D Matrix for compatibility).
    yCoord::Float64 #for plotting lineage trees
    leftDaughterID::Int64
    rightDaughterID::Int64
    parameterList
    parameterNameList::Vector{String}
    cellsRepresented::Int64
    #newSwitch::Int64
end

# ===== TF5 sheet cell 28 =====
################################################
########### define all the callbacks ###########
################################################
#first lets define the switch event for the cell cycle ribosome usage.
function condition(cellcycle,t,integrator) # Event when event_f(u,t) == 0
    #include(FileName*"/modelFiles/variableNames.jl")
    #numberator: Rb + E2F:Rb +  pE2F:Rb
    #denominator: Rb + E2F:Rb +  pE2F:Rb + hypophosphorylated Rb
    numerator= cellcycle[indexOfRb]+cellcycle[indexOfE2FRb]+cellcycle[indexOfpE2FRb];  #ACTIVE RB
    denominator = numerator+cellcycle[indexOfHypoPRb]; #TOTAL RB

    #GM growth (biosynthesis of ribosomes and all necessary machinery)
    #previous iterations had numerator/denominator<0.8
    #diffEq.jl requires a function that hits 0
    (numerator/denominator)-0.8
end

function affect!(integrator)
  #update r31Switch to 0
  integrator.u[indexOfSwitch] = 0
end
function affectNeg!(integrator)
  #update r31Switch to 1
  integrator.u[indexOfSwitch] = 1
end


function conditionCdh(cellcycle, t, integrator)
#     # Check if less than 60 minutes have passed since this cell was born/started
#     # integrator.sol.prob.tspan[1] dynamically fetches 'thisCell.tBirth' for the current simulation
#     if (t - integrator.sol.prob.tspan[1]) < 60.0
#         return -1.0
#     end
    
    return cellcycle[indexOfCdh1] - 0.2
end

function affectCdh!(integrator)
  # SAFETY: If an event is flagged within the first 60 minutes of this cell's lifespan, ignore it
  if (integrator.t - integrator.sol.prob.tspan[1]) < 60.0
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

function affectCdhNoNewCells!(integrator)
  # SAFETY: Quietly ignore premature steady-state crossings
  if (integrator.t - integrator.sol.prob.tspan[1]) < 60.0
    return
  end

  integrator.u[indexOfMass] = 0.5 * integrator.u[indexOfMass]
  integrator.u[indexOfGM] = 0.5 * integrator.u[indexOfGM]
  integrator.u[indexOfSwitch] = 1
  integrator.u[indexOfBcl2t] = 277
  integrator.u[indexOfBclxLt] = 277
  integrator.u[indexOfMcl1t] = 277
  integrator.u[indexOfCdh1] = 1.0   
  
  auto_dt_reset!(integrator)
end

#now lets define the cell death events
function conditionCPARP(species,t,integrator) # Event when event_f(u,t) == 0 

      #triggers when Cdh1 crosses 0.2 in the positive direction
      species[indexOfCPARP]-2500
end
#in multiscale modeling this should introduce two new simulations, but for now lets just divide this one cell
function affectCPARP!(integrator)
  #uncomment the below lines to restore death, made cells immortal for testing
  #kill the cell and the integration
  integrator.uprev[indexOfFateSwitch]=2 #death
  integrator.u[indexOfFateSwitch]=2
  #step!(integrator)    
  terminate!(integrator)
end

# Here i took out the function affectCdhNoNewCells!(integrator) and some old function getCallbackSets, 
# there were several and i just left the one in that was not commented out

function getCallbackSets()
    # cb: ContinuousCallback(condition, affect_upcrossing!, affect_downcrossing!)
    cb = ContinuousCallback(condition, affect!, affectNeg!, save_positions=(true,true))

    # CORRECTED ORDER: Action in the 2nd slot (upcrossing), nothing in the 3rd slot (downcrossing)
    cb2 = ContinuousCallback(conditionCdh, affectCdh!, nothing, save_positions=(true,true))
    cb3 = ContinuousCallback(conditionCPARP, affectCPARP!, nothing, save_positions=(true,true))

    # Apply the same fix to your steady-state array slot
    cb4 = ContinuousCallback(conditionCdh, affectCdhNoNewCells!, nothing, save_positions=(true,true))

    cbs = CallbackSet(cb, cb2, cb3)
    cbNoDivision = CallbackSet(cb, cb3)
    cbSteadyState = CallbackSet(cb, cb4)

    println("All callbacks defined")
    return cbs, cbNoDivision, cbSteadyState
end

# ===== TF5 sheet cell 30 =====
function updatePlotToCSVNew(founderID, gen, fateTime)
    # NEW quiet: @info("running update plot new for ID: "*string(founderID)*"\n");flush(io)
    
    lock(CSV_LOCK) do
        global treeArray[founderID,gen]=fateTime
        global treeArray[founderID,end]=gen
        
        # NEW (speed): the whole cellCounts.csv slice/repeat/write block is guarded by
        # writeCellCounts (default false, cell 4). treeArray above is still updated;
        # accurate counts are rebuilt from cell events at export (see save-cells section).
        if writeCellCounts
        cellsRepresented = 2^(gen-1)
        startTime = gen == 1 ? 1 : treeArray[founderID, gen-1]
        
        try
            if startTime != fateTime
                toWriteCellCounts = zeros(1, Int64(round(maxTimeTC)))
                toWriteCellCounts[Int64(round(startTime)):Int64(minimum([round(maxTimeTC), round(maximum([fateTime-1, startTime+1]))]))] .= (1 * gen)
                toWriteCellCounts = repeat(toWriteCellCounts, cellsRepresented, 1)
                
                CSV.write(FileName*"/cellCounts.csv", Tables.table(toWriteCellCounts), writeheader=false, append=true, newline='\n')
                
                message = "cellCounts.csv updated between: "*string(Int64(round(startTime)))*", and: "*string(Int64(round(fateTime)))*", with "*string((1*gen))*"\n"
                @info(message); flush(io)
            end
        catch err
            @info("couldn't write to cellCounts.csv "*string(err)*"\n"); flush(io)
        end
        end # NEW: end writeCellCounts guard
    end # The lock automatically releases here
end

# ===== TF5 sheet cell 31 =====
function generateProb(delay,y0,preSimTime,params)
    global symsSymbol
    if delay
        f=DDEFunction(odeMultiscaleModelSS!,syms=symsSymbol)
        h(p,t)=y0
        prob=DDEProblem(f,y0,h,(0.0,preSimTime),params)
    else
        # Use pre-built sparse ODEFunction with Jacobian sparsity pattern and graph coloring
        prob=ODEProblem(odeFuncSS,y0,(0.0,preSimTime),params)
    end
    return prob
end

# ===== TF5 sheet cell 33 =====
# Models without cell-cycle/apoptosis modules (e.g. BCR/TLR/NF-kB-only paper
# models) have no division/death callback species. Skip the cell-cycle event
# callbacks in that case instead of dereferencing absent species indexes.
function _has_cellcycle_callbacks()
    return indexOfRb !== nothing && indexOfCdh1 !== nothing && indexOfCPARP !== nothing &&
           indexOfMass !== nothing && indexOfFateSwitch !== nothing &&
           indexOfSwitch !== nothing && indexOfNewSwitch !== nothing
end

function findSSOfCell(InitConds,delay,preSimTime,distributeDict,paramVals,parameterNameList,ID)
    # Local 1D copy avoids mutating shared InitConds across threads and matches sparse solver input
    u0 = copy(vec(InitConds))
    indexOfBcl2t !== nothing && (u0[indexOfBcl2t]=277.0)
    indexOfBclxLt !== nothing && (u0[indexOfBclxLt]=277.0)
    indexOfMcl1t !== nothing && (u0[indexOfMcl1t]=277.0)
    indexOfLigand !== nothing && (u0[indexOfLigand]=0.0)

    # Pack numeric parameters and time-dependent functions into concrete TypedParams to avoid Vector{Any} slowdowns
    typedParams = pack_typed_params(paramVals, parameterNameList, odeMetaSS.td_indices, tdParamDict, inputFuncDict)

    prob=generateProb(delay,u0,preSimTime,typedParams)
    ssAlg = make_strategyA_solver(ssSolverAlg; autodiff=useAutodiff) # Sparse KLU solver configured for our sparse Jacobian

    if saveSSPerCellCSV
        thisSol=solve(prob, ssAlg, callback = _has_cellcycle_callbacks() ? cbSteadyState : CallbackSet(),
                                          abstol = 1e-6, reltol = 1e-3, saveat=60.0, 
                                          dt = 0.1, maxiters = 1e7,force_dtmin = true)    
        df=DataFrame(thisSol)
        CSV.write(FileName*"/SSDoutputs/preSimPerCell/preSimCell-"*string(ID)*".csv",df)
    else
        # Skip saving intermediate steady-state steps and per-cell CSV to reduce memory and local disk I/O
        thisSol=solve(prob, ssAlg, callback = _has_cellcycle_callbacks() ? cbSteadyState : CallbackSet(),
                                          abstol = 1e-6, reltol = 1e-3, save_everystep=false, save_start=false,
                                          dt = 0.1, maxiters = 1e7,force_dtmin = true)
    end
    
    initSol=copy(thisSol.u[end])  # NEW (1.13): sol[end] is a scalar now; last state is .u[end] # Copy final steady-state vector cleanly for the time-course initial condition
    
    indexOfCdh1 !== nothing && (initSol[indexOfCdh1]=1)
    indexOfIRF4 !== nothing && (initSol[indexOfIRF4]=0)
    indexOfAID !== nothing && (initSol[indexOfAID]=0)
    indexOfBlimp1 !== nothing && (initSol[indexOfBlimp1]=0)
    indexOfPax5 !== nothing && (initSol[indexOfPax5]=1)
    indexOfBcl6 !== nothing && (initSol[indexOfBcl6]=0)
    indexOfCPARP !== nothing && (initSol[indexOfCPARP]=0)

    indexOfLigand !== nothing && (initSol[indexOfLigand]=ligandDose)

    
    return  initSol
end

# ===== TF5 sheet cell 35 =====
################################################
###### define the createCell function ##########
################################################
# this function simply saves a bunch of new cell objects to the unprocessed cells folder

# NEW (necessary for exact reproduction): reset apoptotic-execution species to basal
# values in every newborn (gen==1 after SS). The packaged sheet's safeguard: a few SS
# solves converge to an apoptotic state and would die within minutes of birth.
const APOP_EXEC_SPECIES = ["C8", "C3", "C6", "CPARP", "cCytoC", "cSmac", "AMito",
                           "Apop", "Apop_pC3", "Bax4_Mito", "tBid", "tBidm",
                           "aBax", "aBak", "Bax2", "Bax4", "Bak2", "Bak4", "Bax2_Mito", "Bak2_Mito", "Bak4_Mito",
                           "MBax", "MBak", "aBim", "aPuma", "aNoxa", "mBim", "mPuma", "tBidm"]
function reset_birth_apoptosis!(y0)
    names = String.(syms)
    for name in APOP_EXEC_SPECIES
        idx = findfirst(==(name), names)
        if idx !== nothing && idx <= length(InitConds) && idx <= length(y0)
            y0[idx] = InitConds[idx]
        end
    end
    return y0
end

function createCell(y0,gen,startTime,yCoord,hist,delay,founderCellID,odeFile,motherCellID,paramVals,parameterNameList,cellsRepresented)
    global nextFreeCellID
    ID=Threads.atomic_add!(nextFreeCellID, 1)
    message="new cell gen: "*string(gen)*". startTime:"*string(startTime)*". ID: "*string(ID)*". yCoord: "*string(yCoord)*"\n"
    # NEW quiet: @info(message); flush(io)
    startTime=float(startTime)
#     global indexOfCdh1
#     global indexOfCPARP
#     global indexOfFateSwitch
#     global mechanicalDeathTime
#     global startGen
#     global distribute
#     global preCV
#     global distributeDict
    fate=0
    tDeath=0
        

    
    if gen==1
        # NEW quiet: @info("finding SS of cell "*string(ID)*".\n"); flush(io)
        y0 = findSSOfCell(InitConds,delay,preSimTime,distributeDict,paramVals,parameterNameList,ID)
        y0 = reset_birth_apoptosis!(y0)  # NEW: see APOP_EXEC_SPECIES above
        # NEW quiet: @info("SS found of cell "*string(ID)*".\n"); flush(io)
        df=DataFrame(x1=vec(y0)) # Match 1D y0 vector when writing per-cell initial conditions CSV
        CSV.write(FileName*"/SSDoutputs/initCondsPerCell/initConds-"*string(ID)*".csv",df)
        
        #parameters to change between SS and dynamic phase here
#         #lets stabilise NIK!

#         indexOfParam=findfirst(x->"k1_NIKConstDeg-NFkB"==x,parameterNameList)
#         paramVals[indexOfParam]=paramVals[indexOfParam]./10
    end
#     if gen==maxGens
#         y0[indexOfLigand]=10
#     end
    
#    "k2_LPSmod-TLR" #parameterNameList[156]=t->TLRFunc(t)

    
    
    # we have to remove the time dependent parameters (functions) before
    # saving otherwise we won't be able to load the cell.
    lengthOfParamList=length(parameterNameList)
     for paramIndex in 1:lengthOfParamList
        if paramVals[paramIndex] isa Float64 || paramVals[paramIndex] isa Int64
        else
            paramVals[paramIndex]="tdfunc"
        end
    end   
    
    
#     thisCell=cell(gen,ID,motherCellID,founderCellID,odeFile,fate,startTime,0.0,nothing,y0,yCoord,0.0,0.0,paramVals,parameterNameList,cellsRepresented)
    thisCell=cell(gen,ID,motherCellID,founderCellID,odeFile,fate,startTime,0.0,nothing,y0,yCoord,0.0,0.0,paramVals,parameterNameList,cellsRepresented)
    # NEW quiet: @info("About to save cell "*string(ID)*".\n"); flush(io)
    unprocessedLocation=joinpath(FileName*"/SSDoutputs/", "unprocessedCells/")
    

    
    
    #save(unprocessedLocation*"cell_"*string(ID)*".jld2", "thisCell",thisCell)
    @save unprocessedLocation*"cell_"*string(ID)*".jld2" thisCell # Same as above
    return ID
end

# ===== TF5 sheet cell 55 =====
# we need this function to fix species
include(locationOfFixSpecies*"fixSpecies.jl")
include(locationOfFixSpecies*"fastSolverUtils.jl") # Load TypedParams, sparse Jacobian coloring, and KLU solver utilities

# ===== TF5 sheet cell 56 =====
# NEW (quiet): logger filtering SciMLBase Warn records (per-solve retcode deprecation
# warnings flooded the log file). Everything else is logged as with SimpleLogger.
if !@isdefined(SciMLQuietLogger)
    struct SciMLQuietLogger <: AbstractLogger
        dest::IO
    end
end
Logging.shouldlog(::SciMLQuietLogger, level, _module, group, id) =
    !(level == Logging.Warn && _module === getfield(DifferentialEquations, :SciMLBase))
Logging.min_enabled_level(::SciMLQuietLogger) = Logging.Info
Logging.catch_exceptions(::SciMLQuietLogger) = true
function Logging.handle_message(l::SciMLQuietLogger, level, message, _module, group, id, file, line; kwargs...)
    println(l.dest, "[", level, "] ", message)
end

# NEW: pre-declare globals assigned by prepareForSim's included generated files (Julia 1.13 world-age fix)
global syms, symsSymbol, paramVals, parameterNameList, tdParamIndices, InitConds,
       distributeDict, totalParameters, odeFuncSS, odeMetaSS, odeFuncTC, odeMetaTC, io,
       indexOfRb, indexOfE2FRb, indexOfpE2FRb, indexOfHypoPRb, indexOfSwitch, indexOfCdh1,
       indexOfFateSwitch, indexOfCPARP, indexOfMass, indexOfGM, indexOfIRF4, indexOfAID,
       indexOfDISC, indexOfBlimp1, indexOfPax5, indexOfBcl6, indexOfBcl2t, indexOfBclxLt,
       indexOfMcl1t, indexOfLigand, indexOfNIK, indexOfNewSwitch

function prepareForSim(SimName,conditions,paramsToChange,modifyAmount)
  
    startTime = time()
    #cp("runMM_auto_sm.ipynb", FileName*"/SSDoutputs/runMM_"*SimName*".ipynb", force=true)
   # cp("runMM_auto_sm-2023.ipynb", "runMM_"*SimName*".ipynb", force=true)

    # find out how many threads we're working with
    numberOfThreads=nthreads()
    println("Number of threads available: "*string(numberOfThreads))

    # Set up logging to a log file
    # Open a textfile for writing the entiure log too as we clear output
    fileNameLog=FileName*"_log.jl"
    global io = open(fileNameLog, "w+")
    logger = SciMLQuietLogger(io)  # NEW: drops SciMLBase Warn records (see struct above)
    global_logger(logger)
    @info("simulation started at: " * string(Dates.now())); flush(io)
    println("set up logging to: "*fileNameLog)

    # eiter generate an exhaustive list of conditions or use the predefined ones
    if(isempty(conditions))
        (conditions,paramsToChange,modifyAmount)=generateScanCombos(DoseRange,ParamRange,ConditionNames,conditions,paramsToChange,modifyAmount,SSCondition)
        println("Generated a list of conditions to run")
    end
    println("Summary of conditions being run:")
    show(IOContext(stdout, :limit => false), "text/plain", hcat(conditions,paramsToChange,modifyAmount))

    # generate the IKK curves
#     global ikkSS,ikkTC=generateIKKFunctions(IKKParamTime,IKKParamVals,IKKMultiplier,totalIKK,basalIKK)
#     # run all conditions! Godspeed B-cels
#     global tdfunc=t->ikkSS(t)
#     println("Defined IKK input curve.")

    # initialise a graph structure CSV for saving lineages trees to
    CSV.write(FileName*"/graphStructure.csv", Tables.table(["xMin" "xMax" "yMin" "yMax" "col1" "col2" "col3"]),writeheader=false)
    csvFileOwned=false

    # Get all the callbacks needed
    global cbs,cbNoDivision,cbSteadyState=getCallbackSets()

    # combine the CSV files for the individual models together
    combinedModelLocation=combineModels()

    # figure out which parameters need to be distributed
    global distributeDict,totalParameters = getWhichParamsToDistribute(combinedModelLocation)

    # use CSV2DiffEq to build the models
    buildModels(combinedModelLocation)

    # find some important indexes we're going to need throughout
    include(FileName*"/modelFiles/variableNames.jl")
    global indexOfRb=findfirst(x->"Rb"==x,syms)
    global indexOfE2FRb=findfirst(x->"E2F_Rb"==x,syms)
    global indexOfpE2FRb=findfirst(x->"pE2F_Rb"==x,syms)
    global indexOfHypoPRb=findfirst(x->"HypoP_Rb"==x,syms) 
    global indexOfSwitch=findfirst(x->"r31switch"==x,syms)
    global indexOfCdh1=findfirst(x->"Cdh1"==x,syms)
    global indexOfFateSwitch=findfirst(x->"fateSwitch"==x,syms)
    global indexOfCPARP=findfirst(x->"CPARP"==x,syms)
    global indexOfMass=findfirst(x->"Mass"==x,syms)
    global indexOfGM=findfirst(x->"GM"==x,syms)
    global indexOfIRF4=findfirst(x->"IRF4"==x,syms)
    global indexOfAID=findfirst(x->"AID"==x,syms)
    global indexOfDISC=findfirst(x->"DISC"==x,syms)
    global indexOfBlimp1=findfirst(x->"Blimp1"==x,syms)
    global indexOfPax5=findfirst(x->"Pax5"==x,syms)
    global indexOfBcl6=findfirst(x->"Bcl6"==x,syms)
    global indexOfBcl2t=findfirst(x->"Bcl2t"==x,syms)
    global indexOfBclxLt=findfirst(x->"Bclxlt"==x,syms)
    global indexOfMcl1t=findfirst(x->"Mcl1t"==x,syms)
    global indexOfLigand=findfirst(x->"L"==x,syms)
    global indexOfNIK=findfirst(x->"NIK"==x,syms)
    global indexOfNewSwitch=findfirst(x->"newSwitch"==x,syms)

    global symsSymbol=Symbol.(syms)
    println("Identified indexes of key species needed later")

    # need a placeholder t value to load the function params
    t=1

    # Load the initial conditions from the initConds csv file
    global InitConds=loadInitialConditions()
    
    # include the model itself and the parameters variables created
    # APP-COPY PATCH: old/published models use a global `tdfunc` placeholder in
    # generated scanIncludes; input curves are injected via typed tdParamDict.
    if !isdefined(@__MODULE__, :tdfunc)
        global tdfunc = t -> 0.0
    end
    include(FileName*"/modelFiles/scanIncludes.jl")

    # APP-COPY PATCH: auto-map unrecognized time-dependent parameter functions (e.g. an imported
    # GR module's k1_GRSignal-GR = t->StressFunc(t)) to an input signal key with a zero default
    # curve, so pack_typed_params never calls an undefined Julia function. Explicit mappings from
    # signal_parameters / tdParamDict are preserved.
    if isdefined(@__MODULE__, :tdParamIndices) && isdefined(@__MODULE__, :parameterNameList)
        _mapped_td = Set{String}(String.(collect(values(tdParamDict))))
        _used_td_keys = Set{String}(String.(collect(keys(tdParamDict))))
        for _idx in tdParamIndices
            _pname = String(parameterNameList[_idx])
            _pname in _mapped_td && continue
            _cand = replace(_pname, r"^[^-]+-" => "")
            _key = isempty(_cand) ? "auto_td" : _cand
            _basekey = _key
            _n = 2
            while _key in _used_td_keys
                _key = _basekey * "_" * string(_n)
                _n += 1
            end
            tdParamDict[_key] = _pname
            haskey(inputFuncDict, _key) || (inputFuncDict[_key] = zeroFunc)
            push!(_mapped_td, _pname)
            push!(_used_td_keys, _key)
            println("auto-mapped time-dependent parameter ", _pname, " to input signal ", _key, " (zero default curve)")
        end
    end
    
    # make two versions of the model one for SS one or TC
    
    # fix the trail ligand for both
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelTC.jl",FileName*"/modelFiles/odeMultiscaleModelTC.jl",indexOfLigand)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfLigand)
    
    # also fix bcl2 mRNA for the steady-state phase.
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfBcl2t)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfBclxLt)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfMcl1t)
    #we don't want the cells to differentiate during the pre sim!
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfIRF4)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfAID)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfBlimp1)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfBcl6)
    fixSpecies(FileName*"/modelFiles/odeMultiscaleModelSS.jl",FileName*"/modelFiles/odeMultiscaleModelSS.jl",indexOfPax5)

    include(FileName*"/modelFiles/odeMultiscaleModelSS.jl")
    include(FileName*"/modelFiles/odeMultiscaleModelTC.jl")

    # Build sparse ODEFunctions with automatic Jacobian sparsity pattern and column graph coloring
    global odeFuncSS, odeMetaSS = Base.invokelatest(
        make_fast_ode_function,
        getfield(@__MODULE__, :odeMultiscaleModelSS!),
        FileName*"/modelFiles/odeMultiscaleModelSS.jl";
        syms = symsSymbol,
    )
    global odeFuncTC, odeMetaTC = Base.invokelatest(
        make_fast_ode_function,
        getfield(@__MODULE__, :odeMultiscaleModelTC!),
        FileName*"/modelFiles/odeMultiscaleModelTC.jl";
        syms = symsSymbol,
    )
    println("Sparse Jacobian built: SS (nnz=$(odeMetaSS.nnz_jac), colors=$(odeMetaSS.num_colors)), " *
            "TC (nnz=$(odeMetaTC.nnz_jac), colors=$(odeMetaTC.num_colors))")
    
    # create some folders for saving results
    mkpath(FileName*"/SSDoutputs/")
    CSV.write(FileName*"/SSDoutputs/initConds.csv",  Tables.table(reshape(InitConds, :, 1)), writeheader=false) # Reshape 1D InitConds to 1 column for CSV output

    println("Simulation is prepared")
    # run all conditions! Godspeed B-cels
    elapsedTime = (time()-startTime)
    println("Simulation took "*string(elapsedTime)*" seconds to prepare.")
    if SaveTiming == true
        open("Downloads/Timings/"*FileName*"_timings.txt", "a") do io
            println(io, "Simulation took "*string(elapsedTime)*" seconds to prepare.")
        end
    end
end

# ===== pulse input functions (from conditions cell) =====
function pulse72Func(peak)
    # Packaged NB02/NB06 pulse: hold until 4320 min (72 h), linear switch-off to 0 at 4321 min.
    return t -> t <= 4320 ? peak : (t >= 4321 ? 0.0 : peak * (4321 - t))
end
const CpGFunc = pulse72Func(1.0)
const BCRFunc = pulse72Func(0.103)
const zeroFunc = t -> 0.0
const nikOffFunc = t -> 0.75
const nikOnFunc = t -> 0.0

# ===== parameter overrides (from TF5 sheet) =====
# --- NEW (necessary): apply the packaged reproduction's global parameter overrides ---
# The packaged sheet applied these values to a run-local copy of moduleDefinitionFiles
# (Roy-2019 differentiation rates converted per-hour -> per-minute, i.e. /60, thresholds
# unchanged; BCLXL/MCL1 synthesis 39; RelB weight k5_bclxlExp 0.3). MYD88 self-activation
# is forced to 0 per condition in the conditions cell above, not here.
const PARAM_OVERRIDES = Dict(
    # NB02 defines k3_x_IRF4 unprefixed, so the packaged override also changes the
    # linking/linking2023 copy (not just the differentiation module copy).
    "linking2023" => Dict("k1_bclxlExp" => 39.0, "k1_mcl1Exp" => 39.0, "k5_bclxlExp" => 0.3,
                          "k3_x_IRF4" => 0.125),
    "linking" => Dict("k3_x_IRF4" => 0.125),
    "differentiation" => Dict("k3_x_IRF4" => 0.125, "k1_IRF4Deg" => 0.0166667, "k3_x_Blimp1" => 0.125,
                              "k1_Blimp1Deg" => 0.0166667, "k6_e_Blimp1" => 0.0166667, "k1_e_pax5" => 0.0333333,
                              "k1_Pax5Deg" => 0.0166667, "k2_kx_bcl6" => 0.125, "k6_kx_Bcl6" => 0.125,
                              "k1_Bcl6Deg" => 0.0166667, "k2_kx1_AID" => 0.00625, "k1_AIDDeg" => 0.0016667))
# Copy the module definitions into this run's folder and edit the parameter values there
_dstmod = joinpath(FileName, "moduleDefinitionFilesRun")
cp(get(ENV, "BCELL_MODEL_MODULES_DIR", joinpath(@__DIR__, "multiscaleModel_TF7_fast", "moduleDefinitionFiles")), _dstmod; force = true)
if get(ENV, "BCELL_SKIP_PARAM_OVERRIDES", "0") == "1"
    println("skipping packaged PARAM_OVERRIDES (published/custom model keeps its exact parameter files)")
else
    for (mod, ov) in PARAM_OVERRIDES
        _pf = joinpath(_dstmod, mod, "parameters.csv")
        isfile(_pf) || continue  # APP-COPY PATCH: custom models may not include every override module
        _df = CSV.read(_pf, DataFrame; stringtype = String, types = String)
        rename!(_df, [Symbol(strip(String(c))) for c in names(_df)])
        for i in 1:nrow(_df)
            _pn = strip(String(_df.parameter[i]))
            haskey(ov, _pn) && (_df.value[i] = string(ov[_pn]))
        end
        CSV.write(_pf, _df)
        println("applied overrides to ", mod)
    end
end
global moduleDefinitionFilesFolder = _dstmod * "/"
println("moduleDefinitionFilesFolder -> ", moduleDefinitionFilesFolder)
