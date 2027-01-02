/**
 * @fileoverview Regression suite for Remote-SSH Phase 1 cold-start transfer optimization:
 * 1. HTTPS Tier-1 gzip request/gunzip decompression and ERR_REMOTE_RESPONSE_TOO_LARGE Tier-2 guard;
 * 2. Cold-start GetUserStatus deduplication inside getOfficialQuotaSummary;
 * 3. Lossless Steps(trajectoryVerbosity: 2) + GM multi-page fetching, running tail-15 FULL overlay,
 *    and transparent 404/501 fallback without tripping Tier-2 circuit breaker;
 * 4. Paginated remote incremental tail (small running FULL single-RPC vs large PROD_UI multi-page);
 * 5. Authoritative ListBackgroundTasks filtering (daemon exclusion + PROD_UI false-positive guard);
 * 6. Per-cascadeId exponential timeout backoff anti-livelock and recency-first cold-start drain.
 */

import './isolated-telemetry-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { gzipSync } from 'node:zlib';

import {
  clearRemoteEndpointRegistry,
  registerRemoteEndpoint,
  resetRemoteEndpointTransportState,
  setRemoteWindowRpcInvoker,
  shouldRemoteEndpointPreferTier2,
} from '../backend/upstream/endpoints.mjs';
import {
  callLsRpc,
  getOfficialQuotaSummary,
  getRemoteUserStatusCached,
  postLoopbackHttpsJson,
  setLoopbackHttpsRequester,
} from '../backend/upstream/rpc.mjs';
import { buildWindowRemoteRpcExpression } from '../backend/bridge/window-rpc.mjs';
import vm from 'node:vm';
import { isDaemonBackgroundTaskStep } from '../backend/metrics/activity.mjs';
import {
  CLIENT_TRAJECTORY_VERBOSITY_PROD_UI,
  clearAllRemoteTimeoutBackoffs,
  clearRemoteTimeoutBackoff,
  fetchRemoteBackgroundTasksByConversation,
  fetchRemoteIncrementalTailPaginated,
  fetchRemoteTrajectoryViaProdUiSteps,
  isRemoteConvInTimeoutBackoff,
  isRemoteTrajUnsupportedError,
  partitionRemoteColdStartQueue,
  recordRemoteTimeoutBackoff,
  scheduleRemoteOlderHistoryDrain,
  stripUnconfirmedBgTaskStepsForLiveActivity,
} from '../backend/scanner/remote-trajectory.mjs';
import { backendHarness } from './backend-harness.mjs';

test('postLoopbackHttpsJson negotiates gzip, gunzips responses, and skips Tier-2 trip on oversized response or optional-method 404', async (t) => {
  t.after(() => {
    setLoopbackHttpsRequester(null);
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  });

  const capturedHeaders = [];
  const samplePayload = {
    steps: Array.from({ length: 40 }, (_, i) => ({
      idx: i,
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      text: 'repeated-compressible-payload-'.repeat(20),
    })),
  };
  const gzipped = gzipSync(Buffer.from(JSON.stringify(samplePayload), 'utf8'));

  setLoopbackHttpsRequester((opts, onResponse) => {
    capturedHeaders.push(opts.headers);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip' };
      onResponse(res);
      res.emit('data', gzipped.subarray(0, Math.floor(gzipped.length / 2)));
      res.emit('data', gzipped.subarray(Math.floor(gzipped.length / 2)));
      res.emit('end');
    };
    return req;
  });

  const res = await postLoopbackHttpsJson(
    'https://127.0.0.1:44101/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps',
    'tok-gz',
    '{"cascadeId":"c1"}',
    5000
  );
  assert.equal(res.ok, true);
  assert.equal(capturedHeaders[0]['Accept-Encoding'], 'gzip');
  const parsed = await res.json();
  assert.equal(parsed.steps.length, 40);

  // Oversized response sets ERR_REMOTE_RESPONSE_TOO_LARGE and does NOT trip Tier-2 circuit breaker
  let tier2Calls = 0;
  setRemoteWindowRpcInvoker(async () => {
    tier2Calls += 1;
    return { ok: true };
  });
  const ep = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44102',
    baseUrl: 'https://127.0.0.1:44102',
    csrfToken: 'tok-large',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/gz-test',
    hostLabel: 'gz-host',
    stableHostKey: 'gz-host',
  });
  setLoopbackHttpsRequester((_opts, onResponse) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      onResponse(res);
      res.emit('data', Buffer.alloc(33 * 1024 * 1024, 65));
      res.emit('end');
    };
    return req;
  });
  await assert.rejects(
    () => callLsRpc('GetCascadeTrajectory', { cascadeId: 'huge' }, 5000, ep),
    (err) => err?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE'
  );
  assert.equal(tier2Calls, 0);
  assert.equal(shouldRemoteEndpointPreferTier2(ep), false);

  // Optional method 404 (ListBackgroundTasks / Steps) does NOT trip Tier-2 circuit breaker
  setLoopbackHttpsRequester((_opts, onResponse) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 404;
      res.headers = {};
      onResponse(res);
      res.emit('data', Buffer.from('unimplemented'));
      res.emit('end');
    };
    return req;
  });
  await assert.rejects(
    () => callLsRpc('ListBackgroundTasks', {}, 2500, ep),
    /failed \(404\)/
  );
  assert.equal(tier2Calls, 0);
  assert.equal(shouldRemoteEndpointPreferTier2(ep), false);
});

