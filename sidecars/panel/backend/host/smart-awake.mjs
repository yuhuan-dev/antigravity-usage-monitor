/**
 * @fileoverview 跨平台 Smart Awake 引擎（macOS `caffeinate -i` / Windows `SetThreadExecutionState`）。
 * 仅在本机 macOS 或 Windows（非 Remote SSH / WSL 远端宿主）启用，只阻止系统空闲睡眠、不阻止显示器休眠和锁屏；
 * 不支持平台或关闭状态下零后台定时器、零系统命令、零轮询读盘。
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, threadId } from 'node:worker_threads';
import { detectRemoteHostEnvironment } from '../core/environment.mjs';
import { writeJsonAtomicSync } from '../core/fs-atomic.mjs';
import {
  WINDOWS_SMART_AWAKE_SCRIPT_FILE,
  getAntigravityAppStoragePaths,
  resolveSmartAwakeLeaseFilePath,
} from '../core/paths.mjs';
import { loadSettings } from '../settings/store.mjs';
import {
  SMART_AWAKE_BATTERY_RESUME_HYSTERESIS_PCT,
  normalizeSmartAwakeAcOnly,
  normalizeSmartAwakeEnabled,
  normalizeSmartAwakeGraceSec,
  normalizeSmartAwakeLowBatteryCutoffPct,
  normalizeSmartAwakePauseOnWaitingUser,
} from '../../shared/settings-normalization.mjs';

const CAFFEINATE_BIN = '/usr/bin/caffeinate';
const PMSET_BIN = '/usr/bin/pmset';
const DEFAULT_POLL_MS = 3000;
const DEFAULT_PROBE_STALE_MS = 12000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const DEFAULT_POWER_TTL_MAC_MS = 3000;
const DEFAULT_POWER_TTL_WIN_MS = 8000;
const MAC_POWER_TIMEOUT_MS = 2000;
const WIN_POWER_TIMEOUT_MS = 4000;
const STOP_WAIT_MS = 150;
const STOP_EVAL_BUDGET_MS = 300;
const WIN_READY_TIMEOUT_MS = 4000;
const HOLD_SPAWN_RETRY_COOLDOWN_MS = 10000;
const LEASE_TTL_MS = 15000;
const LEASE_LOCK_STALE_MS = 5000;
const HUMAN_WAIT_ACTION_KEYS = new Set(['ask_question', 'ask_user', 'notify_user']);
const appStorageKeepAwakeCache = new Map();

export function isSmartAwakePlatformSupported(platform, isRemote = false) {
  return (platform === 'darwin' || platform === 'win32') && !isRemote;
}

function resolveWindowsSmartAwakeScriptPath() {
  return WINDOWS_SMART_AWAKE_SCRIPT_FILE;
}

function resolveWindowsPowerShellBin() {
  const sysRoot = String(process.env?.SystemRoot || process.env?.WINDIR || '').trim();
  if (sysRoot) {
    const full = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (existsSync(full)) return full;
  }
  return 'powershell.exe';
}

function isSmartAwakeHumanWaitActivity(activity) {
  if (!activity || typeof activity !== 'object') return false;
  if (activity.waitingApproval === true) return true;
  if (activity.phase !== 'waiting') return false;
  const actionKey = typeof activity.actionKey === 'string' ? activity.actionKey.trim() : '';
  return HUMAN_WAIT_ACTION_KEYS.has(actionKey);
}

/** 分类本机运行中会话：跳过云端会话，主会话空闲时按实际运行中的子代理判定。 */
export function classifyRunningConversationsForSmartAwake(runningConversations) {
  const list = Array.isArray(runningConversations) ? runningConversations : [];
  let runningCount = 0;
  let activeWorkCount = 0;
  let waitingHumanCount = 0;
  for (const rawConv of list) {
    const conv = rawConv && typeof rawConv === 'object' ? rawConv : {};
    if (conv.isCloud === true) continue;
    runningCount += 1;
    const runningSubs = Array.isArray(conv.subagents)
      ? conv.subagents.filter((sub) => sub && sub.isRunning)
      : [];
    let isActive = false;
    if (conv.isMainRunning === false && runningSubs.length > 0) {
      isActive = runningSubs.some((sub) => !isSmartAwakeHumanWaitActivity(sub.liveActivity));
    } else {
      const mainActive = !isSmartAwakeHumanWaitActivity(conv.mainActivity);
      isActive = mainActive || runningSubs.some((sub) => !isSmartAwakeHumanWaitActivity(sub.liveActivity));
    }
    if (isActive) activeWorkCount += 1;
    else waitingHumanCount += 1;
  }
  return { runningCount, activeWorkCount, waitingHumanCount };
}

export function parsePmsetBattOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : String(stdout ?? '');
  let source = 'unknown';
  let batteryPercent = null;
  if (!text.trim()) return { source, batteryPercent };
  const drawingMatch = /Now drawing from\s+['"]([^'"]+)['"]/i.exec(text) || /Now drawing from\s+([^\r\n]+)/i.exec(text);
  if (drawingMatch) {
    const label = String(drawingMatch[1] || '').trim().toLowerCase();
    if (/\bac\b|\bac power\b/.test(label)) source = 'AC';
    else if (/battery/.test(label)) source = 'Battery';
  } else if (/\bac power\b/i.test(text)) source = 'AC';
  else if (/\bbattery power\b/i.test(text)) source = 'Battery';
  const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(text);
  if (pctMatch) {
    const num = Number(pctMatch[1]);
    if (Number.isFinite(num) && num >= 0 && num <= 100) batteryPercent = Math.round(num);
  }
  return { source, batteryPercent };
}

