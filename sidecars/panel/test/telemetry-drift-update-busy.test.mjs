import test from 'node:test';
import assert from 'node:assert/strict';
import { bootBundleVersion, executeTelemetryAction } from '../backend/api/telemetry.mjs';
import { isPluginUpdateBusy } from '../backend/updater/staged-apply.mjs';
import { lsRuntimeEndpoint } from '../backend/core/environment.mjs';

test('staged-apply exports synchronous boolean isPluginUpdateBusy()', () => {
  assert.equal(typeof isPluginUpdateBusy, 'function');
  assert.equal(typeof isPluginUpdateBusy(), 'boolean');
});

test('executeTelemetryAction success path skips drift restart while busy and restarts once idle', async () => {
  let busy = true;
  let restarts = 0;
  const fakePayload = { uiBundleVersion: `${bootBundleVersion}-next` };

  const resWhileBusy = await executeTelemetryAction({}, {
    onRestart: () => { restarts += 1; },
    isPluginUpdateBusyFn: () => busy,
    buildTelemetryPayloadFn: async () => fakePayload,
  });
  assert.equal(resWhileBusy.status, 200);
  assert.equal(restarts, 0);

  busy = false;
  const resAfterIdle = await executeTelemetryAction({}, {
    onRestart: () => { restarts += 1; },
    isPluginUpdateBusyFn: () => busy,
    buildTelemetryPayloadFn: async () => fakePayload,
  });
  assert.equal(resAfterIdle.status, 200);
  assert.equal(restarts, 1);
});

test('executeTelemetryAction catch path skips drift restart while busy, restarts when idle, and preserves original error', async () => {
  const prevAddr = lsRuntimeEndpoint.addr;
  const prevBaseUrl = lsRuntimeEndpoint.baseUrl;
  lsRuntimeEndpoint.addr = '127.0.0.1:1';
  lsRuntimeEndpoint.baseUrl = 'http://127.0.0.1:1';
  try {
    let restarts = 0;
    const boom = new Error('telemetry boom');

    await assert.rejects(
      () => executeTelemetryAction({}, {
        onRestart: () => { restarts += 1; },
        isPluginUpdateBusyFn: () => true,
        buildTelemetryPayloadFn: async () => { throw boom; },
        computeRuntimeCodeVersionFn: () => `${bootBundleVersion}-next`,
      }),
      (err) => err === boom
    );
    assert.equal(restarts, 0);

    await assert.rejects(
      () => executeTelemetryAction({}, {
        onRestart: () => { restarts += 1; },
        isPluginUpdateBusyFn: () => false,
        buildTelemetryPayloadFn: async () => { throw boom; },
        computeRuntimeCodeVersionFn: () => `${bootBundleVersion}-next`,
      }),
      (err) => err === boom
    );
    assert.equal(restarts, 1);
  } finally {
    lsRuntimeEndpoint.addr = prevAddr;
    lsRuntimeEndpoint.baseUrl = prevBaseUrl;
  }
});
