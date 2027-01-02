import assert from 'node:assert/strict';
import test from 'node:test';
import { ContextSegmentMeter } from '../src/components/widgets/ContextSegmentMeter.js';
import { ContextWindowWidget } from '../src/components/widgets/ContextWindowWidget.js';
import { createStepCardList } from '../src/features/steps/StepCardList.js';
import { buildColumnSizerSpec } from '../src/features/steps/stepColumnSizing.js';
import { i18nStore, t } from '../src/i18n/index.js';
import { STEP_COLUMN_REGISTRY } from '../src/registries/stepColumnRegistry.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { LiveOverviewView } from '../src/views/LiveOverviewView.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';
import { createMockDom } from './mock-dom.mjs';

const sync = { sync: true };
const setLocale = (locale) => i18nStore.setState({ language: locale, locale }, sync);
const setUi = (patch) => uiStore.setState(patch, sync);
const setTelemetry = (telemetry) => telemetryStore.setState({ telemetry }, sync);
const hidden = (el) => el.hasAttribute('hidden');
const click = (el) => el.dispatchEvent({ type: 'click', stopPropagation() {} });

function installBrowser(testContext, { view = 'overview', phone = false, wide = false } = {}) {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousI18n = i18nStore.getState();
  const { document } = createMockDom();
  if (phone || wide) document.documentElement.setAttribute('data-standalone', 'true');
  globalThis.document = document;
  globalThis.window = {
    innerWidth: phone ? 400 : wide ? 1440 : 960,
    innerHeight: 720,
    getSelection: () => ({ toString: () => '' }),
    matchMedia: (query) => ({
      matches:
        (phone && /max-width:\s*640px/.test(query)) ||
        (!phone && wide && /min-width:\s*1200px/.test(query)),
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  setTelemetry(null);
  setLocale('en-US');
  setUi({ activeView: view, monitorVisible: true, stepsSubTab: 'steps', selectedAgentScope: 'all' });

  let component;
  testContext.after(() => {
    component?.destroy();
    telemetryStore.setState(previousTelemetry, sync);
    uiStore.setState(previousUi, sync);
    i18nStore.setState(previousI18n, sync);
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  });
  return (instance) => {
    component = instance;
    document.body.appendChild(instance.el);
    return instance;
  };
}

function makeStep(stepIndex, modelLabel = 'Alpha', extra = {}) {
  return { stepIndex, modelLabel, turnIndex: 1, tokPerSec: 50, ...extra };
}

function pushSession(recentSteps, extra = {}) {
  setTelemetry({
    settings: { showStepFilterToolbar: true, stepTableColumns: ['step', 'model', 'tps', 'cost'] },
    activeConversation: { cascadeId: 'v4-session', recentSteps, ...extra },
  });
}

test('V4 states: table model label changes when only its inference source changes', (testContext) => {
  installBrowser(testContext);
  const column = STEP_COLUMN_REGISTRY.model;
  const { refs } = column.createCell();
  const ctx = { displaySettings: {} };
  const step = makeStep(1);
  const inferred = { ...step, modelSource: 'inferred_compaction' };
  const other = { ...step, modelSource: 'legacy_unverified' };
  const label = refs.nameEl.nextSibling;
  assert.equal(label.className, 'step-model-inferred');
  assert.equal(label.parentNode, refs.wrapEl);
  assert.equal(hidden(label), true);
  assert.notEqual(column.sigPart(step, ctx), column.sigPart(inferred, ctx));
  assert.equal(column.sigPart(step, ctx), column.sigPart(other, ctx));
  assert.equal(column.sortValue(step, ctx), column.sortValue(inferred, ctx));

  column.updateCell(refs, inferred, ctx);
  assert.equal(hidden(label), false);
  assert.equal(label.textContent, t('steps.modelInferred'));
  assert.equal(label.getAttribute('title'), t('steps.modelInferredTip'));
  column.updateCell(refs, other, ctx);
  assert.equal(hidden(label), true);
});

test('V4 states: model column sizing measures a step that carries the inferred label', () => {
  const plain = { stepNumber: 1, modelShort: 'neon-4-xhigh', modelLabel: 'neon-4-xhigh', modelSource: 'generator' };
  const inferred = { ...plain, stepNumber: 2, modelSource: 'inferred_compaction' };
  const sizer = (steps) => buildColumnSizerSpec(steps, ['model'], new Set(['model']), { displaySettings: {} });
  const spec = sizer([plain, inferred]);
  assert.equal(spec.colSteps.model.modelSource, 'inferred_compaction');
  const plainOnly = sizer([plain]);
  assert.equal(plainOnly.colSteps.model, plain);
  assert.notEqual(plainOnly.sig, spec.sig);

  // When an inferred step has a shorter model name than a plain step, synthesize worst-case
  const longPlain = { stepNumber: 3, modelShort: 'Model-Aiiiiiiiiiii', modelLabel: 'Model-Aiiiiiiiiiii', modelSource: 'generator' };
  const shortInferred = { stepNumber: 4, modelShort: 'Model-A', modelLabel: 'Model-A', modelSource: 'inferred_compaction' };
  const worst = sizer([longPlain, shortInferred]).colSteps.model;
  assert.equal(worst.modelShort, longPlain.modelShort);
  assert.equal(worst.modelSource, 'inferred_compaction');
  assert.equal(longPlain.modelSource, 'generator');
  assert.notEqual(sizer([longPlain, shortInferred]).sig, sizer([longPlain, { ...shortInferred, modelSource: 'generator' }]).sig);
});

test('V4 states: phone card reuses and updates the inferred model label', (testContext) => {
  installBrowser(testContext);
  const list = createStepCardList();
  testContext.after(() => list.destroy());
  const ctx = { locale: 'en-US', cascadeId: 'v4-session' };
  const step = makeStep(1, 'Alpha', { isCompactionStep: true });

  list.render([step], ctx);
  const label = list.el.querySelector('.step-card-model').nextSibling;
  assert.equal(label.className, 'step-model-inferred');
  assert.equal(hidden(label), true);
  list.render([{ ...step, modelSource: 'inferred_compaction' }], ctx);
  assert.equal(list.el.querySelector('.step-model-inferred'), label);
  assert.equal(hidden(label), false);
  assert.equal(label.textContent, t('steps.modelInferred'));
  assert.equal(label.getAttribute('title'), t('steps.modelInferredTip'));
  list.render([{ ...step, modelSource: 'legacy_unverified' }], ctx);
  assert.equal(hidden(label), true);
});

test('V4 states: context segments fill to the limit line and revert without overflow', (testContext) => {
  const mount = installBrowser(testContext);
  const context = { limitTokens: 1000, assistantTokens: 900, toolResultsTokens: 300, usedPct: 100 };
  const onSegmentEnter = testContext.mock.fn();
  const meter = mount(ContextSegmentMeter({ context, onSegmentEnter }));
  const { el: track, refs: { segments } } = meter;
  const width = (el) => el.style.getPropertyValue('--seg-w');
  const limitPosition = () => track.style.getPropertyValue('--ctx-limit-pos');
  const decorations = track.children.slice(10);
  assert.deepEqual(track.children.slice(0, 10), segments);
  assert.deepEqual(decorations.map((el) => el.className), ['ctx-meter-over', 'ctx-meter-limit']);
  assert.deepEqual(segments.slice(0, 2).map(width), ['90.00%', '30.00%']);
  assert.equal(track.classList.contains('is-over'), false);
  assert.equal(limitPosition(), '');
  assert.ok(decorations.every((el) => hidden(el) && el.getAttribute('aria-hidden') === 'true'));

  meter.setProps({ context: { ...context, totalTokens: 1048 } });
  const exactLimit = (1000 / 1048) * 100;
  const totalWidth = segments.reduce((sum, el) => sum + Number.parseFloat(width(el)), 0);
  assert.ok(Math.abs(totalWidth - 100) < 0.011);
  assert.equal(width(segments[0]), '75.00%');
  assert.equal(track.classList.contains('is-over'), true);
  assert.equal(limitPosition(), `${exactLimit.toFixed(2)}%`);
  assert.ok(decorations.every((el) => !hidden(el)));
  assert.equal(track.getAttribute('aria-valuenow'), '100');
  assert.equal(track.getAttribute('aria-valuetext'), t('ctx.overAria', { pct: '104.8%', over: '4.8%' }));
  for (const el of decorations) el.dispatchEvent({ type: 'mouseenter' });
  assert.equal(onSegmentEnter.mock.callCount(), 0);
  segments[0].dispatchEvent({ type: 'mouseenter' });
  assert.equal(onSegmentEnter.mock.calls[0].arguments[0].pct, 90);

  meter.setProps({ context: { ...context, totalTokens: 800, assistantTokens: 500, usedPct: 80 } });
  assert.equal(track.classList.contains('is-over'), false);
  assert.equal(limitPosition(), '');
  assert.ok(decorations.every(hidden));
  assert.deepEqual(segments.slice(0, 2).map(width), ['50.00%', '30.00%']);
  assert.equal(track.getAttribute('aria-valuenow'), '80');
  assert.equal(track.hasAttribute('aria-valuetext'), false);
});

test('V4 states: context summary displays the unclamped percentage only while over the limit', (testContext) => {
  const mount = installBrowser(testContext);
  const widget = mount(ContextWindowWidget({ mode: 'overview' }));
  const updateUsage = (totalTokens) => widget.refs.update({
    data: { activeConversation: { context: { limitTokens: 1000, totalTokens } } },
  });
  const pct = widget.el.querySelector('.ctx-header-pct');
  updateUsage(1048);
  assert.equal(pct.textContent, '(104.8%)');
  assert.equal(pct.parentNode.classList.contains('is-over'), true);
  assert.equal(widget.el.querySelector('.ctx-segment-meter').getAttribute('aria-valuenow'), '100');
  updateUsage(940);
  assert.equal(pct.textContent, '(94%)');
  assert.equal(pct.parentNode.classList.contains('is-over'), false);
});

test('V4 states: overview skeleton shares the scroll area and reappears after telemetry clears', (testContext) => {
  const mount = installBrowser(testContext);
  const view = mount(LiveOverviewView());
  const { contentEl } = view.refs.viewScrollbar.refs;
  const [skeleton, modules] = contentEl.children;
  assert.equal(skeleton.className, 'overview-skeleton');
  assert.equal(modules.className, 'overview-modules-host');
  assert.equal(skeleton.getAttribute('role'), 'status');
  assert.equal(skeleton.getAttribute('aria-busy'), 'true');
  assert.equal(skeleton.getAttribute('aria-label'), t('overview.loadingAria'));
  assert.ok(skeleton.children.every((el) => el.getAttribute('aria-hidden') === 'true'));
  assert.equal(skeleton.querySelectorAll('.overview-skeleton-metrics .overview-skeleton-card').length, 4);
  assert.equal(skeleton.querySelectorAll('.overview-skeleton-legend .skel-line').length, 6);
  assert.equal(skeleton.querySelectorAll('.overview-skeleton-row').length, 4);
  assert.equal(hidden(skeleton), false);
  assert.equal(hidden(modules), true);

  setTelemetry({ settings: { overviewModules: ['context', 'metrics'] } });
  assert.equal(hidden(skeleton), true);
  assert.equal(hidden(modules), false);
  assert.deepEqual(view.refs.widgetHost.getActiveKeys(), ['context', 'metrics']);
  assert.deepEqual(modules.children, ['context', 'metrics'].map((key) => view.refs.widgetHost.getInstance(key).el));
  setTelemetry(null);
  assert.equal(hidden(skeleton), false);
  assert.equal(hidden(modules), true);
  setLocale('zh-CN');
  assert.equal(skeleton.getAttribute('aria-label'), t('overview.loadingAria'));
  const lastLabel = skeleton.getAttribute('aria-label');
  view.destroy();
  setLocale('en-US');
  assert.notEqual(lastLabel, t('overview.loadingAria'));
  assert.equal(skeleton.getAttribute('aria-label'), lastLabel);
});

test('V4 states: steps distinguish missing sessions and agent steps in phone card mode', async (testContext) => {
  const mount = installBrowser(testContext, { view: 'steps', phone: true });
  const view = mount(StepsDetailView());
  const empty = view.el.querySelector('.steps-empty');
  const panel = empty.parentNode;
  const title = empty.querySelector('.steps-empty-title');
  const icon = empty.querySelector('.steps-empty-icon');
  const showAll = empty.querySelector('.steps-empty-action');
  assert.equal(view.refs.anomalyFilterBarEl.nextSibling, empty);
  assert.equal(empty.nextSibling, view.refs.stepsScroll.el);
  assert.equal(hidden(empty), true);
  assert.equal(panel.classList.contains('is-steps-empty'), false);

  setTelemetry({ activeConversation: null });
  assert.equal(hidden(empty), false);
  assert.equal(panel.classList.contains('is-steps-empty'), true);
  assert.equal(view.el.classList.contains('is-phone-cards'), true);
  assert.equal(hidden(view.refs.cardsScroll.el), false);
  assert.equal(title.textContent, t('steps.emptyNoConversation'));
  assert.equal(icon.firstChild.dataset.iconName, 'inbox');
  assert.equal(hidden(empty.querySelector('.steps-empty-clear')), true);
  assert.equal(hidden(showAll), true);
  const inbox = icon.firstChild;

  const main = { agentId: 'main', isMain: true, recentSteps: [] };
  const subagent = { agentId: 'sub-1', recentSteps: [] };
  pushSession([], { hasSubagents: true, agents: [main, subagent] });
  assert.equal(title.textContent, t('steps.emptyNoSteps'));
  assert.equal(hidden(showAll), true);
  setUi({ selectedAgentScope: 'sub-1' });
  assert.equal(title.textContent, t('steps.emptyNoAgentSteps'));
  assert.equal(hidden(showAll), false);
  assert.equal(showAll.textContent, t('steps.showAllAgents'));
  setLocale('zh-CN');
  assert.equal(title.textContent, t('steps.emptyNoAgentSteps'));
  assert.equal(showAll.textContent, t('steps.showAllAgents'));
  assert.equal(icon.firstChild, inbox);

  // Clicking showAllAgents restores 'all' scope
  click(showAll);
  await Promise.resolve();
  assert.equal(uiStore.getState().selectedAgentScope, 'all');
  assert.equal(title.textContent, t('steps.emptyNoSteps'));

  setUi({ stepsSubTab: 'models' });
  assert.equal(hidden(empty), true);
  assert.equal(panel.classList.contains('is-steps-empty'), false);
  setUi({ stepsSubTab: 'steps' });
  assert.equal(hidden(empty), false);

  // Collapsed-capsule telemetry omits steps: do not flash "no steps" before full data arrives
  setUi({ selectedAgentScope: 'all' });
  setTelemetry({ stepsOmitted: true, activeConversation: { cascadeId: 'v4-session', stepCount: 18 } });
  assert.equal(hidden(empty), true);
  assert.equal(panel.classList.contains('is-steps-empty'), false);
  setTelemetry({ stepsOmitted: true, activeConversation: null });
  assert.equal(hidden(empty), false);
  assert.equal(title.textContent, t('steps.emptyNoConversation'));
  setTelemetry(null);
  assert.equal(hidden(empty), true);
  assert.equal(panel.classList.contains('is-steps-empty'), false);
});

test('V4 states: clearing a filtered table restores search, chip and model defaults but keeps scope and sort', (testContext) => {
  const mount = installBrowser(testContext, { view: 'steps' });
  const mainSteps = [makeStep(2, 'Beta'), makeStep(1, 'Alpha', { isCompactionStep: true })];
  pushSession(mainSteps, {
    hasSubagents: true,
    agents: [
      { agentId: 'main', isMain: true, recentSteps: mainSteps },
      { agentId: 'sub-1', recentSteps: [makeStep(3, 'Gamma', { agentId: 'sub-1' })] },
    ],
  });
  setUi({ selectedAgentScope: 'main' });
  const view = mount(StepsDetailView());
  const { stepSearchInput, stepsModelSelect, inlineScopeSelect, stepQuickChipsEl } = view.refs;
  const modelHeader = view.el.querySelector('th[data-col-key="model"]');
  modelHeader.onclick();
  assert.equal(modelHeader.getAttribute('aria-sort'), 'ascending');
  click(stepQuickChipsEl.querySelector('[data-seg-value="compaction"]'));
  click(stepsModelSelect.refs.triggerBtn);
  click(stepsModelSelect.el.querySelector('[data-value="Beta"]'));
  assert.equal(stepsModelSelect.refs.triggerLabel.textContent, 'Beta');
  stepSearchInput.value = 'no-match';
  stepSearchInput.dispatchEvent({ type: 'input', target: stepSearchInput });
  const searchClear = view.el.querySelector('.steps-search-clear');
  assert.equal(hidden(searchClear), false);

  const empty = view.el.querySelector('.steps-empty');
  const clear = empty.querySelector('.steps-empty-clear');
  assert.equal(hidden(empty), false);
  assert.equal(empty.parentNode.classList.contains('is-steps-empty'), true);
  assert.equal(empty.querySelector('svg').dataset.iconName, 'search-x');
  assert.equal(empty.querySelector('b').textContent, t('steps.emptyFiltered'));
  assert.equal(hidden(clear), false);
  assert.equal(clear.textContent, t('steps.clearFilters'));
  const focus = testContext.mock.fn();
  stepSearchInput.focus = focus;

  click(clear);
  assert.equal(hidden(empty), true);
  assert.equal(empty.parentNode.classList.contains('is-steps-empty'), false);
  assert.equal(stepSearchInput.value, '');
  assert.equal(hidden(searchClear), true);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(stepQuickChipsEl.querySelector('[data-seg-value=""]').classList.contains('is-active'), true);
  assert.equal(stepsModelSelect.refs.triggerLabel.textContent, t('steps.allModels'));
  assert.equal(inlineScopeSelect.refs.triggerLabel.textContent, t('fmt.mainAgent'));
  assert.equal(uiStore.getState().selectedAgentScope, 'main');
  assert.equal(modelHeader.getAttribute('aria-sort'), 'ascending');
  assert.deepEqual(view.el.querySelectorAll('tbody .step-model-name').map((el) => el.textContent), ['Alpha', 'Beta']);
});

test('V4 states: clearing a filtered table removes a specific anomaly filter triggered from wide summary aside', async (testContext) => {
  const mount = installBrowser(testContext, { view: 'steps', wide: true });
  pushSession([
    makeStep(2, 'Beta'),
    makeStep(1, 'Alpha', { anomaly: { count: 1, kinds: { timeout: 1 } } }),
  ], {
    modelBreakdown: [
      { label: 'Alpha', calls: 1, anomalySteps: 1, anomalyCount: 1, anomalyByKind: { timeout: 1 } },
      { label: 'Beta', calls: 1 },
    ],
  });
  const view = mount(StepsDetailView());
  setUi({ stepsSubTab: 'models' });
  assert.equal(view.el.querySelector('.steps-anomaly-strip'), null);
  assert.equal(view.el.querySelector('.smodel-anomaly-tag'), null);
  const anomRow = view.refs.sessionAnomalyCard.refs.listEl.querySelector('.sstep-anom-row');
  assert.ok(anomRow, 'wide summary aside renders anomaly row');
  click(anomRow);
  await Promise.resolve();
  const { anomalyFilterBarEl, stepSearchInput } = view.refs;
  assert.equal(hidden(anomalyFilterBarEl), false);
  assert.match(anomalyFilterBarEl.querySelector('.steps-anomaly-filter-label').textContent, / · /);
  stepSearchInput.value = 'no-match';
  stepSearchInput.dispatchEvent({ type: 'input', target: stepSearchInput });
  const clear = view.el.querySelector('.steps-empty-clear');
  assert.equal(hidden(clear), false);
  click(clear);
  assert.equal(hidden(anomalyFilterBarEl), true);
  assert.equal(view.el.querySelectorAll('tbody .step-model-name').length, 2);
});
