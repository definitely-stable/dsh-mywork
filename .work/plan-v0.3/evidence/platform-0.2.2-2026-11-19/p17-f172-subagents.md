# p17-f172 — F-17-2: 0.2.2 subagent patch rows on staging (re-target, not drop)

**Slice:** M2 config decision F-17-2 (staging only), campaign 29. **Owner:** m0-gates (task-40).
**Base:** staging profile `C:\DSH-Backups\migration-20261119-rc5\home\profiles\web` (P-17 prep/execution tree);
repo HEAD `62187cf`. **Date:** 2026-11-20. **Status:** `READY_FOR_REVIEW` (decision: re-target; final P-22/M3 decision is Lead's).

**Boundaries held:** live profile `C:\Users\Dmitry\.dsh`, repo source, cutover artifacts untouched; no service start/stop;
staging only; raw command reports kept in scratch `.tmp/f172-dumpconfig.{out,err}.log`, `.tmp/f172-backup/` (gitignored);
no credentials/tokens read or recorded.

---

## 1. Defect (P-17 execution observation)

Staging dump-config emitted warnings for 5 patch rows whose target ids do not exist on 0.2.2:
`subagents-service`, `subagent-provider-antigravity`, `tool-subagent-antigravity`,
`subagent-provider-antigravity-claude`, `tool-subagent-antigravity-claude`
(P-17 prep kept all five verbatim: `p17-staging-prep.log:67-70,185-188`, `p17-staging-prep.md:70`).
They were the only trace of the live antigravity ACP subagent providers; on staging they were not mounted.

Root cause is the **loader patch form**, not the packages: 0.2.2 adds rows only through an `insert:` list. A bare
`- id: <new-id> name: ...` entry targets an existing row; an unknown target is warned and skipped
(`packages/boot/app-boot/src/config-schema/document.ts:28-29`: «An insert appends entries … Unknown targets and
non-insert patches without a nonempty id are warned and skipped»). The canonical form is
`packages/subagent/subagent-claude-code/cordis.patch.yml:1-8` (and `docs/user/develop/basic/config.md:37`).

## 2. Investigation — 0.2.2 ids/schema (file:line)

| Fact | Evidence in target checkout `dsh-0.2.2-rc.5` |
|---|---|
| `subagent` service row is mounted by the base bundle with id **`subagent`** (old row id `subagents-service` is not the 0.2.2 id, and a second copy is redundant) | `packages/bundle/base/cordis.patch.yml:363` (`- id: subagent`, `name: '@deepseek-ai/dsh-subagent'`) |
| ACP provider package still exists and its config schema still has every old field (`providerName`, `command`, `args`, `permission`, `env`, `disposeEofGraceMs`, `disposeGraceMs`) | `packages/subagent/subagent-acp/package.json` (name `@deepseek-ai/dsh-subagent-acp`, v0.2.2-rc.5) + README «Configuration» table |
| `@deepseek-ai/dsh-tool-subagent` still exists; config accepts `provider`, `toolName`, `maxDepth: 'provider-managed'`; `provider`+`toolName` are required/used | `packages/subagent/tool-subagent/src/index.ts:52,79,84,101`; README config table |
| `backgroundMode` and `enableRunInBackground` were REMOVED from `tool-subagent` in 0.2.1 — both must be dropped from rows, provider/toolName/maxDepth kept | `docs/upgrade-guide/v0.2.1-alpha.1/subagent-activations/guide.md:12,18`; also `native-subagent-bundle-tools/guide.md:16` («Remove obsolete `backgroundMode` settings») |
| New rows are added only via `insert:` list (profile patches go through the same `applyEntryPatches`) | base/web-app patches and `packages/subagent/subagent-claude-code/cordis.patch.yml:1-8`; `packages/boot/app-boot/src/profile.ts:28,749-758`; docs `docs/user/develop/basic/config.md:37` |
| Base does NOT mount ACP providers by itself; they must be user-layer insert rows (as the live profile did) | `packages/bundle/base/cordis.patch.yml` has no `subagent-provider-*` row; `subagent-acp` README «mount the seam, mount this provider» |

**Decision:** re-target is possible and safe → keep functionality. Only changes: (a) wrap the 4 provider/tool rows in
`- insert:`; (b) drop the redundant `subagents-service` row (base supplies `subagent`); (c) drop the two keys removed by
the 0.2.1 migration (`backgroundMode`, `enableRunInBackground`). Provider command/args/permission/dispose settings,
tool names (`deep_research`, `deep_research_claude`), provider registry names and `maxDepth: provider-managed` are kept
byte-identical. **No functionality is dropped**; the removed knobs no longer exist upstream (every delegation is a
managed activation now).

## 3. Before / after (staging `profiles/web/cordis.patch.yml`)

**Before** (`sha256 4259AFB0C4EAD1A54A08DB16B820E3C31881205E04BA7BE38CE741AC43294AFB`, 111 lines, 18 top-level entries;
backup: `.tmp/f172-backup/cordis.patch.before.yml`):

```yaml
- id: subagents-service
  name: '@deepseek-ai/dsh-subagent'
# 1. Antigravity Gemini 3.8 Flash (High Thinking) via Google AI Pro
- id: subagent-provider-antigravity
  name: '@deepseek-ai/dsh-subagent-acp'
  config: { providerName: antigravity-research, command: 'C:/Users/Dmitry/AppData/Local/agy/bin/agy.exe',
            args: [...], permission: allow, disposeEofGraceMs: 3500, disposeGraceMs: 2000 }
- id: tool-subagent-antigravity
  name: '@deepseek-ai/dsh-tool-subagent'
  config: { provider: antigravity-research, toolName: deep_research,
            enableRunInBackground: true, backgroundMode: one-shot, maxDepth: 'provider-managed' }
# 2. Antigravity Claude Sonnet 4.6 … (same two-row pattern with antigravity-claude / deep_research_claude)
```

**After** (`sha256 FAA3F6CF0DA2C94519CFFED19DF92450B55E6E543267611649642894A2ABD392`, 14 top-level entries =
13 id-targeted rows + 1 `insert:` list with 4 rows):

```yaml
- id: modsearch
  name: '@liustack/modsearch'

- insert:
    - id: subagent-provider-antigravity
      name: '@deepseek-ai/dsh-subagent-acp'
      config:
        providerName: antigravity-research
        command: 'C:/Users/Dmitry/AppData/Local/agy/bin/agy.exe'
        args: ['--model','gemini-3.8-flash-high','--effort','high','acp','--dangerously-skip-permissions','--disable-telemetry']
        permission: allow
        disposeEofGraceMs: 3500
        disposeGraceMs: 2000
    - id: tool-subagent-antigravity
      name: '@deepseek-ai/dsh-tool-subagent'
      config: { provider: antigravity-research, toolName: deep_research, maxDepth: 'provider-managed' }
    - id: subagent-provider-antigravity-claude
      name: '@deepseek-ai/dsh-subagent-acp'
      config: { providerName: antigravity-claude, command: 'C:/…/agy.exe', args: [...], permission: allow,
                disposeEofGraceMs: 3500, disposeGraceMs: 2000 }
    - id: tool-subagent-antigravity-claude
      name: '@deepseek-ai/dsh-tool-subagent'
      config: { provider: antigravity-claude, toolName: deep_research_claude, maxDepth: 'provider-managed' }
```

`subagents-service` row removed (base `subagent` row covers it); `backgroundMode`/`enableRunInBackground` removed per
§2. All other 13 rows of the staging patch are byte-identical (webserver bind/port, locale, web search, etc. untouched).

## 4. Validation (commands, exit codes, observations)

All commands under pinned Node v24.22.1
(`C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`), target checkout
`C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`, staging `DSH_HOME=C:\DSH-Backups\migration-20261119-rc5\home`,
`npm_execpath` = the checkout's pnpm 11.28.5 `pnpm.mjs`, TEMP/TMP outside the repo (L-03 form).

| # | Check | Command | Exit | Observation |
|---|---|---|---|---|
| 1 | YAML parse + structural assertions (js-yaml 4.3.2 from the target checkout) | `node .tmp/f172-validate.mjs <staging-patch>` | **0** | `ok:true`, topLevelEntries **14**, insertEntries **4** with exactly the four ids, `hasAllRequired:true`, `staleIdsAbsent:true` (`subagents-service` gone), `backgroundKeysAbsent:true` |
| 2 | Real loader composition | `node --import tsx/esm apps/cli/src/bin.ts --profile web --dump-config` (cwd = target checkout, env above; stdout/stderr captured) | **0** | **stderr: 0 lines** — no `patch entry not found`, no skipped-row warnings at all (previously 5). Composed config (1407 lines) contains the four rows with the expected names/configs |
| 3 | Rows present in composed config | same stdout | — | `- id: subagent-provider-antigravity` → `name: '@deepseek-ai/dsh-subagent-acp'`, `providerName: antigravity-research`, `args` intact; `- id: tool-subagent-antigravity` → `provider: antigravity-research`, `toolName: deep_research`, `maxDepth: provider-managed`; same pair for `…-claude` with `claude-sonnet-4-6` / `deep_research_claude`; base `- id: subagent` row present once |
| 4 | Before/after hashes | `Get-FileHash` | — | patch `4259AFB0…` → `FAA3F6CF…` (the only file whose content changed); `package.json 278857DE…`, `pnpm-lock.yaml 94C1D568…`, `pnpm-workspace.yaml AD826A4C…`, `cordis.yml C300DCF2…` unchanged content (dump-config touched cordis.yml mtime only; content still the generated empty-root stub `[]`) |

Raw run outputs (not committed): `.tmp/f172-dumpconfig.out.log` (1407 lines), `.tmp/f172-dumpconfig.err.log` (empty),
`.tmp/f172-backup/cordis.patch.before.yml`; the validation script `.tmp/f172-validate.mjs`.

## 5. Owner-visible summary (one line for the M3 report)

> Staging F-17-2: the two antigravity ACP subagent providers and their `deep_research` / `deep_research_claude` tools
> are **re-targeted to the 0.2.2 `insert:` row form and mount again** (dump-config exit 0, no skipped-row warnings);
> the redundant `subagents-service` row is dropped (the `dsh-base` bundle mounts `subagent`), and the obsolete
> `backgroundMode`/`enableRunInBackground` knobs are removed per the 0.2.1 migration guide. **No functional loss** —
> live profile is untouched; providers still point at the owner's `agy.exe` command/model args.

## 6. Not proven / limitations (honest)

- **No runtime/boot proof of provider execution**: `--dump-config` proves composition/mountability only. A real
  delegation through `agy.exe` (external binary available? model quota?) was not attempted — provider behaviour is
  P-19/P-20 (canary) territory and the ACP child is an external Google AI Pro command.
- **No boot of the staging server**: starting staging on its profile config would bind port 3080 (live GUI conflict);
  the P-17 execution owner does the staging boot. Composition proof here is `--dump-config`.
- **Staging bookkeeping is now stale**: `migration-registry.json.stagingManifestHashes["cordis.patch.yml"]` still says
  `4259AFB0…`; the P-17 owner must refresh it (and `cordis.yml` mtime) after accepting this patch edit. This file was
  NOT edited here (outside F-17-2 write scope).
- **Concurrent-session note:** the staging patch was edited 2026-11-20 02:19–02:20 MSK while the F-17-1 owner works on
  the same staging tree. Base hash before edit `4259AFB0…` matched the P-17 registry; if F-17-1 must touch
  `cordis.patch.yml`, re-read the file (current after-hash `FAA3F6CF…`) instead of applying a stale copy.
- Deferred to the P-22/M3 cutover decision: whether the antigravity ACP rows travel into the live profile (they are
  staging-only here; the cutover profile swap would carry whatever the staging patch contains).

## 7. Status

`READY_FOR_REVIEW` — re-target applied in staging only; validation exit 0 with empty stderr; owner-visible loss: none.
Final P-22/M3 acceptance decision belongs to the Lead.
