# Multiscale Modelling Tool

A general portal for modular multiscale models in bulk or spatial (2D/3D) mode. The default model is the TF7 combined B-cell lymphoma model; additional models can be defined from modular reaction, rate-law and parameter files:

A modular web application for the multiscale B-cell lymphoma model:
define/reuse a model, choose **bulk** or **spatial** simulation, specify
steady state and time course input curves for TLR, BCR and NIK, specify treatments (target
parameters, magnitude, start time), choose cell numbers and core counts,
run, and explore results — cell-count and concentration curves, lineage
events, and playable spatial animations coloured by cell type, generation,
or any concentration as a Z-score. Results are saved as "previous results",
can be compared/overlaid, downloaded, and shared by link
(`#/run/<slug>`, `#/compare?runs=…`).

The New run panel can **import a notebook sheet** (`.ipynb`): the server
detects the module list, linking module, simulation parameters, steady state and time course input
signals (evaluated curves), conditions and active callbacks
(Rb/ribosome switch, cell division `conditionCdh`/`affectCdh!` + steady-state
`affectCdhNoNewCells!`, cell death `conditionCPARP`/`affectCPARP!`, and
additional death callbacks such as pMLKL); the UI then prompts for
the detected n×3 module definition files plus the linking module's three
files, reuses an identical existing model automatically, or asks for a name
and saves the uploaded model under `data/models/<id>/` (including its
callbacks, which are linked into the bulk and spatial engines for division
and death). Imported parameters and the selected condition are loaded into the run builder; additional time-dependent signals such as
TNF/GR are added as new steady state / time course input-curve editors with the shapes defined in
the notebook, and their signal→parameter mappings (`tdParamDict`) are stored
and passed to the bulk/spatial engines.

Module definition files can be supplied either per module (n×3 files plus
linking×3) or as the three combined CSV files (`combinedModelDefinitionFiles`:
reactions.csv, rateLaws.csv, parameters.csv). In combined mode the server
reverses the sheet's `combineModels` step using the parameter-name module
suffixes (e.g. `-TLR`, `-GR`, `-NFkB-new`; linking uses `-linking`) and
rebuilds the `moduleName/reactions.csv`, `moduleName/rateLaws.csv` and
`moduleName/parameters.csv` folder structure for the import interface. Every result also has a **Start new simulation** / **Recreate** action
(run detail and Results table) that opens the New run builder populated with
the model, mode, parameters, seed, species storage, input curves (including
imported extra signals), treatment and spatial arrangement used
for that result, so submitting unchanged recreates the same run while still
allowing edits to curves/treatment before running. Cohort results also reload
their cohort dataset so the same patient cohort can be re-run. For app-submitted jobs the
stored job spec is used (`/api/results/<slug>/recreate`); historical imported
results are reconstructed from metadata/config with a note that curves/seed
may be approximate.

Every result also has a **downloadable reproduction package**
(`/api/results/<slug>/repro.zip` / Repro `.zip` link on Results and run
detail): a self-contained JupyterHub bundle containing a Julia notebook in
the sheet format (parameters, `conditions`, `paramsToChange`,
`modifyAmount`, steady state and time course signal functions/arrays), model definition files,
initial conditions, solver helpers, Project/Manifest and — for spatial runs —
the exact spatial config, template and engine.

