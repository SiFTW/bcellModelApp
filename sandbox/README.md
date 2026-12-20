# Isolated Julia sandbox

`bcellModelApp` can execute all Julia workloads in disposable containers through
a small loopback/private job spawner instead of launching Julia on the web
server host.

## Components

| Path | Purpose |
|---|---|
| `sandbox/spawner.py` | Docker job spawner: fixed worker image, token auth, resource/timeout limits, sanitized tar I/O (requires Docker Engine + `docker` CLI on the spawner host) |
| `sandbox/client.py` | Stdlib HTTP client, multi-worker scheduler pool (health checks, least-loaded selection, failover) + Popen-like process adapter used by `server.py` |
| `sandbox/common.py` | Safe input/output tar validation and extraction helpers |
| `sandbox/Dockerfile.worker` | Pinned Julia 1.13.5 worker image with precompiled project dependencies |
| `sandbox/worker/run-job.sh` | Worker entrypoint for bulk, spatial and notebook-curve jobs |
| `deploy/systemd/bcell-sandbox-spawner.service` | Optional user-systemd service for the local host deployment |

## Security properties

- The web/API server does **not** need `/var/run/docker.sock` or a Julia binary
  when `BCELLAPP_SANDBOX_SPAWNER_URL` and `BCELLAPP_SANDBOX_TOKEN` are configured.
- Each job runs in a fresh container with:
  - `--network none` (no internet, LAN, peer containers or metadata access),
  - a read-only root filesystem,
  - a per-job Docker-managed volume at `/work` (no host bind mounts; removed
    after archive harvest; usage monitored against the work-size limit) and a
    size-limited `/tmp` tmpfs,
  - non-root user `10001:10001`,
  - all capabilities dropped, `no-new-privileges`, no host bind mounts,
  - CPU, memory, PID, file-descriptor, wall-clock and output-size limits.
- Inputs are copied in through a fixed `docker exec ... tar` stdin pipe
  into the per-job volume (Docker 20.10 refuses archive copy into a
  read-only-rootfs container); outputs are fetched through the Docker archive
  API and validated, rejecting links, devices, traversal paths and oversized
  files.
- The spawner itself still needs Docker access plus the `docker` CLI (used for
  fixed `docker exec ... tar` input injection into the per-job volume, because
  Docker 20.10 rejects archive copy into a read-only-rootfs container). Keep it
  on loopback/private networking (never expose its port through Cloudflare
  Tunnel). Use a strong random `BCELLAPP_SANDBOX_TOKEN`.
- The spawner accepts an optional `BCELLAPP_SANDBOX_RUNTIME` (for example
  `runsc` from gVisor) for stronger kernel isolation. GVisor/Kata or a
  dedicated worker host/VM is recommended before allowing untrusted public
  code; plain Docker shares the host kernel.

## Multiple Ubuntu worker servers

Each host runs the same `spawner.py` service and the same pinned worker image;
the central app remains the single UI/result store. Workers need no shared
filesystem and expose no public route—the central server calls their `/health`
and job APIs over Tailscale/WireGuard or another private network (or a
Cloudflare Tunnel protected with an Access service token).

On every worker set:
`BCELLAPP_SANDBOX_SERVER_NAME`, `BCELLAPP_SANDBOX_IMAGE` (same tag/digest),
`BCELLAPP_SANDBOX_TOKEN` (per-host secret if desired),
`BCELLAPP_SANDBOX_TOTAL_CPUS` / `TOTAL_MEM_MB` (host capacity budget),
`BCELLAPP_SANDBOX_RESERVED_CPUS` (CPU cores kept free for the host/OS,
default `1`) and `BCELLAPP_SANDBOX_MAX_JOBS`. `/health` reports active jobs,
available slots, usable/reserved/available CPU (plus host CPU/reserve),
memory, image ID/revision and runtime. If a job asks for more cores than a
worker has free, the scheduler prefers the least-loaded eligible worker and
assigns the usable free cores there (at least 1 when possible) instead of
skipping it; the container CPU limit and `JULIA_NUM_THREADS` are capped to the
actual allocation.

On the central app configure the worker list plus concurrent dispatcher
threads, e.g.:

```bash
BCELLAPP_SANDBOX_WORKERS=jlp|http://100.64.0.1:8788|token1;server2|http://100.64.0.2:8788|token2;server3|http://100.64.0.3:8788|token3
BCELLAPP_JOB_WORKERS=3
# Alternatively put a JSON list in BCELLAPP_SANDBOX_WORKERS or point
# BCELLAPP_SANDBOX_WORKERS_FILE at a file containing JSON / compact entries.
```

