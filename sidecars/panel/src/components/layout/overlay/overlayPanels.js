/**
 * @fileoverview Hover, multi-session and lazy App panels with owned open state.
 */

import { createDisposableScope } from '../../../core/disposableScope.js';
import { App } from '../../../App.js';
import { h, patchAttr, patchClasses, patchText } from '../../../core/domPatch.js';
import { POPOVER_WIDTH_SETTLED_EVENT } from '../../../core/geometry.js';
import { t } from '../../../i18n/index.js';
import { createSvgIcon } from '../../../icons/SvgIcon.js';
import { CustomScrollbar } from '../../ui/CustomScrollbar.js';
import { ContextWindowWidget } from '../../widgets/ContextWindowWidget.js';
import { LiveActivityWidget } from '../../widgets/LiveActivityWidget.js';
import { MetricMatrixWidget } from '../../widgets/MetricMatrixWidget.js';
import { QuotaPoolsWidget } from '../../widgets/QuotaPoolsWidget.js';
import { createDynamicWidgetHost } from '../../../registries/widgetRegistry.js';
import {
  DEFAULT_HOVER_MODULES as DEFAULT_CLIENT_HOVER_MODULES,
  normalizeCapsuleHoverMode,
  normalizeHoverInteractive,
  normalizeHoverModules as normalizeClientHoverModules,
  normalizePluginUpdateMode as normalizeClientUpdateMode,
} from '../../../../shared/settings-normalization.mjs';
import { canNavigateHostConversation } from '../../../core/hostNavigation.js';
import { extractHostRouteCascadeId } from '../../../core/hostRoute.js';
import {
  resolveHostRouteMatch,
  resolveOverlayCtxInspectorAgentId,
} from '../../../domain/telemetrySelectors.js';
import { fetchTelemetry, setOverlayStepsDemand } from '../../../store/telemetryActions.js';
import { telemetryStore } from '../../../store/telemetryState.js';
import { getViewTabs, lockDeepDeveloperMode, uiStore } from '../../../store/uiStore.js';
import {
  createHoverMotionCoordinator,
  createHoverSurfaceMotion,
  getElementCenterX,
  resolveHorizontalDirection,
} from './overlayHoverMotion.js';

