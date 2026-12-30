# AION V0.2 Release Stabilization Report

Generated on 2026-12-30 09:16 UTC.

## Verdict

Source stabilization is PARTIAL. Operational and release qualification remain NOT READY.

Focused package, release-gate, version, synthetic update, TypeScript, workspace build, and native contract checks passed. Full lint still fails, two release-trust tests are blocked by host PowerShell policy, the full Desktop acceptance suite was not rerun, and Windows package artifacts were not produced because the verified Cosign toolchain is absent locally.

Production execution and Desktop integration gates remain closed. Installed AION, Full Bypass, production trust roots, credentials, tunnel configuration, and backups were not changed.

## Candidate Review Snapshot

The frozen 71-path review checkpoint is preserved byte-for-byte.

| Evidence | Frozen Review value |
| --- | --- |
| Base revision and current HEAD | ac963cdd271a71c0ec7476e4c06d0ee5c89a657b |
| Frozen manifest document SHA-256 | 99e41a92d95f1fe81fcb453d3adf3bbc4f985903828102677e8da3eb96f69792 |
| Frozen source overlay SHA-256 | e546cd5c8934d46358ef464c2e92fe207ed83bc721fb5a3cc1ba83e811575dc4 |
| Frozen review patch SHA-256 | 76006d26bf5a4642ebc531b0403083e497edbf7cee52c76398a1da5a6533f88c |
| Frozen test-results document SHA-256 | 6962ebd1bade40b7431fb9d14be70855f744d13dd67f92da96a65c057fec4981 |
| Lockfile SHA-256 | feed2a065d31d21113fb609d4c133c69c9b4b9f461ca2cbf87a766d6a59160eb |

Stabilization extends the Source overlay by 15 modified paths for release identity, stale fixtures, lint configuration, manual-release checks, CI package names, and tunnel provenance ordering. The current Source overlay is 86 paths, 23 added and 63 modified, with zero deletions. The root Candidate workflow remains outside the Source digest and is reviewed as a separate path. The combined review patch covers 87 paths.

Current evidence files are:

| File | SHA-256 |
| --- | --- |
| Source overlay digest | 06fb194dcb0045c1ecccf6abbc46a16232f91e96a61d6fe55c28fa143110db1d |
| Source-only patch | 157800bbbf79564bb04f0cb3b3813487b06b4e87c367389e64f9f6e69bad68bd |
| Complete review patch including root workflow | ab49416bd27cbd0f006287e10010b31bbeb296813b490c7b1fde86dccaf6d80f |
| Root Candidate workflow | 6d90debf293d5eb48462ac2bbece9852a9b73c247a1eb9ed9faabdfe9e8931d2 |
| Artifact inventory document | 0894f30b135f94295c61fd4ed07f5913baf65be4149e6d36a2a43368748e18ef |

The ESLint scope correction is also available as a separate review patch at qualification/AION_V02_LINT_STABILIZATION.patch with SHA-256 ca015782129e4bc02db8e94527af49d52d1c2de98474738ee130893263e89d02. Remaining baseline cleanup is outside this patch.

Both current patches pass Git reverse-apply checks against the current Candidate tree. No commit exists. The worktree HEAD remains the base revision.

## Regression Findings

| Area | Final-overlay result |
| --- | --- |
| Packaging contract tests | 105 passed, 2 skipped, 0 failed across 12 files |
| Release gates | 71 passed, 0 failed across 5 files |
| Version contract | 5 passed, 18 skipped, 0 failed |
| V3 synthetic package handoff | 14 passed, 0 failed |
| Synthetic integration subset | 43 passed, 0 failed |
| Safe Desktop acceptance subset | 28 passed, 0 failed |
| Non-privileged process components | 135 passed, 3 skipped, 0 failed |
| Native Worker contracts | 55 assertions passed, build had 0 warnings and 0 errors |
| Containment helper focused tests | 14 assertions passed, build had 0 warnings and 0 errors |
| Complete ContainmentNativeTests harness | Not rerun on the final overlay. The last observed run on an earlier overlay stopped while creating a temporary symlink because the process lacked the required privilege. |
| Full workspace TypeScript check | Passed |
| Full workspace build | Passed with one renderer chunk-size warning at 806.22 kB |
| Full workspace lint | Failed with 61 errors across 22 files |
| Release metadata and trust | 213 passed, 2 blocked before PowerShell mock execution |
| Full integration command | 2 files passed, one service-dependent test failed at writer registration |
| Full Desktop acceptance | Not rerun on the final overlay |

The lint configuration now scopes Node ESM and CommonJS globals to matching file types. The reported baseline fell from 294 diagnostics to 61. The remaining errors are no-undef 40, no-unused-vars 13, explicit-function-return-type 4, and no-empty 4. All 51 changed JavaScript and TypeScript source files pass targeted ESLint. Stable Release lint remains closed.

