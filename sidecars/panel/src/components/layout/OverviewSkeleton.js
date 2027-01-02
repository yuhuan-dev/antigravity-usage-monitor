/** @fileoverview 实时监控首次加载或切换端点、尚无遥测数据时的骨架屏（V4）。 */

import { h, patchAttr } from '../../core/domPatch.js';
import { i18nStore, t } from '../../i18n/index.js';

export function OverviewSkeleton() {
  const placeholder = (kind) => h('i', { className: `skel skel-${kind}` });
  const metricCards = Array.from({ length: 4 }, () =>
    h('div', { className: 'overview-skeleton-card' }, [
      placeholder('label'),
      placeholder('value'),
      placeholder('sub'),
    ])
  );
  const legendLines = Array.from({ length: 6 }, () => placeholder('line'));
  const rows = Array.from({ length: 4 }, () =>
    h('div', { className: 'overview-skeleton-row' }, [
      placeholder('chip'),
      placeholder('line'),
      placeholder('end'),
    ])
  );
  const el = h(
    'div',
    {
      className: 'overview-skeleton',
      role: 'status',
      'aria-busy': 'true',
      'aria-label': t('overview.loadingAria'),
    },
    [
      h('div', { className: 'overview-skeleton-metrics', 'aria-hidden': 'true' }, metricCards),
      h('div', { className: 'overview-skeleton-card is-ctx', 'aria-hidden': 'true' }, [
        placeholder('title'),
        placeholder('bar'),
        h('div', { className: 'overview-skeleton-legend' }, legendLines),
      ]),
      h('div', { className: 'overview-skeleton-card is-rows', 'aria-hidden': 'true' }, [
        placeholder('title'),
        ...rows,
      ]),
    ]
  );

  const destroy = i18nStore.subscribe(
    (st) => st.locale,
    () => {
      patchAttr(el, 'aria-label', t('overview.loadingAria'));
    }
  );
  return { el, destroy };
}
