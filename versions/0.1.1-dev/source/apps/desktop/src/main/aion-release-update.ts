import { createHash, createPublicKey, verify } from 'node:crypto';

const REPOSITORY = 'kobv99/AION-MCP-Gateway';
const RELEASE_DOMAIN = Buffer.from('aion-mcp-gateway.update-release.v1\0', 'ascii');
const MAX_RELEASE_METADATA_BYTES = 1_048_576;
const MAX_ENVELOPE_BYTES = 65_536;
const MAX_ARTIFACT_BYTES = 2_147_483_648;

const RELEASE_ROOT = Object.freeze({
  keyId: 'aion-update-release-2026-12',
  algorithm: 'ecdsa-p256-sha256-p1363',
  spkiBase64: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEx2ZRW+Oh97Edt/p5rjQraV11Shmhnha4DzV3W1uc+46R7Ijwd2SMj5+vuoQzB+P4i08hcTIkANnX67vU+dX/rw==',
  spkiSha256: 'c67a75385e05afc95ec9e5d4f9ece79e7030029aa123b3753520a94474ea5720',
  notBefore: 1_798_011_826n,
  expiresAt: 1_861_170_226n,
});

export interface AionReleaseArtifactIdentity {
  readonly name: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface AionReleasePayload {
  readonly protocol: 'aion-mcp-gateway.update-release.v1';
  readonly repository: typeof REPOSITORY;
  readonly tag: string;
  readonly version: string;
  readonly sourceCommit: string;
  readonly platform: 'win32';
  readonly architecture: 'x64';
  readonly distribution: 'windows-nsis';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly artifact: AionReleaseArtifactIdentity;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function refuse(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function decodeCanonicalBase64(value: unknown, maximumBytes: number): Buffer {
  if (typeof value !== 'string' || value.length === 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    refuse('AION_UPDATE_RELEASE_BASE64_INVALID');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maximumBytes || bytes.toString('base64') !== value) refuse('AION_UPDATE_RELEASE_BASE64_INVALID');
  return bytes;
}

function parseVersion(value: unknown): { readonly major: bigint; readonly minor: bigint; readonly patch: bigint; readonly prerelease: readonly string[] | null } {
  if (typeof value !== 'string') refuse('AION_UPDATE_RELEASE_VERSION_INVALID');
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[A-Za-z-][0-9A-Za-z-]*))*))?$/.exec(value);
  if (match === null) refuse('AION_UPDATE_RELEASE_VERSION_INVALID');
  return {
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    prerelease: match[4] === undefined ? null : match[4].split('.'),
  };
}

function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (const [first, second] of [[a.major, b.major], [a.minor, b.minor], [a.patch, b.patch]] as const) {
    if (first !== second) return first > second ? 1 : -1;
  }
  if (a.prerelease === null || b.prerelease === null) {
    if (a.prerelease === b.prerelease) return 0;
    return a.prerelease === null ? 1 : -1;
  }
  const count = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index++) {
    const first = a.prerelease[index]!;
    const second = b.prerelease[index]!;
    if (first === second) continue;
    const firstNumeric = /^(?:0|[1-9][0-9]*)$/.test(first);
    const secondNumeric = /^(?:0|[1-9][0-9]*)$/.test(second);
    if (firstNumeric && secondNumeric) return BigInt(first) > BigInt(second) ? 1 : -1;
    if (firstNumeric !== secondNumeric) return firstNumeric ? -1 : 1;
    return first > second ? 1 : -1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length > b.prerelease.length ? 1 : -1;
}

async function readBounded(response: Response, maximumBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maximumBytes) {
    refuse('AION_UPDATE_RELEASE_RESPONSE_TOO_LARGE');
  }
  const reader = response.body?.getReader();
  if (reader === undefined) refuse('AION_UPDATE_RELEASE_RESPONSE_EMPTY');
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = Buffer.from(item.value);
      total += chunk.length;
      if (total > maximumBytes) refuse('AION_UPDATE_RELEASE_RESPONSE_TOO_LARGE');
      chunks.push(chunk);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (total === 0) refuse('AION_UPDATE_RELEASE_RESPONSE_EMPTY');
  return Buffer.concat(chunks, total);
}

