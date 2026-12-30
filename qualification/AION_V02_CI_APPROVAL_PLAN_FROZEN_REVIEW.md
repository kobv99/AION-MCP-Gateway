# AION V0.2 Candidate Review and Non-signing CI Plan

## Candidate snapshot

- Repository `https://github.com/kobv99/AION-MCP-Gateway`
- Actual worktree `D:/Dev/AION-MCP-Gateway/.git-update-worktree/.candidate-native-transaction`
- The requested path without `/.git-update-worktree/` does not exist.
- Base revision and current HEAD `ac963cdd271a71c0ec7476e4c06d0ee5c89a657b`
- Candidate state `DIRTY_UNCOMMITTED`
- Source manifest `qualification/AION_V02_CANDIDATE_SOURCE_MANIFEST.json`
- Source manifest SHA-256 `99e41a92d95f1fe81fcb453d3adf3bbc4f985903828102677e8da3eb96f69792`
- Source overlay SHA-256 `e546cd5c8934d46358ef464c2e92fe207ed83bc721fb5a3cc1ba83e811575dc4`
- Complete review patch SHA-256 `76006d26bf5a4642ebc531b0403083e497edbf7cee52c76398a1da5a6533f88c`
- Lockfile SHA-256 `feed2a065d31d21113fb609d4c133c69c9b4b9f461ca2cbf87a766d6a59160eb`
- Test results SHA-256 `6962ebd1bade40b7431fb9d14be70855f744d13dd67f92da96a65c057fec4981`
- Source scope is 71 paths, with 23 additions, 48 modifications and no deletions. The root CI workflow is a separate 72nd review path.
- Compared with the preserved 59-path pre-resolution manifest, 12 additional modified paths cover V1/V2 release-metadata remediation and the stale OCR project-path assertion. They are source changes, not build output.
- The digest algorithm is SHA-256 over UTF-8 rows in ordinal path order. Each row is `path<TAB>fileSha256` followed by LF, including one final LF.
- Historical manifest, patch and result artifacts are preserved under the `*_PRE_BLOCKER_RESOLUTION` names. The prior historical overlay digest that did not reproduce remains explicitly `UNVERIFIED`.

## Windows OCR packaging finding

- The tracked project is `native/windows-ocr/aion-windows-ocr.csproj`.
- The packaging regression referenced the nonexistent `native/windows-ocr/windows-ocr.csproj`. Root cause was an incorrect test path, not missing source, generated source, a submodule, LFS or an obsolete runtime component.
- The regression path now resolves to the tracked project. The Windows x64 publish completed.
- The local ignored OCR executable is 145243692 bytes and has SHA-256 `ed7bf098c9b065280bebba72c1c4e02ff65ef684b4c63f6cfbc1289f502821a7`.
- An un-packaged `probe` returned exit code 0 with `available=false`, `ready=false`, and `package_identity_required`. This is fail-closed output and does not establish OCR runtime readiness.
- No OCR stub, downloaded binary, packaging requirement removal or production runtime change was made.

## Release metadata and trust results

- The final metadata suite reported 213 passed and 2 failed of 215. Both remaining tests were blocked before mock network execution because the host PowerShell policy rejected a generated script. Counters remained `attempts=0` and `apiAttempts=0`.
- The exact base suite reported 135 passed and 62 failed of 197. Counts differ because the candidate has additional tests, so the comparison is not one-to-one.
- The 58-row failure matrix records 56 final passes and 2 environment-blocked results. It preserves negative signature, repository, artifact-substitution and protocol checks.
- Legacy V1/V2 schema identity, signature verification and the production trust root were not weakened or changed.

## Lint and regression results

- Full lint remains a closed release gate with 294 errors and 0 warnings. The exact base revision also has 294 errors and 0 warnings with identical normalized diagnostics and no candidate-only diagnostics. Details are in `qualification/AION_V02_LINT_BASELINE_MATRIX.json`.
- TypeScript check passed.
- Final serialized workspace build passed for 18 components. An earlier parallel build hit `EBUSY` copying a generated native pin. The serial rerun passed.
- Focused transaction, V3 admission and package-handoff Node tests passed 49/49. Release identity and V1/V2 contract Node tests passed 104/104.
- Non-privileged process component tests passed 135, skipped 3 and failed 0. Windows Service tests were excluded.
- Native Worker contract build passed with 0 warnings and 0 errors. The three contract groups passed 55 assertions total.
- Desktop Acceptance reported 35 passed and 5 failed of 40. Failures include a stale tool-catalog expectation, missing candidate tunnel-lock helper path and a related PowerShell publisher failure. One test could not register a writer because the installed service package did not match this Candidate. The installed service was not changed.
- The selected local integration subset reported 1 passed and 1 failed. `codex-review-flow` passed. `mcp-development-flow` failed a session-handoff tracker fixture assertion.
- Packaging regressions reported 99 passed, 6 failed and 2 skipped of 107. The OCR path assertion is fixed. Remaining failures concern existing Desktop metadata/config expectations, tunnel stdio launcher identity and Windows layout ordering.
- Release-gate tests reported 61 passed and 10 failed of 71. Version contract tests reported 3 passed, 2 failed and 18 skipped of 23.
- Actual Windows IPC, slot activation and operational rollback remain blocked because no disposable Windows service environment is available. `SERVICE_ENDPOINT_PACKAGE_MISMATCH` was observed against the installed service, which was left unchanged.

