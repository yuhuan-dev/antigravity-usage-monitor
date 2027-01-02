import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import {
  buildStepInspectorTags,
  createStepInspector,
  summarizeStepTurn,
} from '../src/features/steps/StepInspector.js';
import {
  createStepCardList,
  groupStepCardsByTurn,
  pickVisibleTurnSteps,
} from '../src/features/steps/StepCardList.js';
import {
  buildColumnSizerSpec,
  selectVisibleModelProbe,
  withModelSizerOverride,
} from '../src/features/steps/stepColumnSizing.js';
import { resolveModelDisplayInfo } from '../src/domain/modelPresentation.js';
import {
  MIN_MEAN_OUTPUT_TOKENS,
  combineModelSpeeds,
  combineModelTtft,
  createSessionAnomalyCard,
  createSessionSumsCard,
  findLatestStepByAnomalyKind,
  summarizeSessionSteps,
} from '../src/features/steps/StepsSessionCards.js';
import { i18nStore, setI18nLanguage, t } from '../src/i18n/index.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';

function installMockBrowser({ wide = true, phone = false, standalone = true } = {}) {
  const layout = { wide, phone };
  const mqls = [];
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
    ro: globalThis.ResizeObserver,
  };
  const { document } = createMockDom();
  globalThis.document = document;
  if (standalone) {
    document.documentElement.setAttribute('data-standalone', 'true');
  }
  globalThis.window = {
    innerWidth: layout.phone ? 375 : layout.wide ? 1440 : 900,
    innerHeight: 900,
    location: { pathname: '/' },
    getSelection: () => ({ toString: () => '' }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: (query) => {
      const listeners = new Set();
      const mql = {
        get matches() {
          return (
            (!layout.phone && layout.wide && /min-width:\s*1200px/.test(query)) ||
            (layout.phone && /max-width:\s*640px/.test(query))
          );
        },
        addEventListener(type, fn) {
          if (type === 'change') listeners.add(fn);
        },
        removeEventListener(type, fn) {
          listeners.delete(fn);
        },
        listeners,
      };
      mqls.push(mql);
      return mql;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const restore = () => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.requestAnimationFrame = prev.raf;
    globalThis.cancelAnimationFrame = prev.caf;
    globalThis.ResizeObserver = prev.ro;
  };
  restore.setLayout = (next) => {
    Object.assign(layout, next);
    for (const mql of mqls) for (const fn of [...mql.listeners]) fn({ matches: mql.matches });
  };
  return restore;
}

function makeStep(stepIndex, extra = {}) {
  return {
    stepIndex,
    createdAtMs: Date.UTC(2026, 11, 8, 3, 0, stepIndex),
    modelShort: 'neon-4-xhigh',
    modelLabel: 'Neon 4 (XHigh)',
    tokPerSec: 60 + stepIndex,
    ttftSec: 2,
    totalDurationSec: 6,
    nativeStreamSec: 3,
    contextTokens: 1000 * stepIndex,
    inputTokens: 200,
    cacheReadTokens: 800,
    outputTokens: 120,
    thinkingTokens: 40,
    responseTokens: 80,
    cacheHitPct: 80,
    costUsd: 0.01,
    inCostUsd: 0.004,
    cacheCostUsd: 0.001,
    outCostUsd: 0.005,
    turnIndex: 1,
    ...extra,
  };
}

function hidden(el) {
  return el.hasAttribute('hidden');
}

test('StepInspector: tags, WeakMap turn isolation, full diagnostics, memoization and disabled nav guard', (tCtx) => {
  const restore = installMockBrowser();
  const prevI18n = { ...i18nStore.getState() };
  tCtx.after(() => {
    i18nStore.setState(prevI18n, { sync: true });
    restore();
  });

  setI18nLanguage('zh-CN');
  const failed = makeStep(7, {
    isCompactionStep: true,
    modelSource: 'inferred_compaction',
    turnPromptClean: 'Inspect why cache missed and safety blocked',
    streamTokPerSec: 88.4,
    uploadBytes: 24576,
    uploadSpeedBps: 512000,
    outputTokens: 0,
    thinkingTokens: 35,
    responseTokens: 65,
    anomaly: {
      count: 2,
      kinds: { rate_limit: 1, upstream: 1 },
      primaryKind: 'rate_limit',
      totalDelaySec: 2,
      severity: 'danger',
      events: [
        { attempt: 1, kind: 'rate_limit', delaySec: 2, message: '429 RESOURCE_EXHAUSTED' },
        { attempt: 2, kind: 'upstream', delaySec: 0, message: '', terminal: true },
      ],
    },
    cacheDiagnosis: {
      kind: 'ttl_expired',
      missedTokens: 32000,
      idleGapSec: 420,
      ttlSec: 300,
      prevHitPct: 92,
      penaltyUsd: 0.045,
    },
    safetyReview: {
      tier: 'heavy',
      heavyCalls: 1,
      lightCalls: 2,
      blockedMs: 1400,
      models: ['guard-heavy'],
      reasons: [{ kind: 'triggered', tier: 'heavy', text: 'Risk Signal A flagged shell call' }],
    },
  });

  const tags = buildStepInspectorTags(failed, { showSafetyReview: true });
  assert.equal(tags.length, 6, '2 anomaly kinds + backoff + cache_miss + compaction + safety');
  assert.equal(tags[0].tone, 'danger', 'rate_limit is danger');
  assert.equal(tags[1].tone, 'danger', 'terminal upstream under danger severity is danger');
  assert.equal(tags[3].tone, 'warn', 'cache_miss tag is warn');
  assert.equal(tags[4].tone, 'accent', 'compaction is accent');
  assert.equal(tags[5].tone, 'danger', 'heavy safety review tag is danger');

  const lightSafetyTags = buildStepInspectorTags(
    makeStep(8, { safetyReview: { tier: 'light', lightCalls: 1, heavyCalls: 0 } }),
    { showSafetyReview: true }
  );
  assert.equal(lightSafetyTags.length, 1);
  assert.equal(lightSafetyTags[0].tone, 'warn', 'light safety review tag is warn');
  assert.deepEqual(buildStepInspectorTags(makeStep(1)), []);

  // WeakMap turn isolation: subagent own turn #1 without rootTurnIndex must NOT merge into main turn #1
  const mainT1 = makeStep(1, { turnIndex: 1, agentId: 'main', costUsd: 0.01 });
  const subOwnT1 = makeStep(2, { turnIndex: 1, agentId: 'sub-own', isSubagent: true, costUsd: 0.05 });
  const mainT2 = makeStep(6, { turnIndex: 2, agentId: 'main', costUsd: 0.01 });
  const subRootT2 = makeStep(3, {
    turnIndex: 1,
    rootTurnIndex: 2,
    agentId: 'sub-a',
    isSubagent: true,
    costUsd: 0.02,
  });
  const revT2 = makeStep(4, { turnIndex: 2, agentId: 'main', isReverted: true, costUsd: 0.09 });
  const all = [mainT1, subOwnT1, mainT2, subRootT2, revT2, failed];

  const mainT1Sum = summarizeStepTurn(all, mainT1);
  const subOwnT1Sum = summarizeStepTurn(all, subOwnT1);
  assert.equal(mainT1Sum.steps, 2, 'main turn 1 includes mainT1 and failed(turn 1), NOT subOwnT1');
  assert.equal(subOwnT1Sum.steps, 1, 'subagent without rootTurnIndex stays isolated');
  assert.ok(Math.abs(subOwnT1Sum.costUsd - 0.05) < 1e-9);

  const turn2 = summarizeStepTurn(all, mainT2);
  assert.equal(turn2.turn, 2);
  assert.equal(turn2.steps, 2, 'live turn 2 merges main + subagent(rootTurnIndex=2), excludes reverted');
  assert.ok(Math.abs(turn2.costUsd - 0.03) < 1e-9);
  assert.deepEqual(
    turn2.agents.map((a) => a.count),
    [1, 1]
  );
  const revTurn2 = summarizeStepTurn(all, revT2);
  assert.equal(revTurn2.steps, 1);
  assert.ok(Math.abs(revTurn2.costUsd - 0.09) < 1e-9);
  assert.equal(summarizeStepTurn(all, { stepIndex: 1 }), null);

  const nav = [];
  const insp = createStepInspector({ onNavigate: (dir) => nav.push(dir) });
  tCtx.after(() => insp.destroy?.());
  insp.render(null);
  assert.equal(hidden(insp.refs.bodyEl), true);
  assert.equal(hidden(insp.refs.emptyEl), false);

  const renderCtx = {
    prevStep: makeStep(6),
    nextStep: null,
    allSteps: all,
    isRunning: false,
    showAgentBadge: false,
    showSafetyReview: true,
    currencyOpts: { displayCurrency: 'CNY', locale: 'zh-CN', fxStatus: { rates: { CNY: 7.2 } } },
  };
  insp.render(failed, renderCtx);
  assert.equal(hidden(insp.refs.bodyEl), false);
  assert.equal(insp.refs.noEl.textContent, '#7');
  assert.equal(hidden(insp.refs.badgeEl), true, 'agentBadge hidden when showAgentBadge=false');
  assert.equal(hidden(insp.refs.inferredBadgeEl), false, 'inferred badge shown');
  assert.equal(insp.refs.inferredBadgeEl.textContent, t('steps.modelInferred'));
  assert.equal(hidden(insp.refs.promptEl), false);
  assert.equal(insp.refs.promptEl.textContent, 'Inspect why cache missed and safety blocked');
  assert.equal(insp.refs.promptEl.getAttribute('title'), null, 'no unreachable native title on prompt block');
  assert.equal(insp.refs.prevBtn.hasAttribute('disabled'), false);
  assert.equal(insp.refs.nextBtn.hasAttribute('disabled'), true);
  assert.match(insp.refs.prevBtn.getAttribute('title'), /#6$/);
  assert.equal(insp.el.querySelectorAll('.step-insp-tags .step-insp-tag').length, 6);
  assert.equal(insp.el.querySelectorAll('.step-insp-event').length, 2);
  assert.match(insp.el.querySelectorAll('.step-insp-event')[0].textContent, /429 RESOURCE_EXHAUSTED/);
  assert.equal(hidden(insp.refs.cacheDiagSecEl), false, 'cache diagnosis section visible');
  assert.equal(hidden(insp.refs.safetySecEl), false, 'safety review section visible');
  assert.equal(insp.refs.safetySecEl.classList.contains('is-danger'), true);

  // Timing segments use CSS classes (no inline color-mix) and KPI grid shows stream speed + upload
  const timingSegs = insp.el.querySelectorAll('.step-insp-sec')[0].querySelectorAll('.step-insp-seg');
  assert.equal(timingSegs.length, 3);
  assert.equal(timingSegs[0].classList.contains('is-ttft'), true);
  assert.equal(timingSegs[1].classList.contains('is-stream'), true);
  assert.equal(timingSegs[2].classList.contains('is-other'), true);
  assert.match(insp.el.querySelector('.step-insp-kpis').textContent, /88\.4/);
  assert.match(insp.el.querySelector('.step-insp-kpis').textContent, /24(?:\.0)?\s*KB/i);

  // Token reconciliation: outputTokens=0 still renders thinking (35) + reply (65)
  const tokenLegs = insp.el.querySelectorAll('.step-insp-sec')[1].querySelectorAll('.step-insp-leg');
  assert.equal(tokenLegs.length, 4);
  assert.equal(tokenLegs[2].querySelector('.step-insp-leg-val').textContent, '35');
  assert.equal(tokenLegs[3].querySelector('.step-insp-leg-val').textContent, '65');

  // Render memoization: identical re-render skips DOM recreation
  const firstEventNode = insp.el.querySelectorAll('.step-insp-event')[0];
  insp.render(failed, renderCtx);
  assert.equal(
    insp.el.querySelectorAll('.step-insp-event')[0],
    firstEventNode,
    'identical renderSig keeps exact DOM nodes without churn'
  );

  // Disabled button guard: clicking disabled nextBtn is a strict no-op
  insp.refs.prevBtn.dispatchEvent({ type: 'click' });
  insp.refs.nextBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(nav, [-1], 'disabled nextBtn must not invoke onNavigate');

  // Empty cost breakdown hides cost bar (no blank grey bar)
  const noBreakdown = makeStep(9, { inCostUsd: null, cacheCostUsd: null, outCostUsd: null });
  insp.render(noBreakdown, { ...renderCtx, showAgentBadge: true, nextStep: makeStep(10) });
  assert.equal(hidden(insp.refs.badgeEl), false, 'agentBadge shown when showAgentBadge=true');
  const costBar = insp.el.querySelectorAll('.step-insp-sec')[2].querySelector('.step-insp-bar');
  assert.equal(hidden(costBar), true, 'cost bar hidden when no breakdown parts');
});

test('StepsDetailView: inspector follows newest, pins non-destructively across filters, works in turns mode, and mounts wide summary aside cleanly', async (tCtx) => {
  const restore = installMockBrowser();
  const prevI18n = { ...i18nStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };
  let view = null;
  tCtx.after(() => {
    if (view) view.destroy();
    i18nStore.setState(prevI18n, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    restore();
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'steps', stepsSubTab: 'steps', selectedAgentScope: 'all' }, { sync: true });
  view = StepsDetailView();

  const pushSteps = (steps, extraConv = {}) =>
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            modelDisplayMode: 'short',
            showStepFilterToolbar: true,
            stepTableColumns: ['step', 'model', 'tps', 'cost'],
          },
          activeConversation: {
            cascadeId: 'cid-insp',
            stepCount: steps.length,
            isRunning: true,
            recentSteps: [...steps].reverse(),
            modelBreakdown: [
              {
                label: 'Neon 4 (XHigh)',
                shortName: 'neon-4-xhigh',
                calls: steps.length,
                totalTokens: 10000,
                costUsd: 0.05,
                avgTokPerSec: 65,
                anomalySteps: 1,
                anomalyCount: 1,
                anomalyByKind: { timeout: 1 },
              },
            ],
            ...extraConv,
          },
        },
      },
      { sync: true }
    );

  const s1 = makeStep(1, {
    turnIndex: 1,
    modelShort: 'alpha-model',
    modelLabel: 'Alpha Model',
    anomaly: { count: 1, kinds: { timeout: 1 }, primaryKind: 'timeout' },
  });
  const s2 = makeStep(2, {
    turnIndex: 1,
    cacheDiagnosis: { kind: 'ttl_expired', missedTokens: 4000, penaltyUsd: 0.01 },
  });
  const s3 = makeStep(3, { turnIndex: 2 });
  pushSteps([s1, s2, s3]);
  await Promise.resolve();

  const insp = view.refs.inspector;
  const rootCls = () => view.el.className;
  const selectedKeys = () =>
    view.refs.stepsTbody.children
      .filter((tr) => tr.classList.contains('is-selected'))
      .map((tr) => tr.getAttribute('data-row-key'));
  const rowFor = (n) =>
    view.refs.stepsTbody.children.find((tr) => tr.getAttribute('data-row-key') === `cid-insp-${n}`);

  assert.match(rootCls(), /has-step-inspector/);
  assert.equal(insp.refs.noEl.textContent, '#3', 'defaults to newest step');
  assert.deepEqual(selectedKeys(), ['cid-insp-3']);
  assert.equal(insp.refs.nextBtn.hasAttribute('disabled'), true);

  // Pin step #1 via cell click
  view.refs.stepsTbody.dispatchEvent({ type: 'click', target: rowFor(1).children[1] });
  assert.equal(insp.refs.noEl.textContent, '#1');
  assert.deepEqual(selectedKeys(), ['cid-insp-1']);
  assert.equal(insp.refs.prevBtn.hasAttribute('disabled'), true);

  // Navigate forward to #2
  insp.refs.nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(insp.refs.noEl.textContent, '#2');

  // Temporary search hides #2 -> inspector shows remaining match, then clearing search restores pin #2!
  view.refs.stepSearchInput.value = 'alpha-model';
  view.refs.stepSearchInput.dispatchEvent({ type: 'input', target: view.refs.stepSearchInput });
  assert.equal(insp.refs.noEl.textContent, '#1');

  // Temporary search matches 0 steps -> inspector hides cleanly
  view.refs.stepSearchInput.value = 'does-not-exist-xyz';
  view.refs.stepSearchInput.dispatchEvent({ type: 'input', target: view.refs.stepSearchInput });
  assert.equal(hidden(insp.el), true, 'inspector hides when tableSteps is empty');
  assert.doesNotMatch(rootCls(), /has-step-inspector/);

  // Clear search -> pinned #2 automatically restores!
  view.refs.stepSearchInput.value = '';
  view.refs.stepSearchInput.dispatchEvent({ type: 'input', target: view.refs.stepSearchInput });
  assert.equal(hidden(insp.el), false);
  assert.equal(insp.refs.noEl.textContent, '#2', 'non-destructive pin restores after clearing search');

  // New step arrives while #2 is pinned -> stays on #2
  const s4 = makeStep(4, { turnIndex: 2 });
  pushSteps([s1, s2, s3, s4]);
  await Promise.resolve();
  assert.equal(insp.refs.noEl.textContent, '#2');

  // Selecting newest (#4) resumes auto-follow
  view.refs.stepsTbody.dispatchEvent({ type: 'click', target: rowFor(4) });
  assert.equal(insp.refs.noEl.textContent, '#4');
  pushSteps([s1, s2, s3, s4, makeStep(5, { turnIndex: 2 })]);
  await Promise.resolve();
  assert.equal(insp.refs.noEl.textContent, '#5');

  // Turns mode on widescreen: expanding a turn and clicking nested step row inspects it
  uiStore.setState({ stepsSubTab: 'turns' }, { sync: true });
  await Promise.resolve();
  assert.match(rootCls(), /has-step-inspector/);
  const turnHeader = view.refs.turnsList.el.querySelector('.step-turn-header');
  assert.ok(turnHeader, 'turn header exists');
  turnHeader.dispatchEvent({ type: 'click', target: turnHeader });
  const nestedRow = view.refs.turnsList.el.querySelector('.step-turn-body tbody tr[data-row-key]');
  assert.ok(nestedRow, 'expanded turn renders nested step rows with data-row-key');
  const nestedKey = nestedRow.getAttribute('data-row-key');
  const expectedNo = `#${nestedKey.split('-').at(-1)}`;
  view.refs.turnsList.el.dispatchEvent({ type: 'click', target: nestedRow.children[1] || nestedRow });
  assert.equal(insp.refs.noEl.textContent, expectedNo);
  assert.equal(nestedRow.classList.contains('is-selected'), true);

  // Switch to summary ('models') tab: inspector hides, wide summaryAsideEl mounts as sibling on rootEl
  uiStore.setState({ stepsSubTab: 'models' }, { sync: true });
  await Promise.resolve();
  assert.doesNotMatch(rootCls(), /has-step-inspector/);
  assert.equal(hidden(insp.el), true);
  assert.equal(hidden(view.refs.summaryAsideEl), false);
  assert.equal(view.refs.summaryAsideEl.parentNode, view.el, 'summaryAsideEl is a direct child of .steps-view-root');
  const modelsPane = view.refs.modelsScroll.el.querySelector('.models-analytics-pane');
  assert.deepEqual(
    modelsPane.children.map((c) => c.className),
    ['panel smodel-section'],
    'models-analytics-pane preserves exact v1.6.8 child contract'
  );
  assert.equal(view.el.querySelector('.steps-anomaly-strip'), null, 'forbidden anomaly strip absent');
  assert.equal(view.el.querySelector('.smodel-anomaly-tag'), null, 'forbidden model anomaly tag absent');

  // Session anomaly card includes cache_miss + timeout; clicking cache_miss clears search & switches to steps
  const anomRows = view.refs.sessionAnomalyCard.refs.listEl.children;
  assert.equal(anomRows.length, 2, 'timeout + cache_miss');
  view.refs.stepSearchInput.value = 'stale-query';
  anomRows[1].dispatchEvent({ type: 'click' });
  await Promise.resolve();
  assert.equal(uiStore.getState().stepsSubTab, 'steps');
  assert.equal(view.refs.stepSearchInput.value, '', 'onFilterSteps clears stepSearchInput');
  assert.equal(
    view.refs.stepQuickChipsEl.querySelector('[data-seg-value="cache_miss"]').classList.contains('is-active'),
    true
  );
});