function readStrictJson(bytes: Buffer): unknown {
  if (bytes.length === 0 || bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    refuse('AION_UPDATE_RELEASE_JSON_INVALID');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    refuse('AION_UPDATE_RELEASE_JSON_INVALID');
  }
  try {
    return JSON.parse(text);
  } catch {
    refuse('AION_UPDATE_RELEASE_JSON_INVALID');
  }
}

function requireTrustedPublicKey(now: bigint): ReturnType<typeof createPublicKey> {
  const spki = decodeCanonicalBase64(RELEASE_ROOT.spkiBase64, 1024);
  if (createHash('sha256').update(spki).digest('hex') !== RELEASE_ROOT.spkiSha256
    || now < RELEASE_ROOT.notBefore || now >= RELEASE_ROOT.expiresAt) {
    refuse('AION_UPDATE_RELEASE_ROOT_UNAVAILABLE');
  }
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch {
    refuse('AION_UPDATE_RELEASE_ROOT_INVALID');
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    || !key.export({ format: 'der', type: 'spki' }).equals(spki)) {
    refuse('AION_UPDATE_RELEASE_ROOT_INVALID');
  }
  return key;
}

function authenticateEnvelope(bytes: Buffer, expectedVersion: string, currentVersion: string, now: bigint): AionReleasePayload {
  const envelopeValue = readStrictJson(bytes);
  if (!isRecord(envelopeValue) || !hasExactKeys(envelopeValue, ['protocol', 'keyId', 'payload', 'signature'])
    || envelopeValue.protocol !== 1 || envelopeValue.keyId !== RELEASE_ROOT.keyId) {
    refuse('AION_UPDATE_RELEASE_ENVELOPE_INVALID');
  }
  const payloadBytes = decodeCanonicalBase64(envelopeValue.payload, MAX_ENVELOPE_BYTES);
  const signature = decodeCanonicalBase64(envelopeValue.signature, 64);
  if (signature.length !== 64) refuse('AION_UPDATE_RELEASE_SIGNATURE_INVALID');
  const publicKey = requireTrustedPublicKey(now);
  if (!verify('sha256', Buffer.concat([RELEASE_DOMAIN, payloadBytes]), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)) {
    refuse('AION_UPDATE_RELEASE_SIGNATURE_INVALID');
  }

  const payloadValue = readStrictJson(payloadBytes);
  const payloadKeys = ['protocol', 'repository', 'tag', 'version', 'sourceCommit', 'platform', 'architecture', 'distribution', 'issuedAt', 'expiresAt', 'artifact'] as const;
  if (!isRecord(payloadValue) || !hasExactKeys(payloadValue, payloadKeys)
    || payloadValue.protocol !== 'aion-mcp-gateway.update-release.v1'
    || payloadValue.repository !== REPOSITORY
    || payloadValue.platform !== 'win32'
    || payloadValue.architecture !== 'x64'
    || payloadValue.distribution !== 'windows-nsis') {
    refuse('AION_UPDATE_RELEASE_PAYLOAD_INVALID');
  }
  if (!Buffer.from(JSON.stringify(payloadValue), 'utf8').equals(payloadBytes)) refuse('AION_UPDATE_RELEASE_CANONICALIZATION_INVALID');
  const version = payloadValue.version;
  parseVersion(version);
  if (version !== expectedVersion || payloadValue.tag !== `v${version}` || compareVersions(version, currentVersion) <= 0
    || typeof payloadValue.sourceCommit !== 'string' || !/^[a-f0-9]{40}$/.test(payloadValue.sourceCommit)) {
    refuse('AION_UPDATE_RELEASE_VERSION_MISMATCH');
  }
  if (typeof payloadValue.issuedAt !== 'string' || typeof payloadValue.expiresAt !== 'string'
    || !/^(?:0|[1-9][0-9]*)$/.test(payloadValue.issuedAt) || !/^(?:0|[1-9][0-9]*)$/.test(payloadValue.expiresAt)) {
    refuse('AION_UPDATE_RELEASE_TIME_INVALID');
  }
  const issuedAt = BigInt(payloadValue.issuedAt);
  const expiresAt = BigInt(payloadValue.expiresAt);
  if (issuedAt < RELEASE_ROOT.notBefore || issuedAt >= RELEASE_ROOT.expiresAt || expiresAt <= issuedAt
    || expiresAt > RELEASE_ROOT.expiresAt || now + 300n < issuedAt || now >= expiresAt || expiresAt - issuedAt > 31_536_000n) {
    refuse('AION_UPDATE_RELEASE_TIME_INVALID');
  }
  if (!isRecord(payloadValue.artifact) || !hasExactKeys(payloadValue.artifact, ['name', 'sha256', 'sizeBytes'])
    || payloadValue.artifact.name !== `AION-MCP-Gateway-Setup-${version}.exe`
    || typeof payloadValue.artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(payloadValue.artifact.sha256)
    || !Number.isSafeInteger(payloadValue.artifact.sizeBytes) || (payloadValue.artifact.sizeBytes as number) <= 0
    || (payloadValue.artifact.sizeBytes as number) > MAX_ARTIFACT_BYTES) {
    refuse('AION_UPDATE_RELEASE_ARTIFACT_INVALID');
  }
  return payloadValue as unknown as AionReleasePayload;
}

