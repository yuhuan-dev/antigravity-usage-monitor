import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  classifyRunningConversationsForSmartAwake,
  createSmartAwakeController,
  getRemoteUnsupportedSmartAwakeStatus,
  getSmartAwakeStatus,
  notifySmartAwakeObservedConversations,
  notifySmartAwakeSettingsChanged,
  parseAntigravityKeepAwakeFlag,
  parsePmsetBattOutput,
  parsePmsetHostPreventSleep,
  parseWindowsPowerStatusOutput,
  startSmartAwakeMonitor,
  stopSmartAwake,
} from '../backend/host/smart-awake.mjs';
import {
  DEFAULT_SETTINGS_SCHEMA,
  createDefaultSettingsObject,
  normalizeFullSettings,
} from '../backend/settings/schema.mjs';
import {
  DEFAULT_SMART_AWAKE_AC_ONLY,
  DEFAULT_SMART_AWAKE_ENABLED,
  DEFAULT_SMART_AWAKE_GRACE_SEC,
  DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT,
  DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER,
  SMART_AWAKE_BATTERY_RESUME_HYSTERESIS_PCT,
  SMART_AWAKE_GRACE_SEC_OPTIONS,
  SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS,
  normalizeSmartAwakeAcOnly,
  normalizeSmartAwakeEnabled,
  normalizeSmartAwakeGraceSec,
  normalizeSmartAwakeLowBatteryCutoffPct,
  normalizeSmartAwakePauseOnWaitingUser,
} from '../shared/settings-normalization.mjs';

const ACTIVE_CONVERSATION = Object.freeze({
  cascadeId: 'active-1',
  mainActivity: { phase: 'thinking', actionKey: 'edit_file', waitingApproval: false },
});
const WAITING_APPROVAL_CONVERSATION = Object.freeze({
  cascadeId: 'waiting-approval',
  mainActivity: { phase: 'waiting', actionKey: 'run_command', waitingApproval: true },
});
const WAITING_ASK_USER_CONVERSATION = Object.freeze({
  cascadeId: 'waiting-ask',
  mainActivity: { phase: 'waiting', actionKey: 'ask_user', waitingApproval: false },
});
const SWARM_WAITING_CONVERSATION = Object.freeze({
  cascadeId: 'waiting-swarm',
  mainActivity: { phase: 'waiting', actionKey: 'swarm_waiting', waitingApproval: false },
});

test.afterEach(async () => {
  await stopSmartAwake();
});

const BASE_SETTINGS = Object.freeze({
  smartAwakeEnabled: true,
  smartAwakeAcOnly: false,
  smartAwakeLowBatteryCutoffPct: 20,
  smartAwakeGraceSec: 30,
  smartAwakePauseOnWaitingUser: true,
});

