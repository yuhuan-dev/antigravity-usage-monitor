/**
 * @fileoverview 手机版「按步查看」（独立窗口 ≤640px）：按轮分组的像素预算虚拟化步骤卡片列表。
 * 特性：
 * - 复用 `stepTurnRollup.js` 的 O(N) 轮次聚合、排序与富媒体提问文案，零重复分组逻辑；
 * - 像素预算虚拟窗口（`Float64Array` `rowTops` + `findRowIndexAtOffset` + 280px overscan + 顶/底占位），
 *   配合超长单轮 `+40` 分页展开，5,000–20,000 步会话仅挂载 ~10–20 个可见轮次卡片组；
 * - 轮次标题下方直接展示 1 行可触屏阅读的 `.step-card-gprompt` 提问摘要。
 */

import { getStepSelectionKey } from '../../core/stepInspector.js';
import { applyStageColorVars, h, patchAttr, patchKeyedList, patchText } from '../../core/domPatch.js';
import {
  formatCachePct,
  formatMetric,
  formatSecondaryCostApprox,
  formatSpeedMetric,
  formatTokens,
  formatUsd,
  getEffectiveTokenUnitSig,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { hasStepCacheDiagnosis, hasStepSafetyReview } from '../../domain/stepDiagnostics.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  isInferredModelStep,
  resolveStepTokenParts,
  sortStepsByColumn,
} from '../../registries/stepColumnRegistry.js';
import { buildModelDisplaySettingsSig } from '../../../shared/settings-normalization.mjs';
import { groupStepsByTurn, sortTurnGroups } from './stepTurnRollup.js';
import { findRowIndexAtOffset } from './stepVirtualWindow.js';
import { buildStepInspectorTags, resolveStepAgentBadge, summarizeStepTurn } from './StepInspector.js';

const SHOW_ALL_UP_TO = 4;
const COLLAPSED_LIMIT = 3;
const EXPAND_PAGE_SIZE = 40;

const CARD_VIRTUAL_GROUP_THRESHOLD = 16;
const CARD_VIRTUAL_ITEM_THRESHOLD = 48;
const FALLBACK_VIEWPORT_H = 600;
const VIRTUAL_OVERSCAN_PX = 280;
const VIRTUAL_REFILL_MARGIN_PX = 96;

const EST_GROUP_HEAD_H = 26;
const EST_GROUP_PROMPT_H = 20;
const EST_CARD_H = 68;
const EST_CARD_GAP_H = 6;
const EST_MORE_BTN_H = 34;
const EST_GROUP_GAP_H = 14;

function finitePositiveTurn(v) {
  const n = Number(v);
  return v != null && Number.isInteger(n) && n > 0 ? n : null;
}

function resolveGroupTurnNumber(turn, useRootTurn) {
  if (turn.isOrphan) return null;
  for (let i = 0; i < turn.steps.length; i += 1) {
    const st = turn.steps[i];
    const raw = useRootTurn ? (st?.rootTurnIndex ?? st?.turnIndex) : st?.turnIndex;
    const num = finitePositiveTurn(raw);
    if (num !== null) return num;
  }
  return turn.turnNumber > 0 ? turn.turnNumber : null;
}

/**
 * 复用 `stepTurnRollup.js` 按轮分组，保留 `useRootTurn`、`hasMedia`、`isReverted` 与列排序能力。
 */
export function groupStepCardsByTurn(
  steps,
  {
    useRootTurn = undefined,
    displaySettings = {},
    reverseOrder = true,
    sortKey = '',
    sortDir = '',
    stepTokenComboFormat = undefined,
  } = {}
) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const effectiveReverse = !((sortKey === 'step' || sortKey === 'time') && sortDir === 'asc') && reverseOrder;
  let turns = groupStepsByTurn(steps, {
    reverseOrder: effectiveReverse,
    useRootTurn,
    displaySettings,
  });
  if (sortKey && (sortDir === 'asc' || sortDir === 'desc')) {
    turns = sortTurnGroups(turns, sortKey, sortDir, {
      sortChildSteps: (childSteps) =>
        sortStepsByColumn(childSteps, sortKey, sortDir, {
          stepTokenComboFormat,
          displaySettings,
        }),
    });
  }
  const hasExplicitUseRoot = typeof useRootTurn === 'boolean';
  const usedKeys = new Set();
  return turns.map((turn, idx) => {
    const effectiveUseRoot = hasExplicitUseRoot
      ? useRootTurn
      : Boolean(turn.steps.some((s) => s?.rootTurnIndex != null));
    const turnNo = resolveGroupTurnNumber(turn, effectiveUseRoot);
    const baseKey = `${turn.isReverted ? 'rev:' : ''}${turnNo === null ? 'turn:none' : `turn:${turnNo}`}`;
    const key = usedKeys.has(baseKey) ? `${baseKey}:${turn.turnId || idx}` : baseKey;
    usedKeys.add(key);
    return {
      key,
      turnId: turn.turnId,
      turn: turnNo,
      reverted: Boolean(turn.isReverted),
      isLatest: Boolean(turn.isLatest),
      prompt: turn.promptText || '',
      stepCount: turn.stepCount,
      totalCostUsd: turn.totalCostUsd,
      steps: turn.steps,
    };
  });
}

