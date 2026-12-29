/**
 * @fileoverview macOS Smart Awake 引擎（`caffeinate -i` 活动托管 + 低电量熔断 + 仅交流电 + 宽限期）。
 *
 * 仅在 macOS 本机（非 Remote SSH / WSL 远端宿主）启用；其余平台绝不调用 `caffeinate` 或 `pmset`。
 * 模块本身零顶层副作用、无 `import.meta`、无动态 `import()`，可被任意平台的原生 ESM 直接加载。
 */

import { execFile, spawn } from 'node:child_process';
import { detectRemoteHostEnvironment } from '../core/environment.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
  DEFAULT_SMART_AWAKE_AC_ONLY,
  DEFAULT_SMART_AWAKE_ENABLED,
  DEFAULT_SMART_AWAKE_GRACE_SEC,
  DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT,
  DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER,
  SMART_AWAKE_BATTERY_RESUME_HYSTERESIS_PCT,
  normalizeSmartAwakeAcOnly,
  normalizeSmartAwakeEnabled,
  normalizeSmartAwakeGraceSec,
  normalizeSmartAwakeLowBatteryCutoffPct,
  normalizeSmartAwakePauseOnWaitingUser,
} from '../../shared/settings-normalization.mjs';

const SMART_AWAKE_CAFFEINATE_BIN = '/usr/bin/caffeinate';
const SMART_AWAKE_PMSET_BIN = '/usr/bin/pmset';
const SMART_AWAKE_DEFAULT_POLL_INTERVAL_MS = 3000;
const SMART_AWAKE_DEFAULT_PROBE_STALE_MS = 12000;
const SMART_AWAKE_DEFAULT_POWER_CACHE_TTL_MS = 3000;
const SMART_AWAKE_POWER_TIMEOUT_MS = 2000;
const SMART_AWAKE_STOP_WAIT_MS = 150;
const SMART_AWAKE_HUMAN_WAIT_ACTION_KEYS = new Set(['ask_question', 'ask_user', 'notify_user']);

/**
 * 判断某个实时活动对象是否处于“等待人类操作”（审批确认 / `ask_question` 等明确面向用户的提问）。
 * 使用正向白名单，确保 `swarm_wait`、`swarm_waiting`、`waiting_swarm`、`waiting_subagent`、
 * `waiting_response` 等非人类等待状态仍被视为活跃工作，避免在长自主蜂群任务中提前释放 `caffeinate`。
 *
 * @param {any} activity
 * @returns {boolean}
 */
function isSmartAwakeHumanWaitActivity(activity) {
  if (!activity || typeof activity !== 'object') return false;
  if (activity.waitingApproval === true) return true;
  if (activity.phase !== 'waiting') return false;
  const actionKey = typeof activity.actionKey === 'string' ? activity.actionKey.trim() : '';
  return SMART_AWAKE_HUMAN_WAIT_ACTION_KEYS.has(actionKey);
}

/**
 * 分类当前运行中的会话列表，识别真正推进中的工作与仅在等待人类确认的会话。
 *
 * @param {unknown} runningConversations
 * @returns {{ runningCount: number, activeWorkCount: number, waitingHumanCount: number }}
 */
export function classifyRunningConversationsForSmartAwake(runningConversations) {
  const list = Array.isArray(runningConversations) ? runningConversations : [];
  let runningCount = 0;
  let activeWorkCount = 0;
  let waitingHumanCount = 0;
  for (const rawConv of list) {
    runningCount += 1;
    const conv = rawConv && typeof rawConv === 'object' ? rawConv : {};
    const mainActive = !isSmartAwakeHumanWaitActivity(conv.mainActivity);
    let subActive = false;
    if (!mainActive && Array.isArray(conv.subagents)) {
      for (const sub of conv.subagents) {
        if (!sub || !sub.isRunning) continue;
        if (!isSmartAwakeHumanWaitActivity(sub.liveActivity)) {
          subActive = true;
          break;
        }
      }
    }
    if (mainActive || subActive) {
      activeWorkCount += 1;
    } else {
      waitingHumanCount += 1;
    }
  }
  return { runningCount, activeWorkCount, waitingHumanCount };
}

