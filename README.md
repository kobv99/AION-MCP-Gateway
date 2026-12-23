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

This repository has no remote. Do not push it unless explicitly requested.
