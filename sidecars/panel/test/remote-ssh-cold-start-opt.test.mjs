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
import { createServer as createHttpServer } from 'node:http';
import { gzipSync } from 'node:zlib';

import {
  clearRemoteEndpointRegistry,
  getHostLastSuccessfulRpcAtMs,
  markRemoteEndpointPreferTier2,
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
import {
  createConnectFrameDecoder,
  drainConnectStreamFrames,
  openUnrefConnectStream,
} from '../backend/upstream/cloud-summaries-stream.mjs';
import {
  IDE_SSH_REMOTE_PROBE_SH,
  buildSshProbeCommandArgs,
  defaultOpenLoopbackSshTunnel,
} from '../backend/remote/ssh-probe.mjs';
import { createIdeRemoteSshCoordinator } from '../backend/remote/ide-ssh.mjs';
import { parseIdeRemoteAuthority } from '../shared/workspace-uri.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import {
  extractSubagentRefsFromSteps,
  filterClonedTrajectorySteps,
} from '../backend/scanner/trajectory-steps.mjs';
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
  recordRemoteTimeoutBackoff,
  stripUnconfirmedBgTaskStepsForLiveActivity,
} from '../backend/scanner/remote-trajectory.mjs';
import {
  buildRemoteSyncScope,
  clearRemoteEphemeralPreview,
  collectRemoteHydrationState,
  fetchRemoteEphemeralTailPreview,
  fetchRemoteForkedOwnTrajectory,
  getRemoteEphemeralPreview,
  isRemoteForkSkipCandidate,
  partitionRemoteColdStartQueue,
  probeRemoteTailGeneratorMetadata,
  resolveRemoteForegroundCutoffMs,
  scheduleRemoteGiantFullHydration,
  scheduleRemoteOlderHistoryDrain,
  shouldUseRemoteEphemeralPreview,
} from '../backend/scanner/remote-cold-start.mjs';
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

  // 3. Protojson `{}` on summarized 0-step empty conv must succeed without setting _remoteProdUiUnsupported
  const epZero = { id: 'remote:ssh-zero' };
  const zeroRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: {
      cascadeId: 'cid-zero',
      inSummaries: true,
      rawStepCount: 0,
      remoteTrajectoryMetadata: { parentConversationId: 'p-1' },
    },
    endpoint: epZero,
    isRunning: false,
    getTimeoutMs: () => 5000,
    callRpc: async () => ({}),
  });
  assert.equal(zeroRes?.trajRes?.usedProdUiSteps, true);
  assert.deepEqual(zeroRes?.trajRes?.trajectory?.steps, []);
  assert.equal(zeroRes?.trajRes?.trajectory?.metadata?.parentConversationId, 'p-1');
  assert.equal(Boolean(epZero._remoteProdUiUnsupported), false);

  // 3b. Protojson `{}` on unconfirmed directly-probed conv (`inSummaries: false`, `rawStepCount: 0`)
  // must return null (falling back to GetCascadeTrajectory to drop missing IDs) without poisoning _remoteProdUiUnsupported
  const epProbe = { id: 'remote:ssh-unconfirmed-probe' };
  const probeRes = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: {
      cascadeId: 'cid-missing-probe',
      inSummaries: false,
      probedRequestedOnly: true,
      rawStepCount: 0,
    },
    endpoint: epProbe,
    isRunning: false,
    getTimeoutMs: () => 5000,
    callRpc: async () => ({}),
  });
  assert.equal(probeRes, null);
  assert.equal(Boolean(epProbe._remoteProdUiUnsupported), false);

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

  // 11. Tier-2 window-rpc slimStepsList preserves PROD_UI generic.result.stepRenderInfo ONLY on Swarm tools while dropping non-swarm stepRenderInfo & daemon tasks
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
        metadata: { toolCall: { name: 'swarm' }, sourceTrajectoryStepInfo: { stepIndex: 0 } },
      },
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        taskDetails: { id: 'daemon-old', isDaemon: true, title: 'dev server' },
        generic: { result: { giantTerminalOutput: 'y'.repeat(20_000) } },
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 1 } },
      },
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        generic: {
          result: {
            stepRenderInfo: { title: 'Read main.mjs', hugeDiff: 'D'.repeat(20_000) },
          },
        },
        metadata: { toolCall: { name: 'read_file' }, sourceTrajectoryStepInfo: { stepIndex: 2 } },
      },
      ...Array.from({ length: 22 }, (_, i) => ({
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        generic: { result: { giantTerminalOutput: 'z'.repeat(1000) } },
        metadata: { sourceTrajectoryStepInfo: { stepIndex: i + 3 } },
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
  assert.deepEqual(
    JSON.parse(JSON.stringify(t2Res.data.steps[2])),
    {},
    'Tier-2 projection strips non-swarm generic.result.stepRenderInfo to prevent ~68 MiB CDP leak'
  );
});

test('Deliverable 1: Fork / Side-Question cloned-prefix skip is 100% bit-for-bit lossless with parent-cache hint, blind step-down, backward expansion, and clean fallback', async () => {
  const parentCid = 'aaaaaaaa-1111-4111-8111-000000000001';
  const forkCid = 'bbbbbbbb-2222-4222-8222-000000000002';
  const baseMs = Date.UTC(2027, 0, 2, 10, 0, 0);
  const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

  // Build a realistic 600-step forked trajectory: 0..579 cloned from parent, 580..599 own steps
  const allSteps = [];
  const allGm = [];
  for (let i = 0; i < 600; i += 1) {
    const isForeign = i < 580;
    const originCid = isForeign ? parentCid : forkCid;
    if (i === 580) {
      allSteps.push({
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        userInput: { userResponse: 'Forked question here' },
        metadata: { createdAt: iso(i), sourceTrajectoryStepInfo: { stepIndex: i, cascadeId: originCid } },
      });
    } else if (i % 4 === 1) {
      allSteps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: `resp-${i}` },
        metadata: {
          createdAt: iso(i),
          finishedGeneratingAt: iso(i + 2),
          generatorModel: 'gemini-4-carbon-high',
          sourceTrajectoryStepInfo: { stepIndex: i, cascadeId: originCid },
          modelUsage: {
            model: 'gemini-4-carbon-high',
            inputTokens: String(1000 + i),
            cacheReadTokens: '800',
            outputTokens: '120',
          },
        },
      });
      allGm.push({
        stepIndices: [i],
        chatModel: {
          model: 'gemini-4-carbon-high',
          timeToFirstToken: '0.42s',
          streamingDuration: '1.5s',
          customMetadata: { cascade_id: originCid },
          chatStartMetadata: {
            contextWindowMetadata: { estimatedTokensUsed: 5000 + i, maxContextTokens: 200000 },
          },
        },
      });
    } else if (i === 588) {
      allSteps.push({
        type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
        status: 'CORTEX_STEP_STATUS_DONE',
        invokeSubagent: {
          subagents: [{ role: 'Audit Helper', typeName: 'research' }],
          results: [{ conversationId: 'cccccccc-3333-4333-8333-000000000003' }],
        },
        metadata: { createdAt: iso(i), sourceTrajectoryStepInfo: { stepIndex: i, cascadeId: originCid } },
      });
    } else {
      allSteps.push({
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { createdAt: iso(i), sourceTrajectoryStepInfo: { stepIndex: i, cascadeId: originCid } },
      });
    }
  }

  const makeMockRpc = (callsLog) => async (method, payload) => {
    callsLog.push({ method, payload });
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Math.max(0, Number(payload.stepOffset || 0));
      return { steps: allSteps.slice(off) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const off = Math.max(0, Number(payload.generatorMetadataOffset || 0));
      return off >= allGm.length ? {} : { generatorMetadata: allGm.slice(off) };
    }
    return {};
  };

  // Baseline: full PROD_UI fetch
  const fullCalls = [];
  const fullOut = await fetchRemoteTrajectoryViaProdUiSteps({
    conv: { cascadeId: forkCid, rawStepCount: allSteps.length },
    endpoint: { id: 'remote:fork-baseline' },
    isRunning: false,
    getTimeoutMs: () => 10_000,
    callRpc: makeMockRpc(fullCalls),
  });
  const fullFiltered = filterClonedTrajectorySteps(
    fullOut.trajRes.trajectory.steps,
    fullOut.trajRes.trajectory.generatorMetadata,
    forkCid
  );
  const fullModelSteps = extractModelSteps(fullFiltered.steps, fullFiltered.generatorMeta);
  const fullSubRefs = extractSubagentRefsFromSteps(fullFiltered.steps);

  // 1a. Fork-skip WITH cached parent hint -> single GM probe, zero stepOffset=0 download, bit-for-bit equal
  const hintCalls = [];
  const parentCachedSteps = allGm
    .filter((g) => g.chatModel.customMetadata.cascade_id === parentCid)
    .map((g) => ({ stepIndex: g.stepIndices[0] }));
  const hintOut = await fetchRemoteForkedOwnTrajectory({
    conv: {
      cascadeId: forkCid,
      rawStepCount: allSteps.length,
      forkParentConversationId: parentCid,
      lastUserInputStepIndex: 580,
      createdTimeMs: baseMs + 579_000,
      lastModifiedMs: baseMs + 600_000,
    },
    endpoint: { id: 'remote:fork-hint' },
    isRunning: false,
    getCachedEntry: (cid) => (cid === parentCid ? { steps: parentCachedSteps } : null),
    getTimeoutMs: () => 10_000,
    callRpc: makeMockRpc(hintCalls),
  });
  assert.equal(hintOut?.trajRes?.forkedPrefixSkipped, true);
  assert.ok(hintCalls.filter((c) => c.method === 'GetCascadeTrajectorySteps').every((c) => c.payload.stepOffset > 0));
  assert.equal(
    hintCalls.filter((c) => c.method === 'GetCascadeTrajectoryGeneratorMetadata').length,
    1,
    'Cached parent hint resolves GM in 1 single RPC'
  );
  const hintFiltered = filterClonedTrajectorySteps(
    hintOut.trajRes.trajectory.steps,
    hintOut.trajRes.trajectory.generatorMetadata,
    forkCid
  );
  assert.deepEqual(extractModelSteps(hintFiltered.steps, hintFiltered.generatorMeta), fullModelSteps);
  assert.deepEqual(extractSubagentRefsFromSteps(hintFiltered.steps), fullSubRefs);

  // 1b. Fork-skip WITHOUT cached parent -> blind step-down over GM ratios, bit-for-bit equal
  const blindCalls = [];
  const blindOut = await fetchRemoteForkedOwnTrajectory({
    conv: {
      cascadeId: forkCid,
      rawStepCount: allSteps.length,
      isSideQuestion: true,
      lastUserInputStepIndex: 580,
    },
    endpoint: { id: 'remote:fork-blind' },
    isRunning: false,
    getCachedEntry: () => null,
    getTimeoutMs: () => 10_000,
    callRpc: makeMockRpc(blindCalls),
  });
  assert.equal(blindOut?.trajRes?.forkedPrefixSkipped, true);
  const blindFiltered = filterClonedTrajectorySteps(
    blindOut.trajRes.trajectory.steps,
    blindOut.trajRes.trajectory.generatorMetadata,
    forkCid
  );
  assert.deepEqual(extractModelSteps(blindFiltered.steps, blindFiltered.generatorMeta), fullModelSteps);

  // 1c. Velocity heuristic trigger (>120 steps/min & >=500 steps), backward exponential expansion (-256, -1024), running FULL tail overlay, & fallback to null on non-fork
  assert.equal(
    isRemoteForkSkipCandidate({
      cascadeId: 'vel-fork',
      rawStepCount: 600,
      createdTimeMs: baseMs,
      lastModifiedMs: baseMs + 2 * 60_000,
    }),
    true
  );
  const deepForkCid = 'eeeeeeee-5555-4555-8555-000000000005';
  const deepOffsets = [];
  let deepFullOverlaySeen = false;
  const deepOut = await fetchRemoteForkedOwnTrajectory({
    conv: {
      cascadeId: deepForkCid,
      rawStepCount: 2000,
      forkParentConversationId: parentCid,
      lastUserInputStepIndex: 1990,
    },
    endpoint: { id: 'remote:deep-fork' },
    isRunning: true,
    getTimeoutMs: () => 10_000,
    callRpc: async (method, payload) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const off = Number(payload.stepOffset || 0);
        if (payload.trajectoryVerbosity === CLIENT_TRAJECTORY_VERBOSITY_PROD_UI) {
          deepOffsets.push(off);
        } else {
          deepFullOverlaySeen = true;
        }
        return {
          steps: Array.from({ length: 2000 - off }, (_, k) => {
            const idx = off + k;
            return {
              type: 'CORTEX_STEP_TYPE_GENERIC',
              metadata: {
                sourceTrajectoryStepInfo: {
                  stepIndex: idx,
                  cascadeId: idx < 1500 ? parentCid : deepForkCid,
                },
              },
            };
          }),
        };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        const off = Number(payload.generatorMetadataOffset || 0);
        return off > 400 ? {} : { generatorMetadata: [{ stepIndices: [1490], chatModel: { customMetadata: { cascade_id: parentCid } } }] };
      }
      return {};
    },
  });
  assert.equal(deepOut?.trajRes?.forkedPrefixSkipped, true);
  assert.deepEqual(deepOffsets, [1936, 1680, 656], 'Exponential backward expansion steps -256 then -1024');
  assert.equal(deepFullOverlaySeen, true, 'Running fork overlays FULL tail steps');
  assert.equal(deepOut.trajRes.trajectory.steps.length, 501, 'Keeps 1 foreign anchor (1499) + 500 own steps (1500..1999)');

  const nonForkFallback = await fetchRemoteForkedOwnTrajectory({
    conv: {
      cascadeId: 'not-actually-fork',
      rawStepCount: 600,
      forkParentConversationId: parentCid,
      lastUserInputStepIndex: 590,
    },
    endpoint: { id: 'remote:non-fork' },
    isRunning: false,
    getTimeoutMs: () => 10_000,
    callRpc: async (method, payload) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const off = Number(payload.stepOffset || 0);
        return {
          steps: Array.from({ length: 600 - off }, (_, k) => ({
            type: 'CORTEX_STEP_TYPE_GENERIC',
            metadata: { sourceTrajectoryStepInfo: { stepIndex: off + k, cascadeId: 'not-actually-fork' } },
          })),
        };
      }
      return {};
    },
  });
  assert.equal(nonForkFallback, null, 'Non-forked session returns null to fall back cleanly to full fetch');

  // 1d. End-to-end backendHarness verification: forkedPrefixSkipped never throws Incomplete trajectory
  const h = backendHarness({ userStatus: { email: 'local@example.com' } });
  const epFork = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44210',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/fork-e2e',
    hostLabel: 'fork-e2e-host',
    stableHostKey: 'fork-e2e-host',
  });
  const e2eOffsets = [];
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return {};
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [forkCid]: {
            stepCount: allSteps.length,
            createdTime: iso(579),
            lastModifiedTime: iso(600),
            status: 'CASCADE_RUN_STATUS_IDLE',
            forkParentConversationId: parentCid,
            lastUserInputStepIndex: 580,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      if (body.cascadeId === forkCid) {
        e2eOffsets.push(Number(body.stepOffset || 0));
      }
      return { steps: body.cascadeId === forkCid ? allSteps.slice(Math.max(0, Number(body.stepOffset || 0))) : [] };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const off = Math.max(0, Number(body.generatorMetadataOffset || 0));
      return off >= allGm.length ? {} : { generatorMetadata: allGm.slice(off) };
    }
    return {};
  });
  const forkTelemetry = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: forkCid, range: 'all' }, { endpointId: epFork.id })).body
  );
  assert.equal(forkTelemetry.activeConversation.stepCount, fullModelSteps.length);
  assert.ok(e2eOffsets.length >= 1 && e2eOffsets.every((o) => o > 0), 'Forked E2E fetch never downloads stepOffset=0');
  const forkCached = h.getEndpointCacheStore(epFork).getCachedTrajectory(forkCid);
  assert.ok(
    Number(forkCached?.remoteIncMeta?.stableGenMetaOffset || 0) >= 120,
    `Fork-Skip >=4-step session persists absolute stableGenMetaOffset for incremental Poll 2 (got ${forkCached?.remoteIncMeta?.stableGenMetaOffset})`
  );
});

