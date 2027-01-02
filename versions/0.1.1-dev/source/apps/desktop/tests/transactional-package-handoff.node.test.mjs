/* global Buffer, URL */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  AionUpdateServiceAdapter,
  AionWindowsUpdateTransactionBridge,
} from '../../../packages/process/src/windows-update-service-adapter.ts';
import { runAionWindowsTransactionalHandoff } from '../../../packages/process/src/windows-update-package.ts';

const release = {
  repository: 'kobv99/AION-MCP-Gateway',
  tag: 'v0.1.2-beta.1',
  version: '0.1.2-beta.1',
  sourceCommit: 'a'.repeat(40),
};
const transactionId = '11111111-1111-4111-8111-111111111111';
const challenge = 'c'.repeat(64);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const domain = Buffer.from('aion-mcp-gateway.release-authorization.v3\0', 'ascii');

function signedReceipt(artifactBytes, overrides = {}) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' });
  const keyId = 'candidate-test-only';
  const payload = {
    protocol: 'aion-mcp-gateway.release-authorization.v3',
    repository: 'https://github.com/kobv99/AION-MCP-Gateway',
    release: { releaseId: 'aion-0.1.2-beta.1', tag: release.tag, version: release.version, sequence: '2' },
    sourceCommit: release.sourceCommit,
    artifact: {
      name: `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`,
      sha256: digest(artifactBytes),
      sizeBytes: String(artifactBytes.length),
    },
    workerProtocol: 1,
    serviceProtocol: 3,
    clientCompatibility: {
      minimumClientVersion: '0.1.1-0', maximumClientVersion: '0.2.0', minimumWorkerProtocol: 1,
      maximumWorkerProtocol: 1, minimumServiceProtocol: 3, maximumServiceProtocol: 3, authorizationProtocol: 3,
    },
    migrationCompatibility: {
      fromAuthorizationProtocol: 2, toAuthorizationProtocol: 3, fromWorkerProtocol: 1, toWorkerProtocol: 1,
      fromServiceProtocol: 3, toServiceProtocol: 3, fromDataSchema: 1, toDataSchema: 2,
      contractSha256: 'b'.repeat(64), strategy: 'manual-bootstrap',
    },
    signingKeyIdentity: {
      keyId, algorithm: 'ecdsa-p256-sha256-p1363', spkiSha256: digest(publicKey),
    },
    issuedAt: '1798011826',
    expiresAt: '1798012826',
    ...overrides,
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = sign('sha256', Buffer.concat([domain, payloadBytes]), {
    key: keys.privateKey, dsaEncoding: 'ieee-p1363',
  });
  const envelope = Buffer.from(JSON.stringify({ protocol: 3, keyId,
    payload: payloadBytes.toString('base64'), signature: signature.toString('base64') }), 'utf8');
  return { envelope, payload, publicKey: keys.publicKey, publicKeySpki: publicKey, keyId };
}

function workerCapability() {
  return {
    kind: 'available', platform: 'win32', architecture: 'x64', authorityEnrollment: 'verified',
    packageAuthentication: 'verified', consentBinding: 'version-and-predecessor', applicationDataActivation: 'atomic',
    independentHealthCheck: 'verified', rollback: 'verified', tunnelRestoration: 'verified',
    silentInstall: true, automaticRelaunch: true,
  };
}

function workerVerified(value) {
  return value?.kind === 'available' && value.platform === 'win32' && value.architecture === 'x64'
    && value.authorityEnrollment === 'verified' && value.packageAuthentication === 'verified'
    && value.consentBinding === 'version-and-predecessor' && value.applicationDataActivation === 'atomic'
    && value.independentHealthCheck === 'verified' && value.rollback === 'verified'
    && value.tunnelRestoration === 'verified' && value.silentInstall === true && value.automaticRelaunch === true;
}

