# AION MCP Gateway versioned workspace

This folder is a local Git repository on branch dev. It keeps one source snapshot per version so later development can continue from a recorded baseline.

## Current source snapshot

- Version: 0.1.0-dev
- Source: versions/0.1.0-dev/source
- The snapshot contains source, tests, documentation, the dependency lockfile, and license notices.
- Installed dependencies, generated dist folders, local Codex state, temporary smoke-test workspaces, native build outputs, downloaded build caches, local environment overrides, and portable runtime data are kept outside source.
- The copied build cache is preserved separately under versions/0.1.0-dev/artifacts/build-cache/source. Do not copy it to the next version.

## Existing application binary

versions/0.1.0-dev/artifacts/previous-build/ contains a portable EXE from the prior workspace. It was not rebuilt or tested during migration, so it is not verified against the copied source. Use Open Previous Build.lnk only to launch this prior binary. Its SHA-256 and metadata are in versions/0.1.0-dev/VERSION.json.

## Preparing the next version

1. Copy only the previous versions/<version>/source folder into versions/<next-version>/source. Keep the old version unchanged.
2. Create that version's artifacts folder and VERSION.json. Update package versions and release notes using the project's version workflow.
3. Review source changes and build scripts before running them. Build only reviewed local modules under the project policy.
4. Store new outputs under the new version's artifacts folder. Record the exact build command, source revision, hashes, and verification results in VERSION.json.
5. Add the new snapshot on branch dev. The copied source has its own ignore rules; force-add the version's docs folder and the two renderer files under apps/desktop/src/renderer/features/logs when they are part of the snapshot. Keep generated *.tsbuildinfo and all build caches out of source.
6. Review git status and the staged diff before committing.

## GitHub remote and updater trust status

- Remote: `https://github.com/kobv99/AION-MCP-Gateway` (`origin`), branch `dev`.
- The AION update policy pins the independent P-256 root `aion-update-release-2026-12` with SPKI SHA-256 `c67a75385e05afc95ec9e5d4f9ece79e7030029aa123b3753520a94474ea5720`.
- Desktop release feeds now point to `kobv99/AION-MCP-Gateway` for GitHub Releases; this only selects the source. The release-update channel remains disabled until signed AION metadata and package verification are connected.
- GitHub Actions environment `aion-update-signing` holds the private key as an environment secret. The bootstrap workflow only derives and prints its public key; it does not build, sign, or publish a release.
- `update-release-policy.json` deliberately has `authorities: []`. No AION release builder has been enrolled, so release signing and update acceptance remain fail-closed. The Desktop release-update channel is still disabled.
- The inherited metadata schemas and signer/verifier scripts still contain lnwjud-specific bindings, so no AION update payload is currently accepted.
- AION release signing, GitHub Releases publication, authenticated builder/verifier separation, and installed update/rollback verification are not complete. Do not describe the updater as connected until those steps are implemented and verified.
- The repository is currently public. Keep the private key out of source, artifacts, logs, and local application settings.

Push source changes only to `origin/dev` after review. Do not create or publish a release until the AION-specific signing and verification workflow is complete.
