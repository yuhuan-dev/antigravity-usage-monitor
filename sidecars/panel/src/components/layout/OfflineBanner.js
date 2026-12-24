/** @fileoverview 独立网页版与本机服务断开时的离线横幅（V4）：数据更新时间、自动重试详情、手动重试。 */

import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

export function isStandaloneOffline(telemetryState, {
  standalone = globalThis.document?.documentElement?.getAttribute?.('data-standalone') === 'true',
} = {}) {
  const { syncFailures, syncState } = telemetryState;
  return standalone && syncFailures > 0 && (syncState === 'error' || syncState === 'syncing');
}

export function OfflineBanner({ onRetry }) {
  const textEl = h('span', { className: 'app-offline-banner-text' });
  const detailEl = h('p', { className: 'app-offline-banner-detail', id: 'app-offline-banner-detail', hidden: true });
  const helpEl = h('button', {
    className: 'app-offline-banner-help',
    type: 'button',
    'aria-expanded': 'false',
    'aria-controls': 'app-offline-banner-detail',
  }, [createSvgIcon('help-circle', { size: 14 })]);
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
  const el = h('div', {
    className: 'app-offline-banner',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  }, [rowEl, detailEl]);

  let expanded = false;
  function setExpanded(next) {
    expanded = next;
    patchAttr(helpEl, 'aria-expanded', String(next));
    patchAttr(detailEl, 'hidden', !next);
  }
  const handleHelp = () => setExpanded(!expanded);
  const handleRetry = () => onRetry();
  helpEl.addEventListener('click', handleHelp);
  retryEl.addEventListener('click', handleRetry);
  let state;
  let timer = null;

  function refreshMessage() {
    const { lastSyncOkAt } = state;
    if (lastSyncOkAt <= 0) {
      patchText(textEl, t('offline.neverConnected'));
      return;
    }
    const minutes = Math.floor((Date.now() - lastSyncOkAt) / 60000);
    const ago = minutes < 1 ? t('fmt.ageJustNow')
      : minutes < 60 ? t('fmt.ageMins', { n: minutes })
      : t('fmt.ageHours', { n: Math.floor(minutes / 60) });
    patchText(textEl, t('offline.updatedAgo', { ago }));
  }

  function refreshLabels() {
    patchAttr(helpEl, 'aria-label', t('offline.detailAria'));
    patchText(retryTextEl, t('offline.retry'));
    if (el.hasAttribute('hidden')) return;
    refreshMessage();
    const { lastSyncOkAt, syncFailures: n } = state;
    const detail = lastSyncOkAt > 0
      ? t('offline.retryDetail', {
        n,
        time: new Date(lastSyncOkAt).toLocaleTimeString(i18nStore.getState().locale, {
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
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
    const syncing = state.syncState === 'syncing';
    patchAttr(el, 'hidden', !offline);
    patchAttr(retryEl, 'disabled', syncing);
    patchClasses(retryEl, { 'is-spinning': syncing });
    if (!offline) {
      stopTimer();
      if (expanded) setExpanded(false);
      return;
    }
    refreshLabels();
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
