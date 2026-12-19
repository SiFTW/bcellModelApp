#!/usr/bin/env bash
# Build the pinned isolated Julia worker image used by sandbox/spawner.py.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${1:-${BCELLAPP_SANDBOX_IMAGE:-bcell-julia-worker:1.13.5}}"
SHA="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
exec docker build \
  -f "$ROOT/sandbox/Dockerfile.worker" \
  --build-arg "GIT_SHA=$SHA" \
  -t "$IMAGE" \
  "$ROOT"
