# AION V0.2 Candidate Commit Approval Plan

## Approval state

No files are staged and no commit or push has been created. Owner approval is required before the proposed local commit.

## Candidate identity

- Repository `kobv99/AION-MCP-Gateway`
- Worktree `D:/Dev/AION-MCP-Gateway/.git-update-worktree/.candidate-native-transaction`
- Current HEAD and base revision `ac963cdd271a71c0ec7476e4c06d0ee5c89a657b`
- The worktree is detached at the base revision. The local Candidate branch does not exist yet.
- A read-only GitHub branch search found no remote `candidate/v0.2-qualification` branch.
- Source scope remains 86 paths, 23 added, 63 modified, 0 deleted
- Source overlay SHA-256 `06fb194dcb0045c1ecccf6abbc46a16232f91e96a61d6fe55c28fa143110db1d`
- Frozen 86 source manifest document SHA-256 `c8db66affad83f1f7b473f78295afd7979a253e45dc2867c5241fa4970262807`
- Frozen 86 prior root workflow SHA-256 `6d90debf293d5eb48462ac2bbece9852a9b73c247a1eb9ed9faabdfe9e8931d2`
- Revised diagnostic root workflow SHA-256 `600cde16443d08010f97237a51807c83a8c976c779b9c2fcd746dc25d0166974`
- Revised complete review patch SHA-256 `b319b5bd0e612acc05110fdfb177940e1afc55a4dce7004af536a985da346215`
- Lockfile SHA-256 `feed2a065d31d21113fb609d4c133c69c9b4b9f461ca2cbf87a766d6a59160eb`

The workflow-only revision leaves all 86 source paths and the source overlay digest unchanged. The prior workflow and complete patch remain preserved as Frozen 86 evidence.

## Proposed commit

- Message `feat(update): qualify AION V3 transactional release candidate`
- Destination branch `candidate/v0.2-qualification`
- Exact paths are listed in `qualification/AION_V02_CANDIDATE_COMMIT_MANIFEST.json` under `stagedPaths`. The list contains 86 Source paths, the root Candidate workflow, and selected qualification evidence.

The qualification evidence set stages redacted review copies for files containing local fixture paths or a local account identifier. Original local evidence remains unchanged and excluded. The original 86-path manifest is preserved as checkpoint evidence. A commit-safe manifest records pointers to the redacted copies and the revised workflow.

Excluded material includes generated binaries, `node_modules`, native `bin` and `obj` trees, temporary fixture directories, local credentials or environment data, and the duplicate stabilization source-overlay patch. No unrelated Browser/CDP or Computer Use paths appear in the proposed Source inventory.

## GitHub workflow review

The revised workflow is push-triggered only for `candidate/v0.2-qualification`. It checks out and verifies the exact event SHA, uses `contents: read`, pins every third-party action to a full commit SHA, and references no production secret or `id-token`. The `dev` publish workflow does not match this branch. Signing-root bootstrap is manual and guarded to `dev`.

The diagnostic artifact receives a status JSON with `NON-QUALIFIED` when any required gate fails. The qualified non-signing artifact upload runs only after all gates pass. Nothing publishes, deploys, signs, merges, or promotes a release. The reviewed Desktop subset avoids the full acceptance script that invokes PowerShell with ExecutionPolicy Bypass.

## Owner approvals required

1. Approve the local Candidate commit using the exact path list in the commit-safe manifest.
2. After approval, create the local Candidate branch from the exact current HEAD, then create the commit.
3. Review the actual commit SHA, Git tree SHA, changed paths, and clean worktree.
4. Approve a separate push of that exact SHA to `candidate/v0.2-qualification`. The push automatically starts the non-signing diagnostic workflow.
5. Treat hosted output as diagnostic while any gate is failing. Production signing, release publication, deployment, and Installed Runtime changes remain out of scope.

No exact commit SHA or Git tree SHA is available before the approved commit.
