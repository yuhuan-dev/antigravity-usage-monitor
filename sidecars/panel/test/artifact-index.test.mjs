import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';

function createArtifactIndexFixture({ throwOnWatch = false, closeThrows = false, emitCloseOnClose = true } = {}) {
  let now = 100_000;
  let watchAttempts = 0;
  let shouldThrowOnWatch = throwOnWatch;
  let readCalls = 0;
  const watchers = [];
  const dirNames = new Map();
  const context = {
    Date: { now: () => now },
    readdirSync: (dirPath) => dirNames.get(dirPath) || [],
    watch: (dirPath, opts, listener) => {
      watchAttempts += 1;
      if (shouldThrowOnWatch) throw new Error('watch unsupported');
      const w = new EventEmitter();
      w.dirPath = dirPath;
      w.opts = opts;
      w.closed = false;
      w.trigger = (eventType, filename) => listener?.(eventType, filename);
      w.close = () => {
        w.closed = true;
        if (closeThrows) throw new Error('already closed');
        if (emitCloseOnClose) w.emit('close');
      };
      watchers.push(w);
      return w;
    },
  };
  const source = readFileSync(new URL('../backend/sessions/artifact-index.mjs', import.meta.url), 'utf8');
  const mod = runInNewContext(
    stripModuleSyntax(source) + '\n({ readSessionArtifactDirectory, clearSessionArtifactIndex });',
    context
  );
  const makeCheck = (dirPath, { ino = 1, mtimeMs = 10 } = {}) => ({
    ok: true,
    exists: true,
    path: dirPath,
    stat: { dev: 1, ino, birthtimeMs: 1, mtimeMs, ctimeMs: mtimeMs, isDirectory: () => true },
  });
  const readOpts = {
    recursive: true,
    classify: (name) => (name.endsWith('.db') ? { id: name, kind: 'db' } : null),
    read: (_dir, name) => {
      readCalls += 1;
      return { size: readCalls, file: name };
    },
  };
  return {
    mod,
    watchers,
    dirNames,
    makeCheck,
    readOpts,
    advance: (ms) => { now += ms; },
    setNow: (ts) => { now = ts; },
    setThrowOnWatch: (val) => { shouldThrowOnWatch = val; },
    readCalls: () => readCalls,
    watchAttempts: () => watchAttempts,
  };
}

test('artifact-index retains exact session map on error, handles throwing close, and recovers after 60s cooldown', () => {
  const f = createArtifactIndexFixture({ closeThrows: true });
  f.dirNames.set('/d1', ['a.db']);
  const first = f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(first.size, 1);
  assert.equal(f.watchers.length, 1);

  f.watchers[0].emit('error', new Error('transient'));
  assert.equal(f.watchers[0].closed, true);
  assert.equal(first.size, 1);

  const duringCooldown = f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(duringCooldown, first);
  assert.equal(f.watchers.length, 1);

  f.advance(60_000);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.watchers.length, 2);
});

test('artifact-index recovers from close, forces full reconcile on reattach, and isolates stale handles', () => {
  const f = createArtifactIndexFixture();
  f.dirNames.set('/d1', ['a.db']);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.watchers.length, 1);

  f.watchers[0].emit('close');
  f.advance(59_999);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.watchers.length, 1);

  // Add b.db without changing mtimeMs: reattach must set lastFull = 0 and pick it up immediately.
  f.dirNames.set('/d1', ['a.db', 'b.db']);
  f.advance(1);
  const recovered = f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.watchers.length, 2);
  assert.equal(recovered.has('b.db'), true);

  // Late events/callbacks on the stale handle must not disturb the active watcher.
  const readsBeforeStale = f.readCalls();
  f.watchers[0].trigger('change', 'ghost.db');
  f.watchers[0].emit('error', new Error('late'));
  f.watchers[0].emit('close');
  assert.equal(f.watchers[1].closed, false);
  assert.equal(f.watchers.length, 2);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.readCalls(), readsBeforeStale);
});

test('artifact-index handles clock rollback, filename parsing, and null-filename invalidation', () => {
  const f = createArtifactIndexFixture();
  f.dirNames.set('/d1', ['a.db']);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  const afterInit = f.readCalls();

  // Cross-platform nested path event marks only the top-level entry dirty.
  f.watchers[0].trigger('change', 'a.db\\wal');
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.readCalls(), afterInit + 1);

  // Null filename triggers a full reconcile on the next read.
  f.dirNames.set('/d1', ['a.db', 'c.db']);
  f.watchers[0].trigger('change', null);
  const afterNull = f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(afterNull.has('c.db'), true);

  // Clock rollback during cooldown immediately clears cooldown rather than stalling.
  f.watchers[0].emit('error', new Error('transient'));
  f.setNow(50_000);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1'), f.readOpts);
  assert.equal(f.watchers.length, 2);
});

test('artifact-index disables watch retries per directory identity after throw and recovers on new inode', () => {
  const f = createArtifactIndexFixture({ throwOnWatch: true });
  f.dirNames.set('/d1', ['a.db']);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1', { ino: 1 }), f.readOpts);
  assert.equal(f.watchAttempts(), 1);
  f.advance(120_000);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1', { ino: 1 }), f.readOpts);
  assert.equal(f.watchAttempts(), 1);

  f.setThrowOnWatch(false);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d1', { ino: 2 }), f.readOpts);
  assert.equal(f.watchAttempts(), 2);
  assert.equal(f.watchers.length, 1);
});

test('artifact-index evicts LRU directory past 24 entries and clearSessionArtifactIndex closes remaining watchers', () => {
  const f = createArtifactIndexFixture();
  for (let i = 0; i < 24; i++) {
    f.dirNames.set(`/d${i}`, [`s${i}.db`]);
    f.mod.readSessionArtifactDirectory(f.makeCheck(`/d${i}`, { ino: i + 1 }), f.readOpts);
  }
  // Touch /d0 so /d1 becomes LRU.
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d0', { ino: 1 }), f.readOpts);
  f.dirNames.set('/d24', ['s24.db']);
  f.mod.readSessionArtifactDirectory(f.makeCheck('/d24', { ino: 25 }), f.readOpts);
  assert.equal(f.watchers[0].closed, false);
  assert.equal(f.watchers[1].closed, true);

  f.mod.clearSessionArtifactIndex();
  assert.ok(f.watchers.every((w) => w.closed));
});
