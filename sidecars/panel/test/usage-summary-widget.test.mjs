import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockDom } from './mock-dom.mjs';
import {
  BUILT_IN_STRUCTURE_PRESETS,
  DEFAULT_HOVER_METRICS,
  DEFAULT_OVERVIEW_METRIC_ROWS,
  DEFAULT_OVERVIEW_METRIC_SIZES,
  DEFAULT_OVERVIEW_METRICS,
  DEFAULT_OVERVIEW_MODULES,
  HOVER_MODULE_KEYS,
  OVERVIEW_MODULE_KEYS,
  normalizeHoverMetricSizes,
  normalizeHoverMetrics,
  normalizeHoverModules,
  normalizeOverviewMetricSizes,
  normalizeOverviewModules,
  packMetricBentoLayout,
  resolveConsumptionComputeFlags,
} from '../shared/settings-normalization.mjs';
import { scaleBucketsExact } from '../shared/telemetry-display-rules.mjs';
import {
  formatQuotaPoolLabel,
  formatTokensPrecise,
  formatUsd,
  getTokenUnitMode,
  setTokenUnitMode,
} from '../src/core/formatters.js';
import { i18nStore, setI18nLanguage, t as tr } from '../src/i18n/index.js';
import {
  OVERVIEW_WIDGET_REGISTRY,
  getHoverModuleOptions,
  getOverviewModuleOptions,
} from '../src/registries/widgetRegistry.js';
import { UsageSummaryWidget } from '../src/components/widgets/UsageSummaryWidget.js';
import { ContextSegmentMeter } from '../src/components/widgets/ContextSegmentMeter.js';
import { ContextWindowWidget } from '../src/components/widgets/ContextWindowWidget.js';
import { syncOverviewWideSpans } from '../src/views/LiveOverviewView.js';
import { OverviewSettingsSection } from '../src/features/settings/OverviewSettingsSection.js';
import { HoverSettingsSection } from '../src/features/settings/HoverSettingsSection.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { clearConsumptionRangeCache } from '../src/store/telemetryActions.js';
import { buildStructurePreviewTelemetry } from '../src/components/settings/structurePreviewMock.js';
import { parseCssDeclarations } from '../scripts/check-frontend.mjs';

function withMockDom(t, locale = 'zh-CN') {
  const prevDoc = globalThis.document;
  const prevWindow = globalThis.window;
  const prevLanguage = i18nStore.getState().language;
  const prevUnitMode = getTokenUnitMode();
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    document,
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  setI18nLanguage(locale);
  t.after(() => {
    setTokenUnitMode(prevUnitMode);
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
    stepMinutes: 60,
    label: `${String(hour).padStart(2, '0')}:00`,
    fullLabel: `${String(hour).padStart(2, '0')}:00`,
    tokens,
    calls: tokens > 0 ? 1 : 0,
    costUsd: 0,
  }));
}

