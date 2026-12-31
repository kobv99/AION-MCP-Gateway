import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type {
  AionPreparedTransaction,
  AionUpdateTransactionStatus,
  AionWindowsUpdateBridgeCapability,
  AionWindowsUpdateTransactionBridge,
} from './windows-update-service-adapter.js';

const REPOSITORY = 'https://github.com/kobv99/AION-MCP-Gateway';
const RECEIPT_FILE = 'AION-RELEASE-V3.json';
const MAX_RECEIPT_BYTES = 65_536;
const MAX_ARTIFACT_BYTES = 2_147_483_648;
const ARTIFACT_CHUNK_BYTES = 65_536;
const SOURCE_COMMIT = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface AionVerifiedWindowsReleaseIdentity {
  readonly repository: 'kobv99/AION-MCP-Gateway';
  readonly tag: string;
  readonly version: string;
  readonly sourceCommit: string;
}

export interface AionTransactionalPackageStageInput {
  readonly release: AionVerifiedWindowsReleaseIdentity;
  readonly receiptEnvelope: Uint8Array;
  readonly artifactPath: string;
  readonly stagingRoot: string;
}

export interface AionStagedTransactionalPackage {
  readonly packageDirectory: string;
  readonly receiptPath: string;
  readonly artifactPath: string;
  readonly repository: typeof REPOSITORY;
  readonly releaseId: string;
  readonly tag: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly artifactName: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly receiptEnvelopeSha256: string;
  readonly serviceSignatureVerificationRequired: true;
}

interface ReceiptIdentity {
  readonly keyId: string;
  readonly releaseId: string;
  readonly version: string;
  readonly tag: string;
  readonly sourceCommit: string;
  readonly artifactName: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
}

function refuse(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function text(value: unknown, pattern: RegExp, code: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) refuse(code);
  return value;
}

function canonicalBase64(value: unknown, maximumBytes: number): Buffer {
  if (typeof value !== 'string' || value.length === 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    refuse('AION_UPDATE_RECEIPT_ENCODING_INVALID');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.length > maximumBytes || bytes.toString('base64') !== value) {
    refuse('AION_UPDATE_RECEIPT_ENCODING_INVALID');
  }
  return bytes;
}

