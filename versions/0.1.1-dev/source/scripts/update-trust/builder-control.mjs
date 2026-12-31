import { execFileSync, spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { appendFile, copyFile, lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseStrictJson } from './release-envelope.mjs';
import { readBoundedFile, windowsCanonicalFileIdentityEvidence } from './verify-build-evidence.mjs';

const repository = 'engasnm111/lnwjud';
const generatedFiles = new Set(['packages/capabilities/src/containment-integrity.generated.ts',
  'packages/capabilities/src/windows-capability-integrity.generated.ts', 'apps/desktop/src/main/update-worker-integrity.generated.ts']);
const generatedProducers = new Map([
  ['packages/capabilities/src/containment-integrity.generated.ts', 'apps/desktop/scripts/prepare-containment-runtime.mjs'],
  ['packages/capabilities/src/windows-capability-integrity.generated.ts', 'apps/desktop/scripts/write-capability-integrity.mjs'],
  ['apps/desktop/src/main/update-worker-integrity.generated.ts', 'apps/desktop/scripts/prepare-update-worker.mjs'],
]);
const controlRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
function refuse(diagnostics) {
  const error = new Error('UPDATE_BUILDER_EVIDENCE_REFUSED');
  if (diagnostics !== undefined) error.diagnostics = diagnostics;
  throw error;
}

function statusCategory(status) {
  if (status === '??') return 'untracked';
  if (status.includes('R')) return 'renamed';
  if (status.includes('C')) return 'copied';
  if (status.includes('D')) return 'deleted';
  if (status.includes('A')) return 'added';
  if (status.includes('U')) return 'conflicted';
  if (status.includes('M')) return status[0] === ' ' ? 'modified' : 'staged_or_mixed';
  return 'unsupported_status';
}

function safeErrorCode(error) {
  if (typeof error?.message === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)) return error.message;
  if (typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code)) return error.code;
  return 'FILE_VALIDATION_FAILED';
}

async function pathValidationEvidence(filename, maximum) {
  const resolved = path.resolve(filename);
  let info;
  try { info = await lstat(resolved); }
  catch (error) { return { exists: false, inspectionErrorCode: safeErrorCode(error) }; }
  let canonicalPathStatus = 'inspection_failed';
  let canonicalInspectionErrorCode;
  let canonicalFileIdentity;
  try {
    const canonical = await realpath(resolved);
    if (canonical === resolved) canonicalPathStatus = 'exact_match';
    else if (process.platform === 'win32') {
      const [requestedIdentity, canonicalIdentity] = await Promise.all([
        lstat(resolved, { bigint: true }), lstat(canonical, { bigint: true }),
      ]);
      canonicalFileIdentity = windowsCanonicalFileIdentityEvidence(resolved, canonical,
        requestedIdentity, canonicalIdentity);
      canonicalPathStatus = canonicalFileIdentity.accepted ? 'same_file_identity_alias' : 'identity_unconfirmed';
    } else canonicalPathStatus = 'different_path';
  } catch (error) { canonicalInspectionErrorCode = safeErrorCode(error); }
  return { exists: true, regularFile: info.isFile(), symbolicLink: info.isSymbolicLink(), hardLinkCount: info.nlink,
    sizeBytes: info.size, sizeLimitPassed: BigInt(info.size) <= maximum, canonicalPathStatus,
    ...(canonicalFileIdentity === undefined ? {} : { canonicalFileIdentity }),
    ...(canonicalInspectionErrorCode === undefined ? {} : { canonicalInspectionErrorCode }) };
}

function sourcePrefixSegments(sourceRootPrefix) {
  if (typeof sourceRootPrefix !== 'string' || sourceRootPrefix.includes('\\') || sourceRootPrefix.includes(':')
    || sourceRootPrefix.startsWith('/')) return null;
  const withoutTrailingSlash = sourceRootPrefix.endsWith('/') ? sourceRootPrefix.slice(0, -1) : sourceRootPrefix;
  if (withoutTrailingSlash === '') return [];
  const parts = withoutTrailingSlash.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts;
}

