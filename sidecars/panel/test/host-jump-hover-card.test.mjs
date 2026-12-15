/**
 * @fileoverview 在线会话「在 Antigravity 中打开」跳转与可悬停速览卡（操作条 / 固定）回归测试。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { WINDOW_BRIDGE_KEY } from '../shared/window-bridge-protocol.mjs';
import {
  canNavigateHostConversation,
  navigateHostToConversation,
} from '../src/core/hostNavigation.js';

import { createMockDom } from './mock-dom.mjs';

const CONV_A = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
const CONV_B = 'bbbbbbbb-2222-3333-4444-cccccccccccc';
const CONV_STALE = '99999999-8888-7777-6666-555555555555';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 安装一个最小宿主环境（`globalThis.window` / `document`），返回可观测的导航记录与还原函数。
 */
function installHostEnv({
  pathname = `/c/${CONV_A}`,
  search = '',
  protocol = 'https:',
  bridge = { port: 49236, token: 'tok-nav' },
  historyState = { __TSR_index: 3, key: 'k0', __TSR_key: 'k0' },
} = {}) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    PopStateEvent: globalThis.PopStateEvent,
  };
  const dom = createMockDom();
  const location = { pathname, search, protocol };
  const pushCalls = [];
  const dispatched = [];
  const history = {
    state: historyState,
    pushState(state, _unused, url) {
      pushCalls.push({ state, url: String(url) });
      const [nextPath, nextSearch = ''] = String(url).split('?');
      location.pathname = nextPath;
      location.search = nextSearch ? `?${nextSearch}` : '';
      history.state = state;
    },
  };
  globalThis.PopStateEvent = class {
    constructor(type, init = {}) {
      this.type = type;
      this.state = init.state;
    }
  };
  globalThis.document = dom.document;
  globalThis.window = {
    location,
    history,
    document: dom.document,
    dispatchEvent(ev) {
      dispatched.push(ev);
      return true;
    },
    ...(bridge ? { [WINDOW_BRIDGE_KEY]: bridge } : {}),
  };

  const addRow = (cascadeId, { testId = 'conversation-row-sidebar', selected = false, onClick } = {}) => {
    const row = dom.makeElement('div');
    row.setAttribute('data-testid', testId);
    row.setAttribute('data-cascade-id', cascadeId);
    row.setAttribute('data-selected', selected ? 'true' : 'false');
    const link = dom.makeElement('a');
    link.setAttribute('href', `/c/${cascadeId}`);
    link.clickCount = 0;
    link.click = () => {
      link.clickCount += 1;
      onClick?.();
    };
    row.appendChild(link);
    dom.body.appendChild(row);
    return { row, link };
  };
  const addView = (cascadeId) => {
    const view = dom.makeElement('div');
    view.setAttribute('data-testid', 'conversation-view');
    view.setAttribute('data-cascade-id', cascadeId);
    view.setRect({ left: 0, right: 400, top: 0, bottom: 600, width: 400, height: 600 });
    dom.body.appendChild(view);
    return view;
  };

  return {
    dom,
    location,
    history,
    pushCalls,
    dispatched,
    addRow,
    addView,
    restore() {
      for (const [key, val] of Object.entries(prev)) {
        if (val === undefined) delete globalThis[key];
        else globalThis[key] = val;
      }
    },
  };
}

test('hostNavigation only offers in-page conversation jumps inside the host conversation SPA', async () => {
  const noBridge = installHostEnv({ bridge: null });
  try {
    assert.equal(canNavigateHostConversation(), false, 'Sidebar webview / plain page without bridge is unsupported');
    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: false, method: '', reason: 'unsupported' });
  } finally {
    noBridge.restore();
  }

  const workbenchProtocol = installHostEnv({ protocol: 'vscode-file:' });
  try {
    assert.equal(canNavigateHostConversation(), false, 'IDE workbench top window (vscode-file://) is unsupported');
  } finally {
    workbenchProtocol.restore();
  }

  const workbenchDom = installHostEnv();
  try {
    const wb = workbenchDom.dom.makeElement('div');
    wb.className = 'monaco-workbench';
    workbenchDom.dom.body.appendChild(wb);
    assert.equal(canNavigateHostConversation(), false, '.monaco-workbench hosts cannot switch the isolated chat frame');
  } finally {
    workbenchDom.restore();
  }

  const app = installHostEnv();
  try {
    assert.equal(canNavigateHostConversation(), true);
    assert.deepEqual(await navigateHostToConversation('not-a-uuid'), { ok: false, method: '', reason: 'invalid' });
    assert.deepEqual(await navigateHostToConversation('current'), { ok: false, method: '', reason: 'invalid' });
    assert.deepEqual(
      await navigateHostToConversation(CONV_A.toUpperCase()),
      { ok: true, method: 'current' },
      'Already-open conversation is a no-op success'
    );
    assert.equal(app.pushCalls.length, 0);
  } finally {
    app.restore();
  }
});

