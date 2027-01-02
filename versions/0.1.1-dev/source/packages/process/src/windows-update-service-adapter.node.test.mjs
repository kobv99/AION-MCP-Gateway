/* global setImmediate */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { AION_UPDATE_PREPARE_TIMEOUT_MS, AionUpdateServiceAdapter } from './windows-update-service-adapter.ts';

const digest = 'a'.repeat(64);
const otherDigest = 'b'.repeat(64);
const transactionId = '11111111-1111-4111-8111-111111111111';
const challenge = 'c'.repeat(64);

function negotiation(overrides = {}) {
  return {
    workerProtocol: 1,
    serviceProtocol: 3,
    authorizationProtocol: 3,
    schemaSupported: true,
    receiptVerified: true,
    authorityTrusted: true,
    transactionAdmitted: true,
    executionAvailable: true,
    operationallyQualified: true,
    ...overrides,
  };
}

function availableCapabilities(overrides = {}) {
  const status = negotiation(overrides);
  return {
    kind: 'available',
    version: '0.1.2-beta.1',
    installationId: digest,
    releaseIdentity: otherDigest,
    ...status,
  };
}

function unavailableCapabilities(overrides = {}) {
  const status = negotiation({ receiptVerified: false, authorityTrusted: false, transactionAdmitted: false,
    executionAvailable: false, operationallyQualified: false, ...overrides });
  return {
    kind: 'unavailable',
    reason: 'AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED',
    ...status,
  };
}

