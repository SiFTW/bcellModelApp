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

  const MODULE_STYLES = {
    'TLR': { fill: '#e3f1df', stroke: '#6aa84f', label: '#3d6b2e' },
    'BCR': { fill: '#dce9f7', stroke: '#4a86c5', label: '#2c5c8f' },
    'NFkB-new': { fill: '#ffe9d5', stroke: '#d9822b', label: '#9c5513' },
    'cellCycle': { fill: '#d9eaf7', stroke: '#4a90c2', label: '#245d8a' },
    'apoptosis-new': { fill: '#e4efe0', stroke: '#789f6b', label: '#44683b' },
    'differentiation': { fill: '#eae0f6', stroke: '#8e6bbf', label: '#5e4087' },
    'linking': { fill: '#f2f5f8', stroke: '#5d6b7a', label: '#334155' }
  };
  function moduleStyle(name) {
    name = String(name || '');
    if (MODULE_STYLES[name]) return MODULE_STYLES[name];
    const low = name.toLowerCase();
    if (low.indexOf('link') !== -1) return MODULE_STYLES.linking;
    if (low.indexOf('nf') !== -1 || low.indexOf('nfkb') !== -1) return MODULE_STYLES['NFkB-new'];
    if (low.indexOf('apop') !== -1) return MODULE_STYLES['apoptosis-new'];
    if (low.indexOf('cycl') !== -1 || low.indexOf('cell') !== -1) return MODULE_STYLES.cellCycle;
    if (low.indexOf('diff') !== -1) return MODULE_STYLES.differentiation;
    if (low.indexOf('tlr') !== -1) return MODULE_STYLES.TLR;
    if (low.indexOf('bcr') !== -1) return MODULE_STYLES.BCR;
    const h = hashInt(name);
    const pal = Object.values(MODULE_STYLES);
    return pal[h % pal.length];
  }
  function labelWidthFor(nm) { return Math.max(46, Math.min(160, 8.2 * String(nm || '').length + 16)); }
  function zoneHeight(n, cols) { return Math.max(70, 28 + Math.ceil(Math.max(1, n) / Math.max(1, cols)) * 32 + 10); }

  function isLinkingName(name) { return /^link/i.test(String(name || '')); }
  function moduleDisplayName(name) {
    const n = String(name === null || name === undefined ? '' : name);
    const map = {
      'TLR': 'TLR', 'BCR': 'BCR', 'NFkB-new': 'NF-κB', 'NFkB': 'NF-κB',
      'cellCycle': 'Cell cycle', 'apoptosis-new': 'Apoptosis', 'differentiation': 'Differentiation'
    };
    if (map[n]) return map[n];
    if (isLinkingName(n)) return 'Linking (' + n + ')';
    return n;
  }
  function fateOwnerModule(name) {
    const n = String(name || '');
    if (/^(Cdh1|Mass|newSwitch|r31switch|GM|Rb|cMyc|fateSwitch)$/.test(n)) return 'cellCycle';
    if (/^(CPARP|Bcl2c|BclxL|Mcl1|Bcl2t|Bclxlt|Mcl1t)$/.test(n)) return 'apoptosis-new';
    if (/^(IRF4|Blimp1|Pax5|Bcl6|AID)$/.test(n)) return 'differentiation';
    if (n === 'NIK') return 'NFkB-new';
    return '';
  }
  function crossLinkGroups(ov) {
    ov = ov || {};
    const links = Array.isArray(ov.cross_links) ? ov.cross_links : [];
    const groups = [], byKey = new Map();
    links.forEach((l, idx) => {
      const from = (l.from_modules || []).slice();
      const to = (l.to_modules || []).slice();
      const key = from.slice().sort().join('+') + '->' + to.slice().sort().join('+');
      let g = byKey.get(key);
      if (!g) {
        g = { key: key, fromModules: from, toModules: to, fromSpecies: [], toSpecies: [], reactions: [], rows: [],
              effects: [], indices: [], count: 0 };
        byKey.set(key, g);
        groups.push(g);
      }
      g.indices.push(idx); g.count++;
      (l.from_species || []).forEach(sp => { if (g.fromSpecies.indexOf(sp) === -1) g.fromSpecies.push(sp); });
      (l.to_species || []).forEach(sp => { if (g.toSpecies.indexOf(sp) === -1) g.toSpecies.push(sp); });
      if (l.effect && g.effects.indexOf(l.effect) === -1) g.effects.push(l.effect);
      if (l.row_index !== undefined && l.row_index !== null && g.rows.indexOf(l.row_index) === -1) g.rows.push(l.row_index);
      g.reactions.push(l);
    });
    const order = { 'NFkB-new': 0, 'TLR': 1, 'BCR': 2, 'apoptosis-new': 3, 'cellCycle': 4, 'differentiation': 5 };
    const rank = m => order[m] !== undefined ? order[m] : 9;
    groups.sort((a, b) => {
      const ta = Math.min.apply(null, a.toModules.map(rank).concat([9]));
      const tb = Math.min.apply(null, b.toModules.map(rank).concat([9]));
      if (ta !== tb) return ta - tb;
      const fa = Math.min.apply(null, a.fromModules.map(rank).concat([9]));
      const fb = Math.min.apply(null, b.fromModules.map(rank).concat([9]));
      return fa - fb;
    });
    return groups;
  }
  function fitListText(list, maxChars) {
    const arr = (list || []).map(String);
    if (!arr.length) return '';
    let out = '';
    for (let i = 0; i < arr.length; i++) {
      const next = out ? out + ', ' + arr[i] : arr[i];
      if (next.length > maxChars) {
        const rem = arr.length - i;
        if (!out) return arr[i].slice(0, Math.max(4, maxChars - 4)) + '…';
        return out + ' +' + rem + ' more';
      }
      out = next;
    }
    return out;
  }
  function routeSpeciesLine(g, maxChars) {
    const fromTxt = fitListText(g.fromSpecies, Math.max(16, Math.floor(maxChars * 0.42)));
    const toTxt = fitListText(g.toSpecies, Math.max(16, maxChars - fromTxt.length - 4));
    if (fromTxt && toTxt) return fromTxt + ' → ' + toTxt;
    return fromTxt ? fromTxt + ' → (target)' : '→ ' + toTxt;
  }
  function moduleKeyLine(name) {
    const map = {
      'TLR': 'CD14/TLR4 → MYD88 · TRIF → TAK1 / IKK',
      'BCR': 'BCR signalosome → TAK1 / IKK_on',
      'NFkB-new': 'IKK_on → IκB degradation → Rel/NF-κB dimers',
      'differentiation': 'Pax5 · Bcl6 · IRF4 · Blimp1',
      'apoptosis-new': 'DISC · Bcl-2 family · caspase cascade → CPARP',
      'cellCycle': 'cycD/E/A/B · p27 · Cdh1 · Mass / fate switch'
    };
    return map[String(name || '')] || 'Click to open reactions, species and regulation';
  }

  function buildZoneLayout(g) {
    const mname = String(g.module_name || (g.module && g.module.name) || g.module_id || '');
    const nodeSpecies = (g.nodes || []).filter(n => n.type === 'species' || n.kind === 'species');
    const names = nodeSpecies.map(n => n.name);
    const nameSet = new Set(names);
    const used = new Set();
    const pos = {}, posStyle = {}, zones = [];
    let W = 1200, H = 560;
    const baseStyle = moduleStyle(mname);
    function pick(list) {
      const out = [];
      (list || []).forEach(n => { if (nameSet.has(n) && !used.has(n) && out.indexOf(n) === -1) out.push(n); });
      return out;
    }
    function addZone(label, x, y, w, cols, ns, style, minH) {
      ns = (ns || []).filter(n => nameSet.has(n) && !used.has(n));
      if (!ns.length) return null;
      ns.forEach(n => used.add(n));
      const st = style || baseStyle;
      const h = Math.max(zoneHeight(ns.length, cols), minH || 0);
      const rows = Math.max(1, Math.ceil(ns.length / cols));
      const padX = 12, padTop = 28, padBottom = 10;
      const cw = (w - padX * 2) / cols;
      const ch = (h - padTop - padBottom) / rows;
      ns.forEach((nm, i) => {
        const r = Math.floor(i / cols), c = i % cols;
        pos[nm] = { x: x + padX + (c + 0.5) * cw, y: y + padTop + (r + 0.5) * ch };
        posStyle[nm] = st;
      });
      zones.push({ label, x, y, w, h, cols, names: ns, style: st });
      return zones[zones.length - 1];
    }

    if (isLinkingName(mname)) {
      W = 1400;
      const stUp = { fill: '#e8f0fb', stroke: '#5b7fb0', label: '#2c5c8f' };
      const stCell = moduleStyle('cellCycle');
      const stApop = moduleStyle('apoptosis-new');
      const stDiff = moduleStyle('differentiation');
      const stNf = moduleStyle('NFkB-new');
      let ly = 50, ry = 50;
      function leftZone(label, cols, ns, style) {
        const z = addZone(label, 40, ly, 650, cols, ns, style);
        if (z) ly = z.y + z.h + 28;
        return z;
      }
      function rightZone(label, cols, ns, style) {
        const z = addZone(label, 720, ry, 640, cols, ns, style);
        if (z) ry = z.y + z.h + 28;
        return z;
      }
      leftZone('TLR / BCR upstream — IKK & TAK1', 4, pick(['IKK_on', 'IKK_off', 'TAK1', 'TAK1C', 'TAK1p', 'TAK1pC', 'TRAF6s', 'Cp', 'CpB', 'CpM', 'CpBM']), stUp);
      rightZone('→ Cell cycle / proliferation', 3, pick(['cycD', 'Cycdt', 'p27', 'cMyc', 'cMyct', 'Mass', 'GM', 'newSwitch', 'r31switch', 'fateSwitch', 'RasP']), stCell);
      rightZone('→ Apoptosis / Bcl-2 family', 2, pick(['L', 'Bcl2t', 'Bclxlt', 'Mcl1t']), stApop);
      rightZone('→ Differentiation / A20 feedback', 2, pick(['A20', 'tA20', 'IRF4', 'Blimp1']), stDiff);
      rightZone('Rel / NF-κB monomers (shared)', 2, pick(['RelA', 'cRel']), stNf);
      // remaining linking species: IκB-bound Rel dimers and free NF-κB dimers exported to NF-κB
      const dimers = names.filter(n => !used.has(n));
      leftZone('→ NF-κB — dimers & IκB complexes', 4, dimers, stNf);
      H = Math.max(ly, ry) + 34;
    } else if (mname === 'TLR') {
      W = 1120;
      addZone('Endosome — receptor complex', 40, 50, 500, 4, pick(['CD14', 'CD14LPS', 'TLR4', 'TLR4LPS', 'CD14LPSen', 'TLR4en', 'TLR4LPSen']));
      addZone('Cytoplasm — adaptors & TAK1', 40, 250, 500, 3, pick(['MYD88', 'MYD88s', 'TRIF', 'TRIFs', 'TRAF6', 'TRAF6s', 'TAK1', 'TAK1p', 'TAK1pC', 'cbswitch']), null, 170);
      addZone('IRF3 / IKK signalling', 585, 50, 480, 3, pick(['TBK1', 'TBK1s', 'IRF3', 'IRF3s', 'IRF3n', 'IRF3ns', 'IKK_off', 'IKK_i', 'IKK_on']), null, 180);
    } else if (mname === 'BCR') {
      W = 1120;
      addZone('BCR / co-receptor complexes', 50, 50, 640, 4, pick(['C', 'CB', 'CM', 'CBM', 'Cp', 'CpB', 'CpM', 'CpBM', 'B', 'BM', 'M']), null, 180);
      addZone('TAK1 / IKK output', 740, 50, 320, 2, pick(['TAK1', 'TAK1C', 'TAK1p', 'TAK1pC', 'IKK_on']), null, 170);
    } else if (mname === 'differentiation') {
      W = 1000;
      addZone('Transcription factor network', 50, 50, 900, 4, pick(['Pax5', 'Bcl6', 'RelA', 'cRel', 'IRF4', 'Blimp1', 'AID']), null, 130);
    } else if (mname === 'cellCycle') {
      W = 1140;
      addZone('G1 phase', 40, 50, 360, 2, pick(['cycD', 'p27', 'p27_cycD_Cdk2', 'cycE', 'p27_cycE_Cdk2', 'E2F', 'E2F_Rb', 'Rb', 'HypoP_Rb', 'pE2F', 'pE2F_Rb']), { fill: '#d9eaf7', stroke: '#4a90c2', label: '#245d8a' }, 260);
      addZone('S phase', 430, 50, 300, 2, pick(['cycA', 'p27_cycA_Cdk2', 'Cdc20', 'Cdc20t']), { fill: '#dff0e6', stroke: '#4f9d6c', label: '#2f6b45' }, 190);
      addZone('G2 phase', 760, 50, 320, 2, pick(['cycB', 'Cdh1', 'ERG', 'DRG']), { fill: '#e6e4f5', stroke: '#7b6bbf', label: '#514187' }, 220);
      addZone('M phase / fate switches', 430, 300, 300, 2, pick(['PPX', 'IEP', 'Mass', 'GM', 'newSwitch', 'r31switch']), { fill: '#fde6e4', stroke: '#c96b62', label: '#8a3c35' }, 210);
    } else if (mname === 'NFkB-new') {
      W = 1380;
      const transcripts = pick(names.filter(n => /^t[A-Za-z]/.test(n)));
      const nik = pick(['NIK', 'IkBdNIK', 'p100NIK', 'p100', 'p100n', 'p52', 'p52n', 'p52p52', 'p52np52n']);
      const freeIkb = pick(['IkBa', 'IkBan', 'IkBb', 'IkBbn', 'IkBe', 'IkBen', 'IkBd', 'IkBdn']);
      const monomers = pick(['RelA', 'RelAn', 'RelB', 'RelBn', 'cRel', 'cReln', 'p50', 'p50n']);
      const rest = names.filter(n => !used.has(n));
      const nuclear = [], dimers = [];
      rest.forEach(nm => { if (/n$/.test(nm) || /nIkB/.test(nm)) nuclear.push(nm); else dimers.push(nm); });
      let y = 50;
      const z1 = addZone('Transcription / feedback', 40, y, 900, 4, transcripts);
      const z2 = addZone('NIK / p100 processing', 970, y, 370, 2, nik);
      y += Math.max((z1 && z1.h) || 0, (z2 && z2.h) || 0) + 30;
      const z3 = addZone('I\u03baB family', 40, y, 900, 4, freeIkb);
      y += ((z3 && z3.h) || 0) + 30;
      const z4 = addZone('Rel / NF-\u03baB monomers', 40, y, 335, 2, monomers);
      const z5 = addZone('Cytoplasmic dimers & I\u03baB complexes', 405, y, 935, 5, dimers);
      y = Math.max(y + ((z4 && z4.h) || 0), y + ((z5 && z5.h) || 0)) + 30;
      const z6 = addZone('Nucleus \u2014 DNA-bound dimers', 40, y, 1300, 6, nuclear, { fill: '#e8f1fb', stroke: '#4a76b8', label: '#2f5b8c' });
      H = y + ((z6 && z6.h) || 80) + 40;
    } else if (mname === 'apoptosis-new') {
      W = 1440;
      const rec = pick(['L', 'L_R', 'DIS', 'DISC', 'flip', 'flip_DISC', 'DISC_pC8', 'Bid', 'Bid_C8', 'tBid', 'pC8', 'C8', 'BAR', 'BAR_C8', 'tBidm']);
      const rest = names.filter(n => !used.has(n));
      const mito = [], casp = [], bcl = [];
      rest.forEach(nm => {
        if (/^(Mito|AMito|mCytoC|mSMac|AMito_mCytoC|AMito_mSMac)$/.test(nm) || /CytoC|SMac/.test(nm)) mito.push(nm);
        else if (/^(Procasp9|Apaf|Apop|XIAP|C3|C6|pC3|pC6|C3_U|PARP|CPARP)/.test(nm)) casp.push(nm);
        else bcl.push(nm);
      });
      const recH = zoneHeight(rec.length, 4);
      const bclH = zoneHeight(bcl.length, 5);
      const mitoH = zoneHeight(mito.length, 4);
      const caspAll = casp.slice();
      // keep CPARP at the end of the caspase/effector zone if present
      const leftX = 40, leftW = 660, rightX = 735, rightW = 650;
      addZone('Receptor / DISC / initiator', leftX, 50, leftW, 4, pick(rec), null, recH);
      addZone('Bcl-2 family & complexes', leftX, 50 + recH + 34, leftW, 5, pick(bcl), null, bclH);
      addZone('Mitochondria / apoptosome / XIAP', rightX, 50, rightW, 4, pick(mito), { fill: '#eef2ec', stroke: '#789f6b', label: '#44683b' }, mitoH);
      addZone('Caspase cascade & cell death', rightX, 50 + mitoH + 34, rightW, 4, pick(caspAll), { fill: '#f3eff7', stroke: '#8b6bb8', label: '#5b3f86' }, Math.max(190, zoneHeight(caspAll.length, 4)));
      H = Math.max(50 + recH + 34 + bclH, 50 + mitoH + 34 + zoneHeight(caspAll.length, 4)) + 50;
    } else {
      // generic structured grid
      W = 1200;
      const cols = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, names.length) * 1.6)));
      const rows = Math.max(1, Math.ceil(names.length / cols));
      const h = 50 + rows * 46 + 40;
      addZone(mname || 'Species', 40, 50, W - 80, cols, names.slice(), baseStyle, h - 80);
      H = h;
    }
    // place any remaining species in a fallback zone
    const left = names.filter(n => !used.has(n));
    if (left.length) {
      const maxBottom = zones.reduce((m, z) => Math.max(m, z.y + z.h), 0);
      const cols = Math.max(3, Math.ceil(Math.sqrt(left.length * 1.5)));
      const zf = addZone('Other species', 40, maxBottom + 26, Math.max(600, W - 80), cols, left, baseStyle);
      if (zf) H = Math.max(H, zf.y + zf.h + 30);
    }
    const maxH = zones.reduce((m, z) => Math.max(m, z.y + z.h), 0);
    if (mname === 'NFkB-new' || mname === 'apoptosis-new' || isLinkingName(mname)) H = Math.max(H, maxH + 36);
    else H = Math.max(220, maxH + 36);
    return { pos, posStyle, zones, W, H };
  }

  function roundedOrthoPath(pts, radius) {
    pts = (pts || []).filter((p, i, arr) => i === 0 || Math.abs(p.x - arr[i - 1].x) > 0.5 || Math.abs(p.y - arr[i - 1].y) > 0.5);
    if (pts.length < 2) return '';
    const r = radius === undefined ? 5 : radius;
    let d = 'M ' + pts[0].x.toFixed(1) + ' ' + pts[0].y.toFixed(1);
    for (let i = 1; i < pts.length - 1; i++) {
      const p0 = pts[i - 1], p1 = pts[i], p2 = pts[i + 1];
      const v1x = p1.x - p0.x, v1y = p1.y - p0.y, v2x = p2.x - p1.x, v2y = p2.y - p1.y;
      const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
      const rr = Math.min(r, l1 / 2, l2 / 2);
      if (rr < 0.5) { d += ' L ' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1); continue; }
      const ax = p1.x - (v1x / l1) * rr, ay = p1.y - (v1y / l1) * rr;
      const bx = p1.x + (v2x / l2) * rr, by = p1.y + (v2y / l2) * rr;
      d += ' L ' + ax.toFixed(1) + ' ' + ay.toFixed(1) + ' Q ' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1) + ' ' + bx.toFixed(1) + ' ' + by.toFixed(1);
    }
    const last = pts[pts.length - 1];
    d += ' L ' + last.x.toFixed(1) + ' ' + last.y.toFixed(1);
    return d;
  }
  function orthoPoints(a, b, hash) {
    const dx = b.x - a.x, dy = b.y - a.y;
    if (Math.abs(dx) < 2 || Math.abs(dy) < 2) return [a, b];
    const lane = ((hash % 7) - 3) * 3;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const midX = a.x + dx * 0.5 + lane;
      return [a, { x: midX, y: a.y }, { x: midX, y: b.y }, b];
    }
    const midY = a.y + dy * 0.5 + lane;
    return [a, { x: a.x, y: midY }, { x: b.x, y: midY }, b];
  }
  function rectEdgePoint(p, target, w, h) {
    const dx = target.x - p.x, dy = target.y - p.y;
    const sx = dx >= 0 ? 1 : -1, sy = dy >= 0 ? 1 : -1;
    if (Math.abs(dx) * h >= Math.abs(dy) * w) return { x: p.x + sx * (w / 2 + 2), y: p.y };
    return { x: p.x, y: p.y + sy * (h / 2 + 2) };
  }
  function arrowPolygon(x1, y1, x2, y2, size, color) {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const s = size || 7;
    const xa = x2 - Math.cos(ang) * s, ya = y2 - Math.sin(ang) * s;
    const px = Math.cos(ang + Math.PI / 2) * s * 0.48, py = Math.sin(ang + Math.PI / 2) * s * 0.48;
    return '<polygon points="' + x2.toFixed(1) + ',' + y2.toFixed(1) + ' ' + (xa + px).toFixed(1) + ',' + (ya + py).toFixed(1) + ' ' + (xa - px).toFixed(1) + ',' + (ya - py).toFixed(1) + '" fill="' + color + '"/>';
  }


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
      if (state.currentModule) {
        return '<div class="sbgn-legend">' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e8f0fb;border:1px solid #5b7fb0"></span> Functional zone</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:1px solid #334155"></span> Species</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e7f4f1;border:1px solid #1b7a6e"></span> Fate species</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#f5f3ff;border:1px solid #5b4b9a"></span> Shared / exported</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:2px solid #334155"></span> Reaction</span>' +
          '<span class="sbgn-legend-item"><span style="display:inline-block;width:22px;border-top:2px dashed #1b7a6e"></span> Modulation</span>' +
          '<span class="muted" style="margin-left:auto">Click a species node, reaction square or arrow to inspect' + (state.mode === 'edit' ? ' and edit its CSV rows.' : ' its reactions and parameters.') + '</span>' +
          '</div>';
      }
      return '<div class="sbgn-legend">' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e3f1df;border:1px solid #6aa84f"></span> Module</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e8f0fb;border:1px solid #5b7fb0"></span> Functional zone</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#fff6dd;border:1px dashed #b07a00"></span> Input curve</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e7f4f1;border:1px solid #1b7a6e"></span> Fate species</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:1px solid #334155"></span> Species</span>' +
        '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:2px solid #334155"></span> Reaction</span>' +
        '<span class="sbgn-legend-item"><span style="display:inline-block;width:22px;border-top:2px dashed #1b7a6e"></span> Regulation / linking</span>' +
        '<span class="muted" style="margin-left:auto">Click a module to open its reactions. Click a linking route to inspect the regulating species' + (state.mode === 'edit' ? '. Edit mode lets you edit CSV rows.' : '.') + '</span>' +
        '</div>';
    }

    function overviewObject() { return (state.overview && (state.overview.overview || state.overview)) || {}; }
    function routeGroups() { return crossLinkGroups(overviewObject()); }
    function findRouteGroup(key) { return routeGroups().find(g => g.key === key) || null; }
    function wireRouteButtons(root) {
      if (!root) return;
      root.querySelectorAll('[data-inspect-route]').forEach(btn => {
        if (btn._routeWired) return;
        btn._routeWired = true;
        btn.addEventListener('click', () => {
          const gr = findRouteGroup(btn.getAttribute('data-inspect-route'));
          if (gr) { markSelectedSvg({ crossKey: gr.key }); renderCrossLinkInspector(gr); }
        });
      });
    }
    function routeListHtml(groups, title) {
      if (!groups || !groups.length) return '';
      let html = '<div class="ui-inspector-section"><h4>' + xesc(title || 'Cross-module regulation') + '</h4><div class="sbgn-param-list">';
      groups.forEach(gr => {
        const fromLbl = gr.fromModules.map(moduleDisplayName).join(' + ');
        const toLbl = gr.toModules.map(moduleDisplayName).join(' + ');
        html += '<button type="button" class="small sbgn-route-btn" data-inspect-route="' + xesc(gr.key) + '" style="text-align:left;white-space:normal">' +
          '<strong>' + xesc(fromLbl) + ' → ' + xesc(toLbl) + '</strong><br><span class="muted">' + xesc(routeSpeciesLine(gr, 68)) + ' · ' + gr.count + ' reaction' + (gr.count === 1 ? '' : 's') + '</span></button>';
      });
      html += '</div></div>';
      return html;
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
      const groups = crossLinkGroups(ov);
      const inputs = ov.input_entries || [];
      const fates = ov.fate_species || [];
      const W = 1240;
      // Reference-inspired logical module arrangement: receptors on top, NF-kB hub in the middle,
      // linking hub below it, differentiation to the left, apoptosis and cell cycle along the bottom.
      const KNOWN = {
        'TLR': { x: 215, y: 92, w: 250, h: 96 },
        'BCR': { x: 730, y: 92, w: 260, h: 96 },
        'NFkB-new': { x: 480, y: 272, w: 300, h: 104 },
        'differentiation': { x: 188, y: 512, w: 205, h: 96 },
        'apoptosis-new': { x: 230, y: 730, w: 280, h: 96 },
        'cellCycle': { x: 700, y: 730, w: 290, h: 96 }
      };
      const hasLink = !!(linking && (linking.name || linking.id));
      const linkId = hasLink ? String(linking.id || linking.name) : '';
      const shownRows = hasLink ? Math.min(8, Math.max(1, groups.length)) : 0;
      const linkH = Math.max(176, 58 + shownRows * 30 + 16 + (groups.length > shownRows ? 16 : 0));
      const linkPos = hasLink ? { x: 460, y: 420, w: 484, h: linkH, cx: 702, cy: 420 + linkH / 2, openKey: linkId, isLinkBox: true, m: { id: linkId, name: 'Linking module', is_linking: true, stats: linking.stats || {} } } : null;
      const pos = {};
      const boxes = [];
      let knownCount = 0;
      modules.forEach(m => {
        const key = String(m.name || m.id || '');
        if (!key) return;
        let p = KNOWN[key] ? Object.assign({}, KNOWN[key]) : null;
        if (p) knownCount++;
        if (!p) p = { x: 0, y: 0, w: 300, h: 96, fallback: true };
        p.m = m; p.openKey = String(m.id || m.name || key); p.key = key;
        pos[key] = p; pos[p.openKey] = p; pos[m.id || key] = p;
        boxes.push(p);
      });
      // Any custom/unknown modules get tidy grid slots in free space.
      const extraW = modules.some(m => !KNOWN[String(m.name || m.id || '')]);
      let ex = 215, ey = knownCount ? Math.max(856, ...boxes.map(b => (b.fallback ? 0 : b.y + b.h)) + 44) : 100, ecol = 0;
      boxes.forEach(p => {
        if (!p.fallback) return;
        p.x = ex; p.y = ey;
        ex += 280 + 28; ecol++;
        if (ecol >= 3) { ecol = 0; ex = 215; ey += 120; }
      });
      if (hasLink) {
        pos[linkId] = linkPos;
        if (linking.name) pos[String(linking.name)] = linkPos;
        if (linking.id) pos[String(linking.id)] = linkPos;
      }
      function findPos(name) {
        if (!name) return null;
        const n = String(name);
        if (pos[n]) return pos[n];
        if (hasLink && (n === linkId || n === linking.name || n === linking.id)) return linkPos;
        const hit = Object.keys(pos).find(k => {
          const p = pos[k];
          return p && p.m && !p.isLinkBox && (String(p.m.id) === n || String(p.m.name) === n);
        });
        return hit ? pos[hit] : null;
      }
      const pieces = [];
      const bottomBoxes = boxes.filter(p => !p.fallback).map(p => p.y + p.h);
      if (linkPos) bottomBoxes.push(linkPos.y + linkPos.h);
      if (boxes.some(p => p.fallback)) bottomBoxes.push(ey + 130);
      const H = Math.max(860, 104 + fates.length * 29 + 36, 112 + inputs.length * 76 + 36, (bottomBoxes.length ? Math.max.apply(null, bottomBoxes) : 0) + 42);

      const svg = [];
      svg.push('<svg class="sbgn-svg" id="sbgnSvg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Connected module overview diagram: logical module layout with linking regulation">');
      svg.push('<rect width="' + W + '" height="' + H + '" fill="#fbfcfd"/>');
      svg.push('<g id="sbgnViewport">');
      // subtle grid for orientation
      svg.push('<g opacity="0.35" pointer-events="none">');
      for (let gx = 195; gx < 1040; gx += 36) svg.push('<line x1="' + gx + '" y1="62" x2="' + gx + '" y2="' + (H - 18) + '" stroke="#e7edf3" stroke-width="1"/>');
      for (let gy = 62; gy < H - 14; gy += 36) svg.push('<line x1="185" y1="' + gy + '" x2="1040" y2="' + gy + '" stroke="#e7edf3" stroke-width="1"/>');
      svg.push('</g>');
      // diagram heading
      svg.push('<text x="195" y="27" font-size="17" font-weight="700" style="fill:#17202a">' + xesc((state.overviewModel && state.overviewModel.name) || state.modelId) + ' · logical module map</text>');
      svg.push('<text x="195" y="44" font-size="10.8" style="fill:#5d6b7a">' + xesc('Receptors → NF-κB hub → fate modules; linking box lists the species-level routes crossing modules') + '</text>');

      // input / fate side panels
      const inpX = 14, inpW = 154, inpH = 44;
      const panelTop = 58;
      svg.push('<rect x="6" y="' + panelTop + '" width="' + (inpW + 20) + '" height="' + Math.max(150, inputs.length * 76 + 42) + '" rx="11" fill="#fffdf6" stroke="#eadfc0" stroke-width="1.1" stroke-dasharray="5 4"/>');
      svg.push('<text x="' + inpX + '" y="' + (panelTop + 23) + '" font-size="12.5" font-weight="700" style="fill:#7c5600">Input curves</text>');
      const fx = 1068, fw = 158;
      const fpanelH = Math.max(160, fates.length * 29 + 62);
      svg.push('<rect x="' + (fx - 8) + '" y="' + panelTop + '" width="' + (fw + 16) + '" height="' + fpanelH + '" rx="11" fill="#f6fbfa" stroke="#cfe8e2" stroke-width="1.1" stroke-dasharray="5 4"/>');
      svg.push('<text x="' + fx + '" y="' + (panelTop + 20) + '" font-size="12" font-weight="700" style="fill:#134e45">Cell fate / checkpoint</text>');
      svg.push('<text x="' + fx + '" y="' + (panelTop + 34) + '" font-size="12" font-weight="700" style="fill:#134e45">species</text>');

      // module boxes (colored cards with logical position)
      boxes.forEach(p => {
        const m = p.m;
        const st = moduleStyle(m.name || m.key);
        const stats = m.stats || {};
        const nsp = stats.species !== undefined ? stats.species : (stats.num_species !== undefined ? stats.num_species : (m.species_count || 0));
        const nrx = stats.reactions !== undefined ? stats.reactions : (stats.num_reactions !== undefined ? stats.num_reactions : (m.reaction_count || 0));
        const keyLine = moduleKeyLine(m.name || m.key);
        svg.push('<g class="sbgn-node sbgn-module" data-module="' + xesc(p.openKey) + '" data-module-key="' + xesc(m.id || m.name) + '" data-module-label="' + xesc(m.name || m.id) + '" tabindex="0" role="button" aria-label="Module ' + xesc(m.name || m.id) + ', ' + nsp + ' species, ' + nrx + ' reactions. Click to open">' +
          '<title>' + xesc((m.name || m.id) + ' — ' + nsp + ' species · ' + nrx + ' reactions') + '</title>' +
          '<rect class="sbgn-node-shape sbgn-mod-bg" x="' + p.x + '" y="' + p.y + '" width="' + p.w + '" height="' + p.h + '" rx="13" fill="' + st.fill + '" stroke="' + st.stroke + '" stroke-width="2"/>' +
          '<path d="M ' + (p.x + 7) + ' ' + (p.y + 1) + ' v ' + (p.h - 2) + '" stroke="' + st.stroke + '" stroke-width="5" stroke-linecap="round" opacity="0.9"/>' +
          '<text x="' + (p.x + 18) + '" y="' + (p.y + 27) + '" font-size="17" font-weight="700" style="fill:' + st.label + '">' + xesc(moduleDisplayName(m.name || m.key)) + '</text>' +
          '<text x="' + (p.x + 18) + '" y="' + (p.y + 48) + '" font-size="11.2" style="fill:#475569">' + xesc(nsp + ' species · ' + nrx + ' reactions') + '</text>' +
          '<text x="' + (p.x + 18) + '" y="' + (p.y + 70) + '" font-size="10.3" style="fill:#475569">' + xesc(shortText(keyLine, Math.max(22, Math.floor((p.w - 42) / 5.0)))) + '</text>' +
          '<path d="M ' + (p.x + p.w - 22) + ' ' + (p.y + 18) + ' l 7 7 l -7 7" fill="none" stroke="' + st.stroke + '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</g>');
      });

      // linking module box: explicitly lists which species regulate which module targets
      if (hasLink) {
        const lp = linkPos, m = lp.m, st = moduleStyle('linking');
        const lst = m.stats || {};
        const nsp = lst.species !== undefined ? lst.species : (lst.num_species !== undefined ? lst.num_species : (m.species_count || (lst.exported_species || 0)));
        const nrx = lst.reactions !== undefined ? lst.reactions : (lst.num_reactions !== undefined ? lst.num_reactions : (m.reaction_count || 0));
        svg.push('<g class="sbgn-node sbgn-module sbgn-linking-box" data-module="' + xesc(lp.openKey) + '" data-module-key="' + xesc(linkId) + '" data-module-label="' + xesc(linking.name || linkId) + '" tabindex="0" role="button" aria-label="Linking module ' + xesc(linkId) + '. Click to open linking module reactions and species">' +
          '<title>Open linking module ' + xesc(linkId) + ' (' + nsp + ' shared/exported species, ' + nrx + ' reactions)</title>' +
          '<rect class="sbgn-node-shape sbgn-linking-bg" x="' + lp.x + '" y="' + lp.y + '" width="' + lp.w + '" height="' + lp.h + '" rx="14" fill="#f4f7fa" stroke="#5d6b7a" stroke-width="2.2"/>' +
          '<path d="M ' + (lp.x + 8) + ' ' + (lp.y + 1) + ' v ' + (lp.h - 2) + '" stroke="#5d6b7a" stroke-width="5" stroke-linecap="round"/>' +
          '<text x="' + (lp.x + 20) + '" y="' + (lp.y + 25) + '" font-size="14.5" font-weight="700" style="fill:#334155">Linking module · ' + xesc(linkId) + '</text>' +
          '<text x="' + (lp.x + lp.w - 16) + '" y="' + (lp.y + 25) + '" font-size="9.8" text-anchor="end" style="fill:#64748b">' + xesc(nsp + ' shared/exported species · ' + nrx + ' reactions') + '</text>' +
          '<text x="' + (lp.x + 20) + '" y="' + (lp.y + 43) + '" font-size="10" style="fill:#64748b">Cross-module regulation — regulator species → target species (click a row to inspect)</text>' +
          '<line x1="' + (lp.x + 14) + '" y1="' + (lp.y + 52) + '" x2="' + (lp.x + lp.w - 14) + '" y2="' + (lp.y + 52) + '" stroke="#d5dde6" stroke-width="1"/>');
        if (!groups.length) {
          svg.push('<text x="' + (lp.x + 22) + '" y="' + (lp.y + 82) + '" font-size="12" style="fill:#64748b">No cross-module regulatory reactions were detected for this model. Click to open the linking module.</text>');
        }
        groups.slice(0, 8).forEach((gr, gi) => {
          const rowY = lp.y + 58 + gi * 30;
          const tst = moduleStyle(gr.toModules[0] || '');
          const fromLbl = gr.fromModules.map(moduleDisplayName).join(' + ') || 'Linking';
          const toLbl = gr.toModules.map(moduleDisplayName).join(' + ') || 'Module';
          const line2 = routeSpeciesLine(gr, Math.floor((lp.w - 44) / 4.9));
          svg.push('<g class="sbgn-route-row" data-cross-key="' + xesc(gr.key) + '" tabindex="0" role="button" aria-label="Regulation ' + xesc(fromLbl + ' to ' + toLbl + ': ' + line2) + '">' +
            '<title>' + xesc(fromLbl + ' → ' + toLbl + ' · ' + line2 + ' · ' + gr.count + ' reaction' + (gr.count === 1 ? '' : 's')) + '</title>' +
            '<rect class="sbgn-route-bg" x="' + (lp.x + 10) + '" y="' + (rowY - 2) + '" width="' + (lp.w - 20) + '" height="28" rx="7" fill="transparent"/>' +
            '<rect x="' + (lp.x + 15) + '" y="' + (rowY + 3) + '" width="3" height="18" rx="1.5" fill="' + tst.stroke + '"/>' +
            '<text x="' + (lp.x + 24) + '" y="' + (rowY + 10) + '" font-size="11.4" font-weight="700" style="fill:#1e293b">' + xesc(fromLbl) + ' <tspan style="fill:' + tst.label + '">→ ' + xesc(toLbl) + '</tspan></text>' +
            '<text x="' + (lp.x + lp.w - 16) + '" y="' + (rowY + 10) + '" font-size="9.2" text-anchor="end" style="fill:#64748b">' + gr.count + ' reaction' + (gr.count === 1 ? '' : 's') + '</text>' +
            '<text x="' + (lp.x + 24) + '" y="' + (rowY + 23) + '" font-size="9.9" style="fill:#475569">' + xesc(line2) + '</text>' +
            '</g>');
        });
        if (groups.length > 8) {
          svg.push('<text x="' + (lp.x + 22) + '" y="' + (lp.y + lp.h - 10) + '" font-size="10" style="fill:#64748b">+' + (groups.length - 8) + ' more route(s) — click the linking module to see all.</text>');
        }
        svg.push('</g>');
      }

      // input curve edges (orthogonal; behind cards and modules)
      inputs.forEach((ie, i) => {
        const iy = 112 + i * 76;
        const target = findPos(ie.module);
        if (!target) return;
        const start = { x: inpX + inpW, y: iy + inpH / 2 };
        let pts;
        if (target.x - start.x > 20 && target.y + target.h <= start.y + 4) {
          // target above: route along the top corridor
          const corridorY = 56;
          pts = [start, { x: 190, y: start.y }, { x: 190, y: corridorY }, { x: target.x + target.w / 2, y: corridorY }, { x: target.x + target.w / 2, y: target.y }];
        } else if (target.x - start.x > 20 && start.y >= target.y && start.y <= target.y + target.h) {
          pts = [start, { x: target.x, y: start.y }];
        } else if (target.x - start.x > 20) {
          const corridorX = Math.max(start.x + 16, Math.min(200, target.x - 16));
          pts = [start, { x: corridorX, y: start.y }, { x: corridorX, y: target.y + target.h / 2 }, { x: target.x, y: target.y + target.h / 2 }];
        } else {
          const midY = (start.y + target.y + target.h / 2) / 2;
          pts = [start, { x: start.x + 12, y: start.y }, { x: start.x + 12, y: midY }, { x: target.x + target.w / 2, y: midY }, { x: target.x + target.w / 2, y: target.y }];
        }
        const d = roundedOrthoPath(pts, 6);
        const pp = pts[pts.length - 2], tip = pts[pts.length - 1];
        svg.push('<g class="sbgn-edge-group sbgn-input-edge" data-input-route="' + i + '" data-tip="Input ' + xesc(ie.signal || '') + ' → ' + xesc(ie.module || '') + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="14"/>' +
          '<path class="sbgn-edge sbgn-edge--input" d="' + d + '" fill="none" stroke="#b07a00" stroke-width="1.7" stroke-dasharray="5 3" opacity="0.8"/>' +
          arrowPolygon(pp.x, pp.y, tip.x, tip.y, 7.5, '#b07a00') + '</g>');
      });
      // input cards
      inputs.forEach((ie, i) => {
        const y = 112 + i * 76;
        svg.push('<g class="sbgn-node sbgn-entry" data-input-idx="' + i + '" tabindex="0" role="button" aria-label="Input ' + xesc(ie.signal) + ' to ' + xesc(ie.parameter || '') + '">' +
          '<rect class="sbgn-node-shape" x="' + inpX + '" y="' + y + '" width="' + inpW + '" height="' + inpH + '" rx="18" fill="#fff6dd" stroke="#b07a00" stroke-width="1.5" stroke-dasharray="5 3"/>' +
          '<text x="' + (inpX + 10) + '" y="' + (y + 18) + '" font-size="11.3" font-weight="650" style="fill:#7c5600">' + xesc(shortText((ie.signal || 'signal') + ' → ' + (ie.parameter || ''), 24)) + '</text>' +
          '<text x="' + (inpX + 10) + '" y="' + (y + 33) + '" font-size="9.6" style="fill:#8a6a22">' + xesc(shortText((ie.module ? '→ ' + (moduleDisplayName(ie.module) || ie.module) : '') + (ie.target_species && ie.target_species.length ? ' · ' + ie.target_species.slice(0, 2).join(', ') : ''), 28)) + '</text>' +
          '</g>');
      });
      // fate species with owner module colour dot
      fates.forEach((sp, i) => {
        const name = (sp && typeof sp === 'object') ? (sp.name || sp.species || '') : String(sp);
        const y = 104 + i * 29;
        const owner = fateOwnerModule(name);
        const ost = moduleStyle(owner || '');
        svg.push('<g class="sbgn-node sbgn-fate" data-species="' + xesc(name) + '" data-module="" tabindex="0" role="button" aria-label="Fate species ' + xesc(name) + (owner ? ', ' + xesc(owner) : '') + '">' +
          '<title>' + xesc(name + (owner ? ' · exported by ' + owner : ' · fate/checkpoint species')) + '</title>' +
          '<rect class="sbgn-node-shape" x="' + fx + '" y="' + y + '" width="' + fw + '" height="' + 24 + '" rx="12" fill="#e7f4f1" stroke="#1b7a6e" stroke-width="1.3"/>' +
          '<circle cx="' + (fx + 13) + '" cy="' + (y + 12) + '" r="4" fill="' + (owner ? ost.stroke : '#1b7a6e') + '"/>' +
          '<text x="' + (fx + 23) + '" y="' + (y + 16) + '" font-size="11.2" font-weight="600" style="fill:#134e45">' + xesc(shortText(name, 22)) + '</text>' +
          '</g>');
      });

      // ---- regulatory edges around the linking box (orthogonal, labelled with species) ----
      const edgeSvg = [], labelSvg = [];
      function addHubEdge(pts, opts) {
        opts = opts || {};
        const d = roundedOrthoPath(pts, 7);
        const color = opts.color || '#5d6b7a';
        let html = '<g class="sbgn-edge-group sbgn-hub-edge"' + (opts.crossKey ? ' data-cross-key="' + xesc(opts.crossKey) + '"' : '') + ' data-tip="' + xesc(opts.tip || '') + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="16"/>' +
          '<path class="sbgn-edge" d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + (opts.width || 2.2) + '"' + (opts.dash ? ' stroke-dasharray="' + opts.dash + '"' : '') + ' opacity="0.9"/>';
        if (opts.both) { const p0 = pts[0], p1 = pts[1]; html += arrowPolygon(p1.x, p1.y, p0.x, p0.y, 8.5, color); }
        if (opts.endArrow !== false) { const pn = pts[pts.length - 1], pp = pts[pts.length - 2]; html += arrowPolygon(pp.x, pp.y, pn.x, pn.y, 8.5, color); }
        html += '</g>';
        edgeSvg.push(html);
      }
      function addHubLabel(x, y, text, opts) {
        opts = opts || {};
        labelSvg.push('<text class="sbgn-hub-label" x="' + x + '" y="' + y + '" font-size="' + (opts.size || 10.2) + '" font-weight="' + (opts.weight || 600) + '" text-anchor="' + (opts.anchor || 'start') + '" style="fill:' + (opts.color || '#334155') + '">' + xesc(text) + '</text>');
      }
      if (hasLink) {
        const lp = linkPos;
        const tlrP = findPos('TLR'), bcrP = findPos('BCR'), nfP = findPos('NFkB-new'), diffP = findPos('differentiation'), apoP = findPos('apoptosis-new'), cycP = findPos('cellCycle');
        const findGroup = pred => groups.find(pred) || null;
        const gApo = findGroup(g => g.toModules.indexOf('apoptosis-new') !== -1);
        const gCyc = findGroup(g => g.toModules.indexOf('cellCycle') !== -1);
        const gTlr = findGroup(g => g.toModules.indexOf('TLR') !== -1);
        const gDiffTo = findGroup(g => g.toModules.indexOf('differentiation') !== -1);
        const gDiffFrom = findGroup(g => g.fromModules.indexOf('differentiation') !== -1);
        const gNf = findGroup(g => g.toModules.indexOf('NFkB-new') !== -1);
        const keyOf = g => g ? g.key : '';
        // BCR supplies IKK_on upstream (arrow into linking)
        if (bcrP) {
          const sx = bcrP.x + bcrP.w * 0.55, sy = bcrP.y + bcrP.h;
          const tx = Math.min(lp.x + lp.w - 38, sx - 16), ty = lp.y;
          addHubEdge([{ x: sx, y: sy }, { x: sx, y: 236 }, { x: tx, y: 236 }, { x: tx, y: ty }], {
            color: moduleStyle('BCR').stroke, tip: 'BCR → linking: IKK_on feeds NF-κB / TLR regulation', crossKey: keyOf(gNf)
          });
          addHubLabel(tx + 8, 330, 'IKK_on', { color: moduleStyle('BCR').label });
        }
        // TLR ↔ linking (IKK_on / IKK_off)
        if (tlrP) {
          const sx = tlrP.x + tlrP.w * 0.5, sy = tlrP.y + tlrP.h;
          const cx = Math.max(diffP ? diffP.x + diffP.w + 16 : 430, lp.x - 14), ey = lp.y + 150;
          addHubEdge([{ x: sx, y: sy }, { x: sx, y: 220 }, { x: cx, y: 220 }, { x: cx, y: ey }, { x: lp.x, y: ey }], {
            color: moduleStyle('TLR').stroke, both: true, tip: 'TLR ↔ linking: IKK_on → IKK_off (A20 / spontaneous)', crossKey: keyOf(gTlr)
          });
          addHubLabel(cx - 8, 400, 'IKK_on ⇄ IKK_off', { anchor: 'end', color: moduleStyle('TLR').label });
        }
        // NF-κB ↔ linking (central vertical)
        if (nfP) {
          const sx = nfP.x + nfP.w * 0.5, sy = nfP.y + nfP.h, ty = lp.y;
          addHubEdge([{ x: sx, y: sy }, { x: sx, y: ty }], {
            color: moduleStyle('NFkB-new').stroke, both: true, tip: 'NF-κB ↔ linking: IKK_on drives IκB degradation; RelAnp50n / cRelnp50n regulate cell cycle, apoptosis and differentiation', crossKey: keyOf(gNf)
          });
          addHubLabel(sx + 9, 392, 'IKK_on → IκB / Rel release', { color: moduleStyle('NFkB-new').label, size: 9.6 });
          addHubLabel(sx + 9, 405, 'RelAnp50n · cRelnp50n → target modules', { color: '#475569', size: 9.1, weight: 500 });
        }
        // differentiation ↔ linking
        if (diffP) {
          const y = diffP.y + diffP.h * 0.5;
          addHubEdge([{ x: diffP.x + diffP.w, y: y }, { x: lp.x, y: y }], {
            color: moduleStyle('differentiation').stroke, both: true, tip: 'Differentiation ↔ linking: Blimp1 → tcRel; RelAnp50n / cRelnp50n → tA20, IRF4',
            crossKey: keyOf(gDiffTo) || keyOf(gDiffFrom)
          });
          const srcDiff = gDiffFrom ? fitListText(gDiffFrom.fromSpecies, 12) : 'Blimp1';
          const dstDiff = gDiffTo ? fitListText(gDiffTo.toSpecies, 11) : 'IRF4, tA20';
          const lx = diffP.x + diffP.w + (lp.x - diffP.x - diffP.w) / 2;
          addHubLabel(lx, y - 8, srcDiff + ' →', { anchor: 'middle', color: moduleStyle('differentiation').label, size: 8.8 });
          addHubLabel(lx, y + 14, '← ' + dstDiff.replace(', ', '/'), { anchor: 'middle', color: '#475569', size: 8.8, weight: 500 });
        }
        // linking → apoptosis
        if (apoP) {
          const tx = apoP.x + apoP.w * 0.5, ty = apoP.y;
          const sx = lp.x + lp.w * 0.36;
          const midY = (lp.y + lp.h + ty) / 2;
          addHubEdge([{ x: sx, y: lp.y + lp.h }, { x: sx, y: midY }, { x: tx, y: midY }, { x: tx, y: ty }], {
            color: moduleStyle('apoptosis-new').stroke, tip: 'Linking → apoptosis: Bcl2t, Bclxlt, Mcl1t expression', crossKey: keyOf(gApo)
          });
          const toApo = gApo ? fitListText(gApo.toSpecies, 32) : 'Bcl2t, Bclxlt, Mcl1t';
          addHubLabel((sx + tx) / 2, midY - 4, toApo.split(',').join(' · '), { anchor: 'middle', color: moduleStyle('apoptosis-new').label, size: 9.6 });
        }
        // linking → cell cycle
        if (cycP) {
          const tx = cycP.x + cycP.w * 0.42, ty = cycP.y;
          const sx = Math.max(lp.x + 50, Math.min(lp.x + lp.w - 50, tx));
          addHubEdge([{ x: sx, y: lp.y + lp.h }, { x: sx, y: ty }], {
            color: moduleStyle('cellCycle').stroke, tip: 'Linking → cell cycle: cMyct, Cycdt expression', crossKey: keyOf(gCyc)
          });
          const toCyc = gCyc ? fitListText(gCyc.toSpecies, 24) : 'cMyct, Cycdt';
          addHubLabel(sx + 8, (lp.y + lp.h + ty) / 2 + 3, toCyc.split(',').join(' · '), { color: moduleStyle('cellCycle').label, size: 9.6 });
        }
      }
      svg.push(edgeSvg.join(''));
      svg.push(labelSvg.join(''));
      svg.push('</g></svg>');
      stage.innerHTML = svg.join('');
      el('#sbgnLegend').innerHTML = legendHtml();
      state.selection = null; state.scale = 1; state.tx = 0; state.ty = 0;
      state._overviewLayout = { pos: pos, linkPos: linkPos, W: W, H: H };
      renderOverviewInspector();
      updateToolbar();
      wireCanvasBasics();
    }

    function renderOverviewInspector() {
      const ov = overviewObject();
      const groups = crossLinkGroups(ov);
      const stats = ov.stats || {};
      const conns = ov.connections || ov.module_edges || [];
      let html =
        '<div class="ui-inspector-section"><h4>Model overview</h4>' +
        '<p><strong>' + xesc((ov.model && ov.model.name) || state.modelId) + '</strong></p>' +
        '<p class="muted" style="font-size:12.5px">' + xesc((stats && (stats.species + ' species · ' + stats.reactions + ' reactions · ' + stats.parameters + ' parameters')) || '') + '</p>' +
        '<p class="muted" style="font-size:12.5px">Logical map: TLR and BCR feed the NF-κB hub; the linking module groups the species-level routes to cell cycle, apoptosis and differentiation. Click a module to open its reaction map, or a route to inspect the regulating species.</p>' +
        '<div class="btn-row"><button type="button" class="small" id="sbgnInspectCallbacks">View callbacks</button></div></div>' +
        '<div class="ui-inspector-section"><h4>Quick stats</h4><ul class="sbgn-param-list">' +
        '<li><span>Modules</span><span>' + esc((ov.modules || []).length) + '</span></li>' +
        '<li><span>Input entries</span><span>' + esc((ov.input_entries || []).length) + '</span></li>' +
        '<li><span>Fate species</span><span>' + esc((ov.fate_species || []).length) + '</span></li>' +
        '<li><span>Cross-module routes</span><span>' + esc(groups.length) + '</span></li>' +
        '<li><span>Raw module connections</span><span>' + esc(conns.length) + '</span></li></ul></div>' +
        '<div class="ui-inspector-section"><h4>Cross-module regulation</h4>';
      if (!groups.length) html += '<p class="muted" style="font-size:12.5px">No cross-module linking reactions were detected.</p>';
      else {
        html += '<div class="sbgn-param-list">' + groups.map(gr => {
          const fromLbl = gr.fromModules.map(moduleDisplayName).join(' + ');
          const toLbl = gr.toModules.map(moduleDisplayName).join(' + ');
          return '<button type="button" class="small sbgn-route-btn" data-inspect-route="' + xesc(gr.key) + '" style="text-align:left;white-space:normal">' +
            '<strong>' + xesc(fromLbl) + ' → ' + xesc(toLbl) + '</strong><br><span class="muted">' + xesc(routeSpeciesLine(gr, 70)) + ' · ' + gr.count + ' reaction' + (gr.count === 1 ? '' : 's') + '</span></button>';
        }).join('') + '</div>';
      }
      html += '</div>';
      if (conns.length) {
        html += '<details class="ui-details"><summary>Raw module connections (' + conns.length + ')</summary><div class="sbgn-param-list" style="margin-top:8px">' +
          conns.map((c, i) => '<button type="button" class="small" data-inspect-conn="' + i + '" style="text-align:left">' + xesc(c.source + ' ↔ ' + c.target) + ' <span class="muted">(' + (c.evidence_count || (c.evidence || []).length || 0) + ')</span></button>').join('') +
          '</div></details>';
      }
      inspector.innerHTML = html;
      const cb = $('#sbgnInspectCallbacks', inspector);
      if (cb) cb.addEventListener('click', () => renderCallbacksInspector());
      inspector.querySelectorAll('[data-inspect-route]').forEach(btn => btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-inspect-route');
        const gr = groups.find(x => x.key === key);
        if (gr) { markSelectedSvg({ crossKey: key }); renderCrossLinkInspector(gr); }
      }));
      inspector.querySelectorAll('[data-inspect-conn]').forEach(btn => btn.addEventListener('click', () => {
        const c = conns[Number(btn.getAttribute('data-inspect-conn'))];
        if (c) renderConnectionInspector(c);
      }));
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
      const layout = buildZoneLayout(g);
      const pos = layout.pos || {}, zones = layout.zones || [];
      const W = layout.W || 1200, H = layout.H || 600;
      const names = species.map(s => s.name).filter(nm => pos[nm]);
      // Reaction nodes: centroid of the participating species, then relaxed away from species boxes and each other.
      const rlist = [];
      reactions.forEach((rx, ri) => {
        const involved = Array.from(new Set((rx.substrate_tokens || []).concat(rx.product_tokens || [], rx.modifier_tokens || rx.modifiers_list || []).filter(s => pos[s])));
        let cx = 0, cy = 0;
        if (involved.length) {
          involved.forEach(s => { cx += pos[s].x; cy += pos[s].y; });
          cx /= involved.length; cy /= involved.length;
        } else { cx = W / 2; cy = H / 2; }
        const hh = hashInt(rx.id + ':' + ri);
        const ang = (hh % 360) * Math.PI / 180;
        const rad = 10 + (hh % 14);
        const ax = cx + Math.cos(ang) * rad, ay = cy + Math.sin(ang) * rad;
        rlist.push({ rx: rx, ri: ri, involved: involved, ax: ax, ay: ay, x: ax, y: ay, hw: 9, hh: 9 });
      });
      const spObs = names.map(nm => ({ nm: nm, x: pos[nm].x, y: pos[nm].y, hw: labelWidthFor(nm) / 2 + 5, hh: 17 }));
      for (let pass = 0; pass < 10; pass++) {
        let moved = 0;
        for (let i = 0; i < rlist.length; i++) {
          const r = rlist[i];
          r.x += (r.ax - r.x) * 0.015; r.y += (r.ay - r.y) * 0.015;
          for (let si = 0; si < spObs.length; si++) {
            const sp = spObs[si];
            const dx = r.x - sp.x, dy = r.y - sp.y;
            const ox = sp.hw + r.hw - Math.abs(dx), oy = sp.hh + r.hh - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              if (oy < ox) r.y += (dy >= 0 ? 1 : -1) * (oy + 0.3);
              else r.x += (dx >= 0 ? 1 : -1) * (ox + 0.3);
              moved++;
            }
          }
          for (let j = 0; j < i; j++) {
            const q = rlist[j];
            const dx = r.x - q.x, dy = r.y - q.y;
            const ox = r.hw + q.hw + 3 - Math.abs(dx), oy = r.hh + q.hh + 3 - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              if (oy < ox) { const sg = dy >= 0 ? 1 : -1; r.y += sg * (oy * 0.5 + 0.2); q.y -= sg * (oy * 0.5 + 0.2); }
              else { const sg = dx >= 0 ? 1 : -1; r.x += sg * (ox * 0.5 + 0.2); q.x -= sg * (ox * 0.5 + 0.2); }
              moved++;
            }
          }
          if (!Number.isFinite(r.x)) r.x = r.ax;
          if (!Number.isFinite(r.y)) r.y = r.ay;
          r.x = Math.max(20, Math.min(W - 20, r.x));
          r.y = Math.max(20, Math.min(H - 20, r.y));
        }
        if (!moved) break;
      }
      const rpos = {};
      rlist.forEach(r => { rpos[r.rx.id] = { x: r.x, y: r.y }; });
      const dense = reactions.length > 180;
      const defsId = 'sbgn-arrow-' + hashInt(state.modelId + '-' + state.currentModule);
      const svg = [];
      svg.push('<svg class="sbgn-svg" id="sbgnSvg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Module ' + xesc(g.module_name || state.currentModule) + ' reaction diagram">');
      svg.push('<defs>' +
        '<marker id="' + defsId + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#4b5a6a"/></marker>' +
        '<marker id="' + defsId + '-mod" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#1b7a6e"/></marker>' +
        '</defs>');
      svg.push('<rect width="' + W + '" height="' + H + '" fill="#fbfcfd"/>');
      svg.push('<g id="sbgnViewport">');
      // functional zone backdrops
      zones.forEach(z => {
        const st = z.style || moduleStyle(g.module_name || state.currentModule);
        svg.push('<g class="sbgn-zone" aria-hidden="true">' +
          '<rect class="sbgn-zone-bg" x="' + z.x + '" y="' + z.y + '" width="' + z.w + '" height="' + z.h + '" rx="12" fill="' + st.fill + '" fill-opacity="0.52" stroke="' + st.stroke + '" stroke-opacity="0.65" stroke-width="1.3" stroke-dasharray="5 4"/>' +
          '<text class="sbgn-zone-label" x="' + (z.x + 12) + '" y="' + (z.y + 19) + '" font-size="11.5" font-weight="700" style="fill:' + st.label + '">' + xesc(z.label) + '</text>' +
          '</g>');
      });
      // edges: orthogonal routing with rounded corners from/to node rectangle boundaries
      (g.edges || []).forEach(edge => {
        const spName = edge.species;
        if (!spName || !pos[spName]) return;
        const rx = (g.reactions || []).find(r => r.id === edge.reaction_id || ('reaction:' + (g.module_name || state.currentModule) + ':' + r.row_index) === edge.reaction_id || r.id === edge.source || r.id === edge.target);
        const reactionId = edge.type === 'production' ? edge.source : edge.target;
        const rp = rpos[reactionId] || (rx ? rpos[rx.id] : null);
        if (!rp) return;
        const mod = edge.type === 'modulation';
        const isProd = edge.type === 'production';
        const spP = pos[spName];
        let aC, bC, aW, aH, bW, bH;
        if (isProd) {
          aC = rp; aW = 13; aH = 13; bC = spP; bW = labelWidthFor(spName); bH = 24;
        } else {
          aC = spP; aW = labelWidthFor(spName); aH = 24; bC = rp; bW = 13; bH = 13;
        }
        const p1 = rectEdgePoint(aC, bC, aW, aH);
        const p2 = rectEdgePoint(bC, aC, bW, bH);
        const pts = orthoPoints(p1, p2, hashInt((rx ? rx.id : reactionId || '') + '|' + edge.type + '|' + spName));
        const d = roundedOrthoPath(pts, 4);
        const rxId = rx ? rx.id : (edge.reaction_id || reactionId || '');
        const rc = (rx || {}).row_index;
        const modCls = mod ? ' sbgn-edge--catalysis' : '';
        const opacity = mod ? (dense ? 0.55 : 0.85) : (dense ? 0.4 : 0.78);
        svg.push('<g class="sbgn-edge-group' + modCls + '" data-reaction-node="' + xesc(rxId) + '" data-reaction-row="' + (rc !== undefined ? rc : '') + '" data-edge-type="' + xesc(edge.type) + '" data-tip="' + xesc((rx ? (rx.substrate || '∅') + ' → ' + (rx.products || '∅') + ' · ' + (rx.kinetic_law || '') : edge.type)) + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="12"/>' +
          '<path class="sbgn-edge' + modCls + '" d="' + d + '" fill="none" stroke="' + (mod ? '#1b7a6e' : '#4b5a6a') + '" stroke-width="' + (mod ? '1.4' : '1.6') + '"' + (mod ? ' stroke-dasharray="4 3"' : '') + ' marker-end="url(#' + defsId + (mod ? '-mod' : '') + ')" opacity="' + opacity + '"/>' +
          '</g>');
      });
      // species nodes
      species.forEach(sp => {
        const p = pos[sp.name]; if (!p) return;
        const w = labelWidthFor(sp.name), h = 24;
        const fate = sp.is_fate;
        const shared = sp.shared || sp.in_linking;
        const fill = fate ? '#e7f4f1' : (shared ? '#f5f3ff' : '#ffffff');
        const stroke = fate ? '#1b7a6e' : (shared ? '#5b4b9a' : '#334155');
        const fs = sp.name.length > 15 ? 9.3 : (sp.name.length > 12 ? 10.2 : 11.2);
        svg.push('<g class="sbgn-node sbgn-species' + (shared ? ' sbgn-shared' : '') + (fate ? ' sbgn-fate' : '') + '" data-species="' + xesc(sp.name) + '" data-node-id="' + xesc(sp.id) + '" tabindex="0" role="button" aria-label="Species ' + xesc(sp.name) + (shared ? ', shared/exported' : '') + '">' +
          '<title>' + xesc(sp.name + (sp.module ? ' · ' + sp.module : '')) + '</title>' +
          '<rect class="sbgn-node-shape" x="' + (p.x - w / 2).toFixed(1) + '" y="' + (p.y - h / 2).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h + '" rx="8" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.5"/>' +
          '<text class="sbgn-node-label" x="' + p.x.toFixed(1) + '" y="' + (p.y + 4).toFixed(1) + '" font-size="' + fs + '" style="font-size:' + fs + 'px" text-anchor="middle">' + xesc(sp.name) + '</text>' +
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
      state.scale = 1; state.tx = 0; state.ty = 0; state._layout = { pos: pos, rpos: rpos, W: W, H: H, zones: zones };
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
      const mname = g.module_name || state.currentModule || '';
      const isLink = isLinkingName(mname);
      const groups = routeGroups();
      const relevant = isLink ? groups : groups.filter(gr => gr.fromModules.indexOf(mname) !== -1 || gr.toModules.indexOf(mname) !== -1);
      inspector.innerHTML =
        '<div class="ui-inspector-section"><h4>' + xesc(moduleDisplayName(mname) || mname) + ' module</h4>' +
        '<p class="muted" style="font-size:12.5px">' + esc((st.species || 0) + ' species · ' + (st.reactions || 0) + ' reactions · ' + (st.nodes || 0) + ' nodes · ' + (st.edges || 0) + ' edges') + '</p>' +
        (g.shared_species && g.shared_species.length ? '<p class="muted" style="font-size:12px">Shared/exported: ' + esc(g.shared_species.slice(0, 12).join(', ')) + (g.shared_species.length > 12 ? '…' : '') + '</p>' : '') +
        '<p class="muted" style="font-size:12.5px">' + (isLink
          ? 'Species are grouped into functional zones by the module they feed or regulate. Each zone backdrop labels its target module; click any species, reaction square or arrow to inspect it.'
          : 'Species are arranged in functional zones (receptor, cytoplasm, nucleus, phase modules, etc.) with orthogonal routed reactions. Click a species node, reaction square or any arrow to inspect its CSV/rate-law/parameter rows' + (state.mode === 'edit' ? ' and edit them.' : '.')) + '</p>' +
        (state.mode === 'edit' ? '<div class="btn-row"><button type="button" class="small primary" id="sbgnInspAddBtn">+ Add reaction</button></div>' : '') +
        '</div>' +
        routeListHtml(relevant, isLink ? 'Cross-module regulation routes (species → target)' : 'Cross-module regulation involving this module');
      wireRouteButtons(inspector);
      const add = $('#sbgnInspAddBtn', inspector);
      if (add) add.addEventListener('click', showAddReactionForm);
    }

    function renderCrossLinkInspector(group) {
      if (!group) return;
      state.selection = { crossKey: group.key };
      const fromLbl = group.fromModules.map(moduleDisplayName).join(' + ');
      const toLbl = group.toModules.map(moduleDisplayName).join(' + ');
      const rows = group.reactions || [];
      let html = '<div class="ui-inspector-section"><h4>Cross-module regulation</h4>' +
        '<p style="font-size:13px"><strong>' + xesc(fromLbl) + ' → ' + xesc(toLbl) + '</strong></p>' +
        '<p class="muted" style="font-size:12px">' + rows.length + ' linking reaction' + (rows.length === 1 ? '' : 's') + (group.effects.length ? ' · ' + xesc(group.effects.join(', ')) : '') + '</p>' +
        '<p class="muted" style="font-size:12px">Regulator species: ' + esc(group.fromSpecies.join(', ') || '—') + '</p>' +
        '<p class="muted" style="font-size:12px">Target species: ' + esc(group.toSpecies.join(', ') || '—') + '</p>' +
        '<div class="btn-row">' + group.fromModules.concat(group.toModules).filter((m, i, arr) => arr.indexOf(m) === i).map(m =>
          '<button type="button" class="small" data-open-module-insp="' + xesc(m) + '">Open ' + xesc(moduleDisplayName(m)) + '</button>').join('') + '</div></div>' +
        '<div class="ui-inspector-section"><h4>Linking reactions (' + rows.length + ')</h4><div class="sbgn-param-list">';
      rows.slice(0, 80).forEach(l => {
        const eq = (l.substrate || '∅') + ' → ' + (l.products || '∅') + (l.modifiers ? ' (' + l.modifiers + ')' : '');
        html += '<div class="sbgn-param-row" title="' + xesc(l.raw || '') + '"><span class="sbgn-param-name">' + xesc(eq) + '</span><span class="muted" style="font-size:11px">' + xesc(l.kinetic_law || '') + '</span></div>';
      });
      if (rows.length > 80) html += '<p class="muted">…and ' + (rows.length - 80) + ' more</p>';
      html += '</div></div>';
      inspector.innerHTML = html;
      inspector.querySelectorAll('[data-open-module-insp]').forEach(btn => btn.addEventListener('click', () => {
        const nm = btn.getAttribute('data-open-module-insp');
        if (nm) openModule(nm);
      }));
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
      } else if (sel && sel.crossKey) {
        svg.querySelectorAll('[data-cross-key]').forEach(e => { if (e.getAttribute('data-cross-key') === sel.crossKey) e.classList.add('selected'); });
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
        const routeEl = t.closest('[data-cross-key]');
        if (routeEl) {
          const key = routeEl.getAttribute('data-cross-key');
          const gr = findRouteGroup(key);
          if (gr) { markSelectedSvg({ crossKey: key }); renderCrossLinkInspector(gr); return; }
        }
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
          const target = e.target.closest('[data-cross-key],[data-module],[data-reaction-row],[data-species],[data-input-idx]');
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
