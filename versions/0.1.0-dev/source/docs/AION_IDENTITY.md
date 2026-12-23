# AION Product Identity

AION MCP Gateway uses its own product and local runtime identifiers:

- Development source version: `0.1.0-dev`.

- Electron product name and application ID: `AION MCP Gateway` and `local.aion.mcp.gateway`.
- Windows, macOS, and Linux desktop executable: `aion-mcp-gateway` (`.exe` on Windows).
- Local MCP launchers: `aion-mcp-stdio.cmd` on Windows and `aion-mcp-stdio` on macOS/Linux.
- Per-user application data root: `AION-MCP-Gateway`.
- Secure Tunnel profile and alias: `aion-mcp-gateway`, stored in the AION data root under `tunnel-client`.
- Windows containment and update-admission services: `AionContainment` and `AionUpdateAdmission`.
- Windows update payload: `AION-MCP-Gateway-Update-<version>-win32-x64.zip`.
- MCP client, server diagnostics, project-command approval fields, local scheduler labels, and the renderer bridge use AION identifiers. Runtime configuration uses `AION_*` environment variables, including `AION_WATCHER_PORT`, `AION_WATCHER_PAIR_PORT`, and `AION_GOAL_EVENT_PORT`; `0` requests an OS-assigned local port. Native task-owner and active-workspace metadata keep their legacy wire keys so bundled native hosts and existing protocol readers agree on the same fields.

The tunnel alias, data root, updater service, and containment service are distinct from the legacy lnwjud identifiers. AION does not migrate or delete the old tunnel profile or installed service. The new package has not been installed as part of this identity change.

## Compatibility and provenance

The source tree is an independently maintained AION fork whose initial engineering foundation is lnwjud v5.9.7. It is not a clean-room rewrite. The original MIT `LICENSE` and third-party notices remain intact.

Some persisted storage, task, native-protocol, and trust identifiers remain compatible with the earlier fork, including the `lnwjud-secret:v3` envelope, goal-event signing contract, task-owner metadata keys, durable task prefixes, and legacy signed-updater domain/key identifiers. New AION profiles use `aion.sqlite`. A pre-release AION data root with only `lnwjud.sqlite` keeps using that file in place, and AION never searches outside its own data root for it. AION writes project settings under `.aion/project-profile.json` and does not read or write `.lnwjud/project-profile.json`. Normal runtime configuration uses `AION_*`; old update-worker variables remain only within the disabled upstream update protocol. Update checks and installation are disabled, so those identifiers do not provide an AION update channel. Renaming persisted formats requires an explicit migration, and enabling updates requires a new AION trust root.

The original upstream repository and version references in historical engineering records and pinned provenance are retained as source attribution. The portable local build is unsigned and does not establish a trusted public updater or independent release-signing root.
