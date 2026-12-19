#!/bin/sh
# Entrypoint for an isolated bcellModelApp job container.
# Inputs arrive in the per-job /work volume; wait for the spawner's readiness
# marker before executing user/model code.
set -eu

while [ ! -f /work/.bcell_ready ]; do
  sleep 0.1
done

# The image copy is read-only; run from a tiny writable copy because the core
# model generator emits Julia files beside core_setup.jl (not user data).
rm -rf /work/julia
cp -a /opt/bcell/julia /work/julia
chmod -R u+w /work/julia
mkdir -p /work/output

kind="${BCELL_JOB_KIND:-}"
case "$kind" in
  bulk)
    exec /opt/julia-bin/bin/julia --startup-file=no --project=/work/julia \
      /work/julia/tools/run_bulk.jl /work/bulk_config.json /work/output
    ;;
  spatial)
    exec /opt/julia-bin/bin/julia --startup-file=no --project=/work/julia \
      /work/julia/src/spatial.jl /work/spatial_config.jl
    ;;
  curve_eval)
    exec /opt/julia-bin/bin/julia --startup-file=no --project=/work/julia \
      /work/curve_eval.jl
    ;;
  *)
    echo "unknown sandbox job kind: $kind" >&2
    exit 2
    ;;
esac
