/** @fileoverview 原数据目录、LS 端点和配额摘要状态；保留原解析与初始化顺序。 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HERE, resolveBridgeLeaseFilePath, resolveSharedGeminiBaseDir, resolveSharedSidecarDataDir } from './paths.mjs';

function resolveGeminiBaseDir(env = process.env, homeDir = homedir()) {
  return resolveSharedGeminiBaseDir(env, homeDir);
}

function dedupeDirCandidates(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key =
      process.platform === 'win32'
        ? clean.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
        : clean.replace(/\/+$/, '') || '/';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

const ORCA_DYNAMIC_ROOTS_REFRESH_TTL_MS = 2500;
const orcaDynamicRootsRefreshMemo = {
  lastCheckedMs: 0,
  lastBaseDir: '',
  lastDirSig: '',
  hasPendingSubdirs: false,
};

export function resolveOrcaAgySessionsBaseDir({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
} = {}) {
  if (String(env?.USAGE_MONITOR_DISABLE_ORCA_SCAN || '').trim() === '1') {
    return '';
  }
  const explicitSessionsDir = String(env?.USAGE_MONITOR_ORCA_SESSIONS_DIR || '').trim();
  if (explicitSessionsDir) {
    return explicitSessionsDir;
  }
  // Keep isolated unit-test environments free of ambient host Orca session leakage
  // (including inherited ORCA_USER_DATA_PATH when tests run inside an Orca terminal).
  if (
    String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid' ||
    Boolean(String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim())
  ) {
    return '';
  }
  const explicitOrcaUserData = String(env?.ORCA_USER_DATA_PATH || '').trim();
  if (explicitOrcaUserData) {
    return join(explicitOrcaUserData, 'agy-sessions');
  }
  const home = String(homeDir || '').trim();
  if (platform === 'darwin') {
    return home ? join(home, 'Library', 'Application Support', 'orca', 'agy-sessions') : '';
  }
  if (platform === 'win32') {
    const appData =
      String(env?.APPDATA || '').trim() || (home ? join(home, 'AppData', 'Roaming') : '');
    return appData ? join(appData, 'orca', 'agy-sessions') : '';
  }
  const configHome =
    String(env?.XDG_CONFIG_HOME || '').trim() || (home ? join(home, '.config') : '');
  return configHome ? join(configHome, 'orca', 'agy-sessions') : '';
}

function parseExtraAppDataDirs(env = process.env, geminiBase = '', platform = process.platform) {
  const raw = String(env?.USAGE_MONITOR_EXTRA_APP_DATA_DIRS || '').trim();
  if (!raw) return [];
  const sep = platform === 'win32' ? ';' : ':';
  const out = [];
  for (const part of raw.split(sep)) {
    const clean = String(part || '').trim();
    if (!clean) continue;
    out.push(/[\\/]|^[a-zA-Z]:/.test(clean) ? clean : join(geminiBase, clean));
  }
  return out;
}

export function discoverOrcaSessionProductRoots({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
  statSyncFn = statSync,
} = {}) {
  const baseDir = resolveOrcaAgySessionsBaseDir({ env, homeDir, platform });
  if (!baseDir || !existsSyncFn(baseDir)) return [];
  let entries = [];
  try {
    entries = readdirSyncFn(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries || []) {
    const name = typeof entry === 'string' ? entry : String(entry?.name || '');
    if (!name || name.startsWith('.')) continue;
    if (typeof entry !== 'string' && typeof entry?.isDirectory === 'function' && !entry.isDirectory()) {
      continue;
    }
    const candidate = join(baseDir, name);
    const hasAgyData =
      existsSyncFn(join(candidate, 'conversations')) ||
      existsSyncFn(join(candidate, 'conversation_summaries.db')) ||
      existsSyncFn(join(candidate, 'brain'));
    if (!hasAgyData) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = Number(statSyncFn(candidate, { throwIfNoEntry: false })?.mtimeMs || 0);
    } catch {
      mtimeMs = 0;
    }
    found.push({ dir: candidate, mtimeMs });
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.dir.localeCompare(b.dir));
  return found.map((item) => item.dir);
}

function resolveProductDataRoots(
  env = process.env,
  { homeDir = homedir(), platform = process.platform } = {}
) {
  const geminiBase = resolveGeminiBaseDir(env, homeDir);
  const explicitAppDir = String(
    env?.USAGE_MONITOR_APP_DATA_DIR || env?.ANTIGRAVITY_APP_DATA_DIR || ''
  ).trim();
  const customRoot = explicitAppDir
    ? /[\\/]|^[a-zA-Z]:/.test(explicitAppDir)
      ? explicitAppDir
      : join(geminiBase, explicitAppDir)
    : '';
  const extraRoots = parseExtraAppDataDirs(env, geminiBase, platform);
  return dedupeDirCandidates([
    customRoot,
    ...extraRoots,
    join(geminiBase, 'antigravity'),
    join(geminiBase, 'antigravity-cli'),
    join(geminiBase, 'antigravity-ide'),
    join(geminiBase, 'antigravity-idea'),
  ]);
}

export function resolveAllProductDataRoots({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
  statSyncFn = statSync,
} = {}) {
  const baseRoots = resolveProductDataRoots(env, { homeDir, platform });
  const orcaRoots = discoverOrcaSessionProductRoots({
    env,
    homeDir,
    platform,
    existsSyncFn,
    readdirSyncFn,
    statSyncFn,
  });
  return dedupeDirCandidates([...baseRoots, ...orcaRoots]);
}

function replaceArrayInPlace(target, nextItems) {
  if (!Array.isArray(target) || !Array.isArray(nextItems)) return false;
  if (
    target.length === nextItems.length &&
    target.every((item, idx) => item === nextItems[idx])
  ) {
    return false;
  }
  target.splice(0, target.length, ...nextItems);
  return true;
}

/**
 * 插件持久化数据目录（默认由 Antigravity 宿主注入 `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data`）。
 * 兼容桌面端、Antigravity IDE 与无头 `agy` CLI（`~/.gemini/antigravity-cli`）：
 * 优先使用已存在的持久化目录，并在缺失 `ANTIGRAVITY_EXECUTABLE_DATA_DIR`（如 MCP `bridge-daemon`）时
 * 优先对齐共享租约中记录的活跃 Sidecar 数据目录（`sidecarDataDir`），彻底避免 2.36.0 下双进程配置分叉。
 */
