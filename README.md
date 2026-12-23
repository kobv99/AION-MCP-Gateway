# AION MCP Gateway versioned workspace

This folder keeps an immutable source snapshot per version.

## Current source snapshot

- Version: 0.1.0-dev
- Source: versions/0.1.0-dev/source
- The source contains code, tests, docs, package manifests, the dependency lockfile, and notices.
- Installed dependencies, generated dist folders, local Codex state, temporary smoke-test workspace, native build outputs, downloaded build caches, local environment overrides, and portable runtime data were kept out of source.
- Build caches from the original workspace were preserved separately under versions/0.1.0-dev/artifacts/build-cache/source. They are not part of the source snapshot.

## Existing application binary

versions/0.1.0-dev/artifacts/previous-build/ contains a portable EXE copied from the prior workspace. It was not rebuilt or tested during this migration, so it is not verified against the copied source. Its SHA-256 and metadata are in versions/0.1.0-dev/VERSION.json.

## Preparing the next version

1. Copy the previous versions/<version>/source folder to versions/<next-version>/source. Keep the old version unchanged.
2. Update package versions and release notes in the new source folder using the project's version workflow.
3. Review source changes and build scripts before running them. Build only reviewed local modules under the project policy.
4. Store new outputs under that version's artifacts folder. Record the exact build command, source revision, hashes, and verification results in its VERSION.json.
5. Do not copy artifacts/build-cache or the previous EXE into the next source snapshot. Regenerate pinned build dependencies when needed and verify them with the project's checks.

This local folder is not connected to a remote repository.