- **Patient cohort workflow:** the New run builder's **Run type** selector offers **Bulk**, **Spatial** and **Cohort**. Patient-specific mutations for cohorts come from a cBioPortal `.tar.gz` dataset (for example `dlbcl_dfci_2018.tar.gz`, unpacked on the server and parsed for clinical patient/sample tables, MAF mutations, `data_sv.txt` structural variants and optional `data_cna.txt` CNAs, with clinical annotations paired to unique sample/patient IDs). Manual per-condition mutation parameter multipliers remain available in Bulk/Spatial under the collapsible **Mutations** panel in Conditions and are hidden for Cohort runs. The cohort panel lets you upload a dataset or reuse an uploaded one, optionally apply **OncoKB filtering** with an API key (key required, never stored; annotate all coding variants or genes in the mapping table, keep Oncogenic/Likely Oncogenic variants, cache responses, and remove/reactivate the filter), and edit/add the **`muts2params` table** — defaulting to the bundled Norris et al. `Figure3/muts2ParamsNEW.csv` table (`data/cohort/muts2params_norris.csv`, SiFTW/norrisEtAl) — with autocomplete text boxes for type/gene/alteration/parameter, per-dataset persistence, reset-to-default and saved edits. Active variants not matched by the table are listed under **Unassigned mutations** in dataset frequency order (patient count, then rows) with an **Assign** action that prefills a new table row; inferred **GOF/LOF** effects come from OncoKB when annotated and otherwise from a transparent local heuristic (truncating/splice → LOF, CNA amp/hetloss, curated gene sets). For each patient, unique active variant mappings are grouped like the Norris pipeline: repeated `(parameter, amount)` pairs count *n* and contribute `amount^n`, then factors for the same parameter multiply. Submitting a cohort job queues **one cohort run** (`mode`/`run_type` `cohort`) that runs the bulk engine for every patient using the shared model, run parameters, species storage, seed, first-condition curves and treatment. Up to `BCELLAPP_COHORT_CONCURRENCY` patients (default 3) run concurrently and are spread across available sandbox workers; progress shows completed counts plus active patients/step progress and server names. Active jobs can be cancelled from the Jobs table or Job page (`POST /api/jobs/<id>/cancel`), which terminates their sandbox containers/processes and leaves no imported result. Each submitted job gets a secret per-job cancel token, stored in a mode-600 file under the job directory and returned only in the submission response (`cancel_token`); the submitting browser keeps it in local storage and sends it as `X-Cancel-Token`. Other browsers can view and monitor jobs but cannot cancel them. An admin-password header (`X-Admin-Password`) remains available as an explicit emergency override. Results are stored as one `kind: cohort` result (`data/results/cohort-<job_id>/`) with per-patient `series.csv`/`species_series.csv`/logs, patient metadata, `metrics.csv`/`metrics.json`, `clinical.csv`, `patient_parameters.csv`, aggregate mean cell-count `series.csv`, and a reproduction zip. The cohort result page shows summary tiles and downloads, a default per-patient tumour-cell-number trajectory chart with an autocompleting species selector, the patient/clinical table, **survival stratification by one or more species** (choose a species, then stratify by its peak or by its value at a specific time in hours; split above/below cohort average, median, or custom thresholds; combined across rules), **Kaplan–Meier plots** with censor ticks, median survival, RMST and **log-rank** statistics plus pairwise hazard ratio for two groups, and **regression analysis** of all model-derived predictors by univariate Cox proportional hazards (HR per SD, 95% CI, z, p, Benjamini–Hochberg q, concordance) with optional multivariable Cox fitting of selected predictors. Per-patient trajectory data are served by `GET /api/results/<slug>/cohort/series?species=…`; specific-time rule values are interpolated from the stored per-patient series. The survival stratification card also has a **Check of stratification in additional cohorts** button: it lists other completed cohort results, lets you select one or more, and applies the current survival metric and strata rules via `POST /api/results/<slug>/cohort/analysis` to each selected cohort (average/median thresholds recalculated per cohort, custom thresholds fixed), rendering smaller KM plots and log-rank/HR statistics below the main plot. Selected cohorts run with a different condition or setup are flagged with a warning listing the differences, and a missing survival metric is reported rather than substituted. Clinical survival metrics (OS, PFS, DSS, DFS, …) are auto-detected from time/status column pairs (months, days→months, years→months) and selectable in the UI.
- **Built-in reproduced patients cohorts (Norris et al. Figure 4 / Figure 5):** three verified reproduced cohorts are bundled as featured cohort results — **Chapuy/DFCI 2018 (C1, 112 patients)**, **Lacy 2020 strict (C2, 354 patients)** and **MSK-IMPACT 2024 (C4, 276 patients)** (`data/cohort/reproduced/*.json.gz`, materialized into `data/results/norris-*` on startup). They appear as cards at the top of **Results** and as `kind: cohort` rows in the Results table. Clicking any of them opens the cohort result view with a **Published figure KM plots** card listing the Figure 4 / Figure 5 stratifications (AAPP vs non-AAPP, AAPP/AA-or-PP/neither, IPI + AAPP, genetic cluster + AAPP, stage + AAPP, prior treatment + AAPP). The card draws the Kaplan–Meier curves, log-rank/Cox statistics, and per-stratum medians/120-month survival/events from the reproduced category tables; the existing custom threshold stratification, patient table, regression analysis and reproduction-download cards remain available below. `GET /api/results/<slug>/cohort/figure-presets` returns the panels for a built-in reproduced cohort.
- **“or reproduce published results” tray in the Model panel (New run) and collapsible Featured published results tray (Results):** a collapsible tray at the bottom of the **Model** panel on **New run**, titled **or reproduce published results**, lists published-result reproductions grouped by paper heading (`GET /api/published-results`, tracked catalog `data/published_results/catalog.json`). Clicking an entry auto-completes every builder field — model, cohort dataset and exact muts2params mapping table, run type, founders, divCV, duration, seed, species storage, signalling curves, treatment, condition name and job name — and enables the cohort OncoKB panel while clearing the API-key input so the user's own OncoKB key is the only thing left to enter (the key is never stored). Only when every simulation parameter and condition currently in the builder matches a published setup whose result already exists in Results (detected live against the catalog and existing-result metadata), a link to that result appears next to the **Submit run** button; changing any parameter/curve/treatment/condition/dataset hides it again. When a paper figure overlays several simulations, the catalog entry populates them as **multiple condition tabs in one simulation run** (not separate entries): included entries are (1) the three Norris et al. 2024 Figure 4/5 cohorts (C1 Chapuy/DFCI, C2 Lacy strict, C4 MSK-IMPACT) with the exact legacy multiscale model (`norris-legacy-multiscale`); (2) Vareli et al. 2025 Figure 7D (`vareli-2025-fig7d`, one run with WT / IκBε KO / IκBα mutant conditions; matches saved 141-species mean/SD outputs to ~10⁻⁶ relative) and Figures 6A–B (`vareli-2025-fig6ab`, one run with SUDHL8 / RIVA cross-talk conditions using the saved founder draws; 141-species mean/SD matches to ~3×10⁻⁶ relative); and (3) Jayawant et al. 2023 Figure 5B–E (`jayawant-2023-fig5`, one run with all nine cell-line/mutation conditions, with RIVA using the published `RIVA_TLR` condition — RelA synth ×0.4 and wild-type BCR=0 — rather than the later `RIVA_TLR_TLR`/BCR=0.05 notebook run; accepted close reproduction, with the built-in Figure 5 curves taken from the saved 25-cell paper reference outputs so RIVA sits at the bottom of Figure 5B and top of Figure 5E; app reruns preserve that ordering and match unaffected conditions within 0.43% curve L2 / 0.04% peak, while four saved conditions contain cells where the original adaptive solver stepped over the 20-min TLR pulse: `RIVA_TLR` 1/25, `U2932R2_noMuts_TLR` 1/25, `U2932R1_TAK1muts_TLR` 2/25, and `U2932R2_TAK1muts_TLR` 6/25). Paper-specific module files live under `data/published_models/`, and each model manifest supplies its bulk defaults (step size, pre-simulation time, founder RNG mode, initial conditions and `zero_myd88`); a per-entry `founder_draws` matrix can pin a published saved founder realization. Additional modelling papers at `mitchell.science/publication/` were investigated (Kennedy 2026, Cloete 2023, Agnarelli 2022/MMModel, Mitchell 2023 reviewModel, Mitchell 2018 PNAS) but not added because reproducible published-result reproduction was not confirmed (MATLAB-only code/expired license, missing helper files, or model/result runs not matching published figures); details are in the [published-results README](data/published_results/README.md). On **Results**, the **Featured published results** `<details>` tray is collapsed by default and lists every published reproduction we can recreate as one card per paper figure: the three Norris cohort cards open their cohort result / Figure 4–5 KM panels, while the Vareli and Jayawant multi-condition figure cards open the Compare runs view with all of the figure's conditions. Built-in reproduction bundles in `data/published_results/reproduced/` are materialized on startup into `data/results/` so all built-in published results also appear as rows in the Results list (marked `published`).
- **Disk usage and password-protected result deletion:** Results and Jobs tables (and job/result detail views) show the disk space used by each result directory (`disk_bytes` / result disk usage; job workspace size when no result exists yet). The Results page has a password-protected **Admin: delete results** button: it opens a password prompt, verifies via `POST /api/admin/verify`, reveals per-result **Delete** buttons, and sends `DELETE /api/results/<slug>` with the admin password header (`X-Admin-Password`) after confirmation; the result directory is removed and the results index is rebuilt. The admin password is set with `BCELLAPP_ADMIN_PASSWORD` (no built-in default; admin deletion is disabled unless it is set). Admin-authenticated dataset deletion is also available at `DELETE /api/cohort/datasets/<id>`.
- **Streamlined New run builder layout:** Run parameters shows only the main fields (Job name, Run type, Founders, Duration), with Division CV, Seed, Replicates, CPU cores and Founder screening inside a collapsible **Advanced parameters** tray. Species storage defaults to **Store all 282 species**; the species picker expands only when that checkbox is unchecked. Every signalling curve phase (Steady state and Time course for TLR, BCR, NIK and imported signals) defaults to **None**; selecting a named preset shows a read-only graph preview, selecting **Custom…** expands the editable point table, and the curve card stays compact while both phases are None. The per-condition **Treatment** and **Mutations** sections are collapsible by default and open automatically when a loaded condition already defines treatment or mutations.
- **Multi-condition runs:** the New run builder has browser-style condition tabs (`+ Add condition`, close `×`, editable condition name). Model selection, run parameters (mode, founders, duration, seed, cores, divCV), species storage and spatial arrangement are shared across all conditions, while presenting curves, treatment and mutations are defined per condition tab. Submitting a multi-condition run queues one job that runs every condition sequentially and imports each as its own result (`job-<id>-c1`, `job-<id>-c2`, … with metadata `condition`, `condition_name`, `condition_index`, `run_group` and `group_title`). The job page lists each condition result with individual links plus a **Compare conditions** button; results appear separately in the Results tab, and the Compare runs page exposes a **Conditions · <job name>** whole-set option that loads all conditions of the job together. Recreate/analysis-notebook/reproduction-package links for each condition result use that condition's specific curves, treatment and mutations. Analysing/importing a Jupyter/Julia notebook sheet that defines multiple active conditions immediately creates one condition tab per detected condition in the run builder (with its own curves and mutations), rather than requiring you to load them one at a time.
The app **defaults to the TF7 combined model** used in the reproduction
package (TLR + BCR + NFκB-new + cellCycle + apoptosis-new + differentiation
+ linking2023), with the packaged pulse curves, default seed `123`, and
founder parameter draws matching the Julia 1.6 MersenneTwister stream used
by the packaged NB02/NB06 runs (integer seeds are converted to the Julia
1.6 `make_seed` words before seeding; this also uses the packaged
`k3_x_IRF4` linking/differentiation override). Bulk founder screening is
**off by default** so new bulk runs match the unscreened packaged NB02
reference; the **sustained-autonomous-proliferation founder screen**
(a founder draw is rejected and redrawn only if its unmutated,
unstimulated lineage shows sustained proliferation — ≥4 divisions or
generation ≥4 within 144 h — not for a single division) remains **on by
default for spatial runs**. The Run parameters card has a **Founder
screening** checkbox with a hover tooltip; toggling it enables/disables
screening (preserved by Recreate, result metadata `screened`, and
reproduction configs). Bulk hourly recording advances every cell from its
own current/last-event time to the hour boundary (including daughters born
mid-hour), so no simulation time is skipped after divisions.

