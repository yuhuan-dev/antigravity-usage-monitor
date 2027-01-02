/**
 * @fileoverview 总汇总宽屏右栏的两张卡：会话汇总（步数、总 Token、费用、平均速度、首字均值、缓存命中）
 * 和按异常种类列出的异常/缓存未命中归因卡。仅在独立窗口宽屏（≥1200px）挂为 `.steps-view-root` 兄弟节点展示。
 */

import { applyStageColorVars, h, patchAttr, patchText } from '../../core/domPatch.js';
import {
  formatCachePct,
  formatMetric,
  formatSecondaryCostApprox,
  formatSpeedMetric,
  formatTokens,
  formatUsd,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import {
  formatAnomalyKindLabel,
  formatAnomalyTagText,
  hasStepCacheDiagnosis,
} from '../../domain/stepDiagnostics.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

/** 与 `backend/metrics/measurement.mjs` 保持一致的均速最低有效输出门槛 */
export const MIN_MEAN_OUTPUT_TOKENS = 50;

function nonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isDangerKind(kind) {
  return kind === 'rate_limit' || kind === 'auth_or_model';
}

/**
 * 会话级汇总兜底计算（严格遵循 Pitfall #20）：
 * - 压缩步、图像生成步与失败尝试步不计入均速和首字；
 * - 均速按输出 Token 加权（总输出 Token / 总有效耗时），排除 `< 50` Token 短回复及 `speedSampleEligible === false`；
 * - 首字延迟均值不受 50 Token 门槛限制。
 *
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
    if (st.isCompactionStep || st.isFailedAttemptStep || st.isImageGenStep) continue;
    valid += 1;
    const tps = Number(st.tokPerSec);
    const weight = nonNeg(st.outputTokens);
    if (
      st.speedSampleEligible !== false &&
      Number.isFinite(tps) &&
      tps > 0 &&
      weight >= MIN_MEAN_OUTPUT_TOKENS
    ) {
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
 * 会话均速与后端/模型总览同口径：
 * 1. 优先复用模型数组中的精确 `speedSummary.tokens / speedSummary.seconds` 累加器；
 * 2. 若全部或单模型缺 `speedSummary`，回退至 `activeModelSource.speedSummary`；
 * 3. 再退回单模型 `avgTokPerSec` 或按输出 Token 加权合并；无均速样本时返回 null。
 */
export function combineModelSpeeds(models, activeModelSource = null) {
  const list = Array.isArray(models) ? models : [];
  const rated = list.filter((m) => Number(m?.avgTokPerSec) > 0 || Number(m?.speedSummary?.seconds) > 0);

  let exactTokens = 0;
  let exactSeconds = 0;
  let allRatedHaveExact = rated.length > 0;
  for (const m of rated) {
    const sec = Number(m?.speedSummary?.seconds);
    const tok = Number(m?.speedSummary?.tokens);
    if (Number.isFinite(sec) && sec > 0 && Number.isFinite(tok) && tok >= 0) {
      exactTokens += tok;
      exactSeconds += sec;
    } else {
      allRatedHaveExact = false;
    }
  }
  if (allRatedHaveExact && exactSeconds > 0) {
    return exactTokens / exactSeconds;
  }

  const srcSec = Number(activeModelSource?.speedSummary?.seconds);
  const srcTok = Number(activeModelSource?.speedSummary?.tokens);
  if (Number.isFinite(srcSec) && srcSec > 0 && Number.isFinite(srcTok) && srcTok >= 0) {
    return srcTok / srcSec;
  }
  if (rated.length === 0) {
    const srcAvg = Number(activeModelSource?.avgTokPerSec);
    return Number.isFinite(srcAvg) && srcAvg > 0 ? srcAvg : null;
  }
  if (rated.length === 1 && Number(rated[0].avgTokPerSec) > 0) {
    return Number(rated[0].avgTokPerSec);
  }
  let tokens = 0;
  let seconds = 0;
  for (const m of rated) {
    const avg = Number(m?.avgTokPerSec);
    if (!(avg > 0)) continue;
    const w =
      nonNeg(m.outputTokens) ||
      nonNeg(m.thinkingTokens) + nonNeg(m.responseTokens) ||
      nonNeg(m.calls);
    if (!(w > 0)) continue;
    tokens += w;
    seconds += w / avg;
  }
  return seconds > 0 ? tokens / seconds : null;
}

/**
 * 按 `ttftSampleCount` 加权合并模型总览的 `avgTtftSec`（若缺失则回退至 `activeModelSource.ttftSummary`）。
 */
export function combineModelTtft(models, activeModelSource = null) {
  const list = Array.isArray(models) ? models : [];
  let weightedSum = 0;
  let totalWeight = 0;
  let hasExplicitSampleCount = false;
  for (const m of list) {
    if (!m || m.avgTtftSec == null) continue;
    const avg = Number(m.avgTtftSec);
    if (!Number.isFinite(avg) || avg < 0) continue;
    const sampleCnt = nonNeg(m.ttftSampleCount);
    if (sampleCnt > 0) hasExplicitSampleCount = true;
    const weight = sampleCnt > 0 ? sampleCnt : nonNeg(m.calls) || 1;
    weightedSum += avg * weight;
    totalWeight += weight;
  }
  if (hasExplicitSampleCount && totalWeight > 0) {
    return weightedSum / totalWeight;
  }
  const srcCount = nonNeg(activeModelSource?.ttftSummary?.sampleCount);
  const srcAvg = Number(activeModelSource?.ttftSummary?.avgSec);
  if (srcCount > 0 && Number.isFinite(srcAvg) && srcAvg >= 0) {
    return srcAvg;
  }
  return totalWeight > 0 ? weightedSum / totalWeight : null;
}

/** 每种异常及缓存未命中最近一次出现在哪一步（steps 需按时间正序） */
export function findLatestStepByAnomalyKind(steps) {
  const latest = new Map();
  for (const st of Array.isArray(steps) ? steps : []) {
    if (!st) continue;
    const a = st.anomaly;
    if (a && Number(a.count) > 0) {
      const kinds = Object.entries(a.kinds || {})
        .filter(([, n]) => Number(n) > 0)
        .map(([k]) => k);
      for (const kind of kinds.length > 0 ? kinds : [a.primaryKind || 'error']) {
        latest.set(kind, st);
      }
    }
    if (hasStepCacheDiagnosis(st)) {
      latest.set('cache_miss', st);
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
  let lastStepsTotal = 0;
  let lastStepsValid = 0;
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

  function setStat(key, value, unit = '', stage = null, title = null) {
    const s = stats.get(key);
    patchText(s.valueEl, value);
    patchText(s.unitEl, unit);
    patchAttr(s.unitEl, 'hidden', !unit);
    patchAttr(s.valueEl, 'class', `sstep-sum-value text-mono ${stage?.toneClass || ''}`.trim());
    patchAttr(s.valueEl, 'title', title || null);
    applyStageColorVars(s.valueEl, stage?.customHex);
  }

  /**
   * @param {ReturnType<typeof summarizeSessionSteps>} summary
   * @param {{
   *   totalTokens?: number,
   *   costUsd?: number|null,
   *   avgTokPerSec?: number|null,
   *   avgTtftSec?: number|null,
   *   displaySettings?: object,
   *   currencyOpts?: object|null,
   * }} totals
   */
  function render(
    summary,
    {
      totalTokens = 0,
      costUsd = null,
      avgTokPerSec = null,
      avgTtftSec = null,
      displaySettings = {},
      currencyOpts = null,
    } = {}
  ) {
    lastStepsTotal = Number(summary?.steps || 0);
    lastStepsValid = Number(summary?.validSteps || 0);
    setStat(
      'steps',
      String(lastStepsTotal),
      lastStepsValid !== lastStepsTotal ? t('steps.sumValid', { n: lastStepsValid }) : ''
    );
    setStat('tokens', formatTokens(totalTokens));
    const costTitle =
      costUsd != null && currencyOpts ? formatSecondaryCostApprox(costUsd, currencyOpts) || null : null;
    setStat(
      'cost',
      formatUsd(costUsd, { precise: Number(costUsd) > 0 && Number(costUsd) < 0.1 }),
      '',
      null,
      costTitle
    );
    const speed = avgTokPerSec ?? summary?.avgTokPerSec ?? null;
    setStat(
      'speed',
      formatSpeedMetric(speed, ''),
      speed != null ? 'tok/s' : '',
      speed != null ? resolveMetricStageStyle('speed', speed, displaySettings) : null
    );
    const ttft = avgTtftSec ?? summary?.avgTtftSec ?? null;
    setStat('ttft', formatMetric(ttft ?? NaN), ttft != null ? 's' : '');
    const cache = summary?.cacheHitPct ?? null;
    setStat(
      'cache',
      formatCachePct(cache),
      '',
      cache != null
        ? resolveMetricStageStyle('cache', cache, displaySettings, {
            promptTokens: summary?.promptTokens,
          })
        : null
    );
  }

  function refreshLocale() {
    for (const s of stats.values()) patchText(s.labelEl, t(s.label));
    const stepsStat = stats.get('steps');
    if (stepsStat) {
      const unitText =
        lastStepsValid !== lastStepsTotal ? t('steps.sumValid', { n: lastStepsValid }) : '';
      patchText(stepsStat.unitEl, unitText);
      patchAttr(stepsStat.unitEl, 'hidden', !unitText);
    }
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
  const el = h('section', { className: 'sstep-anom-card', hidden: true }, [
    h('div', { className: 'panel-header sstep-anom-head' }, [
      h('div', { className: 'sstep-card-title-group' }, [titleEl, helpEl]),
      metaEl,
    ]),
    listEl,
  ]);
  let lastSig = '';

  /**
   * @param {Array<[string, number]>} kinds 按次数降序的 [种类, 次数]（可包含 `'cache_miss'`）
   * @param {{ count?: number, steps?: number, latestByKind?: Map<string, object>, locale?: string }} info
   */
  function render(kinds, { count = 0, steps = 0, latestByKind = new Map(), locale = '' } = {}) {
    const safeKinds = Array.isArray(kinds) ? kinds.filter(([, n]) => Number(n) > 0) : [];
    const has = safeKinds.length > 0;
    patchAttr(el, 'hidden', !has);
    if (!has) {
      lastSig = '';
      return;
    }
    const sig = `${locale}:${count}:${steps}:${safeKinds
      .map(([k, n]) => `${k}=${n}@${latestByKind.get(k)?.stepIndex ?? ''}`)
      .join(',')}`;
    if (sig === lastSig) return;
    lastSig = sig;
    patchText(metaEl, t('steps.anomMeta', { count, steps }));
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    for (const [kind, n] of safeKinds) {
      const latest = latestByKind.get(kind);
      const refText = latest?.stepIndex != null ? `#${latest.stepIndex}` : '';
      const tagClass = `step-anomaly-tag sstep-anom-tag text-mono${isDangerKind(kind) ? ' is-danger' : ''}${kind === 'cache_miss' ? ' is-cache-miss' : ''}`;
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
              className: tagClass,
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