function availableCapabilities(overrides = {}) {
  return {
    kind: 'available', version: release.version, installationId: 'd'.repeat(64), releaseIdentity: 'e'.repeat(64),
    workerProtocol: 1, serviceProtocol: 3, authorizationProtocol: 3,
    schemaSupported: true, receiptVerified: true, authorityTrusted: true, transactionAdmitted: true,
    executionAvailable: true, operationallyQualified: true, ...overrides,
  };
}

function preparedReply(requestId, receipt) {
  return {
    kind: 'prepared', transactionId, requestId, version: release.version,
    artifactSha256: receipt.payload.artifact.sha256, previousReleaseIdentity: 'e'.repeat(64),
    receiptEnvelopeSha256: digest(receipt.envelope), releaseIdentitySha256: 'f'.repeat(64),
    transactionBindingSha256: '1'.repeat(64), sourceCommit: release.sourceCommit, workerProtocol: 1,
    serviceProtocol: 3, migrationContractSha256: receipt.payload.migrationCompatibility.contractSha256,
    authorizationProtocol: 3, challenge, generation: '4', revision: '8',
  };
}

function statusReply(phase = 'committed') {
  return { kind: 'status', transactionId, requestId: 'aion-handoff-request-01', version: release.version, phase,
    generation: '4', revision: '9', safeToStart: phase === 'committed', reason: null };
}

function serviceCapabilityUnavailable() {
  return {
    kind: 'unavailable', reason: 'AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED',
    workerProtocol: 1, serviceProtocol: 3, authorizationProtocol: 3,
    schemaSupported: true, receiptVerified: false, authorityTrusted: false, transactionAdmitted: false,
    executionAvailable: false, operationallyQualified: false,
  };
}

function serviceTransport(handler) {
  const calls = [];
  return { calls, requestUpdate(request) { calls.push(request); return handler(request, calls.length); } };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aion-v3-handoff-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const inputDirectory = join(root, 'release-source');
  const stagingRootPath = join(root, 'stage');
  const stagingRoot = process.platform === 'win32' ? stagingRootPath.toUpperCase() : stagingRootPath;
  await mkdir(inputDirectory);
  await mkdir(stagingRoot);
  const artifactBytes = Buffer.from('synthetic transactional ZIP payload bytes', 'utf8');
  const artifactName = `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`;
  const artifactPath = join(inputDirectory, artifactName);
  await writeFile(artifactPath, artifactBytes, { flag: 'wx' });
  const receipt = signedReceipt(artifactBytes, options.receiptOverrides);
  const serviceCalls = [];
  let executeCount = 0;
  let statusCount = 0;
  let tampered = false;
  const service = serviceTransport(async (request) => {
    if (request.command === 'update_capabilities') {
      if (options.tamperBeforePrepare && !tampered) {
        const directories = await readdir(stagingRoot);
        const packageDirectory = join(stagingRoot, directories[0]);
        await writeFile(join(packageDirectory, artifactName), Buffer.from('replaced after staging verification'));
        tampered = true;
      }
      return options.unavailable ? serviceCapabilityUnavailable() : availableCapabilities();
    }
    if (request.command === 'update_prepare') {
      const names = (await readdir(request.update.packageDirectory)).sort();
      assert.deepEqual(names, [artifactName, 'AION-RELEASE-V3.json'].sort());
      const stagedEnvelope = await readFile(join(request.update.packageDirectory, 'AION-RELEASE-V3.json'));
      const stagedArtifact = await readFile(join(request.update.packageDirectory, artifactName));
      const parsed = JSON.parse(stagedEnvelope.toString('utf8'));
      const payloadBytes = Buffer.from(parsed.payload, 'base64');
      const signatureBytes = Buffer.from(parsed.signature, 'base64');
      const publicKeyObject = options.receiptPublicKey;
      if (!publicKeyObject || !verify('sha256', Buffer.concat([domain, payloadBytes]), {
        key: publicKeyObject, dsaEncoding: 'ieee-p1363',
      }, signatureBytes)) throw new Error('AION_RELEASE_SIGNATURE_INVALID');
      const payload = JSON.parse(payloadBytes.toString('utf8'));
      if (payload.repository !== 'https://github.com/kobv99/AION-MCP-Gateway'
        || payload.release.version !== release.version || payload.sourceCommit !== release.sourceCommit
        || payload.artifact.name !== artifactName || payload.artifact.sha256 !== digest(stagedArtifact)
        || Number(payload.artifact.sizeBytes) !== stagedArtifact.length) throw new Error('AION_UPDATE_PACKAGE_BINDING_INVALID');
      const prepared = preparedReply(request.update.requestId, { envelope: stagedEnvelope, payload });
      serviceCalls.push('prepare-admitted-synthetic-receipt');
      return prepared;
    }
    if (request.command === 'update_execute') {
      executeCount += 1;
      if (options.executeLost) return new Promise(() => undefined);
      return { kind: 'accepted', transactionId };
    }
    if (request.command === 'update_status') {
      statusCount += 1;
      return statusReply(options.statusPhase ?? 'committed');
    }
    throw new Error(`UNEXPECTED_SERVICE_COMMAND_${request.command}`);
  });
  const adapter = new AionUpdateServiceAdapter(service, options.timeoutMs ?? 100);
  const bridge = new AionWindowsUpdateTransactionBridge(async () => workerCapability(), workerVerified, adapter);
  const request = {
    release,
    receiptEnvelope: receipt.envelope,
    artifactPath,
    stagingRoot,
    bridge,
    requestId: 'aion-handoff-request-01',
    tunnel: { enabled: false, wasConnected: false, profileDigest: '2'.repeat(64) },
  };
  return { request, service, serviceCalls, receipt, artifactPath, artifactBytes, executeCount: () => executeCount,
    statusCount: () => statusCount, setReceiptPublicKey: (key) => { options.receiptPublicKey = key; } };
}

