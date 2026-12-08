import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import {
  DEFAULT_HOVER_METRICS,
  DEFAULT_OVERVIEW_METRIC_ROWS,
  DEFAULT_OVERVIEW_METRIC_SIZES,
  DEFAULT_OVERVIEW_METRICS,
  DEFAULT_OVERVIEW_MODULES,
  OVERVIEW_MODULE_KEYS,
  normalizeHoverMetrics,
  normalizeHoverModules,
  normalizeOverviewModules,
  packMetricBentoLayout,
} from '../shared/settings-normalization.mjs';
import { scaleBucketsExact } from '../shared/telemetry-display-rules.mjs';
import { formatQuotaPoolLabel, formatTokensPrecise, formatUsd } from '../src/core/formatters.js';
import { i18nStore, setI18nLanguage, t as tr } from '../src/i18n/index.js';
import { OVERVIEW_WIDGET_REGISTRY } from '../src/registries/widgetRegistry.js';
import { UsageSummaryWidget } from '../src/components/widgets/UsageSummaryWidget.js';

function withMockDom(t) {
  const prevDoc = globalThis.document;
  const prevWindow = globalThis.window;
  const prevLanguage = i18nStore.getState().language;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  setI18nLanguage('zh-CN');
  t.after(() => {
    setI18nLanguage(prevLanguage);
    globalThis.document = prevDoc;
    globalThis.window = prevWindow;
  });
  return document;
}

function hourlySeries(dayStartMs, tokensByHour) {
  return tokensByHour.map((tokens, hour) => ({
    index: hour,
    startMs: dayStartMs + hour * 3_600_000,
    endMs: dayStartMs + (hour + 1) * 3_600_000,
    granularity: 'hour',
    label: `${String(hour).padStart(2, '0')}:00`,
    fullLabel: `${String(hour).padStart(2, '0')}:00`,
    tokens,
    calls: tokens > 0 ? 1 : 0,
    costUsd: 0,
  }));
}

test('usage_summary is a registered overview module and appended to the default module list', () => {
  assert.ok(OVERVIEW_MODULE_KEYS.includes('usage_summary'));
  assert.equal(DEFAULT_OVERVIEW_MODULES.at(-1), 'usage_summary');
  assert.deepEqual(normalizeOverviewModules(['usage_summary', 'metrics', 'usage_summary']), [
    'usage_summary',
    'metrics',
  ]);
  // Saved lists that predate the module keep their exact order (the module is opt-in for them).
  assert.deepEqual(normalizeOverviewModules(['metrics', 'context', 'quotas', 'live_tasks']), [
    'metrics',
    'context',
    'quotas',
    'live_tasks',
  ]);
  assert.deepEqual(normalizeHoverModules(['usage_summary']), ['usage_summary']);
  assert.equal(OVERVIEW_WIDGET_REGISTRY.usage_summary.labelKey, 'module.usage_summary');
});

test('default overview metrics all fit the default one-row bento grid and hover keeps its own defaults', () => {
  assert.ok(DEFAULT_OVERVIEW_METRICS.includes('cache_hit'));
  const layout = packMetricBentoLayout({
    rows: DEFAULT_OVERVIEW_METRIC_ROWS,
    metrics: DEFAULT_OVERVIEW_METRICS,
    sizes: DEFAULT_OVERVIEW_METRIC_SIZES,
  });
  assert.deepEqual(layout.overflowKeys, [], 'no default metric is silently dropped');
  assert.equal(layout.placements.length, DEFAULT_OVERVIEW_METRICS.length);
  assert.deepEqual(normalizeHoverMetrics(undefined), [...DEFAULT_HOVER_METRICS]);
  assert.deepEqual(DEFAULT_OVERVIEW_MODULES.slice(0, 2), ['metrics', 'live_tasks']);
});

