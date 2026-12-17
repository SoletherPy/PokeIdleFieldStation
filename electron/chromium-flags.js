'use strict';

// Gate 0 (S5) approved Chromium startup switches.
// Intentionally excludes --force-gpu-mem-available-mb, --js-flags=--max-old-space-size,
// and shared https protocol handlers (dropped at Gate 0).
const CHROMIUM_SWITCHES = Object.freeze([
  Object.freeze(['disk-cache-size', '67108864']),
  Object.freeze(['media-cache-size', '25165824']),
  Object.freeze([
    'disable-features',
    'BackForwardCache,Translate,MediaRouter,AutofillServerCommunication,OptimizationHints',
  ]),
  Object.freeze(['disable-spell-checking']),
  Object.freeze(['disable-speech-api']),
  Object.freeze(['disable-breakpad']),
]);

function applyChromiumFlags(app, config = {}) {
  const appliedSwitches = [];
  const appendSwitch = app?.commandLine?.appendSwitch;
  if (typeof appendSwitch === 'function') {
    for (const entry of CHROMIUM_SWITCHES) {
      const [name, value] = entry;
      if (value !== undefined) {
        appendSwitch.call(app.commandLine, name, value);
      } else {
        appendSwitch.call(app.commandLine, name);
      }
      appliedSwitches.push(name);
    }
  }

  let hardwareAccelerationDisabled = false;
  if (config?.hardwareAcceleration === false && typeof app?.disableHardwareAcceleration === 'function') {
    app.disableHardwareAcceleration();
    hardwareAccelerationDisabled = true;
  }

  return {
    appliedSwitches,
    hardwareAccelerationDisabled,
  };
}

module.exports = {
  CHROMIUM_SWITCHES,
  applyChromiumFlags,
};
