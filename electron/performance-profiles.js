'use strict';

const { buildFrameRateThrottleScript } = require('./frame-rate-throttle');
const { buildProfilePerformancePolicyScript } = require('./profile-performance-policy');

const PERFORMANCE_PROFILES = Object.freeze({
  performance: Object.freeze({
    lowRamMode: false,
    farmFpsCap: 30,
    activeFpsCap: 0,
    unfocusedFpsCap: 0,
    motionHint: 'full',
    trimAggressiveness: 'light',
    trimDelayMs: 60_000,
    cdpPressure: false,
  }),
  balanced: Object.freeze({
    lowRamMode: true,
    farmFpsCap: 15,
    activeFpsCap: 0,
    unfocusedFpsCap: 5,
    motionHint: 'full',
    trimAggressiveness: 'standard',
    trimDelayMs: 20_000,
    cdpPressure: true,
  }),
  'ultra-eco': Object.freeze({
    lowRamMode: true,
    farmFpsCap: 5,
    activeFpsCap: 15,
    unfocusedFpsCap: 1,
    motionHint: 'subtle',
    trimAggressiveness: 'aggressive',
    trimDelayMs: 5_000,
    cdpPressure: true,
  }),
});

function resolveProfileName(config) {
  const candidate = config?.performanceProfile;
  if (typeof candidate === 'string' && Object.prototype.hasOwnProperty.call(PERFORMANCE_PROFILES, candidate)) {
    return candidate;
  }
  if (config?.lowRamMode === false) {
    return 'performance';
  }
  return 'balanced';
}

function getProfileDefaults(profile) {
  if (typeof profile === 'string' && Object.prototype.hasOwnProperty.call(PERFORMANCE_PROFILES, profile)) {
    return PERFORMANCE_PROFILES[profile];
  }
  return PERFORMANCE_PROFILES.balanced;
}

function clampFpsCap(value, fallback = 0) {
  if (value === undefined || value === null || typeof value === 'boolean') {
    return fallback;
  }
  if (typeof value === 'string' && !value.trim()) {
    return fallback;
  }
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return fallback;
  if (num <= 0) return 0;
  return Math.max(1, Math.min(60, num));
}

function resolveEffectiveFpsCap(slotId, config = {}, windowFocused = true, viewModeOrOptions = undefined) {
  const profileName = resolveProfileName(config);
  const defaults = getProfileDefaults(profileName);
  const lowRamMode = typeof config?.lowRamMode === 'boolean'
    ? config.lowRamMode
    : defaults.lowRamMode;

  const unfocusedCap = clampFpsCap(config?.unfocusedFpsCap, defaults.unfocusedFpsCap);

  let viewMode;
  if (typeof viewModeOrOptions === 'string') {
    viewMode = viewModeOrOptions;
  } else if (viewModeOrOptions && typeof viewModeOrOptions === 'object' && typeof viewModeOrOptions.viewMode === 'string') {
    viewMode = viewModeOrOptions.viewMode;
  } else if (typeof config?.viewMode === 'string') {
    viewMode = config.viewMode;
  } else {
    viewMode = 'grid';
  }

  if (windowFocused === false) {
    if (unfocusedCap > 0) {
      return unfocusedCap;
    }
    if (profileName === 'performance' || !lowRamMode) {
      return 0;
    }
  }

  if (!lowRamMode) {
    return 0;
  }

  const activeCap = clampFpsCap(defaults.activeFpsCap, 0);
  if (viewMode !== 'grid') {
    if (activeCap > 0 && (viewMode === 'main' || viewMode === 'farm-1' || viewMode === 'farm-2' || viewMode === 'farm-3')) {
      return activeCap;
    }
    return 0;
  }

  if (slotId === 'main') {
    return activeCap;
  }

  const configuredFarmCap = Number(config?.farmFpsCap);
  if (Number.isFinite(configuredFarmCap) && configuredFarmCap > 0) {
    return Math.max(1, Math.min(60, Math.round(configuredFarmCap)));
  }
  return defaults.farmFpsCap;
}

function farmFrameRateCap(slotId, config = {}, windowFocused = true, viewModeOrOptions = undefined) {
  return resolveEffectiveFpsCap(slotId, config, windowFocused, viewModeOrOptions);
}

