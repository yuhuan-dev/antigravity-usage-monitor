import { readdirSync, watch } from 'node:fs';

// Directory notifications identify the session to refresh. Reconcile periodically for
// dropped events and on every read when the filesystem cannot provide a watcher.
const RECONCILE_MS = 60_000;
const MAX_DIRECTORIES = 24;
const directories = new Map();

function forgetDirectory(path) {
  const state = directories.get(path);
  directories.delete(path);
  state?.watcher?.close();
}

export function clearSessionArtifactIndex() {
  for (const path of directories.keys()) forgetDirectory(path);
}

function trackDirectory(path, identity, recursive, classify) {
  if (directories.size >= MAX_DIRECTORIES) forgetDirectory(directories.keys().next().value);
  const state = {
    identity,
    names: new Set(),
    sessions: new Map(),
    dirty: new Set(),
    watcher: null,
    lastFull: 0,
    listingStamp: '',
  };
  directories.set(path, state);
  try {
    state.watcher = watch(path, { recursive, persistent: false }, (_event, filename) => {
      if (!filename) {
        state.lastFull = 0;
        return;
      }
      const name = String(filename).split(/[\\/]/, 1)[0];
      if (classify(name)) state.dirty.add(name);
    });
    state.watcher.on('close', () => { state.watcher = null; });
    state.watcher.on('error', () => {
      if (directories.get(path) === state) forgetDirectory(path);
    });
  } catch {
    // Polling also covers filesystems without recursive watch support.
  }
  return state;
}

export function readSessionArtifactDirectory(check, { recursive = false, classify, read }) {
  const { path, stat } = check;
  if (!check.ok || !check.exists || !stat?.isDirectory()) {
    forgetDirectory(path);
    return new Map();
  }
  const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':');
  let state = directories.get(path);
  if (state?.identity !== identity) {
    forgetDirectory(path);
    state = trackDirectory(path, identity, recursive, classify);
  }
  const now = Date.now();
  const full = !state.watcher || !state.lastFull || now - state.lastFull >= RECONCILE_MS;
  const stamp = [stat.mtimeMs, stat.ctimeMs].join(':');
  if (full || stamp !== state.listingStamp) {
    let names;
    try {
      names = new Set(readdirSync(path).filter(classify));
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
    const { id, kind } = classify(name);
    const next = read(path, name);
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
