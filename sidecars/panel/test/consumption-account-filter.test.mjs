/**
 * @fileoverview Comprehensive regression suite for Consumption View per-account filtering:
 * 1. Account catalog discovery, normalization, and recorded non-active account official cycle anchors;
 * 2. Backend per-step filtering across cross-account conversations, unattributed legacy steps,
 *    bounded monthlyByAccount LRU cache, global safetyRange preservation, remote snapshot isolation,
 *    fast-scopes (`consumption` / `consumption-presets`), and displayDelta cache key isolation;
 * 3. Frontend store caching (`all -> acct -> all` monthlySeries/scopedQuotaPools restoration),
 *    2s poll race guard, endpoint switch reset, pill selector visibility/disambiguation, and exports.
 */

import './isolated-telemetry-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';

import { ALL_CONSUMPTION_COMPUTE_FLAGS, resolveConsumptionComputeFlags } from '../shared/settings-normalization.mjs';
import { lsRuntimeEndpoint } from '../backend/core/environment.mjs';
import { MEASUREMENT_VERSION } from '../backend/metrics/measurement.mjs';
import { getPricingPhaseEpoch, pricingCatalogRevision } from '../backend/pricing/catalog.mjs';
import { createStepModelResolver } from '../backend/pricing/model-pricing.mjs';
import { loadSettings } from '../backend/settings/store.mjs';
import {
  recordAccountQuotaSnapshot,
  resetAccountQuotaHistoryState,
} from '../backend/quota/account-history.mjs';
import {
  removeCachedTrajectory,
  setCachedTrajectory,
} from '../backend/storage/cache/local-store.mjs';
import {
  UNATTRIBUTED_CONSUMPTION_ACCOUNT,
  collectConsumptionAccountCatalog,
  normalizeConsumptionAccountFilter,
  resolveAccountCycleContext,
  sanitizeModelInputsForAccountFilter,
} from '../backend/usage/account-filter.mjs';
import { aggregateMultiWindowUsage } from '../backend/usage/full.mjs';
import {
  aggregateConsumptionPresetBundle,
  aggregateSelectedWindowUsage,
} from '../backend/usage/selected.mjs';
import {
  clearUsageAggregatorMemo,
  lastUsageSnapshotsByEndpoint,
} from '../backend/usage/snapshots.mjs';
import {
  buildAccountScopedConsumptionOverride,
  clearCompletedTelemetrySnapshots,
  rememberCompletedTelemetrySnapshot,
  tryBuildConsumptionPresetsPayload,
  tryBuildFastConsumptionPayload,
  tryBuildFastConversationPayload,
} from '../backend/telemetry/fast-scopes.mjs';
import { executeTelemetryAction } from '../backend/api/telemetry.mjs';

import { createMockDom } from './mock-dom.mjs';
import { ActionMenu } from '../src/components/ui/ActionMenu.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import { formatDateSpanBadge } from '../src/core/formatters.js';
import {
  buildAccountSelectOptions,
} from '../src/features/consumption/consumptionViewModel.js';
import { createConsumptionCanvasHost } from '../src/features/consumption/ConsumptionCanvasHost.js';
import {
  getConsumptionRangeCacheEntry,
  invalidateConsumptionCache,
  makeConsumptionRangeCacheKey,
  recordConsumptionSliceToCache,
} from '../src/store/telemetryCache.js';
import {
  applyCachedConsumptionSlice,
  isEquivalentTelemetry,
} from '../src/store/telemetryReconcile.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import {
  clearConsumptionRangeCache,
  fetchTelemetry,
  prefetchConsumptionPresets,
  resetTelemetryForEndpointSwitch,
  selectConsumptionAccount,
} from '../src/store/telemetryActions.js';
import {
  buildConsumptionCsv,
  buildConsumptionExportBaseName,
  buildConsumptionMarkdownReport,
  buildConsumptionXlsx,
} from '../src/reports/consumptionReport.js';

function makeStep(idx, createdAtMs, overrides = {}) {
  return {
    stepIndex: idx,
    createdAtMs,
    isCompactionStep: false,
    isComplete: true,
    speedSampleEligible: true,
    hasVisibleText: true,
    hasToolCalls: false,
    modelKey: 'MODEL_PLACEHOLDER_M535',
    responseModel: 'gemini-4-neon',
    apiProvider: '',
    modelDisplayName: 'Gemini 4 Neon',
    modelSource: 'official',
    modelIdentityVersion: 2,
    inputTokens: 1000,
    cacheReadTokens: 2000,
    outputTokens: 300,
    thinkingTokens: 100,
    responseTokens: 200,
    totalDurationSec: 2,
    totalTokPerSec: 100,
    nativeTtftSec: 0.8,
    speedReason: 'ok',
    measurementVersion: MEASUREMENT_VERSION,
    ...overrides,
  };
}

function makeModelInputs() {
  return {
    catalogRevision: 1,
    phaseEpoch: 0,
    dynamicModelMap: new Map(),
    runtimeBillingMode: 'official',
    cliBillingMode: 'official',
    hasOfficialSubscriptionBuckets: true,
    externalChannelBindings: null,
    externalChannelBindingsSig: '',
    consumptionFlags: ALL_CONSUMPTION_COMPUTE_FLAGS,
  };
}

function setupMockDomEnv(t) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  const win = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'http://localhost:3999/', pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle() {
      return { getPropertyValue: () => '', paddingLeft: '0px', paddingRight: '0px' };
    },
  };
  globalThis.document = document;
  globalThis.window = win;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });
  return { document, window: win };
}

