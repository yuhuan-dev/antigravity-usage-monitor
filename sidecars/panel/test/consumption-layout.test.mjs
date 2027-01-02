/**
 * @fileoverview Regression suite for V4 Consumption responsive layout, phone range select,
 * two-tier overview summary matrix, CustomSelect `menuMaxHeight`, and TrendAreaChart
 * tick density / dynamic `viewH` / resize behavior.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createMockDom } from './mock-dom.mjs';
import { computeTickIndices, createTrendAreaChart } from '../src/components/charts/TrendAreaChart.js';
import { CustomSelect } from '../src/components/ui/CustomSelect.js';
import { createConsumptionOverviewMatrix } from '../src/features/consumption/ConsumptionOverviewMatrix.js';
import { createConsumptionCanvasHost } from '../src/features/consumption/ConsumptionCanvasHost.js';
import { buildStructurePreviewTelemetry } from '../src/components/settings/structurePreviewMock.js';
import { clearConsumptionRangeCache, stopAsyncTelemetryLoop } from '../src/store/telemetryActions.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';

function slotsWithLabels(labels) {
  return labels.map((label, i) => ({
    label,
    tokens: (i + 1) * 1000,
    calls: 1,
    costUsd: 0.01,
  }));
}

function createControllableMatchMedia(initialMap = {}) {
  const mqls = new Map();
  function getMql(query) {
    if (!mqls.has(query)) {
      const listeners = new Set();
      mqls.set(query, {
        media: query,
        matches: Boolean(initialMap[query]),
        _listeners: listeners,
        addEventListener(type, fn) {
          if (type === 'change' && typeof fn === 'function') listeners.add(fn);
        },
        removeEventListener(type, fn) {
          if (type === 'change') listeners.delete(fn);
        },
        setMatches(next) {
          const val = Boolean(next);
          this.matches = val;
          for (const fn of [...listeners]) {
            fn({ matches: val, media: query });
          }
        },
      });
    }
    return mqls.get(query);
  }
  return {
    matchMedia: (query) => getMql(query),
    getMql,
  };
}

function setupConsumptionTestEnv(t, { standalone = false, mediaMatches = {}, innerWidth = 1280, innerHeight = 800 } = {}) {
  const prevI18nState = { ...i18nStore.getState() };
  const prevTelState = { ...telemetryStore.getState() };
  const prevUiState = { ...uiStore.getState() };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevResizeObserver = globalThis.ResizeObserver;

  const { document } = createMockDom();
  if (standalone) {
    document.documentElement.setAttribute('data-standalone', 'true');
  }
  const mm = createControllableMatchMedia(mediaMatches);
  const winListeners = new Map();
  const win = {
    document,
    innerWidth,
    innerHeight,
    location: { href: 'http://localhost:3999/', pathname: '/' },
    matchMedia: mm.matchMedia,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    getComputedStyle() {
      return { getPropertyValue: () => '', paddingLeft: '0px', paddingRight: '0px' };
    },
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  globalThis.document = document;
  globalThis.window = win;
  globalThis.fetch = async (url) => {
    const u = String(url || '');
    if (u.includes('scope=consumption-presets')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          scope: 'consumption-presets',
          usageRevision: 1,
          ranges: {},
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, scope: 'noop' }),
    };
  };

  t.after(() => {
    stopAsyncTelemetryLoop();
    clearConsumptionRangeCache();
    i18nStore.setState(prevI18nState, { sync: true });
    telemetryStore.setState(prevTelState, { sync: true });
    uiStore.setState(prevUiState, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
    globalThis.ResizeObserver = prevResizeObserver;
  });

  return { document, window: win, matchMediaCtrl: mm };
}

test('computeTickIndices hardens empty/single inputs, clamps both short and long labels on phones and xl font scale', () => {
  assert.deepEqual(computeTickIndices([]), []);
  assert.deepEqual(computeTickIndices(null), []);
  assert.deepEqual(computeTickIndices([{ label: '12/01' }]), [0]);

  // Long hourly labels (today / 24h)
  const hourly = slotsWithLabels(
    Array.from({ length: 25 }, (_, i) => `12/0${i < 5 ? 7 : 8} ${String((19 + i) % 24).padStart(2, '0')}:00`)
  );
  assert.equal(computeTickIndices(hourly).length, 5);
  assert.equal(computeTickIndices(hourly, 800, 1).length, 5);
  const hourlyPhone = computeTickIndices(hourly, 340, 1);
  assert.ok(hourlyPhone.length >= 2 && hourlyPhone.length <= 3, `expected 2-3 hourly ticks on 340px, got ${hourlyPhone.length}`);
  assert.equal(hourlyPhone[0], 0);
  assert.equal(hourlyPhone[hourlyPhone.length - 1], 24);

  const hourlyMiniXl = computeTickIndices(hourly, 248, 1.28);
  assert.deepEqual(hourlyMiniXl, [0, 24]);

  // Short date labels (7d = 8 pts, 30d = 31 pts)
  const week = slotsWithLabels(['12/01', '12/02', '12/03', '12/04', '12/05', '12/06', '12/07', '12/08']);
  assert.deepEqual(computeTickIndices(week, 0, 1), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(computeTickIndices(week, 460, 1), [0, 1, 2, 3, 4, 5, 6, 7]);
  // Narrow phones (248-340px) and xl font scale clamp short labels too so they never overlap
  const weekPhone = computeTickIndices(week, 340, 1);
  assert.ok(weekPhone.length <= 6 && weekPhone.length >= 2);
  assert.equal(weekPhone[0], 0);
  assert.equal(weekPhone[weekPhone.length - 1], 7);
  const weekMiniXl = computeTickIndices(week, 248, 1.28);
  assert.ok(weekMiniXl.length <= 4 && weekMiniXl.length >= 2);
  assert.equal(weekMiniXl[0], 0);
  assert.equal(weekMiniXl[weekMiniXl.length - 1], 7);

  const month = slotsWithLabels(Array.from({ length: 31 }, (_, i) => `12/${String(i + 1).padStart(2, '0')}`));
  assert.equal(computeTickIndices(month, 460, 1).length, 6);
  const monthMiniXl = computeTickIndices(month, 248, 1.28);
  assert.ok(monthMiniXl.length <= 4 && monthMiniXl.length >= 2);
  assert.equal(monthMiniXl[0], 0);
  assert.equal(monthMiniXl[monthMiniXl.length - 1], 30);

  // Widest of start/mid/end labels drives clamp (including CJK characters)
  const mixedEndWide = slotsWithLabels(['1/1', '1/2', '1/3', '1/4', '1/5', '1/6', '1/7', '11月18日']);
  const cjkNarrow = computeTickIndices(mixedEndWide, 248, 1.28);
  assert.ok(cjkNarrow.length <= 3, `expected <=3 ticks for CJK xl narrow, got ${cjkNarrow.length}`);
});

test('TrendAreaChart dynamically tracks svg.clientHeight, ignores hidden 0 height, preserves forceLine on resize, and skips morph on resize', (t) => {
  const { document, window: win } = setupConsumptionTestEnv(t);
  setI18nLanguage('zh-CN');

  let rafCalls = 0;
  win.requestAnimationFrame = () => {
    rafCalls += 1;
    return rafCalls;
  };
  win.cancelAnimationFrame = () => {};

  const observers = [];
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      observers.push(this);
    }
    observe(target) {
      this.targets.push(target);
    }
    disconnect() {
      this.targets = [];
    }
    trigger() {
      this.cb();
    }
  };

  const chart = createTrendAreaChart();
  document.body.appendChild(chart.el);
  const plotStage = chart.el.querySelector('.trend-plot-stage');
  const svg = chart.el.querySelector('.trend-svg');

  // 1. Default viewH = 184 when clientHeight is unset
  const longDaily = Array.from({ length: 100 }, (_, i) => ({
    label: `12/${String((i % 28) + 1).padStart(2, '0')}`,
    startMs: Date.UTC(2026, 8, 1) + i * 86_400_000,
    endMs: Date.UTC(2026, 8, 2) + i * 86_400_000,
    granularity: 'day',
    tokens: (i + 1) * 1000,
    calls: 2,
    costUsd: 0.05,
  }));
  chart.update(longDaily, { forceLine: true });
  assert.equal(chart.el.classList.contains('is-heatmap'), false);
  assert.match(svg.getAttribute('viewBox') || '', /\s184$/);

  // 2. Widescreen height = 224px -> updates viewBox, bottomY=204, gridlines & hoverLine, keeps forceLine=true, skips morph
  plotStage.clientWidth = 720;
  svg.clientHeight = 224;
  const rafBeforeResize = rafCalls;
  observers[0].trigger();
  assert.equal(chart.el.classList.contains('is-heatmap'), false, 'resize must preserve forceLine=true on >90d series');
  assert.equal(svg.getAttribute('viewBox'), '0 0 720 224');
  const hLines = svg.querySelector('.trend-grid').children;
  assert.equal(hLines[hLines.length - 1].getAttribute('y2'), '204');
  assert.equal(svg.querySelector('.trend-hover-line').getAttribute('y2'), '204');
  const vLines = svg.querySelector('.trend-v-grid').children;
  assert.ok(vLines.length > 0);
  assert.equal(vLines[0].getAttribute('y2'), '204');
  const areaD = svg.querySelectorAll('path')[0].getAttribute('d') || '';
  assert.ok(areaD.endsWith('204 Z'), `area path should close at dynamic bottomY=204, got: ${areaD.slice(-24)}`);
  assert.equal(rafCalls, rafBeforeResize, 'resize must skip 240ms cubic morph RAF');

  // 3. Hidden container (clientHeight === 0) must NOT mutate viewH back to 184 or 140
  plotStage.clientWidth = 0;
  svg.clientHeight = 0;
  observers[0].trigger();
  assert.equal(svg.getAttribute('viewBox'), '0 0 720 224');

  // 4. Clamping boundaries [140..320]
  plotStage.clientWidth = 500;
  svg.clientHeight = 90;
  observers[0].trigger();
  assert.equal(svg.getAttribute('viewBox'), '0 0 500 140');
  svg.clientHeight = 420;
  observers[0].trigger();
  assert.equal(svg.getAttribute('viewBox'), '0 0 500 320');

  // 5. Font-scale attribute (xl = 1.28x) clamps rendered x-axis ticks on narrow charts
  document.documentElement.setAttribute('data-font-scale', 'xl');
  plotStage.clientWidth = 248;
  svg.clientHeight = 184;
  chart.update(slotsWithLabels(['12/01', '12/02', '12/03', '12/04', '12/05', '12/06', '12/07', '12/08']));
  const renderedTicks = chart.el.querySelectorAll('.trend-x-tick');
  assert.ok(renderedTicks.length >= 2 && renderedTicks.length <= 4, `expected 2-4 ticks at 248px xl, got ${renderedTicks.length}`);

  chart.destroy();
});

test('CustomSelect applies optional menuMaxHeight in positionMenu without altering default maxHeight', (t) => {
  const { document } = setupConsumptionTestEnv(t, { innerWidth: 1280, innerHeight: 900 });
  const options = Array.from({ length: 8 }, (_, i) => ({ value: `opt-${i}`, label: `Option ${i}` }));

  const makeSelectWithLayout = (extraProps) => {
    const sel = CustomSelect({
      options,
      modelValue: 'opt-0',
      ...extraProps,
    });
    document.body.appendChild(sel.el);
    sel.el.setRect({ left: 20, top: 40, right: 180, bottom: 68, width: 160, height: 28 });
    sel.refs.triggerBtn.setRect({ left: 20, top: 40, right: 180, bottom: 68, width: 160, height: 28 });
    sel.refs.menuEl.setRect({ left: 20, top: 72, right: 180, bottom: 372, width: 160, height: 300 });
    return sel;
  };

  const defaultSel = makeSelectWithLayout({});
  defaultSel.open();
  assert.equal(defaultSel.refs.menuEl.style.maxHeight, '220px');
  defaultSel.destroy();

  const tallSel = makeSelectWithLayout({ menuMaxHeight: 300 });
  tallSel.open();
  assert.equal(tallSel.refs.menuEl.style.maxHeight, '300px');
  tallSel.destroy();
});

test('ConsumptionOverviewMatrix stamps .is-secondary-row accurately across 1..9 customizable metrics', (t) => {
  setupConsumptionTestEnv(t);
  setI18nLanguage('zh-CN');

  const matrix = createConsumptionOverviewMatrix();
  const baseStats = {
    totalTokens: 120_000,
    inputTokens: 20_000,
    cacheTokens: 80_000,
    outputTokens: 20_000,
    thinkingTokens: 5_000,
    responseTokens: 15_000,
    promptTokens: 100_000,
    costUsd: 1.25,
    savedCostUsd: 0.4,
    calls: 10,
    cacheHitPct: 80,
    inPct: 16.7,
    cachePct: 66.7,
    outPct: 16.6,
    thinkingSharePct: 25,
    responseSharePct: 75,
    avgTokensPerCall: 12_000,
    avgCostPerCall: 0.125,
    avgTokPerSec: 90,
    avgTtftSec: 1.1,
  };
  const all9 = [
    'total_tokens',
    'est_cost',
    'cache_hit_rate',
    'new_input',
    'cache_read',
    'output_usage',
    'saved_cost',
    'avg_tps',
    'avg_ttft',
  ];

  const getSecondaryFlags = (keys) => {
    matrix.update({ metricKeys: keys, stats: baseStats, locale: 'zh-CN' });
    return Array.from(matrix.gridEl.children)
      .filter((el) => el.hasAttribute?.('data-cons-metric'))
      .map((el) => el.classList.contains('is-secondary-row'));
  };

  // 1..3: all primary
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 1)), [false]);
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 2)), [false, false]);
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 3)), [false, false, false]);
  // 4: 2+2
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 4)), [false, false, true, true]);
  // 5..9: 3+rest
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 5)), [false, false, false, true, true]);
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 6)), [false, false, false, true, true, true]);
  assert.deepEqual(getSecondaryFlags(all9), [false, false, false, true, true, true, true, true, true]);
  // Shrinking back from 9 -> 3 clears .is-secondary-row cleanly
  assert.deepEqual(getSecondaryFlags(all9.slice(0, 3)), [false, false, false]);

  matrix.destroy();
});

test('ConsumptionCanvasHost mounts flat below 1200px/non-standalone/preview, two-col on widescreen standalone, reflows & closes menus on breakpoint exit', (t) => {
  const { document, matchMediaCtrl } = setupConsumptionTestEnv(t, {
    standalone: true,
    mediaMatches: { '(min-width: 1200px)': true, '(max-width: 640px)': false },
  });
  setI18nLanguage('zh-CN');

  const mock = buildStructurePreviewTelemetry({}, {});
  const makePayload = (settingsPatch = {}, range = '14d') => ({
    slice: {
      range,
      cyclePool: 'all',
      customStartMs: mock.consumption.selectedRange.startMs,
      customEndMs: mock.consumption.selectedRange.endMs,
      quotaPools: mock.quotas.pools,
      weeklyLimitMode: 'official',
      consumption: mock.consumption,
      modelBreakdown: mock.modelBreakdown,
      modelDisplayMode: 'label',
      displayCurrency: 'auto',
      fxStatus: null,
      isRemote: false,
      safetyMonitor: mock.safetyMonitor,
      settings: settingsPatch,
    },
    cons: mock.consumption,
    acct: mock.consumption.account,
    rangeInfo: mock.consumption.selectedRange,
    activePoolFilter: 'all',
    dateSpan: '12/04 ~ 12/17',
    currentMonthIdx: 11,
    monthlyYear: 2026,
    settings: settingsPatch,
    exportVisible: true,
  });

  // 1. Widescreen standalone -> two columns preserving relative user order
  const host = createConsumptionCanvasHost({ preview: false, previewEditable: false, getRootEl: () => host.el });
  document.body.appendChild(host.el);
  host.render(
    makePayload({
      consumptionModules: ['monthly', 'safety', 'overview', 'ranking', 'sources', 'congestion', 'trend'],
    })
  );
  assert.equal(host.modulesHostEl.classList.contains('is-two-col'), true);
  assert.equal(host.modulesHostEl.children.length, 2);
  const [mainCol, sideCol] = host.modulesHostEl.children;
  assert.ok(mainCol.classList.contains('cons-stack-col') && mainCol.classList.contains('is-main'));
  assert.ok(sideCol.classList.contains('cons-stack-col') && sideCol.classList.contains('is-side'));
  assert.deepEqual(
    mainCol.children,
    [host.refs.monthlyPanel, host.refs.overviewPanel, host.refs.sourcesPanel, host.refs.trendPanel]
  );
  assert.deepEqual(
    sideCol.children,
    [host.refs.safetyMonitorCard.el, host.refs.rankingPanel, host.refs.modelCongestionCard.el]
  );

  // 2. Main-only subset mounts ONLY non-empty .is-main wrapper
  host.render(makePayload({ consumptionModules: ['overview', 'trend'] }));
  assert.equal(host.modulesHostEl.children.length, 1);
  assert.equal(host.modulesHostEl.children[0], mainCol);
  assert.deepEqual(mainCol.children, [host.refs.overviewPanel, host.refs.trendPanel]);

  // 3. Zero modules detaches all panels & wrappers completely
  host.render(makePayload({ consumptionModules: [] }));
  assert.equal(host.modulesHostEl.children.length, 0);
  assert.equal(host.modulesHostEl.classList.contains('is-two-col'), false);

  // 4. Restore custom order and drop below 1200px -> reflows flat in exact user order and closes open menus/pickers
  host.render(makePayload({ consumptionModules: ['ranking', 'overview', 'trend'] }, 'custom'));
  assert.equal(host.modulesHostEl.classList.contains('is-two-col'), true);
  host.refs.timeRangeSelect.open();
  host.refs.startPicker.open();
  assert.equal(host.refs.timeRangeSelect.el.classList.contains('is-open'), true);
  assert.equal(host.refs.startPicker.el.classList.contains('is-open'), true);

  matchMediaCtrl.getMql('(min-width: 1200px)').setMatches(false);
  assert.equal(host.modulesHostEl.classList.contains('is-two-col'), false);
  assert.deepEqual(
    host.modulesHostEl.children,
    [host.refs.rankingPanel, host.refs.overviewPanel, host.refs.trendPanel]
  );
  assert.equal(host.refs.timeRangeSelect.el.classList.contains('is-open'), false);
  assert.equal(host.refs.startPicker.el.classList.contains('is-open'), false);

  // 5. Phone breakpoint exit closes open range dropdown cleanly
  matchMediaCtrl.getMql('(max-width: 640px)').setMatches(true);
  host.refs.timeRangeSelect.open();
  assert.equal(host.refs.timeRangeSelect.el.classList.contains('is-open'), true);
  matchMediaCtrl.getMql('(max-width: 640px)').setMatches(false);
  assert.equal(host.refs.timeRangeSelect.el.classList.contains('is-open'), false);

  // 6. destroy() unsubscribes matchMedia listeners
  const widescreenMql = matchMediaCtrl.getMql('(min-width: 1200px)');
  const phoneMql = matchMediaCtrl.getMql('(max-width: 640px)');
  assert.equal(widescreenMql._listeners.size, 1);
  assert.equal(phoneMql._listeners.size, 1);
  host.destroy();
  assert.equal(widescreenMql._listeners.size, 0);
  assert.equal(phoneMql._listeners.size, 0);

  // 7. Preview mode NEVER wraps in .cons-stack-col even on widescreen standalone
  widescreenMql.setMatches(true);
  const previewHost = createConsumptionCanvasHost({ preview: true, previewEditable: true, getRootEl: () => previewHost.el });
  previewHost.render(makePayload({ consumptionModules: ['overview', 'ranking', 'trend'] }));
  assert.equal(previewHost.modulesHostEl.classList.contains('is-two-col'), false);
  assert.deepEqual(
    previewHost.modulesHostEl.children,
    [previewHost.refs.overviewPanel, previewHost.refs.rankingPanel, previewHost.refs.trendPanel]
  );
  previewHost.destroy();
});

test('ConsumptionView syncs phone timeRangeSelect across render, syncToolbarImmediate, locale change, and view leave', async (t) => {
  const { document } = setupConsumptionTestEnv(t, { standalone: false });
  setI18nLanguage('zh-CN');

  const mock = buildStructurePreviewTelemetry({}, {});
  uiStore.setState({ monitorVisible: true, activeView: 'consumption', settingsOpen: false }, { sync: true });
  telemetryStore.setState(
    {
      selectedTimeRange: '30d',
      telemetry: {
        ...mock,
        settings: {
          ...mock.settings,
          consumptionModules: ['overview', 'trend', 'ranking', 'congestion', 'sources', 'monthly', 'safety'],
        },
        consumption: {
          ...mock.consumption,
          revision: 1,
          selectedRange: { key: '30d', label: '30天', startMs: 1_700_000_000_000, endMs: 1_702_592_000_000 },
        },
      },
    },
    { sync: true }
  );

  const view = ConsumptionView({});
  try {
    document.body.appendChild(view.el);

    // Non-standalone mounts flat direct children (zero wrapper leak)
    const modulesHost = view.el.querySelector('.cons-modules-host');
    assert.equal(modulesHost.classList.contains('is-two-col'), false);
    assert.equal(modulesHost.children.length, 7);
    assert.equal(modulesHost.querySelectorAll('.cons-stack-col').length, 0);

    // timeRangeSelect sits before dateSpanBadge inside .cons-overview-title and mirrors segmented options
    const select = view.refs.timeRangeSelect;
    assert.ok(select);
    const titleGroup = view.el.querySelector('.cons-overview-title');
    assert.equal(titleGroup.children[0], select.el);
    assert.equal(select.refs.triggerLabel.textContent, '30天');

    const segValues = view.el
      .querySelector('.cons-overview-controls')
      .querySelectorAll('.seg-btn')
      .map((b) => b.getAttribute('data-seg-value'));
    assert.deepEqual(segValues, ['cycle', 'today', '24h', '7d', '14d', '30d', 'all', 'custom']);

    // Picking 7d from timeRangeSelect syncs store + timeRangeSelect + timeFilterSwitch
    select.open();
    const options = select.refs.optionsListEl.querySelectorAll('.select-option');
    assert.equal(options.length, 8);
    const sevenDayOpt = options.find((el) => el.getAttribute('data-value') === '7d');
    assert.ok(sevenDayOpt);
    sevenDayOpt.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(telemetryStore.getState().selectedTimeRange, '7d');
    assert.equal(select.refs.triggerLabel.textContent, '7天');
    assert.equal(
      view.el.querySelector('.cons-overview-controls .seg-btn.is-active')?.getAttribute('data-seg-value'),
      '7d'
    );

    // Locale switch updates timeRangeSelect labels and aria-label cleanly
    setI18nLanguage('en-US');
    await new Promise((r) => setTimeout(r, 0));
    assert.notEqual(select.refs.triggerLabel.textContent, '7天');
    assert.ok(select.refs.triggerBtn.getAttribute('aria-label'));

    // Leaving consumption view closes open range select & date pickers
    select.open();
    view.refs.startPicker.open();
    assert.equal(select.el.classList.contains('is-open'), true);
    assert.equal(view.refs.startPicker.el.classList.contains('is-open'), true);
    uiStore.setState({ activeView: 'overview' }, { sync: true });
    assert.equal(select.el.classList.contains('is-open'), false);
    assert.equal(view.refs.startPicker.el.classList.contains('is-open'), false);
  } finally {
    view.destroy();
  }

  // Direct host.render() (without syncToolbarImmediate) also syncs timeRangeSelect (P0-3)
  const directHost = createConsumptionCanvasHost({ preview: false, previewEditable: false });
  directHost.render({
    slice: {
      range: '14d',
      cyclePool: 'all',
      customStartMs: mock.consumption.selectedRange.startMs,
      customEndMs: mock.consumption.selectedRange.endMs,
      quotaPools: mock.quotas.pools,
      weeklyLimitMode: 'official',
      consumption: mock.consumption,
      modelBreakdown: mock.modelBreakdown,
      modelDisplayMode: 'label',
      displayCurrency: 'auto',
      fxStatus: null,
      isRemote: false,
      safetyMonitor: mock.safetyMonitor,
      settings: { consumptionTimeRanges: ['today', '7d', '14d'] },
    },
    cons: mock.consumption,
    acct: mock.consumption.account,
    rangeInfo: mock.consumption.selectedRange,
    activePoolFilter: 'all',
    dateSpan: '12/04 ~ 12/17',
    currentMonthIdx: 11,
    monthlyYear: 2026,
    settings: { consumptionTimeRanges: ['today', '7d', '14d'] },
    exportVisible: true,
  });
  directHost.refs.timeRangeSelect.open();
  assert.equal(directHost.refs.timeRangeSelect.refs.optionsListEl.querySelectorAll('.select-option').length, 3);
  assert.equal(directHost.refs.timeRangeSelect.el.querySelector('.select-option.is-selected')?.getAttribute('data-value'), '14d');
  directHost.destroy();
});

test('views-consumption.css scopes responsive rules strictly to standalone live view, preserves PR #267 & v1.6.8 invariants', () => {
  const css = readFileSync(new URL('../src/styles/views-consumption.css', import.meta.url), 'utf8');

  // Preserve v1.6.8 bar animations & transitions
  assert.match(css, /@starting-style\s*\{/);
  assert.match(css, /\.cons-ranking-panel\s+\.cons-item-list\.is-no-width-transition\s+\.progress-seg/);

  // Hide phone range select across BOTH embedded overview & standalone toolbar by default
  assert.match(css, /\.cons-toolbar-group\s+\.cons-range-select\s*\{[\s\S]*display:\s*none;/);

  // PR #267-compatible .cons-overview-title (never flex: 1 0 auto) and --modern-pill-select-open
  assert.match(css, /\.cons-overview-title\s*\{[\s\S]*flex:\s*0 1 auto;[\s\S]*max-width:\s*100%;/);
  assert.doesNotMatch(css, /\.cons-overview-title\s*\{[^}]*flex:\s*1 0 auto/);
  assert.match(css, /\.cons-range-select\.is-open\s+\.select-trigger\s*\{[\s\S]*--modern-pill-select-open/);

  // Two-tier summary typography via real .is-secondary-row class (not dead .cons-matrix-bottom)
  assert.match(css, /\.cons-overview-panel\s+\.cons-col\.is-secondary-row\s+\.cons-hero-num/);

  // Phone & widescreen media blocks strictly scoped under html[data-standalone="true"] .cons-view-stage
  const phoneBlock = css.match(/@media\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(phoneBlock, 'expected @media (max-width: 640px) block');
  assert.match(phoneBlock[1], /html\[data-standalone="true"\]\s+\.cons-view-stage\s+\.cons-toolbar-group\s+\.cons-range-select/);
  assert.match(phoneBlock[1], /html\[data-standalone="true"\]\s+\.cons-view-stage\s+\.cons-custom-range-bar/);
  assert.match(phoneBlock[1], /text-overflow:\s*ellipsis/);

  const wideBlock = css.match(/@media\s*\(min-width:\s*1200px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(wideBlock, 'expected @media (min-width: 1200px) block');
  assert.match(wideBlock[1], /html\[data-standalone="true"\]\s+\.cons-view-stage\s+\.cons-modules-host\.is-two-col:not\(\.is-preview\)/);
  assert.match(wideBlock[1], /html\[data-standalone="true"\]\s+\.cons-view-stage\s+\.cons-trend-panel\s+\.trend-svg\s*\{\s*height:\s*224px;/);

  // Every selector inside 640px, 420px, and 1200px standalone media blocks must begin with html[data-standalone="true"] .cons-view-stage
  for (const mediaRe of [
    /@media\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/,
    /@media\s*\(max-width:\s*420px\)\s*\{([\s\S]*?)\n\}/,
    /@media\s*\(min-width:\s*1200px\)\s*\{([\s\S]*?)\n\}/,
  ]) {
    const m = css.match(mediaRe);
    assert.ok(m);
    const selectors = [...m[1].matchAll(/([^{}]+)\{/g)].map((x) => x[1].trim());
    assert.ok(selectors.length > 0);
    for (const group of selectors) {
      for (const sel of group.split(',')) {
        assert.match(
          sel.trim(),
          /^html\[data-standalone="true"\]\s+\.cons-view-stage\b/,
          `unscoped responsive selector would leak into sidecar/overlay/preview: ${sel.trim()}`
        );
      }
    }
  }
});