test('Deliverable 2: Collapsed capsule active-family-only, range-aware foreground cutoff, and honest remoteHydration visibility', async () => {
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;

  // 2a. Cutoff computation across ranges (including 5h cycle reset + 600s lossless pad)
  const scope5h = buildRemoteSyncScope({ range: '5h' }, { groups: [{ resetTime: new Date(nowMs + 2 * HOUR).toISOString() }] }, nowMs);
  assert.equal(resolveRemoteForegroundCutoffMs(scope5h, nowMs), nowMs - 3 * HOUR - 600_000);
  const scope24h = buildRemoteSyncScope({ range: '24h' }, null, nowMs);
  assert.equal(resolveRemoteForegroundCutoffMs(scope24h, nowMs), nowMs - 24 * HOUR - 60_000);
  const scopeCustom = buildRemoteSyncScope({ range: 'custom', startMs: nowMs - 3 * DAY }, null, nowMs);
  assert.equal(resolveRemoteForegroundCutoffMs(scopeCustom, nowMs), nowMs - 3 * DAY - 60_000);

  // 2b. Collapsed capsule (omitSteps=true) fetches ONLY priorityConvs and preserves budget
  const budgetCollapsed = { remainingRemoteBackgroundBudget: 2 };
  const collapsed = partitionRemoteColdStartQueue({
    toFetch: [
      { cascadeId: 'sel-root', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 1000 },
      { cascadeId: 'sel-sub', rootConversationId: 'sel-root', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 2000 },
      { cascadeId: 'run-other', status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedMs: nowMs - 3000 },
      { cascadeId: 'idle-recent', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 4000 },
      { cascadeId: 'idle-old', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 20 * DAY },
    ],
    reqLower: 'sel-root',
    contextTelemetryCascadeId: 'sel-root',
    selectedRootId: 'sel-root',
    nowMs,
    remoteFetchBudget: budgetCollapsed,
    remoteSyncScope: buildRemoteSyncScope({ range: 'today', omitSteps: true }, null, nowMs),
  });
  assert.deepEqual(collapsed.fetchQueue.map((c) => c.cascadeId), ['sel-root', 'sel-sub', 'run-other']);
  assert.deepEqual(collapsed.deferredOlderConvs.map((c) => c.cascadeId), ['idle-recent', 'idle-old']);
  assert.equal(budgetCollapsed.remainingRemoteBackgroundBudget, 2, 'Collapsed capsule leaves background budget untouched');

  // 2c. Expanded 5h range defers >5h history even if within 7d
  const budget5h = { remainingRemoteBackgroundBudget: 2 };
  const expanded5h = partitionRemoteColdStartQueue({
    toFetch: [
      { cascadeId: 'sel-root', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 1000 },
      { cascadeId: 'in-5h', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 2 * HOUR },
      { cascadeId: 'yesterday', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 2 * DAY },
    ],
    reqLower: 'sel-root',
    contextTelemetryCascadeId: 'sel-root',
    selectedRootId: 'sel-root',
    nowMs,
    remoteFetchBudget: budget5h,
    remoteSyncScope: buildRemoteSyncScope({ range: '5h', omitSteps: false }, null, nowMs),
  });
  assert.deepEqual(expanded5h.fetchQueue.map((c) => c.cascadeId), ['sel-root', 'in-5h']);
  assert.deepEqual(expanded5h.deferredOlderConvs.map((c) => c.cascadeId), ['yesterday']);

  // 2d. End-to-end backendHarness: includeSteps='0' fetches only active conv & reports remoteHydration without cacheRebuild
  const h = backendHarness({ clock: () => nowMs });
  const epCap = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44215',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/capsule-scope',
    hostLabel: 'capsule-host',
    stableHostKey: 'capsule-host',
  });
  const activeCid = '99999999-1111-4111-8111-000000000001';
  const histA = '99999999-1111-4111-8111-000000000002';
  const histB = '99999999-1111-4111-8111-000000000003';
  const histOld = '99999999-1111-4111-8111-000000000004';
  const fetchedIds = [];
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return {};
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [activeCid]: { stepCount: 1, createdTime: new Date(nowMs - 60_000).toISOString(), lastModifiedTime: new Date(nowMs - 1000).toISOString(), status: 'CASCADE_RUN_STATUS_IDLE' },
          [histA]: { stepCount: 1, createdTime: new Date(nowMs - 120_000).toISOString(), lastModifiedTime: new Date(nowMs - 20_000).toISOString(), status: 'CASCADE_RUN_STATUS_IDLE' },
          [histB]: { stepCount: 1, createdTime: new Date(nowMs - 180_000).toISOString(), lastModifiedTime: new Date(nowMs - 30_000).toISOString(), status: 'CASCADE_RUN_STATUS_IDLE' },
          [histOld]: { stepCount: 1, createdTime: new Date(nowMs - 10 * DAY).toISOString(), lastModifiedTime: new Date(nowMs - 10 * DAY).toISOString(), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      fetchedIds.push(body.cascadeId);
      return {
        steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt: new Date(nowMs - 5000).toISOString(),
            completedAt: new Date(nowMs - 4000).toISOString(),
            generatorModel: 'gemini-4-carbon-high',
            sourceTrajectoryStepInfo: { stepIndex: 0 },
            modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
          },
        }],
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: [] };
    return {};
  });

  // Collapsed capsule poll: ONLY activeCid fetched; remoteHydration reports 3 pending; cacheRebuild stays absent!
  const resSlim = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: activeCid, range: 'today', includeSteps: '0' }, { endpointId: epCap.id })).body
  );
  assert.deepEqual(fetchedIds, [activeCid]);
  assert.deepEqual(resSlim.remoteHydration, { active: true, pendingCount: 3 });
  assert.equal(resSlim.cacheRebuild, undefined, 'Remote endpoints must not set cacheRebuild');

  // Expanded panel poll (range: 'today'): fetches histA & histB (in-range) while deferring histOld (10d ago)
  fetchedIds.length = 0;
  const resFull = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: activeCid, range: 'today', includeSteps: '1' }, { endpointId: epCap.id })).body
  );
  assert.deepEqual(fetchedIds, [histA, histB]);
  assert.deepEqual(resFull.remoteHydration, { active: true, pendingCount: 1 });
});

