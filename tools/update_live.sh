#!/usr/bin/env bash
# Fast-forward the live checkout to origin/<branch>, verify it, then restart
# the live web service. Intended to run from a systemd user timer on the host
# that serves the app (see deploy/systemd/ and README.md).
set -euo pipefail

REPO_DIR="${BCELL_LIVE_REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRANCH="${BCELL_LIVE_BRANCH:-main}"
REMOTE="${BCELL_LIVE_REMOTE:-origin}"
SERVICE="${BCELL_LIVE_SERVICE:-bcell-model-app.service}"
SANDBOX_SERVICE="${BCELL_LIVE_SANDBOX_SERVICE:-bcell-sandbox-spawner.service}"
HEALTH_URL="${BCELL_LIVE_HEALTH_URL:-http://127.0.0.1:${BCELLAPP_PORT:-8030}/}"
JOBS_URL="${BCELL_LIVE_JOBS_URL:-${HEALTH_URL%/}/api/jobs}"
LOG_FILE="${BCELL_LIVE_UPDATE_LOG:-$REPO_DIR/logs/live_update.log}"
PID_FILE="${BCELL_LIVE_PID_FILE:-/tmp/opencode/bcellServer.pid}"
SERVER_LOG="${BCELL_LIVE_SERVER_LOG:-$REPO_DIR/logs/server.log}"

mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$SERVER_LOG")"
exec >>"$LOG_FILE" 2>&1
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# Serialize manual and timer-triggered runs.
exec 9>"$REPO_DIR/logs/.update.lock"
if ! flock -n 9; then
  log "skip: another update run is already active"
  exit 0
fi

cd "$REPO_DIR"
git remote get-url "$REMOTE" >/dev/null 2>&1 || { log "skip: no git remote '$REMOTE'"; exit 0; }

# Fetch is read-only and works even when the worktree is dirty.
if ! git fetch "$REMOTE" "$BRANCH" --quiet; then
  log "fetch failed; will retry on next timer tick"
  exit 0
fi

LOCAL_REV="$(git rev-parse HEAD)"
REMOTE_REV="$(git rev-parse "$REMOTE/$BRANCH")"
if [ "$LOCAL_REV" = "$REMOTE_REV" ]; then
  exit 0
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  log "skip: tracked working-tree changes present; resolve before auto-update ($LOCAL_REV -> $REMOTE_REV)"
  exit 0
fi
# Never restart the server in the middle of a queued or running simulation.
ACTIVE_JOB="$(curl -fsS -m 5 "$JOBS_URL" 2>/dev/null | python3 -c 'import json,sys; jobs=json.load(sys.stdin); print("1" if any(j.get("status") in ("queued", "running") for j in jobs) else "0")' 2>/dev/null || echo 0)"
if [ "$ACTIVE_JOB" = "1" ]; then
  log "skip: simulation job active; will update after it finishes ($LOCAL_REV -> $REMOTE_REV)"
  exit 0
fi

log "updating live checkout $LOCAL_REV -> $REMOTE_REV"
if ! git merge --ff-only "$REMOTE/$BRANCH" --quiet; then
  log "skip: cannot fast-forward (local history diverged); manual merge needed"
  exit 0
fi

# Verify before touching the running service. On failure, roll back the
# checkout so the live server stays on the last known-good revision.
if ! ( python3 -m py_compile server.py importer.py cohort.py cellcycle.py diagram_analysis.py model_graph.py notebook_analyses.py sandbox/*.py tools/*.py && \
       python3 -m unittest discover -s tests -q && \
       for f in app/static/*.js; do node --check "$f"; done && \
       bash -n tools/update_live.sh tools/supervise_reruns.sh sandbox/build_worker.sh && sh -n sandbox/worker/run-job.sh ); then
  log "verification failed for $REMOTE_REV; rolling back to $LOCAL_REV"
  git reset --hard "$LOCAL_REV" --quiet
  exit 1
fi

if systemctl --user list-unit-files "$SANDBOX_SERVICE" --no-legend 2>/dev/null | awk '{print $1}' | grep -qx "$SANDBOX_SERVICE"; then
  if systemctl --user is-active --quiet "$SANDBOX_SERVICE"; then
    if ! systemctl --user restart "$SANDBOX_SERVICE"; then
      log "warning: could not restart $SANDBOX_SERVICE"
    else
      sleep 1
    fi
  fi
fi
if git diff --name-only "$LOCAL_REV" "$REMOTE_REV" | grep -Eq '^(julia/|sandbox/(Dockerfile\.worker|worker/))'; then
  log "note: Julia worker image inputs changed; run sandbox/build_worker.sh on this host to rebuild the image"
fi
if systemctl --user list-unit-files "$SERVICE" --no-legend 2>/dev/null | awk '{print $1}' | grep -qx "$SERVICE"; then
  systemctl --user restart "$SERVICE"
else
  # Fallback for hosts without the user-systemd unit installed. Stop the old
  # process and require the new PID to stay alive and answer the health check.
  if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      kill "$OLD_PID" || true
      for _ in $(seq 1 40); do kill -0 "$OLD_PID" 2>/dev/null || break; sleep 0.25; done
      if kill -0 "$OLD_PID" 2>/dev/null; then
        log "old server PID $OLD_PID did not stop; refusing to report a false update"
        exit 1
      fi
    fi
  fi
  nohup python3 server.py >"$SERVER_LOG" 2>&1 &
  NEW_PID="$!"
  echo "$NEW_PID" >"$PID_FILE"
  for _ in $(seq 1 20); do
    if ! kill -0 "$NEW_PID" 2>/dev/null; then
      log "new server PID $NEW_PID exited during startup"
      exit 1
    fi
    sleep 0.25
  done
fi

for _ in $(seq 1 30); do
  if curl -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
    log "live update successful: $REMOTE_REV"
    exit 0
  fi
  sleep 1
done
log "live service health check failed after update to $REMOTE_REV"
exit 1
