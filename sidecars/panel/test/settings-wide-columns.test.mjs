import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as flushAsync } from 'node:timers/promises';
import { createMockDom } from './mock-dom.mjs';
import { i18nStore, setI18nLanguage, t } from '../src/i18n/index.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { buildStructurePreviewTelemetry } from '../src/components/settings/structurePreviewMock.js';
import { MountSettingsSection } from '../src/features/settings/MountSettingsSection.js';
import { SettingsView } from '../src/views/SettingsView.js';
import { SettingsGeneralTab } from '../src/views/settings/SettingsGeneralTab.js';
import { SettingsOtherTab } from '../src/views/settings/SettingsOtherTab.js';
import { SettingsAccountTab } from '../src/views/settings/SettingsAccountTab.js';
import { SessionManagerCard } from '../src/components/settings/SessionManagerCard.js';
import { SessionMigrationCard } from '../src/components/settings/SessionMigrationCard.js';

function makeJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function setupTestEnv(tc, { width = 1400, standalone = true, fetchHandler = null } = {}) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();
  const prevI18n = i18nStore.getState();

  const dom = createMockDom({
    onCreateElement(node) {
      node.focus = () => {
        dom.document.activeElement = node;
      };
    },
  });
  const { document } = dom;
  if (standalone) {
    document.documentElement.setAttribute('data-standalone', 'true');
  }

  const resizeListeners = new Set();
  const win = {
    innerWidth: width,
    innerHeight: 900,
    location: {
      pathname: '/',
      href: 'http://127.0.0.1:41234/',
      origin: 'http://127.0.0.1:41234',
      search: '',
    },
    addEventListener(type, fn) {
      if (type === 'resize') resizeListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'resize') resizeListeners.delete(fn);
    },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia(query) {
      const match = /\(min-width:\s*(\d+)px\)/.exec(String(query || ''));
      const minW = match ? Number(match[1]) : 0;
      return {
        get matches() {
          return win.innerWidth >= minW;
        },
        addEventListener() {},
        removeEventListener() {},
      };
    },
  };

  globalThis.document = document;
  globalThis.window = win;
  globalThis.fetch = async (url, opts = {}) => {
    const urlStr = String(url || '');
    if (typeof fetchHandler === 'function') {
      const custom = await fetchHandler(urlStr, opts);
      if (custom) return custom;
    }
    if (urlStr.includes('/api/host-i18n')) {
      return makeJsonResponse({ ok: true, locale: 'off', depth: 'light', packs: [] });
    }
    if (urlStr.includes('/api/local-sessions') || urlStr.includes('/api/sessions')) {
      return makeJsonResponse({
        ok: true,
        clients: [],
        sessions: [],
        counts: { total: 0, byClient: {} },
        runningClients: { checked: true },
        migrationCatalog: {
          available: false,
          clients: [],
          sessionsByClient: {},
          desktopProjects: [],
        },
      });
    }
    if (urlStr.includes('/api/developer-radar')) {
      return makeJsonResponse({ ok: true, enabled: true, reports: [], explorer: { models: [] } });
    }
    if (urlStr.includes('/api/accounts')) {
      return makeJsonResponse({
        ok: true,
        supported: true,
        riskLocked: false,
        accounts: [],
        actionNonce: 'nonce-default',
        security: { enabled: false, unlocked: true },
      });
    }
    return makeJsonResponse({ ok: true });
  };

  tc.after(() => {
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    i18nStore.setState(prevI18n, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  function setWidth(nextWidth) {
    win.innerWidth = nextWidth;
    for (const fn of [...resizeListeners]) fn();
  }

  return { document, window: win, setWidth };
}

function dispatchKey(el, key) {
  let prevented = false;
  el.dispatchEvent({
    type: 'keydown',
    key,
    target: el,
    preventDefault() {
      prevented = true;
    },
  });
  return prevented;
}

test('SettingsView side rail: primary/nested sync, developer dynamic experiments, ARIA disclosure & keyboard nav', async (tc) => {
  const { document } = setupTestEnv(tc);
  const baseSettings = {
    language: 'en-US',
    developerModeEnabled: true,
    riskyFeaturesEnabled: false,
    riskyAccountEnabled: false,
  };
  telemetryStore.setState(
    { telemetry: { endpoint: { id: 'local' }, settings: baseSettings } },
    { sync: true }
  );
  uiStore.setState(
    {
      activeView: 'settings',
      settingsSubTab: 'general',
      settingsStructureTab: 'mount',
      deepDeveloperUnlocked: true,
      monitorVisible: true,
    },
    { sync: true }
  );

  const view = SettingsView();
  const secondView = SettingsView();
  try {
    const rail = view.refs.sideRailNav;
    const railHost = view.refs.sideRailScrollbar.el;
    assert.ok(railHost.classList.contains('custom-scroll-host'));
    assert.ok(railHost.classList.contains('settings-side-rail-host'));
    assert.ok(rail.classList.contains('custom-scroll-content'));
    assert.equal(railHost.contains(rail), true);

    const primaryBtn = (key) => rail.querySelector(`[data-rail-tab="${key}"]`);
    const subBtn = (group, sub) =>
      rail.querySelector(`[data-rail-group="${group}"][data-rail-sub="${sub}"]`);

    // Instance-scoped sublist IDs wired via aria-controls + aria-expanded
    for (const groupKey of ['structure', 'sessions', 'developer']) {
      const btn1 = primaryBtn(groupKey);
      const btn2 = secondView.refs.sideRailNav.querySelector(`[data-rail-tab="${groupKey}"]`);
      const id1 = btn1.getAttribute('aria-controls');
      const id2 = btn2.getAttribute('aria-controls');
      assert.ok(id1 && id1.includes(groupKey), `${groupKey} button has scoped aria-controls`);
      assert.notEqual(id1, id2, `${groupKey} sublist id is unique per SettingsView instance`);
      const list1 = rail.querySelector(`#${id1}`);
      assert.ok(list1 && list1.classList.contains('settings-rail-sublist'));
      assert.equal(btn1.getAttribute('aria-expanded'), 'false');
      assert.equal(list1.hasAttribute('hidden'), true);
    }
    assert.equal(primaryBtn('general').hasAttribute('aria-expanded'), false);
    assert.equal(primaryBtn('general').hasAttribute('aria-controls'), false);

    // Switch to structure -> expands sublist + updates aria-expanded
    primaryBtn('structure').dispatchEvent({ type: 'click' });
    assert.equal(uiStore.getState().settingsSubTab, 'structure');
    assert.equal(primaryBtn('structure').getAttribute('aria-expanded'), 'true');
    assert.equal(subBtn('structure', 'mount').parentNode.hasAttribute('hidden'), false);
    assert.equal(subBtn('structure', 'mount').classList.contains('is-active'), true);

    // Keyboard navigation across visible items (skips hidden account & collapsed sessions/developer sublists)
    primaryBtn('general').focus();
    assert.equal(dispatchKey(primaryBtn('general'), 'ArrowDown'), true);
    assert.equal(document.activeElement, primaryBtn('structure'));

    assert.equal(dispatchKey(primaryBtn('structure'), 'ArrowDown'), true);
    assert.equal(document.activeElement, subBtn('structure', 'mount'));

    assert.equal(dispatchKey(subBtn('structure', 'mount'), 'End'), true);
    assert.equal(document.activeElement, primaryBtn('other'));

    assert.equal(dispatchKey(primaryBtn('other'), 'ArrowDown'), true);
    assert.equal(document.activeElement, primaryBtn('general'));

    assert.equal(dispatchKey(primaryBtn('general'), 'ArrowUp'), true);
    assert.equal(document.activeElement, primaryBtn('other'));

    assert.equal(dispatchKey(primaryBtn('other'), 'Home'), true);
    assert.equal(document.activeElement, primaryBtn('general'));

    // Sessions nested sub-item sync
    subBtn('sessions', 'migrate').dispatchEvent({ type: 'click' });
    assert.equal(uiStore.getState().settingsSubTab, 'sessions');
    assert.equal(view.refs.sessionsTab.refs.getActiveMode(), 'migrate');
    assert.equal(primaryBtn('sessions').getAttribute('aria-expanded'), 'true');
    assert.equal(primaryBtn('structure').getAttribute('aria-expanded'), 'false');
    assert.equal(subBtn('sessions', 'migrate').classList.contains('is-active'), true);

    // Developer dynamic experiments sub-item visibility
    primaryBtn('developer').dispatchEvent({ type: 'click' });
    assert.equal(primaryBtn('developer').getAttribute('aria-expanded'), 'true');
    assert.equal(subBtn('developer', 'changes').hasAttribute('hidden'), false);
    assert.equal(subBtn('developer', 'internals').hasAttribute('hidden'), false);
    assert.equal(
      subBtn('developer', 'experiments').hasAttribute('hidden'),
      true,
      'experiments sub-item stays hidden when riskyFeaturesEnabled is false'
    );

    telemetryStore.setState(
      {
        telemetry: {
          endpoint: { id: 'local' },
          settings: { ...baseSettings, riskyFeaturesEnabled: true },
        },
      },
      { sync: true }
    );
    assert.equal(
      subBtn('developer', 'experiments').hasAttribute('hidden'),
      false,
      'experiments sub-item becomes visible when riskyFeaturesEnabled turns true'
    );
    subBtn('developer', 'experiments').dispatchEvent({ type: 'click' });
    assert.equal(view.refs.developerTab.refs.getActiveMode(), 'experiments');
    assert.equal(subBtn('developer', 'experiments').classList.contains('is-active'), true);

    await flushAsync();
  } finally {
    view.destroy();
    secondView.destroy();
    await flushAsync();
  }
});

test('SettingsView side rail: switching settingsStructureTab syncs rail WITHOUT re-running structureTab.refs.renderSettings', async (tc) => {
  setupTestEnv(tc);
  telemetryStore.setState(
    {
      telemetry: {
        endpoint: { id: 'local' },
        settings: {
          language: 'en-US',
          hoverSyncOverviewMetrics: false,
          topbarCapsuleSlots: ['tps', 'ttft', 'context'],
        },
      },
    },
    { sync: true }
  );
  uiStore.setState(
    {
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'mount',
      monitorVisible: true,
    },
    { sync: true }
  );

  const view = SettingsView();
  try {
    let renderSettingsCalls = 0;
    const origRenderSettings = view.refs.structureTab.refs.renderSettings;
    view.refs.structureTab.refs.renderSettings = (...args) => {
      renderSettingsCalls += 1;
      return origRenderSettings(...args);
    };

    const rail = view.refs.sideRailNav;
    const subBtn = (sub) =>
      rail.querySelector(`[data-rail-group="structure"][data-rail-sub="${sub}"]`);

    assert.equal(subBtn('mount').classList.contains('is-active'), true);

    uiStore.setState({ settingsStructureTab: 'overview' }, { sync: true });
    assert.equal(
      renderSettingsCalls,
      0,
      'Store switch of settingsStructureTab must not re-run renderSettings'
    );
    assert.equal(subBtn('overview').classList.contains('is-active'), true);
    assert.equal(subBtn('mount').classList.contains('is-active'), false);
    assert.equal(view.refs.structureTab.refs.overviewSection.el.hasAttribute('hidden'), false);
    assert.equal(view.refs.structureTab.refs.mountSection.el.hasAttribute('hidden'), true);

    subBtn('steps').dispatchEvent({ type: 'click' });
    assert.equal(
      renderSettingsCalls,
      0,
      'Clicking structure rail subitem must not re-run renderSettings'
    );
    assert.equal(uiStore.getState().settingsStructureTab, 'steps');
    assert.equal(subBtn('steps').classList.contains('is-active'), true);
    assert.equal(view.refs.structureTab.refs.stepsSection.el.hasAttribute('hidden'), false);

    await flushAsync();
  } finally {
    view.destroy();
    await flushAsync();
  }
});

test('SettingsGeneralTab & SettingsOtherTab: pure CSS Grid keeps exact flat DOM node identity across 1200px', async (tc) => {
  const { setWidth } = setupTestEnv(tc, { width: 1024, standalone: true });

  const generalTab = SettingsGeneralTab({});
  const otherTab = SettingsOtherTab({});
  try {
    // General tab flat children & semantic classes + v1.6.8 updateChannelSelect preserved
    const generalChildrenBefore = [...generalTab.el.children];
    assert.equal(generalChildrenBefore.length, 3);
    assert.ok(generalTab.el.classList.contains('settings-general-stack'));
    assert.ok(generalChildrenBefore[0].classList.contains('settings-general-appearance'));
    assert.ok(generalChildrenBefore[1].classList.contains('settings-general-host-i18n'));
    assert.ok(generalChildrenBefore[2].classList.contains('settings-general-cloud'));
    assert.equal(generalTab.el.querySelector('.settings-col'), null);
    assert.ok(generalTab.refs.updateChannelSelect?.el, 'v1.6.8 updateChannelSelect preserved');

    // Other tab flat children & semantic classes + v1.6.8 ScanRootsConfig & trackUploadProgress preserved
    const otherChildrenBefore = [...otherTab.el.children];
    assert.equal(otherChildrenBefore.length, 6);
    assert.ok(otherTab.el.classList.contains('settings-other-stack'));
    assert.ok(otherChildrenBefore[2].classList.contains('settings-other-host'));
    assert.ok(otherChildrenBefore[4].classList.contains('settings-other-baseline'));
    assert.equal(otherTab.el.querySelector('.settings-col'), null);
    assert.equal(
      otherChildrenBefore[2].contains(otherTab.refs.scanRootsConfig.el),
      true,
      'v1.6.8 ScanRootsConfig stays inside hostIntegrationPanel'
    );
    assert.ok(
      otherTab.refs.trackUploadProgressToggle?.el,
      'v1.6.8 trackUploadProgressToggle preserved'
    );

    // Resize across 1200px threshold and back: zero DOM reparenting
    setWidth(1440);
    assert.deepEqual(generalTab.el.children, generalChildrenBefore);
    assert.deepEqual(otherTab.el.children, otherChildrenBefore);
    for (let i = 0; i < generalChildrenBefore.length; i += 1) {
      assert.strictEqual(generalTab.el.children[i], generalChildrenBefore[i]);
    }
    for (let i = 0; i < otherChildrenBefore.length; i += 1) {
      assert.strictEqual(otherTab.el.children[i], otherChildrenBefore[i]);
    }

    setWidth(1000);
    assert.deepEqual(generalTab.el.children, generalChildrenBefore);
    assert.deepEqual(otherTab.el.children, otherChildrenBefore);
    await flushAsync();
  } finally {
    generalTab.destroy();
    otherTab.destroy();
    await flushAsync();
  }
});

test('SettingsAccountTab: Standalone 403 toggles .is-vault-unsupported + persistent notice, and MCP App intercepts loginLink', async (tc) => {
  let accountMode = 'standalone_403';
  const { window: win } = setupTestEnv(tc, {
    width: 1440,
    standalone: true,
    fetchHandler: async (urlStr, opts) => {
      if (urlStr.includes('/api/accounts/update')) {
        const body = opts?.body ? JSON.parse(opts.body) : {};
        if (body.action === 'loginStart') {
          return makeJsonResponse({
            ok: true,
            actionNonce: 'nonce-login-1',
            login: {
              id: 'login-1',
              status: 'waiting',
              url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client',
            },
          });
        }
        return makeJsonResponse({ ok: true, actionNonce: 'nonce-login-2' });
      }
      if (urlStr.includes('/api/accounts')) {
        if (accountMode === 'standalone_403') {
          return makeJsonResponse({ ok: false, supported: false, error: 'unsupported' }, 403);
        }
        return makeJsonResponse({
          ok: true,
          supported: true,
          riskLocked: false,
          accounts: [],
          actionNonce: 'nonce-mcp-1',
          security: { enabled: false, unlocked: true },
        });
      }
      return null;
    },
  });

  setI18nLanguage('en-US');
  telemetryStore.setState(
    {
      telemetry: {
        endpoint: { id: 'local' },
        settings: { accountSwitchRiskAccepted: true, accountQuotaRefreshMinutes: 0 },
      },
    },
    { sync: true }
  );

  const standaloneTab = SettingsAccountTab({});
  let mcpTab = null;
  try {
    // Part 1: Standalone 403 graceful degradation
    await standaloneTab.refs.load();
    await flushAsync();

    assert.equal(standaloneTab.el.classList.contains('is-vault-unsupported'), true);
    assert.equal(standaloneTab.refs.unsupportedNotice.hasAttribute('hidden'), false);
    assert.equal(
      standaloneTab.refs.unsupportedNotice.textContent.includes(
        t('settings.acc.standaloneUnsupportedNotice')
      ),
      true
    );
    assert.equal(
      standaloneTab.el.querySelector('.ctx-risk-stage').hasAttribute('hidden'),
      true,
      'Risk stage hides when vault is unsupported so single-column notice layout stays clean'
    );

    // Locale change syncs notice text
    setI18nLanguage('zh-CN');
    standaloneTab.refs.refreshLabels();
    assert.equal(
      standaloneTab.refs.unsupportedNotice.textContent.includes(
        t('settings.acc.standaloneUnsupportedNotice')
      ),
      true
    );

    // Part 2: MCP App OAuth loginLink click interception
    accountMode = 'mcp_supported';
    mcpTab = SettingsAccountTab({});
    await mcpTab.refs.load();
    await flushAsync();

    assert.equal(mcpTab.el.classList.contains('is-vault-unsupported'), false);
    assert.equal(mcpTab.refs.unsupportedNotice.hasAttribute('hidden'), true);

    mcpTab.el.querySelector('.settings-account-login').dispatchEvent({ type: 'click' });
    await flushAsync();

    const loginLink = mcpTab.refs.loginLink;
    assert.equal(loginLink.hasAttribute('hidden'), false);
    const expectedUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client';
    assert.equal(loginLink.getAttribute('href'), expectedUrl);

    const openedLinks = [];
    win.__AG_MCP_APP_BRIDGE__ = {
      openLink: (url) => {
        openedLinks.push(url);
      },
    };
    let prevented = false;
    loginLink.dispatchEvent({
      type: 'click',
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true, 'MCP App bridge prevents default anchor navigation');
    assert.deepEqual(openedLinks, [expectedUrl]);

    // Without bridge, default link click is not prevented
    delete win.__AG_MCP_APP_BRIDGE__;
    let preventedWithoutBridge = false;
    loginLink.dispatchEvent({
      type: 'click',
      preventDefault() {
        preventedWithoutBridge = true;
      },
    });
    assert.equal(preventedWithoutBridge, false);
  } finally {
    standaloneTab.destroy();
    mcpTab?.destroy();
    await flushAsync();
  }
});

test('MountSettingsSection: caps beside-menu floating hover preview width to <= 420px on wide viewports', async (tc) => {
  setupTestEnv(tc, { width: 1440, standalone: true });
  const previewData = buildStructurePreviewTelemetry({
    language: 'en-US',
    windowMountMode: 'dual',
    capsuleHoverMode: 'overview',
    topbarCapsuleSlots: ['tps', 'ttft', 'context'],
  });

  let menuOpen = false;
  let capturedOnLayout = null;
  let menuRect = { left: 40, right: 320, top: 80, bottom: 380, width: 280, height: 300 };
  const fakeMenuEl = {
    getBoundingClientRect: () => menuRect,
  };
  const fakeCanvasMenu = {
    el: fakeMenuEl,
    isOpen: () => menuOpen,
    open: (opts) => {
      menuOpen = true;
      capturedOnLayout = opts.onLayout || null;
      return true;
    },
    close: () => {
      menuOpen = false;
    },
    refreshLayout: () => {},
  };

  const mount = MountSettingsSection({
    canvasMenu: fakeCanvasMenu,
    closeCanvasMenu: () => fakeCanvasMenu.close(),
    buildDraftTelemetry: () => previewData,
    isStructureVisible: () => true,
    persistStructurePatch: async () => {},
    onLayoutChange: () => {},
    refreshCliPreview: () => {},
  });
  try {
    mount.renderSettings(previewData.settings, {
      windowBridge: null,
      hostPlatform: 'win32',
      quotas: previewData.quotas,
    });
    mount.setVisible(true);
    mount.sync();
    mount.refreshPreview();

    const stageEl = mount.el.querySelector('.mount-preview-stage');
    assert.ok(stageEl, 'mount-preview-stage exists');
    stageEl.setRect({ left: 0, right: 1400, top: 0, bottom: 900, width: 1400, height: 900 });

    // Open slot menu by clicking the first rendered capsule slot
    const firstSlot = mount.el.querySelector('.wm-cap-slot');
    assert.ok(firstSlot, 'capsule preview renders at least one slot');
    firstSlot.dispatchEvent({
      type: 'click',
      button: 0,
      stopPropagation() {},
      preventDefault() {},
    });

    const liveHoverHost = mount.refs.liveHoverHostEl;
    assert.equal(liveHoverHost.hasAttribute('hidden'), false, 'live hover preview opens beside slot menu');
    assert.equal(liveHoverHost.classList.contains('is-beside-menu'), true);

    // Wide space to the right (availRight = 1074px) must be capped to 420px
    assert.equal(Number.parseInt(liveHoverHost.style.width, 10), 420);
    assert.equal(Number.parseInt(liveHoverHost.style.maxWidth, 10), 420);
    assert.ok(Number.parseInt(liveHoverHost.style.width, 10) <= 420);

    // Wide space to the left (availLeft = 1074px) must also be capped to 420px and anchored beside menu
    menuRect = { left: 1080, right: 1360, top: 80, bottom: 380, width: 280, height: 300 };
    capturedOnLayout?.();
    assert.equal(Number.parseInt(liveHoverHost.style.width, 10), 420);
    assert.equal(Number.parseInt(liveHoverHost.style.maxWidth, 10), 420);
    assert.equal(Number.parseInt(liveHoverHost.style.left, 10), 1080 - 6 - 420);
    await flushAsync();
  } finally {
    mount.destroy();
    await flushAsync();
  }
});

test('Sessions cards & views-settings.css: pure CSS Grid drawers and single consolidated @media (min-width: 1200px) block', async (tc) => {
  setupTestEnv(tc, { width: 1440, standalone: true });

  const mgr = SessionManagerCard({});
  const mig = SessionMigrationCard({});
  try {
    assert.ok(mgr.el.querySelector('.smgr-header'), 'SessionManagerCard retains .smgr-header');
    assert.ok(mgr.el.querySelector('.smgr-main'), 'SessionManagerCard wraps body in .smgr-main for CSS Grid');
    assert.equal(mgr.refs.confirmBoxEl.parentNode, mgr.el, 'confirmBoxEl is direct grid child of .smgr-panel');

    mig.refs.applyCatalog({
      available: true,
      sqliteSupported: true,
      clients: [
        { id: 'cli', exists: true, canBeTarget: true, sessionCount: 1 },
        { id: 'desktop', exists: true, canBeTarget: true, sessionCount: 0 },
      ],
      sessionsByClient: {
        cli: [{ cascadeId: 'c1', title: 'Test', stepCount: 2, sizeBytes: 1024, lastModifiedMs: Date.now() }],
        desktop: [],
      },
      desktopProjects: [{ projectId: 'outside-of-project', isOutsideProject: true }],
    });
    assert.ok(mig.el.querySelector('.smig-header'), 'SessionMigrationCard has .smig-header');
    assert.ok(mig.el.querySelector('.smig-main'), 'SessionMigrationCard wraps body in .smig-main for CSS Grid');
    assert.equal(mig.el.querySelector('.smig-result').parentNode, mig.el, '.smig-result is direct grid child of .smig-panel');

    const css = readFileSync(new URL('../src/styles/views-settings.css', import.meta.url), 'utf8');
    const mediaMatches = css.match(/@media\s*\(\s*min-width:\s*1200px\s*\)/g) || [];
    assert.equal(mediaMatches.length, 1, 'views-settings.css must consolidate all >=1200px rules into ONE media block');

    const wideBlock = css.slice(css.indexOf(mediaMatches[0]));
    assert.equal(wideBlock.includes('position: absolute'), false, 'No fragile position: absolute drawers in widescreen CSS');
    assert.equal(wideBlock.includes('var(--hover-preview-max-w, 460px)'), true);
    assert.equal(wideBlock.includes('var(--border-hairline)'), true);
    assert.equal(wideBlock.includes('var(--surface-secondary-fill)'), false);
    assert.equal(wideBlock.includes('clamp(196px, calc(204px * var(--ui-panel-scale, 1)), 244px)'), true);
    assert.equal(wideBlock.includes(':has(> .settings-other-baseline:not([hidden]))'), true);
    assert.equal(wideBlock.includes(':has(> .smgr-confirm-box:not([hidden]))'), true);
    assert.equal(wideBlock.includes(':has(> .smig-result:not([hidden]))'), true);
    assert.equal(wideBlock.includes(':has(> .account-cards-stack:not([hidden]), > .account-empty-panel:not([hidden]))'), true);
    assert.equal(wideBlock.includes('.settings-account-root.is-vault-unsupported'), true);
    await flushAsync();
  } finally {
    mgr.destroy();
    mig.destroy();
    await flushAsync();
  }
});
