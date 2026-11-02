# Platform migration target: DSH 0.2.1-rc.5

Selected target: `b830ec950faba0a46dda564be3e2d854afed94f1`, short pin `b830ec950`, tag `dsh-v0.2.1-rc.5`. Historical platform base: `639ed0153`, version `0.2.0-rc.2`; its delta and evidence remain historical records. This document selects the migration target, not production acceptance.

## Decisions

User approved a separate source checkout, target-only MyWork support, updates of installed plugins, and replacement of the GitHub quota plugin by npm `dsh-opencode-go-usage@1.4.1`. DSH Toolchain is excluded. No version exemptions or silently disabled failing plugins. Old launcher and coherent rollback data must survive.

## Verified target differences

- Session create can mint a replacement for a nonblank requested identity. Adoption must inspect and resolve the existing Agent, retain its ID, validate header preset plus subsequent selections, and recheck scope after activation.
- Effective cwd is a Session projection distinct from the immutable original cwd. Worker adoption refuses a directory outside its requested worktree.
- Compatibility uses top-level `engines.dsh` before DSH peers. Both shipped bundles pin `0.2.1-rc.5`; nested `dsh.engines` is removed. `scripts/verify-dsh-compatibility.mjs --dsh-checkout PATH` runs 12 actual gate verdicts against this exact source commit.
- Node floor is `^22.19.0 || >=24.0.0`; DSH uses pnpm 11.28.5, TypeScript 6.0.3 and Cordis 4.0.5. MyWork keeps pnpm 12.4.2 and tsdown 0.22.2.
- Retired experimental schedule bundle is replaced by Web Schedule composition. Historical undelivered Teams mail must be drained before cutover.
- Web trust uses webStartup; wildcard listener addresses are rejected. Preserve authentication, pairing and Host/Origin checks on a concrete physical LAN address.
- New remote UI can select a VPN interface and enables its relay by default. Staging explicitly uses a physical-interface Host bind and no automatic relay/tunnel; the plugin itself stays enabled.
- Generated cordis.yml is rebuilt, not hand-migrated. Existing authored row names for skill explorer, SSH and remote UI need updating to the packages mounted by web-all 0.4.12.

## Acceptance and remaining work

Execution ledger: `.work/reports/dsh-migration-2026-10-31.md`. Target DSH frozen install, all nine build gates and clean sdk-minimal launch have passed. Production cutover requires complete Node matrix, real Host adoption/restart, restored-data drill, all plugin/GUI functions and bounded LLM canary. Source or static compatibility success alone is not runtime acceptance.

No live launcher switch, schema downgrade or legacy-board cutover is authorized before those gates pass. B-37, Beads latency and metadata CAS characterization remain subsequent independent slices.
