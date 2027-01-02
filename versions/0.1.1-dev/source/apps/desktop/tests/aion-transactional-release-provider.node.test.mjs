/* global Buffer, ReadableStream, Response */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AionUpdateServiceAdapter, AionWindowsUpdateTransactionBridge } from '../../../packages/process/src/windows-update-service-adapter.ts';
import {
  fetchAionTransactionalReleasePackage,
  runAionVerifiedTransactionalReleaseHandoff,
} from '../src/main/aion-transactional-release-provider.ts';

const release = {
  protocol: 'aion-mcp-gateway.update-release.v1',
  repository: 'kobv99/AION-MCP-Gateway',
  tag: 'v0.1.2-beta.1',
  version: '0.1.2-beta.1',
  sourceCommit: 'a'.repeat(40),
  platform: 'win32',
  architecture: 'x64',
  distribution: 'windows-nsis',
  issuedAt: '1798011826',
  expiresAt: '1798012826',
  artifact: { name: 'AION-MCP-Gateway-Setup-0.1.2-beta.1.exe', sha256: '1'.repeat(64), sizeBytes: 10 },
};
const repository = 'kobv99/AION-MCP-Gateway';
const signatureDomain = Buffer.from('aion-mcp-gateway.release-authorization.v3\0', 'ascii');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function makeReceipt(artifactBytes, repositoryIdentity = `https://github.com/${repository}`, overrides = {}) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKeySpki = keys.publicKey.export({ format: 'der', type: 'spki' });
  const keyId = 'candidate-test-only';
  const payload = {
    protocol: 'aion-mcp-gateway.release-authorization.v3',
    repository: repositoryIdentity,
    release: { releaseId: `aion-${release.version}`, tag: release.tag, version: release.version, sequence: '2' },
    sourceCommit: release.sourceCommit,
    artifact: {
      name: `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`,
      sha256: sha256(artifactBytes),
      sizeBytes: String(artifactBytes.length),
      ...overrides.artifact,
    },
    workerProtocol: overrides.workerProtocol ?? 1,
    serviceProtocol: overrides.serviceProtocol ?? 3,
    clientCompatibility: {
      minimumClientVersion: '0.1.1-0', maximumClientVersion: '0.2.0', minimumWorkerProtocol: 1,
      maximumWorkerProtocol: 1, minimumServiceProtocol: 3, maximumServiceProtocol: 3, authorizationProtocol: 3,
      ...overrides.clientCompatibility,
    },
    migrationCompatibility: {
      fromAuthorizationProtocol: 2, toAuthorizationProtocol: 3, fromWorkerProtocol: 1, toWorkerProtocol: 1,
      fromServiceProtocol: 3, toServiceProtocol: 3, fromDataSchema: 1, toDataSchema: 2,
      contractSha256: 'b'.repeat(64), strategy: 'manual-bootstrap',
    },
    signingKeyIdentity: { keyId, algorithm: 'ecdsa-p256-sha256-p1363', spkiSha256: sha256(publicKeySpki) },
    issuedAt: '1798011826',
    expiresAt: '1798012826',
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload));
  const signature = sign('sha256', Buffer.concat([signatureDomain, payloadBytes]), {
    key: keys.privateKey, dsaEncoding: 'ieee-p1363',
  });
  return {
    envelope: Buffer.from(JSON.stringify({ protocol: 3, keyId,
      payload: payloadBytes.toString('base64'), signature: signature.toString('base64') })),
    publicKey: keys.publicKey,
  };
}

function response(body, url = '') {
  const value = new Response(body);
  Object.defineProperty(value, 'url', { value: url });
  return value;
}