function preparedReply(overrides = {}) {
  return {
    kind: 'prepared',
    transactionId,
    requestId: 'aion-test-request-01',
    version: '0.1.2-beta.1',
    artifactSha256: digest,
    previousReleaseIdentity: otherDigest,
    receiptEnvelopeSha256: 'e'.repeat(64),
    releaseIdentitySha256: 'f'.repeat(64),
    transactionBindingSha256: '1'.repeat(64),
    sourceCommit: '2'.repeat(40),
    workerProtocol: 1,
    serviceProtocol: 3,
    migrationContractSha256: '3'.repeat(64),
    authorizationProtocol: 3,
    challenge,
    generation: '4',
    revision: '8',
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function transport(handler) {
  const calls = [];
  return {
    calls,
    requestUpdate(request) {
      calls.push(request);
      return handler(request, calls.length);
    },
  };
}

function prepareInput(overrides = {}) {
  return {
    packageDirectory: path.resolve('synthetic-update-package'),
    requestId: 'aion-test-request-01',
    tunnel: { enabled: false, wasConnected: false, profileDigest: digest },
    ...overrides,
  };
}

test('accepts a typed V3 service capability and binds the existing protocol command', async () => {
  const service = transport(async () => availableCapabilities());
  const adapter = new AionUpdateServiceAdapter(service, 100);

  assert.deepEqual(await adapter.capabilities(), {
    kind: 'available',
    version: '0.1.2-beta.1',
    installationId: digest,
    releaseIdentity: otherDigest,
    negotiation: negotiation(),
  });
  assert.deepEqual(service.calls[0], { protocol: 3, command: 'update_capabilities', update: {} });
});

test('routes V2 authorization and service protocol mismatch to manual bootstrap', async (t) => {
  await t.test('V2 authorization is rejected', async () => {
    const adapter = new AionUpdateServiceAdapter(transport(async () => availableCapabilities({ authorizationProtocol: 2 })), 100);
    const result = await adapter.capabilities();
    assert.equal(result.kind, 'manual-bootstrap');
    assert.equal(result.reason, 'AION_UPDATE_AUTHORIZATION_PROTOCOL_UNSUPPORTED');
    assert.equal(result.negotiation?.authorizationProtocol, 2);
  });

  await t.test('service protocol mismatch is rejected', async () => {
    const adapter = new AionUpdateServiceAdapter(transport(async () => availableCapabilities({ serviceProtocol: 2 })), 100);
    const result = await adapter.capabilities();
    assert.equal(result.kind, 'manual-bootstrap');
    assert.equal(result.reason, 'AION_UPDATE_SERVICE_PROTOCOL_MISMATCH');
    assert.equal(result.negotiation?.serviceProtocol, 2);
  });
});

test('schema support and a verified receipt never imply execution readiness by themselves', async () => {
  const service = transport(async () => availableCapabilities({ authorityTrusted: false, transactionAdmitted: false,
    executionAvailable: false, operationallyQualified: false }));
  const adapter = new AionUpdateServiceAdapter(service, 100);
  const result = await adapter.capabilities();

  assert.equal(result.kind, 'manual-bootstrap');
  assert.equal(result.negotiation?.schemaSupported, true);
  assert.equal(result.negotiation?.receiptVerified, true);
  assert.equal(result.negotiation?.authorityTrusted, false);
  assert.equal(result.negotiation?.executionAvailable, false);
  assert.equal(service.calls.length, 1);
});

test('rejects unsupported worker protocol and V3 service protocol explicitly', async () => {
  const adapter = new AionUpdateServiceAdapter(transport(async () => availableCapabilities({ workerProtocol: 2 })), 100);
  const result = await adapter.capabilities();
  assert.equal(result.kind, 'manual-bootstrap');
  assert.equal(result.reason, 'AION_UPDATE_WORKER_PROTOCOL_MISMATCH');
});

test('rejects malformed service capability responses', async () => {
  const adapter = new AionUpdateServiceAdapter(transport(async () => ({ kind: 'available', version: '0.1.2' })), 100);
  assert.deepEqual(await adapter.capabilities(), {
    kind: 'unavailable',
    reason: 'AION_UPDATE_SERVICE_RESPONSE_INVALID',
  });
});

test('preserves the legacy unavailable service response as an unavailable state', async () => {
  const adapter = new AionUpdateServiceAdapter(transport(async () => ({
    kind: 'unavailable',
    reason: 'SERVICE_UPDATE_AUTHORITY_UNAVAILABLE',
  })), 100);

  assert.deepEqual(await adapter.capabilities(), {
    kind: 'unavailable',
    reason: 'SERVICE_UPDATE_AUTHORITY_UNAVAILABLE',
  });
});

test('retries capability negotiation after the existing service transport reconnects', async () => {
  let connected = false;
  const service = transport(async () => {
    if (!connected) throw new Error('SERVICE_DISCONNECTED');
    return availableCapabilities();
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);

  assert.equal((await adapter.capabilities()).kind, 'unavailable');
  connected = true;
  assert.equal((await adapter.capabilities()).kind, 'available');
  assert.equal(service.calls.length, 2);
});

test('re-negotiates service capability after a transaction transport disconnects', async () => {
  let connected = true;
  let capabilityCalls = 0;
  const service = transport(async (request) => {
    if (request.command === 'update_capabilities') {
      capabilityCalls += 1;
      if (!connected) throw new Error('SERVICE_DISCONNECTED');
      return availableCapabilities();
    }
    if (!connected) throw new Error('SERVICE_DISCONNECTED');
    if (request.command === 'update_prepare') return preparedReply({ requestId: request.update.requestId });
    throw new Error('UNEXPECTED_SERVICE_COMMAND');
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);
  await adapter.prepare(prepareInput());
  assert.equal(capabilityCalls, 1);
  connected = false;
  await assert.rejects(adapter.status(transactionId), /SERVICE_DISCONNECTED|AION_UPDATE_SERVICE_UNAVAILABLE/);
  connected = true;
  await adapter.prepare({ ...prepareInput(), requestId: 'aion-test-reconnected' });
  assert.equal(capabilityCalls, 2);
});

test('fails closed when the production authority set is empty and does not submit prepare', async () => {
  const service = transport(async (request) => request.command === 'update_capabilities'
    ? unavailableCapabilities()
    : preparedReply());
  const adapter = new AionUpdateServiceAdapter(service, 100);

  await assert.rejects(adapter.prepare(prepareInput()), /AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED/);
  assert.deepEqual(service.calls.map((request) => request.command), ['update_capabilities']);
});

test('reports a bounded timeout as unavailable', async () => {
  const service = transport(() => new Promise(() => undefined));
  const adapter = new AionUpdateServiceAdapter(service, 100);

  assert.deepEqual(await adapter.capabilities(), { kind: 'unavailable', reason: 'AION_UPDATE_SERVICE_TIMEOUT' });
});

test('allows Service Prepare to finish within its existing long-running RPC deadline', async () => {
  assert.equal(AION_UPDATE_PREPARE_TIMEOUT_MS, 190_000);
  const gate = deferred();
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities()) : gate.promise);
  const adapter = new AionUpdateServiceAdapter(service, 100, 500);
  const preparing = adapter.prepare(prepareInput());
  await new Promise((resolve) => setTimeout(resolve, 125));
  gate.resolve(preparedReply());
  assert.equal((await preparing).kind, 'prepared');
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
});

test('does not resend Prepare when the service outcome is uncertain', async () => {
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : request.command === 'update_status' ? Promise.reject(new Error('UPDATE_REQUEST_IDENTITY_UNKNOWN')) : new Promise(() => undefined));
  const adapter = new AionUpdateServiceAdapter(service, 100, 100);

  await assert.rejects(adapter.prepare(prepareInput()), /AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN/);
  await assert.rejects(adapter.prepare(prepareInput()), /AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN/);
  assert.deepEqual(service.calls.find((request) => request.command === 'update_status')?.update,
    { requestId: 'aion-test-request-01' });
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
});

test('reconciles a timed-out Prepare by request identity without repeating Prepare', async () => {
  const service = transport((request) => {
    if (request.command === 'update_capabilities') return Promise.resolve(availableCapabilities());
    if (request.command === 'update_prepare') return new Promise(() => undefined);
    if (request.command === 'update_status') return Promise.resolve({
      kind: 'status', transactionId, requestId: 'aion-test-request-01', version: '0.1.2-beta.1', phase: 'INSTALLING',
      generation: '4', revision: '9', safeToStart: false, reason: null,
    });
    throw new Error(`Unexpected command ${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, 100, 100);

  await assert.rejects(adapter.prepare(prepareInput()), /AION_UPDATE_PREPARE_STATE_ADVANCED/);
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
  assert.equal(service.calls.filter((request) => request.command === 'update_status').length, 1);
  assert.deepEqual(service.calls.find((request) => request.command === 'update_status')?.update,
    { requestId: 'aion-test-request-01' });
  assert.equal((await adapter.reconcileRequest('aion-test-request-01')).transactionId, transactionId);
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
});

test('treats native transport loss during Prepare as uncertain and reconciles by request identity', async () => {
  const service = transport((request) => {
    if (request.command === 'update_capabilities') return Promise.resolve(availableCapabilities());
    if (request.command === 'update_prepare') return Promise.reject(new Error('NATIVE_SERVICE_RPC_FAILED'));
    if (request.command === 'update_status') return Promise.reject(new Error('UPDATE_REQUEST_IDENTITY_UNKNOWN'));
    throw new Error(`Unexpected command ${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);

  await assert.rejects(adapter.prepare(prepareInput()), /AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN/);
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
  assert.equal(service.calls.filter((request) => request.command === 'update_status').length, 1);
});

test('converts synchronous transport failure into unavailable authority', async () => {
  const adapter = new AionUpdateServiceAdapter({ requestUpdate() { throw new Error('transport stopped'); } }, 100);
  assert.deepEqual(await adapter.capabilities(), {
    kind: 'unavailable',
    reason: 'AION_UPDATE_SERVICE_UNAVAILABLE',
  });
});

test('prevents duplicate concurrent preparation after capability negotiation', async () => {
  const gate = deferred();
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : gate.promise);
  const adapter = new AionUpdateServiceAdapter(service, 1000);

  const first = adapter.prepare(prepareInput());
  const second = adapter.prepare(prepareInput());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
  gate.resolve(preparedReply());
  assert.deepEqual(await Promise.all([first, second]), [preparedReply(), preparedReply()]);
});

test('binds the prepared request to the exact V3 receipt, release identity and transaction', async () => {
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities()) : Promise.resolve(preparedReply()));
  const adapter = new AionUpdateServiceAdapter(service, 100);
  const prepared = await adapter.prepare(prepareInput());

  assert.equal(prepared.requestId, 'aion-test-request-01');
  assert.equal(prepared.authorizationProtocol, 3);
  assert.equal(prepared.receiptEnvelopeSha256, 'e'.repeat(64));
  assert.equal(prepared.transactionBindingSha256, '1'.repeat(64));
  await assert.rejects(adapter.execute(transactionId, otherDigest), /AION_UPDATE_TRANSACTION_BINDING_MISMATCH/);
});

test('does not execute a transaction without a prepared receipt binding', async () => {
  const service = transport(async () => availableCapabilities());
  const adapter = new AionUpdateServiceAdapter(service, 100);

  await assert.rejects(adapter.execute(transactionId, challenge), /AION_UPDATE_TRANSACTION_BINDING_MISSING/);
  await assert.rejects(adapter.abort(transactionId, challenge), /AION_UPDATE_TRANSACTION_BINDING_MISSING/);
  assert.equal(service.calls.length, 0);
});

test('rejects a service preparation response bound to a different request identity', async () => {
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities()) : Promise.resolve(preparedReply({ requestId: 'other-request' })));
  const adapter = new AionUpdateServiceAdapter(service, 100);

  await assert.rejects(adapter.prepare(prepareInput()), /AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN/);
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
  assert.equal(service.calls.filter((request) => request.command === 'update_status').length, 1);
});

