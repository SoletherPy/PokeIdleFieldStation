(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.FieldStation = root.FieldStation || {};

  let defaultLocale = 'en';
  const numberFormatCache = new Map();

  function resolveLocale(locale) {
    return typeof locale === 'string' && locale ? locale : defaultLocale;
  }

  function setLocale(locale) {
    if (typeof locale === 'string' && locale) {
      defaultLocale = locale;
    }
    return defaultLocale;
  }

  function getLocale() {
    return defaultLocale;
  }

  function getNumberFormat(key, options, locale) {
    const loc = resolveLocale(locale);
    const cacheKey = `${loc}|${key}`;
    let formatter = numberFormatCache.get(cacheKey);
    if (!formatter) {
      formatter = new Intl.NumberFormat(loc, options);
      numberFormatCache.set(cacheKey, formatter);
    }
    return formatter;
  }

  function formatInt(value, locale) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    return getNumberFormat('int', undefined, locale).format(Math.round(n));
  }

  function formatCompact(value, locale) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    if (Math.abs(n) >= 10000) {
      return getNumberFormat('compact1', {
        notation: 'compact',
        maximumFractionDigits: 1,
      }, locale).format(n);
    }
    return formatInt(n, locale);
  }

  function formatSmallNumber(value, locale) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    return getNumberFormat('sig2', {
      maximumSignificantDigits: 2,
    }, locale).format(n);
  }

  function formatSmallPct(prob, locale) {
    const n = Number(prob);
    if (!Number.isFinite(n)) return '0%';
    return `${getNumberFormat('sig3', { maximumSignificantDigits: 3 }, locale).format(n * 100)}%`;
  }

  function formatSignedPct(ratio, locale) {
    const n = Number(ratio);
    if (!Number.isFinite(n)) return '0%';
    const sign = n >= 0 ? '+' : '−';
    const abs = getNumberFormat('fixed1', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }, locale).format(Math.abs(n * 100));
    return `${sign}${abs}%`;
  }

  function applyMsg(translate, key, fallback, vars = {}) {
    if (typeof translate === 'function') {
      return translate(key, vars);
    }
    return String(fallback).replace(/\{(\w+)\}/g, (_, token) => (
      vars[token] !== undefined && vars[token] !== null ? String(vars[token]) : `{${token}}`
    ));
  }

  function formatTtk(seconds, translate, locale) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < 1) {
      return applyMsg(translate, 'time.underOneSecond', '<1 s');
    }
    if (s < 60) {
      return applyMsg(translate, 'time.seconds', '{value} s', {
        value: getNumberFormat('fixed1', {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }, locale).format(s),
      });
    }
    return applyMsg(translate, 'time.minutesSeconds', '{minutes}m {seconds}s', {
      minutes: formatInt(Math.floor(s / 60), locale),
      seconds: formatInt(Math.round(s % 60), locale),
    });
  }

  function formatElapsed(ms, locale) {
    const totalMinutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours
      ? `${formatInt(hours, locale)}h ${formatInt(minutes, locale)}m`
      : `${formatInt(minutes, locale)}m`;
  }

  function formatRate(value, decimals = 0, locale) {
    if (value == null) return '—';
    const rate = Number(value);
    if (!Number.isFinite(rate)) return '—';
    const compact = Math.abs(rate) >= 10_000;
    const display = getNumberFormat(`rate|${compact}|${decimals}`, {
      notation: compact ? 'compact' : 'standard',
      minimumFractionDigits: decimals,
      maximumFractionDigits: compact ? Math.max(1, decimals) : decimals,
    }, locale).format(rate);
    return `${display}/h`;
  }

  function formatLevelEta(xp, xpToNextLevel, xpPerHour, nextLevel, translate, locale) {
    if (xp == null || xpToNextLevel == null) {
      return applyMsg(translate, 'dashboard.etaUnavailable', 'Level ETA unavailable');
    }
    const remaining = Number(xpToNextLevel) - Number(xp);
    const rate = Number(xpPerHour);
    if (!Number.isFinite(remaining) || !Number.isFinite(rate) || rate <= 0) {
      return applyMsg(translate, 'dashboard.etaUnavailable', 'Level ETA unavailable');
    }
    const hours = remaining / rate;
    if (hours < 1) {
      return applyMsg(translate, 'dashboard.etaMinutes', 'Next level in ~{minutes}m', {
        minutes: formatInt(Math.max(1, Math.ceil(hours * 60)), locale),
      });
    }
    if (hours < 100) {
      return applyMsg(translate, 'dashboard.etaHours', 'Lv {level} in ~{hours}h', {
        hours: formatInt(Math.ceil(hours), locale),
        level: formatInt(nextLevel, locale),
      });
    }
    return applyMsg(translate, 'dashboard.etaDays', 'Lv {level} in ~{days}d', {
      days: formatInt(Math.ceil(hours / 24), locale),
      level: formatInt(nextLevel, locale),
    });
  }

  function formatEtaFromPerHour(perHour, translate, locale) {
    const rate = Number(perHour);
    if (!(rate > 0)) return '—';
    const hours = 1 / rate;
    if (hours < 1) {
      return applyMsg(translate, 'time.minutesShort', '{value} min', {
        value: formatInt(Math.max(1, hours * 60), locale),
      });
    }
    if (hours < 100) {
      return applyMsg(translate, 'time.hoursShort', '{value} h', {
        value: formatInt(hours, locale),
      });
    }
    return applyMsg(translate, 'time.daysShort', '{value} d', {
      value: formatInt(hours / 24, locale),
    });
  }

  function formatBytes(bytes, locale) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return `0 B`;
    if (n < 1024) return `${formatInt(n, locale)} B`;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = n;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }
    const maxDecimals = unitIndex >= 3 ? 2 : 1;
    const formatted = getNumberFormat(`bytes|${maxDecimals}`, {
      maximumFractionDigits: maxDecimals,
    }, locale).format(value);
    return `${formatted} ${units[unitIndex]}`;
  }

  function formatShortcut(combo, platform = 'win32') {
    if (!combo || typeof combo !== 'string') return '';
    const isMac = platform === 'darwin';
    const parts = combo.split('+').map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) return '';

    const mapped = parts.map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'mod') return isMac ? '⌘' : 'Ctrl';
      if (lower === 'ctrl' || lower === 'control') return isMac ? '⌃' : 'Ctrl';
      if (lower === 'shift') return isMac ? '⇧' : 'Shift';
      if (lower === 'alt' || lower === 'option') return isMac ? '⌥' : 'Alt';
      if (lower === 'escape' || lower === 'esc') return 'Esc';
      if (part.length === 1 && /[a-z]/i.test(part)) return part.toUpperCase();
      return part;
    });

    return isMac ? mapped.join('') : mapped.join('+');
  }

  const api = {
    setLocale,
    getLocale,
    getNumberFormat,
    formatInt,
    formatCompact,
    formatSmallNumber,
    formatSmallPct,
    formatSignedPct,
    formatTtk,
    formatElapsed,
    formatRate,
    formatLevelEta,
    formatEtaFromPerHour,
    formatBytes,
    formatShortcut,
  };

  root.FieldStation.format = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
