import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS_SCHEMA,
  normalizeFullSettings,
} from '../backend/settings/schema.mjs';
import {
  buildLiteSummarySessions,
  selectConversationsForListView,
  LITE_NOOP_CACHE_STORE,
} from '../backend/telemetry/fast-scopes.mjs';
import { resolveActivePoolKeyFromStep } from '../backend/telemetry/views.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { SUPPORTED_LOCALES } from '../shared/settings-normalization.mjs';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

const T0 = Date.parse('2026-12-12T10:00:00Z');
const RESET_5H = Date.parse('2026-12-12T15:00:00Z');
const RESET_WK = Date.parse('2026-12-19T10:00:00Z');

test('quotaConcurrencyOnly defaults to false, normalizes strictly, round-trips through backup, and toggles in SettingsOtherTab across all locales', async () => {
  assert.equal(DEFAULT_SETTINGS_SCHEMA.quotaConcurrencyOnly, false);

  const def = normalizeFullSettings({});
  assert.equal(def.quotaConcurrencyOnly, false);

  const enabled = normalizeFullSettings({ quotaConcurrencyOnly: true });
  assert.equal(enabled.quotaConcurrencyOnly, true);
  assert.equal(normalizeFullSettings({ quotaConcurrencyOnly: 'yes' }).quotaConcurrencyOnly, false);
  assert.equal(normalizeFullSettings({ quotaConcurrencyOnly: 1 }).quotaConcurrencyOnly, false);

  const parsedDef = parseImportedSettingsJson(buildExportableSettingsJson(def));
  assert.equal(parsedDef.ok, true);
  assert.equal(parsedDef.patch.quotaConcurrencyOnly, false);

  const parsedEn = parseImportedSettingsJson(buildExportableSettingsJson(enabled));
  assert.equal(parsedEn.ok, true);
  assert.equal(parsedEn.patch.quotaConcurrencyOnly, true);

  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];

  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/settings') && init.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      savedPatches.push(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, settings: normalizeFullSettings(body) }),
        json: async () => ({ ok: true, settings: normalizeFullSettings(body) }),
      };
    }
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };

  let tab = null;
  try {
    const { setI18nLanguage, t } = await import('../src/i18n/index.js');
    const { SettingsOtherTab } = await import('../src/views/settings/SettingsOtherTab.js');

    for (const locale of SUPPORTED_LOCALES) {
      setI18nLanguage(locale);
      const label = t('settings.oth.quotaConcurrencyOnlyLabel');
      const desc = t('settings.oth.quotaConcurrencyOnlyDesc');
      assert.ok(label && label !== 'settings.oth.quotaConcurrencyOnlyLabel', `missing label in ${locale}`);
      assert.ok(desc && desc !== 'settings.oth.quotaConcurrencyOnlyDesc', `missing desc in ${locale}`);
    }

    setI18nLanguage('zh-CN');
    tab = SettingsOtherTab();
    tab.refs.renderSettings(def);
    assert.match(tab.el.textContent, /极简模式（仅配额与并发）/);

    const toggleBtns = tab.refs.quotaConcurrencyOnlyToggle.el.querySelectorAll('.seg-btn');
    assert.equal(toggleBtns.length, 2);
    assert.equal(toggleBtns[0].classList.contains('is-active'), false);
    assert.equal(toggleBtns[1].classList.contains('is-active'), true);

    toggleBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { quotaConcurrencyOnly: true });
    assert.equal(toggleBtns[0].classList.contains('is-active'), true);
    assert.equal(toggleBtns[1].classList.contains('is-active'), false);

    setI18nLanguage('en-US');
    tab.refs.refreshLabels();
    assert.match(tab.el.textContent, /Lite Mode \(Quota & Live Tasks Only\)/);
    setI18nLanguage('zh-CN');
  } finally {
    tab?.destroy?.();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

test('buildLiteSummarySessions preserves standalone /fork roots, attaches running subagents/swarm workers, and ignores killed/idle subagents', () => {
  const now = Date.now();
  const res = buildLiteSummarySessions({
    localSummaries: {
      available: true,
      byId: new Map([
        [
          'root-1',
          {
            title: 'Main Task',
            status: 'CASCADE_RUN_STATUS_RUNNING',
            stepCount: 12,
            lastModifiedMs: now - 1000,
          },
        ],
        [
          'fork-root',
          {
            title: 'Standalone Fork',
            status: 'IDLE',
            forkParentConversationId: 'root-1',
            isSideQuestion: false,
            stepCount: 6,
            lastModifiedMs: now - 500,
          },
        ],
        [
          'side-q',
          {
            title: '',
            status: 'CASCADE_RUN_STATUS_RUNNING',
            forkParentConversationId: 'root-1',
            isSideQuestion: true,
            stepCount: 2,
            lastModifiedMs: now - 400,
          },
        ],
        [
          'swarm-1',
          {
            title: 'Swarm Worker',
            status: 'CASCADE_RUN_STATUS_RUNNING',
            parentConversationId: 'root-1',
            agentName: 'worker-a',
            stepCount: 5,
            lastModifiedMs: now - 200,
          },
        ],
        [
          'killed-sub',
          {
            title: 'Dead Worker',
            status: 'CASCADE_RUN_STATUS_RUNNING',
            killed: true,
            parentConversationId: 'root-1',
            agentName: 'worker-b',
            stepCount: 9,
            lastModifiedMs: now - 100,
          },
        ],
        [
          'idle-sub',
          {
            title: 'Idle Subagent',
            status: 'IDLE',
            parentConversationId: 'root-1',
            stepCount: 4,
            lastModifiedMs: now - 100,
          },
        ],
      ]),
    },
    requestedConvId: 'swarm-1',
  });

  assert.equal(res.conversations.length, 2);
  const root1 = res.conversations.find((c) => c.cascadeId === 'root-1');
  const forkRoot = res.conversations.find((c) => c.cascadeId === 'fork-root');
  assert.ok(root1);
  assert.ok(forkRoot);
  assert.equal(root1.subagentCount, 2);
  assert.equal(root1.swarmCount, 1);
  assert.equal(root1.totalStepCount, 19);
  assert.equal(res.activeCascadeId, 'root-1');
  assert.equal(typeof LITE_NOOP_CACHE_STORE.ensureHotSessionCapacity, 'function');

  const many = Array.from({ length: 50 }, (_, idx) => ({
    cascadeId: `c-${idx}`,
    status: idx === 45 ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
    subagents: idx === 48 ? [{ status: 'CASCADE_RUN_STATUS_RUNNING' }] : [],
  }));
  const filtered = selectConversationsForListView(many, true);
  assert.equal(filtered.length, 42);
  assert.ok(filtered.some((c) => c.cascadeId === 'c-45'));
  assert.ok(filtered.some((c) => c.cascadeId === 'c-48'));
  assert.equal(selectConversationsForListView(many, false).length, 50);
});

test('resolveActivePoolKeyFromStep falls back to priority pool in lite mode when no trajectory step exists', () => {
  const pools = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        has5h: true,
        hasWeekly: true,
        remainingPct: 72,
        remainingIntPct: 72,
        usedPct: 28,
        resetTime: new Date(RESET_5H).toISOString(),
        weeklyRemainingPct: 60,
        weeklyRemainingIntPct: 60,
        weeklyUsedPct: 40,
        weeklyResetTime: new Date(RESET_WK).toISOString(),
      },
    ],
  ]);
  const defaultRes = resolveActivePoolKeyFromStep(null, pools);
  assert.equal(defaultRes.activePoolKey, 'Unknown');

  const liteRes = resolveActivePoolKeyFromStep(null, pools, {
    fallbackOrder: ['Gemini', 'Argon', 'Carbon', 'Claude & GPT'],
  });
  assert.equal(liteRes.activePoolKey, 'Gemini');
  assert.equal(liteRes.isExternalChannel, false);
  assert.equal(liteRes.activeLive5h?.usedPct, 28);
  assert.equal(liteRes.activeLiveWeekly?.usedPct, 40);
});