test('account-filter pure helpers: normalize, catalog ordering, and recorded cycle anchor resolution', () => {
  assert.equal(normalizeConsumptionAccountFilter(null), 'all');
  assert.equal(normalizeConsumptionAccountFilter('  ALL  '), 'all');
  assert.equal(normalizeConsumptionAccountFilter('  Bob@Example.COM '), 'bob@example.com');
  assert.equal(
    normalizeConsumptionAccountFilter(' __UNATTRIBUTED__ '),
    UNATTRIBUTED_CONSUMPTION_ACCOUNT
  );

  const catalog = collectConsumptionAccountCatalog(
    [
      {
        accountName: 'carol@example.com',
        steps: [
          makeStep(0, Date.now(), { accountName: 'carol@example.com' }),
          makeStep(1, Date.now(), { accountName: 'bob@example.com' }),
        ],
      },
      {
        accountName: '',
        steps: [
          makeStep(0, Date.now(), { accountName: '' }),
          makeStep(1, Date.now(), { accountName: '', isFailedAttemptStep: true }),
        ],
      },
    ],
    'Alice@Example.com'
  );
  assert.deepEqual(catalog.availableAccounts, [
    'Alice@Example.com',
    'bob@example.com',
    'carol@example.com',
  ]);
  assert.equal(catalog.hasUnattributedAccounts, true);

  const nowMs = Date.now();
  const bobReset5h = new Date(nowMs + 2 * 3600_000).toISOString();
  const bobResetWk = new Date(nowMs + 4 * 24 * 3600_000).toISOString();
  const expiredResetWk = new Date(nowMs - 24 * 3600_000).toISOString();
  const liveMap = new Map([
    ['Gemini', { poolKey: 'Gemini', poolLabel: 'Gemini', weeklyResetTime: new Date(nowMs + 6 * 24 * 3600_000).toISOString() }],
  ]);

  // Active account reuses live map directly
  const activeCtx = resolveAccountCycleContext({
    accountFilter: 'alice@example.com',
    currentAccountName: 'Alice@Example.com',
    liveQuotaPoolsMap: liveMap,
    liveCycleAnchors: { fiveHourResetMs: nowMs + 3600_000, weeklyResetMs: nowMs + 6 * 24 * 3600_000 },
    savedAccountSnapshots: {},
    nowMs,
  });
  assert.equal(activeCtx.quotaPoolsMap, liveMap);
  assert.equal(activeCtx.scopedQuotaPools, null);

  // Non-active account prefers recorded future official resetTime over expired pool resetTime
  const bobCtx = resolveAccountCycleContext({
    accountFilter: 'bob@example.com',
    currentAccountName: 'alice@example.com',
    liveQuotaPoolsMap: liveMap,
    liveCycleAnchors: {},
    savedAccountSnapshots: {
      'bob@example.com': {
        pools: [
          { poolKey: 'Gemini', poolLabel: 'Gemini', remainingPct: 80, weeklyRemainingPct: 75, weeklyResetTime: expiredResetWk },
          { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', remainingPct: 50, weeklyRemainingPct: 60, resetTime: bobReset5h, weeklyResetTime: bobResetWk },
        ],
      },
    },
    nowMs,
  });
  assert.equal(bobCtx.scopedQuotaPools.length, 2);
  assert.equal(bobCtx.cycleAnchors.fiveHourResetMs, Date.parse(bobReset5h));
  assert.equal(bobCtx.cycleAnchors.weeklyResetMs, Date.parse(bobResetWk));
  assert.ok(bobCtx.cycleAnchorSig.includes('Claude & GPT'));

  // Missing saved snapshot falls back cleanly to empty pools & 0 anchors
  const missingCtx = resolveAccountCycleContext({
    accountFilter: 'carol@example.com',
    currentAccountName: 'alice@example.com',
    liveQuotaPoolsMap: liveMap,
    liveCycleAnchors: {},
    savedAccountSnapshots: {},
    nowMs,
  });
  assert.equal(missingCtx.quotaPoolsMap.size, 0);
  assert.deepEqual(missingCtx.scopedQuotaPools, []);
  assert.equal(missingCtx.cycleAnchors.weeklyResetMs, 0);
});

test('backend aggregation: per-step account filtering, recorded cycle resetTime, global safetyRange, LRU bound, and remote isolation', (t) => {
  const cids = ['acct-filter-conv-mixed', 'acct-filter-conv-bob', 'acct-filter-conv-legacy'];
  t.after(() => {
    for (const cid of cids) removeCachedTrajectory(cid);
    clearUsageAggregatorMemo();
    clearCompletedTelemetrySnapshots();
    resetAccountQuotaHistoryState();
  });

  clearUsageAggregatorMemo();
  clearCompletedTelemetrySnapshots();
  resetAccountQuotaHistoryState();

  const nowMs = Date.now();
  const DAY = 24 * 3600_000;
  // Bob's official weekly reset is 3 days from now -> cycle started 4 days ago.
  const bobWeeklyResetMs = nowMs + 3 * DAY;
  const bobFiveHourResetMs = nowMs + 3 * 3600_000;
  recordAccountQuotaSnapshot(
    'bob@example.com',
    [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        remainingPct: 70,
        weeklyRemainingPct: 65,
        resetTime: new Date(bobFiveHourResetMs).toISOString(),
        weeklyResetTime: new Date(bobWeeklyResetMs).toISOString(),
      },
      {
        poolKey: 'Claude & GPT',
        poolLabel: 'Claude & GPT',
        remainingPct: 90,
        weeklyRemainingPct: 88,
        resetTime: new Date(bobFiveHourResetMs).toISOString(),
        weeklyResetTime: new Date(bobWeeklyResetMs).toISOString(),
      },
    ],
    nowMs
  );

  // Mixed conversation: Alice step + Bob step (inside Bob's cycle)
  setCachedTrajectory('acct-filter-conv-mixed', {
    title: 'Mixed Session',
    appSource: 'standalone',
    accountName: 'alice@example.com',
    workspaceUri: 'file:///f:/work/alpha',
    steps: [
      makeStep(0, nowMs - 2 * 3600_000, {
        accountName: 'alice@example.com',
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        responseTokens: 500,
      }),
      makeStep(1, nowMs - 1 * 3600_000, {
        accountName: 'bob@example.com',
        inputTokens: 4000,
        cacheReadTokens: 0,
        outputTokens: 1000,
        thinkingTokens: 0,
        responseTokens: 1000,
      }),
    ],
  });

  // Bob's older step 6 days ago (outside Bob's 4-day-old official cycle window!)
  setCachedTrajectory('acct-filter-conv-bob', {
    title: 'Bob Old Session',
    appSource: 'ide',
    accountName: 'bob@example.com',
    workspaceUri: 'file:///f:/work/beta',
    steps: [
      makeStep(0, nowMs - 6 * DAY, {
        accountName: 'bob@example.com',
        modelKey: 'MODEL_PLACEHOLDER_M35',
        responseModel: 'claude-sonnet-4-6',
        modelDisplayName: 'Claude Sonnet 4.6',
        inputTokens: 2000,
        cacheReadTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        responseTokens: 500,
      }),
    ],
  });

  // Unattributed legacy conversation
  setCachedTrajectory('acct-filter-conv-legacy', {
    title: 'Legacy Session',
    appSource: 'standalone',
    accountName: '',
    workspaceUri: '',
    steps: [
      makeStep(0, nowMs - 3600_000, {
        accountName: '',
        inputTokens: 700,
        cacheReadTokens: 0,
        outputTokens: 300,
        thinkingTokens: 0,
        responseTokens: 300,
      }),
    ],
  });

  const liveSettings = loadSettings();
  const liveFlags = resolveConsumptionComputeFlags(liveSettings);
  const modelInputs = {
    ...makeModelInputs(),
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    consumptionFlags: liveFlags,
  };
  const resolveStepModel = createStepModelResolver(modelInputs.dynamicModelMap);
  const alicePoolsMap = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        resetTime: new Date(nowMs + 4 * 3600_000).toISOString(),
        weeklyResetTime: new Date(nowMs + 6 * DAY).toISOString(),
      },
    ],
  ]);
  const aliceCycleAnchors = {
    fiveHourResetMs: nowMs + 4 * 3600_000,
    weeklyResetMs: nowMs + 6 * DAY,
  };

  // 1. Global full aggregation stays strictly 'all' and publishes catalog
  const fullAll = aggregateMultiWindowUsage({
    filterOpts: { range: 'all' },
    cycleAnchors: aliceCycleAnchors,
    isCustomWeeklyMode: false,
    currentAccountName: 'alice@example.com',
    activeCascadeId: 'acct-filter-conv-mixed',
    activeFamilyCascadeIds: new Set(['acct-filter-conv-mixed']),
    resolveStepModel,
    quotaPoolsMap: alicePoolsMap,
    modelInputs,
    endpoint: null,
  });
  assert.deepEqual(fullAll.availableAccounts, ['alice@example.com', 'bob@example.com']);
  assert.equal(fullAll.hasUnattributedAccounts, true);
  assert.equal(fullAll.finalizedSelectedAccount.calls, 4);
  assert.equal(fullAll.finalizedSelectedAccount.totalTokens, 1500 + 5000 + 2500 + 1000);

  // Seed fast-scopes snapshot matching service.mjs
  const fakeSafetySnapshot = {
    hasActiveSources: true,
    scannedAtMs: nowMs,
    sourceCount: 1,
    events: [
      { tsMs: nowMs - 1800_000, kind: 'flash_lite', hidden: false, blockedMs: 120 },
    ],
    window5h: { flashLiteCalls: 1, heavyCalls: 0, totalStreamGen: 1, hiddenStreamGen: 0, heavyTrajChars: 0, blockedMs: 120, rateLimit429Count: 0, fallbackCount: 0 },
    window24h: { flashLiteCalls: 1, heavyCalls: 0, totalStreamGen: 1, hiddenStreamGen: 0, heavyTrajChars: 0, blockedMs: 120, rateLimit429Count: 0, fallbackCount: 0 },
    window7d: { flashLiteCalls: 1, heavyCalls: 0, totalStreamGen: 1, hiddenStreamGen: 0, heavyTrajChars: 0, blockedMs: 120, rateLimit429Count: 0, fallbackCount: 0 },
  };
  const aggCtx = {
    cycleAnchors: aliceCycleAnchors,
    isCustomWeeklyMode: false,
    currentAccountName: 'alice@example.com',
    activeCascadeId: 'acct-filter-conv-mixed',
    activeFamilyCascadeIds: new Set(['acct-filter-conv-mixed']),
    resolveStepModel,
    quotaPoolsMap: alicePoolsMap,
    modelInputs,
    endpoint: null,
  };
  rememberCompletedTelemetrySnapshot('local', {
    endpointId: 'local',
    isRemote: false,
    endpointSig: String(lsRuntimeEndpoint.addr || ''),
    weeklyLimitMode: liveSettings.weeklyLimitMode,
    weeklyTokenBudget: liveSettings.weeklyTokenBudget,
    weeklyCostBudget: liveSettings.weeklyCostBudget,
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    promptCacheTtlSig: JSON.stringify([
      liveSettings.promptCacheFamilyTtlSec || null,
      liveSettings.promptCacheModelTtlSec || null,
    ]),
    consumptionFlagsSig: liveFlags.sig,
    accountCatalog: {
      availableAccounts: fullAll.availableAccounts,
      hasUnattributedAccounts: fullAll.hasUnattributedAccounts,
    },
    allMonthlySeries: { year: fullAll.currentYear, series: fullAll.monthlySeries },
    basePayload: {
      endpoint: { id: 'local', isRemote: false, label: '' },
      uiBundleVersion: 'test-ver',
      account: { status: 'signedIn', email: 'alice@example.com' },
      quotas: {},
    },
    sessions: {
      conversations: [
        { cascadeId: 'acct-filter-conv-mixed', title: 'Mixed Session', workspaceUri: 'file:///f:/work/alpha' },
        { cascadeId: 'acct-filter-conv-bob', title: 'Bob Old Session', workspaceUri: 'file:///f:/work/beta' },
        { cascadeId: 'acct-filter-conv-legacy', title: 'Legacy Session', workspaceUri: '' },
      ],
    },
    safetyMonitorSnapshot: fakeSafetySnapshot,
    aggContext: aggCtx,
  });

  // 2. Fast consumption payload for Bob (`all` range): only Bob's 2 steps (5000 + 2500 = 7500 tokens)
  const bobAll = tryBuildFastConsumptionPayload({ range: 'all', account: 'bob@example.com' });
  assert.equal(bobAll.consumption.selectedRange.account, 'bob@example.com');
  assert.equal(bobAll.consumption.account.calls, 2);
  assert.equal(bobAll.consumption.account.totalTokens, 7500);
  assert.equal(bobAll.consumption.scopedQuotaPools.length, 2);
  // Monthly series filtered to Bob's steps within currentYear only (safe across Jan 1–6 year rollovers)
  const bobOldMs = nowMs - 6 * DAY;
  const expectedBobMonthTotal =
    5000 + (new Date(bobOldMs).getFullYear() === new Date(nowMs).getFullYear() ? 2500 : 0);
  const bobMonthTotal = bobAll.consumption.monthlySeries.reduce((s, m) => s + m.totalTokens, 0);
  assert.equal(bobMonthTotal, expectedBobMonthTotal);
  // Global safetyRange is preserved, while modelBreakdown stays pure to Bob's steps
  assert.ok(bobAll.consumption.safetyRange);
  assert.equal(bobAll.modelBreakdown.some((m) => m.isSafetyMonitor), false);

  // 3. Fast consumption payload for Bob (`cycle` range): uses Bob's recorded weeklyResetTime (4 days ago),
  //    so the 1h-old step (5000 tok) IS included and the 6d-old step (2500 tok) is EXCLUDED!
  const bobCycle = tryBuildFastConsumptionPayload({ range: 'cycle', account: 'bob@example.com' });
  assert.equal(bobCycle.consumption.selectedRange.key, 'cycle');
  assert.equal(bobCycle.consumption.selectedRange.isFallbackWeek, undefined);
  assert.equal(bobCycle.consumption.account.calls, 1);
  assert.equal(bobCycle.consumption.account.totalTokens, 5000);

  // 4. Unattributed legacy filter returns only the 1000-token legacy step & fallback week on cycle
  const unattrAll = tryBuildFastConsumptionPayload({
    range: 'all',
    account: UNATTRIBUTED_CONSUMPTION_ACCOUNT,
  });
  assert.equal(unattrAll.consumption.account.calls, 1);
  assert.equal(unattrAll.consumption.account.totalTokens, 1000);
  const unattrCycle = tryBuildFastConsumptionPayload({
    range: 'cycle',
    account: UNATTRIBUTED_CONSUMPTION_ACCOUNT,
  });
  assert.equal(unattrCycle.consumption.selectedRange.isFallbackWeek, true);
  assert.deepEqual(unattrCycle.consumption.scopedQuotaPools, []);

  // 5. Presets prefetch for Bob returns Bob's filtered ranges, scopedQuotaPools, and monthlySeries
  const bobPresets = tryBuildConsumptionPresetsPayload({ account: 'bob@example.com' });
  assert.equal(bobPresets.account, 'bob@example.com');
  assert.equal(bobPresets.ranges.all.account.totalTokens, 7500);
  assert.equal(bobPresets.ranges.cycle.account.totalTokens, 5000);
  assert.equal(bobPresets.scopedQuotaPools.length, 2);
  assert.ok(Array.isArray(bobPresets.monthlySeries));

  // 6. Remote endpoint isolation: local saved snapshots MUST NOT leak onto remote endpoint
  const remoteOverride = buildAccountScopedConsumptionOverride({
    requestedAccount: 'bob@example.com',
    filterOpts: { range: 'cycle' },
    aggCtx,
    conversations: [],
    endpoint: { id: 'ssh:remote-1', isRemote: true },
    nowMs,
  });
  assert.deepEqual(remoteOverride.consumption.scopedQuotaPools, []);
  assert.equal(remoteOverride.consumption.selectedRange.isFallbackWeek, true);

  // 7. Bounded 4-entry monthlyByAccount LRU cache check
  for (let i = 0; i < 6; i += 1) {
    aggregateSelectedWindowUsage({
      filterOpts: { range: 'all', account: `acct${i}@example.com` },
      ...aggCtx,
      endpoint: null,
      nowMs,
    });
  }
  const localSnap = lastUsageSnapshotsByEndpoint.get('local');
  assert.ok(localSnap.monthlyByAccount instanceof Map);
  assert.ok(localSnap.monthlyByAccount.size <= 4);
});

