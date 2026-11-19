# P-17 PREP — plugin/bundle inventory for DSH 0.2.2-rc.5 (campaign 29)

> **PREP ONLY — not staging acceptance, not a decision record.** Snapshot 2026-11-19 23:00–23:12 +05:00. Read-only: no profile/repo/lock/board change, no install, no exemption. This file is the only write.
> Owner signs every tentative decision below; P-17 later applies them in isolated staging.

## 1. Sources read and method

Files: live profile `C:\Users\Dmitry\.dsh\profiles\web\package.json` (deps :5-25, bundles :29-45), `cordis.patch.yml` (:1-164), `pnpm-lock.yaml` (pins), `pnpm-workspace.yaml` (patchedDependencies); installed manifests `<profile>/node_modules/<pkg>/package.json`; target `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` (`packages/util/official-bundles/src/bundles.ts`, `packages/boot/app-boot/src/plugin-compatibility.ts`, `apps/cli/package.json`); live checkout `C:\Reposit\deepseek-harness\deepseek-harness\apps\cli\package.json`; W2 `...\.work\analysis\2026-11-19\implementation-audit\02-runtime-deployment.md`; W3 `...\.work\analysis\2026-11-19\ecosystem\sub-01-installed-plugins.md`; plan `.work\plan-v0.3\29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md`.

Evidence tags (every number/version below is tied to one):