The scheduler probes healthy workers in parallel (with circuit breakers),
selects the least-loaded healthy worker with enough free CPU, memory and
slots, spreads concurrent submissions, and retries failed submissions or
interrupted jobs on another worker. Each retry starts the deterministic task
from scratch in a fresh container; the result is imported once under the
central lock. `BCELLAPP_SANDBOX_SPAWNER_URL` remains supported for one worker.

For reproducibility all workers must run the same worker image revision.
`/health` exposes `image_id`/`image_revision`; build/push one image from the
central checkout (or GHCR) and pull it on all servers before restarting their
spawners.

## Boot and unexpected-shutdown resilience

- Both user units are enabled with `Restart=always`, `RestartSec=5` and
  `StartLimitIntervalSec=0`, so transient boot ordering, Docker restarts or
  network outages never exhaust systemd's restart limit. Enable lingering on
  every server (`sudo loginctl enable-linger "$USER"`) so the user manager and
  units start at boot without a login.
- Each worker host must have `docker` and `tailscaled` (or the equivalent
  private-network service) enabled at boot:
  `sudo systemctl enable --now docker tailscaled`.
- The web app's startup requeues `queued`/`running` jobs found in
  `data/jobs/<id>/status.json`; results-index writes/imports are serialized.
  If no sandbox worker is temporarily reachable or has capacity, jobs remain
  `queued` with a waiting reason and are retried every 5 seconds rather than
  being marked failed.
- Each spawner removes orphaned managed containers/volumes on startup. Docker
  volumes are labelled per job and are removed after archive harvest or
  timeout/retention cleanup.
- The worker pool uses health probes, circuit breakers and automatic
  failover/retry. A worker that reboots is skipped while unhealthy and becomes
  eligible again automatically after its backoff.
- Central state (`data/results`, `data/jobs`, `data/models`,
  `data/cohort/datasets`) is local disk state on the central host. Back it up
  independently; worker hosts are stateless and need no shared filesystem.
  Full central web-server high availability still requires shared
  storage/queue and a second app instance, which is a separate deployment.

## Build the worker image

```bash
bash sandbox/build_worker.sh
# or:
docker build -f sandbox/Dockerfile.worker -t bcell-julia-worker:1.13.5 .
```

The build downloads Julia 1.13.5 and instantiates the tracked `julia/Manifest.toml`.
Rebuild the image whenever `julia/` or the worker entrypoint changes; the
worker image is not rebuilt automatically by `tools/update_live.sh` (it does
restart an active `bcell-sandbox-spawner.service` after code updates and logs
a reminder when worker-image inputs change).

## Configure and run

Add to `~/.config/bcell-model-app.env` (never commit this file):

```bash
BCELLAPP_SANDBOX_TOKEN=<long-random-secret>
BCELLAPP_SANDBOX_SPAWNER_URL=http://127.0.0.1:8788
BCELLAPP_SANDBOX_SPAWNER_PORT=8788
BCELLAPP_SANDBOX_IMAGE=bcell-julia-worker:1.13.5
# Optional:
# BCELLAPP_SANDBOX_RUNTIME=runsc
# BCELLAPP_SANDBOX_TIMEOUT_S=14400
# BCELLAPP_SANDBOX_MAX_JOBS=4
# BCELLAPP_SANDBOX_RESERVED_CPUS=1
```

Install/start the local spawner unit:

```bash
cp deploy/systemd/bcell-sandbox-spawner.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now bcell-sandbox-spawner.service
systemctl --user restart bcell-model-app.service
```

The web server logs the sandbox worker list and job-worker count at startup
when enabled. Without a worker URL/list it falls back to local Julia for
workstation development; if worker configuration is present but invalid,
startup fails closed instead of silently running Julia on the host.

## Runtime notes

- One ephemeral container is started per simulation replicate (and per cohort
  patient simulation). Multi-condition jobs run each condition/replicate in a
  fresh container. Notebook curve evaluation uses the same sandbox with a
  short timeout.
- The worker starts Julia from a writable copy of the baked `/opt/bcell/julia`
  tree so the core model generator can write its generated `.jl` files inside
  the container; the image tree stays read-only and nothing is shared with the
  host.
- A job's input tar is capped (64 MiB, 5000 files) and its output tar is capped
  (default 512 MiB / 10000 files). The `/work` volume is monitored every second
  and a job exceeding `BCELLAPP_SANDBOX_WORK_MB` is terminated; configure the
  size and output caps via `BCELLAPP_SANDBOX_WORK_MB` /
  `BCELLAPP_SANDBOX_OUTPUT_MB` (spawner caps apply too).
- `BCELLAPP_SANDBOX_TIMEOUT_S` is enforced by the spawner (default 4 hours;
  max 24 hours).