function makeHarness(overrides = {}) {
  const state = {
    clock: 100000,
    settings: { ...BASE_SETTINGS, ...(overrides.settings || {}) },
    power: overrides.power || { source: 'AC', batteryPercent: 85 },
    powerError: null,
    spawnError: null,
    spawned: [],
    spawnCalls: [],
    killed: [],
    powerCalls: 0,
    probeCalls: 0,
    probeResult: [],
  };
  const deps = {
    platform: overrides.platform ?? 'darwin',
    isRemote: overrides.isRemote ?? false,
    loadSettings: () => state.settings,
    queryPower: async () => {
      state.powerCalls += 1;
      if (state.powerError) throw state.powerError;
      return state.power;
    },
    spawnCaffeinate: (bin, args) => {
      if (state.spawnError) throw state.spawnError;
      const child = { pid: 7000 + state.spawned.length };
      state.spawned.push(child);
      state.spawnCalls.push({ bin, args });
      return child;
    },
    killPid: (pid, signal) => {
      state.killed.push({ pid, signal });
    },
    now: () => state.clock,
    pollIntervalMs: overrides.pollIntervalMs ?? 60000,
    probeStaleMs: overrides.probeStaleMs ?? 60000,
  };
  if (typeof overrides.probeActivity === 'function') {
    deps.probeActivity = overrides.probeActivity;
  }
  if (typeof overrides.powerCacheTtlMs === 'number') {
    deps.powerCacheTtlMs = overrides.powerCacheTtlMs;
  }
  if (typeof overrides.observationMaxStaleMs === 'number') {
    deps.observationMaxStaleMs = overrides.observationMaxStaleMs;
  }
  if (typeof overrides.probeTimeoutMs === 'number') {
    deps.probeTimeoutMs = overrides.probeTimeoutMs;
  }
  if (typeof overrides.stopWaitBudgetMs === 'number') {
    deps.stopWaitBudgetMs = overrides.stopWaitBudgetMs;
  }
  if (typeof overrides.leaseFilePath === 'string') {
    deps.leaseFilePath = overrides.leaseFilePath;
  }
  if (typeof overrides.isPidAlive === 'function') {
    deps.isPidAlive = overrides.isPidAlive;
  }
  if (typeof overrides.queryHostPreventSleep === 'function') {
    deps.queryHostPreventSleep = overrides.queryHostPreventSleep;
  }
  if (typeof overrides.notifyWorkerParent === 'boolean') {
    deps.notifyWorkerParent = overrides.notifyWorkerParent;
  }
  if (typeof overrides.winReadyTimeoutMs === 'number') {
    deps.winReadyTimeoutMs = overrides.winReadyTimeoutMs;
  }
  if (typeof overrides.holdSpawnRetryCooldownMs === 'number') {
    deps.holdSpawnRetryCooldownMs = overrides.holdSpawnRetryCooldownMs;
  }
  const controller = createSmartAwakeController(deps);
  return { controller, state };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('parsePmsetBattOutput parses AC, Battery, unknown and malformed outputs', () => {
  assert.deepEqual(
    parsePmsetBattOutput(
      "Now drawing from 'AC Power'\n -InternalBattery-0 (id=23134307)\t86%; charging; 0:46 remaining present: true\n"
    ),
    { source: 'AC', batteryPercent: 86 }
  );
  assert.deepEqual(
    parsePmsetBattOutput(
      "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=23134307)\t18%; discharging; 2:10 remaining present: true\n"
    ),
    { source: 'Battery', batteryPercent: 18 }
  );
  assert.deepEqual(
    parsePmsetBattOutput("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t0%; discharging; 0:00 remaining present: true"),
    { source: 'Battery', batteryPercent: 0 }
  );
  assert.deepEqual(
    parsePmsetBattOutput('Now drawing from "AC Power"\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true'),
    { source: 'AC', batteryPercent: 100 }
  );
  assert.deepEqual(parsePmsetBattOutput(''), { source: 'unknown', batteryPercent: null });
  assert.deepEqual(parsePmsetBattOutput(null), { source: 'unknown', batteryPercent: null });
  assert.deepEqual(parsePmsetBattOutput(undefined), { source: 'unknown', batteryPercent: null });
  assert.deepEqual(parsePmsetBattOutput('not pmset output'), {
    source: 'unknown',
    batteryPercent: null,
  });
  assert.deepEqual(parsePmsetBattOutput("Now drawing from 'UPS Power'\n -InternalBattery-0 (id=1)\t55%; discharging; 1:00 remaining"), {
    source: 'unknown',
    batteryPercent: 55,
  });
});

test('classifyRunningConversationsForSmartAwake distinguishes active work, human wait and swarm_waiting', () => {
  assert.deepEqual(classifyRunningConversationsForSmartAwake(null), {
    runningCount: 0,
    activeWorkCount: 0,
    waitingHumanCount: 0,
  });
  assert.deepEqual(classifyRunningConversationsForSmartAwake([]), {
    runningCount: 0,
    activeWorkCount: 0,
    waitingHumanCount: 0,
  });
  assert.deepEqual(classifyRunningConversationsForSmartAwake([ACTIVE_CONVERSATION]), {
    runningCount: 1,
    activeWorkCount: 1,
    waitingHumanCount: 0,
  });
  assert.deepEqual(classifyRunningConversationsForSmartAwake([WAITING_APPROVAL_CONVERSATION]), {
    runningCount: 1,
    activeWorkCount: 0,
    waitingHumanCount: 1,
  });
  assert.deepEqual(classifyRunningConversationsForSmartAwake([WAITING_ASK_USER_CONVERSATION]), {
    runningCount: 1,
    activeWorkCount: 0,
    waitingHumanCount: 1,
  });
  // 蜂群等待同组 worker 属于活跃工作，绝不能暂停 Smart Awake
  assert.deepEqual(classifyRunningConversationsForSmartAwake([SWARM_WAITING_CONVERSATION]), {
    runningCount: 1,
    activeWorkCount: 1,
    waitingHumanCount: 0,
  });
  // 主会话等待审批，但运行中的子代理仍在推进任务 => 活跃
  assert.deepEqual(
    classifyRunningConversationsForSmartAwake([
      {
        mainActivity: { phase: 'waiting', actionKey: 'run_command', waitingApproval: true },
        subagents: [
          { isRunning: false, liveActivity: { phase: 'thinking', actionKey: 'edit', waitingApproval: false } },
          { isRunning: true, liveActivity: { phase: 'thinking', actionKey: 'edit', waitingApproval: false } },
        ],
      },
    ]),
    { runningCount: 1, activeWorkCount: 1, waitingHumanCount: 0 }
  );
  // 主会话与所有运行中子代理均在等待人类 => waitingHuman
  assert.deepEqual(
    classifyRunningConversationsForSmartAwake([
      {
        mainActivity: { phase: 'waiting', actionKey: 'run_command', waitingApproval: true },
        subagents: [
          { isRunning: true, liveActivity: { phase: 'waiting', actionKey: 'ask_user', waitingApproval: false } },
          { isRunning: false, liveActivity: { phase: 'thinking', actionKey: 'edit', waitingApproval: false } },
        ],
      },
    ]),
    { runningCount: 1, activeWorkCount: 0, waitingHumanCount: 1 }
  );
  // 生产环境等待人类选择为 actionKey: 'ask_question'，而 swarm_wait / waiting_swarm / waiting_subagent 均为活跃工作
  assert.deepEqual(
    classifyRunningConversationsForSmartAwake([
      { mainActivity: { phase: 'waiting', actionKey: 'ask_question', waitingApproval: false } },
      { mainActivity: { phase: 'waiting', actionKey: 'swarm_wait', waitingApproval: false } },
      { mainActivity: { phase: 'waiting', actionKey: 'waiting_swarm', waitingApproval: false } },
      { mainActivity: { phase: 'waiting', actionKey: 'waiting_subagent', waitingApproval: false } },
      { mainActivity: { phase: 'waiting', actionKey: 'waiting_response', waitingApproval: false } },
    ]),
    { runningCount: 5, activeWorkCount: 4, waitingHumanCount: 1 }
  );
  // 子代理 swarm_waiting 也算活跃
  assert.deepEqual(
    classifyRunningConversationsForSmartAwake([
      {
        mainActivity: { phase: 'waiting', actionKey: 'ask_question', waitingApproval: false },
        subagents: [
          { isRunning: true, liveActivity: { phase: 'waiting', actionKey: 'swarm_waiting', waitingApproval: false } },
        ],
      },
    ]),
    { runningCount: 1, activeWorkCount: 1, waitingHumanCount: 0 }
  );
  const mixed = classifyRunningConversationsForSmartAwake([
    ACTIVE_CONVERSATION,
    WAITING_APPROVAL_CONVERSATION,
    WAITING_ASK_USER_CONVERSATION,
    SWARM_WAITING_CONVERSATION,
  ]);
  assert.deepEqual(mixed, { runningCount: 4, activeWorkCount: 2, waitingHumanCount: 2 });
  assert.equal(mixed.activeWorkCount + mixed.waitingHumanCount, mixed.runningCount);
});

test('settings schema re-exports Smart Awake defaults and normalizers', () => {
  assert.equal(DEFAULT_SMART_AWAKE_ENABLED, false);
  assert.equal(DEFAULT_SMART_AWAKE_AC_ONLY, false);
  assert.equal(DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT, 20);
  assert.equal(DEFAULT_SMART_AWAKE_GRACE_SEC, 30);
  assert.equal(DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER, true);
  assert.equal(SMART_AWAKE_BATTERY_RESUME_HYSTERESIS_PCT, 5);
  assert.deepEqual([...SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS], [10, 15, 20, 30, 40, 50]);
  assert.deepEqual([...SMART_AWAKE_GRACE_SEC_OPTIONS], [0, 15, 30, 60, 120, 300]);

  assert.equal(DEFAULT_SETTINGS_SCHEMA.smartAwakeEnabled, DEFAULT_SMART_AWAKE_ENABLED);
  assert.equal(DEFAULT_SETTINGS_SCHEMA.smartAwakeAcOnly, DEFAULT_SMART_AWAKE_AC_ONLY);
  assert.equal(
    DEFAULT_SETTINGS_SCHEMA.smartAwakeLowBatteryCutoffPct,
    DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT
  );
  assert.equal(DEFAULT_SETTINGS_SCHEMA.smartAwakeGraceSec, DEFAULT_SMART_AWAKE_GRACE_SEC);
  assert.equal(
    DEFAULT_SETTINGS_SCHEMA.smartAwakePauseOnWaitingUser,
    DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER
  );

  const defaults = normalizeFullSettings({});
  assert.equal(defaults.smartAwakeEnabled, false);
  assert.equal(defaults.smartAwakeAcOnly, false);
  assert.equal(defaults.smartAwakeLowBatteryCutoffPct, 20);
  assert.equal(defaults.smartAwakeGraceSec, 30);
  assert.equal(defaults.smartAwakePauseOnWaitingUser, true);

  const parsed = normalizeFullSettings({
    smartAwakeEnabled: 'on',
    smartAwakeAcOnly: '1',
    smartAwakeLowBatteryCutoffPct: '30',
    smartAwakeGraceSec: '60',
    smartAwakePauseOnWaitingUser: 'off',
  });
  assert.equal(parsed.smartAwakeEnabled, true);
  assert.equal(parsed.smartAwakeAcOnly, true);
  assert.equal(parsed.smartAwakeLowBatteryCutoffPct, 30);
  assert.equal(parsed.smartAwakeGraceSec, 60);
  assert.equal(parsed.smartAwakePauseOnWaitingUser, false);

  const resetObject = createDefaultSettingsObject();
  assert.equal(resetObject.smartAwakeEnabled, false);
  assert.equal(resetObject.smartAwakeAcOnly, false);
  assert.equal(resetObject.smartAwakeLowBatteryCutoffPct, 20);
  assert.equal(resetObject.smartAwakeGraceSec, 30);
  assert.equal(resetObject.smartAwakePauseOnWaitingUser, true);

  assert.equal(normalizeSmartAwakeEnabled('true'), true);
  assert.equal(normalizeSmartAwakeEnabled('off'), false);
  assert.equal(normalizeSmartAwakeEnabled(undefined), false);
  assert.equal(normalizeSmartAwakeAcOnly('yes'), false);
  assert.equal(normalizeSmartAwakeAcOnly('on'), true);
  assert.equal(normalizeSmartAwakePauseOnWaitingUser(undefined), true);
  assert.equal(normalizeSmartAwakePauseOnWaitingUser('false'), false);
  assert.equal(normalizeSmartAwakeLowBatteryCutoffPct(0), 20);
  assert.equal(normalizeSmartAwakeLowBatteryCutoffPct(3), 5);
  assert.equal(normalizeSmartAwakeLowBatteryCutoffPct(999), 80);
  assert.equal(normalizeSmartAwakeGraceSec(-1), 30);
  assert.equal(normalizeSmartAwakeGraceSec(0), 0);
  assert.equal(normalizeSmartAwakeGraceSec(9999), 600);
});

test('unsupported platforms (Linux, remote SSH) never spawn helpers, query power, or register timers', async () => {
  for (const scenario of [
    { platform: 'linux', isRemote: false },
    { platform: 'darwin', isRemote: true },
    { platform: 'win32', isRemote: true },
  ]) {
    let intervalsCreated = 0;
    const origSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...args) => {
      intervalsCreated += 1;
      return origSetInterval(...args);
    };
    try {
      const { controller, state } = makeHarness({
        ...scenario,
        probeActivity: async () => {
          state.probeCalls += 1;
          return [ACTIVE_CONVERSATION];
        },
        probeStaleMs: 0,
      });
      controller.start();
      await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
      await controller.tick();
      await controller.notifySettingsChanged(state.settings);
      const status = controller.getStatus();
      assert.equal(status.supported, false, JSON.stringify(scenario));
      assert.equal(status.platform, scenario.platform);
      assert.equal(status.holding, false);
      assert.equal(status.holdPid, null);
      assert.equal(status.caffeinatePid, null);
      assert.equal(status.state, 'unsupported');
      assert.equal(status.reason, 'unsupported');
      assert.equal(state.spawned.length, 0);
      assert.equal(state.powerCalls, 0);
      assert.equal(state.probeCalls, 0);
      assert.equal(state.killed.length, 0);
      assert.equal(intervalsCreated, 0);
      await controller.stop();
      assert.equal(controller.getStatus().state, 'unsupported');
    } finally {
      globalThis.setInterval = origSetInterval;
    }
  }
});

