/**
 * @fileoverview Smart Awake Controls UI tests: normalization, backup round-trip,
 * telemetry equivalence, 11-locale dictionary parity, SmartAwakeConfig behavior,
 * and SettingsOtherTab integration.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockDom } from './mock-dom.mjs';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  DEFAULT_SMART_AWAKE_AC_ONLY,
  DEFAULT_SMART_AWAKE_ENABLED,
  DEFAULT_SMART_AWAKE_GRACE_SEC,
  DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT,
  DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER,
  SMART_AWAKE_GRACE_SEC_OPTIONS,
  SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS,
  normalizeSmartAwakeAcOnly,
  normalizeSmartAwakeEnabled,
  normalizeSmartAwakeGraceSec,
  normalizeSmartAwakeLowBatteryCutoffPct,
  normalizeSmartAwakePauseOnWaitingUser,
} from '../shared/settings-normalization.mjs';
import { I18N_DICTIONARIES, i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { telemetryStore } from '../src/store/telemetryState.js';

const SMART_AWAKE_KEY_PREFIX = 'settings.oth.smartAwake';
const EMDASH_RE = /\u2014/;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

function installTestDom() {
  const dom = createMockDom();
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
    locale: i18nStore.getState().locale,
    telemetry: telemetryStore.getState(),
  };
  globalThis.document = dom.document;
  globalThis.window = {
    document: dom.document,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    dom,
    restore() {
      setI18nLanguage(prev.locale);
      telemetryStore.setState(prev.telemetry, { sync: true });
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.fetch = prev.fetch;
    },
  };
}

function cloneTelemetry(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function click(el) {
  el.dispatchEvent({ type: 'click', target: el, stopPropagation() {} });
}

function toggleButton(toggle, value) {
  const buttons = toggle.el.querySelectorAll('button');
  const btn = buttons.find((b) => b.getAttribute('data-seg-value') === value);
  assert.ok(btn, `toggle button ${value} must exist`);
  return btn;
}

function allToggleButtonsDisabled(toggle) {
  const buttons = toggle.el.querySelectorAll('button');
  return buttons.length === 2 && buttons.every((b) => b.hasAttribute('disabled'));
}

function openSelectOptions(select) {
  const trigger = select.refs.triggerBtn;
  click(trigger);
  assert.equal(select.refs.menuEl.hasAttribute('hidden'), false, 'select menu should open');
  return select.refs.optionsListEl.querySelectorAll('button');
}

function optionLabel(btn) {
  const span = btn.querySelector('.select-option-text');
  return span ? span.textContent : btn.textContent;
}

function makeSmartAwakeState(overrides = {}) {
  return {
    supported: true,
    platform: 'darwin',
    enabled: true,
    holding: false,
    state: 'idle',
    reason: '',
    acOnly: false,
    lowBatteryCutoffPct: 20,
    graceSec: 30,
    graceRemainingSec: 0,
    pauseOnWaitingUser: true,
    runningCount: 0,
    activeWorkCount: 0,
    waitingHumanCount: 0,
    powerSource: 'AC',
    batteryPercent: 58,
    batteryCutoffActive: false,
    caffeinatePid: null,
    updatedAtMs: 1000,
    ...overrides,
  };
}

function makeSmartAwakeSettings(overrides = {}) {
  return {
    ...normalizeFullSettings({}),
    smartAwakeEnabled: false,
    smartAwakeAcOnly: false,
    smartAwakeLowBatteryCutoffPct: 20,
    smartAwakeGraceSec: 30,
    smartAwakePauseOnWaitingUser: true,
    ...overrides,
  };
}

test('Smart Awake defaults, normalizers, portable backup round-trip, and telemetry equivalence', () => {
  assert.equal(DEFAULT_SMART_AWAKE_ENABLED, false);
  assert.equal(DEFAULT_SMART_AWAKE_AC_ONLY, false);
  assert.equal(DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT, 20);
  assert.equal(DEFAULT_SMART_AWAKE_GRACE_SEC, 30);
  assert.equal(DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER, true);
  assert.deepEqual([...SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS], [10, 15, 20, 30, 40, 50]);
  assert.deepEqual([...SMART_AWAKE_GRACE_SEC_OPTIONS], [0, 15, 30, 60, 120, 300]);

  assert.equal(normalizeSmartAwakeEnabled(undefined), false);
  assert.equal(normalizeSmartAwakeEnabled('on'), true);
  assert.equal(normalizeSmartAwakeEnabled('true'), true);
  assert.equal(normalizeSmartAwakeEnabled('off'), false);
  assert.equal(normalizeSmartAwakeAcOnly('1'), true);
  assert.equal(normalizeSmartAwakeAcOnly(0), false);
  assert.equal(normalizeSmartAwakePauseOnWaitingUser(undefined), true);
  assert.equal(normalizeSmartAwakePauseOnWaitingUser('off'), false);
  assert.equal(normalizeSmartAwakePauseOnWaitingUser(false), false);
  assert.equal(normalizeSmartAwakeLowBatteryCutoffPct(3), 5);
  assert.equal(normalizeSmartAwakeLowBatteryCutoffPct(999), 80);
  assert.equal(normalizeSmartAwakeLowBatteryCutoffPct('abc'), 20);
  assert.equal(normalizeSmartAwakeGraceSec(-5), 30);
  assert.equal(normalizeSmartAwakeGraceSec(0), 0);
  assert.equal(normalizeSmartAwakeGraceSec(9999), 600);

  const exported = buildExportableSettingsJson({
    smartAwakeEnabled: true,
    smartAwakeAcOnly: true,
    smartAwakeLowBatteryCutoffPct: 30,
    smartAwakeGraceSec: 120,
    smartAwakePauseOnWaitingUser: false,
  });
  const parsedRaw = JSON.parse(exported);
  assert.equal(parsedRaw.settings.smartAwakeEnabled, true);
  assert.equal(parsedRaw.settings.smartAwakeAcOnly, true);
  assert.equal(parsedRaw.settings.smartAwakeLowBatteryCutoffPct, 30);
  assert.equal(parsedRaw.settings.smartAwakeGraceSec, 120);
  assert.equal(parsedRaw.settings.smartAwakePauseOnWaitingUser, false);

  const imported = parseImportedSettingsJson(exported);
  assert.equal(imported.ok, true);
  assert.equal(imported.patch.smartAwakeEnabled, true);
  assert.equal(imported.patch.smartAwakeAcOnly, true);
  assert.equal(imported.patch.smartAwakeLowBatteryCutoffPct, 30);
  assert.equal(imported.patch.smartAwakeGraceSec, 120);
  assert.equal(imported.patch.smartAwakePauseOnWaitingUser, false);

  const defaultsExport = JSON.parse(buildExportableSettingsJson({}));
  assert.equal(defaultsExport.settings.smartAwakeEnabled, false);
  assert.equal(defaultsExport.settings.smartAwakeAcOnly, false);
  assert.equal(defaultsExport.settings.smartAwakeLowBatteryCutoffPct, 20);
  assert.equal(defaultsExport.settings.smartAwakeGraceSec, 30);
  assert.equal(defaultsExport.settings.smartAwakePauseOnWaitingUser, true);

  const clampedImport = parseImportedSettingsJson(
    JSON.stringify({ settings: { smartAwakeLowBatteryCutoffPct: 999, smartAwakeGraceSec: -3 } })
  );
  assert.equal(clampedImport.ok, true);
  assert.equal(clampedImport.patch.smartAwakeLowBatteryCutoffPct, 80);
  assert.equal(clampedImport.patch.smartAwakeGraceSec, 30);

  const baseTel = {
    settings: {
      smartAwakeEnabled: true,
      smartAwakeAcOnly: false,
      smartAwakeLowBatteryCutoffPct: 20,
      smartAwakeGraceSec: 30,
      smartAwakePauseOnWaitingUser: true,
    },
    smartAwake: makeSmartAwakeState({ holding: true, state: 'holding', caffeinatePid: 4321 }),
  };
  assert.equal(isEquivalentTelemetry(baseTel, cloneTelemetry(baseTel)), true);
  const sameExceptTimestamp = cloneTelemetry(baseTel);
  sameExceptTimestamp.smartAwake.updatedAtMs = 999999;
  assert.equal(
    isEquivalentTelemetry(baseTel, sameExceptTimestamp),
    true,
    'updatedAtMs alone must not invalidate telemetry equivalence'
  );

  for (const [label, mutate] of [
    ['smartAwakeEnabled', (t) => { t.settings.smartAwakeEnabled = false; }],
    ['smartAwakeAcOnly', (t) => { t.settings.smartAwakeAcOnly = true; }],
    ['smartAwakeLowBatteryCutoffPct', (t) => { t.settings.smartAwakeLowBatteryCutoffPct = 30; }],
    ['smartAwakeGraceSec', (t) => { t.settings.smartAwakeGraceSec = 60; }],
    ['smartAwakePauseOnWaitingUser', (t) => { t.settings.smartAwakePauseOnWaitingUser = false; }],
    ['state', (t) => { t.smartAwake.state = 'battery_cutoff'; t.smartAwake.holding = false; }],
    ['holding', (t) => { t.smartAwake.holding = false; }],
    ['powerSource', (t) => { t.smartAwake.powerSource = 'Battery'; t.smartAwake.batteryPercent = 15; }],
    ['batteryPercent', (t) => { t.smartAwake.batteryPercent = 57; }],
    ['graceRemainingSec', (t) => { t.smartAwake.state = 'grace'; t.smartAwake.graceRemainingSec = 12; }],
    ['hostPreventSleepActive', (t) => { t.smartAwake.hostPreventSleepActive = true; }],
    ['caffeinatePid', (t) => { t.smartAwake.caffeinatePid = null; }],
    ['supported', (t) => { t.smartAwake.supported = false; }],
    ['missing smartAwake', (t) => { delete t.smartAwake; }],
  ]) {
    const next = cloneTelemetry(baseTel);
    mutate(next);
    assert.equal(isEquivalentTelemetry(baseTel, next), false, `isEquivalentTelemetry must detect ${label}`);
  }
});

test('Smart Awake i18n keys exist across all 11 locales without em dashes or emoji', () => {
  const locales = Object.keys(I18N_DICTIONARIES);
  assert.equal(locales.length, 11);
  const base = I18N_DICTIONARIES['en-US'];
  const baseKeys = Object.keys(base).filter((key) => key.startsWith(SMART_AWAKE_KEY_PREFIX));
  assert.equal(baseKeys.length > 20, true, 'expected Smart Awake key family in en-US');
  const placeholderSig = (text) =>
    [...new Set(String(text).match(/\{\w+\}/g) || [])].sort().join(',');

  for (const locale of locales) {
    const dict = I18N_DICTIONARIES[locale];
    const localeKeys = Object.keys(dict).filter((key) => key.startsWith(SMART_AWAKE_KEY_PREFIX));
    assert.deepEqual(localeKeys.sort(), baseKeys.sort(), `${locale} Smart Awake key set mismatch`);
    for (const key of baseKeys) {
      const text = dict[key];
      assert.equal(typeof text === 'string' && text.length > 0, true, `${locale}.${key} must be non-empty`);
      assert.equal(
        placeholderSig(text),
        placeholderSig(base[key]),
        `${locale}.${key} placeholder mismatch`
      );
      assert.equal(EMDASH_RE.test(text), false, `${locale}.${key} must not contain an em dash`);
      assert.equal(EMOJI_RE.test(text), false, `${locale}.${key} must not contain emoji`);
    }
    assert.equal(
      /\bMac\b/.test(dict['settings.oth.smartAwakeAcOnlyDesc']),
      false,
      `${locale}.settings.oth.smartAwakeAcOnlyDesc must be platform-neutral (not Mac-only)`
    );
  }
});

test('SmartAwakeConfig starts disabled and collapsed, auto-expands once on enable, and toggles aria-expanded/hidden', async () => {
  const env = installTestDom();
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    const patches = [];
    const cfg = SmartAwakeConfig({
      onSavePatch: async (patch) => {
        patches.push(patch);
      },
      onLayoutChange: () => {},
    });

    cfg.refs.update({
      settings: { smartAwakeEnabled: false },
      smartAwake: makeSmartAwakeState({ state: 'idle', enabled: false, powerSource: 'AC', batteryPercent: 90 }),
      hostPlatform: 'darwin',
    });

    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.statusEl.textContent, '');
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.expandBtn.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.expandBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(toggleButton(cfg.refs.enabledToggle, 'off').getAttribute('aria-pressed'), 'true');
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), false);

    // Toggle ON: immediately shows Checking state, auto-expands details once, and saves { smartAwakeEnabled: true }
    click(toggleButton(cfg.refs.enabledToggle, 'on'));
    await delay(5);
    assert.deepEqual(patches, [{ smartAwakeEnabled: true }]);
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.statusEl.textContent, 'Checking...');
    assert.equal(cfg.refs.statusEl.classList.contains('is-info'), true);
    assert.match(
      cfg.refs.configBoxEl.querySelector('.smart-awake-note').textContent,
      /Checking power status/
    );
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.expandBtn.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.expandBtn.getAttribute('aria-expanded'), 'true');
    const expandText = cfg.refs.expandBtn.querySelector('span');
    assert.equal(expandText.textContent, 'Collapse');

    // Fresh enabled telemetry clears Checking state into live Idle readout
    cfg.refs.update({
      settings: { smartAwakeEnabled: true },
      smartAwake: makeSmartAwakeState({ state: 'idle', enabled: true, powerSource: 'AC', batteryPercent: 90 }),
      hostPlatform: 'darwin',
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Idle · AC · 90%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-info'), false);

    // Chevron collapses then re-expands
    click(cfg.refs.expandBtn);
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.expandBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(cfg.refs.expandBtn.querySelector('span').textContent, 'Configure');
    click(cfg.refs.expandBtn);
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.expandBtn.getAttribute('aria-expanded'), 'true');

    // Toggle OFF hides status line, collapses and hides expand; toggling ON again auto-expands again
    click(toggleButton(cfg.refs.enabledToggle, 'off'));
    await delay(5);
    assert.deepEqual(patches, [{ smartAwakeEnabled: true }, { smartAwakeEnabled: false }]);
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.statusEl.textContent, '');
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.expandBtn.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.expandBtn.getAttribute('aria-expanded'), 'false');
    click(toggleButton(cfg.refs.enabledToggle, 'on'));
    await delay(5);
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.expandBtn.getAttribute('aria-expanded'), 'true');
    cfg.destroy();
  } finally {
    env.restore();
  }
});

test('SmartAwakeConfig renders real runtime states plus power source and battery readout', async () => {
  const env = installTestDom();
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    const cfg = SmartAwakeConfig({ onSavePatch: async () => {} });
    const settings = {
      smartAwakeEnabled: true,
      smartAwakeAcOnly: false,
      smartAwakeLowBatteryCutoffPct: 20,
      smartAwakeGraceSec: 30,
      smartAwakePauseOnWaitingUser: true,
    };

    cfg.refs.update({
      settings,
      smartAwake: makeSmartAwakeState({ holding: true, state: 'holding', powerSource: 'AC', batteryPercent: 58 }),
      hostPlatform: 'darwin',
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Holding awake · AC · 58%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-active'), true);
    assert.ok(cfg.refs.statusEl.querySelector('.smart-awake-status-dot'));

    cfg.refs.update({
      smartAwake: makeSmartAwakeState({ holding: true, state: 'holding', powerSource: 'Battery', batteryPercent: 42 }),
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Holding awake · Battery · 42%');

    cfg.refs.update({
      smartAwake: makeSmartAwakeState({
        holding: false,
        state: 'grace',
        graceRemainingSec: 18,
        powerSource: 'AC',
        batteryPercent: 58,
      }),
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Grace (18s) · AC · 58%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-info'), true);

    cfg.refs.update({
      smartAwake: makeSmartAwakeState({
        holding: false,
        state: 'waiting_user',
        waitingHumanCount: 1,
        powerSource: 'AC',
        batteryPercent: 58,
      }),
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Waiting for input · AC · 58%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-info'), true);

    cfg.refs.update({
      smartAwake: makeSmartAwakeState({
        holding: false,
        state: 'battery_cutoff',
        lowBatteryCutoffPct: 20,
        batteryCutoffActive: true,
        powerSource: 'Battery',
        batteryPercent: 15,
      }),
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Battery cutoff (20%) · Battery · 15%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-warn'), true);

    cfg.refs.update({
      smartAwake: makeSmartAwakeState({
        holding: false,
        state: 'ac_only_blocked',
        acOnly: true,
        powerSource: 'Battery',
        batteryPercent: 42,
      }),
    });
    assert.equal(cfg.refs.statusEl.textContent, 'AC power only · Battery · 42%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-warn'), true);

    cfg.refs.update({ smartAwake: makeSmartAwakeState({ state: 'idle', enabled: true, hostPreventSleepActive: false }) });
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.statusEl.textContent, 'Idle · AC · 58%');
    assert.equal(cfg.refs.statusEl.classList.contains('is-warn'), false);
    assert.equal(cfg.refs.statusEl.classList.contains('is-active'), false);
    const noteEl = cfg.refs.configBoxEl.querySelector('.smart-awake-note');
    assert.equal(noteEl.classList.contains('is-warn'), false);
    assert.match(noteEl.textContent, /Keep Antigravity's built-in Prevent Sleep setting turned off/);

    // Live conflict detection: Antigravity built-in Prevent Sleep active switches note to amber warning
    cfg.refs.update({
      smartAwake: makeSmartAwakeState({ state: 'holding', holding: true, enabled: true, hostPreventSleepActive: true }),
    });
    assert.equal(noteEl.classList.contains('is-warn'), true);
    assert.match(noteEl.textContent, /Antigravity's built-in Prevent Sleep is currently active/);

    cfg.refs.update({
      settings: { ...settings, smartAwakeEnabled: false },
      smartAwake: makeSmartAwakeState({ state: 'disabled', enabled: false, powerSource: 'AC', batteryPercent: 58, hostPreventSleepActive: true }),
    });
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), true);
    assert.equal(cfg.refs.statusEl.textContent, '');
    assert.equal(noteEl.classList.contains('is-warn'), false);
    cfg.destroy();
  } finally {
    env.restore();
  }
});

test('SmartAwakeConfig disables controls on unsupported hosts and Remote-SSH, and enables local Windows', async () => {
  const env = installTestDom();
  try {
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    const patches = [];
    const cfg = SmartAwakeConfig({
      onSavePatch: async (patch) => {
        patches.push(patch);
      },
    });

    // supported: false from backend telemetry on Linux
    cfg.refs.update({
      settings: { smartAwakeEnabled: true, smartAwakeAcOnly: false, smartAwakeLowBatteryCutoffPct: 20, smartAwakeGraceSec: 30, smartAwakePauseOnWaitingUser: true },
      smartAwake: makeSmartAwakeState({ supported: false, platform: 'linux', state: 'unsupported', holding: false }),
      hostPlatform: 'linux',
    });
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.statusEl.textContent, 'macOS / Windows only');
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);
    assert.equal(cfg.refs.enabledToggle.el.classList.contains('is-disabled'), true);
    assert.equal(allToggleButtonsDisabled(cfg.refs.acOnlyToggle), true);
    assert.equal(allToggleButtonsDisabled(cfg.refs.waitingUserToggle), true);

    // Expand is still possible on unsupported hosts to show disabled controls and the unsupported note
    assert.equal(cfg.refs.expandBtn.hasAttribute('hidden'), false);
    click(cfg.refs.expandBtn);
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), false);
    assert.equal(
      cfg.refs.configBoxEl.querySelector('.smart-awake-note').textContent,
      'Smart Awake requires local macOS or Windows. On Linux or remote SSH hosts this option stays unavailable.'
    );
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerBtn.hasAttribute('disabled'), true);
    assert.equal(cfg.refs.graceSelect.refs.triggerBtn.hasAttribute('disabled'), true);

    // Disabled master toggle must ignore clicks and resync visual state without saving
    click(toggleButton(cfg.refs.enabledToggle, 'off'));
    await delay(5);
    assert.deepEqual(patches, []);
    assert.equal(toggleButton(cfg.refs.enabledToggle, 'on').getAttribute('aria-pressed'), 'true');
    assert.equal(toggleButton(cfg.refs.enabledToggle, 'off').getAttribute('aria-pressed'), 'false');
    click(toggleButton(cfg.refs.acOnlyToggle, 'on'));
    await delay(5);
    assert.deepEqual(patches, []);

    // hostPlatform linux alone (no telemetry payload) also disables controls
    cfg.refs.update({ settings: { smartAwakeEnabled: false }, smartAwake: null, hostPlatform: 'linux' });
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.statusEl.textContent, 'macOS / Windows only');
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);

    // Remote-SSH endpoint disables controls even when hostPlatform is darwin or win32 and smartAwake is null
    cfg.refs.update({
      settings: { smartAwakeEnabled: false },
      smartAwake: null,
      hostPlatform: 'darwin',
      endpoint: { id: 'remote:ssh-1', isRemote: true },
    });
    assert.equal(cfg.refs.statusEl.textContent, 'macOS / Windows only');
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);
    click(toggleButton(cfg.refs.enabledToggle, 'on'));
    await delay(5);
    assert.deepEqual(patches, []);

    // Local Windows host is supported and renders Ctrl+, conflict shortcut
    cfg.refs.update({
      settings: { smartAwakeEnabled: true },
      smartAwake: makeSmartAwakeState({ supported: true, platform: 'win32', enabled: true, state: 'holding', holding: true, hostPreventSleepActive: true }),
      hostPlatform: 'win32',
      endpoint: { id: 'local', isRemote: false },
    });
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), false);
    assert.match(cfg.refs.configBoxEl.querySelector('.smart-awake-note').textContent, /Ctrl\+,/);

    // supported: false with darwin hostPlatform still disables controls
    cfg.refs.update({
      settings: { smartAwakeEnabled: false },
      smartAwake: makeSmartAwakeState({ supported: false, platform: 'darwin', state: 'unsupported' }),
      hostPlatform: 'darwin',
      endpoint: { id: 'local', isRemote: false },
    });
    assert.equal(cfg.refs.statusEl.hasAttribute('hidden'), false);
    assert.equal(cfg.refs.statusEl.textContent, 'macOS / Windows only');
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);

    // Endpoint switching window disables controls until new endpoint telemetry arrives
    cfg.refs.resetEndpointState();
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);
    cfg.destroy();
  } finally {
    env.restore();
  }
});

test('SmartAwakeConfig saves AC-only, battery cutoff, grace, and waiting-user patches with exact keys', async () => {
  const env = installTestDom();
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    const patches = [];
    const cfg = SmartAwakeConfig({
      onSavePatch: async (patch) => {
        patches.push(patch);
      },
    });
    cfg.refs.update({
      settings: {
        smartAwakeEnabled: true,
        smartAwakeAcOnly: false,
        smartAwakeLowBatteryCutoffPct: 20,
        smartAwakeGraceSec: 30,
        smartAwakePauseOnWaitingUser: true,
      },
      smartAwake: makeSmartAwakeState({ holding: true, state: 'holding' }),
      hostPlatform: 'darwin',
    });
    click(cfg.refs.expandBtn);
    assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), false);

    // Low-battery cutoff presets: 10 / 15 / 20 / 30 / 40 / 50
    let options = openSelectOptions(cfg.refs.lowBatterySelect);
    assert.deepEqual(
      options.map((b) => b.getAttribute('data-value')),
      ['10', '15', '20', '30', '40', '50']
    );
    assert.deepEqual(
      options.map(optionLabel),
      ['10%', '15%', '20%', '30%', '40%', '50%']
    );
    const cutoff30 = options.find((b) => b.getAttribute('data-value') === '30');
    click(cutoff30);
    await delay(5);
    assert.deepEqual(patches[0], { smartAwakeLowBatteryCutoffPct: 30 });
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerLabel.textContent, '30%');

    // Grace period presets: Off (0s) / 15s / 30s / 60s / 120s / 300s
    options = openSelectOptions(cfg.refs.graceSelect);
    assert.deepEqual(
      options.map((b) => b.getAttribute('data-value')),
      ['0', '15', '30', '60', '120', '300']
    );
    assert.deepEqual(
      options.map(optionLabel),
      ['Off (0s)', '15s', '30s', '60s', '120s', '300s']
    );
    const grace120 = options.find((b) => b.getAttribute('data-value') === '120');
    click(grace120);
    await delay(5);
    assert.deepEqual(patches[1], { smartAwakeGraceSec: 120 });
    assert.equal(cfg.refs.graceSelect.refs.triggerLabel.textContent, '120s');

    // AC power only ON disables the low-battery cutoff selector (but not the grace selector)
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerBtn.hasAttribute('disabled'), false);
    click(toggleButton(cfg.refs.acOnlyToggle, 'on'));
    await delay(5);
    assert.deepEqual(patches[2], { smartAwakeAcOnly: true });
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerBtn.hasAttribute('disabled'), true);
    assert.equal(cfg.refs.graceSelect.refs.triggerBtn.hasAttribute('disabled'), false);
    // Disabled dropdown refuses to open
    click(cfg.refs.lowBatterySelect.refs.triggerBtn);
    assert.equal(cfg.refs.lowBatterySelect.refs.menuEl.hasAttribute('hidden'), true);

    // AC power only OFF re-enables the low-battery cutoff selector
    click(toggleButton(cfg.refs.acOnlyToggle, 'off'));
    await delay(5);
    assert.deepEqual(patches[3], { smartAwakeAcOnly: false });
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerBtn.hasAttribute('disabled'), false);

    // Pause while waiting for user input/approval toggle
    click(toggleButton(cfg.refs.waitingUserToggle, 'off'));
    await delay(5);
    assert.deepEqual(patches[4], { smartAwakePauseOnWaitingUser: false });
    click(toggleButton(cfg.refs.waitingUserToggle, 'on'));
    await delay(5);
    assert.deepEqual(patches[5], { smartAwakePauseOnWaitingUser: true });
    cfg.destroy();
  } finally {
    env.restore();
  }
});

test('SmartAwakeConfig refreshLabels repaints labels, options, and status across locale switch', async () => {
  const env = installTestDom();
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    const cfg = SmartAwakeConfig({ onSavePatch: async () => {} });
    cfg.refs.update({
      settings: {
        smartAwakeEnabled: true,
        smartAwakeAcOnly: false,
        smartAwakeLowBatteryCutoffPct: 20,
        smartAwakeGraceSec: 30,
        smartAwakePauseOnWaitingUser: true,
      },
      smartAwake: makeSmartAwakeState({ holding: true, state: 'holding', powerSource: 'AC', batteryPercent: 58 }),
      hostPlatform: 'darwin',
    });
    click(cfg.refs.expandBtn);
    assert.equal(cfg.el.querySelector('.settings-action-title').textContent, 'Smart Awake');
    assert.equal(cfg.refs.statusEl.textContent, 'Holding awake · AC · 58%');
    assert.equal(cfg.refs.expandBtn.querySelector('span').textContent, 'Collapse');
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerLabel.textContent, '20%');
    assert.equal(cfg.refs.graceSelect.refs.triggerLabel.textContent, '30s');
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerBtn.getAttribute('aria-label'), 'Low-Battery Cutoff');

    setI18nLanguage('zh-CN');
    cfg.refs.refreshLabels();

    assert.equal(cfg.el.querySelector('.settings-action-title').textContent, '智能唤醒');
    assert.equal(cfg.refs.statusEl.textContent, '保持唤醒中 · 交流电 · 58%');
    assert.equal(cfg.refs.expandBtn.querySelector('span').textContent, '收起');
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerLabel.textContent, '20%');
    assert.equal(cfg.refs.graceSelect.refs.triggerLabel.textContent, '30 秒');
    assert.equal(cfg.refs.lowBatterySelect.refs.triggerBtn.getAttribute('aria-label'), '低电量截止阈值');
    assert.equal(cfg.refs.graceSelect.refs.triggerBtn.getAttribute('aria-label'), '空闲宽限期');
    assert.equal(
      cfg.refs.configBoxEl.querySelector('.smart-awake-note').textContent,
      '请保持 Antigravity 内置的「防止休眠」设置为关闭，让显示器息屏和锁屏功能正常工作。'
    );
    const acDesc = cfg.refs.acOnlyToggle.el.parentNode.querySelector('.settings-action-desc');
    assert.equal(acDesc.textContent, '仅在连接交流电源时保持唤醒');
    setI18nLanguage('en-US');
    cfg.destroy();
  } finally {
    env.restore();
  }
});

test('SettingsOtherTab mounts SmartAwakeConfig in Host Integration before PromptCacheAlertConfig and saves via settingsActions', async () => {
  const env = installTestDom();
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('en-US');
    const savedPatches = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'POST' && String(url || '').includes('/api/settings')) {
        try {
          savedPatches.push(JSON.parse(String(init.body || '{}')));
        } catch {
          savedPatches.push(null);
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const { SettingsOtherTab } = await import('../src/views/settings/SettingsOtherTab.js');
    const tab = SettingsOtherTab({ onLayoutChange: () => {} });
    const awakeCfg = tab.refs.smartAwakeConfig;
    assert.ok(awakeCfg, 'smartAwakeConfig must be exposed on SettingsOtherTab refs');
    assert.ok(tab.refs.promptCacheConfig, 'promptCacheConfig must remain exposed');

    // Mounted inside Host Integration immediately before PromptCacheAlertConfig
    const parent = awakeCfg.el.parentNode;
    assert.ok(parent, 'smartAwakeConfig must be mounted');
    assert.equal(parent, tab.refs.promptCacheConfig.el.parentNode);
    const awakeIndex = parent.children.indexOf(awakeCfg.el);
    const promptCacheIndex = parent.children.indexOf(tab.refs.promptCacheConfig.el);
    assert.ok(awakeIndex >= 0, 'smartAwakeConfig must be a child of Host Integration panel');
    assert.equal(promptCacheIndex, awakeIndex + 1, 'smartAwakeConfig must precede promptCacheConfig');

    tab.refs.renderSettings(
      makeSmartAwakeSettings({
        smartAwakeEnabled: true,
        smartAwakeAcOnly: false,
        smartAwakeLowBatteryCutoffPct: 30,
        smartAwakeGraceSec: 60,
        smartAwakePauseOnWaitingUser: true,
      }),
      [],
      { state: 'active' },
      'darwin',
      null,
      null,
      null,
      null,
      null,
      undefined,
      undefined,
      undefined,
      makeSmartAwakeState({
        holding: true,
        state: 'holding',
        powerSource: 'AC',
        batteryPercent: 58,
        lowBatteryCutoffPct: 30,
        graceSec: 60,
      })
    );

    assert.equal(awakeCfg.refs.statusEl.textContent, 'Holding awake · AC · 58%');
    assert.equal(awakeCfg.refs.statusEl.classList.contains('is-active'), true);
    assert.equal(awakeCfg.refs.configBoxEl.hasAttribute('hidden'), true, 'starts collapsed after settings render');
    click(awakeCfg.refs.expandBtn);
    assert.equal(awakeCfg.refs.configBoxEl.hasAttribute('hidden'), false);
    assert.equal(awakeCfg.refs.lowBatterySelect.refs.triggerLabel.textContent, '30%');
    assert.equal(awakeCfg.refs.graceSelect.refs.triggerLabel.textContent, '60s');

    // Saving a sub-setting through the tab pipeline reaches POST /api/settings
    click(toggleButton(awakeCfg.refs.acOnlyToggle, 'on'));
    await delay(20);
    assert.deepEqual(savedPatches, [{ smartAwakeAcOnly: true }]);

    // Tab refreshLabels propagates locale switch into SmartAwakeConfig
    setI18nLanguage('zh-CN');
    tab.refs.refreshLabels();
    assert.equal(awakeCfg.el.querySelector('.settings-action-title').textContent, '智能唤醒');
    assert.equal(awakeCfg.refs.statusEl.textContent, '保持唤醒中 · 交流电 · 58%');
    tab.destroy();

    // Backward compatibility: legacy two-argument renderSettings calls still work (default hostPlatform is win32, now supported)
    setI18nLanguage('en-US');
    const legacyTab = SettingsOtherTab({});
    legacyTab.refs.renderSettings({}, []);
    assert.ok(legacyTab.refs.smartAwakeConfig);
    assert.equal(legacyTab.refs.smartAwakeConfig.refs.statusEl.hasAttribute('hidden'), true);
    legacyTab.refs.renderSettings({}, [], null, 'linux');
    assert.equal(legacyTab.refs.smartAwakeConfig.refs.statusEl.textContent, 'macOS / Windows only');
    legacyTab.destroy();
  } finally {
    env.restore();
  }
});

test('saveSettingsPatch normalizes all five Smart Awake keys and flushes smartAwakeEnabled without debounce delay', async () => {
  const env = installTestDom();
  const prevTelemetry = telemetryStore.getState();
  try {
    const savedPatches = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'POST' && String(url || '').includes('/api/settings')) {
        try {
          savedPatches.push(JSON.parse(String(init.body || '{}')));
        } catch {
          savedPatches.push(null);
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const { saveSettingsPatch } = await import('../src/store/settingsActions.js');
    const start = Date.now();
    await saveSettingsPatch(
      {
        smartAwakeEnabled: 'on',
        smartAwakeAcOnly: '1',
        smartAwakeLowBatteryCutoffPct: 999,
        smartAwakeGraceSec: -5,
        smartAwakePauseOnWaitingUser: 'off',
      },
      { debounceMs: 5000 }
    );
    const elapsed = Date.now() - start;
    assert.ok(
      elapsed < 2000,
      `smartAwakeEnabled must flush immediately through IMMEDIATE_BARRIER_SETTING_KEYS (elapsed ${elapsed}ms)`
    );
    assert.equal(savedPatches.length, 1);
    assert.deepEqual(savedPatches[0], {
      smartAwakeEnabled: true,
      smartAwakeAcOnly: true,
      smartAwakeLowBatteryCutoffPct: 80,
      smartAwakeGraceSec: 30,
      smartAwakePauseOnWaitingUser: false,
    });
  } finally {
    telemetryStore.setState(prevTelemetry, { sync: true });
    env.restore();
  }
});

test('SmartAwakeConfig ignores stale enabled snapshot during fast off/on and reverts on save rejection', async () => {
  const env = installTestDom();
  try {
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    let failNext = false;
    let releaseSave = null;
    const cfg = SmartAwakeConfig({
      onSavePatch: () => {
        if (failNext) return Promise.reject(new Error('save failed'));
        return new Promise((resolve) => { releaseSave = resolve; });
      },
    });
    const staleHolding = makeSmartAwakeState({
      enabled: true,
      holding: true,
      state: 'holding',
      updatedAtMs: 1700000000100,
    });
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: staleHolding,
      hostPlatform: 'win32',
    });
    // Rapid off -> on while save is still in flight
    click(toggleButton(cfg.refs.enabledToggle, 'off'));
    click(toggleButton(cfg.refs.enabledToggle, 'on'));
    // A JSON-deserialized clone arriving while save is in flight must not prematurely stop "Checking..."
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: JSON.parse(JSON.stringify(staleHolding)),
      hostPlatform: 'win32',
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Checking...');
    // Complete save, then deliver another stale clone with older/equal updatedAtMs -> still Checking
    releaseSave?.();
    await delay(5);
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: JSON.parse(JSON.stringify(staleHolding)),
      hostPlatform: 'win32',
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Checking...');
    // Fresh post-save snapshot with newer updatedAtMs ends checking
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: makeSmartAwakeState({
        enabled: true,
        holding: false,
        state: 'idle',
        batteryPercent: 90,
        updatedAtMs: 1700000000200,
      }),
      hostPlatform: 'win32',
    });
    assert.equal(cfg.refs.statusEl.textContent, 'Idle · AC · 90%');

    // Standalone save error reverts draftEnabled cleanly
    failNext = true;
    click(toggleButton(cfg.refs.enabledToggle, 'off'));
    await delay(5);
    assert.equal(toggleButton(cfg.refs.enabledToggle, 'on').getAttribute('aria-pressed'), 'true');
    cfg.destroy();
  } finally {
    env.restore();
  }
});

test('SmartAwakeConfig preserves endpointSwitching guard across null updates and preserves grace countdown across normal re-renders', async () => {
  const env = installTestDom();
  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('en-US');
    const { SmartAwakeConfig } = await import('../src/components/settings/SmartAwakeConfig.js');
    const cfg = SmartAwakeConfig({ onSavePatch: async () => {} });
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: makeSmartAwakeState({
        enabled: true,
        holding: true,
        state: 'grace',
        graceRemainingSec: 12,
        updatedAtMs: 1700000001000,
      }),
      hostPlatform: 'win32',
      endpoint: { id: 'local', isRemote: false },
    });
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), false);

    // Grace countdown must not jump back when expanding/collapsing or re-rendering same snapshot
    await delay(1150);
    const beforeExpandText = cfg.refs.statusEl.textContent;
    assert.match(beforeExpandText, /Grace \(1[01]s\)/);
    click(cfg.refs.expandBtn);
    cfg.refs.refreshLabels();
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: makeSmartAwakeState({
        enabled: true,
        holding: true,
        state: 'grace',
        graceRemainingSec: 12,
        updatedAtMs: 1700000001000,
      }),
      hostPlatform: 'win32',
    });
    assert.equal(cfg.refs.statusEl.textContent, beforeExpandText);

    // Switching endpoint: a null smartAwake re-render must NOT lift endpointSwitching protection
    cfg.refs.resetEndpointState();
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: null,
      hostPlatform: 'win32',
    });
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);

    // Delivering real remote endpoint context keeps disabled; delivering local endpoint re-enables
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: null,
      hostPlatform: 'win32',
      endpoint: { id: 'ssh:box', isRemote: true },
    });
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), true);
    cfg.refs.update({
      settings: makeSmartAwakeSettings({ smartAwakeEnabled: true }),
      smartAwake: makeSmartAwakeState({ enabled: true, state: 'idle', updatedAtMs: 1700000002000 }),
      hostPlatform: 'win32',
      endpoint: { id: 'local', isRemote: false },
    });
    assert.equal(allToggleButtonsDisabled(cfg.refs.enabledToggle), false);
    cfg.destroy();
  } finally {
    env.restore();
  }
});
