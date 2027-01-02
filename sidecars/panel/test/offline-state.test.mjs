import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { App } from '../src/App.js';
import { OfflineBanner, isStandaloneOffline } from '../src/components/layout/OfflineBanner.js';
import { TopSessionHeader } from '../src/components/layout/TopSessionHeader.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import {
  fetchTelemetry,
  prefetchConsumptionPresets,
  resetTelemetryForEndpointSwitch,
  selectConsumptionTimeRange,
  selectConversation,
  startAsyncTelemetryLoop,
  stopAsyncTelemetryLoop,
} from '../src/store/telemetryActions.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { createMockDom } from './mock-dom.mjs';

const updateTelemetry = (patch) => telemetryStore.setState(patch, { sync: true });
const response = (status = 200, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const disconnected = { syncState: 'error', syncFailures: 2, isOffline: true, lastSyncOkAt: 0 };

function installBrowser() {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousI18n = i18nStore.getState();
  const { document } = createMockDom();
  document.documentElement.setAttribute('data-standalone', 'true');
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/', reload() {} },
    innerWidth: 960,
    innerHeight: 720,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  resetTelemetryForEndpointSwitch();
  setI18nLanguage('en-US');
  uiStore.setState({ monitorVisible: true, activeView: 'overview' }, { sync: true });
  return () => {
    stopAsyncTelemetryLoop();
    resetTelemetryForEndpointSwitch();
    updateTelemetry(previousTelemetry);
    uiStore.setState(previousUi, { sync: true });
    i18nStore.setState(previousI18n, { sync: true });
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  };
}

test('Offline state: detects standalone failures, excludes overlay, and avoids false flash on 1 transient failure + manual refresh', (testContext) => {
  testContext.after(installBrowser());
  assert.equal(isStandaloneOffline(disconnected), true);
  assert.equal(isStandaloneOffline(disconnected, { standalone: false }), false);
  assert.equal(isStandaloneOffline(disconnected, { standalone: true, overlay: true }), false);
  document.documentElement.removeAttribute('data-standalone');
  assert.equal(isStandaloneOffline(disconnected), false);
  const standalone = { standalone: true, overlay: false };
  assert.equal(isStandaloneOffline({ syncState: 'idle', syncFailures: 1, isOffline: false }, standalone), false);
  assert.equal(isStandaloneOffline({ syncState: 'syncing', syncFailures: 1, isOffline: false }, standalone), false);
  assert.equal(isStandaloneOffline({ syncState: 'syncing', syncFailures: 0, isOffline: false }, standalone), false);
  assert.equal(isStandaloneOffline({ syncState: 'syncing', syncFailures: 2, isOffline: true }, standalone), true);
  assert.equal(isStandaloneOffline({ syncState: 'idle', syncFailures: 0, isOffline: false, authExpired: true }, standalone), true);
});

test('Offline state: zero 2s reactive store churn while online, flushing latest lastSyncOkAt on disconnect', async (testContext) => {
  testContext.after(installBrowser());
  testContext.mock.timers.enable({ apis: ['Date'], now: 1000 });
  testContext.mock.method(console, 'error', () => {});
  let status = 200;
  window.fetch = async () => {
    testContext.mock.timers.tick(250);
    return response(status, {
      activeConversation: { cascadeId: 'c1', recentSteps: [] },
      conversations: [],
    });
  };

  await fetchTelemetry();
  const firstSuccess = telemetryStore.getState().lastSyncOkAt;
  assert.equal(firstSuccess, 1250);

  // Subsequent equivalent online polls must NOT fire telemetryStore listeners every 2s
  let storeNotifications = 0;
  const unsub = telemetryStore.subscribe(
    (st) => ({ tel: st.telemetry, lastSyncOkAt: st.lastSyncOkAt, syncState: st.syncState }),
    () => { storeNotifications += 1; },
    { immediate: false }
  );
  testContext.after(unsub);

  testContext.mock.timers.tick(2000);
  await fetchTelemetry();
  await Promise.resolve();
  assert.equal(storeNotifications, 0, 'Steady equivalent online poll must cause zero store churn');
  assert.equal(telemetryStore.getState().lastSyncOkAt, firstSuccess);

  // Upon entering error state, the newer lastSyncOkAtMs (3500) is flushed into store
  status = 503;
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 1);
  assert.equal(telemetryStore.getState().syncState, 'idle');
  assert.equal(telemetryStore.getState().isOffline, false);
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 2);
  assert.equal(telemetryStore.getState().syncState, 'error');
  assert.equal(telemetryStore.getState().isOffline, true);
  assert.equal(telemetryStore.getState().lastSyncOkAt, 3500);

  // Recovery updates lastSyncOkAt and resets failures/isOffline
  status = 200;
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 0);
  assert.equal(telemetryStore.getState().isOffline, false);
  assert.ok(telemetryStore.getState().lastSyncOkAt > 3500);

  status = 503;
  await fetchTelemetry({ force: true });
  assert.equal(telemetryStore.getState().syncFailures, 1);
  assert.equal(telemetryStore.getState().isOffline, true);
  status = 200;
  await fetchTelemetry({ force: true });
  assert.equal(telemetryStore.getState().syncFailures, 0);
  assert.equal(telemetryStore.getState().isOffline, false);

  resetTelemetryForEndpointSwitch();
  assert.equal(telemetryStore.getState().lastSyncOkAt, 0);
  assert.equal(telemetryStore.getState().syncFailures, 0);
  assert.equal(telemetryStore.getState().isOffline, false);
  assert.equal(telemetryStore.getState().authExpired, false);
});

