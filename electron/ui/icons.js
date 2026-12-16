'use strict';

// Each glyph uses the same 24-unit drawing grid. Only keys from this table supply SVG data.
const stationGlyph = (() => {
  const strokes = {
    dashboard: 'M3 11 12 4l9 7M5.5 10v10H10v-6h4v6h4.5V10',
    grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    automation: 'M13 2 5 13h6l-1 9 9-13h-7z',
    settings: 'M4 7h7m5 0h4M4 17h3m5 0h8M11 4h5v6h-5zM7 14h5v6H7z',
    scout: 'M12 2.5 19 5l2.5 7-3 7-6.5 2.5L5 19l-2.5-7L5 5zM16.5 7.5l-3 6-6 3 3-6z',
    sessions: 'M3 7h13v11H3zM7 4h13v10M7 12h5m-2.5-2.5v5',
    memory: 'M6.5 6.5h11v11h-11zM9 2.5v4m6-4v4m-6 11v4m6-4v4m2.5-12h4m-4 5.5h4m-19-5.5h4m-4 5.5h4',
    leaf: 'M4 15c0-8 8-10 16-11 0 8-2 15-10 15M4 21 15 10m-7 7v-5',
    moon: 'M19.5 15A8.5 8.5 0 0 1 9 4a8.5 8.5 0 1 0 10.5 11z',
    play: 'M7 4.5 19 12 7 19.5z',
    globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0zM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18z',
    chevron: 'm8 10 4 4 4-4',
    open: 'M6 18 18 6M8 6h10v10',
    reload: 'M20 10a8 8 0 1 0-2.5 8M20 4v6h-6',
    sound: 'M3 10h4l5-5v14l-5-5H3zm12-2a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14',
    muted: 'M3 10h4l5-5v14l-5-5H3zm13-1 5 6m0-6-5 6',
    info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0zM12 11v5m0-9v.5',
    terminal: 'M3 5h18v14H3zm4 4 3 3-3 3m6 0h4',
    compass: 'm12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5z',
    route: 'M5 19h9a4 4 0 0 0 0-8H9a3 3 0 0 1 0-6h8m-3-3 3 3-3 3M7 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0z',
    pin: 'M8 4h8l-1.5 6 3.5 4H6l3.5-4zM12 14v7',
    expand: 'M3 8V4h5m13 4V4h-5M3 16v4h5m13-4v4h-5',
    close: 'm6 6 12 12m0-12L6 18',
    activity: 'M2 13h5l3-7 4 12 3-7 2 2h3',
    folder: 'M3 6h7l2 3h9v10H3z',
    pack: 'M7 8V6a5 5 0 0 1 10 0v2m-12 0h14l1 12H4zm3 5h8v4H8z',
    reward: 'M4 9h16v4H4zm2 4v7h12v-7m-6-4v11m0-11C4 9 6 1 10 5l2 4c8 0 6-8 2-4z',
    broadcast: 'M9 17a7 7 0 0 1 0-12m6 12a7 7 0 0 0 0-12M7 20A11 11 0 0 1 7 2m10 18a11 11 0 0 0 0-18M12 11v9m0-10v1',
    mountain: 'm2 19 8-14 6 10 2-4 4 8zm5-8 3 1 2-2',
    camp: 'm2 20 10-16 10 16H2zm6 0 4-8 4 8M9 4l3 2 3-2',
    twitch: 'M5 3h15v11l-4 4h-4l-3 3H7v-3H4V6zm6 4v5m4-5v5',
    kick: 'M5 3h5v6h2V6h3V3h4v6h-3v3h-2v0h2v3h3v6h-4v-3h-3v-3h-2v6H5z',
    up: 'm6 15 6-6 6 6',
  };
  return function glyph(name, className = '') {
    const path = strokes[name];
    if (!path) return '';
    return `<svg class="glyph ${className}" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${path}"/></svg>`;
  };
})();

for (const host of document.querySelectorAll('[data-glyph]')) {
  host.innerHTML = stationGlyph(host.dataset.glyph);
}