export function resolveDefaultDataDir(
  env = process.env,
  {
    existsSyncFn = existsSync,
    readFileSyncFn = readFileSync,
    homeDir = homedir(),
    leaseFilePath = '',
    platform = process.platform,
  } = {}
) {
  const explicitDataDir = String(env?.USAGE_MONITOR_DATA_DIR || '').trim();
  if (explicitDataDir) {
    return explicitDataDir;
  }
  if (env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return String(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR).trim();
  }
  if (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid') {
    return join(HERE, '.data');
  }
  const sharedSidecarDir = resolveSharedSidecarDataDir({
    env,
    leaseFilePath,
    existsSyncFn,
    readFileSyncFn,
    homeDir,
    platform,
  });
  if (sharedSidecarDir) {
    return sharedSidecarDir;
  }
  const geminiBase = resolveGeminiBaseDir(env, homeDir);
  const antigravityRoot = join(geminiBase, 'antigravity');
  const ideRoot = join(geminiBase, 'antigravity-ide');
  const cliRoot = join(geminiBase, 'antigravity-cli');
  const panelDataDir = join(antigravityRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const legacyDataDir = join(antigravityRoot, 'sidecar_data', 'usage-monitor', 'data');
  const idePanelDataDir = join(ideRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const cliPanelDataDir = join(cliRoot, 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const pluginEnvDataDir =
    env?.USAGE_MONITOR_PLUGIN_DATA && !String(env.USAGE_MONITOR_PLUGIN_DATA).includes('${')
      ? String(env.USAGE_MONITOR_PLUGIN_DATA).trim()
      : '';
  if (existsSyncFn(panelDataDir)) return panelDataDir;
  if (existsSyncFn(legacyDataDir)) return legacyDataDir;
  if (pluginEnvDataDir && existsSyncFn(pluginEnvDataDir)) return pluginEnvDataDir;
  if (existsSyncFn(idePanelDataDir)) return idePanelDataDir;
  if (existsSyncFn(cliPanelDataDir)) return cliPanelDataDir;
  if (existsSyncFn(antigravityRoot)) return panelDataDir;
  if (pluginEnvDataDir) return pluginEnvDataDir;
  if (existsSyncFn(ideRoot)) return idePanelDataDir;
  if (existsSyncFn(cliRoot)) return cliPanelDataDir;
  return join(HERE, '.data');
}

export const DATA_DIR = resolveDefaultDataDir();
export const SHARED_BRIDGE_LEASE_FILE = resolveBridgeLeaseFilePath({ dataDir: DATA_DIR });
export const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
export const CACHE_FILE = join(DATA_DIR, 'trajectory_usage_cache.json');
export const TRAJECTORY_DB_FILE = join(DATA_DIR, 'trajectory_store.sqlite');
export const REMOTE_CATALOG_CACHE_FILE = join(DATA_DIR, 'remote_pricing_cache.json');
export const FX_RATES_CACHE_FILE = join(DATA_DIR, 'fx_rates_cache.json');
export const CLI_STATUS_SNAPSHOT_FILE = join(DATA_DIR, 'cli-status-snapshot.json');
export const CLI_QUOTA_FALLBACK_CACHE_FILE = join(DATA_DIR, 'cli_quota_fallback_cache.json');
export const QUOTA_RESERVATION_STATE_FILE = join(DATA_DIR, 'quota_reservation_state.json');
export const SAFETY_MONITOR_STATE_FILE = join(DATA_DIR, 'safety_monitor_state.json');
export const ACCOUNT_QUOTA_HISTORY_FILE = join(DATA_DIR, 'account_quota_history.json');
export const EXTERNAL_CHANNEL_BINDINGS_FILE = join(DATA_DIR, 'external_channel_bindings.json');
export const DEEP_STATS_COVERAGE_MEMO_FILE = join(DATA_DIR, 'deep_stats_coverage_memo.json');

/**
 * 本地对话记录目录、脑图日志目录、守护发现目录与跨端深层统计缓存路径候选列表（联合覆盖 Desktop / CLI / IDE / Orca）。
 */
export const PRODUCT_DATA_ROOTS = resolveAllProductDataRoots();
export const CONVERSATION_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'conversations'));
export const BRAIN_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'brain'));
export const ANNOTATION_DIRS = PRODUCT_DATA_ROOTS.map((root) => join(root, 'annotations'));
export const DAEMON_DIRS = dedupeDirCandidates([
  join(resolveGeminiBaseDir(), 'antigravity-cli', 'daemon'),
  ...PRODUCT_DATA_ROOTS.map((root) => join(root, 'daemon')),
]);
export const CONVERSATIONS_DIR = CONVERSATION_DIRS[0];
export const BRAIN_DIR = BRAIN_DIRS[0];
export const DEEP_STATS_CACHE_CANDIDATES = dedupeDirCandidates([
  join(resolveGeminiBaseDir(), 'antigravity-ide', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity-cli', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity', 'brain', '.deep_stats_cache.json'),
  join(resolveGeminiBaseDir(), 'antigravity-idea', 'brain', '.deep_stats_cache.json'),
  ...BRAIN_DIRS.map((dir) => join(dir, '.deep_stats_cache.json')),
]);

