import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';

function versionFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'um-runtime-version-'));
  const panel = join(root, 'sidecars', 'panel');
  const nested = join(panel, 'backend', 'core');
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(panel, 'shared'));
  const tracked = join(nested, 'sample.mjs');
  const metricFile = join(panel, 'backend', 'metrics', 'measurement.mjs');
  const catalogFile = join(root, 'pricing-catalog.json');
  mkdirSync(dirname(metricFile), { recursive: true });
  writeFileSync(tracked, 'export const sample = 1;');
  writeFileSync(catalogFile, '{}');
  writeFileSync(metricFile, 'export const metric = 1;');
  let now = 10000, reads = 0, stats = 0;
  const context = {
    HERE: panel, LOCAL_CATALOG_FILE: catalogFile, join,
    Date: { now: () => now },
    readdirSync: (...args) => { reads++; return readdirSync(...args); },
    statSync: (...args) => { stats++; return statSync(...args); },
  };
  const source = readFileSync(new URL('../backend/core/runtime-version.mjs', import.meta.url), 'utf8');
  const runtime = runInNewContext(
    stripModuleSyntax(source) + '\n({ computeRuntimeCodeVersion, RUNTIME_CODE_VERSION_TTL_MS });',
    context
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root, panel, nested, tracked, metricFile, catalogFile,
    ttlMs: runtime.RUNTIME_CODE_VERSION_TTL_MS,
    compute: runtime.computeRuntimeCodeVersion,
    advance: ms => { now += ms; },
    counts: () => ({ reads, stats }),
  };
}

test('runtime version computes real stable FNV, caches without I/O, and force reads actual nested candidates', t => {
  const f = versionFixture(t);
  const first = f.compute();
  assert.match(first, /^\d+-3-[0-9a-f]{8}$/);
  const initial = f.counts();
  for (let i = 0; i < 50; i++) assert.equal(f.compute(), first);
  assert.deepEqual(f.counts(), initial);
  assert.equal(f.compute({ force: true }), first);
  assert.ok(f.counts().reads > initial.reads);
  writeFileSync(f.tracked, 'export const sample = 1000000;');
  assert.equal(f.compute(), first);
  assert.notEqual(f.compute({ force: true }), first);
});

test('runtime version observes replaced, created, and removed directories after TTL expiry', t => {
  const f = versionFixture(t);
  const first = f.compute();
  renameSync(f.nested, join(f.root, 'core-old'));
  mkdirSync(f.nested);
  writeFileSync(f.tracked, 'export const recreated = true;');
  f.advance(f.ttlMs);
  const afterReplace = f.compute();
  assert.notEqual(afterReplace, first);
  assert.match(afterReplace, /^\d+-3-[0-9a-f]{8}$/);

  const child = join(f.nested, 'child');
  mkdirSync(child);
  writeFileSync(join(child, 'new.mjs'), 'export const nested = true;');
  f.advance(f.ttlMs);
  const afterCreate = f.compute();
  assert.notEqual(afterCreate, afterReplace);
  assert.match(afterCreate, /^\d+-4-[0-9a-f]{8}$/);

  rmSync(child, { recursive: true });
  f.advance(f.ttlMs);
  const afterRemove = f.compute();
  assert.notEqual(afterRemove, afterCreate);
  assert.match(afterRemove, /^\d+-3-[0-9a-f]{8}$/);
});

test('runtime version uses the 5s TTL and invalidates on clock rollback', t => {
  const f = versionFixture(t);
  assert.equal(f.ttlMs, 5000);
  const first = f.compute(), initial = f.counts();
  writeFileSync(f.tracked, 'export const changedDuringTtl = true;');
  f.advance(f.ttlMs - 1);
  assert.equal(f.compute(), first);
  assert.deepEqual(f.counts(), initial);
  f.advance(1);
  const updated = f.compute();
  assert.notEqual(updated, first);

  writeFileSync(f.tracked, 'export const changedAfterRollback = 123456;');
  f.advance(-1000);
  assert.notEqual(f.compute(), updated);
});

test('runtime version ignores JSON/PS1, data, and symlinks while tracking catalog and code changes', t => {
  const f = versionFixture(t);
  const first = f.compute();
  writeFileSync(join(f.nested, 'aux.json'), '{}');
  writeFileSync(join(f.nested, 'helper.ps1'), 'exit 0');
  mkdirSync(join(f.nested, 'data'));
  writeFileSync(join(f.nested, 'data', 'not-runtime.mjs'), 'irrelevant');
  const external = join(f.root, 'external');
  mkdirSync(external);
  writeFileSync(join(external, 'not-shipped.mjs'), 'irrelevant');
  symlinkSync(external, join(f.nested, 'linked'), 'junction');
  assert.equal(f.compute({ force: true }), first);

  writeFileSync(f.metricFile, 'export const metric = 10000;');
  const afterMetric = f.compute({ force: true });
  assert.notEqual(afterMetric, first);

  writeFileSync(f.catalogFile, '{"updated":true}');
  assert.notEqual(f.compute({ force: true }), afterMetric);
});

test('runtime version native ESM updates on force without opening any fs_event handle', async t => {
  const f = versionFixture(t);
  for (const name of ['paths.mjs', 'runtime-version.mjs']) {
    writeFileSync(join(f.nested, name), readFileSync(new URL(`../backend/core/${name}`, import.meta.url)));
  }
  const script = `
    import { appendFileSync } from 'node:fs';
    import { computeRuntimeCodeVersion } from ${JSON.stringify(pathToFileURL(join(f.nested, 'runtime-version.mjs')).href)};
    const countFsEvents = () => (process.report.getReport().libuv || []).filter(h => h.type === 'fs_event').length;
    const before = computeRuntimeCodeVersion();
    const fsEventsAfterInit = countFsEvents();
    appendFileSync(${JSON.stringify(f.tracked)}, '\\nexport const changed = true;');
    const after = computeRuntimeCodeVersion({ force: true });
    const fsEventsAfterForce = countFsEvents();
    console.log(JSON.stringify({ before, after, fsEventsAfterInit, fsEventsAfterForce }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  const result = JSON.parse(stdout.trim());
  assert.notEqual(result.after, result.before);
  assert.equal(result.fsEventsAfterInit, 0);
  assert.equal(result.fsEventsAfterForce, 0);
});
