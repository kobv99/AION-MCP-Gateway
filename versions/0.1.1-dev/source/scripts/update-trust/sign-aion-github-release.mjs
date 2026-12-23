import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOMAIN = Buffer.from('aion-mcp-gateway.update-release.v1\0', 'ascii');
const KEY_ID = 'aion-update-release-2026-12';
const MAX_ARTIFACT_BYTES = 2_147_483_648;
const MAX_VALIDITY_SECONDS = 31_536_000n;

function refuse(code) {
  throw new Error(code);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseVersion(value) {
  if (typeof value !== 'string'
    || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[A-Za-z-][0-9A-Za-z-]*))*))?$/.test(value)) {
    refuse('AION_RELEASE_VERSION_INVALID');
  }
  return value;
}

async function hashArtifact(filePath, expectedName) {
  if (path.basename(filePath) !== expectedName || !path.isAbsolute(filePath)) refuse('AION_RELEASE_ARTIFACT_PATH_INVALID');
  const metadata = await lstat(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > MAX_ARTIFACT_BYTES) {
    refuse('AION_RELEASE_ARTIFACT_INVALID');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath, { flags: 'r' })) hash.update(chunk);
  const after = await lstat(filePath);
  if (!after.isFile() || after.isSymbolicLink() || after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs
    || after.ino !== metadata.ino) refuse('AION_RELEASE_ARTIFACT_CHANGED');
  return { name: expectedName, sha256: hash.digest('hex'), sizeBytes: metadata.size };
}

function parseArgs(argv) {
  const result = Object.create(null);
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!['--version', '--artifact', '--source-commit', '--output'].includes(name) || value === undefined || Object.hasOwn(result, name)) {
      refuse('AION_RELEASE_ARGUMENTS_INVALID');
    }
    result[name] = value;
  }
  if (Object.keys(result).length !== 4) refuse('AION_RELEASE_ARGUMENTS_INVALID');
  return result;
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== 'kobv99/AION-MCP-Gateway'
    || process.env.GITHUB_REF !== 'refs/heads/dev' || process.env.AION_UPDATE_RELEASE_PRIVATE_KEY_PEM === undefined) {
    refuse('AION_RELEASE_SIGNING_CONTEXT_INVALID');
  }
  const args = parseArgs(process.argv.slice(2));
  const version = parseVersion(args['--version']);
  if (typeof args['--source-commit'] !== 'string' || !/^[a-f0-9]{40}$/.test(args['--source-commit'])) refuse('AION_RELEASE_SOURCE_INVALID');
  if (!path.isAbsolute(args['--output']) || path.basename(args['--output']) !== 'AION-RELEASE.json') refuse('AION_RELEASE_OUTPUT_INVALID');

  const policyPath = fileURLToPath(new URL('../../config/update-release-policy.json', import.meta.url));
  const policy = JSON.parse(await readFile(policyPath, 'utf8'));
  const roots = policy?.roots;
  const matches = Array.isArray(roots) ? roots.filter((root) => root?.keyId === KEY_ID) : [];
  if (matches.length !== 1) refuse('AION_RELEASE_ROOT_NOT_CONFIGURED');
  const root = matches[0];
  if (root.algorithm !== 'ecdsa-p256-sha256-p1363' || root.revoked !== false || !Array.isArray(root.roles)
    || !root.roles.includes('release') || typeof root.spkiBase64 !== 'string' || !/^[a-f0-9]{64}$/.test(root.spkiSha256)
    || !/^(?:0|[1-9][0-9]*)$/.test(root.notBefore) || !/^(?:0|[1-9][0-9]*)$/.test(root.expiresAt)) {
    refuse('AION_RELEASE_ROOT_INVALID');
  }
  const privateKey = createPrivateKey(process.env.AION_UPDATE_RELEASE_PRIVATE_KEY_PEM);
  const publicKey = createPublicKey(privateKey);
  const publicSpki = publicKey.export({ format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    || publicSpki.toString('base64') !== root.spkiBase64 || sha256(publicSpki) !== root.spkiSha256) {
    refuse('AION_RELEASE_PRIVATE_KEY_MISMATCH');
  }

  const issuedAt = BigInt(Math.floor(Date.now() / 1000));
  const rootNotBefore = BigInt(root.notBefore);
  const rootExpiresAt = BigInt(root.expiresAt);
  const expiresAt = issuedAt + MAX_VALIDITY_SECONDS < rootExpiresAt ? issuedAt + MAX_VALIDITY_SECONDS : rootExpiresAt;
  if (issuedAt < rootNotBefore || issuedAt >= rootExpiresAt || expiresAt <= issuedAt) refuse('AION_RELEASE_ROOT_OUTSIDE_VALIDITY');
  const artifactName = `AION-MCP-Gateway-Setup-${version}.exe`;
  const artifact = await hashArtifact(args['--artifact'], artifactName);
  const payload = {
    protocol: 'aion-mcp-gateway.update-release.v1',
    repository: 'kobv99/AION-MCP-Gateway',
    tag: `v${version}`,
    version,
    sourceCommit: args['--source-commit'],
    platform: 'win32',
    architecture: 'x64',
    distribution: 'windows-nsis',
    issuedAt: issuedAt.toString(),
    expiresAt: expiresAt.toString(),
    artifact,
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = sign('sha256', Buffer.concat([DOMAIN, payloadBytes]), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  if (signature.length !== 64 || !verify('sha256', Buffer.concat([DOMAIN, payloadBytes]), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)) {
    refuse('AION_RELEASE_SELF_VERIFICATION_FAILED');
  }
  const envelope = Buffer.from(JSON.stringify({ protocol: 1, keyId: KEY_ID, payload: payloadBytes.toString('base64'), signature: signature.toString('base64') }), 'utf8');
  if (envelope.length > 65_536) refuse('AION_RELEASE_ENVELOPE_TOO_LARGE');
  await writeFile(args['--output'], envelope, { flag: 'wx', mode: 0o600 });
  process.stdout.write(`Signed AION Windows release metadata for v${version}; artifact SHA-256 ${artifact.sha256}\n`);
}

await main();