test('Offline state: an earlier synced feedback timer does not end a later failure', async (testContext) => {
  testContext.after(installBrowser());
  testContext.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  testContext.mock.method(console, 'error', () => {});
  let status = 200;
  window.fetch = async () => {
    testContext.mock.timers.tick(250);
    return response(status);
  };
  const state = () => telemetryStore.getState();

  await fetchTelemetry({ force: true });
  assert.equal(state().syncState, 'synced');
  testContext.mock.timers.tick(1100);
  assert.equal(state().syncState, 'idle');

  await fetchTelemetry({ force: true });
  assert.equal(state().syncState, 'synced');
  status = 503;
  await fetchTelemetry({ force: true });
  assert.equal(state().syncState, 'error');
  testContext.mock.timers.tick(1100);
  assert.equal(state().syncState, 'error');
  assert.equal(isStandaloneOffline(state()), true);
});

test('Offline state: conversation switch, consumption slice, and preset prefetch clear offline state', async (testContext) => {
  testContext.after(installBrowser());
  testContext.mock.timers.enable({ apis: ['Date'], now: 1000 });
  testContext.mock.method(console, 'error', () => {});
  let mode = 'ok';
  window.fetch = async (url) => {
    testContext.mock.timers.tick(250);
    if (mode === 'fail') return response(503);
    const u = new URL(url, 'http://localhost');
    if (u.searchParams.get('scope') === 'consumption') {
      return response(200, { scope: 'consumption', usageRevision: 2, consumption: { selectedRange: { key: 'week' } } });
    }
    if (u.searchParams.get('scope') === 'consumption-presets') {
      return response(200, { scope: 'consumption-presets', usageRevision: 3, ranges: { today: { selectedRange: { key: 'today' } } } });
    }
    return response(200, { activeConversation: { cascadeId: 'conv-1', recentSteps: [] }, consumption: { revision: 1 } });
  };
  const state = () => telemetryStore.getState();

  await fetchTelemetry();
  mode = 'fail';
  await fetchTelemetry();
  await fetchTelemetry();
  assert.equal(isStandaloneOffline(state()), true);

  mode = 'ok';
  await selectConversation('conv-1');
  assert.equal(state().syncFailures, 0);
  assert.equal(state().isOffline, false);
  assert.equal(isStandaloneOffline(state()), false);

  mode = 'fail';
  await fetchTelemetry();
  await fetchTelemetry();
  assert.equal(isStandaloneOffline(state()), true);

  mode = 'ok';
  await selectConsumptionTimeRange('week');
  assert.equal(state().syncFailures, 0);
  assert.equal(state().isOffline, false);

  mode = 'fail';
  await fetchTelemetry();
  await fetchTelemetry();
  assert.equal(isStandaloneOffline(state()), true);

  mode = 'ok';
  await prefetchConsumptionPresets();
  assert.equal(state().syncFailures, 0);
  assert.equal(state().isOffline, false);
});

