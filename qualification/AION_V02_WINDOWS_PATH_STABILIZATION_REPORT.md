# AION V0.2 Windows Path Stabilization

- Base revision: `1b3d7954c81b3d97230e79b435f5e246788a88bc`
- Changed source scope: 7 modified paths, 0 added, 0 deleted
- Base source overlay SHA-256: `5b7b2e492f2cb1ecd1dfa20fb70796d9a711c9a572f895514904475c1c36e1d1`
- Candidate source overlay SHA-256: `bd82330744b6106c5cdf2aa5c6ea318979e8697b1f5e3895f02b986914e394bc`
- Source manifest SHA-256: `c1545b520d06ff25301126b35dac9da607464c25cd7caf3a2b8c148e41f8a116`
- Review patch SHA-256: `99ce2455e4c4100fd25339d503162c3df3f3619b9943c28078f20042bb22ab36`
- Root workflow SHA-256: `5c6afa82d593b9c2bb90cce27736ddcdb14c8cd1b09f833a98955035a9fbe015` (unchanged)
- Lockfile SHA-256: `feed2a065d31d21113fb609d4c133c69c9b4b9f461ca2cbf87a766d6a59160eb` (unchanged)
- Production execution gate: closed
- Desktop coordinator integration flag: false

## Confirmed failure causes and changes

1. The trusted Git context mixed canonical repository-root spelling with a non-canonical source-root spelling in the test comparison. The implementation now returns the canonical repository root, and the test compares canonical repository and source paths after resolving both. The exact source prefix remains `versions/0.1.1-dev/source/`.
2. The file identity helper required a requested path key to equal the canonical path key even after Windows `realpath` changed spelling. It now accepts path aliases only after proving supported local DOS paths on the same drive, ordinary single-link files, and matching nonzero volume and file identities. The original path components and source-root containment are still checked, and unavailable identity fails closed. The exact Windows spelling that triggered the GitHub runner failure was not included in available logs. Sanitized diagnostics now identify path support, drive match, file type/link state, and volume/file identity outcomes without printing absolute paths or contents.
3. The packaging regression had a stale static assertion for an older function call signature. It now checks forwarding of the trusted exact source-root prefix, the exact allowlist decision, and refusal of an unauthorized generated-looking path.

## Verification

- Full focused transactional/trust regression: 60 PASS, 0 FAIL, 1 SKIP.
- Builder-control/evidence-reader/V3 payload tests: 35 PASS, 0 FAIL, 1 SKIP.
- Packaging regression: 106 PASS, 0 FAIL, 2 SKIP.
- Full lint: 0 diagnostics. TypeScript build check: PASS.
- Native Worker contract build/tests: PASS, 55 assertions.
- Release metadata/trust suite: 216 passed; two child-process tests were blocked by the host's effective Windows PowerShell Restricted policy. The process exited nonzero, the mock network calls were not reached, and no policy change was made.
- Windows symlink fixture: SKIP because the host returned EPERM. Junction and hard-link rejection cases passed.
- Historical CI run 52902017354 passed Windows packaging and unsigned V3 evidence before this overlay. No actual package was rebuilt from the current uncommitted overlay. CI qualification remains false.

## Review evidence

- Manifest: `qualification/AION_V02_WINDOWS_PATH_STABILIZATION_SOURCE_MANIFEST.json`
- Patch: `qualification/AION_V02_WINDOWS_PATH_STABILIZATION.patch`
- Test results: `qualification/AION_V02_WINDOWS_PATH_STABILIZATION_TEST_RESULTS.json` (SHA-256 `7388ccf6d650761c04a694f6f10578d4458f60996eba5706d025289852a881bb`)
- No commit, push, workflow dispatch, signing, release, or installed-runtime change was performed.
