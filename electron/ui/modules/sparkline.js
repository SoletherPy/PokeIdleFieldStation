(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.FieldStation = root.FieldStation || {};

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function setAttrIfChanged(el, name, value) {
    const str = String(value);
    if (typeof el.getAttribute !== 'function' || el.getAttribute(name) !== str) {
      el.setAttribute(name, str);
    }
  }

  function createSvgPath(svgEl, role, className) {
    const doc = svgEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;
    const el = typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, 'path')
      : doc.createElement('path');
    el.setAttribute('data-spark', role);
    if (className) el.setAttribute('class', className);
    if (role === 'line') el.setAttribute('fill', 'none');
    svgEl.appendChild(el);
    return el;
  }

  function findChildByAttr(parent, attr, value) {
    if (typeof parent.querySelector === 'function') {
      const found = parent.querySelector(`[${attr}="${value}"]`);
      if (found) return found;
    }
    const children = parent.children || [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (typeof child.getAttribute === 'function' && child.getAttribute(attr) === value) {
        return child;
      }
    }
    return null;
  }

  function renderSparkline(svgEl, values, options = {}) {
    if (!svgEl) return null;
    const width = Number.isFinite(Number(options.width)) && Number(options.width) > 0
      ? Number(options.width)
      : 120;
    const height = Number.isFinite(Number(options.height)) && Number(options.height) > 0
      ? Number(options.height)
      : 28;
    const strokeClass = options.strokeClass || 'spark-line';
    const areaClass = options.areaClass || 'spark-area';
    const padding = Number.isFinite(Number(options.padding)) ? Number(options.padding) : 2;

    setAttrIfChanged(svgEl, 'viewBox', `0 0 ${width} ${height}`);

    let areaPath = findChildByAttr(svgEl, 'data-spark', 'area');
    let linePath = findChildByAttr(svgEl, 'data-spark', 'line');
    if (!areaPath) areaPath = createSvgPath(svgEl, 'area', areaClass);
    if (!linePath) linePath = createSvgPath(svgEl, 'line', strokeClass);
    if (!areaPath || !linePath) return null;

    setAttrIfChanged(areaPath, 'class', areaClass);
    setAttrIfChanged(linePath, 'class', strokeClass);

    const nums = (Array.isArray(values) ? values : [])
      .map(Number)
      .filter(Number.isFinite);

    if (nums.length === 0) {
      setAttrIfChanged(areaPath, 'd', '');
      setAttrIfChanged(linePath, 'd', '');
      return { points: [], min: 0, max: 0 };
    }

    const rawMin = Number.isFinite(Number(options.min)) ? Number(options.min) : Math.min(...nums);
    const rawMax = Number.isFinite(Number(options.max)) ? Number(options.max) : Math.max(...nums);
    const span = rawMax - rawMin;

    const pad = Math.max(0, Math.min(padding, height / 3, width / 3));
    const innerW = Math.max(1, width - pad * 2);
    const innerH = Math.max(1, height - pad * 2);

    const yFor = (val) => {
      if (!(span > 0)) return pad + innerH / 2;
      const ratio = (val - rawMin) / span;
      const clamped = Math.max(0, Math.min(1, ratio));
      return pad + innerH * (1 - clamped);
    };

    const points = nums.length === 1
      ? [[pad, yFor(nums[0])], [pad + innerW, yFor(nums[0])]]
      : nums.map((val, idx) => [
          pad + (idx / (nums.length - 1)) * innerW,
          yFor(val),
        ]);

    const lineD = points
      .map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`)
      .join(' ');
    const bottomY = (height - pad).toFixed(1);
    const firstX = points[0][0].toFixed(1);
    const lastX = points[points.length - 1][0].toFixed(1);
    const areaD = `${lineD} L${lastX} ${bottomY} L${firstX} ${bottomY} Z`;

    setAttrIfChanged(linePath, 'd', lineD);
    setAttrIfChanged(areaPath, 'd', areaD);

    return { points, min: rawMin, max: rawMax };
  }

  function renderStackedBar(containerEl, segments) {
    if (!containerEl) return { total: 0 };
    const doc = containerEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return { total: 0 };

    const list = Array.isArray(segments) ? segments : [];
    const normalized = list
      .filter((seg) => seg && seg.key)
      .map((seg) => ({
        key: String(seg.key),
        value: Math.max(0, Number(seg.value) || 0),
        className: seg.className || '',
        title: seg.title || seg.label || '',
      }));

    const total = normalized.reduce((sum, seg) => sum + seg.value, 0);

    const existingByKey = new Map();
    const children = containerEl.children || [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      const key = typeof child.getAttribute === 'function' ? child.getAttribute('data-segment') : null;
      if (key) existingByKey.set(key, child);
    }

    const activeKeys = new Set();
    for (const seg of normalized) {
      activeKeys.add(seg.key);
      let el = existingByKey.get(seg.key);
      if (!el) {
        el = doc.createElement('div');
        el.setAttribute('data-segment', seg.key);
        containerEl.appendChild(el);
        existingByKey.set(seg.key, el);
      }
      const nextClass = seg.className
        ? `ram-bar-segment ${seg.className}`
        : `ram-bar-segment ram-seg-${seg.key}`;
      if (el.className !== nextClass) el.className = nextClass;

      const pct = total > 0 ? (seg.value / total) * 100 : 0;
      const isVisible = seg.value > 0 && pct > 0;
      if (Boolean(el.hidden) !== !isVisible) el.hidden = !isVisible;

      const widthStr = isVisible ? `${pct.toFixed(2)}%` : '0%';
      if (el.style && el.style.width !== widthStr) el.style.width = widthStr;

      if (seg.title) {
        if (el.title !== seg.title) el.title = seg.title;
        setAttrIfChanged(el, 'aria-label', seg.title);
      }
    }

    for (const [key, child] of existingByKey.entries()) {
      if (!activeKeys.has(key) && typeof child.remove === 'function') {
        child.remove();
      }
    }

    return { total };
  }

  const api = {
    renderSparkline,
    renderStackedBar,
  };

  root.FieldStation.sparkline = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
