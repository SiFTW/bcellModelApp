/* Help centre: documentation, tutorials and interactive guided quick start. */
(function () {
  const hq = (sel, root) => (root || document).querySelector(sel);
  const hqa = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  function hEsc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  /* ------------------------------------------------------------------ Documentation */
  const DOC_SECTIONS = [
    {
      id: 'overview', title: 'Overview, navigation and help',
      html: `
        <p>This portal runs modular multiscale models in <strong>bulk</strong> (well-mixed population) or <strong>spatial</strong> (agent-based 2D/3D) mode. The default model is the TF7 combined B-cell lymphoma model. Results, inputs, cell counts, concentration trajectories and spatial snapshots are stored in the server's results registry.</p>
        <table class="help-doc-table"><thead><tr><th>Control / area</th><th>What it does</th></tr></thead><tbody>
          <tr><td>New run</td><td>Opens the simulation builder: model, run parameters, stored species, per-condition signalling curves/treatment, spatial arrangement and submission. The <strong>Run type</strong> selector offers Bulk, Spatial and <strong>Cohort</strong> (patient-specific simulations from a cBioPortal dataset). A collapsible <strong>or reproduce published results</strong> tray at the bottom of the <strong>Model</strong> panel lists published-result setups grouped by paper (Norris 2024 cohorts, Vareli 2025 Figure 7D and Figures 6A–B, Jayawant 2023 Figure 5B–E); clicking one fills the settings (cohort entries leave only the user's OncoKB API key to enter). When all builder parameters and conditions match a setup whose result already exists in Results, a link to that result appears next to the <strong>Submit run</strong> button.</td></tr>
          <tr><td>Results</td><td>Lists completed runs with kind and <strong>disk space used</strong> per result. Filter/search, select runs, open run details/cohort results, compare selected runs, or unlock password-protected <strong>Admin: delete results</strong> mode.</td></tr>
          <tr><td>Compare</td><td>Overlays time courses from multiple runs or whole run sets; includes cell-cycle and lineage comparison.</td></tr>
          <tr><td>Model</td><td>Interactive SBGN-style model viewer/editor, custom models, parameter search, module files and file viewer.</td></tr>
          <tr><td>Jobs</td><td>Queue and status of submitted simulations, progress, logs, links to finished results and disk usage (result disk / job workspace).</td></tr>
          <tr><td>Help (nav link and ▾ menu)</td><td>Opens this help centre. The Help menu offers <strong>Documentation</strong>, <strong>Tutorials</strong> and <strong>Guided quick start</strong>.</td></tr>
          <tr><td>Documentation tab</td><td>Detailed reference for every input, selector, checkbox, canvas and export button. Use the search box on the left to filter the documentation.</td></tr>
          <tr><td>Tutorials tab</td><td>Five worked walk-throughs: basic bulk, comparing runs, a 2D follicle with CpG then drug and region comparison, a 3D CD40 feeder co-culture, and a patient cohort run with survival stratification.</td></tr>
          <tr><td>Guided quick start tab</td><td>Starts the interactive tour. It highlights controls in sequence and advances automatically as you enter values or click highlighted buttons until you have submitted a small simulation and opened its result.</td></tr>
        </tbody></table>`
    },
    {
      id: 'model', title: 'New run — Model',
      html: `
        <table class="help-doc-table"><thead><tr><th>Field / button</th><th>What it does</th></tr></thead><tbody>
          <tr><td>or reproduce published results</td><td>Collapsible tray at the bottom of the New run Model panel, grouped by paper heading. Entries fill model, dataset/mapping table (where applicable), run parameters, species storage, curves, treatment and condition name; cohort entries enable OncoKB with the API key left blank for you to enter (never stored). Included: Norris et al. 2024 Figure 4/5 cohorts C1, C2 strict and C4; Vareli et al. 2025 Figure 7D (one run with WT, IκBε KO and IκBα mutant conditions) and Figures 6A–B (one run with SUDHL8 and RIVA cross-talk conditions); Jayawant et al. 2023 Figure 5B–E (one run with all nine conditions). Figures with multiple simulations load them as multiple condition tabs in a single run. Only when the current builder parameters/conditions all match a setup whose result already exists in Results does a link to that result appear next to the Submit run button; modifying any field, curve, treatment, condition or dataset removes it.</td></tr>
          <tr><td>Model</td><td>Selects the model definition to run. <code>TF7 combined model (default)</code> is the packaged model. Custom models you define or import appear in this list.</td></tr>
          <tr><td>Define custom model…</td><td>Opens a panel for creating a new model from module definition files (reactions, rate laws, parameters) and optional callbacks.</td></tr>
          <tr><td>Import notebook sheet…</td><td>Opens the notebook importer: upload an <code>.ipynb</code> sheet, analyse it for modules, curves, conditions and mutations, then supply the detected module files or combined CSVs.</td></tr>
          <tr><td>Model name</td><td>Name under which a newly defined custom model is saved.</td></tr>
          <tr><td>Linking module name</td><td>Name of the linking module (default <code>linking2023</code>). Linking reactions connect the individual modules.</td></tr>
          <tr><td>Reactions / Rate laws / Parameters (linking)</td><td>Three CSV files defining the linking module: its reactions, kinetic rate laws and parameters.</td></tr>
          <tr><td>+ Add module</td><td>Adds another custom module card with Module name, Reactions, Rate laws and Parameters file selectors. Every module needs all three files.</td></tr>
          <tr><td>Callbacks (optional)</td><td>Optional Julia callback overrides for cell decisions. Each role has an <strong>Enable</strong> checkbox, a <strong>Condition</strong> expression (returns a value crossing zero) and <strong>Affect</strong> statements executed at the crossing. The Reset button restores defaults.</td></tr>
          <tr><td>Rb / ribosome switch</td><td>Condition plus On up-crossing / On down-crossing statements controlling the cell-cycle Rb switch.</td></tr>
          <tr><td>Cell division</td><td>Condition and Affect statements controlling when a cell divides and what happens at division.</td></tr>
          <tr><td>Cell death</td><td>Condition and Affect statements controlling when a cell dies (e.g. CPARP threshold).</td></tr>
          <tr><td>Save model</td><td>Validates the custom model files/callbacks and saves the model so it appears in the Model selector.</td></tr>
          <tr><td>Notebook file (.ipynb)</td><td>Choose the Jupyter/Julia notebook sheet to analyse.</td></tr>
          <tr><td>Analyze notebook</td><td>Parses the notebook, reports detected parameters, curves, conditions, mutations and analyses, and reveals the file-upload steps.</td></tr>
          <tr><td>Per-module files / Combined model files</td><td>Choose whether to upload reactions/rate laws/parameters CSVs separately per module or as the three combined CSVs. Combined mode uncombines by module suffixes.</td></tr>
          <tr><td>Linking module name / files (import)</td><td>Linking-module name and its three files for the imported notebook model.</td></tr>
          <tr><td>Combined reactions/rateLaws/parameters.csv</td><td>Combined CSV uploads used by <strong>Uncombine into module files</strong>.</td></tr>
          <tr><td>Module files per detected module</td><td>Reactions, rate laws and parameters file selectors for each module detected in the notebook.</td></tr>
          <tr><td>Import model</td><td>Validates the supplied files and either reuses an identical existing model or asks for a name and saves it.</td></tr>
          <tr><td>Save uploaded model</td><td>Appears when a new name is needed; saves the imported model into the model library.</td></tr>
        </tbody></table>`
    },
    {
      id: 'parameters', title: 'New run — Run parameters',
      html: `
        <p>Run parameters are shared by all condition tabs in a run.</p>
        <table class="help-doc-table"><thead><tr><th>Field / button</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Job name</td><td>Optional human-readable name shown in Jobs, Results and plot titles. A default is used if left blank.</td></tr>
          <tr><td>Run type — Bulk</td><td>Populations of cells (default). Well-mixed population simulation using the bulk driver (fast; no spatial positions or snapshots).</td></tr>
          <tr><td>Run type — Spatial</td><td>Populations of cells with spatial resolution and signalling between cells. Agent-based spatial simulation using the spatial engine (2D or 3D, snapshots, regions, stromal arrangement). Spatial founder screening defaults on.</td></tr>
          <tr><td>Run type — Cohort</td><td>Patient cohorts from a sequencing dataset. Simulates every patient in an uploaded cBioPortal dataset using patient-specific mutations mapped to model parameters.</td></tr>
          <tr><td>Founders (n_founders)</td><td>Number of initial tumour founder cells/clones drawn. For spatial templates, this is how many tumour positions are sampled from the template's tumour candidates.</td></tr>
          <tr><td>Duration (duration_h, hours)</td><td>Simulated duration in hours. Bulk and spatial time series run from t = 0 to this value.</td></tr>
          <tr><td>Run parameters (main fields)</td><td>Job name, Run type (Bulk / Spatial / Cohort), Founders and Duration are always visible.</td></tr>
          <tr><td>Advanced parameters (tray)</td><td>Expand to change Division CV (divCV), Seed, Replicates, CPU cores and Founder screening. Defaults are suitable for most runs.</td></tr>
          <tr><td>Division CV (divCV)</td><td>Daughter-size/state asymmetry coefficient of variation at division. Presets 0 and 0.072; choose <code>Custom…</code> to type any non-negative value. With 0, daughters are identical; bulk runs fold each lineage to one weighted representative daughter for large speedups while preserving population counts, means and SDs.</td></tr>
          <tr><td>Custom divCV</td><td>Appears when Custom is selected; enter the division-timing CV directly.</td></tr>
          <tr><td>Seed</td><td>Random seed for founder parameter draws, stochastic events and template subsampling. Reusing the same seed reproduces the same simulation.</td></tr>
          <tr><td>Replicates</td><td>Runs the whole simulation N times using seeds seed, seed+1, …, seed+N−1 and combines them into one result with replicate mean ± SD error regions.</td></tr>
          <tr><td>CPU cores</td><td>Julia threads requested for the job. The server clamps it to its cap and leaves cores free for other users.</td></tr>
          <tr><td>Screen founders</td><td>Rejects/redraws founder parameter sets whose unstimulated, unmutated lineage proliferates autonomously (≥4 divisions or generation ≥4 in the screening horizon). Off by default for bulk (matches NB02), on by default for spatial. Mutations/treatments are applied afterwards.</td></tr>
        </tbody></table>`
    },
    {
      id: 'species', title: 'New run — Species storage',
      html: `
        <table class="help-doc-table"><thead><tr><th>Field / button</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Store all species</td><td>Checked by default: stores every model species in the output tables/snapshots, making every species available for plotting and diagram inspection (larger files). Uncheck to reveal the species picker and store only a chosen subset.</td></tr>
          <tr><td>Search species</td><td>Filters the checkbox list by species name.</td></tr>
          <tr><td>Select all / None</td><td>Checks or unchecks every species currently in the list.</td></tr>
          <tr><td>Species checkboxes</td><td>Species to store when Store all is off. Cell-cycle markers (Cdh1, cycA, cycE, cycB, cycD, Mass) are always stored for spatial snapshots and bulk marker output.</td></tr>
        </tbody></table>`
    },
    {
      id: 'conditions', title: 'New run — Conditions, signalling curves and treatment',
      html: `
        <p>Each condition tab has its own signalling curves, treatment and mutations; the model, run parameters, species storage and cohort dataset are shared. A multi-condition job runs every tab sequentially and imports one result per condition. In <strong>Cohort</strong> run type, the first condition tab's curves and treatment are applied to every patient in the cohort and the per-condition mutations section is hidden.</p>
        <p>The <strong>Treatment</strong> and <strong>Mutations</strong> sections are collapsed by default; click their summaries to expand them. They open automatically when a loaded condition already defines treatment or mutations.</p>
        <table class="help-doc-table"><thead><tr><th>Field / button</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Condition tabs / + Add condition / ×</td><td>Switch between conditions, add another condition tab, edit its name using the name box, and close a tab. <strong>+ Add condition</strong> adds an independent condition to the same job.</td></tr>
          <tr><td>Condition name</td><td>Name for the active condition, used in result titles, Compare sets and condition tabs.</td></tr>
          <tr><td>Curve cards (TLR, BCR, NIK and imported signals)</td><td>Each signalling input has <strong>Steady state</strong> (pre-stimulation) and <strong>Time course</strong> selects, both defaulting to <strong>None</strong>. Cards stay compact until either select is set to a named preset (read-only graph preview) or <strong>Custom…</strong> (graph plus editable point table).</td></tr>
          <tr><td>Preset / Custom (per curve phase)</td><td>Loads a named preset's points for that curve phase, or chooses Custom… to edit the points. The graph expands only for active (non-None) phases. Choosing None returns the phase to zero and collapses it.</td></tr>
          <tr><td>t_min / value point table</td><td>Shown for Custom… curves. <code>t_min</code> is time in minutes from simulation start and <code>value</code> is the input amplitude. Linear interpolation is used between points and the end values are held beyond the range.</td></tr>
          <tr><td>Remove (point row)</td><td>Deletes that point from the curve; at least one point remains.</td></tr>
          <tr><td>+ Add point</td><td>Appends a new point after the last one so you can extend or shape the curve.</td></tr>
          <tr><td>Treatment preset</td><td>Loads a built-in treatment (none, venetoclax, rchop, rchop_ven, pola_rchp, nikinh, nikinh_ven), filling its name, start time and parameter targets.</td></tr>
          <tr><td>Name (treatment)</td><td>Name of the treatment recorded in result metadata; typing a custom name with custom targets is allowed.</td></tr>
          <tr><td>Start (start_h, hours)</td><td>Time in hours at which treatment starts. Before start no treatment scaling is applied; at/after start the targets take effect. In spatial runs a delayed treatment is applied at the first step at or after this time.</td></tr>
          <tr><td>Targets rows</td><td>Parameter name/autocomplete field and multiplier. A multiplier scales that parameter (e.g. 0.1 reduces a rate to 10%). Context text shows reactions using the parameter; <strong>Remove</strong> deletes the target row.</td></tr>
          <tr><td>+ Add target</td><td>Adds another parameter target to the treatment.</td></tr>
          <tr><td>Individual mutations (Mutations tray)</td><td>For Bulk and Spatial runs, expand the collapsible <strong>Mutations</strong> panel under Conditions to multiply individual parameters from the start of the run (applied after founder screening, independent of treatment timing). It is hidden for Cohort runs, which derive patient-specific mutations from the uploaded dataset and the <code>muts2params</code> table instead.</td></tr>
        </tbody></table>`
    },
    {
      id: 'cohort', title: 'New run — Patient cohort simulation (cBioPortal, OncoKB, muts2params)',
      html: `
        <p>Select <strong>Run type = Cohort</strong>. Cohort runs treat every patient in an uploaded cBioPortal dataset as a separate bulk simulation using the shared model and run parameters above, plus patient-specific parameter multipliers derived from their mutations via an editable <code>muts2params</code> table. Patients run concurrently across available sandbox workers (up to <code>BCELLAPP_COHORT_CONCURRENCY</code>, default 3) and are combined into <strong>one job/result</strong> (result kind <code>cohort</code>, progress shows completed count and active patients). The first condition tab's signalling curves and treatment apply to every patient; the same seed is used for every patient so differences reflect patient genetics.</p>
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Upload .tar.gz / Upload &amp; unpack</td><td>Uploads a cBioPortal study archive (for example <code>dlbcl_dfci_2018.tar.gz</code>). The server safely unpacks it and parses clinical patient/sample tables, MAF mutations, <code>data_sv.txt</code> structural variants and optional <code>data_cna.txt</code> matrices, preserving paired sample/patient identifiers and all clinical columns. Mutation rows are read from the archive; silent/non-coding rows are counted but not simulated.</td></tr>
          <tr><td>Existing dataset select / Load dataset</td><td>Load a previously uploaded parsed dataset from the server without uploading again.</td></tr>
          <tr><td>OncoKB filtering (optional)</td><td>Tick <strong>Use OncoKB filtering</strong> and enter an OncoKB API key to annotate protein-changing variants and keep only <em>Oncogenic</em> / <em>Likely Oncogenic</em> variants. The API key is required for annotation and is never stored. Choose the scope: <strong>Genes present in muts2params table</strong> (recommended; fewer API calls) or <strong>All coding variants</strong>. Responses are cached per dataset. Errors such as a rejected key or network failure are shown clearly and do not fabricate annotations.</td></tr>
          <tr><td>Annotate &amp; apply filter / Remove filter</td><td>Annotate with OncoKB and activate or deactivate the oncogenic filter. Removing the filter restores all functional variants while keeping cached annotations.</td></tr>
          <tr><td>Dataset summary tiles</td><td>Shows study name/citation, patient and sample counts, functional mutation rows, unique variants, structural variants, assigned/unassigned variant counts, detected clinical survival metrics and OncoKB status.</td></tr>
          <tr><td>muts2params table</td><td>Defaults to the Norris et al. <code>muts2Params</code> table (263 rows from SiFTW/norrisEtAl Figure 3). Rows have Type, Gene, Alteration, Parameter, Amount, Effect, Source and Remove. Type, Gene, Alteration and Parameter use autocomplete text inputs (datalists from model parameters, table entries and dataset variants). Edit values inline or click <strong>+ Add mapping row</strong>. Parameter <code>0</code> marks a variant as explicitly neutral. <strong>Save mappings</strong> persists edits and immediately recalculates active unassigned variants; unsaved edits are also saved automatically before submitting or applying OncoKB.</td></tr>
          <tr><td>Filter table / Reset to Norris table / Save mappings</td><td>Filter edits by gene/alteration/parameter; reset the whole dataset table to bundled Norris defaults; save edited rows. Saved row values persist per dataset.</td></tr>
          <tr><td>Unassigned mutations table</td><td>All active variants not matched by the current table, ordered by dataset frequency (patients carrying the variant first, then mutation rows) so common mutations are assigned first. Shows inferred GOF/LOF effect and source (local heuristic or OncoKB), patient/row counts and OncoKB status. <strong>Assign</strong> adds a prefilled row to the top of the table with a suggested amount (1.5 for GOF, 0.5 for LOF) and focuses the autocomplete parameter field. <strong>Load more unassigned</strong> pages through the frequency-ordered list.</td></tr>
          <tr><td>Effect inference</td><td>For each variant the UI shows an inferred gain-of-function / loss-of-function effect: OncoKB mutation effect when annotated, otherwise a transparent local heuristic (truncating/splice variants → LOF; CNA AMP → GOF, HETLOSS → LOF; curated B-cell GOF/LOF gene sets for missense/fusions; unknown otherwise). Table rows also display the direction implied by the mapped amount (&gt;1 GOF, &lt;1 LOF).</td></tr>
          <tr><td>Patients / clinical annotations preview</td><td>Shows the first 25 paired patients with unique sample IDs, parsed survival times/status for detected metrics (e.g. OS, PFS from <code>*_MONTHS</code>/<code>*_STATUS</code> columns), mutation counts and effective parameter multiplier counts.</td></tr>
          <tr><td>Patient multiplier grouping (Norris pipeline)</td><td>For each patient, unique active variant mappings produce <code>(parameter, amount)</code> pairs. Repeated identical pairs are counted <em>n</em> and contribute <code>amount^n</code>; factors for the same parameter from different amounts multiply together. Neutral (parameter 0) and unassigned variants have no effect. Multipliers are passed to the bulk engine as <code>mutations</code> and applied to every founder after screening.</td></tr>
        </tbody></table>`
    },
    {
      id: 'spatial', title: 'New run — Spatial arrangement',
      html: `
        <p>This card appears only in Spatial mode. The arrangement defines the initial tumour and stromal positions used for all conditions in the job.</p>
        <table class="help-doc-table"><thead><tr><th>Field / button</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Preset arrangement</td><td>Use one of the built-in spatial templates stored in <code>julia/templates/</code>.</td></tr>
          <tr><td>Custom arrangement</td><td>Place your own stromal points; tumour founder positions are sampled in the domain and your placed points are added as fixed anchors.</td></tr>
          <tr><td>Show cytokine fields</td><td>Draws the selected stromal signal field (NIK dose or a named signal such as CD40/BAFF) beneath the arrangement points and shows its colour legend/max on the current slice.</td></tr>
          <tr><td>Cytokine field</td><td>Selects which field to preview: Combined NIK dose or an individual signal from the model's signal list.</td></tr>
          <tr><td>Snapshot storage cap (spatial)</td><td>Sets the maximum stored size for this result's spatial <code>snapshots.csv</code> (60–4096 MB). Default 120 MB; larger caps keep more frames by reducing the automatic time stride. The estimate line below the field shows an approximate full raw snapshot size and how many hourly frames are expected to be stored. The raw hourly snapshot table stays in the job directory; results are capped to keep them manageable. Custom cap… reveals a numeric MB box.</td></tr>
          <tr><td>Arrangement preset</td><td>Selects the preset template. The description below lists dimension, description and point count. The default is <code>CD40 feeder layer + suspension tumour cells (3D)</code>. Other presets include dispersed 3D/2D, excluded 3D/2D, follicle slice 2D and organoid 3D.</td></tr>
          <tr><td>Preset arrangement canvas</td><td>Top-down (−300…300 µm) view of all template points coloured by cell type, with legend counts per type. When cytokine fields are enabled the selected field heatmap is drawn under the points.</td></tr>
          <tr><td>3D preview canvas</td><td>Shows all preset points in the 3D well sphere. Drag to rotate; points are faded according to distance from the z slice. The title shows rotation and point count.</td></tr>
          <tr><td>z layer (preset 3D preview)</td><td>Moves the preview/field slice and readout from −300 to +300 µm. Presets can define a default_z (e.g. −285 µm for the CD40 feeder preset). Points near the slice are brightest.</td></tr>
          <tr><td>Dimensions (custom: 2D / 3D)</td><td>Chooses whether the custom arrangement and spatial engine are 2D or 3D.</td></tr>
          <tr><td>Stromal cell type to place</td><td>Cell type assigned to points you click on the custom canvas (e.g. Tfh, FDC, Macrophage, CD40 feeder, CAF, Fibroblast, Endothelial).</td></tr>
          <tr><td>z layer (custom 3D)</td><td>Sets the z coordinate (−300…300 µm) used when placing new custom points in 3D.</td></tr>
          <tr><td>Custom spatial canvas</td><td>Click to place a point of the selected type at that x,y (and current z in 3D). Domain is −300…300 µm in x and y. In 3D the preview beside it rotates by dragging.</td></tr>
          <tr><td>3D preview (custom)</td><td>Shows placed points and domain; drag to rotate. Used when custom 3D is selected.</td></tr>
          <tr><td>Placed points (N) / Delete</td><td>Lists custom points with type and coordinates; Delete removes an individual point.</td></tr>
          <tr><td>Clear all points</td><td>Removes all custom placed points.</td></tr>
          <tr><td>Field preview legend / note / error</td><td>Shows field name, colour gradient, field maximum on the current slice, an explanatory note (e.g. when the slice has zero signal) and any preview error.</td></tr>
        </tbody></table>`
    },
    {
      id: 'submit', title: 'New run — Submit',
      html: `
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Submit run</td><td>Validates inputs, POSTs the job specification to <code>/api/jobs</code>, queues it on the server and opens the Job page. Multi-condition jobs run conditions sequentially; replicates run with consecutive seeds.</td></tr>
          <tr><td>Builder status / notice boxes</td><td>Show validation errors, submission status, imported settings load confirmations or recreate warnings.</td></tr>
        </tbody></table>`
    },
    {
      id: 'results', title: 'Previous results page',
      html: `
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Search</td><td>Filters the results table by title, slug, condition or treatment.</td></tr>
          <tr><td>Kind</td><td>Filters by bulk, spatial or cohort results.</td></tr>
          <tr><td>Disk used</td><td>Total disk space used by each result directory in <code>data/results/&lt;slug&gt;</code> (human-readable, with exact byte count on hover). Also shown in Jobs and on the result/cohort page.</td></tr>
          <tr><td>Condition</td><td>Filters by condition name recorded in result metadata.</td></tr>
          <tr><td>Select all shown / Deselect all</td><td>Ticks or unticks all currently displayed results for comparison.</td></tr>
          <tr><td>Compare selected</td><td>Enabled when at least two results are selected; opens Compare with those runs loaded.</td></tr>
          <tr><td>Table checkboxes</td><td>Per-row selection for comparison.</td></tr>
          <tr><td>Featured published results</td><td>A collapsible tray at the top of the Previous results page, collapsed by default (click its summary to expand/collapse). It contains one card for every published result we can recreate: the Chapuy/DFCI C1, Lacy C2 strict and MSK-IMPACT C4 Norris cohort cards open their cohort result view with Figure 4 / Figure 5 Kaplan–Meier panels; Vareli 2025 Figure 7D and Figures 6A–B and Jayawant 2023 Figure 5B–E open their multi-condition Compare runs view. All built-in published results also appear as rows (marked published) in the Results list below.</td></tr>
          <tr><td>Result title / slug</td><td>Opens the run detail page.</td></tr>
          <tr><td>Kind, Condition, Treatment, Founders, Replicates, divCV, Duration, Snapshots</td><td>Metadata summary. Replicates marks multi-replicate results and legacy single-replicate results.</td></tr>
          <tr><td>Repro .zip</td><td>Downloads a self-contained reproduction package (Julia notebook, model files, config/template for spatial runs).</td></tr>
          <tr><td>Recreate</td><td>Opens New run pre-populated with that result's model, mode, parameters, curves, treatment and arrangement (and loaded cohort dataset for cohort results).</td></tr>
          <tr><td>Admin: delete results</td><td>Password-protected admin control. Clicking opens a password prompt; a successful check via <code>/api/admin/verify</code> enables an Admin column with per-result <strong>Delete</strong> buttons. Each delete asks for confirmation and sends <code>DELETE /api/results/&lt;slug&gt;</code> with the admin password, permanently removing the result directory and updating the results index/disk display. The server password is set by <code>BCELLAPP_ADMIN_PASSWORD</code> (default documented in README; change it in deployments).</td></tr>
        </tbody></table>`
    },
    {
      id: 'cohort-result', title: 'Cohort result page — survival stratification, Kaplan–Meier and regression',
      html: `
        <p>Opening a cohort result (<code>#/run/cohort-…</code>) shows its metadata/disk usage, a default per-patient tumour-cell-number trajectory chart, per-patient clinical table, survival stratification builder, Kaplan–Meier plots and regression analysis instead of the single-run time-series page.</p>
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Summary tiles / downloads</td><td>Shows patient/completion counts, founders per patient, duration, seed and result disk usage. Downloads include derived metrics CSV, clinical/survival CSV, patient parameter multipliers CSV, mean cohort cell-count series CSV and the cohort reproduction package (.zip containing metadata, patient configs, tables and README).</td></tr>
          <tr><td>Patient tumour cell numbers / Species or measurement</td><td>The default chart shows tumour cell number (<code>n_tumour</code>) over time for every simulated patient, with a cohort-mean line. Type or choose another species/measurement in the autocompleting text box and click <strong>Plot species</strong> (or press Enter) to redraw the per-patient trajectories for that species.</td></tr>
          <tr><td>Published figure KM plots (built-in reproduced cohorts)</td><td>On the three built-in reproduced cohorts this card provides the published figure panels (for example Figure 4A, Figure 4B, Figure 5C, Figure 5D for Chapuy/DFCI C1) and updates the Kaplan–Meier canvas, log-rank/Cox statistics and stratified survival table. The default panel is Figure 4A/C/E (AAPP vs non-AAPP); use the panel tabs to view the AAPP/AA-or-PP/other breakdown and the combined IPI/cluster/stage/prior-treatment panels.</td></tr>
          <tr><td>Patients table / Search patients</td><td>Lists every patient with paired sample IDs, status/error, survival time/status for all detected clinical survival metrics, mutation counts, mapped-parameter count, clinical fields and output storage status.</td></tr>
          <tr><td>Survival metric</td><td>Selects from survival metrics detected in the uploaded clinical data (for example OS and PFS); each entry shows valid patient and event counts. Days/years columns are converted to months.</td></tr>
          <tr><td>Strata rules / + Add rule / Remove</td><td>Each rule chooses a species via autocompleting text box, then chooses <strong>Stratify by</strong> = <strong>Peak</strong> or <strong>Specific time</strong>. Choosing Specific time reveals a <strong>Time (hours)</strong> box; the species value at that time is linearly interpolated from each patient's stored time course. Split patients above/below the cohort average or median, or enter a custom numeric threshold with ≥/&gt;/≤/&lt;. Combining multiple rules creates strata as combinations of each rule (e.g. cMyc peak high · RelBnp52n at 24 h low).</td></tr>
          <tr><td>Update plot &amp; statistics</td><td>Recomputes strata and draws Kaplan–Meier step curves with censor ticks, per-stratum colours, median survival, RMST, max follow-up, log-rank χ²/df/p and pairwise hazard ratio (stratum 2 vs 1) with 95% CI for two groups. Missing rule metric values exclude the patient from strata (count shown).</td></tr>
          <tr><td>Check of stratification in additional cohorts</td><td>Opens a selector of other completed cohort results. Choose one or more and click <strong>Compare selected cohorts</strong>: the current survival metric and strata rules are applied to each selected cohort and smaller Kaplan–Meier plots with log-rank/HR statistics appear below the main plot. Average/median thresholds are resolved within each cohort (custom thresholds stay fixed). If a selected cohort was run with a different condition or setup (model, curves, treatment, condition-level mutations, founders, duration, division CV, seed, species storage or screening), a warning lists the differences; a survival metric missing from a cohort is reported instead of silently substituting another endpoint.</td></tr>
          <tr><td>Regression analysis / Run predictor regression</td><td>Fits a univariate Cox proportional-hazards model (Breslow ties) for every derived model metric against the selected survival metric, standardized per SD. The ranked table shows HR per SD with 95% CI, z, p, Benjamini–Hochberg q-value, concordance index and n/events; filter by group or text, show top 100 or all.</td></tr>
          <tr><td>Multivariable Cox</td><td>Select predictors in the regression table and click <strong>Fit multivariable Cox with selected predictors</strong> (up to 12). Shows coefficients, HRs per SD with CIs/p-values, model concordance and likelihood-ratio test.</td></tr>
        </tbody></table>`
    },
    {
      id: 'run-detail', title: 'Run detail page — metadata, time series and input curves',
      html: `
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Start new simulation based on these results / Recreate</td><td>Opens the New run builder populated from this result.</td></tr>
          <tr><td>Cell-cycle phase line graphs button</td><td>Scrolls to the cell-cycle marker plot card.</td></tr>
          <tr><td>Metadata table</td><td>Shows title, slug, kind, condition, treatment and start time, divCV, founders, replicates, duration, dimensions, domain, source, screening status and stored species variables.</td></tr>
          <tr><td>Variable (autocomplete input)</td><td>Type a species name (e.g. RelAnp50n) or choose from the datalist. Prefixes <code>mean_</code>/<code>sd_</code>/<code>rep_sd_</code> are stripped from display names; e.g. <code>X (mean ± SD)</code> plots the mean line with a ± SD shaded error band. SD-only columns are never offered or plotted as standalone variables (including <code>rep_sd_n_tumour</code> for replicate runs); typing an SD-only column name shows an explanatory message. Legacy raw names that correspond to a plot variable still resolve.</td></tr>
          <tr><td>Log scale (y)</td><td>Switches the y axis to log10 scale (positive values only).</td></tr>
          <tr><td>Values</td><td><strong>Absolute values</strong> plots raw units; <strong>Fold change from t=0</strong> divides each series and its SD band by its t=0 baseline (says unavailable if baseline is zero).</td></tr>
          <tr><td>Error region</td><td>For multi-replicate results with both replicate and cell SD, chooses whether the shaded band is replicate SD (SD of replicate means) or cell SD (within-run cell spread).</td></tr>
          <tr><td>Treatment start</td><td>Draws a dashed vertical line at the treatment start time when treatment_start_h &gt; 0.</td></tr>
          <tr><td>Show generation</td><td>For cell-number variable, overlays per-generation cell counts using lineage data; choose Off, All generations or one generation. Generation 1 uses the line colour, later generations become lighter.</td></tr>
          <tr><td>Export data (CSV)</td><td>Downloads time and selected variable (plus SD column where present), in absolute or fold-change mode.</td></tr>
          <tr><td>Export plot PNG / TIFF / SVG</td><td>Exports the current chart with title, labels, steady-state lead-in, fold/absolute mode and treatment/vertical lines.</td></tr>
          <tr><td>Time-series chart</td><td>Hover to inspect values; a 1 h pre-stimulus steady-state lead-in is prepended at x = −1 (label hidden), t=0 is the initial condition and arrows/warnings note NaN omissions or zero baselines.</td></tr>
          <tr><td>Input curves — Phase</td><td>Choose Time course, Steady state or Both steady state &amp; time course for the run's configured input curves, clipped to run duration in hours.</td></tr>
          <tr><td>Input curves chart / legend / note</td><td>Displays the applied input curves converted from minutes to hours; note gives source and clipping duration.</td></tr>
        </tbody></table>`
    },
    {
      id: 'cell-cycle', title: 'Run detail page — Cell-cycle analysis, predefined analyses, lineage and snapshots',
      html: `
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Population filter</td><td>Restricts cell-cycle analysis to all founders or one founder lineage.</td></tr>
          <tr><td>Individual cell</td><td>Restricts analysis to one cell (or all cells). Selects the cell by id/generation label.</td></tr>
          <tr><td>Region</td><td>Restricts analysis to cells captured inside a drawn spatial region for the selected timeframe.</td></tr>
          <tr><td>Timeframe (h) / Apply</td><td>Clips/restricts cycles and phases to the start–end window; Apply reloads analyses.</td></tr>
          <tr><td>Export data (CSV) / Export Julia notebook</td><td>Exports per-cell cycle/phase table or a self-contained Julia analysis notebook including cell-cycle data.</td></tr>
          <tr><td>± SD bands</td><td>Toggles shaded mean ± SD on the marker trajectory plot.</td></tr>
          <tr><td>Marker plot legend pills</td><td>Click marker pills to toggle individual marker lines; click group/condition pills to hide/show whole runs. Y-axis auto-rescales to visible lines. CSV/PNG/TIFF/SVG exports follow visible selection.</td></tr>
          <tr><td>Plot type (Phase durations)</td><td>Switches phase duration chart between violin plots and box plots.</td></tr>
          <tr><td>Compare phase / Plot type (comparison)</td><td>Chooses which phase (G1/S/G2/M/total cycle) and violin/box style for region × time-window comparisons.</td></tr>
          <tr><td>Regions to compare / Time windows to compare</td><td>Tick drawn regions (or Whole field) and define windows using Full timecourse, Split 2/3/4, + Add window or editable start/end fields; Compare selected runs the comparison.</td></tr>
          <tr><td>Predefined analyses</td><td>Plots detected from an imported notebook sheet (cell counts, species time courses, custom plots) with export buttons and notebook link.</td></tr>
          <tr><td>Founder lineage</td><td>Filters the lineage tree to one founder or all founders.</td></tr>
          <tr><td>Tree height (px)</td><td>Sets lineage plot height; can also drag bottom-right handle (double-click resets).</td></tr>
          <tr><td>Colour by</td><td>Colours lineage tree by generation or by drawn spatial region.</td></tr>
          <tr><td>Generation colours</td><td>Selects generation colour palette/gradient.</td></tr>
          <tr><td>Reset zoom / wheel / drag / double-click</td><td>Reset removes zoom/pan; wheel zooms around pointer; drag pans; double-click resets view.</td></tr>
          <tr><td>Lineage exports</td><td>Export tree CSV or PNG/TIFF/SVG image.</td></tr>
          <tr><td>Snapshots Play / Previous / Next / scrubber</td><td>Play/pause animation (button toggles label), step frames, or drag the frame slider; frame display shows step/time.</td></tr>
          <tr><td>Plot size (px)</td><td>Sets square snapshot canvas size; corner handle also resizes (keeps aspect ratio; double-click resets).</td></tr>
          <tr><td>Speed / Export speed / Format / Export movie</td><td>Playback speed; movie export frame-rate multiplier and codec format (WebM VP9/VP8, MP4 H.264, MOV H.264); Export movie renders and downloads the movie.</td></tr>
          <tr><td>Colouring</td><td>Cell type, Generation or Concentration Z-score (with Concentration and Z-score scope: per frame, per cell over time, global).</td></tr>
          <tr><td>Cytokine overlay / Cytokine field</td><td>Draws the selected stromal signal heatmap over the snapshot; field selector picks Combined NIK dose or an individual signal. Field legend shows max and zero-slice note.</td></tr>
          <tr><td>Type colour inputs / generation legend / concentration legend</td><td>Change cell-type colours; show generation gradient or z-score diverging scale legend.</td></tr>
          <tr><td>Focal plane z (3D)</td><td>Moves the 3D viewing slice; cells further from the plane fade. Drag the 3D canvas to rotate.</td></tr>
          <tr><td>Select region / Region tool / Radius / Finish polygon / Clear regions</td><td>Draw a Rectangle, Polygon or Point + radius region on the snapshot. Region captures cells in that shape; Finish closes a polygon; Clear removes all regions. Region chips/list show/rename/delete and determine which cells populate region statistics and analyses.</td></tr>
          <tr><td>Region comparison Measurement / Plot type / Export</td><td>Compares a chosen measurement (species concentration, generation, etc.) across drawn regions as violin or box plots; export CSV/PNG/TIFF/SVG; stats table summarises region values.</td></tr>
          <tr><td>Model diagram (run page)</td><td>Click modules, species or reaction arrows to inspect network; clicking species opens its mean ± SD concentration plot with absolute/fold-change selector and error-region selector; clicking arrows opens reaction flux and rate-law expression.</td></tr>
          <tr><td>Downloads</td><td>Download Repro .zip, analysis notebook, and individual stored files.</td></tr>
        </tbody></table>`
    },
    {
      id: 'compare', title: 'Compare runs page',
      html: `
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Load whole set</td><td>Loads predefined sets: spatial run families, bulk condition families, or whole multi-condition jobs.</td></tr>
          <tr><td>Kind / divCV / Screened / Treatment / Search filters</td><td>Filter the run list by metadata; Search matches title, slug, condition, treatment or source.</td></tr>
          <tr><td>Run checkboxes / Select all matching / Deselect all / Plot selected / Clear</td><td>Choose up to 120 runs to overlay; Plot selected creates the chart; Clear empties selection.</td></tr>
          <tr><td>Variable (autocomplete)</td><td>Choose the quantity to compare, using friendly species labels.</td></tr>
          <tr><td>Log scale (y) / Values / Per 100 founders</td><td>Log10 y-axis, absolute vs fold change from t=0, and optional normalization of cell counts/values per 100 founders.</td></tr>
          <tr><td>Error region / Treatment start</td><td>Replicate vs cell SD bands where available; dashed vertical treatment-start lines.</td></tr>
          <tr><td>Cell-cycle phase line graphs button / Copy share link</td><td>Jump to cell-cycle comparison / copy URL containing selected runs, set, variable and plot options.</td></tr>
          <tr><td>Export data / Export plot PNG/TIFF/SVG</td><td>Export current chart/CSV; fold-change, normalization and error bands included.</td></tr>
          <tr><td>Legend entries / Select all / Deselect all / Show generation</td><td>Click a run entry to show/hide its curve; bulk-toggle legend visibility; overlay generations for cell-number variable.</td></tr>
          <tr><td>Cell cycle comparison controls</td><td>Timeframe start/end + Apply, Total cycle plot violin/box, export CSV, stacked phase split, total cycle violin/box by run, marker average-cell overlays with first-run reference, ± SD toggle and legend pill toggles.</td></tr>
          <tr><td>Lineage tree controls</td><td>Choose plotted run, founder lineage, tree height, generation palette, reset zoom, export CSV/PNG/TIFF/SVG; interactions match run-detail lineage tree.</td></tr>
        </tbody></table>`
    },
    {
      id: 'jobs-model', title: 'Jobs page and Model page',
      html: `
        <table class="help-doc-table"><thead><tr><th>Control</th><th>What it does</th></tr></thead><tbody>
          <tr><td>Jobs table / Refresh / Cancel</td><td>Lists queued, running and finished jobs with queue position, status, mode, resources, progress, result links and a <strong>Disk used</strong> column (result directory size when a result exists, otherwise job workspace size). Active jobs have a <strong>Cancel</strong> button and the Job detail page has a <strong>Cancel job</strong> button only in the browser that submitted the job (a secret per-job cancel token is saved there on submission and checked by the server); cancelling terminates active containers/processes and marks the job cancelled without importing a result. Other browsers can view and monitor jobs but do not see the cancel control.</td></tr>
          <tr><td>Progress block / Log / View result</td><td>Shows stage, percentage, ETA, elapsed time, server(s) and resource usage (memory/disk); cohort jobs show completed patient count and active patient IDs/step progress in the detail line. Log tails the Julia run; View result opens the imported result when complete.</td></tr>
          <tr><td>Model diagram — Model select / View diagram / Edit / save as new model…</td><td>Choose the model to view. View loads interactive SBGN overview/module maps. Edit mode allows inspecting/editing reactions, rate laws, parameters and saving an adjusted copy as a new named model.</td></tr>
          <tr><td>Custom models list</td><td>Shows saved custom models and lets you inspect/manage them.</td></tr>
          <tr><td>Search parameters / Parameters table</td><td>Filters the full parameter table (name, value, distribute flag).</td></tr>
          <tr><td>Module files / File viewer</td><td>Click a module file name to view its contents in the code panel.</td></tr>
          <tr><td>Upload module file — File / Filename / Upload</td><td>Choose a local file as text, optionally override its stored filename, and POST its contents to the server's module-file area.</td></tr>
        </tbody></table>`
    }
  ];

  /* ------------------------------------------------------------------ Tutorials */
  const TUTORIALS = [
    {
      id: 'tut-bulk', title: 'Tutorial 1 — A basic bulk simulation and concentration plot', meta: 'Approx. 5 minutes · Bulk · CpG-stimulated population',
      html: `
        <p><strong>Goal:</strong> run a fast bulk simulation, then plot a concentration and its SD band.</p>
        <ol class="help-step-list">
          <li>Open <a href="#/">New run</a>. Keep <strong>Model</strong> as <code>TF7 combined model (default)</code>.</li>
          <li>Under <strong>Run parameters</strong>, set <strong>Job name</strong> to <code>Bulk CpG tutorial</code>, keep <strong>Run type = Bulk</strong>, set <strong>Founders</strong> to <code>100</code> (or <code>20</code> for a faster run) and <strong>Duration</strong> to <code>72</code> hours. Open <strong>Advanced parameters</strong> if needed to keep <strong>Seed</strong> <code>123</code>, <strong>Replicates</strong> <code>1</code>, a suitable <strong>CPU cores</strong> value, and <strong>Screen founders</strong> off (the bulk default).</li>
          <li>Under <strong>Species storage</strong>, leave the default <strong>Store all 282 species</strong> checked.</li>
          <li>Under <strong>Conditions</strong>, name the condition <code>CpG 72h</code>. In the <strong>TLR</strong> curve card, change the <strong>Time course</strong> dropdown to <code>CpG</code>. This gives a TLR input of 1 from 0 to 72 h then 0. Leave the other curve phases at <code>None</code>.</li>
          <li>Leave <strong>Treatment</strong> as none. Click <strong>Submit run</strong> at the bottom.</li>
          <li>You are taken to the <strong>Job</strong> page. Wait for the progress to finish; the log tail shows the solver steps. When finished click <strong>View result</strong>.</li>
          <li>On the run detail page open <strong>Time series</strong>. Click the <strong>Variable</strong> text box, type <code>RelAnp50n</code> and select <code>RelAnp50n (mean ± SD)</code>. The plot shows the population mean with a shaded ± SD band across cells.</li>
          <li>Try the controls: tick <strong>Log scale (y)</strong>; change <strong>Values</strong> to <strong>Fold change from t=0</strong>; note the chart starts at x = −1 with a one-hour pre-stimulus steady-state lead-in and t = 0 is the initial condition. Hover the chart to read values and use <strong>Export data (CSV)</strong> or the PNG/TIFF/SVG plot buttons.</li>
        </ol>
        <div class="help-callout">If you want to see the response from time zero, compare absolute and fold-change modes. Fold change divides each value and its SD band by the value at t = 0.</div>`
    },
    {
      id: 'tut-compare', title: 'Tutorial 2 — Compare two bulk simulations (condition or treatment)', meta: 'Approx. 8 minutes · Bulk · Compare page',
      html: `
        <p><strong>Goal:</strong> create two comparable bulk runs and overlay them so differences in signalling or treatment are visible.</p>
        <h3>Part A — run two bulk simulations</h3>
        <ol class="help-step-list">
          <li>Run the first simulation as in Tutorial 1: name it <code>Bulk CpG control</code>, Run type <strong>Bulk</strong>, duration 72 h, seed 123, TLR <strong>Time course</strong> preset <code>CpG</code>, no treatment. Submit and wait for the result.</li>
          <li>Click <a href="#/">New run</a> again and use the same model, founders, duration, seed and TLR <code>CpG</code> curve for the second simulation.</li>
          <li>Name it <code>Bulk CpG + R-CHOP</code>. Under <strong>Conditions → Treatment</strong>, set <strong>Treatment preset</strong> to <code>rchop</code> and <strong>Start</strong> to <code>24</code> hours. (This applies the R-CHOP parameter targets from 24 h.) For a second condition instead, click <strong>+ Add condition</strong> and configure each condition tab's curves/treatment separately; a multi-condition job creates one result per condition and a <strong>Conditions · …</strong> set that can be plotted together. Patient-specific mutations are handled by Run type <strong>Cohort</strong> (see Tutorial 5).</li>
          <li>Submit the second run and wait for it to finish.</li>
          <li><strong>Shortcut for multiple conditions:</strong> in one job you can instead click <strong>+ Add condition</strong> and configure each condition tab's curves/treatment separately. A multi-condition job creates one result per condition and a <strong>Conditions · …</strong> set that can be plotted together.</li>
        </ol>
        <h3>Part B — overlay and compare</h3>
        <ol class="help-step-list">
          <li>Go to <a href="#/results">Results</a>. Find both runs using <strong>Search</strong> or <strong>Kind = bulk</strong>, tick their checkboxes, and click <strong>Compare selected</strong>. Or go directly to <a href="#/compare">Compare</a>, use <strong>Load whole set</strong> if the runs came from one multi-condition job, or filter and tick the two runs, then click <strong>Plot selected</strong>.</li>
          <li>In the plot controls set <strong>Variable</strong> to <code>RelAnp50n (mean ± SD)</code>, leave <strong>Values = Absolute values</strong> or switch to <code>Fold change from t=0</code> to compare relative responses, and optionally tick <strong>Per 100 founders</strong> and <strong>Treatment start</strong>.</li>
          <li>Use the legend on the right to click a run's name to hide/show its curve; <strong>Select all</strong> / <strong>Deselect all</strong> toggle visibility for all plotted runs. Hover the chart for a readout of values at the nearest time.</li>
          <li>If you used multiple replicates, choose the <strong>Error region</strong> (Replicates vs Cells). Export the comparison with <strong>Export data (CSV)</strong> or PNG/TIFF/SVG. Use <strong>Copy share link</strong> to share the exact set and variable.</li>
          <li>Scroll down for <strong>Cell-cycle comparison</strong> (if the runs contain marker data) and the synchronized <strong>Lineage tree</strong> comparison.</li>
        </ol>`
    },
    {
      id: 'tut-follicle', title: 'Tutorial 3 — 2D virtual follicular lymph node: CpG 144 h then drug 144 h + region comparison', meta: 'Approx. 15 minutes plus run time · Spatial 2D · Region selection',
      html: `
        <p><strong>Goal:</strong> run a 2D follicle spatial simulation with CpG for 144 hours followed by a drug (R-CHOP) for another 144 hours (288 hours total), then select regions on the 2D snapshot and compare concentrations between them.</p>
        <h3>Part A — configure and run</h3>
        <ol class="help-step-list">
          <li>Open <a href="#/">New run</a>. Set <strong>Job name</strong> to <code>Follicle 2D CpG 144h → R-CHOP 144h</code>.</li>
          <li>Under <strong>Run parameters</strong> choose <strong>Run type = Spatial</strong>, <strong>Founders</strong> <code>100</code> (220 is also used for dense follicles; 100 is faster) and <strong>Duration</strong> <code>288</code> hours. Open <strong>Advanced parameters</strong> if needed to keep <strong>Seed</strong> <code>123</code>, <strong>Replicates</strong> <code>1</code>, suitable <strong>CPU cores</strong>, and <strong>Screen founders</strong> on (spatial default).</li>
          <li>Under <strong>Spatial arrangement</strong>, keep <strong>Preset arrangement</strong> and set <strong>Arrangement preset</strong> to <code>follicle_slice2d</code> — this is the 2D virtual follicular lymph node template. Optionally tick <strong>Show cytokine fields</strong> and choose <code>Combined NIK dose</code> or <code>CD40</code> to inspect the preview field before running.</li>
          <li>Under <strong>Conditions</strong>, name the condition <code>CpG 144h then R-CHOP 144h</code>. In the <strong>TLR</strong> card set the <strong>Time course</strong> dropdown to <code>CpG</code>. The preset ends at 72 h, so choose <strong>Custom…</strong> in that dropdown and edit the Time course point table to keep CpG on for 144 hours (minutes = hours × 60): use points
            <code>(0, 1)</code>, <code>(8640, 1)</code>, <code>(8641, 0)</code>, <code>(17280, 0)</code>.
            You can edit the existing rows or use <strong>+ Add point</strong> and <strong>Remove</strong> to match these four rows. Leave TLR Steady state at None and leave BCR/NIK curves at None.</li>
          <li>Expand <strong>Treatment</strong> in the same condition and choose <strong>Treatment preset</strong> <code>rchop</code>. Set <strong>Start (start_h)</strong> to <code>144</code> hours. This applies R-CHOP from 144 h to the end of the 288 h run. (Individual mutations are configured through the cohort workflow instead of per-condition rows.)</li>
          <li>Click <strong>Submit run</strong>, wait on the Job page until finished, then click <strong>View result</strong>.</li>
        </ol>
        <h3>Part B — play the 2D spatial result and select regions</h3>
        <ol class="help-step-list">
          <li>Scroll to <strong>Snapshots</strong>. Use <strong>Play</strong>, <strong>Previous</strong>, <strong>Next</strong> or drag the frame scrubber to move through the 2D follicle movie. The time/step is shown in the frame display. Change <strong>Colouring</strong> to <strong>Cell type</strong>, <strong>Generation</strong> or <strong>Concentration Z-score</strong>; use <strong>Cytokine overlay</strong> to see the NIK/CD40 field if stromal signals exist.</li>
          <li>In the <strong>Snapshots</strong> region toolbar set <strong>Region tool</strong> to <strong>Rectangle</strong> (or choose <strong>Polygon</strong> and press <strong>Finish polygon</strong> after placing vertices, or <strong>Point + radius</strong> and set <strong>Radius (µm)</strong>).</li>
          <li>Click <strong>Select region</strong>, then drag a rectangle over an area of interest on the 2D snapshot (for example, the follicle centre). A region chip is created in the region list. Repeat to add a second region (for example, an outer/follicular mantle or a separate nest). Regions capture the cells inside that shape at the current frame/time.</li>
          <li>Open the <strong>Region comparison</strong> card below Snapshots. In <strong>Measurement</strong>, choose a species such as <code>RelAnp50n</code> (or another stored species/generation measurement) and choose <strong>Plot type</strong> <code>Violin</code> or <code>Box (with points)</code>. The chart compares the distribution of that measurement between your regions; the stats breakdown below lists counts/mean ± SD per region. Use <strong>Export data (CSV)</strong> or PNG/TIFF/SVG to save the comparison.</li>
          <li>For time-window comparisons, open <strong>Cell cycle analysis → Compare phases across regions &amp; time windows</strong>. Tick the drawn regions under <strong>Regions to compare</strong> (plus Whole field if desired), define windows with <strong>Full timecourse</strong>, <strong>Split 2</strong>, <strong>Split 3</strong>, <strong>Split 4</strong>, <strong>+ Add window</strong> or the editable start/end fields, choose <strong>Compare phase</strong> and <strong>Plot type</strong>, then click <strong>Compare selected</strong>.</li>
          <li>Return to <strong>Time series</strong> at the top to plot concentration trajectories (absolute or fold change), and use <strong>Lineage tree</strong> with <strong>Colour by = Regions</strong> to inspect the spatial distribution of lineages.</li>
        </ol>
        <div class="help-callout">A 2D spatial run with 288 h and 100 founders can take several minutes depending on queue and cores. The server runs one job at a time; progress and ETA are shown on the Job page.</div>`
    },
    {
      id: 'tut-feeder', title: 'Tutorial 4 — 3D CD40 feeder layer co-culture', meta: 'Approx. 10 minutes plus run time · Spatial 3D · CD40 contact signalling',
      html: `
        <p><strong>Goal:</strong> run a 3D simulation with the default CD40 feeder layer at the well bottom and suspension tumour cells above it.</p>
        <ol class="help-step-list">
          <li>Open <a href="#/">New run</a>, set <strong>Job name</strong> to <code>3D CD40 feeder co-culture</code>, choose <strong>Mode = Spatial</strong>, set <strong>Founders</strong> to <code>100</code>, <strong>Duration</strong> to <code>72</code> or <code>144</code> hours, <strong>Seed</strong> <code>123</code>, and suitable <strong>CPU cores</strong>. Leave spatial founder screening enabled.</li>
          <li>Under <strong>Spatial arrangement</strong>, the default <strong>Arrangement preset</strong> is already <code>CD40 feeder layer + suspension tumour cells (3D)</code>. It contains 131 <code>CD40 feeder</code> cells forming a flat monolayer on the simulation bottom boundary at <code>z = −300 µm</code> (so there is no space for tumour cells underneath) and 900 candidate tumour positions at about <code>z = −275…−269 µm</code>, directly above and within the 37.5 µm CD40 contact range.</li>
          <li>Inspect the <strong>3D preview</strong>: drag to rotate it; the <strong>z layer</strong> slider defaults to <code>−285 µm</code> for this preset so both layers are visible. Tick <strong>Show cytokine fields</strong> and choose <code>CD40</code> to see the CD40 signal field. If you move the z slice far from the feeder/tumour layers the field reads 0.00 and a note appears explaining why; move the slider back toward −300…−260 µm. The top-down preview and legend show <code>CD40 feeder (131)</code> and <code>tumour (900)</code>.</li>
          <li>Under <strong>Conditions</strong> choose the signalling you want: for example name it <code>CD40 only</code>, leave TLR and BCR none, and keep NIK baseline; or add CpG/BCR using the curve presets. Optionally set a treatment start time. The feeder layer supplies short-range CD40 signal through the model's Tfh/CD40L source mapping.</li>
          <li>Submit the run and wait for completion. On <strong>View result</strong>, note that the run is 3D: the Snapshots canvas supports drag-to-rotate and has a <strong>Focal plane z</strong> slider. Use <strong>Colouring</strong> and <strong>Cytokine overlay</strong> to inspect the feeder/tumour layers and NIK response.</li>
          <li>Scroll to <strong>Time series</strong> to plot concentrations; the chart starts with a 1 h steady-state lead-in at −1 and can be switched between absolute values and fold change from t = 0. Click a species node in the <strong>Model diagram</strong> to inspect its own concentration curve (also with fold-change option) and click reaction arrows to inspect flux.</li>
        </ol>
        <div class="help-callout">CD40 is modelled as a short-range contact signal (λ = 15 µm, cutoff 37.5 µm), not a long-range secreted cytokine. The feeder monolayer sits at the simulation bottom boundary; the tumour cells begin within the contact range above it.</div>`
    },
    {
      id: 'tut-cohort', title: 'Tutorial 5 — Patient cohort simulation: cBioPortal upload, OncoKB and survival stratification', meta: 'Approx. 12 minutes plus cohort run time · Cohort · cBioPortal + KM/Cox',
      html: `
        <p><strong>Goal:</strong> upload a cBioPortal dataset (for example the DFCI DLBCL archive), map mutations to model parameters, simulate every patient as one cohort run, and stratify survival by model-predicted protein abundances.</p>
        <ol class="help-step-list">
          <li>Open <a href="#/">New run</a>, choose <strong>Run type = Cohort</strong> under Run parameters, and name the job (e.g. <code>DFCI DLBCL cohort</code>). Set <strong>Founders</strong> (often 1–20 for a quick cohort scan), <strong>Duration</strong> in hours, <strong>Seed</strong> (default 123; reused for each patient), and CPU cores. Cohort runs use the bulk engine per patient; choose signalling curves and optional treatment under <strong>Conditions</strong> as usual (the first condition applies to all patients).</li>
          <li>In the <strong>Patient cohort simulation</strong> card, upload a cBioPortal <code>.tar.gz</code> (for example <code>dlbcl_dfci_2018.tar.gz</code>) and click <strong>Upload &amp; unpack</strong>. The server parses the archive and shows patient/sample counts, functional mutation rows, unique variants, structural variants and clinical survival metrics (OS, PFS, …). Use the existing-dataset selector to reload a dataset later.</li>
          <li>Review the <strong>muts2params</strong> table (defaults to the Norris et al. table). Use the table filter to find a gene/alteration, edit the <strong>Parameter</strong> cell using its autocomplete input (e.g. <code>k1_bcl2Exp-linking</code>) and <strong>Amount</strong> multiplier, then click <strong>Save mappings</strong>. Rows with amount &gt; 1 act as GOF/activating and &lt; 1 as LOF/reducing; parameter <code>0</code> marks a variant neutral.</li>
          <li>Look at <strong>Unassigned mutations</strong>. They are ordered by dataset frequency (most patients first). Click <strong>Assign</strong> on common variants, type a parameter into the autocomplete field, choose an amount (suggested 1.5 for GOF, 0.5 for LOF based on inferred effect), and save. Repeat for the variants relevant to your model; you do not need to map all passenger mutations.</li>
          <li>Optionally tick <strong>Use OncoKB filtering</strong>, enter your OncoKB API key, choose annotate scope (genes in the table is faster; all coding variants filters the full unassigned list), and click <strong>Annotate &amp; apply filter</strong>. Oncogenic/Likely Oncogenic variants are kept and others excluded; inferred effects use OncoKB where available and the local heuristic otherwise. Use <strong>Remove filter</strong> to restore all variants without losing cached annotations.</li>
          <li>Click <strong>Submit run</strong> and follow the job on the Job page. The progress detail shows <code>patient i/N: patient_id</code> and step progress. When done click <strong>View result</strong>.</li>
          <li>On the cohort result page, inspect the patient table and downloads. In <strong>Survival stratification &amp; Kaplan–Meier</strong> choose a <strong>Survival metric</strong> (e.g. OS or PFS), keep or add rules (e.g. protein <code>Average cMyc</code> split above/below cohort average, or add a second protein rule with a custom threshold), and click <strong>Update plot &amp; statistics</strong>. Inspect the KM curves, log-rank p-value, hazard ratio and median survival table.</li>
          <li>Under <strong>Regression analysis</strong> click <strong>Run predictor regression</strong> to rank all model-derived predictors by univariate Cox HR per SD, p and BH q-value. Tick up to a few top predictors and click <strong>Fit multivariable Cox with selected predictors</strong> to see adjusted HRs and model concordance.</li>
          <li>Back on Results, note the <strong>Disk used</strong> column, and try the password-protected <strong>Admin: delete results</strong> button only if you need to free space.</li>
        </ol>
        <div class="help-callout">OncoKB is optional: datasets and local GOF/LOF inference work without a key. The OncoKB API key is required only when OncoKB annotation/filtering is enabled and is not stored in the dataset. A full 135-patient cohort can still take a long time because each patient is a full Julia simulation; patients are parallelized across available workers, and fewer founders or a shorter duration make pilot runs much faster.</div>`
    }
  ];

  /* ------------------------------------------------------------------ Help page rendering */
  function sectionsHTML() {
    return DOC_SECTIONS.map((sec, i) =>
      '<section class="card help-doc-section" id="help-sec-' + hEsc(sec.id) + '" data-help-section="' + hEsc(sec.id) + '">' +
        '<h2>' + hEsc(sec.title) + '</h2>' + sec.html +
      '</section>'
    ).join('');
  }
  function tutorialsHTML() {
    return TUTORIALS.map(t =>
      '<section class="card help-tutorial" id="' + hEsc(t.id) + '">' +
        '<div class="help-tutorial-head"><div><h2>' + hEsc(t.title) + '</h2><div class="help-tutorial-meta">' + hEsc(t.meta) + '</div></div>' +
        '<div class="btn-row" style="margin:0"><a class="btn small" href="#/">Open New run</a></div></div>' +
        t.html +
      '</section>'
    ).join('');
  }
  function quickStartHTML() {
    return `
      <div class="help-quickstart">
        <h2>Guided quick start <span class="help-badge">interactive</span></h2>
        <p>This tour is for first-time users who want to get straight to a result without reading the full tutorials. It places a spotlight on the next control, explains what to do, and automatically advances when you enter a value or click the highlighted button.</p>
        <p><strong>What the tour will do:</strong></p>
        <ul>
          <li>Open the New run builder and guide you through naming a run, setting founders, duration and CPU cores, and selecting a CpG curve.</li>
          <li>Highlight the <strong>Submit run</strong> button. A small 20-founder / 24-hour bulk run is suggested so it finishes quickly; you submit it yourself.</li>
          <li>Wait with you on the Job page, highlight <strong>View result</strong>, then open the result's Time series card.</li>
          <li>Guide you to choose a concentration variable (e.g. <code>RelAnp50n</code>) and inspect absolute vs fold-change values. You can leave the tour at any time with <strong>Skip tour</strong>.</li>
        </ul>
        <p class="muted">The tour only highlights and explains — it never runs a simulation without your click or changes your inputs behind your back.</p>
        <div class="btn-row"><button type="button" class="btn primary" data-start-tour>Start guided quick start</button><a class="btn" href="#/help?tab=docs">Read documentation</a><a class="btn" href="#/help?tab=tutorials">Browse tutorials</a></div>
      </div>`;
  }
  window.renderHelp = function (app, query) {
    const params = query || new URLSearchParams();
    const requested = String(params.get('tab') || 'docs').toLowerCase();
    const tab = ['docs', 'tutorials', 'quickstart'].indexOf(requested) !== -1 ? requested : 'docs';
    const docsTabs = [
      { id: 'docs', label: 'Documentation', html: '<div class="help-doc-layout"><aside class="help-doc-nav"><h2>On this page</h2>' +
        DOC_SECTIONS.map(sec => '<a href="#help-sec-' + hEsc(sec.id) + '" data-help-jump="' + hEsc(sec.id) + '">' + hEsc(sec.title) + '</a>').join('') +
        '<div class="help-doc-search"><label class="field"><span class="lbl">Filter docs</span><input type="search" id="helpDocSearch" placeholder="Search controls…"></label></div></aside>' +
        '<div class="help-doc-main">' + sectionsHTML() + '</div></div>' },
      { id: 'tutorials', label: 'Tutorials', html: '<div class="help-tutorials">' + tutorialsHTML() + '</div>' },
      { id: 'quickstart', label: 'Guided quick start', html: quickStartHTML() }
    ];
    app.innerHTML =
      '<div class="help-hero"><div><h1>Help centre</h1><p>Documentation for every control in the portal, five step-by-step tutorials and an interactive guided quick start that takes you from New run to viewing results.</p></div>' +
      '<div class="btn-row" style="margin:0"><button type="button" class="btn primary" data-start-tour>Start guided quick start</button></div></div>' +
      '<div class="help-tabs" role="tablist" aria-label="Help sections">' +
        docsTabs.map(t => '<button type="button" class="help-tab-btn' + (t.id === tab ? ' active' : '') + '" role="tab" aria-selected="' + (t.id === tab ? 'true' : 'false') + '" data-help-tab="' + t.id + '">' + t.label + '</button>').join('') +
      '</div>' +
      docsTabs.map(t => '<div class="help-panel" data-help-panel="' + t.id + '"' + (t.id === tab ? '' : ' style="display:none"') + '>' + t.html + '</div>').join('');
    const panels = hqa('[data-help-panel]', app);
    const tabButtons = hqa('[data-help-tab]', app);
    function selectTab(id) {
      const safe = ['docs', 'tutorials', 'quickstart'].indexOf(id) !== -1 ? id : 'docs';
      tabButtons.forEach(b => {
        const on = b.getAttribute('data-help-tab') === safe;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      panels.forEach(p => { p.style.display = p.getAttribute('data-help-panel') === safe ? '' : 'none'; });
      try { history.replaceState(null, '', '#/help?tab=' + safe); } catch (e) { /* ignore */ }
    }
    tabButtons.forEach(b => b.addEventListener('click', () => selectTab(b.getAttribute('data-help-tab'))));
    // Documentation search and side-nav jumps (work inside the SPA without changing route)
    const searchEl = hq('#helpDocSearch', app);
    if (searchEl) {
      searchEl.addEventListener('input', () => {
        const q = String(searchEl.value || '').trim().toLowerCase();
        hqa('.help-doc-section', app).forEach(sec => {
          let any = false;
          hqa('tr', sec).forEach(tr => {
            const show = !q || tr.textContent.toLowerCase().indexOf(q) !== -1;
            tr.style.display = show ? '' : 'none';
            if (show && q) any = true;
          });
          hqa('p, li', sec).forEach(el => {
            if (el.closest('tr')) return;
            const show = !q || el.textContent.toLowerCase().indexOf(q) !== -1;
            el.style.display = show ? '' : 'none';
            if (show && q) any = true;
          });
          const heading = sec.querySelector('h2');
          const titleMatch = !q || (heading && heading.textContent.toLowerCase().indexOf(q) !== -1);
          sec.style.display = (!q || any || titleMatch) ? '' : 'none';
        });
      });
    }
    hqa('[data-help-jump]', app).forEach(a => a.addEventListener('click', e => {
      e.preventDefault();
      const target = hq('#help-sec-' + a.getAttribute('data-help-jump'));
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
  };

  /* ------------------------------------------------------------------ Help navigation menu */
  function closeHelpMenu() {
    const dd = hq('#helpMenuDropdown');
    const btn = hq('#helpMenuToggle');
    if (dd) dd.classList.add('hidden-section');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function initHelpMenu() {
    const btn = hq('#helpMenuToggle');
    const dd = hq('#helpMenuDropdown');
    if (!btn || !dd) return;
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      const open = dd.classList.toggle('hidden-section') === false;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    document.addEventListener('click', e => {
      if (!e.target || !e.target.closest) return;
      if (!e.target.closest('.help-menu-wrap')) closeHelpMenu();
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeHelpMenu(); });
    dd.addEventListener('click', e => {
      if (e.target && e.target.closest && e.target.closest('a')) closeHelpMenu();
    });
  }

  /* ------------------------------------------------------------------ Guided quick-start tour */
  const TOUR_STEPS = [
    {
      title: 'Open the New run builder',
      body: 'Click the highlighted <strong>New run</strong> link in the top navigation. This tour will then highlight each field you need for a small bulk simulation.',
      target: '.main-nav a[data-nav="home"]',
      advanceOn: 'click', allowNext: false
    },
    {
      title: 'Name your simulation',
      body: 'Type a name such as <code>Guided quick start</code> in the Job name box, then press Enter or Tab. The tour advances automatically when the field changes.',
      target: '#jobName',
      advanceOn: ['change', 'blur'],
      validate: el => String(el.value || '').trim().length > 0,
      invalidHint: 'Enter a short job name to continue.'
    },
    {
      title: 'Choose a small founder count',
      body: 'Set <strong>Founders</strong> to <code>20</code>. A small number keeps this guided run fast while still showing population behaviour. Press Enter or Tab when done.',
      target: '#nFounders',
      advanceOn: ['change', 'blur'],
      validate: el => { const n = Number(el.value); return Number.isFinite(n) && n >= 1; },
      invalidHint: 'Enter a positive founder count (e.g. 20).'
    },
    {
      title: 'Set the simulation duration',
      body: 'Set <strong>Duration</strong> to <code>24</code> hours for the quick run. Press Enter or Tab to continue.',
      target: '#durationH',
      advanceOn: ['change', 'blur'],
      validate: el => { const n = Number(el.value); return Number.isFinite(n) && n > 0; },
      invalidHint: 'Enter a duration greater than zero (e.g. 24).'
    },
    {
      title: 'Set CPU cores',
      body: 'Set <strong>CPU cores</strong> to <code>4</code> (or another value allowed by the server). Fewer cores leave resources free for other users. Press Enter or Tab.',
      target: '#cores',
      before: () => { const d = document.querySelector('#advancedParamsPanel'); if (d) d.open = true; },
      advanceOn: ['change', 'blur'],
      validate: el => { const n = Number(el.value); return Number.isFinite(n) && n >= 1 && n <= 16; },
      invalidHint: 'Enter a core count between 1 and 16.'
    },
    {
      title: 'Add CpG stimulation',
      body: 'In the <strong>TLR</strong> curve card change the <strong>Time course</strong> dropdown to <code>CpG</code>. This turns on TLR signalling during the run so the concentration plot has a visible response.',
      target: '.curve-card[data-curve="TLR"] .curve-preset[data-phase="TC"]',
      advanceOn: ['change'],
      validate: el => String(el.value || '') === 'CpG',
      invalidHint: 'Choose CpG from this dropdown to continue (or click Next to skip).'
    },
    {
      title: 'Submit the simulation',
      body: 'Click the highlighted <strong>Submit run</strong> button. The app queues the job, opens its Job page, and refreshes progress automatically. The tour continues as soon as the result is ready.',
      target: '#submitJob',
      advanceOn: 'click', allowNext: false
    },
    {
      title: 'Wait for the job to finish',
      body: '<span class="tour-waiting"></span>The server is running your small bulk simulation. The Job page refreshes automatically every few seconds; the tour will advance when a <strong>View result</strong> button appears. You can watch the progress and log below.',
      target: '#jobProgress',
      advanceWhen: () => {
        const btn = document.querySelector('#jobResultLink a.btn');
        return !!(btn && btn.offsetParent !== null);
      },
      allowNext: false
    },
    {
      title: 'Open the result',
      body: 'Your simulation is complete. Click the highlighted <strong>View result</strong> button to open the detail page and see the plots.',
      target: '#jobResultLink a.btn',
      advanceOn: 'click', allowNext: false
    },
    {
      title: 'Plot a concentration',
      body: 'In the <strong>Time series</strong> card, click the <strong>Variable</strong> text box and type <code>RelAnp50n</code>. Pick <code>RelAnp50n (mean ± SD)</code> from the autocomplete suggestions, then press Enter or Tab. The graph updates immediately.',
      target: '#varSelect',
      advanceOn: ['change', 'blur'],
      validate: el => String(el.value || '').trim().length > 0,
      invalidHint: 'Enter or select a variable (try RelAnp50n).'
    },
    {
      title: 'Try absolute vs fold change',
      body: 'Use the <strong>Values</strong> dropdown to keep <code>Absolute values</code> or choose <code>Fold change from t=0</code>. The graph includes one hour of steady state at t = −1 (label hidden) so you can see the response from time zero.',
      target: '#runValueMode',
      advanceOn: ['change'],
      allowNext: true
    },
    {
      title: 'You are viewing results',
      body: 'You have run a simulation and reached its results. Explore the <strong>Time series</strong> chart by hovering, toggling absolute/fold values, exporting CSV/PNG/TIFF/SVG, and scrolling to the cell-cycle, lineage and snapshot cards. Use the <strong>Help</strong> menu for the full documentation and themed tutorials.',
      target: '#seriesChart',
      allowNext: true,
      nextLabel: 'Finish'
    }
  ];

  let tour = null;

  function ensureTourDom() {
    let spotlight = hq('#tourSpotlight');
    let pop = hq('#tourPopover');
    if (!spotlight) {
      spotlight = document.createElement('div');
      spotlight.id = 'tourSpotlight';
      spotlight.className = 'tour-spotlight';
      spotlight.style.display = 'none';
      document.body.appendChild(spotlight);
    }
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'tourPopover';
      pop.className = 'tour-popover';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-live', 'polite');
      pop.style.display = 'none';
      document.body.appendChild(pop);
    }
    return { spotlight, pop };
  }

  function endTour(silent) {
    if (tour) {
      if (tour.timer) clearInterval(tour.timer);
      if (tour.advanceWhenTimer) clearInterval(tour.advanceWhenTimer);
      if (tour.frame) cancelAnimationFrame(tour.frame);
      if (tour.onKey) document.removeEventListener('keydown', tour.onKey, true);
      if (tour.stepTarget) {
        if (tour.stepTargetClick) { try { tour.stepTarget.removeEventListener('click', tour.stepTargetClick); } catch (e) {} }
        if (tour.stepTargetChange) tour.stepTargetChange.forEach(([ev, fn]) => { try { tour.stepTarget.removeEventListener(ev, fn); } catch (e) {} });
        if (tour.stepTargetKey) { try { tour.stepTarget.removeEventListener('keydown', tour.stepTargetKey); } catch (e) {} }
      }
      if (tour.cleanup) { try { tour.cleanup(); } catch (e) { /* ignore */ } }
      if (tour.pop && tour.onPopClick) tour.pop.removeEventListener('click', tour.onPopClick);
    }
    const spot = hq('#tourSpotlight'), pop = hq('#tourPopover');
    if (spot) spot.style.display = 'none';
    if (pop) pop.style.display = 'none';
    tour = null;
    if (!silent) {
      // A short completion toast uses the tour popover briefly, then disappears.
    }
  }

  function tourTarget(step) {
    if (!step) return null;
    if (typeof step.target === 'function') {
      try { return step.target(); } catch (e) { return null; }
    }
    if (!step.target) return null;
    const el = document.querySelector(step.target);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return (r.width > 0 && r.height > 0) ? el : null;
  }

  function placeTour() {
    if (!tour) return;
    const step = tour.steps[tour.stepIndex];
    const target = tourTarget(step);
    const spot = hq('#tourSpotlight'), pop = hq('#tourPopover');
    if (!spot || !pop) return;
    const vw0 = window.innerWidth || document.documentElement.clientWidth;
    const vh0 = window.innerHeight || document.documentElement.clientHeight;
    if (!target) {
      spot.style.display = 'none';
      pop.style.visibility = 'visible';
      const pw0 = pop.offsetWidth || 360, ph0 = pop.offsetHeight || 170;
      pop.style.left = Math.max(12, (vw0 - pw0) / 2) + 'px';
      pop.style.top = Math.max(12, vh0 - ph0 - 24) + 'px';
      return;
    }
    pop.style.visibility = 'visible';
    const r = target.getBoundingClientRect();
    const pad = 4;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const x = Math.max(2, Math.min(vw - 4, r.left - pad));
    const y = Math.max(2, Math.min(vh - 4, r.top - pad));
    const w = Math.max(8, Math.min(vw - x - 2, r.width + pad * 2));
    const h = Math.max(8, Math.min(vh - y - 2, r.height + pad * 2));
    spot.style.display = 'block';
    spot.style.left = Math.round(x) + 'px';
    spot.style.top = Math.round(y) + 'px';
    spot.style.width = Math.round(w) + 'px';
    spot.style.height = Math.round(h) + 'px';
    pop.style.display = 'block';
    const pw = pop.offsetWidth || 360;
    const ph = pop.offsetHeight || 170;
    let left = r.left + r.width / 2 - pw / 2;
    left = Math.max(12, Math.min(vw - pw - 12, left));
    let top = r.bottom + 14;
    if (top + ph > vh - 12) {
      const above = r.top - ph - 14;
      if (above >= 8) top = above; else top = Math.max(12, vh - ph - 12);
    }
    if (top < 8) top = 8;
    pop.style.left = Math.max(12, Math.min(vw - pw - 12, left)) + 'px';
    pop.style.top = Math.max(8, Math.min(vh - ph - 8, top)) + 'px';
  }

  function renderTour() {
    if (!tour) return;
    tour.token = (tour.token || 0) + 1;
    const i = tour.stepIndex;
    const step = tour.steps[i];
    if (typeof step.before === 'function') { try { step.before(); } catch (e) { /* ignore */ } }
    const pop = hq('#tourPopover');
    if (!pop) return;
    if (step.route && !location.hash.startsWith(step.route)) {
      try { location.hash = step.route; } catch (e) { /* ignore */ }
    }
    const isLast = i === tour.steps.length - 1;
    const nextLabel = step.nextLabel || (isLast ? 'Finish' : 'Next');
    pop.innerHTML =
      '<div class="tour-head"><span class="tour-step">Quick start · ' + (i + 1) + ' / ' + tour.steps.length + '</span>' +
      '<button type="button" class="tour-close" data-tour-skip aria-label="Skip tour">×</button></div>' +
      '<div class="tour-title">' + step.title + '</div>' +
      '<div class="tour-body">' + step.body + '</div>' +
      '<div class="tour-hint" id="tourHint"></div>' +
      '<div class="tour-actions"><button type="button" class="tour-skip" data-tour-skip>Skip tour</button>' +
      '<div class="tour-buttons">' +
      (step.allowNext === false ? '' : '<button type="button" class="small tour-next" data-tour-next>' + hEsc(nextLabel) + '</button>') +
      '</div></div>';
    pop.style.display = 'block';
    pop.onclick = null;
    if (tour.stepTarget) { try { tour.stepTarget.removeEventListener('click', tour.stepTargetClick); } catch (e) {} }
    if (tour.stepTarget && tour.stepTargetChange) {
      tour.stepTargetChange.forEach(([ev, fn]) => { try { tour.stepTarget.removeEventListener(ev, fn); } catch (e) {} });
    }
    if (tour.stepTarget && tour.stepTargetKey) { try { tour.stepTarget.removeEventListener('keydown', tour.stepTargetKey); } catch (e) {} }
    tour.stepTarget = null; tour.stepTargetClick = null; tour.stepTargetChange = null; tour.stepTargetKey = null;
    if (tour.advanceWhenTimer) { clearInterval(tour.advanceWhenTimer); tour.advanceWhenTimer = null; }

    const token = tour.token;
    const hint = () => hq('#tourHint');

    pop.onclick = (e) => {
      const skip = e.target && e.target.closest && e.target.closest('[data-tour-skip]');
      if (skip) { endTour(); return; }
      const next = e.target && e.target.closest && e.target.closest('[data-tour-next]');
      if (next && token === tour.token) {
        if (isLast) endTour();
        else { tour.stepIndex++; renderTour(); }
      }
    };
    if (isLast) {
      // target is still highlighted; the Finish button ends the tour.
    }

    let currentTarget = null;
    function bindTarget() {
      if (!tour || token !== tour.token) return;
      const t = tourTarget(step);
      if (!t) { currentTarget = null; placeTour(); return; }
      if (t !== currentTarget) {
        currentTarget = t;
        try { t.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch (e) { /* ignore */ }
        if (step.advanceOn === 'click') {
          const fn = (ev) => {
            if (!tour || token !== tour.token) return;
            // Let the app's own click/submit handler run; advance after this event completes.
            setTimeout(() => { if (tour && token === tour.token) { if (isLast) endTour(); else { tour.stepIndex++; renderTour(); } } }, 40);
          };
          t.addEventListener('click', fn);
          tour.stepTarget = t; tour.stepTargetClick = fn;
        } else if (Array.isArray(step.advanceOn)) {
          const handlers = [];
          const tryAdvance = () => {
            if (!tour || token !== tour.token) return;
            if (step.validate && !step.validate(t)) {
              const h = hint();
              if (h && step.invalidHint) { h.textContent = step.invalidHint; h.classList.add('error'); }
              return;
            }
            if (step.advanceOn.indexOf('blur') !== -1) return; // avoid double advance from change then blur
            if (isLast) endTour(); else { tour.stepIndex++; renderTour(); }
          };
          step.advanceOn.forEach(ev => {
            if (ev === 'change') {
              const fn = () => tryAdvance();
              t.addEventListener('change', fn); handlers.push(['change', fn]);
            } else if (ev === 'blur') {
              const fn = () => {
                if (!tour || token !== tour.token) return;
                if (step.validate && !step.validate(t)) return;
                setTimeout(() => {
                  if (!tour || token !== tour.token) return;
                  if (isLast) endTour(); else { tour.stepIndex++; renderTour(); }
                }, 30);
              };
              t.addEventListener('blur', fn); handlers.push(['blur', fn]);
            }
          });
          const keyFn = (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); try { t.blur(); } catch (e) {} }
          };
          t.addEventListener('keydown', keyFn);
          tour.stepTarget = t; tour.stepTargetChange = handlers; tour.stepTargetKey = keyFn;
        } else if (step.advanceOn === 'change') {
          const fn = () => {
            if (!tour || token !== tour.token) return;
            if (step.validate && !step.validate(t)) {
              const h = hint();
              if (h && step.invalidHint) { h.textContent = step.invalidHint; h.classList.add('error'); }
              return;
            }
            if (isLast) endTour(); else { tour.stepIndex++; renderTour(); }
          };
          t.addEventListener('change', fn);
          tour.stepTarget = t; tour.stepTargetChange = [['change', fn]];
        }
      }
      placeTour();
    }
    bindTarget();
    if (step.advanceWhen) {
      const check = () => {
        if (!tour || token !== tour.token) return;
        let ok = false;
        try { ok = !!step.advanceWhen(); } catch (e) { ok = false; }
        if (ok) {
          if (tour.advanceWhenTimer) clearInterval(tour.advanceWhenTimer);
          tour.advanceWhenTimer = null;
          if (isLast) endTour(); else { tour.stepIndex++; renderTour(); }
        }
      };
      check();
      if (tour && token === tour.token) tour.advanceWhenTimer = setInterval(check, 700);
    }
    if (tour.timer) clearInterval(tour.timer);
    tour.timer = setInterval(() => {
      if (!tour || token !== tour.token) return;
      bindTarget();
    }, 350);
  }

  window.startGuidedTour = function () {
    endTour(true);
    closeHelpMenu();
    const spotState = ensureTourDom();
    tour = { steps: TOUR_STEPS, stepIndex: 0, token: 1, timer: null, pop: spotState.pop, stepTarget: null, stepTargetClick: null, stepTargetChange: null, stepTargetKey: null, advanceWhenTimer: null };
    tour.onKey = (e) => { if (e.key === 'Escape') endTour(); };
    document.addEventListener('keydown', tour.onKey, true);
    renderTour();
  };
  window.isGuidedTourActive = () => !!tour;

  function initHelpEvents() {
    initHelpMenu();
    document.addEventListener('click', e => {
      if (!e.target || !e.target.closest) return;
      const start = e.target.closest('[data-start-tour]');
      if (start) {
        e.preventDefault();
        window.startGuidedTour();
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initHelpEvents);
  else initHelpEvents();
})();
