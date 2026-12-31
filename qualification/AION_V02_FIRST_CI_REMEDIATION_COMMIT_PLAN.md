# AION V0.2 First CI Failure Remediation Commit Plan

## State

- No source commit or push was created.
- Parent is `ca3168e1fbf7f5c9b710c2c3ad8e8d6efe7f02ff` on `candidate/v0.2-qualification`.
- The failed CI checkpoint remains unchanged.
- Production execution and Desktop integration flags remain false.
- A new CI artifact remains non-qualified until every required gate passes.

## Proposed commit

- Message `fix(update): resolve first CI qualification blockers`
- Source Manifest SHA-256 `453b253e904ad1a2945a913ea1679015c141ce528a4605615b99467d1a2a78c8`
- Source Overlay SHA-256 `ca0ca960590bb64dbf5b22971121b32e546b90141fc06e5824479299fc62e227`
- Root workflow SHA-256 `6b596e155d4f72b1d53f65fc8688112165c4cf977a53bf529bc2d0aeb324b7a5`
- Lockfile SHA-256 `feed2a065d31d21113fb609d4c133c69c9b4b9f461ca2cbf87a766d6a59160eb`
- Remediation patch SHA-256 `b038ece78154f6955859b890485146c501c2bb0546ca4353cd8f1c921adc9d0e`
- 32 tracked code and workflow paths are listed in the patch and source manifest.
- Proposed local evidence paths are the remediation source manifest, test results, commit plan, and patch in `qualification/`.

## Proposed paths

- `.github/workflows/aion-v02-candidate-qualification.yml`
- `versions/0.1.1-dev/source/.gitattributes`
- `versions/0.1.1-dev/source/apps/cli/src/runtime/stdio-mcp-runtime.ts`
- `versions/0.1.1-dev/source/apps/desktop/scripts/write-release-evidence.mjs`
- `versions/0.1.1-dev/source/apps/desktop/src/main/aion-transactional-release-provider.ts`
- `versions/0.1.1-dev/source/apps/desktop/src/renderer/features/LocalAccess.tsx`
- `versions/0.1.1-dev/source/apps/desktop/tests/aion-transactional-release-provider.node.test.mjs`
- `versions/0.1.1-dev/source/apps/desktop/tests/portable-data.test.ts`
- `versions/0.1.1-dev/source/apps/desktop/tests/transactional-package-handoff.node.test.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/app-runtime.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/connected.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/fork.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/local-portable.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/local-state-core.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/original.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/probe06.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/rw.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/search-core.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/src/http.ts`
- `versions/0.1.1-dev/source/packages/mcp-server/state09.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/state10.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/tasks-core.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/test-core.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/test-project.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/test-search.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/test-tasks.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/trial09.mjs`
- `versions/0.1.1-dev/source/packages/mcp-server/trial10.mjs`
- `versions/0.1.1-dev/source/packages/process/src/windows-update-package.ts`
- `versions/0.1.1-dev/source/scripts/update-trust/build-aion-v3-ci-payload.mjs`
- `versions/0.1.1-dev/source/scripts/update-trust/build-aion-v3-ci-payload.test.mjs`
- `versions/0.1.1-dev/source/tests/packaging/windows-trust-evidence.test.ts`
- `qualification/AION_V02_FIRST_CI_REMEDIATION_SOURCE_MANIFEST.json`
- `qualification/AION_V02_FIRST_CI_REMEDIATION_TEST_RESULTS.json`
- `qualification/AION_V02_FIRST_CI_REMEDIATION_COMMIT_PLAN.md`
- `qualification/AION_V02_FIRST_CI_REMEDIATION.patch`

## Excluded paths

- Eight pre-existing untracked qualification files remain untouched.
- Build outputs, dependency caches, runtime data, temporary fixtures, ignored binaries, and unrelated work are excluded.
- Installed AION Runtime, Full Bypass, tunnel configuration, credentials, backups, and production trust roots are unchanged.

## Approval boundary

Owner approval is required before staging or creating this local commit. Push requires separate approval for the resulting exact commit SHA. No signing, publication, deployment, merge, installed-runtime update, or Windows restart is included.