export function normalizeGitStatusPathToSource(relativePath, sourceRootPrefix = '') {
  const prefixParts = sourcePrefixSegments(sourceRootPrefix);
  if (prefixParts === null) return { ok: false, failureCategory: 'invalid_source_root_prefix', normalizedPath: null };
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    return { ok: false, failureCategory: 'empty_or_invalid_path', normalizedPath: null };
  }
  if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath) || relativePath.startsWith('\\')
    || relativePath.includes('\\') || relativePath.includes(':')) {
    return { ok: false, failureCategory: 'unsupported_path_form', normalizedPath: null };
  }
  const parts = relativePath.split('/');
  if (parts.some((part) => part === '..')) return { ok: false, failureCategory: 'parent_traversal', normalizedPath: null };
  if (parts.some((part) => part === '' || part === '.')) {
    return { ok: false, failureCategory: 'malformed_relative_path', normalizedPath: null };
  }
  if (parts.length <= prefixParts.length || prefixParts.some((part, index) => parts[index] !== part)) {
    return { ok: false, failureCategory: 'outside_source_root', normalizedPath: null };
  }
  return { ok: true, failureCategory: null, normalizedPath: parts.slice(prefixParts.length).join('/') };
}

function generatedChangeDiagnostic(relativePath, gitStatus, sourceRootPrefix, previousPath) {
  const normalized = normalizeGitStatusPathToSource(relativePath, sourceRootPrefix);
  const normalizedPath = normalized.ok ? normalized.normalizedPath : null;
  const generated = normalizedPath !== null && generatedFiles.has(normalizedPath);
  const generatedOutputOrigin = generated ? generatedProducers.get(normalizedPath) : null;
  const allowed = gitStatus === ' M' && generated;
  const validationFailureCategory = normalized.ok
    ? allowed ? 'allowlisted_generated_identity_change' : statusCategory(gitStatus)
    : normalized.failureCategory;
  const diagnostic = { path: relativePath || '<empty-relative-path>',
    ...(previousPath === undefined ? {} : { previousPath }),
    normalizedSourceRelativePath: normalizedPath,
    ...(previousPath === undefined ? {} : {
      normalizedPreviousSourceRelativePath: normalizeGitStatusPathToSource(previousPath, sourceRootPrefix).normalizedPath,
    }),
    validationFailureCategory, gitStatus, expectedStatus: generated ? ' M' : null,
    expectedIdentity: generated ? 'content derived from the pinned build inputs' : 'unchanged at checked-out HEAD',
    actualIdentity: { category: statusCategory(gitStatus), gitStatus }, generatedOutputOrigin,
    allowlistDecision: allowed ? 'allow' : 'deny' };
  if (!normalized.ok) diagnostic.pathNormalizationFailureCategory = normalized.failureCategory;
  return diagnostic;
}

export function inspectGeneratedChanges(status, { sourceRootPrefix = '' } = {}) {
  if (typeof status !== 'string') {
    return [{ path: '<invalid-status>', validationFailureCategory: 'malformed_status', gitStatus: null,
      normalizedSourceRelativePath: null, expectedStatus: null, expectedIdentity: 'valid NUL-delimited Git porcelain status',
      actualIdentity: 'invalid status value', generatedOutputOrigin: null, allowlistDecision: 'deny' }];
  }
  const prefix = sourcePrefixSegments(sourceRootPrefix);
  if (prefix === null) {
    return [{ path: '<invalid-source-root-prefix>', validationFailureCategory: 'invalid_source_root_prefix', gitStatus: null,
      normalizedSourceRelativePath: null, expectedStatus: null, expectedIdentity: 'repository-derived source-root-relative path',
      actualIdentity: 'invalid source root prefix', generatedOutputOrigin: null, allowlistDecision: 'deny' }];
  }
  if (status !== '' && !status.endsWith('\0')) {
    return [{ path: '<unterminated-status-record>', validationFailureCategory: 'malformed_status', gitStatus: null,
      normalizedSourceRelativePath: null, expectedStatus: null, expectedIdentity: 'NUL-terminated Git porcelain records',
      actualIdentity: 'unterminated status stream', generatedOutputOrigin: null, allowlistDecision: 'deny' }];
  }
  const entries = status.split('\0');
  if (entries.at(-1) === '') entries.pop();
  const diagnostics = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4 || entry[2] !== ' ') {
      diagnostics.push({ path: '<malformed-status-entry>', validationFailureCategory: 'malformed_status',
        gitStatus: null, normalizedSourceRelativePath: null, expectedStatus: null,
        expectedIdentity: 'valid Git porcelain status record', actualIdentity: 'malformed status record',
        generatedOutputOrigin: null, allowlistDecision: 'deny' });
      continue;
    }
    const gitStatus = entry.slice(0, 2);
    const relativePath = entry.slice(3);
    const renamedOrCopied = gitStatus.includes('R') || gitStatus.includes('C');
    const previousPath = renamedOrCopied ? entries[index + 1] : undefined;
    if (renamedOrCopied && previousPath !== undefined) index += 1;
    diagnostics.push(generatedChangeDiagnostic(relativePath, gitStatus, sourceRootPrefix, previousPath));
    if (renamedOrCopied && previousPath === undefined) {
      diagnostics.push({ path: relativePath || '<empty-relative-path>', validationFailureCategory: 'malformed_rename_status',
        gitStatus, normalizedSourceRelativePath: null, expectedStatus: null,
        expectedIdentity: 'complete rename/copy status with source and destination paths',
        actualIdentity: 'missing counterpart path', generatedOutputOrigin: null, allowlistDecision: 'deny' });
    }
  }
  return diagnostics;
}

