# UX Plan — Multiscale Modelling Tool

> **Historical implementation plan.** This document records an earlier design/roadmap and is not current feature documentation; see `README.md` and the in-app Help centre for current behaviour.

Companion stylesheet: `app/static/overnight.css` (additive, loaded **after** `style.css`; no external dependencies). This plan covers the four upcoming feature groups without changing existing functionality or URLs.

---

## 1. Principles & constraints

- **Additive and migration-safe.** Existing hash routes, DOM ids (`seriesChart`, `lineageChart`, `snapChart`, `snapCanvas`, `regionChart`, `paramTableWrap`, builder form ids, etc.) and `data-nav` keys (`home`, `results`, `compare`, `model`, `jobs`) stay intact. New sections are added as sibling `<section>`s or tabs and hydrated independently.
- **Progressive disclosure.** Primary content is visible; advanced options, metadata, legends, raw tables and editors live in collapsibles or the inspector/drawer and open on demand.
- **Click-to-inspect.** Model diagrams, heatmap cells and analysis cards reveal detail in a persistent right-hand inspector (desktop) or below the visual (mobile) — never in a blocking alert.
- **Isolated failures.** Each new async section loads via `Promise.allSettled`/own `try/catch`; a failing cell-cycle or analyses endpoint degrades to an inline `.ui-empty`/`.status-box` and never blocks existing run-detail cards.
- **Plain language + help.** Jargon (`divCV`, `PI`, `G1/S/G2/M`, kinetic law, callbacks) gets a `.ui-help`/`data-tip` hint; labels are always visible, not tooltip-only.
- **Vanilla JS, no build step.** Template strings + `addEventListener` delegation, matching the style of `app.js`.

---

## 2. Design system

### 2.1 Colour

Reuse existing `:root` tokens from `style.css` (`--primary #24507a`, `--primary-dark #183a5c`, `--primary-light #e8eff6`, `--accent #1b7a6e`, `--danger`, `--success`, `--warning`, surfaces/borders). No new brand palette.

New semantic tokens in `overnight.css`:

| Token | Value | Use |
|---|---|---|
| `--phase-m` | `#111827` (black) | M phase |
| `--phase-g1` | `#d64545` (red) | G1 phase |
| `--phase-s` | `#2f9e5f` (green) | S phase |
| `--phase-g2` | `#a7d98b` (light green) | G2 phase |
| `--phase-g0` / `--phase-unassigned` | `#94a3b8` | G0 / unassigned |
| `--ui-pop-bg` / `--ui-pop-fg` | `#17202a` / `#f8fafc` | Tooltips |
| `--ui-mono` | system mono stack | Values, kinetic laws, ids |
| `--ui-drawer-w` | `min(460px, 94vw)` | Drawer |
| `--ui-inspector-w` | `340px` | Sticky inspector |

Phase colours are used identically everywhere (legend swatches `.cc-swatch.phase-*`, stacked bar `.cc-stacked-seg.phase-*`, heatmap pixels, phase chips, export PNG/TIFF/SVG/notebook). Because G2 light green is low-contrast on white, always pair it with a label/legend; heatmap cells for M use a subtle cell border/dark background separation. Never encode phase by colour alone in text/table contexts — include the phase letter.

SBGN fills: macromolecule `#fff`/`#334155`, simple chemical `#eef6ff`/`#2f5f8a`, complex `#f5f3ff`/`#5b4b9a`, phenotype `#fff7e6`/`#8a5a00`, fate species `#e7f4f1`/`--accent`, entry/input curve `#fff6dd` dashed `#b07a00`, module node `--primary-light`/`--primary`, hidden internals transparent dashed `#94a3b8`, process square `#fff`/`#334155`.

### 2.2 Typography & spacing

