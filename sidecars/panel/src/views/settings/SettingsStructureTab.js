/**
 * @fileoverview Preferences Tab 2: `SettingsStructureTab.js` ("结构").
 * Organizes the 4 structure settings panes under a dedicated 3rd-level menu bar,
 * renders live 1:1 previews powered by the decoupled real UI components
 * (`CapsuleBarWidget`, `createDynamicWidgetHost` in `hover` / `overview` modes,
 * `StepTableWidget`, and CLI statusline preview) with pure-canvas direct editing:
 * drag to reorder, corner-drag to resize Bento cards, light-click any item to
 * open the shared `CanvasSlotMenu` (replace, swap, or remove), and dashed `+`
 * add slots whenever more items can be added.
 */

import { MountSettingsSection } from '../../features/settings/MountSettingsSection.js';
import { CliStatuslineSection } from '../../features/settings/CliStatuslineSection.js';
import { HoverSettingsSection } from '../../features/settings/HoverSettingsSection.js';
import { OverviewSettingsSection } from '../../features/settings/OverviewSettingsSection.js';
import { ConsumptionSettingsSection } from '../../features/settings/ConsumptionSettingsSection.js';
import { StepColumnsSection } from '../../features/settings/StepColumnsSection.js';
import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { hasArgonWeeklyQuotaPool } from '../../registries/metricRegistry.js';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { getVisibleMonitorView, uiStore } from '../../store/uiStore.js';
import { CanvasSlotMenu } from '../../components/settings/CanvasSlotMenu.js';
import { buildStructurePreviewTelemetry } from '../../components/settings/structurePreviewMock.js';
import {
  normalizeContextChannelColors,
  normalizeMetricStageRules,
} from '../../../shared/settings-normalization.mjs';

const STRUCTURE_THIRD_TABS = Object.freeze([
  { key: 'mount', icon: 'dock', labelKey: 'settings.str.tabMount' },
  { key: 'hover', icon: 'layers', labelKey: 'settings.str.tabHover' },
  { key: 'overview', icon: 'pulse', labelKey: 'settings.str.tabOverview' },
  { key: 'consumption', icon: 'chart-bar', labelKey: 'settings.str.tabConsumption' },
  { key: 'steps', icon: 'table', labelKey: 'settings.str.tabSteps' },
]);

function normalizeStructureTabKey(raw) {
  const k = String(raw || '').trim();
  return k === 'hover' || k === 'overview' || k === 'consumption' || k === 'steps' ? k : 'mount';
}

