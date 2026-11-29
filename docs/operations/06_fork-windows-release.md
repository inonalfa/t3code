# Fork Windows release foundation

Runbook for building, checking, and upgrading an unofficial fork of T3 Code on Windows x64
without touching an existing official install. Nothing here publishes a release or installs a
build: a human does both, deliberately.

## Why a fork build is dangerous by default

An unmodified build shares three things with an official install:

- **T3 home.** The desktop and server default to `~/.t3` (`userdata/statev2.sqlite`, secrets,
  attachments) unless `T3CODE_HOME` is set ([DesktopStatePaths](../../apps/desktop/src/app/DesktopStatePaths.ts)).
- **Electron profile.** `resolveUserDataPath` hardcodes `t3code-v2` under `%APPDATA%`
  ([DesktopUserData](../../apps/desktop/src/app/DesktopUserData.ts)), which also keys the
  single-instance lock.
- **App identity.** `DESKTOP_APP_ID` is `com.t3tools.t3code` in
  [build-desktop-artifact.ts](../../scripts/build-desktop-artifact.ts).

Until the fork has its own app id, Electron profile name, and product name, a build must only be
run with `T3CODE_HOME` pointing at a throwaway directory and must not be installed next to an
official copy. `node scripts/alfa/release-preflight.ts --distribution` reports these as failures
and is the gate for anything that leaves your machine.

## Checks

| Command                                                                                                 | Purpose                                                                                            |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `node scripts/alfa/release-preflight.ts [--distribution]`                                               | Origin, update channel, isolated home, identity, license files, secrets, fork workflows.           |
| `node scripts/alfa/home-backup.ts backup --source <userdata> --out <dir> [--allow-live-source]`         | Consistent copy: SQLite is snapshotted with `VACUUM INTO` from a private copy of DB+WAL+SHM.       |
| `node scripts/alfa/home-backup.ts verify --backup <dir>`                                                | Re-hashes every file and re-runs `integrity_check` and row counts.                                 |
| `node scripts/alfa/home-backup.ts restore --backup <dir> --target <new dir>`                            | Verifies, restores to a fresh directory, verifies again. Refuses live paths and non-empty targets. |
| `node scripts/alfa/schema-compat.ts --db <copy> --migrations apps/server/src/persistence/Migrations.ts` | `fresh`, `up-to-date`, `forward-migration`, or `db-newer-than-build` (exit 1).                     |

Tests build their data with [isolated-home.ts](../../scripts/alfa/isolated-home.ts) in the OS temp
directory and refuse the real `~/.t3` and `%APPDATA%` profiles.

## Safe upgrade and rollback

Builds only migrate forward. Rollback is restoring a snapshot, not running an older build on a
newer database.

1. Quit T3 Code completely. A running server holds the WAL; copying it live is not consistent.
2. `home-backup.ts backup --source ~/.t3/userdata --out <backup> --allow-live-source`, then `verify`.
3. Run `schema-compat.ts` on the backup's `statev2.sqlite`. `db-newer-than-build` means this build
   must not open that data.
4. Start the new build against a **restored copy** first (`restore --target <scratch>` and
   `T3CODE_HOME=<scratch>`), and only then decide whether to point it at real data.
5. To roll back, restore the pre-upgrade backup into a fresh directory and swap it in by hand.
   Files outside SQLite (attachments, settings) are in the backup; the in-app update snapshot
   covers SQLite only ([server updates](../internals/07_server-updates.md)).

## Release and update channel

- Releases come from this fork only: `T3CODE_DESKTOP_UPDATE_REPOSITORY=<owner>/<repo>` is read by
  `resolveGitHubPublishConfig`, and the preflight fails if it is unset, upstream, or not `origin`.
- [`alfa-windows-build.yml`](../../.github/workflows/alfa-windows-build.yml) is manual, uses no
  secrets, and uploads an unsigned installer plus `SHA256SUMS.txt` as a 7-day workflow artifact.
  It never creates a GitHub release. Publishing is a separate, human-run step.
- The inherited upstream workflows (`release.yml`, `deploy-relay.yml`, mobile and Vercel jobs)
  assume upstream secrets and infrastructure. In the fork, keep Actions limited to the
  workflows you intend to run and leave schedules disabled; never add upstream credentials.
- Signing: Azure Trusted Signing secrets are documented in [release](./03_release.md). An
  unsigned build triggers SmartScreen; sign only with credentials you own.

## Upstream sync

```sh
git remote add upstream https://github.com/pingdotgg/t3code.git
git fetch upstream
git switch -c alfa/upstream-sync-YYYYMMDD origin/main
git merge upstream/main      # merge, not rebase: fork branches are shared
```

Resolve conflicts on the sync branch, run `vp run check:changed`, open a PR into the fork's
`main`, and let a human merge it. Keep fork changes small and isolated (this directory, one
workflow, docs) so syncs stay cheap. `scripts/fixtures/desktop-launch` must not be regenerated.

## Brand and license

The MIT license covers source only. [TRADEMARK.md](../../TRADEMARK.md) requires any distributed
fork to drop the T3 name, wordmark, and icons, and to say plainly that it is unofficial and
unaffiliated. A private build that never leaves your machine is not distribution, but the
`brand` and `app-id` preflight checks stay failing until the fork has its own product name,
app id, Electron profile name, and icons. Keep `LICENSE` and `third-party-licenses` in every build.

## Secrets

The preflight scans tracked files for key-shaped text and secret-like file names. Upstream test
fixtures that intentionally contain such text are allowlisted by exact path; a new match fails.
Never commit `.env`, certificates, or tokens; provide signing material only as repository secrets
on workflows you wrote.

## Windows build prerequisites

The installer build needs Rust (MSVC target), Visual Studio Build Tools (C++ workload, Windows
SDK, Spectre-mitigated libraries), and Python 3 (see [development](./00_development.md#windows-installer-prerequisites)).
Install them yourself or build in the CI workflow; this repository never installs them.