test('api/telemetry displayDelta isolates rankRevision and usageDisplayRevision across accounts', async () => {
  const makePayload = (acct, totalTok) => ({
    endpoint: { id: 'local', isRemote: false, label: '' },
    account: { status: 'signedIn', email: 'alice@example.com' },
    conversations: [],
    activeConversation: { cascadeId: 'c1', recentSteps: [], agents: [] },
    consumption: {
      revision: 10,
      selectedRange: { key: 'today', account: acct, label: '今日', startMs: 1, endMs: 2 },
      trendSeries: [{ startMs: 1, tokens: totalTok }],
      monthlySeries: [{ month: 1, totalTokens: totalTok }],
      sourcesBreakdown: [{ name: 'App', totalTokens: totalTok }],
      topConversations: [{ cascadeId: 'c1', totalTokens: totalTok }],
      topWorkspaces: [],
      modelCongestion: [],
    },
    modelBreakdown: [{ label: 'Gemini', totalTokens: totalTok }],
  });

  const resAll = await executeTelemetryAction(
    {
      range: 'today',
      stepDetails: 'display',
      displayDelta: '1',
      conversationsRevision: '',
      usageDisplayRevision: '',
      rankRevision: '',
    },
    { buildTelemetryPayloadFn: async () => makePayload('all', 9000) }
  );
  const bodyAll = JSON.parse(resAll.body);

  const resBob = await executeTelemetryAction(
    {
      range: 'today',
      account: 'bob@example.com',
      stepDetails: 'display',
      displayDelta: '1',
      conversationsRevision: bodyAll.conversationsRevision,
      usageDisplayRevision: bodyAll.usageDisplayRevision,
      rankRevision: bodyAll.rankRevision,
    },
    {
      buildTelemetryPayloadFn: async (_cid, _force, opts) => {
        assert.equal(opts.account, 'bob@example.com');
        return makePayload('bob@example.com', 3000);
      },
    }
  );
  const bodyBob = JSON.parse(resBob.body);
  assert.equal(bodyBob.usageDisplayUnchanged, false);
  assert.equal(bodyBob.rankingsUnchanged, false);
  assert.notEqual(bodyBob.usageDisplayRevision, bodyAll.usageDisplayRevision);
  assert.notEqual(bodyBob.rankRevision, bodyAll.rankRevision);
  assert.equal(bodyBob.consumption.monthlySeries[0].totalTokens, 3000);
  assert.equal(bodyBob.modelBreakdown[0].totalTokens, 3000);
});