test('disabled setting is a fast no-op: zero pmset, zero probe, zero spawn', async () => {
  const { controller, state } = makeHarness({
    settings: { smartAwakeEnabled: false, smartAwakeGraceSec: 0 },
    probeActivity: async () => {
      state.probeCalls += 1;
      return [ACTIVE_CONVERSATION];
    },
    probeStaleMs: 0,
  });
  await controller.tick();
  await controller.tick();
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  let status = controller.getStatus();
  assert.equal(status.state, 'disabled');
  assert.equal(status.reason, 'disabled');
  assert.equal(status.enabled, false);
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.equal(state.powerCalls, 0);
  assert.equal(state.probeCalls, 0);
  assert.equal(state.spawned.length, 0);

  // Enabling externally is picked up on the next evaluation
  state.settings = { ...state.settings, smartAwakeEnabled: true };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'holding');
  assert.equal(status.holding, true);
  assert.equal(state.powerCalls, 1);
  assert.equal(state.spawned.length, 1);
  assert.deepEqual(state.spawnCalls[0], {
    bin: '/usr/bin/caffeinate',
    args: ['-i', '-w', String(process.pid)],
  });
  assert.equal(state.spawnCalls[0].args.includes('-d'), false);

  // Disabling via settings notification releases immediately
  state.settings = { ...state.settings, smartAwakeEnabled: false };
  await controller.notifySettingsChanged(state.settings);
  status = controller.getStatus();
  assert.equal(status.state, 'disabled');
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.deepEqual(state.killed, [{ pid: 7000, signal: 'SIGTERM' }]);
});

test('active work holds caffeinate -i (never -d) and grace countdown resumes or expires cleanly', async () => {
  const { controller, state } = makeHarness({ settings: { smartAwakeGraceSec: 30 } });
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  let status = controller.getStatus();
  assert.equal(status.state, 'holding');
  assert.equal(status.reason, 'holding');
  assert.equal(status.holding, true);
  assert.equal(status.caffeinatePid, 7000);
  assert.equal(status.graceRemainingSec, 0);
  assert.equal(status.runningCount, 1);
  assert.equal(status.activeWorkCount, 1);
  assert.deepEqual(state.spawnCalls, [
    { bin: '/usr/bin/caffeinate', args: ['-i', '-w', String(process.pid)] },
  ]);

  // Work pauses on human confirmation -> grace window starts at 25s remaining
  state.clock = 105000;
  await controller.notifyObservedConversations([WAITING_APPROVAL_CONVERSATION]);
  status = controller.getStatus();
  assert.equal(status.state, 'grace');
  assert.equal(status.reason, 'grace');
  assert.equal(status.holding, true);
  assert.equal(status.caffeinatePid, 7000);
  assert.equal(status.graceRemainingSec, 25);
  assert.equal(status.waitingHumanCount, 1);
  assert.equal(status.activeWorkCount, 0);
  assert.equal(state.spawned.length, 1);

  // Resuming activity inside the grace window cancels the grace countdown
  state.clock = 110000;
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  status = controller.getStatus();
  assert.equal(status.state, 'holding');
  assert.equal(status.graceRemainingSec, 0);
  assert.equal(status.caffeinatePid, 7000);
  assert.equal(state.spawned.length, 1);

  // Stopping again restarts the full grace window from the new lastActiveAtMs
  state.clock = 111000;
  await controller.notifyObservedConversations([WAITING_ASK_USER_CONVERSATION]);
  status = controller.getStatus();
  assert.equal(status.state, 'grace');
  assert.equal(status.graceRemainingSec, 29);

  state.clock = 139000;
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'grace');
  assert.equal(status.graceRemainingSec, 1);
  assert.equal(state.spawned.length, 1);

  state.clock = 140000;
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'waiting_user');
  assert.equal(status.reason, 'waiting_user');
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.equal(status.graceRemainingSec, 0);
  assert.deepEqual(state.killed, [{ pid: 7000, signal: 'SIGTERM' }]);
});

test('swarm_waiting keeps caffeinate held while pauseOnWaitingUser=false treats waiting as active', async () => {
  {
    const { controller, state } = makeHarness({
      settings: { smartAwakeGraceSec: 0, smartAwakePauseOnWaitingUser: true },
    });
    await controller.notifyObservedConversations([SWARM_WAITING_CONVERSATION]);
    const status = controller.getStatus();
    assert.equal(status.activeWorkCount, 1);
    assert.equal(status.waitingHumanCount, 0);
    assert.equal(status.state, 'holding');
    assert.equal(status.holding, true);
    assert.equal(status.caffeinatePid, 7000);
    assert.equal(state.spawned.length, 1);
    await controller.stop();
  }
  {
    const { controller, state } = makeHarness({
      settings: { smartAwakeGraceSec: 0, smartAwakePauseOnWaitingUser: true },
    });
    await controller.notifyObservedConversations([WAITING_APPROVAL_CONVERSATION]);
    let status = controller.getStatus();
    assert.equal(status.state, 'waiting_user');
    assert.equal(status.holding, false);
    assert.equal(state.spawned.length, 0);
    await controller.notifySettingsChanged({
      ...state.settings,
      smartAwakePauseOnWaitingUser: false,
    });
    status = controller.getStatus();
    assert.equal(status.state, 'holding');
    assert.equal(status.holding, true);
    assert.equal(status.caffeinatePid, 7000);
    assert.equal(state.spawned.length, 1);
    await controller.stop();
  }
});