function isNotableStep(st) {
  return Boolean(
    (st?.anomaly && Number(st.anomaly.count) > 0) ||
      st?.isCompactionStep ||
      st?.isFailedAttemptStep ||
      hasStepCacheDiagnosis(st)
  );
}

/**
 * 收起时常显步骤：最新一步 + 带异常/压缩/失败/缓存异常的步骤，最多 3 张；不超过 4 步的轮全显；
 * 展开时按 `limit`（默认每次 +40）分页，防止单轮数千步撑爆 DOM。
 */
export function pickVisibleTurnSteps(groupSteps, { expanded = false, limit = Infinity } = {}) {
  if (!Array.isArray(groupSteps) || groupSteps.length === 0) {
    return { visible: [], hiddenCount: 0 };
  }
  if (groupSteps.length <= SHOW_ALL_UP_TO) {
    return { visible: groupSteps, hiddenCount: 0 };
  }
  if (expanded) {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(groupSteps.length, limit) : groupSteps.length;
    const visible = cap < groupSteps.length ? groupSteps.slice(0, cap) : groupSteps;
    return { visible, hiddenCount: groupSteps.length - visible.length };
  }
  const keep = new Set([groupSteps[0]]);
  for (const st of groupSteps) {
    if (keep.size >= COLLAPSED_LIMIT) break;
    if (isNotableStep(st)) keep.add(st);
  }
  const visible = groupSteps.filter((st) => keep.has(st));
  return { visible, hiddenCount: groupSteps.length - visible.length };
}

function createCard(onOpen) {
  const badgeEl = h('span', { className: 'agent-badge' });
  const noEl = h('strong', { className: 'step-card-no text-mono' });
  const modelEl = h('span', { className: 'step-card-model' });
  const inferredEl = h('span', { className: 'step-model-inferred', hidden: true });
  const tagsEl = h('span', { className: 'step-card-tags' });
  const costEl = h('strong', { className: 'step-card-cost text-mono' });
  const speedEl = h('span', { className: 'step-card-speed text-mono' });
  const ttftEl = h('span', { className: 'text-mono' });
  const cacheLabelEl = h('span');
  const cacheValEl = h('span', { className: 'text-mono' });
  const tokEl = h('span', { className: 'step-card-tok text-mono' });
  const el = h(
    'div',
    {
      className: 'step-card',
      role: 'button',
      tabindex: '0',
    },
    [
      h('div', { className: 'step-card-l1' }, [badgeEl, noEl, modelEl, inferredEl, tagsEl, costEl]),
      h('div', { className: 'step-card-l2' }, [
        speedEl,
        h('span', { className: 'step-card-sep', text: '·' }),
        ttftEl,
        h('span', { className: 'step-card-sep step-card-cache-sep', text: '·' }),
        h('span', { className: 'step-card-cache' }, [cacheLabelEl, cacheValEl]),
        tokEl,
      ]),
    ]
  );
  const refs = {
    el,
    badgeEl,
    noEl,
    modelEl,
    inferredEl,
    tagsEl,
    costEl,
    speedEl,
    ttftEl,
    cacheLabelEl,
    cacheValEl,
    tokEl,
    key: '',
  };
  el.addEventListener('click', () => onOpen?.(refs.key));
  el.addEventListener('keydown', (ev) => {
    if (ev?.key === 'Enter' || ev?.key === ' ') {
      ev.preventDefault?.();
      onOpen?.(refs.key);
    }
  });
  return refs;
}

