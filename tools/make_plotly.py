#!/usr/bin/env python3
"""Optional helper: regenerate static Plotly cell-count HTML pages from legacy
screened sheet runs. Set BCELLAPP_PLOTLY_SRC (run directories) and
BCELLAPP_PLOTLY_DST (output directory). Order: divCV=0.072 then divCV=0
(assign by run-dir mtime order). Requires pandas and plotly."""
import glob
import os

import pandas as pd
import plotly.graph_objects as go

SRC = os.environ.get("BCELLAPP_PLOTLY_SRC", "")
DST = os.environ.get("BCELLAPP_PLOTLY_DST", "")
if not SRC or not DST:
    raise SystemExit("Set BCELLAPP_PLOTLY_SRC and BCELLAPP_PLOTLY_DST to run this optional helper.")


def load_run(run_dir):
    ss = os.path.join(run_dir, "SSDoutputs")
    series = {}
    for cond in sorted(os.listdir(ss)):
        p = os.path.join(ss, cond, "accurateCellCounts.csv")
        if os.path.isfile(p):
            d = pd.read_csv(p)
            series[cond] = (d.Time_min / 60.0, d.total_cells)
    return series


def write_pages(series, tag, prefix):
    fig = go.Figure()
    for cond, (x, y) in series.items():
        fig.add_trace(go.Scatter(x=x, y=y, mode="lines", name=cond))
    fig.update_layout(title=f"Cell number — all conditions ({tag})",
                      xaxis_title="time (h)", yaxis_title="cell number", height=560)
    fig.write_html(os.path.join(DST, f"{prefix}counts_all.html"), include_plotlyjs="cdn")
    fig.update_layout(yaxis_type="log", title=f"Cell number (log) — all conditions ({tag})")
    fig.write_html(os.path.join(DST, f"{prefix}counts_all_log.html"), include_plotlyjs="cdn")

    fig2 = go.Figure()
    for cond, (x, y) in series.items():
        stim = cond.split("+")[0]
        fig2.add_trace(go.Scatter(x=x, y=y, mode="lines", name=cond, legendgroup=stim,
                                  legendgrouptitle_text=stim))
    fig2.update_layout(title=f"Cell number — by stimulus ({tag})",
                       xaxis_title="time (h)", yaxis_title="cell number", height=560)
    fig2.write_html(os.path.join(DST, f"{prefix}counts_by_stimulus.html"), include_plotlyjs="cdn")
    fig2.update_layout(yaxis_type="log", title=f"Cell number (log) — by stimulus ({tag})")
    fig2.write_html(os.path.join(DST, f"{prefix}counts_by_stimulus_log.html"), include_plotlyjs="cdn")
    print(f"wrote {prefix}counts pages for {tag}: {len(series)} conditions")


def main():
    os.makedirs(DST, exist_ok=True)
    dirs = sorted([d for d in glob.glob(os.path.join(SRC, "Overexpression_and_NIK*"))
                   if os.path.isdir(d)], key=os.path.getmtime)
    if not dirs:
        print("no screened sheet runs found; nothing to do")
        return
    plan = [("0.072", "screened, divCV=0.072", ""), ("0", "screened, divCV=0", "div0_")]
    for run_dir, (divcv, tag, prefix) in zip(dirs, plan):
        series = load_run(run_dir)
        if series:
            write_pages(series, tag, prefix)
            print(f"{tag}: {os.path.basename(run_dir)}")


if __name__ == "__main__":
    main()