test('stages an exact V3 receipt plus existing transactional ZIP and drives the synthetic Service protocol', async (t) => {
  const f = await fixture(t);
  f.setReceiptPublicKey(f.receipt.publicKey);
  const result = await runAionWindowsTransactionalHandoff(f.request);
  assert.equal(result.kind, 'accepted');
  assert.equal(result.status.phase, 'committed');
  assert.equal(result.stagedPackage.artifactName, `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`);
  assert.equal(result.stagedPackage.receiptEnvelopeSha256, digest(f.receipt.envelope));
  assert.equal(result.prepared.transactionBindingSha256, '1'.repeat(64));
  assert.equal(result.legacyInstallerInvoked, false);
  assert.equal(f.executeCount(), 1);
  assert.equal(f.statusCount(), 1);
  assert.deepEqual(f.service.calls.map((call) => call.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_status',
  ]);
});

test('rejects a junctioned staging root before contacting the Service', async (t) => {
  const f = await fixture(t);
  const junction = join(dirname(f.request.stagingRoot), 'stage-junction');
  await symlink(f.request.stagingRoot, junction, process.platform === 'win32' ? 'junction' : 'dir');
  f.request.stagingRoot = junction;
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_UPDATE_PACKAGE_REPARSE_POINT/);
  assert.deepEqual(f.service.calls, []);
});

test('keeps the service unavailable path separate from the Electron installer', async (t) => {
  const f = await fixture(t, { unavailable: true });
  const result = await runAionWindowsTransactionalHandoff(f.request);
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.capability.reason, 'AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED');
  assert.equal(result.legacyInstallerInvoked, false);
  assert.equal(f.executeCount(), 0);
  assert.deepEqual(f.service.calls.map((call) => call.command), ['update_capabilities']);
});

test('reconciles a lost Execute response with Status without sending Execute twice', async (t) => {
  const f = await fixture(t, { executeLost: true, timeoutMs: 100, statusPhase: 'installing' });
  f.setReceiptPublicKey(f.receipt.publicKey);
  const result = await runAionWindowsTransactionalHandoff(f.request);
  assert.equal(result.kind, 'reconciled');
  assert.equal(result.status.phase, 'installing');
  assert.equal(f.executeCount(), 1);
  assert.equal(f.statusCount(), 1);
  assert.equal(f.service.calls.filter((call) => call.command === 'update_execute').length, 1);
});

