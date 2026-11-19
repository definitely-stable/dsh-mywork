# P-18 — repack MyWork 0.2.0 tarballs from final M1 HEAD

**Срез:** E2/M2, plan task P-18; board `task-26`. **Исполнитель:** teammate `runtime-checkout`.
**Дата:** 2026-11-20 02:01–02:15 +05. **Статус:** `READY_FOR_REVIEW` (never PASS; приёмка — owner).
**Pack HEAD:** `a9d4776d2070bd773561f3995765e44f743829f1` (M1 code, P-15 green + V-M1 fixes). During verification the repo advanced to `f727ea4` — a docs-only commit: `git diff --stat a9d4776..f727ea4 -- ':!*.md' ':!.work'` = **empty**, so the packed code is the M1 code. My only source edit after packing is the stale-comment fix in `scripts/pack.mjs` (comment only, no rebuild needed).
**Factory dir:** `C:\DSH-Backups\migration-20261119-rc5\mywork-pack\` (was empty; now has both tarballs + `SHA256SUMS.txt` + `p18-pack-manifest.json`).

## 1. Commands, exit codes, durations (proven L-03/F-02 form)

| # | Command / action | Exit | Observation |
|---|---|---|---|
| 1 | `node <pinned 24.22.1> <explicit pnpm.mjs 12.4.2> run pack:local` — pinned Node first in PATH, `.tmp/pnpm-launch` pnpm.cmd shim in PATH, `npm_execpath` = explicit `pnpm.mjs`, TEMP/TMP outside the repo, `NODE_OPTIONS=--max-old-space-size=8192` | **0** | 227.9 s; workspace build inside the build-lock, then `pnpm pack`; log `p18-pack.log` (13 301 B). Tail: `pack: @dsh-mywork/controller@0.2.0` / `pack: @dsh-mywork/web@0.2.0` |
| 2 | `node .tmp/p18-verify.mjs` (extracts `package/package.json` + `package/lib/index.js` from each tgz; compares with source manifests) | **0** | all assertions pass; report `p18-verify.log` |
| 3 | copy both tgz to `C:\DSH-Backups\migration-20261119-rc5\mywork-pack\` + SHA256 manifest | 0 | `SHA256SUMS.txt`, `p18-pack-manifest.json` |
| 4 | **mutation** controller manifest `version 0.2.0 → 0.1.0` (backup → edit → test → restore), `node --test tests/scripts-pack-idempotent.test.mjs tests/publish-manifest.test.mjs` | **1** (expected red) | 6 tests / 5 pass / **1 fail**: `✖ the controller keeps the private flag and the tarball allowlist it ships today`; log `p18-mutation-tests.log` |
| 5 | restore manifest from `Copy-Item` backup + same focused tests | **0** | source SHA256 back to `E04E6860…6F90` (**equal**), tests 6/6 pass |
| 6 | `scripts/pack.mjs:41` stale JSDoc `0.1.0` → `0.2.0` (comment only) + focused tests | **0** | 6/6 pass; tarball SHA256 unchanged by the comment edit |
| 7 | tarball SHA re-check after all runs | — | `.tmp/pack` and factory copies are byte-identical to each other (see table); `pnpm pack` was re-run by tests and produced the same controller tarball SHA (deterministic for the same inputs) |

## 2. Tarballs and packed manifests

| Bundle | File | Size | SHA256 |
|---|---|---|---|
| controller | `dsh-mywork-controller-0.2.0.tgz` | 575 342 B | `3617E8DD22AC802A2CCFA388599C2701EB9FEF53B760B05994B2D9EE510966E9` |
| web | `dsh-mywork-web-0.2.0.tgz` | 62 061 B | `767BF96A61752EAF38570DD0AEF7FC0CEE820449D0AB7AFA67CAEAB32A93FCA2` |

Packed `package/package.json` vs source (asserted by `p18-verify.mjs`, exit 0):

| Field | controller | web |
|---|---|---|
| `name` | `@dsh-mywork/controller` = source | `@dsh-mywork/web` = source |
| `version` | `0.2.0` = source | `0.2.0` = source |
| `engines.dsh` | `^0.2.2-rc.5` = source | `^0.2.2-rc.5` = source |
| peer `@deepseek-ai/dsh` | `^0.2.2-rc.5` = source | `^0.2.2-rc.5` = source |
| peer `@deepseek-ai/cordis` | `^4.1.0` (P-12 design) = source | absent in source too (no cordis dependency) |
| dev `@deepseek-ai/cordis` | `4.1.0` exact = source | absent in source |
| no stale Cordis range | no `4.0.x` anywhere in packed manifest | same |
| `CONTROLLER_VERSION` | source `0.2.0` = packed `0.2.0` (grep in packed `lib/index.js`) | — |

Packed file lists: controller `{cordis.patch.yml, lib/index.js, package.json, LICENSE}`; web `{cordis.patch.yml, icon.svg, lib/client.js, lib/index.js, lib/index.d.ts(+map), lib/index.js.map, lib/types/client/index.d.ts, package.json, LICENSE}`. `files` allowlist honoured by `pnpm pack`.

## 3. Scope / boundaries

- Changed: `scripts/pack.mjs` (stale JSDoc example only). Artifacts: `.tmp/pack/*-0.2.0.tgz` (gitignored), factory dir (outside repo). No other source/manifest/lock edits; `git status --porcelain -- packages/controller/package.json` empty after restore.
- **Not in P-18** (P-17 execution owns them): repointing staging `file:` deps to these tarballs, staging profile install/boot, `--dump-config` row proof, HTTP acceptance (P-19). No live profile or live checkout touched.
- Tarballs are immutable evidence: their SHA256 did not change across the mutation run and the final focused-test run.
- **Freshness:** tarballs are built from `a9d4776`; any later code commit (none at time of packing — `f727ea4` is docs-only) would require repacking and re-hashing. The evidence records the exact pack HEAD for that reason.

## 4. Repack 2 (post-F-17-1) — SUPERSEDING hashes

The P-17 staging execution found F-17-1 (runtime adapters missed the 0.2.2 host services because `web-startup` provides them after `appReady`); the fix landed in `93b972e` (`fix(controller): mount the runtime after the host services arrive (F-17-1)`), on top of `4f7fd0f` (`feat(web): render the board fail state instead of a silent empty panel`). The cutover tarballs were therefore repacked from **HEAD `93b972e`** (`pack:local` exit 0, 231.6 s, same proven form); the packed set intentionally includes the UI fail-state render (additive, P-19 will verify it in the browser).

| Bundle | New file | New size | **New SHA256 (current factory artifact)** |
|---|---|---|---|
| controller | `dsh-mywork-controller-0.2.0.tgz` | 576 188 B | `A5FD903A562AFE63F59422DEE8FC802D7D1FED0B73459B8C3C8A2A5B2F22C26D` |
| web | `dsh-mywork-web-0.2.0.tgz` | 63 687 B | `9E3729C1048D223A6B9FF3DC9AA5B622CE74641D0DC4F8A48F11EDBE5AB7BB61` |

Verification (same `p18-verify.mjs`, exit **0**, `head=93b972e`): version 0.2.0, `engines.dsh ^0.2.2-rc.5`, peer dsh `^0.2.2-rc.5`, controller cordis peer `^4.1.0` / dev `4.1.0`, no 4.0.x, packed `CONTROLLER_VERSION=0.2.0`; packed `lib/index.js` SHA256 `E980D71F…6028` (the F-17-1 fixed bundle) and packed `lib/client.js` SHA256 `D42AB1FC…6183` (fail-state render) match the artifacts installed into staging (clean reinstall, `p17-execution.md`). Files in the factory were replaced; `SHA256SUMS.txt` and `p18-pack-manifest.json` updated (`sourceHead=93b972e`). Section 2 above keeps the first (pre-fix) hashes as history — they are **superseded** and must not be used for cutover.

## 5. Repack 3 (post-F-20-1) — SUPERSEDING hashes (current factory artifact)

The P-20 rehearsal found F-20-1 (raw `ctx.sessions` read without inject threw on Cordis 4.1.0; every MyWork model request failed). Fix landed in **HEAD `6147585`** (`fix(controller): resolve sessions through ctx.get without inject (F-20-1)`); the cutover tarballs were repacked from that HEAD (`pack:local` exit **0**, 236 s, same proven form; repo clean apart from evidence).

| Bundle | New size | **Current SHA256 (factory artifact — use these for cutover)** |
|---|---|---|
| controller | 576 532 B | `2C5E7A1155D6FE1A0D6A4043D228C7F58BE3AC9EBC77ED6EBA200CA0CE59535F` |
| web | 63 687 B | `9E3729C1048D223A6B9FF3DC9AA5B622CE74641D0DC4F8A48F11EDBE5AB7BB61` |

The web tarball is byte-identical to Repack 2 (no web source changed between `93b972e` and `6147585`); its SHA above is the same value, listed again because the artifact set is superseded as a whole. `p18-verify.mjs` exit **0** at `head=6147585` (version/engines/peer/cordis/no-4.0.x/CONTROLLER_VERSION all pass). Controller packed `lib/index.js` SHA256 is now `6A5B6565…A827` and equals the artifact installed into **staging** (clean reinstall exit 0, 6.1 s) and **p20-home** (P-20 rehearsal). `SHA256SUMS.txt` + `p18-pack-manifest.json` updated (`sourceHead=6147585`). Section 4 (`93b972e`: `A5FD903A…`/`9E3729C1…`) is **superseded**; Repack 3 is the only artifact set admissible for cutover.
