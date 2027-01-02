import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  PUBLIC_RESET_TTL_MS,
  createPublicResetManager,
  parsePublicResetResponse,
} from '../backend/quota/public-reset.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { createMockDom } from './mock-dom.mjs';

const NOW = Date.parse('2027-01-02T02:00:00.000Z');
const ANNOUNCED_AT = '2027-01-01T22:48:43.000Z';
const response = (patch = {}) => ({
  data: {
    latest_reset: { reset_type: 'full', scope: 'all', announced_at: ANNOUNCED_AT, ...patch },
  },
});

test('parsePublicResetResponse keeps only the time of a full reset for everyone', () => {
  assert.equal(parsePublicResetResponse(response(), NOW), Date.parse(ANNOUNCED_AT));
  assert.equal(parsePublicResetResponse(response({ scope: 'everyone' }), NOW), Date.parse(ANNOUNCED_AT));
  for (const patch of [
    { scope: 'all paid plans' },
    { reset_type: 'banked' },
    { announced_at: 1798843723000 },
    { announced_at: '<img src=x>' },
    { announced_at: '2027-01-03T00:00:00.000Z' },
  ]) {
    assert.equal(parsePublicResetResponse(response(patch), NOW), 0, JSON.stringify(patch));
  }
  assert.equal(parsePublicResetResponse({ data: { latest_reset: null } }, NOW), 0);
  for (const bad of [null, 'text', {}, { data: [] }]) {
    assert.throws(() => parsePublicResetResponse(bad, NOW), /Invalid public reset response/);
  }
});

test('public reset manager asks at most once per 30 minutes, shares the disk cache, and clears on failure', async () => {
  let now = NOW;
  let calls = 0;
  let disk = null;
  let fail = false;
  const create = () =>
    createPublicResetManager({
      cacheFile: 'public_reset_cache.json',
      nowFn: () => now,
      loadJsonFn: () => disk,
      saveJsonFn: (_file, value) => {
        disk = value;
      },
      fetchJsonFn: async () => {
        calls += 1;
        if (fail) throw new Error('offline');
        return response();
      },
    });

  const manager = create();
  assert.equal(manager.getStatus(), null);
  await Promise.all([manager.sync(), manager.sync()]);
  assert.deepEqual(manager.getStatus(), { announcedAtMs: Date.parse(ANNOUNCED_AT) });
  now += PUBLIC_RESET_TTL_MS - 1;
  await manager.sync();
  const second = create();
  await second.sync();
  assert.deepEqual(second.getStatus(), manager.getStatus());
  assert.equal(calls, 1);

  now += 1;
  fail = true;
  await manager.sync();
  assert.equal(manager.getStatus(), null);
  await manager.sync();
  assert.equal(calls, 2);

  now += PUBLIC_RESET_TTL_MS;
  fail = false;
  await manager.sync();
  assert.deepEqual(manager.getStatus(), { announcedAtMs: Date.parse(ANNOUNCED_AT) });
  assert.equal(calls, 3);
});

test('showPublicReset defaults to on and round-trips through settings backup', () => {
  assert.equal(normalizeFullSettings({}).showPublicReset, true);
  const off = normalizeFullSettings({ showPublicReset: false });
  assert.equal(off.showPublicReset, false);
  const parsed = parseImportedSettingsJson(buildExportableSettingsJson(off));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.patch.showPublicReset, false);
});

test('QuotaPoolsWidget links the last public reset under the Gemini pool only', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
    location: { origin: 'http://127.0.0.1:0', href: 'http://127.0.0.1:0/' },
  };
  const { setI18nLanguage } = await import('../src/i18n/index.js');
  const { QuotaPoolsWidget } = await import('../src/components/widgets/QuotaPoolsWidget.js');
  const pool = (poolKey) => ({ poolKey, poolLabel: poolKey, family: poolKey, usedPct: 10, remainingPct: 90 });
  const data = {
    settings: {},
    quotas: { pools: ['Gemini', 'Argon', 'Claude & GPT'].map(pool), weekly: { isOfficial: true } },
    publicReset: { announcedAtMs: Date.now() - 3 * 3600_000 - 60_000 },
  };
  const visibleLinks = (widget) => widget.el.querySelectorAll('.quota-public-reset');
  const widgets = [];

  try {
    setI18nLanguage('en-US');
    const widget = QuotaPoolsWidget();
    widgets.push(widget);
    widget.refs.update({ data, minuteTick: 1 });
    let links = visibleLinks(widget);
    assert.equal(links.length, 1);
    assert.equal(links[0].textContent, 'Last reset for everyone: 3h ago');
    assert.equal(links[0].getAttribute('href'), 'https://gemini-resets.com/?ref=gh-antigravity-usage-monitor');
    assert.equal(links[0].getAttribute('rel'), 'noopener noreferrer');

    setI18nLanguage('zh-CN');
    widget.refs.update({ data, minuteTick: 1 });
    links = visibleLinks(widget);
    assert.equal(links[0].textContent, '上次全员重置：3小时前');
    assert.equal(links[0].getAttribute('href'), 'https://gemini-resets.com/zh-CN?ref=gh-antigravity-usage-monitor');

    widget.refs.update({ data: { ...data, publicReset: null }, minuteTick: 1 });
    assert.equal(visibleLinks(widget).length, 0);

    const hover = QuotaPoolsWidget({ mode: 'hover', compactHover: true });
    widgets.push(hover);
    hover.refs.update({ data, minuteTick: 1 });
    assert.equal(visibleLinks(hover).length, 0);
  } finally {
    for (const widget of widgets) widget.destroy?.();
    setI18nLanguage('zh-CN');
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});
