/**
 * @fileoverview 基于 `fs.watch` 目录变更通知与定期对账的会话产物目录增量索引 (`artifact-index.mjs`)。
 *
 * 目录通知用于精准定位需要刷新的单个会话；若文件系统不支持递归监听、监听出错或事件丢失，
 * 则自动降级并在 60 秒对账周期内全量核对，确保跨平台一致可靠。
 */

import { readdirSync, watch } from 'node:fs';

const SESSION_ARTIFACT_RECONCILE_MS = 60_000;
const SESSION_ARTIFACT_MAX_DIRS = 24;
const sessionArtifactDirectories = new Map();

function closeSessionArtifactWatcher(watcher) {
  if (!watcher) return;
  try {
    watcher.close();
  } catch {
    // 忽略已关闭或失效的目录监听
  }
}

function forgetSessionArtifactDir(dirPath) {
  const state = sessionArtifactDirectories.get(dirPath);
  sessionArtifactDirectories.delete(dirPath);
  if (!state) return;
  const watcher = state.watcher;
  state.watcher = null;
  closeSessionArtifactWatcher(watcher);
}

export function clearSessionArtifactIndex() {
  for (const dirPath of Array.from(sessionArtifactDirectories.keys())) {
    forgetSessionArtifactDir(dirPath);
  }
}

function attachSessionArtifactWatcher(dirPath, state, recursive, classify) {
  if (state.watcher || state.watchDisabled) return;
  let watcher = null;
  try {
    watcher = watch(dirPath, { recursive, persistent: false }, (_event, filename) => {
      if (state.watcher !== watcher || sessionArtifactDirectories.get(dirPath) !== state) return;
      if (!filename) {
        state.lastFull = 0;
        return;
      }
      const name = String(filename).split(/[\\/]/, 1)[0];
      if (classify(name)) state.dirty.add(name);
    });
    watcher.on('close', () => {
      if (state.watcher !== watcher) return;
      state.watcher = null;
      state.lastFull = 0;
      state.watchCooldownAt = Date.now();
    });
    watcher.on('error', () => {
      if (state.watcher !== watcher) return;
      state.watcher = null;
      state.lastFull = 0;
      state.watchCooldownAt = Date.now();
      closeSessionArtifactWatcher(watcher);
    });
    state.watcher = watcher;
    state.watchCooldownAt = 0;
  } catch {
    closeSessionArtifactWatcher(watcher);
    // 不支持递归 watch 或目录不可监听时，在该目录身份内不再重试，退回按次轮询
    state.watchDisabled = true;
  }
}

function trackSessionArtifactDir(dirPath, identity, recursive, classify) {
  if (sessionArtifactDirectories.size >= SESSION_ARTIFACT_MAX_DIRS) {
    forgetSessionArtifactDir(sessionArtifactDirectories.keys().next().value);
  }
  const state = {
    identity,
    names: new Set(),
    sessions: new Map(),
    dirty: new Set(),
    watcher: null,
    watchDisabled: false,
    watchCooldownAt: 0,
    lastFull: 0,
    listingStamp: '',
  };
  sessionArtifactDirectories.set(dirPath, state);
  attachSessionArtifactWatcher(dirPath, state, recursive, classify);
  return state;
}

export function readSessionArtifactDirectory(check, { recursive = false, classify, read }) {
  const { path: dirPath, stat } = check;
  if (!check.ok || !check.exists || !stat?.isDirectory()) {
    forgetSessionArtifactDir(dirPath);
    return new Map();
  }
  const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':');
  let state = sessionArtifactDirectories.get(dirPath);
  const now = Date.now();
  if (state?.identity !== identity) {
    forgetSessionArtifactDir(dirPath);
    state = trackSessionArtifactDir(dirPath, identity, recursive, classify);
  } else {
    // 命中时移到 Map 尾部，使 24 目录上限按 LRU 而非 FIFO 淘汰
    sessionArtifactDirectories.delete(dirPath);
    sessionArtifactDirectories.set(dirPath, state);
    const inWatchCooldown =
      state.watchCooldownAt > 0 &&
      now >= state.watchCooldownAt &&
      now - state.watchCooldownAt < SESSION_ARTIFACT_RECONCILE_MS;
    if (!state.watcher && !state.watchDisabled && !inWatchCooldown) {
      attachSessionArtifactWatcher(dirPath, state, recursive, classify);
      if (state.watcher) state.lastFull = 0;
    }
  }
  const full =
    !state.watcher ||
    !state.lastFull ||
    now < state.lastFull ||
    now - state.lastFull >= SESSION_ARTIFACT_RECONCILE_MS;
  const stamp = [stat.mtimeMs, stat.ctimeMs].join(':');
  if (full || stamp !== state.listingStamp) {
    let names;
    try {
      names = new Set(readdirSync(dirPath).filter(classify));
    } catch {
      state.lastFull = 0;
      return new Map();
    }
    for (const name of state.names) {
      if (!names.has(name)) state.dirty.add(name);
    }
    for (const name of names) {
      if (full || !state.names.has(name)) state.dirty.add(name);
    }
    state.listingStamp = stamp;
    if (full) state.lastFull = now;
  }
  for (const name of state.dirty) {
    const classified = classify(name);
    if (!classified) continue;
    const { id, kind } = classified;
    const next = read(dirPath, name);
    if (!next && !state.names.has(name)) continue;
    if (next) state.names.add(name);
    else state.names.delete(name);
    const session = { ...state.sessions.get(id) };
    if (next) session[kind] = { ...next, name };
    else if (!session[kind] || session[kind].name === name) delete session[kind];
    if (Object.keys(session).length) state.sessions.set(id, session);
    else state.sessions.delete(id);
  }
  state.dirty.clear();
  return state.sessions;
}