## Artifact inventory

- Candidate helper and worker builds completed. Their hashes are recorded in `qualification/AION_V02_CANDIDATE_TEST_RESULTS.json`.
- `apps/desktop/dist/installers` is absent.
- No NSIS bootstrap installer, transactional ZIP, unsigned V3 receipt payload, package file inventory, release SHA-256 inventory or package provenance record was generated.
- Full packaging was not run because `cosign` is unavailable locally. The package flow validates the pinned tunnel-client artifact before executing it. No dependency was installed and no unverified external artifact was executed.
- The OCR EXE and ordinary workspace build outputs are ignored local Candidate outputs and excluded from the source manifest and review patch.
- These are local overlay build results tied to the base revision and overlay digest. They are not artifacts from an exact Candidate commit.

## Desktop update event path

- Existing release package discovery and verified handoff functions are routed through the Candidate Desktop update event path.
- The path remains behind `AION_DESKTOP_TRANSACTION_EXECUTION_GATE_ENABLED=false` and `AION_DESKTOP_TRANSACTION_COORDINATOR_INTEGRATED=false`.
- Synthetic package-handoff and service-adapter regressions pass. No live production update event, Installed Service transaction or operational rollback was exercised.
- The Windows transactional path does not fall back to the legacy Electron installer when the transactional gate is unavailable.

## Candidate-only GitHub Actions workflow

- The active workflow is `.github/workflows/aion-v02-candidate-qualification.yml` and triggers only on push to `candidate/v0.2-qualification` with matching path filters.
- All three current root workflows were reviewed. `publish-aion-windows.yml` is restricted to branch `dev`; `update-signing-root-bootstrap.yml` is manual and guarded to `dev`. A candidate branch push does not match either root workflow.
- The candidate workflow checks out `${{ github.sha }}`, verifies `HEAD` and the event SHA match, and requires a clean checkout.
- The workflow uses seven third-party Actions pinned to full 40-character commit SHAs and grants `contents: read`. It references no GitHub secret, requests no `id-token`, has no release or deployment step and does not publish.
- It installs a pinned Cosign verifier for dependency provenance checks. This does not enroll or change a signing authority.
- Diagnostic outputs upload even when gates fail. Qualified outputs upload only after every required gate succeeds.
- YAML parsing and full-SHA pin checks passed. `actionlint` is unavailable. No commit, push, dispatch, signing or publication was performed.
- The source-level workflow is present in this uncommitted Candidate only. A push event on the approved Candidate branch can run it after Owner approval of the exact commit and push.

## Freeze disposition

- Freeze this snapshot as a diagnostic Owner-review package only.
- Do not label it Release Qualified or Operationally Ready. Baseline lint, test failures, PowerShell environment blocks and missing package artifacts keep the V0.2 release gate closed.
- No Browser/CDP, Computer Use or unrelated changes were intentionally added to the review patch. Inspect the complete patch before any commit decision.
- Production execution remains disabled. Installed AION, Full Bypass, tunnel configuration, credentials and backups were not changed. Windows was not restarted.

## Owner approval checklist

1. Review the exact 71-source-path overlay and separate root workflow path using the manifest and complete patch hashes above.
2. Approve or reject the baseline lint and regression failures as separate remediation scope. Do not waive the stable release gates by default.
3. Approve the environment needed to resolve the two PowerShell-policy-blocked tests without bypassing the current host policy.
4. Approve a clean Candidate-only dependency and packaging environment with pinned Cosign available before running the Windows package command.
5. Approve a Candidate-only commit and push to `candidate/v0.2-qualification` using the reviewed patch and resulting exact commit SHA.
6. Approve the non-signing Candidate workflow run for that exact pushed commit.
7. Review CI artifact hashes, provenance and remaining failures. Signing, publication, production authority changes and Installed Runtime updates require separate approvals.

## Next engineering task

Resolve the remaining baseline failures and PowerShell test-script execution model without changing host policy. Then run the pinned-Cosign Windows packaging flow in the approved clean Candidate environment and rerun the complete final-overlay suite. Keep the workflow diagnostic-only until the release gates pass.


- The failed Desktop Acceptance suite retained three temporary fixture directories because its cleanup guard could not verify termination. The directories are listed in the test-results artifact and were left intact for safety.
