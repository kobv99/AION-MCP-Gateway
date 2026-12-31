import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildAionV3CiPayload, createUnsignedAionV3CiPayload } from './build-aion-v3-ci-payload.mjs';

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

async function generatedBuildFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aion-v3-ci-payload-'));
  const sourceRoot = path.join(root, 'versions/0.1.1-dev/source');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repositoryFiles = new Map([
    ['.gitignore', 'versions/0.1.1-dev/source/apps/desktop/build/\nversions/0.1.1-dev/source/apps/desktop/dist/\n'],
    ['apps/desktop/src/main/update-worker-integrity.generated.ts', 'outside-source duplicate identity\n'],
  ]);
  const initialFiles = new Map([
    ['package.json', '{"version":"0.1.2-beta.1"}\n'],
    ['apps/desktop/build/native-containment/aion-containment.exe', 'initial helper'],
    ['apps/desktop/build/native-containment/aion-containment-pin.node', 'initial pin'],
    ['apps/desktop/build/native-containment/process-runtime.mjs', 'initial runtime'],
    ['apps/desktop/build/update-worker/aion-update-worker.exe', 'initial worker'],
    ['packages/capabilities/src/windows-capability-bridge.ps1', 'initial bridge'],
    ['packages/capabilities/src/containment-integrity.generated.ts', 'initial containment identity\n'],
    ['packages/capabilities/src/windows-capability-integrity.generated.ts', 'initial bridge identity\n'],
    ['apps/desktop/src/main/update-worker-integrity.generated.ts', 'initial worker identity\n'],
  ]);
  for (const [relativePath, contents] of repositoryFiles) {
    const filename = path.join(root, relativePath);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, contents);
  }
  for (const [relativePath, contents] of initialFiles) {
    const filename = path.join(sourceRoot, relativePath);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, contents);
  }
  const git = (args, cwd = root) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '--quiet']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'user.name', 'AION Test Fixture']);
  git(['config', 'user.email', 'aion-test-fixture@example.invalid']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'fixture baseline']);
  const sourceCommit = git(['rev-parse', 'HEAD']);

  const buildFiles = new Map([
    ['apps/desktop/build/native-containment/aion-containment.exe', Buffer.from('fixture helper output')],
    ['apps/desktop/build/native-containment/aion-containment-pin.node', Buffer.from('fixture pin output')],
    ['apps/desktop/build/native-containment/process-runtime.mjs', Buffer.from('fixture runtime output')],
    ['apps/desktop/build/update-worker/aion-update-worker.exe', Buffer.from('fixture worker output')],
  ]);
  const buildIdentity = new Map([...buildFiles].map(([relativePath, contents]) => [relativePath, {
    sha256: digest(contents), sizeBytes: contents.length,
  }]));
  const bridgeBytes = await readFile(path.join(sourceRoot, 'packages/capabilities/src/windows-capability-bridge.ps1'));
  buildIdentity.set('packages/capabilities/src/windows-capability-bridge.ps1', {
    sha256: digest(bridgeBytes), sizeBytes: bridgeBytes.length,
  });
  const helper = buildIdentity.get('apps/desktop/build/native-containment/aion-containment.exe');
  const pin = buildIdentity.get('apps/desktop/build/native-containment/aion-containment-pin.node');
  const runtime = buildIdentity.get('apps/desktop/build/native-containment/process-runtime.mjs');
  const worker = buildIdentity.get('apps/desktop/build/update-worker/aion-update-worker.exe');
  const bridge = buildIdentity.get('packages/capabilities/src/windows-capability-bridge.ps1');
  const generatedFiles = new Map([
    ['packages/capabilities/src/containment-integrity.generated.ts',
      `export const CONTAINMENT_HELPER_SHA256 = '${helper.sha256}' as const;\nexport const CONTAINMENT_PIN_SHA256 = '${pin.sha256}' as const;\nexport const CONTAINMENT_RUNTIME_SHA256 = '${runtime.sha256}' as const;\n`],
    ['apps/desktop/src/main/update-worker-integrity.generated.ts',
      `export const UPDATE_WORKER_SHA256 = '${worker.sha256}' as const;\nexport const UPDATE_WORKER_PIN_SHA256 = '${pin.sha256}' as const;\nexport const UPDATE_WORKER_BUILD_ID = 'aion-update-worker-bootstrap-v1' as const;\nexport const UPDATE_WORKER_PROTOCOL = 1 as const;\n`],
    ['packages/capabilities/src/windows-capability-integrity.generated.ts',
      `// Generated by apps/desktop/scripts/write-capability-integrity.mjs.\nexport const WINDOWS_CAPABILITY_BRIDGE_SHA256 = '${bridge.sha256}' as const;\nexport const WINDOWS_CAPABILITY_BRIDGE_SIZE_BYTES = ${bridge.sizeBytes} as const;\n`],
  ]);
  for (const [relativePath, contents] of [...buildFiles, ...generatedFiles]) {
    const filename = path.join(sourceRoot, relativePath);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, contents);
  }

  const version = '0.1.2-beta.1';
  const outputDirectory = path.join(sourceRoot, 'apps/desktop/dist/installers');
  await mkdir(outputDirectory, { recursive: true });
  const artifactName = `AION-MCP-Gateway-Update-${version}-win32-x64.zip`;
  const artifactBytes = Buffer.from('synthetic service-compatible ZIP fixture');
  await writeFile(path.join(outputDirectory, artifactName), artifactBytes);
  const workingTreeChangesAtEvidence = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean).sort();
  await writeFile(path.join(outputDirectory, 'PROVENANCE.json'), `${JSON.stringify({
    schemaVersion: 1,
    product: 'aion-mcp-gateway',
    version,
    platform: 'win32',
    arch: 'x64',
    source: { repository: 'https://github.com/kobv99/AION-MCP-Gateway', commit: sourceCommit, dirty: false },
    build: { workingTreeDirtyAtEvidence: workingTreeChangesAtEvidence.length > 0, workingTreeChangesAtEvidence },
    updatePayload: { name: artifactName, sha256: digest(artifactBytes), sizeBytes: artifactBytes.length },
  })}\n`);
  return { root, sourceRoot, repositoryRoot: root, outputDirectory, sourceCommit, git };
}