test('ac_only_blocked releases immediately, clears grace and recovers on AC power', async () => {
  const { controller, state } = makeHarness({ settings: { smartAwakeAcOnly: true } });
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  assert.equal(controller.getStatus().state, 'holding');

  state.clock += 5000;
  state.power = { source: 'Battery', batteryPercent: 70 };
  await controller.tick();
  let status = controller.getStatus();
  assert.equal(status.state, 'ac_only_blocked');
  assert.equal(status.reason, 'ac_only_blocked');
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.equal(status.graceRemainingSec, 0);
  assert.equal(status.batteryCutoffActive, false);
  assert.deepEqual(state.killed, [{ pid: 7000, signal: 'SIGTERM' }]);

  // Back on AC -> holding again
  state.clock += 5000;
  state.power = { source: 'AC', batteryPercent: 80 };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'holding');
  assert.equal(status.holding, true);
  assert.equal(state.spawned.length, 2);

  // Enter grace, then unplug on AC-only -> release immediately and clear grace
  state.clock += 1000;
  await controller.notifyObservedConversations([WAITING_APPROVAL_CONVERSATION]);
  status = controller.getStatus();
  assert.equal(status.state, 'grace');
  assert.ok(status.graceRemainingSec > 0);

  state.power = { source: 'Battery', batteryPercent: 70 };
  await controller.notifySettingsChanged({ ...state.settings, smartAwakeAcOnly: true });
  status = controller.getStatus();
  assert.equal(status.state, 'ac_only_blocked');
  assert.equal(status.holding, false);
  assert.equal(status.graceRemainingSec, 0);
  assert.equal(state.killed.length, 2);

  // Reconnecting AC must not resurrect the cleared grace window
  state.power = { source: 'AC', batteryPercent: 80 };
  await controller.notifySettingsChanged({ ...state.settings, smartAwakeAcOnly: true });
  status = controller.getStatus();
  assert.equal(status.state, 'waiting_user');
  assert.equal(status.reason, 'waiting_user');
  assert.equal(status.holding, false);
  assert.equal(status.graceRemainingSec, 0);
});

test('battery_cutoff latches at <= cutoff and resumes only after 5% hysteresis or AC power', async () => {
  const { controller, state } = makeHarness({
    settings: { smartAwakeLowBatteryCutoffPct: 20, smartAwakeGraceSec: 30 },
  });
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  assert.equal(controller.getStatus().state, 'holding');

  state.clock += 5000;
  state.power = { source: 'Battery', batteryPercent: 20 };
  await controller.tick();
  let status = controller.getStatus();
  assert.equal(status.state, 'battery_cutoff');
  assert.equal(status.reason, 'battery_cutoff_20pct');
  assert.equal(status.batteryCutoffActive, true);
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.equal(status.graceRemainingSec, 0);
  assert.deepEqual(state.killed, [{ pid: 7000, signal: 'SIGTERM' }]);

  // 21%..24% stay latched (< cutoff + 5 = 25)
  state.clock += 5000;
  state.power = { source: 'Battery', batteryPercent: 21 };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'battery_cutoff');
  assert.equal(status.reason, 'battery_cutoff_21pct');
  assert.equal(status.batteryCutoffActive, true);
  assert.equal(state.spawned.length, 1);

  state.clock += 5000;
  state.power = { source: 'Battery', batteryPercent: 24 };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'battery_cutoff');
  assert.equal(status.reason, 'battery_cutoff_24pct');
  assert.equal(status.batteryCutoffActive, true);
  assert.equal(state.spawned.length, 1);

  // 25% clears the latch and active work resumes
  state.clock += 5000;
  state.power = { source: 'Battery', batteryPercent: 25 };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'holding');
  assert.equal(status.reason, 'holding');
  assert.equal(status.batteryCutoffActive, false);
  assert.equal(status.holding, true);
  assert.equal(status.caffeinatePid, 7001);
  assert.equal(state.spawned.length, 2);

  // Re-latch while battery work is waiting, then verify grace is cleared on cutoff
  state.clock += 1000;
  await controller.notifyObservedConversations([WAITING_APPROVAL_CONVERSATION]);
  assert.equal(controller.getStatus().state, 'grace');
  state.clock += 5000;
  state.power = { source: 'Battery', batteryPercent: 15 };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'battery_cutoff');
  assert.equal(status.reason, 'battery_cutoff_15pct');
  assert.equal(status.graceRemainingSec, 0);
  assert.equal(status.holding, false);

  // AC power clears the latch even at a low battery percentage
  state.clock += 5000;
  state.power = { source: 'AC', batteryPercent: 12 };
  await controller.tick();
  status = controller.getStatus();
  assert.equal(status.state, 'waiting_user');
  assert.equal(status.batteryCutoffActive, false);

  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  status = controller.getStatus();
  assert.equal(status.state, 'holding');
  assert.equal(status.holding, true);
});

test('power query is cached for ~3s and failures degrade safely without throwing', async () => {
  const { controller, state } = makeHarness();
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  assert.equal(state.powerCalls, 1);
  assert.equal(controller.getStatus().powerSource, 'AC');
  assert.equal(controller.getStatus().batteryPercent, 85);

  state.clock += 2000;
  await controller.tick();
  assert.equal(state.powerCalls, 1);

  state.clock += 1500;
  await controller.tick();
  assert.equal(state.powerCalls, 2);

  // queryPower failure must never throw or block active work
  const failing = makeHarness();
  failing.state.powerError = new Error('pmset timeout');
  await failing.controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  const status = failing.controller.getStatus();
  assert.equal(status.powerSource, 'unknown');
  assert.equal(status.batteryPercent, null);
  assert.equal(status.batteryCutoffActive, false);
  assert.equal(status.state, 'holding');
  assert.equal(status.holding, true);
});

test('stale observation triggers a re-entrancy guarded background probe', async () => {
  {
    let clock = 10000;
    let probeCalls = 0;
    const probeResults = [[ACTIVE_CONVERSATION], []];
    const { controller, state } = makeHarness({
      settings: { smartAwakeGraceSec: 30 },
      probeStaleMs: 8000,
      probeActivity: async () => {
        const idx = Math.min(probeCalls, probeResults.length - 1);
        probeCalls += 1;
        return probeResults[idx];
      },
    });
    const baseNow = state.clock;
    state.clock = clock;
    await controller.tick();
    assert.equal(probeCalls, 1);
    assert.equal(controller.getStatus().runningCount, 1);
    assert.equal(controller.getStatus().state, 'holding');

    // Within probeStaleMs since last observation -> no second probe
    state.clock = 15000;
    await controller.tick();
    assert.equal(probeCalls, 1);

    // >= probeStaleMs -> probe runs again and refreshes runningConversations
    state.clock = 18000;
    await controller.tick();
    assert.equal(probeCalls, 2);
    assert.equal(controller.getStatus().runningCount, 0);
    assert.notEqual(state.clock, baseNow);
  }

  {
    let releaseProbe = null;
    let probeCalls = 0;
    const { controller, state } = makeHarness({
      probeStaleMs: 0,
      probeActivity: () => {
        probeCalls += 1;
        return new Promise((resolve) => {
          releaseProbe = resolve;
        });
      },
    });
    const p1 = controller.tick();
    const p2 = controller.tick();
    assert.equal(probeCalls, 1);
    assert.equal(typeof releaseProbe, 'function');
    releaseProbe([ACTIVE_CONVERSATION]);
    await Promise.all([p1, p2]);
    assert.equal(probeCalls, 1);
    assert.equal(controller.getStatus().runningCount, 1);
    assert.equal(controller.getStatus().state, 'holding');
    assert.ok(state.spawned.length >= 1);
  }

  {
    let probeCalls = 0;
    const { controller, state } = makeHarness({
      probeStaleMs: 0,
      probeActivity: async () => {
        probeCalls += 1;
        throw new Error('probe exploded');
      },
    });
    await controller.tick();
    assert.equal(probeCalls, 1);
    assert.equal(controller.getStatus().state, 'idle');
    // Failure does not mark observations fresh; next tick retries
    await controller.tick();
    assert.equal(probeCalls, 2);
    assert.equal(state.spawned.length, 0);
  }
});

test('settings reset defaults disable Smart Awake and release caffeinate', async () => {
  const { controller, state } = makeHarness();
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  assert.equal(controller.getStatus().holding, true);

  const defaults = normalizeFullSettings({});
  assert.equal(defaults.smartAwakeEnabled, false);
  await controller.notifySettingsChanged(defaults);
  const status = controller.getStatus();
  assert.equal(status.state, 'disabled');
  assert.equal(status.reason, 'disabled');
  assert.equal(status.enabled, false);
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.equal(status.acOnly, false);
  assert.equal(status.lowBatteryCutoffPct, 20);
  assert.equal(status.graceSec, 30);
  assert.equal(status.pauseOnWaitingUser, true);
  assert.deepEqual(state.killed, [{ pid: 7000, signal: 'SIGTERM' }]);
});

