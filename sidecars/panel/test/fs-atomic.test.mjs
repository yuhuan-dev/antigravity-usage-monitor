import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { writeBufferFileAtomicSync, writeTextFileAtomicSync } from '../backend/core/fs-atomic.mjs';

test('atomic temporary names are unique across calls and workers sharing a PID', async () => {
  const paths = [];
  const ops = { mkdirFn() {}, writeFn(path) { paths.push(path); }, renameFn() {} };
  writeTextFileAtomicSync('index', 'first', ops);
  writeBufferFileAtomicSync('index', Buffer.from('second'), ops);
  const seq = (path) => Number(path.split('-').at(-1));
  assert.equal(seq(paths[1]), seq(paths[0]) + 1);
  const moduleUrl = new URL('../backend/core/fs-atomic.mjs', import.meta.url).href;
  const workerPath = async () => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      import(workerData).then(({ writeTextFileAtomicSync }) => {
        writeTextFileAtomicSync('index', 'worker', {
          mkdirFn() {}, writeFn(path) { parentPort.postMessage(path); }, renameFn() {},
        });
      });
    `, { eval: true, workerData: moduleUrl });
    const [path] = await once(worker, 'message');
    return path;
  };
  const workers = await Promise.all([workerPath(), workerPath()]);
  assert.equal(new Set([...paths, ...workers]).size, 4);
});

test('atomic text and migration writes preserve the destination on partial writes and failed renames', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'index');
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
  writeFileSync(path, 'original');
  for (const [write, data] of [[writeTextFileAtomicSync, 'next'], [writeBufferFileAtomicSync, Buffer.from([0, 255])]]) {
    const full = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    assert.throws(() => write(path, data, {
      writeFn(file, content) {
        writeFileSync(file, content.slice(0, 1));
        throw full;
      },
    }), (err) => err === full);
    assert.equal(readFileSync(path, 'utf8'), 'original');
    assert.deepEqual(readdirSync(dir), ['index']);
    for (const code of ['EXDEV', 'EBUSY']) {
      let attempts = 0;
      assert.throws(() => write(path, data, {
        renameFn() {
          attempts++;
          throw Object.assign(new Error(code), { code });
        },
      }), { code });
      assert.equal(attempts, code === 'EBUSY' && process.platform === 'win32' ? 5 : 1);
      assert.equal(readFileSync(path, 'utf8'), 'original');
      assert.deepEqual(readdirSync(dir), ['index']);
    }
  }
  if (process.platform === 'win32') {
    const waits = wait.mock.calls.map((call) => call.arguments[0]);
    assert.equal(waits[0].byteLength, 4);
    assert.equal(new Set(waits).size, 1);
  }
});

test('atomic binary replacement retries only the Windows rename and preserves every byte', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-binary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'index.pb');
  const bytes = Buffer.from([255, 0, 128, 1]);
  const writeFn = t.mock.fn(writeFileSync);
  let locked = process.platform === 'win32';
  writeBufferFileAtomicSync(path, bytes, {
    writeFn,
    renameFn(from, to) {
      if (locked) {
        locked = false;
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      renameSync(from, to);
    },
  });
  assert.equal(writeFn.mock.callCount(), 1);
  assert.deepEqual(readFileSync(path), bytes);
});