test('hostNavigation activates the native sidebar row first and prefers the sidebar list over history rows', async () => {
  const env = installHostEnv();
  try {
    env.addRow(CONV_A, { selected: true });
    const historyRow = env.addRow(CONV_B, {
      testId: 'conversation-row-history',
      onClick: () => {
        env.location.pathname = `/c/${CONV_B}`;
      },
    });
    const sidebarRow = env.addRow(CONV_B, {
      onClick: () => {
        env.location.pathname = `/c/${CONV_B}`;
      },
    });

    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: true, method: 'link' });
    assert.equal(sidebarRow.link.clickCount, 1, 'Sidebar row link receives the click');
    assert.equal(historyRow.link.clickCount, 0);
    assert.equal(env.pushCalls.length, 0, 'History API untouched when the host handled the click');
    assert.equal(env.dispatched.length, 0);
  } finally {
    env.restore();
  }
});

test('hostNavigation only activates same-origin conversation links outside the sidebar list', async () => {
  const env = installHostEnv();
  try {
    const mkLink = (href, extra = {}) => {
      const link = env.dom.makeElement('a');
      link.setAttribute('href', href);
      for (const [k, v] of Object.entries(extra)) link.setAttribute(k, v);
      link.clickCount = 0;
      link.click = () => {
        link.clickCount += 1;
        env.location.pathname = `/c/${CONV_B}`;
      };
      env.dom.body.appendChild(link);
      return link;
    };
    const external = mkLink(`https://example.com/c/${CONV_B}`);
    const protocolRelative = mkLink(`//example.com/c/${CONV_B}`);
    const newTab = mkLink(`/c/${CONV_B}`, { target: '_blank' });
    const inApp = mkLink(`/c/${CONV_B}?project=p1`);

    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: true, method: 'link' });
    assert.equal(inApp.clickCount, 1);
    assert.equal(external.clickCount + protocolRelative.clickCount + newTab.clickCount, 0);
  } finally {
    env.restore();
  }
});

test('hostNavigation falls back to History API with router-shaped state and preserved search params', async () => {
  const tsr = installHostEnv({ search: '?project=p1&q=needle&tab=files&focused=1' });
  try {
    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: true, method: 'history' });
    assert.equal(tsr.pushCalls.length, 1);
    assert.equal(tsr.pushCalls[0].url, `/c/${CONV_B}?project=p1`, 'Transient q/tab/focused params are dropped');
    assert.equal(tsr.pushCalls[0].state.__TSR_index, 4, 'TanStack history index advances by one');
    assert.equal(tsr.pushCalls[0].state.key, tsr.pushCalls[0].state.__TSR_key);
    assert.equal(tsr.dispatched.length, 0, 'Routers that patch pushState need no synthetic popstate');
  } finally {
    tsr.restore();
  }

  const plain = installHostEnv({ historyState: null });
  try {
    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: true, method: 'history' });
    assert.equal(plain.pushCalls[0].url, `/c/${CONV_B}`);
    assert.equal(plain.pushCalls[0].state, null);
    assert.equal(plain.dispatched.length, 1, 'popstate-driven routers are notified');
    assert.equal(plain.dispatched[0].type, 'popstate');
  } finally {
    plain.restore();
  }

  // A row click the host ignores must not strand the user: History API takes over after the settle window.
  const ignored = installHostEnv();
  try {
    const row = ignored.addRow(CONV_B);
    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: true, method: 'history' });
    assert.equal(row.link.clickCount, 1);
    assert.equal(ignored.pushCalls.length, 1);
  } finally {
    ignored.restore();
  }
});

