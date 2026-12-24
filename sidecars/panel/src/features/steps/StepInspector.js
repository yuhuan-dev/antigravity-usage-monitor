/**
 * @fileoverview 步骤检查器 (StepInspector)：宽屏「按步查看」右侧的常驻单步详情面板。
 * 把表格行上分散的悬停提示（耗时拆解、异常、压缩、回退、安全审查）收成一列：
 * 头部步号与代理徽标 + 上一步/下一步，副标题模型 · 时间 · 轮次，状态标签，
 * 然后是耗时拆解、Token 构成、费用构成三条分段条，诊断事件列表与所在轮次汇总。
 */

import { applyStageColorVars, h, patchAttr, patchStyleVar, patchText } from '../../core/domPatch.js';
import { computeStepTimingWaterfall } from '../../core/stepInspector.js';
import {
  formatSpeedMetric,
  formatTokensPrecise,
  formatUsd,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { formatAgentBadgeText, getAgentBadgeClass } from '../../domain/agentPresentation.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import {
  formatAnomalyKindLabel,
  formatAnomalyTagText,
  formatTimingDetailSec,
  hasStepSafetyReview,
} from '../../domain/stepDiagnostics.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { CustomScrollbar } from '../../components/ui/CustomScrollbar.js';

/** 换掉一个容器的全部子节点（检查器每次只渲染一步，量很小，直接重建） */
function setChildren(el, nodes) {
  while (el.firstChild) el.removeChild(el.firstChild);
  for (const node of nodes) el.appendChild(node);
}

