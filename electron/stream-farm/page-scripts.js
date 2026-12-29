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
    balanceStep: 1,
    balanceText: null,
    hasPointsButton: false,
    clicks: [],
    blockingPopups: [],
  };
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const textOf = (el) => clean(el && el.textContent);
  const labelOf = (el) => clean(el && (el.getAttribute('aria-label') || el.getAttribute('title')));
  const isShown = (el) => {
    if (
      !el ||
      !el.getClientRects().length ||
      (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) ||
      (typeof el.closest === 'function' && el.closest(
        '[inert], .tw-transition[aria-hidden="true"], [role="dialog"][data-state="closed"], [data-radix-popper-content-wrapper][data-state="closed"], [data-vaul-drawer][data-state="closed"]',
      ))
    ) {
      return false;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
        return false;
      }
    }
    return true;
  };
  const isHitAt = (el, x, y) => {
    if (typeof document.elementFromPoint !== 'function') return true;
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === el || (typeof el.contains === 'function' && el.contains(hit))));
  };
  const isDisabled = (el) => Boolean(
    el && (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')),
  );
  const pointOf = (el, reason) => {
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
    }
    return reason !== undefined ? { x, y, reason } : { x, y };
  };
  const addClick = (el, reason) => {
    if (!isShown(el) || isDisabled(el) || result.clicks.some((click) => click.reason === reason)) return;
    const point = pointOf(el, reason);
    if (point && isHitAt(el, point.x, point.y)) result.clicks.push(point);
  };

  // ---- Popup / overlay detection ---------------------------------------------------
  // Classify any blocking overlay so the RedemptionBroker can decide whether to
  // auto-dismiss it or ask the user to intervene.  Never touches credentials.
  const classifyPopups = () => {
    const popups = [];
    const seenRoots = new Set();
    const acceptedRoots = [];

    const rewardsUiSelector = [
      '#rewards-panel',
      '.reward-center__content',
      '[data-test-selector="reward-center-content"]',
      '[aria-labelledby="channel-points-reward-center-header"]',
      '[data-testid="channel-points-button"]',
      '[data-test-selector="community-points-summary"]',
      '.community-points-summary',
    ].join(', ');
    const involvesRewardsUi = (el) => {
      if (!el) return false;
      if (el.id === 'rewards-panel') return true;
      if (typeof el.matches === 'function' && el.matches(rewardsUiSelector)) return true;
      if (typeof el.closest === 'function' && el.closest(rewardsUiSelector)) return true;
      if (typeof el.querySelector === 'function' && el.querySelector(rewardsUiSelector)) return true;
      return false;
    };

    const matureGateSelector = [
      '[data-a-target="mature-content-gate"]',
      '[data-a-target="player-content-gate"]',
      '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
      '[data-a-target="player-overlay-mature-accept"]',
      '[data-testid*="age-gate" i]',
    ].join(', ');
    const isMatureGate = (el) => Boolean(
      el && (
        (typeof el.matches === 'function' && el.matches(matureGateSelector)) ||
        (typeof el.closest === 'function' && el.closest(matureGateSelector)) ||
        (typeof el.querySelector === 'function' && el.querySelector(matureGateSelector))
      ),
    );

    const captchaIframeSelector = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="hcaptcha.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="arkoselabs.com"]',
      'iframe[src*="funcaptcha"]',
      'iframe[title*="hcaptcha" i]',
      'iframe[title*="recaptcha" i]',
      'iframe[title*="cloudflare" i]',
    ].join(', ');
    const authInputSelector = [
      'input[type="password"]',
      'input[type="tel"][inputmode="numeric"]',
      'input[autocomplete="one-time-code"]',
    ].join(', ');

    const isVisibleBox = (el) => {
      if (!isShown(el)) return false;
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) return false;
      }
      return true;
    };

    const addPopup = (el, type, safeToDismiss, description) => {
      if (!el || seenRoots.has(el)) return null;
      seenRoots.add(el);
      if (!isVisibleBox(el)) return null;
      // Skip anything inside or wrapping the channel-points / rewards UI.
      if (involvesRewardsUi(el)) return null;
      // Mature-content / age gates remain auto-clickable via clickGates(), never blockers.
      if (isMatureGate(el)) return null;
      // Do not classify Twitch's login modal as a dismissible consent/welcome popup.
      if (type !== 'security-challenge' && el.getAttribute?.('aria-labelledby') === 'modal-root-header') {
        return null;
      }
      // Avoid recording duplicate entries for nested containers of an already-accepted popup.
      if (acceptedRoots.some((root) => (
        root === el ||
        (typeof root.contains === 'function' && root.contains(el)) ||
        (typeof el.contains === 'function' && el.contains(root))
      ))) {
        return null;
      }

      // Security challenges are never auto-dismissed. Cookie-consent banners must stay
      // safeToDismiss=true even when GDPR text mentions "security" or "authentication".
      let effectiveType = type;
      let effectiveSafe = Boolean(safeToDismiss);
      if (effectiveType === 'security-challenge') {
        effectiveSafe = false;
      } else if (typeof el.querySelector === 'function') {
        const hasAuthInput = Boolean(el.querySelector(authInputSelector));
        const hasVisibleCaptcha = Array.from(el.querySelectorAll(captchaIframeSelector)).some(isVisibleBox);
        if (hasAuthInput || hasVisibleCaptcha) {
          effectiveType = 'security-challenge';
          effectiveSafe = false;
        }
      }

      const dismissCandidates = [];
      if (effectiveSafe && typeof el.querySelectorAll === 'function') {
        const dismissPatterns = [
          /^reject\s*all$/i, /^decline\s*all$/i, /^reject$/i, /^decline$/i,
          /^not\s*now$/i, /^maybe\s*later$/i, /^no\s*thanks$/i, /^dismiss$/i,
          /^got\s*it$/i, /^close$/i, /^skip$/i, /^continue\s*without$/i,
          /^rejeitar\s*tudo$/i, /^recusar\s*tudo$/i, /^recusar$/i,
          /^rechazar\s*todo$/i, /^rechazar$/i,
          /^rifiuta\s*tutto$/i, /^tout\s*refuser$/i, /^alle\s*ablehnen$/i,
          /^agora\s*n[aã]o$/i, /^talvez\s*depois$/i, /^ahora\s*no$/i,
          /^pas\s*maintenant$/i, /^sp[aä]ter$/i, /^non\s*ora$/i,
          /^entendi$/i, /^entendido$/i,
        ];
        for (const btn of el.querySelectorAll('button, [role="button"]')) {
          if (String(btn.tagName || '').toUpperCase() === 'A') continue;
          if (!isShown(btn) || isDisabled(btn)) continue;
          const txt = textOf(btn) || labelOf(btn);
          if (dismissPatterns.some((p) => p.test(txt))) {
            const pt = pointOf(btn);
            if (pt && isHitAt(btn, pt.x, pt.y)) dismissCandidates.push(pt);
          }
        }
      }

      const entry = {
        type: effectiveType,
        safeToDismiss: effectiveSafe,
        description: String(description || '').slice(0, 120),
        dismissCandidates,
      };
      acceptedRoots.push(el);
      popups.push(entry);
      return entry;
    };

    const scanPopupGroup = (selectors, type, safeToDismiss, getDescription) => {
      let accepted = false;
      for (const sel of selectors) {
        let matches;
        try {
          matches = document.querySelectorAll(sel);
        } catch {
          continue;
        }
        for (const el of matches) {
          const entry = addPopup(el, type, safeToDismiss, getDescription(el));
          if (entry && (!safeToDismiss || entry.dismissCandidates.length > 0)) {
            accepted = true;
          }
        }
        if (accepted) break;
      }
    };

    // 1. Cookie / privacy consent banners.
    const consentSelectors = [
      '#onetrust-pc-sdk',
      '#onetrust-banner-sdk',
      '[id*="onetrust" i]',
      '[id*="cookie-consent" i]',
      '[id*="cookie-banner" i]',
      '[id*="cookie-notice" i]',
      '[id*="privacy-consent" i]',
      '[id*="gdpr-consent" i]',
      '[id*="cmp-dialog" i]',
      '[class*="cookie-consent" i]',
      '[class*="cookie-banner" i]',
      '[class*="privacy-banner" i]',
      '[class*="consent-banner" i]',
      '[class*="onetrust" i]',
      '[data-testid*="cookie" i]',
      '[data-testid*="consent" i]',
      '[data-a-target*="consent" i]',
      '[data-a-target="consent-modal"]',
      '[data-a-target="cookie-preferences"]',
      '[role="dialog"][class*="consent" i]',
      '[class*="cookie" i][class*="banner" i]',
    ];
    scanPopupGroup(consentSelectors, 'cookie-consent', true, () => 'Cookie / privacy consent banner');

    // 2. Genuine unrecoverable security / CAPTCHA / 2FA challenges (safeToDismiss = false).
    const challengeSelectors = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="hcaptcha.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="arkoselabs.com"]',
      'iframe[src*="funcaptcha"]',
      'iframe[title*="hcaptcha" i]',
      'iframe[title*="recaptcha" i]',
      'iframe[title*="cloudflare" i]',
      '.cf-turnstile',
      '.h-captcha',
      '.g-recaptcha',
      '[id*="security-check" i]',
      '[id*="captcha" i]',
      '[id*="authy" i]',
      '[id*="2fa" i]',
      '[id*="two-factor" i]',
      '[class*="challenge-page" i]',
      '[class*="security-check" i]',
      '[class*="verify-identity" i]',
      '[class*="account-security" i]',
      '[class*="login-verification" i]',
      '[data-a-target*="security-check" i]',
    ];
    scanPopupGroup(
      challengeSelectors,
      'security-challenge',
      false,
      (el) => textOf(el).slice(0, 80) || labelOf(el).slice(0, 80) || 'Security verification challenge',
    );

    // 3. Welcome / onboarding / first-time popups.
    const welcomeSelectors = [
      '[id*="onboarding" i]',
      '[id*="first-time" i]',
      '[id*="ftue" i]',
      '[class*="welcome-modal" i]',
      '[class*="onboarding-modal" i]',
      '[class*="first-time" i]',
      '[class*="welcome" i][class*="modal" i]',
      '[data-a-target="reward-center-onboarding"]',
      '[class*="ftue" i]',
      '[data-testid*="welcome-modal" i]',
      '[data-testid*="onboarding" i]',
      '[data-testid*="daily-bonus" i]',
      '[data-testid*="daily-reward" i]',
      '[class*="welcome-back" i]',
      '[class*="daily-bonus" i]',
    ];
    scanPopupGroup(welcomeSelectors, 'welcome', true, () => 'Welcome / onboarding popup');

    // Only classify a generic dialog when it clearly represents a visible login, 2FA, or CAPTCHA blocker.
    try {
      const challengeTextPattern = /\b(two[- ]factor|2fa|captcha|one[- ]time code|verification code|security check|verify your (identity|account|email|phone)|confirm it'?s you|log in to continue|sign in to continue)\b/i;
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
        .filter((el) => isVisibleBox(el));
      for (const dialog of dialogs) {
        const hasAuthInput = typeof dialog.querySelector === 'function' && Boolean(dialog.querySelector(authInputSelector));
        const hasVisibleCaptcha = typeof dialog.querySelectorAll === 'function'
          && Array.from(dialog.querySelectorAll(captchaIframeSelector)).some(isVisibleBox);
        const description = textOf(dialog).slice(0, 120);
        if (hasAuthInput || hasVisibleCaptcha || challengeTextPattern.test(description)) {
          addPopup(dialog, 'security-challenge', false, description || 'Security verification challenge');
        }
      }
    } catch {}

    return popups;
  };

  result.blockingPopups = classifyPopups();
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
    if (!Number.isFinite(number)) return null;
    // A compact label such as 10.3K changes in steps of 100 points.
    const places = digits.split('.')[1]?.length || 0;
    result.balanceStep = Math.max(1, multiplier / 10 ** places);
    return Math.round(number * multiplier);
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

  // Mature-content gates, cookie banners, and non-rewards promo/rules dialogs block clicks until answered.
  const gatePattern = /^(start watching|i am 18\+|i'm 18\+|tenho 18\+?|sou maior de 18|soy mayor de 18|tengo 18\+?|comenzar a ver|empezar a ver|começar a assistir|continue watching|continuar assistindo|seguir viendo)$/i;
  const consentPattern = /^(reject all|reject|decline all|rejeitar tudo|recusar tudo|rechazar todo|rechazar|rifiuta tutto|tout refuser|alle ablehnen)$/i;
  const dialogDismissPattern = /^(not now|maybe later|no thanks|dismiss|agora n[aã]o|talvez depois|ahora no|m[aá]s tarde|non ora|pas maintenant|sp[aä]ter|got it|entendi|entendido|i agree|concordo|accept rules|aceitar regras)$/i;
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
  if (!result.clicks.some((click) => click.reason === 'gate')) {
    const openDialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter((dialog) => {
      if (!isShown(dialog)) return false;
      if (dialog.id === 'rewards-panel') return false;
      if (typeof dialog.closest === 'function' && dialog.closest('#rewards-panel, .reward-center__content, [data-test-selector="reward-center-content"], [aria-labelledby="channel-points-reward-center-header"]')) {
        return false;
      }
      if (typeof dialog.getAttribute === 'function' && dialog.getAttribute('aria-labelledby') === 'modal-root-header') {
        return false;
      }
      if (typeof dialog.querySelector === 'function' && dialog.querySelector('input[type="password"], input[type="tel"][inputmode="numeric"], input[autocomplete="one-time-code"], iframe[src*="challenges.cloudflare.com"], iframe[src*="hcaptcha.com"], iframe[src*="recaptcha"]')) {
        return false;
      }
      return true;
    });
    for (const dialog of openDialogs) {
      for (const button of dialog.querySelectorAll('button')) {
        if (dialogDismissPattern.test(textOf(button))) addClick(button, 'gate');
      }
    }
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
      // Twitch merged Bits and Channel Points into one button using copo-balance-string for points.
      const balanceEl = summary.querySelector('[data-test-selector="copo-balance-string"], [data-test-selector="balance-string"]');
      const hasBitsBalance = Boolean(summary.querySelector('[data-test-selector="bits-balance-string"]'));
      if (balanceEl || !hasBitsBalance) {
        result.balanceText = textOf(balanceEl || summary);
        result.balance = parseBalance(result.balanceText);
      }
      const chestIcon = summary.querySelector('.claimable-bonus__icon');
      const chestFromIcon = chestIcon && chestIcon.closest('button');
      const openerBtn = (balanceEl && balanceEl.closest('button'))
        || summary.querySelector('button[aria-label*="points" i], button[aria-label*="pontos" i], button[aria-label*="puntos" i], button[aria-label*="punti" i]')
        || Array.from(summary.querySelectorAll('button')).find((button) => button !== chestFromIcon && isShown(button));
      result.hasPointsButton = Boolean(
        openerBtn && isShown(openerBtn) && !openerBtn.disabled && openerBtn.getAttribute('aria-disabled') !== 'true',
      );
      const chest = chestFromIcon
        || Array.from(summary.querySelectorAll('button')).find((button) => (
          button !== openerBtn &&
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
    const kickPointsBtn = Array.from(document.querySelectorAll(
      'button[data-testid="channel-points-button"], button[data-testid="channel-points-error-button"]',
    )).find(isShown) || null;
    const kickLoadingBtn = !kickPointsBtn
      ? (Array.from(document.querySelectorAll('button[data-testid="channel-points-loading-button"]')).find(isShown) || null)
      : null;
    if (authButtons.length) result.loggedIn = false;
    else if (kickPointsBtn || kickLoadingBtn || document.querySelector('[data-testid="user-menu"], [data-testid="navbar-user-menu"], #chat-input, [data-testid="chat-input"], div[contenteditable="true"]')) {
      result.loggedIn = true;
    }
    const leafText = (pattern) => Array.from(document.querySelectorAll('span, div, button, p')).some((el) => (
      el.childElementCount === 0 && isShown(el) && pattern.test(textOf(el))
    ));
    result.liveSignal = leafText(/^(live|ao vivo|en vivo|en directo)$/i);
    result.offlineSignal = leafText(/^(offline|is offline|est[aá] offline|desconectado)$/i);
    const chatScope = document.querySelector('#chatroom-footer, #channel-chatroom');
    const pointsPattern = /channel (points|rewards)|pontos do canal|recompensas do canal|puntos del canal|punti canale/i;
    const fallbackPointsBtn = !kickPointsBtn && !kickLoadingBtn && chatScope
      ? Array.from(chatScope.querySelectorAll('button')).find((button) => {
        if (!isShown(button)) return false;
        const tid = button.getAttribute('data-testid') || '';
        if (tid && /drop|gift|shop|loading|sub|emote|setting|identity|rewards-hub/i.test(tid)) return false;
        return pointsPattern.test(labelOf(button)) || pointsPattern.test(textOf(button)) || /channel-points/i.test(tid);
      })
      : null;
    const activePointsBtn = kickPointsBtn || fallbackPointsBtn;
    result.hasPointsButton = Boolean(
      activePointsBtn && isShown(activePointsBtn) && !activePointsBtn.disabled && activePointsBtn.getAttribute('aria-disabled') !== 'true',
    );
    const kickValueEl = document.querySelector('[data-testid="channel-points-value"]');
    if (kickValueEl) {
      const value = parseBalance(textOf(kickValueEl));
      if (value != null) {
        result.balance = value;
        result.balanceText = textOf(kickValueEl);
      }
    }
    if (result.balance == null) {
      const scanScope = chatScope || document;
      const candidates = Array.from(scanScope.querySelectorAll(
        '[data-testid="channel-points-button"], button[aria-label], button[title]',
      )).filter((el) => {
        if (!isShown(el) || (typeof el.closest === 'function' && el.closest('header, nav'))) return false;
        const tid = el.getAttribute('data-testid') || '';
        if (tid && /drop|gift|shop|loading|sub|emote|setting|identity|rewards-hub/i.test(tid)) return false;
        return tid === 'channel-points-button' || pointsPattern.test(labelOf(el));
      });
      for (const candidate of candidates) {
        const value = parseBalance(textOf(candidate)) ?? parseBalance(labelOf(candidate));
        if (value != null) {
          result.balance = value;
          result.balanceText = textOf(candidate) || labelOf(candidate);
          break;
        }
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
  // Restrict [data-state="closed"] to dialogs/popovers/drawers: Radix Tooltip triggers
  // (such as Kick's channel-points-button) carry data-state="closed" while unhovered.
  const isShown = (el) => {
    if (
      !el ||
      !el.getClientRects().length ||
      (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) ||
      (typeof el.closest === 'function' && el.closest(
        '[inert], .tw-transition[aria-hidden="true"], [role="dialog"][data-state="closed"], [data-radix-popper-content-wrapper][data-state="closed"], [data-vaul-drawer][data-state="closed"]',
      ))
    ) {
      return false;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
        return false;
      }
    }
    return true;
  };
  const isHitAt = (el, x, y) => {
    if (typeof document.elementFromPoint !== 'function') return true;
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === el || (typeof el.contains === 'function' && el.contains(hit))));
  };
  const describeHit = (x, y) => {
    if (typeof document.elementFromPoint !== 'function') return null;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return 'none';
    const tag = String(hit.tagName || '').toLowerCase();
    const id = hit.id ? `#${hit.id}` : '';
    const role = typeof hit.getAttribute === 'function' && hit.getAttribute('role') ? `[role=${hit.getAttribute('role')}]` : '';
    const tid = typeof hit.getAttribute === 'function' && hit.getAttribute('data-testid') ? `[tid=${hit.getAttribute('data-testid')}]` : '';
    return `${tag}${id}${role}${tid}`.slice(0, 80) || 'unknown';
  };
  const isDisabled = (el) => Boolean(
    el && (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')),
  );
  const pointOf = (el) => {
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
    }
    return { x, y };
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
  const dialogs = () => Array.from(document.querySelectorAll('[role="dialog"], [data-radix-popper-content-wrapper]')).filter((el) => (
    isShown(el) &&
    !(
      typeof el.getAttribute === 'function' &&
      el.getAttribute('role') !== 'dialog' &&
      typeof el.querySelector === 'function' &&
      el.querySelector('[role="tooltip"], [data-radix-tooltip-content]')
    )
  ));
  const hasVisiblePanelBox = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 10 && rect.height > 10;
  };
  const twitchPanel = () => {
    const matches = Array.from(document.querySelectorAll(
      '.reward-center__content, [data-test-selector="reward-center-content"], #channel-points-reward-center-body, .reward-center-body, [aria-labelledby="channel-points-reward-center-header"]',
    )).filter((el) => isShown(el) && hasVisiblePanelBox(el));
    // Prefer the last match so an entering transition view wins over an exiting one.
    return matches.length ? matches[matches.length - 1] : null;
  };
  const twitchRewardsMarkerSelector = [
    '.rewards-list',
    '.rewards-popover-header',
    '[data-a-target="reward-filter-rewards"]',
    '[data-a-target="reward-filter-all"]',
    '[data-a-target="reward-center-onboarding"]',
    '[data-test-selector="RequiredPoints"]',
    '[data-test-selector*="reward-list-item" i]',
    '[data-test-selector*="custom-reward" i]',
    '[class*="rewardListItem" i]',
    '[class*="reward-list-item" i]',
    'img[src*="power-ups-and-rewards_ftue"]',
  ].join(', ');
  const isTwitchRewardsDialog = (d) => {
    if (!d || typeof d.getAttribute !== 'function' || !hasVisiblePanelBox(d)) return false;
    const labelledBy = d.getAttribute('aria-labelledby') || '';
    if (
      labelledBy === 'modal-root-header' ||
      labelledBy === 'content-overlay-gate-text' ||
      labelledBy === 'popover-extensions-header'
    ) {
      return false;
    }
    if (typeof d.matches === 'function' && d.matches(
      '[id*="onetrust" i], [data-a-target*="consent" i], [data-a-target="player-overlay-content-gate"], [data-a-target="mature-content-gate"], [data-a-target="player-content-gate"]',
    )) {
      return false;
    }
    if (typeof d.closest === 'function' && d.closest('.video-player, [data-a-target="video-player"], [data-a-target="player-overlay-content-gate"]')) {
      return false;
    }
    return typeof d.querySelector === 'function' && Boolean(d.querySelector(twitchRewardsMarkerSelector));
  };
  const kickPanel = () => {
    const el = document.querySelector('#rewards-panel');
    // Kick always mounts the channel points panel as #rewards-panel (Vaul drawer on < 1024px,
    // [data-card] on >= 1024px). Never fall back to arbitrary dialogs (e.g. promo/privacy/login
    // dialogs or Radix tooltips), which would falsely report panelOpen: true or yield empty items.
    if (!el) return null;
    if (!el.getClientRects().length) return null;
    if (
      (typeof el.getAttribute === 'function' && el.getAttribute('data-state') === 'closed') ||
      (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) ||
      (typeof el.closest === 'function' && el.closest('[inert]'))
    ) {
      return null;
    }
    // On desktop (>= 1024px) Kick keeps #rewards-panel mounted as a [data-card] and toggles [data-expanded] + inert.
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('data-card')) {
      const expanded = typeof el.querySelector === 'function'
        ? (el.querySelector(':scope > [data-expanded]') || el.querySelector('[data-expanded]'))
        : null;
      if (
        !expanded ||
        (typeof expanded.hasAttribute === 'function' && expanded.hasAttribute('inert')) ||
        (typeof expanded.closest === 'function' && expanded.closest('[inert]'))
      ) {
        return null;
      }
      const er = expanded.getBoundingClientRect();
      return er.height > 10 && er.width > 10 ? expanded : null;
    }
    const rect = el.getBoundingClientRect();
    return rect.height > 10 && rect.width > 10 ? el : null;
  };
  // Never fall back to arbitrary Twitch dialogs (e.g. inline player Error #2000 gates or
  // extension overlays), which would falsely report panelOpen: true and skip clicking the opener.
  const panel = () => (platform === 'twitch'
    ? (twitchPanel() || dialogs().find(isTwitchRewardsDialog) || null)
    : kickPanel());
  // Use a non-letter lookahead instead of \b so "Redeem300" (button text + inline cost) still matches.
  const redeemPattern = /^(redeem|resgatar|canjear|einl[oö]sen|[eé]changer|riscatta|confirm|confirmar)(?![a-z\u00c0-\u024f])/i;

  if (mode === 'opener') {
    let opener = null;
    if (platform === 'twitch') {
      const summary = document.querySelector('[data-test-selector="community-points-summary"], .community-points-summary');
      const balanceEl = summary && summary.querySelector('[data-test-selector="copo-balance-string"], [data-test-selector="balance-string"]');
      const chestIcon = summary && summary.querySelector('.claimable-bonus__icon');
      const chestBtn = chestIcon && chestIcon.closest('button');
      opener = summary && (
        (balanceEl && balanceEl.closest('button')) ||
        summary.querySelector('button[aria-label*="points" i], button[aria-label*="pontos" i], button[aria-label*="puntos" i], button[aria-label*="punti" i]') ||
        Array.from(summary.querySelectorAll('button')).find((button) => button !== chestBtn && isShown(button))
      );
    } else {
      const exact = Array.from(document.querySelectorAll(
        'button[data-testid="channel-points-button"], button[data-testid="channel-points-error-button"]',
      )).find(isShown);
      if (exact) {
        opener = exact;
      } else {
        const loading = Array.from(document.querySelectorAll('button[data-testid="channel-points-loading-button"]')).find(isShown);
        if (loading) {
          return { found: false, detail: 'points-button-loading', panelOpen: Boolean(panel()) };
        }
        const chatScope = document.querySelector('#chatroom-footer, #channel-chatroom');
        const openerPattern = /channel (points|rewards)|recompensas do canal|pontos do canal|puntos del canal|punti canale/i;
        const excludeTestId = /drop|gift|shop|loading|sub|emote|setting|identity|rewards-hub/i;
        opener = Array.from((chatScope || document).querySelectorAll('button')).find((button) => {
          if (!isShown(button) || (typeof button.closest === 'function' && button.closest('header, nav'))) return false;
          const tid = button.getAttribute('data-testid') || '';
          if (tid && excludeTestId.test(tid)) return false;
          return openerPattern.test(labelOf(button)) || openerPattern.test(textOf(button)) || /channel-points/i.test(tid);
        });
      }
    }
    if (!opener) return { found: false, detail: 'points-button-missing', panelOpen: Boolean(panel()) };
    if (isDisabled(opener)) return { found: false, detail: 'points-button-loading', panelOpen: Boolean(panel()) };
    const prevScrollY = typeof window !== 'undefined' ? (Number(window.scrollY) || 0) : 0;
    const point = pointOf(opener);
    if (!point) return { found: false, detail: 'points-button-hidden' };
    const panelOpen = Boolean(panel());
    if (!panelOpen && !isHitAt(opener, point.x, point.y)) {
      return { found: false, detail: 'points-button-occluded', point, panelOpen: false, occluder: describeHit(point.x, point.y) };
    }
    const scrolled = typeof window !== 'undefined' && Math.abs((Number(window.scrollY) || 0) - prevScrollY) > 1;
    return { found: true, point, panelOpen, ...(scrolled ? { scrolled: true } : {}) };
  }

  const root = panel();
  if (mode === 'result') {
    const scope = root || document;
    const isPlayerOverlayError = (el) => Boolean(
      !root &&
      typeof el?.closest === 'function' &&
      el.closest('.video-player, [data-a-target="video-player"], [data-a-target="player-overlay-content-gate"]'),
    );
    const alertEls = Array.from(scope.querySelectorAll('[role="alert"], [data-test-selector*="error" i]'))
      .filter((el) => !isPlayerOverlayError(el))
      .concat(root ? Array.from(root.querySelectorAll('.tw-callout-message')) : [])
      .concat(platform === 'kick' ? Array.from(document.querySelectorAll('[data-sonner-toast][data-type="error"]')) : []);
    const errorText = alertEls
      .filter(isShown)
      .map(textOf)
      .find(Boolean) || null;
    return { found: true, panelOpen: Boolean(root), errorText: errorText ? errorText.slice(0, 160) : null };
  }
  if (!root) return { found: false, detail: 'rewards-panel-missing' };

  if (mode === 'reward') {
    if (platform === 'twitch') {
      // Dismiss Twitch's first-time "Power-ups & Rewards" FTUE screen before scanning rewards.
      const hasFtue = Boolean(root.querySelector('img[src*="power-ups-and-rewards_ftue"]'));
      const hasFilterGroup = Boolean(root.querySelector('[data-a-target="reward-filter-rewards"], [data-a-target="reward-filter-all"]'));
      if (hasFtue || !hasFilterGroup) {
        const ftuePattern = /^(get started|come[cç]ar|empezar|comenzar|inizia|commencer|los geht'?s|vamos l[aá])!?$/i;
        const ftueBtn = Array.from(root.querySelectorAll('button')).find((button) => (
          isShown(button) &&
          !isDisabled(button) &&
          !(typeof button.closest === 'function' && button.closest('.rewards-popover-header')) &&
          (ftuePattern.test(textOf(button)) || (hasFtue && !labelOf(button) && textOf(button).length > 0))
        ));
        if (ftueBtn) {
          const ftuePoint = pointOf(ftueBtn);
          if (ftuePoint) return { found: false, items: [], detail: 'rewards-onboarding', point: ftuePoint };
        }
      }
      // Switch Twitch's merged "Power-ups & Rewards" panel to the Channel Points tab.
      if (options.preferRewardsTab !== false) {
        const rewardsTab = root.querySelector('button[data-a-target="reward-filter-rewards"]');
        if (rewardsTab && isShown(rewardsTab) && rewardsTab.getAttribute('aria-checked') !== 'true') {
          const tabPoint = pointOf(rewardsTab);
          if (tabPoint) return { found: false, items: [], detail: 'rewards-filter-tab', point: tabPoint };
        }
      }
    }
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
    const pureNumberPattern = /^\d{1,3}(?:[.,'\u00a0\u202f ]\d{3})*$|^\d+$/;
    const isExcludedControl = (el) => {
      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : '';
      if (role === 'radio' || role === 'tab') return true;
      if (typeof el.closest !== 'function') return false;
      if (el.closest('[role="radiogroup"], .rewards-popover-header, [data-testid*="prediction" i], [class*="prediction" i]')) {
        return true;
      }
      if (platform === 'twitch') {
        const bitsItem = el.closest(
          '[class*="bitsRewardListItem" i], [class*="bitsCustomRewardListItem" i], [class*="bits-reward-list-item" i], [class*="bits-custom-reward-list-item" i]',
        );
        if (bitsItem && bitsItem !== root) return true;
      }
      return false;
    };
    const listScope = (platform === 'twitch' && root.querySelector('.rewards-list')) || root;
    const entries = Array.from(listScope.querySelectorAll('button, [role="button"]'))
      .filter((el) => isShown(el) && !isExcludedControl(el))
      .map((el) => {
        // Twitch's CSS module uses camelCase rewardListItem--<hash>; the title <p> is a sibling of <button>.
        const matchedContainer = typeof el.closest === 'function'
          ? el.closest('[class*="reward-list-item" i], [class*="rewardListItem" i], [data-test-selector*="reward-list-item" i], [data-test-selector*="custom-reward" i], li')
          : null;
        const container = matchedContainer && matchedContainer !== root && matchedContainer.querySelectorAll('button').length <= 1
          ? matchedContainer
          : el;
        const costNode = el.querySelector('[class*="cost" i], [data-test-selector*="cost" i], [data-a-target*="cost" i]')
          || (container !== el && container.querySelector('[class*="cost" i], [data-test-selector*="cost" i], [data-a-target*="cost" i]'));
        let cost = costNode ? parseNumber(textOf(costNode)) : null;
        if (cost == null) {
          const numericLeaf = Array.from(el.querySelectorAll('div, span, p')).find((node) => (
            node.childElementCount === 0 && pureNumberPattern.test(textOf(node))
          ));
          if (numericLeaf) {
            const rawTitle = typeof numericLeaf.getAttribute === 'function' ? clean(numericLeaf.getAttribute('title')) : '';
            cost = parseNumber(pureNumberPattern.test(rawTitle) ? rawTitle : textOf(numericLeaf));
          }
        }
        // Kick renders the cost as <span dir="auto" title="200">200</span> before <p title="...">;
        // querySelector('p[title], span[title]') would return the numeric span first in DOM order.
        const isTextTitle = (node) => {
          const value = clean(node && typeof node.getAttribute === 'function' && node.getAttribute('title'));
          return value.length > 0 && value.replace(/[\d.,\u00a0\u202f'\s]/g, '').length > 0;
        };
        const findTitleEl = (scope) => (
          Array.from(scope.querySelectorAll('p[title]')).find(isTextTitle)
          || Array.from(scope.querySelectorAll('span[title]')).find(isTextTitle)
          || null
        );
        const titleEl = findTitleEl(el) || (container !== el ? findTitleEl(container) : null);
        const imgEl = el.querySelector('img[alt]');
        const labeled = [
          labelOf(el),
          titleEl ? clean(titleEl.getAttribute('title')) : '',
          imgEl ? clean(imgEl.getAttribute('alt')) : '',
        ].filter(Boolean);
        const titleParts = [];
        for (const part of labeled) {
          if (!titleParts.some((existing) => existing.includes(part))) titleParts.push(part);
        }
        const fallbackText = container !== el ? textOf(container) : textOf(el);
        const title = clean(titleParts.length ? titleParts.join(' ') : fallbackText);
        if (cost == null) {
          const numbers = ((textOf(el) || fallbackText).match(numPattern) || []).map(parseNumber).filter((n) => n != null && n > 0);
          cost = numbers.includes(options.cost) ? options.cost : (numbers.length ? numbers[0] : null);
        }
        return { el, text: title, cost };
      })
      .filter((entry) => entry.cost != null && entry.cost > 0 && entry.text.replace(/[\d.,\s]/g, '').length > 1);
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
    const buttons = Array.from(root.querySelectorAll('button')).filter((button) => {
      if (!isShown(button)) return false;
      if (typeof button.closest === 'function' && button.closest('[role="radiogroup"], .rewards-popover-header, [class*="rewardListItem" i], [class*="reward-list-item" i]')) {
        return false;
      }
      if (platform === 'twitch' && (/\bbits?\b/i.test(textOf(button)) || /\bbits?\b/i.test(labelOf(button)))) {
        return false;
      }
      return true;
    });
    const hasRedeemSelector = (button) => Boolean(
      (typeof button.matches === 'function' && button.matches('[data-test-selector="RequiredPoints"], [data-test-selector*="redeem" i]')) ||
      (typeof button.querySelector === 'function' && button.querySelector('[data-test-selector="RequiredPoints"], [data-test-selector*="redeem" i]')),
    );
    const confirm = buttons.find(hasRedeemSelector)
      || buttons.find((button) => redeemPattern.test(textOf(button)) || redeemPattern.test(labelOf(button)))
      || (platform === 'kick'
        ? buttons.find((button) => (
          button.type === 'submit' &&
          typeof button.getAttribute === 'function' &&
          button.getAttribute('data-variant') === 'primary' &&
          typeof button.closest === 'function' &&
          Boolean(button.closest('form'))
        ))
        : null);
    if (!confirm) {
      if (platform === 'twitch' && dialogs().some((d) => typeof d.getAttribute === 'function' && d.getAttribute('aria-labelledby') === 'modal-root-header')) {
        return { found: false, detail: 'signed-out' };
      }
      // On narrow viewports (< 1024px) Kick renders insufficient-points / out-of-stock submit buttons enabled.
      const unavailablePattern = /not enough|insufficient|out of stock|sold out|cooldown|faltam|insuficiente|esgotad|agotad|esaurit|ausverkauft|[eé]puis[eé]|plus assez|need \d/i;
      const unavailable = buttons.find((button) => (
        (button.type === 'submit' || isDisabled(button)) && unavailablePattern.test(textOf(button))
      ));
      if (unavailable) return { found: false, detail: 'redeem-disabled' };
      return { found: false, detail: 'redeem-button-missing' };
    }
    if (isDisabled(confirm)) return { found: false, detail: 'redeem-disabled' };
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