test('hostNavigation never rewrites a stale embedded chat frame URL and confirms jumps via live DOM', async () => {
  const bridge = { port: 49236, token: 'tok-nav', isIdeChatFrame: true };
  const stale = installHostEnv({
    pathname: `/c/${CONV_STALE}`,
    search: '?extensionView=true',
    protocol: 'http:',
    bridge,
  });
  try {
    stale.addView(CONV_A);
    assert.equal(canNavigateHostConversation(), true);
    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: false, method: '', reason: 'unconfirmed' });
    assert.equal(stale.pushCalls.length, 0, 'Stale pathname means the frame is not URL-routed');
  } finally {
    stale.restore();
  }

  const live = installHostEnv({
    pathname: `/c/${CONV_STALE}`,
    search: '?extensionView=true',
    protocol: 'http:',
    bridge,
  });
  try {
    const view = live.addView(CONV_A);
    live.addRow(CONV_B, { onClick: () => view.setAttribute('data-cascade-id', CONV_B) });
    assert.deepEqual(await navigateHostToConversation(CONV_B), { ok: true, method: 'link' });
    assert.equal(live.pushCalls.length, 0);
  } finally {
    live.restore();
  }
});

/**
 * 在 `vm` 沙箱内运行编译产物 `app.js`，挂载双栖顶栏外壳。
 */