/**
 * 解析 `/usr/bin/pmset -g batt` 输出为电源来源与电池百分比。
 *
 * @param {unknown} stdout
 * @returns {{ source: 'AC'|'Battery'|'unknown', batteryPercent: number|null }}
 */
export function parsePmsetBattOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : String(stdout ?? '');
  let source = 'unknown';
  let batteryPercent = null;
  if (!text.trim()) return { source, batteryPercent };
  const drawingMatch =
    /Now drawing from\s+['"]([^'"]+)['"]/i.exec(text) ||
    /Now drawing from\s+([^\r\n]+)/i.exec(text);
  if (drawingMatch) {
    const label = String(drawingMatch[1] || '').trim().toLowerCase();
    if (/\bac\b|\bac power\b/.test(label)) source = 'AC';
    else if (/battery/.test(label)) source = 'Battery';
  } else if (/\bac power\b/i.test(text)) {
    source = 'AC';
  } else if (/\bbattery power\b/i.test(text)) {
    source = 'Battery';
  }
  const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(text);
  if (pctMatch) {
    const num = Number(pctMatch[1]);
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
      batteryPercent = Math.round(num);
    }
  }
  return { source, batteryPercent };
}

function safeLoadSmartAwakeSettings(loadSettingsFn) {
  try {
    const loaded = loadSettingsFn();
    return loaded && typeof loaded === 'object' ? loaded : {};
  } catch {
    return {};
  }
}

function resolveSmartAwakeSettingsValues(rawSettings) {
  const s = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  return {
    enabled: normalizeSmartAwakeEnabled(s.smartAwakeEnabled),
    acOnly: normalizeSmartAwakeAcOnly(s.smartAwakeAcOnly),
    lowBatteryCutoffPct: normalizeSmartAwakeLowBatteryCutoffPct(s.smartAwakeLowBatteryCutoffPct),
    graceSec: normalizeSmartAwakeGraceSec(s.smartAwakeGraceSec),
    pauseOnWaitingUser: normalizeSmartAwakePauseOnWaitingUser(s.smartAwakePauseOnWaitingUser),
  };
}

function normalizeSmartAwakePowerReading(raw) {
  if (typeof raw === 'string') return parsePmsetBattOutput(raw);
  if (!raw || typeof raw !== 'object') return { source: 'unknown', batteryPercent: null };
  const rawSource = raw.source ?? raw.powerSource;
  let source = 'unknown';
  if (typeof rawSource === 'string') {
    const lower = rawSource.trim().toLowerCase();
    if (lower === 'ac' || lower === 'ac power' || lower === 'ac_power') source = 'AC';
    else if (lower === 'battery' || lower === 'battery power' || lower === 'battery_power') {
      source = 'Battery';
    }
  }
  const rawPct = raw.batteryPercent ?? raw.batteryPct ?? raw.percent;
  let batteryPercent = null;
  if (rawPct !== null && rawPct !== undefined && rawPct !== '') {
    const num = Number(rawPct);
    if (Number.isFinite(num) && num >= 0 && num <= 100) batteryPercent = Math.round(num);
  }
  return { source, batteryPercent };
}

/**
 * 解析 `/usr/bin/pmset -g assertions` 输出，判断 Antigravity 宿主自身是否持有
 * 阻止显示器休眠的断言（`NoDisplaySleepAssertion` / `PreventUserIdleDisplaySleep`）。
 *
 * @param {unknown} stdout
 * @returns {boolean}
 */
export function parsePmsetHostPreventSleep(stdout) {
  const text = typeof stdout === 'string' ? stdout : String(stdout ?? '');
  if (!text.trim()) return false;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (
      /\bpid\s+\d+\([^)]*antigravity[^)]*\):/i.test(line) &&
      /\b(NoDisplaySleepAssertion|PreventUserIdleDisplaySleep)\b/.test(line)
    ) {
      return true;
    }
  }
  return false;
}

