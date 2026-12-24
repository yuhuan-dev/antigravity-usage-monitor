/**
 * @fileoverview 总汇总宽屏右栏的两张卡：会话汇总（步数、总 Token、费用、平均速度、首字均值、缓存命中）
 * 和按异常种类列出的异常卡。窄屏和 VS Code 面板里两张卡由 CSS 隐藏，异常仍用模型总览上方的异常条。
 */

import { applyStageColorVars, h, patchAttr, patchText } from '../../core/domPatch.js';
import {
  formatCachePct,
  formatMetric,
  formatSpeedMetric,
  formatTokens,
  formatUsd,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { formatAnomalyKindLabel, formatAnomalyTagText } from '../../domain/stepDiagnostics.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

function nonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isDangerKind(kind) {
  return kind === 'rate_limit' || kind === 'auth_or_model';
}

/**
 * 会话级汇总：压缩步和失败步不计入速度、首字；速度按输出 Token 加权（总 Token / 总耗时）。
 * @param {Array<object>} steps 当前代理范围内的步骤
 */
export function summarizeSessionSteps(steps) {
  let total = 0;
  let valid = 0;
  let outTokens = 0;
  let outSeconds = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let inputTokens = 0;
  let cacheTokens = 0;
  for (const st of Array.isArray(steps) ? steps : []) {
    if (!st) continue;
    total += 1;
    inputTokens += nonNeg(st.inputTokens);
    cacheTokens += nonNeg(st.cacheReadTokens);
    if (st.isCompactionStep || st.isFailedAttemptStep) continue;
    valid += 1;
    const tps = Number(st.tokPerSec);
    const weight = nonNeg(st.outputTokens);
    if (tps > 0 && weight > 0) {
      outTokens += weight;
      outSeconds += weight / tps;
    }
    const ttft = Number(st.ttftSec);
    if (st.ttftSec != null && Number.isFinite(ttft) && ttft >= 0) {
      ttftSum += ttft;
      ttftCount += 1;
    }
  }
  const promptTokens = inputTokens + cacheTokens;
  return {
    steps: total,
    validSteps: valid,
    avgTokPerSec: outSeconds > 0 ? outTokens / outSeconds : null,
    avgTtftSec: ttftCount > 0 ? ttftSum / ttftCount : null,
    cacheHitPct: promptTokens > 0 ? (cacheTokens / promptTokens) * 100 : null,
    promptTokens,
  };
}

/**
 * 会话均速与模型总览同口径：只有一个模型时直接用它的均速；多个模型按输出 Token 加权合并。
 * 模型都没有均速时返回 null，由调用方退回按步骤估算的值。
 */
export function combineModelSpeeds(models) {
  const rated = (Array.isArray(models) ? models : []).filter((m) => Number(m?.avgTokPerSec) > 0);
  if (rated.length === 0) return null;
  if (rated.length === 1) return Number(rated[0].avgTokPerSec);
  let tokens = 0;
  let seconds = 0;
  for (const m of rated) {
    const w = nonNeg(m.thinkingTokens) + nonNeg(m.responseTokens) || nonNeg(m.calls);
    if (!(w > 0)) continue;
    tokens += w;
    seconds += w / Number(m.avgTokPerSec);
  }
  return seconds > 0 ? tokens / seconds : null;
}

/** 每种异常最近一次出现在哪一步（steps 需按时间正序） */
export function findLatestStepByAnomalyKind(steps) {
  const latest = new Map();
  for (const st of Array.isArray(steps) ? steps : []) {
    const a = st?.anomaly;
    if (!a || !(Number(a.count) > 0)) continue;
    const kinds = Object.entries(a.kinds || {})
      .filter(([, n]) => Number(n) > 0)
      .map(([k]) => k);
    for (const kind of kinds.length > 0 ? kinds : [a.primaryKind || 'error']) {
      latest.set(kind, st);
    }
  }
  return latest;
}

const SUM_STATS = [
  { key: 'steps', label: 'steps.sumSteps' },
  { key: 'tokens', label: 'steps.sumTokens' },
  { key: 'cost', label: 'steps.metricCost' },
  { key: 'speed', label: 'steps.sumSpeed' },
  { key: 'ttft', label: 'steps.sumTtft' },
  { key: 'cache', label: 'steps.sumCache' },
];

export function createSessionSumsCard() {
  const stats = new Map();
  const cells = SUM_STATS.map(({ key, label }) => {
    const labelEl = h('div', { className: 'sstep-sum-label', text: t(label) });
    const valueEl = h('strong', { className: 'sstep-sum-value text-mono' });
    const unitEl = h('small', { className: 'sstep-sum-unit' });
    stats.set(key, { label, labelEl, valueEl, unitEl });
    return h('div', { className: 'sstep-sum' }, [
      labelEl,
      h('div', { className: 'sstep-sum-line' }, [valueEl, unitEl]),
    ]);
  });
  const el = h('section', { className: 'sstep-sums-card', 'aria-label': t('steps.sumAria') }, cells);

  function setStat(key, value, unit = '', stage = null) {
    const s = stats.get(key);
    patchText(s.valueEl, value);
    patchText(s.unitEl, unit);
    patchAttr(s.unitEl, 'hidden', !unit);
    patchAttr(s.valueEl, 'class', `sstep-sum-value text-mono ${stage?.toneClass || ''}`.trim());
    applyStageColorVars(s.valueEl, stage?.customHex);
  }

  /**
   * @param {ReturnType<typeof summarizeSessionSteps>} summary
   * @param {{ totalTokens: number, costUsd: number|null, avgTokPerSec?: number|null, displaySettings?: object }} totals
   *   总 Token、费用、均速与模型总览同口径
   */
  function render(
    summary,
    { totalTokens = 0, costUsd = null, avgTokPerSec = null, displaySettings = {} } = {}
  ) {
    setStat(
      'steps',
      String(summary.steps),
      summary.validSteps !== summary.steps ? t('steps.sumValid', { n: summary.validSteps }) : ''
    );
    setStat('tokens', formatTokens(totalTokens));
    setStat(
      'cost',
      formatUsd(costUsd, { precise: Number(costUsd) > 0 && Number(costUsd) < 0.1 })
    );
    const speed = avgTokPerSec ?? summary.avgTokPerSec;
    setStat(
      'speed',
      formatSpeedMetric(speed, ''),
      speed != null ? 'tok/s' : '',
      speed != null ? resolveMetricStageStyle('speed', speed, displaySettings) : null
    );
    const ttft = summary.avgTtftSec;
    setStat('ttft', formatMetric(ttft ?? NaN), ttft != null ? 's' : '');
    const cache = summary.cacheHitPct;
    setStat(
      'cache',
      formatCachePct(cache),
      '',
      cache != null
        ? resolveMetricStageStyle('cache', cache, displaySettings, { promptTokens: summary.promptTokens })
        : null
    );
  }

  function refreshLocale() {
    for (const s of stats.values()) patchText(s.labelEl, t(s.label));
    patchAttr(el, 'aria-label', t('steps.sumAria'));
  }

  return { el, render, refreshLocale };
}

export function createSessionAnomalyCard({ onPickKind } = {}) {
  const titleEl = h('span', { className: 'sstep-card-title', text: t('steps.anomTitle') });
  const helpEl = h('span', { className: 'sstep-help', title: t('steps.anomHelp') }, [
    createSvgIcon('help-circle', { size: 13 }),
  ]);
  const metaEl = h('span', { className: 'cons-badge text-mono' });
  const listEl = h('div', { className: 'sstep-anom-list' });
  const el = h('section', { className: 'sstep-card sstep-anom-card', hidden: true }, [
    h('div', { className: 'sstep-card-head' }, [
      h('div', { className: 'sstep-card-title-group' }, [titleEl, helpEl]),
      metaEl,
    ]),
    listEl,
  ]);
  let lastSig = '';

  /**
   * @param {Array<[string, number]>} kinds 按次数降序的 [种类, 次数]
   * @param {{ count: number, steps: number, latestByKind: Map<string, object>, locale?: string }} info
   */
  function render(kinds, { count = 0, steps = 0, latestByKind = new Map(), locale = '' } = {}) {
    const has = kinds.length > 0;
    patchAttr(el, 'hidden', !has);
    if (!has) {
      lastSig = '';
      return;
    }
    const sig = `${locale}:${count}:${steps}:${kinds
      .map(([k, n]) => `${k}=${n}@${latestByKind.get(k)?.stepIndex ?? ''}`)
      .join(',')}`;
    if (sig === lastSig) return;
    lastSig = sig;
    patchText(metaEl, t('steps.anomMeta', { count, steps }));
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    for (const [kind, n] of kinds) {
      const latest = latestByKind.get(kind);
      const refText = latest?.stepIndex != null ? `#${latest.stepIndex}` : '';
      listEl.appendChild(
        h(
          'button',
          {
            type: 'button',
            className: 'sstep-anom-row',
            title: t('steps.anomalyModelClickHint'),
            onClick: () => onPickKind?.(kind),
          },
          [
            h('span', {
              className: `step-anomaly-tag smodel-anomaly-tag text-mono${isDangerKind(kind) ? ' is-danger' : ''}`,
              text: formatAnomalyTagText(kind, n),
            }),
            h('span', { className: 'sstep-anom-kind', text: formatAnomalyKindLabel(kind) }),
            h('span', {
              className: 'sstep-anom-ref text-mono',
              text: refText,
              ...(refText ? { title: t('steps.anomLatest', { n: latest.stepIndex }) } : {}),
            }),
            createSvgIcon('chevron-right', { size: 14 }),
          ]
        )
      );
    }
  }

  function refreshLocale() {
    patchText(titleEl, t('steps.anomTitle'));
    patchAttr(helpEl, 'title', t('steps.anomHelp'));
    lastSig = '';
  }

  return { el, render, refreshLocale, refs: { listEl, metaEl } };
}