async function mountCompiledOverlay() {
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  const { document: mockDocument, body, makeElement } = createMockDom({
    defaultRect: { left: 900, right: 1080, top: 6, bottom: 32, width: 180, height: 26 },
  });
  const winListeners = new Map();
  const dispatchWin = (type, ev) => {
    for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
  };
  const titlebar = makeElement('div');
  titlebar.className = 'flex items-center @container/titlebar';
  const titleRight = makeElement('div');
  titleRight.className = 'flex items-center gap-1';
  titlebar.appendChild(titleRight);
  body.appendChild(titlebar);

  const settings = {
    language: 'en-US',
    themeAccent: 'host',
    fontScale: 'md',
    pluginUpdateMode: 'manual',
    autoUpdatePlugin: false,
    windowMountMode: 'dual',
    enableWindowOverlay: true,
    showTopbarMultiSession: true,
    contextAgentMode: 'main',
    topbarCapsuleSlots: ['tps', 'ttft', 'context'],
    capsuleHoverMode: 'all',
    hoverModules: ['metrics', 'context'],
    overviewModules: ['metrics', 'context'],
    overviewMetrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
    stepTableColumns: ['step', 'model', 'tps', 'ttft', 'tokens_combo', 'cache', 'cost'],
  };
  const titles = { [CONV_A]: 'Audio Multimodal', [CONV_B]: 'Billing Refactor' };
  const mkRunning = (cascadeId) => ({
    cascadeId,
    title: titles[cascadeId],
    isRunning: true,
    isMainRunning: true,
    latestTokPerSec: 42,
    contextUsedPct: 30,
    mainActivity: {
      phase: 'tool',
      actionKey: 'edit_file',
      label: 'Editing file',
      detail: 'main.js',
      stepProgress: '1/3',
      startedAtMs: Date.now() - 4000,
      signature: `edit:${cascadeId}`,
    },
    subagentCount: 0,
    runningSubagentCount: 0,
    subagents: [],
  });
  const buildPayload = (conversationId) => {
    const activeId = conversationId === CONV_B ? CONV_B : CONV_A;
    return {
      bundleVersion: 'ver-host-jump',
      settings: { ...settings },
      quotas: { pools: [] },
      conversations: [
        { cascadeId: CONV_A, title: titles[CONV_A], stepCount: 3 },
        { cascadeId: CONV_B, title: titles[CONV_B], stepCount: 5 },
      ],
      runningConversations: [mkRunning(CONV_A), mkRunning(CONV_B)],
      activeConversation: {
        cascadeId: activeId,
        title: titles[activeId],
        isRunning: true,
        stepCount: 3,
        latestTokPerSec: 42,
        avgTokPerSec: 40,
        latestTtftSec: 0.6,
        context: { totalTokens: 51200, limitTokens: 256000, compactionLimitTokens: 256000, usedPct: 20 },
        agents: [],
        recentSteps: [],
      },
      consumption: { range: '7d', summary: {}, trendSeries: [], topModels: [], topConversations: [] },
    };
  };

  const mockLocation = {
    protocol: 'https:',
    pathname: `/c/${CONV_A}`,
    search: '',
    href: `https://127.0.0.1/c/${CONV_A}`,
  };
  const pushCalls = [];
  const telemetryRequests = [];
  const control = { failPush: false };
  const mockHistory = {
    state: { __TSR_index: 0, key: 'init', __TSR_key: 'init' },
    pushState(state, _unused, url) {
      if (control.failPush) throw new Error('SecurityError');
      pushCalls.push({ state, url: String(url) });
      mockLocation.pathname = String(url).split('?')[0];
      mockHistory.state = state;
    },
  };
  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    location: mockLocation,
    history: mockHistory,
    document: mockDocument,
    __AGUsageMonitorBridge: { port: 49236, token: 'tok-jump', version: 'ver-host-jump', platform: 'darwin' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent: () => true,
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', visibility: 'visible' }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    fetch: async (url, opts = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('/styles.css')) {
        return { ok: true, status: 200, text: async () => stylesCss };
      }
      if (urlStr.includes('/api/settings') && String(opts.method || '').toUpperCase() === 'POST') {
        Object.assign(settings, JSON.parse(opts.body || '{}'));
        return { ok: true, status: 200, json: async () => ({ ok: true, settings: { ...settings } }) };
      }
      const conversationId = new URL(urlStr).searchParams.get('conversationId') || '';
      if (urlStr.includes('/api/telemetry')) {
        telemetryRequests.push({ conversationId, force: urlStr.includes('force=1') });
      }
      return { ok: true, status: 200, json: async () => buildPayload(conversationId) };
    },
  };
  mockWindow.window = mockWindow;
  mockWindow.globalThis = mockWindow;

  const sandbox = vm.createContext({
    window: mockWindow,
    globalThis: mockWindow,
    document: mockDocument,
    location: mockLocation,
    navigator: {},
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: mockWindow.fetch,
    console,
  });
  vm.runInContext(appJs, sandbox);
  await sleep(60);

  const ov = mockWindow.__AGUsageMonitorOverlay;
  const capsuleHost = mockDocument.getElementById('ag-usage-monitor-capsule');
  const portalHost = mockDocument.getElementById('ag-usage-monitor-portal');
  return {
    ov,
    body,
    mockDocument,
    dispatchWin,
    control,
    pushCalls,
    telemetryRequests,
    capsuleHost,
    capsuleBtn: capsuleHost.shadowRoot.querySelector('.wm-capsule-btn'),
    multiBtn: capsuleHost.shadowRoot.querySelector('.wm-multi-btn'),
    multiPanelEl: portalHost.shadowRoot.querySelector('.wm-multi-panel'),
    hoverTipEl: portalHost.shadowRoot.querySelector('.wm-hover-tip'),
    popoverEl: portalHost.shadowRoot.querySelector('.wm-popover-panel'),
  };
}

const clickEvent = () => ({ type: 'click', stopPropagation() {}, preventDefault() {} });