function dailySeries(dayCount) {
  const start = Date.UTC(2026, 0, 1);
  return Array.from({ length: dayCount }, (_, i) => {
    const startMs = start + i * 86_400_000;
    const d = new Date(startMs);
    const label = `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
    return {
      index: i,
      startMs,
      endMs: startMs + 86_400_000,
      granularity: 'day',
      label,
      fullLabel: `2026-${label}`,
      tokens: (i % 7) * 100_000,
      calls: i % 7,
      costUsd: 0.1 * (i % 7),
    };
  });
}

function permute(arr) {
  if (arr.length <= 1) return [arr];
  const out = [];
  for (let i = 0; i < arr.length; i += 1) {
    const rest = permute([...arr.slice(0, i), ...arr.slice(i + 1)]);
    for (const p of rest) out.push([arr[i], ...p]);
  }
  return out;
}

test('settings normalization separates overview vs hover modules/metrics, protects trend compute, and keeps compact_focus compact', () => {
  assert.deepEqual([...OVERVIEW_MODULE_KEYS], [
    'metrics',
    'context',
    'quotas',
    'live_tasks',
    'usage_summary',
  ]);
  assert.deepEqual([...HOVER_MODULE_KEYS], ['metrics', 'context', 'quotas', 'live_tasks']);
  assert.deepEqual([...DEFAULT_OVERVIEW_MODULES], [
    'metrics',
    'live_tasks',
    'context',
    'quotas',
    'usage_summary',
  ]);
  assert.deepEqual([...DEFAULT_OVERVIEW_METRICS], ['tps', 'ttft', 'step_cost', 'cache_hit']);
  assert.deepEqual([...DEFAULT_HOVER_METRICS], ['tps', 'ttft', 'avg_tps', 'step_cost']);

  // Saved 4-module lists retain exact order and remain upgradable
  assert.deepEqual(normalizeOverviewModules(['metrics', 'context', 'quotas', 'live_tasks']), [
    'metrics',
    'context',
    'quotas',
    'live_tasks',
  ]);
  assert.deepEqual(normalizeOverviewModules(['usage_summary', 'metrics', 'usage_summary']), [
    'usage_summary',
    'metrics',
  ]);

  // Hover strictly excludes usage_summary (P0-6)
  assert.deepEqual(normalizeHoverModules(['metrics', 'usage_summary', 'quotas']), [
    'metrics',
    'quotas',
  ]);
  assert.deepEqual(normalizeHoverModules(['usage_summary']), []);
  assert.deepEqual(normalizeHoverMetrics(undefined), [...DEFAULT_HOVER_METRICS]);

  // Legacy hover metric sizes fall back to DEFAULT_HOVER_METRICS, not DEFAULT_OVERVIEW_METRICS (P1-6)
  assert.deepEqual(normalizeHoverMetricSizes(undefined, undefined, 'large'), {
    tps: 'third',
    ttft: 'third',
    avg_tps: 'third',
    step_cost: 'third',
  });
  assert.deepEqual(normalizeOverviewMetricSizes(undefined, undefined, 'large'), {
    tps: 'third',
    ttft: 'third',
    step_cost: 'third',
    cache_hit: 'third',
  });

  // Default overview metrics fit 1-row bento without overflow
  const layout = packMetricBentoLayout({
    rows: DEFAULT_OVERVIEW_METRIC_ROWS,
    metrics: DEFAULT_OVERVIEW_METRICS,
    sizes: DEFAULT_OVERVIEW_METRIC_SIZES,
  });
  assert.deepEqual(layout.overflowKeys, []);
  assert.equal(layout.placements.length, DEFAULT_OVERVIEW_METRICS.length);

  // Hiding consumption trend keeps trendSeries active when overview has usage_summary, and toggling updates sig (P0-3)
  const flagsWithSummary = resolveConsumptionComputeFlags({
    consumptionModules: ['overview'],
    overviewModules: ['metrics', 'usage_summary'],
  });
  const flagsWithoutSummary = resolveConsumptionComputeFlags({
    consumptionModules: ['overview'],
    overviewModules: ['metrics', 'context'],
  });
  assert.equal(flagsWithSummary.trend, true);
  assert.equal(flagsWithoutSummary.trend, false);
  assert.notEqual(flagsWithSummary.sig, flagsWithoutSummary.sig);

  const zeroConsumptionWithSummary = resolveConsumptionComputeFlags({
    consumptionModules: [],
    overviewModules: ['metrics', 'usage_summary'],
  });
  assert.equal(zeroConsumptionWithSummary.any, false);
  assert.equal(zeroConsumptionWithSummary.trend, true);

  // Compact Focus stays compact (excludes usage_summary)
  assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.compact_focus.overviewModules, [
    'metrics',
    'live_tasks',
    'context',
    'quotas',
  ]);
  assert.equal(OVERVIEW_WIDGET_REGISTRY.usage_summary.labelKey, 'module.usage_summary');
});

test('OverviewSettingsSection lets 4-module users add usage_summary while HoverSettingsSection excludes usage_summary (P0-2, P0-6)', (t) => {
  withMockDom(t, 'en-US');
  assert.ok(getOverviewModuleOptions().some((opt) => opt.value === 'usage_summary'));
  assert.equal(getHoverModuleOptions().some((opt) => opt.value === 'usage_summary'), false);

  let openedMenu = null;
  const persisted = [];
  const canvasMenu = {
    open(cfg) {
      openedMenu = cfg;
    },
  };
  const overviewSec = OverviewSettingsSection({
    canvasMenu,
    closeCanvasMenu() {},
    buildDraftTelemetry: () => buildStructurePreviewTelemetry({ language: 'en-US' }),
    isStructureVisible: () => true,
    persistStructurePatch: async (_sec, patch) => {
      persisted.push(patch);
    },
    onLayoutChange() {},
    isHoverFollowing: () => false,
    syncHoverSectionMeta() {},
    syncHoverOverflowStrip() {},
    refreshHoverPreview() {},
  });
  const hoverSec = HoverSettingsSection({
    canvasMenu,
    closeCanvasMenu() {},
    buildDraftTelemetry: () => buildStructurePreviewTelemetry({ language: 'en-US' }),
    isStructureVisible: () => true,
    persistStructurePatch: async (_sec, patch) => {
      persisted.push(patch);
    },
    onLayoutChange() {},
    overviewSettings: overviewSec,
    getContextAgentMode: () => 'main',
  });
  t.after(() => {
    overviewSec.destroy();
    hoverSec.destroy();
  });

  // Upgrading user with 4 saved overview modules sees "+" and can add usage_summary
  overviewSec.setVisible(true);
  overviewSec.renderSettings({ overviewModules: ['metrics', 'context', 'quotas', 'live_tasks'] });
  overviewSec.sync();
  const ovAddEl = overviewSec.refs.overviewModuleAddSlot.el;
  assert.equal(ovAddEl.hasAttribute('hidden'), false);
  ovAddEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.ok(openedMenu && openedMenu.options.some((opt) => opt.value === 'usage_summary'));
  openedMenu.onSelect('usage_summary');
  assert.deepEqual(overviewSec.getDraftSettings().overviewModules, [
    'metrics',
    'context',
    'quotas',
    'live_tasks',
    'usage_summary',
  ]);
  assert.equal(ovAddEl.hasAttribute('hidden'), true);

  // Hover section only offers 4 hover modules and hides "+" once all 4 are added
  openedMenu = null;
  hoverSec.setVisible(true);
  hoverSec.renderSettings({ hoverModules: ['metrics', 'context', 'quotas'] });
  hoverSec.sync();
  const hvAddEl = hoverSec.refs.hoverModuleAddSlot.el;
  assert.equal(hvAddEl.hasAttribute('hidden'), false);
  hvAddEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.ok(openedMenu);
  assert.equal(openedMenu.options.some((opt) => opt.value === 'usage_summary'), false);
  openedMenu.onSelect('live_tasks');
  assert.deepEqual(hoverSec.getDraftSettings().hoverModules, [
    'metrics',
    'context',
    'quotas',
    'live_tasks',
  ]);
  assert.equal(hvAddEl.hasAttribute('hidden'), true);
  assert.ok(persisted.length >= 2);
});

test('UsageSummaryWidget renders totals, mix bar, range badge, forceLine on >90d, previewEditable tooltip guard & O(1) fast path', (t) => {
  withMockDom(t, 'zh-CN');
  const widget = OVERVIEW_WIDGET_REGISTRY.usage_summary.create({
    mode: 'overview',
    preview: false,
    previewEditable: false,
  });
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
  const series = hourlySeries(dayStart, [0, 0, 1_000_000, 4_000_000, 2_500_000]);

  let chartUpdateCount = 0;
  const origUpdate = widget.refs.trendChart.update;
  widget.refs.trendChart.update = (...args) => {
    chartUpdateCount += 1;
    return origUpdate(...args);
  };

  const payload = {
    settings: { displayCurrency: 'USD' },
    consumption: {
      revision: 7,
      selectedRange: { key: 'today', label: '今日' },
      account,
      trendSeries: series,
    },
  };
  widget.refs.update({ data: payload });
  assert.equal(chartUpdateCount, 1);

  assert.equal(
    el.querySelector('.panel-title').textContent,
    `${tr('module.usage_summary')}${tr('cons.rangeToday')}`
  );
  const values = el.querySelectorAll('.usage-summary-value').map((n) => n.textContent);
  assert.deepEqual(values, [formatTokensPrecise(185_770_000), formatUsd(59.05), '94.3%']);
  const subs = el.querySelectorAll('.usage-summary-sub');
  assert.equal(subs[0].textContent, tr('cons.callsCount', { calls: 662 }));
  assert.equal(
    subs[2].textContent,
    tr('cons.cacheHitTokens', { tokens: formatTokensPrecise(173_970_000) })
  );

  const scaled = scaleBucketsExact(
    { in: account.inputTokens, cache: account.cacheReadTokens, out: account.outputTokens },
    ['in', 'cache', 'out'],
    1000
  );
  assert.deepEqual(
    el.querySelectorAll('.usage-summary-legend-item b').map((n) => n.textContent),
    [
      `${+(scaled.in / 10).toFixed(1)}%`,
      `${+(scaled.cache / 10).toFixed(1)}%`,
      `${+(scaled.out / 10).toFixed(1)}%`,
    ]
  );

  // O(1) fast-path: identical series reference + metadata skips trendChart.update completely
  widget.refs.update({ data: payload });
  assert.equal(chartUpdateCount, 1);

  // Changing token unit mode invalidates fast-path and refreshes trend chart
  setTokenUnitMode('cjk');
  widget.refs.update({ data: payload });
  assert.equal(chartUpdateCount, 2);

  // Changing granularity / stepMinutes / fullLabel with new series array invalidates signature
  const mutatedSeries = series.map((s, idx) =>
    idx === 0 ? { ...s, granularity: 'minute', stepMinutes: 15, fullLabel: '00:00 - 00:15' } : s
  );
  widget.refs.update({
    data: {
      ...payload,
      consumption: { ...payload.consumption, trendSeries: mutatedSeries },
    },
  });
  assert.equal(chartUpdateCount, 3);

  // >90d daily series stays forced to line mode (never turns into cramped heatmap) (P2-1)
  const longSeries = dailySeries(120);
  widget.refs.update({
    data: {
      settings: { displayCurrency: 'USD' },
      consumption: {
        revision: 9,
        selectedRange: { key: 'all', label: 'All' },
        account,
        trendSeries: longSeries,
      },
    },
  });
  assert.equal(el.querySelector('.trend-chart-wrap').classList.contains('is-heatmap'), false);
  assert.equal(el.querySelector('.trend-heatmap-stage').hasAttribute('hidden'), true);
  assert.equal(el.querySelector('.trend-plot-stage').hasAttribute('hidden'), false);

  // previewEditable suppresses floating hover tooltips during Structure Canvas editing (P1-4)
  const previewWidget = OVERVIEW_WIDGET_REGISTRY.usage_summary.create({
    mode: 'overview',
    preview: true,
    previewEditable: true,
  });
  t.after(() => previewWidget.destroy());
  previewWidget.refs.update({ data: payload });
  const plotStage = previewWidget.el.querySelector('.trend-plot-stage');
  plotStage.dispatchEvent({ type: 'mousemove', clientX: 120, clientY: 40 });
  assert.equal(previewWidget.el.querySelector('.trend-tooltip').hasAttribute('hidden'), true);
});

test('UsageSummaryWidget cycle badge and missing consumption tolerance', (t) => {
  withMockDom(t, 'en-US');
  const widget = UsageSummaryWidget();
  t.after(() => widget.destroy());
  const badge = () => widget.el.querySelector('.cons-badge').textContent;
  const render = (selectedRange, settings = {}) =>
    widget.refs.update({
      data: { settings, consumption: { revision: 1, selectedRange, account: {}, trendSeries: [] } },
    });

  render({ key: 'cycle' });
  assert.equal(badge(), tr('cons.currentCycle'));

  render({ key: 'cycle', isFallbackWeek: true });
  assert.equal(badge(), tr('cons.cycleFallbackWeek'));

  render({ key: 'cycle' }, { weeklyLimitMode: 'custom_tokens' });
  assert.equal(badge(), tr('cons.cycleFallbackWeek'));

  render({ key: 'cycle', pool: 'gemini', poolLabel: 'Gemini' });
  assert.equal(badge(), `${tr('cons.currentCycle')} · ${formatQuotaPoolLabel('Gemini')}`);

  widget.refs.update({ data: null });
  widget.refs.update({});
  assert.equal(badge(), tr('cons.rangeToday'));
  assert.equal(
    widget.el.querySelectorAll('.usage-summary-value')[0].textContent,
    formatTokensPrecise(0)
  );
  widget.destroy();
  widget.destroy();
});

test('ContextWindowWidget & ContextSegmentMeter handle >100% overflow, 100.02% rounding boundary, sumVals===0, ResizeObserver & manual compact (P0-4, P1-5)', (t) => {
  withMockDom(t, 'en-US');
  const prevRO = globalThis.ResizeObserver;
  let roCb = null;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCb = cb;
    }
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    globalThis.ResizeObserver = prevRO;
  });

  // 1. ContextSegmentMeter 100.02% rounding boundary (eliminates 0.0% over bug)
  let enteredMeta = null;
  const meter = ContextSegmentMeter({
    context: { totalTokens: 256_050, limitTokens: 256_000, assistantTokens: 256_050 },
    onSegmentEnter: (meta) => {
      enteredMeta = meta;
    },
  });
  t.after(() => meter.destroy());
  assert.equal(meter.el.classList.contains('is-over'), false);
  assert.equal(meter.el.getAttribute('aria-valuetext'), null);

  // 2. True overflow (>100%): unclamped segment hover pct, overEl/limitEl visible, aria-valuetext formatted
  meter.setProps({
    context: { totalTokens: 281_600, limitTokens: 256_000, assistantTokens: 281_600 },
  });
  assert.equal(meter.el.classList.contains('is-over'), true);
  assert.equal(meter.el.classList.contains('is-over-no-channels'), false);
  assert.equal(meter.el.querySelector('.ctx-meter-over').hasAttribute('hidden'), false);
  assert.equal(meter.el.querySelector('.ctx-meter-limit').hasAttribute('hidden'), false);
  assert.equal(meter.el.getAttribute('aria-valuenow'), '100');
  assert.equal(
    meter.el.getAttribute('aria-valuetext'),
    tr('ctx.overAria', { pct: '110%', over: '10.0%' })
  );
  meter.refs.segments[0].dispatchEvent({ type: 'mouseenter', clientX: 50 });
  assert.ok(enteredMeta && enteredMeta.pct > 109.9 && enteredMeta.pct < 110.1);

  // 3. Guard isOver && sumVals === 0 (no NaN% segment widths)
  meter.setProps({
    context: { totalTokens: 300_000, limitTokens: 256_000 },
  });
  assert.equal(meter.el.classList.contains('is-over'), true);
  assert.equal(meter.el.classList.contains('is-over-no-channels'), true);
  for (const seg of meter.refs.segments) {
    assert.equal(seg.style.getPropertyValue('--seg-w'), '0%');
  }

  // 4. ContextWindowWidget keeps ctxCompactBtnEl, fixes ResizeObserver isVisibleFn, and shows unclamped rawPct in header + agent pills
  let visibleFlag = true;
  const widget = ContextWindowWidget({
    mode: 'overview',
    isVisibleFn: () => visibleFlag,
  });
  t.after(() => widget.destroy());
  assert.ok(widget.refs.ctxCompactBtnEl, 'manual /compact button must remain intact');

  const multiOverData = {
    settings: {
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      promptCacheAutoCompactRiskAccepted: true,
      promptCacheAutoCompactEnabled: true,
    },
    endpoint: { isRemote: false },
    activeConversation: {
      cascadeId: 'c-over',
      hasSubagents: true,
      context: { totalTokens: 281_600, limitTokens: 256_000, assistantTokens: 200_000, userInputTokens: 81_600 },
      agents: [
        {
          agentId: 'main',
          isMain: true,
          index: 0,
          stepCount: 5,
          context: { totalTokens: 281_600, limitTokens: 256_000, usedPct: 100, assistantTokens: 200_000, userInputTokens: 81_600 },
        },
        {
          agentId: 'sub-1',
          isMain: false,
          index: 1,
          stepCount: 3,
          context: { totalTokens: 307_200, limitTokens: 256_000, usedPct: 100, assistantTokens: 307_200 },
        },
      ],
    },
  };
  widget.refs.update({ data: multiOverData });
  assert.equal(widget.el.querySelector('.ctx-header-pct').textContent, '(110%)');
  assert.equal(widget.el.querySelector('.panel-meta .text-mono').classList.contains('is-over'), true);
  assert.equal(widget.refs.ctxCompactBtnEl.hasAttribute('hidden'), false);
  const pillTexts = widget.el.querySelectorAll('.ctx-agent-pill').map((p) => p.textContent);
  assert.ok(pillTexts.some((txt) => txt.includes('110%')), 'main agent pill shows unclamped 110%');
  assert.ok(pillTexts.some((txt) => txt.includes('120%')), 'subagent pill shows unclamped 120%');

  // ResizeObserver callback executes cleanly without throwing ReferenceError
  assert.ok(typeof roCb === 'function');
  assert.doesNotThrow(() => roCb());
  visibleFlag = false;
  assert.doesNotThrow(() => roCb());

  // 100.02% in header does not set is-over
  widget.refs.update({
    data: {
      settings: {},
      activeConversation: {
        cascadeId: 'c-edge',
        context: { totalTokens: 256_050, limitTokens: 256_000, assistantTokens: 256_050 },
      },
    },
  });
  assert.equal(widget.el.querySelector('.ctx-header-pct').textContent, '(100%)');
  assert.equal(widget.el.querySelector('.panel-meta .text-mono').classList.contains('is-over'), false);
});

test('syncOverviewWideSpans produces zero 50% orphan holes across all 120 module permutations and dynamic live_tasks toggling (P1-1)', (t) => {
  const doc = withMockDom(t, 'en-US');
  const allPerms = permute([...OVERVIEW_MODULE_KEYS]);
  assert.equal(allPerms.length, 120);

  for (const liveHidden of [true, false]) {
    for (const perm of allPerms) {
      const container = doc.createElement('div');
      const map = new Map();
      for (const key of perm) {
        const el = doc.createElement('div');
        el.setAttribute('data-module-key', key);
        if (key === 'live_tasks' && liveHidden) {
          el.setAttribute('hidden', '');
        }
        container.appendChild(el);
        map.set(key, { el });
      }
      syncOverviewWideSpans(container, perm, (k) => map.get(k));

      const visibleKeys = perm.filter((k) => !(k === 'live_tasks' && liveHidden));
      const spans = visibleKeys.map((k) => map.get(k).el.getAttribute('data-wide-span'));

      // Every non-compact module is always full
      for (let i = 0; i < visibleKeys.length; i += 1) {
        if (visibleKeys[i] !== 'context' && visibleKeys[i] !== 'quotas') {
          assert.equal(spans[i], 'full', `perm=${perm.join(',')} liveHidden=${liveHidden}`);
        }
      }

      // Every 'half' must be paired consecutively (zero 50% orphan holes)
      let col = 0;
      for (let i = 0; i < spans.length; i += 1) {
        if (spans[i] === 'half') {
          col = (col + 1) % 2;
        } else {
          assert.equal(col, 0, `orphan 50% hole before ${visibleKeys[i]} in perm=${perm.join(',')} liveHidden=${liveHidden}`);
        }
      }
      assert.equal(col, 0, `trailing orphan 50% hole in perm=${perm.join(',')} liveHidden=${liveHidden}`);

      // Adjacent visible context+quotas (either order) must pair as half
      const ctxIdx = visibleKeys.indexOf('context');
      const quotaIdx = visibleKeys.indexOf('quotas');
      const adjacent = Math.abs(ctxIdx - quotaIdx) === 1;
      assert.equal(spans[ctxIdx], adjacent ? 'half' : 'full');
      assert.equal(spans[quotaIdx], adjacent ? 'half' : 'full');
    }
  }
});

test('views-overview.css scopes V4 viewport @media under html[data-standalone="true"] and respects token/overflow invariants (P1-1, P1-2, P1-5, P2-3, P2-4)', () => {
  const css = readFileSync(new URL('../src/styles/views-overview.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /--radius-md\b/, 'forbidden undefined --radius-md token');
  const decls = parseCssDeclarations(css);

  for (const d of decls) {
    if (/@media\s*\((?:min-width:\s*1200px|max-width:\s*640px)\)/.test(d.selector)) {
      const inner = d.selector.split(' > ').slice(1).join(' > ');
      for (const part of inner.split(',')) {
        assert.match(
          part.trim(),
          /^html\[data-standalone="true"\]/,
          `unscoped V4 viewport @media selector leaked into sidecar: ${d.selector}`
        );
      }
    }
  }

  assert.ok(
    decls.some(
      (d) =>
        d.selector.includes('.overview-skeleton .skel') &&
        d.property === 'border-radius' &&
        d.value === 'var(--radius-xs)'
    )
  );
  assert.ok(
    decls.some(
      (d) =>
        d.selector.includes('.progress-track.ctx-segment-meter.is-over') &&
        d.property === '--ctx-limit-vis' &&
        d.value === 'clamp(18%, var(--ctx-limit-pos, 100%), calc(100% - 6px))'
    )
  );
  assert.ok(
    decls.some(
      (d) =>
        d.selector.includes('.is-over:not([data-stage-custom="1"]) > .ctx-header-pct') &&
        d.property === 'color' &&
        d.value === 'var(--metric-danger)'
    )
  );
  assert.ok(
    decls.some(
      (d) =>
        d.selector.includes('.overview-modules-host:not(.is-preview) > .live-activity-list:not([hidden])') &&
        d.property === 'display' &&
        d.value === 'grid'
    )
  );
  assert.ok(
    decls.some(
      (d) =>
        d.selector === '.usage-summary-mix' &&
        d.property === 'flex' &&
        d.value === '1 1 280px'
    )
  );
});

test('boot-time selectedTimeRange reconciles before visiting ConsumptionView so UsageSummaryWidget sees configured range (P2-2)', async (t) => {
  withMockDom(t, 'zh-CN');
  const prevFetch = globalThis.fetch;
  const prevTel = telemetryStore.getState().telemetry;
  const prevRange = telemetryStore.getState().selectedTimeRange;
  const prevActiveView = uiStore.getState().activeView;
  const fetchedUrls = [];

  globalThis.fetch = async (url) => {
    const u = String(url || '');
    fetchedUrls.push(u);
    const parsed = new URL(u, 'http://127.0.0.1');
    const range = parsed.searchParams.get('range') || 'today';
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          scope: 'consumption',
          usageRevision: 3,
          consumption: {
            revision: 3,
            selectedRange: { key: range, label: range },
            account: { calls: 9, totalTokens: 9000, inputTokens: 3000, cacheReadTokens: 5000, outputTokens: 1000, costUsd: 0.42, cacheHitPct: 62.5 },
            trendSeries: [],
          },
          modelBreakdown: [],
        };
      },
    };
  };

  t.after(() => {
    globalThis.fetch = prevFetch;
    clearConsumptionRangeCache();
    uiStore.setState({ activeView: prevActiveView }, { sync: true });
    telemetryStore.setState({ telemetry: prevTel, selectedTimeRange: prevRange }, { sync: true });
  });

  clearConsumptionRangeCache();
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  telemetryStore.setState({ telemetry: null, selectedTimeRange: 'today' }, { sync: true });

  const view = ConsumptionView();
  try {
    // 1. Default settings on overview boot -> zero redundant consumption fetch
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            overviewModules: ['metrics', 'live_tasks', 'context', 'quotas', 'usage_summary'],
            consumptionModules: ['overview', 'trend'],
            consumptionTimeRanges: ['cycle', 'today', '24h', '7d', '14d', '30d', 'all', 'custom'],
            consumptionDefaultRange: 'last',
          },
          consumption: { revision: 1, selectedRange: { key: 'today' }, account: {}, trendSeries: [] },
        },
      },
      { sync: true }
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(telemetryStore.getState().selectedTimeRange, 'today');
    assert.equal(fetchedUrls.length, 0);

    // 2. Switching consumptionDefaultRange to '7d' while staying on overview immediately reconciles
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            overviewModules: ['metrics', 'usage_summary'],
            consumptionModules: [],
            consumptionTimeRanges: ['cycle', 'today', '7d', '30d'],
            consumptionDefaultRange: '7d',
          },
          consumption: { revision: 2, selectedRange: { key: 'today' }, account: {}, trendSeries: [] },
        },
      },
      { sync: true }
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(telemetryStore.getState().selectedTimeRange, '7d');
    assert.ok(fetchedUrls.some((u) => u.includes('scope=consumption') && u.includes('range=7d')));
    assert.equal(telemetryStore.getState().telemetry?.consumption?.selectedRange?.key, '7d');

    // 3. Hiding '7d' from consumptionTimeRanges while still on overview falls back to first allowed non-custom preset ('30d')
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            overviewModules: ['metrics', 'usage_summary'],
            consumptionModules: [],
            consumptionTimeRanges: ['30d', 'all'],
            consumptionDefaultRange: '7d',
          },
          consumption: { revision: 3, selectedRange: { key: '7d' }, account: {}, trendSeries: [] },
        },
      },
      { sync: true }
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(telemetryStore.getState().selectedTimeRange, '30d');
    assert.ok(fetchedUrls.some((u) => u.includes('scope=consumption') && u.includes('range=30d')));
  } finally {
    view.destroy();
  }
});