function makeGithubFixture(receipt, artifactBytes, overrides = {}) {
  const receiptName = 'AION-RELEASE-V3.json';
  const artifactName = `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`;
  const receiptUrl = `https://api.github.com/repos/${repository}/releases/assets/101`;
  const artifactUrl = `https://api.github.com/repos/${repository}/releases/assets/102`;
  const receiptBrowserUrl = `https://github.com/${repository}/releases/download/${release.tag}/${receiptName}`;
  const artifactBrowserUrl = `https://github.com/${repository}/releases/download/${release.tag}/${artifactName}`;
  const receiptCdnUrl = `https://release-assets.githubusercontent.com/fixture/${receiptName}`;
  const artifactCdnUrl = `https://objects.githubusercontent.com/fixture/${artifactName}`;
  const assets = [
    { name: receiptName, id: 101, size: receipt.envelope.length, url: receiptUrl, browser_download_url: receiptBrowserUrl },
    { name: artifactName, id: 102, size: artifactBytes.length, url: artifactUrl, browser_download_url: artifactBrowserUrl },
    { name: `AION-MCP-Gateway-Setup-${release.version}.exe`, id: 103, size: 100, url: `https://api.github.com/repos/${repository}/releases/assets/103`, browser_download_url: `https://github.com/${repository}/releases/download/${release.tag}/AION-MCP-Gateway-Setup-${release.version}.exe` },
  ];
  const metadata = {
    tag_name: release.tag,
    draft: false,
    prerelease: true,
    assets: overrides.assets ?? assets,
  };
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, init });
    if (url === `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(release.tag)}`) {
      return response(JSON.stringify(metadata), url);
    }
    if (url === receiptUrl) return new Response(null, { status: 302, headers: { location: receiptCdnUrl } });
    if (url === artifactUrl) return new Response(null, { status: 302, headers: { location: artifactCdnUrl } });
    if (url === receiptCdnUrl) return response(receipt.envelope, url);
    if (url === artifactCdnUrl) return response(overrides.downloadedArtifact ?? artifactBytes, url);
    throw new Error(`UNEXPECTED_GITHUB_URL:${url}`);
  };
  return { fetcher, requests, receiptUrl, artifactUrl, receiptCdnUrl, artifactCdnUrl };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aion-transactional-provider-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const downloadRootPath = join(root, 'download');
  const downloadRoot = process.platform === 'win32' ? downloadRootPath.toUpperCase() : downloadRootPath;
  const stagingRoot = join(root, 'stage');
  await mkdir(downloadRoot);
  await mkdir(stagingRoot);
  const artifactBytes = Buffer.from('synthetic-service-compatible-update-zip');
  const receipt = makeReceipt(artifactBytes, options.receiptRepository, options.receiptOverrides);
  const github = makeGithubFixture(receipt, artifactBytes, options.githubOverrides);
  return { root, downloadRoot, stagingRoot, artifactBytes, receipt, github };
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

