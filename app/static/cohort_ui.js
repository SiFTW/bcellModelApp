/* Cohort workflow UI: dataset upload/mapping builder + cohort result analysis (KM, stratification, Cox regression). */
(function () {
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  function esc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }
  function fmt(v, d) {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    if (Math.abs(n) >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: d === undefined ? 1 : d });
    if (Math.abs(n) >= 100) return n.toFixed(d === undefined ? 1 : d);
    if (Math.abs(n) >= 1) return n.toFixed(d === undefined ? 2 : d);
    return n.toPrecision(d === undefined ? 3 : d);
  }
  function fmtP(p) {
    if (p === null || p === undefined) return '—';
    const n = Number(p);
    if (!Number.isFinite(n)) return '—';
    if (n < 0.001) return n.toExponential(2);
    return n.toFixed(4);
  }
  function fmtBytes(b) {
    if (b === null || b === undefined || b === '') return '—';
    const n = Number(b);
    if (!Number.isFinite(n)) return '—';
    if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + ' TB';
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return Math.round(n) + ' B';
  }
  window.fmtBytes = fmtBytes;
  function statusEl(host, text, kind) {
    if (!host) return;
    host.className = 'status-box' + (kind ? ' ' + kind : '');
    host.textContent = text || '';
    host.style.display = text ? '' : 'none';
  }
  async function fetchJSON(url, opts) {
    const res = await fetch(url, opts);
    if (!res.ok) {
      let msg = '';
      try { msg = await res.text(); } catch (e) { /* ignore */ }
      let parsed = null;
      try { parsed = JSON.parse(msg); } catch (e) { /* ignore */ }
      const err = new Error((parsed && parsed.error) || msg || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = parsed;
      throw err;
    }
    return await res.json();
  }

  /* ---------------------------------------------------------------------
   * Admin password modal + verify (used by Results page)
   * --------------------------------------------------------------------- */
  window.askAdminPassword = function (title, message) {
    return new Promise(resolve => {
      const old = $('#cohortAdminModal');
      if (old) old.remove();
      const wrap = document.createElement('div');
      wrap.id = 'cohortAdminModal';
      wrap.className = 'cohort-modal-backdrop';
      wrap.innerHTML = '<div class="cohort-modal" role="dialog" aria-modal="true" aria-labelledby="cohortAdminTitle">' +
        '<h3 id="cohortAdminTitle">' + esc(title || 'Admin password required') + '</h3>' +
        '<p class="muted" style="font-size:13px">' + esc(message || 'Enter the admin password to manage result deletion.') + '</p>' +
        '<label class="field"><span class="lbl">Admin password</span><input type="password" id="cohortAdminPw" autocomplete="off" placeholder="Password"></label>' +
        '<div class="cohort-modal-error error-text" id="cohortAdminErr"></div>' +
        '<div class="btn-row" style="justify-content:flex-end"><button type="button" id="cohortAdminCancel">Cancel</button><button type="button" class="primary" id="cohortAdminOk">Continue</button></div></div>';
      document.body.appendChild(wrap);
      const inp = $('#cohortAdminPw', wrap);
      const err = $('#cohortAdminErr', wrap);
      const done = val => { wrap.remove(); resolve(val); };
      $('#cohortAdminCancel', wrap).addEventListener('click', () => done(null));
      wrap.addEventListener('click', e => { if (e.target === wrap) done(null); });
      const ok = async () => {
        const pw = inp.value || '';
        if (!pw) { err.textContent = 'Password is required.'; inp.focus(); return; }
        const btn = $('#cohortAdminOk', wrap);
        btn.disabled = true;
        err.textContent = '';
        try {
          await fetchJSON('/api/admin/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
          done(pw);
        } catch (e) {
          err.textContent = (e && e.message) || 'Invalid password';
          btn.disabled = false;
          inp.select();
        }
      };
      $('#cohortAdminOk', wrap).addEventListener('click', ok);
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } else if (e.key === 'Escape') done(null); });
      setTimeout(() => inp.focus(), 30);
    });
  };

  /* ---------------------------------------------------------------------
   * New run builder: cohort dataset panel
   * --------------------------------------------------------------------- */
  window.initCohortBuilder = function (host, opts) {
    opts = opts || {};
    const state = {
      datasetId: null,
      dataset: null,
      table: [],
      defaultTable: [],
      params: [],
      datasets: [],
      dirty: false,
      filter: '',
      unassignedLimit: 300,
      unassigned: [],
      unassignedTotal: 0,
      busy: false,
      initialized: false,
      tableFilter: ''
    };
    host.innerHTML =
      '<div class="cohort-builder">' +
        '<div class="cohort-grid-top">' +
          '<div class="cohort-upload-card">' +
            '<h3>1. cBioPortal dataset</h3>' +
            '<p class="muted" style="font-size:12.5px">Upload a cBioPortal study archive (<code>.tar.gz</code>/<code>.tgz</code>, e.g. <code>dlbcl_dfci_2018.tar.gz</code>). The archive is unpacked on the server: mutations, structural variants, optional CNA matrix and clinical patient/sample annotations are paired by patient and unique sample ID.</p>' +
            '<div class="cohort-upload-row">' +
              '<label class="field grow"><span class="lbl">Upload .tar.gz</span><input type="file" id="cohortFile" accept=".tar.gz,.tgz,.tar,application/gzip,application/x-tar"></label>' +
              '<button type="button" id="cohortUploadBtn" class="primary">Upload &amp; unpack</button>' +
            '</div>' +
            '<div class="cohort-upload-row">' +
              '<label class="field grow"><span class="lbl">Or use an uploaded dataset</span><select id="cohortDatasetSelect"><option value="">(loading…)</option></select></label>' +
              '<button type="button" id="cohortUseExistingBtn">Load dataset</button>' +
            '</div>' +
            '<div id="cohortUploadStatus" class="status-box" style="display:none"></div>' +
          '</div>' +
          '<div class="cohort-oncokb-card">' +
            '<h3>2. OncoKB filtering <span class="muted" style="font-weight:400;font-size:12px">optional</span></h3>' +
            '<p class="muted" style="font-size:12.5px">Optionally annotate protein-changing variants with OncoKB and keep only Oncogenic / Likely Oncogenic variants. An OncoKB API key is required and is used only for this request (never stored). Without OncoKB, GOF/LOF is inferred with a transparent local heuristic.</p>' +
            '<div class="cohort-oncokb-row">' +
              '<label class="inline-check"><input type="checkbox" id="cohortOncoEnabled"> Use OncoKB filtering</label>' +
              '<label class="field grow hidden-section" id="cohortOncoKeyWrap"><span class="lbl">OncoKB API key</span><input type="password" id="cohortOncoKey" autocomplete="off" placeholder="Enter API key"></label>' +
            '</div>' +
            '<div class="cohort-oncokb-row hidden-section" id="cohortOncoOpts">' +
              '<label class="field"><span class="lbl">Annotate variants in</span><select id="cohortOncoScope"><option value="mapped" selected>Genes present in muts2params table (recommended)</option><option value="all">All coding variants</option></select></label>' +
              '<div class="btn-row" style="margin:0"><button type="button" id="cohortOncoApply" class="primary">Annotate &amp; apply filter</button><button type="button" id="cohortOncoDisable">Remove filter</button></div>' +
            '</div>' +
            '<div id="cohortOncoStatus" class="status-box" style="display:none"></div>' +
          '</div>' +
        '</div>' +
        '<div id="cohortDatasetSummary" class="cohort-dataset-summary hidden-section"></div>' +
        '<div id="cohortMappingArea" class="hidden-section">' +
          '<div class="cohort-section-head"><h3>3. muts2params table <span id="cohortTableSummary" class="muted" style="font-weight:400;font-size:12.5px"></span></h3>' +
            '<div class="btn-row" style="margin:0"><input type="search" id="cohortTableFilter" placeholder="Filter table (gene, alteration, parameter)…" style="min-width:260px">' +
            '<button type="button" id="cohortAddRowBtn">+ Add mapping row</button>' +
            '<button type="button" id="cohortResetTableBtn">Reset to Norris table</button>' +
            '<button type="button" id="cohortSaveTableBtn" class="primary">Save mappings</button></div></div>' +
          '<p class="muted" style="font-size:12.5px">Defaults to the Norris et al. <code>muts2Params</code> table (263 rows; source: SiFTW/norrisEtAl Figure 3). Edit values directly or add rows. Gene, alteration, parameter and amount are autocomplete-enabled text inputs; parameter names match the model parameter list. A mapped parameter of <code>0</code> marks the variant as neutral (explicitly unassigned vs. no effect).</p>' +
          '<div id="cohortTableStatus" class="status-box" style="display:none"></div>' +
          '<div class="cohort-table-wrap"><table class="data cohort-mapping-table" id="cohortMappingTable"><thead><tr><th>Type</th><th>Gene</th><th>Alteration</th><th>Parameter (autocomplete)</th><th class="num">Amount</th><th>Effect</th><th>Source</th><th></th></tr></thead><tbody id="cohortMappingBody"></tbody></table></div>' +
          '<datalist id="cohortParamList"></datalist><datalist id="cohortGeneList"></datalist><datalist id="cohortAlterationList"></datalist><datalist id="cohortTypeList"><option value="MISSENSE"></option><option value="TRUNC"></option><option value="SPLICE"></option><option value="INFRAME"></option><option value="CNA"></option><option value="FUSION"></option><option value="STRUCVAR"></option></datalist>' +
          '<div class="cohort-section-head" style="margin-top:18px"><h3>Unassigned mutations <span id="cohortUnassignedSummary" class="muted" style="font-weight:400;font-size:12.5px"></span></h3></div>' +
          '<p class="muted" style="font-size:12.5px">Variants not mapped by the table, ordered by dataset frequency (number of patients carrying the variant, then rows) so the most common mutations are assigned first. Click <strong>Assign</strong> to add a prefilled row to the table, enter a parameter and amount, then save mappings.</p>' +
          '<div class="cohort-table-wrap"><table class="data cohort-unassigned-table"><thead><tr><th>Gene</th><th>Alteration</th><th>Type</th><th class="num">Patients</th><th class="num">Rows</th><th>Inferred effect</th><th>OncoKB</th><th></th></tr></thead><tbody id="cohortUnassignedBody"></tbody></table></div>' +
          '<div class="btn-row"><button type="button" id="cohortLoadMoreUnassigned">Load more unassigned</button><span id="cohortUnassignedCount" class="muted"></span></div>' +
        '</div>' +
        '<div id="cohortPatientPreview" class="hidden-section"></div>' +
      '</div>';

    const uploadStatus = $('#cohortUploadStatus', host);
    const oncoStatus = $('#cohortOncoStatus', host);
    const tableStatus = $('#cohortTableStatus', host);
    const mappingBody = $('#cohortMappingBody', host);
    const unassignedBody = $('#cohortUnassignedBody', host);
    const datasetSelect = $('#cohortDatasetSelect', host);
    const fileInput = $('#cohortFile', host);
    const saveBtn = $('#cohortSaveTableBtn', host);
    const loadMoreBtn = $('#cohortLoadMoreUnassigned', host);

    function paramDatalistOptions() {
      const seen = new Set();
      const out = [];
      state.params.forEach(p => {
        const n = typeof p === 'string' ? p : (p && p.name ? String(p.name) : '');
        if (n && !seen.has(n)) { seen.add(n); out.push(n); }
      });
      state.defaultTable.forEach(r => {
        if (r && r.parameter && r.parameter !== '0' && !seen.has(r.parameter)) { seen.add(r.parameter); out.push(r.parameter); }
      });
      state.table.forEach(r => {
        if (r && r.parameter && r.parameter !== '0' && !seen.has(r.parameter)) { seen.add(r.parameter); out.push(r.parameter); }
      });
      return out;
    }
    function geneDatalistOptions() {
      const seen = new Set();
      const out = [];
      const add = g => { const s = String(g || '').trim(); if (s && !seen.has(s)) { seen.add(s); out.push(s); } };
      (state.dataset && state.dataset.stats ? [] : []);
      state.defaultTable.forEach(r => add(r.gene));
      state.table.forEach(r => add(r.gene));
      ((state.dataset && state.dataset.variants_summary && state.dataset.variants_summary.top_mutations) || []).forEach(v => add(v.gene));
      ((state.dataset && state.dataset.unassigned) || []).forEach(v => add(v.gene));
      return out;
    }
    function refreshDatalists() {
      const pl = $('#cohortParamList', host);
      if (pl) pl.innerHTML = paramDatalistOptions().map(n => '<option value="' + esc(n) + '"></option>').join('');
      const gl = $('#cohortGeneList', host);
      if (gl) gl.innerHTML = geneDatalistOptions().map(n => '<option value="' + esc(n) + '"></option>').join('');
      const al = $('#cohortAlterationList', host);
      if (al) {
        const seen = new Set(), vals = [];
        const addA = v => { const s = String(v || '').trim(); if (s && !seen.has(s)) { seen.add(s); vals.push(s); } };
        state.defaultTable.forEach(r => addA(r.alteration));
        state.table.forEach(r => addA(r.alteration));
        ((state.dataset && state.dataset.unassigned) || []).forEach(v => addA(v.alteration));
        ((state.dataset && state.dataset.variants_summary && state.dataset.variants_summary.top_mutations) || []).forEach(v => addA(v.alteration));
        al.innerHTML = vals.slice(0, 3000).map(n => '<option value="' + esc(n) + '"></option>').join('');
      }
    }
    function datasetCountLabel(ds) {
      if (!ds) return '';
      const st = ds.stats || {};
      return (st.n_patients || 0) + ' patients · ' + (st.n_samples || 0) + ' samples · ' +
        (st.functional_mutation_rows != null ? st.functional_mutation_rows : 0) + ' functional mutation rows · ' +
        (st.unique_variants || 0) + ' unique variants · ' + (st.n_genes || 0) + ' genes';
    }
    function renderDatasetSummary() {
      const box = $('#cohortDatasetSummary', host);
      const mapArea = $('#cohortMappingArea', host);
      const prev = $('#cohortPatientPreview', host);
      const ds = state.dataset;
      if (!ds) {
        box.classList.add('hidden-section');
        mapArea.classList.add('hidden-section');
        prev.classList.add('hidden-section');
        return;
      }
      box.classList.remove('hidden-section');
      mapArea.classList.remove('hidden-section');
      prev.classList.remove('hidden-section');
      const study = ds.study || {};
      const st = ds.stats || {};
      const ms = ds.muts2params || {};
      const ok = ds.oncokb || {};
      const metrics = (ds.clinical_metrics || []).map(m => esc(m.id) + ' (' + (m.n_valid || 0) + ' pts, ' + (m.n_events || 0) + ' events)').join(', ') || 'none detected';
      box.innerHTML =
        '<div class="cohort-summary-head"><h3>' + esc(study.name || ds.filename || ds.id) + '</h3>' +
        '<span class="muted">' + esc(study.citation || '') + (study.pmid ? ' · PMID ' + esc(study.pmid) : '') + '</span></div>' +
        '<div class="cohort-tiles">' +
          '<div class="cohort-tile"><span>Patients</span><strong>' + esc(st.n_patients || 0) + '</strong></div>' +
          '<div class="cohort-tile"><span>Samples</span><strong>' + esc(st.n_samples || 0) + '</strong></div>' +
          '<div class="cohort-tile"><span>Functional mutation rows</span><strong>' + esc(st.functional_mutation_rows || 0) + '</strong></div>' +
          '<div class="cohort-tile"><span>Unique variants</span><strong>' + esc(st.unique_variants || 0) + '</strong></div>' +
          '<div class="cohort-tile"><span>Structural variants</span><strong>' + esc(st.n_structural_variants || 0) + '</strong></div>' +
          '<div class="cohort-tile"><span>Assigned / unassigned</span><strong>' + esc(ms.assigned || 0) + ' / ' + esc(ms.unassigned || 0) + '</strong></div>' +
        '</div>' +
        '<p class="muted" style="font-size:12.5px;margin:8px 0 0">Detected survival metrics: ' + metrics + '. ' +
          'OncoKB: ' + (ok.active ? '<strong>filter active</strong>' : (ok.updated ? 'annotated, filter off' : 'not used')) +
          (ok.updated ? ' — ' + esc(ok.annotated || 0) + ' annotated, ' + esc(ok.kept || 0) + ' kept, ' + esc(ok.filtered || 0) + ' excluded.' : '') + '</p>';
      // OncoKB controls state
      const keyWrap = $('#cohortOncoKeyWrap', host), optsWrap = $('#cohortOncoOpts', host);
      if (keyWrap && optsWrap) {
        const en = $('#cohortOncoEnabled', host);
        const show = !!(en && en.checked);
        keyWrap.classList.toggle('hidden-section', !show);
        optsWrap.classList.toggle('hidden-section', !show);
      }
      // patient preview
      const patients = ds.patients || [];
      const metricDefs = ds.clinical_metrics || [];
      let phtml = '<div class="cohort-section-head" style="margin-top:18px"><h3>Patients / clinical annotations <span class="muted" style="font-weight:400;font-size:12.5px">' + patients.length + ' patients, paired by patient/sample identifier</span></h3></div>';
      phtml += '<div class="cohort-table-wrap"><table class="data"><thead><tr><th>Patient</th><th>Samples</th>' +
        metricDefs.map(m => '<th>' + esc(m.id) + ' months</th><th>' + esc(m.id) + ' status</th>').join('') +
        '<th class="num">Active variants</th><th class="num">Mapped params</th><th>Clinical fields</th></tr></thead><tbody>';
      patients.slice(0, 25).forEach(p => {
        const surv = p.survival || {};
        let row = '<tr><td><code>' + esc(p.patient_id) + '</code></td><td>' + esc((p.sample_ids || []).slice(0, 2).join(', ') || '—') + '</td>';
        metricDefs.forEach(m => {
          const sv = surv[m.id] || {};
          row += '<td class="num">' + esc(fmt(sv.time)) + '</td><td>' + (sv.event === 1 ? 'event' : (sv.event === 0 ? 'censored' : '—')) + '</td>';
        });
        const clinKeys = Object.keys(p.clinical || {}).slice(0, 4).map(k => k + '=' + p.clinical[k]).join('; ');
        const mutsTip = (p.assigned_mutations || []).slice(0, 12).map(m => m.gene + ' ' + m.alteration + ' → ' + m.parameter + ' ×' + m.amount).join('\n');
        row += '<td class="num" title="' + esc((p.assigned_mutations || []).length + ' assigned mutation mapping(s)') + '">' + esc(p.mutation_count || 0) + '</td><td class="num" title="' + esc(mutsTip) + '">' + esc(Object.keys(p.param_mods || {}).length) + '</td><td class="muted" style="font-size:11.5px">' + esc(clinKeys) + '</td></tr>';
        phtml += row;
      });
      phtml += '</tbody></table></div>';
      if (patients.length > 25) phtml += '<p class="muted" style="font-size:12px">Showing the first 25 of ' + patients.length + ' patients.</p>';
      prev.innerHTML = phtml;
    }
    function tableRowHtml(r, idx) {
      const eff = String((r.parameter || '').trim()) === '' || String(r.parameter || '').trim() === '0' ? 'neutral' :
        (Number(r.amount) > 1 ? 'GOF' : (Number(r.amount) < 1 ? 'LOF' : 'neutral'));
      return '<tr data-idx="' + idx + '">' +
        '<td><input class="cohort-cell-input" data-f="type" list="cohortTypeList" value="' + esc(r.type || '') + '" aria-label="Type" style="width:92px"></td>' +
        '<td><input class="cohort-cell-input" data-f="gene" list="cohortGeneList" value="' + esc(r.gene || '') + '" aria-label="Gene" style="width:92px"></td>' +
        '<td><input class="cohort-cell-input" data-f="alteration" list="cohortAlterationList" value="' + esc(r.alteration || '') + '" aria-label="Alteration" style="min-width:160px"></td>' +
        '<td><input class="cohort-cell-input" data-f="parameter" list="cohortParamList" value="' + esc(r.parameter || '') + '" aria-label="Parameter" autocomplete="off" spellcheck="false" style="min-width:210px"></td>' +
        '<td><input class="cohort-cell-input num" data-f="amount" type="number" step="any" value="' + esc(r.amount !== undefined && r.amount !== null ? r.amount : 1) + '" aria-label="Amount" style="width:80px"></td>' +
        '<td class="cohort-effect-cell">' + esc(eff) + '</td>' +
        '<td class="muted" style="font-size:11.5px">' + esc(r.source || 'custom') + '</td>' +
        '<td><button type="button" class="small danger-ghost cohort-del-row" data-idx="' + idx + '">Remove</button></td></tr>';
    }
    function renderTable() {
      const q = (state.tableFilter || '').trim().toLowerCase();
      const shown = [];
      state.table.forEach((r, idx) => {
        if (q) {
          const hay = [r.type, r.gene, r.alteration, r.parameter, r.amount, r.source].join(' ').toLowerCase();
          if (hay.indexOf(q) === -1) return;
        }
        shown.push([r, idx]);
      });
      mappingBody.innerHTML = shown.map(([r, idx]) => tableRowHtml(r, idx)).join('') ||
        '<tr><td colspan="8" class="muted">No rows match the filter.</td></tr>';
      const sum = $('#cohortTableSummary', host);
      if (sum) {
        const ms = (state.dataset && state.dataset.muts2params) || {};
        sum.textContent = '— ' + state.table.length + ' table rows' + (state.dirty ? ' (unsaved changes)' : '') +
          (ms.unassigned != null ? ' · ' + ms.assigned + ' assigned / ' + ms.unassigned + ' unassigned variants' : '');
      }
      saveBtn.textContent = state.dirty ? 'Save mappings *' : 'Save mappings';
      refreshDatalists();
    }
    function unassignedRowHtml(u) {
      const eff = u.inferred_effect || u.effect || 'unknown';
      const src = u.inferred_effect_source || u.effect_source || '';
      const ok = u.oncokb;
      const okTxt = ok ? ((ok.oncogenic || '—') + (ok.known_effect ? ' · ' + ok.known_effect : '') + (ok.kept === false ? ' · excluded' : '')) : '—';
      return '<tr>' +
        '<td><strong>' + esc(u.gene) + '</strong></td>' +
        '<td><code>' + esc(u.alteration) + '</code></td>' +
        '<td>' + esc(u.type) + '</td>' +
        '<td class="num">' + esc(u.n_patients) + '</td><td class="num">' + esc(u.n_rows) + '</td>' +
        '<td><span class="cohort-effect-badge effect-' + esc(String(eff).toLowerCase()) + '">' + esc(eff) + '</span> <span class="muted" style="font-size:11px">' + esc(src) + '</span></td>' +
        '<td style="font-size:11.5px">' + esc(okTxt) + '</td>' +
        '<td><button type="button" class="small cohort-assign-btn" data-vid="' + esc(u.key) + '">Assign</button></td></tr>';
    }
    function renderUnassigned() {
      const list = state.unassigned || [];
      unassignedBody.innerHTML = list.map(unassignedRowHtml).join('') ||
        '<tr><td colspan="8" class="muted">' + (state.dataset ? 'No unassigned mutations in the active dataset.' : 'Load a dataset to see unassigned mutations.') + '</td></tr>';
      const sum = $('#cohortUnassignedSummary', host);
      if (sum) sum.textContent = state.dataset ? '— showing ' + list.length + ' of ' + (state.unassignedTotal || list.length) + ' (frequency order, most common first)' : '';
      const cnt = $('#cohortUnassignedCount', host);
      if (cnt) cnt.textContent = state.dataset ? (list.length + ' of ' + (state.unassignedTotal || 0) + ' shown') : '';
      loadMoreBtn.classList.toggle('hidden-section', !(state.dataset && list.length < (state.unassignedTotal || 0)));
    }
    function findVariant(vid) {
      const pools = [state.unassigned || [], (state.dataset && state.dataset.unassigned) || []];
      for (const pool of pools) {
        const hit = pool.find(x => x && x.key === vid);
        if (hit) return hit;
      }
      return null;
    }
    mappingBody.addEventListener('input', e => {
      const inp = e.target.closest('input[data-f]');
      if (!inp) return;
      const tr = inp.closest('tr');
      const idx = Number(tr && tr.getAttribute('data-idx'));
      if (!Number.isFinite(idx) || !state.table[idx]) return;
      const field = inp.getAttribute('data-f');
      if (field === 'amount') {
        const raw = String(inp.value || '').trim();
        state.table[idx].amount = raw === '' ? '' : Number(raw);
      } else {
        state.table[idx][field] = inp.value;
      }
      state.dirty = true;
      const amtVal = Number(state.table[idx].amount);
      tr.querySelector('.cohort-effect-cell').textContent =
        (String(state.table[idx].parameter || '').trim() === '0' || String(state.table[idx].parameter || '').trim() === '') ? 'neutral' :
        (!Number.isFinite(amtVal) ? 'invalid' : (amtVal > 1 ? 'GOF' : (amtVal < 1 ? 'LOF' : 'neutral')));
      if (!state._dirtyBound) state._dirtyBound = true;
      const sum = $('#cohortTableSummary', host);
      if (sum) sum.textContent = '— ' + state.table.length + ' table rows (unsaved changes)';
      saveBtn.textContent = 'Save mappings *';
      refreshDatalists();
    });
    mappingBody.addEventListener('click', e => {
      const btn = e.target.closest('.cohort-del-row');
      if (!btn) return;
      const idx = Number(btn.getAttribute('data-idx'));
      if (!Number.isFinite(idx)) return;
      state.table.splice(idx, 1);
      state.dirty = true;
      renderTable();
    });
    $('#cohortAddRowBtn', host).addEventListener('click', () => {
      if (!state.datasetId) { statusEl(tableStatus, 'Upload or load a dataset before editing its muts2params table.', 'error'); return; }
      state.table.push({ type: 'MISSENSE', gene: '', alteration: '', parameter: '', amount: 1.5, source: 'custom', notes: '' });
      state.dirty = true;
      $('#cohortTableFilter', host).value = '';
      state.tableFilter = '';
      renderTable();
      const rows = $$('#cohortMappingBody tr');
      const last = rows[rows.length - 1];
      const inp = last && $('input[data-f="gene"]', last);
      if (inp) { inp.focus(); last.scrollIntoView({ block: 'nearest' }); }
    });
    $('#cohortTableFilter', host).addEventListener('input', e => {
      state.tableFilter = e.target.value || '';
      renderTable();
    });
    $('#cohortResetTableBtn', host).addEventListener('click', async () => {
      if (!state.datasetId) return;
      if (!confirm('Reset the muts2params table for this dataset to the default Norris et al. table? Unsaved edits will be lost.')) return;
      try {
        statusEl(tableStatus, 'Resetting table…', 'info');
        const pub = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(state.datasetId) + '/muts2params', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reset: true, unassigned_limit: state.unassignedLimit })
        });
        const tbl = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(state.datasetId) + '/muts2params');
        state.table = (tbl.rows || []).map(r => ({ type: r.type, gene: r.gene, alteration: r.alteration, parameter: r.parameter, amount: r.amount, source: r.source, notes: r.notes || '' }));
        state.dirty = false;
        state.dataset = pub;
        state.unassigned = pub.unassigned || [];
        state.unassignedTotal = pub.unassigned_total || 0;
        renderDatasetSummary(); renderTable(); renderUnassigned();
        statusEl(tableStatus, 'Table reset to the Norris et al. default.', 'success');
      } catch (e) { statusEl(tableStatus, 'Reset failed: ' + (e && e.message ? e.message : e), 'error'); }
    });
    async function saveTable(showStatus) {
      if (!state.datasetId) return null;
      if (state.busy) return null;
      state.busy = true;
      saveBtn.disabled = true;
      try {
        for (let i = 0; i < state.table.length; i++) {
          const r = state.table[i];
          const amt = Number(r.amount);
          if (r.amount === '' || r.amount === null || r.amount === undefined || !Number.isFinite(amt)) {
            statusEl(tableStatus, 'Row ' + (i + 1) + ': amount must be a finite number.', 'error');
            return null;
          }
        }
        if (showStatus) statusEl(tableStatus, 'Saving mappings…', 'info');
        const rows = state.table.map(r => ({ type: String(r.type || '').trim() || 'MISSENSE', gene: String(r.gene || '').trim(), alteration: String(r.alteration || '').trim(), parameter: String(r.parameter || '0').trim() || '0', amount: Number(r.amount), source: r.source || 'custom', notes: r.notes || '' }));
        const pub = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(state.datasetId) + '/muts2params', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows, unassigned_limit: state.unassignedLimit })
        });
        state.table = rows.map((r, i) => {
          const hit = rows[i];
          return { ...hit, effect: (String(hit.parameter) === '0' || String(hit.parameter) === '') ? 'neutral' : (Number(hit.amount) > 1 ? 'GOF' : (Number(hit.amount) < 1 ? 'LOF' : 'neutral')) };
        });
        state.dirty = false;
        state.dataset = pub;
        state.unassigned = pub.unassigned || [];
        state.unassignedTotal = pub.unassigned_total || 0;
        renderDatasetSummary(); renderTable(); renderUnassigned();
        if (showStatus) statusEl(tableStatus, 'Saved mutations-to-parameters mappings. Assigned ' + ((pub.muts2params || {}).assigned || 0) + ' / unassigned ' + ((pub.muts2params || {}).unassigned || 0) + ' active variants.', 'success');
        return pub;
      } catch (e) {
        statusEl(tableStatus, 'Save failed: ' + (e && e.message ? e.message : e), 'error');
        return null;
      } finally {
        state.busy = false;
        saveBtn.disabled = false;
      }
    }
    saveBtn.addEventListener('click', () => saveTable(true));
    function addAssignedRow(u) {
      if (!state.datasetId) return;
      // Avoid exact duplicate pending row
      const exists = state.table.some(r => String(r.gene || '').toUpperCase() === String(u.gene || '').toUpperCase() &&
        String(r.alteration || '').replace(/^p\./i, '').toUpperCase() === String(u.alteration || '').replace(/^p\./i, '').toUpperCase());
      const eff = u.inferred_effect || u.effect || 'unknown';
      const amount = eff === 'LOF' ? 0.5 : 1.5;
      if (!exists) {
        state.table.unshift({ type: u.type || 'MISSENSE', gene: u.gene || '', alteration: u.alteration || '', parameter: '', amount, source: 'custom', notes: 'from unassigned ' + (u.effect || '') });
        state.dirty = true;
      }
      $('#cohortTableFilter', host).value = '';
      state.tableFilter = '';
      renderTable();
      statusEl(tableStatus, (exists ? 'Existing row for ' : 'Added prefilled row for ') + u.gene + ' ' + u.alteration + ' (' + eff + (exists ? '' : ', suggested amount ' + amount) + '). Enter/search a parameter and click Save mappings.', exists ? 'info' : 'success');
      const row = $('#cohortMappingBody tr[data-idx="' + (exists ? state.table.findIndex(r => String(r.gene || '').toUpperCase() === String(u.gene || '').toUpperCase() && String(r.alteration || '').toUpperCase() === String(u.alteration || '').toUpperCase()) : 0) + '"]');
      if (row) { row.scrollIntoView({ block: 'nearest' }); const pi = $('input[data-f="parameter"]', row); if (pi) pi.focus(); }
    }
    unassignedBody.addEventListener('click', e => {
      const btn = e.target.closest('.cohort-assign-btn');
      if (!btn) return;
      const u = findVariant(btn.getAttribute('data-vid'));
      if (u) addAssignedRow(u);
    });
    loadMoreBtn.addEventListener('click', async () => {
      if (!state.datasetId) return;
      state.unassignedLimit = Math.min(20000, state.unassignedLimit + 600);
      await loadDataset(state.datasetId, { keepTable: true });
    });

    async function loadDatasetsList(selectId) {
      try {
        const list = await fetchJSON('/api/cohort/datasets');
        state.datasets = Array.isArray(list) ? list : [];
        datasetSelect.innerHTML = '<option value="">Select a dataset…</option>' + state.datasets.map(d =>
          '<option value="' + esc(d.id) + '">' + esc(((d.study || {}).name || d.filename || d.id) + ' — ' + ((d.stats || {}).n_patients || '?') + ' patients (' + d.id + ')') + '</option>').join('');
        if (selectId && state.datasets.some(d => d.id === selectId)) datasetSelect.value = selectId;
      } catch (e) { datasetSelect.innerHTML = '<option value="">Could not load datasets</option>'; }
    }
    async function loadDataset(id, opts2) {
      opts2 = opts2 || {};
      if (!id) return;
      if (!opts2.keepTable && state.dirty) {
        if (!window.confirm('Discard unsaved mutations-to-parameters edits and load another dataset?')) {
          if (datasetSelect) datasetSelect.value = state.datasetId || '';
          return;
        }
      }
      statusEl(uploadStatus, 'Loading dataset…', 'info');
      try {
        const ds = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(id) + '?unassigned_limit=' + state.unassignedLimit);
        let tbl = null;
        if (!opts2.keepTable || !state.table.length) {
          tbl = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(id) + '/muts2params');
        }
        state.datasetId = id;
        state.dataset = ds;
        if (tbl) state.table = (tbl.rows || []).map(r => ({ type: r.type, gene: r.gene, alteration: r.alteration, parameter: r.parameter, amount: r.amount, source: r.source, notes: r.notes || '' }));
        if (!opts2.keepTable) state.dirty = false;
        state.unassigned = ds.unassigned || [];
        state.unassignedTotal = ds.unassigned_total || 0;
        if (!opts2.keepTable) {
          state.unassignedLimit = Math.max(state.unassignedLimit, (ds.unassigned || []).length);
        }
        datasetSelect.value = id;
        renderDatasetSummary(); renderTable(); renderUnassigned();
        statusEl(uploadStatus, 'Loaded ' + ((ds.study || {}).name || ds.filename || id) + ' — ' + datasetCountLabel(ds), 'success');
        statusEl(tableStatus, '', '');
        try { window.dispatchEvent(new CustomEvent('cohort-dataset-changed', { detail: { id } })); } catch (e2) { /* ignore */ }
      } catch (e) { statusEl(uploadStatus, 'Could not load dataset: ' + (e && e.message ? e.message : e), 'error'); }
    }
    datasetSelect.addEventListener('change', () => {
      const id = datasetSelect.value;
      if (id) loadDataset(id);
    });
    $('#cohortUseExistingBtn', host).addEventListener('click', () => {
      if (datasetSelect.value) loadDataset(datasetSelect.value);
      else statusEl(uploadStatus, 'Choose a previously uploaded dataset first.', 'info');
    });
    $('#cohortUploadBtn', host).addEventListener('click', async () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) { statusEl(uploadStatus, 'Choose a cBioPortal .tar.gz file first.', 'error'); return; }
      if (state.busy) return;
      if (state.dirty && !window.confirm('Uploading a new dataset will discard unsaved mutations-to-parameters edits. Continue?')) {
        fileInput.value = '';
        return;
      }
      state.busy = true;
      const btn = $('#cohortUploadBtn', host); btn.disabled = true;
      try {
        statusEl(uploadStatus, 'Reading ' + f.name + ' (' + fmtBytes(f.size) + ') and unpacking on server…', 'info');
        const dataUrl = await new Promise((resolve, reject) => {
          const rd = new FileReader();
          rd.onload = () => resolve(String(rd.result || ''));
          rd.onerror = () => reject(rd.error || new Error('Could not read file'));
          rd.readAsDataURL(f);
        });
        const b64 = dataUrl.indexOf(',') >= 0 ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
        statusEl(uploadStatus, 'Uploading and parsing mutation/clinical tables (large datasets may take a few seconds)…', 'info');
        const ds = await fetchJSON('/api/cohort/upload', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: f.name, content_b64: b64 })
        });
        state.unassignedLimit = Math.max(300, (ds.unassigned || []).length);
        await loadDatasetsList(ds.id);
        await loadDataset(ds.id);
        statusEl(uploadStatus, 'Uploaded and parsed ' + f.name + ' — ' + datasetCountLabel(ds), 'success');
        fileInput.value = '';
      } catch (e) {
        statusEl(uploadStatus, 'Upload failed: ' + (e && e.message ? e.message : e), 'error');
      } finally { state.busy = false; btn.disabled = false; }
    });
    const oncoEnabled = $('#cohortOncoEnabled', host);
    oncoEnabled.addEventListener('change', () => {
      const show = oncoEnabled.checked;
      $('#cohortOncoKeyWrap', host).classList.toggle('hidden-section', !show);
      $('#cohortOncoOpts', host).classList.toggle('hidden-section', !show);
      if (!show) statusEl(oncoStatus, '', '');
    });
    $('#cohortOncoApply', host).addEventListener('click', async () => {
      if (!state.datasetId) { statusEl(oncoStatus, 'Load a dataset first.', 'error'); return; }
      const key = ($('#cohortOncoKey', host).value || '').trim();
      if (!key) { statusEl(oncoStatus, 'Enter an OncoKB API key to use OncoKB filtering.', 'error');; return; }
      const scope = $('#cohortOncoScope', host).value || 'mapped';
      if (state.dirty) {
        statusEl(oncoStatus, 'Saving pending mappings before annotating…', 'info');
        const saved = await saveTable(false);
        if (!saved) { statusEl(oncoStatus, 'Save mappings first, then apply OncoKB.', 'error'); return; }
      }
      const btn = $('#cohortOncoApply', host);
      btn.disabled = true;
      try {
        statusEl(oncoStatus, 'Annotating variants with OncoKB' + (scope === 'all' ? ' (all coding variants — this can take a while)' : ' (genes in muts2params table)') + ' and applying the oncogenic filter…', 'info');
        const pub = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(state.datasetId) + '/oncokb', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: key, scope, apply_filter: true, unassigned_limit: state.unassignedLimit })
        });
        state.dataset = pub;
        state.unassigned = pub.unassigned || [];
        state.unassignedTotal = pub.unassigned_total || 0;
        state.dirty = state.dirty; // table unchanged
        renderDatasetSummary(); renderTable(); renderUnassigned();
        const ok = pub.oncokb || {};
        statusEl(oncoStatus, 'OncoKB annotation complete: ' + (ok.annotated || 0) + ' variants annotated, ' + (ok.kept || 0) + ' oncogenic/likely oncogenic kept, ' + (ok.filtered || 0) + ' excluded by the active filter.', 'success');
      } catch (e) {
        statusEl(oncoStatus, 'OncoKB failed: ' + (e && e.message ? e.message : e), 'error');
      } finally { btn.disabled = false; }
    });
    $('#cohortOncoDisable', host).addEventListener('click', async () => {
      if (!state.datasetId) return;
      const ok = (state.dataset && state.dataset.oncokb) || {};
      if (!ok.updated) { statusEl(oncoStatus, 'No OncoKB annotation exists for this dataset yet.', 'info'); return; }
      try {
        statusEl(oncoStatus, 'Removing OncoKB filter…', 'info');
        const pub = await fetchJSON('/api/cohort/datasets/' + encodeURIComponent(state.datasetId) + '/oncokb', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'filter', active: false, unassigned_limit: state.unassignedLimit })
        });
        state.dataset = pub;
        state.unassigned = pub.unassigned || [];
        state.unassignedTotal = pub.unassigned_total || 0;
        renderDatasetSummary(); renderTable(); renderUnassigned();
        statusEl(oncoStatus, 'OncoKB filter removed; all functional variants are active again (annotations remain cached on the server).', 'success');
      } catch (e) { statusEl(oncoStatus, 'Could not remove filter: ' + (e && e.message ? e.message : e), 'error'); }
    });

    async function init() {
      if (state.initialized) return;
      state.initialized = true;
      try {
        const results = await Promise.allSettled([
          fetchJSON('/api/cohort/muts2params'),
          fetchJSON('/api/model/parameters'),
        ]);
        if (results[0].status === 'fulfilled') {
          const tbl = results[0].value || {};
          state.defaultTable = tbl.rows || [];
        }
        if (results[1].status === 'fulfilled') {
          state.params = Array.isArray(results[1].value) ? results[1].value : [];
        }
        state.table = state.defaultTable.map(r => ({ type: r.type, gene: r.gene, alteration: r.alteration, parameter: r.parameter, amount: r.amount, source: r.source, notes: r.notes || '' }));
        await loadDatasetsList(opts.initialDatasetId || null);
        if (opts.initialDatasetId) {
          await loadDataset(opts.initialDatasetId);
        } else if (state.datasets.length) {
          // convenient default: load the most recent dataset if it exists
          const first = state.datasets[0].id;
          await loadDataset(first);
        } else {
          renderDatasetSummary(); renderTable(); renderUnassigned();
        }
      } catch (e) {
        statusEl(uploadStatus, 'Could not initialise cohort builder: ' + (e && e.message ? e.message : e), 'error');
      }
    }
    const controller = {
      init,
      getDatasetId: () => state.datasetId,
      getDataset: () => state.dataset,
      getTable: () => state.table,
      isDirty: () => !!state.dirty,
      validate: () => {
        if (!state.datasetId) return 'Upload a cBioPortal cohort dataset (or load an existing uploaded dataset) before submitting a cohort run.';
        return '';
      },
      flush: async () => {
        if (state.dirty && state.datasetId) await saveTable(false);
        return !state.dirty;
      },
      setDataset: async id => {
        await init();
        if (id) { await loadDatasetsList(id); await loadDataset(id); }
      },
      configureOncoKB: opts => {
        opts = opts || {};
        const en = $('#cohortOncoEnabled', host);
        const keyWrap = $('#cohortOncoKeyWrap', host);
        const optsWrap = $('#cohortOncoOpts', host);
        const keyInp = $('#cohortOncoKey', host);
        const scopeSel = $('#cohortOncoScope', host);
        if (!en) return;
        en.checked = opts.enabled !== false;
        const show = !!en.checked;
        if (keyWrap) keyWrap.classList.toggle('hidden-section', !show);
        if (optsWrap) optsWrap.classList.toggle('hidden-section', !show);
        if (keyInp) keyInp.value = '';
        if (scopeSel && opts.scope) scopeSel.value = String(opts.scope);
        if (show) {
          statusEl(oncoStatus, opts.message || 'OncoKB filtering enabled. Enter your OncoKB API key, then click “Annotate & apply filter”.', 'info');
          if (keyInp && opts.focus_key !== false) {
            setTimeout(() => { try { keyInp.focus(); } catch (e) { /* ignore */ } }, 0);
          }
        } else {
          statusEl(oncoStatus, '', '');
        }
      },
      setBusy: b => { state.busy = b; },
      reloadDatasets: async () => { await loadDatasetsList(state.datasetId); },
      refresh: async () => { if (state.datasetId) await loadDataset(state.datasetId, { keepTable: true }); }
    };
    init().catch(() => {});
    return controller;
  };

  /* ---------------------------------------------------------------------
   * Cohort result view
   * --------------------------------------------------------------------- */
  function defaultProteinMetric(catalog) {
    const all = (catalog && catalog.all) || [];
    const groups = (catalog && catalog.groups) || {};
    const pref = ['avg_cMyc', 'avg_Bcl2c', 'avg_RelAnp50n', 'avg_n_tumour'];
    for (const p of pref) if (all.includes(p)) return p;
    const hit = all.find(n => groups[n] !== 'count' && n.startsWith('avg_')) || all.find(n => groups[n] !== 'count') || all[0] || '';
    return hit;
  }
  function drawKM(canvas, strata, opts) {
    if (!canvas) return;
    opts = opts || {};
    const W = Number(opts.width) || 980, H = Number(opts.height) || 390;
    const compact = !!opts.compact;
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    const padL = compact ? 58 : 66, padR = compact ? 16 : 24, padT = compact ? 22 : 26, padB = compact ? 44 : 52;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    let maxT = 0;
    (strata || []).forEach(s => { if (s.km && s.km.max_time) maxT = Math.max(maxT, Number(s.km.max_time)); });
    (strata || []).forEach(s => {
      (s.km && s.km.step || []).forEach(p => { if (Number.isFinite(Number(p[0]))) maxT = Math.max(maxT, Number(p[0])); });
    });
    if (!maxT || !Number.isFinite(maxT)) maxT = 1;
    maxT = maxT * 1.06;
    const X = t => padL + (Number(t) / maxT) * plotW;
    const Y = s => padT + (1 - clamp01(Number(s))) * plotH;
    // grid
    ctx.strokeStyle = '#e5e9ef'; ctx.lineWidth = 1;
    for (let i = 0; i <= 5; i++) {
      const y = padT + plotH * i / 5;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
      const sv = 1 - i / 5;
      ctx.fillStyle = '#5d6b7a'; ctx.font = '11px sans-serif'; ctx.textAlign = 'right';
      ctx.fillText(sv.toFixed(1), padL - 8, y + 4);
    }
    const xTicks = 5;
    for (let i = 0; i <= xTicks; i++) {
      const x = padL + plotW * i / xTicks;
      ctx.strokeStyle = '#eef1f5'; ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(fmt(maxT * i / xTicks, 1), x, padT + plotH + 20);
    }
    ctx.strokeStyle = '#9aa8b6'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + plotH); ctx.lineTo(padL + plotW, padT + plotH); ctx.stroke();
    ctx.fillStyle = '#334155'; ctx.font = '12px sans-serif';
    ctx.textAlign = 'center'; ctx.fillText('Time (months)', padL + plotW / 2, H - 12);
    ctx.save(); ctx.translate(16, padT + plotH / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.fillText('Survival probability', 0, 0); ctx.restore();
    // median 0.5 line
    ctx.strokeStyle = '#cbd5e1'; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(padL, Y(0.5)); ctx.lineTo(padL + plotW, Y(0.5)); ctx.stroke(); ctx.setLineDash([]);
    // curves
    (strata || []).forEach(s => {
      const col = s.color || '#24507a';
      const step = (s.km && s.km.step) || [];
      if (!step.length) return;
      ctx.strokeStyle = col; ctx.lineWidth = 2.1; ctx.beginPath();
      let started = false;
      step.forEach(pt => {
        const x = X(pt[0]), y = Y(pt[1]);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else { ctx.lineTo(x, y); }
      });
      // extend to max time
      const last = step[step.length - 1];
      ctx.lineTo(X(maxT / 1.06), Y(last[1]));
      ctx.stroke();
      // censor ticks
      ctx.strokeStyle = col; ctx.lineWidth = 1.4;
      ((s.km && s.km.censor) || []).forEach(cp => {
        const x = X(cp[0]), y = Y(cp[1]);
        ctx.beginPath(); ctx.moveTo(x, y - 4); ctx.lineTo(x, y + 4); ctx.stroke();
      });
    });
    // legend
    let lx = padL + 8, ly = padT + 6;
    ctx.font = (compact ? '11px sans-serif' : '12px sans-serif'); ctx.textAlign = 'left';
    (strata || []).forEach(s => {
      const text = (s.label || '') + ' (n=' + (s.n || 0) + ', events=' + (s.events || 0) + (s.median_survival != null ? ', median ' + fmt(s.median_survival, 1) + ' mo' : ', median NR') + ')';
      const tw = ctx.measureText(text).width + 22;
      if (lx + tw > W - padR) { lx = padL + 8; ly += (compact ? 17 : 19); }
      ctx.fillStyle = s.color || '#24507a';
      ctx.fillRect(lx, ly - 8, 14, 3);
      ctx.fillStyle = '#334155';
      ctx.fillText(text, lx + 19, ly - 3);
      lx += tw + 12;
    });
    // N at risk labels maybe bottom omitted
  }
  function clamp01(v) { return !Number.isFinite(v) ? 0 : Math.max(0, Math.min(1, v)); }
  const COHORT_SERIES_PALETTE = ['#24507a', '#b7791f', '#1b7a6e', '#c0392b', '#7d3c98', '#2e86ab', '#e67e22', '#16a085', '#8e44ad', '#922b21'];
  function deriveSpeciesCatalog(catalog) {
    const seen = new Set();
    const out = [];
    ((catalog && catalog.all) || []).forEach(name => {
      const base = String(name || '').replace(/^(avg|peak|final|auc)_/, '');
      if (base && !seen.has(base)) { seen.add(base); out.push(base); }
    });
    if (!seen.has('n_tumour')) out.push('n_tumour');
    const counts = new Set(['n_tumour', 'n_genmax', 'births', 'deaths_mito', 'deaths_other']);
    return out.sort((a, b) => {
      if (a === 'n_tumour') return -1;
      if (b === 'n_tumour') return 1;
      const ca = counts.has(a), cb = counts.has(b);
      if (ca !== cb) return ca ? -1 : 1;
      return a.localeCompare(b);
    });
  }
  function resolveSpeciesChoice(raw, options) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const by = {};
    (options || []).forEach(o => { by[String(o).toLowerCase()] = String(o); });
    const direct = by[s.toLowerCase()];
    if (direct) return direct;
    const stripped = s.replace(/^(mean_|sd_|rep_sd_|avg_|peak_|final_|auc_)/i, '');
    return by[stripped.toLowerCase()] || '';
  }
  function baseSpeciesFromMetric(metric) {
    return String(metric || '').replace(/^(avg|peak|final|auc)_/, '');
  }
  function niceCohortTicks(min, max, count) {
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [min];
    const rough = (max - min) / Math.max(1, count || 5);
    const mag = Math.pow(10, Math.floor(Math.log10(rough)));
    const norm = rough / mag;
    let step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
    const out = [];
    const start = Math.ceil((min - 1e-12) / step) * step;
    for (let v = start; v <= max + 1e-9; v += step) out.push(parseFloat(v.toPrecision(12)));
    return out.length ? out : [min, max];
  }
  function interpPointAt(pts, t) {
    if (!pts || !pts.length || t < pts[0][0] - 1e-9 || t > pts[pts.length - 1][0] + 1e-9) return null;
    if (Math.abs(t - pts[0][0]) <= 1e-9) return pts[0][1];
    if (Math.abs(t - pts[pts.length - 1][0]) <= 1e-9) return pts[pts.length - 1][1];
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid][0] <= t) lo = mid; else hi = mid;
    }
    const a = pts[lo], b = pts[hi];
    if (b[0] <= a[0]) return b[1];
    return a[1] + (b[1] - a[1]) * ((t - a[0]) / (b[0] - a[0]));
  }
  function drawCohortTrajectories(canvas, data) {
    if (!canvas) return;
    const W = 980, H = 390;
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    const patients = (data && Array.isArray(data.patients)) ? data.patients : [];
    const series = patients.map(p => ({
      id: p && p.patient_id,
      points: ((p && Array.isArray(p.points)) ? p.points : [])
        .map(pt => [Number(pt && pt[0]), Number(pt && pt[1])])
        .filter(pt => Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
    })).filter(s => s.points.length);
    let tmin = Infinity, tmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    series.forEach(s => s.points.forEach(pt => {
      if (pt[0] < tmin) tmin = pt[0]; if (pt[0] > tmax) tmax = pt[0];
      if (pt[1] < ymin) ymin = pt[1]; if (pt[1] > ymax) ymax = pt[1];
    }));
    if (!series.length) {
      ctx.fillStyle = '#64748b'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('No per-patient trajectory data stored for this cohort result.', W / 2, H / 2);
      return;
    }
    if (tmax <= tmin) tmax = tmin + 1;
    if (ymax <= ymin) ymax = ymin + 1;
    const padL = 76, padR = 24, padT = 24, padB = 50;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const yLo = ymin >= 0 ? 0 : ymin;
    const yHi = Math.max(ymax, yLo + 1);
    const yMax = yHi + (yHi - yLo) * 0.06;
    const xTicks = niceCohortTicks(tmin, tmax, 5);
    const yTicks = niceCohortTicks(yLo, yMax, 5);
    const X = t => padL + ((Number(t) - tmin) / (tmax - tmin)) * plotW;
    const Y = v => padT + (1 - (Number(v) - yLo) / (yMax - yLo)) * plotH;
    ctx.font = '11px sans-serif';
    yTicks.forEach(tv => {
      const y = Y(tv);
      if (y < padT - 1 || y > padT + plotH + 1) return;
      ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText(fmt(tv, tv >= 100 ? 0 : 2), padL - 6, y);
    });
    xTicks.forEach(tv => {
      const x = X(tv);
      if (x < padL - 1 || x > padL + plotW + 1) return;
      ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(fmt(tv, tv >= 100 ? 0 : 1), x, padT + plotH + 6);
    });
    ctx.strokeStyle = '#9aa8b6'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + plotH); ctx.lineTo(padL + plotW, padT + plotH); ctx.stroke();
    ctx.save();
    ctx.beginPath(); ctx.rect(padL, padT, plotW, plotH); ctx.clip();
    series.forEach((s, i) => {
      ctx.strokeStyle = COHORT_SERIES_PALETTE[i % COHORT_SERIES_PALETTE.length];
      ctx.globalAlpha = series.length > 40 ? 0.32 : 0.55;
      ctx.lineWidth = 1;
      ctx.beginPath();
      s.points.forEach((pt, k) => { if (k === 0) ctx.moveTo(X(pt[0]), Y(pt[1])); else ctx.lineTo(X(pt[0]), Y(pt[1])); });
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
    if (series.length > 1) {
      const timeMap = new Map();
      series.forEach(s => s.points.forEach(pt => { timeMap.set(pt[0].toFixed(8), pt[0]); }));
      const times = Array.from(timeMap.values()).sort((a, b) => a - b);
      const meanPts = [];
      times.forEach(t => {
        let sum = 0, n = 0;
        series.forEach(s => { const v = interpPointAt(s.points, t); if (v !== null) { sum += v; n++; } });
        if (n) meanPts.push([t, sum / n]);
      });
      if (meanPts.length) {
        ctx.strokeStyle = '#111827'; ctx.lineWidth = 2.4;
        ctx.beginPath();
        meanPts.forEach((pt, k) => { if (k === 0) ctx.moveTo(X(pt[0]), Y(pt[1])); else ctx.lineTo(X(pt[0]), Y(pt[1])); });
        ctx.stroke();
      }
    }
    ctx.restore();
    const species = (data && data.species) || '';
    ctx.fillStyle = '#334155'; ctx.font = '12px sans-serif'; ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center'; ctx.fillText('Time (hours)', padL + plotW / 2, H - 12);
    ctx.save();
    ctx.translate(16, padT + plotH / 2); ctx.rotate(-Math.PI / 2); ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
    ctx.fillText(species === 'n_tumour' ? 'Tumour cell number' : species, 0, 0);
    ctx.restore();
  }

  window.renderCohortResult = async function (app, slug, meta) {
    app.innerHTML = '<p><a href="#/results">&larr; All results</a></p><div class="loading-card">Loading cohort result…</div>';
    let payload;
    try {
      payload = await fetchJSON('/api/results/' + encodeURIComponent(slug) + '/cohort');
    } catch (e) {
      app.innerHTML = '<p><a href="#/results">&larr; All results</a></p><div class="card"><h1>Could not load cohort result</h1><div class="status-box error">' + esc(e && e.message ? e.message : e) + '</div></div>';
      return;
    }
    meta = payload.metadata || meta || {};
    const summary = payload.summary || {};
    const patients = payload.patients || [];
    const metrics = payload.metrics || {};
    const catalog = payload.metrics_catalog || { all: [], protein: [], count: [], labels: {}, groups: {} };
    const clinicalMetrics = payload.clinical_metrics || [];
    const figurePresets = (payload.figure_presets && Array.isArray(payload.figure_presets.panels) && payload.figure_presets.panels.length) ? payload.figure_presets : null;
    const speciesCatalog = (Array.isArray(payload.species_catalog) && payload.species_catalog.length)
      ? payload.species_catalog.slice()
      : deriveSpeciesCatalog(catalog);
    const speciesApiAvailable = Array.isArray(payload.species_catalog);
    const defaultSeriesSpecies = speciesCatalog.includes('n_tumour') ? 'n_tumour' : (speciesCatalog[0] || 'n_tumour');
    const defaultRuleSpecies = (() => {
      const base = baseSpeciesFromMetric(defaultProteinMetric(catalog));
      if (base && speciesCatalog.includes(base)) return base;
      if (speciesCatalog.includes('cMyc')) return 'cMyc';
      return speciesCatalog.find(s => s !== 'n_tumour') || defaultSeriesSpecies;
    })();
    const speciesOptionsHtml = speciesCatalog.map(n =>
      '<option value="' + esc(n) + '">' + (n === 'n_tumour' ? 'n_tumour (tumour cell number)' : esc(n)) + '</option>').join('');
    const state = {
      payload, slug, meta, summary, patients, metrics, catalog, clinicalMetrics,
      speciesCatalog,
      selectedSurvival: (clinicalMetrics[0] && clinicalMetrics[0].id) || '',
      figurePresets,
      activeFigurePanelId: figurePresets ? (figurePresets.default_panel_id || figurePresets.panels[0].id) : null,
      seriesSpecies: defaultSeriesSpecies,
      seriesData: null,
      rules: defaultRuleSpecies ? [{ species: defaultRuleSpecies, basis: 'peak', time_h: '', mode: 'avg', op: '>=', threshold: '' }] : [],
      analysis: null,
      regression: [],
      selectedReg: new Set(),
      showAllReg: false,
      regFilter: 'all',
      regSearch: '',
      multivariate: null,
      additionalOpen: false,
      additionalRuns: null,
      additionalSelected: new Set(),
      additionalResults: null,
      additionalLoaded: false,
      additionalBusy: false,
      conditionSignatures: {},
      busy: false
    };
    document.title = (meta.title || slug) + ' — Cohort result';

    const metricCard = (() => {
      const tile = (label, val) => '<div class="cohort-tile"><span>' + esc(label) + '</span><strong>' + esc(val) + '</strong></div>';
      const files = Array.isArray(meta.files) ? meta.files : null;
      const hasFile = name => !files || files.indexOf(name) !== -1;
      const dl = [];
      if (hasFile('metrics.csv')) dl.push('<a class="btn" href="/api/runs/' + encodeURIComponent(slug) + '/file/metrics.csv" download="' + esc(slug) + '_metrics.csv">Download metrics (CSV)</a>');
      if (hasFile('clinical.csv')) dl.push('<a class="btn" href="/api/runs/' + encodeURIComponent(slug) + '/file/clinical.csv" download="' + esc(slug) + '_clinical.csv">Download clinical (CSV)</a>');
      if (hasFile('patient_parameters.csv')) dl.push('<a class="btn" href="/api/runs/' + encodeURIComponent(slug) + '/file/patient_parameters.csv" download="' + esc(slug) + '_patient_parameters.csv">Download patient parameters (CSV)</a>');
      if (hasFile('series.csv')) dl.push('<a class="btn" href="/api/runs/' + encodeURIComponent(slug) + '/file/series.csv" download="' + esc(slug) + '_series.csv">Download mean cell-count series (CSV)</a>');
      dl.push('<a class="btn" href="/api/results/' + encodeURIComponent(slug) + '/repro.zip" download="reproduce_' + esc(slug) + '.zip">Reproduction package (.zip)</a>');
      return '<section class="card cohort-result-head"><div class="page-head" style="margin-bottom:10px"><h1>' + esc(meta.title || slug) + '</h1>' +
        '<p class="subtitle">Cohort result <code>' + esc(slug) + '</code> · dataset <strong>' + esc(meta.dataset_name || meta.dataset_id || '—') + '</strong> · ' +
        (meta.n_completed || 0) + ' / ' + (meta.n_patients || 0) + ' patients completed' +
        ((meta.n_failed || 0) ? ' · <span style="color:var(--danger)">' + meta.n_failed + ' failed</span>' : '') + '</p></div>' +
        '<div class="cohort-tiles">' +
          tile('Patients', summary.n_patients != null ? summary.n_patients : patients.length) +
          tile('Completed', summary.n_completed != null ? summary.n_completed : '—') +
          tile('Founders / patient', meta.n_founders != null ? meta.n_founders : '—') +
          tile('Duration (h)', meta.duration_h != null ? meta.duration_h : '—') +
          tile('Seed', meta.seed != null ? meta.seed : '—') +
          tile('Result disk usage', fmtBytes(payload.disk_bytes)) +
        '</div>' +
        '<div class="btn-row" style="margin-top:12px">' + dl.join('') + '</div>' +
        '</section>';
    })();

    const trajectoryCard = '<section class="card" id="cohortTrajectoriesCard">' +
      '<h2 id="cohortSeriesHeading">Patient tumour cell numbers</h2>' +
      '<p class="muted" style="font-size:12.5px">Default view: tumour cell number over time for each simulated patient. Type or choose another species/measurement to plot its per-patient trajectories.</p>' +
      '<div class="toolbar cohort-series-controls">' +
        '<label class="field grow" for="cohortSeriesSpecies"><span class="lbl">Species / measurement</span>' +
          '<input type="text" id="cohortSeriesSpecies" list="cohortSpeciesList" autocomplete="off" spellcheck="false" value="' + esc(defaultSeriesSpecies) + '" placeholder="Start typing a species, e.g. n_tumour or RelBnp52n"></label>' +
        '<div class="btn-row" style="margin:0"><button type="button" id="cohortSeriesPlotBtn" class="primary">Plot species</button></div>' +
        '<span id="cohortSeriesInfo" class="muted"></span>' +
      '</div>' +
      '<div id="cohortSeriesStatus" class="status-box" style="display:none"></div>' +
      '<div class="cohort-km-wrap"><canvas id="cohortSeriesCanvas" width="980" height="390" role="img" aria-label="Per-patient trajectories"></canvas></div>' +
      '<div id="cohortSeriesNote" class="chart-note"></div>' +
      '</section>';

    const figureCard = figurePresets ? ('<section class="card figure-km-card" id="cohortFigureKmCard">' +
      '<div class="figure-km-head"><div><h2>Published figure KM plots</h2>' +
      '<p class="muted" style="font-size:12.5px;margin:2px 0 0">Norris et al. Figure 4 / Figure 5 survival stratifications, reproduced exactly from the cohort model categories. Click a panel to switch the Kaplan–Meier plot; statistics update with the selected panel.</p></div>' +
      '<span class="badge cohort">published panels</span></div>' +
      '<div class="figure-km-tabs" id="cohortFigureTabs" role="tablist" aria-label="Published figure KM panels">' +
        figurePresets.panels.map(p => '<button type="button" role="tab" class="figure-km-tab" data-panel-id="' + esc(p.id) + '">' + esc(p.label) + '</button>').join('') +
      '</div>' +
      '<div id="cohortFigurePanelInfo"></div>' +
      '<div class="cohort-km-wrap"><canvas id="cohortFigureKmCanvas" width="980" height="390" role="img" aria-label="Published figure Kaplan-Meier plot"></canvas></div>' +
      '<div id="cohortFigureStats" class="cohort-stats"></div>' +
      '<div id="cohortFigureTable" class="table-wrap"></div>' +
      '<div id="cohortFigureNote" class="chart-note"></div>' +
      '</section>') : '';

    const patientsCard = '<section class="card"><h2>Patients &amp; clinical annotations <span class="muted" style="font-weight:400;font-size:12.5px">' + patients.length + ' patients · survival metrics from cBioPortal clinical data</span></h2>' +
      '<div class="toolbar"><label class="field grow"><span class="lbl">Search patients</span><input type="search" id="cohortPatientSearch" placeholder="Patient ID, sample, clinical value…"></label><span id="cohortPatientCount" class="muted"></span></div>' +
      '<div class="cohort-table-wrap" style="max-height:360px"><table class="data" id="cohortPatientsTable"><thead><tr><th>Patient</th><th>Samples</th><th>Status</th>' +
      clinicalMetrics.map(m => '<th class="num">' + esc(m.id) + ' (mo)</th><th>' + esc(m.id) + ' status</th>').join('') +
      '<th class="num">Active variants</th><th class="num">Mapped params</th><th>Clinical fields</th><th>Output</th></tr></thead><tbody id="cohortPatientsBody"></tbody></table></div>' +
      '<p class="muted" style="font-size:12px;margin-top:6px">Survival statuses: <strong>event</strong> counts as death/progression/relapse; <strong>censored</strong> is living/not progressed at last follow-up. Months converted from days/years when present in the source column.</p></section>';

    const stratCard = '<section class="card" id="cohortStratCard"><h2>Survival stratification &amp; Kaplan–Meier</h2>' +
      '<p class="muted" style="font-size:12.5px">Choose a species with autocomplete, then stratify by its peak value or by its value at a specific time (hours). Split at the cohort average, median, or a custom threshold. With several rules, strata are the combinations of each rule (e.g. cMyc peak high · RelBnp52n at 24 h low). Log-rank test, hazard ratio (two groups) and median survival are reported with the KM curves.</p>' +
      '<div class="grid-form cohort-strat-controls">' +
        '<label class="field"><span class="lbl">Survival metric</span><select id="cohortSurvivalSelect">' + clinicalMetrics.map(m => '<option value="' + esc(m.id) + '"' + (m.id === state.selectedSurvival ? ' selected' : '') + '>' + esc(m.label || m.id) + ' — ' + (m.n_valid || 0) + ' pts, ' + (m.n_events || 0) + ' events</option>').join('') + '</select></label>' +
        '<div class="field"><span class="lbl">Strata rules</span><div class="btn-row" style="margin:0"><button type="button" id="cohortAddRule">+ Add rule</button><button type="button" id="cohortRunAnalysis" class="primary">Update plot &amp; statistics</button></div></div>' +
      '</div>' +
      '<div id="cohortRulesHost" class="cohort-rules-host"></div>' +
      '<div id="cohortStratStatus" class="status-box" style="display:none"></div>' +
      '<div id="cohortStratNote" class="chart-note"></div>' +
      '<div class="cohort-km-wrap"><canvas id="cohortKmCanvas" width="980" height="390" role="img" aria-label="Kaplan-Meier survival plot"></canvas></div>' +
      '<div id="cohortStrataTable" class="table-wrap"></div>' +
      '<div id="cohortLogrankStats" class="cohort-stats"></div>' +
      '<div class="cohort-additional-tools">' +
        '<button type="button" id="cohortAdditionalToggle">Check of stratification in additional cohorts</button>' +
        '<div id="cohortAdditionalPanel" class="cohort-additional-panel hidden-section">' +
          '<div class="cohort-additional-head">' +
            '<div><h3>Check stratification in additional cohorts</h3>' +
            '<p class="muted" style="font-size:12.5px;margin:2px 0 0">Select one or more existing cohort runs. The current survival metric and strata rules are applied to each selected cohort; average/median thresholds are recalculated within that cohort, while custom thresholds stay fixed. A warning is shown when a cohort was run with a different condition or setup.</p></div>' +
            '<div class="btn-row" style="margin:0"><button type="button" id="cohortAdditionalRefresh">Refresh runs</button><button type="button" id="cohortAdditionalRun" class="primary">Compare selected cohorts</button></div>' +
          '</div>' +
          '<div id="cohortAdditionalStatus" class="status-box" style="display:none"></div>' +
          '<div id="cohortAdditionalList" class="cohort-additional-list"><p class="muted">Open the selector to load existing cohort runs.</p></div>' +
          '<div id="cohortAdditionalResults" class="cohort-additional-results"></div>' +
        '</div>' +
      '</div></section>';

    const regCard = '<section class="card" id="cohortRegressionCard"><h2>Regression analysis — prognostic predictors</h2>' +
      '<p class="muted" style="font-size:12.5px">Univariate Cox proportional-hazards models rank every model-derived metric (average/peak/final/AUC abundance and cell-count features) by its association with the selected survival endpoint. HR is per 1 SD increase in the predictor; p-values are Benjamini–Hochberg q-valued for multiple testing. Select predictors to fit a multivariable Cox model.</p>' +
      '<div class="toolbar"><label class="field"><span class="lbl">Predictor group</span><select id="cohortRegGroup"><option value="all">All model predictors</option><option value="protein">Protein abundance / model</option><option value="count">Cell counts / events</option></select></label>' +
      '<label class="field grow"><span class="lbl">Filter predictors</span><input type="search" id="cohortRegSearch" placeholder="Filter by metric name / label…"></label>' +
      '<button type="button" id="cohortRunRegression" class="primary">Run predictor regression</button>' +
      '<label class="inline-check"><input type="checkbox" id="cohortShowAllReg"> Show all ranked predictors</label></div>' +
      '<div id="cohortRegStatus" class="status-box" style="display:none"></div>' +
      '<div class="table-wrap"><table class="data" id="cohortRegTable"><thead><tr><th>Select</th><th>Predictor</th><th>Group</th><th class="num">n / events</th><th class="num">HR per SD (95% CI)</th><th class="num">z</th><th class="num">p</th><th class="num">q (BH)</th><th class="num">C-index</th></tr></thead><tbody id="cohortRegBody"><tr><td colspan="9" class="muted">Run predictor regression to rank model metrics as prognostic predictors.</td></tr></tbody></table></div>' +
      '<div class="btn-row"><button type="button" id="cohortFitMulti">Fit multivariable Cox with selected predictors</button><span id="cohortMultiNote" class="muted"></span></div>' +
      '<div id="cohortMultiResult" class="table-wrap"></div></section>';

    app.innerHTML = '<p><a href="#/results">&larr; All results</a></p>' + metricCard + trajectoryCard + figureCard + patientsCard + stratCard + regCard +
      '<datalist id="cohortSpeciesList">' + speciesOptionsHtml + '</datalist>' +
      '<div id="cohortGlobalStatus" class="status-box" style="display:none"></div>';

    /* helpers for this view */
    function renderRules() {
      const hostEl = $('#cohortRulesHost');
      if (!hostEl) return;
      if (!state.rules.length) {
        hostEl.innerHTML = '<p class="muted">No rules — all patients with a valid survival value are combined in one stratum.</p>';
        return;
      }
      hostEl.innerHTML = state.rules.map((r, i) => {
        const basis = r.basis === 'time' ? 'time' : 'peak';
        return '<div class="cohort-rule-row" data-i="' + i + '">' +
          '<label class="field cohort-rule-species-wrap"><span class="lbl">Rule ' + (i + 1) + ' species</span><input type="text" class="cohort-rule-species" data-i="' + i + '" list="cohortSpeciesList" autocomplete="off" spellcheck="false" value="' + esc(r.species || '') + '" placeholder="Type a species, e.g. RelBnp52n"></label>' +
          '<label class="field"><span class="lbl">Stratify by</span><select class="cohort-rule-basis" data-i="' + i + '">' +
            '<option value="peak"' + (basis === 'peak' ? ' selected' : '') + '>Peak</option>' +
            '<option value="time"' + (basis === 'time' ? ' selected' : '') + '>Specific time</option>' +
          '</select></label>' +
          '<label class="field cohort-rule-time-wrap' + (basis === 'time' ? '' : ' hidden-section') + '"><span class="lbl">Time (hours)</span><input type="number" step="any" min="0" class="cohort-rule-time" data-i="' + i + '" value="' + esc(r.time_h) + '" placeholder="e.g. 24"></label>' +
          '<label class="field"><span class="lbl">Split mode</span><select class="cohort-rule-mode" data-i="' + i + '">' +
            '<option value="avg"' + (r.mode === 'avg' ? ' selected' : '') + '>Above/below cohort average</option>' +
            '<option value="median"' + (r.mode === 'median' ? ' selected' : '') + '>Above/below median</option>' +
            '<option value="custom"' + (r.mode === 'custom' ? ' selected' : '') + '>Custom threshold</option>' +
          '</select></label>' +
          '<label class="field"><span class="lbl">High if</span><select class="cohort-rule-op" data-i="' + i + '">' +
            ['>=', '>', '<=', '<'].map(op => '<option value="' + op + '"' + (r.op === op ? ' selected' : '') + '>' + ({'>=':'≥', '>':'>', '<=':'≤', '<':'<'}[op]) + '</option>').join('') +
          '</select></label>' +
          '<label class="field cohort-rule-threshold-wrap' + (r.mode === 'custom' ? '' : ' hidden-section') + '"><span class="lbl">Threshold</span><input type="number" step="any" class="cohort-rule-threshold" data-i="' + i + '" value="' + esc(r.threshold) + '"></label>' +
          '<button type="button" class="small danger-ghost cohort-rule-remove" data-i="' + i + '">Remove</button></div>';
      }).join('');
    }
    $('#cohortRulesHost').addEventListener('change', e => {
      const t = e.target;
      const i = Number(t.getAttribute('data-i'));
      if (!Number.isFinite(i) || !state.rules[i]) return;
      if (t.classList.contains('cohort-rule-species')) {
        const resolved = resolveSpeciesChoice(t.value, speciesCatalog);
        state.rules[i].species = resolved || String(t.value || '').trim();
        if (resolved) t.value = resolved;
      } else if (t.classList.contains('cohort-rule-basis')) {
        state.rules[i].basis = t.value === 'time' ? 'time' : 'peak';
        renderRules();
      } else if (t.classList.contains('cohort-rule-mode')) {
        state.rules[i].mode = t.value;
        if (t.value === 'custom' && !state.rules[i].threshold) state.rules[i].threshold = defaultThresholdForRule(state.rules[i]);
        renderRules();
      } else if (t.classList.contains('cohort-rule-op')) {
        state.rules[i].op = t.value;
      }
    });
    $('#cohortRulesHost').addEventListener('input', e => {
      const t = e.target;
      const i = Number(t.getAttribute('data-i'));
      if (!Number.isFinite(i) || !state.rules[i]) return;
      if (t.classList.contains('cohort-rule-species')) state.rules[i].species = String(t.value || '').trim();
      else if (t.classList.contains('cohort-rule-time')) state.rules[i].time_h = t.value;
      else if (t.classList.contains('cohort-rule-threshold')) state.rules[i].threshold = t.value;
    });
    $('#cohortRulesHost').addEventListener('click', e => {
      const btn = e.target.closest('.cohort-rule-remove');
      if (!btn) return;
      const i = Number(btn.getAttribute('data-i'));
      if (Number.isFinite(i)) { state.rules.splice(i, 1); renderRules(); }
    });
    function defaultThresholdForRule(rule) {
      const sp = resolveSpeciesChoice(rule.species, speciesCatalog);
      if (!sp || rule.basis === 'time') return '';
      const vals = [];
      patients.forEach(p => {
        if (p.status && p.status !== 'completed') return;
        const m = (metrics[p.patient_id] || {});
        const v = Number(m['peak_' + sp]);
        if (Number.isFinite(v)) vals.push(v);
      });
      if (!vals.length) return '';
      return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1000) / 1000;
    }
    $('#cohortAddRule').addEventListener('click', () => {
      const used = new Set(state.rules.map(r => String(r.species || '').toLowerCase()));
      const next = speciesCatalog.find(s => s !== 'n_tumour' && !used.has(s.toLowerCase())) ||
        speciesCatalog.find(s => !used.has(s.toLowerCase())) || 'n_tumour';
      state.rules.push({ species: next, basis: 'peak', time_h: '', mode: 'avg', op: '>=', threshold: '' });
      renderRules();
    });
    function setStatusEl(el, text, kind) { statusEl(el, text, kind); }
    function strataNoteText(result) {
      if (!result) return '';
      if (!result.n_subjects) return 'No completed patients have a valid survival time/status for this metric.';
      let txt = 'Survival metric: ' + (result.survival_metric_label || result.survival_metric) + ' · ' + result.n_subjects + ' patients with valid survival data' +
        (result.n_excluded_by_rules ? ' · ' + result.n_excluded_by_rules + ' excluded because a rule metric was missing' : '');
      const rulesEval = result.rules || [];
      if (rulesEval.length) txt += ' · ' + rulesEval.map(r => r.label + ' (' + ({'>=':'≥','>':'>','<=':'≤','<':'<'}[r.op] || r.op) + ' ' + fmt(r.threshold) + ')').join('; ');
      return txt;
    }
    function renderStrata(result) {
      const strata = result.strata || [];
      drawKM($('#cohortKmCanvas'), strata);
      const note = $('#cohortStratNote');
      if (note) note.textContent = strataNoteText(result);
      const tableHost = $('#cohortStrataTable');
      tableHost.innerHTML = strata.length ? '<table class="data"><thead><tr><th>Stratum</th><th class="num">n</th><th class="num">Events</th><th class="num">Censored</th><th class="num">Median survival (months)</th><th class="num">RMST (months, up to max follow-up)</th><th class="num">Max follow-up (months)</th></tr></thead><tbody>' +
        strata.map(s => '<tr><td><span class="cohort-swatch" style="background:' + esc(s.color) + '"></span>' + esc(s.label) + '</td><td class="num">' + esc(s.n) + '</td><td class="num">' + esc(s.events) + '</td><td class="num">' + esc(s.censored) + '</td><td class="num">' + (s.median_survival != null ? fmt(s.median_survival, 2) : 'not reached') + '</td><td class="num">' + fmt(s.rmst, 2) + '</td><td class="num">' + fmt(s.max_time, 2) + '</td></tr>').join('') + '</tbody></table>' : '';
      const statsEl = $('#cohortLogrankStats');
      if (result.logrank) {
        const lr = result.logrank;
        let html = '<div class="cohort-stat-box"><strong>Log-rank test</strong>: χ² = ' + fmt(lr.chi2, 3) + ', df = ' + esc(lr.df) + ', p = <strong>' + fmtP(lr.p) + '</strong> (n = ' + esc(lr.n_subjects) + ', events = ' + esc(lr.n_events) + ')</div>';
        if (lr.hazard_ratio != null) {
          html += '<div class="cohort-stat-box"><strong>Hazard ratio</strong> (stratum 2 vs stratum 1): HR = ' + fmt(lr.hazard_ratio, 3) +
            (lr.hr_ci_low != null ? ' (95% CI ' + fmt(lr.hr_ci_low, 3) + '–' + fmt(lr.hr_ci_high, 3) + ', p = ' + fmtP(lr.hr_p) + ')' : '') + '</div>';
        }
        statsEl.innerHTML = html;
      } else if (strata.length === 1) {
        statsEl.innerHTML = '<div class="cohort-stat-box muted">A single stratum is shown — add another rule to compare groups with the log-rank test.</div>';
      } else if (strata.length === 0) statsEl.innerHTML = '';
      else statsEl.innerHTML = '';
    }
    function renderAdditionalCandidates(runs) {
      const host = $('#cohortAdditionalList');
      if (!host) return;
      if (!runs.length) {
        host.innerHTML = '<p class="muted">No other completed cohort results are available.</p>';
        return;
      }
      host.innerHTML = runs.map(r => {
        const checked = state.additionalSelected.has(String(r.slug)) ? ' checked' : '';
        const nm = r.title || r.slug;
        const n = (r.n_patients != null ? r.n_patients : '?');
        const bits = [
          r.dataset_name || r.dataset_id || '',
          r.condition ? ('condition: ' + r.condition) : '',
          r.treatment ? ('treatment: ' + (String(r.treatment).toLowerCase() === 'none' ? 'none' : r.treatment)) : '',
          r.duration_h != null ? (fmt(r.duration_h, 1).replace(/\.0$/, '') + ' h') : '',
          r.model_id || ''
        ].filter(Boolean).map(esc).join(' · ');
        return '<label class="cohort-additional-candidate">' +
          '<input type="checkbox" class="cohort-additional-check" data-slug="' + esc(r.slug) + '"' + checked + '>' +
          '<span><strong>' + esc(nm) + '</strong>' +
          '<span class="muted" style="display:block;font-size:12px">' + esc(n) + ' patients · <code>' + esc(r.slug) + '</code>' + (bits ? ' · ' + bits : '') + '</span></span></label>';
      }).join('');
    }
    async function loadAdditionalRuns() {
      const host = $('#cohortAdditionalList');
      const refreshBtn = $('#cohortAdditionalRefresh');
      if (!host) return;
      if (refreshBtn) refreshBtn.disabled = true;
      try {
        host.innerHTML = '<p class="muted">Loading cohort runs…</p>';
        let all = await fetchJSON('/api/results');
        all = Array.isArray(all) ? all : [];
        const runs = all.filter(r => r && r.slug && r.slug !== slug &&
          (String(r.kind || '').toLowerCase() === 'cohort' || String(r.run_type || '').toLowerCase() === 'cohort'));
        state.additionalRuns = runs;
        state.additionalLoaded = true;
        const present = new Set(runs.map(r => String(r.slug)));
        Array.from(state.additionalSelected).forEach(s => { if (!present.has(s)) state.additionalSelected.delete(s); });
        renderAdditionalCandidates(runs);
        statusEl($('#cohortAdditionalStatus'), '', '');
      } catch (e) {
        host.innerHTML = '';
        statusEl($('#cohortAdditionalStatus'), 'Could not load cohort runs: ' + (e && e.message ? e.message : e), 'error');
      } finally {
        if (refreshBtn) refreshBtn.disabled = false;
      }
    }
    function renderAdditionalResults(items) {
      const host = $('#cohortAdditionalResults');
      if (!host) return;
      if (!items || !items.length) { host.innerHTML = ''; return; }
      host.innerHTML = items.map((item, idx) => {
        const title = esc(item.title || item.slug || 'Cohort');
        let html = '<section class="cohort-compare-card" data-slug="' + esc(item.slug || '') + '">' +
          '<div class="cohort-compare-head"><div><h3>' + title + '</h3>' +
          '<div class="muted" style="font-size:12px"><code>' + esc(item.slug || '') + '</code>' +
            (item.dataset_name ? ' · ' + esc(item.dataset_name) : '') +
            (item.n_patients != null ? ' · ' + esc(item.n_completed != null ? item.n_completed : '?') + ' / ' + esc(item.n_patients) + ' patients completed' : '') +
          '</div></div>' +
          '<a href="#/run/' + encodeURIComponent(item.slug || '') + '">Open cohort result</a></div>';
        if (item.condition_warning && item.condition_differences && item.condition_differences.length) {
          const labels = item.condition_differences.map(d => d.label || d.field).join(', ');
          html += '<div class="cohort-condition-warning"><strong>Warning:</strong> this cohort was run with a different condition or setup from the main cohort: ' + esc(labels) + '.</div>';
        } else if (item.condition_verifiable === false) {
          html += '<div class="cohort-condition-warning"><strong>Warning:</strong> this cohort’s condition/setup could not be verified against the main cohort.</div>';
        }
        if (item.error) {
          html += '<div class="status-box error">' + esc(item.error) + '</div></section>';
          return html;
        }
        const analysis = item.analysis || {};
        if (analysis.ok === false) {
          html += '<div class="status-box error">' + esc(analysis.error || 'Analysis could not be completed.') + '</div></section>';
          return html;
        }
        const strata = analysis.strata || [];
        html += '<div class="chart-note">' + esc(strataNoteText(analysis)) + '</div>' +
          '<div class="cohort-compare-km-wrap"><canvas id="cohortAdditionalKm_' + idx + '" width="760" height="310" role="img" aria-label="Kaplan-Meier survival plot for ' + title + '"></canvas></div>';
        if (analysis.logrank) {
          const lr = analysis.logrank;
          html += '<div class="cohort-stats"><div class="cohort-stat-box"><strong>Log-rank test</strong>: χ² = ' + fmt(lr.chi2, 3) +
            ', df = ' + esc(lr.df) + ', p = <strong>' + fmtP(lr.p) + '</strong> (n = ' + esc(lr.n_subjects) + ', events = ' + esc(lr.n_events) + ')' +
            (lr.hazard_ratio != null ? ' · HR = ' + fmt(lr.hazard_ratio, 3) + (lr.hr_ci_low != null ? ' (95% CI ' + fmt(lr.hr_ci_low, 3) + '–' + fmt(lr.hr_ci_high, 3) + ', p = ' + fmtP(lr.hr_p) + ')' : '') : '') +
            '</div></div>';
        } else if (strata.length === 1) {
          html += '<div class="cohort-stat-box muted">A single stratum is shown — no log-rank comparison available.</div>';
        }
        html += '</section>';
        return html;
      }).join('');
      items.forEach((item, idx) => {
        const c = $('#cohortAdditionalKm_' + idx);
        if (c && item.analysis && item.analysis.ok !== false) {
          drawKM(c, item.analysis.strata || [], { width: 760, height: 310, compact: true });
        }
      });
    }
    const CONDITION_DIFF_FIELDS = [
      ['model_id', 'model'],
      ['curves', 'signalling curves'],
      ['treatment', 'treatment'],
      ['mutations', 'condition-level mutations'],
      ['n_founders', 'founders per patient'],
      ['duration_h', 'duration'],
      ['divCV', 'division CV'],
      ['seed', 'seed'],
      ['species_storage', 'species storage'],
      ['screened', 'founder screening']
    ];
    function canonicalCurveMap(curves) {
      const out = {};
      if (!curves || typeof curves !== 'object') return out;
      Object.keys(curves).sort().forEach(sig => {
        const phases = curves[sig];
        if (!phases || typeof phases !== 'object') return;
        const item = {};
        ['SS', 'TC'].forEach(ph => {
          if (Array.isArray(phases[ph])) {
            item[ph] = phases[ph].map(p => [Number(p && p[0]), Number(p && p[1])])
              .filter(x => Number.isFinite(x[0]) && Number.isFinite(x[1]))
              .map(x => [Math.round(x[0] * 1e9) / 1e9, Math.round(x[1] * 1e12) / 1e12]);
          }
        });
        out[String(sig)] = item;
      });
      return out;
    }
    function canonicalTreatment(t) {
      t = (t && typeof t === 'object') ? t : {};
      const targets = [];
      (Array.isArray(t.targets) ? t.targets : []).forEach(item => {
        if (!Array.isArray(item) || item.length < 2) return;
        const v = Number(item[1]);
        if (Number.isFinite(v)) targets.push([String(item[0]), Math.round(v * 1e12) / 1e12]);
      });
      targets.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] - b[1])));
      const sh = Number(t.start_h);
      return { name: String(t.name || ''), start_h: Number.isFinite(sh) ? Math.round(sh * 1e9) / 1e9 : 0, targets };
    }
    function canonicalMutations(list) {
      const out = [];
      (Array.isArray(list) ? list : []).forEach(item => {
        if (!Array.isArray(item) || item.length < 2) return;
        const v = Number(item[1]);
        if (Number.isFinite(v)) out.push([String(item[0]), Math.round(v * 1e12) / 1e12]);
      });
      out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] - b[1])));
      return out;
    }
    function conditionSignature(rec, meta) {
      rec = (rec && typeof rec === 'object') ? rec : {};
      meta = (meta && typeof meta === 'object') ? meta : {};
      const num = (v, d) => { const x = Number(v); return Number.isFinite(x) ? Math.round(x * 1e9) / 1e9 : d; };
      const pick = (a, b) => (a !== undefined && a !== null) ? a : b;
      const species = Array.isArray(rec.store_species) ? rec.store_species.map(String).sort() : [];
      return {
        model_id: String(pick(rec.model_id, meta.model_id) || 'tf7-combined'),
        curves: canonicalCurveMap(pick(rec.curves, {})),
        treatment: canonicalTreatment(pick(rec.treatment, { name: meta.treatment || '', start_h: meta.treatment_start_h || 0, targets: [] })),
        mutations: canonicalMutations(pick(rec.mutations, [])),
        n_founders: Math.round(num(pick(rec.n_founders, meta.n_founders), 0)),
        duration_h: num(pick(rec.duration_h, meta.duration_h), 0),
        divCV: num(pick(rec.divCV, meta.divCV), 0),
        seed: Math.round(num(pick(rec.seed, meta.seed), 0)),
        species_storage: {
          store_all_species: !!pick(rec.store_all_species, meta.store_all_species),
          store_species: species
        },
        screened: !!(pick(rec.screen, meta.screened))
      };
    }
    async function getConditionSignature(targetSlug, meta) {
      if (state.conditionSignatures[targetSlug]) return state.conditionSignatures[targetSlug];
      let rec = null;
      let verified = false;
      try {
        rec = await fetchJSON('/api/results/' + encodeURIComponent(targetSlug) + '/recreate');
        verified = !!rec;
      } catch (e) {
        rec = null;
      }
      const out = { signature: conditionSignature(rec, meta), verified };
      state.conditionSignatures[targetSlug] = out;
      return out;
    }
    function conditionDifferences(mainSig, otherSig) {
      if (!mainSig || !otherSig) return null;
      const diffs = [];
      CONDITION_DIFF_FIELDS.forEach(([field, label]) => {
        if (JSON.stringify(mainSig[field]) !== JSON.stringify(otherSig[field])) diffs.push({ field, label });
      });
      return diffs;
    }
    async function runAdditionalComparison() {
      const statusHost = $('#cohortAdditionalStatus');
      if (state.additionalBusy) return;
      if (state.busy) {
        statusEl(statusHost, 'The main analysis is still running; try the comparison again in a moment.', 'info');
        return;
      }
      const rulePayload = buildRulePayload(statusHost);
      if (!rulePayload) return;
      const selected = Array.from(state.additionalSelected);
      if (!selected.length) {
        statusEl(statusHost, 'Select at least one additional cohort run.', 'error');
        return;
      }
      state.additionalBusy = true;
      const btn = $('#cohortAdditionalRun');
      if (btn) btn.disabled = true;
      try {
        statusEl(statusHost, 'Comparing stratification in ' + selected.length + ' additional cohort' + (selected.length === 1 ? '' : 's') + '…', 'info');
        const body = { survival_metric: state.selectedSurvival, rules: rulePayload, include_regression: false };
        const analysisUrl = s => '/api/results/' + encodeURIComponent(s) + '/cohort/analysis';
        const mainAnalysis = await fetchJSON(analysisUrl(slug), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        if (!mainAnalysis || mainAnalysis.ok === false) {
          statusEl(statusHost, (mainAnalysis && mainAnalysis.error) || 'Main analysis could not be completed.', 'error');
          return;
        }
        state.analysis = mainAnalysis;
        renderStrata(mainAnalysis);
        const mainMeta = state.meta || {};
        const mainCond = await getConditionSignature(slug, mainMeta);
        const runBySlug = {};
        (state.additionalRuns || []).forEach(r => { runBySlug[String(r.slug)] = r; });
        const items = [];
        for (let k = 0; k < selected.length; k++) {
          const addSlug = selected[k];
          const cand = runBySlug[addSlug] || { slug: addSlug };
          const item = {
            slug: addSlug,
            title: cand.title || addSlug,
            dataset_id: cand.dataset_id,
            dataset_name: cand.dataset_name || cand.dataset_id,
            n_patients: cand.n_patients,
            n_completed: cand.n_completed,
            condition: cand.condition,
            treatment: cand.treatment,
            model_id: cand.model_id,
            duration_h: cand.duration_h
          };
          const addCond = await getConditionSignature(addSlug, cand);
          const diffs = conditionDifferences(mainCond.signature, addCond.signature);
          item.condition_verifiable = !!(mainCond.verified && addCond.verified);
          item.condition_differences = diffs || [];
          item.condition_warning = !!(diffs && diffs.length);
          if (!item.condition_verifiable) item.condition_warning = true;
          const cms = Array.isArray(cand.clinical_metrics) ? cand.clinical_metrics : [];
          const avail = cms.map(m => m && m.id).filter(Boolean);
          if (avail.length && state.selectedSurvival && avail.indexOf(state.selectedSurvival) === -1) {
            item.error = 'Survival metric ' + state.selectedSurvival + ' is not available in this cohort (available: ' + avail.join(', ') + ').';
            items.push(item);
            continue;
          }
          try {
            const analysis = await fetchJSON(analysisUrl(addSlug), {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            if (analysis && analysis.survival_metric && state.selectedSurvival && analysis.survival_metric !== state.selectedSurvival) {
              item.error = 'Survival metric ' + state.selectedSurvival + ' is not available in this cohort (analysis fell back to ' + analysis.survival_metric + ').';
            } else if (!analysis || analysis.ok === false) {
              item.error = (analysis && analysis.error) || 'Analysis could not be completed.';
            } else {
              item.analysis = analysis;
            }
          } catch (e) {
            item.error = 'Analysis failed: ' + (e && e.message ? e.message : e);
          }
          items.push(item);
        }
        state.additionalResults = items;
        renderAdditionalResults(state.additionalResults);
        const warnCount = items.filter(x => x.condition_warning).length;
        const errCount = items.filter(x => x.error || (x.analysis && x.analysis.ok === false)).length;
        let msg = 'Comparison complete for ' + items.length + ' cohort' + (items.length === 1 ? '' : 's') + '.';
        if (warnCount) msg += ' ' + warnCount + ' cohort' + (warnCount === 1 ? '' : 's') + ' differ in condition/setup (see warnings below).';
        if (errCount) msg += ' ' + errCount + ' cohort' + (errCount === 1 ? '' : 's') + ' could not be analysed.';
        statusEl(statusHost, msg, (warnCount || errCount) ? 'info' : 'success');
      } catch (e) {
        statusEl(statusHost, 'Comparison failed: ' + (e && e.message ? e.message : e), 'error');
      } finally {
        state.additionalBusy = false;
        if (btn) btn.disabled = false;
      }
    }
    function renderFigurePanel(panelId) {
      if (!figurePresets) return;
      const panels = figurePresets.panels || [];
      const panel = panels.find(p => p.id === panelId) || panels[0];
      if (!panel) return;
      state.activeFigurePanelId = panel.id;
      $$('.figure-km-tab').forEach(btn => {
        const on = btn.getAttribute('data-panel-id') === panel.id;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      const info = $('#cohortFigurePanelInfo');
      if (info) {
        info.innerHTML = '<div class="figure-km-panel-head"><span class="badge cohort">' + esc(panel.label || '') + '</span><strong>' + esc(panel.title || '') + '</strong>' +
          '<span class="muted" style="font-size:12px">' + esc(panel.metric_label || panel.metric || '') + '</span></div>' +
          '<p class="muted" style="font-size:12.5px;margin:4px 0 0">' + esc(panel.description || '') + '</p>';
      }
      const strata = panel.strata || [];
      drawKM($('#cohortFigureKmCanvas'), strata);
      const lr = panel.logrank || {};
      let statsHtml = '<div class="cohort-stat-box"><strong>Log-rank test</strong>: χ² = ' + fmt(lr.chi2, 3) + ', df = ' + esc(lr.df) + ', p = <strong>' + fmtP(lr.p) + '</strong> (n = ' + esc(lr.n_subjects) + ', events = ' + esc(lr.n_events) + ')</div>';
      const hr = panel.hazard_ratio;
      if (hr) {
        statsHtml += '<div class="cohort-stat-box"><strong>Cox proportional hazards</strong> (' + esc(hr.comparison || 'hazard ratio') + '): HR = ' + fmt(hr.hr, 3) +
          (hr.ci_low != null ? ' (95% CI ' + fmt(hr.ci_low, 3) + '–' + fmt(hr.ci_high, 3) + ', p = ' + fmtP(hr.p) + ')' : '') + '</div>';
      }
      const box = $('#cohortFigureStats');
      if (box) box.innerHTML = statsHtml;
      const tab = $('#cohortFigureTable');
      if (tab) {
        tab.innerHTML = '<table class="data"><thead><tr><th>Stratum</th><th class="num">n</th><th class="num">%</th><th class="num">Events</th><th class="num">Censored</th><th class="num">Median survival (months)</th><th class="num">120-month survival</th><th class="num">Max follow-up (months)</th></tr></thead><tbody>' +
          strata.map(s => '<tr><td><span class="cohort-swatch" style="background:' + esc(s.color || '#64748b') + '"></span>' + esc(s.label) + '</td>' +
            '<td class="num">' + esc(s.n) + '</td><td class="num">' + (s.pct != null ? fmt(s.pct, 1) + '%' : '—') + '</td>' +
            '<td class="num">' + esc(s.events) + '</td><td class="num">' + esc(s.censored) + '</td>' +
            '<td class="num">' + (s.median_survival != null ? fmt(s.median_survival, 2) : 'not reached') + '</td>' +
            '<td class="num">' + (s.s120 != null ? fmt(100 * Number(s.s120), 1) + '%' : '—') + '</td>' +
            '<td class="num">' + fmt(s.max_time, 1) + '</td></tr>').join('') + '</tbody></table>';
      }
      const note = $('#cohortFigureNote');
      if (note) note.textContent = panel.note ? ('Note: ' + panel.note) : '';
    }

    function buildRulePayload(statusHost) {
      const rulePayload = [];
      for (let i = 0; i < state.rules.length; i++) {
        const r = state.rules[i];
        const sp = resolveSpeciesChoice(r.species, speciesCatalog);
        if (!sp) {
          statusEl(statusHost, 'Rule ' + (i + 1) + ': choose a species from the autocomplete list.', 'error');
          return null;
        }
        r.species = sp;
        const spInput = $('#cohortRulesHost .cohort-rule-species[data-i="' + i + '"]');
        if (spInput && spInput.value !== sp) spInput.value = sp;
        const basis = r.basis === 'time' ? 'time' : 'peak';
        if (basis === 'time' && !speciesApiAvailable) {
          statusEl(statusHost, 'Specific-time stratification requires the updated server (central app restart pending). Choose Peak for now.', 'error');
          return null;
        }
        const rr = speciesApiAvailable
          ? { species: sp, basis: basis, mode: r.mode, op: r.op }
          : { metric: 'peak_' + sp, mode: r.mode, op: r.op };
        if (basis === 'time') {
          const th = Number(r.time_h);
          if (r.time_h === '' || r.time_h === null || !Number.isFinite(th) || th < 0) {
            statusEl(statusHost, 'Rule ' + (i + 1) + ': enter a non-negative specific time in hours.', 'error');
            return null;
          }
          rr.time_h = th;
        }
        if (r.mode === 'custom') {
          const tv = Number(r.threshold);
          if (r.threshold === '' || r.threshold === null || !Number.isFinite(tv)) {
            statusEl(statusHost, 'Rule ' + (i + 1) + ': enter a numeric threshold for the custom split.', 'error');
            return null;
          }
          rr.threshold = tv;
        }
        rulePayload.push(rr);
      }
      return rulePayload;
    }
    async function runAnalysis(opts2) {
      opts2 = opts2 || {};
      const statusStrat = $('#cohortStratStatus'), statusReg = $('#cohortRegStatus');
      const includeReg = !!opts2.include_regression;
      const rulePayload = buildRulePayload(statusStrat);
      if (!rulePayload) return;
      if (state.busy) return;
      state.busy = true;
      const body = {
        survival_metric: state.selectedSurvival,
        rules: rulePayload,
        include_regression: includeReg
      };
      if (opts2.multivariate_metrics) body.multivariate_metrics = opts2.multivariate_metrics;
      try {
        if (opts2.multivariate_metrics) statusEl(statusReg, 'Fitting multivariable Cox model…', 'info');
        else if (includeReg) statusEl(statusReg, 'Running univariate Cox regression over all model predictors and updating the survival analysis…', 'info');
        else statusEl(statusStrat, 'Updating Kaplan–Meier plot and statistics…', 'info');
        const result = await fetchJSON('/api/results/' + encodeURIComponent(slug) + '/cohort/analysis', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        if (!result || result.ok === false) {
          const msg = (result && result.error) || 'Analysis could not be completed.';
          if (includeReg || opts2.multivariate_metrics) statusEl(statusReg, msg, 'error');
          else statusEl(statusStrat, msg, 'error');
          return;
        }
        state.analysis = result;
        renderStrata(result);
        if (includeReg) {
          state.regression = result.regression || [];
          state.selectedReg = new Set(Array.from(state.selectedReg).filter(m => state.regression.some(r => r.metric === m)));
          renderRegression();
          if (result.regression_error) statusEl(statusReg, result.regression_error, 'info');
          else statusEl(statusReg, 'Univariate Cox regression complete — ' + state.regression.length + ' predictors with finite estimates, ranked by p-value (BH q-values shown).', 'success');
        }
        if (opts2.multivariate_metrics) {
          state.multivariate = result.multivariate || null;
          renderMultivariate();
          if (result.multivariate && result.multivariate.error) statusEl(statusReg, 'Multivariable Cox: ' + result.multivariate.error, 'error');
          else statusEl(statusReg, 'Multivariable Cox model fitted with ' + (opts2.multivariate_metrics.length) + ' predictors.', 'success');
        }
        if (!includeReg && !opts2.multivariate_metrics) {
          statusEl(statusStrat, '', '');
          if (state.additionalResults) {
            state.additionalResults = null;
            const addHost = $('#cohortAdditionalResults');
            if (addHost) addHost.innerHTML = '';
            if (state.additionalOpen) statusEl($('#cohortAdditionalStatus'), 'Main stratification rules changed — click “Compare selected cohorts” to refresh the additional cohort plots.', 'info');
          }
        }
      } catch (e) {
        if (opts2.multivariate_metrics) statusEl(statusReg, 'Regression failed: ' + (e && e.message ? e.message : e), 'error');
        else if (includeReg) statusEl(statusReg, 'Regression failed: ' + (e && e.message ? e.message : e), 'error');
        else statusEl(statusStrat, 'Analysis failed: ' + (e && e.message ? e.message : e), 'error');
      } finally {
        state.busy = false;
      }
    }
    function renderRegression() {
      const bodyEl = $('#cohortRegBody');
      const q = (state.regSearch || '').trim().toLowerCase();
      const group = state.regFilter || 'all';
      let rows = state.regression || [];
      if (group !== 'all') rows = rows.filter(r => (r.group === group));
      if (q) rows = rows.filter(r => (String(r.metric) + ' ' + String(r.label || '')).toLowerCase().indexOf(q) !== -1);
      const shown = state.showAllReg ? rows : rows.slice(0, 100);
      if (!shown.length) {
        const err = state.analysis && state.analysis.regression_error;
        bodyEl.innerHTML = '<tr><td colspan="9" class="muted">' + esc(err || (state.regression.length ? 'No predictors match the current filter.' : 'No univariate Cox estimates available.')) + '</td></tr>';
        return;
      }
      bodyEl.innerHTML = shown.map(r => {
        const p = Number(r.p), qv = Number(r.q_value);
        const sigCls = Number.isFinite(p) && p < 0.05 ? ' cohort-sig' : '';
        return '<tr class="' + sigCls + '"><td><input type="checkbox" class="cohort-reg-check" data-metric="' + esc(r.metric) + '"' + (state.selectedReg.has(r.metric) ? ' checked' : '') + ' aria-label="Select ' + esc(r.metric) + '"></td>' +
          '<td><div><strong>' + esc(r.label || r.metric) + '</strong></div><div class="muted" style="font-size:11px"><code>' + esc(r.metric) + '</code></div></td>' +
          '<td>' + esc(r.group || '') + '</td><td class="num">' + esc(r.n) + ' / ' + esc(r.events) + '</td>' +
          '<td class="num">' + fmt(r.hr_per_sd, 3) + ' (' + fmt(r.ci_low, 3) + '–' + fmt(r.ci_high, 3) + ')</td>' +
          '<td class="num">' + fmt(r.z, 2) + '</td><td class="num">' + fmtP(p) + '</td><td class="num">' + fmtP(qv) + '</td><td class="num">' + (r.concordance != null ? fmt(r.concordance, 3) : '—') + '</td></tr>';
      }).join('');
    }
    function renderMultivariate() {
      const hostEl = $('#cohortMultiResult');
      const mv = state.multivariate;
      if (!mv) { hostEl.innerHTML = ''; return; }
      if (mv.error) { hostEl.innerHTML = '<div class="status-box error">' + esc(mv.error) + '</div>'; return; }
      hostEl.innerHTML = '<h3 style="margin-top:10px">Multivariable Cox model <span class="muted" style="font-weight:400;font-size:12.5px">n = ' + esc(mv.n) + ', events = ' + esc(mv.events) +
        ', concordance = ' + (mv.concordance != null ? fmt(mv.concordance, 3) : '—') + ', LR χ² = ' + fmt(mv.lr_stat, 3) + ' (df ' + esc(mv.lr_df) + ', p = ' + fmtP(mv.lr_p) + ')</span></h3>' +
        '<table class="data"><thead><tr><th>Predictor</th><th class="num">HR per SD</th><th class="num">95% CI</th><th class="num">z</th><th class="num">p</th></tr></thead><tbody>' +
        (mv.coefficients || []).map(c => '<tr><td>' + esc(c.label || c.metric) + '<div class="muted" style="font-size:11px"><code>' + esc(c.metric) + '</code></div></td><td class="num">' + fmt(c.hr_per_sd, 3) + '</td><td class="num">' + (c.ci_low != null ? fmt(c.ci_low, 3) + '–' + fmt(c.ci_high, 3) : '—') + '</td><td class="num">' + fmt(c.z, 2) + '</td><td class="num">' + fmtP(c.p) + '</td></tr>').join('') +
        '</tbody></table>';
    }
    function renderPatients(q) {
      q = (q || '').trim().toLowerCase();
      const rows = patients.filter(p => {
        if (!q) return true;
        const hay = [p.patient_id, p.status, (p.sample_ids || []).join(' '), JSON.stringify(p.clinical || {}), JSON.stringify(p.survival || {}), (p.assigned_mutations || []).map(m => m.gene + ' ' + m.alteration + ' ' + m.parameter).join(' ')].join(' ').toLowerCase();
        return hay.indexOf(q) !== -1;
      });
      $('#cohortPatientsBody').innerHTML = rows.map(p => {
        const surv = p.survival || {};
        let row = '<tr><td><code>' + esc(p.patient_id) + '</code></td><td>' + esc((p.sample_ids || []).join(', ') || '—') + '</td><td>' + (p.status === 'completed' ? '<span class="badge done">completed</span>' : '<span class="badge failed">failed</span>' + (p.error ? ' <span class="muted" style="font-size:11px">' + esc(p.error) + '</span>' : '')) + '</td>';
        clinicalMetrics.forEach(m => {
          const sv = surv[m.id] || {};
          row += '<td class="num">' + (sv.time != null ? fmt(sv.time, 2) : '—') + '</td><td>' + (sv.event === 1 ? 'event' : (sv.event === 0 ? 'censored' : '—')) + '</td>';
        });
        const clinKeys = Object.keys(p.clinical || {}).slice(0, 5).map(k => k + '=' + p.clinical[k]).join('; ');
        const mutsTip = (p.assigned_mutations || []).slice(0, 12).map(m => m.gene + ' ' + m.alteration + ' → ' + m.parameter + ' ×' + m.amount).join('\n');
        row += '<td class="num">' + esc(p.mutation_count || 0) + '</td><td class="num" title="' + esc(mutsTip) + '">' + esc(Object.keys(p.param_mods || {}).length) + '</td><td class="muted" style="font-size:11.5px">' + esc(clinKeys) + '</td><td>' + (p.output_dir ? '<a href="/api/results/' + encodeURIComponent(slug) + '/cohort/file/' + encodeURIComponent(p.output_dir) + '/series.csv" title="Per-patient outputs are stored under ' + esc(p.output_dir) + ' in the result directory">series.csv</a>' : '—') + '</td></tr>';
        return row;
      }).join('') || '<tr><td colspan="' + (8 + clinicalMetrics.length * 2) + '" class="muted">No patients match.</td></tr>';
      const cnt = $('#cohortPatientCount');
      if (cnt) cnt.textContent = rows.length + ' / ' + patients.length + ' patients';
    }
    async function loadSeries(speciesOverride) {
      const input = $('#cohortSeriesSpecies');
      const raw = speciesOverride !== undefined ? speciesOverride : (input ? input.value : '');
      const sp = resolveSpeciesChoice(raw, speciesCatalog);
      const statusNode = $('#cohortSeriesStatus');
      const btn = $('#cohortSeriesPlotBtn');
      if (!sp) {
        statusEl(statusNode, 'Unknown species "' + String(raw || '').trim() + '". Choose a species from the autocomplete list.', 'error');
        return;
      }
      if (input) input.value = sp;
      if (btn) btn.disabled = true;
      try {
        if (!speciesApiAvailable) {
          state.seriesSpecies = sp;
          state.seriesData = null;
          drawCohortTrajectories($('#cohortSeriesCanvas'), null);
          const heading = $('#cohortSeriesHeading');
          if (heading) heading.textContent = sp === 'n_tumour' ? 'Patient tumour cell numbers' : 'Patient ' + sp + ' trajectories';
          const info = $('#cohortSeriesInfo');
          if (info) info.textContent = '';
          const note = $('#cohortSeriesNote');
          if (note) note.textContent = 'Per-patient trajectories require the updated server (central app restart pending).';
          statusEl(statusNode, '', '');
          return;
        }
        if (statusNode) statusEl(statusNode, 'Loading per-patient ' + sp + ' trajectories…', 'info');
        const data = await fetchJSON('/api/results/' + encodeURIComponent(slug) + '/cohort/series?species=' + encodeURIComponent(sp));
        state.seriesSpecies = sp;
        state.seriesData = data;
        drawCohortTrajectories($('#cohortSeriesCanvas'), data);
        const heading = $('#cohortSeriesHeading');
        if (heading) heading.textContent = sp === 'n_tumour' ? 'Patient tumour cell numbers' : 'Patient ' + sp + ' trajectories';
        const nP = Number(data && data.n_patients) || 0;
        const info = $('#cohortSeriesInfo');
        if (info) info.textContent = nP ? (nP + ' patient' + (nP === 1 ? '' : 's')) : '';
        const note = $('#cohortSeriesNote');
        if (note) {
          if (!nP) {
            note.textContent = 'No per-patient time-course files are stored for this cohort result, so trajectories cannot be plotted.';
          } else {
            let txt = 'Each coloured line is one patient; black line = cohort mean. n = ' + nP + ' patients';
            if (data.time_min != null && data.time_max != null) txt += ' · time range ' + fmt(data.time_min, 1) + '–' + fmt(data.time_max, 1) + ' h';
            note.textContent = txt + '.';
          }
        }
        statusEl(statusNode, '', '');
      } catch (e) {
        statusEl(statusNode, 'Could not load per-patient trajectories: ' + (e && e.message ? e.message : e), 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    }
    const seriesInputEl = $('#cohortSeriesSpecies');
    const seriesBtnEl = $('#cohortSeriesPlotBtn');
    if (seriesInputEl) {
      seriesInputEl.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); loadSeries(); } });
      seriesInputEl.addEventListener('change', () => {
        const sp = resolveSpeciesChoice(seriesInputEl.value, speciesCatalog);
        if (sp && sp !== state.seriesSpecies) loadSeries(sp);
      });
    }
    if (seriesBtnEl) seriesBtnEl.addEventListener('click', () => loadSeries());
    $('#cohortPatientSearch').addEventListener('input', e => renderPatients(e.target.value));
    $('#cohortSurvivalSelect').addEventListener('change', e => { state.selectedSurvival = e.target.value; });
    $('#cohortRunAnalysis').addEventListener('click', () => runAnalysis({ include_regression: false }));
    $('#cohortRegGroup').addEventListener('change', e => { state.regFilter = e.target.value; renderRegression(); });
    $('#cohortRegSearch').addEventListener('input', e => { state.regSearch = e.target.value || ''; renderRegression(); });
    $('#cohortShowAllReg').addEventListener('change', e => { state.showAllReg = !!e.target.checked; renderRegression(); });
    $('#cohortRunRegression').addEventListener('click', async () => {
      if (!state.analysis || !state.analysis.regression) {
        await runAnalysis({ include_regression: true });
      } else {
        await runAnalysis({ include_regression: true });
      }
    });
    $('#cohortRegBody').addEventListener('change', e => {
      const cb = e.target.closest('.cohort-reg-check');
      if (!cb) return;
      const m = cb.getAttribute('data-metric');
      if (cb.checked) state.selectedReg.add(m); else state.selectedReg.delete(m);
      $('#cohortMultiNote').textContent = state.selectedReg.size ? state.selectedReg.size + ' predictor(s) selected' : '';
    });
    $('#cohortFitMulti').addEventListener('click', async () => {
      const sel = Array.from(state.selectedReg);
      if (!sel.length) { statusEl($('#cohortRegStatus'), 'Select at least one predictor in the regression table first.', 'error'); return; }
      if (sel.length > 12) { statusEl($('#cohortRegStatus'), 'Select at most 12 predictors for the multivariable Cox model.', 'error'); return; }
      await runAnalysis({ include_regression: true, multivariate_metrics: sel });
    });
    if (figurePresets && $('#cohortFigureTabs')) {
      $('#cohortFigureTabs').addEventListener('click', e => {
        const btn = e.target.closest('.figure-km-tab');
        if (!btn) return;
        renderFigurePanel(btn.getAttribute('data-panel-id'));
      });
    }
    if ($('#cohortAdditionalToggle')) {
      $('#cohortAdditionalToggle').addEventListener('click', async () => {
        const panel = $('#cohortAdditionalPanel');
        if (!panel) return;
        panel.classList.toggle('hidden-section');
        state.additionalOpen = !panel.classList.contains('hidden-section');
        if (state.additionalOpen && !state.additionalLoaded) await loadAdditionalRuns();
      });
    }
    if ($('#cohortAdditionalRefresh')) {
      $('#cohortAdditionalRefresh').addEventListener('click', () => loadAdditionalRuns());
    }
    if ($('#cohortAdditionalList')) {
      $('#cohortAdditionalList').addEventListener('change', e => {
        const cb = e.target.closest('.cohort-additional-check');
        if (!cb) return;
        const s = cb.getAttribute('data-slug');
        if (!s) return;
        if (cb.checked) state.additionalSelected.add(s);
        else state.additionalSelected.delete(s);
      });
    }
    if ($('#cohortAdditionalRun')) {
      $('#cohortAdditionalRun').addEventListener('click', () => runAdditionalComparison());
    }
    renderRules();
    renderPatients('');
    loadSeries(defaultSeriesSpecies).catch(() => {});
    if (figurePresets) {
      renderFigurePanel(state.activeFigurePanelId);
    } else {
      // Auto-run initial KM + regression analysis for ordinary cohort runs
      runAnalysis({ include_regression: true }).catch(() => {});
    }
  };
})();
