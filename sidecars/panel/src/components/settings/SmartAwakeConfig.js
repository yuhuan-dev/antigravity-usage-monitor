/**
 * @fileoverview macOS Smart Awake 配置组件 (`SmartAwakeConfig.js`).
 * 挂载于「控制中心 → 其他 → 运行设置」内，通过 `caffeinate -i` 在代理工作期间阻止
 * macOS 空闲睡眠，可选仅交流电生效、低电量截止阈值、空闲宽限期以及等待用户输入时暂停。
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import { SettingRow } from './SettingRow.js';
import {
  DEFAULT_SMART_AWAKE_AC_ONLY,
  DEFAULT_SMART_AWAKE_ENABLED,
  DEFAULT_SMART_AWAKE_GRACE_SEC,
  DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT,
  DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER,
  SMART_AWAKE_GRACE_SEC_OPTIONS,
  SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS,
  normalizeSmartAwakeAcOnly,
  normalizeSmartAwakeEnabled,
  normalizeSmartAwakeGraceSec,
  normalizeSmartAwakeLowBatteryCutoffPct,
  normalizeSmartAwakePauseOnWaitingUser,
} from '../../../shared/settings-normalization.mjs';

function setToggleDisabled(toggle, disabled) {
  if (!toggle || !toggle.el) return;
  const buttons =
    typeof toggle.el.querySelectorAll === 'function' ? toggle.el.querySelectorAll('button') : [];
  for (const btn of buttons) {
    patchAttr(btn, 'disabled', Boolean(disabled));
  }
  patchAttr(toggle.el, 'aria-disabled', disabled ? 'true' : null);
  patchClasses(toggle.el, { 'is-disabled': Boolean(disabled) });
}

function formatNormalizedPct(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export const SmartAwakeConfig = defineComponent({
  name: 'SmartAwakeConfig',
  setup({ getProps, onCleanup }) {
    let disposed = false;
    let latestSettings = null;
    let latestSmartAwake = null;
    let latestHostPlatform = '';
    let draftEnabled = DEFAULT_SMART_AWAKE_ENABLED;
    let draftAcOnly = DEFAULT_SMART_AWAKE_AC_ONLY;
    let draftLowBatteryCutoffPct = DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT;
    let draftGraceSec = DEFAULT_SMART_AWAKE_GRACE_SEC;
    let draftPauseOnWaitingUser = DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER;
    let isExpanded = false;
    let isCheckingStatus = false;
    let checkingFallbackTimer = null;
    let lastExpandedControlsSig = '';

    function clearCheckingFallbackTimer() {
      if (checkingFallbackTimer !== null) {
        clearTimeout(checkingFallbackTimer);
        checkingFallbackTimer = null;
      }
    }

    function stopCheckingStatus() {
      clearCheckingFallbackTimer();
      isCheckingStatus = false;
    }

    function armCheckingFallbackTimer() {
      clearCheckingFallbackTimer();
      checkingFallbackTimer = setTimeout(() => {
        checkingFallbackTimer = null;
        if (!disposed && isCheckingStatus) {
          isCheckingStatus = false;
          renderControls();
        }
      }, 2500);
    }

    const savePatch = async (patch) => {
      const fn = getProps?.()?.onSavePatch;
      if (typeof fn === 'function') {
        await fn(patch);
      }
    };

    function isSupported() {
      if (latestSmartAwake && typeof latestSmartAwake === 'object') {
        if (latestSmartAwake.supported === false) return false;
        if (latestSmartAwake.state === 'unsupported') return false;
      }
      const plat = String(latestHostPlatform || '').toLowerCase();
      if (plat && plat !== 'darwin') return false;
      return true;
    }

    function formatPowerReadout(info) {
      if (!info || typeof info !== 'object') return '';
      const source = String(info.powerSource || '').toLowerCase();
      const pct = formatNormalizedPct(info.batteryPercent);
      if (source === 'ac') {
        return pct === null
          ? t('settings.oth.smartAwakePowerAc')
          : t('settings.oth.smartAwakePowerWithPct', {
              source: t('settings.oth.smartAwakePowerAc'),
              pct,
            });
      }
      if (source === 'battery') {
        return pct === null
          ? t('settings.oth.smartAwakePowerBattery')
          : t('settings.oth.smartAwakePowerWithPct', {
              source: t('settings.oth.smartAwakePowerBattery'),
              pct,
            });
      }
      return pct === null ? '' : t('settings.oth.smartAwakePowerPctOnly', { pct });
    }

    function buildStatusDisplay() {
      if (!isSupported()) {
        return { visible: true, text: t('settings.oth.smartAwakeStateUnsupported'), tone: '' };
      }
      if (!draftEnabled) {
        return { visible: false, text: '', tone: '' };
      }
      if (isCheckingStatus) {
        return { visible: true, text: t('settings.oth.smartAwakeStateChecking'), tone: 'is-info' };
      }
      const info =
        latestSmartAwake && typeof latestSmartAwake === 'object' ? latestSmartAwake : null;
      let label = '';
      let tone = '';
      if (!info) {
        label = t('settings.oth.smartAwakeStateIdle');
      } else {
        const state = String(info.state || '').trim() || 'idle';
        switch (state) {
          case 'holding':
            label = t('settings.oth.smartAwakeStateHolding');
            tone = 'is-active';
            break;
          case 'grace': {
            const remainingSec = Math.max(
              0,
              Math.ceil(
                Number(info.graceRemainingSec ?? info.graceSec ?? draftGraceSec) || 0
              )
            );
            label = t('settings.oth.smartAwakeStateGrace', { sec: remainingSec });
            tone = 'is-info';
            break;
          }
          case 'waiting_user':
            label = t('settings.oth.smartAwakeStateWaitingUser');
            tone = 'is-info';
            break;
          case 'ac_only_blocked':
            label = t('settings.oth.smartAwakeStateAcOnlyBlocked');
            tone = 'is-warn';
            break;
          case 'battery_cutoff':
            label = t('settings.oth.smartAwakeStateBatteryCutoff', {
              pct: normalizeSmartAwakeLowBatteryCutoffPct(
                info.lowBatteryCutoffPct ?? draftLowBatteryCutoffPct
              ),
            });
            tone = 'is-warn';
            break;
          case 'disabled':
          case 'idle':
          default:
            label = t('settings.oth.smartAwakeStateIdle');
            break;
        }
      }
      const powerText = formatPowerReadout(info);
      return { visible: true, text: powerText ? `${label} · ${powerText}` : label, tone };
    }

    const toggleLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.smartAwakeLabel'),
    });
    const toggleDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.smartAwakeDesc'),
    });
    const statusDotEl = h('span', {
      className: 'smart-awake-status-dot',
      'aria-hidden': 'true',
    });
    const statusTextEl = h('span', { className: 'smart-awake-status-text', text: '' });
    const statusEl = h('span', { className: 'smart-awake-status', hidden: true }, [
      statusDotEl,
      statusTextEl,
    ]);

    const expandBtnTextEl = h('span', { text: t('settings.oth.smartAwakeExpandBtn') });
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
          if (!canExpandDetails()) return;
          isExpanded = !isExpanded;
          renderControls();
          getProps?.()?.onLayoutChange?.();
        },
      },
      [expandBtnTextEl, expandChevronEl]
    );

    const enabledToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.smartAwakeLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (!isSupported()) {
          renderControls();
          return;
        }
        const nextEnabled = val === 'on';
        draftEnabled = nextEnabled;
        isExpanded = nextEnabled;
        if (nextEnabled) {
          isCheckingStatus = true;
          clearCheckingFallbackTimer();
        } else {
          stopCheckingStatus();
        }
        renderControls();
        getProps?.()?.onLayoutChange?.();
        try {
          await savePatch({ smartAwakeEnabled: nextEnabled });
        } catch {
          stopCheckingStatus();
          renderControls();
          return;
        }
        if (disposed || !nextEnabled || !draftEnabled) return;
        if (isCheckingStatus) {
          if (latestSmartAwake && latestSmartAwake.enabled === true) {
            stopCheckingStatus();
            renderControls();
          } else {
            armCheckingFallbackTimer();
          }
        }
      },
    });
    const masterActionsEl = h('div', { className: 'smart-awake-master-actions' }, [
      expandBtn,
      enabledToggle.el,
    ]);
    const masterRowEl = h('div', { className: 'settings-action-block' }, [
      h('div', { className: 'settings-action-info' }, [toggleLabelEl, toggleDescEl, statusEl]),
      masterActionsEl,
    ]);

    const acOnlyLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.smartAwakeAcOnlyLabel'),
    });
    const acOnlyDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.smartAwakeAcOnlyDesc'),
    });
    const acOnlyToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.smartAwakeAcOnlyLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (!isSupported()) {
          renderControls();
          return;
        }
        const nextVal = val === 'on';
        draftAcOnly = nextVal;
        renderControls();
        await savePatch({ smartAwakeAcOnly: nextVal });
      },
    });
    const acOnlyRowEl = h('div', { className: 'settings-action-block smart-awake-subrow' }, [
      h('div', { className: 'settings-action-info' }, [acOnlyLabelEl, acOnlyDescEl]),
      acOnlyToggle.el,
    ]);

    const lowBatteryLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.smartAwakeLowBatteryLabel'),
    });
    const lowBatterySelect = CustomSelect({
      ariaLabel: t('settings.oth.smartAwakeLowBatteryLabel'),
      modelValue: String(DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT),
      options: [],
      onUpdateModelValue: async (val) => {
        if (!isSupported()) {
          renderControls();
          return;
        }
        const nextVal = normalizeSmartAwakeLowBatteryCutoffPct(Number(val));
        draftLowBatteryCutoffPct = nextVal;
        renderControls();
        await savePatch({ smartAwakeLowBatteryCutoffPct: nextVal });
      },
    });
    const lowBatteryRowEl = SettingRow({
      label: lowBatteryLabelEl,
      control: lowBatterySelect.el,
      inline: true,
    }).el;

    const graceLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.smartAwakeGraceLabel'),
    });
    const graceSelect = CustomSelect({
      ariaLabel: t('settings.oth.smartAwakeGraceLabel'),
      modelValue: String(DEFAULT_SMART_AWAKE_GRACE_SEC),
      options: [],
      onUpdateModelValue: async (val) => {
        if (!isSupported()) {
          renderControls();
          return;
        }
        const nextVal = normalizeSmartAwakeGraceSec(Number(val));
        draftGraceSec = nextVal;
        renderControls();
        await savePatch({ smartAwakeGraceSec: nextVal });
      },
    });
    const graceRowEl = SettingRow({
      label: graceLabelEl,
      control: graceSelect.el,
      inline: true,
    }).el;

    const waitingUserLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.smartAwakeWaitingUserLabel'),
    });
    const waitingUserDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.smartAwakeWaitingUserDesc'),
    });
    const waitingUserToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.smartAwakeWaitingUserLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (!isSupported()) {
          renderControls();
          return;
        }
        const nextVal = val === 'on';
        draftPauseOnWaitingUser = nextVal;
        renderControls();
        await savePatch({ smartAwakePauseOnWaitingUser: nextVal });
      },
    });
    const waitingUserRowEl = h('div', { className: 'settings-action-block smart-awake-subrow' }, [
      h('div', { className: 'settings-action-info' }, [waitingUserLabelEl, waitingUserDescEl]),
      waitingUserToggle.el,
    ]);

    const noteEl = h('p', {
      className: 'smart-awake-note',
      text: t('settings.oth.smartAwakeNote'),
    });

    const configBoxEl = h('div', { className: 'smart-awake-config-box', hidden: true }, [
      acOnlyRowEl,
      lowBatteryRowEl,
      graceRowEl,
      waitingUserRowEl,
      noteEl,
    ]);

    const rootEl = h('div', { className: 'smart-awake-settings-group' }, [
      masterRowEl,
      configBoxEl,
    ]);

    function canExpandDetails() {
      if (!isSupported()) return true;
      return draftEnabled;
    }

    function renderControls() {
      if (disposed) return;
      const supported = isSupported();
      const status = buildStatusDisplay();
      patchAttr(statusEl, 'hidden', !status.visible);
      patchText(statusTextEl, status.text);
      patchAttr(statusEl, 'title', status.visible ? status.text : '');
      patchClasses(statusEl, {
        'is-active': status.visible && status.tone === 'is-active',
        'is-info': status.visible && status.tone === 'is-info',
        'is-warn': status.visible && status.tone === 'is-warn',
      });

      enabledToggle.setProps({ modelValue: draftEnabled ? 'on' : 'off' });
      setToggleDisabled(enabledToggle, !supported);

      const canExpand = canExpandDetails();
      if (!canExpand) isExpanded = false;
      const showBox = canExpand && isExpanded;
      patchAttr(expandBtn, 'hidden', !canExpand);
      patchAttr(expandBtn, 'aria-expanded', showBox ? 'true' : 'false');
      patchText(
        expandBtnTextEl,
        showBox
          ? t('settings.oth.smartAwakeCollapseBtn')
          : t('settings.oth.smartAwakeExpandBtn')
      );
      patchSvgIcon(expandChevronEl, showBox ? 'chevron-up' : 'chevron-down');

      const checkingNow = Boolean(supported && draftEnabled && isCheckingStatus);
      const hostPreventSleepActive = Boolean(
        supported && draftEnabled && !checkingNow && latestSmartAwake?.hostPreventSleepActive
      );
      patchText(
        noteEl,
        !supported
          ? t('settings.oth.smartAwakeUnsupportedNote')
          : checkingNow
            ? t('settings.oth.smartAwakeCheckingNote')
            : hostPreventSleepActive
              ? t('settings.oth.smartAwakeHostConflictNote')
              : t('settings.oth.smartAwakeNote')
      );
      patchClasses(noteEl, { 'is-warn': hostPreventSleepActive });

      acOnlyToggle.setProps({ modelValue: draftAcOnly ? 'on' : 'off' });
      setToggleDisabled(acOnlyToggle, !supported);
      waitingUserToggle.setProps({ modelValue: draftPauseOnWaitingUser ? 'on' : 'off' });
      setToggleDisabled(waitingUserToggle, !supported);

      const wasHidden = configBoxEl.hasAttribute('hidden');
      patchAttr(configBoxEl, 'hidden', !showBox);
      if (!showBox) {
        lowBatterySelect.close();
        graceSelect.close();
        if (!wasHidden) getProps?.()?.onLayoutChange?.();
        return;
      }

      const lowBatteryDisabled = !supported || draftAcOnly;
      if (lowBatteryDisabled) lowBatterySelect.close();
      const lowBatteryLabel = t('settings.oth.smartAwakeLowBatteryLabel');
      const graceLabel = t('settings.oth.smartAwakeGraceLabel');
      const expandedSig = [
        supported ? 1 : 0,
        draftAcOnly ? 1 : 0,
        draftLowBatteryCutoffPct,
        draftGraceSec,
        lowBatteryLabel,
        graceLabel,
      ].join('|');
      if (expandedSig === lastExpandedControlsSig) {
        if (wasHidden) getProps?.()?.onLayoutChange?.();
        return;
      }
      lastExpandedControlsSig = expandedSig;

      const lowBatteryValues = SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS.includes(
        draftLowBatteryCutoffPct
      )
        ? [...SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS]
        : [...SMART_AWAKE_LOW_BATTERY_CUTOFF_OPTIONS, draftLowBatteryCutoffPct].sort(
            (a, b) => a - b
          );
      lowBatterySelect.setProps({
        disabled: lowBatteryDisabled,
        ariaLabel: lowBatteryLabel,
        modelValue: String(draftLowBatteryCutoffPct),
        options: lowBatteryValues.map((pct) => ({
          value: String(pct),
          label: t('settings.oth.smartAwakePctOption', { pct }),
        })),
      });

      const graceValues = SMART_AWAKE_GRACE_SEC_OPTIONS.includes(draftGraceSec)
        ? [...SMART_AWAKE_GRACE_SEC_OPTIONS]
        : [...SMART_AWAKE_GRACE_SEC_OPTIONS, draftGraceSec].sort((a, b) => a - b);
      graceSelect.setProps({
        disabled: !supported,
        ariaLabel: graceLabel,
        modelValue: String(draftGraceSec),
        options: graceValues.map((sec) => ({
          value: String(sec),
          label:
            sec <= 0
              ? t('settings.oth.smartAwakeGraceOff')
              : t('settings.oth.smartAwakeGraceOption', { sec }),
        })),
      });

      if (wasHidden) getProps?.()?.onLayoutChange?.();
    }

    function update({ settings, smartAwake, hostPlatform } = {}) {
      if (smartAwake !== undefined) {
        latestSmartAwake = smartAwake;
        if (smartAwake && typeof smartAwake === 'object' && smartAwake.enabled === true) {
          stopCheckingStatus();
        }
      }
      if (hostPlatform !== undefined) latestHostPlatform = hostPlatform || '';
      if (settings && typeof settings === 'object') {
        latestSettings = settings;
        draftEnabled = normalizeSmartAwakeEnabled(settings.smartAwakeEnabled);
        if (!draftEnabled) stopCheckingStatus();
        draftAcOnly = normalizeSmartAwakeAcOnly(settings.smartAwakeAcOnly);
        draftLowBatteryCutoffPct = normalizeSmartAwakeLowBatteryCutoffPct(
          settings.smartAwakeLowBatteryCutoffPct
        );
        draftGraceSec = normalizeSmartAwakeGraceSec(settings.smartAwakeGraceSec);
        draftPauseOnWaitingUser = normalizeSmartAwakePauseOnWaitingUser(
          settings.smartAwakePauseOnWaitingUser
        );
      }
      renderControls();
    }

    function refreshLabels() {
      lastExpandedControlsSig = '';
      patchText(toggleLabelEl, t('settings.oth.smartAwakeLabel'));
      patchText(toggleDescEl, t('settings.oth.smartAwakeDesc'));
      patchText(acOnlyLabelEl, t('settings.oth.smartAwakeAcOnlyLabel'));
      patchText(acOnlyDescEl, t('settings.oth.smartAwakeAcOnlyDesc'));
      patchText(lowBatteryLabelEl, t('settings.oth.smartAwakeLowBatteryLabel'));
      patchText(graceLabelEl, t('settings.oth.smartAwakeGraceLabel'));
      patchText(waitingUserLabelEl, t('settings.oth.smartAwakeWaitingUserLabel'));
      patchText(waitingUserDescEl, t('settings.oth.smartAwakeWaitingUserDesc'));
      renderControls();
    }

    onCleanup(() => {
      disposed = true;
      stopCheckingStatus();
      enabledToggle.destroy();
      acOnlyToggle.destroy();
      waitingUserToggle.destroy();
      lowBatterySelect.destroy();
      graceSelect.destroy();
    });

    return {
      el: rootEl,
      refs: {
        update,
        refreshLabels,
        enabledToggle,
        acOnlyToggle,
        waitingUserToggle,
        lowBatterySelect,
        graceSelect,
        expandBtn,
        configBoxEl,
        statusEl,
      },
    };
  },
});
