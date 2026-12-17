#!/usr/bin/env python3
"""Import simulation outputs (bulk sheet runs + spatial runs) into the web app's
results registry at data/results/<slug>/ with a uniform metadata.json + series.csv.

Stdlib only. Used both as a CLI (tools/import_results.py) and by server.py when
a web-submitted job finishes.
"""
import csv
import json
import os
import re
import shutil
import time

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
RESULTS_ROOT = os.path.join(APP_ROOT, "data", "results")
SNAPSHOT_CAP_BYTES = 120 * 1024 * 1024


def slugify(s):
    s = re.sub(r"[^A-Za-z0-9]+", "-", str(s)).strip("-").lower()
    return s or "run"


def _mtime_iso(p):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(os.path.getmtime(p)))


def _write_metadata(slug, meta):
    d = os.path.join(RESULTS_ROOT, slug)
    os.makedirs(d, exist_ok=True)
    meta["slug"] = slug
    meta["files"] = sorted(os.listdir(d))
    with open(os.path.join(d, "metadata.json"), "w") as f:
        json.dump(meta, f, indent=1)
    return d


def _series_vars(series_path):
    with open(series_path, newline="") as f:
        r = csv.reader(f)
        return next(r, [])


def write_lineage_from_cell_events(src, dst):
    """Normalise a packaged/sheet cell_events.csv into lineage.csv
    (id,parent,founder,gen,t_birth_h,t_end_h,fate | 0 alive, 1 division, 2 death)."""
    if not os.path.isfile(src):
        return False
    rows = []
    with open(src, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            try:
                cid = int(float(r.get("ID")))
            except (TypeError, ValueError):
                continue
            try:
                gen = int(float(r.get("generation") or 1))
            except (TypeError, ValueError):
                gen = 1
            try:
                parent = int(float(r.get("motherID") or 0))
            except (TypeError, ValueError):
                parent = 0
            if gen <= 1:
                parent = 0
            try:
                founder = int(float(r.get("founderID") or 0))
            except (TypeError, ValueError):
                founder = 0
            fate_raw = str(r.get("fate", "0")).strip()
            fate = 2 if fate_raw == "2" else (1 if fate_raw == "1" else 0)
            try:
                tb = float(r.get("tBirth") or 0.0) / 60.0
            except (TypeError, ValueError):
                tb = 0.0
            try:
                te = float(r.get("tEnd") or r.get("tDeath") or 0.0) / 60.0
            except (TypeError, ValueError):
                te = 0.0
            rows.append((cid, parent, founder, gen, round(tb, 5), round(te, 5), fate))
    rows.sort()
    with open(dst, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["id", "parent", "founder", "gen", "t_birth_h", "t_end_h", "fate"])
        w.writerows(rows)
    return True


def import_bulk_condition(run_dir, cond, label, divcv, screened):
    """One sheet condition subdir -> one registry entry."""
    src_counts = os.path.join(run_dir, "SSDoutputs", cond, "accurateCellCounts.csv")
    if not os.path.isfile(src_counts):
        return None
    slug = slugify(f"bulk-{label}-{cond}")
    d = os.path.join(RESULTS_ROOT, slug)
    os.makedirs(d, exist_ok=True)
    shutil.copy(src_counts, os.path.join(d, "counts.csv"))
    rows = []
    tmax = 0.0
    with open(src_counts, newline="") as f:
        for row in csv.DictReader(f):
            th = float(row["Time_min"]) / 60.0
            rows.append((th, float(row["total_cells"])))
            tmax = max(tmax, th)
    with open(os.path.join(d, "series.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["time_h", "n_tumour"])
        w.writerows(rows)
    write_lineage_from_cell_events(os.path.join(run_dir, "SSDoutputs", cond, "cell_events.csv"),
                                   os.path.join(d, "lineage.csv"))
    m = re.search(r"(\d+)_cells", os.path.basename(run_dir.rstrip("/")))
    meta = {
        "title": f"{cond} — bulk ({label}, divCV={divcv}{', screened' if screened else ''})",
        "kind": "bulk", "condition": cond, "treatment": "none", "treatment_start_h": 0.0,
        "divCV": divcv, "n_founders": int(m.group(1)) if m else 100,
        "duration_h": tmax, "source": run_dir, "screened": bool(screened),
        "has_snapshots": False, "series_vars": ["time_h", "n_tumour"],
        "created": _mtime_iso(run_dir),
    }
    _write_metadata(slug, meta)
    return slug


def import_bulk_sheet_run(run_dir, label, divcv, screened):
    ss = os.path.join(run_dir, "SSDoutputs")
    if not os.path.isdir(ss):
        return []
    out = []
    for cond in sorted(os.listdir(ss)):
        slug = import_bulk_condition(run_dir, cond, label, divcv, screened)
        if slug:
            out.append(slug)
    return out


def _parse_kv(path):
    kv = {}
    if os.path.isfile(path):
        for line in open(path):
            if "=" in line:
                k, v = line.strip().split("=", 1)
                kv[k.strip()] = v.strip()
    return kv


def _parse_config_txt(path):
    cfg = {}
    if os.path.isfile(path):
        txt = open(path).read()
        for key in ["runname", "duration_h", "divCV", "n_tumour", "treatment", "treatment_start_h", "seed", "dim"]:
            m = re.search(rf'"{key}"\s*=>\s*("(?:[^"]*)"|[^,\)\]]+)', txt)
            if m:
                cfg[key] = m.group(1).strip().strip('"')
    return cfg


def _stride_copy_snapshots(src, dst):
    size = os.path.getsize(src)
    if size <= SNAPSHOT_CAP_BYTES:
        shutil.copy(src, dst)
        return 1
    stride = int(size / SNAPSHOT_CAP_BYTES) + 1
    with open(src, newline="") as fin, open(dst, "w", newline="") as fout:
        r = csv.reader(fin)
        w = csv.writer(fout)
        header = next(r)
        w.writerow(header)
        ti = header.index("time_h")
        for row in r:
            try:
                if int(round(float(row[ti]))) % stride == 0:
                    w.writerow(row)
            except (ValueError, IndexError):
                w.writerow(row)
    return stride


def import_spatial_run_dir(run_dir, screened, slug_override=None, title=None, meta_extra=None):
    summary = os.path.join(run_dir, "summary.csv")
    if not os.path.isfile(summary):
        return None
    base = slug_override or slugify("spatial-" + os.path.basename(run_dir.rstrip("/")))
    d = os.path.join(RESULTS_ROOT, base)
    os.makedirs(d, exist_ok=True)
    shutil.copy(summary, os.path.join(d, "series.csv"))
    shutil.copy(summary, os.path.join(d, "summary.csv"))
    for name in ["species_series.csv", "events.csv", "config.txt", "timing.txt", "signals.csv", "template.csv"]:
        src = os.path.join(run_dir, name)
        if os.path.isfile(src):
            shutil.copy(src, os.path.join(d, name))
    has_snap = os.path.isfile(os.path.join(run_dir, "snapshots.csv"))
    snap_stride = 1
    if has_snap:
        snap_stride = _stride_copy_snapshots(os.path.join(run_dir, "snapshots.csv"),
                                             os.path.join(d, "snapshots.csv"))
    tim = _parse_kv(os.path.join(run_dir, "timing.txt"))
    cfg = _parse_config_txt(os.path.join(run_dir, "config.txt"))
    runname = cfg.get("runname") or tim.get("runname") or os.path.basename(run_dir.rstrip("/"))
    tmax = 0.0
    with open(summary, newline="") as f:
        for row in csv.DictReader(f):
            tmax = max(tmax, float(row["time_h"]))
    meta = {
        "title": title or f"{runname} — spatial{' (screened)' if screened else ''}",
        "kind": "spatial",
        "condition": cfg.get("tlr_curve", ""),
        "treatment": tim.get("treatment") or cfg.get("treatment") or "none",
        "treatment_start_h": float(tim.get("treatment_start_h", cfg.get("treatment_start_h", 0) or 0)),
        "divCV": float(cfg.get("divCV", 0.072)),
        "n_founders": int(float(cfg.get("n_tumour", 0) or 0)) or None,
        "duration_h": float(cfg.get("duration_h", tmax)),
        "source": run_dir, "screened": bool(screened),
        "has_snapshots": has_snap, "snapshot_stride": snap_stride,
        "series_vars": _series_vars(summary),
        "created": _mtime_iso(run_dir),
    }
    if meta_extra:
        meta.update(meta_extra)
    _write_metadata(base, meta)
    return base


def import_bulk_outdir(outdir, meta_extra, slug):
    """App bulk-job output dir (already has series.csv) -> registry entry."""
    series = os.path.join(outdir, "series.csv")
    if not os.path.isfile(series):
        return None
    d = os.path.join(RESULTS_ROOT, slug)
    os.makedirs(d, exist_ok=True)
    shutil.copy(series, os.path.join(d, "series.csv"))
    species_series = os.path.join(outdir, "species_series.csv")
    if os.path.isfile(species_series):
        shutil.copy(species_series, os.path.join(d, "species_series.csv"))
    for name in ["events.csv", "config.json", "timing.txt", "cell_markers.csv"]:
        src = os.path.join(outdir, name)
        if os.path.isfile(src):
            shutil.copy(src, os.path.join(d, name))
    meta = {
        "title": meta_extra.get("title", slug), "kind": "bulk",
        "condition": meta_extra.get("condition", ""), "treatment": meta_extra.get("treatment", "none"),
        "treatment_start_h": meta_extra.get("treatment_start_h", 0.0),
        "divCV": meta_extra.get("divCV"), "n_founders": meta_extra.get("n_founders"),
        "duration_h": meta_extra.get("duration_h"), "source": outdir,
        "screened": meta_extra.get("screened", True), "has_snapshots": False,
        "series_vars": _series_vars(series), "created": _mtime_iso(outdir),
    }
    if meta_extra:
        meta.update({k: v for k, v in meta_extra.items() if k not in ("kind", "source", "created", "series_vars", "has_snapshots", "screened")})
        meta["kind"] = "bulk"
        meta["source"] = outdir
    _write_metadata(slug, meta)
    return slug


def build_index():
    entries = []
    if os.path.isdir(RESULTS_ROOT):
        for slug in sorted(os.listdir(RESULTS_ROOT)):
            mp = os.path.join(RESULTS_ROOT, slug, "metadata.json")
            if os.path.isfile(mp):
                try:
                    entries.append(json.load(open(mp)))
                except Exception:
                    pass
    entries.sort(key=lambda e: e.get("created", ""), reverse=True)
    os.makedirs(RESULTS_ROOT, exist_ok=True)
    with open(os.path.join(RESULTS_ROOT, "results_index.json"), "w") as f:
        json.dump(entries, f, indent=1)
    return entries


def _dirs(pat_root, pattern="*"):
    import glob
    return sorted([p for p in glob.glob(os.path.join(pat_root, pattern))
                   if os.path.isdir(p) and not p.endswith("_log.jl")],
                  key=os.path.getmtime)


def main():
    total = 0
    # --- Bulk sheet runs ---
    for rd in _dirs("/home/simon/juliaModel_final/runs"):
        name = os.path.basename(rd)
        divcv = "0.072" if "divcv072" in name else "0"
        n = len(import_bulk_sheet_run(rd, f"packaged-{name.split('_')[0].lower()}", divcv, False))
        print(f"bulk packaged {name}: {n} conditions"); total += n
    for rd in _dirs("/home/simon/juliaModel_latest", "Overexpression_and_NIK*"):
        n = len(import_bulk_sheet_run(rd, "sheet13", "0", False))
        print(f"bulk sheet13 {os.path.basename(rd)}: {n}"); total += n
    # Promoted screened sheet: supervisor order is div072 first, then div0.
    scr_dirs = _dirs("/home/simon/juliaModel_latest_screened", "Overexpression_and_NIK*")
    for rd, divcv in zip(scr_dirs, ["0.072", "0", "0"]):
        n = len(import_bulk_sheet_run(rd, f"sheet13-screened-div{divcv}", divcv, True))
        print(f"bulk sheet13-screened(divCV={divcv}) {os.path.basename(rd)}: {n}"); total += n
    for root, label in [("/tmp/opencode/tf516", "sheet16-check"),
                        ("/tmp/opencode/tf513", "sheet13-check")]:
        for rd in _dirs(root, "Overexpression_and_NIK*"):
            n = len(import_bulk_sheet_run(rd, label, "0.072", False))
            print(f"bulk {label}: {n}"); total += n
    for rd in _dirs("/tmp/opencode/tfscreen13", "Overexpression_and_NIK*"):
        n = len(import_bulk_sheet_run(rd, "sheet13-screened-check", "0.072", True))
        print(f"bulk sheet13-screened-check: {n}"); total += n
    # --- Spatial runs ---
    for rd in _dirs("/home/simon/spatialBcellModel/outputs"):
        slug = import_spatial_run_dir(rd, screened=False)
        if slug:
            print(f"spatial {slug}"); total += 1
    for rd in _dirs("/home/simon/spatialBcellModel/outputs_screened"):
        slug = import_spatial_run_dir(rd, screened=True)
        if slug:
            print(f"spatial(screened) {slug}"); total += 1
    idx = build_index()
    print(f"DONE imported/updated {total} entries; index entries={len(idx)}")


if __name__ == "__main__":
    main()