test('getOfficialQuotaSummary reuses knownUserStatus on remote endpoints without duplicate GetUserStatus RPC', async (t) => {
  t.after(() => {
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  });

  const calls = [];
  setRemoteWindowRpcInvoker(async (_ep, method) => {
    calls.push(method);
    if (method === 'RetrieveUserQuotaSummary') {
      return { response: { groups: [{ groupName: 'Gemini', remainingFraction: 0.8 }] } };
    }
    if (method === 'GetUserStatus') {
      return { userStatus: { email: 'remote@example.com' } };
    }
    return {};
  });

  const ep = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44105',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/quota-dedup',
    hostLabel: 'quota-dedup-host',
    stableHostKey: 'quota-dedup-host',
  });

  const quota = await getOfficialQuotaSummary(true, 'remote@example.com', ep, {
    email: 'remote@example.com',
    isAdc: false,
  });
  assert.equal(quota.data.groups.length, 1);
  assert.deepEqual(calls, ['RetrieveUserQuotaSummary']);
});

test('fetchRemoteTrajectoryViaProdUiSteps paginates PROD_UI steps, overlays running tail FULL steps, and falls back on 501', async () => {
  const ep = { id: 'remote:ssh-prod-ui' };
  const makeStep = (idx, full = false) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      ...(full ? { toolCall: { name: 'run_command', argumentsJson: '{"cmd":"echo hi"}' } } : {}),
    },
  });
  const totalSteps = 30;
  const rpcCalls = [];
  const callRpc = async (method, payload) => {
    rpcCalls.push({ method, payload });
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Number(payload.stepOffset || 0);
      const isProdUi = payload.trajectoryVerbosity === CLIENT_TRAJECTORY_VERBOSITY_PROD_UI;
      if (isProdUi) {
        // Simulate 2 paginated pages (20 + 10)
        const end = Math.min(totalSteps, off + 20);
        return { steps: Array.from({ length: Math.max(0, end - off) }, (_, k) => makeStep(off + k, false)) };
      }
      // Running tail FULL request
      return { steps: Array.from({ length: totalSteps - off }, (_, k) => makeStep(off + k, true)) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      return { generatorMetadata: [{ stepIndices: [0] }] };
    }
    return {};
  };

  const out = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: 'cid-paginated', rawStepCount: totalSteps },
    endpoint: ep,
    isRunning: true,
    getTimeoutMs: () => 12_000,
    callRpc,
  });
  assert.equal(out.aborted, false);
  assert.equal(out.trajRes.usedProdUiSteps, true);
  assert.equal(out.trajRes.trajectory.steps.length, 30);
  // First 15 steps stay PROD_UI (no toolCall); tail 15 steps have FULL toolCall overlaid
  assert.equal(out.trajRes.trajectory.steps[5].metadata.toolCall, undefined);
  assert.equal(out.trajRes.trajectory.steps[29].metadata.toolCall.name, 'run_command');
  const prodUiPages = rpcCalls.filter(
    (c) => c.method === 'GetCascadeTrajectorySteps' && c.payload.trajectoryVerbosity === 2
  );
  assert.equal(prodUiPages.length, 2);
  assert.equal(prodUiPages[0].payload.stepOffset, 0);
  assert.equal(prodUiPages[1].payload.stepOffset, 20);

  // Protojson empty `{}` from GeneratorMetadata (0 model calls) must NOT trip _remoteProdUiUnsupported
  const epEmptyGm = { id: 'remote:ssh-empty-gm' };
  const emptyGmRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: 'cid-empty-gm', rawStepCount: 1 },
    endpoint: epEmptyGm,
    isRunning: false,
    getTimeoutMs: () => 12_000,
    callRpc: async (method) => {
      if (method === 'GetCascadeTrajectorySteps') {
        return {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_USER_INPUT',
              metadata: { sourceTrajectoryStepInfo: { stepIndex: 0 } },
            },
          ],
        };
      }
      return {};
    },
  });
  assert.equal(emptyGmRes?.trajRes?.usedProdUiSteps, true);
  assert.deepEqual(emptyGmRes?.trajRes?.trajectory?.generatorMetadata, []);
  assert.equal(Boolean(epEmptyGm._remoteProdUiUnsupported), false);

  // Legacy 501 fallback marks endpoint unsupported and returns null cleanly
  const epLegacy = { id: 'remote:ssh-legacy' };
  const legacyRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: 'cid-old', rawStepCount: 10 },
    endpoint: epLegacy,
    isRunning: false,
    getTimeoutMs: () => 12_000,
    callRpc: async () => {
      throw new Error('Remote RPC GetCascadeTrajectorySteps failed (501): unimplemented');
    },
  });
  assert.equal(legacyRes, null);
  assert.equal(epLegacy._remoteProdUiUnsupported, true);

  // Transient non-timeout 500 falls back to GetCascadeTrajectory without permanently disabling PROD_UI
  const epTransient = { id: 'remote:ssh-transient' };
  const transientRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: 'cid-transient', rawStepCount: 10 },
    endpoint: epTransient,
    isRunning: false,
    getTimeoutMs: () => 12_000,
    callRpc: async () => {
      throw new Error('Remote RPC GetCascadeTrajectorySteps failed (500): temporary error');
    },
  });
  assert.equal(transientRes, null);
  assert.equal(Boolean(epTransient._remoteProdUiUnsupported), false);
});