test('rejects reuse of one request identity with different parameters', async () => {
  const gate = deferred();
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : gate.promise);
  const adapter = new AionUpdateServiceAdapter(service, 1000);
  const first = adapter.prepare(prepareInput());
  await new Promise((resolve) => setImmediate(resolve));

  await assert.rejects(adapter.prepare(prepareInput({ packageDirectory: path.resolve('different-package') })), /AION_UPDATE_DUPLICATE_REQUEST_CONFLICT/);
  gate.resolve(preparedReply());
  await first;
});

test('prevents duplicate execute and rejects a replay with a different challenge', async () => {
  const gate = deferred();
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : request.command === 'update_prepare' ? Promise.resolve(preparedReply()) : gate.promise);
  const adapter = new AionUpdateServiceAdapter(service, 1000);
  await adapter.prepare(prepareInput());
  const first = adapter.execute(transactionId, challenge);
  const second = adapter.execute(transactionId, challenge);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(service.calls.filter((request) => request.command === 'update_execute').length, 1);
  await assert.rejects(adapter.execute(transactionId, otherDigest), /AION_UPDATE_TRANSACTION_BINDING_MISMATCH/);
  gate.resolve({ kind: 'accepted', transactionId });
  assert.deepEqual(await Promise.all([first, second]), [
    { kind: 'accepted', transactionId },
    { kind: 'accepted', transactionId },
  ]);
});