function makeSyntheticBridge(receiptPublicKey, options = {}) {
  const serviceCalls = [];
  let executeCount = 0;
  let statusCount = 0;
  const service = {
    requestUpdate: async (request) => {
      serviceCalls.push(request);
      if (request.command === 'update_capabilities') {
        return {
          kind: 'available', version: release.version, installationId: 'd'.repeat(64), releaseIdentity: 'e'.repeat(64),
          workerProtocol: 1, serviceProtocol: 3, authorizationProtocol: 3,
          schemaSupported: true, receiptVerified: true, authorityTrusted: true, transactionAdmitted: true,
          executionAvailable: true, operationallyQualified: true,
        };
      }
      if (request.command === 'update_prepare') {
        const names = (await readdir(request.update.packageDirectory)).sort();
        const artifactName = `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`;
        assert.deepEqual(names, [artifactName, 'AION-RELEASE-V3.json'].sort());
        const envelope = await readFile(join(request.update.packageDirectory, 'AION-RELEASE-V3.json'));
        const artifact = await readFile(join(request.update.packageDirectory, artifactName));
        const parsed = JSON.parse(envelope.toString('utf8'));
        const payloadBytes = Buffer.from(parsed.payload, 'base64');
        const signature = Buffer.from(parsed.signature, 'base64');
        if (!verify('sha256', Buffer.concat([signatureDomain, payloadBytes]), {
          key: receiptPublicKey, dsaEncoding: 'ieee-p1363',
        }, signature)) throw new Error('AION_RELEASE_SIGNATURE_INVALID');
        const payload = JSON.parse(payloadBytes.toString('utf8'));
        if (payload.workerProtocol !== 1 || payload.serviceProtocol !== 3
          || payload.clientCompatibility.authorizationProtocol !== 3
          || payload.clientCompatibility.minimumWorkerProtocol > 1 || payload.clientCompatibility.maximumWorkerProtocol < 1
          || payload.clientCompatibility.minimumServiceProtocol > 3 || payload.clientCompatibility.maximumServiceProtocol < 3
          || payload.clientCompatibility.minimumClientVersion > release.version
          || payload.clientCompatibility.maximumClientVersion < release.version) {
          throw new Error(payload.workerProtocol !== 1 || payload.serviceProtocol !== 3
            ? 'AION_RELEASE_PROTOCOL_MISMATCH' : 'AION_RELEASE_CLIENT_COMPATIBILITY_UNSUPPORTED');
        }
        assert.equal(payload.repository, `https://github.com/${repository}`);
        assert.equal(payload.sourceCommit, release.sourceCommit);
        assert.equal(payload.artifact.sha256, sha256(artifact));
        assert.equal(Number(payload.artifact.sizeBytes), artifact.length);
        return {
          kind: 'prepared', transactionId: '11111111-1111-4111-8111-111111111111', requestId: request.update.requestId,
          version: release.version, artifactSha256: payload.artifact.sha256, previousReleaseIdentity: 'e'.repeat(64),
          receiptEnvelopeSha256: sha256(envelope), releaseIdentitySha256: 'f'.repeat(64),
          transactionBindingSha256: '1'.repeat(64), sourceCommit: release.sourceCommit, workerProtocol: 1,
          serviceProtocol: 3, migrationContractSha256: payload.migrationCompatibility.contractSha256,
          authorizationProtocol: 3, challenge: 'c'.repeat(64), generation: '4', revision: '8',
        };
      }
      if (request.command === 'update_execute') {
        executeCount += 1;
        if (options.executeLost) return new Promise(() => undefined);
        return { kind: 'accepted', transactionId: '11111111-1111-4111-8111-111111111111' };
      }
      if (request.command === 'update_status') {
        statusCount += 1;
        return { kind: 'status', transactionId: '11111111-1111-4111-8111-111111111111',
          requestId: request.update.requestId, version: release.version,
          phase: 'committed', generation: '4', revision: '9', safeToStart: true, reason: null };
      }
      throw new Error(`UNEXPECTED_SERVICE_COMMAND:${request.command}`);
    },
  };
  const adapter = new AionUpdateServiceAdapter(service, 100);
  const bridge = new AionWindowsUpdateTransactionBridge(async () => workerCapability(), workerVerified, adapter);
  return { bridge, serviceCalls, executeCount: () => executeCount, statusCount: () => statusCount };
}

test('provider downloads exact V3 receipt and ZIP through validated GitHub redirects', async (t) => {
  const f = await fixture(t);
  const result = await fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher);
  t.after(async () => rm(result.downloadDirectory, { recursive: true, force: true }));
  assert.equal(result.receiptIdentity.signatureVerified, false);
  assert.equal(result.receiptIdentity.sourceCommit, release.sourceCommit);
  assert.equal((await readFile(result.artifactPath)).toString(), f.artifactBytes.toString());
  assert.deepEqual(f.github.requests.map((request) => request.url), [
    `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(release.tag)}`,
    f.github.receiptUrl, f.github.receiptCdnUrl, f.github.artifactUrl, f.github.artifactCdnUrl,
  ]);
  assert.ok(f.github.requests.slice(1).every((request) => request.init.redirect === 'manual'));
});

