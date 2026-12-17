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
    if (!cc.length) return { bars: [], mode: 'cells' };
    const meanPhases = p => CC_PHASES.reduce((acc, ph) => {
      acc[ph] = cc.length ? cc.reduce((s, c) => s + Number(c.phases[ph]), 0) / cc.length : 0;
      return acc;
    }, {});
    const bars = [];
    if (cc.length > 1) bars.push({ label: 'Mean', sub: 'n=' + cc.length, segments: meanPhases(), total: CC_PHASES.reduce((s, p) => s + meanPhases()[p], 0), mean: true });
    if (cc.length <= 60) {
      cc.forEach(c => {
        const seg = {}; CC_PHASES.forEach(p => { seg[p] = Number(c.phases[p]); });
        bars.push({ label: 'Cell ' + c.id, sub: c.founder !== undefined ? 'F' + c.founder + ' G' + (c.gen !== undefined ? c.gen : '') : '', segments: seg, total: CC_PHASES.reduce((s, p) => s + seg[p], 0) });
      });
      return { bars, mode: 'cells' };
    }
    // many cells: aggregate by generation
    const byGen = new Map();
    cc.forEach(c => { const g = c.gen !== undefined && c.gen !== null ? String(c.gen) : '?'; if (!byGen.has(g)) byGen.set(g, []); byGen.get(g).push(c); });
    Array.from(byGen.entries()).sort((a, b) => Number(a[0]) - Number(b[0])).forEach(([g, list]) => {
      const seg = {}; CC_PHASES.forEach(p => { seg[p] = list.reduce((s, c) => s + Number(c.phases[p]), 0) / list.length; });
      bars.push({ label: 'Gen ' + g, sub: 'n=' + list.length, segments: seg, total: CC_PHASES.reduce((s, p) => s + seg[p], 0) });
    });
    return { bars, mode: 'generations' };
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
      const bw = Math.max(3, Math.min(46, slot * 0.68));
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
      const n = bars.length, slot = plotW / Math.max(1, n), bw = Math.max(3, Math.min(46, slot * 0.68));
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

  function ccDrawHist(ctx, W, H, counts, total, label, opts) {
    opts = opts || {};
    const title = opts.title || '';
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    if (title) { ctx.fillStyle = '#17202a'; ctx.font = '600 ' + (W < 390 ? 11.5 : (W < 460 ? 13 : 15)) + 'px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(title, 14, 24); }
    if (label) { ctx.fillStyle = '#5d6b7a'; ctx.font = '11.5px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(label, 14, title ? 44 : 20); }
    const padL = 52, padR = 20, padT = title ? 60 : 32, padB = 46;
    const plotW = Math.max(20, W - padL - padR), plotH = Math.max(20, H - padT - padB);
    const maxC = Math.max(1, ...CC_PHASES.map(p => Number(counts[p]) || 0));
    const yMax = maxC * 1.15;
    const yTicks = niceTicks(0, yMax, 5);
    const Y = v => padT + (1 - v / yMax) * plotH;
    ctx.font = '11px sans-serif';
    yTicks.forEach(t => {
      const y = Y(t);
      ctx.strokeStyle = '#eef1f5'; ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(fmtTick(t), padL - 6, y);
    });
    ctx.strokeStyle = '#8a99aa'; ctx.beginPath(); ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + plotH); ctx.lineTo(padL + plotW, padT + plotH); ctx.stroke();
    const slot = plotW / 4, bw = Math.min(92, slot * 0.58);
    CC_PHASES.forEach((ph, i) => {
      const c = Number(counts[ph]) || 0;
      const cx = padL + (i + 0.5) * slot;
      const top = Y(c);
      ctx.fillStyle = CC_COLORS[ph];
      ctx.fillRect(cx - bw / 2, top, bw, Y(0) - top);
      ctx.strokeStyle = 'rgba(0,0,0,0.15)'; ctx.strokeRect(cx - bw / 2, top, bw, Y(0) - top);
      ctx.fillStyle = '#17202a'; ctx.font = '600 12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.fillText(String(c) + (total ? ' (' + (100 * c / total).toFixed(1) + '%)' : ''), cx, top - 4);
      ctx.fillStyle = '#334155'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(ph, cx, padT + plotH + 9);
      ctx.fillStyle = CC_COLORS[ph]; ctx.fillRect(cx - 22, padT + plotH + 28, 44, 4);
    });
  }
  function ccHistSvg(counts, total, title, W, H) {
    W = W || 760; H = H || 320;
    const padL = 52, padR = 20, padT = title ? 60 : 32, padB = 46;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const maxC = Math.max(1, ...CC_PHASES.map(p => Number(counts[p]) || 0)), yMax = maxC * 1.15;
    const yTicks = niceTicks(0, yMax, 5), Y = v => padT + (1 - v / yMax) * plotH;
    const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">', '<rect width="100%" height="100%" fill="#ffffff"/>'];
    if (title) parts.push('<text x="14" y="24" font-size="' + (W < 390 ? 11.5 : (W < 460 ? 13 : 15)) + '" font-weight="600" fill="#17202a">' + xe(title) + '</text>');
    yTicks.forEach(t => { const y = Y(t); parts.push('<line x1="' + padL + '" y1="' + fc(y) + '" x2="' + (padL + plotW) + '" y2="' + fc(y) + '" stroke="#eef1f5"/><text x="' + (padL - 6) + '" y="' + fc(y + 4) + '" font-size="11" fill="#5d6b7a" text-anchor="end">' + xe(fmtTick(t)) + '</text>'); });
    parts.push('<path d="M ' + padL + ' ' + padT + ' L ' + padL + ' ' + (padT + plotH) + ' L ' + (padL + plotW) + ' ' + (padT + plotH) + '" fill="none" stroke="#8a99aa"/>');
    const slot = plotW / 4, bw = Math.min(92, slot * 0.58);
    CC_PHASES.forEach((ph, i) => {
      const c = Number(counts[ph]) || 0, cx = padL + (i + 0.5) * slot, top = Y(c);
      parts.push('<rect x="' + fc(cx - bw / 2) + '" y="' + fc(top) + '" width="' + fc(bw) + '" height="' + fc(Y(0) - top) + '" fill="' + CC_COLORS[ph] + '" stroke="rgba(0,0,0,0.15)"/>');
      parts.push('<text x="' + fc(cx) + '" y="' + fc(top - 4) + '" font-size="12" font-weight="600" fill="#17202a" text-anchor="middle">' + xe(String(c) + (total ? ' (' + (100 * c / total).toFixed(1) + '%)' : '')) + '</text>');
      parts.push('<text x="' + fc(cx) + '" y="' + fc(padT + plotH + 22) + '" font-size="13" fill="#334155" text-anchor="middle">' + ph + '</text>');
    });
    parts.push('</svg>');
    return parts.join('\n');
  }

  function ccHeatLayout(W, H, rows, maxT, title) {
    const legendRight = W >= 660;
    const padL = 46, padR = legendRight ? 96 : 20, padB = 40;
    const legendY = title ? 42 : 14;
    const padT = legendRight ? (title ? 46 : 22) : (title ? 74 : 46);
    const plotW = Math.max(20, W - padL - padR), plotH = Math.max(20, H - padT - padB);
    return { padL, padR, padT, padB, plotW, plotH, maxT: Math.max(0.1, maxT), title: title || '', rows: rows || [], legendRight, legendY };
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
    const rowH = n ? Math.max(1, g.plotH / n) : g.plotH;
    // time grid backgrounds
    const xticks = niceTicks(0, g.maxT, 6);
    ctx.font = '11px sans-serif';
    xticks.forEach(t => {
      const x = X(t);
      ctx.strokeStyle = '#eef1f5'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, g.padT); ctx.lineTo(x, g.padT + g.plotH); ctx.stroke();
      ctx.fillStyle = '#5d6b7a'; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText(fmtTick(t) + ' h', x, g.padT + g.plotH + 8);
    });
    rows.forEach((c, i) => {
      const y = g.padT + i * rowH;
      (c.segments || []).forEach(seg => {
        const st = Math.max(0, Number(seg.start_h)), en = Math.min(g.maxT, Number(seg.end_h));
        if (!(en > st) || !CC_COLORS[seg.phase]) return;
        ctx.fillStyle = CC_COLORS[seg.phase];
        ctx.fillRect(X(st), y, Math.max(0.7, X(en) - X(st)), Math.max(1, rowH + 0.4));
      });
    });
    ctx.strokeStyle = '#8a99aa'; ctx.lineWidth = 1; ctx.strokeRect(g.padL, g.padT, g.plotW, g.plotH);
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
      opts.canvas._heatGeom = { g, rows, rowH, X, dpr };
    }
  }
  function ccHeatSvg(rows, maxT, title, W, H) {
    W = W || 1000; H = H || 460;
    const g = ccHeatLayout(W, H, rows, maxT, title);
    const padL = g.padL, padT = g.padT, plotW = g.plotW, plotH = g.plotH;
    const X = t => padL + (t / Math.max(0.1, maxT)) * plotW;
    const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="sans-serif">', '<rect width="100%" height="100%" fill="#ffffff"/>'];
    if (title) parts.push('<text x="14" y="24" font-size="' + (W < 390 ? 11.5 : (W < 460 ? 13 : 15)) + '" font-weight="600" fill="#17202a">' + xe(title) + '</text>');
    niceTicks(0, maxT, 6).forEach(t => { const x = X(t); parts.push('<line x1="' + fc(x) + '" y1="' + padT + '" x2="' + fc(x) + '" y2="' + (padT + plotH) + '" stroke="#eef1f5"/><text x="' + fc(x) + '" y="' + fc(padT + plotH + 20) + '" font-size="11" fill="#5d6b7a" text-anchor="middle">' + xe(fmtTick(t) + ' h') + '</text>'); });
    const n = rows.length, rowH = n ? Math.max(1, plotH / n) : plotH;
    rows.forEach((c, i) => { const y = padT + i * rowH; (c.segments || []).forEach(seg => { const st = Math.max(0, Number(seg.start_h)), en = Math.min(maxT, Number(seg.end_h)); if (!(en > st) || !CC_COLORS[seg.phase]) return; parts.push('<rect x="' + fc(X(st)) + '" y="' + fc(y) + '" width="' + fc(Math.max(0.7, X(en) - X(st))) + '" height="' + fc(Math.max(1, rowH + 0.4)) + '" fill="' + CC_COLORS[seg.phase] + '"/>'); }); });
    parts.push('<rect x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + plotH + '" fill="none" stroke="#8a99aa"/>');
    if (g.legendRight) {
      const lx = padL + plotW + 14; let ly = padT + 4;
      CC_PHASES.forEach(ph => { parts.push('<rect x="' + lx + '" y="' + ly + '" width="16" height="15" fill="' + CC_COLORS[ph] + '"/><text x="' + (lx + 22) + '" y="' + (ly + 12) + '" font-size="12" fill="#334155">' + ph + '</text>'); ly += 25; });
      parts.push('<text x="' + lx + '" y="' + (ly + 16) + '" font-size="11" fill="#5d6b7a">' + n + ' cells</text>');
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
  function ccCountsAtTime(frames, cells, tH) {
    const counts = { G1: 0, S: 0, G2: 0, M: 0 };
    if (Array.isArray(frames) && frames.length) {
      let best = frames[0], bd = Infinity;
      frames.forEach(f => { const d = Math.abs(Number(f.time_h) - tH); if (d < bd) { bd = d; best = f; } });
      const c = best.counts || best.fractions || {};
      CC_PHASES.forEach(p => { counts[p] = Number(c[p]) || 0; });
      return counts;
    }
    (cells || []).forEach(c => {
      let phase = null;
      if (Array.isArray(c.segments)) {
        const seg = c.segments.find(s => tH >= Number(s.start_h) && tH <= Number(s.end_h));
        if (seg) phase = seg.phase;
      } else if (Array.isArray(c.phases) && Number.isFinite(Number(c.birth_h))) {
        let t = Number(c.birth_h);
        for (const p of CC_PHASES) { const d = Number(c.phases[p]) || 0; if (tH >= t && tH <= t + d) { phase = p; break; } t += d; }
      }
      if (phase && counts[phase] !== undefined) counts[phase]++;
    });
    return counts;
  }

  /* ---------------- Cell cycle section ---------------- */
  window.initCellCycleSection = async function (slug, meta) {
    const card = $('#cellCycleCard');
    if (!card) return;
    const statusEl = $('#ccStatus');
    const body = $('#ccBody');
    const state = { data: null, cells: [], subset: [], founder: 'all', cell: 'all', frameIdx: 0 };
    function setBodyMsg(txt, kind) { setStatus(statusEl, txt, kind || ''); }
    function currentCells() {
      const d = state.data;
      if (!d) return [];
      return d.cells || [];
    }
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
      const base = state.subset.length && state.cell !== 'all' || state.founder !== 'all' ? state.subset : (d.cells || []);
      // map selected cells onto heatmap_cells/segments where available
      const hm = d.heatmap_cells || [];
      const byId = new Map();
      base.forEach(c => byId.set(String(c.id), c));
      let source = hm.filter(h => byId.has(String(h.id)));
      if (!source.length) source = base.map(c => ({ id: c.id, founder: c.founder, gen: c.gen, birth_h: c.birth_h, segments: (c.segments || null), phases: c.phases }));
      if (state.cell !== 'all' || state.founder !== 'all') {
        const ids = new Set(base.map(c => String(c.id)));
        source = hm.filter(h => ids.has(String(h.id)));
        if (!source.length) source = base.map(c => ({ id: c.id, founder: c.founder, gen: c.gen, birth_h: c.birth_h, segments: c.segments || null, phases: c.phases }));
      }
      return source;
    }
    function renderAll() {
      const d = state.data;
      if (!d || !d.available) return;
      applyFilter();
      const subset = state.subset;
      const timed = ccCompleteCells(subset);
      const nTrue = ccTrueCompleteCount(timed);
      const infoEl = $('#ccSubsetInfo');
      if (infoEl) infoEl.textContent = subset.length + ' cell' + (subset.length === 1 ? '' : 's') + ' selected · ' + nTrue + ' complete cycle' + (nTrue === 1 ? '' : 's') + (timed.length > nTrue ? ' · ' + (timed.length - nTrue) + ' estimated/partial' : '');
      // phase stats tiles
      const tiles = $('#ccSummaryTiles');
      if (tiles) {
        const sum = d.summary || {};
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
        html += '<div class="cc-tile cc-tile-total"><div><strong>Total cycle</strong><div class="cc-tile-val">' + (Number.isFinite(meanTot) ? meanTot.toFixed(2) + ' ± ' + sdTot.toFixed(2) + ' h' : '—') + '</div><div class="muted cc-tile-sub">n=' + nTrue + ' complete' + (totals.length > nTrue ? ' (' + (totals.length - nTrue) + ' estimated)' : '') + '</div></div></div>';
        tiles.innerHTML = html;
      }
      // box / violin
      const groups = ccPhaseGroups(subset);
      const boxCanvas = $('#ccBoxCanvas'), violinCanvas = $('#ccViolinCanvas');
      if (boxCanvas) {
        if (typeof drawRegionChartPage === 'function') drawRegionChartPage(boxCanvas, groups, { plotType: 'box', title: 'Phase durations — box plots (h)' });
      }
      if (violinCanvas) {
        if (typeof drawRegionChartPage === 'function') drawRegionChartPage(violinCanvas, groups, { plotType: 'violin', title: 'Phase durations — violin plots (h)' });
      }
      state.groups = groups;
      // stack
      const stackCanvas = $('#ccStackCanvas');
      const stackData = ccStackData(subset);
      state.stackData = stackData;
      if (stackCanvas) {
        const setup = ccCanvasSetup(stackCanvas, 360);
        if (setup) ccDrawStack(setup.ctx, setup.W, setup.H, stackData, { title: 'Total cell-cycle time split by phase' });
      }
      // time slider / hist / heatmap
      const frames = d.frames || [];
      let maxT = 0;
      frames.forEach(f => { maxT = Math.max(maxT, Number(f.time_h) || 0); });
      const heat = ccHeatRows(heatRowsForSubset(), frames);
      maxT = Math.max(maxT, heat.maxT, 0.1);
      state.maxT = maxT;
      state.heatRows = heat.rows;
      const slider = $('#ccTimeSlider');
      if (slider) {
        slider.max = String(Math.max(0, frames.length ? frames.length - 1 : 100));
        if (state.frameIdx >= Number(slider.max)) state.frameIdx = Math.max(0, Math.min(state.frameIdx, Number(slider.max)));
        slider.value = String(state.frameIdx);
        const tH = frames.length ? Number(frames[state.frameIdx].time_h) : (Number(slider.max) ? (state.frameIdx / Number(slider.max)) * maxT : 0);
        const lbl = $('#ccTimeLabel');
        if (lbl) lbl.textContent = 't = ' + fmt(tH) + ' h';
        const counts = ccCountsAtTime(frames, subset, tH);
        state.histCounts = counts;
        state.histTime = tH;
        const total = CC_PHASES.reduce((s, p) => s + (Number(counts[p]) || 0), 0);
        const histCanvas = $('#ccHistCanvas');
        if (histCanvas) {
          const setup = ccCanvasSetup(histCanvas, 300);
          if (setup) ccDrawHist(setup.ctx, setup.W, setup.H, counts, total, 't = ' + fmt(tH) + ' h', { title: 'Virtual PI staining — cells in each phase' });
        }
      }
      const heatCanvas = $('#ccHeatCanvas');
      if (heatCanvas) {
        const rowCount = Math.max(1, heat.rows.length);
        const cssH = clamp(rowCount * (rowCount > 120 ? 3 : 6) + 110, 260, 1600);
        const setup = ccCanvasSetup(heatCanvas, cssH);
        if (setup) {
          if (!heat.rows.length) {
            setup.ctx.fillStyle = '#ffffff'; setup.ctx.fillRect(0, 0, setup.W, setup.H);
            setup.ctx.fillStyle = '#5d6b7a'; setup.ctx.font = '13px sans-serif'; setup.ctx.textAlign = 'center'; setup.ctx.fillText('No phase trajectories available for this selection.', setup.W / 2, setup.H / 2);
          } else ccDrawHeat(setup.ctx, setup.W, setup.H, heat.rows, maxT, { title: 'Cell-cycle phase time course (rows = individual cells)', canvas: heatCanvas, dpr: setup.dpr });
        }
      }
    }
    function cellLabel(c) { return 'Cell ' + c.id + (c.founder !== undefined ? ' (F' + c.founder + (c.gen !== undefined ? ', G' + c.gen : '') + ')' : '') + (c.complete === true ? '' : ' [partial/estimated]'); }
    setBodyMsg('Loading cell-cycle analysis from snapshot trajectories…', 'info');
    try {
      const d = await fetchJSON('/api/runs/' + enc(slug) + '/cellcycle');
      state.data = d;
      if (!d || !d.available) {
        setBodyMsg((d && d.reason) || 'Cell-cycle phase markers (Cdh1, cycA, cycB, cycE, Mass) were not recorded in this run’s snapshots. New spatial runs automatically record these markers.', 'info');
        if (body) body.classList.add('hidden-section');
        return;
      }
      body.classList.remove('hidden-section');
      setBodyMsg('', '');
      state.cells = d.cells || [];
      const founders = Array.from(new Set(state.cells.map(c => String(c.founder)).filter(v => v !== 'undefined'))).sort((a, b) => Number(a) - Number(b));
      const fsel = $('#ccFounder');
      if (fsel) {
        fsel.innerHTML = '<option value="all">All founders (' + state.cells.length + ' cells)</option>' + founders.map(f => '<option value="' + esc(f) + '">Founder ' + esc(f) + '</option>').join('');
        fsel.value = 'all';
      }
      const csel = $('#ccCell');
      if (csel) {
        csel.innerHTML = '<option value="all">All cells</option>' + state.cells.map(c => '<option value="' + esc(c.id) + '">' + esc(cellLabel(c)) + '</option>').join('');
        csel.value = 'all';
      }
      state.frameIdx = Math.max(0, (d.frames || []).length - 1);
      renderAll();
      // re-render on resize for the box/violin canvases
      window.addEventListener('resize', () => { if (state.data && state.data.available && document.body.contains(card)) renderAll(); }, { once: true });
    } catch (err) {
      setBodyMsg('Could not load cell-cycle analysis: ' + (err && err.message ? err.message : err), 'error');
      if (body) body.classList.add('hidden-section');
    }
    // control handlers (attach once)
    if (card._ccWired) return;
    card._ccWired = true;
    const fsel = $('#ccFounder'), csel = $('#ccCell'), slider = $('#ccTimeSlider');
    if (fsel) fsel.addEventListener('change', () => { state.founder = fsel.value; state.cell = 'all'; if (csel) csel.value = 'all'; renderAll(); });
    if (csel) csel.addEventListener('change', () => { state.cell = csel.value; renderAll(); });
    if (slider) slider.addEventListener('input', () => { state.frameIdx = parseInt(slider.value, 10) || 0; renderAll(); });
    // hover tooltip on heatmap
    const heatCanvas = $('#ccHeatCanvas');
    const tip = $('#ccHeatTip');
    if (heatCanvas && tip) {
      heatCanvas.addEventListener('mousemove', e => {
        const geom = heatCanvas._heatGeom;
        if (!geom || !geom.rows) { tip.style.display = 'none'; return; }
        const rect = heatCanvas.getBoundingClientRect();
        const x = (e.clientX - rect.left) * (heatCanvas.width / rect.width) / geom.dpr;
        const y = (e.clientY - rect.top) * (heatCanvas.height / rect.height) / geom.dpr;
        const g = geom.g;
        if (x < g.padL || x > g.padL + g.plotW || y < g.padT || y > g.padT + g.plotH) { tip.style.display = 'none'; return; }
        const i = clamp(Math.floor((y - g.padT) / geom.rowH), 0, geom.rows.length - 1);
        const row = geom.rows[i];
        const tH = ((x - g.padL) / g.plotW) * g.maxT;
        const seg = (row.segments || []).find(s => tH >= s.start_h && tH <= s.end_h);
        tip.textContent = 'Cell ' + row.id + (row.founder !== undefined ? ' · founder ' + row.founder : '') + ' · t=' + fmt(tH, 1) + ' h' + (seg ? ' · ' + seg.phase : '');
        tip.style.display = 'block';
        tip.style.left = Math.round(e.clientX + 12) + 'px';
        tip.style.top = Math.round(e.clientY + 12) + 'px';
      });
      heatCanvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    }
    // export buttons
    $$('[data-cc-export]', card).forEach(btn => btn.addEventListener('click', async () => {
      const what = btn.getAttribute('data-cc-export'), fmt = btn.getAttribute('data-fmt') || 'png';
      if (!state.data || !state.data.available) return;
      const base = sanitizeExportBase('cellcycle-' + slug + '-' + what + '-' + (state.cell !== 'all' ? 'cell' + state.cell : (state.founder !== 'all' ? 'founder' + state.founder : 'all')));
      try {
        if (what === 'box' || what === 'violin') {
          const groups = state.groups || [];
          const opts = { plotType: what, title: 'Phase durations — ' + (what === 'box' ? 'box plots' : 'violin plots') + ' (h)' };
          if (fmt === 'png') await exportRegionPlotPNG(groups, opts, base);
          else if (fmt === 'tiff') await exportRegionPlotTIFF(groups, opts, base);
          else {
            const geom = buildRegionPlotGeometry(1100, 430, groups, opts);
            downloadBlob(regionGeometryToSVG(geom), base + '.svg');
          }
        } else if (what === 'stack') {
          const title = 'Total cell-cycle time split by phase';
          const data = state.stackData || ccStackData(state.subset);
          if (fmt === 'svg') return ccDownloadSvgText(ccStackSvg(data, title, 1000, 420), base);
          const c = ccOffscreen(1000, 420, (ctx, W, H) => ccDrawStack(ctx, W, H, data, { title }));
          if (fmt === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
        } else if (what === 'hist') {
          const frames = state.data.frames || [];
          const tH = state.histTime !== undefined ? state.histTime : 0;
          const counts = state.histCounts || ccCountsAtTime(frames, state.subset, tH);
          const total = CC_PHASES.reduce((s, p) => s + (Number(counts[p]) || 0), 0);
          const title = 'Virtual PI staining — cells in each phase (t=' + fmt(tH) + ' h)';
          if (fmt === 'svg') return ccDownloadSvgText(ccHistSvg(counts, total, title, 760, 320), base);
          const c = ccOffscreen(760, 320, (ctx, W, H) => ccDrawHist(ctx, W, H, counts, total, 't = ' + fmt(tH) + ' h', { title }));
          if (fmt === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
        } else if (what === 'heat') {
          const rows = state.heatRows || [], maxT = state.maxT || 1;
          const title = 'Cell-cycle phase time course (rows = individual cells)';
          if (fmt === 'svg') return ccDownloadSvgText(ccHeatSvg(rows, maxT, title, 1000, 460), base);
          const c = ccOffscreen(1000, 460, (ctx, W, H) => ccDrawHeat(ctx, W, H, rows, maxT, { title }));
          if (fmt === 'png') await ccDownloadPng(c, base); else await ccDownloadTiff(c, base);
        } else if (what === 'csv') {
          const lines = ['cell_id,founder,gen,parent,birth_h,end_h,complete,cycle_h,G1_h,S_h,G2_h,M_h,G1S_h,SG2_h,G2M_h,M_transition_h'];
          const cells = state.subset.length ? state.subset : state.cells;
          cells.forEach(c => {
            const p = c.phases || {}, tr = c.transitions || {};
            lines.push([c.id, c.founder, c.gen, c.parent, c.birth_h, c.end_h, c.complete, c.cycle_h, p.G1, p.S, p.G2, p.M, tr.G1S_t, tr.SG2_t, tr.G2M_t, tr.M_t].map(v => (v === undefined || v === null ? '' : v)).join(','));
          });
          downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), base + '.csv');
        }
      } catch (err) {
        setBodyMsg('Export failed: ' + (err && err.message ? err.message : err), 'error');
      }
    }));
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
})();