function cardSig(st, ctx) {
  const a = st.anomaly;
  const cd = st.cacheDiagnosis;
  const sr = st.safetyReview;
  return [
    ctx.locale,
    ctx.tokenUnitSig,
    ctx.currencySig,
    ctx.cascadeId || '',
    ctx.displaySig || '',
    ctx.showAgentBadge ? 1 : 0,
    ctx.showSafetyReview ? 1 : 0,
    st.stepIndex,
    st.agentId || '',
    st.agentBadge || '',
    st.agentKind || '',
    st.agentOrdinal || 0,
    st.modelKey || '',
    st.modelId || '',
    st.upstreamModel || st.modelUpstream || '',
    st.responseModel || '',
    st.modelShort || st.modelLabel || '',
    st.modelSource || '',
    st.tokPerSec ?? '',
    st.ttftSec ?? '',
    st.cacheHitPct ?? '',
    st.costUsd ?? '',
    st.contextTokens ?? '',
    st.inputTokens ?? '',
    st.cacheReadTokens ?? '',
    st.outputTokens ?? '',
    st.thinkingTokens ?? '',
    st.responseTokens ?? '',
    st.isFailedAttemptStep ? 'F' : '',
    st.isCompactionStep ? 'C' : '',
    st.isReverted ? 'R' : '',
    st.anomalySig || (a ? `${a.count}:${a.severity || ''}:${Object.entries(a.kinds || {}).join(';')}:${a.totalDelaySec || 0}` : ''),
    st.cacheDiagnosisSig || (cd ? `${cd.kind || ''}:${cd.missedTokens || 0}` : ''),
    ctx.showSafetyReview && hasStepSafetyReview(st, true)
      ? st.safetyReviewSig || `${sr?.tier || ''}:${sr?.heavyCalls || 0}:${sr?.lightCalls || 0}`
      : '',
  ].join('|');
}

function updateCard(refs, st, ctx) {
  refs.key = getStepSelectionKey(st, ctx.cascadeId);
  const failed = Boolean(st.isFailedAttemptStep);
  const badge = resolveStepAgentBadge(st);
  patchAttr(refs.badgeEl, 'hidden', !ctx.showAgentBadge);
  patchText(refs.badgeEl, badge.text);
  patchAttr(refs.badgeEl, 'class', badge.className);
  patchText(refs.noEl, `#${st.stepIndex ?? '—'}`);
  const model = resolveModelDisplayInfo(st, ctx.displaySettings, { fallback: '—' });
  patchText(refs.modelEl, model.baseText || model.text);
  patchAttr(refs.modelEl, 'title', model.title && model.title !== model.text ? model.title : null);
  const inferred = isInferredModelStep(st);
  patchAttr(refs.inferredEl, 'hidden', !inferred);
  if (inferred) {
    patchText(refs.inferredEl, t('steps.modelInferred'));
    patchAttr(refs.inferredEl, 'title', t('steps.modelInferredTip'));
  } else {
    patchAttr(refs.inferredEl, 'title', null);
  }

  const tags = buildStepInspectorTags(st, { showSafetyReview: ctx.showSafetyReview === true }).filter(
    (tag) => tag.tone
  );
  while (refs.tagsEl.firstChild) refs.tagsEl.removeChild(refs.tagsEl.firstChild);
  for (const tag of tags.slice(0, 2)) {
    refs.tagsEl.appendChild(
      h('span', {
        className: `step-insp-tag is-${tag.tone}`,
        text: tag.text,
        ...(tag.title ? { title: tag.title } : {}),
      })
    );
  }
  patchAttr(refs.tagsEl, 'hidden', tags.length === 0);

  const cost = Number(st.costUsd);
  const hasCost = st.costUsd != null && Number.isFinite(cost);
  patchText(refs.costEl, hasCost ? formatUsd(cost, { precise: true }) : '—');
  const secCost = hasCost && ctx.currencyOpts ? formatSecondaryCostApprox(cost, ctx.currencyOpts) : '';
  patchAttr(refs.costEl, 'title', secCost || null);

  const speedStage = failed ? null : resolveMetricStageStyle('speed', st.tokPerSec, ctx.displaySettings);
  patchText(
    refs.speedEl,
    failed || !(Number(st.tokPerSec) > 0)
      ? `${t('stepCol.tps.th')} —`
      : formatSpeedMetric(Number(st.tokPerSec))
  );
  patchAttr(refs.speedEl, 'class', `step-card-speed text-mono ${speedStage?.toneClass || ''}`.trim());
  applyStageColorVars(refs.speedEl, speedStage?.customHex);

  const ttft = Number(st.ttftSec);
  patchText(
    refs.ttftEl,
    `${t('steps.metricTtft')} ${!failed && st.ttftSec != null && Number.isFinite(ttft) ? formatMetric(ttft, 's') : '—'}`
  );

  const parts = resolveStepTokenParts(st);
  const cachePct = Number(st.cacheHitPct);
  const hasCache = !failed && st.cacheHitPct != null && Number.isFinite(cachePct);
  const cacheStage = hasCache
    ? resolveMetricStageStyle('cache', cachePct, ctx.displaySettings, {
        promptTokens: parts.inTok + parts.cacheTok,
      })
    : null;
  patchText(refs.cacheLabelEl, `${t('steps.metricCache')} `);
  patchText(refs.cacheValEl, hasCache ? formatCachePct(cachePct) : '—');
  patchAttr(refs.cacheValEl, 'class', `text-mono ${cacheStage?.toneClass || ''}`.trim());
  applyStageColorVars(refs.cacheValEl, cacheStage?.customHex);

  patchText(
    refs.tokEl,
    failed
      ? `${t('steps.inspTokens')} —`
      : `${formatTokens(parts.ctxTok)} / ${formatTokens(parts.thinkTok)} / ${formatTokens(parts.respTok)}`
  );
  patchAttr(refs.el, 'class', `step-card${failed || st.isReverted ? ' is-muted' : ''}`);
  patchAttr(refs.el, 'data-row-key', refs.key);
}

