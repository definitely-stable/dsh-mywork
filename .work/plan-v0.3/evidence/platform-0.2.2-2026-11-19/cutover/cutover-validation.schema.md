# `cutover-validation.json` — staged-profile validation marker schema (v3 draft)

**Status: DRAFT (E2-PREP v3, campaign 29). Producer: P-17 execution + P-19 acceptance (keys to be finalized
with runtime-checkout during P-17/P-19). Consumer: `cutover.ps1` (`Get-StagedProfileValidation`), which REFUSES
the switch when the marker is missing or invalid — before any process is stopped.**

The marker lives inside the staged profile directory:
`C:\DSH-Backups\migration-20261119-rc5\home\profiles\web\cutover-validation.json`.
It travels with the profile into the live path on switch (the installed profile keeps the marker as proof of which
validated set is running).

## Versioning

- `schemaVersion` is an integer. The draft consumer supports **`1`** only (`$script:MarkerSchemaVersionsSupported`).
- A marker with a different/missing `schemaVersion` is refused. Bump the integer on any incompatible change and add the
  new value to the supported list in the same commit that changes the consumer.

## Fields (schemaVersion = 1)

| Field | Type | Required | Consumer check |
|---|---|---|---|
| `schemaVersion` | integer | yes | must be in the supported list (currently `[1]`) |
| `stagedProfilePath` | string (absolute) | yes | must equal the staged profile path being validated (normalized; trailing separators ignored) |
| `profileManifestHashes` | object | yes | SHA256 of `package.json`, `cordis.yml`, `cordis.patch.yml`, `pnpm-lock.yaml` in the staged profile must match |
| `myworkPackTarballs` | array of `{path, sha256}` | yes | every tarball file must exist and its SHA256 must match (both MyWork 0.2.0 tarballs) |
| `bootStderrLog` | `{path, sha256}` | yes | the P-17 boot stderr log must exist and match (evidence source for the no-skip proof) |
| `noSkippedBundles` | object | yes | `proof` non-empty string; `skippedBundles` array must be EMPTY; `myworkControllerActive` and `myworkWebActive` must both be `true` |
| `p19Acceptance` | `{id, verdict}` | yes | `id` non-empty; `verdict` ∈ `PASS`, `PASS-WITH-FINDINGS`, `PASS WITH FINDINGS` |
| `p21DrillEvidence` | `{id}` | yes for M3 | `id` non-empty. **Staging P-21 drill exception:** the drill runs before the final marker can cite its own id, so the drill may pass `-AllowIncompleteP21Drill`; the final M3 switch refuses a marker without it |
| `timestamp` | ISO 8601 string | yes | parseable; recorded in the registry (ConvertFrom-Json may deliver a `[datetime]` — both are accepted) |
| `headSha` | 40-hex string | yes | must equal the target commit `9c2670d3bce5275e0d1610272958121af87787bb` |

Additional consumer-side guard (not in the marker): the staged profile `package.json` must NOT still point at
`@dsh-mywork/*-0.1.0.tgz` (P-18 pending) — admission on 0.2.2 rejects `engines.dsh 0.2.1-rc.5`, so this would be a
silent skip discovered only in the boot log.

## Example

```json
{
  "schemaVersion": 1,
  "stagedProfilePath": "C:\\DSH-Backups\\migration-20261119-rc5\\home\\profiles\\web",
  "profileManifestHashes": {
    "package.json": "<SHA256>",
    "cordis.yml": "<SHA256>",
    "cordis.patch.yml": "<SHA256>",
    "pnpm-lock.yaml": "<SHA256>"
  },
  "myworkPackTarballs": [
    { "path": "C:\\DSH-Backups\\migration-20261119-rc5\\mywork-pack\\dsh-mywork-controller-0.2.0.tgz", "sha256": "<SHA256>" },
    { "path": "C:\\DSH-Backups\\migration-20261119-rc5\\mywork-pack\\dsh-mywork-web-0.2.0.tgz", "sha256": "<SHA256>" }
  ],
  "bootStderrLog": {
    "path": "C:\\DSH-Backups\\migration-20261119-rc5\\logs\\p17-boot.stderr.log",
    "sha256": "<SHA256>"
  },
  "noSkippedBundles": {
    "proof": "boot-stderr-scan",
    "skippedBundles": [],
    "myworkControllerActive": true,
    "myworkWebActive": true
  },
  "p19Acceptance": { "id": "P-19-acceptance-<date>", "verdict": "PASS-WITH-FINDINGS" },
  "p21DrillEvidence": { "id": "P-21-rollback-drill-<date>" },
  "timestamp": "2026-11-20T12:00:00+05:00",
  "headSha": "9c2670d3bce5275e0d1610272958121af87787bb"
}
```

## Producer handoff (P-17 execution / P-19 acceptance)

1. P-17 execution produces the staged profile (installed 0.2.0 tarballs, regenerated lock via prepareProfile, clean
   boot with `DSH_HOME=<staging home>`), capturing boot stderr to a file under the staging `logs/`.
2. Verify: no `skipping profile bundle` for MyWork; both rows active in `--dump-config`; the boot stderr log is hashed
   and cited.
3. P-19 acceptance records `id` + verdict, and its evidence path.
4. P-21 rollback drill runs the cutover script against a drill-home and produces the drill evidence id
   (drill run uses `-AllowIncompleteP21Drill`; the final marker for M3 is then re-emitted with the drill id).
5. Write `cutover-validation.json` LAST, hashing the final files, and keep it inside the staged profile.

## Consumer behaviour (cutover.ps1)

- Marker missing/unreadable/unsupported schema → **REFUSE** (no stop, no write, no swap).
- Any hash/proof/verdict mismatch → **REFUSE** with the full error list in
  `reports/staged-profile-validation.json`.
- `-AllowIncompleteP21Drill` downgrades ONLY the missing `p21DrillEvidence.id` to a warning; everything else is still
  enforced. It exists for the P-21 staging drill, never for the final M3 switch.
- `Get-StagedProfileValidation` returns a structured result (`ready`, `schemaVersion`, `errors`, hashes, tarballs,
  boot log, no-skip proof, P-19/P-21 ids, timestamp) that is written to the cutover registry.

## Lead decisions (OQ-18/OQ-21, 2026-11-20) — binding for P-17/P-19/P-21

- **OQ-18:** P-17/P-19 emit exactly this **schemaVersion=1**; the schema is FROZEN until M3. A key rename requires a
  consumer change + an update here + notification to the Lead.
- **OQ-21:** the P-21 drill runs with `-AllowIncompleteP21Drill`; the final marker is re-emitted with the drill
  id/verdict before P-22/M3. A final marker without it is refused by design.
- **OQ-19:** the registry `cutover:true` flag is set by the P-23 worker only after a successful Verify (Lead owns the
  P-23 decision); the immutable copy lives under
  `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/`.

## Additive field (P-21 drill, no schema bump)

`schemaVersion=1` stays frozen (OQ-18). The P-21 drill marker adds the optional additive field
`repoHead` = the MyWork repository HEAD (`git rev-parse --short HEAD`) at marker creation; consumers ignore unknown
fields, so this does not change the contract. `headSha` remains the DSH target commit.
