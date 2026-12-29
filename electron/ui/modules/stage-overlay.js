(() => {
  'use strict';

  const DEFAULT_CAPTURE_TIMEOUT_MS = 150;

  let state = {
    canvas: null,
    client: null,
    stageEl: null,
    isStageActive: null,
    timeoutMs: DEFAULT_CAPTURE_TIMEOUT_MS,
    token: 0,
    visible: false,
  };

  function resolveStageActive() {
    if (typeof state.isStageActive === 'function') {
      return Boolean(state.isStageActive());
    }
    if (state.stageEl) {
      return !state.stageEl.hidden;
    }
    if (typeof document !== 'undefined' && document.documentElement?.classList) {
      return document.documentElement.classList.contains('stage-active');
    }
    return false;
  }

  function positionCanvasRect(canvas, stageEl) {
    if (!canvas?.style) return;
    const rect = typeof stageEl?.getBoundingClientRect === 'function'
      ? stageEl.getBoundingClientRect()
      : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      syncBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    } else {
      canvas.style.left = '0px';
      canvas.style.top = '0px';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
    }
  }

  function syncBounds({ x, y, width, height }) {
    const canvas = state.canvas;
    if (!state.visible || !canvas?.style) return;
    canvas.style.left = `${Math.round(x)}px`;
    canvas.style.top = `${Math.round(y)}px`;
    canvas.style.width = `${Math.round(width)}px`;
    canvas.style.height = `${Math.round(height)}px`;
  }

  function clearCanvasMemory(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
    if (canvas.style) {
      canvas.style.left = '';
      canvas.style.top = '';
      canvas.style.width = '';
      canvas.style.height = '';
    }
    canvas.classList?.remove('visible', 'has-frame', 'fallback');
  }

  async function captureWithTimeout(captureFn, timeoutMs) {
    let timerId = null;
    try {
      const timeoutPromise = new Promise((resolve) => {
        timerId = setTimeout(() => resolve(null), timeoutMs);
      });
      return await Promise.race([
        Promise.resolve().then(() => captureFn()),
        timeoutPromise,
      ]);
    } catch {
      return null;
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    }
  }

  function toClampedPixels(buffer) {
    if (typeof Uint8ClampedArray === 'undefined') return buffer;
    if (buffer instanceof Uint8ClampedArray) return buffer;
    if (ArrayBuffer.isView(buffer)) {
      return new Uint8ClampedArray(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    return new Uint8ClampedArray(buffer);
  }

  async function show() {
    const canvas = state.canvas;
    if (!canvas) return { drawn: false, fallback: false };

    // During a dialog handoff the native panes are already detached.
    if (state.visible && canvas.classList?.contains?.('has-frame') && resolveStageActive()) {
      return { drawn: true, fallback: false };
    }

    const callToken = ++state.token;
    state.visible = true;

    const stageActive = resolveStageActive();
    const canCapture = stageActive && typeof state.client?.captureStageFrame === 'function';
    const frame = canCapture
      ? await captureWithTimeout(state.client.captureStageFrame, state.timeoutMs)
      : null;

    if (callToken !== state.token || !state.visible || state.canvas !== canvas) {
      if (!state.visible || state.canvas !== canvas) {
        clearCanvasMemory(canvas);
      }
      return { drawn: false, fallback: false, cancelled: true };
    }

    const canDrawBitmap =
      typeof createImageBitmap === 'function' &&
      typeof ImageData === 'function' &&
      frame &&
      Array.isArray(frame.slots) &&
      frame.slots.length > 0;

    if (canDrawBitmap) {
      const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
      if (ctx) {
        const targetWidth = Number(frame.width) || Number(state.stageEl?.clientWidth) || Number(canvas.clientWidth) || 1;
        const targetHeight = Number(frame.height) || Number(state.stageEl?.clientHeight) || Number(canvas.clientHeight) || 1;
        canvas.width = Math.max(1, Math.round(targetWidth));
        canvas.height = Math.max(1, Math.round(targetHeight));

        let drewAny = false;
        for (const slot of frame.slots) {
          if (!slot || !slot.buffer || !(slot.bitmapWidth > 0) || !(slot.bitmapHeight > 0)) {
            continue;
          }
          let bmp = null;
          try {
            const pixels = toClampedPixels(slot.buffer);
            const imageData = new ImageData(pixels, slot.bitmapWidth, slot.bitmapHeight);
            if (slot.bitmapWidth === slot.width && slot.bitmapHeight === slot.height) {
              ctx.putImageData(imageData, slot.x, slot.y);
              drewAny = true;
              continue;
            }
            bmp = await createImageBitmap(imageData);
            if (callToken !== state.token || !state.visible || state.canvas !== canvas) {
              if (!state.visible || state.canvas !== canvas) {
                clearCanvasMemory(canvas);
              }
              return { drawn: false, fallback: false, cancelled: true };
            }
            ctx.drawImage(bmp, slot.x, slot.y, slot.width, slot.height);
            drewAny = true;
          } catch {
            // Skip invalid slot bitmap and continue or fall back cleanly
          } finally {
            bmp?.close?.();
          }
        }

        if (drewAny) {
          positionCanvasRect(canvas, state.stageEl);
          canvas.classList?.remove('fallback');
          canvas.classList?.add('has-frame', 'visible');
          return { drawn: true, fallback: false };
        }
      }
    }

    // Fallback: dark CSS backdrop only, 0px backing store allocated
    canvas.width = 0;
    canvas.height = 0;
    positionCanvasRect(canvas, state.stageEl);
    canvas.classList?.remove('has-frame');
    canvas.classList?.add('fallback', 'visible');
    return { drawn: false, fallback: true };
  }

  function hide() {
    state.token += 1;
    state.visible = false;
    clearCanvasMemory(state.canvas);
  }

  function destroy() {
    hide();
    state = {
      canvas: null,
      client: null,
      stageEl: null,
      isStageActive: null,
      timeoutMs: DEFAULT_CAPTURE_TIMEOUT_MS,
      token: state.token + 1,
      visible: false,
    };
  }

  function init(options = {}) {
    destroy();
    state = {
      canvas: options.canvas || null,
      client: options.client || null,
      stageEl: options.stageEl || null,
      isStageActive: typeof options.isStageActive === 'function' ? options.isStageActive : null,
      timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_CAPTURE_TIMEOUT_MS,
      token: state.token + 1,
      visible: false,
    };
    return {
      show,
      hide,
      syncBounds,
      destroy,
    };
  }

  const rootNs = typeof window !== 'undefined' ? window : globalThis;
  rootNs.FieldStation = rootNs.FieldStation || {};
  rootNs.FieldStation.stageOverlay = {
    DEFAULT_CAPTURE_TIMEOUT_MS,
    init,
    show,
    hide,
    destroy,
  };
})();