- **Default spatial arrangement (CD40 feeder well):** new spatial runs default to the 3D preset `cd40_feeder_well3d` — a CD40 feeder monolayer of 131 `CD40 feeder` cells flush on the simulation bottom boundary (z = −300 µm, disk radius 150 µm, no room below for tumour cells to get underneath) with 900 candidate suspension tumour-cell positions layered ~24–31 µm above it (z ≈ −275 to −269 µm), all within the model’s CD40 contact-signalling range. `CD40 feeder` is accepted by the spatial engine and field-preview code as the model’s CD40L source (`Tfh`) for signalling while keeping the readable feeder label in snapshots and previews. The New run builder selects this preset by default for spatial runs, shows its description/counts, starts the 3D z-slice at −285 µm (configurable via `default_z` from `GET /api/arrangements`), and preset dimensions are now inferred/passed correctly for all 3D presets. Other presets remain available.
- **Fast bulk `divCV = 0` mode:** when division CV is 0, both daughters are identical. Bulk runs now simulate one representative daughter per lineage and track a weight `cellsRepresented = 2^(generation−1)`; `n_tumour`, births/deaths, population means and SDs are weighted to match the full branching population exactly, while avoiding thousands of identical duplicate clones (lineage-tree display mirrors the representative branch). Spatial runs still simulate both positioned daughters.
- **Replicate runs:** the Run parameters card has a **Replicates** field (default `1`, up to `50`). Running `N` replicates repeats the full simulation `N` times using seeds `seed, seed+1, …, seed+N-1` and stores all replicates inside **one result object** (`replicates/rep-1`, … `replicates/rep-N` with metadata `replicates` and `replicate_seeds`) rather than as separate Results entries, so comparisons treat them as a single run. Top-level `series.csv`/`species_series.csv` store replicate means plus `rep_sd_<variable>` columns (sample SD across replicate values); per-cell `sd_<species>` columns are pooled within replicates. Result metadata, the Results table and Compare run hints label multi-replicate results and annotate legacy single-result runs as `1 (single replicate)`. The result Time series chart and Compare chart draw shaded ± SD replicate error regions for cell counts and population metrics; for species/concentration time courses with both replicate and cell SD available, an **Error region** selector switches between **Replicates** (SD of replicate population means) and **Cells** (within-run cell SD). The model-diagram species concentration plot offers the same selector when both are available, and CSV/plot exports use the selected error column. Existing results are annotated with `replicates: 1`.

## Analysis and model-diagram features

