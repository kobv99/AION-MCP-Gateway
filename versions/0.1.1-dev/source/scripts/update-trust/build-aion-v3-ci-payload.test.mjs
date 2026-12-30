import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createUnsignedAionV3CiPayload } from './build-aion-v3-ci-payload.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');

test('creates an unsigned, source- and artifact-bound V3 CI qualification payload', () => {
  const version = '0.1.2-beta.1';
  const sourceCommit = 'a'.repeat(40);
  const artifact = {
    name: `AION-MCP-Gateway-Update-${version}-win32-x64.zip`,
    sha256: digest('synthetic transactional package'),
    sizeBytes: 1234,
  };
  const payload = createUnsignedAionV3CiPayload({ version, sourceCommit, artifact, sequence: 7, nowSeconds: 1_800_000_000 });
  assert.equal(payload.repository, 'https://github.com/kobv99/AION-MCP-Gateway');
  assert.equal(payload.release.tag, `v${version}`);
  assert.equal(payload.sourceCommit, sourceCommit);
  assert.equal(payload.artifact.sha256, artifact.sha256);
  assert.equal(payload.artifact.sizeBytes, String(artifact.sizeBytes));
  assert.equal(payload.signingKeyIdentity.keyId, 'ci-unsigned');
  assert.equal(payload.release.sequence, '7');
  assert.equal(payload.expiresAt, '1800086400');
  assert.equal(Object.hasOwn(payload, 'signature'), false);
});

test('refuses an unsigned CI payload with an NSIS artifact or malformed revision', () => {
  assert.throws(() => createUnsignedAionV3CiPayload({
    version: '0.1.2-beta.1', sourceCommit: 'bad', sequence: 1, nowSeconds: 1_800_000_000,
    artifact: { name: 'AION-MCP-Gateway-Setup-0.1.2-beta.1.exe', sha256: 'b'.repeat(64), sizeBytes: 1234 },
  }), /AION_CI_UNSIGNED_PAYLOAD_INPUT_INVALID/);
});