function defaultSmartAwakeQueryHostPreventSleep() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(Boolean(value));
    };
    try {
      execFile(
        SMART_AWAKE_PMSET_BIN,
        ['-g', 'assertions'],
        { timeout: SMART_AWAKE_POWER_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => {
          if (error) {
            finish(false);
            return;
          }
          finish(parsePmsetHostPreventSleep(stdout));
        }
      );
    } catch {
      finish(false);
    }
  });
}

function defaultSmartAwakeQueryPower() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(
        SMART_AWAKE_PMSET_BIN,
        ['-g', 'batt'],
        { timeout: SMART_AWAKE_POWER_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => {
          if (error) {
            finish({ source: 'unknown', batteryPercent: null });
            return;
          }
          finish(parsePmsetBattOutput(stdout));
        }
      );
    } catch {
      finish({ source: 'unknown', batteryPercent: null });
    }
  });
}

function smartAwakeCaffeinateArgs() {
  // 仅使用 `-i`（阻止空闲系统睡眠），绝不使用 `-d`（允许显示器正常休眠）。
  return ['-i', '-w', String(process.pid)];
}

function defaultSmartAwakeSpawnCaffeinate(
  command = SMART_AWAKE_CAFFEINATE_BIN,
  args = smartAwakeCaffeinateArgs()
) {
  return spawn(command, args, {
    stdio: 'ignore',
    windowsHide: true,
  });
}

function createSmartAwakeDefaultSnapshot() {
  const platform = typeof process !== 'undefined' ? process.platform : 'unknown';
  const isRemote =
    platform === 'darwin' ? Boolean(detectRemoteHostEnvironment()?.isRemoteHost) : false;
  const supported = platform === 'darwin' && !isRemote;
  const settings = resolveSmartAwakeSettingsValues(
    safeLoadSmartAwakeSettings(() => loadSettings())
  );
  let state = 'idle';
  let reason = 'idle';
  if (!supported) {
    state = 'unsupported';
    reason = 'unsupported';
  } else if (!settings.enabled) {
    state = 'disabled';
    reason = 'disabled';
  }
  return {
    supported,
    platform,
    enabled: settings.enabled,
    holding: false,
    state,
    reason,
    acOnly: settings.acOnly,
    lowBatteryCutoffPct: settings.lowBatteryCutoffPct,
    graceSec: settings.graceSec,
    graceRemainingSec: 0,
    pauseOnWaitingUser: settings.pauseOnWaitingUser,
    runningCount: 0,
    activeWorkCount: 0,
    waitingHumanCount: 0,
    powerSource: 'unknown',
    batteryPercent: null,
    batteryCutoffActive: false,
    hostPreventSleepActive: false,
    caffeinatePid: null,
    updatedAtMs: 0,
  };
}

/**
 * 创建可注入依赖的 Smart Awake 控制器（便于确定性单元测试）。
 *
 * @param {{
 *   platform?: string,
 *   isRemote?: boolean,
 *   loadSettings?: () => any,
 *   queryPower?: () => any,
 *   queryHostPreventSleep?: () => any,
 *   spawnCaffeinate?: () => any,
 *   killPid?: (pid: number|null, signal: string) => void,
 *   now?: () => number,
 *   probeActivity?: () => any,
 *   pollIntervalMs?: number,
 *   probeStaleMs?: number,
 *   powerCacheTtlMs?: number,
 * }} [deps]
 */