test('prevents execute and abort from racing for one transaction identity', async () => {
  const gate = deferred();
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : request.command === 'update_prepare' ? Promise.resolve(preparedReply()) : gate.promise);
  const adapter = new AionUpdateServiceAdapter(service, 1000);
  await adapter.prepare(prepareInput());
  const abortResult = adapter.abort(transactionId, challenge).then(
    () => ({ kind: 'resolved' }),
    (error) => ({ kind: 'rejected', message: error.message }),
  );
  const executeResult = adapter.execute(transactionId, challenge).then(
    () => ({ kind: 'resolved' }),
    (error) => ({ kind: 'rejected', message: error.message }),
  );
  await new Promise((resolve) => setImmediate(resolve));

  const transactionCommands = service.calls.filter((request) => request.command === 'update_abort' || request.command === 'update_execute');
  assert.equal(transactionCommands.length, 1);
  if (transactionCommands[0].command === 'update_abort') {
    gate.resolve({ kind: 'aborted', transactionId });
    const results = await Promise.all([abortResult, executeResult]);
    assert.equal(results[0].kind, 'resolved');
    assert.deepEqual(results[1], { kind: 'rejected', message: 'AION_UPDATE_ABORT_ALREADY_REQUESTED' });
  } else {
    gate.resolve({ kind: 'accepted', transactionId });
    const results = await Promise.all([abortResult, executeResult]);
    assert.deepEqual(results[0], { kind: 'rejected', message: 'AION_UPDATE_EXECUTION_ALREADY_REQUESTED' });
    assert.equal(results[1].kind, 'resolved');
  }
});