/** 解析 Windows PowerStatus JSON；无电池台式机返回 `{ source: 'AC', batteryPercent: null }`。 */
export function parseWindowsPowerStatusOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : String(stdout ?? '').trim();
  if (!text) return { source: 'unknown', batteryPercent: null };
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { return { source: 'unknown', batteryPercent: null }; }
  if (!parsed || typeof parsed !== 'object') return { source: 'unknown', batteryPercent: null };
  const line = String(parsed.line ?? '').trim().toLowerCase();
  const charge = String(parsed.charge ?? '').trim().toLowerCase();
  const noBattery = charge.includes('nosystembattery');
  let source = 'unknown';
  if (line === 'online') source = 'AC';
  else if (line === 'offline') source = 'Battery';
  else if (noBattery) source = 'AC';
  let batteryPercent = null;
  if (!noBattery && parsed.pct !== null && parsed.pct !== undefined && parsed.pct !== '') {
    const rawPct = Number(parsed.pct);
    if (Number.isFinite(rawPct)) {
      if (rawPct >= 0 && rawPct <= 1) batteryPercent = Math.round(rawPct * 100);
      else if (rawPct > 1 && rawPct <= 100) batteryPercent = Math.round(rawPct);
    }
  }
  return { source, batteryPercent };
}

function safeLoadSmartAwakeSettings(loadSettingsFn) {
  try {
    const loaded = loadSettingsFn();
    return loaded && typeof loaded === 'object' ? loaded : {};
  } catch { return {}; }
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
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.startsWith('{') ? parseWindowsPowerStatusOutput(trimmed) : parsePmsetBattOutput(trimmed);
  }
  if (!raw || typeof raw !== 'object') return { source: 'unknown', batteryPercent: null };
  const rawSource = raw.source ?? raw.powerSource;
  let source = 'unknown';
  if (typeof rawSource === 'string') {
    const lower = rawSource.trim().toLowerCase();
    if (lower === 'ac' || lower === 'ac power' || lower === 'ac_power' || lower === 'online') source = 'AC';
    else if (lower === 'battery' || lower === 'battery power' || lower === 'battery_power' || lower === 'offline') source = 'Battery';
  }
  const rawPct = raw.batteryPercent ?? raw.batteryPct ?? raw.percent;
  let batteryPercent = null;
  if (rawPct !== null && rawPct !== undefined && rawPct !== '') {
    const num = Number(rawPct);
    if (Number.isFinite(num) && num >= 0 && num <= 100) batteryPercent = Math.round(num);
  }
  return { source, batteryPercent };
}

