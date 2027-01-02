import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import {
  AionUpdateServiceAdapter,
  AionWindowsUpdateTransactionBridge,
} from '../../../packages/process/src/windows-update-service-adapter.ts';
import { parseNativeUpdateCapabilityResult, parseNativeUpdateWorkerCapabilityReply } from '../src/main/native-update-capability-contract.ts';

const digest = 'a'.repeat(64);
const previousReleaseIdentity = 'b'.repeat(64);
const transactionId = '11111111-1111-4111-8111-111111111111';
const dataGenerationId = '22222222-2222-4222-8222-222222222222';
const challenge = 'c'.repeat(64);
const installationId = 'd'.repeat(64);
const workerBuildId = 'aion-update-worker-test-build';

function workerCapability(overrides = {}) {
  return {
    kind: 'available', platform: 'win32', architecture: 'x64',
    authorityEnrollment: 'verified', packageAuthentication: 'verified', consentBinding: 'version-and-predecessor',
    applicationDataActivation: 'atomic', independentHealthCheck: 'verified', rollback: 'verified',
    tunnelRestoration: 'verified', silentInstall: true, automaticRelaunch: true, ...overrides,
  };
}

function workerVerified(value) {
  return value?.kind === 'available'
    && value.platform === 'win32'
    && value.architecture === 'x64'
    && value.authorityEnrollment === 'verified'
    && value.packageAuthentication === 'verified'
    && value.consentBinding === 'version-and-predecessor'
    && value.applicationDataActivation === 'atomic'
    && value.independentHealthCheck === 'verified'
    && value.rollback === 'verified'
    && value.tunnelRestoration === 'verified'
    && value.silentInstall === true
    && value.automaticRelaunch === true;
}

function workerV3Result(overrides = {}) {
  return {
    kind: 'capabilities', platform: 'windows', architecture: 'x64', bridgeProtocol: 1,
    workerProtocol: 1, serviceProtocol: 3, authorizationProtocol: 3,
    schemaSupported: true, receiptVerified: false, authorityTrusted: false,
    transactionAdmitted: false, executionAvailable: false, operationallyQualified: false,
    automaticInstallation: 'unavailable', reason: 'TRANSACTION_BOOTSTRAP_ONLY', ...overrides,
  };
}

function workerReply(result = workerV3Result(), overrides = {}) {
  return {
    protocol: 1, buildId: workerBuildId, installationId, requestId: 'worker-capability-request',
    generation: '4', revision: '8', result, ...overrides,
  };
}

function serviceCapabilities(overrides = {}) {
  return {
    kind: 'available', version: '0.1.2-beta.1', installationId: digest, releaseIdentity: previousReleaseIdentity,
    workerProtocol: 1, serviceProtocol: 3, authorizationProtocol: 3, schemaSupported: true,
    receiptVerified: true, authorityTrusted: true, transactionAdmitted: true,
    executionAvailable: true, operationallyQualified: true, ...overrides,
  };
}

function preparedReply(requestId = 'aion-bridge-request-01') {
  return {
    kind: 'prepared', transactionId, requestId, version: '0.1.2-beta.1', artifactSha256: digest,
    previousReleaseIdentity, receiptEnvelopeSha256: 'e'.repeat(64), releaseIdentitySha256: 'f'.repeat(64),
    transactionBindingSha256: '1'.repeat(64), sourceCommit: '2'.repeat(40), workerProtocol: 1,
    serviceProtocol: 3, migrationContractSha256: '3'.repeat(64), authorizationProtocol: 3,
    challenge, generation: '4', revision: '8',
  };
}

function statusReply() {
  return { kind: 'status', transactionId, requestId: 'aion-bridge-request-01', version: '0.1.2-beta.1', phase: 'installing',
    generation: '4', revision: '9', safeToStart: false, reason: null };
}

function serviceTransport(handler) {
  const calls = [];
  return { calls, requestUpdate(request) { calls.push(request); return handler(request); } };
}

function prepareInput() {
  return { packageDirectory: path.resolve('synthetic-v3-package'), requestId: 'aion-bridge-request-01',
    tunnel: { enabled: false, wasConnected: false, profileDigest: digest } };
}

