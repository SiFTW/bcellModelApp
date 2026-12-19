#!/usr/bin/env bash
# Resume-aware supervisor: screened sheet reruns (divCV 0.072 then 0, all conditions),
# then screened spatial reruns (headline, throughout treatments, delayed treatments).
# Safe to relaunch: completed stages are skipped. Status appended to logs/STATUS.txt.
set -u
APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SHEET="${BCELLAPP_SUPERVISE_SHEET_DIR:-$HOME/juliaModel_latest_screened}"
SPAT="${BCELLAPP_SUPERVISE_SPATIAL_DIR:-$HOME/spatialBcellModel}"
J="${BCELLAPP_JULIA:-$HOME/juliaModel_fast/julia-1.13.5/bin/julia}"
NBCONVERT_CFG="${BCELLAPP_NBCONVERT_CONFIG:-}"
mkdir -p "$APP/logs" "$SPAT/outputs_screened/configs_scr"
STATUS="$APP/logs/STATUS.txt"
say() { echo "$(date '+%F %T') $*" | tee -a "$STATUS"; }
run_nbconvert() {
  local nb="$1" out="$2" log="$3"
  if [ -n "$NBCONVERT_CFG" ]; then
    (cd "$SHEET" && timeout 14400 jupyter nbconvert --config "$NBCONVERT_CFG" --to notebook --execute "$nb" --output "$out" --ExecutePreprocessor.timeout=10800 > "$log" 2>&1)
  else
    (cd "$SHEET" && timeout 14400 jupyter nbconvert --to notebook --execute "$nb" --output "$out" --ExecutePreprocessor.timeout=10800 > "$log" 2>&1)
  fi
}

say "SUPERVISOR START (screened reruns)"

# ---------- 1. Sheet: divCV=0.072 ----------
if [ -f "$SHEET/TF5_screened_divCV0072.executed.ipynb" ]; then
  say "sheet div072: already executed, skipping"
else
  say "sheet div072: running (all conditions, screened)..."
  run_nbconvert TF5_screened_divCV0072.ipynb TF5_screened_divCV0072.executed.ipynb "$APP/logs/sheet_div072.log"
  say "sheet div072: exit=$? done"
fi

# ---------- 2. Sheet: divCV=0 ----------
if [ -f "$SHEET/TF5_screened_divCV0.executed.ipynb" ]; then
  say "sheet div0: already executed, skipping"
else
  say "sheet div0: running (all conditions, screened)..."
  run_nbconvert TF5_screened_divCV0.ipynb TF5_screened_divCV0.executed.ipynb "$APP/logs/sheet_div0.log"
  say "sheet div0: exit=$? done"
fi

# ---------- 3. Spatial screened reruns ----------
run_spatial() {
  local cfg="$1"
  local base; base=$(basename "$cfg" .jl)
  local scr="$SPAT/outputs_screened/configs_scr/${base}_scr.jl"
  python3 "$APP/tools/make_scr_config.py" "$cfg" "$scr" >> "$APP/logs/spatial_scr.log" 2>&1
  local runname; runname=$(grep -o '"runname" => "[^"]*"' "$scr" | head -n1 | sed 's/.*"\([^"]*\)"$/\1/')
  # completion marker: any dir for this runname containing timing.txt with finish=
  if ls -d "$SPAT/outputs_screened/${runname}_"* >/dev/null 2>&1 && grep -lq "finish=" "$SPAT/outputs_screened/${runname}_"*/timing.txt 2>/dev/null; then
    say "spatial $base: already complete, skipping"
    return
  fi
  say "spatial $base: running ($runname)..."
  (cd "$SPAT" && JULIA_NUM_THREADS=8 timeout 14400 "$J" --project=. src/spatial.jl "$scr" > "$APP/logs/spatial_${base}_scr.log" 2>&1)
  say "spatial $base: exit=$? done"
}

for c in follicle2d organoid3d follicle_treated test_dispersed_nostim test_dispersed_bcr; do
  [ -f "$SPAT/configs/${c}.jl" ] && run_spatial "$SPAT/configs/${c}.jl"
done
for c in "$SPAT"/configs/treatments/*.jl; do run_spatial "$c"; done
for c in "$SPAT"/configs/treatments_delayed/*.jl; do run_spatial "$c"; done

say "ALL RERUNS COMPLETE. Running importer + plotly regen if available."
python3 "$APP/tools/import_results.py" >> "$APP/logs/import_final.log" 2>&1 || say "importer failed (see logs/import_final.log)"
python3 "$APP/tools/make_plotly.py" >> "$APP/logs/plotly_final.log" 2>&1 || say "plotly regen failed/skipped (see logs/plotly_final.log)"
say "SUPERVISOR DONE"