async function withGithubEnvironment(sourceCommit, callback) {
  const names = ['GITHUB_ACTIONS', 'GITHUB_SHA', 'GITHUB_RUN_NUMBER', 'AION_SOURCE_DIRTY_AT_START'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.GITHUB_ACTIONS = 'true';
  process.env.GITHUB_SHA = sourceCommit;
  process.env.GITHUB_RUN_NUMBER = '7';
  process.env.AION_SOURCE_DIRTY_AT_START = '0';
  try { return await callback(); }
  finally {
    for (const name of names) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('builds unsigned V3 evidence after validating only native build-generated source changes', async (t) => {
  const fixture = await generatedBuildFixture(t);
  const generatedStatus = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
    cwd: fixture.repositoryRoot, encoding: 'utf8',
  }).split('\0').filter(Boolean).sort();
  assert.deepEqual(generatedStatus, [
    ' M versions/0.1.1-dev/source/apps/desktop/src/main/update-worker-integrity.generated.ts',
    ' M versions/0.1.1-dev/source/packages/capabilities/src/containment-integrity.generated.ts',
    ' M versions/0.1.1-dev/source/packages/capabilities/src/windows-capability-integrity.generated.ts',
  ]);
  const nestedStatus = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
    cwd: fixture.sourceRoot, encoding: 'utf8',
  }).split('\0').filter(Boolean).sort();
  assert.deepEqual(nestedStatus, generatedStatus, 'nested source status must retain repository-relative path identity');
  await withGithubEnvironment(fixture.sourceCommit, async () => {
    const result = await buildAionV3CiPayload({
      repositoryRoot: fixture.sourceRoot,
      installerDirectory: fixture.outputDirectory,
      nowSeconds: 1_800_000_000,
      onDiagnostic: (diagnostic) => t.diagnostic(`AION_CI_DIAGNOSTIC=${JSON.stringify(diagnostic)}`),
    });
    assert.equal(result.metadata.productionUsable, false);
    assert.equal(result.metadata.generatedSourceMutationEvidence.cleanAtCheckout, true);
    assert.equal(result.metadata.generatedSourceMutationEvidence.validatedAgainstBuildOutputs, true);
    assert.equal(result.metadata.generatedSourceMutationEvidence.changedPaths.length, 3);
    assert.deepEqual(result.metadata.generatedSourceMutationEvidence.generatedOutputs.map((item) => item.path),
      result.metadata.generatedSourceMutationEvidence.changedPaths);
    assert.equal(JSON.parse(await readFile(result.payloadPath, 'utf8')).sourceCommit, fixture.sourceCommit);
  });
});

