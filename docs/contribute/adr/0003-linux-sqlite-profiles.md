# ADR 0003: Linux SQLite Profiles

Date: 2026-12-01
Status: Accepted (supersedes darwin/arm64-only host profile sentence in ADR 0001)

## Contents

- [Context](#context)
- [Decision](#decision)
- [Alternatives](#alternatives)
- [Consequences](#consequences)
- [Verification](#verification)

## Context

[ADR 0001](0001-local-state-authority.md) froze the initial local state store profile to one measured `darwin/arm64` host running Node `26.x` and bundled SQLite `3.x`. Since then, container and CI workloads run Loopwright on Linux `x64` and Linux `arm64`, and [Persistent Local State Store](../state.md) already documents both Linux architectures alongside macOS `arm64`.

Because architectural decision records are superseded rather than edited, this record formally updates the qualified host profile with current CI evidence and states Linux `fullfsync` behavior explicitly.

## Decision

Qualify three local host profiles for `@loopwright/state` on Node `26.x` with bundled SQLite `3.x` and local locking filesystems:

| Platform | Architecture | CI runner evidence | Storage profile |
| --- | --- | --- | --- |
| macOS | `arm64` | `macos-15` | `DELETE`, `EXTRA`, `fullfsync`, `checkpoint_fullfsync` |
| Linux | `x64` | `ubuntu-24.04` | `DELETE`, `EXTRA`, `fullfsync`, `checkpoint_fullfsync` |
| Linux | `arm64` | `ubuntu-24.04-arm` | `DELETE`, `EXTRA`, `fullfsync`, `checkpoint_fullfsync` |

Keep all SQLite invariants from ADR 0001 unchanged: `4 KiB` pages, `DELETE` rollback journal, `synchronous = EXTRA`, `PRAGMA fullfsync = ON`, `PRAGMA checkpoint_fullfsync = ON`, `BEGIN IMMEDIATE` serialization, owner/generation/nonce fencing, and an immutable monotonic creation clock basis. Each store still records its exact host and runtime tuple at creation and rejects reopen on a different platform, architecture, Node major version, or SQLite version.

Record Linux `fullfsync` semantics explicitly: SQLite maps `PRAGMA fullfsync = ON` to `fcntl(F_FULLFSYNC)` on Darwin and falls back to `fsync()` on Linux. Durability on Linux remains bounded by the local filesystem and storage controller write cache.

## Alternatives

- Edit ADR 0001 in place to list Linux profiles. Rejected because ADRs are immutable decision history and must be superseded by a new record.
- Require a remote database for Linux container runs. Rejected because local fenced SQLite remains the run authority and needs no external storage service.
- Disable `PRAGMA fullfsync = ON` on Linux. Rejected because keeping one uniform pragma profile lets SQLite apply platform-native sync behavior without per-OS divergence.

## Consequences

Unattended Linux `x64` and `arm64` containers and CI runners are covered by the qualified local SQLite profile without adding native addons or remote services.

Linux `fsync()` durability depends on local filesystem mount options and underlying block-device cache behavior. This decision still does not qualify network filesystems (NFS, SMB, FUSE overlays), host suspension, power-loss testing, or cross-host store copying.

## Verification

`.github/workflows/test.yml` shards the full workspace unit and integration test suites on `ubuntu-24.04` (Linux `x64`, shards `1/3` through `3/3`) and `ubuntu-24.04-arm` (Linux `arm64`, shards `1/3` through `3/3`) on Node `26` alongside `macos-15`.

These CI runs verify SQLite fencing, clock-drift refusal, lock contention, and SIGKILL recovery on all three qualified profiles. They do not establish power-loss durability, network-filesystem safety, or remote host-loss acceptance.

---

**See also** — [ADR 0001: Local State Authority](0001-local-state-authority.md) (fenced SQLite authority decision) · [Persistent Local State Store](../state.md) (qualified profiles, clock guards, and storage bounds)
