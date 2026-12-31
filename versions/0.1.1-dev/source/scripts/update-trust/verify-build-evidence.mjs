import { Buffer } from 'node:buffer';
import { open, lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { URL } from 'node:url';
import { hash, parseStrictJson, refuse, requireConfigured } from './release-envelope.mjs';
import { acquirePinnedVerifier } from './pinned-verifier.mjs';

export async function readBoundedFile(filename, maximum, expectedRoot) {
  return readBoundedFileWithinRoot(filename, maximum, expectedRoot);
}

function containedRelativePath(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..'
    && !relative.startsWith(`..${path.sep}`);
}

function refuseInput(validationFailureCategory) {
  const error = new Error('RELEASE_INPUT_INVALID');
  error.validationFailureCategory = validationFailureCategory;
  throw error;
}

function containsParentTraversal(value) {
  return typeof value === 'string' && value.split(/[\\/]+/).some((part) => part === '..');
}

function windowsDosPathKey(value, allowExtendedCanonical) {
  if (typeof value !== 'string') return null;
  let full;
  try { full = path.win32.normalize(value); }
  catch { return null; }
  if (full.startsWith('\\\\?\\')) {
    if (!allowExtendedCanonical) return null;
    const match = /^\\\\\?\\([A-Za-z]:\\.*)$/.exec(full);
    if (!match) return null;
    full = match[1];
  }
  if (!/^[A-Za-z]:\\/.test(full) || full.startsWith('\\\\')) return null;
  const parts = full.slice(3).split('\\');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..' || part.includes(':') || /[. ]$/.test(part))) return null;
  return full.toLocaleLowerCase('en-US');
}

export function sameWindowsCanonicalFileIdentity(requestedPath, canonicalPath, requestedInfo, canonicalInfo) {
  return windowsCanonicalFileIdentityEvidence(requestedPath, canonicalPath, requestedInfo, canonicalInfo).accepted;
}

export function windowsCanonicalFileIdentityEvidence(requestedPath, canonicalPath, requestedInfo, canonicalInfo) {
  const requestedKey = windowsDosPathKey(requestedPath, false);
  const canonicalKey = windowsDosPathKey(canonicalPath, true);
  const requestedIsRegularFile = typeof requestedInfo?.isFile === 'function' && requestedInfo.isFile()
    && typeof requestedInfo?.isSymbolicLink === 'function' && !requestedInfo.isSymbolicLink();
  const canonicalIsRegularFile = typeof canonicalInfo?.isFile === 'function' && canonicalInfo.isFile()
    && typeof canonicalInfo?.isSymbolicLink === 'function' && !canonicalInfo.isSymbolicLink();
  const singleLink = requestedInfo?.nlink === 1n && canonicalInfo?.nlink === 1n;
  const sameDrive = requestedKey !== null && canonicalKey !== null
    && requestedKey.slice(0, 2) === canonicalKey.slice(0, 2);
  const volumeIdentityAvailable = typeof requestedInfo?.dev === 'bigint' && requestedInfo.dev !== 0n
    && typeof canonicalInfo?.dev === 'bigint' && canonicalInfo.dev !== 0n;
  const volumeIdentityMatches = volumeIdentityAvailable && requestedInfo.dev === canonicalInfo.dev;
  const fileIdentityAvailable = typeof requestedInfo?.ino === 'bigint' && requestedInfo.ino !== 0n
    && typeof canonicalInfo?.ino === 'bigint' && canonicalInfo.ino !== 0n;
  const fileIdentityMatches = fileIdentityAvailable && requestedInfo.ino === canonicalInfo.ino;
  const accepted = requestedKey !== null && canonicalKey !== null && sameDrive
    && requestedIsRegularFile && canonicalIsRegularFile && singleLink
    && volumeIdentityMatches && fileIdentityMatches;
  return {
    requestedPathSupported: requestedKey !== null,
    canonicalPathSupported: canonicalKey !== null,
    sameDrive,
    regularSingleLinkFiles: requestedIsRegularFile && canonicalIsRegularFile && singleLink,
    volumeIdentityAvailable,
    volumeIdentityMatches,
    fileIdentityAvailable,
    fileIdentityMatches,
    accepted,
  };
}

function sameFileIdentity(left, right) {
  return left.isFile() && right.isFile() && !left.isSymbolicLink() && !right.isSymbolicLink()
    && left.nlink === 1n && right.nlink === 1n && left.dev === right.dev && left.ino === right.ino;
}

async function assertNoWindowsReparseComponents(resolved, { allowExtendedCanonical = false } = {}) {
  const normalized = path.win32.normalize(resolved);
  const root = path.win32.parse(normalized).root;
  const extendedCanonical = root.startsWith('\\\\?\\');
  const driveRoot = extendedCanonical ? root.slice(4) : root;
  if ((extendedCanonical && !allowExtendedCanonical) || !/^[A-Za-z]:\\$/.test(driveRoot)) {
    refuseInput('unsupported_windows_path_namespace');
  }
  let current = root;
  const parts = normalized.slice(root.length).split(path.win32.sep).filter(Boolean);
  const rootInfo = await lstat(root, { bigint: true });
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) refuseInput('reparse_or_invalid_drive_root');
  for (let index = 0; index < parts.length; index += 1) {
    current = path.win32.join(current, parts[index]);
    const info = await lstat(current, { bigint: true });
    if (info.isSymbolicLink()) refuseInput('reparse_component');
    if (index < parts.length - 1 && !info.isDirectory()) refuseInput('non_directory_path_component');
  }
}

