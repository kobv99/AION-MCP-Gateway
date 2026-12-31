import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  inspectUntrustedAionV3Receipt,
  assertAionUpdatePathWithoutReparsePoints,
  runAionWindowsTransactionalHandoff,
  type AionWindowsTransactionalHandoffResult,
  type AionWindowsUpdateTransactionBridge,
} from '@aion/process';
import type { AionReleasePayload } from './aion-release-update.js';

const REPOSITORY = 'kobv99/AION-MCP-Gateway';
const API_ROOT = 'https://api.github.com';
const MAX_RELEASE_METADATA_BYTES = 1_048_576;
const MAX_RECEIPT_BYTES = 65_536;
const MAX_ARTIFACT_BYTES = 2_147_483_648;
const REDIRECT_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface GithubAsset {
  readonly name: string;
  readonly id: number;
  readonly size: number;
  readonly url: string;
  readonly browser_download_url: string;
}

interface TransactionalAssets {
  readonly receipt: GithubAsset;
  readonly artifact: GithubAsset;
}

export interface AionTransactionalReleasePackage {
  readonly release: AionReleasePayload;
  readonly receiptEnvelope: Buffer;
  readonly artifactPath: string;
  readonly downloadDirectory: string;
  readonly receiptIdentity: ReturnType<typeof inspectUntrustedAionV3Receipt>;
}

export interface AionVerifiedTransactionalHandoffInput {
  /** Must be the result of fetchVerifiedAionRelease, which verifies the pinned V1 release envelope. */
  readonly verifiedRelease: AionReleasePayload;
  readonly downloadRoot: string;
  readonly stagingRoot: string;
  readonly bridge: AionWindowsUpdateTransactionBridge;
  readonly requestId: string;
  readonly tunnel: { readonly enabled: boolean; readonly wasConnected: boolean; readonly profileDigest: string };
  readonly fetcher?: FetchLike;
}

export interface AionVerifiedTransactionalHandoffResult {
  readonly release: AionReleasePayload;
  readonly handoff: AionWindowsTransactionalHandoffResult;
  readonly legacyInstallerInvoked: false;
}