function parseReceipt(envelopeBytes: Buffer, release: AionVerifiedWindowsReleaseIdentity): ReceiptIdentity {
  if (envelopeBytes.length < 1 || envelopeBytes.length > MAX_RECEIPT_BYTES) refuse('AION_UPDATE_RECEIPT_SIZE_INVALID');
  let envelope: unknown;
  try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(envelopeBytes)) as unknown; }
  catch { return refuse('AION_UPDATE_RECEIPT_ENCODING_INVALID'); }
  if (!isRecord(envelope) || !exactKeys(envelope, ['protocol', 'keyId', 'payload', 'signature']) || envelope.protocol !== 3) {
    refuse('AION_UPDATE_RECEIPT_SCHEMA_UNSUPPORTED');
  }
  const keyId = text(envelope.keyId, /^[A-Za-z0-9._-]{1,64}$/, 'AION_UPDATE_RECEIPT_KEY_ID_INVALID');
  const payloadBytes = canonicalBase64(envelope.payload, 32_768);
  const signature = canonicalBase64(envelope.signature, 64);
  if (signature.length !== 64) refuse('AION_UPDATE_RECEIPT_SIGNATURE_INVALID');

  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes)) as unknown; }
  catch { return refuse('AION_UPDATE_RECEIPT_ENCODING_INVALID'); }
  if (!isRecord(payload) || !exactKeys(payload, ['protocol', 'repository', 'release', 'sourceCommit', 'artifact',
    'workerProtocol', 'serviceProtocol', 'clientCompatibility', 'migrationCompatibility', 'signingKeyIdentity', 'issuedAt', 'expiresAt'])
    || payload.protocol !== 'aion-mcp-gateway.release-authorization.v3') {
    refuse('AION_UPDATE_RECEIPT_SCHEMA_UNSUPPORTED');
  }
  if (payload.repository !== REPOSITORY) refuse('AION_UPDATE_RECEIPT_REPOSITORY_MISMATCH');
  if (!isRecord(payload.release) || !exactKeys(payload.release, ['releaseId', 'tag', 'version', 'sequence'])) {
    refuse('AION_UPDATE_RECEIPT_RELEASE_INVALID');
  }
  const releaseId = text(payload.release.releaseId, /^[A-Za-z0-9._-]{1,128}$/, 'AION_UPDATE_RECEIPT_RELEASE_INVALID');
  const tag = text(payload.release.tag, /^v[0-9A-Za-z.+-]{1,96}$/, 'AION_UPDATE_RECEIPT_RELEASE_INVALID');
  const version = text(payload.release.version, VERSION, 'AION_UPDATE_RECEIPT_RELEASE_INVALID');
  if (releaseId !== `aion-${version}`) refuse('AION_UPDATE_RECEIPT_RELEASE_INVALID');
  const sourceCommit = text(payload.sourceCommit, SOURCE_COMMIT, 'AION_UPDATE_RECEIPT_SOURCE_INVALID');
  if (tag !== release.tag || version !== release.version || sourceCommit !== release.sourceCommit) {
    refuse('AION_UPDATE_RECEIPT_RELEASE_MISMATCH');
  }
  if (!isRecord(payload.artifact) || !exactKeys(payload.artifact, ['name', 'sha256', 'sizeBytes'])) {
    refuse('AION_UPDATE_RECEIPT_ARTIFACT_INVALID');
  }
  const artifactName = text(payload.artifact.name, /^[A-Za-z0-9._-]{1,128}$/, 'AION_UPDATE_RECEIPT_ARTIFACT_INVALID');
  const expectedName = `AION-MCP-Gateway-Update-${version}-win32-x64.zip`;
  const artifactSha256 = text(payload.artifact.sha256, DIGEST, 'AION_UPDATE_RECEIPT_ARTIFACT_INVALID');
  const sizeText = text(payload.artifact.sizeBytes, /^[1-9][0-9]{0,19}$/, 'AION_UPDATE_RECEIPT_ARTIFACT_INVALID');
  const artifactSizeBytes = Number(sizeText);
  if (artifactName !== expectedName || !Number.isSafeInteger(artifactSizeBytes)
    || artifactSizeBytes < 1 || artifactSizeBytes > MAX_ARTIFACT_BYTES) {
    refuse('AION_UPDATE_TRANSACTIONAL_PACKAGE_REQUIRED');
  }
  if (payload.workerProtocol !== 1 || payload.serviceProtocol !== 3) refuse('AION_UPDATE_PROTOCOL_MISMATCH');
  if (!isRecord(payload.clientCompatibility) || !isRecord(payload.migrationCompatibility)
    || !isRecord(payload.signingKeyIdentity) || payload.signingKeyIdentity.keyId !== keyId
    || payload.signingKeyIdentity.algorithm !== 'ecdsa-p256-sha256-p1363'
    || !DIGEST.test(String(payload.signingKeyIdentity.spkiSha256))) {
    refuse('AION_UPDATE_RECEIPT_SCHEMA_UNSUPPORTED');
  }
  return { keyId, releaseId, version, tag, sourceCommit, artifactName, artifactSha256, artifactSizeBytes };
}

export interface AionUntrustedV3ReceiptIdentity {
  readonly releaseId: string;
  readonly version: string;
  readonly tag: string;
  readonly sourceCommit: string;
  readonly artifactName: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly signatureVerified: false;
}

/**
 * Performs bounded structural and identity checks before a release ZIP is
 * downloaded. Cryptographic verification remains the Service's responsibility.
 */
