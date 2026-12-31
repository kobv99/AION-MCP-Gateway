import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repositoryIdentity = 'https://github.com/kobv99/AION-MCP-Gateway';
const repositorySlug = 'kobv99/AION-MCP-Gateway';
const payloadName = 'AION-RELEASE-V3.payload.ci-unsigned.json';
const metadataName = 'AION-RELEASE-V3.payload.ci-unsigned.meta.json';
const requiredGateNames = Object.freeze([
  'NODE_SETUP', 'DOTNET_SETUP', 'COSIGN_INSTALL', 'COSIGN_TOOLCHAIN', 'PNPM_SETUP',
  'DEPENDENCY_INSTALL', 'ELECTRON_INSTALL', 'NATIVE_BUILD', 'LINT', 'TYPECHECK',
  'SOURCE_BUILD', 'RELEASE_METADATA', 'FOCUSED_REGRESSION', 'PROCESS_NONPRIV',
  'DESKTOP_ACCEPTANCE', 'PACKAGING_REGRESSIONS', 'RELEASE_GATES', 'VERSION_CONTRACT',
  'NATIVE_WORKER_TESTS', 'CONTAINMENT_HELPER_TESTS', 'WINDOWS_PACKAGE', 'UNSIGNED_EVIDENCE',
]);