test('Running sessions panel cards default to jumping in Antigravity and expose larger jump/inspect action icons', async () => {
  const ctx = await mountCompiledOverlay();
  const { ov, multiBtn, multiPanelEl, pushCalls } = ctx;
  const cardFor = (title) =>
    multiPanelEl
      .querySelectorAll('.live-task-card')
      .find((card) => card.querySelector('.live-task-title').textContent === title);
  try {
    assert.ok(ov, 'Overlay initialized');
    multiBtn.dispatchEvent({ type: 'mouseenter', clientX: 930, clientY: 18 });
    assert.equal(ov.isMultiHoverOpen(), true);

    const cardA = cardFor('Audio Multimodal');
    const cardB = cardFor('Billing Refactor');
    const jumpA = cardA.querySelector('.live-task-jump');
    const jumpB = cardB.querySelector('.live-task-jump');
    const inspectA = cardA.querySelector('.live-task-inspect');
    const inspectB = cardB.querySelector('.live-task-inspect');
    assert.ok(jumpA && jumpB, 'Every running session card carries a host-jump button');
    assert.ok(inspectA && inspectB, 'Every running session card carries a monitor-inspect button');
    assert.equal(
      cardB.querySelector('.live-task-header-right').children.at(-1),
      cardB.querySelector('.live-task-actions'),
      'Action group sits at the far right of the card header'
    );
    assert.equal(cardA.classList.contains('is-clickable'), false);
    assert.equal(cardA.classList.contains('is-host-current'), true);
    assert.equal(cardB.classList.contains('is-clickable'), true);
    assert.equal(jumpA.hasAttribute('hidden'), false);
    assert.equal(jumpA.classList.contains('is-current'), true, 'Conversation already open in this window is marked current');
    assert.equal(jumpA.getAttribute('aria-disabled'), 'true');
    assert.equal(jumpB.classList.contains('is-current'), false);
    assert.equal(jumpB.getAttribute('title'), 'Open session in Antigravity: Billing Refactor');
    assert.equal(inspectB.getAttribute('title'), 'Inspect session in monitor: Billing Refactor');
    assert.equal(cardA.querySelector('.wm-session-tag').hasAttribute('hidden'), false, '[Here] tag marks the host conversation');

    // The current conversation's card & jump button are inert for host navigation.
    cardA.onclick(clickEvent());
    jumpA.onclick(clickEvent());
    await sleep(20);
    assert.equal(pushCalls.length, 0);
    assert.equal(ov.isMultiOpen(), true);

    // Default card click navigates the host router and dismisses the hover-opened panel; the monitor popover stays closed.
    cardB.onclick(clickEvent());
    await sleep(80);
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].url, `/c/${CONV_B}`);
    assert.equal(pushCalls[0].state.__TSR_index, 1);
    assert.equal(ov.isMultiOpen(), false, 'Hover-opened panel closes after the jump');
    assert.equal(ov.isOpen(), false, 'Jump does not open the plugin monitor popover');
    assert.equal(
      ctx.telemetryRequests.at(-1).conversationId,
      CONV_B,
      'Monitor follows the host route to the opened conversation'
    );

    // A pinned panel stays open across jumps and re-marks the current conversation in place.
    multiBtn.dispatchEvent(clickEvent());
    assert.equal(ov.isMultiPinnedOpen(), true);
    await sleep(40);
    assert.equal(cardFor('Billing Refactor').querySelector('.live-task-jump').classList.contains('is-current'), true);
    const jumpBackA = cardFor('Audio Multimodal').querySelector('.live-task-jump');
    assert.equal(jumpBackA.classList.contains('is-current'), false);
    jumpBackA.onclick(clickEvent());
    await sleep(80);
    assert.equal(pushCalls.at(-1).url, `/c/${CONV_A}`);
    assert.equal(ov.isMultiPinnedOpen(), true, 'Pinned panel survives the jump');
    assert.equal(cardFor('Audio Multimodal').querySelector('.live-task-jump').classList.contains('is-current'), true);
    assert.equal(cardFor('Billing Refactor').querySelector('.live-task-jump').classList.contains('is-current'), false);

    // Inspect icon click opens the plugin monitor popover without navigating the host.
    const pushCountBefore = pushCalls.length;
    cardFor('Billing Refactor').querySelector('.live-task-inspect').onclick(clickEvent());
    await sleep(40);
    assert.equal(ov.isOpen(), true, 'Inspect icon click opens the monitor popover');
    assert.equal(pushCalls.length, pushCountBefore, 'Inspect icon click never navigates the host');

    // A jump the host rejects is reported on the button instead of failing silently.
    ov.close();
    multiBtn.dispatchEvent(clickEvent());
    await sleep(40);
    ctx.control.failPush = true;
    const failingJump = cardFor('Billing Refactor').querySelector('.live-task-jump');
    failingJump.onclick(clickEvent());
    await sleep(60);
    assert.equal(failingJump.classList.contains('is-failed'), true);
    assert.equal(failingJump.classList.contains('is-pending'), false);
    assert.equal(
      failingJump.getAttribute('title'),
      'Could not jump to this session. Open it from the conversation list instead.'
    );
    assert.equal(pushCalls.length, pushCountBefore);
    assert.equal(ov.isMultiPinnedOpen(), true, 'Panel stays open so the failure is visible');
  } finally {
    ov?.dispose?.();
  }
});