test('frontend cache, reconciliation, poll race guard, and endpoint switch reset', async (t) => {
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    resetTelemetryForEndpointSwitch();
    clearConsumptionRangeCache();
  });

  invalidateConsumptionCache();
  const baseTel = {
    endpoint: { id: 'local', isRemote: false, label: '' },
    account: { status: 'signedIn', email: 'alice@example.com' },
    activeConversation: { cascadeId: 'c1', recentSteps: [], agents: [] },
    consumption: {
      revision: 5,
      selectedRange: { key: 'today', account: 'all', label: '今日', startMs: 1, endMs: 2 },
      account: { totalTokens: 9000, calls: 4 },
      trendSeries: [],
      sourcesBreakdown: [],
      topConversations: [],
      topWorkspaces: [],
      modelCongestion: [],
      monthlyYear: 2027,
      monthlySeries: [{ month: 1, totalTokens: 9000 }],
      availableAccounts: ['alice@example.com', 'bob@example.com'],
      hasUnattributedAccounts: false,
    },
    modelBreakdown: [{ label: 'Gemini', totalTokens: 9000 }],
    quotas: { pools: [{ poolKey: 'Gemini', poolLabel: 'Gemini' }] },
  };

  recordConsumptionSliceToCache(baseTel.consumption, baseTel.modelBreakdown, {
    usageRevision: 5,
    conversationId: 'c1',
  });
  recordConsumptionSliceToCache(
    {
      ...baseTel.consumption,
      selectedRange: { key: 'today', account: 'bob@example.com', label: '今日', startMs: 1, endMs: 2 },
      account: { totalTokens: 3000, calls: 1 },
      monthlySeries: [{ month: 1, totalTokens: 3000 }],
      scopedQuotaPools: [{ poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT' }],
    },
    [{ label: 'Claude', totalTokens: 3000 }],
    { usageRevision: 5, conversationId: 'c1' }
  );

  const bobKey = makeConsumptionRangeCacheKey('today', 0, 0, 'all', 'bob@example.com');
  const allKey = makeConsumptionRangeCacheKey('today', 0, 0, 'all', 'all');
  const bobTel = applyCachedConsumptionSlice(baseTel, getConsumptionRangeCacheEntry(bobKey), 5);
  assert.equal(bobTel.consumption.selectedRange.account, 'bob@example.com');
  assert.equal(bobTel.consumption.monthlySeries[0].totalTokens, 3000);
  assert.equal(bobTel.consumption.scopedQuotaPools.length, 1);
  assert.equal(isEquivalentTelemetry(baseTel, bobTel), false);

  // Switching back to 'all' restores all-account monthlySeries AND clears scopedQuotaPools
  const backAllTel = applyCachedConsumptionSlice(bobTel, getConsumptionRangeCacheEntry(allKey), 5);
  assert.equal(backAllTel.consumption.selectedRange.account, 'all');
  assert.equal(backAllTel.consumption.monthlySeries[0].totalTokens, 9000);
  assert.equal(backAllTel.consumption.scopedQuotaPools, undefined);

  // Test 2s poll race guard: start a poll for 'all', switch to Bob mid-flight, ensure stale 'all' poll does NOT overwrite Bob
  telemetryStore.setState({
    selectedTimeRange: 'today',
    selectedCyclePool: 'Gemini',
    selectedConsumptionAccount: 'all',
    telemetry: baseTel,
  }, { sync: true });

  let resolvePoll;
  const seenUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (!u.includes('scope=')) {
      return new Promise((resolve) => {
        resolvePoll = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => structuredClone(baseTel),
            text: async () => JSON.stringify(baseTel),
          });
      });
    }
    const presetRes = {
      scope: 'consumption-presets',
      usageRevision: 5,
      account: 'bob@example.com',
      ranges: {},
    };
    return {
      ok: true,
      status: 200,
      json: async () => structuredClone(presetRes),
      text: async () => JSON.stringify(presetRes),
    };
  };

  const pollPromise = fetchTelemetry({ force: false });
  // Switch to Bob mid-flight (served from cache; resets cyclePool to 'all')
  await selectConsumptionAccount('bob@example.com');
  assert.equal(telemetryStore.getState().selectedConsumptionAccount, 'bob@example.com');
  assert.equal(telemetryStore.getState().selectedCyclePool, 'all');
  assert.equal(telemetryStore.getState().telemetry.consumption.selectedRange.account, 'bob@example.com');

  resolvePoll();
  const resolvedPoll = await pollPromise;
  assert.ok(resolvedPoll, 'expected mocked poll to resolve cleanly through json()');
  // Stale 'all' poll must NOT overwrite Bob's active consumption slice
  assert.equal(telemetryStore.getState().telemetry.consumption.selectedRange.account, 'bob@example.com');
  assert.equal(telemetryStore.getState().telemetry.consumption.account.totalTokens, 3000);
  assert.ok(
    seenUrls.some((u) => u.includes('scope=consumption-presets') && u.includes('account=bob%40example.com')),
    'expected account-scoped presets prefetch request'
  );

  // Endpoint switch resets account filter back to 'all'
  resetTelemetryForEndpointSwitch();
  assert.equal(telemetryStore.getState().selectedConsumptionAccount, 'all');
});

