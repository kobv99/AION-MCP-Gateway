import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertGeneratedChanges, inspectGeneratedChanges, trustedGitSourceContext,
  validateGeneratedIdentitySources } from './builder-control.mjs';
import { readBoundedFile } from './verify-build-evidence.mjs';

const repository = 'https://github.com/kobv99/AION-MCP-Gateway';
const qualificationArtifactName = 'AION-RELEASE-V3.payload.ci-unsigned.json';
const qualificationMetadataName = 'AION-RELEASE-V3.payload.ci-unsigned.meta.json';
const unsignedSpkiIdentity = 'AION CI UNSIGNED QUALIFICATION ONLY - NO SIGNING KEY';
const unqualifiedMigrationIdentity = 'AION CI UNSIGNED QUALIFICATION ONLY - NO MIGRATION CLAIM';

export function createUnsignedAionV3CiPayload(input) {
  const version = input?.version;
  const sourceCommit = input?.sourceCommit;
  const artifact = input?.artifact;
  const sequence = input?.sequence;
  const nowSeconds = input?.nowSeconds;
  if (typeof version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/.test(version)
    || typeof sourceCommit !== 'string' || !/^[a-f0-9]{40}$/.test(sourceCommit)
    || !Number.isSafeInteger(sequence) || sequence < 1
    || !Number.isSafeInteger(nowSeconds) || nowSeconds < 1
    || artifact?.name !== `AION-MCP-Gateway-Update-${version}-win32-x64.zip`
    || !Number.isSafeInteger(artifact?.sizeBytes) || artifact.sizeBytes < 1 || artifact.sizeBytes > 2_147_483_648
    || typeof artifact?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.sha256)) {
    throw new Error('AION_CI_UNSIGNED_PAYLOAD_INPUT_INVALID');
  }
  const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
  return {
    protocol: 'aion-mcp-gateway.release-authorization.v3',
    repository,
    release: { releaseId: `aion-${version}`, tag: `v${version}`, version, sequence: String(sequence) },
    sourceCommit,
    artifact: { name: artifact.name, sha256: artifact.sha256, sizeBytes: String(artifact.sizeBytes) },
    workerProtocol: 1,
    serviceProtocol: 3,
    clientCompatibility: {
      minimumClientVersion: '0.1.1-0',
      maximumClientVersion: '0.2.0',
      minimumWorkerProtocol: 1,
      maximumWorkerProtocol: 1,
      minimumServiceProtocol: 3,
      maximumServiceProtocol: 3,
      authorizationProtocol: 3,
    },
    migrationCompatibility: {
      fromAuthorizationProtocol: 2,
      toAuthorizationProtocol: 3,
      fromWorkerProtocol: 1,
      toWorkerProtocol: 1,
      fromServiceProtocol: 3,
      toServiceProtocol: 3,
      fromDataSchema: 1,
      toDataSchema: 2,
      contractSha256: digest(unqualifiedMigrationIdentity),
      strategy: 'manual-bootstrap',
    },
    signingKeyIdentity: {
      keyId: 'ci-unsigned',
      algorithm: 'ecdsa-p256-sha256-p1363',
      spkiSha256: digest(unsignedSpkiIdentity),
    },
    issuedAt: String(nowSeconds),
    expiresAt: String(nowSeconds + 86_400),
  };
}

async function assertOrdinaryFile(filename, expectedDigest, expectedSize, expectedRoot) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || !/^[a-f0-9]{64}$/i.test(expectedDigest)) {
    throw new Error('AION_CI_RELEASE_ARTIFACT_UNSAFE');
  }
  let verified;
  try { verified = await readBoundedFile(filename, BigInt(expectedSize), expectedRoot); }
  catch { throw new Error('AION_CI_RELEASE_ARTIFACT_UNSAFE'); }
  if (verified.sizeBytes !== String(expectedSize)) throw new Error('AION_CI_RELEASE_ARTIFACT_UNSAFE');
  if (verified.sha256 !== expectedDigest.toLowerCase()) throw new Error('AION_CI_RELEASE_ARTIFACT_DIGEST_MISMATCH');
}

