'use strict';

/* ---------- utilities ---------- */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const enc = encodeURIComponent;
const PALETTE = ['#24507a', '#1b7a6e', '#b7791f', '#8e44ad', '#c0392b', '#2e86ab', '#e67e22', '#16a085', '#7d3c98', '#922b21', '#2980b9', '#27ae60'];
const TYPE_COLORS = {
  tumour: '#c0392b', tumor: '#c0392b', tfh: '#24507a', fdc: '#1b7a6e',
  'cd40 feeder': '#0e7490', 'cd40-feeder': '#0e7490', 'cd40l feeder': '#0e7490', feeder: '#0e7490',
  macrophage: '#b7791f', fibroblast: '#8e44ad', endothelial: '#2e86ab',
  'b cell': '#24507a', 't cell': '#16a085', stromal: '#7f8c8d'
};
const DEFAULT_STROMAL_TYPES = ['Tfh', 'FDC', 'Macrophage', 'Fibroblast', 'Endothelial'];

let timers = [];
let playerRenderGeneration = 0;
function trackTimer(id) { timers.push(id); return id; }
function clearTimers() { timers.forEach(id => { clearInterval(id); clearTimeout(id); }); timers = []; }

function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function num(v, fallback) { const n = parseFloat(v); return Number.isFinite(n) ? n : (fallback === undefined ? NaN : fallback); }
function fmt(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  if (digits !== undefined) return n.toFixed(digits);
  return String(parseFloat(n.toPrecision(6)));
}
function fmtTick(v) {
  if (!Number.isFinite(v)) return '';
  return String(parseFloat(v.toPrecision(3)));
}
function boolText(v) { if (typeof v === 'boolean') return v ? 'yes' : 'no'; return v === null || v === undefined || v === '' ? '—' : String(v); }
function cleanPoints(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(p => [num(p && p[0]), num(p && p[1])]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .sort((a, b) => a[0] - b[0]);
}
function deepCopyPoints(pts) { return cleanPoints(pts).map(p => [p[0], p[1]]); }

async function fetchJSON(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) {
    let txt = '';
    try { txt = await res.text(); } catch (e) { /* ignore */ }
    throw new Error(url + ' — HTTP ' + res.status + (txt ? ': ' + txt.slice(0, 300) : ''));
  }
  return res.json();
}
async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) {
    let txt = '';
    try { txt = await res.text(); } catch (e) { /* ignore */ }
    throw new Error(url + ' — HTTP ' + res.status + (txt ? ': ' + txt.slice(0, 300) : ''));
  }
  return res.text();
}
async function readFileText(file) {
  if (!file) return '';
  if (typeof file.text === 'function') return await file.text();
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result || '')); r.onerror = () => reject(r.error || new Error('Could not read file')); r.readAsText(file); });
}
let cacheModelsData = null;
function normalizeModelsData(data) {
  const predefined = data && Array.isArray(data.predefined) ? data.predefined : [];
  let custom = [];
  if (data && Array.isArray(data.custom)) custom = data.custom;
  else if (data && Array.isArray(data.custom_models)) custom = data.custom_models;
  else if (data && Array.isArray(data.models)) custom = data.models.filter(m => m && !m.predefined);
  return { predefined: predefined.filter(Boolean), custom: custom.filter(Boolean) };
}
function modelModuleNames(model) {
  if (!model || !Array.isArray(model.modules)) return [];
  return model.modules.map(m => {
    if (typeof m === 'string') return m;
    if (m && typeof m === 'object') return m.name || m.id || '';
    return m ? String(m) : '';
  }).filter(Boolean);
}
function modelLinkingName(model) {
  if (!model) return '';
  const l = model.linking;
  if (typeof l === 'string') return l;
  if (l && typeof l === 'object') return l.name || l.id || '';
  return model.linking_name || model.linkingName || '';
}
function modelInfoText(model) {
  if (!model) return '';
  const mods = modelModuleNames(model);
  const linking = modelLinkingName(model);
  let txt = 'Modules: ' + (mods.length ? mods.join(', ') : '—') + ' · Linking: ' + (linking || '—');
  const cbs = model.callbacks;
  if (cbs && typeof cbs === 'object') {
    const roles = [];
    if (cbs.switch) roles.push('Rb switch');
    if (cbs.division) roles.push('division');
    if (cbs.death) roles.push('death');
    (Array.isArray(cbs.extra_deaths) ? cbs.extra_deaths : []).forEach(d => roles.push('death ' + (d && d.name ? d.name : '')));
    if (roles.length) txt += ' · Callbacks: ' + roles.join(', ');
  }
  return txt;
}
function callbackRoleList(callbacks) {
  if (!callbacks) return [];
  let roles = [];
  if (Array.isArray(callbacks)) {
    callbacks.forEach(c => {
      if (typeof c === 'string') roles.push(c);
      else if (c && typeof c === 'object') roles.push(c.role || c.name || c.id || '');
    });
  } else if (typeof callbacks === 'string') {
    roles = callbacks.split(',').map(s => s.trim()).filter(Boolean);
  } else if (typeof callbacks === 'object') {
    Object.keys(callbacks).forEach(k => {
      const v = callbacks[k];
      if (v !== false && v !== null && v !== undefined) roles.push(k);
    });
  }
  roles = roles.filter(Boolean);
  return roles.filter((r, i) => roles.indexOf(r) === i);
}
function modelOptionId(model) {
  if (!model) return '';
  if (model.id !== undefined && model.id !== null && model.id !== '') return String(model.id);
  return model.name ? String(model.name) : '';
}
function allModelsList(data) {
  const d = data || cacheModelsData || { predefined: [], custom: [] };
  return (d.predefined || []).concat(d.custom || []);
}
function findModelById(data, id) {
  if (id === undefined || id === null || id === '') return null;
  return allModelsList(data).find(m => modelOptionId(m) === String(id)) || null;
}
function setStatus(el, text, kind) {
  if (!el) return;
  el.className = 'status-box' + (kind ? ' ' + kind : '');
  el.textContent = text || '';
  el.style.display = text ? '' : 'none';
}
async function copyTextToClipboard(text) {
  const value = String(text === undefined || text === null ? '' : text);
  if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (e) { /* fall through to legacy copy */ }
  }
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.setAttribute('aria-hidden', 'true');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.left = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  let ok = false;
  try {
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    ok = document.execCommand && document.execCommand('copy');
  } catch (e) { ok = false; }
  document.body.removeChild(ta);
  return !!ok;
}
function colorForType(name, idx) {
  if (name) {
    const key = String(name).toLowerCase();
    if (TYPE_COLORS[key]) return TYPE_COLORS[key];
    for (const k of Object.keys(TYPE_COLORS)) if (key.indexOf(k) !== -1) return TYPE_COLORS[k];
    let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }
  return PALETTE[(idx || 0) % PALETTE.length];
}
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function rgbStr(rgb) { return 'rgb(' + rgb.map(v => Math.round(clamp(v, 0, 255))).join(',') + ')'; }
function lerpRgb(a, b, t) { return rgbStr([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]); }
/* Selectable generation colour palettes / gradients (shared by lineage trees, snapshot
   generation colouring and generation overlay curves). */
const GEN_PALETTES = {
  'blue-red': { label: 'Blue → Red (default)', hex: ['#313695', '#74add1', '#e0f3f8', '#fee090', '#f46d43', '#a50026'] },
  'viridis': { label: 'Viridis', hex: ['#440154', '#482878', '#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'] },
  'plasma': { label: 'Plasma', hex: ['#0d0887', '#46039f', '#7201a8', '#9c179e', '#bd3786', '#d8576b', '#ed7953', '#fb9f3a', '#fdca26', '#f0f921'] },
  'inferno': { label: 'Inferno', hex: ['#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4'] },
  'magma': { label: 'Magma / Sunset', hex: ['#000004', '#1c1044', '#4f127b', '#812581', '#b5367a', '#e55964', '#fb8761', '#fec287', '#fcfdbf'] },
  'turbo': { label: 'Turbo (rainbow)', hex: ['#30123b', '#4662d7', '#36aafc', '#1ae4b6', '#72fe5e', '#c7ef34', '#f8ba27', '#fa7a21', '#d93806', '#7a0403'] },
  'ocean': { label: 'Ocean → Sand', hex: ['#08306b', '#08519c', '#2171b5', '#4292c6', '#6baed6', '#9ecae1', '#c6dbef', '#f0e6b2', '#f4a582'] },
  'forest': { label: 'Forest → Amber', hex: ['#0b3d2e', '#15664a', '#2f8f5b', '#6fb36b', '#b7d27a', '#e6d27a', '#f0a04b', '#d95f02'] },
  'cool-warm': { label: 'Cool → Warm', hex: ['#3b4cc0', '#6788ee', '#9abbff', '#c9d7f0', '#edd1c2', '#f7a889', '#e26952', '#b40426'] },
  'greyscale': { label: 'Greyscale', hex: ['#111827', '#374151', '#6b7280', '#9ca3af', '#d1d5db', '#f9fafb'] }
};
let activeGenPalette = 'blue-red';
try {
  const storedPal = localStorage.getItem('bcellapp.genPalette');
  if (storedPal && GEN_PALETTES[storedPal]) activeGenPalette = storedPal;
} catch (e) { /* ignore */ }
function genPaletteStops(key) {
  const pal = GEN_PALETTES[key] || GEN_PALETTES[activeGenPalette] || GEN_PALETTES['blue-red'];
  if (!pal._stops) {
    const n = pal.hex.length;
    pal._stops = pal.hex.map((hx, i) => [n <= 1 ? 0 : i / (n - 1), hexToRgb(hx)]);
  }
  return pal._stops;
}
function generationColor(t, paletteKey) {
  t = clamp(t || 0, 0, 1);
  const stops = genPaletteStops(paletteKey || activeGenPalette);
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const p = (t - stops[i - 1][0]) / Math.max(1e-12, stops[i][0] - stops[i - 1][0]);
      return lerpRgb(stops[i - 1][1], stops[i][1], p);
    }
  }
  return rgbStr(stops[stops.length - 1][1]);
}
function generationGradientCss(dir, paletteKey) {
  const stops = genPaletteStops(paletteKey || activeGenPalette);
  return 'linear-gradient(' + (dir || '90deg') + ', ' + stops.map(st => rgbStr(st[1]) + ' ' + (st[0] * 100).toFixed(1) + '%').join(', ') + ')';
}
function populateGenPaletteSelect(sel) {
  if (!sel) return;
  if (!sel._genPalettePopulated) {
    sel.innerHTML = Object.keys(GEN_PALETTES).map(k => '<option value="' + esc(k) + '">' + esc(GEN_PALETTES[k].label) + '</option>').join('');
    sel._genPalettePopulated = true;
  }
  sel.value = activeGenPalette;
}
function refreshGenerationGradients() {
  $$('.gradient-legend .gradient-bar').forEach(el => {
    el.style.background = generationGradientCss('90deg');
  });
}
function setGenerationPalette(key) {
  if (!GEN_PALETTES[key]) return;
  activeGenPalette = key;
  try { localStorage.setItem('bcellapp.genPalette', key); } catch (e) { /* ignore */ }
  $$('.gen-palette-select').forEach(sel => { sel.value = key; });
  refreshGenerationGradients();
  $$('canvas.lineage-chart').forEach(c => { try { if (typeof c._lineageRedraw === 'function') c._lineageRedraw(); } catch (e) { /* ignore */ } });
  if (typeof window.__onGenPaletteChange === 'function') { try { window.__onGenPaletteChange(); } catch (e) { /* ignore */ } }
}
function divergingColor(z) {
  const t = clamp((z || 0) / 2, -1, 1);
  if (t < 0) return lerpRgb([255, 255, 255], [33, 102, 172], -t);
  return lerpRgb([255, 255, 255], [178, 24, 43], t);
}
function zPlaneAlpha(z, plane) {
  const zz = Number.isFinite(Number(z)) ? Number(z) : 0;
  const pp = Number.isFinite(Number(plane)) ? Number(plane) : 0;
  return clamp(1 - 0.85 * Math.abs(zz - pp) / 300, 0.12, 1);
}
/* ---------- cytokine field helpers ---------- */
const FIELD_STOPS = [
  [0, [70, 130, 180], 0],
  [0.2, [70, 130, 180], 0.45],
  [0.45, [0, 255, 255], 0.7],
  [0.7, [255, 255, 0], 0.9],
  [1, [255, 255, 235], 1]
];
const fieldColorCache = new Map();
function fieldColorCSS(v, maxAlpha) {
  const vv = clamp(num(v, 0), 0, 1);
  const alphaMax = Number.isFinite(Number(maxAlpha)) ? Number(maxAlpha) : 0.75;
  const key = alphaMax.toFixed(2) + '|' + Math.round(vv * 200);
  const cached = fieldColorCache.get(key);
  if (cached) return cached;
  let rgb = FIELD_STOPS[0][1], a = 0;
  for (let i = 1; i < FIELD_STOPS.length; i++) {
    if (vv <= FIELD_STOPS[i][0]) {
      const p0 = FIELD_STOPS[i - 1], p1 = FIELD_STOPS[i];
      const t = (vv - p0[0]) / Math.max(1e-12, p1[0] - p0[0]);
      rgb = [p0[1][0] + (p1[1][0] - p0[1][0]) * t, p0[1][1] + (p1[1][1] - p0[1][1]) * t, p0[1][2] + (p1[1][2] - p0[1][2]) * t];
      a = p0[2] + (p1[2] - p0[2]) * t;
      break;
    }
    rgb = FIELD_STOPS[i][1]; a = FIELD_STOPS[i][2];
  }
  const css = 'rgba(' + Math.round(rgb[0]) + ',' + Math.round(rgb[1]) + ',' + Math.round(rgb[2]) + ',' + (alphaMax * a).toFixed(3) + ')';
  if (fieldColorCache.size > 512) fieldColorCache.clear();
  fieldColorCache.set(key, css);
  return css;
}
function fieldGridFor(data, selection) {
  if (!data) return null;
  if (selection && selection !== '__dose' && data.fields && Array.isArray(data.fields[selection])) return data.fields[selection];
  return Array.isArray(data.dose) ? data.dose : null;
}
function fieldGridMax(grid) {
  let m = 0;
  if (!Array.isArray(grid)) return m;
  grid.forEach(row => {
    if (!Array.isArray(row)) return;
    for (let i = 0; i < row.length; i++) { const v = num(row[i], 0); if (Number.isFinite(v) && v > m) m = v; }
  });
  return m;
}
function fieldDisplayName(selection) { return (!selection || selection === '__dose') ? 'Combined NIK dose' : String(selection); }
function rebuildFieldOptions(selectEl, data, currentValue) {
  if (!selectEl || !data || !data.fields) return currentValue || '__dose';
  const names = Object.keys(data.fields);
  const effective = (currentValue && currentValue !== '__dose' && names.indexOf(currentValue) !== -1) ? currentValue : '__dose';
  selectEl.innerHTML = '<option value="__dose">Combined NIK dose</option>' + names.map(n => '<option value="' + esc(n) + '">' + esc(n) + '</option>').join('');
  selectEl.value = effective;
  return effective;
}
function drawFieldHeatmap2D(ctx, data, selection, X, Y, maxAlpha) {
  if (!ctx || !data || !Array.isArray(data.xs) || !Array.isArray(data.ys)) return;
  const grid = fieldGridFor(data, selection);
  if (!grid || !grid.length) return;
  const xs = data.xs, ys = data.ys, nx = xs.length, ny = ys.length;
  if (nx < 2 || ny < 2) return;
  const dx = num(xs[1]) - num(xs[0]), dy = num(ys[1]) - num(ys[0]);
  if (!(Math.abs(dx) > 0) || !(Math.abs(dy) > 0)) return;
  ctx.save();
  for (let iy = 0; iy < ny; iy++) {
    const row = grid[iy];
    if (!Array.isArray(row)) continue;
    const yv = num(ys[iy]);
    const ya = Y(yv + dy / 2), yb = Y(yv - dy / 2);
    const y0 = Math.min(ya, yb), hgt = Math.abs(yb - ya);
    for (let ix = 0; ix < nx; ix++) {
      const v = num(row[ix], 0);
      if (!(v > 0.001) || !Number.isFinite(v)) continue;
      const xv = num(xs[ix]);
      const xa = X(xv - dx / 2), xb = X(xv + dx / 2);
      ctx.fillStyle = fieldColorCSS(v, maxAlpha);
      ctx.fillRect(Math.min(xa, xb), y0, Math.abs(xb - xa) + 1, hgt + 1);
    }
  }
  ctx.restore();
}
function drawFieldSlicePlane3D(ctx, data, selection, zPlane, azDeg, elDeg, cx, cy, scale, maxAlpha) {
  if (!ctx || !data || !Array.isArray(data.xs) || !Array.isArray(data.ys)) return;
  const grid = fieldGridFor(data, selection);
  if (!grid || !grid.length) return;
  const xs = data.xs, ys = data.ys, nx = xs.length, ny = ys.length;
  if (nx < 2 || ny < 2) return;
  function downsampleIdx(n) {
    const a = [];
    for (let i = 0; i < n; i += 2) a.push(i);
    if (a.length && a[a.length - 1] !== n - 1) a.push(n - 1);
    return a;
  }
  const xIdx = downsampleIdx(nx), yIdx = downsampleIdx(ny);
  const zz = num(zPlane, 0);
  const quads = [];
  for (let j = 0; j + 1 < yIdx.length; j++) {
    const iy0 = yIdx[j], iy1 = yIdx[j + 1];
    const r0 = grid[iy0], r1 = grid[iy1];
    if (!Array.isArray(r0) || !Array.isArray(r1)) continue;
    for (let i = 0; i + 1 < xIdx.length; i++) {
      const ix0 = xIdx[i], ix1 = xIdx[i + 1];
      const vals = [num(r0[ix0], 0), num(r0[ix1], 0), num(r1[ix0], 0), num(r1[ix1], 0)].filter(Number.isFinite);
      if (!vals.length) continue;
      const avg = vals.reduce((s, v) => s + v, 0) / vals.length;
      if (!(avg > 0.001)) continue;
      const corners = [[xs[ix0], ys[iy0]], [xs[ix1], ys[iy0]], [xs[ix1], ys[iy1]], [xs[ix0], ys[iy1]]];
      const pts = corners.map(c => project3DPoint(num(c[0], 0), num(c[1], 0), zz, azDeg, elDeg, cx, cy, scale));
      const depth = pts.reduce((s, p) => s + (Number.isFinite(p[2]) ? p[2] : 0), 0) / Math.max(1, pts.length);
      quads.push({ pts, depth, v: avg });
    }
  }
  quads.sort((a, b) => a.depth - b.depth);
  ctx.save();
  quads.forEach(q => {
    ctx.beginPath();
    q.pts.forEach((p, k) => { if (k === 0) ctx.moveTo(p[0], p[1]); else ctx.lineTo(p[0], p[1]); });
    ctx.closePath();
    ctx.fillStyle = fieldColorCSS(q.v, maxAlpha);
    ctx.fill();
  });
  ctx.restore();
}
let cachedSignals = null, cachedSignalsPromise = null;
async function loadSignalsOnce() {
  if (cachedSignals) return cachedSignals;
  if (!cachedSignalsPromise) {
    cachedSignalsPromise = fetchJSON('/api/signals').then(d => {
      cachedSignals = Array.isArray(d) ? d : [];
      return cachedSignals;
    }).catch(e => { cachedSignalsPromise = null; throw e; });
  }
  return cachedSignalsPromise;
}
function project3DPoint(x, y, z, azDeg, elDeg, cx, cy, scale) {
  const az = (azDeg || 0) * Math.PI / 180, el = (elDeg || 0) * Math.PI / 180;
  const cosAz = Math.cos(az), sinAz = Math.sin(az), cosEl = Math.cos(el), sinEl = Math.sin(el);
  const x1 = x * cosAz - y * sinAz;
  const y1 = x * sinAz + y * cosAz;
  const z1 = z;
  const x2 = x1;
  const y2 = y1 * cosEl - z1 * sinEl;
  const z2 = y1 * sinEl + z1 * cosEl;
  /* third value is depth toward the viewer (nearer = larger), for painter sorting / size scaling */
  return [cx + x2 * scale, cy - z2 * scale, -y2];
}
function drawWellCircle2D(ctx, cx, cy, rx, ry, opts) {
  if (!ctx || !(Math.abs(rx) > 0) || !(Math.abs(ry) > 0)) return;
  opts = opts || {};
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx, cy, Math.abs(rx), Math.abs(ry), 0, 0, 6.2832);
  if (opts.fill !== false) { ctx.fillStyle = 'rgba(36,80,122,0.07)'; ctx.fill(); }
  if (opts.stroke !== false) {
    ctx.strokeStyle = 'rgba(23,32,42,0.75)'; ctx.lineWidth = 1.4; ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(23,32,42,0.35)'; ctx.lineWidth = 1;
    const s = 10;
    ctx.beginPath(); ctx.moveTo(cx - s, cy); ctx.lineTo(cx + s, cy); ctx.moveTo(cx, cy - s); ctx.lineTo(cx, cy + s); ctx.stroke();
  }
  ctx.restore();
}
function drawWellSphereWireframe(ctx, R, azDeg, elDeg, cx, cy, scale) {
  if (!ctx || !(R > 0)) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(95,110,125,0.45)'; ctx.lineWidth = 1;
  function strokePath(fn, n, start, end) {
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const t = start + (end - start) * (i / n);
      const p = fn(t);
      const pr = project3DPoint(p[0], p[1], p[2], azDeg, elDeg, cx, cy, scale);
      if (i === 0) ctx.moveTo(pr[0], pr[1]); else ctx.lineTo(pr[0], pr[1]);
    }
    ctx.stroke();
  }
  const N = 72, TAU = Math.PI * 2;
  /* equator (z=0) */
  strokePath(t => { const a = t * TAU; return [R * Math.cos(a), R * Math.sin(a), 0]; }, N, 0, 1);
  /* two latitudes at z = +/- R/2 */
  [-0.5, 0.5].forEach(f => {
    const zz = R * f, rr = R * Math.sqrt(Math.max(0, 1 - f * f));
    strokePath(t => { const a = t * TAU; return [rr * Math.cos(a), rr * Math.sin(a), zz]; }, N, 0, 1);
  });
  /* 3 longitude great circles, each drawn as two halves */
  [0, 60, 120].forEach(deg => {
    const a = deg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
    for (let half = 0; half < 2; half++) {
      strokePath(t => [R * ca * Math.cos(t), R * sa * Math.cos(t), R * Math.sin(t)], 36, half * Math.PI, (half + 1) * Math.PI);
    }
  });
  /* faint projected axes through the centre */
  ctx.strokeStyle = 'rgba(95,110,125,0.30)';
  [[-R, 0, 0, R, 0, 0], [0, -R, 0, 0, R, 0], [0, 0, -R, 0, 0, R]].forEach(ax => {
    const p1 = project3DPoint(ax[0], ax[1], ax[2], azDeg, elDeg, cx, cy, scale);
    const p2 = project3DPoint(ax[3], ax[4], ax[5], azDeg, elDeg, cx, cy, scale);
    ctx.beginPath(); ctx.moveTo(p1[0], p1[1]); ctx.lineTo(p2[0], p2[1]); ctx.stroke();
  });
  ctx.restore();
}
function attachDragRotate(canvas, rot, isEnabled, onRotate) {
  if (!canvas) return;
  let dragging = false, lastX = 0, lastY = 0;
  canvas.addEventListener('pointerdown', e => {
    if (isEnabled && !isEnabled()) return;
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    if (canvas.setPointerCapture) { try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } }
  });
  canvas.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    rot.az += dx * 0.5;
    rot.el = clamp(rot.el + dy * 0.5, -85, 85);
    if (onRotate) onRotate();
  });
  const end = () => { dragging = false; };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}

/* ---------- canvas chart helper ---------- */
function niceTicks(min, max, count) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) { min -= 1; max += 1; }
  if (min > max) { const t = min; min = max; max = t; }
  const span = max - min;
  const step0 = span / Math.max(1, count || 5);
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const norm = step0 / mag;
  let step;
  if (norm < 1.5) step = 1 * mag; else if (norm < 3.5) step = 2 * mag; else if (norm < 7.5) step = 5 * mag; else step = 10 * mag;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-12; v += step) ticks.push(parseFloat(v.toPrecision(12)));
  return ticks;
}

/* ---------- mean ± SD variable pairing helpers ---------- */
/* Never offer SD-only variables: SD is shown as a mean ± SD shaded error band.
   Replicate SD columns (rep_sd_*) and cell SD columns (sd_*) are paired with their
   mean/primary variable instead of being plotted as standalone lines. */
function seriesVarPairs(vars) {
  return (vars || []).map(v => String(v)).filter(v => !/^rep_sd_/.test(v) && !/^sd_/.test(v));
}
function sdColumnFor(varName, columns) {
  const m = /^mean_(.+)$/.exec(String(varName || ''));
  if (!m) return null;
  const cand = 'sd_' + m[1];
  return Array.isArray(columns) && columns.indexOf(cand) !== -1 ? cand : null;
}
function repSdColumnFor(varName, columns) {
  const cand = 'rep_sd_' + String(varName || '');
  return Array.isArray(columns) && columns.indexOf(cand) !== -1 ? cand : null;
}
function seriesDisplayBase(varName) {
  let s = String(varName === null || varName === undefined ? '' : varName);
  s = s.replace(/^rep_sd_mean_/, '').replace(/^rep_sd_/, '').replace(/^mean_/, '').replace(/^sd_/, '');
  return s;
}
function defaultSeriesVariable(vars) {
  const list = Array.isArray(vars) ? vars.map(String) : [];
  const has = v => list.indexOf(v) !== -1;
  if (has('n_tumour')) return 'n_tumour';
  for (const cand of ['mean_RelAnp50n', 'RelAnp50n', 'mean_RelAnp50', 'RelAnp50']) {
    if (has(cand)) return cand;
  }
  return list.length ? list[0] : '';
}
function compareSeriesVarAllowed(meta, raw) {
  const m = meta || {};
  const hasCC = (m.has_cellcycle === undefined || m.has_cellcycle === null) ? true : !!m.has_cellcycle;
  const hasApop = (m.has_apoptosis === undefined || m.has_apoptosis === null) ? true : !!m.has_apoptosis;
  const s = String(raw === null || raw === undefined ? '' : raw);
  const base = seriesDisplayBase(s);
  if (!hasCC && (s === 'n_genmax' || base === 'n_genmax' || s === 'births' || base === 'births')) return false;
  if (!hasApop && (s === 'deaths_mito' || base === 'deaths_mito' || s === 'deaths_other' || base === 'deaths_other')) return false;
  if (!hasCC && !hasApop && (s === 'n_tumour' || base === 'n_tumour')) return false;
  return true;
}
function seriesFriendlyLabel(varName, hasSd) {
  const s = String(varName === null || varName === undefined ? '' : varName);
  const m = /^mean_(.+)$/.exec(s);
  if (m) return m[1] + (hasSd ? ' (mean ± SD)' : ' (mean)');
  const base = seriesDisplayBase(s);
  return hasSd ? (base + ' (mean ± SD)') : base;
}
function resolveSeriesVarName(text, vars, columns) {
  const list = (Array.isArray(vars) && vars.length ? vars : (columns || []).filter(c => c !== 'time_h' && c !== 'time'))
    .map(v => String(v));
  const raw = String(text === null || text === undefined ? '' : text).trim();
  if (!raw || !list.length) return null;
  if (list.indexOf(raw) !== -1) return raw;
  const low = raw.toLowerCase();
  let hit = list.find(v => v.toLowerCase() === low);
  if (hit) return hit;
  const strip = v => String(v || '').toLowerCase().replace(/\s+/g, '');
  const fq = strip(raw);
  hit = list.find(v => strip(seriesFriendlyLabel(v, true)) === fq ||
                      strip(seriesFriendlyLabel(v, false)) === fq ||
                      strip(seriesDisplayBase(v)) === fq);
  if (hit) return hit;
  const matches = list.filter(v => {
    const base = strip(seriesDisplayBase(v));
    const friendly = strip(seriesFriendlyLabel(v, true));
    return base.indexOf(fq) !== -1 || friendly.indexOf(fq) !== -1 || v.toLowerCase().indexOf(low) !== -1;
  });
  return matches.length === 1 ? matches[0] : null;
}
function chosenErrorColumn(varName, columns, mode, replicates) {
  const cell = sdColumnFor(varName, columns);
  const rep = repSdColumnFor(varName, columns);
  const n = Number(replicates) || 1;
  if (cell && rep && n > 1) return mode === 'cell' ? cell : rep;
  if (rep && n > 1) return rep;
  if (cell) return cell;
  if (rep) return rep;
  return null;
}
function bandFillColor(col) {
  const rgb = (typeof hexToRgbColor === 'function' && hexToRgbColor(col)) || [31, 119, 180];
  return 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',0.20)';
}
/* sd_points aligns 1:1 with points (entries [t, sd] or null); factor scales SD to match normalized points. */
function bandFromSdPoints(points, sdPoints, factor) {
  if (!Array.isArray(points) || !Array.isArray(sdPoints) || sdPoints.length !== points.length) return null;
  const fac = factor || 1;
  let any = false;
  const band = points.map((p, i) => {
    const sp = sdPoints[i];
    const sdv = sp === null || sp === undefined ? NaN : Number(Array.isArray(sp) ? sp[1] : sp);
    if (!Number.isFinite(sdv) || sdv < 0) return null;
    any = true;
    return [p[1] - sdv * fac, p[1] + sdv * fac];
  });
  return any ? band : null;
}

function normalizeChartVlines(raw) {
  const arr = Array.isArray(raw) ? raw : (raw === null || raw === undefined ? [] : [raw]);
  return arr.map(v => {
    if (typeof v === 'number') return { x: v };
    if (!v || typeof v !== 'object') return null;
    const x = Number(v.x !== undefined ? v.x : v.value);
    if (!Number.isFinite(x)) return null;
    return { x, label: v.label ? String(v.label) : '', color: v.color ? String(v.color) : '#b45309', dash: v.dash };
  }).filter(Boolean);
}
function foldChangePoints(points, band) {
  const src = Array.isArray(points) ? points : [];
  let base = null;
  for (let i = 0; i < src.length; i++) {
    const t = Number(src[i] && src[i][0]), y = Number(src[i] && src[i][1]);
    if (!Number.isFinite(t) || !Number.isFinite(y)) continue;
    if (Math.abs(t) < 1e-9) { base = y; break; }
    if (base === null && t > 0) base = y;
  }
  if (base === null || !Number.isFinite(base) || Math.abs(base) < 1e-300) {
    return { points: [], band: Array.isArray(band) ? band.map(() => null) : null, baseline: base, ok: false };
  }
  const pts = [];
  for (let i = 0; i < src.length; i++) {
    const t = Number(src[i] && src[i][0]), y = Number(src[i] && src[i][1]);
    if (Number.isFinite(t) && Number.isFinite(y)) pts.push([t, y / base]);
  }
  let outBand = band;
  if (Array.isArray(band)) {
    outBand = band.map(b => {
      if (!Array.isArray(b)) return null;
      const lo = Number(b[0]), hi = Number(b[1]);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
      const a = lo / base, c = hi / base;
      return [Math.min(a, c), Math.max(a, c)];
    });
  }
  return { points: pts, band: outBand, baseline: base, ok: true };
}
function prependSteadyState(points, band) {
  const src = Array.isArray(points) ? points : [];
  if (!src.length) return { points: src, band: Array.isArray(band) ? band : band };
  const firstT = Number(src[0] && src[0][0]);
  if (!Number.isFinite(firstT) || firstT <= -1 + 1e-9) return { points: src, band };
  let baseVal = Number(src[0][1]);
  let baseBand = Array.isArray(band) ? band[0] : null;
  for (let i = 0; i < src.length; i++) {
    const t = Number(src[i] && src[i][0]);
    if (!Number.isFinite(t)) continue;
    if (Math.abs(t) < 1e-9) {
      baseVal = Number(src[i][1]);
      baseBand = Array.isArray(band) ? band[i] : null;
      break;
    }
    if (t > 0) break;
  }
  const outPts = [[-1, baseVal]].concat(src.map(p => [Number(p[0]), Number(p[1])]));
  let outBand = band;
  if (Array.isArray(band)) {
    outBand = [Array.isArray(baseBand) ? [Number(baseBand[0]), Number(baseBand[1])] : null]
      .concat(band.map(b => Array.isArray(b) ? [Number(b[0]), Number(b[1])] : null));
  }
  return { points: outPts, band: outBand };
}
function applyValuePresentation(points, band, foldMode) {
  let pts = Array.isArray(points) ? points : [];
  let bnd = Array.isArray(band) ? band : null;
  let baseline = null, ok = true;
  if (foldMode) {
    const f = foldChangePoints(pts, bnd);
    pts = f.points; bnd = f.band; baseline = f.baseline; ok = f.ok;
  }
  const lead = prependSteadyState(pts, bnd);
  return { points: lead.points, band: lead.band, baseline, ok };
}
/* series: [{label,color,points:[[x,y]],band:[[lo,hi]|null],visible}] ; opts: {xLabel,yLabel,logY,hoverX,small,vlines} */
/* ---------- clickable y-axis limits ---------- */
let _yAxisPopoverCleanup = null;
function closeYAxisPopover() {
  if (typeof _yAxisPopoverCleanup === 'function') {
    try { _yAxisPopoverCleanup(); } catch (e) { /* ignore */ }
    _yAxisPopoverCleanup = null;
  }
  const old = document.querySelector('.y-axis-popover');
  if (old && old.parentNode) old.parentNode.removeChild(old);
}
function chartYAxisLimit(canvas, yLabel, logY) {
  const lim = canvas && canvas._yAxisLimit;
  if (!lim) return null;
  if (String(lim.yLabel || '') !== String(yLabel || '')) return null;
  if (!!lim.logY !== !!logY) return null;
  return lim;
}
function axisPopoverNumber(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return String(parseFloat(n.toPrecision(6)));
}
function yAxisHitTest(canvas, e) {
  const geom = canvas && (canvas._geom || canvas._steadyGeom);
  if (!geom) return false;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const x = (e.clientX - rect.left) * (geom.cssW / rect.width);
  const y = (e.clientY - rect.top) * (geom.cssH / rect.height);
  return x >= -2 && x <= geom.padL + 8 && y >= geom.padT - 6 && y <= geom.padT + geom.plotH + 12;
}
function openYAxisLimitEditor(canvas, event) {
  closeYAxisPopover();
  const geom = canvas && (canvas._geom || canvas._steadyGeom);
  if (!geom) return;
  const meta = canvas._axisMeta || { yLabel: '', logY: false };
  const logY = !!meta.logY;
  const lim = chartYAxisLimit(canvas, meta.yLabel, logY);
  const fromCoord = v => logY ? Math.pow(10, Number(v)) : Number(v);
  const curMin = lim && lim.min !== null && lim.min !== undefined ? Number(lim.min) : fromCoord(geom.yMin);
  const curMax = lim && lim.max !== null && lim.max !== undefined ? Number(lim.max) : fromCoord(geom.yMax);
  const pop = document.createElement('div');
  pop.className = 'y-axis-popover';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Y-axis limits');
  pop.innerHTML = '<div class="y-axis-popover-title">Y-axis limits' +
    (meta.yLabel ? ' <span class="muted">· ' + esc(meta.yLabel) + '</span>' : '') + '</div>' +
    '<label class="y-axis-field"><span>Min</span><input type="number" step="any" data-axis-min value="' + esc(axisPopoverNumber(curMin)) + '" aria-label="Y-axis minimum"></label>' +
    '<label class="y-axis-field"><span>Max</span><input type="number" step="any" data-axis-max value="' + esc(axisPopoverNumber(curMax)) + '" aria-label="Y-axis maximum"></label>' +
    '<div class="y-axis-popover-actions"><button type="button" class="small primary" data-axis-apply>Apply</button><button type="button" class="small" data-axis-auto>Auto</button><button type="button" class="small" data-axis-close>Close</button></div>' +
    '<div class="y-axis-popover-note" data-axis-error>Leave blank for auto; ticks adjust automatically.' + (logY ? ' Log-scale limits use data units.' : '') + '</div>';
  document.body.appendChild(pop);
  const rect = canvas.getBoundingClientRect();
  const cx = event && Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : rect.left;
  const cy = event && Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : rect.top + geom.padT;
  const left = Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, cx + 8));
  const top = Math.max(8, Math.min(window.innerHeight - pop.offsetHeight - 8, cy - 8));
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  const minInput = pop.querySelector('[data-axis-min]');
  const maxInput = pop.querySelector('[data-axis-max]');
  const errEl = pop.querySelector('[data-axis-error]');
  const baseNote = errEl.textContent;
  function applyLimits() {
    const minRaw = String(minInput.value || '').trim();
    const maxRaw = String(maxInput.value || '').trim();
    const minV = minRaw === '' ? null : Number(minRaw);
    const maxV = maxRaw === '' ? null : Number(maxRaw);
    if ((minV !== null && !Number.isFinite(minV)) || (maxV !== null && !Number.isFinite(maxV))) {
      errEl.textContent = 'Enter numeric limits or leave a field blank.';
      return;
    }
    if (logY && ((minV !== null && minV <= 0) || (maxV !== null && maxV <= 0))) {
      errEl.textContent = 'Log-scale limits must be greater than 0.';
      return;
    }
    if (minV !== null && maxV !== null && !(maxV > minV)) {
      errEl.textContent = 'Max must be greater than Min.';
      return;
    }
    if (minV === null && maxV === null) delete canvas._yAxisLimit;
    else canvas._yAxisLimit = { min: minV, max: maxV, yLabel: String(meta.yLabel || ''), logY };
    if (typeof canvas._redrawAxis === 'function') {
      try { canvas._redrawAxis(); } catch (e) { /* ignore */ }
    }
    closeYAxisPopover();
  }
  pop.querySelector('[data-axis-apply]').addEventListener('click', applyLimits);
  [minInput, maxInput].forEach(inp => inp.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); applyLimits(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeYAxisPopover(); }
  }));
  pop.querySelector('[data-axis-auto]').addEventListener('click', () => {
    delete canvas._yAxisLimit;
    if (typeof canvas._redrawAxis === 'function') {
      try { canvas._redrawAxis(); } catch (e) { /* ignore */ }
    }
    closeYAxisPopover();
  });
  pop.querySelector('[data-axis-close]').addEventListener('click', closeYAxisPopover);
  pop.addEventListener('click', e => e.stopPropagation());
  const onDocClick = e => { if (!pop.contains(e.target)) closeYAxisPopover(); };
  const onKey = e => { if (e.key === 'Escape') closeYAxisPopover(); };
  setTimeout(() => document.addEventListener('click', onDocClick, true), 0);
  document.addEventListener('keydown', onKey, true);
  _yAxisPopoverCleanup = () => {
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onKey, true);
    errEl.textContent = baseNote;
  };
  setTimeout(() => { try { minInput.focus(); minInput.select(); } catch (e) { /* ignore */ } }, 0);
}
function wireCanvasAxisEditor(canvas) {
  if (!canvas || canvas._axisEditorWired) return;
  canvas._axisEditorWired = true;
  canvas.addEventListener('click', e => {
    if (!yAxisHitTest(canvas, e)) return;
    e.preventDefault();
    e.stopPropagation();
    openYAxisLimitEditor(canvas, e);
  });
  canvas.addEventListener('mousemove', e => {
    canvas.style.cursor = yAxisHitTest(canvas, e) ? 'pointer' : '';
  });
  canvas.addEventListener('mouseleave', () => { canvas.style.cursor = ''; });
}

function drawChart(canvas, series, opts) {
  if (!canvas) return null;
  opts = opts || {};
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.round(canvas.clientWidth || canvas.width || 900);
  const cssH = Math.round(canvas.clientHeight || Math.round((canvas.width || 900) * 0.4) || 320);
  if (canvas.width !== cssW * dpr) canvas.width = cssW * dpr;
  if (canvas.height !== cssH * dpr) canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cssW, cssH);
  ctx.font = opts.small ? '10px sans-serif' : '12px sans-serif';

  const padL = opts.small ? 38 : 56, padR = 14, padT = 14, padB = opts.small ? 28 : 38;
  const plotW = Math.max(10, cssW - padL - padR), plotH = Math.max(10, cssH - padT - padB);
  const vis = (series || []).filter(s => s && s.visible !== false && Array.isArray(s.points) && s.points.length);
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  vis.forEach(s => s.points.forEach((p, i) => {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
    xMin = Math.min(xMin, p[0]); xMax = Math.max(xMax, p[0]);
    const yv = opts.logY ? (p[1] > 0 ? Math.log10(p[1]) : null) : p[1];
    if (yv !== null && Number.isFinite(yv)) { yMin = Math.min(yMin, yv); yMax = Math.max(yMax, yv); }
    /* mean ± SD band bounds participate in the y-range so the ribbon is never clipped */
    const b = Array.isArray(s.band) ? s.band[i] : null;
    if (b) {
      const lo = Number(b[0]), hi = Number(b[1]);
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        if (opts.logY) {
          if (hi > 0) { const lh = Math.log10(hi); yMin = Math.min(yMin, lh); yMax = Math.max(yMax, lh); }
          if (lo > 0) { const ll = Math.log10(lo); yMin = Math.min(yMin, ll); yMax = Math.max(yMax, ll); }
        } else {
          yMin = Math.min(yMin, lo); yMax = Math.max(yMax, hi);
        }
      }
    }
  }));
  ctx.strokeStyle = '#b9c4d0'; ctx.fillStyle = '#5d6b7a'; ctx.lineWidth = 1;
  if (!Number.isFinite(xMin)) {
    ctx.fillStyle = '#8593a3'; ctx.textAlign = 'center';
    ctx.fillText('No data', cssW / 2, cssH / 2);
    canvas._geom = { cssW, cssH, padL, padR, padT, padB, plotW, plotH, xMin: 0, xMax: 1, yMin: 0, yMax: 1 };
    canvas._axisMeta = { yLabel: String(opts.yLabel || ''), logY: !!opts.logY };
    canvas._redrawAxis = () => { drawChart(canvas, series, opts); };
    wireCanvasAxisEditor(canvas);
    return canvas._geom;
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    ctx.fillStyle = '#8593a3'; ctx.textAlign = 'center';
    ctx.fillText(opts.logY ? 'No positive values for log scale' : 'No data', cssW / 2, cssH / 2);
    canvas._geom = { cssW, cssH, padL, padR, padT, padB, plotW, plotH, xMin: 0, xMax: 1, yMin: 0, yMax: 1 };
    canvas._axisMeta = { yLabel: String(opts.yLabel || ''), logY: !!opts.logY };
    canvas._redrawAxis = () => { drawChart(canvas, series, opts); };
    wireCanvasAxisEditor(canvas);
    return canvas._geom;
  }
  if (Number.isFinite(Number(opts.xMin))) xMin = Math.min(xMin, Number(opts.xMin));
  if (Number.isFinite(Number(opts.xMax))) xMax = Math.max(xMax, Number(opts.xMax));
  if (xMin === xMax) { xMin -= 1; xMax += 1; }
  let autoYMin = yMin, autoYMax = yMax;
  if (autoYMin === autoYMax) { autoYMin -= 1; autoYMax += 1; }
  const yPad = (autoYMax - autoYMin) * 0.08;
  autoYMin -= yPad; autoYMax += yPad;
  yMin = autoYMin; yMax = autoYMax;
  const yLimit = chartYAxisLimit(canvas, opts.yLabel, opts.logY);
  if (yLimit) {
    const limMin = yLimit.min === null || yLimit.min === undefined ? null :
      (opts.logY ? (Number(yLimit.min) > 0 ? Math.log10(Number(yLimit.min)) : null) : Number(yLimit.min));
    const limMax = yLimit.max === null || yLimit.max === undefined ? null :
      (opts.logY ? (Number(yLimit.max) > 0 ? Math.log10(Number(yLimit.max)) : null) : Number(yLimit.max));
    const nextMin = (limMin !== null && Number.isFinite(limMin)) ? limMin : autoYMin;
    const nextMax = (limMax !== null && Number.isFinite(limMax)) ? limMax : autoYMax;
    if (nextMax > nextMin) { yMin = nextMin; yMax = nextMax; }
  }
  const X = x => padL + ((x - xMin) / (xMax - xMin)) * plotW;
  const Y = yv => padT + (1 - ((yv - yMin) / (yMax - yMin))) * plotH;
  const toY = y => opts.logY ? (y > 0 ? Math.log10(y) : null) : y;

  /* gridlines + ticks */
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  niceTicks(xMin, xMax, opts.small ? 4 : 6).forEach(tx => {
    ctx.strokeStyle = '#eef1f5'; ctx.beginPath(); ctx.moveTo(X(tx), padT); ctx.lineTo(X(tx), padT + plotH); ctx.stroke();
    ctx.fillStyle = '#5d6b7a';
    const txLabel = (opts.hideNegXLabels && tx < -1e-9) ? '' : fmtTick(tx);
    ctx.fillText(txLabel, X(tx), padT + plotH + 4);
  });
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  let yTicks;
  if (opts.logY) {
    yTicks = [];
    for (let e = Math.ceil(yMin); e <= Math.floor(yMax); e++) yTicks.push(e);
    if (!yTicks.length) yTicks = [yMin, yMax];
  } else yTicks = niceTicks(yMin, yMax, opts.small ? 4 : 6);
  yTicks.forEach(ty => {
    ctx.strokeStyle = '#eef1f5'; ctx.beginPath(); ctx.moveTo(padL, Y(ty)); ctx.lineTo(padL + plotW, Y(ty)); ctx.stroke();
    ctx.fillStyle = '#5d6b7a';
    ctx.fillText(opts.logY ? fmtTick(Math.pow(10, ty)) : fmtTick(ty), padL - 6, Y(ty));
  });
  /* axes */
  ctx.strokeStyle = '#8a99aa'; ctx.beginPath();
  ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + plotH); ctx.lineTo(padL + plotW, padT + plotH); ctx.stroke();
  if (opts.xLabel) { ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillStyle = '#334155'; ctx.fillText(opts.xLabel, padL + plotW / 2, cssH - 2); }
  if (opts.yLabel) {
    ctx.save(); ctx.translate(13, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#334155'; ctx.fillText(opts.yLabel, 0, 0); ctx.restore();
  }
  /* Clip data drawing to the plot rectangle so explicit y limits never spill outside. */
  ctx.save();
  ctx.beginPath(); ctx.rect(padL, padT, plotW, plotH); ctx.clip();
  /* mean ± SD shaded bands (drawn beneath the lines) */
  vis.forEach(s => {
    if (!Array.isArray(s.band) || !s.band.length) return;
    const up = [], low = [];
    s.points.forEach((p, i) => {
      const b = s.band[i];
      const x = Number(p && p[0]);
      if (!b || !Number.isFinite(x)) return;
      let lo = Number(b[0]), hi = Number(b[1]);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
      if (opts.logY) {
        lo = lo > 0 ? Math.log10(lo) : yMin;
        hi = hi > 0 ? Math.log10(hi) : yMin;
      }
      up.push([X(x), Y(hi)]); low.push([X(x), Y(lo)]);
    });
    if (up.length < 2) return;
    ctx.save();
    ctx.fillStyle = s.bandColor || bandFillColor(s.color);
    ctx.beginPath();
    ctx.moveTo(up[0][0], up[0][1]);
    for (let i = 1; i < up.length; i++) ctx.lineTo(up[i][0], up[i][1]);
    for (let i = low.length - 1; i >= 0; i--) ctx.lineTo(low[i][0], low[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  });
  /* lines */
  vis.forEach(s => {
    ctx.save();
    ctx.strokeStyle = s.color || PALETTE[0]; ctx.lineWidth = s.width || (opts.small ? 1.8 : 2.2); ctx.lineJoin = 'round';
    if (Array.isArray(s.dash) && s.dash.length) ctx.setLineDash(s.dash);
    ctx.beginPath();
    let pen = false;
    s.points.forEach(p => {
      const yv = toY(p[1]);
      if (!Number.isFinite(p[0]) || yv === null || !Number.isFinite(yv)) { pen = false; return; }
      const px = X(p[0]), py = Y(yv);
      if (!pen) { ctx.moveTo(px, py); pen = true; } else ctx.lineTo(px, py);
    });
    ctx.stroke();
    if (opts.small && s.points.length <= 40) {
      ctx.fillStyle = s.color || PALETTE[0];
      s.points.forEach(p => { const yv = toY(p[1]); if (yv !== null && Number.isFinite(yv)) { ctx.beginPath(); ctx.arc(X(p[0]), Y(yv), 2.4, 0, 6.2832); ctx.fill(); } });
    }
    ctx.restore();
  });
  /* vertical reference lines (e.g. treatment start), drawn on top of the data */
  normalizeChartVlines(opts.vlines).forEach(vl => {
    if (vl.x < xMin || vl.x > xMax) return;
    const px = X(vl.x);
    ctx.save();
    ctx.strokeStyle = vl.color || '#b45309';
    ctx.lineWidth = 1.6;
    ctx.setLineDash(Array.isArray(vl.dash) && vl.dash.length ? vl.dash : [6, 4]);
    ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, padT + plotH); ctx.stroke();
    ctx.setLineDash([]);
    if (vl.label) {
      ctx.font = (opts.small ? '10px' : '11px') + ' sans-serif';
      ctx.fillStyle = vl.color || '#b45309';
      ctx.textBaseline = 'top';
      const tw = ctx.measureText(vl.label).width;
      let lx = px + 4;
      if (lx + tw > padL + plotW) lx = px - tw - 4;
      if (lx < padL + 2) lx = padL + 2;
      ctx.textAlign = 'left';
      ctx.fillText(vl.label, lx, padT + 3);
    }
    ctx.restore();
  });
  if (opts.hoverX !== null && opts.hoverX !== undefined && Number.isFinite(opts.hoverX) && opts.hoverX >= xMin && opts.hoverX <= xMax) {
    ctx.strokeStyle = '#334155'; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(X(opts.hoverX), padT); ctx.lineTo(X(opts.hoverX), padT + plotH); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.restore();
  const geom = { cssW, cssH, padL, padR, padT, padB, plotW, plotH, xMin, xMax, yMin, yMax, yTicks };
  canvas._geom = geom;
  canvas._lastYTicks = yTicks;
  canvas._axisMeta = { yLabel: String(opts.yLabel || ''), logY: !!opts.logY };
  canvas._redrawAxis = () => { drawChart(canvas, series, opts); };
  wireCanvasAxisEditor(canvas);
  return geom;
}

/* ---------- steady-state box-plot helpers ---------- */
function steadyPanelLabel(text) {
  let s = String(text === null || text === undefined ? '' : text).trim();
  if (!s) return '';
  s = s.replace(/_TLR$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > 24) s = s.slice(0, 23) + '…';
  return s;
}
function steadyAxisLabel(varName) {
  // Match the run/compare chart labels (model units are not uniformly nM).
  return seriesDisplayBase(varName) || 'concentration';
}
/* Return the absolute t=0 steady-state mean and (optional) SD from a series. */
function steadyValueAtZero(points, sdPoints) {
  if (!Array.isArray(points) || !points.length) return null;
  let idx = -1;
  for (let i = 0; i < points.length; i++) {
    const p = points[i] || [];
    const t = Number(p[0]), y = Number(p[1]);
    if (!Number.isFinite(t) || !Number.isFinite(y)) continue;
    if (Math.abs(t) < 1e-9) { idx = i; break; }
    if (idx === -1 && t > 0) idx = i;
  }
  if (idx === -1) {
    for (let i = 0; i < points.length; i++) {
      const p = points[i] || [];
      if (Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) { idx = i; break; }
    }
  }
  if (idx === -1) return null;
  const value = Number(points[idx][1]);
  let sd = null;
  if (Array.isArray(sdPoints) && sdPoints.length) {
    const sp = sdPoints[idx];
    if (sp !== null && sp !== undefined) {
      const v = Array.isArray(sp) ? Number(sp[1]) : Number(sp);
      if (Number.isFinite(v) && v >= 0) sd = v;
    }
  }
  return { value, sd, t: Number(points[idx][0]) };
}
function steadyQuantile(sorted, p) {
  const n = sorted.length;
  if (!n) return null;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * p;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function steadyBoxStats(values) {
  const vals = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!vals.length) return null;
  const n = vals.length;
  const mean = vals.reduce((a, b) => a + b, 0) / n;
  let sd = 0;
  if (n > 1) {
    const ss = vals.reduce((a, b) => a + (b - mean) * (b - mean), 0);
    sd = Math.sqrt(ss / (n - 1));
  }
  return {
    values: vals, n,
    min: vals[0], max: vals[n - 1],
    q1: steadyQuantile(vals, 0.25),
    median: steadyQuantile(vals, 0.5),
    q3: steadyQuantile(vals, 0.75),
    mean, sd
  };
}
function steadyCellsForVar(varName, steadyCells) {
  if (!steadyCells || typeof steadyCells !== 'object') return [];
  const v = String(varName || '');
  if (Array.isArray(steadyCells[v])) return steadyCells[v].map(Number).filter(Number.isFinite);
  const base = seriesDisplayBase(v);
  for (const cand of [base, 'mean_' + base, v.replace(/^mean_/, '')]) {
    if (Array.isArray(steadyCells[cand])) return steadyCells[cand].map(Number).filter(Number.isFinite);
  }
  return [];
}
/* Draw absolute steady-state box plots: box (Q1–Q3 + median), mean ± SD error
   bar (line and caps), mean diamond, and jittered individual cell/founder dots
   on top of the box (whose vertical positions show the full observed range).
   items: [{label, value, sd, values, color, slug}] */
function drawSteadyBoxPlot(canvas, items, opts) {
  if (!canvas) return null;
  opts = opts || {};
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.round(canvas.clientWidth || canvas.width || 220);
  const cssH = Math.round(canvas.clientHeight || canvas.height || 300);
  if (canvas.width !== cssW * dpr) canvas.width = cssW * dpr;
  if (canvas.height !== cssH * dpr) canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cssW, cssH);
  const vis = (Array.isArray(items) ? items : []).map(it => {
    const o = it || {};
    const rawVals = Array.isArray(o.values) ? o.values.map(Number).filter(Number.isFinite) : [];
    const rawMean = Number(o.value);
    const rawSd = o.sd === null || o.sd === undefined ? NaN : Number(o.sd);
    let stats = steadyBoxStats(rawVals);
    if (!stats) {
      if (!Number.isFinite(rawMean)) return null;
      const sdv = (Number.isFinite(rawSd) && rawSd >= 0) ? rawSd : null;
      const lo = sdv !== null ? rawMean - sdv : rawMean;
      const hi = sdv !== null ? rawMean + sdv : rawMean;
      stats = { values: [], n: 0, min: lo, max: hi, q1: lo, median: rawMean, q3: hi, mean: rawMean, sd: sdv || 0 };
    }
    return {
      label: steadyPanelLabel(o.label),
      value: stats.mean,
      sd: stats.sd !== null && Number.isFinite(stats.sd) ? stats.sd : null,
      values: stats.values,
      stats,
      color: o.color || PALETTE[0],
      slug: o.slug || ''
    };
  }).filter(Boolean);
  if (!vis.length) {
    ctx.fillStyle = '#8593a3'; ctx.font = '11px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('No steady-state data', cssW / 2, cssH / 2);
    canvas._steadyGeom = { cssW, cssH, items: [] };
    canvas._axisMeta = { yLabel: String(opts.yLabel || ''), logY: false };
    canvas._redrawAxis = () => { drawSteadyBoxPlot(canvas, items, opts); };
    wireCanvasAxisEditor(canvas);
    return canvas._steadyGeom;
  }
  const padL = 44, padR = 8, padT = 12;
  const labelMax = Math.max(12, ...vis.map(it => String(it.label || '').length));
  const padB = Math.max(62, Math.min(150, labelMax * 6.0 + 18));
  const plotW = Math.max(20, cssW - padL - padR);
  const plotH = Math.max(20, cssH - padT - padB);
  let lo = Infinity, hi = -Infinity;
  vis.forEach(it => {
    const st = it.stats;
    lo = Math.min(lo, st.min, st.q1, st.mean - (st.sd || 0));
    hi = Math.max(hi, st.max, st.q3, st.mean + (st.sd || 0));
  });
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
  if (hi <= lo) {
    const pad0 = Math.max(1e-12, Math.abs(hi) * 0.1, 0.5);
    lo -= pad0; hi += pad0;
  }
  const span0 = hi - lo;
  let autoMin = lo - span0 * 0.14;
  let autoMax = hi + span0 * 0.14;
  if (lo >= 0 && autoMin < 0) autoMin = 0;
  const autoTicks = niceTicks(autoMin, autoMax, 4);
  if (autoTicks.length) {
    if (autoTicks[0] < autoMin) autoMin = autoTicks[0];
    if (autoTicks[autoTicks.length - 1] > autoMax) autoMax = autoTicks[autoTicks.length - 1];
  }
  let yMin = autoMin, yMax = autoMax;
  const yLimit = chartYAxisLimit(canvas, opts.yLabel, false);
  if (yLimit) {
    const limMin = yLimit.min === null || yLimit.min === undefined ? null : Number(yLimit.min);
    const limMax = yLimit.max === null || yLimit.max === undefined ? null : Number(yLimit.max);
    const nextMin = (limMin !== null && Number.isFinite(limMin)) ? limMin : autoMin;
    const nextMax = (limMax !== null && Number.isFinite(limMax)) ? limMax : autoMax;
    if (nextMax > nextMin) { yMin = nextMin; yMax = nextMax; }
  }
  let yTicks = niceTicks(yMin, yMax, 4).filter(t => t >= yMin - 1e-12 && t <= yMax + 1e-12);
  if (!yTicks.length) yTicks = [yMin, yMax];
  const Y = value => padT + (1 - ((value - yMin) / Math.max(1e-12, yMax - yMin))) * plotH;
  /* y grid + ticks */
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  yTicks.forEach(ty => {
    const py = Y(ty);
    ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, py); ctx.lineTo(padL + plotW, py); ctx.stroke();
    ctx.fillStyle = '#5d6b7a';
    ctx.fillText(fmtTick(ty), padL - 5, py);
  });
  /* axes */
  ctx.strokeStyle = '#8a99aa'; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + plotH); ctx.lineTo(padL + plotW, padT + plotH); ctx.stroke();
  const yLabel = String(opts.yLabel || '');
  if (yLabel) {
    ctx.save();
    ctx.translate(11, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#334155'; ctx.font = '11px sans-serif';
    ctx.fillText(yLabel, 0, 0);
    ctx.restore();
  }
  const n = vis.length;
  const slotW = plotW / n;
  const boxW = Math.min(30, Math.max(7, slotW * 0.58));
  vis.forEach((it, i) => {
    const st = it.stats;
    const cx = padL + (i + 0.5) * slotW;
    const color = it.color;
    ctx.save();
    ctx.beginPath(); ctx.rect(padL, padT, plotW, plotH); ctx.clip();
    /* mean ± SD error bar: line and caps (black; drawn beneath fill/points) */
    if (st.sd > 0) {
      const mlo = st.mean - st.sd, mhi = st.mean + st.sd;
      const mcap = Math.max(2.5, boxW * 0.34);
      ctx.save();
      ctx.strokeStyle = '#111827'; ctx.lineWidth = 1.25; ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(cx, Y(mlo)); ctx.lineTo(cx, Y(mhi));
      ctx.moveTo(cx - mcap, Y(mlo)); ctx.lineTo(cx + mcap, Y(mlo));
      ctx.moveTo(cx - mcap, Y(mhi)); ctx.lineTo(cx + mcap, Y(mhi));
      ctx.stroke();
      ctx.restore();
    }
    /* box */
    const yQ3 = Y(st.q3), yQ1 = Y(st.q1);
    const boxTop = Math.min(yQ3, yQ1), boxH = Math.max(1, Math.abs(yQ1 - yQ3));
    ctx.save();
    ctx.globalAlpha = 0.30;
    ctx.fillStyle = color;
    ctx.fillRect(cx - boxW / 2, boxTop, boxW, boxH);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color; ctx.lineWidth = 1.15;
    ctx.strokeRect(cx - boxW / 2, boxTop, boxW, boxH);
    ctx.restore();
    /* individual dots jittered inside the box */
    const vals = st.values;
    if (vals.length) {
      const jitterSpan = boxW * 0.72;
      const r = vals.length > 80 ? 1.15 : (vals.length > 30 ? 1.35 : 1.7);
      ctx.save();
      ctx.globalAlpha = vals.length > 80 ? 0.55 : 0.72;
      ctx.fillStyle = color;
      for (let k = 0; k < vals.length; k++) {
        let frac;
        if (vals.length === 1) frac = 0;
        else {
          // deterministic low-discrepancy jitter spreads dots across the box
          frac = ((((k + 1) * 0.6180339887498949) % 1) - 0.5) * jitterSpan;
          if (Math.abs(frac) > jitterSpan / 2) frac = Math.sign(frac) * jitterSpan / 2;
        }
        ctx.beginPath();
        ctx.arc(cx + frac, Y(vals[k]), r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    /* median line */
    ctx.save();
    ctx.strokeStyle = '#111827'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(cx - boxW / 2, Y(st.median)); ctx.lineTo(cx + boxW / 2, Y(st.median)); ctx.stroke();
    ctx.restore();
    /* mean marker (diamond with dark outline) */
    const my = Y(st.mean), mr = Math.max(2.3, Math.min(3.4, boxW * 0.24));
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx, my - mr); ctx.lineTo(cx + mr, my);
    ctx.lineTo(cx, my + mr); ctx.lineTo(cx - mr, my);
    ctx.closePath();
    ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.strokeStyle = '#111827'; ctx.lineWidth = 1.1; ctx.stroke();
    ctx.restore();
    ctx.restore();
    /* rotated colour-coded condition label under each box */
    const label = it.label || '';
    if (label) {
      ctx.save();
      ctx.translate(cx, padT + plotH + 8);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.font = '10px sans-serif'; ctx.fillStyle = color;
      ctx.fillText(label, 0, 0);
      ctx.restore();
    }
  });
  const readout = vis.map(it => it.label + ': mean ' + fmt(it.value) + (it.sd !== null ? ' ± ' + fmt(it.sd) : '') +
    (it.stats.n ? ' (n=' + it.stats.n + ')' : '')).join('; ');
  try { canvas.setAttribute('aria-label', (opts.title || 'Steady-state box plot') + (yLabel ? ' (' + yLabel + ')' : '') + ' — ' + readout); } catch (e) { /* ignore */ }
  canvas._steadyGeom = { cssW, cssH, padL, padR, padT, padB, plotW, plotH, yMin, yMax, yTicks, items: vis };
  canvas._lastYTicks = yTicks;
  canvas._axisMeta = { yLabel: String(opts.yLabel || ''), logY: false };
  canvas._redrawAxis = () => { drawSteadyBoxPlot(canvas, items, opts); };
  wireCanvasAxisEditor(canvas);
  return canvas._steadyGeom;
}

/* ---------- chart/data export helpers ---------- */
function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 1000);
}
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function xmlEscape(v) { return esc(v); }
function truncateLabel(text, maxLen) {
  const s = String(text === null || text === undefined ? '' : text);
  const max = maxLen || 28;
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
}
function sanitizeExportBase(v) {
  const s = String(v || 'chart').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'chart';
}
/* seriesArr: [{label,color,points:[[x,y]...]}] visible only; opts: {title,xLabel,yLabel,logY,width,height,legend} */
function chartToSVG(seriesArr, opts) {
  opts = opts || {};
  const width = Math.round(Number(opts.width) || 1100);
  const height = Math.round(Number(opts.height) || 520);
  const title = opts.title ? String(opts.title) : '';
  const xLabel = opts.xLabel ? String(opts.xLabel) : '';
  const yLabel = opts.yLabel ? String(opts.yLabel) : '';
  const logY = !!opts.logY;
  const allSeries = (Array.isArray(seriesArr) ? seriesArr : []).filter(s => s && s.visible !== false);
  const showLegend = opts.legend !== false && allSeries.length > 1;
  const marginL = 70, marginB = 45, marginT = 40;
  const marginR = showLegend ? 210 : 16;
  const plotW = Math.max(10, width - marginL - marginR);
  const plotH = Math.max(10, height - marginT - marginB);
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  allSeries.forEach(s => {
    if (!Array.isArray(s.points)) return;
    s.points.forEach((p, i) => {
      if (!p) return;
      const x = Number(p[0]), y = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      xMin = Math.min(xMin, x); xMax = Math.max(xMax, x);
      if (logY) {
        if (y > 0) { const ly = Math.log10(y); yMin = Math.min(yMin, ly); yMax = Math.max(yMax, ly); }
      } else {
        yMin = Math.min(yMin, y); yMax = Math.max(yMax, y);
      }
      /* include mean ± SD band bounds so the ribbon is not clipped */
      const b = Array.isArray(s.band) ? s.band[i] : null;
      if (b) {
        const lo = Number(b[0]), hi = Number(b[1]);
        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          if (logY) {
            if (hi > 0) { const lh = Math.log10(hi); yMin = Math.min(yMin, lh); yMax = Math.max(yMax, lh); }
            if (lo > 0) { const ll = Math.log10(lo); yMin = Math.min(yMin, ll); yMax = Math.max(yMax, ll); }
          } else {
            yMin = Math.min(yMin, lo); yMax = Math.max(yMax, hi);
          }
        }
      }
    });
  });
  /* logY: yMin/yMax above are in log10 space (smallest positive sets the low end) */
  if (!Number.isFinite(xMin)) { xMin = 0; xMax = 1; }
  if (!Number.isFinite(yMin)) { yMin = 0; yMax = 1; }
  if (xMin === xMax) { xMin -= 1; xMax += 1; }
  if (yMin === yMax) { yMin -= logY ? 0.5 : 1; yMax += logY ? 0.5 : 1; }
  const xPad = (xMax - xMin) * 0.05 || 1; xMin -= xPad; xMax += xPad;
  const yPad = (yMax - yMin) * 0.08 || (logY ? 0.5 : 1); yMin -= yPad; yMax += yPad;
  let yTicks = [], yTickLabels = [];
  if (logY) {
    let eMin = Math.ceil(yMin), eMax = Math.floor(yMax);
    if (eMin > eMax) {
      eMin = Math.floor(yMin); eMax = Math.ceil(yMax);
      yMin = Math.min(yMin, eMin); yMax = Math.max(yMax, eMax);
    }
    for (let e = eMin; e <= eMax; e++) { yTicks.push(e); yTickLabels.push(fmtTick(Math.pow(10, e))); }
  } else {
    yTicks = niceTicks(yMin, yMax, 5);
    yTickLabels = yTicks.map(t => fmtTick(t));
  }
  const xTicks = niceTicks(xMin, xMax, 5);
  const X = x => marginL + ((x - xMin) / (xMax - xMin)) * plotW;
  const Y = yv => marginT + (1 - ((yv - yMin) / (yMax - yMin))) * plotH;
  const toY = y => logY ? (y > 0 ? Math.log10(y) : null) : y;
  const fc = v => Number(v).toFixed(2);
  const parts = [];
  parts.push('<?xml version="1.0" encoding="UTF-8"?>');
  parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" font-family="sans-serif">');
  parts.push('<rect x="0" y="0" width="' + width + '" height="' + height + '" fill="#ffffff"/>');
  if (title) parts.push('<text x="16" y="24" font-size="16" font-weight="600" fill="#17202a">' + xmlEscape(title) + '</text>');
  /* gridlines + tick labels */
  xTicks.forEach(tx => {
    const px = fc(X(tx));
    parts.push('<line x1="' + px + '" y1="' + marginT + '" x2="' + px + '" y2="' + (marginT + plotH) + '" stroke="#eef1f5" stroke-width="1"/>');
    const txLabel = (opts.hideNegXLabels && tx < -1e-9) ? '' : fmtTick(tx);
    parts.push('<text x="' + px + '" y="' + (marginT + plotH + 16) + '" font-size="11" fill="#5d6b7a" text-anchor="middle">' + xmlEscape(txLabel) + '</text>');
  });
  yTicks.forEach((ty, i) => {
    const py = fc(Y(ty));
    parts.push('<line x1="' + marginL + '" y1="' + py + '" x2="' + (marginL + plotW) + '" y2="' + py + '" stroke="#eef1f5" stroke-width="1"/>');
    parts.push('<text x="' + (marginL - 6) + '" y="' + fc(Y(ty) + 4) + '" font-size="11" fill="#5d6b7a" text-anchor="end">' + xmlEscape(yTickLabels[i]) + '</text>');
  });
  /* axes */
  parts.push('<path d="M ' + marginL + ' ' + marginT + ' L ' + marginL + ' ' + (marginT + plotH) + ' L ' + (marginL + plotW) + ' ' + (marginT + plotH) + '" fill="none" stroke="#8a99aa" stroke-width="1"/>');
  if (xLabel) parts.push('<text x="' + fc(marginL + plotW / 2) + '" y="' + (height - 8) + '" font-size="13" fill="#334155" text-anchor="middle">' + xmlEscape(xLabel) + '</text>');
  if (yLabel) parts.push('<text transform="translate(18 ' + fc(marginT + plotH / 2) + ') rotate(-90)" font-size="13" fill="#334155" text-anchor="middle">' + xmlEscape(yLabel) + '</text>');
  /* mean ± SD shaded bands (drawn beneath the polylines) */
  allSeries.forEach(s => {
    if (!Array.isArray(s.band) || !s.band.length || !Array.isArray(s.points)) return;
    const up = [], low = [];
    s.points.forEach((p, i) => {
      const b = s.band[i];
      const x = Number(p && p[0]);
      if (!b || !Number.isFinite(x)) return;
      let lo = Number(b[0]), hi = Number(b[1]);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
      let yvHi = toY(hi), yvLo = toY(lo);
      if (logY) {
        if (yvHi === null || !Number.isFinite(yvHi)) yvHi = yMin;
        if (yvLo === null || !Number.isFinite(yvLo)) yvLo = yMin;
      }
      if (!Number.isFinite(yvHi) || !Number.isFinite(yvLo)) return;
      up.push(fc(X(x)) + ',' + fc(Y(yvHi)));
      low.push(fc(X(x)) + ',' + fc(Y(yvLo)));
    });
    if (up.length < 2) return;
    parts.push('<polygon points="' + up.concat(low.slice().reverse()).join(' ') + '" fill="' + xmlEscape(s.color || PALETTE[0]) + '" fill-opacity="0.20" stroke="none"/>');
  });
  /* polylines */
  allSeries.forEach(s => {
    if (!Array.isArray(s.points) || !s.points.length) return;
    const pts = [];
    s.points.forEach(p => {
      if (!p) return;
      const x = Number(p[0]), y = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const yv = toY(y);
      if (yv === null || !Number.isFinite(yv)) return;
      pts.push(fc(X(x)) + ',' + fc(Y(yv)));
    });
    if (pts.length) parts.push('<polyline fill="none" stroke="' + xmlEscape(s.color || PALETTE[0]) + '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"' + (Array.isArray(s.dash) && s.dash.length ? ' stroke-dasharray="' + xmlEscape(s.dash.join(' ')) + '"' : '') + ' points="' + pts.join(' ') + '"/>');
  });
  /* vertical reference lines (drawn on top of the data) */
  normalizeChartVlines(opts.vlines).forEach(vl => {
    if (vl.x < xMin || vl.x > xMax) return;
    const px = X(vl.x);
    const col = xmlEscape(vl.color || '#b45309');
    const dash = Array.isArray(vl.dash) && vl.dash.length ? vl.dash.join(' ') : '6 4';
    parts.push('<line x1="' + fc(px) + '" y1="' + marginT + '" x2="' + fc(px) + '" y2="' + (marginT + plotH) + '" stroke="' + col + '" stroke-width="1.6" stroke-dasharray="' + xmlEscape(dash) + '"/>');
    if (vl.label) {
      const anchorEnd = px > marginL + plotW - 130;
      const tx = anchorEnd ? px - 4 : px + 4;
      parts.push('<text x="' + fc(tx) + '" y="' + (marginT + 14) + '" font-size="11" fill="' + col + '" text-anchor="' + (anchorEnd ? 'end' : 'start') + '">' + xmlEscape(vl.label) + '</text>');
    }
  });
  /* legend */
  if (showLegend) {
    const legendX = marginL + plotW + 16;
    let legendY = marginT + 10;
    allSeries.forEach(s => {
      const label = truncateLabel(s.label || '', 28);
      parts.push('<line x1="' + fc(legendX) + '" y1="' + fc(legendY) + '" x2="' + fc(legendX + 22) + '" y2="' + fc(legendY) + '" stroke="' + xmlEscape(s.color || PALETTE[0]) + '" stroke-width="3" stroke-linecap="round"/>');
      parts.push('<text x="' + fc(legendX + 28) + '" y="' + fc(legendY + 4) + '" font-size="11" fill="#17202a">' + xmlEscape(label) + '</text>');
      legendY += 18;
    });
  }
  parts.push('</svg>');
  return new Blob([parts.join('\n')], { type: 'image/svg+xml' });
}
function composeExportCanvas(seriesArr, opts) {
  opts = opts || {};
  const vis = (Array.isArray(seriesArr) ? seriesArr : []).filter(s => s && s.visible !== false);
  const baseW = Number(opts.pixelWidth) || Number(opts.width) || 1100;
  const baseH = Number(opts.pixelHeight) || Number(opts.height) || 520;
  const chartW = Math.max(10, Math.round(baseW * 2));
  const chartH = Math.max(10, Math.round(baseH * 2));
  const temp = document.createElement('canvas');
  temp.width = chartW; temp.height = chartH;
  try { Object.defineProperty(temp, 'clientWidth', { configurable: true, value: chartW }); } catch (e) { /* ignore */ }
  try { Object.defineProperty(temp, 'clientHeight', { configurable: true, value: chartH }); } catch (e) { /* ignore */ }
  drawChart(temp, vis, { xLabel: opts.xLabel || '', yLabel: opts.yLabel || '', logY: !!opts.logY, hoverX: null, vlines: opts.vlines || [], hideNegXLabels: !!opts.hideNegXLabels });
  /* drawChart scales its backing store by devicePixelRatio; keep final layout proportional */
  const scale = chartW ? ((temp.width / chartW) || 1) : 1;
  const titleBand = Math.round(56 * scale);
  const showLegend = opts.legend !== false && vis.length > 1;
  const legendW = showLegend ? Math.round(420 * scale) : 0;
  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = (temp.width || chartW) + legendW;
  finalCanvas.height = (temp.height || chartH) + titleBand;
  const ctx = finalCanvas.getContext('2d');
  if (!ctx) return finalCanvas;
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);
  const title = opts.title ? String(opts.title) : '';
  if (title) {
    ctx.fillStyle = '#17202a';
    ctx.font = '600 ' + Math.round(28 * scale) + 'px sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, Math.round(16 * scale), Math.round(38 * scale));
  }
  ctx.drawImage(temp, 0, titleBand);
  if (showLegend) {
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.font = Math.round(24 * scale) + 'px sans-serif';
    const rowH = Math.round(44 * scale);
    const swatchW = Math.round(36 * scale), swatchH = Math.round(6 * scale);
    let ly = titleBand + Math.round(22 * scale);
    const legendLeft = (temp.width || chartW) + Math.round(16 * scale);
    vis.forEach(s => {
      const lx = legendLeft;
      ctx.strokeStyle = s.color || PALETTE[0]; ctx.lineWidth = swatchH; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + swatchW, ly); ctx.stroke();
      ctx.fillStyle = '#17202a';
      ctx.fillText(truncateLabel(s.label || '', 28), lx + swatchW + Math.round(12 * scale), ly);
      ly += rowH;
    });
  }
  return finalCanvas;
}
function canvasToBlobPromise(canvas, type) {
  const mime = type || 'image/png';
  return new Promise((resolve, reject) => {
    if (canvas && typeof canvas.toBlob === 'function') {
      canvas.toBlob(blob => { if (blob) resolve(blob); else reject(new Error('Could not create image')); }, mime);
    } else {
      try {
        const url = canvas.toDataURL(mime);
        fetch(url).then(r => r.blob()).then(resolve).catch(reject);
      } catch (err) { reject(err); }
    }
  });
}
function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read image'));
    reader.readAsDataURL(blob);
  });
}
async function exportChartPNG(seriesArr, opts, filenameBase) {
  const canvas = composeExportCanvas(seriesArr, opts || {});
  const blob = await canvasToBlobPromise(canvas, 'image/png');
  let name = sanitizeExportBase(filenameBase || 'chart');
  if (!/\.png$/i.test(name)) name += '.png';
  downloadBlob(blob, name);
  return blob;
}
async function exportChartTIFF(seriesArr, opts, filenameBase) {
  const canvas = composeExportCanvas(seriesArr, opts || {});
  const pngBlob = await canvasToBlobPromise(canvas, 'image/png');
  const dataUrl = await blobToDataURL(pngBlob);
  const res = await fetch('/api/export/tiff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ png: dataUrl })
  });
  if (!res.ok) {
    let txt = '';
    try { txt = await res.text(); } catch (e) { /* ignore */ }
    let serverMsg = txt;
    try { const parsed = JSON.parse(txt); if (parsed && parsed.error) serverMsg = String(parsed.error); } catch (e) { /* not JSON */ }
    throw new Error('TIFF export failed (HTTP ' + res.status + ')' + (serverMsg ? ': ' + serverMsg : ''));
  }
  const blob = await res.blob();
  let name = sanitizeExportBase(filenameBase || 'chart');
  if (!/\.tiff?$/i.test(name)) name += '.tiff';
  downloadBlob(blob, name);
  return blob;
}

/* ---------- lineage trees (coloured by generation) ---------- */
const lineageCache = new Map();
function fetchLineage(slug) {
  if (!slug) return Promise.reject(new Error('no run'));
  if (!lineageCache.has(slug)) {
    lineageCache.set(slug, fetchJSON('/api/runs/' + enc(slug) + '/lineage').catch(err => {
      lineageCache.delete(slug);
      throw err;
    }));
  }
  return lineageCache.get(slug);
}
function lineageGenColor(gen, gmin, gmax) {
  const t = gmax === gmin ? 0.5 : clamp((Number(gen) - gmin) / (gmax - gmin), 0, 1);
  return generationColor(t);
}
function buildLineageLayout(data, founderFilter) {
  const raw = (data && Array.isArray(data.nodes)) ? data.nodes : [];
  const want = (founderFilter === null || founderFilter === undefined || founderFilter === 'all' || founderFilter === '') ? null : Number(founderFilter);
  const sel = want === null || !Number.isFinite(want) ? raw : raw.filter(n => Number(n[2]) === want);
  const byId = new Map();
  sel.forEach(n => {
    const id = Number(n[0]);
    byId.set(id, { id: id, parent: Number(n[1] || 0), founder: Number(n[2] || 0), gen: Number(n[3] || 1),
                   tb: Number(n[4] || 0), te: Number(n[5] || 0), fate: Number(n[6] || 0), children: [], y: 0 });
  });
  const roots = [];
  byId.forEach(n => {
    if (n.parent && n.parent !== n.id && byId.has(n.parent)) byId.get(n.parent).children.push(n);
    else roots.push(n);
  });
  /* divCV=0 runs record only ONE representative daughter per division (the other
     daughter is identical and folded into cellsRepresented). Mirror that daughter's
     subtree so both branches of every division are visible on the tree. */
  const divNodes = Array.from(byId.values()).filter(n => n.fate === 1);
  const representativeSingleDaughter = divNodes.length > 0 && divNodes.every(n => n.children.length === 1);
  let ghostId = -1, cloneCount = 0;
  const cloneSubtree = n => {
    const c = { id: ghostId--, parent: n.parent, founder: n.founder, gen: n.gen, tb: n.tb, te: n.te,
                fate: n.fate, children: [], y: 0, ghost: true,
                regionSourceId: n.regionSourceId !== undefined ? n.regionSourceId : n.id };
    c.children = n.children.map(cloneSubtree);
    return c;
  };
  const countClones = x => { cloneCount++; x.children.forEach(countClones); };
  const expand = n => {
    n.children.forEach(expand);
    if (representativeSingleDaughter && n.children.length === 1 && n.fate === 1) {
      const sib = cloneSubtree(n.children[0]);
      n.children.push(sib);
      countClones(sib);
    }
  };
  roots.forEach(expand);
  /* Order lineages/branches by the maximum generation reached in their subtree:
     cells that stop dividing / never divide at the top, deepest-dividing at the bottom. */
  const maxGenOf = n => {
    let m = n.gen;
    n.children.forEach(c => { const cm = maxGenOf(c); if (cm > m) m = cm; });
    n.maxGenSub = m;
    return m;
  };
  roots.forEach(maxGenOf);
  const cmpf = (a, b) => (a.maxGenSub - b.maxGenSub) || (a.tb - b.tb) || (a.id - b.id);
  const order = n => { n.children.sort(cmpf); n.children.forEach(order); };
  roots.sort(cmpf);
  roots.forEach(order);
  let leafCount = 0;
  const dfs = n => {
    if (!n.children.length) { n.y = leafCount++; return; }
    n.children.forEach(dfs);
    n.y = (n.children[0].y + n.children[n.children.length - 1].y) / 2;
  };
  roots.forEach(dfs);
  let gmin = Infinity, gmax = -Infinity, tmax = Number((data && data.duration_h) || 0);
  raw.forEach(n => {
    const g = Number(n[3]);
    if (Number.isFinite(g)) { gmin = Math.min(gmin, g); gmax = Math.max(gmax, g); }
    const te = Number(n[5]);
    if (Number.isFinite(te)) tmax = Math.max(tmax, te);
  });
  if (!Number.isFinite(gmin)) { gmin = 0; gmax = 0; }
  if (!(tmax > 0)) tmax = 1;
  const original = [];
  sel.forEach(n => { const o = byId.get(Number(n[0])); if (o) original.push(o); });
  const all = [];
  const collect = n => { all.push(n); n.children.forEach(collect); };
  roots.forEach(collect);
  const founders = new Set();
  raw.forEach(n => founders.add(Number(n[2])));
  return { all: all, original: original, roots: roots, leaves: leafCount, gmin: gmin, gmax: gmax, tmax: tmax,
           nNodes: original.length, clones: cloneCount, nFounders: founders.size, founder: want };
}
function lineageFullView(layout) {
  return { t0: 0, t1: Math.max(1e-9, Number(layout.tmax) || 1), y0: 0, y1: Math.max(1, Number(layout.leaves) || 1) };
}
function clampLineageView(v, full) {
  const out = {
    t0: Number.isFinite(Number(v && v.t0)) ? Number(v.t0) : full.t0,
    t1: Number.isFinite(Number(v && v.t1)) ? Number(v.t1) : full.t1,
    y0: Number.isFinite(Number(v && v.y0)) ? Number(v.y0) : full.y0,
    y1: Number.isFinite(Number(v && v.y1)) ? Number(v.y1) : full.y1
  };
  let tspan = out.t1 - out.t0;
  if (!(tspan > 0) || tspan >= full.t1 - full.t0) { out.t0 = full.t0; out.t1 = full.t1; }
  else {
    const minT = Math.max((full.t1 - full.t0) / 500, 1e-4);
    if (tspan < minT) { const c = (out.t0 + out.t1) / 2; tspan = minT; out.t0 = c - tspan / 2; out.t1 = c + tspan / 2; }
    if (out.t0 < full.t0) { out.t1 += full.t0 - out.t0; out.t0 = full.t0; }
    if (out.t1 > full.t1) { out.t0 -= out.t1 - full.t1; out.t1 = full.t1; }
    if (out.t0 < full.t0) out.t0 = full.t0;
  }
  let yspan = out.y1 - out.y0;
  if (!(yspan > 0) || yspan >= full.y1 - full.y0) { out.y0 = full.y0; out.y1 = full.y1; }
  else {
    const minY = Math.max((full.y1 - full.y0) / 500, 0.25);
    if (yspan < minY) { const c = (out.y0 + out.y1) / 2; yspan = minY; out.y0 = c - yspan / 2; out.y1 = c + yspan / 2; }
    if (out.y0 < full.y0) { out.y1 += full.y0 - out.y0; out.y0 = full.y0; }
    if (out.y1 > full.y1) { out.y0 -= out.y1 - full.y1; out.y1 = full.y1; }
    if (out.y0 < full.y0) out.y0 = full.y0;
  }
  return out;
}
function lineageRegionOutsideColor(opacity) {
  const a = clamp(Number.isFinite(Number(opacity)) ? Number(opacity) : 0.08, 0, 1);
  return 'rgba(148,163,184,' + a.toFixed(3) + ')';
}
function lineageNodeColour(n, layout, opts) {
  const rc = opts && opts.colourMode === 'region' ? opts.regionColouring : null;
  if (rc) {
    const key = String(n.regionSourceId !== undefined ? n.regionSourceId : n.id);
    const rid = rc.assignment ? rc.assignment[key] : null;
    if (rid !== null && rid !== undefined && rc.colors && rc.colors[String(rid)]) return rc.colors[String(rid)];
    return rc.fallback || lineageRegionOutsideColor(0.08);
  }
  return lineageGenColor(n.gen, layout.gmin, layout.gmax);
}
function lineageRegionLegendItems(rc) {
  const items = (rc && Array.isArray(rc.legend)) ? rc.legend.slice() : [];
  items.push({ id: '__unassigned', label: 'Outside regions', color: (rc && rc.fallback) || lineageRegionOutsideColor(0.08) });
  return items;
}
function drawLineageCore(ctx, W, H, layout, opts) {
  opts = opts || {};
  const title = opts.title ? String(opts.title) : '';
  const showLegend = opts.legend === true;
  const padL = 56, padB = 38, padT = title ? 48 : 16;
  const padR = showLegend ? 170 : 18;
  const plotW = Math.max(10, W - padL - padR), plotH = Math.max(10, H - padT - padB);
  ctx.fillStyle = opts.background || '#ffffff';
  ctx.fillRect(0, 0, W, H);
  if (title) {
    ctx.fillStyle = '#17202a'; ctx.font = '600 19px sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, 16, 30);
  }
  const full = lineageFullView(layout);
  const view = clampLineageView(opts.view || full, full);
  const vt0 = view.t0, vt1 = view.t1, vy0 = view.y0, vy1 = view.y1;
  const tSpan = Math.max(1e-9, vt1 - vt0), ySpan = Math.max(1e-9, vy1 - vy0);
  const X = t => padL + ((t - vt0) / tSpan) * plotW;
  const Y = y => padT + (((y + 0.5) - vy0) / ySpan) * plotH;
  const visibleTicks = niceTicks(vt0, vt1, 6).map(tk => ({ tk: tk, x: X(tk) })).filter(o => o.x >= padL - 0.5 && o.x <= padL + plotW + 0.5);
  ctx.save();
  ctx.beginPath(); ctx.rect(padL, padT, plotW, plotH); ctx.clip();
  ctx.font = '12px sans-serif';
  visibleTicks.forEach(o => {
    ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(o.x, padT); ctx.lineTo(o.x, padT + plotH); ctx.stroke();
  });
  const lwBase = layout.leaves > 1500 ? 0.55 : (layout.leaves > 500 ? 0.8 : 1.1);
  const zoomT = full.t1 / tSpan, zoomY = (full.y1 - full.y0) / ySpan;
  const lw = lwBase * clamp(Math.pow(Math.min(zoomT, zoomY), 0.30), 1, 3.2);
  const col = n => lineageNodeColour(n, layout, opts);
  const regionMode = opts.colourMode === 'region' && !!opts.regionColouring;
  ctx.lineCap = 'butt';
  layout.all.forEach(n => {
    ctx.strokeStyle = col(n); ctx.lineWidth = lw;
    const x0 = X(n.tb), x1 = Math.max(X(n.te), x0 + 0.6);
    ctx.beginPath(); ctx.moveTo(x0, Y(n.y)); ctx.lineTo(x1, Y(n.y)); ctx.stroke();
  });
  layout.all.forEach(n => {
    if (!n.children.length) return;
    const x = X(n.te);
    ctx.strokeStyle = col(n); ctx.lineWidth = lw;
    n.children.forEach(c => { ctx.beginPath(); ctx.moveTo(x, Y(n.y)); ctx.lineTo(x, Y(c.y)); ctx.stroke(); });
  });
  ctx.restore();
  ctx.font = '12px sans-serif';
  visibleTicks.forEach(o => {
    ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(fmtTick(o.tk), o.x, padT + plotH + 6);
  });
  ctx.strokeStyle = '#8a99aa'; ctx.lineWidth = 1;
  ctx.strokeRect(padL, padT, plotW, plotH);
  ctx.fillStyle = '#334155'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.fillText('time (h)', padL + plotW / 2, H - 4);
  if (showLegend) {
    const gx = padL + plotW + 30;
    const barW = 26, barTop = padT + 24, barH = Math.max(40, Math.min(plotH - 34, 320));
    if (regionMode) {
      ctx.fillStyle = '#334155'; ctx.font = '600 13px sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.fillText('region', gx - 4, barTop - 12);
      let ly = barTop;
      lineageRegionLegendItems(opts.regionColouring).forEach(it => {
        ctx.fillStyle = it.color || '#94a3b8'; ctx.fillRect(gx, ly, 18, 18);
        ctx.strokeStyle = '#9aa5b1'; ctx.lineWidth = 1; ctx.strokeRect(gx, ly, 18, 18);
        ctx.fillStyle = '#334155'; ctx.font = '12px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(String(it.label || it.id), gx + 24, ly + 10);
        ly += 26;
      });
    } else {
      const grad = ctx.createLinearGradient(0, barTop, 0, barTop + barH);
      for (let i = 0; i <= 24; i++) grad.addColorStop(i / 24, generationColor(1 - i / 24));
      ctx.fillStyle = '#334155'; ctx.font = '600 13px sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.fillText('generation', gx - 4, barTop - 12);
      ctx.fillStyle = grad; ctx.fillRect(gx, barTop, barW, barH);
      ctx.strokeStyle = '#9aa5b1'; ctx.lineWidth = 1; ctx.strokeRect(gx, barTop, barW, barH);
      ctx.fillStyle = '#5d6b7a'; ctx.font = '12px sans-serif';
      ctx.fillText(String(Math.round(layout.gmax)), gx + barW + 8, barTop + 10);
      ctx.fillText(String(Math.round(layout.gmin)), gx + barW + 8, barTop + barH + 4);
    }
  }
  /* shared-hover time highlight */
  if (opts.hoverT !== null && opts.hoverT !== undefined && Number.isFinite(Number(opts.hoverT))) {
    const ht = Number(opts.hoverT);
    if (ht >= vt0 - 1e-9 && ht <= vt1 + 1e-9) {
      const hx = X(clamp(ht, vt0, vt1));
      ctx.save();
      ctx.strokeStyle = '#d62728'; ctx.lineWidth = 1.3; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, padT + plotH); ctx.stroke();
      ctx.setLineDash([]);
      const label = 't = ' + fmt(ht, 2) + ' h';
      ctx.font = '11px sans-serif';
      const tw = ctx.measureText(label).width;
      const lx = clamp(hx + 6, padL + 2, (showLegend ? padL + plotW : W) - tw - 8);
      ctx.fillStyle = 'rgba(255,255,255,0.88)'; ctx.fillRect(lx - 3, padT + 2, tw + 6, 15);
      ctx.fillStyle = '#b91c1c'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.fillText(label, lx, padT + 14);
      ctx.restore();
    }
  }
  return { padL: padL, padR: padR, padT: padT, padB: padB, plotW: plotW, plotH: plotH, tmax: full.t1, view: view, W: W, H: H };
}
function lineageToSVG(layout, opts) {
  opts = opts || {};
  const W = Math.round(opts.width || 1100), H = Math.round(opts.height || 460);
  const title = opts.title ? String(opts.title) : '';
  const padL = 56, padB = 38, padT = title ? 48 : 16, padR = 170;
  const plotW = Math.max(10, W - padL - padR), plotH = Math.max(10, H - padT - padB);
  const tmax = layout.tmax || 1;
  const X = t => padL + clamp(t / tmax, 0, 1) * plotW;
  const L = Math.max(1, layout.leaves);
  const Y = y => padT + ((y + 0.5) / L) * plotH;
  const fc = v => (Math.round(v * 100) / 100).toString();
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">',
    '<rect width="100%" height="100%" fill="#ffffff"/>'];
  if (title) parts.push('<text x="16" y="30" font-size="19" font-weight="600" fill="#17202a">' + xmlEscape(title) + '</text>');
  niceTicks(0, tmax, 6).forEach(tk => {
    const x = X(tk);
    parts.push('<line x1="' + fc(x) + '" y1="' + fc(padT) + '" x2="' + fc(x) + '" y2="' + fc(padT + plotH) + '" stroke="#eef1f5" stroke-width="1"/>');
    parts.push('<text x="' + fc(x) + '" y="' + fc(padT + plotH + 18) + '" font-size="12" fill="#5d6b7a" text-anchor="middle">' + xmlEscape(fmtTick(tk)) + '</text>');
  });
  parts.push('<path d="M ' + fc(padL) + ' ' + fc(padT) + ' L ' + fc(padL) + ' ' + fc(padT + plotH) + ' L ' + fc(padL + plotW) + ' ' + fc(padT + plotH) + '" fill="none" stroke="#8a99aa" stroke-width="1"/>');
  parts.push('<text x="' + fc(padL + plotW / 2) + '" y="' + (H - 4) + '" font-size="13" fill="#334155" text-anchor="middle">time (h)</text>');
  const lw = layout.leaves > 1500 ? 0.55 : (layout.leaves > 500 ? 0.8 : 1.1);
  const col = n => lineageNodeColour(n, layout, opts);
  const regionMode = opts.colourMode === 'region' && !!opts.regionColouring;
  layout.all.forEach(n => {
    const x0 = X(n.tb), x1 = Math.max(X(n.te), x0 + 0.6), y = Y(n.y);
    parts.push('<line x1="' + fc(x0) + '" y1="' + fc(y) + '" x2="' + fc(x1) + '" y2="' + fc(y) + '" stroke="' + col(n) + '" stroke-width="' + lw + '"/>');
  });
  layout.all.forEach(n => {
    if (!n.children.length) return;
    const x = X(n.te), y = Y(n.y);
    n.children.forEach(c => parts.push('<line x1="' + fc(x) + '" y1="' + fc(y) + '" x2="' + fc(x) + '" y2="' + fc(Y(c.y)) + '" stroke="' + col(n) + '" stroke-width="' + lw + '"/>'));
  });
  const gx = padL + plotW + 30, barW = 26, barTop = padT + 24, barH = Math.max(40, Math.min(plotH - 34, 320));
  if (regionMode) {
    parts.push('<text x="' + fc(gx - 4) + '" y="' + fc(barTop - 12) + '" font-size="13" font-weight="600" fill="#334155">region</text>');
    let ly = barTop;
    lineageRegionLegendItems(opts.regionColouring).forEach(it => {
      parts.push('<rect x="' + fc(gx) + '" y="' + fc(ly) + '" width="18" height="18" rx="3" fill="' + xmlEscape(it.color || '#94a3b8') + '" stroke="#9aa5b1" stroke-width="1"/>');
      parts.push('<text x="' + fc(gx + 24) + '" y="' + fc(ly + 13) + '" font-size="12" fill="#334155">' + xmlEscape(String(it.label || it.id)) + '</text>');
      ly += 26;
    });
  } else {
    parts.push('<defs><linearGradient id="genGrad" x1="0" y1="0" x2="0" y2="1">');
    for (let i = 0; i <= 24; i++) parts.push('<stop offset="' + (i / 24 * 100).toFixed(1) + '%" stop-color="' + generationColor(1 - i / 24) + '"/>');
    parts.push('</linearGradient></defs>');
    parts.push('<text x="' + fc(gx - 4) + '" y="' + fc(barTop - 12) + '" font-size="13" font-weight="600" fill="#334155">generation</text>');
    parts.push('<rect x="' + fc(gx) + '" y="' + fc(barTop) + '" width="' + barW + '" height="' + fc(barH) + '" rx="4" fill="url(#genGrad)" stroke="#9aa5b1" stroke-width="1"/>');
    parts.push('<text x="' + fc(gx + barW + 8) + '" y="' + fc(barTop + 10) + '" font-size="12" fill="#5d6b7a">' + Math.round(layout.gmax) + '</text>');
    parts.push('<text x="' + fc(gx + barW + 8) + '" y="' + fc(barTop + barH + 4) + '" font-size="12" fill="#5d6b7a">' + Math.round(layout.gmin) + '</text>');
  }
  parts.push('</svg>');
  return new Blob([parts.join('\n')], { type: 'image/svg+xml' });
}
function composeLineageCanvas(layout, opts) {
  opts = opts || {};
  const lw = 1100, lh = 460, scale = 2;
  const temp = document.createElement('canvas');
  temp.width = lw * scale; temp.height = lh * scale;
  const ctx = temp.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawLineageCore(ctx, lw, lh, layout, { title: opts.title || '', legend: true, background: '#ffffff', colourMode: opts.colourMode, regionColouring: opts.regionColouring });
  return temp;
}
async function exportLineagePNG(layout, opts, filenameBase) {
  const canvas = composeLineageCanvas(layout, opts);
  const blob = await canvasToBlobPromise(canvas, 'image/png');
  downloadBlob(blob, sanitizeExportBase(filenameBase) + '.png');
  return blob;
}
async function exportLineageTIFF(layout, opts, filenameBase) {
  const canvas = composeLineageCanvas(layout, opts);
  const pngBlob = await canvasToBlobPromise(canvas, 'image/png');
  const dataUrl = await blobToDataURL(pngBlob);
  const res = await fetch('/api/export/tiff', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ png: dataUrl })
  });
  if (!res.ok) {
    let txt = '';
    try { txt = await res.text(); } catch (e) { /* ignore */ }
    let serverMsg = txt;
    try { const parsed = JSON.parse(txt); if (parsed && parsed.error) serverMsg = String(parsed.error); } catch (e) { /* not JSON */ }
    throw new Error('TIFF export failed (HTTP ' + res.status + ')' + (serverMsg ? ': ' + serverMsg : ''));
  }
  const blob = await res.blob();
  downloadBlob(blob, sanitizeExportBase(filenameBase) + '.tiff');
  return blob;
}
function lineageCSV(layout) {
  const lines = ['id,parent,founder_id,generation,t_birth_h,t_end_h,fate'];
  const fateName = ['alive', 'division', 'death'];
  (layout.original || layout.all).slice().sort((a, b) => (a.founder - b.founder) || (a.tb - b.tb) || (a.id - b.id)).forEach(n => {
    lines.push([n.id, n.parent, n.founder, n.gen,
                String(Math.round(n.tb * 1e5) / 1e5), String(Math.round(n.te * 1e5) / 1e5),
                fateName[n.fate] || 'alive'].join(','));
  });
  return lines.join('\n') + '\n';
}

/* ---------- generation overlay curves (counts per generation over time) ---------- */
function hexToRgbColor(hex) {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function genOverlayColor(baseColor, gen, maxGen) {
  const rgb = hexToRgbColor(baseColor) || [31, 119, 180];
  const f = maxGen > 1 ? clamp(((Number(gen) - 1) / (maxGen - 1)) * 0.88, 0, 0.9) : 0;
  const r = Math.round(rgb[0] + (255 - rgb[0]) * f);
  const g = Math.round(rgb[1] + (255 - rgb[1]) * f);
  const b = Math.round(rgb[2] + (255 - rgb[2]) * f);
  return 'rgba(' + r + ',' + g + ',' + b + ',0.45)';
}
/* Cell count per generation over the supplied (ascending) time points.
   Representative divCV=0 lineages (one daughter per division, cellsRepresented
   folded) are weighted by 2^(gen-1) so generation counts match the real cells. */
function lineageGenerationSeries(data, times) {
  const nodes = (data && Array.isArray(data.nodes)) ? data.nodes : [];
  const nT = times.length;
  if (!nodes.length || !nT) return { gens: [], curves: new Map(), weighted: false, maxGen: 0 };
  const ids = new Set();
  nodes.forEach(n => ids.add(Number(n[0])));
  const childCount = new Map();
  nodes.forEach(n => {
    const id = Number(n[0]), p = Number(n[1] || 0);
    if (p && p !== id && ids.has(p)) childCount.set(p, (childCount.get(p) || 0) + 1);
  });
  // Only folded representative lineages (divCV=0 imports) store one daughter per
  // division for every division node. A normal event/snapshot lineage can have a
  // few division nodes with one recorded child (e.g. a daughter alive at the end),
  // so never trigger exponential weighting from a single such node.
  const divNodes = nodes.filter(n => Number(n[6]) === 1);
  const weighted = divNodes.length > 0 && divNodes.every(n => (childCount.get(Number(n[0])) || 0) === 1);
  const genSet = new Set();
  nodes.forEach(n => genSet.add(Number(n[3])));
  const gens = Array.from(genSet).sort((a, b) => a - b);
  const diffs = new Map();
  gens.forEach(g => diffs.set(g, new Float64Array(nT + 1)));
  const lowerBound = (arr, x) => { let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; } return lo; };
  nodes.forEach(n => {
    const g = Number(n[3]);
    const arr = diffs.get(g);
    if (!arr) return;
    const w = weighted ? Math.pow(2, Math.max(0, g - 1)) : 1;
    const tb = Number(n[4] || 0), te = Number(n[5] || 0);
    const i0 = lowerBound(times, tb - 1e-9);
    const i1 = lowerBound(times, te - 1e-9);
    if (i0 < nT && i1 > i0) {
      arr[i0] += w;
      arr[Math.min(i1, nT)] -= w;
    }
  });
  const curves = new Map();
  let maxGen = 0;
  gens.forEach(g => {
    const arr = diffs.get(g);
    const out = new Array(nT);
    let acc = 0;
    for (let i = 0; i < nT; i++) { acc += arr[i]; out[i] = acc; }
    if (acc > 0 || out.some(v => v > 0)) maxGen = Math.max(maxGen, g);
    curves.set(g, out);
  });
  if (!maxGen) maxGen = gens[gens.length - 1] || 0;
  return { gens: gens, curves: curves, weighted: weighted, maxGen: maxGen };
}
/* Build overlay series array for a base series on a chart.
   showGen: 'all' | 'g<N>' ; baseColor hex; factor normalization multiplier. */
function buildGenOverlaysFor(baseLabel, baseColor, data, times, values, showGen, maxGen, factor) {
  const out = [];
  if (!data || !(showGen && showGen !== 'off') || !times.length) return out;
  const gs = lineageGenerationSeries(data, times);
  if (!gs.gens.length) return out;
  const mg = Math.max(maxGen || gs.maxGen || 1, 1);
  let chosen;
  if (showGen === 'all') chosen = gs.gens;
  else { const m = /^g(\d+)$/.exec(showGen); const want = m ? Number(m[1]) : NaN; chosen = gs.gens.filter(g => g === want); }
  chosen.forEach(g => {
    const counts = gs.curves.get(g);
    const pts = [];
    for (let i = 0; i < times.length; i++) {
      const v = counts[i] * (factor || 1);
      if (Number.isFinite(times[i]) && Number.isFinite(v)) pts.push([times[i], v]);
    }
    out.push({ label: baseLabel + ' · gen ' + g, color: genOverlayColor(baseColor, g, mg), points: pts, visible: true, overlay: true });
  });
  return out;
}
/* Draw a lineage tree on a page canvas (CSS-sized, DPR-aware like drawChart). */
function drawLineageOnPage(canvas, layout) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.round(canvas.clientWidth || canvas.width || 1100);
  const cssH = Math.round(canvas.clientHeight || canvas.height || 460);
  if (canvas.width !== cssW * dpr) canvas.width = cssW * dpr;
  if (canvas.height !== cssH * dpr) canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  const hoverT = (arguments.length > 2) ? arguments[2] : null;
  canvas._lineageLayout = layout;
  const _lc = canvas._lineageColour || {};
  canvas._lineageGeom = drawLineageCore(ctx, cssW, cssH, layout,
    { title: '', legend: false, background: '#ffffff', hoverT: hoverT, view: canvas._lineageView || null,
      colourMode: _lc.colourMode || 'generation', regionColouring: _lc.regionColouring || null });
  canvas._lineageGeom.cssW = cssW; canvas._lineageGeom.cssH = cssH;
}
/* Populate a founder selector from lineage data. */
function lineageFounderOptionsHTML(data) {
  const counts = new Map();
  (data.nodes || []).forEach(n => { const f = Number(n[2]); counts.set(f, (counts.get(f) || 0) + 1); });
  const ids = Array.from(counts.keys()).sort((a, b) => a - b);
  return '<option value="all">All founders (' + ids.length + ' lineages)</option>' +
    ids.map(f => '<option value="' + f + '">Founder ' + f + ' (' + counts.get(f) + ' cells)</option>').join('');
}
/* Result-view collapsible tray helpers (Lineage tree / Cell cycle analysis). */
function setResultTrayUnavailable(cardSel, bodySel, reasonSel, reason) {
  const card = $(cardSel), body = $(bodySel), reasonEl = $(reasonSel);
  if (card) {
    if ('open' in card) card.open = false;
    card.classList.remove('hidden-section');
    card.classList.add('result-tray-unavailable');
  }
  if (body) body.classList.add('hidden-section');
  if (reasonEl) {
    reasonEl.textContent = reason || 'Data is not available for this run.';
    reasonEl.classList.remove('hidden-section');
  }
}
function setResultTrayAvailable(cardSel, bodySel, reasonSel) {
  const card = $(cardSel), body = $(bodySel), reasonEl = $(reasonSel);
  if (card) {
    card.classList.remove('hidden-section', 'result-tray-unavailable');
    if ('open' in card) card.open = true;
  }
  if (body) body.classList.remove('hidden-section');
  if (reasonEl) {
    reasonEl.textContent = '';
    reasonEl.classList.add('hidden-section');
  }
}

/* Wire a lineage tree card. cfg: {canvasSel, founderSel, infoSel, legendSel, statusEl, prefix/slug getter, founderMin/Max els}. */
function wireLineageUI(cfg) {
  let data = null, layout = null, slug = '';
  let colourMode = 'generation', regionColouring = null, regionSig = '', regionFetchSeq = 0;
  let outsideRegionOpacity = 0.08;
  try {
    const _rawOp = localStorage.getItem('bcellapp.lineageOutsideOpacity');
    if (_rawOp !== null && _rawOp !== '') {
      const _op = Number(_rawOp);
      if (Number.isFinite(_op) && _op >= 0 && _op <= 1) outsideRegionOpacity = _op;
    }
  } catch (e) { /* ignore */ }
  const statusEl = $(cfg.statusSel);
  const colourSel = cfg.colourSel ? $(cfg.colourSel) : null;
  const regionLegendEl = cfg.regionLegendSel ? $(cfg.regionLegendSel) : null;
  /* ---- resizable tree height (numeric input + draggable corner handle, persisted) ---- */
  const HEIGHT_KEY = 'bcellapp.lineageHeight';
  const HEIGHT_MIN = 200, HEIGHT_MAX = 1600, HEIGHT_DEFAULT = 460;
  function storedLineageHeight() {
    try {
      const v = Number(localStorage.getItem(HEIGHT_KEY));
      return (Number.isFinite(v) && v >= HEIGHT_MIN && v <= HEIGHT_MAX) ? v : null;
    } catch (e) { return null; }
  }
  function saveLineageHeight(v) { try { localStorage.setItem(HEIGHT_KEY, String(Math.round(v))); } catch (e) { /* ignore */ } }
  const resizeCanvas = $(cfg.canvasSel);
  const heightInput = cfg.heightSel ? $(cfg.heightSel) : null;
  const resizeHandle = cfg.handleSel ? $(cfg.handleSel) : null;
  function currentTreeHeight() {
    const c = $(cfg.canvasSel);
    if (!c) return HEIGHT_DEFAULT;
    const r = c.getBoundingClientRect();
    return r.height > 0 ? r.height : (parseFloat(c.style.height) || HEIGHT_DEFAULT);
  }
  function setTreeHeight(v, persist) {
    const c = $(cfg.canvasSel);
    if (!c) return;
    const val = clamp(Math.round(Number(v)), HEIGHT_MIN, HEIGHT_MAX);
    c.style.height = val + 'px';
    if (heightInput) heightInput.value = String(val);
    if (persist) saveLineageHeight(val);
    redraw();
  }
  const storedH = storedLineageHeight();
  if (resizeCanvas && storedH) resizeCanvas.style.height = storedH + 'px';
  if (heightInput) {
    const h0 = currentTreeHeight();
    if (h0 > 0) heightInput.value = String(Math.round(h0));
    heightInput.addEventListener('change', () => {
      const v = parseFloat(heightInput.value);
      if (Number.isFinite(v)) setTreeHeight(v, true);
      else heightInput.value = String(Math.round(currentTreeHeight()));
    });
  }
  if (resizeHandle && resizeCanvas) {
    let drag = null;
    const onMove = e => {
      if (!drag) return;
      const nh = clamp(drag.startH + (e.clientY - drag.startY), HEIGHT_MIN, HEIGHT_MAX);
      resizeCanvas.style.height = nh + 'px';
      if (heightInput) heightInput.value = String(Math.round(nh));
      redraw();
    };
    const endDrag = e => {
      if (!drag) return;
      drag = null;
      try { if (e && e.pointerId !== undefined) resizeHandle.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      const cur = clamp(Math.round(currentTreeHeight()), HEIGHT_MIN, HEIGHT_MAX);
      if (heightInput) heightInput.value = String(cur);
      saveLineageHeight(cur);
      redraw();
    };
    resizeHandle.addEventListener('pointerdown', e => {
      e.preventDefault();
      drag = { startY: e.clientY, startH: currentTreeHeight() };
      try { resizeHandle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
    });
    resizeHandle.addEventListener('dblclick', () => {
      try { localStorage.removeItem(HEIGHT_KEY); } catch (e) { /* ignore */ }
      const c = $(cfg.canvasSel);
      if (c) c.style.height = '';
      if (heightInput) heightInput.value = String(Math.round(currentTreeHeight()));
      redraw();
    });
  }
  function infoText() {
    if (!data || !layout) return '';
    const note = data.has_snapshots || data.source === 'cell_events'
      ? '' : ' — alive cells not included (events only)';
    const mirror = layout.clones > 0 ? ' · divCV=0 representative lineage mirrored to both daughters' : '';
    return layout.nNodes + ' cells · ' + layout.leaves + ' leaves · generations ' + Math.round(layout.gmin) + '–' + Math.round(layout.gmax) +
      ' · ' + ((layout.founder === null) ? (layout.nFounders + ' founder lineages') : ('founder ' + layout.founder)) +
      ' · ordered by max generation reached (shallow top → deep bottom) · scroll to zoom, drag to pan, double-click to reset' + mirror + note;
  }
  function availableLineageRegions() {
    if (!cfg.getRegions) return [];
    try { return (cfg.getRegions() || []).filter(r => r && r.spec); } catch (e) { return []; }
  }
  function lineageRegionSig(regs) {
    return JSON.stringify((regs || []).map(r => [String(r.id), r.label || '', r.color || '', r.spec || null]));
  }
  function syncColourSelect(regs) {
    if (!colourSel) return;
    const opts = '<option value="generation">Generation</option>' +
      (regs.length ? '<option value="region">Regions' + (regs.length <= 4 ? ' (' + regs.map(r => esc(r.label)).join(', ') + ')' : '') + '</option>' : '');
    colourSel.innerHTML = opts;
    if (colourMode === 'region' && !regs.length) colourMode = 'generation';
    colourSel.value = colourMode;
  }
  async function loadRegionColouring() {
    const regs = availableLineageRegions();
    if (!regs.length) {
      colourMode = 'generation';
      regionColouring = null;
      regionSig = '';
      syncColourSelect(regs);
      redraw();
      return;
    }
    const sig = lineageRegionSig(regs);
    if (regionColouring && regionSig === sig) { redraw(); return; }
    if (!cfg.fetchRegionAssignments) {
      setStatus(statusEl, 'Region colouring is not available on this page.', 'info');
      colourMode = 'generation'; syncColourSelect(regs); redraw(); return;
    }
    const seq = ++regionFetchSeq;
    setStatus(statusEl, 'Mapping lineage cells to regions…', 'info');
    try {
      const res = await cfg.fetchRegionAssignments(regs);
      if (seq !== regionFetchSeq) return;
      if (!res || !res.available) {
        setStatus(statusEl, (res && res.reason) || 'Region colouring is unavailable for this run.', 'info');
        colourMode = 'generation'; regionColouring = null; regionSig = ''; syncColourSelect(regs); redraw();
        return;
      }
      const assignment = {};
      Object.keys(res.cells || {}).forEach(id => {
        const rec = res.cells[id];
        assignment[String(id)] = rec && rec.region !== null && rec.region !== undefined ? String(rec.region) : null;
      });
      const colors = {};
      const legend = regs.map(r => {
        const col = r.color || '#4c78a8';
        colors[String(r.id)] = col;
        return { id: String(r.id), label: r.label || ('R' + r.id), color: col };
      });
      regionColouring = { assignment: assignment, colors: colors, fallback: lineageRegionOutsideColor(outsideRegionOpacity), legend: legend };
      regionSig = sig;
      setStatus(statusEl, '', '');
      redraw();
    } catch (err) {
      if (seq !== regionFetchSeq) return;
      setStatus(statusEl, 'Could not map lineage cells to regions: ' + (err && err.message ? err.message : err), 'error');
      colourMode = 'generation'; regionColouring = null; regionSig = ''; syncColourSelect(regs); redraw();
    }
  }
  function refreshRegions() {
    const regs = availableLineageRegions();
    const sig = lineageRegionSig(regs);
    syncColourSelect(regs);
    if (sig !== regionSig) { regionColouring = null; regionSig = ''; }
    if (colourMode === 'region' && regs.length) return loadRegionColouring();
    redraw();
    return Promise.resolve();
  }
  function redraw() {
    const canvas = $(cfg.canvasSel);
    if (!canvas || !layout) return;
    const isRegion = colourMode === 'region' && !!regionColouring;
    if (isRegion) regionColouring.fallback = lineageRegionOutsideColor(outsideRegionOpacity);
    canvas._lineageColour = isRegion ? { colourMode: 'region', regionColouring: regionColouring } : { colourMode: 'generation', regionColouring: null };
    drawLineageOnPage(canvas, layout, cfg.getHoverT ? cfg.getHoverT() : null);
    const legend = $(cfg.legendSel);
    if (legend) legend.classList.toggle('hidden-section', !layout.nNodes || isRegion);
    if (regionLegendEl) {
      regionLegendEl.classList.toggle('hidden-section', !layout.nNodes || !isRegion);
      if (layout.nNodes && isRegion) {
        const items = (regionColouring.legend || []);
        const sig = items.map(it => String(it.id) + '|' + String(it.label || '') + '|' + String(it.color || '')).join('||');
        const pct = Math.round(outsideRegionOpacity * 100);
        if (regionLegendEl.dataset.legendSig !== sig) {
          regionLegendEl.innerHTML = items.map(it =>
            '<span class="lineage-region-item"><span class="lineage-region-swatch" style="background:' + esc(it.color) + '"></span>' + esc(it.label || it.id) + '</span>').join('') +
            '<span class="lineage-region-item lineage-outside-item"><span class="lineage-region-swatch lineage-outside-swatch" style="background:' + esc(regionColouring.fallback) + '"></span>Outside regions' +
            '<input type="range" class="lineage-opacity-slider" min="0" max="100" step="1" value="' + pct + '" aria-label="Outside-region opacity" title="Outside-region opacity">' +
            '<span class="lineage-opacity-value">' + pct + '%</span></span>';
          regionLegendEl.dataset.legendSig = sig;
        }
        const sw = regionLegendEl.querySelector('.lineage-outside-swatch');
        if (sw) sw.style.background = regionColouring.fallback;
        const slider = regionLegendEl.querySelector('.lineage-opacity-slider');
        if (slider && document.activeElement !== slider) slider.value = String(pct);
        const valEl = regionLegendEl.querySelector('.lineage-opacity-value');
        if (valEl) valEl.textContent = pct + '%';
      }
    }
    if (paletteSel) paletteSel.disabled = isRegion;
    refreshGenerationGradients();
    const mn = $(cfg.minSel), mx = $(cfg.maxSel);
    if (mn) mn.textContent = 'generation ' + Math.round(layout.gmin || 0);
    if (mx) mx.textContent = 'generation ' + Math.round(layout.gmax || 0);
    const info = $(cfg.infoSel);
    if (info) info.textContent = infoText();
  }
  function fullViewNow() {
    if (!layout) return { t0: 0, t1: 1, y0: 0, y1: 1 };
    return lineageFullView(layout);
  }
  function resetView() {
    const c = $(cfg.canvasSel);
    if (!c) return;
    c._lineageView = null;
    redraw();
  }
  /* ---- generation colour palette selector ---- */
  const paletteSel = cfg.paletteSel ? $(cfg.paletteSel) : null;
  if (paletteSel) {
    populateGenPaletteSelect(paletteSel);
    paletteSel.addEventListener('change', () => setGenerationPalette(paletteSel.value));
  }
  if (colourSel) {
    colourSel.addEventListener('change', () => {
      colourMode = colourSel.value === 'region' ? 'region' : 'generation';
      if (colourMode === 'region') loadRegionColouring();
      else { setStatus(statusEl, '', ''); redraw(); }
    });
  }
  if (regionLegendEl) {
    const onOutsideOpacityInput = e => {
      const inp = e.target && e.target.closest ? e.target.closest('.lineage-opacity-slider') : null;
      if (!inp) return;
      const v = parseFloat(inp.value) / 100;
      if (!Number.isFinite(v)) return;
      outsideRegionOpacity = clamp(v, 0, 1);
      try { localStorage.setItem('bcellapp.lineageOutsideOpacity', String(outsideRegionOpacity)); } catch (err) { /* ignore */ }
      if (regionColouring) regionColouring.fallback = lineageRegionOutsideColor(outsideRegionOpacity);
      if (layout) redraw();
    };
    regionLegendEl.addEventListener('input', onOutsideOpacityInput);
    regionLegendEl.addEventListener('change', onOutsideOpacityInput);
  }
  refreshGenerationGradients();
  /* ---- interactive zoom (wheel) and pan (drag) on the tree canvas ---- */
  const resetViewBtn = cfg.resetViewSel ? $(cfg.resetViewSel) : null;
  if (resetViewBtn) resetViewBtn.addEventListener('click', resetView);
  const zoomCanvas = $(cfg.canvasSel);
  if (zoomCanvas) {
    zoomCanvas._lineageRedraw = redraw;
    zoomCanvas.style.touchAction = 'none';
    zoomCanvas.title = 'Scroll to zoom, drag to pan, double-click to reset zoom';
    let pan = null;
    zoomCanvas.addEventListener('pointerdown', e => {
      if (!layout || (e.button !== undefined && e.button !== 0)) return;
      const g = zoomCanvas._lineageGeom;
      if (!g) return;
      pan = { id: e.pointerId, x: e.clientX, y: e.clientY, view: Object.assign({}, g.view || fullViewNow()) };
      zoomCanvas._lineageDragging = true;
      zoomCanvas.classList.add('lineage-dragging');
      try { zoomCanvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    });
    zoomCanvas.addEventListener('pointermove', e => {
      if (!pan || e.pointerId !== pan.id) return;
      const g = zoomCanvas._lineageGeom;
      if (!g) return;
      const rect = zoomCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dx = (e.clientX - pan.x) * (g.cssW / rect.width);
      const dy = (e.clientY - pan.y) * (g.cssH / rect.height);
      const tspan = pan.view.t1 - pan.view.t0, yspan = pan.view.y1 - pan.view.y0;
      const shiftT = (dx / g.plotW) * tspan, shiftY = (dy / g.plotH) * yspan;
      const v = {
        t0: pan.view.t0 - shiftT, t1: pan.view.t1 - shiftT,
        y0: pan.view.y0 - shiftY, y1: pan.view.y1 - shiftY
      };
      zoomCanvas._lineageView = clampLineageView(v, fullViewNow());
      redraw();
    });
    const endPan = e => {
      if (!pan) return;
      const id = pan.id;
      pan = null;
      zoomCanvas._lineageDragging = false;
      zoomCanvas.classList.remove('lineage-dragging');
      try { zoomCanvas.releasePointerCapture(id); } catch (err) { /* ignore */ }
    };
    zoomCanvas.addEventListener('pointerup', endPan);
    zoomCanvas.addEventListener('pointercancel', endPan);
    zoomCanvas.addEventListener('wheel', e => {
      if (!layout) return;
      const g = zoomCanvas._lineageGeom;
      if (!g) return;
      const rect = zoomCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = (e.clientX - rect.left) * (g.cssW / rect.width);
      const py = (e.clientY - rect.top) * (g.cssH / rect.height);
      if (px < g.padL || px > g.padL + g.plotW || py < g.padT || py > g.padT + g.plotH) return;
      e.preventDefault();
      const full = fullViewNow();
      const cur = clampLineageView(g.view || full, full);
      const fx = clamp((px - g.padL) / Math.max(1e-9, g.plotW), 0, 1);
      const fy = clamp((py - g.padT) / Math.max(1e-9, g.plotH), 0, 1);
      const tx = cur.t0 + fx * (cur.t1 - cur.t0);
      const ty = cur.y0 + fy * (cur.y1 - cur.y0);
      const factor = Math.exp(clamp(e.deltaY, -400, 400) * 0.0016);
      const fullTSpan = full.t1 - full.t0, fullYSpan = full.y1 - full.y0;
      const nt = Math.min(fullTSpan, (cur.t1 - cur.t0) * factor);
      const ny = Math.min(fullYSpan, (cur.y1 - cur.y0) * factor);
      const t0 = nt >= fullTSpan - 1e-9 ? full.t0 : tx - fx * nt;
      const y0 = ny >= fullYSpan - 1e-9 ? full.y0 : ty - fy * ny;
      zoomCanvas._lineageView = clampLineageView({ t0: t0, t1: t0 + nt, y0: y0, y1: y0 + ny }, full);
      redraw();
    }, { passive: false });
    zoomCanvas.addEventListener('dblclick', () => resetView());
  }
  function rebuild() {
    if (!data) return;
    const c = $(cfg.canvasSel);
    if (c) c._lineageView = null;
    const fsel = $(cfg.founderSel);
    layout = buildLineageLayout(data, fsel ? fsel.value : 'all');
    redraw();
  }
  async function load(newSlug) {
    slug = newSlug || '';
    data = null; layout = null;
    colourMode = 'generation'; regionColouring = null; regionSig = ''; regionFetchSeq++;
    if (colourSel) colourSel.value = 'generation';
    if (regionLegendEl) regionLegendEl.classList.add('hidden-section');
    const info = $(cfg.infoSel);
    const legend = $(cfg.legendSel);
    if (info) info.textContent = slug ? 'Loading lineage data…' : '';
    if (legend) legend.classList.add('hidden-section');
    if (!slug) return;
    try {
      data = await fetchLineage(slug);
    } catch (err) {
      data = null;
      setStatus(statusEl, 'No lineage data for this run (' + (err && err.message ? err.message : 'unavailable') + ')', 'info');
      if (info) info.textContent = '';
      const canvas = $(cfg.canvasSel);
      if (canvas) { const c2 = canvas.getContext('2d'); if (c2) { c2.setTransform(1,0,0,1,0,0); c2.clearRect(0,0,canvas.width,canvas.height); } }
      return;
    }
    setStatus(statusEl, '', '');
    const fsel = $(cfg.founderSel);
    if (fsel) fsel.innerHTML = lineageFounderOptionsHTML(data);
    rebuild();
    if (cfg.onData) { try { cfg.onData(data); } catch (e) { /* ignore */ } }
    return data;
  }
  const fsel = $(cfg.founderSel);
  if (fsel) fsel.addEventListener('change', () => { if (optsHasLayout()) rebuild(); });
  function optsHasLayout() { return !!data; }
  function exportName(ext) {
    const regionTag = colourMode === 'region' && regionColouring ? '-regions' : '';
    return sanitizeExportBase(slug) + '-lineage' + (layout && layout.founder !== null ? '-founder' + layout.founder : '') + regionTag + '.' + ext;
  }
  function titleText() {
    const metaTitle = (cfg.getTitle ? cfg.getTitle() : '') || slug;
    const scope = (layout && layout.founder !== null) ? (' — founder ' + layout.founder) : ' — all founders';
    return metaTitle + scope + ' — lineage tree by ' + (colourMode === 'region' && regionColouring ? 'region' : 'generation');
  }
  function lineageExportOpts(extra) {
    const isRegion = colourMode === 'region' && !!regionColouring;
    return Object.assign({
      title: titleText(),
      colourMode: isRegion ? 'region' : 'generation',
      regionColouring: isRegion ? regionColouring : null
    }, extra || {});
  }
  function needLayout() {
    if (!layout || !layout.nNodes) { setStatus(statusEl, 'No lineage data to export for this run.', 'error'); return false; }
    return true;
  }
  const csvBtn = $(cfg.csvSel);
  if (csvBtn) csvBtn.addEventListener('click', () => {
    if (!needLayout()) return;
    const name = exportName('csv');
    downloadBlob(new Blob([lineageCSV(layout)], { type: 'text/csv;charset=utf-8' }), name);
    setStatus(statusEl, 'Exported CSV: ' + name, 'success');
  });
  const pngBtn = $(cfg.pngSel);
  if (pngBtn) pngBtn.addEventListener('click', async () => {
    if (!needLayout()) return;
    try {
      const name = exportName('png');
      await exportLineagePNG(layout, lineageExportOpts(), name.replace(/\.png$/, ''));
      setStatus(statusEl, 'Exported PNG: ' + name, 'success');
    } catch (err) { setStatus(statusEl, 'PNG export failed: ' + err.message, 'error'); }
  });
  const tiffBtn = $(cfg.tiffSel);
  if (tiffBtn) tiffBtn.addEventListener('click', async () => {
    if (!needLayout()) return;
    try {
      const name = exportName('tiff');
      await exportLineageTIFF(layout, lineageExportOpts(), name.replace(/\.tiff$/, ''));
      setStatus(statusEl, 'Exported TIFF: ' + name, 'success');
    } catch (err) { setStatus(statusEl, 'TIFF export failed: ' + err.message, 'error'); }
  });
  const svgBtn = $(cfg.svgSel);
  if (svgBtn) svgBtn.addEventListener('click', () => {
    if (!needLayout()) return;
    try {
      const name = exportName('svg');
      downloadBlob(lineageToSVG(layout, lineageExportOpts({ width: 1100, height: 460 })), name);
      setStatus(statusEl, 'Exported SVG: ' + name, 'success');
    } catch (err) { setStatus(statusEl, 'SVG export failed: ' + err.message, 'error'); }
  });
  return { load: load, redraw: redraw, refreshRegions: refreshRegions, getData: () => data, getLayout: () => layout };
}

/* ---------- region comparison (violin / box plots with individual cell dots, statistics, exports) ---------- */
const REGION_COLORS = ['#e45756', '#4c78a8', '#54a24b', '#f58518', '#b279a2', '#72b7b2', '#9d755d', '#eeca3b'];
function regionQuantile(sorted, q) {
  const n = sorted.length;
  if (!n) return NaN;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function regionNormalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-z * z / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
function regionLgamma(z) {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - regionLgamma(1 - z);
  const coef = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  z -= 1;
  let x = coef[0];
  for (let i = 1; i < 9; i++) x += coef[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}
function regionGammaQ(a, x) {
  if (!(x > 0)) return 1;
  const logPref = -x + a * Math.log(x) - regionLgamma(a);
  if (x < a + 1) {
    let ap = a, sum = 1 / a, del = sum;
    for (let n = 1; n < 300; n++) { ap += 1; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-13) break; }
    return clamp(1 - sum * Math.exp(logPref), 0, 1);
  }
  let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
  for (let i = 1; i < 300; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c; h *= del;
    if (Math.abs(del - 1) < 1e-13) break;
  }
  return clamp(h * Math.exp(logPref), 0, 1);
}
function regionRanks(vals) {
  const n = vals.length;
  const idx = vals.map((v, i) => i).sort((a, b) => vals[a] - vals[b]);
  const ranks = new Array(n);
  let tieSum = 0, i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && vals[idx[j + 1]] === vals[idx[i]]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = r;
    const t = j - i + 1;
    if (t > 1) tieSum += t * t * t - t;
    i = j + 1;
  }
  return { ranks, tieSum };
}
function regionMannWhitney(a, b) {
  const n1 = a.length, n2 = b.length;
  if (!n1 || !n2) return null;
  const { ranks, tieSum } = regionRanks(a.concat(b));
  let R1 = 0;
  for (let i = 0; i < n1; i++) R1 += ranks[i];
  const U1 = R1 - n1 * (n1 + 1) / 2;
  const U2 = n1 * n2 - U1;
  const meanU = n1 * n2 / 2;
  const N = n1 + n2;
  const varU = n1 * n2 / 12 * ((N + 1) - tieSum / (N * (N - 1)));
  let p = 1, z = 0;
  if (varU > 0) {
    z = Math.max(0, (Math.abs(U1 - meanU) - 0.5) / Math.sqrt(varU));
    p = 2 * (1 - regionNormalCdf(z));
  }
  const r = 1 - 2 * U1 / (n1 * n2);
  return { U1, U2, U: Math.min(U1, U2), z, p: clamp(p, 0, 1), r };
}
function regionKruskalWallis(groups) {
  const flat = [];
  groups.forEach(g => g.forEach(v => flat.push(v)));
  if (flat.length < 2 || groups.length < 2) return null;
  const { ranks, tieSum } = regionRanks(flat);
  const N = flat.length;
  let off = 0, sum = 0;
  groups.forEach(g => {
    let R = 0;
    for (let i = 0; i < g.length; i++) R += ranks[off + i];
    off += g.length;
    if (g.length) sum += R * R / g.length;
  });
  let H = 12 / (N * (N + 1)) * sum - 3 * (N + 1);
  const tieCorr = 1 - tieSum / (N * N * N - N);
  if (tieCorr > 0) H /= tieCorr;
  const df = groups.length - 1;
  return { H, df, p: regionGammaQ(df / 2, H / 2) };
}
function regionSummaries(rawGroups) {
  const groups = rawGroups.map(g => {
    const vals = (g.values || []).filter(Number.isFinite).slice().sort((a, b) => a - b);
    const n = vals.length;
    const sum = vals.reduce((a, b) => a + b, 0);
    const mean = n ? sum / n : NaN;
    const sd = n > 1 ? Math.sqrt(vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / (n - 1)) : (n === 1 ? 0 : NaN);
    return { label: g.label, color: g.color, values: vals, n, mean, sd,
             median: regionQuantile(vals, 0.5), q1: regionQuantile(vals, 0.25), q3: regionQuantile(vals, 0.75),
             min: n ? vals[0] : NaN, max: n ? vals[n - 1] : NaN };
  });
  const pairwise = [];
  for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
    if (groups[i].n && groups[j].n) {
      const mw = regionMannWhitney(groups[i].values, groups[j].values);
      if (mw) pairwise.push({ a: i, b: j, U: mw.U, U1: mw.U1, U2: mw.U2, p: mw.p, r: mw.r });
    }
  }
  const omnibus = groups.length > 2 ? regionKruskalWallis(groups.map(g => g.values)) : null;
  return { groups, pairwise, omnibus };
}
function regionJitter(gi, i) {
  let x = Math.imul(gi + 1, 374761393) + Math.imul(i + 1, 668265263);
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  x = x ^ (x >>> 16);
  return ((x >>> 0) / 4294967295) * 2 - 1;
}
function buildRegionPlotGeometry(W, H, rawGroups, opts) {
  opts = opts || {};
  const plotType = opts.plotType === 'box' ? 'box' : 'violin';
  const title = opts.title || '';
  const statsLines = Array.isArray(opts.statsLines) ? opts.statsLines : [];
  const padL = 70, padR = 18;
  const padT = title ? 56 : 24;
  const statsH = statsLines.length ? (statsLines.length * 16 + 10) : 0;
  const padB = 46 + statsH;
  const plotW = Math.max(10, W - padL - padR), plotH = Math.max(10, H - padT - padB);
  const groups = rawGroups.map(g => ({ label: g.label, color: g.color, values: (g.values || []).filter(Number.isFinite) }));
  let yMin = Infinity, yMax = -Infinity;
  groups.forEach(g => g.values.forEach(v => { if (v < yMin) yMin = v; if (v > yMax) yMax = v; }));
  if (!Number.isFinite(yMin)) { yMin = 0; yMax = 1; }
  if (yMin === yMax) { yMin -= 1; yMax += 1; }
  const yr = yMax - yMin; yMin -= yr * 0.08; yMax += yr * 0.08;
  const yTicks = niceTicks(yMin, yMax, 6);
  const Y = v => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  const k = Math.max(1, groups.length);
  const catW = plotW / k;
  const marks = groups.map((g, gi) => {
    const cx = padL + (gi + 0.5) * catW;
    const vals = g.values.slice().sort((a, b) => a - b);
    const n = vals.length;
    const dots = [];
    g.values.forEach((v, i) => {
      dots.push({ x: cx + regionJitter(gi, i) * catW * 0.30, y: Y(v), r: n > 1200 ? 1.6 : (n > 500 ? 2.0 : 2.5), v });
    });
    let violin = null, box = null;
    if (n >= 2) {
      const mean = vals.reduce((a, b) => a + b, 0) / n;
      const sd = Math.sqrt(vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / Math.max(1, n - 1));
      let h = 1.06 * sd * Math.pow(n, -0.2);
      if (!(h > 0)) h = Math.max((vals[n - 1] - vals[0]) * 0.15, 1e-9);
      const lo = vals[0] - 1.1 * h, hi = vals[n - 1] + 1.1 * h;
      const steps = 44, halfMax = catW * 0.36;
      const norm = 1 / (n * h * Math.sqrt(2 * Math.PI));
      const zs = [], dens = [];
      let dmax = 0;
      for (let s = 0; s <= steps; s++) {
        const z = lo + (hi - lo) * s / steps;
        let d = 0;
        for (let i = 0; i < n; i++) { const u = (z - vals[i]) / h; d += Math.exp(-0.5 * u * u); }
        d *= norm;
        zs.push(z); dens.push(d);
        if (d > dmax) dmax = d;
      }
      const pts = [];
      const py = z => clamp(Y(z), padT, padT + plotH);
      for (let s = 0; s <= steps; s++) pts.push([cx + (dmax > 0 ? dens[s] / dmax * halfMax : 0), py(zs[s])]);
      for (let s = steps; s >= 0; s--) pts.push([cx - (dmax > 0 ? dens[s] / dmax * halfMax : 0), py(zs[s])]);
      violin = { points: pts };
    }
    if (n >= 1) {
      const q1 = regionQuantile(vals, 0.25), med = regionQuantile(vals, 0.5), q3 = regionQuantile(vals, 0.75);
      const iqr = q3 - q1;
      const loF = q1 - 1.5 * iqr, hiF = q3 + 1.5 * iqr;
      let wLo = vals[0], wHi = vals[n - 1];
      for (let i = 0; i < n; i++) { if (vals[i] >= loF) { wLo = vals[i]; break; } }
      for (let i = n - 1; i >= 0; i--) { if (vals[i] <= hiF) { wHi = vals[i]; break; } }
      const bw = catW * 0.20;
      box = { cx: cx, bw: bw, yQ1: Y(q1), yQ3: Y(q3), yMed: Y(med), yLo: Y(wLo), yHi: Y(wHi) };
    }
    return { cx: cx, label: g.label, color: g.color, n: n, dots: dots, violin: violin, box: box };
  });
  return { W: W, H: H, padL: padL, padR: padR, padT: padT, padB: padB, plotW: plotW, plotH: plotH,
           yMin: yMin, yMax: yMax, yTicks: yTicks, catW: catW, marks: marks, plotType: plotType,
           title: title, statsLines: statsLines, statsH: statsH };
}
function regionExportGeometry(groups, opts) {
  opts = opts || {};
  const lines = Array.isArray(opts.statsLines) ? opts.statsLines : [];
  const W = 1100;
  const H = 430 + lines.length * 16 + (opts.title ? 16 : 0);
  return buildRegionPlotGeometry(W, H, groups, opts);
}
function drawRegionGeometryCanvas(ctx, geom) {
  const W = geom.W, H = geom.H;
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
  if (geom.title) {
    ctx.fillStyle = '#17202a'; ctx.font = '600 18px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(geom.title, 16, 28);
  }
  ctx.font = '12px sans-serif';
  geom.yTicks.forEach(ty => {
    const y = geom.padT + (1 - (ty - geom.yMin) / (geom.yMax - geom.yMin)) * geom.plotH;
    ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(geom.padL, y); ctx.lineTo(geom.padL + geom.plotW, y); ctx.stroke();
    ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(fmtTick(ty), geom.padL - 6, y);
  });
  ctx.strokeStyle = '#8a99aa'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(geom.padL, geom.padT); ctx.lineTo(geom.padL, geom.padT + geom.plotH); ctx.lineTo(geom.padL + geom.plotW, geom.padT + geom.plotH); ctx.stroke();
  geom.marks.forEach(m => {
    const col = m.color || '#4c78a8';
    if (geom.plotType === 'violin' && m.violin) {
      ctx.beginPath();
      m.violin.points.forEach((p, idx) => { if (idx === 0) ctx.moveTo(p[0], p[1]); else ctx.lineTo(p[0], p[1]); });
      ctx.closePath();
      ctx.fillStyle = col; ctx.globalAlpha = 0.22; ctx.fill(); ctx.globalAlpha = 1;
      ctx.strokeStyle = col; ctx.lineWidth = 1.4; ctx.stroke();
    }
    if (geom.plotType === 'box' && m.box) {
      const b = m.box;
      ctx.strokeStyle = col; ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(b.cx, b.yQ3); ctx.lineTo(b.cx, b.yHi);
      ctx.moveTo(b.cx, b.yQ1); ctx.lineTo(b.cx, b.yLo);
      ctx.moveTo(b.cx - b.bw * 0.5, b.yHi); ctx.lineTo(b.cx + b.bw * 0.5, b.yHi);
      ctx.moveTo(b.cx - b.bw * 0.5, b.yLo); ctx.lineTo(b.cx + b.bw * 0.5, b.yLo);
      ctx.stroke();
      ctx.fillStyle = col; ctx.globalAlpha = 0.20;
      ctx.fillRect(b.cx - b.bw, b.yQ3, b.bw * 2, Math.max(1, b.yQ1 - b.yQ3));
      ctx.globalAlpha = 1;
      ctx.strokeRect(b.cx - b.bw, b.yQ3, b.bw * 2, Math.max(1, b.yQ1 - b.yQ3));
      ctx.beginPath(); ctx.moveTo(b.cx - b.bw, b.yMed); ctx.lineTo(b.cx + b.bw, b.yMed); ctx.lineWidth = 2.6; ctx.stroke();
    }
    m.dots.forEach(d => {
      ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 6.2832);
      ctx.fillStyle = col; ctx.globalAlpha = 0.55; ctx.fill(); ctx.globalAlpha = 1;
      ctx.lineWidth = 0.5; ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.stroke();
    });
  });
  ctx.font = '12px sans-serif'; ctx.fillStyle = '#334155'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  geom.marks.forEach(m => {
    String(m.label).split('\n').forEach((ln, li) => ctx.fillText(ln, m.cx, geom.padT + geom.plotH + 8 + li * 14));
  });
  if (geom.statsLines.length) {
    ctx.font = '11.5px sans-serif'; ctx.fillStyle = '#334155'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    const y0 = geom.padT + geom.plotH + 46;
    geom.statsLines.forEach((ln, i) => ctx.fillText(ln, geom.padL, y0 + i * 15 + 8));
  }
}
function regionGeometryToSVG(geom) {
  const W = geom.W, H = geom.H;
  const fc = v => (Math.round(v * 100) / 100).toString();
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">',
    '<rect width="100%" height="100%" fill="#ffffff"/>'];
  if (geom.title) parts.push('<text x="16" y="28" font-size="18" font-weight="600" fill="#17202a">' + xmlEscape(geom.title) + '</text>');
  geom.yTicks.forEach(ty => {
    const y = geom.padT + (1 - (ty - geom.yMin) / (geom.yMax - geom.yMin)) * geom.plotH;
    parts.push('<line x1="' + fc(geom.padL) + '" y1="' + fc(y) + '" x2="' + fc(geom.padL + geom.plotW) + '" y2="' + fc(y) + '" stroke="#eef1f5" stroke-width="1"/>');
    parts.push('<text x="' + fc(geom.padL - 6) + '" y="' + fc(y + 4) + '" font-size="12" fill="#5d6b7a" text-anchor="end">' + xmlEscape(fmtTick(ty)) + '</text>');
  });
  parts.push('<path d="M ' + fc(geom.padL) + ' ' + fc(geom.padT) + ' L ' + fc(geom.padL) + ' ' + fc(geom.padT + geom.plotH) + ' L ' + fc(geom.padL + geom.plotW) + ' ' + fc(geom.padT + geom.plotH) + '" fill="none" stroke="#8a99aa" stroke-width="1"/>');
  geom.marks.forEach(m => {
    const col = xmlEscape(m.color || '#4c78a8');
    if (geom.plotType === 'violin' && m.violin) {
      parts.push('<polygon points="' + m.violin.points.map(p => fc(p[0]) + ',' + fc(p[1])).join(' ') + '" fill="' + col + '" fill-opacity="0.22" stroke="' + col + '" stroke-width="1.4"/>');
    }
    if (geom.plotType === 'box' && m.box) {
      const b = m.box;
      parts.push('<line x1="' + fc(b.cx) + '" y1="' + fc(b.yQ3) + '" x2="' + fc(b.cx) + '" y2="' + fc(b.yHi) + '" stroke="' + col + '" stroke-width="1.5"/>');
      parts.push('<line x1="' + fc(b.cx) + '" y1="' + fc(b.yQ1) + '" x2="' + fc(b.cx) + '" y2="' + fc(b.yLo) + '" stroke="' + col + '" stroke-width="1.5"/>');
      parts.push('<line x1="' + fc(b.cx - b.bw * 0.5) + '" y1="' + fc(b.yHi) + '" x2="' + fc(b.cx + b.bw * 0.5) + '" y2="' + fc(b.yHi) + '" stroke="' + col + '" stroke-width="1.5"/>');
      parts.push('<line x1="' + fc(b.cx - b.bw * 0.5) + '" y1="' + fc(b.yLo) + '" x2="' + fc(b.cx + b.bw * 0.5) + '" y2="' + fc(b.yLo) + '" stroke="' + col + '" stroke-width="1.5"/>');
      parts.push('<rect x="' + fc(b.cx - b.bw) + '" y="' + fc(b.yQ3) + '" width="' + fc(b.bw * 2) + '" height="' + fc(Math.max(1, b.yQ1 - b.yQ3)) + '" fill="' + col + '" fill-opacity="0.2" stroke="' + col + '" stroke-width="1.5"/>');
      parts.push('<line x1="' + fc(b.cx - b.bw) + '" y1="' + fc(b.yMed) + '" x2="' + fc(b.cx + b.bw) + '" y2="' + fc(b.yMed) + '" stroke="' + col + '" stroke-width="2.6"/>');
    }
  });
  geom.marks.forEach(m => {
    const col = xmlEscape(m.color || '#4c78a8');
    m.dots.forEach(d => parts.push('<circle cx="' + fc(d.x) + '" cy="' + fc(d.y) + '" r="' + fc(d.r) + '" fill="' + col + '" fill-opacity="0.55" stroke="#ffffff" stroke-opacity="0.7" stroke-width="0.5"/>'));
  });
  geom.marks.forEach(m => {
    String(m.label).split('\n').forEach((ln, li) => parts.push('<text x="' + fc(m.cx) + '" y="' + fc(geom.padT + geom.plotH + 20 + li * 14) + '" font-size="12" fill="#334155" text-anchor="middle">' + xmlEscape(ln) + '</text>'));
  });
  if (geom.statsLines.length) {
    const y0 = geom.padT + geom.plotH + 46;
    geom.statsLines.forEach((ln, i) => parts.push('<text x="' + fc(geom.padL) + '" y="' + fc(y0 + i * 15 + 8) + '" font-size="11.5" fill="#334155">' + xmlEscape(ln) + '</text>'));
  }
  parts.push('</svg>');
  return new Blob([parts.join('\n')], { type: 'image/svg+xml' });
}
function drawRegionChartPage(canvas, groups, opts) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.round(canvas.clientWidth || canvas.width || 1000);
  const cssH = Math.round(canvas.clientHeight || canvas.height || 460);
  if (canvas.width !== cssW * dpr) canvas.width = cssW * dpr;
  if (canvas.height !== cssH * dpr) canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const geom = buildRegionPlotGeometry(cssW, cssH, groups, opts || {});
  drawRegionGeometryCanvas(ctx, geom);
}
async function exportRegionPlotPNG(groups, opts, filenameBase) {
  const geom = regionExportGeometry(groups, opts);
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = geom.W * scale; canvas.height = geom.H * scale;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawRegionGeometryCanvas(ctx, geom);
  const blob = await canvasToBlobPromise(canvas, 'image/png');
  downloadBlob(blob, sanitizeExportBase(filenameBase) + '.png');
  return blob;
}
async function exportRegionPlotTIFF(groups, opts, filenameBase) {
  const geom = regionExportGeometry(groups, opts);
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = geom.W * scale; canvas.height = geom.H * scale;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawRegionGeometryCanvas(ctx, geom);
  const pngBlob = await canvasToBlobPromise(canvas, 'image/png');
  const dataUrl = await blobToDataURL(pngBlob);
  const res = await fetch('/api/export/tiff', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ png: dataUrl })
  });
  if (!res.ok) {
    let txt = '';
    try { txt = await res.text(); } catch (e) { /* ignore */ }
    let msg = txt;
    try { const parsed = JSON.parse(txt); if (parsed && parsed.error) msg = String(parsed.error); } catch (e) { /* not JSON */ }
    throw new Error('TIFF export failed (HTTP ' + res.status + ')' + (msg ? ': ' + msg : ''));
  }
  const blob = await res.blob();
  downloadBlob(blob, sanitizeExportBase(filenameBase) + '.tiff');
  return blob;
}

/* ---------- progress helpers (jobs) ---------- */
function stageLabel(stage) {
  if (!stage) return '—';
  const map = { queued: 'Queued', setup: 'Setup', screening: 'Screening', running: 'Running', importing: 'Importing', done: 'Done', failed: 'Failed', cancelled: 'Cancelled', canceled: 'Cancelled' };
  return map[String(stage).toLowerCase()] || String(stage);
}
function isTerminalStatus(status) {
  return ['done', 'completed', 'complete', 'failed', 'error', 'cancelled', 'canceled'].indexOf(String(status || '').toLowerCase()) !== -1;
}
function isActiveJob(job) {
  if (!job) return false;
  if (isTerminalStatus(job.status)) return false;
  const st = String(job.status || '').toLowerCase();
  if (['queued', 'running', 'pending', 'created', 'in progress', 'in_progress'].indexOf(st) !== -1) return true;
  const stage = String((job.progress && job.progress.stage) || '').toLowerCase();
  return ['queued', 'setup', 'screening', 'running', 'importing'].indexOf(stage) !== -1;
}
function etaText(progress, status) {
  const stage = progress && progress.stage ? String(progress.stage).toLowerCase() : '';
  const st = String(status || '').toLowerCase();
  if (stage === 'done' || st === 'done' || st === 'completed' || st === 'complete') return 'done';
  if (stage === 'failed' || st === 'failed' || st === 'error') return 'failed';
  if (stage === 'cancelled' || stage === 'canceled' || st === 'cancelled' || st === 'canceled') return 'cancelled';
  const eta = progress ? progress.eta_seconds : null;
  if (eta === null || eta === undefined || !Number.isFinite(Number(eta))) return 'estimating duration…';
  const minutes = Math.round(Number(eta) / 60);
  if (minutes >= 60) return '≈ ' + Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min remaining';
  return '≈ ' + minutes + ' min remaining';
}
function elapsedText(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return 'elapsed —';
  const s = Math.round(Number(seconds));
  if (s < 60) return s + ' s elapsed';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min ' + (s % 60) + ' s elapsed';
  return Math.floor(m / 60) + ' h ' + (m % 60) + ' min elapsed';
}
function resourceBarHTML(label, value, limit) {
  if (limit === null || limit === undefined || !Number.isFinite(Number(limit)) || Number(limit) <= 0) {
    return value !== null && value !== undefined ? '<div class="resource-row"><span>' + esc(label) + '</span><span>' + esc(fmt(value, 2)) + ' GB</span></div>' : '';
  }
  const lim = Number(limit);
  const frac = (value === null || value === undefined || !Number.isFinite(Number(value))) ? 0 : clamp(Number(value) / lim, 0, 1);
  const over = frac > 0.85;
  const valTxt = (value === null || value === undefined || !Number.isFinite(Number(value))) ? '—' : fmt(value, 2);
  return '<div class="resource-row"><span>' + esc(label) + '</span>' +
    '<span class="progress-track small resource-track' + (over ? ' over-limit' : '') + '" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.round(frac * 100) + '">' +
    '<span class="progress-fill' + (over ? ' over-limit' : '') + '" style="width:' + (frac * 100).toFixed(1) + '%"></span></span>' +
    '<span class="resource-val">' + valTxt + ' / ' + fmt(lim, Number.isInteger(lim) ? 0 : 2) + ' GB</span></div>';
}
function displayServerNames(value) {
  const aliases = { jlp: 'Workstation', jeanlucpackard: 'JLP', priti: 'PritiTheDell' };
  const out = [];
  String(value || '').split(',').forEach(part => {
    const name = part.trim();
    if (!name) return;
    const shown = aliases[name] || name;
    if (out.indexOf(shown) === -1) out.push(shown);
  });
  return out.join(', ');
}
function progressBlockHTML(progress, resources, status) {
  if (!progress && !resources) return '<span class="muted">No progress information reported.</span>';
  const stage = progress ? progress.stage : status;
  const fraction = progress ? progress.fraction : null;
  const indeterminate = fraction === null || fraction === undefined || !Number.isFinite(Number(fraction));
  const pct = indeterminate ? 100 : clamp(Number(fraction), 0, 1) * 100;
  let html = '<div class="progress-block">';
  html += '<div class="progress-label-row"><span class="stage-label">' + esc(stageLabel(stage)) + '</span><span class="eta-label">' + esc(etaText(progress, status)) + '</span></div>';
  html += '<div class="progress-track' + (indeterminate ? ' indeterminate' : '') + '" role="progressbar" aria-valuemin="0" aria-valuemax="100"' +
    (indeterminate ? ' aria-valuetext="' + esc(stageLabel(stage)) + '"' : ' aria-valuenow="' + Math.round(pct) + '"') + '>' +
    '<span class="progress-fill" style="width:' + pct.toFixed(1) + '%"></span></div>';
  if (progress && progress.detail) html += '<div class="progress-detail muted">' + esc(progress.detail) + '</div>';
  const bits = [];
  if (progress && progress.server) bits.push('<span class="progress-server">Server: <strong>' + esc(displayServerNames(progress.server)) + '</strong></span>');
  if (progress && progress.elapsed_seconds !== null && progress.elapsed_seconds !== undefined) bits.push(esc(elapsedText(progress.elapsed_seconds)));
  if (progress && progress.queue_position !== null && progress.queue_position !== undefined) bits.push('Queue position: ' + esc(progress.queue_position));
  if (resources && resources.cores !== null && resources.cores !== undefined) bits.push(esc(resources.cores) + ' CPU cores');
  if (bits.length) html += '<div class="progress-meta muted">' + bits.join(' &nbsp;·&nbsp; ') + '</div>';
  if (resources) {
    const mem = resourceBarHTML('Memory', resources.rss_gb, resources.mem_limit_gb);
    const disk = resourceBarHTML('Disk', resources.disk_gb, resources.disk_limit_gb);
    if (mem || disk) html += '<div class="resource-bars">' + mem + disk + '</div>';
  }
  html += '</div>';
  return html;
}
function progressMiniHTML(job) {
  const progress = job && job.progress;
  if (!progress) return '<span class="muted">—</span>';
  const fraction = progress.fraction;
  const indeterminate = fraction === null || fraction === undefined || !Number.isFinite(Number(fraction));
  const pct = indeterminate ? 100 : clamp(Number(fraction), 0, 1) * 100;
  return '<div class="progress-mini">' +
    '<div class="progress-track small' + (indeterminate ? ' indeterminate' : '') + '" role="progressbar" aria-valuemin="0" aria-valuemax="100"><span class="progress-fill" style="width:' + pct.toFixed(1) + '%"></span></div>' +
    '<div class="progress-mini-text"><span>' + esc(stageLabel(progress.stage || job.status)) + '</span><span class="muted">' + esc(etaText(progress, job.status)) + '</span></div></div>';
}
function statusBadge(status) {
  const st = String(status || '—');
  return '<span class="badge ' + esc(st.toLowerCase().replace(/[^a-z]+/g, '-')) + '">' + esc(st) + '</span>';
}
function metaTableHTML(rows) {
  const body = rows.filter(r => r[1] !== null && r[1] !== undefined && r[1] !== '')
    .map(r => '<tr><th scope="row">' + esc(r[0]) + '</th><td>' + r[1] + '</td></tr>').join('');
  return '<table class="meta"><tbody>' + body + '</tbody></table>';
}

/* ---------- router ---------- */
function parseRoute() {
  let hash = location.hash || '#/';
  if (hash.charAt(0) === '#') hash = hash.slice(1);
  if (hash.charAt(0) !== '/') hash = '/' + hash;
  const qIdx = hash.indexOf('?');
  const path = qIdx >= 0 ? hash.slice(0, qIdx) : hash;
  const query = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : '');
  const parts = path.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch (e) { return p; } });
  return { parts, query, path };
}
function setActiveNav(key) {
  $$('.main-nav a').forEach(a => a.classList.toggle('active', a.getAttribute('data-nav') === key));
}
let routerToken = 0;
async function router() {
  clearTimers();
  const token = ++routerToken;
  const app = $('#app');
  if (!app) return;
  const route = parseRoute();
  const parts = route.parts;
  app.innerHTML = '<div class="loading-card">Loading…</div>';
  try {
    if (parts.length === 0 || (parts.length === 1 && parts[0] === 'home')) { setActiveNav('home'); await renderHome(app, route.query); }
    else if (parts[0] === 'results') { setActiveNav('results'); await renderResults(app); }
    else if (parts[0] === 'run' && parts[1]) { setActiveNav('results'); await renderRun(app, parts[1]); }
    else if (parts[0] === 'compare') { setActiveNav('compare'); await renderCompare(app, route.query); }
    else if (parts[0] === 'model') { setActiveNav('model'); await renderModel(app); }
    else if (parts[0] === 'jobs' && parts[1]) { setActiveNav('jobs'); await renderJob(app, parts[1]); }
    else if (parts[0] === 'job' && parts[1]) { setActiveNav('jobs'); await renderJob(app, parts[1]); }
    else if (parts[0] === 'jobs') { setActiveNav('jobs'); await renderJobs(app); }
    else if (parts[0] === 'help') { setActiveNav('help'); if (typeof window.renderHelp === 'function') await window.renderHelp(app, route.query); else app.innerHTML = '<div class="card"><h2>Help</h2><p>Help content is unavailable.</p></div>'; }
    else { setActiveNav('home'); await renderHome(app, route.query); }
  } catch (err) {
    if (token !== routerToken) return;
    app.innerHTML = '<div class="card"><h1>Something went wrong</h1><div class="status-box error">' + esc(err && err.message ? err.message : err) + '</div><p><a href="#/">&larr; Back to run builder</a></p></div>';
  }
  if (app.focus) { try { app.focus(); } catch (e) { /* ignore */ } }
}

/* ---------- 1. Home / run builder ---------- */
let cacheParams = null, cacheCurves = null, cacheTreatments = [], cacheArrangements = [], cacheSpeciesNames = null;
let paramContextCache = {}, paramContextPromises = {};
const DEFAULT_STORED_SPECIES = ['cMyc', 'Bcl2c', 'BclxL', 'Mcl1', 'RelAnp50n', 'cRelnp50n', 'RelBnp52n', 'CPARP'];
const FALLBACK_CURVES = {
  TLR: { none: { SS: [[0, 0]], TC: [[0, 0]] } },
  BCR: { none: { SS: [[0, 0]], TC: [[0, 0]] } },
  NIK: { baseline: { SS: [[0, 1]], TC: [[0, 1]] } }
};
function normalizeCurvePresets(raw) {
  const out = {};
  ['TLR', 'BCR', 'NIK'].forEach(curve => {
    const node = raw && raw[curve];
    let map = null;
    if (node && (node.SS || node.TC)) map = { default: node };
    else if (node && typeof node === 'object') map = node;
    if (!map) { out[curve] = JSON.parse(JSON.stringify(FALLBACK_CURVES[curve])); return; }
    const cleaned = {};
    Object.keys(map).forEach(name => {
      const p = map[name] || {};
      cleaned[name] = {
        SS: cleanPoints(p.SS).length ? cleanPoints(p.SS) : deepCopyPoints(FALLBACK_CURVES[curve][Object.keys(FALLBACK_CURVES[curve])[0]].SS),
        TC: cleanPoints(p.TC).length ? cleanPoints(p.TC) : deepCopyPoints(FALLBACK_CURVES[curve][Object.keys(FALLBACK_CURVES[curve])[0]].TC)
      };
    });
    out[curve] = Object.keys(cleaned).length ? cleaned : JSON.parse(JSON.stringify(FALLBACK_CURVES[curve]));
  });
  return out;
}
function deriveStromalTypes(arrangements) {
  const found = [];
  (arrangements || []).forEach(a => {
    const push = t => { if (typeof t === 'string' && t && found.indexOf(t) === -1) found.push(t); };
    if (Array.isArray(a.types)) a.types.forEach(push);
    if (Array.isArray(a.stromal_types)) a.stromal_types.forEach(push);
    if (Array.isArray(a.points)) a.points.forEach(p => { if (Array.isArray(p) && typeof p[3] === 'string') push(p[3]); });
  });
  return found.length ? found : DEFAULT_STROMAL_TYPES.slice();
}

async function renderHome(app, query) {
  cacheCurves = JSON.parse(JSON.stringify(FALLBACK_CURVES));
  const customPoints = [];
  const editors = {};
  const previewRot = { az: -35, el: 25 };
  const presetPreviewRot = { az: -35, el: 25 };
  const CALLBACK_DEFAULTS = {
    switch: {
      condition: 'num = u[indexOfRb] + u[indexOfE2FRb] + u[indexOfpE2FRb]\nnum / (num + u[indexOfHypoPRb]) - 0.8',
      affect_up: 'integrator.u[indexOfSwitch] = 0',
      affect_down: 'integrator.u[indexOfSwitch] = 1'
    },
    division: {
      condition: 'u[indexOfCdh1] - 0.2',
      affect: 'if integrator.u[indexOfMass] < 1.0\n  integrator.uprev[indexOfNewSwitch] = 0\n  integrator.u[indexOfNewSwitch] = 0\n  auto_dt_reset!(integrator)\nelse\n  integrator.uprev[indexOfNewSwitch] = 1\n  integrator.u[indexOfNewSwitch] = 1\n  integrator.uprev[indexOfFateSwitch] = 1\n  integrator.u[indexOfFateSwitch] = 1\n  terminate!(integrator)\nend'
    },
    death: {
      condition: 'u[indexOfCPARP] - 2500',
      affect: 'integrator.uprev[indexOfFateSwitch] = 2\nintegrator.u[indexOfFateSwitch] = 2\nterminate!(integrator)'
    }
  };
  const CALLBACK_ROLES = [
    { role: 'switch', label: 'Rb / ribosome switch', onId: 'cbSwitchOn', fieldIds: ['cbSwitchCond', 'cbSwitchUp', 'cbSwitchDown'], fieldLabels: ['Condition', 'On up-crossing', 'On down-crossing'], defaults: [CALLBACK_DEFAULTS.switch.condition, CALLBACK_DEFAULTS.switch.affect_up, CALLBACK_DEFAULTS.switch.affect_down] },
    { role: 'division', label: 'Cell division', onId: 'cbDivOn', fieldIds: ['cbDivCond', 'cbDivAffect'], fieldLabels: ['Condition', 'Affect'], defaults: [CALLBACK_DEFAULTS.division.condition, CALLBACK_DEFAULTS.division.affect] },
    { role: 'death', label: 'Cell death', onId: 'cbDeathOn', fieldIds: ['cbDeathCond', 'cbDeathAffect'], fieldLabels: ['Condition', 'Affect'], defaults: [CALLBACK_DEFAULTS.death.condition, CALLBACK_DEFAULTS.death.affect] }
  ];
  let allSpecies = cacheSpeciesNames ? cacheSpeciesNames.slice() : [];
  let speciesLoaded = !!cacheSpeciesNames;
  const selectedSpecies = new Set(DEFAULT_STORED_SPECIES);
  let publishedResultsCatalog = null;
  let builderExtraPayload = {};

  app.innerHTML =
    '<div class="page-head"><h1>New run</h1><p class="subtitle">Configure a bulk or spatial multiscale simulation — choose a model, signalling curves, treatment, and submit.</p></div>' +
    '<div id="recreateNotice" class="status-box" style="display:none"></div>' +
    '<form id="builderForm" novalidate>' +

    '<section class="card" id="modelCard"><h2>Model</h2>' +
      '<div class="model-selector-row">' +
        '<label class="field" for="modelSelect"><span class="lbl">Model</span><select id="modelSelect"><option value="tf7-combined" selected>TF7 combined model (default)</option></select></label>' +
        '<button type="button" id="defineModelToggle" class="small define-model-toggle" aria-expanded="false" aria-controls="customModelPanel">Define custom model…</button>' +
        '<button type="button" id="importModelToggle" class="small" aria-expanded="false" aria-controls="importModelPanel">Import notebook sheet…</button>' +
      '</div>' +
      '<p id="modelInfo" class="muted model-info"></p>' +
      '<div id="customModelSuccess" class="success-text custom-model-success" style="display:none"></div>' +
      '<div id="customModelPanel" class="hidden-section custom-model-panel">' +
        '<label class="field" style="max-width:520px"><span class="lbl">Model name</span><input type="text" id="customModelName"></label>' +
        '<p class="muted custom-model-note" style="font-size:13px;margin-top:10px">Each module needs reactions, rate laws and parameters files. The linking module is required. Packaged parameter overrides (if module names match) are applied by the engine as with the default model.</p>' +
        '<div class="linking-module-card">' +
          '<h3>Linking module (required)</h3>' +
          '<div class="grid-form">' +
            '<label class="field"><span class="lbl">Linking module name</span><input type="text" id="customLinkName" value="linking2023"></label>' +
          '</div>' +
          '<div class="grid-form" style="margin-top:10px">' +
            '<label class="field"><span class="lbl">Reactions</span><input type="file" id="linkReactions"></label>' +
            '<label class="field"><span class="lbl">Rate laws</span><input type="file" id="linkRateLaws"></label>' +
            '<label class="field"><span class="lbl">Parameters</span><input type="file" id="linkParameters"></label>' +
          '</div></div>' +
        '<h3>Modules</h3>' +
        '<div id="customModulesList"></div>' +
        '<div class="btn-row"><button type="button" id="addCustomModule">+ Add module</button></div>' +
        '<div class="callbacks-editor">' +
          '<h3>Callbacks (optional)</h3>' +
          '<p class="muted callback-help">Override the cell decision callbacks. Condition = Julia expression over u (state), t, integrator returning a number that crosses zero. Affect = Julia statements using integrator.u / integrator.uprev. Available indexes: indexOfRb, indexOfE2FRb, indexOfpE2FRb, indexOfHypoPRb, indexOfSwitch, indexOfCdh1, indexOfMass, indexOfGM, indexOfFateSwitch, indexOfNewSwitch, indexOfCPARP, indexOfBcl2t, indexOfBclxLt, indexOfMcl1t. Helper: cbk_idx("SpeciesName"). Division: set fateSwitch=1 and terminate!(integrator). Death: fateSwitch=2 and terminate!(integrator). The 60-minute newborn guard is added by the engine for division.</p>' +
          '<div class="linking-module-card callback-card" data-callback-role="switch">' +
            '<div class="callback-card-head"><h3>Rb / ribosome switch</h3>' +
              '<label class="inline-check"><input type="checkbox" id="cbSwitchOn"> Enable</label>' +
              '<button type="button" class="small callback-reset" data-callback-reset="switch">Reset</button></div>' +
            '<label class="field"><span class="lbl">Condition</span><textarea id="cbSwitchCond" class="callback-textarea" rows="3" disabled>' + esc(CALLBACK_DEFAULTS.switch.condition) + '</textarea></label>' +
            '<label class="field" style="margin-top:10px"><span class="lbl">On up-crossing</span><textarea id="cbSwitchUp" class="callback-textarea" rows="2" disabled>' + esc(CALLBACK_DEFAULTS.switch.affect_up) + '</textarea></label>' +
            '<label class="field" style="margin-top:10px"><span class="lbl">On down-crossing</span><textarea id="cbSwitchDown" class="callback-textarea" rows="2" disabled>' + esc(CALLBACK_DEFAULTS.switch.affect_down) + '</textarea></label>' +
          '</div>' +
          '<div class="linking-module-card callback-card" data-callback-role="division">' +
            '<div class="callback-card-head"><h3>Cell division</h3>' +
              '<label class="inline-check"><input type="checkbox" id="cbDivOn"> Enable</label>' +
              '<button type="button" class="small callback-reset" data-callback-reset="division">Reset</button></div>' +
            '<label class="field"><span class="lbl">Condition</span><textarea id="cbDivCond" class="callback-textarea" rows="2" disabled>' + esc(CALLBACK_DEFAULTS.division.condition) + '</textarea></label>' +
            '<label class="field" style="margin-top:10px"><span class="lbl">Affect</span><textarea id="cbDivAffect" class="callback-textarea" rows="11" disabled>' + esc(CALLBACK_DEFAULTS.division.affect) + '</textarea></label>' +
          '</div>' +
          '<div class="linking-module-card callback-card" data-callback-role="death">' +
            '<div class="callback-card-head"><h3>Cell death</h3>' +
              '<label class="inline-check"><input type="checkbox" id="cbDeathOn"> Enable</label>' +
              '<button type="button" class="small callback-reset" data-callback-reset="death">Reset</button></div>' +
            '<label class="field"><span class="lbl">Condition</span><textarea id="cbDeathCond" class="callback-textarea" rows="2" disabled>' + esc(CALLBACK_DEFAULTS.death.condition) + '</textarea></label>' +
            '<label class="field" style="margin-top:10px"><span class="lbl">Affect</span><textarea id="cbDeathAffect" class="callback-textarea" rows="4" disabled>' + esc(CALLBACK_DEFAULTS.death.affect) + '</textarea></label>' +
          '</div>' +
        '</div>' +
        '<div id="customModelError" class="error-text custom-model-error" role="alert"></div>' +
        '<div class="btn-row"><button type="button" id="saveCustomModel" class="primary">Save model</button></div>' +
      '</div>' +
      '<div id="importModelPanel" class="hidden-section custom-model-panel">' +
        '<p class="muted custom-model-note" style="font-size:13px;margin-top:10px">Upload a Jupyter notebook sheet (.ipynb). The notebook is analysed for its module list, linking module, simulation parameters, steady state and time course input curves, conditions and mutations. You will then be prompted for the detected module definition files (reactions, rate laws, parameters for each module) and the linking module files. Identical existing models are reused automatically; otherwise you can name and save the uploaded model.</p>' +
        '<div class="grid-form">' +
          '<label class="field"><span class="lbl">Notebook file (.ipynb)</span><input type="file" id="importNotebookFile" accept=".ipynb,application/json"></label>' +
        '</div>' +
        '<div class="btn-row"><button type="button" id="analyzeNotebookBtn" class="primary">Analyze notebook</button></div>' +
        '<div id="importNotebookStatus" class="status-box" style="display:none"></div>' +
        '<div id="importNotebookSummary" class="import-summary hidden-section"></div>' +
        '<div id="importFilesArea" class="hidden-section">' +
          '<div class="linking-module-card" style="margin-top:10px">' +
            '<h3>Module definition file source</h3>' +
            '<div class="radio-group">' +
              '<label><input type="radio" name="importFileMode" value="modules" checked> Per-module files (each module × 3 + linking × 3)</label>' +
              '<label><input type="radio" name="importFileMode" value="combined"> Combined model files (3 combined CSVs → uncombine into modules)</label>' +
            '</div>' +
          '</div>' +
          '<div id="importPerModuleArea">' +
            '<h3>Linking module files</h3>' +
            '<div class="linking-module-card">' +
              '<div class="grid-form">' +
                '<label class="field"><span class="lbl">Linking module name</span><input type="text" id="importLinkName" value="linking2023"></label>' +
              '</div>' +
              '<div class="grid-form" style="margin-top:10px">' +
                '<label class="field"><span class="lbl">Reactions</span><input type="file" id="importLinkReactions"></label>' +
                '<label class="field"><span class="lbl">Rate laws</span><input type="file" id="importLinkRateLaws"></label>' +
                '<label class="field"><span class="lbl">Parameters</span><input type="file" id="importLinkParameters"></label>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div id="importCombinedArea" class="hidden-section">' +
            '<h3>Combined model definition files</h3>' +
            '<p class="muted" style="font-size:12.5px">Upload the three combined CSVs (combinedModelDefinitionFiles/reactions.csv, rateLaws.csv, parameters.csv). Module names are identified from the appended parameter-name suffixes (for example -TLR, -GR, -NFkB-new; linking parameters end in -linking) and the files are split back into moduleName/reactions.csv, moduleName/rateLaws.csv and moduleName/parameters.csv.</p>' +
            '<div class="linking-module-card">' +
              '<div class="grid-form">' +
                '<label class="field"><span class="lbl">Combined reactions.csv</span><input type="file" id="importCombinedReactions" accept=".csv,text/csv"></label>' +
                '<label class="field"><span class="lbl">Combined rateLaws.csv</span><input type="file" id="importCombinedRateLaws" accept=".csv,text/csv"></label>' +
                '<label class="field"><span class="lbl">Combined parameters.csv</span><input type="file" id="importCombinedParameters" accept=".csv,text/csv"></label>' +
              '</div>' +
              '<div class="btn-row"><button type="button" id="uncombineCombinedBtn" class="primary">Uncombine into module files</button></div>' +
              '<div id="importCombinedStatus" class="status-box" style="display:none"></div>' +
            '</div>' +
          '</div>' +
          '<h3>Module files <span id="importModuleCount" class="muted"></span></h3>' +
          '<p id="importModulesHint" class="muted" style="font-size:12.5px">Choose reactions, rate laws and parameters CSVs for every module detected in the notebook.</p>' +
          '<div id="importModulesList"></div>' +
          '<div id="importModelError" class="error-text custom-model-error" role="alert"></div>' +
          '<div class="btn-row"><button type="button" id="resolveImportModel" class="primary">Import model</button></div>' +
          '<div id="importNameWrap" class="hidden-section">' +
            '<div class="linking-module-card" style="margin-top:10px">' +
              '<label class="field"><span class="lbl">No identical model found — name the uploaded model</span><input type="text" id="importModelName" placeholder="e.g. My GR validation model"></label>' +
              '<div class="btn-row"><button type="button" id="saveImportedModel" class="primary">Save uploaded model</button></div>' +
            '</div>' +
          '</div>' +
          '<div id="importModelStatus" class="status-box" style="display:none"></div>' +
        '</div>' +
      '</div>' +
      '<details id="publishedResultsPanel" class="published-results-panel">' +
        '<summary><span class="published-results-title">or reproduce published results</span><span class="published-results-count" id="publishedResultsCount"></span></summary>' +
        '<div id="publishedResultsBody" class="published-results-body"><p class="muted">Loading published results…</p></div>' +
      '</details>' +
    '</section>' +

    '<section class="card"><h2>Run parameters <span class="muted" style="font-size:13px;font-weight:400">shared by all conditions</span></h2>' +
      '<div class="grid-form">' +
      '<label class="field"><span class="lbl">Job name</span><input type="text" id="jobName" placeholder="Optional name for this run"></label>' +
      '<div class="field"><span class="lbl">Run type</span><div class="radio-group">' +
        '<label><input type="radio" name="mode" value="bulk" checked> Bulk</label>' +
        '<label><input type="radio" name="mode" value="spatial"> Spatial</label>' +
        '<label><input type="radio" name="mode" value="cohort"> Cohort</label></div>' +
        '<span class="field-hint" id="runTypeHint">Populations of cells (default)</span></div>' +
      '<label class="field"><span class="lbl">Founders</span><input type="number" id="nFounders" value="100" min="1" step="1"></label>' +
      '<label class="field"><span class="lbl">Duration (hours)</span><input type="number" id="durationH" value="72" min="0" step="any"></label>' +
      '</div>' +
      '<details class="advanced-params-panel" id="advancedParamsPanel">' +
        '<summary>Advanced parameters <span class="muted">division CV, seed, replicates, CPU cores, founder screening</span></summary>' +
        '<div class="grid-form">' +
      '<div class="field"><span class="lbl">Division CV (divCV)</span><select id="divCVSel">' +
        '<option value="0">0</option><option value="0.072" selected>0.072</option><option value="custom">Custom…</option></select>' +
        '<span id="divCVCustWrap" class="hidden-section"><input type="number" id="divCVCustom" value="0.072" step="any" min="0" style="margin-top:6px"></span></div>' +
      '<label class="field"><span class="lbl">Seed</span><input type="number" id="seed" value="123" step="1"></label>' +
      '<label class="field" title="Run the whole simulation this many times with consecutive seeds (seed, seed+1, …). Replicates are combined into one result with replicate ± SD error regions instead of appearing as separate runs."><span class="lbl">Replicates</span><input type="number" id="replicates" value="1" min="1" max="50" step="1"><span class="field-hint">Runs the full simulation N times with consecutive seeds (seed, seed+1, …); combines them into one result with replicate error regions.</span></label>' +
      '<label class="field"><span class="lbl">CPU cores</span>' +
        '<input type="number" id="cores" value="8" min="1" max="16" step="1">' +
        '<span class="field-hint">Server enforces a hard cap and leaves cores free for other users.</span></label>' +
      '<div class="field"><span class="lbl" data-tip="Reject and redraw founder parameter sets whose unstimulated, unmutated lineage proliferates autonomously (at least 4 divisions or generation 4 within the screening horizon). Prevents immortal autonomous clones; disable to match unscreened runs. Mutations and treatments are applied after screening." title="Reject and redraw founder parameter sets whose unstimulated, unmutated lineage proliferates autonomously (at least 4 divisions or generation 4 within the screening horizon). Disable to match unscreened runs.">Founder screening</span>' +
        '<label class="inline-check" style="padding-top:8px;padding-bottom:4px" title="Reject and redraw founder parameter sets whose unstimulated, unmutated lineage proliferates autonomously (at least 4 divisions or generation 4 within the screening horizon). Disable to match unscreened runs. Mutations and treatments are applied after screening."><input type="checkbox" id="screenFounders" data-auto="1"> Screen founders</label>' +
        '<span class="field-hint">Rejects/redraws founders that proliferate without stimulus. Off by default for bulk runs (matches the packaged NB02 reference, which is unscreened); on by default for spatial runs.</span></div>' +
        '</div>' +
      '</details>' +
    '</section>' +

    '<section class="card" id="speciesSection"><h2>Species storage <span class="muted" style="font-size:13px;font-weight:400">shared by all conditions</span></h2>' +
      '<label class="inline-check"><input type="checkbox" id="storeAllSpecies" checked> Store all 282 species</label>' +
      '<p class="muted" style="font-size:12.5px;margin-top:6px">Default: stores every species so any species can be plotted or inspected later (larger files). Uncheck to choose a specific subset.</p>' +
      '<div id="speciesStorageWrap" class="hidden-section">' +
        '<label class="field" style="max-width:520px"><span class="lbl">Search species</span><input type="search" id="speciesFilter" placeholder="Filter species…"></label>' +
        '<div class="btn-row species-actions"><button type="button" id="speciesSelectAll" class="small">Select all</button><button type="button" id="speciesSelectNone" class="small">None</button><span id="speciesCount" class="muted"></span></div>' +
        '<div id="speciesList" class="species-checklist"><p class="muted">Loading species…</p></div>' +
      '</div></section>' +

    '<section class="card" id="conditionsCard"><h2>Conditions <span class="muted" style="font-size:13px;font-weight:400">signalling curves, treatment and mutations are defined per condition; model, run parameters and species storage are shared</span></h2>' +
      '<div id="conditionTabs" class="condition-tabs" role="tablist" aria-label="Simulation conditions"></div>' +
      '<div class="condition-panel" id="conditionPanel" role="tabpanel">' +
        '<label class="field condition-name-field"><span class="lbl">Condition name</span><input type="text" id="conditionName" value="Condition 1" placeholder="e.g. control / rchop" aria-label="Condition name"></label>' +
        '<div class="condition-subsection" id="conditionCurvesSection">' +
          '<h3>Signalling curves</h3>' +
          '<p class="muted">Each curve defaults to Steady state = None and Time course = None. Choose a preset for a preview, or Custom… to expand the graph and edit points (time in minutes, value).</p>' +
          '<div id="curveEditors"></div>' +
        '</div>' +
        '<details class="condition-subsection builder-details" id="conditionTreatmentSection">' +
          '<summary>Treatment <span class="muted">optional drug targets and start time</span></summary>' +
          '<div class="grid-form">' +
            '<label class="field"><span class="lbl">Treatment preset</span><select id="treatmentPreset"><option value="">None / custom targets</option></select></label>' +
            '<label class="field"><span class="lbl">Name</span><input type="text" id="treatName" placeholder="Treatment name"></label>' +
            '<label class="field"><span class="lbl">Start (start_h, hours)</span><input type="number" id="treatStart" value="0" step="any"></label>' +
          '</div><h4>Targets</h4><div id="treatmentTargets"></div>' +
          '<div class="btn-row"><button type="button" id="addTargetBtn">+ Add target</button></div>' +
        '</details>' +
        '<details class="condition-subsection builder-details" id="mutationsCard">' +
          '<summary>Mutations <span class="muted">optional parameter multipliers</span></summary>' +
          '<p class="muted">Mutations multiply individual parameters from the start of the run (applied after founder screening, independent of treatment timing).</p>' +
          '<div id="mutationRows"></div>' +
          '<div class="btn-row"><button type="button" id="addMutation">+ Add mutation</button></div>' +
        '</details>' +
      '</div>' +
    '</section>' +

    '<section class="card hidden-section" id="cohortSection"><h2>Patient cohort simulation <span class="muted" style="font-size:13px;font-weight:400">cBioPortal dataset · patient-specific mutations → model parameters · one long cohort run</span></h2>' +
      '<p class="muted" style="font-size:12.5px">Upload a cBioPortal archive (for example <code>dlbcl_dfci_2018.tar.gz</code>) to simulate all patients as one cohort run using the model, run parameters, species storage, signalling curves and treatment configured above. Each patient receives the union of their mapped mutation parameter multipliers (Norris et al. grouping: repeated parameter/amount factors are raised to their count and multiplied). The first condition tab\'s curves and treatment apply to every patient.</p>' +
      '<div id="cohortBuilderHost"><p class="muted">Loading cohort builder…</p></div>' +
    '</section>' +

    '<section class="card hidden-section" id="spatialSection"><h2>Spatial arrangement</h2>' +
      '<div class="radio-group" style="margin-bottom:12px">' +
        '<label><input type="radio" name="arrKind" value="preset" checked> Preset arrangement</label>' +
        '<label><input type="radio" name="arrKind" value="custom"> Custom arrangement</label></div>' +
      '<div class="field-controls">' +
        '<label class="inline-check"><input type="checkbox" id="showCytokineFields"> Show cytokine fields</label>' +
        '<label class="field"><span class="lbl">Cytokine field</span><select id="builderFieldSignal"><option value="__dose">Combined NIK dose</option></select></label>' +
      '</div>' +
      '<div class="grid-form" style="margin-bottom:4px">' +
        '<label class="field" for="snapshotCap"><span class="lbl">Snapshot storage cap (spatial)</span><select id="snapshotCap">' +
          '<option value="120" selected>Default — up to 120 MB</option>' +
          '<option value="300">More frames — up to 300 MB</option>' +
          '<option value="600">Dense frames — up to 600 MB</option>' +
          '<option value="1200">Very dense — up to 1.2 GB</option>' +
          '<option value="2400">Maximum practical — up to 2.4 GB</option>' +
          '<option value="custom">Custom cap…</option>' +
        '</select></label>' +
        '<label class="field hidden-section" id="snapshotCapCustomWrap" for="snapshotCapCustom"><span class="lbl">Custom cap (MB)</span><input type="number" id="snapshotCapCustom" min="60" max="4096" step="10" value="500"><span class="field-hint">Allowed range 60–4096 MB.</span></label>' +
      '</div>' +
      '<p class="muted" id="snapshotCapEstimate" style="font-size:12.5px;margin:0 0 10px"></p>' +
      '<div id="arrPresetWrap"><label class="field" style="max-width:520px"><span class="lbl">Arrangement preset</span><select id="arrPreset"><option value="">(loading…)</option></select></label>' +
        '<p class="muted" id="arrPresetDesc" style="margin-top:8px"></p>' +
        '<div id="presetPreviewWrap" class="preset-preview-wrap" style="margin-top:10px">' +
          '<div id="presetFieldWrap" class="spatial-canvas-pane preset-preview-pane"><div class="preview-title">Preset arrangement</div>' +
            '<canvas id="presetFieldCanvas" class="spatial-canvas" width="440" height="440"></canvas>' +
            '<div id="presetPreviewLegend" class="type-colors preset-preview-legend"></div>' +
            '<span class="muted" style="font-size:12.5px">All arrangement points (top-down, −300…300 µm), coloured by type. When cytokine fields are enabled the selected field is drawn beneath the points.</span></div>' +
          '<div id="presetPreview3dWrap" class="spatial-canvas-pane preset-preview-pane hidden-section"><div class="preview-title">3D preview</div>' +
            '<canvas id="presetPreview3dCanvas" class="preview3d-canvas" width="440" height="440"></canvas>' +
            '<div id="presetZWrap" class="z-slider-row"><label for="presetZSlider" style="font-weight:600;font-size:13px">z layer</label>' +
              '<input type="range" id="presetZSlider" min="-300" max="300" value="0" step="5"><span id="presetZVal" class="frame-display">0 µm</span></div>' +
            '<span class="muted" style="font-size:12.5px">Drag to rotate. Shows all preset points inside the well sphere, faded away from the z plane.</span></div>' +
        '</div></div>' +
      '<div id="arrCustomWrap" class="hidden-section">' +
        '<div class="grid-form" style="margin-bottom:12px">' +
          '<div class="field"><span class="lbl">Dimensions</span><div class="radio-group"><label><input type="radio" name="arrDim" value="2" checked> 2D</label><label><input type="radio" name="arrDim" value="3"> 3D</label></div></div>' +
          '<label class="field"><span class="lbl">Stromal cell type to place</span><select id="stromalType"></select></label>' +
        '</div>' +
        '<div id="zWrap" class="z-slider-row hidden-section" style="margin-bottom:10px"><label for="zSlider" style="font-weight:600;font-size:13px">z layer</label>' +
          '<input type="range" id="zSlider" min="-300" max="300" value="0" step="5"><span id="zVal" class="frame-display">0 µm</span></div>' +
        '<div class="spatial-canvas-row">' +
          '<div class="spatial-canvas-pane"><canvas id="spatialCanvas" class="spatial-canvas" width="440" height="440"></canvas>' +
            '<span class="muted" style="font-size:12.5px">Domain −300…300 µm in x and y. Click to place a point of the selected type.</span></div>' +
          '<div id="preview3dWrap" class="spatial-canvas-pane hidden-section"><div class="preview-title">3D preview</div>' +
            '<canvas id="preview3dCanvas" class="preview3d-canvas" width="440" height="440"></canvas>' +
            '<span class="muted" style="font-size:12.5px">Drag to rotate. Shows placed stromal points inside the well sphere.</span></div>' +
        '</div>' +
        '<h3>Placed points (<span id="pointsCount">0</span>)</h3><ul id="pointsList" class="points-list"></ul>' +
        '<div class="btn-row"><button type="button" id="clearPoints" class="danger-ghost">Clear all points</button></div>' +
      '</div>' +
      '<div id="builderFieldLegend" class="field-legend hidden-section">' +
        '<div class="field-legend-name" id="builderFieldName">Combined NIK dose</div>' +
        '<div class="field-gradient-bar"></div>' +
        '<div class="gradient-labels"><span>0</span><span id="builderFieldMax">—</span></div>' +
        '<div id="builderFieldNote" class="field-note hidden-section"></div>' +
        '<div id="builderFieldError" class="error-text field-error hidden-section"></div>' +
      '</div></section>' +

    '<section class="card"><h2>Submit</h2><div id="builderStatus" class="status-box" style="display:none"></div>' +
      '<div class="btn-row" style="margin-top:0"><button type="submit" id="submitJob" class="primary">Submit run</button>' +
      '<span id="exactResultSlot" class="exact-result-slot hidden-section"></span>' +
      '<span class="muted">POSTs to <code>/api/jobs</code> then opens the job view.</span></div></section>' +

    '</form>';

  const statusEl = $('#builderStatus');
  if (window.initCohortBuilder && $('#cohortBuilderHost')) {
    try { window.CohortBuilder = window.initCohortBuilder($('#cohortBuilderHost'), {}); } catch (e) { /* shown on use */ }
  }

  /* --- curve editors --- */
  function zeroCurvePoints() { return [[0, 0], [100000, 0]]; }
  function curvePhaseLabel(phase) {
    return phase === 'SS' ? 'Steady state' : (phase === 'TC' ? 'Time course' : String(phase || ''));
  }
  function curvePointsMatch(a, b) {
    const pa = cleanPoints(a), pb = cleanPoints(b);
    if (pa.length !== pb.length) return false;
    for (let i = 0; i < pa.length; i++) {
      if (Math.abs(pa[i][0] - pb[i][0]) > 1e-9 || Math.abs(pa[i][1] - pb[i][1]) > 1e-8) return false;
    }
    return true;
  }
  function curvePointsAreZero(pts) {
    const pa = cleanPoints(pts);
    return !pa.length || pa.every(p => Math.abs(p[1]) <= 1e-12);
  }
  function curvePresetPoints(curve, preset, sub) {
    const map = cacheCurves && cacheCurves[curve];
    const entry = map && map[preset];
    if (entry && Array.isArray(entry[sub]) && entry[sub].length) return deepCopyPoints(entry[sub]);
    return null;
  }
  function curvePresetMatch(curve, sub, pts) {
    if (curvePointsAreZero(pts)) return 'none';
    const map = (cacheCurves && cacheCurves[curve]) || {};
    const names = Object.keys(map).filter(n => n && n !== 'none');
    for (let i = 0; i < names.length; i++) {
      const p = map[names[i]] && map[names[i]][sub];
      if (Array.isArray(p) && p.length && curvePointsMatch(pts, p)) return names[i];
    }
    return 'custom';
  }
  function drawPreview(editor) {
    if (!editor || !editor.canvas) return;
    if (editor.panel && editor.panel.classList.contains('hidden-section')) return;
    drawChart(editor.canvas, [{ label: editor.curve + ' ' + curvePhaseLabel(editor.sub), color: editor.curve === 'NIK' ? '#1b7a6e' : '#24507a', points: cleanPoints(editor.points), visible: true }],
      { small: true, xLabel: 't (min)', yLabel: 'value' });
  }
  function renderEditorRows(editor) {
    if (!editor.tbody) return;
    editor.tbody.innerHTML = editor.points.map((p, i) =>
      '<tr><td><input type="number" step="any" class="pt-t" value="' + esc(p[0]) + '" aria-label="t_min"></td>' +
      '<td><input type="number" step="any" class="pt-v" value="' + esc(p[1]) + '" aria-label="value"></td>' +
      '<td><button type="button" class="small danger-ghost pt-del" data-i="' + i + '">Remove</button></td></tr>').join('');
    $$('.pt-t', editor.tbody).forEach((inp, i) => inp.addEventListener('input', () => { editor.points[i][0] = num(inp.value, 0); drawPreview(editor); }));
    $$('.pt-v', editor.tbody).forEach((inp, i) => inp.addEventListener('input', () => { editor.points[i][1] = num(inp.value, 0); drawPreview(editor); }));
    $$('.pt-del', editor.tbody).forEach(btn => btn.addEventListener('click', () => {
      editor.points.splice(Number(btn.getAttribute('data-i')), 1);
      if (!editor.points.length) editor.points = [[0, 0]];
      renderEditorRows(editor); drawPreview(editor);
    }));
  }
  function setEditorPoints(editor, pts) {
    editor.points = cleanPoints(pts).length ? deepCopyPoints(pts) : zeroCurvePoints();
    renderEditorRows(editor);
    drawPreview(editor);
  }
  function syncCurveCardVisibility(curve) {
    const card = builderCurveCards[curve];
    if (!card) return;
    const active = ['SS', 'TC'].some(ph => {
      const ed = editors[curve + ':' + ph];
      return !!(ed && ed.presetSel && ed.presetSel.value !== 'none');
    });
    const subs = $('.curve-subs', card);
    if (subs) subs.classList.toggle('hidden-section', !active);
    card.classList.toggle('curve-card-empty', !active);
  }
  function syncCurveEditorVisibility(editor) {
    if (!editor || !editor.presetSel) return;
    const val = String(editor.presetSel.value || 'none');
    const active = val !== 'none';
    const custom = val === 'custom';
    if (editor.panel) editor.panel.classList.toggle('hidden-section', !active);
    if (!active) {
      syncCurveCardVisibility(editor.curve);
      return;
    }
    if (editor.tableWrap) editor.tableWrap.classList.toggle('hidden-section', !custom);
    if (editor.addRow) editor.addRow.classList.toggle('hidden-section', !custom);
    if (editor.note) {
      editor.note.classList.toggle('hidden-section', custom);
      if (!custom) {
        const opt = editor.presetSel.options[editor.presetSel.selectedIndex];
        editor.note.textContent = 'Preset: ' + (opt ? opt.textContent : val) + ' — choose Custom… to edit points.';
      }
    }
    syncCurveCardVisibility(editor.curve);
    drawPreview(editor);
  }
  function applyCurvePreset(editor, presetName) {
    if (!editor || !editor.presetSel) return;
    const name = String(presetName || 'none');
    if (name === 'none') {
      editor._importedPointsSet = false;
      setEditorPoints(editor, zeroCurvePoints());
    } else if (name !== 'custom') {
      const pts = curvePresetPoints(editor.curve, name, editor.sub);
      editor._importedPointsSet = false;
      if (pts) setEditorPoints(editor, pts);
    }
    syncCurveEditorVisibility(editor);
  }
  function createCurveEditor(curve, sub, controlsHost, bodiesHost) {
    const phaseLabel = curvePhaseLabel(sub);
    const picker = document.createElement('label');
    picker.className = 'field curve-picker';
    picker.innerHTML = '<span class="lbl">' + esc(phaseLabel) + '</span><select class="curve-preset" data-phase="' + esc(sub) + '" aria-label="' + esc(curve + ' ' + phaseLabel) + '"></select>';
    controlsHost.appendChild(picker);
    const wrap = document.createElement('div');
    wrap.className = 'curve-sub hidden-section';
    wrap.setAttribute('data-phase', sub);
    wrap.innerHTML =
      '<div class="sub-label">' + esc(phaseLabel) + '</div>' +
      '<canvas class="curve-preview" width="520" height="220"></canvas>' +
      '<div class="curve-preset-note muted hidden-section"></div>' +
      '<div class="points-table-wrap"><table class="mini"><thead><tr><th>t_min</th><th>value</th><th></th></tr></thead><tbody class="points-body"></tbody></table></div>' +
      '<div class="btn-row curve-add-row"><button type="button" class="small add-point">+ Add point</button></div>';
    bodiesHost.appendChild(wrap);
    const editor = {
      curve, sub, points: zeroCurvePoints(),
      presetSel: $('.curve-preset', picker),
      tbody: $('.points-body', wrap),
      canvas: $('canvas', wrap),
      panel: wrap,
      tableWrap: $('.points-table-wrap', wrap),
      addRow: $('.curve-add-row', wrap),
      note: $('.curve-preset-note', wrap),
      _importedPointsSet: false
    };
    editor.presetSel.innerHTML = '<option value="none">None</option><option value="custom">Custom…</option>';
    editor.presetSel.value = 'none';
    editor.presetSel.addEventListener('change', () => {
      editor._importedPointsSet = false;
      applyCurvePreset(editor, editor.presetSel.value);
    });
    $('.add-point', wrap).addEventListener('click', () => {
      const last = editor.points[editor.points.length - 1] || [0, 0];
      editor.points.push([last[0] + 10, last[1]]);
      renderEditorRows(editor); drawPreview(editor);
    });
    renderEditorRows(editor);
    editors[curve + ':' + sub] = editor;
    syncCurveEditorVisibility(editor);
    return editor;
  }
  const curveHost = $('#curveEditors');
  const builderCurveOrder = [];
  const builderCurveCards = {};
  function populateCurvePresetsForCurve(curve) {
    ['SS', 'TC'].forEach(sub => {
      const editor = editors[curve + ':' + sub];
      if (!editor) return;
      const map = (cacheCurves && cacheCurves[curve]) || {};
      const names = Object.keys(map).filter(n => n && n !== 'none');
      const prev = String(editor.presetSel.value || 'none');
      let html = '<option value="none">None</option>';
      names.forEach(n => { html += '<option value="' + esc(n) + '">' + esc(n) + '</option>'; });
      html += '<option value="custom">Custom…</option>';
      editor.presetSel.innerHTML = html;
      const hasPrev = Array.from(editor.presetSel.options).some(o => o.value === prev);
      if (hasPrev) {
        editor.presetSel.value = prev;
      } else {
        editor.presetSel.value = 'none';
        editor._importedPointsSet = false;
        editor.points = zeroCurvePoints();
        renderEditorRows(editor);
      }
      syncCurveEditorVisibility(editor);
    });
    syncCurveCardVisibility(curve);
  }
  function addBuilderCurve(curve) {
    const name = String(curve || '').trim();
    if (!name || builderCurveCards[name]) return;
    const card = document.createElement('div');
    card.className = 'curve-card curve-card-empty';
    card.setAttribute('data-curve', name);
    card.innerHTML = '<h3><span class="curve-code">' + esc(name) + '</span> curve</h3>' +
      '<div class="curve-controls"></div><div class="curve-subs hidden-section"></div>';
    const controls = $('.curve-controls', card);
    const subs = $('.curve-subs', card);
    curveHost.appendChild(card);
    builderCurveCards[name] = card;
    builderCurveOrder.push(name);
    createCurveEditor(name, 'SS', controls, subs);
    createCurveEditor(name, 'TC', controls, subs);
    if (cacheCurves) populateCurvePresetsForCurve(name);
    syncCurveCardVisibility(name);
  }
  function removeBuilderCurve(curve) {
    const card = builderCurveCards[curve];
    if (!card) return;
    card.remove();
    delete builderCurveCards[curve];
    delete editors[curve + ':SS'];
    delete editors[curve + ':TC'];
    const i = builderCurveOrder.indexOf(curve);
    if (i !== -1) builderCurveOrder.splice(i, 1);
  }
  function resetExtraBuilderCurves(keepSet) {
    builderCurveOrder.slice().forEach(c => {
      if (['TLR', 'BCR', 'NIK'].indexOf(c) === -1 && !(keepSet && keepSet.has(c))) removeBuilderCurve(c);
    });
  }
  function populateCurvePresets() {
    Object.keys(builderCurveCards).forEach(populateCurvePresetsForCurve);
  }
  ['TLR', 'BCR', 'NIK'].forEach(addBuilderCurve);
  populateCurvePresets();

  /* --- parameter autocomplete (treatment targets & mutations) --- */
  function formatParamField(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.map(x => formatParamField(x)).filter(Boolean).join(', ');
    if (typeof v === 'object') { try { return JSON.stringify(v); } catch (e) { return String(v); } }
    return String(v);
  }
  function reactionLine(r) {
    if (!r || typeof r !== 'object') return formatParamField(r);
    const mod = formatParamField(r.module);
    const substrate = formatParamField(r.substrate) || '∅';
    const products = formatParamField(r.products) || '∅';
    const kinetic = formatParamField(r.kinetic_law);
    const modifiers = formatParamField(r.modifiers);
    let inside = kinetic;
    if (modifiers) inside = inside ? (inside + '; modifiers: ' + modifiers) : ('modifiers: ' + modifiers);
    return (mod ? mod + ': ' : '') + substrate + ' → ' + products + ' (' + inside + ')';
  }
  function paramReactions(p) { return p && Array.isArray(p.reactions) ? p.reactions : []; }
  function paramSuggestionLine(p) {
    const reactions = paramReactions(p);
    if (!reactions.length) return '(no reaction — used elsewhere)';
    const first = reactionLine(reactions[0]);
    return reactions.length > 1 ? (first + ' +' + (reactions.length - 1) + ' more') : first;
  }
  function normalizeParamList(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    list.forEach(p => {
      let name = '', reactions = [];
      if (typeof p === 'string') name = p;
      else if (p && typeof p === 'object') {
        name = p.name ? String(p.name) : (p.id ? String(p.id) : '');
        reactions = Array.isArray(p.reactions) ? p.reactions.slice() : [];
      }
      if (!name) return;
      const parts = [name];
      if (p && typeof p === 'object' && p.module) parts.push(formatParamField(p.module));
      reactions.forEach(r => {
        if (r && typeof r === 'object') parts.push(formatParamField(r.module), formatParamField(r.substrate), formatParamField(r.products), formatParamField(r.kinetic_law), formatParamField(r.modifiers));
        else if (r) parts.push(String(r));
      });
      out.push({ name, reactions, _search: parts.join(' ').toLowerCase() });
    });
    return out;
  }
  let currentParamList = [];
  (function initCurrentParamList() {
    const sel0 = $('#modelSelect');
    const mid0 = sel0 && sel0.value ? String(sel0.value) : 'tf7-combined';
    if (paramContextCache[mid0]) currentParamList = paramContextCache[mid0];
    else if (cacheParams) currentParamList = normalizeParamList(cacheParams);
  })();
  function findParamByName(name) {
    const target = String(name || '').trim();
    if (!target) return null;
    const list = currentParamList || [];
    const exact = list.find(p => p.name === target);
    if (exact) return exact;
    const lower = target.toLowerCase();
    const ci = list.find(p => p.name.toLowerCase() === lower);
    if (ci) return ci;
    // Tolerate preset/legacy target names without their "-module" suffix when unambiguous.
    const pref = target + '-';
    const prefLow = lower + '-';
    const matches = list.filter(p => p.name.indexOf(pref) === 0 || p.name.toLowerCase().indexOf(prefLow) === 0);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const linkMatch = matches.find(p => /-linking$/.test(p.name));
      if (linkMatch) return linkMatch;
    }
    return null;
  }
  function resolveParamTargetName(name) {
    const p = findParamByName(name);
    return p && p.name ? p.name : name;
  }
  function paramMatchesForQuery(query) {
    const q = String(query || '').trim().toLowerCase();
    const list = currentParamList || [];
    if (!q) return list.slice(0, 8);
    const prefix = [], substring = [], other = [];
    list.forEach(p => {
      const nameLower = p.name.toLowerCase();
      if (nameLower.indexOf(q) === 0) prefix.push(p);
      else if (nameLower.indexOf(q) !== -1) substring.push(p);
      else if ((p._search || nameLower).indexOf(q) !== -1) other.push(p);
    });
    return prefix.concat(substring, other).slice(0, 100);
  }
  function updateParamContext(contextEl, name) {
    if (!contextEl) return;
    const p = findParamByName(name);
    if (!p) {
      const entered = String(name || '').trim();
      if (entered && currentParamList && currentParamList.length) {
        contextEl.style.display = '';
        contextEl.innerHTML = '<div class="param-context-line muted">No matching parameter in this model</div>';
      } else {
        contextEl.textContent = ''; contextEl.style.display = 'none';
      }
      return;
    }
    const reactions = paramReactions(p);
    contextEl.style.display = '';
    if (!reactions.length) { contextEl.textContent = '(no reaction context)'; return; }
    contextEl.innerHTML = '';
    reactions.forEach(r => {
      const line = document.createElement('div');
      line.className = 'param-context-line';
      line.textContent = reactionLine(r);
      contextEl.appendChild(line);
    });
  }
  async function loadParamContextForModel(modelId, plainList) {
    const mid = modelId ? String(modelId) : 'tf7-combined';
    const applyList = list => {
      const ms = $('#modelSelect');
      if (!ms || !ms.value || String(ms.value) === mid) currentParamList = list;
      return list;
    };
    if (Object.prototype.hasOwnProperty.call(paramContextCache, mid) && paramContextCache[mid]) {
      return applyList(paramContextCache[mid]);
    }
    if (paramContextPromises[mid]) {
      try {
        const existing = await paramContextPromises[mid];
        if (existing && existing.length) return applyList(existing);
      } catch (e) { /* fall through to a fresh attempt below */ }
      if (paramContextCache[mid]) return applyList(paramContextCache[mid]);
    }
    const promise = (async () => {
      try {
        const data = await fetchJSON('/api/model/parameters/context?model_id=' + enc(mid));
        const effective = Array.isArray(data) ? normalizeParamList(data) : normalizeParamList(plainList !== undefined ? plainList : cacheParams);
        paramContextCache[mid] = effective;
        return effective;
      } catch (e) {
        const source = plainList !== undefined ? plainList : cacheParams;
        const fallback = normalizeParamList(source || []);
        if (plainList !== undefined || cacheParams) paramContextCache[mid] = fallback;
        return fallback;
      } finally {
        delete paramContextPromises[mid];
      }
    })();
    paramContextPromises[mid] = promise;
    try { return applyList(await promise); } catch (e) { return applyList(normalizeParamList(cacheParams)); }
  }
  function createParamAutocomplete(initialValue, extraClass) {
    const wrap = document.createElement('div');
    wrap.className = 'param-autocomplete';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'param-input' + (extraClass ? ' ' + extraClass : '');
    input.placeholder = 'Type to search parameters…';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('aria-label', 'Parameter');
    input.value = initialValue || '';
    const suggest = document.createElement('div');
    suggest.className = 'param-suggest';
    suggest.setAttribute('role', 'listbox');
    suggest.style.display = 'none';
    wrap.appendChild(input);
    wrap.appendChild(suggest);
    const context = document.createElement('div');
    context.className = 'param-context';
    context.style.display = 'none';
    let activeIndex = -1;
    let matches = [];
    function setActive(idx) {
      if (!matches.length) { activeIndex = -1; return; }
      activeIndex = ((idx % matches.length) + matches.length) % matches.length;
      $$('.param-suggest-row', suggest).forEach((el, i) => {
        el.classList.toggle('active', i === activeIndex);
        el.setAttribute('aria-selected', i === activeIndex ? 'true' : 'false');
        if (i === activeIndex && el.scrollIntoView) { try { el.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ } }
      });
    }
    function closeSuggest() {
      suggest.style.display = 'none';
      activeIndex = -1;
      $$('.param-suggest-row', suggest).forEach(el => { el.classList.remove('active'); el.setAttribute('aria-selected', 'false'); });
    }
    function selectParam(name) {
      input.value = name || '';
      closeSuggest();
      updateParamContext(context, input.value);
    }
    function renderSuggest(list) {
      matches = list || [];
      activeIndex = -1;
      suggest.innerHTML = '';
      if (!matches.length) { suggest.style.display = 'none'; return; }
      matches.forEach(p => {
        const rowEl = document.createElement('div');
        rowEl.className = 'param-suggest-row';
        rowEl.setAttribute('role', 'option');
        rowEl.setAttribute('aria-selected', 'false');
        rowEl.setAttribute('data-name', p.name);
        const nameEl = document.createElement('strong');
        nameEl.className = 'param-suggest-name';
        nameEl.textContent = p.name;
        rowEl.appendChild(nameEl);
        const ctxEl = document.createElement('span');
        ctxEl.className = 'param-suggest-context';
        ctxEl.textContent = paramSuggestionLine(p);
        rowEl.appendChild(ctxEl);
        rowEl.addEventListener('mousedown', e => { e.preventDefault(); });
        rowEl.addEventListener('click', () => selectParam(p.name));
        suggest.appendChild(rowEl);
      });
      suggest.style.display = 'block';
    }
    function openSuggest() {
      const q = String(input.value || '').trim();
      if (q.length < 2) renderSuggest((currentParamList || []).slice(0, 8));
      else renderSuggest(paramMatchesForQuery(q));
    }
    input.addEventListener('focus', () => openSuggest());
    input.addEventListener('input', () => {
      const v = String(input.value || '').trim();
      if (!v) { context.textContent = ''; context.style.display = 'none'; }
      else {
        const p = findParamByName(v);
        if (p && p.name === v) updateParamContext(context, v);
        else if (!p) { context.textContent = ''; context.style.display = 'none'; }
      }
      if (v.length >= 2) openSuggest();
      else closeSuggest();
    });
    input.addEventListener('blur', () => closeSuggest());
    input.addEventListener('keydown', e => {
      const open = suggest.style.display === 'block';
      if (e.key === 'Escape' || e.key === 'Esc') {
        if (open) { e.preventDefault(); closeSuggest(); }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!open) { openSuggest(); if (matches.length) setActive(0); }
        else setActive(activeIndex + 1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!open) { openSuggest(); if (matches.length) setActive(matches.length - 1); }
        else if (activeIndex < 0) setActive(matches.length - 1);
        else setActive(activeIndex - 1);
        return;
      }
      if (e.key === 'Enter') {
        if (open && matches.length) {
          e.preventDefault();
          const idx = activeIndex >= 0 ? activeIndex : 0;
          selectParam(matches[idx].name);
        }
      }
    });
    const api = {
      wrap, input, suggest, context,
      selectParam,
      open: openSuggest,
      close: closeSuggest,
      isOpen: () => suggest.style.display === 'block',
      getMatches: () => matches.slice(),
      setValue: name => { input.value = name || ''; updateParamContext(context, input.value); },
      refreshContext: () => updateParamContext(context, input.value)
    };
    if (initialValue) updateParamContext(context, initialValue);
    return api;
  }
  function refreshParamAutocompleteContexts() {
    $$('.target-row, .mutation-row').forEach(row => {
      const ac = row._paramAutocomplete;
      if (ac && ac.refreshContext) ac.refreshContext();
      else {
        const inp = $('.param-input', row), ctx = $('.param-context', row);
        if (inp && ctx) updateParamContext(ctx, inp.value);
      }
    });
  }
  function populateTreatmentParamSelects() { refreshParamAutocompleteContexts(); }
  /* --- treatment targets --- */
  function addTreatmentRow(param, mult) {
    const host = $('#treatmentTargets');
    if (!host) return null;
    const row = document.createElement('div');
    row.className = 'target-row';
    const ac = createParamAutocomplete(param || '', '');
    row.appendChild(ac.wrap);
    const multInput = document.createElement('input');
    multInput.type = 'number';
    multInput.step = 'any';
    multInput.className = 'param-mult';
    multInput.value = mult === undefined ? 1 : mult;
    multInput.setAttribute('aria-label', 'Multiplier');
    row.appendChild(multInput);
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'small danger-ghost del-target';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => {
      row.remove();
      if (!$$('.target-row', host).length) addTreatmentRow('', 1);
    });
    row.appendChild(removeBtn);
    row.appendChild(ac.context);
    row._paramAutocomplete = ac;
    host.appendChild(row);
    ac.refreshContext();
    return row;
  }
  addTreatmentRow('', 1);
  $('#addTargetBtn').addEventListener('click', () => addTreatmentRow('', 1));
  $('#treatmentPreset').addEventListener('change', e => {
    const name = e.target.value;
    const preset = (cacheTreatments || []).find(t => t && t.name === name);
    if (!preset) return;
    if (preset.start_h !== null && preset.start_h !== undefined) $('#treatStart').value = preset.start_h;
    $('#treatName').value = preset.name || '';
    $('#treatmentTargets').innerHTML = '';
    const targets = Array.isArray(preset.targets) ? preset.targets : [];
    if (targets.length) targets.forEach(t => {
      const rawName = Array.isArray(t) ? t[0] : '';
      addTreatmentRow(resolveParamTargetName(rawName), Array.isArray(t) ? t[1] : 1);
    });
    else addTreatmentRow('', 1);
  });

  /* --- model selector & custom model --- */
  function updateModelInfo() {
    const sel = $('#modelSelect');
    const info = $('#modelInfo');
    if (!sel || !info) return;
    const model = findModelById(cacheModelsData, sel.value);
    info.textContent = model ? modelInfoText(model) : '';
  }
  function rebuildModelOptions(preferredId) {
    const sel = $('#modelSelect');
    if (!sel) return;
    const prev = preferredId ? String(preferredId) : sel.value;
    let data = cacheModelsData;
    if (!data || (!(data.predefined || []).length && !(data.custom || []).length)) {
      data = { predefined: [{ id: 'tf7-combined', name: 'TF7 combined model (default)', predefined: true, modules: [], linking: 'linking2023' }], custom: [] };
      cacheModelsData = data;
    }
    const models = allModelsList(data);
    sel.innerHTML = models.map(m => '<option value="' + esc(modelOptionId(m)) + '">' + esc(m.name || modelOptionId(m)) + '</option>').join('');
    if (prev && models.some(m => modelOptionId(m) === prev)) sel.value = prev;
    else if (models.some(m => modelOptionId(m) === 'tf7-combined')) sel.value = 'tf7-combined';
    else if (models.length) sel.value = modelOptionId(models[0]);
    updateModelInfo();
  }
  async function refreshModelSelector(preferredId, preferredName, manifest) {
    let fetched = cacheModelsData;
    try {
      const data = await fetchJSON('/api/models');
      fetched = normalizeModelsData(data);
      cacheModelsData = fetched;
    } catch (e) { fetched = cacheModelsData; }
    let wantId = preferredId ? String(preferredId) : '';
    if (!wantId && manifest) wantId = manifest.id ? String(manifest.id) : (manifest.model_id ? String(manifest.model_id) : '');
    if (!wantId && preferredName && fetched) {
      const byName = allModelsList(fetched).find(m => m && m.name === preferredName);
      if (byName) wantId = modelOptionId(byName);
    }
    if (wantId && fetched && !findModelById(fetched, wantId)) {
      const synth = {
        id: wantId,
        name: (manifest && manifest.name) || preferredName || wantId,
        modules: manifest ? modelModuleNames(manifest) : [],
        linking: manifest ? modelLinkingName(manifest) : '',
        created: (manifest && manifest.created) || '',
        callbacks: manifest ? manifest.callbacks : undefined
      };
      fetched.custom = (fetched.custom || []).concat([synth]);
      cacheModelsData = fetched;
    }
    rebuildModelOptions(wantId || undefined);
    const selAfter = $('#modelSelect');
    const midAfter = selAfter && selAfter.value ? String(selAfter.value) : 'tf7-combined';
    await loadParamContextForModel(midAfter, cacheParams || undefined);
    refreshParamAutocompleteContexts();
  }
  const modelSelectEl = $('#modelSelect');
  if (modelSelectEl) modelSelectEl.addEventListener('change', () => {
    builderExtraPayload = {};
    updateModelInfo();
    const mid = modelSelectEl.value ? String(modelSelectEl.value) : 'tf7-combined';
    const mm = findModelById(cacheModelsData, mid);
    syncSignalCurvesForModel(mm || {});
    loadParamContextForModel(mid, cacheParams || undefined).then(() => refreshParamAutocompleteContexts());
  });
  rebuildModelOptions();
  const defineToggle = $('#defineModelToggle');
  const customPanel = $('#customModelPanel');
  if (defineToggle && customPanel) {
    defineToggle.addEventListener('click', () => {
      const nowHidden = customPanel.classList.toggle('hidden-section');
      defineToggle.setAttribute('aria-expanded', String(!nowHidden));
    });
  }
  function addCustomModuleCard() {
    const host = $('#customModulesList');
    if (!host) return null;
    const card = document.createElement('div');
    card.className = 'custom-module-card';
    card.innerHTML =
      '<div class="grid-form">' +
        '<label class="field"><span class="lbl">Module name</span><input type="text" class="custom-module-name"></label>' +
      '</div>' +
      '<div class="grid-form" style="margin-top:10px">' +
        '<label class="field"><span class="lbl">Reactions</span><input type="file" class="custom-module-reactions"></label>' +
        '<label class="field"><span class="lbl">Rate laws</span><input type="file" class="custom-module-rate-laws"></label>' +
        '<label class="field"><span class="lbl">Parameters</span><input type="file" class="custom-module-parameters"></label>' +
      '</div>' +
      '<div class="btn-row"><button type="button" class="small danger-ghost custom-module-remove">Remove</button></div>';
    $('.custom-module-remove', card).addEventListener('click', () => card.remove());
    host.appendChild(card);
    return card;
  }
  addCustomModuleCard();
  const addCustomModuleBtn = $('#addCustomModule');
  if (addCustomModuleBtn) addCustomModuleBtn.addEventListener('click', () => addCustomModuleCard());
  /* --- custom model callbacks editor --- */
  function callbackFieldValue(id) { const el = $('#' + id); return el ? String(el.value || '') : ''; }
  function syncCallbackDisabled(cfg) {
    const onEl = $('#' + cfg.onId);
    const enabled = !!(onEl && onEl.checked);
    cfg.fieldIds.forEach(id => { const el = $('#' + id); if (el) el.disabled = !enabled; });
  }
  function collectCustomCallbacks() {
    const out = {};
    CALLBACK_ROLES.forEach(cfg => {
      const onEl = $('#' + cfg.onId);
      if (!onEl || !onEl.checked) return;
      if (cfg.role === 'switch') {
        out.switch = { condition: callbackFieldValue('cbSwitchCond').trim(), affect_up: callbackFieldValue('cbSwitchUp').trim(), affect_down: callbackFieldValue('cbSwitchDown').trim() };
      } else if (cfg.role === 'division') {
        out.division = { condition: callbackFieldValue('cbDivCond').trim(), affect: callbackFieldValue('cbDivAffect').trim() };
      } else if (cfg.role === 'death') {
        out.death = { condition: callbackFieldValue('cbDeathCond').trim(), affect: callbackFieldValue('cbDeathAffect').trim() };
      }
    });
    return out;
  }
  CALLBACK_ROLES.forEach(cfg => {
    const onEl = $('#' + cfg.onId);
    if (onEl) onEl.addEventListener('change', () => syncCallbackDisabled(cfg));
    syncCallbackDisabled(cfg);
  });
  $$('[data-callback-reset]').forEach(btn => btn.addEventListener('click', () => {
    const role = btn.getAttribute('data-callback-reset');
    const cfg = CALLBACK_ROLES.find(c => c.role === role);
    if (!cfg) return;
    cfg.fieldIds.forEach((id, i) => { const el = $('#' + id); if (el) el.value = cfg.defaults[i]; });
  }));
  function fileChosen(input) { return !!(input && input.files && input.files[0]); }
  function customModelValidationError() {
    for (let c = 0; c < CALLBACK_ROLES.length; c++) {
      const cfg0 = CALLBACK_ROLES[c];
      const onEl0 = $('#' + cfg0.onId);
      if (!onEl0 || !onEl0.checked) continue;
      for (let f = 0; f < cfg0.fieldIds.length; f++) {
        if (!callbackFieldValue(cfg0.fieldIds[f]).trim()) return 'Callbacks: ' + cfg0.label + ' - ' + cfg0.fieldLabels[f] + ' is required when enabled.';
      }
    }
    const nameInput = $('#customModelName');
    const modelName = nameInput ? String(nameInput.value || '').trim() : '';
    if (!modelName) return 'Model name is required.';
    const linkNameInput = $('#customLinkName');
    const linkingName = linkNameInput ? String(linkNameInput.value || '').trim() : '';
    if (!linkingName) return 'Linking module name is required.';
    if (!fileChosen($('#linkReactions'))) return 'Linking module: please choose a Reactions file.';
    if (!fileChosen($('#linkRateLaws'))) return 'Linking module: please choose a Rate laws file.';
    if (!fileChosen($('#linkParameters'))) return 'Linking module: please choose a Parameters file.';
    const host = $('#customModulesList');
    const cards = host ? $$('.custom-module-card', host) : [];
    if (!cards.length) return 'Add at least one module.';
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const nameEl = $('.custom-module-name', card);
      const mName = nameEl ? String(nameEl.value || '').trim() : '';
      if (!mName) return 'Module ' + (i + 1) + ' name is required.';
      if (!fileChosen($('.custom-module-reactions', card))) return 'Module ' + (i + 1) + ' (' + mName + '): please choose a Reactions file.';
      if (!fileChosen($('.custom-module-rate-laws', card))) return 'Module ' + (i + 1) + ' (' + mName + '): please choose a Rate laws file.';
      if (!fileChosen($('.custom-module-parameters', card))) return 'Module ' + (i + 1) + ' (' + mName + '): please choose a Parameters file.';
    }
    return '';
  }
  async function modulePayloadFromInputs(name, reactionsInput, rateLawsInput, parametersInput) {
    return {
      name,
      reactions: await readFileText(reactionsInput.files[0]),
      rate_laws: await readFileText(rateLawsInput.files[0]),
      parameters: await readFileText(parametersInput.files[0])
    };
  }
  const saveCustomModelBtn = $('#saveCustomModel');
  if (saveCustomModelBtn) {
    saveCustomModelBtn.addEventListener('click', async () => {
      const errEl = $('#customModelError');
      const successEl = $('#customModelSuccess');
      const panel = $('#customModelPanel');
      if (successEl) { successEl.textContent = ''; successEl.style.display = 'none'; }
      if (errEl) errEl.textContent = '';
      const validationError = customModelValidationError();
      if (validationError) {
        if (errEl) errEl.textContent = validationError;
        return;
      }
      saveCustomModelBtn.disabled = true;
      try {
        const modelName = String($('#customModelName').value || '').trim();
        const linkingName = String($('#customLinkName').value || '').trim();
        const linking = await modulePayloadFromInputs(linkingName, $('#linkReactions'), $('#linkRateLaws'), $('#linkParameters'));
        const host = $('#customModulesList');
        const cards = host ? $$('.custom-module-card', host) : [];
        const modules = [];
        for (let i = 0; i < cards.length; i++) {
          const card = cards[i];
          modules.push(await modulePayloadFromInputs(
            String($('.custom-module-name', card).value || '').trim(),
            $('.custom-module-reactions', card),
            $('.custom-module-rate-laws', card),
            $('.custom-module-parameters', card)
          ));
        }
        const payload = { name: modelName, modules, linking };
        const callbacksPayload = collectCustomCallbacks();
        if (callbacksPayload && Object.keys(callbacksPayload).length) payload.callbacks = callbacksPayload;
        const res = await fetch('/api/models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        let data = null;
        try { data = await res.json(); } catch (e) { data = null; }
        if (!res.ok) {
          const msg = (data && data.error) ? String(data.error) : ('Could not save model (HTTP ' + res.status + ')');
          if (errEl) errEl.textContent = msg;
          return;
        }
        const newId = data && (data.id || data.model_id || data.modelId);
        const savedName = (data && data.name) || modelName;
        if (successEl) { successEl.textContent = 'Custom model "' + savedName + '" saved.'; successEl.style.display = ''; }
        await refreshModelSelector(newId ? String(newId) : '', modelName, data || {});
        if (panel) panel.classList.add('hidden-section');
        const toggle = $('#defineModelToggle');
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
        if (errEl) errEl.textContent = '';
        if (successEl) { successEl.textContent = 'Custom model "' + savedName + '" saved.'; successEl.style.display = ''; }
      } catch (err) {
        if (errEl) errEl.textContent = err && err.message ? err.message : String(err);
      } finally {
        saveCustomModelBtn.disabled = false;
      }
    });
  }

  /* --- mutations --- */
  function addMutationRow(param, mult) {
    const host = $('#mutationRows');
    if (!host) return null;
    const row = document.createElement('div');
    row.className = 'mutation-row';
    const ac = createParamAutocomplete(param || '', 'mutation-param');
    row.appendChild(ac.wrap);
    const multInput = document.createElement('input');
    multInput.type = 'number';
    multInput.step = 'any';
    multInput.className = 'mutation-mult param-mult';
    multInput.value = mult === undefined ? 1 : mult;
    multInput.setAttribute('aria-label', 'Multiplier');
    row.appendChild(multInput);
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'small danger-ghost mutation-remove';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => row.remove());
    row.appendChild(removeBtn);
    row.appendChild(ac.context);
    row._paramAutocomplete = ac;
    host.appendChild(row);
    ac.refreshContext();
    return row;
  }
  function populateMutationParamSelects() { refreshParamAutocompleteContexts(); }
  const addMutationBtn = $('#addMutation');
  if (addMutationBtn) addMutationBtn.addEventListener('click', () => addMutationRow('', 1));

  /* --- condition tabs: model/parameters/species shared; curves, treatment and mutations per condition --- */
  const conditionState = {
    conditions: [{ id: 1, name: 'Condition 1', curves: null, treatment: null, mutations: null }],
    activeId: 1,
    seq: 1
  };
  function activeCondition() {
    return conditionState.conditions.find(c => c.id === conditionState.activeId) || conditionState.conditions[0] || null;
  }
  function copyJsonValue(x) {
    if (x === null || x === undefined) return x;
    try { return JSON.parse(JSON.stringify(x)); } catch (e) { return x; }
  }
  function collectConditionCurves() {
    const out = {};
    builderCurveOrder.forEach(c => {
      const ss = editors[c + ':SS'], tc = editors[c + ':TC'];
      if (!ss || !tc) return;
      const entry = {};
      [['SS', ss], ['TC', tc]].forEach(pair => {
        const ed = pair[1];
        entry[pair[0]] = {
          points: deepCopyPoints(ed.points || [[0, 0]]),
          preset: ed.presetSel ? String(ed.presetSel.value || '') : '',
          imported: !!ed._importedPointsSet
        };
      });
      out[c] = entry;
    });
    return out;
  }
  function collectConditionTreatment() {
    const presetSel = $('#treatmentPreset');
    const targets = $$('#treatmentTargets .target-row').map(row => {
      const inp = $('.param-input', row);
      const p = inp ? String(inp.value || '').trim() : '';
      const multEl = $('.param-mult', row);
      return p ? [p, num(multEl ? multEl.value : 1, 1)] : null;
    }).filter(Boolean);
    return {
      preset: presetSel ? String(presetSel.value || '') : '',
      name: $('#treatName') ? String($('#treatName').value || '').trim() : '',
      start_h: num(($('#treatStart') || {}).value, 0),
      targets: targets
    };
  }
  function collectConditionMutations() {
    return $$('#mutationRows .mutation-row').map(row => {
      const inp = $('.param-input', row) || $('.mutation-param', row);
      const p = inp ? String(inp.value || '').trim() : '';
      const multEl = $('.mutation-mult', row) || $('input[type="number"]', row);
      return p ? [p, num(multEl ? multEl.value : 1, 1)] : null;
    }).filter(Boolean);
  }
  function snapshotActiveCondition() {
    const cond = activeCondition();
    if (!cond) return;
    const nameEl = $('#conditionName');
    if (nameEl) {
      const nm = String(nameEl.value || '').trim();
      cond.name = nm || ('Condition ' + (conditionState.conditions.indexOf(cond) + 1));
    }
    cond.curves = collectConditionCurves();
    cond.treatment = collectConditionTreatment();
    if ($('#mutationRows')) cond.mutations = collectConditionMutations();
    else if (!Array.isArray(cond.mutations)) cond.mutations = [];
  }
  function renderConditionTabs() {
    const host = $('#conditionTabs');
    if (!host) return;
    host.innerHTML = '';
    conditionState.conditions.forEach((cond, idx) => {
      const tab = document.createElement('div');
      tab.className = 'condition-tab' + (cond.id === conditionState.activeId ? ' active' : '');
      tab.setAttribute('role', 'presentation');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'condition-tab-label';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', cond.id === conditionState.activeId ? 'true' : 'false');
      btn.textContent = String(cond.name || ('Condition ' + (idx + 1)));
      btn.title = 'Switch to ' + String(cond.name || ('Condition ' + (idx + 1)));
      btn.addEventListener('click', () => selectCondition(cond.id));
      tab.appendChild(btn);
      if (conditionState.conditions.length > 1) {
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'condition-tab-close';
        x.textContent = '×';
        x.title = 'Remove condition';
        x.setAttribute('aria-label', 'Remove ' + String(cond.name || ('Condition ' + (idx + 1))));
        x.addEventListener('click', e => { e.stopPropagation(); removeCondition(cond.id); });
        tab.appendChild(x);
      }
      host.appendChild(tab);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.id = 'addConditionTab';
    add.className = 'condition-tab-add';
    add.textContent = '+ Add condition';
    add.title = 'Add another condition (copies the current condition settings; shared model/parameters/species stay the same)';
    add.addEventListener('click', addCondition);
    host.appendChild(add);
  }
  function loadConditionToDom(cond) {
    if (!cond) return;
    const nameEl = $('#conditionName');
    if (nameEl) nameEl.value = String(cond.name || '');
    const curves = cond.curves && typeof cond.curves === 'object' ? cond.curves : {};
    builderCurveOrder.slice().forEach(c => removeBuilderCurve(c));
    const names = Object.keys(curves);
    ['TLR', 'BCR', 'NIK'].forEach(c => { if (names.indexOf(c) === -1) names.push(c); });
    names.forEach(c => addBuilderCurve(c));
    names.forEach(c => {
      const entry = curves[c] || {};
      ['SS', 'TC'].forEach(ph => {
        const ed = editors[c + ':' + ph];
        if (!ed) return;
        const raw = entry[ph];
        const isArray = Array.isArray(raw);
        const saved = (!isArray && raw && typeof raw === 'object') ? raw : {};
        const rawPts = isArray ? raw : saved.points;
        const hasPts = Array.isArray(rawPts) && rawPts.length > 0;
        const pts = hasPts ? deepCopyPoints(rawPts) : zeroCurvePoints();
        const desired = hasPts ? curvePresetMatch(c, ph, pts) : 'none';
        const opts = Array.from(ed.presetSel.options);
        const val = opts.some(o => o.value === desired) ? desired : (desired === 'none' ? 'none' : 'custom');
        ed.presetSel.value = val;
        if (val === 'none') {
          ed._importedPointsSet = false;
          ed.points = zeroCurvePoints();
          renderEditorRows(ed);
        } else {
          ed._importedPointsSet = val === 'custom' && hasPts && (isArray || !!saved.imported);
          setEditorPoints(ed, pts);
        }
        syncCurveEditorVisibility(ed);
      });
    });
    const trt = cond.treatment && typeof cond.treatment === 'object' ? cond.treatment : {};
    const presetSel = $('#treatmentPreset');
    if (presetSel) {
      const want = String(trt.preset || '');
      presetSel.value = Array.from(presetSel.options).some(o => o.value === want) ? want : '';
    }
    if ($('#treatName')) $('#treatName').value = trt.name || '';
    if ($('#treatStart')) $('#treatStart').value = (trt.start_h !== undefined && trt.start_h !== null) ? trt.start_h : 0;
    const trtHost = $('#treatmentTargets');
    if (trtHost) {
      trtHost.innerHTML = '';
      const targets = Array.isArray(trt.targets) ? trt.targets : [];
      targets.forEach(t => { if (Array.isArray(t) && t[0]) addTreatmentRow(resolveParamTargetName(String(t[0])), num(t[1], 1)); });
      if (!$$('.target-row', trtHost).length) addTreatmentRow('', 1);
    }
    const mutHost = $('#mutationRows');
    if (mutHost) {
      mutHost.innerHTML = '';
      const muts = Array.isArray(cond.mutations) ? cond.mutations : [];
      muts.forEach(m => { if (Array.isArray(m) && m[0]) addMutationRow(String(m[0]), num(m[1], 1)); });
    }
    const trtCard = $('#conditionTreatmentSection');
    if (trtCard) {
      const hasTrt = !!(trt && (String(trt.preset || '').trim() || String(trt.name || '').trim() ||
        Number(trt.start_h || 0) !== 0 || (Array.isArray(trt.targets) && trt.targets.length)));
      trtCard.open = hasTrt;
    }
    const mutCard = $('#mutationsCard');
    if (mutCard) mutCard.open = Array.isArray(cond.mutations) && cond.mutations.length > 0;
    refreshParamAutocompleteContexts();
    renderConditionTabs();
  }
  function selectCondition(id) {
    if (id === conditionState.activeId) return;
    if (!conditionState.conditions.some(c => c.id === id)) return;
    snapshotActiveCondition();
    conditionState.activeId = id;
    loadConditionToDom(activeCondition());
  }
  function addCondition() {
    snapshotActiveCondition();
    const base = activeCondition();
    conditionState.seq += 1;
    let name = 'Condition ' + conditionState.seq;
    let tries = 0;
    while (conditionState.conditions.some(c => c.name === name) && tries < 100) {
      conditionState.seq += 1;
      name = 'Condition ' + conditionState.seq;
      tries++;
    }
    const copy = base
      ? copyJsonValue({ curves: base.curves || {}, treatment: base.treatment || {}, mutations: base.mutations || [] })
      : { curves: {}, treatment: {}, mutations: [] };
    copy.id = conditionState.seq;
    copy.name = name;
    conditionState.conditions.push(copy);
    conditionState.activeId = copy.id;
    loadConditionToDom(copy);
  }
  function removeCondition(id) {
    if (conditionState.conditions.length <= 1) return;
    const idx = conditionState.conditions.findIndex(c => c.id === id);
    if (idx === -1) return;
    const wasActive = conditionState.conditions[idx].id === conditionState.activeId;
    conditionState.conditions.splice(idx, 1);
    if (wasActive) {
      const next = conditionState.conditions[Math.min(idx, conditionState.conditions.length - 1)];
      conditionState.activeId = next.id;
      loadConditionToDom(next);
    } else {
      renderConditionTabs();
    }
  }
  const conditionNameInput = $('#conditionName');
  if (conditionNameInput) conditionNameInput.addEventListener('input', () => {
    const cond = activeCondition();
    if (!cond) return;
    cond.name = String(conditionNameInput.value || '').trim() || cond.name;
    renderConditionTabs();
  });
  renderConditionTabs();

  /* --- notebook-sheet model import --- */
  const importState = { analysis: null, content: '', notebookName: '', resolvedModelId: null, applied: false, busy: false, autoJobName: '', uncombined: null, fileMode: 'modules', analyses: [], batchConditions: false, conditionsPopulated: false };
  const importPanel = $('#importModelPanel');
  const importToggle = $('#importModelToggle');
  if (importToggle && importPanel) {
    importToggle.addEventListener('click', () => {
      const nowHidden = importPanel.classList.toggle('hidden-section');
      importToggle.setAttribute('aria-expanded', String(!nowHidden));
    });
  }
  function importSignalSummary(signals) {
    const sigs = signals || {};
    const keys = Object.keys(sigs);
    if (!keys.length) return 'none detected';
    return keys.map(k => {
      const d = sigs[k] || {};
      const phases = ['SS', 'TC'].filter(ph => d[ph] && d[ph].function).map(ph => curvePhaseLabel(ph) + ': ' + d[ph].function);
      return k.toUpperCase() + (phases.length ? ' (' + phases.join(', ') + ')' : '');
    }).join('; ');
  }
  function renderImportSummary(a) {
    const host = $('#importNotebookSummary');
    if (!host) return;
    const p = a.parameters || {};
    const bits = [];
    if (p.numCells !== null && p.numCells !== undefined) bits.push('numCells = ' + esc(p.numCells));
    if (p.maxTimeTC_min !== null && p.maxTimeTC_min !== undefined) bits.push('maxTimeTC = ' + esc(p.maxTimeTC_min) + ' min' + (p.duration_h !== null && p.duration_h !== undefined ? ' (' + esc(p.duration_h) + ' h)' : ''));
    if (p.divCV !== null && p.divCV !== undefined) bits.push('divCV = ' + esc(p.divCV));
    if (p.maxGens !== null && p.maxGens !== undefined) bits.push('maxGens = ' + esc(p.maxGens));
    if (p.preCV !== null && p.preCV !== undefined) bits.push('preCV = ' + esc(p.preCV));
    if (p.preSimTime_min !== null && p.preSimTime_min !== undefined) bits.push('preSimTime = ' + esc(p.preSimTime_min) + ' min');
    const conds = Array.isArray(a.conditions) ? a.conditions : [];
    let html = '<div class="linking-module-card" style="margin-top:10px">' +
      '<h3>Detected notebook contents</h3>' +
      '<p style="font-size:13px;margin:4px 0"><strong>Modules (' + esc(a.n_modules || (a.modules || []).length) + '):</strong> ' + esc((a.modules || []).join(', ') || '—') + '</p>' +
      '<p style="font-size:13px;margin:4px 0"><strong>Linking module:</strong> ' + esc(a.linking || 'linking2023') + '</p>' +
      '<p style="font-size:13px;margin:4px 0"><strong>Parameters:</strong> ' + (bits.length ? bits.join(' · ') : '—') + '</p>' +
      '<p style="font-size:13px;margin:4px 0"><strong>Input signals:</strong> ' + esc(importSignalSummary(a.signals)) + '</p>';
    const cbs = a.callbacks || {};
    const cbBits = [];
    if (cbs.switch) cbBits.push('Rb / ribosome switch (condition, affect!, affectNeg!)');
    if (cbs.division) cbBits.push('Cell division (conditionCdh → affectCdh!' + (cbs.division.affect_no_new_cells ? ' + steady-state affectCdhNoNewCells!' : '') + ')');
    if (cbs.death) cbBits.push('Cell death (conditionCPARP → affectCPARP!)');
    (cbs.extra_deaths || []).forEach(d => cbBits.push('Additional cell death ' + d.name + ' (condition' + d.name + ' → affect' + d.name + '!)'));
    html += '<p style="font-size:13px;margin:4px 0"><strong>Callbacks:</strong> ' + (cbBits.length ? esc(cbBits.join('; ')) + ' — imported and linked to cell division / cell death' : 'none detected') + '</p>' +
      '<p style="font-size:13px;margin:4px 0"><strong>Conditions:</strong> ' + (conds.length ? conds.length + ' active condition' + (conds.length === 1 ? '' : 's') + ' detected' : 'none active') + '</p>';
    const anList = Array.isArray(a.analyses) ? a.analyses : [];
    if (anList.length) {
      const anTitles = anList.map(x => x.title || x.display_name || x.species || x.type || 'analysis');
      html += '<p style="font-size:13px;margin:4px 0"><strong>Detected analyses (' + anList.length + '):</strong> ' + esc(anTitles.join('; ')) + ' — these plots will be generated automatically and shown with results.</p>';
    }
    if (conds.length) {
      html += '<div class="import-conditions-summary" style="margin-top:8px"><p style="font-size:13px;margin:4px 0"><strong>Conditions (' + conds.length + ') — automatically loaded as condition tabs in the run builder:</strong></p>' +
        '<ul style="margin:4px 0 4px 18px;font-size:12.5px;color:#334155">' +
        conds.map((c, i) => '<li><strong>' + esc(c.name || ('Condition ' + (i + 1))) + '</strong> — ' + ((c.mutations || []).length) + ' mutation' + (((c.mutations || []).length) === 1 ? '' : 's') + '</li>').join('') +
        '</ul><p class="muted" style="font-size:12px;margin:4px 0">Model, run parameters and species storage stay shared; signalling curves, treatment and mutations are kept per condition tab.</p></div>';
    }
    const extra = Object.keys(a.signals || {}).filter(k => ['tlr', 'bcr', 'nik'].indexOf(k) === -1);
    if (extra.length) {
      const sp = a.signal_parameters || {};
      const extraInfo = extra.map(sv => {
        const canon = Object.keys(sp).find(k => k.toLowerCase() === sv.toLowerCase()) || sv.toUpperCase();
        const target = sp[canon];
        return canon + (target ? ' → ' + target : '');
      }).join(', ');
      html += '<p class="muted" style="font-size:12.5px;margin-top:6px">Additional time-dependent input curves detected: <strong>' + esc(extraInfo) + '</strong>. Importing adds matching steady state / time course curve editors to the Signalling curves section with the imported shapes.</p>';
    }
    if (a.curve_error) html += '<p class="error-text" style="font-size:12.5px">Curve evaluation warning: ' + esc(a.curve_error) + '</p>';
    html += '</div>';
    host.innerHTML = html;
    host.classList.remove('hidden-section');
  }
  function setImportedEditorPoints(editor, pts) {
    if (!editor || !Array.isArray(pts) || !pts.length) return;
    editor._importedPointsSet = true;
    if (editor.presetSel) editor.presetSel.value = 'custom';
    setEditorPoints(editor, pts);
    syncCurveEditorVisibility(editor);
  }
  function applyImportedSheet(condIdx) {
    const a = importState.analysis;
    if (!a) return;
    const p = a.parameters || {};
    if (p.numCells !== null && p.numCells !== undefined && Number(p.numCells) >= 1) $('#nFounders').value = Math.round(Number(p.numCells));
    if (p.duration_h !== null && p.duration_h !== undefined && Number(p.duration_h) > 0) $('#durationH').value = num(p.duration_h);
    if (p.divCV !== null && p.divCV !== undefined && Number.isFinite(Number(p.divCV))) {
      const dv = Number(p.divCV);
      const sel = $('#divCVSel');
      const match = Array.from(sel.options).some(o => o.value !== 'custom' && Math.abs(Number(o.value) - dv) < 1e-12);
      if (match) sel.value = Array.from(sel.options).find(o => o.value !== 'custom' && Math.abs(Number(o.value) - dv) < 1e-12).value;
      else { sel.value = 'custom'; $('#divCVCustom').value = dv; }
      $('#divCVCustWrap').classList.toggle('hidden-section', sel.value !== 'custom');
    }
    const conds = Array.isArray(a.conditions) ? a.conditions : [];
    const cond = conds[condIdx] || null;
    const jobEl = $('#jobName');
    if (cond && jobEl && !importState.batchConditions) {
      const curJob = String(jobEl.value || '').trim();
      if (!curJob || curJob === importState.autoJobName) {
        jobEl.value = cond.name;
        importState.autoJobName = cond.name;
      }
    }
    const sp = a.signal_parameters || {};
    function canonicalSignalKey(kind) {
      const lower = String(kind || '').toLowerCase();
      const found = Object.keys(sp).find(k => k.toLowerCase() === lower);
      return found || String(kind || '').toUpperCase();
    }
    const signalKinds = new Map();
    function addSignalKind(kind) {
      if (!kind) return;
      const canon = canonicalSignalKey(kind);
      if (!signalKinds.has(canon)) signalKinds.set(canon, String(kind).toLowerCase());
    }
    ['tlr', 'bcr', 'nik'].forEach(addSignalKind);
    Object.keys(a.signals || {}).forEach(addSignalKind);
    Object.keys(sp).forEach(addSignalKind);
    if (cond && cond.signals) Object.keys(cond.signals).forEach(addSignalKind);
    const keepSignals = new Set(signalKinds.keys());
    resetExtraBuilderCurves(keepSignals);
    signalKinds.forEach((lowerKey, curveName) => addBuilderCurve(curveName));
    function hasNonZeroCurve(entry) {
      return !!(entry && Array.isArray(entry.points) && entry.points.some(p => Math.abs(Number(p[1])) > 1e-12));
    }
    signalKinds.forEach((lowerKey, curveName) => {
      const cs = (cond && cond.signals) ? (cond.signals[lowerKey] || cond.signals[curveName]) : null;
      const as = a.signals ? (a.signals[lowerKey] || a.signals[curveName]) : null;
      const isExtra = ['TLR', 'BCR', 'NIK'].indexOf(curveName) === -1;
      ['SS', 'TC'].forEach(ph => {
        let entry = (cs && cs[ph]) || (as && as[ph]);
        if (isExtra && cs && cs[ph] && as && as[ph] && !hasNonZeroCurve(cs[ph]) && hasNonZeroCurve(as[ph])) {
          // For additional imported signals keep the shape defined by the notebook signal
          // function when the condition only uses a zero placeholder array.
          entry = as[ph];
        }
        if (entry && Array.isArray(entry.points) && entry.points.length) {
          setImportedEditorPoints(editors[curveName + ':' + ph], entry.points);
        }
      });
    });
    const mutHost = $('#mutationRows');
    if (mutHost) {
      mutHost.innerHTML = '';
      const muts = (cond && Array.isArray(cond.mutations)) ? cond.mutations : [];
      let added = 0;
      muts.forEach(m => {
        if (!Array.isArray(m) || !m[0]) return;
        const pname = String(m[0]);
        if (pname === 'k1_MYD88SELFACTIVATION-TLR') return; // forced to zero by the engines
        addMutationRow(pname, num(m[1], 1));
        added++;
      });
      if (!added) addMutationRow('', 1);
      const mutCardEl = $('#mutationsCard');
      if (mutCardEl && added) mutCardEl.open = true;
    }
    if (cond) {
      const activeCond = activeCondition();
      if (activeCond) {
        if (cond.name) activeCond.name = String(cond.name);
        activeCond.mutations = Array.isArray(cond.mutations) ? copyJsonValue(cond.mutations) : [];
        const cnEl = $('#conditionName');
        if (cnEl && cond.name) cnEl.value = activeCond.name;
        renderConditionTabs();
      }
    }
    importState.applied = true;
  }
  function populateImportedConditionsFromSheet() {
    const a = importState.analysis;
    if (!a) return 0;
    const conds = Array.isArray(a.conditions) ? a.conditions : [];
    const items = conds.length
      ? conds.map((c, i) => ({ name: String((c && c.name) || ('Condition ' + (i + 1))).trim() || ('Condition ' + (i + 1)) }))
      : [{ name: 'Condition 1' }];
    const jobEl = $('#jobName');
    const prevJob = jobEl ? String(jobEl.value || '').trim() : '';
    const prevAuto = importState.autoJobName;
    const jobWasAuto = !prevJob || prevJob === prevAuto;
    conditionState.conditions = items.map((it, i) => ({
      id: i + 1,
      name: it.name,
      curves: {},
      treatment: { preset: '', name: '', start_h: 0, targets: [] },
      mutations: []
    }));
    conditionState.seq = items.length;
    importState.batchConditions = true;
    try {
      for (let i = 0; i < items.length; i++) {
        conditionState.activeId = conditionState.conditions[i].id;
        // Imported notebook conditions only define curves/mutations; reset treatment so
        // tabs do not inherit shared/previous treatment values.
        const presetSel = $('#treatmentPreset');
        if (presetSel) presetSel.value = '';
        if ($('#treatName')) $('#treatName').value = '';
        if ($('#treatStart')) $('#treatStart').value = 0;
        const trtHost = $('#treatmentTargets');
        if (trtHost) { trtHost.innerHTML = ''; addTreatmentRow('', 1); }
        applyImportedSheet(conds.length ? i : 0);
        conditionState.conditions[i].name = items[i].name;
        const cnEl = $('#conditionName');
        if (cnEl) cnEl.value = items[i].name;
        snapshotActiveCondition();
        conditionState.conditions[i].name = items[i].name;
      }
    } finally {
      importState.batchConditions = false;
    }
    conditionState.activeId = conditionState.conditions[0].id;
    loadConditionToDom(conditionState.conditions[0]);
    if (jobEl) {
      if (jobWasAuto) {
        jobEl.value = items.length === 1 ? items[0].name : '';
        importState.autoJobName = items.length === 1 ? items[0].name : '';
      } else {
        jobEl.value = prevJob;
      }
    }
    renderConditionTabs();
    importState.conditionsPopulated = true;
    return items.length;
  }
  function ensureExtraSignalCurvesForKeys(keys) {
    const core = new Set(['TLR', 'BCR', 'NIK']);
    const want = Array.from(new Set((keys || []).map(k => String(k || '').trim()).filter(Boolean)))
      .filter(k => !core.has(k.toUpperCase()));
    if (!want.length) return;
    const zeroEntry = () => ({
      SS: { points: [[0, 0], [100000, 0]], preset: '', imported: false },
      TC: { points: [[0, 0], [100000, 0]], preset: '', imported: false }
    });
    if (typeof snapshotActiveCondition === 'function') {
      try { snapshotActiveCondition(); } catch (e) {}
    }
    let changed = false;
    (conditionState.conditions || []).forEach(cond => {
      if (!cond.curves || typeof cond.curves !== 'object') cond.curves = {};
      want.forEach(k => {
        if (!cond.curves[k]) { cond.curves[k] = zeroEntry(); changed = true; }
      });
    });
    if (!changed) return;
    const active = typeof activeCondition === 'function' ? activeCondition() : null;
    if (active && typeof loadConditionToDom === 'function' && !importState.batchConditions && $('#conditionTabs')) {
      loadConditionToDom(active);
    }
  }
  function mergeSignalParametersIntoBuilder(extraSp) {
    const spAdd = extraSp && typeof extraSp === 'object' ? extraSp : {};
    if (!Object.keys(spAdd).length) return;
    const a = importState.analysis;
    if (a) {
      a.signal_parameters = Object.assign({}, a.signal_parameters || {}, spAdd);
      if (!importState.conditionsPopulated) return;
    }
    ensureExtraSignalCurvesForKeys(Object.keys(spAdd));
  }
  function modelExtraSignalKeys(manifest) {
    const sp = manifest && manifest.signal_parameters && typeof manifest.signal_parameters === 'object'
      ? manifest.signal_parameters : {};
    const core = new Set(['TLR', 'BCR', 'NIK']);
    const seen = new Set();
    const out = [];
    Object.keys(sp).forEach(k => {
      const name = String(k || '').trim();
      const up = name.toUpperCase();
      if (!name || core.has(up) || seen.has(up)) return;
      seen.add(up);
      out.push(name);
    });
    return out;
  }
  function removeExtraSignalCurvesNotIn(keepKeys) {
    const core = new Set(['TLR', 'BCR', 'NIK']);
    const keepUpper = new Set((keepKeys || []).map(k => String(k || '').toUpperCase()));
    if (typeof snapshotActiveCondition === 'function') {
      try { snapshotActiveCondition(); } catch (e) {}
    }
    let changed = false;
    (conditionState.conditions || []).forEach(cond => {
      if (!cond.curves || typeof cond.curves !== 'object') return;
      Object.keys(cond.curves).forEach(k => {
        const up = String(k || '').toUpperCase();
        if (core.has(up) || keepUpper.has(up)) return;
        delete cond.curves[k];
        changed = true;
      });
    });
    if (changed) {
      const active = typeof activeCondition === 'function' ? activeCondition() : null;
      if (active && typeof loadConditionToDom === 'function' && !importState.batchConditions && $('#conditionTabs')) {
        loadConditionToDom(active);
      } else {
        builderCurveOrder.slice().forEach(c => {
          if (!core.has(c.toUpperCase()) && !keepUpper.has(c.toUpperCase())) removeBuilderCurve(c);
        });
      }
    }
    return changed;
  }
  function syncSignalCurvesForModel(manifest) {
    const required = modelExtraSignalKeys(manifest || {});
    removeExtraSignalCurvesNotIn(required);
    if (required.length) ensureExtraSignalCurvesForKeys(required);
  }
  async function finishImportModel(modelId, modelName, manifest) {
    $('#importNameWrap').classList.add('hidden-section');
    await refreshModelSelector(modelId, modelName, manifest || {});
    importState.resolvedModelId = String(modelId || '');
    importState.analyses = (manifest && Array.isArray(manifest.sheet_analyses) && manifest.sheet_analyses.length)
      ? manifest.sheet_analyses.slice()
      : (importState.analysis && Array.isArray(importState.analysis.analyses) ? importState.analysis.analyses.slice() : []);
    mergeSignalParametersIntoBuilder(manifest && manifest.signal_parameters);
    const nCond = importState.conditionsPopulated ? conditionState.conditions.length : populateImportedConditionsFromSheet();
    importState.conditionsPopulated = true;
    syncSignalCurvesForModel(manifest || {});
    setStatus($('#importModelStatus'), 'Model "' + (modelName || modelId) + '" selected. Applied notebook parameters, input curves and populated ' + nCond + ' condition tab' + (nCond === 1 ? '' : 's') + ' in the run builder.', 'success');
  }
  function currentImportFileMode() {
    const r = $('input[name="importFileMode"]:checked');
    return r ? r.value : 'modules';
  }
  function renderReconstructedModules(data) {
    const host = $('#importModulesList');
    if (!host) return;
    host.innerHTML = '';
    function mkCard(obj, isLink) {
      const card = document.createElement('div');
      card.className = 'custom-module-card import-module-card reconstructed' + (isLink ? ' linking-module-card' : '');
      card.setAttribute('data-module', obj.name || '');
      const rows = obj.rows || {};
      const stats = (rows.reactions !== undefined ? rows.reactions : '') + ' reactions · ' +
        (rows.rate_laws !== undefined ? rows.rate_laws : '') + ' rate laws · ' +
        (rows.parameters !== undefined ? rows.parameters : '') + ' parameters';
      card.innerHTML =
        '<div class="grid-form">' +
          '<label class="field"><span class="lbl">' + (isLink ? 'Linking module' : 'Module') + '</span><input type="text" value="' + esc(obj.name || '') + '" readonly></label>' +
          '<div class="field"><span class="lbl">Rebuilt files</span><div class="muted" style="font-size:12.5px;padding-top:6px">' + esc(stats) + '</div></div>' +
        '</div>' +
        '<details class="reconstructed-files" style="margin-top:8px"><summary style="cursor:pointer;font-size:13px">Show reconstructed ' + esc(obj.name || '') + '/{reactions,rateLaws,parameters}.csv</summary>' +
          '<div class="grid-form" style="margin-top:8px">' +
            '<label class="field"><span class="lbl">reactions.csv</span><textarea readonly rows="8" class="callback-textarea" style="min-height:150px;font-family:monospace;font-size:12px">' + esc(obj.reactions || '') + '</textarea></label>' +
            '<label class="field"><span class="lbl">rateLaws.csv</span><textarea readonly rows="8" class="callback-textarea" style="min-height:150px;font-family:monospace;font-size:12px">' + esc(obj.rate_laws || '') + '</textarea></label>' +
            '<label class="field"><span class="lbl">parameters.csv</span><textarea readonly rows="8" class="callback-textarea" style="min-height:150px;font-family:monospace;font-size:12px">' + esc(obj.parameters || '') + '</textarea></label>' +
          '</div>' +
        '</details>';
      return card;
    }
    (data.modules || []).forEach(m => host.appendChild(mkCard(m, false)));
    if (data.linking) host.appendChild(mkCard(data.linking, true));
    const cnt = $('#importModuleCount');
    if (cnt) cnt.textContent = '(reconstructed from combined files: ' + (data.modules || []).length + ' module' + ((data.modules || []).length === 1 ? '' : 's') + ' + linking)';
    const hint = $('#importModulesHint');
    if (hint) hint.textContent = 'Rebuilt folder structure ready: ' + (data.detected_modules || []).join(', ') + (data.linking ? ' + ' + data.linking.name : '') + '. Press “Import model” to reuse an identical model or name and save these files.';
  }
  function applyImportFileModeUI() {
    const mode = currentImportFileMode();
    importState.fileMode = mode;
    const per = $('#importPerModuleArea'), comb = $('#importCombinedArea');
    if (per) per.classList.toggle('hidden-section', mode !== 'modules');
    if (comb) comb.classList.toggle('hidden-section', mode !== 'combined');
    if (!importState.analysis) return;
    if (mode === 'combined') {
      if (importState.uncombined) {
        renderReconstructedModules(importState.uncombined);
      } else {
        const host = $('#importModulesList');
        if (host) host.innerHTML = '';
        const cnt = $('#importModuleCount');
        if (cnt) cnt.textContent = '';
        const hint = $('#importModulesHint');
        if (hint) hint.textContent = 'Upload the three combined CSVs and press “Uncombine into module files” to rebuild the per-module files.';
      }
    }
  }
  function renderImportFileInputs(a) {
    const host = $('#importModulesList');
    if (!host) return;
    host.innerHTML = '';
    (a.modules || []).forEach(name => {
      const card = document.createElement('div');
      card.className = 'custom-module-card import-module-card';
      card.setAttribute('data-module', name);
      card.innerHTML =
        '<div class="grid-form"><label class="field"><span class="lbl">Module</span><input type="text" value="' + esc(name) + '" readonly></label></div>' +
        '<div class="grid-form" style="margin-top:10px">' +
          '<label class="field"><span class="lbl">Reactions</span><input type="file" class="import-module-reactions"></label>' +
          '<label class="field"><span class="lbl">Rate laws</span><input type="file" class="import-module-rate-laws"></label>' +
          '<label class="field"><span class="lbl">Parameters</span><input type="file" class="import-module-parameters"></label>' +
        '</div>';
      host.appendChild(card);
    });
    const cnt = $('#importModuleCount');
    if (cnt) cnt.textContent = '(' + (a.modules || []).length + ' module' + ((a.modules || []).length === 1 ? '' : 's') + ' × 3 files + linking × 3 files)';
    const hint = $('#importModulesHint');
    if (hint) hint.textContent = 'Choose reactions, rate laws and parameters CSVs for every module detected in the notebook.';
    ['#importLinkReactions', '#importLinkRateLaws', '#importLinkParameters'].forEach(id => { const el = $(id); if (el) el.value = ''; });
    const linkInput = $('#importLinkName');
    if (linkInput) linkInput.value = a.linking || 'linking2023';
    $('#importNameWrap').classList.add('hidden-section');
    const nameInput = $('#importModelName');
    if (nameInput) nameInput.value = '';
    const filesArea = $('#importFilesArea');
    if (filesArea) filesArea.classList.remove('hidden-section');
  }
  async function runUncombineCombined() {
    const statusEl = $('#importCombinedStatus');
    const errEl = $('#importModelError');
    if (errEl) errEl.textContent = '';
    if (!importState.analysis) { setStatus(statusEl, 'Analyze a notebook first.', 'error'); return; }
    try {
      const rx = await readFileText(importFileInput($('#importCombinedReactions'), 'Combined reactions.csv'));
      const rl = await readFileText(importFileInput($('#importCombinedRateLaws'), 'Combined rateLaws.csv'));
      const par = await readFileText(importFileInput($('#importCombinedParameters'), 'Combined parameters.csv'));
      const linkName = String(($('#importLinkName') || {}).value || importState.analysis.linking || 'linking2023').trim() || 'linking2023';
      setStatus(statusEl, 'Uncombining model files into per-module reactions, rate laws and parameters…', 'info');
      const res = await fetchJSON('/api/models/import/uncombine', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reactions: rx, rate_laws: rl, parameters: par, modules: importState.analysis.modules || [], linking: linkName })
      });
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Uncombine failed.');
      importState.uncombined = res;
      mergeSignalParametersIntoBuilder(res.signal_parameters);
      renderReconstructedModules(res);
      const det = (res.detected_modules || []).map(n => n).join(', ');
      let msg = 'Identified modules from parameter suffixes: ' + det + '. Reconstructed ' + (res.modules || []).length + ' module' + ((res.modules || []).length === 1 ? '' : 's') + ' × 3 files + linking × 3 files.';
      if (Array.isArray(res.warnings) && res.warnings.length) msg += ' Warnings: ' + res.warnings.join('; ');
      setStatus(statusEl, msg, 'success');
      $('#importNameWrap').classList.add('hidden-section');
      const mStatus = $('#importModelStatus');
      if (mStatus) { mStatus.style.display = 'none'; mStatus.textContent = ''; }
    } catch (err) {
      setStatus(statusEl, 'Could not uncombine model files: ' + (err && err.message ? err.message : err), 'error');
    }
  }
  async function analyzeImportNotebook() {
    const input = $('#importNotebookFile');
    const statusEl = $('#importNotebookStatus');
    const btn = $('#analyzeNotebookBtn');
    const errEl = $('#importModelError');
    if (errEl) errEl.textContent = '';
    if (!input || !input.files || !input.files[0]) {
      setStatus(statusEl, 'Choose a Jupyter notebook (.ipynb) file first.', 'error');
      return;
    }
    if (importState.busy) return;
    importState.busy = true;
    if (btn) btn.disabled = true;
    setStatus(statusEl, 'Reading notebook and analysing modules, parameters, conditions and input curves…', 'info');
    try {
      const file = input.files[0];
      const content = await readFileText(file);
      const data = await fetchJSON('/api/models/import/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, content })
      });
      if (!data || data.ok === false) throw new Error((data && data.error) || 'Notebook analysis failed.');
      importState.analysis = data;
      importState.content = content;
      importState.notebookName = file.name;
      importState.resolvedModelId = null;
      importState.applied = false;
      importState.conditionsPopulated = false;
      importState.uncombined = null;
      ['#importCombinedReactions', '#importCombinedRateLaws', '#importCombinedParameters'].forEach(id => { const el = $(id); if (el) el.value = ''; });
      const cStatus = $('#importCombinedStatus');
      if (cStatus) { cStatus.style.display = 'none'; cStatus.textContent = ''; }
      const modRadio = $('input[name="importFileMode"][value="modules"]');
      if (modRadio) modRadio.checked = true;
      renderImportSummary(data);
      // Populate condition tabs immediately from the analysed sheet, before the model
      // definition files are matched/imported, so all notebook conditions are visible.
      populateImportedConditionsFromSheet();
      renderImportFileInputs(data);
      applyImportFileModeUI();
      setStatus(statusEl, 'Detected ' + (data.modules || []).length + ' module' + ((data.modules || []).length === 1 ? '' : 's') + ' and linking module "' + (data.linking || 'linking2023') + '". Choose the matching module definition files below.', 'success');
      const mStatus = $('#importModelStatus');
      if (mStatus) { mStatus.style.display = 'none'; mStatus.textContent = ''; }
    } catch (err) {
      importState.analysis = null;
      const summary = $('#importNotebookSummary');
      if (summary) summary.classList.add('hidden-section');
      const filesArea = $('#importFilesArea');
      if (filesArea) filesArea.classList.add('hidden-section');
      setStatus(statusEl, 'Could not analyze notebook: ' + (err && err.message ? err.message : err), 'error');
    } finally {
      importState.busy = false;
      if (btn) btn.disabled = false;
    }
  }
  function importFileInput(input, label) {
    if (!input || !input.files || !input.files[0]) throw new Error(label + ': please choose a file.');
    return input.files[0];
  }
  async function collectImportPayload() {
    if (currentImportFileMode() === 'combined') {
      const u = importState.uncombined;
      if (!u || !Array.isArray(u.modules) || !u.modules.length) {
        throw new Error('Upload the three combined model files and press “Uncombine into module files” first.');
      }
      const lk = u.linking || {};
      if (!lk.name) throw new Error('Combined import did not produce a linking module.');
      const modules = u.modules.map(m => ({ name: m.name, reactions: m.reactions, rate_laws: m.rate_laws, parameters: m.parameters }));
      return {
        modules,
        linking: { name: lk.name, reactions: lk.reactions, rate_laws: lk.rate_laws, parameters: lk.parameters },
        reconstructed: true,
        notebook_content: importState.content,
        notebook_name: importState.notebookName,
        analysis: importState.analysis
      };
    }
    const linkName = String(($('#importLinkName') || {}).value || '').trim();
    if (!linkName) throw new Error('Linking module name is required.');
    const linking = {
      name: linkName,
      reactions: await readFileText(importFileInput($('#importLinkReactions'), 'Linking module (' + linkName + ') Reactions')),
      rate_laws: await readFileText(importFileInput($('#importLinkRateLaws'), 'Linking module (' + linkName + ') Rate laws')),
      parameters: await readFileText(importFileInput($('#importLinkParameters'), 'Linking module (' + linkName + ') Parameters'))
    };
    const cards = $$('.import-module-card', $('#importModulesList'));
    if (!cards.length) throw new Error('No detected modules to upload.');
    const modules = [];
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const name = String(card.getAttribute('data-module') || '').trim();
      if (!name) throw new Error('Module ' + (i + 1) + ' has no detected name.');
      modules.push({
        name,
        reactions: await readFileText(importFileInput($('.import-module-reactions', card), 'Module ' + name + ' Reactions')),
        rate_laws: await readFileText(importFileInput($('.import-module-rate-laws', card), 'Module ' + name + ' Rate laws')),
        parameters: await readFileText(importFileInput($('.import-module-parameters', card), 'Module ' + name + ' Parameters'))
      });
    }
    return {
      modules, linking,
      notebook_content: importState.content,
      notebook_name: importState.notebookName,
      analysis: importState.analysis
    };
  }
  async function postImportResolve(payload, name) {
    const body = Object.assign({}, payload);
    if (name) body.name = name;
    return await fetchJSON('/api/models/import/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
  }
  const analyzeNotebookBtn = $('#analyzeNotebookBtn');
  if (analyzeNotebookBtn) analyzeNotebookBtn.addEventListener('click', analyzeImportNotebook);
  $$('input[name="importFileMode"]').forEach(r => r.addEventListener('change', () => {
    if (currentImportFileMode() === 'modules' && importState.analysis) {
      importState.uncombined = null;
      renderImportFileInputs(importState.analysis);
      $('#importNameWrap').classList.add('hidden-section');
    }
    applyImportFileModeUI();
  }));
  const uncombineCombinedBtn = $('#uncombineCombinedBtn');
  if (uncombineCombinedBtn) uncombineCombinedBtn.addEventListener('click', runUncombineCombined);
  ['#importCombinedReactions', '#importCombinedRateLaws', '#importCombinedParameters'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      const allChosen = ['#importCombinedReactions', '#importCombinedRateLaws', '#importCombinedParameters'].every(sid => {
        const inp = $(sid); return !!(inp && inp.files && inp.files[0]);
      });
      if (allChosen && importState.analysis) runUncombineCombined();
    });
  });
  const importNotebookFile = $('#importNotebookFile');
  if (importNotebookFile) importNotebookFile.addEventListener('change', () => {
    const s = $('#importNotebookStatus');
    if (s) { s.style.display = 'none'; s.textContent = ''; }
    analyzeImportNotebook();
  });
  const resolveImportModelBtn = $('#resolveImportModel');
  if (resolveImportModelBtn) {
    resolveImportModelBtn.addEventListener('click', async () => {
      const errEl = $('#importModelError');
      const statusEl = $('#importModelStatus');
      if (errEl) errEl.textContent = '';
      if (!importState.analysis) { setStatus(errEl, 'Analyze a notebook first.', 'error'); return; }
      resolveImportModelBtn.disabled = true;
      try {
        const payload = await collectImportPayload();
        const res = await postImportResolve(payload, '');
        if (res && res.matched) {
          const m = res.matched;
          await finishImportModel(res.matched_id || (m && m.id), (m && m.name) || '', m);
        } else if (res && res.needs_name) {
          const wrap = $('#importNameWrap');
          if (wrap) wrap.classList.remove('hidden-section');
          const nameInput = $('#importModelName');
          if (nameInput) nameInput.focus();
          setStatus(statusEl, 'No identical existing model found. Enter a model name and save the uploaded model files.', 'info');
        } else if (res && res.created) {
          const m = res.created;
          await finishImportModel(m.id, m.name, m);
        } else {
          throw new Error('Unexpected response from server.');
        }
      } catch (err) {
        if (errEl) errEl.textContent = err && err.message ? err.message : String(err);
      } finally {
        resolveImportModelBtn.disabled = false;
      }
    });
  }
  const saveImportedModelBtn = $('#saveImportedModel');
  if (saveImportedModelBtn) {
    saveImportedModelBtn.addEventListener('click', async () => {
      const errEl = $('#importModelError');
      if (errEl) errEl.textContent = '';
      const name = String(($('#importModelName') || {}).value || '').trim();
      if (!name) { setStatus(errEl, 'Model name is required.', 'error'); return; }
      saveImportedModelBtn.disabled = true;
      try {
        const payload = await collectImportPayload();
        const res = await postImportResolve(payload, name);
        if (!res || !res.created) throw new Error((res && res.error) || 'Server did not return the created model.');
        const m = res.created;
        await finishImportModel(m.id, m.name, m);
      } catch (err) {
        if (errEl) errEl.textContent = err && err.message ? err.message : String(err);
      } finally {
        saveImportedModelBtn.disabled = false;
      }
    });
  }

  /* --- mode / divCV / spatial toggles --- */
  function currentMode() { const r = $('input[name="mode"]:checked'); return r ? r.value : 'bulk'; }
  function updateRunTypeHint(mode) {
    const el = $('#runTypeHint');
    if (!el) return;
    const hints = {
      bulk: 'Populations of cells (default)',
      spatial: 'Populations of cells with spatial resolution and signalling between cells',
      cohort: 'Patient cohorts from a sequencing dataset'
    };
    el.textContent = hints[mode] || hints.bulk;
  }
  updateRunTypeHint(currentMode());
  $$('input[name="mode"]').forEach(r => r.addEventListener('change', () => {
    const mode = currentMode();
    updateRunTypeHint(mode);
    $('#spatialSection').classList.toggle('hidden-section', mode !== 'spatial');
    const cs = $('#cohortSection');
    if (cs) cs.classList.toggle('hidden-section', mode !== 'cohort');
    const cards = $('#conditionsCard');
    if (cards) {
      const st = $('h2 span', cards);
      if (st) st.textContent = mode === 'cohort'
        ? 'signalling curves and treatment are shared by every patient in the cohort run'
        : 'signalling curves, treatment and mutations are defined per condition; model, run parameters and species storage are shared';
    }
    const mutCard = $('#mutationsCard');
    if (mutCard) mutCard.classList.toggle('hidden-section', mode === 'cohort');
    const sf = $('#screenFounders');
    if (sf && sf.dataset.auto !== '0') sf.checked = mode === 'spatial';
    const repInput = $('#replicates');
    if (repInput) {
      repInput.disabled = mode === 'cohort';
      if (mode === 'cohort') repInput.value = '1';
    }
    drawSpatial();
    scheduleBuilderFieldFetch();
  }));
  const screenFoundersEl = $('#screenFounders');
  if (screenFoundersEl) screenFoundersEl.addEventListener('change', () => { screenFoundersEl.dataset.auto = '0'; });
  $('#divCVSel').addEventListener('change', e => {
    $('#divCVCustWrap').classList.toggle('hidden-section', e.target.value !== 'custom');
  });
  function currentArrKind() { const r = $('input[name="arrKind"]:checked'); return r ? r.value : 'preset'; }
  function currentDim() { const r = $('input[name="arrDim"]:checked'); return r ? Number(r.value) : 2; }
  function snapshotCapValueMB() {
    const sel = $('#snapshotCap');
    if (!sel) return 120;
    let v;
    if (sel.value === 'custom') {
      const inp = $('#snapshotCapCustom');
      v = num(inp ? inp.value : NaN, 500);
    } else {
      v = num(sel.value, 120);
    }
    if (!Number.isFinite(v)) v = 120;
    return Math.round(clamp(v, 60, 4096));
  }
  function updateSnapshotCapField() {
    const sel = $('#snapshotCap');
    const wrap = $('#snapshotCapCustomWrap');
    if (sel && wrap) wrap.classList.toggle('hidden-section', sel.value !== 'custom');
    updateSnapshotEstimate();
  }
  function updateSnapshotEstimate() {
    const el = $('#snapshotCapEstimate');
    if (!el) return;
    const capMB = snapshotCapValueMB();
    const nfRaw = parseInt(($('#nFounders') || {}).value, 10);
    const founders = (Number.isFinite(nfRaw) && nfRaw >= 1) ? nfRaw : 100;
    const durRaw = num(($('#durationH') || {}).value, 72);
    const dur = (Number.isFinite(durRaw) && durRaw > 0) ? durRaw : 72;
    const storeAll = !!($('#storeAllSpecies') && $('#storeAllSpecies').checked);
    const speciesCount = storeAll ? Math.max(282, allSpecies.length || 282) : Math.max(selectedSpecies.size, 8);
    const cols = speciesCount + 10; // metadata columns + cell-cycle markers
    const rowBytes = cols * 14 + 80; // rough CSV bytes per alive tumour cell row
    const maxCells = 4000;
    const avgCells = Math.min(maxCells, Math.max(founders, founders * 2.5));
    const frames = Math.max(1, Math.floor(dur)) + 1;
    const rawBytes = avgCells * rowBytes * frames;
    const capBytes = capMB * 1024 * 1024;
    const stride = Math.max(1, Math.floor(rawBytes / capBytes) + 1);
    const storedFrames = Math.floor(Math.floor(dur) / stride) + 1;
    const fmtBytes = b => b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(2) + ' GB' : b >= 1024 ** 2 ? (b / 1024 ** 2).toFixed(0) + ' MB' : (b / 1024).toFixed(0) + ' KB';
    let txt = 'Rough estimate per simulation condition/replicate: full hourly snapshots ~' + fmtBytes(rawBytes) + ' (~' + frames + ' frames, ~' + avgCells + ' average cells, ' + cols + ' columns). ' +
      'Stored result snapshots capped at ' + capMB + ' MB (~' + storedFrames + ' of ' + frames + ' frames, estimated stride ~' + stride + ' h). ' +
      'Estimates depend on cell growth and condition; larger caps store more frames but make result files and the snapshot player slower to load.';
    if (capMB > 1000) txt += ' Large snapshot caps are intended for local analysis; check available server disk.';
    el.textContent = txt;
  }
  $$('input[name="arrKind"]').forEach(r => r.addEventListener('change', () => {
    const custom = currentArrKind() === 'custom';
    $('#arrPresetWrap').classList.toggle('hidden-section', custom);
    $('#arrCustomWrap').classList.toggle('hidden-section', !custom);
    drawSpatial();
    scheduleBuilderFieldFetch();
  }));
  $$('input[name="arrDim"]').forEach(r => r.addEventListener('change', () => {
    $('#zWrap').classList.toggle('hidden-section', currentDim() !== 3);
    drawSpatial();
    scheduleBuilderFieldFetch();
  }));
  $('#zSlider').addEventListener('input', e => { $('#zVal').textContent = e.target.value + ' µm'; drawSpatial(); scheduleBuilderFieldFetch(); });
  const presetZSliderEl = $('#presetZSlider');
  if (presetZSliderEl) presetZSliderEl.addEventListener('input', e => {
    const zv = $('#presetZVal');
    if (zv) zv.textContent = e.target.value + ' µm';
    drawSpatial();
    scheduleBuilderFieldFetch();
  });
  $('#stromalType').innerHTML = DEFAULT_STROMAL_TYPES.map(t => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('');
  const snapCapSelectEl = $('#snapshotCap');
  if (snapCapSelectEl) snapCapSelectEl.addEventListener('change', updateSnapshotCapField);
  const snapCapCustomEl = $('#snapshotCapCustom');
  if (snapCapCustomEl) snapCapCustomEl.addEventListener('input', updateSnapshotEstimate);
  const durationEstEl = $('#durationH');
  if (durationEstEl) { durationEstEl.addEventListener('input', updateSnapshotEstimate); durationEstEl.addEventListener('change', updateSnapshotEstimate); }
  updateSnapshotCapField();

  /* --- species storage selector --- */
  function updateSpeciesCount() {
    const el = $('#speciesCount');
    if (!el) return;
    const count = allSpecies.length ? allSpecies.filter(n => selectedSpecies.has(n)).length : selectedSpecies.size;
    el.textContent = count + ' selected' + (allSpecies.length ? ' of ' + allSpecies.length : '');
  }
  function renderSpeciesList() {
    const host = $('#speciesList');
    if (!host) return;
    const filterEl = $('#speciesFilter');
    const q = filterEl ? String(filterEl.value || '').trim().toLowerCase() : '';
    const visible = allSpecies.filter(n => !q || n.toLowerCase().indexOf(q) !== -1);
    if (!allSpecies.length) {
      host.innerHTML = '<p class="muted">' + (speciesLoaded ? 'No species returned by the server.' : 'Loading species…') + '</p>';
    } else if (!visible.length) {
      host.innerHTML = '<p class="muted">No species match the filter.</p>';
    } else {
      host.innerHTML = visible.map(n =>
        '<label class="species-check-item"><input type="checkbox" class="species-check" value="' + esc(n) + '"' + (selectedSpecies.has(n) ? ' checked' : '') + '> <span>' + esc(n) + '</span></label>').join('');
      $$('.species-check', host).forEach(cb => cb.addEventListener('change', () => {
        if (cb.checked) selectedSpecies.add(cb.value); else selectedSpecies.delete(cb.value);
        updateSpeciesCount();
        updateSnapshotEstimate();
      }));
    }
    updateSpeciesCount();
  }
  function syncStoreAllToggle() {
    const all = $('#storeAllSpecies');
    const wrap = $('#speciesStorageWrap');
    if (!all || !wrap) return;
    wrap.classList.toggle('hidden-section', !!all.checked);
    $$('input, button', wrap).forEach(el => { el.disabled = !!all.checked; });
  }
  $('#storeAllSpecies').addEventListener('change', () => { syncStoreAllToggle(); updateSnapshotEstimate(); });
  $('#speciesFilter').addEventListener('input', renderSpeciesList);
  $('#speciesSelectAll').addEventListener('click', () => { allSpecies.forEach(n => selectedSpecies.add(n)); renderSpeciesList(); updateSnapshotEstimate(); });
  $('#speciesSelectNone').addEventListener('click', () => { selectedSpecies.clear(); renderSpeciesList(); updateSnapshotEstimate(); });
  renderSpeciesList();
  syncStoreAllToggle();

  /* --- cytokine field preview (builder) --- */
  let builderFieldData = null, builderFieldTimer = null, builderFieldSeq = 0, builderFieldError = '';
  function builderFieldEnabled() { const c = $('#showCytokineFields'); return !!(c && c.checked); }
  function builderFieldSelection() { const s = $('#builderFieldSignal'); return s ? s.value : '__dose'; }
  function currentPresetArrangement() {
    const sel = $('#arrPreset');
    if (!sel) return null;
    return (cacheArrangements || []).find(x => x && x.name === sel.value) || null;
  }
  function updateBuilderFieldLegend() {
    const legend = $('#builderFieldLegend');
    if (!legend) return;
    legend.classList.toggle('hidden-section', !builderFieldEnabled());
    const sel = builderFieldSelection();
    const nameEl = $('#builderFieldName'), maxEl = $('#builderFieldMax'), errEl = $('#builderFieldError');
    const noteEl = $('#builderFieldNote');
    if (nameEl) nameEl.textContent = fieldDisplayName(sel);
    const grid = builderFieldData ? fieldGridFor(builderFieldData, sel) : null;
    const gridMax = grid ? fieldGridMax(grid) : null;
    if (maxEl) maxEl.textContent = grid ? gridMax.toFixed(2) : '—';
    if (noteEl) {
      let note = '';
      if (grid && gridMax <= 1e-9) {
        const dz = builderFieldDimZ();
        const pts = currentArrKind() === 'custom' ? customPoints : presetPreviewPoints();
        const nonTumour = (pts || []).filter(p => p && !isTumourType(p[3]) && Number.isFinite(Number(p[2])));
        const preset = currentArrKind() === 'preset' ? currentPresetArrangement() : null;
        const srcZ = nonTumour.length ? nonTumour.reduce((sum, p) => sum + Number(p[2]), 0) / nonTumour.length : null;
        const defZ = preset && preset.default_z !== undefined && preset.default_z !== null && Number.isFinite(Number(preset.default_z)) ? Number(preset.default_z) : null;
        note = 'No ' + fieldDisplayName(sel) + ' signal on the z = ' + fmt(dz.z, 0) + ' µm slice';
        if (srcZ !== null) {
          note += ' (source cells are at z ≈ ' + fmt(srcZ, 0) + ' µm';
          if (defZ !== null) note += '; default preview slice ' + fmt(defZ, 0) + ' µm';
          note += ').';
        } else {
          note += defZ !== null ? ' (default preview slice ' + fmt(defZ, 0) + ' µm).' : ' — move the z layer toward the source cells.';
        }
      }
      noteEl.classList.toggle('hidden-section', !note);
      noteEl.textContent = note;
    }
    if (errEl) {
      errEl.classList.toggle('hidden-section', !builderFieldError);
      errEl.textContent = builderFieldError || '';
    }
  }
  function builderFieldPoints() {
    let pts = [];
    if (currentArrKind() === 'custom') pts = customPoints;
    else { const a = currentPresetArrangement(); pts = (a && Array.isArray(a.points)) ? a.points : []; }
    return (pts || [])
      .filter(p => p && String(p[3]).toLowerCase() !== 'tumour' && String(p[3]).toLowerCase() !== 'tumor')
      .map(p => [num(p[0], 0), num(p[1], 0), num(p[2], 0), String(p[3])]);
  }
  function builderFieldDimZ() {
    if (currentArrKind() === 'custom') {
      const dim = currentDim();
      return { dim, z: dim === 3 ? num(($('#zSlider') || {}).value, 0) : 0 };
    }
    const a = currentPresetArrangement();
    const is3d = !!(a && Number(a.dim) === 3);
    return { dim: is3d ? 3 : 2, z: is3d ? num(($('#presetZSlider') || {}).value, 0) : 0 };
  }
  function scheduleBuilderFieldFetch() {
    if (!builderFieldEnabled()) { updateBuilderFieldLegend(); return; }
    if (builderFieldTimer !== null) clearTimeout(builderFieldTimer);
    builderFieldTimer = trackTimer(setTimeout(() => { builderFieldTimer = null; fetchBuilderField(); }, 250));
  }
  async function fetchBuilderField() {
    if (!builderFieldEnabled()) return;
    const seq = ++builderFieldSeq;
    const dz = builderFieldDimZ();
    const nfRaw = parseInt(($('#nFounders') || {}).value, 10);
    const nFounders = (Number.isFinite(nfRaw) && nfRaw >= 1) ? nfRaw : 100;
    let signals = [];
    try { signals = await loadSignalsOnce(); }
    catch (e) { signals = []; builderFieldError = 'Cytokine signals unavailable (' + (e && e.message ? e.message : e) + '); using server defaults.'; }
    if (seq !== builderFieldSeq) return;
    try {
      const data = await fetchJSON('/api/field/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: builderFieldPoints(), signals: signals || [], z: dz.z, dim: dz.dim, domain_um: 600, n_founders: nFounders, res: 61 })
      });
      if (seq !== builderFieldSeq) return;
      builderFieldData = data;
      builderFieldError = '';
      const sel = $('#builderFieldSignal');
      if (sel) rebuildFieldOptions(sel, data, sel.value);
    } catch (e) {
      if (seq !== builderFieldSeq) return;
      builderFieldError = 'Cytokine field unavailable: ' + (e && e.message ? e.message : e);
    }
    updateBuilderFieldLegend();
    drawSpatial();
  }

  /* --- spatial canvas --- */
  function drawSpatial() {
    const canvas = $('#spatialCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    const X = x => ((x + 300) / 600) * W;
    const Y = y => ((300 - y) / 600) * H;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfcfd'; ctx.fillRect(0, 0, W, H);
    ctx.font = '11px sans-serif';
    for (let v = -300; v <= 300; v += 100) {
      ctx.strokeStyle = v === 0 ? '#b9c4d0' : '#e4e9ef'; ctx.lineWidth = v === 0 ? 1.4 : 1;
      ctx.beginPath(); ctx.moveTo(X(v), 0); ctx.lineTo(X(v), H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, Y(v)); ctx.lineTo(W, Y(v)); ctx.stroke();
      ctx.fillStyle = '#8593a3'; ctx.textAlign = 'center'; ctx.fillText(String(v), X(v), H - 4);
      ctx.textAlign = 'left'; ctx.fillText(String(v), 4, Y(v) - 3);
    }
    ctx.strokeStyle = '#8a99aa'; ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
    /* well outline: light fill behind points, dashed stroke + centre crosshair after */
    drawWellCircle2D(ctx, X(0), Y(0), X(300) - X(0), Y(0) - Y(300), { fill: true, stroke: false });
    if (builderFieldEnabled() && builderFieldData) drawFieldHeatmap2D(ctx, builderFieldData, builderFieldSelection(), X, Y, 0.75);
    const planeZ = currentDim() === 3 ? num($('#zSlider').value, 0) : 0;
    customPoints.forEach(p => {
      ctx.save();
      ctx.globalAlpha = currentDim() === 3 ? zPlaneAlpha(p[2], planeZ) : 1;
      ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), 6, 0, 6.2832);
      ctx.fillStyle = colorForType(p[3]); ctx.fill();
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.restore();
    });
    drawWellCircle2D(ctx, X(0), Y(0), X(300) - X(0), Y(0) - Y(300), { fill: false, stroke: true });
    if (currentArrKind() === 'custom' && currentDim() === 3) {
      ctx.fillStyle = '#334155'; ctx.textAlign = 'left';
      ctx.fillText('z layer: ' + $('#zSlider').value + ' µm', 10, 18);
    }
    drawPresetFieldCanvas();
    drawPresetPreview3D();
    drawPreview3D();
  }
  function presetPreviewPoints() {
    const a = currentPresetArrangement();
    return (a && Array.isArray(a.points)) ? a.points : [];
  }
  function currentPresetIs3D() {
    const a = currentPresetArrangement();
    return !!(a && Number(a.dim) === 3);
  }
  function isTumourType(t) {
    const s = String(t || '').toLowerCase();
    return s === 'tumour' || s === 'tumor' || s.indexOf('tumour') !== -1 || s.indexOf('tumor') !== -1;
  }
  function updatePresetPreviewLegend() {
    const host = $('#presetPreviewLegend');
    if (!host) return;
    const pts = presetPreviewPoints();
    const order = [], counts = {};
    pts.forEach(p => {
      const type = p && p[3] ? String(p[3]) : 'Unknown';
      if (!Object.prototype.hasOwnProperty.call(counts, type)) { counts[type] = 0; order.push(type); }
      counts[type]++;
    });
    if (!order.length) { host.innerHTML = '<span class="muted">No points in this preset.</span>'; return; }
    host.innerHTML = order.map(type =>
      '<span class="type-color-item preset-legend-item"><span class="preset-legend-dot" style="background:' + esc(colorForType(type)) + '"></span><span>' + esc(type) + ' (' + counts[type] + ')</span></span>').join('');
  }
  function drawPresetFieldCanvas() {
    const wrap = $('#presetPreviewWrap'), canvas = $('#presetFieldCanvas');
    if (!wrap || !canvas) return;
    const show = currentArrKind() === 'preset';
    wrap.classList.toggle('hidden-section', !show);
    updatePresetPreviewLegend();
    if (!show) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    const X = x => ((x + 300) / 600) * W;
    const Y = y => ((300 - y) / 600) * H;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfcfd'; ctx.fillRect(0, 0, W, H);
    ctx.font = '11px sans-serif';
    for (let v = -300; v <= 300; v += 100) {
      ctx.strokeStyle = v === 0 ? '#b9c4d0' : '#e4e9ef'; ctx.lineWidth = v === 0 ? 1.4 : 1;
      ctx.beginPath(); ctx.moveTo(X(v), 0); ctx.lineTo(X(v), H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, Y(v)); ctx.lineTo(W, Y(v)); ctx.stroke();
      ctx.fillStyle = '#8593a3'; ctx.textAlign = 'center'; ctx.fillText(String(v), X(v), H - 4);
      ctx.textAlign = 'left'; ctx.fillText(String(v), 4, Y(v) - 3);
    }
    ctx.strokeStyle = '#8a99aa'; ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
    drawWellCircle2D(ctx, X(0), Y(0), X(300) - X(0), Y(0) - Y(300), { fill: true, stroke: false });
    if (builderFieldEnabled() && builderFieldData) drawFieldHeatmap2D(ctx, builderFieldData, builderFieldSelection(), X, Y, 0.75);
    presetPreviewPoints().forEach(p => {
      const px = num(p[0]), py = num(p[1]);
      if (!Number.isFinite(px) || !Number.isFinite(py)) return;
      ctx.beginPath(); ctx.arc(X(px), Y(py), isTumourType(p[3]) ? 2 : 3, 0, 6.2832);
      ctx.fillStyle = colorForType(p[3]); ctx.fill();
    });
    drawWellCircle2D(ctx, X(0), Y(0), X(300) - X(0), Y(0) - Y(300), { fill: false, stroke: true });
    ctx.fillStyle = '#334155'; ctx.textAlign = 'left';
    ctx.fillText(currentPresetIs3D() ? ('z = ' + num(($('#presetZSlider') || {}).value, 0) + ' µm') : 'z = 0 µm', 10, 18);
  }
  function drawPresetPreview3D() {
    const wrapEl = $('#presetPreview3dWrap'), canvas = $('#presetPreview3dCanvas'), zWrap = $('#presetZWrap');
    const show = currentArrKind() === 'preset' && currentPresetIs3D();
    if (wrapEl) wrapEl.classList.toggle('hidden-section', !show);
    if (zWrap) zWrap.classList.toggle('hidden-section', !show);
    if (!canvas || !wrapEl || !show) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    const cx = W / 2, cy = H / 2, R = 300;
    const scale = (Math.min(W, H) / 2 - 26) / (R * 1.08);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfcfd'; ctx.fillRect(0, 0, W, H);
    drawWellSphereWireframe(ctx, R, presetPreviewRot.az, presetPreviewRot.el, cx, cy, scale);
    const planeZ = num(($('#presetZSlider') || {}).value, 0);
    if (builderFieldEnabled() && builderFieldData) drawFieldSlicePlane3D(ctx, builderFieldData, builderFieldSelection(), planeZ, presetPreviewRot.az, presetPreviewRot.el, cx, cy, scale, 0.5);
    const projected = presetPreviewPoints().map(p => {
      const pr = project3DPoint(num(p[0], 0), num(p[1], 0), num(p[2], 0), presetPreviewRot.az, presetPreviewRot.el, cx, cy, scale);
      return { p, x: pr[0], y: pr[1], depth: pr[2] };
    }).filter(o => Number.isFinite(o.x) && Number.isFinite(o.y)).sort((a, b) => a.depth - b.depth);
    projected.forEach(o => {
      const depthScale = clamp(1 + 0.3 * clamp(o.depth / R, -1, 1), 0.7, 1.3);
      const baseRadius = isTumourType(o.p[3]) ? 2 : 3;
      ctx.save();
      ctx.globalAlpha = zPlaneAlpha(o.p[2], planeZ);
      ctx.beginPath(); ctx.arc(o.x, o.y, Math.max(1, baseRadius * depthScale), 0, 6.2832);
      ctx.fillStyle = colorForType(o.p[3]); ctx.fill();
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1; ctx.stroke();
      ctx.restore();
    });
    ctx.fillStyle = '#334155'; ctx.textAlign = 'left'; ctx.font = '12px sans-serif';
    ctx.fillText('Drag to rotate · az ' + Math.round(presetPreviewRot.az) + '° el ' + Math.round(presetPreviewRot.el) + '° · ' + presetPreviewPoints().length + ' points', 10, 18);
  }
  function updatePreviewVisibility() {
    const wrap = $('#preview3dWrap');
    if (!wrap) return;
    wrap.classList.toggle('hidden-section', !(currentArrKind() === 'custom' && currentDim() === 3));
  }
  function drawPreview3D() {
    updatePreviewVisibility();
    const canvas = $('#preview3dCanvas');
    const wrap = $('#preview3dWrap');
    if (!canvas || !wrap || wrap.classList.contains('hidden-section')) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    const cx = W / 2, cy = H / 2, R = 300;
    const scale = (Math.min(W, H) / 2 - 26) / (R * 1.08);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfcfd'; ctx.fillRect(0, 0, W, H);
    drawWellSphereWireframe(ctx, R, previewRot.az, previewRot.el, cx, cy, scale);
    const planeZ = num($('#zSlider').value, 0);
    if (builderFieldEnabled() && builderFieldData) drawFieldSlicePlane3D(ctx, builderFieldData, builderFieldSelection(), planeZ, previewRot.az, previewRot.el, cx, cy, scale, 0.5);
    const projected = customPoints.map(p => {
      const pr = project3DPoint(num(p[0], 0), num(p[1], 0), num(p[2], 0), previewRot.az, previewRot.el, cx, cy, scale);
      return { p, x: pr[0], y: pr[1], depth: pr[2] };
    }).filter(o => Number.isFinite(o.x) && Number.isFinite(o.y)).sort((a, b) => a.depth - b.depth);
    projected.forEach(o => {
      const depthScale = clamp(1 + 0.3 * clamp(o.depth / R, -1, 1), 0.7, 1.3);
      ctx.save();
      ctx.globalAlpha = zPlaneAlpha(o.p[2], planeZ);
      ctx.beginPath(); ctx.arc(o.x, o.y, 6 * depthScale, 0, 6.2832);
      ctx.fillStyle = colorForType(o.p[3]); ctx.fill();
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.restore();
    });
    ctx.fillStyle = '#334155'; ctx.textAlign = 'left'; ctx.font = '12px sans-serif';
    ctx.fillText('Drag to rotate · az ' + Math.round(previewRot.az) + '° el ' + Math.round(previewRot.el) + '° · ' + customPoints.length + ' points', 10, 18);
  }
  attachDragRotate($('#preview3dCanvas'), previewRot,
    () => currentArrKind() === 'custom' && currentDim() === 3,
    () => drawPreview3D());
  attachDragRotate($('#presetPreview3dCanvas'), presetPreviewRot,
    () => currentArrKind() === 'preset' && currentPresetIs3D(),
    () => drawPresetPreview3D());
  function renderPointsList() {
    const ul = $('#pointsList');
    $('#pointsCount').textContent = String(customPoints.length);
    if (!customPoints.length) { ul.innerHTML = '<li class="muted">No points placed yet — click the canvas.</li>'; return; }
    ul.innerHTML = customPoints.map((p, i) =>
      '<li><span class="dot" style="background:' + esc(colorForType(p[3])) + '"></span><span>' + esc(p[3]) + ' at (' + p[0] + ', ' + p[1] + (currentDim() === 3 ? ', ' + p[2] : '') + ')</span><span class="spacer"></span>' +
      '<button type="button" class="small danger-ghost" data-del="' + i + '">Delete</button></li>').join('');
    $$('[data-del]', ul).forEach(b => b.addEventListener('click', () => { customPoints.splice(Number(b.getAttribute('data-del')), 1); renderPointsList(); drawSpatial(); scheduleBuilderFieldFetch(); }));
  }
  $('#spatialCanvas').addEventListener('click', e => {
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const px = (e.clientX - rect.left) * (canvas.width / rect.width);
    const py = (e.clientY - rect.top) * (canvas.height / rect.height);
    const x = clamp(Math.round((px / canvas.width) * 600 - 300), -300, 300);
    const y = clamp(Math.round(300 - (py / canvas.height) * 600), -300, 300);
    const z = currentDim() === 3 ? clamp(Number($('#zSlider').value) || 0, -300, 300) : 0;
    customPoints.push([x, y, z, $('#stromalType').value || 'Tfh']);
    renderPointsList(); drawSpatial(); scheduleBuilderFieldFetch();
  });
  $('#clearPoints').addEventListener('click', () => { customPoints.length = 0; renderPointsList(); drawSpatial(); scheduleBuilderFieldFetch(); });
  $('#arrPreset').addEventListener('change', e => {
    const a = (cacheArrangements || []).find(x => x && x.name === e.target.value);
    $('#arrPresetDesc').textContent = a ? ([a.dim ? a.dim + 'D' : '', a.description || '', Array.isArray(a.points) ? a.points.length + ' points' : ''].filter(Boolean).join(' — ')) : '';
    const zSlider = $('#presetZSlider');
    if (zSlider) {
      const hasDefaultZ = a && a.default_z !== undefined && a.default_z !== null && Number.isFinite(Number(a.default_z));
      const zVal = hasDefaultZ ? Number(a.default_z) : 0;
      zSlider.value = String(zVal);
      const zLabel = $('#presetZVal');
      if (zLabel) zLabel.textContent = String(zVal) + ' µm';
    }
    drawSpatial();
    scheduleBuilderFieldFetch();
  });
  const showFieldsEl = $('#showCytokineFields');
  if (showFieldsEl) showFieldsEl.addEventListener('change', () => {
    updateBuilderFieldLegend();
    if (builderFieldEnabled()) scheduleBuilderFieldFetch();
    drawSpatial();
  });
  const builderFieldSelEl = $('#builderFieldSignal');
  if (builderFieldSelEl) builderFieldSelEl.addEventListener('change', () => { updateBuilderFieldLegend(); drawSpatial(); });
  const nFoundersEl = $('#nFounders');
  if (nFoundersEl) {
    nFoundersEl.addEventListener('input', () => { scheduleBuilderFieldFetch(); updateSnapshotEstimate(); });
    nFoundersEl.addEventListener('change', () => { scheduleBuilderFieldFetch(); updateSnapshotEstimate(); });
  }
  renderPointsList(); drawSpatial();

  /* --- submit --- */
  $('#builderForm').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('#submitJob');
    try {
      const nFounders = parseInt($('#nFounders').value, 10);
      const durationH = num($('#durationH').value);
      let cores = parseInt($('#cores').value, 10);
      if (!Number.isFinite(cores)) cores = 8;
      cores = clamp(Math.round(cores), 1, 16);
      $('#cores').value = cores;
      if (!Number.isFinite(nFounders) || nFounders < 1) throw new Error('n_founders must be a positive number.');
      if (!Number.isFinite(durationH) || durationH <= 0) throw new Error('duration_h must be greater than zero.');
      let divCV;
      if ($('#divCVSel').value === 'custom') { divCV = num($('#divCVCustom').value); if (!Number.isFinite(divCV)) throw new Error('Custom divCV must be a number.'); }
      else divCV = num($('#divCVSel').value, 0);
      if (!Number.isFinite(divCV) || divCV < 0) throw new Error('divCV must be a non-negative number.');
      const mode = currentMode();
      const repsReq = mode === 'cohort' ? 1 : parseInt($('#replicates') ? $('#replicates').value : '1', 10);
      if (!Number.isFinite(repsReq) || repsReq < 1 || repsReq > 50) throw new Error('Replicates must be an integer between 1 and 50.');

      snapshotActiveCondition();
      const conditionPayload = conditionState.conditions.map((c, i) => ({
        name: String(c.name || ('Condition ' + (i + 1))).trim() || ('Condition ' + (i + 1)),
        curves: copyJsonValue(c.curves || {}),
        treatment: copyJsonValue(c.treatment || {}),
        mutations: mode === 'cohort' ? [] : copyJsonValue(c.mutations || [])
      }));
      const firstCond = conditionPayload[0];
      const curves = firstCond ? firstCond.curves : {};
      const mutations = firstCond ? firstCond.mutations : [];
      const targets = firstCond && firstCond.treatment ? (firstCond.treatment.targets || []) : [];
      const modelSel = $('#modelSelect');
      const modelId = modelSel && modelSel.value ? modelSel.value : 'tf7-combined';

      if (mode === 'cohort') {
        if (!window.CohortBuilder) throw new Error('Cohort builder is unavailable.');
        const verr = window.CohortBuilder.validate();
        if (verr) throw new Error(verr);
        if (window.CohortBuilder.isDirty && window.CohortBuilder.isDirty()) {
          setStatus(statusEl, 'Saving mutations-to-parameters mappings before submitting…', 'info');
          const saved = await window.CohortBuilder.flush();
          if (!saved) throw new Error('Could not save mutations-to-parameters mappings. Check the cohort builder status.');
        }
      }
      let arrangement;
      if (mode === 'spatial') {
        if (currentArrKind() === 'custom') {
          arrangement = { kind: 'custom', dim: currentDim(), points: customPoints.map(p => [p[0], p[1], p[2], p[3]]) };
        } else {
          const presetName = $('#arrPreset').value || '';
          const presetMeta = (cacheArrangements || []).find(x => x && x.name === presetName);
          arrangement = { kind: 'preset', preset: presetName, dim: (presetMeta && Number(presetMeta.dim)) ? Number(presetMeta.dim) : 2 };
        }
      } else arrangement = { kind: 'preset', preset: '' };

      const payload = {
        name: $('#jobName').value.trim(),
        model_id: modelId,
        mutations: mode === 'cohort' ? [] : mutations,
        mode,
        run_type: mode,
        n_founders: nFounders,
        divCV,
        duration_h: durationH,
        seed: parseInt($('#seed').value, 10) || 0,
        replicates: mode === 'cohort' ? 1 : repsReq,
        cores,
        screen: $('#screenFounders') ? !!$('#screenFounders').checked : (mode === 'spatial'),
        curves,
        treatment: firstCond && firstCond.treatment ? { name: firstCond.treatment.name || '', start_h: firstCond.treatment.start_h || 0, targets } : { name: '', start_h: 0, targets: [] },
        arrangement,
        condition_name: firstCond ? firstCond.name : 'Condition 1'
      };
      if (mode === 'spatial') payload.snapshot_cap_mb = snapshotCapValueMB();
      if (mode === 'cohort') payload.cohort_dataset_id = window.CohortBuilder.getDatasetId();
      if (conditionPayload.length > 1) payload.conditions = conditionPayload;
      if (importState.analyses && importState.analyses.length && importState.resolvedModelId === modelId) {
        payload.sheet_analyses = importState.analyses;
      }
      if ($('#storeAllSpecies') && $('#storeAllSpecies').checked) payload.store_all_species = true;
      else payload.store_species = allSpecies.length ? allSpecies.filter(n => selectedSpecies.has(n)) : Array.from(selectedSpecies);
      if (mode === 'bulk' && builderExtraPayload && typeof builderExtraPayload === 'object') {
        Object.keys(builderExtraPayload).forEach(k => { if (builderExtraPayload[k] !== undefined) payload[k] = copyJsonValue(builderExtraPayload[k]); });
      }
      btn.disabled = true;
      setStatus(statusEl, 'Submitting job' + (conditionPayload.length > 1 ? ' with ' + conditionPayload.length + ' conditions' : '') + '…', 'info');
      const data = await fetchJSON('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const id = data && (data.id !== undefined ? data.id : data.job_id);
      if (id === undefined || id === null || id === '') throw new Error('Server accepted the job but returned no id: ' + JSON.stringify(data));
      if (data && data.cancel_token) saveJobCancelToken(id, data.cancel_token);
      location.hash = '#/job/' + enc(id);
    } catch (err) {
      btn.disabled = false;
      setStatus(statusEl, 'Could not submit job: ' + (err && err.message ? err.message : err), 'error');
    }
  });

  async function applyRecreateConfig(cfg) {
    const notice = $('#recreateNotice');
    try {
      const warnings = Array.isArray(cfg.warnings) ? cfg.warnings.slice() : [];
      let modelId = String(cfg.model_id || 'tf7-combined');
      if (!findModelById(cacheModelsData, modelId)) {
        warnings.push('Model "' + modelId + '" was not found; using the TF7 combined model instead.');
        modelId = 'tf7-combined';
      }
      const modelSel = $('#modelSelect');
      if (modelSel) { modelSel.value = modelId; updateModelInfo(); }
      await loadParamContextForModel(modelId, cacheParams || []);
      refreshParamAutocompleteContexts();
      const rtype = String(cfg.run_type || cfg.mode || 'bulk').toLowerCase();
      const mode = rtype === 'spatial' ? 'spatial' : (rtype === 'cohort' ? 'cohort' : 'bulk');
      const modeRadio = $('input[name="mode"][value="' + mode + '"]');
      if (modeRadio) { modeRadio.checked = true; modeRadio.dispatchEvent(new Event('change')); }
      $('#jobName').value = cfg.job_name || '';
      $('#nFounders').value = Number.isFinite(Number(cfg.n_founders)) ? Number(cfg.n_founders) : 100;
      $('#durationH').value = Number.isFinite(Number(cfg.duration_h)) ? Number(cfg.duration_h) : 72;
      $('#seed').value = Number.isFinite(Number(cfg.seed)) ? Number(cfg.seed) : 123;
      const repEl = $('#replicates');
      if (repEl) repEl.value = clamp(parseInt(cfg.replicates, 10) || 1, 1, 50);
      const screenCb = $('#screenFounders');
      if (screenCb) { screenCb.checked = (cfg.screen === undefined || cfg.screen === null) ? (mode === 'spatial') : !!cfg.screen; screenCb.dataset.auto = '0'; }
      if (cfg.cores !== undefined && cfg.cores !== null && Number.isFinite(Number(cfg.cores))) {
        $('#cores').value = clamp(Math.round(Number(cfg.cores)), 1, 16);
      }
      const dv = Number(cfg.divCV);
      const dvSel = $('#divCVSel');
      const dvMatch = Number.isFinite(dv) ? Array.from(dvSel.options).find(o => o.value !== 'custom' && Math.abs(Number(o.value) - dv) < 1e-12) : null;
      if (dvMatch) dvSel.value = dvMatch.value;
      else if (Number.isFinite(dv)) { dvSel.value = 'custom'; $('#divCVCustom').value = dv; }
      else dvSel.value = '0';
      $('#divCVCustWrap').classList.toggle('hidden-section', dvSel.value !== 'custom');
      // species storage
      if (cfg.store_all_species) {
        const allCb = $('#storeAllSpecies');
        if (allCb) allCb.checked = true;
      } else {
        const allCb = $('#storeAllSpecies');
        if (allCb) allCb.checked = false;
        const keep = Array.isArray(cfg.store_species) ? cfg.store_species : [];
        if (keep.length) {
          selectedSpecies.clear();
          keep.forEach(sp => selectedSpecies.add(String(sp)));
        }
      }
      syncStoreAllToggle();
      renderSpeciesList();
      // condition tabs: catalog/recreate configs can define one or multiple conditions
      builderExtraPayload = {};
      if (cfg.founder_draws !== undefined) builderExtraPayload.founder_draws = copyJsonValue(cfg.founder_draws);
      const rawConds = Array.isArray(cfg.conditions) && cfg.conditions.length
        ? cfg.conditions
        : [{ name: cfg.condition_name || 'Condition 1', curves: cfg.curves || {}, treatment: cfg.treatment || {}, mutations: cfg.mutations || [] }];
      const zeroCurveSpec = () => ({ SS: [[0, 0], [100000, 0]], TC: [[0, 0], [100000, 0]] });
      const fullConditionCurves = raw => {
        const src = raw && typeof raw === 'object' ? copyJsonValue(raw) : {};
        if (!src.TLR) src.TLR = zeroCurveSpec();
        if (!src.BCR) src.BCR = zeroCurveSpec();
        if (!src.NIK) src.NIK = { SS: [[0, 0.75], [100000, 0.75]], TC: [[0, 0.75], [100000, 0.75]] };
        return src;
      };
      conditionState.conditions = rawConds.map((cc, idx) => ({
        id: idx + 1,
        name: String((cc && cc.name) || ('Condition ' + (idx + 1))).trim() || ('Condition ' + (idx + 1)),
        curves: fullConditionCurves(cc && cc.curves),
        treatment: copyJsonValue((cc && cc.treatment) || {}),
        mutations: Array.isArray(cc && cc.mutations) ? copyJsonValue(cc.mutations) : []
      }));
      conditionState.seq = conditionState.conditions.length;
      conditionState.activeId = conditionState.conditions[0].id;
      loadConditionToDom(conditionState.conditions[0]);
      // spatial arrangement + snapshot storage cap
      const capRaw = cfg.snapshot_cap_mb;
      if (capRaw !== undefined && capRaw !== null && Number.isFinite(Number(capRaw))) {
        const capVal = Math.round(clamp(Number(capRaw), 60, 4096));
        const capSel = $('#snapshotCap');
        if (capSel) {
          const match = Array.from(capSel.options).find(o => o.value !== 'custom' && Math.abs(Number(o.value) - capVal) < 1);
          if (match) capSel.value = match.value;
          else { capSel.value = 'custom'; const ci = $('#snapshotCapCustom'); if (ci) ci.value = capVal; }
          updateSnapshotCapField();
        }
      }
      if (mode === 'spatial') {
        const arr = cfg.arrangement && typeof cfg.arrangement === 'object' ? cfg.arrangement : { kind: 'preset', preset: '' };
        if (arr.kind === 'custom') {
          const kindRadio = $('input[name="arrKind"][value="custom"]');
          if (kindRadio) { kindRadio.checked = true; kindRadio.dispatchEvent(new Event('change')); }
          const dim = Number(arr.dim) === 3 ? 3 : 2;
          const dimRadio = $('input[name="arrDim"][value="' + dim + '"]');
          if (dimRadio) { dimRadio.checked = true; dimRadio.dispatchEvent(new Event('change')); }
          customPoints.length = 0;
          (Array.isArray(arr.points) ? arr.points : []).forEach(p => {
            if (!Array.isArray(p) || p.length < 3) return;
            customPoints.push([num(p[0], 0), num(p[1], 0), num(p[2], 0), p.length > 3 && p[3] ? String(p[3]) : 'Tfh']);
          });
          renderPointsList();
        } else {
          const kindRadio = $('input[name="arrKind"][value="preset"]');
          if (kindRadio) { kindRadio.checked = true; kindRadio.dispatchEvent(new Event('change')); }
          const presetSel = $('#arrPreset');
          const wanted = arr.preset ? String(arr.preset) : '';
          if (wanted && Array.from(presetSel.options).some(o => o.value === wanted)) {
            presetSel.value = wanted;
            presetSel.dispatchEvent(new Event('change'));
          } else if (wanted) {
            warnings.push('Arrangement preset "' + wanted + '" is not available; kept the current preset.');
          }
        }
      }
      drawSpatial();
      scheduleBuilderFieldFetch();
      updateSnapshotEstimate();
      if (mode === 'cohort' && window.CohortBuilder && cfg.cohort_dataset_id) {
        try { await window.CohortBuilder.setDataset(String(cfg.cohort_dataset_id)); }
        catch (e) { warnings.push('Could not load cohort dataset "' + cfg.cohort_dataset_id + '".'); }
      }
      if (mode === 'cohort' && window.CohortBuilder && typeof window.CohortBuilder.configureOncoKB === 'function' && cfg.oncokb) {
        try { window.CohortBuilder.configureOncoKB(cfg.oncokb); }
        catch (e) { warnings.push('Could not configure OncoKB controls.'); }
      }
      let txt = 'Loaded all settings from result "' + (cfg.title || cfg.slug) + '". Press “Submit run” to recreate the identical simulation, or adjust input curves, mutations or other options first.';
      if (cfg.published) {
        txt = 'Loaded all settings needed to reproduce “' + (cfg.title || cfg.slug) + '”.' +
          (cfg.oncokb ? ' Only your OncoKB API key remains for you to enter (it is never stored). Press “Submit run” after entering your key.' : ' Press “Submit run” to run it.');
      }
      if (warnings.length) txt += ' Notes: ' + warnings.join(' ');
      if (notice) setStatus(notice, txt, warnings.length ? 'info' : 'success');
      scheduleExactResultCheck(0);
    } catch (err) {
      if (notice) setStatus(notice, 'Could not populate builder from result: ' + (err && err.message ? err.message : err), 'error');
    }
  }

  function findPublishedEntry(entryId) {
    if (!publishedResultsCatalog || !Array.isArray(publishedResultsCatalog.papers)) return null;
    for (const paper of publishedResultsCatalog.papers) {
      for (const entry of (paper.entries || [])) {
        if (String(entry.id) === String(entryId)) return { paper, entry };
      }
    }
    return null;
  }
  async function applyPublishedResult(entryId) {
    const found = findPublishedEntry(entryId);
    if (!found) return;
    const { paper, entry } = found;
    const bc = entry.builder_config && typeof entry.builder_config === 'object' ? entry.builder_config : {};
    const cfg = Object.assign({}, bc, {
      title: entry.label || entry.id,
      slug: entry.result_slug || entry.id,
      published_paper_heading: paper.heading || '',
      published: true,
      published_oncokb_note: entry.oncokb_note || ''
    });
    await applyRecreateConfig(cfg);
  }
  function renderPublishedResults(data) {
    publishedResultsCatalog = data && typeof data === 'object' ? data : { papers: [] };
    const host = $('#publishedResultsBody');
    const count = $('#publishedResultsCount');
    if (!host) return;
    const papers = Array.isArray(publishedResultsCatalog.papers) ? publishedResultsCatalog.papers.filter(p => p && Array.isArray(p.entries) && p.entries.length) : [];
    const total = papers.reduce((n, p) => n + p.entries.length, 0);
    if (count) count.textContent = total ? (total + ' published setup' + (total === 1 ? '' : 's')) : '';
    if (!papers.length) {
      host.innerHTML = '<p class="muted" style="margin:8px 0 0">No published result reproductions are available for this build.</p>';
      return;
    }
    host.innerHTML = papers.map(paper => {
      const entries = paper.entries.map(entry => {
        const panels = Array.isArray(entry.panels) ? entry.panels.map(p => p.label || p.id).filter(Boolean).join(' · ') : '';
        const cfg = entry.builder_config || {};
        return '<div class="published-entry" data-entry-id="' + esc(entry.id) + '">' +
          '<button type="button" class="published-entry-btn" data-published-entry="' + esc(entry.id) + '">' +
            '<span class="published-entry-kicker">' + esc(panels || entry.short_label || 'Published result') + '</span>' +
            '<strong>' + esc(entry.label || entry.id) + '</strong>' +
            '<span class="published-entry-desc">' + esc(entry.description || '') + '</span>' +
            '<span class="published-entry-meta">' + esc([entry.n_patients ? (entry.n_patients + ' patients') : '', cfg.n_founders ? (cfg.n_founders + ' founder' + (Number(cfg.n_founders) === 1 ? '' : 's')) : '', cfg.duration_h ? (cfg.duration_h + ' h') : '', 'model ' + (cfg.model_id || '')].filter(Boolean).join(' · ')) + '</span>' +
            '<span class="published-entry-cta">Fill run settings &rarr;</span>' +
          '</button>' +
        '</div>';
      }).join('');
      return '<section class="published-paper-group" data-paper-id="' + esc(paper.id || '') + '">' +
        '<h3 class="published-paper-heading">' + esc(paper.heading || paper.citation || 'Published paper') + '</h3>' +
        (paper.citation ? '<p class="published-paper-citation">' + esc(paper.citation) + '</p>' : '') +
        (paper.notes ? '<p class="published-paper-notes">' + esc(paper.notes) + '</p>' : '') +
        '<div class="published-entry-grid">' + entries + '</div>' +
      '</section>';
    }).join('');
    host.querySelectorAll('[data-published-entry]').forEach(btn => {
      btn.addEventListener('click', () => { applyPublishedResult(btn.getAttribute('data-published-entry')); });
    });
  }

  let exactCheckTimer = null;
  function matchNumEqual(a, b, tol) {
    const fa = Number(a), fb = Number(b);
    if (!Number.isFinite(fa) || !Number.isFinite(fb)) return false;
    const t = tol === undefined ? 1e-9 : tol;
    return Math.abs(fa - fb) <= t * Math.max(1, Math.abs(fa), Math.abs(fb));
  }
  function matchPointsEqual(a, b) {
    const pa = cleanPoints(a || []), pb = cleanPoints(b || []);
    if (pa.length !== pb.length) return false;
    for (let i = 0; i < pa.length; i++) {
      if (!matchNumEqual(pa[i][0], pb[i][0], 1e-9) || !matchNumEqual(pa[i][1], pb[i][1], 1e-8)) return false;
    }
    return true;
  }
  function matchPairsEqual(a, b) {
    const norm = list => (Array.isArray(list) ? list : []).filter(x => Array.isArray(x) && x.length >= 2 && String(x[0] || '').trim())
      .map(x => [String(x[0]).trim(), Number(x[1])]).filter(x => Number.isFinite(x[1]))
      .sort((x, y) => x[0].localeCompare(y[0]) || x[1] - y[1]);
    const pa = norm(a), pb = norm(b);
    if (pa.length !== pb.length) return false;
    for (let i = 0; i < pa.length; i++) {
      if (pa[i][0] !== pb[i][0] || !matchNumEqual(pa[i][1], pb[i][1], 1e-8)) return false;
    }
    return true;
  }
  function matchEffectiveCurves(curves) {
    const zero = [[0, 0], [100000, 0]];
    const nik = [[0, 0.75], [100000, 0.75]];
    const out = {
      TLR: { SS: zero.map(p => p.slice()), TC: zero.map(p => p.slice()) },
      BCR: { SS: zero.map(p => p.slice()), TC: zero.map(p => p.slice()) },
      NIK: { SS: nik.map(p => p.slice()), TC: nik.map(p => p.slice()) }
    };
    const src = curves && typeof curves === 'object' ? curves : {};
    Object.keys(src).forEach(k => {
      const phases = src[k] && typeof src[k] === 'object' ? src[k] : {};
      const conv = ph => cleanPoints(Array.isArray(ph) ? ph : (ph && Array.isArray(ph.points) ? ph.points : []));
      out[k] = { SS: conv(phases.SS), TC: conv(phases.TC) };
    });
    return out;
  }
  function builderMatchesPublishedConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    const modelSel = $('#modelSelect');
    if (!modelSel || String(modelSel.value) !== String(cfg.model_id || '')) return false;
    const mode = currentMode();
    const cfgMode = String(cfg.mode || cfg.run_type || 'bulk').toLowerCase();
    if (mode !== cfgMode) return false;
    const nf = parseInt(($('#nFounders') || {}).value, 10);
    if (!matchNumEqual(nf, cfg.n_founders, 0)) return false;
    const dur = num(($('#durationH') || {}).value);
    if (!matchNumEqual(dur, cfg.duration_h, 1e-9)) return false;
    const sd = parseInt(($('#seed') || {}).value, 10);
    if (!matchNumEqual(sd, cfg.seed, 0)) return false;
    const dvSel = $('#divCVSel');
    const dv = dvSel && dvSel.value === 'custom' ? num(($('#divCVCustom') || {}).value) : num(dvSel ? dvSel.value : NaN);
    if (!matchNumEqual(dv, cfg.divCV, 1e-9)) return false;
    const scr = $('#screenFounders') ? !!$('#screenFounders').checked : false;
    if (scr !== !!cfg.screen) return false;
    const allSp = $('#storeAllSpecies') ? !!$('#storeAllSpecies').checked : false;
    if (allSp !== !!cfg.store_all_species) return false;
    if (!allSp) {
      const want = Array.isArray(cfg.store_species) ? cfg.store_species.map(String).sort() : [];
      const have = Array.from(selectedSpecies).map(String).sort();
      if (want.length !== have.length || want.some((v, i) => v !== have[i])) return false;
    }
    if (mode === 'cohort') {
      if (!window.CohortBuilder || typeof window.CohortBuilder.getDatasetId !== 'function') return false;
      if (String(window.CohortBuilder.getDatasetId() || '') !== String(cfg.cohort_dataset_id || '')) return false;
      if (typeof window.CohortBuilder.getDataset === 'function' && !window.CohortBuilder.getDataset()) return false;
    }
    const expectedConditions = Array.isArray(cfg.conditions) && cfg.conditions.length
      ? cfg.conditions
      : [{ name: cfg.condition_name || '', curves: cfg.curves || {}, treatment: cfg.treatment || {}, mutations: cfg.mutations || [] }];
    if (conditionState.conditions.length !== expectedConditions.length) return false;
    snapshotActiveCondition();
    for (let ci = 0; ci < expectedConditions.length; ci++) {
      const cond = conditionState.conditions[ci] || {};
      const exp = expectedConditions[ci] || {};
      if (String(cond.name || '').trim() !== String(exp.name || '').trim()) return false;
      const curTrt = cond.treatment || {};
      const expTrt = exp.treatment && typeof exp.treatment === 'object' ? exp.treatment : {};
      if (String(curTrt.name || '').trim() !== String(expTrt.name || '').trim()) return false;
      if (!matchNumEqual(Number(curTrt.start_h || 0), Number(expTrt.start_h || 0), 1e-9)) return false;
      if (!matchPairsEqual(curTrt.targets || [], expTrt.targets || [])) return false;
      if (!matchPairsEqual(cond.mutations || [], exp.mutations || [])) return false;
      const curCurves = matchEffectiveCurves(cond.curves || {});
      const expCurves = matchEffectiveCurves(exp.curves || {});
      const ck = Object.keys(curCurves).sort(), ek = Object.keys(expCurves).sort();
      if (ck.length !== ek.length || ck.some((k, i) => k !== ek[i])) return false;
      for (const k of ck) {
        if (!matchPointsEqual(curCurves[k].SS, expCurves[k].SS) || !matchPointsEqual(curCurves[k].TC, expCurves[k].TC)) return false;
      }
    }
    return true;
  }
  function findExactExistingMatch() {
    if (!publishedResultsCatalog || !Array.isArray(publishedResultsCatalog.papers)) return null;
    for (const paper of publishedResultsCatalog.papers) {
      for (const entry of (paper.entries || [])) {
        if (!entry || !entry.existing_result || !entry.existing_result.slug) continue;
        if (builderMatchesPublishedConfig(entry.builder_config)) return entry;
      }
    }
    return null;
  }
  function updateExactResultIndicator() {
    const slot = $('#exactResultSlot');
    if (!slot) return;
    let match = null;
    try { match = findExactExistingMatch(); } catch (e) { match = null; }
    if (!match) {
      slot.innerHTML = '';
      slot.classList.add('hidden-section');
      return;
    }
    const ex = match.existing_result;
    const url = ex.url || ('#/run/' + enc(String(ex.slug)));
    slot.innerHTML = '<span class="exact-result-match">Exact result already exists in Results: <a href="' + esc(url) + '">Open result &rarr;</a></span>';
    slot.classList.remove('hidden-section');
  }
  function scheduleExactResultCheck(delay) {
    if (exactCheckTimer !== null) clearTimeout(exactCheckTimer);
    const wait = delay === undefined ? 120 : Math.max(0, Number(delay) || 0);
    exactCheckTimer = setTimeout(() => { exactCheckTimer = null; updateExactResultIndicator(); }, wait);
  }
  const builderFormForMatch = $('#builderForm');
  if (builderFormForMatch) {
    builderFormForMatch.addEventListener('input', () => scheduleExactResultCheck(), true);
    builderFormForMatch.addEventListener('change', () => scheduleExactResultCheck(), true);
    builderFormForMatch.addEventListener('click', () => scheduleExactResultCheck(160), true);
  }
  window.addEventListener('cohort-dataset-changed', () => {
    if ($('#builderForm')) scheduleExactResultCheck(0);
  });

  /* --- load presets / params / treatments / arrangements --- */
  const results = await Promise.allSettled([
    fetchJSON('/api/model/parameters'),
    fetchJSON('/api/curves/presets'),
    fetchJSON('/api/treatments/presets'),
    fetchJSON('/api/arrangements'),
    cacheSpeciesNames ? Promise.resolve(cacheSpeciesNames) : fetchJSON('/api/model/species'),
    fetchJSON('/api/models'),
    fetchJSON('/api/published-results')
  ]);
  const errors = [];
  if (results[0].status === 'fulfilled') {
    cacheParams = Array.isArray(results[0].value) ? results[0].value : [];
    if (!currentParamList.length) currentParamList = normalizeParamList(cacheParams);
    refreshParamAutocompleteContexts();
  }
  else { cacheParams = []; errors.push('parameters: ' + results[0].reason.message); }
  if (results[1].status === 'fulfilled') { cacheCurves = normalizeCurvePresets(results[1].value); populateCurvePresets(); }
  else errors.push('curve presets: ' + results[1].reason.message);
  if (results[2].status === 'fulfilled') {
    cacheTreatments = Array.isArray(results[2].value) ? results[2].value : [];
    const sel = $('#treatmentPreset');
    sel.innerHTML = '<option value="">None / custom targets</option>' + cacheTreatments.map(t => '<option value="' + esc(t.name) + '">' + esc(t.name) + '</option>').join('');
  } else errors.push('treatment presets: ' + results[2].reason.message);
  if (results[3].status === 'fulfilled') {
    cacheArrangements = Array.isArray(results[3].value) ? results[3].value : [];
    const sel = $('#arrPreset');
    sel.innerHTML = cacheArrangements.map(a => '<option value="' + esc(a.name) + '">' + esc(a.label || a.name) + '</option>').join('');
    const defArr = cacheArrangements.find(a => a && a.default) || cacheArrangements[0];
    if (defArr) sel.value = defArr.name;
    if (cacheArrangements.length) sel.dispatchEvent(new Event('change'));
    const types = deriveStromalTypes(cacheArrangements);
    $('#stromalType').innerHTML = types.map(t => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('');
  } else errors.push('arrangements: ' + results[3].reason.message);
  if (results[4].status === 'fulfilled' && Array.isArray(results[4].value)) {
    allSpecies = results[4].value.map(v => typeof v === 'string' ? v : (v && v.name ? String(v.name) : '')).filter(Boolean);
    cacheSpeciesNames = allSpecies.slice();
    speciesLoaded = true;
    renderSpeciesList();
  } else {
    speciesLoaded = true;
    if (results[4].status !== 'fulfilled') errors.push('species: ' + results[4].reason.message);
    renderSpeciesList();
  }
  if (results[5] && results[5].status === 'fulfilled') {
    cacheModelsData = normalizeModelsData(results[5].value);
    rebuildModelOptions();
  } else {
    rebuildModelOptions();
  }
  if (results[6] && results[6].status === 'fulfilled') {
    renderPublishedResults(results[6].value);
  } else {
    const pubErr = results[6] && results[6].reason ? results[6].reason.message : 'unknown error';
    const pubHost = $('#publishedResultsBody');
    if (pubHost) pubHost.innerHTML = '<p class="error-text" style="margin:8px 0 0">Could not load published result setups: ' + esc(pubErr) + '</p>';
  }

  try {
    const selForParams = $('#modelSelect');
    const midForParams = selForParams && selForParams.value ? String(selForParams.value) : 'tf7-combined';
    await loadParamContextForModel(midForParams, cacheParams || []);
    refreshParamAutocompleteContexts();
  } catch (e) { /* plain parameter list is already the fallback */ }

  Object.keys(editors).forEach(k => drawPreview(editors[k]));
  drawSpatial();
  updateSnapshotEstimate();
  if (errors.length) setStatus(statusEl, 'Some preset data could not be loaded (defaults are in use):\n' + errors.join('\n'), 'error');
  scheduleExactResultCheck(0);
  const recreateSlug = query && typeof query.get === 'function' ? query.get('recreate') : '';
  if (recreateSlug) {
    try {
      const cfg = await fetchJSON('/api/results/' + enc(recreateSlug) + '/recreate');
      await applyRecreateConfig(cfg);
    } catch (err) {
      const notice = $('#recreateNotice');
      if (notice) setStatus(notice, 'Could not load run settings for ' + recreateSlug + ': ' + (err && err.message ? err.message : err), 'error');
    }
  }
}

/* ---------- 2. Previous results ---------- */
const compareSet = new Set();
async function renderResults(app) {
  const fmtDisk = b => (typeof window.fmtBytes === 'function' ? window.fmtBytes(b) : (b == null ? '—' : (Number(b) / 1048576).toFixed(1) + ' MB'));
  app.innerHTML =
    '<div class="page-head"><h1>Previous results</h1><p class="subtitle">Browse completed runs, filter by kind or condition, inspect disk usage, select runs to compare, or authenticate as admin to delete results.</p></div>' +
    '<div id="resFeatured"></div>' +
    '<section class="card"><div class="toolbar">' +
      '<label class="field grow"><span class="lbl">Search</span><input type="search" id="resSearch" placeholder="Title, slug, condition, treatment…"></label>' +
      '<label class="field"><span class="lbl">Kind</span><select id="resKind"><option value="">All kinds</option><option value="bulk">bulk</option><option value="spatial">spatial</option><option value="cohort">cohort</option></select></label>' +
      '<label class="field"><span class="lbl">Condition</span><select id="resCondition"><option value="">All conditions</option></select></label>' +
    '</div>' +
    '<div class="btn-row" style="margin-top:0"><button type="button" id="resSelectAll">Select all shown</button><button type="button" id="resDeselectAll">Deselect all</button><button id="compareBtn" class="primary" disabled>Compare selected</button><span id="compareCount" class="muted">0 selected</span>' +
      '<button type="button" id="resAdminBtn" class="danger-ghost" title="Password-protected result deletion">Admin: delete results</button><span id="resAdminState" class="muted"></span></div>' +
    '<div id="resStatus" class="status-box" style="display:none"></div>' +
    '<div id="resTableWrap" class="table-wrap"><p class="muted">Loading results…</p></div></section>';

  const statusEl = $('#resStatus');
  let all = [];
  let displayedSlugs = [];
  let adminPassword = null;
  let adminUnlocked = false;
  function fmtKind(k) { return k ? '<span class="badge ' + esc(k) + '">' + esc(k) + '</span>' : '—'; }
  function renderFeaturedCohorts() {
    const host = $('#resFeatured');
    if (!host) return;
    const featuredRows = all.filter(r => r && r.reproduction && r.reproduction.featured);
    const groupsByKey = new Map();
    featuredRows.forEach(r => {
      const rep = r.reproduction || {};
      const key = String(rep.entry_id || rep.group_id || r.slug || '');
      if (!key) return;
      if (!groupsByKey.has(key)) groupsByKey.set(key, { key: key, rows: [], rep: rep });
      groupsByKey.get(key).rows.push(r);
    });
    const groups = Array.from(groupsByKey.values()).map(g => {
      const rep = g.rep || {};
      g.rows.sort((a, b) => Number((((a.reproduction || {}).condition_index)) || 0) - Number((((b.reproduction || {}).condition_index)) || 0));
      return g;
    }).sort((a, b) => Number((a.rep || {}).order || 99) - Number((b.rep || {}).order || 99));
    if (!groups.length) { host.innerHTML = ''; return; }
    host.innerHTML = '<details class="card featured-cohorts-card published-results-tray">' +
      '<summary><span class="featured-cohorts-title">Featured published results</span><span class="featured-cohorts-count">' + groups.length + ' published result' + (groups.length === 1 ? '' : 's') + '</span></summary>' +
      '<div class="featured-cohorts-body">' +
      '<p class="subtitle" style="margin:3px 0 8px">Click a published result to open its built-in result view — cohort results open the Norris et al. Figure 4 / Figure 5 Kaplan–Meier panels; multi-condition modelling figures open all conditions together for comparison.</p>' +
      '<div class="featured-cohort-grid">' + groups.map(group => {
        const rep = group.rep || {};
        const rows = group.rows || [];
        const first = rows[0] || {};
        const isCohort = rows.some(r => String(r.kind || '').toLowerCase() === 'cohort');
        const condSlugs = Array.isArray(rep.condition_slugs) && rep.condition_slugs.length
          ? rep.condition_slugs.map(String)
          : rows.map(r => String(r.slug || '')).filter(Boolean);
        const slug = String(first.slug || condSlugs[0] || '');
        let href = rep.compare_url || '';
        if (!href) {
          if (isCohort || condSlugs.length <= 1) href = '#/run/' + enc(slug);
          else href = '#/compare?runs=' + condSlugs.map(enc).join(',');
        }
        const nCond = condSlugs.length || rows.length || 1;
        const kicker = rep.kicker || (isCohort
          ? ((rep.short_label || 'Cohort') + ' · ' + (first.n_patients || 0) + ' patients')
          : ((rep.paper_label || rep.short_label || 'Published result') + ' · ' + nCond + ' condition' + (nCond === 1 ? '' : 's')));
        const title = rep.card_title || first.title || slug;
        const desc = rep.description || first.dataset_name || '';
        const cta = rep.cta || (isCohort ? 'Open cohort results · KM plots' : (nCond > 1 ? ('Open ' + nCond + ' conditions · compare runs') : 'Open published result'));
        return '<a class="featured-cohort-card" href="' + esc(href) + '">' +
          '<span class="featured-cohort-kicker">' + esc(kicker) + '</span>' +
          '<strong>' + esc(title) + '</strong>' +
          '<span class="featured-cohort-desc">' + esc(desc) + '</span>' +
          '<span class="featured-cohort-cta">' + esc(cta) + ' &rarr;</span></a>';
      }).join('') + '</div></div></details>';
  }
  function updateAdminUi() {
    const btn = $('#resAdminBtn'), st = $('#resAdminState');
    if (btn) btn.textContent = adminUnlocked ? 'Exit admin mode' : 'Admin: delete results';
    if (st) st.textContent = adminUnlocked ? 'Admin mode active — delete buttons are shown in the table.' : '';
  }
  function updateCompareBtn() {
    $('#compareBtn').disabled = compareSet.size < 2;
    $('#compareCount').textContent = compareSet.size + ' selected' + (compareSet.size === 1 ? ' (select at least 2 to compare)' : '');
  }
  $('#compareBtn').addEventListener('click', () => {
    const slugs = Array.from(compareSet);
    if (slugs.length < 2) return;
    location.hash = '#/compare?runs=' + slugs.map(enc).join(',');
  });
  function syncCompareChecks() {
    $$('.cmp-check').forEach(cb => {
      const slug = cb.getAttribute('data-slug');
      cb.checked = compareSet.has(slug);
    });
  }
  $('#resSelectAll').addEventListener('click', () => {
    if (!displayedSlugs.length) return;
    displayedSlugs.forEach(slug => compareSet.add(slug));
    syncCompareChecks();
    updateCompareBtn();
  });
  $('#resDeselectAll').addEventListener('click', () => {
    if (!displayedSlugs.length) return;
    displayedSlugs.forEach(slug => compareSet.delete(slug));
    syncCompareChecks();
    updateCompareBtn();
  });
  function renderTable() {
    const q = ($('#resSearch').value || '').toLowerCase();
    const kind = $('#resKind').value;
    const cond = $('#resCondition').value;
    const filtered = all.filter(r => {
      if (kind && r.kind !== kind) return false;
      if (cond && String(r.condition || '') !== cond) return false;
      if (q) {
        const hay = [r.slug, r.title, r.kind, r.condition, r.treatment, r.source, r.dataset_name].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    displayedSlugs = filtered.map(r => String(r.slug || '')).filter(Boolean);
    const wrap = $('#resTableWrap');
    if (!filtered.length) { wrap.innerHTML = '<p class="muted">No results match the current filters.</p>'; return; }
    wrap.innerHTML = '<table class="data"><thead><tr><th>Compare</th><th>Run</th><th>Kind</th><th>Condition</th><th>Treatment</th><th class="num">Founders</th><th>Replicates</th><th class="num">divCV</th><th class="num">Duration (h)</th><th>Snapshots</th><th class="num" title="Disk space used by this result directory">Disk used</th><th>Repro</th><th>New run</th>' + (adminUnlocked ? '<th>Admin</th>' : '') + '</tr></thead><tbody>' +
      filtered.map(r => {
        const slug = String(r.slug || '');
        return '<tr><td><input type="checkbox" class="cmp-check" data-slug="' + esc(slug) + '"' + (compareSet.has(slug) ? ' checked' : '') + ' aria-label="Select ' + esc(slug) + ' for compare"></td>' +
          '<td><a class="results-table-title" href="#/run/' + enc(slug) + '">' + esc(r.title || slug) + '</a>' + (r.reproduction && r.reproduction.featured ? ' <span class="badge cohort" title="Built-in published reproduction">published</span>' : '') + (r.title && slug !== r.title ? '<br><small class="muted">' + esc(slug) + '</small>' : '') + '</td>' +
          '<td>' + fmtKind(r.kind) + '</td>' +
          '<td>' + esc(r.condition || '—') + '</td><td>' + esc(r.treatment || '—') + '</td>' +
          '<td class="num">' + esc(fmt(r.n_founders)) + '</td><td>' + esc(replicateText(r, true)) + '</td><td class="num">' + esc(fmt(r.divCV)) + '</td><td class="num">' + esc(fmt(r.duration_h)) + '</td>' +
          '<td>' + (r.has_snapshots ? 'yes' : 'no') + '</td>' +
          '<td class="num" title="' + esc((Number(r.disk_bytes) || 0) + ' bytes') + '">' + esc(fmtDisk(r.disk_bytes)) + '</td>' +
          '<td>' + (slug ? '<a href="/api/results/' + enc(slug) + '/repro.zip" download="reproduce_' + esc(slug) + '.zip" title="Download self-contained reproduction package (.zip)">Repro .zip</a>' : '—') + '</td>' +
          '<td>' + (slug ? '<a href="#/?recreate=' + enc(slug) + '" title="Start a new simulation populated from this result">Recreate</a>' : '—') + '</td>' +
          (adminUnlocked ? '<td><button type="button" class="small danger-ghost res-delete-btn" data-slug="' + esc(slug) + '" data-title="' + esc(r.title || slug) + '">Delete</button></td>' : '') + '</tr>';
      }).join('') + '</tbody></table>';
    $$('.cmp-check', wrap).forEach(cb => cb.addEventListener('change', () => {
      const slug = cb.getAttribute('data-slug');
      if (cb.checked) compareSet.add(slug); else compareSet.delete(slug);
      updateCompareBtn();
    }));
    $$('.res-delete-btn', wrap).forEach(btn => btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-slug');
      const title = btn.getAttribute('data-title') || slug;
      if (!adminPassword) { setStatus(statusEl, 'Admin password is missing; unlock admin mode again.', 'error'); return; }
      if (!confirm('Delete result "' + title + '" (' + slug + ')? This permanently removes its files from server disk and cannot be undone.')) return;
      btn.disabled = true;
      try {
        const res = await fetch('/api/results/' + enc(slug), { method: 'DELETE', headers: { 'X-Admin-Password': adminPassword } });
        const txt = await res.text();
        let data = null; try { data = JSON.parse(txt); } catch (e) { /* ignore */ }
        if (!res.ok) {
          if (res.status === 403) { adminUnlocked = false; adminPassword = null; updateAdminUi(); }
          throw new Error((data && data.error) || txt || ('HTTP ' + res.status));
        }
        all = all.filter(r => String(r.slug) !== slug);
        compareSet.delete(slug);
        if (compareSet.size < 2) compareSet.clear();
        renderFeaturedCohorts();
        renderTable(); updateCompareBtn();
        setStatus(statusEl, 'Deleted result ' + slug + '.', 'success');
      } catch (e) {
        setStatus(statusEl, 'Could not delete result: ' + (e && e.message ? e.message : e), 'error');
      } finally { btn.disabled = false; }
    }));
  }
  $('#resAdminBtn').addEventListener('click', async () => {
    if (adminUnlocked) {
      adminUnlocked = false; adminPassword = null;
      updateAdminUi(); renderTable();
      setStatus(statusEl, 'Admin mode exited.', 'info');
      return;
    }
    try {
      const pw = await window.askAdminPassword('Admin: delete results', 'Enter the admin password to reveal result deletion controls. Default password is set with BCELLAPP_ADMIN_PASSWORD on the server.');
      if (!pw) return;
      adminPassword = pw; adminUnlocked = true;
      updateAdminUi(); renderTable();
      setStatus(statusEl, 'Admin mode enabled. Use the Delete button on a result row to remove that result permanently.', 'info');
    } catch (e) {
      setStatus(statusEl, 'Admin authentication failed: ' + (e && e.message ? e.message : e), 'error');
    }
  });
  ['resSearch'].forEach(id => $('#' + id).addEventListener('input', renderTable));
  ['resKind', 'resCondition'].forEach(id => $('#' + id).addEventListener('change', renderTable));

  try {
    const data = await fetchJSON('/api/results');
    all = Array.isArray(data) ? data : [];
    const conds = Array.from(new Set(all.map(r => r.condition).filter(c => c !== null && c !== undefined && c !== ''))).sort();
    $('#resCondition').innerHTML = '<option value="">All conditions</option>' + conds.map(c => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
    updateAdminUi();
    renderFeaturedCohorts();
    renderTable(); updateCompareBtn();
  } catch (err) {
    setStatus(statusEl, 'Could not load results: ' + err.message, 'error');
    $('#resTableWrap').innerHTML = '';
  }
}

/* ---------- 3. Run detail ---------- */
async function renderRun(app, slug) {
  /* Invalidate any previous snapshot-player prefetch/stats chains on route change. */
  playerRenderGeneration++;
  try {
    const preMeta = await fetchJSON('/api/results/' + enc(slug));
    if (preMeta && String(preMeta.kind || '').toLowerCase() === 'cohort' && typeof window.renderCohortResult === 'function') {
      await window.renderCohortResult(app, slug, preMeta);
      return;
    }
  } catch (e) { /* fall through to the standard run view */ }
  app.innerHTML =
    '<p><a href="#/results">&larr; All results</a></p>' +
    '<div class="page-head"><h1 id="runTitle">Run</h1><p class="subtitle" id="runSlug"></p>' +
      '<div class="btn-row" style="margin-top:8px"><a class="btn primary" id="recreateRunBtn" href="#/?recreate=' + enc(slug) + '">Start new simulation based on these results</a><button type="button" class="btn" id="runJumpCC">Cell-cycle phase line graphs</button></div></div>' +
    '<div id="runStatus" class="status-box" style="display:none"></div>' +
    '<section class="card"><h2>Metadata</h2><div id="metaTable"><p class="muted">Loading metadata…</p></div></section>' +
    '<section class="card"><h2>Time series</h2>' +
      '<div class="toolbar"><label class="field" for="varSelect"><span class="lbl">Variable</span><input type="text" id="varSelect" list="varSelectOptions" autocomplete="off" spellcheck="false" placeholder="Type to search, e.g. RelA" aria-label="Variable (autocomplete)" style="min-width:260px"><datalist id="varSelectOptions"></datalist></label>' +
      '<label class="inline-check" style="padding-bottom:8px"><input type="checkbox" id="logToggle"> Log scale (y)</label>' +
      '<label class="inline-check hidden-section" id="runSteadyToggleWrap" title="Show or hide the absolute steady-state (t=0) box plots on the left"><input type="checkbox" id="runSteadyToggle" checked> Steady State</label>' +
      '<label class="field" title="Plot absolute values or fold change relative to t=0"><span class="lbl">Values</span><select id="runValueMode"><option value="absolute">Absolute values</option><option value="fold">Fold change from t=0</option></select></label>' +
      '<label class="field hidden-section" id="runErrWrap" title="Choose whether shaded error bands show SD across replicate runs or SD across individual cells (when available)."><span class="lbl">Error region</span><select id="runErrMode"><option value="replicate">Replicates</option><option value="cell">Cells</option></select></label>' +
      '<label class="inline-check hidden-section" id="runTreatLineWrap" title="Overlay the treatment start time as a dashed vertical line on the plot"><input type="checkbox" id="runTreatLine"> Treatment start</label>' +
      '<label class="field run-gen-show" title="Overlay per-generation counts on the cell-number curve (generation 1 = line colour, each generation lighter towards white, semi-transparent)"><span class="lbl">Show generation</span><select id="runGenShow" disabled><option value="off">Off</option></select></label>' +
      '<button type="button" id="runExportCsv">Export data (CSV)</button>' +
      '<span class="export-label">Export plot:</span>' +
      '<button type="button" id="runExportPng">PNG</button><button type="button" id="runExportTiff">TIFF</button><button type="button" id="runExportSvg">SVG</button></div>' +
      '<div id="runExportStatus" class="status-box" style="display:none"></div>' +
      '<div class="timecourse-split" id="runChartSplit">' +
        '<button type="button" class="steady-tray-tab hidden-section" id="runSteadyTab" aria-expanded="true" aria-controls="runSteadyPanel" title="Show or hide steady-state box plots"><span class="steady-tray-arrow" id="runSteadyTabArrow">◀</span><span class="steady-tray-label">Steady State</span></button>' +
        '<aside class="steady-panel hidden-section" id="runSteadyPanel" aria-label="Absolute steady-state concentration box plots">' +
          '<div class="steady-head"><span class="steady-title" id="runSteadyTitle">Steady State</span></div>' +
          '<canvas id="runSteadyChart" class="steady-chart" width="220" height="300" role="img" aria-label="Absolute steady-state box plots"></canvas>' +
          '<div class="chart-note" id="runSteadyNote"></div>' +
        '</aside>' +
        '<div class="timecourse-main"><canvas id="seriesChart" class="main-chart" width="980" height="360" role="img" aria-label="Run time-course plot"></canvas></div>' +
      '</div>' +
      '<div id="seriesNote" class="chart-note"></div></section>' +
    '<section class="card hidden-section" id="inputCurvesCard"><h2>Input curves <span id="runInputNote" class="muted" style="font-size:12.5px;font-weight:400"></span></h2>' +
      '<div class="toolbar"><label class="field"><span class="lbl">Phase</span><select id="runInputPhase"><option value="TC" selected>Time course</option><option value="SS">Steady state</option><option value="both">Both steady state &amp; time course</option></select></label></div>' +
      '<canvas id="runInputChart" class="main-chart" width="980" height="300"></canvas>' +
      '<div id="runInputLegend" class="legend-row"></div>' +
      '<div id="runInputStatus" class="chart-note"></div></section>' +
    '<details class="card result-tray hidden-section" id="cellCycleCard" open>' +
      '<summary class="result-tray-summary"><h2>Cell cycle analysis <span class="muted" style="font-size:13px;font-weight:400">phase line graphs, durations and heat map · phases by Get_CC_transitions switching points</span></h2><span id="ccReason" class="result-tray-reason hidden-section"></span></summary>' +
      '<div class="result-tray-body" id="cellCycleTrayBody">' +
      '<div id="ccStatus" class="status-box" style="display:none"></div>' +
      '<div id="ccBody" class="hidden-section">' +
        '<div class="toolbar cc-controls">' +
          '<label class="field"><span class="lbl">Population filter</span><select id="ccFounder"><option value="all">All founders</option></select></label>' +
          '<label class="field"><span class="lbl">Individual cell</span><select id="ccCell"><option value="all">All cells</option></select></label>' +
          '<label class="field"><span class="lbl">Region</span><select id="ccRegion"><option value="">Whole field (all cells)</option></select></label>' +
          '<div class="field cc-timeframe-field"><span class="lbl">Timeframe (h)</span><div class="cc-time-inputs"><input type="number" id="ccTimeFrom" step="any" placeholder="start" aria-label="Timeframe start in hours"><span>–</span><input type="number" id="ccTimeTo" step="any" placeholder="end" aria-label="Timeframe end in hours"></div></div>' +
          '<button type="button" class="small" id="ccApplyTimeframe">Apply</button>' +
          '<span id="ccSubsetInfo" class="muted"></span>' +
          '<div class="btn-row" style="margin:0"><button type="button" class="small" data-cc-export="csv" data-fmt="csv">Export data (CSV)</button>' +
            '<a class="btn small" href="/api/runs/' + enc(slug) + '/analysis_notebook.ipynb?include=cellcycle" download>Export Julia notebook</a></div>' +
        '</div>' +
        '<div id="ccFilterNote" class="chart-note"></div>' +
        '<div id="ccSummaryTiles" class="cc-tiles"></div>' +
        '<div class="card cc-chart-card" id="ccMarkerCard"><div class="aa-head"><h3>Cell-cycle phase line graphs — average cell trajectories (mean ± SD)</h3><div class="aa-actions">' +
          '<label class="inline-check" style="padding-bottom:0"><input type="checkbox" id="ccMarkerSd" checked> ± SD bands</label>' +
          '<button type="button" class="small" data-cc-export="markers" data-fmt="csv">CSV</button>' +
          '<button type="button" class="small" data-cc-export="markers" data-fmt="png">PNG</button>' +
          '<button type="button" class="small" data-cc-export="markers" data-fmt="tiff">TIFF</button>' +
          '<button type="button" class="small" data-cc-export="markers" data-fmt="svg">SVG</button></div></div>' +
          '<canvas id="ccMarkerCanvas" class="main-chart" style="width:100%;height:430px"></canvas>' +
          '<div id="ccMarkerLegend" class="legend-row"></div><div id="ccMarkerNote" class="chart-note"></div></div>' +
        '<div class="cc-grid">' +
          '<div class="card cc-chart-card"><div class="aa-head"><h3>Phase durations</h3><div class="aa-actions">' +
            '<label class="field cc-inline-field"><span class="lbl">Plot type</span><select id="ccPhasePlotType"><option value="violin" selected>Violin plots</option><option value="box">Box plots</option></select></label>' +
            '<button type="button" class="small" data-cc-export="phase" data-fmt="png">PNG</button>' +
            '<button type="button" class="small" data-cc-export="phase" data-fmt="tiff">TIFF</button>' +
            '<button type="button" class="small" data-cc-export="phase" data-fmt="svg">SVG</button></div></div>' +
            '<canvas id="ccPhaseCanvas" class="main-chart" style="width:100%;height:390px"></canvas></div>' +
          '<div class="card cc-chart-card"><div class="aa-head"><h3>Total cycle time split by phase — all cells</h3><div class="aa-actions">' +
            '<button type="button" class="small" data-cc-export="stack" data-fmt="png">PNG</button>' +
            '<button type="button" class="small" data-cc-export="stack" data-fmt="tiff">TIFF</button>' +
            '<button type="button" class="small" data-cc-export="stack" data-fmt="svg">SVG</button></div></div>' +
            '<canvas id="ccStackCanvas" class="main-chart" style="width:100%;height:360px"></canvas><div id="ccStackNote" class="chart-note"></div></div>' +
        '</div>' +
        '<div class="card cc-chart-card cc-compare-card" id="ccCompareCard"><div class="aa-head"><h3>Compare phases across regions &amp; time windows</h3><div class="aa-actions">' +
          '<label class="field cc-inline-field"><span class="lbl">Compare phase</span><select id="ccCmpPhase"><option value="G1" selected>G1</option><option value="S">S</option><option value="G2">G2</option><option value="M">M</option><option value="total">Total cycle</option></select></label>' +
          '<label class="field cc-inline-field"><span class="lbl">Plot type</span><select id="ccCmpPlotType"><option value="violin" selected>Violin plots</option><option value="box">Box plots</option></select></label>' +
          '<button type="button" class="small" id="ccCmpExportCsv">Export comparison (CSV)</button>' +
          '<button type="button" class="small" data-cc-cmp-export="png">PNG</button>' +
          '<button type="button" class="small" data-cc-cmp-export="tiff">TIFF</button>' +
          '<button type="button" class="small" data-cc-cmp-export="svg">SVG</button></div></div>' +
          '<div class="toolbar cc-controls cc-cmp-controls">' +
            '<div class="field cc-cmp-regions-field"><span class="lbl">Regions to compare</span><div id="ccCmpRegions" class="cc-check-group"></div></div>' +
            '<div class="field cc-cmp-windows-field"><span class="lbl">Time windows to compare (h)</span><div id="ccCmpWindows" class="cc-windows-list"></div>' +
              '<div class="btn-row cc-window-actions" style="margin:5px 0 0"><button type="button" class="small" id="ccCmpWinFull">Full timecourse</button><button type="button" class="small" id="ccCmpWinSplit2">Split 2</button><button type="button" class="small" id="ccCmpWinSplit3">Split 3</button><button type="button" class="small" id="ccCmpWinSplit4">Split 4</button><button type="button" class="small" id="ccCmpWinAdd">+ Add window</button></div></div>' +
            '<button type="button" class="small primary" id="ccCmpApply">Compare selected</button>' +
          '</div>' +
          '<div id="ccCmpStatus" class="status-box" style="display:none"></div>' +
          '<div id="ccCmpBody" class="hidden-section">' +
            '<div id="ccCmpNote" class="chart-note"></div>' +
            '<div class="cc-grid cc-cmp-grid">' +
              '<div class="cc-panel"><div class="cc-panel-head"><h4 class="cc-panel-title">Mean phase split by group</h4></div><canvas id="ccCmpStackCanvas" class="main-chart" style="width:100%;height:380px"></canvas></div>' +
              '<div class="cc-panel"><div class="cc-panel-head"><h4 class="cc-panel-title" id="ccCmpPhaseTitle">Phase distribution by group</h4></div><canvas id="ccCmpPhaseCanvas" class="main-chart" style="width:100%;height:390px"></canvas></div>' +
            '</div>' +
            '<div class="cc-panel span-all hidden-section" id="ccCmpMarkerPanel"><div class="cc-panel-head"><h4 class="cc-panel-title">Cell-cycle phase line graphs — average cell trajectories by group (reference = first group, mean ± SD)</h4><div class="cc-panel-tools">' +
              '<label class="inline-check"><input type="checkbox" id="ccCmpMarkerSd"> ± SD bands</label>' +
              '<button type="button" class="small" data-cc-cmp-marker-export="csv">CSV</button>' +
              '<button type="button" class="small" data-cc-cmp-marker-export="png">PNG</button>' +
              '<button type="button" class="small" data-cc-cmp-marker-export="tiff">TIFF</button>' +
              '<button type="button" class="small" data-cc-cmp-marker-export="svg">SVG</button></div></div>' +
              '<canvas id="ccCmpMarkerCanvas" class="main-chart" style="width:100%;height:430px"></canvas>' +
              '<div id="ccCmpMarkerLegend" class="legend-row"></div><div id="ccCmpMarkerNote" class="chart-note"></div></div>' +
            '<div id="ccCmpTableWrap" class="table-wrap"></div>' +
          '</div>' +
        '</div>' +
        '<div class="card cc-chart-card cc-heat-card"><div class="aa-head"><h3>Phase time-course heat map (lineage bands)</h3><div class="aa-actions">' +
          '<button type="button" class="small" id="ccHeatExpandBtn" title="Expand or collapse the heat map height (you can also drag the corner handle)">Expand</button>' +
          '<button type="button" class="small" data-cc-export="heat" data-fmt="png">PNG</button>' +
          '<button type="button" class="small" data-cc-export="heat" data-fmt="tiff">TIFF</button>' +
          '<button type="button" class="small" data-cc-export="heat" data-fmt="svg">SVG</button></div></div>' +
          '<div class="cc-heat-resize-shell"><div id="ccHeatWrap" class="cc-heat-resize-wrap">' +
            '<canvas id="ccHeatCanvas" class="main-chart" style="width:100%;height:420px"></canvas>' +
            '<div id="ccHeatResizeHandle" class="cc-heat-resize-handle" role="separator" aria-label="Drag to resize heat map" title="Drag to resize width and height (double-click resets)"></div>' +
          '</div></div><div id="ccHeatTip" class="cc-heat-tip" style="display:none"></div></div>' +
        '<p class="muted" style="font-size:12.5px">Phase colours: M (black), G1 (red), S (green), G2 (light green). Switching points are determined per cell from Cdh1/cycA/cycB/cycE/Mass trajectories following the Get_CC_transitions logic. Restrict the single-selection views above by entering a timeframe and/or choosing a region drawn on the spatial plot, or use the comparison card to compare multiple regions and time windows simultaneously.</p>' +
      '</div></div></details>' +
    '<section class="card hidden-section" id="autoAnalysesCard"><h2>Predefined analyses <span id="aaNote" class="muted" style="font-size:13px;font-weight:400"></span></h2>' +
      '<div id="aaStatus" class="status-box" style="display:none"></div>' +
      '<div id="aaBody" class="hidden-section"><div id="aaList" class="aa-list"></div>' +
      '<div class="btn-row"><a class="btn" id="aaNotebookLink" href="/api/runs/' + enc(slug) + '/analysis_notebook.ipynb?include=analyses" download>Export analysis notebook (.ipynb)</a></div></div></section>' +
    '<details class="card result-tray" id="lineageCard" open>' +
      '<summary class="result-tray-summary"><h2>Lineage tree</h2><span id="lineageReason" class="result-tray-reason hidden-section"></span></summary>' +
      '<div class="result-tray-body" id="lineageBody">' +
      '<div class="toolbar"><label class="field"><span class="lbl">Founder lineage</span><select id="lineageFounder"><option value="all">All founders</option></select></label>' +
      '<label class="field lineno-height-field" title="Plot height in pixels (or drag the handle in the bottom-right corner of the tree)"><span class="lbl">Tree height (px)</span><input type="number" id="lineageHeight" min="200" max="1600" step="20" value="460"></label>' +
      '<label class="field cc-inline-field"><span class="lbl">Colour by</span><select id="lineageColourBy" title="Colour the lineage tree by generation or by drawn spatial region"><option value="generation">Generation</option></select></label>' +
      '<label class="field cc-inline-field"><span class="lbl">Generation colours</span><select id="lineagePalette" class="gen-palette-select" title="Colour palette/gradient for generation colouring"></select></label>' +
      '<button type="button" id="lineageResetView" class="small" title="Reset zoom and pan to show the full tree">Reset zoom</button>' +
      '<button type="button" id="lineageExportCsv">Export data (CSV)</button>' +
      '<span class="export-label">Export plot:</span>' +
      '<button type="button" id="lineageExportPng">PNG</button><button type="button" id="lineageExportTiff">TIFF</button><button type="button" id="lineageExportSvg">SVG</button></div>' +
      '<div id="lineageStatus" class="status-box" style="display:none"></div>' +
      '<div id="lineageInfo" class="chart-note"></div>' +
      '<div class="lineage-resize-wrap"><canvas id="lineageChart" class="main-chart lineage-chart" width="1100" height="460" role="img" aria-label="Lineage tree"></canvas>' +
        '<div id="lineageResizeHandle" class="lineage-resize-handle" role="separator" aria-label="Drag to resize lineage tree height" title="Drag to resize height (double-click resets)"></div></div>' +
      '<div id="lineageLegend" class="gradient-legend"><div class="gradient-bar"></div><div class="gradient-labels"><span id="lineageGenMin">generation min</span><span id="lineageGenMax">generation max</span></div></div>' +
      '<div id="lineageRegionLegend" class="lineage-region-legend hidden-section"></div>' +
    '</div></details>' +
    '<section class="card" id="snapCard"><h2>Snapshots</h2><div id="snapStatus" class="status-box" style="display:none"></div>' +
      '<div id="snapStrideNote" class="chart-note hidden-section"></div>' +
      '<div id="snapBody" class="hidden-section">' +
        '<div class="player-controls">' +
          '<button type="button" id="playBtn" class="primary">Play</button>' +
          '<button type="button" id="prevBtn">Previous</button><button type="button" id="nextBtn">Next</button>' +
          '<span class="scrub"><input type="range" id="scrub" min="0" max="0" value="0" aria-label="Frame scrubber"></span>' +
          '<span class="frame-display" id="frameDisplay">—</span>' +
          '<label class="field snap-size-field" title="Spatial plot size in pixels (keeps 1:1 aspect ratio; or drag the corner handle)"><span class="lbl">Plot size (px)</span><input type="number" id="snapSize" min="200" max="1600" step="20" value="600"></label>' +
          '<label class="field" style="min-width:130px"><span class="lbl">Speed</span><select id="speedSel">' +
            '<option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option><option value="8">8×</option></select></label>' +
          '<label class="field export-speed-field"><span class="lbl">Export speed</span><select id="exportSpeedSel">' +
            '<option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option><option value="8">8×</option></select></label>' +
          '<label class="field export-format-field"><span class="lbl">Format</span><select id="exportFormatSel">' +
            '<option value="webm-vp9" selected>WebM (VP9)</option><option value="webm-vp8">WebM (VP8)</option><option value="mp4">MP4 (H.264)</option><option value="mov">MOV (H.264)</option></select></label>' +
          '<button type="button" id="exportMovieBtn">Export movie</button>' +
          '<span id="exportEstimate" class="export-estimate" aria-live="polite"></span>' +
        '</div>' +
        '<div class="player-result-row"><span id="exportStatus" class="export-status" aria-live="polite"></span><span id="exportLinkWrap" class="export-link-wrap"></span></div>' +
        '<div class="export-note">Exports at the current canvas size with current colouring/focal-plane/overlay settings. Shorter exports use higher frame rates (1× = 15 fps, capped at 60 fps); MP4/MOV are H.264 (transcoded server-side when the browser cannot record them natively).</div>' +
        '<div class="toolbar">' +
          '<label class="field"><span class="lbl">Colouring</span><select id="colourMode">' +
            '<option value="type">Cell type</option><option value="generation">Generation</option><option value="concentration">Concentration Z-score</option></select></label>' +
          '<label class="field hidden-section" id="concWrap"><span class="lbl">Concentration</span><select id="concSelect"></select><span class="lbl" style="margin-top:8px">Z-score scope</span><select id="concScope"><option value="frame" selected>Per frame (this FoV)</option><option value="cell">Per cell over time</option><option value="global">All cells &amp; frames</option></select></label>' +
          '<div id="cytokineControls" class="field-controls" style="margin-bottom:0">' +
            '<label class="inline-check" style="padding-bottom:8px"><input type="checkbox" id="cytokineOverlayToggle" checked> Cytokine overlay</label>' +
            '<label class="field" style="min-width:180px"><span class="lbl">Cytokine field</span><select id="playerFieldSignal"><option value="__dose">Combined NIK dose</option></select></label>' +
          '</div>' +
        '</div>' +
        '<div id="typeColors" class="type-colors"></div>' +
        '<div id="genLegend" class="gradient-legend hidden-section"><div class="gradient-bar"></div><div class="gradient-labels"><span id="genMin">generation min</span><span id="genMax">generation max</span></div></div>' +
        '<div id="concLegendNote" class="muted hidden-section" style="font-size:12.5px;max-width:600px">Diverging blue–white–red by z-score within this frame (−2…+2). Stromal (non-tumour / null) cells are grey.</div>' +
        '<div id="focalWrap" class="z-slider-row hidden-section" style="margin-bottom:10px"><label for="focalSlider" style="font-weight:600;font-size:13px">Focal plane z</label>' +
          '<input type="range" id="focalSlider" min="-300" max="300" value="0" step="5"><span id="focalVal" class="frame-display">0 µm</span></div>' +
        '<div id="rotateHint3d" class="muted hidden-section" style="font-size:12.5px;margin-bottom:6px">Drag the canvas to rotate the 3D view.</div>' +
        '<div id="note3d" class="note-3d hidden-section">3D run — drag the canvas to rotate; cells away from the focal plane are faded.</div>' +
        '<div class="snap-canvas-wrap">' +
          '<canvas id="snapCanvas" class="snap-canvas" width="600" height="600" role="img" aria-label="Spatial snapshot frame"></canvas>' +
          '<div id="bufferWrap" class="buffer-overlay" aria-live="polite">' +
            '<span id="bufferStatus" class="buffer-status"></span>' +
            '<span class="buffer-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span id="bufferFill" class="buffer-fill" style="width:0%"></span></span>' +
          '</div>' +
          '<div id="snapResizeHandle" class="spatial-resize-handle" role="separator" aria-label="Drag to resize spatial plot (maintains aspect ratio)" title="Drag to resize (keeps square aspect ratio; double-click resets)"></div>' +
        '</div>' +
        '<div class="player-region-row">' +
          '<button type="button" id="regionDrawBtn">Select region</button>' +
          '<label class="field region-tool-field"><span class="lbl">Region tool</span><select id="regionTool">' +
            '<option value="rect" selected>Rectangle</option><option value="poly">Polygon</option><option value="point">Point + radius</option></select></label>' +
          '<label class="field region-radius-field"><span class="lbl">Radius (µm)</span><input type="number" id="regionRadius" min="1" max="1000" step="5" value="100"></label>' +
          '<button type="button" id="regionPolyFinish" class="hidden-section">Finish polygon</button>' +
          '<button type="button" id="regionClearBtn">Clear regions</button>' +
          '<span id="regionDrawHint" class="muted">Press “Select region”, then drag a rectangle on the frame to capture cells.</span>' +
        '</div>' +
        '<div id="playerFieldLegend" class="field-legend hidden-section" style="max-width:600px">' +
          '<div class="field-legend-name" id="playerFieldName">Combined NIK dose</div>' +
          '<div class="field-gradient-bar"></div>' +
          '<div class="gradient-labels"><span>0</span><span id="playerFieldMax">—</span></div>' +
          '<div id="playerFieldNote" class="field-note hidden-section"></div>' +
          '<div id="playerFieldError" class="error-text field-error hidden-section"></div>' +
        '</div>' +
      '</div><p id="snapNone" class="muted hidden-section">This run has no snapshots.</p></section>' +
    '<section class="card hidden-section" id="regionCard"><h2>Region comparison</h2>' +
      '<div class="toolbar">' +
        '<label class="field"><span class="lbl">Measurement</span><select id="regionMeasure"></select></label>' +
        '<label class="field"><span class="lbl">Plot type</span><select id="regionPlotType"><option value="violin" selected>Violin</option><option value="box">Box (with points)</option></select></label>' +
        '<button type="button" id="regionExportCsv">Export data (CSV)</button>' +
        '<span class="export-label">Export plot:</span>' +
        '<button type="button" id="regionExportPng">PNG</button><button type="button" id="regionExportTiff">TIFF</button><button type="button" id="regionExportSvg">SVG</button>' +
      '</div>' +
      '<div id="regionStatus" class="status-box" style="display:none"></div>' +
      '<div id="regionList" class="region-list muted">No regions defined yet — press “Select region”, then drag a rectangle on a frame above.</div>' +
      '<canvas id="regionChart" class="main-chart region-chart" width="1000" height="460" role="img" aria-label="Region comparison chart"></canvas>' +
      '<div id="regionStats" class="region-stats"></div>' +
    '</section>' +
    '<section class="card" id="runModelCard"><h2>Model diagram <span class="muted" style="font-size:13px;font-weight:400">click a module, then a species node for concentration mean ± SD or an arrow for its rate-law flux</span></h2>' +
      '<div id="runModelGraphHost"><p class="muted">Loading model diagram…</p></div></section>' +
    '<section class="card"><h2>Downloads</h2><div id="downloadsWrap"><p class="muted">Loading…</p></div></section>';

  $('#runSlug').textContent = slug;
  const runJumpCC = $('#runJumpCC');
  if (runJumpCC) runJumpCC.addEventListener('click', () => {
    const markerEl = document.querySelector('#ccMarkerCard');
    const cardEl = document.querySelector('#cellCycleCard');
    const target = (markerEl && markerEl.offsetParent !== null) ? markerEl : cardEl;
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  const statusEl = $('#runStatus');
  let meta = null;
  try {
    meta = await fetchJSON('/api/results/' + enc(slug));
  } catch (err) {
    setStatus(statusEl, 'Could not load metadata: ' + err.message, 'error');
    $('#metaTable').innerHTML = '<p class="error-text">Metadata unavailable.</p>';
    $('#downloadsWrap').innerHTML = '<p class="muted">No file list available.</p>';
    return;
  }
  document.title = (meta.title || slug) + ' — Multiscale Modelling Tool';
  $('#runTitle').textContent = meta.title || slug;
  const modelHasCC = (meta.has_cellcycle === undefined || meta.has_cellcycle === null) ? true : !!meta.has_cellcycle;
  const modelHasApop = (meta.has_apoptosis === undefined || meta.has_apoptosis === null) ? true : !!meta.has_apoptosis;
  const modelHasPopulationDynamics = modelHasCC || modelHasApop;
  const modelHasLineageTray = modelHasCC && modelHasApop;
  const lineageTrayReason = !modelHasLineageTray
    ? (!modelHasCC && !modelHasApop
      ? 'Not available — this model has no cell cycle or apoptosis module.'
      : (!modelHasCC
        ? 'Not available — this model has no cell cycle module (lineage tree requires both cell cycle and apoptosis).'
        : 'Not available — this model has no apoptosis module (lineage tree requires both cell cycle and apoptosis).'))
    : '';
  const runIsSpatialResult = String(meta.kind || '').toLowerCase() === 'spatial';
  const hiddenRunSeriesVars = new Set();
  if (!modelHasCC) { hiddenRunSeriesVars.add('n_genmax'); hiddenRunSeriesVars.add('births'); }
  if (!modelHasApop) { hiddenRunSeriesVars.add('deaths_mito'); hiddenRunSeriesVars.add('deaths_other'); }
  if (!modelHasPopulationDynamics) hiddenRunSeriesVars.add('n_tumour');
  function runSeriesVarVisible(raw) {
    const s = String(raw === null || raw === undefined ? '' : raw);
    return !hiddenRunSeriesVars.has(s) && !hiddenRunSeriesVars.has(seriesDisplayBase(s));
  }
  if (!modelHasCC) {
    const jcc = $('#runJumpCC'); if (jcc) jcc.classList.add('hidden-section');
    const gwrap = document.querySelector('.run-gen-show'); if (gwrap) gwrap.classList.add('hidden-section');
    const genSel = $('#runGenShow'); if (genSel) genSel.disabled = true;
    const cm = $('#colourMode');
    if (cm) {
      const opt = cm.querySelector('option[value="generation"]');
      if (opt) opt.remove();
      if (cm.value === 'generation') cm.value = 'type';
    }
  }
  if (!modelHasLineageTray) {
    setResultTrayUnavailable('#lineageCard', '#lineageBody', '#lineageReason', lineageTrayReason);
  }
  if (meta.has_snapshots === false) {
    const sc = $('#snapCard'); if (sc) sc.classList.add('hidden-section');
  }
  const metaSeriesVarsVisible = Array.isArray(meta.series_vars)
    ? meta.series_vars.filter(v => v !== 'time_h' && v !== 'time' && runSeriesVarVisible(v)) : [];
  const metaRows = [
    ['Title', esc(meta.title || slug)], ['Slug', esc(meta.slug || slug)],
    ['Kind', meta.kind ? '<span class="badge ' + esc(meta.kind) + '">' + esc(meta.kind) + '</span>' : '—'],
    ['Condition', esc(meta.condition || '—')], ['Treatment', esc(meta.treatment || '—')],
    ['Treatment start (h)', esc(fmt(meta.treatment_start_h))]
  ];
  if (modelHasCC) metaRows.push(['divCV', esc(fmt(meta.divCV))]);
  metaRows.push(['Founders', esc(fmt(meta.n_founders))], ['Replicates', esc(replicateText(meta))], ['Duration (h)', esc(fmt(meta.duration_h))]);
  if (runIsSpatialResult) {
    metaRows.push(['Dimensions', esc(meta.dim !== undefined ? meta.dim : (meta.dimension !== undefined ? meta.dimension : ''))]);
    metaRows.push(['Domain (µm)', esc(fmt(meta.domain_um))]);
  }
  metaRows.push(['Source', esc(meta.source || '—')]);
  if (modelHasPopulationDynamics) metaRows.push(['Screened', esc(boolText(meta.screened))]);
  if (meta.has_snapshots) metaRows.push(['Has snapshots', esc(boolText(meta.has_snapshots))]);
  metaRows.push(['Series variables', esc(metaSeriesVarsVisible.join(', '))]);
  $('#metaTable').innerHTML = metaTableHTML(metaRows);
  const runTreatStart = Number(meta.treatment_start_h);
  const runHasTreatStart = Number.isFinite(runTreatStart) && runTreatStart > 0;
  const runTreatLineWrap = $('#runTreatLineWrap');
  const runTreatLineEl = $('#runTreatLine');
  if (runTreatLineWrap) runTreatLineWrap.classList.toggle('hidden-section', !runHasTreatStart);
  function runTreatmentVlines() {
    if (!runHasTreatStart || !runTreatLineEl || !runTreatLineEl.checked) return [];
    return [{ x: runTreatStart, label: 'Treatment start (' + fmt(runTreatStart) + ' h)', color: '#b45309' }];
  }
  if (window.initResultsModelGraph) { try { window.initResultsModelGraph($('#runModelGraphHost'), slug, {}); } catch (e) { /* ignore */ } }
  if (window.initAutoAnalysesSection) { try { window.initAutoAnalysesSection(slug, meta); } catch (e) { /* ignore */ } }
  /* downloads */
  const files = Array.isArray(meta.files) ? meta.files : [];
  const reproBlock = '<div class="repro-download" style="margin-bottom:12px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--surface-2)">' +
    '<div class="btn-row" style="margin-top:0"><a class="btn primary" href="/api/results/' + enc(slug) + '/repro.zip" download="reproduce_' + esc(slug) + '.zip">Download reproduction package (.zip)</a>' +
    '<a class="btn" href="/api/runs/' + enc(slug) + '/analysis_notebook.ipynb" download="analysis_' + esc(slug) + '.ipynb" title="Self-contained Julia notebook with run overview, cell-cycle analysis (where available) and notebook-detected analyses">Download Julia analysis notebook (.ipynb)</a></div>' +
    '<p class="muted" style="font-size:12.5px;margin:8px 0 0">Self-contained JupyterHub package: Julia notebook in the sheet format (parameters, conditions, mutations, steady state and time course input curves) plus the model definition files, initial conditions, solver helpers, Project.toml and Manifest.toml' +
    (String(meta.kind || '').toLowerCase() === 'spatial' ? ', template arrangement and the spatial engine.' : '.') + '</p></div>';
  $('#downloadsWrap').innerHTML = reproBlock + (files.length
    ? '<ul class="files-list">' + files.map(f => '<li><a href="/api/runs/' + enc(slug) + '/file/' + enc(f) + '" download="' + esc(f) + '">' + esc(f) + '</a></li>').join('') + '</ul>'
    : '<p class="muted">No files listed for this run.</p>');

  /* time series */
  let seriesData = null;
  let runExportState = null;
  let runLineageData = null;
  let runHoverT = null;
  let runSeriesDraw = null;
  let runInputCurvesDraw = null;
  window.__onGenPaletteChange = () => {
    if (runSeriesDraw) runSeriesDraw(runHoverT);
    if (runInputCurvesDraw) runInputCurvesDraw();
    try { if (currentFrame) drawSnapshot(currentFrame); } catch (e) { /* snapshot not initialised yet */ }
  };
  const runGenShowSel = $('#runGenShow');
  function updateRunGenShowOptions(data) {
    if (!runGenShowSel) return;
    if (!modelHasCC) {
      runGenShowSel.innerHTML = '<option value="off">Off</option>';
      runGenShowSel.value = 'off';
      runGenShowSel.disabled = true;
      return;
    }
    const prev = runGenShowSel.value || 'off';
    const has = !!(data && Array.isArray(data.nodes) && data.nodes.length);
    let html = '<option value="off">Off</option>';
    if (has) {
      html += '<option value="all">All generations</option>';
      const maxG = data.max_gen || 0;
      for (let g = 1; g <= maxG; g++) html += '<option value="g' + g + '">Generation ' + g + '</option>';
    }
    runGenShowSel.innerHTML = html;
    runGenShowSel.value = Array.from(runGenShowSel.options).some(o => o.value === prev) ? prev : 'off';
    runGenShowSel.disabled = !has;
  }
  try {
    seriesData = await fetchJSON('/api/runs/' + enc(slug) + '/series');
    const columns = Array.isArray(seriesData.columns) ? seriesData.columns : [];
    const rows = Array.isArray(seriesData.rows) ? seriesData.rows : [];
    const runReplicates = Math.max(1, Number(seriesData.replicates || meta.replicates || 1) || 1);
    let vars = [];
    if (Array.isArray(meta.series_vars) && meta.series_vars.length && columns.length) vars = meta.series_vars.filter(v => columns.indexOf(v) !== -1);
    if (!vars.length && Array.isArray(meta.series_vars) && meta.series_vars.length) vars = meta.series_vars.slice();
    if (!vars.length) vars = columns.filter(c => c !== 'time_h' && c !== 'time');
    vars = seriesVarPairs(vars).filter(v => v !== 'time_h' && v !== 'time').filter(runSeriesVarVisible);
    if (!vars.length) vars = seriesVarPairs(columns.filter(c => c !== 'time_h' && c !== 'time')).filter(runSeriesVarVisible);
    const sel = $('#varSelect');
    const varOptionsEl = $('#varSelectOptions');
    const hasSdForVar = v => !!(sdColumnFor(v, columns) || repSdColumnFor(v, columns));
    const varFriendly = v => seriesFriendlyLabel(v, hasSdForVar(v));
    if (varOptionsEl) varOptionsEl.innerHTML = vars.map(v => '<option value="' + esc(varFriendly(v)) + '"></option>').join('');
    const defaultVar = defaultSeriesVariable(vars);
    if (defaultVar) sel.value = varFriendly(defaultVar);
    const timeIdx = columns.indexOf('time_h') !== -1 ? columns.indexOf('time_h') : 0;
    runExportState = { columns, rows, timeIdx, replicates: runReplicates, vars };
    const errWrap = $('#runErrWrap');
    const errModeEl = $('#runErrMode');
    const valueModeEl = $('#runValueMode');
    const runSteadyToggle = $('#runSteadyToggle');
    const runSteadyToggleWrap = $('#runSteadyToggleWrap');
    const runSteadyTab = $('#runSteadyTab');
    const runSteadyTabArrow = $('#runSteadyTabArrow');
    const runSteadyPanel = $('#runSteadyPanel');
    const runSteadyCanvas = $('#runSteadyChart');
    const runSteadyNote = $('#runSteadyNote');
    function updateRunSteady(raw, v, sdKind, foldMode, steadyValues) {
      const hasData = !!(raw && Number.isFinite(Number(raw.value)));
      const cellVals = Array.isArray(steadyValues) ? steadyValues.map(Number).filter(Number.isFinite) : [];
      if (runSteadyToggleWrap) runSteadyToggleWrap.classList.toggle('hidden-section', !hasData);
      if (runSteadyTab) runSteadyTab.classList.toggle('hidden-section', !hasData);
      const show = hasData && (!runSteadyToggle || runSteadyToggle.checked);
      if (runSteadyPanel) runSteadyPanel.classList.toggle('hidden-section', !show);
      if (runSteadyTab) {
        runSteadyTab.setAttribute('aria-expanded', show ? 'true' : 'false');
        if (runSteadyTabArrow) runSteadyTabArrow.textContent = show ? '◀' : '▶';
      }
      if (!hasData) {
        if (runSteadyNote) runSteadyNote.textContent = '';
        if (runSteadyCanvas) runSteadyCanvas._steadyKey = '';
        return;
      }
      const baseLabel = seriesDisplayBase(v);
      const hasSd = raw.sd !== null && raw.sd !== undefined && Number.isFinite(Number(raw.sd));
      if (runSteadyNote) {
        runSteadyNote.textContent = (cellVals.length ? 'n = ' + cellVals.length + ' individual cells · ' : 'summary only · ') +
          't = 0 absolute · box Q1–Q3 + median · error bar = mean ± SD' + (foldMode ? ' — not fold change' : '');
      }
      if (!show) { if (runSteadyCanvas) runSteadyCanvas._steadyKey = ''; return; }
      const key = [v, raw.value, hasSd ? raw.sd : '', sdKind, cellVals.join(','), runSteadyCanvas ? runSteadyCanvas.clientWidth : 0].join('|');
      if (runSteadyCanvas && runSteadyCanvas._steadyKey === key) return;
      const label = meta.condition || meta.condition_name || meta.treatment || meta.title || slug;
      drawSteadyBoxPlot(runSteadyCanvas, [{ label: String(label), value: raw.value, sd: hasSd ? raw.sd : null, values: cellVals, color: PALETTE[0] }], {
        yLabel: steadyAxisLabel(baseLabel), title: 'Steady state'
      });
      if (runSteadyCanvas) runSteadyCanvas._steadyKey = key;
    }
    function drawSeries(hoverX) {
      const foldMode = !!(valueModeEl && valueModeEl.value === 'fold');
      const vInput = sel ? String(sel.value || '') : '';
      const vResolved = resolveSeriesVarName(vInput, vars, columns);
      const v = vResolved || vInput;
      const varLabel = vResolved ? seriesFriendlyLabel(v, hasSdForVar(v)) : vInput;
      const vi = vResolved ? columns.indexOf(vResolved) : -1;
      const cellSdName = sdColumnFor(v, columns);
      const repSdName = repSdColumnFor(v, columns);
      const hasChoice = runReplicates > 1 && !!cellSdName && !!repSdName;
      if (errWrap) errWrap.classList.toggle('hidden-section', !hasChoice);
      if (hasChoice && errModeEl && errModeEl.value !== 'cell') errModeEl.value = 'replicate';
      const mode = (errModeEl && errModeEl.value === 'cell') ? 'cell' : 'replicate';
      const sdName = chosenErrorColumn(v, columns, mode, runReplicates);
      const sdi = sdName ? columns.indexOf(sdName) : -1;
      const sdKind = (sdName && sdName === repSdName && runReplicates > 1) ? 'replicate' : 'cell';
      const pts = [], bands = [];
      let steadyRaw = null;
      let nonFiniteCount = 0, firstNonFiniteT = null, firstRowT = null, lastRowT = null;
      if (vi !== -1) {
        rows.forEach(r => {
          const t = num(r[timeIdx]), m = num(r[vi]);
          if (!Number.isFinite(t)) return;
          if (firstRowT === null || t < firstRowT) firstRowT = t;
          if (lastRowT === null || t > lastRowT) lastRowT = t;
          if (!Number.isFinite(m)) {
            nonFiniteCount += 1;
            if (firstNonFiniteT === null) firstNonFiniteT = t;
            return;
          }
          let sdHere = null;
          if (sdi !== -1) {
            const sd = num(r[sdi]);
            if (Number.isFinite(sd) && sd >= 0) sdHere = sd;
            bands.push(sdHere !== null ? [m - sdHere, m + sdHere] : null);
          }
          if (steadyRaw === null && Math.abs(t) < 1e-9) steadyRaw = { value: m, sd: sdHere };
          pts.push([t, m]);
        });
      }
      const mainView = applyValuePresentation(pts, (sdi !== -1 && bands.some(b => b)) ? bands : null, foldMode);
      let noteTxt = vi === -1 ? (/^(rep_sd_|sd_)/.test(vInput)
        ? '“' + vInput + '” is a standard-deviation column; choose its variable to plot the mean with a ± SD error band.'
        : 'Variable “' + (varLabel || vInput) + '” is not present in this series.') :
        (rows.length + ' time points · variable ' + varLabel +
          (sdi !== -1 ? ' · shaded band = ± SD ' + (sdKind === 'replicate' ? 'across ' + runReplicates + ' replicates' : 'across cells') : '') +
          ' · ' + (runReplicates > 1 ? runReplicates + ' replicates' : 'single replicate'));
      if (foldMode) {
        noteTxt += ' · fold change relative to t=0';
        if (vi !== -1 && !mainView.ok) noteTxt += ' · fold change unavailable (baseline at t=0 is zero)';
      }
      if (vi !== -1 && mainView.points.length) noteTxt += ' · 1 h pre-stimulus steady-state lead-in at t = -1 h';
      if (nonFiniteCount) {
        noteTxt += ' · WARNING: ' + nonFiniteCount + ' non-finite (NaN) value' + (nonFiniteCount === 1 ? '' : 's') +
          ' from ' + fmt(firstNonFiniteT, 1) + ' h onward were omitted — the simulation became numerically unstable (solver NaN); ' +
          'only the finite portion is plotted. Re-run with the updated spatial engine.';
      }
      $('#seriesNote').textContent = noteTxt;
      const showGen = (modelHasCC && runGenShowSel) ? runGenShowSel.value : 'off';
      let overlays = [];
      if (v === 'n_tumour' && showGen !== 'off' && runLineageData && runLineageData.nodes && runLineageData.nodes.length && pts.length) {
        const times = pts.map(p => p[0]);
        overlays = buildGenOverlaysFor(seriesDisplayBase(v), PALETTE[0], runLineageData, times, null, showGen, runLineageData.max_gen, 1)
          .map(o => Object.assign({}, o, { points: applyValuePresentation(o.points, null, foldMode).points }));
      }
      const hv = (hoverX === null || hoverX === undefined || !Number.isFinite(Number(hoverX))) ? null : Number(hoverX);
      const mainSeries = { label: seriesDisplayBase(v), color: PALETTE[0], points: mainView.points, visible: true };
      if (mainView.band && mainView.band.some(b => b)) mainSeries.band = mainView.band;
      const chartOpts = { xLabel: columns[timeIdx] || 'time_h',
        yLabel: seriesDisplayBase(v) + (foldMode ? ' (fold change from t=0)' : ''),
        logY: $('#logToggle').checked, hoverX: hv, vlines: runTreatmentVlines(), hideNegXLabels: true };
      if (nonFiniteCount && Number.isFinite(firstRowT) && Number.isFinite(lastRowT)) {
        chartOpts.xMin = firstRowT;
        chartOpts.xMax = lastRowT;
      }
      updateRunSteady(steadyRaw, v, sdKind, foldMode, steadyCellsForVar(v, seriesData && seriesData.steady_cells));
      drawChart($('#seriesChart'), overlays.concat([mainSeries]), chartOpts);
    }
    runSeriesDraw = drawSeries;
    function syncVarInput(canonical) {
      const r = resolveSeriesVarName(sel.value, vars, columns);
      if (r && canonical) sel.value = varFriendly(r);
      drawSeries(runHoverT);
    }
    sel.addEventListener('change', () => syncVarInput(true));
    sel.addEventListener('blur', () => syncVarInput(true));
    sel.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); syncVarInput(true); sel.blur(); }
    });
    sel.addEventListener('input', () => {
      const txt = String(sel.value || '').trim();
      const r = resolveSeriesVarName(txt, vars, columns);
      if (r && (txt === r || txt === varFriendly(r) || txt === seriesDisplayBase(r))) drawSeries(runHoverT);
    });
    $('#logToggle').addEventListener('change', () => drawSeries(runHoverT));
    if (valueModeEl) valueModeEl.addEventListener('change', () => drawSeries(runHoverT));
    if (errModeEl) errModeEl.addEventListener('change', () => drawSeries(runHoverT));
    if (runSteadyToggle) runSteadyToggle.addEventListener('change', () => {
      if (runSteadyCanvas) runSteadyCanvas._steadyKey = '';
      drawSeries(runHoverT);
    });
    if (runSteadyTab) runSteadyTab.addEventListener('click', () => {
      if (!runSteadyToggle) return;
      runSteadyToggle.checked = !runSteadyToggle.checked;
      runSteadyToggle.dispatchEvent(new Event('change'));
    });
    if (runGenShowSel) runGenShowSel.addEventListener('change', () => drawSeries(runHoverT));
    if (runTreatLineEl) runTreatLineEl.addEventListener('change', () => {
      drawSeries(runHoverT);
      if (runInputCurvesDraw) runInputCurvesDraw();
    });
    drawSeries(null);
  } catch (err) {
    $('#seriesNote').innerHTML = '<span class="error-text">Could not load series: ' + esc(err.message) + '</span>';
  }

  /* input curves used by this run */
  (function initRunInputCurves() {
    const card = $('#inputCurvesCard');
    if (!card) return;
    const phaseSel = $('#runInputPhase');
    if (phaseSel) phaseSel.addEventListener('change', () => { if (runInputCurvesDraw) runInputCurvesDraw(); });
    const durationH = Number(meta.duration_h);
    const t1 = Number.isFinite(durationH) && durationH > 0 ? durationH : null;
    function curveValueAt(pts, x) {
      if (!Array.isArray(pts) || !pts.length) return 0;
      if (x <= pts[0][0]) return pts[0][1];
      if (x >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if (x >= a[0] && x <= b[0]) {
          if (b[0] === a[0]) return b[1];
          const w = (x - a[0]) / (b[0] - a[0]);
          return a[1] + w * (b[1] - a[1]);
        }
      }
      return pts[pts.length - 1][1];
    }
    function clipCurveHours(rawPts, maxH) {
      const pts = (Array.isArray(rawPts) ? rawPts : []).map(p => [Number(p[0]) / 60, Number(p[1])])
        .filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]))
        .sort((a, b) => a[0] - b[0]);
      if (!pts.length) return [];
      const end = maxH !== null ? maxH : Math.max(pts[pts.length - 1][0], 0);
      const out = [];
      if (pts[0][0] > 0) out.push([0, pts[0][1]]);
      pts.forEach(p => { if (p[0] >= 0 && p[0] <= end) out.push(p); });
      if (end > 0 && (!out.length || out[out.length - 1][0] < end)) out.push([end, curveValueAt(pts, end)]);
      return out;
    }
    fetchJSON('/api/runs/' + enc(slug) + '/input_curves').then(data => {
      const curves = (data && data.curves && typeof data.curves === 'object') ? data.curves : {};
      const signalNames = Object.keys(curves).filter(s => curves[s] && typeof curves[s] === 'object');
      if (!signalNames.length) return;
      card.classList.remove('hidden-section');
      const noteEl = $('#runInputNote');
      function drawInputCurves() {
        const phase = phaseSel ? phaseSel.value : 'TC';
        const series = [];
        const usedSignals = [];
        signalNames.forEach((sig, idx) => {
          const phases = curves[sig] || {};
          const color = PALETTE[idx % PALETTE.length];
          const addPhase = (ph, dashed, labelSuffix) => {
            const raw = phases[ph];
            if (!Array.isArray(raw) || !raw.length) return;
            const pts = clipCurveHours(raw, t1);
            if (!pts.length) return;
            const o = { label: sig + ' ' + labelSuffix, color, points: pts, visible: true };
            if (dashed) { o.dash = [6, 4]; o.width = 1.8; }
            series.push(o);
            usedSignals.push({ label: o.label, color, dashed });
          };
          if (phase === 'TC' || phase === 'both') addPhase('TC', false, 'Time course');
          if (phase === 'SS' || phase === 'both') addPhase('SS', true, 'Steady state' + (phase === 'both' ? ' (dashed)' : ''));
        });
        const legendEl = $('#runInputLegend');
        if (legendEl) {
          legendEl.innerHTML = usedSignals.map(s =>
            '<span class="legend-chip" style="cursor:default"><span class="swatch" style="background:' +
            (s.dashed ? 'repeating-linear-gradient(90deg,' + esc(s.color) + ' 0 5px, transparent 5px 9px)' : esc(s.color)) +
            '"></span>' + esc(s.label) + '</span>').join('');
        }
        if (noteEl) {
          noteEl.textContent = 'Source: ' + (data.source || 'run configuration') +
            ' · values converted from minutes to hours' + (t1 !== null ? ' · clipped to run duration (' + fmt(t1) + ' h)' : '');
        }
        const statusEl2 = $('#runInputStatus');
        if (statusEl2) statusEl2.textContent = series.length ? 'Input curves in hours — matching the result plot time axis.' : 'No input curve points for this phase.';
        drawChart($('#runInputChart'), series, {
          xLabel: 'time (h)', yLabel: 'input value', logY: false, hoverX: null,
          vlines: runTreatmentVlines()
        });
      }
      runInputCurvesDraw = drawInputCurves;
      drawInputCurves();
    }).catch(() => { /* input curves are optional for older results */ });
  })();

  /* time-series exports: read the current selection (#varSelect) at click time */
  (function wireRunExports() {
    const exportStatusEl = $('#runExportStatus');
    function runExportFail(msg) { setStatus(exportStatusEl || statusEl, msg, 'error'); }
    function currentRunExport() {
      const selEl = $('#varSelect');
      const rawText = selEl ? selEl.value : '';
      const state = runExportState;
      if (!state) return { error: 'No series data to export' };
      const vResolved = resolveSeriesVarName(rawText, state.vars || [], state.columns);
      const v = vResolved || rawText;
      const baseLabel = seriesDisplayBase(v);
      const vi = vResolved ? state.columns.indexOf(vResolved) : -1;
      if (vi === -1) return { error: 'Variable “' + rawText + '” is not present in this series (SD-only columns are shown as error bands on their mean variable).' };
      const errModeEl = $('#runErrMode');
      const sdName = chosenErrorColumn(v, state.columns, errModeEl ? errModeEl.value : 'replicate', state.replicates || 1);
      const sdi = sdName ? state.columns.indexOf(sdName) : -1;
      const pts = [], bands = [];
      state.rows.forEach(r => {
        const t = num(r[state.timeIdx]), m = num(r[vi]);
        if (!Number.isFinite(t) || !Number.isFinite(m)) return;
        pts.push([t, m]);
        if (sdi !== -1) {
          const sd = num(r[sdi]);
          bands.push(Number.isFinite(sd) && sd >= 0 ? [m - sd, m + sd] : null);
        }
      });
      const chartCanvas = $('#seriesChart');
      const pw = (chartCanvas && chartCanvas.clientWidth) || (chartCanvas && chartCanvas.width) || 980;
      const ph = (chartCanvas && chartCanvas.clientHeight) || (chartCanvas && chartCanvas.height) || 360;
      const logToggleEl = $('#logToggle');
      const valueModeEl = $('#runValueMode');
      const foldMode = !!(valueModeEl && valueModeEl.value === 'fold');
      const viewLabel = baseLabel + (foldMode ? ' (fold change from t=0)' : '');
      const exportOpts = {
        title: (meta.title || slug) + ' — ' + viewLabel,
        xLabel: state.columns[state.timeIdx] || 'time_h',
        yLabel: viewLabel,
        logY: logToggleEl ? !!logToggleEl.checked : false,
        width: Math.round(pw), height: Math.round(ph),
        pixelWidth: Math.round(pw), pixelHeight: Math.round(ph),
        legend: false, vlines: runTreatmentVlines(), hideNegXLabels: true
      };
      const filenameBase = sanitizeExportBase(slug) + '-' + sanitizeExportBase(baseLabel) + (foldMode ? '-fold' : '');
      const showGen = (modelHasCC && runGenShowSel) ? runGenShowSel.value : 'off';
      let overlays = [];
      if (v === 'n_tumour' && showGen !== 'off' && runLineageData && runLineageData.nodes && runLineageData.nodes.length && pts.length) {
        overlays = buildGenOverlaysFor(baseLabel, PALETTE[0], runLineageData, pts.map(p => p[0]), null, showGen, runLineageData.max_gen, 1)
          .map(o => Object.assign({}, o, { points: applyValuePresentation(o.points, null, foldMode).points }));
      }
      const mainView = applyValuePresentation(pts, (sdi !== -1 && bands.some(b => b)) ? bands : null, foldMode);
      const mainSeries = { label: baseLabel, color: PALETTE[0], points: mainView.points, visible: true };
      if (mainView.band && mainView.band.some(b => b)) mainSeries.band = mainView.band;
      const seriesArr = overlays.map(o => ({ label: o.label, color: o.color, points: o.points, visible: true }))
        .concat([mainSeries]);
      return { v, baseLabel, viewLabel, foldMode, mainView, vi, pts, state, exportOpts, filenameBase, seriesArr, sdName };
    }
    const csvBtn = $('#runExportCsv');
    if (csvBtn) csvBtn.addEventListener('click', () => {
      const ctx = currentRunExport();
      if (ctx.error) { runExportFail(ctx.error); return; }
      const sdIdx = ctx.sdName ? ctx.state.columns.indexOf(ctx.sdName) : -1;
      const csvLabel = ctx.baseLabel + (ctx.foldMode ? ' (fold change from t=0)' : '');
      const lines = ['time_h,' + csvEscape(csvLabel) + (sdIdx !== -1 ? ',' + csvEscape(ctx.baseLabel + ' (SD)') : '')];
      const foldBase = ctx.foldMode && ctx.mainView ? Number(ctx.mainView.baseline) : NaN;
      const foldOk = ctx.foldMode && Number.isFinite(foldBase) && Math.abs(foldBase) >= 1e-300;
      ctx.state.rows.forEach(r => {
        const t = r[ctx.state.timeIdx];
        let val = r[ctx.vi];
        let sdv = sdIdx !== -1 ? r[sdIdx] : undefined;
        if (ctx.foldMode) {
          if (foldOk && val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val))) val = Number(val) / foldBase;
          else val = '';
          if (sdIdx !== -1) {
            if (foldOk && sdv !== null && sdv !== undefined && sdv !== '' && Number.isFinite(Number(sdv))) sdv = Number(sdv) / Math.abs(foldBase);
            else sdv = '';
          }
        }
        let line = csvEscape(t === null || t === undefined ? '' : t) + ',' + csvEscape(val === null || val === undefined ? '' : val);
        if (sdIdx !== -1) line += ',' + csvEscape(sdv === null || sdv === undefined ? '' : sdv);
        lines.push(line);
      });
      const filename = ctx.filenameBase + '.csv';
      downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), filename);
      setStatus(exportStatusEl || statusEl, 'Exported CSV: ' + filename, 'success');
    });
    const pngBtn = $('#runExportPng');
    if (pngBtn) pngBtn.addEventListener('click', async () => {
      const ctx = currentRunExport();
      if (ctx.error) { runExportFail(ctx.error); return; }
      try {
        await exportChartPNG(ctx.seriesArr, ctx.exportOpts, ctx.filenameBase);
        setStatus(exportStatusEl || statusEl, 'Exported PNG: ' + ctx.filenameBase + '.png', 'success');
      } catch (err) { runExportFail('PNG export failed: ' + err.message); }
    });
    const tiffBtn = $('#runExportTiff');
    if (tiffBtn) tiffBtn.addEventListener('click', async () => {
      const ctx = currentRunExport();
      if (ctx.error) { runExportFail(ctx.error); return; }
      try {
        await exportChartTIFF(ctx.seriesArr, ctx.exportOpts, ctx.filenameBase);
        setStatus(exportStatusEl || statusEl, 'Exported TIFF: ' + ctx.filenameBase + '.tiff', 'success');
      } catch (err) { runExportFail('TIFF export failed: ' + err.message); }
    });
    const svgBtn = $('#runExportSvg');
    if (svgBtn) svgBtn.addEventListener('click', () => {
      const ctx = currentRunExport();
      if (ctx.error) { runExportFail(ctx.error); return; }
      try {
        downloadBlob(chartToSVG(ctx.seriesArr, ctx.exportOpts), ctx.filenameBase + '.svg');
        setStatus(exportStatusEl || statusEl, 'Exported SVG: ' + ctx.filenameBase + '.svg', 'success');
      } catch (err) { runExportFail('SVG export failed: ' + err.message); }
    });
  })();

  /* lineage tree (only for models that include both cell cycle and apoptosis) */
  let runLineageUI = null;
  if (modelHasLineageTray) {
    try {
      runLineageUI = wireLineageUI({
        canvasSel: '#lineageChart', founderSel: '#lineageFounder', infoSel: '#lineageInfo',
        heightSel: '#lineageHeight', handleSel: '#lineageResizeHandle',
        colourSel: '#lineageColourBy', regionLegendSel: '#lineageRegionLegend',
        paletteSel: '#lineagePalette', resetViewSel: '#lineageResetView',
        legendSel: '#lineageLegend', minSel: '#lineageGenMin', maxSel: '#lineageGenMax',
        statusSel: '#lineageStatus', csvSel: '#lineageExportCsv', pngSel: '#lineageExportPng',
        tiffSel: '#lineageExportTiff', svgSel: '#lineageExportSvg',
        getTitle: () => meta.title || slug,
        getHoverT: () => runHoverT,
        getRegions: () => regions.filter(r => r && r.spec),
        fetchRegionAssignments: (regs) => fetchJSON('/api/runs/' + enc(slug) + '/lineage/regions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            regions: regs.map(r => ({ id: String(r.id), label: r.label || ('R' + r.id), spec: r.spec }))
          })
        }),
        onData: (d) => {
          runLineageData = d;
          updateRunGenShowOptions(d);
          if (runSeriesDraw) runSeriesDraw(runHoverT);
        }
      });
      const loadedLineage = await runLineageUI.load(slug);
      if (!loadedLineage || !Array.isArray(loadedLineage.nodes) || !loadedLineage.nodes.length) {
        let why = '';
        const st = $('#lineageStatus');
        if (st) why = String(st.textContent || '').trim();
        why = why.replace(/^No lineage data for this run\s*/i, '').replace(/^\(|\)$/g, '');
        if (!why || /^HTTP\b/i.test(why) || /no lineage data/i.test(why)) why = 'No lineage data is available for this run.';
        setResultTrayUnavailable('#lineageCard', '#lineageBody', '#lineageReason', why);
        if (st) setStatus(st, '', '');
      } else {
        setResultTrayAvailable('#lineageCard', '#lineageBody', '#lineageReason');
      }
    } catch (err) {
      const msg = 'Could not load lineage tree: ' + (err && err.message ? err.message : err);
      setStatus($('#lineageStatus'), msg, 'info');
      setResultTrayUnavailable('#lineageCard', '#lineageBody', '#lineageReason', msg);
    }
  } else {
    setResultTrayUnavailable('#lineageCard', '#lineageBody', '#lineageReason', lineageTrayReason);
  }
  /* linked time hover between the cell-number chart and the lineage tree */
  function applyRunHover(t) {
    runHoverT = (t === null || t === undefined || !Number.isFinite(Number(t))) ? null : Number(t);
    if (runSeriesDraw) runSeriesDraw(runHoverT);
    const lcan = document.querySelector('#lineageChart');
    if (lcan && lcan._lineageLayout) drawLineageOnPage(lcan, lcan._lineageLayout, runHoverT);
  }
  (function wireRunHoverSync() {
    const sc = document.querySelector('#seriesChart');
    if (sc) {
      sc.addEventListener('mousemove', e => {
        const geom = sc._geom; if (!geom) return;
        const rect = sc.getBoundingClientRect(); if (!rect.width) return;
        const px = (e.clientX - rect.left) * (geom.cssW / rect.width);
        if (px < geom.padL || px > geom.padL + geom.plotW) { if (runHoverT !== null) applyRunHover(null); return; }
        const dataX = geom.xMin + ((px - geom.padL) / geom.plotW) * (geom.xMax - geom.xMin);
        if (runHoverT === null || Math.abs(dataX - runHoverT) > 1e-5) applyRunHover(dataX);
      });
      sc.addEventListener('mouseleave', () => { if (runHoverT !== null) applyRunHover(null); });
    }
    const lc = document.querySelector('#lineageChart');
    if (lc) {
      lc.addEventListener('mousemove', e => {
        const lg = lc._lineageGeom; if (!lg) return;
        if (lc._lineageDragging) { if (runHoverT !== null) applyRunHover(null); return; }
        const rect = lc.getBoundingClientRect(); if (!rect.width) return;
        const px = (e.clientX - rect.left) * (lg.cssW / rect.width);
        if (px < lg.padL || px > lg.padL + lg.plotW) { if (runHoverT !== null) applyRunHover(null); return; }
        const vw = lg.view || { t0: 0, t1: lg.tmax };
        const tc = clamp(vw.t0 + ((px - lg.padL) / lg.plotW) * (vw.t1 - vw.t0), vw.t0, vw.t1);
        if (runHoverT === null || Math.abs(tc - runHoverT) > 1e-5) applyRunHover(tc);
      });
      lc.addEventListener('mouseleave', () => { if (runHoverT !== null) applyRunHover(null); });
    }
  })();

  /* snapshots player */
  function startCellCycleSection(ccOpts) {
    if (!modelHasCC) {
      setResultTrayUnavailable('#cellCycleCard', '#cellCycleTrayBody', '#ccReason',
        'Not available — this model has no cell cycle module.');
      const jcc = $('#runJumpCC'); if (jcc) jcc.classList.add('hidden-section');
      return null;
    }
    if (!window.initCellCycleSection) {
      setResultTrayUnavailable('#cellCycleCard', '#cellCycleTrayBody', '#ccReason',
        'Cell-cycle analysis is not available in this build.');
      return null;
    }
    setResultTrayAvailable('#cellCycleCard', '#cellCycleTrayBody', '#ccReason');
    try { return window.initCellCycleSection(slug, meta, ccOpts || { getRegions: () => [], getRegionSpec: () => null }); }
    catch (e) {
      setResultTrayUnavailable('#cellCycleCard', '#cellCycleTrayBody', '#ccReason',
        'Could not initialise cell-cycle analysis: ' + (e && e.message ? e.message : e));
      return null;
    }
  }
  if (meta.has_snapshots === false) {
    const sc = $('#snapCard'); if (sc) sc.classList.add('hidden-section');
    startCellCycleSection({ getRegions: () => [], getRegionSpec: () => null });
    return;
  }
  let framesMeta = null;
  try {
    framesMeta = await fetchJSON('/api/runs/' + enc(slug) + '/frames');
  } catch (err) {
    if (meta.has_snapshots) setStatus($('#snapStatus'), 'Could not load snapshot index: ' + err.message, 'error');
    else {
      const sc = $('#snapCard'); if (sc) sc.classList.add('hidden-section');
      startCellCycleSection({ getRegions: () => [], getRegionSpec: () => null });
    }
    return;
  }
  const steps = Array.isArray(framesMeta.steps) ? framesMeta.steps : [];
  const fields = Array.isArray(framesMeta.fields) ? framesMeta.fields : [];
  const types = Array.isArray(framesMeta.types) ? framesMeta.types : [];
  const snapStrideN = Math.max(1, Number(meta.snapshot_stride || framesMeta.snapshot_stride || 1) || 1);
  const snapStrideNoteEl = $('#snapStrideNote');
  if (snapStrideNoteEl && snapStrideN > 1 && steps.length) {
    const snapCapLabel = (meta.snapshot_cap_mb !== undefined && meta.snapshot_cap_mb !== null && Number(meta.snapshot_cap_mb) > 0)
      ? (Number(meta.snapshot_cap_mb) + ' MB') : '120 MiB';
    snapStrideNoteEl.textContent = 'Snapshot storage: this result keeps ' + steps.length +
      ' stored frame' + (steps.length === 1 ? '' : 's') + ' sampled every ' + snapStrideN +
      ' simulated hour' + (snapStrideN === 1 ? '' : 's') + ' from the hourly spatial run, because the full snapshot table exceeded the ' + snapCapLabel + ' result-snapshot cap. ' +
      'The Time series plot uses every hourly summary point; snapshot-based tools (player, regions, cell-cycle snapshots) use these stored frames.';
    snapStrideNoteEl.classList.remove('hidden-section');
  }
  if (!steps.length) {
    const sc = $('#snapCard'); if (sc) sc.classList.add('hidden-section');
    startCellCycleSection({ getRegions: () => [], getRegionSpec: () => null });
    return;
  }
  $('#snapNone').classList.add('hidden-section');
  $('#snapBody').classList.remove('hidden-section');
  $('#regionCard').classList.remove('hidden-section');

  /* Snapshot player section start: capture the generation token for prefetch/stats chains. */
  const playerGenToken = ++playerRenderGeneration;
  const runIs3D = framesMeta.dim3 === true || Number(framesMeta.dim) === 3 ||
    Number(meta.dim) === 3 || Number(meta.dimension) === 3;
  const playerRot = { az: -35, el: 25 };
  let playerIs3D = runIs3D;
  if (runIs3D) {
    $('#focalWrap').classList.remove('hidden-section');
    $('#rotateHint3d').classList.remove('hidden-section');
    $('#snapCanvas').classList.add('drag-3d');
  }
  if (String(meta.kind || '').toLowerCase() === 'bulk') {
    const cc = $('#cytokineControls');
    if (cc) cc.classList.add('hidden-section');
  }

  const typeColorMap = {};
  types.forEach((t, i) => { typeColorMap[t] = colorForType(t, i); });
  const colorHost = $('#typeColors');
  colorHost.innerHTML = types.map(t =>
    '<label class="type-color-item"><input type="color" class="type-color-input" data-type="' + esc(t) + '" value="' + esc(typeColorMap[t]) + '"> ' + esc(t) + '</label>').join('');
  $$('.type-color-input', colorHost).forEach(inp => inp.addEventListener('input', () => {
    typeColorMap[inp.getAttribute('data-type')] = inp.value;
    if (currentFrame) drawSnapshot(currentFrame);
  }));
  $('#concSelect').innerHTML = fields.map(f => '<option value="' + esc(f) + '">' + esc(f) + '</option>').join('');

  let currentK = 0, currentFrame = null, playing = false, playTimer = null;
  let playStartToken = 0;
  let prefetchRunning = false, prefetchPromise = null, prefetchTargetK = -1, prefetchCursorK = -1;
  let awaitingInitialBuffer = false;
  let exportingMovie = false;
  const frameCache = new Map();
  const concStatsCache = new Map();
  let concStatsGen = 0, concStatsInFlightKey = null, concStatsPromise = null, concStatsProgress = '';

  function sleepMs(ms) { return new Promise(resolve => { trackTimer(setTimeout(resolve, ms)); }); }
  function cellIdOf(c) {
    if (!Array.isArray(c) || !(c.length > 5 + fields.length)) return null;
    const last = c[c.length - 1];
    return Number.isFinite(last) ? last : null;
  }
  function isTumourCell(c) {
    const tn = String(types[num(c[4], -1)] || '');
    return /tumour|tumor/i.test(tn);
  }
  /* ---------- region selection (on a snapshot frame) + comparison pane ---------- */
  let regions = [];   // {id, label, color, frameK, shape:{type:'rect'|'poly'|'circle',...}, spec: data-space filter}
  let ccUI = null;
  let regionSeq = 0;
  let regionMode = false;
  let regionDrag = null;       // rectangle drag {x0,y0,x1,y1} in backing canvas pixels
  let regionPoly = [];         // polygon vertices being drawn (backing canvas pixels)
  let regionPolyHover = null;  // current pointer position for polygon preview
  let regionPending = null;    // point+radius click origin {x,y,sx,sy}
  function regionMeasurementLabel(measure) { return measure === '__generation' ? 'generation' : String(measure); }
  function regionTumourValue(c, measure) {
    if (measure === '__generation') return isTumourCell(c) ? num(c[3]) : null;
    const idx = fields.indexOf(measure);
    if (idx === -1) return null;
    const v = c[5 + idx];
    return (v === null || v === undefined) ? null : Number(v);
  }
  function snapshotScreenPositions(cells) {
    const canvas = $('#snapCanvas');
    if (!canvas) return [];
    const W = canvas.width, H = canvas.height;
    const threeD = runIs3D || is3DRun(cells);
    if (threeD) {
      const domainUm = num(meta.domain_um, 600);
      const Rwell = (Number.isFinite(domainUm) && domainUm > 0) ? domainUm / 2 : 300;
      const cx = W / 2, cy = H / 2;
      const scale = (Math.min(W, H) / 2 - 26) / (Rwell * 1.08);
      return cells.map(c => {
        const x = num(c[0]), y = num(c[1]), z = num(c[2], 0);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        const pr = project3DPoint(x, y, Number.isFinite(z) ? z : 0, playerRot.az, playerRot.el, cx, cy, scale);
        return [pr[0], pr[1]];
      });
    }
    const pad = 34;
    let half = 300;
    cells.forEach(c => { half = Math.max(half, Math.abs(num(c[0], 0)), Math.abs(num(c[1], 0))); });
    half = Math.ceil(half / 100) * 100;
    const X = x => pad + ((x + half) / (2 * half)) * (W - 2 * pad);
    const Y = y => (H - pad) - ((y + half) / (2 * half)) * (H - 2 * pad);
    return cells.map(c => {
      const x = num(c[0]), y = num(c[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return [X(x), Y(y)];
    });
  }
  function snapshotPxPerUnit(cells) {
    const canvas = $('#snapCanvas');
    if (!canvas) return 1;
    const W = canvas.width, H = canvas.height;
    const threeD = runIs3D || is3DRun(cells);
    if (threeD) {
      const domainUm = num(meta.domain_um, 600);
      const Rwell = (Number.isFinite(domainUm) && domainUm > 0) ? domainUm / 2 : 300;
      return (Math.min(W, H) / 2 - 26) / (Rwell * 1.08);
    }
    const pad = 34;
    let half = 300;
    cells.forEach(c => { half = Math.max(half, Math.abs(num(c[0], 0)), Math.abs(num(c[1], 0))); });
    half = Math.ceil(half / 100) * 100;
    return (W - 2 * pad) / (2 * half);
  }
  function regionDataSpec(shape) {
    const canvas = $('#snapCanvas');
    if (!canvas || !currentFrame) return null;
    const cells = Array.isArray(currentFrame.cells) ? currentFrame.cells : [];
    const W = canvas.width, H = canvas.height;
    const threeD = runIs3D || is3DRun(cells);
    if (threeD) {
      const domainUm = num(meta.domain_um, 600);
      const Rwell = (Number.isFinite(domainUm) && domainUm > 0) ? domainUm / 2 : 300;
      const scale = (Math.min(W, H) / 2 - 26) / (Rwell * 1.08);
      return { space: 'screen', shape: JSON.parse(JSON.stringify(shape)),
               proj: { W: W, H: H, cx: W / 2, cy: H / 2, scale: scale, az: playerRot.az, el: playerRot.el } };
    }
    const pad = 34;
    let half = 300;
    cells.forEach(c => { half = Math.max(half, Math.abs(num(c[0], 0)), Math.abs(num(c[1], 0))); });
    half = Math.ceil(half / 100) * 100;
    const sx = (W - 2 * pad) / (2 * half), sy = (H - 2 * pad) / (2 * half);
    const inv = (nx, ny) => [((nx * W - pad) / sx) - half, half - (((H - pad) - (ny * H)) / sy)];
    if (shape.type === 'circle') {
      const c = inv(shape.cx, shape.cy);
      return { space: 'data', shape: { type: 'circle', cx: c[0], cy: c[1], rx: shape.rx * W / sx, ry: shape.ry * H / sy } };
    }
    if (shape.type === 'poly') {
      return { space: 'data', shape: { type: 'poly', points: (shape.points || []).map(pp => inv(pp[0], pp[1])) } };
    }
    if (shape.type === 'rect') {
      const a = inv(shape.rect[0], shape.rect[1]), b = inv(shape.rect[2], shape.rect[3]);
      return { space: 'data', shape: { type: 'rect', rect: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])] } };
    }
    return null;
  }
  function regionShapePxBounds(shape, W, H) {
    if (!shape) return null;
    if (shape.type === 'circle') {
      return { x0: shape.cx * W - shape.rx * W, y0: shape.cy * H - shape.ry * H,
               x1: shape.cx * W + shape.rx * W, y1: shape.cy * H + shape.ry * H };
    }
    if (shape.type === 'poly') {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      shape.points.forEach(p => { const px = p[0] * W, py = p[1] * H; if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; });
      if (!Number.isFinite(x0)) return null;
      return { x0: x0, y0: y0, x1: x1, y1: y1 };
    }
    return { x0: shape.rect[0] * W, y0: shape.rect[1] * H, x1: shape.rect[2] * W, y1: shape.rect[3] * H };
  }
  function drawRegionOverlays(ctx, W, H) {
    function drawShape(shape, col) {
      ctx.save();
      ctx.fillStyle = col; ctx.globalAlpha = 0.13;
      ctx.beginPath();
      if (shape.type === 'circle') {
        ctx.ellipse(shape.cx * W, shape.cy * H, Math.max(1, shape.rx * W), Math.max(1, shape.ry * H), 0, 0, 6.2832);
      } else if (shape.type === 'poly') {
        shape.points.forEach((p, i) => { const px = p[0] * W, py = p[1] * H; if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
        ctx.closePath();
      } else {
        ctx.rect(shape.rect[0] * W, shape.rect[1] * H, (shape.rect[2] - shape.rect[0]) * W, (shape.rect[3] - shape.rect[1]) * H);
      }
      ctx.fill(); ctx.globalAlpha = 1;
      ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
      ctx.restore();
    }
    /* Regions are geometric plot areas, so they remain visible on every frame. */
    regions.forEach(r => {
      const shape = r.shape || (r.rect ? { type: 'rect', rect: r.rect } : null);
      if (!shape) return;
      const b = regionShapePxBounds(shape, W, H);
      if (!b) return;
      drawShape(shape, r.color);
      const lbl = r.label;
      ctx.save();
      ctx.font = '600 ' + Math.max(11, Math.round(13 * Math.min(W, H) / 600)) + 'px sans-serif';
      const tw = ctx.measureText(lbl).width + 8;
      const lx = clamp(b.x0 + 2, 0, Math.max(0, W - tw - 2)), ly = clamp(b.y0 + 2, 0, Math.max(0, H - 20));
      ctx.fillStyle = r.color; ctx.globalAlpha = 0.9; ctx.fillRect(lx, ly, tw, 18); ctx.globalAlpha = 1;
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(lbl, lx + 4, ly + 11);
      ctx.restore();
    });
    if (regionDrag) {
      const x = Math.min(regionDrag.x0, regionDrag.x1), y = Math.min(regionDrag.y0, regionDrag.y1);
      const w = Math.abs(regionDrag.x1 - regionDrag.x0), h = Math.abs(regionDrag.y1 - regionDrag.y0);
      ctx.save();
      ctx.fillStyle = 'rgba(37,99,235,0.10)'; ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#1d4ed8'; ctx.lineWidth = 2; ctx.setLineDash([5, 4]); ctx.strokeRect(x, y, w, h); ctx.setLineDash([]);
      ctx.restore();
    }
    if (regionPoly && regionPoly.length) {
      ctx.save();
      ctx.strokeStyle = '#1d4ed8'; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
      ctx.beginPath();
      regionPoly.forEach((p, i) => { if (i === 0) ctx.moveTo(p[0], p[1]); else ctx.lineTo(p[0], p[1]); });
      if (regionPolyHover) ctx.lineTo(regionPolyHover[0], regionPolyHover[1]);
      ctx.stroke(); ctx.setLineDash([]);
      if (regionPolyHover && regionPoly.length >= 2) {
        ctx.fillStyle = 'rgba(37,99,235,0.10)';
        ctx.beginPath();
        ctx.moveTo(regionPoly[0][0], regionPoly[0][1]);
        for (let i = 1; i < regionPoly.length; i++) ctx.lineTo(regionPoly[i][0], regionPoly[i][1]);
        ctx.lineTo(regionPolyHover[0], regionPolyHover[1]);
        ctx.closePath(); ctx.fill();
      }
      regionPoly.forEach(p => { ctx.beginPath(); ctx.arc(p[0], p[1], 4, 0, 6.2832); ctx.fillStyle = '#1d4ed8'; ctx.fill(); });
      ctx.restore();
    }
  }
  function currentRegionTool() {
    const sel = $('#regionTool');
    return sel ? sel.value : 'rect';
  }
  function updateRegionModeUI() {
    const b = $('#regionDrawBtn');
    if (b) { b.textContent = regionMode ? 'Done selecting' : 'Select region'; b.classList.toggle('active', regionMode); }
    const canv = $('#snapCanvas');
    if (canv) canv.classList.toggle('region-select', regionMode);
    const tool = currentRegionTool();
    const finishBtn = $('#regionPolyFinish');
    if (finishBtn) finishBtn.classList.toggle('hidden-section', !(regionMode && tool === 'poly'));
    const radiusField = document.querySelector('.region-radius-field');
    if (radiusField) radiusField.classList.toggle('region-tool-muted', tool !== 'point');
    const hint = $('#regionDrawHint');
    if (hint) {
      if (!regionMode) hint.textContent = 'Press “Select region”, choose a tool, then draw on the frame.';
      else if (tool === 'poly') hint.textContent = 'Polygon: click to add vertices; click the first vertex, double-click, or press Finish polygon to close. Esc cancels.';
      else if (tool === 'point') hint.textContent = 'Point + radius: click the frame to capture all cells within the chosen radius (µm).';
      else hint.textContent = 'Rectangle: drag a box on the frame to capture cells (repeat for more regions).';
    }
  }
  function fmtRegionP(p) {
    if (!Number.isFinite(p)) return '—';
    if (p <= 0) return '< 1e-300';
    if (p < 0.001) return p.toExponential(2);
    return p.toFixed(4);
  }
  function regionPointInShape(shape, nx, ny) {
    if (!shape) return false;
    if (shape.type === 'circle') {
      const rx = Math.max(shape.rx, 1e-9), ry = Math.max(shape.ry, 1e-9);
      const dx = (nx - shape.cx) / rx, dy = (ny - shape.cy) / ry;
      return dx * dx + dy * dy <= 1;
    }
    if (shape.type === 'poly') {
      const pts = shape.points || [];
      if (pts.length < 3) return false;
      let inside = false;
      for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
        const xi = pts[a][0], yi = pts[a][1], xj = pts[b][0], yj = pts[b][1];
        if (((yi > ny) !== (yj > ny)) && (nx < (xj - xi) * (ny - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
      }
      return inside;
    }
    const rc = shape.rect || [0, 0, 1, 1];
    return nx >= rc[0] && nx <= rc[2] && ny >= rc[1] && ny <= rc[3];
  }
  /* Membership for the CURRENT frame: cells inside two or more regions (overlap) are excluded from all regions. */
  function computeRegionMembership(frame) {
    const canvas = $('#snapCanvas');
    const cells = (frame && Array.isArray(frame.cells)) ? frame.cells : [];
    const lists = regions.map(() => []);
    let excluded = 0;
    if (!canvas || !cells.length || !regions.length) return { lists: lists, excluded: 0 };
    const W = canvas.width, H = canvas.height;
    const pos = snapshotScreenPositions(cells);
    for (let i = 0; i < cells.length; i++) {
      const p = pos[i];
      if (!p) continue;
      const nx = p[0] / W, ny = p[1] / H;
      let hit = -1, multi = false;
      for (let ri = 0; ri < regions.length; ri++) {
        if (!regionPointInShape(regions[ri].shape, nx, ny)) continue;
        if (hit === -1) hit = ri; else { multi = true; break; }
      }
      if (multi) { excluded++; continue; }
      if (hit !== -1) lists[hit].push(cells[i]);
    }
    return { lists: lists, excluded: excluded };
  }
  function renderRegionList(counts) {
    const el = $('#regionList');
    if (!el) return;
    if (!regions.length) {
      el.innerHTML = '<span class="muted">No regions defined yet — press “Select region”, then draw on a frame above.</span>';
      return;
    }
    el.innerHTML = regions.map((r, i) =>
      '<span class="region-chip" style="border-color:' + esc(r.color) + '"><span class="region-swatch" style="background:' + esc(r.color) + '"></span>' +
      esc(r.label) + ' · t = ' + esc(fmt(steps[currentK], 1)) + ' h · ' + (counts && counts[i] !== undefined ? counts[i] : 0) + ' cells ' +
      '<button type="button" class="small region-del" data-idx="' + i + '" title="Remove region" aria-label="Remove ' + esc(r.label) + '">×</button></span>').join('');
    $$('.region-del', el).forEach(btn => btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-idx'));
      regions.splice(idx, 1);
      renderRegionComparison();
      if (ccUI && ccUI.refreshRegions) { try { ccUI.refreshRegions(); } catch (e) { /* ignore */ } }
      if (runLineageUI && runLineageUI.refreshRegions) { try { runLineageUI.refreshRegions(); } catch (e) { /* ignore */ } }
      if (currentFrame) drawSnapshot(currentFrame);
    }));
  }
  function currentRegionGroups() {
    const measureSel = $('#regionMeasure');
    const measure = measureSel ? measureSel.value : '__generation';
    const mem = computeRegionMembership(currentFrame);
    const groups = regions.map((r, i) => {
      const cells = mem.lists[i] || [];
      const vals = [];
      cells.forEach(c => { const v = regionTumourValue(c, measure); if (Number.isFinite(v)) vals.push(v); });
      return { label: r.label + '\n(t = ' + fmt(steps[currentK], 1) + ' h)', color: r.color, values: vals, cells: cells, region: r };
    });
    return { measure: measure, measureLabel: regionMeasurementLabel(measure), groups: groups, excluded: mem.excluded };
  }
  function regionStatsLines(ctxGroups) {
    const summ = regionSummaries(ctxGroups);
    const lines = [];
    summ.groups.forEach((g, i) => {
      const reg = regions[i];
      lines.push(reg.label + ' (' + fmt(steps[currentK], 1) + ' h): n=' + g.n + ', mean=' + fmt(g.mean, 3) + ', SD=' + fmt(g.sd, 3) + ', median=' + fmt(g.median, 3) + ', IQR=' + fmt(g.q1, 3) + '–' + fmt(g.q3, 3));
    });
    summ.pairwise.forEach(pw => lines.push(regions[pw.a].label + ' vs ' + regions[pw.b].label + ': Mann–Whitney U=' + fmt(pw.U, 1) + ', p=' + fmtRegionP(pw.p) + ', rank-biserial r=' + fmt(pw.r, 2)));
    if (summ.omnibus) lines.push('Kruskal–Wallis H(' + summ.omnibus.df + ')=' + fmt(summ.omnibus.H, 3) + ', p=' + fmtRegionP(summ.omnibus.p));
    return { lines: lines, summ: summ };
  }
  function drawRegionEmpty(canvas) {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(canvas.clientWidth || canvas.width || 1000), ch = Math.round(canvas.clientHeight || 460);
    if (canvas.width !== cw * dpr) canvas.width = cw * dpr;
    if (canvas.height !== ch * dpr) canvas.height = ch * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch);
    ctx.fillStyle = '#8593a3'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(regions.length ? 'No tumour-cell values in the defined regions for this measurement.' : 'Define one or more regions on a frame to compare cells.', cw / 2, ch / 2);
  }
  function renderRegionComparison() {
    const canvas = $('#regionChart');
    const statsEl = $('#regionStats');
    if (!regions.length) {
      renderRegionList([]);
      drawRegionEmpty(canvas);
      if (statsEl) statsEl.innerHTML = '';
      return;
    }
    const ctx = currentRegionGroups();
    renderRegionList(ctx.groups.map(g => g.cells.length));
    const plotType = ($('#regionPlotType') || {}).value === 'box' ? 'box' : 'violin';
    const { lines, summ } = regionStatsLines(ctx.groups);
    const anyValues = ctx.groups.some(g => g.values.length > 0);
    if (canvas) {
      if (!anyValues) drawRegionEmpty(canvas);
      else drawRegionChartPage(canvas, ctx.groups.map(g => ({ label: g.label, color: g.color, values: g.values })), { plotType: plotType });
    }
    if (statsEl) {
      let h = '<div class="table-wrap"><table class="data"><thead><tr><th>Region</th><th>Frame time (h)</th><th class="num">n</th><th class="num">Mean</th><th class="num">SD</th><th class="num">Median</th><th class="num">Q1</th><th class="num">Q3</th><th class="num">Min</th><th class="num">Max</th></tr></thead><tbody>';
      summ.groups.forEach((g, i) => {
        const reg = regions[i];
        h += '<tr><td><span class="region-swatch" style="background:' + esc(reg.color) + '"></span>' + esc(reg.label) + '</td><td>' + esc(fmt(steps[currentK], 1)) + '</td>' +
          '<td class="num">' + g.n + '</td><td class="num">' + fmt(g.mean, 3) + '</td><td class="num">' + fmt(g.sd, 3) + '</td>' +
          '<td class="num">' + fmt(g.median, 3) + '</td><td class="num">' + fmt(g.q1, 3) + '</td><td class="num">' + fmt(g.q3, 3) + '</td>' +
          '<td class="num">' + fmt(g.min, 3) + '</td><td class="num">' + fmt(g.max, 3) + '</td></tr>';
      });
      h += '</tbody></table></div>';
      if (ctx.excluded > 0) h += '<p class="chart-note" style="color:#9a3412">' + ctx.excluded + ' cell' + (ctx.excluded === 1 ? '' : 's') + ' inside overlapping regions excluded from all regions.</p>';
      if (ctx.measure === '__generation') h += '<p class="chart-note">Measurement: tumour-cell generation. n = number of tumour cells in the region.</p>';
      if (summ.omnibus && summ.groups.length > 2) {
        h += '<p class="chart-note" style="font-weight:600;color:#334155">Kruskal–Wallis H(' + summ.omnibus.df + ') = ' + fmt(summ.omnibus.H, 3) + ', p = ' + fmtRegionP(summ.omnibus.p) + '</p>';
      }
      if (summ.pairwise.length) {
        h += '<ul class="region-tests">' + summ.pairwise.map(pw =>
          '<li><span class="region-swatch" style="background:' + esc(regions[pw.a].color) + '"></span>' + esc(regions[pw.a].label) + ' vs ' +
          '<span class="region-swatch" style="background:' + esc(regions[pw.b].color) + '"></span>' + esc(regions[pw.b].label) +
          ': Mann–Whitney U = ' + fmt(pw.U, 1) + ' (n = ' + summ.groups[pw.a].n + ' vs ' + summ.groups[pw.b].n + '), two-sided p = ' + fmtRegionP(pw.p) +
          ', rank-biserial r = ' + fmt(pw.r, 2) + '</li>').join('') + '</ul>';
      }
      h += '<p class="chart-note">Dots are individual tumour cells; violin = kernel density estimate, box = median with quartiles and 1.5×IQR whiskers. Tests: two-sided Mann–Whitney U (normal approximation with tie correction) per pair and Kruskal–Wallis across regions when more than two regions are compared. Regions stay fixed on the plot and re-evaluate their cells on every frame; cells in overlapping regions are excluded.</p>';
      statsEl.innerHTML = h;
    }
  }
  function concScopeValue() {
    const s = $('#concScope');
    return s ? s.value : 'frame';
  }
  function concLegendBaseText() {
    const scope = concScopeValue();
    if (scope === 'cell') return 'Z-score of each cell relative to its own mean over all frames';
    if (scope === 'global') return 'Z-score over all tumour cells in all frames';
    return 'Diverging blue–white–red by z-score within this frame (−2…+2). Stromal (non-tumour / null) cells are grey.';
  }
  function updateConcLegendNote() {
    const el = $('#concLegendNote');
    if (!el) return;
    const species = ($('#concSelect') || {}).value || '';
    const key = species + '|' + concScopeValue();
    const computing = !!(concStatsInFlightKey && concStatsInFlightKey === key);
    if (computing && concStatsProgress) el.textContent = concStatsProgress;
    else if (computing) el.textContent = concLegendBaseText() + ' (computing…)';
    else el.textContent = concLegendBaseText();
  }
  function bufferUIShow(text, frac) {
    const wrap = $('#bufferWrap');
    if (!wrap) return;
    wrap.classList.add('active');
    const el = $('#bufferStatus');
    if (el) el.textContent = text || '';
    const pct = Math.round(clamp(frac || 0, 0, 1) * 100);
    const fill = $('#bufferFill');
    if (fill) fill.style.width = pct.toFixed(1) + '%';
    const track = wrap.querySelector('.buffer-track');
    if (track) track.setAttribute('aria-valuenow', String(pct));
  }
  function bufferUIHide() {
    const wrap = $('#bufferWrap');
    if (wrap) wrap.classList.remove('active');
    const el = $('#bufferStatus');
    if (el) el.textContent = '';
    const fill = $('#bufferFill');
    if (fill) fill.style.width = '0%';
  }
  /* lookahead prefetch no longer drives the visible buffer state: Play buffers the whole movie. */
  function updateBufferStatus() { /* no-op: buffer UI is managed by bufferWholeMovie/startPlay */ }
  function movieFullyBuffered() {
    const N = steps.length;
    const overlay = cytokineOverlayEnabled();
    const useZ = runIs3D || playerIs3D;
    const z = useZ ? Math.round(num(($('#focalSlider') || {}).value, 0)) : 0;
    for (let k = 0; k < N; k++) {
      if (!frameCache.has(k)) return false;
      if (overlay) {
        const key = k + '|' + z;
        if (!playerFieldCache.has(key) && !playerFieldFailed.has(key)) return false;
      }
    }
    return true;
  }
  /* Fetch every frame (and every cytokine-field slice when the overlay is on) before
     playback starts, reporting progress; abort if the user stops / leaves the page. */
  async function bufferWholeMovie(myStartToken, myGen, onProgress) {
    const N = steps.length;
    const overlay = cytokineOverlayEnabled();
    const useZ = runIs3D || playerIs3D;
    const z = useZ ? Math.round(num(($('#focalSlider') || {}).value, 0)) : 0;
    const total = N + (overlay ? N : 0);
    let done = 0;
    const aborted = () => myStartToken !== playStartToken || myGen !== playerRenderGeneration;
    for (let k = 0; k < N; k++) {
      if (aborted()) return false;
      if (!frameCache.has(k)) {
        try {
          const frame = await fetchJSON('/api/runs/' + enc(slug) + '/frame/' + k);
          if (aborted()) return false;
          frameCache.set(k, frame);
        } catch (e) { /* leave for loadFrame to surface */ }
      }
      done++;
      if (overlay) {
        const key = k + '|' + z;
        if (!playerFieldCache.has(key) && !playerFieldFailed.has(key)) {
          try {
            const fd = await fetchJSON('/api/runs/' + enc(slug) + '/field?z=' + enc(z) + '&t=' + enc(steps[k]) + '&res=61');
            if (aborted()) return false;
            playerFieldCache.set(key, fd);
            while (playerFieldCache.size > 1024) playerFieldCache.delete(playerFieldCache.keys().next().value);
          } catch (e) {
            playerFieldFailed.add(key);
            if (playerFieldFailed.size > 512) playerFieldFailed.clear();
          }
        }
        done++;
      }
      if (onProgress) onProgress(done, total, k + 1, N);
    }
    return !aborted();
  }
  function prefetchRange(fromK, toK) {
    const total = steps.length;
    if (!total) return Promise.resolve();
    const rawFrom = Math.round(num(fromK, 0));
    const rawTo = Math.round(num(toK, rawFrom));
    if (rawTo < rawFrom) return Promise.resolve();
    const from = clamp(rawFrom, 0, total - 1);
    const to = clamp(rawTo, 0, total - 1);
    if (prefetchRunning) {
      prefetchTargetK = Math.max(prefetchTargetK, to);
      prefetchCursorK = from;
      updateBufferStatus();
      return prefetchPromise || Promise.resolve();
    }
    prefetchRunning = true;
    prefetchTargetK = to;
    prefetchCursorK = from;
    const prefetchChainGen = playerGenToken;
    const run = (async () => {
      try {
        while (prefetchChainGen === playerRenderGeneration) {
          const target = clamp(Math.max(to, prefetchTargetK), 0, total - 1);
          const rawK = Math.round(num(prefetchCursorK, from));
          if (rawK > target) break;
          const k = clamp(rawK, 0, total - 1);
          prefetchCursorK = k + 1;
          if (frameCache.has(k)) { updateBufferStatus(); continue; }
          let frame;
          try {
            frame = await fetchJSON('/api/runs/' + enc(slug) + '/frame/' + k);
          } catch (err) {
            break;
          }
          if (prefetchChainGen !== playerRenderGeneration) break;
          frameCache.set(k, frame);
          updateBufferStatus();
        }
      } finally {
        prefetchRunning = false;
        prefetchPromise = null;
        prefetchTargetK = -1;
        prefetchCursorK = -1;
        updateBufferStatus();
      }
    })();
    prefetchPromise = run;
    return run;
  }
  async function fetchFrameIntoCache(k) {
    if (frameCache.has(k)) return frameCache.get(k);
    const frame = await fetchJSON('/api/runs/' + enc(slug) + '/frame/' + k);
    frameCache.set(k, frame);
    updateBufferStatus();
    return frame;
  }
  async function ensureConcStats() {
    const speciesEl = $('#concSelect');
    const species = speciesEl ? speciesEl.value : '';
    const scope = concScopeValue();
    if (scope === 'frame' || !species || fields.indexOf(species) === -1) {
      concStatsGen++;
      concStatsInFlightKey = null;
      concStatsPromise = null;
      concStatsProgress = '';
      updateConcLegendNote();
      return;
    }
    const key = species + '|' + scope;
    if (concStatsCache.has(key)) {
      if (concStatsInFlightKey && concStatsInFlightKey !== key) {
        concStatsGen++;
        concStatsInFlightKey = null;
        concStatsPromise = null;
        concStatsProgress = '';
      }
      updateConcLegendNote();
      return;
    }
    if (concStatsInFlightKey === key && concStatsPromise) {
      updateConcLegendNote();
      return concStatsPromise;
    }
    const myGen = ++concStatsGen;
    const myPlayerGen = playerGenToken;
    const concIdx = fields.indexOf(species);
    concStatsInFlightKey = key;
    concStatsProgress = scope === 'global' ? ('Computing all-frames stats… frame 0/' + steps.length) : '';
    updateConcLegendNote();
    const promise = (async () => {
      try {
        let sum = 0, sumsq = 0, count = 0;
        const byId = scope === 'cell' ? new Map() : null;
        for (let k = 0; k < steps.length; k++) {
          if (myGen !== concStatsGen || myPlayerGen !== playerRenderGeneration) return;
          /* The stats sweep itself fills frameCache sequentially (same fetches as prefetch), doubling as prefetch. */
          const frame = await fetchFrameIntoCache(k);
          if (myGen !== concStatsGen || myPlayerGen !== playerRenderGeneration) return;
          const cells = (frame && Array.isArray(frame.cells)) ? frame.cells : [];
          cells.forEach(c => {
            if (!isTumourCell(c)) return;
            const v = c[5 + concIdx];
            if (v === null || v === undefined || !Number.isFinite(Number(v))) return;
            const val = Number(v);
            if (scope === 'cell') {
              const id = cellIdOf(c);
              if (id === null || id === undefined) return;
              let entry = byId.get(id);
              if (!entry) { entry = { sum: 0, sumsq: 0, count: 0 }; byId.set(id, entry); }
              entry.sum += val;
              entry.sumsq += val * val;
              entry.count++;
            } else {
              sum += val;
              sumsq += val * val;
              count++;
            }
          });
          concStatsProgress = scope === 'global'
            ? ('Computing all-frames stats… frame ' + (k + 1) + '/' + steps.length)
            : (concLegendBaseText() + ' (computing…) frame ' + (k + 1) + '/' + steps.length);
          updateConcLegendNote();
        }
        if (myGen !== concStatsGen || myPlayerGen !== playerRenderGeneration) return;
        if (scope === 'cell') {
          concStatsCache.set(key, byId);
        } else {
          const mean = count ? sum / count : 0;
          const variance = count ? Math.max(0, sumsq / count - mean * mean) : 0;
          concStatsCache.set(key, { mean: mean, std: Math.sqrt(variance) });
        }
        concStatsProgress = '';
        if (myGen === concStatsGen) { concStatsInFlightKey = null; concStatsPromise = null; }
        updateConcLegendNote();
        if (currentFrame) drawSnapshot(currentFrame);
      } catch (err) {
        if (myGen === concStatsGen) {
          concStatsProgress = '';
          concStatsInFlightKey = null;
          concStatsPromise = null;
          updateConcLegendNote();
        }
      } finally {
        if (myGen === concStatsGen) {
          concStatsInFlightKey = null;
          concStatsPromise = null;
        }
      }
    })();
    concStatsPromise = promise;
    return promise;
  }

  /* --- cytokine field overlay (player) --- */
  let playerFieldData = null, playerFieldKey = null, playerFieldDesiredKey = null, playerFieldTimer = null, playerFieldError = '';
  const playerFieldCache = new Map(), playerFieldPending = new Map(), playerFieldFailed = new Set();
  function cytokineOverlayEnabled() {
    const c = $('#cytokineOverlayToggle');
    const wrap = $('#cytokineControls');
    return !!(c && c.checked && !(wrap && wrap.classList.contains('hidden-section')));
  }
  function playerFieldSelection() { const s = $('#playerFieldSignal'); return s ? s.value : '__dose'; }
  function updatePlayerFieldLegend() {
    const legend = $('#playerFieldLegend');
    if (!legend) return;
    legend.classList.toggle('hidden-section', !cytokineOverlayEnabled());
    const sel = playerFieldSelection();
    const nameEl = $('#playerFieldName'), maxEl = $('#playerFieldMax'), noteEl = $('#playerFieldNote'), errEl = $('#playerFieldError');
    if (nameEl) nameEl.textContent = fieldDisplayName(sel);
    const grid = playerFieldData ? fieldGridFor(playerFieldData, sel) : null;
    if (maxEl) maxEl.textContent = grid ? fieldGridMax(grid).toFixed(2) : '—';
    if (noteEl) {
      const ns = playerFieldData ? num(playerFieldData.nik_scale, NaN) : NaN;
      const showNote = sel === '__dose' && Number.isFinite(ns) && ns < 1;
      noteEl.classList.toggle('hidden-section', !showNote);
      noteEl.textContent = showNote ? ('pre-treatment dose (NIK scaled ×' + fmt(ns) + ' by treatment)') : '';
    }
    if (errEl) {
      errEl.classList.toggle('hidden-section', !playerFieldError);
      errEl.textContent = playerFieldError || '';
    }
  }
  function requestPlayerField() {
    if (!cytokineOverlayEnabled()) { updatePlayerFieldLegend(); return; }
    const useZ = runIs3D || playerIs3D;
    const z = useZ ? num(($('#focalSlider') || {}).value, 0) : 0;
    const key = currentK + '|' + Math.round(z);
    playerFieldDesiredKey = key;
    updatePlayerFieldLegend();
    if (playerFieldCache.has(key)) {
      if (playerFieldKey !== key) {
        playerFieldData = playerFieldCache.get(key);
        playerFieldKey = key;
        const sel = $('#playerFieldSignal');
        if (sel) rebuildFieldOptions(sel, playerFieldData, sel.value);
      }
      playerFieldError = '';
      updatePlayerFieldLegend();
      return;
    }
    if (playerFieldFailed.has(key)) return;
    if (playerFieldTimer !== null) clearTimeout(playerFieldTimer);
    playerFieldTimer = trackTimer(setTimeout(() => { playerFieldTimer = null; fetchPlayerField(key, z); }, 100));
  }
  async function fetchPlayerField(key, z) {
    if (playerFieldCache.has(key) || playerFieldPending.has(key) || playerFieldFailed.has(key)) return;
    const k = parseInt(String(key).split('|')[0], 10);
    const tt = steps[k];
    const url = '/api/runs/' + enc(slug) + '/field?z=' + enc(z) + '&t=' + enc(tt) + '&res=61';
    const promise = fetchJSON(url);
    playerFieldPending.set(key, promise);
    try {
      const data = await promise;
      playerFieldCache.set(key, data);
      while (playerFieldCache.size > 1024) playerFieldCache.delete(playerFieldCache.keys().next().value);
      if (playerFieldDesiredKey === key) {
        playerFieldData = data;
        playerFieldKey = key;
        playerFieldError = '';
        const sel = $('#playerFieldSignal');
        if (sel) rebuildFieldOptions(sel, data, sel.value);
        updatePlayerFieldLegend();
        if (currentFrame) drawSnapshot(currentFrame);
      }
    } catch (e) {
      playerFieldFailed.add(key);
      if (playerFieldFailed.size > 256) playerFieldFailed.clear();
      if (playerFieldDesiredKey === key) {
        playerFieldError = 'Cytokine field unavailable: ' + (e && e.message ? e.message : e);
        updatePlayerFieldLegend();
      }
    } finally {
      playerFieldPending.delete(key);
    }
  }

  function is3DRun(cells) {
    if (framesMeta.dim3 === true || Number(framesMeta.dim) === 3) return true;
    const dim = meta.dim !== undefined ? meta.dim : meta.dimension;
    if (Number(dim) === 3) return true;
    return (cells || []).some(c => Math.abs(num(c[2], 0)) > 1e-9);
  }
  function drawSnapshot(frame) {
    const canvas = $('#snapCanvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    const cells = (frame && Array.isArray(frame.cells)) ? frame.cells : [];
    const mode = $('#colourMode').value;
    const pad = 34;
    /* Cell markers scale with the plot size (base 600 px) so spacing/visual density is preserved when the plot is resized. */
    const sizeScale = Math.max(0.35, Math.min(W, H) / 600);
    const strokeW = Math.max(0.5, 0.7 * sizeScale);
    const threeD = runIs3D || is3DRun(cells);
    playerIs3D = threeD;
    $('#note3d').classList.toggle('hidden-section', !threeD);
    $('#rotateHint3d').classList.toggle('hidden-section', !threeD);
    $('#focalWrap').classList.toggle('hidden-section', !threeD);
    canvas.classList.toggle('drag-3d', threeD);

    /* generation range + concentration stats for this frame (same in 2D and 3D) */
    let gMin = Infinity, gMax = -Infinity;
    cells.forEach(c => { const g = num(c[3]); if (Number.isFinite(g)) { gMin = Math.min(gMin, g); gMax = Math.max(gMax, g); } });
    if (!Number.isFinite(gMin)) { gMin = 0; gMax = 0; }
    $('#genMin').textContent = 'generation ' + fmt(gMin);
    $('#genMax').textContent = 'generation ' + fmt(gMax);

    const concIdx = fields.indexOf($('#concSelect').value);
    const concSpecies = $('#concSelect').value;
    const concScope = mode === 'concentration' ? concScopeValue() : 'frame';
    let cMean = 0, cStd = 1;
    let cellStats = null;
    if (mode === 'concentration' && concIdx !== -1) {
      let useFrameStats = concScope === 'frame';
      if (concScope === 'global') {
        const g = concStatsCache.get(concSpecies + '|global');
        if (g && Number.isFinite(Number(g.mean)) && Number.isFinite(Number(g.std))) {
          cMean = Number(g.mean);
          cStd = Number(g.std) || 1;
        } else useFrameStats = true;
      } else if (concScope === 'cell') {
        const m = concStatsCache.get(concSpecies + '|cell');
        if (m instanceof Map) cellStats = m;
      }
      if (useFrameStats) {
        const vals = [];
        cells.forEach(c => {
          const tn = String(types[num(c[4], -1)] || '');
          const v = c[5 + concIdx];
          if (v !== null && v !== undefined && Number.isFinite(Number(v)) && /tumour|tumor/i.test(tn)) vals.push(Number(v));
        });
        if (vals.length) {
          cMean = vals.reduce((a, b) => a + b, 0) / vals.length;
          cStd = Math.sqrt(vals.reduce((a, b) => a + (b - cMean) * (b - cMean), 0) / vals.length) || 1;
        }
      }
    }
    function cellStyle(c) {
      const typeIdx = num(c[4], -1);
      const typeName = types[typeIdx] !== undefined ? String(types[typeIdx]) : String(typeIdx);
      const tumour = /tumour|tumor/i.test(typeName);
      let fill;
      if (mode === 'generation') {
        fill = generationColor(gMax === gMin ? 0 : (num(c[3], gMin) - gMin) / (gMax - gMin));
      } else if (mode === 'concentration') {
        const v = concIdx === -1 ? null : c[5 + concIdx];
        if (!tumour || v === null || v === undefined || !Number.isFinite(Number(v))) fill = '#9aa5b1';
        else if (concScope === 'cell') {
          const id = cellIdOf(c);
          const st = (cellStats && id !== null && id !== undefined) ? cellStats.get(id) : null;
          if (!st) fill = divergingColor(0);
          else {
            if (!Number.isFinite(st.mean) || !Number.isFinite(st.std)) {
              const cnt = st.count || 0;
              st.mean = cnt ? st.sum / cnt : 0;
              st.std = cnt ? Math.sqrt(Math.max(0, st.sumsq / cnt - st.mean * st.mean)) : 0;
            }
            fill = st.std ? divergingColor((Number(v) - st.mean) / st.std) : divergingColor(0);
          }
        }
        else fill = divergingColor((Number(v) - cMean) / cStd);
      } else {
        fill = typeColorMap[typeName] || colorForType(typeName, typeIdx);
      }
      return { fill, r: (tumour ? 3.1 : 2.4) * sizeScale };
    }
    const domainUm = num(meta.domain_um, 600);
    const Rwell = (Number.isFinite(domainUm) && domainUm > 0) ? domainUm / 2 : 300;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfcfd'; ctx.fillRect(0, 0, W, H);

    if (threeD) {
      const cx = W / 2, cy = H / 2;
      const scale = (Math.min(W, H) / 2 - 26) / (Rwell * 1.08);
      drawWellSphereWireframe(ctx, Rwell, playerRot.az, playerRot.el, cx, cy, scale);
      const focalZ = num($('#focalSlider').value, 0);
      if (cytokineOverlayEnabled() && playerFieldData) drawFieldSlicePlane3D(ctx, playerFieldData, playerFieldSelection(), focalZ, playerRot.az, playerRot.el, cx, cy, scale, 0.5);
      const projected = [];
      cells.forEach(c => {
        const x = num(c[0]), y = num(c[1]), z = num(c[2], 0);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        const pr = project3DPoint(x, y, Number.isFinite(z) ? z : 0, playerRot.az, playerRot.el, cx, cy, scale);
        const st = cellStyle(c);
        projected.push({ sx: pr[0], sy: pr[1], depth: pr[2], z: Number.isFinite(z) ? z : 0, fill: st.fill, r: st.r });
      });
      projected.sort((a, b) => a.depth - b.depth);
      projected.forEach(o => {
        const depthScale = clamp(1 + 0.3 * clamp(o.depth / Math.max(1, Rwell), -1, 1), 0.7, 1.3);
        ctx.save();
        ctx.globalAlpha = zPlaneAlpha(o.z, focalZ);
        ctx.beginPath(); ctx.arc(o.sx, o.sy, Math.max(1, o.r * depthScale), 0, 6.2832);
        ctx.fillStyle = o.fill; ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = strokeW; ctx.stroke();
        ctx.restore();
      });
    } else {
      let half = 300;
      cells.forEach(c => { half = Math.max(half, Math.abs(num(c[0], 0)), Math.abs(num(c[1], 0))); });
      half = Math.ceil(half / 100) * 100;
      const X = x => pad + ((x + half) / (2 * half)) * (W - 2 * pad);
      const Y = y => (H - pad) - ((y + half) / (2 * half)) * (H - 2 * pad);
      ctx.font = '11px sans-serif'; ctx.fillStyle = '#8593a3';
      ctx.strokeStyle = '#e4e9ef';
      [-half, 0, half].forEach(v => {
        ctx.beginPath(); ctx.moveTo(X(v), pad * 0.6); ctx.lineTo(X(v), H - pad * 0.6); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(pad * 0.6, Y(v)); ctx.lineTo(W - pad * 0.6, Y(v)); ctx.stroke();
        ctx.textAlign = 'center'; ctx.fillText(String(v), X(v), H - 8);
        ctx.textAlign = 'left'; ctx.fillText(String(v), 6, Y(v) + 3);
      });
      ctx.strokeStyle = '#8a99aa'; ctx.strokeRect(pad * 0.6, pad * 0.6, W - pad * 1.2, H - pad * 1.2);
      drawWellCircle2D(ctx, X(0), Y(0), Math.abs(X(Rwell) - X(0)), Math.abs(Y(0) - Y(Rwell)), { fill: true, stroke: false });
      if (cytokineOverlayEnabled() && playerFieldData) drawFieldHeatmap2D(ctx, playerFieldData, playerFieldSelection(), X, Y, 0.6);
      cells.forEach(c => {
        const x = num(c[0]), y = num(c[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        const st = cellStyle(c);
        ctx.beginPath(); ctx.arc(X(x), Y(y), st.r, 0, 6.2832);
        ctx.fillStyle = st.fill; ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = strokeW; ctx.stroke();
      });
      drawWellCircle2D(ctx, X(0), Y(0), Math.abs(X(Rwell) - X(0)), Math.abs(Y(0) - Y(Rwell)), { fill: false, stroke: true });
    }
    drawRegionOverlays(ctx, W, H);
    ctx.fillStyle = '#334155'; ctx.textAlign = 'left'; ctx.font = '12px sans-serif';
    ctx.fillText('t = ' + fmt(steps[currentK]) + ' h · ' + cells.length + ' cells' +
      (threeD ? ' · 3D az ' + Math.round(playerRot.az) + '° el ' + Math.round(playerRot.el) + '°' : ''),
      threeD ? 10 : pad * 0.6, threeD ? 18 : 16);
  }
  async function loadFrame(k) {
    k = clamp(Math.round(k), 0, steps.length - 1);
    currentK = k;
    $('#scrub').value = k;
    $('#frameDisplay').textContent = 'Frame ' + (k + 1) + ' / ' + steps.length + ' · step ' + k + ' · t = ' + fmt(steps[k]) + ' h';
    requestPlayerField();
    updateBufferStatus();
    if (frameCache.has(k)) {
      currentFrame = frameCache.get(k);
      drawSnapshot(currentFrame);
      if (regions.length) renderRegionComparison();
      updateBufferStatus();
      return true;
    }
    try {
      const frame = await fetchJSON('/api/runs/' + enc(slug) + '/frame/' + k);
      frameCache.set(k, frame);
      if (currentK === k) {
        currentFrame = frame;
        drawSnapshot(frame);
        if (regions.length) renderRegionComparison();
      }
      updateBufferStatus();
      return true;
    } catch (err) {
      setStatus($('#snapStatus'), 'Could not load frame ' + k + ': ' + err.message, 'error');
      updateBufferStatus();
      return false;
    }
  }
  function kickLookaheadPrefetch() {
    if (steps.length <= 1) return Promise.resolve();
    const from = Math.min(steps.length - 1, currentK + 1);
    const to = Math.min(steps.length - 1, currentK + 12);
    return prefetchRange(from, to);
  }
  function stopPlay() {
    playStartToken++;
    awaitingInitialBuffer = false;
    playing = false;
    if (playTimer !== null) { clearInterval(playTimer); playTimer = null; }
    const b = $('#playBtn');
    if (b) b.textContent = 'Play';
    bufferUIHide();
  }
  async function startPlay() {
    stopPlay();
    const myStartToken = ++playStartToken;
    const myGen = playerGenToken;
    playing = true;
    const b = $('#playBtn');
    if (b) b.textContent = 'Pause';
    /* Buffer the ENTIRE movie (frames, plus cytokine field slices when the overlay is
       on) with a progress bar before playback begins. Playback then runs from memory. */
    if (!movieFullyBuffered()) {
      bufferUIShow('Buffering movie… 0%', 0);
      const ok = await bufferWholeMovie(myStartToken, myGen, (done, total) => {
        const frac = done / Math.max(1, total);
        bufferUIShow((done >= total ? 'Buffered — starting…' : 'Buffering movie… ' + Math.round(frac * 100) + '%'), frac);
      });
      if (!ok || myStartToken !== playStartToken || myGen !== playerRenderGeneration) { bufferUIHide(); return; }
    }
    if (!playing) { bufferUIHide(); return; }
    bufferUIHide();
    if (playTimer !== null) { clearInterval(playTimer); playTimer = null; }
    const speed = num($('#speedSel').value, 1) || 1;
    const interval = Math.max(30, Math.round(140 / speed));
    playTimer = trackTimer(setInterval(() => {
      const next = currentK >= steps.length - 1 ? 0 : currentK + 1;
      loadFrame(next);
    }, interval));
  }
  /* ---- resizable spatial plot (square aspect ratio kept; handle + numeric input; persisted) ---- */
  const SNAP_SIZE_KEY = 'bcellapp.snapCanvasSize';
  const SNAP_SIZE_MIN = 200, SNAP_SIZE_MAX = 1600, SNAP_SIZE_DEFAULT = 600;
  const snapCanvasEl = $('#snapCanvas');
  const snapSizeInput = $('#snapSize');
  const snapResizeHandle = $('#snapResizeHandle');
  function snapStoredSize() {
    try {
      const v = Number(localStorage.getItem(SNAP_SIZE_KEY));
      return (Number.isFinite(v) && v >= SNAP_SIZE_MIN && v <= SNAP_SIZE_MAX) ? v : null;
    } catch (e) { return null; }
  }
  function currentSnapSize() {
    return snapCanvasEl ? (Number(snapCanvasEl.width) || SNAP_SIZE_DEFAULT) : SNAP_SIZE_DEFAULT;
  }
  function setSnapSize(v, persist) {
    if (!snapCanvasEl) return;
    const val = clamp(Math.round(Number(v)), SNAP_SIZE_MIN, SNAP_SIZE_MAX);
    /* square backing store + CSS width with height:auto => aspect ratio always preserved (even when max-width clamps on small screens) */
    snapCanvasEl.width = val;
    snapCanvasEl.height = val;
    snapCanvasEl.style.width = val + 'px';
    snapCanvasEl.style.height = 'auto';
    if (snapSizeInput) snapSizeInput.value = String(val);
    if (persist) { try { localStorage.setItem(SNAP_SIZE_KEY, String(val)); } catch (e) { /* ignore */ } }
    if (currentFrame) drawSnapshot(currentFrame);
  }
  const _storedSnapSize = snapStoredSize();
  if (_storedSnapSize) setSnapSize(_storedSnapSize, false);
  else if (snapSizeInput) snapSizeInput.value = String(currentSnapSize());
  if (snapSizeInput) snapSizeInput.addEventListener('change', () => {
    const v = parseFloat(snapSizeInput.value);
    if (Number.isFinite(v)) setSnapSize(v, true);
    else snapSizeInput.value = String(currentSnapSize());
  });
  if (snapResizeHandle && snapCanvasEl) {
    let drag = null;
    const onMove = e => {
      if (!drag) return;
      const delta = Math.max(e.clientX - drag.x, e.clientY - drag.y);
      setSnapSize(clamp(drag.size + delta, SNAP_SIZE_MIN, SNAP_SIZE_MAX), false);
    };
    const endDrag = e => {
      if (!drag) return;
      drag = null;
      try { if (e && e.pointerId !== undefined) snapResizeHandle.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      try { localStorage.setItem(SNAP_SIZE_KEY, String(currentSnapSize())); } catch (err) { /* ignore */ }
    };
    snapResizeHandle.addEventListener('pointerdown', e => {
      e.preventDefault();
      drag = { x: e.clientX, y: e.clientY, size: currentSnapSize() };
      try { snapResizeHandle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
    });
    snapResizeHandle.addEventListener('dblclick', () => {
      try { localStorage.removeItem(SNAP_SIZE_KEY); } catch (e) { /* ignore */ }
      setSnapSize(SNAP_SIZE_DEFAULT, false);
    });
  }
  const EXPORT_FORMATS = {
    'webm-vp9': { label: 'WebM (VP9)', ext: 'webm', mimes: ['video/webm;codecs=vp9', 'video/webm'] },
    'webm-vp8': { label: 'WebM (VP8)', ext: 'webm', mimes: ['video/webm;codecs=vp8', 'video/webm'] },
    'mp4': { label: 'MP4 (H.264)', ext: 'mp4', mimes: ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1.4D401F', 'video/mp4;codecs=h264', 'video/mp4'], transcode: 'mp4' },
    'mov': { label: 'MOV (H.264)', ext: 'mov', mimes: ['video/quicktime;codecs=avc1.42E01E', 'video/quicktime;codecs=h264', 'video/quicktime'], transcode: 'mov' }
  };
  function mimeSupported(m) { try { return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m); } catch (e) { return false; } }
  /* Export speed sets the movie's playback rate; frame rate rises with speed (smoother
     shorter movies) up to the 60 fps cap. 1× corresponds to 15 fps. */
  function currentExportPlan() {
    const speed = num(($('#exportSpeedSel') || {}).value, 1) || 1;
    const n = Math.max(1, steps.length);
    const rawFps = 15 * speed;
    const fps = Math.max(1, Math.min(60, Math.round(rawFps)));
    return { speed: speed, fps: fps, seconds: n / fps, capped: rawFps > 60.5, n: n };
  }
  function fmtDuration(sec) {
    if (!Number.isFinite(sec)) return '—';
    if (sec < 60) return (sec < 10 ? sec.toFixed(1) : String(Math.round(sec))) + ' s';
    const m = Math.floor(sec / 60), s = Math.round(sec - m * 60);
    return m + ' min ' + s + ' s';
  }
  function updateExportEstimate() {
    const el = $('#exportEstimate');
    if (!el) return;
    const plan = currentExportPlan();
    el.textContent = '≈ ' + fmtDuration(plan.seconds) + ' at ' + plan.fps + ' fps' + (plan.capped ? ' (max 60 fps)' : '');
    el.title = plan.n + ' frames · ' + plan.fps + ' fps · 1× = 15 fps; faster (shorter) exports use higher frame rates up to 60 fps';
  }
  async function exportMovie() {
    const canvas = $('#snapCanvas');
    const statusEl = $('#exportStatus');
    const playBtn = $('#playBtn');
    const exportBtn = $('#exportMovieBtn');
    if (typeof MediaRecorder === 'undefined' || !canvas || typeof canvas.captureStream !== 'function') {
      if (statusEl) statusEl.textContent = 'Movie export not supported in this browser (needs MediaRecorder/canvas captureStream — try Chrome desktop).';
      return;
    }
    if (exportingMovie) return;
    exportingMovie = true;
    const savedK = currentK;
    const savedFrame = currentFrame;
    const savedColourMode = ($('#colourMode') || {}).value || 'type';
    const myGen = playerGenToken;
    stopPlay();
    if (playBtn) playBtn.disabled = true;
    if (exportBtn) exportBtn.disabled = true;
    let rec = null;
    let resolveStopped = null;
    let stoppedPromise = null;
    try {
      const plan = currentExportPlan();
      const fps = plan.fps;
      const frameMs = 1000 / fps;
      const fmtKey = ($('#exportFormatSel') || {}).value || 'webm-vp9';
      const fmt = EXPORT_FORMATS[fmtKey] || EXPORT_FORMATS['webm-vp9'];
      let recordMime = (fmt.mimes || []).find(mimeSupported) || '';
      let needTranscode = false;
      let finalLabel = fmt.label;
      if (!recordMime) {
        if (fmt.transcode) {
          recordMime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(mimeSupported) || '';
          needTranscode = true;
          if (!recordMime) throw new Error('this browser cannot record video (no WebM MediaRecorder support)');
        } else {
          recordMime = ['video/webm;codecs=vp8', 'video/webm'].find(mimeSupported) || '';
          if (!recordMime) throw new Error('this browser cannot record ' + fmt.label + ' or WebM video');
          if (fmtKey === 'webm-vp9') finalLabel = 'WebM (VP8 fallback)';
        }
      }
      /* Preload every frame (and cytokine field slice when the overlay is on) BEFORE
         recording starts, so the recorder runs at the planned fps/length instead of
         stretching the movie while fetching frames/fields. */
      if (statusEl) statusEl.textContent = 'Preparing frames (0/' + steps.length + ')…';
      const useZ = runIs3D || playerIs3D;
      const fieldZ = cytokineOverlayEnabled() ? (useZ ? Math.round(num(($('#focalSlider') || {}).value, 0)) : 0) : null;
      for (let k = 0; k < steps.length; k++) {
        if (myGen !== playerRenderGeneration) return;
        if (!frameCache.has(k)) {
          try {
            const fr = await fetchJSON('/api/runs/' + enc(slug) + '/frame/' + k);
            frameCache.set(k, fr);
          } catch (e) { /* loadFrame will retry during export */ }
        }
        if (fieldZ !== null) {
          const fkey = k + '|' + fieldZ;
          if (!playerFieldCache.has(fkey) && !playerFieldFailed.has(fkey)) {
            try {
              const fd = await fetchJSON('/api/runs/' + enc(slug) + '/field?z=' + enc(fieldZ) + '&t=' + enc(steps[k]) + '&res=61');
              playerFieldCache.set(fkey, fd);
              while (playerFieldCache.size > 1024) playerFieldCache.delete(playerFieldCache.keys().next().value);
            } catch (e) { playerFieldFailed.add(fkey); }
          }
        }
        if (statusEl && (k % 3 === 0 || k === steps.length - 1)) statusEl.textContent = 'Preparing frames (' + (k + 1) + '/' + steps.length + ')…';
      }
      if (statusEl) statusEl.textContent = 'Exporting frame 1/' + steps.length + ' (' + fps + ' fps' + (needTranscode ? ', ' + fmt.label + ' after transcode' : '') + ')…';
      const stream = canvas.captureStream(fps);
      const recOptions = recordMime ? { mimeType: recordMime, videoBitsPerSecond: 8000000 } : { videoBitsPerSecond: 8000000 };
      const chunks = [];
      rec = new MediaRecorder(stream, recOptions);
      rec.ondataavailable = e => { if (e && e.data && e.data.size) chunks.push(e.data); };
      stoppedPromise = new Promise(resolve => { resolveStopped = resolve; });
      rec.onstop = () => { if (resolveStopped) resolveStopped(); };
      rec.start();
      for (let k = 0; k < steps.length; k++) {
        if (myGen !== playerRenderGeneration) break;
        const frameStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        await loadFrame(k);
        if (cytokineOverlayEnabled()) {
          requestPlayerField();
          const deadline = Date.now() + 2500;
          while (Date.now() < deadline) {
            const fk = playerFieldKey ? parseInt(String(playerFieldKey).split('|')[0], 10) : NaN;
            if (fk === k) break;
            await sleepMs(50);
          }
        }
        if (currentFrame) drawSnapshot(currentFrame);
        else if (savedFrame && k === savedK) drawSnapshot(savedFrame);
        if (statusEl) statusEl.textContent = 'Exporting frame ' + (k + 1) + '/' + steps.length + ' (' + fps + ' fps)…';
        const nowT = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        const wait = Math.max(0, frameMs - (nowT - frameStart));
        if (wait > 0) await sleepMs(wait);
      }
      if (rec && rec.state !== 'inactive') rec.stop();
      if (stoppedPromise) await stoppedPromise;
      if (myGen !== playerRenderGeneration) return;
      const recordedMime = recordMime || (rec && rec.mimeType) || 'video/webm';
      let blob = new Blob(chunks, { type: recordedMime });
      let finalExt = fmt.ext;
      if (needTranscode) {
        if (statusEl) statusEl.textContent = 'Transcoding to ' + fmt.label + ' (' + (blob.size / 1048576).toFixed(1) + ' MB)…';
        const res = await fetch('/api/export/transcode?format=' + enc(fmt.transcode), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob
        });
        if (!res.ok) {
          let msg = '';
          try {
            const txt = await res.text();
            try { const j = JSON.parse(txt); msg = j && j.error ? String(j.error) : txt; } catch (e) { msg = txt; }
          } catch (e) { /* ignore */ }
          throw new Error('server transcode failed (HTTP ' + res.status + ')' + (msg ? ': ' + msg : ''));
        }
        blob = await res.blob();
        finalExt = fmt.transcode;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = slug + '-' + savedColourMode + '.' + finalExt;
      a.textContent = 'Download movie (' + (blob.size / 1048576).toFixed(1) + ' MB · ' + finalLabel + ' · ' + fps + ' fps · ≈ ' + fmtDuration(plan.seconds) + ')';
      const wrapEl = $('#exportLinkWrap');
      if (wrapEl) { wrapEl.innerHTML = ''; wrapEl.appendChild(a); }
      if (statusEl) statusEl.textContent = 'Export complete (' + fmtDuration(plan.seconds) + ' at ' + fps + ' fps, ' + finalLabel + ')';
    } catch (err) {
      if (statusEl) statusEl.textContent = 'Movie export failed: ' + (err && err.message ? err.message : err);
      try { if (rec && rec.state !== 'inactive') rec.stop(); } catch (e) { /* ignore */ }
    } finally {
      exportingMovie = false;
      if (playBtn) playBtn.disabled = false;
      if (exportBtn) exportBtn.disabled = false;
      if (myGen === playerRenderGeneration) {
        await loadFrame(savedK);
        if (currentFrame) drawSnapshot(currentFrame);
        else if (savedFrame) drawSnapshot(savedFrame);
      }
    }
  }
  $('#playBtn').addEventListener('click', () => { if (playing) stopPlay(); else startPlay(); });
  $('#speedSel').addEventListener('change', () => { if (playing) startPlay(); });
  $('#prevBtn').addEventListener('click', () => { stopPlay(); loadFrame(currentK - 1); });
  $('#nextBtn').addEventListener('click', () => { stopPlay(); loadFrame(currentK + 1); });
  $('#scrub').max = steps.length - 1;
  $('#scrub').addEventListener('input', e => { stopPlay(); loadFrame(Number(e.target.value)); });
  $('#colourMode').addEventListener('change', e => {
    const mode = e.target.value;
    $('#typeColors').classList.toggle('hidden-section', mode !== 'type');
    $('#genLegend').classList.toggle('hidden-section', mode !== 'generation');
    $('#concWrap').classList.toggle('hidden-section', mode !== 'concentration');
    $('#concLegendNote').classList.toggle('hidden-section', mode !== 'concentration');
    updateConcLegendNote();
    if (currentFrame) drawSnapshot(currentFrame);
    if (mode === 'concentration') ensureConcStats();
  });
  function onConcControlChange() {
    updateConcLegendNote();
    if (currentFrame) drawSnapshot(currentFrame);
    ensureConcStats();
  }
  $('#concSelect').addEventListener('change', onConcControlChange);
  const concScopeEl = $('#concScope');
  if (concScopeEl) concScopeEl.addEventListener('change', onConcControlChange);
  const exportMovieBtnEl = $('#exportMovieBtn');
  if (exportMovieBtnEl) exportMovieBtnEl.addEventListener('click', exportMovie);
  const exportSpeedEl = $('#exportSpeedSel');
  if (exportSpeedEl) exportSpeedEl.addEventListener('change', updateExportEstimate);
  const exportFormatEl = $('#exportFormatSel');
  if (exportFormatEl) exportFormatEl.addEventListener('change', updateExportEstimate);
  updateExportEstimate();
  $('#focalSlider').addEventListener('input', e => {
    $('#focalVal').textContent = e.target.value + ' µm';
    requestPlayerField();
    if (currentFrame) drawSnapshot(currentFrame);
  });
  const cytoToggleEl = $('#cytokineOverlayToggle');
  if (cytoToggleEl) cytoToggleEl.addEventListener('change', () => {
    if (cytoToggleEl.checked) playerFieldFailed.clear();
    updatePlayerFieldLegend();
    if (cytoToggleEl.checked) requestPlayerField();
    if (currentFrame) drawSnapshot(currentFrame);
  });
  const playerFieldSelEl = $('#playerFieldSignal');
  if (playerFieldSelEl) playerFieldSelEl.addEventListener('change', () => {
    updatePlayerFieldLegend();
    if (currentFrame) drawSnapshot(currentFrame);
  });
  /* region selection + comparison wiring */
  (function wireRegionTools() {
    const measureSel = $('#regionMeasure');
    if (measureSel) {
      let mh = modelHasCC ? '<option value="__generation">Generation</option>' : '';
      fields.forEach(f => { mh += '<option value="' + esc(f) + '">' + esc(f) + '</option>'; });
      measureSel.innerHTML = mh;
      measureSel.value = fields.length ? fields[0] : (modelHasCC ? '__generation' : '');
      measureSel.addEventListener('change', renderRegionComparison);
    }
    const plotTypeSel = $('#regionPlotType');
    if (plotTypeSel) plotTypeSel.addEventListener('change', renderRegionComparison);
    const drawBtn = $('#regionDrawBtn');
    if (drawBtn) drawBtn.addEventListener('click', () => {
      regionMode = !regionMode;
      if (regionMode) stopPlay();
      updateRegionModeUI();
    });
    const clearBtn = $('#regionClearBtn');
    if (clearBtn) clearBtn.addEventListener('click', () => {
      regions = []; regionDrag = null; regionPoly = []; regionPolyHover = null; regionPending = null;
      renderRegionComparison();
      if (ccUI && ccUI.refreshRegions) { try { ccUI.refreshRegions(); } catch (e) { /* ignore */ } }
      if (runLineageUI && runLineageUI.refreshRegions) { try { runLineageUI.refreshRegions(); } catch (e) { /* ignore */ } }
      if (currentFrame) drawSnapshot(currentFrame);
    });
    const regionCanvasEl = $('#snapCanvas');
    function regionCanvasPoint(e) {
      const r = regionCanvasEl.getBoundingClientRect();
      const sx = regionCanvasEl.width / (r.width || 1), sy = regionCanvasEl.height / (r.height || 1);
      return [(e.clientX - r.left) * sx, (e.clientY - r.top) * sy];
    }
    /* Regions store only their geometry; cells are re-evaluated on the current frame every time, with overlapping cells excluded. */
    function addRegionFromShape(shape) {
      regionSeq += 1;
      regions.push({ id: regionSeq, label: 'R' + regionSeq, color: REGION_COLORS[(regionSeq - 1) % REGION_COLORS.length],
                     shape: shape, spec: regionDataSpec(shape) });
      renderRegionComparison();
      if (ccUI && ccUI.refreshRegions) { try { ccUI.refreshRegions(); } catch (e) { /* ignore */ } }
      if (runLineageUI && runLineageUI.refreshRegions) { try { runLineageUI.refreshRegions(); } catch (e) { /* ignore */ } }
    }
    function finishPolygon() {
      if (!regionCanvasEl || regionPoly.length < 3) {
        regionPoly = []; regionPolyHover = null;
        if (currentFrame) drawSnapshot(currentFrame);
        return;
      }
      const W = regionCanvasEl.width, H = regionCanvasEl.height;
      const poly = regionPoly.slice();
      regionPoly = []; regionPolyHover = null;
      const ptsN = poly.map(p => [p[0] / W, p[1] / H]);
      addRegionFromShape({ type: 'poly', points: ptsN });
      if (currentFrame) drawSnapshot(currentFrame);
    }
    function handlePointRegion(pt) {
      if (!regionCanvasEl || !currentFrame) return;
      const cells = Array.isArray(currentFrame.cells) ? currentFrame.cells : [];
      const radiusUm = Math.max(1, num(($('#regionRadius') || {}).value, 100) || 100);
      const pxPerUnit = snapshotPxPerUnit(cells);
      const radiusPx = Math.max(2, radiusUm * pxPerUnit);
      const W = regionCanvasEl.width, H = regionCanvasEl.height;
      addRegionFromShape({ type: 'circle', cx: pt[0] / W, cy: pt[1] / H, rx: radiusPx / W, ry: radiusPx / H });
      if (currentFrame) drawSnapshot(currentFrame);
    }
    const toolSel = $('#regionTool');
    if (toolSel) toolSel.addEventListener('change', () => {
      regionDrag = null; regionPoly = []; regionPolyHover = null; regionPending = null;
      updateRegionModeUI();
      if (currentFrame) drawSnapshot(currentFrame);
    });
    const radiusEl = $('#regionRadius');
    if (radiusEl) radiusEl.addEventListener('change', () => {
      const v = parseFloat(radiusEl.value);
      if (!Number.isFinite(v) || v <= 0) radiusEl.value = '100';
    });
    const finishPolyBtn = $('#regionPolyFinish');
    if (finishPolyBtn) finishPolyBtn.addEventListener('click', finishPolygon);
    if (regionCanvasEl) {
      regionCanvasEl.addEventListener('pointerdown', e => {
        if (!regionMode) return;
        const tool = currentRegionTool();
        const pt = regionCanvasPoint(e);
        if (tool === 'rect') {
          regionDrag = { x0: pt[0], y0: pt[1], x1: pt[0], y1: pt[1] };
          try { regionCanvasEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
          e.preventDefault();
        } else if (tool === 'point') {
          regionPending = { x: pt[0], y: pt[1], sx: e.clientX, sy: e.clientY };
          e.preventDefault();
        }
      });
      regionCanvasEl.addEventListener('pointermove', e => {
        const tool = currentRegionTool();
        if (regionDrag) {
          const pt = regionCanvasPoint(e);
          regionDrag.x1 = pt[0]; regionDrag.y1 = pt[1];
          if (currentFrame) drawSnapshot(currentFrame);
        } else if (regionMode && tool === 'poly' && regionPoly.length) {
          regionPolyHover = regionCanvasPoint(e);
          if (currentFrame) drawSnapshot(currentFrame);
        }
      });
      const finishRegionPointer = e => {
        const tool = currentRegionTool();
        if (regionDrag) {
          const d = regionDrag; regionDrag = null;
          const W = regionCanvasEl.width, H = regionCanvasEl.height;
          const x0 = clamp(Math.min(d.x0, d.x1), 0, W), x1 = clamp(Math.max(d.x0, d.x1), 0, W);
          const y0 = clamp(Math.min(d.y0, d.y1), 0, H), y1 = clamp(Math.max(d.y0, d.y1), 0, H);
          if (currentFrame && (x1 - x0) >= 5 && (y1 - y0) >= 5) {
            addRegionFromShape({ type: 'rect', rect: [x0 / W, y0 / H, x1 / W, y1 / H] });
          }
          if (currentFrame) drawSnapshot(currentFrame);
        } else if (regionPending && tool === 'point') {
          const pend = regionPending; regionPending = null;
          let pt = null;
          if (e && Math.hypot(e.clientX - pend.sx, e.clientY - pend.sy) < 8) pt = regionCanvasPoint(e);
          if (pt) handlePointRegion(pt);
        }
      };
      regionCanvasEl.addEventListener('pointerup', finishRegionPointer);
      regionCanvasEl.addEventListener('pointercancel', () => { regionDrag = null; regionPending = null; regionPolyHover = null; if (currentFrame) drawSnapshot(currentFrame); });
      regionCanvasEl.addEventListener('click', e => {
        if (!regionMode || currentRegionTool() !== 'poly') return;
        const pt = regionCanvasPoint(e);
        if (regionPoly.length >= 3) {
          const first = regionPoly[0];
          if (Math.hypot(pt[0] - first[0], pt[1] - first[1]) <= 10) { finishPolygon(); return; }
        }
        if (regionPoly.length) {
          const last = regionPoly[regionPoly.length - 1];
          if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 3) return; // duplicate click from double-click
        }
        regionPoly.push(pt);
        regionPolyHover = pt;
        if (currentFrame) drawSnapshot(currentFrame);
      });
      regionCanvasEl.addEventListener('dblclick', e => {
        if (!regionMode || currentRegionTool() !== 'poly') return;
        e.preventDefault();
        finishPolygon();
      });
      window.addEventListener('keydown', e => {
        if (!document.body.contains(regionCanvasEl) || !regionMode) return;
        if (e.key === 'Escape') {
          regionPoly = []; regionPolyHover = null; regionDrag = null; regionPending = null;
          if (currentFrame) drawSnapshot(currentFrame);
        } else if (e.key === 'Enter' && currentRegionTool() === 'poly') {
          finishPolygon();
        }
      });
    }
    /* region comparison exports */
    const regionStatusEl = $('#regionStatus');
    function regionExportSpec() {
      if (!regions.length) { setStatus(regionStatusEl, 'Define one or more regions first.', 'error'); return null; }
      const ctx = currentRegionGroups();
      const plotType = ($('#regionPlotType') || {}).value === 'box' ? 'box' : 'violin';
      const { lines } = regionStatsLines(ctx.groups);
      const groups = ctx.groups.map(g => ({ label: g.label, color: g.color, values: g.values }));
      if (!groups.some(g => g.values.length)) { setStatus(regionStatusEl, 'No tumour-cell values to export for this measurement.', 'error'); return null; }
      const title = (meta.title || slug) + ' — ' + ctx.measureLabel + ' by region';
      return { ctx: ctx, groups: groups, lines: lines, plotType: plotType, title: title,
               opts: { plotType: plotType, title: title, statsLines: lines },
               filenameBase: sanitizeExportBase(slug) + '-regions-' + sanitizeExportBase(ctx.measureLabel) };
    }
    const csvBtn = $('#regionExportCsv');
    if (csvBtn) csvBtn.addEventListener('click', () => {
      if (!regions.length) { setStatus(regionStatusEl, 'Define one or more regions first.', 'error'); return; }
      const ctx = currentRegionGroups();
      const rows = [];
      ctx.groups.forEach(g => {
        const r = g.region;
        g.cells.forEach(c => {
          const v = regionTumourValue(c, ctx.measure);
          if (!Number.isFinite(v)) return;
          const cid = cellIdOf(c);
          const gen = num(c[3]);
          rows.push([r.label, currentK, fmt(steps[currentK], 3), cid === null ? '' : cid, Number.isFinite(gen) ? gen : '', ctx.measureLabel, v]);
        });
      });
      if (!rows.length) { setStatus(regionStatusEl, 'No tumour-cell values to export for this measurement.', 'error'); return; }
      const lines = ['region,frame_index,time_h,cell_id,generation,measurement,value'].concat(rows.map(r => r.map(csvEscape).join(',')));
      const filename = sanitizeExportBase(slug) + '-regions-' + sanitizeExportBase(ctx.measureLabel) + '.csv';
      downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), filename);
      setStatus(regionStatusEl, 'Exported CSV: ' + filename, 'success');
    });
    const pngBtn = $('#regionExportPng');
    if (pngBtn) pngBtn.addEventListener('click', async () => {
      const spec = regionExportSpec(); if (!spec) return;
      try {
        await exportRegionPlotPNG(spec.groups, spec.opts, spec.filenameBase);
        setStatus(regionStatusEl, 'Exported PNG: ' + spec.filenameBase + '.png', 'success');
      } catch (err) { setStatus(regionStatusEl, 'PNG export failed: ' + err.message, 'error'); }
    });
    const tiffBtn = $('#regionExportTiff');
    if (tiffBtn) tiffBtn.addEventListener('click', async () => {
      const spec = regionExportSpec(); if (!spec) return;
      try {
        await exportRegionPlotTIFF(spec.groups, spec.opts, spec.filenameBase);
        setStatus(regionStatusEl, 'Exported TIFF: ' + spec.filenameBase + '.tiff', 'success');
      } catch (err) { setStatus(regionStatusEl, 'TIFF export failed: ' + err.message, 'error'); }
    });
    const svgBtn = $('#regionExportSvg');
    if (svgBtn) svgBtn.addEventListener('click', () => {
      const spec = regionExportSpec(); if (!spec) return;
      try {
        const geom = regionExportGeometry(spec.groups, spec.opts);
        downloadBlob(regionGeometryToSVG(geom), spec.filenameBase + '.svg');
        setStatus(regionStatusEl, 'Exported SVG: ' + spec.filenameBase + '.svg', 'success');
      } catch (err) { setStatus(regionStatusEl, 'SVG export failed: ' + err.message, 'error'); }
    });
    updateRegionModeUI();
    renderRegionComparison();
  })();
  ccUI = startCellCycleSection({
    getRegions: () => regions,
    getRegionSpec: id => { const r = regions.find(x => String(x.id) === String(id)); return r && r.spec ? r.spec : null; }
  });
  attachDragRotate($('#snapCanvas'), playerRot, () => playerIs3D && !regionMode, () => { if (currentFrame) drawSnapshot(currentFrame); });
  loadFrame(0).then(ok => {
    if (ok && playerGenToken === playerRenderGeneration) prefetchRange(1, Math.min(14, steps.length - 1));
  });
}

/* ---------- 4. Compare ---------- */
/* Distinct categorical palette for compare charts (Okabe-Ito + Tableau + extra hues), cycled as needed. */
const CMP_PALETTE = [
  '#000000', '#E69F00', '#56B4E9', '#009E73', '#F0E442', '#0072B2', '#D55E00', '#CC79A7',
  '#4E79A7', '#F28E2B', '#E15759', '#76B7B2', '#59A14F', '#EDC948', '#B07AA1', '#FF9DA7',
  '#9C755F', '#BAB0AC', '#66C2A5', '#FC8D62', '#8DA0CB', '#E78AC3', '#A6D854', '#FFD92F',
  '#E5C494', '#B3B3B3', '#1B9E77', '#D95F02', '#7570B3', '#E7298A', '#66A61E', '#E6AB02',
  '#A6761D', '#666666', '#3288BD', '#386CB0'
];
let cmpResultsCache = null;
let cmpResultsPromise = null;
async function loadCompareResultsOnce() {
  if (cmpResultsCache) return cmpResultsCache;
  if (!cmpResultsPromise) {
    cmpResultsPromise = fetchJSON('/api/results').then(data => {
      cmpResultsCache = Array.isArray(data) ? data : [];
      return cmpResultsCache;
    }).catch(err => { cmpResultsPromise = null; throw err; });
  }
  return cmpResultsPromise;
}
function replicateCount(m) {
  const n = Number(m && m.replicates);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
}
function replicateText(m, short) {
  const n = replicateCount(m);
  if (n <= 1) return short ? '1 (single)' : '1 (single replicate)';
  const seeds = Array.isArray(m && m.replicate_seeds) ? m.replicate_seeds.filter(x => x !== null && x !== undefined && x !== '') : [];
  if (!short && seeds.length) {
    const ss = seeds.map(String);
    return n + ' replicates (seeds ' + ss[0] + (ss.length > 1 ? '–' + ss[ss.length - 1] : '') + ')';
  }
  return n + (short ? ' reps' : ' replicates');
}
function cmpRunLabel(m) {
  if (!m) return '';
  return String(m.condition || m.treatment || m.title || m.slug || '');
}
function cmpCompareRuns(a, b) {
  const la = cmpRunLabel(a), lb = cmpRunLabel(b);
  if (la < lb) return -1;
  if (la > lb) return 1;
  const sa = String((a && a.slug) || ''), sb = String((b && b.slug) || '');
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}
function cmpIsScreened(m) {
  if (!m) return false;
  const v = m.screened;
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === '1';
  }
  return false;
}
function cmpSlugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function cmpSourceBasename(source) {
  const raw = String(source || '').split(/[\\/]/).pop() || '';
  return raw.replace(/\.[^.]*$/, '');
}
function cmpDivCvSuffix(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  if (n === 0) return '0';
  let s = String(n);
  if (/e/i.test(s)) s = n.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
  if (Math.abs(n) < 1 && s.indexOf('0.') === 0) return s.slice(2).replace(/0+$/, '') || '0';
  if (Math.abs(n) < 1 && s.indexOf('-0.') === 0) return '-' + s.slice(3).replace(/0+$/, '');
  return s.replace('.', '').replace(/0+$/, '') || '0';
}
function cmpModeDivCV(members) {
  const counts = new Map();
  const order = [];
  (members || []).forEach(m => {
    const n = Number(m && m.divCV);
    if (!Number.isFinite(n)) return;
    const key = String(n);
    if (!counts.has(key)) { counts.set(key, { value: n, count: 0 }); order.push(key); }
    counts.get(key).count += 1;
  });
  let best = null;
  order.forEach(key => {
    const item = counts.get(key);
    if (!best || item.count > best.count) best = item;
  });
  return best ? best.value : null;
}
function cmpBuildSets(results) {
  const all = Array.isArray(results) ? results : [];
  const bulkSets = [];
  const bulkBySource = new Map();
  all.forEach(m => {
    if (!m || String(m.kind || '').toLowerCase() !== 'bulk') return;
    const source = String(m.source || '');
    if (!source) return;
    if (!bulkBySource.has(source)) bulkBySource.set(source, []);
    bulkBySource.get(source).push(m);
  });
  const usedBulkIds = new Set();
  Array.from(bulkBySource.entries()).forEach(([source, membersRaw]) => {
    if (!membersRaw || membersRaw.length < 2) return;
    const members = membersRaw.slice().sort(cmpCompareRuns);
    const base = cmpSourceBasename(source);
    let id = 'bulk:' + (cmpSlugify(base) || 'bulk');
    if (usedBulkIds.has(id)) {
      let suffix = 2;
      while (usedBulkIds.has(id + '-' + suffix)) suffix += 1;
      id = id + '-' + suffix;
    }
    usedBulkIds.add(id);
    let parenthetical = '';
    for (let i = 0; i < members.length; i++) {
      const match = String(members[i].title || '').match(/[—–-]\s*bulk\s*\(([^)]+)\)/i);
      if (match) { parenthetical = match[1].trim(); break; }
    }
    let shortLabel = '';
    if (parenthetical) {
      const parts = parenthetical.split(',').map(part => part.trim()).filter(Boolean);
      if (parts.length >= 2) shortLabel = parts[0] + ' (' + parts.slice(1).join(', ') + ')';
      else shortLabel = parts[0] || parenthetical;
    } else {
      shortLabel = base || id;
    }
    const label = 'Bulk · ' + shortLabel;
    const screenedCount = members.filter(cmpIsScreened).length;
    let screened = members.length > 0 && screenedCount === members.length;
    if (!screened && members.length && screenedCount * 2 >= members.length &&
        /screened/i.test(String(source) + ' ' + members.map(m => String(m.slug || '')).join(' '))) {
      screened = true;
    }
    const altSlug = cmpSlugify(String(source).split(/[\\/]/).pop() || '');
    bulkSets.push({
      id, type: 'bulk', kind: 'bulk', members,
      slugs: members.map(m => String(m.slug || '')).filter(Boolean),
      label, shortLabel, titleLabel: shortLabel, screened,
      divCV: cmpModeDivCV(members), timing: null,
      altIds: (altSlug && altSlug !== cmpSlugify(base)) ? ['bulk:' + altSlug] : []
    });
  });
  bulkSets.sort((a, b) => (a.label < b.label ? -1 : (a.label > b.label ? 1 : 0)));

  const spatialSets = [];
  const spatialDefs = [
    { id: 'spatial-throughout-screened', screened: true, start: 0, labelBase: 'throughout treatments 72h', requireSource: true },
    { id: 'spatial-throughout', screened: false, start: 0, labelBase: 'throughout treatments 72h', requireSource: true },
    { id: 'spatial-delayed-screened', screened: true, start: 144, labelBase: 'delayed treatments from 144h', requireSource: false },
    { id: 'spatial-delayed', screened: false, start: 144, labelBase: 'delayed treatments from 144h', requireSource: false }
  ];
  spatialDefs.forEach(def => {
    const members = all.filter(m => {
      if (!m || String(m.kind || '').toLowerCase() !== 'spatial') return false;
      if (cmpIsScreened(m) !== def.screened) return false;
      if (Number(m.treatment_start_h) !== def.start) return false;
      if (def.requireSource) {
        const src = String(m.source || '');
        if (src.indexOf('__') === -1) return false;
        if (src.toLowerCase().indexOf('delayed') !== -1) return false;
      }
      return true;
    }).sort(cmpCompareRuns);
    if (members.length < 2) return;
    const shortLabel = def.labelBase + (def.screened ? ' (screened)' : '');
    spatialSets.push({
      id: def.id, type: 'spatial', kind: 'spatial', members,
      slugs: members.map(m => String(m.slug || '')).filter(Boolean),
      label: 'Spatial · ' + shortLabel, shortLabel, titleLabel: shortLabel,
      screened: def.screened, divCV: cmpModeDivCV(members),
      timing: def.start === 0 ? 'throughout' : 'delayed'
    });
  });
  const conditionSets = [];
  const byConditionGroup = new Map();
  all.forEach(m => {
    if (!m) return;
    const gid = String(m.run_group || '').trim();
    if (!gid) return;
    if (!byConditionGroup.has(gid)) byConditionGroup.set(gid, []);
    byConditionGroup.get(gid).push(m);
  });
  byConditionGroup.forEach((membersRaw, gid) => {
    if (!membersRaw || membersRaw.length < 2) return;
    const members = membersRaw.slice().sort(cmpCompareRuns);
    const base = String(members[0].group_title || members[0].job_id || gid);
    const id = 'conditions:' + gid;
    conditionSets.push({
      id, type: 'conditions', kind: members[0].kind || '', members,
      slugs: members.map(m => String(m.slug || '')).filter(Boolean),
      label: 'Conditions · ' + base, shortLabel: base, titleLabel: base,
      screened: members.length > 0 && members.every(cmpIsScreened),
      divCV: cmpModeDivCV(members), timing: null, altIds: []
    });
  });
  conditionSets.sort((a, b) => (a.label < b.label ? -1 : (a.label > b.label ? 1 : 0)));
  return conditionSets.concat(bulkSets, spatialSets);
}
async function renderCompare(app, query) {
  const q = query || new URLSearchParams();
  const runsParam = q.get('runs') || q.get('run') || '';
  const urlSlugs = runsParam.split(',').map(s => s.trim()).filter(Boolean);
  const urlSet = String(q.get('set') || '').trim();
  const urlVar = String(q.get('var') || '').trim();
  const logParam = String(q.get('log') || '');
  const normParam = String(q.get('norm') || '');
  const treatParam = String(q.get('treat') || '');
  const wantLog = logParam === '1' || logParam.toLowerCase() === 'true';
  const wantNorm = normParam === '1' || normParam.toLowerCase() === 'true';
  const wantTreat = treatParam === '1' || treatParam.toLowerCase() === 'true';
  const foldParam = String(q.get('fold') || '');
  const errParam = String(q.get('err') || '');
  const steadyParam = String(q.get('steady') || '');
  const wantFold = foldParam === '1' || foldParam.toLowerCase() === 'true';
  const wantErrCell = errParam === 'cell';
  const wantSteady = !(steadyParam === '0' || steadyParam.toLowerCase() === 'false');
  const EMPTY_PROMPT = 'No runs selected. Pick a whole set above or use the filters to tick runs, then press “Plot selected”. You can also go to Previous results, tick “select for compare” on at least two runs, then press “Compare selected”.';

  app.innerHTML =
    '<div class="page-head"><h1>Compare runs</h1><p class="subtitle">Overlay time series from many runs — pick a whole set or filter runs below.</p></div>' +
    '<div id="cmpStatus" class="status-box" style="display:none"></div>' +
    '<section class="card"><h2>Choose runs</h2>' +
      '<div class="toolbar cmp-set-row"><label class="field grow" for="cmpSet"><span class="lbl">Load whole set</span><select id="cmpSet"><option value="">Load whole set…</option></select></label></div>' +
      '<div class="toolbar cmp-filters">' +
        '<label class="field" for="cmpKind"><span class="lbl">Kind</span><select id="cmpKind"><option value="">Any</option><option value="bulk">Bulk</option><option value="spatial">Spatial</option></select></label>' +
        '<label class="field" for="cmpDivCV"><span class="lbl">divCV</span><select id="cmpDivCV"><option value="">Any</option><option value="0">0</option><option value="0.072">0.072</option></select></label>' +
        '<label class="field" for="cmpScreened"><span class="lbl">Screened</span><select id="cmpScreened"><option value="">Any</option><option value="yes">Yes</option><option value="no">No</option></select></label>' +
        '<label class="field" for="cmpTreatment"><span class="lbl">Treatment</span><select id="cmpTreatment"><option value="">Any</option></select></label>' +
        '<label class="field grow" for="cmpSearch"><span class="lbl">Search</span><input type="search" id="cmpSearch" placeholder="Title, slug, condition, treatment, source…"></label>' +
      '</div>' +
      '<div class="cmp-match-head"><p id="cmpMatchCount" class="muted cmp-match-count">0 matching runs</p><div class="cmp-match-actions"><button type="button" id="cmpMatchSelectAll" class="small">Select all matching</button><button type="button" id="cmpMatchDeselectAll" class="small">Deselect all</button></div></div>' +
      '<div id="cmpMatchList" class="cmp-match-list"><p class="muted">Loading runs…</p></div>' +
      '<div class="btn-row"><button type="button" id="cmpPlot" class="primary">Plot selected (0)</button><button type="button" id="cmpClear">Clear</button><span class="chart-note" style="margin-top:0">Tick runs, then plot. At most 120 runs at once.</span></div>' +
    '</section>' +
    '<section class="card">' +
      '<div class="toolbar cmp-controls">' +
        '<label class="field" for="cmpVar"><span class="lbl">Variable</span><input type="text" id="cmpVar" list="cmpVarOptions" autocomplete="off" spellcheck="false" placeholder="Type to search, e.g. RelA" aria-label="Variable (autocomplete)" style="min-width:260px"><datalist id="cmpVarOptions"></datalist></label>' +
        '<label class="inline-check" style="padding-bottom:8px"><input type="checkbox" id="cmpLog"> Log scale (y)</label>' +
        '<label class="inline-check hidden-section" id="cmpSteadyToggleWrap" title="Show or hide the absolute steady-state (t=0) box plots on the left"><input type="checkbox" id="cmpSteadyToggle" checked> Steady State</label>' +
        '<label class="field" title="Plot absolute values or fold change relative to t=0"><span class="lbl">Values</span><select id="cmpValueMode"><option value="absolute">Absolute values</option><option value="fold">Fold change from t=0</option></select></label>' +
        '<label class="inline-check" style="padding-bottom:8px"><input type="checkbox" id="cmpNorm"> Per 100 founders</label>' +
        '<label class="field hidden-section" id="cmpErrWrap" title="Choose replicate SD bands or individual-cell SD bands where available"><span class="lbl">Error region</span><select id="cmpErrMode"><option value="replicate">Replicates</option><option value="cell">Cells</option></select></label>' +
        '<label class="inline-check" style="padding-bottom:8px" title="Overlay treatment start times as dashed vertical lines"><input type="checkbox" id="cmpTreatLine"> Treatment start</label>' +
        '<button type="button" id="cmpJumpCC">Cell-cycle phase line graphs</button>' +
        '<button type="button" id="cmpShare">Copy share link</button>' +
        '<button type="button" id="cmpExportCsv">Export data (CSV)</button>' +
        '<span class="export-label">Export plot:</span>' +
        '<button type="button" id="cmpExportPng">PNG</button><button type="button" id="cmpExportTiff">TIFF</button><button type="button" id="cmpExportSvg">SVG</button>' +
      '</div>' +
      '<h2 id="cmpTitle" class="cmp-title">Cell number — selected runs (0)</h2>' +
      '<div id="cmpEmpty" class="cmp-empty">No runs plotted yet. Pick a set from “Load whole set” above or use the filters to tick runs, then press “Plot selected”.</div>' +
      '<div class="cmp-chart-row">' +
        '<button type="button" class="steady-tray-tab hidden-section" id="cmpSteadyTab" aria-expanded="true" aria-controls="cmpSteadyPanel" title="Show or hide steady-state box plots"><span class="steady-tray-arrow" id="cmpSteadyTabArrow">◀</span><span class="steady-tray-label">Steady State</span></button>' +
        '<aside class="steady-panel cmp-steady-panel hidden-section" id="cmpSteadyPanel" aria-label="Absolute steady-state concentration box plots">' +
          '<div class="steady-head"><span class="steady-title" id="cmpSteadyTitle">Steady State</span></div>' +
          '<canvas id="cmpSteadyChart" class="steady-chart" width="220" height="440" role="img" aria-label="Absolute steady-state box plots"></canvas>' +
          '<div class="chart-note" id="cmpSteadyNote"></div>' +
        '</aside>' +
        '<canvas id="cmpChart" class="main-chart compare-chart cmp-chart" width="1100" height="520" role="img" aria-label="Compare runs time-course plot"></canvas>' +
        '<div id="cmpLegend" class="cmp-legend-panel"><div class="cmp-legend-head"><div id="cmpLegendTitle" class="cmp-legend-title">run</div><div class="cmp-legend-actions"><button type="button" id="cmpLegendSelectAll" class="small" disabled>Select all</button><button type="button" id="cmpLegendDeselectAll" class="small" disabled>Deselect all</button><label class="cmp-gen-show" title="Overlay per-generation counts on the cell-number curves (generation 1 = line colour, each generation lighter towards white, semi-transparent)"><span>Show generation</span><select id="cmpGenShow"><option value="off">Off</option><option value="all">All generations</option></select></label></div></div><div id="cmpLegendEntries" class="cmp-legend-entries"></div></div>' +
      '</div>' +
      '<div class="chart-note">Move the mouse over the chart to read values at the nearest time. Click a legend entry to show or hide a curve.</div>' +
      '<div id="cmpReadout" class="readout-box cmp-readout">Hover over the chart to see values.</div>' +
    '</section>' +
    '<section class="card hidden-section" id="cmpCellCycleCard"><h2>Cell cycle comparison <span class="muted" style="font-size:13px;font-weight:400">phase line graphs and durations by Get_CC_transitions switching points</span></h2>' +
      '<div class="toolbar cc-controls">' +
        '<div class="field cc-timeframe-field"><span class="lbl">Timeframe (h)</span><div class="cc-time-inputs"><input type="number" id="cmpCCTimeFrom" step="any" placeholder="start" aria-label="Compare cell-cycle timeframe start"><span>–</span><input type="number" id="cmpCCTimeTo" step="any" placeholder="end" aria-label="Compare cell-cycle timeframe end"></div></div>' +
        '<button type="button" class="small" id="cmpCCApply">Apply</button>' +
        '<label class="field cc-inline-field"><span class="lbl">Total cycle plot</span><select id="cmpCCPlotType"><option value="violin" selected>Violin plots</option><option value="box">Box plots</option></select></label>' +
        '<button type="button" class="small" id="cmpCCExportCsv">Export data (CSV)</button>' +
      '</div>' +
      '<div id="cmpCCStatus" class="status-box" style="display:none"></div>' +
      '<div id="cmpCCBody" class="hidden-section">' +
        '<div id="cmpCCSummary"></div>' +
        '<div class="cc-grid">' +
          '<div class="card cc-chart-card"><div class="aa-head"><h3>Phase split by run</h3></div><canvas id="cmpCCStackCanvas" class="main-chart" style="width:100%;height:360px"></canvas></div>' +
          '<div class="card cc-chart-card"><div class="aa-head"><h3>Total cell-cycle time by run</h3></div><canvas id="cmpCCPhaseCanvas" class="main-chart" style="width:100%;height:390px"></canvas></div>' +
        '</div>' +
        '<div class="card cc-chart-card" id="cmpCCMarkerCard"><div class="aa-head"><h3>Cell-cycle phase line graphs — average cell trajectories overlaid by run (reference = first run, mean ± SD)</h3><div class="aa-actions">' +
          '<label class="inline-check" style="padding-bottom:0"><input type="checkbox" id="cmpCCMarkerSd"> ± SD bands</label>' +
          '<button type="button" class="small" data-cmp-marker-export="csv">CSV</button>' +
          '<button type="button" class="small" data-cmp-marker-export="png">PNG</button>' +
          '<button type="button" class="small" data-cmp-marker-export="tiff">TIFF</button>' +
          '<button type="button" class="small" data-cmp-marker-export="svg">SVG</button></div></div>' +
          '<canvas id="cmpCCMarkerCanvas" class="main-chart" style="width:100%;height:430px"></canvas>' +
          '<div id="cmpCCMarkerLegend" class="legend-row"></div><div id="cmpCCMarkerNote" class="chart-note"></div></div>' +
        '<div id="cmpCCNote" class="chart-note"></div>' +
      '</div>' +
    '</section>' +
    '<details class="card result-tray" id="cmpLineageCard" open>' +
      '<summary class="result-tray-summary"><h2>Lineage tree</h2><span id="cmpLineageReason" class="result-tray-reason hidden-section"></span></summary>' +
      '<div class="result-tray-body" id="cmpLineageBody">' +
      '<div class="toolbar"><label class="field"><span class="lbl">Run</span><select id="cmpLineageRun"><option value="">No runs plotted</option></select></label>' +
      '<label class="field"><span class="lbl">Founder lineage</span><select id="cmpLineageFounder"><option value="all">All founders</option></select></label>' +
      '<label class="field lineno-height-field" title="Plot height in pixels (or drag the handle in the bottom-right corner of the tree)"><span class="lbl">Tree height (px)</span><input type="number" id="cmpLineageHeight" min="200" max="1600" step="20" value="460"></label>' +
      '<label class="field cc-inline-field"><span class="lbl">Generation colours</span><select id="cmpLineagePalette" class="gen-palette-select" title="Colour palette/gradient for generation colouring"></select></label>' +
      '<button type="button" id="cmpLineageResetView" class="small" title="Reset zoom and pan to show the full tree">Reset zoom</button>' +
      '<button type="button" id="cmpLineageExportCsv">Export data (CSV)</button>' +
      '<span class="export-label">Export plot:</span>' +
      '<button type="button" id="cmpLineageExportPng">PNG</button><button type="button" id="cmpLineageExportTiff">TIFF</button><button type="button" id="cmpLineageExportSvg">SVG</button></div>' +
      '<div id="cmpLineageStatus" class="status-box" style="display:none"></div>' +
      '<div id="cmpLineageInfo" class="chart-note"></div>' +
      '<div class="lineage-resize-wrap"><canvas id="cmpLineageChart" class="main-chart lineage-chart" width="1100" height="460" role="img" aria-label="Compare runs lineage tree"></canvas>' +
        '<div id="cmpLineageResizeHandle" class="lineage-resize-handle" role="separator" aria-label="Drag to resize lineage tree height" title="Drag to resize height (double-click resets)"></div></div>' +
      '<div id="cmpLineageLegend" class="gradient-legend"><div class="gradient-bar"></div><div class="gradient-labels"><span id="cmpLineageGenMin">generation min</span><span id="cmpLineageGenMax">generation max</span></div></div>' +
      '</div></details>';

  const cmpJumpCCBtn = $('#cmpJumpCC');
  if (cmpJumpCCBtn) cmpJumpCCBtn.addEventListener('click', () => {
    const markerEl = document.querySelector('#cmpCCMarkerCard');
    const cardEl = document.querySelector('#cmpCellCycleCard');
    const target = (markerEl && markerEl.offsetParent !== null) ? markerEl : cardEl;
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  const statusEl = $('#cmpStatus');
  const readoutEl = $('#cmpReadout');
  const canvasEl = $('#cmpChart');
  const varSel = $('#cmpVar');
  const cmpVarOptionsEl = $('#cmpVarOptions');
  const cmpValueModeEl = $('#cmpValueMode');
  const cmpSteadyToggle = $('#cmpSteadyToggle');
  const cmpSteadyToggleWrap = $('#cmpSteadyToggleWrap');
  const cmpSteadyTab = $('#cmpSteadyTab');
  const cmpSteadyTabArrow = $('#cmpSteadyTabArrow');
  const cmpSteadyPanel = $('#cmpSteadyPanel');
  const cmpSteadyCanvas = $('#cmpSteadyChart');
  const cmpSteadyNote = $('#cmpSteadyNote');
  const logEl = $('#cmpLog');
  const normEl = $('#cmpNorm');
  const cmpTreatLineEl = $('#cmpTreatLine');
  if (cmpTreatLineEl) cmpTreatLineEl.checked = wantTreat;
  if (cmpValueModeEl) cmpValueModeEl.value = wantFold ? 'fold' : 'absolute';
  if (cmpSteadyToggle) cmpSteadyToggle.checked = wantSteady;
  const cmpErrModeEl = $('#cmpErrMode');
  const cmpErrWrap = $('#cmpErrWrap');
  if (cmpErrModeEl) {
    if (wantErrCell) cmpErrModeEl.value = 'cell';
    cmpErrModeEl.addEventListener('change', () => redrawOnly());
  }
  const setSel = $('#cmpSet');
  const kindEl = $('#cmpKind');
  const divCVEl = $('#cmpDivCV');
  const screenedEl = $('#cmpScreened');
  const treatmentEl = $('#cmpTreatment');
  const searchEl = $('#cmpSearch');
  const matchCountEl = $('#cmpMatchCount');
  const matchListEl = $('#cmpMatchList');
  const plotBtn = $('#cmpPlot');
  const clearBtn = $('#cmpClear');
  const shareBtn = $('#cmpShare');
  const cmpMatchSelectAllBtn = $('#cmpMatchSelectAll');
  const cmpMatchDeselectAllBtn = $('#cmpMatchDeselectAll');
  const cmpLegendSelectAllBtn = $('#cmpLegendSelectAll');
  const cmpLegendDeselectAllBtn = $('#cmpLegendDeselectAll');
  const genShowSel = $('#cmpGenShow');
  const compareLineageBySlug = new Map();
  const cmpExportCsvBtn = $('#cmpExportCsv');
  const cmpExportPngBtn = $('#cmpExportPng');
  const cmpExportTiffBtn = $('#cmpExportTiff');
  const cmpExportSvgBtn = $('#cmpExportSvg');
  const titleEl = $('#cmpTitle');
  const emptyEl = $('#cmpEmpty');
  const legendEntriesEl = $('#cmpLegendEntries');
  /* lineage tree card: pick one of the plotted runs */
  const cmpLineageRunSel = $('#cmpLineageRun');
  const cmpLineageUI = wireLineageUI({
    canvasSel: '#cmpLineageChart', founderSel: '#cmpLineageFounder', infoSel: '#cmpLineageInfo',
    heightSel: '#cmpLineageHeight', handleSel: '#cmpLineageResizeHandle',
    paletteSel: '#cmpLineagePalette', resetViewSel: '#cmpLineageResetView',
    legendSel: '#cmpLineageLegend', minSel: '#cmpLineageGenMin', maxSel: '#cmpLineageGenMax',
    statusSel: '#cmpLineageStatus', csvSel: '#cmpLineageExportCsv', pngSel: '#cmpLineageExportPng',
    tiffSel: '#cmpLineageExportTiff', svgSel: '#cmpLineageExportSvg',
    getTitle: () => {
      const s = seriesRaw.find(x => x.slug === (cmpLineageRunSel ? cmpLineageRunSel.value : ''));
      return s ? (s.title || s.label || s.slug) : (cmpLineageRunSel ? cmpLineageRunSel.value : '');
    }
  });
  let cmpLineageLoadedSlug = null;
  function compareRunLineageCapability(s) {
    const meta = s && resultsBySlug.get(String(s.slug));
    if (!meta) return { cc: true, apop: true, known: false };
    const cc = (meta.has_cellcycle === undefined || meta.has_cellcycle === null) ? true : !!meta.has_cellcycle;
    const apop = (meta.has_apoptosis === undefined || meta.has_apoptosis === null) ? true : !!meta.has_apoptosis;
    return { cc, apop, known: true };
  }
  function compareLineageEligibility() {
    const eligible = [];
    let allNoCC = true, allNoApop = true;
    (seriesRaw || []).forEach(s => {
      const cap = compareRunLineageCapability(s);
      if (cap.known) {
        if (cap.cc) allNoCC = false;
        if (cap.apop) allNoApop = false;
      } else {
        allNoCC = false; allNoApop = false;
      }
      if (cap.cc && cap.apop) eligible.push(s);
    });
    let reason = '';
    if (seriesRaw.length && !eligible.length) {
      const multi = seriesRaw.length > 1;
      if (allNoCC && allNoApop) {
        reason = 'Not available — ' + (multi ? 'these models have' : 'this model has') + ' no cell cycle or apoptosis module.';
      } else if (allNoCC) {
        reason = 'Not available — ' + (multi ? 'these models do not include' : 'this model has no') + ' cell cycle module (lineage tree requires both cell cycle and apoptosis).';
      } else if (allNoApop) {
        reason = 'Not available — ' + (multi ? 'these models do not include' : 'this model has no') + ' apoptosis module (lineage tree requires both cell cycle and apoptosis).';
      } else {
        reason = 'Not available — lineage tree requires models that include both cell cycle and apoptosis modules.';
      }
    }
    return { eligible, reason };
  }
  function syncCompareLineage() {
    if (!cmpLineageRunSel) return;
    const prev = cmpLineageRunSel.value;
    if (!seriesRaw.length) {
      cmpLineageRunSel.innerHTML = '<option value="">No runs plotted</option>';
      cmpLineageRunSel.value = '';
      if (cmpLineageLoadedSlug !== '') { cmpLineageLoadedSlug = ''; cmpLineageUI.load(''); }
      setResultTrayUnavailable('#cmpLineageCard', '#cmpLineageBody', '#cmpLineageReason',
        'Select at least one run to load its lineage tree.');
      return;
    }
    const elig = compareLineageEligibility();
    const runs = elig.eligible;
    if (!runs.length) {
      cmpLineageRunSel.innerHTML = '<option value="">No eligible runs</option>';
      cmpLineageRunSel.value = '';
      if (cmpLineageLoadedSlug !== '') { cmpLineageLoadedSlug = ''; cmpLineageUI.load(''); }
      setResultTrayUnavailable('#cmpLineageCard', '#cmpLineageBody', '#cmpLineageReason',
        elig.reason || 'Not available — lineage tree requires models that include both cell cycle and apoptosis modules.');
      return;
    }
    setResultTrayAvailable('#cmpLineageCard', '#cmpLineageBody', '#cmpLineageReason');
    cmpLineageRunSel.innerHTML = runs.map(s =>
      '<option value="' + esc(s.slug) + '">' + esc((s.label || s.condition || s.title || s.slug) + ' — ' + s.slug) + '</option>').join('');
    if (runs.some(s => s.slug === prev)) cmpLineageRunSel.value = prev;
    if (cmpLineageRunSel.value !== cmpLineageLoadedSlug) {
      cmpLineageLoadedSlug = cmpLineageRunSel.value;
      cmpLineageUI.load(cmpLineageLoadedSlug);
    }
  }
  if (cmpLineageRunSel) cmpLineageRunSel.addEventListener('change', () => {
    cmpLineageLoadedSlug = cmpLineageRunSel.value;
    cmpLineageUI.load(cmpLineageLoadedSlug);
  });
  let cmpCCLastKey = '';
  function syncCompareCellCycle() {
    if (!window.updateCompareCellCycle) return;
    const runs = seriesRaw.map(s => ({ slug: s.slug, label: s.label || s.condition || s.title || s.slug }));
    const key = runs.map(r => r.slug).join(',');
    if (key === cmpCCLastKey) return;
    cmpCCLastKey = key;
    Promise.resolve(window.updateCompareCellCycle({ runs: runs })).catch(() => {});
  }
  /* generation overlay curves: load lineage for plotted runs on demand */
  let genLoadSeq = 0;
  function updateCompareGenOptions(maxGen) {
    if (!genShowSel) return;
    const prev = genShowSel.value || 'off';
    const curMax = Math.max(Number(maxGen || 0), Number(genShowSel.getAttribute('data-max') || 0));
    if (curMax > 0) genShowSel.setAttribute('data-max', String(curMax));
    let html = '<option value="off">Off</option><option value="all">All generations</option>';
    for (let g = 1; g <= curMax; g++) html += '<option value="g' + g + '">Generation ' + g + '</option>';
    genShowSel.innerHTML = html;
    genShowSel.value = Array.from(genShowSel.options).some(o => o.value === prev) ? prev : (prev === 'all' ? 'all' : 'off');
  }
  async function ensureCompareLineages() {
    if (!genShowSel || genShowSel.value === 'off') return;
    if (!seriesRaw.length) return;
    const eligible = compareLineageEligibility().eligible;
    if (!eligible.length) return;
    const seq = ++genLoadSeq;
    let maxG = 0;
    await Promise.all(eligible.map(async s => {
      if (compareLineageBySlug.has(s.slug)) {
        const d0 = compareLineageBySlug.get(s.slug);
        if (d0) maxG = Math.max(maxG, d0.max_gen || 0);
        return;
      }
      try {
        const d = await fetchLineage(s.slug);
        compareLineageBySlug.set(s.slug, d || null);
        if (d) maxG = Math.max(maxG, d.max_gen || 0);
      } catch (e) { compareLineageBySlug.set(s.slug, null); }
    }));
    if (seq !== genLoadSeq) return;
    updateCompareGenOptions(maxG);
    drawCompare(null);
  }
  logEl.checked = wantLog;
  normEl.checked = wantNorm;

  let resultsAll = [];
  const resultsBySlug = new Map();
  let sets = [];
  let setsById = new Map();
  let activeSlugs = [];
  let activeSetId = '';
  let seriesRaw = [];
  const hiddenSlugs = new Set();
  const compareCache = new Map();
  let fetchSeq = 0;
  let varTimer = null;
  let hoverPoints = [];
  let cmpVarVars = [];

  function cmpVarHasSd(v) {
    const m = /^mean_(.+)$/.exec(String(v || ''));
    const candidates = [];
    if (m) candidates.push('sd_' + m[1]);
    candidates.push('sd_' + String(v || ''), 'rep_sd_' + String(v || ''));
    return activeSlugs.some(slug => {
      const meta = resultsBySlug.get(slug);
      const sv = meta && Array.isArray(meta.series_vars) ? meta.series_vars.map(String) : [];
      return candidates.some(c => c && sv.indexOf(c) !== -1);
    });
  }
  function cmpVarFriendly(v) { return seriesFriendlyLabel(v, cmpVarHasSd(v)); }
  function cmpFoldMode() { return !!(cmpValueModeEl && cmpValueModeEl.value === 'fold'); }
  function cmpCurrentVar() {
    const text = varSel ? String(varSel.value || '') : '';
    const r = resolveSeriesVarName(text, cmpVarVars, null);
    if (r) return r;
    const fallback = text.trim() || urlVar || '';
    if (fallback && !/^(rep_sd_|sd_)/.test(fallback)) return fallback;
    return defaultSeriesVariable(cmpVarVars) || 'mean_RelAnp50n';
  }
  function syncCmpVarInput(canonical) {
    if (!varSel) return;
    const rawText = String(varSel.value || '').trim();
    const r = resolveSeriesVarName(rawText, cmpVarVars, null);
    if (!r) {
      if (canonical && statusEl) setStatus(statusEl, 'Variable “' + rawText + '” is not available for the selected runs.', 'error');
      return;
    }
    if (canonical) varSel.value = cmpVarFriendly(r);
    updateTitle();
    updateHash();
    if (varTimer) clearTimeout(varTimer);
    varTimer = setTimeout(() => {
      varTimer = null;
      if (activeSlugs.length) fetchAndDraw({ resetHidden: false });
    }, 200);
  }

  function getActiveSet() { return activeSetId ? (setsById.get(activeSetId) || null) : null; }
  function sameSlugSet(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    const bs = new Set(b);
    return a.every(slug => bs.has(slug));
  }
  function inferSetId(slugs) {
    const found = sets.find(s => sameSlugSet(s.slugs, slugs));
    return found ? found.id : '';
  }
  function resolveSetId(id) {
    if (!id) return '';
    if (setsById.has(id)) return id;
    const found = sets.find(s => (s.altIds || []).indexOf(id) !== -1);
    return found ? found.id : '';
  }
  function updateTitle() {
    if (!titleEl) return;
    const v = cmpCurrentVar();
    const set = getActiveSet();
    const n = activeSlugs.length;
    let title = '';
    if (v === 'n_tumour') {
      if (set && set.type === 'spatial') {
        title = 'Cell number — ' + (set.titleLabel || set.label || (n + ' runs'));
      } else if (set && set.type === 'bulk') {
        let suffix = '';
        if (set.divCV !== null && set.divCV !== undefined && Number.isFinite(Number(set.divCV))) {
          suffix = ' (divcv' + cmpDivCvSuffix(set.divCV) + (set.screened ? ', screened' : '') + ')';
        } else if (set.screened) {
          suffix = ' (screened)';
        }
        title = 'Cell number — all conditions' + suffix;
      } else if (set && set.type === 'conditions') {
        title = 'Cell number — conditions · ' + (set.shortLabel || set.label || (n + ' runs'));
      } else {
        title = 'Cell number — selected runs (' + n + ')';
      }
    } else {
      title = seriesFriendlyLabel(v, cmpVarHasSd(v)) + (cmpFoldMode() ? ' (fold change from t=0)' : '') + ' — ' + (set ? (set.label || set.titleLabel || (n + ' runs')) : (n + ' runs'));
    }
    titleEl.textContent = title;
  }
  function updateHash() {
    const v = cmpCurrentVar();
    const parts = [];
    if (activeSlugs.length && activeSlugs.length <= 120) parts.push('runs=' + activeSlugs.map(enc).join(','));
    if (activeSetId) parts.push('set=' + enc(activeSetId).replace(/%3A/g, ':'));
    if (v && v !== 'n_tumour') parts.push('var=' + enc(v));
    if (logEl.checked) parts.push('log=1');
    if (normEl.checked) parts.push('norm=1');
    if (cmpTreatLineEl && cmpTreatLineEl.checked) parts.push('treat=1');
    if (cmpValueModeEl && cmpValueModeEl.value === 'fold') parts.push('fold=1');
    if (cmpErrModeEl && cmpErrModeEl.value === 'cell') parts.push('err=cell');
    if (cmpSteadyToggle && !cmpSteadyToggle.checked) parts.push('steady=0');
    const hash = '#/compare' + (parts.length ? '?' + parts.join('&') : '');
    try { history.replaceState(null, '', hash); } catch (e) { /* ignore */ }
  }
  function updateEmptyState() {
    if (emptyEl) emptyEl.classList.toggle('hidden-section', activeSlugs.length > 0);
  }
  function matchesFilters(m) {
    if (!m) return false;
    const kind = String(kindEl.value || '').toLowerCase();
    if (kind && String(m.kind || '').toLowerCase() !== kind) return false;
    const divVal = String(divCVEl.value || '');
    if (divVal !== '') {
      const dv = Number(m.divCV);
      if (!Number.isFinite(dv) || Math.abs(dv - Number(divVal)) > 1e-9) return false;
    }
    const screenedVal = String(screenedEl.value || '');
    if (screenedVal === 'yes' && !cmpIsScreened(m)) return false;
    if (screenedVal === 'no' && cmpIsScreened(m)) return false;
    const treatmentVal = String(treatmentEl.value || '');
    if (treatmentVal !== '' && String(m.treatment || '') !== treatmentVal) return false;
    const queryText = String(searchEl.value || '').trim().toLowerCase();
    if (queryText) {
      const hay = [m.slug, m.title, m.kind, m.condition, m.treatment, m.source, cmpRunLabel(m)].join(' ').toLowerCase();
      if (hay.indexOf(queryText) === -1) return false;
    }
    return true;
  }
  function matchingRuns() {
    return resultsAll.filter(matchesFilters).sort(cmpCompareRuns);
  }
  function checkedMatchSlugs() {
    return $$('.cmp-match-check', matchListEl).filter(cb => cb.checked).map(cb => cb.getAttribute('data-slug')).filter(Boolean);
  }
  function updatePlotBtn() {
    if (plotBtn) plotBtn.textContent = 'Plot selected (' + checkedMatchSlugs().length + ')';
  }
  function rebuildMatchList(checkedOverride) {
    const matching = matchingRuns();
    if (matchCountEl) matchCountEl.textContent = matching.length + ' matching runs';
    if (!matching.length) {
      matchListEl.innerHTML = '<p class="muted cmp-match-empty">No runs match the current filters.</p>';
    } else {
      matchListEl.innerHTML = matching.map(m => {
        const slug = String(m.slug || '');
        const label = cmpRunLabel(m) || slug;
        const checked = (checkedOverride === null || checkedOverride === undefined) ? true : checkedOverride.has(slug);
        const kind = String(m.kind || '');
        const hint = 'divCV ' + ((m.divCV === null || m.divCV === undefined || m.divCV === '') ? '—' : fmt(m.divCV)) +
          ' · ' + (cmpIsScreened(m) ? 'screened' : 'unscreened') + ' · ' + replicateText(m, true);
        return '<label class="cmp-match-item"><input type="checkbox" class="cmp-match-check" data-slug="' + esc(slug) + '"' + (checked ? ' checked' : '') + ' aria-label="Plot ' + esc(label) + '">' +
          '<span class="cmp-match-label">' + esc(label) + '</span>' +
          (kind ? '<span class="badge ' + esc(kind.toLowerCase()) + '">' + esc(kind) + '</span>' : '') +
          '<span class="muted cmp-match-hint">' + esc(hint) + '</span></label>';
      }).join('');
    }
    updatePlotBtn();
  }
  function syncFiltersToSet(set) {
    if (!set) return;
    const members = set.members || [];
    const kindVals = members.map(m => String(m.kind || '').toLowerCase());
    kindEl.value = (kindVals.length && kindVals.every(v => v === kindVals[0]) && ['bulk', 'spatial'].indexOf(kindVals[0]) !== -1) ? kindVals[0] : '';
    const divVals = members.map(m => Number(m.divCV));
    let divOpt = '';
    if (divVals.length && divVals.length === members.length && divVals.every(v => Number.isFinite(v)) &&
        divVals.every(v => Math.abs(v - divVals[0]) < 1e-12)) {
      const cand = String(divVals[0]);
      if (Array.from(divCVEl.options).some(o => o.value === cand)) divOpt = cand;
    }
    divCVEl.value = divOpt;
    const screenedVals = members.map(cmpIsScreened);
    screenedEl.value = (screenedVals.length && screenedVals.every(v => v)) ? 'yes' : ((screenedVals.length && screenedVals.every(v => !v)) ? 'no' : '');
    const treatVals = members.map(m => String(m.treatment || ''));
    treatmentEl.value = (treatVals.length && treatVals.every(v => v === treatVals[0])) ? treatVals[0] : '';
    searchEl.value = '';
    rebuildMatchList(new Set(set.slugs));
  }
  function rebuildVarOptions(preferred, preserveIfMissing) {
    let pref = preferred || '';
    if (!pref && varSel) {
      const curText = String(varSel.value || '').trim();
      if (curText) pref = resolveSeriesVarName(curText, cmpVarVars, null) || curText;
    }
    if (!pref) pref = urlVar || '';
    const union = [];
    const pushVar = v => {
      const value = String(v === null || v === undefined ? '' : v);
      if (value && union.indexOf(value) === -1) union.push(value);
    };
    if (activeSlugs.length) {
      activeSlugs.forEach(slug => {
        const meta = resultsBySlug.get(slug);
        if (meta && Array.isArray(meta.series_vars)) {
          meta.series_vars.forEach(v => {
            if (compareSeriesVarAllowed(meta, v)) pushVar(v);
          });
        }
      });
    }
    if (union.indexOf('n_tumour') !== -1) {
      const rest = union.filter(v => v !== 'n_tumour');
      union.length = 0;
      union.push('n_tumour');
      rest.forEach(pushVar);
    }
    /* hide sd_* when its mean_* companion exists (SD is shown as a shaded ± band) */
    const paired = seriesVarPairs(union);
    union.length = 0;
    paired.forEach(v => union.push(v));
    const prefResolved = resolveSeriesVarName(pref, union, null);
    if (prefResolved) pref = prefResolved;
    else if (/^sd_/.test(pref) && union.indexOf('mean_' + pref.slice(3)) !== -1) pref = 'mean_' + pref.slice(3);
    let common = [];
    if (activeSlugs.length) {
      const metas = activeSlugs.map(slug => resultsBySlug.get(slug)).filter(Boolean);
      if (metas.length) {
        common = union.filter(v => metas.every(m => Array.isArray(m.series_vars) && m.series_vars.map(String).indexOf(v) !== -1 && compareSeriesVarAllowed(m, v)));
      }
    }
    let chosen = '';
    if (pref && union.indexOf(pref) !== -1) chosen = pref;
    else if (preserveIfMissing && pref && pref !== 'n_tumour') { pushVar(pref); chosen = pref; }
    else if (common.length) chosen = defaultSeriesVariable(common) || common[0];
    else if (union.length) chosen = defaultSeriesVariable(union) || union[0];
    else chosen = pref || 'mean_RelAnp50n';
    if (union.indexOf(chosen) === -1) union.push(chosen);
    if (!union.length) union.push(chosen);
    cmpVarVars = union.slice();
    if (cmpVarOptionsEl) cmpVarOptionsEl.innerHTML = union.map(v => '<option value="' + esc(cmpVarFriendly(v)) + '"></option>').join('');
    varSel.value = cmpVarFriendly(chosen);
    updateTitle();
  }
  function renderLegend() {
    const titleLegendEl = $('#cmpLegendTitle');
    if (!titleLegendEl || !legendEntriesEl) return;
    if (cmpLegendSelectAllBtn) cmpLegendSelectAllBtn.disabled = !seriesRaw.length;
    if (cmpLegendDeselectAllBtn) cmpLegendDeselectAllBtn.disabled = !seriesRaw.length;
    let heading = 'run';
    if (seriesRaw.length) {
      const total = seriesRaw.length;
      const conditioned = seriesRaw.filter(s => s.condition && String(s.condition).trim() !== '');
      const distinct = new Set(conditioned.map(s => String(s.condition))).size;
      if (total && conditioned.length / total >= 0.8 && distinct / total >= 0.8) heading = 'condition';
    }
    titleLegendEl.textContent = heading;
    if (!seriesRaw.length) {
      legendEntriesEl.innerHTML = '<p class="muted">No series plotted.</p>';
      return;
    }
    legendEntriesEl.innerHTML = seriesRaw.map(s =>
      '<button type="button" class="legend-chip cmp-legend-entry' + (hiddenSlugs.has(s.slug) ? ' off' : '') + '" data-slug="' + esc(s.slug) + '" title="' + esc(s.slug + (replicateCount(s) > 1 ? ' · ' + replicateCount(s) + ' replicates' : ' · 1 replicate (single)')) + '"><span class="swatch" style="background:' + esc(s.color) + '"></span><span class="cmp-legend-label">' + esc(s.label || s.slug) + '</span></button>'
    ).join('');
  }
  function compareTreatmentVlines() {
    if (!cmpTreatLineEl || !cmpTreatLineEl.checked) return [];
    const starts = new Map();
    (seriesRaw || []).forEach(s => {
      if (!s || hiddenSlugs.has(s.slug)) return;
      const t = Number(s.treatment_start_h);
      if (Number.isFinite(t) && t > 0 && !starts.has(t)) starts.set(t, s);
    });
    return Array.from(starts.keys()).sort((a, b) => a - b).map(t => ({
      x: t, label: 'Treatment start (' + fmt(t) + ' h)', color: '#b45309'
    }));
  }
  function cmpSdPointsFor(s, mode) {
    if (!s) return null;
    if (mode === 'cell') return (Array.isArray(s.sd_points) && s.sd_points.length) ? s.sd_points : null;
    if (replicateCount(s) > 1 && Array.isArray(s.rep_sd_points) && s.rep_sd_points.length) return s.rep_sd_points;
    return null;
  }
  function updateCompareErrorControls() {
    const v = cmpCurrentVar();
    const repAvail = seriesRaw.some(s => replicateCount(s) > 1 && Array.isArray(s.rep_sd_points) && s.rep_sd_points.length);
    const cellAvail = seriesRaw.some(s => Array.isArray(s.sd_points) && s.sd_points.length);
    const show = repAvail && cellAvail;
    if (cmpErrWrap) cmpErrWrap.classList.toggle('hidden-section', !show);
    if (cmpErrModeEl) {
      if (show && cmpErrModeEl.value !== 'cell') cmpErrModeEl.value = 'replicate';
      if (!show) cmpErrModeEl.value = repAvail ? 'replicate' : 'cell';
    }
    return { v, repAvail, cellAvail, mode: (cmpErrModeEl && cmpErrModeEl.value === 'cell') ? 'cell' : 'replicate' };
  }
  function updateCompareSteady(v, errCtx, normalize, foldMode) {
    const items = [];
    (seriesRaw || []).forEach(s => {
      if (!s || hiddenSlugs.has(s.slug)) return;
      const factor = normalize && Number(s.n_founders) > 0 ? 100 / Number(s.n_founders) : 1;
      const sdPts = cmpSdPointsFor(s, errCtx.mode);
      const z = steadyValueAtZero(s.points, sdPts);
      if (!z || !Number.isFinite(Number(z.value))) return;
      const vals = Array.isArray(s.steady_values) ? s.steady_values.map(Number).filter(Number.isFinite).map(x => x * factor) : [];
      items.push({
        label: s.label || s.condition || s.slug,
        value: Number(z.value) * factor,
        sd: (z.sd !== null && z.sd !== undefined) ? Number(z.sd) * factor : null,
        values: vals,
        color: s.color,
        slug: s.slug
      });
    });
    const hasData = items.some(it => Number.isFinite(Number(it.value)));
    if (cmpSteadyToggleWrap) cmpSteadyToggleWrap.classList.toggle('hidden-section', !hasData);
    if (cmpSteadyTab) cmpSteadyTab.classList.toggle('hidden-section', !hasData);
    const show = hasData && (!cmpSteadyToggle || cmpSteadyToggle.checked);
    if (cmpSteadyPanel) cmpSteadyPanel.classList.toggle('hidden-section', !show);
    if (cmpSteadyTab) {
      cmpSteadyTab.setAttribute('aria-expanded', show ? 'true' : 'false');
      if (cmpSteadyTabArrow) cmpSteadyTabArrow.textContent = show ? '◀' : '▶';
    }
    if (!hasData) {
      if (cmpSteadyNote) cmpSteadyNote.textContent = '';
      if (cmpSteadyCanvas) cmpSteadyCanvas._steadyKey = '';
      return;
    }
    const hasDots = items.some(it => it.values.length > 0);
    const hasSd = items.some(it => it.sd !== null && Number.isFinite(Number(it.sd)));
    if (cmpSteadyNote) {
      cmpSteadyNote.textContent = items.length + ' condition' + (items.length === 1 ? '' : 's') +
        ' · t = 0 absolute · box Q1–Q3 + median · error bar = mean ± SD' + (hasDots ? ' · dots = individual cells' : (hasSd ? ' · summary only' : '')) +
        (foldMode ? ' — not fold change' : '');
    }
    if (!show) { if (cmpSteadyCanvas) cmpSteadyCanvas._steadyKey = ''; return; }
    const key = [v, errCtx.mode, normalize ? 'norm' : 'abs', cmpSteadyCanvas ? cmpSteadyCanvas.clientWidth : 0,
      items.map(it => it.slug + ':' + it.value + ':' + (it.sd === null ? '' : it.sd) + ':' + it.values.join(',')).join(';')].join('|');
    if (cmpSteadyCanvas && cmpSteadyCanvas._steadyKey === key) return;
    drawSteadyBoxPlot(cmpSteadyCanvas, items, {
      yLabel: steadyAxisLabel(v) + (normalize ? ' (per 100 founders)' : ''),
      title: 'Steady state'
    });
    if (cmpSteadyCanvas) cmpSteadyCanvas._steadyKey = key;
  }
  function drawCompare(hoverX) {
    const errCtx = updateCompareErrorControls();
    const v = cmpCurrentVar();
    const foldMode = cmpFoldMode();
    const normalize = normEl.checked;
    updateCompareSteady(v, errCtx, normalize, foldMode);
    const chartSeries = seriesRaw.map(s => {
      const factor = normalize && Number(s.n_founders) > 0 ? 100 / Number(s.n_founders) : 1;
      const rawPts = factor === 1 ? s.points : s.points.map(p => [p[0], p[1] * factor]);
      const sdPts = cmpSdPointsFor(s, errCtx.mode);
      const rawBand = sdPts ? bandFromSdPoints(rawPts, sdPts, factor) : null;
      const view = applyValuePresentation(rawPts, rawBand, foldMode);
      const o = { label: s.label || s.slug, color: s.color, visible: !hiddenSlugs.has(s.slug), points: view.points, slug: s.slug, condition: s.condition };
      if (view.band && view.band.some(b => b)) o.band = view.band;
      return o;
    });
    hoverPoints = chartSeries.filter(s => s.visible && s.points.length);
    /* optional per-generation count overlays (cell number only) */
    const showGen = genShowSel ? genShowSel.value : 'off';
    const genOverlays = [];
    if (showGen !== 'off' && v === 'n_tumour') {
      chartSeries.forEach(s => {
        if (!s.visible || !s.points.length) return;
        const lin = compareLineageBySlug.get(s.slug);
        if (!lin) return;
        const src = seriesRaw.find(x => x.slug === s.slug);
        const factor = normalize && src && Number(src.n_founders) > 0 ? 100 / Number(src.n_founders) : 1;
        const times = s.points.map(p => p[0]);
        buildGenOverlaysFor(s.label || s.slug, s.color, lin, times, null, showGen, lin.max_gen, factor)
          .forEach(o => genOverlays.push(Object.assign({}, o, { points: applyValuePresentation(o.points, null, foldMode).points })));
      });
    }
    drawChart(canvasEl, genOverlays.concat(chartSeries), {
      xLabel: 'time_h',
      yLabel: seriesDisplayBase(v) + (foldMode ? ' (fold change from t=0)' : '') + (normalize ? ' (per 100 founders)' : ''),
      hoverX: (hoverX === undefined ? null : hoverX),
      logY: logEl.checked,
      vlines: compareTreatmentVlines(),
      hideNegXLabels: true
    });
    renderLegend();
    updateTitle();
    updateEmptyState();
  }
  function visibleCompareSeries() {
    const normalize = normEl.checked;
    return seriesRaw.filter(s => !hiddenSlugs.has(s.slug)).map(s => {
      const factor = normalize && Number(s.n_founders) > 0 ? 100 / Number(s.n_founders) : 1;
      const pts = factor === 1 ? s.points.map(p => [p[0], p[1]]) : s.points.map(p => [p[0], p[1] * factor]);
      return { slug: s.slug, label: s.label || s.slug, color: s.color, points: pts, visible: true, condition: s.condition, n_founders: s.n_founders, sd_points: s.sd_points || null, rep_sd_points: s.rep_sd_points || null, replicates: replicateCount(s) };
    });
  }
  function compareExportContext() {
    const v = cmpCurrentVar();
    const baseLabel = seriesDisplayBase(v);
    const foldMode = cmpFoldMode();
    const normalize = normEl.checked;
    const vis = visibleCompareSeries();
    const showGen = genShowSel ? genShowSel.value : 'off';
    const genOverlays = [];
    if (showGen !== 'off' && v === 'n_tumour') {
      vis.forEach(s => {
        const lin = compareLineageBySlug.get(s.slug);
        if (!lin) return;
        const factor = normalize && Number(s.n_founders) > 0 ? 100 / Number(s.n_founders) : 1;
        const times = s.points.map(p => p[0]);
        buildGenOverlaysFor(s.label, s.color, lin, times, null, showGen, lin.max_gen, factor)
          .forEach(o => genOverlays.push(Object.assign({}, o, { points: applyValuePresentation(o.points, null, foldMode).points })));
      });
    }
    const pw = (canvasEl && canvasEl.clientWidth) || (canvasEl && canvasEl.width) || 1100;
    const ph = (canvasEl && canvasEl.clientHeight) || (canvasEl && canvasEl.height) || 520;
    const viewLabel = baseLabel + (foldMode ? ' (fold change from t=0)' : '');
    const exportOpts = {
      title: titleEl ? titleEl.textContent : '',
      xLabel: 'time_h',
      yLabel: viewLabel + (normalize ? ' (per 100 founders)' : ''),
      logY: logEl.checked,
      width: 1100, height: 520,
      pixelWidth: Math.round(pw), pixelHeight: Math.round(ph),
      legend: (genOverlays.length + vis.length) > 1,
      vlines: compareTreatmentVlines(), hideNegXLabels: true
    };
    const filenameBase = sanitizeExportBase('compare-' + baseLabel + (foldMode ? '-fold' : '') + (normalize ? '-per100' : ''));
    const errModeNow = (cmpErrModeEl && cmpErrModeEl.value === 'cell') ? 'cell' : 'replicate';
    const visEntries = vis.map(s => {
      const factor = normalize && Number(s.n_founders) > 0 ? 100 / Number(s.n_founders) : 1;
      const sdPts = cmpSdPointsFor(s, errModeNow);
      const rawBand = sdPts ? bandFromSdPoints(s.points, sdPts, factor) : null;
      const view = applyValuePresentation(s.points, rawBand, foldMode);
      const o = { label: s.label, color: s.color, points: view.points, visible: true };
      if (view.band && view.band.some(b => b)) o.band = view.band;
      return o;
    });
    const exportArr = genOverlays.map(o => ({ label: o.label, color: o.color, points: o.points, visible: true }))
      .concat(visEntries);
    return {
      v, baseLabel, viewLabel, foldMode, normalize, vis, exportOpts, filenameBase,
      seriesArr: exportArr
    };
  }
  async function fetchAndDraw(opts) {
    opts = opts || {};
    if (varTimer) { clearTimeout(varTimer); varTimer = null; }
    if (!activeSlugs.length) {
      seriesRaw = [];
      hoverPoints = [];
      drawCompare(null);
      readoutEl.textContent = EMPTY_PROMPT;
      return;
    }
    if (opts.resetHidden) hiddenSlugs.clear();
    const v = cmpCurrentVar() || defaultSeriesVariable(cmpVarVars) || 'mean_RelAnp50n';
    const cacheKey = activeSlugs.slice().sort().join(',') + '|' + v;
    const seq = ++fetchSeq;
    setStatus(statusEl, 'Loading ' + seriesFriendlyLabel(v, cmpVarHasSd(v)) + ' for ' + activeSlugs.length + ' runs…', 'info');
    let data = null;
    if (compareCache.has(cacheKey)) {
      data = compareCache.get(cacheKey);
    } else {
      try {
        data = await fetchJSON('/api/compare?runs=' + activeSlugs.map(enc).join(',') + '&var=' + enc(v) + '&max_points=900');
      } catch (err) {
        if (seq !== fetchSeq) return;
        setStatus(statusEl, 'Could not load comparison: ' + err.message, 'error');
        return;
      }
      if (data) compareCache.set(cacheKey, data);
      if (seq !== fetchSeq) return;
    }
    const errors = Array.isArray(data && data.errors) ? data.errors : [];
    const rawList = Array.isArray(data && data.series) ? data.series : [];
    seriesRaw = rawList.map((s, i) => ({
      slug: String((s && s.slug) || activeSlugs[i] || ('series-' + i)),
      label: String((s && s.label) || (s && s.condition) || (s && s.treatment) || (s && s.title) || (s && s.slug) || ''),
      condition: (s && s.condition) || '',
      treatment: (s && s.treatment) || '',
      treatment_start_h: s ? s.treatment_start_h : 0,
      kind: (s && s.kind) || '',
      title: (s && s.title) || '',
      n_founders: s ? s.n_founders : undefined,
      color: CMP_PALETTE[i % CMP_PALETTE.length],
      points: cleanPoints(s && s.points),
      sd_points: (s && Array.isArray(s.sd_points) && s.sd_points.length) ? s.sd_points : null,
      rep_sd_points: (s && Array.isArray(s.rep_sd_points) && s.rep_sd_points.length) ? s.rep_sd_points : null,
      steady_values: (s && Array.isArray(s.steady_values)) ? s.steady_values.map(Number).filter(Number.isFinite) : [],
      replicates: Math.max(1, Number(s && s.replicates) || 1),
      replicate_seeds: (s && Array.isArray(s.replicate_seeds)) ? s.replicate_seeds : []
    }));
    if (errors.length) {
      setStatus(statusEl, 'Some runs could not be plotted:\n' + errors.map(e => String(e && e.slug ? e.slug : 'run') + ': ' + String(e && e.error ? e.error : 'unknown error')).join('\n'), 'error');
    } else {
      setStatus(statusEl, '', '');
    }
    drawCompare(null);
    if (!seriesRaw.length) readoutEl.textContent = 'No series data returned for ' + v + '.';
    else readoutEl.textContent = 'Hover over the chart to see values.';
    syncCompareLineage();
    syncCompareCellCycle();
    if (genShowSel && genShowSel.value !== 'off') ensureCompareLineages();
  }
  function nearestValue(points, x) {
    let best = null, bestD = Infinity;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const d = Math.abs(p[0] - x);
      if (d < bestD) { bestD = d; best = p; }
      if (p[0] > x) break;
    }
    return best;
  }

  setSel.addEventListener('change', async () => {
    const id = setSel.value;
    if (!id) {
      activeSetId = '';
      updateTitle();
      updateHash();
      drawCompare(null);
      return;
    }
    const set = setsById.get(id);
    if (!set) return;
    activeSetId = id;
    activeSlugs = set.slugs.slice();
    syncFiltersToSet(set);
    rebuildVarOptions(varSel.value, false);
    updateHash();
    await fetchAndDraw({ resetHidden: true });
  });
  [kindEl, divCVEl, screenedEl, treatmentEl].forEach(el => el.addEventListener('change', () => rebuildMatchList(null)));
  searchEl.addEventListener('input', () => rebuildMatchList(null));
  matchListEl.addEventListener('change', e => {
    if (e.target && e.target.classList && e.target.classList.contains('cmp-match-check')) updatePlotBtn();
  });
  if (cmpMatchSelectAllBtn) cmpMatchSelectAllBtn.addEventListener('click', () => {
    $$('.cmp-match-check', matchListEl).forEach(cb => { cb.checked = true; });
    updatePlotBtn();
  });
  if (cmpMatchDeselectAllBtn) cmpMatchDeselectAllBtn.addEventListener('click', () => {
    $$('.cmp-match-check', matchListEl).forEach(cb => { cb.checked = false; });
    updatePlotBtn();
  });
  plotBtn.addEventListener('click', async () => {
    const checked = checkedMatchSlugs();
    if (checked.length > 120) {
      setStatus(statusEl, 'Too many runs selected (' + checked.length + '). Please choose at most 120 runs to compare.', 'error');
      return;
    }
    if (!checked.length) {
      setStatus(statusEl, 'No runs selected. Tick at least one run in the list above, then press “Plot selected”.', 'error');
      return;
    }
    activeSlugs = checked.slice();
    const inferred = inferSetId(activeSlugs);
    activeSetId = inferred || '';
    setSel.value = activeSetId;
    rebuildVarOptions(varSel.value, false);
    updateHash();
    await fetchAndDraw({ resetHidden: true });
  });
  clearBtn.addEventListener('click', () => {
    if (varTimer) { clearTimeout(varTimer); varTimer = null; }
    fetchSeq += 1;
    activeSlugs = [];
    activeSetId = '';
    setSel.value = '';
    seriesRaw = [];
    hoverPoints = [];
    hiddenSlugs.clear();
    genLoadSeq += 1;
    if (genShowSel) { genShowSel.value = 'off'; updateCompareGenOptions(0); genShowSel.value = 'off'; }
    setStatus(statusEl, '', '');
    updateTitle();
    updateHash();
    drawCompare(null);
    const lc0 = document.querySelector('#cmpLineageChart');
    if (lc0 && lc0._lineageLayout) drawLineageOnPage(lc0, lc0._lineageLayout, null);
    readoutEl.textContent = EMPTY_PROMPT;
    syncCompareLineage();
    syncCompareCellCycle();
  });
  if (varSel) {
    varSel.addEventListener('change', () => syncCmpVarInput(true));
    varSel.addEventListener('blur', () => syncCmpVarInput(true));
    varSel.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); syncCmpVarInput(true); varSel.blur(); }
    });
    varSel.addEventListener('input', () => {
      const txt = String(varSel.value || '').trim();
      const r = resolveSeriesVarName(txt, cmpVarVars, null);
      if (r && (txt === r || txt === cmpVarFriendly(r) || txt === seriesDisplayBase(r))) syncCmpVarInput(false);
    });
  }
  const redrawOnly = () => { updateHash(); drawCompare(null); };
  logEl.addEventListener('change', redrawOnly);
  if (cmpValueModeEl) cmpValueModeEl.addEventListener('change', redrawOnly);
  if (cmpSteadyToggle) cmpSteadyToggle.addEventListener('change', () => {
    if (cmpSteadyCanvas) cmpSteadyCanvas._steadyKey = '';
    redrawOnly();
  });
  if (cmpSteadyTab) cmpSteadyTab.addEventListener('click', () => {
    if (!cmpSteadyToggle) return;
    cmpSteadyToggle.checked = !cmpSteadyToggle.checked;
    cmpSteadyToggle.dispatchEvent(new Event('change'));
  });
  normEl.addEventListener('change', redrawOnly);
  if (cmpTreatLineEl) cmpTreatLineEl.addEventListener('change', redrawOnly);
  shareBtn.addEventListener('click', async () => {
    updateHash();
    const link = location.href;
    const copied = await copyTextToClipboard(link);
    if (copied) {
      setStatus(statusEl, 'Link copied to clipboard', 'success');
    } else {
      setStatus(statusEl, 'Could not copy automatically — copy this link: ' + link, 'error');
      if (window.prompt) {
        try { window.prompt('Copy share link:', link); } catch (e) { /* ignore */ }
      }
    }
  });
  if (legendEntriesEl) {
    legendEntriesEl.addEventListener('click', e => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-slug]') : null;
      if (!btn) return;
      const slug = btn.getAttribute('data-slug');
      if (hiddenSlugs.has(slug)) hiddenSlugs.delete(slug); else hiddenSlugs.add(slug);
      drawCompare(null);
    });
  }
  if (cmpLegendSelectAllBtn) cmpLegendSelectAllBtn.addEventListener('click', () => {
    if (!seriesRaw.length) return;
    hiddenSlugs.clear();
    drawCompare(null);
  });
  if (cmpLegendDeselectAllBtn) cmpLegendDeselectAllBtn.addEventListener('click', () => {
    if (!seriesRaw.length) return;
    seriesRaw.forEach(s => hiddenSlugs.add(s.slug));
    drawCompare(null);
  });
  if (cmpExportCsvBtn) cmpExportCsvBtn.addEventListener('click', () => {
    const ctx = compareExportContext();
    if (!ctx.vis.length) { setStatus(statusEl, 'No visible series to export', 'error'); return; }
    const errModeNow = (cmpErrModeEl && cmpErrModeEl.value === 'cell') ? 'cell' : 'replicate';
    const useRepSd = errModeNow === 'replicate' && ctx.vis.some(s => replicateCount(s) > 1 && Array.isArray(s.rep_sd_points) && s.rep_sd_points.length);
    const useCellSd = !useRepSd && ctx.vis.some(s => Array.isArray(s.sd_points) && s.sd_points.length);
    const cellSdName = /^mean_(.+)$/.test(ctx.v) ? ('sd_' + ctx.v.slice(5)) : ('sd_' + ctx.v);
    const sdName = useRepSd ? ('rep_sd_' + ctx.v) : (useCellSd ? cellSdName : '');
    const useSd = !!sdName;
    const csvLabel = ctx.baseLabel + (ctx.foldMode ? ' (fold change from t=0)' : '');
    const lines = ['series_slug,series_label,time_h,' + csvEscape(csvLabel) + (useSd ? ',' + csvEscape(ctx.baseLabel + ' (SD)') : '')];
    ctx.vis.forEach(s => {
      const srcSd = useRepSd ? s.rep_sd_points : s.sd_points;
      let base = 1;
      if (ctx.foldMode) {
        base = null;
        for (let i = 0; i < s.points.length; i++) {
          const t = Number(s.points[i][0]), y = Number(s.points[i][1]);
          if (!Number.isFinite(t) || !Number.isFinite(y)) continue;
          if (Math.abs(t) < 1e-9) { base = y; break; }
          if (base === null && t > 0) base = y;
        }
        if (base === null || !Number.isFinite(base) || Math.abs(base) < 1e-300) return;
      }
      // s.points were already converted to per-100 founders by visibleCompareSeries;
      // scale the SD column by the same factor before any fold-change division.
      const sdFactor = ctx.normalize && Number(s.n_founders) > 0 ? 100 / Number(s.n_founders) : 1;
      s.points.forEach((p, i) => {
        const yv = ctx.foldMode ? (Number(p[1]) / base) : p[1];
        let line = csvEscape(s.slug) + ',' + csvEscape(s.label) + ',' + csvEscape(p[0]) + ',' + csvEscape(Number.isFinite(Number(yv)) ? yv : '');
        if (useSd) {
          const sp = Array.isArray(srcSd) ? srcSd[i] : null;
          let sdv = sp === null || sp === undefined ? '' : (Array.isArray(sp) ? sp[1] : sp);
          if (sdv !== '' && sdv !== null && sdv !== undefined) {
            sdv = Number(sdv) * sdFactor;
            if (ctx.foldMode) sdv = sdv / base;
          }
          line += ',' + csvEscape(sdv === null || sdv === undefined ? '' : sdv);
        }
        lines.push(line);
      });
    });
    const filename = 'compare-' + sanitizeExportBase(ctx.baseLabel) + (ctx.foldMode ? '-fold' : '') + (ctx.normalize ? '-per100' : '') + '.csv';
    downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), filename);
    setStatus(statusEl, 'Exported CSV: ' + filename, 'success');
  });
  if (cmpExportPngBtn) cmpExportPngBtn.addEventListener('click', async () => {
    const ctx = compareExportContext();
    if (!ctx.vis.length) { setStatus(statusEl, 'No visible series to export', 'error'); return; }
    try {
      await exportChartPNG(ctx.seriesArr, ctx.exportOpts, ctx.filenameBase);
      setStatus(statusEl, 'Exported PNG: ' + ctx.filenameBase + '.png', 'success');
    } catch (err) { setStatus(statusEl, 'PNG export failed: ' + err.message, 'error'); }
  });
  if (cmpExportTiffBtn) cmpExportTiffBtn.addEventListener('click', async () => {
    const ctx = compareExportContext();
    if (!ctx.vis.length) { setStatus(statusEl, 'No visible series to export', 'error'); return; }
    try {
      await exportChartTIFF(ctx.seriesArr, ctx.exportOpts, ctx.filenameBase);
      setStatus(statusEl, 'Exported TIFF: ' + ctx.filenameBase + '.tiff', 'success');
    } catch (err) { setStatus(statusEl, 'TIFF export failed: ' + err.message, 'error'); }
  });
  if (cmpExportSvgBtn) cmpExportSvgBtn.addEventListener('click', () => {
    const ctx = compareExportContext();
    if (!ctx.vis.length) { setStatus(statusEl, 'No visible series to export', 'error'); return; }
    try {
      downloadBlob(chartToSVG(ctx.seriesArr, ctx.exportOpts), ctx.filenameBase + '.svg');
      setStatus(statusEl, 'Exported SVG: ' + ctx.filenameBase + '.svg', 'success');
    } catch (err) { setStatus(statusEl, 'SVG export failed: ' + err.message, 'error'); }
  });
  /* shared time hover: compare chart <-> lineage tree */
  function updateCompareHover(dataX) {
    const hv = (dataX === null || dataX === undefined || !Number.isFinite(Number(dataX))) ? null : Number(dataX);
    drawCompare(hv);
    const lc = document.querySelector('#cmpLineageChart');
    if (lc && lc._lineageLayout) drawLineageOnPage(lc, lc._lineageLayout, hv);
    if (hv === null) {
      readoutEl.textContent = activeSlugs.length ? 'Hover over the chart to see values.' : EMPTY_PROMPT;
      return;
    }
    const lines = ['t ≈ ' + fmt(hv, 2) + ' h'];
    hoverPoints.forEach(s => {
      const nv = nearestValue(s.points, hv);
      if (nv) lines.push(s.label + ': ' + fmt(nv[1]) + '  (t = ' + fmt(nv[0]) + ')');
    });
    readoutEl.textContent = lines.join('\n');
  }
  canvasEl.addEventListener('mousemove', e => {
    const geom = canvasEl._geom;
    if (!geom) return;
    const rect = canvasEl.getBoundingClientRect();
    if (!rect.width) return;
    const px = (e.clientX - rect.left) * (geom.cssW / rect.width);
    const dataX = geom.xMin + ((px - geom.padL) / geom.plotW) * (geom.xMax - geom.xMin);
    if (dataX < geom.xMin || dataX > geom.xMax) return;
    updateCompareHover(dataX);
  });
  canvasEl.addEventListener('mouseleave', () => updateCompareHover(null));
  window.__onGenPaletteChange = () => { try { drawCompare(null); } catch (e) { /* ignore */ } };
  const cmpLineageCanvasEl = document.querySelector('#cmpLineageChart');
  if (cmpLineageCanvasEl) {
    cmpLineageCanvasEl.addEventListener('mousemove', e => {
      const lg = cmpLineageCanvasEl._lineageGeom;
      if (!lg || !activeSlugs.length) return;
      if (cmpLineageCanvasEl._lineageDragging) { updateCompareHover(null); return; }
      const rect = cmpLineageCanvasEl.getBoundingClientRect();
      if (!rect.width) return;
      const px = (e.clientX - rect.left) * (lg.cssW / rect.width);
      if (px < lg.padL || px > lg.padL + lg.plotW) { updateCompareHover(null); return; }
      const vw = lg.view || { t0: 0, t1: lg.tmax };
      const t = clamp(vw.t0 + ((px - lg.padL) / lg.plotW) * (vw.t1 - vw.t0), vw.t0, vw.t1);
      updateCompareHover(t);
    });
    cmpLineageCanvasEl.addEventListener('mouseleave', () => updateCompareHover(null));
  }
  if (genShowSel) genShowSel.addEventListener('change', () => {
    if (genShowSel.value === 'off') { genLoadSeq += 1; drawCompare(null); updateCompareHover(null); return; }
    ensureCompareLineages();
  });

  let resultsError = null;
  try {
    resultsAll = await loadCompareResultsOnce();
  } catch (err) {
    resultsAll = [];
    resultsError = err;
  }
  if (!Array.isArray(resultsAll)) resultsAll = [];
  resultsAll.forEach(m => { if (m && m.slug) resultsBySlug.set(String(m.slug), m); });

  const treatments = Array.from(new Set(resultsAll.map(m => String((m && m.treatment) || '')).filter(Boolean)))
    .sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  treatmentEl.innerHTML = '<option value="">Any</option>' + treatments.map(t => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('');

  sets = cmpBuildSets(resultsAll);
  setsById = new Map(sets.map(s => [s.id, s]));
  setSel.innerHTML = '<option value="">Load whole set…</option>' + sets.map(s =>
    '<option value="' + esc(s.id) + '">' + esc(s.label + ' — ' + s.members.length + ' runs') + '</option>').join('');

  const resolvedUrlSet = resolveSetId(urlSet);
  if (resolvedUrlSet) {
    activeSetId = resolvedUrlSet;
    activeSlugs = urlSlugs.length ? urlSlugs.slice() : setsById.get(resolvedUrlSet).slugs.slice();
  } else if (urlSlugs.length) {
    activeSlugs = urlSlugs.slice();
    activeSetId = inferSetId(activeSlugs);
  } else {
    activeSlugs = [];
    activeSetId = '';
  }
  if (activeSetId) setSel.value = activeSetId;

  rebuildVarOptions(urlVar, !!urlVar);
  if (activeSetId && setsById.get(activeSetId)) {
    syncFiltersToSet(setsById.get(activeSetId));
  } else if (activeSlugs.length) {
    rebuildMatchList(new Set(activeSlugs));
  } else {
    rebuildMatchList(null);
  }
  updateTitle();
  updateHash();
  updateEmptyState();

  if (activeSlugs.length) {
    await fetchAndDraw({ resetHidden: true });
  } else {
    drawCompare(null);
    readoutEl.textContent = EMPTY_PROMPT;
  }
  if (resultsError) {
    const prior = statusEl.textContent;
    setStatus(statusEl, prior ? (prior + '\nCould not load results: ' + resultsError.message) : ('Could not load results: ' + resultsError.message), 'error');
  }
}

/* ---------- 5. Model ---------- */
async function renderModel(app) {
  app.innerHTML =
    '<div class="page-head"><h1>Model</h1><p class="subtitle">Interactive SBGN-style model viewer/editor, default model description, parameters and module files.</p></div>' +
    '<section class="card" id="modelDiagramCard"><h2>Interactive model diagram</h2>' +
      '<div class="toolbar" id="modelDiagramToolbar">' +
        '<label class="field" style="min-width:260px"><span class="lbl">Model</span><select id="modelDiagramSelect"><option value="tf7-combined">TF7 combined model (default)</option></select></label>' +
        '<div class="btn-row" style="margin:0"><button type="button" id="modelDiagramViewBtn" class="small">View diagram</button>' +
        '<button type="button" id="modelDiagramEditBtn" class="small primary">Edit / save as new model…</button>' +
        '<span id="modelDiagramModeNote" class="muted"></span></div>' +
      '</div>' +
      '<p class="muted" style="font-size:12.5px">Overview shows connected modules, input-curve entry points and fate species. Click a module to open its SBGN reaction map; click any species, reaction square or arrow to inspect the reaction, kinetic law and parameter CSV rows. In edit mode, changes are saved as a new named model.</p>' +
      '<div id="modelDiagramHost"><p class="muted">Loading diagram…</p></div></section>' +
    '<section class="card"><h2>About the default model</h2>' +
      '<p>This portal is a general multiscale modelling tool for running modular models in bulk or spatial (2D/3D) mode. The default model is the TF7 combined B-cell lymphoma model; additional models can be defined as modular reaction, rate-law and parameter files. For the default model, signalling through TLR, BCR and NIK pathways is driven by user-specified time curves (steady state and time course), founder cells divide with a configurable division coefficient of variation, optional treatments or mutations scale selected parameters from a chosen start time, and spatial runs place tumour founders and stromal cells (for example Tfh, FDC, macrophages, fibroblasts and endothelium) in a tissue domain.</p>' +
      '<p class="muted">Parameters and module files below are served by the simulation server — editing a module file affects subsequent runs. Use search to find a parameter by name.</p></section>' +
    '<section class="card"><h2>Custom models</h2>' +
      '<div id="customModelsStatus" class="status-box" style="display:none"></div>' +
      '<div id="customModelsWrap" class="custom-models-wrap"><div id="customModelsList" class="custom-models-list"><p class="muted">Loading models…</p></div></div></section>' +
    '<section class="card"><h2>Parameters</h2>' +
      '<div class="toolbar"><label class="field grow"><span class="lbl">Search parameters</span><input type="search" id="paramSearch" placeholder="Filter by parameter name…"></label></div>' +
      '<div id="paramStatus" class="status-box" style="display:none"></div><div id="paramCount" class="chart-note"></div>' +
      '<div id="paramTableWrap" class="table-wrap"><p class="muted">Loading parameters…</p></div></section>' +
    '<div class="grid-2"><section class="card"><h2>Module files</h2><div id="filesStatus" class="status-box" style="display:none"></div>' +
      '<ul id="modelFiles" class="files-list"><li class="muted">Loading files…</li></ul></section>' +
    '<section class="card"><h2>Upload module file</h2>' +
      '<div class="upload-row"><label class="field"><span class="lbl">File</span><input type="file" id="uploadFile"></label>' +
      '<label class="field"><span class="lbl">Filename</span><input type="text" id="uploadName" placeholder="filename.jl"></label>' +
      '<button type="button" id="uploadBtn" class="primary">Upload</button></div>' +
      '<p class="muted" style="font-size:12.5px;margin-top:8px">The file is read as text in the browser and POSTed as JSON {filename, content}.</p>' +
      '<div id="uploadStatus" class="status-box" style="display:none"></div></section></div>' +
    '<section class="card"><h2>File viewer <span id="viewerName" class="muted" style="font-size:13px;font-weight:400"></span></h2>' +
      '<pre id="fileViewer" class="code-view">Select a module file to view it.</pre></section>';

  let allParams = [];
  function populateDiagramModelSelect(preferredId) {
    const sel = $('#modelDiagramSelect');
    if (!sel) return;
    const data = cacheModelsData || { predefined: [], custom: [] };
    const models = allModelsList(data);
    const prev = preferredId ? String(preferredId) : sel.value;
    sel.innerHTML = models.map(m => '<option value="' + esc(modelOptionId(m)) + '">' + esc(m.name || modelOptionId(m)) + '</option>').join('') || '<option value="tf7-combined">TF7 combined model (default)</option>';
    if (prev && models.some(m => modelOptionId(m) === String(prev))) sel.value = String(prev);
    else if (models.some(m => modelOptionId(m) === 'tf7-combined')) sel.value = 'tf7-combined';
  }
  function loadModelDiagram(mode) {
    const sel = $('#modelDiagramSelect');
    const host = $('#modelDiagramHost');
    if (!sel || !host || !window.initModelDiagram) return;
    const mid = sel.value || 'tf7-combined';
    const note = $('#modelDiagramModeNote');
    if (note) note.textContent = mode === 'edit' ? 'Editing a draft — saving creates a new model' : 'View mode';
    window.initModelDiagram(host, {
      modelId: mid, mode: mode === 'edit' ? 'edit' : 'view',
      onSaved: async manifest => {
        try { await loadCustomModels(); } catch (e) { /* ignore */ }
        populateDiagramModelSelect(manifest && manifest.id ? manifest.id : undefined);
        const noteEl = $('#modelDiagramModeNote'); if (noteEl) noteEl.textContent = 'Saved new model "' + ((manifest && manifest.name) || '') + '"';
      }
    });
  }
  const _diagViewBtn = $('#modelDiagramViewBtn');
  if (_diagViewBtn) _diagViewBtn.addEventListener('click', () => loadModelDiagram('view'));
  const _diagEditBtn = $('#modelDiagramEditBtn');
  if (_diagEditBtn) _diagEditBtn.addEventListener('click', () => loadModelDiagram('edit'));
  const _diagSel = $('#modelDiagramSelect');
  if (_diagSel) _diagSel.addEventListener('change', () => loadModelDiagram('view'));

  function renderParams() {
    const q = ($('#paramSearch').value || '').toLowerCase();
    const matches = allParams.filter(p => !q || String(p.name || '').toLowerCase().indexOf(q) !== -1);
    $('#paramCount').textContent = 'Showing ' + Math.min(300, matches.length) + ' of ' + matches.length + ' matching parameters' + (matches.length > 300 ? ' (first 300 rendered)' : '') + ' · ' + allParams.length + ' total';
    if (!matches.length) { $('#paramTableWrap').innerHTML = '<p class="muted">No parameters match.</p>'; return; }
    $('#paramTableWrap').innerHTML = '<table class="data"><thead><tr><th>Name</th><th>Value</th><th>Distribute</th></tr></thead><tbody>' +
      matches.slice(0, 300).map(p => '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.value !== null && p.value !== undefined ? p.value : '—') + '</td><td>' + esc(p.distribute !== null && p.distribute !== undefined ? p.distribute : '—') + '</td></tr>').join('') +
      '</tbody></table>';
  }
  $('#paramSearch').addEventListener('input', renderParams);

  $('#uploadFile').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (f) $('#uploadName').value = f.name;
  });
  $('#uploadBtn').addEventListener('click', async () => {
    const statusEl = $('#uploadStatus');
    const inp = $('#uploadFile');
    const f = inp.files && inp.files[0];
    try {
      if (!f) throw new Error('Choose a file first.');
      const filename = $('#uploadName').value.trim() || f.name;
      let content;
      if (typeof f.text === 'function') content = await f.text();
      else content = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result || '')); r.onerror = () => reject(r.error); r.readAsText(f); });
      setStatus(statusEl, 'Uploading ' + filename + '…', 'info');
      const data = await fetchJSON('/api/model/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename, content }) });
      setStatus(statusEl, 'Upload complete: ' + (data && data.path ? data.path : filename) + (data && data.ok !== undefined ? ' (ok)' : ''), 'success');
    } catch (err) {
      setStatus(statusEl, 'Upload failed: ' + err.message, 'error');
    }
  });

  const deletedModelIds = new Set();
  function renderCustomModelsList(data) {
    cacheModelsData = normalizeModelsData(data);
    const host = $('#customModelsList');
    if (!host) return;
    const predefined = cacheModelsData.predefined || [];
    const custom = (cacheModelsData.custom || []).filter(m => !deletedModelIds.has(modelOptionId(m)));
    let html = '';
    predefined.forEach(m => {
      const name = m.name || modelOptionId(m);
      const mods = modelModuleNames(m).join(', ');
      const linking = modelLinkingName(m);
      const tag = String(name).indexOf('(default)') === -1 ? ' <span class="badge default-tag">(default)</span>' : '';
      html += '<div class="predefined-model-entry model-entry"><span class="model-name">' + esc(name) + '</span>' + tag +
        (mods ? '<span class="muted"> Modules: ' + esc(mods) + '</span>' : '') +
        (linking ? '<span class="muted"> · Linking: ' + esc(linking) + '</span>' : '') +
        '</div>';
    });
    custom.forEach(m => {
      const id = modelOptionId(m);
      const name = m.name || id;
      const mods = modelModuleNames(m).join(', ');
      const linking = modelLinkingName(m);
      const created = m.created || m.created_at || m.createdAt || '';
      const cbRoles = callbackRoleList(m.callbacks || (m.manifest && m.manifest.callbacks));
      const cbBadge = cbRoles.length ? ' <span class="badge callbacks-badge callback-badge">callbacks: ' + esc(cbRoles.join(', ')) + '</span>' : '';
      html += '<div class="custom-model-entry model-entry" data-model-id="' + esc(id) + '">' +
        '<span class="custom-model-name">' + esc(name) + '</span>' + cbBadge +
        '<span class="muted"> Modules: ' + esc(mods || '—') + '</span>' +
        '<span class="muted"> · Linking: ' + esc(linking || '—') + '</span>' +
        '<span class="muted"> · Created: ' + esc(created || '—') + '</span>' +
        '<button type="button" class="small danger-ghost custom-model-delete" data-id="' + esc(id) + '">Delete</button></div>';
    });
    if (!custom.length) html += '<p class="muted custom-models-empty">No custom models yet.</p>';
    host.innerHTML = html || '<p class="muted">No custom models yet.</p>';
  }
  async function loadCustomModels() {
    const statusEl = $('#customModelsStatus');
    try {
      const data = await fetchJSON('/api/models');
      renderCustomModelsList(data);
      if (statusEl) setStatus(statusEl, '', '');
      return data;
    } catch (err) {
      if (cacheModelsData && (cacheModelsData.predefined.length || cacheModelsData.custom.length)) renderCustomModelsList(cacheModelsData);
      else {
        const host = $('#customModelsList');
        if (host) host.innerHTML = '<p class="muted">Could not load models.</p>';
      }
      if (statusEl) setStatus(statusEl, 'Could not load models: ' + (err && err.message ? err.message : err), 'error');
      return null;
    }
  }
  const customModelsWrap = $('#customModelsWrap');
  if (customModelsWrap) {
    customModelsWrap.addEventListener('click', async e => {
      const btn = e.target && e.target.closest ? e.target.closest('.custom-model-delete') : null;
      if (!btn) return;
      const id = btn.getAttribute('data-id') || btn.getAttribute('data-model-id');
      if (!id) return;
      const statusEl = $('#customModelsStatus');
      if (!window.confirm('Delete the custom model "' + id + '"? This cannot be undone.')) return;
      try {
        const res = await fetch('/api/models/' + enc(id), { method: 'DELETE' });
        let data = null;
        try { data = await res.json(); } catch (err2) { data = null; }
        if (!res.ok) {
          const msg = (data && data.error) ? String(data.error) : ('Could not delete model (HTTP ' + res.status + ')');
          if (statusEl) setStatus(statusEl, msg, 'error');
          return;
        }
        deletedModelIds.add(String(id));
        await loadCustomModels();
        populateDiagramModelSelect();
        if ($('#modelDiagramSelect') && $('#modelDiagramHost')) loadModelDiagram('view');
        if (statusEl) setStatus(statusEl, 'Model deleted.', 'success');
      } catch (err) {
        if (statusEl) setStatus(statusEl, 'Could not delete model: ' + (err && err.message ? err.message : err), 'error');
      }
    });
  }

  const settled = await Promise.allSettled([fetchJSON('/api/model/parameters'), fetchJSON('/api/model/files'), fetchJSON('/api/models')]);
  if (settled[0].status === 'fulfilled') { allParams = Array.isArray(settled[0].value) ? settled[0].value : []; renderParams(); }
  else { setStatus($('#paramStatus'), 'Could not load parameters: ' + settled[0].reason.message, 'error'); $('#paramTableWrap').innerHTML = ''; }
  if (settled[1].status === 'fulfilled') {
    const files = Array.isArray(settled[1].value) ? settled[1].value : [];
    const ul = $('#modelFiles');
    if (!files.length) ul.innerHTML = '<li class="muted">No module files listed.</li>';
    else ul.innerHTML = files.map((f, i) => '<li><button type="button" class="small" data-file-idx="' + i + '">' + esc(f.name) + '</button><span class="size">' + esc(fmt(f.size)) + ' bytes</span></li>').join('');
    $$('[data-file-idx]', ul).forEach(btn => btn.addEventListener('click', async () => {
      const f = files[Number(btn.getAttribute('data-file-idx'))];
      $('#viewerName').textContent = '— ' + f.name;
      setStatus($('#filesStatus'), '', '');
      try {
        const txt = await fetchText('/api/model/file/' + enc(f.name));
        $('#fileViewer').textContent = txt || '(empty file)';
      } catch (err) {
        setStatus($('#filesStatus'), 'Could not load ' + f.name + ': ' + err.message, 'error');
        $('#fileViewer').textContent = '';
      }
    }));
  } else {
    setStatus($('#filesStatus'), 'Could not load module files: ' + settled[1].reason.message, 'error');
    $('#modelFiles').innerHTML = '';
  }
  if (settled[2] && settled[2].status === 'fulfilled') {
    renderCustomModelsList(settled[2].value);
    populateDiagramModelSelect();
    loadModelDiagram('view');
  } else if (settled[2]) {
    setStatus($('#customModelsStatus'), 'Could not load models: ' + settled[2].reason.message, 'error');
    const host = $('#customModelsList');
    if (host) host.innerHTML = '<p class="muted">Could not load models.</p>';
  }
}

/* ---------- 6. Jobs ---------- */
const JOB_CANCEL_TOKENS_KEY = 'bcellapp.jobCancelTokens.v1';
function loadJobCancelTokens() {
  try {
    const raw = localStorage.getItem(JOB_CANCEL_TOKENS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) {
    return {};
  }
}
function saveJobCancelToken(id, token) {
  if (!id || !token) return;
  const tokens = loadJobCancelTokens();
  tokens[String(id)] = String(token);
  const keys = Object.keys(tokens);
  if (keys.length > 200) keys.slice(0, keys.length - 200).forEach(k => { delete tokens[k]; });
  try { localStorage.setItem(JOB_CANCEL_TOKENS_KEY, JSON.stringify(tokens)); } catch (e) { /* storage unavailable */ }
}
function getJobCancelToken(id) {
  if (!id) return '';
  const token = loadJobCancelTokens()[String(id)];
  return (typeof token === 'string') ? token : '';
}
function clearJobCancelToken(id) {
  if (!id) return;
  const tokens = loadJobCancelTokens();
  if (!Object.prototype.hasOwnProperty.call(tokens, String(id))) return;
  delete tokens[String(id)];
  try { localStorage.setItem(JOB_CANCEL_TOKENS_KEY, JSON.stringify(tokens)); } catch (e) { /* storage unavailable */ }
}
async function cancelJobRequest(id) {
  const token = getJobCancelToken(id);
  if (!token) throw new Error('Only the browser that submitted this job can cancel it (no cancel token is stored here).');
  const out = await fetchJSON('/api/jobs/' + enc(id) + '/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cancel-Token': token },
    body: '{}'
  });
  clearJobCancelToken(id);
  return out;
}
async function renderJobs(app) {
  app.innerHTML =
    '<div class="page-head"><h1>Jobs</h1><p class="subtitle">Submitted simulation jobs. Open a job to watch its log and progress. Cancel is available only in the browser that submitted the job.</p></div>' +
    '<section class="card"><div class="btn-row" style="margin-top:0"><button type="button" id="refreshJobs" class="primary">Refresh</button></div>' +
    '<div id="jobsStatus" class="status-box" style="display:none"></div>' +
    '<div id="jobsTableWrap" class="table-wrap"><p class="muted">Loading jobs…</p></div></section>';
  async function loadJobs() {
    try {
      let jobs = await fetchJSON('/api/jobs');
      jobs = Array.isArray(jobs) ? jobs : [];
      const missing = jobs.filter(j => isActiveJob(j) && !j.progress);
      if (missing.length) {
        const details = await Promise.allSettled(missing.map(j => fetchJSON('/api/jobs/' + enc(j.id))));
        details.forEach((d, i) => {
          if (d.status === 'fulfilled' && d.value) {
            const target = missing[i];
            if (d.value.progress) target.progress = d.value.progress;
            if (d.value.resources) target.resources = d.value.resources;
            if (d.value.queue_position !== undefined) target.queue_position = d.value.queue_position;
          }
        });
      }
      setStatus($('#jobsStatus'), '', '');
      if (!jobs.length) { $('#jobsTableWrap').innerHTML = '<p class="muted">No jobs yet. <a href="#/">Submit a run</a>.</p>'; return; }
      const fmtD = b => (typeof window.fmtBytes === 'function' ? window.fmtBytes(b) : (b == null ? '—' : (Number(b) / 1048576).toFixed(1) + ' MB'));
      $('#jobsTableWrap').innerHTML =
        '<table class="data"><thead><tr><th>Job</th><th>Name</th><th>Mode</th><th>Status</th><th style="min-width:190px">Progress</th><th>Created</th><th>Result</th><th class="num" title="Disk space used by the result (or job workspace before a result exists)">Disk used</th></tr></thead><tbody>' +
        jobs.map(j => {
          const disk = (j.result_disk_bytes !== null && j.result_disk_bytes !== undefined) ? j.result_disk_bytes : j.disk_bytes;
          const diskTitle = (j.result_disk_bytes !== null && j.result_disk_bytes !== undefined) ? 'Result directory disk usage' : 'Job workspace disk usage';
          return '<tr><td><a href="#/job/' + enc(j.id) + '">' + esc(j.id) + '</a></td>' +
          '<td>' + (j.name ? '<a href="#/job/' + enc(j.id) + '">' + esc(j.name) + '</a>' : '—') + '</td>' +
          '<td>' + (j.mode ? '<span class="badge ' + esc(j.mode) + '">' + esc(j.mode) + '</span>' : '—') + '</td>' +
          '<td>' + statusBadge(j.status) + ((isActiveJob(j) && getJobCancelToken(j.id)) ? ' <button type="button" class="small danger-ghost cancel-job-row-btn" data-job-id="' + esc(j.id) + '">Cancel</button>' : '') + '</td>' +
          '<td>' + progressMiniHTML(j) + '</td>' +
          '<td>' + esc(j.created || '—') + '</td>' +
          '<td>' + (j.result_slug ? '<a href="#/run/' + enc(j.result_slug) + '">View result</a>' : '—') + '</td>' +
          '<td class="num" title="' + esc(diskTitle + ' (' + (Number(disk) || 0) + ' bytes)') + '">' + esc(fmtD(disk)) + '</td></tr>';
        }).join('') +
        '</tbody></table>';
    } catch (err) {
      setStatus($('#jobsStatus'), 'Could not load jobs: ' + err.message, 'error');
      $('#jobsTableWrap').innerHTML = '';
    }
  }
  $('#jobsTableWrap').addEventListener('click', async e => {
    const btn = e.target.closest('.cancel-job-row-btn');
    if (!btn) return;
    const jid = btn.getAttribute('data-job-id');
    if (!jid || !confirm('Cancel job ' + jid + '?')) return;
    btn.disabled = true;
    try {
      await cancelJobRequest(jid);
      setStatus($('#jobsStatus'), 'Job ' + jid + ' cancelled.', 'success');
      await loadJobs();
    } catch (err) {
      setStatus($('#jobsStatus'), 'Could not cancel job: ' + (err && err.message ? err.message : err), 'error');
      btn.disabled = false;
    }
  });
  $('#refreshJobs').addEventListener('click', loadJobs);
  await loadJobs();
}

async function renderJob(app, id) {
  app.innerHTML =
    '<p><a href="#/jobs">&larr; All jobs</a></p>' +
    '<div class="page-head"><h1>Job <span id="jobIdTitle"></span></h1><p class="subtitle" id="jobNameSub"></p></div>' +
    '<div id="jobStatusBox" class="status-box" style="display:none"></div>' +
    '<section class="card"><div class="card-head-row"><h2>Progress</h2><button type="button" id="cancelJobBtn" class="danger-ghost hidden-section">Cancel job</button></div><div id="jobProgress"><p class="muted">Loading…</p></div>' +
    '<div id="jobMeta" style="margin-top:14px"></div></section>' +
    '<section class="card"><h2>Log</h2><pre id="jobLog" class="code-view log-view">Loading log…</pre>' +
    '<div id="jobResultLink" style="margin-top:12px"></div></section>';
  $('#jobIdTitle').textContent = id;
  let refreshTimer = null;
  let fetching = false;
  const cancelBtn = $('#cancelJobBtn');
  if (cancelBtn) cancelBtn.addEventListener('click', async () => {
    if (!confirm('Cancel job ' + id + '?')) return;
    cancelBtn.disabled = true;
    setStatus($('#jobStatusBox'), 'Cancelling job…', 'info');
    try {
      await cancelJobRequest(id);
      setStatus($('#jobStatusBox'), 'Job cancelled.', 'success');
      await loadJob();
    } catch (err) {
      setStatus($('#jobStatusBox'), 'Could not cancel job: ' + (err && err.message ? err.message : err), 'error');
      cancelBtn.disabled = false;
    }
  });
  async function loadJob() {
    if (fetching) return;
    fetching = true;
    try {
      const job = await fetchJSON('/api/jobs/' + enc(id));
      setStatus($('#jobStatusBox'), '', '');
      $('#jobNameSub').textContent = job.name || '';
      $('#jobLog').textContent = (job.log_tail !== null && job.log_tail !== undefined && job.log_tail !== '') ? String(job.log_tail) : '(no log output yet)';
      $('#jobProgress').innerHTML = progressBlockHTML(job.progress, job.resources, job.status);
      const active = isActiveJob(job);
      if (!active) clearJobCancelToken(id);
      if (cancelBtn) {
        cancelBtn.classList.toggle('hidden-section', !active || !getJobCancelToken(id));
        cancelBtn.disabled = false;
      }
      const condResults = Array.isArray(job.condition_results) ? job.condition_results : [];
      const resultSlugs = (Array.isArray(job.result_slugs) && job.result_slugs.length) ? job.result_slugs : (job.result_slug ? [job.result_slug] : []);
      let resultCell = '—';
      if (resultSlugs.length > 1 || condResults.length > 1) {
        resultCell = '<ul class="job-result-list">' + condResults.map(cr => {
          const nm = esc(cr.name || ('Condition ' + ((cr.index !== undefined ? cr.index : 0) + 1)));
          const st = esc(cr.status || '');
          if (cr.slug) return '<li>' + nm + ': <a href="#/run/' + enc(cr.slug) + '">' + esc(cr.slug) + '</a> <span class="muted">(' + st + ')</span></li>';
          return '<li>' + nm + ' <span class="muted">(' + (st || 'pending') + ')</span></li>';
        }).join('') + '</ul>';
      } else if (resultSlugs.length === 1) {
        resultCell = '<a href="#/run/' + enc(resultSlugs[0]) + '">' + esc(resultSlugs[0]) + '</a>';
      }
      const fmtD = b => (typeof window.fmtBytes === 'function' ? window.fmtBytes(b) : (b == null ? '—' : (Number(b) / 1048576).toFixed(1) + ' MB'));
      $('#jobMeta').innerHTML = metaTableHTML([
        ['ID', esc(job.id !== undefined ? job.id : id)],
        ['Name', esc(job.name || '—')],
        ['Mode', job.mode ? '<span class="badge ' + esc(job.mode) + '">' + esc(job.mode) + '</span>' : '—'],
        ['Status', statusBadge(job.status)],
        ['Created', esc(job.created || '—')],
        ['Queue position', esc(job.queue_position !== null && job.queue_position !== undefined ? job.queue_position : (job.progress && job.progress.queue_position !== null && job.progress.queue_position !== undefined ? job.progress.queue_position : ''))],
        ['Cores', esc(job.resources && job.resources.cores !== null && job.resources.cores !== undefined ? job.resources.cores : '')],
        ['Job workspace disk', esc(fmtD(job.disk_bytes)) + (job.disk_bytes != null ? ' <span class="muted">(' + Number(job.disk_bytes).toLocaleString() + ' bytes)</span>' : '')],
        ['Result disk used', job.result_disk_bytes != null ? esc(fmtD(job.result_disk_bytes)) + ' <span class="muted">(' + Number(job.result_disk_bytes).toLocaleString() + ' bytes)</span>' : '—'],
        ['Results', resultCell]
      ]);
      let resultLinks = '';
      if (condResults.length > 1) {
        resultLinks = condResults.map(cr => cr.slug
          ? '<a class="btn" href="#/run/' + enc(cr.slug) + '">View ' + esc(cr.name || cr.slug) + '</a>'
          : '').join('');
        const slugs = condResults.map(cr => cr.slug).filter(Boolean);
        if (slugs.length > 1) resultLinks += '<a class="btn primary" href="#/compare?runs=' + enc(slugs.join(',')) + '">Compare conditions</a>';
      } else if (resultSlugs.length === 1) {
        resultLinks = '<a class="btn primary" href="#/run/' + enc(resultSlugs[0]) + '">View result</a>';
      }
      $('#jobResultLink').innerHTML = resultLinks;
      if (active && refreshTimer === null) {
        refreshTimer = trackTimer(setInterval(loadJob, 3000));
      } else if (!active && refreshTimer !== null) {
        clearInterval(refreshTimer); refreshTimer = null;
      }
    } catch (err) {
      setStatus($('#jobStatusBox'), 'Could not load job: ' + err.message, 'error');
      if (refreshTimer === null) refreshTimer = trackTimer(setInterval(loadJob, 3000));
    } finally {
      fetching = false;
    }
  }
  await loadJob();
}

/* ---------- init ---------- */
let routerStarted = false;
function startRouter() { if (routerStarted) return; routerStarted = true; router(); }
document.addEventListener('DOMContentLoaded', startRouter);
window.addEventListener('hashchange', router);
if (document.readyState !== 'loading') startRouter();
