# AION MCP Gateway

This repository is the source and release home for AION MCP Gateway. The application downloads updates from **GitHub Releases in this repository**; a Git branch by itself is not an installer feed.

## Day-to-day release flow

1. Make changes in `versions/<version>/source` and keep the source snapshot's version in sync with its package manifests.
2. Set `CURRENT_VERSION` to that version and push the changes to `origin/dev`.
3. The `Publish AION Windows Release` workflow builds the Windows x64 installer on a GitHub-hosted runner, signs an AION release manifest with the AION-only key, and publishes a GitHub Release. It has no reviewer gate.
4. An installed updater-enabled AION build checks that GitHub Release, verifies the AION signature and installer hash, then asks the user to confirm installation.

Use **Actions → Publish AION Windows Release → Run workflow** only to retry the version selected by `CURRENT_VERSION`. A published version is immutable; create a new version snapshot and update `CURRENT_VERSION` for the next release. The updater remains limited to Windows x64 NSIS installs.

## Current version

- Version: `0.1.1-dev`
- Source: [`versions/0.1.1-dev/source`](versions/0.1.1-dev/source)
- Release policy: the AION P-256 key `aion-update-release-2026-12`, pinned in the versioned source and in the desktop verifier.
- The existing installed `0.1.0-dev` build predates the AION updater. It needs a one-time install of the first updater-enabled installer; later compatible releases can be installed from within AION.

## Repository boundaries

- Version snapshots are kept under `versions/`; retain their source and third-party license notices.
- Generated installers and build caches do not belong in source history. Published binaries and updater metadata live in GitHub Releases.
- Keep `AION_UPDATE_RELEASE_PRIVATE_KEY_PEM` only as the GitHub Actions environment secret in `aion-update-signing`. Never put it in Git, an artifact, logs, or application settings.
- The `aion-update-signing` environment is restricted to `dev` and does not require a reviewer.
- The application repository and release feed are `kobv99/AION-MCP-Gateway`.