function estimateGroupHeight(item) {
  const visCount = item.pick.visible.length;
  const hasTurn = item.g.turn !== null;
  const hasPrompt = Boolean(item.prompt);
  const hasControls = item.expanded || item.pick.hiddenCount > 0;
  return (
    (hasTurn ? EST_GROUP_HEAD_H : 0) +
    (hasPrompt ? EST_GROUP_PROMPT_H : 0) +
    visCount * EST_CARD_H +
    Math.max(0, visCount - 1) * EST_CARD_GAP_H +
    (hasControls ? EST_MORE_BTN_H : 0) +
    EST_GROUP_GAP_H
  );
}

function calculateCardVirtualWindow({ rowTops, totalBodyH, scrollTop, viewportH, previous, force = false }) {
  const n = rowTops.length - 1;
  if (n <= 0) {
    return { startIdx: 0, endIdx: 0, topSpacerH: 0, bottomSpacerH: 0 };
  }
  const viewTop = Math.max(0, scrollTop);
  const viewBottom = viewTop + viewportH;

  if (
    !force &&
    previous.sliceStart >= 0 &&
    previous.sliceEnd > previous.sliceStart &&
    previous.sliceEnd <= n
  ) {
    const topSafe =
      previous.sliceStart === 0 || viewTop - rowTops[previous.sliceStart] >= VIRTUAL_REFILL_MARGIN_PX;
    const bottomSafe =
      previous.sliceEnd === n || rowTops[previous.sliceEnd] - viewBottom >= VIRTUAL_REFILL_MARGIN_PX;
    if (topSafe && bottomSafe) return null;
  }

  const startIdx = findRowIndexAtOffset(rowTops, n, Math.max(0, viewTop - VIRTUAL_OVERSCAN_PX));
  const endIdx = Math.min(n, findRowIndexAtOffset(rowTops, n, viewBottom + VIRTUAL_OVERSCAN_PX) + 1);
  const topSpacerH = +rowTops[startIdx].toFixed(2);
  const bottomSpacerH = +Math.max(0, totalBodyH - rowTops[endIdx]).toFixed(2);

  if (
    !force &&
    startIdx === previous.sliceStart &&
    endIdx === previous.sliceEnd &&
    topSpacerH === previous.topSpacerH &&
    bottomSpacerH === previous.bottomSpacerH
  ) {
    return null;
  }
  return { startIdx, endIdx, topSpacerH, bottomSpacerH };
}

