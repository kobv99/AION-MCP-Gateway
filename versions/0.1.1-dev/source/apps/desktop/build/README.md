# Desktop build resources

This directory contains source build resources used by Electron Builder, including the branded AION MCP Gateway application icons and NSIS include file.

The MCP stdio launcher files (`aion-mcp-stdio.cjs` and `aion-mcp-stdio.cmd`) are **generated artifacts**, not source files. `pnpm build` / `pnpm package:windows` regenerates them from the current CLI entrypoint before packaging. They are intentionally ignored by Git so stale local bundles and machine-specific build content cannot become part of the public source tree.

The source release package uses:

- `build/icon.ico` for the Windows executable, installer, and uninstaller branding.
- `build/icon.png` as an application image resource.
- `signAndEditExecutable: true` so Electron Builder can apply executable metadata/icon editing.
- x64 NSIS, per-user installation, with a user-selectable installation directory.
- `deleteAppDataOnUninstall: false`, so uninstalling the application does not automatically delete AION user data.

The local portable command is `pnpm --filter @aion/desktop package:windows:portable-local`. It emits only the AION-branded Portable executable and its runtime dependencies under `dist/portable-local/`, without replacing artifacts under `dist/installers/`. It excludes the release update launcher, update worker, and release-evidence hooks while AION's independent update trust root remains unconfigured. It does not install the app or enroll a Windows service.

Do not hand-edit generated stdio bundles. Change their source under `apps/cli/` or the launcher generator script, rebuild, and verify the resulting package instead.