async function assertCanonicalFileIdentity(resolved, info) {
  const canonical = await realpath(resolved);
  if (canonical === resolved) return;
  if (process.platform !== 'win32') refuseInput('canonical_path_changed');
  await assertNoWindowsReparseComponents(canonical, { allowExtendedCanonical: true });
  const canonicalInfo = await lstat(canonical, { bigint: true });
  if (!sameWindowsCanonicalFileIdentity(resolved, canonical, info, canonicalInfo)) {
    refuseInput('canonical_file_identity_unconfirmed');
  }
}

export async function readBoundedFileWithinRoot(filename, maximum, expectedRoot) {
  if (typeof filename !== 'string' || typeof maximum !== 'bigint' || maximum < 0n) {
    refuseInput('invalid_reader_arguments');
  }
  if (process.platform === 'win32' && containsParentTraversal(filename)) refuseInput('parent_traversal');
  const resolved = path.resolve(filename);
  if (process.platform === 'win32' && windowsDosPathKey(resolved, false) === null) {
    refuseInput('unsupported_windows_path_namespace');
  }
  if (expectedRoot !== undefined) {
    if (typeof expectedRoot !== 'string') refuseInput('invalid_expected_root');
    if (process.platform === 'win32' && containsParentTraversal(expectedRoot)) refuseInput('parent_traversal');
    const root = path.resolve(expectedRoot);
    if (process.platform === 'win32' && windowsDosPathKey(root, false) === null) {
      refuseInput('unsupported_expected_root_namespace');
    }
    if (!containedRelativePath(root, resolved)) refuseInput('outside_expected_root');
  }
  if (process.platform === 'win32') await assertNoWindowsReparseComponents(resolved);
  const info = await lstat(resolved, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) refuseInput('not_an_ordinary_file');
  if (info.nlink !== 1n) refuseInput('hard_link_count_rejected');
  if (info.size > maximum) refuseInput('file_size_limit_exceeded');
  if (process.platform === 'win32' && (info.dev === 0n || info.ino === 0n)) {
    refuseInput('stable_file_identity_unavailable');
  }
  await assertCanonicalFileIdentity(resolved, info);
  const file = await open(resolved, 'r');
  try {
    const before = await file.stat({ bigint: true });
    if (!sameFileIdentity(info, before) || before.size !== info.size) refuse('RELEASE_INPUT_CHANGED');
    const digest = createHash('sha256');
    const retained = [];
    let length = 0n;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      length += BigInt(chunk.length);
      if (length > maximum) refuse('RELEASE_INPUT_INVALID');
      digest.update(chunk);
      if (maximum <= 16n * 1024n * 1024n) retained.push(chunk);
    }
    const after = await file.stat({ bigint: true });
    const current = await lstat(resolved, { bigint: true });
    if (process.platform === 'win32') await assertNoWindowsReparseComponents(resolved);
    if (!sameFileIdentity(before, after) || !sameFileIdentity(before, current) || length !== before.size
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      refuse('RELEASE_INPUT_CHANGED');
    }
    return { sha256: digest.digest('hex'), sizeBytes: length.toString(), bytes: Buffer.concat(retained) };
  } finally { await file.close(); }
}