export function refreshDynamicProductDataRoots({ force = false, nowMs = Date.now() } = {}) {
  const baseDir = resolveOrcaAgySessionsBaseDir();
  if (!force && nowMs - orcaDynamicRootsRefreshMemo.lastCheckedMs < ORCA_DYNAMIC_ROOTS_REFRESH_TTL_MS) {
    return false;
  }
  orcaDynamicRootsRefreshMemo.lastCheckedMs = nowMs;
  let dirSig = '';
  if (baseDir) {
    try {
      const st = statSync(baseDir, { throwIfNoEntry: false });
      dirSig = st ? `${Math.floor(Number(st.mtimeMs || 0))}:${Number(st.size || 0)}` : 'missing';
    } catch {
      dirSig = 'err';
    }
  }
  if (
    !force &&
    !orcaDynamicRootsRefreshMemo.hasPendingSubdirs &&
    orcaDynamicRootsRefreshMemo.lastBaseDir === baseDir &&
    orcaDynamicRootsRefreshMemo.lastDirSig === dirSig
  ) {
    return false;
  }
  orcaDynamicRootsRefreshMemo.lastBaseDir = baseDir;
  orcaDynamicRootsRefreshMemo.lastDirSig = dirSig;

  const nextRoots = resolveAllProductDataRoots();
  let hasPendingSubdirs = false;
  if (baseDir && existsSync(baseDir)) {
    try {
      const subEntries = readdirSync(baseDir, { withFileTypes: true });
      const knownSet = new Set(nextRoots);
      for (const entry of subEntries || []) {
        const name = typeof entry === 'string' ? entry : String(entry?.name || '');
        if (!name || name.startsWith('.')) continue;
        if (typeof entry !== 'string' && typeof entry?.isDirectory === 'function' && !entry.isDirectory()) {
          continue;
        }
        if (!knownSet.has(join(baseDir, name))) {
          hasPendingSubdirs = true;
          break;
        }
      }
    } catch {
      hasPendingSubdirs = false;
    }
  }
  orcaDynamicRootsRefreshMemo.hasPendingSubdirs = hasPendingSubdirs;
  const changed = replaceArrayInPlace(PRODUCT_DATA_ROOTS, nextRoots);
  if (!changed) return false;

  const nextConvDirs = PRODUCT_DATA_ROOTS.map((root) => join(root, 'conversations'));
  const nextBrainDirs = PRODUCT_DATA_ROOTS.map((root) => join(root, 'brain'));
  const nextAnnDirs = PRODUCT_DATA_ROOTS.map((root) => join(root, 'annotations'));
  const nextDaemonDirs = dedupeDirCandidates([
    join(resolveGeminiBaseDir(), 'antigravity-cli', 'daemon'),
    ...PRODUCT_DATA_ROOTS.map((root) => join(root, 'daemon')),
  ]);
  const nextDeepStats = dedupeDirCandidates([
    join(resolveGeminiBaseDir(), 'antigravity-ide', 'brain', '.deep_stats_cache.json'),
    join(resolveGeminiBaseDir(), 'antigravity-cli', 'brain', '.deep_stats_cache.json'),
    join(resolveGeminiBaseDir(), 'antigravity', 'brain', '.deep_stats_cache.json'),
    join(resolveGeminiBaseDir(), 'antigravity-idea', 'brain', '.deep_stats_cache.json'),
    ...nextBrainDirs.map((dir) => join(dir, '.deep_stats_cache.json')),
  ]);

  replaceArrayInPlace(CONVERSATION_DIRS, nextConvDirs);
  replaceArrayInPlace(BRAIN_DIRS, nextBrainDirs);
  replaceArrayInPlace(ANNOTATION_DIRS, nextAnnDirs);
  replaceArrayInPlace(DAEMON_DIRS, nextDaemonDirs);
  replaceArrayInPlace(DEEP_STATS_CACHE_CANDIDATES, nextDeepStats);
  return true;
}