export function builderContext(environment, credentialless = false) {
  if (environment.GITHUB_ACTIONS !== 'true' || environment.GITHUB_REPOSITORY !== repository || environment.GITHUB_EVENT_NAME !== 'push'
    || environment.GITHUB_REF !== 'refs/heads/main' || environment.GITHUB_REF_PROTECTED !== 'true'
    || environment.GITHUB_WORKFLOW_REF !== `${repository}/.github/workflows/ci.yml@refs/heads/main`
    || !/^[a-f0-9]{40}$/.test(environment.GITHUB_SHA) || !/^[a-f0-9]{40}$/.test(environment.LNWJUD_BUILDER_SHA)
    || !/^[1-9][0-9]{0,19}$/.test(environment.GITHUB_RUN_ID) || !/^[1-9][0-9]{0,19}$/.test(environment.GITHUB_RUN_ATTEMPT)) refuse();
  if (Object.keys(environment).some(name => name.toUpperCase() === 'LNWJUD_UPDATE_RELEASE_PRIVATE_KEY_PEM')) refuse();
  for (const [name, value] of Object.entries(environment)) {
    if (value && (/^(?:CSC_LINK|CSC_KEY_PASSWORD|WINDOWS_CSC_LINK|WINDOWS_CSC_KEY_PASSWORD|LNWJUD_UPDATE_RELEASE_PRIVATE_KEY_PEM)$/i.test(name)
      || credentialless && /^ACTIONS_ID_TOKEN_REQUEST_(?:URL|TOKEN)$/i.test(name))) refuse();
  }
  return { commit: environment.GITHUB_SHA, builderSha: environment.LNWJUD_BUILDER_SHA,
    runId: environment.GITHUB_RUN_ID, runAttempt: environment.GITHUB_RUN_ATTEMPT, ref: environment.GITHUB_REF };
}