function requireGithubRelease(value: unknown, version: string): { readonly manifestUrl: string; readonly manifestSize: number } {
  if (!isRecord(value) || value.tag_name !== `v${version}` || value.draft !== false
    || value.prerelease !== version.includes('-') || !Array.isArray(value.assets)) {
    refuse('AION_UPDATE_RELEASE_NOT_PUBLISHED');
  }
  const matches = value.assets.filter((asset) => isRecord(asset) && asset.name === 'AION-RELEASE.json');
  if (matches.length !== 1) refuse('AION_UPDATE_RELEASE_MANIFEST_MISSING');
  const asset = matches[0];
  if (!isRecord(asset) || !Number.isSafeInteger(asset.id) || (asset.id as number) <= 0
    || !Number.isSafeInteger(asset.size) || (asset.size as number) <= 0 || (asset.size as number) > MAX_ENVELOPE_BYTES
    || typeof asset.url !== 'string') {
    refuse('AION_UPDATE_RELEASE_MANIFEST_INVALID');
  }
  const url = new URL(asset.url);
  if (url.protocol !== 'https:' || url.hostname !== 'api.github.com' || url.port !== '' || url.username !== '' || url.password !== ''
    || url.pathname !== `/repos/${REPOSITORY}/releases/assets/${asset.id}` || url.search !== '' || url.hash !== '') {
    refuse('AION_UPDATE_RELEASE_MANIFEST_URL_INVALID');
  }
  return { manifestUrl: url.toString(), manifestSize: asset.size as number };
}

export async function fetchVerifiedAionRelease(
  version: string,
  currentVersion: string,
  fetcher: FetchLike = (url, init) => globalThis.fetch(url, init),
): Promise<AionReleasePayload> {
  parseVersion(version);
  parseVersion(currentVersion);
  if (compareVersions(version, currentVersion) <= 0) refuse('AION_UPDATE_RELEASE_VERSION_NOT_NEWER');
  const tag = `v${version}`;
  const response = await fetcher(`https://api.github.com/repos/${REPOSITORY}/releases/tags/${encodeURIComponent(tag)}`, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) refuse('AION_UPDATE_RELEASE_LOOKUP_FAILED');
  const releaseBytes = await readBounded(response, MAX_RELEASE_METADATA_BYTES);
  const manifest = requireGithubRelease(readStrictJson(releaseBytes), version);
  const envelopeResponse = await fetcher(manifest.manifestUrl, {
    headers: { Accept: 'application/octet-stream', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  });
  if (!envelopeResponse.ok) refuse('AION_UPDATE_RELEASE_MANIFEST_DOWNLOAD_FAILED');
  const finalUrl = new URL(envelopeResponse.url);
  if (finalUrl.protocol !== 'https:' || !['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(finalUrl.hostname)
    || finalUrl.username !== '' || finalUrl.password !== '') {
    refuse('AION_UPDATE_RELEASE_MANIFEST_REDIRECT_INVALID');
  }
  const envelopeBytes = await readBounded(envelopeResponse, MAX_ENVELOPE_BYTES);
  if (envelopeBytes.length !== manifest.manifestSize) refuse('AION_UPDATE_RELEASE_MANIFEST_SIZE_MISMATCH');
  return authenticateEnvelope(envelopeBytes, version, currentVersion, BigInt(Math.floor(Date.now() / 1000)));
}