test('reconciles an uncertain execute through the existing status command', async () => {
  const service = transport((request) => {
    if (request.command === 'update_capabilities') return Promise.resolve(availableCapabilities());
    if (request.command === 'update_prepare') return Promise.resolve(preparedReply());
    if (request.command === 'update_execute') return new Promise(() => undefined);
    if (request.command === 'update_status') return Promise.resolve({
      kind: 'status', transactionId, requestId: 'aion-test-request-01', version: '0.1.2-beta.1', phase: 'HEALTH_CHECKING',
      generation: '4', revision: '9', safeToStart: false, reason: null,
    });
    throw new Error(`Unexpected command ${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);
  await adapter.prepare(prepareInput());

  assert.deepEqual(await adapter.execute(transactionId, challenge), {
    kind: 'reconciled',
    status: {
      kind: 'status', transactionId, requestId: 'aion-test-request-01', version: '0.1.2-beta.1', phase: 'HEALTH_CHECKING',
      generation: '4', revision: '9', safeToStart: false, reason: null,
    },
  });
  assert.deepEqual(service.calls.map((request) => request.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_capabilities', 'update_status',
  ]);
});

test('rejects a stale status reply whose transaction identity differs from the timed-out execute', async () => {
  const service = transport((request) => {
    if (request.command === 'update_capabilities') return Promise.resolve(availableCapabilities());
    if (request.command === 'update_prepare') return Promise.resolve(preparedReply());
    if (request.command === 'update_execute') return new Promise(() => undefined);
    if (request.command === 'update_status') return Promise.resolve({
      kind: 'status', transactionId: '22222222-2222-4222-8222-222222222222', requestId: 'aion-test-request-01', version: '0.1.2-beta.1',
      phase: 'HEALTH_CHECKING', generation: '4', revision: '9', safeToStart: false, reason: null,
    });
    throw new Error(`Unexpected command ${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);
  await adapter.prepare(prepareInput());

  await assert.rejects(adapter.execute(transactionId, challenge), /AION_UPDATE_EXECUTION_OUTCOME_UNCERTAIN/);
  assert.deepEqual(service.calls.map((request) => request.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_capabilities', 'update_status',
  ]);
});

test('reconciles uncertain Execute after reconnect through Status without repeating Execute', async () => {
  let connected = true;
  const service = transport((request) => {
    if (request.command === 'update_capabilities') {
      if (!connected) throw new Error('SERVICE_DISCONNECTED');
      return Promise.resolve(availableCapabilities());
    }
    if (request.command === 'update_prepare') return Promise.resolve(preparedReply());
    if (request.command === 'update_execute') {
      connected = false;
      return new Promise(() => undefined);
    }
    if (request.command === 'update_status') return Promise.resolve({
      kind: 'status', transactionId, requestId: 'aion-test-request-01', version: '0.1.2-beta.1', phase: 'INSTALLING',
      generation: '4', revision: '10', safeToStart: false, reason: null,
    });
    throw new Error(`Unexpected command ${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);
  await adapter.prepare(prepareInput());
  await assert.rejects(adapter.execute(transactionId, challenge), /AION_UPDATE_EXECUTION_OUTCOME_UNCERTAIN/);
  connected = true;

  const result = await adapter.execute(transactionId, challenge);
  assert.equal(result.kind, 'reconciled');
  assert.equal(result.status.phase, 'INSTALLING');
  assert.equal(service.calls.filter((request) => request.command === 'update_execute').length, 1);
  assert.equal(service.calls.filter((request) => request.command === 'update_status').length, 1);
  assert.deepEqual(service.calls.find((request) => request.command === 'update_execute')?.update,
    { transactionId, requestId: 'aion-test-request-01', challenge });
  assert.deepEqual(service.calls.find((request) => request.command === 'update_status')?.update,
    { transactionId, requestId: 'aion-test-request-01' });
  assert.deepEqual(service.calls.map((request) => request.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_capabilities',
    'update_capabilities', 'update_status',
  ]);
});

test('rejects request-identity mismatch during Status reconciliation', async () => {
  const service = transport((request) => {
    if (request.command === 'update_capabilities') return Promise.resolve(availableCapabilities());
    if (request.command === 'update_prepare') return Promise.resolve(preparedReply());
    if (request.command === 'update_status') return Promise.resolve({
      kind: 'status', transactionId, requestId: 'different-request', version: '0.1.2-beta.1', phase: 'INSTALLING',
      generation: '4', revision: '9', safeToStart: false, reason: null,
    });
    throw new Error(`Unexpected command ${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, 100);
  await adapter.prepare(prepareInput());
  await assert.rejects(adapter.status(transactionId), /AION_UPDATE_SERVICE_RESPONSE_INVALID/);
});

test('validates malformed prepared transaction response before returning it', async () => {
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : Promise.resolve(preparedReply({ artifactSha256: 'bad' })));
  const adapter = new AionUpdateServiceAdapter(service, 100);

  await assert.rejects(adapter.prepare(prepareInput()), /AION_UPDATE_REQUEST_OUTCOME_UNCERTAIN/);
  assert.equal(service.calls.filter((request) => request.command === 'update_prepare').length, 1);
  assert.equal(service.calls.filter((request) => request.command === 'update_status').length, 1);
});

test('deduplicates health acceptance by transaction and payload', async () => {
  const gate = deferred();
  const input = {
    transactionId,
    challenge,
    version: '0.1.2-beta.1',
    dataGenerationId: transactionId,
    tunnelConnected: false,
    profileDigest: digest,
    migrationReady: true,
    runtimeReady: true,
  };
  const service = transport((request) => request.command === 'update_capabilities'
    ? Promise.resolve(availableCapabilities())
    : gate.promise);
  const adapter = new AionUpdateServiceAdapter(service, 1000);
  const first = adapter.health(input);
  const second = adapter.health(input);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(service.calls.filter((request) => request.command === 'update_health').length, 1);
  await assert.rejects(adapter.health({ ...input, runtimeReady: false }), /AION_UPDATE_DUPLICATE_REQUEST_CONFLICT/);
  gate.resolve({ kind: 'healthy', transactionId });
  await Promise.all([first, second]);
});

