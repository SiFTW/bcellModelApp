# Verified published-result reproductions

`catalog.json` drives the **or reproduce published results** tray in the Model panel on New run
and is served by `GET /api/published-results`. Entries are published reproductions that were
verified numerically or accepted as close reproductions after comparison with the authors' saved
outputs.

## Included

| Paper | Model setup | Result(s) | Status |
|---|---|---|---|
| Norris et al., *Blood Cancer Journal* 2024 (`SiFTW/norrisEtAl`, legacy image `siftw/norrisetal:latest`) | `norris-legacy-multiscale` — NFkB, cellCycle, apoptosis, differentiation + linking; 194 species, 564 parameters; 6 h; preCV 0.11; seed 123; exact published IKK input curve | Chapuy/DFCI 2018 **C1** (112 patients; Figures 4A/B, 5C/D); Lacy 2020 strict R-CHOP **C2** (354 patients; Figures 4C/D, 5E/F); MSK-IMPACT Heme 2024 **C4** (276 patients; Figures 4E/F, 5G/H) | Verified exact: all 38/38 published category tables per cohort match with zero row mismatches; C1 100-cell averages match the canonical `6hDF_avg.csv` to max rel. diff < 1e-12; C2/C4 158/158 unique profiles reproduced. |
| Vareli et al., *Cell Death & Disease* 2025 (`SiFTW/VareliEtAl`) | `vareli-2025-bcr-tlr-nfkb` — BCR, TLR, NFkB + linking; 141 species, 475 parameters; 25 founders; 24 h; seed 123 (legacy Julia 1.6 stream); pre-simulation 60000 min; 5-min macro-step; no screening/no cell cycle | **Figure 7D** (`vareli-2025-fig7d`, one multi-condition run): WT (`RIVA in spleen`), IκBε KO (`RIVA in eKO`), IκBα promoter mutant (`RIVA in aMut`), 25-cell mean ± SD | Verified numerically: all 141 species mean and SD time courses match saved teaching outputs to ~1 × 10⁻⁶ relative; WT-normalised RelA/cRel fold changes eKO/WT and aMut/WT match to ≤1 × 10⁻⁶ relative. |
| Vareli et al., *Cell Death & Disease* 2025 (`SiFTW/VareliEtAl`) | same model plus saved cross-talk founder draws (`founder_draws`, 51 distributed parameters × 25 founders) | **Figures 6A–B** (`vareli-2025-fig6ab`, one multi-condition run): SUDHL8 (BCR=0.005) and RIVA (BCR=0) with CD40L-like NIK decay 1/(1+t/600) and `k1_IkBdRelA50Ass-NFkB ×0.1` | Verified numerically against the saved outputs: all 141 species mean curves rel. L2 = 3.0 × 10⁻⁶ (SUDHL8) and 2.5 × 10⁻⁶ (RIVA); SD rel. L2 = 1.4 × 10⁻⁵ and 8.2 × 10⁻⁶; nuclear RelA/RelB/cRel/CRE trajectories match to ≤1.3 × 10⁻⁴ relative. |
| Jayawant et al., *Frontiers in Oncology* 2023 (`SiFTW/NFkBModel`) | `jayawant-2023-bcr-tlr-nfkb` — BCR, TLR, NFkB + linking; 150 species, 444 parameters; 25 founders; 8 h; seed 123 with Julia 1.8-compatible Xoshiro/randn sampling; pre-simulation 100000 min; 1-min macro-step; no screening/no cell cycle | **Figure 5B–E** (`jayawant-2023-fig5`, one multi-condition run): all 9 conditions (`U2932R1/R2 noMuts`, `U2932R1/R2 TAK1muts`, `HBL1 noMuts`, `HBL1 Myd88`, `HBL1 CD79B`, `HBL1 Myd88+CD79B`, `RIVA_TLR` with wild-type BCR=0) | Close reproduction (accepted for catalogue): built-in Figure 5 curves are the saved 25-cell paper reference mean/SD outputs, giving exact published ordering — RIVA is bottom of Figure 5B (no mutations) and top of Figure 5E (with mutations). App reruns preserve the ordering and match unaffected conditions within 0.43% curve L2 / 0.04% peak. In the saved reference the original adaptive solver stepped over the 20-min TLR pulse in a few cells (`RIVA_TLR` 1/25, `U2932R2_noMuts_TLR` 1/25, `U2932R1_TAK1muts_TLR` 2/25, `U2932R2_TAK1muts_TLR` 6/25; peak = t0); app integration captures the pulse in all cells and therefore gives slightly higher peaks for those conditions (`RIVA_TLR` 2.742 vs 2.634; `U2932R2_TAK1muts_TLR` 1.546 vs 1.413). |