test('Offline state: 401 auth expiry pauses polling and switches banner to sign-in CTA, while MCP App cold-start 503 stays calm', async (testContext) => {
  testContext.after(installBrowser());
  testContext.mock.method(console, 'error', () => {});
  let reloadCalls = 0;
  window.location.reload = () => { reloadCalls += 1; };

  // 1. MCP App cold-start 503 (< 2 failures) does not enter offline error state
  window.__AG_MCP_APP_BRIDGE__ = {
    request: async () => {
      const err = new Error('Usage Monitor backend is starting up');
      err.httpStatus = 503;
      err.retryable = true;
      throw err;
    },
  };
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 1);
  assert.equal(telemetryStore.getState().syncState, 'idle');
  assert.equal(telemetryStore.getState().isOffline, false);
  delete window.__AG_MCP_APP_BRIDGE__;
  resetTelemetryForEndpointSwitch();

  // 2. Standalone browser 401 sets authExpired, stops polling, and shows Sign in CTA
  let fetchCalls = 0;
  window.fetch = async () => {
    fetchCalls += 1;
    return response(401, { error: 'Unauthorized' });
  };
  const stop = startAsyncTelemetryLoop(50);
  testContext.after(stop);
  await setImmediate();
  await setImmediate();
  assert.equal(telemetryStore.getState().authExpired, true);
  assert.equal(isStandaloneOffline(telemetryStore.getState()), true);
  const callsAfter401 = fetchCalls;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fetchCalls, callsAfter401, 'Polling must pause after 401 auth expiry');

  const banner = OfflineBanner({ onRetry() { assert.fail('Should reload instead of retrying'); } });
  testContext.after(() => banner.destroy());
  banner.update(telemetryStore.getState());
  assert.equal(banner.el.hasAttribute('hidden'), false);
  assert.equal(banner.el.querySelector('.app-offline-banner-text').textContent, 'Session expired. Please sign in again.');
  const actionBtn = banner.el.querySelector('.app-offline-banner-retry');
  assert.equal(actionBtn.textContent, 'Sign in');
  actionBtn.dispatchEvent({ type: 'click' });
  assert.equal(reloadCalls, 1);
});

test('Offline state: telemetry polling applies bounded backoff on >= 3 consecutive failures and resets on stop', async (testContext) => {
  const { createTelemetryPolling } = await import('../src/store/telemetryPolling.js');
  const prevDoc = globalThis.document;
  const mockDoc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  globalThis.document = mockDoc;
  testContext.after(() => { globalThis.document = prevDoc; });

  const scheduledDelays = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, delay) => {
    scheduledDelays.push(delay);
    return { fn, delay };
  };
  globalThis.clearTimeout = () => {};
  testContext.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  let failures = 0;
  let authExpired = false;
  let stoppedCalls = 0;
  const poller = createTelemetryPolling({
    runPoll: async () => {},
    getContext: () => ({ telemetry: { runningConversations: [] }, activeForceCount: 0, consecutivePollFailures: failures, authExpired }),
    onStop: () => { stoppedCalls += 1; failures = 0; },
  });

  poller.start(2000);
  await Promise.resolve();
  stoppedCalls = 0;
  // failures=0 -> idle 6500ms
  assert.equal(scheduledDelays.at(-1), 6500);

  for (const [failCount, expectedDelay] of [[1, 2000], [2, 2000], [3, 4000], [4, 8000], [5, 15000], [8, 15000]]) {
    failures = failCount;
    poller.pause();
    poller.resume();
    assert.equal(scheduledDelays.at(-1), expectedDelay, `failures=${failCount}`);
  }
  mockDoc.hidden = true;
  poller.pause();
  poller.resume();
  assert.equal(scheduledDelays.at(-1), 30000, 'document.hidden backoff caps at 30s');

  const countBeforeAuthExpired = scheduledDelays.length;
  authExpired = true;
  poller.pause();
  poller.resume();
  assert.equal(scheduledDelays.length, countBeforeAuthExpired, 'authExpired pauses scheduling');

  poller.stop();
  assert.equal(stoppedCalls, 1);
  assert.equal(failures, 0);
});

