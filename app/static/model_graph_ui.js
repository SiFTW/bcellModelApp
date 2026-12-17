/* Interactive SBGN-style model graph viewer/editor and results model diagram.
 * Relies on globals from app.js at call time: $, $$, esc, fetchJSON, setStatus, drawChart,
 * PALETTE, cleanPoints, fmt.
 */
(function () {
  const SVGNS = 'http://www.w3.org/2000/svg';
  function xesc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function hashInt(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function shortText(v, n) { const s = String(v || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

  function createDiagram(host, opts) {
    opts = opts || {};
    const state = {
      host, opts,
      mode: opts.mode === 'edit' ? 'edit' : 'view',
      modelId: String(opts.modelId || 'tf7-combined'),
      draftId: null, baseManifest: null,
      overview: null, overviewModel: null,
      currentModule: null, moduleGraph: null,
      selection: null, moduleCache: {},
      scale: 1, tx: 0, ty: 0,
      seriesCache: null, callbacksOpen: false, addFormOpen: false,
      dirty: 0
    };

    host.innerHTML =
      '<div class="sbgn-shell">' +
        '<div class="sbgn-toolbar">' +
          '<div class="sbgn-breadcrumb" id="sbgnCrumb">Overview</div>' +
          '<div class="sbgn-zoom">' +
            '<button type="button" class="small" id="sbgnZoomOut" aria-label="Zoom out">−</button>' +
            '<span id="sbgnZoomLabel">100%</span>' +
            '<button type="button" class="small" id="sbgnZoomIn" aria-label="Zoom in">+</button>' +
            '<button type="button" class="small" id="sbgnZoomFit">Fit</button>' +
          '</div>' +
          '<div class="btn-row" style="margin:0">' +
            '<button type="button" class="small" id="sbgnCallbacksBtn" title="View or edit model callbacks">Callbacks</button>' +
            '<button type="button" class="small hidden-section" id="sbgnAddReactionBtn" title="Add a reaction to the open module">+ Add reaction</button>' +
            '<span id="sbgnDirtyLabel" class="muted"></span>' +
            '<button type="button" class="small danger-ghost hidden-section" id="sbgnDiscardBtn">Discard changes</button>' +
            '<button type="button" class="small primary hidden-section" id="sbgnSaveBtn">Save as new model</button>' +
          '</div>' +
        '</div>' +
        '<div id="sbgnStatus" class="status-box" style="display:none"></div>' +
        '<div class="ui-split wide-main" style="padding:12px">' +
          '<div class="ui-split-main">' +
            '<div class="sbgn-canvas" id="sbgnCanvas"><div class="sbgn-stage" id="sbgnStage"><p class="muted">Loading diagram…</p></div></div>' +
            '<div class="sbgn-foot" id="sbgnLegend"></div>' +
          '</div>' +
          '<aside class="ui-inspector sbgn-inspector" id="sbgnInspector" aria-label="Diagram inspector"></aside>' +
        '</div>' +
        '<div id="sbgnModalWrap"></div>' +
      '</div>';

    const el = s => host.querySelector(s);
    const stage = el('#sbgnStage'), inspector = el('#sbgnInspector'), statusEl = el('#sbgnStatus');
    function setSvgStatus(txt, kind) { setStatus(statusEl, txt, kind || ''); }
    function updateToolbar() {
      const editing = state.mode === 'edit';
      el('#sbgnSaveBtn').classList.toggle('hidden-section', !editing);
      el('#sbgnDiscardBtn').classList.toggle('hidden-section', !editing);
      el('#sbgnAddReactionBtn').classList.toggle('hidden-section', !(editing && state.currentModule));
      el('#sbgnDirtyLabel').textContent = editing ? (state.dirty ? state.dirty + ' unsaved edit' + (state.dirty === 1 ? '' : 's') : 'Editing draft') : '';
      el('#sbgnCrumb').innerHTML = state.currentModule
        ? '<a href="#" data-sbgn-overview="1">Overview</a> / <strong>' + xesc(state.currentModule) + '</strong>'
        : '<strong>Overview</strong>' + (state.overviewModel && state.overviewModel.name ? ' <span class="muted">· ' + xesc(state.overviewModel.name) + '</span>' : '');
      el('#sbgnZoomLabel').textContent = Math.round(state.scale * 100) + '%';
    }
    function applyTransform() {
      const vp = stage.querySelector('#sbgnViewport');
      if (vp) vp.setAttribute('transform', 'translate(' + state.tx.toFixed(2) + ' ' + state.ty.toFixed(2) + ') scale(' + state.scale.toFixed(3) + ')');
      el('#sbgnZoomLabel').textContent = Math.round(state.scale * 100) + '%';
    }
    function zoomBy(factor) { state.scale = Math.max(0.35, Math.min(3.5, state.scale * factor)); applyTransform(); }
    function zoomFit() { state.scale = 1; state.tx = 0; state.ty = 0; applyTransform(); }
    el('#sbgnZoomIn').addEventListener('click', () => zoomBy(1.2));
    el('#sbgnZoomOut').addEventListener('click', () => zoomBy(1 / 1.2));
    el('#sbgnZoomFit').addEventListener('click', zoomFit);

    function legendHtml() {
      return '<div class="sbgn-legend">' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e8eff6;border:1px solid #24507a"></span> Module</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#fff6dd;border:1px dashed #b07a00"></span> Input curve</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e7f4f1;border:1px solid #1b7a6e"></span> Fate species</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:1px solid #334155"></span> Species</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:2px solid #334155"></span> Reaction</span>' +
        '<span class="muted" style="margin-left:auto">Click a module to open its reactions. Click any species, reaction or arrow to inspect it' + (state.mode === 'edit' ? ' and edit its files.' : '.') + '</span>' +
        '</div>';
    }

    /* ---------------- overview ---------------- */
    function renderOverview() {
      state.currentModule = null; state.moduleGraph = null; state.selection = null; state.callbacksOpen = false; state.addFormOpen = false;
      updateToolbar();
      const data = state.overview || {};
      const ov = data.overview || data;
      state.overviewModel = ov.model || data.model || state.overviewModel || {};
      const modules = (ov.modules || []).slice();
      const linking = ov.linking || null;
      const allMods = modules.slice();
      if (linking && (linking.name || linking.id)) {
        allMods.push({ id: linking.id || linking.name, name: 'Linking (' + (linking.name || linking.id) + ')', is_linking: true, stats: linking.stats, shared_species: linking.shared_species || linking.exported_species || [] });
      }
      const W = 1140;
      const cols = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(Math.max(1, allMods.length)))));
      const rows = Math.max(1, Math.ceil(allMods.length / cols));
      const modW = 176, modH = 58, gapX = 34, gapY = 38;
      const gridW = cols * modW + (cols - 1) * gapX;
      const startX = Math.max(250, (W - gridW) / 2 + 30);
      const startY = 108;
      const H = Math.max(520, startY + rows * (modH + gapY) + 120);
      const pos = {};
      allMods.forEach((m, i) => {
        const r = Math.floor(i / cols), c = i % cols;
        const x = startX + c * (modW + gapX);
        const y = startY + r * (modH + gapY);
        pos[m.name] = { x, y, w: modW, h: modH, cx: x + modW / 2, cy: y + modH / 2, m };
      });
      function findPos(name) {
        if (!name) return null;
        if (pos[name]) return pos[name];
        const n = String(name);
        return Object.values(pos).find(p => p.m.id === n || p.m.name === n || (linking && (linking.name === n || linking.id === n) && p.m.is_linking)) || null;
      }
      const svg = [];
      const defsId = 'sbgn-arrow-' + hashInt(state.modelId + '-ov');
      svg.push('<svg class="sbgn-svg" id="sbgnSvg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="min-height:420px" role="img" aria-label="Connected module overview diagram">');
      svg.push('<defs><marker id="' + defsId + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#24507a"/></marker></defs>');
      svg.push('<rect width="' + W + '" height="' + H + '" fill="#fbfcfd"/>');
      svg.push('<g id="sbgnViewport">');
      // module-to-module connections
      const connections = ov.connections || ov.module_edges || [];
      connections.forEach((c, ci) => {
        const a = findPos(c.source), b = findPos(c.target);
        if (!a || !b || a === b) return;
        const x1 = a.cx, y1 = a.cy, x2 = b.cx, y2 = b.cy;
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2 - 24;
        const d = 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' Q ' + mx.toFixed(1) + ' ' + my.toFixed(1) + ' ' + x2.toFixed(1) + ' ' + y2.toFixed(1);
        svg.push('<g class="sbgn-edge-group" data-conn-idx="' + ci + '" data-tip="Module connection: ' + xesc(c.source) + ' ↔ ' + xesc(c.target) + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="14"/>' +
          '<path class="sbgn-edge" d="' + d + '" fill="none" stroke="#24507a" stroke-opacity="0.5" stroke-width="2" stroke-dasharray="6 4" marker-end="url(#' + defsId + ')"/>' +
          '</g>');
      });
      // input curves left
      const inputs = ov.input_entries || [];
      const inpX = 24, inpW = 200, inpH = 44;
      const ih = Math.max(H - 150, inputs.length * 52);
      svg.push('<text x="' + inpX + '" y="76" font-size="13" font-weight="600" fill="#5d6b7a">Input curves</text>');
      inputs.slice(0, 14).forEach((ie, i) => {
        const y = 92 + i * 52;
        const x = inpX;
        const target = findPos(ie.module) || (linking && ie.module_kind === 'linking' ? findPos(linking.name) : null);
        if (target) {
          const x2 = target.x, y2 = target.cy;
          svg.push('<path d="M ' + (x + inpW) + ' ' + (y + inpH / 2) + ' C ' + (x + inpW + 34) + ' ' + (y + inpH / 2) + ' ' + (x2 - 36) + ' ' + y2 + ' ' + x2 + ' ' + y2 + '" fill="none" stroke="#b07a00" stroke-width="1.6" stroke-dasharray="4 3" marker-end="url(#' + defsId + ')" opacity="0.7"/>');
        }
        svg.push('<g class="sbgn-node sbgn-entry" data-input-idx="' + i + '" tabindex="0" role="button" aria-label="Input ' + xesc(ie.signal) + ' to ' + xesc(ie.parameter || '') + '">' +
          '<rect x="' + x + '" y="' + y + '" width="' + inpW + '" height="' + inpH + '" rx="22" fill="#fff6dd" stroke="#b07a00" stroke-width="1.4" stroke-dasharray="5 3"/>' +
          '<text x="' + (x + 12) + '" y="' + (y + 18) + '" font-size="12.5" font-weight="600" fill="#7c5600">' + xesc(ie.signal || 'signal') + ' → ' + xesc(shortText(ie.parameter || '', 24)) + '</text>' +
          '<text x="' + (x + 12) + '" y="' + (y + 34) + '" font-size="10.5" fill="#8a6a22">' + xesc((ie.module ? '→ ' + ie.module : '') + (ie.target_species && ie.target_species.length ? ' · ' + ie.target_species.slice(0, 2).join(', ') : '')) + '</text>' +
          '</g>');
      });
      // fate species right
      const fates = ov.fate_species || [];
      const fx = W - 210;
      svg.push('<text x="' + fx + '" y="76" font-size="13" font-weight="600" fill="#5d6b7a">Cell fate / checkpoint species</text>');
      fates.slice(0, 12).forEach((sp, i) => {
        const name = (sp && typeof sp === 'object') ? (sp.name || sp.species || '') : String(sp);
        const y = 92 + i * 40;
        // connect from linking/modules that mention it if present
        const owners = allMods.filter(m => !m.is_linking && Array.isArray(m.shared_species) && m.shared_species.indexOf(name) !== -1);
        owners.slice(0, 2).forEach(o => {
          const p = pos[o.name]; if (!p) return;
          svg.push('<path d="M ' + (p.x + p.w) + ' ' + p.cy + ' L ' + fx + ' ' + (y + 15) + '" fill="none" stroke="#1b7a6e" stroke-opacity="0.35" stroke-width="1.2" stroke-dasharray="3 3"/>');
        });
        svg.push('<g class="sbgn-node sbgn-fate" data-species="' + xesc(name) + '" data-module="" tabindex="0" role="button" aria-label="Fate species ' + xesc(name) + '">' +
          '<rect x="' + fx + '" y="' + y + '" width="180" height="30" rx="15" fill="#e7f4f1" stroke="#1b7a6e" stroke-width="1.4"/>' +
          '<text x="' + (fx + 90) + '" y="' + (y + 20) + '" font-size="12" text-anchor="middle" fill="#134e45">' + xesc(name) + '</text></g>');
      });
      // module nodes
      allMods.forEach(m => {
        const p = pos[m.name];
        const stats = m.stats || {};
        const nsp = stats.species !== undefined ? stats.species : (stats.num_species !== undefined ? stats.num_species : (m.species_count || 0));
        const nrx = stats.reactions !== undefined ? stats.reactions : (stats.num_reactions !== undefined ? stats.num_reactions : (m.reaction_count || 0));
        const openKey = (m.is_linking ? (m.id || m.name) : (m.name || m.id));
        svg.push('<g class="sbgn-node sbgn-module" data-module="' + xesc(openKey) + '" data-module-key="' + xesc(m.id || m.name) + '" data-module-label="' + xesc(m.name) + '" tabindex="0" role="button" aria-label="Module ' + xesc(m.name) + ', ' + nsp + ' species, ' + nrx + ' reactions. Click to open">' +
          '<rect class="sbgn-node-shape" x="' + p.x + '" y="' + p.y + '" width="' + modW + '" height="' + modH + '" rx="11" fill="' + (m.is_linking ? '#f4f8f4' : '#e8eff6') + '" stroke="' + (m.is_linking ? '#1b7a6e' : '#24507a') + '" stroke-width="1.6"/>' +
          '<text class="sbgn-module-title" x="' + (p.x + 12) + '" y="' + (p.y + 24) + '" font-size="14" font-weight="700" fill="#183a5c">' + xesc(m.name) + '</text>' +
          '<text class="sbgn-module-sub" x="' + (p.x + 12) + '" y="' + (p.y + 43) + '" font-size="11" fill="#5d6b7a">' + esc(nsp) + ' species · ' + esc(nrx) + ' reactions</text>' +
          '</g>');
      });
      svg.push('</g></svg>');
      stage.innerHTML = svg.join('');
      el('#sbgnLegend').innerHTML = legendHtml();
      state.selection = null; state.scale = 1; state.tx = 0; state.ty = 0;
      renderOverviewInspector();
      updateToolbar();
      wireCanvasBasics();
    }

    function renderOverviewInspector() {
      const ov = (state.overview && (state.overview.overview || state.overview)) || {};
      const stats = ov.stats || {};
      inspector.innerHTML =
        '<div class="ui-inspector-section"><h4>Model overview</h4>' +
        '<p><strong>' + xesc((ov.model && ov.model.name) || state.modelId) + '</strong></p>' +
        '<p class="muted" style="font-size:12.5px">' + xesc((ov.stats && (ov.stats.species + ' species · ' + ov.stats.reactions + ' reactions · ' + ov.stats.parameters + ' parameters')) || '') + '</p>' +
        '<p class="muted" style="font-size:12.5px">Modules are shown as connected nodes; internals are hidden until you click a module. Input curves enter at their target modules and fate/checkpoint species are listed on the right.</p>' +
        '<div class="btn-row"><button type="button" class="small" id="sbgnInspectCallbacks">View callbacks</button></div></div>' +
        '<div class="ui-inspector-section"><h4>Quick stats</h4><ul class="sbgn-param-list">' +
        '<li><span>Modules</span><span>' + esc((ov.modules || []).length) + '</span></li>' +
        '<li><span>Input entries</span><span>' + esc((ov.input_entries || []).length) + '</span></li>' +
        '<li><span>Fate species</span><span>' + esc((ov.fate_species || []).length) + '</span></li>' +
        '<li><span>Module connections</span><span>' + esc((ov.connections || ov.module_edges || []).length) + '</span></li></ul></div>';
      const cb = $('#sbgnInspectCallbacks', inspector);
      if (cb) cb.addEventListener('click', () => renderCallbacksInspector());
    }

    /* ---------------- module detail ---------------- */
    async function openModule(moduleName) {
      if (!moduleName) return;
      setSvgStatus('Loading module ' + moduleName + '…', 'info');
      try {
        let key = moduleName;
        let g = state.moduleCache[key];
        if (!g) {
          const url = state.mode === 'edit' && state.draftId
            ? '/api/drafts/' + encodeURIComponent(state.draftId) + '/graph/module/' + encodeURIComponent(moduleName)
            : '/api/models/' + encodeURIComponent(state.modelId) + '/graph/module/' + encodeURIComponent(moduleName);
          g = await fetchJSON(url);
          state.moduleCache[key] = g;
        }
        state.currentModule = moduleName;
        state.moduleGraph = g;
        state.selection = null; state.callbacksOpen = false; state.addFormOpen = false;
        renderModuleDetail();
        setSvgStatus('', '');
      } catch (err) {
        setSvgStatus('Could not load module ' + moduleName + ': ' + (err && err.message ? err.message : err), 'error');
      }
    }

    function layoutAndRenderModule(g) {
      const species = (g.nodes || []).filter(n => n.type === 'species' || n.kind === 'species');
      const reactions = (g.nodes || []).filter(n => n.type === 'reaction' || n.kind === 'reaction');
      // Build species adjacency from reactions (species tokens)
      const names = species.map(s => s.name);
      const nameSet = new Set(names);
      const W = 1280, H = Math.max(700, Math.min(1100, 460 + Math.sqrt(Math.max(1, names.length)) * 54));
      const n = names.length;
      // initial deterministic grid positions
      const pos = {};
      const cols = Math.max(3, Math.ceil(Math.sqrt(n * 1.7)));
      const rows = Math.max(1, Math.ceil(n / cols));
      names.forEach((nm, i) => {
        const r = Math.floor(i / cols), c = i % cols;
        pos[nm] = {
          x: 100 + (c + 0.5) * ((W - 200) / cols) + ((hashInt(nm) % 13) - 6),
          y: 90 + (r + 0.5) * ((H - 180) / rows) + ((hashInt(nm + 'y') % 13) - 6)
        };
      });
      // attraction pairs from reactions
      const pairs = [];
      reactions.forEach(rx => {
        const sp = (rx.substrate_tokens || []).filter(x => nameSet.has(x));
        const pr = (rx.product_tokens || []).filter(x => nameSet.has(x));
        const md = (rx.modifier_tokens || rx.modifiers_list || []).filter(x => nameSet.has(x));
        sp.forEach(a => pr.forEach(b => { if (a !== b) pairs.push([a, b, 1]); }));
        md.forEach(a => { const all = sp.concat(pr).filter(b => b !== a); (all.length ? all : []).forEach(b => pairs.push([a, b, 0.35])); });
      });
      // deduplicate pair weights
      const pairMap = new Map();
      pairs.forEach(([a, b, w]) => {
        const k = a < b ? a + '\u0000' + b : b + '\u0000' + a;
        pairMap.set(k, (pairMap.get(k) || 0) + w);
      });
      const pairArr = Array.from(pairMap.entries()).map(([k, w]) => { const [a, b] = k.split('\u0000'); return [a, b, Math.min(2.2, w)]; });
      // force iterations over species (fast for <=~120 species)
      const iter = n > 150 ? 55 : 95;
      const arr = names.map(nm => ({ nm, x: pos[nm].x, y: pos[nm].y }));
      const idx = new Map(arr.map((a, i) => [a.nm, i]));
      const bounds = { x0: 80, x1: W - 80, y0: 70, y1: H - 70 };
      const cellW = (bounds.x1 - bounds.x0) / Math.max(2, cols), cellH = (bounds.y1 - bounds.y0) / Math.max(2, rows);
      const minDist = Math.max(72, Math.min(120, Math.sqrt(cellW * cellH) * 0.82));
      for (let it = 0; it < iter; it++) {
        const fx = new Float64Array(n), fy = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const a = arr[i];
          for (let j = i + 1; j < n; j++) {
            const b = arr[j];
            let dx = a.x - b.x, dy = a.y - b.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) { dx = (i - j) * 0.7 + 0.3; dy = 0.6; d2 = dx * dx + dy * dy; }
            const d = Math.sqrt(d2);
            const rep = (minDist * minDist * 0.22) / d2;
            if (d < minDist * 2.5) {
              const ux = dx / d, uy = dy / d;
              fx[i] += ux * rep; fy[i] += uy * rep; fx[j] -= ux * rep; fy[j] -= uy * rep;
            }
          }
          // gravity to initial position
          const ip = pos[a.nm];
          fx[i] += (ip.x - a.x) * 0.012; fy[i] += (ip.y - a.y) * 0.012;
        }
        pairArr.forEach(([a, b, w]) => {
          const i = idx.get(a), j = idx.get(b);
          if (i === undefined || j === undefined) return;
          const A = arr[i], B = arr[j];
          let dx = B.x - A.x, dy = B.y - A.y;
          let d = Math.sqrt(dx * dx + dy * dy) || 1;
          const target = 105;
          let f = (d - target) * 0.035 * w;
          if (d > target * 2.2) f = (target * 2.2 - d) * 0.02 * w;
          const ux = dx / d, uy = dy / d;
          fx[i] += ux * f; fy[i] += uy * f; fx[j] -= ux * f; fy[j] -= uy * f;
        });
        for (let i = 0; i < n; i++) {
          const a = arr[i];
          a.x += Math.max(-12, Math.min(12, fx[i] * 0.18));
          a.y += Math.max(-12, Math.min(12, fy[i] * 0.18));
          a.x = Math.max(bounds.x0 + 45, Math.min(bounds.x1 - 45, a.x));
          a.y = Math.max(bounds.y0 + 18, Math.min(bounds.y1 - 18, a.y));
        }
      }
      // resolve rectangle overlaps using estimated node widths
      const labelWidth = nm => Math.max(46, Math.min(155, 8.2 * String(nm).length + 16));
      for (let pass = 0; pass < 26; pass++) {
        let moved = false;
        for (let i = 0; i < n; i++) {
          const A = arr[i], wi = labelWidth(A.nm);
          for (let j = i + 1; j < n; j++) {
            const B = arr[j], wj = labelWidth(B.nm);
            const minX = (wi + wj) / 2 + 12, minY = 27;
            const dx = B.x - A.x, dy = B.y - A.y;
            if (Math.abs(dx) < minX && Math.abs(dy) < minY) {
              const pushX = (minX - Math.abs(dx)) / 2 + 1;
              const pushY = (minY - Math.abs(dy)) / 2 + 1;
              if (pushY <= pushX * 0.7) {
                const sgn = dy >= 0 ? 1 : -1;
                A.y -= sgn * pushY; B.y += sgn * pushY;
              } else {
                const sgn = dx >= 0 ? 1 : -1;
                A.x -= sgn * pushX; B.x += sgn * pushX;
              }
              A.x = Math.max(bounds.x0 + 45, Math.min(bounds.x1 - 45, A.x));
              A.y = Math.max(bounds.y0 + 18, Math.min(bounds.y1 - 18, A.y));
              B.x = Math.max(bounds.x0 + 45, Math.min(bounds.x1 - 45, B.x));
              B.y = Math.max(bounds.y0 + 18, Math.min(bounds.y1 - 18, B.y));
              moved = true;
            }
          }
        }
        if (!moved) break;
      }
      arr.forEach(a => { pos[a.nm] = { x: a.x, y: a.y }; });
      // reaction positions: centroid of involved species + deterministic offset
      const rpos = {};
      reactions.forEach((rx, ri) => {
        const involved = (rx.substrate_tokens || []).concat(rx.product_tokens || [], rx.modifier_tokens || rx.modifiers_list || []).filter(s => pos[s]);
        if (!involved.length) { rpos[rx.id] = { x: W / 2, y: H / 2 }; return; }
        let cx = 0, cy = 0;
        involved.forEach(s => { cx += pos[s].x; cy += pos[s].y; });
        cx /= involved.length; cy /= involved.length;
        const hh = hashInt(rx.id + ':' + ri);
        const ang = (hh % 360) * Math.PI / 180;
        const rad = 8 + (hh % 9);
        rpos[rx.id] = { x: cx + Math.cos(ang) * rad, y: cy + Math.sin(ang) * rad };
      });
      const labelW = nm => Math.max(46, Math.min(155, 8.2 * String(nm).length + 16));
      const defsId = 'sbgn-arrow-' + hashInt(state.modelId + '-' + state.currentModule);
      const svg = [];
      svg.push('<svg class="sbgn-svg" id="sbgnSvg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="min-height:560px" role="img" aria-label="Module ' + xesc(g.module_name || state.currentModule) + ' reaction diagram">');
      svg.push('<defs>' +
        '<marker id="' + defsId + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#4b5a6a"/></marker>' +
        '<marker id="' + defsId + '-mod" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#1b7a6e"/></marker>' +
        '</defs>');
      svg.push('<rect width="' + W + '" height="' + H + '" fill="#fbfcfd"/>');
      svg.push('<g id="sbgnViewport">');
      // edges
      (g.edges || []).forEach(edge => {
        const rx = (g.reactions || []).find(r => r.id === edge.reaction_id || ('reaction:' + (g.module_name || state.currentModule) + ':' + r.row_index) === edge.reaction_id);
        const sPos = pos[edge.source && edge.source.indexOf('species:') === 0 ? edge.species || '' : ''] || (edge.type === 'production' ? null : null);
        let a = null, b = null;
        if (edge.type === 'consumption') { a = pos[edge.species]; b = rpos[edge.target]; }
        else if (edge.type === 'production') { a = rpos[edge.source]; b = pos[edge.species]; }
        else if (edge.type === 'modulation') { a = pos[edge.species]; b = rpos[edge.target]; }
        if (!a || !b) return;
        const d = 'M ' + a.x.toFixed(1) + ' ' + a.y.toFixed(1) + ' L ' + b.x.toFixed(1) + ' ' + b.y.toFixed(1);
        const mod = edge.type === 'modulation';
        const rxId = rx ? rx.id : (edge.reaction_id || '');
        const rc = (rx || {}).row_index;
        const modCls = mod ? ' sbgn-edge--catalysis' : '';
        svg.push('<g class="sbgn-edge-group' + modCls + '" data-reaction-node="' + xesc(rxId) + '" data-reaction-row="' + (rc !== undefined ? rc : '') + '" data-edge-type="' + xesc(edge.type) + '" data-tip="' + xesc((rx ? (rx.substrate || '∅') + ' → ' + (rx.products || '∅') + ' · ' + (rx.kinetic_law || '') : edge.type)) + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="12"/>' +
          '<path class="sbgn-edge' + modCls + '" d="' + d + '" fill="none" stroke="' + (mod ? '#1b7a6e' : '#4b5a6a') + '" stroke-width="' + (mod ? '1.4' : '1.6') + '"' + (mod ? ' stroke-dasharray="4 3"' : '') + ' marker-end="url(#' + defsId + (mod ? '-mod' : '') + ')" opacity="0.8"/>' +
          '</g>');
      });
      // species nodes
      species.forEach(sp => {
        const p = pos[sp.name]; if (!p) return;
        const w = labelW(sp.name), h = 24;
        const fate = sp.is_fate;
        const shared = sp.shared || sp.in_linking;
        const fill = fate ? '#e7f4f1' : (shared ? '#f5f3ff' : '#ffffff');
        const stroke = fate ? '#1b7a6e' : (shared ? '#5b4b9a' : '#334155');
        svg.push('<g class="sbgn-node sbgn-species' + (shared ? ' sbgn-shared' : '') + (fate ? ' sbgn-fate' : '') + '" data-species="' + xesc(sp.name) + '" data-node-id="' + xesc(sp.id) + '" tabindex="0" role="button" aria-label="Species ' + xesc(sp.name) + (shared ? ', shared/exported' : '') + '">' +
          '<rect class="sbgn-node-shape" x="' + (p.x - w / 2).toFixed(1) + '" y="' + (p.y - h / 2).toFixed(1) + '" width="' + w + '" height="' + h + '" rx="7" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.4"/>' +
          '<text class="sbgn-node-label" x="' + p.x.toFixed(1) + '" y="' + (p.y + 4).toFixed(1) + '" font-size="11.2" text-anchor="middle" fill="#17202a">' + xesc(sp.name) + '</text>' +
          '</g>');
      });
      // reaction process squares
      reactions.forEach(rx => {
        const p = rpos[rx.id]; if (!p) return;
        svg.push('<g class="sbgn-process" data-reaction-node="' + xesc(rx.id) + '" data-reaction-row="' + rx.row_index + '" tabindex="0" role="button" aria-label="Reaction ' + (rx.row_index + 1) + ': ' + xesc((rx.substrate || '∅') + ' to ' + (rx.products || '∅')) + '">' +
          '<rect class="sbgn-process-shape" x="' + (p.x - 6.5).toFixed(1) + '" y="' + (p.y - 6.5).toFixed(1) + '" width="13" height="13" fill="#ffffff" stroke="#334155" stroke-width="1.5"/>' +
          '<title>' + xesc((rx.substrate || '∅') + ' → ' + (rx.products || '∅') + ' · ' + (rx.kinetic_law || '')) + '</title></g>');
      });
      svg.push('</g></svg>');
      stage.innerHTML = svg.join('');
      el('#sbgnLegend').innerHTML = legendHtml();
      state.scale = 1; state.tx = 0; state.ty = 0; state._layout = { pos, rpos, W, H };
    }

    function renderModuleDetail() {
      const g = state.moduleGraph;
      if (!g) return;
      layoutAndRenderModule(g);
      renderModuleInspector();
      updateToolbar();
      wireCanvasBasics();
    }

    function findReaction(rowIndex) {
      if (!state.moduleGraph) return null;
      return (state.moduleGraph.reactions || []).find(r => Number(r.row_index) === Number(rowIndex)) || null;
    }
    function speciesNode(name) {
      if (!state.moduleGraph) return null;
      return (state.moduleGraph.nodes || []).find(n => n.type === 'species' && n.name === name) || null;
    }
    function renderModuleInspector() {
      const g = state.moduleGraph; if (!g) return;
      const st = g.stats || {};
      inspector.innerHTML =
        '<div class="ui-inspector-section"><h4>' + xesc(g.module_name || state.currentModule) + ' module</h4>' +
        '<p class="muted" style="font-size:12.5px">' + esc((st.species || 0) + ' species · ' + (st.reactions || 0) + ' reactions · ' + (st.nodes || 0) + ' nodes · ' + (st.edges || 0) + ' edges') + '</p>' +
        (g.shared_species && g.shared_species.length ? '<p class="muted" style="font-size:12px">Shared/exported: ' + esc(g.shared_species.slice(0, 12).join(', ')) + (g.shared_species.length > 12 ? '…' : '') + '</p>' : '') +
        '<p class="muted" style="font-size:12.5px">Click a species node, reaction square or any arrow to inspect its CSV/rate-law/parameter rows' + (state.mode === 'edit' ? ' and edit them.' : '.') + '</p>' +
        (state.mode === 'edit' ? '<div class="btn-row"><button type="button" class="small primary" id="sbgnInspAddBtn">+ Add reaction</button></div>' : '') +
        '</div>';
      const add = $('#sbgnInspAddBtn', inspector);
      if (add) add.addEventListener('click', showAddReactionForm);
    }

    function renderInputInspector(ie) {
      const reactions = ie.reactions || [];
      inspector.innerHTML =
        '<div class="ui-inspector-section"><h4>Input curve entry: ' + xesc(ie.signal || '') + '</h4>' +
        '<ul class="sbgn-param-list">' +
        '<li><span>Signal</span><span>' + xesc(ie.signal || '—') + '</span></li>' +
        '<li><span>Parameter</span><span>' + xesc(ie.parameter || '—') + '</span></li>' +
        '<li><span>Target module</span><span>' + xesc(ie.module || '—') + '</span></li>' +
        '<li><span>Value</span><span>' + xesc(ie.value || '—') + '</span></li>' +
        (ie.functions && ie.functions.length ? '<li><span>Functions</span><span>' + xesc(ie.functions.join(', ')) + '</span></li>' : '') +
        '</ul>' +
        (ie.target_species && ie.target_species.length ? '<p class="muted" style="font-size:12.5px">Affected species: ' + esc(ie.target_species.join(', ')) + '</p>' : '') +
        (reactions.length ? '<h4>Reactions using this input</h4><ul class="sbgn-param-list">' + reactions.map(r => '<li><span>' + esc((r.substrate || '∅') + ' → ' + (r.products || '∅')) + '</span><span>' + esc(r.kinetic_law || '') + '</span></li>').join('') + '</ul>' : '') +
        '<div class="btn-row"><button type="button" class="small" id="sbgnOpenModuleFromInput">Open module ' + xesc(ie.module || '') + '</button></div>' +
        '</div>';
      const b = $('#sbgnOpenModuleFromInput', inspector);
      if (b) b.addEventListener('click', () => openModule(ie.module));
    }

    function renderSpeciesInspector(spName, moduleName) {
      const g = state.moduleGraph;
      const sp = g ? ((g.nodes || []).find(n => n.type === 'species' && n.name === spName) || { name: spName }) : { name: spName };
      const rxs = g ? (g.reactions || []).filter(r => (r.substrate_tokens || []).concat(r.product_tokens || [], r.modifier_tokens || []).indexOf(spName) !== -1) : [];
      inspector.innerHTML =
        '<div class="ui-inspector-section"><h4>Species: ' + xesc(spName) + '</h4>' +
        '<ul class="sbgn-param-list">' +
        '<li><span>Module</span><span>' + xesc(sp.module || moduleName || state.currentModule || '—') + '</span></li>' +
        '<li><span>Shared/exported</span><span>' + (sp.shared || sp.in_linking ? 'yes' + (sp.shared_modules && sp.shared_modules.length ? ' (' + xesc(sp.shared_modules.join(', ')) + ')' : '') : 'no') + '</span></li>' +
        '<li><span>Fate marker</span><span>' + (sp.is_fate ? 'yes' : 'no') + '</span></li>' +
        (sp.in_linking ? '<li><span>In linking</span><span>yes</span></li>' : '') +
        '</ul>' +
        '<div id="sbgnSpeciesPlotWrap"></div>' +
        (rxs.length ? '<h4>Participating reactions (' + rxs.length + ')</h4><div class="sbgn-param-list">' + rxs.slice(0, 60).map(r => '<div class="sbgn-param-row"><button type="button" class="small" data-open-reaction-row="' + r.row_index + '">' + esc((r.substrate || '∅') + ' → ' + (r.products || '∅')) + '</button><span class="muted">' + esc(r.kinetic_law || '') + '</span></div>').join('') + (rxs.length > 60 ? '<p class="muted">…and ' + (rxs.length - 60) + ' more</p>' : '') + '</div>' : '') +
        '</div>';
      $$('[data-open-reaction-row]', inspector).forEach(b => b.addEventListener('click', () => selectReaction(Number(b.getAttribute('data-open-reaction-row')), true)));
      if (!state.opts || state.opts.mode !== 'edit') {
        plotRunSpecies(spName, moduleName).catch(() => {});
      }
    }

    async function plotRunSpecies(spName, moduleName) {
      const wrap = $('#sbgnSpeciesPlotWrap', inspector);
      if (!wrap) return;
      if (!state.opts || !state.opts.slug) return;
      wrap.innerHTML = '<p class="muted" style="font-size:12.5px">Loading time course for ' + xesc(spName) + '…</p>';
      try {
        if (!state.seriesCache) state.seriesCache = await fetchJSON('/api/runs/' + encodeURIComponent(state.opts.slug) + '/series');
        const sd = state.seriesCache || {};
        const cols = sd.columns || [], rows = sd.rows || [];
        const lower = cols.map(c => String(c).toLowerCase());
        let meanIdx = lower.indexOf(('mean_' + spName).toLowerCase());
        if (meanIdx === -1) meanIdx = lower.indexOf(spName.toLowerCase());
        if (meanIdx === -1) {
          wrap.innerHTML = '<p class="muted" style="font-size:12.5px">Species ' + xesc(spName) + ' was not stored in this run’s series (store it via Species storage or “Store all species” when submitting a run to see its time course here).</p>';
          return;
        }
        let sdIdx = lower.indexOf(('sd_' + spName).toLowerCase());
        if (sdIdx === -1 && String(cols[meanIdx]).toLowerCase().indexOf('mean_') === 0) sdIdx = lower.indexOf(('sd_' + String(cols[meanIdx]).slice(5)).toLowerCase());
        const tIdx = lower.indexOf('time_h') !== -1 ? lower.indexOf('time_h') : 0;
        const pts = [], bands = [];
        rows.forEach(r => {
          const t = Number(r[tIdx]), v = Number(r[meanIdx]);
          if (!Number.isFinite(t) || !Number.isFinite(v)) return;
          pts.push([t, v]);
          if (sdIdx !== -1) { const sdv = Number(r[sdIdx]); bands.push(Number.isFinite(sdv) && sdv >= 0 ? [v - sdv, v + sdv] : null); }
        });
        wrap.innerHTML = '<h4>Mean ± SD concentration over time</h4><canvas id="sbgnRunSpeciesCanvas" style="width:100%;height:210px" class="main-chart"></canvas>';
        const canvas = $('#sbgnRunSpeciesCanvas', wrap);
        if (canvas && typeof drawChart === 'function') {
          const series = { label: spName, color: PALETTE[0], points: pts, visible: true };
          if (bands.some(Boolean)) series.band = bands;
          drawChart(canvas, [series], { xLabel: cols[tIdx] || 'time_h', yLabel: spName, width: 300, height: 210, small: true });
        }
        if (state.opts && typeof state.opts.onSpeciesClick === 'function') {
          try { state.opts.onSpeciesClick(spName, moduleName, pts); } catch (e) { /* ignore */ }
        }
      } catch (err) {
        wrap.innerHTML = '<p class="muted" style="font-size:12.5px">Could not load species time course: ' + xesc(err && err.message ? err.message : err) + '</p>';
      }
    }

    /* ---------------- reaction inspector + editing ---------------- */
    function datalistHtml(g) {
      const spNames = new Set();
      (g.nodes || []).forEach(n => { if (n.type === 'species') spNames.add(n.name); });
      (g.shared_species || []).forEach(s => spNames.add(s));
      const laws = Object.keys(g.rate_laws || {});
      const params = Object.keys(g.parameters || {});
      return '<datalist id="sbgnSpeciesList">' + Array.from(spNames).sort().map(s => '<option value="' + xesc(s) + '"></option>').join('') + '</datalist>' +
        '<datalist id="sbgnLawList">' + laws.sort().map(s => '<option value="' + xesc(s) + '"></option>').join('') + '</datalist>' +
        '<datalist id="sbgnParamList">' + params.sort().map(s => '<option value="' + xesc(s) + '"></option>').join('') + '</datalist>';
    }
    function renderReactionInspector(rowIndex, isAdd) {
      const g = state.moduleGraph; if (!g) return;
      const rx = isAdd ? { row_index: -1, substrate: '', products: '', kinetic_law: '', modifiers: '', parameters: '' } : findReaction(rowIndex);
      if (!rx) { inspector.innerHTML = '<p class="muted">Reaction not found.</p>'; return; }
      state.selection = { type: 'reaction', row_index: rx.row_index };
      const editing = state.mode === 'edit';
      const lawName = String(rx.kinetic_law || '');
      const lawObj = (g.rate_laws || {})[lawName];
      const lawDef = rx.law_definition !== undefined ? rx.law_definition : (lawObj ? lawObj.definition : '');
      const lawModule = rx.law_source_module || g.module_name || state.currentModule;
      const paramTokens = rx.parameter_tokens || [];
      const paramRows = paramTokens.map(tok => {
        const po = (g.parameters || {})[tok];
        return { name: tok, value: po ? po.value : '', distribute: po ? po.distribute : '', found: !!po, row_index: po ? po.row_index : null };
      });
      function fld(label, id, val, listId, multiline) {
        if (!editing) return '<div class="sbgn-param-row"><span class="sbgn-param-name">' + esc(label) + '</span><span>' + esc(val || '—') + '</span></div>';
        if (multiline) return '<label class="field"><span class="lbl">' + esc(label) + '</span><textarea id="' + id + '" class="callback-textarea" rows="2">' + xesc(val || '') + '</textarea></label>';
        return '<label class="field"><span class="lbl">' + esc(label) + '</span><input type="text" id="' + id + '" class="ui-ac-input" value="' + xesc(val || '') + '"' + (listId ? ' list="' + listId + '"' : '') + ' placeholder="Start typing…"></label>';
      }
      let html = (editing ? datalistHtml(g) : '') + '<div class="ui-inspector-section sbgn-reaction-card">' +
        '<h4>' + (isAdd ? 'Add reaction' : 'Reaction ' + (rx.row_index + 1)) + (rx.line_number ? ' <span class="muted" style="font-weight:400;font-size:12px">CSV line ' + rx.line_number + '</span>' : '') + '</h4>' +
        '<div class="sbgn-reaction-eq">' + xesc(rx.substrate || '∅') + ' → ' + xesc(rx.products || '∅') + (rx.modifiers ? ' <span class="muted">(' + xesc(rx.modifiers) + ')</span>' : '') + '</div>' +
        '<div id="sbgnRxForm">' +
        fld('Substrate species', 'sbrSubstrate', rx.substrate, 'sbgnSpeciesList') +
        fld('Products', 'sbrProducts', rx.products, 'sbgnSpeciesList') +
        fld('Kinetic law', 'sbrLaw', rx.kinetic_law, 'sbgnLawList') +
        fld('Modifiers', 'sbrModifiers', rx.modifiers, 'sbgnSpeciesList') +
        fld('Parameters (space-separated)', 'sbrParams', rx.parameters, 'sbgnParamList') +
        (editing ? '<div class="btn-row"><button type="button" class="small primary" id="sbrSaveReaction">' + (isAdd ? 'Add reaction' : 'Save reaction changes') + '</button>' +
          (!isAdd ? '<button type="button" class="small danger-ghost" id="sbrDeleteReaction">Delete reaction</button>' : '<button type="button" class="small" id="sbrCancelAdd">Cancel</button>') + '</div>' : '') +
        '</div></div>';
      if (!isAdd) {
        html += '<div class="ui-inspector-section"><h4>Rate law definition</h4>';
        if (!lawName) html += '<p class="muted" style="font-size:12.5px">No kinetic law selected.</p>';
        else {
          html += (editing ? '<label class="field"><span class="lbl">' + esc(lawName) + ' (' + esc(lawModule || 'module') + ')</span><textarea id="sbrLawDef" class="callback-textarea" rows="3">' + xesc(lawDef || '') + '</textarea></label><div class="btn-row"><button type="button" class="small" id="sbrSaveLaw">Save rate law</button></div>'
            : '<pre class="sbgn-kinetic-law">' + xesc(lawName) + ' = ' + xesc(lawDef || '(definition not found)') + '</pre>');
          if (rx.law_source_module) html += '<p class="muted" style="font-size:11.5px">Defined in module ' + xesc(rx.law_source_module) + '</p>';
        }
        html += '</div>';
        html += '<div class="ui-inspector-section"><h4>Parameters</h4>';
        if (!paramRows.length) html += '<p class="muted" style="font-size:12.5px">No parameters in this reaction row.</p>';
        else {
          paramRows.forEach((p, pi) => {
            html += '<div class="sbgn-param-row" data-param-name="' + xesc(p.name) + '" data-param-idx="' + pi + '">' +
              '<span class="sbgn-param-name">' + xesc(p.name) + '</span>';
            if (editing) {
              html += '<input type="number" step="any" class="sbr-param-value" value="' + xesc(p.found ? p.value : '1') + '" style="width:100px" aria-label="Value for ' + xesc(p.name) + '">' +
                '<input type="text" class="sbr-param-dist" value="' + xesc(p.found ? p.distribute : '0') + '" style="width:44px" title="distribute (0/1)" aria-label="Distribute for ' + xesc(p.name) + '">' +
                '<button type="button" class="small sbr-param-save" data-param-idx="' + pi + '" data-param-found="' + (p.found ? '1' : '0') + '">' + (p.found ? 'Save' : 'Add parameter') + '</button>';
            } else {
              html += '<span>' + (p.found ? esc(p.value) + ' <small class="muted">distribute=' + esc(p.distribute) + '</small>' : '<em class="muted">not in module parameters</em>') + '</span>';
            }
            html += '</div>';
          });
        }
        html += '</div>';
        html += '<details class="ui-details" style="margin-top:8px"><summary>Raw reaction row</summary><pre class="code-view" style="margin-top:6px;font-size:12px">' + xesc(rx.raw || '') + '</pre></details>';
      }
      inspector.innerHTML = html;
      wireReactionHandlers(rx, isAdd, paramRows, lawName, lawModule);
    }

    function wireReactionHandlers(rx, isAdd, paramRows, lawName, lawModule) {
      const g = state.moduleGraph;
      if (state.mode !== 'edit') return;
      const saveRxBtn = $('#sbrSaveReaction', inspector);
      if (saveRxBtn) saveRxBtn.addEventListener('click', async () => {
        const fields = {
          Substrate: ($('#sbrSubstrate', inspector) || {}).value || '',
          Products: ($('#sbrProducts', inspector) || {}).value || '',
          'Kinetic Law': ($('#sbrLaw', inspector) || {}).value || '',
          Modifiers: ($('#sbrModifiers', inspector) || {}).value || '',
          Parameters: ($('#sbrParams', inspector) || {}).value || ''
        };
        try {
          if (isAdd) {
            const res = await draftEdit({ action: 'add_reaction', module: state.currentModule, reaction: fields });
            if (res && res.edit && res.edit.row) {
              const newRow = res.edit.row.row_index;
              applyModuleGraphResponse(res);
              selectReaction(newRow, true);
            }
          } else {
            const res = await draftEdit({ action: 'update_reaction', module: state.currentModule, row_index: rx.row_index, fields });
            applyModuleGraphResponse(res);
            selectReaction(rx.row_index, false);
          }
          setSvgStatus('Reaction saved in draft.', 'success');
        } catch (err) { setSvgStatus('Could not save reaction: ' + (err && err.message ? err.message : err), 'error'); }
      });
      const delRx = $('#sbrDeleteReaction', inspector);
      if (delRx) delRx.addEventListener('click', async () => {
        if (!window.confirm('Delete this reaction from the draft model?')) return;
        try {
          const res = await draftEdit({ action: 'delete_reaction', module: state.currentModule, row_index: rx.row_index });
          applyModuleGraphResponse(res);
          renderModuleInspector();
          setSvgStatus('Reaction deleted from draft.', 'success');
        } catch (err) { setSvgStatus('Could not delete reaction: ' + (err && err.message ? err.message : err), 'error'); }
      });
      const cancelAdd = $('#sbrCancelAdd', inspector);
      if (cancelAdd) cancelAdd.addEventListener('click', () => { renderModuleInspector(); });
      const saveLaw = $('#sbrSaveLaw', inspector);
      if (saveLaw) saveLaw.addEventListener('click', async () => {
        const def = ($('#sbrLawDef', inspector) || {}).value || '';
        try {
          const res = await draftEdit({ action: 'update_rate_law', module: lawModule || state.currentModule, name: lawName, definition: def });
          applyModuleGraphResponse(res, true);
          selectReaction(rx.row_index, false);
          setSvgStatus('Rate law updated in draft.', 'success');
        } catch (err) { setSvgStatus('Could not update rate law: ' + (err && err.message ? err.message : err), 'error'); }
      });
      $$('.sbr-param-save', inspector).forEach(btn => btn.addEventListener('click', async () => {
        const pi = Number(btn.getAttribute('data-param-idx'));
        const p = paramRows[pi];
        const rowEl = btn.closest('.sbgn-param-row');
        const val = ($('.sbr-param-value', rowEl) || {}).value;
        const dist = ($('.sbr-param-dist', rowEl) || {}).value;
        if (!p) return;
        try {
          const action = btn.getAttribute('data-param-found') === '1' ? 'update_parameter' : 'add_parameter';
          const res = await draftEdit({ action, module: state.currentModule, name: p.name, value: val, distribute: dist });
          applyModuleGraphResponse(res, true);
          selectReaction(rx.row_index, false);
          setSvgStatus('Parameter ' + p.name + ' saved in draft.', 'success');
        } catch (err) { setSvgStatus('Could not save parameter: ' + (err && err.message ? err.message : err), 'error'); }
      }));
    }

    function selectReaction(rowIndex, scrollToInspector) {
      if (!state.moduleGraph) return;
      const rx = findReaction(rowIndex);
      if (!rx) return;
      markSelectedSvg({ reactionRow: rx.row_index });
      renderReactionInspector(rx.row_index, false);
      if (scrollToInspector) { try { inspector.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { /* ignore */ } }
    }
    function markSelectedSvg(sel) {
      const svg = stage.querySelector('#sbgnSvg');
      if (!svg) return;
      svg.querySelectorAll('.selected').forEach(e => e.classList.remove('selected'));
      if (sel && sel.reactionRow !== undefined) {
        svg.querySelectorAll('[data-reaction-row="' + sel.reactionRow + '"]').forEach(e => e.classList.add('selected'));
      } else if (sel && sel.species) {
        svg.querySelectorAll('[data-species="' + (window.CSS && CSS.escape ? CSS.escape(sel.species) : sel.species) + '"]').forEach(e => e.classList.add('selected'));
      }
    }

    function showAddReactionForm() {
      if (state.mode !== 'edit') return;
      if (!state.currentModule || !state.moduleGraph) { setSvgStatus('Open a module first, then click “+ Add reaction”.', 'info'); return; }
      renderReactionInspector(-1, true);
    }

    /* ---------------- callbacks ---------------- */
    function callbacksObject() {
      const ov = (state.overview && (state.overview.overview || state.overview)) || {};
      const co = ov.callbacks || {};
      return co.callbacks || state.callbacksDraft || {};
    }
    function renderCallbacksInspector() {
      state.callbacksOpen = true;
      const cb = state.callbacksDraft || callbacksObject();
      const editing = state.mode === 'edit';
      const s = cb.switch || {}, d = cb.division || {}, de = cb.death || {};
      function ta(label, id, val) {
        return '<label class="field" style="margin-top:10px"><span class="lbl">' + esc(label) + '</span><textarea id="' + id + '" class="callback-textarea" rows="3"' + (editing ? '' : ' readonly') + '>' + xesc(val || '') + '</textarea></label>';
      }
      inspector.innerHTML =
        '<div class="ui-inspector-section"><h4>Model callbacks</h4>' +
        '<p class="muted" style="font-size:12.5px">Callbacks link switch, division and death events to multiscale/spatial cell fate. ' + (editing ? 'Edit below and save them to the draft model.' : 'Switch to Edit mode to modify callbacks.') + '</p>' +
        ta('Rb / ribosome switch condition', 'sbcSwitchCond', s.condition) +
        ta('Switch on up-crossing (affect!)', 'sbcSwitchUp', s.affect_up) +
        ta('Switch on down-crossing (affectNeg!)', 'sbcSwitchDown', s.affect_down) +
        ta('Cell division condition (conditionCdh)', 'sbcDivCond', d.condition) +
        ta('Cell division affect (affectCdh!)', 'sbcDivAffect', d.affect) +
        (editing ? ta('Steady-state division affect (affectCdhNoNewCells!, optional)', 'sbcDivSteady', d.affect_no_new_cells) : '') +
        ta('Cell death condition (conditionCPARP)', 'sbcDeathCond', de.condition) +
        ta('Cell death affect (affectCPARP!)', 'sbcDeathAffect', de.affect) +
        (cb.extra_deaths && cb.extra_deaths.length ? '<p class="muted" style="font-size:12.5px;margin-top:8px"><strong>Additional death callbacks:</strong> ' + esc(cb.extra_deaths.map(x => (x.name || '') + ': ' + (x.condition || '')).join('; ')) + '</p>' : '') +
        (editing ? '<div class="btn-row"><button type="button" class="small primary" id="sbcSaveCallbacks">Save callbacks to draft</button><button type="button" class="small" id="sbcCloseCallbacks">Close</button></div>' : '<div class="btn-row"><button type="button" class="small" id="sbcCloseCallbacks">Close</button></div>') +
        '<div id="sbcStatus" class="status-box" style="display:none"></div></div>';
      const close = $('#sbcCloseCallbacks', inspector);
      if (close) close.addEventListener('click', () => { state.callbacksOpen = false; if (state.currentModule) renderModuleInspector(); else renderOverviewInspector(); });
      const save = $('#sbcSaveCallbacks', inspector);
      if (save) save.addEventListener('click', async () => {
        try {
          const newCb = {
            switch: { condition: ($('#sbcSwitchCond', inspector) || {}).value || '', affect_up: ($('#sbcSwitchUp', inspector) || {}).value || '', affect_down: ($('#sbcSwitchDown', inspector) || {}).value || '' },
            division: { condition: ($('#sbcDivCond', inspector) || {}).value || '', affect: ($('#sbcDivAffect', inspector) || {}).value || '' },
            death: { condition: ($('#sbcDeathCond', inspector) || {}).value || '', affect: ($('#sbcDeathAffect', inspector) || {}).value || '' }
          };
          const steady = ($('#sbcDivSteady', inspector) || {}).value;
          if (steady && steady.trim()) newCb.division.affect_no_new_cells = steady;
          if (cb.extra_deaths && cb.extra_deaths.length) newCb.extra_deaths = cb.extra_deaths;
          // validate/normalize through server draft.
          const res = await draftEdit({ action: 'update_callbacks', callbacks: newCb });
          state.callbacksDraft = (res.edit && res.edit.callbacks) || newCb;
          if (state.overview && res.overview) state.overview = res.overview;
          renderCallbacksInspector();
          setSvgStatus('Callbacks saved in draft.', 'success');
          const ns = $('#sbcStatus', inspector); if (ns) setStatus(ns, 'Callbacks saved in draft.', 'success');
        } catch (err) {
          const ns = $('#sbcStatus', inspector) || statusEl;
          setStatus(ns, 'Could not save callbacks: ' + (err && err.message ? err.message : err), 'error');
        }
      });
    }
    el('#sbgnCallbacksBtn').addEventListener('click', () => { renderCallbacksInspector(); });

    /* ---------------- edit/draft helpers ---------------- */
    async function draftEdit(body) {
      if (!state.draftId) throw new Error('No editing draft is open');
      const res = await fetchJSON('/api/drafts/' + encodeURIComponent(state.draftId) + '/edit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      state.dirty++;
      updateToolbar();
      return res;
    }
    function applyModuleGraphResponse(res, keepInspector) {
      if (res && res.module_graph && state.currentModule) {
        state.moduleGraph = res.module_graph;
        state.moduleCache[state.currentModule] = res.module_graph;
        layoutAndRenderModule(res.module_graph);
        updateToolbar();
        if (!keepInspector) renderModuleInspector();
      }
    }
    function showSaveModal() {
      const baseName = (state.baseManifest && state.baseManifest.name) || (state.overviewModel && state.overviewModel.name) || state.modelId;
      const wrap = el('#sbgnModalWrap');
      wrap.innerHTML = '<div class="ui-drawer-backdrop open" id="sbgnModalBackdrop"></div>' +
        '<div class="ui-modal open" role="dialog" aria-modal="true" aria-label="Save as new model"><h2>Save as new model</h2>' +
        '<p class="muted" style="font-size:13px">Saving always creates a new custom model; the original model is unchanged.</p>' +
        '<label class="field"><span class="lbl">New model name</span><input type="text" id="sbgnNewModelName" value="' + xesc(baseName + ' (edited)') + '"></label>' +
        '<div id="sbgnSaveStatus" class="status-box" style="display:none"></div>' +
        '<div class="btn-row"><button type="button" class="primary" id="sbgnConfirmSaveBtn">Save model</button><button type="button" id="sbgnCancelSaveBtn">Cancel</button></div></div>';
      const close = () => { wrap.innerHTML = ''; };
      $('#sbgnCancelSaveBtn', wrap).addEventListener('click', close);
      $('#sbgnModalBackdrop', wrap).addEventListener('click', close);
      const btn = $('#sbgnConfirmSaveBtn', wrap);
      btn.addEventListener('click', async () => {
        const name = String(($('#sbgnNewModelName', wrap) || {}).value || '').trim();
        const st = $('#sbgnSaveStatus', wrap);
        if (!name) { setStatus(st, 'Model name is required.', 'error'); return; }
        btn.disabled = true;
        try {
          const res = await fetch('/api/drafts/' + encodeURIComponent(state.draftId) + '/save', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
          });
          let data = null; try { data = await res.json(); } catch (e) { data = null; }
          if (!res.ok) {
            const errs = data && data.validation ? data.validation.map(e => e.message || JSON.stringify(e)).join('; ') : ((data && data.error) || ('HTTP ' + res.status));
            setStatus(st, 'Validation errors: ' + errs, 'error');
            btn.disabled = false;
            return;
          }
          close();
          state.mode = 'view'; state.modelId = data.id; state.draftId = null; state.dirty = 0; state.baseManifest = data;
          state.overview = null; state.overviewModel = null; state.moduleCache = {}; state.callbacksDraft = null;
          updateToolbar();
          await loadOverview();
          setSvgStatus('Saved new model "' + (data.name || data.id) + '".', 'success');
          if (typeof state.opts.onSaved === 'function') { try { state.opts.onSaved(data); } catch (e) { /* ignore */ } }
        } catch (err) {
          setStatus(st, 'Could not save model: ' + (err && err.message ? err.message : err), 'error');
          btn.disabled = false;
        }
      });
    }
    el('#sbgnSaveBtn').addEventListener('click', showSaveModal);
    el('#sbgnDiscardBtn').addEventListener('click', async () => {
      if (state.draftId) { try { await fetch('/api/drafts/' + encodeURIComponent(state.draftId), { method: 'DELETE' }); } catch (e) { /* ignore */ } }
      state.draftId = null; state.dirty = 0; state.moduleCache = {}; state.callbacksDraft = null; state.currentModule = null; state.moduleGraph = null;
      setSvgStatus('Draft discarded.', 'info');
      await loadOverview();
    });

    /* ---------------- canvas event delegation ---------------- */
    function wireCanvasBasics() {
      const svg = stage.querySelector('#sbgnSvg');
      if (!svg) return;
      svg.addEventListener('click', e => {
        const t = e.target;
        const overviewLink = t.closest('[data-sbgn-overview]');
        if (overviewLink) { e.preventDefault(); renderOverview(); return; }
        const conn = t.closest('[data-conn-idx]');
        if (conn) {
          const ov = (state.overview && (state.overview.overview || state.overview)) || {};
          const c = (ov.connections || ov.module_edges || [])[Number(conn.getAttribute('data-conn-idx'))];
          if (c) renderConnectionInspector(c);
          return;
        }
        const inputG = t.closest('[data-input-idx]');
        if (inputG) {
          const ov = (state.overview && (state.overview.overview || state.overview)) || {};
          const ie = (ov.input_entries || [])[Number(inputG.getAttribute('data-input-idx'))];
          if (ie) { markSelectedSvg({}); renderInputInspector(ie); }
          return;
        }
        const modG = t.closest('[data-module]');
        if (modG) {
          const name = modG.getAttribute('data-module');
          if (name) { openModule(name); return; }
        }
        const fateG = t.closest('[data-species]');
        if (fateG && !state.currentModule) {
          const spName = fateG.getAttribute('data-species');
          if (spName) { markSelectedSvg({ species: spName }); renderSpeciesInspector(spName, ''); }
          return;
        }
        const rxEl = t.closest('[data-reaction-row]');
        if (rxEl) {
          const row = parseInt(rxEl.getAttribute('data-reaction-row'), 10);
          if (Number.isFinite(row)) selectReaction(row, true);
          return;
        }
        const spEl = t.closest('[data-species]');
        if (spEl) {
          const spName = spEl.getAttribute('data-species');
          if (spName) { markSelectedSvg({ species: spName }); renderSpeciesInspector(spName, state.currentModule || ''); }
        }
      });
      svg.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          const target = e.target.closest('[data-module],[data-reaction-row],[data-species],[data-input-idx]');
          if (target) { e.preventDefault(); target.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
        }
      });
      // wheel zoom
      svg.addEventListener('wheel', e => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12);
      }, { passive: false });
    }
    function renderConnectionInspector(c) {
      const ev = c.evidence || [];
      inspector.innerHTML = '<div class="ui-inspector-section"><h4>Module connection</h4>' +
        '<p><strong>' + xesc(c.source) + ' ↔ ' + xesc(c.target) + '</strong></p>' +
        '<p class="muted" style="font-size:12.5px">' + esc(c.evidence_count || ev.length || 0) + ' linking/shared species interaction' + ((c.evidence_count || ev.length || 0) === 1 ? '' : 's') + '</p>' +
        (c.shared_species && c.shared_species.length ? '<p class="muted" style="font-size:12.5px">Shared species: ' + esc(c.shared_species.join(', ')) + '</p>' : '') +
        (ev.length ? '<h4>Example linking reactions</h4><ul class="sbgn-param-list">' + ev.map(x => '<li><span>' + esc((x.substrate || '∅') + ' → ' + (x.products || '∅')) + '</span><span>' + esc(x.kinetic_law || '') + '</span></li>').join('') + '</ul>' : '') +
        '</div>';
    }

    /* ---------------- load / init ---------------- */
    async function loadOverview() {
      setSvgStatus('Loading model diagram…', 'info');
      try {
        if (state.mode === 'edit') {
          if (!state.draftId) {
            const res = await fetchJSON('/api/models/' + encodeURIComponent(state.modelId) + '/drafts', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
            });
            state.draftId = res.draft_id;
            state.baseManifest = res.base_manifest || null;
            state.overview = { overview: res.overview && (res.overview.overview || res.overview), model: (res.overview && res.overview.overview && res.overview.overview.model) || res.overview && res.overview.model || { id: state.modelId, name: state.modelId } };
            if (res.base_manifest) state.baseManifest = res.base_manifest;
          } else {
            const res = await fetchJSON('/api/drafts/' + encodeURIComponent(state.draftId) + '/graph');
            state.overview = res;
          }
        } else {
          const res = await fetchJSON('/api/models/' + encodeURIComponent(state.modelId) + '/graph');
          state.overview = res;
        }
        const ov = state.overview.overview || state.overview;
        state.overviewModel = ov.model || (state.overview && state.overview.model) || state.overviewModel;
        state.currentModule = null; state.moduleGraph = null; state.callbacksDraft = null;
        renderOverview();
        setSvgStatus('', '');
      } catch (err) {
        setSvgStatus('Could not load model graph: ' + (err && err.message ? err.message : err), 'error');
        stage.innerHTML = '<p class="error-text">Model graph unavailable.</p>';
      }
    }
    el('#sbgnCrumb').addEventListener('click', e => {
      const a = e.target.closest('[data-sbgn-overview]');
      if (a) { e.preventDefault(); renderOverview(); }
    });
    el('#sbgnAddReactionBtn').addEventListener('click', showAddReactionForm);

    const api = {
      reload: loadOverview,
      getDraftId: () => state.draftId
    };
    loadOverview();
    return api;
  }

  window.initModelDiagram = function (host, opts) {
    if (!host) return null;
    return createDiagram(host, opts || {});
  };

  window.initResultsModelGraph = function (host, slug, opts) {
    if (!host) return null;
    host.innerHTML = '<p class="muted">Loading model diagram…</p>';
    return (async () => {
      try {
        const res = await fetchJSON('/api/runs/' + encodeURIComponent(slug) + '/modelgraph');
        host.innerHTML = '<p class="muted" style="font-size:12.5px">Model: <strong>' + esc((res.model_name || res.model_id || 'TF7 combined')) + '</strong>' + (res.fallback_default ? ' (original model unavailable; showing default)' : '') + '. Click a module to open its reaction map; click a species node to plot its mean ± SD time course.</p><div id="runGraphHost"></div>';
        const inner = host.querySelector('#runGraphHost');
        return createDiagram(inner, Object.assign({}, opts || {}, { mode: 'view', modelId: res.model_id || 'tf7-combined', slug: slug, overviewData: res }));
      } catch (err) {
        host.innerHTML = '<p class="muted">Model diagram unavailable: ' + esc(err && err.message ? err.message : err) + '</p>';
        return null;
      }
    })();
  };
})();