export function windowsPowerShell51Environment(environment, workspace) {
  return { ...environment, GITHUB_WORKSPACE: workspace,
    PSModulePath: path.win32.join(environment.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') };
}

export function assertGeneratedChanges(status, options = {}) {
  const diagnostics = inspectGeneratedChanges(status, options);
  if (diagnostics.some((item) => item.allowlistDecision !== 'allow')) refuse(diagnostics);
}

export async function trustedGitSourceContext(sourceRoot, expectedSourceRootPrefix) {
  if (typeof sourceRoot !== 'string' || !path.isAbsolute(sourceRoot)
    || sourcePrefixSegments(expectedSourceRootPrefix) === null) {
    refuse([{ path: '<source-root>', validationFailureCategory: 'source_root_context_invalid', gitStatus: null,
      normalizedSourceRelativePath: null, expectedStatus: null, expectedIdentity: 'absolute source root and exact repository-relative source prefix',
      actualIdentity: 'invalid context input', generatedOutputOrigin: null, allowlistDecision: 'deny' }]);
  }
  let repositoryRoot;
  let repositoryRealPath;
  let sourceRootPrefix;
  try {
    repositoryRoot = git(sourceRoot, ['rev-parse', '--show-toplevel']);
    sourceRootPrefix = git(sourceRoot, ['rev-parse', '--show-prefix']);
    repositoryRealPath = await realpath(path.resolve(repositoryRoot));
    const sourceRealPath = await realpath(path.resolve(sourceRoot));
    const relative = path.relative(repositoryRealPath, sourceRealPath);
    if (relative === '' || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      refuse([{ path: '<source-root>', validationFailureCategory: 'source_root_outside_repository', gitStatus: null,
        normalizedSourceRelativePath: null, expectedStatus: expectedSourceRootPrefix, actualIdentity: 'outside repository root',
        generatedOutputOrigin: null, allowlistDecision: 'deny' }]);
    }
    const computedPrefix = `${relative.split(path.sep).join('/')}/`;
    if (sourceRootPrefix !== computedPrefix || sourceRootPrefix !== expectedSourceRootPrefix) {
      refuse([{ path: '<source-root>', validationFailureCategory: 'source_root_prefix_mismatch', gitStatus: null,
        normalizedSourceRelativePath: null, expectedStatus: expectedSourceRootPrefix, actualIdentity: sourceRootPrefix,
        generatedOutputOrigin: null, allowlistDecision: 'deny' }]);
    }
  } catch (error) {
    if (error?.message === 'UPDATE_BUILDER_EVIDENCE_REFUSED') throw error;
    refuse([{ path: '<source-root>', validationFailureCategory: 'source_root_git_context_unavailable',
      errorCode: safeErrorCode(error), gitStatus: null, normalizedSourceRelativePath: null,
      expectedStatus: expectedSourceRootPrefix, actualIdentity: 'repository context unavailable',
      generatedOutputOrigin: null, allowlistDecision: 'deny' }]);
  }
  return { repositoryRoot: repositoryRealPath, sourceRootPrefix };
}

export async function validateGeneratedIdentitySources(source) {
  const read = async (relative, maximum) => {
    try { return await readBoundedFile(path.join(source, relative), maximum, source); }
    catch (error) {
      const code = safeErrorCode(error);
      const validationFailureCategory = code === 'ENOENT' ? 'missing_file'
        : code === 'ELOOP' ? 'reparse_or_symlink_rejected'
          : code === 'RELEASE_INPUT_CHANGED' ? 'file_changed_during_validation'
            : code === 'RELEASE_INPUT_INVALID' ? 'unsafe_or_invalid_file'
              : code === 'EACCES' || code === 'EPERM' ? 'access_denied' : 'file_read_failed';
      const inputFailureCategory = typeof error?.validationFailureCategory === 'string'
        && /^[a-z][a-z0-9_]{0,79}$/.test(error.validationFailureCategory)
        ? error.validationFailureCategory : undefined;
      refuse([{ path: relative, validationFailureCategory, errorCode: code,
        expectedIdentity: 'ordinary build input with a bounded SHA-256 identity', actualIdentity: null,
        pathValidationEvidence: await pathValidationEvidence(path.join(source, relative), maximum),
        ...(inputFailureCategory === undefined ? {} : { inputFailureCategory }),
        generatedOutputOrigin: null, allowlistDecision: 'not_applicable' }]);
    }
  };
  const helper = await read('apps/desktop/build/native-containment/aion-containment.exe', 268435456n);
  const pin = await read('apps/desktop/build/native-containment/aion-containment-pin.node', 16777216n);
  const runtime = await read('apps/desktop/build/native-containment/process-runtime.mjs', 16777216n);
  const worker = await read('apps/desktop/build/update-worker/aion-update-worker.exe', 268435456n);
  const bridge = await read('packages/capabilities/src/windows-capability-bridge.ps1', 16777216n);
  const expected = {
    'packages/capabilities/src/containment-integrity.generated.ts':
      `export const CONTAINMENT_HELPER_SHA256 = '${helper.sha256}' as const;\nexport const CONTAINMENT_PIN_SHA256 = '${pin.sha256}' as const;\nexport const CONTAINMENT_RUNTIME_SHA256 = '${runtime.sha256}' as const;\n`,
    'apps/desktop/src/main/update-worker-integrity.generated.ts':
      `export const UPDATE_WORKER_SHA256 = '${worker.sha256}' as const;\nexport const UPDATE_WORKER_PIN_SHA256 = '${pin.sha256}' as const;\nexport const UPDATE_WORKER_BUILD_ID = 'aion-update-worker-bootstrap-v1' as const;\nexport const UPDATE_WORKER_PROTOCOL = 1 as const;\n`,
    'packages/capabilities/src/windows-capability-integrity.generated.ts':
      `// Generated by apps/desktop/scripts/write-capability-integrity.mjs.\nexport const WINDOWS_CAPABILITY_BRIDGE_SHA256 = '${bridge.sha256}' as const;\nexport const WINDOWS_CAPABILITY_BRIDGE_SIZE_BYTES = ${bridge.sizeBytes} as const;\n`,
  };
  for (const [relative, text] of Object.entries(expected)) {
    let actual;
    try { actual = await readBoundedFile(path.join(source, relative), 16384n, source); }
    catch (error) {
      const code = safeErrorCode(error);
      const validationFailureCategory = code === 'ENOENT' ? 'missing_generated_identity'
        : code === 'ELOOP' ? 'generated_identity_reparse_or_symlink_rejected'
          : code === 'RELEASE_INPUT_CHANGED' ? 'generated_identity_changed_during_validation'
            : code === 'RELEASE_INPUT_INVALID' ? 'generated_identity_file_unsafe_or_invalid'
              : 'generated_identity_read_failed';
      refuse([{ path: relative, validationFailureCategory, errorCode: code,
        expectedDigest: createHash('sha256').update(text, 'utf8').digest('hex'), actualDigest: null,
        expectedSizeBytes: Buffer.byteLength(text, 'utf8'), actualSizeBytes: null,
        pathValidationEvidence: await pathValidationEvidence(path.join(source, relative), 16384n),
        generatedOutputOrigin: generatedProducers.get(relative) ?? null, allowlistDecision: 'content_check_required' }]);
    }
    const normalizedText = actual.bytes.toString('utf8').replaceAll('\r\n', '\n');
    const expectedDigest = createHash('sha256').update(text, 'utf8').digest('hex');
    const actualDigest = createHash('sha256').update(normalizedText, 'utf8').digest('hex');
    if (normalizedText !== text) refuse([{ path: relative, validationFailureCategory: 'generated_identity_mismatch',
      expectedDigest, actualDigest, expectedSizeBytes: Buffer.byteLength(text, 'utf8'), actualSizeBytes: Number(actual.sizeBytes),
      actualRawDigest: actual.sha256, generatedOutputOrigin: generatedProducers.get(relative) ?? null,
      allowlistDecision: 'content_check_failed' }]);
  }
}

export function validateProvenance(provenance, context) {
  if (provenance?.schemaVersion !== 1 || provenance.product !== 'aion-mcp-gateway' || provenance.platform !== 'win32' || provenance.arch !== 'x64'
    || typeof provenance.version !== 'string' || !/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(provenance.version)
    || provenance.version.length > 32 || provenance.version.split('.').some(part => BigInt(part) > 2147483647n)
    || provenance.source?.repository !== `https://github.com/${repository}` || provenance.source?.commit !== context.commit || provenance.source?.dirty !== false
    || provenance.build?.environment !== 'github-actions' || provenance.build?.runId !== context.runId || provenance.build?.runAttempt !== context.runAttempt
    || provenance.build?.ref !== context.ref || provenance.build?.signingCredentialConfigured !== false || !Array.isArray(provenance.artifacts)) refuse();
  const name = `AION-MCP-Gateway-Setup-${provenance.version}.exe`;
  const subjects = provenance.artifacts.filter(artifact => artifact?.name === name);
  if (subjects.length !== 1 || !/^[a-f0-9]{64}$/.test(subjects[0].sha256) || !Number.isSafeInteger(subjects[0].sizeBytes)
    || subjects[0].sizeBytes <= 0 || subjects[0].sizeBytes > 2147483648) refuse();
  return subjects[0];
}

async function readSubjectPair(directory, context) {
  const provenance = await readBoundedFile(path.join(directory, 'PROVENANCE.json'), 1048576n);
  const metadata = parseStrictJson(provenance.bytes, 1048576, 64);
  const identity = validateProvenance(metadata, context);
  const artifact = await readBoundedFile(path.join(directory, identity.name), 2147483648n);
  if (artifact.sha256 !== identity.sha256 || artifact.sizeBytes !== String(identity.sizeBytes)) refuse();
  const additional = [];
  if (metadata.installedLayout !== undefined || metadata.updatePayload !== undefined) {
    if (metadata.installedLayout?.name !== 'INSTALL-LAYOUT.json'
      || metadata.updatePayload?.name !== `AION-MCP-Gateway-Update-${metadata.version}-win32-x64.zip`) refuse();
    for (const declared of [...metadata.artifacts.filter(item => item.name !== identity.name), metadata.installedLayout, metadata.updatePayload]) {
      if (!declared || typeof declared.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(declared.name)
        || ['PROVENANCE.json', 'SHA256SUMS.txt', 'artifact.bundle.json', 'provenance.bundle.json'].includes(declared.name)
        || declared.name === identity.name || additional.some(item => item.name === declared.name)
        || !/^[a-f0-9]{64}$/.test(declared.sha256) || !/^[1-9][0-9]{0,9}$/.test(String(declared.sizeBytes))
        || BigInt(declared.sizeBytes) > 2147483648n) refuse();
      const actual = await readBoundedFile(path.join(directory, declared.name), 2147483648n);
      if (actual.sha256 !== declared.sha256 || actual.sizeBytes !== String(declared.sizeBytes)) refuse();
      additional.push({ name: declared.name, ...actual });
    }
    const sums = await readBoundedFile(path.join(directory, 'SHA256SUMS.txt'), 16777216n);
    const entries = new Map();
    for (const line of sums.bytes.toString('utf8').trimEnd().split(/\r?\n/)) {
      const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
      if (!match || entries.has(match[2])) refuse();
      entries.set(match[2], match[1]);
    }
    for (const [name, digest] of [[identity.name, artifact.sha256], ['PROVENANCE.json', provenance.sha256],
      ...additional.map(item => [item.name, item.sha256])]) if (entries.get(name) !== digest) refuse();
    additional.push({ name: 'SHA256SUMS.txt', ...sums });
  }
  return { artifact: { ...artifact, name: identity.name }, provenance, additional };
}

export async function inspectSubjectDirectory(directory, context, bundleNames = []) {
  const entries = await readdir(directory, { withFileTypes: true });
  const subjects = await readSubjectPair(directory, context);
  const expected = [subjects.artifact.name, 'PROVENANCE.json', ...subjects.additional.map(item => item.name), ...bundleNames].sort();
  if (entries.some(entry => !entry.isFile()) || entries.map(entry => entry.name).sort().join('\0') !== expected.join('\0')) refuse();
  return subjects;
}

async function ordinaryDirectory(directory) {
  let current = path.resolve(directory);
  while (true) {
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) refuse();
    const parent = path.dirname(current); if (parent === current) return;
    current = parent;
  }
}

function git(directory, args) {
  return execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

export async function trustedWorkspace(environment, context) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !path.isAbsolute(environment.GITHUB_WORKSPACE ?? '')) refuse();
  const workspace = path.resolve(environment.GITHUB_WORKSPACE);
  if (controlRoot !== path.join(workspace, '_trusted-builder') || git(controlRoot, ['rev-parse', 'HEAD']) !== context.builderSha
    || git(controlRoot, ['status', '--porcelain=v1', '--untracked-files=normal']) !== '') refuse();
  await ordinaryDirectory(workspace); await ordinaryDirectory(controlRoot);
  return workspace;
}