test('rejects an NSIS installer receipt because the Service requires its existing ZIP payload format', async (t) => {
  const f = await fixture(t, { receiptOverrides: { artifact: {
    name: `AION-MCP-Gateway-Setup-${release.version}.exe`, sha256: '3'.repeat(64), sizeBytes: '10',
  } } });
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_UPDATE_TRANSACTIONAL_PACKAGE_REQUIRED/);
  assert.deepEqual(f.service.calls, []);
});

test('rejects a modified source artifact before Service Prepare', async (t) => {
  const f = await fixture(t);
  await writeFile(f.artifactPath, Buffer.from('substituted artifact bytes'));
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_UPDATE_PACKAGE_FILE_UNSAFE|AION_UPDATE_PACKAGE_ARTIFACT_MISMATCH/);
  assert.deepEqual(f.service.calls, []);
});

test('rechecks package bytes after staging before Service Prepare', async (t) => {
  const f = await fixture(t, { tamperBeforePrepare: true });
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_UPDATE_PACKAGE_FILE_UNSAFE|AION_UPDATE_PACKAGE_ARTIFACT_MISMATCH/);
  assert.deepEqual(f.service.calls.map((call) => call.command), ['update_capabilities']);
});

test('rejects a V3 Receipt bound to a different repository before Service Prepare', async (t) => {
  const f = await fixture(t, { receiptOverrides: { repository: 'https://github.com/engasnm111/lnwjud' } });
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_UPDATE_RECEIPT_REPOSITORY_MISMATCH/);
  assert.deepEqual(f.service.calls, []);
});

test('fails closed on malformed V3 signature at synthetic Service admission and never executes', async (t) => {
  const f = await fixture(t);
  const bad = Buffer.from(f.receipt.envelope);
  const envelope = JSON.parse(bad.toString('utf8'));
  const signature = Buffer.from(envelope.signature, 'base64');
  signature[0] ^= 1;
  envelope.signature = signature.toString('base64');
  f.request.receiptEnvelope = Buffer.from(JSON.stringify(envelope));
  f.setReceiptPublicKey(f.receipt.publicKey);
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_RELEASE_SIGNATURE_INVALID/);
  assert.equal(f.executeCount(), 0);
});

test('rejects a mismatched Service transaction binding before Execute', async (t) => {
  const f = await fixture(t);
  f.setReceiptPublicKey(f.receipt.publicKey);
  const originalHandler = f.service.requestUpdate;
  f.service.requestUpdate = (request) => {
    if (request.command === 'update_prepare') {
      return originalHandler(request).then((prepared) => ({ ...prepared, artifactSha256: '0'.repeat(64) }));
    }
    return originalHandler(request);
  };
  await assert.rejects(runAionWindowsTransactionalHandoff(f.request), /AION_UPDATE_SERVICE_PACKAGE_BINDING_MISMATCH/);
  assert.equal(f.executeCount(), 0);
});

test('Windows NSIS install event routes through the gated transactional handoff and refuses Electron fallback', async () => {
  const source = await readFile(new URL('../src/main/main.ts', import.meta.url), 'utf8');
  assert.match(source, /AION_UPDATE_TRANSACTIONAL_HANDOFF_UNAVAILABLE/);
  assert.match(source, /runAionVerifiedTransactionalReleaseHandoff/);
  assert.match(source, /AION_DESKTOP_TRANSACTION_EXECUTION_GATE_ENABLED/);
  assert.match(source, /aion-transactional:/);
  assert.match(source, /AION_UPDATE_TUNNEL_BINDING_UNAVAILABLE/);
  assert.doesNotMatch(source, /installWindowsUpdate\(autoUpdater\)/);
  const transactionalInstall = source.slice(source.indexOf('async function installDownloadedUpdate('));
  assert.match(transactionalInstall, /result\.handoff\.status\.phase !== 'committed'/);
  assert.match(transactionalInstall, /app\.relaunch\(\)/);
});
