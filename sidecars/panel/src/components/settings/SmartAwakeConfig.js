/**
 * @fileoverview 跨平台 Smart Awake 配置组件 (`SmartAwakeConfig.js`).
 * 挂载于「控制中心 → 其他 → 运行设置」内，在代理工作期间阻止本机 macOS / Windows
 * 系统空闲睡眠，不阻断显示器休眠和锁屏；支持仅交流电、低电量截止、空闲宽限期和等待输入暂停。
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
    let latestEndpoint = null;
    let endpointSwitching = false;
    let draftEnabled = DEFAULT_SMART_AWAKE_ENABLED;
    let draftAcOnly = DEFAULT_SMART_AWAKE_AC_ONLY;
    let draftLowBatteryCutoffPct = DEFAULT_SMART_AWAKE_LOW_BATTERY_CUTOFF_PCT;
    let draftGraceSec = DEFAULT_SMART_AWAKE_GRACE_SEC;
    let draftPauseOnWaitingUser = DEFAULT_SMART_AWAKE_PAUSE_ON_WAITING_USER;
    let isExpanded = false;
    let isCheckingStatus = false;
    let checkingSaveInFlight = false;
    let checkingFallbackTimer = null;
    let checkingPreSnapshot = null;
    let checkingPreWasEnabled = false;
    let checkingPreUpdatedAtMs = 0;
    let toggleSeq = 0;
    let graceDeadlineMs = 0;
    let graceAnchorSig = '';
    let graceExhausted = false;
    let graceTickTimer = null;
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
      checkingSaveInFlight = false;
      checkingPreSnapshot = null;
      checkingPreWasEnabled = false;
      checkingPreUpdatedAtMs = 0;
    }

    function isPostSaveFreshSnapshot(snap) {
      if (checkingSaveInFlight) return false;
      if (!snap || typeof snap !== 'object' || snap.enabled !== true) return false;
      if (snap === checkingPreSnapshot) return false;
      const snapUpdatedAt = Number(snap.updatedAtMs || 0);
      if (
        checkingPreWasEnabled &&
        checkingPreUpdatedAtMs > 0 &&
        snapUpdatedAt > 0 &&
        snapUpdatedAt <= checkingPreUpdatedAtMs
      ) {
        return false;
      }
      return true;
    }

    function clearGraceTickTimer({ resetAnchor = true } = {}) {
      if (graceTickTimer !== null) {
        clearInterval(graceTickTimer);
        graceTickTimer = null;
      }
      graceDeadlineMs = 0;
      if (resetAnchor) {
        graceAnchorSig = '';
        graceExhausted = false;
      }
    }

    function armCheckingFallbackTimer(seq) {
      clearCheckingFallbackTimer();
      checkingFallbackTimer = setTimeout(() => {
        checkingFallbackTimer = null;
        if (!disposed && isCheckingStatus && seq === toggleSeq) {
          stopCheckingStatus();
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

    function isWindowsHost() {
      const p = String(latestSmartAwake?.platform || latestHostPlatform || '').toLowerCase();
      return p === 'win32';
    }

    function isSupported() {
      if (endpointSwitching) return false;
      if (latestEndpoint && latestEndpoint.isRemote === true) return false;
      if (latestSmartAwake && typeof latestSmartAwake === 'object') {
        if (latestSmartAwake.supported === false) return false;
        if (latestSmartAwake.state === 'unsupported') return false;
      }
      const plat = String(latestHostPlatform || '').toLowerCase();
      if (plat && plat !== 'darwin' && plat !== 'win32') return false;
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

    function resolveCurrentGraceRemainingSec(info) {
      if (graceDeadlineMs > 0) {
        return Math.max(0, Math.ceil((graceDeadlineMs - Date.now()) / 1000));
      }
      return Math.max(0, Math.ceil(Number(info?.graceRemainingSec ?? info?.graceSec ?? draftGraceSec) || 0));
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
            const remainingSec = resolveCurrentGraceRemainingSec(info);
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

    function paintStatusOnly() {
      if (disposed) return;
      const status = buildStatusDisplay();
      patchAttr(statusEl, 'hidden', !status.visible);
      patchText(statusTextEl, status.text);
      patchAttr(statusEl, 'title', status.visible ? status.text : '');
      patchClasses(statusEl, {
        'is-active': status.visible && status.tone === 'is-active',
        'is-info': status.visible && status.tone === 'is-info',
        'is-warn': status.visible && status.tone === 'is-warn',
      });
    }

    function syncGraceTicker() {
      const info =
        latestSmartAwake && typeof latestSmartAwake === 'object' ? latestSmartAwake : null;
      const shouldTick = Boolean(
        !disposed &&
          isSupported() &&
          draftEnabled &&
          !isCheckingStatus &&
          info &&
          info.state === 'grace'
      );
      if (!shouldTick) {
        clearGraceTickTimer();
        return;
      }
      const remainingSec = Math.max(
        0,
        Math.ceil(Number(info.graceRemainingSec ?? info.graceSec ?? draftGraceSec) || 0)
      );
      if (remainingSec <= 0) {
        clearGraceTickTimer();
        return;
      }
      const nextAnchorSig = `${Number(info.updatedAtMs || 0)}|${remainingSec}`;
      if (nextAnchorSig === graceAnchorSig && (graceExhausted || graceDeadlineMs > 0)) {
        return;
      }
      graceAnchorSig = nextAnchorSig;
      graceExhausted = false;
      graceDeadlineMs = Date.now() + remainingSec * 1000;
      if (graceTickTimer === null) {
        graceTickTimer = setInterval(() => {
          if (disposed || graceDeadlineMs <= 0) {
            clearGraceTickTimer({ resetAnchor: false });
            return;
          }
          paintStatusOnly();
          if (Date.now() >= graceDeadlineMs) {
            graceExhausted = true;
            clearGraceTickTimer({ resetAnchor: false });
          }
        }, 1000);
      }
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
        const seq = ++toggleSeq;
        const nextEnabled = val === 'on';
        const prevEnabled = draftEnabled;
        draftEnabled = nextEnabled;
        isExpanded = nextEnabled;
        if (nextEnabled) {
          isCheckingStatus = true;
          checkingSaveInFlight = true;
          checkingPreSnapshot = latestSmartAwake;
          checkingPreWasEnabled = Boolean(latestSmartAwake?.enabled === true);
          checkingPreUpdatedAtMs = Number(latestSmartAwake?.updatedAtMs || 0);
          clearCheckingFallbackTimer();
        } else {
          stopCheckingStatus();
          clearGraceTickTimer();
        }
        renderControls();
        getProps?.()?.onLayoutChange?.();
        try {
          await savePatch({ smartAwakeEnabled: nextEnabled });
        } catch {
          if (disposed || seq !== toggleSeq) return;
          stopCheckingStatus();
          draftEnabled = latestSettings
            ? normalizeSmartAwakeEnabled(latestSettings.smartAwakeEnabled)
            : prevEnabled;
          renderControls();
          return;
        }
        if (disposed || seq !== toggleSeq || !nextEnabled || !draftEnabled) return;
        checkingSaveInFlight = false;
        if (isCheckingStatus) {
          if (isPostSaveFreshSnapshot(latestSmartAwake)) {
            stopCheckingStatus();
            renderControls();
          } else {
            armCheckingFallbackTimer(seq);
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
        const prev = draftAcOnly;
        const nextVal = val === 'on';
        draftAcOnly = nextVal;
        renderControls();
        try {
          await savePatch({ smartAwakeAcOnly: nextVal });
        } catch {
          if (disposed) return;
          draftAcOnly = latestSettings
            ? normalizeSmartAwakeAcOnly(latestSettings.smartAwakeAcOnly)
            : prev;
          renderControls();
        }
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
        const prev = draftLowBatteryCutoffPct;
        const nextVal = normalizeSmartAwakeLowBatteryCutoffPct(Number(val));
        draftLowBatteryCutoffPct = nextVal;
        renderControls();
        try {
          await savePatch({ smartAwakeLowBatteryCutoffPct: nextVal });
        } catch {
          if (disposed) return;
          draftLowBatteryCutoffPct = latestSettings
            ? normalizeSmartAwakeLowBatteryCutoffPct(latestSettings.smartAwakeLowBatteryCutoffPct)
            : prev;
          renderControls();
        }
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
        const prev = draftGraceSec;
        const nextVal = normalizeSmartAwakeGraceSec(Number(val));
        draftGraceSec = nextVal;
        renderControls();
        try {
          await savePatch({ smartAwakeGraceSec: nextVal });
        } catch {
          if (disposed) return;
          draftGraceSec = latestSettings
            ? normalizeSmartAwakeGraceSec(latestSettings.smartAwakeGraceSec)
            : prev;
          renderControls();
        }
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
        const prev = draftPauseOnWaitingUser;
        const nextVal = val === 'on';
        draftPauseOnWaitingUser = nextVal;
        renderControls();
        try {
          await savePatch({ smartAwakePauseOnWaitingUser: nextVal });
        } catch {
          if (disposed) return;
          draftPauseOnWaitingUser = latestSettings
            ? normalizeSmartAwakePauseOnWaitingUser(latestSettings.smartAwakePauseOnWaitingUser)
            : prev;
          renderControls();
        }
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
      syncGraceTicker();
      paintStatusOnly();

      enabledToggle.setProps({ modelValue: draftEnabled ? 'on' : 'off', disabled: !supported });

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
      const shortcut = isWindowsHost() ? 'Ctrl+,' : 'Cmd+,';
      patchText(
        noteEl,
        !supported
          ? t('settings.oth.smartAwakeUnsupportedNote')
          : checkingNow
            ? t('settings.oth.smartAwakeCheckingNote')
            : hostPreventSleepActive
              ? t('settings.oth.smartAwakeHostConflictNote', { shortcut })
              : t('settings.oth.smartAwakeNote')
      );
      patchClasses(noteEl, { 'is-warn': hostPreventSleepActive });

      acOnlyToggle.setProps({ modelValue: draftAcOnly ? 'on' : 'off', disabled: !supported });
      waitingUserToggle.setProps({
        modelValue: draftPauseOnWaitingUser ? 'on' : 'off',
        disabled: !supported,
      });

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

    function resetEndpointState() {
      toggleSeq += 1;
      endpointSwitching = true;
      latestSmartAwake = null;
      latestEndpoint = null;
      stopCheckingStatus();
      clearGraceTickTimer();
      renderControls();
    }

    function update({ settings, smartAwake, hostPlatform, endpoint } = {}) {
      if (endpoint !== undefined) {
        latestEndpoint = endpoint || null;
        if (endpoint && typeof endpoint === 'object') {
          endpointSwitching = false;
        }
      }
      if (smartAwake !== undefined) {
        latestSmartAwake = smartAwake;
        if (smartAwake && typeof smartAwake === 'object') {
          endpointSwitching = false;
          if (isCheckingStatus && isPostSaveFreshSnapshot(smartAwake)) {
            stopCheckingStatus();
          }
        }
      }
      if (hostPlatform !== undefined) latestHostPlatform = hostPlatform || '';
      if (settings && typeof settings === 'object') {
        latestSettings = settings;
        draftEnabled = normalizeSmartAwakeEnabled(settings.smartAwakeEnabled);
        if (!draftEnabled) {
          stopCheckingStatus();
          clearGraceTickTimer();
        }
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
      toggleSeq += 1;
      stopCheckingStatus();
      clearGraceTickTimer();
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
        resetEndpointState,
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