test('Offline state: header shows the offline capsule only in standalone mode', (testContext) => {
  const restore = installBrowser();
  const header = TopSessionHeader();
  testContext.after(() => { header.destroy(); restore(); });
  const { statusTag } = header.refs;
  updateTelemetry(disconnected);
  assert.equal(statusTag.textContent, 'Offline');
  assert.equal(statusTag.querySelector('svg').dataset.iconName, 'wifi-off');
  assert.equal(statusTag.classList.contains('state-offline'), true);
  for (const className of ['state-running', 'state-synced', 'state-warn']) {
    assert.equal(statusTag.classList.contains(className), false);
  }
  assert.equal(statusTag.getAttribute('title'), 'Lost connection to the local service. Showing the last data received.');
  updateTelemetry({ syncState: 'syncing' });
  assert.equal(statusTag.textContent, 'Syncing');
  updateTelemetry({ syncState: 'synced', syncFailures: 0, isOffline: false });
  assert.equal(statusTag.textContent, 'Synced');
  assert.equal(statusTag.classList.contains('state-offline'), false);
  assert.equal(statusTag.hasAttribute('title'), false);

  document.documentElement.removeAttribute('data-standalone');
  updateTelemetry(disconnected);
  assert.equal(statusTag.textContent, 'Retrying');
  assert.equal(statusTag.classList.contains('state-warn'), true);
  assert.equal(statusTag.classList.contains('state-offline'), false);
  assert.equal(statusTag.hasAttribute('title'), false);
});

test('Offline state: banner guards undefined lastSyncOkAt, uses unique IDs, and reports connection history', (testContext) => {
  const restore = installBrowser();
  const lastSyncOkAt = new Date(2026, 0, 5, 9, 7).getTime();
  testContext.mock.timers.enable({ apis: ['Date'], now: lastSyncOkAt + 120000 });
  const onRetry = testContext.mock.fn();
  const banner = OfflineBanner({ onRetry });
  const secondBanner = OfflineBanner({ onRetry() {} });
  testContext.after(() => { banner.destroy(); secondBanner.destroy(); restore(); });
  const { el } = banner;
  const [row, detail] = el.children;
  const [warning, text, help, retry] = row.children;
  assert.notEqual(
    detail.getAttribute('id'),
    secondBanner.el.children[1].getAttribute('id'),
    'Each OfflineBanner instance gets a unique detail ID'
  );
  assert.equal(el.getAttribute('role'), 'status');
  assert.equal(el.getAttribute('aria-live'), 'polite');
  assert.equal(el.hasAttribute('hidden'), true);
  assert.equal(warning.dataset.iconName, 'warning');
  assert.equal(help.getAttribute('aria-controls'), detail.getAttribute('id'));
  assert.equal(retry.textContent, 'Retry');

  // Guard undefined lastSyncOkAt: NEVER renders NaNh ago
  banner.update({ syncState: 'error', syncFailures: 2, isOffline: true });
  assert.equal(el.hasAttribute('hidden'), false);
  assert.equal(text.textContent, 'Cannot reach the local service');
  assert.equal(help.getAttribute('title'), 'Connection lost. Retrying automatically (attempt 2).');

  banner.update({ ...disconnected, lastSyncOkAt });
  const detailText = 'Connection lost. Retrying automatically (attempt 2). Last success: 09:07.';
  assert.equal(text.textContent, 'Data updated 2m ago');
  assert.equal(help.getAttribute('title'), detailText);
  help.dispatchEvent({ type: 'click' });
  assert.equal(help.getAttribute('aria-expanded'), 'true');
  assert.equal(detail.hasAttribute('hidden'), false);
  assert.equal(detail.textContent, detailText);
  retry.dispatchEvent({ type: 'click' });
  assert.equal(onRetry.mock.callCount(), 1);
  banner.update({ ...disconnected, lastSyncOkAt, syncState: 'syncing' });
  assert.equal(el.hasAttribute('hidden'), false);
  assert.equal(retry.hasAttribute('disabled'), true);
  assert.equal(retry.classList.contains('is-spinning'), true);

  banner.update({ ...disconnected, lastSyncOkAt, syncState: 'idle', syncFailures: 0, isOffline: false });
  assert.equal(help.getAttribute('aria-expanded'), 'false');
  assert.equal(detail.hasAttribute('hidden'), true);
});