export function createSmartAwakeController(deps = {}) {
  const depOptions = deps && typeof deps === 'object' ? deps : {};
  const platform =
    typeof depOptions.platform === 'string' && depOptions.platform
      ? depOptions.platform
      : typeof process !== 'undefined'
        ? process.platform
        : 'unknown';
  const isRemote =
    typeof depOptions.isRemote === 'boolean'
      ? depOptions.isRemote
      : platform === 'darwin'
        ? Boolean(detectRemoteHostEnvironment()?.isRemoteHost)
        : false;
  const supported = platform === 'darwin' && !isRemote;
  const nowFn = typeof depOptions.now === 'function' ? depOptions.now : () => Date.now();
  const loadSettingsFn =
    typeof depOptions.loadSettings === 'function' ? depOptions.loadSettings : () => loadSettings();
  const queryPowerFn =
    typeof depOptions.queryPower === 'function'
      ? depOptions.queryPower
      : defaultSmartAwakeQueryPower;
  const queryHostPreventSleepFn =
    typeof depOptions.queryHostPreventSleep === 'function'
      ? depOptions.queryHostPreventSleep
      : typeof depOptions.queryPower === 'function'
        ? () => false
        : defaultSmartAwakeQueryHostPreventSleep;
  const spawnCaffeinateFn =
    typeof depOptions.spawnCaffeinate === 'function'
      ? depOptions.spawnCaffeinate
      : defaultSmartAwakeSpawnCaffeinate;
  const killPidFn = typeof depOptions.killPid === 'function' ? depOptions.killPid : null;
  const rawPollInterval = Number(depOptions.pollIntervalMs);
  const pollIntervalMs =
    Number.isFinite(rawPollInterval) && rawPollInterval > 0
      ? Math.max(1, rawPollInterval)
      : SMART_AWAKE_DEFAULT_POLL_INTERVAL_MS;
  const rawProbeStale = Number(depOptions.probeStaleMs);
  const probeStaleMs =
    Number.isFinite(rawProbeStale) && rawProbeStale >= 0
      ? rawProbeStale
      : SMART_AWAKE_DEFAULT_PROBE_STALE_MS;
  const rawPowerTtl = Number(depOptions.powerCacheTtlMs);
  const powerCacheTtlMs =
    Number.isFinite(rawPowerTtl) && rawPowerTtl >= 0
      ? rawPowerTtl
      : SMART_AWAKE_DEFAULT_POWER_CACHE_TTL_MS;
  let probeActivityFn =
    typeof depOptions.probeActivity === 'function' ? depOptions.probeActivity : null;

  let lastSettings = resolveSmartAwakeSettingsValues(safeLoadSmartAwakeSettings(loadSettingsFn));
  let state = !supported ? 'unsupported' : lastSettings.enabled ? 'idle' : 'disabled';
  let reason = state;
  let holding = false;
  let caffeinateChild = null;
  let caffeinatePid = null;
  let lastActiveAtMs = 0;
  let graceRemainingSec = 0;
  let runningCount = 0;
  let activeWorkCount = 0;
  let waitingHumanCount = 0;
  let lastObservedAtMs = 0;
  let powerCache = null;
  let powerSource = 'unknown';
  let batteryPercent = null;
  let batteryCutoffActive = false;
  let hostPreventSleepActive = false;
  let updatedAtMs = nowFn();
  let pollTimer = null;
  let stopped = false;
  let probing = false;
  let evalPromise = null;
  let evalQueued = false;
  let queuedSettingsOverride = null;
  let queuedForcePower = false;
  let stopPromise = null;

  function getStatus() {
    return {
      supported,
      platform,
      enabled: lastSettings.enabled,
      holding,
      state,
      reason,
      acOnly: lastSettings.acOnly,
      lowBatteryCutoffPct: lastSettings.lowBatteryCutoffPct,
      graceSec: lastSettings.graceSec,
      graceRemainingSec,
      pauseOnWaitingUser: lastSettings.pauseOnWaitingUser,
      runningCount,
      activeWorkCount,
      waitingHumanCount,
      powerSource,
      batteryPercent,
      batteryCutoffActive,
      hostPreventSleepActive,
      caffeinatePid,
      updatedAtMs,
    };
  }

  function applyObservedConversations(runningConversations) {
    const classified = classifyRunningConversationsForSmartAwake(runningConversations);
    runningCount = classified.runningCount;
    activeWorkCount = classified.activeWorkCount;
    waitingHumanCount = classified.waitingHumanCount;
    lastObservedAtMs = nowFn();
    updatedAtMs = lastObservedAtMs;
    return classified;
  }

  function attachCaffeinateLifecycle(child) {
    if (!child || (typeof child.once !== 'function' && typeof child.on !== 'function')) return;
    const onGone = () => {
      if (caffeinateChild !== child) return;
      caffeinateChild = null;
      caffeinatePid = null;
      holding = false;
      if (!stopped && (state === 'holding' || state === 'grace')) {
        state = 'idle';
        reason = 'idle';
        graceRemainingSec = 0;
        updatedAtMs = nowFn();
      }
    };
    try {
      if (typeof child.once === 'function') {
        child.once('exit', onGone);
        child.once('error', onGone);
      } else {
        child.on('exit', onGone);
        child.on('error', onGone);
      }
    } catch {
      // 忽略测试桩事件接口差异
    }
  }

  function ensureCaffeinate() {
    if (caffeinateChild || caffeinatePid !== null) return true;
    let spawned;
    let threw = false;
    try {
      spawned = spawnCaffeinateFn(SMART_AWAKE_CAFFEINATE_BIN, smartAwakeCaffeinateArgs());
    } catch {
      threw = true;
    }
    if (threw) {
      caffeinateChild = null;
      caffeinatePid = null;
      holding = false;
      return false;
    }
    const child = spawned && typeof spawned === 'object' ? spawned : null;
    const rawPid = child ? child.pid : typeof spawned === 'number' ? spawned : null;
    const pidNum = Number(rawPid);
    const pid = Number.isFinite(pidNum) && pidNum > 0 ? Math.trunc(pidNum) : null;
    caffeinateChild = child;
    caffeinatePid = pid;
    holding = true;
    attachCaffeinateLifecycle(child);
    return true;
  }

  function sendCaffeinateSignal(child, pid, signal) {
    if (killPidFn) {
      try {
        killPidFn(pid, signal);
      } catch {
        // 忽略注入终止器异常
      }
      return;
    }
    if (child && typeof child.kill === 'function') {
      try {
        child.kill(signal);
        return;
      } catch {
        // 回退到 process.kill
      }
    }
    if (typeof pid === 'number' && pid > 0) {
      try {
        process.kill(pid, signal);
      } catch {
        // 进程已退出
      }
    }
  }

  function waitForCaffeinateExit(child, timeoutMs) {
    if (!child || typeof child.once !== 'function') return Promise.resolve(true);
    if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve(true);
    if (child.signalCode !== null && child.signalCode !== undefined) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (exited) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.removeListener?.('exit', onExit);
        } catch {
          // 忽略
        }
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      try {
        child.once('exit', onExit);
      } catch {
        finish(true);
      }
    });
  }

  async function terminateCaffeinateChild(child, pid) {
    const alreadyExited = Boolean(
      child &&
        ((child.exitCode !== null && child.exitCode !== undefined) ||
          (child.signalCode !== null && child.signalCode !== undefined))
    );
    if (alreadyExited) return;
    const waitable = Boolean(
      child &&
        typeof child.once === 'function' &&
        child.exitCode === null &&
        child.signalCode === null
    );
    sendCaffeinateSignal(child, pid, 'SIGTERM');
    if (!waitable) return;
    const exited = await waitForCaffeinateExit(child, SMART_AWAKE_STOP_WAIT_MS);
    if (!exited) {
      sendCaffeinateSignal(child, pid, 'SIGKILL');
    }
  }

  async function releaseCaffeinate() {
    const child = caffeinateChild;
    const pid = caffeinatePid;
    caffeinateChild = null;
    caffeinatePid = null;
    holding = false;
    if (!child && pid === null) return;
    await terminateCaffeinateChild(child, pid);
  }

  async function runEvaluate({ settingsOverride = null, forcePower = false } = {}) {
    if (stopped) return getStatus();
    const rawSettings =
      settingsOverride && typeof settingsOverride === 'object'
        ? settingsOverride
        : safeLoadSmartAwakeSettings(loadSettingsFn);
    const settings = resolveSmartAwakeSettingsValues(rawSettings);
    lastSettings = settings;

    if (!supported) {
      await releaseCaffeinate();
      lastActiveAtMs = 0;
      graceRemainingSec = 0;
      hostPreventSleepActive = false;
      state = 'unsupported';
      reason = 'unsupported';
      updatedAtMs = nowFn();
      return getStatus();
    }

    if (!settings.enabled) {
      await releaseCaffeinate();
      lastActiveAtMs = 0;
      graceRemainingSec = 0;
      hostPreventSleepActive = false;
      state = 'disabled';
      reason = 'disabled';
      updatedAtMs = nowFn();
      return getStatus();
    }

    let nowMs = nowFn();
    let reading;
    let detectedHostPreventSleep = hostPreventSleepActive;
    const ageMs = powerCache ? nowMs - powerCache.atMs : -1;
    if (!forcePower && powerCache && ageMs >= 0 && ageMs < powerCacheTtlMs) {
      reading = { source: powerCache.source, batteryPercent: powerCache.batteryPercent };
      detectedHostPreventSleep = Boolean(powerCache.hostPreventSleepActive);
    } else {
      const powerTask = (async () => {
        try {
          let rawReading = queryPowerFn();
          if (rawReading && typeof rawReading.then === 'function') {
            rawReading = await rawReading;
          }
          return normalizeSmartAwakePowerReading(rawReading);
        } catch {
          return { source: 'unknown', batteryPercent: null };
        }
      })();
      const hostConflictTask = (async () => {
        try {
          let rawConflict = queryHostPreventSleepFn();
          if (rawConflict && typeof rawConflict.then === 'function') {
            rawConflict = await rawConflict;
          }
          return Boolean(rawConflict);
        } catch {
          return false;
        }
      })();
      const [nextReading, nextHostConflict] = await Promise.all([powerTask, hostConflictTask]);
      if (stopped) return getStatus();
      reading = nextReading;
      detectedHostPreventSleep = nextHostConflict;
      powerCache = {
        atMs: nowFn(),
        source: reading.source,
        batteryPercent: reading.batteryPercent,
        hostPreventSleepActive: detectedHostPreventSleep,
      };
    }
    powerSource = reading.source;
    batteryPercent = reading.batteryPercent;
    hostPreventSleepActive = detectedHostPreventSleep;

    if (powerSource === 'Battery' && settings.acOnly) {
      await releaseCaffeinate();
      lastActiveAtMs = 0;
      graceRemainingSec = 0;
      state = 'ac_only_blocked';
      reason = 'ac_only_blocked';
      updatedAtMs = nowFn();
      return getStatus();
    }

    if (
      powerSource === 'Battery' &&
      batteryPercent !== null &&
      batteryPercent <= settings.lowBatteryCutoffPct
    ) {
      batteryCutoffActive = true;
    } else if (
      powerSource === 'AC' ||
      (batteryPercent !== null &&
        batteryPercent >= settings.lowBatteryCutoffPct + SMART_AWAKE_BATTERY_RESUME_HYSTERESIS_PCT)
    ) {
      batteryCutoffActive = false;
    }

    if (batteryCutoffActive) {
      await releaseCaffeinate();
      lastActiveAtMs = 0;
      graceRemainingSec = 0;
      state = 'battery_cutoff';
      reason = 'battery_cutoff_' + batteryPercent + 'pct';
      updatedAtMs = nowFn();
      return getStatus();
    }

    if (stopped) return getStatus();

    const effectiveActiveWork = settings.pauseOnWaitingUser ? activeWorkCount : runningCount;
    nowMs = nowFn();
    const graceMs = settings.graceSec * 1000;

    if (effectiveActiveWork > 0) {
      const acquired = ensureCaffeinate();
      if (acquired) {
        lastActiveAtMs = nowMs;
        graceRemainingSec = 0;
        state = 'holding';
        reason = 'holding';
      } else {
        lastActiveAtMs = 0;
        graceRemainingSec = 0;
        state = 'idle';
        reason = 'idle';
      }
      updatedAtMs = nowMs;
      return getStatus();
    }

    const elapsedMs = nowMs - lastActiveAtMs;
    if (lastActiveAtMs > 0 && graceMs > 0 && elapsedMs < graceMs) {
      const acquired = ensureCaffeinate();
      if (acquired) {
        graceRemainingSec = Math.ceil((graceMs - elapsedMs) / 1000);
        state = 'grace';
        reason = 'grace';
      } else {
        lastActiveAtMs = 0;
        graceRemainingSec = 0;
        state = 'idle';
        reason = 'idle';
      }
      updatedAtMs = nowMs;
      return getStatus();
    }

    await releaseCaffeinate();
    lastActiveAtMs = 0;
    graceRemainingSec = 0;
    if (runningCount > 0 && settings.pauseOnWaitingUser && activeWorkCount === 0) {
      state = 'waiting_user';
      reason = 'waiting_user';
    } else {
      state = 'idle';
      reason = 'idle';
    }
    updatedAtMs = nowMs;
    return getStatus();
  }

  function requestEvaluate({ settingsOverride = null, forcePower = false } = {}) {
    if (stopped) return Promise.resolve(getStatus());
    if (settingsOverride && typeof settingsOverride === 'object') {
      queuedSettingsOverride = settingsOverride;
    }
    if (forcePower) queuedForcePower = true;
    if (evalPromise) {
      evalQueued = true;
      return evalPromise;
    }
    evalPromise = (async () => {
      try {
        do {
          evalQueued = false;
          const nextSettingsOverride = queuedSettingsOverride;
          const nextForcePower = queuedForcePower;
          queuedSettingsOverride = null;
          queuedForcePower = false;
          await runEvaluate({ settingsOverride: nextSettingsOverride, forcePower: nextForcePower });
        } while (evalQueued && !stopped);
      } catch {
        // 后台状态机评估绝不向调用方抛出异常
      } finally {
        evalPromise = null;
      }
      return getStatus();
    })();
    return evalPromise;
  }

  async function tick() {
    if (stopped) return getStatus();
    const rawSettings = safeLoadSmartAwakeSettings(loadSettingsFn);
    const settings = resolveSmartAwakeSettingsValues(rawSettings);
    if (!supported || !settings.enabled) {
      await requestEvaluate({ settingsOverride: rawSettings });
      return getStatus();
    }
    const nowMs = nowFn();
    if (probeActivityFn && !probing && nowMs - lastObservedAtMs >= probeStaleMs) {
      probing = true;
      try {
        const probed = await probeActivityFn();
        if (!stopped) {
          const list = Array.isArray(probed)
            ? probed
            : Array.isArray(probed?.runningConversations)
              ? probed.runningConversations
              : null;
          if (list) applyObservedConversations(list);
        }
      } catch {
        // 后台探针失败非致命，下一轮 poll tick 自动重试
      } finally {
        probing = false;
      }
    }
    await requestEvaluate({ settingsOverride: rawSettings });
    return getStatus();
  }

  function start() {
    if (stopped) return;
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void tick().catch(() => {});
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
    void requestEvaluate();
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    stopPromise = (async () => {
      await releaseCaffeinate();
      try {
        if (evalPromise) await evalPromise.catch(() => {});
      } catch {
        // 忽略在途评估异常
      }
      await releaseCaffeinate();
      graceRemainingSec = 0;
      if (state === 'holding' || state === 'grace') {
        state = 'idle';
        reason = 'idle';
      }
      updatedAtMs = nowFn();
    })();
    return stopPromise;
  }

  function notifySettingsChanged(updatedSettings = null) {
    if (stopped) return Promise.resolve(getStatus());
    const override =
      updatedSettings && typeof updatedSettings === 'object' ? updatedSettings : null;
    return requestEvaluate({ settingsOverride: override, forcePower: true });
  }

  function notifyObservedConversations(runningConversations) {
    if (stopped) return Promise.resolve(getStatus());
    applyObservedConversations(runningConversations);
    return requestEvaluate();
  }

  function setProbeActivity(fn) {
    probeActivityFn = typeof fn === 'function' ? fn : null;
  }

  async function waitSettled(timeoutMs = 500) {
    const pending = evalPromise;
    if (!pending) return getStatus();
    const budget = Number(timeoutMs);
    if (!Number.isFinite(budget) || budget <= 0) {
      await pending.catch(() => {});
      return getStatus();
    }
    let timer = null;
    try {
      await Promise.race([
        pending.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, budget);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return getStatus();
  }

  return {
    start,
    stop,
    tick,
    evaluate: (options = {}) => requestEvaluate(options),
    refresh: (options = {}) => requestEvaluate({ ...(options || {}), forcePower: true }),
    waitSettled,
    getStatus,
    getSnapshot: getStatus,
    notifySettingsChanged,
    updateSettings: notifySettingsChanged,
    notifyObservedConversations,
    notifyRunningConversations: notifyObservedConversations,
    setObservedConversations: notifyObservedConversations,
    observeConversations: notifyObservedConversations,
    notifyConversations: notifyObservedConversations,
    setProbeActivity,
    isSupported: () => supported,
  };
}

let defaultSmartAwakeController = null;

/**
 * 启动进程级 Smart Awake 后台托管器（幂等）。仅在 `bootWindowBridgeRuntime` 中调用。
 *
 * @param {Parameters<typeof createSmartAwakeController>[0]} [options]
 */
export function startSmartAwakeMonitor(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (defaultSmartAwakeController) {
    if (typeof opts.probeActivity === 'function') {
      defaultSmartAwakeController.setProbeActivity(opts.probeActivity);
    }
    return defaultSmartAwakeController;
  }
  const controller = createSmartAwakeController(opts);
  defaultSmartAwakeController = controller;
  controller.start();
  return controller;
}

/**
 * 平滑停止进程级 Smart Awake 托管器：立即清理轮询定时器并向 `caffeinate` 发送 SIGTERM（150ms 后 SIGKILL 兜底）。
 */
export async function stopSmartAwake() {
  const controller = defaultSmartAwakeController;
  defaultSmartAwakeController = null;
  if (!controller) return;
  await controller.stop();
}

/**
 * 返回当前 Smart Awake 状态快照（纯函数、无副作用）。
 */
export function getSmartAwakeStatus() {
  if (defaultSmartAwakeController) return defaultSmartAwakeController.getStatus();
  return createSmartAwakeDefaultSnapshot();
}

/**
 * 偏好设置保存/重置后立即重评 Smart Awake 状态（禁用时立刻释放 `caffeinate`）。
 *
 * @param {any} [updatedSettings]
 */
export function notifySmartAwakeSettingsChanged(updatedSettings = null) {
  if (!defaultSmartAwakeController) return Promise.resolve(getSmartAwakeStatus());
  return defaultSmartAwakeController.notifySettingsChanged(updatedSettings);
}

/**
 * 等待在途 Smart Awake 评估（`pmset` 电源与宿主 Prevent Sleep 检测）完成，带上限避免阻塞接口。
 *
 * @param {number} [timeoutMs=500]
 */
export async function waitForSmartAwakeSettled(timeoutMs = 500) {
  if (!defaultSmartAwakeController || typeof defaultSmartAwakeController.waitSettled !== 'function') {
    return getSmartAwakeStatus();
  }
  return defaultSmartAwakeController.waitSettled(timeoutMs);
}

/**
 * 遥测服务观测到最新运行中会话列表时同步给 Smart Awake。
 *
 * @param {unknown} runningConversations
 */
export function notifySmartAwakeObservedConversations(runningConversations) {
  if (!defaultSmartAwakeController) return undefined;
  return defaultSmartAwakeController.notifyObservedConversations(runningConversations);
}