const HOVER_CLOSE_GRACE_MS = 180;
const HOST_CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createOverlayPanels({ capsuleBtn, multiBtn, topbarUpdateBtn, zoneManager = null, carryOverPointer, isDisposed, positionFloatingElements, renderCapsuleTelemetry, inspectSessionInMonitor, openSessionInHost = null }) {
  const scope = createDisposableScope('OverlayPanels');
  const layoutFrames = new Set();
  let popoverOpen = false;
  let tooltipOpen = false;
  let tooltipPinned = false;
  let multiOpen = false;
  let multiPinned = false;
  let hoverLeaveTimer = null;
  let multiLeaveTimer = null;
  let activeHoverSlotKey = '';
  let activeHoverSlotEl = null;
  let highlightedSlotEl = null;
  let highlightedBtnEl = null;
  let singleSlotKind = '';
  let singleSlotWidget = null;
  let hoverCtxAgentOverride = null;
  let lastHoverCascadeId = '';

  function clearHighlightedSlot() {
    if (highlightedSlotEl) {
      patchAttr(highlightedSlotEl, 'data-slot-active', null);
      highlightedSlotEl = null;
    }
    if (highlightedBtnEl) {
      patchAttr(highlightedBtnEl, 'data-hover-active', null);
      highlightedBtnEl = null;
    }
  }

  function syncActiveSlotHighlight() {
    const nextEl =
      tooltipOpen && getEffectiveCapsuleHoverMode() === 'slot' ? activeHoverSlotEl : null;
    const ownerEntry = nextEl ? zoneManager?.getEntryForSlotEl?.(nextEl) : null;
    const nextBtn =
      nextEl && ownerEntry?.slotIndices?.length === 1 ? ownerEntry.capsuleBtn : null;
    if (highlightedSlotEl === nextEl && highlightedBtnEl === nextBtn) return;
    if (highlightedSlotEl !== nextEl) {
      if (highlightedSlotEl) {
        patchAttr(highlightedSlotEl, 'data-slot-active', null);
      }
      highlightedSlotEl = nextEl;
      if (highlightedSlotEl) {
        patchAttr(highlightedSlotEl, 'data-slot-active', '1');
      }
    }
    if (highlightedBtnEl !== nextBtn) {
      if (highlightedBtnEl) {
        patchAttr(highlightedBtnEl, 'data-hover-active', null);
      }
      highlightedBtnEl = nextBtn;
      if (highlightedBtnEl) {
        patchAttr(highlightedBtnEl, 'data-hover-active', '1');
      }
    }
  }

  function resolveHoverCtxAgentId() {
    const telemetry = telemetryStore.getState().telemetry;
    const curCascadeId = telemetry?.activeConversation?.cascadeId || '';
    if (curCascadeId !== lastHoverCascadeId) {
      lastHoverCascadeId = curCascadeId;
      hoverCtxAgentOverride = null;
    }
    if (hoverCtxAgentOverride) {
      return hoverCtxAgentOverride;
    }
    return resolveOverlayCtxInspectorAgentId(telemetry, uiStore.getState().ctxInspectorAgentId);
  }

  function handleHoverCtxAgentSelect(nextId) {
    hoverCtxAgentOverride = String(nextId || 'auto');
    if (tooltipOpen && !isDisposed()) {
      const fromRect = hoverMotion.captureRect();
      hoverMotion.morphFrom(fromRect, {
        contentEls: getHoverContentEls(),
        direction: 0,
        animateContent: false,
        onMeasureAndPosition: () => {
          renderHoverWidgets();
          positionFloatingElements();
        },
      });
    }
  }
  let hasPointerCoords = Boolean(
    carryOverPointer &&
      Number.isFinite(carryOverPointer.x) &&
      Number.isFinite(carryOverPointer.y)
  );
  let lastPointerX = hasPointerCoords ? carryOverPointer.x : -1;
  let lastPointerY = hasPointerCoords ? carryOverPointer.y : -1;
  function recordPointerCoords(e) {
    if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      hasPointerCoords = true;
    }
  }

  function getEffectiveCapsuleHoverMode() {
    return normalizeCapsuleHoverMode(telemetryStore.getState().telemetry?.settings?.capsuleHoverMode);
  }

  function isHoverInteractiveEnabled() {
    return normalizeHoverInteractive(telemetryStore.getState().telemetry?.settings?.hoverInteractive);
  }

  function resolveSlotHoverKind(slotKey) {
    if (!slotKey) return '';
    if (slotKey === 'context' || slotKey === 'cache_ttl') return 'ctx';
    if (
      slotKey === 'quota_auto' ||
      slotKey === 'gemini_5h' ||
      slotKey === 'gemini_weekly' ||
      slotKey === 'argon_weekly' ||
      slotKey === 'claude_5h' ||
      slotKey === 'claude_weekly'
    ) {
      return 'quota';
    }
    return 'metric';
  }

  function mapSlotToQuotaFamily(slotKey) {
    if (slotKey === 'gemini_5h' || slotKey === 'gemini_weekly') return 'gemini';
    if (slotKey === 'claude_5h' || slotKey === 'claude_weekly') return 'claude';
    if (slotKey === 'argon_weekly') return 'argon';
    return '';
  }

  function mapSlotToMetricKey(slotKey) {
    return slotKey === 'cost' ? 'step_cost' : slotKey;
  }

  function getManagedCapsuleButtons() {
    const btns = zoneManager?.getAllCapsuleButtons?.();
    return Array.isArray(btns) && btns.length > 0 ? btns : [capsuleBtn];
  }

  function isPointerStillInCapsule(bridgePad = 1) {
    if (!hasPointerCoords || document.hidden) {
      return false;
    }
    const btns = getManagedCapsuleButtons();
    for (const btn of btns) {
      if (!btn || btn.hasAttribute?.('hidden') || !btn.getBoundingClientRect) continue;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      let rightBound = r.right;
      if (
        btn === capsuleBtn &&
        !topbarUpdateBtn.hasAttribute('hidden') &&
        topbarUpdateBtn.getBoundingClientRect
      ) {
        const ur = topbarUpdateBtn.getBoundingClientRect();
        if (ur.width > 0 && ur.height > 0) {
          rightBound = Math.max(rightBound, ur.right);
        }
      }
      if (
        lastPointerX >= r.left - 1 &&
        lastPointerX <= rightBound + 1 &&
        lastPointerY >= r.top - bridgePad &&
        lastPointerY <= r.bottom + bridgePad
      ) {
        return true;
      }
    }
    if (!topbarUpdateBtn.hasAttribute('hidden') && topbarUpdateBtn.getBoundingClientRect) {
      const ur = topbarUpdateBtn.getBoundingClientRect();
      if (
        ur.width > 0 &&
        ur.height > 0 &&
        lastPointerX >= ur.left - 1 &&
        lastPointerX <= ur.right + 1 &&
        lastPointerY >= ur.top - bridgePad &&
        lastPointerY <= ur.bottom + bridgePad
      ) {
        return true;
      }
    }
    return false;
  }

  function isHoverBridgeHovered() {
    try {
      return Boolean(
        hoverBridgeEl && !hoverBridgeEl.hasAttribute?.('hidden') && hoverBridgeEl.matches?.(':hover')
      );
    } catch {
      return false;
    }
  }

  function isPointerInHoverZone() {
    if (isHoverBridgeHovered()) return true;
    if (isPointerStillInCapsule(tooltipOpen ? 12 : 1)) {
      return true;
    }
    if (tooltipOpen && hasPointerCoords && !document.hidden && hoverTipEl.getBoundingClientRect) {
      const hr = hoverTipEl.getBoundingClientRect();
      if (hr.width > 0 && hr.height > 0) {
        const pad = 6;
        if (
          lastPointerX >= hr.left - pad &&
          lastPointerX <= hr.right + pad &&
          lastPointerY >= hr.top - 12 &&
          lastPointerY <= hr.bottom + 12
        ) {
          return true;
        }
        // 胶囊与速览卡之间的间隙走廊（卡片在胶囊下方或上方均适用）
        for (const btn of getManagedCapsuleButtons()) {
          if (!btn || btn.hasAttribute?.('hidden') || !btn.getBoundingClientRect) continue;
          const cr = btn.getBoundingClientRect();
          if (cr.width <= 0 || cr.height <= 0) continue;
          const corridorTop = Math.min(cr.bottom, hr.bottom);
          const corridorBottom = Math.max(cr.top, hr.top);
          if (
            corridorBottom > corridorTop &&
            lastPointerX >= Math.min(cr.left, hr.left) - pad &&
            lastPointerX <= Math.max(cr.right, hr.right) + pad &&
            lastPointerY >= corridorTop - 1 &&
            lastPointerY <= corridorBottom + 1
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function isPointerInMultiZone() {
    if (isHoverBridgeHovered()) return true;
    if (!hasPointerCoords || document.hidden || multiBtn.hasAttribute('hidden')) {
      return false;
    }
    const bridgePad = multiOpen ? 12 : 1;
    const pad = 6;
    const mr = multiBtn.getBoundingClientRect ? multiBtn.getBoundingClientRect() : null;
    if (
      mr &&
      mr.width > 0 &&
      mr.height > 0 &&
      lastPointerX >= mr.left - 1 &&
      lastPointerX <= mr.right + 1 &&
      lastPointerY >= mr.top - bridgePad &&
      lastPointerY <= mr.bottom + bridgePad
    ) {
      return true;
    }
    if (multiOpen && multiPanelEl.getBoundingClientRect) {
      const pr = multiPanelEl.getBoundingClientRect();
      if (
        pr.width > 0 &&
        pr.height > 0 &&
        lastPointerX >= pr.left - pad &&
        lastPointerX <= pr.right + pad &&
        lastPointerY >= pr.top - 8 &&
        lastPointerY <= pr.bottom + 12
      ) {
        return true;
      }
      if (mr && mr.width > 0 && mr.height > 0 && pr.width > 0 && pr.height > 0) {
        const corridorTop = Math.min(mr.bottom, pr.bottom);
        const corridorBottom = Math.max(mr.top, pr.top);
        if (
          corridorBottom > corridorTop &&
          lastPointerX >= Math.min(mr.left, pr.left) - pad &&
          lastPointerX <= Math.max(mr.right, pr.right) + pad &&
          lastPointerY >= corridorTop - 1 &&
          lastPointerY <= corridorBottom + 1
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function scheduleMultiHoverClose() {
    if (multiLeaveTimer) {
      clearTimeout(multiLeaveTimer);
    }
    multiLeaveTimer = setTimeout(() => {
      multiLeaveTimer = null;
      if (isDisposed() || multiPinned || !multiOpen) return;
      let nativeHover = false;
      try {
        nativeHover = Boolean(
          multiBtn.matches?.(':hover') ||
            multiPanelEl.matches?.(':hover') ||
            isHoverBridgeHovered()
        );
      } catch {
        nativeHover = false;
      }
      if (nativeHover || isPointerInMultiZone()) {
        return;
      }
      setMultiOpen(false);
    }, HOVER_CLOSE_GRACE_MS);
  }

  // 悬停全景概览浮层（完全解耦至 widgetRegistry，由 hoverModules 动态驱动 0..4 个独立组件，零硬编码）
  const hoverUpdateVerText = h('span', { text: t('capsule.hoverNewVerGeneric') });
  const hoverUpdateHintText = h('span', {
    className: 'wm-hover-update-hint',
    text: t('capsule.hoverUpdateHintTopbarGeneric'),
  });
  const hoverUpdateBar = h(
    'div',
    {
      className: 'wm-hover-update-bar',
      hidden: true,
    },
    [
      h('span', { className: 'wm-hover-update-left' }, [
        createSvgIcon('arrow-down', { size: 11 }),
        hoverUpdateVerText,
      ]),
      hoverUpdateHintText,
    ]
  );

  const hoverWidgetsContainer = h('div', { className: 'wm-hover-widgets' });
  const singleSlotContainer = h('div', { className: 'wm-hover-widgets wm-hover-single-slot', hidden: true });
  const hoverWidgetHost = createDynamicWidgetHost({
    containerEl: hoverWidgetsContainer,
    mode: 'hover',
    hoverInteractive: true,
    isVisibleFn: () => Boolean(tooltipOpen && !isDisposed()),
    initialModuleKeys: DEFAULT_CLIENT_HOVER_MODULES,
    getCtxAgentId: resolveHoverCtxAgentId,
    setCtxAgentId: handleHoverCtxAgentSelect,
    onLayoutChange: (meta) => {
      if (tooltipOpen && !isDisposed()) {
        morphHoverLayoutChange(meta);
      }
    },
  });

  // 速览卡底部操作条：视图直达 / 跳转宿主会话 / 刷新 / 固定
  const hoverViewBtns = getViewTabs().map((tab) => {
    const labelEl = h('span', { className: 'wm-hover-action-label', text: tab.label });
    const btn = h(
      'button',
      {
        type: 'button',
        className: 'wm-hover-action wm-hover-action-view',
        'data-view': tab.value,
        title: t('capsule.hoverOpenView', { view: tab.label }),
        onClick: (e) => {
          e.stopPropagation();
          uiStore.setState({ activeView: tab.value });
          setPopoverOpen(true);
        },
      },
      [createSvgIcon(tab.icon, { size: 12 }), labelEl]
    );
    return { value: tab.value, btn, labelEl };
  });
  let hoverJumpTargetId = '';
  let hoverJumpFeedbackTimer = null;
  const hoverJumpBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-hover-action wm-hover-action-jump',
      hidden: true,
      onClick: async (e) => {
        e.stopPropagation();
        const targetId = hoverJumpTargetId;
        if (!targetId || hoverJumpBtn.classList.contains('is-busy') || !openSessionInHost) return;
        clearTimeout(hoverJumpFeedbackTimer);
        patchClasses(hoverJumpBtn, { 'is-busy': true, 'is-failed': false });
        const ok = await openSessionInHost(targetId);
        if (isDisposed()) return;
        patchClasses(hoverJumpBtn, { 'is-busy': false, 'is-failed': !ok });
        if (ok) {
          syncHoverActions();
          return;
        }
        patchAttr(hoverJumpBtn, 'title', t('multi.openInHostFailed'));
        hoverJumpFeedbackTimer = setTimeout(() => {
          hoverJumpFeedbackTimer = null;
          patchClasses(hoverJumpBtn, { 'is-failed': false });
          syncHoverActions();
        }, 2600);
      },
    },
    [createSvgIcon('open-external', { size: 12 })]
  );
  const hoverRefreshBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-hover-action wm-hover-action-refresh',
      title: t('capsule.hoverRefresh'),
      'aria-label': t('capsule.hoverRefresh'),
      onClick: async (e) => {
        e.stopPropagation();
        if (hoverRefreshBtn.classList.contains('is-busy')) return;
        patchClasses(hoverRefreshBtn, { 'is-busy': true });
        try {
          await fetchTelemetry({ force: true });
        } catch {
          // 刷新失败由遥测状态机自行呈现
        } finally {
          patchClasses(hoverRefreshBtn, { 'is-busy': false });
        }
      },
    },
    [createSvgIcon('refresh', { size: 12 })]
  );
  const hoverPinBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-hover-action wm-hover-action-pin',
      title: t('capsule.hoverPin'),
      'aria-label': t('capsule.hoverPin'),
      'aria-pressed': 'false',
      onClick: (e) => {
        e.stopPropagation();
        setTooltipPinned(!tooltipPinned);
      },
    },
    [createSvgIcon('pin', { size: 12 })]
  );
  const hoverActionsEl = h(
    'div',
    {
      className: 'wm-hover-actions',
      role: 'toolbar',
      'aria-label': t('capsule.hoverActions'),
      // 鼠标点击操作条不抢占宿主输入框焦点（键盘 Tab 聚焦不受影响）
      onMousedown: (e) => e.preventDefault(),
    },
    [
      h(
        'div',
        { className: 'wm-hover-actions-group' },
        hoverViewBtns.map((v) => v.btn)
      ),
      h('div', { className: 'wm-hover-actions-group' }, [
        hoverJumpBtn,
        hoverRefreshBtn,
        hoverPinBtn,
      ]),
    ]
  );
  function syncHoverActions() {
    const tabs = getViewTabs();
    for (const v of hoverViewBtns) {
      const label = tabs.find((tab) => tab.value === v.value)?.label || v.value;
      patchText(v.labelEl, label);
      patchAttr(v.btn, 'title', t('capsule.hoverOpenView', { view: label }));
    }
    patchAttr(hoverActionsEl, 'aria-label', t('capsule.hoverActions'));
    patchAttr(hoverRefreshBtn, 'title', t('capsule.hoverRefresh'));
    patchAttr(hoverRefreshBtn, 'aria-label', t('capsule.hoverRefresh'));
    const pinLabel = tooltipPinned ? t('capsule.hoverUnpin') : t('capsule.hoverPin');
    patchAttr(hoverPinBtn, 'title', pinLabel);
    patchAttr(hoverPinBtn, 'aria-label', pinLabel);
    patchAttr(hoverPinBtn, 'aria-pressed', tooltipPinned ? 'true' : 'false');
    patchClasses(hoverPinBtn, { 'is-active': tooltipPinned });
    const telemetry = telemetryStore.getState().telemetry;
    const activeConv = telemetry?.activeConversation || null;
    const activeId = String(activeConv?.cascadeId || '').trim();
    const routeId = String(extractHostRouteCascadeId() || '').trim();
    const routeMatch = routeId ? resolveHostRouteMatch(telemetry, routeId) : null;
    const routeBelongsToActive =
      Boolean(routeId) &&
      (routeId.toLowerCase() === activeId.toLowerCase() ||
        (Boolean(routeMatch?.isChildRoute) &&
          String(routeMatch?.rootConv?.cascadeId || '').toLowerCase() === activeId.toLowerCase()));
    const canJump =
      Boolean(openSessionInHost) &&
      HOST_CASCADE_UUID_RE.test(activeId) &&
      !routeBelongsToActive &&
      canNavigateHostConversation();
    hoverJumpTargetId = canJump ? activeId : '';
    patchAttr(hoverJumpBtn, 'hidden', !canJump);
    if (canJump && !hoverJumpBtn.classList.contains('is-failed')) {
      const jumpLabel = t('multi.openInHostTitle', {
        title: activeConv?.title || activeId.slice(0, 8),
      });
      patchAttr(hoverJumpBtn, 'title', jumpLabel);
      patchAttr(hoverJumpBtn, 'aria-label', jumpLabel);
    }
  }

  const hoverBridgeEl = h('div', {
    className: 'wm-hover-bridge',
    hidden: true,
    onMouseenter: (e) => {
      recordPointerCoords(e);
      if (tooltipOpen && hoverLeaveTimer) {
        clearTimeout(hoverLeaveTimer);
        hoverLeaveTimer = null;
      }
      if (multiOpen && multiLeaveTimer) {
        clearTimeout(multiLeaveTimer);
        multiLeaveTimer = null;
      }
    },
    onMouseleave: (e) => {
      recordPointerCoords(e);
      if (tooltipOpen && !tooltipPinned) {
        scheduleHoverClose();
      }
      if (multiOpen && !multiPinned) {
        scheduleMultiHoverClose();
      }
    },
  });

  function syncHoverBridge() {
    if (!hoverBridgeEl) return;
    const hideBridge = () => {
      patchAttr(hoverBridgeEl, 'hidden', true);
    };
    if (isDisposed() || popoverOpen) {
      hideBridge();
      return;
    }
    const activeMulti = multiOpen && !multiPinned && !multiBtn.hasAttribute('hidden');
    const activeTip = tooltipOpen && !tooltipPinned && !multiOpen;
    if (!activeMulti && !activeTip) {
      hideBridge();
      return;
    }
    const anchorEl = activeMulti
      ? multiBtn
      : zoneManager?.getActiveTriggerButton?.() || capsuleBtn;
    const panelEl = activeMulti ? multiPanelEl : hoverTipEl;
    if (!anchorEl?.getBoundingClientRect || !panelEl?.getBoundingClientRect) {
      hideBridge();
      return;
    }
    const ar = anchorEl.getBoundingClientRect();
    const pr = panelEl.getBoundingClientRect();
    if (ar.width <= 0 || ar.height <= 0 || pr.width <= 0 || pr.height <= 0) {
      hideBridge();
      return;
    }
    let anchorRight = ar.right;
    if (activeTip && !topbarUpdateBtn.hasAttribute('hidden') && topbarUpdateBtn.getBoundingClientRect) {
      const ur = topbarUpdateBtn.getBoundingClientRect();
      if (ur.width > 0 && ur.height > 0) {
        anchorRight = Math.max(anchorRight, ur.right);
      }
    }
    let gapTop = 0;
    let gapBottom = 0;
    if (pr.top >= ar.bottom) {
      gapTop = Math.max(0, ar.bottom - 1);
      gapBottom = pr.top + 2;
    } else if (ar.top >= pr.bottom) {
      gapTop = pr.bottom - 2;
      gapBottom = ar.top + 1;
    } else {
      hideBridge();
      return;
    }
    const left = Math.round(Math.min(ar.left, pr.left));
    const right = Math.round(Math.max(anchorRight, pr.right));
    const width = right - left;
    const height = Math.round(gapBottom - gapTop);
    if (width <= 0 || height <= 0) {
      hideBridge();
      return;
    }
    hoverBridgeEl.style.left = `${left}px`;
    hoverBridgeEl.style.top = `${Math.round(gapTop)}px`;
    hoverBridgeEl.style.width = `${width}px`;
    hoverBridgeEl.style.height = `${height}px`;
    patchAttr(hoverBridgeEl, 'hidden', false);
  }

  const hoverTipEl = h(
    'div',
    {
      className: 'wm-hover-tip',
      hidden: true,
      onMouseenter: (e) => {
        recordPointerCoords(e);
        cancelHoverClose();
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (!tooltipPinned) {
          scheduleHoverClose();
        }
      },
    },
    [hoverUpdateBar, hoverWidgetsContainer, hoverActionsEl]
  );

  function ensureSingleSlotContainerAttached(attached) {
    if (attached) {
      if (singleSlotContainer.parentNode !== hoverTipEl) {
        hoverTipEl.insertBefore(singleSlotContainer, hoverActionsEl);
      }
      patchAttr(singleSlotContainer, 'hidden', false);
    } else {
      patchAttr(singleSlotContainer, 'hidden', true);
      if (singleSlotContainer.parentNode === hoverTipEl) {
        hoverTipEl.removeChild(singleSlotContainer);
      }
    }
  }

  function destroySingleSlotWidget() {
    if (singleSlotWidget) {
      singleSlotWidget.destroy?.();
      singleSlotWidget = null;
    }
    singleSlotKind = '';
    singleSlotContainer.textContent = '';
  }

  function setHoveredSlot(slotKey, slotEl = null) {
    const nextKey = String(slotKey || '').trim();
    const prevSlotEl = activeHoverSlotEl;
    const changed = activeHoverSlotKey !== nextKey || prevSlotEl !== (slotEl || null);
    const shouldMorph = changed && tooltipOpen && getEffectiveCapsuleHoverMode() === 'slot';
    const fromRect = shouldMorph ? hoverMotion.captureRect() : null;
    const direction = shouldMorph
      ? resolveHorizontalDirection(getElementCenterX(prevSlotEl), getElementCenterX(slotEl))
      : 0;
    activeHoverSlotKey = nextKey;
    activeHoverSlotEl = slotEl || null;
    if (activeHoverSlotEl && zoneManager?.getEntryForSlotEl) {
      const owner = zoneManager.getEntryForSlotEl(activeHoverSlotEl);
      if (owner?.capsuleBtn) {
        zoneManager.setActiveTriggerButton(owner.capsuleBtn);
      }
    }
    syncActiveSlotHighlight();
    if (shouldMorph) {
      hoverMotion.morphFrom(fromRect, {
        contentEls: getHoverContentEls(),
        direction,
        animateContent: true,
        onMeasureAndPosition: () => {
          renderHoverWidgets();
          positionFloatingElements();
        },
      });
    }
  }

  // 左侧多会话实时看板浮层（受控复用 LiveActivityWidget，保持零硬编码与同一套计时器状态机）
  const multiPinBadge = h('button', {
    type: 'button',
    className: 'wm-pin-badge',
    hidden: true,
    text: t('multi.pinned'),
    onClick: (e) => {
      e.stopPropagation();
      setMultiOpen(false);
    },
  });
  const multiRunningMetaEl = h('span', {
    className: 'panel-meta text-mono',
    text: t('multi.loading'),
  });
  const multiEmptyTextEl = h('span', { text: t('multi.empty') });
  const multiEmptyEl = h('div', { className: 'wm-multi-empty' }, [
    h('span', { className: 'wm-multi-empty-left' }, [
      h('span', { className: 'wm-idle-dot' }),
      multiEmptyTextEl,
    ]),
  ]);
  const multiRunningWidget = LiveActivityWidget({
    defaultExpandRunningSubs: true,
    showSessionExtras: true,
    isVisibleFn: () => Boolean(multiOpen && !document.hidden && !isDisposed()),
    onSelectSession: inspectSessionInMonitor,
    onOpenHostSession: openSessionInHost,
    canOpenHostSession: (cascadeId) =>
      Boolean(openSessionInHost) &&
      HOST_CASCADE_UUID_RE.test(String(cascadeId || '')) &&
      canNavigateHostConversation(),
    onLayoutChange: (meta) => {
      if (multiOpen && !isDisposed()) {
        morphMultiLayoutChange(meta);
      }
    },
  });

  const multiTitleTextEl = h('span', { text: t('multi.title') });
  const multiHeaderEl = h('div', { className: 'panel-header wm-multi-header' }, [
    h('span', { className: 'panel-title' }, [
      createSvgIcon('pulse', { size: 13 }),
      multiTitleTextEl,
      multiPinBadge,
    ]),
    multiRunningMetaEl,
  ]);

  const multiBodyEl = h('div', { className: 'wm-multi-body' }, [
    multiEmptyEl,
    multiRunningWidget.el,
  ]);
  const multiScrollbar = CustomScrollbar({
    contentEl: multiBodyEl,
    className: 'wm-multi-scroll-host is-compact-scroll',
  });

  const multiPanelEl = h(
    'div',
    {
      className: 'wm-multi-panel',
      role: 'dialog',
      'aria-label': t('multi.ariaDialog'),
      hidden: true,
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (multiLeaveTimer) {
          clearTimeout(multiLeaveTimer);
          multiLeaveTimer = null;
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (!multiPinned) {
          scheduleMultiHoverClose();
        }
      },
    },
    [multiHeaderEl, multiScrollbar.el]
  );

  const hoverMotionCoordinator = createHoverMotionCoordinator();
  const hoverMotion = createHoverSurfaceMotion({
    el: hoverTipEl,
    isDisposed,
    onMorphSettled: () => {
      if (tooltipOpen && !isDisposed()) {
        positionFloatingElements();
      }
    },
  });
  const multiMotion = createHoverSurfaceMotion({
    el: multiPanelEl,
    isDisposed,
    onMorphSettled: () => {
      if (multiOpen && !isDisposed()) {
        positionFloatingElements();
      }
    },
  });

  function getHoverContentEls() {
    return getEffectiveCapsuleHoverMode() === 'slot' && activeHoverSlotKey
      ? [singleSlotContainer]
      : [hoverWidgetsContainer];
  }

  function getMultiContentEls() {
    return [multiHeaderEl, multiScrollbar.el];
  }

  function getCurrentHoverAnchorX() {
    if (getEffectiveCapsuleHoverMode() === 'slot' && activeHoverSlotEl) {
      const slotCenter = getElementCenterX(activeHoverSlotEl);
      if (Number.isFinite(slotCenter)) return slotCenter;
    }
    const anchorBtn = zoneManager?.getActiveTriggerButton?.() || capsuleBtn;
    return getElementCenterX(anchorBtn);
  }

  function morphHoverLayoutChange(meta = null) {
    if (meta?.innerAnimStart) {
      if (hoverMotion.isMorphing()) {
        hoverMotion.cancelMorph();
      }
      return;
    }
    if (meta?.alreadyAnimated) {
      if (hoverMotion.isMorphing()) {
        hoverMotion.cancelMorph();
      }
      positionFloatingElements();
      return;
    }
    const fromRect = hoverMotion.isMorphing()
      ? hoverMotion.captureRect()
      : hoverMotion.getLastStableRect();
    hoverMotion.morphFrom(fromRect, {
      contentEls: getHoverContentEls(),
      direction: 0,
      animateContent: false,
      onMeasureAndPosition: () => {
        positionFloatingElements();
      },
    });
  }

  function morphMultiLayoutChange(meta = null) {
    if (meta?.innerAnimStart) {
      if (multiMotion.isMorphing()) {
        multiMotion.cancelMorph();
      }
      return;
    }
    if (meta?.alreadyAnimated) {
      if (multiMotion.isMorphing()) {
        multiMotion.cancelMorph();
      }
      positionFloatingElements();
      return;
    }
    const fromRect = multiMotion.isMorphing()
      ? multiMotion.captureRect()
      : multiMotion.getLastStableRect();
    multiMotion.morphFrom(fromRect, {
      contentEls: getMultiContentEls(),
      direction: 0,
      animateContent: false,
      onMeasureAndPosition: () => {
        positionFloatingElements();
      },
    });
  }

  // 完整四标签悬浮容器（首次打开主弹窗时按需懒挂载 App，彻底消除宿主窗口冷启动开销）
  uiStore.setState({ monitorVisible: false });
  let appInstance = null;
  const popoverEl = h(
    'div',
    {
      className: 'wm-popover-panel',
      role: 'dialog',
      'aria-label': t('capsule.ariaMonitor'),
      hidden: true,
    },
    []
  );

  let popoverLayoutMicrotaskPending = false;
  function schedulePopoverLayoutSync() {
    if (isDisposed() || !popoverOpen || popoverLayoutMicrotaskPending) return;
    popoverLayoutMicrotaskPending = true;
    const run = () => {
      popoverLayoutMicrotaskPending = false;
      if (isDisposed() || !popoverOpen) return;
      positionFloatingElements();
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  function ensureAppMounted() {
    if (!appInstance) {
      appInstance = App({
        onLayoutChange: (meta) => {
          if (!isDisposed() && popoverOpen) {
            if (meta?.sync) {
              positionFloatingElements();
            } else {
              schedulePopoverLayoutSync();
            }
          }
        },
      });
      popoverEl.appendChild(appInstance.el);
    }
    return appInstance;
  }

  const onPopoverAnimationEnd = (e) => {
    if (isDisposed() || !popoverOpen) return;
    if (e?.target && e.target !== popoverEl) return;
    positionFloatingElements();
    refreshActiveViewScrollbars();
  };
  popoverEl.addEventListener?.('animationend', onPopoverAnimationEnd);

  function refreshActiveViewScrollbars() {
    if (!appInstance) return;
    const activeView = uiStore.getState().activeView;
    const refs = appInstance.refs;
    if (activeView === 'overview') {
      refs?.overviewView?.refs?.viewScrollbar?.refresh();
    } else if (activeView === 'consumption') {
      refs?.consumptionView?.refs?.viewScrollbar?.refresh();
    } else if (activeView === 'steps') {
      const subTab = uiStore.getState().stepsSubTab;
      if (subTab === 'models') {
        refs?.stepsView?.refs?.modelsScroll?.refresh();
      } else if (subTab === 'turns') {
        refs?.stepsView?.refs?.turnsList?.refreshViewport?.();
        refs?.stepsView?.refs?.turnsScroll?.refresh?.();
      } else {
        refs?.stepsView?.refs?.refreshStepTableViewport?.();
        refs?.stepsView?.refs?.stepsScroll?.refresh();
      }
    } else if (activeView === 'settings') {
      refs?.settingsView?.refs?.viewScrollbar?.refresh();
    }
  }

  function queueLayoutSync(refreshScrollbars = false) {
    if (isDisposed()) return;
    if (typeof requestAnimationFrame !== 'function') {
      if (refreshScrollbars) refreshActiveViewScrollbars();
      return;
    }
    let frameId = 0;
    frameId = requestAnimationFrame(() => {
      layoutFrames.delete(frameId);
      if (isDisposed() || (refreshScrollbars && !popoverOpen)) return;
      if (refreshScrollbars && popoverEl.classList?.contains?.('is-width-morphing')) return;
      positionFloatingElements();
      if (multiOpen) multiScrollbar.refresh();
      if (refreshScrollbars) refreshActiveViewScrollbars();
    });
    layoutFrames.add(frameId);
  }

  function setMultiOpen(
    nextOpen,
    { pinned = false, instant = false, immediate = false, skipRecordClosed = false } = {}
  ) {
    if (isDisposed()) return;
    const targetOpen = Boolean(nextOpen);
    if (targetOpen && multiBtn.hasAttribute('hidden')) {
      return;
    }
    if (targetOpen && multiLeaveTimer) {
      clearTimeout(multiLeaveTimer);
      multiLeaveTimer = null;
    }
    const wasMultiOpen = multiOpen;
    let handoff = null;
    if (targetOpen) {
      if (tooltipOpen) {
        const liveHoverRect = hoverMotion.captureRect();
        const liveHoverAnchorX = getCurrentHoverAnchorX();
        setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
        if (!pinned && liveHoverRect) {
          handoff = { rect: liveHoverRect, anchorX: liveHoverAnchorX };
        }
      }
      if (pinned && popoverOpen) {
        setPopoverOpen(false);
      }
    }
    const nextPinned = targetOpen ? Boolean(pinned) : false;
    const stateChanged = wasMultiOpen !== targetOpen || multiPinned !== nextPinned;
    const closingRect = !targetOpen && wasMultiOpen ? multiMotion.captureRect() : null;
    const closingAnchorX = !targetOpen && wasMultiOpen ? getElementCenterX(multiBtn) : NaN;
    multiOpen = targetOpen;
    multiPinned = nextPinned;
    patchClasses(multiBtn, { 'is-open': multiOpen && multiPinned });
    patchAttr(multiBtn, 'aria-expanded', multiOpen ? 'true' : 'false');
    patchAttr(multiPinBadge, 'hidden', !multiPinned);
    if (!stateChanged) return;
    if (multiOpen) {
      if (wasMultiOpen) {
        renderCapsuleTelemetry();
        multiRunningWidget.refs.resumeTicker();
        positionFloatingElements();
        multiScrollbar.refresh({ sync: true });
        return;
      }
      if (!handoff && !pinned) {
        handoff = hoverMotionCoordinator.consumeHandoff('multi');
      }
      const reenterRect = !handoff && !pinned && multiMotion.isClosing() ? multiMotion.captureRect() : null;
      const fromRect = handoff?.rect || reenterRect;
      if (fromRect && !instant) {
        const direction = handoff
          ? resolveHorizontalDirection(handoff.anchorX, getElementCenterX(multiBtn))
          : 0;
        multiMotion.morphFrom(fromRect, {
          contentEls: getMultiContentEls(),
          direction,
          animateContent: true,
          onMeasureAndPosition: () => {
            renderCapsuleTelemetry();
            multiRunningWidget.refs.resumeTicker();
            positionFloatingElements();
            multiScrollbar.refresh({ sync: true });
          },
        });
        if (!multiMotion.isMorphing()) {
          queueLayoutSync();
        }
      } else {
        multiMotion.prepareFreshOpen({ instant });
        renderCapsuleTelemetry();
        multiRunningWidget.refs.resumeTicker();
        positionFloatingElements();
        multiScrollbar.refresh({ sync: true });
        queueLayoutSync();
      }
    } else {
      multiRunningWidget.refs.pauseTicker();
      if (!skipRecordClosed && closingRect) {
        hoverMotionCoordinator.recordClosed({
          source: 'multi',
          rect: closingRect,
          anchorX: closingAnchorX,
          finishImmediate: () => multiMotion.hideImmediate(),
        });
      }
      multiMotion.close({ immediate });
    }
    syncHoverBridge();
  }

  function canOpenHoverTooltip() {
    const curTel = telemetryStore.getState().telemetry;
    const hoverMode = normalizeCapsuleHoverMode(curTel?.settings?.capsuleHoverMode);
    const hoverMods = normalizeClientHoverModules(curTel?.settings?.hoverModules);
    const curUpdateMode = normalizeClientUpdateMode(
      curTel?.settings?.pluginUpdateMode,
      curTel?.settings?.autoUpdatePlugin
    );
    const hasUpd = Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
    if (hoverMode === 'off') return hasUpd;
    if (hoverMode === 'slot') return Boolean(activeHoverSlotKey) || hasUpd;
    return hoverMods.length > 0 || hasUpd;
  }

  function setTooltipPinned(nextPinned) {
    const target = Boolean(nextPinned && tooltipOpen);
    if (tooltipPinned === target) return;
    tooltipPinned = target;
    patchClasses(hoverTipEl, { 'is-pinned': tooltipPinned });
    syncHoverActions();
    syncHoverBridge();
    if (!tooltipPinned && tooltipOpen && !isPointerInHoverZone()) {
      scheduleHoverClose();
    }
  }

  function setTooltipOpen(
    nextOpen,
    { pinned = false, instant = false, immediate = false, skipRecordClosed = false } = {}
  ) {
    if (isDisposed()) return;
    const targetOpen = Boolean(
      nextOpen && !popoverOpen && !(multiOpen && multiPinned) && canOpenHoverTooltip()
    );
    if (targetOpen && hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    let handoff = null;
    if (targetOpen && multiOpen && !multiPinned) {
      const liveMultiRect = multiMotion.captureRect();
      const liveMultiAnchorX = getElementCenterX(multiBtn);
      setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      if (liveMultiRect) {
        handoff = { rect: liveMultiRect, anchorX: liveMultiAnchorX };
      }
    }
    if (tooltipOpen === targetOpen) {
      if (tooltipOpen && pinned) setTooltipPinned(true);
      return;
    }
    const closingRect = !targetOpen ? hoverMotion.captureRect() : null;
    const closingAnchorX = !targetOpen ? getCurrentHoverAnchorX() : NaN;
    tooltipOpen = targetOpen;
    if (!tooltipOpen) {
      setTooltipPinned(false);
    }
    if (!tooltipOpen && hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    if (tooltipOpen) {
      if (pinned) {
        setTooltipPinned(true);
      }
      syncActiveSlotHighlight();
      if (!handoff) {
        handoff = hoverMotionCoordinator.consumeHandoff('hover');
      }
      const reenterRect = !handoff && hoverMotion.isClosing() ? hoverMotion.captureRect() : null;
      const fromRect = handoff?.rect || reenterRect;
      if (fromRect && !instant) {
        const direction = handoff
          ? resolveHorizontalDirection(handoff.anchorX, getCurrentHoverAnchorX())
          : 0;
        hoverMotion.morphFrom(fromRect, {
          contentEls: getHoverContentEls(),
          direction,
          animateContent: true,
          onMeasureAndPosition: () => {
            renderHoverWidgets();
            hoverWidgetHost.resumeTickers();
            positionFloatingElements();
          },
        });
        if (!hoverMotion.isMorphing()) {
          queueLayoutSync();
        }
      } else {
        hoverMotion.prepareFreshOpen({ instant });
        renderHoverWidgets();
        hoverWidgetHost.resumeTickers();
        positionFloatingElements();
        queueLayoutSync();
      }
    } else {
      hoverCtxAgentOverride = null;
      syncActiveSlotHighlight();
      hoverWidgetHost.pauseTickers();
      if (!skipRecordClosed && closingRect) {
        hoverMotionCoordinator.recordClosed({
          source: 'hover',
          rect: closingRect,
          anchorX: closingAnchorX,
          finishImmediate: () => hoverMotion.hideImmediate(),
        });
      }
      hoverMotion.close({ immediate });
    }
    syncHoverBridge();
  }

  function setPopoverOpen(nextOpen, { instant = false } = {}) {
    if (isDisposed()) return;
    const targetOpen = Boolean(nextOpen);
    if (targetOpen) {
      hoverMotionCoordinator.clear();
      setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      if (multiOpen) {
        setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      }
    }
    if (popoverOpen === targetOpen) return;
    popoverOpen = targetOpen;
    syncHoverBridge();
    setOverlayStepsDemand(popoverOpen);
    if (popoverOpen) {
      ensureAppMounted();
      const curTel = telemetryStore.getState().telemetry;
      if (
        curTel?.stepsOmitted ||
        (curTel?.activeConversation && !Array.isArray(curTel.activeConversation.recentSteps))
      ) {
        void fetchTelemetry({ force: false });
      }
    }
    if (zoneManager?.syncPopoverOpenState) {
      zoneManager.syncPopoverOpenState(popoverOpen);
    } else {
      patchClasses(capsuleBtn, { 'is-open': popoverOpen });
      patchAttr(capsuleBtn, 'aria-expanded', popoverOpen ? 'true' : 'false');
    }
    patchClasses(popoverEl, { 'is-instant': Boolean(instant && popoverOpen) });
    patchAttr(popoverEl, 'hidden', !popoverOpen);
    if (!popoverOpen && uiStore.getState().deepDeveloperUnlocked) {
      lockDeepDeveloperMode({ fallbackSubTab: 'general' });
    }
    uiStore.setState({ monitorVisible: popoverOpen && !document.hidden }, { sync: true });
    if (popoverOpen) {
      positionFloatingElements({ isInitialPopoverOpen: true });
      queueLayoutSync(true);
    } else {
      const wasMorphing = Boolean(popoverEl.classList?.contains?.('is-width-morphing'));
      patchClasses(popoverEl, { 'is-width-morphing': false });
      patchAttr(popoverEl, 'data-target-popover-w', null);
      if (wasMorphing && typeof popoverEl.dispatchEvent === 'function') {
        const evt =
          typeof CustomEvent === 'function'
            ? new CustomEvent(POPOVER_WIDTH_SETTLED_EVENT)
            : { type: POPOVER_WIDTH_SETTLED_EVENT };
        popoverEl.dispatchEvent(evt);
      }
    }
  }

  function renderMultiRunningPanel(
    rawRunningList,
    runningCount,
    runningSubCount,
    hostRouteConversationId,
    runningSwarmCount = 0
  ) {
    const isEmpty = runningCount === 0;
    const wasEmpty = Boolean(multiPanelEl.classList?.contains?.('is-empty'));
    patchClasses(multiPanelEl, { 'is-empty': isEmpty });
    patchAttr(multiRunningMetaEl, 'hidden', isEmpty);
    if (!isEmpty) {
      const isPureSwarm = runningSubCount > 0 && runningSwarmCount === runningSubCount;
      patchText(
        multiRunningMetaEl,
        runningSubCount > 0
          ? t(isPureSwarm ? 'multi.metaWithSwarm' : 'multi.metaWithSubs', {
              main: runningCount,
              subs: runningSubCount,
            })
          : t('multi.metaMainOnly', { main: runningCount })
      );
    }
    patchAttr(multiEmptyEl, 'hidden', !isEmpty);
    if (!multiOpen || document.hidden) {
      multiRunningWidget.refs.pauseTicker();
      return;
    }
    multiRunningWidget.refs.update({
      items: rawRunningList,
      hostRouteConversationId,
      settings: telemetryStore.getState().telemetry?.settings || null,
    });
    multiScrollbar.refresh();
    if (wasEmpty !== isEmpty) {
      morphMultiLayoutChange();
    }
  }

  function renderHoverWidgets() {
    syncHoverActions();
    const { telemetry, minuteTick } = telemetryStore.getState();
    const tick = Number(minuteTick || Math.floor(Date.now() / 30000));
    const hoverMode = getEffectiveCapsuleHoverMode();
    patchClasses(hoverTipEl, {
      'is-interactive': true,
      'is-single-slot': hoverMode === 'slot' && Boolean(activeHoverSlotKey),
    });

    if (hoverMode === 'slot' && activeHoverSlotKey) {
      const targetKind = resolveSlotHoverKind(activeHoverSlotKey);
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      ensureSingleSlotContainerAttached(true);
      hoverWidgetHost.pauseTickers();

      if (singleSlotKind !== targetKind) {
        destroySingleSlotWidget();
        singleSlotKind = targetKind;
        if (targetKind === 'ctx') {
          singleSlotWidget = ContextWindowWidget({
            mode: 'hover',
            singleSlot: true,
            interactiveInspector: false,
            hoverInteractive: true,
            isVisibleFn: () => Boolean(tooltipOpen && !isDisposed()),
            getCtxAgentId: resolveHoverCtxAgentId,
            setCtxAgentId: handleHoverCtxAgentSelect,
            onLayoutChange: (meta) => {
              if (tooltipOpen && !isDisposed()) {
                morphHoverLayoutChange(meta);
              }
            },
          });
          singleSlotContainer.appendChild(singleSlotWidget.el);
        } else if (targetKind === 'quota') {
          singleSlotWidget = QuotaPoolsWidget({
            mode: 'hover',
            compactHover: true,
            hoverInteractive: true,
            filterPoolFamily: mapSlotToQuotaFamily(activeHoverSlotKey),
          });
          singleSlotContainer.appendChild(singleSlotWidget.el);
        } else {
          singleSlotWidget = MetricMatrixWidget({
            mode: 'hover',
            singleMetricKey: mapSlotToMetricKey(activeHoverSlotKey),
          });
          singleSlotContainer.appendChild(singleSlotWidget.el);
        }
      }

      if (targetKind === 'quota') {
        singleSlotWidget?.refs?.setFilterPoolFamily?.(mapSlotToQuotaFamily(activeHoverSlotKey));
      } else if (targetKind === 'metric') {
        singleSlotWidget?.refs?.setSingleMetricKey?.(mapSlotToMetricKey(activeHoverSlotKey));
      }
      patchClasses(hoverTipEl, { 'is-single-metric': targetKind === 'metric' });
      singleSlotWidget?.refs?.update?.({ data: telemetry, minuteTick: tick });
      return;
    }

    patchClasses(hoverTipEl, { 'is-single-metric': false });
    ensureSingleSlotContainerAttached(false);
    if (hoverMode === 'off') {
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      hoverWidgetHost.pauseTickers();
      return;
    }

    const keys = normalizeClientHoverModules(telemetry?.settings?.hoverModules);
    patchAttr(hoverWidgetsContainer, 'hidden', keys.length === 0);
    hoverWidgetHost.update({
      moduleKeys: keys,
      data: telemetry,
      minuteTick: tick,
    });
  }

  function cancelHoverClose() { if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
  function cancelMultiClose() { if (multiLeaveTimer) clearTimeout(multiLeaveTimer); multiLeaveTimer = null; }
  function scheduleHoverClose() {
    cancelHoverClose();
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = null;
      if (isDisposed() || popoverOpen || tooltipPinned || !tooltipOpen) return;
      const anyBtnHovered = getManagedCapsuleButtons().some((btn) =>
        Boolean(btn && !btn.hasAttribute?.('hidden') && btn.matches?.(':hover'))
      );
      let nativeHover = false;
      try {
        nativeHover = Boolean(
          anyBtnHovered ||
            topbarUpdateBtn.matches?.(':hover') ||
            hoverTipEl.matches?.(':hover') ||
            isHoverBridgeHovered()
        );
      } catch {
        nativeHover = false;
      }
      if (nativeHover || isPointerInHoverZone()) return;
      setTooltipOpen(false);
    }, HOVER_CLOSE_GRACE_MS);
  }
  function renderLoadingMulti() {
    patchClasses(multiPanelEl, { 'is-empty': true });
    patchAttr(multiRunningMetaEl, 'hidden', false);
    patchText(multiRunningMetaEl, t('multi.loading'));
    patchAttr(multiEmptyEl, 'hidden', false);
    hoverCtxAgentOverride = null;
    clearHighlightedSlot();
    multiRunningWidget.refs.stopLiveTicker();


  }
  function updateNotice(showUpdatePrompt, latestVer, isComposerDock) {
    patchAttr(hoverUpdateBar, 'hidden', !showUpdatePrompt);
    if (!showUpdatePrompt) return;
    patchText(
      hoverUpdateVerText,
      latestVer
        ? t('capsule.hoverNewVer', { ver: latestVer })
        : t('capsule.hoverNewVerGeneric')
    );
    patchText(
      hoverUpdateHintText,
      latestVer
        ? isComposerDock
          ? t('capsule.hoverUpdateHintComposer', { ver: latestVer })
          : t('capsule.hoverUpdateHintTopbar', { ver: latestVer })
        : isComposerDock
          ? t('capsule.hoverUpdateHintComposerGeneric')
          : t('capsule.hoverUpdateHintTopbarGeneric')
    );

  }
  function syncHoverAvailability(keys, showUpdatePrompt) {
    const hoverMode = getEffectiveCapsuleHoverMode();
    if (hoverMode === 'off') {
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      ensureSingleSlotContainerAttached(false);
      if (!showUpdatePrompt && tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      return;
    }
    if (hoverMode === 'slot') {
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      ensureSingleSlotContainerAttached(Boolean(activeHoverSlotKey));
      if (!activeHoverSlotKey && !showUpdatePrompt && tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      return;
    }
    ensureSingleSlotContainerAttached(false);
    patchAttr(hoverWidgetsContainer, 'hidden', keys.length === 0);
    if (keys.length === 0 && !showUpdatePrompt && tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
  }
  function refreshLocale() {
    patchAttr(multiPanelEl, 'aria-label', t('multi.ariaDialog'));
    patchAttr(popoverEl, 'aria-label', t('capsule.ariaMonitor'));
    patchText(multiPinBadge, t('multi.pinned'));
    patchText(multiEmptyTextEl, t('multi.empty'));
    patchText(multiTitleTextEl, t('multi.title'));
    syncHoverActions();
  }
  function stopInteraction() {
    if (typeof cancelAnimationFrame === 'function') {
      for (const frameId of layoutFrames) cancelAnimationFrame(frameId);
    }
    layoutFrames.clear();
    cancelHoverClose();
    cancelMultiClose();
    hoverMotionCoordinator.clear();
    hoverMotion.cancelMorph();
    multiMotion.cancelMorph();
    hoverCtxAgentOverride = null;
    clearHighlightedSlot();
    multiRunningWidget.refs.stopLiveTicker();
  }

  scope.add(stopInteraction);
  scope.add(() => clearTimeout(hoverJumpFeedbackTimer));
  scope.add(() => popoverEl.removeEventListener('animationend', onPopoverAnimationEnd));
  scope.add(() => hoverMotion.destroy());
  scope.add(() => multiMotion.destroy());
  scope.add(() => hoverMotionCoordinator.clear());
  scope.add(() => multiRunningWidget.destroy());
  scope.add(() => multiScrollbar.destroy());
  scope.add(() => hoverWidgetHost.destroy());
  scope.add(() => destroySingleSlotWidget());
  scope.add(() => appInstance?.destroy());
  return {
    elements: { popoverEl, hoverTipEl, multiPanelEl, hoverBridgeEl },
    get popoverOpen() { return popoverOpen; }, get tooltipOpen() { return tooltipOpen; },
    get tooltipPinned() { return tooltipPinned; },
    get multiOpen() { return multiOpen; }, get multiPinned() { return multiPinned; },
    setPopoverOpen, setTooltipOpen, setTooltipPinned, syncHoverActions, syncHoverBridge, setMultiOpen, setHoveredSlot, recordPointerCoords, scheduleMultiHoverClose,
    isPointerInMultiZone, isPointerStillInCapsule, isPointerInHoverZone,
    isHoverInteractive: isHoverInteractiveEnabled,
    isSingleSlotHover: () => getEffectiveCapsuleHoverMode() === 'slot' && Boolean(activeHoverSlotKey),
    getHoverAnchorEl: () => activeHoverSlotEl,
    isHoverMorphing: () => hoverMotion.isMorphing(),
    markHoverRelayout: () => hoverMotion.markPendingRelayout(),
    syncHoverStableRect: () => hoverMotion.syncStableRect(),
    isMultiMorphing: () => multiMotion.isMorphing(),
    markMultiRelayout: () => multiMotion.markPendingRelayout(),
    syncMultiStableRect: () => multiMotion.syncStableRect(),
    refreshActiveViewScrollbars, schedulePopoverLayoutSync,
    renderMultiRunningPanel, renderHoverWidgets, renderLoadingMulti, updateNotice, syncHoverAvailability, refreshLocale,
    scheduleHoverClose, cancelHoverClose, cancelMultiClose, stopInteraction, queueLayoutSync,
    clearPointer: () => { hasPointerCoords = false; },
    getLastPointer: () => hasPointerCoords ? { x: lastPointerX, y: lastPointerY } : null,
    hasPendingMultiClose: () => Boolean(multiLeaveTimer), pauseMultiTicker: () => multiRunningWidget.refs.pauseTicker(),
    destroy: scope.dispose,
  };
}
