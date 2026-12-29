(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.FieldStation = root.FieldStation || {};

  const SHORTCUT_DEFINITIONS = Object.freeze([
    { id: 'open-palette', combo: 'Mod+K' },
    { id: 'view-dashboard', combo: 'Mod+0' },
    { id: 'view-slot-1', combo: 'Mod+1' },
    { id: 'view-slot-2', combo: 'Mod+2' },
    { id: 'view-slot-3', combo: 'Mod+3' },
    { id: 'view-slot-4', combo: 'Mod+4' },
    { id: 'view-grid', combo: 'Mod+G' },
    { id: 'view-automation', combo: 'Mod+Shift+A' },
    { id: 'view-streams', combo: 'Mod+Shift+S' },
    { id: 'view-settings', combo: 'Mod+,' },
    { id: 'toggle-scout', combo: 'Mod+B' },
    { id: 'toggle-mute', combo: 'Mod+M' },
    { id: 'reload-slot', combo: 'Mod+R' },
    { id: 'hibernate-farms', combo: 'Mod+Shift+H' },
    { id: 'close-modal', combo: 'Escape' },
  ]);

  const ALLOWED_IN_EDITABLE = new Set(['close-modal', 'open-palette']);

  function parseCombo(combo) {
    const parts = String(combo || '').split('+').map((p) => p.trim()).filter(Boolean);
    const parsed = { mod: false, shift: false, alt: false, key: '' };
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (lower === 'mod') parsed.mod = true;
      else if (lower === 'shift') parsed.shift = true;
      else if (lower === 'alt' || lower === 'option') parsed.alt = true;
      else parsed.key = lower === 'escape' ? 'Escape' : (part.length === 1 ? part.toLowerCase() : part);
    }
    return parsed;
  }

  const PARSED_DEFINITIONS = SHORTCUT_DEFINITIONS.map((def) => ({
    ...def,
    parsed: parseCombo(def.combo),
  }));

  function fallbackFormatCombo(combo, platform = 'win32') {
    const formatter = root.FieldStation?.format?.formatShortcut;
    if (typeof formatter === 'function') return formatter(combo, platform);
    const isMac = platform === 'darwin';
    const parts = String(combo || '').split('+').map((p) => p.trim()).filter(Boolean);
    const mapped = parts.map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'mod') return isMac ? '⌘' : 'Ctrl';
      if (lower === 'shift') return isMac ? '⇧' : 'Shift';
      if (lower === 'alt' || lower === 'option') return isMac ? '⌥' : 'Alt';
      if (lower === 'escape' || lower === 'esc') return 'Esc';
      return part.length === 1 && /[a-z]/i.test(part) ? part.toUpperCase() : part;
    });
    return isMac ? mapped.join('') : mapped.join('+');
  }

  function isEditableTarget(target) {
    if (!target) return false;
    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    if (typeof target.closest === 'function' && target.closest('[contenteditable="true"]')) {
      return true;
    }
    return false;
  }

  function keyMatches(event, expectedKey) {
    const evKey = typeof event.key === 'string' ? event.key : '';
    const evCode = typeof event.code === 'string' ? event.code : '';
    if (expectedKey === 'Escape') {
      return evKey === 'Escape' || evCode === 'Escape';
    }
    if (expectedKey === ',') {
      return evKey === ',' || evCode === 'Comma';
    }
    if (/^[0-9]$/.test(expectedKey)) {
      return evKey === expectedKey || evCode === `Digit${expectedKey}`;
    }
    return evKey.toLowerCase() === expectedKey || evCode === `Key${expectedKey.toUpperCase()}`;
  }

  function matchShortcutEvent(event, platform = 'win32') {
    if (!event || event.repeat || event.isComposing) return null;
    const isMac = platform === 'darwin';
    const ctrl = Boolean(event.ctrlKey || event.control);
    const meta = Boolean(event.metaKey || event.meta);
    const shift = Boolean(event.shiftKey || event.shift);
    const alt = Boolean(event.altKey || event.alt);

    for (const def of PARSED_DEFINITIONS) {
      const p = def.parsed;
      if (p.key === 'Escape') {
        if (!ctrl && !meta && !shift && !alt && keyMatches(event, 'Escape')) {
          return def;
        }
        continue;
      }
      if (p.mod) {
        const modOk = isMac ? (meta && !ctrl) : (ctrl && !meta);
        if (!modOk) continue;
      } else if (ctrl || meta) {
        continue;
      }
      if (alt !== p.alt) continue;
      if (shift !== p.shift) continue;
      if (keyMatches(event, p.key)) return def;
    }
    return null;
  }

  function init(options = {}) {
    const doc = options.document !== undefined
      ? options.document
      : (typeof document !== 'undefined' ? document : null);
    const win = options.window !== undefined
      ? options.window
      : (typeof window !== 'undefined' ? window : null);
    const client = options.client || null;
    const onCommand = typeof options.onCommand === 'function' ? options.onCommand : () => {};
    const getPlatform = typeof options.getPlatform === 'function'
      ? options.getPlatform
      : () => (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || '') ? 'darwin' : 'win32');

    const handledEvents = typeof WeakSet === 'function' ? new WeakSet() : null;
    let lastHandledEvent = null;

    const handleKeydown = (event) => {
      if (!event) return;
      if (handledEvents) {
        if (handledEvents.has(event)) return;
        handledEvents.add(event);
      } else if (lastHandledEvent === event) {
        return;
      } else {
        lastHandledEvent = event;
      }

      const platform = getPlatform() || 'win32';
      const matched = matchShortcutEvent(event, platform);
      if (!matched) return;

      if (isEditableTarget(event.target) && !ALLOWED_IN_EDITABLE.has(matched.id)) {
        return;
      }

      if (typeof event.preventDefault === 'function') event.preventDefault();
      onCommand(matched.id, {
        source: 'keyboard',
        combo: matched.combo,
        event,
      });
    };

    const targets = [];
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', handleKeydown);
      targets.push(win);
    }
    if (doc && doc !== win && typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', handleKeydown);
      targets.push(doc);
    }

    let offClientShortcut = null;
    if (client && typeof client.onShortcut === 'function') {
      offClientShortcut = client.onShortcut((payload) => {
        if (!payload) return;
        let commandId = null;
        let meta = { source: 'client', payload };
        if (typeof payload === 'string') {
          commandId = payload;
        } else if (typeof payload === 'object') {
          const directId = payload.id || payload.command;
          if (typeof directId === 'string' && directId) {
            commandId = directId;
          } else {
            const matched = matchShortcutEvent(payload, getPlatform() || 'win32');
            if (matched) {
              commandId = matched.id;
              meta = { source: 'client', combo: matched.combo, payload };
            }
          }
        }
        if (!commandId) return;
        if (doc?.activeElement && isEditableTarget(doc.activeElement) && !ALLOWED_IN_EDITABLE.has(commandId)) {
          return;
        }
        onCommand(commandId, meta);
      });
    }

    function getDefinitions() {
      const platform = getPlatform() || 'win32';
      return SHORTCUT_DEFINITIONS.map((def) => ({
        id: def.id,
        combo: def.combo,
        formatted: fallbackFormatCombo(def.combo, platform),
      }));
    }

    function formatCombo(combo) {
      return fallbackFormatCombo(combo, getPlatform() || 'win32');
    }

    function destroy() {
      for (const target of targets) {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener('keydown', handleKeydown);
        }
      }
      targets.length = 0;
      if (typeof offClientShortcut === 'function') {
        offClientShortcut();
        offClientShortcut = null;
      }
    }

    return {
      getDefinitions,
      formatCombo,
      destroy,
    };
  }

  const api = {
    SHORTCUT_DEFINITIONS,
    matchShortcutEvent,
    init,
  };

  root.FieldStation.shortcuts = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
