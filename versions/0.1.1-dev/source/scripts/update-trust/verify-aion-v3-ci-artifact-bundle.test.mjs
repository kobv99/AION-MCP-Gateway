import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createUnsignedAionV3CiPayload } from './build-aion-v3-ci-payload.mjs';
import { verifyAionV3QualificationBundle, verifyQualificationStatusRecord } from './verify-aion-v3-ci-artifact-bundle.mjs';

const repositoryIdentity = 'https://github.com/kobv99/AION-MCP-Gateway';
const repositorySlug = 'kobv99/AION-MCP-Gateway';
const sourceCommit = 'a'.repeat(40);
const workflowRunId = '52999999999';
const version = '0.1.1-dev';
const payloadName = 'AION-RELEASE-V3.payload.ci-unsigned.json';
const metadataName = 'AION-RELEASE-V3.payload.ci-unsigned.meta.json';
const digest = (value) => createHash('sha256').update(value).digest('hex');
const syntheticZipByteLength = Buffer.byteLength('synthetic service-compatible ZIP');

async function createBundle(t) {
  const repositoryRoot = await mkdtemp(path.join(os.tmpdir(), 'aion-v3-artifact-bundle-'));
  const installerDirectory = path.join(repositoryRoot, 'apps/desktop/dist/installers');
  await mkdir(installerDirectory, { recursive: true });
  t.after(async () => rm(repositoryRoot, { recursive: true, force: true }));
  await writeFile(path.join(repositoryRoot, 'package.json'), `${JSON.stringify({ version })}\n`);

  const artifacts = {
    [`AION-MCP-Gateway-Setup-${version}.exe`]: Buffer.from('synthetic NSIS installer'),
    [`AION-MCP-Gateway-Portable-${version}.exe`]: Buffer.from('synthetic portable application'),
    [`AION-MCP-Gateway-Update-${version}-win32-x64.zip`]: Buffer.from('synthetic service-compatible ZIP'),
  };
  for (const [name, bytes] of Object.entries(artifacts)) await writeFile(path.join(installerDirectory, name), bytes);
  const zipName = `AION-MCP-Gateway-Update-${version}-win32-x64.zip`;
  const zipBytes = artifacts[zipName];
  const zipArtifact = { name: zipName, sha256: digest(zipBytes), sizeBytes: String(zipBytes.length) };
  const payload = createUnsignedAionV3CiPayload({
    version,
    sourceCommit,
    artifact: { ...zipArtifact, sizeBytes: zipBytes.length },
    sequence: 42,
    nowSeconds: 1_800_000_000,
  });
  await writeFile(path.join(installerDirectory, payloadName), `${JSON.stringify(payload, null, 2)}\n`);

  const metadata = {
    schemaVersion: 1,
    purpose: 'non-signing CI package-binding qualification only',
    productionUsable: false,
    signed: false,
    trustedAuthority: false,
    signaturePresent: false,
    syntheticFields: ['signingKeyIdentity', 'migrationCompatibility.contractSha256'],
    repository: repositoryIdentity,
    sourceCommit,
    releaseVersion: version,
    artifact: zipArtifact,
    payloadSha256: digest(JSON.stringify(payload)),
  };
  await writeFile(path.join(installerDirectory, metadataName), `${JSON.stringify(metadata, null, 2)}\n`);

  const provenance = {
    schemaVersion: 1,
    product: 'aion-mcp-gateway',
    version,
    platform: 'win32',
    arch: 'x64',
    source: { repository: repositoryIdentity, commit: sourceCommit, dirty: false },
    build: { runId: workflowRunId },
    artifacts: Object.entries(artifacts).filter(([name]) => name.endsWith('.exe')).map(([name, bytes]) => ({
      name, sizeBytes: bytes.length, sha256: digest(bytes),
    })),
    updatePayload: zipArtifact,
  };
  const provenanceBytes = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`);
  await writeFile(path.join(installerDirectory, 'PROVENANCE.json'), provenanceBytes);
  const sumLines = [
    ...Object.entries(artifacts).map(([name, bytes]) => `${digest(bytes)}  ${name}`),
    `${digest(provenanceBytes)}  PROVENANCE.json`,
  ];
  await writeFile(path.join(installerDirectory, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`);
  return { repositoryRoot, installerDirectory, zipArtifact, zipBytes };
}

async function readMetadata(fixture) {
  const filename = path.join(fixture.installerDirectory, metadataName);
  return { filename, value: JSON.parse(await readFile(filename, 'utf8')) };
}