/** 解析 `pmset -g assertions`，支持进程名带嵌套括号（如 `Antigravity Helper (Renderer)`）。 */
export function parsePmsetHostPreventSleep(stdout) {
  const text = typeof stdout === 'string' ? stdout : String(stdout ?? '');
  if (!text.trim()) return false;
  for (const line of text.split(/\r?\n/)) {
    const pidMatch = /\bpid\s+\d+\(/i.exec(line);
    if (!pidMatch) continue;
    const afterPid = line.slice(pidMatch.index + pidMatch[0].length);
    const sepIdx = afterPid.indexOf('):');
    if (sepIdx < 0 || !/antigravity/i.test(afterPid.slice(0, sepIdx))) continue;
    const assertionSeg = afterPid.slice(sepIdx + 2);
    const typeSeg = assertionSeg.split(/\bnamed:\s*/i)[0] || assertionSeg;
    if (/\b(NoDisplaySleepAssertion|PreventUserIdleDisplaySleep)\b/.test(typeSeg)) return true;
  }
  return false;
}

/** 解析 Antigravity 本地 `app_storage.json` 的 `keepComputerAwake` 开关。 */
export function parseAntigravityKeepAwakeFlag(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return false;
  try {
    const val = JSON.parse(rawJson)?.keepComputerAwake;
    return val === true || (typeof val === 'string' && val.trim().toLowerCase() === 'true');
  } catch { return false; }
}

function readAntigravityAppStorageKeepAwake(platform = process.platform) {
  let paths = [];
  try { paths = getAntigravityAppStoragePaths({ platform }); } catch { return false; }
  for (const filePath of paths) {
    if (!filePath) continue;
    let st;
    try { st = statSync(filePath); } catch { appStorageKeepAwakeCache.delete(filePath); continue; }
    if (!st?.isFile() || st.size > 16 * 1024 * 1024) continue;
    const sig = `${st.mtimeMs}:${st.size}`;
    const cached = appStorageKeepAwakeCache.get(filePath);
    if (cached && cached.sig === sig) {
      if (cached.active) return true;
      continue;
    }
    let active = false;
    try { active = parseAntigravityKeepAwakeFlag(readFileSync(filePath, 'utf8')); } catch { active = false; }
    if (appStorageKeepAwakeCache.size >= 8) appStorageKeepAwakeCache.clear();
    appStorageKeepAwakeCache.set(filePath, { sig, active });
    if (active) return true;
  }
  return false;
}

function execFileTracked(bin, args, opts, activeChildren) {
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const finish = (error, stdout = '') => {
      if (settled) return;
      settled = true;
      if (child && activeChildren) activeChildren.delete(child);
      resolve({ error, stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') });
    };
    try {
      child = execFile(bin, args, opts, (error, stdout) => finish(error, stdout));
      if (child && activeChildren) activeChildren.add(child);
    } catch (err) { finish(err, ''); }
  });
}

async function queryMacHostPreventSleep(activeChildren) {
  const { error, stdout } = await execFileTracked(PMSET_BIN, ['-g', 'assertions'], {
    timeout: MAC_POWER_TIMEOUT_MS, windowsHide: true,
  }, activeChildren);
  return error ? readAntigravityAppStorageKeepAwake('darwin') : parsePmsetHostPreventSleep(stdout);
}

async function queryMacPower(activeChildren) {
  const { error, stdout } = await execFileTracked(PMSET_BIN, ['-g', 'batt'], {
    timeout: MAC_POWER_TIMEOUT_MS, windowsHide: true,
  }, activeChildren);
  return error ? { source: 'unknown', batteryPercent: null } : parsePmsetBattOutput(stdout);
}

async function queryWindowsPower(activeChildren) {
  const scriptPath = resolveWindowsSmartAwakeScriptPath();
  if (!scriptPath || !existsSync(scriptPath)) return { source: 'unknown', batteryPercent: null };
  const args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Mode', 'power'];
  const { error, stdout } = await execFileTracked(resolveWindowsPowerShellBin(), args, {
    timeout: WIN_POWER_TIMEOUT_MS, windowsHide: true,
  }, activeChildren);
  return error ? { source: 'unknown', batteryPercent: null } : parseWindowsPowerStatusOutput(stdout);
}

function macHoldArgs() {
  return ['-i', '-w', String(process.pid)];
}

function winHoldArgs() {
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', resolveWindowsSmartAwakeScriptPath(), '-Mode', 'hold', '-ParentPid', String(process.pid)];
}

function defaultSpawnHold(platform) {
  if (platform === 'win32') {
    const scriptPath = resolveWindowsSmartAwakeScriptPath();
    if (!scriptPath || !existsSync(scriptPath)) throw new Error('Windows smart awake helper script missing');
    return spawn(resolveWindowsPowerShellBin(), winHoldArgs(), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  }
  return spawn(CAFFEINATE_BIN, macHoldArgs(), { stdio: 'ignore', windowsHide: true });
}

function isProcessAliveByPid(pid) {
  const num = Number(pid);
  if (!Number.isSafeInteger(num) || num <= 0) return false;
  if (num === process.pid) return true;
  try { process.kill(num, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

function readSmartAwakeLeaseFile(leaseFilePath) {
  if (!leaseFilePath) return null;
  try {
    if (!existsSync(leaseFilePath)) return null;
    const parsed = JSON.parse(readFileSync(leaseFilePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function tryAcquireLeaseLockFile(lockPath, nowMs, isPidAliveFn) {
  const tryCreate = () => {
    const fd = openSync(lockPath, 'wx');
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, atMs: nowMs }), null, 'utf8');
    } finally {
      try { closeSync(fd); } catch {}
    }
    return true;
  };
  try {
    return tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
  }
  let stale = false;
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8'));
    const lockAt = Number(raw?.atMs || 0);
    const lockPid = Number(raw?.pid || 0);
    const st = statSync(lockPath);
    const ageByClock = lockAt > 0 && (nowMs - lockAt > LEASE_LOCK_STALE_MS || nowMs - lockAt < -LEASE_LOCK_STALE_MS);
    const ageByMtime = Date.now() - Number(st.mtimeMs || 0) > LEASE_LOCK_STALE_MS;
    const ownerDead = Number.isSafeInteger(lockPid) && lockPid > 0 && !isPidAliveFn(lockPid);
    stale = Boolean(ageByClock || ageByMtime || ownerDead);
  } catch {
    try {
      const st = statSync(lockPath);
      stale = Date.now() - Number(st.mtimeMs || 0) > LEASE_LOCK_STALE_MS;
    } catch {
      stale = true;
    }
  }
  if (!stale) return false;
  try { unlinkSync(lockPath); } catch {}
  try { return tryCreate(); } catch { return false; }
}

function withSmartAwakeLeaseLock(leaseFilePath, nowMs, isPidAliveFn, fn) {
  const lockPath = `${leaseFilePath}.lock`;
  try { mkdirSync(dirname(leaseFilePath), { recursive: true }); } catch {}
  if (!tryAcquireLeaseLockFile(lockPath, nowMs, isPidAliveFn)) return { locked: false, value: false };
  try {
    return { locked: true, value: fn() };
  } finally {
    try { unlinkSync(lockPath); } catch {}
  }
}

function tryAcquireSmartAwakeLease(leaseFilePath, ownerId, nowMs, isPidAliveFn = isProcessAliveByPid) {
  if (!leaseFilePath) return true;
  const res = withSmartAwakeLeaseLock(leaseFilePath, nowMs, isPidAliveFn, () => {
    const existing = readSmartAwakeLeaseFile(leaseFilePath);
    if (
      existing &&
      typeof existing.ownerId === 'string' &&
      existing.ownerId !== ownerId &&
      Number.isFinite(Number(existing.updatedAtMs)) &&
      nowMs - Number(existing.updatedAtMs) < LEASE_TTL_MS &&
      nowMs - Number(existing.updatedAtMs) >= -5000 &&
      isPidAliveFn(existing.pid)
    ) {
      return false;
    }
    try {
      writeJsonAtomicSync(
        leaseFilePath,
        { ownerId, pid: process.pid, threadId: Number(threadId || 0), updatedAtMs: nowMs },
        { compact: true }
      );
      return true;
    } catch {
      return false;
    }
  });
  return Boolean(res.locked && res.value);
}

function releaseSmartAwakeLease(leaseFilePath, ownerId, nowMs = Date.now(), isPidAliveFn = isProcessAliveByPid) {
  if (!leaseFilePath) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = withSmartAwakeLeaseLock(leaseFilePath, nowMs, isPidAliveFn, () => {
      try {
        const existing = readSmartAwakeLeaseFile(leaseFilePath);
        if (existing && existing.ownerId === ownerId) unlinkSync(leaseFilePath);
      } catch { /* 忽略已删除 */ }
      return true;
    });
    if (res.locked) return;
  }
}

function reportWorkerChildPid(type, pid, enabled) {
  if (!enabled || !parentPort) return;
  const num = Number(pid);
  if (!Number.isSafeInteger(num) || num <= 0) return;
  try { parentPort.postMessage({ type, pid: num }); } catch { /* 主线程已关闭 */ }
}

function buildSnapshot(supported, platform, settings, state, reason) {
  return {
    supported, platform, enabled: Boolean(settings?.enabled), holding: false, state, reason,
    acOnly: Boolean(settings?.acOnly), lowBatteryCutoffPct: settings?.lowBatteryCutoffPct ?? 20,
    graceSec: settings?.graceSec ?? 30, graceRemainingSec: 0, pauseOnWaitingUser: settings?.pauseOnWaitingUser !== false,
    runningCount: 0, activeWorkCount: 0, waitingHumanCount: 0, powerSource: 'unknown', batteryPercent: null,
    batteryCutoffActive: false, hostPreventSleepActive: false, holdPid: null, caffeinatePid: null, updatedAtMs: 0,
  };
}

function createSmartAwakeDefaultSnapshot() {
  const platform = typeof process !== 'undefined' ? process.platform : 'unknown';
  const isRemote = (platform === 'darwin' || platform === 'win32') ? Boolean(detectRemoteHostEnvironment()?.isRemoteHost) : false;
  const supported = isSmartAwakePlatformSupported(platform, isRemote);
  const settings = resolveSmartAwakeSettingsValues(safeLoadSmartAwakeSettings(() => loadSettings()));
  const state = !supported ? 'unsupported' : settings.enabled ? 'idle' : 'disabled';
  return buildSnapshot(supported, platform, settings, state, state);
}

export function getRemoteUnsupportedSmartAwakeStatus() {
  const platform = typeof process !== 'undefined' ? process.platform : 'unknown';
  return buildSnapshot(false, platform, { enabled: false, acOnly: false, lowBatteryCutoffPct: 20, graceSec: 30, pauseOnWaitingUser: true }, 'unsupported', 'remote_endpoint');
}

export function createSmartAwakeController(deps = {}) {
  const opt = deps && typeof deps === 'object' ? deps : {};
  const platform = typeof opt.platform === 'string' && opt.platform ? opt.platform : typeof process !== 'undefined' ? process.platform : 'unknown';
  const isRemote = typeof opt.isRemote === 'boolean'
    ? opt.isRemote
    : (platform === 'darwin' || platform === 'win32') ? Boolean(detectRemoteHostEnvironment()?.isRemoteHost) : false;
  const supported = isSmartAwakePlatformSupported(platform, isRemote);
  const nowFn = typeof opt.now === 'function' ? opt.now : () => Date.now();
  const loadSettingsFn = typeof opt.loadSettings === 'function' ? opt.loadSettings : () => loadSettings();
  const activeQueryChildren = new Set();
  const hasCustomPower = typeof opt.queryPower === 'function';
  const queryPowerFn = hasCustomPower
    ? opt.queryPower
    : platform === 'win32' ? () => queryWindowsPower(activeQueryChildren) : () => queryMacPower(activeQueryChildren);
  const queryHostConflictFn = typeof opt.queryHostPreventSleep === 'function'
    ? opt.queryHostPreventSleep
    : hasCustomPower ? () => false
      : platform === 'win32' ? () => readAntigravityAppStorageKeepAwake('win32') : () => queryMacHostPreventSleep(activeQueryChildren);
  const customSpawnFn = typeof opt.spawnHoldProcess === 'function'
    ? opt.spawnHoldProcess
    : typeof opt.spawnCaffeinate === 'function' ? opt.spawnCaffeinate : null;
  const killPidFn = typeof opt.killPid === 'function' ? opt.killPid : null;
  const pollIntervalMs = Number.isFinite(Number(opt.pollIntervalMs)) && Number(opt.pollIntervalMs) > 0 ? Math.max(1, Number(opt.pollIntervalMs)) : DEFAULT_POLL_MS;
  const probeStaleMs = Number.isFinite(Number(opt.probeStaleMs)) && Number(opt.probeStaleMs) >= 0 ? Number(opt.probeStaleMs) : DEFAULT_PROBE_STALE_MS;
  const probeTimeoutMs = Number.isFinite(Number(opt.probeTimeoutMs)) && Number(opt.probeTimeoutMs) > 0 ? Number(opt.probeTimeoutMs) : DEFAULT_PROBE_TIMEOUT_MS;
  const observationMaxStaleMs = Number.isFinite(Number(opt.observationMaxStaleMs)) && Number(opt.observationMaxStaleMs) > 0
    ? Number(opt.observationMaxStaleMs) : Math.max(probeStaleMs * 2 + pollIntervalMs, 30000);
  const defaultPowerTtl = platform === 'win32' ? DEFAULT_POWER_TTL_WIN_MS : DEFAULT_POWER_TTL_MAC_MS;
  const powerCacheTtlMs = Number.isFinite(Number(opt.powerCacheTtlMs)) && Number(opt.powerCacheTtlMs) >= 0 ? Number(opt.powerCacheTtlMs) : defaultPowerTtl;
  const stopWaitBudgetMs = Number.isFinite(Number(opt.stopWaitBudgetMs)) && Number(opt.stopWaitBudgetMs) >= 0 ? Number(opt.stopWaitBudgetMs) : STOP_EVAL_BUDGET_MS;
  const winReadyTimeoutMs = Number.isFinite(Number(opt.winReadyTimeoutMs)) && Number(opt.winReadyTimeoutMs) > 0 ? Number(opt.winReadyTimeoutMs) : WIN_READY_TIMEOUT_MS;
  const holdSpawnRetryCooldownMs = Number.isFinite(Number(opt.holdSpawnRetryCooldownMs)) && Number(opt.holdSpawnRetryCooldownMs) >= 0 ? Number(opt.holdSpawnRetryCooldownMs) : HOLD_SPAWN_RETRY_COOLDOWN_MS;
  const leaseFilePath = typeof opt.leaseFilePath === 'string' && opt.leaseFilePath.trim() ? opt.leaseFilePath.trim() : null;
  const isPidAliveFn = typeof opt.isPidAlive === 'function' ? opt.isPidAlive : isProcessAliveByPid;
  const notifyWorkerParent = opt.notifyWorkerParent !== false;
  const ownerId = `${process.pid}-${Number(threadId || 0)}-${randomUUID().slice(0, 8)}`;

  let probeActivityFn = typeof opt.probeActivity === 'function' ? opt.probeActivity : null;
  let lastSettings = supported ? resolveSmartAwakeSettingsValues(safeLoadSmartAwakeSettings(loadSettingsFn)) : resolveSmartAwakeSettingsValues({});
  let state = !supported ? 'unsupported' : lastSettings.enabled ? 'idle' : 'disabled';
  let reason = state;
  let holding = false;
  let holdChild = null;
  let holdPid = null;
  let holdReleaseReported = false;
  let pendingHoldChild = null;
  let pendingHoldPid = null;
  let holdSpawnCooldownUntilMs = 0;
  let lastActiveAtMs = 0;
  let graceRemainingSec = 0;
  let runningCount = 0;
  let activeWorkCount = 0;
  let waitingHumanCount = 0;
  let lastObservedAtMs = 0;
  let observeEpoch = 0;
  let settingsVersion = 0;
  let powerCache = null;
  let powerSource = 'unknown';
  let batteryPercent = null;
  let batteryCutoffActive = false;
  let hostPreventSleepActive = false;
  let updatedAtMs = nowFn();
  let pollTimer = null;
  let started = false;
  let stopped = false;
  let probing = false;
  let ownsLease = false;
  let evalPromise = null;
  let evalQueued = false;
  let queuedSettingsOverride = null;
  let queuedForcePower = false;
  let stopPromise = null;

  function getStatus() {
    return {
      supported, platform, enabled: supported ? lastSettings.enabled : false, holding, state, reason,
      acOnly: lastSettings.acOnly, lowBatteryCutoffPct: lastSettings.lowBatteryCutoffPct, graceSec: lastSettings.graceSec,
      graceRemainingSec, pauseOnWaitingUser: lastSettings.pauseOnWaitingUser, runningCount, activeWorkCount, waitingHumanCount,
      powerSource, batteryPercent, batteryCutoffActive, hostPreventSleepActive, holdPid,
      caffeinatePid: platform === 'darwin' ? holdPid : null, updatedAtMs,
    };
  }

  function clearPollTimer() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function syncPollTimer(enabled) {
    if (!supported || !started || stopped || !enabled) { clearPollTimer(); return; }
    if (!pollTimer) {
      pollTimer = setInterval(() => { void tick().catch(() => {}); }, pollIntervalMs);
      pollTimer.unref?.();
    }
  }

  function abortActiveQueries() {
    for (const child of [...activeQueryChildren]) {
      activeQueryChildren.delete(child);
      try { child.kill?.(); } catch { /* 已退出 */ }
    }
  }

  function applyObservedConversations(runningConversations) {
    const classified = classifyRunningConversationsForSmartAwake(runningConversations);
    runningCount = classified.runningCount;
    activeWorkCount = classified.activeWorkCount;
    waitingHumanCount = classified.waitingHumanCount;
    observeEpoch += 1;
    lastObservedAtMs = nowFn();
    updatedAtMs = lastObservedAtMs;
    return classified;
  }

  function createPidReleaseReporter(pid) {
    let reported = false;
    return () => {
      if (reported || pid === null) return;
      reported = true;
      reportWorkerChildPid('smart_awake_child_released', pid, notifyWorkerParent);
    };
  }

  function attachHoldLifecycle(child, pid, reportReleasedOnce) {
    if (!child || (typeof child.once !== 'function' && typeof child.on !== 'function')) return;
    const onGone = () => {
      reportReleasedOnce();
      if (pendingHoldChild === child) {
        pendingHoldChild = null;
        pendingHoldPid = null;
      }
      if (holdChild !== child) return;
      holdChild = null;
      holdPid = null;
      holdReleaseReported = true;
      holding = false;
      if (!stopped && (state === 'holding' || state === 'grace')) {
        state = 'idle'; reason = 'idle'; graceRemainingSec = 0; updatedAtMs = nowFn();
      }
    };
    try {
      const bind = typeof child.once === 'function' ? child.once.bind(child) : child.on.bind(child);
      bind('exit', onGone);
      bind('error', onGone);
    } catch { /* 忽略桩差异 */ }
  }

  function waitForWindowsHoldReady(child, timeoutMs) {
    if (!child?.stdout || typeof child.stdout.on !== 'function') return Promise.resolve(true);
    if ((child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined)) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      let buf = '';
      const cleanup = () => {
        clearTimeout(timer);
        try { child.stdout.removeListener?.('data', onData); } catch {}
        try { child.stdout.removeListener?.('end', onFail); } catch {}
        try { child.stdout.removeListener?.('close', onFail); } catch {}
        try { child.removeListener?.('exit', onFail); } catch {}
        try { child.removeListener?.('error', onFail); } catch {}
      };
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };
      const onData = (chunk) => {
        buf += String(chunk || '');
        if (buf.length > 512) buf = buf.slice(-512);
        if (/(?:^|\r?\n)READY(?:\r?\n|$)/.test(buf)) finish(true);
      };
      const onFail = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      try {
        child.stdout.on('data', onData);
        child.stdout.once?.('end', onFail);
        child.stdout.once?.('close', onFail);
        child.once?.('exit', onFail);
        child.once?.('error', onFail);
      } catch {
        finish(false);
      }
    });
  }

  async function ensureHoldProcess(expectedSettingsVersion) {
    if (holdChild || holdPid !== null) return true;
    const nowMs = nowFn();
    if (holdSpawnCooldownUntilMs > 0 && nowMs < holdSpawnCooldownUntilMs) return false;
    let spawned;
    try {
      if (customSpawnFn) {
        const bin = platform === 'win32' ? resolveWindowsPowerShellBin() : CAFFEINATE_BIN;
        spawned = customSpawnFn(bin, platform === 'win32' ? winHoldArgs() : macHoldArgs());
      } else {
        spawned = defaultSpawnHold(platform);
      }
    } catch {
      holdChild = null; holdPid = null; holding = false;
      return false;
    }
    if (!spawned) { holdChild = null; holdPid = null; holding = false; return false; }
    const child = typeof spawned === 'object' ? spawned : null;
    const rawPid = child ? child.pid : typeof spawned === 'number' ? spawned : null;
    const pid = Number.isFinite(Number(rawPid)) && Number(rawPid) > 0 ? Math.trunc(Number(rawPid)) : null;
    const reportReleasedOnce = createPidReleaseReporter(pid);
    if (pid !== null) reportWorkerChildPid('smart_awake_child', pid, notifyWorkerParent);
    attachHoldLifecycle(child, pid, reportReleasedOnce);

    if (platform === 'win32' && child?.stdout && typeof child.stdout.on === 'function') {
      pendingHoldChild = child;
      pendingHoldPid = pid;
      const ready = await waitForWindowsHoldReady(child, winReadyTimeoutMs);
      if (pendingHoldChild === child) {
        pendingHoldChild = null;
        pendingHoldPid = null;
      }
      const aborted = stopped || (expectedSettingsVersion !== undefined && settingsVersion !== expectedSettingsVersion);
      if (!ready || aborted) {
        const exited = await terminateHoldChild(child, pid);
        if (exited || !child || (typeof child.once !== 'function' && typeof child.on !== 'function')) {
          reportReleasedOnce();
        }
        if (!ready && !aborted && holdSpawnRetryCooldownMs > 0) {
          holdSpawnCooldownUntilMs = nowFn() + holdSpawnRetryCooldownMs;
        }
        return false;
      }
      try { child.stdout.resume?.(); } catch {}
    }

    holdSpawnCooldownUntilMs = 0;
    holdChild = child;
    holdPid = pid;
    holdReleaseReported = reportReleasedOnce;
    holding = true;
    return true;
  }

  function sendHoldSignal(child, pid, signal) {
    if (killPidFn) { try { killPidFn(pid, signal); } catch {} return; }
    if (child && typeof child.kill === 'function') { try { child.kill(signal); return; } catch {} }
    if (typeof pid === 'number' && pid > 0) { try { process.kill(pid, signal); } catch {} }
  }

  function waitForHoldExit(child, timeoutMs) {
    if (!child || typeof child.once !== 'function') return Promise.resolve(true);
    if ((child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined)) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (exited) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.removeListener?.('exit', onExit); } catch {}
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      try { child.once('exit', onExit); } catch { finish(true); }
    });
  }

  async function terminateHoldChild(child, pid) {
    if (child && ((child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined))) {
      return true;
    }
    const waitable = Boolean(child && typeof child.once === 'function' && child.exitCode === null && child.signalCode === null);
    if (platform === 'win32' && child?.stdin && typeof child.stdin.end === 'function') {
      try { child.stdin.end(); } catch {}
      if (waitable && await waitForHoldExit(child, STOP_WAIT_MS)) return true;
      sendHoldSignal(child, pid, 'SIGTERM');
      return waitable ? waitForHoldExit(child, STOP_WAIT_MS) : true;
    }
    sendHoldSignal(child, pid, 'SIGTERM');
    if (!waitable) return true;
    if (await waitForHoldExit(child, STOP_WAIT_MS)) return true;
    sendHoldSignal(child, pid, 'SIGKILL');
    return waitForHoldExit(child, STOP_WAIT_MS);
  }

  async function releaseHoldProcess() {
    const child = holdChild;
    const pid = holdPid;
    const reportReleased = typeof holdReleaseReported === 'function' ? holdReleaseReported : null;
    holdChild = null;
    holdPid = null;
    holdReleaseReported = false;
    holding = false;
    if (pendingHoldChild || pendingHoldPid !== null) {
      const pChild = pendingHoldChild;
      const pPid = pendingHoldPid;
      pendingHoldChild = null;
      pendingHoldPid = null;
      await terminateHoldChild(pChild, pPid);
    }
    if (!child && pid === null) return;
    const exited = await terminateHoldChild(child, pid);
    const hasLifecycleEvents = Boolean(child && (typeof child.once === 'function' || typeof child.on === 'function'));
    if (exited || !hasLifecycleEvents) {
      if (reportReleased) reportReleased();
      else if (pid !== null) reportWorkerChildPid('smart_awake_child_released', pid, notifyWorkerParent);
    }
  }

  function releaseOwnLeaseIfHeld() {
    if (ownsLease) { ownsLease = false; releaseSmartAwakeLease(leaseFilePath, ownerId, nowFn(), isPidAliveFn); }
  }

  async function runEvaluate({ settingsOverride = null, forcePower = false } = {}) {
    if (stopped) return getStatus();
    if (!supported) {
      clearPollTimer();
      await releaseHoldProcess();
      releaseOwnLeaseIfHeld();
      lastActiveAtMs = 0; graceRemainingSec = 0; hostPreventSleepActive = false;
      state = 'unsupported'; reason = 'unsupported'; updatedAtMs = nowFn();
      return getStatus();
    }

    const startSettingsVersion = settingsVersion;
    const rawSettings = settingsOverride && typeof settingsOverride === 'object' ? settingsOverride : safeLoadSmartAwakeSettings(loadSettingsFn);
    const settings = resolveSmartAwakeSettingsValues(rawSettings);
    lastSettings = settings;
    syncPollTimer(settings.enabled);

    if (!settings.enabled) {
      await releaseHoldProcess();
      releaseOwnLeaseIfHeld();
      lastActiveAtMs = 0; graceRemainingSec = 0; hostPreventSleepActive = false;
      state = 'disabled'; reason = 'disabled'; updatedAtMs = nowFn();
      return getStatus();
    }

    let nowMs = nowFn();
    if (leaseFilePath) {
      if (!tryAcquireSmartAwakeLease(leaseFilePath, ownerId, nowMs, isPidAliveFn)) {
        ownsLease = false;
        await releaseHoldProcess();
        lastActiveAtMs = 0; graceRemainingSec = 0; state = 'idle'; reason = 'delegated_to_peer'; updatedAtMs = nowMs;
        return getStatus();
      }
      ownsLease = true;
    }

    let reading;
    let detectedHostConflict = hostPreventSleepActive;
    const ageMs = powerCache ? nowMs - powerCache.atMs : -1;
    if (!forcePower && powerCache && ageMs >= 0 && ageMs < powerCacheTtlMs) {
      reading = { source: powerCache.source, batteryPercent: powerCache.batteryPercent };
      detectedHostConflict = Boolean(powerCache.hostPreventSleepActive);
    } else {
      const [nextReading, nextHostConflict] = await Promise.all([
        Promise.resolve().then(() => queryPowerFn()).then(normalizeSmartAwakePowerReading).catch(() => ({ source: 'unknown', batteryPercent: null })),
        Promise.resolve().then(() => queryHostConflictFn()).then(Boolean).catch(() => false),
      ]);
      if (stopped || settingsVersion !== startSettingsVersion) return getStatus();
      reading = nextReading;
      detectedHostConflict = nextHostConflict;
      powerCache = { atMs: nowFn(), source: reading.source, batteryPercent: reading.batteryPercent, hostPreventSleepActive: detectedHostConflict };
    }
    powerSource = reading.source;
    batteryPercent = reading.batteryPercent;
    hostPreventSleepActive = detectedHostConflict;

    if (settings.acOnly && powerSource !== 'AC') {
      await releaseHoldProcess();
      lastActiveAtMs = 0; graceRemainingSec = 0; state = 'ac_only_blocked'; reason = 'ac_only_blocked'; updatedAtMs = nowFn();
      return getStatus();
    }

    if (powerSource === 'Battery' && batteryPercent !== null && batteryPercent <= settings.lowBatteryCutoffPct) {
      batteryCutoffActive = true;
    } else if (powerSource === 'AC' || (batteryPercent !== null && batteryPercent >= settings.lowBatteryCutoffPct + SMART_AWAKE_BATTERY_RESUME_HYSTERESIS_PCT)) {
      batteryCutoffActive = false;
    }

    if (batteryCutoffActive) {
      await releaseHoldProcess();
      lastActiveAtMs = 0; graceRemainingSec = 0; state = 'battery_cutoff'; reason = `battery_cutoff_${batteryPercent}pct`; updatedAtMs = nowFn();
      return getStatus();
    }
    if (stopped || settingsVersion !== startSettingsVersion) return getStatus();

    nowMs = nowFn();
    const observationStale = Boolean(probeActivityFn && lastObservedAtMs > 0 && nowMs - lastObservedAtMs >= observationMaxStaleMs);
    const effectiveActiveWork = observationStale ? 0 : settings.pauseOnWaitingUser ? activeWorkCount : runningCount;
    const graceMs = settings.graceSec * 1000;

    if (effectiveActiveWork > 0) {
      if (await ensureHoldProcess(startSettingsVersion)) {
        if (stopped || settingsVersion !== startSettingsVersion) return getStatus();
        lastActiveAtMs = nowFn(); graceRemainingSec = 0; state = 'holding'; reason = 'holding';
      } else {
        if (stopped || settingsVersion !== startSettingsVersion) return getStatus();
        lastActiveAtMs = 0; graceRemainingSec = 0; state = 'idle'; reason = holdSpawnCooldownUntilMs > nowFn() ? 'hold_failed' : 'idle';
      }
      updatedAtMs = nowFn();
      return getStatus();
    }

    const elapsedMs = nowMs - lastActiveAtMs;
    if (lastActiveAtMs > 0 && graceMs > 0 && elapsedMs < graceMs) {
      if (await ensureHoldProcess(startSettingsVersion)) {
        if (stopped || settingsVersion !== startSettingsVersion) return getStatus();
        graceRemainingSec = Math.ceil((graceMs - elapsedMs) / 1000); state = 'grace'; reason = 'grace';
      } else {
        if (stopped || settingsVersion !== startSettingsVersion) return getStatus();
        lastActiveAtMs = 0; graceRemainingSec = 0; state = 'idle'; reason = holdSpawnCooldownUntilMs > nowFn() ? 'hold_failed' : 'idle';
      }
      updatedAtMs = nowFn();
      return getStatus();
    }

    await releaseHoldProcess();
    lastActiveAtMs = 0; graceRemainingSec = 0;
    if (!observationStale && runningCount > 0 && settings.pauseOnWaitingUser && activeWorkCount === 0) {
      state = 'waiting_user'; reason = 'waiting_user';
    } else {
      state = 'idle'; reason = 'idle';
    }
    updatedAtMs = nowMs;
    return getStatus();
  }

  function requestEvaluate({ settingsOverride = null, forcePower = false } = {}) {
    if (stopped) return Promise.resolve(getStatus());
    if (settingsOverride && typeof settingsOverride === 'object') queuedSettingsOverride = settingsOverride;
    if (forcePower) queuedForcePower = true;
    if (evalPromise) { evalQueued = true; return evalPromise; }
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
      } catch { /* 状态机绝不向外抛异常 */ } finally {
        evalPromise = null;
      }
      return getStatus();
    })();
    return evalPromise;
  }

  async function runBoundedProbe() {
    let timeoutHandle = null;
    try {
      const raw = probeActivityFn();
      const promise = raw && typeof raw.then === 'function' ? raw : Promise.resolve(raw);
      return await Promise.race([
        promise,
        new Promise((resolve) => {
          timeoutHandle = setTimeout(() => resolve(null), probeTimeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async function tick() {
    if (stopped || !supported) return getStatus();
    const rawSettings = safeLoadSmartAwakeSettings(loadSettingsFn);
    const settings = resolveSmartAwakeSettingsValues(rawSettings);
    if (!settings.enabled) {
      await requestEvaluate({ settingsOverride: rawSettings });
      return getStatus();
    }
    const nowMs = nowFn();
    if (leaseFilePath && !tryAcquireSmartAwakeLease(leaseFilePath, ownerId, nowMs, isPidAliveFn)) {
      ownsLease = false;
      await releaseHoldProcess();
      lastActiveAtMs = 0; graceRemainingSec = 0; state = 'idle'; reason = 'delegated_to_peer'; updatedAtMs = nowMs;
      return getStatus();
    }
    if (leaseFilePath) ownsLease = true;

    if (probeActivityFn && !probing && nowMs - lastObservedAtMs >= probeStaleMs) {
      probing = true;
      const epochBefore = observeEpoch;
      const settingsVerBefore = settingsVersion;
      try {
        const probed = await runBoundedProbe();
        if (!stopped && observeEpoch === epochBefore && settingsVersion === settingsVerBefore) {
          const list = Array.isArray(probed) ? probed : Array.isArray(probed?.runningConversations) ? probed.runningConversations : null;
          if (list) applyObservedConversations(list);
        }
      } catch { /* 探针失败保留旧观测时间戳由超时边界收敛 */ } finally {
        probing = false;
      }
      if (stopped) return getStatus();
      await requestEvaluate();
      return getStatus();
    }
    await requestEvaluate({ settingsOverride: rawSettings });
    return getStatus();
  }

  function start() {
    if (stopped) return;
    started = true;
    if (!supported) { clearPollTimer(); return; }
    syncPollTimer(lastSettings.enabled);
    if (lastSettings.enabled) void requestEvaluate();
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    started = false;
    clearPollTimer();
    abortActiveQueries();
    stopPromise = (async () => {
      await releaseHoldProcess();
      if (evalPromise) {
        let budgetTimer = null;
        try {
          if (stopWaitBudgetMs > 0) {
            await Promise.race([
              evalPromise.catch(() => {}),
              new Promise((resolve) => {
                budgetTimer = setTimeout(resolve, stopWaitBudgetMs);
                budgetTimer.unref?.();
              }),
            ]);
          } else {
            await evalPromise.catch(() => {});
          }
        } finally {
          if (budgetTimer) clearTimeout(budgetTimer);
        }
      }
      abortActiveQueries();
      await releaseHoldProcess();
      releaseOwnLeaseIfHeld();
      graceRemainingSec = 0;
      if (state === 'holding' || state === 'grace') { state = 'idle'; reason = 'idle'; }
      updatedAtMs = nowFn();
    })();
    return stopPromise;
  }

  function notifySettingsChanged(updatedSettings = null) {
    if (stopped || !supported) return Promise.resolve(getStatus());
    settingsVersion += 1;
    holdSpawnCooldownUntilMs = 0;
    const override = updatedSettings && typeof updatedSettings === 'object' ? updatedSettings : null;
    if (override) syncPollTimer(resolveSmartAwakeSettingsValues(override).enabled);
    return requestEvaluate({ settingsOverride: override, forcePower: true });
  }

  function notifyObservedConversations(runningConversations, observedSettings = null) {
    if (stopped || !supported) return Promise.resolve(getStatus());
    applyObservedConversations(runningConversations);
    if (observedSettings && typeof observedSettings === 'object') {
      const nextResolved = resolveSmartAwakeSettingsValues(observedSettings);
      const enabledChanged = nextResolved.enabled !== lastSettings.enabled;
      const paramsChanged =
        nextResolved.acOnly !== lastSettings.acOnly ||
        nextResolved.lowBatteryCutoffPct !== lastSettings.lowBatteryCutoffPct ||
        nextResolved.graceSec !== lastSettings.graceSec ||
        nextResolved.pauseOnWaitingUser !== lastSettings.pauseOnWaitingUser;
      if (enabledChanged || (nextResolved.enabled && paramsChanged)) {
        syncPollTimer(nextResolved.enabled);
        return requestEvaluate({ settingsOverride: observedSettings, forcePower: enabledChanged && nextResolved.enabled });
      }
      if (!nextResolved.enabled) return Promise.resolve(getStatus());
      return requestEvaluate({ settingsOverride: observedSettings });
    }
    if (!lastSettings.enabled) return Promise.resolve(getStatus());
    return requestEvaluate();
  }

  async function waitSettled(timeoutMs = 500) {
    const pending = evalPromise;
    if (!pending) return getStatus();
    const budget = Number(timeoutMs);
    if (!Number.isFinite(budget) || budget <= 0) { await pending.catch(() => {}); return getStatus(); }
    let timer = null;
    try {
      await Promise.race([
        pending.catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, budget); timer.unref?.(); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
    return getStatus();
  }

  return {
    start, stop, tick,
    evaluate: (options = {}) => requestEvaluate(options),
    refresh: (options = {}) => requestEvaluate({ ...(options || {}), forcePower: true }),
    waitSettled, getStatus, getSnapshot: getStatus, notifySettingsChanged, updateSettings: notifySettingsChanged,
    notifyObservedConversations, notifyRunningConversations: notifyObservedConversations,
    setObservedConversations: notifyObservedConversations, observeConversations: notifyObservedConversations,
    notifyConversations: notifyObservedConversations,
    setProbeActivity: (fn) => { probeActivityFn = typeof fn === 'function' ? fn : null; },
    isSupported: () => supported,
  };
}

let defaultSmartAwakeController = null;

export function startSmartAwakeMonitor(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (defaultSmartAwakeController) {
    if (typeof opts.probeActivity === 'function') defaultSmartAwakeController.setProbeActivity(opts.probeActivity);
    return defaultSmartAwakeController;
  }
  const resolvedLease = opts.leaseFilePath !== undefined ? opts.leaseFilePath : resolveSmartAwakeLeaseFilePath();
  const controller = createSmartAwakeController({ ...opts, leaseFilePath: resolvedLease || null });
  defaultSmartAwakeController = controller;
  controller.start();
  return controller;
}

export async function stopSmartAwake() {
  const controller = defaultSmartAwakeController;
  defaultSmartAwakeController = null;
  if (!controller) return;
  await controller.stop();
}

export function getSmartAwakeStatus() {
  return defaultSmartAwakeController ? defaultSmartAwakeController.getStatus() : createSmartAwakeDefaultSnapshot();
}

export function notifySmartAwakeSettingsChanged(updatedSettings = null) {
  return defaultSmartAwakeController ? defaultSmartAwakeController.notifySettingsChanged(updatedSettings) : Promise.resolve(getSmartAwakeStatus());
}

export async function waitForSmartAwakeSettled(timeoutMs = 500) {
  if (!defaultSmartAwakeController || typeof defaultSmartAwakeController.waitSettled !== 'function') return getSmartAwakeStatus();
  return defaultSmartAwakeController.waitSettled(timeoutMs);
}

export function notifySmartAwakeObservedConversations(runningConversations, observedSettings = null) {
  return defaultSmartAwakeController ? defaultSmartAwakeController.notifyObservedConversations(runningConversations, observedSettings) : undefined;
}
