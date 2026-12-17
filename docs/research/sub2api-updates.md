# sub2api's in-place update, compared with Boss Agent's

Studied at [Wei-Shaw/sub2api](https://github.com/Wei-Shaw/sub2api) `530c5e3a`
(2026-11-11), while fixing a remote Node update that failed because the Node's
Runtime restarted itself in the middle of it. sub2api is LGPL-3.0: ideas only,
no code.

---

## 1. What sub2api does

sub2api is one Go binary run by systemd. Its admin page drives four separate
steps:

1. **Check.** The GitHub Releases API, a semantic-version comparison, cached
   for 20 minutes (`backend/internal/service/update_service.go`).
2. **Apply.** It downloads the platform archive named by the release, over
   HTTPS from `github.com` or `objects.githubusercontent.com` only and at most
   500 MB, and checks its SHA-256 against the release's `checksums.txt`. It
   extracts the binary into a temporary directory beside the executable, so
   that both renames stay on one filesystem, renames the running binary to
   `.backup` and the new one into its place. If the second rename fails, the
   backup is renamed back. Nothing running changes: the reply says a restart
   is needed.
3. **Restart.** This is a separate admin action
   (`backend/internal/handler/admin/system_handler.go`). The process replies,
   exits 0 about 600 ms later, and systemd's `Restart=always` starts the new
   binary (`backend/internal/pkg/sysutil/restart.go`).
4. **Readiness.** The page counts down 8 seconds, then requests `/health` up
   to five times a second apart, and reloads whether or not it answered
   (`frontend/src/components/common/VersionBadge.vue`).

Rollback restores `.backup`, or downloads one of the three releases before the
current one. A system-operation lock, held with a renewed lease, and
idempotency keys keep two admin operations from overlapping.

## 2. Where Boss Agent differs

Boss Agent deploys a Git checkout built in place, not a release binary. The Hub
serves its own build commit as a Git bundle; the Node fast-forwards to it and
builds (SETUP.md §8). Two processes then restart. The update worker restarts
the gateway. The Runtime restarts itself, to switch to the release the worker
staged with `boss desk stage`. A release is a directory under
`runtime-<hash>/releases/`, and `current` is renamed into place, which is
Boss Agent's counterpart of sub2api's rename and `.backup`.

That second restart is what sub2api has no counterpart for. Staging was not
inert: an idle Runtime switches within two seconds of it, exiting for its
service manager to start it again. The worker meanwhile made its restart
handshake, reported the stage to the Hub and read `boss status` once more
before restarting the gateway. That read found no Daemon, `boss status`
exited 1, and the update failed with the gateway on its old build and the
Runtime already on the new one.

## 3. What Boss Agent took and avoided

- **Kept: the Runtime picks the moment.** sub2api can restart whenever the
  admin says because it runs no long work. Boss Agent's Runtime has to wait for its
  tasks to finish, so the switch stays the Runtime's own. The updater now
  treats the switch as part of its sequence, not as a failure.
- **Took: readiness is a bounded poll, not one read.** sub2api polls `/health`
  after its restart. Boss Agent already waited this way after adopting a Runtime,
  with up to 30 one-second reads of `boss status`. The same wait now covers
  the switch that staging causes, before the gateway is restarted, and the
  report it ends with is the one the last pre-restart check uses.
- **Avoided: carrying on anyway.** sub2api reloads after its retries whether
  or not the service came back. Boss Agent's updater fails instead, before
  restarting the gateway, and a Node update counts as done only after a fresh
  hello with the target build and an inventory sync.
- **Not needed: checksums and a host allowlist.** A Node fetches only from its
  own Hub, with its Node token, without following redirects, and checks that
  the bundle's commit is the one the Hub named. There is no third-party
  download to authenticate.
- **Not taken: rollback.** Boss Agent keeps earlier Runtime releases but has no
  rollback for the gateway or the database, whose migrations only move
  forward (SETUP.md §8).