test('parses the versioned Native Worker capability contract and preserves fail-closed status', () => {
  const parsed = parseNativeUpdateWorkerCapabilityReply(workerReply(),
    { installationId, requestId: 'worker-capability-request' }, workerBuildId);
  assert.equal(parsed.kind, 'unavailable');
  assert.equal(parsed.reason, 'TRANSACTION_BOOTSTRAP_ONLY');
  assert.deepEqual(parsed.negotiation, {
    bridgeProtocol: 1, workerProtocol: 1, serviceProtocol: 3, authorizationProtocol: 3,
    schemaSupported: true, receiptVerified: false, authorityTrusted: false,
    transactionAdmitted: false, executionAvailable: false, operationallyQualified: false,
  });
  assert.equal(workerVerified(parsed), false);
});

test('rejects Native Worker envelope identity, request, build and protocol mismatches', () => {
  const expected = { installationId, requestId: 'worker-capability-request' };
  for (const reply of [
    workerReply(workerV3Result(), { installationId: 'e'.repeat(64) }),
    workerReply(workerV3Result(), { requestId: 'wrong-request' }),
    workerReply(workerV3Result(), { buildId: 'different-build' }),
    workerReply(workerV3Result(), { protocol: 2 }),
    workerReply(workerV3Result(), { generation: null, revision: '8' }),
  ]) {
    assert.throws(() => parseNativeUpdateWorkerCapabilityReply(reply, expected, workerBuildId),
      /UPDATE_WORKER_RESPONSE_INVALID/);
  }
});

test('accepts legacy bootstrap replies and rejects unsupported bridge protocol', () => {
  const legacy = parseNativeUpdateCapabilityResult({ kind: 'capabilities', platform: 'windows', architecture: 'x64',
    automaticInstallation: 'unavailable', reason: 'TRANSACTION_BOOTSTRAP_ONLY' });
  assert.deepEqual(legacy, { kind: 'unavailable', reason: 'TRANSACTION_BOOTSTRAP_ONLY' });
  const unsupported = parseNativeUpdateCapabilityResult(workerV3Result({ bridgeProtocol: 2 }));
  assert.equal(unsupported.reason, 'AION_UPDATE_WORKER_PROTOCOL_UNSUPPORTED');
  assert.equal(unsupported.negotiation.bridgeProtocol, 2);
});

test('drives a synthetic Desktop, Worker and existing Service protocol transaction', async () => {
  const transport = serviceTransport(async (request) => {
    if (request.command === 'update_capabilities') return serviceCapabilities();
    if (request.command === 'update_prepare') return preparedReply(request.update.requestId);
    if (request.command === 'update_execute') return { kind: 'accepted', transactionId };
    if (request.command === 'update_status') return statusReply();
    if (request.command === 'update_boot') return {
      kind: 'managed_ready', safeToStart: true, installationId: digest, version: '0.1.2-beta.1',
      dataGenerationId, mode: 'candidate', dataPath: 'C:\\synthetic\\data', healthRequired: true,
    };
    if (request.command === 'update_health') return { kind: 'healthy', transactionId };
    throw new Error('UNEXPECTED_SERVICE_COMMAND');
  });
  const service = new AionUpdateServiceAdapter(transport, 100);
  let workerProbes = 0;
  const bridge = new AionWindowsUpdateTransactionBridge(
    async () => { workerProbes += 1; return workerCapability(); },
    workerVerified,
    service,
  );
  const capability = await bridge.capabilities();
  assert.equal(capability.kind, 'available');
  assert.equal(capability.bridgeProtocol, 1);
  const prepared = await bridge.prepare(prepareInput());
  assert.equal(prepared.receiptEnvelopeSha256, 'e'.repeat(64));
  assert.equal(prepared.transactionBindingSha256, '1'.repeat(64));
  assert.deepEqual(await bridge.execute(transactionId, challenge), { kind: 'accepted', transactionId });
  assert.equal((await bridge.status(transactionId)).transactionId, transactionId);
  assert.equal((await bridge.boot(transactionId, challenge)).dataGenerationId, dataGenerationId);
  await bridge.health({ transactionId, challenge, version: '0.1.2-beta.1', dataGenerationId,
    tunnelConnected: false, profileDigest: digest, migrationReady: true, runtimeReady: true });
  assert.deepEqual(transport.calls.map((request) => request.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_status', 'update_boot', 'update_health',
  ]);
  assert.deepEqual(transport.calls.find((request) => request.command === 'update_execute')?.update,
    { transactionId, requestId: 'aion-bridge-request-01', challenge });
  assert.deepEqual(transport.calls.find((request) => request.command === 'update_status')?.update,
    { transactionId, requestId: 'aion-bridge-request-01' });
  assert.ok(workerProbes >= 6);
});

