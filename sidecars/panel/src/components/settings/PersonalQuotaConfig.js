/**
 * @fileoverview 家庭组个人额度管理设置组件 (`PersonalQuotaConfig.js`).
 * 挂载于「控制中心 → 其他 → 运行设置」内，提供启用开关、个人占比、管理周期、
 * 预警阈值、超额提醒、桌面通知及其他成员展示配置。
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { CustomNumberInput } from '../ui/CustomNumberInput.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import { SettingRow } from './SettingRow.js';
import { formatCleanPersonalQuotaPct } from '../../../shared/telemetry-display-rules.mjs';
import {
  DEFAULT_PERSONAL_QUOTA_DESKTOP_NOTIFY,
  DEFAULT_PERSONAL_QUOTA_ENABLED,
  DEFAULT_PERSONAL_QUOTA_EXCEED_ALERT_ENABLED,
  DEFAULT_PERSONAL_QUOTA_SCOPE,
  DEFAULT_PERSONAL_QUOTA_SHARE_PCT,
  DEFAULT_PERSONAL_QUOTA_SHOW_OTHERS,
  DEFAULT_PERSONAL_QUOTA_WARN_THRESHOLD_PCT,
  normalizeModuleConfigs,
  normalizePersonalQuotaDesktopNotify,
  normalizePersonalQuotaEnabled,
  normalizePersonalQuotaExceedAlertEnabled,
  normalizePersonalQuotaScope,
  normalizePersonalQuotaSharePct,
  normalizePersonalQuotaShowOthers,
  normalizePersonalQuotaWarnThresholdPct,
} from '../../../shared/settings-normalization.mjs';

function formatScopeLabel(scope) {
  if (scope === '5h') return t('settings.oth.personalQuotaScope5h');
  if (scope === 'both') return t('settings.oth.personalQuotaScopeBoth');
  return t('settings.oth.personalQuotaScopeWeekly');
}

export const PersonalQuotaConfig = defineComponent({
  name: 'PersonalQuotaConfig',
  setup({ getProps, onCleanup }) {
    let disposed = false;
    let latestSettings = null;
    let draftEnabled = DEFAULT_PERSONAL_QUOTA_ENABLED;
    let draftSharePct = DEFAULT_PERSONAL_QUOTA_SHARE_PCT;
    let draftScope = DEFAULT_PERSONAL_QUOTA_SCOPE;
    let draftWarnThresholdPct = DEFAULT_PERSONAL_QUOTA_WARN_THRESHOLD_PCT;
    let draftExceedAlertEnabled = DEFAULT_PERSONAL_QUOTA_EXCEED_ALERT_ENABLED;
    let draftDesktopNotify = DEFAULT_PERSONAL_QUOTA_DESKTOP_NOTIFY;
    let draftShowOthers = DEFAULT_PERSONAL_QUOTA_SHOW_OTHERS;
    let draftDetectExternal = false;
    let draftCardHidden = false;
    let isExpanded = false;
    let lastControlsSig = '';

    const savePatch = async (patch) => {
      const fn = getProps?.()?.onSavePatch;
      if (typeof fn === 'function') {
        await fn(patch);
      }
    };

    const toggleLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.personalQuotaLabel'),
    });
    const toggleDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.personalQuotaDesc'),
    });
    const expandBtnTextEl = h('span', { text: t('settings.oth.promptCacheExpandBtn') });
    const expandChevronEl = createSvgIcon('chevron-down', { size: 11 });
    const expandBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary prompt-cache-expand-btn',
        'aria-expanded': 'false',
        hidden: true,
        onClick: (e) => {
          e?.stopPropagation?.();
          if (!draftEnabled) return;
          isExpanded = !isExpanded;
          renderControls();
          getProps?.()?.onLayoutChange?.();
        },
      },
      [expandBtnTextEl, expandChevronEl]
    );

    const enableToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.personalQuotaLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftEnabled = nextEnabled;
        if (nextEnabled) {
          isExpanded = true;
          draftDetectExternal = true;
          draftCardHidden = false;
        } else {
          isExpanded = false;
        }
        renderControls();
        getProps?.()?.onLayoutChange?.();
        await savePatch(
          nextEnabled
            ? { personalQuotaEnabled: true, detectExternalQuotaUsage: true }
            : { personalQuotaEnabled: false }
        );
      },
    });

    const masterActionsEl = h('div', { className: 'prompt-cache-master-actions' }, [
      expandBtn,
      enableToggle.el,
    ]);
    const masterRowEl = h('div', { className: 'settings-action-block' }, [
      h('div', { className: 'settings-action-info' }, [toggleLabelEl, toggleDescEl]),
      masterActionsEl,
    ]);

    // Dependency hint / warning when detectExternalQuotaUsage is off
    const depWarnTextEl = h('span', {
      className: 'pq-dep-notice-text',
      text: t('settings.oth.personalQuotaDepWarn'),
    });
    const depEnableBtnTextEl = h('span', {
      text: t('settings.oth.personalQuotaEnableExtBtn'),
    });
    const depEnableBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary pq-dep-action-btn',
        onClick: async () => {
          draftDetectExternal = true;
          renderControls();
          await savePatch({ detectExternalQuotaUsage: true });
        },
      },
      [depEnableBtnTextEl]
    );
    const depWarnBannerEl = h('div', { className: 'pq-dep-banner is-warn', hidden: true }, [
      createSvgIcon('warning', { size: 13 }),
      depWarnTextEl,
      depEnableBtn,
    ]);
    depWarnBannerEl.hidden = true;

    const depInfoHintEl = h('span', {
      className: 'settings-action-desc pq-dep-hint',
      text: t('settings.oth.personalQuotaDepHint'),
    });

    // Share % input + other member auto-calc display
    const shareLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.personalQuotaShareLabel'),
    });
    const shareInput = CustomNumberInput({
      min: 1,
      max: 100,
      step: 1,
      precision: 2,
      modelValue: draftSharePct,
      ariaLabel: t('settings.oth.personalQuotaShareLabel'),
      onUpdateModelValue: async (val) => {
        const nextVal = normalizePersonalQuotaSharePct(val);
        draftSharePct = nextVal;
        renderControls();
        await savePatch({ personalQuotaSharePct: nextVal });
      },
    });
    const shareUnitEl = h('span', { className: 'pq-unit-suffix text-mono', text: '%' });
    const otherShareHintEl = h('span', {
      className: 'pq-other-share-chip text-mono',
      text: '',
    });
    const shareControlWrap = h('div', { className: 'pq-number-control-wrap' }, [
      shareInput.el,
      shareUnitEl,
      otherShareHintEl,
    ]);
    const shareRowEl = SettingRow({
      label: shareLabelEl,
      control: shareControlWrap,
      inline: true,
    }).el;

    // Scope select
    const scopeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.personalQuotaScopeLabel'),
    });
    const scopeSelect = CustomSelect({
      ariaLabel: t('settings.oth.personalQuotaScopeLabel'),
      modelValue: draftScope,
      options: [],
      onUpdateModelValue: async (val) => {
        const nextScope = normalizePersonalQuotaScope(val);
        draftScope = nextScope;
        renderControls();
        await savePatch({ personalQuotaScope: nextScope });
      },
    });
    const scopeRowEl = SettingRow({
      label: scopeLabelEl,
      control: scopeSelect.el,
      inline: true,
    }).el;

    // Warning threshold %
    const warnLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.personalQuotaWarnLabel'),
    });
    const warnInput = CustomNumberInput({
      min: 1,
      max: 100,
      step: 5,
      precision: 1,
      modelValue: draftWarnThresholdPct,
      ariaLabel: t('settings.oth.personalQuotaWarnLabel'),
      onUpdateModelValue: async (val) => {
        const nextVal = normalizePersonalQuotaWarnThresholdPct(val);
        draftWarnThresholdPct = nextVal;
        renderControls();
        await savePatch({ personalQuotaWarnThresholdPct: nextVal });
      },
    });
    const warnUnitEl = h('span', { className: 'pq-unit-suffix text-mono', text: '%' });
    const warnControlWrap = h('div', { className: 'pq-number-control-wrap' }, [
      warnInput.el,
      warnUnitEl,
    ]);
    const warnRowEl = SettingRow({
      label: warnLabelEl,
      control: warnControlWrap,
      inline: true,
    }).el;

    // Exceed alert toggle
    const exceedLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.personalQuotaExceedLabel'),
    });
    const exceedDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.personalQuotaExceedDesc'),
    });
    const exceedToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.personalQuotaExceedLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextVal = val === 'on';
        draftExceedAlertEnabled = nextVal;
        renderControls();
        await savePatch({ personalQuotaExceedAlertEnabled: nextVal });
      },
    });
    const exceedRowEl = h('div', { className: 'settings-action-block pq-subrow' }, [
      h('div', { className: 'settings-action-info' }, [exceedLabelEl, exceedDescEl]),
      exceedToggle.el,
    ]);

    // Desktop notify toggle
    const desktopNotifyLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.personalQuotaDesktopNotifyLabel'),
    });
    const desktopNotifyDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.personalQuotaDesktopNotifyDesc'),
    });
    const desktopNotifyToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.personalQuotaDesktopNotifyLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextVal = val === 'on';
        draftDesktopNotify = nextVal;
        renderControls();
        await savePatch({ personalQuotaDesktopNotify: nextVal });
      },
    });
    const desktopNotifyRowEl = h('div', { className: 'settings-action-block pq-subrow' }, [
      h('div', { className: 'settings-action-info' }, [desktopNotifyLabelEl, desktopNotifyDescEl]),
      desktopNotifyToggle.el,
    ]);

    // Show others toggle
    const showOthersLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.personalQuotaShowOthersLabel'),
    });
    const showOthersDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.personalQuotaShowOthersDesc'),
    });
    const showOthersToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.personalQuotaShowOthersLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextVal = val === 'on';
        draftShowOthers = nextVal;
        renderControls();
        await savePatch({ personalQuotaShowOthers: nextVal });
      },
    });
    const showOthersRowEl = h('div', { className: 'settings-action-block pq-subrow' }, [
      h('div', { className: 'settings-action-info' }, [showOthersLabelEl, showOthersDescEl]),
      showOthersToggle.el,
    ]);

    // Restore hidden overview card banner (visible even while collapsed when card is hidden)
    const restoreCardDescEl = h('span', {
      className: 'pq-dep-notice-text',
      text: t('settings.oth.personalQuotaCardHiddenHint'),
    });
    const restoreCardBtnTextEl = h('span', {
      text: t('settings.oth.personalQuotaRestoreCardBtn'),
    });
    const restoreCardBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary pq-dep-action-btn',
        onClick: async () => {
          const prevConfigs = normalizeModuleConfigs(latestSettings?.overviewModuleConfigs);
          const nextConfigs = normalizeModuleConfigs({
            ...prevConfigs,
            personal_quota: {
              ...(prevConfigs.personal_quota || {}),
              hidden: false,
            },
          });
          draftCardHidden = false;
          renderControls();
          getProps?.()?.onLayoutChange?.();
          await savePatch({ overviewModuleConfigs: nextConfigs });
        },
      },
      [restoreCardBtnTextEl]
    );
    const restoreCardRowEl = h(
      'div',
      { className: 'pq-dep-banner is-warn pq-restore-banner', hidden: true },
      [createSvgIcon('eye-off', { size: 13 }), restoreCardDescEl, restoreCardBtn]
    );
    restoreCardRowEl.hidden = true;

    const configBoxEl = h('div', { className: 'pq-config-box', hidden: true }, [
      depWarnBannerEl,
      depInfoHintEl,
      shareRowEl,
      scopeRowEl,
      warnRowEl,
      exceedRowEl,
      desktopNotifyRowEl,
      showOthersRowEl,
    ]);
    configBoxEl.hidden = true;

    const rootEl = h('div', { className: 'pq-settings-group' }, [
      masterRowEl,
      restoreCardRowEl,
      configBoxEl,
    ]);

    function buildCollapsedSummary() {
      return t('settings.oth.personalQuotaCollapsedSummary', {
        share: formatCleanPersonalQuotaPct(draftSharePct, { withSymbol: true, maxDecimals: 2 }),
        scope: formatScopeLabel(draftScope),
        warn: formatCleanPersonalQuotaPct(draftWarnThresholdPct, { withSymbol: true }),
      });
    }

    function renderControls() {
      if (disposed) return;
      enableToggle.setProps({ modelValue: draftEnabled ? 'on' : 'off' });
      if (!draftEnabled) isExpanded = false;
      const showBox = draftEnabled && isExpanded;

      patchAttr(expandBtn, 'hidden', !draftEnabled);
      patchAttr(expandBtn, 'aria-expanded', showBox ? 'true' : 'false');
      patchText(
        expandBtnTextEl,
        showBox
          ? t('settings.oth.promptCacheCollapseBtn')
          : t('settings.oth.promptCacheExpandBtn')
      );
      patchSvgIcon(expandChevronEl, showBox ? 'chevron-up' : 'chevron-down');
      patchText(
        toggleDescEl,
        draftEnabled && !showBox ? buildCollapsedSummary() : t('settings.oth.personalQuotaDesc')
      );

      const showRestoreBanner = draftEnabled && draftCardHidden;
      const restoreBannerWasHidden = restoreCardRowEl.hasAttribute('hidden');
      restoreCardRowEl.hidden = !showRestoreBanner;
      patchAttr(restoreCardRowEl, 'hidden', !showRestoreBanner);

      const wasHidden = configBoxEl.hasAttribute('hidden');
      configBoxEl.hidden = !showBox;
      patchAttr(configBoxEl, 'hidden', !showBox);
      if (!showBox) {
        scopeSelect.close();
        if (!wasHidden || restoreBannerWasHidden !== !showRestoreBanner) {
          getProps?.()?.onLayoutChange?.();
        }
        return;
      }

      const otherShare = Number(Math.max(0, 100 - draftSharePct).toFixed(2));
      const sig = [
        draftEnabled ? 1 : 0,
        draftSharePct,
        otherShare,
        draftScope,
        draftWarnThresholdPct,
        draftExceedAlertEnabled ? 1 : 0,
        draftDesktopNotify ? 1 : 0,
        draftShowOthers ? 1 : 0,
        draftDetectExternal ? 1 : 0,
        draftCardHidden ? 1 : 0,
      ].join('|');
      if (sig === lastControlsSig) {
        if (wasHidden) getProps?.()?.onLayoutChange?.();
        return;
      }
      lastControlsSig = sig;

      const showDepWarn = !draftDetectExternal;
      depWarnBannerEl.hidden = !showDepWarn;
      patchAttr(depWarnBannerEl, 'hidden', !showDepWarn);
      depInfoHintEl.hidden = showDepWarn;
      patchAttr(depInfoHintEl, 'hidden', showDepWarn);

      shareInput.setProps({
        modelValue: draftSharePct,
        ariaLabel: t('settings.oth.personalQuotaShareLabel'),
      });
      patchText(
        otherShareHintEl,
        t('settings.oth.personalQuotaOtherShareHint', {
          pct: formatCleanPersonalQuotaPct(otherShare, { withSymbol: true, maxDecimals: 2 }),
        })
      );

      scopeSelect.setProps({
        ariaLabel: t('settings.oth.personalQuotaScopeLabel'),
        modelValue: draftScope,
        options: [
          { value: 'weekly', label: t('settings.oth.personalQuotaScopeWeekly') },
          { value: '5h', label: t('settings.oth.personalQuotaScope5h') },
          { value: 'both', label: t('settings.oth.personalQuotaScopeBoth') },
        ],
      });

      warnInput.setProps({
        modelValue: draftWarnThresholdPct,
        ariaLabel: t('settings.oth.personalQuotaWarnLabel'),
      });

      exceedToggle.setProps({ modelValue: draftExceedAlertEnabled ? 'on' : 'off' });
      desktopNotifyToggle.setProps({ modelValue: draftDesktopNotify ? 'on' : 'off' });
      showOthersToggle.setProps({ modelValue: draftShowOthers ? 'on' : 'off' });

      if (wasHidden || restoreBannerWasHidden !== !showRestoreBanner) {
        getProps?.()?.onLayoutChange?.();
      }
    }

    function update({ settings } = {}) {
      if (settings && typeof settings === 'object') {
        latestSettings = settings;
        draftEnabled = normalizePersonalQuotaEnabled(settings.personalQuotaEnabled);
        draftSharePct = normalizePersonalQuotaSharePct(settings.personalQuotaSharePct);
        draftScope = normalizePersonalQuotaScope(settings.personalQuotaScope);
        draftWarnThresholdPct = normalizePersonalQuotaWarnThresholdPct(
          settings.personalQuotaWarnThresholdPct
        );
        draftExceedAlertEnabled = normalizePersonalQuotaExceedAlertEnabled(
          settings.personalQuotaExceedAlertEnabled
        );
        draftDesktopNotify = normalizePersonalQuotaDesktopNotify(
          settings.personalQuotaDesktopNotify
        );
        draftShowOthers = normalizePersonalQuotaShowOthers(settings.personalQuotaShowOthers);
        draftDetectExternal = settings.detectExternalQuotaUsage === true;
        draftCardHidden =
          normalizeModuleConfigs(settings.overviewModuleConfigs).personal_quota?.hidden === true;
      }
      renderControls();
    }

    function refreshLabels() {
      lastControlsSig = '';
      patchText(toggleLabelEl, t('settings.oth.personalQuotaLabel'));
      patchText(depWarnTextEl, t('settings.oth.personalQuotaDepWarn'));
      patchText(depEnableBtnTextEl, t('settings.oth.personalQuotaEnableExtBtn'));
      patchText(depInfoHintEl, t('settings.oth.personalQuotaDepHint'));
      patchText(shareLabelEl, t('settings.oth.personalQuotaShareLabel'));
      patchText(scopeLabelEl, t('settings.oth.personalQuotaScopeLabel'));
      patchText(warnLabelEl, t('settings.oth.personalQuotaWarnLabel'));
      patchText(exceedLabelEl, t('settings.oth.personalQuotaExceedLabel'));
      patchText(exceedDescEl, t('settings.oth.personalQuotaExceedDesc'));
      patchText(desktopNotifyLabelEl, t('settings.oth.personalQuotaDesktopNotifyLabel'));
      patchText(desktopNotifyDescEl, t('settings.oth.personalQuotaDesktopNotifyDesc'));
      patchText(showOthersLabelEl, t('settings.oth.personalQuotaShowOthersLabel'));
      patchText(showOthersDescEl, t('settings.oth.personalQuotaShowOthersDesc'));
      patchText(restoreCardDescEl, t('settings.oth.personalQuotaCardHiddenHint'));
      patchText(restoreCardBtnTextEl, t('settings.oth.personalQuotaRestoreCardBtn'));
      renderControls();
    }

    onCleanup(() => {
      disposed = true;
      enableToggle.destroy();
      shareInput.destroy();
      scopeSelect.destroy();
      warnInput.destroy();
      exceedToggle.destroy();
      desktopNotifyToggle.destroy();
      showOthersToggle.destroy();
    });

    return {
      el: rootEl,
      refs: {
        enableToggle,
        expandBtn,
        configBoxEl,
        depWarnBannerEl,
        depEnableBtn,
        shareInput,
        otherShareHintEl,
        scopeSelect,
        warnInput,
        exceedToggle,
        desktopNotifyToggle,
        showOthersToggle,
        restoreCardRowEl,
        restoreCardBtn,
        update,
        refreshLabels,
      },
    };
  },
});
