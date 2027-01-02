/**
 * @fileoverview 实时监控「用量概览」模块 (`UsageSummaryWidget.js`)。
 * 展示当前用量时间范围（默认今天，跟随用量统计页的选择）的总 Token、预估费用、缓存命中率、
 * 新输入 / 缓存读取 / 输出比例条和趋势面积图。数据直接取自 `telemetry.consumption`，不额外请求。
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import {
  formatFxRateCaption,
  formatPctNumber,
  formatQuotaPoolLabel,
  formatSecondaryCostApprox,
  formatTokensPrecise,
  formatUsd,
  getEffectiveTokenUnitSig,
} from '../../core/formatters.js';
import { normalizeDisplayCurrency } from '../../../shared/currency-catalog.mjs';
import { scaleBucketsExact } from '../../../shared/telemetry-display-rules.mjs';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { createTrendAreaChart } from '../charts/TrendAreaChart.js';
import { createFourSegmentBar } from '../ui/FourSegmentBar.js';

const EMPTY_SERIES = Object.freeze([]);

const RANGE_LABEL_KEYS = Object.freeze({
  cycle: 'cons.rangeCycle',
  today: 'cons.rangeToday',
  '24h': 'cons.range24h',
  '7d': 'cons.range7d',
  '14d': 'cons.range14d',
  '30d': 'cons.range30d',
  all: 'cons.rangeAll',
  custom: 'cons.rangeCustom',
});

function resolveRangeLabel(selectedRange, weeklyLimitMode) {
  const key = String(selectedRange?.key || 'today');
  if (key === 'cycle') {
    // 与用量统计页一致：拿不到官方周限重置时间或用自定义周限时显示「本周」，并带上所选额度池
    const isWeek =
      Boolean(selectedRange?.isFallbackWeek) ||
      weeklyLimitMode === 'custom_tokens' ||
      weeklyLimitMode === 'custom_cost';
    const base = isWeek ? t('cons.cycleFallbackWeek') : t('cons.currentCycle');
    const pool = selectedRange?.pool;
    return pool && pool !== 'all'
      ? `${base} · ${formatQuotaPoolLabel(selectedRange.poolLabel || pool)}`
      : base;
  }
  const labelKey = RANGE_LABEL_KEYS[key];
  return labelKey ? t(labelKey) : String(selectedRange?.label || '');
}

const n = (v) => Number(v || 0);

function buildRangeSig(selectedRange) {
  return [
    selectedRange?.key || '',
    selectedRange?.pool || '',
    n(selectedRange?.startMs),
    n(selectedRange?.endMs),
  ].join(':');
}

// 同一份快照里不同时间范围的 revision 相同，所以签名要带上范围、单位制与浮层/轴标签读取的分桶字段
function buildTrendSig(rangeSig, revision, locale, unitSig, series) {
  const slotsSig = series
    .map((s) =>
      [
        s?.granularity || '',
        n(s?.stepMinutes),
        s?.label || '',
        s?.fullLabel || '',
        n(s?.startMs),
        n(s?.endMs),
        n(s?.tokens),
        n(s?.inputTokens),
        n(s?.cacheReadTokens),
        n(s?.outputTokens),
        n(s?.responseTokens),
        n(s?.thinkingTokens),
        n(s?.costUsd),
        n(s?.calls),
        n(s?.unpricedCalls),
        Array.isArray(s?.models) ? s.models.length : 0,
      ].join(':')
    )
    .join(',');
  return `${rangeSig}|${revision}|${locale}|${unitSig}|${series.length}|${slotsSig}`;
}

export const UsageSummaryWidget = defineComponent({
  name: 'UsageSummaryWidget',
  setup({ props, onCleanup }) {
    const preview = Boolean(props?.preview);
    const previewEditable = Boolean(props?.previewEditable);

    const titleTextEl = h('span', { text: t('module.usage_summary') });
    const rangeBadgeEl = h('span', { className: 'cons-badge', text: t('cons.rangeToday') });

    const totalLabelEl = h('span', { className: 'usage-summary-label', text: t('cons.totalTokens') });
    const totalValueEl = h('strong', { className: 'usage-summary-value text-mono', text: '0' });
    const totalSubEl = h('span', {
      className: 'usage-summary-sub text-mono',
      text: t('cons.callsCount', { calls: 0 }),
    });

    const costLabelEl = h('span', { className: 'usage-summary-label', text: t('cons.estCost') });
    const costValueEl = h('strong', { className: 'usage-summary-value is-cost text-mono', text: '$0.00' });
    const costSubEl = h('span', { className: 'usage-summary-sub text-mono', hidden: true });

    const cacheLabelEl = h('span', { className: 'usage-summary-label', text: t('cons.cacheHitRate') });
    const cacheValueEl = h('strong', { className: 'usage-summary-value is-cache text-mono', text: '0%' });
    const cacheSubEl = h('span', {
      className: 'usage-summary-sub text-mono',
      text: t('cons.cacheHitTokens', { tokens: 0 }),
    });

    const statCol = (labelEl, valueEl, subEl) =>
      h('div', { className: 'usage-summary-stat' }, [
        labelEl,
        h('div', { className: 'usage-summary-baseline' }, [valueEl, subEl]),
      ]);

    const segBar = createFourSegmentBar();
    const inputLabelEl = h('span', { text: t('cons.newInput') });
    const cacheReadLabelEl = h('span', { text: t('cons.cacheRead') });
    const outputLabelEl = h('span', { text: t('cons.outputUsage') });
    const inputPctEl = h('b', { className: 'text-mono', text: '0%' });
    const cachePctEl = h('b', { className: 'text-mono', text: '0%' });
    const outputPctEl = h('b', { className: 'text-mono', text: '0%' });
    const legendItem = (swatchClass, labelEl, pctEl) =>
      h('span', { className: 'usage-summary-legend-item' }, [
        h('span', { className: `dot-swatch ${swatchClass}`, 'aria-hidden': 'true' }),
        labelEl,
        pctEl,
      ]);

    const trendChart = createTrendAreaChart({ previewEditable });

    const el = h(
      'section',
      {
        className: preview ? 'panel usage-summary-panel is-preview' : 'panel usage-summary-panel',
      },
      [
        h('div', { className: 'panel-header' }, [
          h('span', { className: 'panel-title' }, [
            createSvgIcon('chart-bar', { size: 13 }),
            titleTextEl,
            rangeBadgeEl,
          ]),
        ]),
        h('div', { className: 'usage-summary-top' }, [
          h('div', { className: 'usage-summary-stats' }, [
            statCol(totalLabelEl, totalValueEl, totalSubEl),
            statCol(costLabelEl, costValueEl, costSubEl),
            statCol(cacheLabelEl, cacheValueEl, cacheSubEl),
          ]),
          h('div', { className: 'usage-summary-mix' }, [
            segBar.el,
            h('div', { className: 'usage-summary-legend' }, [
              legendItem('seg-input', inputLabelEl, inputPctEl),
              legendItem('seg-cached', cacheReadLabelEl, cachePctEl),
              legendItem('seg-output', outputLabelEl, outputPctEl),
            ]),
          ]),
        ]),
        trendChart.el,
      ]
    );

    let lastSeriesRef = null;
    let lastRangeSig = '';
    let lastRevision = -1;
    let lastLocale = '';
    let lastUnitSig = '';
    let lastTrendSig = '';

    function update({ data } = {}) {
      const cons = data?.consumption || null;
      const acct = cons?.account || {};
      const locale = getEffectiveLocale();

      patchText(titleTextEl, t('module.usage_summary'));
      patchText(
        rangeBadgeEl,
        resolveRangeLabel(cons?.selectedRange, data?.settings?.weeklyLimitMode)
      );
      patchText(totalLabelEl, t('cons.totalTokens'));
      patchText(costLabelEl, t('cons.estCost'));
      patchText(cacheLabelEl, t('cons.cacheHitRate'));
      patchText(inputLabelEl, t('cons.newInput'));
      patchText(cacheReadLabelEl, t('cons.cacheRead'));
      patchText(outputLabelEl, t('cons.outputUsage'));

      const totalTokens = Number(acct.totalTokens || 0);
      const inputTokens = Number(acct.inputTokens || 0);
      const cacheTokens = Number(acct.cacheReadTokens || 0);
      // 比例条和图例共用「新输入 / 缓存读取 / 输出」三个桶；没有 outputTokens 时用回答 + 思考补上
      const outputTokens =
        Number(acct.outputTokens || 0) ||
        Number(acct.responseTokens || 0) + Number(acct.thinkingTokens || 0);
      const costUsd = Number(acct.costUsd || 0);

      patchText(totalValueEl, formatTokensPrecise(totalTokens));
      patchText(totalSubEl, t('cons.callsCount', { calls: acct.calls || 0 }));

      patchText(costValueEl, formatUsd(costUsd));
      const fxOpts = {
        displayCurrency: normalizeDisplayCurrency(data?.settings?.displayCurrency),
        locale,
        fxStatus: data?.fxStatus || null,
      };
      const secondaryCost = formatSecondaryCostApprox(costUsd, fxOpts);
      patchText(costSubEl, secondaryCost);
      patchAttr(costSubEl, 'hidden', !secondaryCost);
      patchAttr(costSubEl, 'title', secondaryCost ? formatFxRateCaption(fxOpts) : null);

      patchText(cacheValueEl, formatPctNumber(acct.cacheHitPct ?? 0, { withSymbol: true }));
      patchText(cacheSubEl, t('cons.cacheHitTokens', { tokens: formatTokensPrecise(cacheTokens) }));

      let inPct = 0;
      let cachePct = 0;
      let outPct = 0;
      if (totalTokens > 0) {
        const scaled = scaleBucketsExact(
          { in: inputTokens, cache: cacheTokens, out: outputTokens },
          ['in', 'cache', 'out'],
          1000
        );
        inPct = +(scaled.in / 10).toFixed(1);
        cachePct = +(scaled.cache / 10).toFixed(1);
        outPct = +(scaled.out / 10).toFixed(1);
      }
      patchText(inputPctEl, `${inPct}%`);
      patchText(cachePctEl, `${cachePct}%`);
      patchText(outputPctEl, `${outPct}%`);
      segBar.update({
        inputTokens,
        cacheReadTokens: cacheTokens,
        responseTokens: outputTokens,
        thinkingTokens: 0,
      });

      const series = Array.isArray(cons?.trendSeries) ? cons.trendSeries : EMPTY_SERIES;
      const rangeSig = buildRangeSig(cons?.selectedRange);
      const revision = Number(cons?.revision || 0);
      const unitSig = getEffectiveTokenUnitSig(locale);

      // O(1) 引用快路径：2s 轮询未改变趋势分桶数组、范围、修订号、语言或单位制时跳过 O(N) 签名构造
      if (
        series === lastSeriesRef &&
        rangeSig === lastRangeSig &&
        revision === lastRevision &&
        locale === lastLocale &&
        unitSig === lastUnitSig
      ) {
        return;
      }

      const trendSig = buildTrendSig(rangeSig, revision, locale, unitSig, series);
      lastSeriesRef = series;
      lastRangeSig = rangeSig;
      lastRevision = revision;
      lastLocale = locale;
      lastUnitSig = unitSig;

      if (trendSig !== lastTrendSig) {
        lastTrendSig = trendSig;
        trendChart.update(series, { forceLine: true });
      }
    }

    onCleanup(() => {
      trendChart.destroy();
    });

    return {
      el,
      refs: { update, trendChart },
    };
  },
});
