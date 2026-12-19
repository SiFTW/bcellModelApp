# Verified published-result reproductions

`catalog.json` drives the **Reproduce published result** panel on New run and is served by
`GET /api/published-results`. Only entries whose published result has been verified exactly are
listed here.

## Included (verified)

| Paper | Model setup | Result(s) | Status |
|---|---|---|---|
| Norris et al., *Blood Cancer Journal* 2024 (`SiFTW/norrisEtAl`, legacy image `siftw/norrisetal:latest`) | `norris-legacy-multiscale` — NFkB, cellCycle, apoptosis, differentiation + linking; 194 species, 564 parameters; 6 h; preCV 0.11; seed 123; exact published IKK input curve | Chapuy/DFCI 2018 **C1** (112 patients; Figures 4A/B, 5C/D); Lacy 2020 strict R-CHOP **C2** (354 patients; Figures 4C/D, 5E/F); MSK-IMPACT Heme 2024 **C4** (276 patients; Figures 4E/F, 5G/H) | Verified exact: all 38/38 published category tables per cohort match with zero row mismatches; C1 100-cell averages match the canonical `6hDF_avg.csv` to max rel. diff < 1e-12; C2/C4 158/158 unique profiles reproduced. Included in `catalog.json`. |

The three Norris cohort results are also bundled as built-in cohort results (with published Figure
4/5 Kaplan–Meier panels) under `data/cohort/reproduced/`, and their exact mapped cohort datasets are
tracked under `data/cohort/reproduced_datasets/`.

## Investigated but not included (no exact published-result reproduction confirmed)

These papers were found through `https://mitchell.science/publication/` and their public
GitHub/supplement code was inspected; no catalog entries are added because exact reproduction of
their published figures/results was not verified:

- **Vareli et al. 2025** (`https://github.com/SiFTW/VareliEtAl`): BCR/TLR/NF-κB model and saved
  teaching outputs; original conditions/curves can be reconstructed, but the current app engine
  cannot yet reproduce them exactly (paper-specific module set, fixed pre-simulation time and
  callback requirements; saved Figure 6 cross-talk founder realization used unseeded RNG state).
- **Jayawant et al. 2023** (`https://github.com/SiFTW/NFkBModel`): Figure 5B–E conditions and
  saved outputs exist; exact scriptable reproduction requires paper-specific modules, Julia 1.8
  Xoshiro founder draws and engine options not supported by the current app engine.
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

This strict filter follows the requirement that approximate matches are unacceptable: the catalog
contains only results whose published numbers/categories have been checked exactly.