- **Time-series variable picker:** the Variable controls on run detail and Compare runs are autocomplete text boxes. Variables are shown with friendly labels — e.g. `mean_RelAnp50n`/`sd_RelAnp50n` is displayed as `RelAnp50n (mean ± SD)` instead of the raw column prefix — while typing either the friendly label or legacy raw column name resolves correctly; chart axes, notes, export titles and CSV headers also omit the `mean_`/`sd_` prefixes. Spatial summary/species series now include the t=0 initial population row (restored from snapshots on import for older outputs), so the initial stimulation response from t=0 is visible. Time-course charts add a one-hour pre-stimulus steady-state lead-in at x = −1 (tick label left unlabelled), and a **Values** dropdown switches between absolute values and fold change relative to t = 0 (applied consistently to run/compare/model-diagram species plots, SD bands and plot/CSV exports). Plots default to `n_tumour` only when cell-count data is available and applicable; otherwise (e.g. BCR/TLR/NF-κB-only models or series without cell counts) they default to `RelAnp50n`. Run detail and Compare time-course plots also include a collapsible left-hand **Steady State** tray with box plots for the absolute t=0 values of the currently plotted variable and visible run(s): each box shows Q1–Q3 with the median, a mean ± SD error bar (line and caps), and jittered individual cell/founder dots on top of the box whose vertical positions show the full observed range where per-cell steady-state data is available (matching the steady-state panels beside Figure 5B–E of Jayawant et al.; bulk runs now write `steady_cells.csv` and older results without it fall back to a summary box). Click the vertical **Steady State** tray tab or the toolbar toggle to collapse/expand it, letting the time-course chart reclaim the full width. Click any chart's y-axis (time-course charts, steady-state box plots and other canvas line charts) to open a **Y-axis limits** popover with Min/Max fields, **Apply**, **Auto** reset and validation; ticks regenerate automatically for the chosen range and data drawing is clipped to the plot area (log-scale limits are entered in data units).
- **Lineage tree navigation and generation colours:** lineage-tree cards on run detail and Compare runs pages support wheel zoom around the pointer, drag panning, double-click / “Reset zoom” to return to the full tree, generation-height resizing, and a selectable generation colour palette/gradient (Blue → Red, Viridis, Plasma, Inferno, Magma/Sunset, Turbo, Ocean → Sand, Forest → Amber, Cool → Warm, Greyscale). The palette also applies to generation-coloured snapshots and generation overlay curves, and is used in exported plots. Once spatial regions have been drawn in the Snapshots panel, a **Colour by** selector on the run-page lineage tree offers **Regions (R1, R2, …)** in addition to Generation; each cell is coloured by the region containing most of its snapshots (cells in overlapping regions at a snapshot are treated as ambiguous, and cells outside all regions are faded to translucent grey as “Outside regions” with an opacity slider next to that legend key (persisted, defaulting to 8%)), with a matching region legend and region-coloured PNG/TIFF/SVG exports (`POST /api/runs/<slug>/lineage/regions`).
- **Cell-cycle analysis (spatial and bulk results):** new spatial runs automatically record the cell-cycle markers `Cdh1, cycA, cycE, cycB, cycD, Mass` in every snapshot, and new bulk runs record per-cell marker series in `cell_markers.csv` (older bulk runs fall back to population-mean `species_series.csv`/`series.csv` trajectories, explicitly noted in the UI). The cell-cycle card adds **phase-normalised average-cell marker trajectory plots** (complete dividing cells aligned at G1/S, S/G2 and G2/M transitions and averaged as mean ± SD on each run's own mean cell-cycle time scale, so smooth curves still retain differences in total cycle duration) for Cdh1, CycA, CycE, CycB, CycD and Mass with phase background shading, plus overlaid marker plots when comparing regions/time windows and conditions/runs (marker colours fixed, line styles distinguish groups). Compare overlays use the **first selected condition/group as the reference**: its mean phase durations define the phase background, while other conditions are plotted on their own mean cycle-time scale so transitions earlier/later than the reference bands reveal shorter/longer phases; each run's mean cycle duration appears in the legend and the note reports the reference phase durations. Raw time-since-birth mixed-cell means remain available from the API for exports/legacy fallback but are not offered as a UI averaging mode because they mix cells of different cycle lengths and produce cohort-composition artifacts. Clicking marker pills or group/condition pills below any marker plot toggles those lines off/on and rescales the Y-axis to the visible lines; runs without dividing cells are omitted from raw time-course plots and named in the plot note. G1/S, S/G2 and G2/M switching points use interpolated/refined crossings rather than raw snapshot ticks (so 3-hour snapshot sampling does not inflate G1 and shrink S). The run detail page (placed above the lineage tree) derives individual cell-cycle phase timings using the `Get_CC_transitions` switching-point logic (G1/S, S/G2, G2/M, M) and shows phase-duration plots as violins by default with a dropdown for box plots, total cycle-time split by phase aggregated across all selected cells (entire timecourse by default), and a cell-by-time phase heat map drawn as nested lineage bands (daughters follow immediately after the mother in time and inherit half the mother's vertical band height, so a 3-division founder is 8 units high, daughters 4, granddaughters 2 and great-granddaughters 1). The heat map defaults to a compact ~420 px height with an Expand/Collapse button (expanding to show more lineage detail, up to 1700 px) plus a draggable corner resize handle (width/height, double-click resets) and clipped plot drawing so rows never spill below the axes, with population/founder/single-cell filtering and CSV/PNG/TIFF/SVG/Julia-notebook exports. A timeframe (`t0`–`t1` hours) can be applied to clip cycles/phases to that window, and a region drawn in the spatial Snapshots panel can be selected to restrict analysis to cells inside that region during the timeframe (`GET /api/runs/<slug>/cellcycle?t0=…&t1=…&region=…`). A **Compare phases across regions & time windows** card lets you tick multiple drawn spatial regions (plus Whole field) and define multiple time windows (default two equal halves; Full timecourse, Split 2/3/4, + Add window and editable start/end inputs) and compares all region × time-window groups at once: stacked mean phase-split bars, violin/box distributions for a chosen phase (G1/S/G2/M or total cycle time), a per-group mean ± SD summary table, and CSV/PNG/TIFF/SVG exports via `POST /api/runs/<slug>/cellcycle/compare` (the backend parses the snapshots once and reuses a cached unfiltered analysis for all groups). The Compare runs page includes a cell-cycle comparison card with a per-run summary table, stacked phase-split bars, violin/box total-cycle distributions, timeframe controls and CSV export. Chart legends occupy dedicated rows/columns so titles never overlap the legend, including on narrow screens and in exported SVGs. Backend: `cellcycle.py`. Existing older spatial results without snapshot markers and bulk results without stored marker species columns collapse the Cell cycle analysis tray and show only the reason (e.g. missing marker columns or model has no cell-cycle module); the Lineage tree tray is likewise collapsed with only the reason unless the model includes **both** cell cycle and apoptosis modules (and lineage data is available); the Compare runs lineage tray follows the same rule for the selected runs.
- **Notebook-detected predefined analyses:** importing a notebook also detects the plots/graphs produced in the sheet (cell counts, plotted species mean ± SD, lineage, custom plots) via `notebook_analyses.py`. The imported model/manifest and submitted job spec carry these definitions; required species are automatically added to stored species; the same analyses are rendered on the result page, and can be exported as CSV/PNG/TIFF/SVG or a Julia notebook. Reproduction packages include a self-contained `analysis.ipynb`.
- **Help centre, documentation, tutorials and guided quick start:** the main navigation includes a **Help** link with a dropdown menu for **Documentation**, **Tutorials** and **Guided quick start** (`#/help?tab=docs|tutorials|quickstart`). The Documentation tab gives a detailed reference for every field, selector, checkbox, canvas and export button across New run, Results, run detail, cell cycle, snapshots/regions, Compare, Jobs and Model, with a search filter. The Tutorials tab provides five worked tutorials: a basic bulk run and concentration plot; comparing two bulk runs with different conditions; a 2D follicle (`follicle_slice2d`) responding to CpG for 144 h followed by R-CHOP for another 144 h, including selecting regions on the 2D snapshot and comparing concentrations across regions; a 3D `cd40_feeder_well3d` feeder-layer co-culture; and a patient cohort workflow from cBioPortal upload and OncoKB/muts2params mapping through survival stratification and Cox regression. The guided quick start is an interactive overlay tour that spotlights controls in sequence and automatically advances as the user enters values or clicks highlighted buttons (New run → job name/founders/duration/cores/CpG curve → Submit run → wait on Job page → View result → choose a concentration variable → absolute/fold change → finish). Help styling and behaviour live in `app/static/help.css` and `app/static/help_ui.js`.
- **Interactive SBGN model diagram/editor:** `GET /api/models/<id>/graph` and `/graph/module/<module>` expose connected-module overviews (logical module map, orthogonal labelled regulatory routes, input-curve entries, fate/checkpoint species) and per-module SBGN-style reaction maps. The overview groups the TF7 modules logically (TLR/BCR receptors at top, NF-κB hub in the centre, differentiation left, apoptosis/cell cycle at bottom) with a prominent linking-module box that lists the species-level routes between modules (`overview.cross_links` aggregated as regulator species → target species). Module maps are generously spaced and arrange species in functional/compartment zones (receptor, cytoplasm, nucleus, G1/S/G2/M phases, Bcl-2 family, etc.) with larger nodes and orthogonal rounded reaction routes so labels remain readable. Both views render inside a Google-Maps-style pan/zoom map viewport: drag/touch pan, wheel/pinch zoom around the pointer, double-click zoom, keyboard `+`/`-`/`0`/`1`/arrows, floating `+`, `−`, `Fit`, `1:1` and `Full` controls, plus a Hide/Show details toggle. Zoom is semantic: the camera spreads node/line positions apart while node boxes, labels, arrowheads and stroke widths keep a constant screen size, so zooming in creates space between crowded nodes and makes shared/overlapping routes clearer to inspect rather than simply magnifying the whole diagram. Hovering a line highlights the nodes it connects and hovering a node (species, reaction, module, route or input curve) highlights its connected lines/nodes while unrelated nodes and edges fade into the background. Clicking a node or line pins the same highlight — including the connected species network for species — and keeps it until a click anywhere else clears it. Every module map also shows an external “Linking reactions from outside” panel listing inbound linking regulators/reactions from other modules (including effective linking overrides) with arrows entering the module’s target species; inbound links participate in hover highlighting/fading. Click any species node, reaction square or arrow to inspect the reaction CSV row, kinetic-law definition and parameter rows; in Edit mode these can be changed, new reactions/parameters added with text autocomplete inputs, callbacks viewed/edited, and the adjusted model saved as a new named model using draft endpoints (`/api/models/<id>/drafts`, `/api/drafts/<id>/edit`, `/api/drafts/<id>/save`). The same diagram appears on result pages with result-aware inspection: clicking any species node plots its concentration over time with mean ± SD (via `GET /api/runs/<slug>/diagram/species/<species>`, using `species_series.csv`, `series.csv`, or spatial `snapshots.csv`), and clicking any reaction arrow (or reaction square) plots the flux through that arrow over time evaluated from the reaction’s kinetic-law terms with the run’s species trajectories, parameters, mutations/treatment and time-dependent input curves (`GET /api/runs/<slug>/diagram/flux?module=…&row_index=…`). Module rows overridden by linking reactions are evaluated as the sum of their effective linking overrides, and the inspector shows the resolved rate-law expression. Current bulk and spatial engines write full-model population mean ± SD tables to `species_series.csv` so every node/arrow is available for new runs; legacy results that stored only selected species show a clear missing-species notice with the stored species list and can be recreated with “Store all species”.
- **Julia notebook export:** `GET /api/runs/<slug>/analysis_notebook.ipynb` returns a self-contained Julia notebook (embedded data under `data/`) recreating the run overview, detected analyses and cell-cycle plots.

## Run it

Requirements: Python 3.8+ for the web server (standard library only; no pip
installs; CI covers Python 3.10 and 3.12), Julia 1.13.5 for simulation jobs,
and Node.js only for optional JavaScript syntax checks/CI.

```bash
BCELLAPP_JULIA=/path/to/julia-1.13.5/bin/julia python3 server.py   # http://127.0.0.1:8030/
```

The server binds loopback by default. For a shared deployment, put it on a
private network (host firewall/Tailscale) or behind an authenticated TLS
reverse proxy; see [SECURITY.md](SECURITY.md) for the trust boundary (uploaded
notebooks/callbacks execute Julia code and the API has no built-in user
accounts). Configure the isolated job spawner (below / [sandbox/README.md](sandbox/README.md))
so Julia runs in no-network, read-only, resource-capped disposable containers
instead of on the web-server host.

Environment overrides:

| Variable | Default | Purpose |
|---|---|---|
| `BCELLAPP_HOST` | `127.0.0.1` | HTTP bind address (the included live unit sets `0.0.0.0` for the firewalled tailnet host) |
| `BCELLAPP_PORT` | `8030` | HTTP port |
| `BCELLAPP_JULIA` | workstation Julia 1.13.5 at `~/juliaModel_fast/...` if present, else `julia` on `PATH` | Julia executable used for jobs and the spatial engine |
| `BCELLAPP_MAX_CORES` | `16` | upper bound for per-job threads (also capped at `cpu_count − 4` when `> 8` CPUs) |
| `BCELLAPP_MEM_LIMIT_GB` | `20` | per-job RSS limit |
| `BCELLAPP_JOB_DISK_GB` / `BCELLAPP_JOBS_DISK_GB` | `10` / `200` | per-job / total `data/jobs` disk limits |
| `BCELLAPP_ADMIN_PASSWORD` | unset | password for admin result/dataset deletion; unset disables those endpoints |
| `BCELLAPP_COHORT_POLL` | `2` | seconds between cohort patient subprocess polls |
| `BCELLAPP_COHORT_CONCURRENCY` | `3` | maximum cohort patients run concurrently across sandbox workers (1 disables patient fan-out; local non-sandbox cohort runs stay sequential) |
| `BCELLAPP_SANDBOX_SPAWNER_URL` / `BCELLAPP_SANDBOX_TOKEN` | unset | single-worker sandbox setup; setting the URL without a valid token fails closed at startup |
| `BCELLAPP_SANDBOX_WORKERS` / `_FILE` | unset | multi-worker pool list (`name|url|token;…` or JSON list) or a file containing it; enables least-loaded scheduling, capacity checks and failover across spawners |
| `BCELLAPP_JOB_WORKERS` | `1` | concurrent app job dispatcher threads (set e.g. `3` to submit jobs to several sandbox workers at once; default preserves one-at-a-time local runs) |
| `BCELLAPP_SANDBOX_IMAGE` | `bcell-julia-worker:1.13.5` | fixed worker image used by each spawner |
| `BCELLAPP_SANDBOX_SERVER_NAME` | hostname | optional worker display name reported by `/health` |
| `BCELLAPP_SANDBOX_SPAWNER_HOST` / `PORT` | `127.0.0.1` / `8788` | spawner bind address/port (keep loopback/private VPN; never publish through the public tunnel) |
| `BCELLAPP_SANDBOX_TOTAL_CPUS` / `TOTAL_MEM_MB` | host CPUs / 80% host RAM | per-worker aggregate capacity reserved across concurrent jobs and reported by `/health` |
| `BCELLAPP_SANDBOX_RESERVED_CPUS` | `1` | CPU cores kept free on each worker for the host/OS; usable job capacity is `TOTAL_CPUS - RESERVED_CPUS`. If a job requests more cores than a worker has free, the scheduler and spawner run it on the available usable cores (minimum 1 when possible) and cap `JULIA_NUM_THREADS` to the actual allocation |
| `BCELLAPP_SANDBOX_RUNTIME` | unset (`runc`) | optional container runtime, e.g. `runsc` for gVisor |
| `BCELLAPP_SANDBOX_TIMEOUT_S` / `MAX_JOBS` | `14400` / `4` | spawner wall-clock timeout and concurrent-container count cap |
| `BCELLAPP_SANDBOX_MEM_MB` / `WORK_MB` / `OUTPUT_MB` | `MEM_LIMIT_GB×1024` / `4096` / `512` | per-job memory, monitored `/work` volume and output-archive limits |
| `ONCOKB_API_BASE` | `https://www.oncokb.org/api/v1` | OncoKB REST endpoint; user API keys are sent only for the requested annotation and never stored |

Julia jobs use the project in `julia/` (Julia 1.13.5, pinned in
`julia/Manifest.toml`). Instantiate once and run manually with:

```bash
julia --project=julia -e 'using Pkg; Pkg.instantiate()'
julia --project=julia julia/src/spatial.jl <config.jl>
julia --project=julia julia/tools/run_bulk.jl <config.json> <outdir>
```

Node.js is only needed for frontend syntax checks/CI; optional maintenance
helpers under `tools/` may also use pandas/plotly.

## Resource guardrails (protecting other users of the machine)

- **Queueing and concurrency:** `BCELLAPP_JOB_WORKERS` dispatcher threads (default 1) pull jobs from the queue; each spawner also enforces `MAX_JOBS` plus aggregate CPU/memory reservations and reports available capacity via `/health`.
- **Cores**: user-selectable (1–16 in the UI); the server clamps to
  `BCELLAPP_MAX_CORES` (default 16) and, on hosts with more than 8 CPUs, to
  `cpu_count − 4`.
- **Memory**: per-job RSS limit (default 20 GiB) — exceeding jobs are
  terminated automatically.
- **Disk**: per-job limit (default 10 GiB) and a total `data/jobs` cap
  (default 200 GiB; new jobs are rejected beyond it).
- Limits are enforced by the worker while the job runs; current RSS/disk
  usage and progress (stage, %, ETA estimated from output-file row rate)
  are shown on the Jobs pages. Active jobs can be cancelled from the Jobs
  table or Job page only in the browser that submitted them: each job gets a
  secret per-job cancel token (stored server-side in a mode-600 file under the
  job directory and kept locally by the submitting browser); the Cancel
  endpoint requires `X-Cancel-Token`. An admin password (`X-Admin-Password`)
  remains an explicit emergency override.

## Live deployment and automatic updates

The live workstation deployment uses per-user systemd units tracked in
`deploy/systemd/`:

- `bcell-model-app.service` runs `python3 server.py` on port 8030 and restarts
  on failure. Optional local overrides (admin password, Julia path, guardrail
  limits) belong in `~/.config/bcell-model-app.env`, outside the repository.
- `bcell-model-app-update.timer` polls `origin/main` every 60 seconds and runs
  `tools/update_live.sh`, which fast-forwards the live checkout, repeats the
  compile/unit-test/JavaScript syntax checks, rolls back on verification
  failure, restarts the web service (and an active sandbox spawner), and waits
  for a health check. It skips the update while tracked working-tree changes
  exist or a queued/running simulation job would be interrupted. Progress is
  logged to `logs/live_update.log`.
- `bcell-model-app.service` can run Julia through the optional local
  `bcell-sandbox-spawner.service` (see [sandbox/README.md](sandbox/README.md)).
  The web server itself has no Docker socket access; the spawner starts one
  ephemeral worker container per job with `--network none`, read-only rootfs,
  dropped capabilities, no host mounts and memory/CPU/PID/time/output limits.
  Build the worker image once with `bash sandbox/build_worker.sh` and configure
  the shared token/URL in `~/.config/bcell-model-app.env`. Rebuild the worker
  image after changing `julia/` or the worker entrypoint; the web auto-updater
  does not rebuild Docker images. Multiple spawners on the same or other
  Ubuntu hosts can be configured through `BCELLAPP_SANDBOX_WORKERS`; the
  central scheduler chooses healthy workers with capacity (least-loaded),
  spreads concurrent jobs and retries failed starts/interrupted jobs on an
  alternate worker. If no worker is temporarily available, the job stays
  queued and is retried rather than marked failed. See
  [sandbox/README.md](sandbox/README.md) for units, lingering, boot ordering
  and crash-recovery details.

Install/start the units on a host checkout (adjust paths if the repository is
not at `~/bcellModelApp`):

```bash
cp deploy/systemd/bcell-model-app.service \
   deploy/systemd/bcell-model-app-update.service \
   deploy/systemd/bcell-model-app-update.timer \
   deploy/systemd/bcell-sandbox-spawner.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now bcell-model-app.service bcell-model-app-update.timer
# optional isolated Julia execution:
systemctl --user enable --now bcell-sandbox-spawner.service
loginctl enable-linger "$USER"   # start user services at boot
systemctl --user list-timers bcell-model-app-update.timer
```

Once the units are active, `git push origin main` from any clone is all that is
needed: within about a minute (or after the active simulation finishes) the
live checkout updates and the server restarts. No webhook or stored deployment
secret is required. To preview/update immediately, run
`systemctl --user start bcell-model-app-update.service` and inspect
`logs/live_update.log` and `systemctl --user status bcell-model-app.service`.
A failed test suite leaves the live service on the previous verified revision.
The update script skips dirty/diverged checkouts and writes its checks to
`logs/live_update.log`; never expose this service directly to the public
internet (see [SECURITY.md](SECURITY.md)). An optional
`~/.config/bcell-model-app.env` (not tracked) supplies local secrets such as
`BCELLAPP_ADMIN_PASSWORD`.

## Layout

| Path | What |
|---|---|
| `server.py` | stdlib HTTP server + JSON API + job queue/progress/guardrails |
| `tests/` | unit/regression tests for cohort analysis, published-result catalog/model contracts, path validation, statistics and sandbox tar/spawner logic |
| `.github/workflows/ci.yml` | GitHub Actions CI: Python compile, unit tests, JavaScript syntax and shell checks |
| `deploy/systemd/` | systemd user units for the live server, isolated Julia spawner and automatic GitHub update timer |
| `tools/update_live.sh` | verifies, fast-forwards and restarts the live service from `origin/main` |
| `sandbox/` | isolated Julia worker image (`Dockerfile.worker`), Docker spawner (`spawner.py`), multi-worker pool/client/process adapter (`client.py`) and safe archive helpers (`common.py`) |
| `SECURITY.md` / `NOTICE.md` | deployment trust boundary and licensing/attribution/provenance |
| `cellcycle.py` | spatial snapshot cell-cycle phase analysis (Get_CC_transitions logic) |
| `notebook_analyses.py` | notebook plotting/analysis detection + Julia analysis notebook export |
| `diagram_analysis.py` | on-demand result-diagram concentration mean ± SD and rate-law flux evaluation |
| `model_graph.py` | SBGN model graph builder + reaction/rate-law/parameter/callback editing helpers |
| `cohort.py` | cBioPortal archive parsing, Norris `muts2params` mapping, optional OncoKB annotation/filtering, GOF/LOF heuristics, cohort result import, Kaplan–Meier/log-rank/Cox analysis, cohort repro zip |
| `data/cohort/muts2params_norris.csv` | bundled default Norris et al. `muts2Params` table (source: SiFTW/norrisEtAl Figure 3) |
| `data/cohort/datasets/` | parsed uploaded cohort datasets (cache/tables; created at runtime) |
| `data/published_models/` | tracked built-in published model definitions (Norris legacy multiscale, Vareli 2025 BCR/TLR/NF-κB, Jayawant 2023 BCR/TLR/NF-κB) materialized into `data/models/` on startup |
| `data/published_results/` | verified published-result catalog (`catalog.json`) + [research notes](data/published_results/README.md) powering `/api/published-results` and the New run reproduction panel |
| `app/static/` | frontend (`index.html`, `style.css`, `app.js`, `analysis_ui.js`, `model_graph_ui.js`, `cohort_ui.js`, `help_ui.js`, `overnight.css`, `help.css`; vanilla JS/canvas, works offline) |
| `importer.py` | imports bulk-sheet and spatial outputs into `data/results/<slug>/` |
| `tools/import_results.py` | optional workstation CLI wrapper for importing local legacy run archives (`BCELLAPP_IMPORT_*` overrides) |
| `tools/supervise_reruns.sh` | optional resume-aware workstation supervisor for screened sheet/spatial reruns (paths via env) |
| `tools/make_scr_config.py` | optional helper making `_scr` spatial configs (outdir via `BCELLAPP_SPATIAL_SCREENED_OUT`) |
| `tools/make_plotly.py` | optional helper regenerating Plotly pages (requires `BCELLAPP_PLOTLY_SRC`/`DST` plus pandas/plotly) |
| `LICENSE`, `NOTICE.md` | GPL-3.0 license and third-party/published-data attribution |
| `SECURITY.md` | deployment scope, trust boundary and vulnerability reporting |
| `julia/src/spatial.jl` | spatial engine copy (see divergence note below) |
| `julia/tools/run_bulk.jl` | bulk (non-spatial) driver built on the same core |
| `julia/core_setup.jl`, `julia/multiscaleModel_TF7_fast/` | core model machinery + module definitions (parameters, rate laws, reactions, linking) |
| `julia/templates/` | spatial arrangement templates (2D slices are exact subsets of the 3D templates) |
| `templates/sheet_template.ipynb` | base Julia sheet used to generate bulk reproduction notebooks |
| `data/results/` | imported previous results (git-ignored; rebuild with the importer) |
| `data/jobs/` | web-submitted jobs (git-ignored) |
| `data/models/` | user-uploaded model definition files |

## Previous results

`data/results/` is runtime storage and starts almost empty in a fresh clone;
built-in published reproductions are materialized automatically on server
startup. Optional local legacy archives can be imported with
`tools/import_results.py` (override its external archive roots with the
`BCELLAPP_IMPORT_BULK_*`, `BCELLAPP_IMPORT_SPATIAL_*` environment variables):

- packaged bulk runs (`~/juliaModel_final/runs/NB*`, divCV 0 and 0.072,
  mutation variants),
- TF5 sheet runs on Julia 1.6.1/1.13.5 and screened sheet runs,
- spatial runs from `~/spatialBcellModel/outputs*`,
- runs submitted through this app (`job-<id>`).

Each result gets a uniform `series.csv` (time, cell number, mean
concentrations) plus downloadable raw files; spatial results also carry
per-cell snapshots for the animation player (step-strided only if a file
would exceed ~120 MB).

## Divergences from the upstream spatial engine copy

Spatial result snapshots are capped at 120 MiB by default when imported; larger spatial runs are stored with a time stride (for example every 25th hourly frame) so the result remains downloadable, and the Snapshots card shows a note giving the stored frame count/stride and cap. New run → Spatial arrangement now has a **Snapshot storage cap (spatial)** selector (120 MB default; 300/600/1200/2400 MB presets or custom 60–4096 MB) with a live rough estimate of full raw snapshot size, stored result size and expected frame count/stride based on founders, duration and stored species; the chosen cap is saved in the job spec and used on import. Time series always keep every hourly point; reduce founders or stored species if you need denser stored snapshots.

`julia/src/spatial.jl` is a copy of `spatialBcellModel/src/spatial.jl` with
marked patches (`APP-COPY PATCH`): custom input-curve point lists from
the job config (`tlr_ss_points`, `tlr_tc_points`, `bcr_*`, `nik_*`) override
the named curves by linear interpolation, the NIK basal level follows
`nik_tc_points` (default constant 0.75 = legacy behaviour), and non-finite
solver outputs are retried once with tighter tolerances / smaller initial
step and otherwise classified as `solverfail` deaths so one NaN cell cannot
poison population means, species series or plots. Per-species means and
sample SDs are calculated over finite entries only (if living cells exist but
none are finite for a species, its entry is NaN; zero only when no cells are
alive). On import, existing spatial outputs whose summaries contain NaN are
repaired from the per-cell snapshots using finite-only statistics, and a
missing t=0 initial-population row is restored from snapshots so spatial
time-series plots include the initial stimulation response (new spatial runs
write the t=0 summary/species row directly). With no custom points the engine
behaves exactly as upstream. Time-series plots also show a warning and the
full run x-range when stored NaN values are omitted.

Bulk jobs use continuous core callbacks (the sheet's semantics); spatial
jobs use the spatial engine's default discrete-Rb callbacks (flat memory
on Julia 1.13.5 — see the memory-leak notes in the project history).

## Reproducibility status and known limitations

The catalogue and its verification scope are documented in
[data/published_results/README.md](data/published_results/README.md). The
following boundaries are explicit for scientific interpretation:

- **Solver settings are preserved for published reproductions.** The Julia
  engine retains the historical tolerances, step sizes, founder RNG modes and
  callback semantics needed to match the saved outputs. Known artifacts are
  documented in the catalogue (for example a few Jayawant saved-reference cells
  whose original adaptive solver stepped over the 20-min TLR pulse). Changes to
  tolerances, `force_dtmin`, breakpoint stepping or parameter-combination rules
  would change reproduced values and must be versioned rather than applied
  silently.
- **Determinism scope.** Legacy founder draws and pinned `founder_draws` match
  the published seeds. Some stochastic/screening code paths (for example
  spatial division/seed hashing and thread-local sampling) can depend on thread
  count, Julia version or scheduling; spatial runs with custom models lacking
  the cell-cycle/apoptosis species may fail or require TF7 module definitions.
  Results record configuration/job metadata, but cross-thread spatial repeats
  are not claimed to be bit-identical.
- **Bulk vs spatial engines differ by design.** Bulk uses continuous core
  callbacks and a pending-newborn integration loop; spatial uses its
  step-quantized agent-based update and discrete-Rb callbacks. See "Divergences
  from the upstream spatial engine copy" above.
- **Model combination retains legacy duplicate-name behaviour.** Parameter
  tables in published models include duplicated names and the combination
  pipeline preserves them to maintain exact column ordering with saved
  `founder_draws`; when editing models, check parameter/reaction context in the
  diagram inspector.
- **Reproduction-bundle generators** (`tools/build_norris_*.py`) require local
  upstream reproduction archives (overridable environment roots plus
  `NORRIS_RAW_TSV`); they are not needed to run or test the web application, and
  their saved input archives are not bundled in git. Bundled reference bundles
  carry their config/job specs with repo-relative model directories.
- **Test coverage.** Automated tests cover catalogue/model contracts, cohort
  mapping/statistics, path-validation regressions and the sandbox archive,
  spawner policy and process-adapter logic; the full Julia solver requires
  Julia 1.13.5 and is validated separately using the documented manual
  commands. CI checks Python (3.10 and 3.12), JavaScript syntax and shell
  syntax.

## Testing and continuous integration

Run the same checks locally and in GitHub Actions (`.github/workflows/ci.yml`):

```bash
python3 -m py_compile server.py importer.py cohort.py cellcycle.py \
  diagram_analysis.py model_graph.py notebook_analyses.py sandbox/*.py tools/*.py
python3 -m unittest discover -s tests -q
for f in app/static/*.js; do node --check "$f"; done
bash -n tools/update_live.sh tools/supervise_reruns.sh sandbox/build_worker.sh
sh -n sandbox/worker/run-job.sh
```

The unit/regression tests cover the published-result catalog contracts
(verified entries, multi-condition grouping, model manifests, portable bundle
configs and reference data), cohort parsing/mutation-to-parameter
mapping/survival statistics, tied-event concordance, path validation and OncoKB
filter state. CI runs on pushes to `main` and pull requests.

## License and provenance

The application code and bundled model definitions are released under the GNU
General Public License v3.0 (`LICENSE`), consistent with the upstream
`SiFTW/multiscale-bcell` project from which the core multiscale model code is
derived. Published model parameters, patient-cohort tables, and reference
outputs are included for reproducibility with attribution to their papers and
upstream repositories; see [NOTICE.md](NOTICE.md),
`data/published_results/README.md` and `data/cohort/NOTICE.md`. OncoKB API
keys are supplied by the user at request time and are never written to disk or
included in logs/exports. Deployment trust boundaries are in
[SECURITY.md](SECURITY.md).