- Inherit system font stack and base sizes: h1 `1.55rem/650`, h2 `1.12rem/650`, h3 `0.98rem/650`, body `15px/1.5`, small `12.5px`, mono `12.5px` (`--ui-mono`), tabular numerals for numeric tables/values.
- Eyebrow/kicker: 11px uppercase, letter-spacing `.06em`, weight 700 (`.ui-eyebrow`, `.analysis-kicker`).
- Spacing: 4/6/8/10/12/14/16/18/20px; cards `18px 20px` (existing `.card`), sub-panels 12–14px; grid gap 16px.
- Radius: `8px` cards, `5px` inputs/buttons/inner panels, `999px` pills/badges.
- Canvas defaults (CSS): `.cc-canvas` 300px (`.tall` 380, `.compact` 160), `.analysis-chart` 240px.
- Breakpoints: `1240px` content max (existing), `960px` collapse split/inspector to single column, `720px` mobile (stack grids, full-width drawer, sticky section-nav compresses), `440px` compact badges.

### 2.3 Z-index ladder

header `50` < section jump nav `35` < sticky inspector `2` (within card) < autocomplete list `75` < CSS tooltip `90` < drawer backdrop/drawer `99/100` < modal `109/110` < JS floating tooltip `.ui-tip-pop` `200`.

---

## 3. Navigation architecture

Primary header stays exactly five links; no new top-level item is required:

| Nav key | Label | Routes |
|---|---|---|
| `home` | New run | `#/`, `#/home` |
| `results` | Results | `#/results`, `#/run/<slug>` |
| `compare` | Compare | `#/compare` |
| `model` | Model | `#/model` (+ `?tab=diagram|parameters|files|custom`, `?model=<id>`), `#/model/new` / edit mode with `?edit=1` |
| `jobs` | Jobs | `#/jobs`, `#/job/<id>` |

New contextual navigation (inside pages, not header):