function sendPerformancePolicy(runtime, slotId, webContents, config = {}, optionsOrForce = false) {
  if (!runtime || !webContents) return false;
  const opts = typeof optionsOrForce === 'object' && optionsOrForce !== null
    ? optionsOrForce
    : { force: Boolean(optionsOrForce) };

  const force = Boolean(opts.force);
  const windowFocused = typeof opts.windowFocused === 'boolean'
    ? opts.windowFocused
    : (typeof opts.windowHidden === 'boolean' ? !opts.windowHidden : true);
  const windowHidden = typeof opts.windowHidden === 'boolean'
    ? opts.windowHidden
    : !windowFocused;

  const profileName = resolveProfileName(config);
  const defaults = getProfileDefaults(profileName);
  const lowRamMode = typeof config?.lowRamMode === 'boolean'
    ? config.lowRamMode
    : defaults.lowRamMode;
  const fpsCap = resolveEffectiveFpsCap(slotId, config, windowFocused, opts.viewMode);
  // A dialog covers the selected Grid without changing the user's selection.
  // Switching the game itself to Ultra and back can leave a black frame.
  const covered = opts.viewMode === 'grid' && runtime.lastLayout?.visible;
  const ultraSaver = (!runtime.attached && !covered) || windowHidden;
  const policyKey = `${fpsCap}:${lowRamMode}:${ultraSaver}`;

  if (
    !force &&
    runtime.performancePolicyWebContents === webContents &&
    runtime.appliedPerformancePolicyKey === policyKey
  ) {
    return false;
  }

  runtime.performancePolicyWebContents = webContents;
  runtime.appliedPerformancePolicyKey = policyKey;

  const buildThrottle = typeof opts.buildFrameRateThrottleScript === 'function'
    ? opts.buildFrameRateThrottleScript
    : buildFrameRateThrottleScript;
  const buildPolicy = typeof opts.buildProfilePerformancePolicyScript === 'function'
    ? opts.buildProfilePerformancePolicyScript
    : buildProfilePerformancePolicyScript;
  const logger = opts.logger || console;

  try {
    const scripts = [
      buildThrottle(fpsCap),
      buildPolicy({ lowRamMode, ultraSaver }),
    ];
    webContents.send('client:performance-policy', {
      script: scripts.join('\n'),
    });
    return true;
  } catch (error) {
    logger?.warn?.(`[Performance] Failed to update the profile policy for ${slotId}:`, error);
    return false;
  }
}

function setSlotBackgroundThrottling(runtime, enabled) {
  if (runtime.appliedBackgroundThrottling === enabled) return;
  runtime.view.webContents.setBackgroundThrottling?.(enabled);
  runtime.appliedBackgroundThrottling = enabled;
}

function applyFpsAndThrottlePolicy(slotsOrOptions, maybeConfig, maybeOptions) {
  let slots;
  let config;
  let options;
  if (slotsOrOptions && typeof slotsOrOptions.entries === 'function') {
    slots = slotsOrOptions;
    config = maybeConfig || {};
    options = maybeOptions || {};
  } else {
    const opts = slotsOrOptions || {};
    slots = opts.slots;
    config = opts.config || {};
    options = opts;
  }
  if (!slots || typeof slots.entries !== 'function') return;

  const profileName = resolveProfileName(config);
  const defaults = getProfileDefaults(profileName);
  const backgroundThrottling = typeof config?.lowRamMode === 'boolean'
    ? config.lowRamMode
    : defaults.lowRamMode;

  for (const [slotId, runtime] of slots.entries()) {
    if (!runtime?.view || runtime.view.webContents?.isDestroyed?.()) continue;
    // Electron retains the WebContents after a crash. Its frame can only
    // receive policies again once recovery starts loading a new document.
    if (runtime.status === 'crashed' || runtime.status === 'failed') continue;
    const wc = runtime.view.webContents;
    // Keep only transiently hidden panes awake. Repeated visibility changes
    // can stall delivery of their next compositor frame for several seconds.
    const keepActive = runtime.gridHideTimer && !options.windowHidden;
    setSlotBackgroundThrottling(runtime, backgroundThrottling && !keepActive);
    sendPerformancePolicy(runtime, slotId, wc, config, options);
  }
}

module.exports = {
  PERFORMANCE_PROFILES,
  resolveProfileName,
  getProfileDefaults,
  resolveEffectiveFpsCap,
  farmFrameRateCap,
  sendPerformancePolicy,
  setSlotBackgroundThrottling,
  applyFpsAndThrottlePolicy,
};