test('UsageSummaryWidget renders totals, cost, cache rate, mix legend and range badge from telemetry.consumption', (t) => {
  withMockDom(t);
  const widget = OVERVIEW_WIDGET_REGISTRY.usage_summary.create({ mode: 'overview' });
  t.after(() => widget.destroy());
  const { el } = widget;
  assert.ok(el.classList.contains('usage-summary-panel'));

  const account = {
    calls: 662,
    totalTokens: 185_770_000,
    inputTokens: 10_600_000,
    cacheReadTokens: 173_970_000,
    outputTokens: 1_200_000,
    responseTokens: 700_000,
    thinkingTokens: 500_000,
    costUsd: 59.05,
    cacheHitPct: 94.3,
  };
  const dayStart = new Date(2026, 11, 8).getTime();
  widget.refs.update({
    data: {
      settings: { displayCurrency: 'USD' },
      consumption: {
        revision: 7,
        selectedRange: { key: 'today', label: '今日' },
        account,
        trendSeries: hourlySeries(dayStart, [0, 0, 1_000_000, 4_000_000, 2_500_000]),
      },
    },
  });

  assert.equal(el.querySelector('.panel-title').textContent, '用量概览今天');
  const values = el.querySelectorAll('.usage-summary-value').map((n) => n.textContent);
  assert.deepEqual(values, [formatTokensPrecise(185_770_000), formatUsd(59.05), '94.3%']);
  const subs = el.querySelectorAll('.usage-summary-sub');
  assert.equal(subs[0].textContent, '662 次');
  assert.equal(subs[2].textContent, `命中 ${formatTokensPrecise(173_970_000)}`);

  const scaled = scaleBucketsExact(
    { in: account.inputTokens, cache: account.cacheReadTokens, out: account.outputTokens },
    ['in', 'cache', 'out'],
    1000
  );
  const legendPcts = el.querySelectorAll('.usage-summary-legend-item b').map((n) => n.textContent);
  assert.deepEqual(legendPcts, [
    `${+(scaled.in / 10).toFixed(1)}%`,
    `${+(scaled.cache / 10).toFixed(1)}%`,
    `${+(scaled.out / 10).toFixed(1)}%`,
  ]);
  const segWidths = el
    .querySelectorAll('.cons-seg-bar .progress-seg')
    .map((seg) => Number.parseFloat(String(seg.style.getPropertyValue('--seg-w')).replace('%', '')) || 0);
  assert.ok(Math.abs(segWidths.reduce((a, b) => a + b, 0) - 100) < 0.5, 'mix bar fills the full width');

  // Range badge follows the usage page selection instead of hard-coding "today".
  widget.refs.update({
    data: {
      consumption: {
        revision: 8,
        selectedRange: { key: '7d', label: '7天' },
        account: { ...account, calls: 0, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheHitPct: 0 },
        trendSeries: [],
      },
    },
  });
  assert.equal(el.querySelector('.cons-badge').textContent, '7天');
  assert.deepEqual(
    el.querySelectorAll('.usage-summary-value').map((n) => n.textContent),
    [formatTokensPrecise(0), formatUsd(0), '0%']
  );
  assert.deepEqual(
    el.querySelectorAll('.usage-summary-legend-item b').map((n) => n.textContent),
    ['0%', '0%', '0%']
  );
});

function segWidthOf(el, cls) {
  const seg = el.querySelectorAll('.cons-seg-bar .progress-seg').find((n) => n.classList.contains(cls));
  return Number.parseFloat(String(seg.style.getPropertyValue('--seg-w')).replace('%', '')) || 0;
}

test('UsageSummaryWidget mix bar uses the same input / cache / output buckets as its legend', (t) => {
  withMockDom(t);
  const widget = UsageSummaryWidget();
  t.after(() => widget.destroy());
  const { el } = widget;
  const render = (account) =>
    widget.refs.update({
      data: { consumption: { revision: 1, selectedRange: { key: 'today' }, account, trendSeries: [] } },
    });

  // Heavy thinking: the output legend and the output-coloured segment must agree (80%).
  render({ totalTokens: 100, inputTokens: 20, cacheReadTokens: 0, outputTokens: 80, responseTokens: 20, thinkingTokens: 60 });
  assert.equal(el.querySelectorAll('.usage-summary-legend-item b')[2].textContent, '80%');
  assert.ok(Math.abs(segWidthOf(el, 'seg-output') - 80) < 0.01);
  assert.equal(segWidthOf(el, 'seg-thinking'), 0);

  // No response/thinking split in the payload: output still shows up on the bar.
  render({ totalTokens: 100, inputTokens: 20, cacheReadTokens: 0, outputTokens: 80 });
  assert.ok(Math.abs(segWidthOf(el, 'seg-output') - 80) < 0.01);
  assert.ok(Math.abs(segWidthOf(el, 'seg-input') - 20) < 0.01);

  // Only the split is present: output falls back to response + thinking.
  render({ totalTokens: 100, inputTokens: 20, cacheReadTokens: 0, responseTokens: 30, thinkingTokens: 50 });
  assert.equal(el.querySelectorAll('.usage-summary-legend-item b')[2].textContent, '80%');
  assert.ok(Math.abs(segWidthOf(el, 'seg-output') - 80) < 0.01);
});

test('UsageSummaryWidget cycle badge matches the usage page (fallback week, custom weekly limit, quota pool)', (t) => {
  withMockDom(t);
  const widget = UsageSummaryWidget();
  t.after(() => widget.destroy());
  const badge = () => widget.el.querySelector('.cons-badge').textContent;
  const render = (selectedRange, settings = {}) =>
    widget.refs.update({ data: { settings, consumption: { revision: 1, selectedRange, account: {}, trendSeries: [] } } });

  render({ key: 'cycle', label: '周期' });
  assert.equal(badge(), tr('cons.currentCycle'));

  render({ key: 'cycle', label: '本周', isFallbackWeek: true });
  assert.equal(badge(), tr('cons.cycleFallbackWeek'));

  render({ key: 'cycle', label: '周期' }, { weeklyLimitMode: 'custom_tokens' });
  assert.equal(badge(), tr('cons.cycleFallbackWeek'));

  render({ key: 'cycle', label: '周期', pool: 'gemini', poolLabel: 'Gemini' });
  assert.equal(badge(), `${tr('cons.currentCycle')} · ${formatQuotaPoolLabel('Gemini')}`);

  render({ key: 'cycle', label: '周期', pool: 'all' });
  assert.equal(badge(), tr('cons.currentCycle'));
});

test('UsageSummaryWidget tolerates missing consumption and stays a standalone component', (t) => {
  withMockDom(t);
  const widget = UsageSummaryWidget();
  widget.refs.update({ data: null });
  widget.refs.update({});
  assert.equal(widget.el.querySelector('.cons-badge').textContent, '今天');
  assert.equal(widget.el.querySelectorAll('.usage-summary-value')[0].textContent, formatTokensPrecise(0));
  widget.destroy();
  widget.destroy();
});