test('frontend UI pill visibility, duplicate prefix disambiguation, scoped pools, and export reports', (t) => {
  setupMockDomEnv(t);
  setI18nLanguage('zh-CN');

  // Prefix disambiguation when two accounts share the local part before '@'
  const opts = buildAccountSelectOptions(['alex@gmail.com', 'alex@work.com', 'bob@gmail.com'], {
    hasUnattributedAccounts: true,
    currentAccountEmail: 'alex@gmail.com',
  });
  assert.equal(opts[0].value, 'all');
  assert.equal(opts[1].shortLabel, 'alex@gmail.com');
  assert.equal(opts[1].meta, '当前');
  assert.equal(opts[2].shortLabel, 'alex@work.com');
  assert.equal(opts[3].shortLabel, 'bob');
  assert.equal(opts[4].value, UNATTRIBUTED_CONSUMPTION_ACCOUNT);

  let selectedAccountEvent = '';
  let openedAccountMenuCount = 0;
  const host = createConsumptionCanvasHost({
    preview: false,
    previewEditable: false,
    initialRange: 'cycle',
    initialAccount: 'all',
    onSelectAccount: (acct) => {
      selectedAccountEvent = acct;
    },
    onOpenAccountMenu: () => {
      openedAccountMenuCount += 1;
    },
  });
  try {
    // Default 'all' (even with multiple accounts) -> account chip stays hidden for zero toolbar footprint
    host.syncToolbarImmediate({
      range: 'cycle',
      cyclePool: 'all',
      accountFilter: 'all',
      currentAccountEmail: 'alice@example.com',
      quotaPools: [
        { poolKey: 'Gemini', poolLabel: 'Gemini' },
        { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT' },
      ],
      consumption: {
        availableAccounts: ['alice@example.com', 'bob@example.com'],
        hasUnattributedAccounts: false,
      },
      settings: {},
    });
    assert.equal(host.refs.accountChipEl.hasAttribute('hidden'), true);
    assert.equal(host.refs.cyclePoolSelect.el.hasAttribute('hidden'), false);

    // Filtered to Bob with empty scopedQuotaPools -> account chip visible ('bob'), cyclePoolSelect hidden
    host.syncToolbarImmediate({
      range: 'cycle',
      cyclePool: 'all',
      accountFilter: 'bob@example.com',
      currentAccountEmail: 'alice@example.com',
      quotaPools: [
        { poolKey: 'Gemini', poolLabel: 'Gemini' },
        { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT' },
      ],
      consumption: {
        selectedRange: { key: 'cycle', account: 'bob@example.com' },
        availableAccounts: ['alice@example.com', 'bob@example.com'],
        hasUnattributedAccounts: false,
        scopedQuotaPools: [],
      },
      settings: {},
    });
    assert.equal(host.refs.accountChipEl.hasAttribute('hidden'), false);
    assert.equal(host.refs.accountChipLabelBtn.textContent, 'bob');
    assert.equal(host.refs.cyclePoolSelect.el.hasAttribute('hidden'), true);

    // Clicking chip label opens the overflow account menu; clicking clear ('x') resets back to 'all'
    host.refs.accountChipLabelBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(openedAccountMenuCount, 1);
    host.refs.accountChipClearBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(selectedAccountEvent, 'all');
  } finally {
    host.destroy();
  }

  // ActionMenu renders account filter section with checked radio state and invokes onSelect
  let menuPickedAccount = '';
  const menu = ActionMenu({
    ariaLabel: 'More actions',
    className: 'cons-export-menu',
    items: [
      { key: 'xlsx', icon: 'download', label: 'Export XLSX', onSelect: () => {} },
      { type: 'divider' },
      { type: 'section', label: '按账号筛选' },
      { key: 'acct:all', label: '全部账号', checked: false, onSelect: () => { menuPickedAccount = 'all'; } },
      { key: 'acct:bob@example.com', label: 'bob@example.com', checked: true, meta: '当前', onSelect: () => { menuPickedAccount = 'bob@example.com'; } },
    ],
  });
  try {
    menu.refs.open();
    assert.equal(menu.refs.isOpen(), true);
    const bobBtn = menu.refs.getItemBtn('acct:bob@example.com');
    const allBtn = menu.refs.getItemBtn('acct:all');
    assert.equal(bobBtn.getAttribute('aria-checked'), 'true');
    assert.equal(allBtn.getAttribute('aria-checked'), 'false');
    allBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(menuPickedAccount, 'all');
    assert.equal(menu.refs.isOpen(), false);
  } finally {
    menu.destroy();
  }

  // Reports include filtered account cleanly while leaving 'all' unchanged
  const baseCons = {
    selectedRange: { key: 'today', account: 'bob@example.com', label: '今日', startMs: 1, endMs: 2 },
    account: { totalTokens: 5000, inputTokens: 4000, cacheReadTokens: 0, outputTokens: 1000, calls: 2, costUsd: 0.12, savedCostUsd: 0, cacheHitPct: 0 },
  };
  assert.equal(
    buildConsumptionExportBaseName(baseCons, 'today', { locale: 'en-US' }),
    'usage-today-bob'
  );
  assert.equal(
    buildConsumptionExportBaseName({ ...baseCons, selectedRange: { key: 'today', account: 'all' } }, 'today', { locale: 'en-US' }),
    'usage-today'
  );
  const csv = buildConsumptionCsv(baseCons, [], { locale: 'en-US', includeBom: false });
  assert.match(csv, /account=bob@example\.com/);
  const md = buildConsumptionMarkdownReport(baseCons, [], { locale: 'zh-CN' });
  assert.match(md, /统计账号\*\*: bob@example\.com/);
  const xlsxBytes = buildConsumptionXlsx(baseCons, [], { locale: 'en-US' });
  assert.ok(xlsxBytes instanceof Uint8Array && xlsxBytes.byteLength > 200);

  // Decompress XLSX zip entries to verify Overview worksheet XML contains the account scope row
  const extractZipTexts = (zipU8) => {
    const buf = Buffer.from(zipU8);
    const texts = [];
    let off = 0;
    while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
      const method = buf.readUInt16LE(off + 8);
      const compSize = buf.readUInt32LE(off + 18);
      const nameLen = buf.readUInt16LE(off + 26);
      const extraLen = buf.readUInt16LE(off + 28);
      const dataStart = off + 30 + nameLen + extraLen;
      const comp = buf.subarray(dataStart, dataStart + compSize);
      const raw = method === 8 ? inflateRawSync(comp) : comp;
      texts.push(raw.toString('utf8'));
      off = dataStart + compSize;
    }
    return texts.join('\n');
  };
  const xlsxXml = extractZipTexts(xlsxBytes);
  assert.match(xlsxXml, /bob@example\.com/);

  // Unattributed account exports use localized label (never raw '__unattributed__')
  const unattrCons = {
    ...baseCons,
    selectedRange: { key: 'today', account: UNATTRIBUTED_CONSUMPTION_ACCOUNT, label: '今日', startMs: 1, endMs: 2 },
  };
  const unattrCsv = buildConsumptionCsv(unattrCons, [], { locale: 'zh-CN', includeBom: false });
  assert.match(unattrCsv, /account=历史未归属/);
  assert.doesNotMatch(unattrCsv, /__unattributed__/);
  const unattrMd = buildConsumptionMarkdownReport(unattrCons, [], { locale: 'zh-CN' });
  assert.match(unattrMd, /统计账号\*\*: 历史未归属/);
  assert.doesNotMatch(unattrMd, /__unattributed__/);
  const unattrXlsxXml = extractZipTexts(buildConsumptionXlsx(unattrCons, [], { locale: 'zh-CN' }));
  assert.match(unattrXlsxXml, /历史未归属/);
  assert.doesNotMatch(unattrXlsxXml, /__unattributed__/);

  // Cache-miss transition hides cyclePoolSelect so previous account pools never flash
  const hostTransition = createConsumptionCanvasHost({
    preview: false,
    previewEditable: false,
    initialRange: 'cycle',
    initialAccount: 'bob@example.com',
  });
  try {
    hostTransition.syncToolbarImmediate({
      range: 'cycle',
      cyclePool: 'all',
      accountFilter: 'bob@example.com',
      currentAccountEmail: 'alice@example.com',
      quotaPools: [
        { poolKey: 'Gemini', poolLabel: 'Gemini' },
        { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT' },
      ],
      consumption: {
        selectedRange: { key: 'cycle', account: 'all' },
        availableAccounts: ['alice@example.com', 'bob@example.com'],
        hasUnattributedAccounts: false,
      },
      settings: {},
    });
    assert.equal(hostTransition.refs.cyclePoolSelect.el.hasAttribute('hidden'), true);
  } finally {
    hostTransition.destroy();
  }

  // Editable preview mode always hides accountChipEl
  const hostEditable = createConsumptionCanvasHost({
    preview: true,
    previewEditable: true,
    initialRange: 'today',
    initialAccount: 'bob@example.com',
  });
  try {
    hostEditable.syncToolbarImmediate({
      range: 'today',
      cyclePool: 'all',
      accountFilter: 'bob@example.com',
      currentAccountEmail: 'alice@example.com',
      quotaPools: [],
      consumption: {
        availableAccounts: ['alice@example.com', 'bob@example.com'],
        hasUnattributedAccounts: false,
      },
      settings: {},
    });
    assert.equal(hostEditable.refs.accountChipEl.hasAttribute('hidden'), true);
  } finally {
    hostEditable.destroy();
  }
});

test('audit regressions: backend VS Code local snapshots, BYOK isolation, conversation fast-scope, cache carry-forward, and expired pct', (t) => {
  const nowMs = Date.now();
  const HOUR = 3600 * 1000;
  const futureResetIso = new Date(nowMs + 2 * HOUR).toISOString();
  const futureWeeklyIso = new Date(nowMs + 4 * 24 * HOUR).toISOString();
  const expiredIso = new Date(nowMs - 2 * HOUR).toISOString();

  // P2-1: Expired reset times strip stale remainingPct / weeklyRemainingPct
  const expiredCtx = resolveAccountCycleContext({
    accountFilter: 'bob@example.com',
    currentAccountName: 'alice@example.com',
    savedAccountSnapshots: {
      'bob@example.com': {
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            remainingPct: 15,
            weeklyRemainingPct: 30,
            resetTime: expiredIso,
            weeklyResetTime: expiredIso,
          },
          {
            poolKey: 'Claude & GPT',
            poolLabel: 'Claude & GPT',
            remainingPct: 80,
            weeklyRemainingPct: 75,
            resetTime: futureResetIso,
            weeklyResetTime: futureWeeklyIso,
          },
        ],
      },
    },
    nowMs,
  });
  const gemPool = expiredCtx.scopedQuotaPools.find((p) => p.poolKey === 'Gemini');
  const claudePool = expiredCtx.scopedQuotaPools.find((p) => p.poolKey === 'Claude & GPT');
  assert.equal(gemPool.remainingPct, undefined);
  assert.equal(gemPool.weeklyRemainingPct, undefined);
  assert.equal(claudePool.remainingPct, 80);
  assert.equal(claudePool.weeklyRemainingPct, 75);

  // P1-1 & P1-2 & P1-3 & P1-4 & P1-5
  const cids = ['audit-conv-1', 'audit-conv-2'];
  t.after(() => {
    for (const cid of cids) removeCachedTrajectory(cid);
    clearUsageAggregatorMemo();
    clearCompletedTelemetrySnapshots();
    resetAccountQuotaHistoryState();
  });

  clearUsageAggregatorMemo();
  clearCompletedTelemetrySnapshots();
  resetAccountQuotaHistoryState();

  recordAccountQuotaSnapshot(
    'bob@example.com',
    [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        remainingPct: 70,
        weeklyRemainingPct: 65,
        resetTime: futureResetIso,
        weeklyResetTime: futureWeeklyIso,
      },
    ],
    nowMs - 60_000,
    { isActiveHost: false }
  );

  const bobStep = {
    modelKey: 'gemini-3.1-pro',
    responseModel: 'gemini-3.1-pro',
    accountName: 'bob@example.com',
    inputTokens: 1500,
    outputTokens: 500,
    createdAtMs: nowMs - 30 * 60 * 1000,
  };
  const aliceStep = {
    modelKey: 'gemini-3.1-pro',
    responseModel: 'gemini-3.1-pro',
    accountName: 'alice@example.com',
    inputTokens: 3000,
    outputTokens: 1000,
    createdAtMs: nowMs - 15 * 60 * 1000,
  };
  setCachedTrajectory('audit-conv-1', {
    cascadeId: 'audit-conv-1',
    title: 'Mixed Audit Conv',
    accountName: 'alice@example.com',
    steps: [bobStep, aliceStep],
  });
  setCachedTrajectory('audit-conv-2', {
    cascadeId: 'audit-conv-2',
    title: 'Bob Historical Conv',
    accountName: 'bob@example.com',
    steps: [{ ...bobStep, createdAtMs: nowMs - 2 * HOUR }],
  });

  // P1-2: Host is using Gemini API Key override -> non-active Bob's official Gemini steps MUST NOT be dropped
  const hostByokDynamicMap = new Map([
    ['gemini-3.1-pro', { label: 'Gemini 3.1 Pro', billingChannel: 'gemini_api' }],
  ]);
  const sanitized = sanitizeModelInputsForAccountFilter(
    {
      dynamicModelMap: hostByokDynamicMap,
      runtimeBillingMode: 'gemini_api',
      hasOfficialSubscriptionBuckets: false,
      catalogRevision: pricingCatalogRevision,
      phaseEpoch: getPricingPhaseEpoch(),
    },
    { hasRecordedPools: true }
  );
  assert.equal(sanitized.runtimeBillingMode, '');
  assert.equal(sanitized.hasOfficialSubscriptionBuckets, true);
  assert.equal(sanitized.dynamicModelMap.get('gemini-3.1-pro').billingChannel, 'official');

  const resolveStepModel = createStepModelResolver(new Map(), 'auto', '');
  const modelInputs = {
    dynamicModelMap: hostByokDynamicMap,
    runtimeBillingMode: 'gemini_api',
    cliBillingMode: '',
    hasOfficialSubscriptionBuckets: false,
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    consumptionFlags: ALL_CONSUMPTION_COMPUTE_FLAGS,
  };

  // Seed usage snapshot (all accounts)
  const full1 = aggregateMultiWindowUsage({
    filterOpts: { range: 'cycle' },
    cycleAnchors: {},
    isCustomWeeklyMode: false,
    currentAccountName: 'alice@example.com',
    activeCascadeId: 'audit-conv-1',
    resolveStepModel,
    quotaPoolsMap: new Map(),
    modelInputs,
    nowMs,
  });

  const aggCtx = {
    cycleAnchors: {},
    isCustomWeeklyMode: false,
    currentAccountName: 'alice@example.com',
    activeCascadeId: 'audit-conv-1',
    activeFamilyCascadeIds: new Set(['audit-conv-1']),
    resolveStepModel,
    quotaPoolsMap: new Map(),
    modelInputs,
  };

  // Local VS Code endpoint (isRemote: true, isLocalVsCode: true) MUST reuse local saved snapshots
  const localVsCodeEp = { id: 'vscode-local', isRemote: true, isLocalVsCode: true };
  const vsCodeBob = buildAccountScopedConsumptionOverride({
    requestedAccount: 'bob@example.com',
    filterOpts: { range: 'cycle', pool: 'Gemini' },
    aggCtx,
    conversations: [],
    endpoint: localVsCodeEp,
    nowMs,
  });
  assert.equal(vsCodeBob.consumption.scopedQuotaPools.length, 1);
  assert.equal(vsCodeBob.consumption.scopedQuotaPools[0].poolKey, 'Gemini');
  assert.equal(vsCodeBob.consumption.selectedRange.isFallbackWeek, undefined);
  // Bob's 2 Gemini steps (2000 + 2000 = 4000 tokens) MUST survive active-host Gemini API Key override
  assert.equal(vsCodeBob.consumption.account.totalTokens, 4000);
  assert.equal(vsCodeBob.consumption.account.calls, 2);

  // Local endpoint: populate Bob's monthly & selectedRange caches, then mutate ONLY Alice's conversation (2s streaming)
  const bobLocalBefore = buildAccountScopedConsumptionOverride({
    requestedAccount: 'bob@example.com',
    filterOpts: { range: 'today' },
    aggCtx,
    conversations: [],
    endpoint: null,
    nowMs,
  });
  assert.equal(bobLocalBefore.consumption.account.totalTokens, 4000);
  const snapBefore = lastUsageSnapshotsByEndpoint.get('local');
  assert.ok(snapBefore.monthlyByAccount.has(`${new Date(nowMs).getFullYear()}|bob@example.com`));

  // Add a brand-new Alice-only conversation -> full.mjs replaces activeSnap, Bob's cache MUST carry forward!
  setCachedTrajectory('audit-conv-alice-live', {
    cascadeId: 'audit-conv-alice-live',
    title: 'Alice Live Streaming',
    accountName: 'alice@example.com',
    steps: [{ ...aliceStep, createdAtMs: nowMs - 1000 }],
  });
  t.after(() => removeCachedTrajectory('audit-conv-alice-live'));
  aggregateMultiWindowUsage({
    filterOpts: { range: 'cycle' },
    cycleAnchors: {},
    isCustomWeeklyMode: false,
    currentAccountName: 'alice@example.com',
    activeCascadeId: 'audit-conv-alice-live',
    resolveStepModel,
    quotaPoolsMap: new Map(),
    modelInputs,
    nowMs: nowMs + 2000,
  });
  const snapAfter = lastUsageSnapshotsByEndpoint.get('local');
  assert.notEqual(snapAfter, snapBefore);
  assert.ok(
    snapAfter.monthlyByAccount.has(`${new Date(nowMs).getFullYear()}|bob@example.com`),
    'expected untouched Bob monthly cache to carry forward across Alice streaming snapshot'
  );

  // P1-5: Changing Bob's recorded quota resetTime bumps usageRevision on snapshot
  const revBeforeQuotaUpdate = snapAfter.revision;
  recordAccountQuotaSnapshot(
    'bob@example.com',
    [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        remainingPct: 55,
        weeklyRemainingPct: 50,
        resetTime: new Date(nowMs + 3 * HOUR).toISOString(),
        weeklyResetTime: new Date(nowMs + 5 * 24 * HOUR).toISOString(),
      },
    ],
    nowMs + 2000,
    { isActiveHost: false }
  );
  const bobAfterQuotaUpdate = buildAccountScopedConsumptionOverride({
    requestedAccount: 'bob@example.com',
    filterOpts: { range: 'cycle' },
    aggCtx,
    conversations: [],
    endpoint: null,
    nowMs: nowMs + 2000,
  });
  assert.ok(
    bobAfterQuotaUpdate.consumption.revision > revBeforeQuotaUpdate,
    'expected cycleAnchorSig change to bump usageRevision'
  );

  // P1-3: aggregateConsumptionPresetBundle computes monthlySeries at most once even when sameSnapshot is false
  let resolveCount = 0;
  const countingResolver = (st) => {
    resolveCount += 1;
    return resolveStepModel(st);
  };
  clearUsageAggregatorMemo();
  const presetBundle = aggregateConsumptionPresetBundle({
    ...aggCtx,
    resolveStepModel: countingResolver,
    filterOpts: { account: 'bob@example.com' },
    nowMs: nowMs + 2000,
  });
  assert.ok(Array.isArray(presetBundle.monthlySeries) && presetBundle.monthlySeries.length === 12);
  // 2 Bob steps in monthly (1 pass = 2 calls) + preset range passes; verify strictly bounded (not 10x monthly)
  assert.ok(resolveCount <= 20, `expected single monthly pass, got ${resolveCount} resolve calls`);

  // P1-4: tryBuildFastConversationPayload respects filterOpts.account
  const liveSettings = loadSettings();
  rememberCompletedTelemetrySnapshot('local', {
    endpointSig: String(lsRuntimeEndpoint.addr || ''),
    measurementVersion: MEASUREMENT_VERSION,
    weeklyLimitMode: liveSettings.weeklyLimitMode,
    weeklyTokenBudget: liveSettings.weeklyTokenBudget,
    weeklyCostBudget: liveSettings.weeklyCostBudget,
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    promptCacheTtlSig: JSON.stringify([
      liveSettings.promptCacheFamilyTtlSec || null,
      liveSettings.promptCacheModelTtlSec || null,
    ]),
    consumptionFlagsSig: resolveConsumptionComputeFlags(liveSettings).sig,
    accountCatalog: { availableAccounts: ['alice@example.com', 'bob@example.com'], hasUnattributedAccounts: false },
    allMonthlySeries: { year: new Date(nowMs).getFullYear(), series: full1.monthlySeries },
    basePayload: {
      endpoint: { id: 'local', isRemote: false },
      uiBundleVersion: 'test',
      account: { email: 'alice@example.com' },
      quotas: { weeklyCapacityEstimate: null, externalChannels: [] },
    },
    sessions: {
      conversations: [{ cascadeId: 'audit-conv-1', title: 'Mixed Audit Conv' }],
    },
    knownUpstreamByModelKey: new Map(),
    quotaContext: {
      quotaPoolsMap: new Map(),
      isCustomWeeklyMode: false,
      weekBucket: {},
      quotaWeekBucket: {},
      poolsWeeklySummary: [],
    },
    safetyMonitorSnapshot: null,
    aggContext: {
      ...aggCtx,
      modelInputs: { ...modelInputs, consumptionFlags: resolveConsumptionComputeFlags(liveSettings) },
    },
  });
  const convBob = tryBuildFastConversationPayload('audit-conv-1', { range: 'all', account: 'bob@example.com' });
  const convAll = tryBuildFastConversationPayload('audit-conv-1', { range: 'all', account: 'all' });
  assert.ok(convBob && convAll);
  assert.equal(convBob.consumption.session.totalTokens, 2000);
  assert.equal(convAll.consumption.session.totalTokens, 6000);
});