test('provider rejects a junctioned download root before contacting GitHub', async (t) => {
  const f = await fixture(t);
  const junction = join(f.root, 'download-junction');
  await symlink(f.downloadRoot, junction, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(fetchAionTransactionalReleasePackage(release, junction, f.github.fetcher),
    /AION_UPDATE_RELEASE_DOWNLOAD_ROOT_INVALID/);
  assert.equal(f.github.requests.length, 0);
});

test('provider refuses NSIS-only and incomplete release asset sets before downloading', async (t) => {
  const f = await fixture(t, { githubOverrides: { assets: [
    { name: `AION-MCP-Gateway-Setup-${release.version}.exe`, id: 103, size: 100,
      url: `https://api.github.com/repos/${repository}/releases/assets/103`,
      browser_download_url: `https://github.com/${repository}/releases/download/${release.tag}/AION-MCP-Gateway-Setup-${release.version}.exe` },
  ] } });
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher),
    /AION_UPDATE_TRANSACTIONAL_RELEASE_PAIR_REQUIRED/);
  assert.equal(f.github.requests.length, 1);
});

test('provider refuses wrong repository identity in the V3 receipt before downloading the ZIP', async (t) => {
  const f = await fixture(t, { receiptRepository: 'https://github.com/engasnm111/lnwjud' });
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher),
    /AION_UPDATE_RECEIPT_REPOSITORY_MISMATCH/);
  assert.equal(f.github.requests.some((request) => request.url === f.github.artifactUrl), false);
});

test('provider verifies ZIP size and SHA-256 from the untrusted receipt before handoff', async (t) => {
  const f = await fixture(t, { githubOverrides: { downloadedArtifact: Buffer.from('substituted ZIP') } });
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher),
    /AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH|AION_UPDATE_RELEASE_ARTIFACT_DIGEST_MISMATCH/);
});

test('provider cleans the partial ZIP after an interrupted artifact download', async (t) => {
  const f = await fixture(t);
  const fetcher = async (url, init) => {
    if (url !== f.github.artifactCdnUrl) return f.github.fetcher(url, init);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('partial ZIP bytes'));
        controller.error(new Error('synthetic connection reset'));
      },
    });
    return response(body, url);
  };
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, fetcher), /synthetic connection reset/);
  assert.deepEqual(await readdir(f.downloadRoot), []);
});

test('provider rejects a V3 receipt with the wrong ZIP artifact name', async (t) => {
  const f = await fixture(t, { receiptOverrides: { artifact: { name: `AION-MCP-Gateway-Setup-${release.version}.exe` } } });
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher),
    /AION_UPDATE_TRANSACTIONAL_PACKAGE_REQUIRED/);
  assert.equal(f.github.requests.some((request) => request.url === f.github.artifactUrl), false);
});

test('provider rejects a V3 receipt whose declared ZIP size differs from the GitHub asset size', async (t) => {
  const f = await fixture(t, { receiptOverrides: { artifact: { sizeBytes: String(fixtureArtifactSize() + 1) } } });
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher),
    /AION_UPDATE_RELEASE_RECEIPT_ASSET_MISMATCH/);
  assert.equal(f.github.requests.some((request) => request.url === f.github.artifactUrl), false);
});

test('provider rejects V3 protocol mismatch before requesting the ZIP', async (t) => {
  const f = await fixture(t, { receiptOverrides: { serviceProtocol: 2 } });
  await assert.rejects(fetchAionTransactionalReleasePackage(release, f.downloadRoot, f.github.fetcher),
    /AION_UPDATE_PROTOCOL_MISMATCH/);
  assert.equal(f.github.requests.some((request) => request.url === f.github.artifactUrl), false);
});