1. **Model page sub-tabs** (`.ui-tabs`, URL-synced `?tab=`): `Diagram` (default; SBGN overview/detail + inspector + Build/Edit actions) · `Parameters` · `Module files` · `Custom models`. Existing custom-model list, parameter table, upload, file viewer and callback editor markup moves unchanged into the relevant tab panel; all existing ids remain unique and old handlers still bind. `#/model?tab=parameters` etc. deep-link directly.
2. **Model editor** (`#/model/new` from "New model" / "Add reaction" flows, or edit mode on the Diagram tab via `?edit=1`): breadcrumb `Model / <Model name> (editing)`, sticky action bar `Discard changes` + `Save as new model`, diagram + inspector same as viewer. Saving always creates a **new named custom model**; predefined models are never mutated in place. Route `#/model/new` sets `data-nav="model"` active (extend router: `parts[0]==='model'` with optional `parts[1]==='new'`).
3. **Run detail section jump nav** (`.ui-section-nav`, sticky under header): `Time series`, `Cell cycle` (only when data present), `Analyses`, `Lineage`, `Snapshots`, `Regions` (when present), `Model`, `Downloads`. Smooth-scroll anchors (`#sec-...`, not hash-route changes — use `data-scroll` + `preventDefault` or element ids that don't collide with router parts). Active link updated with `IntersectionObserver`. Back link `← All results` remains at top.
4. **Builder wizard** (same `#/` route): optional `.ui-steps` progress strip grouping existing fields into `1 Model & mode → 2 Inputs & curves → 3 Perturbations → 4 Spatial setup (spatial only) → 5 Review & run`; implemented as scroll-to anchors/collapsible sections, not a blocking multi-page form, so no field is ever hidden from validation. Rarely used options move into `<details class="ui-details">` ("Advanced …"). The notebook import panel stays at the top and remains fully functional.

Breadcrumbs (`← All results`, `Model / …`) and page subtitles remain the wayfinding pattern.

---

## 4. Page & section layouts

### 4.1 Run detail (`#/run/<slug>`)

Order of sections (existing cards keep their ids and behavior):

1. **Page head**: title, slug, kind badge, primary `Start new simulation based on these results`, secondary actions (repro `.zip`, copy link). Existing `#recreateRunBtn` preserved.
2. **Section jump nav**.
3. **Metadata** — compact summary strip by default (Title, Kind, Condition, Treatment, Founders, divCV, Duration); full `#metaTable` inside `<details class="ui-details">` (closed by default, open when metadata is the only content or via "Show full metadata"). Existing `metaTableHTML` output unchanged.
4. **Time series** (existing card): unchanged controls; add tooltips on generation overlay/export format; export buttons stay together on the right.
5. **Cell cycle** (`<section class="card" id="cellCycleSection">`, rendered only for spatial/agent runs with cycle data; hidden otherwise). Layout below.
6. **Predefined analyses** (`<section class="card" id="detectedAnalysesSection">`; hidden if manifest empty).
7. **Lineage tree** (existing `#lineageCard`).
8. **Snapshots** (existing `#snapCard`) and **Region comparison** (existing `#regionCard`): keep all controls; group playback + export controls with clearer visual hierarchy; snapshots remain interactive.
9. **Model diagram** (`<section class="card" id="runModelSection">`): model selector/breadcrumb, read-only `.sbgn-shell` + inspector showing species mean±SD time course. Collapsible via `<details>` when the run has many modules, open by default for spatial runs.
10. **Downloads** (existing) — repro package callout styled as `.ui-callout.tip` inside `#downloadsWrap` (or leave existing inline markup and add class later).

Async sections hydrate after `meta` loads; each checks `token === routerToken` before touching DOM.

### 4.2 Cell cycle section

```
section.card#cellCycleSection
  .analysis-section-head
    h2 "Cell cycle analysis" + subtitle (.cc-panel-sub)
    tools: scope segmented (Population | Single cells), .ui-help "Data source / cycle inference"
  .cc-legend (G1 red, S green, G2 light green, M black, unassigned grey)
  #ccStatus .status-box
  .cc-grid
    .cc-panel (span-all or 1/2)  Phase timing distributions
       head: title + segmented Box | Violin | Box + violin ; cell selector for single-cell scope
       .cc-selected-summary
       canvas.cc-canvas#ccDistChart
       .cc-plot-legend
       actions: CSV | PNG TIFF SVG | Julia notebook
    .cc-panel  Total cycle (stacked bar)
       .cc-stacked-bar (segments .cc-stacked-seg.phase-*)
       .cc-stacked-legend (phase, mean hours, % of cycle) + mean total cycle length
       actions: CSV | Julia notebook
    .cc-panel  Virtual PI histogram
       head tools: time/frame selector (select or slider + .frame-display), phase legend
       canvas.cc-canvas#ccPiChart (short)
       actions: CSV | PNG TIFF SVG | Julia notebook
    .cc-panel.span-all  Phase time-course heatmap
       head tools: sort (cell / entry time / generation), cell filter input, max rows info
       .cc-heatmap-wrap > canvas.cc-heatmap + .cc-heatmap-tooltip
       .cc-heatmap-legend + .cc-heatmap-axis-note
       actions: CSV | PNG TIFF SVG | Julia notebook
  footer note: inferred phases / units / cell counts.
```

- Data model (suggested API `GET /api/results/<slug>/cellcycle`): `{ time_unit: "h"|"min", times: [...], cells: [{ id, generation, founder, phases: [...], intervals: [{ phase, start_idx, end_idx, duration }] }], phase_durations: {...}, pi: { by_time_idx: [...] } | computed client-side from cell phases }`. Normalise in one adapter (`normalizeCellCycle(data)`) so the UI does not depend on minor backend differences.
- Single-cell scope: rows are cycles/intervals of the selected cell; population scope: all cells' phase durations and totals.
- Heatmap: rows = cells (virtualised or capped at e.g. 250 rows with "Show more" so canvas stays responsive), x = time bins, pixel colours per phase; click/hover maps `(col,row)` → cell/time, shows `.cc-heatmap-tooltip` with `M`/`G1`/`S`/`G2`, duration and time; click selects cell and refreshes distribution + stacked bar to that cell while the PI histogram follows the selected time.
- Section-level export: "Export all (Julia notebook)" plus per-panel CSV and plot exports (PNG/TIFF/SVG via existing `composeExportCanvas`/`chartToSVG`-style helpers or dedicated pure SVG/canvas builders for violin/heatmap).

### 4.3 Predefined / spreadsheet-detected analyses section

```
section.card#detectedAnalysesSection
  .analysis-section-head: h2 "Detected analyses" + subtitle + source-count chips + "Export all as Julia notebook"
  #analysesStatus .status-box
  .analysis-grid#analysesGrid
    article.analysis-card[data-analysis-id]
      .analysis-card-head
        .analysis-card-titles: .analysis-kicker "Predefined · time course" / h3.analysis-title / p.analysis-desc
        .analysis-badges: .analysis-detected-tag "Detected from spreadsheet", kind badge
      .analysis-meta (species, rows, units)
      .analysis-body: canvas.analysis-chart | .analysis-table-wrap table.data | .ui-empty
      .analysis-actions: Export CSV · PNG · TIFF · SVG · Julia notebook · status span
  .analysis-more-row (optional Show all / collapse)
```

- Manifest API suggestion: `GET /api/results/<slug>/analyses` → `{ analyses: [{ id, title, description, kind, provenance: "predefined"|"spreadsheet", source_sheets: [...], data_endpoint?, export_endpoint, notebook_endpoint }] }`. If data is not inline, each card fetches its `data_endpoint` independently.
- Renderer registry `analysisRenderers[kind]`:
  - `cell_counts_timecourse` → multi-series line chart (total + per-type if present) using existing `drawChart`; CSV export of time × counts.
  - `species_mean_sd` / `selected_species` → line with mean and ±SD band (`bandFromSdPoints`/chart band support); variable toggle via `.ui-segmented` or select if multiple species; mean±SD CSV columns.
  - `lineage` / `lineage_summary` → compact summary table/chart plus "Open lineage tree" button scrolling to `#lineageCard`.
  - Unknown kind → table (first 200 rows) + raw JSON/CSV download; never crash.
- Card states: `.analysis-skeleton` while loading, `.analysis-card.is-error` + retry button, `.ui-empty` "No rows/timepoints in sheet", canvas rendered lazily via `IntersectionObserver` (fallback immediate) and redrawn on resize.
- All notebook exports show an inline status/link (reuse `.export-status`/`.export-link-wrap` pattern) and keep the download link visible after completion.

### 4.4 Model page & SBGN diagrams

**Overview level** (`#/model?tab=diagram`, default):
- Model selector toolbar (reuse existing `renderCustomModelsList` source `/api/models`): select model, `New model`, `Edit`/`Duplicate & edit`; badges for module count / callbacks.
- `.sbgn-shell`:
  - `.sbgn-toolbar`: `.sbgn-breadcrumb` (`Overview`), `.sbgn-zoom` (− `100%` + `Fit`), `Fullscreen` button, `.sbgn-view-toggle` (`Show input curves`, `Show fates`, optional).
  - `.sbgn-canvas > .sbgn-stage > svg.sbgn-svg`: left→right layered graph: entry nodes (input curves, `data-kind="entry"`) → module nodes (`.sbgn-node.sbgn-module`, title, species/reaction count, `+N hidden` badge/hidden-internals hint) → fate/phenotype nodes (`data-kind="fate"`). Module-to-module arrows are `.sbgn-edge-group` with visible `.sbgn-edge`, `.sbgn-edge-arrow`, `.sbgn-edge-label` (signal name) and wide `.sbgn-edge-hit`.
  - `.sbgn-foot`: `.sbgn-legend` (Module, Input curve, Fate species, Reaction, Catalysis/Modifier, Hidden internals) + hint "Click a module to open its reactions. Click any species or reaction to inspect it."
- Clicking a module node switches the same shell to **module detail level** with breadcrumb `Overview / <Module>`, rendering compartments, species nodes, process nodes and arcs (see below). Breadcrumb Overview returns; `Esc` in the canvas also returns to overview when nothing is selected.

**Module detail level**:
- `.sbgn-compartment` dashed rounded backgrounds with `.sbgn-compartment-label`.
- Species: `<g class="sbgn-node" data-kind="macromolecule|simpleChemical|complex|phenotype|fate" tabindex="0" role="button">` with `.sbgn-shape` + `.sbgn-node-label` (+ `.sbgn-node-sublabel`).
- Reactions: `<g class="sbgn-process" data-reaction-id tabindex="0" role="button">` square `.sbgn-process-shape` with optional `.sbgn-process-label`; association lines `.sbgn-association-line` run substrate → process → product; modifiers/catalysts use `.sbgn-edge.sbgn-edge--catalysis` to the process; input/fate arcs use their modifier classes.
- Every clickable arc is a `.sbgn-edge-group` containing `.sbgn-edge-hit` (16px transparent stroke) + `.sbgn-edge` + `.sbgn-edge-arrow` (drawn polygon, not shared SVG markers so multiple diagrams on a page never collide on defs ids).
- Selection: `.selected` on node/process/edge-group; optionally `.dimmed` others unrelated when a node is selected. Focus visible via `:focus-visible` styles; Enter/Space selects.
- Inspector (`.ui-split > .ui-main + aside.ui-inspector`) on the right of the diagram:
  - Empty: "Select a module, reaction, species or arrow to see details." + quick legend/help.
  - Module: counts, description, "Open module" button.
  - Reaction: `.sbgn-reaction-card` with equation pills (`substrates → products`, modifiers dashed), kinetic law (`.sbgn-kinetic-law` in read mode; `.ui-ac` text input in edit mode with rate-law autocomplete), parameters `.sbgn-param-row` (name autocomplete + value), regulators, editable inline only when edit mode is on; validation message and "Revert reaction".
  - Species: name, compartment, initial value/type, participating reactions (clickable), and on run detail its mean±SD time-course mini chart.

**Edit mode** (`#/model/new` or `?edit=1`):
- Inputs are text inputs with `.ui-ac` autocomplete (no `<select>` for choosing reaction/species/parameter names). Suggestion groups: Species, Parameters, Rate laws/Functions, Existing reactions; item shows name + context (module, value/kind) + kind tag; highlight matched substring; keyboard navigation.
- Toolbar actions: `+ Add reaction` (opens `.ui-drawer` with reaction name, substrate/product/modifier chip inputs with autocomplete, kinetic law, parameters; validation; Add to model), `Callbacks` (drawer reusing `.callbacks-editor`/`callback-textarea` ids/styles for view/edit), `Undo reaction` / `Discard all`.
- Dirty state tracked per reaction/species/parameter in `modelEditState`; `.ui-sticky-actions` bar shows count "N unsaved edits", `Discard changes`, primary `Save as new model` → `.ui-modal` with name input (prefilled `<model> (edited)`), validation, POST new model, success status + switch to saved model. Leaving with unsaved edits prompts via the modal (hashchange guard).

**Run detail diagram**: same renderer, read-only (inspector has no edit controls, add-reaction hidden). Species click fetches/uses the run series with SD and draws `canvas.cc-canvas.compact` in inspector with variable name and "Open in time series" button that sets `#varSelect` and scrolls to the time-series card. If the run's model graph is unavailable, show `.ui-empty` with link to `#/model`.

**Diagram data contract** (suggest `GET /api/models/<id>/graph`):
`{ id, name, compartments: [{id,name}], inputs: [{id,name,signal}], modules: [{id,name,description,hidden_species_count}], species: [{id,name,compartment,module,kind,initial,units}], reactions: [{id,name,module,substrates:[],products:[],modifiers:[{id,role}],kinetic_law,rate_law_ref,parameters:[{name,value}],callbacks:[]}], edges: [{id,from,to,kind,label,module}] }` (overview module edges derivable from cross-module species/edges; UI adapter `normalizeGraph` tolerates missing arrays).

---

## 5. Component patterns & JS helpers

Add a small `UI` namespace near the top of `app.js` in the integration phase (all helpers accessible to renderers):

| Helper | Purpose / contract |
|---|---|
| `UI.tip.show(html, anchorRect)` / `UI.initFloatingTips(root)` | `.ui-tip-pop` appended to `<body>`; used where CSS `::after` is clipped or unsupported: SVG nodes/edges (pseudo-elements don't apply to SVG), `.table-wrap` cells, heatmap hover, disabled buttons. CSS `[data-tip]` remains for ordinary HTML buttons/labels. |
| `UI.initDetailsPersistence(root)` (optional) | Remember open/closed state for `details.ui-details[data-persist-key]` in `localStorage` (guarded try/catch); default closed for advanced/metadata. |
| `UI.wireTabs(container, {onChange, lazy})` | ARIA `tablist`/`tab`/`tabpanel`; roving tabindex; Arrow/Home/End; sets `aria-selected`, toggles `hidden`; writes `?tab=` via `history.replaceState` when requested. Calls `onChange(tabId)` so hidden canvases can be initialised/resized on first show. |
| `UI.openDrawer(opts)` / `UI.closeDrawer()` / `UI.openModal(opts)` | Single shared overlay root attached to `<body>`, classes `.open` + backdrop; `role="dialog" aria-modal="true"`, labelled by title id; focus trap (Tab cycling), Esc close, backdrop click close, focus restored to opener; marked `data-ui-overlay` and closed in `router()` on navigation. |
| `UI.createAutocomplete(inputEl, { items | fetchItems, renderItem, onPick, minChars, allowFreeText })` | Wraps input in `.ui-ac`, renders `.ui-ac-list` with `role="listbox"`/`option`; ARIA combobox attributes + `aria-activedescendant`; keyboard Up/Down/Enter/Tab/Esc; mouse click; async source debounced; returns `{ setItems, close, destroy }`. Free text allowed for numeric values/expressions. |
| `UI.fold(trigger, panel)` | Toggles `aria-expanded`/`hidden` with optional height animation class `.ui-fold-anim` (skipped under reduced motion). |
| `UI.setupCanvas(canvas, cssHeight)` | Sizes backing store to `clientWidth * devicePixelRatio`, scales ctx; returns draw helper; `ResizeObserver` redraw on width change. |
| `UI.exportRowsCSV(rows, filename)` / existing `downloadBlob` | CSV generation with `csvEscape`. |
| `UI.status(el, text, kind)` | Thin wrapper over existing `setStatus` (auto-hide after success not required; keep persistent inline confirmations). |

Cleanup conventions:
- `router()` calls `clearTimers()`, closes overlays (`UI.closeOverlay()`), and increments `routerToken` as today. New renderers register cleanup via an array `pageCleanups.push(fn)` (ResizeObserver disconnect, IntersectionObserver, window listeners) and `router()` calls `UI.runCleanups()` at the start. Every `await` in a renderer is followed by `if (token !== routerToken) return;` (or an `isCurrent()` closure) before DOM access.
- Use event delegation on the section root for dynamically re-rendered nodes (analysis cards, inspector, diagram) instead of rebinding per node.
- Avoid new globals colliding with existing ones; prefix new caches/state with `cc`, `analysis`, `sbgn`, `modelEdit`.

### 5.1 Interaction & content patterns

- **Export rows** (consistent across charts/analyses/cell cycle): `Export data (CSV)` · `Export plot: PNG TIFF SVG` · `Julia notebook`; each group has one status element (`.status-box` or `.analysis-status`) that reports progress/success/error and retains the final download link. Use existing `.export-label`, `.export-status`, `.export-link-wrap` styling.
- **Inspector** (`.ui-inspector`): sticky on desktop, static below content at ≤960px; sections use `.ui-inspector-section > h4`; close button optional on mobile. Preserve selected item while toggling zoom/pan; only rerender content on selection or data change.
- **Analysis cards** (`.analysis-card`): never nest a card inside a card with its own padding shadow — use flat `.analysis-body`; title first, then description, visual, meta, actions pinned bottom (`margin-top:auto`). Grid adapts 3→2→1 columns.
- **Status & empty states**: loading uses `.analysis-skeleton`/`.loading-card`; no-data uses `.ui-empty`/`.cc-no-data` with a concrete reason and next action (e.g., "This bulk run has no agent-level cell-cycle data. View lineage instead."); errors use `.status-box.error` + Retry.
- **Form semantics**: labels always wrap/point to inputs; `.ui-field-row` for inspector fields; dirty inputs `.ui-input-dirty`, invalid `.ui-input-invalid` plus `.ui-field-msg.error` text (colour not sole indicator). Button hierarchy: `.primary` one per region, default secondary, `.danger-ghost` / `.ui-link-btn.danger` for destructive.

---

## 6. Accessibility

- **Semantics**: pages use `<section>` with `h2`; cards use `h3`; landmarks (`header`, `main`, `footer`, `nav[aria-label]`). Run section nav uses `<nav aria-label="Run sections">`.
- **Keyboard**: every SVG interactive group (`g.sbgn-node`, `g.sbgn-process`, `g.sbgn-edge-group`) has `tabindex="0"`, `role="button"`, `aria-label` (e.g., "Reaction R12: NIK activates IKK", "Species cMyc, 3 reactions") and Enter/Space handler; groups are appended in reading order (inputs → modules/reactions → outputs). Diagram pan requires a modifier key or dedicated controls so scrolling the page still works; zoom/fullscreen are real buttons.
- **Focus**: visible `:focus-visible` outlines (`--focus`) on all new controls and SVG groups; overlays trap focus and restore it; async section updates don't steal focus; after tab switch focus stays on the tab (automatic activation) and panels are `tabindex="0"` if they contain no focusable elements.
- **Tooltips**: trigger on hover **and** `:focus-visible`; content is supplementary (never the only label); `aria-label` on icon-only buttons (help, close, zoom). SVG/canvas tooltips mirrored in the inspector or an `aria-live="polite"` readout (`.cc-selected-summary`) for non-hover users.
- **Colour independence**: phase letter + legend swatch; SBGN node kind shown by shape + label/legend, selected state has stroke-width change in addition to colour; forced-colors media query provided; contrast of text on `--primary`, danger/success/warning tokens follows existing palette.
- **Canvas fallbacks**: each chart canvas has `role="img"` + `aria-label` summarising data, with CSV/table export as accessible alternative; heatmap has an adjacent live summary of selected cell/time.
- **Motion**: transitions are short (≤0.2s) and disabled under `prefers-reduced-motion`; skeleton shimmer disabled.
- **Touch targets**: interactive controls ≥30px high (tabs 38px, main buttons 36px); drawer full-width on mobile; hit paths on SVG edges are 16px wide.

---

## 7. Integration plan for `app.js` / `index.html` (later phase)

1. **`index.html`**: add `<link rel="stylesheet" href="overnight.css">` immediately after `style.css` (served from the same `/` and `/static/` routes already handled by `server.py`). Optionally add `<span class="ui-help" data-tip="…">?</span>`/nav tweaks only where planned; primary nav items unchanged.
2. **Shared UI helpers**: insert the `UI` namespace (tooltips, overlay, tabs, autocomplete, fold, canvas sizing, cleanups) after existing utility helpers; wire `UI.runCleanups()` + `UI.closeOverlay()` into `router()` before `clearTimers()`; register `keydown` Esc only while an overlay is open.
3. **Model page refactor**: wrap existing markup in tab panels (`#modelTabDiagram`, `#modelTabParameters`, `#modelTabFiles`, `#modelTabCustom`) and compute initial tab from `route.query.get('tab')`; move (not rewrite) existing innerHTML for params/files/custom/upload/viewer into the corresponding panel, keeping ids. Add `renderModelDiagramTab(panel, state)` and `renderRunModelSection(app, slug, meta)` using shared `sbgnRenderer.js`-equivalent functions in `app.js` (keep single-file; grouping functions under comment headings `/* ---------- SBGN diagrams ---------- */`, `/* ---------- Cell cycle ---------- */`, `/* ---------- Detected analyses ---------- */`).
4. **Router additions**: `parts[0]==='model' && parts[1]==='new'` → `renderModel(app, route.query, { mode: 'new' })` with `setActiveNav('model')`; pass `route.query` to `renderModel`. `renderRun` passes `token` (or closure `isCurrent`) to new hydrators. Preserve `routerToken` race guard and `clearTimers()`.
5. **Run detail**: insert new section placeholders in `renderRun` template; after metadata load call `hydrateCellCycle(token, slug, meta)` and `hydrateAnalyses(token, slug, meta)` and `hydrateRunModel(token, slug, meta)` independently (do not await sequentially in a way that blocks existing cards; start them after existing loaders or in parallel with owned try/catch). Keep existing cards' ids, event wiring and draw functions untouched; add scrollspy + section nav after template insertion.
6. **Builder polish**: wrap existing advanced blocks in `<details class="ui-details">` / add wizard anchors; do not change any input `id`/`name` or submit payload; re-test import flow, curve editors, spatial arrangement preview, mutate/treatment rows.
7. **CSS usage**: new code only uses classes from `overnight.css` (plus existing `style.css` classes); avoid inline styles except dynamic geometry (canvas pixel sizes, bar widths, bar colours from data). Class inventory: `ui-*` (generic components/utilities), `sbgn-*` (diagram shell, nodes, edges, inspector reaction card), `cc-*` (cell-cycle legend, panels, canvases, heatmap, stacked bar), `analysis-*` (detected analysis cards).
8. **Suggested implementation order** (each independently shippable):
   1. `overnight.css` link + UI helpers + collapsibles/tooltips + Model page tabs (no behavior change).
   2. Detected analyses section (pure read/export, lowest risk).
   3. Cell cycle section (data normaliser, 4 panels, exports).
   4. SBGN viewer on Model page + run detail species inspector (read-only).
   5. Model edit mode: inline reaction/species/parameter editing, autocomplete, add reaction drawer, callbacks, save-as-new, unsaved-changes guard.
   6. Builder wizard/advanced grouping, run-detail metadata/section-nav polish, accessibility pass.
9. **Verification checklist**: every existing route still renders (`#/`, `#/results`, `#/run/<slug>`, `#/compare`, `#/model`, `#/jobs`, `#/job/<id>`); existing run-detail charts/player/regions/lineage still initialize after new sections are added; exports produce valid CSV/PNG/TIFF/SVG/downloads; new sections fail gracefully with 404/500 endpoints; keyboard-only walkthrough of tabs, drawer, modal, autocomplete, SVG nodes/edges; narrow viewport (≤720px) check for diagrams, heatmap scrolling, inspector stacking; reduced-motion check.
10. **Coordination note (parallel work already in the tree)**: while this plan was written, `app/static/analysis_ui.js` appeared (plus `index.html` script tags for `analysis_ui.js` and `model_graph_ui.js`) implementing `/api/runs/<slug>/cellcycle` and `/api/runs/<slug>/analyses` UI under `#cellCycleCard` and `#autoAnalysesCard`. Its markup uses `.aa-*` classes (`.aa-list`, `.aa-analysis-card`, `.aa-head`, `.aa-actions`, `.aa-chart-wrap`, `.aa-chart`, `.aa-note`, `.aa-evidence`, `.aa-unavailable`) and `.cc-tiles` / `.cc-tile` / `.cc-slider-row` / `.cc-heat-tip` / `.cc-chart-card`, which are **not** in `style.css`. `overnight.css` includes a compatibility layer (section 8b) styling those exact classes so linking the stylesheet polishes the existing run-detail sections immediately. Integration should: (a) add the `<link rel="stylesheet" href="overnight.css">` tag to `index.html`; (b) align phase colours in `analysis_ui.js` (`CC_COLORS`) with the `--phase-*` tokens in `overnight.css` (currently `#e41a1c/#4daf4a/#a6d854/#000000`, functionally equivalent but worth unifying for exports/legend consistency); (c) reuse the `.sbgn-*`/`.ui-*` components from this plan for `model_graph_ui.js` when its SBGN UI lands rather than introducing a third class family; (d) keep existing `#cellCycleCard` / `#autoAnalysesCard` ids so both the current scripts and later refactors work.
11. **Out of scope for this phase**: `app.js`, `index.html`, `style.css`, `server.py` were not modified by this subagent. `overnight.css` contains no active imports and cannot affect current pages until its `<link>` tag is added.
