# AION MCP Gateway 0.1.1-dev

This source snapshot adds the AION-specific Windows update trust path and GitHub Release publishing workflow. The previous `0.1.0-dev` snapshot remains unchanged.

## Build and update path

- `CURRENT_VERSION` selects this snapshot.
- A push to `dev` that changes this source snapshot starts `.github/workflows/publish-aion-windows.yml`.
- The workflow builds Windows x64 NSIS and Portable packages on a GitHub-hosted runner and verifies the generated release evidence.
- The signing job runs in the `aion-update-signing` environment. Its only signing secret is `AION_UPDATE_RELEASE_PRIVATE_KEY_PEM`; the AION public root is pinned in `source/config/update-release-policy.json` and the app verifier.
- The job creates a GitHub Release tagged `v0.1.1-dev`. The app checks the exact release tag, verifies `AION-RELEASE.json`, downloads the NSIS package only after signature verification, and checks its SHA-256 and size before offering installation.
- In-app installation still requires explicit confirmation. Windows Authenticode signing is not configured; the updater's Authenticode check is explicitly disabled because the AION release signature and package hash are the trust check used by this build.

The exact hosted build result is recorded by the matching GitHub Actions run and the GitHub Release's `AION-RELEASE.json` and `PROVENANCE.json`. A published package does not by itself prove an installed update completed successfully.

## First install

An existing `0.1.0-dev` installation predates the AION updater. Install the first updater-enabled Setup package once from the GitHub Release. Later signed Windows x64 releases can be checked and installed from AION.
