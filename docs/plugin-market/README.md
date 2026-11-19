# MyWork plugin-market index (draft — not published)

`index.json` is a **format-1 DSH plugin index** for the two delivered MyWork bundles
(`@dsh-mywork/controller`, `@dsh-mywork/web`). DSH ships no official market; an index is
a JSON file any static host can serve, and the **Custom plugin indexes** experimental
bundle turns it into the Discover tab and the read-only `plugin_market` tool.

**Status: draft only.** Publication is a separate owner decision (D-08) and has **not**
happened: nothing is served, no registry credentials exist here, and the file carries no
`publishConfig`. Do not present this index as a published market.

## What the file declares

- `format: 1`, localized `title`/`description` (`en` required by the format; `ru` follows
  the MyWork dictionary policy: ru is native, every other locale reads English).
- One plugin row per delivered bundle, `versions[].version` equal to the package manifest
  version (`0.2.0`).
- `engines.dsh` in every version equals `SUPPORTED_RANGE` from
  [`scripts/dsh-target.mjs`](../../scripts/dsh-target.mjs) — the single source of truth for
  the MyWork DSH target (`^0.2.2-rc.5` at the time of writing). No copy of the range lives
  in this directory.
- `source.type: "git"` with the repository URL, a lowercase 40-hex commit, and the package
  `path`: the draft is installable from source, not from an npm publication that has not
  happened yet. `publishTimestamp` is that commit's committer time.
- `icon.svg` is a relative icon served next to the index (the format resolves it against
  the index URL; the file is 320 bytes, far below the 32 KiB inline limit).

The viewer sees the publisher's order; DSH rejects the whole document on a format
violation (unknown `source.type`, duplicate names/versions, malformed icon, blank or
missing `engines.dsh`, and so on).

## How to validate (dry run)

```sh
node --test tests/plugin-market.test.mjs
```

The test reads this document the way a reader would, checks the structural rules, compares
the listed version and `engines.dsh` against the package manifests and the single target
module, rejects secret-like material, and includes a negative-control case that proves the
validator bites on a broken document. It never contacts a registry or installs anything.

## When publication is approved (separate decision, after M3)

1. Publish the two tarballs under the intended registry/channel (D-08).
2. Replace each `source` with `{ "type": "npm" }` (or add a `registry`), set
   `publishTimestamp` to the registry publish time, and keep `engines.dsh` copied from the
   manifest.
3. Serve `index.json` together with `icon.svg` from a static host (HTTPS for anything you
   do not control) and add that URL as an index source in DSH Discover.
4. Re-run the test after every regeneration; the generator must not invent a version or a
   range that the manifest does not declare.

Historical note: the platform's format reference is
`.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.md` and the user
guide is `docs/user/guide/plugin-market.md` in the DSH checkout; the target checkout for
this campaign is `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`.