async function readProvenance(fixture) {
  const filename = path.join(fixture.installerDirectory, 'PROVENANCE.json');
  return { filename, value: JSON.parse(await readFile(filename, 'utf8')) };
}

async function writeProvenanceAndRefreshChecksums(fixture, update) {
  const provenance = await readProvenance(fixture);
  update(provenance.value);
  const bytes = Buffer.from(`${JSON.stringify(provenance.value, null, 2)}\n`);
  await writeFile(provenance.filename, bytes);
  const checksumNames = [
    `AION-MCP-Gateway-Setup-${version}.exe`,
    `AION-MCP-Gateway-Portable-${version}.exe`,
    `AION-MCP-Gateway-Update-${version}-win32-x64.zip`,
    'PROVENANCE.json',
  ];
  const sumLines = await Promise.all(checksumNames.map(async (name) => {
    const fileBytes = await readFile(path.join(fixture.installerDirectory, name));
    return `${digest(fileBytes)}  ${name}`;
  }));
  await writeFile(path.join(fixture.installerDirectory, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`);
}

function invalidZipSizeCases(expectedSize) {
  const expected = BigInt(expectedSize);
  return [
    ['wrong size', String(expected + 1n)],
    ['wrong JSON type number', Number(expectedSize)],
    ['wrong JSON type object', { sizeBytes: expectedSize }],
    ['leading zero', `0${expectedSize}`],
    ['trailing whitespace', `${expectedSize} `],
    ['leading whitespace', ` ${expectedSize}`],
    ['decimal fraction', `${expectedSize}.0`],
    ['scientific notation', `${expectedSize}e0`],
    ['negative value', `-${expectedSize}`],
    ['zero', '0'],
    ['empty string', ''],
    ['null', null],
    ['boolean', false],
    ['value above safe integer range', String(BigInt(Number.MAX_SAFE_INTEGER) + 1n)],
    ['value above artifact size limit', '2147483649'],
    ['missing field', undefined],
  ];
}

test('both Candidate artifact uploads include exact unsigned V3 payload and metadata paths', async () => {
  const workflowPath = path.resolve(import.meta.dirname, '../../../../../', '.github/workflows/aion-v02-candidate-qualification.yml');
  const workflow = await readFile(workflowPath, 'utf8');
  const uploadNames = ['Upload diagnostic-only Candidate outputs', 'Upload non-signing qualified Candidate outputs'];
  for (const uploadName of uploadNames) {
    const start = workflow.indexOf(`- name: ${uploadName}`);
    assert.notEqual(start, -1, `missing workflow step ${uploadName}`);
    const next = workflow.indexOf('\n      - name:', start + 1);
    const block = workflow.slice(start, next === -1 ? undefined : next);
    assert.ok(block.includes(`versions/0.1.1-dev/source/apps/desktop/dist/installers/${payloadName}`));
    assert.ok(block.includes(`versions/0.1.1-dev/source/apps/desktop/dist/installers/${metadataName}`));
    assert.equal(block.includes('AION-RELEASE-V3.payload.ci-unsigned.*.json'), false);
  }
});

test('rejects a missing unsigned V3 payload', async (t) => {
  const fixture = await createBundle(t);
  await rm(path.join(fixture.installerDirectory, payloadName));
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_REQUIRED_FILE_MISSING:AION-RELEASE-V3\.payload\.ci-unsigned\.json/);
});

test('rejects missing unsigned V3 metadata', async (t) => {
  const fixture = await createBundle(t);
  await rm(path.join(fixture.installerDirectory, metadataName));
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_REQUIRED_FILE_MISSING:AION-RELEASE-V3\.payload\.ci-unsigned\.meta\.json/);
});

test('rejects a payload digest that differs from the metadata canonical JSON digest', async (t) => {
  const fixture = await createBundle(t);
  const metadata = await readMetadata(fixture);
  metadata.value.payloadSha256 = '0'.repeat(64);
  await writeFile(metadata.filename, `${JSON.stringify(metadata.value, null, 2)}\n`);
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_PAYLOAD_DIGEST_MISMATCH/);
});

test('rejects a payload file whose bytes differ from the generated canonical file format', async (t) => {
  const fixture = await createBundle(t);
  const filename = path.join(fixture.installerDirectory, payloadName);
  await writeFile(filename, `${await readFile(filename, 'utf8')}\n`);
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_PAYLOAD_FILE_FORMAT_INVALID/);
});

test('rejects a payload carrying production signature or authority fields', async (t) => {
  const fixture = await createBundle(t);
  const payloadPath = path.join(fixture.installerDirectory, payloadName);
  const metadata = await readMetadata(fixture);
  const payload = JSON.parse(await readFile(payloadPath, 'utf8'));
  payload.productionAuthority = { keyId: 'not-allowed-in-unsigned-evidence' };
  await writeFile(payloadPath, `${JSON.stringify(payload, null, 2)}\n`);
  metadata.value.payloadSha256 = digest(JSON.stringify(payload));
  await writeFile(metadata.filename, `${JSON.stringify(metadata.value, null, 2)}\n`);
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_PAYLOAD_PRODUCTION_AUTHORITY_PRESENT/);
});

test('rejects a transactional ZIP digest or size mismatch', async (t) => {
  for (const mismatch of ['digest', 'size']) {
    await t.test(mismatch, async (subtest) => {
      const fixture = await createBundle(subtest);
      const metadata = await readMetadata(fixture);
      if (mismatch === 'digest') metadata.value.artifact.sha256 = '0'.repeat(64);
      else metadata.value.artifact.sizeBytes = String(Number(metadata.value.artifact.sizeBytes) + 1);
      await writeFile(metadata.filename, `${JSON.stringify(metadata.value, null, 2)}\n`);
      await assert.rejects(verifyAionV3QualificationBundle({
        ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
      }), /AION_CI_ARTIFACT_ZIP_BINDING_MISMATCH/);
    });
  }
});

test('rejects noncanonical metadata ZIP size serializations at the metadata binding guard', async (t) => {
  for (const [name, value] of invalidZipSizeCases(String(syntheticZipByteLength))) {
    await t.test(name, async (subtest) => {
      const fixture = await createBundle(subtest);
      const metadata = await readMetadata(fixture);
      if (value === undefined) delete metadata.value.artifact.sizeBytes;
      else metadata.value.artifact.sizeBytes = value;
      await writeFile(metadata.filename, `${JSON.stringify(metadata.value, null, 2)}\n`);
      await assert.rejects(verifyAionV3QualificationBundle({
        ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
      }), /AION_CI_ARTIFACT_ZIP_BINDING_MISMATCH/);
    });
  }
});

test('rejects noncanonical provenance ZIP size serializations at the provenance binding guard', async (t) => {
  for (const [name, value] of invalidZipSizeCases(String(syntheticZipByteLength))) {
    await t.test(name, async (subtest) => {
      const fixture = await createBundle(subtest);
      await writeProvenanceAndRefreshChecksums(fixture, (provenance) => {
        if (value === undefined) delete provenance.updatePayload.sizeBytes;
        else provenance.updatePayload.sizeBytes = value;
      });
      await assert.rejects(verifyAionV3QualificationBundle({
        ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
      }), /AION_CI_ARTIFACT_PROVENANCE_BINDING_INVALID/);
    });
  }
});

test('accepts actual unsigned V3 builder output with producer-shaped canonical ZIP size strings', async (t) => {
  const fixture = await createBundle(t);
  const payload = JSON.parse(await readFile(path.join(fixture.installerDirectory, payloadName), 'utf8'));
  const metadata = await readMetadata(fixture);
  const provenance = await readProvenance(fixture);
  assert.equal(payload.artifact.sizeBytes, String(fixture.zipBytes.length));
  assert.equal(metadata.value.artifact.sizeBytes, String(fixture.zipBytes.length));
  assert.equal(provenance.value.updatePayload.sizeBytes, String(fixture.zipBytes.length));
  assert.equal(typeof provenance.value.artifacts[0].sizeBytes, 'number');
  const result = await verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  });
  assert.equal(result.status, 'verified');
});

test('rejects an executable size type change without confusing it with ZIP size serialization', async (t) => {
  const fixture = await createBundle(t);
  await writeProvenanceAndRefreshChecksums(fixture, (provenance) => {
    provenance.artifacts[0].sizeBytes = String(provenance.artifacts[0].sizeBytes);
  });
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_PROVENANCE_EXECUTABLE_MISMATCH/);
});

test('rejects a payload ZIP binding mismatch after refreshing its canonical payload digest', async (t) => {
  const fixture = await createBundle(t);
  const payloadPath = path.join(fixture.installerDirectory, payloadName);
  const payload = JSON.parse(await readFile(payloadPath, 'utf8'));
  payload.artifact.sizeBytes = String(Number(payload.artifact.sizeBytes) + 1);
  await writeFile(payloadPath, `${JSON.stringify(payload, null, 2)}\n`);
  const metadata = await readMetadata(fixture);
  metadata.value.payloadSha256 = digest(JSON.stringify(payload));
  await writeFile(metadata.filename, `${JSON.stringify(metadata.value, null, 2)}\n`);
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_PAYLOAD_ZIP_BINDING_MISMATCH/);
});

test('rejects a source commit mismatch across the payload bundle', async (t) => {
  const fixture = await createBundle(t);
  await assert.rejects(verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: 'b'.repeat(40), expectedWorkflowRunId: workflowRunId,
  }), /AION_CI_ARTIFACT_METADATA_BINDING_INVALID/);
});

test('accepts a complete unsigned V3 bundle bound to the exact ZIP, version, commit, and provenance', async (t) => {
  const fixture = await createBundle(t);
  const result = await verifyAionV3QualificationBundle({
    ...fixture, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  });
  assert.equal(result.status, 'verified');
  assert.equal(result.sourceCommit, sourceCommit);
  assert.equal(result.releaseVersion, version);
  assert.deepEqual(result.deliverables.map((item) => item.key), [
    'setup', 'portable', 'transactionalZip', 'payload', 'metadata', 'provenance', 'sums',
  ]);
  assert.equal(result.payloadSha256.length, 64);
  assert.equal(result.transactionalZipSha256.length, 64);
});

test('verifies the qualification status record after it is written', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-v3-status-record-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const statusPath = path.join(root, 'aion-v02-qualification-status.json');
  const requiredGates = Object.fromEntries([
    'NODE_SETUP', 'DOTNET_SETUP', 'COSIGN_INSTALL', 'COSIGN_TOOLCHAIN', 'PNPM_SETUP',
    'DEPENDENCY_INSTALL', 'ELECTRON_INSTALL', 'NATIVE_BUILD', 'LINT', 'TYPECHECK',
    'SOURCE_BUILD', 'RELEASE_METADATA', 'FOCUSED_REGRESSION', 'PROCESS_NONPRIV',
    'DESKTOP_ACCEPTANCE', 'PACKAGING_REGRESSIONS', 'RELEASE_GATES', 'VERSION_CONTRACT',
    'NATIVE_WORKER_TESTS', 'CONTAINMENT_HELPER_TESTS', 'WINDOWS_PACKAGE', 'UNSIGNED_EVIDENCE',
  ].map((name) => [name, 'success']));
  await writeFile(statusPath, `${JSON.stringify({
    schemaVersion: 1, status: 'QUALIFIED', repository: repositorySlug, sourceCommit,
    workflowRunId, workflowAttempt: '1', eventName: 'push', ref: 'refs/heads/candidate/v0.2-qualification',
    requiredGates, failedGates: [],
  })}\n`);
  const result = await verifyQualificationStatusRecord({
    statusPath, expectedRepository: repositorySlug, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  });
  assert.deepEqual(result, { status: 'QUALIFIED', sourceCommit, requiredGateCount: 22 });
});

test('verifies a fail-closed NON-QUALIFIED status record when any required gate fails', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-v3-status-failed-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const statusPath = path.join(root, 'aion-v02-qualification-status.json');
  const names = [
    'NODE_SETUP', 'DOTNET_SETUP', 'COSIGN_INSTALL', 'COSIGN_TOOLCHAIN', 'PNPM_SETUP',
    'DEPENDENCY_INSTALL', 'ELECTRON_INSTALL', 'NATIVE_BUILD', 'LINT', 'TYPECHECK', 'SOURCE_BUILD',
    'RELEASE_METADATA', 'FOCUSED_REGRESSION', 'PROCESS_NONPRIV', 'DESKTOP_ACCEPTANCE',
    'PACKAGING_REGRESSIONS', 'RELEASE_GATES', 'VERSION_CONTRACT', 'NATIVE_WORKER_TESTS',
    'CONTAINMENT_HELPER_TESTS', 'WINDOWS_PACKAGE', 'UNSIGNED_EVIDENCE',
  ];
  const requiredGates = Object.fromEntries(names.map((name) => [name, name === 'UNSIGNED_EVIDENCE' ? 'failure' : 'success']));
  await writeFile(statusPath, `${JSON.stringify({
    schemaVersion: 1, status: 'NON-QUALIFIED', repository: repositorySlug, sourceCommit,
    workflowRunId, workflowAttempt: '1', eventName: 'push', ref: 'refs/heads/candidate/v0.2-qualification',
    requiredGates, failedGates: ['UNSIGNED_EVIDENCE'],
  })}\n`);
  const result = await verifyQualificationStatusRecord({
    statusPath, expectedRepository: repositorySlug, expectedSourceCommit: sourceCommit, expectedWorkflowRunId: workflowRunId,
  });
  assert.deepEqual(result, { status: 'NON-QUALIFIED', sourceCommit, requiredGateCount: 22 });
});