test('module-level monitor exposes pure status snapshots and wires notify/stop lifecycle', async () => {
  const before = getSmartAwakeStatus();
  const expectedKeys = [
    'supported',
    'platform',
    'enabled',
    'holding',
    'state',
    'reason',
    'acOnly',
    'lowBatteryCutoffPct',
    'graceSec',
    'graceRemainingSec',
    'pauseOnWaitingUser',
    'runningCount',
    'activeWorkCount',
    'waitingHumanCount',
    'powerSource',
    'batteryPercent',
    'batteryCutoffActive',
    'hostPreventSleepActive',
    'holdPid',
    'caffeinatePid',
    'updatedAtMs',
  ].sort();
  assert.deepEqual(Object.keys(before).sort(), expectedKeys);
  const beforeAgain = getSmartAwakeStatus();
  assert.notEqual(before, beforeAgain);
  assert.deepEqual(before, beforeAgain);
  assert.ok(['unsupported', 'disabled', 'idle'].includes(before.state));

  const state = {
    clock: 100000,
    settings: { ...BASE_SETTINGS },
    spawnCalls: [],
    killed: [],
    powerCalls: 0,
  };
  startSmartAwakeMonitor({
    platform: 'darwin',
    isRemote: false,
    loadSettings: () => state.settings,
    queryPower: async () => {
      state.powerCalls += 1;
      return { source: 'AC', batteryPercent: 85 };
    },
    spawnCaffeinate: (bin, args) => {
      state.spawnCalls.push({ bin, args });
      return { pid: 7300 + state.spawnCalls.length - 1 };
    },
    killPid: (pid, signal) => state.killed.push({ pid, signal }),
    now: () => state.clock,
    pollIntervalMs: 60000,
  });
  try {
    await notifySmartAwakeObservedConversations([ACTIVE_CONVERSATION]);
    const holding = getSmartAwakeStatus();
    assert.equal(holding.state, 'holding');
    assert.equal(holding.holding, true);
    assert.equal(holding.caffeinatePid, 7300);
    assert.equal(holding.platform, 'darwin');
    assert.equal(holding.supported, true);
    // Snapshot is a fresh copy: mutating it must not poison subsequent reads
    holding.holding = false;
    holding.caffeinatePid = 999;
    assert.equal(getSmartAwakeStatus().holding, true);
    assert.equal(getSmartAwakeStatus().caffeinatePid, 7300);

    state.settings = normalizeFullSettings({});
    await notifySmartAwakeSettingsChanged(state.settings);
    const disabled = getSmartAwakeStatus();
    assert.equal(disabled.state, 'disabled');
    assert.equal(disabled.holding, false);
    assert.deepEqual(state.killed, [{ pid: 7300, signal: 'SIGTERM' }]);
  } finally {
    await stopSmartAwake();
  }
  await stopSmartAwake();
  const after = getSmartAwakeStatus();
  assert.ok(['unsupported', 'disabled', 'idle'].includes(after.state));
  assert.equal(after.holding, false);
});

test('module-level monitor on unsupported platform never spawns and stop is idempotent', async () => {
  const spawned = [];
  const controller = startSmartAwakeMonitor({
    platform: 'linux',
    isRemote: false,
    loadSettings: () => ({ smartAwakeEnabled: true }),
    queryPower: async () => {
      throw new Error('must not query power on Linux');
    },
    spawnCaffeinate: () => {
      spawned.push(1);
      return { pid: 1 };
    },
    killPid: () => {},
  });
  try {
    await controller.tick();
    assert.equal(getSmartAwakeStatus().state, 'unsupported');
    notifySmartAwakeObservedConversations([ACTIVE_CONVERSATION]);
    await notifySmartAwakeSettingsChanged({ smartAwakeEnabled: false });
    assert.equal(spawned.length, 0);
  } finally {
    await stopSmartAwake();
  }
  await stopSmartAwake();
  assert.equal(spawned.length, 0);
});

test('stop clears poll timer immediately, is idempotent, and sends SIGTERM without waiting on plain stubs', async () => {
  let spawnCount = 0;
  let powerCalls = 0;
  const killed = [];
  const controller = createSmartAwakeController({
    platform: 'darwin',
    isRemote: false,
    loadSettings: () => ({ ...BASE_SETTINGS, smartAwakeGraceSec: 0 }),
    queryPower: async () => {
      powerCalls += 1;
      return { source: 'AC', batteryPercent: 90 };
    },
    spawnCaffeinate: () => {
      spawnCount += 1;
      return { pid: 8800 };
    },
    killPid: (pid, signal) => killed.push({ pid, signal }),
    now: () => Date.now(),
    pollIntervalMs: 5,
  });
  controller.start();
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  assert.equal(controller.getStatus().holding, true);
  await sleep(30);
  assert.equal(spawnCount, 1, 'poll ticks must reuse the single held caffeinate');

  const startedAt = Date.now();
  const p1 = controller.stop();
  const p2 = controller.stop();
  await Promise.all([p1, p2]);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 100, `expected immediate stop for plain child stub, got ${elapsed}ms`);
  assert.equal(controller.getStatus().holding, false);
  assert.equal(controller.getStatus().caffeinatePid, null);
  assert.deepEqual(killed, [{ pid: 8800, signal: 'SIGTERM' }]);

  const spawnsAfterStop = spawnCount;
  const powerAfterStop = powerCalls;
  await sleep(30);
  assert.equal(spawnCount, spawnsAfterStop, 'timer must be cleared after stop');
  assert.equal(powerCalls, powerAfterStop, 'no further evaluations after stop');
  await controller.stop();
  assert.deepEqual(killed, [{ pid: 8800, signal: 'SIGTERM' }]);
});

test('stop waits up to 150ms for SIGTERM exit then falls back to SIGKILL', async () => {
  {
    const child = new EventEmitter();
    child.pid = 8811;
    child.exitCode = null;
    child.signalCode = null;
    const killed = [];
    const controller = createSmartAwakeController({
      platform: 'darwin',
      isRemote: false,
      loadSettings: () => ({ ...BASE_SETTINGS, smartAwakeGraceSec: 0 }),
      queryPower: async () => ({ source: 'AC', batteryPercent: 90 }),
      spawnCaffeinate: () => child,
      killPid: (pid, signal) => killed.push({ pid, signal }),
      now: () => 5000,
    });
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(controller.getStatus().caffeinatePid, 8811);
    const startedAt = Date.now();
    await controller.stop();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 130, `expected ~150ms SIGTERM wait, got ${elapsed}ms`);
    assert.ok(elapsed < 1000, `expected bounded SIGKILL fallback, got ${elapsed}ms`);
    assert.deepEqual(killed, [
      { pid: 8811, signal: 'SIGTERM' },
      { pid: 8811, signal: 'SIGKILL' },
    ]);
  }
  {
    const child = new EventEmitter();
    child.pid = 8822;
    child.exitCode = null;
    child.signalCode = null;
    const killed = [];
    const controller = createSmartAwakeController({
      platform: 'darwin',
      isRemote: false,
      loadSettings: () => ({ ...BASE_SETTINGS, smartAwakeGraceSec: 0 }),
      queryPower: async () => ({ source: 'AC', batteryPercent: 90 }),
      spawnCaffeinate: () => child,
      killPid: (pid, signal) => {
        killed.push({ pid, signal });
        if (signal === 'SIGTERM') {
          setImmediate(() => {
            child.exitCode = 0;
            child.signalCode = 'SIGTERM';
            child.emit('exit', 0, 'SIGTERM');
          });
        }
      },
      now: () => 5000,
    });
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    const startedAt = Date.now();
    await controller.stop();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 120, `expected fast exit-aware stop, got ${elapsed}ms`);
    assert.deepEqual(killed, [{ pid: 8822, signal: 'SIGTERM' }]);
  }
});