/**
 * Antigravity 本地 Language Server Connect RPC 端点与鉴权 Token（支持环境变量静态注入与进程/守护文件动态发现）。
 */
const rawLsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
const LS_PROTOCOL = /^https:\/\//i.test(rawLsAddr) ? 'https' : 'http';
export const LS_ADDR = rawLsAddr.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
export const LS_BASE_URL = LS_ADDR ? `${LS_PROTOCOL}://${LS_ADDR}` : '';
export const CSRF_TOKEN =
  process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;

export const lsRuntimeEndpoint = {
  addr: LS_ADDR,
  baseUrl: LS_BASE_URL,
  csrfToken: CSRF_TOKEN || '',
  isDynamic: false,
};

/**
 * 动态更新运行时 Language Server / Hub RPC 连接端点与 CSRF 令牌。
 *
 * @param {string} nextAddr
 * @param {string} nextCsrfToken
 * @param {{ isDynamic?: boolean }} [opts]
 */
export function setLsRuntimeEndpoint(nextAddr, nextCsrfToken, { isDynamic = true } = {}) {
  const raw = String(nextAddr || '').trim();
  const proto = /^https:\/\//i.test(raw) ? 'https' : 'http';
  const cleanAddr = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  lsRuntimeEndpoint.addr = cleanAddr;
  lsRuntimeEndpoint.baseUrl = cleanAddr ? `${proto}://${cleanAddr}` : '';
  lsRuntimeEndpoint.csrfToken = String(nextCsrfToken || '').trim();
  lsRuntimeEndpoint.isDynamic = Boolean(cleanAddr && isDynamic);
}