test('backendHarness buildTelemetryPayloadInternal skips trajectory RPCs and ledger aggregation when quotaConcurrencyOnly is enabled', async () => {
  const sharedOpts = {
    clock: () => T0,
    userStatus: { email: 'lite-test@example.com', userTier: { name: 'Google AI Ultra' } },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.75,
              resetTime: new Date(RESET_5H).toISOString(),
            },
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.6,
              resetTime: new Date(RESET_WK).toISOString(),
            },
          ],
        },
      ],
    },
    summaries: {
      'conv-main': {
        summary: 'Active Root Conversation',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 8,
        lastModifiedTime: new Date(T0 - 1000).toISOString(),
      },
      'conv-sub': {
        summary: 'Active Worker',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 3,
        lastModifiedTime: new Date(T0 - 500).toISOString(),
        trajectoryMetadata: {
          parentConversationId: 'conv-main',
          rootConversationId: 'conv-main',
        },
      },
    },
    trajectories: {
      'conv-main': {
        trajectory: {
          steps: [
            {
              status: 'CORTEX_STEP_STATUS_DONE',
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              metadata: {
                createdAt: new Date(T0 - 2000).toISOString(),
                finishedGeneratingAt: new Date(T0 - 1500).toISOString(),
                modelUsage: {
                  model: 'MODEL_PLACEHOLDER_M37',
                  inputTokens: '1200',
                  outputTokens: '300',
                  responseOutputTokens: '300',
                },
              },
              plannerResponse: { response: 'ok' },
            },
          ],
        },
      },
    },
  };

  const hLite = backendHarness({
    ...sharedOpts,
    settings: { quotaConcurrencyOnly: true },
  });
  const litePayload = await hLite.buildTelemetryPayloadInternal('conv-main', true);

  assert.equal(litePayload.settings.quotaConcurrencyOnly, true);
  assert.equal(
    hLite.state.calls.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    'lite mode must not invoke GetCascadeTrajectory RPC'
  );
  assert.equal(litePayload.quotas.activePool.poolKey, 'Gemini');
  assert.equal(litePayload.quotas.activePool.usedPct, 25);
  assert.equal(litePayload.quotas.weekly.usedPct, 40);
  assert.equal(litePayload.runningConversations.length, 1);
  assert.equal(litePayload.runningConversations[0].subagentCount, 1);
  assert.equal(litePayload.consumption.account.calls, 0);

  // Fast consumption scope keeps zero-ledger aggregation and zero trajectory RPCs in lite mode
  const consAction = await hLite.executeTelemetryAction({ scope: 'consumption', range: 'today' });
  assert.equal(consAction.status, 200);
  const consBody = JSON.parse(consAction.body);
  assert.equal(consBody.consumption.account.calls, 0);
  assert.equal(
    hLite.state.calls.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    'consumption scope in lite mode must not trigger GetCascadeTrajectory'
  );

  // Toggling quotaConcurrencyOnly off via executeSettingsAction invalidates lite memo and restores trajectory scanning
  const toggleOff = hLite.executeSettingsAction({ quotaConcurrencyOnly: false });
  assert.equal(toggleOff.status, 200);
  assert.equal(toggleOff.updated.quotaConcurrencyOnly, false);
  assert.equal(JSON.parse(toggleOff.body).quotaConcurrencyOnly, false);

  const fullPayload = await hLite.buildTelemetryPayloadInternal('conv-main', false);
  assert.equal(fullPayload.settings.quotaConcurrencyOnly, false);
  assert.ok(
    hLite.state.calls.filter((c) => c.method === 'GetCascadeTrajectory').length >= 1,
    'disabling lite mode restores normal trajectory RPC loading'
  );
  assert.equal(fullPayload.consumption.account.calls, 1);
});
