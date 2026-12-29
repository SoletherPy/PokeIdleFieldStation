(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.FieldStation = root.FieldStation || {};

  const WIDTH = 560;
  const HEIGHT = 196;
  // Keep the average and limit captions above the plotted values, including
  // when the entire book falls below the selected limit.
  const PAD = Object.freeze({ top: 28, right: 116, bottom: 28, left: 10 });
  const TAG_Y = 16;
  const PLOT_W = WIDTH - PAD.left - PAD.right;
  const PLOT_H = HEIGHT - PAD.top - PAD.bottom;

  function escapeXml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  // Keep the full value even when adjacent prices differ by a single coin.
  function fitLabel(label, width) {
    return String(label).length * 10 > width
      ? ` textLength="${width}" lengthAdjust="spacingAndGlyphs"` : '';
  }

  function drawAxis(parts, min, max, yFor, formatInt, limitY = null) {
    const top = Math.floor(max);
    const span = top - Math.ceil(min);
    const intervals = Math.min(4, span);
    for (let i = 0; i <= intervals; i += 1) {
      const value = top - Math.round(span * i / Math.max(1, intervals));
      const y = yFor(value);
      parts.push(`<line class="mc-grid" x1="${PAD.left}" y1="${y.toFixed(1)}" x2="${WIDTH - PAD.right}" y2="${y.toFixed(1)}"/>`);
      if (limitY !== null && Math.abs(y - limitY) < 20) continue;
      const label = formatInt(value);
      parts.push(`<text class="mc-axis" x="${WIDTH - PAD.right + 6}" y="${(y + 4).toFixed(1)}"${fitLabel(label, PAD.right - 10)}>${escapeXml(label)}</text>`);
    }
  }

  function shortTime(ts) {
    if (!Number.isFinite(ts)) return '';
    try {
      const d = new Date(ts);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${hh}:${mm}:${ss}`;
    } catch {
      return '';
    }
  }

  function computeRange(values) {
    const valid = values.map(Number).filter(v => Number.isFinite(v) && v > 0);
    if (!valid.length) return { min: 0, max: 1 };
    let min = Math.min(...valid);
    let max = Math.max(...valid);
    if (min === max) {
      const margin = Math.max(1, Math.round(min * 0.08));
      min = Math.max(0, min - margin);
      max = max + margin;
    } else {
      const pad = (max - min) * 0.14;
      min = Math.max(0, min - pad);
      max = max + pad;
    }
    return { min, max };
  }

  function buildPriceChartSvg({
    history = [],
    bestAsk = null,
    updatedAt = null,
    avg7d = null,
    limitPrice = null,
    formatInt = n => String(Math.round(Number(n) || 0)),
    t = key => key,
  } = {}) {
    const clean = (Array.isArray(history) ? history : [])
      .filter(p => p && Number.isFinite(Number(p.price)) && Number(p.price) > 0)
      .map(p => ({ at: Number(p.at) || 0, price: Number(p.price), units: p.units ?? null }));

    if (!clean.length && Number.isFinite(Number(bestAsk)) && Number(bestAsk) > 0) {
      clean.push({ at: Number(updatedAt) || 0, price: Number(bestAsk), units: null });
    }

    if (!clean.length) {
      return { empty: true, html: '', points: [], stats: null };
    }

    const avgVal = Number(avg7d?.avg);
    const hasAvg = Number.isFinite(avgVal) && avgVal > 0;
    const limitVal = Number(limitPrice);
    const hasLimit = Number.isFinite(limitVal) && limitVal > 0;

    const allPrices = clean.map(p => p.price);
    const high = Math.max(...allPrices);
    const low = Math.min(...allPrices);
    const firstPrice = clean[0].price;
    const lastPrice = clean[clean.length - 1].price;
    const deltaPct = firstPrice > 0 ? ((lastPrice - firstPrice) / firstPrice) * 100 : 0;

    const scaleInputs = [...allPrices];
    if (hasAvg) scaleInputs.push(avgVal);
    if (hasLimit && limitVal <= high * 2.5 && limitVal >= low * 0.35) scaleInputs.push(limitVal);
    const { min, max } = computeRange(scaleInputs);
    const span = Math.max(1e-6, max - min);

    const yFor = val => PAD.top + PLOT_H * (1 - Math.max(0, Math.min(1, (val - min) / span)));
    // Scans, holds and time away from the desk can space readings unevenly.
    // Use sample order only when the series has no usable time axis.
    const firstAt = clean[0].at;
    const duration = clean.at(-1).at - firstAt;
    const timed = duration > 0 && clean.every((pt, i) => Number.isFinite(pt.at) && pt.at > 0 &&
      (i === 0 || pt.at >= clean[i - 1].at));
    const xFor = (pt, index) => {
      const fraction = timed ? (pt.at - firstAt) / duration : clean.length === 1 ? 1 : index / (clean.length - 1);
      return PAD.left + fraction * PLOT_W;
    };

    const coords = clean.map((point, index) => ({
      ...point,
      index,
      x: xFor(point, index),
      y: yFor(point.price),
    }));

    const parts = [];
    // Horizontal grid lines + right Y-axis labels
    drawAxis(parts, min, max, yFor, formatInt, hasLimit ? yFor(limitVal) : null);

    // Bottom time labels
    const midX = PAD.left + PLOT_W / 2;
    const middle = coords.reduce((best, pt) => Math.abs(pt.x - midX) < Math.abs(best.x - midX) ? pt : best);
    const ticks = clean.length === 1 ? [coords[0]] : [coords[0], coords.at(-1)];
    if (Math.abs(middle.x - midX) <= PLOT_W / 5) ticks.splice(1, 0, middle);
    for (const pt of ticks) {
      const anchor = pt === coords.at(-1) ? 'end' : pt.index === 0 ? 'start' : 'middle';
      if (pt.at) parts.push(`<text class="mc-axis mc-axis-x" x="${pt.x.toFixed(1)}" y="${HEIGHT - 6}" text-anchor="${anchor}">${escapeXml(shortTime(pt.at))}</text>`);
    }

    // Area + line path
    const bottomY = (PAD.top + PLOT_H).toFixed(1);
    if (coords.length === 1) {
      const y = coords[0].y.toFixed(1);
      parts.push(`<path class="mc-area" d="M${PAD.left} ${y} L${WIDTH - PAD.right} ${y} L${WIDTH - PAD.right} ${bottomY} L${PAD.left} ${bottomY} Z"/>`);
      parts.push(`<path class="mc-line" d="M${PAD.left} ${y} L${WIDTH - PAD.right} ${y}"/>`);
    } else {
      const lineD = coords.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
      const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)} ${bottomY} L${coords[0].x.toFixed(1)} ${bottomY} Z`;
      parts.push(`<path class="mc-area" d="${areaD}"/>`);
      parts.push(`<path class="mc-line" d="${lineD}"/>`);
    }

    // 7d average reference line
    if (hasAvg) {
      const ay = yFor(avgVal);
      parts.push(`<line class="mc-ref mc-ref-avg" x1="${PAD.left}" y1="${ay.toFixed(1)}" x2="${WIDTH - PAD.right}" y2="${ay.toFixed(1)}"/>`);
      parts.push(`<text class="mc-tag mc-tag-avg" x="${PAD.left + 4}" y="${TAG_Y}">${escapeXml(t('market.chartAvgShort'))} ${escapeXml(formatInt(Math.round(avgVal)))}</text>`);
    }

    // User max-price limit reference line
    if (hasLimit) {
      const ly = yFor(limitVal);
      const clampedLabel = limitVal > max ? '▲ ' : limitVal < min ? '▼ ' : '';
      parts.push(`<line class="mc-ref mc-ref-limit" x1="${PAD.left}" y1="${ly.toFixed(1)}" x2="${WIDTH - PAD.right}" y2="${ly.toFixed(1)}"/>`);
      const label = clampedLabel + formatInt(limitVal);
      parts.push(`<rect class="mc-pill mc-pill-limit" x="${WIDTH - PAD.right + 2}" y="${(ly - 10).toFixed(1)}" width="${PAD.right - 4}" height="20" rx="3"/>`);
      parts.push(`<text class="mc-pill-text mc-pill-text-limit" x="${WIDTH - PAD.right + 6}" y="${(ly + 4).toFixed(1)}"${fitLabel(label, PAD.right - 12)}>${escapeXml(label)}</text>`);
    }

    // Latest ASK price line & dot
    const last = coords[coords.length - 1];
    parts.push(`<line class="mc-ref mc-ref-last" x1="${PAD.left}" y1="${last.y.toFixed(1)}" x2="${WIDTH - PAD.right}" y2="${last.y.toFixed(1)}"/>`);
    parts.push(`<circle class="mc-last-dot" cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="4"/>`);

    // Interactive point targets for hover inspection
    for (const pt of coords) {
      parts.push(`<circle class="mc-hit" data-point-idx="${pt.index}" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="8"/>`);
    }

    return {
      empty: false,
      viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
      html: parts.join(''),
      points: clean,
      stats: { high, low, last: lastPrice, deltaPct, count: clean.length },
    };
  }

  function buildDepthChartSvg({
    levels = [],
    currencyLabel = '',
    limitPrice = null,
    formatInt = n => String(Math.round(Number(n) || 0)),
    t = key => key,
  } = {}) {
    const clean = (Array.isArray(levels) ? levels : [])
      .filter(l => l && Number.isFinite(Number(l.price)) && Number(l.price) > 0 && Number(l.units) > 0)
      .map(l => ({ price: Number(l.price), units: Number(l.units), held: Math.max(0, Number(l.held) || 0) }))
      .sort((a, b) => a.price - b.price);

    if (!clean.length) {
      return { empty: true, html: '', steps: [] };
    }

    let cum = 0;
    const steps = clean.map(level => {
      cum += level.units;
      return { ...level, depth: cum };
    });
    const maxDepth = Math.max(1, cum);
    const yFor = depth => PAD.top + PLOT_H * (1 - Math.max(0, Math.min(1, depth / maxDepth)));
    const slotW = PLOT_W / steps.length;
    const bottomY = PAD.top + PLOT_H;

    const parts = [];
    // Horizontal grid lines + right cumulative unit labels
    drawAxis(parts, 0, maxDepth, yFor, formatInt);

    // Stepped cumulative ASK depth curve
    const linePts = [];
    for (let i = 0; i < steps.length; i += 1) {
      const x0 = PAD.left + i * slotW;
      const x1 = x0 + slotW;
      const y = yFor(steps[i].depth);
      linePts.push([x0, y], [x1, y]);
    }
    const lineD = linePts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${(PAD.left + PLOT_W).toFixed(1)} ${bottomY.toFixed(1)} L${PAD.left} ${bottomY.toFixed(1)} Z`;
    parts.push(`<path class="mc-depth-area" d="${areaD}"/>`);
    parts.push(`<path class="mc-depth-line" d="${lineD}"/>`);

    // Held-units bar highlights & clickable ASK columns (fills max price only)
    const last = steps.length - 1;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const x0 = PAD.left + i * slotW;
      const yTop = yFor(step.depth);
      if (step.held > 0) {
        const heldH = Math.max(3, (step.held / maxDepth) * PLOT_H);
        const hy = Math.max(yTop, bottomY - heldH);
        parts.push(`<rect class="mc-depth-held" x="${(x0 + 1).toFixed(1)}" y="${hy.toFixed(1)}" width="${Math.max(2, slotW - 2).toFixed(1)}" height="${(bottomY - hy).toFixed(1)}"/>`);
      }
      const held = step.held ? ' (' + t('market.held', { count: formatInt(step.held) }) + ')' : '';
      step.label = [
        [t('market.ask'), formatInt(step.price), currencyLabel].filter(Boolean).join(' '),
        t('market.units') + ' ' + formatInt(step.units) + held,
        t('market.depth') + ' ' + formatInt(step.depth),
      ].join(' · ');
      parts.push(`<rect class="mc-depth-hit" data-ask="${step.price}" data-depth-idx="${i}" x="${x0.toFixed(1)}" y="${PAD.top}" width="${slotW.toFixed(1)}" height="${PLOT_H}"><title>${escapeXml(step.label)}</title></rect>`);
      if (i === 0 || i === last || i === Math.floor(last / 2)) {
        const anchor = last && i === 0 ? 'start' : last && i === last ? 'end' : 'middle';
        const x = anchor === 'start' ? x0 : anchor === 'end' ? x0 + slotW : x0 + slotW / 2;
        const label = formatInt(step.price);
        parts.push(`<text class="mc-axis mc-axis-x" x="${x.toFixed(1)}" y="${HEIGHT - 6}" text-anchor="${anchor}"${fitLabel(label, 104)}>${escapeXml(label)}</text>`);
      }
    }

    // Vertical dashed limit marker if limitPrice is set
    const limitVal = Number(limitPrice);
    if (Number.isFinite(limitVal) && limitVal > 0) {
      let eligibleCount = 0;
      for (const step of steps) {
        if (step.price <= limitVal) eligibleCount += 1;
      }
      const lx = PAD.left + Math.min(PLOT_W, Math.max(0, eligibleCount * slotW));
      parts.push(`<line class="mc-ref mc-ref-limit" x1="${lx.toFixed(1)}" y1="${PAD.top}" x2="${lx.toFixed(1)}" y2="${bottomY.toFixed(1)}"/>`);
      const textAnchor = lx > PAD.left + PLOT_W / 2 ? 'end' : 'start';
      const labelX = textAnchor === 'end' ? lx - 4 : lx + 4;
      parts.push(`<text class="mc-tag mc-tag-limit" x="${labelX.toFixed(1)}" y="${TAG_Y}" text-anchor="${textAnchor}">≤ ${escapeXml(formatInt(limitVal))}</text>`);
    }

    return {
      empty: false,
      viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
      html: parts.join(''),
      steps,
    };
  }

  const api = {
    WIDTH,
    HEIGHT,
    buildPriceChartSvg,
    buildDepthChartSvg,
  };

  root.FieldStation.marketChart = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