test('Deliverable 3: Ephemeral Tail-64 instant preview for uncached giant active session (>=2000 steps) keeps cacheStore pure and upgrades cleanly via background hydration', async () => {
  const giantCid = 'dddddddd-4444-4444-8444-000000000004';
  const totalSteps = 2200;
  const baseMs = Date.UTC(2027, 0, 2, 11, 0, 0);
  const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

  // Eligibility guard checks
  assert.equal(
    shouldUseRemoteEphemeralPreview({
      conv: { cascadeId: giantCid, rawStepCount: 1999 },
      prev: null, isRemote: true, forceRefresh: false, isSelectedActiveRoot: true, allowBackgroundHydration: true,
    }),
    false
  );
  assert.equal(
    shouldUseRemoteEphemeralPreview({
      conv: { cascadeId: giantCid, rawStepCount: 2500, forkParentConversationId: 'parent-1' },
      prev: null, isRemote: true, forceRefresh: false, isSelectedActiveRoot: true, allowBackgroundHydration: true,
    }),
    false,
    'Fork-skip candidates skip ephemeral preview'
  );

  // Build 2,200 steps + 220 GMs (every 10th step is a model step)
  const giantSteps = Array.from({ length: totalSteps }, (_, i) => {
    if (i % 10 === 9) {
      return {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: `step-${i}` },
        metadata: {
          createdAt: iso(i),
          finishedGeneratingAt: iso(i + 2),
          generatorModel: 'gemini-4-carbon-high',
          sourceTrajectoryStepInfo: { stepIndex: i },
          modelUsage: {
            model: 'gemini-4-carbon-high',
            inputTokens: '4000',
            cacheReadTokens: '12000',
            outputTokens: '200',
          },
        },
      };
    }
    return {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: iso(i), sourceTrajectoryStepInfo: { stepIndex: i } },
    };
  });
  const giantGm = [];
  for (let i = 9; i < totalSteps; i += 10) {
    giantGm.push({
      stepIndices: [i],
      chatModel: {
        model: 'gemini-4-carbon-high',
        timeToFirstToken: '0.55s',
        streamingDuration: '2.0s',
        chatStartMetadata: {
          contextWindowMetadata: { estimatedTokensUsed: 80000 + i, maxContextTokens: 200000 },
        },
      },
    });
  }

  let releaseFullHydration = null;
  const fullHydrationGate = new Promise((r) => { releaseFullHydration = r; });
  const stepOffsetsCalled = [];
  const h = backendHarness({
    timerApi: { setTimeout, clearTimeout, setImmediate },
    clock: () => baseMs + totalSteps * 1000 + 5000,
  });
  const epGiant = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44220',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/giant-preview',
    hostLabel: 'giant-host',
    stableHostKey: 'giant-host',
  });
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return {};
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [giantCid]: {
            stepCount: totalSteps,
            createdTime: iso(0),
            lastModifiedTime: iso(totalSteps),
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Math.max(0, Number(body.stepOffset || 0));
      stepOffsetsCalled.push(off);
      if (off === 0) {
        await fullHydrationGate;
      }
      return { steps: giantSteps.slice(off) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const off = Math.max(0, Number(body.generatorMetadataOffset || 0));
      return off >= giantGm.length ? {} : { generatorMetadata: giantGm.slice(off) };
    }
    return {};
  });

  // Poll 1: Returns INSTANTLY with Tail-64 ephemeral preview while cacheStore stays 100% pure!
  const p1 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: giantCid, range: 'all' }, { endpointId: epGiant.id })).body
  );
  assert.equal(p1.activeConversation.isEphemeralPreview, true);
  assert.equal(p1.activeConversation.activeModelKey, 'gemini-4-carbon-high');
  assert.equal(p1.activeConversation.latestTtftSec, 0.55);
  assert.ok(p1.activeConversation.context.totalTokens > 0);
  assert.equal(p1.remoteHydration?.active, true);
  assert.equal(
    h.getEndpointCacheStore(epGiant).getCachedTrajectory(giantCid) ?? null,
    null,
    'cacheStore MUST stay 100% pure (zero partial preview entries persisted)'
  );
  assert.ok(stepOffsetsCalled.includes(totalSteps - 64), 'Poll 1 fetched Tail-64 steps');

  // Release background full hydration and wait for it to finish
  releaseFullHydration();
  for (let i = 0; i < 40; i += 1) {
    if (h.getEndpointCacheStore(epGiant).getCachedTrajectory(giantCid)) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  const fullCached = h.getEndpointCacheStore(epGiant).getCachedTrajectory(giantCid);
  assert.equal(fullCached?.steps?.length, 220, 'Background full hydration stored all 220 model steps');
  assert.equal(getRemoteEphemeralPreview(epGiant, giantCid), null, 'Ephemeral preview cleared once full cache landed');

  // Poll 2: Serves 100% lossless full session, no longer marked isEphemeralPreview
  const p2 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: giantCid, range: 'all' }, { endpointId: epGiant.id })).body
  );
  assert.equal(p2.activeConversation.isEphemeralPreview, undefined);
  assert.equal(p2.activeConversation.stepCount, 220);
  assert.equal(p2.remoteHydration, undefined);

  // Cancellation guard: resetRemoteEndpointTransportState aborts pending giant hydration and clears preview state
  const epCancel = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44221',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/giant-cancel',
    hostLabel: 'giant-cancel',
    stableHostKey: 'giant-cancel',
  });
  let cancelFetchRan = 0;
  epCancel.remoteEphemeralPreviewMap.set('cid-cancel', { isEphemeralPreview: true, steps: [] });
  scheduleRemoteGiantFullHydration({
    endpoint: epCancel,
    conv: { cascadeId: 'cid-cancel', rawStepCount: 2500 },
    fetchTrajectoryBatch: async () => { cancelFetchRan += 1; },
  });
  resetRemoteEndpointTransportState(epCancel);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cancelFetchRan, 0);
  assert.equal(epCancel.remoteEphemeralPreviewMap.size, 0);
  assert.equal(epCancel.remoteGiantHydrationSet.size, 0);
  clearRemoteEndpointRegistry();
});

