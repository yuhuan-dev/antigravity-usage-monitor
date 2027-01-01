import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { startBridgeDaemon } from '../bridge-daemon.mjs';
import { createAccountQuotaHistoryTracker } from '../backend/quota/account-history.mjs';
import { createQuotaReservationTracker } from '../backend/quota/reservation-tracker.mjs';

test('bridge-only shutdown flushes each tracker before normal and forced exits', async () => {
  for (const stalled of [false, true]) {
    const calls = [];
    const proc = new EventEmitter();
    proc.stdin = Object.assign(new EventEmitter(), { setEncoding() {}, resume() {} });
    proc.exit = code => proc.emit('exit', code);
    const runtime = {
      bootWindowBridgeRuntime: () => ({ stop: () => stalled ? new Promise(() => {}) : undefined }),
      setStandalonePortListener() {}, parseStandaloneCliArgs: () => ({}),
      normalizeStandalonePort: () => 0, loadSettings: () => ({}),
      async stopLocalBackgroundCacheRebuild() {},
      flushAccountQuotaHistoryNow() { calls.push('history'); throw new Error('busy'); },
      flushQuotaReservationStateNow() { calls.push('reservation'); },
      flushSafetyMonitorStateNow() { calls.push('safety'); },
    };
    let force;
    const start = runInNewContext(`(${startBridgeDaemon.toString().replaceAll('import(', 'load(')})`, {
      process: proc, load: () => runtime, setInterval: () => ({}), clearInterval() {},
      setTimeout(fn) { force = fn; return {}; }, clearTimeout() {},
    });
    await start();
    const exited = once(proc, 'exit');
    proc.stdin.emit('data', 'SHUTDOWN_STANDBY\n');
    proc.stdin.emit('end');
    if (stalled) force();
    assert.deepEqual(await exited, [0]);
    assert.deepEqual(calls, ['history', 'reservation', 'safety']);
  }
});

test('failed state writes remain dirty until a successful flush or trailing retry', async () => {
  const nowMs = Date.now();
  for (const create of [createAccountQuotaHistoryTracker, createQuotaReservationTracker]) {
    let attempts = 0;
    const tracker = create({
      persistMinIntervalMs: 20, enableTrailingTimer: true,
      saveState() {
        attempts++;
        if (attempts === 1) return false;
        if (attempts === 2) throw new Error('locked');
      },
    });
    if (tracker.recordSnapshot) {
      tracker.recordSnapshot('io@example.com', [{ poolKey: 'Gemini', remainingPct: 95 }], nowMs);
    } else {
      tracker.observeBucket({
        bucketKey: 'local::io@example.com::Gemini::5h', officialUsedPct: 4, resetTimeMs: nowMs + 3600_000,
        quotaFetchedAtMs: nowMs, cycleCostUsd: 4, poolLastActivityMs: nowMs, nowMs,
      });
    }
    assert.equal(attempts, 1, create.name);
    tracker.flush();
    assert.equal(attempts, 2, create.name);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(attempts, 3, create.name);
    tracker.flush();
    assert.equal(attempts, 3, create.name);
    tracker.reset();
  }
});
