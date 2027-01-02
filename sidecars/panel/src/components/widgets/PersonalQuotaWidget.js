/**
 * @fileoverview Standalone Personal Quota Management Widget (`PersonalQuotaWidget.js`).
 * Renders per-pool, per-window personal and other-member family quota budgets
 * right below `QuotaPoolsWidget` in `LiveOverviewView`, reusing the exact same
 * attribution results, reset countdowns, semantic tokens, and compact card style.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import {
  formatAlternateResetTime,
  formatCountdown,
  formatQuotaPoolLabel,
} from '../../core/formatters.js';
import { createHoverPopover } from '../ui/HoverPopover.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { resolveEffectiveModuleConfigs } from '../../../shared/settings-normalization.mjs';
import {
  evaluatePersonalQuotaPools,
  formatCleanPersonalQuotaPct,
} from '../../../shared/telemetry-display-rules.mjs';

const pqHoverMetaMap = new WeakMap();

function formatFixed1Pct(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '--';
  return `${num.toFixed(1)}%`;
}

function formatPersonalQuotaWaitingReason(reason) {
  if (reason === 'external_detect_disabled') return t('personalQuota.reasonExternalOff');
  if (reason === 'stale_data') return t('personalQuota.reasonStale');
  if (reason === 'scan_incomplete') return t('personalQuota.reasonScanIncomplete');
  if (reason === 'pending_drop') return t('personalQuota.reasonPendingDrop');
  if (reason === 'attribution_unstable') return t('personalQuota.reasonUnstable');
  if (reason === 'uncalibrated') return t('personalQuota.reasonUncalibrated');
  return t('personalQuota.reasonNoData');
}

function createMemberMeterRow(roleKind) {
  const nameEl = h('span', { className: 'pq-member-name' });
  const shareEl = h('span', { className: 'pq-member-share text-mono' });
  const leftEl = h('span', { className: 'pq-member-left' }, [nameEl, shareEl]);
  const progressEl = h('span', { className: 'pq-member-progress text-mono' });
  const headEl = h('div', { className: 'pq-member-head' }, [leftEl, progressEl]);
  const fillEl = h('div', { className: 'progress-fill pq-fill' });
  const trackEl = h('div', { className: 'progress-track pq-track' }, [fillEl]);
  const footEl = h('div', { className: 'pq-member-foot text-mono' });
  const rowEl = h(
    'div',
    { className: `pq-member-row is-${roleKind}`, 'data-pq-role': roleKind },
    [headEl, trackEl, footEl]
  );
  return { rowEl, nameEl, shareEl, progressEl, fillEl, trackEl, footEl };
}

function syncMemberMeterRow(refs, { label, used, share, progress, barPct, remaining, overage, tone }) {
  patchText(refs.nameEl, label);
  patchText(refs.shareEl, `${formatFixed1Pct(used)} / ${formatFixed1Pct(share)}`);
  patchText(refs.progressEl, progress === null ? '--' : formatFixed1Pct(progress));

  const toneClasses = {
    'tone-warn': tone === 'warn',
    'tone-danger': tone === 'danger',
  };
  patchClasses(refs.progressEl, toneClasses);
  patchStyleVar(refs.fillEl, '--fill-w', `${Number(barPct || 0).toFixed(2)}%`);
  patchClasses(refs.fillEl, {
    'is-active': Number(barPct || 0) > 0,
    ...toneClasses,
  });

  const isOver = Number(overage || 0) >= 0.05;
  const footText = isOver
    ? t('personalQuota.overageText', { pct: formatFixed1Pct(overage) })
    : t('personalQuota.remainingText', { pct: formatFixed1Pct(remaining) });
  patchText(refs.footEl, footText);
  patchClasses(refs.footEl, {
    'is-overage': isOver,
    'tone-warn': !isOver && tone === 'warn',
    'tone-danger': isOver || tone === 'danger',
  });
}

function createPersonalQuotaPoolRow(hoverHandlers = null) {
  const groupTitleEl = h('span', { className: 'pq-group-title' });
  const resetEl = h('span', { className: 'pq-group-reset panel-meta text-mono' });
  const groupHeadEl = h('div', { className: 'pq-group-head' }, [groupTitleEl, resetEl]);
  if (hoverHandlers) {
    resetEl.addEventListener?.('mouseenter', (ev) => hoverHandlers.onEnter?.(resetEl, ev));
    resetEl.addEventListener?.('mouseleave', () => hoverHandlers.onLeave?.(resetEl));
  }

  const waitingBadgeEl = h('span', { className: 'pq-waiting-badge' });
  const waitingSubEl = h('span', { className: 'pq-waiting-sub' });
  const waitingBoxEl = h('div', { className: 'pq-waiting-box', hidden: true }, [
    waitingBadgeEl,
    waitingSubEl,
  ]);
  waitingBoxEl.hidden = true;

  const selfRow = createMemberMeterRow('self');
  const otherRow = createMemberMeterRow('other');
  const metersWrapEl = h('div', { className: 'pq-meters-wrap' }, [selfRow.rowEl, otherRow.rowEl]);

  const el = h('div', { className: 'pq-pool-group' }, [groupHeadEl, waitingBoxEl, metersWrapEl]);

  return {
    el,
    refs: {
      el,
      groupTitleEl,
      resetEl,
      waitingBoxEl,
      waitingBadgeEl,
      waitingSubEl,
      metersWrapEl,
      selfRow,
      otherRow,
    },
  };
}

function syncPersonalQuotaPoolRow(refs, item, idx) {
  patchClasses(refs.el, {
    'pq-pool-group': true,
    'has-divider': idx > 0,
  });
  patchAttr(refs.el, 'data-pq-key', item.key);
  const poolLabel = formatQuotaPoolLabel(item.poolLabel || item.poolKey);
  const winLabel =
    item.windowKind === '5h' ? t('personalQuota.window5h') : t('personalQuota.windowWeekly');
  patchText(refs.groupTitleEl, `${poolLabel} · ${winLabel}`);

  const nowMs = item.nowMs || Date.now();
  const hasReset = Boolean(item.resetTime);
  const resetStr = hasReset
    ? formatCountdown(item.resetTime, nowMs, { format: item.quotaResetTimeFormat })
    : '';
  const altResetTip = hasReset
    ? formatAlternateResetTime(item.resetTime, item.quotaResetTimeFormat, nowMs)
    : '';
  patchAttr(refs.resetEl, 'hidden', !resetStr);
  patchText(refs.resetEl, resetStr);
  if (altResetTip) {
    pqHoverMetaMap.set(refs.resetEl, { text: altResetTip, isMono: true });
  } else {
    pqHoverMetaMap.delete(refs.resetEl);
  }

  if (item.reliability !== 'ready' || !item.metrics) {
    refs.waitingBoxEl.hidden = false;
    patchAttr(refs.waitingBoxEl, 'hidden', false);
    refs.metersWrapEl.hidden = true;
    patchAttr(refs.metersWrapEl, 'hidden', true);
    patchText(refs.waitingBadgeEl, t('personalQuota.waitingEstimate'));
    patchText(refs.waitingSubEl, formatPersonalQuotaWaitingReason(item.waitingReason));
    return;
  }

  refs.waitingBoxEl.hidden = true;
  patchAttr(refs.waitingBoxEl, 'hidden', true);
  refs.metersWrapEl.hidden = false;
  patchAttr(refs.metersWrapEl, 'hidden', false);

  const m = item.metrics;
  syncMemberMeterRow(refs.selfRow, {
    label: t('personalQuota.selfLabel'),
    used: m.selfUsed,
    share: m.personalShare,
    progress: m.selfProgress,
    barPct: m.selfBarPct,
    remaining: m.selfRemaining,
    overage: m.selfOverage,
    tone: m.selfTone,
  });

  const showOtherRow = Boolean(item.showOthers && (m.hasOtherShare || m.otherUsed >= 0.05));
  refs.otherRow.rowEl.hidden = !showOtherRow;
  patchAttr(refs.otherRow.rowEl, 'hidden', !showOtherRow);
  if (showOtherRow) {
    syncMemberMeterRow(refs.otherRow, {
      label: t('personalQuota.otherLabel'),
      used: m.otherUsed,
      share: m.otherShare,
      progress: m.otherProgress,
      barPct: m.otherBarPct,
      remaining: m.otherRemaining,
      overage: m.otherOverage,
      tone: m.otherTone,
    });
  }
}

function personalQuotaRowSig(item, idx) {
  const m = item.metrics;
  return [
    getEffectiveLocale(),
    idx,
    item.key,
    item.poolLabel,
    item.resetTime || '',
    item.quotaResetTimeFormat,
    item.minuteTick,
    item.reliability,
    item.waitingReason || '',
    item.showOthers ? 1 : 0,
    m ? m.personalShare : '',
    m ? m.otherShare : '',
    m ? m.selfUsed.toFixed(2) : '',
    m ? m.otherUsed.toFixed(2) : '',
    m ? m.selfProgress.toFixed(2) : '',
    m && m.otherProgress !== null ? m.otherProgress.toFixed(2) : 'null',
    m ? m.selfTone : '',
    m ? m.otherTone : '',
  ].join(':');
}

export const PersonalQuotaWidget = defineComponent({
  name: 'PersonalQuotaWidget',
  setup({ props, onCleanup }) {
    const widgetMode = props.mode === 'hover' ? 'hover' : 'overview';
    const preview = Boolean(props.preview);
    const onToggleCollapsed =
      typeof props.onToggleCollapsed === 'function' ? props.onToggleCollapsed : null;

    let isCollapsed = false;
    let latestData = null;
    let panelEl = null;

    const hoverPopover = createHoverPopover({
      getHostEl: () => panelEl,
      className: 'quota-hover-popover pq-hover-popover',
      onCleanup,
    });

    const showHoverForEl = (targetEl) => {
      const meta = pqHoverMetaMap.get(targetEl);
      if (!meta || !meta.text) {
        hoverPopover.hide();
        return;
      }
      hoverPopover.show({
        anchorEl: targetEl,
        contentNodes: [
          h('div', {
            className: `quota-seg-tip-line${meta.isMono ? ' text-mono' : ''}`,
            text: meta.text,
          }),
        ],
        interactive: false,
        preferAbove: true,
        align: meta.align || 'center',
        gap: 6,
      });
    };

    const rowHoverHandlers = {
      onEnter: (targetEl) => showHoverForEl(targetEl),
      onLeave: (targetEl) => {
        if (hoverPopover.getAnchorEl() === targetEl) hoverPopover.hide();
      },
    };

    const titleIconEl = createSvgIcon('shield', { size: 13 });
    const titleTextEl = h('span', { text: t('module.personal_quota') });
    const estimatedBadgeEl = h('span', {
      className: 'pq-estimated-badge',
      tabindex: '0',
      text: t('personalQuota.estimatedBadge'),
      onMouseenter: () => showHoverForEl(estimatedBadgeEl),
      onMouseleave: () => {
        if (hoverPopover.getAnchorEl() === estimatedBadgeEl) hoverPopover.hide();
      },
      onFocus: () => showHoverForEl(estimatedBadgeEl),
      onBlur: () => {
        if (hoverPopover.getAnchorEl() === estimatedBadgeEl) hoverPopover.hide();
      },
    });
    pqHoverMetaMap.set(estimatedBadgeEl, {
      text: t('personalQuota.estimatedTip'),
      align: 'left',
    });

    const shareBadgeEl = h('span', {
      className: 'panel-meta pq-share-badge text-mono',
      text: '',
    });

    const collapseIconEl = createSvgIcon('chevron-up', { size: 12 });
    const collapseBtn = h(
      'button',
      {
        type: 'button',
        className: 'pq-header-icon-btn',
        'aria-label': t('personalQuota.collapseAria'),
        'aria-expanded': 'true',
        hidden: preview,
        onClick: (ev) => {
          ev?.stopPropagation?.();
          isCollapsed = !isCollapsed;
          syncCollapseVisual();
          if (onToggleCollapsed) onToggleCollapsed(isCollapsed, latestData?.settings);
        },
      },
      [collapseIconEl]
    );

    const panelTitleEl = h('span', { className: 'panel-title pq-panel-title' }, [
      titleIconEl,
      titleTextEl,
      estimatedBadgeEl,
    ]);
    const headerRightEl = h('div', { className: 'pq-header-right' }, [
      shareBadgeEl,
      collapseBtn,
    ]);
    const panelHeaderEl = h('div', { className: 'panel-header pq-panel-header' }, [
      panelTitleEl,
      headerRightEl,
    ]);

    const groupsListEl = h('div', { className: 'pq-groups-list' });
    const emptyNoticeEl = h('div', { className: 'pq-empty-notice', hidden: true });
    emptyNoticeEl.hidden = true;
    const bodyEl = h('div', { className: 'pq-body' }, [groupsListEl, emptyNoticeEl]);

    panelEl = h('section', { className: 'panel personal-quota-panel' }, [
      panelHeaderEl,
      bodyEl,
      hoverPopover.el,
    ]);

    const createRowBound = () => createPersonalQuotaPoolRow(rowHoverHandlers);

    function syncCollapseVisual() {
      const collapsed = !preview && isCollapsed;
      bodyEl.hidden = collapsed;
      patchAttr(bodyEl, 'hidden', collapsed);
      patchClasses(panelEl, { 'is-collapsed': collapsed });
      patchSvgIcon(collapseIconEl, collapsed ? 'chevron-down' : 'chevron-up');
      const aria = collapsed ? t('personalQuota.expandAria') : t('personalQuota.collapseAria');
      patchAttr(collapseBtn, 'aria-label', aria);
      patchAttr(collapseBtn, 'title', aria);
      patchAttr(collapseBtn, 'aria-expanded', collapsed ? 'false' : 'true');
    }

    function update({ data, minuteTick } = {}) {
      latestData = data;
      const settings = data?.settings || {};
      const modCfg = resolveEffectiveModuleConfigs(widgetMode, settings).personal_quota || {};
      if (!preview) {
        isCollapsed = modCfg.collapsed === true;
      }

      patchText(titleTextEl, t('module.personal_quota'));
      patchText(estimatedBadgeEl, t('personalQuota.estimatedBadge'));
      pqHoverMetaMap.set(estimatedBadgeEl, {
        text: t('personalQuota.estimatedTip'),
        align: 'left',
      });
      patchAttr(panelHeaderEl, 'hidden', modCfg.showHeader === false);
      patchClasses(panelEl, { 'is-headerless': modCfg.showHeader === false });
      syncCollapseVisual();

      const nowMs = Date.now();
      const effTick = Number.isFinite(minuteTick) ? minuteTick : Math.floor(nowMs / 30000);
      const quotaResetTimeFormat =
        settings.quotaResetTimeFormat === 'exact' ? 'exact' : 'relative';

      const evaluated = evaluatePersonalQuotaPools(data?.quotas, settings, {
        nowMs,
        isPending: !data,
      });

      patchText(
        shareBadgeEl,
        t('personalQuota.shareBadge', {
          share: formatCleanPersonalQuotaPct(evaluated.personalShare, {
            withSymbol: true,
            maxDecimals: 2,
          }),
        })
      );

      const items = evaluated.entries.map((entry) => ({
        ...entry,
        quotaResetTimeFormat,
        minuteTick: effTick,
        nowMs,
      }));

      if (items.length === 0) {
        groupsListEl.hidden = true;
        patchAttr(groupsListEl, 'hidden', true);
        emptyNoticeEl.hidden = false;
        patchAttr(emptyNoticeEl, 'hidden', false);
        patchText(emptyNoticeEl, t('personalQuota.waitingEstimate'));
      } else {
        groupsListEl.hidden = false;
        patchAttr(groupsListEl, 'hidden', false);
        emptyNoticeEl.hidden = true;
        patchAttr(emptyNoticeEl, 'hidden', true);
      }

      patchKeyedList(groupsListEl, items, {
        keyFn: (it) => it.key,
        sigFn: personalQuotaRowSig,
        createRow: createRowBound,
        updateRow: syncPersonalQuotaPoolRow,
      });
    }

    return {
      el: panelEl,
      refs: {
        update,
        panelEl,
        bodyEl,
        groupsListEl,
        collapseBtn,
        estimatedBadgeEl,
        shareBadgeEl,
        hoverPopoverEl: hoverPopover.el,
      },
    };
  },
});