test('fetchRemoteIncrementalTailPaginated uses single FULL call for small running delta and paginated PROD_UI for large catch-up', async () => {
  // 1. Small running delta (3 steps) -> single FULL call, no extra tail overlay
  const smallCalls = [];
  const smallOut = await fetchRemoteIncrementalTailPaginated({
    conv: { cascadeId: 'cid-inc', rawStepCount: 53 },
    candCursor: { stableRawStepOffset: 50, stableGenMetaOffset: 10 },
    endpoint: { id: 'remote:ssh-inc' },
    isRunning: true,
    getTimeoutMs: () => 12_000,
    callRpc: async (method, payload) => {
      smallCalls.push({ method, payload });
      if (method === 'GetCascadeTrajectorySteps') {
        return { steps: [50, 51, 52].map((i) => ({ idx: i, metadata: { sourceTrajectoryStepInfo: { stepIndex: i } } })) };
      }
      return { generatorMetadata: [] };
    },
  });
  assert.equal(smallOut.steps.length, 3);
  const smallStepsCalls = smallCalls.filter((c) => c.method === 'GetCascadeTrajectorySteps');
  assert.equal(smallStepsCalls.length, 1);
  assert.equal(smallStepsCalls[0].payload.trajectoryVerbosity, undefined);

  // 2. Large idle catch-up delta (45 steps across 2 pages) -> paginated PROD_UI
  const largeCalls = [];
  const largeOut = await fetchRemoteIncrementalTailPaginated({
    conv: { cascadeId: 'cid-inc-big', rawStepCount: 95 },
    candCursor: { stableRawStepOffset: 50, stableGenMetaOffset: 10 },
    endpoint: { id: 'remote:ssh-inc' },
    isRunning: false,
    getTimeoutMs: () => 12_000,
    callRpc: async (method, payload) => {
      largeCalls.push({ method, payload });
      if (method === 'GetCascadeTrajectorySteps') {
        const off = Number(payload.stepOffset || 0);
        const end = Math.min(95, off + 25);
        return {
          steps: Array.from({ length: Math.max(0, end - off) }, (_, k) => ({
            metadata: { sourceTrajectoryStepInfo: { stepIndex: off + k } },
          })),
        };
      }
      return { generatorMetadata: [] };
    },
  });
  assert.equal(largeOut.steps.length, 45);
  assert.equal(largeOut.truncated, false);
  const largeStepsCalls = largeCalls.filter((c) => c.method === 'GetCascadeTrajectorySteps');
  assert.equal(largeStepsCalls.length, 2);
  assert.equal(largeStepsCalls[0].payload.trajectoryVerbosity, CLIENT_TRAJECTORY_VERBOSITY_PROD_UI);
  assert.equal(largeStepsCalls[1].payload.stepOffset, 75);
});