export function inspectUntrustedAionV3Receipt(
  receiptEnvelope: Uint8Array,
  release: AionVerifiedWindowsReleaseIdentity,
): AionUntrustedV3ReceiptIdentity {
  const identity = parseReceipt(Buffer.from(receiptEnvelope), release);
  return {
    releaseId: identity.releaseId,
    version: identity.version,
    tag: identity.tag,
    sourceCommit: identity.sourceCommit,
    artifactName: identity.artifactName,
    artifactSha256: identity.artifactSha256,
    artifactSizeBytes: identity.artifactSizeBytes,
    signatureVerified: false,
  };
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function normalizedPath(value: string): string {
  const full = resolve(value);
  return process.platform === 'win32' ? full.replace(/^\\\\\?\\/, '').toLocaleLowerCase('en-US') : full;
}

async function assertNoReparsePath(pathname: string, expectedKind: 'file' | 'directory'): Promise<void> {
  if (!isAbsolute(pathname)) refuse('AION_UPDATE_PACKAGE_PATH_INVALID');
  const full = resolve(pathname);
  const root = parse(full).root;
  const parts = full.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    let metadata;
    try { metadata = await lstat(current); }
    catch { refuse('AION_UPDATE_PACKAGE_PATH_UNAVAILABLE'); }
    if (metadata.isSymbolicLink()) refuse('AION_UPDATE_PACKAGE_REPARSE_POINT');
    const last = index === parts.length - 1;
    if (!last && !metadata.isDirectory()) refuse('AION_UPDATE_PACKAGE_PATH_INVALID');
    if (last && expectedKind === 'file' && !metadata.isFile()) refuse('AION_UPDATE_PACKAGE_FILE_UNSAFE');
    if (last && expectedKind === 'directory' && !metadata.isDirectory()) refuse('AION_UPDATE_PACKAGE_PATH_INVALID');
  }
  let canonical: string;
  try { canonical = await realpath(full); }
  catch { refuse('AION_UPDATE_PACKAGE_PATH_UNAVAILABLE'); }
  if (normalizedPath(canonical) !== normalizedPath(full)) {
    if (process.platform !== 'win32') refuse('AION_UPDATE_PACKAGE_REPARSE_POINT');
    const identities = await Promise.all([
      lstat(full, { bigint: true }),
      lstat(canonical, { bigint: true }),
    ]).catch(() => null);
    if (identities === null) refuse('AION_UPDATE_PACKAGE_PATH_UNAVAILABLE');
    const [originalIdentity, canonicalIdentity] = identities;
    if (originalIdentity.dev !== canonicalIdentity.dev || originalIdentity.ino === 0n
      || originalIdentity.ino !== canonicalIdentity.ino) refuse('AION_UPDATE_PACKAGE_REPARSE_POINT');
  }
}

export async function assertAionUpdatePathWithoutReparsePoints(
  pathname: string,
  expectedKind: 'file' | 'directory',
): Promise<void> {
  await assertNoReparsePath(pathname, expectedKind);
}

async function copyAndVerify(sourcePath: string, destinationPath: string, expected: ReceiptIdentity): Promise<void> {
  await assertNoReparsePath(sourcePath, 'file');
  const sourceInfo = await lstat(sourcePath);
  if (sourceInfo.nlink !== 1 || sourceInfo.size !== expected.artifactSizeBytes) refuse('AION_UPDATE_PACKAGE_FILE_UNSAFE');
  const source = await open(sourcePath, constants.O_RDONLY);
  let destination;
  try {
    const openedInfo = await source.stat();
    if (!openedInfo.isFile() || openedInfo.nlink !== 1 || !sameIdentity(sourceInfo, openedInfo)) {
      refuse('AION_UPDATE_PACKAGE_FILE_CHANGED');
    }
    destination = await open(destinationPath, 'wx', 0o600);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(ARTIFACT_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > expected.artifactSizeBytes) refuse('AION_UPDATE_PACKAGE_SIZE_MISMATCH');
      const bytes = buffer.subarray(0, bytesRead);
      hash.update(bytes);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await destination.write(bytes, offset, bytes.length - offset, null);
        if (bytesWritten < 1) refuse('AION_UPDATE_PACKAGE_WRITE_FAILED');
        offset += bytesWritten;
      }
    }
    await destination.sync();
    const sourceAfter = await source.stat();
    if (!sameIdentity(openedInfo, sourceAfter)) refuse('AION_UPDATE_PACKAGE_FILE_CHANGED');
    if (total !== expected.artifactSizeBytes || hash.digest('hex') !== expected.artifactSha256) {
      refuse('AION_UPDATE_PACKAGE_ARTIFACT_MISMATCH');
    }
  } finally {
    await destination?.close();
    await source.close();
  }
}