test('Service synthetic admission rejects an incompatible client before Execute', async (t) => {
  const f = await fixture(t, { receiptOverrides: { clientCompatibility: { minimumClientVersion: '9.0.0' } } });
  const synthetic = makeSyntheticBridge(f.receipt.publicKey);
  await assert.rejects(runAionVerifiedTransactionalReleaseHandoff({
    verifiedRelease: release,
    downloadRoot: f.downloadRoot,
    stagingRoot: f.stagingRoot,
    bridge: synthetic.bridge,
    requestId: 'aion-provider-e2e-client-mismatch',
    tunnel: { enabled: false, wasConnected: false, profileDigest: '2'.repeat(64) },
    fetcher: f.github.fetcher,
  }), /AION_RELEASE_CLIENT_COMPATIBILITY_UNSUPPORTED/);
  assert.equal(synthetic.executeCount(), 0);
});

test('provider-to-staging-to-Service synthetic transaction admits signed receipt and executes once', async (t) => {
  const f = await fixture(t);
  const synthetic = makeSyntheticBridge(f.receipt.publicKey);
  const result = await runAionVerifiedTransactionalReleaseHandoff({
    verifiedRelease: release,
    downloadRoot: f.downloadRoot,
    stagingRoot: f.stagingRoot,
    bridge: synthetic.bridge,
    requestId: 'aion-provider-e2e-01',
    tunnel: { enabled: false, wasConnected: false, profileDigest: '2'.repeat(64) },
    fetcher: f.github.fetcher,
  });
  assert.equal(result.handoff.kind, 'accepted');
  assert.equal(result.handoff.status.phase, 'committed');
  assert.equal(result.legacyInstallerInvoked, false);
  assert.equal(synthetic.executeCount(), 1);
  assert.equal(synthetic.statusCount(), 1);
  assert.deepEqual(synthetic.serviceCalls.map((call) => call.command), [
    'update_capabilities', 'update_prepare', 'update_execute', 'update_status',
  ]);
  assert.deepEqual(await readdir(f.downloadRoot), []);
});

test('provider-to-Service lost Execute response reconciles status without retrying Execute', async (t) => {
  const f = await fixture(t);
  const synthetic = makeSyntheticBridge(f.receipt.publicKey, { executeLost: true });
  const result = await runAionVerifiedTransactionalReleaseHandoff({
    verifiedRelease: release,
    downloadRoot: f.downloadRoot,
    stagingRoot: f.stagingRoot,
    bridge: synthetic.bridge,
    requestId: 'aion-provider-e2e-lost-execute',
    tunnel: { enabled: false, wasConnected: false, profileDigest: '2'.repeat(64) },
    fetcher: f.github.fetcher,
  });
  assert.equal(result.handoff.kind, 'reconciled');
  assert.equal(synthetic.executeCount(), 1);
  assert.equal(synthetic.statusCount(), 1);
});

test('Service rejects an invalid V3 signature after provider download and before Execute', async (t) => {
  const f = await fixture(t);
  const damagedEnvelope = JSON.parse(f.receipt.envelope.toString('utf8'));
  const damagedSignature = Buffer.from(damagedEnvelope.signature, 'base64');
  damagedSignature[0] ^= 1;
  damagedEnvelope.signature = damagedSignature.toString('base64');
  const badReceipt = { envelope: Buffer.from(JSON.stringify(damagedEnvelope)), publicKey: f.receipt.publicKey };
  const badGithub = makeGithubFixture(badReceipt, f.artifactBytes);
  const synthetic = makeSyntheticBridge(f.receipt.publicKey);
  await assert.rejects(runAionVerifiedTransactionalReleaseHandoff({
    verifiedRelease: release,
    downloadRoot: f.downloadRoot,
    stagingRoot: f.stagingRoot,
    bridge: synthetic.bridge,
    requestId: 'aion-provider-e2e-invalid-signature',
    tunnel: { enabled: false, wasConnected: false, profileDigest: '2'.repeat(64) },
    fetcher: badGithub.fetcher,
  }), /AION_RELEASE_SIGNATURE_INVALID/);
  assert.equal(synthetic.executeCount(), 0);
});

function fixtureArtifactSize() {
  return Buffer.from('synthetic-service-compatible-update-zip').length;
}