The two blocked PowerShell tests are named in AION_V02_STABILIZATION_FAILURE_MATRIX.json. Both observed attempts=0 and apiAttempts=0 because script invocation was refused before the mocked network interface ran. Host policy was not changed and no bypass mode was used.

The full integration command includes a writer-lifetime test that attempts registration with the installed Windows containment service. It returned CONFLICT because that service is not a matching disposable Candidate service. The installed service was not changed. The synthetic fixture subset passed independently.

The complete Desktop acceptance suite was not run because it contains a PowerShell ExecutionPolicy Bypass invocation and native all-users service paths. The 28 passing tests are limited to the reviewed IPC-mock, tunnel-continuity, tool-catalog, and diagnostics subset.

## OCR Qualification

The correct project exists at native/windows-ocr/aion-windows-ocr.csproj. The earlier missing-project report came from a stale test path. No OCR stub or downloaded binary was added.

The Candidate publish succeeded. The resulting local-only OCR executable is 145243692 bytes with SHA-256 ed7bf098c9b065280bebba72c1c4e02ff65ef684b4c63f6cfbc1289f502821a7. Its un-packaged probe returned available=false, ready=false, package_identity=false, reason=package_identity_required. Compilation is PASS. Packaging is not qualified. Runtime OCR capability is BLOCKED pending package identity in a disposable Windows environment.

## Packaging and Provenance

Cosign is absent from local PATH. The packaging script requires at least v3.1.3 and checks that requirement before network access. The reviewed Candidate workflow pins sigstore/cosign-installer at commit 881c63bd87e38389154debd8331404ce7ca8a3ab and requests v3.1.5. It records the installed binary version and SHA-256 on the hosted runner. No local Cosign digest or provenance result exists because the tool was not installed.

The Tunnel Client contract pins v0.0.16 with Windows x64 archive SHA-256 edef7241b0c647fcb30f1a80ff376b6b25c51927960f257a3f01e21b17c2aba6. Its expected provenance identity is https://github.com/openai/tunnel-client/.github/workflows/release.yml@refs/tags/v0.0.16 with issuer https://token.actions.githubusercontent.com. The Candidate code verifies the archive digest and Sigstore provenance before extraction or executing the bundled client version command. Local provenance verification was not performed because the Cosign preflight stopped before network access. The archive was not downloaded, extracted, or executed.

The installer directory is absent. No NSIS installer, Portable artifact, transactional ZIP, unsigned V3 receipt, package inventory, or build-provenance record was produced. These artifacts have no SHA-256 values to report.

The lockfile digest matches the expected value. A read-only pnpm store status check reports the store packages untouched. No pnpm install or new tool installation was run. Dotnet builds reported their projects up to date.

## Workflow Review

The root Candidate workflow parses successfully. It triggers only on pushes to candidate/v0.2-qualification and uses seven full-SHA action pins with contents:read permissions. It references no signing secrets and has no release publication or deployment step.

The existing Windows publish workflow is scoped to dev. The signing-root bootstrap workflow is manual and guarded to dev. A candidate branch push does not trigger either. actionlint is unavailable locally, so validation was limited to YAML parsing and static permission, trigger, and full-SHA checks.

The workflow's gate step keeps qualification closed when any required stage fails. Diagnostic artifacts may still upload on a failed run. A hosted run has not been approved, dispatched, or executed. Since the branch trigger is push-based, a future approved push would start the non-signing workflow automatically.

## Temporary Fixtures

Three prior Desktop acceptance fixture directories remain on disk. Each is owned by <local account identifier redacted>. A read-only process correlation check found no matching test process. handle.exe is unavailable, so open handles could not be verified. No cleanup marker was found. The directories were retained without modification.

## Owner Approval Checklist

1. Review the current 86-path Source overlay and separate root workflow using the listed complete review patch.
2. Approve or reject a local Candidate commit containing the reviewed source, workflow, and explicitly selected qualification evidence files.
3. Approve or reject pushing the exact commit to candidate/v0.2-qualification. This push automatically starts the non-signing workflow.
4. Treat the first hosted result as diagnostic until full lint, PowerShell tests, packaging, and all required gates pass. The workflow cannot mark this Candidate qualified while any required stage fails.
5. Separately approve a disposable Windows qualification environment for package identity, actual service IPC, Candidate installation, slot activation, health acceptance, rollback, and interruption recovery.
6. Keep production signing, authority enrollment, release publication, deployment, and Installed Runtime changes outside this approval.

No commit, push, dispatch, signing, publication, restart, dependency install, Installed Runtime update, or fixture cleanup occurred during this stabilization.
