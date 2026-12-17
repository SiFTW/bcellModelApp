"""Cell-cycle analysis for spatial (agent-based) results.

Stdlib-only backend module.  Reads data/results/<slug>/snapshots.csv and events.csv,
reconstructs single-cell trajectories, and applies the phase-transition rules from
Get_CC_transitions in norrisEtAl/CellCycle_WTvsMycOE.ipynb:

  * G1/S : Cdh1 reaches 95% of its maximum, then first drops below 50% of the maximum
  * S/G2 : after G1/S, first sample above 97.5% of the post-G1/S cycA maximum
  * G2/M : after S/G2, the cycB maximum (first occurrence)
  * M    : the end of the trajectory (division/observation end)

All returned transition times are in hours relative to the start of that cell's cycle
(birth), and phases are durations in hours.  Cells that did not complete a cycle by the
end of observation are estimated with population median phase durations (two-pass:
complete cells first, then incomplete cells).  Complete cells are those that divided and
had all transitions extracted from their snapshot trajectory.
"""

import csv
import json
import math
import os
import tempfile
import threading

CYCLE_MARKERS = ("Cdh1", "cycA", "cycB", "cycE", "Mass")

# Parsed base-analysis cache: results can be re-filtered by many regions/time windows
# without re-reading the large snapshots.csv each time.
_BASE_CACHE = {}
_BASE_CACHE_LOCK = threading.Lock()
_BASE_CACHE_MAX = 4
PHASES = ("G1", "S", "G2", "M")

# Last-resort reference medians (hours) from the WT trajectory in the Norris notebook
# (G1S=309, SG2=592, G2M=688, M=730 minutes).  Used only when no complete cells exist.
FALLBACK_MEDIANS_H = {
    "G1": 309.0 / 60.0,
    "S": (592.0 - 309.0) / 60.0,
    "G2": (688.0 - 592.0) / 60.0,
    "M": (730.0 - 688.0) / 60.0,
}

_EPS = 1e-9


# ------------------------------------------------------------------ small utilities
def _finite_float(value):
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        x = float(value)
    else:
        s = str(value).strip()
        if not s:
            return None
        try:
            x = float(s)
        except (TypeError, ValueError):
            return None
    if not math.isfinite(x):
        return None
    return x


def _to_int(value, default=None):
    x = _finite_float(value)
    if x is None:
        return default
    try:
        return int(round(x))
    except (ValueError, OverflowError):
        return default


def _median(values):
    if not values:
        return None
    s = sorted(values)
    n = len(s)
    m = n // 2
    if n % 2:
        return float(s[m])
    return 0.5 * (float(s[m - 1]) + float(s[m]))


def _percentile(sorted_vals, q):
    """Linear-interpolated percentile (numpy/type-7 style) on a sorted list."""
    n = len(sorted_vals)
    if n == 0:
        return None
    if n == 1:
        return float(sorted_vals[0])
    pos = (n - 1) * q
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(sorted_vals[lo])
    frac = pos - lo
    return float(sorted_vals[lo]) * (1.0 - frac) + float(sorted_vals[hi]) * frac


def _stats(values):
    vals = [float(v) for v in values if v is not None and math.isfinite(float(v))]
    n = len(vals)
    if n == 0:
        return {
            "n": 0,
            "mean": None,
            "median": None,
            "q1": None,
            "q3": None,
            "min": None,
            "max": None,
            "sd": None,
        }
    s = sorted(vals)
    mean = sum(s) / n
    if n > 1:
        sd = math.sqrt(sum((v - mean) ** 2 for v in s) / (n - 1))
    else:
        sd = 0.0
    return {
        "n": n,
        "mean": mean,
        "median": _percentile(s, 0.5),
        "q1": _percentile(s, 0.25),
        "q3": _percentile(s, 0.75),
        "min": s[0],
        "max": s[-1],
        "sd": sd,
    }


def _read_csv_rows(path):
    """Return (header, rows) with a BOM/whitespace cleaned header."""
    with open(path, newline="", encoding="utf-8-sig") as f:
        reader = csv.reader(f)
        header = next(reader, [])
        header = [str(h).strip().lstrip("\ufeff") for h in header]
        rows = list(reader)
    return header, rows


def _cell_value(row, idx):
    if idx is None or idx < 0 or idx >= len(row):
        return ""
    return row[idx]


# ------------------------------------------------------------------ Get_CC_transitions
def _marker_points(times_h, values):
    pts = []
    for t, v in zip(times_h, values):
        x = _finite_float(v)
        if t is not None and x is not None:
            pts.append((t, x))
    pts.sort(key=lambda p: p[0])
    return pts


def _detect_g1s(cdh1_pts):
    if len(cdh1_pts) < 2:
        return None
    max_val = max(v for _, v in cdh1_pts)
    if max_val <= 0:
        return None
    threshold_95 = 0.95 * max_val
    idx95 = None
    for i, (_, v) in enumerate(cdh1_pts):
        if v > threshold_95:
            idx95 = i
            break
    if idx95 is None:
        return None
    half = 0.5 * max_val
    for i in range(idx95, len(cdh1_pts)):
        if cdh1_pts[i][1] < half:
            return cdh1_pts[i][0]
    return None


def _detect_sg2(cyca_pts, g1s_t, allow_last_peak=True):
    if g1s_t is None:
        return None
    after = [(t, v) for t, v in cyca_pts if t > g1s_t + _EPS]
    if not after:
        return None
    max_val = max(v for _, v in after)
    if max_val <= 0:
        return None
    idx_max = 0
    for i, (_, v) in enumerate(after):
        if v == max_val:
            idx_max = i
            break
    if not allow_last_peak and idx_max == len(after) - 1:
        # cycA still rising at the end of an incomplete track: peak/S/G2 not observed yet.
        return None
    threshold = 0.975 * max_val
    for t, v in after:
        if v > threshold:
            return t
    return None


def _detect_g2m(cycb_pts, sg2_t, allow_last_peak=True):
    if sg2_t is None:
        return None
    after = [(t, v) for t, v in cycb_pts if t > sg2_t + _EPS]
    if not after:
        return None
    max_val = max(v for _, v in after)
    if max_val <= 0:
        return None
    idx_max = 0
    for i, (_, v) in enumerate(after):
        if v == max_val:
            idx_max = i
            break
    if not allow_last_peak and idx_max == len(after) - 1:
        # cycB still rising at the end of an incomplete track: M not reached yet.
        return None
    return after[idx_max][0]


def _phases_from_transitions(tr):
    def diff(a, b):
        if a is None or b is None:
            return None
        return b - a

    return {
        "G1": tr.get("G1S_t"),
        "S": diff(tr.get("G1S_t"), tr.get("SG2_t")),
        "G2": diff(tr.get("SG2_t"), tr.get("G2M_t")),
        "M": diff(tr.get("G2M_t"), tr.get("M_t")),
    }


def get_cc_transitions(times, series, time_unit="hours", origin=None, allow_last_peak=True):
    """Apply Get_CC_transitions to one trajectory.

    Parameters
    ----------
    times : sequence of numbers
        Sample timestamps.  Units controlled by ``time_unit`` ("min"/"minutes",
        "s"/"seconds", or "hours" default).
    series : mapping
        Mapping marker name -> sequence of values (Cdh1, cycA, cycB, cycE, Mass).
        Missing/short sequences are tolerated.
    time_unit : str
        "min", "hours" (default), "s".
    origin : number or None
        Cycle start time in the same units as ``times``.  If None, the first timestamp is
        used (matching the notebook's SS_zero of the sliced trajectory).  Pass the cell's
        birth time explicitly when snapshots do not start exactly at birth.
    allow_last_peak : bool
        For complete (divided) trajectories the cycA/cycB peak can be at the final sample.
        For incomplete tracks set False so a marker still rising at the end is not mistaken
        for an observed peak/transition.

    Returns
    -------
    dict with cumulative transition hours relative to ``origin``:
    ``G1S_t``, ``SG2_t``, ``G2M_t``, ``M_t`` (any may be None) and ``phases``
    (durations G1/S/G2/M) plus ``observed_peaks`` booleans.
    """
    unit = str(time_unit or "hours").strip().lower()
    if unit in ("min", "mins", "minute", "minutes"):
        scale = 1.0 / 60.0
    elif unit in ("s", "sec", "secs", "second", "seconds"):
        scale = 1.0 / 3600.0
    else:
        scale = 1.0

    raw_times = []
    for t in times or []:
        x = _finite_float(t)
        if x is not None:
            raw_times.append(x * scale)
    if not raw_times:
        return {
            "G1S_t": None,
            "SG2_t": None,
            "G2M_t": None,
            "M_t": None,
            "phases": {p: None for p in PHASES},
            "observed_peaks": {"cycA": False, "cycB": False},
        }
    # Keep time/value alignment: this public helper expects parallel sequences.
    aligned = []
    for i, t in enumerate(times):
        x = _finite_float(t)
        if x is None:
            continue
        aligned.append((x * scale, i))
    aligned.sort(key=lambda p: p[0])
    times_h = [p[0] for p in aligned]

    if origin is None:
        origin_h = times_h[0]
    else:
        o = _finite_float(origin)
        origin_h = (o * scale) if o is not None else times_h[0]

    def marker_series(name):
        seq = series.get(name) if isinstance(series, dict) else None
        if seq is None:
            return []
        vals = list(seq)
        pts = []
        for t_h, idx in aligned:
            if idx < len(vals):
                v = _finite_float(vals[idx])
                if v is not None:
                    pts.append((t_h - origin_h, v))
        pts.sort(key=lambda p: p[0])
        return pts

    cdh1_pts = marker_series("Cdh1")
    cyca_pts = marker_series("cycA")
    cycb_pts = marker_series("cycB")

    g1s = _detect_g1s(cdh1_pts)
    if g1s is not None and g1s < 0:
        g1s = None
    sg2 = _detect_sg2(cyca_pts, g1s, allow_last_peak=allow_last_peak) if g1s is not None else None
    if sg2 is not None and not (g1s < sg2):
        sg2 = None
    g2m = _detect_g2m(cycb_pts, sg2, allow_last_peak=allow_last_peak) if sg2 is not None else None
    if g2m is not None and not (sg2 < g2m):
        g2m = None
    m_t = times_h[-1] - origin_h

    # peak observed flags (useful for callers/tests)
    def peak_observed(pts, since):
        if since is None:
            return False
        after = [(t, v) for t, v in pts if t > since + _EPS]
        if not after:
            return False
        mv = max(v for _, v in after)
        if mv <= 0:
            return False
        idx = max(i for i, (_, v) in enumerate(after) if v == mv)
        return idx < len(after) - 1

    transitions = {
        "G1S_t": g1s,
        "SG2_t": sg2,
        "G2M_t": g2m,
        "M_t": m_t,
    }
    return {
        "G1S_t": g1s,
        "SG2_t": sg2,
        "G2M_t": g2m,
        "M_t": m_t,
        "phases": _phases_from_transitions(transitions),
        "observed_peaks": {
            "cycA": peak_observed(cyca_pts, g1s),
            "cycB": peak_observed(cycb_pts, sg2),
        },
    }