test('ListBackgroundTasks filters daemon tasks and prevents PROD_UI false-positive active background tasks', async (t) => {
  t.after(() => {
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  });

  setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'ListBackgroundTasks') {
      return {
        tasks: [
          {
            conversationId: 'cid-bg-1',
            task: { taskId: 't-daemon', toolName: 'run_command', isDaemon: true, stepIndex: 3 },
          },
          {
            conversationId: 'cid-bg-1',
            task: {
              taskId: 't-real',
              toolName: 'run_command',
              toolSummary: 'Build bundle',
              isDaemon: false,
              stepIndex: 5,
            },
          },
        ],
      };
    }
    return {};
  });

  const ep = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44108',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/bg-tasks',
    hostLabel: 'bg-host',
    stableHostKey: 'bg-host',
  });
  const map = await fetchRemoteBackgroundTasksByConversation(ep, (m, b, t) =>
    callLsRpc(m, b, t, ep)
  );
  assert.ok(map instanceof Map);
  const list = map.get('cid-bg-1');
  assert.equal(list.length, 1);
  assert.equal(list[0].taskDetails.id, 't-real');
  assert.equal(list[0].taskDetails.title, 'Build bundle');

  // End-to-end harness: PROD_UI stripped manage_task(kill) args on an IDLE conv,
  // but authoritative empty ListBackgroundTasks ({ tasks: [] }) prevents false-positive RUNNING flip!
  const h = backendHarness({ userStatus: { email: 'local@example.com' } });
  const epH = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44109',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/bg-auth',
    hostLabel: 'bg-auth-host',
    stableHostKey: 'bg-auth-host',
  });
  const cid = '66666666-6666-4666-8666-000000000001';
  h.setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return { tasks: [] };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            stepCount: 2,
            createdTime: '2026-12-01T00:00:00Z',
            lastModifiedTime: '2026-12-01T00:05:00Z',
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      return {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              createdAt: '2026-12-01T00:00:00Z',
              completedAt: '2026-12-01T00:00:02Z',
              generatorModel: 'gemini-4-carbon-high',
              sourceTrajectoryStepInfo: { stepIndex: 0 },
              modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
            },
          },
          {
            type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
            status: 'CORTEX_STEP_STATUS_RUNNING',
            metadata: { createdAt: '2026-12-01T00:00:03Z', sourceTrajectoryStepInfo: { stepIndex: 1 } },
            // Without ListBackgroundTasks, stripped isDaemon args would falsely mark conv RUNNING
            taskDetails: { id: 'daemon-1', title: 'dev server' },
          },
        ],
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: [] };
    return {};
  });
  const res = await h.executeTelemetryAction({ conversationId: cid, range: 'all' }, { endpointId: epH.id });
  const body = JSON.parse(res.body);
  assert.equal(body.activeConversation.status, 'CASCADE_RUN_STATUS_IDLE');
});

