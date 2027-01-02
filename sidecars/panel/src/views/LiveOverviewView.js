/**
 * @fileoverview View 1: Decoupled `LiveOverviewView.js` (实时监控视图).
 * Acts as a lightweight host container delegating all telemetry cards
 * (`metrics`, `context`, `quotas`, `live_tasks`, `usage_summary`) to `widgetRegistry.js` (`a` calls `b`),
 * allowing users to freely reorder or remove any module down to 1 item.
 */

import { defineComponent } from '../core/component.js';
import { h, patchAttr } from '../core/domPatch.js';
import { i18nStore } from '../i18n/index.js';
import { createDynamicWidgetHost } from '../registries/widgetRegistry.js';
import { normalizeOverviewModules as normalizeClientOverviewModules } from '../../shared/settings-normalization.mjs';
import { telemetryStore } from '../store/telemetryState.js';
import { getVisibleMonitorView, uiStore } from '../store/uiStore.js';
import { OverviewSkeleton } from '../components/layout/OverviewSkeleton.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';

export { CTX_CHANNEL_DEFS } from '../components/widgets/ContextWindowWidget.js';
export {
  buildQuotaPoolItems,
  createPoolQuotaRow,
  formatQuotaSummaryFooter,
  quotaPoolRowSig,
  syncPoolQuotaRow,
} from '../components/widgets/QuotaPoolsWidget.js';

const COMPACT_OVERVIEW_PAIR_KEYS = new Set(['context', 'quotas']);

/**
 * 同步宽屏独立网页版下实时监控各可见模块的列宽占位属性 (`data-wide-span`):
 * - 仅当 `context` 与 `quotas` 两个紧凑卡片在当前可见顺序中紧邻时，二者配对为 `half`（各占 1/2 栏）；
 * - 其余全部可见模块（含被 `metrics` / `usage_summary` / 活跃 `live_tasks` 隔开的孤立 `context` 或 `quotas`）
 *   一律占满整行 (`full`)，彻底消除 120 种排列组合与动态 2s `live_tasks` 显隐下的 50% 残缺空洞。
 *
 * @param {HTMLElement | null | undefined} containerEl
 * @param {string[]} activeKeys
 * @param {(key: string) => ({ el?: HTMLElement } | null | undefined)} [getInstance]
 */
export function syncOverviewWideSpans(containerEl, activeKeys, getInstance) {
  const keys = Array.isArray(activeKeys) ? activeKeys : [];
  const resolveEl = (key) => {
    if (typeof getInstance === 'function') {
      return getInstance(key)?.el || null;
    }
    return containerEl?.querySelector?.(`[data-module-key="${key}"]`) || null;
  };
  const visible = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const el = resolveEl(key);
    if (!el) continue;
    if (el.hasAttribute('hidden')) {
      patchAttr(el, 'data-wide-span', 'full');
      continue;
    }
    visible.push({ key, el });
  }
  for (let i = 0; i < visible.length; ) {
    const cur = visible[i];
    const next = visible[i + 1];
    if (
      next &&
      cur.key !== next.key &&
      COMPACT_OVERVIEW_PAIR_KEYS.has(cur.key) &&
      COMPACT_OVERVIEW_PAIR_KEYS.has(next.key)
    ) {
      patchAttr(cur.el, 'data-wide-span', 'half');
      patchAttr(next.el, 'data-wide-span', 'half');
      i += 2;
    } else {
      patchAttr(cur.el, 'data-wide-span', 'full');
      i += 1;
    }
  }
}