# ------------------------------------------------------------------ snapshot/event parsing
def _empty_result(reason, slug, columns_present=None, missing=None):
    return {
        "available": False,
        "reason": reason,
        "slug": slug,
        "duration_h": None,
        "cells": [],
        "singles": [],
        "summary": {
            "G1": _stats([]),
            "S": _stats([]),
            "G2": _stats([]),
            "M": _stats([]),
            "total": _stats([]),
            "n_complete": 0,
            "n_cells": 0,
            "n_estimated": 0,
            "by_founder": {},
        },
        "frames": [],
        "heatmap_cells": [],
        "columns_present": columns_present or [],
        "missing_columns": missing or [],
        "warnings": [],
    }


def _load_snapshots(snap_path):
    header, rows = _read_csv_rows(snap_path)
    hidx = {name: i for i, name in enumerate(header)}
    base_required = ("time_h", "id", "type")
    missing_base = [c for c in base_required if c not in hidx]
    missing_markers = [c for c in CYCLE_MARKERS if c not in hidx]
    if missing_base:
        return {
            "ok": False,
            "reason": "snapshots.csv is missing required base columns: " + ", ".join(missing_base),
            "columns_present": header,
            "missing_columns": missing_base + missing_markers,
        }
    if missing_markers:
        return {
            "ok": False,
            "reason": (
                "snapshots.csv is missing required cell-cycle marker columns: "
                + ", ".join(missing_markers)
                + " (old spatial results do not store cell-cycle markers; rerun with the updated spatial model)"
            ),
            "columns_present": header,
            "missing_columns": missing_markers,
        }

    i_time = hidx["time_h"]
    i_id = hidx["id"]
    i_type = hidx["type"]
    i_step = hidx.get("step")
    i_founder = hidx.get("founder")
    i_gen = hidx.get("gen")
    i_parent = hidx.get("parent")
    i_x = hidx.get("x")
    i_y = hidx.get("y")
    i_z = hidx.get("z")
    marker_idx = {m: hidx[m] for m in CYCLE_MARKERS}

    snapshots_by_id = {}
    positions_by_id = {}
    id_info = {}
    cells_by_time = {}
    step_by_time = {}
    any_marker_value = False
    n_tumour_rows = 0

    for row in rows:
        typ = str(_cell_value(row, i_type)).strip().lower()
        if "tumour" not in typ and "tumor" not in typ:
            continue
        t = _finite_float(_cell_value(row, i_time))
        cid = _to_int(_cell_value(row, i_id))
        if t is None or cid is None:
            continue
        n_tumour_rows += 1
        markers = {}
        for m, idx in marker_idx.items():
            v = _finite_float(_cell_value(row, idx))
            markers[m] = v
            if v is not None:
                any_marker_value = True
        snapshots_by_id.setdefault(cid, []).append((t, markers))
        if i_x is not None and i_y is not None:
            px = _finite_float(_cell_value(row, i_x))
            py = _finite_float(_cell_value(row, i_y))
            pz = _finite_float(_cell_value(row, i_z)) if i_z is not None else 0.0
            if px is not None and py is not None:
                positions_by_id.setdefault(cid, {})[t] = [px, py, pz if pz is not None else 0.0]
        if cid not in cells_by_time.setdefault(t, []):
            cells_by_time[t].append(cid)
        step_val = None
        if i_step is not None:
            raw_step = _cell_value(row, i_step)
            step_val = _to_int(raw_step)
            if step_val is None:
                step_val = _finite_float(raw_step)
        if t not in step_by_time:
            step_by_time[t] = step_val
        if cid not in id_info:
            id_info[cid] = {
                "founder": _to_int(_cell_value(row, i_founder), 0) or 0,
                "gen": _to_int(_cell_value(row, i_gen), 1) or 1,
                "parent": _to_int(_cell_value(row, i_parent), 0) or 0,
            }

    if n_tumour_rows == 0:
        return {
            "ok": False,
            "reason": "snapshots.csv contains no tumour rows",
            "columns_present": header,
            "missing_columns": [],
        }
    if not any_marker_value:
        return {
            "ok": False,
            "reason": (
                "snapshots.csv cell-cycle marker columns contain no numeric values: "
                + ", ".join(CYCLE_MARKERS)
            ),
            "columns_present": header,
            "missing_columns": [],
        }

    # Normalise trajectories: sorted unique times, last duplicate wins.
    clean_snapshots = {}
    for cid, entries in snapshots_by_id.items():
        by_t = {}
        for t, markers in entries:
            by_t[t] = markers
        clean_snapshots[cid] = sorted(by_t.items(), key=lambda p: p[0])

    return {
        "ok": True,
        "columns_present": header,
        "snapshots_by_id": clean_snapshots,
        "positions_by_id": positions_by_id,
        "id_info": id_info,
        "cells_by_time": cells_by_time,
        "step_by_time": step_by_time,
    }


def _load_events(ev_path):
    events = {}
    if not os.path.isfile(ev_path):
        return events, False
    header, rows = _read_csv_rows(ev_path)
    hidx = {name: i for i, name in enumerate(header)}
    i_time = hidx.get("time_h")
    i_id = hidx.get("id")
    i_parent = hidx.get("parent")
    i_event = hidx.get("event")
    i_cause = hidx.get("cause")
    i_gen = hidx.get("gen")
    i_founder = hidx.get("founder")
    if i_id is None or i_event is None:
        return events, True

    for row in rows:
        cid = _to_int(_cell_value(row, i_id))
        if cid is None:
            continue
        e = events.setdefault(cid, {})
        p = _to_int(_cell_value(row, i_parent))
        if p is not None:
            e["parent"] = p
        g = _to_int(_cell_value(row, i_gen))
        if g is not None:
            e["gen"] = g
        f = _to_int(_cell_value(row, i_founder))
        if f is not None:
            e["founder"] = f
        t = _finite_float(_cell_value(row, i_time))
        if t is None:
            continue
        ev = str(_cell_value(row, i_event)).strip().lower()
        cause = str(_cell_value(row, i_cause)).strip()
        if ev == "division" or ev == "div" or "division" in ev or ev == "divide":
            if e.get("div") is None or t < e["div"]:
                e["div"] = t
        elif ev == "death" or "death" in ev or ev in ("die", "died", "apoptosis", "mito"):
            if e.get("death") is None or t < e["death"]:
                e["death"] = t
                if cause:
                    e["cause"] = cause
                elif "cause" not in e:
                    e["cause"] = "unknown"
    return events, True


# ------------------------------------------------------------------ transition helpers
def _relative_marker_points(traj, birth_h, marker):
    pts = []
    for t_abs, markers in traj:
        v = markers.get(marker)
        if v is not None:
            pts.append((t_abs - birth_h, v))
    pts.sort(key=lambda p: p[0])
    return pts


def _detect_cell_transitions(traj, birth_h, end_rel, allow_last_peak):
    cdh1_pts = _relative_marker_points(traj, birth_h, "Cdh1")
    cyca_pts = _relative_marker_points(traj, birth_h, "cycA")
    cycb_pts = _relative_marker_points(traj, birth_h, "cycB")

    g1s = _detect_g1s(cdh1_pts)
    if g1s is not None and not (0.0 <= g1s <= end_rel + _EPS):
        g1s = None
    sg2 = None
    if g1s is not None:
        sg2 = _detect_sg2(cyca_pts, g1s, allow_last_peak=allow_last_peak)
        if sg2 is not None and not (g1s < sg2 <= end_rel + _EPS):
            sg2 = None
    g2m = None
    if sg2 is not None:
        g2m = _detect_g2m(cycb_pts, sg2, allow_last_peak=allow_last_peak)
        if g2m is not None and not (sg2 < g2m <= end_rel + _EPS):
            g2m = None
    return {"G1S_t": g1s, "SG2_t": sg2, "G2M_t": g2m}


