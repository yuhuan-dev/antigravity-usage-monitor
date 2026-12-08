import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import {
  buildStepInspectorTags,
  createStepInspector,
  summarizeStepTurn,
} from '../src/features/steps/StepInspector.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';

function installMockBrowser({ wide = true } = {}) {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
    ro: globalThis.ResizeObserver,
  };
  const { document } = createMockDom();
  globalThis.document = document;
  // 独立窗口宽屏：检查器只在这种布局下渲染
  document.documentElement.setAttribute('data-standalone', 'true');
  globalThis.window = {
    innerWidth: wide ? 1440 : 900,
    innerHeight: 900,
    location: { pathname: '/' },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: (query) => ({
      matches: wide && /min-width:\s*1200px/.test(query),
      addEventListener() {},
      removeEventListener() {},
    }),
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
  return () => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.requestAnimationFrame = prev.raf;
    globalThis.cancelAnimationFrame = prev.caf;
    globalThis.ResizeObserver = prev.ro;
  };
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

test('StepInspector: tags, turn summary and one-step render with events, nav and empty state', () => {
  const restore = installMockBrowser();
  const prevLocale = i18nStore.getState().locale;
  try {
    setI18nLanguage('zh-CN');
    const failed = makeStep(7, {
      isCompactionStep: true,
      anomaly: {
        count: 2,
        kinds: { rate_limit: 1, server: 1 },
        primaryKind: 'rate_limit',
        totalDelaySec: 2,
        severity: 'danger',
        events: [
          { attempt: 1, kind: 'rate_limit', delaySec: 2, message: '429 RESOURCE_EXHAUSTED' },
          { attempt: 2, kind: 'server', delaySec: 0, message: '', terminal: true },
        ],
      },
    });
    const tags = buildStepInspectorTags(failed);
    assert.equal(tags.length, 4, 'two anomaly kinds + backoff + compaction');
    assert.equal(tags[0].tone, 'danger', 'rate limit is a danger tag');
    assert.equal(tags[1].tone, 'warn');
    assert.equal(tags[3].tone, 'accent', 'compaction uses the accent tag');
    assert.deepEqual(buildStepInspectorTags(makeStep(1)), []);

    const all = [
      makeStep(5, { turnIndex: 1 }),
      makeStep(6, { turnIndex: 2 }),
      makeStep(2, { turnIndex: 2, agentId: 'sub-a', isSubagent: true, rootTurnIndex: 2, costUsd: 0.02 }),
      failed,
    ];
    const turn = summarizeStepTurn(all, makeStep(6, { turnIndex: 2 }));
    assert.equal(turn.turn, 2);
    assert.equal(turn.steps, 2);
    assert.ok(Math.abs(turn.costUsd - 0.03) < 1e-9);
    assert.deepEqual(
      turn.agents.map((a) => a.count),
      [1, 1],
      'main and the subagent each have one step in turn 2'
    );
    assert.equal(summarizeStepTurn(all, { stepIndex: 1 }), null);

    const nav = [];
    const insp = createStepInspector({ onNavigate: (dir) => nav.push(dir) });
    insp.render(null);
    assert.equal(hidden(insp.refs.bodyEl), true);
    assert.equal(hidden(insp.refs.emptyEl), false);

    insp.render(failed, { prevStep: makeStep(6), nextStep: null, allSteps: all, isRunning: false });
    assert.equal(hidden(insp.refs.bodyEl), false);
    assert.equal(insp.refs.noEl.textContent, '#7');
    assert.equal(insp.refs.prevBtn.hasAttribute('disabled'), false);
    assert.equal(insp.refs.nextBtn.hasAttribute('disabled'), true);
    assert.match(insp.refs.prevBtn.getAttribute('title'), /#6$/);
    assert.equal(insp.el.querySelectorAll('.step-insp-tags .step-insp-tag').length, 4);
    assert.equal(insp.el.querySelectorAll('.step-insp-event').length, 2);
    const firstEventText = insp.el.querySelectorAll('.step-insp-event')[0].textContent;
    assert.match(firstEventText, /429 RESOURCE_EXHAUSTED/);
    // 耗时拆解三段（首字 2s / 流式 3s / 其余 1s）都画出来
    const timingSegs = insp.el.querySelectorAll('.step-insp-sec')[0].querySelectorAll('.step-insp-seg');
    assert.equal(timingSegs.length, 3);
    // Token 构成：新输入 / 缓存 / 思考 / 正文
    assert.equal(insp.el.querySelectorAll('.step-insp-sec')[1].querySelectorAll('.step-insp-leg').length, 4);

    insp.refs.prevBtn.dispatchEvent({ type: 'click' });
    insp.refs.nextBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(nav, [-1, 1]);
    insp.destroy?.();
  } finally {
    setI18nLanguage(prevLocale);
    restore();
  }
});

test('StepsDetailView: inspector follows the newest step, pins on row click, navigates by time and hides on the summary tab', async (t) => {
  const restore = installMockBrowser();
  const prevLocale = i18nStore.getState().locale;
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };
  let view = null;
  t.after(() => {
    if (view) view.destroy();
    setI18nLanguage(prevLocale);
    telemetryStore.setState(prevTel, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    restore();
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'steps', stepsSubTab: 'steps', selectedAgentScope: 'all' }, { sync: true });
  view = StepsDetailView();

  const pushSteps = (steps) =>
    telemetryStore.setState(
      {
        telemetry: {
          settings: {
            modelDisplayMode: 'short',
            stepTableColumns: ['step', 'model', 'tps', 'cost'],
          },
          activeConversation: {
            cascadeId: 'cid-insp',
            stepCount: steps.length,
            isRunning: true,
            // 表格默认按时间倒序
            recentSteps: [...steps].reverse(),
            modelBreakdown: [],
          },
        },
      },
      { sync: true }
    );

  const s1 = makeStep(1);
  const s2 = makeStep(2);
  const s3 = makeStep(3);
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
  assert.equal(insp.refs.noEl.textContent, '#3', 'defaults to the newest step');
  assert.deepEqual(selectedKeys(), ['cid-insp-3']);
  assert.equal(insp.refs.nextBtn.hasAttribute('disabled'), true);

  // 点第 1 步所在行的某个单元格：选中并固定
  const td = rowFor(1).children[1];
  view.refs.stepsTbody.dispatchEvent({ type: 'click', target: td });
  assert.equal(insp.refs.noEl.textContent, '#1');
  assert.deepEqual(selectedKeys(), ['cid-insp-1']);
  assert.equal(insp.refs.prevBtn.hasAttribute('disabled'), true);

  // 下一步按时间走到 #2
  insp.refs.nextBtn.dispatchEvent({ type: 'click' });
  assert.equal(insp.refs.noEl.textContent, '#2');

  // 新步到来时仍停在用户选的 #2
  const s4 = makeStep(4);
  pushSteps([s1, s2, s3, s4]);
  await Promise.resolve();
  assert.equal(insp.refs.noEl.textContent, '#2');
  assert.deepEqual(selectedKeys(), ['cid-insp-2']);

  // 选回最新一步后恢复跟随
  view.refs.stepsTbody.dispatchEvent({ type: 'click', target: rowFor(4) });
  assert.equal(insp.refs.noEl.textContent, '#4');
  pushSteps([s1, s2, s3, s4, makeStep(5)]);
  await Promise.resolve();
  assert.equal(insp.refs.noEl.textContent, '#5');

  // 切到总汇总时检查器整个收起
  uiStore.setState({ stepsSubTab: 'models' }, { sync: true });
  await Promise.resolve();
  assert.doesNotMatch(rootCls(), /has-step-inspector/);
  assert.equal(insp.el.hasAttribute('hidden'), true);
  uiStore.setState({ stepsSubTab: 'steps' }, { sync: true });
  await Promise.resolve();
  assert.match(rootCls(), /has-step-inspector/);
});

test('StepsDetailView: narrow or VS Code layouts keep the inspector hidden and never mark rows selected', async (t) => {
  const restore = installMockBrowser({ wide: false });
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };
  let view = null;
  t.after(() => {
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
  assert.equal(view.refs.inspector.el.hasAttribute('hidden'), true);
  const rows = view.refs.stepsTbody.children;
  view.refs.stepsTbody.dispatchEvent({ type: 'click', target: rows[1] });
  assert.equal(rows.filter((tr) => tr.classList.contains('is-selected')).length, 0);
});