test('refuses transaction preparation when the Native Worker remains bootstrap-only', async () => {
  const transport = serviceTransport(async (request) => {
    if (request.command === 'update_capabilities') return serviceCapabilities();
    throw new Error('TRANSACTION_COMMAND_MUST_NOT_RUN');
  });
  const bridge = new AionWindowsUpdateTransactionBridge(
    async () => ({ kind: 'unavailable', reason: 'TRANSACTION_BOOTSTRAP_ONLY' }),
    workerVerified,
    new AionUpdateServiceAdapter(transport, 100),
  );
  const capability = await bridge.capabilities();
  assert.equal(capability.kind, 'manual-bootstrap');
  await assert.rejects(bridge.prepare(prepareInput()), /TRANSACTION_BOOTSTRAP_ONLY/);
  assert.deepEqual(transport.calls.map((request) => request.command), ['update_capabilities']);
});

test('reconciles a lost Execute response through Status without retrying Execute', async () => {
  const transport = serviceTransport(async (request) => {
    if (request.command === 'update_capabilities') return serviceCapabilities();
    if (request.command === 'update_prepare') return preparedReply(request.update.requestId);
    if (request.command === 'update_execute') return new Promise(() => undefined);
    if (request.command === 'update_status') return statusReply();
    throw new Error('UNEXPECTED_SERVICE_COMMAND');
  });
  const bridge = new AionWindowsUpdateTransactionBridge(async () => workerCapability(),
    workerVerified, new AionUpdateServiceAdapter(transport, 100));
  await bridge.prepare(prepareInput());
  const result = await bridge.execute(transactionId, challenge);
  assert.equal(result.kind, 'reconciled');
  assert.equal(result.status.phase, 'installing');
  assert.deepEqual(transport.calls.map((request) => request.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_capabilities', 'update_status',
  ]);
});

test('routes Abort through the existing Service protocol once and prevents a later Execute', async () => {
  const transport = serviceTransport(async (request) => {
    if (request.command === 'update_capabilities') return serviceCapabilities();
    if (request.command === 'update_prepare') return preparedReply(request.update.requestId);
    if (request.command === 'update_abort') return { kind: 'aborted', transactionId };
    throw new Error('UNEXPECTED_SERVICE_COMMAND');
  });
  const bridge = new AionWindowsUpdateTransactionBridge(async () => workerCapability(), workerVerified,
    new AionUpdateServiceAdapter(transport, 100));

  await bridge.prepare(prepareInput());
  await Promise.all([bridge.abort(transactionId, challenge), bridge.abort(transactionId, challenge)]);
  await assert.rejects(bridge.execute(transactionId, challenge), /AION_UPDATE_ABORT_ALREADY_REQUESTED/);
  assert.deepEqual(transport.calls.map((request) => request.command), [
    'update_capabilities', 'update_prepare', 'update_abort',
  ]);
  assert.deepEqual(transport.calls.find((request) => request.command === 'update_abort')?.update,
    { transactionId, requestId: 'aion-bridge-request-01', challenge });
});

test('routes request-id recovery through existing Status and never retries Prepare', async () => {
  const transport = serviceTransport(async (request) => {
    if (request.command === 'update_capabilities') return serviceCapabilities();
    if (request.command === 'update_status') return statusReply();
    throw new Error('UNEXPECTED_SERVICE_COMMAND');
  });
  const bridge = new AionWindowsUpdateTransactionBridge(async () => workerCapability(), workerVerified,
    new AionUpdateServiceAdapter(transport, 100));

  const status = await bridge.reconcileRequest('aion-bridge-request-01');
  assert.equal(status.requestId, 'aion-bridge-request-01');
  assert.deepEqual(transport.calls.map((request) => request.command), ['update_capabilities', 'update_status']);
  assert.deepEqual(transport.calls.find((request) => request.command === 'update_status')?.update,
    { requestId: 'aion-bridge-request-01' });
});

test('retries negotiation after an initial transport disconnect', async () => {
  let connected = false;
  const transport = serviceTransport(async (request) => {
    if (request.command !== 'update_capabilities') throw new Error('TRANSACTION_COMMAND_MUST_NOT_RUN');
    if (!connected) throw new Error('SERVICE_DISCONNECTED');
    return serviceCapabilities();
  });
  const bridge = new AionWindowsUpdateTransactionBridge(async () => workerCapability(),
    workerVerified, new AionUpdateServiceAdapter(transport, 100));
  assert.equal((await bridge.capabilities()).kind, 'unavailable');
  connected = true;
  assert.equal((await bridge.capabilities()).kind, 'available');
  assert.deepEqual(transport.calls.map((request) => request.command), ['update_capabilities', 'update_capabilities']);
});