test('Capsule hover card stays open while the pointer is on it, can be pinned, and exposes quick actions', async () => {
  const ctx = await mountCompiledOverlay();
  const { ov, body, mockDocument, dispatchWin, capsuleHost, capsuleBtn, multiBtn, hoverTipEl, multiPanelEl, pushCalls } = ctx;
  // Capsule 900..1080 x 6..32, hover card right-aligned below it with a 6px gap.
  capsuleBtn.setRect({ left: 900, right: 1080, top: 6, bottom: 32, width: 180, height: 26 });
  hoverTipEl.setRect({ left: 558, right: 1080, top: 38, bottom: 420, width: 522, height: 382 });
  const move = (x, y) => dispatchWin('pointermove', { type: 'pointermove', clientX: x, clientY: y });
  const openHover = () => {
    capsuleBtn.dispatchEvent({ type: 'mouseenter', clientX: 960, clientY: 18 });
    assert.equal(ov.isHoverOpen(), true, 'Hover card opens on capsule mouseenter');
  };
  const actionBtn = (cls) => hoverTipEl.querySelector(`.wm-hover-action-${cls}`);
  try {
    assert.match(
      fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8'),
      /\.wm-hover-tip\s*\{[^}]*pointer-events:\s*auto;[^}]*-webkit-app-region:\s*no-drag;/,
      'Floating hover card accepts pointer input and is excluded from the window drag region'
    );
    assert.equal(hoverTipEl.children.length, 3, 'Update banner + widgets host + action bar');
    const actionsEl = hoverTipEl.querySelector('.wm-hover-actions');
    assert.equal(actionsEl.getAttribute('role'), 'toolbar');
    assert.deepEqual(
      actionsEl.querySelectorAll('.wm-hover-action-view').map((b) => b.getAttribute('data-view')),
      ['overview', 'consumption', 'steps', 'settings']
    );

    // 1. Pointer travels capsule -> gap -> card without the card vanishing.
    openHover();
    capsuleBtn.dispatchEvent({ type: 'mouseleave', clientX: 1000, clientY: 34 });
    move(1000, 35);
    await sleep(220);
    assert.equal(ov.isHoverOpen(), true, 'Gap corridor between capsule and card keeps the card open');
    hoverTipEl.dispatchEvent({ type: 'mouseenter', clientX: 800, clientY: 60 });
    move(700, 300);
    await sleep(220);
    assert.equal(ov.isHoverOpen(), true, 'Pointer resting on the card keeps it open');
    mockDocument.dispatchEvent({ type: 'mousedown', target: body, composedPath: () => [hoverTipEl, body] });
    assert.equal(ov.isHoverOpen(), true, 'Clicking inside the card does not dismiss it');

    // 2. Leaving the hover zone closes after a short grace period, and re-entering cancels the pending close.
    hoverTipEl.dispatchEvent({ type: 'mouseleave', clientX: 300, clientY: 500 });
    assert.equal(ov.isHoverOpen(), true, 'Close is deferred by the grace period');
    hoverTipEl.dispatchEvent({ type: 'mouseenter', clientX: 700, clientY: 300 });
    move(700, 300);
    await sleep(220);
    assert.equal(ov.isHoverOpen(), true, 'Re-entering within the grace period cancels the close');
    move(300, 500);
    await sleep(220);
    assert.equal(ov.isHoverOpen(), false, 'Card closes once the pointer stays outside the hover zone');

    // 3. Pinning keeps the card through pointer leave / viewport leave / blur until an explicit dismiss.
    openHover();
    const pinBtn = actionBtn('pin');
    assert.equal(pinBtn.getAttribute('aria-pressed'), 'false');
    pinBtn.dispatchEvent(clickEvent());
    assert.equal(ov.isHoverPinnedOpen(), true);
    assert.equal(pinBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(pinBtn.classList.contains('is-active'), true);
    assert.equal(pinBtn.getAttribute('title'), 'Unpin');
    move(200, 600);
    await sleep(220);
    assert.equal(ov.isHoverOpen(), true, 'Pinned card ignores pointer leave');
    mockDocument.dispatchEvent({ type: 'mouseleave', relatedTarget: null });
    dispatchWin('blur', { type: 'blur' });
    assert.equal(ov.isHoverPinnedOpen(), true, 'Pinned card survives viewport leave and window blur');
    multiBtn.dispatchEvent({ type: 'mouseenter', clientX: 930, clientY: 18 });
    assert.equal(ov.isMultiOpen(), false, 'Hovering the sessions button does not steal a pinned card');
    assert.equal(ov.isHoverPinnedOpen(), true);

    move(200, 600);
    pinBtn.dispatchEvent(clickEvent());
    assert.equal(ov.isHoverPinnedOpen(), false, 'Unpin returns to hover behavior');
    assert.equal(ov.isHoverOpen(), true);
    await sleep(220);
    assert.equal(ov.isHoverOpen(), false, 'Unpinned card closes when the pointer is already outside');

    openHover();
    actionBtn('pin').dispatchEvent(clickEvent());
    mockDocument.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(ov.isHoverOpen(), false, 'Escape closes a pinned card');
    assert.equal(ov.isHoverPinnedOpen(), false);

    openHover();
    actionBtn('pin').dispatchEvent(clickEvent());
    mockDocument.dispatchEvent({ type: 'mousedown', target: capsuleHost, composedPath: () => [capsuleBtn, capsuleHost] });
    assert.equal(ov.isHoverPinnedOpen(), true);
    mockDocument.dispatchEvent({ type: 'mousedown', target: body, composedPath: () => [body] });
    assert.equal(ov.isHoverOpen(), false, 'Outside mousedown closes a pinned card');
    openHover();
    assert.equal(ov.isHoverPinnedOpen(), false, 'Pin state resets after the card closes');

    // 4. Refresh action forces a telemetry fetch without closing the card.
    const forcedBefore = ctx.telemetryRequests.filter((r) => r.force).length;
    actionBtn('refresh').dispatchEvent(clickEvent());
    await sleep(40);
    assert.equal(ctx.telemetryRequests.filter((r) => r.force).length, forcedBefore + 1);
    assert.equal(ov.isHoverOpen(), true);

    // 5. Jump action appears only while the monitor inspects a conversation other than the host's.
    const jumpBtn = actionBtn('jump');
    assert.equal(jumpBtn.hasAttribute('hidden'), true, 'No jump action while monitor and host show the same conversation');
    mockDocument.dispatchEvent({ type: 'keydown', key: 'Escape' });
    multiBtn.dispatchEvent(clickEvent());
    multiPanelEl
      .querySelectorAll('.live-task-card')
      .find((card) => card.querySelector('.live-task-title').textContent === 'Billing Refactor')
      .querySelector('.live-task-inspect')
      .onclick(clickEvent());
    await sleep(60);
    assert.equal(ov.isOpen(), true);
    ov.close();
    openHover();
    assert.equal(jumpBtn.hasAttribute('hidden'), false, 'Jump action offered for the inspected conversation');
    assert.equal(jumpBtn.getAttribute('title'), 'Open session in Antigravity: Billing Refactor');
    jumpBtn.dispatchEvent(clickEvent());
    await sleep(80);
    assert.equal(pushCalls.at(-1).url, `/c/${CONV_B}`);
    assert.equal(jumpBtn.hasAttribute('hidden'), true, 'Jump action hides once the host shows that conversation');
    assert.equal(ov.isHoverOpen(), true, 'Card stays open after jumping');

    // 6. View shortcuts open the full monitor on the requested tab.
    actionBtn('view[data-view="steps"]').dispatchEvent(clickEvent());
    await sleep(40);
    assert.equal(ov.isOpen(), true, 'View shortcut opens the monitor popover');
    assert.equal(ov.isHoverOpen(), false, 'Monitor popover replaces the hover card');
    assert.equal(
      ctx.popoverEl.querySelector('.pill-tab.is-active .pill-tab-label')?.textContent,
      'Steps',
      'Monitor lands on the requested tab'
    );
  } finally {
    ov?.dispose?.();
  }
});