export async function verifyAionV3QualificationBundle({ repositoryRoot, installerDirectory, expectedSourceCommit, expectedWorkflowRunId }) {
  if (!/^[a-f0-9]{40}$/.test(expectedSourceCommit ?? '')) throw new Error('AION_CI_ARTIFACT_SOURCE_COMMIT_INVALID');
  const root = path.resolve(repositoryRoot);
  const outputDirectory = path.resolve(installerDirectory);
  const packageJson = await readJsonFile(path.join(root, 'package.json'), 'AION_CI_ARTIFACT_PACKAGE_METADATA_INVALID');
  const version = packageJson?.version;
  if (typeof version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('AION_CI_ARTIFACT_RELEASE_VERSION_INVALID');
  }

  const names = {
    setup: `AION-MCP-Gateway-Setup-${version}.exe`,
    portable: `AION-MCP-Gateway-Portable-${version}.exe`,
    transactionalZip: `AION-MCP-Gateway-Update-${version}-win32-x64.zip`,
    payload: payloadName,
    metadata: metadataName,
    provenance: 'PROVENANCE.json',
    sums: 'SHA256SUMS.txt',
  };
  const files = {};
  for (const [key, name] of Object.entries(names)) {
    files[key] = await inspectRegularFile(path.join(outputDirectory, name), name,
      key === 'payload' || key === 'metadata' || key === 'provenance' || key === 'sums' ? 16 * 1024 * 1024 : 2_147_483_648);
  }

  const payload = parseJson(files.payload.bytes, 'AION_CI_ARTIFACT_PAYLOAD_INVALID');
  const metadata = parseJson(files.metadata.bytes, 'AION_CI_ARTIFACT_METADATA_INVALID');
  const provenance = parseJson(files.provenance.bytes, 'AION_CI_ARTIFACT_PROVENANCE_INVALID');
  const artifact = metadata?.artifact;
  const expectedZip = files.transactionalZip;
  const expectedZipName = names.transactionalZip;
  const expectedPayloadDigest = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  const expectedPayloadFileBytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  if (!files.payload.bytes.equals(expectedPayloadFileBytes)) throw new Error('AION_CI_ARTIFACT_PAYLOAD_FILE_FORMAT_INVALID');

  if (metadata?.schemaVersion !== 1 || metadata?.purpose !== 'non-signing CI package-binding qualification only'
    || metadata?.repository !== repositoryIdentity || metadata?.sourceCommit !== expectedSourceCommit
    || metadata?.releaseVersion !== version) {
    throw new Error('AION_CI_ARTIFACT_METADATA_BINDING_INVALID');
  }
  if (metadata?.productionUsable !== false || metadata?.signed !== false
    || metadata?.trustedAuthority !== false || metadata?.signaturePresent !== false) {
    throw new Error('AION_CI_ARTIFACT_PRODUCTION_TRUST_STATE_INVALID');
  }
  if (metadata?.payloadSha256 !== expectedPayloadDigest) throw new Error('AION_CI_ARTIFACT_PAYLOAD_DIGEST_MISMATCH');

  if (payload?.protocol !== 'aion-mcp-gateway.release-authorization.v3'
    || payload?.repository !== repositoryIdentity || payload?.sourceCommit !== expectedSourceCommit
    || payload?.release?.releaseId !== `aion-${version}` || payload?.release?.tag !== `v${version}`
    || payload?.release?.version !== version) {
    throw new Error('AION_CI_ARTIFACT_PAYLOAD_BINDING_INVALID');
  }
  if (containsProductionTrustField(payload) || payload?.signingKeyIdentity?.keyId !== 'ci-unsigned') {
    throw new Error('AION_CI_ARTIFACT_PAYLOAD_PRODUCTION_AUTHORITY_PRESENT');
  }
  const actualZipSizeIsValid = Number.isSafeInteger(expectedZip.sizeBytes)
    && expectedZip.sizeBytes > 0 && expectedZip.sizeBytes <= 2_147_483_648;
  if (artifact?.name !== expectedZipName || artifact?.sha256 !== expectedZip.sha256
    || !actualZipSizeIsValid || artifact?.sizeBytes !== String(expectedZip.sizeBytes)) {
    throw new Error('AION_CI_ARTIFACT_ZIP_BINDING_MISMATCH');
  }
  if (payload?.artifact?.name !== expectedZipName || payload?.artifact?.sha256 !== expectedZip.sha256
    || payload?.artifact?.sizeBytes !== String(expectedZip.sizeBytes)) {
    throw new Error('AION_CI_ARTIFACT_PAYLOAD_ZIP_BINDING_MISMATCH');
  }

  if (provenance?.schemaVersion !== 1 || provenance?.product !== 'aion-mcp-gateway'
    || provenance?.version !== version || provenance?.platform !== 'win32' || provenance?.arch !== 'x64'
    || provenance?.source?.repository !== repositoryIdentity || provenance?.source?.commit !== expectedSourceCommit
    || provenance?.source?.dirty !== false || provenance?.updatePayload?.name !== expectedZipName
    || provenance?.updatePayload?.sha256 !== expectedZip.sha256
    || provenance?.updatePayload?.sizeBytes !== String(expectedZip.sizeBytes)) {
    throw new Error('AION_CI_ARTIFACT_PROVENANCE_BINDING_INVALID');
  }
  if (expectedWorkflowRunId !== undefined && provenance?.build?.runId !== expectedWorkflowRunId) {
    throw new Error('AION_CI_ARTIFACT_PROVENANCE_RUN_MISMATCH');
  }

  const checksums = parseChecksums(files.sums.bytes);
  for (const key of ['setup', 'portable', 'transactionalZip', 'provenance']) {
    const name = names[key];
    if (checksums.get(name) !== files[key].sha256) throw new Error(`AION_CI_ARTIFACT_CHECKSUMS_MISMATCH:${name}`);
  }
  for (const key of ['setup', 'portable']) {
    const entry = Array.isArray(provenance?.artifacts)
      ? provenance.artifacts.find((item) => item?.name === names[key])
      : undefined;
    if (entry?.sha256 !== files[key].sha256 || entry?.sizeBytes !== files[key].sizeBytes) {
      throw new Error(`AION_CI_ARTIFACT_PROVENANCE_EXECUTABLE_MISMATCH:${names[key]}`);
    }
  }

  return Object.freeze({
    status: 'verified',
    repository: repositoryIdentity,
    sourceCommit: expectedSourceCommit,
    releaseVersion: version,
    deliverables: Object.freeze(Object.entries(names).map(([key, name]) => Object.freeze({
      key, name, sizeBytes: files[key].sizeBytes, sha256: files[key].sha256,
    }))),
    payloadSha256: expectedPayloadDigest,
    transactionalZipSha256: expectedZip.sha256,
  });
}