async function verifyStagedInventory(directory: string, receiptHash: string, expected: ReceiptIdentity): Promise<void> {
  await assertNoReparsePath(directory, 'directory');
  const names = await readdir(directory);
  if (names.length !== 2 || !names.includes(RECEIPT_FILE) || !names.includes(expected.artifactName)) {
    refuse('AION_UPDATE_PACKAGE_INVENTORY_MISMATCH');
  }
  const receiptPath = join(directory, RECEIPT_FILE);
  const receiptInfo = await lstat(receiptPath);
  if (!receiptInfo.isFile() || receiptInfo.isSymbolicLink() || receiptInfo.nlink !== 1 || receiptInfo.size > MAX_RECEIPT_BYTES) {
    refuse('AION_UPDATE_PACKAGE_FILE_UNSAFE');
  }
  const receiptBytes = await readFile(receiptPath);
  if (createHash('sha256').update(receiptBytes).digest('hex') !== receiptHash) refuse('AION_UPDATE_RECEIPT_CHANGED');
  const artifactPath = join(directory, expected.artifactName);
  const artifactInfo = await lstat(artifactPath);
  if (!artifactInfo.isFile() || artifactInfo.isSymbolicLink() || artifactInfo.nlink !== 1
    || artifactInfo.size !== expected.artifactSizeBytes) refuse('AION_UPDATE_PACKAGE_FILE_UNSAFE');
  const artifact = await open(artifactPath, constants.O_RDONLY);
  try {
    const before = await artifact.stat();
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(ARTIFACT_CHUNK_BYTES);
    let offset = 0;
    while (true) {
      const { bytesRead } = await artifact.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > expected.artifactSizeBytes) refuse('AION_UPDATE_PACKAGE_SIZE_MISMATCH');
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (!sameIdentity(before, await artifact.stat()) || offset !== expected.artifactSizeBytes
      || hash.digest('hex') !== expected.artifactSha256) refuse('AION_UPDATE_PACKAGE_ARTIFACT_MISMATCH');
  } finally { await artifact.close(); }
}

