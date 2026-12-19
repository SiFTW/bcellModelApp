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
  function labelWidthFor(nm) { return Math.max(64, Math.min(232, 8.4 * String(nm || '').length + 28)); }
  function zoneHeight(n, cols) { return Math.max(132, 74 + Math.ceil(Math.max(1, n) / Math.max(1, cols)) * 58); }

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
    let W = 1600, H = 600;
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
      const padX = 26, padTop = 48, padBottom = 28;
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
      W = 2140;
      const stUp = { fill: '#e8f0fb', stroke: '#5b7fb0', label: '#2c5c8f' };
      const stCell = moduleStyle('cellCycle');
      const stApop = moduleStyle('apoptosis-new');
      const stDiff = moduleStyle('differentiation');
      const stNf = moduleStyle('NFkB-new');
      let ly = 60, ry = 60;
      const leftX = 60, leftW = 940, rightX = 1060, rightW = 1020, gap = 70;
      function leftZone(label, cols, ns, style) {
        const z = addZone(label, leftX, ly, leftW, cols, ns, style);
        if (z) ly = z.y + z.h + gap;
        return z;
      }
      function rightZone(label, cols, ns, style) {
        const z = addZone(label, rightX, ry, rightW, cols, ns, style);
        if (z) ry = z.y + z.h + gap;
        return z;
      }
      leftZone('TLR / BCR upstream — IKK & TAK1', 3, pick(['IKK_on', 'IKK_off', 'TAK1', 'TAK1C', 'TAK1p', 'TAK1pC', 'TRAF6s', 'Cp', 'CpB', 'CpM', 'CpBM']), stUp);
      rightZone('→ Cell cycle / proliferation', 3, pick(['cycD', 'Cycdt', 'p27', 'cMyc', 'cMyct', 'Mass', 'GM', 'newSwitch', 'r31switch', 'fateSwitch', 'RasP']), stCell);
      rightZone('→ Apoptosis / Bcl-2 family', 2, pick(['L', 'Bcl2t', 'Bclxlt', 'Mcl1t']), stApop);
      rightZone('→ Differentiation / A20 feedback', 2, pick(['A20', 'tA20', 'IRF4', 'Blimp1']), stDiff);
      rightZone('Rel / NF-κB monomers (shared)', 2, pick(['RelA', 'cRel']), stNf);
      const dimers = names.filter(n => !used.has(n));
      leftZone('→ NF-κB — dimers & IκB complexes', 3, dimers, stNf);
    } else if (mname === 'TLR') {
      W = 1680;
      const z1 = addZone('Endosome — receptor complex', 60, 60, 700, 3, pick(['CD14', 'CD14LPS', 'TLR4', 'TLR4LPS', 'CD14LPSen', 'TLR4en', 'TLR4LPSen']), null, 260);
      const y2 = (z1 ? z1.y + z1.h : 60) + 70;
      addZone('Cytoplasm — adaptors & TAK1', 60, y2, 700, 3, pick(['MYD88', 'MYD88s', 'TRIF', 'TRIFs', 'TRAF6', 'TRAF6s', 'TAK1', 'TAK1p', 'TAK1pC', 'cbswitch']), null, 330);
      addZone('IRF3 / IKK signalling', 830, 60, 760, 3, pick(['TBK1', 'TBK1s', 'IRF3', 'IRF3s', 'IRF3n', 'IRF3ns', 'IKK_off', 'IKK_i', 'IKK_on']), null, 300);
    } else if (mname === 'BCR') {
      W = 1560;
      addZone('BCR / co-receptor complexes', 60, 60, 900, 3, pick(['C', 'CB', 'CM', 'CBM', 'Cp', 'CpB', 'CpM', 'CpBM', 'B', 'BM', 'M']), null, 420);
      addZone('TAK1 / IKK output', 1040, 60, 460, 2, pick(['TAK1', 'TAK1C', 'TAK1p', 'TAK1pC', 'IKK_on']), null, 320);
    } else if (mname === 'differentiation') {
      W = 1700;
      addZone('B-cell identity (Pax5 · Bcl6)', 60, 60, 470, 2, pick(['Pax5', 'Bcl6', 'AID']), null, 200);
      addZone('Plasma-cell programme (IRF4 · Blimp1)', 600, 60, 470, 2, pick(['IRF4', 'Blimp1']), null, 200);
      addZone('NF-κB input & A20 feedback', 1140, 60, 500, 2, pick(['RelA', 'cRel']), null, 200);
    } else if (mname === 'cellCycle') {
      W = 1760;
      addZone('G1 phase', 60, 60, 680, 2, pick(['cycD', 'p27', 'p27_cycD_Cdk2', 'cycE', 'p27_cycE_Cdk2', 'E2F', 'E2F_Rb', 'Rb', 'HypoP_Rb', 'pE2F', 'pE2F_Rb']), { fill: '#d9eaf7', stroke: '#4a90c2', label: '#245d8a' }, 460);
      const zS = addZone('S phase', 810, 60, 440, 2, pick(['cycA', 'p27_cycA_Cdk2', 'Cdc20', 'Cdc20t']), { fill: '#dff0e6', stroke: '#4f9d6c', label: '#2f6b45' }, 220);
      addZone('G2 phase', 1320, 60, 380, 2, pick(['cycB', 'Cdh1', 'ERG', 'DRG']), { fill: '#e6e4f5', stroke: '#7b6bbf', label: '#514187' }, 220);
      addZone('M phase / fate switches', 810, (zS ? zS.y + zS.h : 60) + 70, 440, 2, pick(['PPX', 'IEP', 'Mass', 'GM', 'newSwitch', 'r31switch']), { fill: '#fde6e4', stroke: '#c96b62', label: '#8a3c35' }, 270);
    } else if (mname === 'NFkB-new') {
      W = 2360;
      const leftX = 60, leftW = 1420, rightX = 1540, rightW = 760, gap = 70;
      const transcripts = pick(names.filter(n => /^t[A-Za-z]/.test(n)));
      const nik = pick(['NIK', 'IkBdNIK', 'p100NIK', 'p100', 'p100n', 'p52', 'p52n', 'p52p52', 'p52np52n']);
      const freeIkb = pick(['IkBa', 'IkBan', 'IkBb', 'IkBbn', 'IkBe', 'IkBen', 'IkBd', 'IkBdn']);
      const monomers = pick(['RelA', 'RelAn', 'RelB', 'RelBn', 'cRel', 'cReln', 'p50', 'p50n']);
      const rest = names.filter(n => !used.has(n));
      const nuclear = [], dimers = [];
      rest.forEach(nm => { if (/n$/.test(nm) || /nIkB/.test(nm)) nuclear.push(nm); else dimers.push(nm); });
      let ly = 60, ry = 60;
      const z1 = addZone('Transcription / feedback', leftX, ly, leftW, 4, transcripts);
      if (z1) ly = z1.y + z1.h + gap;
      const z2 = addZone('NIK / p100 processing', rightX, ry, rightW, 2, nik);
      if (z2) ry = z2.y + z2.h + gap;
      const z3 = addZone('I\u03baB family', leftX, ly, leftW, 4, freeIkb);
      if (z3) ly = z3.y + z3.h + gap;
      const z4 = addZone('Rel / NF-\u03baB monomers', rightX, ry, rightW, 2, monomers);
      if (z4) ry = z4.y + z4.h + gap;
      const z5 = addZone('Cytoplasmic dimers & I\u03baB complexes', leftX, ly, leftW, 5, dimers);
      if (z5) ly = z5.y + z5.h + gap;
      addZone('Nucleus \u2014 DNA-bound dimers', 60, ly, W - 120, 6, nuclear, { fill: '#e8f1fb', stroke: '#4a76b8', label: '#2f5b8c' });
    } else if (mname === 'apoptosis-new') {
      W = 2300;
      const leftX = 60, leftW = 1380, rightX = 1500, rightW = 740, gap = 70;
      const rec = pick(['L', 'L_R', 'DIS', 'DISC', 'flip', 'flip_DISC', 'DISC_pC8', 'Bid', 'Bid_C8', 'tBid', 'pC8', 'C8', 'BAR', 'BAR_C8', 'tBidm']);
      const rest = names.filter(n => !used.has(n));
      const mito = [], casp = [], bcl = [];
      rest.forEach(nm => {
        if (/^(Mito|AMito|mCytoC|mSMac|AMito_mCytoC|AMito_mSMac)$/.test(nm) || /CytoC|SMac/.test(nm)) mito.push(nm);
        else if (/^(Procasp9|Apaf|Apop|XIAP|C3|C6|pC3|pC6|C3_U|PARP|CPARP)/.test(nm)) casp.push(nm);
        else bcl.push(nm);
      });
      const zRec = addZone('Receptor / DISC / initiator', leftX, 60, leftW, 4, rec, null, 330);
      const yBcl = (zRec ? zRec.y + zRec.h : 60) + gap;
      const zBcl = addZone('Bcl-2 family & complexes', leftX, yBcl, leftW, 5, bcl);
      const zMito = addZone('Mitochondria / apoptosome / XIAP', rightX, 60, rightW, 3, mito, { fill: '#eef2ec', stroke: '#789f6b', label: '#44683b' }, 280);
      const yCasp = (zMito ? zMito.y + zMito.h : 60) + gap;
      const zCasp = addZone('Caspase cascade & cell death', rightX, yCasp, rightW, 3, casp, { fill: '#f3eff7', stroke: '#8b6bb8', label: '#5b3f86' }, 360);
    } else {
      // generic structured grid sized to the module (avoid huge sparse zones for small modules)
      const cols = Math.min(4, Math.max(2, Math.ceil(Math.sqrt(Math.max(1, names.length)))));
      const zoneW = Math.max(640, Math.min(1300, cols * 300 + 52));
      W = Math.max(900, zoneW + 120);
      addZone(mname || 'Species', 60, 60, zoneW, cols, names.slice(), baseStyle);
    }
    // place any remaining species in a fallback zone
    const left = names.filter(n => !used.has(n));
    if (left.length) {
      const maxBottom = zones.reduce((m, z) => Math.max(m, z.y + z.h), 0);
      const cols = Math.max(2, Math.ceil(Math.sqrt(left.length * 0.9)));
      addZone('Other species', 60, maxBottom + 60, Math.max(900, W - 120), cols, left, baseStyle);
    }
    const maxH = zones.reduce((m, z) => Math.max(m, z.y + z.h), 0);
    H = Math.max(280, maxH + 60);
    return { pos, posStyle, zones, W, H };
  }

  function buildInboundLinking(g, ov, moduleName) {
    const modSpecies = new Set(((g && g.nodes) || []).filter(n => n.type === 'species').map(n => n.name));
    const mname = String(moduleName || (g && g.module_name) || '');
    const owners = new Map();
    ((ov && ov.modules) || []).forEach(m => {
      (m.shared_species || []).forEach(sp => {
        if (!owners.has(sp)) owners.set(sp, []);
        const arr = owners.get(sp);
        if (arr.indexOf(m.name) === -1) arr.push(m.name);
      });
    });
    const entries = new Map();
    function addEntry(target, sources, modules, laws, count, targetInside) {
      if (!target) return;
      const src = Array.from(new Set((sources || []).filter(x => x && !modSpecies.has(x))));
      if (!src.length) return;
      const key = target + '|' + src.slice().sort().join(',');
      let e = entries.get(key);
      if (!e) {
        e = { target: target, externalSpecies: new Set(), externalModules: new Set(), laws: new Set(), count: 0, targetInside: !!targetInside };
        entries.set(key, e);
      }
      src.forEach(x => e.externalSpecies.add(x));
      (modules || []).forEach(m => { if (m) e.externalModules.add(moduleDisplayName(m)); });
      src.forEach(x => (owners.get(x) || []).forEach(m => { if (m && m !== mname) e.externalModules.add(moduleDisplayName(m)); }));
      (laws || []).forEach(l => { if (l) e.laws.add(l); });
      e.count += (count || 1);
    }
    ((ov && ov.cross_links) || []).forEach(l => {
      if ((l.to_modules || []).indexOf(mname) === -1) return;
      const targets = l.to_species || [];
      const sources = l.from_species || [];
      targets.forEach(t => addEntry(t, sources, l.from_modules || [], [l.kinetic_law], 1, modSpecies.has(t)));
    });
    ((g && g.reactions) || []).forEach(r => {
      const overrides = r.overridden_by_linking || [];
      if (!overrides.length) return;
      const extMods = new Set(), laws = new Set();
      let count = 0;
      overrides.forEach(o => {
        const mods = String(o.modifiers || '').split(/\s+/).filter(Boolean).filter(x => !modSpecies.has(x));
        if (!mods.length) return;
        mods.forEach(x => extMods.add(x));
        if (o.kinetic_law) laws.add(o.kinetic_law);
        count++;
      });
      if (!count) return;
      const prods = r.product_tokens || [];
      let target = prods.find(x => modSpecies.has(x));
      if (!target) {
        const subs = r.substrate_tokens || [];
        target = subs.find(x => modSpecies.has(x));
      }
      if (!target) return;
      const mods = Array.from(extMods);
      const modOwners = [];
      mods.forEach(x => (owners.get(x) || []).forEach(m => { if (m && m !== mname) modOwners.push(m); }));
      addEntry(target, mods, modOwners, Array.from(laws), count, true);
    });
    return Array.from(entries.values()).map(e => ({
      target: e.target,
      targetInside: e.targetInside,
      count: e.count,
      externalSpecies: Array.from(e.externalSpecies),
      externalModules: e.externalModules.size ? Array.from(e.externalModules) : ['Linking module'],
      laws: Array.from(e.laws)
    }));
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
  function arrowPolygonPoints(x1, y1, x2, y2, size) {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const s = size || 7;
    const xa = x2 - Math.cos(ang) * s, ya = y2 - Math.sin(ang) * s;
    const px = Math.cos(ang + Math.PI / 2) * s * 0.48, py = Math.sin(ang + Math.PI / 2) * s * 0.48;
    return [{ x: x2, y: y2 }, { x: xa + px, y: ya + py }, { x: xa - px, y: ya - py }];
  }
  function arrowPolygon(x1, y1, x2, y2, size, color) {
    const pts = arrowPolygonPoints(x1, y1, x2, y2, size);
    return '<polygon points="' + pts.map(p => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' ') + '" fill="' + color + '"/>';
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
      inspectorOpen: true, _fsFallback: false, seriesCache: null, callbacksOpen: false, addFormOpen: false,
      dirty: 0
    };

    host.innerHTML =
      '<div class="sbgn-shell">' +
        '<div class="sbgn-toolbar">' +
          '<div class="sbgn-breadcrumb" id="sbgnCrumb">Overview</div>' +
          '<div class="btn-row" style="margin:0 0 0 auto">' +
            '<button type="button" class="small" id="sbgnInspectorBtn" title="Hide or show the details panel">Hide details</button>' +
            '<button type="button" class="small" id="sbgnCallbacksBtn" title="View or edit model callbacks">Callbacks</button>' +
            '<button type="button" class="small hidden-section" id="sbgnAddReactionBtn" title="Add a reaction to the open module">+ Add reaction</button>' +
            '<span id="sbgnDirtyLabel" class="muted"></span>' +
            '<button type="button" class="small danger-ghost hidden-section" id="sbgnDiscardBtn">Discard changes</button>' +
            '<button type="button" class="small primary hidden-section" id="sbgnSaveBtn">Save as new model</button>' +
          '</div>' +
        '</div>' +
        '<div id="sbgnStatus" class="status-box" style="display:none"></div>' +
        '<div class="sbgn-map-pane">' +
          '<div class="sbgn-canvas" id="sbgnCanvas" tabindex="0" role="application" aria-label="Interactive model map. Drag to pan, scroll or pinch to zoom, double-click to zoom in.">' +
            '<div class="sbgn-map-controls" role="group" aria-label="Map zoom and view controls">' +
              '<div class="sbgn-map-ctrl-group">' +
                '<button type="button" id="sbgnZoomIn" title="Zoom in" aria-label="Zoom in">+</button>' +
                '<button type="button" id="sbgnZoomOut" title="Zoom out" aria-label="Zoom out">−</button>' +
              '</div>' +
              '<div class="sbgn-map-ctrl-group">' +
                '<button type="button" id="sbgnZoomFit" title="Fit whole model in view" aria-label="Fit whole model in view">Fit</button>' +
                '<button type="button" id="sbgnZoomOne" title="Zoom to 100%" aria-label="Zoom to 100 percent">1:1</button>' +
              '</div>' +
              '<div class="sbgn-map-ctrl-group">' +
                '<button type="button" id="sbgnFullscreenBtn" title="Full screen" aria-label="Toggle full screen">Full</button>' +
              '</div>' +
            '</div>' +
            '<div class="sbgn-map-status"><span id="sbgnZoomLabel">100%</span></div>' +
            '<div class="sbgn-map-hint">Drag to pan · scroll / pinch to zoom · double-click to zoom · hover to highlight · click a node to pin highlight</div>' +
            '<div class="sbgn-stage" id="sbgnStage"><p class="muted" style="padding:22px">Loading diagram…</p></div>' +
          '</div>' +
          '<div class="sbgn-foot" id="sbgnLegend"></div>' +
          '<aside class="ui-inspector sbgn-inspector" id="sbgnInspector" aria-label="Diagram inspector"></aside>' +
        '</div>' +
        '<div id="sbgnModalWrap"></div>' +
      '</div>';

    const el = s => host.querySelector(s);
    const stage = el('#sbgnStage'), inspector = el('#sbgnInspector'), statusEl = el('#sbgnStatus');
    const canvasEl = el('#sbgnCanvas');
    const MIN_SCALE = 0.15, MAX_SCALE = 4.0;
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
      const zl = el('#sbgnZoomLabel'); if (zl) zl.textContent = Math.round(state.scale * 100) + '%';
    }

    /* ---------------- Google-Maps-style pan / zoom map behaviour ---------------- */
    function clampScale(v) { return Math.max(MIN_SCALE, Math.min(MAX_SCALE, v)); }
    /* Semantic zoom: the camera scales the SVG viewport geometry (spreading nodes and
       lines apart), while nodes, text, arrowheads and stroke widths keep a constant
       screen size so zoomed-in diagrams become clearer rather than just larger. */
    function semanticEdgePoint(p, target, w, h, inv) {
      const dx = target.x - p.x, dy = target.y - p.y;
      const sx = dx >= 0 ? 1 : -1, sy = dy >= 0 ? 1 : -1;
      const ww = w * inv, hh = h * inv, pad = 2 * inv;
      if (Math.abs(dx) * hh >= Math.abs(dy) * ww) return { x: p.x + sx * (ww / 2 + pad), y: p.y };
      return { x: p.x, y: p.y + sy * (hh / 2 + pad) };
    }
    function applySemanticZoom() {
      const svg = stage ? stage.querySelector('#sbgnSvg') : null;
      if (!svg) return;
      const s = Math.max(1e-6, Number(state.scale) || 1);
      const inv = 1 / s;
      /* Semantic zoom only applies to the module reaction map when zoomed in past 100%.
         Zooming out (scale <= 1) and the overview map keep the original proportional
         resizing logic.  At scale > 1 node boxes are capped at their base screen size,
         while positions spread apart and edges are re-routed to stay attached. */
      const active = !!state.currentModule && s > 1.000001;
      svg.classList.toggle('sbgn-semantic-zoom', active);
      const around = (cx, cy) => 'translate(' + cx.toFixed(4) + ' ' + cy.toFixed(4) + ') scale(' + inv.toFixed(6) + ') translate(' + (-cx).toFixed(4) + ' ' + (-cy).toFixed(4) + ')';
      function shapeCenter(primary, fallbackEl) {
        if (primary) {
          const tag = String(primary.tagName || '').toLowerCase();
          if (tag === 'rect') {
            const x = parseFloat(primary.getAttribute('x')) || 0;
            const y = parseFloat(primary.getAttribute('y')) || 0;
            const w = parseFloat(primary.getAttribute('width')) || 0;
            const h = parseFloat(primary.getAttribute('height')) || 0;
            return { cx: x + w / 2, cy: y + h / 2 };
          }
          try {
            const bb = primary.getBBox();
            if (bb && (bb.width || bb.height)) return { cx: bb.x + bb.width / 2, cy: bb.y + bb.height / 2 };
          } catch (err) { /* ignore */ }
        }
        try {
          const bb = fallbackEl.getBBox();
          if (bb) return { cx: bb.x + bb.width / 2, cy: bb.y + bb.height / 2 };
        } catch (err) { /* ignore */ }
        return { cx: 0, cy: 0 };
      }
      svg.querySelectorAll('.sbgn-node, .sbgn-process, .sbgn-inbound-node').forEach(nodeEl => {
        if (!active) { nodeEl.removeAttribute('transform'); return; }
        if (!nodeEl._sbgnSemanticAnchor || nodeEl._sbgnSemanticSvg !== svg) {
          const shape = nodeEl.querySelector('.sbgn-node-shape, .sbgn-process-shape, .sbgn-inbound-box');
          nodeEl._sbgnSemanticAnchor = shapeCenter(shape, nodeEl);
          nodeEl._sbgnSemanticSvg = svg;
        }
        const a = nodeEl._sbgnSemanticAnchor;
        nodeEl.setAttribute('transform', around(a.cx, a.cy));
      });
      svg.querySelectorAll('text').forEach(t => {
        if (t.closest('.sbgn-node, .sbgn-process, .sbgn-inbound-node')) return;
        if (!active) { t.removeAttribute('transform'); return; }
        if (!t._sbgnSemanticAnchor) {
          t._sbgnSemanticAnchor = { x: parseFloat(t.getAttribute('x')) || 0, y: parseFloat(t.getAttribute('y')) || 0 };
        }
        const a = t._sbgnSemanticAnchor;
        t.setAttribute('transform', around(a.x, a.y));
      });
      const layout = state._layout;
      if (state.currentModule && layout && Array.isArray(layout.edges)) {
        layout.edges.forEach((rec, idx) => {
          const grp = svg.querySelector('.sbgn-edge-group[data-edge-idx="' + idx + '"]');
          if (!grp) return;
          const paths = grp.querySelectorAll('path');
          if (!rec._baseDs) rec._baseDs = Array.from(paths).map(p => p.getAttribute('d') || '');
          if (!active) {
            paths.forEach((p, pi) => { if (rec._baseDs[pi] !== undefined) p.setAttribute('d', rec._baseDs[pi]); });
            return;
          }
          const p1 = semanticEdgePoint(rec.aC, rec.bC, rec.aW, rec.aH, inv);
          const p2 = semanticEdgePoint(rec.bC, rec.aC, rec.bW, rec.bH, inv);
          const pts = orthoPoints(p1, p2, rec.hash);
          const d = roundedOrthoPath(pts, 6 * inv);
          paths.forEach(p => p.setAttribute('d', d));
        });
        if (Array.isArray(layout.inboundEdges)) {
          layout.inboundEdges.forEach((rec, idx) => {
            const grp = svg.querySelector('.sbgn-inbound-edge[data-inbound-edge-idx="' + idx + '"]');
            if (!grp || !rec) return;
            const paths = grp.querySelectorAll('path');
            const pg = grp.querySelector('polygon');
            if (!rec._baseDs) rec._baseDs = Array.from(paths).map(p => p.getAttribute('d') || '');
            if (pg && rec._basePoly === undefined) rec._basePoly = pg.getAttribute('points') || '';
            if (!active) {
              paths.forEach((p, pi) => { if (rec._baseDs[pi] !== undefined) p.setAttribute('d', rec._baseDs[pi]); });
              if (pg) {
                if (rec._basePoly !== undefined) pg.setAttribute('points', rec._basePoly);
                pg.removeAttribute('transform');
                delete pg._sbgnSemanticAnchor;
              }
              return;
            }
            let pts = null;
            if (rec.kind === 'inb-source') {
              pts = [{ x: 137 + 103 * inv, y: rec.cy }, { x: 292 - 9 * inv, y: rec.cy }];
            } else if (rec.kind === 'inb-target-in') {
              pts = [
                { x: 292 + 9 * inv, y: rec.cy },
                { x: rec.lane, y: rec.cy },
                { x: rec.lane, y: rec.tp.y },
                { x: rec.tp.x - (rec.tw / 2 + 2) * inv, y: rec.tp.y }
              ];
            } else if (rec.kind === 'inb-ext-in') {
              pts = [{ x: 292 + 9 * inv, y: rec.cy }, { x: 372 - 54 * inv, y: rec.cy }];
            } else if (rec.kind === 'inb-entry') {
              const start = 372 + 54 * inv;
              pts = [{ x: start, y: rec.cy }, { x: start + 88 * inv, y: rec.cy }];
            }
            if (!pts) return;
            const d = roundedOrthoPath(pts, 8 * inv);
            paths.forEach(p => p.setAttribute('d', d));
            if (pg) {
              const pp = pts[pts.length - 2], tip = pts[pts.length - 1];
              const coords = arrowPolygonPoints(pp.x, pp.y, tip.x, tip.y, 10);
              pg.setAttribute('points', coords.map(p => p.x.toFixed(2) + ',' + p.y.toFixed(2)).join(' '));
              pg.removeAttribute('transform');
              delete pg._sbgnSemanticAnchor;
            }
          });
        }
      }
      svg.querySelectorAll('polygon').forEach(pg => {
        if (pg.closest('.sbgn-node, .sbgn-process, .sbgn-inbound-node')) return;
        if (!active) { pg.removeAttribute('transform'); return; }
        if (!pg._sbgnSemanticAnchor) {
          const pts = String(pg.getAttribute('points') || '').trim().split(/\s+/).map(part => part.split(',').map(Number));
          if (!pts.length || !Number.isFinite(pts[0][0]) || !Number.isFinite(pts[0][1])) return;
          pg._sbgnSemanticAnchor = { x: pts[0][0], y: pts[0][1] };
        }
        const a = pg._sbgnSemanticAnchor;
        pg.setAttribute('transform', around(a.x, a.y));
      });
    }
    function applyTransform() {
      if (stage) stage.style.transform = 'none';
      const svg = stage ? stage.querySelector('#sbgnSvg') : null;
      const viewport = svg ? svg.querySelector('#sbgnViewport') : null;
      if (viewport) {
        viewport.setAttribute('transform', 'translate(' + state.tx.toFixed(2) + ' ' + state.ty.toFixed(2) + ') scale(' + state.scale.toFixed(4) + ')');
      }
      applySemanticZoom();
      const zl = el('#sbgnZoomLabel'); if (zl) zl.textContent = Math.round(state.scale * 100) + '%';
    }
    function zoomAt(clientX, clientY, factor) {
      const rect = canvasEl.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const cx = clientX - rect.left, cy = clientY - rect.top;
      const old = state.scale, next = clampScale(old * factor);
      if (Math.abs(next - old) < 1e-6) return;
      const k = next / old;
      state.tx = cx - (cx - state.tx) * k;
      state.ty = cy - (cy - state.ty) * k;
      state.scale = next;
      applyTransform();
    }
    function zoomBy(factor) {
      const rect = canvasEl.getBoundingClientRect();
      zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
    }
    function fitView() {
      const rect = canvasEl.getBoundingClientRect();
      const W = state.docW || 1200, H = state.docH || 800;
      if (!rect.width || !rect.height) { state.scale = 1; state.tx = 68; state.ty = 16; applyTransform(); return; }
      const left = 66, right = 24, top = 22, bottom = 22;
      const availW = Math.max(80, rect.width - left - right), availH = Math.max(80, rect.height - top - bottom);
      const s = clampScale(Math.min(availW / W, availH / H));
      state.scale = s;
      state.tx = left + (availW - W * s) / 2;
      state.ty = top + (availH - H * s) / 2;
      applyTransform();
    }
    function zoomOne() {
      const rect = canvasEl.getBoundingClientRect();
      zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1 / state.scale);
    }
    function resetView(kind) {
      state.mapKind = kind === 'module' ? 'module' : 'overview';
      const rect = canvasEl.getBoundingClientRect();
      const W = state.docW || 1200, H = state.docH || 800;
      if (!rect.width || !rect.height) {
        state._pendingView = state.mapKind; state.scale = 1; state.tx = 16; state.ty = 16; applyTransform(); return;
      }
      state._pendingView = null;
      const pad = 26;
      const fit = Math.min((rect.width - pad * 2) / W, (rect.height - pad * 2) / H);
      // Start large enough to read labels and require panning; the Fit button shows the whole map.
      let s = state.mapKind === 'overview' ? Math.max(Math.min(fit, 1), 0.72) : Math.max(Math.min(fit, 1), 0.80);
      s = clampScale(s);
      const fitsW = W * s <= rect.width - 20, fitsH = H * s <= rect.height - 20;
      state.scale = s;
      state.tx = fitsW ? Math.max(68, (rect.width - W * s) / 2) : 68;
      state.ty = fitsH ? Math.max(16, (rect.height - H * s) / 2) : 16;
      applyTransform();
    }
    el('#sbgnZoomIn').addEventListener('click', () => zoomBy(1.25));
    el('#sbgnZoomOut').addEventListener('click', () => zoomBy(1 / 1.25));
    el('#sbgnZoomFit').addEventListener('click', fitView);
    el('#sbgnZoomOne').addEventListener('click', zoomOne);

    function setFullscreenUi(on) {
      const shell = el('.sbgn-shell'); if (!shell) return;
      shell.classList.toggle('is-fullscreen', !!on);
      const btn = el('#sbgnFullscreenBtn');
      if (btn) { btn.textContent = on ? 'Exit' : 'Full'; btn.title = on ? 'Exit full screen' : 'Full screen'; btn.setAttribute('aria-label', on ? 'Exit full screen' : 'Toggle full screen'); }
      setTimeout(() => syncCanvasSize(), 60);
      setTimeout(() => syncCanvasSize(), 300);
    }
    function toggleFullscreen() {
      const shell = el('.sbgn-shell'); if (!shell) return;
      const nativeFs = document.fullscreenElement || document.webkitFullscreenElement;
      if (nativeFs) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) { try { const p = exit.call(document); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ } }
        return;
      }
      // fallback pseudo-fullscreen class if native fullscreen is unavailable or blocked
      if (shell.classList.contains('is-fullscreen') && state._fsFallback) { state._fsFallback = false; setFullscreenUi(false); return; }
      const fallback = () => { if (document.fullscreenElement || document.webkitFullscreenElement) return; state._fsFallback = true; setFullscreenUi(true); };
      const req = shell.requestFullscreen || shell.webkitRequestFullscreen;
      if (req) {
        try {
          const p = req.call(shell);
          const watchdog = setTimeout(() => { if (!(document.fullscreenElement || document.webkitFullscreenElement) && !shell.classList.contains('is-fullscreen')) fallback(); }, 400);
          if (p && p.then) p.then(() => { clearTimeout(watchdog); }, () => { clearTimeout(watchdog); fallback(); });
          else if (!p && !(document.fullscreenElement || document.webkitFullscreenElement)) { clearTimeout(watchdog); fallback(); }
        } catch (e) { fallback(); }
      } else fallback();
    }
    function cleanupGlobalDiagramListeners(onFs, onKey, onResize) {
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    }
    function onFullscreenChange() {
      const shell = el('.sbgn-shell');
      if (!shell || !shell.isConnected) { cleanupGlobalDiagramListeners(onFullscreenChange, onFsKey, onDiagramResize); return; }
      const on = document.fullscreenElement === shell || document.webkitFullscreenElement === shell;
      if (on) { state._fsFallback = false; setFullscreenUi(true); }
      else if (state._fsFallback) setTimeout(() => syncCanvasSize(), 60);
      else setFullscreenUi(false);
    }
    function onFsKey(e) {
      if (e.key !== 'Escape') return;
      const shell = el('.sbgn-shell');
      if (!shell || !shell.isConnected) { cleanupGlobalDiagramListeners(onFullscreenChange, onFsKey, onDiagramResize); return; }
      if (shell.classList.contains('is-fullscreen') && !(document.fullscreenElement || document.webkitFullscreenElement)) { state._fsFallback = false; setFullscreenUi(false); }
    }
    function onDiagramResize() {
      if (!canvasEl.isConnected) { cleanupGlobalDiagramListeners(onFullscreenChange, onFsKey, onDiagramResize); return; }
      syncCanvasSize();
    }
    el('#sbgnFullscreenBtn').addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    document.addEventListener('keydown', onFsKey);
    // Details panel show/hide toggle
    function setInspectorOpen(open) {
      state.inspectorOpen = !!open;
      const shell = el('.sbgn-shell'); if (shell) shell.classList.toggle('inspector-hidden', !state.inspectorOpen);
      const btn = el('#sbgnInspectorBtn'); if (btn) btn.textContent = state.inspectorOpen ? 'Hide details' : 'Show details';
      setTimeout(() => syncCanvasSize(), 0);
    }
    function showInspector() { if (!state.inspectorOpen) setInspectorOpen(true); }
    el('#sbgnInspectorBtn').addEventListener('click', () => setInspectorOpen(!state.inspectorOpen));

    function syncCanvasSize() {
      const w = canvasEl.clientWidth, h = canvasEl.clientHeight;
      if (!w || !h) return;
      const prev = state._canvasSize;
      state._canvasSize = { w: w, h: h };
      if (state._pendingView) { resetView(state._pendingView); return; }
      if (prev && (prev.w !== w || prev.h !== h)) {
        // Keep the logical centre stable when the map viewport resizes.
        state.tx += (w - prev.w) / 2;
        state.ty += (h - prev.h) / 2;
        applyTransform();
      }
    }
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        if (!canvasEl.isConnected) { ro.disconnect(); return; }
        syncCanvasSize();
      });
      ro.observe(canvasEl);
    }
    window.addEventListener('resize', onDiagramResize);

    function isMapControlTarget(t) { return !!(t && t.closest && t.closest('.sbgn-map-controls')); }
    canvasEl.addEventListener('wheel', e => {
      if (isMapControlTarget(e.target)) return;
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const factor = Math.exp(-delta * 0.0015);
      zoomAt(e.clientX, e.clientY, factor);
    }, { passive: false });
    canvasEl.addEventListener('dblclick', e => {
      if (isMapControlTarget(e.target)) return;
      if (e.target && e.target.closest && e.target.closest('.sbgn-node, .sbgn-process, .sbgn-route-row')) return;
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, e.shiftKey ? 1 / 1.7 : 1.7);
    });

    const activePointers = new Map();
    let panState = null, pinchState = null;
    canvasEl.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (isMapControlTarget(e.target)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size === 1) {
        panState = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
        pinchState = null;
      } else if (activePointers.size === 2) {
        activePointers.forEach((pt, pid) => { try { canvasEl.setPointerCapture(pid); } catch (err) { /* ignore */ } });
        const pts = Array.from(activePointers.values());
        pinchState = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), mx: (pts[0].x + pts[1].x) / 2, my: (pts[0].y + pts[1].y) / 2 };
        panState = null;
      }
      if (!(e.target && e.target.closest && e.target.closest('input,textarea,select'))) {
        try { canvasEl.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
      }
    });
    canvasEl.addEventListener('pointermove', e => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size === 2) {
        if (!pinchState) return;
        const pts = Array.from(activePointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
        if (pinchState.dist > 0 && dist > 0) {
          zoomAt(mx, my, dist / pinchState.dist);
          state.tx += mx - pinchState.mx;
          state.ty += my - pinchState.my;
          applyTransform();
          state._suppressClickUntil = performance.now() + 350;
          canvasEl.classList.add('is-panning');
          e.preventDefault();
        }
        pinchState = { dist: dist, mx: mx, my: my };
        return;
      }
      if (panState && panState.id === e.pointerId) {
        const dx = e.clientX - panState.x, dy = e.clientY - panState.y;
        if (!panState.moved && Math.hypot(dx, dy) <= 4) return;
        if (!panState.moved) {
          panState.moved = true;
          canvasEl.classList.add('is-panning');
          try { canvasEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        }
        panState.x = e.clientX; panState.y = e.clientY;
        state.tx += dx; state.ty += dy;
        applyTransform();
        e.preventDefault();
      }
    });
    function endPointer(e) {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.delete(e.pointerId);
      try { canvasEl.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (panState && panState.id === e.pointerId && panState.moved) state._suppressClickUntil = performance.now() + 350;
      if (activePointers.size === 0) {
        panState = null; pinchState = null;
        canvasEl.classList.remove('is-panning');
      } else if (activePointers.size === 1) {
        const rest = Array.from(activePointers.entries())[0];
        panState = { id: rest[0], x: rest[1].x, y: rest[1].y, moved: true };
        pinchState = null;
      }
    }
    canvasEl.addEventListener('pointerup', endPointer);
    canvasEl.addEventListener('pointercancel', endPointer);
    canvasEl.addEventListener('lostpointercapture', e => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.delete(e.pointerId);
      if (!activePointers.size) { panState = null; pinchState = null; canvasEl.classList.remove('is-panning'); }
    });
    canvasEl.addEventListener('keydown', e => {
      if (e.target && e.target.closest && e.target.closest('input,textarea,select')) return;
      const step = e.shiftKey ? 160 : 60;
      if (e.key === '+' || e.key === '=') { zoomBy(1.2); e.preventDefault(); }
      else if (e.key === '-' || e.key === '_') { zoomBy(1 / 1.2); e.preventDefault(); }
      else if (e.key === '0') { fitView(); e.preventDefault(); }
      else if (e.key === '1') { zoomOne(); e.preventDefault(); }
      else if (e.key === 'ArrowLeft') { state.tx += step; applyTransform(); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { state.tx -= step; applyTransform(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { state.ty += step; applyTransform(); e.preventDefault(); }
      else if (e.key === 'ArrowDown') { state.ty -= step; applyTransform(); e.preventDefault(); }
    });

    function legendHtml() {
      if (state.currentModule) {
        return '<div class="sbgn-legend">' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e8f0fb;border:1px solid #5b7fb0"></span> Functional zone</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:1px solid #334155"></span> Species</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#e7f4f1;border:1px solid #1b7a6e"></span> Fate species</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#f5f3ff;border:1px solid #5b4b9a"></span> Shared / exported</span>' +
          '<span class="sbgn-legend-item"><span class="ui-dot" style="background:#ffffff;border:2px solid #334155"></span> Reaction</span>' +
          '<span class="sbgn-legend-item"><span style="display:inline-block;width:22px;border-top:2px dashed #1b7a6e"></span> Modulation</span>' +
          '<span class="muted" style="margin-left:auto">' + (state.opts && state.opts.slug && state.mode !== 'edit'
            ? 'Click a species node for its concentration mean ± SD; click an arrow or reaction square for rate-law flux.'
            : 'Click a species node, reaction square or arrow to inspect' + (state.mode === 'edit' ? ' and edit its CSV rows.' : ' its reactions and parameters.')) + '</span>' +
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
      const W = 1700;
      // Spacious logical module map: receptors on top, NF-kB hub in the middle, linking hub below it,
      // differentiation to the left, apoptosis and cell cycle along the bottom.
      const KNOWN = {
        'TLR': { x: 320, y: 140, w: 330, h: 118 },
        'BCR': { x: 1000, y: 140, w: 350, h: 118 },
        'NFkB-new': { x: 630, y: 370, w: 420, h: 128 },
        'differentiation': { x: 270, y: 700, w: 280, h: 116 },
        'apoptosis-new': { x: 320, y: 1000, w: 370, h: 116 },
        'cellCycle': { x: 940, y: 1000, w: 380, h: 116 }
      };
      const hasLink = !!(linking && (linking.name || linking.id));
      const linkId = hasLink ? String(linking.id || linking.name) : '';
      const shownRows = hasLink ? Math.min(8, Math.max(1, groups.length)) : 0;
      const linkH = Math.max(220, 78 + shownRows * 40 + 22 + (groups.length > shownRows ? 20 : 0));
      const linkPos = hasLink ? { x: 640, y: 590, w: 580, h: linkH, cx: 930, cy: 590 + linkH / 2, openKey: linkId, isLinkBox: true, m: { id: linkId, name: 'Linking module', is_linking: true, stats: linking.stats || {} } } : null;
      const bottomY = Math.max(1000, (hasLink ? linkPos.y + linkPos.h + 80 : 1000));
      KNOWN['apoptosis-new'].y = bottomY;
      KNOWN['cellCycle'].y = bottomY;
      const pos = {};
      const boxes = [];
      let knownCount = 0;
      modules.forEach(m => {
        const key = String(m.name || m.id || '');
        if (!key) return;
        let p = KNOWN[key] ? Object.assign({}, KNOWN[key]) : null;
        if (p) knownCount++;
        if (!p) p = { x: 0, y: 0, w: 360, h: 118, fallback: true };
        p.m = m; p.openKey = String(m.id || m.name || key); p.key = key;
        pos[key] = p; pos[p.openKey] = p; pos[m.id || key] = p;
        boxes.push(p);
      });
      const allKnown = !boxes.some(p => p.fallback);
      let maxKnownBottom = 0;
      boxes.forEach(b => { if (!b.fallback) maxKnownBottom = Math.max(maxKnownBottom, b.y + b.h); });
      let ex = 280, ey = knownCount ? Math.max(bottomY + 180, maxKnownBottom + 70) : 150, ecol = 0;
      boxes.forEach(p => {
        if (!p.fallback) return;
        p.x = ex; p.y = ey; p.w = 360; p.h = 118;
        ex += p.w + 48; ecol++;
        if (ecol >= 3) { ecol = 0; ex = 280; ey += p.h + 46; }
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
      const bottomBoxes = boxes.filter(p => !p.fallback).map(p => p.y + p.h);
      if (linkPos) bottomBoxes.push(linkPos.y + linkPos.h);
      if (boxes.some(p => p.fallback)) bottomBoxes.push(Math.max(...boxes.filter(p => p.fallback).map(p => p.y + p.h)));
      const H = Math.max(1180, 132 + fates.length * 38 + 48, 124 + inputs.length * 96 + 50, (bottomBoxes.length ? Math.max.apply(null, bottomBoxes) : 0) + 56);

      const svg = [];
      svg.push('<svg class="sbgn-svg" id="sbgnSvg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" style="width:' + W + 'px;height:' + H + 'px;max-width:none" role="img" aria-label="Connected module overview diagram: logical module layout with linking regulation">');
      svg.push('<rect width="' + W + '" height="' + H + '" fill="#fbfcfd"/>');
      svg.push('<g id="sbgnViewport">');
      // subtle map grid for orientation
      svg.push('<g opacity="0.32" pointer-events="none">');
      for (let gx = 270; gx < 1425; gx += 50) svg.push('<line x1="' + gx + '" y1="88" x2="' + gx + '" y2="' + (H - 24) + '" stroke="#e7edf3" stroke-width="1"/>');
      for (let gy = 88; gy < H - 20; gy += 50) svg.push('<line x1="260" y1="' + gy + '" x2="1435" y2="' + gy + '" stroke="#e7edf3" stroke-width="1"/>');
      svg.push('</g>');
      // diagram heading
      svg.push('<text x="276" y="40" font-size="24" font-weight="700" style="fill:#17202a">' + xesc((state.overviewModel && state.overviewModel.name) || state.modelId) + ' · logical module map</text>');
      svg.push('<text x="276" y="66" font-size="14.5" style="fill:#5d6b7a">' + xesc('Receptors → NF-κB hub → fate modules; the linking box lists the species-level regulatory routes crossing modules') + '</text>');

      // input / fate side panels
      const inpX = 26, inpW = 196, inpH = 54;
      const panelTop = 72;
      svg.push('<rect x="14" y="' + panelTop + '" width="' + (inpW + 24) + '" height="' + Math.max(180, inputs.length * 96 + 64) + '" rx="14" fill="#fffdf6" stroke="#eadfc0" stroke-width="1.4" stroke-dasharray="6 4"/>');
      svg.push('<text x="' + inpX + '" y="' + (panelTop + 30) + '" font-size="15" font-weight="700" style="fill:#7c5600">Input curves</text>');
      const fx = 1452, fw = 208;
      const fpanelH = Math.max(180, fates.length * 38 + 66);
      svg.push('<rect x="1440" y="' + panelTop + '" width="236" height="' + fpanelH + '" rx="14" fill="#f6fbfa" stroke="#cfe8e2" stroke-width="1.4" stroke-dasharray="6 4"/>');
      svg.push('<text x="' + fx + '" y="' + (panelTop + 24) + '" font-size="14.5" font-weight="700" style="fill:#134e45">Cell fate / checkpoint</text>');
      svg.push('<text x="' + fx + '" y="' + (panelTop + 42) + '" font-size="14.5" font-weight="700" style="fill:#134e45">species</text>');

      // module boxes (spacious coloured cards)
      boxes.forEach(p => {
        const m = p.m;
        const st = moduleStyle(m.name || m.key);
        const stats = m.stats || {};
        const nsp = stats.species !== undefined ? stats.species : (stats.num_species !== undefined ? stats.num_species : (m.species_count || 0));
        const nrx = stats.reactions !== undefined ? stats.reactions : (stats.num_reactions !== undefined ? stats.num_reactions : (m.reaction_count || 0));
        const keyLine = moduleKeyLine(m.name || m.key);
        svg.push('<g class="sbgn-node sbgn-module" data-module="' + xesc(p.openKey) + '" data-module-key="' + xesc(m.id || m.name) + '" data-module-label="' + xesc(m.name || m.id) + '" tabindex="0" role="button" aria-label="Module ' + xesc(m.name || m.id) + ', ' + nsp + ' species, ' + nrx + ' reactions. Click to open">' +
          '<title>' + xesc((m.name || m.id) + ' — ' + nsp + ' species · ' + nrx + ' reactions') + '</title>' +
          '<rect class="sbgn-node-shape sbgn-mod-bg" x="' + p.x + '" y="' + p.y + '" width="' + p.w + '" height="' + p.h + '" rx="16" fill="' + st.fill + '" stroke="' + st.stroke + '" stroke-width="2.4"/>' +
          '<path d="M ' + (p.x + 9) + ' ' + (p.y + 1) + ' v ' + (p.h - 2) + '" stroke="' + st.stroke + '" stroke-width="6" stroke-linecap="round" opacity="0.9"/>' +
          '<text x="' + (p.x + 22) + '" y="' + (p.y + 33) + '" font-size="21" font-weight="700" style="fill:' + st.label + '">' + xesc(moduleDisplayName(m.name || m.key)) + '</text>' +
          '<text x="' + (p.x + 22) + '" y="' + (p.y + 57) + '" font-size="14" style="fill:#475569">' + xesc(nsp + ' species · ' + nrx + ' reactions') + '</text>' +
          '<text x="' + (p.x + 22) + '" y="' + (p.y + 85) + '" font-size="12.8" style="fill:#475569">' + xesc(shortText(keyLine, Math.max(22, Math.floor((p.w - 46) / 6.2)))) + '</text>' +
          '<path d="M ' + (p.x + p.w - 28) + ' ' + (p.y + 24) + ' l 9 9 l -9 9" fill="none" stroke="' + st.stroke + '" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</g>');
      });

      // linking module box: explicitly lists which species regulate which module targets
      if (hasLink) {
        const lp = linkPos, m = lp.m;
        const lst = m.stats || {};
        const nsp = lst.species !== undefined ? lst.species : (lst.num_species !== undefined ? lst.num_species : (m.species_count || (lst.exported_species || 0)));
        const nrx = lst.reactions !== undefined ? lst.reactions : (lst.num_reactions !== undefined ? lst.num_reactions : (m.reaction_count || 0));
        svg.push('<g class="sbgn-node sbgn-module sbgn-linking-box" data-module="' + xesc(lp.openKey) + '" data-module-key="' + xesc(linkId) + '" data-module-label="' + xesc(linking.name || linkId) + '" tabindex="0" role="button" aria-label="Linking module ' + xesc(linkId) + '. Click to open linking module reactions and species">' +
          '<title>Open linking module ' + xesc(linkId) + ' (' + nsp + ' shared/exported species, ' + nrx + ' reactions)</title>' +
          '<rect class="sbgn-node-shape sbgn-linking-bg" x="' + lp.x + '" y="' + lp.y + '" width="' + lp.w + '" height="' + lp.h + '" rx="18" fill="#f4f7fa" stroke="#5d6b7a" stroke-width="2.6"/>' +
          '<path d="M ' + (lp.x + 10) + ' ' + (lp.y + 1) + ' v ' + (lp.h - 2) + '" stroke="#5d6b7a" stroke-width="6" stroke-linecap="round"/>' +
          '<text x="' + (lp.x + 24) + '" y="' + (lp.y + 33) + '" font-size="19" font-weight="700" style="fill:#334155">Linking module · ' + xesc(linkId) + '</text>' +
          '<text x="' + (lp.x + lp.w - 20) + '" y="' + (lp.y + 33) + '" font-size="12.6" text-anchor="end" style="fill:#64748b">' + xesc(nsp + ' shared/exported species · ' + nrx + ' reactions') + '</text>' +
          '<text x="' + (lp.x + 24) + '" y="' + (lp.y + 55) + '" font-size="12.8" style="fill:#64748b">Cross-module regulation — regulator species → target species</text>' +
          '<text x="' + (lp.x + lp.w - 20) + '" y="' + (lp.y + 55) + '" font-size="12.4" font-weight="700" text-anchor="end" style="fill:#2563eb">Open module →</text>' +
          '<line x1="' + (lp.x + 18) + '" y1="' + (lp.y + 66) + '" x2="' + (lp.x + lp.w - 18) + '" y2="' + (lp.y + 66) + '" stroke="#d5dde6" stroke-width="1.2"/>');
        if (!groups.length) {
          svg.push('<text x="' + (lp.x + 24) + '" y="' + (lp.y + 104) + '" font-size="14" style="fill:#64748b">No cross-module regulatory reactions were detected for this model. Click to open the linking module.</text>');
        }
        groups.slice(0, 8).forEach((gr, gi) => {
          const rowY = lp.y + 78 + gi * 40;
          const tst = moduleStyle(gr.toModules[0] || '');
          const fromLbl = gr.fromModules.map(moduleDisplayName).join(' + ') || 'Linking';
          const toLbl = gr.toModules.map(moduleDisplayName).join(' + ') || 'Module';
          const line2 = routeSpeciesLine(gr, Math.floor((lp.w - 60) / 6.0));
          svg.push('<g class="sbgn-route-row" data-cross-key="' + xesc(gr.key) + '" tabindex="0" role="button" aria-label="Regulation ' + xesc(fromLbl + ' to ' + toLbl + ': ' + line2) + '">' +
            '<title>' + xesc(fromLbl + ' → ' + toLbl + ' · ' + line2 + ' · ' + gr.count + ' reaction' + (gr.count === 1 ? '' : 's')) + '</title>' +
            '<rect class="sbgn-route-bg" x="' + (lp.x + 12) + '" y="' + (rowY - 3) + '" width="' + (lp.w - 24) + '" height="34" rx="9" fill="transparent"/>' +
            '<rect x="' + (lp.x + 18) + '" y="' + (rowY + 4) + '" width="4" height="23" rx="2" fill="' + tst.stroke + '"/>' +
            '<text x="' + (lp.x + 30) + '" y="' + (rowY + 14) + '" font-size="14.4" font-weight="700" style="fill:#1e293b">' + xesc(fromLbl) + ' <tspan style="fill:' + tst.label + '">→ ' + xesc(toLbl) + '</tspan></text>' +
            '<text x="' + (lp.x + lp.w - 20) + '" y="' + (rowY + 14) + '" font-size="11.5" text-anchor="end" style="fill:#64748b">' + gr.count + ' reaction' + (gr.count === 1 ? '' : 's') + '</text>' +
            '<text x="' + (lp.x + 30) + '" y="' + (rowY + 31) + '" font-size="12.2" style="fill:#475569">' + xesc(line2) + '</text>' +
            '</g>');
        });
        if (groups.length > 8) {
          svg.push('<text x="' + (lp.x + 24) + '" y="' + (lp.y + lp.h - 12) + '" font-size="12" style="fill:#64748b">+' + (groups.length - 8) + ' more route(s) — click the linking module to see all.</text>');
        }
        svg.push('</g>');
      }

      // input curve routing with obstacle avoidance; choose shortest clear orthogonal candidate
      const obstacles = boxes.concat(hasLink ? [linkPos] : []);
      function segClear(x1, y1, x2, y2, target) {
        const horiz = Math.abs(y1 - y2) < 0.5;
        const xa = Math.min(x1, x2), xb = Math.max(x1, x2), ya = Math.min(y1, y2), yb = Math.max(y1, y2);
        return !obstacles.some(b => b !== target && (horiz
          ? (y1 > b.y - 10 && y1 < b.y + b.h + 10 && xb > b.x - 10 && xa < b.x + b.w + 10)
          : (x1 > b.x - 10 && x1 < b.x + b.w + 10 && yb > b.y - 10 && ya < b.y + b.h + 10)));
      }
      function pathClear(pts, target) {
        for (let i = 1; i < pts.length; i++) {
          if (!segClear(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, target)) return false;
        }
        return true;
      }
      function pathLength(pts) {
        let len = 0;
        for (let i = 1; i < pts.length; i++) len += Math.abs(pts[i].x - pts[i - 1].x) + Math.abs(pts[i].y - pts[i - 1].y);
        return len;
      }
      function routeInput(start, target) {
        const midX = target.x + target.w / 2, midY = target.y + target.h / 2;
        const cands = [];
        if (start.y >= target.y && start.y <= target.y + target.h) cands.push([start, { x: target.x, y: start.y }]);
        cands.push([start, { x: 252, y: start.y }, { x: 252, y: 104 }, { x: midX, y: 104 }, { x: midX, y: target.y }]);
        cands.push([start, { x: 278, y: start.y }, { x: 278, y: midY }, { x: target.x, y: midY }]);
        const clear = cands.filter(pts => pathClear(pts, target));
        if (clear.length) { clear.sort((a, b) => pathLength(a) - pathLength(b)); return clear[0]; }
        return cands[1];
      }
      inputs.forEach((ie, i) => {
        const iy = 124 + i * 96;
        const target = findPos(ie.module);
        if (!target) return;
        const start = { x: inpX + inpW, y: iy + inpH / 2 };
        const pts = routeInput(start, target);
        const d = roundedOrthoPath(pts, 9);
        const pp = pts[pts.length - 2], tip = pts[pts.length - 1];
        const targetKey = target.openKey || target.key || String(ie.module || '');
        svg.push('<g class="sbgn-edge-group sbgn-input-edge" data-input-route="' + i + '" data-input-idx="' + i + '" data-target-module="' + xesc(targetKey) + '" data-tip="Input ' + xesc(ie.signal || '') + ' → ' + xesc(ie.module || '') + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="18"/>' +
          '<path class="sbgn-edge sbgn-edge--input" d="' + d + '" fill="none" stroke="#b07a00" stroke-width="2.2" stroke-dasharray="6 4" opacity="0.85"/>' +
          arrowPolygon(pp.x, pp.y, tip.x, tip.y, 9.5, '#b07a00') + '</g>');
      });
      // input cards
      inputs.forEach((ie, i) => {
        const y = 124 + i * 96;
        const tpos = findPos(ie.module);
        const targetKey = tpos ? (tpos.openKey || tpos.key || '') : String(ie.module || '');
        svg.push('<g class="sbgn-node sbgn-entry" data-input-idx="' + i + '" data-target-module="' + xesc(targetKey) + '" tabindex="0" role="button" aria-label="Input ' + xesc(ie.signal) + ' to ' + xesc(ie.parameter || '') + '">' +
          '<rect class="sbgn-node-shape" x="' + inpX + '" y="' + y + '" width="' + inpW + '" height="' + inpH + '" rx="22" fill="#fff6dd" stroke="#b07a00" stroke-width="1.8" stroke-dasharray="6 4"/>' +
          '<text x="' + (inpX + 13) + '" y="' + (y + 21) + '" font-size="13.4" font-weight="650" style="fill:#7c5600">' + xesc(shortText((ie.signal || 'signal') + ' → ' + (ie.parameter || ''), 23)) + '</text>' +
          '<text x="' + (inpX + 13) + '" y="' + (y + 40) + '" font-size="11.2" style="fill:#8a6a22">' + xesc(shortText((ie.module ? '→ ' + (moduleDisplayName(ie.module) || ie.module) : '') + (ie.target_species && ie.target_species.length ? ' · ' + ie.target_species.slice(0, 2).join(', ') : ''), 29)) + '</text>' +
          '</g>');
      });
      // fate species with owner module colour dot
      fates.forEach((sp, i) => {
        const name = (sp && typeof sp === 'object') ? (sp.name || sp.species || '') : String(sp);
        const y = 132 + i * 38;
        const owner = fateOwnerModule(name);
        const ost = moduleStyle(owner || '');
        svg.push('<g class="sbgn-node sbgn-fate" data-species="' + xesc(name) + '" data-module="" tabindex="0" role="button" aria-label="Fate species ' + xesc(name) + (owner ? ', ' + xesc(owner) : '') + '">' +
          '<title>' + xesc(name + (owner ? ' · exported by ' + owner : ' · fate/checkpoint species')) + '</title>' +
          '<rect class="sbgn-node-shape" x="' + fx + '" y="' + y + '" width="' + fw + '" height="' + 34 + '" rx="17" fill="#e7f4f1" stroke="#1b7a6e" stroke-width="1.6"/>' +
          '<circle cx="' + (fx + 16) + '" cy="' + (y + 17) + '" r="5.2" fill="' + (owner ? ost.stroke : '#1b7a6e') + '"/>' +
          '<text x="' + (fx + 28) + '" y="' + (y + 22) + '" font-size="13.2" font-weight="600" style="fill:#134e45">' + xesc(shortText(name, 21)) + '</text>' +
          '</g>');
      });

      // ---- regulatory edges around the linking box (orthogonal, labelled with species) ----
      const edgeSvg = [], labelSvg = [];
      function addHubEdge(pts, opts) {
        opts = opts || {};
        const d = roundedOrthoPath(pts, 10);
        const color = opts.color || '#5d6b7a';
        let html = '<g class="sbgn-edge-group sbgn-hub-edge"' + (opts.crossKey ? ' data-cross-key="' + xesc(opts.crossKey) + '"' : '') + (opts.modules ? ' data-hub-modules="' + xesc(opts.modules.join('|')) + '"' : '') + ' data-tip="' + xesc(opts.tip || '') + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="20"/>' +
          '<path class="sbgn-edge" d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + (opts.width || 2.8) + '"' + (opts.dash ? ' stroke-dasharray="' + opts.dash + '"' : '') + ' opacity="0.92"/>';
        if (opts.both) { const p0 = pts[0], p1 = pts[1]; html += arrowPolygon(p1.x, p1.y, p0.x, p0.y, 10.5, color); }
        if (opts.endArrow !== false) { const pn = pts[pts.length - 1], pp = pts[pts.length - 2]; html += arrowPolygon(pp.x, pp.y, pn.x, pn.y, 10.5, color); }
        html += '</g>';
        edgeSvg.push(html);
      }
      function addHubLabel(x, y, text, opts) {
        opts = opts || {};
        labelSvg.push('<text class="sbgn-hub-label" x="' + x + '" y="' + y + '" font-size="' + (opts.size || 12.4) + '" font-weight="' + (opts.weight || 600) + '" text-anchor="' + (opts.anchor || 'start') + '" style="fill:' + (opts.color || '#334155') + '">' + xesc(text) + '</text>');
      }
      if (hasLink) {
        const lp = linkPos;
        const linkBottom = lp.y + lp.h;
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
          const tx = Math.min(lp.x + lp.w - 52, sx - 22), ty = lp.y;
          addHubEdge([{ x: sx, y: sy }, { x: sx, y: 320 }, { x: tx, y: 320 }, { x: tx, y: ty }], {
            color: moduleStyle('BCR').stroke, tip: 'BCR → linking: IKK_on feeds NF-κB / TLR regulation', crossKey: keyOf(gNf), modules: [bcrP.openKey || 'BCR', lp.openKey]
          });
          addHubLabel(tx + 10, 434, 'IKK_on', { color: moduleStyle('BCR').label });
        }
        // TLR ↔ linking (IKK_on / IKK_off)
        if (tlrP) {
          const sx = tlrP.x + tlrP.w * 0.5, sy = tlrP.y + tlrP.h;
          const cx = Math.max(diffP ? diffP.x + diffP.w + 66 : 610, lp.x - 24), ey = lp.y + 190;
          addHubEdge([{ x: sx, y: sy }, { x: sx, y: 310 }, { x: cx, y: 310 }, { x: cx, y: ey }, { x: lp.x, y: ey }], {
            color: moduleStyle('TLR').stroke, both: true, tip: 'TLR ↔ linking: IKK_on → IKK_off (A20 / spontaneous)', crossKey: keyOf(gTlr), modules: [tlrP.openKey || 'TLR', lp.openKey]
          });
          addHubLabel(cx - 12, 520, 'IKK_on ⇄ IKK_off', { anchor: 'end', color: moduleStyle('TLR').label });
        }
        // NF-κB ↔ linking (central vertical)
        if (nfP) {
          const sx = nfP.x + nfP.w * 0.5, sy = nfP.y + nfP.h, ty = lp.y;
          addHubEdge([{ x: sx, y: sy }, { x: sx, y: ty }], {
            color: moduleStyle('NFkB-new').stroke, both: true, tip: 'NF-κB ↔ linking: IKK_on drives IκB degradation; RelAnp50n / cRelnp50n regulate cell cycle, apoptosis and differentiation', crossKey: keyOf(gNf), modules: [nfP.openKey || 'NFkB-new', lp.openKey]
          });
          addHubLabel(sx + 14, 532, 'IKK_on → IκB / Rel release', { color: moduleStyle('NFkB-new').label, size: 12.6 });
          addHubLabel(sx + 14, 553, 'RelAnp50n · cRelnp50n → target modules', { color: '#475569', size: 11.8, weight: 500 });
        }
        // differentiation ↔ linking
        if (diffP) {
          const y = diffP.y + diffP.h * 0.5;
          addHubEdge([{ x: diffP.x + diffP.w, y: y }, { x: lp.x, y: y }], {
            color: moduleStyle('differentiation').stroke, both: true, tip: 'Differentiation ↔ linking: Blimp1 → tcRel; RelAnp50n / cRelnp50n → tA20, IRF4',
            crossKey: keyOf(gDiffTo) || keyOf(gDiffFrom), modules: [diffP.openKey || 'differentiation', lp.openKey]
          });
          const srcDiff = gDiffFrom ? fitListText(gDiffFrom.fromSpecies, 12) : 'Blimp1';
          const dstDiff = gDiffTo ? fitListText(gDiffTo.toSpecies, 11) : 'IRF4, tA20';
          const lx = diffP.x + diffP.w + (lp.x - diffP.x - diffP.w) / 2;
          addHubLabel(lx, y - 12, srcDiff + ' →', { anchor: 'middle', color: moduleStyle('differentiation').label, size: 11.6 });
          addHubLabel(lx, y + 21, '← ' + dstDiff.replace(', ', '/'), { anchor: 'middle', color: '#475569', size: 11.6, weight: 500 });
        }
        // linking → apoptosis
        if (apoP) {
          const tx = apoP.x + apoP.w * 0.5, ty = apoP.y;
          const sx = lp.x + lp.w * 0.36;
          const midY = (linkBottom + ty) / 2;
          addHubEdge([{ x: sx, y: linkBottom }, { x: sx, y: midY }, { x: tx, y: midY }, { x: tx, y: ty }], {
            color: moduleStyle('apoptosis-new').stroke, tip: 'Linking → apoptosis: Bcl2t, Bclxlt, Mcl1t expression', crossKey: keyOf(gApo), modules: [apoP.openKey || 'apoptosis-new', lp.openKey]
          });
          const toApo = gApo ? fitListText(gApo.toSpecies, 32) : 'Bcl2t, Bclxlt, Mcl1t';
          addHubLabel((sx + tx) / 2, midY - 6, toApo.split(',').join(' · '), { anchor: 'middle', color: moduleStyle('apoptosis-new').label, size: 13.2 });
        }
        // linking → cell cycle
        if (cycP) {
          const tx = cycP.x + cycP.w * 0.42, ty = cycP.y;
          const sx = Math.max(lp.x + 60, Math.min(lp.x + lp.w - 60, tx));
          addHubEdge([{ x: sx, y: linkBottom }, { x: sx, y: ty }], {
            color: moduleStyle('cellCycle').stroke, tip: 'Linking → cell cycle: cMyct, Cycdt expression', crossKey: keyOf(gCyc), modules: [cycP.openKey || 'cellCycle', lp.openKey]
          });
          const toCyc = gCyc ? fitListText(gCyc.toSpecies, 24) : 'cMyct, Cycdt';
          addHubLabel(sx + 12, (linkBottom + ty) / 2 + 5, toCyc.split(',').join(' · '), { color: moduleStyle('cellCycle').label, size: 13.2 });
        }
      }
      svg.push(edgeSvg.join(''));
      svg.push(labelSvg.join(''));
      svg.push('</g></svg>');
      stage.innerHTML = svg.join('');
      el('#sbgnLegend').innerHTML = legendHtml();
      state.selection = null;
      state.docW = W; state.docH = H;
      state._overviewLayout = { pos: pos, linkPos: linkPos, W: W, H: H };
      renderOverviewInspector();
      updateToolbar();
      wireCanvasBasics();
      resetView('overview');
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
      let W = layout.W || 1200, H = layout.H || 600;
      const names = species.map(s => s.name).filter(nm => pos[nm]);
      const SPECIES_H = 32, REACTION_W = 16, REACTION_H = 16;
      const inbound = buildInboundLinking(g, overviewObject(), g.module_name || state.currentModule || '');
      const hasInbound = inbound.length > 0;
      const EXT_W = hasInbound ? 460 : 0;
      if (hasInbound) {
        zones.forEach(z => { z.x += EXT_W; });
        Object.keys(pos).forEach(nm => { pos[nm].x += EXT_W; });
        W += EXT_W;
        inbound.sort((a, b) => {
          const ay = pos[a.target] ? pos[a.target].y : 1e9;
          const by = pos[b.target] ? pos[b.target].y : 1e9;
          return ay - by || String(a.target).localeCompare(String(b.target));
        });
        const needH = 122 + inbound.length * 64 + 36;
        if (H < needH) H = needH;
      }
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
        const rad = 18 + (hh % 24);
        const ax = cx + Math.cos(ang) * rad, ay = cy + Math.sin(ang) * rad;
        rlist.push({ rx: rx, ri: ri, involved: involved, ax: ax, ay: ay, x: ax, y: ay, hw: REACTION_W / 2 + 2, hh: REACTION_H / 2 + 2 });
      });
      const spObs = names.map(nm => ({ nm: nm, x: pos[nm].x, y: pos[nm].y, hw: labelWidthFor(nm) / 2 + 6, hh: SPECIES_H / 2 + 2 }));
      const labelObs = zones.map(z => {
        const tw = Math.min(z.w - 56, String(z.label || '').length * 8.4 + 26);
        return { nm: 'label:' + z.label, x: z.x + 20 + tw / 2, y: z.y + 25, hw: tw / 2 + 4, hh: 18 };
      });
      const hardObs = spObs.concat(labelObs);
      for (let pass = 0; pass < 14; pass++) {
        let moved = 0;
        for (let i = 0; i < rlist.length; i++) {
          const r = rlist[i];
          r.x += (r.ax - r.x) * 0.012; r.y += (r.ay - r.y) * 0.012;
          for (let si = 0; si < hardObs.length; si++) {
            const sp = hardObs[si];
            const dx = r.x - sp.x, dy = r.y - sp.y;
            const ox = sp.hw + r.hw - Math.abs(dx), oy = sp.hh + r.hh - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              if (oy < ox) r.y += (dy >= 0 ? 1 : -1) * (oy + 0.5);
              else r.x += (dx >= 0 ? 1 : -1) * (ox + 0.5);
              moved++;
            }
          }
          for (let j = 0; j < i; j++) {
            const q = rlist[j];
            const dx = r.x - q.x, dy = r.y - q.y;
            const ox = r.hw + q.hw + 4 - Math.abs(dx), oy = r.hh + q.hh + 4 - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              if (oy < ox) { const sg = dy >= 0 ? 1 : -1; r.y += sg * (oy * 0.5 + 0.4); q.y -= sg * (oy * 0.5 + 0.4); }
              else { const sg = dx >= 0 ? 1 : -1; r.x += sg * (ox * 0.5 + 0.4); q.x -= sg * (ox * 0.5 + 0.4); }
              moved++;
            }
          }
          if (!Number.isFinite(r.x)) r.x = r.ax;
          if (!Number.isFinite(r.y)) r.y = r.ay;
          r.x = Math.max(26, Math.min(W - 26, r.x));
          r.y = Math.max(26, Math.min(H - 26, r.y));
        }
        if (!moved) break;
      }
      // Final hard projection: ensure no reaction square overlaps a species box or a zone label.
      for (let pass = 0; pass < 24; pass++) {
        let moved = 0;
        for (let i = 0; i < rlist.length; i++) {
          const r = rlist[i];
          for (let oi = 0; oi < hardObs.length; oi++) {
            const sp = hardObs[oi];
            const dx = r.x - sp.x, dy = r.y - sp.y;
            const ox = sp.hw + r.hw - Math.abs(dx), oy = sp.hh + r.hh - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              if (oy <= ox) r.y += (dy >= 0 ? 1 : -1) * (oy + 0.4);
              else r.x += (dx >= 0 ? 1 : -1) * (ox + 0.4);
              moved++;
            }
          }
          r.x = Math.max(26, Math.min(W - 26, r.x));
          r.y = Math.max(26, Math.min(H - 26, r.y));
        }
        if (!moved) break;
      }
      const rpos = {};
      rlist.forEach(r => { rpos[r.rx.id] = { x: r.x, y: r.y }; });
      const dense = reactions.length > 180;
      const defsId = 'sbgn-arrow-' + hashInt(state.modelId + '-' + state.currentModule);
      const svg = [];
      svg.push('<svg class="sbgn-svg" id="sbgnSvg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" style="width:' + W + 'px;height:' + H + 'px;max-width:none" role="img" aria-label="Module ' + xesc(g.module_name || state.currentModule) + ' reaction diagram">');
      svg.push('<defs>' +
        '<marker id="' + defsId + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#4b5a6a"/></marker>' +
        '<marker id="' + defsId + '-mod" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#1b7a6e"/></marker>' +
        '<marker id="' + defsId + '-inbound" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#b07a00"/></marker>' +
        '</defs>');
      svg.push('<rect width="' + W + '" height="' + H + '" fill="#fbfcfd"/>');
      svg.push('<g id="sbgnViewport">');
      // external linking-input panel (outside the module zones)
      if (hasInbound) {
        svg.push('<g class="sbgn-inbound-panel" aria-label="Linking reactions from outside the module">' +
          '<rect x="20" y="46" width="' + (EXT_W - 44) + '" height="' + (H - 92) + '" rx="18" fill="#f8f5fd" stroke="#9b87c9" stroke-width="1.6" stroke-dasharray="8 5"/>' +
          '<text x="38" y="78" font-size="16" font-weight="700" style="fill:#5e4087">Linking reactions from outside</text>' +
          '<text x="38" y="98" font-size="11.5" style="fill:#64748b">External regulators and reactions entering this module</text>' +
          '<line x1="34" y1="108" x2="' + (EXT_W - 42) + '" y2="108" stroke="#ded4f0" stroke-width="1"/>' +
          '</g>');
      }
      // functional zone backdrops (labels are drawn after edges so route lines never obscure them)
      const zoneLabelSvg = [];
      zones.forEach(z => {
        const st = z.style || moduleStyle(g.module_name || state.currentModule);
        svg.push('<g class="sbgn-zone" aria-hidden="true">' +
          '<rect class="sbgn-zone-bg" x="' + z.x + '" y="' + z.y + '" width="' + z.w + '" height="' + z.h + '" rx="18" fill="' + st.fill + '" fill-opacity="0.52" stroke="' + st.stroke + '" stroke-opacity="0.65" stroke-width="1.6" stroke-dasharray="7 5"/>' +
          '</g>');
        zoneLabelSvg.push('<text class="sbgn-zone-label" x="' + (z.x + 20) + '" y="' + (z.y + 32) + '" font-size="15" font-weight="700" style="fill:' + st.label + '">' + xesc(z.label) + '</text>');
      });
      // edges: orthogonal routing with rounded corners from/to node rectangle boundaries
      const edgeRecords = [];
      let edgeIdx = 0;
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
          aC = rp; aW = REACTION_W; aH = REACTION_H; bC = spP; bW = labelWidthFor(spName); bH = SPECIES_H;
        } else {
          aC = spP; aW = labelWidthFor(spName); aH = SPECIES_H; bC = rp; bW = REACTION_W; bH = REACTION_H;
        }
        const p1 = rectEdgePoint(aC, bC, aW, aH);
        const p2 = rectEdgePoint(bC, aC, bW, bH);
        const edgeHash = hashInt((rx ? rx.id : reactionId || '') + '|' + edge.type + '|' + spName);
        const pts = orthoPoints(p1, p2, edgeHash);
        const d = roundedOrthoPath(pts, 6);
        const rxId = rx ? rx.id : (edge.reaction_id || reactionId || '');
        const rc = (rx || {}).row_index;
        const modCls = mod ? ' sbgn-edge--catalysis' : '';
        const opacity = mod ? (dense ? 0.55 : 0.85) : (dense ? 0.4 : 0.78);
        const eidx = edgeIdx++;
        svg.push('<g class="sbgn-edge-group' + modCls + '" data-edge-idx="' + eidx + '" data-reaction-node="' + xesc(rxId) + '" data-species="' + xesc(spName) + '" data-reaction-row="' + (rc !== undefined ? rc : '') + '" data-edge-type="' + xesc(edge.type) + '" data-tip="' + xesc((rx ? (rx.substrate || '∅') + ' → ' + (rx.products || '∅') + ' · ' + (rx.kinetic_law || '') : edge.type)) + '">' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="16"/>' +
          '<path class="sbgn-edge' + modCls + '" d="' + d + '" fill="none" stroke="' + (mod ? '#1b7a6e' : '#4b5a6a') + '" stroke-width="' + (mod ? '1.6' : '1.9') + '"' + (mod ? ' stroke-dasharray="5 4"' : '') + ' marker-end="url(#' + defsId + (mod ? '-mod' : '') + ')" opacity="' + opacity + '"/>' +
          '</g>');
        edgeRecords.push({
          aC: { x: aC.x, y: aC.y }, bC: { x: bC.x, y: bC.y },
          aW: aW, aH: aH, bW: bW, bH: bH, hash: edgeHash
        });
      });
      const inboundEdgeSvg = [], inboundNodeSvg = [], inboundEdgeRecords = [];
      let inboundEdgeIdx = 0;
      function inboundArrow(pts, color, id, targetName, kind, tipName, record) {
        const d = roundedOrthoPath(pts, 8);
        const pp = pts[pts.length - 2], tip = pts[pts.length - 1];
        const attrs = ' data-inbound-id="' + xesc(id) + '"' + (targetName ? ' data-inbound-to="' + xesc(targetName) + '"' : '') + ' data-inbound-kind="' + xesc(kind || '') + '"';
        const eidx = inboundEdgeIdx++;
        inboundEdgeRecords.push(record || null);
        return '<g class="sbgn-inbound-edge" data-inbound-edge-idx="' + eidx + '"' + attrs + ' data-tip="' + xesc(tipName || '') + '">' +
          '<title>' + xesc(tipName || '') + '</title>' +
          '<path class="sbgn-edge-hit" d="' + d + '" fill="none" stroke="transparent" stroke-width="14"/>' +
          '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="2.2"' + (kind === 'entry' ? ' stroke-dasharray="6 4"' : '') + '/>' +
          arrowPolygon(pp.x, pp.y, tip.x, tip.y, 10, color) + '</g>';
      }
      if (hasInbound) {
        inbound.forEach((e, idx) => {
          const rowY = 122 + idx * 64;
          const cy = rowY + 23;
          const id = 'inb-' + idx;
          const srcLabel = e.externalModules.join(' + ');
          const spLabel = fitListText(e.externalSpecies, 34);
          const targetLabel = moduleDisplayName(e.target);
          const tip = srcLabel + ' (' + e.externalSpecies.join(', ') + ') → ' + targetLabel + (e.count > 1 ? ' · ' + e.count + ' linking reaction' + (e.count === 1 ? '' : 's') : '') + (e.laws.length ? ' · ' + e.laws.join(' / ') : '');
          // source box
          inboundNodeSvg.push('<g class="sbgn-inbound-node sbgn-inbound-source" data-inbound-id="' + id + '" data-inbound-species="' + xesc(e.externalSpecies.join('|')) + '">' +
            '<title>' + xesc(tip) + '</title>' +
            '<rect class="sbgn-inbound-box" x="34" y="' + rowY + '" width="206" height="46" rx="11" fill="#ffffff" stroke="#8e6bbf" stroke-width="1.6" stroke-dasharray="5 3"/>' +
            '<text x="44" y="' + (rowY + 18) + '" font-size="10.8" font-weight="700" style="fill:#5e4087">' + xesc(shortText(srcLabel, 32)) + '</text>' +
            '<text x="44" y="' + (rowY + 35) + '" font-size="10.4" style="fill:#334155">' + xesc(spLabel) + '</text>' +
            '</g>');
          // source -> linking reaction node
          inboundEdgeSvg.push(inboundArrow([{ x: 240, y: cy }, { x: 283, y: cy }], '#8e6bbf', id, e.target, 'source', tip, { kind: 'inb-source', cy: cy }));
          // linking reaction node
          inboundNodeSvg.push('<g class="sbgn-inbound-node sbgn-inbound-reaction" data-inbound-id="' + id + '" data-inbound-target="' + xesc(e.target) + '" data-inbound-inside="' + (e.targetInside ? '1' : '0') + '">' +
            '<title>' + xesc(tip) + '</title>' +
            '<rect class="sbgn-inbound-box" x="283" y="' + (cy - 9) + '" width="18" height="18" rx="4" fill="#fff7e6" stroke="#b07a00" stroke-width="1.9"/>' +
            '<text x="292" y="' + (rowY + 47) + '" font-size="9.4" font-weight="650" text-anchor="middle" style="fill:#8a5520">' + (e.count > 1 ? '×' + e.count : 'link') + '</text>' +
            '</g>');
          if (e.targetInside && pos[e.target]) {
            const tp = pos[e.target];
            const tw = labelWidthFor(e.target);
            const tx = tp.x - tw / 2 - 2, ty = tp.y;
            const lane = 448 + (idx % 4) * 8;
            inboundEdgeSvg.push(inboundArrow([{ x: 301, y: cy }, { x: lane, y: cy }, { x: lane, y: ty }, { x: tx, y: ty }], '#b07a00', id, e.target, 'target', tip, { kind: 'inb-target-in', cy: cy, lane: lane, tp: { x: tp.x, y: tp.y }, tw: tw }));
          } else {
            // external linking species produced outside the module; show it and mark its entry into the module
            inboundEdgeSvg.push(inboundArrow([{ x: 301, y: cy }, { x: 318, y: cy }], '#b07a00', id, e.target, 'target', tip, { kind: 'inb-ext-in', cy: cy }));
            inboundNodeSvg.push('<g class="sbgn-inbound-node sbgn-inbound-target-ext" data-inbound-id="' + id + '" data-inbound-target="' + xesc(e.target) + '">' +
              '<title>' + xesc(tip) + '</title>' +
              '<rect class="sbgn-inbound-box" x="318" y="' + (cy - 19) + '" width="108" height="38" rx="10" fill="#fff7e6" stroke="#b07a00" stroke-width="1.6" stroke-dasharray="5 3"/>' +
              '<text x="372" y="' + (cy + 1) + '" font-size="10.8" font-weight="650" text-anchor="middle" style="fill:#7c5600">' + xesc(shortText(e.target, 15)) + '</text>' +
              '<text x="372" y="' + (cy + 14) + '" font-size="9.2" text-anchor="middle" style="fill:#8a6a22">linking species</text>' +
              '</g>');
            inboundEdgeSvg.push(inboundArrow([{ x: 426, y: cy }, { x: 514, y: cy }], '#b07a00', id, e.target, 'entry', tip, { kind: 'inb-entry', cy: cy }));
          }
        });
      }
      svg.push(inboundEdgeSvg.join(''));
      svg.push('<g class="sbgn-zone-labels" aria-hidden="true">' + zoneLabelSvg.join('') + '</g>');
      // species nodes
      species.forEach(sp => {
        const p = pos[sp.name]; if (!p) return;
        const w = labelWidthFor(sp.name), h = SPECIES_H;
        const fate = sp.is_fate;
        const shared = sp.shared || sp.in_linking;
        const fill = fate ? '#e7f4f1' : (shared ? '#f5f3ff' : '#ffffff');
        const stroke = fate ? '#1b7a6e' : (shared ? '#5b4b9a' : '#334155');
        const fs = sp.name.length > 18 ? 10.2 : (sp.name.length > 14 ? 11.4 : 12.8);
        svg.push('<g class="sbgn-node sbgn-species' + (shared ? ' sbgn-shared' : '') + (fate ? ' sbgn-fate' : '') + '" data-species="' + xesc(sp.name) + '" data-node-id="' + xesc(sp.id) + '" tabindex="0" role="button" aria-label="Species ' + xesc(sp.name) + (shared ? ', shared/exported' : '') + '">' +
          '<title>' + xesc(sp.name + (sp.module ? ' · ' + sp.module : '')) + '</title>' +
          '<rect class="sbgn-node-shape" x="' + (p.x - w / 2).toFixed(1) + '" y="' + (p.y - h / 2).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h + '" rx="11" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.8"/>' +
          '<text class="sbgn-node-label" x="' + p.x.toFixed(1) + '" y="' + (p.y + 5).toFixed(1) + '" font-size="' + fs + '" style="font-size:' + fs + 'px" text-anchor="middle">' + xesc(sp.name) + '</text>' +
          '</g>');
      });
      // reaction process squares
      reactions.forEach(rx => {
        const p = rpos[rx.id]; if (!p) return;
        svg.push('<g class="sbgn-process" data-reaction-node="' + xesc(rx.id) + '" data-reaction-row="' + rx.row_index + '" tabindex="0" role="button" aria-label="Reaction ' + (rx.row_index + 1) + ': ' + xesc((rx.substrate || '∅') + ' to ' + (rx.products || '∅')) + '">' +
          '<rect class="sbgn-process-shape" x="' + (p.x - REACTION_W / 2).toFixed(1) + '" y="' + (p.y - REACTION_H / 2).toFixed(1) + '" width="' + REACTION_W + '" height="' + REACTION_H + '" rx="4" fill="#ffffff" stroke="#334155" stroke-width="1.8"/>' +
          '<title>' + xesc((rx.substrate || '∅') + ' → ' + (rx.products || '∅') + ' · ' + (rx.kinetic_law || '')) + '</title></g>');
      });
      if (hasInbound) svg.push(inboundNodeSvg.join(''));
      svg.push('</g></svg>');
      stage.innerHTML = svg.join('');
      el('#sbgnLegend').innerHTML = legendHtml();
      state.docW = W; state.docH = H;
      state._layout = { pos: pos, rpos: rpos, W: W, H: H, zones: zones, edges: edgeRecords, inboundEdges: inboundEdgeRecords };
    }

    function renderModuleDetail() {
      const g = state.moduleGraph;
      if (!g) return;
      layoutAndRenderModule(g);
      renderModuleInspector();
      updateToolbar();
      wireCanvasBasics();
      resetView('module');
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
          : 'Species are arranged in functional zones (receptor, cytoplasm, nucleus, phase modules, etc.) with orthogonal routed reactions. Click a species node, reaction square or any arrow to inspect its CSV/rate-law/parameter rows' + (state.mode === 'edit' ? ' and edit them.' : '.')) +
        (state.opts && state.opts.slug && state.mode !== 'edit' ? ' In this result view, clicking a species node plots its concentration mean ± SD and clicking an arrow plots its rate-law flux.' : '') + '</p>' +
        (state.mode === 'edit' ? '<div class="btn-row"><button type="button" class="small primary" id="sbgnInspAddBtn">+ Add reaction</button></div>' : '') +
        '</div>' +
        routeListHtml(relevant, isLink ? 'Cross-module regulation routes (species → target)' : 'Cross-module regulation involving this module');
      wireRouteButtons(inspector);
      const add = $('#sbgnInspAddBtn', inspector);
      if (add) add.addEventListener('click', showAddReactionForm);
    }

    function renderCrossLinkInspector(group) {
      showInspector();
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
      showInspector();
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
      showInspector();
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
      wrap.innerHTML = '<p class="muted" style="font-size:12.5px">Loading concentration time course for ' + xesc(spName) + '…</p>';
      try {
        const res = await fetchJSON('/api/runs/' + encodeURIComponent(state.opts.slug) + '/diagram/species/' + encodeURIComponent(spName));
        if (!res || !res.available) {
          wrap.innerHTML = '<h4>Concentration over time</h4><p class="muted" style="font-size:12.5px">' + xesc((res && res.reason) || ('Species ' + spName + ' is not available in this result.')) + '</p>';
          return;
        }
        const times = res.time || [], means = res.mean || [], sds = res.sd || null;
        const repSds = res.rep_sd || null;
        const pts = [];
        for (let i = 0; i < times.length; i++) {
          const t = Number(times[i]), v = Number(means[i]);
          if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
          pts.push([t, v]);
        }
        if (!pts.length) {
          wrap.innerHTML = '<h4>Concentration over time</h4><p class="muted" style="font-size:12.5px">No finite concentration points were stored for ' + xesc(spName) + '.</p>';
          return;
        }
        const repsN = Math.max(1, Number(res.replicates || 1) || 1);
        const hasCellSd = !!(sds && sds.some(x => x !== null && x !== undefined && Number.isFinite(Number(x))));
        const hasRepSd = !!(repSds && repSds.some(x => x !== null && x !== undefined && Number.isFinite(Number(x))));
        const canChoose = repsN > 1 && hasCellSd && hasRepSd;
        let errMode = (repsN > 1 && hasRepSd) ? 'replicate' : 'cell';
        let valueMode = 'absolute';
        function bandsFor(mode) {
          const src = (mode === 'replicate' && hasRepSd) ? repSds : (hasCellSd ? sds : null);
          if (!src) return null;
          const out = [];
          for (let i = 0; i < times.length; i++) {
            const v = Number(means[i]), sd = (src[i] === null || src[i] === undefined) ? NaN : Number(src[i]);
            out.push(Number.isFinite(v) && Number.isFinite(sd) && sd >= 0 ? [v - sd, v + sd] : null);
          }
          return out.some(Boolean) ? out : null;
        }
        function renderSpeciesPlot() {
          const bands = bandsFor(errMode);
          const hasBand = !!bands;
          const which = errMode === 'replicate' ? ('across ' + repsN + ' replicates') : 'across cells';
          const foldMode = valueMode === 'fold';
          const view = (typeof applyValuePresentation === 'function')
            ? applyValuePresentation(pts, bands, foldMode)
            : { points: pts, band: bands, ok: true };
          const heading = foldMode ? ('Fold change from t = 0 — ' + (hasBand ? 'mean ± SD ' + which : 'mean')) :
            ('Concentration over time — ' + (hasBand ? 'mean ± SD ' + which : 'mean'));
          wrap.innerHTML = '<h4>' + xesc(heading) + '</h4>' +
            '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">' +
            (canChoose ? '<label class="field" style="max-width:180px;margin:4px 0"><span class="lbl">Error region</span><select id="sbgnSpeciesErrMode"><option value="replicate">Replicates</option><option value="cell">Cells</option></select></label>' : '') +
            '<label class="field" style="max-width:200px;margin:4px 0"><span class="lbl">Values</span><select id="sbgnSpeciesValueMode"><option value="absolute">Absolute values</option><option value="fold">Fold change from t=0</option></select></label>' +
            '</div>' +
            '<canvas id="sbgnRunSpeciesCanvas" style="width:100%;height:220px" class="main-chart" role="img" aria-label="Species concentration time course"></canvas>' +
            '<p class="muted sbgn-plot-note">' + xesc((foldMode && !view.ok ? 'Fold change unavailable (baseline at t=0 is zero). ' : '') + (res.note || '')) + '</p>';
          const sel = $('#sbgnSpeciesErrMode', wrap);
          if (sel) { sel.value = errMode; sel.addEventListener('change', () => { errMode = sel.value === 'cell' ? 'cell' : 'replicate'; renderSpeciesPlot(); }); }
          const valSel = $('#sbgnSpeciesValueMode', wrap);
          if (valSel) { valSel.value = valueMode; valSel.addEventListener('change', () => { valueMode = valSel.value === 'fold' ? 'fold' : 'absolute'; renderSpeciesPlot(); }); }
          const canvas = $('#sbgnRunSpeciesCanvas', wrap);
          if (canvas && typeof drawChart === 'function') {
            const series = { label: spName, color: PALETTE[0], points: view.points, visible: true };
            if (view.band && view.band.some(Boolean)) series.band = view.band;
            drawChart(canvas, [series], { xLabel: res.time_label || 'time_h',
              yLabel: spName + (foldMode ? ' (fold change from t=0)' : ''),
              width: 300, height: 220, small: true, hideNegXLabels: true });
          }
        }
        renderSpeciesPlot();
        if (state.opts && typeof state.opts.onSpeciesClick === 'function') {
          try { state.opts.onSpeciesClick(spName, moduleName, pts); } catch (e) { /* ignore */ }
        }
      } catch (err) {
        wrap.innerHTML = '<h4>Concentration over time</h4><p class="muted" style="font-size:12.5px">Could not load species time course: ' + xesc(err && err.message ? err.message : err) + '</p>';
      }
    }

    async function plotRunFlux(rowIndex, edgeInfo) {
      const wrap = $('#sbgnFluxPlotWrap', inspector);
      if (!wrap) return;
      if (!state.opts || !state.opts.slug || !state.currentModule) return;
      wrap.innerHTML = '<p class="muted" style="font-size:12.5px">Evaluating flux from the rate-law terms…</p>';
      try {
        const qs = new URLSearchParams();
        qs.set('module', state.currentModule);
        qs.set('row_index', String(rowIndex));
        if (edgeInfo && edgeInfo.edgeType) qs.set('edge_type', edgeInfo.edgeType);
        if (edgeInfo && edgeInfo.species) qs.set('edge_species', edgeInfo.species);
        const res = await fetchJSON('/api/runs/' + encodeURIComponent(state.opts.slug) + '/diagram/flux?' + qs.toString());
        if (!res || !res.available) {
          wrap.innerHTML = '<p class="muted" style="font-size:12.5px">' + xesc((res && res.reason) || 'Flux is not available for this arrow.') + '</p>';
          return;
        }
        const times = res.time || [], flux = res.flux || [];
        const pts = [];
        for (let i = 0; i < times.length; i++) {
          const t = Number(times[i]), v = Number(flux[i]);
          if (Number.isFinite(t) && Number.isFinite(v)) pts.push([t, v]);
        }
        if (!pts.length) { wrap.innerHTML = '<p class="muted" style="font-size:12.5px">No finite flux values were produced for this arrow.</p>'; return; }
        const roleNames = { consumption: 'consumption arrow (species → reaction)', production: 'production arrow (reaction → species)', modulation: 'modulation arrow (modifier → reaction rate)' };
        let roleLine = '';
        if (edgeInfo && edgeInfo.edgeType) {
          roleLine = '<p class="muted sbgn-plot-note">Arrow: ' + xesc((edgeInfo.species ? edgeInfo.species + ' · ' : '') + (roleNames[edgeInfo.edgeType] || edgeInfo.edgeType)) + '</p>';
        }
        const rs = res.effective_reactions || [];
        let exprHtml = '';
        if (rs.length === 1) {
          const r = rs[0];
          exprHtml = '<p class="sbgn-flux-formula"><strong>' + xesc(r.kinetic_law || res.kinetic_law || 'rate law') + '</strong> = ' + xesc(r.resolved_definition || r.law_definition || res.law_definition || '') + '</p>';
        } else if (rs.length > 1) {
          exprHtml = '<details class="ui-details" style="margin:4px 0"><summary>Effective rate laws (' + rs.length + ' linking reactions summed)</summary><div class="sbgn-param-list" style="margin-top:6px">' +
            rs.map(r => '<div class="sbgn-param-row"><span class="sbgn-param-name">' + xesc((r.substrate || '∅') + ' → ' + (r.products || '∅')) + '</span><span class="muted">' + xesc(r.kinetic_law || '') + (r.resolved_definition ? ' = ' + xesc(r.resolved_definition) : '') + '</span></div>').join('') + '</div></details>';
        }
        const peakTxt = res.peak ? ('Peak |flux| = ' + fmt(res.peak.value) + ' at t = ' + fmt(res.peak.time) + ' h') : '';
        wrap.innerHTML = roleLine + exprHtml +
          '<canvas id="sbgnFluxCanvas" style="width:100%;height:220px" class="main-chart" role="img" aria-label="Reaction flux time course"></canvas>' +
          '<p class="muted sbgn-plot-note">' + xesc(res.method || '') + (peakTxt ? ' · ' + xesc(peakTxt) : '') + '</p>';
        const canvas = $('#sbgnFluxCanvas', wrap);
        if (canvas && typeof drawChart === 'function') {
          const palette = (typeof PALETTE !== 'undefined' && PALETTE.length > 2) ? PALETTE[2] : '#2f9e5f';
          const viewPts = (typeof prependSteadyState === 'function') ? prependSteadyState(pts, null).points : pts;
          drawChart(canvas, [{ label: 'reaction flux', color: palette, points: viewPts, visible: true }],
            { xLabel: res.time_label || 'time_h', yLabel: 'reaction flux', width: 300, height: 220, small: true, hideNegXLabels: true });
        }
      } catch (err) {
        wrap.innerHTML = '<p class="muted" style="font-size:12.5px">Could not evaluate flux: ' + xesc(err && err.message ? err.message : err) + '</p>';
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
    function renderReactionInspector(rowIndex, isAdd, edgeInfo) {
      showInspector();
      const g = state.moduleGraph; if (!g) return;
      const rx = isAdd ? { row_index: -1, substrate: '', products: '', kinetic_law: '', modifiers: '', parameters: '' } : findReaction(rowIndex);
      if (!rx) { inspector.innerHTML = '<p class="muted">Reaction not found.</p>'; return; }
      state.selection = { type: 'reaction', row_index: rx.row_index };
      const editing = state.mode === 'edit';
      const showFlux = !isAdd && !editing && state.opts && state.opts.slug;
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
      if (showFlux) {
        const fluxHeading = (edgeInfo && edgeInfo.edgeType) ? 'Flux through arrow' : 'Reaction flux over time';
        html += '<div class="ui-inspector-section sbgn-flux-section" id="sbgnFluxSection"><h4>' + fluxHeading + '</h4><div id="sbgnFluxPlotWrap"><p class="muted" style="font-size:12.5px">Evaluating flux from the rate-law terms…</p></div></div>';
      }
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
      if (showFlux) plotRunFlux(rx.row_index, edgeInfo || null).catch(() => {});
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

    function selectReaction(rowIndex, scrollToInspector, edgeInfo) {
      if (!state.moduleGraph) return;
      const rx = findReaction(rowIndex);
      if (!rx) return;
      markSelectedSvg({ reactionRow: rx.row_index });
      renderReactionInspector(rx.row_index, false, edgeInfo || null);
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
      let hoverEl = null, pinnedEl = null, pinnedType = '';
      svg.addEventListener('click', e => {
        if (performance.now() < state._suppressClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
        const t = e.target;
        // Clicking a node/edge pins its hover-style highlight (and related network) until a click elsewhere.
        const hlClick = resolveHighlightTarget(t);
        if (hlClick) pinHighlight(hlClick.el, hlClick.type);
        else clearPinnedHighlight();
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
        const edgeEl = t.closest('.sbgn-edge-group');
        if (edgeEl && state.currentModule) {
          const rowAttr = edgeEl.getAttribute('data-reaction-row');
          const row = parseInt(rowAttr, 10);
          if (Number.isFinite(row)) {
            selectReaction(row, true, { species: edgeEl.getAttribute('data-species') || '', edgeType: edgeEl.getAttribute('data-edge-type') || '' });
            return;
          }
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
      // ---- hover highlighting: hovering a line highlights its connected nodes, and vice versa ----
      const cssEsc = v => (window.CSS && CSS.escape ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, '\\$&'));
      function clearHoverClassesOnly() {
        if (!svg) return;
        svg.querySelectorAll('.is-hover, .is-related, .is-dimmed').forEach(x => x.classList.remove('is-hover', 'is-related', 'is-dimmed'));
      }
      function clearHover() {
        if (!svg) return;
        hoverEl = null;
        if (pinnedEl && svg.contains(pinnedEl)) { applyHighlight(pinnedEl, pinnedType); return; }
        clearHoverClassesOnly();
      }
      function pinHighlight(el, type) {
        if (!svg || !el) return;
        pinnedEl = el;
        pinnedType = type || '';
        hoverEl = null;
        svg.classList.add('is-highlight-pinned');
        applyHighlight(pinnedEl, pinnedType);
      }
      function clearPinnedHighlight() {
        if (!svg) return;
        pinnedEl = null;
        pinnedType = '';
        hoverEl = null;
        svg.classList.remove('is-highlight-pinned');
        clearHoverClassesOnly();
        svg.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
      }
      function applyDimming(keep) {
        if (!svg) return;
        if (state.currentModule) {
          svg.querySelectorAll('.sbgn-species, .sbgn-process, .sbgn-edge-group, .sbgn-inbound-node, .sbgn-inbound-edge').forEach(x => {
            if (!keep.has(x)) x.classList.add('is-dimmed');
          });
          return;
        }
        svg.querySelectorAll('.sbgn-module').forEach(m => {
          if (m.classList.contains('sbgn-linking-box')) return;
          if (!keep.has(m)) m.classList.add('is-dimmed');
        });
        svg.querySelectorAll('.sbgn-entry, .sbgn-fate, .sbgn-hub-edge, .sbgn-input-edge').forEach(x => {
          if (!keep.has(x)) x.classList.add('is-dimmed');
        });
        const linkBox = svg.querySelector('.sbgn-linking-box');
        if (!(linkBox && linkBox.classList.contains('is-dimmed'))) {
          svg.querySelectorAll('.sbgn-route-row').forEach(r => { if (!keep.has(r)) r.classList.add('is-dimmed'); });
        }
      }
      function moduleElsByNameList(names) {
        const list = (names || []).filter(Boolean);
        if (!list.length) return [];
        return Array.from(svg.querySelectorAll('.sbgn-module')).filter(el => {
          const a = el.getAttribute('data-module'), b = el.getAttribute('data-module-key');
          return list.some(n => n === a || n === b);
        });
      }
      function applyHighlight(el, type) {
        if (!el) return;
        clearHoverClassesOnly();
        const keep = new Set([el]);
        const addRel = x => {
          if (!x) return;
          if (x !== el) { x.classList.add('is-related'); keep.add(x); }
        };
        function highlightSpeciesNetwork(spName, addRelated) {
          if (!spName) return;
          const rxIds = new Set();
          svg.querySelectorAll('.sbgn-edge-group[data-species="' + cssEsc(spName) + '"]').forEach(ed => {
            addRelated(ed);
            const r = ed.getAttribute('data-reaction-node');
            if (r !== null && r !== undefined) rxIds.add(r);
          });
          const relatedSpecies = new Set();
          rxIds.forEach(rid => {
            svg.querySelectorAll('.sbgn-process[data-reaction-node="' + cssEsc(rid) + '"]').forEach(addRelated);
            svg.querySelectorAll('.sbgn-edge-group[data-reaction-node="' + cssEsc(rid) + '"]').forEach(ed => {
              addRelated(ed);
              const sName = ed.getAttribute('data-species');
              if (sName && sName !== spName) relatedSpecies.add(sName);
            });
          });
          relatedSpecies.forEach(sName => svg.querySelectorAll('.sbgn-species[data-species="' + cssEsc(sName) + '"]').forEach(addRelated));
        }
        function highlightReactionNetwork(rxId, addRelated) {
          if (!rxId) return;
          svg.querySelectorAll('.sbgn-process[data-reaction-node="' + cssEsc(rxId) + '"]').forEach(addRelated);
          const relatedSpecies = new Set();
          svg.querySelectorAll('.sbgn-edge-group[data-reaction-node="' + cssEsc(rxId) + '"]').forEach(ed => {
            addRelated(ed);
            const sName = ed.getAttribute('data-species');
            if (sName) relatedSpecies.add(sName);
          });
          relatedSpecies.forEach(sName => {
            svg.querySelectorAll('.sbgn-species[data-species="' + cssEsc(sName) + '"]').forEach(addRelated);
            svg.querySelectorAll('.sbgn-inbound-edge[data-inbound-to="' + cssEsc(sName) + '"]').forEach(ie => {
              const id = ie.getAttribute('data-inbound-id');
              if (!id) return;
              svg.querySelectorAll('[data-inbound-id="' + cssEsc(id) + '"]').forEach(addRelated);
            });
          });
        }
        el.classList.add('is-hover');
        if (state.currentModule) {
          if (type === 'module-edge') {
            const spName = el.getAttribute('data-species');
            const rxId = el.getAttribute('data-reaction-node');
            if (spName) svg.querySelectorAll('.sbgn-species[data-species="' + cssEsc(spName) + '"]').forEach(addRel);
            if (rxId) highlightReactionNetwork(rxId, addRel);
            else if (spName) highlightSpeciesNetwork(spName, addRel);
          } else if (type === 'species') {
            const spName = el.getAttribute('data-species');
            highlightSpeciesNetwork(spName, addRel);
            svg.querySelectorAll('.sbgn-inbound-edge[data-inbound-to="' + cssEsc(spName) + '"]').forEach(ie => {
              const id = ie.getAttribute('data-inbound-id');
              if (!id) return;
              svg.querySelectorAll('[data-inbound-id="' + cssEsc(id) + '"]').forEach(addRel);
            });
          } else if (type === 'process') {
            const rxId = el.getAttribute('data-reaction-node');
            const sps = new Set();
            svg.querySelectorAll('.sbgn-edge-group[data-reaction-node="' + cssEsc(rxId) + '"]').forEach(ed => {
              addRel(ed);
              const sName = ed.getAttribute('data-species'); if (sName) sps.add(sName);
            });
            sps.forEach(sName => svg.querySelectorAll('.sbgn-species[data-species="' + cssEsc(sName) + '"]').forEach(addRel));
          } else if (type === 'inbound') {
            const carrier = el.closest('[data-inbound-id]') || el;
            const id = carrier.getAttribute('data-inbound-id');
            if (id) {
              svg.querySelectorAll('[data-inbound-id="' + cssEsc(id) + '"]').forEach(addRel);
              const targets = new Set();
              svg.querySelectorAll('[data-inbound-id="' + cssEsc(id) + '"]').forEach(x => {
                const t = x.getAttribute('data-inbound-to') || x.getAttribute('data-inbound-target');
                if (t) targets.add(t);
              });
              targets.forEach(t => {
                const spEl = svg.querySelector('.sbgn-species[data-species="' + cssEsc(t) + '"]');
                if (spEl) {
                  addRel(spEl);
                  highlightSpeciesNetwork(t, addRel);
                }
              });
            }
          }
          applyDimming(keep);
          return;
        }
        // overview map
        if (type === 'route') {
          const key = el.getAttribute('data-cross-key');
          svg.querySelectorAll('.sbgn-route-row[data-cross-key="' + cssEsc(key) + '"], .sbgn-hub-edge[data-cross-key="' + cssEsc(key) + '"]').forEach(x => {
            if (x !== el) addRel(x);
          });
          const gr = findRouteGroup(key);
          const names = gr ? gr.fromModules.concat(gr.toModules) : [];
          moduleElsByNameList(names).forEach(m => { if (m !== el) addRel(m); });
          const linkEl = svg.querySelector('.sbgn-linking-box'); if (linkEl) addRel(linkEl);
        } else if (type === 'hub-edge') {
          const key = el.getAttribute('data-cross-key');
          const mods = (el.getAttribute('data-hub-modules') || '').split('|').filter(Boolean);
          moduleElsByNameList(mods).forEach(m => addRel(m));
          if (key) svg.querySelectorAll('.sbgn-route-row[data-cross-key="' + cssEsc(key) + '"], .sbgn-hub-edge[data-cross-key="' + cssEsc(key) + '"]').forEach(x => {
            if (x !== el) addRel(x);
          });
        } else if (type === 'input-edge') {
          const idx = el.getAttribute('data-input-idx');
          const tgt = el.getAttribute('data-target-module');
          if (idx !== null) svg.querySelectorAll('.sbgn-entry[data-input-idx="' + cssEsc(idx) + '"]').forEach(addRel);
          if (tgt) moduleElsByNameList([tgt]).forEach(addRel);
        } else if (type === 'input-card') {
          const idx = el.getAttribute('data-input-idx');
          const tgt = el.getAttribute('data-target-module');
          if (idx !== null) svg.querySelectorAll('.sbgn-input-edge[data-input-idx="' + cssEsc(idx) + '"]').forEach(addRel);
          if (tgt) moduleElsByNameList([tgt]).forEach(addRel);
        } else if (type === 'module') {
          const ids = [el.getAttribute('data-module'), el.getAttribute('data-module-key')].filter(Boolean);
          const isLinkBox = el.classList.contains('sbgn-linking-box');
          svg.querySelectorAll('.sbgn-hub-edge').forEach(edge => {
            if (isLinkBox) { addRel(edge); return; }
            const mods = (edge.getAttribute('data-hub-modules') || '').split('|');
            if (ids.some(id => mods.indexOf(id) !== -1)) addRel(edge);
          });
          svg.querySelectorAll('.sbgn-input-edge').forEach(edge => {
            if (isLinkBox) return;
            if (ids.indexOf(edge.getAttribute('data-target-module')) !== -1) {
              addRel(edge);
              const idx = edge.getAttribute('data-input-idx');
              if (idx !== null) svg.querySelectorAll('.sbgn-entry[data-input-idx="' + cssEsc(idx) + '"]').forEach(addRel);
            }
          });
          svg.querySelectorAll('.sbgn-route-row').forEach(row => {
            if (isLinkBox) { addRel(row); return; }
            const key = row.getAttribute('data-cross-key');
            const gr = findRouteGroup(key);
            const names = gr ? gr.fromModules.concat(gr.toModules) : [];
            if (names.some(n => ids.indexOf(n) !== -1)) addRel(row);
          });
        }
        applyDimming(keep);
      }
      function setHover(el, type) {
        if (!el) return;
        if (pinnedEl && svg.contains(pinnedEl)) return;
        hoverEl = el;
        applyHighlight(el, type);
      }
      function resolveHighlightTarget(t) {
        if (!t || !t.closest) return null;
        if (state.currentModule) {
          const inb = t.closest('.sbgn-inbound-node, .sbgn-inbound-edge');
          if (inb) return { el: inb, type: 'inbound' };
          const edge = t.closest('.sbgn-edge-group');
          if (edge) return { el: edge, type: 'module-edge' };
          const sp = t.closest('.sbgn-species');
          if (sp) return { el: sp, type: 'species' };
          const pr = t.closest('.sbgn-process');
          if (pr) return { el: pr, type: 'process' };
        } else {
          const row = t.closest('.sbgn-route-row');
          if (row) return { el: row, type: 'route' };
          const hub = t.closest('.sbgn-hub-edge');
          if (hub) return { el: hub, type: 'hub-edge' };
          const ie = t.closest('.sbgn-input-edge');
          if (ie) return { el: ie, type: 'input-edge' };
          const en = t.closest('.sbgn-entry');
          if (en) return { el: en, type: 'input-card' };
          const mod = t.closest('.sbgn-module');
          if (mod) return { el: mod, type: 'module' };
          const fate = t.closest('.sbgn-fate');
          if (fate) return { el: fate, type: 'fate' };
        }
        return null;
      }
      svg.addEventListener('mouseover', e => {
        if (pinnedEl && svg.contains(pinnedEl)) return;
        const t = e.target;
        if (!t || !t.closest) return;
        const h = resolveHighlightTarget(t);
        if (!h) { if (hoverEl) clearHover(); return; }
        if (h.el === hoverEl) return;
        setHover(h.el, h.type);
      });
      svg.addEventListener('mouseleave', () => clearHover());

      // Clicking outside the SVG (inspector, controls, page) clears a pinned highlight.
      const onDocClickOutside = e => {
        if (!svg.isConnected) { document.removeEventListener('click', onDocClickOutside, true); return; }
        if (e.target && svg.contains(e.target)) return;
        clearPinnedHighlight();
      };
      if (state._pinDocClickHandler) { document.removeEventListener('click', state._pinDocClickHandler, true); }
      state._pinDocClickHandler = onDocClickOutside;
      document.addEventListener('click', onDocClickOutside, true);

      svg.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          const target = e.target.closest('[data-cross-key],[data-module],[data-reaction-row],[data-species],[data-input-idx]');
          if (target) { e.preventDefault(); target.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
        }
      });
    }
    function renderConnectionInspector(c) {
      showInspector();
      const ev = c.evidence || [];
      inspector.innerHTML = '<div class="ui-inspector-section"><h4>Module connection</h4>' +
        '<p><strong>' + xesc(c.source) + ' ↔ ' + xesc(c.target) + '</strong></p>' +
        '<p class="muted" style="font-size:12.5px">' + esc(c.evidence_count || ev.length || 0) + ' linking/shared species interaction' + ((c.evidence_count || ev.length || 0) === 1 ? '' : 's') + '</p>' +
        (c.shared_species && c.shared_species.length ? '<p class="muted" style="font-size:12.5px">Shared species: ' + esc(c.shared_species.join(', ')) + '</p>' : '') +
        (ev.length ? '<h4>Example linking reactions</h4><ul class="sbgn-param-list">' + ev.map(x => '<li><span>' + esc((x.substrate || '∅') + ' → ' + (x.products || '∅')) + '</span><span>' + esc(x.kinetic_law || '') + '</span></li>').join('') + '</ul>' : '') +
        '</div>';
    }

    /* ---------------- load / init ---------------- */
    function isNetworkFetchError(err) {
      const msg = String(err && err.message ? err.message : err || '');
      if (/HTTP\s+\d+/i.test(msg)) return false; // an HTTP response arrived; not a network failure
      return /failed to fetch|networkerror|load failed|network request failed|fetch failed|econnrefused|econnreset|networkerror when attempting/i.test(msg);
    }
    function isTransientFetchError(err) {
      if (isNetworkFetchError(err)) return true;
      const msg = String(err && err.message ? err.message : err || '');
      const m = /HTTP\s+(\d+)/i.exec(msg);
      return !!m && ['408', '425', '429', '500', '502', '503', '504'].indexOf(m[1]) !== -1;
    }
    async function fetchJSONRetry(url, opts, tries) {
      const n = tries || 5;
      let lastErr = null;
      for (let attempt = 0; attempt < n; attempt++) {
        try { return await fetchJSON(url, opts); }
        catch (err) {
          lastErr = err;
          if (!isTransientFetchError(err) || attempt === n - 1) throw err;
          const waitMs = Math.min(2400, 300 * Math.pow(2, attempt));
          setSvgStatus('Server temporarily unavailable — retrying (' + (attempt + 1) + '/' + (n - 1) + ')…', 'info');
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }
      }
      throw lastErr;
    }
    function wireRetryButton() {
      const btn = statusEl.querySelector('#sbgnRetryLoad');
      if (btn) btn.addEventListener('click', () => loadOverview());
    }
    async function loadOverview() {
      setSvgStatus('Loading ' + (state.mode === 'edit' && !state.draftId ? 'editing draft' : 'model diagram') + '…', 'info');
      try {
        if (state.mode === 'edit') {
          if (!state.draftId) {
            const res = await fetchJSONRetry('/api/models/' + encodeURIComponent(state.modelId) + '/drafts', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
            }, 5);
            state.draftId = res.draft_id;
            state.baseManifest = res.base_manifest || null;
            state.overview = { overview: res.overview && (res.overview.overview || res.overview), model: (res.overview && res.overview.overview && res.overview.overview.model) || res.overview && res.overview.model || { id: state.modelId, name: state.modelId } };
            if (res.base_manifest) state.baseManifest = res.base_manifest;
          } else {
            const res = await fetchJSONRetry('/api/drafts/' + encodeURIComponent(state.draftId) + '/graph', undefined, 5);
            state.overview = res;
          }
        } else {
          const res = await fetchJSONRetry('/api/models/' + encodeURIComponent(state.modelId) + '/graph', undefined, 5);
          state.overview = res;
        }
        const ov = state.overview.overview || state.overview;
        state.overviewModel = ov.model || (state.overview && state.overview.model) || state.overviewModel;
        state.currentModule = null; state.moduleGraph = null; state.callbacksDraft = null;
        renderOverview();
        setSvgStatus('', '');
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        const net = isNetworkFetchError(err);
        const hint = net
          ? 'The server could not be reached after several retries (it may be restarting or temporarily offline).' + (msg ? ' (' + msg + ')' : '')
          : msg;
        setSvgStatus('Could not ' + (state.mode === 'edit' && !state.draftId ? 'start an editing draft' : 'load model graph') + ': ' + hint, 'error');
        const btn = document.createElement('button');
        btn.type = 'button'; btn.id = 'sbgnRetryLoad'; btn.className = 'small'; btn.textContent = 'Retry';
        btn.style.marginLeft = '8px';
        statusEl.appendChild(btn);
        wireRetryButton();
        stage.innerHTML = '<p class="error-text">Model graph unavailable.' + (net ? ' The server did not respond — press Retry above.' : '') + '</p>';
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
        host.innerHTML = '<p class="muted" style="font-size:12.5px">Model: <strong>' + esc((res.model_name || res.model_id || 'TF7 combined')) + '</strong>' + (res.fallback_default ? ' (original model unavailable; showing default)' : '') + '. Click a module to open its reaction map; click any species node for its concentration mean ± SD time course, or any arrow for its rate-law flux.</p><div id="runGraphHost"></div>';
        const inner = host.querySelector('#runGraphHost');
        return createDiagram(inner, Object.assign({}, opts || {}, { mode: 'view', modelId: res.model_id || 'tf7-combined', slug: slug, overviewData: res }));
      } catch (err) {
        host.innerHTML = '<p class="muted">Model diagram unavailable: ' + esc(err && err.message ? err.message : err) + '</p>';
        return null;
      }
    })();
  };
})();
