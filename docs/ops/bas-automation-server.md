# BAS automation server

The box that runs Build and Serve client automations. Pinned Paperclip on
Hetzner, real Postgres, backups off the box, watched from somewhere else.

Ticket: LAC-4279.

## Status

**In service.** Provisioned 2026-10-12 in Falkenstein. State below re-measured
2026-12-22, 70 days uptime.

| Thing           | State                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hetzner project | BAS Automation (16372856), separate from the production project so this token cannot touch prod                                                                          |
| Server          | `bas`, id 169986608, `128.140.50.130`, **cx33** (4 vCPU / 8 GB), fsn1, EUR 9.99/mo                                                                                       |
| Tailnet         | `bas.hyrax-boga.ts.net`, `100.117.119.81`, joined 2026-10-13                                                                                                             |
| ssh keys        | `bas-zero-lacy` (131232206), `bas-graphite-fleet-health` (131232207)                                                                                                     |
| Firewall        | `bas-automation` (11789519). See [Firewall](#firewall): public tcp/22 is now pinned to one address and later work opened four public ports. No Paperclip port is public. |
| Paperclip       | 2026.1005.0, pinned, on node 24.21.0. Unchanged for 70 days, which is the point.                                                                                         |
| Postgres        | real, loopback 5432, 226 tables. Nothing listening on the embedded 54329.                                                                                                |
| Service         | `paperclip.service` active, `Restart=always`, survives `kill -9`                                                                                                         |
| Backups         | dumped every 12h to `/var/backups/paperclip`, shipped to the NAS every 6h by `bas-ship-backup.timer`, 14 kept there                                                      |
| Restore         | tested 2026-10-13 with real rows: 226 tables, company + Operator came back                                                                                               |
| Company         | **Build and Serve**, prefix `BAS`. Agents: **Operator**, **Keesler Stores**                                                                                              |
| Routines        | 1 active: _Daily check: USPS manifest count matches labels printed_                                                                                                      |
| Monitoring      | live on graphite since 2026-10-13. `bas`, `bas-db-backup`, `bas-backup`, `bas-jobs-probe` and one key per client job, all OK                                             |

Nothing is pending on Lacy. Both hands-on steps cleared on 2026-10-13: the
Tailscale login, and the Max account as the company's AI connection. The proof
that the AI connection works is that the board's routine completes on schedule
and `bas-job-daily-check-usps-manifest-count-matches-labels-p` reads OK; an
agent with no connection fails every wake.

### Also on this box

The box stopped being a single-purpose Paperclip host on 2026-10-28. Anything
you do here has these neighbours:

| What                                                                                                         | Where it is documented                                                                         |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `projects-db`, the Postgres that keepsake, hitchhikersgalaxy, shipkit-www, ai-profile-pic and uibrary run on | [bas-projects-db.md](./bas-projects-db.md), [projects-db-backups.md](./projects-db-backups.md) |
| Doug's shop automations: `doug-bot.service`, `ship-runner.service`, and the `ship-*` timers                  | [doug-store-watch.md](./doug-store-watch.md), `lacymorrow/keesler-migration`                   |
| Docker: `chatwoot-*`, `linger-livekit-1`, `linger-realtime-1`, `linger-redis-1`                              | their own tickets; `docker ps` on the box is the inventory                                     |

The Doug store watch itself did **not** move here. It is still routine
`31ee440c` on the LAC board with its freshness watchdog in launchd on zero,
deliberately: the thing that notices a job stopped should not be the box the job
runs on.

## Why this exists

Two outages, one week:

- raw-kratom.com was down for two days and nobody noticed (LACA-1909).
- LACA itself was down 14 hours on 2026-10-11 from a quota outage.

Client automations have to keep running when a laptop closes, and the thing that
notices they stopped cannot be the thing that stopped.

## Hard rules

1. **The version is pinned.** `2026.1005.0`, the same version zero runs.
   There is no auto-upgrade job and there must never be one. Zero's nightly
   upgrade plist is the thing this box exists without.
2. **Upgrades are deliberate.** Only after the new version has run on zero for
   3 or more days. See [Upgrading](#upgrading).
3. **Real Postgres, not the embedded one.** `bas-setup.sh` fails loudly rather
   than quietly running on the embedded database.
4. **No public Paperclip port.** The control plane binds to 127.0.0.1 and is
   reached over the tailnet. That invariant still holds; the rest of the
   firewall has moved on, see [Firewall](#firewall).
5. **No secrets in cloud-init.** Hetzner serves `user_data` back from the API
   and from the box's own metadata service, so anything in it is readable by
   every local process and every holder of the project token. Secrets go over
   ssh, after boot.
6. **Clients never see the Paperclip board.**

## Firewall

Hetzner firewall `bas-automation` (11789519), read back 2026-12-22. It was
`tcp/22 + udp/41641 + icmp` at bring-up and is not that any more, because other
tickets put other things on this box.

| Rule               | Source                    | What is behind it                                                                       |
| ------------------ | ------------------------- | --------------------------------------------------------------------------------------- |
| tcp/22             | `178.156.130.157/32` only | ssh, pinned to `coolify-old`. From zero and graphite, ssh goes over the tailnet instead |
| udp/41641          | world                     | Tailscale                                                                               |
| icmp               | world                     | ping                                                                                    |
| tcp/26432          | world                     | `projects-db` Postgres, TLS-only. Decided world-reachable in LAC-6056                   |
| tcp/7881, udp/7882 | world                     | `linger-livekit-1`, LiveKit's RTC media ports                                           |
| tcp/80             | world                     | certbot. Load-bearing, see below                                                        |

Read it, do not assume it:

```bash
curl -s -H "Authorization: Bearer $(cat ~/.paperclip/secrets/hetzner-cloud-token)" \
  https://api.hetzner.cloud/v1/firewalls | jq '.firewalls[].rules'
ssh root@bas.hyrax-boga.ts.net 'ss -lntp'
```

Three things to keep straight:

- **Paperclip is still private.** `3100` binds `127.0.0.1` and no firewall rule
  exposes it. That is hard rule 4 and it has held.
- **Public ssh is a dead end.** `tcp/22` answers only `coolify-old`, so if the
  tailnet is down for this box, ssh from zero or graphite times out and looks
  exactly like a dead server. Break glass through the Hetzner console, not by
  widening the rule.
- **Do not close tcp/80.** `ss -lntp` shows nothing listening on it, which reads
  like a stray rule, and it is not. Certbot renews
  `projects-db.cloud0.dev` with `authenticator = standalone` and
  `pref_challs = http-01` from `/etc/cron.d/certbot` every 12h, binding 80 only
  for the length of the challenge. Close the rule and the TLS cert that five
  client sites reach their database through stops renewing, silently, until it
  expires.

## Location and cost

Settled: **cx33 in Falkenstein, EUR 9.99/mo.** How it got there matters, because
the ticket's numbers were impossible.

Hetzner's live prices on 2026-10-12, for 4 vCPU / 8 GB:

| Type  | Location | Price           | Note                   |
| ----- | -------- | --------------- | ---------------------- |
| cx33  | fsn1     | **EUR 9.99/mo** | what runs              |
| cpx31 | fsn1     | EUR 20.49/mo    | approved ceiling       |
| cpx31 | ash      | EUR 73.49/mo    | as originally ticketed |

The ticket asked for CPX31, in Ashburn, at about EUR 15/mo. Those three could not
all be true: US locations now carry a roughly 3.5x premium across every shared
type, and EUR 15 was the old EU price. Lacy approved Falkenstein, and CPX31 turns
out not to be offered in fsn1 at all ("unsupported location for server type"), so
the box is a cx33: same 4 vCPU and 8 GB, Intel instead of AMD, less than half the
approved price. EUR 120/yr against EUR 881/yr for the Ashburn original.

EU rather than US costs nothing here. The workload is agent heartbeats plus
read-only HTTPS fetches of client sites every 4 hours, backups go to the library
NAS over Tailscale from anywhere, and only public-site monitoring data lives on
the box, so no client PII crosses a border.

`bas-provision.sh` has no default location on purpose. It refuses to run until
you pass one, because that argument is what sets the monthly bill.

## Build

```bash
# 1. create the server (BAS_LOCATION is mandatory)
BAS_LOCATION=fsn1 BAS_TYPE=cx33 ./scripts/bas-provision.sh

# 2. join the tailnet. This prints a URL that Lacy has to open once; there is no
#    Tailscale auth key in the secrets store, and an interactive login avoids
#    putting a reusable key there.
ssh root@<ip> 'tailscale up --hostname=bas'

# 3. Postgres, pinned Paperclip, systemd, backup timer, and the proof that it
#    came up on the real database
./scripts/bas-setup.sh <ip>

# 4. authorize the box to write backups to the NAS: add the public key printed
#    by step 3 to library:/root/.ssh/authorized_keys, then
ssh root@<ip> systemctl start bas-ship-backup.service

# 5. publish on the tailnet with a real certificate and no public port
ssh root@<ip> 'tailscale serve --bg https / http://127.0.0.1:3100'
curl https://bas.hyrax-boga.ts.net/api/health

# 6. turn the outside monitoring on
ssh graphite 'touch ~/.paperclip/fleet-health/bas-enabled'
```

## Company and roster

Created 2026-10-13. **Keesler Stores** joined later, for Doug's shop work.

|         |                                                                                       |
| ------- | ------------------------------------------------------------------------------------- |
| Company | **Build and Serve**, `81dd8f55-cf77-4726-bb91-7f6d6b726ece`, prefix `BAS`             |
| Agent   | **Operator**, `fbc7e6a7-28c6-4ff6-8974-48ddd0715096`, `claude_local`, `claude-opus-5` |
| Agent   | **Keesler Stores**, added for Doug's automations                                      |

Not `claude-opus-5-5`: the bundled Claude Code (2.1.257) rejects it, which is why
the whole fleet sits on Opus 5.

**Operator shipped with its heartbeat deliberately disabled**
(`heartbeat.enabled: false`, `wakeOnDemand: true`), the same shape Banks uses on
graphite. With no AI connection wired, a heartbeat-enabled agent fails every
wake, and this fleet has already paid for that: mis-classified failures turn
into `transient_failure` retry storms (LAC-2760). Routines wake it on demand
regardless. Both agents read `idle` on 2026-12-22, not failing.

The AI connection is wired. The token sits on the box in
`/etc/paperclip/paperclip.env` as `CLAUDE_CODE_OAUTH_TOKEN`; selecting the
company default was a UI flow on Lacy's account, done 2026-10-13, and on the LAC
board it also needed `PUT /api/companies/:cid/ai-connections/default` with a
`grantId` before the default actually moved. It works: the board's daily routine
completes on schedule, which no agent without a connection can do.

**No cheap model tier on this version.** `runtimeConfig.modelProfiles` is
rejected outright by 2026.1005.0 ("no longer supported") and the string `cheap`
appears nowhere in the shipped bundle, so the Opus-primary / Sonnet-fallback
pairing the ticket asked for cannot be expressed here. Opus 5 primary is set;
there is no second tier to set. Worth checking whether the `cheap` profiles
applied across the other boards on 2026-10-11 are now inert.

## Upgrading

Not automatic, and not a surprise.

1. Check the version has been running on zero for 3+ days.
2. `ssh root@bas 'npm install -g paperclipai@<version> && systemctl restart paperclip'`
3. Update `PAPERCLIP_VERSION` in `scripts/bas-setup.sh` and the pin in this file.
   A test asserts those two agree, so a drifting pin fails CI.
4. Watch `/api/health` and the next job run before walking away.

## Backups and restore

Paperclip writes its own dumps to `/var/backups/paperclip` **every 12 hours**,
which is what makes `/api/health` report a backup age the outside monitor can
check. 12 and not 24 because the monitor alarms at 26h: a nightly interval
leaves only two hours of slack before one late run looks like a real failure.
`bas-ship-backup.timer` copies the newest dump to
`library:/mnt/user/backups/paperclip-bas/` **every 6 hours** (`OnCalendar=00/6:30`
plus up to 15m of jitter) and keeps 14 there, so the off-box copy is never more
than one dump behind. The two cadences differ on purpose: the dump is the
expensive half, the ship is cheap, and shipping more often than dumping just
re-sends the same newest file, which is harmless and idempotent. A backup that
only exists on the box it is backing up is not a backup.

The first dump is taken during setup. Otherwise the box spends its first half day
with no backup at all, which the monitor correctly reports as a failure the
moment it is switched on.

### Restore test

Run once, output on LAC-4279. Dumps are gzipped plain SQL, so `psql`, not
`pg_restore`. `ON_ERROR_STOP=1` is the point: without it psql reports success
having skipped every failed statement.

```bash
ssh root@128.140.50.130
newest=$(ls -t /var/backups/paperclip/*.sql.gz | head -1)
su - postgres -c "dropdb --if-exists paperclip_restore_test"
su - postgres -c "createdb paperclip_restore_test"
gunzip -c "$newest" > /tmp/r.sql && chmod 644 /tmp/r.sql
su - postgres -c "psql -q -v ON_ERROR_STOP=1 -d paperclip_restore_test -f /tmp/r.sql"
# compare against live, then clean up
su - postgres -c "dropdb paperclip_restore_test"; rm -f /tmp/r.sql
```

Result, 2026-10-13, re-run after the company and Operator existed so it proves
rows and not just tables:

```
restore: OK (ON_ERROR_STOP=1, no errors)
restored copy: tables=226  companies=1  agents=1  prefix=BAS
               operator_model=claude-opus-5  heartbeat_enabled=false
scratch dropped; live untouched
```

The first attempt ran against an empty board and every row count was zero, which
proved only that the schema restores. Re-run it after any change you would hate
to lose. A restore that has never been tried is a guess, not a backup.

## Monitoring

Checks live in graphite's `~/.paperclip/fleet-health-check.sh`, section 1c,
which runs every 15 minutes. No new launchd agent: three of those did not
survive the 2026-09-24 host cutover and nobody noticed for three weeks.

**The code lives in `~/repo/fleet-health`, not here.** There is no copy of the
block in this repo on purpose. A vendored second copy passes its own tests while
the deployed one drifts, which is the exact stale-green failure this section was
built to catch. `~/repo/fleet-health/test/` owns the tests for it
(`laca2565-split-test.sh`, `laca2762-bas-nas-class-test.sh`,
`lac5980-projects-db-test.sh`), and merging a change there does not deploy it:
`deploy.sh` from the main clone does.

Live keys, read back 2026-12-22, all OK:

| Check            | Fails when                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `bas`            | `https://bas.hyrax-boga.ts.net/api/health` is not ok                                         |
| `bas-db-backup`  | the box's own newest dump is older than 26h, read out of the health payload                  |
| `bas-backup`     | the newest dump on the NAS is older than 26h, judged on the NAS so a dead box fails too      |
| `bas-jobs-probe` | the per-job freshness probe itself cannot run                                                |
| `bas-job-<slug>` | that one client job has not completed in 9h (`FLEET_HEALTH_BAS_JOB_MAX_HOURS`), or never has |

`bas` and its backup clause were one key at bring-up and were split in LACA-2565:
a single key can only ever report whichever of two causes failed first. The
single `bas-jobs` key was retired the same way, into one key per client job plus
a probe, so a board that drops to zero routines no longer reads green. **That
closes the gap this runbook used to list as open**: the deactivated-routine half
is covered by the probe, and the blank-board half by `database.mode: postgres`.

Alerts go out on the existing path: Slack, the Lifeboard board line, and a
Paperclip issue. The checks also appear in `state/vitals.json`.

Until `~/.paperclip/fleet-health/bas-enabled` exists the section logs a visible
`SKIP bas` line every run, so an unbuilt box cannot hide. The marker went in on
graphite 2026-10-13; the checks have not skipped since.

The per-job checks deliberately only run when `bas` passed. When the control
plane is down, one alarm for one cause is enough.

To prove the alert path end to end without breaking anything:

```bash
ssh graphite 'FLEET_HEALTH_FORCE_FAIL=bas FLEET_HEALTH_STATE_DIR=$(mktemp -d) \
  bash ~/.paperclip/fleet-health-check.sh'
```

That forces one check to FAIL against a scratch state directory, so real state
is untouched and the next real run does not log a fake recovery.

## Demo test

All five, with evidence, as of 2026-12-22:

- [x] `curl https://bas.hyrax-boga.ts.net/api/health` → `status: ok`,
      `version: 2026.1005.0`, 70 days uptime
- [x] `systemctl kill -s KILL paperclip` followed by health coming back on its
      own (2026-10-13, below)
- [x] a fleet-health alert fired. It did not need forcing: `bas` and
      `bas-backup` both filed cards on 2026-12-07 and both recovered. The state
      files on graphite carry the issue ids
- [x] the restore log above, re-run with real rows
- [x] client jobs run here. `ship-deploy`, `ship-morning`, `ship-preview`,
      `ship-watch-signin` and `ship-watch-finished` all fired on schedule today,
      and the board's daily USPS routine is green. The store watch itself stayed
      on zero on purpose ([Status](#status))

The kill test, 2026-10-13, nothing touched it but systemd:

```
pid before: 27197, health: ok
right after SIGKILL: state=activating
recovered: state=active pid=27705 health=ok
pid changed: yes
```

## Traps found during bring-up

All five are fixed in the scripts and guarded by tests. They are written down
because every one of them is silent.

1. **Ubuntu's node is useless here.** 24.04 ships node 18 with no `npm` at all,
   and paperclipai 2026.1005.0 needs node >=24.11. cloud-init installs
   NodeSource 24.
2. **`paperclipai run` refuses to start with no config**, and onboarding is
   interactive by default. Setup runs
   `paperclipai onboard -y --bind loopback --no-install-service` as the
   `paperclip` user first.
3. **onboard always writes `database.mode: embedded-postgres`.** The server does
   honour `DATABASE_URL` over it, so it ran on the real database anyway, but the
   disagreement broke every CLI subcommand (`db:backup` dialled the embedded port
   54329 and failed), and a `DATABASE_URL` that ever went missing would have
   brought the board up as a brand-new empty one, reporting healthy, with the
   real data orphaned. Setup now sets `mode: postgres` so it fails closed.
4. **`systemctl enable` does not start a timer.** `bas-ship-backup.timer` was
   `enabled` while `systemctl list-timers` showed zero timers: the off-box copy
   would never have run until the next reboot. It is `enable --now`.
5. **`StartLimitIntervalSec` and `StartLimitBurst` are `[Unit]` options.** Under
   `[Service]` systemd ignores them with only a log line, so the crash-loop guard
   did nothing.

6. **`issuePrefix` is not settable through the API.** `company create` derived
   `BUI` from the name and ignored the field; `company update` ignored it both
   flat and nested. Fixed with one `update companies set issue_prefix = 'BAS'`,
   safe only because the board had zero issues at the time. Do it before the
   first issue exists, or not at all.
7. **`runtimeConfig.modelProfiles` is rejected** by this version, so there is no
   cheap-model tier to configure. See [Company and roster](#company-and-roster).

Two smaller ones: `$meta.source` in `config.json` is a strict enum
(`onboard`/`configure`/`doctor`) and anything else makes `paperclip doctor` fail
and the service refuse to boot; and `/etc/paperclip` is `0750 root:root` on
purpose, so CLI commands need their environment passed in with `systemd-run`
rather than being readable by the service user.

## What was left out on purpose

Auto-upgrade. The embedded Postgres. Any agent beyond Operator. A public web UI.
A separate launchd job for monitoring. Each one is a thing that breaks quietly.
