'use strict';

const { ACCOUNT_IDS } = require('./config-store');

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Math.round(Number(rect.x) || 0);
  const y = Math.round(Number(rect.y) || 0);
  const width = Math.max(0, Math.round(Number(rect.width) || 0));
  const height = Math.max(0, Math.round(Number(rect.height) || 0));
  if (width < 20 || height < 20) return null;
  return { x, y, width, height };
}

function resolvePairSlots(gridPairSlots) {
  const pair = [];
  if (Array.isArray(gridPairSlots)) {
    for (const id of gridPairSlots) {
      if (ACCOUNT_IDS.includes(id) && !pair.includes(id)) {
        pair.push(id);
        if (pair.length === 2) break;
      }
    }
  }
  for (const fallbackId of ACCOUNT_IDS) {
    if (pair.length === 2) break;
    if (!pair.includes(fallbackId)) {
      pair.push(fallbackId);
    }
  }
  return pair;
}

function computeViewLayout({
  viewMode,
  stageBounds,
  overlayOpen = false,
  runningSlots = [],
  gap = 8,
  gridLayout = '2x2',
  gridFocusSlot = 'main',
  gridPairSlots = ['main', 'farm-1'],
}) {
  const hiddenLayout = Object.fromEntries(
    ACCOUNT_IDS.map((id) => [id, { visible: false, bounds: null }]),
  );

  if (overlayOpen) return hiddenLayout;
  const stage = normalizeRect(stageBounds);
  if (!stage) return hiddenLayout;

  const activeSet = runningSlots instanceof Set ? runningSlots : new Set(runningSlots);

  if (ACCOUNT_IDS.includes(viewMode)) {
    if (!activeSet.has(viewMode)) return hiddenLayout;
    return {
      ...hiddenLayout,
      [viewMode]: {
        visible: true,
        bounds: stage,
      },
    };
  }

  if (viewMode === 'grid') {
    const safeGap = Math.max(0, Math.min(24, Math.round(Number(gap) || 0)));
    const result = { ...hiddenLayout };

    if (gridLayout === 'focus') {
      const focusSlot = ACCOUNT_IDS.includes(gridFocusSlot) ? gridFocusSlot : ACCOUNT_IDS[0];
      const leftWidth = Math.max(1, Math.round((stage.width - safeGap) * 0.68));
      const rightWidth = Math.max(1, stage.width - safeGap - leftWidth);
      const rightX = stage.x + leftWidth + safeGap;
      const otherSlots = ACCOUNT_IDS.filter((id) => id !== focusSlot);
      // Round the shared edges so fractional rows don't accumulate error at the bottom.
      const rowEdge = i => Math.round(Math.max(3, stage.height - safeGap * 2) * i / 3);

      const cells = {
        [focusSlot]: {
          x: stage.x,
          y: stage.y,
          width: leftWidth,
          height: stage.height,
        },
      };
      otherSlots.forEach((slotId, index) => {
        const y = stage.y + rowEdge(index) + safeGap * index;
        const height = rowEdge(index + 1) - rowEdge(index);
        cells[slotId] = {
          x: rightX,
          y,
          width: rightWidth,
          height,
        };
      });

      for (const slotId of ACCOUNT_IDS) {
        if (activeSet.has(slotId)) {
          result[slotId] = {
            visible: true,
            bounds: cells[slotId],
          };
        }
      }
      return result;
    }

    if (gridLayout === '1x2') {
      const pair = resolvePairSlots(gridPairSlots);
      const col1 = Math.max(1, Math.floor((stage.width - safeGap) / 2));
      const col2 = Math.max(1, stage.width - safeGap - col1);
      const pairBounds = [
        { x: stage.x, y: stage.y, width: col1, height: stage.height },
        { x: stage.x + col1 + safeGap, y: stage.y, width: col2, height: stage.height },
      ];
      pair.forEach((slotId, index) => {
        if (activeSet.has(slotId)) {
          result[slotId] = {
            visible: true,
            bounds: pairBounds[index],
          };
        }
      });
      return result;
    }

    const col1 = Math.max(1, Math.floor((stage.width - safeGap) / 2));
    const col2 = Math.max(1, stage.width - safeGap - col1);
    const row1 = Math.max(1, Math.floor((stage.height - safeGap) / 2));
    const row2 = Math.max(1, stage.height - safeGap - row1);

    const quadrants = {
      main: { x: stage.x, y: stage.y, width: col1, height: row1 },
      'farm-1': { x: stage.x + col1 + safeGap, y: stage.y, width: col2, height: row1 },
      'farm-2': { x: stage.x, y: stage.y + row1 + safeGap, width: col1, height: row2 },
      'farm-3': { x: stage.x + col1 + safeGap, y: stage.y + row1 + safeGap, width: col2, height: row2 },
    };

    for (const slotId of ACCOUNT_IDS) {
      if (activeSet.has(slotId)) {
        result[slotId] = {
          visible: true,
          bounds: quadrants[slotId],
        };
      }
    }
    return result;
  }

  return hiddenLayout;
}

module.exports = {
  normalizeRect,
  computeViewLayout,
};
