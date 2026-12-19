#!/usr/bin/env python3
"""Import simulation outputs (bulk sheet runs + spatial runs) into the web app's
results registry at data/results/<slug>/ with a uniform metadata.json + series.csv.

Stdlib only. Used both as a CLI (tools/import_results.py) and by server.py when
a web-submitted job finishes.
"""
import csv
import json
import math
import os
import re
import shutil
import tempfile
import threading
import time

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
RESULTS_ROOT = os.path.join(APP_ROOT, "data", "results")
# Optional workstation archive locations for tools/import_results.py (overridable).
BULK_FINAL_DIR = os.environ.get("BCELLAPP_IMPORT_BULK_FINAL", os.path.expanduser("~/juliaModel_final/runs"))
BULK_SHEET13_DIR = os.environ.get("BCELLAPP_IMPORT_BULK_SHEET13", os.path.expanduser("~/juliaModel_latest"))
BULK_SCREENED_DIR = os.environ.get("BCELLAPP_IMPORT_BULK_SCREENED", os.path.expanduser("~/juliaModel_latest_screened"))
SPATIAL_OUT_DIR = os.environ.get("BCELLAPP_IMPORT_SPATIAL_OUT", os.path.expanduser("~/spatialBcellModel/outputs"))
SPATIAL_SCREENED_DIR = os.environ.get("BCELLAPP_IMPORT_SPATIAL_SCREENED", os.path.expanduser("~/spatialBcellModel/outputs_screened"))
SNAPSHOT_CAP_BYTES = 120 * 1024 * 1024
DEFAULT_SNAPSHOT_CAP_MB = 120
MIN_SNAPSHOT_CAP_MB = 60
MAX_SNAPSHOT_CAP_MB = 4096


def normalize_snapshot_cap_mb(value, default=DEFAULT_SNAPSHOT_CAP_MB):
    try:
        v = float(value)
    except (TypeError, ValueError):
        v = float(default)
    if not math.isfinite(v):
        v = float(default)
    return int(round(max(MIN_SNAPSHOT_CAP_MB, min(MAX_SNAPSHOT_CAP_MB, v))))


def slugify(s):
    s = re.sub(r"[^A-Za-z0-9]+", "-", str(s)).strip("-").lower()
    return s or "run"


def _mtime_iso(p):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(os.path.getmtime(p)))


def _write_metadata(slug, meta):
    d = os.path.join(RESULTS_ROOT, slug)
    os.makedirs(d, exist_ok=True)
    meta["slug"] = slug
    if "replicates" not in meta or meta.get("replicates") in (None, ""):
        meta["replicates"] = 1
    try:
        meta["replicates"] = max(1, int(meta.get("replicates") or 1))
    except (TypeError, ValueError):
        meta["replicates"] = 1
    meta["files"] = sorted(x for x in os.listdir(d) if os.path.isfile(os.path.join(d, x)))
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
        "created": _mtime_iso(run_dir), "replicates": 1, "replicate_seeds": [],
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


def _stride_copy_snapshots(src, dst, cap_mb=None):
    cap_bytes = normalize_snapshot_cap_mb(cap_mb) * 1024 * 1024
    size = os.path.getsize(src)
    if size <= cap_bytes:
        shutil.copy(src, dst)
        return 1
    stride = int(size / cap_bytes) + 1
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


def _series_has_nonfinite(summary_path):
    """Return True if any mean_*/sd_* entry in a summary CSV is NaN/blank/non-finite."""
    try:
        with open(summary_path, newline="") as f:
            r = csv.DictReader(f)
            cols = [c for c in (r.fieldnames or []) if c.startswith("mean_") or c.startswith("sd_")]
            if not cols:
                return False
            for row in r:
                for c in cols:
                    try:
                        if not math.isfinite(float(row.get(c, ""))):
                            return True
                    except (TypeError, ValueError):
                        return True
    except OSError:
        return False
    return False