test('Deliverable 4: SSH hardening flags, conditional /proc fallback, multi-port -L tunnel, 3000ms re-validation, and fresh RPC liveness guard', async (t) => {
  t.after(() => {
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  });

  const auth = parseIdeRemoteAuthority('ssh-remote+ops@wan-gpu-01:2222');

  // 4a. SSH probe hardening args + gated /proc/$p/fd/* scan when ss succeeds
  const probeArgs = buildSshProbeCommandArgs(auth, 5);
  for (const opt of [
    'ForwardAgent=no',
    'ForwardX11=no',
    'ForwardX11Trusted=no',
    'RemoteCommand=none',
    'ControlMaster=no',
    'ControlPath=none',
  ]) {
    assert.ok(probeArgs.includes(opt), `buildSshProbeCommandArgs must include ${opt}`);
  }
  assert.match(IDE_SSH_REMOTE_PROBE_SH, /um_ss_out="\$\(ss -H -lntp/);
  assert.match(IDE_SSH_REMOTE_PROBE_SH, /case "\$um_ss_out" in[\s\S]*\*pid=\*\)/);

  // 4b. defaultOpenLoopbackSshTunnel multi-port -L in ONE single ssh -T -N process + hardening flags
  let spawnedCmd = '';
  let spawnedArgs = [];
  let killed = false;
  const mockChild = new EventEmitter();
  mockChild.exitCode = null;
  mockChild.killed = false;
  mockChild.unref = () => {};
  mockChild.kill = () => {
    killed = true;
    mockChild.killed = true;
    mockChild.exitCode = 0;
  };
  const tunnel = await defaultOpenLoopbackSshTunnel({
    parsedAuthority: auth,
    remotePorts: [41001, 41002, 41003],
    spawnFn: (cmd, args) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      return mockChild;
    },
    allocatePortsFn: async (n) => Array.from({ length: n }, (_, idx) => 55000 + idx),
    probeTcpFn: async () => true,
  });
  assert.equal(spawnedCmd, 'ssh');
  for (const opt of [
    'ForwardAgent=no',
    'ForwardX11=no',
    'ForwardX11Trusted=no',
    'RemoteCommand=none',
    'ControlMaster=no',
    'ControlPath=none',
  ]) {
    assert.ok(spawnedArgs.includes(opt), `defaultOpenLoopbackSshTunnel must include ${opt}`);
  }
  assert.ok(spawnedArgs.includes('127.0.0.1:55000:127.0.0.1:41001'));
  assert.ok(spawnedArgs.includes('127.0.0.1:55001:127.0.0.1:41002'));
  assert.ok(spawnedArgs.includes('127.0.0.1:55002:127.0.0.1:41003'));
  assert.equal(tunnel.localPort, 55000);
  assert.equal(tunnel.localPortsByRemotePort.get(41002), 55001);
  assert.equal(tunnel.isAlive(), true);
  tunnel.close();
  assert.equal(killed, true);
  assert.equal(tunnel.isAlive(), false);

  // 4c. Coordinator Tier 1b opens ONE multi-port tunnel, skips re-probe on fresh lastSuccessfulRpcAtMs, and bumps re-validation timeout to 3000ms
  let fakeNow = 2_000_000;
  let tunnelOpens = 0;
  let tunnelClosed = false;
  let probeRuns = 0;
  const handshakeTimeouts = [];
  const multiOpenFn = async ({ remotePorts }) => {
    tunnelOpens += 1;
    assert.deepEqual(remotePorts, [42001, 42002, 42003]);
    return {
      localPort: 56001,
      remotePort: 42001,
      localPortsByRemotePort: new Map([[42001, 56001], [42002, 56002], [42003, 56003]]),
      isAlive: () => !tunnelClosed,
      close: () => { tunnelClosed = true; },
    };
  };
  multiOpenFn.supportsMultiPort = true;

  const coord = createIdeRemoteSshCoordinator({
    nowFn: () => fakeNow,
    execSshProbeFn: async () => {
      probeRuns += 1;
      return [
        '===UM_DAEMON_JSON===',
        '{"pid":700,"httpPort":42001,"httpsPort":42002,"csrfToken":"tok-m"}',
        '===UM_PS===',
        '700 /home/ops/language_server --csrf_token tok-m',
        '===UM_SS===',
        'LISTEN 0 128 127.0.0.1:42003 0.0.0.0:* users:(("language_server",pid=700,fd=9))',
      ].join('\n');
    },
    openTunnelFn: multiOpenFn,
    handshakeFn: async (baseUrl, token, timeoutMs) => {
      handshakeTimeouts.push({ baseUrl, timeoutMs });
      return baseUrl === 'https://127.0.0.1:56002' && token === 'tok-m';
    },
  });

  const conn1 = await coord.resolveEndpointConnection({ parsedAuthority: auth });
  assert.equal(conn1.ok, true);
  assert.equal(conn1.baseUrl, 'https://127.0.0.1:56002');
  assert.equal(tunnelOpens, 1, 'Multi-port Tier 1b spawns 1 single SSH tunnel for all 3 candidate ports');

  // Advance past 20s TTL, but pass fresh lastSuccessfulRpcAtMs -> skips re-probe & keeps tunnel alive!
  fakeNow += 25_000;
  const connFresh = await coord.resolveEndpointConnection({
    parsedAuthority: auth,
    lastSuccessfulRpcAtMs: fakeNow - 3_000,
  });
  assert.equal(connFresh.ok, true);
  assert.equal(connFresh.cached, true);
  assert.equal(probeRuns, 1);
  assert.equal(tunnelClosed, false);

  // Advance past TTL with stale RPC timestamp -> re-validates with 3000ms handshake timeout!
  fakeNow += 25_000;
  handshakeTimeouts.length = 0;
  const connReval = await coord.resolveEndpointConnection({
    parsedAuthority: auth,
    lastSuccessfulRpcAtMs: fakeNow - 40_000,
  });
  assert.equal(connReval.ok, true);
  assert.equal(handshakeTimeouts[0]?.timeoutMs, 3000, 'Existing-tunnel re-validation uses 3000ms timeout');
  assert.equal(probeRuns, 1, 'Successful 3000ms handshake renews tunnel without re-probing SSH');
  coord.disposeAll();

  // 4d. Tier-1 RPC records endpoint.lastSuccessfulRpcAtMs; Tier-2 MUST NOT poison it, and markRemoteEndpointPreferTier2 clears it
  const rpcSrv = createHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ userStatus: { email: 'ops@wan' } }));
  });
  await new Promise((r) => rpcSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => rpcSrv.close(r)));
  const rpcBase = `http://127.0.0.1:${rpcSrv.address().port}`;
  const epTier1 = registerRemoteEndpoint({
    origin: rpcBase,
    baseUrl: rpcBase,
    csrfToken: 'tok-tier1',
    tier1Verified: true,
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/rpc-live',
    hostLabel: 'wan-rpc',
    stableHostKey: 'ops@wan-gpu-01:2222',
  });
  setRemoteWindowRpcInvoker(async () => ({ userStatus: { email: 'ops@tier2' } }));
  assert.equal(epTier1.lastSuccessfulRpcAtMs, 0);
  await callLsRpc('GetUserStatus', {}, 2000, epTier1);
  assert.ok(epTier1.lastSuccessfulRpcAtMs > 0, 'Tier-1 success stamps lastSuccessfulRpcAtMs');
  assert.equal(getHostLastSuccessfulRpcAtMs('ops@wan-gpu-01:2222'), epTier1.lastSuccessfulRpcAtMs);
  assert.equal(getHostLastSuccessfulRpcAtMs('ops@wan-gpu-01:2222', { endpointId: epTier1.id }), epTier1.lastSuccessfulRpcAtMs);

  // Arming Tier-2 circuit breaker clears lastSuccessfulRpcAtMs and subsequent Tier-2 RPC MUST NOT re-stamp it
  markRemoteEndpointPreferTier2(epTier1);
  assert.equal(epTier1.lastSuccessfulRpcAtMs, 0, 'markRemoteEndpointPreferTier2 clears lastSuccessfulRpcAtMs');
  assert.equal(getHostLastSuccessfulRpcAtMs('ops@wan-gpu-01:2222'), 0);
  await callLsRpc('GetUserStatus', {}, 2000, epTier1);
  assert.equal(epTier1.lastSuccessfulRpcAtMs, 0, 'Tier-2 RPC must NOT poison lastSuccessfulRpcAtMs while Tier-1 breaker is armed');
});

