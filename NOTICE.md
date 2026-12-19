# License, attribution and data provenance

## Project license

The application source code in this repository is released under the **GNU
General Public License v3.0** (`LICENSE`). The core multiscale model machinery
was derived from the author's earlier `SiFTW/multiscale-bcell` repository
(https://github.com/SiFTW/multiscale-bcell, GPL-3.0). Citation metadata is
provided in `CITATION.cff`.

## Published models and reproduction data

The built-in published reproductions under `data/published_models/`,
`data/published_results/` and `data/cohort/` are bundled for numerical
reproducibility with attribution to the papers and upstream repositories that
produced them:

| Content | Paper | Upstream source |
|---|---|---|
| `norris-legacy-multiscale` model, reproduced C1/C2/C4 cohort datasets and results, `data/cohort/muts2params_norris.csv` | Norris et al., *Blood Cancer Journal* 2024, https://www.nature.com/articles/s41408-024-01090-y | https://github.com/SiFTW/norrisEtAl |
| `vareli-2025-bcr-tlr-nfkb` model, Figure 7D and Figures 6A–B reference bundles | Vareli et al., *Cell Death & Disease* 2025, 16:620 | https://github.com/SiFTW/VareliEtAl |
| `jayawant-2023-bcr-tlr-nfkb` model, Figure 5B–E saved 25-cell reference bundle | Jayawant et al., *Frontiers in Oncology* 2023, 13:1181660, https://doi.org/10.3389/fonc.2023.1181660 | https://github.com/SiFTW/NFkBModel |

The reproduced patient cohorts (Chapuy/DFCI 2018, Lacy 2020, MSK-IMPACT Heme
2024) are compact, de-identified derived tables built from public cBioPortal
studies as described in `data/published_results/README.md`. No directly
identifying patient information is stored. Users redistributing or reusing
these tables should cite the original studies and observe the source studies'
and cBioPortal's data-use terms. If a source study or rights holder requires a
different attribution or withdrawal, please open an issue or contact the
maintainers.

The CSV model definitions and saved paper reference outputs were obtained from
the authors' public repositories listed above. Attribution is provided in each
model manifest (`data/published_models/*/manifest.json`). Some upstream
repositories do not carry a separate license file; they are included here as
part of the authors' own modelling code and data for scientific reproduction.
Third-party material remains attributable to its original authors.

## Third-party software

- `julia/Manifest.toml` pins Julia 1.13.5 packages (SciML / DifferentialEquations,
  CSV, DataFrames, etc.); each package is distributed under its own license and
  is fetched by Julia's package manager rather than vendored here.
- `julia/multiscaleModel_TF7_fast/csv2Julia/csv2model-multiscale.py` is adapted
  from https://github.com/SiFTW/CSV2JuliaDiffEq.
- Optional maintenance helpers in `tools/` (`make_plotly.py`) use pandas and
  plotly if installed; they are not required to run the web application.
- OncoKB is a separate service (https://www.oncokb.org). This project is not
  affiliated with OncoKB. User-supplied API keys are sent only to the configured
  OncoKB API base for the requested annotation request and are never persisted.
