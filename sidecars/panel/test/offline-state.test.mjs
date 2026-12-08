import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { App } from '../src/App.js';
import { OfflineBanner, isStandaloneOffline } from '../src/components/layout/OfflineBanner.js';
import { TopSessionHeader } from '../src/components/layout/TopSessionHeader.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { fetchTelemetry, resetTelemetryForEndpointSwitch, selectConversation } from '../src/store/telemetryActions.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { createMockDom } from './mock-dom.mjs';

const updateTelemetry = (patch) => telemetryStore.setState(patch, { sync: true });
const response = (status = 200) => ({ ok: status === 200, status, json: async () => ({}) });
const disconnected = { syncState: 'error', syncFailures: 2, lastSyncOkAt: 0 };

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
    location: { pathname: '/' },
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
    resetTelemetryForEndpointSwitch();
    updateTelemetry(previousTelemetry);
    uiStore.setState(previousUi, { sync: true });
    i18nStore.setState(previousI18n, { sync: true });
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  };
}

test('Offline state: detects only standalone failures and remains offline during retry', (testContext) => {
  testContext.after(installBrowser());
  assert.equal(isStandaloneOffline(disconnected), true);
  assert.equal(isStandaloneOffline(disconnected, { standalone: false }), false);
  document.documentElement.removeAttribute('data-standalone');
  assert.equal(isStandaloneOffline(disconnected), false);
  const standalone = { standalone: true };
  assert.equal(isStandaloneOffline({ syncState: 'idle', syncFailures: 1 }, standalone), false);
  assert.equal(isStandaloneOffline({ syncState: 'syncing', syncFailures: 0 }, standalone), false);
  assert.equal(isStandaloneOffline({ syncState: 'syncing', syncFailures: 2 }, standalone), true);
});

test('Offline state: poll and force successes record time and reset accumulated failures', async (testContext) => {
  testContext.after(installBrowser());
  testContext.mock.timers.enable({ apis: ['Date'], now: 1000 });
  testContext.mock.method(console, 'error', () => {});
  let status = 200;
  window.fetch = async () => {
    testContext.mock.timers.tick(250);
    return response(status);
  };

  await fetchTelemetry();
  const firstSuccess = telemetryStore.getState().lastSyncOkAt;
  assert.equal(firstSuccess, 1250);
  status = 503;
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 1);
  assert.equal(telemetryStore.getState().syncState, 'idle');
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 2);
  assert.equal(telemetryStore.getState().syncState, 'error');
  assert.equal(telemetryStore.getState().lastSyncOkAt, firstSuccess);

  status = 200;
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().lastSyncOkAt, 2000);
  assert.equal(telemetryStore.getState().syncFailures, 0);
  status = 503;
  await fetchTelemetry({ force: true });
  assert.equal(telemetryStore.getState().syncFailures, 1);
  status = 200;
  await fetchTelemetry({ force: true });
  assert.equal(telemetryStore.getState().lastSyncOkAt, 2500);
  assert.equal(telemetryStore.getState().syncFailures, 0);

  status = 503;
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().syncFailures, 1);
  resetTelemetryForEndpointSwitch();
  assert.equal(telemetryStore.getState().lastSyncOkAt, 0);
  assert.equal(telemetryStore.getState().syncFailures, 0);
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

test('Offline state: a successful conversation switch also proves the service is reachable', async (testContext) => {
  testContext.after(installBrowser());
  testContext.mock.timers.enable({ apis: ['Date'], now: 1000 });
  testContext.mock.method(console, 'error', () => {});
  let status = 200;
  window.fetch = async () => {
    testContext.mock.timers.tick(250);
    return response(status);
  };
  const state = () => telemetryStore.getState();

  await fetchTelemetry();
  status = 503;
  await fetchTelemetry();
  await fetchTelemetry();
  assert.equal(state().syncFailures, 2);
  assert.equal(isStandaloneOffline(state()), true);

  status = 200;
  await selectConversation('conv-1');
  assert.equal(state().syncFailures, 0);
  assert.equal(state().syncState, 'idle');
  assert.equal(state().lastSyncOkAt, 2000);
  assert.equal(isStandaloneOffline(state()), false);

  status = 503;
  await fetchTelemetry();
  assert.equal(state().syncFailures, 1);
  assert.equal(state().syncState, 'idle');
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
  updateTelemetry({ syncState: 'synced', syncFailures: 0 });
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

test('Offline state: banner reports connection history and exposes a retry button', (testContext) => {
  const restore = installBrowser();
  const lastSyncOkAt = new Date(2026, 0, 5, 9, 7).getTime();
  testContext.mock.timers.enable({ apis: ['Date'], now: lastSyncOkAt + 120000 });
  const onRetry = testContext.mock.fn();
  const banner = OfflineBanner({ onRetry });
  testContext.after(() => { banner.destroy(); restore(); });
  const { el } = banner;
  const [row, detail] = el.children;
  const [warning, text, help, retry] = row.children;
  assert.equal(el.getAttribute('role'), 'status');
  assert.equal(el.getAttribute('aria-live'), 'polite');
  assert.equal(el.hasAttribute('hidden'), true);
  assert.equal(row.classList.contains('app-offline-banner-row'), true);
  assert.equal(warning.dataset.iconName, 'warning');
  assert.equal(help.getAttribute('type'), 'button');
  assert.equal(help.getAttribute('aria-label'), 'Connection details');
  assert.equal(help.getAttribute('aria-expanded'), 'false');
  assert.equal(help.getAttribute('aria-controls'), detail.getAttribute('id'));
  assert.equal(detail.hasAttribute('hidden'), true);
  assert.equal(retry.getAttribute('type'), 'button');
  assert.equal(retry.textContent, 'Retry');

  banner.update(disconnected);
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
  assert.equal(detail.hasAttribute('hidden'), false);

  banner.update({ ...disconnected, lastSyncOkAt, syncState: 'idle', syncFailures: 0 });
  assert.equal(help.getAttribute('aria-expanded'), 'false');
  assert.equal(detail.hasAttribute('hidden'), true);
  help.dispatchEvent({ type: 'click' });
  help.dispatchEvent({ type: 'click' });
  assert.equal(help.getAttribute('aria-expanded'), 'false');
});

test('Offline state: banner refreshes its age and language and stops ticking when hidden or destroyed', async (testContext) => {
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

  banner.update({ ...offline, syncState: 'idle', syncFailures: 0 });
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