def _complete_phases(det, end_rel):
    g1s = det.get("G1S_t")
    sg2 = det.get("SG2_t")
    g2m = det.get("G2M_t")
    if g1s is None or sg2 is None or g2m is None:
        return None
    if not (0.0 < g1s < sg2 < g2m < end_rel - _EPS):
        return None
    return {
        "G1": g1s,
        "S": sg2 - g1s,
        "G2": g2m - sg2,
        "M": end_rel - g2m,
    }


def _finalize_incomplete(det, divided, end_rel, medians):
    g1s = det.get("G1S_t")
    sg2 = det.get("SG2_t")
    g2m = det.get("G2M_t")
    est = []

    # G1
    if g1s is not None and g1s > _EPS:
        G1 = g1s
        G1S_t = g1s
    else:
        G1 = medians["G1"]
        G1S_t = G1
        est.append("G1")

    # S
    if sg2 is not None and g1s is not None and g1s > _EPS and sg2 > G1S_t + _EPS:
        S = sg2 - g1s
        SG2_t = sg2
    else:
        S = medians["S"]
        SG2_t = G1S_t + S
        est.append("S")

    # G2
    if g2m is not None and sg2 is not None and g1s is not None and g1s > _EPS and g2m > SG2_t + _EPS:
        G2 = g2m - sg2
        G2M_t = g2m
    else:
        G2 = medians["G2"]
        G2M_t = SG2_t + G2
        est.append("G2")

    # M: only a divided cell with an observed G2/M boundary can have an observed M span.
    if (
        divided
        and g2m is not None
        and g1s is not None
        and sg2 is not None
        and g1s > _EPS
        and g2m > SG2_t + _EPS
        and end_rel > g2m + _EPS
        and "G2" not in est
    ):
        M = end_rel - g2m
        M_t = end_rel
    else:
        M = medians["M"]
        M_t = G2M_t + M
        est.append("M")

    phases = {"G1": G1, "S": S, "G2": G2, "M": M}
    transitions = {
        "G1S_t": G1S_t,
        "SG2_t": SG2_t,
        "G2M_t": G2M_t,
        "M_t": M_t,
    }
    return phases, transitions, est


# ------------------------------------------------------------------ region/timeframe helpers
def _point_in_shape(shape, nx, ny):
    """Test a point in normalized (0..1) shape coordinates."""
    if not isinstance(shape, dict):
        return False
    typ = shape.get("type")
    if typ == "circle":
        cx = _finite_float(shape.get("cx"))
        cy = _finite_float(shape.get("cy"))
        rx = _finite_float(shape.get("rx")) or _finite_float(shape.get("r"))
        ry = _finite_float(shape.get("ry")) or rx
        if None in (cx, cy, rx, ry) or rx <= 0 or ry <= 0:
            return False
        dx = (nx - cx) / rx
        dy = (ny - cy) / ry
        return dx * dx + dy * dy <= 1.0
    if typ == "poly":
        pts = shape.get("points") or []
        if len(pts) < 3:
            return False
        inside = False
        j = len(pts) - 1
        for i in range(len(pts)):
            xi, yi = float(pts[i][0]), float(pts[i][1])
            xj, yj = float(pts[j][0]), float(pts[j][1])
            if ((yi > ny) != (yj > ny)) and (nx < (xj - xi) * (ny - yi) / ((yj - yi) or 1e-12) + xi):
                inside = not inside
            j = i
        return inside
    rect = shape.get("rect") or []
    if len(rect) >= 4:
        x0, y0, x1, y1 = float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3])
        xa, xb = min(x0, x1), max(x0, x1)
        ya, yb = min(y0, y1), max(y0, y1)
        return xa <= nx <= xb and ya <= ny <= yb
    return False


def _point_in_region(region, x, y, z=0.0):
    """Test a cell position (um) against a region spec from the frontend."""
    if not isinstance(region, dict) or not region:
        return True
    space = str(region.get("space") or "data")
    shape = region.get("shape") or region
    if space == "screen":
        proj = region.get("proj") or {}
        W = _finite_float(proj.get("W")) or 1.0
        H = _finite_float(proj.get("H")) or 1.0
        cx = _finite_float(proj.get("cx")) if proj.get("cx") is not None else W / 2.0
        cy = _finite_float(proj.get("cy")) if proj.get("cy") is not None else H / 2.0
        scale = _finite_float(proj.get("scale")) or 1.0
        az = math.radians(_finite_float(proj.get("az")) or 0.0)
        el = math.radians(_finite_float(proj.get("el")) or 0.0)
        cos_az, sin_az = math.cos(az), math.sin(az)
        cos_el, sin_el = math.cos(el), math.sin(el)
        x1 = x * cos_az - y * sin_az
        y1 = x * sin_az + y * cos_az
        z1 = z
        x2 = x1
        y2 = y1 * cos_el - z1 * sin_el
        z2 = y1 * sin_el + z1 * cos_el
        px = cx + x2 * scale
        py = cy - z2 * scale
        return _point_in_shape(shape, px / W, py / H)
    # data-space shape in um
    typ = str(shape.get("type") or "")
    if typ == "circle":
        cx = _finite_float(shape.get("cx"))
        cy = _finite_float(shape.get("cy"))
        rx = _finite_float(shape.get("rx")) or _finite_float(shape.get("r"))
        ry = _finite_float(shape.get("ry")) or rx
        if None in (cx, cy, rx, ry) or rx <= 0 or ry <= 0:
            return False
        dx = (x - cx) / rx
        dy = (y - cy) / ry
        return dx * dx + dy * dy <= 1.0
    if typ == "poly":
        pts = shape.get("points") or []
        if len(pts) < 3:
            return False
        inside = False
        j = len(pts) - 1
        for i in range(len(pts)):
            xi, yi = float(pts[i][0]), float(pts[i][1])
            xj, yj = float(pts[j][0]), float(pts[j][1])
            if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi):
                inside = not inside
            j = i
        return inside
    rect = shape.get("rect") or []
    if len(rect) >= 4:
        xa, xb = sorted([float(rect[0]), float(rect[2])])
        ya, yb = sorted([float(rect[1]), float(rect[3])])
        return xa <= x <= xb and ya <= y <= yb
    return False


def _cell_phase_bounds(c):
    """Absolute-hour phase intervals for a cell clipped to its observed lifetime."""
    b = float(c["birth_h"])
    e = float(c["end_h"])
    if e < b:
        e = b
    tr = c["transitions"]
    bounds = [
        ("G1", b, b + float(tr["G1S_t"])),
        ("S", b + float(tr["G1S_t"]), b + float(tr["SG2_t"])),
        ("G2", b + float(tr["SG2_t"]), b + float(tr["G2M_t"])),
        ("M", b + float(tr["G2M_t"]), b + float(tr["M_t"])),
    ]
    if e > bounds[-1][2] + _EPS and c.get("estimated"):
        bounds[-1] = ("M", bounds[-1][1], e)
    out = []
    for phase, lo, hi in bounds:
        lo2 = max(float(lo), b)
        hi2 = min(float(hi), e)
        if hi2 > lo2 + _EPS:
            out.append((phase, lo2, hi2))
    return out


# ------------------------------------------------------------------ region membership for lineage trees
_POSITION_CACHE = {}
_POSITION_CACHE_LOCK = threading.Lock()
_POSITION_CACHE_MAX = 4


def _load_snapshot_positions(result_dir):
    result_dir = os.fspath(result_dir) if result_dir is not None else ""
    snap_path = os.path.join(result_dir, "snapshots.csv") if result_dir else ""
    if not snap_path or not os.path.isfile(snap_path):
        return None
    cache_key = (os.path.realpath(result_dir), _file_sig(snap_path))
    with _POSITION_CACHE_LOCK:
        cached = _POSITION_CACHE.get(cache_key)
    if cached is not None:
        return cached
    positions = {}
    try:
        with open(snap_path, newline="", encoding="utf-8-sig") as f:
            r = csv.reader(f)
            header = next(r, [])
            hdr = {str(name).strip().lstrip("\ufeff"): i for i, name in enumerate(header)}
            i_t = hdr.get("time_h")
            i_id = hdr.get("id")
            i_x = hdr.get("x")
            i_y = hdr.get("y")
            i_z = hdr.get("z")
            if i_t is None or i_id is None or i_x is None or i_y is None:
                return None
            need = max(i_t, i_id, i_x, i_y)
            for row in r:
                if len(row) <= need:
                    continue
                tt = _finite_float(row[i_t])
                cid = _to_int(row[i_id])
                x = _finite_float(row[i_x])
                y = _finite_float(row[i_y])
                if tt is None or cid is None or x is None or y is None:
                    continue
                z = _finite_float(row[i_z]) if (i_z is not None and len(row) > i_z) else 0.0
                positions.setdefault(cid, {})[float(tt)] = [x, y, z if z is not None else 0.0]
    except OSError:
        return None
    with _POSITION_CACHE_LOCK:
        if len(_POSITION_CACHE) >= _POSITION_CACHE_MAX:
            for k in list(_POSITION_CACHE.keys())[:max(1, len(_POSITION_CACHE) - _POSITION_CACHE_MAX + 1)]:
                _POSITION_CACHE.pop(k, None)
        _POSITION_CACHE[cache_key] = positions
    return positions