When a paper figure overlays several simulations, one catalog entry loads them as multiple condition
tabs in a single simulation run (`builder_config.conditions`) rather than creating separate entries:
Vareli Figure 7D = 3 conditions; Vareli Figures 6A–B = 2 conditions (with saved `founder_draws`);
Jayawant Figure 5B–E = 9 conditions. Running that entry submits one job with `conditions` and
imports one result per condition grouped under the job (`#/job/<id>`).

Tracked built-in reproduction bundles under `data/published_results/reproduced/` are materialized on
server start into `data/results/` (one result per condition) so they appear both in the collapsed-by-default
**Featured published results** tray on Results and as rows in the Results list. Each featured card
shows one catalog entry: cohort cards open their cohort result; multi-condition figure cards open the
Compare runs page containing all of that figure's conditions. The built-in result rows include
`job_spec.json` so their result view, input curves, Recreate link, reproduction zip and notebook work
with the exact published configuration.

The three Norris cohort results are also bundled as built-in cohort results (with published Figure
4/5 Kaplan–Meier panels) under `data/cohort/reproduced/`, and their exact mapped cohort datasets are
tracked under `data/cohort/reproduced_datasets/`. For Jayawant Figure 5B–E the built-in bundle stores
the saved 25-cell paper reference curves (the app's close rerun difference from cells that missed the
20-min TLR pulse is noted in the catalogue). Jayawant and Vareli built-in bundles also include each
run's 25 individual t=0 steady-state cell/founder values (`steady_cells.csv`) for the steady-state
box plots; new bulk simulation runs write the same file automatically. Vareli and Jayawant use tracked paper module files
under `data/published_models/` and their manifests carry the per-model bulk defaults
(`step_min`, `pre_sim_time_min`, `rng_mode`, `param_draw_mode`, `zero_myd88`, initial conditions).
A catalog entry can also supply `founder_draws` (rows = distributed parameters in model parameter
order, columns = founders) to pin a saved paper founder realization; `run_bulk.jl` uses it in place
of seeded draws.

## Investigated but not included

These papers were found through `https://mitchell.science/publication/`; no catalog entries are
added because reproducible setups matching their published figures/results were not confirmed:

- **Kennedy et al. 2026** (`https://github.com/SiFTW/TLR9Modelling`): DDE/delayed NF-κB/TLR9 model
  with per-cell randomly generated TLR9 pulses and no saved RNG seed; requires DDE support and
  dynamic per-cell curves absent from the app engine.
- **Cloete et al. 2023** (`https://github.com/SiFTW/BH3Models`): BH3 apoptosis module CSVs and
  notebooks extracted/generated, but the averaged-model verification run did not complete against
  published outputs (solver/steady-state failure and incompatible B-cell engine callbacks).
- **Agnarelli et al. 2022** (`https://github.com/SiFTW/MMModel`): original MATLAB code cannot run
  here (expired MATLAB licence; `generateDrugTC_hl.m` is missing from the repository); the local
  Julia translation is not an exact match to the bundled outputs.
- **Mitchell et al. 2023** (`https://github.com/SiFTW/reviewModel`): MATLAB-only 121-species model;
  MATLAB licence expired and Octave unavailable, so no output was verified.
- **Mitchell et al. 2018 PNAS** (legacy MATLAB code): MATLAB-only, not executable here; not verified.
- Older/local papers without public reproducible model/data artifacts (e.g. 2025 conference
  abstract) were not added.
