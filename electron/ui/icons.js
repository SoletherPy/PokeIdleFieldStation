'use strict';

// Each glyph uses the same 24-unit drawing grid. Only keys from this table supply SVG data.
const stationGlyph = (() => {
  const strokes = {
    market: 'M3 3v18h18M6 15l5-6 4 3 6-8m-5 0h5v5',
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
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 1 0 0-14zm5 12 4.5 4.5',
    command: 'M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z',
    bell: 'M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9zm-7.7 13a2 2 0 0 0 3.4 0',
    bellOff: 'M13.7 21a2 2 0 0 1-3.4 0M18.6 13A14.4 14.4 0 0 1 18 8a6 6 0 0 0-9.3-5M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14M2 2l20 20',
    download: 'M12 3v12m0 0-4-4m4 4 4-4M4 17v3h16v-3',
    palette: 'M12 3a9 9 0 0 0 0 18c1.5 0 2.5-1 2.5-2.2 0-.6-.2-1.1-.6-1.5-.4-.4-.6-.9-.6-1.5 0-1.2 1-2.2 2.2-2.2H17a4 4 0 0 0 4-4c0-3.8-4-6.6-9-6.6zM7.5 11.5h.01M10 8h.01M14 8h.01M16.5 11.5h.01',
    sparkles: 'M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6zM19 15l.7 2.3L22 18l-2.3.7L19 21l-.7-2.3L16 18l2.3-.7zM5 17l.5 1.5L7 19l-1.5.5L5 21l-.5-1.5L3 19l1.5-.5z',
    layoutFocus: 'M3 4h11v16H3zM17 4h4v4h-4zM17 10h4v4h-4zM17 16h4v4h-4z',
    layoutPair: 'M3 4h8v16H3zM13 4h8v16h-8z',
    trash: 'M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3',
    zap: 'M13 2 4 14h7l-1 8 9-12h-7z',
    cpu: 'M7 7h10v10H7zM10 10h4v4h-4zM9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4',
    check: 'M5 12.5 9.5 17 19 7',
    alert: 'M12 3 2.5 20h19zM12 9.5v4.5m0 3v.5',
    sun: 'M12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
    tray: 'M4 4h16l2 10v6H2v-6zm-2 10h6l2 2h4l2-2h6',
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