def ensure_spatial_t0_from_snapshots(snap_path, summary_path, species_path,
                                     out_summary_path, out_species_path):
    """Prepend a t=0 row computed from snapshots when the spatial summary lacks it.

    Older spatial engine outputs start summary.csv / species_series.csv at t=1 h
    while snapshots.csv contains the initial t=0 population. Returns True if a
    t=0 row was inserted.
    """
    with open(summary_path, newline="") as f:
        sr = csv.DictReader(f)
        summary_fields = list(sr.fieldnames or [])
        summary_rows = list(sr)
    with open(species_path, newline="") as f:
        spr = csv.DictReader(f)
        species_fields = list(spr.fieldnames or [])
        species_rows = list(spr)
    def has_t0(rows):
        for r in rows:
            try:
                if abs(float(r.get("time_h", ""))) < 1e-9:
                    return True
            except (TypeError, ValueError):
                pass
        return False
    if has_t0(summary_rows) and has_t0(species_rows):
        return False
    if "time_h" in species_fields:
        species_names = [c[5:] for c in species_fields if c.startswith("mean_")]
    else:
        species_names = [c[5:] for c in summary_fields if c.startswith("mean_")]
        species_fields = ["time_h"] + ["mean_" + n for n in species_names] + ["sd_" + n for n in species_names]
    n_species = len(species_names)
    counts = [0] * n_species
    means = [0.0] * n_species
    m2 = [0.0] * n_species
    tumour_count = 0
    stromal_count = 0
    gmax = 0
    saw_t0 = False
    with open(snap_path, newline="") as f:
        rr = csv.reader(f)
        header = next(rr, None)
        if not header:
            return False
        try:
            ti = header.index("time_h")
            typi = header.index("type")
        except ValueError:
            return False
        geni = header.index("gen") if "gen" in header else -1
        sidx = [header.index(n) if n in header else -1 for n in species_names]
        for row in rr:
            if len(row) <= max(ti, typi):
                continue
            try:
                tf = float(row[ti])
            except (TypeError, ValueError):
                continue
            if abs(tf) > 1e-9:
                if saw_t0:
                    break
                continue
            saw_t0 = True
            typ = row[typi]
            if typ == "tumour":
                tumour_count += 1
                if geni >= 0:
                    try:
                        gmax = max(gmax, int(float(row[geni])))
                    except (TypeError, ValueError):
                        pass
                for k in range(n_species):
                    ci = sidx[k]
                    if ci < 0 or ci >= len(row):
                        continue
                    v = row[ci]
                    if v == "" or v == "NaN" or v == "nan" or v == "Inf" or v == "-Inf":
                        continue
                    try:
                        x = float(v)
                    except (TypeError, ValueError):
                        continue
                    if not math.isfinite(x):
                        continue
                    c = counts[k] + 1
                    delta = x - means[k]
                    means[k] += delta / c
                    m2[k] += delta * (x - means[k])
                    counts[k] = c
            elif typ:
                stromal_count += 1
    if not saw_t0 or tumour_count == 0:
        return False
    mus = [0.0] * n_species
    sds = [0.0] * n_species
    for k in range(n_species):
        c = counts[k]
        if c > 0:
            mus[k] = means[k]
            if c > 1:
                var = m2[k] / (c - 1)
                sds[k] = math.sqrt(var) if var > 0.0 else 0.0
        else:
            mus[k] = float("nan")
            sds[k] = float("nan")
    base = {field: "" for field in summary_fields}
    base["time_h"] = "0.0"
    for field in ("n_tumour", "n_genmax", "births", "deaths_mito", "deaths_other", "suppressed_div", "n_stromal"):
        if field in base:
            if field == "n_tumour":
                base[field] = str(tumour_count)
            elif field == "n_genmax":
                base[field] = str(gmax or 1)
            elif field == "n_stromal":
                base[field] = str(stromal_count)
            else:
                base[field] = "0"
    for k, name in enumerate(species_names):
        mc = "mean_" + name
        sc = "sd_" + name
        if mc in base:
            base[mc] = _fmt_num(mus[k])
        if sc in base:
            base[sc] = _fmt_num(sds[k])
    tmp_sum = out_summary_path + ".tmp"
    with open(tmp_sum, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=summary_fields)
        w.writeheader()
        w.writerow(base)
        for r in summary_rows:
            w.writerow(r)
    os.replace(tmp_sum, out_summary_path)
    t0_sp = {}
    if "time_h" in species_fields:
        t0_sp["time_h"] = "0.0"
        for k, name in enumerate(species_names):
            if ("mean_" + name) in species_fields:
                t0_sp["mean_" + name] = _fmt_num(mus[k])
            if ("sd_" + name) in species_fields:
                t0_sp["sd_" + name] = _fmt_num(sds[k])
        tmp_sp = out_species_path + ".tmp"
        with open(tmp_sp, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=species_fields)
            w.writeheader()
            w.writerow(t0_sp)
            for r in species_rows:
                w.writerow(r)
    else:
        tmp_sp = out_species_path + ".tmp"
        with open(tmp_sp, "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(species_fields)
            row = []
            for c in species_fields:
                if c == "time_h":
                    row.append("0.0")
                elif c.startswith("mean_"):
                    nm = c[5:]
                    k = species_names.index(nm) if nm in species_names else -1
                    row.append(_fmt_num(mus[k]) if k >= 0 else "")
                elif c.startswith("sd_"):
                    nm = c[3:]
                    k = species_names.index(nm) if nm in species_names else -1
                    row.append(_fmt_num(sds[k]) if k >= 0 else "")
                else:
                    row.append("")
            w.writerow(row)
            for r in species_rows:
                w.writerow([r.get(c, "") for c in species_fields])
    os.replace(tmp_sp, out_species_path)
    return True


def recompute_spatial_stats_from_snapshots(snap_path, summary_path, species_path,
                                            out_summary_path, out_species_path):
    """Recompute spatial mean/SD per time point over finite entries only.

    Reads the per-cell snapshots.csv (tumour rows), omits non-finite entries per species,
    and writes summary.csv / species_series.csv retaining the original columns and
    non-statistics fields. Returns the number of time points repaired.
    """
    with open(summary_path, newline="") as f:
        sr = csv.DictReader(f)
        summary_fields = list(sr.fieldnames or [])
        summary_rows = list(sr)
    with open(species_path, newline="") if os.path.isfile(species_path) else open(summary_path, newline="") as f:
        spr = csv.DictReader(f)
        species_fields = list(spr.fieldnames or [])
    # species order and snapshot column mapping
    if "time_h" in species_fields:
        mean_cols = [c for c in species_fields if c.startswith("mean_")]
        species_names = [c[5:] for c in mean_cols]
    else:
        mean_cols = [c for c in summary_fields if c.startswith("mean_")]
        species_names = [c[5:] for c in mean_cols]
        species_fields = ["time_h"] + ["mean_" + n for n in species_names] + ["sd_" + n for n in species_names]
    desired = []
    desired_map = {}
    for row in summary_rows:
        try:
            tf = float(row.get("time_h", ""))
        except (TypeError, ValueError):
            continue
        if not math.isfinite(tf):
            continue
        key = round(tf, 6)
        if key not in desired_map:
            desired_map[key] = len(desired)
            desired.append((key, row.get("time_h", "")))
    if not desired:
        return 0
    n_species = len(species_names)
    with open(snap_path, newline="") as f:
        rr = csv.reader(f)
        header = next(rr, None)
        if not header:
            return 0
        try:
            ti = header.index("time_h")
            typi = header.index("type")
        except ValueError:
            return 0
        sidx = [header.index(n) if n in header else -1 for n in species_names]
        counts = [0] * n_species
        means = [0.0] * n_species
        m2 = [0.0] * n_species
        results = {}
        cur_key = None

        def finalize(key, counts, means, m2):
            if key is None or key not in desired_map:
                return
            orig_row = summary_rows[desired_map[key]]
            try:
                n_alive = float(orig_row.get("n_tumour", 0) or 0)
            except (TypeError, ValueError):
                n_alive = 0.0
            mus = [0.0] * n_species
            sds = [0.0] * n_species
            for k in range(n_species):
                c = counts[k]
                if c > 0:
                    mus[k] = means[k]
                    if c > 1:
                        var = m2[k] / (c - 1)
                        sds[k] = math.sqrt(var) if var > 0.0 else 0.0
                elif n_alive > 0:
                    mus[k] = float("nan")
                    sds[k] = float("nan")
            results[key] = (mus, sds)

        for row in rr:
            if len(row) <= max(ti, typi):
                continue
            if row[typi] != "tumour":
                continue
            try:
                tf = float(row[ti])
            except (TypeError, ValueError):
                continue
            key = round(tf, 6)
            if cur_key is None:
                cur_key = key
            elif key != cur_key:
                finalize(cur_key, counts, means, m2)
                cur_key = key
                counts = [0] * n_species
                means = [0.0] * n_species
                m2 = [0.0] * n_species
            if key not in desired_map:
                continue
            for k in range(n_species):
                ci = sidx[k]
                if ci < 0 or ci >= len(row):
                    continue
                v = row[ci]
                if v == "" or v == "NaN" or v == "nan" or v == "Inf" or v == "-Inf":
                    continue
                try:
                    x = float(v)
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(x):
                    continue
                c = counts[k] + 1
                delta = x - means[k]
                means[k] += delta / c
                m2[k] += delta * (x - means[k])
                counts[k] = c
        finalize(cur_key, counts, means, m2)

    if len(results) < len(desired):
        missing = [desired[i][1] for i in range(len(desired)) if desired[i][0] not in results]
        raise ValueError("snapshots do not cover all summary time points (missing %d, e.g. %s)" %
                         (len(missing), missing[:3]))

    tmp_sum = out_summary_path + ".tmp"
    with open(tmp_sum, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=summary_fields)
        w.writeheader()
        for key, time_str in desired:
            orig = dict(summary_rows[desired_map[key]])
            mus, sds = results[key]
            for k, name in enumerate(species_names):
                mc = "mean_" + name
                sc = "sd_" + name
                if mc in summary_fields:
                    orig[mc] = _fmt_num(mus[k])
                if sc in summary_fields:
                    orig[sc] = _fmt_num(sds[k])
            w.writerow(orig)
    os.replace(tmp_sum, out_summary_path)

    tmp_sp = out_species_path + ".tmp"
    with open(tmp_sp, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(species_fields)
        for key, time_str in desired:
            mus, sds = results[key]
            row = []
            for c in species_fields:
                if c == "time_h":
                    row.append(time_str)
                elif c.startswith("mean_"):
                    nm = c[5:]
                    k = species_names.index(nm) if nm in species_names else -1
                    row.append(_fmt_num(mus[k]) if k >= 0 else "")
                elif c.startswith("sd_"):
                    nm = c[3:]
                    k = species_names.index(nm) if nm in species_names else -1
                    row.append(_fmt_num(sds[k]) if k >= 0 else "")
                else:
                    row.append("")
            w.writerow(row)
    os.replace(tmp_sp, out_species_path)
    return len(results)


def import_spatial_run_dir(run_dir, screened, slug_override=None, title=None, meta_extra=None):
    summary = os.path.join(run_dir, "summary.csv")
    if not os.path.isfile(summary):
        return None
    base = slug_override or slugify("spatial-" + os.path.basename(run_dir.rstrip("/")))
    d = os.path.join(RESULTS_ROOT, base)
    os.makedirs(d, exist_ok=True)
    summary_use = summary
    species_use = os.path.join(run_dir, "species_series.csv")
    tmp_stats_dir = None
    try:
        snap_src = os.path.join(run_dir, "snapshots.csv")
        if os.path.isfile(snap_src):
            if _series_has_nonfinite(summary) and os.path.isfile(species_use):
                tmp_stats_dir = tempfile.mkdtemp(prefix="bcellapp-spatial-stats-")
                out_sum = os.path.join(tmp_stats_dir, "summary.csv")
                out_sp = os.path.join(tmp_stats_dir, "species_series.csv")
                recompute_spatial_stats_from_snapshots(snap_src, summary, species_use, out_sum, out_sp)
                summary_use = out_sum
                species_use = out_sp
            if os.path.isfile(species_use):
                out_sum2 = os.path.join(tmp_stats_dir, "summary-t0.csv") if tmp_stats_dir else None
                out_sp2 = os.path.join(tmp_stats_dir, "species-t0.csv") if tmp_stats_dir else None
                if out_sum2 is None:
                    # check cheaply whether t0 already exists; only create temp if missing
                    with open(summary_use, newline="") as _f:
                        _rd = csv.DictReader(_f)
                        _peek = next(_rd, None)
                        _has0 = False
                        for _row in ([_peek] if _peek else []):
                            try:
                                _has0 = abs(float(_row.get("time_h", ""))) < 1e-9
                            except (TypeError, ValueError):
                                pass
                    if not _has0:
                        tmp_stats_dir = tempfile.mkdtemp(prefix="bcellapp-spatial-stats-")
                        out_sum2 = os.path.join(tmp_stats_dir, "summary-t0.csv")
                        out_sp2 = os.path.join(tmp_stats_dir, "species-t0.csv")
                if out_sum2 is not None:
                    if ensure_spatial_t0_from_snapshots(snap_src, summary_use, species_use, out_sum2, out_sp2):
                        summary_use = out_sum2
                        species_use = out_sp2
    except Exception:
        summary_use = summary
        species_use = os.path.join(run_dir, "species_series.csv")
    try:
        shutil.copy(summary_use, os.path.join(d, "series.csv"))
        shutil.copy(summary_use, os.path.join(d, "summary.csv"))
        for name in ["species_series.csv", "events.csv", "config.txt", "timing.txt", "signals.csv", "template.csv"]:
            if name == "species_series.csv" and os.path.isfile(species_use):
                shutil.copy(species_use, os.path.join(d, name))
                continue
            src = os.path.join(run_dir, name)
            if os.path.isfile(src):
                shutil.copy(src, os.path.join(d, name))
    finally:
        if tmp_stats_dir:
            shutil.rmtree(tmp_stats_dir, ignore_errors=True)
    has_snap = os.path.isfile(os.path.join(run_dir, "snapshots.csv"))
    snap_stride = 1
    snap_cap_mb = normalize_snapshot_cap_mb((meta_extra or {}).get("snapshot_cap_mb"))
    if has_snap:
        snap_stride = _stride_copy_snapshots(os.path.join(run_dir, "snapshots.csv"),
                                             os.path.join(d, "snapshots.csv"), cap_mb=snap_cap_mb)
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
        "has_snapshots": has_snap, "snapshot_stride": snap_stride, "snapshot_cap_mb": snap_cap_mb,
        "series_vars": _series_vars(summary),
        "created": _mtime_iso(run_dir),
        "replicates": 1,
    }
    try:
        if cfg.get("seed") is not None:
            meta["seed"] = int(float(cfg.get("seed")))
            meta["replicate_seeds"] = [meta["seed"]]
    except (TypeError, ValueError):
        pass
    if meta_extra:
        meta.update(meta_extra)
    _write_metadata(base, meta)
    return base



# ---------------------------------------------------------------- replicate aggregation helpers
def _fnum(v):
    if v is None:
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _fmt_num(v):
    if v is None:
        return "NaN"
    if not math.isfinite(v):
        return "NaN"
    return repr(float(v))


def _read_table(path):
    if not os.path.isfile(path):
        return [], []
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    if not rows:
        return [], []
    return [str(c or "").strip() for c in rows[0]], rows[1:]


def _time_col_index(header):
    for nm in ("time_h", "time", "t_h", "t"):
        if nm in header:
            return header.index(nm)
    return 0


def _table_by_time(header, rows):
    ti = _time_col_index(header)
    out = {}
    order = []
    for row in rows:
        if len(row) <= ti:
            continue
        tv = _fnum(row[ti])
        if tv is None:
            continue
        key = round(tv, 8)
        if key not in out:
            order.append(key)
        out[key] = row
    return out, order, ti


def _sample_sd(vals):
    v = [x for x in vals if x is not None and math.isfinite(x)]
    if len(v) < 2:
        return None
    m = sum(v) / len(v)
    return math.sqrt(sum((x - m) ** 2 for x in v) / (len(v) - 1))


def _copy_bulk_core_files(src, dest):
    os.makedirs(dest, exist_ok=True)
    for name in ("series.csv", "species_series.csv", "steady_cells.csv", "events.csv", "config.json", "timing.txt", "cell_markers.csv"):
        sp = os.path.join(src, name)
        if os.path.isfile(sp):
            shutil.copy(sp, os.path.join(dest, name))


def _aggregate_named_csv(rep_dirs, filename, out_path, count_source="series.csv", count_col="n_tumour"):
    """Aggregate a wide time-series CSV across replicate dirs.

    Population columns become the mean across replicates and gain a companion
    ``rep_sd_<column>`` column (sample SD across replicate values, n-1).
    Existing per-cell ``sd_<X>`` columns paired with ``mean_X`` are pooled within
    replicates (weighted by cell counts when n_tumour is available), while the
    spread of replicate means is written as ``rep_sd_mean_<X>``.
    """
    tables = []
    for rd in rep_dirs:
        h, rows = _read_table(os.path.join(rd, filename))
        if not h:
            continue
        by_time, order, ti = _table_by_time(h, rows)
        counts = {}
        if count_source and count_source != filename or count_col in h:
            ch, crows = _read_table(os.path.join(rd, count_source if count_source else filename))
            if ch and count_col in ch:
                cby, _order, cti = _table_by_time(ch, crows)
                ci = ch.index(count_col)
                for k, row in cby.items():
                    if ci < len(row):
                        nv = _fnum(row[ci])
                        if nv is not None:
                            counts[k] = nv
        tables.append({"header": h, "by_time": by_time, "order": order, "counts": counts, "ti": ti})
    if not tables:
        return False
    R = len(tables)
    base_header = tables[0]["header"]
    ti = tables[0]["ti"]
    all_times = []
    seen = set()
    for t in tables:
        for k in t["order"]:
            if k not in seen:
                seen.add(k)
                all_times.append(k)
    all_times.sort()
    # Which columns occur in at least one replicate header, in stable order.
    cols = []
    for t in tables:
        for c in t["header"]:
            if c not in cols:
                cols.append(c)
    time_name = base_header[ti] if ti < len(base_header) else "time_h"
    regular_cols = [c for c in cols if c != time_name]
    out_cols = [time_name]
    for c in regular_cols:
        if c.startswith("sd_"):
            continue
        out_cols.append(c)
        if R > 1:
            out_cols.append("rep_sd_" + c)
    for c in regular_cols:
        if c.startswith("sd_"):
            out_cols.append(c)

    def col_idx_map(t):
        return {c: i for i, c in enumerate(t["header"])}

    maps = [col_idx_map(t) for t in tables]
    out_rows = []
    for key in all_times:
        row_out = []
        # values for regular columns
        row_vals = {}
        for c in regular_cols:
            if c.startswith("sd_"):
                continue
            vals = []
            for t, m in zip(tables, maps):
                row = t["by_time"].get(key)
                if row is None or c not in m:
                    continue
                idx = m[c]
                if idx < len(row):
                    vals.append(_fnum(row[idx]))
            finite = [v for v in vals if v is not None]
            mean_v = (sum(finite) / len(finite)) if finite else None
            row_vals[c] = mean_v
            row_out.append(_fmt_num(mean_v))
            if R > 1:
                vals_all = [row_vals.get(c)] if False else None
                # all replicate finite values for this column at this time
                rep_vals = []
                for t, m in zip(tables, maps):
                    row = t["by_time"].get(key)
                    if row is None or c not in m:
                        continue
                    idx = m[c]
                    if idx < len(row):
                        v = _fnum(row[idx])
                        if v is not None:
                            rep_vals.append(v)
                row_out.append(_fmt_num(_sample_sd(rep_vals)))
        for c in regular_cols:
            if not c.startswith("sd_"):
                continue
            base = c[3:]
            mean_col = "mean_" + base
            # pooled within-replicate cell SD
            var_sum = 0.0
            df_sum = 0.0
            for t, m in zip(tables, maps):
                row = t["by_time"].get(key)
                if row is None or c not in m:
                    continue
                idx = m[c]
                sdv = _fnum(row[idx]) if idx < len(row) else None
                if sdv is None:
                    continue
                nv = t["counts"].get(key)
                if nv is not None and nv > 1:
                    df = nv - 1.0
                else:
                    df = 1.0
                var_sum += df * (sdv * sdv)
                df_sum += df
            pooled_sd = math.sqrt(var_sum / df_sum) if df_sum > 0 else None
            # if paired mean is missing, fall back to pooled SD still meaningful
            _ = mean_col
            row_out.append(_fmt_num(pooled_sd))
        out_rows.append([_fmt_num(key)] + row_out)
    with open(out_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(out_cols)
        w.writerows(out_rows)
    return True


def _replicates_from_meta(meta_extra, outdir=None, rep_outdirs=None):
    reps = 1
    try:
        reps = max(1, int((meta_extra or {}).get("replicates", 1) or 1))
    except (TypeError, ValueError):
        reps = 1
    seeds = []
    if meta_extra and isinstance(meta_extra.get("replicate_seeds"), list):
        for x in meta_extra["replicate_seeds"]:
            try:
                seeds.append(int(x))
            except (TypeError, ValueError):
                pass
    if not seeds:
        s0 = (meta_extra or {}).get("seed")
        if s0 is not None:
            try:
                seeds = [int(s0) + i for i in range(reps)]
            except (TypeError, ValueError):
                seeds = []
    if not seeds and outdir and os.path.isfile(os.path.join(outdir, "config.json")):
        try:
            cfg = json.load(open(os.path.join(outdir, "config.json")))
            if cfg.get("seed") is not None:
                s0 = int(cfg.get("seed"))
                seeds = [s0 + i for i in range(reps)]
        except Exception:
            seeds = []
    return reps, seeds


def _bulk_meta(meta_extra, slug, source, series_path, reps, seeds):
    series_vars = _series_vars(series_path)
    meta = {
        "title": meta_extra.get("title", slug), "kind": "bulk",
        "condition": meta_extra.get("condition", ""), "treatment": meta_extra.get("treatment", "none"),
        "treatment_start_h": meta_extra.get("treatment_start_h", 0.0),
        "divCV": meta_extra.get("divCV"), "n_founders": meta_extra.get("n_founders"),
        "duration_h": meta_extra.get("duration_h"), "source": source,
        "screened": meta_extra.get("screened", True), "has_snapshots": False,
        "series_vars": series_vars, "created": _mtime_iso(source) if source and os.path.exists(source) else time.strftime("%Y-%m-%dT%H:%M:%S"),
        "replicates": int(reps or 1),
    }
    if seeds:
        meta["seed"] = int(seeds[0])
        meta["replicate_seeds"] = [int(x) for x in seeds]
    if meta_extra:
        meta.update({k: v for k, v in meta_extra.items() if k not in ("kind", "source", "created", "series_vars", "has_snapshots", "screened", "replicates", "seed", "replicate_seeds")})
        meta["kind"] = "bulk"
        meta["source"] = source
        meta["screened"] = meta_extra.get("screened", True)
        meta["replicates"] = int(reps or 1)
    return meta


def _merge_steady_cells(rep_dirs, out_path):
    """Combine per-replicate steady_cells.csv files with replicate numbering."""
    tables = []
    species_cols = []
    for idx, rd in enumerate(rep_dirs):
        p = os.path.join(rd, "steady_cells.csv")
        if not os.path.isfile(p):
            continue
        with open(p, newline="", encoding="utf-8-sig") as f:
            r = csv.DictReader(f)
            fields = list(r.fieldnames or [])
            rows = list(r)
        scols = [c for c in fields if c not in ("cell", "id", "founder", "replicate", "rep", "time_h", "time")]
        for c in scols:
            if c not in species_cols:
                species_cols.append(c)
        tables.append((idx + 1, rows))
    if not tables or not species_cols:
        return False
    with open(out_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["cell", "replicate", "founder"] + species_cols)
        for rep, rows in tables:
            for i, row in enumerate(rows):
                cell = row.get("cell") or row.get("id") or str(i + 1)
                founder = row.get("founder") or cell
                w.writerow([cell, rep, founder] + [row.get(c, "") for c in species_cols])
    return True


def import_bulk_replicate_outdirs(rep_outdirs, meta_extra, slug):
    """Import R bulk-job replicate output dirs into ONE result with nested replicates."""
    rep_outdirs = [p for p in rep_outdirs if os.path.isfile(os.path.join(p, "series.csv"))]
    if not rep_outdirs:
        return None
    reps, seeds = _replicates_from_meta(meta_extra, rep_outdirs=rep_outdirs)
    reps = max(reps, len(rep_outdirs))
    d = os.path.join(RESULTS_ROOT, slug)
    if os.path.isdir(d):
        shutil.rmtree(d)
    os.makedirs(os.path.join(d, "replicates"), exist_ok=True)
    rep_dirs = []
    for idx, src in enumerate(rep_outdirs):
        dest = os.path.join(d, "replicates", "rep-%d" % (idx + 1))
        _copy_bulk_core_files(src, dest)
        rep_dirs.append(dest)
    # primary (replicate 1) non-timeseries files at top level for lineage/cell markers/etc.
    for name in ("events.csv", "config.json", "timing.txt", "cell_markers.csv"):
        sp = os.path.join(rep_dirs[0], name)
        if os.path.isfile(sp):
            shutil.copy(sp, os.path.join(d, name))
    _aggregate_named_csv(rep_dirs, "series.csv", os.path.join(d, "series.csv"), count_source="series.csv", count_col="n_tumour")
    if any(os.path.isfile(os.path.join(rd, "species_series.csv")) for rd in rep_dirs):
        _aggregate_named_csv(rep_dirs, "species_series.csv", os.path.join(d, "species_series.csv"),
                             count_source="series.csv", count_col="n_tumour")
    if any(os.path.isfile(os.path.join(rd, "steady_cells.csv")) for rd in rep_dirs):
        _merge_steady_cells(rep_dirs, os.path.join(d, "steady_cells.csv"))
    source = os.path.dirname(rep_outdirs[0]) if len(rep_outdirs) > 1 else rep_outdirs[0]
    meta = _bulk_meta(meta_extra or {}, slug, source, os.path.join(d, "series.csv"), reps, seeds)
    meta["replicate_dirs"] = ["replicates/rep-%d" % (i + 1) for i in range(len(rep_outdirs))]
    meta["replicate_seeds"] = [int(x) for x in seeds] if seeds else []
    if seeds:
        meta["seed"] = int(seeds[0])
    _write_metadata(slug, meta)
    return slug


def _copy_spatial_core_files(src, dest):
    os.makedirs(dest, exist_ok=True)
    summary = os.path.join(src, "summary.csv")
    if not os.path.isfile(summary):
        summary = os.path.join(src, "series.csv")
    if os.path.isfile(summary):
        shutil.copy(summary, os.path.join(dest, "summary.csv"))
        shutil.copy(summary, os.path.join(dest, "series.csv"))
    for name in ("species_series.csv", "events.csv", "config.txt", "timing.txt", "signals.csv", "template.csv"):
        sp = os.path.join(src, name)
        if os.path.isfile(sp):
            shutil.copy(sp, os.path.join(dest, name))


def import_spatial_replicate_dirs(run_dirs, screened, slug_override=None, title=None, meta_extra=None):
    """Import R spatial replicate run dirs into ONE result with nested replicates."""
    run_dirs = [rd for rd in run_dirs if rd and os.path.isfile(os.path.join(rd, "summary.csv"))]
    if not run_dirs:
        return None
    meta_extra = meta_extra or {}
    reps, seeds = _replicates_from_meta(meta_extra, rep_outdirs=run_dirs)
    reps = max(reps, len(run_dirs))
    base = slug_override or slugify("spatial-" + os.path.basename(run_dirs[0].rstrip("/")))
    d = os.path.join(RESULTS_ROOT, base)
    if os.path.isdir(d):
        shutil.rmtree(d)
    os.makedirs(os.path.join(d, "replicates"), exist_ok=True)
    rep_dirs = []
    for idx, src in enumerate(run_dirs):
        dest = os.path.join(d, "replicates", "rep-%d" % (idx + 1))
        _copy_spatial_core_files(src, dest)
        rep_dirs.append(dest)
    first = run_dirs[0]
    for name in ("events.csv", "config.txt", "timing.txt", "signals.csv", "template.csv"):
        sp = os.path.join(first, name)
        if os.path.isfile(sp):
            shutil.copy(sp, os.path.join(d, name))
    has_snap = os.path.isfile(os.path.join(first, "snapshots.csv"))
    snap_stride = 1
    snap_cap_mb = normalize_snapshot_cap_mb(meta_extra.get("snapshot_cap_mb"))
    if has_snap:
        snap_stride = _stride_copy_snapshots(os.path.join(first, "snapshots.csv"), os.path.join(d, "snapshots.csv"), cap_mb=snap_cap_mb)
    _aggregate_named_csv(rep_dirs, "summary.csv", os.path.join(d, "series.csv"), count_source="summary.csv", count_col="n_tumour")
    shutil.copy(os.path.join(d, "series.csv"), os.path.join(d, "summary.csv"))
    if any(os.path.isfile(os.path.join(rd, "species_series.csv")) for rd in rep_dirs):
        _aggregate_named_csv(rep_dirs, "species_series.csv", os.path.join(d, "species_series.csv"),
                             count_source="summary.csv", count_col="n_tumour")
    tim = _parse_kv(os.path.join(first, "timing.txt"))
    cfg = _parse_config_txt(os.path.join(first, "config.txt"))
    runname = cfg.get("runname") or tim.get("runname") or os.path.basename(first.rstrip("/"))
    tmax = 0.0
    with open(os.path.join(d, "series.csv"), newline="") as f:
        for row in csv.DictReader(f):
            try:
                tmax = max(tmax, float(row.get("time_h") or 0))
            except (TypeError, ValueError):
                pass
    meta = {
        "title": title or meta_extra.get("title") or f"{runname} — spatial{' (screened)' if screened else ''}",
        "kind": "spatial",
        "condition": cfg.get("tlr_curve", ""),
        "treatment": tim.get("treatment") or cfg.get("treatment") or "none",
        "treatment_start_h": float(tim.get("treatment_start_h", cfg.get("treatment_start_h", 0) or 0)),
        "divCV": float(cfg.get("divCV", 0.072)),
        "n_founders": int(float(cfg.get("n_tumour", 0) or 0)) or None,
        "duration_h": float(cfg.get("duration_h", tmax)),
        "source": os.path.dirname(first) if len(run_dirs) > 1 else first,
        "screened": bool(screened),
        "has_snapshots": has_snap, "snapshot_stride": snap_stride, "snapshot_cap_mb": snap_cap_mb,
        "series_vars": _series_vars(os.path.join(d, "series.csv")),
        "created": _mtime_iso(first),
        "replicates": int(reps),
        "replicate_dirs": ["replicates/rep-%d" % (i + 1) for i in range(len(run_dirs))],
    }
    if seeds:
        meta["seed"] = int(seeds[0])
        meta["replicate_seeds"] = [int(x) for x in seeds]
    for k, v in meta_extra.items():
        if k not in ("kind", "source", "created", "series_vars", "has_snapshots", "screened", "replicates", "seed", "replicate_seeds"):
            meta[k] = v
    _write_metadata(base, meta)
    return base


def import_bulk_outdir(outdir, meta_extra, slug):
    """App bulk-job output dir (already has series.csv) -> registry entry."""
    series = os.path.join(outdir, "series.csv")
    if not os.path.isfile(series):
        return None
    d = os.path.join(RESULTS_ROOT, slug)
    os.makedirs(d, exist_ok=True)
    _copy_bulk_core_files(outdir, d)
    reps, seeds = _replicates_from_meta(meta_extra or {}, outdir=outdir)
    meta = _bulk_meta(meta_extra or {}, slug, outdir, series, reps, seeds)
    _write_metadata(slug, meta)
    return slug



RESULTS_IO_LOCK = threading.RLock()


def build_index():
    with RESULTS_IO_LOCK:
        return _build_index_locked()


def _build_index_locked():
    entries = []
    if os.path.isdir(RESULTS_ROOT):
        for slug in sorted(os.listdir(RESULTS_ROOT)):
            mp = os.path.join(RESULTS_ROOT, slug, "metadata.json")
            if os.path.isfile(mp):
                try:
                    with open(mp, encoding="utf-8") as f:
                        ent = json.load(f)
                    if "replicates" not in ent or ent.get("replicates") in (None, ""):
                        ent["replicates"] = 1
                    entries.append(ent)
                except Exception:
                    pass
    entries.sort(key=lambda e: e.get("created", ""), reverse=True)
    os.makedirs(RESULTS_ROOT, exist_ok=True)
    idx = os.path.join(RESULTS_ROOT, "results_index.json")
    fd, tmp = tempfile.mkstemp(prefix=".results-index-", dir=RESULTS_ROOT)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(entries, f, indent=1)
        os.replace(tmp, idx)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return entries


def _dirs(pat_root, pattern="*"):
    import glob
    return sorted([p for p in glob.glob(os.path.join(pat_root, pattern))
                   if os.path.isdir(p) and not p.endswith("_log.jl")],
                  key=os.path.getmtime)


def main():
    total = 0
    # --- Bulk sheet runs ---
    for rd in _dirs(BULK_FINAL_DIR):
        name = os.path.basename(rd)
        divcv = "0.072" if "divcv072" in name else "0"
        n = len(import_bulk_sheet_run(rd, f"packaged-{name.split('_')[0].lower()}", divcv, False))
        print(f"bulk packaged {name}: {n} conditions"); total += n
    for rd in _dirs(BULK_SHEET13_DIR, "Overexpression_and_NIK*"):
        n = len(import_bulk_sheet_run(rd, "sheet13", "0", False))
        print(f"bulk sheet13 {os.path.basename(rd)}: {n}"); total += n
    # Promoted screened sheet: supervisor order is div072 first, then div0.
    scr_dirs = _dirs(BULK_SCREENED_DIR, "Overexpression_and_NIK*")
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
    for rd in _dirs(SPATIAL_OUT_DIR):
        slug = import_spatial_run_dir(rd, screened=False)
        if slug:
            print(f"spatial {slug}"); total += 1
    for rd in _dirs(SPATIAL_SCREENED_DIR):
        slug = import_spatial_run_dir(rd, screened=True)
        if slug:
            print(f"spatial(screened) {slug}"); total += 1
    idx = build_index()
    print(f"DONE imported/updated {total} entries; index entries={len(idx)}")


if __name__ == "__main__":
    main()