test('continues to reject source edits outside the validated generated-output set', async (t) => {
  const fixture = await generatedBuildFixture(t);
  await writeFile(path.join(fixture.repositoryRoot, 'apps/desktop/src/main/update-worker-integrity.generated.ts'),
    '{"fixtureCredential":"diagnostic-must-not-print"}\n');
  await withGithubEnvironment(fixture.sourceCommit, async () => {
    const emitted = [];
    await assert.rejects(buildAionV3CiPayload({
      repositoryRoot: fixture.sourceRoot,
      installerDirectory: fixture.outputDirectory,
      nowSeconds: 1_800_000_000,
      onDiagnostic: (diagnostic) => emitted.push(diagnostic),
    }), (error) => {
      assert.equal(error.message, 'AION_CI_SOURCE_TREE_DIRTY');
      return true;
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].code, 'AION_CI_SOURCE_TREE_DIRTY');
    const unexpected = emitted[0].diagnostics.find((item) => item.path === 'apps/desktop/src/main/update-worker-integrity.generated.ts');
    assert.equal(unexpected.validationFailureCategory, 'outside_source_root');
    assert.equal(unexpected.normalizedSourceRelativePath, null);
    assert.equal(unexpected.allowlistDecision, 'deny');
    assert.equal(emitted[0].diagnostics.filter((item) => item.allowlistDecision === 'deny').length, 1);
    assert.equal(JSON.stringify(emitted).includes('diagnostic-must-not-print'), false);
  });
});

test('reports generated identity mismatch path and digests while preserving the original CI failure code', async (t) => {
  const fixture = await generatedBuildFixture(t);
  const relativePath = 'packages/capabilities/src/containment-integrity.generated.ts';
  await writeFile(path.join(fixture.sourceRoot, relativePath), 'export const CONTAINMENT_HELPER_SHA256 = \'wrong\';\n');
  await withGithubEnvironment(fixture.sourceCommit, async () => {
    const emitted = [];
    await assert.rejects(buildAionV3CiPayload({
      repositoryRoot: fixture.sourceRoot,
      installerDirectory: fixture.outputDirectory,
      nowSeconds: 1_800_000_000,
      onDiagnostic: (diagnostic) => emitted.push(diagnostic),
    }), (error) => {
      assert.equal(error.message, 'AION_CI_GENERATED_SOURCE_IDENTITY_MISMATCH');
      return true;
    });
    assert.equal(emitted[0].code, 'AION_CI_GENERATED_SOURCE_IDENTITY_MISMATCH');
    assert.deepEqual(emitted[0].diagnostics[0], {
      path: relativePath,
      validationFailureCategory: 'generated_identity_mismatch',
      expectedDigest: emitted[0].diagnostics[0].expectedDigest,
      actualDigest: emitted[0].diagnostics[0].actualDigest,
      expectedSizeBytes: emitted[0].diagnostics[0].expectedSizeBytes,
      actualSizeBytes: Buffer.byteLength('export const CONTAINMENT_HELPER_SHA256 = \'wrong\';\n'),
      actualRawDigest: emitted[0].diagnostics[0].actualRawDigest,
      generatedOutputOrigin: 'apps/desktop/scripts/prepare-containment-runtime.mjs',
      allowlistDecision: 'content_check_failed',
    });
    assert.match(emitted[0].diagnostics[0].expectedDigest, /^[a-f0-9]{64}$/);
    assert.match(emitted[0].diagnostics[0].actualDigest, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(emitted).includes('wrong'), false);
    const outputNames = await readdir(fixture.outputDirectory);
    assert.equal(outputNames.includes('AION-RELEASE-V3.payload.ci-unsigned.json'), false,
      'release evidence must not be emitted when generated identity validation fails');
    assert.equal(outputNames.includes('AION-RELEASE-V3.payload.ci-unsigned.meta.json'), false,
      'qualification metadata must not be emitted when generated identity validation fails');
  });
});

test('refuses a non-clean checkout baseline before evaluating generated-output exceptions', async (t) => {
  const fixture = await generatedBuildFixture(t);
  await withGithubEnvironment(fixture.sourceCommit, async () => {
    process.env.AION_SOURCE_DIRTY_AT_START = '1';
    const emitted = [];
    await assert.rejects(buildAionV3CiPayload({
      repositoryRoot: fixture.sourceRoot,
      installerDirectory: fixture.outputDirectory,
      nowSeconds: 1_800_000_000,
      onDiagnostic: (diagnostic) => emitted.push(diagnostic),
    }), /AION_CI_SOURCE_BASELINE_NOT_CLEAN/);
    assert.deepEqual(emitted, []);
  });
});