test('StepsDetailView: narrow or VS Code layouts keep inspector and summary aside hidden', async (tCtx) => {
  const restore = installMockBrowser({ wide: false });
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };
  let view = null;
  tCtx.after(() => {
    if (view) view.destroy();
    telemetryStore.setState(prevTel, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    restore();
  });

  uiStore.setState({ activeView: 'steps', stepsSubTab: 'steps', selectedAgentScope: 'all' }, { sync: true });
  view = StepsDetailView();
  telemetryStore.setState(
    {
      telemetry: {
        settings: { modelDisplayMode: 'short', stepTableColumns: ['step', 'model', 'tps', 'cost'] },
        activeConversation: {
          cascadeId: 'cid-narrow',
          stepCount: 2,
          recentSteps: [makeStep(2), makeStep(1)],
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );
  await Promise.resolve();

  assert.doesNotMatch(view.el.className, /has-step-inspector/);
  assert.equal(hidden(view.refs.inspector.el), true);
  assert.equal(hidden(view.refs.summaryAsideEl), true);
  const rows = view.refs.stepsTbody.children;
  view.refs.stepsTbody.dispatchEvent({ type: 'click', target: rows[1] });
  assert.equal(rows.filter((tr) => tr.classList.contains('is-selected')).length, 0);

  uiStore.setState({ stepsSubTab: 'models' }, { sync: true });
  await Promise.resolve();
  assert.equal(hidden(view.refs.summaryAsideEl), true, 'summaryAsideEl stays hidden on narrow layout');
});

test('StepsSessionCards: Pitfall #20 speed rules, exact speedSummary/ttftSampleCount weighting, cache_miss & locale refresh', (tCtx) => {
  const restore = installMockBrowser();
  const prevI18n = { ...i18nStore.getState() };
  tCtx.after(() => {
    i18nStore.setState(prevI18n, { sync: true });
    restore();
  });

  setI18nLanguage('zh-CN');
  assert.equal(MIN_MEAN_OUTPUT_TOKENS, 50);
  const steps = [
    makeStep(1, { tokPerSec: 50, outputTokens: 100, ttftSec: 2, inputTokens: 100, cacheReadTokens: 300 }),
    makeStep(2, { tokPerSec: 100, outputTokens: 100, ttftSec: 4, inputTokens: 100, cacheReadTokens: 500 }),
    // Pitfall #20: <50 output tokens excluded from avgTokPerSec, still included in avgTtftSec & validSteps!
    makeStep(3, { tokPerSec: 500, outputTokens: 40, ttftSec: 6, inputTokens: 0, cacheReadTokens: 0 }),
    // speedSampleEligible === false excluded from avgTokPerSec
    makeStep(4, { tokPerSec: 400, outputTokens: 200, speedSampleEligible: false, ttftSec: null, inputTokens: 0, cacheReadTokens: 0 }),
    // Compaction, image-gen, failed excluded from validSteps, avgTokPerSec, avgTtftSec
    makeStep(5, { isCompactionStep: true, tokPerSec: 999, outputTokens: 100, ttftSec: 99, inputTokens: 0, cacheReadTokens: 0 }),
    makeStep(6, { isImageGenStep: true, tokPerSec: 888, outputTokens: 100, ttftSec: 88, inputTokens: 0, cacheReadTokens: 0 }),
    makeStep(7, {
      isFailedAttemptStep: true,
      tokPerSec: null,
      ttftSec: null,
      inputTokens: 0,
      cacheReadTokens: 0,
      anomaly: { count: 1, kinds: { rate_limit: 1 }, primaryKind: 'rate_limit' },
    }),
  ];
  const sum = summarizeSessionSteps(steps);
  assert.equal(sum.steps, 7);
  assert.equal(sum.validSteps, 4);
  // Only steps #1 (100/50=2s) and #2 (100/100=1s) count toward speed: 200 / 3
  assert.ok(Math.abs(sum.avgTokPerSec - 200 / 3) < 1e-9);
  // Steps #1 (2s), #2 (4s), #3 (6s) count toward TTFT: mean = 4.0
  assert.equal(sum.avgTtftSec, 4);
  assert.equal(sum.cacheHitPct, 80);

  // Exact speedSummary.tokens / speedSummary.seconds takes precedence over fallback outputTokens
  const exactSpeed = combineModelSpeeds([
    { avgTokPerSec: 50, outputTokens: 9999, speedSummary: { tokens: 300, seconds: 5 } },
    { avgTokPerSec: 100, outputTokens: 1, speedSummary: { tokens: 700, seconds: 5 } },
  ]);
  assert.equal(exactSpeed, 100, '(300 + 700) / (5 + 5) = 100');
  assert.equal(
    combineModelSpeeds([], { speedSummary: { tokens: 500, seconds: 4 } }),
    125,
    'falls back to activeModelSource.speedSummary'
  );
  assert.equal(combineModelSpeeds([{ avgTokPerSec: null }]), null);

  // ttftSampleCount weighting
  const weightedTtft = combineModelTtft([
    { avgTtftSec: 1, calls: 100, ttftSampleCount: 1 },
    { avgTtftSec: 5, calls: 1, ttftSampleCount: 3 },
  ]);
  assert.equal(weightedTtft, 4, '(1*1 + 5*3) / 4 = 4');

  const sums = createSessionSumsCard();
  sums.render(sum, { totalTokens: 57_500_000, costUsd: 22.74, avgTokPerSec: 86.5, avgTtftSec: 3.0 });
  const values = sums.el.querySelectorAll('.sstep-sum-value').map((el) => el.textContent);
  assert.deepEqual(values, ['7', '57.5M', '$22.74', '86.5', '3.0', '80%']);
  assert.match(sums.el.querySelectorAll('.sstep-sum-unit')[0].textContent, /有效 4/);

  // refreshLocale updates unitEl ("有效 4" -> "4 valid")
  setI18nLanguage('en-US');
  sums.refreshLocale();
  assert.equal(
    sums.el.querySelectorAll('.sstep-sum-unit')[0].textContent,
    t('steps.sumValid', { n: 4 })
  );

  // findLatestStepByAnomalyKind supports standard kinds + cache_miss
  setI18nLanguage('zh-CN');
  const latest = findLatestStepByAnomalyKind([
    makeStep(7, { anomaly: { count: 1, kinds: { capacity: 1 } } }),
    makeStep(8, { cacheDiagnosis: { kind: 'prefix_changed', missedTokens: 5000 } }),
    makeStep(9, { anomaly: { count: 2, kinds: { capacity: 1, rate_limit: 1 } } }),
  ]);
  assert.equal(latest.get('capacity').stepIndex, 9);
  assert.equal(latest.get('rate_limit').stepIndex, 9);
  assert.equal(latest.get('cache_miss').stepIndex, 8);

  const picked = [];
  const card = createSessionAnomalyCard({ onPickKind: (k) => picked.push(k) });
  card.render([], {});
  assert.equal(hidden(card.el), true);
  card.render(
    [
      ['capacity', 2],
      ['rate_limit', 1],
      ['cache_miss', 1],
    ],
    { count: 4, steps: 3, latestByKind: latest }
  );
  assert.equal(hidden(card.el), false);
  const rows = card.refs.listEl.children;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].querySelector('.sstep-anom-ref').textContent, '#9');
  assert.equal(rows[1].querySelector('.step-anomaly-tag').classList.contains('is-danger'), true);
  assert.equal(rows[2].querySelector('.step-anomaly-tag').classList.contains('is-cache-miss'), true);
  assert.equal(rows[2].querySelector('.sstep-anom-ref').textContent, '#8');
  rows[1].dispatchEvent({ type: 'click' });
  rows[2].dispatchEvent({ type: 'click' });
  assert.deepEqual(picked, ['rate_limit', 'cache_miss']);
});

test('StepCardList: groups steps via stepTurnRollup, folds long turns, and virtualizes 5,000 steps under strict DOM caps', (tCtx) => {
  const restore = installMockBrowser({ phone: true });
  const prevI18n = { ...i18nStore.getState() };
  tCtx.after(() => {
    i18nStore.setState(prevI18n, { sync: true });
    restore();
  });
  setI18nLanguage('zh-CN');

  const steps = [
    makeStep(0, { turnIndex: null }),
    makeStep(1, { turnIndex: 1 }),
    makeStep(2, { turnIndex: 1 }),
    makeStep(3, { turnIndex: 2 }),
    makeStep(4, { turnIndex: 2, anomaly: { count: 1, kinds: { timeout: 1 }, primaryKind: 'timeout' } }),
    makeStep(5, { turnIndex: 2 }),
    makeStep(6, { turnIndex: 2, isCompactionStep: true }),
    makeStep(7, { turnIndex: 2 }),
    makeStep(8, { turnIndex: 2 }),
  ];
  const groups = groupStepCardsByTurn(steps);
  assert.deepEqual(
    groups.map((g) => g.key),
    ['turn:2', 'turn:1', 'turn:none']
  );
  const turn2 = groups[0];
  assert.deepEqual(
    turn2.steps.map((st) => st.stepIndex),
    [8, 7, 6, 5, 4, 3]
  );

  // 6-step folded turn: newest #8 + compaction #6 + anomaly #4
  const folded = pickVisibleTurnSteps(turn2.steps);
  assert.deepEqual(
    folded.visible.map((st) => st.stepIndex),
    [8, 6, 4]
  );
  assert.equal(folded.hiddenCount, 3);
  const open = pickVisibleTurnSteps(turn2.steps, { expanded: true });
  assert.equal(open.visible.length, 6);
  assert.equal(open.hiddenCount, 0);

  // Short turn (<= 4 steps) shows all
  const short = pickVisibleTurnSteps(groups[1].steps);
  assert.deepEqual(
    short.visible.map((st) => st.stepIndex),
    [2, 1]
  );
  assert.equal(short.hiddenCount, 0);

  // Virtual windowing stress test: 5,000 steps across 500 turns (10 steps/turn)
  const huge = [];
  for (let turnNo = 1; turnNo <= 500; turnNo += 1) {
    for (let j = 0; j < 10; j += 1) {
      const idx = (turnNo - 1) * 10 + j + 1;
      huge.push(makeStep(idx, { turnIndex: turnNo, turnPromptClean: `Turn ${turnNo} prompt` }));
    }
  }
  const list = createStepCardList();
  tCtx.after(() => list.destroy());
  list.el.clientHeight = 600;
  list.render(huge, { cascadeId: 'cid-5k', allSteps: huge, locale: 'zh-CN' });

  const mountedGroups = list.refs.listEl.children.length;
  const mountedCards = list.el.querySelectorAll('.step-card').length;
  assert.ok(mountedGroups > 0 && mountedGroups < 25, `expected <25 mounted turn groups, got ${mountedGroups}`);
  assert.ok(mountedCards > 0 && mountedCards < 80, `expected <80 mounted cards, got ${mountedCards}`);
  assert.equal(hidden(list.refs.bottomSpacerEl), false, 'bottom virtual spacer active');

  // Scroll deep into list -> window shifts, top spacer activates
  list.el.scrollTop = 12000;
  list.el.dispatchEvent({ type: 'scroll' });
  assert.equal(hidden(list.refs.topSpacerEl), false, 'top virtual spacer active after scroll');
  assert.ok(list.refs.listEl.children.length < 25, 'mounted groups remain bounded after scroll');

  // Single 150-step turn expands in +40 pages with sibling collapse button
  const megaTurn = [];
  for (let i = 1; i <= 150; i += 1) {
    megaTurn.push(makeStep(i, { turnIndex: 1 }));
  }
  list.reset();
  list.render(megaTurn, { cascadeId: 'cid-mega', allSteps: megaTurn, locale: 'zh-CN' });
  assert.equal(list.el.querySelectorAll('.step-card').length, 1, 'collapsed shows newest step');
  list.el.querySelector('.step-card-more').dispatchEvent({ type: 'click' });
  assert.equal(list.el.querySelectorAll('.step-card').length, 40, 'first expand caps at 40 cards');
  assert.equal(hidden(list.el.querySelector('.step-card-collapse')), false, 'sibling collapse button shown');
  list.el.querySelector('.step-card-more').dispatchEvent({ type: 'click' });
  assert.equal(list.el.querySelectorAll('.step-card').length, 80, 'second click paginates to 80 cards');
  list.el.querySelector('.step-card-collapse').dispatchEvent({ type: 'click' });
  assert.equal(list.el.querySelectorAll('.step-card').length, 1, 'collapse returns to folded view');
});

test('StepsDetailView: phone layout swaps to cards, preserves scrollTop, closes on Escape & empty list, and supports showAllAgents', async (tCtx) => {
  const restore = installMockBrowser({ phone: true });
  const prevI18n = { ...i18nStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };
  let view = null;
  tCtx.after(() => {
    if (view) view.destroy();
    i18nStore.setState(prevI18n, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    restore();
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'steps', stepsSubTab: 'steps', selectedAgentScope: 'all' }, { sync: true });
  view = StepsDetailView();

  const pushSteps = (steps, cascadeId = 'cid-phone', extraConv = {}) =>
    telemetryStore.setState(
      {
        telemetry: {
          settings: { modelDisplayMode: 'short', stepTableColumns: ['step', 'model', 'tps', 'cost'] },
          activeConversation: {
            cascadeId,
            stepCount: steps.length,
            isRunning: true,
            recentSteps: [...steps].reverse(),
            modelBreakdown: [],
            ...extraConv,
          },
        },
      },
      { sync: true }
    );

  const steps = [
    makeStep(1, { turnIndex: 1, turnPromptClean: 'First prompt' }),
    makeStep(2, { turnIndex: 1, turnPromptClean: 'First prompt' }),
    ...[3, 4, 5, 6, 7, 8, 9].map((n) =>
      makeStep(n, {
        turnIndex: 2,
        isLatestTurn: true,
        turnPromptClean: 'Second prompt',
        ...(n === 5 ? { anomaly: { count: 1, kinds: { timeout: 1 }, primaryKind: 'timeout' } } : {}),
      })
    ),
  ];
  pushSteps(steps);
  await Promise.resolve();

  const { cardList, phoneBackEl, inspector } = view.refs;
  const rootCls = () => view.el.className;
  const groupEls = () => cardList.refs.listEl.children;
  const cardKeys = (groupEl) =>
    groupEl.querySelectorAll('.step-card').map((c) => c.getAttribute('data-row-key'));
  const cardFor = (n) =>
    cardList.el.querySelectorAll('.step-card').find((c) => c.getAttribute('data-row-key') === `cid-phone-${n}`);

  assert.match(rootCls(), /is-phone-cards/);
  assert.doesNotMatch(rootCls(), /has-step-inspector/);
  assert.equal(view.refs.stepsTbody.children.length, 0);
  assert.equal(hidden(phoneBackEl), true);
  assert.equal(groupEls().length, 2);
  const [g2, g1] = groupEls();
  assert.equal(g2.querySelector('.step-card-gtitle').textContent, '第 2 轮');
  assert.equal(g2.querySelector('.step-card-gprompt').textContent, 'Second prompt');
  assert.equal(g2.querySelector('.step-insp-tag').textContent, '进行中');
  assert.equal(g1.querySelector('.step-insp-tag').textContent, '已完成');
  assert.deepEqual(cardKeys(g2), ['cid-phone-9', 'cid-phone-5']);
  assert.deepEqual(cardKeys(g1), ['cid-phone-2', 'cid-phone-1']);
  const more2 = g2.querySelector('.step-card-more');
  assert.equal(hidden(more2), false);
  assert.equal(more2.textContent, '其余 5 步');
  assert.equal(hidden(g1.querySelector('.step-card-more')), true);

  // Expand & collapse notifies outer scrollbar
  let scrollRefreshes = 0;
  const origRefresh = view.refs.cardsScroll.refresh;
  view.refs.cardsScroll.refresh = () => {
    scrollRefreshes += 1;
    origRefresh();
  };
  more2.dispatchEvent({ type: 'click' });
  assert.equal(cardKeys(g2).length, 7);
  assert.equal(more2.textContent, '收起');
  more2.dispatchEvent({ type: 'click' });
  assert.equal(cardKeys(g2).length, 2);
  assert.ok(scrollRefreshes >= 2);

  // Save & restore cardList scrollTop across phone full-page detail open/close
  cardList.el.scrollTop = 240;
  const focused = [];
  const backBtn = phoneBackEl.querySelector('.steps-phone-back-btn');
  backBtn.focus = () => focused.push('back');
  const card5 = cardFor(5);
  card5.focus = () => focused.push('card-5');
  card5.dispatchEvent({ type: 'click' });
  assert.match(rootCls(), /is-phone-detail/);
  assert.equal(hidden(inspector.el), false);
  assert.equal(hidden(phoneBackEl), false);
  assert.equal(inspector.refs.noEl.textContent, '#5');
  assert.equal(phoneBackEl.querySelector('.steps-phone-back-title').textContent, '步骤 #5');
  assert.deepEqual(focused, ['back']);

  // Navigate to #6 while new step #10 arrives -> stays on #6
  inspector.refs.nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(inspector.refs.noEl.textContent, '#6');
  const steps10 = [...steps, makeStep(10, { turnIndex: 2, isLatestTurn: true })];
  pushSteps(steps10);
  await Promise.resolve();
  assert.equal(inspector.refs.noEl.textContent, '#6');

  // Escape key closes phone detail and restores saved scrollTop + card focus
  document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.match(rootCls(), /is-phone-cards/);
  assert.doesNotMatch(rootCls(), /is-phone-detail/);
  assert.equal(cardList.el.scrollTop, 240, 'saved cardList scrollTop restored on close');
  assert.deepEqual(focused, ['back', 'card-5']);

  // Auto-close phone detail if tableSteps becomes empty
  cardFor(5).dispatchEvent({ type: 'click' });
  assert.match(rootCls(), /is-phone-detail/);
  pushSteps([], 'cid-phone', {
    hasSubagents: true,
    agents: [
      { agentId: 'main', isMain: true, recentSteps: [] },
      { agentId: 'sub-empty', recentSteps: [] },
    ],
  });
  await Promise.resolve();
  assert.doesNotMatch(rootCls(), /is-phone-detail/, 'phone detail auto-closes on empty tableSteps');
  assert.equal(hidden(inspector.el), true);

  // emptyNoAgentSteps shows steps.showAllAgents button and resets scope to 'all'
  uiStore.setState({ selectedAgentScope: 'sub-empty' }, { sync: true });
  await Promise.resolve();
  const showAllBtn = view.el.querySelector('.steps-empty-action');
  assert.equal(hidden(showAllBtn), false);
  assert.equal(showAllBtn.textContent, t('steps.showAllAgents'));
  showAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(uiStore.getState().selectedAgentScope, 'all');
});

test('StepCardList: reverted branches, root prompts, display settings and localized failed token text', (tCtx) => {
  const restore = installMockBrowser({ phone: true });
  const prevI18n = { ...i18nStore.getState() };
  tCtx.after(() => {
    i18nStore.setState(prevI18n, { sync: true });
    restore();
  });
  setI18nLanguage('zh-CN');

  const revA = makeStep(3, { turnIndex: 2, isReverted: true, costUsd: 0.11, turnPromptClean: 'old branch' });
  const live = makeStep(4, { turnIndex: 2, costUsd: 0.27, isLatestTurn: true, turnPromptClean: 'new branch' });
  const done = makeStep(2, { turnIndex: 1, costUsd: 0.05 });
  const all = [done, revA, live];
  assert.deepEqual(
    groupStepCardsByTurn(all).map((g) => g.key),
    ['turn:2', 'rev:turn:2', 'turn:1']
  );

  const list = createStepCardList();
  tCtx.after(() => list.destroy());
  const ctx = {
    cascadeId: 'cid-cards',
    allSteps: all,
    displaySettings: { modelDisplayMode: 'short' },
    isRunning: true,
    showAgentBadge: false,
    locale: 'zh-CN',
  };
  list.render(all, ctx);
  const [gLive, gRev, gDone] = list.refs.listEl.children;
  assert.equal(gLive.querySelector('.step-insp-tag').textContent, '进行中');
  assert.equal(gLive.querySelector('.step-card-gmeta').textContent, '1 步 · $0.27');
  assert.equal(gRev.querySelector('.step-insp-tag').textContent, '已回退');
  assert.equal(gRev.querySelector('.step-card-gmeta').textContent, '1 步 · $0.11');
  assert.equal(gDone.querySelector('.step-insp-tag').textContent, '已完成');

  // Root prompt rendered as touch-accessible 1-line .step-card-gprompt
  const sub = makeStep(7, {
    turnIndex: 1,
    rootTurnIndex: 5,
    agentId: 'sub-1',
    isSubagent: true,
    turnPromptClean: 'subagent task',
    rootTurnPromptClean: 'main question',
  });
  list.render([sub], { ...ctx, allSteps: [sub], useRootTurn: true });
  assert.equal(list.refs.listEl.children[0].querySelector('.step-card-gprompt').textContent, 'main question');

  // Changing modelDisplayMode re-renders card model text
  const upstreamStep = makeStep(8, {
    turnIndex: 1,
    modelShort: 'neon-4-xhigh',
    upstreamModel: 'upstream-real-model',
  });
  const shortText = resolveModelDisplayInfo(upstreamStep, { modelDisplayMode: 'short' }, { fallback: '—' });
  const upText = resolveModelDisplayInfo(upstreamStep, { modelDisplayMode: 'upstream' }, { fallback: '—' });
  assert.notEqual(shortText.baseText, upText.baseText);
  list.render([upstreamStep], { ...ctx, allSteps: [upstreamStep] });
  assert.equal(list.el.querySelector('.step-card-model').textContent, shortText.baseText);
  list.render([upstreamStep], {
    ...ctx,
    allSteps: [upstreamStep],
    displaySettings: { modelDisplayMode: 'upstream' },
  });
  assert.equal(list.el.querySelector('.step-card-model').textContent, upText.baseText);

  // Failed step uses localized t('steps.inspTokens') instead of hardcoded string
  const failedStep = makeStep(9, { turnIndex: 1, isFailedAttemptStep: true });
  list.render([failedStep], { ...ctx, allSteps: [failedStep] });
  assert.equal(list.el.querySelector('.step-card-tok').textContent, `${t('steps.inspTokens')} —`);
});

test('stepColumnSizing: selectVisibleModelProbe & withModelSizerOverride preserve inferred badge width on virtualized tables', () => {
  const longPlain = makeStep(1, {
    modelShort: 'Model-VeryLongModelName',
    modelLabel: 'Model-VeryLongModelName',
    modelSource: 'generator',
  });
  const shortInferred = makeStep(2, {
    modelShort: 'Short',
    modelLabel: 'Short',
    modelSource: 'inferred_compaction',
  });
  const ctx = { displaySettings: { modelDisplayMode: 'short' } };

  // selectVisibleModelProbe synthesizes worst-case (longest name + inferred badge) without mutating source
  const probe = selectVisibleModelProbe([longPlain, shortInferred], 0, 1, ctx);
  assert.equal(probe.modelShort, longPlain.modelShort);
  assert.equal(probe.modelSource, 'inferred_compaction');
  assert.equal(longPlain.modelSource, 'generator', 'source step is not mutated');

  // withModelSizerOverride must NOT short-circuit when only modelSource flips to inferred_compaction
  const baseSpec = buildColumnSizerSpec([longPlain], ['step', 'model'], new Set(['step', 'model']), ctx);
  assert.equal(baseSpec.colSteps.model.modelSource, 'generator');
  const samePlain = withModelSizerOverride(baseSpec, longPlain, ['step', 'model'], ctx);
  assert.equal(samePlain, baseSpec, 'identical model text & inferred state short-circuits');

  const inferredSameName = { ...longPlain, modelSource: 'inferred_compaction' };
  const overridden = withModelSizerOverride(baseSpec, inferredSameName, ['step', 'model'], ctx);
  assert.notEqual(overridden, baseSpec, 'inferred state change bypasses short-circuit');
  assert.equal(overridden.colSteps.model.modelSource, 'inferred_compaction');
  assert.notEqual(overridden.sig, baseSpec.sig, 'sizer signature reflects inferred state');
});