test('audit regressions: frontend stale cycle-pool guard, vanished-account revalidate, catalog non-regression, and per-account prefetch map', async (t) => {
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    resetTelemetryForEndpointSwitch();
    clearConsumptionRangeCache();
  });

  invalidateConsumptionCache();
  // P1-3: applyCachedConsumptionSlice must NOT overwrite rev=6 availableAccounts with stale rev=5 cache
  const freshTel = {
    endpoint: { id: 'local', isRemote: false, label: '' },
    account: { status: 'signedIn', email: 'alice@example.com' },
    consumption: {
      revision: 6,
      selectedRange: { key: 'today', account: 'all', label: '今日', startMs: 1, endMs: 2 },
      account: { totalTokens: 9000, calls: 4 },
      trendSeries: [],
      sourcesBreakdown: [],
      topConversations: [],
      topWorkspaces: [],
      modelCongestion: [],
      availableAccounts: ['alice@example.com', 'bob@example.com'],
      hasUnattributedAccounts: false,
    },
    modelBreakdown: [],
    quotas: { pools: [{ poolKey: 'Gemini', poolLabel: 'Gemini' }] },
  };
  recordConsumptionSliceToCache(
    {
      ...freshTel.consumption,
      revision: 5,
      selectedRange: { key: '7d', account: 'all', label: '近7天', startMs: 1, endMs: 2 },
      availableAccounts: ['alice@example.com'],
    },
    [],
    { usageRevision: 5, conversationId: 'c1' }
  );
  const applied = applyCachedConsumptionSlice(
    freshTel,
    getConsumptionRangeCacheEntry(makeConsumptionRangeCacheKey('7d', 0, 0, 'all', 'all')),
    6
  );
  assert.deepEqual(applied.consumption.availableAccounts, ['alice@example.com', 'bob@example.com']);

  // P1-1: Stale cross-account poll must NOT wipe Bob's valid selectedCyclePool
  const bobPoolTel = {
    ...freshTel,
    consumption: {
      ...freshTel.consumption,
      selectedRange: { key: 'cycle', pool: 'Claude & GPT', account: 'bob@example.com', label: '当前周期', startMs: 1, endMs: 2 },
      scopedQuotaPools: [{ poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT' }],
    },
  };
  telemetryStore.setState(
    {
      selectedTimeRange: 'cycle',
      selectedCyclePool: 'all',
      selectedConsumptionAccount: 'all',
      telemetry: freshTel,
    },
    { sync: true }
  );
  let resolveStaleAllPoll;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (!u.includes('scope=')) {
      return new Promise((resolve) => {
        resolveStaleAllPoll = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => structuredClone(freshTel),
            text: async () => JSON.stringify(freshTel),
          });
      });
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ scope: 'consumption-presets', usageRevision: 6, account: 'bob@example.com', ranges: {} }),
      text: async () => '{}',
    };
  };
  const stalePollTask = fetchTelemetry({ force: false });
  // Mid-flight, user switches to Bob and chooses Claude & GPT pool
  telemetryStore.setState(
    {
      selectedConsumptionAccount: 'bob@example.com',
      selectedCyclePool: 'Claude & GPT',
      telemetry: bobPoolTel,
    },
    { sync: true }
  );
  resolveStaleAllPoll();
  await stalePollTask;
  assert.equal(
    telemetryStore.getState().selectedCyclePool,
    'Claude & GPT',
    'stale all-account poll must not wipe Bob selectedCyclePool'
  );

  // P1-2: When selected account disappears and 'all' is not cached, poll immediately triggers silent scope=consumption revalidate for 'all'
  clearConsumptionRangeCache();
  const vanishedTel = {
    ...freshTel,
    consumption: {
      ...freshTel.consumption,
      revision: 7,
      selectedRange: { key: 'custom', account: 'bob@example.com', label: '自定义', startMs: 100, endMs: 200 },
      availableAccounts: ['alice@example.com'],
    },
  };
  telemetryStore.setState(
    {
      selectedTimeRange: 'custom',
      customStartMs: 100,
      customEndMs: 200,
      selectedCyclePool: 'all',
      selectedConsumptionAccount: 'bob@example.com',
      telemetry: bobPoolTel,
    },
    { sync: true }
  );
  const revalidateUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    revalidateUrls.push(u);
    if (!u.includes('scope=')) {
      return {
        ok: true,
        status: 200,
        json: async () => structuredClone(vanishedTel),
        text: async () => JSON.stringify(vanishedTel),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        scope: 'consumption',
        usageRevision: 7,
        consumption: {
          ...vanishedTel.consumption,
          selectedRange: { key: 'custom', account: 'all', label: '自定义', startMs: 100, endMs: 200 },
        },
        modelBreakdown: [],
      }),
      text: async () => '{}',
    };
  };
  await fetchTelemetry({ force: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(telemetryStore.getState().selectedConsumptionAccount, 'all');
  assert.ok(
    revalidateUrls.some((u) => u.includes('scope=consumption') && !u.includes('account=bob')),
    'expected immediate silent revalidate for reconciled all-accounts slice'
  );

  // P2: Per-account prefetch map avoids redundant scope=consumption-presets fetch when toggling all -> bob -> all
  clearConsumptionRangeCache();
  const presetKeys = ['today', '7d'];
  const makePresetResp = (acct) => ({
    scope: 'consumption-presets',
    usageRevision: 9,
    account: acct,
    availableAccounts: ['alice@example.com', 'bob@example.com'],
    ranges: Object.fromEntries(
      presetKeys.map((k) => [
        k,
        {
          selectedRange: { key: k, account: acct, label: k, startMs: 1, endMs: 2 },
          account: { totalTokens: 100, calls: 1 },
          trendSeries: [],
          sourcesBreakdown: [],
          modelBreakdown: [],
        },
      ])
    ),
  });
  let presetCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('scope=consumption-presets')) {
      presetCalls += 1;
      const acct = u.includes('account=bob') ? 'bob@example.com' : 'all';
      const resp = makePresetResp(acct);
      return { ok: true, status: 200, json: async () => resp, text: async () => JSON.stringify(resp) };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  telemetryStore.setState(
    {
      selectedTimeRange: 'today',
      selectedConsumptionAccount: 'all',
      telemetry: {
        ...freshTel,
        settings: { consumptionModules: ['overview'], consumptionTimeRanges: presetKeys },
        consumption: { ...freshTel.consumption, revision: 9 },
      },
    },
    { sync: true }
  );
  await prefetchConsumptionPresets();
  assert.equal(presetCalls, 1);
  telemetryStore.setState({ selectedConsumptionAccount: 'bob@example.com' }, { sync: true });
  await prefetchConsumptionPresets();
  assert.equal(presetCalls, 2);
  telemetryStore.setState({ selectedConsumptionAccount: 'all' }, { sync: true });
  await prefetchConsumptionPresets();
  assert.equal(presetCalls, 2, 'toggling back to all at same revision must reuse cached presets without re-fetching');

  // Compact cross-year date span omits redundant years only when span < 1 full year and ends in current year
  const ref2027 = new Date(2027, 0, 2, 12, 0, 0).getTime();
  assert.equal(
    formatDateSpanBadge(new Date(2026, 2, 23).getTime(), new Date(2027, 0, 2).getTime(), {
      locale: 'zh-CN',
      nowMs: ref2027,
    }),
    '3月23日 ~ 1月2日'
  );
  assert.equal(
    formatDateSpanBadge(new Date(2026, 11, 26).getTime(), new Date(2027, 0, 2).getTime(), {
      locale: 'en-US',
      nowMs: ref2027,
    }),
    'Dec 26 ~ Jan 2'
  );
  // Colliding or >= 1 year spans MUST keep years to avoid ambiguity
  assert.equal(
    formatDateSpanBadge(new Date(2026, 0, 2).getTime(), new Date(2027, 0, 2).getTime(), {
      locale: 'zh-CN',
      nowMs: ref2027,
    }),
    '2026年1月2日 ~ 2027年1月2日'
  );
  assert.equal(
    formatDateSpanBadge(new Date(2026, 2, 23).getTime(), new Date(2027, 3, 1).getTime(), {
      locale: 'zh-CN',
      nowMs: new Date(2027, 3, 1).getTime(),
    }),
    '2026年3月23日 ~ 2027年4月1日'
  );
  assert.equal(
    formatDateSpanBadge(new Date(2024, 11, 26).getTime(), new Date(2025, 0, 2).getTime(), {
      locale: 'zh-CN',
      nowMs: ref2027,
    }),
    '2024年12月26日 ~ 2025年1月2日'
  );
  assert.equal(
    formatDateSpanBadge(new Date(2026, 2, 23).getTime(), new Date(2027, 0, 2).getTime(), {
      locale: 'zh-CN',
      forceYear: true,
    }),
    '2026年3月23日 ~ 2027年1月2日'
  );
});