def region_cell_assignments(result_dir, slug=None, regions=None):
    """Assign each cell to its dominant drawn spatial region over its snapshots."""
    if slug is None:
        slug = os.path.basename(os.path.normpath(os.fspath(result_dir))) if result_dir else None
    positions = _load_snapshot_positions(result_dir)
    if positions is None:
        return {
            "available": False,
            "reason": "snapshots.csv with time_h, id, x and y positions is required for region colouring.",
            "slug": slug,
            "regions": [],
            "cells": {},
        }
    norm = []
    for idx, reg in enumerate(regions or []):
        if not isinstance(reg, dict):
            continue
        spec = reg.get("spec")
        if not isinstance(spec, dict) or not spec:
            continue
        rid = str(reg.get("id") if reg.get("id") is not None else (idx + 1))
        norm.append({"id": rid, "label": str(reg.get("label") or rid), "spec": spec, "order": len(norm)})
    order_by_id = {r["id"]: r["order"] for r in norm}
    cells = {}
    for cid, posmap in positions.items():
        counts = {}
        n_total = 0
        n_in = 0
        for tt, xyz in posmap.items():
            n_total += 1
            x, y = float(xyz[0]), float(xyz[1])
            z = float(xyz[2]) if len(xyz) > 2 else 0.0
            hits = [r for r in norm if _point_in_region(r["spec"], x, y, z)]
            if len(hits) == 1:
                rid = hits[0]["id"]
                counts[rid] = counts.get(rid, 0) + 1
                n_in += 1
            # Cells in overlapping regions at a snapshot are treated as ambiguous/outside
        best = None
        if counts:
            best = max(counts.items(), key=lambda kv: (kv[1], -order_by_id.get(kv[0], 10 ** 9)))[0]
        cells[str(cid)] = {
            "region": best,
            "counts": counts,
            "n_snapshots": n_total,
            "n_in_region": n_in,
        }
    return {
        "available": True,
        "reason": None,
        "slug": slug,
        "regions": [{"id": r["id"], "label": r["label"]} for r in norm],
        "cells": cells,
    }


# ------------------------------------------------------------------ main API
def _file_sig(path):
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0)


def _base_error(reason, slug, columns_present=None, missing=None):
    return {
        "ok": False,
        "reason": reason,
        "slug": slug,
        "columns_present": columns_present or [],
        "missing_columns": missing or [],
    }