test('Deliverable 5: Tier-2 slimming polish, local identity vs remote gzip Accept-Encoding, and Connect gzip frame decoding', async (t) => {
  // 5a. window-rpc slimStepsList & slimGenMetaList preserve modelInfo, reasonCode, retryCount, cascade_id, last_step_index, and strip <CONTEXT_SUMMARY> before slicing
  const bigSummary = `<CONTEXT_SUMMARY>${'S'.repeat(2000)}</CONTEXT_SUMMARY>`;
  const wakeupAfterSummary = `${bigSummary}\n<SYSTEM_MESSAGE>[swarm] new board message #7</SYSTEM_MESSAGE>`;
  const pureSummaryOnly = `<CONTEXT_SUMMARY>${'X'.repeat(2000)}</CONTEXT_SUMMARY>`;
  const payload = {
    trajectory: {
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
          status: 'CORTEX_STEP_STATUS_DONE',
          systemMessage: { message: wakeupAfterSummary },
          metadata: { sourceTrajectoryStepInfo: { stepIndex: 0 } },
        },
        {
          type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
          status: 'CORTEX_STEP_STATUS_DONE',
          systemMessage: { message: pureSummaryOnly },
          metadata: { sourceTrajectoryStepInfo: { stepIndex: 1 } },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            modelInfo: { modelName: 'gemini-4-carbon-high', displayName: 'Carbon High', maxTokens: 200000 },
            modelUsage: { model: 'MODEL_INTERNAL_BYOM', inputTokens: '100', outputTokens: '50' },
            retryInfos: [{ reasonCode: 2, error: 'model output error', retryDelay: '1s' }],
            sourceTrajectoryStepInfo: { stepIndex: 2 },
          },
        },
      ],
      generatorMetadata: [
        {
          stepIndices: [2],
          chatModel: {
            model: 'gemini-4-carbon-high',
            retryCount: 3,
            customMetadata: {
              model_enum: 'MODEL_CARBON',
              cascade_id: 'cid-parent-99',
              last_step_index: '2',
              hugeBlob: 'B'.repeat(5000),
            },
          },
        },
      ],
    },
  };
  const winCtx = vm.createContext({
    window: {
      location: { origin: 'https://127.0.0.1:44240' },
      __APP_CONFIG__: { csrfToken: 'tok-d5' },
      fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    },
    AbortSignal, Date, Object, Array, Map, Set, String, Number, Boolean, RegExp, Math, JSON, setTimeout,
  });
  const slimRes = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetCascadeTrajectory', { cascadeId: 'c-d5' }, 3000),
    winCtx
  );
  assert.equal(slimRes.ok, true);
  assert.equal(slimRes.data.trajectory.steps[0].systemMessage.message, '<SYSTEM_MESSAGE>[swarm] new board message #7</SYSTEM_MESSAGE>');
  assert.equal(slimRes.data.trajectory.steps[1].systemMessage.message, '<CONTEXT_SUMMARY></CONTEXT_SUMMARY>');
  assert.equal(slimRes.data.trajectory.steps[2].metadata.modelInfo.modelName, 'gemini-4-carbon-high');
  assert.equal(slimRes.data.trajectory.steps[2].metadata.retryInfos[0].reasonCode, 2);
  const gm0 = slimRes.data.trajectory.generatorMetadata[0].chatModel;
  assert.equal(gm0.retryCount, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(gm0.customMetadata)), {
    model_enum: 'MODEL_CARBON',
    cascade_id: 'cid-parent-99',
    last_step_index: '2',
  });

  // 5b. Local HTTP RPC sends Accept-Encoding: identity while remote HTTP RPC sends Accept-Encoding: gzip
  const seenAcceptEncodings = [];
  const srv = createHttpServer((req, res) => {
    seenAcceptEncodings.push({ path: req.url, ae: req.headers['accept-encoding'], cae: req.headers['connect-accept-encoding'] });
    if (req.url?.includes('JetboxSubscribeToSummaries')) {
      const gzBody = gzipSync(Buffer.from(JSON.stringify({ updates: { 'c-gz': { status: 'CASCADE_RUN_STATUS_IDLE' } } }), 'utf8'));
      const frame = Buffer.allocUnsafe(5 + gzBody.length);
      frame[0] = 1; // compressed flag
      frame.writeUInt32BE(gzBody.length, 1);
      gzBody.copy(frame, 5);
      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      res.end(frame);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ userStatus: { email: 'ae@test' } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    clearRemoteEndpointRegistry();
    await new Promise((r) => srv.close(r));
  });
  const srvPort = srv.address().port;
  const baseUrl = `http://127.0.0.1:${srvPort}`;

  // Remote HTTP endpoint -> Accept-Encoding: gzip
  const epHttp = registerRemoteEndpoint({
    origin: baseUrl,
    baseUrl,
    csrfToken: 'tok-http',
    tier1Verified: true,
    tier1Only: true,
    hostLabel: 'http-ae',
    stableHostKey: 'http-ae',
  });
  await callLsRpc('GetUserStatus', {}, 3000, epHttp);
  assert.equal(seenAcceptEncodings[0]?.ae, 'gzip');

  // Local loopback HTTP call -> Accept-Encoding: identity
  const localResp = await (async () => {
    const origFetch = globalThis.fetch;
    let captured = '';
    globalThis.fetch = async (url, opts) => {
      captured = opts?.headers?.['Accept-Encoding'] || '';
      return origFetch(url, opts);
    };
    try {
      const { lsRuntimeEndpoint } = await import('../backend/core/environment.mjs');
      const prevAddr = lsRuntimeEndpoint.addr;
      const prevBase = lsRuntimeEndpoint.baseUrl;
      lsRuntimeEndpoint.addr = `127.0.0.1:${srvPort}`;
      lsRuntimeEndpoint.baseUrl = baseUrl;
      try {
        await callLsRpc('GetUserStatus', {}, 3000, null);
      } finally {
        lsRuntimeEndpoint.addr = prevAddr;
        lsRuntimeEndpoint.baseUrl = prevBase;
      }
      return captured;
    } finally {
      globalThis.fetch = origFetch;
    }
  })();
  assert.equal(localResp, 'identity', 'Local loopback RPC must request Accept-Encoding: identity');

  // Local VS Code hub endpoint -> Accept-Encoding: identity
  const epLocalVsCode = registerRemoteEndpoint({
    id: 'remote:vscode-local-http-ae',
    origin: baseUrl,
    baseUrl,
    csrfToken: 'tok-vsc',
    tier1Verified: true,
    tier1Only: true,
    isLocalVsCode: true,
    label: 'VS Code',
  });
  await callLsRpc('GetUserStatus', {}, 3000, epLocalVsCode);
  assert.equal(seenAcceptEncodings.at(-1)?.ae, 'identity', 'Local VS Code hub must skip gzip');

  // 5c. Connect stream sends Connect-Accept-Encoding: gzip and decodes gzip frames (both contiguous and split-chunk, plus corrupt/bomb guards)
  const reqBody = Buffer.from([0, 0, 0, 0, 2, 0x7b, 0x7d]);
  const streamRes = await openUnrefConnectStream(baseUrl, 'tok-stream', reqBody, new AbortController().signal);
  assert.equal(streamRes.ok, true);
  assert.equal(seenAcceptEncodings.at(-1)?.cae, 'gzip');
  const reader = streamRes.body.getReader();
  const dec = createConnectFrameDecoder();
  const decodedFrames = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    decodedFrames.push(...dec.push(value));
  }
  assert.equal(decodedFrames.length, 1);
  assert.equal(decodedFrames[0].message.updates['c-gz'].status, 'CASCADE_RUN_STATUS_IDLE');

  // Split-chunk compressed frame + drainConnectStreamFrames + corrupt/oversized rejection
  const payloadGz = gzipSync(Buffer.from(JSON.stringify({ ok: true, n: 42 }), 'utf8'));
  const gzFrame = Buffer.allocUnsafe(5 + payloadGz.length);
  gzFrame[0] = 1;
  gzFrame.writeUInt32BE(payloadGz.length, 1);
  payloadGz.copy(gzFrame, 5);
  const splitDec = createConnectFrameDecoder();
  assert.deepEqual(splitDec.push(gzFrame.subarray(0, 7)), []);
  const splitOut = splitDec.push(gzFrame.subarray(7));
  assert.deepEqual(splitOut[0].message, { ok: true, n: 42 });
  assert.deepEqual(drainConnectStreamFrames(gzFrame).frames[0].message, { ok: true, n: 42 });

  // Corrupt gzip rejected cleanly
  assert.throws(
    () => createConnectFrameDecoder().push(Buffer.from([1, 0, 0, 0, 4, 0x00, 0x01, 0x02, 0x03])),
    /Compressed Connect stream frame failed to decompress/
  );
  // Gzip bomb exceeding maxOutputLength rejected cleanly
  const bombGz = gzipSync(Buffer.alloc(2048, 65));
  const bombFrame = Buffer.allocUnsafe(5 + bombGz.length);
  bombFrame[0] = 1;
  bombFrame.writeUInt32BE(bombGz.length, 1);
  bombGz.copy(bombFrame, 5);
  assert.throws(
    () => createConnectFrameDecoder(256).push(bombFrame),
    /Compressed Connect stream frame failed to decompress/
  );

  // Compressed end-of-stream trailer (flags === 3: bit0 compressed + bit1 endStream)
  const endGz = gzipSync(Buffer.from(JSON.stringify({ error: { code: 'unimplemented' } }), 'utf8'));
  const endFrame = Buffer.allocUnsafe(5 + endGz.length);
  endFrame[0] = 3;
  endFrame.writeUInt32BE(endGz.length, 1);
  endGz.copy(endFrame, 5);
  const decodedEnd = createConnectFrameDecoder().push(endFrame);
  assert.equal(decodedEnd.length, 1);
  assert.equal(decodedEnd[0].flags, 3);
  assert.equal(decodedEnd[0].endStream, true);
  assert.equal(decodedEnd[0].message.error.code, 'unimplemented');
});