/** 官方配额摘要 10 秒短期缓存与失败退避冷却记录。 */
export const quotaSummaryCache = {
  ts: 0,
  lastAttemptTs: 0,
  accountName: '',
  accountGeneration: 0,
  data: null,
  error: null,
};

let cachedHostProcVersion = null;

/**
 * 判断当前进程是否运行在 WSL / WSL2 Linux 子系统内。
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   procVersion?: string | null,
 *   readProcVersion?: (() => string) | null,
 * }} [options]
 * @returns {boolean}
 */
export function isWslEnvironment({
  platform = process.platform,
  env = process.env,
  procVersion = null,
  readProcVersion = null,
} = {}) {
  if (platform !== 'linux') return false;
  if (String(env?.WSL_DISTRO_NAME || '').trim() || String(env?.WSL_INTEROP || '').trim()) {
    return true;
  }
  if (typeof procVersion === 'string') {
    return /microsoft|wsl/i.test(procVersion);
  }
  if (typeof readProcVersion === 'function') {
    try {
      return /microsoft|wsl/i.test(String(readProcVersion() || ''));
    } catch {
      return false;
    }
  }
  if (process.platform !== 'linux' || env !== process.env) return false;
  if (cachedHostProcVersion === null) {
    try {
      cachedHostProcVersion = existsSync('/proc/version')
        ? String(readFileSync('/proc/version', 'utf8') || '')
        : '';
    } catch {
      cachedHostProcVersion = '';
    }
  }
  return /microsoft|wsl/i.test(cachedHostProcVersion);
}

const REMOTE_SERVER_PATH_RE =
  /(?:^|[\\/])\.?(?:antigravity(?:[-_]ide)?|vscode)-server(?:[\\/]|$)/i;

/**
 * 识别当前 Sidecar 是否运行于无本机桌面 GUI 的远端环境（WSL2 / Remote SSH / `antigravity-server`）。
 * 严格避免误判常规本地 Linux 桌面会话（含本机桌面终端或集成终端启动的桌面客户端）。
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   procVersion?: string | null,
 *   readProcVersion?: (() => string) | null,
 *   execPath?: string | null,
 * }} [options]
 * @returns {{
 *   isWslRemote: boolean,
 *   isRemoteSsh: boolean,
 *   isRemoteHost: boolean,
 *   remoteKind: 'wsl' | 'ssh' | '',
 * }}
 */
export function detectRemoteHostEnvironment({
  env = process.env,
  platform = process.platform,
  procVersion = null,
  readProcVersion = null,
  execPath = null,
} = {}) {
  const isWslRemote = isWslEnvironment({ platform, env, procVersion, readProcVersion });
  const hasSshSessionEnv = Boolean(
    String(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY || '').trim()
  );
  const hasExplicitRemoteFlag = /^(?:1|true)$/i.test(String(env?.ANTIGRAVITY_REMOTE || '').trim());
  const effectiveExecPath =
    typeof execPath === 'string'
      ? execPath
      : env === process.env && typeof process !== 'undefined'
        ? String(process.execPath || '')
        : '';
  const hasRemoteServerPath = [
    effectiveExecPath,
    env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
    env?.ANTIGRAVITY_AGENTAPI_EXE,
    env?.USAGE_MONITOR_HOST_EXE,
    env?.CHROME_DEVTOOLS_MCP_JS,
    env?.VSCODE_AGENT_FOLDER,
  ].some((rawPath) => REMOTE_SERVER_PATH_RE.test(String(rawPath || '').trim()));
  const hasHeadlessVsCodeRemoteIpc = Boolean(
    platform === 'linux' &&
      !String(env?.DISPLAY || '').trim() &&
      !String(env?.WAYLAND_DISPLAY || '').trim() &&
      String(env?.VSCODE_IPC_HOOK_CLI || '').trim()
  );

  const isRemoteSsh = Boolean(
    hasSshSessionEnv || hasExplicitRemoteFlag || hasRemoteServerPath || hasHeadlessVsCodeRemoteIpc
  );
  const isRemoteHost = Boolean(isWslRemote || isRemoteSsh);
  const remoteKind = isWslRemote ? 'wsl' : isRemoteSsh ? 'ssh' : '';

  return {
    isWslRemote,
    isRemoteSsh,
    isRemoteHost,
    remoteKind,
  };
}
