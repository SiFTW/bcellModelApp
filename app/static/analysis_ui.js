/* Overnight features: automatic notebook-defined analyses + cell-cycle analysis UI.
 * Depends on globals from app.js at call time: $, $$, esc, fmt, fmtTick, num, fetchJSON,
 * drawChart, niceTicks, downloadBlob, canvasToBlobPromise, blobToDataURL, sanitizeExportBase,
 * regionExportGeometry, regionGeometryToSVG, exportRegionPlotPNG, exportRegionPlotTIFF.
 */
(function () {
  const CC_PHASES = ['G1', 'S', 'G2', 'M'];
  const CC_COLORS = { G1: '#d64545', S: '#2f9e5f', G2: '#a7d98b', M: '#111827' };
  const CC_LABEL = { G1: 'G1', S: 'S', G2: 'G2', M: 'M' };

  function ccCanvasSetup(canvas, cssH) {
    if (!canvas) return null;
    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.max(320, Math.round(canvas.clientWidth || parseFloat(canvas.getAttribute('width')) || 900));
    const h = Math.max(140, Math.round(cssH || parseFloat(canvas.style.height) || parseFloat(canvas.getAttribute('height')) || 360));
    canvas.style.width = '100%';
    canvas.style.height = h + 'px';
    if (canvas.width !== Math.round(cssW * dpr)) canvas.width = Math.round(cssW * dpr);
    if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, W: cssW, H: h, dpr };
  }

  function ccOffscreen(W, H, drawFn) {
    const scale = 2;
    const c = document.createElement('canvas');
    c.width = Math.round(W * scale);
    c.height = Math.round(H * scale);
    const ctx = c.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    drawFn(ctx, W, H);
    return c;
  }

  async function ccDownloadPng(canvas, base) {
    const blob = await canvasToBlobPromise(canvas, 'image/png');
    downloadBlob(blob, sanitizeExportBase(base) + '.png');
  }
  async function ccDownloadTiff(canvas, base) {
    const pngBlob = await canvasToBlobPromise(canvas, 'image/png');
    const dataUrl = await blobToDataURL(pngBlob);
    const res = await fetch('/api/export/tiff', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ png: dataUrl })
    });
    if (!res.ok) {
      let txt = '';
      try { txt = await res.text(); } catch (e) { /* ignore */ }
      throw new Error('TIFF export failed: HTTP ' + res.status + (txt ? ' — ' + txt.slice(0, 200) : ''));
    }
    downloadBlob(await res.blob(), sanitizeExportBase(base) + '.tiff');
  }
  function ccDownloadSvgText(svg, base) {
    downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), sanitizeExportBase(base) + '.svg');
  }
  function fc(v) { return Math.round(Number(v) * 100) / 100; }
  function xe(v) { return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  /* ---------------- cell-cycle chart builders ---------------- */
  function ccCompleteCells(cells) {
    return (cells || []).filter(c => c && c.phases && CC_PHASES.every(p => Number.isFinite(Number(c.phases[p])) && Number(c.phases[p]) >= 0));
  }
  function ccTrueCompleteCount(cells) {
    return (cells || []).filter(c => c && c.complete === true).length;
  }
  function ccPhaseGroups(cells) {
    const cc = ccCompleteCells(cells);
    return CC_PHASES.map(p => ({
      label: p + '\n(n=' + cc.filter(c => Number.isFinite(Number(c.phases[p]))).length + ')',
      color: CC_COLORS[p],
      values: cc.map(c => Number(c.phases[p])).filter(v => Number.isFinite(v) && v >= 0)
    }));
  }
  function ccStackData(cells) {
    const cc = ccCompleteCells(cells);
    if (!cc.length) return { bars: [], mode: 'all' };
    const segments = {};
    CC_PHASES.forEach(ph => {
      segments[ph] = cc.length ? cc.reduce((s, c) => s + Number(c.phases[ph] || 0), 0) / cc.length : 0;
    });
    const total = CC_PHASES.reduce((s, p) => s + segments[p], 0);
    return {
      bars: [{ label: 'All cells', sub: 'n=' + cc.length, segments: segments, total: total, mean: true }],
      mode: 'all',
      n_cells: cc.length
    };
  }

  function ccLayoutStack(W, H, data, title) {
    const padL = 58, padR = 20, padB = 58;
    const legendY = title ? 40 : 12;
    const padT = title ? 72 : 44;
    const plotW = Math.max(20, W - padL - padR), plotH = Math.max(20, H - padT - padB);
    const maxTotal = Math.max(0.001, ...data.bars.map(b => b.total || 0));
    const yMax = maxTotal * 1.12;
    const yTicks = niceTicks(0, yMax, 5);
    return { padL, padR, padT, padB, plotW, plotH, yMax, yTicks, title: title || '', data, legendY };
  }
  function ccColorForPhase(p) { return CC_COLORS[p] || '#888'; }
  function ccLegendStep(W) { return Math.max(40, Math.min(56, (Math.max(200, W) - 28) / CC_PHASES.length)); }
  function ccDrawStack(ctx, W, H, data, opts) {
    opts = opts || {};
    const title = opts.title || '';
    const g = ccLayoutStack(W, H, data, title);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    if (title) { ctx.fillStyle = '#17202a'; const tfs = W < 390 ? 12.5 : (W < 460 ? 14 : 16); ctx.font = '600 ' + tfs + 'px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(title, 14, 25); }
    const Y = v => g.padT + (1 - v / g.yMax) * g.plotH;
    ctx.font = '11px sans-serif';
    g.yTicks.forEach(t => {
      const y = Y(t);
      ctx.strokeStyle = '#eef1f5'; ctx.beginPath(); ctx.moveTo(g.padL, y); ctx.lineTo(g.padL + g.plotW, y); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(fmtTick(t) + ' h', g.padL - 6, y);
    });
    ctx.strokeStyle = '#8a99aa'; ctx.beginPath(); ctx.moveTo(g.padL, g.padT); ctx.lineTo(g.padL, g.padT + g.plotH); ctx.lineTo(g.padL + g.plotW, g.padT + g.plotH); ctx.stroke();
    const bars = data.bars || [];
    if (!bars.length) {
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('No complete cell-cycle timings available for this selection.', W / 2, g.padT + g.plotH / 2);
    } else {
      const n = bars.length;
      const slot = g.plotW / Math.max(1, n);
      const bw = n === 1 ? Math.min(120, Math.max(46, g.plotW * 0.22)) : Math.max(3, Math.min(46, slot * 0.68));
      bars.forEach((b, i) => {
        const cx = g.padL + (i + 0.5) * slot;
        let yCursor = Y(0);
        CC_PHASES.forEach(ph => {
          const val = Number(b.segments[ph]) || 0;
          if (val <= 0) return;
          const h = (val / g.yMax) * g.plotH;
          ctx.fillStyle = ccColorForPhase(ph);
          ctx.fillRect(cx - bw / 2, yCursor - h, bw, h);
          ctx.strokeStyle = 'rgba(255,255,255,0.65)'; ctx.lineWidth = 0.6; ctx.strokeRect(cx - bw / 2, yCursor - h, bw, h);
          yCursor -= h;
        });
        if (b.mean) { ctx.strokeStyle = '#17202a'; ctx.lineWidth = 1.2; ctx.strokeRect(cx - bw / 2, Y(b.total || 0), bw, Y(0) - Y(b.total || 0)); }
        if (n <= 26 || i % Math.ceil(n / 20) === 0) {
          ctx.save(); ctx.translate(cx, g.padT + g.plotH + 8); ctx.rotate(-Math.PI / 4);
          ctx.fillStyle = '#334155'; ctx.font = '10.5px sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
          ctx.fillText(String(b.label), 0, 0); ctx.restore();
        }
      });
    }
    // Dedicated legend row directly under the title (never overlaps title or plot)
    const btnStep = ccLegendStep(W);
    CC_PHASES.forEach((ph, i) => {
      const x = 14 + i * btnStep;
      ctx.fillStyle = CC_COLORS[ph]; ctx.fillRect(x, g.legendY, 13, 13);
      ctx.fillStyle = '#334155'; ctx.font = '12px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(ph, x + 17, g.legendY + 11);
    });
    return g;
  }
  function ccStackSvg(data, title, W, H) {
    W = W || 1000; H = H || 420;
    const padL = 58, padR = 20, padB = 58;
    const legendY = title ? 40 : 12;
    const padT = title ? 72 : 44;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const maxTotal = Math.max(0.001, ...(data.bars || []).map(b => b.total || 0));
    const yMax = maxTotal * 1.12;
    const yTicks = niceTicks(0, yMax, 5);
    const Y = v => padT + (1 - v / yMax) * plotH;
    const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">', '<rect width="100%" height="100%" fill="#ffffff"/>'];
    if (title) parts.push('<text x="14" y="25" font-size="' + (W < 390 ? 12.5 : (W < 460 ? 14 : 16)) + '" font-weight="600" fill="#17202a">' + xe(title) + '</text>');
    yTicks.forEach(t => { const y = Y(t); parts.push('<line x1="' + padL + '" y1="' + fc(y) + '" x2="' + (padL + plotW) + '" y2="' + fc(y) + '" stroke="#eef1f5"/>'); parts.push('<text x="' + (padL - 6) + '" y="' + fc(y + 4) + '" font-size="11" fill="#5d6b7a" text-anchor="end">' + xe(fmtTick(t) + ' h') + '</text>'); });
    parts.push('<path d="M ' + padL + ' ' + padT + ' L ' + padL + ' ' + (padT + plotH) + ' L ' + (padL + plotW) + ' ' + (padT + plotH) + '" fill="none" stroke="#8a99aa"/>');
    const bars = data.bars || [];
    if (bars.length) {
      const n = bars.length, slot = plotW / Math.max(1, n), bw = n === 1 ? Math.min(120, Math.max(46, plotW * 0.22)) : Math.max(3, Math.min(46, slot * 0.68));
      bars.forEach((b, i) => {
        const cx = padL + (i + 0.5) * slot; let yc = Y(0);
        CC_PHASES.forEach(ph => { const val = Number(b.segments[ph]) || 0; if (val <= 0) return; const h = (val / yMax) * plotH; parts.push('<rect x="' + fc(cx - bw / 2) + '" y="' + fc(yc - h) + '" width="' + fc(bw) + '" height="' + fc(h) + '" fill="' + ccColorForPhase(ph) + '" stroke="#ffffff" stroke-width="0.6"/>'); yc -= h; });
        if (b.mean) parts.push('<rect x="' + fc(cx - bw / 2) + '" y="' + fc(Y(b.total || 0)) + '" width="' + fc(bw) + '" height="' + fc(Y(0) - Y(b.total || 0)) + '" fill="none" stroke="#17202a"/>');
        if (n <= 26 || i % Math.ceil(n / 20) === 0) parts.push('<text x="' + fc(cx) + '" y="' + fc(padT + plotH + 22) + '" font-size="10.5" fill="#334155" text-anchor="end" transform="rotate(-35 ' + fc(cx) + ' ' + fc(padT + plotH + 22) + ')">' + xe(b.label) + '</text>');
      });
    } else parts.push('<text x="' + (W / 2) + '" y="' + fc(padT + plotH / 2) + '" font-size="13" fill="#5d6b7a" text-anchor="middle">No complete cell-cycle timings available</text>');
    const svgStep = ccLegendStep(W);
    CC_PHASES.forEach((ph, i) => { const x = 14 + i * svgStep; parts.push('<rect x="' + fc(x) + '" y="' + legendY + '" width="13" height="13" fill="' + CC_COLORS[ph] + '"/><text x="' + fc(x + 17) + '" y="' + (legendY + 11) + '" font-size="12" fill="#334155">' + ph + '</text>'); });
    parts.push('</svg>');
    return parts.join('\n');
  }

  /* ---------------- birth-synchronised marker trajectory plots ---------------- */
  const CC_MARKER_ORDER = ['Cdh1', 'cycA', 'cycE', 'cycB', 'cycD', 'Mass'];
  const CC_MARKER_META = {
    Cdh1: { label: 'Cdh1', color: '#2f9e5f' },
    cycA: { label: 'CycA', color: '#7b3fa0' },
    cycE: { label: 'CycE', color: '#c7b019' },
    cycB: { label: 'CycB', color: '#d64545' },
    cycD: { label: 'CycD', color: '#2f6fb0' },
    Mass: { label: 'Mass', color: '#d9822b' }
  };
  const CC_MARKER_GROUP_DASHES = [[], [8, 4], [2, 3], [10, 4, 2, 4], [4, 3], [12, 4, 2, 4, 2, 4]];
  const CC_MARKER_PHASE_BG = {
    G1: { fill: 'rgba(196,181,253,0.30)', text: '#7c5fb5' },
    S: { fill: 'rgba(134,239,172,0.34)', text: '#2f8a57' },
    G2: { fill: 'rgba(253,186,116,0.34)', text: '#b7791f' },
    M: { fill: 'rgba(147,197,253,0.32)', text: '#2f6fb0' }
  };
  function ccHexToRgba(hex, alpha) {
    const s = String(hex || '').replace('#', '');
    if (s.length !== 6) return 'rgba(47,111,176,' + alpha + ')';
    const r = parseInt(s.slice(0, 2), 16), g = parseInt(s.slice(2, 4), 16), b = parseInt(s.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }
  function ccTruncLabel(s, n) {
    const t = String(s === null || s === undefined ? '' : s);
    return t.length > n ? t.slice(0, Math.max(0, n - 1)) + '…' : t;
  }
  function ccMarkerPhaseBands(cells) {
    let timed = (cells || []).filter(c => c && c.complete === true && c.phases);
    if (!timed.length) timed = ccCompleteCells(cells);
    if (!timed.length) return [];
    const means = {};
    CC_PHASES.forEach(ph => {
      const vals = timed.map(c => Number((c.phases || {})[ph])).filter(v => Number.isFinite(v) && v >= 0);
      means[ph] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    });
    let t = 0;
    const bands = [];
    CC_PHASES.forEach(ph => {
      const d = means[ph];
      if (Number.isFinite(d) && d > 0) {
        bands.push({ phase: ph, label: ph, start_h: t, end_h: t + d });
        t += d;
      }
    });
    return bands;
  }
  function ccMarkerGroupDivides(g) {
    const c = g && g.curves;
    if (!c) return false;
    if (c.n_dividing_cells !== undefined && c.n_dividing_cells !== null && Number.isFinite(Number(c.n_dividing_cells))) {
      return Number(c.n_dividing_cells) > 0;
    }
    if (c.normalized && c.normalized.available) return Number(c.normalized.n_cells || 0) > 0;
    return true; // legacy payload without dividing-cell metadata
  }
  function ccHiddenSet(opts, key) {
    const v = opts && opts[key];
    if (v instanceof Set) return v;
    if (Array.isArray(v)) return new Set(v);
    return new Set();
  }
  function ccMarkerIsHidden(m, gi, opts) {
    const hm = ccHiddenSet(opts, 'hiddenMarkers');
    const hg = ccHiddenSet(opts, 'hiddenGroups');
    return hm.has(m) || hg.has(gi);
  }
  function ccWireMarkerLegend(legendEl, groups, hiddenMarkers, hiddenGroups, redraw) {
    if (!legendEl) return;
    const bind = (el, toggle) => {
      el.addEventListener('click', toggle);
      el.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    };
    legendEl.querySelectorAll('.cc-marker-toggle').forEach(el => {
      const m = el.getAttribute('data-marker');
      if (!m) return;
      bind(el, () => {
        if (hiddenMarkers.has(m)) hiddenMarkers.delete(m); else hiddenMarkers.add(m);
        redraw();
      });
    });
    legendEl.querySelectorAll('.cc-marker-group-toggle').forEach(el => {
      const gi = Number(el.getAttribute('data-group'));
      if (!Number.isFinite(gi)) return;
      bind(el, () => {
        if (hiddenGroups.has(gi)) hiddenGroups.delete(gi); else hiddenGroups.add(gi);
        redraw();
      });
    });
  }
  function ccPrepareMarkerGroups(rawGroups, wantedMode, baseOpts) {
    const allGroups = (rawGroups || []).filter(g => g && g.curves);
    const dividingGroups = allGroups.filter(ccMarkerGroupDivides);
    const nonDividingGroups = allGroups.filter(g => !ccMarkerGroupDivides(g));
    const normGroups = dividingGroups.filter(g => g.curves.normalized && g.curves.normalized.available);
    const normOk = normGroups.length > 0;
    const eff = (wantedMode === 'normalized' && normOk) ? 'normalized' : 'birth';
    if (!allGroups.length) return { groups: [], phaseBands: [], xLabel: 'Time since birth (h)', mode: eff, normalizedAvailable: normOk, noteBits: [] };
    if (eff === 'normalized') {
      const phases = ['G1', 'S', 'G2', 'M'];
      const useGroups = normGroups;
      const skippedNormalized = dividingGroups.filter(g => !(g.curves.normalized && g.curves.normalized.available));
      const norms = useGroups.map(g => g.curves.normalized);
      const commonCycle = norms.reduce((s, n) => s + (Number(n.mean_cycle_h) || 0), 0) / norms.length || 1;
      const avgFrac = {};
      phases.forEach(ph => { avgFrac[ph] = norms.reduce((s, n) => s + (Number((n.phase_fractions || {})[ph]) || 0), 0) / norms.length; });
      const sumF = phases.reduce((s, ph) => s + avgFrac[ph], 0) || 1;
      phases.forEach(ph => { avgFrac[ph] = avgFrac[ph] / sumF; });
      const cumAvg = [0];
      phases.forEach(ph => cumAvg.push(cumAvg[cumAvg.length - 1] + avgFrac[ph]));
      let npts = 81;
      norms.forEach(n => {
        const ss = n.series || {};
        Object.keys(ss).forEach(m => { const pr = ss[m] && ss[m].progress; if (Array.isArray(pr) && pr.length > npts) npts = pr.length; });
      });
      const grid = [];
      for (let i = 0; i < npts; i++) grid.push(i / (npts - 1));
      function mapProgress(p, frac) {
        let targetPhase = 3, q = 1;
        for (let pi = 0; pi < 4; pi++) {
          if (p <= cumAvg[pi + 1] + 1e-12) {
            targetPhase = pi;
            const cd = cumAvg[pi + 1] - cumAvg[pi];
            q = cd > 1e-12 ? (p - cumAvg[pi]) / cd : 0;
            q = Math.max(0, Math.min(1, q));
            break;
          }
        }
        let gs = 0;
        for (let pi = 0; pi < targetPhase; pi++) gs += Number(frac[phases[pi]]) || 0;
        const gd = Number(frac[phases[targetPhase]]) || 0;
        return Math.max(0, Math.min(1, gs + q * gd));
      }
      function interp(xs, ys, x) {
        if (!Array.isArray(xs) || !Array.isArray(ys) || !xs.length || !ys.length) return NaN;
        if (x <= xs[0]) return Number(ys[0]);
        if (x >= xs[xs.length - 1]) return Number(ys[ys.length - 1]);
        for (let i = 0; i < xs.length - 1; i++) {
          if (x <= xs[i + 1] + 1e-12) {
            const w = xs[i + 1] > xs[i] ? (x - xs[i]) / (xs[i + 1] - xs[i]) : 0;
            const a = Number(ys[i]), b = Number(ys[i + 1]);
            if (Number.isFinite(a) && Number.isFinite(b)) return a + w * (b - a);
            return Number.isFinite(a) ? a : b;
          }
        }
        return Number(ys[ys.length - 1]);
      }
      const outGroups = useGroups.map((g, gi) => {
        const n = norms[gi];
        const frac = n.phase_fractions || avgFrac;
        const seriesOut = {};
        Object.keys(n.series || {}).forEach(m => {
          const sr = n.series[m];
          const progArr = (Array.isArray(sr.progress) && sr.progress.length) ? sr.progress.map(Number) : (sr.t_h || []).map(t => Number(t) / (Number(n.mean_cycle_h) || 1));
          const tOut = [], pOut = [], meanOut = [], sdOut = [], nOut = [];
          grid.forEach(p => {
            const gp = mapProgress(p, frac);
            const mv = interp(progArr, sr.mean || [], gp);
            if (!Number.isFinite(mv)) return;
            const sdv = interp(progArr, sr.sd || [], gp);
            const nv = interp(progArr, sr.n || [], gp);
            tOut.push(Number((p * commonCycle).toFixed(4)));
            pOut.push(Number(p.toFixed(6)));
            meanOut.push(Number(mv.toFixed(6)));
            sdOut.push(Number.isFinite(sdv) && sdv >= 0 ? Number(sdv.toFixed(6)) : 0);
            nOut.push(Number.isFinite(nv) ? Math.round(nv) : 0);
          });
          seriesOut[m] = { t_h: tOut, progress: pOut, mean: meanOut, sd: sdOut, n: nOut };
        });
        return { label: g.label, curves: { series: seriesOut, mode: 'phase_normalized', mean_cycle_h: commonCycle } };
      });
      const phaseBands = [];
      let st = 0;
      phases.forEach(ph => {
        const en = st + avgFrac[ph] * commonCycle;
        if (en > st + 1e-9) phaseBands.push({ phase: ph, label: ph, start_h: st, end_h: en });
        st = en;
      });
      const noteBits = [];
      if (useGroups.length === 1 && allGroups.length === 1) {
        const n0 = norms[0];
        noteBits.push((n0.note || ('Average cell over ' + (n0.n_cells || 0) + ' complete dividing cells.')) + ' Phase background shows mean phase durations.');
      } else {
        if (useGroups.length === 1) noteBits.push((norms[0].note || ('Average cell over ' + (norms[0].n_cells || 0) + ' complete dividing cells.')) + ' Phase background shows mean phase durations.');
        else noteBits.push('Average cell: individual cells aligned at G1/S, S/G2 and G2/M transitions and averaged per run; common average-cycle axis uses the mean cycle duration across runs (' + fmt(commonCycle, 2) + ' h).');
        noteBits.push('Complete dividing cells per run: ' + useGroups.map((g, gi) => g.label + ' n=' + (norms[gi].n_cells || 0)).join(', ') + '.');
      }
      if (skippedNormalized.length) noteBits.push('Skipped (no complete dividing cells for an average cell): ' + skippedNormalized.map(g => g.label || '').join(', ') + '.');
      if (nonDividingGroups.length) noteBits.push('Skipped (no dividing cells): ' + nonDividingGroups.map(g => g.label || '').join(', ') + '.');
      return { groups: outGroups, phaseBands: phaseBands, xLabel: 'Average cell-cycle time (h)', mode: eff, normalizedAvailable: true, noteBits: noteBits, commonCycle: commonCycle, skipped: skippedNormalized.concat(nonDividingGroups).map(g => g.label || '') };
    }
    // raw time-since-birth / population-mean fallback: exclude simulations with no dividing cells
    const useGroups = dividingGroups;
    const skipNote = nonDividingGroups.length ? ['Skipped (no dividing cells): ' + nonDividingGroups.map(g => g.label || '').join(', ') + '.'] : [];
    if (!useGroups.length) {
      return { groups: [], phaseBands: [], xLabel: 'Time since birth (h)', mode: 'birth', normalizedAvailable: normOk, noteBits: skipNote, skipped: nonDividingGroups.map(g => g.label || '') };
    }
    const mode0 = (useGroups[0].curves && useGroups[0].curves.mode) || 'birth_synchronized';
    const xLabel = (mode0 === 'population_mean' || mode0 === 'mixed') ? 'Time (h)' : 'Time since birth (h)';
    return { groups: useGroups, phaseBands: [], xLabel: xLabel, mode: 'birth', normalizedAvailable: normOk, noteBits: skipNote, skipped: nonDividingGroups.map(g => g.label || '') };
  }
  function ccMarkerPresent(groups, opts) {
    opts = opts || {};
    const present = [];
    CC_MARKER_ORDER.forEach(m => {
      let has = false;
      (groups || []).forEach((g, gi) => {
        if (ccMarkerIsHidden(m, gi, opts)) return;
        const sr = g && g.curves && g.curves.series && g.curves.series[m];
        if (!sr || !Array.isArray(sr.t_h)) return;
        for (let i = 0; i < sr.t_h.length; i++) {
          if (Number.isFinite(Number(sr.t_h[i])) && Number.isFinite(Number(sr.mean && sr.mean[i]))) { has = true; break; }
        }
      });
      if (has) present.push(m);
    });
    return present;
  }
  function ccMarkerLayout(W, H, groups, opts) {
    opts = opts || {};
    const title = opts.title ? String(opts.title) : '';
    const embeddedLegend = !!opts.embeddedLegend;
    const hasBands = Array.isArray(opts.phaseBands) && opts.phaseBands.length > 0;
    const padL = 62;
    const padB = 44;
    const padT = title ? 44 : (hasBands ? 34 : 16);
    const padR = embeddedLegend ? 198 : 16;
    const plotW = Math.max(20, W - padL - padR);
    const plotH = Math.max(20, H - padT - padB);
    let xMax = 0, yMax = 0;
    const presentMarkers = ccMarkerPresent(groups, opts);
    const hiddenM = ccHiddenSet(opts, 'hiddenMarkers');
    const hiddenG = ccHiddenSet(opts, 'hiddenGroups');
    (groups || []).forEach((g, gi) => {
      if (hiddenG.has(gi)) return;
      const ss = g && g.curves && g.curves.series;
      if (!ss) return;
      CC_MARKER_ORDER.forEach(m => {
        if (hiddenM.has(m)) return;
        const sr = ss[m];
        if (!sr || !Array.isArray(sr.t_h)) return;
        for (let i = 0; i < sr.t_h.length; i++) {
          const t = Number(sr.t_h[i]), mv = Number(sr.mean && sr.mean[i]);
          if (!Number.isFinite(t) || !Number.isFinite(mv)) continue;
          if (t > xMax) xMax = t;
          let hi = mv;
          const sd = Number(sr.sd && sr.sd[i]);
          if (opts.showSd && Number.isFinite(sd) && sd >= 0) hi = mv + sd;
          if (hi > yMax) yMax = hi;
        }
      });
    });
    (opts.phaseBands || []).forEach(b => { if (Number(b.end_h) > xMax) xMax = Number(b.end_h); });
    if (!(xMax > 0)) xMax = 1;
    xMax = xMax * 1.02;
    if (!(yMax > 0)) yMax = 1;
    yMax = yMax * 1.08;
    return {
      W, H, padL, padR, padT, padB, plotW, plotH, xMax, yMax,
      title, embeddedLegend, presentMarkers,
      xTicks: niceTicks(0, xMax, 6), yTicks: niceTicks(0, yMax, 5)
    };
  }
  function ccMarkerBandPoints(sr, g, opts) {
    const pts = [];
    const ts = sr && Array.isArray(sr.t_h) ? sr.t_h : [];
    for (let i = 0; i < ts.length; i++) {
      const t = Number(ts[i]), mv = Number(sr.mean && sr.mean[i]);
      if (!Number.isFinite(t) || !Number.isFinite(mv)) continue;
      const sdv = Number(sr.sd && sr.sd[i]);
      if (!Number.isFinite(sdv) || sdv < 0) continue;
      pts.push([t, Math.max(0, mv - sdv), mv + sdv]);
    }
    return pts;
  }
  function ccDrawMarkerPlot(ctx, W, H, groups, opts) {
    opts = opts || {};
    const g = ccMarkerLayout(W, H, groups, opts);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    if (g.title) {
      ctx.fillStyle = '#17202a'; ctx.font = '600 ' + (W < 420 ? 13 : 15) + 'px sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(g.title, 14, 24);
    }
    const X = t => g.padL + (t / g.xMax) * g.plotW;
    const Y = v => g.padT + (1 - (v / g.yMax)) * g.plotH;
    /* phase background bands */
    (opts.phaseBands || []).forEach(b => {
      const st = Math.max(0, Number(b.start_h)), en = Math.min(g.xMax, Number(b.end_h));
      if (!(en > st) || !CC_MARKER_PHASE_BG[b.phase]) return;
      const bg = CC_MARKER_PHASE_BG[b.phase];
      ctx.fillStyle = bg.fill;
      ctx.fillRect(X(st), g.padT, Math.max(0, X(en) - X(st)), g.plotH);
      const cx = X((st + en) / 2);
      if (X(en) - X(st) > 26) {
        ctx.fillStyle = bg.text; ctx.font = '600 ' + (W < 420 ? 11 : 13) + 'px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText(b.label || b.phase, cx, g.padT + 5);
      }
    });
    /* grid + axes */
    ctx.font = '11px sans-serif';
    g.yTicks.forEach(t => {
      const y = Y(t);
      ctx.strokeStyle = '#e9eef4'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(g.padL, y); ctx.lineTo(g.padL + g.plotW, y); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(fmtTick(t), g.padL - 7, y);
    });
    g.xTicks.forEach(t => {
      const x = X(t);
      ctx.strokeStyle = '#e9eef4'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, g.padT); ctx.lineTo(x, g.padT + g.plotH); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText(fmtTick(t), x, g.padT + g.plotH + 7);
    });
    ctx.strokeStyle = '#8a99aa'; ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(g.padL, g.padT); ctx.lineTo(g.padL, g.padT + g.plotH); ctx.lineTo(g.padL + g.plotW, g.padT + g.plotH); ctx.stroke();
    if (opts.xLabel !== false) {
      ctx.fillStyle = '#334155'; ctx.font = '12.5px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.fillText(opts.xLabel || 'Time since birth (h)', g.padL + g.plotW / 2, H - 3);
    }
    ctx.fillStyle = '#334155'; ctx.font = '12.5px sans-serif';
    ctx.save(); ctx.translate(15, g.padT + g.plotH / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(opts.yLabel || 'Simulated abundance (AU)', 0, 0); ctx.restore();
    const singleGroup = (groups || []).length === 1;
    /* mean ± SD shaded bands (below lines) */
    const hiddenMarkersDraw = ccHiddenSet(opts, 'hiddenMarkers');
    const hiddenGroupsDraw = ccHiddenSet(opts, 'hiddenGroups');
    if (opts.showSd) {
      (groups || []).forEach((grp, gi) => {
        if (hiddenGroupsDraw.has(gi)) return;
        const ss = grp && grp.curves && grp.curves.series; if (!ss) return;
        CC_MARKER_ORDER.forEach(m => {
          if (hiddenMarkersDraw.has(m)) return;
          const sr = ss[m]; if (!sr) return;
          const pts = ccMarkerBandPoints(sr, grp, opts);
          if (pts.length < 2) return;
          const color = (CC_MARKER_META[m] && CC_MARKER_META[m].color) || '#2f6fb0';
          ctx.save();
          ctx.fillStyle = ccHexToRgba(color, singleGroup ? 0.18 : 0.09);
          ctx.beginPath();
          let first = true;
          pts.forEach(p => { const px = X(p[0]), py = Y(p[2]); if (first) { ctx.moveTo(px, py); first = false; } else ctx.lineTo(px, py); });
          for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(X(pts[i][0]), Y(pts[i][1]));
          ctx.closePath(); ctx.fill(); ctx.restore();
        });
      });
    }
    /* mean lines */
    (groups || []).forEach((grp, gi) => {
      if (hiddenGroupsDraw.has(gi)) return;
      const ss = grp && grp.curves && grp.curves.series; if (!ss) return;
      const dash = (groups || []).length > 1 ? CC_MARKER_GROUP_DASHES[gi % CC_MARKER_GROUP_DASHES.length] : [];
      CC_MARKER_ORDER.forEach(m => {
        if (hiddenMarkersDraw.has(m)) return;
        const sr = ss[m]; if (!sr || !Array.isArray(sr.t_h) || !sr.t_h.length) return;
        const color = (CC_MARKER_META[m] && CC_MARKER_META[m].color) || '#2f6fb0';
        ctx.save();
        ctx.strokeStyle = color; ctx.lineWidth = 2.4; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        if (dash.length) ctx.setLineDash(dash.slice());
        ctx.beginPath();
        let pen = false;
        for (let i = 0; i < sr.t_h.length; i++) {
          const t = Number(sr.t_h[i]), mv = Number(sr.mean && sr.mean[i]);
          if (!Number.isFinite(t) || !Number.isFinite(mv)) { pen = false; continue; }
          const px = X(t), py = Y(mv);
          if (!pen) { ctx.moveTo(px, py); pen = true; } else ctx.lineTo(px, py);
        }
        ctx.stroke(); ctx.restore();
      });
    });
    if (!g.presentMarkers.length) {
      ctx.fillStyle = '#5d6b7a'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('No lines selected — click a legend pill below to show a marker.', g.padL + g.plotW / 2, g.padT + g.plotH / 2);
    }
    /* embedded legend for exports */
    if (g.embeddedLegend) {
      let lx = g.padL + g.plotW + 16, ly = g.padT + 6;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      g.presentMarkers.forEach(m => {
        const meta = CC_MARKER_META[m] || { label: m, color: '#334155' };
        ctx.strokeStyle = meta.color; ctx.lineWidth = 2.5; ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 24, ly); ctx.stroke();
        ctx.fillStyle = '#17202a'; ctx.font = '12px sans-serif'; ctx.fillText(meta.label, lx + 31, ly + 1);
        ly += 19;
      });
      if ((groups || []).length > 1) {
        ly += 8;
        (groups || []).forEach((grp, gi) => {
          if (hiddenGroupsDraw.has(gi)) return;
          const dash = CC_MARKER_GROUP_DASHES[gi % CC_MARKER_GROUP_DASHES.length];
          ctx.strokeStyle = '#334155'; ctx.lineWidth = 2; if (dash.length) ctx.setLineDash(dash.slice()); else ctx.setLineDash([]);
          ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 24, ly); ctx.stroke(); ctx.setLineDash([]);
          ctx.fillStyle = '#334155'; ctx.font = '11.5px sans-serif';
          ctx.fillText(ccTruncLabel(grp.label || ('Group ' + (gi + 1)), 25), lx + 31, ly + 1);
          ly += 18;
        });
      }
      ctx.setLineDash([]);
    }
    ctx.canvas._ccMarkerGeom = g;
    return g;
  }
  function ccMarkerSvg(groups, opts, W, H) {
    opts = opts || {};
    W = W || 1100; H = H || 460;
    const g = ccMarkerLayout(W, H, groups, Object.assign({}, opts, { embeddedLegend: true }));
    const X = t => g.padL + (t / g.xMax) * g.plotW;
    const Y = v => g.padT + (1 - (v / g.yMax)) * g.plotH;
    const parts = ['<?xml version="1.0" encoding="UTF-8"?>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">',
      '<defs><clipPath id="ccMarkerPlotClip"><rect x="' + g.padL + '" y="' + g.padT + '" width="' + g.plotW + '" height="' + g.plotH + '"/></clipPath></defs>',
      '<rect width="100%" height="100%" fill="#ffffff"/>'];
    if (g.title) parts.push('<text x="14" y="24" font-size="15" font-weight="600" fill="#17202a">' + xe(g.title) + '</text>');
    (opts.phaseBands || []).forEach(b => {
      const st = Math.max(0, Number(b.start_h)), en = Math.min(g.xMax, Number(b.end_h));
      if (!(en > st) || !CC_MARKER_PHASE_BG[b.phase]) return;
      const bg = CC_MARKER_PHASE_BG[b.phase];
      const x0 = X(st), x1 = X(en);
      parts.push('<rect x="' + fc(x0) + '" y="' + g.padT + '" width="' + fc(x1 - x0) + '" height="' + g.plotH + '" fill="' + bg.fill + '"/>');
      if (x1 - x0 > 26) parts.push('<text x="' + fc((x0 + x1) / 2) + '" y="' + (g.padT + 18) + '" font-size="13" font-weight="600" fill="' + bg.text + '" text-anchor="middle">' + xe(b.label || b.phase) + '</text>');
    });
    g.yTicks.forEach(t => {
      const y = Y(t);
      parts.push('<line x1="' + g.padL + '" y1="' + fc(y) + '" x2="' + (g.padL + g.plotW) + '" y2="' + fc(y) + '" stroke="#e9eef4"/>');
      parts.push('<text x="' + (g.padL - 7) + '" y="' + fc(y + 4) + '" font-size="11" fill="#5d6b7a" text-anchor="end">' + xe(fmtTick(t)) + '</text>');
    });
    g.xTicks.forEach(t => {
      const x = X(t);
      parts.push('<line x1="' + fc(x) + '" y1="' + g.padT + '" x2="' + fc(x) + '" y2="' + (g.padT + g.plotH) + '" stroke="#e9eef4"/>');
      parts.push('<text x="' + fc(x) + '" y="' + fc(g.padT + g.plotH + 18) + '" font-size="11" fill="#5d6b7a" text-anchor="middle">' + xe(fmtTick(t)) + '</text>');
    });
    parts.push('<path d="M ' + g.padL + ' ' + g.padT + ' L ' + g.padL + ' ' + (g.padT + g.plotH) + ' L ' + (g.padL + g.plotW) + ' ' + (g.padT + g.plotH) + '" fill="none" stroke="#8a99aa"/>');
    if (opts.xLabel !== false) parts.push('<text x="' + fc(g.padL + g.plotW / 2) + '" y="' + (H - 6) + '" font-size="12.5" fill="#334155" text-anchor="middle">' + xe(opts.xLabel || 'Time since birth (h)') + '</text>');
    parts.push('<text transform="translate(16 ' + fc(g.padT + g.plotH / 2) + ') rotate(-90)" font-size="12.5" fill="#334155" text-anchor="middle">' + xe(opts.yLabel || 'Simulated abundance (AU)') + '</text>');
    parts.push('<g clip-path="url(#ccMarkerPlotClip)">');
    const singleGroup = (groups || []).length === 1;
    const hiddenMSvg = ccHiddenSet(opts, 'hiddenMarkers');
    const hiddenGSvg = ccHiddenSet(opts, 'hiddenGroups');
    if (opts.showSd) {
      (groups || []).forEach((grp, gi) => {
        if (hiddenGSvg.has(gi)) return;
        const ss = grp && grp.curves && grp.curves.series; if (!ss) return;
        CC_MARKER_ORDER.forEach(m => {
          if (hiddenMSvg.has(m)) return;
          const sr = ss[m]; if (!sr) return;
          const pts = ccMarkerBandPoints(sr, grp, opts);
          if (pts.length < 2) return;
          const color = (CC_MARKER_META[m] && CC_MARKER_META[m].color) || '#2f6fb0';
          const up = pts.map(p => fc(X(p[0])) + ',' + fc(Y(p[2])));
          const lo = pts.slice().reverse().map(p => fc(X(p[0])) + ',' + fc(Y(p[1])));
          parts.push('<polygon points="' + up.concat(lo).join(' ') + '" fill="' + color + '" fill-opacity="' + (singleGroup ? 0.18 : 0.09) + '" stroke="none"/>');
        });
      });
    }
    (groups || []).forEach((grp, gi) => {
      if (hiddenGSvg.has(gi)) return;
      const ss = grp && grp.curves && grp.curves.series; if (!ss) return;
      const dash = (groups || []).length > 1 ? CC_MARKER_GROUP_DASHES[gi % CC_MARKER_GROUP_DASHES.length] : [];
      CC_MARKER_ORDER.forEach(m => {
        if (hiddenMSvg.has(m)) return;
        const sr = ss[m]; if (!sr || !Array.isArray(sr.t_h) || !sr.t_h.length) return;
        const color = (CC_MARKER_META[m] && CC_MARKER_META[m].color) || '#2f6fb0';
        const pts = [];
        for (let i = 0; i < sr.t_h.length; i++) {
          const t = Number(sr.t_h[i]), mv = Number(sr.mean && sr.mean[i]);
          if (Number.isFinite(t) && Number.isFinite(mv)) pts.push(fc(X(t)) + ',' + fc(Y(mv)));
        }
        if (pts.length) parts.push('<polyline fill="none" stroke="' + color + '" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"' + (dash.length ? ' stroke-dasharray="' + dash.join(' ') + '"' : '') + ' points="' + pts.join(' ') + '"/>');
      });
    });
    parts.push('</g>');
    if (!g.presentMarkers.length) {
      parts.push('<text x="' + fc(g.padL + g.plotW / 2) + '" y="' + fc(g.padT + g.plotH / 2) + '" font-size="13" fill="#5d6b7a" text-anchor="middle">No lines selected — click a legend pill below to show a marker.</text>');
    }
    /* embedded legend */
    let lx = g.padL + g.plotW + 16, ly = g.padT + 6;
    g.presentMarkers.forEach(m => {
      const meta = CC_MARKER_META[m] || { label: m, color: '#334155' };
      parts.push('<line x1="' + fc(lx) + '" y1="' + fc(ly) + '" x2="' + fc(lx + 24) + '" y2="' + fc(ly) + '" stroke="' + meta.color + '" stroke-width="2.5"/>');
      parts.push('<text x="' + fc(lx + 31) + '" y="' + fc(ly + 4) + '" font-size="12" fill="#17202a">' + xe(meta.label) + '</text>');
      ly += 19;
    });
    if ((groups || []).length > 1) {
      ly += 8;
      (groups || []).forEach((grp, gi) => {
        if (hiddenGSvg.has(gi)) return;
        const dash = CC_MARKER_GROUP_DASHES[gi % CC_MARKER_GROUP_DASHES.length];
        parts.push('<line x1="' + fc(lx) + '" y1="' + fc(ly) + '" x2="' + fc(lx + 24) + '" y2="' + fc(ly) + '" stroke="#334155" stroke-width="2"' + (dash.length ? ' stroke-dasharray="' + dash.join(' ') + '"' : '') + '/>');
        parts.push('<text x="' + fc(lx + 31) + '" y="' + fc(ly + 4) + '" font-size="11.5" fill="#334155">' + xe(ccTruncLabel(grp.label || ('Group ' + (gi + 1)), 25)) + '</text>');
        ly += 18;
      });
    }
    parts.push('</svg>');
    return parts.join('\n');
  }
  function ccMarkerLegendHtml(groups, opts) {
    const hiddenM = ccHiddenSet(opts, 'hiddenMarkers');
    const hiddenG = ccHiddenSet(opts, 'hiddenGroups');
    const present = ccMarkerPresent(groups, {});
    const bits = present.map(m => {
      const meta = CC_MARKER_META[m] || { label: m, color: '#334155' };
      const off = hiddenM.has(m);
      const style = 'cursor:pointer;user-select:none' + (off ? ';opacity:0.35;text-decoration:line-through' : '');
      return '<span class="legend-chip cc-marker-toggle' + (off ? ' off' : '') + '" role="button" tabindex="0" data-marker="' + xe(m) + '" title="Click to ' + (off ? 'show' : 'hide') + ' ' + xe(meta.label) + '" style="' + style + '"><span class="swatch" style="background:' + meta.color + '"></span>' + xe(meta.label) + '</span>';
    });
    if ((groups || []).length > 1) {
      groups.forEach((grp, gi) => {
        const dash = CC_MARKER_GROUP_DASHES[gi % CC_MARKER_GROUP_DASHES.length];
        const styleBar = dash.length ? ('background:repeating-linear-gradient(90deg,#334155 0 5px,transparent 5px 8px);height:2px;width:26px;display:inline-block') : 'background:#334155;height:2px;width:26px;display:inline-block';
        const off = hiddenG.has(gi);
        const label = grp.label || ('Group ' + (gi + 1));
        const style = 'display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:#334155;cursor:pointer;user-select:none' + (off ? ';opacity:0.35;text-decoration:line-through' : '');
        bits.push('<span class="cc-marker-group-toggle' + (off ? ' off' : '') + '" role="button" tabindex="0" data-group="' + gi + '" title="Click to ' + (off ? 'show' : 'hide') + ' ' + xe(label) + '" style="' + style + '"><span style="' + styleBar + '"></span>' + xe(label) + '</span>');
      });
    }
    return bits.join('');
  }
  function ccMarkerCsvLines(groups, opts) {
    const hiddenM = ccHiddenSet(opts, 'hiddenMarkers');
    const hiddenG = ccHiddenSet(opts, 'hiddenGroups');
    const lines = ['group,marker,t_h,mean,sd,n'];
    (groups || []).forEach((grp, gi) => {
      if (hiddenG.has(gi)) return;
      const ss = grp && grp.curves && grp.curves.series; if (!ss) return;
      CC_MARKER_ORDER.forEach(m => {
        if (hiddenM.has(m)) return;
        const sr = ss[m]; if (!sr || !Array.isArray(sr.t_h)) return;
        for (let i = 0; i < sr.t_h.length; i++) {
          const vals = [grp.label || '', m, sr.t_h[i], sr.mean ? sr.mean[i] : '', sr.sd ? sr.sd[i] : '', sr.n ? sr.n[i] : ''];
          lines.push(vals.map(v => {
            if (v === null || v === undefined) return '';
            const s = String(v);
            return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
          }).join(','));
        }
      });
    });
    return lines;
  }
  function ccMarkerOffscreen(groups, opts, W, H) {
    W = W || 1100; H = H || 460;
    return ccOffscreen(W, H, (ctx, w, h) => ccDrawMarkerPlot(ctx, w, h, groups, Object.assign({}, opts, { embeddedLegend: true })));
  }

  function ccHeatLayout(W, H, rows, maxT, title) {
    const legendRight = W >= 660;
    const padL = 46, padR = legendRight ? 132 : 20, padB = 40;
    const legendY = title ? 42 : 14;
    const padT = legendRight ? (title ? 46 : 22) : (title ? 74 : 46);
    const plotW = Math.max(20, W - padL - padR), plotH = Math.max(20, H - padT - padB);
    return { padL, padR, padT, padB, plotW, plotH, maxT: Math.max(0.1, maxT), title: title || '', rows: rows || [], legendRight, legendY };
  }
  /* Arrange heat-map rows as a lineage tree (icicle bands):
     each cell spans its lifetime horizontally in the vertical band inherited from its
     mother; when it divides, daughters follow immediately in time and split that band
     into equal-by-leaf-count thinner sub-bands.  The founder of a 3-division clone of
     8 cells is 8 units high, daughters 4, granddaughters 2, great-granddaughters 1. */
  function ccHeatLineageLayout(rows, cellsMeta) {
    const metaById = new Map();
    (cellsMeta || []).forEach(c => {
      if (c && c.id !== undefined && c.id !== null) metaById.set(String(c.id), c);
    });
    const nodes = (rows || []).map(r => {
      const m = metaById.get(String(r.id)) || {};
      const parentRaw = (r.parent !== undefined && r.parent !== null) ? r.parent : m.parent;
      const hasParent = parentRaw !== undefined && parentRaw !== null && parentRaw !== '' && Number(parentRaw) !== 0;
      return Object.assign({}, r, {
        parent: hasParent ? parentRaw : null,
        founder: (r.founder !== undefined && r.founder !== null) ? r.founder : m.founder,
        gen: (r.gen !== undefined && r.gen !== null) ? r.gen : m.gen
      });
    });
    const byId = new Map(nodes.map(n => [String(n.id), n]));
    const childMap = new Map();
    const roots = [];
    nodes.forEach(n => {
      const pid = n.parent === null ? null : String(n.parent);
      if (pid && pid !== String(n.id) && byId.has(pid)) {
        if (!childMap.has(pid)) childMap.set(pid, []);
        childMap.get(pid).push(n);
      } else {
        roots.push(n);
      }
    });
    const sortKids = (a, b) => ((Number(a.birth_h) || 0) - (Number(b.birth_h) || 0)) || ((Number(a.id) || 0) - (Number(b.id) || 0));
    roots.sort((a, b) => ((Number(a.founder) || 0) - (Number(b.founder) || 0)) || ((Number(a.birth_h) || 0) - (Number(b.birth_h) || 0)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
    childMap.forEach(list => list.sort(sortKids));
    const visiting = new Set();
    function weight(n) {
      if (n.weight !== undefined) return n.weight;
      const key = String(n.id);
      if (visiting.has(key)) return 1;
      visiting.add(key);
      const kids = childMap.get(key) || [];
      let w = 0;
      if (kids.length) kids.forEach(k => { w += weight(k); });
      else w = 1;
      visiting.delete(key);
      n.weight = Math.max(1, w);
      return n.weight;
    }
    roots.forEach(weight);
    const ordered = [];
    const placed = new Set();
    let cursor = 0;
    function assign(n, top) {
      const key = String(n.id);
      if (placed.has(key)) return top;
      placed.add(key);
      const kids = (childMap.get(key) || []).filter(k => !placed.has(String(k.id)));
      n.top = top;
      n.weight = kids.length ? kids.reduce((s, k) => s + weight(k), 0) : 1;
      ordered.push(n);
      let off = top;
      kids.forEach(k => {
        const kw = weight(k);
        assign(k, off);
        off += kw;
      });
      return off;
    }
    roots.forEach(r => { cursor = assign(r, cursor); });
    nodes.forEach(n => {
      if (!placed.has(String(n.id))) cursor = assign(n, cursor);
    });
    const totalUnits = Math.max(1, cursor);
    ordered.forEach(n => { if (n.weight === undefined) n.weight = 1; n.totalUnits = totalUnits; });
    return { rows: ordered, roots: roots, totalUnits: totalUnits };
  }
  function ccHeatRowGeometry(rows, plotH) {
    const list = rows || [];
    let hasLayout = false;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && Number.isFinite(Number(list[i].top)) && Number.isFinite(Number(list[i].weight))) { hasLayout = true; break; }
    }
    let total = hasLayout ? 0 : Math.max(1, list.length);
    if (hasLayout) {
      list.forEach(r => { total = Math.max(total, Number(r.top) + Number(r.weight)); });
      total = Math.max(1, total);
    }
    const rowH = plotH / total;
    return {
      hasLayout: hasLayout,
      total: total,
      rowH: rowH,
      band: (r, i) => {
        const top = hasLayout ? Number(r.top) : i;
        const wt = hasLayout ? Math.max(1e-9, Number(r.weight)) : 1;
        return { y0: top * rowH, y1: (top + wt) * rowH, h: wt * rowH };
      }
    };
  }
  function ccDrawHeat(ctx, W, H, rows, maxT, opts) {
    opts = opts || {};
    const title = opts.title || '';
    const dpr = opts.dpr || 1;
    const g = ccHeatLayout(W, H, rows, maxT, title);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    if (title) { ctx.fillStyle = '#17202a'; ctx.font = '600 ' + (W < 390 ? 11.5 : (W < 460 ? 13 : 15)) + 'px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(title, 14, 24); }
    const X = t => g.padL + (t / g.maxT) * g.plotW;
    const n = rows.length;
    const rg = ccHeatRowGeometry(rows, g.plotH);
    const xticks = niceTicks(0, g.maxT, 6);
    /* everything inside the plot rectangle is clipped so thin rows can never spill below/outside the axes */
    ctx.save();
    ctx.beginPath(); ctx.rect(g.padL, g.padT, g.plotW, g.plotH); ctx.clip();
    ctx.font = '11px sans-serif';
    xticks.forEach(t => {
      const x = X(t);
      ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, g.padT); ctx.lineTo(x, g.padT + g.plotH); ctx.stroke();
    });
    const rowBands = [];
    rows.forEach((c, i) => {
      const b = rg.band(c, i);
      const y0 = g.padT + b.y0;
      const h = Math.max(0.2, b.h);
      let minStart = Infinity, maxEnd = -Infinity;
      (c.segments || []).forEach(seg => {
        const st = Math.max(0, Number(seg.start_h)), en = Math.min(g.maxT, Number(seg.end_h));
        if (!(en > st) || !CC_COLORS[seg.phase]) return;
        ctx.fillStyle = CC_COLORS[seg.phase];
        ctx.fillRect(X(st), y0, Math.max(0.35, X(en) - X(st)), h);
        if (st < minStart) minStart = st;
        if (en > maxEnd) maxEnd = en;
      });
      if (maxEnd > minStart) {
        ctx.strokeStyle = 'rgba(15,23,42,0.28)'; ctx.lineWidth = 0.6;
        const x0 = X(minStart), w = Math.max(0.5, X(maxEnd) - x0);
        ctx.strokeRect(x0 + 0.3, y0 + 0.3, Math.max(0.4, w - 0.6), Math.max(0.4, h - 0.6));
      }
      rowBands.push({ row: c, y0: y0, y1: y0 + h, h: h });
    });
    ctx.restore();
    ctx.strokeStyle = '#8a99aa'; ctx.lineWidth = 1; ctx.strokeRect(g.padL, g.padT, g.plotW, g.plotH);
    ctx.font = '11px sans-serif';
    xticks.forEach(t => {
      const x = X(t);
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText(fmtTick(t) + ' h', x, g.padT + g.plotH + 8);
    });
    // legend: right column on wide canvases, dedicated row under title on narrow ones
    if (g.legendRight) {
      const lx = g.padL + g.plotW + 14;
      let ly = g.padT + 4;
      CC_PHASES.forEach(ph => {
        ctx.fillStyle = CC_COLORS[ph]; ctx.fillRect(lx, ly, 16, 15);
        ctx.fillStyle = '#334155'; ctx.font = '12px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(ph, lx + 22, ly + 8);
        ly += 25;
      });
      ctx.fillStyle = '#5d6b7a'; ctx.font = '11px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(n + ' cells', lx, ly + 6);
      ctx.fillText(rg.total + ' leaf lanes', lx, ly + 20);
    } else {
      const step = Math.max(44, Math.min(56, (W - 2 * g.padL) / CC_PHASES.length));
      CC_PHASES.forEach((ph, i) => {
        const x = g.padL + i * step;
        ctx.fillStyle = CC_COLORS[ph]; ctx.fillRect(x, g.legendY, 12, 12);
        ctx.fillStyle = '#334155'; ctx.font = '11px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        ctx.fillText(ph, x + 16, g.legendY + 10);
      });
      if (W >= 430) {
        ctx.fillStyle = '#5d6b7a'; ctx.font = '10.5px sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'alphabetic';
        ctx.fillText(n + ' cells', W - 14, g.legendY + 10);
      }
    }
    // store geometry for hover
    if (opts.canvas) {
      opts.canvas._heatGeom = { g, rows, rowBands, rowH: rg.rowH, total: rg.total, hasLayout: rg.hasLayout, X, dpr };
    }
  }
  function ccHeatSvg(rows, maxT, title, W, H) {
    W = W || 1000; H = H || 460;
    const g = ccHeatLayout(W, H, rows, maxT, title);
    const padL = g.padL, padT = g.padT, plotW = g.plotW, plotH = g.plotH;
    const X = t => padL + (t / Math.max(0.1, maxT)) * plotW;
    const rg = ccHeatRowGeometry(rows, plotH);
    const n = rows.length;
    const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">',
      '<defs><clipPath id="ccHeatPlotClip"><rect x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + plotH + '"/></clipPath></defs>',
      '<rect width="100%" height="100%" fill="#ffffff"/>'];
    if (title) parts.push('<text x="14" y="24" font-size="' + (W < 390 ? 11.5 : (W < 460 ? 13 : 15)) + '" font-weight="600" fill="#17202a">' + xe(title) + '</text>');
    niceTicks(0, maxT, 6).forEach(t => {
      const x = X(t);
      parts.push('<line x1="' + fc(x) + '" y1="' + padT + '" x2="' + fc(x) + '" y2="' + (padT + plotH) + '" stroke="#eef1f5"/>');
      parts.push('<text x="' + fc(x) + '" y="' + fc(padT + plotH + 20) + '" font-size="11" fill="#5d6b7a" text-anchor="middle">' + xe(fmtTick(t) + ' h') + '</text>');
    });
    parts.push('<g clip-path="url(#ccHeatPlotClip)">');
    rows.forEach((c, i) => {
      const b = rg.band(c, i);
      const y0 = padT + b.y0, h = Math.max(0.2, b.h);
      let minStart = Infinity, maxEnd = -Infinity;
      (c.segments || []).forEach(seg => {
        const st = Math.max(0, Number(seg.start_h)), en = Math.min(maxT, Number(seg.end_h));
        if (!(en > st) || !CC_COLORS[seg.phase]) return;
        parts.push('<rect x="' + fc(X(st)) + '" y="' + fc(y0) + '" width="' + fc(Math.max(0.35, X(en) - X(st))) + '" height="' + fc(h) + '" fill="' + CC_COLORS[seg.phase] + '"/>');
        if (st < minStart) minStart = st;
        if (en > maxEnd) maxEnd = en;
      });
      if (maxEnd > minStart) {
        const x0 = X(minStart), w = Math.max(0.5, X(maxEnd) - x0);
        parts.push('<rect x="' + fc(x0 + 0.3) + '" y="' + fc(y0 + 0.3) + '" width="' + fc(Math.max(0.4, w - 0.6)) + '" height="' + fc(Math.max(0.4, h - 0.6)) + '" fill="none" stroke="rgba(15,23,42,0.28)" stroke-width="0.6"/>');
      }
    });
    parts.push('</g>');
    parts.push('<rect x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + plotH + '" fill="none" stroke="#8a99aa"/>');
    if (g.legendRight) {
      const lx = padL + plotW + 14; let ly = padT + 4;
      CC_PHASES.forEach(ph => { parts.push('<rect x="' + lx + '" y="' + ly + '" width="16" height="15" fill="' + CC_COLORS[ph] + '"/><text x="' + (lx + 22) + '" y="' + (ly + 12) + '" font-size="12" fill="#334155">' + ph + '</text>'); ly += 25; });
      parts.push('<text x="' + lx + '" y="' + (ly + 16) + '" font-size="11" fill="#5d6b7a">' + n + ' cells</text>');
      parts.push('<text x="' + lx + '" y="' + (ly + 30) + '" font-size="11" fill="#5d6b7a">' + rg.total + ' leaf lanes</text>');
    } else {
      const step = Math.max(44, Math.min(56, (W - 2 * padL) / CC_PHASES.length));
      CC_PHASES.forEach((ph, i) => { const x = padL + i * step; parts.push('<rect x="' + fc(x) + '" y="' + g.legendY + '" width="12" height="12" fill="' + CC_COLORS[ph] + '"/><text x="' + fc(x + 16) + '" y="' + (g.legendY + 10) + '" font-size="11" fill="#334155">' + ph + '</text>'); });
      if (W >= 430) parts.push('<text x="' + (W - 14) + '" y="' + (g.legendY + 10) + '" font-size="10.5" fill="#5d6b7a" text-anchor="end">' + n + ' cells</text>');
    }
    parts.push('</svg>');
    return parts.join('\n');
  }

  function ccHeatRows(cells, frames) {
    let maxT = 0;
    (frames || []).forEach(f => { if (Number(f.time_h) > maxT) maxT = Number(f.time_h); });
    const rows = [];
    (cells || []).forEach(c => {
      const segs = [];
      if (Array.isArray(c.segments)) {
        c.segments.forEach(s => { if (s && s.phase && Number.isFinite(Number(s.start_h)) && Number.isFinite(Number(s.end_h))) segs.push({ phase: s.phase, start_h: Number(s.start_h), end_h: Number(s.end_h) }); });
      } else if (c.phases && Number.isFinite(Number(c.birth_h))) {
        let t = Number(c.birth_h);
        CC_PHASES.forEach(ph => { const d = Number(c.phases[ph]); if (Number.isFinite(d) && d > 0) { segs.push({ phase: ph, start_h: t, end_h: t + d }); t += d; } });
      }
      segs.forEach(s => { if (s.end_h > maxT) maxT = s.end_h; });
      if (segs.length) rows.push({ id: c.id, founder: c.founder, gen: c.gen, segments: segs, birth_h: c.birth_h });
    });
    rows.sort((a, b) => (Number(a.founder) - Number(b.founder)) || (Number(a.birth_h) - Number(b.birth_h)) || (Number(a.id) - Number(b.id)));
    return { rows, maxT: Math.max(0.1, maxT) };
  }
  /* ---------------- Cell cycle section ---------------- */
  window.initCellCycleSection = function (slug, meta, opts) {
    opts = opts || {};
    const card = $('#cellCycleCard');
    if (!card) return null;
    const statusEl = $('#ccStatus');
    const body = $('#ccBody');
    const bulkMode = String((meta && meta.kind) || '').toLowerCase() === 'bulk' || (meta && meta.has_snapshots === false);
    if (bulkMode) {
      const regSel = $('#ccRegion');
      if (regSel && regSel.closest) { const regField = regSel.closest('.field'); if (regField) regField.classList.add('hidden-section'); }
      const cmpRegField = card.querySelector('.cc-cmp-regions-field');
      if (cmpRegField) cmpRegField.classList.add('hidden-section');
    }
    let storedHeatSize = null;
    try {
      const rawSize = localStorage.getItem('bcellapp.ccHeatSize');
      if (rawSize) storedHeatSize = JSON.parse(rawSize);
    } catch (e) { /* ignore */ }
    const state = {
      data: null, cells: [], subset: [], founder: 'all', cell: 'all',
      t0: null, t1: null, regionId: '', phasePlotType: 'violin', groups: [], stackData: null,
      heatWidth: (storedHeatSize && Number.isFinite(Number(storedHeatSize.w))) ? clamp(Number(storedHeatSize.w), 320, 2400) : null,
      heatHeight: (storedHeatSize && Number.isFinite(Number(storedHeatSize.h))) ? clamp(Number(storedHeatSize.h), 200, 2400) : null,
      heatExpanded: false,
      heatTotalUnits: 1,
      cmpRegions: null, cmpKnownRegionIds: [], cmpAutoRegions: true,
      cmpWindows: null, cmpPhase: 'G1', cmpPlotType: 'violin',
      cmpSeq: 0, cmpEntries: [], cmpSelections: [], cmpGroups: [], cmpPhaseOpts: null,
      markerShowSd: true, markerMode: 'normalized', markerGroups: [], markerOpts: null,
      hiddenMarkers: new Set(), hiddenGroups: new Set(),
      cmpMarkerSd: false, cmpMarkerMode: 'normalized', cmpMarkerGroups: [], cmpMarkerOpts: null,
      cmpHiddenMarkers: new Set(), cmpHiddenGroups: new Set(),
      seq: 0, loading: false
    };
    function setBodyMsg(txt, kind) { setStatus(statusEl, txt, kind || ''); }
    function currentCells() { return state.data ? (state.data.cells || []) : []; }
    function applyFilter() {
      const all = currentCells();
      state.subset = all.filter(c => {
        if (state.cell !== 'all' && String(c.id) !== String(state.cell)) return false;
        if (state.founder !== 'all' && String(c.founder) !== String(state.founder)) return false;
        return true;
      });
    }
    function heatRowsForSubset() {
      const d = state.data;
      if (!d) return [];
      const hm = d.heatmap_cells || [];
      const subset = state.subset;
      const allCells = d.cells || [];
      if (state.founder === 'all' && state.cell === 'all') return hm;
      const ids = new Set(subset.map(c => String(c.id)));
      let rows = hm.filter(h => ids.has(String(h.id)));
      if (rows.length) return rows;
      rows = allCells.filter(c => ids.has(String(c.id))).map(c => ({
        id: c.id, founder: c.founder, gen: c.gen, birth_h: c.birth_h, end_h: c.end_h,
        segments: c.window_segments || c.segments || null, phases: c.phases
      }));
      return rows;
    }
    function updateRegionOptions() {
      const sel = $('#ccRegion');
      if (!sel) return false;
      const regs = opts.getRegions ? opts.getRegions() : [];
      const prev = state.regionId || '';
      sel.innerHTML = '<option value="">Whole field (all cells)</option>' + regs.map(r =>
        '<option value="' + esc(r.id) + '">' + esc(r.label + ' (' + (r.shape && r.shape.type ? r.shape.type : 'region') + ')') + '</option>').join('');
      const keep = regs.some(r => String(r.id) === String(prev));
      sel.value = keep ? String(prev) : '';
      const changed = String(sel.value) !== String(state.regionId);
      state.regionId = sel.value;
      return changed;
    }
    function readTimeframe() {
      const fEl = $('#ccTimeFrom'), tEl = $('#ccTimeTo');
      const fv = fEl ? String(fEl.value || '').trim() : '';
      const tv = tEl ? String(tEl.value || '').trim() : '';
      state.t0 = (fv !== '' && Number.isFinite(Number(fv))) ? Number(fv) : null;
      state.t1 = (tv !== '' && Number.isFinite(Number(tv))) ? Number(tv) : null;
      if (state.t0 !== null && state.t1 !== null && state.t1 < state.t0) {
        const tmp = state.t0; state.t0 = state.t1; state.t1 = tmp;
        if (fEl) fEl.value = state.t0;
        if (tEl) tEl.value = state.t1;
      }
    }
    function requestUrl() {
      const params = new URLSearchParams();
      if (state.t0 !== null) params.set('t0', String(state.t0));
      if (state.t1 !== null) params.set('t1', String(state.t1));
      if (state.regionId && opts.getRegionSpec) {
        const spec = opts.getRegionSpec(state.regionId);
        if (spec) params.set('region', JSON.stringify(spec));
      }
      const qs = params.toString();
      return '/api/runs/' + encodeURIComponent(slug) + '/cellcycle' + (qs ? '?' + qs : '');
    }
    function updateFilterNote() {
      const d = state.data; const el = $('#ccFilterNote');
      if (!el || !d) return;
      const tf = d.timeframe || {};
      const parts = [];
      if (tf.filtered) parts.push('Timeframe ' + fmt(tf.from_h, 1) + '–' + fmt(tf.to_h, 1) + ' h');
      else parts.push('Entire timecourse (0–' + fmt(d.duration_h, 1) + ' h)');
      if (tf.region_applied) {
        const regs = opts.getRegions ? opts.getRegions() : [];
        const r = regs.find(x => String(x.id) === String(state.regionId));
        parts.push('Region ' + (r ? r.label : 'selected'));
      } else parts.push('Whole field');
      const allN = d.n_cells_all !== undefined ? d.n_cells_all : (d.cells || []).length;
      const incN = (d.cells || []).length;
      parts.push(incN + ' of ' + allN + ' cells included');
      if (d.region_applied && incN === 0) parts.push('draw a region on the spatial plot and choose it here');
      el.textContent = parts.join(' · ');
    }
    function cellLabel(c) {
      return 'Cell ' + c.id + (c.founder !== undefined ? ' (F' + c.founder + (c.gen !== undefined ? ', G' + c.gen : '') + ')' : '') + (c.complete === true ? '' : ' [partial/estimated]');
    }

    /* ---------------- compare regions × time windows ---------------- */
    function cmpHourLabel(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return '—';
      return String(Math.round(n * 100) / 100);
    }
    function cmpTruncate(str, n) {
      const s = String(str || '');
      return s.length > n ? s.slice(0, n - 1) + '…' : s;
    }
    function cmpTotalDuration() {
      const d = state.data;
      const v = d ? Number(d.duration_h) : NaN;
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
    function ensureCmpWindows() {
      if (Array.isArray(state.cmpWindows) && state.cmpWindows.length) return;
      const total = cmpTotalDuration();
      if (total > 0) state.cmpWindows = [{ from: 0, to: Math.round(total * 50) / 100 }, { from: Math.round(total * 50) / 100, to: total }];
      else state.cmpWindows = [{ from: 0, to: 1 }];
    }
    function renderCmpWindows() {
      const host = $('#ccCmpWindows');
      if (!host) return;
      ensureCmpWindows();
      host.innerHTML = state.cmpWindows.map((w, i) =>
        '<div class="cc-window-row" data-win-idx="' + i + '">' +
          '<input type="number" step="any" class="cc-win-from" value="' + esc(cmpHourLabel(w.from)) + '" aria-label="Time window ' + (i + 1) + ' start (h)">' +
          '<span>–</span>' +
          '<input type="number" step="any" class="cc-win-to" value="' + esc(cmpHourLabel(w.to)) + '" aria-label="Time window ' + (i + 1) + ' end (h)">' +
          '<button type="button" class="small region-del cc-win-del" data-win-idx="' + i + '" title="Remove time window" aria-label="Remove time window">×</button>' +
        '</div>').join('');
    }
    function syncCmpWindowsFromDom() {
      const host = $('#ccCmpWindows');
      if (!host) return;
      ensureCmpWindows();
      host.querySelectorAll('.cc-window-row').forEach(row => {
        const idx = Number(row.getAttribute('data-win-idx'));
        if (!Number.isFinite(idx) || !state.cmpWindows[idx]) return;
        const fEl = row.querySelector('.cc-win-from'), tEl = row.querySelector('.cc-win-to');
        const fv = fEl ? parseFloat(fEl.value) : NaN;
        const tv = tEl ? parseFloat(tEl.value) : NaN;
        if (Number.isFinite(fv)) state.cmpWindows[idx].from = fv;
        if (Number.isFinite(tv)) state.cmpWindows[idx].to = tv;
      });
    }
    function renderCmpRegions() {
      const host = $('#ccCmpRegions');
      if (!host) return;
      const regs = opts.getRegions ? opts.getRegions() : [];
      const selected = Array.isArray(state.cmpRegions) ? state.cmpRegions.map(String) : [];
      const items = [{ id: '__all', label: 'Whole field (all cells)', color: '#64748b' }].concat(regs.map(r => ({
        id: String(r.id),
        label: r.label + (r.shape && r.shape.type ? ' (' + r.shape.type + ')' : ''),
        color: r.color || '#4c78a8'
      })));
      host.innerHTML = items.map(it =>
        '<label class="cc-check-item"><input type="checkbox" data-cmp-region="' + esc(it.id) + '"' + (selected.indexOf(it.id) !== -1 ? ' checked' : '') + '>' +
        '<span class="cc-check-swatch" style="background:' + esc(it.color) + '"></span>' + esc(it.label) + '</label>').join('') +
        (regs.length ? '' : '<span class="muted cc-check-hint">Draw regions in the Snapshots panel to add them here.</span>');
    }
    function updateCompareRegionOptions() {
      const regs = opts.getRegions ? opts.getRegions() : [];
      const ids = regs.map(r => String(r.id));
      if (state.cmpRegions === null) {
        state.cmpRegions = ids.length ? ids.slice() : ['__all'];
      } else {
        const prev = state.cmpKnownRegionIds || [];
        const added = ids.filter(id => prev.indexOf(id) === -1);
        if (added.length && state.cmpAutoRegions !== false) {
          if (prev.length === 0 && state.cmpRegions.length === 1 && state.cmpRegions[0] === '__all') state.cmpRegions = added.slice();
          else state.cmpRegions = state.cmpRegions.concat(added);
        }
        state.cmpRegions = state.cmpRegions.filter(id => id === '__all' || ids.indexOf(id) !== -1);
        if (!state.cmpRegions.length && ids.length) state.cmpRegions = ids.slice();
      }
      state.cmpKnownRegionIds = ids;
      renderCmpRegions();
    }
    function cmpGroupColor(i) {
      const palette = ['#2f6fb0', '#d64545', '#2f9e5f', '#8b6bb8', '#d9822b', '#0e7490', '#b45309', '#be185d', '#4d7c0f', '#7c3aed', '#0369a1', '#a21caf'];
      return palette[i % palette.length];
    }
    function cmpChartLabelParts(entry, meta) {
      const tf = entry.timeframe || {};
      const region = meta && meta.regionLabel
        ? (meta.regionId === '__all' ? 'All cells' : meta.regionLabel)
        : (entry.region_applied ? 'Region' : 'All cells');
      const winRaw = meta && meta.windowLabel
        ? meta.windowLabel
        : (tf.from_h !== undefined ? cmpHourLabel(tf.from_h) + '–' + cmpHourLabel(tf.to_h) + ' h' : '');
      const win = winRaw.replace(/\s*h$/, 'h').replace(/\s*–\s*/, '–');
      return { region: region, window: win };
    }
    function buildCmpSelections() {
      syncCmpWindowsFromDom();
      const regs = opts.getRegions ? opts.getRegions() : [];
      const selectedRegions = [];
      (state.cmpRegions || []).forEach(id => {
        if (id === '__all') {
          if (!selectedRegions.some(r => r.id === '__all')) selectedRegions.push({ id: '__all', label: 'Whole field', spec: null });
          return;
        }
        const r = regs.find(x => String(x.id) === String(id));
        if (!r) return;
        const spec = opts.getRegionSpec ? opts.getRegionSpec(r.id) : null;
        selectedRegions.push({ id: String(r.id), label: r.label, spec: spec || null });
      });
      const wins = [];
      (state.cmpWindows || []).forEach((w, i) => {
        let from = Number(w.from), to = Number(w.to);
        if (!Number.isFinite(from) || !Number.isFinite(to)) return;
        if (to < from) { const tmp = from; from = to; to = tmp; }
        if (!(to > from)) return;
        wins.push({ index: i + 1, from: from, to: to, label: cmpHourLabel(from) + '–' + cmpHourLabel(to) + ' h' });
      });
      if (!selectedRegions.length) return { error: 'Select at least one region (or Whole field).' };
      if (!wins.length) return { error: 'Add at least one time window with an end later than its start.' };
      const totalGroups = selectedRegions.length * wins.length;
      if (totalGroups > 48) return { error: 'Too many region × time-window groups (' + totalGroups + '). Please select at most 48 combinations.' };
      const selections = [];
      selectedRegions.forEach(reg => {
        wins.forEach(w => {
          selections.push({
            key: reg.id + '|' + cmpHourLabel(w.from) + '-' + cmpHourLabel(w.to),
            label: reg.label + ' · ' + w.label,
            regionLabel: reg.label,
            windowLabel: w.label,
            t0: w.from,
            t1: w.to,
            region: reg.spec,
            regionId: reg.id
          });
        });
      });
      return { selections: selections };
    }
    function cmpStatStr(vals) {
      const v = (vals || []).map(Number).filter(x => Number.isFinite(x));
      if (!v.length) return '—';
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      const sd = v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - mean) * (x - mean), 0) / (v.length - 1)) : 0;
      return fmt(mean, 2) + ' ± ' + fmt(sd, 2);
    }
    function renderCompare() {
      const bodyEl = $('#ccCmpBody');
      const statusEl = $('#ccCmpStatus');
      const entries = state.cmpEntries || [];
      if (!bodyEl) return;
      if (!entries.length) { bodyEl.classList.add('hidden-section'); return; }
      bodyEl.classList.remove('hidden-section');
      const metaByKey = new Map((state.cmpSelections || []).map(sel => [String(sel.key), sel]));
      const timedByEntry = entries.map(e => ccCompleteCells(e.cells || []));
      const anyTimed = timedByEntry.some(list => list.length > 0);
      // Stacked mean phase durations per group
      const stackCanvas = $('#ccCmpStackCanvas');
      if (stackCanvas) {
        const bars = entries.map((e, i) => {
          const timed = timedByEntry[i];
          const seg = {};
          CC_PHASES.forEach(ph => {
            seg[ph] = timed.length ? timed.reduce((sum, c) => sum + Number((c.phases || {})[ph] || 0), 0) / timed.length : 0;
          });
          const meta = metaByKey.get(String(e.key));
          const parts = cmpChartLabelParts(e, meta);
          const lbl = parts.region + ' ' + parts.window;
          return {
            label: cmpTruncate(lbl, 17),
            sub: 'n=' + timed.length,
            segments: seg,
            total: CC_PHASES.reduce((sum, ph) => sum + seg[ph], 0),
            mean: true
          };
        });
        const setup = ccCanvasSetup(stackCanvas, 380);
        if (setup) ccDrawStack(setup.ctx, setup.W, setup.H, { bars: bars }, { title: 'Mean phase split by region & time window' });
      }
      // Distribution of selected phase across groups
      const phaseKey = state.cmpPhase === 'total' ? 'total' : (CC_PHASES.indexOf(state.cmpPhase) !== -1 ? state.cmpPhase : 'G1');
      const plotType = state.cmpPlotType === 'box' ? 'box' : 'violin';
      const groups = entries.map((e, i) => {
        const timed = timedByEntry[i];
        const values = timed.map(c => phaseKey === 'total' ? Number(c.cycle_h) : Number((c.phases || {})[phaseKey]))
          .filter(v => Number.isFinite(v) && v >= 0);
        const meta = metaByKey.get(String(e.key));
        const parts = cmpChartLabelParts(e, meta);
        const shortReg = parts.region === 'All cells' ? 'All' : cmpTruncate(parts.region, 10);
        return {
          label: shortReg + '\n' + parts.window + ' (n=' + values.length + ')',
          color: cmpGroupColor(i),
          values: values
        };
      });
      state.cmpGroups = groups;
      const phaseTitle = (phaseKey === 'total' ? 'Total cell-cycle time' : phaseKey + ' duration') + ' by region & time window — ' + plotType + ' plots (h)';
      const opts2 = { plotType: plotType, title: phaseTitle };
      state.cmpPhaseOpts = opts2;
      const phaseTitleEl = $('#ccCmpPhaseTitle');
      if (phaseTitleEl) phaseTitleEl.textContent = (phaseKey === 'total' ? 'Total cycle time' : phaseKey + ' duration') + ' by group (' + plotType + ' plots)';
      const phaseCanvas = $('#ccCmpPhaseCanvas');
      if (phaseCanvas && typeof drawRegionChartPage === 'function') drawRegionChartPage(phaseCanvas, groups, opts2);
      // marker trajectory overlay plot for all comparison groups (phase-normalised average cell by default, or raw time since birth)
      const cmpMarkerPanel = $('#ccCmpMarkerPanel');
      const rawCmpMarkerGroups = entries.map((e, i) => {
        const meta = metaByKey.get(String(e.key));
        const parts = cmpChartLabelParts(e, meta);
        const lbl = (parts.region + ' · ' + parts.window).replace(/^ · | · $/g, '');
        return { label: lbl, curves: e.marker_curves };
      }).filter(g => g && g.curves && g.curves.available);
      const cmpNormAvail = rawCmpMarkerGroups.length > 0 && rawCmpMarkerGroups.some(g => g.curves.normalized && g.curves.normalized.available);
      const cmpMarkerModeSel = $('#ccCmpMarkerMode');
      if (cmpMarkerModeSel) {
        const wrap = cmpMarkerModeSel.closest('.field');
        if (wrap) wrap.classList.toggle('hidden-section', !cmpNormAvail);
        if (!cmpNormAvail) state.cmpMarkerMode = 'birth';
        else if (state.cmpMarkerMode !== 'birth') state.cmpMarkerMode = 'normalized';
        cmpMarkerModeSel.value = state.cmpMarkerMode;
      }
      const prepC = ccPrepareMarkerGroups(rawCmpMarkerGroups, state.cmpMarkerMode === 'normalized' ? 'normalized' : 'birth', { showSd: !!state.cmpMarkerSd });
      const cmpMarkerGroups = prepC.groups;
      const markerBands = prepC.mode === 'normalized' ? prepC.phaseBands : ccMarkerPhaseBands((entries[0] && entries[0].cells) || []);
      const cmpModes = prepC.groups.map(g => g.curves && g.curves.mode).filter(Boolean);
      const markerMode = prepC.mode === 'normalized' ? 'phase_normalized' : (cmpModes.includes('population_mean')
        ? (cmpModes.every(m => m === 'population_mean') ? 'population_mean' : 'mixed') : 'birth_synchronized');
      const cmpMarkerOpts = {
        showSd: !!state.cmpMarkerSd,
        phaseBands: markerBands,
        xLabel: prepC.xLabel,
        yLabel: 'Simulated abundance (AU)',
        hiddenMarkers: state.cmpHiddenMarkers,
        hiddenGroups: state.cmpHiddenGroups
      };
      state.cmpMarkerGroups = cmpMarkerGroups;
      state.cmpMarkerOpts = cmpMarkerOpts;
      if (cmpMarkerPanel) cmpMarkerPanel.classList.toggle('hidden-section', !rawCmpMarkerGroups.length);
      const cmpMarkerCanvas = $('#ccCmpMarkerCanvas');
      if (cmpMarkerCanvas) {
        const setupM = ccCanvasSetup(cmpMarkerCanvas, 430);
        if (setupM) {
          if (cmpMarkerGroups.length) {
            ccDrawMarkerPlot(setupM.ctx, setupM.W, setupM.H, cmpMarkerGroups, cmpMarkerOpts);
          } else {
            setupM.ctx.fillStyle = '#ffffff'; setupM.ctx.fillRect(0, 0, setupM.W, setupM.H);
            setupM.ctx.fillStyle = '#5d6b7a'; setupM.ctx.font = '13px sans-serif'; setupM.ctx.textAlign = 'center';
            setupM.ctx.fillText((prepC.skipped && prepC.skipped.length) ? 'No dividing cells in these groups — marker time course not plotted.' : 'No marker trajectories available for these comparison groups.', setupM.W / 2, setupM.H / 2);
          }
        }
      }
      const cmpMarkerLegend = $('#ccCmpMarkerLegend');
      if (cmpMarkerLegend) {
        cmpMarkerLegend.innerHTML = cmpMarkerGroups.length ? ccMarkerLegendHtml(cmpMarkerGroups, cmpMarkerOpts) : '';
        if (cmpMarkerGroups.length) ccWireMarkerLegend(cmpMarkerLegend, cmpMarkerGroups, state.cmpHiddenMarkers, state.cmpHiddenGroups, () => {
          if (state.cmpEntries && state.cmpEntries.length) renderCompare();
        });
      }
      const cmpMarkerNote = $('#ccCmpMarkerNote');
      if (cmpMarkerNote) {
        if (cmpMarkerGroups.length) {
          const bits = [];
          if (markerMode === 'phase_normalized') bits.push.apply(bits, prepC.noteBits);
          else if (markerMode === 'population_mean') bits.push('Population mean ± SD vs absolute time (bulk fallback; per-cell birth-synchronised markers are not stored for this bulk result).');
          else if (markerMode === 'mixed') bits.push('Overlay contains both birth-synchronised groups and population-mean bulk fallback groups (absolute-time x-axis).');
          else bits.push('Mean trajectories for each group/condition overlaid on the same plot, synchronised to cell birth; same marker colour, line style distinguishes groups.');
          if (markerMode !== 'phase_normalized' && prepC.noteBits && prepC.noteBits.length) bits.push.apply(bits, prepC.noteBits);
          if (markerMode !== 'phase_normalized') bits.push('Phase shading from first group\'s mean phase durations.');
          if (state.cmpMarkerSd) bits.push('Shaded bands = mean ± SD.');
          cmpMarkerNote.textContent = bits.join(' · ');
        } else {
          const nb = (prepC.noteBits && prepC.noteBits.length) ? prepC.noteBits.join(' · ') + ' · ' : '';
          cmpMarkerNote.textContent = nb + ((prepC.skipped && prepC.skipped.length) ? 'No dividing cells in the selected groups — raw marker time courses are omitted.' : 'Marker trajectories are not available for these comparison groups.');
        }
      }
      const noteEl = $('#ccCmpNote');
      if (noteEl) {
        const metas = state.cmpSelections || [];
        const regionCount = new Set(metas.map(m => m.regionId)).size;
        const windowCount = new Set(metas.map(m => m.windowLabel)).size;
        const totalCells = entries.reduce((sum, e) => sum + (e.cells || []).length, 0);
        const complete = entries.reduce((sum, e) => sum + (e.cells || []).filter(c => c.complete === true).length, 0);
        if (bulkMode) {
          noteEl.textContent = windowCount + ' time window' + (windowCount === 1 ? '' : 's') +
            ' = ' + entries.length + ' group' + (entries.length === 1 ? '' : 's') + ' · ' + totalCells + ' cell entries (' + complete + ' complete cycles)' +
            ' · whole population (bulk run); phases are clipped to each time window.';
        } else {
          noteEl.textContent = regionCount + ' region' + (regionCount === 1 ? '' : 's') + ' × ' + windowCount + ' time window' + (windowCount === 1 ? '' : 's') +
            ' = ' + entries.length + ' group' + (entries.length === 1 ? '' : 's') + ' · ' + totalCells + ' cell entries (' + complete + ' complete cycles)' +
            ' · phases are clipped to each time window and region membership is evaluated within that window.';
        }
      }
      const tableEl = $('#ccCmpTableWrap');
      if (tableEl) {
        let html = '<table class="data cmp-cc-table"><thead><tr><th>Region</th><th>Time window</th><th class="num">Cells</th><th class="num">Complete</th><th class="num">Total cycle (h)</th><th class="num">G1 (h)</th><th class="num">S (h)</th><th class="num">G2 (h)</th><th class="num">M (h)</th></tr></thead><tbody>';
        entries.forEach((e, i) => {
          const timed = timedByEntry[i];
          const meta = metaByKey.get(String(e.key)) || {};
          const cells = e.cells || [];
          const totalVals = timed.map(c => Number(c.cycle_h)).filter(v => Number.isFinite(v) && v >= 0);
          const regLabel = meta.regionLabel || (e.region_applied ? 'Selected region' : (bulkMode ? 'Whole population' : 'Whole field'));
          const tf = e.timeframe || {};
          const winLabel = meta.windowLabel || (tf.from_h !== undefined ? cmpHourLabel(tf.from_h) + '–' + cmpHourLabel(tf.to_h) + ' h' : '');
          html += '<tr><td><strong>' + esc(regLabel) + '</strong></td><td>' + esc(winLabel) + '</td>' +
            '<td class="num">' + cells.length + '</td><td class="num">' + cells.filter(c => c.complete === true).length + '</td>' +
            '<td class="num">' + cmpStatStr(totalVals) + '</td>' +
            CC_PHASES.map(ph => '<td class="num">' + cmpStatStr(timed.map(c => (c.phases || {})[ph])) + '</td>').join('') + '</tr>';
        });
        html += '</tbody></table>';
        tableEl.innerHTML = html;
      }
      if (!anyTimed) {
        if (statusEl) setStatus(statusEl, 'No timed cells matched the selected region / time-window groups.', 'info');
      } else if (statusEl) setStatus(statusEl, '', '');
    }
    async function runCompare() {
      const statusEl = $('#ccCmpStatus'), bodyEl = $('#ccCmpBody');
      if (!state.data || !state.data.available) {
        if (bodyEl) bodyEl.classList.add('hidden-section');
        return;
      }
      const built = buildCmpSelections();
      if (built.error) {
        state.cmpEntries = [];
        if (statusEl) setStatus(statusEl, built.error, 'info');
        if (bodyEl) bodyEl.classList.add('hidden-section');
        return;
      }
      const selections = built.selections;
      const seq = ++state.cmpSeq;
      state.cmpSelections = selections;
      if (statusEl) setStatus(statusEl, 'Comparing ' + selections.length + ' region/time-window group' + (selections.length === 1 ? '' : 's') + '…', 'info');
      try {
        const res = await fetchJSON('/api/runs/' + encodeURIComponent(slug) + '/cellcycle/compare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            selections: selections.map(sel => ({ key: sel.key, label: sel.label, t0: sel.t0, t1: sel.t1, region: sel.region }))
          })
        });
        if (seq !== state.cmpSeq) return;
        if (!res || !res.available) {
          state.cmpEntries = [];
          if (bodyEl) bodyEl.classList.add('hidden-section');
          if (statusEl) setStatus(statusEl, (res && res.reason) || 'Cell-cycle comparison is not available for this run.', 'info');
          return;
        }
        state.cmpEntries = res.groups || [];
        state.cmpHiddenGroups = new Set();
        if (statusEl) setStatus(statusEl, '', '');
        renderCompare();
      } catch (err) {
        if (seq !== state.cmpSeq) return;
        state.cmpEntries = [];
        if (bodyEl) bodyEl.classList.add('hidden-section');
        if (statusEl) setStatus(statusEl, 'Could not compare cell-cycle groups: ' + (err && err.message ? err.message : err), 'error');
      }
    }
    function setCmpWindowsPreset(mode) {
      const total = cmpTotalDuration() || 1;
      let wins = [];
      if (mode === 'full') {
        wins = [{ from: 0, to: total }];
      } else {
        const n = Number(mode) || 2;
        for (let i = 0; i < n; i++) {
          const a = Math.round((total * i / n) * 100) / 100;
          const b = Math.round((total * (i + 1) / n) * 100) / 100;
          wins.push({ from: a, to: b });
        }
      }
      state.cmpWindows = wins;
      renderCmpWindows();
      runCompare();
    }
    function renderAll() {
      const d = state.data;
      if (!d || !d.available) return;
      applyFilter();
      const subset = state.subset;
      const timed = ccCompleteCells(subset);
      const nTrue = ccTrueCompleteCount(subset);
      const infoEl = $('#ccSubsetInfo');
      if (infoEl) infoEl.textContent = subset.length + ' cell' + (subset.length === 1 ? '' : 's') + ' selected · ' + nTrue + ' complete cycle' + (nTrue === 1 ? '' : 's') + (timed.length > nTrue ? ' · ' + (timed.length - nTrue) + ' estimated/partial' : '');
      // phase stats tiles
      const tiles = $('#ccSummaryTiles');
      if (tiles) {
        let html = '';
        ['G1', 'S', 'G2', 'M'].forEach(ph => {
          const vals = subset.length ? subset.map(c => c.phases && Number(c.phases[ph])).filter(v => Number.isFinite(v) && v >= 0) : [];
          const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : NaN;
          const sd = vals.length > 1 ? Math.sqrt(vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / (vals.length - 1)) : 0;
          html += '<div class="cc-tile"><span class="cc-swatch" style="background:' + CC_COLORS[ph] + '"></span><div><strong>' + ph + '</strong><div class="cc-tile-val">' + (Number.isFinite(mean) ? mean.toFixed(2) + ' ± ' + (Number.isFinite(sd) ? sd.toFixed(2) : '0') + ' h' : '—') + '</div><div class="muted cc-tile-sub">n=' + vals.length + '</div></div></div>';
        });
        const totals = timed.map(c => Number(c.phases.G1) + Number(c.phases.S) + Number(c.phases.G2) + Number(c.phases.M)).filter(Number.isFinite);
        const meanTot = totals.length ? totals.reduce((a, b) => a + b, 0) / totals.length : NaN;
        const sdTot = totals.length > 1 ? Math.sqrt(totals.reduce((a, t) => a + (t - meanTot) * (t - meanTot), 0) / (totals.length - 1)) : 0;
        html += '<div class="cc-tile cc-tile-total"><div><strong>Total cycle</strong><div class="cc-tile-val">' + (Number.isFinite(meanTot) ? meanTot.toFixed(2) + ' ± ' + sdTot.toFixed(2) + ' h' : '—') + '</div><div class="muted cc-tile-sub">n=' + timed.length + ' timed cells</div></div></div>';
        tiles.innerHTML = html;
      }
      // phase durations: violin (default) or box plots
      const groups = ccPhaseGroups(subset);
      state.groups = groups;
      const phaseCanvas = $('#ccPhaseCanvas');
      if (phaseCanvas && typeof drawRegionChartPage === 'function') {
        const pt = state.phasePlotType === 'box' ? 'box' : 'violin';
        drawRegionChartPage(phaseCanvas, groups, {
          plotType: pt,
          title: 'Phase durations — ' + (pt === 'box' ? 'box plots' : 'violin plots') + ' (h)'
        });
      }
      // total cycle time split by phase — aggregate all selected cells
      const stackCanvas = $('#ccStackCanvas');
      const stackData = ccStackData(subset);
      state.stackData = stackData;
      if (stackCanvas) {
        const setup = ccCanvasSetup(stackCanvas, 360);
        if (setup) ccDrawStack(setup.ctx, setup.W, setup.H, stackData, { title: 'Total cycle time split by phase — all cells' });
      }
      const stackNote = $('#ccStackNote');
      if (stackNote) {
        const tf = d.timeframe || {};
        const when = tf.filtered ? ('timeframe ' + fmt(tf.from_h, 1) + '–' + fmt(tf.to_h, 1) + ' h') : 'entire timecourse';
        stackNote.textContent = stackData.bars.length && stackData.n_cells
          ? ('All cells in selection (n=' + stackData.n_cells + ') · mean phase durations per cell over the ' + when + (tf.region_applied ? ' · region filter applied' : '') + '.')
          : 'No timed cells in this selection/timeframe.';
      }
      // marker trajectories (phase-normalised average cell by default, or raw time-since-birth)
      const markerCanvas = $('#ccMarkerCanvas');
      const mc = d.marker_curves;
      const rawMarkerGroups = (mc && mc.available) ? [{ label: 'Selected cells', curves: mc }] : [];
      const normAvailable = !!(mc && mc.normalized && mc.normalized.available);
      const modeSel = $('#ccMarkerMode');
      if (modeSel) {
        const wrap = modeSel.closest('.field');
        if (wrap) wrap.classList.toggle('hidden-section', !normAvailable);
        if (!normAvailable) state.markerMode = 'birth';
        else if (state.markerMode !== 'birth') state.markerMode = 'normalized';
        modeSel.value = state.markerMode;
      }
      const prep = ccPrepareMarkerGroups(rawMarkerGroups, state.markerMode === 'normalized' ? 'normalized' : 'birth', { showSd: !!state.markerShowSd });
      const markerGroups = prep.groups;
      const markerBands = prep.mode === 'normalized' ? prep.phaseBands : ccMarkerPhaseBands(subset);
      const markerOpts = {
        showSd: !!state.markerShowSd,
        phaseBands: markerBands,
        xLabel: prep.xLabel,
        yLabel: 'Simulated abundance (AU)',
        hiddenMarkers: state.hiddenMarkers,
        hiddenGroups: state.hiddenGroups
      };
      state.markerGroups = markerGroups;
      state.markerOpts = markerOpts;
      if (markerCanvas) {
        const setup = ccCanvasSetup(markerCanvas, 430);
        if (setup) {
          if (!markerGroups.length) {
            setup.ctx.fillStyle = '#ffffff'; setup.ctx.fillRect(0, 0, setup.W, setup.H);
            setup.ctx.fillStyle = '#5d6b7a'; setup.ctx.font = '13px sans-serif'; setup.ctx.textAlign = 'center';
            setup.ctx.fillText((prep.skipped && prep.skipped.length) ? 'No dividing cells in this selection — marker time course not plotted.' : ((mc && mc.reason) || 'No cell-cycle marker trajectories available for this selection.'), setup.W / 2, setup.H / 2);
          } else {
            ccDrawMarkerPlot(setup.ctx, setup.W, setup.H, markerGroups, markerOpts);
          }
        }
      }
      const mLegend = $('#ccMarkerLegend');
      if (mLegend) {
        mLegend.innerHTML = markerGroups.length ? ccMarkerLegendHtml(markerGroups, markerOpts) : '';
        if (markerGroups.length) ccWireMarkerLegend(mLegend, markerGroups, state.hiddenMarkers, state.hiddenGroups, () => {
          if (state.data && state.data.available) renderAll();
        });
      }
      const mNote = $('#ccMarkerNote');
      if (mNote) {
        const bits = [];
        if (markerGroups.length) {
          if (prep.mode === 'normalized' && mc.normalized) {
            bits.push.apply(bits, prep.noteBits);
          } else if (mc.mode === 'population_mean') {
            bits.push(mc.note || 'Population mean ± SD vs absolute time (birth-synchronised per-cell markers unavailable for this bulk result).');
          } else {
            bits.push('Mean ± SD across ' + (mc.n_cells || 0) + ' cells, synchronised to each cell\'s birth (t = 0 at birth); phase background uses mean phase durations.');
            if (prep.noteBits && prep.noteBits.length) bits.push.apply(bits, prep.noteBits);
            bits.push('Lines: ' + (mc.markers || []).map(m => (CC_MARKER_META[m] ? CC_MARKER_META[m].label : m)).join(', ') + '.');
          }
          if (state.founder !== 'all' || state.cell !== 'all') bits.push('Founder/single-cell filter applies to phase plots; marker averages cover the current region/timeframe cell set.');
        } else {
          if (prep.skipped && prep.skipped.length) bits.push('No dividing cells are present in the current selection; marker time-course plots are omitted until a dividing cell is included.');
          else bits.push('Marker trajectories need snapshot marker columns (Cdh1, cycA, cycE, cycB, cycD, Mass) or bulk cell_markers.csv.');
        }
        mNote.textContent = bits.join(' · ');
      }
      // lineage-band phase heat map
      const rawHeat = ccHeatRows(heatRowsForSubset(), []);
      const heatLineage = ccHeatLineageLayout(rawHeat.rows, state.cells);
      const heat = { rows: heatLineage.rows, maxT: rawHeat.maxT, totalUnits: heatLineage.totalUnits };
      const maxT = Math.max(0.1, heat.maxT);
      state.maxT = maxT;
      state.heatRows = heat.rows;
      state.heatTotalUnits = heat.totalUnits || 1;
      const heatCanvas = $('#ccHeatCanvas');
      const heatWrap = $('#ccHeatWrap');
      if (heatWrap) heatWrap.style.width = state.heatWidth ? (Math.round(state.heatWidth) + 'px') : '100%';
      if (heatCanvas) {
        const units = Math.max(1, heat.totalUnits || 1);
        const compactH = 420;
        const expandedH = clamp(units * (units > 80 ? 4 : 14) + 126, 520, 1700);
        const defaultH = state.heatExpanded ? expandedH : compactH;
        const cssH = state.heatHeight ? clamp(Math.round(state.heatHeight), 200, 2400) : defaultH;
        state.heatAutoH = expandedH;
        state.heatCssH = cssH;
        const expandBtn = $('#ccHeatExpandBtn');
        if (expandBtn) {
          const isExpanded = state.heatExpanded || cssH > compactH + 40;
          expandBtn.textContent = isExpanded ? 'Collapse' : 'Expand';
          expandBtn.title = isExpanded ? 'Collapse the heat map to the default compact height' : 'Expand the heat map to show more lineage detail (or drag the corner handle)';
        }
        const setup = ccCanvasSetup(heatCanvas, cssH);
        if (setup) {
          if (!heat.rows.length) {
            setup.ctx.fillStyle = '#ffffff'; setup.ctx.fillRect(0, 0, setup.W, setup.H);
            setup.ctx.fillStyle = '#5d6b7a'; setup.ctx.font = '13px sans-serif'; setup.ctx.textAlign = 'center';
            setup.ctx.fillText('No phase trajectories available for this selection.', setup.W / 2, setup.H / 2);
          } else ccDrawHeat(setup.ctx, setup.W, setup.H, heat.rows, maxT, { title: 'Cell-cycle phase time course — lineage bands (parent → daughters)', canvas: heatCanvas, dpr: setup.dpr });
        }
      }
      updateFilterNote();
    }
    async function loadData() {
      const seq = ++state.seq;
      state.loading = true;
      setBodyMsg('Loading cell-cycle analysis' + (state.regionId || state.t0 !== null || state.t1 !== null ? ' (timeframe/region filter)' : ' from snapshot trajectories') + '…', 'info');
      try {
        const d = await fetchJSON(requestUrl());
        if (seq !== state.seq) return;
        state.loading = false;
        state.data = d;
        if (!d || !d.available) {
          setBodyMsg((d && d.reason) || 'Cell-cycle phase markers (Cdh1, cycA, cycE, cycB, cycD, Mass) were not recorded in this run’s snapshots. New spatial runs automatically record these markers.', 'info');
          if (body) body.classList.add('hidden-section');
          return;
        }
        body.classList.remove('hidden-section');
        setBodyMsg('', '');
        state.cells = d.cells || [];
        const prevFounder = state.founder;
        const prevCell = state.cell;
        const founders = Array.from(new Set(state.cells.map(c => String(c.founder)).filter(v => v !== 'undefined'))).sort((a, b) => Number(a) - Number(b));
        const fsel = $('#ccFounder');
        if (fsel) {
          fsel.innerHTML = '<option value="all">All founders (' + state.cells.length + ' cells)</option>' + founders.map(f => '<option value="' + esc(f) + '">Founder ' + esc(f) + '</option>').join('');
          fsel.value = founders.indexOf(String(prevFounder)) !== -1 ? prevFounder : 'all';
          state.founder = fsel.value;
        }
        const csel = $('#ccCell');
        if (csel) {
          csel.innerHTML = '<option value="all">All cells</option>' + state.cells.map(c => '<option value="' + esc(c.id) + '">' + esc(cellLabel(c)) + '</option>').join('');
          csel.value = state.cells.some(c => String(c.id) === String(prevCell)) ? prevCell : 'all';
          state.cell = csel.value;
        }
        const fromEl = $('#ccTimeFrom'), toEl = $('#ccTimeTo');
        if (fromEl && !fromEl.value) fromEl.placeholder = '0';
        if (toEl && !toEl.value) toEl.placeholder = fmt(d.duration_h || 0) + ' (end)';
        updateCompareRegionOptions();
        ensureCmpWindows();
        renderCmpWindows();
        renderAll();
        runCompare();
      } catch (err) {
        state.loading = false;
        setBodyMsg('Could not load cell-cycle analysis: ' + (err && err.message ? err.message : err), 'error');
        if (body) body.classList.add('hidden-section');
      }
    }
    function refreshRegions() {
      const changed = updateRegionOptions();
      updateCompareRegionOptions();
      if (changed && state.data) return loadData();
      if (state.data && state.data.available) {
        ensureCmpWindows();
        renderCmpWindows();
        runCompare();
      }
      return Promise.resolve();
    }
    setBodyMsg('Loading cell-cycle analysis from snapshot trajectories…', 'info');
    updateRegionOptions();
    updateCompareRegionOptions();
    const fsel = $('#ccFounder'), csel = $('#ccCell');
    if (fsel) fsel.addEventListener('change', () => { state.founder = fsel.value; state.cell = 'all'; if (csel) csel.value = 'all'; renderAll(); });
    if (csel) csel.addEventListener('change', () => { state.cell = csel.value; renderAll(); });
    const regionSel = $('#ccRegion');
    if (regionSel) regionSel.addEventListener('change', () => { state.regionId = regionSel.value || ''; loadData(); });
    const applyTfBtn = $('#ccApplyTimeframe');
    if (applyTfBtn) applyTfBtn.addEventListener('click', () => { readTimeframe(); loadData(); });
    ['#ccTimeFrom', '#ccTimeTo'].forEach(sel => {
      const el = $(sel);
      if (!el) return;
      el.addEventListener('change', () => { readTimeframe(); loadData(); });
      el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); readTimeframe(); loadData(); } });
    });
    const phaseSel = $('#ccPhasePlotType');
    if (phaseSel) {
      phaseSel.value = state.phasePlotType;
      phaseSel.addEventListener('change', () => { state.phasePlotType = phaseSel.value === 'box' ? 'box' : 'violin'; if (state.data && state.data.available) renderAll(); });
    }
    const markerSdChk = $('#ccMarkerSd');
    if (markerSdChk) {
      markerSdChk.checked = !!state.markerShowSd;
      markerSdChk.addEventListener('change', () => { state.markerShowSd = !!markerSdChk.checked; if (state.data && state.data.available) renderAll(); });
    }
    const markerModeSel = $('#ccMarkerMode');
    if (markerModeSel) {
      markerModeSel.value = state.markerMode;
      markerModeSel.addEventListener('change', () => { state.markerMode = markerModeSel.value === 'birth' ? 'birth' : 'normalized'; state.hiddenGroups.clear(); if (state.data && state.data.available) renderAll(); });
    }
    // heatmap hover tooltip (lineage bands: pick the cell whose band and lifetime contain the pointer)
    const heatCanvas = $('#ccHeatCanvas');
    const heatWrap = $('#ccHeatWrap');
    const heatResizeHandle = $('#ccHeatResizeHandle');
    const tip = $('#ccHeatTip');
    if (heatCanvas && tip) {
      heatCanvas.addEventListener('mousemove', e => {
        const geom = heatCanvas._heatGeom;
        if (!geom || !geom.rows || !geom.rowBands) { tip.style.display = 'none'; return; }
        const rect = heatCanvas.getBoundingClientRect();
        const x = (e.clientX - rect.left) * (heatCanvas.width / rect.width) / geom.dpr;
        const y = (e.clientY - rect.top) * (heatCanvas.height / rect.height) / geom.dpr;
        const g = geom.g;
        if (x < g.padL || x > g.padL + g.plotW || y < g.padT || y > g.padT + g.plotH) { tip.style.display = 'none'; return; }
        const tH = ((x - g.padL) / g.plotW) * g.maxT;
        let hit = null, fallback = null;
        geom.rowBands.forEach(band => {
          if (y < band.y0 || y > band.y1) return;
          if (!fallback || band.h < fallback.h) fallback = band;
          const segs = band.row.segments || [];
          let minS = Infinity, maxE = -Infinity;
          segs.forEach(sg => {
            const st = Number(sg.start_h), en = Number(sg.end_h);
            if (Number.isFinite(st) && st < minS) minS = st;
            if (Number.isFinite(en) && en > maxE) maxE = en;
          });
          if (tH + 1e-6 >= minS && tH <= maxE + 1e-6) {
            if (!hit || band.h < hit.h) hit = band;
          }
        });
        const band = hit || fallback;
        if (!band) { tip.style.display = 'none'; return; }
        const row = band.row;
        const seg = (row.segments || []).find(s => tH >= Number(s.start_h) && tH <= Number(s.end_h));
        tip.textContent = 'Cell ' + row.id + (row.founder !== undefined ? ' · founder ' + row.founder : '') +
          (row.gen !== undefined && row.gen !== null ? ' · gen ' + row.gen : '') +
          ' · t=' + fmt(tH, 1) + ' h' + (seg ? ' · ' + seg.phase : '');
        tip.style.display = 'block';
        tip.style.left = Math.round(e.clientX + 12) + 'px';
        tip.style.top = Math.round(e.clientY + 12) + 'px';
      });
      heatCanvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    }
    // corner resize handle for the heat map (width + height, persisted; double-click resets)
    if (heatResizeHandle && heatCanvas && heatWrap) {
      let drag = null;
      const applyHeatSize = (nw, nh) => {
        state.heatWidth = Math.round(clamp(nw, 320, 2400));
        state.heatHeight = Math.round(clamp(nh, 200, 2400));
        if (state.data && state.data.available) renderAll();
      };
      const onHeatMove = e => {
        if (!drag) return;
        applyHeatSize(drag.startW + (e.clientX - drag.x), drag.startH + (e.clientY - drag.y));
      };
      const endHeatDrag = e => {
        if (!drag) return;
        drag = null;
        try { if (e && e.pointerId !== undefined) heatResizeHandle.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        window.removeEventListener('pointermove', onHeatMove);
        window.removeEventListener('pointerup', endHeatDrag);
        window.removeEventListener('pointercancel', endHeatDrag);
        try { localStorage.setItem('bcellapp.ccHeatSize', JSON.stringify({ w: state.heatWidth, h: state.heatHeight })); } catch (err) { /* ignore */ }
        if (state.heatHeight) state.heatExpanded = state.heatHeight > 460;
        if (state.data && state.data.available) renderAll();
      };
      heatResizeHandle.addEventListener('pointerdown', e => {
        e.preventDefault();
        drag = {
          x: e.clientX, y: e.clientY,
          startW: heatWrap.getBoundingClientRect().width,
          startH: heatCanvas.getBoundingClientRect().height
        };
        try { heatResizeHandle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        window.addEventListener('pointermove', onHeatMove);
        window.addEventListener('pointerup', endHeatDrag);
        window.addEventListener('pointercancel', endHeatDrag);
      });
      heatResizeHandle.addEventListener('dblclick', () => {
        state.heatWidth = null;
        state.heatHeight = null;
        state.heatExpanded = false;
        try { localStorage.removeItem('bcellapp.ccHeatSize'); } catch (err) { /* ignore */ }
        if (state.data && state.data.available) renderAll();
      });
    }
    // export handlers
    $$('[data-cc-export]', card).forEach(btn => btn.addEventListener('click', async () => {
      const what = btn.getAttribute('data-cc-export'), fmtOut = btn.getAttribute('data-fmt') || 'png';
      if (!state.data || !state.data.available) return;
      const regionTag = state.regionId ? ('-region' + state.regionId) : '';
      const tfTag = (state.t0 !== null || state.t1 !== null) ? ('-t' + (state.t0 !== null ? state.t0 : '0') + '-' + (state.t1 !== null ? state.t1 : 'end')) : '';
      const base = sanitizeExportBase('cellcycle-' + slug + '-' + what + '-' + (state.cell !== 'all' ? 'cell' + state.cell : (state.founder !== 'all' ? 'founder' + state.founder : 'all')) + regionTag + tfTag);
      try {
        if (what === 'phase' || what === 'box' || what === 'violin') {
          const plotType = what === 'phase' ? (state.phasePlotType === 'box' ? 'box' : 'violin') : (what === 'box' ? 'box' : 'violin');
          const groups = state.groups || [];
          const opts2 = { plotType: plotType, title: 'Phase durations — ' + (plotType === 'box' ? 'box plots' : 'violin plots') + ' (h)' };
          if (fmtOut === 'png') await exportRegionPlotPNG(groups, opts2, base);
          else if (fmtOut === 'tiff') await exportRegionPlotTIFF(groups, opts2, base);
          else {
            const geom = buildRegionPlotGeometry(1100, 430, groups, opts2);
            downloadBlob(regionGeometryToSVG(geom), base + '.svg');
          }
        } else if (what === 'stack') {
          const title = 'Total cycle time split by phase — all cells';
          const data = state.stackData || ccStackData(state.subset);
          if (fmtOut === 'svg') return ccDownloadSvgText(ccStackSvg(data, title, 1000, 420), base);
          const c = ccOffscreen(1000, 420, (ctx, W, H) => ccDrawStack(ctx, W, H, data, { title }));
          if (fmtOut === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
        } else if (what === 'heat') {
          const rows = state.heatRows || [], maxT = state.maxT || 1;
          const title = 'Cell-cycle phase time course — lineage bands';
          const units = Math.max(1, state.heatTotalUnits || 1);
          const expH = clamp(units * (units > 100 ? 4 : 14) + 130, 300, 1800);
          if (fmtOut === 'svg') return ccDownloadSvgText(ccHeatSvg(rows, maxT, title, 1000, expH), base);
          const c = ccOffscreen(1000, expH, (ctx, W, H) => ccDrawHeat(ctx, W, H, rows, maxT, { title }));
          if (fmtOut === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
        } else if (what === 'markers') {
          const groups = state.markerGroups || [];
          const opts2 = state.markerOpts || { showSd: !!state.markerShowSd };
          if (!groups.length) { setBodyMsg('No cell-cycle marker trajectories to export for this selection.', 'info'); return; }
          if (fmtOut === 'csv') {
            downloadBlob(new Blob([ccMarkerCsvLines(groups, opts2).join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
          } else if (fmtOut === 'svg') {
            downloadBlob(new Blob([ccMarkerSvg(groups, opts2, 1100, 460)], { type: 'image/svg+xml;charset=utf-8' }), base + '.svg');
          } else {
            const c = ccMarkerOffscreen(groups, opts2, 1100, 460);
            if (fmtOut === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
          }
        } else if (what === 'csv') {
          const lines = ['cell_id,founder,gen,parent,birth_h,end_h,complete,estimated,windowed,cycle_h,G1_h,S_h,G2_h,M_h,G1S_h,SG2_h,G2M_h,M_transition_h'];
          const cells = state.subset.length ? state.subset : state.cells;
          cells.forEach(c => {
            const p = c.phases || {}, tr = c.transitions || {};
            lines.push([c.id, c.founder, c.gen, c.parent, c.birth_h, c.end_h, c.complete, c.estimated, !!c.windowed, c.cycle_h, p.G1, p.S, p.G2, p.M, tr.G1S_t, tr.SG2_t, tr.G2M_t, tr.M_t].map(v => (v === undefined || v === null ? '' : v)).join(','));
          });
          downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
        }
      } catch (err) {
        setBodyMsg('Export failed: ' + (err && err.message ? err.message : err), 'error');
      }
    }));
    const heatExpandBtn = $('#ccHeatExpandBtn');
    if (heatExpandBtn) heatExpandBtn.addEventListener('click', () => {
      const curH = state.heatCssH || 420;
      const wasExpanded = state.heatExpanded || curH > 460;
      state.heatHeight = null;
      state.heatExpanded = !wasExpanded;
      if (state.data && state.data.available) renderAll();
    });
    // compare card controls
    const cmpRegionsHost = $('#ccCmpRegions');
    if (cmpRegionsHost) {
      cmpRegionsHost.addEventListener('change', e => {
        const cb = e.target && e.target.closest ? e.target.closest('input[data-cmp-region]') : null;
        if (!cb) return;
        state.cmpAutoRegions = false;
        state.cmpRegions = Array.from(cmpRegionsHost.querySelectorAll('input[data-cmp-region]:checked')).map(x => x.getAttribute('data-cmp-region'));
        runCompare();
      });
    }
    const cmpWindowsHost = $('#ccCmpWindows');
    if (cmpWindowsHost) {
      cmpWindowsHost.addEventListener('change', () => { syncCmpWindowsFromDom(); runCompare(); });
      cmpWindowsHost.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || !e.target || !e.target.matches || !e.target.matches('input')) return;
        e.preventDefault();
        syncCmpWindowsFromDom();
        runCompare();
      });
      cmpWindowsHost.addEventListener('click', e => {
        const del = e.target && e.target.closest ? e.target.closest('.cc-win-del') : null;
        if (!del) return;
        syncCmpWindowsFromDom();
        const idx = Number(del.getAttribute('data-win-idx'));
        if (Number.isFinite(idx)) state.cmpWindows.splice(idx, 1);
        if (!state.cmpWindows.length) state.cmpWindows = [{ from: 0, to: cmpTotalDuration() || 1 }];
        renderCmpWindows();
        runCompare();
      });
    }
    const cmpApplyBtn = $('#ccCmpApply');
    if (cmpApplyBtn) cmpApplyBtn.addEventListener('click', () => { syncCmpWindowsFromDom(); runCompare(); });
    [['#ccCmpWinFull', 'full'], ['#ccCmpWinSplit2', '2'], ['#ccCmpWinSplit3', '3'], ['#ccCmpWinSplit4', '4']].forEach(pair => {
      const b = $(pair[0]);
      if (b) b.addEventListener('click', () => setCmpWindowsPreset(pair[1]));
    });
    const cmpWinAdd = $('#ccCmpWinAdd');
    if (cmpWinAdd) cmpWinAdd.addEventListener('click', () => {
      syncCmpWindowsFromDom();
      ensureCmpWindows();
      const total = cmpTotalDuration() || 1;
      const last = state.cmpWindows[state.cmpWindows.length - 1];
      let from = last ? Number(last.to) : 0;
      if (!Number.isFinite(from) || from >= total) from = 0;
      state.cmpWindows.push({ from: from, to: total > from ? total : from + 1 });
      renderCmpWindows();
      runCompare();
    });
    const cmpPhaseSel = $('#ccCmpPhase');
    if (cmpPhaseSel) {
      cmpPhaseSel.value = state.cmpPhase;
      cmpPhaseSel.addEventListener('change', () => {
        state.cmpPhase = cmpPhaseSel.value === 'total' ? 'total' : (CC_PHASES.indexOf(cmpPhaseSel.value) !== -1 ? cmpPhaseSel.value : 'G1');
        if (state.cmpEntries && state.cmpEntries.length) renderCompare();
      });
    }
    const cmpPlotSel = $('#ccCmpPlotType');
    if (cmpPlotSel) {
      cmpPlotSel.value = state.cmpPlotType;
      cmpPlotSel.addEventListener('change', () => {
        state.cmpPlotType = cmpPlotSel.value === 'box' ? 'box' : 'violin';
        if (state.cmpEntries && state.cmpEntries.length) renderCompare();
      });
    }
    const cmpMarkerSdChk = $('#ccCmpMarkerSd');
    if (cmpMarkerSdChk) {
      cmpMarkerSdChk.checked = !!state.cmpMarkerSd;
      cmpMarkerSdChk.addEventListener('change', () => {
        state.cmpMarkerSd = !!cmpMarkerSdChk.checked;
        if (state.cmpEntries && state.cmpEntries.length) renderCompare();
      });
    }
    const cmpMarkerModeEl = $('#ccCmpMarkerMode');
    if (cmpMarkerModeEl) {
      cmpMarkerModeEl.value = state.cmpMarkerMode;
      cmpMarkerModeEl.addEventListener('change', () => {
        state.cmpMarkerMode = cmpMarkerModeEl.value === 'birth' ? 'birth' : 'normalized';
        state.cmpHiddenGroups.clear();
        if (state.cmpEntries && state.cmpEntries.length) renderCompare();
      });
    }
    $$('[data-cc-cmp-marker-export]', card).forEach(btn => btn.addEventListener('click', async () => {
      const fmtOut = btn.getAttribute('data-cc-cmp-marker-export') || 'png';
      const groups = state.cmpMarkerGroups || [];
      if (!groups.length) { setStatus(statusEl, 'No marker comparison plot to export yet.', 'info'); return; }
      const opts2 = state.cmpMarkerOpts || { showSd: !!state.cmpMarkerSd };
      const base = sanitizeExportBase('cellcycle-compare-markers-' + slug);
      try {
        if (fmtOut === 'csv') {
          downloadBlob(new Blob([ccMarkerCsvLines(groups, opts2).join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
          setStatus(statusEl, 'Exported marker comparison CSV: ' + base + '.csv', 'success');
        } else if (fmtOut === 'svg') {
          downloadBlob(new Blob([ccMarkerSvg(groups, opts2, 1100, 460)], { type: 'image/svg+xml;charset=utf-8' }), base + '.svg');
        } else {
          const c = ccMarkerOffscreen(groups, opts2, 1100, 460);
          if (fmtOut === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
        }
      } catch (err) {
        setStatus(statusEl, 'Marker comparison export failed: ' + (err && err.message ? err.message : err), 'error');
      }
    }));
    const cmpExportCsvBtn = $('#ccCmpExportCsv');
    if (cmpExportCsvBtn) cmpExportCsvBtn.addEventListener('click', () => {
      const entries = state.cmpEntries || [];
      if (!entries.length) { setStatus($('#ccCmpStatus'), 'No comparison data to export yet.', 'info'); return; }
      const metaByKey = new Map((state.cmpSelections || []).map(sel => [String(sel.key), sel]));
      const lines = ['group_key,group_label,region,time_from_h,time_to_h,cell_id,founder,gen,parent,birth_h,end_h,complete,estimated,windowed,cycle_h,G1_h,S_h,G2_h,M_h,G1S_h,SG2_h,G2M_h,M_t_h'];
      entries.forEach(e => {
        const meta = metaByKey.get(String(e.key)) || {};
        const tf = e.timeframe || {};
        (e.cells || []).forEach(c => {
          const p = c.phases || {}, tr = c.transitions || {};
          const vals = [e.key, meta.label || e.label || '', meta.regionLabel || '', tf.from_h, tf.to_h, c.id, c.founder, c.gen, c.parent,
            c.birth_h, c.end_h, c.complete, c.estimated, !!c.windowed, c.cycle_h, p.G1, p.S, p.G2, p.M,
            tr.G1S_t, tr.SG2_t, tr.G2M_t, tr.M_t];
          lines.push(vals.map(v => {
            if (v === undefined || v === null) return '';
            const s = String(v);
            return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
          }).join(','));
        });
      });
      const base = sanitizeExportBase('cellcycle-compare-' + slug);
      downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
      setStatus($('#ccCmpStatus'), 'Exported comparison CSV: ' + base + '.csv', 'success');
    });
    $$('[data-cc-cmp-export]', card).forEach(btn => btn.addEventListener('click', async () => {
      const fmtOut = btn.getAttribute('data-cc-cmp-export') || 'png';
      const groups = state.cmpGroups || [];
      const opts2 = state.cmpPhaseOpts || { plotType: 'violin', title: 'Phase comparison by region & time window' };
      if (!groups.length) { setStatus($('#ccCmpStatus'), 'No comparison chart to export yet.', 'info'); return; }
      const phaseKey = state.cmpPhase === 'total' ? 'total' : state.cmpPhase;
      const base = sanitizeExportBase('cellcycle-compare-' + slug + '-' + phaseKey + '-' + opts2.plotType);
      try {
        if (fmtOut === 'png') await exportRegionPlotPNG(groups, opts2, base);
        else if (fmtOut === 'tiff') await exportRegionPlotTIFF(groups, opts2, base);
        else {
          const geom = buildRegionPlotGeometry(1100, 430, groups, opts2);
          downloadBlob(regionGeometryToSVG(geom), base + '.svg');
        }
      } catch (err) {
        setStatus($('#ccCmpStatus'), 'Comparison export failed: ' + (err && err.message ? err.message : err), 'error');
      }
    }));
    window.addEventListener('resize', () => { if (state.data && state.data.available && document.body.contains(card)) { renderAll(); if (state.cmpEntries && state.cmpEntries.length) renderCompare(); } }, { once: true });
    loadData();
    return { reload: loadData, refreshRegions: refreshRegions };
  };

  /* ---------------- notebook-detected predefined analyses ---------------- */
  function aaExportBase(slug, a) { return sanitizeExportBase('analysis-' + slug + '-' + (a && a.id ? a.id : 'plot')); }
  window.initAutoAnalysesSection = async function (slug, meta) {
    const card = $('#autoAnalysesCard');
    if (!card) return;
    const statusEl = $('#aaStatus');
    const body = $('#aaBody');
    if (!card._aaWired) {
      card._aaWired = true;
    }
    setStatus(statusEl, 'Checking predefined analyses defined by the imported notebook…', 'info');
    try {
      const res = await fetchJSON('/api/runs/' + enc(slug) + '/analyses');
      const analyses = (res && res.analyses) || [];
      if (!analyses.length) {
        card.classList.add('hidden-section');
        setStatus(statusEl, '', '');
        return;
      }
      card.classList.remove('hidden-section');
      setStatus(statusEl, '', '');
      body.classList.remove('hidden-section');
      const titleNote = $('#aaNote');
      if (titleNote) titleNote.textContent = (res && res.source ? 'Detected from imported notebook: ' + res.source : '');
      const host = $('#aaList');
      host.innerHTML = '';
      const chartSeries = new Map();
      analyses.forEach(a => {
        const wrap = document.createElement('div');
        wrap.className = 'card aa-analysis-card';
        wrap.setAttribute('data-analysis-id', a.id || a.type || '');
        const head = '<div class="aa-head"><div><h3>' + esc(a.title || a.type || 'Analysis') + '</h3>' +
          (a.spec && (a.spec.display_name || a.spec.species) ? '<span class="muted">' + esc(a.spec.display_name || a.spec.species) + '</span>' : '') +
          '</div><div class="aa-actions">' +
          (a.available ? '<button type="button" class="small" data-aa-export="csv" data-aa-id="' + esc(a.id || '') + '">CSV</button>' +
            '<button type="button" class="small" data-aa-export="png" data-aa-id="' + esc(a.id || '') + '">PNG</button>' +
            '<button type="button" class="small" data-aa-export="tiff" data-aa-id="' + esc(a.id || '') + '">TIFF</button>' +
            '<button type="button" class="small" data-aa-export="svg" data-aa-id="' + esc(a.id || '') + '">SVG</button>' : '') +
          '</div></div>';
        if (!a.available) {
          wrap.innerHTML = head + '<p class="muted aa-unavailable">' + esc(a.reason || 'This analysis could not be computed for this result.') + '</p>';
        } else if (a.type === 'cell_counts' || a.type === 'species_timecourse') {
          wrap.innerHTML = head + '<div class="aa-chart-wrap"><canvas class="main-chart aa-chart" id="aaCanvas_' + esc(String(a.id || a.type)) + '" style="height:300px"></canvas></div>' +
            '<div class="aa-note muted"></div>' +
            (a.spec && a.spec.evidence ? '<details class="aa-evidence"><summary>Detected plotting code in notebook</summary><pre class="code-view">' + esc(a.spec.evidence) + '</pre></details>' : '');
          host.appendChild(wrap);
          const canvas = $('canvas', wrap);
          const seriesArr = [];
          const seriesList = a.series || (a.points ? [{ label: a.series_label || a.y_label || a.species || a.title, color: PALETTE[0], points: a.points, band: (a.sd_points ? a.points.map((p, i) => { const sd = a.sd_points[i] ? Number(a.sd_points[i][1]) : NaN; return Number.isFinite(sd) && sd >= 0 ? [p[1] - sd, p[1] + sd] : null; }) : null) }] : []);
          seriesList.forEach((sr, i) => {
            const pts = cleanPoints(sr.points || []);
            const obj = { label: sr.label || a.title, color: sr.color || PALETTE[i % PALETTE.length], points: pts, visible: true };
            if (Array.isArray(sr.band)) obj.band = sr.band;
            if (!obj.band && a.sd_points && sr.points === a.points) {
              obj.band = (a.points || []).map((p, j) => { const sd = a.sd_points[j] ? Number(a.sd_points[j][1]) : NaN; return Number.isFinite(sd) && sd >= 0 ? [p[1] - sd, p[1] + sd] : null; });
            }
            seriesArr.push(obj);
          });
          const opts = { xLabel: a.x_label || 'time (h)', yLabel: a.y_label || (a.type === 'cell_counts' ? 'cells' : (a.species || 'value')), width: 900, height: 300, legend: true };
          if (typeof drawChart === 'function') drawChart(canvas, seriesArr, opts);
          chartSeries.set(String(a.id || a.type), { seriesArr, opts, canvas });
          const note = $('.aa-note', wrap);
          if (note) note.textContent = (a.type === 'cell_counts' ? 'Cell numbers over time' : 'Mean concentration with shaded mean ± SD band (where stored).') + (a.spec && a.spec.condition ? ' · condition ' + a.spec.condition : '');
        } else if (a.type === 'lineage') {
          wrap.innerHTML = head + '<p class="muted">Lineage tree analysis is included in the <a href="#lineageCard">Lineage tree</a> section of this result.</p>' +
            (a.spec && a.spec.evidence ? '<details class="aa-evidence"><summary>Detected plotting code in notebook</summary><pre class="code-view">' + esc(a.spec.evidence) + '</pre></details>' : '');
          host.appendChild(wrap);
        } else {
          wrap.innerHTML = head + '<p class="muted">' + esc(a.reason || ('Custom analysis: ' + (a.spec && a.spec.expression ? a.spec.expression : 'see notebook evidence'))) + '</p>' +
            (a.spec && a.spec.evidence ? '<details class="aa-evidence"><summary>Detected plotting code in notebook</summary><pre class="code-view">' + esc(a.spec.evidence) + '</pre></details>' : '');
          host.appendChild(wrap);
        }
      });
      // export handler
      $$('[data-aa-export]', host).forEach(btn => btn.addEventListener('click', async () => {
        const a = analyses.find(x => String(x.id) === btn.getAttribute('data-aa-id'));
        if (!a) return;
        const fmt = btn.getAttribute('data-aa-export');
        const base = aaExportBase(slug, a);
        try {
          if (fmt === 'csv') {
            const lines = [];
            if (a.type === 'species_timecourse') {
              lines.push('time_h,' + (a.species || 'value') + (a.sd_points ? ',sd' : ''));
              (a.points || []).forEach((p, i) => lines.push([p[0], p[1], a.sd_points && a.sd_points[i] ? a.sd_points[i][1] : ''].join(',')));
            } else {
              const sr = (a.series || [])[0] || { label: 'value', points: a.points || [] };
              lines.push('time_h,' + (sr.label || 'value'));
              (sr.points || []).forEach(p => lines.push(p.join(',')));
            }
            downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
            return;
          }
          const entry = chartSeries.get(String(a.id || a.type));
          if (!entry) return;
          if (fmt === 'png' || fmt === 'tiff') {
            if (entry.canvas) {
              if (fmt === 'png') await ccDownloadPng(entry.canvas, base); else await ccDownloadTiff(entry.canvas, base);
            }
          } else if (fmt === 'svg') {
            if (typeof chartToSVG === 'function') {
              const svg = chartToSVG(entry.seriesArr, Object.assign({}, entry.opts, { width: 1000, height: 340 }));
              downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), base + '.svg');
            }
          }
        } catch (err) {
          setStatus(statusEl, 'Export failed: ' + (err && err.message ? err.message : err), 'error');
        }
      }));
    } catch (err) {
      card.classList.add('hidden-section');
      setStatus(statusEl, '', '');
    }
  };

  /* ---------------- Compare-runs cell cycle comparison ---------------- */
  window.updateCompareCellCycle = async function (opts) {
    opts = opts || {};
    const card = $('#cmpCellCycleCard');
    if (!card) return;
    const runs = (opts.runs || []).filter(r => r && r.slug);
    if (!runs.length) {
      card.classList.add('hidden-section');
      return;
    }
    card.classList.remove('hidden-section');
    let state = card._cmpCCState;
    if (!state) {
      state = { seq: 0, plotType: 'violin', entries: [], skipped: [], t0: null, t1: null, runs: [],
                markerShowSd: false, markerMode: 'normalized', markerGroups: [], markerOpts: null,
                hiddenMarkers: new Set(), hiddenGroups: new Set() };
      card._cmpCCState = state;
    }
    state.runs = runs;
    const statusEl = $('#cmpCCStatus');
    const body = $('#cmpCCBody');
    const stackCanvas = $('#cmpCCStackCanvas');
    const phaseCanvas = $('#cmpCCPhaseCanvas');
    const summaryEl = $('#cmpCCSummary');
    const noteEl = $('#cmpCCNote');
    function trunc(str, n) { const s = String(str || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
    function readTf() {
      const fEl = $('#cmpCCTimeFrom'), tEl = $('#cmpCCTimeTo');
      const fv = fEl ? String(fEl.value || '').trim() : '';
      const tv = tEl ? String(tEl.value || '').trim() : '';
      state.t0 = (fv !== '' && Number.isFinite(Number(fv))) ? Number(fv) : null;
      state.t1 = (tv !== '' && Number.isFinite(Number(tv))) ? Number(tv) : null;
      if (state.t0 !== null && state.t1 !== null && state.t1 < state.t0) {
        const tmp = state.t0; state.t0 = state.t1; state.t1 = tmp;
        if (fEl) fEl.value = state.t0;
        if (tEl) tEl.value = state.t1;
      }
    }
    function statStr(vals) {
      const v = (vals || []).map(Number).filter(x => Number.isFinite(x));
      if (!v.length) return '—';
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      const sd = v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - mean) * (x - mean), 0) / (v.length - 1)) : 0;
      return fmt(mean, 2) + ' ± ' + fmt(sd, 2);
    }
    function render() {
      const entries = state.entries || [];
      if (!entries.length) {
        if (body) body.classList.add('hidden-section');
        const skipTxt = state.skipped.length ? (' (' + state.skipped.slice(0, 6).map(x => x.label || x.slug).join(', ') + (state.skipped.length > 6 ? '…' : '') + ')') : '';
        setStatus(statusEl, 'No cell-cycle data available for the selected runs' + skipTxt + '. Cell-cycle analysis requires spatial snapshots with Cdh1, cycA, cycE, cycB and Mass markers (cycD optional; new runs record it too) or bulk marker trajectories (rerun old results with the updated engine).', 'info');
        return;
      }
      if (body) body.classList.remove('hidden-section');
      setStatus(statusEl, '', '');
      // summary table
      if (summaryEl) {
        let html = '<div class="ui-scroll-x"><table class="data cmp-cc-table"><thead><tr>' +
          '<th>Run</th><th class="num">Cells</th><th class="num">Complete</th><th class="num">Total cycle (h)</th>' +
          '<th class="num">G1 (h)</th><th class="num">S (h)</th><th class="num">G2 (h)</th><th class="num">M (h)</th></tr></thead><tbody>';
        entries.forEach(e => {
          const cells = e.data.cells || [];
          const timed = ccCompleteCells(cells);
          const complete = cells.filter(c => c.complete === true).length;
          const totalVals = timed.map(c => (Number(c.phases.G1) || 0) + (Number(c.phases.S) || 0) + (Number(c.phases.G2) || 0) + (Number(c.phases.M) || 0));
          html += '<tr><td><strong>' + esc(e.label) + '</strong><br><span class="muted" style="font-size:11px">' + esc(e.slug) + '</span></td>' +
            '<td class="num">' + cells.length + '</td><td class="num">' + complete + '</td>' +
            '<td class="num">' + statStr(totalVals) + '</td>' +
            CC_PHASES.map(ph => '<td class="num">' + statStr(timed.map(c => c.phases[ph])) + '</td>').join('') + '</tr>';
        });
        html += '</tbody></table></div>';
        summaryEl.innerHTML = html;
      }
      // stacked phase split per run (run means)
      if (stackCanvas) {
        const setup = ccCanvasSetup(stackCanvas, 360);
        if (setup) {
          const bars = entries.map(e => {
            const timed = ccCompleteCells(e.data.cells || []);
            const seg = {};
            CC_PHASES.forEach(ph => {
              seg[ph] = timed.length ? timed.reduce((s, c) => s + Number(c.phases[ph] || 0), 0) / timed.length : 0;
            });
            return { label: trunc(e.label, 28), sub: 'n=' + timed.length, segments: seg, total: CC_PHASES.reduce((s, ph) => s + seg[ph], 0) };
          });
          ccDrawStack(setup.ctx, setup.W, setup.H, { bars: bars }, { title: 'Total cycle time split by phase — run means' });
        }
      }
      // total cell-cycle time distribution by run (violin default / box dropdown)
      if (phaseCanvas && typeof drawRegionChartPage === 'function') {
        const palette = (typeof PALETTE !== 'undefined' && PALETTE.length) ? PALETTE : ['#2f6fb0', '#d64545', '#2f9e5f', '#8b6bb8', '#d9822b'];
        const groups = entries.map((e, i) => {
          const timed = ccCompleteCells(e.data.cells || []);
          return {
            label: trunc(e.label, 26) + '\n(n=' + timed.length + ')',
            color: palette[i % palette.length],
            values: timed.map(c => Number(c.cycle_h)).filter(v => Number.isFinite(v) && v >= 0)
          };
        });
        const pt = state.plotType === 'box' ? 'box' : 'violin';
        drawRegionChartPage(phaseCanvas, groups, {
          plotType: pt,
          title: 'Total cell-cycle time by run — ' + (pt === 'box' ? 'box plots' : 'violin plots') + ' (h)'
        });
      }
      // overlay marker trajectories (phase-normalised average cell by default, or raw time-since-birth)
      const rawMarkerGroups = entries.map((e, i) => ({ label: e.label, curves: e.data.marker_curves }))
        .filter(g => g && g.curves && g.curves.available);
      const normAvail = rawMarkerGroups.length > 0 && rawMarkerGroups.some(g => g.curves.normalized && g.curves.normalized.available);
      const cmpModeSel = $('#cmpCCMarkerMode');
      if (cmpModeSel) {
        const wrap = cmpModeSel.closest('.field');
        if (wrap) wrap.classList.toggle('hidden-section', !normAvail);
        if (!normAvail) state.markerMode = 'birth';
        else if (state.markerMode !== 'birth') state.markerMode = 'normalized';
        cmpModeSel.value = state.markerMode;
      }
      const prepM = ccPrepareMarkerGroups(rawMarkerGroups, state.markerMode === 'normalized' ? 'normalized' : 'birth', { showSd: !!state.markerShowSd });
      const markerGroups = prepM.groups;
      const markerBands = prepM.mode === 'normalized' ? prepM.phaseBands : ccMarkerPhaseBands((entries[0] && entries[0].data && entries[0].data.cells) || []);
      const cmpRunModes = rawMarkerGroups.map(g => g.curves && g.curves.mode).filter(Boolean);
      const markerMode = prepM.mode === 'normalized' ? 'phase_normalized' : (cmpRunModes.includes('population_mean')
        ? (cmpRunModes.every(m => m === 'population_mean') ? 'population_mean' : 'mixed') : 'birth_synchronized');
      const markerOpts = {
        showSd: !!state.markerShowSd,
        phaseBands: markerBands,
        xLabel: prepM.xLabel,
        yLabel: 'Simulated abundance (AU)',
        hiddenMarkers: state.hiddenMarkers,
        hiddenGroups: state.hiddenGroups
      };
      state.markerGroups = markerGroups;
      state.markerOpts = markerOpts;
      const markerCanvasEl = $('#cmpCCMarkerCanvas');
      if (markerCanvasEl) {
        const setupM = ccCanvasSetup(markerCanvasEl, 430);
        if (setupM) {
          if (markerGroups.length) {
            ccDrawMarkerPlot(setupM.ctx, setupM.W, setupM.H, markerGroups, markerOpts);
          } else {
            setupM.ctx.fillStyle = '#ffffff'; setupM.ctx.fillRect(0, 0, setupM.W, setupM.H);
            setupM.ctx.fillStyle = '#5d6b7a'; setupM.ctx.font = '13px sans-serif'; setupM.ctx.textAlign = 'center';
            setupM.ctx.fillText((prepM.skipped && prepM.skipped.length) ? 'No dividing cells in the selected runs — marker time course not plotted.' : 'No cell-cycle marker trajectories available for the selected runs.', setupM.W / 2, setupM.H / 2);
          }
        }
      }
      const markerLegendEl = $('#cmpCCMarkerLegend');
      if (markerLegendEl) {
        markerLegendEl.innerHTML = markerGroups.length ? ccMarkerLegendHtml(markerGroups, markerOpts) : '';
        if (markerGroups.length) ccWireMarkerLegend(markerLegendEl, markerGroups, state.hiddenMarkers, state.hiddenGroups, () => {
          if (typeof state.render === 'function') state.render();
        });
      }
      const markerNoteEl = $('#cmpCCMarkerNote');
      if (markerNoteEl) {
        if (markerGroups.length) {
          const mb = [];
          if (markerMode === 'phase_normalized') {
            mb.push.apply(mb, prepM.noteBits);
          } else if (markerMode === 'population_mean') {
            mb.push('Population mean ± SD vs absolute time (bulk fallback; per-cell markers not stored for these bulk results).');
          } else if (markerMode === 'mixed') {
            mb.push('Overlay contains both birth-synchronised runs and population-mean bulk fallback runs (absolute-time x-axis).');
          } else {
            mb.push('Mean trajectories overlaid per run/condition, synchronised to each cell\'s birth; same marker colour, line style distinguishes runs.');
          }
          if (markerMode !== 'phase_normalized' && prepM.noteBits && prepM.noteBits.length) mb.push.apply(mb, prepM.noteBits);
          if (state.markerShowSd) mb.push('Shaded bands = mean ± SD.');
          markerNoteEl.textContent = mb.join(' · ');
        } else {
          const nb = (prepM.noteBits && prepM.noteBits.length) ? prepM.noteBits.join(' · ') + ' · ' : '';
          markerNoteEl.textContent = nb + ((prepM.skipped && prepM.skipped.length) ? 'No dividing cells in the selected runs — raw marker time courses are omitted.' : 'No marker trajectories available for the selected runs.');
        }
      }
      if (noteEl) {
        const bits = [];
        if (state.t0 !== null || state.t1 !== null) bits.push('Timeframe ' + (state.t0 !== null ? fmt(state.t0, 1) : '0') + '–' + (state.t1 !== null ? fmt(state.t1, 1) : 'end') + ' h');
        else bits.push('Entire timecourse');
        if (state.skipped.length) bits.push('Skipped (no cell-cycle data): ' + state.skipped.map(x => x.label || x.slug).join(', '));
        bits.push('Phase durations are calculated from Cdh1/cycA/cycE/cycB/cycD/Mass switching points per cell; run means use all timed cells.');
        noteEl.textContent = bits.join(' · ');
      }
    }
    function exportMarker(fmtOut) {
      const groups = state.markerGroups || [];
      if (!groups.length) { setStatus(statusEl, 'No marker comparison plot to export.', 'info'); return; }
      const opts2 = state.markerOpts || { showSd: !!state.markerShowSd };
      const base = sanitizeExportBase('compare-cellcycle-markers' + ((state.t0 !== null || state.t1 !== null) ? '-t' + (state.t0 !== null ? state.t0 : '0') + '-' + (state.t1 !== null ? state.t1 : 'end') : ''));
      if (fmtOut === 'csv') {
        downloadBlob(new Blob([ccMarkerCsvLines(groups, opts2).join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
        setStatus(statusEl, 'Exported marker CSV: ' + base + '.csv', 'success');
      } else if (fmtOut === 'svg') {
        downloadBlob(new Blob([ccMarkerSvg(groups, opts2, 1100, 460)], { type: 'image/svg+xml;charset=utf-8' }), base + '.svg');
      } else {
        const c = ccMarkerOffscreen(groups, opts2, 1100, 460);
        const p = fmtOut === 'png' ? ccDownloadPng(c, base) : ccDownloadTiff(c, base);
        p.then(() => setStatus(statusEl, 'Exported marker plot: ' + base + '.' + (fmtOut === 'png' ? 'png' : 'tiff'), 'success'))
          .catch(err => setStatus(statusEl, 'Marker export failed: ' + (err && err.message ? err.message : err), 'error'));
      }
    }
    async function load() {
      const seq = ++state.seq;
      readTf();
      const params = new URLSearchParams();
      if (state.t0 !== null) params.set('t0', String(state.t0));
      if (state.t1 !== null) params.set('t1', String(state.t1));
      const qs = params.toString();
      setStatus(statusEl, 'Loading cell-cycle analysis for ' + state.runs.length + ' run(s)…', 'info');
      const results = await Promise.all(state.runs.map(async r => {
        try {
          const d = await fetchJSON('/api/runs/' + encodeURIComponent(r.slug) + '/cellcycle' + (qs ? '?' + qs : ''));
          return { r: r, d: d };
        } catch (err) {
          return { r: r, d: null, err: err && err.message ? err.message : String(err) };
        }
      }));
      if (seq !== state.seq) return;
      const entries = [], skipped = [];
      results.forEach(item => {
        const d = item.d;
        if (d && d.available && Array.isArray(d.cells) && d.cells.length) entries.push({ slug: item.r.slug, label: item.r.label || item.r.slug, data: d });
        else skipped.push({ slug: item.r.slug, label: item.r.label || item.r.slug, reason: (d && d.reason) || item.err || 'no cell-cycle data' });
      });
      state.entries = entries;
      state.skipped = skipped;
      state.hiddenGroups = new Set();
      render();
    }
    state.readTf = readTf;
    state.reload = load;
    state.render = render;
    if (!card._cmpCCWired) {
      card._cmpCCWired = true;
      const applyBtn = $('#cmpCCApply');
      if (applyBtn) applyBtn.addEventListener('click', () => {
        const st = card._cmpCCState; if (!st || !st.reload) return;
        if (st.readTf) st.readTf();
        st.reload();
      });
      ['#cmpCCTimeFrom', '#cmpCCTimeTo'].forEach(sel => {
        const el = $(sel);
        if (!el) return;
        el.addEventListener('change', () => { const st = card._cmpCCState; if (st && st.reload) { if (st.readTf) st.readTf(); st.reload(); } });
        el.addEventListener('keydown', e => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const st = card._cmpCCState; if (st && st.reload) { if (st.readTf) st.readTf(); st.reload(); }
        });
      });
      const plotSel = $('#cmpCCPlotType');
      if (plotSel) plotSel.addEventListener('change', () => {
        const st = card._cmpCCState; if (!st) return;
        st.plotType = plotSel.value === 'box' ? 'box' : 'violin';
        if (st.render) st.render();
      });
      const markerSdSel = $('#cmpCCMarkerSd');
      if (markerSdSel) markerSdSel.addEventListener('change', () => {
        const st = card._cmpCCState; if (!st) return;
        st.markerShowSd = !!markerSdSel.checked;
        if (st.render) st.render();
      });
      const cmpMarkerModeSel = $('#cmpCCMarkerMode');
      if (cmpMarkerModeSel) cmpMarkerModeSel.addEventListener('change', () => {
        const st = card._cmpCCState; if (!st) return;
        st.markerMode = cmpMarkerModeSel.value === 'birth' ? 'birth' : 'normalized';
        if (st.hiddenGroups) st.hiddenGroups.clear();
        if (st.render) st.render();
      });
      $$('[data-cmp-marker-export]', card).forEach(btn => btn.addEventListener('click', () => {
        const st = card._cmpCCState; if (!st) return;
        exportMarker(btn.getAttribute('data-cmp-marker-export') || 'png');
      }));
      const expBtn = $('#cmpCCExportCsv');
      if (expBtn) expBtn.addEventListener('click', () => {
        const st = card._cmpCCState;
        if (!st || !st.entries || !st.entries.length) return;
        const lines = ['run_slug,run_label,cell_id,founder,gen,parent,birth_h,end_h,complete,estimated,windowed,cycle_h,G1_h,S_h,G2_h,M_h,G1S_h,SG2_h,G2M_h,M_t_h'];
        st.entries.forEach(e => {
          (e.data.cells || []).forEach(c => {
            const p = c.phases || {}, tr = c.transitions || {};
            lines.push([e.slug, e.label, c.id, c.founder, c.gen, c.parent, c.birth_h, c.end_h, c.complete, c.estimated, !!c.windowed,
              c.cycle_h, p.G1, p.S, p.G2, p.M, tr.G1S_t, tr.SG2_t, tr.G2M_t, tr.M_t].map(v => {
              const s = v === null || v === undefined ? '' : String(v);
              return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
            }).join(','));
          });
        });
        const base = sanitizeExportBase('compare-cellcycle' + ((st.t0 !== null || st.t1 !== null) ? '-t' + (st.t0 !== null ? st.t0 : '0') + '-' + (st.t1 !== null ? st.t1 : 'end') : ''));
        downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
        setStatus(statusEl, 'Exported CSV: ' + base + '.csv', 'success');
      });
    }
    await load();
  };
})();