test('unexpected caffeinate exit/error clears held state and allows re-acquire', async () => {
  const child = new EventEmitter();
  child.pid = 9300;
  child.exitCode = null;
  child.signalCode = null;
  const controller = createSmartAwakeController({
    platform: 'darwin',
    isRemote: false,
    loadSettings: () => ({ ...BASE_SETTINGS, smartAwakeGraceSec: 0 }),
    queryPower: async () => ({ source: 'AC', batteryPercent: 90 }),
    spawnCaffeinate: () => child,
    killPid: () => {},
    now: () => 5000,
  });
  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  assert.equal(controller.getStatus().holding, true);
  assert.equal(controller.getStatus().caffeinatePid, 9300);

  child.exitCode = 1;
  child.emit('exit', 1, null);
  let status = controller.getStatus();
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
  assert.equal(status.state, 'idle');

  await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
  status = controller.getStatus();
  assert.equal(status.holding, true);
  assert.equal(status.caffeinatePid, 9300);
  assert.equal(status.state, 'holding');

  // 'error' events on the child must be handled without throwing
  child.exitCode = 1;
  child.emit('error', new Error('caffeinate crashed'));
  status = controller.getStatus();
  assert.equal(status.holding, false);
  assert.equal(status.caffeinatePid, null);
});