test('Offline state: banner refreshes age & language and stops ticking when hidden or destroyed', async (testContext) => {
  const restore = installBrowser();
  testContext.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 60000 });
  const banner = OfflineBanner({ onRetry() {} });
  testContext.after(() => { banner.destroy(); restore(); });
  const text = banner.el.querySelector('.app-offline-banner-text');
  const offline = { ...disconnected, lastSyncOkAt: 30000 };
  banner.update(offline);
  assert.equal(text.textContent, 'Data updated just now');
  testContext.mock.timers.tick(30000);
  assert.equal(text.textContent, 'Data updated 1m ago');
  testContext.mock.timers.setTime(7230000);
  testContext.mock.timers.tick(30000);
  assert.equal(text.textContent, 'Data updated 2h ago');
  setI18nLanguage('zh-CN');
  await Promise.resolve();
  assert.equal(text.textContent, '数据更新于2小时前');
  assert.equal(banner.el.querySelector('.app-offline-banner-retry').textContent, '重试');

  banner.update({ ...offline, syncState: 'idle', syncFailures: 0, isOffline: false });
  testContext.mock.timers.setTime(10830000);
  testContext.mock.timers.tick(30000);
  assert.equal(text.textContent, '数据更新于2小时前');
  banner.update(offline);
  assert.equal(text.textContent, '数据更新于3小时前');
  banner.destroy();
  testContext.mock.timers.setTime(14430000);
  testContext.mock.timers.tick(30000);
  setI18nLanguage('en-US');
  await Promise.resolve();
  assert.equal(text.textContent, '数据更新于3小时前');
});

test('Offline state: App keeps stale data marked during forced retry and clears it on success', async (testContext) => {
  const restore = installBrowser();
  testContext.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const app = App();
  testContext.after(() => { app.destroy(); restore(); });
  const banner = app.el.querySelector('.app-offline-banner');
  const position = app.el.children.indexOf(banner);
  assert.equal(app.el.children[position - 1].classList.contains('app-bridge-banner-slot'), true);
  assert.equal(app.el.children[position + 1].classList.contains('viewport-stage'), true);
  const isOffline = () => app.el.classList.contains('is-offline');
  assert.equal(isOffline(), false);

  updateTelemetry(disconnected);
  assert.equal(isOffline(), true);
  let requestUrl;
  const { promise, resolve } = Promise.withResolvers();
  window.fetch = async (url) => { requestUrl = url; return promise; };
  banner.querySelector('.app-offline-banner-retry').dispatchEvent({ type: 'click' });
  await Promise.resolve();
  assert.equal(new URL(requestUrl, 'http://localhost').searchParams.get('force'), '1');
  assert.equal(isOffline(), true);
  assert.equal(banner.hasAttribute('hidden'), false);
  assert.equal(banner.querySelector('.app-offline-banner-retry').hasAttribute('disabled'), true);

  testContext.mock.timers.tick(250);
  resolve(response());
  await setImmediate();
  assert.equal(isOffline(), false);
  assert.equal(banner.hasAttribute('hidden'), true);
  document.documentElement.removeAttribute('data-standalone');
  updateTelemetry(disconnected);
  assert.equal(isOffline(), false);
  assert.equal(banner.hasAttribute('hidden'), true);
});
