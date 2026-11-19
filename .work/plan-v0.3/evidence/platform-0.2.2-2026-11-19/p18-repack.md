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