test('Auditor & Live Machine P0/P1/P2 regressions: Tier-2 anchor, weekly cycle cutoff, Poll 2+ fork-skip + proportional pad + incremental cursor, giant hydration cap/isolation, and multi-port fallback', async (t) => {
  t.after(() => {
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  });

  // A. window-rpc Tier-2 preserves i===0 foreign anchor sourceTrajectoryStepInfo on GetCascadeTrajectorySteps while stripping non-swarm stepRenderInfo
  const anchorStepsPayload = {
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        generic: { result: { stepRenderInfo: { title: 'run_command output' } } },
        metadata: { toolCall: { name: 'run_command' }, sourceTrajectoryStepInfo: { stepIndex: 579, cascadeId: 'parent-anchor-cid' } },
      },
      ...Array.from({ length: 24 }, (_, k) => ({
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        generic: { result: { stepRenderInfo: { title: `read-${k}` } } },
        metadata: { toolCall: { name: 'read_file' }, sourceTrajectoryStepInfo: { stepIndex: 580 + k, cascadeId: 'fork-cid' } },
      })),
    ],
  };
  const anchorWinCtx = vm.createContext({
    window: {
      location: { origin: 'https://127.0.0.1:44250' },
      __APP_CONFIG__: { csrfToken: 'tok-anc' },
      fetch: async () => ({ ok: true, status: 200, json: async () => anchorStepsPayload }),
    },
    AbortSignal, Date, Object, Array, Map, Set, String, Number, Boolean, RegExp, Math, JSON, setTimeout,
  });
  const ancRes = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetCascadeTrajectorySteps', { cascadeId: 'fork-cid', stepOffset: 579, trajectoryVerbosity: 2 }, 3000),
    anchorWinCtx
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(ancRes.data.steps[0])),
    { metadata: { sourceTrajectoryStepInfo: { stepIndex: 579, cascadeId: 'parent-anchor-cid' } } },
    'Tier-2 GetCascadeTrajectorySteps preserves i===0 foreign anchor sourceTrajectoryStepInfo'
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(ancRes.data.steps[1])),
    {},
    'Non-swarm non-tail stepRenderInfo is stripped on Tier-2'
  );

  // B. range === 'cycle' uses 7d weekly cutoff, and weekly bucket resetting in <6h is excluded from 5h anchor
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;
  const mixedQuota = {
    groups: [
      {
        displayName: 'Gemini',
        buckets: [
          { window: 'weekly', bucketId: 'gemini-weekly', resetTime: new Date(nowMs + 20 * 60_000).toISOString() },
          { window: '5h', bucketId: 'gemini-5h', resetTime: new Date(nowMs + 3 * HOUR).toISOString() },
        ],
      },
    ],
  };
  const scope5h = buildRemoteSyncScope({ range: '5h' }, mixedQuota, nowMs);
  assert.equal(scope5h.cycleResetAtMs, nowMs + 3 * HOUR, 'Weekly bucket resetting in 20m must NOT hijack 5h reset');
  assert.equal(resolveRemoteForegroundCutoffMs(scope5h, nowMs), nowMs - 2 * HOUR - 600_000);
  const scopeCycle = buildRemoteSyncScope({ range: 'cycle' }, mixedQuota, nowMs);
  assert.equal(scopeCycle.weeklyResetAtMs, nowMs + 20 * 60_000);
  assert.equal(
    resolveRemoteForegroundCutoffMs(scopeCycle, nowMs),
    nowMs + 20 * 60_000 - 7 * DAY - 600_000,
    'range=cycle uses 7-day weekly quota cycle anchor instead of 5h'
  );
  const scopeCycleNoQuota = buildRemoteSyncScope({ range: 'cycle' }, null, nowMs);
  assert.equal(resolveRemoteForegroundCutoffMs(scopeCycleNoQuota, nowMs), nowMs - 7 * DAY - 60_000);

  // C. Fork-Skip: foreign-anchor parent lookup when summary parentConversationId is empty, proportional 3% parent pad (8241 -> 7993), steeper 0.30 blind ratio, Poll 2+ for <4-step running fork, and >=4-step incremental cursor
  const parentCid = '11111111-aaaa-4aaa-8aaa-000000000001';
  const liveForkCid = '22222222-bbbb-4bbb-8bbb-000000000002';
  const largeParentSteps = Array.from({ length: 8241 }, (_, idx) => ({ stepIndex: idx * 3 }));
  const gmOffsetsProbed = [];
  const propOut = await fetchRemoteForkedOwnTrajectory({
    conv: {
      cascadeId: liveForkCid,
      rawStepCount: 25000,
      isSideQuestion: true, // parentConversationId intentionally omitted like live 0fe8d63e!
      lastUserInputStepIndex: 24980,
    },
    endpoint: { id: 'remote:prop-pad' },
    isRunning: false,
    getCachedEntry: (cid) => (cid === parentCid ? { steps: largeParentSteps } : null),
    getTimeoutMs: () => 10_000,
    callRpc: async (method, payload) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const off = Number(payload.stepOffset || 0);
        return {
          steps: Array.from({ length: 25000 - off }, (_, k) => ({
            type: 'CORTEX_STEP_TYPE_GENERIC',
            metadata: {
              sourceTrajectoryStepInfo: {
                stepIndex: off + k,
                cascadeId: off + k < 24980 ? parentCid : liveForkCid,
              },
            },
          })),
        };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        const off = Number(payload.generatorMetadataOffset || 0);
        gmOffsetsProbed.push(off);
        // Real server has 8050 parent GMs (slightly fewer than 8241 model steps due to retries/compactions):
        // Old fixed -32 (8209) would overshoot; 3% proportional pad (8241 - 248 = 7993) hits on RPC #1!
        return off >= 8052 ? {} : {
          generatorMetadata: [
            { stepIndices: [24900], chatModel: { customMetadata: { cascade_id: parentCid } } },
            { stepIndices: [24985], chatModel: { customMetadata: { cascade_id: liveForkCid } } },
          ],
        };
      }
      return {};
    },
  });
  assert.equal(propOut?.trajRes?.forkedPrefixSkipped, true);
  assert.equal(propOut?.trajRes?.forkedGenMetaOffset, 7993);
  assert.deepEqual(gmOffsetsProbed, [7993], 'Foreign-anchor parent lookup + 3% proportional pad hits on GM RPC #1');

  // Blind ratio starts at 0.30 (hits on RPC #1 for ~0.33 GM/step sessions!)
  const blindGmProbes = [];
  await probeRemoteTailGeneratorMetadata({
    cascadeId: liveForkCid,
    cidLower: liveForkCid,
    boundaryStepIdx: 1000,
    strictBefore: true,
    getTimeoutMs: () => 5000,
    callRpc: async (_m, p) => {
      blindGmProbes.push(p.generatorMetadataOffset);
      return { generatorMetadata: [{ stepIndices: [900], chatModel: { customMetadata: { cascade_id: parentCid } } }] };
    },
  });
  assert.deepEqual(blindGmProbes, [300], 'Steeper blind probe starts at 0.30 ratio and hits on RPC #1');

  // Poll 2+ on running <4-step fork still uses Fork-Skip (never downloads stepOffset=0)
  const smallForkCid = '33333333-cccc-4ccc-8ccc-000000000003';
  const hFork2 = backendHarness({ clock: () => nowMs });
  const epFork2 = hFork2.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44255',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/fork-poll2',
    hostLabel: 'fork-poll2-host',
    stableHostKey: 'fork-poll2-host',
  });
  let forkTotalSteps = 300;
  const forkStepOffsetsByPoll = [];
  hFork2.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'ListBackgroundTasks') return {};
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [smallForkCid]: {
            stepCount: forkTotalSteps,
            createdTime: new Date(nowMs - 60_000).toISOString(),
            lastModifiedTime: new Date(nowMs - (305 - forkTotalSteps) * 1000).toISOString(),
            status: 'CASCADE_RUN_STATUS_RUNNING',
            forkParentConversationId: parentCid,
            lastUserInputStepIndex: 295,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Number(body.stepOffset || 0);
      forkStepOffsetsByPoll.push(off);
      return {
        steps: Array.from({ length: forkTotalSteps - off }, (_, k) => {
          const idx = off + k;
          const isOwn = idx >= 295;
          return isOwn && idx === 296
            ? {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: {
                  createdAt: new Date(nowMs - 5000).toISOString(),
                  completedAt: new Date(nowMs - 4000).toISOString(),
                  generatorModel: 'gemini-4-carbon-high',
                  sourceTrajectoryStepInfo: { stepIndex: idx, cascadeId: smallForkCid },
                  modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '200', outputTokens: '80' },
                },
              }
            : {
                type: 'CORTEX_STEP_TYPE_GENERIC',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: { sourceTrajectoryStepInfo: { stepIndex: idx, cascadeId: isOwn ? smallForkCid : parentCid } },
              };
        }),
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const off = Number(body.generatorMetadataOffset || 0);
      return off > 80 ? {} : {
        generatorMetadata: [{ stepIndices: [290], chatModel: { customMetadata: { cascade_id: parentCid } } }],
      };
    }
    return {};
  });
  await hFork2.executeTelemetryAction({ conversationId: smallForkCid, range: 'all' }, { endpointId: epFork2.id });
  forkTotalSteps = 302;
  await hFork2.executeTelemetryAction({ conversationId: smallForkCid, range: 'all' }, { endpointId: epFork2.id });
  assert.ok(forkStepOffsetsByPoll.length >= 2);
  assert.ok(forkStepOffsetsByPoll.every((o) => o > 0), '<4-step running fork must stay on Fork-Skip across Poll 2+');

  // D. Giant hydration: foreground budget zeroed while active, serialized max 1 per endpoint, timeout cap > 12s, and collectRemoteHydrationState archive/stale-preview rules
  const epHyd = {
    id: 'remote:hyd-guard',
    remoteGiantHydrationSet: new Set(['giant-1']),
    remoteEphemeralPreviewMap: new Map([
      ['giant-1', { isEphemeralPreview: true, steps: [] }],
      ['deleted-ghost', { isEphemeralPreview: true, steps: [] }],
    ]),
  };
  const busyBudget = { remainingRemoteBackgroundBudget: 2 };
  const partWhileBusy = partitionRemoteColdStartQueue({
    toFetch: [
      { cascadeId: 'sel', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 1000 },
      { cascadeId: 'bg-recent', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: nowMs - 2000 },
    ],
    reqLower: 'sel',
    contextTelemetryCascadeId: 'sel',
    selectedRootId: 'sel',
    nowMs,
    remoteFetchBudget: busyBudget,
    endpoint: epHyd,
  });
  assert.deepEqual(partWhileBusy.fetchQueue.map((c) => c.cascadeId), ['sel'], 'Foreground background budget is zeroed while giant hydration is active');
  assert.equal(
    scheduleRemoteGiantFullHydration({ endpoint: epHyd, conv: { cascadeId: 'giant-2', rawStepCount: 3000 }, fetchTrajectoryBatch: async () => {} }),
    false,
    'Giant hydrations are serialized (max 1 active per endpoint)'
  );
  const hydState = collectRemoteHydrationState({
    isRemote: true,
    deferredAllRemoteConvs: [
      { cascadeId: 'old-archive', lastModifiedMs: nowMs - 20 * DAY },
      { cascadeId: 'recent-deferred', lastModifiedMs: nowMs - DAY },
    ],
    endpoint: epHyd,
    getEntry: () => null,
    byId: new Map([['giant-1', {}], ['old-archive', {}], ['recent-deferred', {}]]),
    nowMs,
  });
  assert.equal(epHyd.remoteEphemeralPreviewMap.has('deleted-ghost'), false, 'Deleted ghost preview pruned');
  assert.equal(hydState.remoteDeferredCascadeIds.has('old-archive'), false, '>7d archive excluded from deferredCascadeIds');
  assert.equal(hydState.remoteDeferredCascadeIds.has('recent-deferred'), true);
  assert.equal(hydState.remoteDeferredCascadeIds.has('giant-1'), true);
  assert.equal(hydState.remoteHydration.pendingCount, 3, 'remoteHydration still reports total pending count');

  // Verify giant hydration budgetOverrideMs raises per-RPC timeout cap above 12s (to 45s)
  const observedRpcTimeouts = [];
  const { createTrajectoryBatchFetcher } = await import('../backend/scanner/trajectory-refresh.mjs');
  const epTimeout = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:44258',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/timeout-cap',
    hostLabel: 'timeout-cap',
    stableHostKey: 'timeout-cap',
  });
  setRemoteWindowRpcInvoker(async (_ep, method, _body, timeoutMs) => {
    if (method === 'GetCascadeTrajectorySteps') observedRpcTimeouts.push(timeoutMs);
    if (method === 'GetCascadeTrajectorySteps') return { steps: [{ metadata: { sourceTrajectoryStepInfo: { stepIndex: 0 } } }] };
    return { generatorMetadata: [] };
  });
  const fetcher = createTrajectoryBatchFetcher({
    isRemote: true,
    brainDirsByCascadeId: null,
    remoteFetchBudget: { remoteConsecutiveTimeouts: 0, remainingRemoteBackgroundBudget: 2, remoteFetchStartedAtMs: 0 },
    attemptedFetchIds: new Set(),
    maxConcurrentRpc: 1,
    isRemoteFetchHalted: () => false,
    sliceYielder: { maybeYield: () => null, forceYield: async () => {} },
    buildConvSig: () => 'sig-giant',
    reqLower: '',
    cacheStore: { isSqliteBacked: false },
    getHydratedEntry: () => null,
    sqliteAvailable: false,
    forceRefresh: false,
    endpoint: epTimeout,
    getRemoteRemainingBudgetMs: () => 18_000,
    mergedSideQuestionParents: {},
    getPollSwarmManifest: () => null,
    activeLiveActivityMemo: new Map(),
    currentAccountName: '',
    setEntry: () => {},
    cacheWriteState: { cacheDirty: false },
    diskConvMap: new Map(),
    summariesFromLocalDb: false,
    getEntry: () => null,
    isStaleLocalGeneration: () => false,
    localSummaryByLower: new Map(),
    activeCooldownMap: new Map(),
  });
  await fetcher(
    [{ cascadeId: 'giant-cap-1', rawStepCount: 1, status: 'CASCADE_RUN_STATUS_IDLE' }],
    { bypassEphemeralPreview: true, budgetOverrideMs: 60_000 }
  );
  assert.ok(observedRpcTimeouts[0] > 12_000 && observedRpcTimeouts[0] <= 45_000, `Giant hydration per-RPC timeout cap raised above 12s (got ${observedRpcTimeouts[0]}ms)`);

  // E. Multi-port -L failure falls back to single-port loop + ssh-probe listen timeout message & probe throw cleanup
  const auth = parseIdeRemoteAuthority('ssh-remote+ops@fallback-box');
  let multiAttempted = 0;
  const singlePortsOpened = [];
  const fallbackOpenFn = async ({ remotePort, remotePorts }) => {
    if (Array.isArray(remotePorts) && remotePorts.length > 1) {
      multiAttempted += 1;
      throw new Error('ExitOnForwardFailure: remote multi-forward rejected');
    }
    singlePortsOpened.push(remotePort);
    return { localPort: 58000 + singlePortsOpened.length, remotePort, isAlive: () => true, close() {} };
  };
  fallbackOpenFn.supportsMultiPort = true;
  const fallbackCoord = createIdeRemoteSshCoordinator({
    execSshProbeFn: async () => '===UM_DAEMON_JSON===\n{"pid":1,"httpPort":43001,"httpsPort":43002,"csrfToken":"tok-fb"}\n',
    openTunnelFn: fallbackOpenFn,
    handshakeFn: async (url, tok) => url === 'https://127.0.0.1:58002' && tok === 'tok-fb',
  });
  const fbRes = await fallbackCoord.resolveEndpointConnection({ parsedAuthority: auth });
  assert.equal(fbRes.ok, true);
  assert.equal(multiAttempted, 1);
  assert.deepEqual(singlePortsOpened, [43001, 43002], 'Multi-port error falls back to single-port loop instead of entering backoff');
  fallbackCoord.disposeAll();

  // ssh-probe listen timeout reports 'listen timeout' (NOT 'exited during startup'), and probe throw kills child
  let killedOnTimeout = false;
  await assert.rejects(
    () => defaultOpenLoopbackSshTunnel({
      parsedAuthority: auth,
      remotePort: 43001,
      readyTimeoutMs: 500,
      spawnFn: () => {
        const c = new EventEmitter();
        c.exitCode = null;
        c.killed = false;
        c.kill = () => { killedOnTimeout = true; c.killed = true; };
        return c;
      },
      allocatePortsFn: async () => [59101],
      probeTcpFn: async () => false,
    }),
    /listen timeout/i
  );
  assert.equal(killedOnTimeout, true);

  let killedOnThrow = false;
  await assert.rejects(
    () => defaultOpenLoopbackSshTunnel({
      parsedAuthority: auth,
      remotePort: 43001,
      spawnFn: () => {
        const c = new EventEmitter();
        c.exitCode = null;
        c.killed = false;
        c.kill = () => { killedOnThrow = true; c.killed = true; };
        return c;
      },
      allocatePortsFn: async () => [59102],
      probeTcpFn: async () => { throw new Error('probe boom'); },
    }),
    /probe boom/
  );
  assert.equal(killedOnThrow, true, 'Child SSH process killed when probeTcpFn throws');
});