def _load_base_analysis(result_dir, slug=None):
    """Load a spatial result and compute all unfiltered cell-cycle timings once.

    The result is cached against snapshots/events/metadata file signatures so the
    comparison endpoint can evaluate many region/time-window selections cheaply.
    """
    result_dir = os.fspath(result_dir) if result_dir is not None else ""
    if slug is None:
        slug = os.path.basename(os.path.normpath(result_dir)) if result_dir else None
    if not result_dir or not os.path.isdir(result_dir):
        return _base_error("result directory not found: %s" % (result_dir,), slug)
    snap_path = os.path.join(result_dir, "snapshots.csv")
    if not os.path.isfile(snap_path):
        return _base_error("snapshots.csv not found in result directory", slug)
    meta_path = os.path.join(result_dir, "metadata.json")
    ev_path = os.path.join(result_dir, "events.csv")
    cache_key = (os.path.realpath(result_dir), _file_sig(snap_path), _file_sig(ev_path), _file_sig(meta_path))
    with _BASE_CACHE_LOCK:
        cached = _BASE_CACHE.get(cache_key)
    if cached is not None:
        out = dict(cached)
        out["slug"] = slug
        return out

    meta = {}
    if os.path.isfile(meta_path):
        try:
            with open(meta_path, encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            meta = {}
    warnings = []
    snap = _load_snapshots(snap_path)
    if not snap.get("ok"):
        return _base_error(
            snap.get("reason", "snapshots.csv could not be read"),
            slug,
            columns_present=snap.get("columns_present"),
            missing=snap.get("missing_columns"),
        )

    columns_present = snap["columns_present"]
    snapshots_by_id = snap["snapshots_by_id"]
    positions_by_id = snap.get("positions_by_id") or {}
    id_info = snap["id_info"]
    cells_by_time = snap["cells_by_time"]
    step_by_time = snap["step_by_time"]

    ev_path = os.path.join(result_dir, "events.csv")
    events, has_events_file = _load_events(ev_path)
    if not has_events_file:
        warnings.append("events.csv not found: division/death times inferred from snapshots only")

    all_ids = set(snapshots_by_id.keys()) | set(events.keys())

    def resolve_birth(cid, parent, gen, snap_traj):
        if gen <= 1 or parent is None or parent <= 0:
            return 0.0
        pe = events.get(parent)
        if pe is not None and pe.get("div") is not None:
            return float(pe["div"])
        if snap_traj:
            return float(snap_traj[0][0])
        return 0.0

    # ---- pass 1: metadata, trajectory, transition detection, complete cells
    raw_cells = []
    for cid in sorted(all_ids):
        ev = events.get(cid, {})
        info = id_info.get(cid, {})
        founder = ev.get("founder", info.get("founder", 0))
        gen = ev.get("gen", info.get("gen", 1))
        parent = ev.get("parent", info.get("parent", 0))
        if founder is None:
            founder = 0
        if gen is None:
            gen = 1
        if parent is None:
            parent = 0
        founder = int(founder)
        gen = int(gen)
        parent = int(parent)

        traj = snapshots_by_id.get(cid, [])
        birth_h = resolve_birth(cid, parent, gen, traj)
        div_h = ev.get("div")
        death_h = ev.get("death")
        death_cause = ev.get("cause") if death_h is not None else None
        divided = div_h is not None

        if divided:
            end_h = float(div_h)
        elif death_h is not None:
            end_h = float(death_h)
        elif traj:
            end_h = float(traj[-1][0])
        else:
            try:
                end_h = float(meta.get("duration_h") or 0.0)
            except (TypeError, ValueError):
                end_h = 0.0
        if end_h < birth_h:
            end_h = birth_h
        end_rel = end_h - birth_h

        if divided:
            det = _detect_cell_transitions(traj, birth_h, end_rel, allow_last_peak=True)
            phases = _complete_phases(det, end_rel)
            complete = phases is not None
        else:
            det = _detect_cell_transitions(traj, birth_h, end_rel, allow_last_peak=False)
            phases = None
            complete = False

        raw = {
            "id": int(cid),
            "founder": founder,
            "gen": gen,
            "parent": parent,
            "birth_h": float(birth_h),
            "end_h": float(end_h),
            "complete": bool(complete),
            "divided": bool(divided),
            "death_cause": death_cause if not divided else None,
            "traj": traj,
            "det": det,
            "complete_phases": phases,
            "n_snapshots": len(traj),
        }
        if complete:
            g1s = det["G1S_t"]
            sg2 = det["SG2_t"]
            g2m = det["G2M_t"]
            raw["phases"] = phases
            raw["transitions"] = {
                "G1S_t": g1s,
                "SG2_t": sg2,
                "G2M_t": g2m,
                "M_t": end_rel,
            }
            raw["estimated"] = False
            raw["estimated_phases"] = []
        raw_cells.append(raw)

    complete_raw = [r for r in raw_cells if r["complete"]]
    if complete_raw:
        medians = {
            p: _median([r["complete_phases"][p] for r in complete_raw])
            for p in PHASES
        }
        for p in PHASES:
            if medians[p] is None:
                medians[p] = FALLBACK_MEDIANS_H[p]
    else:
        medians = dict(FALLBACK_MEDIANS_H)
        warnings.append(
            "no complete cell cycles available; incomplete cells use WT reference phase medians (hours): "
            + ", ".join("%s=%.3f" % (p, medians[p]) for p in PHASES)
        )

    # ---- pass 2: finalize incomplete cells using population medians
    cells = []
    for raw in raw_cells:
        if not raw["complete"]:
            end_rel = raw["end_h"] - raw["birth_h"]
            phases, transitions, est = _finalize_incomplete(
                raw["det"], raw["divided"], end_rel, medians
            )
            raw["phases"] = phases
            raw["transitions"] = transitions
            raw["estimated"] = bool(est)
            raw["estimated_phases"] = est
        rec = {
            "id": raw["id"],
            "founder": raw["founder"],
            "gen": raw["gen"],
            "parent": raw["parent"],
            "birth_h": raw["birth_h"],
            "end_h": raw["end_h"],
            "complete": raw["complete"],
            "divided": raw["divided"],
            "death_cause": raw["death_cause"],
            "cycle_h": raw["transitions"]["M_t"],
            "phases": {p: raw["phases"][p] for p in PHASES},
            "transitions": {
                "G1S_t": raw["transitions"]["G1S_t"],
                "SG2_t": raw["transitions"]["SG2_t"],
                "G2M_t": raw["transitions"]["G2M_t"],
                "M_t": raw["transitions"]["M_t"],
            },
            "estimated": bool(raw["estimated"]),
            "estimated_phases": list(raw["estimated_phases"]),
            "n_snapshots": raw["n_snapshots"],
        }
        cells.append(rec)

    cells.sort(key=lambda c: (c["founder"], c["birth_h"], c["id"]))
    n_cells_all = len(cells)

    duration = _finite_float(meta.get("duration_h"))
    if duration is None or duration <= 0:
        candidates = [float(t) for t in cells_by_time]
        candidates.extend(c["end_h"] for c in cells)
        duration = max(candidates) if candidates else 0.0
    base = {
        "ok": True,
        "slug": slug,
        "meta": meta,
        "warnings": warnings,
        "columns_present": columns_present,
        "missing_columns": [],
        "duration": float(duration),
        "medians": medians,
        "cells": cells,
        "positions_by_id": positions_by_id,
        "cells_by_time": cells_by_time,
        "step_by_time": step_by_time,
    }
    with _BASE_CACHE_LOCK:
        if len(_BASE_CACHE) >= _BASE_CACHE_MAX:
            for k in list(_BASE_CACHE.keys())[:max(1, len(_BASE_CACHE) - _BASE_CACHE_MAX + 1)]:
                _BASE_CACHE.pop(k, None)
        _BASE_CACHE[cache_key] = base
    return base


def _filter_cells_for_selection(base, t0=None, t1=None, region=None):
    """Apply timeframe clipping and spatial-region membership to base cell timings."""
    cells = list(base.get("cells") or [])
    positions_by_id = base.get("positions_by_id") or {}
    duration = float(base.get("duration") or 0.0)
    warnings = []
    has_tf = (t0 is not None or t1 is not None)
    tf_from = _finite_float(t0) if t0 is not None else 0.0
    if tf_from is None:
        tf_from = 0.0
    tf_to = _finite_float(t1) if t1 is not None else float(duration)
    if tf_to is None:
        tf_to = float(duration)
    if tf_to < tf_from:
        tf_from, tf_to = tf_to, tf_from
    if tf_from < 0.0:
        tf_from = 0.0
    if tf_to <= tf_from + _EPS:
        tf_to = tf_from + max(duration, 1.0)
    region_applied = bool(isinstance(region, dict) and region)
    if region_applied:
        included = []
        for c in cells:
            posmap = positions_by_id.get(c["id"]) or {}
            hit = False
            for tt, xyz in posmap.items():
                if not has_tf or (tf_from - _EPS <= float(tt) <= tf_to + _EPS):
                    if _point_in_region(region, float(xyz[0]), float(xyz[1]), float(xyz[2]) if len(xyz) > 2 else 0.0):
                        hit = True
                        break
            if hit:
                included.append(c)
        if not positions_by_id:
            warnings.append("Region filter requested, but snapshots.csv had no x/y positions; no cells matched the region.")
        cells = included
    if has_tf:
        windowed_cells = []
        for c in cells:
            phases_w = {p: 0.0 for p in PHASES}
            segs = []
            for phase, lo, hi in _cell_phase_bounds(c):
                lo2 = max(float(lo), tf_from)
                hi2 = min(float(hi), tf_to)
                if hi2 > lo2 + _EPS:
                    phases_w[phase] += hi2 - lo2
                    segs.append({"phase": phase, "start_h": float(lo2), "end_h": float(hi2)})
            total_w = sum(phases_w.values())
            if total_w <= _EPS:
                continue
            c2 = dict(c)
            c2["phases_full"] = dict(c["phases"])
            c2["cycle_h_full"] = c["cycle_h"]
            c2["phases"] = phases_w
            c2["cycle_h"] = total_w
            c2["windowed"] = True
            c2["window_start_h"] = tf_from
            c2["window_end_h"] = tf_to
            c2["complete_original"] = bool(c["complete"])
            c2["complete"] = bool(c["complete"] and tf_from <= float(c["birth_h"]) + _EPS and tf_to >= float(c["end_h"]) - _EPS)
            c2["window_segments"] = segs
            windowed_cells.append(c2)
        cells = windowed_cells
    if region_applied or has_tf:
        warnings.append(
            "Cell-cycle analysis filtered to %s%s; %d of %d cells included."
            % (
                ("timeframe %.2f–%.2f h" % (tf_from, tf_to)) if has_tf else "the full timeframe",
                " and the selected region" if region_applied else "",
                len(cells), len(base.get("cells") or []),
            )
        )
    cells.sort(key=lambda c: (c["founder"], c["birth_h"], c["id"]))
    return {
        "cells": cells,
        "has_tf": bool(has_tf),
        "tf_from": float(tf_from),
        "tf_to": float(tf_to),
        "region_applied": bool(region_applied),
        "n_cells_all": len(base.get("cells") or []),
        "warnings": warnings,
    }


def _summary_for_cells(cells, medians):
    summary = {}
    for p in PHASES:
        summary[p] = _stats([c["phases"][p] for c in cells if c["complete"]])
    summary["total"] = _stats([c["cycle_h"] for c in cells if c["complete"]])
    summary["n_complete"] = sum(1 for c in cells if c["complete"])
    summary["n_cells"] = len(cells)
    summary["n_estimated"] = sum(1 for c in cells if c["estimated"])
    by_founder = {}
    for c in cells:
        key = str(c["founder"])
        d = by_founder.setdefault(key, {"n_cells": 0, "n_complete": 0})
        d["n_cells"] += 1
        if c["complete"]:
            d["n_complete"] += 1
    summary["by_founder"] = by_founder
    summary["median_phase_h"] = dict(medians or {})
    return summary


def analyze_spatial_result(result_dir, slug=None, t0=None, t1=None, region=None):
    """Analyse one spatial result directory and return a JSON-serialisable dict.

    See module docstring for the phase-transition rules.  The returned dictionary always
    contains: available, reason, slug, duration_h, cells, singles, summary, frames,
    heatmap_cells, columns_present, missing_columns, warnings.
    """
    base = _load_base_analysis(result_dir, slug)
    if not base.get("ok"):
        return _empty_result(
            base.get("reason", "result unavailable"),
            slug,
            columns_present=base.get("columns_present"),
            missing=base.get("missing_columns"),
        )
    warnings = list(base.get("warnings") or [])
    sel = _filter_cells_for_selection(base, t0=t0, t1=t1, region=region)
    warnings.extend(sel["warnings"])
    cells = sel["cells"]
    has_tf = sel["has_tf"]
    tf_from = sel["tf_from"]
    tf_to = sel["tf_to"]
    region_applied = sel["region_applied"]
    n_cells_all = sel["n_cells_all"]
    duration = base["duration"]
    medians = base["medians"]
    columns_present = base["columns_present"]
    cells_by_time = base["cells_by_time"]
    step_by_time = base["step_by_time"]
    summary = _summary_for_cells(cells, medians)
    cell_by_id = {c["id"]: c for c in cells}

    # ---- per-snapshot phase count frames (retained for API/backward compatibility)
    times = sorted(cells_by_time.keys())
    if has_tf:
        times = [t for t in times if tf_from - _EPS <= float(t) <= tf_to + _EPS]
    frames = []
    included_ids = set(cell_by_id.keys())
    for t in times:
        counts = {p: 0 for p in PHASES}
        n_est = 0
        total = 0
        for cid in cells_by_time.get(t, []):
            if cid not in included_ids:
                continue
            rec = cell_by_id.get(cid)
            if rec is None:
                continue
            total += 1
            if rec["estimated"]:
                n_est += 1
            elapsed = t - rec["birth_h"]
            tr = rec["transitions"]
            if elapsed < tr["G1S_t"]:
                phase = "G1"
            elif elapsed < tr["SG2_t"]:
                phase = "S"
            elif elapsed < tr["G2M_t"]:
                phase = "G2"
            else:
                phase = "M"
            counts[phase] += 1
        fractions = {
            p: (counts[p] / total if total > 0 else 0.0) for p in PHASES
        }
        step_val = step_by_time.get(t)
        if isinstance(step_val, float) and step_val.is_integer():
            step_val = int(step_val)
        frames.append(
            {
                "step": step_val,
                "time_h": float(t),
                "counts": counts,
                "fractions": fractions,
                "n": total,
                "n_estimated": n_est,
            }
        )

    # ---- heatmap rows (absolute-hour phase segments)
    heatmap_cells = []
    for c in cells:
        b = c["birth_h"]
        e = c["end_h"]
        if e < b:
            e = b
        if c.get("window_segments") is not None:
            segments = [dict(seg) for seg in c["window_segments"]]
        else:
            segments = []
            for phase, lo, hi in _cell_phase_bounds(c):
                lo2 = max(lo, b)
                hi2 = min(hi, e)
                if hi2 > lo2 + _EPS:
                    segments.append(
                        {"phase": phase, "start_h": float(lo2), "end_h": float(hi2)}
                    )
        heatmap_cells.append(
            {
                "id": c["id"],
                "founder": c["founder"],
                "gen": c["gen"],
                "birth_h": b,
                "end_h": e,
                "complete": c["complete"],
                "estimated": c["estimated"],
                "segments": segments,
            }
        )

    return {
        "available": True,
        "reason": None,
        "slug": slug,
        "duration_h": float(duration),
        "cells": cells,
        "singles": cells,
        "summary": summary,
        "frames": frames,
        "heatmap_cells": heatmap_cells,
        "columns_present": columns_present,
        "missing_columns": [],
        "warnings": warnings,
        "timeframe": {
            "from_h": float(tf_from),
            "to_h": float(tf_to),
            "filtered": bool(has_tf),
            "region_applied": bool(region_applied),
        },
        "n_cells_all": n_cells_all,
        "region_applied": bool(region_applied),
    }



# ------------------------------------------------------------------ bulk-run cell-cycle analysis
_BULK_BASE_CACHE = {}
_BULK_BASE_LOCK = threading.Lock()
_BULK_BASE_MAX = 4


def _read_bulk_marker_series(result_dir):
    """Read mean marker trajectories for Cdh1/cycA/cycB/cycE/Mass from bulk outputs."""
    candidates = ("species_series.csv", "series.csv")
    columns_present = []
    missing_union = list(CYCLE_MARKERS)
    for fname in candidates:
        path = os.path.join(result_dir, fname)
        if not os.path.isfile(path):
            continue
        try:
            with open(path, newline="", encoding="utf-8-sig") as f:
                r = csv.reader(f)
                header = next(r, [])
                columns_present = header
                hdr = {str(name).strip().lstrip("\ufeff"): i for i, name in enumerate(header)}
                marker_idx = {}
                for m in CYCLE_MARKERS:
                    for variant in ("mean_" + m, m):
                        if variant in hdr:
                            marker_idx[m] = hdr[variant]
                            break
                missing = [m for m in CYCLE_MARKERS if m not in marker_idx]
                if missing:
                    missing_union = missing
                    continue
                i_t = hdr.get("time_h")
                if i_t is None:
                    i_t = hdr.get("time")
                if i_t is None:
                    missing_union = ["time_h"]
                    continue
                need = max([i_t] + list(marker_idx.values()))
                entries = {}
                for row in r:
                    if len(row) <= need:
                        continue
                    tt = _finite_float(row[i_t])
                    if tt is None:
                        continue
                    marks = {}
                    any_val = False
                    for m, idx in marker_idx.items():
                        v = _finite_float(row[idx])
                        marks[m] = v
                        if v is not None:
                            any_val = True
                    if any_val:
                        entries[float(tt)] = marks
                traj = sorted(entries.items(), key=lambda p: p[0])
                if not traj:
                    return {
                        "ok": False,
                        "reason": fname + " contains no numeric marker values for Cdh1, cycA, cycB, cycE and Mass.",
                        "columns_present": columns_present,
                        "missing_columns": [],
                    }
                return {
                    "ok": True,
                    "source_file": fname,
                    "times": [p[0] for p in traj],
                    "traj": traj,
                    "columns_present": columns_present,
                    "missing_columns": [],
                    "marker_columns": marker_idx,
                }
        except OSError:
            continue
    return {
        "ok": False,
        "reason": "Bulk result does not contain mean trajectories for Cdh1, cycA, cycB, cycE and Mass (expected mean_<species> columns in species_series.csv or series.csv).",
        "columns_present": columns_present,
        "missing_columns": missing_union,
    }


def _load_bulk_base_analysis(result_dir, slug=None):
    """Compute cell-cycle timings for a bulk result from mean marker series + events."""
    result_dir = os.fspath(result_dir) if result_dir is not None else ""
    if slug is None:
        slug = os.path.basename(os.path.normpath(result_dir)) if result_dir else None
    if not result_dir or not os.path.isdir(result_dir):
        return {"ok": False, "reason": "result directory not found: %s" % (result_dir,), "slug": slug}
    files = ("metadata.json", "species_series.csv", "series.csv", "events.csv", "lineage.csv")
    cache_key = (os.path.realpath(result_dir),) + tuple(_file_sig(os.path.join(result_dir, fn)) for fn in files)
    with _BULK_BASE_LOCK:
        cached = _BULK_BASE_CACHE.get(cache_key)
    if cached is not None:
        out = dict(cached)
        out["slug"] = slug
        return out
    meta = {}
    meta_path = os.path.join(result_dir, "metadata.json")
    if os.path.isfile(meta_path):
        try:
            with open(meta_path, encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            meta = {}
    markers = _read_bulk_marker_series(result_dir)
    if not markers.get("ok"):
        return _base_error(markers.get("reason"), slug,
                           columns_present=markers.get("columns_present"),
                           missing=markers.get("missing_columns"))
    warnings = []
    times = markers["times"]
    traj = markers["traj"]
    duration = _finite_float(meta.get("duration_h"))
    if duration is None or duration <= 0:
        duration = max(times) if times else 0.0
    if duration <= 0:
        duration = 1.0
    try:
        max_marker_t = max(times) if times else duration
    except ValueError:
        max_marker_t = duration

    events, has_events = _load_events(os.path.join(result_dir, "events.csv"))
    if not has_events:
        warnings.append("events.csv not found: bulk cell cycles could not use division/death timings; using marker trajectory only")
    n_founders = _to_int(meta.get("n_founders"), 0) or 0
    if not events and n_founders <= 0:
        n_founders = 1

    # Assemble the set of tracked cells: event cells plus founders that are still
    # alive at observation end (bulk events only records divisions/deaths).
    all_ids = set(events.keys())
    if n_founders > 0:
        for cid in range(1, n_founders + 1):
            all_ids.add(cid)
    if not all_ids:
        all_ids.add(1)

    def resolve_birth(cid, parent, gen):
        if gen <= 1 or parent is None or parent <= 0:
            return 0.0
        pe = events.get(parent)
        if pe is not None and pe.get("div") is not None:
            return float(pe["div"])
        return 0.0

    def sliced_traj(birth_h, end_h):
        pts = []
        for t_abs, marks in traj:
            if t_abs >= birth_h - _EPS and t_abs <= end_h + _EPS:
                pts.append((t_abs, marks))
        return pts

    raw_cells = []
    for cid in sorted(all_ids):
        ev = events.get(cid, {})
        parent = _to_int(ev.get("parent"), 0) or 0
        gen = _to_int(ev.get("gen"), 1) or 1
        founder = _to_int(ev.get("founder"), 0)
        if not founder:
            founder = cid if gen <= 1 else 0
        if gen <= 1 or parent == cid:
            parent = 0
        birth_h = resolve_birth(cid, parent, gen)
        div_h = ev.get("div")
        death_h = ev.get("death")
        death_cause = ev.get("cause") if death_h is not None else None
        divided = div_h is not None
        if divided:
            end_h = float(div_h)
        elif death_h is not None:
            end_h = float(death_h)
        else:
            end_h = float(duration if duration > 0 else max_marker_t)
        if end_h < birth_h:
            end_h = birth_h
        end_rel = end_h - birth_h
        cell_traj = sliced_traj(birth_h, end_h)
        det = _detect_cell_transitions(cell_traj, birth_h, end_rel, allow_last_peak=divided)
        phases_complete = _complete_phases(det, end_rel) if divided else None
        complete_markers = phases_complete is not None
        raw = {
            "id": int(cid), "founder": int(founder), "gen": int(gen), "parent": int(parent),
            "birth_h": float(birth_h), "end_h": float(end_h),
            "complete": bool(complete_markers), "divided": bool(divided),
            "death_cause": death_cause if not divided else None,
            "det": det, "complete_phases": phases_complete, "n_snapshots": len(cell_traj),
        }
        if complete_markers:
            g1s = det["G1S_t"]; sg2 = det["SG2_t"]; g2m = det["G2M_t"]
            raw["phases"] = phases_complete
            raw["transitions"] = {"G1S_t": g1s, "SG2_t": sg2, "G2M_t": g2m, "M_t": end_rel}
        raw_cells.append(raw)

    complete_raw = [r for r in raw_cells if r.get("complete")]
    if complete_raw:
        medians = {p: _median([r["complete_phases"][p] for r in complete_raw]) for p in PHASES}
        for p in PHASES:
            if medians[p] is None:
                medians[p] = FALLBACK_MEDIANS_H[p]
    else:
        medians = dict(FALLBACK_MEDIANS_H)
        warnings.append(
            "no bulk cells had complete marker-derived transitions; estimated phase proportions use reference medians (hours): "
            + ", ".join("%s=%.3f" % (p, medians[p]) for p in PHASES)
        )
    ref_total = sum(float(medians.get(p) or 0.0) for p in PHASES)
    if ref_total <= _EPS:
        ref_total = sum(FALLBACK_MEDIANS_H.values())
        medians = dict(FALLBACK_MEDIANS_H)

    cells = []
    for raw in raw_cells:
        end_rel = max(0.0, raw["end_h"] - raw["birth_h"])
        if raw.get("complete"):
            phases = {p: raw["phases"][p] for p in PHASES}
            transitions = dict(raw["transitions"])
            complete = True
            estimated = False
            estimated_phases = []
        elif raw.get("divided"):
            # A division event gives the real cycle length; split it using marker-derived
            # phase proportions (or reference proportions when marker peaks were not usable).
            scale = (end_rel / ref_total) if end_rel > _EPS else 1.0
            phases = {p: float(medians[p]) * scale for p in PHASES}
            g1s = phases["G1"]
            sg2 = g1s + phases["S"]
            g2m = sg2 + phases["G2"]
            transitions = {"G1S_t": g1s, "SG2_t": sg2, "G2M_t": g2m, "M_t": end_rel}
            complete = True
            estimated = True
            estimated_phases = list(PHASES)
        else:
            phases, transitions, est = _finalize_incomplete(raw.get("det") or {}, False, end_rel, medians)
            complete = False
            estimated = bool(est)
            estimated_phases = list(est)
        rec = {
            "id": raw["id"], "founder": raw["founder"], "gen": raw["gen"], "parent": raw["parent"],
            "birth_h": raw["birth_h"], "end_h": raw["end_h"],
            "complete": bool(complete), "divided": bool(raw["divided"]),
            "death_cause": raw["death_cause"],
            "cycle_h": float(transitions["M_t"]),
            "phases": {p: float(phases[p]) for p in PHASES},
            "transitions": {
                "G1S_t": float(transitions["G1S_t"]),
                "SG2_t": float(transitions["SG2_t"]),
                "G2M_t": float(transitions["G2M_t"]),
                "M_t": float(transitions["M_t"]),
            },
            "estimated": bool(estimated),
            "estimated_phases": list(estimated_phases),
            "n_snapshots": raw["n_snapshots"],
        }
        cells.append(rec)
    cells.sort(key=lambda c: (c["founder"], c["birth_h"], c["id"]))
    cells_by_time = {}
    for t in times:
        ids = []
        for c in cells:
            if c["birth_h"] - _EPS <= t <= c["end_h"] + _EPS:
                ids.append(c["id"])
        cells_by_time[float(t)] = ids
    step_by_time = {float(t): None for t in times}
    warnings.append(
        "Cell-cycle analysis for this bulk result uses population-mean species trajectories "
        "(Cdh1, cycA, cycB, cycE, Mass) and division/death events; cells without recorded events "
        "(alive daughters) are not listed individually."
    )
    base = {
        "ok": True,
        "slug": slug,
        "meta": meta,
        "warnings": warnings,
        "columns_present": markers["columns_present"],
        "missing_columns": [],
        "duration": float(duration),
        "medians": medians,
        "cells": cells,
        "positions_by_id": {},
        "cells_by_time": cells_by_time,
        "step_by_time": step_by_time,
    }
    with _BULK_BASE_LOCK:
        if len(_BULK_BASE_CACHE) >= _BULK_BASE_MAX:
            for k in list(_BULK_BASE_CACHE.keys())[:max(1, len(_BULK_BASE_CACHE) - _BULK_BASE_MAX + 1)]:
                _BULK_BASE_CACHE.pop(k, None)
        _BULK_BASE_CACHE[cache_key] = base
    return base


def analyze_bulk_result(result_dir, slug=None, t0=None, t1=None, region=None):
    """Cell-cycle analysis for a bulk simulation using mean marker series + events."""
    base = _load_bulk_base_analysis(result_dir, slug)
    if not base.get("ok"):
        return _empty_result(
            base.get("reason", "result unavailable"),
            slug,
            columns_present=base.get("columns_present"),
            missing=base.get("missing_columns"),
        )
    warnings = list(base.get("warnings") or [])
    if region:
        warnings.append("Region filtering is spatial-only for bulk results; using the whole population.")
    sel = _filter_cells_for_selection(base, t0=t0, t1=t1, region=None)
    warnings.extend(sel["warnings"])
    cells = sel["cells"]
    has_tf = sel["has_tf"]
    tf_from = sel["tf_from"]
    tf_to = sel["tf_to"]
    n_cells_all = sel["n_cells_all"]
    duration = base["duration"]
    medians = base["medians"]
    columns_present = base["columns_present"]
    cells_by_time = base["cells_by_time"]
    step_by_time = base["step_by_time"]
    summary = _summary_for_cells(cells, medians)
    cell_by_id = {c["id"]: c for c in cells}
    frames = []
    times = sorted(cells_by_time.keys())
    if has_tf:
        times = [t for t in times if tf_from - _EPS <= float(t) <= tf_to + _EPS]
    included_ids = set(cell_by_id.keys())
    for t in times:
        counts = {p: 0 for p in PHASES}
        n_est = 0
        total = 0
        for cid in cells_by_time.get(t, []):
            if cid not in included_ids:
                continue
            rec = cell_by_id.get(cid)
            if rec is None:
                continue
            total += 1
            if rec["estimated"]:
                n_est += 1
            elapsed = t - rec["birth_h"]
            tr = rec["transitions"]
            if elapsed < tr["G1S_t"]:
                phase = "G1"
            elif elapsed < tr["SG2_t"]:
                phase = "S"
            elif elapsed < tr["G2M_t"]:
                phase = "G2"
            else:
                phase = "M"
            counts[phase] += 1
        fractions = {p: (counts[p] / total if total > 0 else 0.0) for p in PHASES}
        frames.append({
            "step": None, "time_h": float(t), "counts": counts, "fractions": fractions,
            "n": total, "n_estimated": n_est,
        })
    heatmap_cells = []
    for c in cells:
        b = c["birth_h"]
        e = max(b, c["end_h"])
        if c.get("window_segments") is not None:
            segments = [dict(seg) for seg in c["window_segments"]]
        else:
            segments = []
            for phase, lo, hi in _cell_phase_bounds(c):
                lo2 = max(lo, b)
                hi2 = min(hi, e)
                if hi2 > lo2 + _EPS:
                    segments.append({"phase": phase, "start_h": float(lo2), "end_h": float(hi2)})
        heatmap_cells.append({
            "id": c["id"], "founder": c["founder"], "gen": c["gen"],
            "birth_h": b, "end_h": e, "complete": c["complete"],
            "estimated": c["estimated"], "segments": segments,
        })
    return {
        "available": True,
        "reason": None,
        "slug": slug,
        "duration_h": float(duration),
        "cells": cells,
        "singles": cells,
        "summary": summary,
        "frames": frames,
        "heatmap_cells": heatmap_cells,
        "columns_present": columns_present,
        "missing_columns": [],
        "warnings": warnings,
        "timeframe": {
            "from_h": float(tf_from), "to_h": float(tf_to), "filtered": bool(has_tf),
            "region_applied": False,
        },
        "n_cells_all": n_cells_all,
        "region_applied": False,
        "analysis_mode": "bulk",
    }


def analyze_bulk_selections(result_dir, slug=None, selections=None):
    """Multiple time-window selections for a bulk cell-cycle analysis."""
    base = _load_bulk_base_analysis(result_dir, slug)
    if not base.get("ok"):
        return {
            "available": False, "reason": base.get("reason", "result unavailable"), "slug": slug,
            "duration_h": None, "columns_present": base.get("columns_present") or [],
            "missing_columns": base.get("missing_columns") or [], "warnings": [], "groups": [],
        }
    keep_fields = ("id", "founder", "gen", "parent", "birth_h", "end_h", "complete",
                   "divided", "death_cause", "estimated", "cycle_h", "phases", "transitions",
                   "windowed", "window_start_h", "window_end_h", "complete_original")
    groups_out = []
    for sel in selections or []:
        if not isinstance(sel, dict):
            continue
        t0 = sel.get("t0")
        t1 = sel.get("t1")
        filtered = _filter_cells_for_selection(base, t0=t0, t1=t1, region=None)
        cells_trimmed = [{k: c.get(k) for k in keep_fields if k in c} for c in filtered["cells"]]
        groups_out.append({
            "key": str(sel.get("key") or ""),
            "label": str(sel.get("label") or ""),
            "region_applied": False,
            "t0": filtered["tf_from"] if sel.get("t0") is not None else None,
            "t1": filtered["tf_to"] if sel.get("t1") is not None else None,
            "timeframe": {
                "from_h": filtered["tf_from"], "to_h": filtered["tf_to"],
                "filtered": filtered["has_tf"], "region_applied": False,
            },
            "n_cells_all": filtered["n_cells_all"],
            "cells": cells_trimmed,
            "summary": _summary_for_cells(filtered["cells"], base["medians"]),
            "warnings": filtered["warnings"],
        })
    return {
        "available": True, "reason": None, "slug": slug,
        "duration_h": float(base["duration"]),
        "columns_present": base["columns_present"], "missing_columns": [],
        "warnings": list(base.get("warnings") or []), "groups": groups_out,
    }


def analyze_spatial_selections(result_dir, slug=None, selections=None):
    """Analyse multiple region/time-window selections from one parsed snapshot table.

    Returns per-group lightweight cell timings and summaries for the frontend
    comparison charts.
    """
    base = _load_base_analysis(result_dir, slug)
    if not base.get("ok"):
        return {
            "available": False,
            "reason": base.get("reason", "result unavailable"),
            "slug": slug,
            "duration_h": None,
            "columns_present": base.get("columns_present") or [],
            "missing_columns": base.get("missing_columns") or [],
            "warnings": [],
            "groups": [],
        }
    keep_fields = ("id", "founder", "gen", "parent", "birth_h", "end_h", "complete",
                   "divided", "death_cause", "estimated", "cycle_h", "phases", "transitions",
                   "windowed", "window_start_h", "window_end_h", "complete_original")
    groups_out = []
    for sel in selections or []:
        if not isinstance(sel, dict):
            continue
        region = sel.get("region") if isinstance(sel.get("region"), dict) else None
        t0 = sel.get("t0")
        t1 = sel.get("t1")
        filtered = _filter_cells_for_selection(base, t0=t0, t1=t1, region=region)
        cells_trimmed = []
        for c in filtered["cells"]:
            cells_trimmed.append({k: c.get(k) for k in keep_fields if k in c})
        groups_out.append({
            "key": str(sel.get("key") or ""),
            "label": str(sel.get("label") or ""),
            "region_applied": filtered["region_applied"],
            "t0": filtered["tf_from"] if sel.get("t0") is not None else None,
            "t1": filtered["tf_to"] if sel.get("t1") is not None else None,
            "timeframe": {
                "from_h": filtered["tf_from"],
                "to_h": filtered["tf_to"],
                "filtered": filtered["has_tf"],
                "region_applied": filtered["region_applied"],
            },
            "n_cells_all": filtered["n_cells_all"],
            "cells": cells_trimmed,
            "summary": _summary_for_cells(filtered["cells"], base["medians"]),
            "warnings": filtered["warnings"],
        })
    return {
        "available": True,
        "reason": None,
        "slug": slug,
        "duration_h": float(base["duration"]),
        "columns_present": base["columns_present"],
        "missing_columns": [],
        "warnings": list(base.get("warnings") or []),
        "groups": groups_out,
    }


# ------------------------------------------------------------------ self-test
def _write_synthetic_result(root):
    os.makedirs(root, exist_ok=True)
    fields = [
        "step", "time_h", "id", "type", "founder", "gen", "parent",
        "x", "y", "z", "cMyc", "Cdh1", "cycA", "cycB", "cycE", "Mass",
    ]
    rows = []

    def profile(t_rel):
        # Cycle: G1 4 h, S 3 h (G1S=4, SG2=7), G2 2 h (G2M=9), M 1 h (M=10).
        if t_rel < 4:
            cdh1 = 1.0
        elif t_rel == 4:
            cdh1 = 0.4
        else:
            cdh1 = 0.05
        if t_rel < 4:
            cyca = 1.0 + 0.5 * t_rel
        elif t_rel < 5:
            cyca = 5.0
        elif t_rel < 6:
            cyca = 7.0
        elif t_rel < 7:
            cyca = 9.5
        elif t_rel <= 8:
            cyca = 10.0
        else:
            cyca = 4.0
        if t_rel < 7:
            cycb = 0.5 + 0.1 * t_rel
        elif t_rel < 8:
            cycb = 2.0
        elif t_rel < 9:
            cycb = 3.5
        elif t_rel == 9:
            cycb = 5.0
        else:
            cycb = 1.0
        return cdh1, cyca, cycb, 0.2, 1.0 + 0.05 * min(t_rel, 10)

    def add_row(step, t, cid, founder, gen, parent, markers):
        cdh1, cyca, cycb, cyce, mass = markers
        rows.append([
            step, t, cid, "tumour", founder, gen, parent,
            0.0, 0.0, 0.0, 0.1, cdh1, cyca, cycb, cyce, mass,
        ])

    # Cell 1 (founder 1): complete cycle born at 0, divides at 10.0.
    # Snapshots at t=0..9 (alive at macro-step boundaries).
    for t in range(0, 10):
        add_row(t, float(t), 1, 1, 1, 0, profile(float(t)))
    # Cell 2 (founder 2): born 0, dies at 2.5 in G1 before finishing cycle.
    for t in range(0, 3):
        add_row(t, float(t), 2, 2, 1, 0, (1.0, 1.0 + 0.2 * t, 0.4, 0.2, 1.0))
    # Daughter of cell 1: born at 10.0 (gen 2), still alive at observation end 14 h,
    # truncated in S phase (cycA still rising => SG2/G2M not observed).
    for t in range(10, 15):
        rel = float(t - 10)
        markers = profile(rel)
        # Only G1S at rel=4 observed; cycA rising to the end so no observed peak.
        cdh1 = 1.0 if rel < 4 else 0.4
        cyca = 1.0 + 1.75 * rel
        cycb = 0.5
        add_row(t, float(t), 3, 1, 2, 1, (cdh1, cyca, cycb, 0.2, 1.0 + 0.05 * rel))

    with open(os.path.join(root, "snapshots.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(fields)
        w.writerows(rows)

    with open(os.path.join(root, "events.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["time_h", "id", "parent", "event", "cause", "gen", "founder"])
        w.writerow([10.0, 1, 0, "division", "", 1, 1])
        w.writerow([2.5, 2, 0, "death", "mito", 1, 2])

    with open(os.path.join(root, "metadata.json"), "w", encoding="utf-8") as f:
        json.dump({"duration_h": 14.0, "kind": "spatial"}, f)
    return root


def _self_test():
    # Public transition helper in minutes with notebook-style timestamps.
    tmin = [0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600]
    series = {
        "Cdh1": [1, 1, 1, 1, 0.4, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05],
        "cycA": [1, 2, 3, 4, 5, 7, 9.5, 10, 10, 4, 4],
        "cycB": [0.5] * 7 + [2, 3.5, 5, 1],
        "cycE": [0.2] * 11,
        "Mass": [1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0],
    }
    tr = get_cc_transitions(tmin, series, time_unit="minutes")
    assert abs(tr["G1S_t"] - 4.0) < 1e-9, tr
    assert abs(tr["SG2_t"] - 7.0) < 1e-9, tr
    assert abs(tr["G2M_t"] - 9.0) < 1e-9, tr
    assert abs(tr["M_t"] - 10.0) < 1e-9, tr
    assert abs(tr["phases"]["G1"] - 4.0) < 1e-9, tr

    with tempfile.TemporaryDirectory(prefix="cc_test_") as td:
        rdir = _write_synthetic_result(os.path.join(td, "syn"))
        res = analyze_spatial_result(rdir, slug="syn")
        assert res["available"] is True, res
        assert res["reason"] is None
        # JSON serialisability
        json.dumps(res)

        by_id = {c["id"]: c for c in res["cells"]}
        assert set(by_id) == {1, 2, 3}, by_id.keys()
        c1 = by_id[1]
        assert c1["complete"] is True and c1["divided"] is True
        assert c1["estimated"] is False and c1["estimated_phases"] == []
        assert abs(c1["phases"]["G1"] - 4.0) < 1e-9
        assert abs(c1["phases"]["S"] - 3.0) < 1e-9
        assert abs(c1["phases"]["G2"] - 2.0) < 1e-9
        assert abs(c1["phases"]["M"] - 1.0) < 1e-9
        assert abs(c1["cycle_h"] - 10.0) < 1e-9
        assert abs(c1["transitions"]["G1S_t"] - 4.0) < 1e-9
        assert abs(c1["transitions"]["SG2_t"] - 7.0) < 1e-9
        assert abs(c1["transitions"]["G2M_t"] - 9.0) < 1e-9
        assert abs(c1["transitions"]["M_t"] - 10.0) < 1e-9

        c2 = by_id[2]
        assert c2["complete"] is False and c2["divided"] is False
        assert c2["death_cause"] == "mito"
        assert c2["estimated"] is True
        assert set(c2["estimated_phases"]) == {"G1", "S", "G2", "M"}

        c3 = by_id[3]
        assert c3["complete"] is False and c3["divided"] is False
        assert c3["parent"] == 1 and c3["gen"] == 2 and c3["founder"] == 1
        assert abs(c3["birth_h"] - 10.0) < 1e-9
        assert c3["estimated"] is True
        # G1 observed (G1S at rel 4h); S/G2/M estimated from complete-cell medians.
        assert set(c3["estimated_phases"]) == {"S", "G2", "M"}, c3["estimated_phases"]
        assert abs(c3["phases"]["G1"] - 4.0) < 1e-9
        assert abs(c3["phases"]["S"] - 3.0) < 1e-9
        assert abs(c3["transitions"]["M_t"] - 10.0) < 1e-9

        s = res["summary"]
        assert s["n_complete"] == 1
        assert s["n_cells"] == 3
        assert s["G1"]["n"] == 1 and abs(s["G1"]["mean"] - 4.0) < 1e-9
        assert abs(s["total"]["mean"] - 10.0) < 1e-9
        assert s["G1"]["sd"] == 0.0
        assert s["by_founder"]["1"]["n_complete"] == 1

        # Frames: t=0 has cells 1 & 2 in G1; t=14 has cell 3 at exact G1/S boundary => S.
        f0 = res["frames"][0]
        assert abs(f0["time_h"]) < 1e-9
        assert f0["counts"]["G1"] == 2 and f0["n"] == 2
        f14 = [f for f in res["frames"] if abs(f["time_h"] - 14.0) < 1e-9][0]
        assert f14["counts"]["S"] == 1, f14
        assert f14["n_estimated"] == 1
        for fr in res["frames"]:
            if fr["n"]:
                assert abs(sum(fr["fractions"].values()) - 1.0) < 1e-9

        hm = {h["id"]: h for h in res["heatmap_cells"]}
        assert [sg["phase"] for sg in hm[1]["segments"]] == ["G1", "S", "G2", "M"]
        assert abs(hm[1]["segments"][0]["end_h"] - 4.0) < 1e-9
        assert abs(hm[1]["segments"][-1]["end_h"] - 10.0) < 1e-9
        assert [sg["phase"] for sg in hm[3]["segments"]] == ["G1"]

        # Old-style result without marker columns must fail gracefully.
        olddir = os.path.join(td, "old")
        os.makedirs(olddir)
        with open(os.path.join(olddir, "snapshots.csv"), "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["step", "time_h", "id", "type", "founder", "gen", "parent", "x", "y", "z", "cMyc", "cCytoC"])
            w.writerow([0, 0.0, 1, "tumour", 1, 1, 0, 0, 0, 0, 0.1, 0.0])
        oldres = analyze_spatial_result(olddir, slug="old")
        assert oldres["available"] is False
        assert "missing required cell-cycle marker columns" in oldres["reason"]
        json.dumps(oldres)

        missing = analyze_spatial_result(os.path.join(td, "nope"))
        assert missing["available"] is False

    print("cellcycle.py self-test passed")


if __name__ == "__main__":
    _self_test()