async function sha256File(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export async function buildAionV3CiPayload({ repositoryRoot, installerDirectory, nowSeconds = Math.floor(Date.now() / 1000), onDiagnostic }) {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('AION_CI_UNSIGNED_PAYLOAD_GITHUB_RUN_REQUIRED');
  const root = path.resolve(repositoryRoot);
  const outputDirectory = path.resolve(installerDirectory);
  const sourceContext = await trustedGitSourceContext(root, 'versions/0.1.1-dev/source/');
  const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const version = packageJson?.version;
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceContext.repositoryRoot, encoding: 'utf8' }).trim();
  const expectedCommit = process.env.GITHUB_SHA?.trim();
  if (!/^[a-f0-9]{40}$/.test(sourceCommit) || expectedCommit !== sourceCommit) {
    throw new Error('AION_CI_SOURCE_COMMIT_MISMATCH');
  }
  if (process.env.AION_SOURCE_DIRTY_AT_START !== '0') throw new Error('AION_CI_SOURCE_BASELINE_NOT_CLEAN');
  const status = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
    cwd: sourceContext.repositoryRoot, encoding: 'utf8',
  });
  const statusEntries = status.split('\0').filter(Boolean).sort();
  let generatedSourcePaths = [];
  try {
    const diagnostics = inspectGeneratedChanges(status, { sourceRootPrefix: sourceContext.sourceRootPrefix });
    assertGeneratedChanges(status, { sourceRootPrefix: sourceContext.sourceRootPrefix });
    generatedSourcePaths = diagnostics.map((item) => item.normalizedSourceRelativePath).sort();
    if (generatedSourcePaths.some((relativePath) => relativePath === null)) throw new Error('AION_CI_SOURCE_TREE_DIRTY');
  }
  catch (error) {
    onDiagnostic?.({ schemaVersion: 1, code: 'AION_CI_SOURCE_TREE_DIRTY', stage: 'source_tree_status',
      diagnostics: Array.isArray(error?.diagnostics) ? error.diagnostics : [] });
    throw new Error('AION_CI_SOURCE_TREE_DIRTY');
  }
  try { await validateGeneratedIdentitySources(root); }
  catch (error) {
    onDiagnostic?.({ schemaVersion: 1, code: 'AION_CI_GENERATED_SOURCE_IDENTITY_MISMATCH', stage: 'generated_identity_validation',
      diagnostics: Array.isArray(error?.diagnostics) ? error.diagnostics : [] });
    throw new Error('AION_CI_GENERATED_SOURCE_IDENTITY_MISMATCH');
  }
  const provenance = JSON.parse(await readFile(path.join(outputDirectory, 'PROVENANCE.json'), 'utf8'));
  const provenanceStatus = provenance?.build?.workingTreeChangesAtEvidence;
  if (!Array.isArray(provenanceStatus) || provenanceStatus.length !== statusEntries.length
    || [...provenanceStatus].sort().some((entry, index) => entry !== statusEntries[index])) {
    throw new Error('AION_CI_PROVENANCE_WORKING_TREE_BINDING_INVALID');
  }
  if (provenance?.schemaVersion !== 1 || provenance?.product !== 'aion-mcp-gateway'
    || provenance?.source?.repository !== repository || provenance?.source?.commit !== sourceCommit
    || provenance?.source?.dirty !== false || provenance?.platform !== 'win32' || provenance?.arch !== 'x64'
    || provenance?.version !== version || provenance?.updatePayload?.name !== `AION-MCP-Gateway-Update-${version}-win32-x64.zip`) {
    throw new Error('AION_CI_PROVENANCE_BINDING_INVALID');
  }
  const artifactPath = path.join(outputDirectory, provenance.updatePayload.name);
  await assertOrdinaryFile(artifactPath, provenance.updatePayload.sha256,
    Number(provenance.updatePayload.sizeBytes), outputDirectory);
  const sequence = Number(process.env.GITHUB_RUN_NUMBER);
  const payload = createUnsignedAionV3CiPayload({
    version,
    sourceCommit,
    artifact: { ...provenance.updatePayload, sizeBytes: Number(provenance.updatePayload.sizeBytes) },
    sequence,
    nowSeconds,
  });
  const payloadPath = path.join(outputDirectory, qualificationArtifactName);
  const metadataPath = path.join(outputDirectory, qualificationMetadataName);
  const metadata = {
    schemaVersion: 1,
    purpose: 'non-signing CI package-binding qualification only',
    productionUsable: false,
    signed: false,
    trustedAuthority: false,
    signaturePresent: false,
    syntheticFields: ['signingKeyIdentity', 'migrationCompatibility.contractSha256'],
    repository,
    sourceCommit,
    releaseVersion: version,
    artifact: provenance.updatePayload,
    generatedSourceMutationEvidence: {
      cleanAtCheckout: true,
      changedPaths: generatedSourcePaths,
      validatedAgainstBuildOutputs: true,
      generatedOutputs: await Promise.all(generatedSourcePaths.map(async (relativePath) => {
        const filename = path.join(root, relativePath);
        const info = await lstat(filename);
        return { path: relativePath, sizeBytes: info.size, sha256: await sha256File(filename) };
      })),
    },
    payloadSha256: createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex'),
  };
  await writeFile(payloadPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx' });
  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { flag: 'wx' });
  return { payloadPath, metadataPath, payload, metadata };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repositoryRoot = path.resolve(import.meta.dirname, '../..');
  const installerDirectory = process.env.AION_RELEASE_INSTALLER_DIRECTORY?.trim()
    ? path.resolve(process.env.AION_RELEASE_INSTALLER_DIRECTORY)
    : path.join(repositoryRoot, 'apps/desktop/dist/installers');
  const result = await buildAionV3CiPayload({ repositoryRoot, installerDirectory,
    onDiagnostic: (diagnostic) => process.stderr.write(`${JSON.stringify(diagnostic)}\n`) });
  process.stdout.write(`${JSON.stringify({ ...result.metadata, payloadPath: path.basename(result.payloadPath), metadataPath: path.basename(result.metadataPath) })}\n`);
}