async function buildSubjects(environment) {
  const context = builderContext(environment, true);
  const workspace = await trustedWorkspace(environment, context); const source = path.join(workspace, '_source');
  await ordinaryDirectory(source);
  if (git(source, ['rev-parse', 'HEAD']) !== context.commit || git(source, ['status', '--porcelain=v1', '--untracked-files=normal']) !== '') refuse();
  const version = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')).version;
  const powershell = path.join(environment.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/verify-release.ps1'],
    { cwd: source, env: windowsPowerShell51Environment(environment, source), windowsHide: true, shell: false, stdio: 'inherit' });
  if (result.status !== 0 || result.error !== undefined || git(source, ['rev-parse', 'HEAD']) !== context.commit) refuse();
  assertGeneratedChanges(git(source, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']));
  await validateGeneratedIdentitySources(source);
  const installers = path.join(source, 'apps/desktop/dist/installers'); const subjects = await readSubjectPair(installers, context);
  if (subjects.artifact.name !== `AION-MCP-Gateway-Setup-${version}.exe`) refuse();
  const output = path.join(workspace, '_subject-output'); await mkdir(output);
  for (const name of [subjects.artifact.name, 'PROVENANCE.json', ...subjects.additional.map(item => item.name)])
    await copyFile(path.join(installers, name), path.join(output, name), constants.COPYFILE_EXCL);
  const copied = await inspectSubjectDirectory(output, context);
  if (copied.artifact.sha256 !== subjects.artifact.sha256 || copied.provenance.sha256 !== subjects.provenance.sha256) refuse();
}

async function retainBundles(environment, incoming, context) {
  const subjects = await inspectSubjectDirectory(incoming, context);
  if (subjects.artifact.sha256 !== environment.LNWJUD_EXPECTED_ARTIFACT_SHA256 || subjects.provenance.sha256 !== environment.LNWJUD_EXPECTED_PROVENANCE_SHA256
    || !path.isAbsolute(environment.RUNNER_TEMP ?? '')) refuse();
  const temporary = path.resolve(environment.RUNNER_TEMP);
  for (const [key, name] of [['LNWJUD_ARTIFACT_BUNDLE', 'artifact.bundle.json'], ['LNWJUD_PROVENANCE_BUNDLE', 'provenance.bundle.json']]) {
    if (typeof environment[key] !== 'string') refuse();
    const source = path.resolve(environment[key]); const relative = path.relative(temporary, source);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) refuse();
    const bundle = await readBoundedFile(source, 16n * 1024n * 1024n);
    const parsed = parseStrictJson(bundle.bytes, 16 * 1024 * 1024, 64);
    if (parsed?.mediaType !== 'application/vnd.dev.sigstore.bundle.v0.3+json' || parsed.verificationMaterial === null || typeof parsed.verificationMaterial !== 'object'
      || parsed.dsseEnvelope === null || typeof parsed.dsseEnvelope !== 'object') refuse();
    const destination = path.join(incoming, name); await copyFile(source, destination, constants.COPYFILE_EXCL);
    if ((await readBoundedFile(destination, 16n * 1024n * 1024n)).sha256 !== bundle.sha256) refuse();
  }
  await inspectSubjectDirectory(incoming, context, ['artifact.bundle.json', 'provenance.bundle.json']);
}

export async function builderMain(mode, environment) {
  if (mode === 'build') { await buildSubjects(environment); return; }
  const context = builderContext(environment); const workspace = await trustedWorkspace(environment, context);
  const incoming = path.join(workspace, '_incoming'); await ordinaryDirectory(incoming);
  if (mode === 'bundles') { await retainBundles(environment, incoming, context); return; }
  if (mode !== 'inspect' || typeof environment.GITHUB_OUTPUT !== 'string') refuse();
  const subjects = await inspectSubjectDirectory(incoming, context);
  await appendFile(environment.GITHUB_OUTPUT, `artifact_name=${subjects.artifact.name}\nartifact_sha256=${subjects.artifact.sha256}\nprovenance_sha256=${subjects.provenance.sha256}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { if (process.argv.length !== 3) refuse(); await builderMain(process.argv[2], process.env); }
  catch { process.stderr.write('UPDATE_BUILDER_EVIDENCE_REFUSED\n'); process.exitCode = 1; }
}
