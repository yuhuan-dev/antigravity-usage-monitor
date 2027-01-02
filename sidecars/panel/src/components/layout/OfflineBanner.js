/** @fileoverview 独立网页版离线横幅（V4）：数据更新时间、自动重试详情、手动重试及登录过期提示。 */

import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { isWindowOverlayMode } from '../../core/httpClient.js';
import { i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

let offlineBannerIdSeq = 0;

export function isStandaloneOffline(
  telemetryState,
  {
    standalone = globalThis.document?.documentElement?.getAttribute?.('data-standalone') === 'true',
    overlay = isWindowOverlayMode(),
  } = {}
) {
  if (!standalone || overlay) return false;
  if (!telemetryState || typeof telemetryState !== 'object') return false;
  const { syncFailures = 0, syncState, isOffline, authExpired } = telemetryState;
  if (authExpired) return true;
  if (syncState === 'error' && syncFailures > 0) return true;
  return Boolean(isOffline) && syncState === 'syncing';
}

export function OfflineBanner({ onRetry, onRelogin = null }) {
  const detailId = `app-offline-banner-detail-${++offlineBannerIdSeq}`;
  const textEl = h('span', { className: 'app-offline-banner-text' });
  const detailEl = h('p', {
    className: 'app-offline-banner-detail',
    id: detailId,
    hidden: true,
  });
  const helpEl = h(
    'button',
    {
      className: 'app-offline-banner-help',
      type: 'button',
      'aria-expanded': 'false',
      'aria-controls': detailId,
    },
    [createSvgIcon('help-circle', { size: 14 })]
  );
  const retryTextEl = h('span');
  const retryEl = h('button', { className: 'app-offline-banner-retry', type: 'button' }, [
    createSvgIcon('refresh', { size: 13 }),
    retryTextEl,
  ]);
  const rowEl = h('div', { className: 'app-offline-banner-row' }, [
    createSvgIcon('warning', { size: 14 }),
    textEl,
    helpEl,
    retryEl,
  ]);
  const el = h(
    'div',
    {
      className: 'app-offline-banner',
      role: 'status',
      'aria-live': 'polite',
      hidden: true,
    },
    [rowEl, detailEl]
  );

  let expanded = false;
  function setExpanded(next) {
    expanded = next;
    patchAttr(helpEl, 'aria-expanded', String(next));
    patchAttr(detailEl, 'hidden', !next);
  }
  const handleHelp = () => setExpanded(!expanded);
  const handleRetry = () => {
    if (state?.authExpired) {
      if (typeof onRelogin === 'function') {
        onRelogin();
      } else {
        globalThis.window?.location?.reload?.();
      }
      return;
    }
    onRetry();
  };
  helpEl.addEventListener('click', handleHelp);
  retryEl.addEventListener('click', handleRetry);
  let state;
  let timer = null;

  function refreshMessage() {
    if (!state) return;
    if (state.authExpired) {
      patchText(textEl, t('offline.authExpired'));
      return;
    }
    const lastSyncOkAt = Number(state.lastSyncOkAt);
    if (!(lastSyncOkAt > 0)) {
      patchText(textEl, t('offline.neverConnected'));
      return;
    }
    const minutes = Math.max(0, Math.floor((Date.now() - lastSyncOkAt) / 60000));
    const ago =
      minutes < 1
        ? t('fmt.ageJustNow')
        : minutes < 60
          ? t('fmt.ageMins', { n: minutes })
          : t('fmt.ageHours', { n: Math.floor(minutes / 60) });
    patchText(textEl, t('offline.updatedAgo', { ago }));
  }

  function refreshLabels() {
    const isAuthExpired = Boolean(state?.authExpired);
    patchAttr(helpEl, 'aria-label', t('offline.detailAria'));
    patchAttr(helpEl, 'hidden', isAuthExpired);
    patchText(retryTextEl, isAuthExpired ? t('offline.relogin') : t('offline.retry'));
    if (!state || el.hasAttribute('hidden')) return;
    refreshMessage();
    if (isAuthExpired) {
      if (expanded) setExpanded(false);
      patchAttr(helpEl, 'title', null);
      patchText(detailEl, '');
      return;
    }
    const lastSyncOkAt = Number(state.lastSyncOkAt);
    const n = Number(state.syncFailures || 0);
    const detail =
      lastSyncOkAt > 0
        ? t('offline.retryDetail', {
            n,
            time: new Date(lastSyncOkAt).toLocaleTimeString(i18nStore.getState().locale, {
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            }),
          })
        : t('offline.retryDetailNoSuccess', { n });
    patchAttr(helpEl, 'title', detail);
    patchText(detailEl, detail);
  }

  function stopTimer() {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  function update(telemetryState) {
    state = telemetryState;
    const offline = isStandaloneOffline(state);
    const isAuthExpired = Boolean(state?.authExpired);
    const syncing = !isAuthExpired && state?.syncState === 'syncing';
    patchAttr(el, 'hidden', !offline);
    patchAttr(retryEl, 'disabled', syncing);
    patchClasses(retryEl, { 'is-spinning': syncing });
    if (!offline) {
      stopTimer();
      if (expanded) setExpanded(false);
      return;
    }
    refreshLabels();
    if (isAuthExpired) {
      stopTimer();
      return;
    }
    if (timer === null) timer = setInterval(refreshMessage, 30000);
  }

  const unsubLocale = i18nStore.subscribe((st) => st.locale, refreshLabels);

  function destroy() {
    unsubLocale();
    stopTimer();
    helpEl.removeEventListener('click', handleHelp);
    retryEl.removeEventListener('click', handleRetry);
  }

  return { el, update, destroy };
}
