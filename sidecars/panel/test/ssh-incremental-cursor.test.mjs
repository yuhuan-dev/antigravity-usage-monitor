import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRemoteIncrementalCursor,
  buildSeedRemoteIncrementalCursorFromCachedEntry,
} from '../backend/scanner/incremental-activity.mjs';
import { isRpcTimeoutError } from '../backend/upstream/rpc.mjs';

function makeModelStep(stepIndex, extra = {}) {
  return {
    stepIndex,
    createdAtMs: 1000 + stepIndex * 100,
    isComplete: true,
    isCompactionStep: false,
    isFailedAttemptStep: false,
    isReverted: false,
    inputTokens: 10,
    outputTokens: 5,
    ...extra,
  };
}

test('buildRemoteIncrementalCursor aligns mergedSteps length when retained reverted steps exist and never drops live steps', () => {
  const rawSteps = Array.from({ length: 24 }, (_, i) => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', idx: i }));
  const reverted = makeModelStep(6, { isReverted: true, createdAtMs: 1600, isCompactionStep: true });
  const extractedSteps = [
    makeModelStep(1),
    makeModelStep(3),
    makeModelStep(7),
    makeModelStep(9),
    makeModelStep(11),
    makeModelStep(13),
  ];
  // Simulate mergeRetainedRevertedSteps inserting reverted step 6 into mergedSteps only.
  const mergedSteps = [
    extractedSteps[0],
    extractedSteps[1],
    reverted,
    extractedSteps[2],
    extractedSteps[3],
    extractedSteps[4],
    extractedSteps[5],
  ];
  const cursor = buildRemoteIncrementalCursor({
    trajRes: { numTotalSteps: 24, trajectory: { steps: rawSteps } },
    rawSteps,
    rawStepsUnfilteredLen: rawSteps.length,
    generatorMeta: [],
    extractedSteps,
    mergedSteps,
    rpcSwarmMeta: { title: 'swarm run', workerRefs: [] },
  });
  assert.ok(cursor);
  // Cut at step 9 (extracted idx 3 -> merged idx 4), so stableModelStepsCount MUST be 5, not 4.
  assert.equal(cursor.stableRawIdx, 9);
  assert.equal(cursor.stableModelStepsCount, 5);
  assert.equal(cursor.lastCompactionStepIdx, -1, 'reverted compaction step must not pollute lastCompactionStepIdx');

  // Verify slicing mergedSteps at stableModelStepsCount preserves step 9 and drops only tail [11, 13].
  const preserved = mergedSteps.slice(0, cursor.stableModelStepsCount);
  assert.deepEqual(
    preserved.map((s) => s.stepIndex),
    [1, 3, 6, 7, 9]
  );
});

test('buildRemoteIncrementalCursor returns null when an unsealed reverted step remains in the tail', () => {
  const rawSteps = Array.from({ length: 24 }, (_, i) => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', idx: i }));
  const base = [
    makeModelStep(1),
    makeModelStep(3),
    makeModelStep(5),
    makeModelStep(7),
    makeModelStep(9),
    makeModelStep(11),
  ];
  // Without reverted flag, this 6-step fixture yields a valid cursor (proves non-tautological check).
  const okCursor = buildRemoteIncrementalCursor({
    trajRes: { numTotalSteps: 24, trajectory: { steps: rawSteps } },
    rawSteps,
    rawStepsUnfilteredLen: rawSteps.length,
    generatorMeta: [],
    extractedSteps: base,
    mergedSteps: base,
    rpcSwarmMeta: null,
  });
  assert.ok(okCursor);

  const withTailRevert = base.map((s) => (s.stepIndex === 9 ? { ...s, isReverted: true } : s));
  const blockedCursor = buildRemoteIncrementalCursor({
    trajRes: { numTotalSteps: 24, trajectory: { steps: rawSteps } },
    rawSteps,
    rawStepsUnfilteredLen: rawSteps.length,
    generatorMeta: [],
    extractedSteps: withTailRevert,
    mergedSteps: withTailRevert,
    rpcSwarmMeta: null,
  });
  assert.equal(blockedCursor, null);
});

test('buildSeedRemoteIncrementalCursorFromCachedEntry seals historical reverts and skips reverted compaction steps', () => {
  const steps = [
    makeModelStep(1),
    makeModelStep(3, { isReverted: true, isCompactionStep: true }),
    makeModelStep(5),
    makeModelStep(7),
    makeModelStep(9),
    makeModelStep(11),
    makeModelStep(13),
  ];
  const seed = buildSeedRemoteIncrementalCursorFromCachedEntry(
    {
      steps,
      subagentRefs: [],
      swarmMeta: { title: 'cached swarm' },
      contextLimitTelemetry: true,
      speedClearedTelemetry: true,
      turnRailTelemetry: true,
      contextGroupsTelemetry: 3,
      anomalyTelemetry: 2,
      contextDetailsTelemetry: 1,
      imageGenTelemetry: true,
    },
    { rawStepCount: 24 }
  );
  assert.ok(seed);
  assert.equal(seed.stableRawIdx, 9);
  assert.equal(seed.stableModelStepsCount, 5);
  assert.equal(seed.lastCompactionStepIdx, -1);
});

test('isRpcTimeoutError recognizes undici timeout causes, ETIMEDOUT, TimeoutError, and AbortError', () => {
  assert.equal(isRpcTimeoutError(Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })), true);
  assert.equal(isRpcTimeoutError(Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_BODY_TIMEOUT' } })), true);
  assert.equal(isRpcTimeoutError(Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })), true);
  assert.equal(isRpcTimeoutError(Object.assign(new Error('socket err'), { code: 'ETIMEDOUT' })), true);
  assert.equal(isRpcTimeoutError(Object.assign(new Error('aborted'), { name: 'TimeoutError' })), true);
  assert.equal(isRpcTimeoutError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  assert.equal(isRpcTimeoutError(new Error('HTTP 500 Internal Server Error')), false);
});
