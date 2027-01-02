/**
 * @fileoverview 步骤检查器 (StepInspector)：独立窗口宽屏（≥1200px）右侧常驻单步详情面板，
 * 以及手机独立窗口（≤640px）点击卡片后进入的整页单步详情视图。
 * 特性：
 * - O(1) WeakMap 轮次索引缓存，严格隔离回退分支及多代理自有轮号；
 * - 完整签名记忆化 (`renderSig`)，2 秒轮询无变更直接短路零 DOM 抖动；
 * - 覆盖 v1.6.8 全量诊断：推断模型徽标、2 行截断提问块、流式速度、请求体积/上传速率、
 *   双货币费用、10 类标准异常、Prompt Cache 未命中归因及安全审查（轻/重档位）。
 */

import { applyStageColorVars, h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { computeStepTimingWaterfall } from '../../core/stepInspector.js';
import {
  formatSecondaryCostApprox,
  formatSpeedMetric,
  formatTokensPrecise,
  formatUsd,
  getEffectiveTokenUnitSig,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import {
  formatAgentBadgeText,
  formatLiveUploadSpeed,
  formatStepUploadCellText,
  getAgentBadgeClass,
} from '../../domain/agentPresentation.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import {
  buildStepCacheDiagnostic,
  buildStepSafetyReviewDiagnostic,
  formatAnomalyKindLabel,
  formatAnomalyTagText,
  formatCacheDiagnosisReasonDetail,
  formatCacheMissKindLabel,
  formatTimingDetailSec,
  hasStepCacheDiagnosis,
  hasStepSafetyReview,
} from '../../domain/stepDiagnostics.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { CustomScrollbar } from '../../components/ui/CustomScrollbar.js';
import { isInferredModelStep, resolveStepTokenParts } from '../../registries/stepColumnRegistry.js';
import { buildModelDisplaySettingsSig } from '../../../shared/settings-normalization.mjs';

function setChildren(el, nodes) {
  while (el.firstChild) el.removeChild(el.firstChild);
  for (const node of nodes) el.appendChild(node);
}

function finiteNum(v) {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) ? n : null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatClock(ms) {
  if (!(Number(ms) > 0)) return '';
  const d = new Date(Number(ms));
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatPromptBlockText(st, useRootTurn) {
  const hasMedia = Boolean(
    useRootTurn ? (st?.rootTurnHasMedia ?? st?.turnHasMedia) : st?.turnHasMedia
  );
  const mediaOnly = Boolean(
    useRootTurn ? (st?.rootTurnMediaOnly ?? st?.turnMediaOnly) : st?.turnMediaOnly
  );
  const raw = String(
    (useRootTurn
      ? (st?.rootTurnPromptClean ?? st?.rootTurnPrompt ?? st?.turnPromptClean ?? st?.turnPrompt)
      : (st?.turnPromptClean ?? st?.turnPrompt ?? st?.rootTurnPromptClean ?? st?.rootTurnPrompt)) ||
      ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (mediaOnly || (!raw && hasMedia)) return t('steps.turnMediaOnly');
  if (!raw) return '';
  if (!hasMedia) return raw;
  const suffix = t('steps.turnMediaSuffix');
  return raw.endsWith(suffix) ? raw : `${raw} ${suffix}`;
}

/** 与表格行内徽标同一套文字和配色 */
export function resolveStepAgentBadge(st) {
  const isMain = !st?.isSubagent;
  return {
    text: formatAgentBadgeText({
      agentKind:
        st?.agentKind || (isMain ? 'main' : st?.isSideQuestion ? 'side_question' : 'subagent'),
      agentOrdinal:
        st?.agentOrdinal || (st?.isSideQuestion ? st?.sideIndex || 0 : st?.agentIndex || 0),
      isMain,
      isSideQuestion: Boolean(st?.isSideQuestion),
      sideIndex: st?.sideIndex || 0,
      index: st?.agentIndex || 0,
      badgeText: st?.agentBadge,
    }),
    className: `agent-badge ${getAgentBadgeClass(st?.agentIndex || 0, isMain)}`,
  };
}

/** 单步状态短标签：全部 10 类异常、退避、缓存未命中、压缩、失败、回退、安全审查（轻/重档位） */
export function buildStepInspectorTags(st, { showSafetyReview = false } = {}) {
  const tags = [];
  if (!st) return tags;
  const anomaly = st.anomaly;
  if (anomaly && Number(anomaly.count) > 0) {
    const kinds = Object.entries(anomaly.kinds || {}).filter(([, n]) => Number(n) > 0);
    const list = kinds.length > 0 ? kinds : [[anomaly.primaryKind || 'error', anomaly.count]];
    const events = Array.isArray(anomaly.events) ? anomaly.events : [];
    for (const [kind, n] of list) {
      const hasTerminalForKind = events.some((ev) => ev?.kind === kind && ev?.terminal);
      const isDanger =
        kind === 'rate_limit' ||
        kind === 'auth_or_model' ||
        (anomaly.severity === 'danger' && (list.length === 1 || hasTerminalForKind));
      tags.push({
        text: formatAnomalyTagText(kind, n),
        tone: isDanger ? 'danger' : 'warn',
        title: formatAnomalyKindLabel(kind),
      });
    }
    const delaySec = Number(anomaly.totalDelaySec || 0);
    if (delaySec > 0) {
      tags.push({ text: t('steps.anomalyDelayPart', { sec: delaySec }), tone: '' });
    }
  }
  if (hasStepCacheDiagnosis(st)) {
    tags.push({
      text: formatCacheMissKindLabel(st.cacheDiagnosis.kind),
      tone: 'warn',
      title: formatCacheDiagnosisReasonDetail(st.cacheDiagnosis),
    });
  }
  if (st.isCompactionStep) tags.push({ text: t('steps.inspTagCompaction'), tone: 'accent' });
  if (st.isFailedAttemptStep) tags.push({ text: t('steps.inspTagFailed'), tone: 'danger' });
  if (st.isReverted) {
    tags.push({ text: t('steps.inspTagReverted'), tone: '', title: t('steps.revertedDetailHint') });
  }
  if (hasStepSafetyReview(st, showSafetyReview)) {
    const isHeavy = st.safetyReview?.tier === 'heavy' || Number(st.safetyReview?.heavyCalls) > 0;
    tags.push({
      text: t('steps.inspTagSafety'),
      tone: isHeavy ? 'danger' : 'warn',
      title: t('steps.safetyInlineLabel'),
    });
  }
  return tags;
}

const turnSummaryIndexCache = new WeakMap();

function detectAutoUseRootTurn(allSteps) {
  let hasRootTurnInfo = false;
  let firstAgent = '';
  let hasMultipleAgents = false;
  for (let i = 0; i < allSteps.length; i += 1) {
    const s = allSteps[i];
    if (!s) continue;
    if (s.rootTurnIndex != null) hasRootTurnInfo = true;
    const aid = String(s.agentId || 'main');
    if (!firstAgent) firstAgent = aid;
    else if (aid !== firstAgent) hasMultipleAgents = true;
    if (hasRootTurnInfo && hasMultipleAgents) return true;
  }
  return false;
}

function resolveTurnLookupKey(st, useRootTurn) {
  if (!st || typeof st !== 'object') return null;
  const revPrefix = st.isReverted ? 'rev:' : '';
  if (useRootTurn) {
    if (st.isSubagent && st.rootTurnIndex == null) {
      const ownTurn = finiteNum(st.turnIndex);
      if (ownTurn === null) return null;
      return { key: `${revPrefix}${st.agentId || 'subagent'}:${ownTurn}`, turn: ownTurn };
    }
    const rootTurn = finiteNum(st.rootTurnIndex ?? st.turnIndex);
    if (rootTurn === null) return null;
    return { key: `${revPrefix}root:${rootTurn}`, turn: rootTurn };
  }
  const ownTurn = finiteNum(st.turnIndex);
  if (ownTurn === null) return null;
  return { key: `${revPrefix}${st.agentId || 'main'}:${ownTurn}`, turn: ownTurn };
}

function getTurnSummaryIndex(allSteps, useRootTurn) {
  let entry = turnSummaryIndexCache.get(allSteps);
  if (!entry || entry.len !== allSteps.length) {
    entry = {
      len: allSteps.length,
      autoUseRoot: null,
      byMode: { true: null, false: null },
    };
    turnSummaryIndexCache.set(allSteps, entry);
  }
  const effectiveUseRoot =
    typeof useRootTurn === 'boolean'
      ? useRootTurn
      : (entry.autoUseRoot ??= detectAutoUseRootTurn(allSteps));
  const modeKey = effectiveUseRoot ? 'true' : 'false';
  let map = entry.byMode[modeKey];
  if (!map) {
    map = new Map();
    for (let i = 0; i < allSteps.length; i += 1) {
      const s = allSteps[i];
      const resolved = resolveTurnLookupKey(s, effectiveUseRoot);
      if (!resolved) continue;
      let agg = map.get(resolved.key);
      if (!agg) {
        agg = { turn: resolved.turn, steps: 0, costUsd: 0, agentMap: new Map(), agents: null };
        map.set(resolved.key, agg);
      }
      agg.steps += 1;
      agg.costUsd += Math.max(0, Number(s.costUsd || 0));
      const aid = s.agentId || 'main';
      const prevAgent = agg.agentMap.get(aid);
      if (prevAgent) prevAgent.count += 1;
      else agg.agentMap.set(aid, { step: s, count: 1 });
    }
    for (const agg of map.values()) {
      agg.agents = [...agg.agentMap.values()];
      agg.agentMap = null;
    }
    entry.byMode[modeKey] = map;
  }
  return { map, effectiveUseRoot };
}

/**
 * O(1) WeakMap 查询同一轮（同一条用户提问）里的步数、费用和各代理步数。
 * 严格遵循 `${isReverted ? 'rev:' : ''}${useRootTurn ? 'root' : (agentId || 'main')}:${turn}`，
 * 防止子代理独立轮 #1 被误并入主会话轮 #1。
 */
export function summarizeStepTurn(allSteps, st, { useRootTurn = undefined } = {}) {
  if (!Array.isArray(allSteps) || allSteps.length === 0 || !st) return null;
  const { map, effectiveUseRoot } = getTurnSummaryIndex(allSteps, useRootTurn);
  const resolved = resolveTurnLookupKey(st, effectiveUseRoot);
  if (!resolved) return null;
  return map.get(resolved.key) || null;
}

function createSegSection(titleText) {
  const titleEl = h('span', { text: titleText });
  const sumEl = h('span', { className: 'step-insp-sum text-mono' });
  const barEl = h('div', { className: 'step-insp-bar', role: 'img' });
  const legendEl = h('div', { className: 'step-insp-legend' });
  const el = h('section', { className: 'step-insp-sec' }, [
    h('div', { className: 'step-insp-sh' }, [titleEl, sumEl]),
    barEl,
    legendEl,
  ]);
  return { el, titleEl, sumEl, barEl, legendEl };
}

/** items: [{ label, value, colorClass, text }] */
function patchSegSection(sec, items, sumText, ariaLabel) {
  patchText(sec.sumEl, sumText);
  const hasItems = items.length > 0;
  const total = items.reduce((acc, it) => acc + Math.max(0, Number(it.value) || 0), 0);
  const showBar = hasItems && total > 0;
  patchAttr(sec.barEl, 'hidden', !showBar);
  patchAttr(sec.legendEl, 'hidden', !hasItems);
  if (showBar) {
    setChildren(
      sec.barEl,
      items
        .filter((it) => Number(it.value) > 0)
        .map((it) => {
          const seg = h('i', { className: `step-insp-seg ${it.colorClass || ''}`.trim() });
          patchStyleVar(seg, '--seg-w', `${((Number(it.value) / total) * 100).toFixed(2)}%`);
          return seg;
        })
    );
    patchAttr(sec.barEl, 'aria-label', ariaLabel || null);
  } else {
    setChildren(sec.barEl, []);
    patchAttr(sec.barEl, 'aria-label', null);
  }
  if (hasItems) {
    setChildren(
      sec.legendEl,
      items.map((it) =>
        h('div', { className: 'step-insp-leg' }, [
          h('span', { className: `step-insp-dot ${it.colorClass || ''}`.trim() }),
          h('span', { className: 'step-insp-leg-label', text: it.label }),
          h('strong', { className: 'step-insp-leg-val text-mono', text: it.text }),
        ])
      )
    );
  } else {
    setChildren(sec.legendEl, []);
  }
}

function renderDiagnosticRows(containerEl, rows) {
  setChildren(
    containerEl,
    (Array.isArray(rows) ? rows : []).map((row) =>
      h('div', { className: 'step-insp-diag-item' }, [
        h('div', { className: `step-insp-diag-row${row.danger ? ' is-danger' : ''}` }, [
          h('span', { className: 'step-insp-diag-k', text: row.text || '' }),
          ...(row.value != null && row.value !== ''
            ? [h('strong', { className: 'step-insp-diag-v text-mono', text: String(row.value) })]
            : []),
        ]),
        ...(row.detail
          ? [
              h('div', {
                className: `step-insp-diag-detail${row.mono ? ' text-mono' : ''}`,
                text: row.detail,
              }),
            ]
          : []),
      ])
    )
  );
}

function buildRenderSignature(st, ctx, turn, locale) {
  if (!st) return `empty:${locale}`;
  const a = st.anomaly;
  const cd = st.cacheDiagnosis;
  const sr = st.safetyReview;
  const currencyOpts = ctx.currencyOpts || null;
  const currencySig = currencyOpts
    ? `${currencyOpts.displayCurrency || ''}|${currencyOpts.fxStatus?.source || ''}|${currencyOpts.fxStatus?.date || ''}|${Number(currencyOpts.fxStatus?.fetchedAtMs || 0)}`
    : '';
  return [
    locale,
    getEffectiveTokenUnitSig(locale),
    currencySig,
    buildModelDisplaySettingsSig(ctx.displaySettings),
    ctx.displaySettings?.metricStageRules ? JSON.stringify(ctx.displaySettings.metricStageRules) : '',
    ctx.showAgentBadge ? 1 : 0,
    ctx.showSafetyReview ? 1 : 0,
    ctx.isRunning ? 1 : 0,
    ctx.useRootTurn === undefined ? 'a' : ctx.useRootTurn ? '1' : '0',
    ctx.prevStep?.stepIndex ?? '',
    ctx.prevStep?.agentId ?? '',
    ctx.nextStep?.stepIndex ?? '',
    ctx.nextStep?.agentId ?? '',
    turn ? `${turn.turn}:${turn.steps}:${turn.costUsd.toFixed(6)}:${turn.agents.length}` : '',
    st.stepIndex ?? '',
    st.createdAtMs ?? '',
    st.agentId ?? '',
    st.agentBadge ?? '',
    st.agentKind ?? '',
    st.agentOrdinal ?? '',
    st.modelKey ?? '',
    st.modelShort ?? '',
    st.modelLabel ?? '',
    st.modelUpstream ?? '',
    st.upstreamModel ?? '',
    st.responseModel ?? '',
    st.modelSource ?? '',
    st.tokPerSec ?? '',
    st.streamTokPerSec ?? '',
    st.ttftSec ?? '',
    st.nativeTtftSec ?? '',
    st.totalDurationSec ?? '',
    st.streamDurationSec ?? '',
    st.nativeStreamSec ?? '',
    st.thinkingDurationSec ?? '',
    st.uploadBytes ?? '',
    st.uploadSpeedBps ?? '',
    st.inputTokens ?? '',
    st.cacheReadTokens ?? '',
    st.outputTokens ?? '',
    st.thinkingTokens ?? '',
    st.responseTokens ?? '',
    st.contextTokens ?? '',
    st.cacheHitPct ?? '',
    st.costUsd ?? '',
    st.inCostUsd ?? '',
    st.cacheCostUsd ?? '',
    st.outCostUsd ?? '',
    st.isCompactionStep ? 1 : 0,
    st.isFailedAttemptStep ? 1 : 0,
    st.isReverted ? 1 : 0,
    st.turnIndex ?? '',
    st.rootTurnIndex ?? '',
    st.isLatestTurn ? 1 : 0,
    st.isRootLatestTurn ? 1 : 0,
    st.turnPromptClean ?? st.turnPrompt ?? '',
    st.rootTurnPromptClean ?? st.rootTurnPrompt ?? '',
    st.turnHasMedia ? 1 : 0,
    st.rootTurnHasMedia ? 1 : 0,
    st.anomalySig || (a ? `${a.count}:${a.severity}:${a.totalDelaySec || 0}:${Object.entries(a.kinds || {}).join(';')}:${a.events?.length || 0}` : ''),
    st.cacheDiagnosisSig || (cd ? `${cd.kind}:${cd.missedTokens || 0}:${cd.penaltyUsd ?? ''}` : ''),
    ctx.showSafetyReview
      ? st.safetyReviewSig || (sr ? `${sr.tier || ''}:${sr.heavyCalls || 0}:${sr.lightCalls || 0}:${sr.blockedMs || 0}:${sr.reasons?.length || 0}` : '')
      : '',
  ].join('|');
}

export function createStepInspector({ onNavigate } = {}) {
  let hasPrev = false;
  let hasNext = false;
  let lastRenderSig = '';

  const noEl = h('strong', { className: 'step-insp-no text-mono' });
  const badgeEl = h('span', { className: 'agent-badge', hidden: true });
  const prevBtn = h(
    'button',
    {
      type: 'button',
      className: 'icon-btn step-insp-nav-btn',
      onClick: () => {
        if (!hasPrev || prevBtn.hasAttribute('disabled')) return;
        onNavigate?.(-1);
      },
    },
    [createSvgIcon('chevron-left', { size: 15 })]
  );
  const nextBtn = h(
    'button',
    {
      type: 'button',
      className: 'icon-btn step-insp-nav-btn',
      onClick: () => {
        if (!hasNext || nextBtn.hasAttribute('disabled')) return;
        onNavigate?.(1);
      },
    },
    [createSvgIcon('chevron-right', { size: 15 })]
  );
  const headEl = h('div', { className: 'step-insp-head' }, [
    noEl,
    badgeEl,
    h('span', { className: 'step-insp-nav' }, [prevBtn, nextBtn]),
  ]);

  const subTextEl = h('span', { className: 'step-insp-sub-text' });
  const inferredBadgeEl = h('span', { className: 'step-model-inferred', hidden: true });
  const subEl = h('div', { className: 'step-insp-sub' }, [subTextEl, inferredBadgeEl]);
  const promptEl = h('p', { className: 'step-insp-prompt', hidden: true });
  const tagsEl = h('div', { className: 'step-insp-tags', hidden: true });

  const timingSec = createSegSection(t('steps.inspTiming'));
  const kpiTtftVal = h('strong', { className: 'text-mono' });
  const kpiThinkVal = h('strong', { className: 'text-mono' });
  const kpiSpeedVal = h('strong', { className: 'text-mono' });
  const kpiTtftLabel = h('span', { text: t('steps.metricTtft') });
  const kpiThinkLabel = h('span', { text: t('steps.inspThinkTime') });
  const kpiSpeedLabel = h('span', { text: t('stepCol.tps.th') });

  const kpiStreamLabel = h('span', { text: t('stepCol.stream_tps.th') });
  const kpiStreamVal = h('strong', { className: 'text-mono' });
  const kpiStreamCell = h('div', { hidden: true }, [kpiStreamLabel, kpiStreamVal]);

  const kpiUploadLabel = h('span', { text: t('stepCol.upload_bytes.th') });
  const kpiUploadVal = h('strong', { className: 'text-mono' });
  const kpiUploadCell = h('div', { hidden: true }, [kpiUploadLabel, kpiUploadVal]);

  const kpisEl = h('div', { className: 'step-insp-kpis' }, [
    h('div', {}, [kpiTtftLabel, kpiTtftVal]),
    h('div', {}, [kpiThinkLabel, kpiThinkVal]),
    h('div', {}, [kpiSpeedLabel, kpiSpeedVal]),
    kpiStreamCell,
    kpiUploadCell,
  ]);
  timingSec.el.appendChild(kpisEl);

  const tokenSec = createSegSection(t('steps.inspTokens'));
  const costSec = createSegSection(t('steps.metricCost'));

  const eventsTitleEl = h('span', { text: t('steps.inspEvents') });
  const eventsCountEl = h('span', { className: 'step-insp-sum text-mono' });
  const eventsListEl = h('div', { className: 'step-insp-events' });
  const eventsSecEl = h('section', { className: 'step-insp-sec', hidden: true }, [
    h('div', { className: 'step-insp-sh' }, [eventsTitleEl, eventsCountEl]),
    eventsListEl,
  ]);

  const cacheDiagTitleEl = h('span');
  const cacheDiagSubEl = h('span', { className: 'step-insp-sum text-mono' });
  const cacheDiagListEl = h('div', { className: 'step-insp-diag-list' });
  const cacheDiagSecEl = h('section', { className: 'step-insp-sec step-insp-cache-sec', hidden: true }, [
    h('div', { className: 'step-insp-sh' }, [cacheDiagTitleEl, cacheDiagSubEl]),
    cacheDiagListEl,
  ]);

  const safetyTitleEl = h('span');
  const safetySubEl = h('span', { className: 'step-insp-sum text-mono' });
  const safetyListEl = h('div', { className: 'step-insp-diag-list' });
  const safetyHintEl = h('div', { className: 'step-insp-diag-hint', hidden: true });
  const safetySecEl = h('section', { className: 'step-insp-sec step-insp-safety-sec', hidden: true }, [
    h('div', { className: 'step-insp-sh' }, [safetyTitleEl, safetySubEl]),
    safetyListEl,
    safetyHintEl,
  ]);

  const turnTitleEl = h('span');
  const turnSumEl = h('span', { className: 'step-insp-sum text-mono' });
  const turnAgentsEl = h('div', { className: 'step-insp-turn' });
  const turnSecEl = h('section', { className: 'step-insp-sec', hidden: true }, [
    h('div', { className: 'step-insp-sh' }, [turnTitleEl, turnSumEl]),
    turnAgentsEl,
  ]);

  const emptyEl = h('div', { className: 'step-insp-empty', text: t('steps.inspEmpty') });
  const bodyEl = h('div', { className: 'step-insp-body', hidden: true }, [
    headEl,
    subEl,
    promptEl,
    tagsEl,
    timingSec.el,
    tokenSec.el,
    costSec.el,
    eventsSecEl,
    cacheDiagSecEl,
    safetySecEl,
    turnSecEl,
  ]);

  const contentEl = h('div', { className: 'step-insp-content' }, [bodyEl, emptyEl]);
  const scroll = CustomScrollbar({ contentEl, className: 'step-insp-scroll' });
  const el = h('aside', { className: 'panel step-inspector', 'aria-label': t('steps.inspAria') }, [
    scroll.el,
  ]);

  function render(st, ctx = {}) {
    const locale = getEffectiveLocale();
    const turn = st ? summarizeStepTurn(ctx.allSteps || [], st, { useRootTurn: ctx.useRootTurn }) : null;
    const nextSig = buildRenderSignature(st, ctx, turn, locale);
    if (nextSig === lastRenderSig) return;
    lastRenderSig = nextSig;
    renderStep(st, ctx, turn);
    scroll.refresh();
  }

  function renderStep(st, ctx, turn) {
    const has = Boolean(st);
    patchAttr(bodyEl, 'hidden', !has);
    patchAttr(emptyEl, 'hidden', has);
    if (!has) {
      hasPrev = false;
      hasNext = false;
      return;
    }
    const {
      prevStep = null,
      nextStep = null,
      displaySettings = {},
      showAgentBadge = false,
      showSafetyReview = false,
      isRunning = false,
      useRootTurn = undefined,
      currencyOpts = null,
    } = ctx;

    patchText(noEl, `#${st.stepIndex ?? '—'}`);
    patchAttr(badgeEl, 'hidden', !showAgentBadge);
    if (showAgentBadge) {
      const badge = resolveStepAgentBadge(st);
      patchText(badgeEl, badge.text);
      patchAttr(badgeEl, 'class', badge.className);
    }

    hasPrev = Boolean(prevStep);
    hasNext = Boolean(nextStep);
    const navTitle = (key, step) =>
      step ? `${t(key)} #${step.stepIndex ?? '—'}` : t(key);
    patchAttr(prevBtn, 'disabled', !hasPrev);
    patchAttr(nextBtn, 'disabled', !hasNext);
    patchAttr(prevBtn, 'aria-label', navTitle('steps.inspPrev', prevStep));
    patchAttr(prevBtn, 'title', navTitle('steps.inspPrev', prevStep));
    patchAttr(nextBtn, 'aria-label', navTitle('steps.inspNext', nextStep));
    patchAttr(nextBtn, 'title', navTitle('steps.inspNext', nextStep));

    const model = resolveModelDisplayInfo(st, displaySettings, { fallback: '' });
    const turnNo = turn ? turn.turn : finiteNum(useRootTurn ? (st.rootTurnIndex ?? st.turnIndex) : st.turnIndex);
    const subParts = [
      model.baseText || model.text || '',
      formatClock(st.createdAtMs),
      turnNo !== null ? t('steps.inspTurn', { n: turnNo }) : '',
    ].filter(Boolean);
    patchText(subTextEl, subParts.join(' · '));
    patchAttr(subTextEl, 'title', model.title && model.title !== model.text ? model.title : null);
    const inferred = isInferredModelStep(st);
    patchAttr(inferredBadgeEl, 'hidden', !inferred);
    if (inferred) {
      patchText(inferredBadgeEl, t('steps.modelInferred'));
      patchAttr(inferredBadgeEl, 'title', t('steps.modelInferredTip'));
    } else {
      patchAttr(inferredBadgeEl, 'title', null);
    }

    const promptText = formatPromptBlockText(st, useRootTurn !== false);
    patchAttr(promptEl, 'hidden', !promptText);
    if (promptText) patchText(promptEl, promptText);

    const tags = buildStepInspectorTags(st, { showSafetyReview });
    patchAttr(tagsEl, 'hidden', tags.length === 0);
    setChildren(
      tagsEl,
      tags.map((tag) =>
        h('span', {
          className: `step-insp-tag${tag.tone ? ` is-${tag.tone}` : ''}`,
          text: tag.text,
          ...(tag.title ? { title: tag.title } : {}),
        })
      )
    );

    // 耗时拆解：首字等待 / 流式返回 / 其余（工具调用、收尾）
    const wf = computeStepTimingWaterfall(st);
    patchAttr(timingSec.el, 'hidden', !wf);
    if (wf) {
      const items = [
        { label: t('steps.inspTtftWait'), value: wf.ttftSec, colorClass: 'is-ttft', text: formatTimingDetailSec(wf.ttftSec) },
        { label: t('steps.timingStreamLabel'), value: wf.streamSec, colorClass: 'is-stream', text: formatTimingDetailSec(wf.streamSec) },
        { label: t('steps.inspOtherTime'), value: wf.otherSec, colorClass: 'is-other', text: formatTimingDetailSec(wf.otherSec) },
      ];
      patchSegSection(
        timingSec,
        items,
        t('steps.timingTotalSub', { sec: formatTimingDetailSec(wf.totalSec) }),
        t('steps.inspTiming')
      );
    }
    const ttft = finiteNum(st.ttftSec ?? st.nativeTtftSec);
    const think = finiteNum(st.thinkingDurationSec);
    patchText(kpiTtftVal, ttft !== null ? formatTimingDetailSec(ttft) : '—');
    patchText(kpiThinkVal, think !== null ? formatTimingDetailSec(think) : '—');
    patchText(kpiSpeedVal, formatSpeedMetric(st.tokPerSec, ' tok/s'));
    const speedStage = resolveMetricStageStyle('speed', st.tokPerSec, displaySettings);
    patchAttr(kpiSpeedVal, 'class', `text-mono ${speedStage?.toneClass || ''}`.trim());
    applyStageColorVars(kpiSpeedVal, speedStage?.customHex);

    const streamTps = finiteNum(st.streamTokPerSec);
    const hasStreamTps = streamTps !== null && streamTps > 0;
    patchAttr(kpiStreamCell, 'hidden', !hasStreamTps);
    if (hasStreamTps) {
      patchText(kpiStreamVal, formatSpeedMetric(streamTps, ' tok/s'));
      const streamStage = resolveMetricStageStyle('speed', streamTps, displaySettings);
      patchAttr(kpiStreamVal, 'class', `text-mono ${streamStage?.toneClass || ''}`.trim());
      applyStageColorVars(kpiStreamVal, streamStage?.customHex);
    }

    const uploadBytes = Number(st.uploadBytes || 0);
    const uploadSpeed = Number(st.uploadSpeedBps || 0);
    const hasUpload =
      (Number.isFinite(uploadBytes) && uploadBytes > 0) ||
      (Number.isFinite(uploadSpeed) && uploadSpeed > 0);
    patchAttr(kpiUploadCell, 'hidden', !hasUpload);
    if (hasUpload) {
      const upParts = [];
      if (Number.isFinite(uploadBytes) && uploadBytes > 0) {
        upParts.push(formatStepUploadCellText(uploadBytes));
      }
      if (Number.isFinite(uploadSpeed) && uploadSpeed > 0) {
        upParts.push(formatLiveUploadSpeed(uploadSpeed));
      }
      patchText(kpiUploadVal, upParts.join(' · '));
    }

    // Token 构成：复用 resolveStepTokenParts(st) 确保 think + reply 始终对齐
    const tokParts = resolveStepTokenParts(st);
    const hasOutputSplit =
      tokParts.thinkTok > 0 || (st.responseTokens != null && tokParts.respTok > 0);
    const outItems = hasOutputSplit
      ? [
          { label: t('steps.tokSeg.think.th'), value: tokParts.thinkTok, colorClass: 'is-thinking', text: formatTokensPrecise(tokParts.thinkTok) },
          { label: t('steps.tokSeg.reply.th'), value: tokParts.respTok, colorClass: 'is-output', text: formatTokensPrecise(tokParts.respTok) },
        ]
      : [
          { label: t('cons.legOutput'), value: tokParts.outTok, colorClass: 'is-output', text: formatTokensPrecise(tokParts.outTok) },
        ];
    const effectiveOut = hasOutputSplit
      ? Math.max(tokParts.outTok, tokParts.thinkTok + tokParts.respTok)
      : tokParts.outTok;
    const tokTotal = tokParts.inTok + tokParts.cacheTok + effectiveOut;
    patchAttr(tokenSec.el, 'hidden', !(tokTotal > 0));
    if (tokTotal > 0) {
      const cachePct = finiteNum(st.cacheHitPct);
      const tokSum =
        cachePct !== null
          ? `${formatTokensPrecise(tokTotal)} · ${t('steps.metricCache')} ${cachePct}%`
          : formatTokensPrecise(tokTotal);
      patchSegSection(
        tokenSec,
        [
          { label: t('cons.newInput'), value: tokParts.inTok, colorClass: 'is-input', text: formatTokensPrecise(tokParts.inTok) },
          { label: t('cons.legCache'), value: tokParts.cacheTok, colorClass: 'is-cache', text: formatTokensPrecise(tokParts.cacheTok) },
          ...outItems,
        ],
        tokSum,
        t('steps.inspTokens')
      );
    }

    // 费用构成：主 USD + 副货币近似值，无分项时隐藏进度条避免空灰条
    const cost = finiteNum(st.costUsd);
    patchAttr(costSec.el, 'hidden', cost === null);
    if (cost !== null) {
      const parts = [
        { label: t('cons.newInput'), value: st.inCostUsd, colorClass: 'is-input' },
        { label: t('cons.cacheRead'), value: st.cacheCostUsd, colorClass: 'is-cache' },
        { label: t('cons.legOutput'), value: st.outCostUsd, colorClass: 'is-output' },
      ].filter((p) => finiteNum(p.value) !== null);
      const usdText = formatUsd(cost, { precise: true });
      const secondaryCost = currencyOpts ? formatSecondaryCostApprox(cost, currencyOpts) : '';
      const sumText = secondaryCost ? `${usdText} (${secondaryCost})` : usdText;
      patchSegSection(
        costSec,
        parts.map((p) => ({ ...p, text: formatUsd(Number(p.value), { precise: true }) })),
        sumText,
        t('steps.metricCost')
      );
    }

    // 诊断事件：每次重试或报错一行（支持 10 类标准异常）
    const events = Array.isArray(st.anomaly?.events) ? st.anomaly.events : [];
    patchAttr(eventsSecEl, 'hidden', events.length === 0);
    patchText(eventsCountEl, String(events.length));
    setChildren(
      eventsListEl,
      events.map((ev, idx) => {
        const kindText = formatAnomalyTagText(ev.kind, 1);
        const parts = [`#${ev.attempt || idx + 1}`];
        if (Number(ev.delaySec) > 0) parts.push(t('steps.anomalyDelayPart', { sec: ev.delaySec }));
        if (ev.terminal) parts.push(t('steps.anomalyTerminalTag'));
        const msg = String(ev.message || '').trim() || formatAnomalyKindLabel(ev.kind);
        const danger = Boolean(
          ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model'
        );
        return h('div', { className: 'step-insp-event' }, [
          h('span', { className: 'step-insp-event-at text-mono', text: parts.join(' · ') }),
          h('span', { className: `step-insp-tag ${danger ? 'is-danger' : 'is-warn'}`, text: kindText }),
          h('span', { className: 'step-insp-event-msg', text: msg, title: msg }),
        ]);
      })
    );

    // Prompt Cache 未命中归因
    const cacheDiag = hasStepCacheDiagnosis(st) ? buildStepCacheDiagnostic(st, currencyOpts) : null;
    patchAttr(cacheDiagSecEl, 'hidden', !cacheDiag);
    if (cacheDiag) {
      patchText(cacheDiagTitleEl, cacheDiag.title);
      patchText(cacheDiagSubEl, cacheDiag.sub || '');
      renderDiagnosticRows(cacheDiagListEl, cacheDiag.rows);
    }

    // 安全审查（轻 / 重档位）
    const safetyDiag = hasStepSafetyReview(st, showSafetyReview)
      ? buildStepSafetyReviewDiagnostic(st)
      : null;
    patchAttr(safetySecEl, 'hidden', !safetyDiag);
    if (safetyDiag) {
      const isHeavy = safetyDiag.severity === 'danger';
      patchClasses(safetySecEl, { 'is-danger': isHeavy, 'is-warn': !isHeavy });
      patchText(safetyTitleEl, safetyDiag.title);
      patchText(safetySubEl, safetyDiag.sub || '');
      renderDiagnosticRows(safetyListEl, safetyDiag.rows);
      patchAttr(safetyHintEl, 'hidden', !safetyDiag.hint);
      if (safetyDiag.hint) patchText(safetyHintEl, safetyDiag.hint);
    }

    // 所在轮次：步数、费用、各代理步数与进行状态
    patchAttr(turnSecEl, 'hidden', !turn);
    if (turn) {
      patchText(turnTitleEl, t('steps.inspTurn', { n: turn.turn }));
      patchText(
        turnSumEl,
        t('steps.inspTurnSum', { steps: turn.steps, cost: formatUsd(turn.costUsd) })
      );
      const isLive = Boolean(isRunning && !st.isReverted && (st.isRootLatestTurn ?? st.isLatestTurn));
      setChildren(turnAgentsEl, [
        ...turn.agents.map(({ step, count }) => {
          const b = resolveStepAgentBadge(step);
          return h('span', { className: 'step-insp-turn-agent' }, [
            h('span', { className: b.className, text: b.text }),
            h('span', { className: 'text-mono', text: String(count) }),
          ]);
        }),
        h('span', {
          className: `step-insp-tag step-insp-turn-state${isLive ? ' is-accent' : ''}`,
          text: isLive ? t('steps.inspTurnRunning') : t('live.done'),
        }),
      ]);
    }
  }

  function refreshLocale() {
    lastRenderSig = '';
    patchAttr(el, 'aria-label', t('steps.inspAria'));
    patchText(timingSec.titleEl, t('steps.inspTiming'));
    patchText(tokenSec.titleEl, t('steps.inspTokens'));
    patchText(costSec.titleEl, t('steps.metricCost'));
    patchText(eventsTitleEl, t('steps.inspEvents'));
    patchText(kpiTtftLabel, t('steps.metricTtft'));
    patchText(kpiThinkLabel, t('steps.inspThinkTime'));
    patchText(kpiSpeedLabel, t('stepCol.tps.th'));
    patchText(kpiStreamLabel, t('stepCol.stream_tps.th'));
    patchText(kpiUploadLabel, t('stepCol.upload_bytes.th'));
    patchText(emptyEl, t('steps.inspEmpty'));
  }

  function setHidden(hidden) {
    patchAttr(el, 'hidden', Boolean(hidden));
    if (!hidden) scroll.refresh();
  }

  function destroy() {
    scroll.destroy();
  }

  return {
    el,
    render,
    refreshLocale,
    setHidden,
    destroy,
    refs: {
      prevBtn,
      nextBtn,
      noEl,
      badgeEl,
      inferredBadgeEl,
      promptEl,
      tagsEl,
      bodyEl,
      emptyEl,
      contentEl,
      cacheDiagSecEl,
      safetySecEl,
    },
  };
}