export const LiveOverviewView = defineComponent({
  name: 'LiveOverviewView',
  setup({ onCleanup }) {
    const overviewInner = h('div', {
      className: 'overview-modules-host',
      hidden: true,
    });

    const widgetHost = createDynamicWidgetHost({
      containerEl: overviewInner,
      mode: 'overview',
      isVisibleFn: () => getVisibleMonitorView() === 'overview',
      initialModuleKeys: [],
    });

    const skeleton = OverviewSkeleton();
    const viewScrollbar = CustomScrollbar({
      contentEl: h('div', {}, [skeleton.el, overviewInner]),
      className: 'view-pane',
    });

    let latestData = null;
    let isDirty = false;
    let countdownTickTimer = null;

    function stopCountdownTicker() {
      if (countdownTickTimer) {
        clearInterval(countdownTickTimer);
        countdownTickTimer = null;
      }
    }

    function ensureCountdownTicker() {
      if (getVisibleMonitorView() !== 'overview' || !latestData) {
        stopCountdownTicker();
        return;
      }
      if (!countdownTickTimer) {
        countdownTickTimer = setInterval(() => {
          if (getVisibleMonitorView() === 'overview' && latestData) {
            renderData(latestData);
          }
        }, 30_000);
      }
    }

    function renderData(data) {
      if (!data) return;
      const moduleKeys = normalizeClientOverviewModules(data.settings?.overviewModules);
      const minuteTick = Math.floor(Date.now() / 30000);
      widgetHost.update({
        moduleKeys,
        data,
        minuteTick,
      });
      syncOverviewWideSpans(overviewInner, widgetHost.getActiveKeys(), widgetHost.getInstance);
      ensureCountdownTicker();
      viewScrollbar.refresh();
    }

    const unsubTelemetry = telemetryStore.subscribe(
      (st) => ({ telemetry: st.telemetry, minuteTick: st.minuteTick }),
      ({ telemetry: data }) => {
        latestData = data || null;
        const loading = !data;
        patchAttr(skeleton.el, 'hidden', !loading);
        patchAttr(overviewInner, 'hidden', loading);
        if (loading) {
          stopCountdownTicker();
          widgetHost.pauseTickers();
          const activeKeys = widgetHost.getActiveKeys();
          if (activeKeys.length > 0) {
            widgetHost.update({
              moduleKeys: activeKeys,
              data: null,
            });
            syncOverviewWideSpans(overviewInner, activeKeys, widgetHost.getInstance);
          }
          isDirty = true;
          if (getVisibleMonitorView() === 'overview') {
            viewScrollbar.refresh();
          }
          return;
        }
        if (getVisibleMonitorView() !== 'overview') {
          const stillRunning =
            (Array.isArray(data?.runningConversations) && data.runningConversations.length > 0) ||
            Boolean(
              data?.activeConversation?.isRunning ||
                data?.activeConversation?.aggregated?.isRunning
            );
          if (!stillRunning) {
            widgetHost.pauseTickers();
          }
          isDirty = true;
          return;
        }
        isDirty = false;
        renderData(data);
      }
    );

    let prevCtxTarget = uiStore.getState().ctxInspectorAgentId;

    const unsubView = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        ctxInspectorAgentId: st.ctxInspectorAgentId,
      }),
      (slice) => {
        const scopeChanged = slice.ctxInspectorAgentId !== prevCtxTarget;
        prevCtxTarget = slice.ctxInspectorAgentId;

        if (slice.activeView !== 'overview') {
          widgetHost.pauseTickers();
          stopCountdownTicker();
          if (scopeChanged) isDirty = true;
          return;
        }
        if (latestData) {
          ensureCountdownTicker();
          if (isDirty || scopeChanged) {
            isDirty = false;
            renderData(latestData);
          } else {
            widgetHost.resumeTickers();
          }
        }
      }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        if (getVisibleMonitorView() !== 'overview') {
          isDirty = true;
          return;
        }
        if (latestData) {
          renderData(latestData);
        }
      },
      { immediate: false }
    );

    onCleanup(() => {
      stopCountdownTicker();
      unsubTelemetry();
      unsubView();
      unsubI18n();
      skeleton.destroy();
      widgetHost.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: viewScrollbar.el,
      refs: { viewScrollbar, widgetHost, skeleton },
    };
  },
});