async function verifier(policy) {
  requireConfigured(policy);
  const configured = policy.verifier;
  if (!['gh', 'gh.exe'].includes(configured.filename) || !/^\d+\.\d+\.\d+$/.test(configured.version)
    || !/^[a-f0-9]{64}$/.test(configured.sha256)) refuse('RELEASE_VERIFIER_UNTRUSTED');
  const session = await acquirePinnedVerifier(configured);
  try {
    const version = (await session.run(['version'])).toString('utf8').split(/\r?\n/)[0];
    if (!version.startsWith(`gh version ${configured.version} `)) refuse('RELEASE_VERIFIER_UNTRUSTED');
    return session;
  } catch (error) { await session.close(); throw error; }
}

function verifiedTimestamp(record, issuedAt) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).sort().join(',') !== 'timestamp,type,uri'
    || !['Tlog', 'TimestampAuthority'].includes(record.type) || typeof record.uri !== 'string' || record.uri.length > 2048
    || typeof record.timestamp !== 'string') return false;
  // GitHub CLI emits verified transparency timestamps with numeric UTC offsets (e.g. +07:00).
  const timestamp = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]{1,9})?(Z|([+-])([0-9]{2}):([0-9]{2}))$/.exec(record.timestamp);
  if (!timestamp) return false;
  const hours = Number(timestamp[4] ?? 0), minutes = Number(timestamp[5] ?? 0);
  if (hours > 14 || (hours === 14 && minutes !== 0)) return false;
  const offsetMinutes = (timestamp[3] === '-' ? -1 : 1) * (hours * 60 + minutes);
  let uri;
  try { uri = new URL(record.uri); } catch { return false; }
  const milliseconds = Date.parse(record.timestamp);
  return uri.protocol === 'https:' && uri.username === '' && uri.password === '' && uri.hash === ''
    && Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 253402300799000
    && new Date(milliseconds + offsetMinutes * 60000).toISOString().slice(0, 19) === timestamp[1]
    && BigInt(Math.floor(milliseconds / 1000)) <= BigInt(issuedAt) + 300n;
}

export function selectVerifiedAttestation(resultBytes, payload, identity, authority) {
  const results = parseStrictJson(resultBytes, 4 * 1024 * 1024, 64);
  if (!Array.isArray(results) || results.length === 0 || results.length > 64) refuse('RELEASE_ATTESTATION_REFUSED');
  const source = payload.source;
  const expectedRun = `${source.repository}/actions/runs/${source.runId}/attempts/${source.runAttempt}`;
  const matched = results.filter(result => {
    const verified = result?.verificationResult;
    const certificate = verified?.signature?.certificate;
    const statement = verified?.statement;
    return certificate?.issuer === authority.issuer && certificate.subjectAlternativeName === authority.builderWorkflowUri
      && certificate.sourceRepositoryURI === source.repository && certificate.sourceRepositoryDigest === source.commit
      && certificate.sourceRepositoryRef === source.ref && certificate.buildSignerURI === authority.builderWorkflowUri
      && certificate.buildSignerDigest === authority.builderDigest && certificate.buildConfigURI === authority.buildConfigUri
      && authority.buildConfigDigestRule === 'source-commit' && certificate.buildConfigDigest === source.commit && certificate.runnerEnvironment === 'github-hosted'
      && certificate.runInvocationURI === expectedRun && Array.isArray(verified.verifiedTimestamps)
      && verified.verifiedTimestamps.length > 0 && verified.verifiedTimestamps.length <= 16
      && verified.verifiedTimestamps.every(timestamp => verifiedTimestamp(timestamp, payload.issuedAt))
      && verified.verifiedTimestamps.some(timestamp => timestamp.type === 'Tlog')
      && statement?.predicateType === 'https://slsa.dev/provenance/v1' && Array.isArray(statement.subject)
      && statement.subject.some(subject => subject?.name === identity.name && subject.digest?.sha256 === identity.sha256);
  });
  // More than one matching attestation is ambiguous. The key-free verifier
  // already requires a unique match; the production signer must do likewise.
  if (matched.length !== 1) refuse('RELEASE_ATTESTATION_REFUSED');
  return 1;
}