export function createStepCardList({ onOpenStep, onLayoutChange } = {}) {
  const expandedTurnLimits = new Map(); // groupKey -> visible cap (multiples of EXPAND_PAGE_SIZE)
  const measuredHeights = new Map(); // groupKey -> { visCount, hasPrompt, height }

  const topSpacerEl = h('div', { className: 'step-card-vspacer', 'aria-hidden': 'true', hidden: true });
  const listEl = h('div', { className: 'step-card-list' });
  const bottomSpacerEl = h('div', { className: 'step-card-vspacer', 'aria-hidden': 'true', hidden: true });
  const emptyEl = h('div', { className: 'smodel-empty text-muted', hidden: true });
  const el = h('div', { className: 'step-card-pane' }, [
    topSpacerEl,
    listEl,
    bottomSpacerEl,
    emptyEl,
  ]);

  let lastArgs = null;
  let activeItems = [];
  let activeCtx = null;
  let activeRowTops = null;
  let activeTotalH = 0;
  let activeVirtualized = false;
  let renderedSliceStart = -1;
  let renderedSliceEnd = -1;
  let renderedTopSpacerH = -1;
  let renderedBottomSpacerH = -1;
  let scrollRafId = 0;
  let calibrateRafId = 0;

  function createGroup() {
    const titleEl = h('strong', { className: 'step-card-gtitle' });
    const stateEl = h('span', { className: 'step-insp-tag' });
    const metaEl = h('span', { className: 'step-card-gmeta text-mono' });
    const headEl = h('div', { className: 'step-card-ghead' }, [titleEl, stateEl, metaEl]);
    const promptEl = h('p', { className: 'step-card-gprompt', hidden: true });
    const itemsEl = h('div', { className: 'step-card-items' });
    const moreLabelEl = h('span');
    const moreIconEl = h('span', { className: 'step-card-more-icon' }, [
      createSvgIcon('chevron-down', { size: 13 }),
    ]);
    const groupRef = { key: '', expanded: false, hiddenCount: 0 };
    const moreBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm step-card-more',
        onClick: () => {
          if (groupRef.expanded && groupRef.hiddenCount === 0) {
            expandedTurnLimits.delete(groupRef.key);
          } else if (groupRef.expanded && groupRef.hiddenCount > 0) {
            const cur = expandedTurnLimits.get(groupRef.key) || EXPAND_PAGE_SIZE;
            expandedTurnLimits.set(groupRef.key, cur + EXPAND_PAGE_SIZE);
          } else {
            expandedTurnLimits.set(groupRef.key, EXPAND_PAGE_SIZE);
          }
          if (lastArgs) render(...lastArgs);
          onLayoutChange?.();
        },
      },
      [moreLabelEl, moreIconEl]
    );
    const collapseBtn = h('button', {
      type: 'button',
      className: 'btn-ghost-sm step-card-collapse',
      hidden: true,
      text: t('ctx.collapse'),
      onClick: () => {
        expandedTurnLimits.delete(groupRef.key);
        if (lastArgs) render(...lastArgs);
        onLayoutChange?.();
      },
    });
    const actionsEl = h('div', { className: 'step-card-actions', hidden: true }, [
      moreBtn,
      collapseBtn,
    ]);
    const groupEl = h('section', { className: 'step-card-group' }, [
      headEl,
      promptEl,
      itemsEl,
      actionsEl,
    ]);
    return {
      el: groupEl,
      refs: {
        groupRef,
        headEl,
        titleEl,
        stateEl,
        metaEl,
        promptEl,
        itemsEl,
        actionsEl,
        moreBtn,
        moreLabelEl,
        moreIconEl,
        collapseBtn,
      },
    };
  }

  function rebuildLayoutMetrics(items) {
    const n = items.length;
    let totalVisibleCards = 0;
    for (let i = 0; i < n; i += 1) {
      totalVisibleCards += items[i].pick.visible.length;
    }
    const isVirtualized =
      n > CARD_VIRTUAL_GROUP_THRESHOLD || totalVisibleCards > CARD_VIRTUAL_ITEM_THRESHOLD;
    if (!isVirtualized) {
      return { isVirtualized: false, rowTops: null, totalBodyH: 0 };
    }
    const rowTops = new Float64Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i += 1) {
      rowTops[i] = acc;
      const it = items[i];
      const measured = measuredHeights.get(it.g.key);
      const hVal =
        measured &&
        measured.visCount === it.pick.visible.length &&
        measured.hasPrompt === Boolean(it.prompt) &&
        measured.height > 20
          ? measured.height
          : estimateGroupHeight(it);
      acc += hVal;
    }
    rowTops[n] = acc;
    return { isVirtualized: true, rowTops, totalBodyH: acc };
  }

  function scheduleCalibrateHeights() {
    if (!activeVirtualized || typeof requestAnimationFrame !== 'function') return;
    if (calibrateRafId) return;
    calibrateRafId = requestAnimationFrame(() => {
      calibrateRafId = 0;
      if (!activeVirtualized || activeItems.length === 0) return;
      let changed = false;
      const children = listEl.children || [];
      for (let i = 0; i < children.length; i += 1) {
        const node = children[i];
        const idx = renderedSliceStart + i;
        if (idx < 0 || idx >= activeItems.length) continue;
        const it = activeItems[idx];
        const rectH = Number(node.offsetHeight || node.getBoundingClientRect?.()?.height || 0);
        if (!(rectH > 20)) continue;
        const totalH = rectH + EST_GROUP_GAP_H;
        const prev = measuredHeights.get(it.g.key);
        if (
          !prev ||
          prev.visCount !== it.pick.visible.length ||
          prev.hasPrompt !== Boolean(it.prompt) ||
          Math.abs(prev.height - totalH) > 4
        ) {
          measuredHeights.set(it.g.key, {
            visCount: it.pick.visible.length,
            hasPrompt: Boolean(it.prompt),
            height: totalH,
          });
          changed = true;
        }
      }
      if (changed) {
        const rebuilt = rebuildLayoutMetrics(activeItems);
        activeRowTops = rebuilt.rowTops;
        activeTotalH = rebuilt.totalBodyH;
        if (activeRowTops && renderedSliceEnd <= activeItems.length) {
          const nextBottom = +Math.max(0, activeTotalH - activeRowTops[renderedSliceEnd]).toFixed(2);
          patchAttr(bottomSpacerEl, 'hidden', !(nextBottom > 0));
          if (bottomSpacerEl.style) {
            bottomSpacerEl.style.height = nextBottom > 0 ? `${nextBottom}px` : '';
          }
          renderedBottomSpacerH = nextBottom;
        }
        onLayoutChange?.();
      }
    });
  }

  function renderWindow({ force = false } = {}) {
    const items = activeItems;
    const ctx = activeCtx;
    if (!ctx) return;
    const n = items.length;
    let startIdx = 0;
    let endIdx = n;
    let topSpacerH = 0;
    let bottomSpacerH = 0;

    if (activeVirtualized && activeRowTops) {
      const scrollTop = Math.max(0, Number(el.scrollTop || 0));
      const rawClientH = Number(el.clientHeight || 0);
      const viewportH = rawClientH > 0 ? rawClientH : FALLBACK_VIEWPORT_H;
      const nextWindow = calculateCardVirtualWindow({
        rowTops: activeRowTops,
        totalBodyH: activeTotalH,
        scrollTop,
        viewportH,
        force,
        previous: {
          sliceStart: renderedSliceStart,
          sliceEnd: renderedSliceEnd,
          topSpacerH: renderedTopSpacerH,
          bottomSpacerH: renderedBottomSpacerH,
        },
      });
      if (!nextWindow) return;
      ({ startIdx, endIdx, topSpacerH, bottomSpacerH } = nextWindow);
    }

    patchAttr(topSpacerEl, 'hidden', !(activeVirtualized && topSpacerH > 0));
    if (topSpacerEl.style) {
      topSpacerEl.style.height = activeVirtualized && topSpacerH > 0 ? `${topSpacerH}px` : '';
    }
    patchAttr(bottomSpacerEl, 'hidden', !(activeVirtualized && bottomSpacerH > 0));
    if (bottomSpacerEl.style) {
      bottomSpacerEl.style.height =
        activeVirtualized && bottomSpacerH > 0 ? `${bottomSpacerH}px` : '';
    }

    const slice = activeVirtualized ? items.slice(startIdx, endIdx) : items;
    patchKeyedList(listEl, slice, {
      keyFn: (it) => it.g.key,
      sigFn: (it) =>
        [
          ctx.locale,
          ctx.tokenUnitSig,
          ctx.currencySig,
          ctx.cascadeId || '',
          ctx.displaySig,
          it.g.reverted ? 1 : 0,
          it.expanded ? 1 : 0,
          it.isLive ? 1 : 0,
          it.prompt,
          it.summary ? `${it.summary.steps}:${it.summary.costUsd.toFixed(6)}` : '',
          it.pick.hiddenCount,
          it.g.steps.length,
          it.pick.visible.map((st) => cardSig(st, ctx)).join('~'),
        ].join('#'),
      createRow: createGroup,
      updateRow: (refs, it) => {
        refs.groupRef.key = it.g.key;
        refs.groupRef.expanded = it.expanded;
        refs.groupRef.hiddenCount = it.pick.hiddenCount;
        const hasTurn = it.g.turn !== null;
        patchAttr(refs.headEl, 'hidden', !hasTurn);
        if (hasTurn) {
          patchText(refs.titleEl, t('steps.inspTurn', { n: it.g.turn }));
          patchText(
            refs.stateEl,
            it.g.reverted
              ? t('steps.inspTagReverted')
              : it.isLive
                ? t('steps.inspTurnRunning')
                : t('live.done')
          );
          patchAttr(refs.stateEl, 'class', `step-insp-tag${it.isLive ? ' is-accent' : ''}`);
          patchText(
            refs.metaEl,
            it.summary
              ? t('steps.inspTurnSum', {
                  steps: it.summary.steps,
                  cost: formatUsd(it.summary.costUsd),
                })
              : ''
          );
        }
        patchAttr(refs.promptEl, 'hidden', !it.prompt);
        if (it.prompt) {
          patchText(refs.promptEl, it.prompt);
        }

        patchKeyedList(refs.itemsEl, it.pick.visible, {
          keyFn: (st) => getStepSelectionKey(st, ctx.cascadeId),
          sigFn: (st) => cardSig(st, ctx),
          createRow: () => {
            const card = createCard(onOpenStep);
            return { el: card.el, refs: card };
          },
          updateRow: (cardRefs, st) => updateCard(cardRefs, st, ctx),
        });

        const canToggle = it.expanded || it.pick.hiddenCount > 0;
        const isPartialExpanded = it.expanded && it.pick.hiddenCount > 0;
        patchAttr(refs.actionsEl, 'hidden', !canToggle);
        patchAttr(refs.moreBtn, 'hidden', !canToggle);
        patchAttr(refs.collapseBtn, 'hidden', !isPartialExpanded);
        if (isPartialExpanded) {
          patchText(refs.collapseBtn, t('ctx.collapse'));
        }
        patchText(
          refs.moreLabelEl,
          it.expanded && it.pick.hiddenCount === 0
            ? t('ctx.collapse')
            : t('steps.cardMore', { n: it.pick.hiddenCount })
        );
        patchAttr(
          refs.moreIconEl,
          'class',
          `step-card-more-icon${it.expanded && it.pick.hiddenCount === 0 ? ' is-open' : ''}`
        );
        patchAttr(refs.moreBtn, 'aria-expanded', it.expanded ? 'true' : 'false');
      },
    });

    renderedSliceStart = startIdx;
    renderedSliceEnd = endIdx;
    renderedTopSpacerH = topSpacerH;
    renderedBottomSpacerH = bottomSpacerH;

    if (activeVirtualized) {
      scheduleCalibrateHeights();
    }
  }

  function onPaneScroll() {
    if (!activeVirtualized) return;
    if (typeof requestAnimationFrame === 'function') {
      if (scrollRafId) return;
      scrollRafId = requestAnimationFrame(() => {
        scrollRafId = 0;
        renderWindow({ force: false });
      });
    } else {
      renderWindow({ force: false });
    }
  }
  el.addEventListener('scroll', onPaneScroll, { passive: true });

  let resizeObs = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      if (activeVirtualized) renderWindow({ force: false });
    });
    resizeObs.observe(el);
  }

  function render(tableSteps, rawCtx = {}) {
    lastArgs = [tableSteps, rawCtx];
    const locale = rawCtx.locale || getEffectiveLocale();
    const tokenUnitSig = getEffectiveTokenUnitSig(locale);
    const currencyOpts = rawCtx.currencyOpts || null;
    const currencySig = currencyOpts
      ? `${currencyOpts.displayCurrency || ''}|${currencyOpts.fxStatus?.source || ''}|${currencyOpts.fxStatus?.date || ''}|${Number(currencyOpts.fxStatus?.fetchedAtMs || 0)}`
      : '';
    const displaySig = `${buildModelDisplaySettingsSig(rawCtx.displaySettings)}|${rawCtx.displaySettings?.metricStageRules ? JSON.stringify(rawCtx.displaySettings.metricStageRules) : ''}`;
    const ctx = {
      ...rawCtx,
      locale,
      tokenUnitSig,
      currencyOpts,
      currencySig,
      displaySig,
    };

    const groups = groupStepCardsByTurn(tableSteps, {
      useRootTurn: rawCtx.useRootTurn,
      displaySettings: rawCtx.displaySettings,
      sortKey: rawCtx.sortKey,
      sortDir: rawCtx.sortDir,
      stepTokenComboFormat: rawCtx.stepTokenComboFormat,
    });
    patchAttr(emptyEl, 'hidden', groups.length > 0);
    patchText(emptyEl, t('steps.modelsEmpty'));

    const allSteps = Array.isArray(rawCtx.allSteps) ? rawCtx.allSteps : tableSteps;
    const items = groups.map((g) => {
      const limit = expandedTurnLimits.get(g.key);
      const expanded = limit != null;
      const pick = pickVisibleTurnSteps(g.steps, { expanded, limit });
      const head = g.steps[0];
      const fullTurnSum =
        g.turn === null
          ? null
          : summarizeStepTurn(allSteps, head, { useRootTurn: rawCtx.useRootTurn }) || {
              steps: g.stepCount,
              costUsd: g.totalCostUsd ?? 0,
            };
      const isLive = Boolean(
        ctx.isRunning &&
          !g.reverted &&
          g.turn !== null &&
          (head?.isRootLatestTurn ?? head?.isLatestTurn)
      );
      return { g, expanded, pick, summary: fullTurnSum, isLive, prompt: g.prompt };
    });

    activeItems = items;
    activeCtx = ctx;
    const layout = rebuildLayoutMetrics(items);
    activeVirtualized = layout.isVirtualized;
    activeRowTops = layout.rowTops;
    activeTotalH = layout.totalBodyH;
    renderedSliceStart = -1;
    renderedSliceEnd = -1;
    renderedTopSpacerH = -1;
    renderedBottomSpacerH = -1;
    renderWindow({ force: true });
  }

  function refreshViewport() {
    if (activeVirtualized) renderWindow({ force: false });
  }

  /** 换会话时清掉各轮的展开状态与测量缓存 */
  function reset() {
    expandedTurnLimits.clear();
    measuredHeights.clear();
    activeItems = [];
    activeRowTops = null;
    activeTotalH = 0;
    activeVirtualized = false;
    renderedSliceStart = -1;
    renderedSliceEnd = -1;
    renderedTopSpacerH = -1;
    renderedBottomSpacerH = -1;
    if (el.scrollTop) el.scrollTop = 0;
  }

  /** 把焦点放回某一步的卡片（虚拟化时若不在当前窗口则先滚回对应组）；卡片不在列表里返回 false */
  function focusCard(key) {
    if (!key) return false;
    const findMounted = () =>
      Array.from(listEl.querySelectorAll('.step-card')).find(
        (c) => c.getAttribute('data-row-key') === key
      );
    let card = findMounted();
    if (!card && activeVirtualized && activeRowTops && activeCtx) {
      const groupIdx = activeItems.findIndex((it) =>
        it.pick.visible.some((st) => getStepSelectionKey(st, activeCtx.cascadeId) === key)
      );
      if (groupIdx >= 0) {
        el.scrollTop = Math.max(0, activeRowTops[groupIdx]);
        renderWindow({ force: true });
        card = findMounted();
      }
    }
    if (!card) return false;
    card.focus?.();
    return true;
  }

  function destroy() {
    el.removeEventListener('scroll', onPaneScroll);
    if (scrollRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = 0;
    }
    if (calibrateRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(calibrateRafId);
      calibrateRafId = 0;
    }
    resizeObs?.disconnect();
    resizeObs = null;
    reset();
  }

  return {
    el,
    render,
    refreshViewport,
    reset,
    focusCard,
    destroy,
    refs: { listEl, emptyEl, topSpacerEl, bottomSpacerEl },
  };
}
