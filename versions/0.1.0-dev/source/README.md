# AION MCP Gateway

AION MCP Gateway is a local desktop MCP gateway under active development. This repository is an independently maintained fork whose initial engineering foundation is the upstream lnwjud v5.9.7 source snapshot at commit `85264496cfdbb878d2db5fbb68f3552d7aa2f2e7`.

AION has its own desktop identity, application data root, MCP bridge namespace, Tunnel profile, runtime alias, and workspace metadata directory. It is not a clean-room rewrite, and the upstream MIT license and third-party notices remain in the repository.

## Development status

- Source version: `0.1.0-dev`.
- Windows x64 is the primary local build target.
- AION identity and data boundaries are being separated and verified incrementally.
- Tool registration does not establish that a tool is ready or functionally equivalent. Do not treat the upstream 299-tool catalog as 299 verified AION integrations.
- There is no AION-owned public update feed or release-signing trust root. Automatic update delivery is not considered independent until those are established.
- Builds from this checkout are development artifacts and are not signed public releases.

See [AION identity and compatibility boundaries](docs/AION_IDENTITY.md), [upstream provenance](docs/UPSTREAM_PROVENANCE.md), [license inventory](docs/LICENSE_INVENTORY.md), and the preserved [license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).

## Build and check

Requirements are pinned in `package.json` and `pnpm-lock.yaml` (Node.js 24.x and pnpm 10.15.0).

```powershell
corepack pnpm@10.15.0 install --frozen-lockfile
corepack pnpm@10.15.0 --filter @aion/desktop build
corepack pnpm@10.15.0 test:packaging
```

The Windows packaging command is `corepack pnpm@10.15.0 --filter @aion/desktop package:windows`. It produces local NSIS and Portable artifacts under `apps/desktop/dist/installers`; it does not install them.

## Project documents

- [Product identity](docs/AION_IDENTITY.md)
- [Security threat model](docs/SECURITY_THREAT_MODEL.md)
- [Feature parity matrix](docs/FEATURE_PARITY_MATRIX.md)
- [Runtime and release status](../PROJECT_STATUS.md)
- [Original upstream documentation snapshot](FULL_README.md)

The upstream documentation snapshot is retained as source reference material. Its release links and lnwjud installation instructions are not AION release instructions.