# Campaign Snapshots

Portable `campaign-snapshot.v1` directories capture an evolution campaign's archive, lineage, islands, bandit arms, team configs, scratchpads, CAS blobs, and approved verdict receipts without SQLite clock or lease state. Importing a snapshot initializes a fresh `campaign.sqlite` authority so search can resume on another host.

For `EvolutionCampaign` manifest configuration and `evolution-bundle.v1` deployment bundles, see [Evolution Campaign](/loopwright/latest/docs/configuration/evolution-campaign/index.md). For full CLI command syntax, see [CLI](/loopwright/latest/docs/operations/cli/index.md#evolution-campaigns).

## Contents

- [Snapshot layout](#snapshot-layout)
- [CLI workflow](#cli-workflow)
- [Receipt gates](#receipt-gates)
- [Fresh authority import](#fresh-authority-import)
- [Execution scope](#execution-scope)

## Snapshot layout

`loopwright evolve export --snapshot` stages every snapshot member under a sibling directory, hashes each file with SHA-256, scans textual files with `SecretScrubber`, and renames the directory atomically.

| Member path | Format | Role |
| --- | --- | --- |
| `manifest.json` | Canonical JSON | `kind: CampaignSnapshot`, `version: 1`, generation range, `parentDigest`, member digests |
| `campaign.json` | Canonical JSON | Campaign metadata, manifest, lock hash, and counters without civil timestamps |
| `individuals.jsonl` | Canonical JSONL | Every evaluated candidate (passed, failed, preempted) with CAS and receipt digests |
| `lineage.jsonl` | Canonical JSONL | Parent-to-child lineage edges (`primary`, `crossover_donor`, `inspiration`, `portfolio_member`) |
| `islands.json` | Canonical JSON | Island generations, active team config IDs, stall counters, and hypervolume |
| `bandit.json` | Canonical JSON | Model bandit pull counts, cumulative rewards, and last pulled generations |
| `scratchpad.jsonl` | Canonical JSONL | Scratchpad index rows pointing to content-addressed Markdown payloads |
| `scratchpad/<hex>.md` | Markdown | Verified scratchpad content keyed by SHA-256 hex digest |
| `team_configs.jsonl` | Canonical JSONL | Topologically ordered baseline, trial, promoted, and rolled-back team configs |
| `blobs/sha256/<hex>` | Verified CAS blobs | Guarded code slices, team patches, and Stage A output artifacts |
| `receipts/<id>.verdict.json` | Signed verdict JSON | Approved HMAC-signed hardware verdict receipts for passed individuals |

- **Non-approved candidates**: Failed, preempted, and uncertified individuals travel with their full status, metrics, and `receipt: null`.
- **Unreferenced member ban**: Offline verification rejects any member in `manifest.json` that no campaign record references (`ARTIFACT_INVALID`, exit `4`).
- **Symlink refusal**: Export, check, and import refuse symlinked directories or files under `O_NOFOLLOW` (`EVOLUTION_SYMLINK_FORBIDDEN`, exit `3`).

## CLI workflow

Use `evolve export --snapshot`, `evolve check --bundle`, `evolve import`, and `evolve resume` to move a campaign cleanly between hosts:

```sh
loopwright evolve export --campaign ../state-a --snapshot --out ../snap-1 --receipt-secret-env RECEIPT_HMAC --json
loopwright evolve check --bundle ../snap-1 --receipt-secret-env RECEIPT_HMAC --json
loopwright evolve import --bundle ../snap-1 --state ../state-b --receipt-secret-env RECEIPT_HMAC --json
loopwright evolve resume --campaign ../state-b --repo . --json
```

- **Mutually exclusive `check` inputs**: Pass either `--campaign FILE [--repo DIR]` or `--bundle DIR`; combining both or passing `--repo` with `--bundle` exits `2`.
- **Snapshot format**: `evolve export --snapshot` always writes `campaign-snapshot.v1` and refuses `--format` (`CLI_USAGE`, exit `2`).
- **Overwrite guard**: Re-exporting to an existing `--out` directory fails with `EVOLUTION_CONFLICT` (exit `7`) unless `--overwrite` is set.

## Receipt gates

Snapshot export, offline verification, and import enforce the same fail-closed receipt verification rules as `evolution-bundle.v1`:

| Flag | Default | Effect |
| --- | --- | --- |
| `--receipt-secret-env NAME` | Optional when zero receipts | Resolves HMAC secret from `process.env[NAME]`; fails closed if unset or empty |
| `--allow-synthetic-probe` | Refused (`false`) | Permits `probeKind: synthetic_fixture` receipts during export, check, or import |
| `--allow-host-attested` | Refused (`false`) | Permits `isolation: host_attested` receipts during export, check, or import |

- **Zero-receipt snapshots**: Direct-mode campaigns where every individual has `receipt: null` export, check, and import without `--receipt-secret-env`.
- **Signed snapshots**: If any individual carries a non-null `receipt`, omitting `--receipt-secret-env` or supplying a wrong secret fails closed (`EXPORT_UNVERIFIED_FORBIDDEN`, exit `3`).
- **Explicit env validation**: When `--receipt-secret-env NAME` is passed, `NAME` must match `[A-Za-z_][A-Za-z0-9_]{0,127}` and exist non-empty in the environment; the resolved value is scrubbed from all output.

## Fresh authority import

Copying raw `campaign.sqlite` files across hosts triggers `EVOLUTION_CLOCK_DRIFT` (exit `7`) whenever the destination monotonic clock is lower than the source host's persisted timestamp. `evolve import` avoids this by establishing a fresh local authority:

- **Empty target required**: `--state DIR` must be absent or empty; existing files fail closed with `EVOLUTION_CONFLICT` (exit `7`) before writes occur.
- **New fence and clock basis**: Import writes a new `campaign_meta` row with a fresh lease epoch and the destination host's current monotonic clock. Source clock and fence columns never enter the snapshot.
- **Provenance chaining**: Import records the verified `manifestDigest` in `snapshot_provenance`. Later `evolve export --snapshot` runs populate `manifest.json` `parentDigest` from that row.

## Execution scope

`loopwright evolve` CLI commands (`run` and `resume`) currently drive `Taskpack` manifests with the Pi adapter. Consumers running Managed Controller `exec` roles and `command.v1` checks under `direct` compose `loopwright run` with `@loopwright/evolution` library APIs directly, while reusing `evolve export --snapshot`, `evolve check --bundle`, and `evolve import` for cross-host state transfer.

---

**See also** — [Evolution Campaign](/loopwright/latest/docs/configuration/evolution-campaign/index.md) (`EvolutionCampaign` schema and `evolution-bundle.v1`) · [CLI](/loopwright/latest/docs/operations/cli/index.md#evolution-campaigns) (`evolve` subcommands and exit codes) · [Managed Controller in Isolated Host](/loopwright/latest/docs/walkthroughs/managed-controller-in-isolated-host/index.md) (unattended `command.v1` and `exec` host runs)

**Next** → [Evolutionary Campaign](/loopwright/latest/docs/walkthroughs/evolutionary-campaign/index.md) — run an evolutionary campaign end to end and export verified bundles.