export async function authenticateBuildEvidence(payload, paths, policy) {
  requireConfigured(policy);
  const authorities = policy.authorities.filter(authority => authority.repository === payload.source.repository
    && authority.workflow === payload.source.workflow && authority.ref === payload.source.ref);
  if (authorities.length !== 1) refuse('RELEASE_SOURCE_UNTRUSTED');
  const authority = authorities[0];
  if (authority.issuer !== 'https://token.actions.githubusercontent.com' || authority.runnerEnvironment !== 'github-hosted'
    || !/^[a-f0-9]{40}$/.test(authority.builderDigest) || authority.buildConfigDigestRule !== 'source-commit'
    || typeof authority.builderWorkflowUri !== 'string' || typeof authority.buildConfigUri !== 'string') refuse('RELEASE_SOURCE_UNTRUSTED');
  const session = await verifier(policy);
  try {
    const run = args => session.run(args);
    const source = payload.source;
    const runBytes = await run(['api', `repos/engasnm111/lnwjud/actions/runs/${source.runId}/attempts/${source.runAttempt}`]);
    const actualRun = parseStrictJson(runBytes, 4 * 1024 * 1024, 64);
    if (actualRun.status !== 'completed' || actualRun.conclusion !== 'success' || actualRun.event !== 'push'
      || actualRun.head_sha !== source.commit || actualRun.head_branch !== source.ref.slice('refs/heads/'.length)
      || actualRun.path !== source.workflow || String(actualRun.id) !== source.runId || String(actualRun.run_attempt) !== source.runAttempt) refuse('RELEASE_BUILD_RUN_REFUSED');
    let provenanceBytes;
    for (const kind of ['artifact', 'provenance']) {
      const identity = payload[kind];
      await session.pinInputs([paths[kind], paths[`${kind}Bundle`]]);
      const actual = await readBoundedFile(paths[kind], BigInt(policy.limits[kind === 'artifact' ? 'maximumPackageBytes' : 'maximumProvenanceBytes']));
      if (actual.sha256 !== identity.sha256 || actual.sizeBytes !== identity.sizeBytes || path.basename(paths[kind]) !== identity.name) refuse('RELEASE_SUBJECT_CHANGED');
      const bundle = await readBoundedFile(paths[`${kind}Bundle`], 16n * 1024n * 1024n);
      if (bundle.sha256 !== payload.buildEvidence[`${kind}AttestationSha256`]) refuse('RELEASE_SUBJECT_CHANGED');
      const verified = await run(['attestation', 'verify', path.resolve(paths[kind]), '--repo', 'engasnm111/lnwjud',
        '--bundle', path.resolve(paths[`${kind}Bundle`]), '--cert-oidc-issuer', authority.issuer,
        '--signer-workflow', authority.builderWorkflowUri.replace('https://github.com/', '').split('@')[0],
        '--signer-digest', authority.builderDigest, '--source-digest', source.commit, '--source-ref', source.ref,
        '--deny-self-hosted-runners', '--predicate-type', 'https://slsa.dev/provenance/v1', '--format', 'json']);
      selectVerifiedAttestation(verified, payload, identity, authority);
      if ((await readBoundedFile(paths[kind], BigInt(identity.sizeBytes))).sha256 !== identity.sha256
        || (await readBoundedFile(paths[`${kind}Bundle`], 16n * 1024n * 1024n)).sha256 !== bundle.sha256) refuse('RELEASE_SUBJECT_CHANGED');
      if (kind === 'provenance') provenanceBytes = actual.bytes;
    }
    const provenance = parseStrictJson(provenanceBytes, Number(policy.limits.maximumProvenanceBytes), 64);
    const artifact = provenance.artifacts?.find(entry => entry?.name === payload.artifact.name);
    if (payload.platform === 'win32') {
      const actual = provenance.recoveryCompatibility;
      if (actual === null || typeof actual !== 'object' || Array.isArray(actual)
        || Object.keys(actual).sort().join(',') !== 'migrationContractSha256,serviceContractSha256,workerContractSha256')
        refuse('RELEASE_RECOVERY_CONTRACT_UNVERIFIED');
      for (const field of ['migrationContractSha256', 'workerContractSha256', 'serviceContractSha256']) {
        if (actual[field] !== payload.compatibility?.[field] || !/^[a-f0-9]{64}$/.test(actual[field] ?? ''))
          refuse('RELEASE_RECOVERY_CONTRACT_UNVERIFIED');
      }
    }
    if (provenance.product !== payload.product || provenance.version !== payload.version || provenance.platform !== payload.platform
      || provenance.arch !== payload.architecture || provenance.source?.repository !== source.repository
      || provenance.source?.commit !== source.commit || provenance.source?.dirty !== false
      || provenance.build?.environment !== 'github-actions' || provenance.build.runId !== source.runId
      || provenance.build.runAttempt !== source.runAttempt || provenance.build.ref !== source.ref
      || artifact?.sha256 !== payload.artifact.sha256 || String(artifact?.sizeBytes) !== payload.artifact.sizeBytes) refuse('RELEASE_PROVENANCE_REFUSED');
    return { artifactSha256: payload.artifact.sha256, provenanceSha256: hash(provenanceBytes) };
  } finally { await session.close(); }
}