- **[E1]** `npm view <pkg> dist-tags versions time --json` plus `GET https://registry.npmjs.org/<pkg>` per-version manifests, run 2026-11-19 22:59–23:07. Latest/date/admitted sets come from here.
- **[E2]** installed `<profile>/node_modules/<pkg>/package.json`, read as JSON (version, `engines`, `peerDependencies`).
- **[E3]** live profile `package.json` / `cordis.patch.yml`, cited by line.
- **[E4]** target `bundles.ts`: retired set :37-42, optional set :56-73.
- **[E5]** admission replicated 1:1 from target `plugin-compatibility.ts:55-74,87-101` (own `engines.dsh` decides alone; else every `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer must satisfy; `includePrerelease:true`; `workspace:*` peers resolve to the runtime). In-memory Node script, semver 7.8.5 from target `node_modules`.
- **[E6]** reports: W2 = `02-runtime-deployment.md`; W3 = `sub-01-installed-plugins.md`; plan = `29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md`.
- **[E7]** host bundle set: `apps/cli/package.json` parsed for both checkouts (target :4 `0.2.2-rc.5`; live :4 `0.2.0-rc.2`).

Levels: **[C]** confirmed by file/command, **[G]** gap/unknown, **[P]** proposal. Target runtime for all admission checks = `0.2.2-rc.5`.

## 2. Inventory table (29 entries = 15 profile bundles + 14 installed non-bundle plugins)

`adm` = installed manifest passes 0.2.2-rc.5 admission **[E5]**. "candidates" = highest published versions that pass **[E1]**; a pass proves admission only, not runtime testing.

| plugin | installed | engines / peer requirement (installed) | retired? | npm latest (published) | candidates admitting 0.2.2-rc.5 | profile patch row | tentative decision | evidence |
|---|---|---|---|---|---|---|---|---|
| `@deepseek-ai/dsh-base` | host 0.2.0-rc.2 | bundle, no dsh req (0.2.2 pkg peer cordis ~4.1.0) | no | 0.2.2-rc.5 (2026-11-18; dist-tag latest stale 0.0.1-rc.1) | 0.2.2-rc.5 | L37-42, L43-47, L56-61, L114-116 | keep (host supplies 0.2.2-rc.5) | [E7][E1] |
| `@deepseek-ai/dsh-web-app` | host 0.2.0-rc.2 | bundle, no dsh req (0.2.2 peers cordis ~4.1.0, shell-env 0.2.2-rc.5, loader ~1.1.0) | no | 0.2.2-rc.5 (2026-11-18; latest stale 0.0.1-rc.1) | 0.2.2-rc.5 | L52, L90-97, L104-111 | keep (host supplies 0.2.2-rc.5) | [E7][E1] |
| `dsh-context` | 0.62.3 | peer dsh-session, dsh-client-ui-primitives, dsh-settings all `>=0.1.5-rc.1` (adm) | no | 0.86.0 (2026-11-18) | 0.86.0 (134/167 versions) | L75 override | update | [E2][E1] |
| `dsh-client-auto-continue` | 0.12.1 | peer dsh-settings `^0.1.0-rc.7 or ^0.1.7-0 or ^0.2.0-rc.1` (adm) | no | 0.20.1 (2026-11-17) | 0.20.1 (19/66) | L48 override | update | [E2][E1] |
| `dshmarket` | 1.66.8 | peer dsh-settings `^0.1.0-rc.7 or … or ^0.2.0-rc.1` (adm) | no | 1.73.23 (2026-11-19) | 1.73.23 (105/221) | — | update | [E2][E1] |
| `dsh-opencode-session` | 0.1.1 | none (adm) | no | 0.1.1 (2026-09-11) | 0.1.1 (installed = latest) | L11 override | keep | [E2][E1] |
| `dsh-opencode-go-usage` | 0.4.0 (GitHub `yascitom/dsh-opencode-go-box` commit `6b020b8`, patched) | peer typert-protocol, credentials, settings `^0.1.0-rc.6 or ^0.2.0-rc.1` (adm) | no | 1.4.2 (2026-11-07) — **different project** | 1.4.2 formally; not the installed code line | — | owner-decide (project switch vs keep GitHub) | [E2][E1][E6:W3 53] |
| `@deepseek-ai/dsh-experimental-agent-team-profile` | host 0.2.0-rc.2 | none in 0.2.2-rc.1 (peer cordis ~4.1.0) | **yes** — RETIRED | 0.2.2-rc.1 (2026-11-04; latest tag 0.1.5-alpha.2) | 0.2.2-rc.1 | — | remove (retired) | [E4:37-42][E1] |
| `@deepseek-ai/dsh-experimental-auto-review` | host 0.2.0-rc.2 | 0.2.2-rc.5 peers exact `0.2.2-rc.5` on 7 dsh packages | no (OPTIONAL, :66) | 0.2.2-rc.5 (2026-11-18; latest tag stale 0.1.6-alpha.1) | 0.2.2-rc.5 only (1/25) | — | update | [E4:56-73][E1] |
| `dsh-plugin` | 1.4.13 | no dsh req; peer cordis **4.0.1 exact** | no | 2.4.0 (2026-11-17) | all 78 pass DSH admission; **0/78** accept cordis 4.1.0 | — | owner-decide (disable/remove recommended) | [E2][E1] |
| `@deepseek-ai/dsh-experimental-schedule-bundle` | host 0.2.0-rc.2 | none (0.2.0-rc.2 peer cordis ~4.0.4) | **yes** — RETIRED | 0.2.0-rc.2 (2026-09-29; latest tag 0.2.0-rc.1) | 0.2.0-rc.2 | — | remove (retired) | [E4:37-42][E1] |
| `dsh-rus` | 0.1.0 (`link:` local, private) | none (adm) | no | not on npm | local only | — | owner-decide (locale consolidation) | [E2][E3:23] |
| `@dsh-mywork/controller` | 0.1.0 (tarball) | `engines.dsh 0.2.1-rc.5` + peer exact → **adm = false** | no | npm 404 | none on npm; source 0.2.0 declares `^0.2.2-rc.5` | — (bundle patch) | update (rebuild 0.2.0 from source) | [E2][E1][E6:W2 19; plan 159] |
| `@dsh-mywork/web` | 0.1.0 (tarball, old build) | peer `>=0.1.7-rc.2 <0.3.0-0` → adm = true | no | npm 404 | none on npm; source 0.2.0 declares `engines.dsh ^0.2.2-rc.5` | — (bundle patch) | update (rebuild 0.2.0 from source) | [E2][E1][E6:W2 20,52; web pkg :3,44] |
| `@liustack/modsearch` | 5.10.11 | none (adm) | no | 5.10.14 (2026-11-15) | 5.10.14 (56/56) | L118 insert | update | [E2][E1] |
| `@linxin666/dsh-web-all` | 0.4.4 | peer `@deepseek-ai/dsh >=0.2.0-rc.1` (adm) | no | 0.4.19 (2026-11-16) | 0.4.19 (declares `>=0.2.2-rc.3`; 40/40) | — (bundle absent; its rows not applied) | owner-decide (update 0.4.19 if family kept, else remove) | [E2][E1][E6:W3 8] |
| `@linxin666/dsh-client-ui-task-board` | 0.4.4 | peer `>=0.2.0-rc.1` (adm) | no | 0.4.19 (2026-11-16) | 0.4.19 (`>=0.2.2-rc.3`; 53/71) | L20 override (orphan) | owner-decide (same family) | [E2][E1][E6:W3 60] |
| `@linxin666/dsh-remote-web-ui` | 0.4.4 | peer `>=0.2.0-rc.1` (adm) | no | 0.4.19 (2026-11-16) | 0.4.19 (`>=0.2.2-rc.3`; 61/71) | L82 insert + config (owner lost) | owner-decide (also duplicate remote path) | [E2][E1][E6:W3 60] |
| `@linxin666/dsh-client-ui-skill-explorer` | 0.4.4 (transitive) | peer `>=0.2.0-rc.1` (adm) | no | 0.4.19 (2026-11-16) | 0.4.19 (53/53) | L4 insert (owner lost) | owner-decide | [E2][E1][E6:W3 60] |
| `@linxin666/dsh-ssh` | 0.4.4 (transitive) | peer `>=0.2.0-rc.1` (adm) | no | 0.4.19 (2026-11-16) | 0.4.19 (61/71) | L9 insert (owner lost) | owner-decide | [E2][E1][E6:W3 60] |
| `@linxin666/dsh-pet` | 0.4.4 (transitive) | peer `>=0.1.7-rc.1` (adm) | no | 0.4.19 (2026-11-16) | 0.4.19 (60/70) | L29 insert (owner lost) | owner-decide | [E2][E1][E6:W3 60] |
| `@goodandready/dsh-lanmode` | 0.8.19 | peer dsh-host-webserver `^0.1.7-rc.2 or ^0.2.0-rc.1` (adm) | no | 0.8.60 (2026-11-13) | 0.8.60 (47/104) | L90-163 managed lan-bind block | owner-decide (duplicate remote path; update 0.8.60 if kept) | [E2][E1] |
| `@nonamelego/dsh-catppuccin` | 0.5.9 | none installed (adm); latest `engines.dsh >=0.1.7-rc.1` | no | 0.7.5 (2026-11-17; beta 0.7.6-beta.0 2026-11-18) | 0.7.5 (87/87) | L62 override (orphan) | update | [E2][E1][E6:W3 60] |
| `dsh-locale-ru` | 0.1.1 | none (adm) | no | 0.1.1 (2026-09-04) | 0.1.1 (installed = latest) | L98 disabled | owner-decide (one locale path) | [E2][E1] |
| `dsh-locale-ru-plugins` | 0.1.0 (`link:` local) | none (adm) | no | not on npm | local only | L100 disabled | owner-decide (one locale path) | [E2] |
| `misakanet` | 2.40.0 | peer dsh-mcp-client `>=0.1.0-rc.8 <0.2.0 or … or >=0.2.0-rc.1 <0.3.0` (adm) | no | 3.19.0 (2026-11-17) | 3.19.0 (49/61) | — | update (manifest pin `2.40.0` must be edited) | [E2][E1] |
| `@deepseek-ai/dsh-subagent` | 0.2.0-rc.2 (`link:` checkout A) | peers `workspace:*` → adm = true by rule | no | not a host dep; old link | repoint to target sources | L121-123 insert | update (repoint link to target) | [E2][E7] |
| `@deepseek-ai/dsh-subagent-acp` | 0.2.0-rc.2 (`link:` checkout A) | peers `workspace:*` → adm = true | no | — | repoint to target sources | L125-133, L146-153 inserts | update (repoint link to target) | [E2][E7] |
| `@deepseek-ai/dsh-tool-subagent` | 0.2.0-rc.2 (`link:` checkout A) | peers `workspace:*` → adm = true | no | host ships 0.2.2-rc.5 | use host 0.2.2-rc.5 | L135-142, L155-162 inserts | update (drop link, use host) | [E2][E7] |

Notes: `[C]` installed-version rows were read, not inferred from `^` ranges. `[C]` live host is 0.2.0-rc.2, so rows "host 0.2.0-rc.2" mean "provided by the running installation, not by `node_modules`". `[G]` "adm" is formal admission; none of the **installed** third-party manifests carries a 0.2.2 entry in `dsh.compatibility` (their advisory maps stop at 0.2.0-rc.2, and admission ignores them).

## 3. Drifted profile facts (from W2; not re-derived)

- **[C]** Live GUI runs **0.2.0-rc.2** from source checkout A (tag `dsh-v0.2.0-rc.2`), not 0.2.1/0.2.2 — W2:8,16; live `apps/cli/package.json:4`. Target CLI is 0.2.2-rc.5 — target `apps/cli/package.json:4`.
- **[C]** Cutover never executed (`"cutover": false`, 2026-11-02) — W2:10; the live profile then drifted.
- **[C]** Registry recorded `manifestSha256=25d489ff…`, `lockSha256=d7c5d778…`; current hashes are `28b78302…`/`6d2f75a5…` → manifest and lock changed after 2026-11-02 — W2:28.
- **[C]** Controller tarball was rebuilt after install: lock integrity `sha512-uHn5ZRND…` (`pnpm-lock.yaml:87`) ≠ tarball `sha512-wIbUp…` (2026-11-09) — W2:25.
- **[C]** Installed controller is the 2026-11-07 build (`lib/index.js` sha256 `eec9252e…`) vs tarball 2026-11-09 (`3da1c6bf…`) — W2:58. Installed web is the 2026-10-17 build (`lib/client.js` 116,420 B vs ~206–211 KB at HEAD) — W2:52.
- **[C]** Live vs staging pins diverged (live → staged: 0.4.4→0.4.12, 0.62.3→0.78.2, 0.12.1→0.17.1, 1.4.13→2.2.5, 1.66.8→1.73.6, 2.40.0→2.50.1) — W2:30. Five live ranges cannot accept the staged versions — W3:64.
- **[C]** Lock currently agrees with installed third-party versions (`pnpm-lock.yaml:225` web-all 0.4.4, `:297` context 0.62.3, `:320` go-usage GitHub `6b020b8…`, `:437` misakanet 2.40.0), so the drift is tarball/build-side, not lock-vs-node_modules.
- **[C]** Snapshot at 23:08 of `.tmp/pack`: controller 0.1.0 (22:52) and 0.2.0 (22:57) both carry `engines.dsh ^0.2.2-rc.5`; web only 0.1.0 (17.10, old range); profile still installs `file:…-0.1.0.tgz` for both (`package.json:8-9`). Concurrent repack observed; **not certified here**.

## 4. Retained retired bundles — 2 of 15 (`dsh.profile.bundles` :37, :40)

| bundle | installed | npm highest | why remove | evidence |
|---|---|---|---|---|
| `@deepseek-ai/dsh-experimental-schedule-bundle` | host 0.2.0-rc.2 | 0.2.0-rc.2 (2026-09-29) | in `RETIRED_BUNDLES`; target CLI no longer depends on it, so P-17 cannot mount it | [E4:37-42][E7][E1] |
| `@deepseek-ai/dsh-experimental-agent-team-profile` | host 0.2.0-rc.2 | 0.2.2-rc.1 (2026-11-04) | same; retired even though a 0.2.2-rc.1 package exists | [E4:37-42][E7][E1] |

`RETIRED_BUNDLES` is exactly these two **[C: E4:37-42]**; app-boot removes them from profiles **[C: E4:36 comment]**. `@deepseek-ai/dsh-experimental-auto-review` is **not** retired — it is in `OPTIONAL_BUNDLES` (:66), so it stays eligible and updates to 0.2.2-rc.5.

## 5. Orphan patch rows — 7 (count: plan:136; enumeration: W3:60; rows verified in file)

Owner bundles are absent from `dsh.profile.bundles`, so no active bundle produces these ids; 4 of the rows carry `name:` and may still mount standalone **[G]**. `web-ui-i18n` (L102, `disabled:true`) is **not** in the 7.

| # | row / id | line | form | owner (inactive bundle) |
|---|---|---|---|---|
| 1 | `web-ui-skill-explorer` | L4-8 | insert (`name:`) | `@linxin666/dsh-web-all` |
| 2 | `web-ui-ssh` | L9 | insert (`name:`) | same |
| 3 | `web-ui-task-board` | L20-28 | config-only override | same |
| 4 | `web-ui-pet` | L29-36 | insert (`name:`) | same |
| 5 | `web-ui-skin-center` | L78-81 | config-only override | same |
| 6 | `web-ui-remote-web-ui` | L82-88 | insert + config | same |
| 7 | `dsh-catppuccin` | L62-74 | config-only override | `@nonamelego/dsh-catppuccin` |

**[G]** Whether rows 1/2/4/6 still mount standalone (they carry `name:`, while their ids also exist in the inactive bundle) was not executed. W3:60 counts all seven as owner-less; W3:58 says the whole linxin/lanmode/catppuccin set is outside the active stack, with runtime state idle since 2026-10-17. **[C]** W2 `02-runtime-deployment.md` does **not** contain the word "orphan" (grep over the file = 0), so the count provenance is plan:136 + W3:60, not W2 itself.

## 6. Plugins with NO 0.2.2-compatible version (owner decisions; exemptions forbidden)

1. **`dsh-plugin`** — **[C]** all 78 published versions pass DSH admission only because they declare **no** dsh requirement; every version's `peerDependencies["@deepseek-ai/cordis"]` is the exact pin `4.0.1` (2.4.0 example, [E1]), while the 0.2.2 stack is cordis **4.1.0** (`@deepseek-ai/dsh-base@0.2.2-rc.5` peer `~4.1.0` [E1]; plan:159). **0/78** published versions accept 4.1.0 — no update path. Owner must choose **disable** or **remove** (or knowingly keep an unsatisfied peer). No DSH exemption applies or may be used.
2. **`@dsh-mywork/controller`** — **[C]** installed 0.1.0 exact-pins `0.2.1-rc.5` and npm has no package (404); there is no compatible *published* version. This is not an owner exemption: source 0.2.0 now declares `^0.2.2-rc.5` (`packages/controller/package.json:3,30,34`) and must be packed/reinstalled (P-18).
3. **`dsh-opencode-go-usage`** — **[C]/[G]** the installed GitHub project (0.4.0) declares no 0.2.2 line, and npm `dsh-opencode-go-usage@1.4.2` is a **different project** [W3:27,53]; choosing npm is a replacement, not an update. Owner decision.

## 7. Open questions / gaps

- **[G]** Runtime behaviour of every "formally admitted" plugin on 0.2.2-rc.5 is untested here; the installed `dsh.compatibility` maps stop at 0.2.0-rc.2 and are ignored by `evaluatePluginCompatibility` (:55-74).
- **[G]** `dsh-plugin` cordis peer mismatch enforcement (pnpm warning vs hard install failure; duplicate-cordis at runtime) not tested. `pnpm-workspace.yaml:5` sets `autoInstallPeers: false`; the local patch entry is `:20-21`.
- **[G]** Loader handling of the 4 name-bearing orphan rows without their bundle (mount, skip, or error) unverified — no CLI run in this prep.
- **[G]** Three `link:` packages (`@deepseek-ai/dsh-subagent`, `-subagent-acp`, `-tool-subagent` at 0.2.0-rc.2, profile :5-7) point at checkout A; target CLI ships only `dsh-tool-subagent` 0.2.2-rc.5. Shadowing/duplicate-service effect on 0.2.2 unverified.
- **[G]** `.tmp/pack` changed during this read (controller 0.1.0/0.2.0 repacked 22:52/22:57; web 0.2.0 absent). The 0.2.0 controller tarball's manifest declares `@deepseek-ai/cordis ^4.0.2` while source declares `^4.1.0` — artifact provenance needs P-18 reconciliation.
- **[G]** `dshmarket`/`misakanet`/`catppuccin` installed manifests' advisory maps stop at 0.2.0-rc.2; no vendor statement for 0.2.2.
- **[C]** Official-bundle npm `latest` tags are stale (base/web-app `0.0.1-rc.1`, auto-review `0.1.6-alpha.1`); correct channel is `next` (`0.2.2-rc.5`). Never install official bundles by `@latest` [E1].

## 8. Counts (for the digest)

- 29 entries: 15 profile bundles + 14 installed non-bundle plugins.
- 12 tentative **update** (6 third-party npm: context, auto-continue, dshmarket, modsearch, catppuccin, misakanet; 1 official auto-review; 2 MyWork rebuilds; 3 link repoints); 3 keep (base, web-app, opencode-session); 2 remove (retired); 12 owner-decide.
- 2 retired bundles retained in profile; 7 orphan patch rows (3 config-only true orphans + 4 name-bearing; outside count: `web-ui-i18n`, disabled).
- 1 published-version dead end (`dsh-plugin`, cordis 4.1.0) → owner decision, no exemption; separately controller has no published package at all (rebuild, not an owner exemption) and go-usage is an identity decision (GitHub project vs npm project).
- **BLOCKER for M2 staging (not for this inventory):** no 0.2.0 web tarball, and profile still points at 0.1.0 tarballs; a staged install now would ship the controller build that 0.2.2 admission denies. Must finish P-18 repack/repoint first.