export async function stageAionV3TransactionalPackage(
  input: AionTransactionalPackageStageInput,
): Promise<AionStagedTransactionalPackage> {
  const release = input.release;
  if (!release || release.repository !== 'kobv99/AION-MCP-Gateway' || !VERSION.test(release.version)
    || !/^v[0-9A-Za-z.+-]{1,96}$/.test(release.tag) || !SOURCE_COMMIT.test(release.sourceCommit)) {
    refuse('AION_UPDATE_RELEASE_IDENTITY_INVALID');
  }
  if (!(input.receiptEnvelope instanceof Uint8Array) || typeof input.artifactPath !== 'string'
    || typeof input.stagingRoot !== 'string') refuse('AION_UPDATE_PACKAGE_REQUEST_INVALID');
  const receiptBytes = Buffer.from(input.receiptEnvelope);
  const receipt = parseReceipt(receiptBytes, release);
  if (basename(input.artifactPath) !== receipt.artifactName) refuse('AION_UPDATE_PACKAGE_ARTIFACT_NAME_MISMATCH');
  await assertNoReparsePath(input.stagingRoot, 'directory');
  const rootMetadata = await lstat(input.stagingRoot);
  if (rootMetadata.nlink < 1) refuse('AION_UPDATE_PACKAGE_PATH_INVALID');

  const packageDirectory = await mkdtemp(join(input.stagingRoot, 'aion-update-package-'));
  const receiptPath = join(packageDirectory, RECEIPT_FILE);
  const artifactPath = join(packageDirectory, receipt.artifactName);
  const receiptEnvelopeSha256 = createHash('sha256').update(receiptBytes).digest('hex');
  try {
    await open(receiptPath, 'wx', 0o600).then(async (handle) => {
      try { await handle.writeFile(receiptBytes); await handle.sync(); } finally { await handle.close(); }
    });
    await copyAndVerify(input.artifactPath, artifactPath, receipt);
    await verifyStagedInventory(packageDirectory, receiptEnvelopeSha256, receipt);
    return {
      packageDirectory,
      receiptPath,
      artifactPath,
      repository: REPOSITORY,
      releaseId: receipt.releaseId,
      tag: receipt.tag,
      version: receipt.version,
      sourceCommit: receipt.sourceCommit,
      artifactName: receipt.artifactName,
      artifactSha256: receipt.artifactSha256,
      artifactSizeBytes: receipt.artifactSizeBytes,
      receiptEnvelopeSha256,
      serviceSignatureVerificationRequired: true,
    };
  } catch (error) {
    await rm(packageDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function verifyAionStagedTransactionalPackage(staged: AionStagedTransactionalPackage): Promise<void> {
  const envelope = await readFile(staged.receiptPath);
  const receipt = parseReceipt(envelope, {
    repository: 'kobv99/AION-MCP-Gateway', tag: staged.tag, version: staged.version,
    sourceCommit: staged.sourceCommit,
  });
  if (basename(staged.receiptPath) !== RECEIPT_FILE || dirname(staged.receiptPath) !== staged.packageDirectory
    || dirname(staged.artifactPath) !== staged.packageDirectory || staged.artifactPath !== join(staged.packageDirectory, receipt.artifactName)
    || staged.receiptEnvelopeSha256 !== createHash('sha256').update(envelope).digest('hex')
    || staged.artifactSha256 !== receipt.artifactSha256 || staged.artifactSizeBytes !== receipt.artifactSizeBytes
    || staged.releaseId !== receipt.releaseId || staged.serviceSignatureVerificationRequired !== true) {
    refuse('AION_UPDATE_PACKAGE_BINDING_MISMATCH');
  }
  await verifyStagedInventory(staged.packageDirectory, staged.receiptEnvelopeSha256, receipt);
}

export interface AionWindowsTransactionalHandoffInput extends AionTransactionalPackageStageInput {
  readonly bridge: AionWindowsUpdateTransactionBridge;
  readonly requestId: string;
  readonly tunnel: { readonly enabled: boolean; readonly wasConnected: boolean; readonly profileDigest: string };
}

export type AionWindowsTransactionalHandoffResult =
  | { readonly kind: 'unavailable'; readonly capability: Exclude<AionWindowsUpdateBridgeCapability, { readonly kind: 'available' }>;
      readonly stagedPackage: AionStagedTransactionalPackage; readonly legacyInstallerInvoked: false }
  | { readonly kind: 'reconciled' | 'accepted'; readonly prepared: AionPreparedTransaction;
      readonly status: AionUpdateTransactionStatus; readonly stagedPackage: AionStagedTransactionalPackage;
      readonly legacyInstallerInvoked: false };

function refuseHandoff(code: string): never {
  throw new Error(code);
}

function transactionBindingMatches(prepared: AionPreparedTransaction, staged: AionStagedTransactionalPackage,
  requestId: string): boolean {
  return prepared.requestId === requestId
    && prepared.version === staged.version
    && prepared.artifactSha256 === staged.artifactSha256
    && prepared.receiptEnvelopeSha256 === staged.receiptEnvelopeSha256
    && prepared.sourceCommit === staged.sourceCommit
    && prepared.workerProtocol === 1
    && prepared.serviceProtocol === 3
    && prepared.authorizationProtocol === 3
    && /^[a-f0-9]{64}$/.test(prepared.transactionBindingSha256);
}

/**
 * Hands a receipt-bound ZIP package to the existing Desktop Service Adapter.
 * It does not install through Electron, own a transaction journal, or treat
 * an Execute timeout as permission to issue Execute again.
 */
export async function runAionWindowsTransactionalHandoff(
  input: AionWindowsTransactionalHandoffInput,
): Promise<AionWindowsTransactionalHandoffResult> {
  const stagedPackage = await stageAionV3TransactionalPackage(input);
  const capability = await input.bridge.capabilities();
  if (capability.kind !== 'available') {
    return { kind: 'unavailable', capability, stagedPackage, legacyInstallerInvoked: false };
  }

  await verifyAionStagedTransactionalPackage(stagedPackage);
  const prepared = await input.bridge.prepare({
    packageDirectory: stagedPackage.packageDirectory,
    requestId: input.requestId,
    tunnel: input.tunnel,
  });
  if (!transactionBindingMatches(prepared, stagedPackage, input.requestId)) {
    refuseHandoff('AION_UPDATE_SERVICE_PACKAGE_BINDING_MISMATCH');
  }

  const execution = await input.bridge.execute(prepared.transactionId, prepared.challenge);
  const status = execution.kind === 'reconciled'
    ? execution.status
    : await input.bridge.status(prepared.transactionId);
  return {
    kind: execution.kind,
    prepared,
    status,
    stagedPackage,
    legacyInstallerInvoked: false,
  };
}