export async function verifyQualificationStatusRecord({ statusPath, expectedRepository, expectedSourceCommit, expectedWorkflowRunId }) {
  if (expectedRepository !== repositorySlug || !/^[a-f0-9]{40}$/.test(expectedSourceCommit ?? '')
    || typeof expectedWorkflowRunId !== 'string' || expectedWorkflowRunId.length === 0) {
    throw new Error('AION_CI_QUALIFICATION_STATUS_EXPECTATION_INVALID');
  }
  const status = await readJsonFile(statusPath, 'AION_CI_QUALIFICATION_STATUS_RECORD_INVALID');
  const gates = status?.requiredGates;
  if (status?.schemaVersion !== 1 || status?.repository !== expectedRepository
    || status?.sourceCommit !== expectedSourceCommit || status?.workflowRunId !== expectedWorkflowRunId
    || !gates || typeof gates !== 'object' || Array.isArray(gates)
    || Object.keys(gates).length !== requiredGateNames.length
    || requiredGateNames.some((name) => !Object.hasOwn(gates, name))) {
    throw new Error('AION_CI_QUALIFICATION_STATUS_BINDING_INVALID');
  }
  const failedGates = requiredGateNames.filter((name) => gates[name] !== 'success');
  const expectedStatus = failedGates.length === 0 ? 'QUALIFIED' : 'NON-QUALIFIED';
  if (status.status !== expectedStatus || !Array.isArray(status.failedGates)
    || status.failedGates.length !== failedGates.length
    || status.failedGates.some((name, index) => name !== failedGates[index])) {
    throw new Error('AION_CI_QUALIFICATION_STATUS_GATE_BINDING_INVALID');
  }
  return Object.freeze({ status: expectedStatus, sourceCommit: expectedSourceCommit, requiredGateCount: requiredGateNames.length });
}

async function inspectRegularFile(filename, displayName, maximumBytes) {
  let before;
  try { before = await lstat(filename); }
  catch { throw new Error(`AION_CI_ARTIFACT_REQUIRED_FILE_MISSING:${displayName}`); }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 1 || before.size > maximumBytes) {
    throw new Error(`AION_CI_ARTIFACT_REQUIRED_FILE_INVALID:${displayName}`);
  }
  const sha256 = await sha256File(filename);
  const bytes = before.size <= 16 * 1024 * 1024 ? await readFile(filename) : undefined;
  let after;
  try { after = await lstat(filename); }
  catch { throw new Error(`AION_CI_ARTIFACT_FILE_CHANGED_DURING_VERIFY:${displayName}`); }
  if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || after.dev !== before.dev
    || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    throw new Error(`AION_CI_ARTIFACT_FILE_CHANGED_DURING_VERIFY:${displayName}`);
  }
  return Object.freeze({ name: displayName, sha256, sizeBytes: before.size, bytes });
}

async function sha256File(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function readJsonFile(filename, errorCode) {
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size < 1 || info.size > 16 * 1024 * 1024) {
      throw new Error(errorCode);
    }
    return JSON.parse(await readFile(filename, 'utf8'));
  } catch {
    throw new Error(errorCode);
  }
}

function parseJson(bytes, errorCode) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error(errorCode); }
}

function parseChecksums(bytes) {
  const lines = bytes.toString('utf8').split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error('AION_CI_ARTIFACT_CHECKSUMS_INVALID');
  const result = new Map();
  for (const line of lines) {
    const match = /^([a-f0-9]{64}) {2}([^\r\n]+)$/i.exec(line);
    if (!match || result.has(match[2])) throw new Error('AION_CI_ARTIFACT_CHECKSUMS_INVALID');
    result.set(match[2], match[1].toLowerCase());
  }
  return result;
}

function containsProductionTrustField(value) {
  if (Array.isArray(value)) return value.some(containsProductionTrustField);
  if (value === null || typeof value !== 'object') return false;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:signature|signatureEnvelope|productionSignature|authority|productionAuthority|signingAuthority|trustedAuthority|productionUsable)$/i.test(key)) {
      return true;
    }
    if (containsProductionTrustField(child)) return true;
  }
  return false;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  try {
    if (command === '--verify-bundle') {
      const repositoryRoot = path.resolve(import.meta.dirname, '../..');
      const result = await verifyAionV3QualificationBundle({
        repositoryRoot,
        installerDirectory: path.join(repositoryRoot, 'apps/desktop/dist/installers'),
        expectedSourceCommit: process.env.GITHUB_SHA?.trim(),
        expectedWorkflowRunId: process.env.GITHUB_RUN_ID?.trim(),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (command === '--verify-status' && process.argv[3]) {
      const result = await verifyQualificationStatusRecord({
        statusPath: path.resolve(process.argv[3]),
        expectedRepository: process.env.GITHUB_REPOSITORY,
        expectedSourceCommit: process.env.GITHUB_SHA?.trim(),
        expectedWorkflowRunId: process.env.GITHUB_RUN_ID?.trim(),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      throw new Error('AION_CI_ARTIFACT_VERIFIER_COMMAND_INVALID');
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'AION_CI_ARTIFACT_VERIFIER_FAILED'}\n`);
    process.exitCode = 1;
  }
}