export const SettingsStructureTab = defineComponent({
  name: 'SettingsStructureTab',
  setup({ props, onCleanup }) {
    let disposed = false;
    let activeThirdTab = normalizeStructureTabKey(uiStore.getState().settingsStructureTab);
    let latestSettings = null;
    let latestWindowBridge = null;
    let latestCliStatusLine = null;
    let latestHostPlatform = 'win32';
    let latestQuotas = null;
    let draftMetricStageRules = {};
    let draftContextChannelColors = {};

    let rootEl = null;
    const canvasMenu = CanvasSlotMenu({
      getHostEl: () => rootEl,
    });
    const closeCanvasMenu = () => canvasMenu.close();

    function isStructureVisible() {
      const st = uiStore.getState();
      return getVisibleMonitorView(st) === 'settings' && st.settingsSubTab === 'structure';
    }

    function buildDraftTelemetry(extraOptions = null) {
      const mountDraft = mountSettings.getDraftSettings();
      const cliDraft = cliSettings.getDraftSettings();
      const effectiveCliSlots = cliSettings.getEffectiveSlots();
      const includeArgonPool = hasArgonWeeklyQuotaPool(latestQuotas) ||
        mountDraft.topbarCapsuleSlots.includes('argon_weekly') || effectiveCliSlots.includes('argon_weekly');
      return buildStructurePreviewTelemetry(latestSettings, {
        ...mountDraft,
        ...cliDraft,
        ...hoverSettings.getDraftSettings(),
        ...overviewSettings.getDraftSettings(),
        ...consumptionSettings.getDraftSettings(),
        ...stepColumns.getDraftSettings(),
        metricStageRules: draftMetricStageRules,
        contextChannelColors: draftContextChannelColors,
      }, {
        includeArgonPool,
        ...(extraOptions && typeof extraOptions === 'object' ? extraOptions : {}),
      });
    }

    const sectionSaveEpochs = new WeakMap();
    async function persistStructurePatch(sectionComp, patchObj, successKey = 'settings.saved') {
      const epoch = (sectionSaveEpochs.get(sectionComp) || 0) + 1;
      sectionSaveEpochs.set(sectionComp, epoch);
      sectionComp.refs.showStatus(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(patchObj);
        if (disposed || sectionSaveEpochs.get(sectionComp) !== epoch) return;
        sectionComp.refs.showStatus(t(successKey), 1500);
      } catch (error) {
        console.error('Structure setting save failed', error);
        if (disposed || sectionSaveEpochs.get(sectionComp) !== epoch) return;
        if (latestSettings) {
          renderSettings(latestSettings);
        }
        sectionComp.refs.showStatus(t('settings.saveFailed'), 2500);
      }
    }

    // --- 3rd-Level Navigation Bar ---
    const thirdNavBtnMap = new Map();
    const thirdNavBtns = STRUCTURE_THIRD_TABS.map((item) => {
      const labelEl = h('span', {
        className: 'structure-thirdnav-label',
        text: t(item.labelKey),
      });
      const btn = h(
        'button',
        {
          type: 'button',
          className: `structure-thirdnav-btn${item.key === activeThirdTab ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': item.key === activeThirdTab ? 'true' : 'false',
          'data-structure-tab': item.key,
          onClick: () => {
            applyActiveThirdTab(item.key);
            if (uiStore.getState().settingsStructureTab !== item.key) {
              uiStore.setState({ settingsStructureTab: item.key });
            }
          },
          onKeydown: (e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const curIdx = Math.max(
                0,
                STRUCTURE_THIRD_TABS.findIndex((it) => it.key === item.key)
              );
              const delta = e.key === 'ArrowRight' ? 1 : -1;
              const nextIdx =
                (curIdx + delta + STRUCTURE_THIRD_TABS.length) % STRUCTURE_THIRD_TABS.length;
              const nextItem = STRUCTURE_THIRD_TABS[nextIdx];
              if (nextItem) {
                applyActiveThirdTab(nextItem.key);
                if (uiStore.getState().settingsStructureTab !== nextItem.key) {
                  uiStore.setState({ settingsStructureTab: nextItem.key });
                }
                thirdNavBtnMap.get(nextItem.key)?.btn?.focus?.();
              }
            }
          },
        },
        [createSvgIcon(item.icon, { size: 12 }), labelEl]
      );
      thirdNavBtnMap.set(item.key, { btn, labelEl, labelKey: item.labelKey });
      return btn;
    });

    const thirdNavGlider = h('div', { className: 'thirdnav-glider', 'aria-hidden': 'true' });
    const thirdNavBar = h(
      'div',
      {
        className: 'settings-thirdnav-bar',
        role: 'tablist',
        'aria-label': t('settings.str.thirdTabAria'),
      },
      [thirdNavGlider, ...thirdNavBtns]
    );
    patchStyleVar(thirdNavBar, '--thirdnav-count', STRUCTURE_THIRD_TABS.length);
    patchStyleVar(
      thirdNavBar,
      '--active-third-index',
      Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === activeThirdTab)
      )
    );

    function syncAllStructureSections() {
      for (const section of Object.values(sections)) section.sync();
    }

    const sharedStyleBus = {
      getMetricStageRules: () => draftMetricStageRules,
      getContextChannelColors: () => draftContextChannelColors,
      markCustomMutated: () => {},
      previewMetricStageRules: (nextRules) => {
        draftMetricStageRules = normalizeMetricStageRules(nextRules);
        refreshActivePreview();
      },
      previewContextChannelColors: (nextColors) => {
        draftContextChannelColors = normalizeContextChannelColors(nextColors);
        refreshActivePreview();
      },
      commitMetricStageRules: (sectionComp, nextRules) => {
        draftMetricStageRules = normalizeMetricStageRules(nextRules);
        syncAllStructureSections();
        props.onLayoutChange?.();
        void persistStructurePatch(sectionComp, { metricStageRules: draftMetricStageRules });
      },
      commitContextChannelColors: (sectionComp, nextColors) => {
        draftContextChannelColors = normalizeContextChannelColors(nextColors);
        syncAllStructureSections();
        props.onLayoutChange?.();
        void persistStructurePatch(sectionComp, {
          contextChannelColors: draftContextChannelColors,
        });
      },
    };

    let mountSettings, cliSettings, overviewSettings, hoverSettings, consumptionSettings, stepColumns;
    let sections = null;

    function ensureSections() {
      if (sections) return sections;
      const shared = {
        canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch,
        onLayoutChange: props.onLayoutChange, sharedStyleBus,
      };
      mountSettings = MountSettingsSection({
        ...shared,
        refreshCliPreview: (data) => cliSettings.refreshPreview(data),
      });
      cliSettings = CliStatuslineSection({
        ...shared,
        getTopbarDraft: () => mountSettings.getDraftSettings(),
        isMountSelected: () => activeThirdTab === 'mount',
        onStatusResult: (result) => {
          if (result?.cliStatusLine) latestCliStatusLine = result.cliStatusLine;
          if (result?.settings) latestSettings = { ...latestSettings, ...result.settings };
        },
      });
      overviewSettings = OverviewSettingsSection({
        ...shared,
        isHoverFollowing: () => hoverSettings.isFollowing(),
        syncHoverSectionMeta: () => hoverSettings.sync(),
        syncHoverOverflowStrip: () => hoverSettings.syncOverflow(),
        refreshHoverPreview: () => hoverSettings.refreshPreview(),
      });
      hoverSettings = HoverSettingsSection({
        ...shared, overviewSettings,
        getContextAgentMode: () => mountSettings.getDraftSettings().contextAgentMode,
      });
      consumptionSettings = ConsumptionSettingsSection(shared);
      stepColumns = StepColumnsSection(shared);
      sections = { mountSettings, cliSettings, hoverSettings, overviewSettings, consumptionSettings, stepColumns };
      for (const section of Object.values(sections)) rootEl.insertBefore(section.el, canvasMenu.el);
      if (!latestSettings) syncAllStructureSections();
      syncSectionVisibility();
      if (latestSettings) renderSettings(latestSettings);
      return sections;
    }

    function syncSectionVisibility() {
      mountSettings.setVisible(activeThirdTab === 'mount');
      cliSettings.syncVisibility();
      hoverSettings.setVisible(activeThirdTab === 'hover');
      overviewSettings.setVisible(activeThirdTab === 'overview');
      consumptionSettings.setVisible(activeThirdTab === 'consumption');
      stepColumns.setVisible(activeThirdTab === 'steps');
    }

    function syncPreviewTickers() {
      if (!sections) return;
      const visible = isStructureVisible();
      hoverSettings.syncTickers(visible && activeThirdTab === 'hover');
      overviewSettings.syncTickers(visible && activeThirdTab === 'overview');
      if (!visible || activeThirdTab !== 'steps') {
        stepColumns.pause();
      }
    }

    function refreshActivePreview() {
      if (!isStructureVisible()) return;
      if (!sections) {
        ensureSections();
        if (latestSettings) return;
      }
      if (activeThirdTab === 'mount') mountSettings.refreshPreview();
      else if (activeThirdTab === 'hover') hoverSettings.refreshPreview();
      else if (activeThirdTab === 'overview') overviewSettings.refreshPreview();
      else if (activeThirdTab === 'consumption') consumptionSettings.refreshPreview();
      else if (activeThirdTab === 'steps') stepColumns.refreshPreview();
    }

    function applyActiveThirdTab(nextRawTab) {
      closeCanvasMenu();
      const nextTab = normalizeStructureTabKey(nextRawTab);
      activeThirdTab = nextTab;
      const activeIdx = Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === nextTab)
      );
      patchStyleVar(thirdNavBar, '--active-third-index', activeIdx);
      for (const [key, entry] of thirdNavBtnMap.entries()) {
        const isActive = key === nextTab;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
      }
      if (sections) syncSectionVisibility();
      refreshActivePreview();
      syncPreviewTickers();
      props.onLayoutChange?.();
    }

    rootEl = h('div', { className: 'settings-tab-stack settings-structure-stack' }, [
      canvasMenu.el,
    ]);

    function renderSettings(
      settings,
      windowBridge = latestWindowBridge,
      hostPlatform = latestHostPlatform,
      cliStatusLine = latestCliStatusLine,
      quotas = latestQuotas
    ) {
      if (!settings) return;
      latestSettings = settings;
      if (windowBridge !== undefined) latestWindowBridge = windowBridge;
      if (hostPlatform) latestHostPlatform = hostPlatform;
      if (cliStatusLine !== undefined) latestCliStatusLine = cliStatusLine;
      if (quotas !== undefined) latestQuotas = quotas;
      if (!sections) return;
      draftMetricStageRules = normalizeMetricStageRules(settings.metricStageRules);
      draftContextChannelColors = normalizeContextChannelColors(settings.contextChannelColors);
      // Apply every region draft before refreshing previews that read one another.
      mountSettings.renderSettings(settings, { windowBridge: latestWindowBridge, hostPlatform: latestHostPlatform, quotas: latestQuotas });
      cliSettings.renderSettings(settings, { cliStatusLine: latestCliStatusLine, quotas: latestQuotas });
      overviewSettings.renderSettings(settings);
      hoverSettings.renderSettings(settings);
      consumptionSettings.renderSettings(settings);
      stepColumns.renderSettings(settings);

      syncAllStructureSections();
    }

    function refreshLabels() {
      closeCanvasMenu();
      patchAttr(thirdNavBar, 'aria-label', t('settings.str.thirdTabAria'));
      for (const entry of thirdNavBtnMap.values()) {
        patchText(entry.labelEl, t(entry.labelKey));
      }

      if (!sections) return;
      for (const section of Object.values(sections)) section.refreshLabels();
      syncAllStructureSections();
    }

    let wasStructureVisible = isStructureVisible();
    const unsubUi = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
      }),
      (slice) => {
        const nowVisible =
          slice.activeView === 'settings' && slice.settingsSubTab === 'structure';
        const enteredStructure = nowVisible && !wasStructureVisible;
        if (!nowVisible) {
          closeCanvasMenu();
        }
        wasStructureVisible = nowVisible;
        if (normalizeStructureTabKey(slice.settingsStructureTab) !== activeThirdTab) {
          applyActiveThirdTab(slice.settingsStructureTab);
        } else {
          if (enteredStructure) {
            refreshActivePreview();
          }
          syncPreviewTickers();
        }
      }
    );

    applyActiveThirdTab(activeThirdTab);

    onCleanup(() => {
      disposed = true;
      unsubUi();
      canvasMenu.destroy();
      if (sections) {
        for (const section of Object.values(sections).reverse()) section.destroy();
      }
    });

    return {
      el: rootEl,
      refs: {
        thirdNavBar,
        canvasMenu,
        get capsulePreviewWidget() { return ensureSections().mountSettings.refs.capsulePreviewWidget; },
        get mountAddSlot() { return ensureSections().mountSettings.refs.mountAddSlot; },
        get mountBridgeNotice() { return ensureSections().mountSettings.refs.mountBridgeNotice; },
        get hoverPreviewHost() { return ensureSections().hoverSettings.refs.hoverPreviewHost; },
        get hoverModuleAddSlot() { return ensureSections().hoverSettings.refs.hoverModuleAddSlot; },
        get hoverMetricOverflowStrip() { return ensureSections().hoverSettings.refs.hoverMetricOverflowStrip; },
        get overviewPreviewHost() { return ensureSections().overviewSettings.refs.overviewPreviewHost; },
        get overviewModuleAddSlot() { return ensureSections().overviewSettings.refs.overviewModuleAddSlot; },
        get overviewMetricOverflowStrip() { return ensureSections().overviewSettings.refs.overviewMetricOverflowStrip; },
        get stepTablePreview() { return ensureSections().stepColumns.refs.stepTablePreview; },
        get stepColAddSlot() { return ensureSections().stepColumns.refs.stepColAddSlot; },
        get windowMountSelect() { return ensureSections().mountSettings.refs.windowMountSelect; },
        get capsuleHoverModeToggle() { return ensureSections().mountSettings.refs.capsuleHoverModeToggle; },
        get contextAgentModeToggle() { return ensureSections().mountSettings.refs.contextAgentModeToggle; },
        get cliCapsuleToggle() { return ensureSections().cliSettings.refs.cliCapsuleToggle; },
        get cliSection() { return ensureSections().cliSettings.section; },
        get cliStatusGroupEl() { return ensureSections().cliSettings.refs.cliStatusGroupEl; },
        get cliStatusDetailEl() { return ensureSections().cliSettings.refs.cliStatusDetailEl; },
        get cliPreviewEl() { return ensureSections().cliSettings.refs.cliPreviewEl; },
        get cliAddSlot() { return ensureSections().cliSettings.refs.cliAddSlot; },
        get cliStatusFooterEl() { return ensureSections().cliSettings.refs.cliStatusFooterEl; },
        get cliStatusHintEl() { return ensureSections().cliSettings.refs.cliStatusHintEl; },
        get cliStatusActionBtn() { return ensureSections().cliSettings.refs.cliStatusActionBtn; },
        get hoverMetricRowsSwitch() { return ensureSections().hoverSettings.refs.hoverMetricRowsSwitch; },
        get hoverMetricTextModeSwitch() { return ensureSections().hoverSettings.refs.hoverMetricTextModeSwitch; },
        get hoverSyncOverviewToggle() { return ensureSections().hoverSettings.refs.hoverSyncOverviewToggle; },
        get overviewMetricRowsSwitch() { return ensureSections().overviewSettings.refs.overviewMetricRowsSwitch; },
        get overviewMetricTextModeSwitch() { return ensureSections().overviewSettings.refs.overviewMetricTextModeSwitch; },
        get quotaDisplayModeToggle() { return ensureSections().overviewSettings.refs.quotaDisplayModeToggle; },
        get quotaResetTimeFormatToggle() { return ensureSections().overviewSettings.refs.quotaResetTimeFormatToggle; },
        get quotaPaceMarkerToggle() { return ensureSections().overviewSettings.refs.quotaPaceMarkerToggle; },
        get stepTurnRailToggle() { return ensureSections().stepColumns.refs.stepTurnRailToggle; },
        get stepAgentBadgeToggle() { return ensureSections().stepColumns.refs.stepAgentBadgeToggle; },
        get stepFilterToolbarToggle() { return ensureSections().stepColumns.refs.stepFilterToolbarToggle; },
        get stepSafetyReviewToggle() { return ensureSections().stepColumns.refs.stepSafetyReviewToggle; },
        get mountSection() { return ensureSections().mountSettings.section; },
        get hoverSection() { return ensureSections().hoverSettings.section; },
        get overviewSection() { return ensureSections().overviewSettings.section; },
        get consumptionSection() { return ensureSections().consumptionSettings.section; },
        get consumptionPreviewHost() { return ensureSections().consumptionSettings.refs.previewHost; },
        get consumptionModuleAddSlot() { return ensureSections().consumptionSettings.refs.moduleAddSlot; },
        get consumptionDefaultRangeSelect() { return ensureSections().consumptionSettings.refs.defaultRangeSelect; },
        get stepsSection() { return ensureSections().stepColumns.section; },
        renderSettings,
        refreshLabels,
      },
    };
  },
});
