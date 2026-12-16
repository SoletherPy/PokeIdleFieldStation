'use strict';

// Scripts injected (in an isolated world) into the Twitch / Kick channel pages watched by the
// stream farm. They only read the page and report where the buttons a viewer would press are
// (start watching, mature-content gate, cookie banner, Twitch bonus chest, channel points
// rewards). The farm then presses them with real input events, exactly like a viewer.
// They never read cookies, tokens or storage.
//
// Each function is serialized with Function.prototype.toString(), so it must be
// self-contained (no closures over this module).

/* eslint-disable no-undef */
function streamPageProbe(options) {
  const platform = options.platform;
  const result = {
    href: location.href,
    title: document.title,
    video: null,
    loggedIn: null,
    liveSignal: null,
    offlineSignal: false,
    balance: null,
    balanceText: null,
    clicks: [],
  };
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const textOf = (el) => clean(el && el.textContent);
  const labelOf = (el) => clean(el && (el.getAttribute('aria-label') || el.getAttribute('title')));
  const isShown = (el) => Boolean(el && el.getClientRects().length > 0);
  const pointOf = (el, reason) => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), reason };
  };
  const addClick = (el, reason) => {
    if (!isShown(el) || result.clicks.some((click) => click.reason === reason)) return;
    const point = pointOf(el, reason);
    if (point) result.clicks.push(point);
  };
  const parseBalance = (raw) => {
    if (raw == null) return null;
    const value = clean(raw).toLowerCase();
    const match = /(-?\d{1,3}(?:[.,'\u00a0\u202f ]\d{3})+|-?\d+(?:[.,]\d+)?)\s*(mill\.?|mil|mi|mln|k|m|b)?(?![a-z])/i.exec(value);
    if (!match) return null;
    let digits = match[1].replace(/[\u00a0\u202f' ]/g, '').replace(/[.,]$/, '');
    const suffix = (match[2] || '').replace(/\.$/, '');
    const multiplier = suffix === 'k' || suffix === 'mil'
      ? 1000
      : (suffix === 'm' || suffix === 'mi' || suffix === 'mln' || suffix === 'mill')
        ? 1000000
        : suffix === 'b' ? 1000000000 : 1;
    const last = Math.max(digits.lastIndexOf('.'), digits.lastIndexOf(','));
    if (last !== -1) {
      const decimals = digits.length - last - 1;
      const separatorCount = (digits.match(/[.,]/g) || []).length;
      const decimal = multiplier > 1
        ? decimals > 0 && (separatorCount === 1 ? decimals <= 3 : decimals <= 2)
        : (decimals > 0 && decimals !== 3) || (separatorCount === 1 && decimals !== 3);
      digits = decimal
        ? `${digits.slice(0, last).replace(/[.,]/g, '')}.${digits.slice(last + 1)}`
        : digits.replace(/[.,]/g, '');
    }
    const number = Number(digits);
    return Number.isFinite(number) ? Math.round(number * multiplier) : null;
  };

  const existingStyle = document.getElementById('field-station-stream-farm-style');
  if (options.hideChat) {
    if (!existingStyle) {
      const style = document.createElement('style');
      style.id = 'field-station-stream-farm-style';
      // Chat messages are the busiest part of a channel page; skipping layout and paint on them
      // saves CPU/RAM while keeping the channel points controls (in the chat footer) usable.
      style.textContent = platform === 'twitch'
        ? '.chat-scrollable-area__message-container{content-visibility:hidden!important;contain:strict!important;visibility:hidden!important}.chat-line__message,[data-a-target="chat-line-message"]{display:none!important}'
        : '#chatroom-messages,[data-testid="chat-messages"]{content-visibility:hidden!important;contain:strict!important;visibility:hidden!important}';
      (document.head || document.documentElement).appendChild(style);
    }
  } else if (existingStyle) {
    existingStyle.remove();
  }

  const video = Array.from(document.querySelectorAll('video')).sort((left, right) => right.readyState - left.readyState)[0] || null;
  if (video) {
    result.video = {
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      paused: video.paused,
      ended: video.ended,
      currentTime: Number(video.currentTime) || 0,
      readyState: video.readyState,
    };
    if (options.autoplay && video.paused && !video.ended && video.readyState >= 2) {
      const playing = video.play();
      if (playing && typeof playing.catch === 'function') playing.catch(() => {});
    }
  }

  // Mature-content gates and cookie banners block the player until a viewer answers them.
  const gatePattern = /^(start watching|i am 18\+|i'm 18\+|tenho 18\+?|sou maior de 18|soy mayor de 18|tengo 18\+?|comenzar a ver|empezar a ver|começar a assistir|continue watching|continuar assistindo|seguir viendo)$/i;
  const consentPattern = /^(reject all|reject|rejeitar tudo|recusar tudo|rechazar todo|rechazar)$/i;
  for (const selector of [
    '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
    '[data-a-target="player-overlay-mature-accept"]',
  ]) {
    const button = document.querySelector(selector);
    if (button) addClick(button, 'gate');
  }
  for (const button of document.querySelectorAll('button')) {
    const text = textOf(button);
    if (gatePattern.test(text)) addClick(button, 'gate');
    else if (consentPattern.test(text)) addClick(button, 'consent');
  }

  if (platform === 'twitch') {
    // Logged-out visitors also get a user menu, so the Log In button decides first.
    if (document.querySelector('[data-a-target="login-button"], [data-a-target="signup-button"]')) result.loggedIn = false;
    else if (document.querySelector('[data-a-target="user-menu-toggle"]')) result.loggedIn = true;
    result.liveSignal = Boolean(document.querySelector(
      '[data-a-target="animated-channel-viewers-count"], .live-indicator-container, [data-a-target="player-state-live"], .tw-channel-status-text-indicator',
    ));
    result.offlineSignal = Boolean(document.querySelector(
      '[data-a-target="player-overlay-offline"], .channel-status-info--offline, [data-test-selector="offline-content"]',
    ));
    const summary = document.querySelector('[data-test-selector="community-points-summary"], .community-points-summary');
    if (summary) {
      const balanceEl = summary.querySelector('[data-test-selector="balance-string"]');
      result.balanceText = textOf(balanceEl || summary);
      result.balance = parseBalance(result.balanceText);
      const chestIcon = summary.querySelector('.claimable-bonus__icon');
      const chest = (chestIcon && chestIcon.closest('button'))
        || Array.from(summary.querySelectorAll('button')).find((button) => (
          !(balanceEl && button.contains(balanceEl)) &&
          /claim|bonus|b[oô]nus|resgatar|reclamar|recoger|cobrar/i.test(labelOf(button))
        ));
      if (chest) addClick(chest, 'chest');
    }
  } else {
    const authPattern = /^(log in|login|sign up|entrar|cadastre-se|criar conta|iniciar sesi[oó]n|registrarse|reg[ií]strate)$/i;
    const navScope = document.querySelector('header, nav, [data-testid*="navbar" i]') || document;
    const authButtons = Array.from(navScope.querySelectorAll('button, a, [href*="/login"], [data-testid*="login" i]')).filter((el) => (
      isShown(el) && (authPattern.test(textOf(el)) || /login/i.test(el.getAttribute('data-testid') || ''))
    ));
    if (authButtons.length) result.loggedIn = false;
    else if (document.querySelector('[data-testid="user-menu"], [data-testid="navbar-user-menu"], #chat-input, [data-testid="chat-input"], div[contenteditable="true"]')) {
      result.loggedIn = true;
    }
    const leafText = (pattern) => Array.from(document.querySelectorAll('span, div, button, p')).some((el) => (
      el.childElementCount === 0 && isShown(el) && pattern.test(textOf(el))
    ));
    result.liveSignal = leafText(/^(live|ao vivo|en vivo|en directo)$/i);
    result.offlineSignal = leafText(/^(offline|is offline|est[aá] offline|desconectado)$/i);
    const pointsPattern = /channel points|pontos do canal|puntos del canal|\bpoints\b|\bpontos\b|\bpuntos\b/i;
    const candidates = Array.from(document.querySelectorAll(
      '[data-testid*="point" i], [data-testid*="reward" i], button[aria-label], button[title]',
    )).filter((el) => isShown(el) && (pointsPattern.test(labelOf(el)) || /point|reward/i.test(el.getAttribute('data-testid') || '')));
    for (const candidate of candidates) {
      const value = parseBalance(textOf(candidate)) ?? parseBalance(labelOf(candidate));
      if (value != null) {
        result.balance = value;
        result.balanceText = textOf(candidate) || labelOf(candidate);
        break;
      }
    }
  }
  return result;
}

/**
 * Finds the next control of a channel points redemption and reports where to press it.
 * mode: 'opener' (points/rewards button), 'reward' (the PokeIdle reward), 'confirm'
 * (the Redeem button of the selected reward) or 'result' (error text after redeeming).
 */
function streamPageLocate(options) {
  const platform = options.platform;
  const mode = options.mode;
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const textOf = (el) => clean(el && el.textContent);
  const labelOf = (el) => clean(el && (el.getAttribute('aria-label') || el.getAttribute('title')));
  const isShown = (el) => Boolean(el && el.getClientRects().length > 0);
  const pointOf = (el) => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  };
  const parseNumber = (raw) => {
    if (raw == null) return null;
    const value = clean(raw).toLowerCase();
    const match = /(-?\d{1,3}(?:[.,'\u00a0\u202f ]\d{3})+|-?\d+(?:[.,]\d+)?)\s*(mill\.?|mil|mi|mln|k|m|b)?(?![a-z])/i.exec(value);
    if (!match) return null;
    let digits = match[1].replace(/[\u00a0\u202f' ]/g, '').replace(/[.,]$/, '');
    const suffix = (match[2] || '').replace(/\.$/, '');
    const multiplier = suffix === 'k' || suffix === 'mil'
      ? 1000
      : (suffix === 'm' || suffix === 'mi' || suffix === 'mln' || suffix === 'mill')
        ? 1000000
        : suffix === 'b' ? 1000000000 : 1;
    const last = Math.max(digits.lastIndexOf('.'), digits.lastIndexOf(','));
    if (last !== -1) {
      const decimals = digits.length - last - 1;
      const separatorCount = (digits.match(/[.,]/g) || []).length;
      const decimal = multiplier > 1
        ? decimals > 0 && (separatorCount === 1 ? decimals <= 3 : decimals <= 2)
        : (decimals > 0 && decimals !== 3) || (separatorCount === 1 && decimals !== 3);
      digits = decimal
        ? `${digits.slice(0, last).replace(/[.,]/g, '')}.${digits.slice(last + 1)}`
        : digits.replace(/[.,]/g, '');
    }
    const number = Number(digits);
    return Number.isFinite(number) ? Math.round(number * multiplier) : null;
  };
  const twitchPanel = () => document.querySelector(
    '.reward-center__content, [data-test-selector="reward-center-content"], #channel-points-reward-center-body, .reward-center-body, [aria-labelledby="channel-points-reward-center-header"]',
  );
  const dialogs = () => Array.from(document.querySelectorAll('[role="dialog"], [data-radix-popper-content-wrapper]')).filter(isShown);
  const panel = () => (platform === 'twitch' ? (twitchPanel() || dialogs()[0]) : dialogs()[0]) || null;
  const redeemPattern = /^(redeem|resgatar|canjear|einl[oö]sen|[eé]changer|riscatta|confirm|confirmar)\b/i;

  if (mode === 'opener') {
    let opener = null;
    if (platform === 'twitch') {
      const summary = document.querySelector('[data-test-selector="community-points-summary"], .community-points-summary');
      const balanceEl = summary && summary.querySelector('[data-test-selector="balance-string"]');
      opener = summary && ((balanceEl && balanceEl.closest('button')) || summary.querySelector('button'));
    } else {
      const openerPattern = /channel (points|rewards)|recompensas do canal|pontos do canal|puntos del canal|recompensas del canal|^rewards$|^recompensas$/i;
      opener = Array.from(document.querySelectorAll('button')).find((button) => (
        isShown(button) && (
          openerPattern.test(labelOf(button)) ||
          openerPattern.test(textOf(button)) ||
          /point|reward/i.test(button.getAttribute('data-testid') || '')
        )
      ));
    }
    if (!opener) return { found: false, detail: 'points-button-missing', panelOpen: Boolean(panel()) };
    const point = pointOf(opener);
    return point ? { found: true, point, panelOpen: Boolean(panel()) } : { found: false, detail: 'points-button-hidden' };
  }

  const root = panel();
  if (mode === 'result') {
    const scope = root || document;
    const alertEls = Array.from(scope.querySelectorAll('[role="alert"], [data-test-selector*="error" i]'))
      .concat(root ? Array.from(root.querySelectorAll('.tw-callout-message')) : []);
    const errorText = alertEls
      .filter(isShown)
      .map(textOf)
      .find(Boolean) || null;
    return { found: true, panelOpen: Boolean(root), errorText: errorText ? errorText.slice(0, 160) : null };
  }
  if (!root) return { found: false, detail: 'rewards-panel-missing' };

  if (mode === 'reward') {
    const keyword = new RegExp(options.keyword, 'i');
    const bonusKeywords = {
      xp: /\b(xp|exp|experi[eê]ncia|experiencia|experience)\b/i,
      captura: /captur|catch/i,
      shiny: /shiny|brilhante|variocolor|varicolor/i,
    };
    const otherKeywords = Object.entries(bonusKeywords)
      .filter(([type]) => type !== options.type)
      .map(([, pattern]) => pattern);
    const numPattern = /-?\d{1,3}(?:[.,'\u00a0\u202f ]\d{3})+|-?\d+(?:[.,]\d+)?/g;
    const entries = Array.from(root.querySelectorAll('button, [role="button"]'))
      .filter(isShown)
      .map((el) => {
        const container = el.closest('[class*="reward-list-item" i], [data-test-selector*="reward" i], li') || el;
        const costNode = el.querySelector('[class*="cost" i], [data-test-selector*="cost" i], [data-a-target*="cost" i]')
          || container.querySelector('[class*="cost" i], [data-test-selector*="cost" i], [data-a-target*="cost" i]');
        const title = clean([labelOf(el), textOf(el), container !== el ? textOf(container) : ''].filter(Boolean).join(' '));
        const costFromNode = costNode ? parseNumber(textOf(costNode)) : null;
        const numbers = ((textOf(el) || title).match(numPattern) || []).map(parseNumber).filter((n) => n != null && n > 0);
        let cost = costFromNode;
        if (cost == null) {
          cost = numbers.includes(options.cost) ? options.cost : (numbers.length ? numbers[0] : null);
        }
        return { el, text: title, cost };
      })
      .filter((entry) => entry.cost != null && entry.text.replace(/[\d.,\s]/g, '').length > 1);
    const items = entries.slice(0, 30).map((entry) => ({ title: entry.text.slice(0, 80), cost: entry.cost }));
    const sameCost = entries.filter((entry) => entry.cost === options.cost);
    const byKeyword = sameCost.filter((entry) => keyword.test(entry.text));
    let target = byKeyword.find((entry) => /poke\s*idle/i.test(entry.text)) || byKeyword[0] || null;
    if (!target) {
      const neutral = sameCost.filter((entry) => !otherKeywords.some((pattern) => pattern.test(entry.text)));
      if (neutral.length === 1) target = neutral[0];
    }
    if (!target) return { found: false, items, detail: sameCost.length ? 'reward-ambiguous' : (items.length ? 'reward-not-found' : 'rewards-loading') };
    const point = pointOf(target.el);
    return point ? { found: true, point, items, title: target.text.slice(0, 80) } : { found: false, items, detail: 'reward-hidden' };
  }

  if (mode === 'confirm') {
    const buttons = Array.from(root.querySelectorAll('button')).filter(isShown);
    const confirm = buttons.find((button) => button.matches('[data-test-selector="RequiredPoints"], [data-test-selector*="redeem" i]'))
      || buttons.find((button) => redeemPattern.test(textOf(button)) || redeemPattern.test(labelOf(button)));
    if (!confirm) return { found: false, detail: 'redeem-button-missing' };
    if (confirm.disabled || confirm.getAttribute('aria-disabled') === 'true') return { found: false, detail: 'redeem-disabled' };
    const point = pointOf(confirm);
    return point ? { found: true, point } : { found: false, detail: 'redeem-button-hidden' };
  }
  return { found: false, detail: 'unknown-mode' };
}
/* eslint-enable no-undef */

function buildScript(fn, options) {
  return `(${fn.toString()})(${JSON.stringify(options)})`;
}

function buildProbeScript(options) {
  return buildScript(streamPageProbe, options);
}

function buildLocateScript(options) {
  return buildScript(streamPageLocate, options);
}

module.exports = {
  streamPageProbe,
  streamPageLocate,
  buildProbeScript,
  buildLocateScript,
};