test('settings save and reset actions notify the Smart Awake monitor end-to-end', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'um-smart-awake-settings-'));
  try {
    const smartAwakeUrl = new URL('../backend/host/smart-awake.mjs', import.meta.url).href;
    const settingsUrl = new URL('../backend/api/settings.mjs', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import {
        getSmartAwakeStatus,
        notifySmartAwakeObservedConversations,
        startSmartAwakeMonitor,
        stopSmartAwake,
      } from ${JSON.stringify(smartAwakeUrl)};
      import {
        executeResetSettingsAction,
        executeSettingsAction,
      } from ${JSON.stringify(settingsUrl)};
      const spawned = [];
      const killed = [];
      let clock = 50000;
      const controller = startSmartAwakeMonitor({
        platform: 'darwin',
        isRemote: false,
        queryPower: async () => ({ source: 'AC', batteryPercent: 88 }),
        spawnCaffeinate: (bin, args) => {
          const child = { pid: 9100 + spawned.length };
          spawned.push({ child, bin, args });
          return child;
        },
        killPid: (pid, signal) => killed.push({ pid, signal }),
        now: () => clock,
        pollIntervalMs: 60000,
      });
      const saved = executeSettingsAction({
        smartAwakeEnabled: true,
        smartAwakeAcOnly: false,
        smartAwakeLowBatteryCutoffPct: 15,
        smartAwakeGraceSec: 0,
        smartAwakePauseOnWaitingUser: true,
      });
      assert.equal(saved.status, 200);
      const savedPayload = JSON.parse(saved.body);
      assert.equal(savedPayload.smartAwakeEnabled, true);
      assert.equal(savedPayload.smartAwakeLowBatteryCutoffPct, 15);
      // Preserved reset (remote / non-loopback) must keep all 5 Smart Awake keys intact
      const preservedReset = executeResetSettingsAction({ preserveSmartAwake: true });
      assert.equal(preservedReset.status, 200);
      const preservedPayload = JSON.parse(preservedReset.body);
      assert.equal(preservedPayload.smartAwakeEnabled, true);
      assert.equal(preservedPayload.smartAwakeLowBatteryCutoffPct, 15);
      assert.equal(preservedPayload.smartAwakeGraceSec, 0);
      await notifySmartAwakeObservedConversations([
        { cascadeId: 'a', mainActivity: { phase: 'thinking', actionKey: 'edit', waitingApproval: false } },
      ]);
      let status = getSmartAwakeStatus();
      assert.equal(status.state, 'holding');
      assert.equal(status.holding, true);
      assert.equal(status.caffeinatePid, 9100);
      assert.equal(status.lowBatteryCutoffPct, 15);
      assert.equal(status.graceSec, 0);
      assert.deepEqual(spawned[0].args, ['-i', '-w', String(process.pid)]);
      assert.equal(spawned[0].bin, '/usr/bin/caffeinate');
      const reset = executeResetSettingsAction();
      assert.equal(reset.status, 200);
      const resetPayload = JSON.parse(reset.body);
      assert.equal(resetPayload.smartAwakeEnabled, false);
      assert.equal(resetPayload.smartAwakeLowBatteryCutoffPct, 20);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await notifySmartAwakeObservedConversations([
        { cascadeId: 'a', mainActivity: { phase: 'thinking', actionKey: 'edit', waitingApproval: false } },
      ]);
      status = getSmartAwakeStatus();
      assert.equal(status.state, 'disabled');
      assert.equal(status.holding, false);
      assert.equal(status.caffeinatePid, null);
      assert.deepEqual(killed, [{ pid: 9100, signal: 'SIGTERM' }]);
      assert.equal(typeof controller.stop, 'function');
      await stopSmartAwake();
      console.log('smart-awake-settings-ok');
    `;
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        USAGE_MONITOR_DATA_DIR: dataDir,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
        ANTIGRAVITY_GEMINI_DIR: join(dataDir, '.gemini'),
        ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      },
      timeout: 20000,
    });
    assert.match(result.stdout, /smart-awake-settings-ok/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test(
  'macOS native smoke: caffeinate -i holds system idle sleep (not display sleep) and exits cleanly on stop',
  { skip: process.platform !== 'darwin' },
  async () => {
    const controller = createSmartAwakeController({
      platform: 'darwin',
      isRemote: false,
      loadSettings: () => ({
        smartAwakeEnabled: true,
        smartAwakeAcOnly: false,
        smartAwakeLowBatteryCutoffPct: 10,
        smartAwakeGraceSec: 0,
        smartAwakePauseOnWaitingUser: true,
      }),
      pollIntervalMs: 60000,
    });
    let pid = null;
    try {
      await controller.notifyObservedConversations([
        { cascadeId: 'live-smoke', mainActivity: { phase: 'thinking', actionKey: 'edit', waitingApproval: false } },
      ]);
      const status = controller.getStatus();
      assert.equal(status.state, 'holding');
      assert.equal(status.holding, true);
      assert.equal(typeof status.caffeinatePid, 'number');
      assert.ok(status.caffeinatePid > 0);
      assert.ok(['AC', 'Battery'].includes(status.powerSource));
      assert.ok(status.batteryPercent === null || typeof status.batteryPercent === 'number');
      pid = status.caffeinatePid;

      let assertionsText = '';
      for (let attempt = 0; attempt < 20; attempt += 1) {
        assertionsText = execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { encoding: 'utf8' });
        if (assertionsText.includes(`pid ${pid}(caffeinate)`)) break;
        await sleep(100);
      }
      const ownedLines = assertionsText
        .split('\n')
        .filter((line) => line.includes(`pid ${pid}(caffeinate)`));
      assert.ok(ownedLines.length > 0, `expected caffeinate pid ${pid} in pmset -g assertions`);
      assert.ok(
        ownedLines.some((line) => line.includes('PreventUserIdleSystemSleep')),
        'caffeinate -i must hold PreventUserIdleSystemSleep'
      );
      assert.ok(
        ownedLines.every((line) => !line.includes('PreventUserIdleDisplaySleep')),
        'caffeinate -i must never hold PreventUserIdleDisplaySleep (display sleep stays allowed)'
      );
    } finally {
      const startedAt = Date.now();
      await controller.stop();
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 1000, `expected clean fast stop, got ${elapsed}ms`);
    }
    const after = controller.getStatus();
    assert.equal(after.holding, false);
    assert.equal(after.caffeinatePid, null);
    assert.equal(after.state, 'idle');
    if (pid) {
      const afterAssertions = execFileSync('/usr/bin/pmset', ['-g', 'assertions'], {
        encoding: 'utf8',
      });
      assert.equal(afterAssertions.includes(`pid ${pid}(caffeinate)`), false);
    }
  }
);

test('parsePmsetHostPreventSleep detects Antigravity display sleep assertions without false positives', () => {
  const withAntigravityConflict = [
    'Assertion status system-wide:',
    '   PreventUserIdleDisplaySleep    1',
    'Listed by owning process:',
    '   pid 6696(Antigravity): [0x000035ef00058f42] 00:00:48 NoDisplaySleepAssertion named: "Electron"',
    '   pid 353(powerd): [0x000000190001800c] 04:15:56 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"',
  ].join('\n');
  assert.equal(parsePmsetHostPreventSleep(withAntigravityConflict), true);

  const withIdeConflict =
    '   pid 9120(Antigravity IDE): [0x0001] 00:05:10 PreventUserIdleDisplaySleep named: "Electron"\n';
  assert.equal(parsePmsetHostPreventSleep(withIdeConflict), true);

  const withNestedParenHelper =
    '   pid 9121(Antigravity Helper (Renderer)): [0x0002] 00:01:02 NoDisplaySleepAssertion named: "Electron"\n';
  assert.equal(parsePmsetHostPreventSleep(withNestedParenHelper), true);

  const falsePositiveInNamed =
    '   pid 9122(Antigravity): [0x0003] 00:01:02 UserIsActive named: "NoDisplaySleepAssertion"\n';
  assert.equal(parsePmsetHostPreventSleep(falsePositiveInNamed), false);

  const withoutConflict = [
    'Listed by owning process:',
    '   pid 23475(caffeinate): [0x0000188b00018bd7] 00:00:39 PreventUserIdleSystemSleep named: "caffeinate command-line tool"',
    '   pid 410(WindowServer): [0x0000001b00098060] 00:00:01 UserIsActive named: "com.apple.iohideventsystem"',
    '   pid 9999(VLC): [0x00001] 00:02:00 NoDisplaySleepAssertion named: "Video Playback"',
  ].join('\n');
  assert.equal(parsePmsetHostPreventSleep(withoutConflict), false);
  assert.equal(parsePmsetHostPreventSleep(''), false);
  assert.equal(parsePmsetHostPreventSleep(null), false);
});

test('createSmartAwakeController surfaces hostPreventSleepActive and resets it when disabled', async () => {
  let hostConflict = true;
  let nowMs = 1000;
  let enabled = true;
  const controller = createSmartAwakeController({
    platform: 'darwin',
    isRemote: false,
    now: () => nowMs,
    loadSettings: () => ({
      smartAwakeEnabled: enabled,
      smartAwakeAcOnly: false,
      smartAwakeLowBatteryCutoffPct: 20,
      smartAwakeGraceSec: 30,
      smartAwakePauseOnWaitingUser: true,
    }),
    queryPower: () => ({ source: 'AC', batteryPercent: 90 }),
    queryHostPreventSleep: () => hostConflict,
    spawnCaffeinate: () => {
      const child = new EventEmitter();
      child.pid = 7777;
      child.kill = () => true;
      return child;
    },
    powerCacheTtlMs: 5000,
    pollIntervalMs: 60000,
  });

  try {
    await controller.evaluate({ forcePower: true });
    assert.equal(controller.getStatus().hostPreventSleepActive, true);

    hostConflict = false;
    nowMs += 6000;
    await controller.evaluate();
    assert.equal(controller.getStatus().hostPreventSleepActive, false);

    hostConflict = true;
    nowMs += 6000;
    await controller.evaluate();
    assert.equal(controller.getStatus().hostPreventSleepActive, true);

    enabled = false;
    await controller.notifySettingsChanged({ smartAwakeEnabled: false });
    assert.equal(controller.getStatus().hostPreventSleepActive, false);
  } finally {
    await controller.stop();
  }
});

test('Windows power parser, app_storage conflict parser, and win32 controller hold/release work cleanly', async () => {
  assert.deepEqual(
    parseWindowsPowerStatusOutput('{"line":"Online","charge":"High, Charging","pct":0.95}'),
    { source: 'AC', batteryPercent: 95 }
  );
  assert.deepEqual(
    parseWindowsPowerStatusOutput('{"line":"Offline","charge":"Low","pct":0.18}'),
    { source: 'Battery', batteryPercent: 18 }
  );
  assert.deepEqual(
    parseWindowsPowerStatusOutput('{"line":"Online","charge":"NoSystemBattery","pct":255}'),
    { source: 'AC', batteryPercent: null }
  );
  assert.deepEqual(
    parseWindowsPowerStatusOutput('{"line":"Unknown","charge":"NoSystemBattery","pct":1}'),
    { source: 'AC', batteryPercent: null }
  );
  assert.deepEqual(parseWindowsPowerStatusOutput('not-json'), { source: 'unknown', batteryPercent: null });

  assert.equal(parseAntigravityKeepAwakeFlag('{"keepComputerAwake":"true"}'), true);
  assert.equal(parseAntigravityKeepAwakeFlag('{"keepComputerAwake":true}'), true);
  assert.equal(parseAntigravityKeepAwakeFlag('{"keepComputerAwake":"false"}'), false);
  assert.equal(parseAntigravityKeepAwakeFlag('invalid'), false);

  let stdinEnded = 0;
  let spawnCount = 0;
  const controller = createSmartAwakeController({
    platform: 'win32',
    isRemote: false,
    loadSettings: () => ({ ...BASE_SETTINGS, smartAwakeGraceSec: 0 }),
    queryPower: () => ({ source: 'AC', batteryPercent: null }),
    queryHostPreventSleep: () => true,
    spawnHoldProcess: (bin, args) => {
      spawnCount += 1;
      assert.match(bin, /powershell\.exe$/i);
      assert.ok(args.includes('-Mode') && args.includes('hold'));
      const child = new EventEmitter();
      child.pid = 8100 + spawnCount;
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = {
        end() {
          stdinEnded += 1;
          child.exitCode = 0;
          child.emit('exit', 0, null);
        },
      };
      child.kill = () => true;
      return child;
    },
    pollIntervalMs: 60000,
  });

  try {
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    const st = controller.getStatus();
    assert.equal(st.supported, true);
    assert.equal(st.platform, 'win32');
    assert.equal(st.holding, true);
    assert.equal(st.state, 'holding');
    assert.equal(st.holdPid, 8101);
    assert.equal(st.caffeinatePid, null);
    assert.equal(st.hostPreventSleepActive, true);
    await controller.notifyObservedConversations([]);
    assert.equal(stdinEnded, 1);
    assert.equal(controller.getStatus().holding, false);
    assert.equal(controller.getStatus().holdPid, null);
  } finally {
    await controller.stop();
  }
});

test('P1/P2 regressions: subagent waiting, cloud filter, stale probe expiry, AC-only unknown, settings race, and lease coordination', async () => {
  const clsSubWait = classifyRunningConversationsForSmartAwake([
    {
      cascadeId: 'c-sub-wait',
      isMainRunning: false,
      mainActivity: { phase: 'waiting', actionKey: 'waiting_subagent', waitingApproval: false },
      subagents: [
        { isRunning: true, liveActivity: { phase: 'waiting', actionKey: 'command', waitingApproval: true } },
      ],
    },
  ]);
  assert.deepEqual(clsSubWait, { runningCount: 1, activeWorkCount: 0, waitingHumanCount: 1 });

  const clsCloud = classifyRunningConversationsForSmartAwake([
    { cascadeId: 'cloud-1', isCloud: true, isMainRunning: true, mainActivity: { phase: 'thinking' } },
  ]);
  assert.deepEqual(clsCloud, { runningCount: 0, activeWorkCount: 0, waitingHumanCount: 0 });

  {
    let clock = 10000;
    const { controller, state } = makeHarness({
      settings: { smartAwakeGraceSec: 10 },
      probeStaleMs: 5000,
      observationMaxStaleMs: 12000,
      probeActivity: async () => {
        throw new Error('probe down');
      },
    });
    state.clock = clock;
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(controller.getStatus().state, 'holding');
    state.clock = 18000;
    await controller.tick();
    assert.equal(controller.getStatus().state, 'holding');
    state.clock = 24000;
    await controller.tick();
    assert.equal(controller.getStatus().state, 'grace');
    state.clock = 30000;
    await controller.tick();
    assert.equal(controller.getStatus().holding, false);
    assert.equal(controller.getStatus().state, 'idle');
    await controller.stop();
  }

  {
    let releaseProbe = null;
    const { controller, state } = makeHarness({
      probeStaleMs: 0,
      probeActivity: () => new Promise((resolve) => { releaseProbe = resolve; }),
    });
    const tickPromise = controller.tick();
    assert.equal(typeof releaseProbe, 'function');
    state.settings = { ...state.settings, smartAwakeEnabled: false };
    await controller.notifySettingsChanged(state.settings);
    releaseProbe([ACTIVE_CONVERSATION]);
    await tickPromise;
    assert.equal(controller.getStatus().state, 'disabled');
    assert.equal(controller.getStatus().holding, false);
    assert.equal(state.spawned.length, 0);
    await controller.stop();
  }

  {
    const { controller, state } = makeHarness({
      settings: { smartAwakeAcOnly: true, smartAwakeGraceSec: 0 },
      power: { source: 'unknown', batteryPercent: null },
    });
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(controller.getStatus().state, 'ac_only_blocked');
    assert.equal(controller.getStatus().holding, false);
    assert.equal(state.spawned.length, 0);
    await controller.stop();
  }

  const leaseDir = mkdtempSync(join(tmpdir(), 'smart-awake-lease-'));
  try {
    const leaseFilePath = join(leaseDir, 'lease.json');
    const a = makeHarness({ leaseFilePath, isPidAlive: () => true });
    const b = makeHarness({ leaseFilePath, isPidAlive: () => true });
    await a.controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(a.controller.getStatus().holding, true);
    assert.equal(a.state.spawned.length, 1);

    await b.controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(b.controller.getStatus().holding, false);
    assert.equal(b.controller.getStatus().reason, 'delegated_to_peer');
    assert.equal(b.state.spawned.length, 0);

    await a.controller.stop();
    // Active lockfile held by a live peer must fail closed (never double-spawn)
    writeFileSync(`${leaseFilePath}.lock`, JSON.stringify({ pid: process.pid, atMs: b.state.clock }));
    await b.controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(b.controller.getStatus().holding, false);
    assert.equal(b.controller.getStatus().reason, 'delegated_to_peer');
    assert.equal(b.state.spawned.length, 0);
    rmSync(`${leaseFilePath}.lock`, { force: true });

    await b.controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(b.controller.getStatus().holding, true);
    assert.equal(b.state.spawned.length, 1);
    await b.controller.stop();
  } finally {
    rmSync(leaseDir, { recursive: true, force: true });
  }

  // Windows READY handshake: failed startup does not mark holding and backs off; READY enters holding
  {
    let mode = 'fail';
    let spawns = 0;
    let clockWin = 10000;
    const controller = createSmartAwakeController({
      platform: 'win32',
      isRemote: false,
      loadSettings: () => ({ ...BASE_SETTINGS, smartAwakeGraceSec: 0 }),
      queryPower: async () => ({ source: 'AC', batteryPercent: 95 }),
      queryHostPreventSleep: () => false,
      winReadyTimeoutMs: 120,
      holdSpawnRetryCooldownMs: 5000,
      now: () => clockWin,
      spawnHoldProcess: () => {
        spawns += 1;
        const child = new EventEmitter();
        child.pid = 8800 + spawns;
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new EventEmitter();
        child.stdout.resume = () => {};
        child.stdin = { end: () => { child.exitCode = 0; child.emit('exit', 0, null); } };
        child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null); };
        if (mode === 'fail') {
          setTimeout(() => { child.exitCode = 1; child.emit('exit', 1, null); }, 10);
        } else {
          setTimeout(() => { child.stdout.emit('data', Buffer.from('READY\r\n')); }, 10);
        }
        return child;
      },
    });
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(controller.getStatus().holding, false);
    assert.equal(controller.getStatus().reason, 'hold_failed');
    assert.equal(spawns, 1);
    // Cooldown prevents immediate respawn loop
    clockWin = 11000;
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(spawns, 1);
    // After cooldown expires, READY handshake succeeds
    mode = 'ready';
    clockWin = 16000;
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(controller.getStatus().holding, true);
    assert.equal(controller.getStatus().state, 'holding');
    assert.equal(controller.getStatus().holdPid, 8802);
    await controller.stop();
  }

  // Disabled controller synced via observedSettings (cross-process enable) wakes up cleanly
  {
    const { controller, state } = makeHarness({
      settings: { smartAwakeEnabled: false, smartAwakeGraceSec: 0 },
    });
    assert.equal(controller.getStatus().state, 'disabled');
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
    assert.equal(controller.getStatus().state, 'disabled');
    assert.equal(state.spawned.length, 0);
    state.settings = { ...state.settings, smartAwakeEnabled: true };
    await controller.notifyObservedConversations([ACTIVE_CONVERSATION], state.settings);
    assert.equal(controller.getStatus().state, 'holding');
    assert.equal(controller.getStatus().holding, true);
    assert.equal(state.spawned.length, 1);
    await controller.stop();
  }

  const remoteSnap = getRemoteUnsupportedSmartAwakeStatus();
  assert.equal(remoteSnap.supported, false);
  assert.equal(remoteSnap.state, 'unsupported');
  assert.equal(remoteSnap.reason, 'remote_endpoint');
});

test(
  'Windows native smoke: SetThreadExecutionState helper completes READY handshake, reads PowerStatus, and exits cleanly on stop',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const controller = createSmartAwakeController({
      platform: 'win32',
      isRemote: false,
      loadSettings: () => ({
        smartAwakeEnabled: true,
        smartAwakeAcOnly: false,
        smartAwakeLowBatteryCutoffPct: 5,
        smartAwakeGraceSec: 0,
        smartAwakePauseOnWaitingUser: true,
      }),
      pollIntervalMs: 60000,
    });
    let pid = null;
    try {
      await controller.notifyObservedConversations([ACTIVE_CONVERSATION]);
      const st = controller.getStatus();
      assert.equal(st.supported, true);
      assert.equal(st.platform, 'win32');
      if (st.powerSource === 'unknown' && st.reason === 'hold_failed') {
        t.skip('Windows PowerShell execution restricted by host policy');
        return;
      }
      assert.ok(st.powerSource === 'AC' || st.powerSource === 'Battery', `expected AC/Battery, got ${st.powerSource}`);
      assert.ok(st.batteryPercent === null || typeof st.batteryPercent === 'number');
      if (st.state !== 'battery_cutoff') {
        assert.equal(st.state, 'holding');
        assert.equal(st.holding, true);
        assert.equal(typeof st.holdPid, 'number');
        assert.ok(st.holdPid > 0);
        pid = st.holdPid;
      }
    } finally {
      const t0 = Date.now();
      await controller.stop();
      assert.ok(Date.now() - t0 < 2000, 'Windows stop must finish promptly');
    }
    assert.equal(controller.getStatus().holding, false);
    assert.equal(controller.getStatus().holdPid, null);
    if (pid) {
      await sleep(150);
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `Windows hold helper PID ${pid} must exit cleanly on stop`);
    }
  }
);