test('timeout exponential backoff prevents running-session livelock across sig changes, and cold start prioritizes recent window over >7d history', async () => {
  // 1. Unit check: true exponential backoff 30s -> 60s -> 120s across expired windows, quiet decay, and clear
  const ep = {};
  const t0 = 1_000_000;
  assert.equal(recordRemoteTimeoutBackoff(ep, 'cid-live', t0), 30_000);
  assert.equal(isRemoteConvInTimeoutBackoff(ep, 'cid-live', t0 + 15_000), true);
  assert.equal(isRemoteConvInTimeoutBackoff(ep, 'cid-live', t0 + 30_000), false);
  // Expiry must preserve count so consecutive retry escalates to 60s -> 120s instead of resetting to 30s!
  assert.equal(recordRemoteTimeoutBackoff(ep, 'cid-live', t0 + 31_000), 60_000);
  assert.equal(isRemoteConvInTimeoutBackoff(ep, 'cid-live', t0 + 91_000), false);
  assert.equal(recordRemoteTimeoutBackoff(ep, 'cid-live', t0 + 92_000), 120_000);
  // Quiet decay (> cooldownMs + 5m) clears entry and resets count to 30s
  assert.equal(isRemoteConvInTimeoutBackoff(ep, 'cid-live', t0 + 92_000 + 120_000 + 300_000), false);
  assert.equal(recordRemoteTimeoutBackoff(ep, 'cid-live', t0 + 600_000), 30_000);
  clearRemoteTimeoutBackoff(ep, 'cid-live');
  assert.equal(isRemoteConvInTimeoutBackoff(ep, 'cid-live', t0 + 601_000), false);
  recordRemoteTimeoutBackoff(ep, 'cid-live', t0 + 602_000);
  clearAllRemoteTimeoutBackoffs(ep);
  assert.equal(isRemoteConvInTimeoutBackoff(ep, 'cid-live', t0 + 603_000), false);

  // 2. Cold-start partition: foreground takes priority + recent (<=7d) only, deferring >7d older history
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const DAY = 24 * 3600 * 1000;
  const budget = { remainingRemoteBackgroundBudget: 2 };
  const partitioned = partitionRemoteColdStartQueue({
    toFetch: [
      { cascadeId: 'active-1', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 1000 },
      { cascadeId: 'recent-1', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - DAY },
      { cascadeId: 'old-1', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 20 * DAY },
      { cascadeId: 'old-2', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 40 * DAY },
    ],
    reqLower: 'active-1',
    contextTelemetryCascadeId: 'active-1',
    selectedRootId: 'active-1',
    nowMs,
    remoteFetchBudget: budget,
  });
  assert.deepEqual(
    partitioned.fetchQueue.map((c) => c.cascadeId),
    ['active-1', 'recent-1']
  );
  assert.deepEqual(
    partitioned.deferredOlderConvs.map((c) => c.cascadeId),
    ['old-1', 'old-2']
  );

  // 3. End-to-end livelock regression: running conv times out on Poll 1, advances stepCount/lastModifiedTime
  //    on Poll 2 (10s later) -> MUST still respect 30s cascadeId timeout backoff instead of livelocking!
  let fakeNow = Date.UTC(2027, 0, 2, 10, 0, 0);
  const h = backendHarness({ clock: () => fakeNow });
  const epLive = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44110',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/livelock',
    hostLabel: 'livelock-host',
    stableHostKey: 'livelock-host',
  });
  const liveCid = '77777777-7777-4777-8777-000000000001';
  let stepCount = 500;
  let lastMod = '2027-01-02T09:59:50Z';
  let trajFetchAttempts = 0;

  h.setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return { tasks: [] };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [liveCid]: {
            stepCount,
            createdTime: '2027-01-02T09:00:00Z',
            lastModifiedTime: lastMod,
            status: 'CASCADE_RUN_STATUS_RUNNING',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps' || method === 'GetCascadeTrajectory') {
      trajFetchAttempts += 1;
      throw new Error('connect ETIMEDOUT 127.0.0.1:44110');
    }
    return {};
  });

  await h.executeTelemetryAction({ conversationId: liveCid, range: 'today' }, { endpointId: epLive.id });
  const attemptsAfterPoll1 = trajFetchAttempts;
  assert.ok(attemptsAfterPoll1 >= 1);

  // Poll 2 only 10s later with mutated sig (stepCount 500 -> 501): MUST be skipped by cascadeId timeout backoff!
  fakeNow += 10_000;
  stepCount = 501;
  lastMod = '2027-01-02T10:00:05Z';
  await h.executeTelemetryAction({ conversationId: liveCid, range: 'today' }, { endpointId: epLive.id });
  assert.equal(
    trajFetchAttempts,
    attemptsAfterPoll1,
    'mutated running sig must not bypass cascadeId timeout backoff'
  );
});