function refuse(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactGithubApiUrl(value: unknown, assetId: number): string {
  if (typeof value !== 'string') refuse('AION_UPDATE_RELEASE_ASSET_URL_INVALID');
  let url: URL;
  try { url = new URL(value); } catch { return refuse('AION_UPDATE_RELEASE_ASSET_URL_INVALID'); }
  if (url.protocol !== 'https:' || url.hostname !== 'api.github.com' || url.port !== ''
    || url.username !== '' || url.password !== '' || url.pathname !== `/repos/${REPOSITORY}/releases/assets/${assetId}`
    || url.search !== '' || url.hash !== '') refuse('AION_UPDATE_RELEASE_ASSET_URL_INVALID');
  return url.toString();
}

function trustedGithubUrl(value: URL): void {
  if (value.protocol !== 'https:' || !REDIRECT_HOSTS.has(value.hostname) || value.port !== ''
    || value.username !== '' || value.password !== '') refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_INVALID');
}

function validateResponseUrl(response: Response, expected: string): void {
  if (response.url === '') return;
  let url: URL;
  try { url = new URL(response.url); } catch { return refuse('AION_UPDATE_RELEASE_RESPONSE_URL_INVALID'); }
  if (url.protocol !== 'https:' || url.hostname !== 'api.github.com' || url.port !== ''
    || url.username !== '' || url.password !== '' || url.href !== expected) {
    refuse('AION_UPDATE_RELEASE_RESPONSE_URL_INVALID');
  }
}

function asset(value: unknown, name: string, expectedSizeMaximum: number, tag: string): GithubAsset {
  if (!isRecord(value) || value.name !== name || !Number.isSafeInteger(value.id) || (value.id as number) < 1
    || !Number.isSafeInteger(value.size) || (value.size as number) < 1 || (value.size as number) > expectedSizeMaximum) {
    refuse('AION_UPDATE_RELEASE_ASSET_INVALID');
  }
  const id = value.id as number;
  const expectedBrowserUrl = `https://github.com/${REPOSITORY}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
  if (value.browser_download_url !== expectedBrowserUrl) refuse('AION_UPDATE_RELEASE_ASSET_URL_INVALID');
  return {
    name,
    id,
    size: value.size as number,
    url: exactGithubApiUrl(value.url, id),
    browser_download_url: expectedBrowserUrl,
  };
}

function requireTransactionalAssets(value: unknown, release: AionReleasePayload): TransactionalAssets {
  if (!isRecord(value) || value.tag_name !== release.tag || value.draft !== false
    || value.prerelease !== release.version.includes('-') || !Array.isArray(value.assets) || value.assets.length > 256) {
    refuse('AION_UPDATE_RELEASE_NOT_PUBLISHED');
  }
  const receiptName = 'AION-RELEASE-V3.json';
  const artifactName = `AION-MCP-Gateway-Update-${release.version}-win32-x64.zip`;
  const receiptMatches = value.assets.filter((item) => isRecord(item) && item.name === receiptName);
  const artifactMatches = value.assets.filter((item) => isRecord(item) && item.name === artifactName);
  if (receiptMatches.length !== 1 || artifactMatches.length !== 1) {
    refuse('AION_UPDATE_TRANSACTIONAL_RELEASE_PAIR_REQUIRED');
  }
  const receipt = asset(receiptMatches[0], receiptName, MAX_RECEIPT_BYTES, release.tag);
  const artifact = asset(artifactMatches[0], artifactName, MAX_ARTIFACT_BYTES, release.tag);
  if (receipt.id === artifact.id) refuse('AION_UPDATE_RELEASE_ASSET_INVALID');
  return { receipt, artifact };
}

async function readBounded(response: Response, maximumBytes: number, expectedBytes?: number): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maximumBytes) {
    refuse('AION_UPDATE_RELEASE_RESPONSE_TOO_LARGE');
  }
  if (expectedBytes !== undefined && contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) !== expectedBytes) {
    refuse('AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH');
  }
  const reader = response.body?.getReader();
  if (reader === undefined) refuse('AION_UPDATE_RELEASE_ASSET_EMPTY');
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = Buffer.from(item.value);
      total += chunk.length;
      if (total > maximumBytes || (expectedBytes !== undefined && total > expectedBytes)) {
        refuse(expectedBytes === undefined ? 'AION_UPDATE_RELEASE_RESPONSE_TOO_LARGE' : 'AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH');
      }
      chunks.push(chunk);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (expectedBytes !== undefined && total !== expectedBytes) refuse('AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH');
  return Buffer.concat(chunks, total);
}

async function fetchGithubAsset(url: string, fetcher: FetchLike): Promise<Response> {
  let current = new URL(url);
  for (let count = 0; count <= 5; count += 1) {
    trustedGithubUrl(current);
    const response = await fetcher(current.toString(), {
      headers: { Accept: 'application/octet-stream', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status >= 300 && response.status < 400) {
      if (count === 5) refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_LIMIT');
      const location = response.headers.get('location');
      if (location === null) refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_INVALID');
      try { current = new URL(location, current); } catch { return refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_INVALID'); }
      continue;
    }
    if (!response.ok) refuse('AION_UPDATE_RELEASE_ASSET_DOWNLOAD_FAILED');
    if (response.url !== '') {
      let finalUrl: URL;
      try { finalUrl = new URL(response.url); } catch { return refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_INVALID'); }
      trustedGithubUrl(finalUrl);
      if (finalUrl.href !== current.href) refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_INVALID');
    }
    return response;
  }
  return refuse('AION_UPDATE_RELEASE_ASSET_REDIRECT_LIMIT');
}

async function downloadVerifiedArtifact(response: Response, destination: string, expectedSize: number, expectedSha256: string): Promise<void> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) !== expectedSize) {
    refuse('AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH');
  }
  const reader = response.body?.getReader();
  if (reader === undefined) refuse('AION_UPDATE_RELEASE_ASSET_EMPTY');
  const hash = createHash('sha256');
  let total = 0;
  let handle;
  try {
    handle = await open(destination, 'wx', 0o600);
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = Buffer.from(item.value);
      total += chunk.length;
      if (total > expectedSize || total > MAX_ARTIFACT_BYTES) refuse('AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH');
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const result = await handle.write(chunk, offset, chunk.length - offset, null);
        if (result.bytesWritten < 1) refuse('AION_UPDATE_RELEASE_ASSET_WRITE_FAILED');
        offset += result.bytesWritten;
      }
    }
    await handle.sync();
  } finally {
    await reader.cancel().catch(() => undefined);
    await handle?.close().catch(() => undefined);
  }
  if (total !== expectedSize) refuse('AION_UPDATE_RELEASE_ASSET_SIZE_MISMATCH');
  if (hash.digest('hex') !== expectedSha256) refuse('AION_UPDATE_RELEASE_ARTIFACT_DIGEST_MISMATCH');
  try { await assertAionUpdatePathWithoutReparsePoints(destination, 'file'); }
  catch { refuse('AION_UPDATE_RELEASE_ARTIFACT_UNSAFE'); }
  const metadata = await lstat(destination).catch(() => refuse('AION_UPDATE_RELEASE_ARTIFACT_UNSAFE'));
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || metadata.size !== expectedSize) {
    refuse('AION_UPDATE_RELEASE_ARTIFACT_UNSAFE');
  }
}

async function assertOrdinaryDirectory(directory: string): Promise<void> {
  if (!isAbsolute(directory)) refuse('AION_UPDATE_RELEASE_DOWNLOAD_ROOT_INVALID');
  try { await assertAionUpdatePathWithoutReparsePoints(directory, 'directory'); }
  catch { refuse('AION_UPDATE_RELEASE_DOWNLOAD_ROOT_INVALID'); }
}

/**
 * Downloads the exact V3 receipt and transactional ZIP for a V1-verified release.
 * The receipt remains untrusted until the Containment Service verifies its signature.
 */
export async function fetchAionTransactionalReleasePackage(
  release: AionReleasePayload,
  downloadRoot: string,
  fetcher: FetchLike = (url, init) => globalThis.fetch(url, init),
): Promise<AionTransactionalReleasePackage> {
  if (release.repository !== REPOSITORY || release.platform !== 'win32' || release.architecture !== 'x64'
    || release.distribution !== 'windows-nsis' || release.tag !== `v${release.version}`
    || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/.test(release.version)
    || !/^[a-f0-9]{40}$/.test(release.sourceCommit)
    || release.artifact.name !== `AION-MCP-Gateway-Setup-${release.version}.exe`
    || !/^[a-f0-9]{64}$/.test(release.artifact.sha256) || !Number.isSafeInteger(release.artifact.sizeBytes)
    || release.artifact.sizeBytes < 1 || release.artifact.sizeBytes > MAX_ARTIFACT_BYTES) {
    refuse('AION_UPDATE_RELEASE_IDENTITY_INVALID');
  }
  await assertOrdinaryDirectory(downloadRoot);
  const metadataUrl = `${API_ROOT}/repos/${REPOSITORY}/releases/tags/${encodeURIComponent(release.tag)}`;
  const metadataResponse = await fetcher(metadataUrl, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!metadataResponse.ok) refuse('AION_UPDATE_RELEASE_LOOKUP_FAILED');
  validateResponseUrl(metadataResponse, metadataUrl);
  const metadataBytes = await readBounded(metadataResponse, MAX_RELEASE_METADATA_BYTES);
  let metadata: unknown;
  try { metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes)) as unknown; }
  catch { return refuse('AION_UPDATE_RELEASE_METADATA_INVALID'); }
  const assets = requireTransactionalAssets(metadata, release);

  const receiptResponse = await fetchGithubAsset(assets.receipt.url, fetcher);
  const receiptEnvelope = await readBounded(receiptResponse, MAX_RECEIPT_BYTES, assets.receipt.size);
  const receiptIdentity = inspectUntrustedAionV3Receipt(receiptEnvelope, {
    repository: REPOSITORY,
    tag: release.tag,
    version: release.version,
    sourceCommit: release.sourceCommit,
  });
  if (receiptIdentity.artifactName !== assets.artifact.name || receiptIdentity.artifactSizeBytes !== assets.artifact.size) {
    refuse('AION_UPDATE_RELEASE_RECEIPT_ASSET_MISMATCH');
  }
  const downloadDirectory = await mkdtemp(join(resolve(downloadRoot), 'aion-transactional-release-'));
  const artifactPath = join(downloadDirectory, assets.artifact.name);
  try {
    const artifactResponse = await fetchGithubAsset(assets.artifact.url, fetcher);
    await downloadVerifiedArtifact(artifactResponse, artifactPath, receiptIdentity.artifactSizeBytes, receiptIdentity.artifactSha256);
    return { release, receiptEnvelope, artifactPath, downloadDirectory, receiptIdentity };
  } catch (error) {
    await rm(downloadDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Joins a release already accepted by fetchVerifiedAionRelease to the existing
 * Service Adapter and package staging path. It never invokes Electron install.
 */
export async function runAionVerifiedTransactionalReleaseHandoff(
  input: AionVerifiedTransactionalHandoffInput,
): Promise<AionVerifiedTransactionalHandoffResult> {
  const fetcher = input.fetcher ?? ((url: string, init: RequestInit): Promise<Response> => globalThis.fetch(url, init));
  const downloaded = await fetchAionTransactionalReleasePackage(input.verifiedRelease, input.downloadRoot, fetcher);
  try {
    const handoff = await runAionWindowsTransactionalHandoff({
      release: {
        repository: REPOSITORY,
        tag: input.verifiedRelease.tag,
        version: input.verifiedRelease.version,
        sourceCommit: input.verifiedRelease.sourceCommit,
      },
      receiptEnvelope: downloaded.receiptEnvelope,
      artifactPath: downloaded.artifactPath,
      stagingRoot: input.stagingRoot,
      bridge: input.bridge,
      requestId: input.requestId,
      tunnel: input.tunnel,
    });
    return { release: input.verifiedRelease, handoff, legacyInstallerInvoked: false };
  } finally {
    const prefix = `${resolve(input.downloadRoot)}${process.platform === 'win32' ? '\\' : '/'}aion-transactional-release-`;
    if (!resolve(downloaded.downloadDirectory).startsWith(prefix)) refuse('AION_UPDATE_RELEASE_DOWNLOAD_ROOT_INVALID');
    await rm(downloaded.downloadDirectory, { recursive: true, force: true });
  }
}