function finiteNum(v) {
  const n = Number(v);
  return v != null && Number.isFinite(n) ? n : null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatClock(ms) {
  if (!(Number(ms) > 0)) return '';
  const d = new Date(Number(ms));
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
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

/** 单步的状态短标签：异常种类、退避、压缩、失败、回退、安全审查 */
export function buildStepInspectorTags(st, { showSafetyReview = false } = {}) {
  const tags = [];
  if (!st) return tags;
  const anomaly = st.anomaly;
  if (anomaly && Number(anomaly.count) > 0) {
    const kinds = Object.entries(anomaly.kinds || {}).filter(([, n]) => Number(n) > 0);
    const list = kinds.length > 0 ? kinds : [[anomaly.primaryKind || 'error', anomaly.count]];
    for (const [kind, n] of list) {
      tags.push({
        text: formatAnomalyTagText(kind, n),
        tone: kind === 'rate_limit' || kind === 'auth_or_model' ? 'danger' : 'warn',
        title: formatAnomalyKindLabel(kind),
      });
    }
    const delaySec = Number(anomaly.totalDelaySec || 0);
    if (delaySec > 0) {
      tags.push({ text: t('steps.anomalyDelayPart', { sec: delaySec }), tone: '' });
    }
  }
  if (st.isCompactionStep) tags.push({ text: t('steps.inspTagCompaction'), tone: 'accent' });
  if (st.isFailedAttemptStep) tags.push({ text: t('steps.inspTagFailed'), tone: 'danger' });
  if (st.isReverted) {
    tags.push({ text: t('steps.inspTagReverted'), tone: '', title: t('steps.revertedDetailHint') });
  }
  if (hasStepSafetyReview(st, showSafetyReview)) {
    tags.push({ text: t('steps.inspTagSafety'), tone: '', title: t('steps.safetyInlineLabel') });
  }
  return tags;
}

/** 同一轮（同一条用户提问）里的步数、费用和各代理步数 */
export function summarizeStepTurn(allSteps, st) {
  const turn = finiteNum(st?.rootTurnIndex ?? st?.turnIndex);
  if (turn === null || !Array.isArray(allSteps)) return null;
  let steps = 0;
  let costUsd = 0;
  const agents = new Map();
  for (const s of allSteps) {
    if (!s) continue;
    if (finiteNum(s.rootTurnIndex ?? s.turnIndex) !== turn) continue;
    // 撤销回退掉的旧分支和同轮号的新分支分开算
    if (Boolean(s.isReverted) !== Boolean(st?.isReverted)) continue;
    steps += 1;
    costUsd += Math.max(0, Number(s.costUsd || 0));
    const key = s.agentId || 'main';
    const prev = agents.get(key);
    if (prev) prev.count += 1;
    else agents.set(key, { step: s, count: 1 });
  }
  if (steps === 0) return null;
  return { turn, steps, costUsd, agents: [...agents.values()] };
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

/** items: [{ label, value, color, text }]，value 只用来算宽度 */
function patchSegSection(sec, items, sumText, ariaLabel) {
  patchText(sec.sumEl, sumText);
  const total = items.reduce((acc, it) => acc + Math.max(0, Number(it.value) || 0), 0);
  setChildren(
    sec.barEl,
    items
      .filter((it) => Number(it.value) > 0 && total > 0)
      .map((it) => {
        const seg = h('i', { className: 'step-insp-seg' });
        patchStyleVar(seg, '--seg-w', `${((Number(it.value) / total) * 100).toFixed(2)}%`);
        patchStyleVar(seg, '--seg-c', it.color);
        return seg;
      })
  );
  patchAttr(sec.barEl, 'aria-label', ariaLabel || null);
  setChildren(
    sec.legendEl,
    items.map((it) => {
      const dot = h('span', { className: 'step-insp-dot' });
      patchStyleVar(dot, '--seg-c', it.color);
      return h('div', { className: 'step-insp-leg' }, [
        dot,
        h('span', { className: 'step-insp-leg-label', text: it.label }),
        h('strong', { className: 'step-insp-leg-val text-mono', text: it.text }),
      ]);
    })
  );
}

export function createStepInspector({ onNavigate } = {}) {
  const noEl = h('strong', { className: 'step-insp-no text-mono' });
  const badgeEl = h('span', { className: 'agent-badge' });
  const prevBtn = h(
    'button',
    {
      type: 'button',
      className: 'icon-btn step-insp-nav-btn',
      onClick: () => onNavigate?.(-1),
    },
    [createSvgIcon('chevron-left', { size: 15 })]
  );
  const nextBtn = h(
    'button',
    {
      type: 'button',
      className: 'icon-btn step-insp-nav-btn',
      onClick: () => onNavigate?.(1),
    },
    [createSvgIcon('chevron-right', { size: 15 })]
  );
  const headEl = h('div', { className: 'step-insp-head' }, [
    noEl,
    badgeEl,
    h('span', { className: 'step-insp-nav' }, [prevBtn, nextBtn]),
  ]);

  const subTextEl = h('span', { className: 'step-insp-sub-text' });
  const promptHelpEl = h('span', { className: 'step-insp-help' }, [
    createSvgIcon('help-circle', { size: 13 }),
  ]);
  const subEl = h('div', { className: 'step-insp-sub' }, [subTextEl, promptHelpEl]);
  const tagsEl = h('div', { className: 'step-insp-tags' });

  const timingSec = createSegSection(t('steps.inspTiming'));
  const kpiTtftVal = h('strong', { className: 'text-mono' });
  const kpiThinkVal = h('strong', { className: 'text-mono' });
  const kpiSpeedVal = h('strong', { className: 'text-mono' });
  const kpiTtftLabel = h('span', { text: t('steps.metricTtft') });
  const kpiThinkLabel = h('span', { text: t('steps.inspThinkTime') });
  const kpiSpeedLabel = h('span', { text: t('stepCol.tps.th') });
  const kpisEl = h('div', { className: 'step-insp-kpis' }, [
    h('div', {}, [kpiTtftLabel, kpiTtftVal]),
    h('div', {}, [kpiThinkLabel, kpiThinkVal]),
    h('div', {}, [kpiSpeedLabel, kpiSpeedVal]),
  ]);
  timingSec.el.appendChild(kpisEl);

  const tokenSec = createSegSection(t('steps.inspTokens'));
  const costSec = createSegSection(t('steps.metricCost'));

  const eventsTitleEl = h('span', { text: t('steps.inspEvents') });
  const eventsCountEl = h('span', { className: 'step-insp-sum text-mono' });
  const eventsListEl = h('div', { className: 'step-insp-events' });
  const eventsSecEl = h('section', { className: 'step-insp-sec' }, [
    h('div', { className: 'step-insp-sh' }, [eventsTitleEl, eventsCountEl]),
    eventsListEl,
  ]);

  const turnTitleEl = h('span');
  const turnSumEl = h('span', { className: 'step-insp-sum text-mono' });
  const turnAgentsEl = h('div', { className: 'step-insp-turn' });
  const turnSecEl = h('section', { className: 'step-insp-sec' }, [
    h('div', { className: 'step-insp-sh' }, [turnTitleEl, turnSumEl]),
    turnAgentsEl,
  ]);

  const emptyEl = h('div', { className: 'step-insp-empty', text: t('steps.inspEmpty') });
  const bodyEl = h('div', { className: 'step-insp-body' }, [
    headEl,
    subEl,
    tagsEl,
    timingSec.el,
    tokenSec.el,
    costSec.el,
    eventsSecEl,
    turnSecEl,
  ]);

  const contentEl = h('div', { className: 'step-insp-content' }, [bodyEl, emptyEl]);
  const scroll = CustomScrollbar({ contentEl, className: 'step-insp-scroll' });
  const el = h('aside', { className: 'panel step-inspector', 'aria-label': t('steps.inspAria') }, [
    scroll.el,
  ]);

  function render(st, ctx = {}) {
    renderStep(st, ctx);
    scroll.refresh();
  }

  function renderStep(st, ctx) {
    const has = Boolean(st);
    patchAttr(bodyEl, 'hidden', !has);
    patchAttr(emptyEl, 'hidden', has);
    if (!has) return;
    const {
      prevStep = null,
      nextStep = null,
      allSteps = [],
      displaySettings = {},
      showSafetyReview = false,
      isRunning = false,
    } = ctx;

    patchText(noEl, `#${st.stepIndex ?? '—'}`);
    const badge = resolveStepAgentBadge(st);
    patchText(badgeEl, badge.text);
    patchAttr(badgeEl, 'class', badge.className);

    const navTitle = (key, step) =>
      step ? `${t(key)} #${step.stepIndex ?? '—'}` : t(key);
    patchAttr(prevBtn, 'disabled', !prevStep);
    patchAttr(nextBtn, 'disabled', !nextStep);
    patchAttr(prevBtn, 'aria-label', navTitle('steps.inspPrev', prevStep));
    patchAttr(prevBtn, 'title', navTitle('steps.inspPrev', prevStep));
    patchAttr(nextBtn, 'aria-label', navTitle('steps.inspNext', nextStep));
    patchAttr(nextBtn, 'title', navTitle('steps.inspNext', nextStep));

    const model = resolveModelDisplayInfo(st, displaySettings, { fallback: '' });
    const turnNo = finiteNum(st.rootTurnIndex ?? st.turnIndex);
    const subParts = [
      model.text || '',
      formatClock(st.createdAtMs),
      turnNo !== null ? t('steps.inspTurn', { n: turnNo }) : '',
    ].filter(Boolean);
    patchText(subTextEl, subParts.join(' · '));
    patchAttr(subTextEl, 'title', model.title && model.title !== model.text ? model.title : null);
    const prompt = String(st.turnPromptClean || st.turnPrompt || '').trim();
    patchAttr(promptHelpEl, 'hidden', !prompt);
    patchAttr(promptHelpEl, 'title', prompt || null);

    const tags = buildStepInspectorTags(st, { showSafetyReview });
    patchAttr(tagsEl, 'hidden', tags.length === 0);
    setChildren(tagsEl, [
      ...tags.map((tag) =>
        h('span', {
          className: `step-insp-tag${tag.tone ? ` is-${tag.tone}` : ''}`,
          text: tag.text,
          ...(tag.title ? { title: tag.title } : {}),
        })
      ),
    ]);

    // 耗时拆解：首字等待 / 流式返回 / 其余（工具调用、收尾）
    const wf = computeStepTimingWaterfall(st);
    patchAttr(timingSec.el, 'hidden', !wf);
    if (wf) {
      const items = [
        { label: t('steps.inspTtftWait'), value: wf.ttftSec, color: 'color-mix(in srgb, var(--accent-primary) 45%, transparent)', text: formatTimingDetailSec(wf.ttftSec) },
        { label: t('steps.timingStreamLabel'), value: wf.streamSec, color: 'var(--accent-primary)', text: formatTimingDetailSec(wf.streamSec) },
        { label: t('steps.inspOtherTime'), value: wf.otherSec, color: 'var(--text-muted)', text: formatTimingDetailSec(wf.otherSec) },
      ];
      patchSegSection(timingSec, items, t('steps.timingTotalSub', { sec: formatTimingDetailSec(wf.totalSec) }), t('steps.inspTiming'));
    }
    const ttft = finiteNum(st.ttftSec ?? st.nativeTtftSec);
    const think = finiteNum(st.thinkingDurationSec);
    patchText(kpiTtftVal, ttft !== null ? formatTimingDetailSec(ttft) : '—');
    patchText(kpiThinkVal, think !== null ? formatTimingDetailSec(think) : '—');
    patchText(kpiSpeedVal, formatSpeedMetric(st.tokPerSec, ' tok/s'));
    const speedStage = resolveMetricStageStyle('speed', st.tokPerSec, displaySettings);
    patchAttr(kpiSpeedVal, 'class', `text-mono ${speedStage?.toneClass || ''}`.trim());
    applyStageColorVars(kpiSpeedVal, speedStage?.customHex);

    // Token 构成：新输入 / 缓存 / 思考 / 正文（拿不到拆分时并成一段输出）
    const input = Math.max(0, Number(st.inputTokens || 0));
    const cache = Math.max(0, Number(st.cacheReadTokens || 0));
    const output = Math.max(0, Number(st.outputTokens || 0));
    const thinking = Math.max(0, Number(st.thinkingTokens || 0));
    const reply = Math.max(0, Number(st.responseTokens || 0));
    const outItems =
      thinking + reply > 0
        ? [
            { label: t('steps.tokSeg.think.th'), value: thinking, color: 'var(--ctx-thinking)', text: formatTokensPrecise(thinking) },
            { label: t('steps.tokSeg.reply.th'), value: reply, color: 'var(--ctx-output)', text: formatTokensPrecise(reply) },
          ]
        : [{ label: t('cons.legOutput'), value: output, color: 'var(--ctx-output)', text: formatTokensPrecise(output) }];
    const tokTotal = input + cache + output;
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
          { label: t('cons.newInput'), value: input, color: 'var(--ctx-input)', text: formatTokensPrecise(input) },
          { label: t('cons.legCache'), value: cache, color: 'var(--ctx-cached)', text: formatTokensPrecise(cache) },
          ...outItems,
        ],
        tokSum,
        t('steps.inspTokens')
      );
    }

    // 费用构成：新输入 / 缓存读取 / 输出
    const cost = finiteNum(st.costUsd);
    patchAttr(costSec.el, 'hidden', cost === null);
    if (cost !== null) {
      const parts = [
        { label: t('cons.newInput'), value: st.inCostUsd, color: 'var(--ctx-input)' },
        { label: t('cons.cacheRead'), value: st.cacheCostUsd, color: 'var(--ctx-cached)' },
        { label: t('cons.legOutput'), value: st.outCostUsd, color: 'var(--ctx-output)' },
      ].filter((p) => finiteNum(p.value) !== null);
      patchSegSection(
        costSec,
        parts.map((p) => ({ ...p, text: formatUsd(Number(p.value), { precise: true }) })),
        formatUsd(cost, { precise: true }),
        t('steps.metricCost')
      );
    }

    // 诊断事件：每次重试或报错一行
    const events = Array.isArray(st.anomaly?.events) ? st.anomaly.events : [];
    patchAttr(eventsSecEl, 'hidden', events.length === 0);
    patchText(eventsCountEl, String(events.length));
    setChildren(eventsListEl, [
      ...events.map((ev, idx) => {
        const kindText = formatAnomalyTagText(ev.kind, 1);
        const parts = [`#${ev.attempt || idx + 1}`];
        if (Number(ev.delaySec) > 0) parts.push(t('steps.anomalyDelayPart', { sec: ev.delaySec }));
        if (ev.terminal) parts.push(t('steps.anomalyTerminalTag'));
        const msg = String(ev.message || '').trim() || formatAnomalyKindLabel(ev.kind);
        const danger = Boolean(ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model');
        return h('div', { className: 'step-insp-event' }, [
          h('span', { className: 'step-insp-event-at text-mono', text: parts.join(' · ') }),
          h('span', { className: `step-insp-tag ${danger ? 'is-danger' : 'is-warn'}`, text: kindText }),
          h('span', { className: 'step-insp-event-msg', text: msg, title: msg }),
        ]);
      }),
    ]);

    // 所在轮次：步数、费用、各代理步数与进行状态
    const turn = summarizeStepTurn(allSteps, st);
    patchAttr(turnSecEl, 'hidden', !turn);
    if (turn) {
      patchText(turnTitleEl, t('steps.inspTurn', { n: turn.turn }));
      patchText(
        turnSumEl,
        t('steps.inspTurnSum', { steps: turn.steps, cost: formatUsd(turn.costUsd) })
      );
      const isLive = Boolean(isRunning && (st.isRootLatestTurn ?? st.isLatestTurn));
      setChildren(turnAgentsEl, [
        ...turn.agents.flatMap(({ step, count }) => {
          const b = resolveStepAgentBadge(step);
          return [
            h('span', { className: 'step-insp-turn-agent' }, [
              h('span', { className: b.className, text: b.text }),
              h('span', { className: 'text-mono', text: String(count) }),
            ]),
          ];
        }),
        h('span', {
          className: `step-insp-tag step-insp-turn-state${isLive ? ' is-accent' : ''}`,
          text: isLive ? t('steps.inspTurnRunning') : t('live.done'),
        }),
      ]);
    }
  }

  function refreshLocale() {
    patchAttr(el, 'aria-label', t('steps.inspAria'));
    patchText(timingSec.titleEl, t('steps.inspTiming'));
    patchText(tokenSec.titleEl, t('steps.inspTokens'));
    patchText(costSec.titleEl, t('steps.metricCost'));
    patchText(eventsTitleEl, t('steps.inspEvents'));
    patchText(kpiTtftLabel, t('steps.metricTtft'));
    patchText(kpiThinkLabel, t('steps.inspThinkTime'));
    patchText(kpiSpeedLabel, t('stepCol.tps.th'));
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
    refs: { prevBtn, nextBtn, noEl, tagsEl, bodyEl, emptyEl, contentEl },
  };
}