test('P0/P1 regressions: Pitfall #21 GM error propagation, protojson {}, daemon liveActivity guard, per-conv 404, index-safe tail overlay, GM/subagent pagination, and background drain lifecycle', async (t) => {
  t.after(() => {
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  });

  // 1. Pitfall #21: GM failure on incremental tail MUST reject (never silently coerce to [])
  await assert.rejects(
    () =>
      fetchRemoteIncrementalTailPaginated({
        conv: { cascadeId: 'cid-gm-err', rawStepCount: 55 },
        candCursor: { stableRawStepOffset: 50, stableGenMetaOffset: 10 },
        endpoint: { id: 'remote:ssh-gm' },
        isRunning: false,
        getTimeoutMs: () => 5000,
        callRpc: async (method) => {
          if (method === 'GetCascadeTrajectorySteps') {
            return { steps: [{ metadata: { sourceTrajectoryStepInfo: { stepIndex: 50 } } }] };
          }
          throw new Error('Remote RPC GetCascadeTrajectoryGeneratorMetadata failed (500): transient');
        },
      }),
    /transient/
  );

  // 2. Protojson `{}` on ListBackgroundTasks returns empty Map (keeps authority), preserves toolName, filters terminal statuses
  const epBg = { id: 'remote:ssh-proto-bg' };
  const emptyBgMap = await fetchRemoteBackgroundTasksByConversation(epBg, async () => ({}));
  assert.ok(emptyBgMap instanceof Map, 'protojson {} must return empty Map, not null');
  assert.equal(emptyBgMap.size, 0);

  const mixedBgMap = await fetchRemoteBackgroundTasksByConversation(epBg, async () => ({
    tasks: [
      {
        cascadeId: 'cid-sched',
        task: { taskId: 's1', toolName: 'schedule', toolSummary: 'nightly check', status: 'RUNNING', stepIndex: 8 },
      },
      {
        conversationId: 'cid-sched',
        task: { taskId: 's2', toolName: 'run_command', status: 'DONE', stepIndex: 9 },
      },
    ],
  }));
  assert.equal(mixedBgMap.get('cid-sched')?.length, 1);
  assert.equal(mixedBgMap.get('cid-sched')[0].metadata.toolCall.name, 'schedule');

  // 3. Protojson `{}` on 0-step empty conv must NOT permanently set _remoteProdUiUnsupported
  const epZero = { id: 'remote:ssh-zero' };
  const zeroRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: 'cid-zero', rawStepCount: 0, remoteTrajectoryMetadata: { parentConversationId: 'p-1' } },
    endpoint: epZero,
    isRunning: false,
    getTimeoutMs: () => 5000,
    callRpc: async () => ({}),
  });
  assert.equal(zeroRes?.trajRes?.usedProdUiSteps, true);
  assert.deepEqual(zeroRes?.trajRes?.trajectory?.steps, []);
  assert.equal(zeroRes?.trajRes?.trajectory?.metadata?.parentConversationId, 'p-1');
  assert.equal(Boolean(epZero._remoteProdUiUnsupported), false);

  // 4. Per-conversation 404 cascade not found must NOT trip host-wide unsupported detection
  assert.equal(
    isRemoteTrajUnsupportedError(new Error('Remote RPC GetCascadeTrajectorySteps failed (404): {"code":"not_found","message":"cascade not found"}')),
    false
  );
  assert.equal(
    isRemoteTrajUnsupportedError(new Error('Remote RPC GetCascadeTrajectorySteps failed (501): unimplemented')),
    true
  );

  // 5. ERR_REMOTE_RESPONSE_TOO_LARGE rethrows instead of falling back to larger GetCascadeTrajectory
  const oversizedErr = new Error('Remote LS response exceeded size limit');
  oversizedErr.code = 'ERR_REMOTE_RESPONSE_TOO_LARGE';
  await assert.rejects(
    () =>
      fetchRemoteTrajectoryViaProdUiSteps({
        conv: { cascadeId: 'cid-huge', rawStepCount: 100 },
        endpoint: { id: 'remote:ssh-huge' },
        isRunning: false,
        getTimeoutMs: () => 5000,
        callRpc: async () => {
          throw oversizedErr;
        },
      }),
    (err) => err?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE'
  );

  // 6. isDaemonBackgroundTaskStep detects taskDetails.isDaemon === true & stripUnconfirmedBgTaskStepsForLiveActivity strips dead tasks
  assert.equal(
    isDaemonBackgroundTaskStep({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      taskDetails: { id: 'task-4212', isDaemon: true },
    }),
    true
  );
  const stripped = stripUnconfirmedBgTaskStepsForLiveActivity([
    { idx: 1, taskDetails: { id: 'old-daemon' } },
    { idx: 2, plannerResponse: { response: 'hi' } },
  ]);
  assert.equal(stripped[0].taskDetails, undefined);
  assert.equal(stripped[1].plannerResponse.response, 'hi');

  // 7. Index-safe overlayRunningFullTailSteps (short FULL tail & off-by-1 start) + GM pagination + unsummarized subagent pagination
  const epPag = { id: 'remote:ssh-pag' };
  const unsummRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: 'cid-sub-unsumm', rawStepCount: 0 },
    endpoint: epPag,
    isRunning: true,
    getTimeoutMs: () => 12_000,
    callRpc: async (method, payload) => {
      if (method === 'GetCascadeTrajectorySteps' && payload.trajectoryVerbosity === 2) {
        const off = Number(payload.stepOffset || 0);
        if (off === 0) {
          return {
            steps: Array.from({ length: 50 }, (_, i) => ({
              metadata: { sourceTrajectoryStepInfo: { stepIndex: i } },
              tag: 'prod',
            })),
          };
        }
        return {
          // Off-by-1 overlap at stepIndex 49 + 10 new steps (50..59)
          steps: Array.from({ length: 11 }, (_, i) => ({
            metadata: { sourceTrajectoryStepInfo: { stepIndex: 49 + i } },
            tag: 'prod',
          })),
        };
      }
      if (method === 'GetCascadeTrajectorySteps' && !payload.trajectoryVerbosity) {
        // Short FULL tail (only 3 steps, starting off-by-1 at 44) must NOT drop steps 48..59 or duplicate 44!
        return {
          steps: [44, 45, 46].map((idx) => ({
            metadata: { sourceTrajectoryStepInfo: { stepIndex: idx } },
            tag: 'full',
          })),
        };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        const gmOff = Number(payload.generatorMetadataOffset || 0);
        return gmOff === 0
          ? { numTotalGeneratorMetadata: 3, generatorMetadata: [{ stepIndices: [1] }, { stepIndices: [2] }] }
          : { numTotalGeneratorMetadata: 3, generatorMetadata: [{ stepIndices: [3] }] };
      }
      return {};
    },
  });
  assert.equal(unsummRes.trajRes.trajectory.steps.length, 60, 'unsummarized subagent paginates and deduplicates overlap');
  assert.equal(unsummRes.trajRes.trajectory.steps[44].tag, 'prod', 'off-by-1 step below tailOffset stays untouched');
  assert.equal(unsummRes.trajRes.trajectory.steps[45].tag, 'full', 'in-range tail step replaced cleanly');
  assert.equal(unsummRes.trajRes.trajectory.steps[59].tag, 'prod', 'short FULL tail never drops trailing PROD_UI steps');
  assert.equal(unsummRes.trajRes.trajectory.generatorMetadata.length, 3, 'GM paginates across numTotalGeneratorMetadata');

  // 8. scheduleRemoteOlderHistoryDrain: generation cancel, foreground inFlight/running guard, trackRequestStart/End, onBatchUpdated
  const epDrain = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44115',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/drain-test',
    hostLabel: 'drain-host',
    stableHostKey: 'drain-host',
  });
  let trackedStarts = 0;
  let trackedEnds = 0;
  let updatedEndpoints = [];
  const drainedIds = [];
  const oldConv = { cascadeId: 'old-drain-1', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: 1000 };
  const started = scheduleRemoteOlderHistoryDrain({
    endpoint: epDrain,
    deferredOlderConvs: [oldConv],
    remoteFetchBudget: { remainingRemoteBackgroundBudget: 0, remoteConsecutiveTimeouts: 0, remoteFetchStartedAtMs: 0 },
    fetchTrajectoryBatch: async (batch) => {
      drainedIds.push(...batch.map((c) => c.cascadeId));
    },
    reconcileParentSubagentRefs: async () => {},
    convergeSubagentRootChain: () => {},
    rawConversations: [oldConv],
    attemptedFetchIds: new Set(['old-drain-1']),
    isDeferredConvAlreadySynced: () => false,
    isFetchInCooldownLive: () => false,
    buildConvSig: () => 'sig-1',
    cacheWriteState: { cacheDirty: true },
    hasPendingSave: () => false,
    cacheStore: { flushTrajectoryCacheNow: () => true },
    trackRequestStart: () => { trackedStarts += 1; },
    trackRequestEnd: () => { trackedEnds += 1; },
    onBatchUpdated: (epId) => { updatedEndpoints.push(epId); },
    delayMs: 5,
    busyWaitMs: 5,
  });
  assert.equal(started, true);
  // While drain is active, foreground partition must NOT also pull older history
  const activePart = partitionRemoteColdStartQueue({
    toFetch: [oldConv],
    nowMs: Date.UTC(2027, 0, 2, 12, 0, 0),
    remoteFetchBudget: { remainingRemoteBackgroundBudget: 2 },
    endpoint: epDrain,
  });
  assert.deepEqual(activePart.fetchQueue, []);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(drainedIds, ['old-drain-1']);
  assert.equal(trackedStarts, 1);
  assert.equal(trackedEnds, 1);
  assert.deepEqual(updatedEndpoints, [epDrain.id]);
  assert.equal(epDrain._remoteBgDrainActive, false);

  // Generation cancel stops pending drain immediately without fetching
  const cancelFetched = [];
  scheduleRemoteOlderHistoryDrain({
    endpoint: epDrain,
    deferredOlderConvs: [{ cascadeId: 'old-cancel-1', status: 'CASCADE_RUN_STATUS_IDLE' }],
    fetchTrajectoryBatch: async (batch) => { cancelFetched.push(...batch); },
    reconcileParentSubagentRefs: async () => {},
    convergeSubagentRootChain: () => {},
    rawConversations: [],
    attemptedFetchIds: new Set(),
    isDeferredConvAlreadySynced: () => false,
    isFetchInCooldownLive: () => false,
    buildConvSig: () => 'sig-c',
    cacheWriteState: { cacheDirty: false },
    hasPendingSave: () => false,
    cacheStore: {},
    delayMs: 200,
  });
  resetRemoteEndpointTransportState(epDrain);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cancelFetched.length, 0);
  assert.equal(epDrain._remoteBgDrainActive, false);

  // 9. Cached IDLE remote conv flips to RUNNING when ListBackgroundTasks reports a newly started non-daemon task
  const hBg = backendHarness({ userStatus: { email: 'local@example.com' } });
  const epIdleBg = hBg.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44116',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/idle-bg',
    hostLabel: 'idle-bg-host',
    stableHostKey: 'idle-bg-host',
  });
  const idleCid = '88888888-8888-4888-8888-000000000001';
  let activeTasksPayload = {};
  hBg.setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return activeTasksPayload;
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [idleCid]: {
            stepCount: 1,
            createdTime: '2026-12-01T00:00:00Z',
            lastModifiedTime: '2026-12-01T00:01:00Z',
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      return {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              createdAt: '2026-12-01T00:00:00Z',
              completedAt: '2026-12-01T00:00:02Z',
              generatorModel: 'gemini-4-carbon-high',
              sourceTrajectoryStepInfo: { stepIndex: 0 },
              modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
            },
          },
        ],
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: [] };
    return {};
  });
  const rIdle1 = JSON.parse((await hBg.executeTelemetryAction({ conversationId: idleCid, range: 'all' }, { endpointId: epIdleBg.id })).body);
  assert.equal(rIdle1.activeConversation.status, 'CASCADE_RUN_STATUS_IDLE');
  // Poll 2: summary unchanged, but ListBackgroundTasks reports an active non-daemon task -> flips RUNNING!
  activeTasksPayload = {
    tasks: [
      {
        conversationId: idleCid,
        task: { taskId: 'bg-new', toolName: 'run_command', toolSummary: 'long build', isDaemon: false, stepIndex: 1 },
      },
    ],
  };
  const rIdle2 = JSON.parse((await hBg.executeTelemetryAction({ conversationId: idleCid, range: 'all' }, { endpointId: epIdleBg.id })).body);
  assert.equal(rIdle2.activeConversation.status, 'CASCADE_RUN_STATUS_RUNNING');

  // 10. getRemoteUserStatusCached caches 10s on remote endpoints, skips failures, respects forceRefresh & reset
  let statusCalls = 0;
  let statusShouldFail = false;
  setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') {
      statusCalls += 1;
      if (statusShouldFail) throw new Error('temporary network drop');
      return { userStatus: { email: `cached-${statusCalls}@example.com` } };
    }
    return {};
  });
  const epStatus = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44118',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/status-cache',
    hostLabel: 'status-host',
    stableHostKey: 'status-host',
  });
  statusShouldFail = true;
  assert.equal(await getRemoteUserStatusCached(epStatus), null, 'failed GetUserStatus returns null');
  assert.equal(statusCalls, 1);
  statusShouldFail = false;
  const us1 = await getRemoteUserStatusCached(epStatus);
  assert.equal(us1?.email, 'cached-2@example.com');
  const us2 = await getRemoteUserStatusCached(epStatus);
  assert.equal(us2?.email, 'cached-2@example.com', 'second call within 10s TTL reuses cached userStatus');
  assert.equal(statusCalls, 2);
  const us3 = await getRemoteUserStatusCached(epStatus, { forceRefresh: true });
  assert.equal(us3?.email, 'cached-3@example.com', 'forceRefresh bypasses 10s TTL cache');
  assert.equal(statusCalls, 3);
  resetRemoteEndpointTransportState(epStatus);
  const us4 = await getRemoteUserStatusCached(epStatus);
  assert.equal(us4?.email, 'cached-4@example.com', 'resetRemoteEndpointTransportState invalidates userStatusCache');

  // 11. Tier-2 window-rpc slimStepsList preserves PROD_UI generic.result.stepRenderInfo (Swarm) while stripping huge terminal blobs & skipping daemon tasks
  const bigStepsPayload = {
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        generic: {
          result: {
            stepRenderInfo: { title: 'Titled', swarmTitle: 'Refactor Swarm' },
            giantTerminalOutput: 'x'.repeat(20_000),
          },
        },
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 0 } },
      },
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        taskDetails: { id: 'daemon-old', isDaemon: true, title: 'dev server' },
        generic: { result: { giantTerminalOutput: 'y'.repeat(20_000) } },
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 1 } },
      },
      ...Array.from({ length: 22 }, (_, i) => ({
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        generic: { result: { giantTerminalOutput: 'z'.repeat(1000) } },
        metadata: { sourceTrajectoryStepInfo: { stepIndex: i + 2 } },
      })),
    ],
  };
  const winCtx = vm.createContext({
    window: {
      location: { origin: 'https://127.0.0.1:44119' },
      __APP_CONFIG__: { csrfToken: 'tok-t2' },
      fetch: async () => ({ ok: true, status: 200, json: async () => bigStepsPayload }),
    },
    AbortSignal,
    Date,
    Object,
    Array,
    Map,
    Set,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    JSON,
    setTimeout,
  });
  const t2Res = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetCascadeTrajectorySteps', { cascadeId: 'c1', stepOffset: 0, trajectoryVerbosity: 2 }, 3000),
    winCtx
  );
  assert.equal(t2Res.ok, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(t2Res.data.steps[0].generic)),
    { result: { stepRenderInfo: { title: 'Titled', swarmTitle: 'Refactor Swarm' } } },
    'Tier-2 projection retains compact stepRenderInfo while stripping huge generic terminal output'
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(t2Res.data.steps[1])),
    {},
    'Tier-2 projection excludes non-tail isDaemon taskDetails steps from CDP transfer'
  );
});
