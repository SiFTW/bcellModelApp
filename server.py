#!/usr/bin/env python3
"""B-cell multiscale modelling web app (stdlib only — no pip dependencies).

Serves the static frontend (app/static/), a JSON API for previous results,
model definitions, curve/treatment presets, spatial arrangements and a
single-concurrent job queue that runs Julia (bulk driver or spatial engine).

Resource guardrails (protect other users of the machine):
- at most ONE job runs at a time;
- cores requested by the user are clamped to BCELLAPP_MAX_CORES (default 16)
  and to os.cpu_count()-4 so the machine is never saturated;
- per-job RSS limit (default 20 GiB, BCELLAPP_MEM_LIMIT_GB): exceeding jobs
  are terminated;
- per-job disk limit (default 10 GiB, BCELLAPP_JOB_DISK_GB) and a total
  data/jobs cap (default 200 GiB, BCELLAPP_JOBS_DISK_GB): exceeding jobs are
  terminated / new jobs rejected.
Progress: the worker polls output files (summary/series row counts, STEP log
lines) and estimates fraction + ETA, exposed at GET /api/jobs/<id>.
"""
import base64
import concurrent.futures
import copy
import csv
import glob
import gzip
import hmac
import io
import json
import math
import os
import queue
import re
import secrets
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import urllib.parse
import zipfile

try:
    import cellcycle as cellcycle_mod
except Exception:
    cellcycle_mod = None
try:
    import notebook_analyses as notebook_analyses_mod
except Exception:
    notebook_analyses_mod = None
try:
    import model_graph as model_graph_mod
except Exception:
    model_graph_mod = None
try:
    import diagram_analysis as diagram_analysis_mod
except Exception:
    diagram_analysis_mod = None
try:
    import cohort as cohort_mod
except Exception:
    cohort_mod = None
try:
    from sandbox import client as sandbox_client_mod
    from sandbox import common as sandbox_common_mod
except Exception:
    sandbox_client_mod = None
    sandbox_common_mod = None
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(APP_ROOT, "app", "static")
JULIA_DIR = os.path.join(APP_ROOT, "julia")
DATA_DIR = os.path.join(APP_ROOT, "data")
RESULTS_DIR = os.path.join(DATA_DIR, "results")
JOBS_DIR = os.path.join(DATA_DIR, "jobs")
MODELS_DIR = os.path.join(DATA_DIR, "models")
PUBLISHED_MODELS_DIR = os.path.join(DATA_DIR, "published_models")
PUBLISHED_RESULTS_DIR = os.path.join(DATA_DIR, "published_results")
PUBLISHED_RESULTS_PATH = os.path.join(PUBLISHED_RESULTS_DIR, "catalog.json")
PUBLISHED_REPRO_DIR = os.path.join(PUBLISHED_RESULTS_DIR, "reproduced")
def _default_julia_bin():
    """Prefer the pinned lab Julia 1.13.5 when present, else Julia on PATH."""
    legacy = os.path.expanduser("~/juliaModel_fast/julia-1.13.5/bin/julia")
    if os.path.isfile(legacy) and os.access(legacy, os.X_OK):
        return legacy
    return shutil.which("julia") or "julia"


JULIA_BIN = os.environ.get("BCELLAPP_JULIA") or _default_julia_bin()
HOST = os.environ.get("BCELLAPP_HOST", "127.0.0.1")
PORT = int(os.environ.get("BCELLAPP_PORT", "8030"))

CPU = os.cpu_count() or 4
MAX_CORES_HARD = int(os.environ.get("BCELLAPP_MAX_CORES", "16"))
MAX_CORES = max(1, min(MAX_CORES_HARD, CPU - 4 if CPU > 8 else CPU))
MEM_LIMIT_GB = float(os.environ.get("BCELLAPP_MEM_LIMIT_GB", "20"))
JOB_DISK_LIMIT_GB = float(os.environ.get("BCELLAPP_JOB_DISK_GB", "10"))
JOBS_DISK_LIMIT_GB = float(os.environ.get("BCELLAPP_JOBS_DISK_GB", "200"))
# Password for admin-only result/dataset deletion. There is no built-in default:
# set BCELLAPP_ADMIN_PASSWORD in the environment (or systemd EnvironmentFile).
ADMIN_PASSWORD = os.environ.get("BCELLAPP_ADMIN_PASSWORD", "")

# Optional isolated Julia sandbox (sandbox/spawner.py).  When both values are
# configured, every Julia process is submitted to the spawner instead of being
# launched on the web-server host.  Local execution remains the default so the
# app still runs on a development workstation without Docker.
SANDBOX_URL = os.environ.get("BCELLAPP_SANDBOX_SPAWNER_URL", "").strip()
SANDBOX_TOKEN = os.environ.get("BCELLAPP_SANDBOX_TOKEN", "").strip()
SANDBOX_WORKERS_RAW = os.environ.get("BCELLAPP_SANDBOX_WORKERS", "").strip()
SANDBOX_WORKERS_FILE = os.environ.get("BCELLAPP_SANDBOX_WORKERS_FILE", "").strip()
SANDBOX_CONFIG_ERROR = None


def parse_sandbox_workers(raw="", token_default="", path=""):
    """Parse multi-worker config (JSON list or name|url|token;... / file).

    JSON entries are objects with name, url and optional token (token_default
    fallback).  The compact form is ``name|url|token;name2|url2|token2``; the
    third field may be omitted when a shared token is supplied.
    """
    text = str(raw or "").strip()
    if not text and path:
        with open(str(path), encoding="utf-8") as f:
            text = f.read().strip()
    if not text:
        return [], None
    entries = []
    try:
        if text.lstrip().startswith("["):
            arr = json.loads(text)
            if not isinstance(arr, list):
                raise ValueError("workers JSON must be a list")
            for item in arr:
                if not isinstance(item, dict):
                    raise ValueError("each worker must be an object")
                entries.append({
                    "name": str(item.get("name") or "").strip(),
                    "url": str(item.get("url") or "").strip().rstrip("/"),
                    "token": str(item.get("token") or token_default or "").strip(),
                })
        else:
            for part in text.split(";"):
                part = part.strip()
                if not part:
                    continue
                bits = [b.strip() for b in part.split("|")]
                if len(bits) < 2 or len(bits) > 3:
                    raise ValueError("expected name|url|token entry")
                entries.append({
                    "name": bits[0],
                    "url": bits[1].rstrip("/"),
                    "token": (bits[2] if len(bits) == 3 and bits[2] else str(token_default or "")).strip(),
                })
    except (ValueError, json.JSONDecodeError) as e:
        return [], "invalid BCELLAPP_SANDBOX_WORKERS: %s" % (e,)
    seen = set()
    for i, w in enumerate(entries):
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", w["name"] or ""):
            return [], "invalid sandbox worker name at entry %d" % (i + 1,)
        if w["name"] in seen:
            return [], "duplicate sandbox worker name: %s" % (w["name"],)
        seen.add(w["name"])
        if not re.match(r"^https?://[^/\s]+", w["url"] or ""):
            return [], "invalid URL for sandbox worker %s" % (w["name"],)
        if not w["token"]:
            return [], "missing token for sandbox worker %s" % (w["name"],)
    return entries, None


try:
    if SANDBOX_WORKERS_RAW or SANDBOX_WORKERS_FILE:
        SANDBOX_WORKERS, SANDBOX_CONFIG_ERROR = parse_sandbox_workers(
            SANDBOX_WORKERS_RAW, SANDBOX_TOKEN, SANDBOX_WORKERS_FILE)
    elif SANDBOX_URL and SANDBOX_TOKEN:
        SANDBOX_WORKERS = [{"name": "default", "url": SANDBOX_URL.rstrip("/"), "token": SANDBOX_TOKEN}]
    else:
        SANDBOX_WORKERS = []
except Exception as _sandbox_cfg_e:  # noqa: BLE001
    SANDBOX_WORKERS = []
    SANDBOX_CONFIG_ERROR = str(_sandbox_cfg_e)
try:
    SANDBOX_TIMEOUT_S = int(os.environ.get("BCELLAPP_SANDBOX_TIMEOUT_S", str(4 * 3600)))
except (TypeError, ValueError):
    SANDBOX_TIMEOUT_S = 4 * 3600
try:
    SANDBOX_MEM_LIMIT_MB = int(os.environ.get("BCELLAPP_SANDBOX_MEM_MB", str(int(MEM_LIMIT_GB * 1024))))
except (TypeError, ValueError):
    SANDBOX_MEM_LIMIT_MB = int(MEM_LIMIT_GB * 1024)
try:
    SANDBOX_WORK_MB = int(os.environ.get("BCELLAPP_SANDBOX_WORK_MB", "4096"))
except (TypeError, ValueError):
    SANDBOX_WORK_MB = 4096
try:
    SANDBOX_OUTPUT_LIMIT_MB = int(os.environ.get("BCELLAPP_SANDBOX_OUTPUT_MB", "512"))
except (TypeError, ValueError):
    SANDBOX_OUTPUT_LIMIT_MB = 512
try:
    SANDBOX_PIDS_LIMIT = int(os.environ.get("BCELLAPP_SANDBOX_PIDS_LIMIT", "256"))
except (TypeError, ValueError):
    SANDBOX_PIDS_LIMIT = 256
_SANDBOX_CLIENT = None
_SANDBOX_CLIENT_LOCK = threading.Lock()

import importer as importer_mod  # noqa: E402


def sandbox_mode_enabled():
    return bool(SANDBOX_WORKERS and not SANDBOX_CONFIG_ERROR and sandbox_client_mod is not None)


def _get_sandbox_client():
    global _SANDBOX_CLIENT
    if not sandbox_mode_enabled():
        raise RuntimeError("Julia sandbox is not configured")
    with _SANDBOX_CLIENT_LOCK:
        if _SANDBOX_CLIENT is None:
            if len(SANDBOX_WORKERS) == 1:
                w = SANDBOX_WORKERS[0]
                _SANDBOX_CLIENT = sandbox_client_mod.SandboxClient(
                    w["url"], w["token"], default_timeout_s=SANDBOX_TIMEOUT_S)
                _SANDBOX_CLIENT.worker_name = w["name"]
            else:
                _SANDBOX_CLIENT = sandbox_client_mod.SandboxPool(
                    SANDBOX_WORKERS, default_timeout_s=SANDBOX_TIMEOUT_S)
        return _SANDBOX_CLIENT


def _sandbox_rewrite_path(value, jobdir):
    """Map an absolute path under the host jobdir to /work inside the container."""
    if not jobdir:
        return value
    job_real = os.path.realpath(jobdir)
    val = str(value)
    if val == jobdir or val == job_real:
        return "/work"
    for base in (jobdir, job_real):
        if val.startswith(base + os.sep):
            rel = os.path.relpath(val, base).replace(os.sep, "/")
            return "/work/" + rel
    return value


def _sandbox_env(env, jobdir=None):
    out = {}
    for k, v in (env or {}).items():
        vs = _sandbox_rewrite_path(str(v), jobdir)
        out[str(k)] = vs
    if sandbox_client_mod is not None:
        return sandbox_client_mod.validate_env(out)
    return out


def _sandbox_input_files(jobdir, config_path=None, config_arc="config.json", extra_files=None):
    """Gather config/model/callback files into {container-relative path: bytes}."""
    files = {}
    if config_path:
        with open(config_path, "rb") as f:
            files[config_arc] = f.read()
    for arc, host in (extra_files or {}).items():
        if host and os.path.isfile(host) and not os.path.islink(host):
            with open(host, "rb") as f:
                files[arc] = f.read()
    model_dir = os.path.join(jobdir, "moduleDefinitionFiles") if jobdir else None
    if model_dir and os.path.isdir(model_dir):
        for root, dirs, names in os.walk(model_dir, followlinks=False):
            dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d))]
            for fn in names:
                src = os.path.join(root, fn)
                if os.path.islink(src) or not os.path.isfile(src):
                    continue
                rel = os.path.relpath(src, model_dir).replace(os.sep, "/")
                with open(src, "rb") as f:
                    files["moduleDefinitionFiles/" + rel] = f.read()
    cbk = os.path.join(jobdir, "custom_callbacks.jl") if jobdir else None
    if cbk and os.path.isfile(cbk):
        with open(cbk, "rb") as f:
            files["custom_callbacks.jl"] = f.read()
    return files


def _sandbox_process(kind, files, env, log_file, jobdir=None, outdir=None, status=None,
                     timeout_s=None, cpus=None, want_output=None, work_mb=None):
    client = _get_sandbox_client()
    if work_mb is None:
        work_mb = SANDBOX_WORK_MB
    if cpus is None:
        try:
            cpus = int((status or {}).get("resources", {}).get("cores", 1))
        except (TypeError, ValueError):
            cpus = 1
    cpus = max(1, min(int(cpus), 16))
    if want_output is None:
        want_output = bool(outdir)
    return sandbox_client_mod.SandboxProcess(
        client, kind, files, _sandbox_env(env, jobdir), log_file,
        outdir=outdir, timeout_s=timeout_s or SANDBOX_TIMEOUT_S,
        mem_limit_mb=SANDBOX_MEM_LIMIT_MB, cpus=cpus, pids_limit=SANDBOX_PIDS_LIMIT,
        work_mb=work_mb, output_limit_mb=SANDBOX_OUTPUT_LIMIT_MB,
        want_output=want_output,
    )


def _record_sandbox_server(status, proc):
    """Record which sandbox worker is currently running the job's process."""
    if not isinstance(status, dict) or not getattr(proc, "is_sandbox", False):
        return
    worker = getattr(proc, "worker", None)
    if not worker:
        return
    progress = status.get("progress")
    if not isinstance(progress, dict):
        progress = {}
        status["progress"] = progress
    progress["server"] = str(worker)


def _clear_progress_server(status):
    progress = status.get("progress") if isinstance(status, dict) else None
    if isinstance(progress, dict):
        progress.pop("server", None)

ZERO_CURVE = [[0, 0], [100000, 0]]
PACKAGED_CPG_CURVE = [[0, 1], [4320, 1], [4321, 0], [8640, 0]]
PACKAGED_BCR_CURVE = [[0, 0.103], [4320, 0.103], [4321, 0], [8640, 0]]
CURVE_PRESETS = {
    "TLR": {
        "none": {"SS": ZERO_CURVE, "TC": ZERO_CURVE},
        "CpG": {"SS": ZERO_CURVE, "TC": PACKAGED_CPG_CURVE},
    },
    "BCR": {
        "none": {"SS": ZERO_CURVE, "TC": ZERO_CURVE},
        "BCR": {"SS": ZERO_CURVE, "TC": PACKAGED_BCR_CURVE},
    },
    "NIK": {
        "baseline (0.75)": {"SS": [[0, 0.75], [100000, 0.75]], "TC": [[0, 0.75], [100000, 0.75]]},
        "on (0)": {"SS": ZERO_CURVE, "TC": ZERO_CURVE},
    },
}

# Built-in spatial treatments (mirror julia/src/spatial.jl TREATMENTS).
TREATMENT_PRESETS = [
    {"name": "none", "start_h": 0, "targets": [], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.0, "div_suppress": 0.0},
    {"name": "venetoclax", "start_h": 0, "targets": [["k1_bcl2Exp-linking", 0.1]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.0, "div_suppress": 0.0},
    {"name": "rchop", "start_h": 0, "targets": [["k1_109_IC-apoptosis-new", 3.0], ["k1_111_IC-apoptosis-new", 3.0], ["k1_113_IC-apoptosis-new", 3.0], ["k1_bcl2Exp-linking", 0.5], ["k1_mcl1Exp-linking", 0.5], ["k1_bclxlExp-linking", 0.5]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.008, "div_suppress": 0.7},
    {"name": "rchop_ven", "start_h": 0, "targets": [["k1_109_IC-apoptosis-new", 3.0], ["k1_111_IC-apoptosis-new", 3.0], ["k1_113_IC-apoptosis-new", 3.0], ["k1_bcl2Exp-linking", 0.05], ["k1_mcl1Exp-linking", 0.5], ["k1_bclxlExp-linking", 0.5]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.008, "div_suppress": 0.7},
    {"name": "pola_rchp", "start_h": 0, "targets": [["k1_109_IC-apoptosis-new", 3.0], ["k1_111_IC-apoptosis-new", 3.0], ["k1_113_IC-apoptosis-new", 3.0], ["k1_bcl2Exp-linking", 0.5], ["k1_mcl1Exp-linking", 0.5], ["k1_bclxlExp-linking", 0.5]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.012, "div_suppress": 0.15},
    {"name": "nikinh", "start_h": 0, "targets": [], "bcr_scale": 1.0, "nik_scale": 0.05, "hazard_h": 0.0, "div_suppress": 0.0},
    {"name": "nikinh_ven", "start_h": 0, "targets": [["k1_bcl2Exp-linking", 0.1]], "bcr_scale": 1.0, "nik_scale": 0.05, "hazard_h": 0.0, "div_suppress": 0.0},
]
BUILTIN_TREATMENTS = {t["name"] for t in TREATMENT_PRESETS}
DEFAULT_SPATIAL_PRESET = "cd40_feeder_well3d"
ARRANGEMENT_META = {
    "cd40_feeder_well3d": {
        "label": "CD40 feeder layer + suspension tumour cells (3D)",
        "description": "Default 3D well-bottom co-culture: CD40 feeder monolayer (CD40L source) flush at the simulation bottom boundary z = -300 µm (no room for tumour below it) with suspension tumour cells layered ~24-31 µm above it, inside the CD40 contact-signalling range.",
        "default": True,
        "default_z": -285.0,
    },
}


def clamp_cores(requested):
    try:
        c = int(requested)
    except (TypeError, ValueError):
        c = 8
    return max(1, min(c, MAX_CORES))


def _spec_bool(value, default=True):
    """Interpret JSON/string booleans from job specs (default when missing/None)."""
    if value is None:
        return bool(default)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        s = value.strip().lower()
        if s in ("1", "true", "yes", "on"):
            return True
        if s in ("0", "false", "no", "off", ""):
            return False
        return bool(default)
    return bool(value)


def dir_size_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


_disk_size_cache = {}
_disk_size_lock = threading.Lock()


def _dir_disk_bytes_cached(path, anchor=None):
    """Directory size with a light cache keyed by an anchor file's mtime/size."""
    try:
        st = os.stat(path)
        key = None
        if anchor:
            ast = os.stat(anchor)
            key = (path, ast.st_mtime_ns, ast.st_size)
        else:
            key = (path, st.st_mtime_ns)
        with _disk_size_lock:
            hit = _disk_size_cache.get(key)
        if hit is not None:
            return hit
        total = dir_size_bytes(path)
        with _disk_size_lock:
            if len(_disk_size_cache) > 4000:
                _disk_size_cache.clear()
            _disk_size_cache[key] = total
        return total
    except OSError:
        return 0


def _attach_result_disk(entries):
    if not isinstance(entries, list):
        return entries
    for ent in entries:
        if not isinstance(ent, dict):
            continue
        slug = ent.get("slug")
        if slug and slug_ok(slug):
            d = os.path.join(RESULTS_DIR, slug)
            if os.path.isdir(d):
                ent["disk_bytes"] = _dir_disk_bytes_cached(d, os.path.join(d, "metadata.json"))
            else:
                ent["disk_bytes"] = 0
    return entries


def process_rss_gb(pid):
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return float(line.split()[1]) / 1024 / 1024
    except (OSError, ValueError, IndexError):
        pass
    return None


def _proc_rss_gb(proc):
    """Return current memory in GiB for a local or sandbox process."""
    if getattr(proc, "is_sandbox", False):
        try:
            rss = float(getattr(proc, "rss_gb", None))
        except (TypeError, ValueError):
            return None
        return rss if math.isfinite(rss) and rss >= 0 else None
    return process_rss_gb(getattr(proc, "pid", 0))


def slug_ok(s):
    """Validate a result/dataset slug: no leading dot, no traversal segments."""
    s = str(s or "")
    return bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}", s)) and ".." not in s


def model_id_ok(s):
    """Validate a model id used as a directory name under data/models."""
    s = str(s or "")
    return bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}", s)) and ".." not in s


def _atomic_write_text(path, text, encoding="utf-8"):
    """Write a file via a unique temporary in the same directory then os.replace."""
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding=encoding) as f:
            f.write(text)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------- frames cache
_frames_cache = {}
_frames_lock = threading.Lock()
_cellcycle_cache = {}
_cellcycle_lock = threading.Lock()

_CYCLE_MARKER_NAMES = ("Cdh1", "cycA", "cycB", "cycE", "Mass")

def _meta_replicates(meta):
    try:
        return max(1, int((meta or {}).get("replicates") or 1))
    except (TypeError, ValueError):
        return 1


def _read_csv_numeric_table(path):
    with open(path, newline="", encoding="utf-8-sig") as f:
        r = list(csv.reader(f))
    if not r:
        return [], []
    cols = [str(c or "").strip() for c in r[0]]
    rows = []
    for row in r[1:]:
        vals = []
        for v in row:
            if v in ("", None):
                vals.append(None)
            else:
                try:
                    x = float(v)
                except (TypeError, ValueError):
                    vals.append(None)
                    continue
                vals.append(None if (x != x or x in (float("inf"), float("-inf"))) else x)
        rows.append(vals)
    return cols, rows


def _series_table_with_errors(rdir):
    """Load series.csv and merge cell-SD/replicate-SD columns from species_series.csv."""
    p = os.path.join(rdir, "series.csv")
    cols, rows = _read_csv_numeric_table(p) if os.path.isfile(p) else ([], [])
    if not cols:
        return cols, rows
    sp = os.path.join(rdir, "species_series.csv")
    if not os.path.isfile(sp):
        return cols, rows
    scols, srows = _read_csv_numeric_table(sp)
    if not scols:
        return cols, rows
    ti = 0
    for nm in ("time_h", "time", "t_h", "t"):
        if nm in cols:
            ti = cols.index(nm)
            break
    sti = 0
    for nm in ("time_h", "time", "t_h", "t"):
        if nm in scols:
            sti = scols.index(nm)
            break
    def tkey(v):
        try:
            return round(float(v), 8)
        except (TypeError, ValueError):
            return None
    smap = {}
    for sr in srows:
        if len(sr) > sti and sr[sti] is not None:
            smap[tkey(sr[sti])] = sr
    existing = set(cols)
    add_cols = []
    for c in scols:
        if c in existing:
            continue
        if c.startswith("sd_") and ("mean_" + c[3:]) in existing:
            add_cols.append(c)
        elif c.startswith("rep_sd_") and c[7:] in existing and c not in existing:
            add_cols.append(c)
    if not add_cols:
        return cols, rows
    col_src_idx = {c: scols.index(c) for c in add_cols}
    new_cols = cols + add_cols
    new_rows = []
    for row in rows:
        key = tkey(row[ti]) if ti < len(row) else None
        sr = smap.get(key)
        nr = list(row)
        for c in add_cols:
            idx = col_src_idx[c]
            nr.append(sr[idx] if sr is not None and idx < len(sr) else None)
        new_rows.append(nr)
    return new_cols, new_rows



def _csv_header(path):
    try:
        with open(path, newline="", encoding="utf-8-sig") as f:
            return next(csv.reader(f), [])
    except OSError:
        return []


_STEADY_CELLS_CACHE = {}


def _steady_cells_for_result(rdir):
    """Load per-cell t=0 steady-state values from optional steady_cells.csv.

    Returns {species_name: [numeric values]}. Rows without a usable cell value
    are skipped; files from older runs simply return {}."""
    p = os.path.join(rdir, "steady_cells.csv")
    try:
        st = os.stat(p)
    except OSError:
        return {}
    key = os.path.abspath(p)
    stamp = (st.st_mtime_ns, st.st_size)
    cached = _STEADY_CELLS_CACHE.get(key)
    if cached and cached[0] == stamp:
        return cached[1]
    out = {}
    try:
        with open(p, newline="", encoding="utf-8-sig") as f:
            r = csv.DictReader(f)
            fields = list(r.fieldnames or [])
            skip = {"cell", "id", "founder", "replicate", "rep", "time_h", "time"}
            cols = [c for c in fields if c and c not in skip]
            buckets = {c: [] for c in cols}
            for row in r:
                for c in cols:
                    raw = row.get(c)
                    if raw in (None, ""):
                        continue
                    try:
                        v = float(raw)
                    except (TypeError, ValueError):
                        continue
                    if v == v and v not in (float("inf"), float("-inf")):
                        buckets[c].append(v)
            out = {c: vals for c, vals in buckets.items() if vals}
    except OSError:
        out = {}
    if len(_STEADY_CELLS_CACHE) > 128:
        _STEADY_CELLS_CACHE.clear()
    _STEADY_CELLS_CACHE[key] = (stamp, out)
    return out


def _steady_values_for_var(rdir, var):
    cells = _steady_cells_for_result(rdir)
    if not cells:
        return []
    v = str(var or "")
    m = re.match(r"^mean_(.+)$", v)
    base = m.group(1) if m else re.sub(r"^(sd_|rep_sd_|rep_sd_mean_)", "", v)
    for cand in (v, base, "mean_" + base):
        if cand in cells:
            return cells[cand]
    return []


def _bulk_markers_available(rdir):
    for fname in ("species_series.csv", "series.csv"):
        p = os.path.join(rdir, fname)
        if not os.path.isfile(p):
            continue
        hdr = set(_csv_header(p))
        if all((m in hdr or ("mean_" + m) in hdr) for m in _CYCLE_MARKER_NAMES):
            return True
    return False


def _cellcycle_is_bulk_mode(rdir):
    meta = {}
    mp = os.path.join(rdir, "metadata.json")
    if os.path.isfile(mp):
        try:
            meta = json.load(open(mp))
        except Exception:
            meta = {}
    if str(meta.get("kind", "")).strip().lower() == "bulk":
        return True
    snap = os.path.join(rdir, "snapshots.csv")
    if not os.path.isfile(snap):
        return _bulk_markers_available(rdir) or str(meta.get("kind", "")).strip().lower() != "spatial"
    hdr = set(_csv_header(snap))
    if not all(m in hdr for m in _CYCLE_MARKER_NAMES) and _bulk_markers_available(rdir):
        return True
    return False


def _analyze_cellcycle_result(rdir, slug, t0=None, t1=None, region=None):
    if _cellcycle_is_bulk_mode(rdir):
        return cellcycle_mod.analyze_bulk_result(rdir, slug=slug, t0=t0, t1=t1, region=region)
    return cellcycle_mod.analyze_spatial_result(rdir, slug=slug, t0=t0, t1=t1, region=region)


def _analyze_cellcycle_selections(rdir, slug, selections):
    if _cellcycle_is_bulk_mode(rdir):
        return cellcycle_mod.analyze_bulk_selections(rdir, slug=slug, selections=selections)
    return cellcycle_mod.analyze_spatial_selections(rdir, slug=slug, selections=selections)


def _file_stamp(path):
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0)


def load_frames(slug):
    with _frames_lock:
        if slug in _frames_cache:
            return _frames_cache[slug]
    path = os.path.join(RESULTS_DIR, slug, "snapshots.csv")
    result = None
    if os.path.isfile(path):
        steps_map = {}
        types = []
        with open(path, newline="") as f:
            r = csv.DictReader(f)
            fields = []
            for c in r.fieldnames:
                if c not in ("step", "time_h", "id", "type", "founder", "gen", "parent", "x", "y", "z") and c not in fields:
                    fields.append(c)
            for row in r:
                th = float(row["time_h"])
                typ = row["type"]
                if typ not in types:
                    types.append(typ)
                concs = []
                for cname in fields:
                    v = row.get(cname, "")
                    try:
                        x = float(v) if v not in ("", None) else None
                        concs.append(None if (x is None or x != x or x in (float("inf"), float("-inf"))) else x)
                    except (ValueError, TypeError):
                        concs.append(None)
                try:
                    cell_id = int(float(row.get("id") or 0))
                except (TypeError, ValueError):
                    cell_id = 0
                cell = [float(row["x"]), float(row["y"]), float(row.get("z") or 0),
                        int(float(row["gen"])), types.index(typ)] + concs + [cell_id]
                steps_map.setdefault(th, []).append(cell)
        steps = sorted(steps_map)
        dim3 = any(abs(c[2]) > 1e-9 for fr in steps_map.values() for c in fr)
        result = {"steps": steps, "fields": fields, "types": types, "dim3": dim3,
                  "frames": [steps_map[s] for s in steps]}
    with _frames_lock:
        _frames_cache[slug] = result
    return result


# ---------------------------------------------------------------- jobs
job_queue = queue.Queue()
jobs_lock = threading.Lock()
transcode_lock = threading.Lock()


class JobCancelled(Exception):
    """Raised inside a running job when cancellation is requested."""


_JOB_RUNTIME_LOCK = threading.RLock()
_JOB_RUNTIME = {}
_JOB_LOG_LOCK = threading.Lock()


def _job_runtime(job_id):
    with _JOB_RUNTIME_LOCK:
        rt = _JOB_RUNTIME.get(job_id)
        if rt is None:
            rt = {"event": threading.Event(), "procs": []}
            _JOB_RUNTIME[job_id] = rt
        return rt


def _job_cancel_event(job_id):
    return _job_runtime(job_id)["event"]


def _clear_job_runtime(job_id):
    with _JOB_RUNTIME_LOCK:
        _JOB_RUNTIME.pop(job_id, None)


def _is_job_cancelled(job_id):
    rt = _job_runtime(job_id)
    if rt["event"].is_set():
        return True
    st = read_status(job_id)
    return bool(st and st.get("status") == "cancelled")


def _check_job_cancelled(job_id):
    if _is_job_cancelled(job_id):
        raise JobCancelled()


def _register_job_proc(job_id, proc):
    rt = _job_runtime(job_id)
    with _JOB_RUNTIME_LOCK:
        if proc not in rt["procs"]:
            rt["procs"].append(proc)
    if rt["event"].is_set():
        try:
            _terminate(proc)
        except Exception:
            pass


def _unregister_job_proc(job_id, proc):
    with _JOB_RUNTIME_LOCK:
        rt = _JOB_RUNTIME.get(job_id)
        if rt:
            try:
                rt["procs"].remove(proc)
            except ValueError:
                pass


def _terminate_job_procs(job_id):
    with _JOB_RUNTIME_LOCK:
        rt = _JOB_RUNTIME.get(job_id)
        procs = list(rt["procs"]) if rt else []
    for proc in procs:
        try:
            _terminate(proc)
        except Exception:
            pass


def _cohort_concurrency():
    try:
        n = int(os.environ.get("BCELLAPP_COHORT_CONCURRENCY", "3"))
    except (TypeError, ValueError):
        n = 3
    return max(1, min(n, 32))


def cancel_job(job_id):
    st = read_status(job_id)
    if not st:
        return None
    if st.get("status") in ("done", "failed", "cancelled"):
        return st
    rt = _job_runtime(job_id)
    rt["event"].set()
    st["status"] = "cancelled"
    st["error"] = "cancelled by user"
    st["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    progress = st.get("progress") if isinstance(st.get("progress"), dict) else {}
    progress["stage"] = "cancelled"
    progress["eta_seconds"] = 0
    progress["detail"] = "cancelled by user"
    st["progress"] = progress
    write_status(job_id, st)
    with _JOB_RUNTIME_LOCK:
        procs = list(rt["procs"])
    for proc in procs:
        try:
            _terminate(proc)
        except Exception:
            pass
    return st


def job_paths(job_id):
    d = os.path.join(JOBS_DIR, job_id)
    return d, os.path.join(d, "status.json")


def write_status(job_id, status):
    d, p = job_paths(job_id)
    os.makedirs(d, exist_ok=True)
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        json.dump(status, f, indent=1)
    os.replace(tmp, p)


def read_status(job_id):
    _d, p = job_paths(job_id)
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _job_cancel_token_path(job_id):
    d, _p = job_paths(job_id)
    return os.path.join(d, "cancel.token")


def write_job_cancel_token(job_id, token):
    p = _job_cancel_token_path(job_id)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.fchmod(fd, 0o600)
    except OSError:
        pass
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(str(token))
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass


def read_job_cancel_token(job_id):
    try:
        with open(_job_cancel_token_path(job_id), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def verify_job_cancel_token(job_id, provided):
    expected = read_job_cancel_token(job_id)
    if not expected or not provided:
        return False
    return hmac.compare_digest(str(expected), str(provided))


def list_jobs():
    out = []
    if os.path.isdir(JOBS_DIR):
        for jid in os.listdir(JOBS_DIR):
            st = read_status(jid)
            if st:
                out.append(st)
    out.sort(key=lambda s: s.get("created", ""), reverse=True)
    # queue positions for queued jobs
    pos = 0
    for st in out:
        if st.get("status") == "queued":
            pos += 1
            st["queue_position"] = pos
            st.setdefault("progress", {})["stage"] = "queued"
        else:
            st["queue_position"] = None
    return out


def julia_literal(v):
    if isinstance(v, str):
        return json.dumps(v)
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, list):
        return "[" + ", ".join(julia_literal(x) for x in v) + "]"
    if isinstance(v, dict):
        inner = ", ".join(f"{julia_literal(k)} => {julia_literal(val)}" for k, val in v.items())
        return f"Dict{{String,Any}}({inner})"
    return json.dumps(str(v))


def _extract_curve_points(raw):
    """Return [[t, v], ...] from either a raw point list or a UI curve object
    ({'points': [[t, v], ...], 'preset': ..., 'imported': ...})."""
    if isinstance(raw, dict):
        raw = raw.get("points")
    if not isinstance(raw, (list, tuple)):
        return []
    out = []
    for p in raw:
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            try:
                out.append([float(p[0]), float(p[1])])
            except (TypeError, ValueError):
                pass
    return out


def _normalize_curves_map(curves):
    out = {}
    if not isinstance(curves, dict):
        return out
    for sig, phases in curves.items():
        if not isinstance(phases, dict):
            continue
        norm = {}
        for ph in ("SS", "TC"):
            if ph in phases:
                norm[ph] = _extract_curve_points(phases.get(ph))
        if norm:
            out[str(sig)] = norm
    return out


def _normalize_spec_curves(spec):
    if not isinstance(spec, dict):
        return
    if isinstance(spec.get("curves"), dict):
        spec["curves"] = _normalize_curves_map(spec["curves"])
    for cond in spec.get("conditions") or []:
        if isinstance(cond, dict) and isinstance(cond.get("curves"), dict):
            cond["curves"] = _normalize_curves_map(cond["curves"])


def build_spatial_config(spec, jobdir, job_id, outdir, signal_parameters=None, sandbox=False):
    """Write a spatial.jl config file for this job; return its path."""
    curves = _normalize_curves_map(spec.get("curves", {}))
    def pts(sig, phase):
        return (curves.get(sig) or {}).get(phase) or []
    arr = spec.get("arrangement", {}) if isinstance(spec.get("arrangement", {}), dict) else {}
    preset_for_dim = str(arr.get("preset") or DEFAULT_SPATIAL_PRESET)
    if spec.get("mode") == "spatial":
        if arr.get("dim") is not None and str(arr.get("dim")).strip() != "":
            dim = int(arr.get("dim"))
        elif arr.get("kind") != "custom" and ("3d" in preset_for_dim.lower() or "organoid" in preset_for_dim.lower()):
            dim = 3
        else:
            dim = 2
    else:
        dim = 2
    cfg = {
        "runname": f"job-{job_id}",
        "outdir": "/work/output" if sandbox else outdir,
        "dim": dim,
        "grid": "cubic" if dim == 3 else "hex",
        "domain_um": 600.0, "pitch_um": 11.0,
        "n_tumour": int(spec.get("n_founders", 200)),
        "duration_h": float(spec.get("duration_h", 72)),
        "dt_min": 60.0, "divCV": float(spec.get("divCV", 0.072)),
        "seed": int(spec.get("seed", 123)), "max_cells": 4000, "max_gens": 25,
        "screen_autonomous": _spec_bool(spec.get("screen"), True),
        "tlr_curve": "none", "bcr_curve": "none", "c3d_bcr_boost": 0.0,
    }
    sig_curves = {}
    for sig_name, phases in curves.items():
        if not isinstance(phases, dict):
            continue
        ss_pts = _extract_curve_points(phases.get("SS"))
        tc_pts = _extract_curve_points(phases.get("TC"))
        if ss_pts or tc_pts:
            sig_curves[str(sig_name)] = {"SS": ss_pts, "TC": tc_pts}
    if sig_curves:
        cfg["signal_curves"] = sig_curves
    if signal_parameters:
        cfg["signal_parameters"] = {str(k): str(v) for k, v in signal_parameters.items()}
    if spec.get("store_all_species"):
        cfg["store_all_species"] = True
    elif spec.get("store_species"):
        cfg["store_species"] = [str(s) for s in spec["store_species"]]
    for sig, sskey, tckey in [("TLR", "tlr_ss_points", "tlr_tc_points"),
                              ("BCR", "bcr_ss_points", "bcr_tc_points"),
                              ("NIK", "nik_ss_points", "nik_tc_points")]:
        if pts(sig, "SS"):
            cfg[sskey] = [list(p) for p in pts(sig, "SS")]
        if pts(sig, "TC"):
            cfg[tckey] = [list(p) for p in pts(sig, "TC")]
    # arrangement
    if arr.get("kind") == "custom":
        tpath = os.path.join(jobdir, "custom_template.csv")
        import random as _random
        rng = _random.Random(int(spec.get("seed", 123)))
        n = int(spec.get("n_founders", 200))
        with open(tpath, "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(["x_um", "y_um", "z_um", "type"])
            for _ in range(n):
                if dim == 3:
                    w.writerow([rng.uniform(-300, 300), rng.uniform(-300, 300), rng.uniform(-300, 300), "tumour"])
                else:
                    w.writerow([rng.uniform(-300, 300), rng.uniform(-300, 300), 0.0, "tumour"])
            for p in arr.get("points", []):
                x, y, z, typ = (list(p) + [0, "Tfh"])[:4]
                w.writerow([x, y, z, typ])
        cfg["template_csv"] = "/work/custom_template.csv" if sandbox else tpath
        cfg["archetype"] = "dispersed"
    else:
        preset_name = str(arr.get("preset") or DEFAULT_SPATIAL_PRESET)
        tfile = os.path.join(JULIA_DIR, "templates", preset_name + ".csv")
        if os.path.isfile(tfile):
            cfg["template_csv"] = ("/opt/bcell/julia/templates/" + preset_name + ".csv") if sandbox else tfile
        cfg["archetype"] = "dispersed"
    # treatment + mutations (mutations = param_mods from founder creation, excluded from screening)
    trt = spec.get("treatment", {})
    tname = trt.get("name", "none")
    targets = trt.get("targets", [])
    muts = {str(p): float(m) for p, m in spec.get("mutations", [])}
    if tname in BUILTIN_TREATMENTS:
        cfg["treatment"] = tname
        cfg["treatment_start_h"] = float(trt.get("start_h", 0))
        if muts:
            cfg["param_mods"] = muts
    elif targets:
        cfg["treatment"] = "none"
        cfg["treatment_start_h"] = 0.0
        cfg["param_mods"] = {**muts, **{str(p): float(m) for p, m in targets}}
    else:
        cfg["treatment"] = "none"
        cfg["treatment_start_h"] = 0.0
        if muts:
            cfg["param_mods"] = muts
    if muts:
        # engines use this to stop distributing mutated parameters across founders
        cfg["mutation_mods"] = muts
    path = os.path.join(jobdir, "spatial_config.jl")
    body = "cfg = " + julia_literal(cfg) + "\n"
    with open(path, "w") as f:
        f.write(body)
    return path


def tail_file(path, nbytes=262144):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            f.seek(max(0, size - nbytes))
            return f.read().decode(errors="replace")
    except OSError:
        return ""


def _conditions_from_spec(spec, job_id):
    """Normalise single- or multi-condition job specs into a list of condition dicts."""
    raw = spec.get("conditions")
    if isinstance(raw, list) and raw:
        out = []
        for i, c in enumerate(raw):
            if not isinstance(c, dict):
                c = {}
            name = str(c.get("name") or ("Condition %d" % (i + 1))).strip() or ("Condition %d" % (i + 1))
            curves = c.get("curves") if isinstance(c.get("curves"), dict) else {}
            treatment = c.get("treatment") if isinstance(c.get("treatment"), dict) else {}
            mutations = c.get("mutations") if isinstance(c.get("mutations"), list) else []
            out.append({"name": name, "curves": curves, "treatment": treatment, "mutations": mutations})
        return out, bool(len(out) > 1)
    cond_name = str(spec.get("condition_name") or "").strip()
    if not cond_name:
        cond_name = "Condition 1"
    return [{
        "name": cond_name,
        "curves": spec.get("curves") if isinstance(spec.get("curves"), dict) else {},
        "treatment": spec.get("treatment") if isinstance(spec.get("treatment"), dict) else {},
        "mutations": spec.get("mutations") if isinstance(spec.get("mutations"), list) else [],
    }], False


def _single_condition_spec(spec, index):
    """Return a single-condition job spec derived from a multi-condition job spec."""
    if not isinstance(spec, dict):
        return spec
    conds = spec.get("conditions")
    if not isinstance(conds, list) or not conds:
        return spec
    try:
        cond = conds[int(index)]
    except (IndexError, TypeError, ValueError):
        cond = {}
    if not isinstance(cond, dict):
        cond = {}
    out = dict(spec)
    out["curves"] = cond.get("curves") if isinstance(cond.get("curves"), dict) else {}
    out["treatment"] = cond.get("treatment") if isinstance(cond.get("treatment"), dict) else {}
    out["mutations"] = cond.get("mutations") if isinstance(cond.get("mutations"), list) else []
    out["condition_name"] = str(cond.get("name") or ("Condition %d" % (int(index) + 1)))
    out.pop("conditions", None)
    return out


def _run_cohort_job(job_id, spec, jobdir, outdir, logpath, env, status, t_start,
                    base_name, base_seed, model_manifest, model_dir, signal_parameters):
    """Run every patient of a cohort dataset sequentially and import one cohort result."""
    if cohort_mod is None:
        raise RuntimeError("cohort module unavailable")
    dsid = str(spec.get("cohort_dataset_id") or spec.get("dataset_id") or "").strip()
    if not dsid:
        raise ValueError("cohort_dataset_id is required for a cohort run")
    ds = cohort_mod.load_dataset(dsid)
    if not ds:
        raise ValueError("unknown cohort dataset: " + dsid)
    _pids = spec.get("cohort_patient_ids") or spec.get("patient_ids")
    if not isinstance(_pids, list) or not _pids:
        _pids = None
    ds, patients = cohort_mod.dataset_patients_for_simulation(dsid, _pids)
    if not patients:
        raise ValueError("cohort dataset has no patients to simulate")
    conditions, multi = _conditions_from_spec(spec, job_id)
    cond = conditions[0] if conditions else {"name": "Cohort", "curves": {}, "treatment": {}, "mutations": []}
    cond_spec = _single_condition_spec(dict(spec, conditions=conditions), 0) if multi else dict(spec)
    cond_spec["curves"] = cond.get("curves") or {}
    cond_spec["treatment"] = cond.get("treatment") or {}
    cond_spec["condition_name"] = cond.get("name") or "Cohort"
    cond_spec["mutations"] = cond.get("mutations") or []
    screen_on = _spec_bool(cond_spec.get("screen"), False)
    cores = status["resources"]["cores"]
    use_sandbox = sandbox_mode_enabled()
    env_local = dict(env, JULIA_NUM_THREADS=str(cores))
    if model_manifest and model_dir:
        env_local["BCELL_MODEL_MODULES_DIR"] = model_dir
        env_local["BCELL_MODEL_MODULES"] = ",".join(model_manifest.get("modules", []))
        env_local["BCELL_MODEL_LINKING"] = model_manifest.get("linking", "linking2023")
    patients_root = os.path.join(outdir, "patients")
    cfg_root = os.path.join(jobdir, "cohort_configs")
    logs_root = os.path.join(outdir, "patient_logs")
    os.makedirs(patients_root, exist_ok=True)
    os.makedirs(cfg_root, exist_ok=True)
    os.makedirs(logs_root, exist_ok=True)
    try:
        poll_sleep = max(0.1, float(os.environ.get("BCELLAPP_COHORT_POLL", "2")))
    except Exception:
        poll_sleep = 2.0
    total = len(patients)
    legacy_muts = []
    for m in cond_spec.get("mutations") or []:
        if isinstance(m, (list, tuple)) and len(m) >= 2:
            try:
                legacy_muts.append((str(m[0]), float(m[1])))
            except (TypeError, ValueError):
                pass
    status["progress"].update({
        "stage": "setup", "fraction": 0.0, "eta_seconds": None,
        "detail": "cohort: %d patients queued" % total,
        "cohort_total": total, "cohort_completed": 0,
    })
    write_status(job_id, status)
    _check_job_cancelled(job_id)

    tasks = []
    for idx, pat in enumerate(patients):
        pid = str(pat.get("patient_id") or ("patient-%d" % (idx + 1)))
        psafe = "%04d-%s" % (idx + 1, re.sub(r"[^A-Za-z0-9_.-]+", "_", pid)[:80])
        pdir = os.path.join(patients_root, psafe)
        os.makedirs(pdir, exist_ok=True)
        logp = os.path.join(logs_root, ("patient-%s.log" % psafe))
        mods = dict(pat.get("param_mods") or {})
        for lp, lm in legacy_muts:
            mods[lp] = float(mods.get(lp, 1.0)) * float(lm)
        bulk_cfg = {
            "name": base_name + " — " + pid,
            "n_founders": int(cond_spec.get("n_founders", 100)),
            "divCV": float(cond_spec.get("divCV", 0.072)),
            "duration_h": float(cond_spec.get("duration_h", 144)),
            "seed": int(base_seed),
            "screen": screen_on, "max_gens": 12,
            "curves": _normalize_curves_map(cond_spec.get("curves", {})),
            "treatment": cond_spec.get("treatment", {}),
        }
        if cond_spec.get("store_all_species"):
            bulk_cfg["store_all_species"] = True
        elif cond_spec.get("store_species"):
            bulk_cfg["store_species"] = [str(x) for x in cond_spec["store_species"]]
        if mods:
            bulk_cfg["mutations"] = [[str(p_), float(v_)] for p_, v_ in sorted(mods.items())]
        if model_manifest:
            bulk_cfg["model_modules_dir"] = "/work/moduleDefinitionFiles" if use_sandbox else model_dir
            bulk_cfg["model_modules"] = list(model_manifest.get("modules", []))
            bulk_cfg["model_linking"] = model_manifest.get("linking", "linking2023")
            if signal_parameters:
                bulk_cfg["signal_parameters"] = signal_parameters
        cfg_path = os.path.join(cfg_root, "patient-%04d.json" % (idx + 1))
        with open(cfg_path, "w") as f:
            json.dump(bulk_cfg, f, indent=1)
        cmd = [JULIA_BIN, f"--project={JULIA_DIR}", os.path.join(JULIA_DIR, "tools", "run_bulk.jl"), cfg_path, pdir]
        expected_steps = max(1.0, float(cond_spec.get("duration_h", 144)))
        state = {
            "done_steps": None, "expected_steps": expected_steps, "local_frac": 0.0,
            "rss_gb": None, "server": None, "started": False, "finished": False,
        }
        tasks.append({
            "idx": idx, "pid": pid, "pat": pat, "pdir": pdir, "logp": logp,
            "cfg_path": cfg_path, "cmd": cmd, "expected_steps": expected_steps, "state": state,
        })

    sandbox_unavailable_cls = (
        getattr(sandbox_client_mod, "SandboxUnavailableError", None)
        if sandbox_client_mod is not None else None
    )

    def run_patient_task(task):
        idx = task["idx"]
        pid = task["pid"]
        pdir = task["pdir"]
        logp = task["logp"]
        state = task["state"]
        proc = None
        rc = None
        err_msg = None
        try:
            _check_job_cancelled(job_id)
            with open(logp, "w") as logf:
                logf.write("=== patient %d/%d %s ===\n" % (idx + 1, total, pid))
                logf.flush()
                if use_sandbox:
                    _files = _sandbox_input_files(jobdir, task["cfg_path"], "bulk_config.json")
                    proc = _sandbox_process("bulk", _files, env_local, logf, jobdir=jobdir,
                                            outdir=pdir, status=status)
                else:
                    proc = subprocess.Popen(task["cmd"], stdout=logf, stderr=subprocess.STDOUT,
                                            cwd=JULIA_DIR, env=env_local, start_new_session=True)
                _register_job_proc(job_id, proc)
                state["started"] = True
                state["server"] = getattr(proc, "worker", None)
                while True:
                    if _is_job_cancelled(job_id):
                        raise JobCancelled()
                    rc = proc.poll()
                    if _is_job_cancelled(job_id):
                        raise JobCancelled()
                    log_tail = tail_file(logp)
                    done_steps = None
                    expected = float(state.get("expected_steps") or task["expected_steps"] or 1.0)
                    mm = re.findall(r"(?i)step\s+(\d+)\s*/\s*(\d+)", log_tail)
                    if mm:
                        done_steps = int(mm[-1][0])
                        try:
                            expected = float(mm[-1][1])
                        except Exception:
                            pass
                    local_frac = 0.0
                    if done_steps is not None and expected:
                        local_frac = min(done_steps / expected, 0.99 if rc is None else 1.0)
                    state["done_steps"] = done_steps
                    state["expected_steps"] = expected
                    state["local_frac"] = local_frac
                    state["rss_gb"] = _proc_rss_gb(proc) if rc is None else None
                    state["server"] = getattr(proc, "worker", state.get("server"))
                    if rc is not None:
                        break
                    time.sleep(poll_sleep)
                if rc == 0:
                    state["local_frac"] = 1.0
        except JobCancelled:
            if proc is not None:
                _terminate(proc)
            state["cancelled"] = True
            state["finished"] = True
            return {"task": task, "cancelled": True}
        except Exception as e:  # noqa: BLE001
            if sandbox_unavailable_cls is not None and isinstance(e, sandbox_unavailable_cls):
                raise
            err_msg = "patient %s: %s" % (pid, e)
            rc = 1
        finally:
            if proc is not None:
                _unregister_job_proc(job_id, proc)
            state["rss_gb"] = None
            state["finished"] = True
        ok = (rc == 0 and not err_msg)
        if not ok:
            tail = tail_file(logp, 4000)
            err_msg = err_msg or ("patient %s: process exited with code %s" % (pid, rc))
            try:
                with _JOB_LOG_LOCK:
                    with open(logpath, "a") as lf:
                        lf.write("\n=== patient %d/%d %s FAILED: %s ===\n%s\n" % (
                            idx + 1, total, pid, err_msg, tail))
            except OSError:
                pass
        output = {
            "patient_id": pid, "ok": ok, "outdir": pdir, "log_path": logp, "error": err_msg,
            "param_mods": dict(task["pat"].get("param_mods") or {}),
            "details": task["pat"].get("assigned_mutations") or [],
            "sample_ids": task["pat"].get("sample_ids") or [],
            "mutation_count": task["pat"].get("mutation_count", 0),
            "unassigned_mutation_count": task["pat"].get("unassigned_mutation_count", 0),
        }
        return {"task": task, "output": output}

    concurrency = min(total, _cohort_concurrency() if use_sandbox else 1)
    pending_tasks = list(tasks)
    active = {}
    results_by_idx = {}
    launch_pause_until = 0.0
    unavailable_streak = 0
    last_disk_check = 0.0
    abort_error = None
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=max(1, concurrency))
    try:
        while len(results_by_idx) < total:
            _check_job_cancelled(job_id)
            now = time.time()
            while len(active) < concurrency and pending_tasks and now >= launch_pause_until:
                task = pending_tasks.pop(0)
                task["state"].update({
                    "started": False, "finished": False, "cancelled": False,
                    "done_steps": None, "local_frac": 0.0, "rss_gb": None, "server": None,
                })
                fut = executor.submit(run_patient_task, task)
                active[fut] = task
            if active:
                done, _ = concurrent.futures.wait(
                    list(active.keys()), timeout=poll_sleep,
                    return_when=concurrent.futures.FIRST_COMPLETED,
                )
            else:
                done = set()
                if pending_tasks:
                    time.sleep(min(poll_sleep, 1.0))
            for fut in done:
                task = active.pop(fut)
                try:
                    res = fut.result()
                except JobCancelled:
                    raise
                except Exception as e:  # noqa: BLE001
                    if sandbox_unavailable_cls is not None and isinstance(e, sandbox_unavailable_cls):
                        task["state"]["finished"] = True
                        pending_tasks.insert(0, task)
                        launch_pause_until = time.time() + min(5.0, max(0.5, poll_sleep))
                        unavailable_streak += 1
                        continue
                    raise
                if res.get("cancelled"):
                    raise JobCancelled()
                if res.get("output") is not None:
                    results_by_idx[task["idx"]] = res
                    unavailable_streak = 0
                    launch_pause_until = 0.0
            if not active and pending_tasks and unavailable_streak >= 3 and sandbox_unavailable_cls is not None:
                raise sandbox_unavailable_cls("no sandbox worker available for cohort patients")

            now = time.time()
            processed = len(results_by_idx)
            completed = sum(1 for r in results_by_idx.values()
                            if r.get("output") and r["output"].get("ok"))
            active_tasks = list(active.values())
            local_sum = 0.0
            active_parts = []
            servers = []
            rss_total = 0.0
            any_rss = False
            for t in active_tasks:
                stt = t["state"]
                lf = float(stt.get("local_frac") or 0.0)
                local_sum += min(max(lf, 0.0), 1.0)
                done_steps_val = stt.get("done_steps")
                expected_steps_val = stt.get("expected_steps")
                step_txt = ""
                if done_steps_val is not None and expected_steps_val:
                    try:
                        step_txt = " step %d/%d" % (int(done_steps_val), int(expected_steps_val))
                    except Exception:
                        step_txt = ""
                active_parts.append(t["pid"] + step_txt)
                srv = stt.get("server")
                if srv and srv not in servers:
                    servers.append(srv)
                rss = stt.get("rss_gb")
                if rss is not None:
                    any_rss = True
                    rss_total += float(rss)
            frac_units = processed + (min(local_sum, float(concurrency)) if active_tasks else 0.0)
            frac = min(0.995, frac_units / float(total)) if total else 0.0
            elapsed = int(now - t_start)
            status["progress"].update({
                "stage": "running", "fraction": frac, "elapsed_seconds": elapsed,
                "eta_seconds": None, "cohort_total": total, "cohort_completed": completed,
                "cohort_active": len(active_tasks),
                "cohort_active_patients": [t["pid"] for t in active_tasks],
            })
            if frac > 0.005 and processed < total:
                status["progress"]["eta_seconds"] = int(max(0, elapsed * (1.0 - frac) / frac))
            if processed >= total:
                status["progress"]["fraction"] = 1.0
                status["progress"]["eta_seconds"] = None
            if active_parts:
                status["progress"]["detail"] = "%d/%d completed · %d active: %s" % (
                    processed, total, len(active_tasks), ", ".join(active_parts))
                first = active_tasks[0]
                status["progress"]["cohort_patient_index"] = first["idx"] + 1
                status["progress"]["cohort_current_patient"] = first["pid"]
            else:
                status["progress"]["detail"] = "%d/%d completed" % (processed, total)
            if servers:
                status["progress"]["server"] = ", ".join(servers)
            if any_rss:
                status["resources"]["rss_gb"] = round(rss_total, 3)
            if now - last_disk_check > 15:
                last_disk_check = now
                try:
                    dgb = dir_size_bytes(jobdir) / 1024 ** 3
                    status["resources"]["disk_gb"] = round(dgb, 3)
                    if dgb > JOB_DISK_LIMIT_GB:
                        abort_error = "disk limit exceeded (%.1f GiB > %s GiB); job terminated" % (
                            dgb, JOB_DISK_LIMIT_GB)
                except OSError:
                    pass
            if any_rss and rss_total > MEM_LIMIT_GB:
                abort_error = "memory limit exceeded (%.1f GiB > %s GiB); job terminated" % (
                    rss_total, MEM_LIMIT_GB)
            if abort_error:
                _terminate_job_procs(job_id)
                if active:
                    try:
                        concurrent.futures.wait(list(active.keys()), timeout=10)
                    except Exception:
                        pass
                raise RuntimeError(abort_error)
            _check_job_cancelled(job_id)
            write_status(job_id, status)
    finally:
        for fut in list(active.keys()):
            fut.cancel()
        executor.shutdown(wait=True)
        if _is_job_cancelled(job_id):
            _terminate_job_procs(job_id)
    patient_outputs = [
        results_by_idx[i]["output"] for i in range(total)
        if i in results_by_idx and results_by_idx[i].get("output") is not None
    ]
    completed = sum(1 for po in patient_outputs if po.get("ok"))
    n_done = sum(1 for po in patient_outputs if po.get("ok"))
    _check_job_cancelled(job_id)
    if n_done == 0:
        err = "all %d patient simulations failed" % total
        status["status"] = "failed"
        status["progress"]["stage"] = "failed"
        status["progress"]["detail"] = err
        status["error"] = err
        status["log_tail"] = tail_file(logpath, 20000)
        write_status(job_id, status)
        return
    status["progress"].update({
        "stage": "importing", "fraction": 0.99,
        "detail": "importing cohort result (%d/%d patients completed)…" % (n_done, total),
    })
    write_status(job_id, status)
    spec2 = dict(cond_spec)
    spec2["_job_id"] = job_id
    spec2["_screen"] = screen_on
    spec2["model_id"] = spec.get("model_id", "tf7-combined")
    with importer_mod.RESULTS_IO_LOCK:
        slug, meta = cohort_mod.import_cohort_result(ds, patient_outputs, spec2, slug="cohort-" + job_id)
        importer_mod.build_index()
    # Stored result now contains per-patient series/metrics; remove duplicate raw bulk output.
    try:
        shutil.rmtree(patients_root, ignore_errors=True)
    except Exception:
        pass
    _check_job_cancelled(job_id)
    status["status"] = "done"
    status["progress"].update({
        "stage": "done", "fraction": 1.0, "eta_seconds": 0,
        "cohort_completed": completed, "cohort_total": total,
        "detail": "cohort complete — %d/%d patients simulated" % (completed, total),
    })
    status["result_slug"] = slug
    status["result_slugs"] = [slug]
    status["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    status["log_tail"] = tail_file(logpath, 20000)
    if completed < total:
        status["warning"] = "%d patient simulation(s) failed; see the cohort result for details." % (total - completed)
    write_status(job_id, status)


def run_job(job_id):
    status = read_status(job_id)
    if not status or status.get("status") == "cancelled":
        return
    _check_job_cancelled(job_id)
    spec = status["spec"]
    jobdir, _p = job_paths(job_id)
    outdir = os.path.join(jobdir, "output")
    os.makedirs(outdir, exist_ok=True)
    logpath = os.path.join(jobdir, "job.log")
    cores = status["resources"]["cores"]
    _model_id = spec.get("model_id", "tf7-combined")
    if _model_id and _model_id != "tf7-combined":
        _early_man = get_model(_model_id)
        if _early_man:
            _apply_model_bulk_defaults(spec, _early_man)
            _aliases_run = _apply_model_param_aliases(spec, _early_man)
            if _aliases_run:
                _al = list(spec.get("parameter_aliases") or [])
                _seen_al = set((str(a[0]), str(a[1])) for a in _al if isinstance(a, (list, tuple)) and len(a) >= 2)
                for a in _aliases_run:
                    if (str(a[0]), str(a[1])) not in _seen_al:
                        _al.append(a); _seen_al.add((str(a[0]), str(a[1])))
                spec["parameter_aliases"] = _al
            _ensure_spec_signal_curves(spec, _manifest_signal_parameters(_early_man))
            status["spec"] = spec
    _normalize_spec_curves(spec)
    status["spec"] = spec
    conditions, multi = _conditions_from_spec(spec, job_id)
    if str(spec.get("mode") or "").lower() == "cohort" or str(spec.get("run_type") or "").lower() == "cohort":
        conditions = conditions[:1]
        multi = False
    n_conditions = len(conditions)
    status["status"] = "running"
    status["progress"] = {"stage": "setup", "fraction": 0.0 if multi else None, "eta_seconds": None,
                          "elapsed_seconds": 0, "detail": "starting…"}
    if multi:
        status["condition_results"] = [
            {"index": i, "name": c["name"], "slug": None, "status": "pending"} for i, c in enumerate(conditions)
        ]
        status["result_slugs"] = []
    write_status(job_id, status)
    t_start = time.time()
    use_sandbox = sandbox_mode_enabled()
    env = dict(os.environ, JULIA_NUM_THREADS=str(cores))
    _model_manifest = None
    _model_dir = None
    _signal_parameters = {}
    if _model_id and _model_id != "tf7-combined":
        _model_dir, _model_manifest, _cbk_path = stage_custom_model(_model_id, jobdir)
        if _model_manifest:
            env["BCELL_MODEL_MODULES_DIR"] = _model_dir
            env["BCELL_MODEL_MODULES"] = ",".join(_model_manifest.get("modules", []))
            env["BCELL_MODEL_LINKING"] = _model_manifest.get("linking", "linking2023")
            _signal_parameters = _manifest_signal_parameters(_model_manifest)
            if _signal_parameters:
                env["BCELL_SIGNAL_PARAMETERS"] = json.dumps(_signal_parameters)
        if _cbk_path:
            env["BCELL_CALLBACKS_FILE"] = _cbk_path
            if "switch" in (_model_manifest.get("callbacks") or {}):
                env["SPATIAL_RB_CONTINUOUS"] = "1"  # custom Rb switch needs the continuous-callback path
        if _model_manifest and _model_manifest.get("skip_param_overrides"):
            env["BCELL_SKIP_PARAM_OVERRIDES"] = "1"
        if _model_manifest and _model_manifest.get("distribute_mutated"):
            env["BCELL_DISTRIBUTE_MUTATED"] = "1"

    imported_slugs = []
    base_name = str(spec.get("name") or "").strip() or (("Multi-condition run") if multi else job_id)
    try:
        n_rep = max(1, int(spec.get("replicates", 1) or 1))
    except (TypeError, ValueError):
        n_rep = 1
    n_rep = min(n_rep, 50)
    try:
        base_seed = int(spec.get("seed", 123))
    except (TypeError, ValueError):
        base_seed = 123
    total_units = max(1, n_conditions * n_rep)
    if str(spec.get("mode") or "").lower() == "cohort" or str(spec.get("run_type") or "").lower() == "cohort":
        try:
            _run_cohort_job(job_id, spec, jobdir, outdir, logpath, env, status, t_start,
                            base_name, base_seed, _model_manifest, _model_dir, _signal_parameters)
        except JobCancelled:
            raise
        except Exception as e:  # noqa: BLE001
            if sandbox_client_mod is not None and isinstance(e, sandbox_client_mod.SandboxUnavailableError):
                raise
            status["status"] = "failed"
            status["progress"]["stage"] = "failed"
            status["progress"]["detail"] = "cohort run failed: %s" % e
            status["error"] = "cohort run failed: %s" % e
            status["log_tail"] = tail_file(logpath, 20000)
            write_status(job_id, status)
        return
    for ci, cond in enumerate(conditions):
        _check_job_cancelled(job_id)
        cond_name = cond["name"]
        cond_spec = _single_condition_spec(dict(spec, conditions=conditions), ci) if multi else dict(spec)
        if not multi:
            cond_spec["curves"] = cond["curves"]
            cond_spec["treatment"] = cond["treatment"]
            cond_spec["mutations"] = cond["mutations"]
            cond_spec["condition_name"] = cond_name
        cond_outdir = os.path.join(outdir, "condition-%d" % (ci + 1)) if multi else outdir
        os.makedirs(cond_outdir, exist_ok=True)
        cond_logpath = os.path.join(jobdir, "job-condition-%d.log" % (ci + 1)) if multi else logpath
        if multi:
            status["condition_results"][ci]["status"] = "running"
            status["progress"] = {
                "stage": "setup",
                "fraction": float(ci * n_rep) / total_units,
                "eta_seconds": None,
                "elapsed_seconds": int(time.time() - t_start),
                "detail": "condition %d/%d: %s — starting…" % (ci + 1, n_conditions, cond_name),
            }
            write_status(job_id, status)
        rep_outdirs = []
        spatial_rundirs = []
        for rk in range(n_rep):
            rep_seed = base_seed + rk
            rep_spec = dict(cond_spec)
            rep_spec["seed"] = rep_seed
            rep_outdir = os.path.join(cond_outdir, "rep-%d" % (rk + 1)) if n_rep > 1 else cond_outdir
            os.makedirs(rep_outdir, exist_ok=True)
            if n_rep == 1:
                rep_logpath = cond_logpath
            elif multi:
                rep_logpath = os.path.join(jobdir, "job-condition-%d-rep-%d.log" % (ci + 1, rk + 1))
            else:
                rep_logpath = os.path.join(jobdir, "job-rep-%d.log" % (rk + 1))
            if spec.get("mode") == "spatial":
                cfg_path = build_spatial_config(rep_spec, jobdir, job_id, rep_outdir,
                                                signal_parameters=_signal_parameters, sandbox=use_sandbox)
                cmd = [JULIA_BIN, f"--project={JULIA_DIR}", os.path.join(JULIA_DIR, "src", "spatial.jl"), cfg_path]
                expected_steps = float(cond_spec.get("duration_h", 72))
            else:
                bulk_cfg = {
                    "name": (base_name + (" — " + cond_name if multi else "")),
                    "n_founders": int(cond_spec.get("n_founders", 100)),
                    "divCV": float(cond_spec.get("divCV", 0.072)),
                    "duration_h": float(cond_spec.get("duration_h", 144)),
                    "seed": rep_seed,
                    "screen": _spec_bool(cond_spec.get("screen"), False),
                    "max_gens": int(cond_spec.get("max_gens", 12)),
                    "curves": _normalize_curves_map(cond_spec.get("curves", {})),
                    "treatment": cond_spec.get("treatment", {}),
                }
                for _bk in ("step_min", "pre_sim_time_min", "rng_mode",
                            "param_draw_mode", "zero_myd88", "initial_conditions",
                            "founder_draws"):
                    if cond_spec.get(_bk) is not None:
                        bulk_cfg[_bk] = cond_spec[_bk]
                if cond_spec.get("store_all_species"):
                    bulk_cfg["store_all_species"] = True
                elif cond_spec.get("store_species"):
                    bulk_cfg["store_species"] = [str(x) for x in cond_spec["store_species"]]
                if cond_spec.get("mutations"):
                    bulk_cfg["mutations"] = [[str(p), float(m)] for p, m in cond_spec["mutations"]]
                if _model_manifest:
                    bulk_cfg["model_modules_dir"] = "/work/moduleDefinitionFiles" if use_sandbox else _model_dir
                    bulk_cfg["model_modules"] = list(_model_manifest.get("modules", []))
                    bulk_cfg["model_linking"] = _model_manifest.get("linking", "linking2023")
                    if _signal_parameters:
                        bulk_cfg["signal_parameters"] = _signal_parameters
                cfg_path = os.path.join(jobdir, "bulk_config.json" if n_rep == 1 else "bulk_config-rep-%d.json" % (rk + 1))
                with open(cfg_path, "w") as f:
                    json.dump(bulk_cfg, f, indent=1)
                cmd = [JULIA_BIN, f"--project={JULIA_DIR}", os.path.join(JULIA_DIR, "tools", "run_bulk.jl"), cfg_path, rep_outdir]
                expected_steps = float(cond_spec.get("duration_h", 144))
            log_tail = ""
            with open(rep_logpath, "w") as logf:
                if rk == 0 and spec.get("parameter_aliases"):
                    logf.write("parameter aliases resolved: " + "; ".join(
                        "%s -> %s" % (a[0], a[1]) for a in spec["parameter_aliases"]
                        if isinstance(a, (list, tuple)) and len(a) >= 2) + "\n")
                if n_rep > 1:
                    logf.write("replicate %d/%d seed=%d\n" % (rk + 1, n_rep, rep_seed))
                logf.flush()
                _check_job_cancelled(job_id)
                if use_sandbox:
                    if spec.get("mode") == "spatial":
                        extra = {}
                        custom_tpl = os.path.join(jobdir, "custom_template.csv")
                        if os.path.isfile(custom_tpl):
                            extra["custom_template.csv"] = custom_tpl
                        _files = _sandbox_input_files(jobdir, cfg_path, "spatial_config.jl", extra_files=extra)
                        proc = _sandbox_process("spatial", _files, env, logf, jobdir=jobdir,
                                                outdir=rep_outdir, status=status)
                    else:
                        _files = _sandbox_input_files(jobdir, cfg_path, "bulk_config.json")
                        proc = _sandbox_process("bulk", _files, env, logf, jobdir=jobdir,
                                                outdir=rep_outdir, status=status)
                else:
                    proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, cwd=JULIA_DIR,
                                            env=env, start_new_session=True)
                _register_job_proc(job_id, proc)
                _check_job_cancelled(job_id)
                last_disk_check = 0.0
                total_hint = None
                while True:
                    _check_job_cancelled(job_id)
                    rc = proc.poll()
                    _check_job_cancelled(job_id)
                    _record_sandbox_server(status, proc)
                    now = time.time()
                    elapsed = int(now - t_start)
                    status["progress"]["elapsed_seconds"] = elapsed
                    done_steps = None
                    stage = status["progress"]["stage"]
                    log_tail = tail_file(rep_logpath)
                    if spec.get("mode") == "spatial":
                        rundirs = sorted(glob.glob(os.path.join(rep_outdir, "job-%s_*" % job_id)))
                        summ = None
                        for rd_probe in rundirs:
                            sp = os.path.join(rd_probe, "summary.csv")
                            if os.path.isfile(sp):
                                summ = sp
                        if summ:
                            try:
                                with open(summ) as fh:
                                    done_steps = max(0, sum(1 for _ in fh) - 1)
                            except OSError:
                                pass
                            stage = "running"
                        elif "screen:" in log_tail or "SCREEN" in log_tail:
                            stage = "screening"
                        elif "seeded tumour" in log_tail:
                            stage = "running"
                    else:
                        mm = re.findall(r"(?i)step\s+(\d+)\s*/\s*(\d+)", log_tail)
                        if mm:
                            done_steps = int(mm[-1][0]); total_hint = int(mm[-1][1]); stage = "running"
                        elif "SCREEN" in log_tail:
                            stage = "screening"
                        if total_hint:
                            expected_steps = total_hint
                    local_frac = 0.0
                    if done_steps is not None and expected_steps:
                        local_frac = min(done_steps / expected_steps, 0.99 if rc is None else 1.0)
                        overall_frac = ((ci * n_rep + rk) + local_frac) / total_units
                        status["progress"]["fraction"] = overall_frac
                        if overall_frac > 0.02:
                            status["progress"]["eta_seconds"] = int(max(0, elapsed * (1.0 - overall_frac) / overall_frac))
                        status["progress"]["stage"] = stage
                    detail = ""
                    if multi:
                        detail = "condition %d/%d: %s" % (ci + 1, n_conditions, cond_name)
                        if n_rep > 1:
                            detail += " — replicate %d/%d" % (rk + 1, n_rep)
                    elif n_rep > 1:
                        detail = "replicate %d/%d" % (rk + 1, n_rep)
                    if detail:
                        status["progress"]["detail"] = detail + ((" — " + stage) if stage else "")
                    rss = _proc_rss_gb(proc) if rc is None else None
                    if rss is not None:
                        status["resources"]["rss_gb"] = round(rss, 3)
                    if now - last_disk_check > 15:
                        last_disk_check = now
                        try:
                            dgb = dir_size_bytes(jobdir) / 1024 ** 3
                            status["resources"]["disk_gb"] = round(dgb, 3)
                            if dgb > JOB_DISK_LIMIT_GB and rc is None:
                                status["error"] = "disk limit exceeded (%.1f GiB > %s GiB); job terminated" % (dgb, JOB_DISK_LIMIT_GB)
                                _terminate(proc)
                                rc = proc.wait()
                                break
                        except OSError:
                            pass
                    if rss is not None and rss > MEM_LIMIT_GB and rc is None:
                        status["error"] = "memory limit exceeded (%.1f GiB > %s GiB); job terminated" % (rss, MEM_LIMIT_GB)
                        _terminate(proc)
                        rc = proc.wait()
                        break
                    _check_job_cancelled(job_id)
                    write_status(job_id, status)
                    if rc is not None:
                        break
                    time.sleep(5)
                _unregister_job_proc(job_id, proc)
            # Keep a combined human-readable condition log while progress uses the per-replicate log.
            if n_rep > 1 and rc == 0:
                try:
                    with open(cond_logpath, "a") as _cf, open(rep_logpath, errors="replace") as _rf:
                        _cf.write("\n=== replicate %d/%d seed=%d ===\n" % (rk + 1, n_rep, rep_seed))
                        shutil.copyfileobj(_rf, _cf)
                except OSError:
                    pass
            status["progress"]["elapsed_seconds"] = int(time.time() - t_start)
            if status.get("error"):
                status["status"] = "failed"
                status["progress"]["stage"] = "failed"
                status["progress"]["detail"] = status["error"]
                if multi and "condition_results" in status:
                    status["condition_results"][ci]["status"] = "failed"
                status["log_tail"] = tail_file(rep_logpath, 20000)
                write_status(job_id, status)
                return
            if rc != 0:
                status["status"] = "failed"
                status["progress"]["stage"] = "failed"
                fail_msg = "process exited with code %s" % rc
                if multi:
                    fail_msg = "condition %s: %s" % (cond_name, fail_msg)
                if n_rep > 1:
                    fail_msg = "%s (replicate %d/%d)" % (fail_msg, rk + 1, n_rep)
                status["progress"]["detail"] = fail_msg
                status["error"] = fail_msg
                if multi and "condition_results" in status:
                    status["condition_results"][ci]["status"] = "failed"
                status["log_tail"] = tail_file(rep_logpath, 20000)
                write_status(job_id, status)
                return
            rep_outdirs.append(rep_outdir)
            if spec.get("mode") == "spatial":
                rundirs = sorted(glob.glob(os.path.join(rep_outdir, "job-%s_*" % job_id)), key=os.path.getmtime)
                if rundirs:
                    spatial_rundirs.append(rundirs[-1])
        # --- import result for this condition ---
        _check_job_cancelled(job_id)
        status["progress"]["stage"] = "importing"
        if multi:
            status["progress"]["fraction"] = float(ci + 1) / n_conditions
            status["progress"]["detail"] = "condition %d/%d: %s — importing result…" % (ci + 1, n_conditions, cond_name)
        else:
            status["progress"]["fraction"] = 1.0
            if n_rep > 1:
                status["progress"]["detail"] = "importing %d replicates…" % n_rep
        write_status(job_id, status)
        try:
            slug = ("job-%s-c%d" % (job_id, ci + 1)) if multi else ("job-%s" % job_id)
            _screen_on = _spec_bool(cond_spec.get("screen"), spec.get("mode") == "spatial")
            meta_extra = {
                "title": ((base_name + " — " + cond_name) if multi else (spec.get("name") or slug)),
                "model_id": spec.get("model_id", "tf7-combined"),
                "treatment": (cond_spec.get("treatment") or {}).get("name", "none"),
                "treatment_start_h": float((cond_spec.get("treatment") or {}).get("start_h", 0) or 0),
                "n_founders": int(cond_spec.get("n_founders", 0)) or None,
                "divCV": float(cond_spec.get("divCV", 0.072)),
                "duration_h": float(cond_spec.get("duration_h", 0)) or None,
                "screened": _screen_on,
                "store_all_species": bool(cond_spec.get("store_all_species")),
                "condition_name": cond_name,
                "job_id": job_id,
                "condition_index": ci,
                "replicates": n_rep,
                "replicate_seeds": [base_seed + rk for rk in range(n_rep)],
                "seed": base_seed,
            }
            if spec.get("mode") == "spatial":
                meta_extra["snapshot_cap_mb"] = importer_mod.normalize_snapshot_cap_mb(spec.get("snapshot_cap_mb"))
            if multi:
                meta_extra["condition"] = cond_name
                meta_extra["run_group"] = job_id
                meta_extra["group_title"] = base_name
            with importer_mod.RESULTS_IO_LOCK:
                if spec.get("mode") == "spatial":
                    if n_rep == 1:
                        rd = spatial_rundirs[0] if spatial_rundirs else None
                        res = importer_mod.import_spatial_run_dir(rd, screened=_screen_on, slug_override=slug,
                                                                  meta_extra=meta_extra) if rd else None
                    else:
                        res = importer_mod.import_spatial_replicate_dirs(spatial_rundirs, screened=_screen_on,
                                                                         slug_override=slug, meta_extra=meta_extra)
                else:
                    if n_rep == 1:
                        res = importer_mod.import_bulk_outdir(rep_outdirs[0], meta_extra, slug)
                    else:
                        res = importer_mod.import_bulk_replicate_outdirs(rep_outdirs, meta_extra, slug)
                if not res:
                    raise RuntimeError("no imported output produced")
                importer_mod.build_index()
            imported_slugs.append(res)
            if multi:
                status["result_slugs"] = list(imported_slugs)
                status["condition_results"][ci]["slug"] = res
                status["condition_results"][ci]["status"] = "done"
            status["result_slug"] = imported_slugs[0]
            status["log_tail"] = tail_file(cond_logpath, 20000)
            write_status(job_id, status)
        except Exception as e:  # noqa: BLE001
            status["status"] = "failed"
            status["progress"]["stage"] = "failed"
            fail_msg = "import failed: %s" % e
            if multi:
                fail_msg = "condition %s: %s" % (cond_name, fail_msg)
                status["condition_results"][ci]["status"] = "failed"
            status["error"] = fail_msg
            write_status(job_id, status)
            return

    status["status"] = "done"
    status["progress"]["stage"] = "done"
    status["progress"]["fraction"] = 1.0
    status["progress"]["detail"] = ("all %d conditions complete" % n_conditions) if multi else "complete"
    status["result_slugs"] = list(imported_slugs)
    if imported_slugs:
        status["result_slug"] = imported_slugs[0]
    status["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    write_status(job_id, status)


def _terminate(proc):
    if getattr(proc, "is_sandbox", False):
        try:
            proc.terminate_sandbox()
        except Exception:
            pass
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass


def _requeue_job_later(job_id, delay=5.0):
    t = threading.Timer(delay, job_queue.put, args=(job_id,))
    t.daemon = True
    t.start()


def requeue_inflight_jobs():
    """Put jobs left queued/running by a previous process back on the queue."""
    count = 0
    for st in list_jobs():
        if st.get("status") in ("queued", "running"):
            st["status"] = "queued"
            st["error"] = None
            progress = st.get("progress") if isinstance(st.get("progress"), dict) else {}
            progress["stage"] = "queued"
            progress["detail"] = "requeued after application restart"
            progress.pop("server", None)
            st["progress"] = progress
            write_status(st["id"], st)
            job_queue.put(st["id"])
            count += 1
    return count


def worker_loop():
    while True:
        job_id = job_queue.get()
        try:
            run_job(job_id)
        except JobCancelled:
            st = read_status(job_id)
            if st and st.get("status") != "cancelled":
                st["status"] = "cancelled"
                st["error"] = "cancelled by user"
                st["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
                progress = st.get("progress") if isinstance(st.get("progress"), dict) else {}
                progress["stage"] = "cancelled"
                progress["eta_seconds"] = 0
                progress["detail"] = "cancelled by user"
                st["progress"] = progress
                write_status(job_id, st)
        except Exception as e:  # noqa: BLE001
            st = read_status(job_id)
            if st and st.get("status") == "cancelled":
                pass
            elif sandbox_client_mod is not None and isinstance(e, sandbox_client_mod.SandboxUnavailableError):
                if st:
                    st["status"] = "queued"
                    st["error"] = None
                    progress = st.get("progress") if isinstance(st.get("progress"), dict) else {}
                    progress["stage"] = "queued"
                    progress["detail"] = "waiting for an available sandbox worker: %s" % e
                    progress.pop("server", None)
                    st["progress"] = progress
                    write_status(job_id, st)
                    _requeue_job_later(job_id, 5.0)
            else:
                if st:
                    st["status"] = "failed"
                    st["error"] = str(e)
                    write_status(job_id, st)
        finally:
            _clear_job_runtime(job_id)
            job_queue.task_done()


# ---------------------------------------------------------------- HTTP handler
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    # -- helpers --
    def _send(self, code, body, ctype="application/json", filename=None):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        try:
            body = json.dumps(obj, allow_nan=False)
        except ValueError:
            body = json.dumps(obj)  # fallback (should not happen after sanitisation)
        self._send(code, body, "application/json")

    def _read_json(self, cap=20 * 1024 * 1024):
        try:
            n = int(self.headers.get("Content-Length", 0) or 0)
        except (TypeError, ValueError):
            raise ValueError("invalid Content-Length")
        if n < 0:
            raise ValueError("invalid Content-Length")
        if n > cap:
            raise ValueError("request too large")
        raw = self.rfile.read(n) if n else b"{}"
        def _reject_constant(tok):
            raise ValueError("invalid JSON constant: %s" % tok)
        try:
            return json.loads(raw.decode("utf-8") or "{}", parse_constant=_reject_constant)
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as e:
            raise ValueError("invalid JSON body: %s" % e)

    def _err(self, code, msg):
        self._json({"error": msg}, code)

    # -- routes --
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        path = u.path
        try:
            if path == "/" or path == "/index.html":
                p = os.path.join(STATIC_DIR, "index.html")
                with open(p, encoding="utf-8") as f:
                    html = f.read()
                # Cache-bust local assets by mtime so a browser that kept an old SPA bundle
                # reloads the matching JS/CSS after server updates.
                for fn in ("style.css", "overnight.css", "help.css", "analysis_ui.js", "model_graph_ui.js", "cohort_ui.js", "app.js", "help_ui.js"):
                    try:
                        ver = int(os.path.getmtime(os.path.join(STATIC_DIR, fn)))
                    except OSError:
                        ver = 0
                    html = html.replace('"%s"' % fn, '"%s?v=%d"' % (fn, ver))
                return self._send(200, html.encode("utf-8"), "text/html")
            # Assets are linked relative to "/" (index.html sits at the root),
            # so serve them at the root as well as under /static/.
            _asset = path.lstrip("/")
            if _asset and "/" not in _asset:
                _p = os.path.join(STATIC_DIR, _asset)
                if os.path.isfile(_p):
                    _ct = "text/css" if _asset.endswith(".css") else "application/javascript" if _asset.endswith(".js") else "text/html"
                    with open(_p, "rb") as f:
                        return self._send(200, f.read(), _ct)
            if path.startswith("/static/"):
                rel = os.path.basename(urllib.parse.unquote(path[len("/static/"):]))
                p = os.path.join(STATIC_DIR, rel)
                if not os.path.isfile(p):
                    return self._err(404, "not found")
                ctype = "text/css" if rel.endswith(".css") else "application/javascript" if rel.endswith(".js") else "text/html"
                with open(p, "rb") as f:
                    return self._send(200, f.read(), ctype)
            if path == "/api/published-results":
                return self._json(published_results_payload())
            if path == "/api/results":
                ensure_builtin_published_results()
                if cohort_mod is not None:
                    try:
                        cohort_mod.ensure_builtin_cohort_results()
                    except Exception:
                        pass
                idx = os.path.join(RESULTS_DIR, "results_index.json")
                if os.path.isfile(idx):
                    try:
                        with open(idx, encoding="utf-8") as f:
                            entries = json.load(f)
                        if isinstance(entries, list):
                            for ent in entries:
                                if isinstance(ent, dict):
                                    ent["replicates"] = _meta_replicates(ent)
                                    ent.setdefault("single_replicate", ent["replicates"] == 1)
                                    ent.setdefault("run_type", ent.get("kind", ""))
                                    _apply_result_model_capabilities(ent, ent.get("model_id") or "tf7-combined")
                            _attach_result_disk(entries)
                        return self._json(entries)
                    except Exception:
                        with open(idx, "rb") as f:
                            return self._send(200, f.read())
                return self._json([])
            m = re.match(r"^/api/results/([^/]+)/recreate$", path)
            if m:
                slug = urllib.parse.unquote(m.group(1))
                payload, err = recreate_payload(slug)
                if err or payload is None:
                    return self._err(404, err or "unknown run")
                return self._json(payload)
            # ---- patient cohort dataset & result routes ----
            if cohort_mod is not None:
                if path == "/api/cohort/muts2params":
                    qs = urllib.parse.parse_qs(u.query)
                    dsid_q = qs.get("dataset_id", [""])[0] or None
                    return self._json(cohort_mod.get_table_public(dsid_q))
                if path == "/api/cohort/datasets":
                    try:
                        cohort_mod.ensure_builtin_cohort_datasets()
                    except Exception:
                        pass
                    return self._json(cohort_mod.list_datasets())
                m = re.match(r"^/api/cohort/datasets/([^/]+)/muts2params$", path)
                if m:
                    dsid = urllib.parse.unquote(m.group(1))
                    if not cohort_mod.valid_dataset_id(dsid) or not cohort_mod.load_dataset(dsid):
                        return self._err(404, "unknown cohort dataset")
                    return self._json(cohort_mod.get_table_public(dsid))
                m = re.match(r"^/api/cohort/datasets/([^/]+)$", path)
                if m:
                    dsid = urllib.parse.unquote(m.group(1))
                    if not cohort_mod.valid_dataset_id(dsid) or not cohort_mod.load_dataset(dsid):
                        return self._err(404, "unknown cohort dataset")
                    qs = urllib.parse.parse_qs(u.query)
                    try:
                        limit = int(qs.get("unassigned_limit", ["400"])[0])
                        offset = int(qs.get("unassigned_offset", ["0"])[0])
                    except (TypeError, ValueError):
                        return self._err(400, "invalid unassigned pagination")
                    include_all = qs.get("include_all_unassigned", ["0"])[0] in ("1", "true", "yes")
                    try:
                        return self._json(cohort_mod.dataset_public(dsid, unassigned_limit=limit, unassigned_offset=offset,
                                                                   include_all_unassigned=include_all))
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "could not load cohort dataset: %s" % e)
                m = re.match(r"^/api/results/([^/]+)/cohort/file/(.+)$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    rel = urllib.parse.unquote(m.group(2))
                    rdir = os.path.join(RESULTS_DIR, slug)
                    if not slug_ok(slug) or not os.path.isdir(rdir):
                        return self._err(404, "unknown cohort result")
                    base = os.path.realpath(rdir)
                    target = os.path.realpath(os.path.join(rdir, rel))
                    if not target.startswith(base + os.sep) or not os.path.isfile(target):
                        return self._err(404, "file not found")
                    try:
                        if os.path.getsize(target) > 64 * 1024 * 1024:
                            return self._err(413, "file too large to stream through this endpoint")
                        with open(target, "rb") as f:
                            data = f.read()
                    except OSError:
                        return self._err(404, "file not found")
                    ctype = "text/csv" if target.endswith(".csv") else ("application/json" if target.endswith(".json") else "text/plain; charset=utf-8")
                    return self._send(200, data, ctype, filename=os.path.basename(target))
                m = re.match(r"^/api/results/([^/]+)/cohort/series$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    qs = urllib.parse.parse_qs(u.query)
                    species = qs.get("species", ["n_tumour"])[0]
                    try:
                        out = cohort_mod.cohort_patient_series(slug, species)
                    except KeyError:
                        return self._err(404, "unknown cohort result")
                    except ValueError as e:
                        return self._err(400, str(e))
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "could not load cohort series: %s" % e)
                    return self._json(out)
                m = re.match(r"^/api/results/([^/]+)/cohort/figure-presets$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    if not slug_ok(slug):
                        return self._err(404, "unknown cohort result")
                    presets = cohort_mod.cohort_figure_presets(slug)
                    if not presets:
                        return self._err(404, "no published figure presets for this cohort result")
                    return self._json(presets)
                m = re.match(r"^/api/results/([^/]+)/cohort$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    payload = cohort_mod.cohort_payload(slug)
                    if not payload:
                        return self._err(404, "unknown cohort result")
                    rdir = os.path.join(RESULTS_DIR, slug)
                    payload["metadata"]["disk_bytes"] = _dir_disk_bytes_cached(rdir, os.path.join(rdir, "metadata.json"))
                    payload["disk_bytes"] = payload["metadata"]["disk_bytes"]
                    return self._json(payload)
            m = re.match(r"^/api/results/([^/]+)$", path)
            if m:
                slug = m.group(1)
                p = os.path.join(RESULTS_DIR, slug, "metadata.json")
                if not slug_ok(slug) or not os.path.isfile(p):
                    return self._err(404, "unknown run")
                meta = json.load(open(p))
                # Enrich with domain/dim from the run's own config.txt (older imports lack them).
                if "domain_um" not in meta or "dim" not in meta:
                    cpath = os.path.join(RESULTS_DIR, slug, "config.txt")
                    if os.path.isfile(cpath):
                        ctxt = open(cpath, errors="replace").read()
                        md = re.search(r'"domain_um"\s*=>\s*([0-9.]+)', ctxt)
                        if md:
                            meta["domain_um"] = float(md.group(1))
                        mdim = re.search(r'"dim"\s*=>\s*([0-9]+)', ctxt)
                        if mdim:
                            meta["dim"] = int(mdim.group(1))
                meta["replicates"] = _meta_replicates(meta)
                meta.setdefault("single_replicate", meta["replicates"] == 1)
                meta.setdefault("run_type", meta.get("kind", ""))
                _enrich_result_model_capabilities(slug, meta)
                meta["disk_bytes"] = _dir_disk_bytes_cached(os.path.join(RESULTS_DIR, slug),
                                                             os.path.join(RESULTS_DIR, slug, "metadata.json"))
                return self._json(meta)
            m = re.match(r"^/api/results/([^/]+)/repro\.zip$", path)
            if m:
                slug = urllib.parse.unquote(m.group(1))
                if not slug_ok(slug):
                    return self._err(404, "unknown run")
                _mp = os.path.join(RESULTS_DIR, slug, "metadata.json")
                _meta = None
                try:
                    _meta = json.load(open(_mp)) if os.path.isfile(_mp) else None
                except Exception:
                    _meta = None
                if isinstance(_meta, dict) and str(_meta.get("kind", "")).lower() == "cohort":
                    if cohort_mod is None:
                        return self._err(500, "cohort module unavailable")
                    data = cohort_mod.generate_cohort_repro_zip(slug)
                    if data is None:
                        return self._err(404, "could not build cohort reproduction package")
                    return self._send(200, data, "application/zip", filename=f"reproduce_{slug}.zip")
                data, err = generate_repro_zip(slug)
                if err or data is None:
                    return self._err(404, err or "could not build reproduction package")
                return self._send(200, data, "application/zip", filename=f"reproduce_{slug}.zip")
            m = re.match(r"^/api/runs/([^/]+)/cellcycle$", path)
            if m:
                slug = urllib.parse.unquote(m.group(1))
                rdir = os.path.join(RESULTS_DIR, slug)
                sp = os.path.join(rdir, "snapshots.csv")
                if not slug_ok(slug) or not os.path.isfile(os.path.join(rdir, "metadata.json")):
                    return self._err(404, "unknown run")
                if cellcycle_mod is None:
                    return self._err(500, "cellcycle module unavailable")
                qs = urllib.parse.parse_qs(u.query)
                t0 = qs.get("t0", [None])[0]
                t1 = qs.get("t1", [None])[0]
                region_raw = qs.get("region", [None])[0]
                region = None
                if region_raw:
                    try:
                        region = json.loads(region_raw)
                    except Exception:
                        return self._err(400, "invalid region specification")
                    if not isinstance(region, dict):
                        return self._err(400, "invalid region specification")
                try:
                    _mode = "bulk" if _cellcycle_is_bulk_mode(rdir) else "spatial"
                    key = (slug, _mode,
                           _file_stamp(sp),
                           _file_stamp(os.path.join(rdir, "species_series.csv")),
                           _file_stamp(os.path.join(rdir, "series.csv")),
                           _file_stamp(os.path.join(rdir, "events.csv")),
                           _file_stamp(os.path.join(rdir, "cell_markers.csv")),
                           str(t0), str(t1),
                           json.dumps(region, sort_keys=True) if region else "")
                except Exception:
                    _mode = "spatial"
                    key = (slug, _mode, (0, 0), (0, 0), (0, 0), (0, 0), str(t0), str(t1),
                           json.dumps(region, sort_keys=True) if region else "")
                with _cellcycle_lock:
                    cached = _cellcycle_cache.get(key)
                if cached is None:
                    try:
                        cached = _analyze_cellcycle_result(rdir, slug, t0=t0, t1=t1, region=region)
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "cell-cycle analysis failed: " + str(e))
                    with _cellcycle_lock:
                        # cap cache size
                        if len(_cellcycle_cache) > 24:
                            _cellcycle_cache.clear()
                        _cellcycle_cache[key] = cached
                return self._json(cached)
            m = re.match(r"^/api/runs/([^/]+)/analysis_notebook\.ipynb$", path)
            if m:
                slug = urllib.parse.unquote(m.group(1))
                qs = urllib.parse.parse_qs(u.query)
                inc = qs.get("include", [None])[0]
                data, err = generate_run_analysis_notebook(slug, include=inc)
                if err or data is None:
                    return self._err(404, err or "could not build analysis notebook")
                return self._send(200, data, "application/x-ipynb+json", filename="analysis_" + slug + ".ipynb")
            m = re.match(r"^/api/runs/([^/]+)/analyses$", path)
            if m:
                slug = urllib.parse.unquote(m.group(1))
                payload, err = run_sheet_analyses_payload(slug)
                if err or payload is None:
                    return self._err(404, err or "unknown run")
                return self._json(payload)
            m = re.match(r"^/api/runs/([^/]+)/diagram/species/(.+)$", path)
            if m:
                if diagram_analysis_mod is None:
                    return self._err(500, "diagram analysis module unavailable")
                slug = urllib.parse.unquote(m.group(1))
                species = urllib.parse.unquote(m.group(2))
                rdir = os.path.join(RESULTS_DIR, slug)
                if not slug_ok(slug) or not os.path.isdir(rdir):
                    return self._err(404, "unknown run")
                return self._json(diagram_analysis_mod.species_payload(rdir, slug, species))
            m = re.match(r"^/api/runs/([^/]+)/diagram/flux$", path)
            if m:
                if diagram_analysis_mod is None:
                    return self._err(500, "diagram analysis module unavailable")
                if model_graph_mod is None:
                    return self._err(500, "model graph module unavailable")
                slug = urllib.parse.unquote(m.group(1))
                rdir = os.path.join(RESULTS_DIR, slug)
                if not slug_ok(slug) or not os.path.isfile(os.path.join(rdir, "metadata.json")):
                    return self._err(404, "unknown run")
                qs = urllib.parse.parse_qs(u.query)
                module = qs.get("module", [""])[0]
                row_index = qs.get("row_index", [""])[0]
                edge_type = qs.get("edge_type", [""])[0]
                edge_species = qs.get("edge_species", [""])[0]
                try:
                    meta = json.load(open(os.path.join(rdir, "metadata.json")))
                except Exception:
                    meta = {}
                spec, _jid = _load_job_spec(slug)
                mid = (spec or {}).get("model_id") or meta.get("model_id") or "tf7-combined"
                man = _model_for_id_or_none(mid) or _model_for_id_or_none("tf7-combined")
                if not man:
                    return self._err(404, "model not found for run")
                try:
                    files = model_graph_mod.load_model_files(man)
                except Exception as e:  # noqa: BLE001
                    return self._json({"available": False, "reason": "Could not load model files: " + str(e)})
                try:
                    payload, _perr = recreate_payload(slug)
                except Exception:
                    payload = None
                if not isinstance(payload, dict):
                    spec2 = spec if isinstance(spec, dict) else {}
                    treat = spec2.get("treatment") or {}
                    payload = {
                        "curves": spec2.get("curves") or {},
                        "mutations": spec2.get("mutations") or [],
                        "treatment": treat if isinstance(treat, dict) else {},
                        "model_id": mid,
                    }
                res = diagram_analysis_mod.flux_payload(
                    rdir, slug, module, row_index, files, payload,
                    edge_type=edge_type, edge_species=edge_species)
                return self._json(res)
            m = re.match(r"^/api/runs/([^/]+)/input_curves$", path)
            if m:
                slug = urllib.parse.unquote(m.group(1))
                data = result_input_curves(slug)
                if not data:
                    return self._err(404, "unknown run")
                return self._json(data)
            m = re.match(r"^/api/runs/([^/]+)/series$", path)
            if m:
                slug = m.group(1)
                rdir = os.path.join(RESULTS_DIR, slug)
                p = os.path.join(rdir, "series.csv")
                if not slug_ok(slug) or not os.path.isfile(p):
                    return self._err(404, "no series")
                cols, rows = _series_table_with_errors(rdir)
                meta = {}
                mp = os.path.join(rdir, "metadata.json")
                if os.path.isfile(mp):
                    try:
                        meta = json.load(open(mp))
                    except Exception:
                        meta = {}
                reps = _meta_replicates(meta)
                return self._json({"columns": cols, "rows": rows, "replicates": reps,
                                   "replicate_seeds": meta.get("replicate_seeds") or [],
                                   "single_replicate": reps == 1,
                                   "steady_cells": _steady_cells_for_result(rdir)})
            m = re.match(r"^/api/runs/([^/]+)/frames$", path)
            if m:
                slug = m.group(1)
                fr = load_frames(slug) if slug_ok(slug) else None
                if not fr:
                    return self._err(404, "no snapshots for run")
                return self._json({"steps": fr["steps"], "fields": fr["fields"], "types": fr["types"], "dim3": fr.get("dim3", False), "n_frames": len(fr["steps"])})
            m = re.match(r"^/api/runs/([^/]+)/frame/(\d+)$", path)
            if m:
                slug, k = m.group(1), int(m.group(2))
                fr = load_frames(slug) if slug_ok(slug) else None
                if not fr or k >= len(fr["frames"]):
                    return self._err(404, "frame not found")
                return self._json({"cells": fr["frames"][k]})
            m = re.match(r"^/api/runs/([^/]+)/file/([^/]+)$", path)
            if m:
                slug, name = m.group(1), os.path.basename(urllib.parse.unquote(m.group(2)))
                p = os.path.join(RESULTS_DIR, slug, name)
                if not slug_ok(slug) or not os.path.isfile(p):
                    return self._err(404, "file not found")
                with open(p, "rb") as f:
                    return self._send(200, f.read(), "application/octet-stream", filename=name)
            if path in ("/api/model/parameters", "/api/model/parameters/context"):
                _qs = urllib.parse.parse_qs(u.query)
                if "context" in _qs or path.endswith("/context"):
                    return self._json(parameter_context(_qs.get("model_id", ["tf7-combined"])[0] or "tf7-combined"))
                return self._json(model_parameters())
            if path == "/api/model/species":
                return self._json(model_species())
            if path == "/api/model/files":
                return self._json(model_files())
            m = re.match(r"^/api/model/file/(.+)$", path)
            if m:
                rel = urllib.parse.unquote(m.group(1))
                base = os.path.realpath(os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast"))
                p = os.path.realpath(os.path.join(base, rel))
                if (p != base and not p.startswith(base + os.sep)) or not os.path.isfile(p):
                    return self._err(404, "file not found")
                with open(p, "rb") as f:
                    data = f.read(2 * 1024 * 1024)
                return self._send(200, data, "text/plain; charset=utf-8")
            if path == "/api/models":
                ensure_builtin_models()
                return self._json({"predefined": PREDEFINED_MODELS, "custom": list_custom_models()})
            m = re.match(r"^/api/models/([^/]+)/graph/module/(.+)$", path)
            if m:
                if model_graph_mod is None:
                    return self._err(500, "model_graph module unavailable")
                mid = urllib.parse.unquote(m.group(1))
                module = urllib.parse.unquote(m.group(2))
                man = _model_for_id_or_none(mid)
                if not man:
                    return self._err(404, "unknown model")
                try:
                    return self._json(model_graph_mod.build_module_graph(man, module))
                except Exception as e:  # noqa: BLE001
                    return self._err(400, str(e))
            m = re.match(r"^/api/models/([^/]+)/graph$", path)
            if m:
                if model_graph_mod is None:
                    return self._err(500, "model_graph module unavailable")
                mid = urllib.parse.unquote(m.group(1))
                man = _model_for_id_or_none(mid)
                if not man:
                    return self._err(404, "unknown model")
                try:
                    return self._json(_trimmed_model_graph(model_graph_mod.build_model_graph(man)))
                except Exception as e:  # noqa: BLE001
                    return self._err(400, str(e))
            m = re.match(r"^/api/drafts/([^/]+)/graph/module/(.+)$", path)
            if m:
                d = _draft_get(m.group(1))
                if not d:
                    return self._err(404, "unknown draft")
                try:
                    return self._json(_draft_module_graph(d["files"], urllib.parse.unquote(m.group(2))))
                except Exception as e:  # noqa: BLE001
                    return self._err(400, str(e))
            m = re.match(r"^/api/drafts/([^/]+)/graph$", path)
            if m:
                d = _draft_get(m.group(1))
                if not d:
                    return self._err(404, "unknown draft")
                return self._json(_draft_graph_overview(d["files"]))
            m = re.match(r"^/api/runs/([^/]+)/modelgraph/module/(.+)$", path)
            if m:
                if model_graph_mod is None:
                    return self._err(500, "model_graph module unavailable")
                slug = urllib.parse.unquote(m.group(1))
                module = urllib.parse.unquote(m.group(2))
                spec, _jid = _load_job_spec(slug)
                mid = (spec or {}).get("model_id") or "tf7-combined"
                try:
                    mp = os.path.join(RESULTS_DIR, slug, "metadata.json")
                    if os.path.isfile(mp):
                        mm = json.load(open(mp))
                        mid = (spec or {}).get("model_id") or mm.get("model_id") or mid
                except Exception:
                    pass
                man = _model_for_id_or_none(mid) or _model_for_id_or_none("tf7-combined")
                if not man:
                    return self._err(404, "model not found")
                try:
                    return self._json(model_graph_mod.build_module_graph(man, module))
                except Exception as e:  # noqa: BLE001
                    return self._err(400, str(e))
            m = re.match(r"^/api/runs/([^/]+)/modelgraph$", path)
            if m:
                if model_graph_mod is None:
                    return self._err(500, "model_graph module unavailable")
                slug = urllib.parse.unquote(m.group(1))
                spec, _jid = _load_job_spec(slug)
                mid = (spec or {}).get("model_id") or "tf7-combined"
                try:
                    mp = os.path.join(RESULTS_DIR, slug, "metadata.json")
                    if os.path.isfile(mp):
                        mm = json.load(open(mp))
                        mid = (spec or {}).get("model_id") or mm.get("model_id") or mid
                except Exception:
                    pass
                man = _model_for_id_or_none(mid)
                used_default = False
                if not man:
                    man = _model_for_id_or_none("tf7-combined")
                    used_default = True
                if not man:
                    return self._err(404, "model not found")
                try:
                    g = _trimmed_model_graph(model_graph_mod.build_model_graph(man))
                    if isinstance(g, dict):
                        g["model_id"] = man.get("id")
                        g["model_name"] = man.get("name")
                        g["fallback_default"] = bool(used_default)
                    return self._json(g)
                except Exception as e:  # noqa: BLE001
                    return self._err(400, str(e))
            m = re.match(r"^/api/models/([^/]+)$", path)
            if m:
                man = get_model(m.group(1))
                if not man:
                    return self._err(404, "unknown model")
                return self._json(man)
            m = re.match(r"^/api/compare$", path)
            if m:
                qs = urllib.parse.parse_qs(u.query)
                slugs = [s for s in qs.get("runs", [""])[0].split(",") if s][:250]
                var = qs.get("var", ["n_tumour"])[0] or "n_tumour"
                try:
                    max_points = int(float(qs.get("max_points", ["900"])[0]))
                except (TypeError, ValueError):
                    max_points = 900
                max_points = max(50, min(max_points, 5000))
                def _num(v):
                    if v in ("", None):
                        return None
                    try:
                        x = float(v)
                    except (TypeError, ValueError):
                        return None
                    return None if (x != x or x in (float("inf"), float("-inf"))) else x
                series_out, errors = [], []
                for slug in slugs:
                    if not slug_ok(slug):
                        errors.append({"slug": slug, "error": "invalid slug"})
                        continue
                    rdir = os.path.join(RESULTS_DIR, slug)
                    meta = {}
                    mp = os.path.join(rdir, "metadata.json")
                    if os.path.isfile(mp):
                        try:
                            meta = json.load(open(mp))
                        except Exception:
                            meta = {}
                    sp = os.path.join(rdir, "series.csv")
                    if not os.path.isfile(sp):
                        errors.append({"slug": slug, "error": "no series.csv"})
                        continue
                    header, rows = _series_table_with_errors(rdir)
                    mm = re.match(r"^mean_(.+)$", var)
                    sd_name = ("sd_" + mm.group(1)) if mm else ("sd_" + var)
                    rep_sd_name = "rep_sd_" + var
                    if var not in header:
                        errors.append({"slug": slug, "error": f"variable {var} not in series"})
                        continue
                    ti = header.index("time_h") if "time_h" in header else 0
                    vi = header.index(var)
                    si = header.index(sd_name) if (sd_name and sd_name in header) else -1
                    rsi = header.index(rep_sd_name) if rep_sd_name in header else -1
                    pts_all = []
                    for row in rows:
                        if len(row) <= max(ti, vi):
                            continue
                        t, v = _num(row[ti]), _num(row[vi])
                        if t is None or v is None:
                            continue
                        sd = _num(row[si]) if (si >= 0 and si < len(row)) else None
                        rsd = _num(row[rsi]) if (rsi >= 0 and rsi < len(row)) else None
                        pts_all.append((t, v, sd, rsd))
                    if len(pts_all) > max_points:
                        stride = (len(pts_all) + max_points - 1) // max_points
                        sampled = pts_all[::stride]
                        if sampled[-1] != pts_all[-1]:
                            sampled.append(pts_all[-1])
                    else:
                        sampled = pts_all
                    pts = [[t, v] for t, v, sd, rsd in sampled]
                    has_sd = any(sd is not None for t, v, sd, rsd in sampled)
                    has_rep_sd = any(rsd is not None for t, v, sd, rsd in sampled)
                    sd_pts = ([[t, sd] if sd is not None else None for t, v, sd, rsd in sampled]
                              if si >= 0 else [])
                    rep_sd_pts = ([[t, rsd] if rsd is not None else None for t, v, sd, rsd in sampled]
                                  if rsi >= 0 else [])
                    label = meta.get("condition") or meta.get("treatment") or meta.get("title") or slug
                    series_out.append({
                        "slug": slug, "label": label, "condition": meta.get("condition", ""),
                        "treatment": meta.get("treatment", ""),
                        "treatment_start_h": meta.get("treatment_start_h", 0.0),
                        "kind": meta.get("kind", ""),
                        "n_founders": meta.get("n_founders"), "title": meta.get("title", ""),
                        "replicates": _meta_replicates(meta),
                        "replicate_seeds": meta.get("replicate_seeds") or [],
                        "points": pts, "sd_points": sd_pts, "rep_sd_points": rep_sd_pts,
                        "has_sd": bool(has_sd), "has_rep_sd": bool(has_rep_sd),
                        "steady_values": _steady_values_for_var(rdir, var),
                    })
                return self._json({"variable": var, "series": series_out, "errors": errors})
            if path == "/api/signals":
                return self._json(DEFAULT_SIGNALS)
            m = re.match(r"^/api/runs/([^/]+)/lineage$", path)
            if m:
                slug = m.group(1)
                if not slug_ok(slug) or not os.path.isdir(os.path.join(RESULTS_DIR, slug)):
                    return self._err(404, "unknown run")
                out = build_lineage(slug)
                if not out:
                    return self._err(404, "no lineage data for this run (no events or snapshots recorded)")
                return self._json(out)
            m = re.match(r"^/api/runs/([^/]+)/field$", path)
            if m:
                slug = m.group(1)
                qs = urllib.parse.parse_qs(u.query)
                try:
                    z = float(qs.get("z", ["0"])[0])
                    t_h = float(qs.get("t", ["0"])[0])
                    res = int(float(qs.get("res", ["61"])[0]))
                except (TypeError, ValueError):
                    return self._err(400, "bad z/t/res")
                out = _run_field(slug, z, t_h, res) if slug_ok(slug) else None
                if not out:
                    return self._err(404, "no field for run")
                return self._json(out)
            if path == "/api/curves/presets":
                return self._json(CURVE_PRESETS)
            if path == "/api/treatments/presets":
                return self._json(TREATMENT_PRESETS)
            if path == "/api/arrangements":
                return self._json(arrangements())
            if path == "/api/jobs":
                jobs = list_jobs()
                for st in jobs:
                    jid = st.get("id")
                    jd = os.path.join(JOBS_DIR, jid) if jid else ""
                    if jd and os.path.isdir(jd):
                        if st.get("status") in ("done", "failed", "cancelled"):
                            st["disk_bytes"] = _dir_disk_bytes_cached(jd, os.path.join(jd, "status.json"))
                        else:
                            _dgb = (st.get("resources") or {}).get("disk_gb")
                            st["disk_bytes"] = int(float(_dgb) * 1024 ** 3) if _dgb else dir_size_bytes(jd)
                    _rslugs = [x for x in (st.get("result_slugs") or []) if isinstance(x, str) and slug_ok(x)]
                    if st.get("result_slug") and slug_ok(st.get("result_slug")) and st.get("result_slug") not in _rslugs:
                        _rslugs.append(st.get("result_slug"))
                    _rd_total = 0
                    _rd_any = False
                    for _rs in _rslugs:
                        _rdir = os.path.join(RESULTS_DIR, _rs)
                        if os.path.isdir(_rdir):
                            _rd_any = True
                            _rd_total += _dir_disk_bytes_cached(_rdir, os.path.join(_rdir, "metadata.json"))
                    st["result_disk_bytes"] = _rd_total if _rd_any else None
                return self._json(jobs)
            m = re.match(r"^/api/jobs/([^/]+)$", path)
            if m:
                jid = m.group(1)
                st = read_status(jid)
                if not st:
                    return self._err(404, "unknown job")
                jd, _ = job_paths(jid)
                if st.get("status") == "running":
                    st["log_tail"] = tail_file(os.path.join(jd, "job.log"), 20000)
                if os.path.isdir(jd):
                    if st.get("status") in ("done", "failed", "cancelled"):
                        st["disk_bytes"] = _dir_disk_bytes_cached(jd, os.path.join(jd, "status.json"))
                    else:
                        _dgb = (st.get("resources") or {}).get("disk_gb")
                        st["disk_bytes"] = int(float(_dgb) * 1024 ** 3) if _dgb else dir_size_bytes(jd)
                _rslugs = [x for x in (st.get("result_slugs") or []) if isinstance(x, str) and slug_ok(x)]
                if st.get("result_slug") and slug_ok(st.get("result_slug")) and st.get("result_slug") not in _rslugs:
                    _rslugs.append(st.get("result_slug"))
                _rd_total = 0
                _rd_any = False
                for _rs in _rslugs:
                    _rdir = os.path.join(RESULTS_DIR, _rs)
                    if os.path.isdir(_rdir):
                        _rd_any = True
                        _rd_total += _dir_disk_bytes_cached(_rdir, os.path.join(_rdir, "metadata.json"))
                st["result_disk_bytes"] = _rd_total if _rd_any else None
                return self._json(st)
            return self._err(404, "not found")
        except BrokenPipeError:
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self._err(500, str(e))
            except Exception:
                pass

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        path = u.path
        try:
            m = re.match(r"^/api/jobs/([^/]+)/cancel$", path)
            if m:
                jid = urllib.parse.unquote(m.group(1))
                if not slug_ok(jid):
                    return self._err(400, "invalid job id")
                if not read_status(jid):
                    return self._err(404, "unknown job")
                token = self.headers.get("X-Cancel-Token", "").strip()
                admin_pw = self.headers.get("X-Admin-Password", "").strip()
                authorized = verify_job_cancel_token(jid, token) or (
                    bool(ADMIN_PASSWORD) and hmac.compare_digest(str(admin_pw), str(ADMIN_PASSWORD))
                )
                if not authorized:
                    return self._err(403, "invalid or missing cancel token")
                st = cancel_job(jid)
                if not st:
                    return self._err(404, "unknown job")
                return self._json({"ok": True, "id": jid, "status": st.get("status")})
            # ---- cohort dataset upload / editing / OncoKB / analysis ----
            if cohort_mod is not None:
                if path == "/api/cohort/upload":
                    try:
                        body = self._read_json(cap=int(cohort_mod.MAX_UPLOAD_BYTES * 1.5) + 1024 * 1024)
                    except ValueError as e:
                        return self._err(413, str(e))
                    if not isinstance(body, dict):
                        return self._err(400, "invalid upload payload")
                    filename = str(body.get("filename") or "dataset.tar.gz")
                    b64 = body.get("content_b64") or body.get("data") or ""
                    if not isinstance(b64, str) or not b64.strip():
                        return self._err(400, "content_b64 is required")
                    try:
                        if "," in b64[:80] and b64[:80].lower().startswith("data:"):
                            b64 = b64.split(",", 1)[1]
                        raw = base64.b64decode(b64, validate=False)
                    except Exception:
                        return self._err(400, "content_b64 is not valid base64")
                    try:
                        ds = cohort_mod.create_dataset_from_tar(filename, raw)
                    except ValueError as e:
                        return self._err(400, str(e))
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "could not parse cBioPortal archive: %s" % e)
                    return self._json(cohort_mod.dataset_public(ds["id"], unassigned_limit=400))
                m = re.match(r"^/api/cohort/datasets/([^/]+)/muts2params$", path)
                if m:
                    dsid = urllib.parse.unquote(m.group(1))
                    if not cohort_mod.valid_dataset_id(dsid) or not cohort_mod.load_dataset(dsid):
                        return self._err(404, "unknown cohort dataset")
                    try:
                        body = self._read_json(cap=20 * 1024 * 1024)
                    except ValueError as e:
                        return self._err(400, str(e))
                    if not isinstance(body, dict):
                        return self._err(400, "invalid table payload")
                    try:
                        cohort_mod.update_dataset_table(dsid, rows=body.get("rows"), reset=bool(body.get("reset")))
                    except ValueError as e:
                        return self._err(400, str(e))
                    return self._json(cohort_mod.dataset_public(dsid, unassigned_limit=int(body.get("unassigned_limit", 400) or 400)))
                m = re.match(r"^/api/cohort/datasets/([^/]+)/oncokb$", path)
                if m:
                    dsid = urllib.parse.unquote(m.group(1))
                    if not cohort_mod.valid_dataset_id(dsid) or not cohort_mod.load_dataset(dsid):
                        return self._err(404, "unknown cohort dataset")
                    try:
                        body = self._read_json(cap=1024 * 1024)
                    except ValueError as e:
                        return self._err(400, str(e))
                    if not isinstance(body, dict):
                        return self._err(400, "invalid OncoKB payload")
                    try:
                        if body.get("action") == "filter" or body.get("toggle_only"):
                            cohort_mod.set_oncokb_filter(dsid, bool(body.get("active")))
                        elif body.get("disable"):
                            cohort_mod.set_oncokb_filter(dsid, False)
                        else:
                            api_key = str(body.get("api_key") or "").strip()
                            if not api_key:
                                return self._err(400, "An OncoKB API key is required.")
                            cohort_mod.annotate_oncokb(
                                dsid, api_key,
                                scope=str(body.get("scope") or "mapped"),
                                apply_filter=bool(body.get("apply_filter", True)),
                                base_url=os.environ.get("ONCOKB_API_BASE", "https://www.oncokb.org/api/v1"))
                    except PermissionError as e:
                        return self._err(401, str(e))
                    except ValueError as e:
                        return self._err(400, str(e))
                    except RuntimeError as e:
                        return self._err(502, str(e))
                    return self._json(cohort_mod.dataset_public(dsid, unassigned_limit=int(body.get("unassigned_limit", 400) or 400)))
                m = re.match(r"^/api/results/([^/]+)/cohort/analysis$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    try:
                        body = self._read_json(cap=2 * 1024 * 1024)
                    except ValueError as e:
                        return self._err(400, str(e))
                    try:
                        out = cohort_mod.cohort_analysis(slug, body if isinstance(body, dict) else {})
                    except KeyError:
                        return self._err(404, "unknown cohort result")
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "cohort analysis failed: %s" % e)
                    return self._json(out)
                if path == "/api/admin/verify":
                    try:
                        body = self._read_json(cap=64 * 1024)
                    except Exception:
                        return self._err(400, "invalid password payload")
                    pw = body.get("password") if isinstance(body, dict) else ""
                    if ADMIN_PASSWORD and pw is not None and hmac.compare_digest(str(pw), str(ADMIN_PASSWORD)):
                        return self._json({"ok": True})
                    return self._err(403, "invalid admin password")
            if cellcycle_mod is not None:
                m = re.match(r"^/api/runs/([^/]+)/lineage/regions$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    rdir = os.path.join(RESULTS_DIR, slug)
                    if not slug_ok(slug) or not os.path.isfile(os.path.join(rdir, "metadata.json")):
                        return self._err(404, "unknown run")
                    body = self._read_json(cap=2 * 1024 * 1024)
                    regions = body.get("regions") if isinstance(body, dict) else None
                    if not isinstance(regions, list):
                        return self._err(400, "regions must be a list")
                    if len(regions) > 80:
                        return self._err(400, "too many regions (maximum 80)")
                    cleaned_regions = []
                    for idx, reg in enumerate(regions):
                        if not isinstance(reg, dict):
                            return self._err(400, "each region must be an object")
                        spec = reg.get("spec")
                        if not isinstance(spec, dict):
                            return self._err(400, "each region needs a region specification")
                        cleaned_regions.append({
                            "id": str(reg.get("id") if reg.get("id") is not None else (idx + 1)),
                            "label": str(reg.get("label") or ("R%d" % (idx + 1))),
                            "spec": spec,
                        })
                    try:
                        out = cellcycle_mod.region_cell_assignments(rdir, slug=slug, regions=cleaned_regions)
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "region assignment failed: " + str(e))
                    return self._json(out)
                m = re.match(r"^/api/runs/([^/]+)/cellcycle/compare$", path)
                if m:
                    slug = urllib.parse.unquote(m.group(1))
                    rdir = os.path.join(RESULTS_DIR, slug)
                    if not slug_ok(slug) or not os.path.isfile(os.path.join(rdir, "metadata.json")):
                        return self._err(404, "unknown run")
                    body = self._read_json(cap=2 * 1024 * 1024)
                    selections = body.get("selections") if isinstance(body, dict) else None
                    if not isinstance(selections, list) or not selections:
                        return self._err(400, "selections must be a non-empty list")
                    if len(selections) > 80:
                        return self._err(400, "too many comparison groups (maximum 80)")
                    cleaned = []
                    for idx, sel in enumerate(selections):
                        if not isinstance(sel, dict):
                            return self._err(400, "each selection must be an object")
                        region = sel.get("region")
                        if region is not None and not isinstance(region, dict):
                            return self._err(400, "invalid region specification")
                        cleaned.append({
                            "key": str(sel.get("key") or ("group-%d" % (idx + 1))),
                            "label": str(sel.get("label") or ""),
                            "t0": sel.get("t0"),
                            "t1": sel.get("t1"),
                            "region": region,
                        })
                    try:
                        out = _analyze_cellcycle_selections(rdir, slug, cleaned)
                    except Exception as e:  # noqa: BLE001
                        return self._err(500, "cell-cycle comparison failed: " + str(e))
                    return self._json(out)
            if model_graph_mod is not None:
                m = re.match(r"^/api/models/([^/]+)/drafts$", path)
                if m and path.endswith("/drafts"):
                    mid = urllib.parse.unquote(m.group(1))
                    man = _model_for_id_or_none(mid)
                    if not man:
                        return self._err(404, "unknown model")
                    try:
                        files = model_graph_mod.load_model_files(man)
                    except Exception as e:  # noqa: BLE001
                        return self._err(400, str(e))
                    draft_id = "draft-" + os.urandom(8).hex()
                    with _model_drafts_lock:
                        if len(_model_drafts) > 20:
                            # drop oldest
                            for k in list(_model_drafts.keys())[:5]:
                                _model_drafts.pop(k, None)
                        _model_drafts[draft_id] = {"files": files, "base_id": mid, "base_manifest": dict(man), "edits": 0}
                    return self._json({"ok": True, "draft_id": draft_id, "base_id": mid, "overview": _draft_graph_overview(files)})
                m = re.match(r"^/api/drafts/([^/]+)/edit$", path)
                if m:
                    d = _draft_get(m.group(1))
                    if not d:
                        return self._err(404, "unknown draft")
                    body = self._read_json(cap=5 * 1024 * 1024)
                    res = _draft_apply_edit(d["files"], body)
                    if res.get("error"):
                        return self._err(400, res["error"])
                    d["edits"] = int(d.get("edits", 0)) + 1
                    mod = res.get("module") or body.get("module") or ""
                    out = {"ok": True, "draft_id": m.group(1), "edit": res}
                    if mod:
                        try:
                            out["module_graph"] = _draft_module_graph(d["files"], mod)
                        except Exception:
                            pass
                    else:
                        try:
                            out["overview"] = _draft_graph_overview(d["files"])
                        except Exception:
                            pass
                    try:
                        out["validation"] = model_graph_mod.validate_model_files(d["files"], include_warnings=True)
                    except Exception:
                        out["validation"] = []
                    return self._json(out)
                m = re.match(r"^/api/drafts/([^/]+)/save$", path)
                if m:
                    d = _draft_get(m.group(1))
                    if not d:
                        return self._err(404, "unknown draft")
                    body = self._read_json(cap=5 * 1024 * 1024)
                    name = str(body.get("name") or "").strip()
                    if not name:
                        return self._err(400, "model name is required")
                    files = d["files"]
                    errs = model_graph_mod.validate_model_files(files)
                    if errs:
                        return self._json({"error": "Validation errors must be fixed before saving", "validation": errs}, 400)
                    rendered = model_graph_mod.render_model_files_to_dict(files)
                    mid = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "model"
                    base_id, suffix = mid, 2
                    while os.path.isdir(os.path.join(MODELS_DIR, mid)):
                        mid = f"{base_id}-{suffix}"; suffix += 1
                    mdir = os.path.join(MODELS_DIR, mid)
                    os.makedirs(mdir, exist_ok=True)
                    for mod in rendered.get("modules") or []:
                        md = os.path.join(mdir, mod["name"]); os.makedirs(md, exist_ok=True)
                        with open(os.path.join(md, "reactions.csv"), "w") as f: f.write(mod.get("reactions") or "")
                        with open(os.path.join(md, "rateLaws.csv"), "w") as f: f.write(mod.get("rate_laws") or "")
                        with open(os.path.join(md, "parameters.csv"), "w") as f: f.write(mod.get("parameters") or "")
                    lk = rendered.get("linking") or {}
                    if lk.get("name"):
                        md = os.path.join(mdir, lk["name"]); os.makedirs(md, exist_ok=True)
                        with open(os.path.join(md, "reactions.csv"), "w") as f: f.write(lk.get("reactions") or "")
                        with open(os.path.join(md, "rateLaws.csv"), "w") as f: f.write(lk.get("rate_laws") or "")
                        with open(os.path.join(md, "parameters.csv"), "w") as f: f.write(lk.get("parameters") or "")
                    base_man = d.get("base_manifest") or {}
                    manifest = {"id": mid, "name": name, "predefined": False,
                                "modules": [m0["name"] for m0 in rendered.get("modules") or []],
                                "linking": lk.get("name", base_man.get("linking", "linking2023")),
                                "created": time.strftime("%Y-%m-%dT%H:%M:%S")}
                    cb = rendered.get("callbacks") or (files.get("manifest") or {}).get("callbacks")
                    if cb:
                        manifest["callbacks"] = cb
                    spm = rendered.get("signal_parameters") or base_man.get("signal_parameters")
                    if spm:
                        manifest["signal_parameters"] = spm
                    if base_man.get("sheet_analyses"):
                        manifest["sheet_analyses"] = base_man.get("sheet_analyses")
                    if base_man.get("sheet_import"):
                        manifest["sheet_import"] = base_man.get("sheet_import")
                    src_nb = os.path.join(MODELS_DIR, str(base_man.get("id", "")), str(base_man.get("source_notebook") or "source_notebook.ipynb"))
                    if base_man.get("source_notebook") and os.path.isfile(src_nb):
                        try:
                            shutil.copyfile(src_nb, os.path.join(mdir, "source_notebook.ipynb"))
                            manifest["source_notebook"] = "source_notebook.ipynb"
                        except Exception:
                            pass
                    manifest["edited_from"] = base_man.get("id")
                    _atomic_write_text(os.path.join(mdir, "manifest.json"), json.dumps(manifest, indent=1))
                    with _model_drafts_lock:
                        _model_drafts.pop(m.group(1), None)
                    return self._json(manifest)
            if path == "/api/models/import/analyze":
                body = self._read_json(cap=20 * 1024 * 1024)
                content = body.get("content")
                if not isinstance(content, str) or not content.strip():
                    return self._err(400, "notebook content is required")
                res = analyze_sheet(content, str(body.get("filename", "uploaded.ipynb")))
                return self._json(res, 200 if res.get("ok") else 400)
            if path == "/api/models/import/uncombine":
                body = self._read_json(cap=50 * 1024 * 1024)
                res = uncombine_model_files(
                    body.get("reactions", ""),
                    body.get("rate_laws", body.get("rateLaws", "")),
                    body.get("parameters", ""),
                    modules=body.get("modules") or [],
                    linking_name=body.get("linking") or body.get("linking_name") or "linking2023")
                if res.get("error"):
                    return self._err(400, res["error"])
                return self._json(res)
            if path == "/api/models/import/resolve":
                body = self._read_json(cap=50 * 1024 * 1024)
                res = resolve_imported_model(
                    body.get("modules") or [], body.get("linking") or {},
                    name=body.get("name"), notebook_content=body.get("notebook_content"),
                    analysis=body.get("analysis"), notebook_name=str(body.get("notebook_name", "")),
                    callbacks=body.get("callbacks"), signal_parameters=body.get("signal_parameters"))
                if "error" in res:
                    return self._err(400, res["error"])
                return self._json({**res, "ok": True})
            if path == "/api/models":
                body = self._read_json()
                name = str(body.get("name", "")).strip()
                if not name:
                    return self._err(400, "model name required")
                modules = body.get("modules") or []
                linking = body.get("linking") or {}
                def _files_ok(d):
                    return all(isinstance(d.get(k), str) and d.get(k).strip()
                               for k in ("reactions", "rate_laws", "parameters"))
                if not isinstance(modules, list) or not modules:
                    return self._err(400, "at least one module required")
                seen = set()
                for mod in modules:
                    mn = str(mod.get("name", "")).strip()
                    if not re.fullmatch(r"[A-Za-z0-9_-]+", mn or ""):
                        return self._err(400, f"invalid module name: {mn!r}")
                    if mn in seen:
                        return self._err(400, f"duplicate module name: {mn}")
                    seen.add(mn)
                    if not _files_ok(mod):
                        return self._err(400, f"module {mn}: reactions, rate_laws and parameters files are all required")
                link_name = str(linking.get("name", "linking2023") or "linking2023").strip()
                if not re.fullmatch(r"[A-Za-z0-9_-]+", link_name):
                    return self._err(400, f"invalid linking module name: {link_name!r}")
                if not _files_ok(linking):
                    return self._err(400, "linking module: reactions, rate_laws and parameters files are all required")
                cbks, cbk_err = validate_callbacks(body.get("callbacks"))
                if cbk_err:
                    return self._err(400, cbk_err)
                mid = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "model"
                base_id, suffix = mid, 2
                while os.path.isdir(os.path.join(MODELS_DIR, mid)):
                    mid = f"{base_id}-{suffix}"; suffix += 1
                mdir = os.path.join(MODELS_DIR, mid)
                def _write_module(dname, d):
                    md = os.path.join(mdir, dname)
                    os.makedirs(md, exist_ok=True)
                    for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
                        with open(os.path.join(md, fn), "w") as f:
                            f.write(d[key])
                for mod in modules:
                    _write_module(str(mod["name"]).strip(), mod)
                _write_module(link_name, linking)
                manifest = {"id": mid, "name": name, "predefined": False,
                            "modules": [str(m["name"]).strip() for m in modules],
                            "linking": link_name,
                            "created": time.strftime("%Y-%m-%dT%H:%M:%S")}
                if cbks:
                    manifest["callbacks"] = cbks
                _atomic_write_text(os.path.join(mdir, "manifest.json"), json.dumps(manifest, indent=1))
                return self._json(manifest)
            if path == "/api/model/upload":
                body = self._read_json()
                fname = os.path.basename(str(body.get("filename", "uploaded.txt")))
                if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}", fname):
                    return self._err(400, "invalid filename")
                content = str(body.get("content", ""))
                if len(content) > 5 * 1024 * 1024:
                    return self._err(413, "uploaded file too large (maximum 5 MB)")
                os.makedirs(MODELS_DIR, exist_ok=True)
                _atomic_write_text(os.path.join(MODELS_DIR, fname), content)
                return self._json({"ok": True, "path": f"data/models/{fname}"})
            if path == "/api/export/transcode":
                qs = urllib.parse.parse_qs(u.query)
                fmt = (qs.get("format", [""])[0] or "").lower()
                if fmt not in ("mp4", "mov"):
                    return self._err(400, "format must be mp4 or mov")
                try:
                    n = int(self.headers.get("Content-Length", 0) or 0)
                except (TypeError, ValueError):
                    n = 0
                if n <= 0:
                    return self._err(400, "empty video body")
                if n > 600 * 1024 * 1024:
                    return self._err(413, "video too large for transcode (>600 MB)")
                tmp_root = os.path.join(DATA_DIR, "tmp")
                os.makedirs(tmp_root, exist_ok=True)
                tmpdir = tempfile.mkdtemp(prefix="movie-", dir=tmp_root)
                inp = os.path.join(tmpdir, "input.webm")
                outp = os.path.join(tmpdir, "output." + fmt)
                try:
                    remaining = n
                    with open(inp, "wb") as f:
                        while remaining > 0:
                            chunk = self.rfile.read(min(1 << 20, remaining))
                            if not chunk:
                                break
                            f.write(chunk)
                            remaining -= len(chunk)
                    if remaining != 0:
                        return self._err(400, "incomplete upload")
                    mux_args = ["mp4mux", "faststart=true", "!"] if fmt == "mp4" else ["qtmux", "!"]
                    cmd = ["gst-launch-1.0", "-q", "-e",
                           "filesrc", "location=" + inp, "!",
                           "decodebin", "!", "videoconvert", "!",
                           "video/x-raw,format=I420", "!",
                           "x264enc", "tune=zerolatency", "speed-preset=veryfast", "bitrate=6000", "!"] + \
                          mux_args + ["filesink", "location=" + outp]
                    with transcode_lock:
                        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600)
                    if proc.returncode != 0 or not os.path.isfile(outp):
                        err_tail = (proc.stderr or b"").decode(errors="replace")[-600:]
                        return self._err(500, "transcode failed: " + (err_tail or "gst-launch error"))
                    data = open(outp, "rb").read()
                    ctype = "video/mp4" if fmt == "mp4" else "video/quicktime"
                    return self._send(200, data, ctype, filename="movie." + fmt)
                except FileNotFoundError:
                    return self._err(501, "video transcoding unavailable (gst-launch-1.0 not installed on server)")
                except subprocess.TimeoutExpired:
                    return self._err(504, "video transcode timed out")
                finally:
                    shutil.rmtree(tmpdir, ignore_errors=True)
            if path == "/api/export/tiff":
                body = self._read_json(cap=64 * 1024 * 1024)
                data_url = str(body.get("png", ""))
                b64 = data_url.split(",", 1)[-1] if "," in data_url else data_url
                try:
                    import base64 as _b64
                    import io as _io
                    raw = _b64.b64decode(b64)
                    from PIL import Image as _Image
                    img = _Image.open(_io.BytesIO(raw))
                    if img.mode not in ("RGB", "RGBA"):
                        img = img.convert("RGB")
                    buf = _io.BytesIO()
                    img.save(buf, format="TIFF")
                    return self._send(200, buf.getvalue(), "image/tiff", filename="chart.tiff")
                except ImportError:
                    return self._err(501, "TIFF conversion requires Pillow (pip install Pillow) on the server")
                except Exception as e:
                    return self._err(400, f"invalid PNG data: {e}")
            if path == "/api/field/preview":
                body = self._read_json()
                pts = body.get("points", [])
                signals = body.get("signals") or DEFAULT_SIGNALS
                dim = int(body.get("dim", 2))
                domain_um = float(body.get("domain_um", 600.0))
                dens = body.get("density")
                if dens is None and body.get("n_founders") is not None:
                    vol = (4.0 / 3.0) * 3.141592653589793 * (domain_um / 2) ** 3 if dim == 3 else 3.141592653589793 * (domain_um / 2) ** 2
                    dens = max(float(body["n_founders"]), 1.0) / vol
                out = compute_fields(pts, signals, float(body.get("z", 0)), dens if dens is not None else 1.0 / (11.0 ** dim),
                                     dim=dim, domain_um=domain_um, res=int(body.get("res", 61)))
                return self._json(out)
            if path == "/api/jobs":
                body = self._read_json()
                try:
                    _mode_req = str(body.get("mode") or "").lower()
                    _rtype_req = str(body.get("run_type") or "").lower()
                    if _mode_req == "cohort" or _rtype_req == "cohort":
                        if cohort_mod is None:
                            return self._err(500, "cohort module unavailable")
                        _dsid = str(body.get("cohort_dataset_id") or body.get("dataset_id") or "").strip()
                        if not _dsid or not cohort_mod.valid_dataset_id(_dsid) or not cohort_mod.load_dataset(_dsid):
                            return self._err(400, "cohort_dataset_id must reference an uploaded cohort dataset")
                        body["mode"] = "cohort"
                        body["run_type"] = "cohort"
                        body["cohort_dataset_id"] = _dsid
                        body["replicates"] = 1
                    try:
                        _rep = int(body.get("replicates", 1) or 1)
                    except (TypeError, ValueError):
                        _rep = 1
                    body["replicates"] = max(1, min(_rep, 50))
                    _mid = str(body.get("model_id") or "tf7-combined")
                    _man = get_model(_mid) if _mid else None
                    if _man:
                        _aliases = _apply_model_param_aliases(body, _man)
                        if _aliases:
                            body["parameter_aliases"] = _aliases
                        _apply_model_bulk_defaults(body, _man)
                        _ensure_spec_signal_curves(body, _manifest_signal_parameters(_man))
                    _normalize_spec_curves(body)
                    if str(body.get("mode", "")).lower() == "spatial":
                        body["snapshot_cap_mb"] = importer_mod.normalize_snapshot_cap_mb(body.get("snapshot_cap_mb"))
                    _analyses = body.get("sheet_analyses") if isinstance(body.get("sheet_analyses"), list) else None
                    if _analyses is None and _man and isinstance(_man.get("sheet_analyses"), list):
                        _analyses = _man.get("sheet_analyses")
                    if _analyses:
                        body["sheet_analyses"] = _analyses
                        if notebook_analyses_mod is not None and not body.get("store_all_species"):
                            try:
                                _req_species = notebook_analyses_mod.analysis_required_species(_analyses)
                            except Exception:
                                _req_species = []
                            if _req_species:
                                _defaults = ["cMyc", "Bcl2c", "BclxL", "Mcl1", "RelAnp50n", "cRelnp50n", "RelBnp52n", "CPARP"]
                                _cur = list(body.get("store_species") or [])
                                if not _cur:
                                    _cur = list(_defaults)
                                for _sp in _req_species:
                                    if _sp and _sp not in _cur:
                                        _cur.append(_sp)
                                body["store_species"] = _cur
                except Exception:
                    pass
                # disk guard: total jobs area cap
                try:
                    total_gb = dir_size_bytes(JOBS_DIR) / 1024 ** 3 if os.path.isdir(JOBS_DIR) else 0
                except OSError:
                    total_gb = 0
                if total_gb > JOBS_DISK_LIMIT_GB:
                    return self._err(507, f"jobs disk quota exceeded ({total_gb:.0f} GiB); delete old jobs")
                job_id = time.strftime("%Y%m%dT%H%M%S") + "-" + os.urandom(3).hex()
                cores = clamp_cores(body.get("cores", 8))
                status = {
                    "id": job_id, "status": "queued", "name": body.get("name", "untitled run"),
                    "mode": body.get("mode", "bulkGuided"),
                    "run_type": body.get("run_type") or body.get("mode", "bulkGuided"),
                    "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
                    "spec": body,
                    "progress": {"stage": "queued", "fraction": None, "eta_seconds": None,
                                 "elapsed_seconds": 0, "detail": "waiting in queue"},
                    "resources": {"cores": cores, "rss_gb": None, "mem_limit_gb": MEM_LIMIT_GB,
                                  "disk_gb": 0.0, "disk_limit_gb": JOB_DISK_LIMIT_GB},
                    "result_slug": None,
                }
                if status["mode"] == "bulkGuided":
                    status["mode"] = "bulk"
                write_status(job_id, status)
                cancel_token = secrets.token_urlsafe(32)
                write_job_cancel_token(job_id, cancel_token)
                job_queue.put(job_id)
                return self._json({"id": job_id, "status": "queued", "cores": cores,
                                   "cancel_token": cancel_token})
            return self._err(404, "not found")
        except BrokenPipeError:
            pass
        except ValueError as e:
            return self._err(400, str(e))
        except Exception as e:  # noqa: BLE001
            try:
                self._err(500, str(e))
            except Exception:
                pass

    def _admin_password_ok(self):
        pw = self.headers.get("X-Admin-Password", "") or ""
        if not pw:
            try:
                n = int(self.headers.get("Content-Length", 0) or 0)
                if 0 < n <= 64 * 1024:
                    raw = self.rfile.read(n)
                    body = json.loads(raw.decode("utf-8") or "{}")
                    if isinstance(body, dict):
                        pw = str(body.get("password") or body.get("admin_password") or "")
            except Exception:
                pw = ""
        return bool(ADMIN_PASSWORD) and hmac.compare_digest(str(pw), str(ADMIN_PASSWORD))

    def do_DELETE(self):
        u = urllib.parse.urlparse(self.path)
        try:
            m = re.match(r"^/api/results/([^/]+)$", u.path)
            if m:
                if not self._admin_password_ok():
                    return self._err(403, "admin password required or invalid")
                slug = urllib.parse.unquote(m.group(1))
                if not slug_ok(slug):
                    return self._err(400, "invalid result id")
                results_base = os.path.realpath(RESULTS_DIR)
                rdir = os.path.realpath(os.path.join(RESULTS_DIR, slug))
                if os.path.dirname(rdir) != results_base or not os.path.isdir(rdir):
                    return self._err(404, "unknown result")
                with importer_mod.RESULTS_IO_LOCK:
                    shutil.rmtree(rdir)
                    with _disk_size_lock:
                        _disk_size_cache.clear()
                    try:
                        importer_mod.build_index()
                    except Exception:
                        pass
                return self._json({"ok": True, "deleted": slug})
            m = re.match(r"^/api/cohort/datasets/([^/]+)$", u.path)
            if m:
                if not self._admin_password_ok():
                    return self._err(403, "admin password required or invalid")
                dsid = urllib.parse.unquote(m.group(1))
                if cohort_mod is None or not cohort_mod.valid_dataset_id(dsid):
                    return self._err(404, "unknown cohort dataset")
                ddir = cohort_mod.dataset_dir(dsid)
                if not os.path.isdir(ddir):
                    return self._err(404, "unknown cohort dataset")
                shutil.rmtree(ddir)
                return self._json({"ok": True, "deleted": dsid})
        except Exception as e:  # noqa: BLE001
            return self._err(500, str(e))
        m = re.match(r"^/api/drafts/([^/]+)$", u.path)
        if m:
            with _model_drafts_lock:
                existed = _model_drafts.pop(m.group(1), None) is not None
            if not existed:
                return self._err(404, "unknown draft")
            return self._json({"ok": True})
        m = re.match(r"^/api/models/([^/]+)$", u.path)
        if m:
            mid = m.group(1)
            if any(p["id"] == mid for p in PREDEFINED_MODELS):
                return self._err(400, "predefined models cannot be deleted")
            mp = os.path.join(MODELS_DIR, mid, "manifest.json")
            model_base = os.path.realpath(MODELS_DIR)
            model_dir = os.path.realpath(os.path.join(MODELS_DIR, mid))
            if model_id_ok(mid) and os.path.dirname(model_dir) == model_base and os.path.isfile(mp):
                shutil.rmtree(model_dir)
                return self._json({"ok": True, "deleted": mid})
            return self._err(404, "unknown custom model")
        return self._err(404, "not found")


_param_context_cache = {}


def parameter_context(model_id="tf7-combined"):
    """All combined-model parameters with the reaction(s) each participates in."""
    if model_id in _param_context_cache:
        return _param_context_cache[model_id]
    if model_id and model_id != "tf7-combined":
        man = get_model(model_id)
        if not man:
            return []
        base = os.path.join(MODELS_DIR, model_id)
        modules = [(m, m) for m in man.get("modules", [])]
        modules.append((man.get("linking", "linking2023"), "linking"))
    else:
        base = os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast", "moduleDefinitionFiles")
        modules = [(m, m) for m in ["TLR", "BCR", "NFkB-new", "cellCycle", "apoptosis-new", "differentiation"]]
        modules.append(("linking2023", "linking"))
    params = {}
    for mod, suffix in modules:
        pfile = os.path.join(base, mod, "parameters.csv")
        if os.path.isfile(pfile):
            with open(pfile, newline="", encoding="utf-8-sig") as f:
                for row in csv.DictReader(f):
                    pname = (row.get("parameter") or "").strip()
                    if not pname:
                        continue
                    try:
                        val = float(row.get("value", "nan"))
                    except (TypeError, ValueError):
                        val = row.get("value")
                    try:
                        dist = int(float(row.get("distribute", 0) or 0))
                    except (TypeError, ValueError):
                        dist = 0
                    params[f"{pname}-{suffix}"] = {"name": f"{pname}-{suffix}", "value": val,
                                                    "distribute": dist, "module": mod, "reactions": []}
        rfile = os.path.join(base, mod, "reactions.csv")
        if os.path.isfile(rfile):
            with open(rfile, newline="", encoding="utf-8-sig") as f:
                for row in csv.DictReader(f):
                    plist = (row.get("Parameters") or "").strip()
                    if not plist:
                        continue
                    rx = {"module": mod, "substrate": (row.get("Substrate") or "").strip(),
                          "products": (row.get("Products") or "").strip(),
                          "kinetic_law": (row.get("Kinetic Law") or "").strip(),
                          "modifiers": (row.get("Modifiers") or "").strip()}
                    for tok in plist.split():
                        cname = f"{tok}-{suffix}"
                        if cname in params:
                            params[cname]["reactions"].append(rx)
    out = sorted(params.values(), key=lambda r: r["name"])
    _param_context_cache[model_id] = out
    return out


CALLBACK_ROLES = {
    "switch": (("condition", "affect_up", "affect_down"), ("condition", "affect!", "affectNeg!")),
    "division": (("condition", "affect"), ("conditionCdh", "affectCdh!")),
    "death": (("condition", "affect"), ("conditionCPARP", "affectCPARP!")),
}
_CALLBACK_BANNED = ("include(", "eval(", "run(", "download(", "open(", "rm(", "mv(", "cp(", "mkpath(", "`", "parse(")


def validate_callbacks(cb):
    if cb is None:
        return None, None
    if not isinstance(cb, dict):
        return None, "callbacks must be an object"

    def _check_code(v, label):
        if not isinstance(v, str) or not v.strip():
            return None, f"{label} is required and must be non-empty Julia code"
        if len(v) > 8000:
            return None, f"{label} is too long (max 8000 chars)"
        low = v.lower()
        if any(b in low for b in _CALLBACK_BANNED):
            return None, f"{label} contains a disallowed construct"
        return v, None

    out = {}
    for role, (fields, _fns) in CALLBACK_ROLES.items():
        if role not in cb or cb.get(role) is None:
            continue
        spec = cb[role]
        if not isinstance(spec, dict):
            return None, f"callbacks.{role} must be an object"
        clean = {}
        for fld in fields:
            v, err = _check_code(spec.get(fld), f"callbacks.{role}.{fld}")
            if err:
                return None, err
            clean[fld] = v
        # optional fields (division steady-state affect)
        if role == "division" and spec.get("affect_no_new_cells"):
            v, err = _check_code(spec.get("affect_no_new_cells"), "callbacks.division.affect_no_new_cells")
            if err:
                return None, err
            clean["affect_no_new_cells"] = v
        out[role] = clean
    if cb.get("extra_deaths") is not None:
        ed = cb.get("extra_deaths")
        if not isinstance(ed, list):
            return None, "callbacks.extra_deaths must be a list"
        if len(ed) > 10:
            return None, "callbacks.extra_deaths supports at most 10 callbacks"
        cleaner = []
        seen = set()
        for i, d in enumerate(ed):
            if not isinstance(d, dict):
                return None, f"callbacks.extra_deaths[{i}] must be an object"
            nm = str(d.get("name", "") or "").strip()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", nm or ""):
                return None, f"callbacks.extra_deaths[{i}].name must be a valid Julia identifier"
            if nm in seen:
                return None, f"callbacks.extra_deaths: duplicate name {nm!r}"
            seen.add(nm)
            cnd, err = _check_code(d.get("condition"), f"callbacks.extra_deaths[{i}].condition")
            if err:
                return None, err
            aff, err = _check_code(d.get("affect"), f"callbacks.extra_deaths[{i}].affect")
            if err:
                return None, err
            cleaner.append({"name": nm, "condition": cnd, "affect": aff})
        if cleaner:
            out["extra_deaths"] = cleaner
    return out, None


def callbacks_file_text(callbacks):
    lines = ["# Generated from custom model definition (web app). Roles present override core defaults.",
             "# Condition scope: u (state vector), t, integrator. Affect scope: integrator (use integrator.u / integrator.uprev).",
             "# Species index globals from the core model are available (indexOfRb, indexOfCdh1, indexOfCPARP, indexOfMass, ...).",
             "cbk_idx(name) = findfirst(==(String(name)), syms)"]
    if "switch" in callbacks:
        s = callbacks["switch"]
        lines += ["", "function condition(u, t, integrator)", s["condition"], "end",
                  "function affect!(integrator)", s["affect_up"], "end",
                  "function affectNeg!(integrator)", s["affect_down"], "end"]
    if "division" in callbacks:
        s = callbacks["division"]
        lines += ["", "global CBK_HAS_DIVISION = true",
                  "function conditionCdh(u, t, integrator)", s["condition"], "end",
                  "function affectCdh!(integrator)", s["affect"], "end"]
        if s.get("affect_no_new_cells"):
            lines += ["function affectCdhNoNewCells!(integrator)", s["affect_no_new_cells"], "end"]
    if "death" in callbacks:
        s = callbacks["death"]
        lines += ["", "function conditionCPARP(u, t, integrator)", s["condition"], "end",
                  "function affectCPARP!(integrator)", s["affect"], "end"]
    extra = callbacks.get("extra_deaths") or []
    for d in extra:
        nm = d["name"]
        lines += ["", f"function condition{nm}(u, t, integrator)", d["condition"], "end",
                  f"function affect{nm}!(integrator)", d["affect"], "end"]
    lines += ["", "global CBK_EXTRA_DEATHS = Tuple{Function,Function}[]"]
    for d in extra:
        nm = d["name"]
        lines += [f"push!(CBK_EXTRA_DEATHS, (condition{nm}, affect{nm}!))"]
    return "\n".join(lines) + "\n"


def make_callbacks_file(callbacks, path):
    with open(path, "w") as f:
        f.write(callbacks_file_text(callbacks))
    return path


def model_parameters():
    # Merge every module parameters.csv (the combined table is generated at
    # runtime by prepareForSim; module files are the editable source of truth).
    seen = {}
    files = sorted(glob.glob(os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast", "moduleDefinitionFiles", "**", "parameters.csv"), recursive=True))
    files += sorted(glob.glob(os.path.join(MODELS_DIR, "**", "parameters.csv"), recursive=True))
    for path in files:
        if "/old/" in path:
            continue
        with open(path, newline="") as f:
            for row in csv.DictReader(f):
                name = row.get("parameter")
                if not name or name in seen:
                    continue
                try:
                    val = float(row.get("value", "nan"))
                except (TypeError, ValueError):
                    val = row.get("value")
                try:
                    dist = int(float(row.get("distribute", 0) or 0))
                except (TypeError, ValueError):
                    dist = 0
                seen[name] = {"name": name, "value": val, "distribute": dist}
    return sorted(seen.values(), key=lambda r: r["name"])


def model_files():
    base = os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast")
    out = []
    for root, _dirs, files in os.walk(base):
        for fn in files:
            p = os.path.join(root, fn)
            out.append({"name": os.path.relpath(p, base), "size": os.path.getsize(p)})
    return sorted(out, key=lambda x: x["name"])


def model_species():
    """All model species (syms) parsed from a generated variableNames.jl."""
    cands = [os.path.join(JULIA_DIR, "variableNames.jl")]
    cands += sorted(glob.glob(os.path.join(JOBS_DIR, "*", "output", "*", "Overexpression*", "modelFiles", "variableNames.jl")), reverse=True)
    cands += sorted(glob.glob(os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast", "**", "variableNames.jl"), recursive=True))
    for p in cands:
        if os.path.isfile(p):
            txt = open(p, errors="replace").read()
            m = re.search(r"syms\s*=\s*\[(.*?)\]", txt, re.S)
            if m:
                names = re.findall(r'"([^"]+)"', m.group(1))
                if names:
                    return names
    return ["cMyc", "Bcl2c", "BclxL", "Mcl1", "RelAnp50n", "cRelnp50n", "RelBnp52n", "CPARP", "cCytoC"]


# ---------------------------------------------------------------- reproducibility bundles
def _norm_pts(pts, default):
    if isinstance(pts, dict):
        pts = pts.get("points")
    out = []
    if isinstance(pts, (list, tuple)):
        for p in pts:
            if not isinstance(p, (list, tuple)) or len(p) < 2:
                continue
            try:
                out.append([float(p[0]), float(p[1])])
            except (TypeError, ValueError):
                pass
    return out if len(out) >= 2 else [[float(p[0]), float(p[1])] for p in default]


def _bulk_sheet_curves_mutations_from_condition(cond):
    """Map standard sheet condition labels / job specs to sheet-style curves & mutations."""
    zero = [[0.0, 0.0], [100000.0, 0.0]]
    cpg = PACKAGED_CPG_CURVE
    bcrp = PACKAGED_BCR_CURVE
    nikbase = [[0.0, 0.75], [100000.0, 0.75]]
    nikon = [[0.0, 0.0], [100000.0, 0.0]]
    cond_s = str(cond or "")
    toks = [t.strip() for t in cond_s.split("+")]
    base = toks[0] if toks else "noStim"
    tlr_ss, bcr_ss, nik_ss = zero, zero, nikbase
    tlr_tc = cpg if base == "CpG" else zero
    bcr_tc = bcrp if base == "BCR" else zero
    nik_tc = nikon if ("NIK" in toks or base == "NIK") else nikbase
    muts = []
    for tok in toks:
        m = re.match(r"^(1\.5|5)x?(cMyc|Bcl2)$", tok)
        if m:
            fac = float(m.group(1))
            pname = "k1_mycExp-linking" if m.group(2) == "cMyc" else "k1_bcl2Exp-linking"
            muts.append([pname, fac])
    return {"tlr_ss": tlr_ss, "tlr_tc": tlr_tc, "bcr_ss": bcr_ss, "bcr_tc": bcr_tc,
            "nik_ss": nik_ss, "nik_tc": nik_tc, "mutations": muts}


def _bulk_repro_spec(slug, meta):
    spec, jid = _load_job_spec(slug)
    n_founders = meta.get("n_founders") or 100
    divcv = meta.get("divCV")
    try:
        divcv = float(divcv)
    except (TypeError, ValueError):
        divcv = 0.072
    duration = meta.get("duration_h") or 144.0
    try:
        duration = float(duration)
    except (TypeError, ValueError):
        duration = 144.0
    pre_cv = 0.11
    max_gens = 12
    name = urllib.parse.unquote(str(meta.get("condition") or meta.get("title") or slug))
    if spec and spec.get("mode") == "bulk":
        curves = spec.get("curves") or {}
        def _cp(sig, phase, dflt):
            try:
                return _norm_pts((curves.get(sig) or {}).get(phase), dflt)
            except Exception:
                return _norm_pts(None, dflt)
        zero = [[0.0, 0.0], [100000.0, 0.0]]
        nikbase = [[0.0, 0.75], [100000.0, 0.75]]
        curv = {"tlr_ss": _cp("TLR", "SS", zero), "tlr_tc": _cp("TLR", "TC", zero),
                "bcr_ss": _cp("BCR", "SS", zero), "bcr_tc": _cp("BCR", "TC", zero),
                "nik_ss": _cp("NIK", "SS", nikbase), "nik_tc": _cp("NIK", "TC", nikbase)}
        all_curves = {}
        for sig_name, phases in curves.items():
            if not isinstance(phases, dict):
                continue
            dflt = nikbase if str(sig_name).upper() == "NIK" else zero
            all_curves[str(sig_name)] = {
                "SS": _cp(str(sig_name), "SS", dflt),
                "TC": _cp(str(sig_name), "TC", dflt),
            }
        for sig_name, dflt in (("TLR", zero), ("BCR", zero), ("NIK", nikbase)):
            if sig_name not in all_curves:
                all_curves[sig_name] = {"SS": _norm_pts(None, dflt), "TC": _norm_pts(None, dflt)}
        extra_signals = {k: v for k, v in all_curves.items() if k.upper() not in ("TLR", "BCR", "NIK")}
        muts = []
        driver_muts = []
        for m in spec.get("mutations") or []:
            try:
                entry = [str(m[0]), float(m[1])]
                muts.append(entry); driver_muts.append(entry)
            except (TypeError, IndexError, ValueError):
                pass
        trt = spec.get("treatment") or {}
        if trt.get("targets"):
            for m in trt.get("targets") or []:
                try:
                    muts.append([str(m[0]), float(m[1])])
                except (TypeError, IndexError, ValueError):
                    pass
        n_founders = spec.get("n_founders", n_founders)
        divcv = float(spec.get("divCV", divcv))
        duration = float(spec.get("duration_h", duration))
        max_gens = int(spec.get("max_gens", max_gens))
        name = str(spec.get("name") or name)
        res = {"curves": curv, "mutations": muts, "n_founders": int(n_founders or 100),
               "divCV": divcv, "duration_h": duration, "preCV": pre_cv, "max_gens": max_gens,
               "condition_name": name, "model_id": spec.get("model_id", "tf7-combined"),
               "all_curves": all_curves, "extra_signals": extra_signals,
               "seed": int(spec.get("seed", 123)),
               "screen": _spec_bool(spec.get("screen"), True),
               "driver_mutations": driver_muts, "driver_treatment": trt}
        for _bk in ("step_min", "pre_sim_time_min", "rng_mode", "param_draw_mode",
                    "zero_myd88", "initial_conditions", "founder_draws"):
            if spec.get(_bk) is not None:
                res[_bk] = copy.deepcopy(spec[_bk])
        if spec.get("store_all_species"):
            res["store_all_species"] = True
        elif spec.get("store_species"):
            res["store_species"] = spec["store_species"]
        return res
    cm = _bulk_sheet_curves_mutations_from_condition(meta.get("condition"))
    curv_std = {k: cm[k] for k in ("tlr_ss", "tlr_tc", "bcr_ss", "bcr_tc", "nik_ss", "nik_tc")}
    all_curves = {"TLR": {"SS": curv_std["tlr_ss"], "TC": curv_std["tlr_tc"]},
                  "BCR": {"SS": curv_std["bcr_ss"], "TC": curv_std["bcr_tc"]},
                  "NIK": {"SS": curv_std["nik_ss"], "TC": curv_std["nik_tc"]}}
    return {"curves": curv_std, "mutations": cm["mutations"], "n_founders": int(n_founders or 100), "divCV": divcv,
            "duration_h": duration, "preCV": pre_cv, "max_gens": max_gens,
            "condition_name": str(meta.get("condition") or slug), "model_id": "tf7-combined",
            "all_curves": all_curves, "extra_signals": {}, "seed": 123,
            "screen": bool(meta.get("screened", True)),
            "driver_mutations": cm["mutations"], "driver_treatment": {}}


def _jl_vec(pairs):
    return "[" + ", ".join("[" + ", ".join(repr(float(v)) for v in p[:2]) + "]" for p in pairs) + "]"


def _jl_str(s):
    return json.dumps(str(s))


def _safe_cond_name(name):
    s = re.sub(r"[^A-Za-z0-9_.+-]+", "_", str(name or "run")).strip("_")
    return s[:80] or "run"


def _sheet_conditions_cell_text(name, curves, mutations, extra_signals=None):
    zero = [[0.0, 0.0], [100000.0, 0.0]]
    nikbase = [[0.0, 0.75], [100000.0, 0.75]]
    tlr_ss = _norm_pts(curves.get("tlr_ss"), zero)
    tlr_tc = _norm_pts(curves.get("tlr_tc"), zero)
    bcr_ss = _norm_pts(curves.get("bcr_ss"), zero)
    bcr_tc = _norm_pts(curves.get("bcr_tc"), zero)
    nik_ss = _norm_pts(curves.get("nik_ss"), nikbase)
    nik_tc = _norm_pts(curves.get("nik_tc"), nikbase)
    pnames = []
    pvals = []
    # Match the app engines: MYD88 self-activation is always forced to 0
    pnames.append("k1_MYD88SELFACTIVATION-TLR"); pvals.append(0.0)
    for m in mutations:
        try:
            pn, val = str(m[0]), float(m[1])
        except (TypeError, IndexError, ValueError):
            continue
        pnames.append(pn); pvals.append(val)
    cond_name = _safe_cond_name(name)
    plist = "[" + ", ".join(_jl_str(p) for p in pnames) + "]"
    vlist = "[" + ", ".join(repr(float(v)) for v in pvals) + "]"
    # additional imported input curves (e.g. TNF, GR) in the same SS/TC sheet style
    extra_points_lines = []
    extra_signal_lines = []
    extra_array_names = []
    extra_push_lines = []
    seen_extra = set()
    for sig_name, phases in (extra_signals or {}).items():
        sname = str(sig_name or "").strip()
        if not sname or sname.upper() in ("TLR", "BCR", "NIK", "NIKBASE"):
            continue
        prefix = re.sub(r"[^a-z0-9_]", "_", sname.lower())
        if not prefix or not prefix[0].isalpha():
            prefix = "sig_" + prefix
        arrpref = re.sub(r"[^A-Za-z0-9_]", "_", sname.upper())
        if not arrpref or not arrpref[0].isalpha():
            arrpref = "SIG_" + arrpref
        if arrpref in seen_extra:
            continue
        seen_extra.add(arrpref)
        ph = phases if isinstance(phases, dict) else {}
        pss = _norm_pts(ph.get("SS"), zero)
        ptc = _norm_pts(ph.get("TC"), zero)
        extra_points_lines.append(f"{prefix}PointsSS = {_jl_vec(pss)}")
        extra_points_lines.append(f"{prefix}PointsTC = {_jl_vec(ptc)}")
        extra_signal_lines.append(f"{prefix}SignalSS = _interpCurve({prefix}PointsSS)")
        extra_signal_lines.append(f"{prefix}SignalTC = _interpCurve({prefix}PointsTC)")
        extra_array_names.append(f"{arrpref}SSArray=[]")
        extra_array_names.append(f"{arrpref}TCArray=[]")
        extra_push_lines.append(f"push!({arrpref}SSArray, {prefix}SignalSS)")
        extra_push_lines.append(f"push!({arrpref}TCArray, {prefix}SignalTC)")
    extra_points_text = ("\n" + "\n".join(extra_points_lines)) if extra_points_lines else ""
    extra_signals_text = ("\n" + "\n".join(extra_signal_lines)) if extra_signal_lines else ""
    extra_arrays_text = ("\n" + "\n".join(extra_array_names)) if extra_array_names else ""
    extra_pushes_text = ("\n" + "\n".join(extra_push_lines)) if extra_push_lines else ""
    return f'''########################################################################
### Conditions for this reproduction (generated from Multiscale Modelling Tool result) ###
### Follows the sheet convention: input curves are defined for SS and TC phases   ###
### (time in minutes), then conditions, mutations and signal arrays are push!ed.  ###
########################################################################

# Linear interpolation helper for input curves (time in minutes, value).
function _interpCurve(pts)
    # Returns slopes as is (not forced to Float64) so ForwardDiff dual time points work.
    return t -> begin
        t <= pts[1][1] && return pts[1][2]
        t >= pts[end][1] && return pts[end][2]
        for i in 1:length(pts)-1
            if pts[i][1] <= t <= pts[i+1][1]
                return pts[i][2] + (pts[i+1][2] - pts[i][2]) * (t - pts[i][1]) / (pts[i+1][1] - pts[i][1])
            end
        end
        return pts[end][2]
    end
end

# SS / TC input curve specifications
tlrPointsSS = {_jl_vec(tlr_ss)}
tlrPointsTC = {_jl_vec(tlr_tc)}
bcrPointsSS = {_jl_vec(bcr_ss)}
bcrPointsTC = {_jl_vec(bcr_tc)}
nikPointsSS = {_jl_vec(nik_ss)}
nikPointsTC = {_jl_vec(nik_tc)}{extra_points_text}

tlrSignalSS = _interpCurve(tlrPointsSS)
tlrSignalTC = _interpCurve(tlrPointsTC)
bcrSignalSS = _interpCurve(bcrPointsSS)
bcrSignalTC = _interpCurve(bcrPointsTC)
nikSignalSS = _interpCurve(nikPointsSS)
nikSignalTC = _interpCurve(nikPointsTC){extra_signals_text}

# Parameters that are mutated / modified in this run; these are NOT distributed
_MUTATED_PARAMS = Set{{String}}({json.dumps(pnames)})

conditions=[]
paramsToChange=[]
modifyAmount=[]
BCRSSArray=[]
BCRTCArray=[]
TLRSSArray=[]
TLRTCArray=[]
NIKSSArray=[]
NIKTCArray=[]{extra_arrays_text}

push!(conditions, {_jl_str(cond_name)})
push!(paramsToChange, {plist})
push!(modifyAmount, {vlist})
push!(BCRSSArray, bcrSignalSS)
push!(BCRTCArray, bcrSignalTC)
push!(TLRSSArray, tlrSignalSS)
push!(TLRTCArray, tlrSignalTC)
push!(NIKSSArray, nikSignalSS)
push!(NIKTCArray, nikSignalTC){extra_pushes_text}
'''


def _patch_sheet_params_cell(src, sim_name, n_founders, duration_h, max_gens, pre_cv, div_cv):
    def sub_line(pattern, replacement, s):
        return re.sub(pattern, lambda m: m.group(1) + replacement, s, count=1)
    src = sub_line(r'(?m)^(\s*global\s+SimName\s*=\s*)"[^"]*"', _jl_str(sim_name), src)
    src = sub_line(r'(?m)^(\s*numCells\s*=\s*)[^\s#]+', str(int(n_founders)), src)
    src = sub_line(r'(?m)^(\s*global\s+maxTimeTC\s*=\s*)(?:float\([^\n)]*\)|[^\s#\n]+)', f'float(60*{float(duration_h)})', src)
    src = sub_line(r'(?m)^(\s*maxGens\s*=\s*)[^\s#]+', str(int(max_gens)), src)
    src = sub_line(r'(?m)^(\s*preCV\s*=\s*)[^\s#]+', repr(float(pre_cv)), src)
    src = sub_line(r'(?m)^(\s*divCV\s*=\s*)[^\s#]+', repr(float(div_cv)), src)
    return src


def _model_raw_files(manifest):
    if not manifest:
        return None
    if manifest.get("predefined"):
        base = os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast", "moduleDefinitionFiles")
    else:
        base = os.path.join(MODELS_DIR, str(manifest.get("id", "")))
    mods = list(manifest.get("modules", []))
    link = manifest.get("linking", "linking2023")
    def read3(d):
        out = {}
        for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
            p = os.path.join(d, fn)
            out[key] = open(p, encoding="utf-8-sig", errors="replace").read() if os.path.isfile(p) else ""
        return out
    return {"modules": {m: read3(os.path.join(base, m)) for m in mods},
            "linking": {"name": link, "files": read3(os.path.join(base, link))}}


def _zadd_tree(zf, src_dir, zip_prefix):
    if not os.path.isdir(src_dir):
        return
    for root, dirs, files in os.walk(src_dir):
        for fn in files:
            p = os.path.join(root, fn)
            zf.write(p, arcname=os.path.join(zip_prefix, os.path.relpath(p, src_dir)))


def _bundle_model_into_zip(zf, manifest, include_project=True):
    """Add model files (moduleDefinitionFiles), helper dirs, Project/Manifest into the zip."""
    app_model = os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast")
    for sub in ("csv2Julia", "initialConditions", "utilityFunctions"):
        _zadd_tree(zf, os.path.join(app_model, sub), os.path.join("multiscaleModel_TF7_fast", sub))
    for fn in ("scanIncludes.jl", "variableNames.jl"):
        p = os.path.join(app_model, fn)
        if os.path.isfile(p):
            zf.write(p, arcname=os.path.join("multiscaleModel_TF7_fast", fn))
    raw = _model_raw_files(manifest)
    for mn, files in raw["modules"].items():
        for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
            zf.writestr(os.path.join("multiscaleModel_TF7_fast", "moduleDefinitionFiles", mn, fn), files[key])
    ln = raw["linking"]["name"]
    for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
        zf.writestr(os.path.join("multiscaleModel_TF7_fast", "moduleDefinitionFiles", ln, fn), raw["linking"]["files"][key])
    if include_project:
        for fn in ("Project.toml", "Manifest.toml"):
            p = os.path.join(JULIA_DIR, fn)
            if os.path.isfile(p):
                zf.write(p, arcname=fn)


def _generate_bulk_driver_notebook(slug, meta, spec, manifest):
    """Self-contained bulk reproduction notebook for models/results with additional imported
    time-dependent input signals (the sheet template only wires TLR/BCR/NIK). It keeps the
    sheet-style parameter/conditions/input-curve cells and runs the bundled bulk driver with
    the exact configuration (including imported signal->parameter mappings)."""
    extra = dict(spec.get("extra_signals") or {})
    all_curves = dict(spec.get("all_curves") or {})
    zero = [[0.0, 0.0], [100000.0, 0.0]]
    for sig_name in (manifest.get("signal_parameters") or {}) if manifest else {}:
        if str(sig_name).upper() not in ("TLR", "BCR", "NIK") and sig_name not in extra:
            extra[sig_name] = {"SS": zero, "TC": zero}
        if str(sig_name).upper() not in ("TLR", "BCR", "NIK") and sig_name not in all_curves:
            all_curves[sig_name] = {"SS": zero, "TC": zero}
    params = {
        "SimName": "reproduce_" + _safe_cond_name(slug),
        "numCells": int(spec.get("n_founders", 100)),
        "maxTimeTC_min": float(spec.get("duration_h", 144.0)) * 60.0,
        "maxGens": int(spec.get("max_gens", 12)),
        "preCV": float(spec.get("preCV", 0.11)),
        "divCV": float(spec.get("divCV", 0.072)),
        "seed": int(spec.get("seed", 123)),
    }
    param_lines = ["# Simulation parameters (bulk multiscale run)", "SimName = " + _jl_str(params["SimName"]),
                   f"numCells = {params['numCells']}",
                   f"maxTimeTC = float(60*{params['maxTimeTC_min'] / 60.0})",
                   f"maxGens = {params['maxGens']}",
                   f"preCV = {repr(params['preCV'])}",
                   f"divCV = {repr(params['divCV'])}",
                   f"seed = {params['seed']}"]
    if manifest and manifest.get("signal_parameters"):
        mapping = {str(k): str(v) for k, v in manifest["signal_parameters"].items()}
        param_lines.append("# Imported time-dependent signal -> parameter mappings")
        param_lines.append("signalParameters = " + julia_literal(mapping))
    cell_params = "\n".join(param_lines)
    cell_cond = _sheet_conditions_cell_text(spec.get("condition_name") or slug, spec.get("curves") or {},
                                            spec.get("mutations") or [], extra_signals=extra)
    driver_cfg = {
        "name": str(spec.get("condition_name") or slug),
        "n_founders": int(spec.get("n_founders", 100)),
        "divCV": float(spec.get("divCV", 0.072)),
        "duration_h": float(spec.get("duration_h", 144.0)),
        "seed": int(spec.get("seed", 123)),
        "screen": _spec_bool(spec.get("screen"), True),
        "max_gens": int(spec.get("max_gens", 12)),
        "curves": all_curves,
        "treatment": spec.get("driver_treatment") or {},
        "mutations": spec.get("driver_mutations") or [],
    }
    if manifest and manifest.get("signal_parameters"):
        driver_cfg["signal_parameters"] = {str(k): str(v) for k, v in manifest["signal_parameters"].items()}
    for _bk in ("step_min", "pre_sim_time_min", "rng_mode", "param_draw_mode",
                "zero_myd88", "initial_conditions", "founder_draws"):
        if spec.get(_bk) is not None:
            driver_cfg[_bk] = spec[_bk]
    if spec.get("store_all_species"):
        driver_cfg["store_all_species"] = True
    elif spec.get("store_species"):
        driver_cfg["store_species"] = spec["store_species"]
    env_lines = []
    if manifest:
        env_lines += [
            'ENV["BCELL_MODEL_MODULES_DIR"] = joinpath(@__DIR__, "multiscaleModel_TF7_fast", "moduleDefinitionFiles")',
            'ENV["BCELL_MODEL_MODULES"] = ' + _jl_str(",".join(manifest.get("modules", []))),
            'ENV["BCELL_MODEL_LINKING"] = ' + _jl_str(manifest.get("linking", "linking2023")),
        ]
        if manifest.get("callbacks"):
            env_lines.append('isfile(joinpath(@__DIR__, "custom_callbacks.jl")) && (ENV["BCELL_CALLBACKS_FILE"] = joinpath(@__DIR__, "custom_callbacks.jl"))')
    cfg_json = json.dumps(driver_cfg, indent=1)
    cell_run = "\n".join(env_lines) + ("\n" if env_lines else "") + '''# Build the exact bulk-driver config (including imported extra input signals) and run the bundled driver.
bulk_config_json = raw"""''' + cfg_json + '''"""
open(joinpath(@__DIR__, "bulk_config.json"), "w") do io
    write(io, bulk_config_json)
end
juliabin = joinpath(Sys.BINDIR, "julia")
run(`$juliabin --project=. --threads=auto tools/run_bulk.jl bulk_config.json outputs`)
'''
    nb = {
        "cells": [
            {"cell_type": "markdown", "metadata": {}, "source": [f"# Reproduce bulk run: {slug}\n",
                "\n", "Generated by the Multiscale Modelling Tool. Unzip this bundle into a folder and open this notebook in JupyterHub with a Julia kernel. The cells follow the sheet convention for simulation parameters, conditions, mutations and SS/TC input curves (including additional imported signals), then run the bundled bulk engine with the exact original configuration.\n"]},
            {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": cell_params.splitlines(keepends=True)},
            {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": cell_cond.splitlines(keepends=True)},
            {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": cell_run.splitlines(keepends=True)},
        ],
        "metadata": {"kernelspec": {"display_name": "Julia", "language": "julia", "name": "julia"}, "language_info": {"name": "julia"}},
        "nbformat": 4, "nbformat_minor": 5,
    }
    return json.dumps(nb, indent=1).encode()


def _generate_bulk_sheet_notebook(slug, meta, spec, manifest):
    tmpl_path = os.path.join(APP_ROOT, "templates", "sheet_template.ipynb")
    nb = json.load(open(tmpl_path))
    cells = nb.get("cells", [])
    params_idx = cond_idx = combine_idx = override_idx = None
    for i, c in enumerate(cells):
        if c.get("cell_type") != "code":
            continue
        s = "".join(c.get("source", []))
        if params_idx is None and "numCells=" in s and "divCV" in s and "maxTimeTC" in s:
            params_idx = i
        if "push!(conditions" in s and re.search(r"(?m)^\s*conditions\s*=\s*\[\s*\]", s):
            cond_idx = i
        if combine_idx is None and "modulesToInclude" in s:
            combine_idx = i
        if override_idx is None and "PARAM_OVERRIDES" in s:
            override_idx = i
    if params_idx is None or cond_idx is None:
        raise RuntimeError("sheet template missing parameter/conditions cells")
    # patch parameters cell
    s = "".join(cells[params_idx]["source"])
    s = _patch_sheet_params_cell(s, "reproduce_" + _safe_cond_name(slug), spec["n_founders"],
                                 spec["duration_h"], spec["max_gens"], spec["preCV"], spec["divCV"])
    cells[params_idx]["source"] = s.splitlines(keepends=True)
    # replace conditions cell
    cells[cond_idx]["source"] = _sheet_conditions_cell_text(spec["condition_name"], spec["curves"], spec["mutations"]).splitlines(keepends=True)
    # patch model combine cell for custom models
    if combine_idx is not None and manifest:
        s = "".join(cells[combine_idx]["source"])
        mods = manifest.get("modules", [])
        mod_list = "[" + ",".join(_jl_str(m) for m in mods) + "]"
        s = re.sub(r"modulesToInclude\s*=\s*\[[^\]]*\]", "modulesToInclude=" + mod_list, s, count=1)
        s = re.sub(r'linkingModuleName\s*=\s*"[^"]*"', "linkingModuleName=" + _jl_str(manifest.get("linking", "linking2023")), s, count=1)
        cells[combine_idx]["source"] = s.splitlines(keepends=True)
    # patch override cell: skip modules not present (for custom models); apply overrides when present
    if override_idx is not None:
        s = "".join(cells[override_idx]["source"])
        if "isfile(_pf) || continue" not in s:
            s = s.replace('    _pf = joinpath(_dstmod, mod, "parameters.csv")',
                          '    _pf = joinpath(_dstmod, mod, "parameters.csv")\n    isfile(_pf) || continue', 1)
        cells[override_idx]["source"] = s.splitlines(keepends=True)
    # patch getWhichParamsToDistribute to skip mutated parameters
    for i, c in enumerate(cells):
        if c.get("cell_type") == "code":
            s = "".join(c.get("source", []))
            if "function getWhichParamsToDistribute" in s and "distributeDict[thisParams[j,1]]" in s:
                s = s.replace("global distributeDict[thisParams[j,1]]=thisParams[j,3]",
                              "global distributeDict[thisParams[j,1]] = (String(thisParams[j,1]) in _MUTATED_PARAMS) ? 0 : thisParams[j,3]")
                c["source"] = s.splitlines(keepends=True)
                break
    # import custom callbacks (switch/division/death/extra deaths) into the sheet
    if manifest and manifest.get("callbacks") and isinstance(manifest.get("callbacks"), dict):
        cb_cell_idx = None
        for i, c in enumerate(cells):
            if c.get("cell_type") == "code":
                s_i = "".join(c.get("source", []))
                if "function getCallbackSets" in s_i or ("function conditionCdh" in s_i and "function affectCdh!" in s_i):
                    cb_cell_idx = i
                    break
        if cb_cell_idx is not None:
            cb_text = callbacks_file_text(manifest["callbacks"])
            cb_text += """
# Rebuild callback sets using the imported callbacks and any extra death callbacks.
function getCallbackSets()
    _extra = [ContinuousCallback(c, a, nothing, save_positions=(true,true)) for (c, a) in CBK_EXTRA_DEATHS]
    cb = ContinuousCallback(condition, affect!, affectNeg!, save_positions=(true,true))
    cb2 = ContinuousCallback(conditionCdh, affectCdh!, nothing, save_positions=(true,true))
    cb3 = ContinuousCallback(conditionCPARP, affectCPARP!, nothing, save_positions=(true,true))
    cb4 = ContinuousCallback(conditionCdh, affectCdhNoNewCells!, nothing, save_positions=(true,true))
    cbs = CallbackSet(cb, cb2, cb3, _extra...)
    cbNoDivision = CallbackSet(cb, cb3, _extra...)
    cbSteadyState = CallbackSet(cb, cb4)
    println("All callbacks defined")
    return cbs, cbNoDivision, cbSteadyState
end
"""
            new_cell = {"cell_type": "code", "execution_count": None, "metadata": {},
                        "outputs": [], "source": cb_text.splitlines(keepends=True)}
            cells.insert(cb_cell_idx + 1, new_cell)
    # clear outputs
    for c in cells:
        if c.get("cell_type") == "code":
            c["outputs"] = []; c["execution_count"] = None
    return json.dumps(nb, indent=1).encode()


def _load_job_spec(slug):
    """Find the job spec for a result slug (direct result_slug link, job-<id> slug, or source path)."""
    # Runtime directories may not exist in a clean checkout; job_spec.json stored
    # next to the result is still a valid fallback when data/jobs is absent.
    try:
        jids = os.listdir(JOBS_DIR) if os.path.isdir(JOBS_DIR) else []
    except OSError:
        jids = []
    def _spec_for_slug(st, slug, jid):
        spec = st.get("spec")
        crs = st.get("condition_results")
        if isinstance(crs, list):
            for cr in crs:
                if isinstance(cr, dict) and cr.get("slug") == slug:
                    return _single_condition_spec(spec, cr.get("index", 0))
        return spec
    for jid in jids:
        st = read_status(jid)
        if not st:
            continue
        if st.get("result_slug") == slug or slug == "job-" + jid or slug in (st.get("result_slugs") or []):
            return _spec_for_slug(st, slug, jid), jid
        crs = st.get("condition_results")
        if isinstance(crs, list) and any(isinstance(cr, dict) and cr.get("slug") == slug for cr in crs):
            return _spec_for_slug(st, slug, jid), jid
    jsp = os.path.join(RESULTS_DIR, slug, "job_spec.json")
    if os.path.isfile(jsp):
        try:
            with open(jsp, encoding="utf-8") as f:
                return json.load(f), None
        except Exception:
            pass
    src = ""
    try:
        mp = os.path.join(RESULTS_DIR, slug, "metadata.json")
        if os.path.isfile(mp):
            with open(mp, encoding="utf-8") as f:
                src = str(json.load(f).get("source", ""))
    except Exception:
        src = ""
    m = re.search(r"/jobs/([^/]+)/", src)
    if m:
        st = read_status(m.group(1))
        if st:
            return _spec_for_slug(st, slug, m.group(1)), m.group(1)
    return None, None


def _cfg_number_dict_value(text, key):
    """Extract a flat numeric Dict("name" => value, ...) assigned to key in a Julia config literal."""
    m = re.search(r'"' + re.escape(key) + r'"\s*=>\s*Dict\{[^}]*\}\((.*?)\)', text, re.S)
    if not m:
        return {}
    out = {}
    for pm in re.finditer(r'"([^"]+)"\s*=>\s*([-+0-9.eE]+)', m.group(1)):
        try:
            out[pm.group(1)] = float(pm.group(2))
        except ValueError:
            pass
    return out


def _recreate_from_condition(cond):
    cm = _bulk_sheet_curves_mutations_from_condition(cond)
    return {
        "TLR": {"SS": cm["tlr_ss"], "TC": cm["tlr_tc"]},
        "BCR": {"SS": cm["bcr_ss"], "TC": cm["bcr_tc"]},
        "NIK": {"SS": cm["nik_ss"], "TC": cm["nik_tc"]},
    }, cm["mutations"]


def recreate_payload(slug):
    """Return full New-run builder payload used to recreate the result with this slug."""
    rdir = os.path.join(RESULTS_DIR, slug)
    mp = os.path.join(rdir, "metadata.json")
    if not (slug_ok(slug) and os.path.isfile(mp)):
        return None, "unknown run"
    meta = json.load(open(mp))
    spec, jid = _load_job_spec(slug)
    warnings = []
    zero = [[0.0, 0.0], [100000.0, 0.0]]
    nikbase = [[0.0, 0.75], [100000.0, 0.75]]
    if spec and isinstance(spec, dict):
        mode = str(spec.get("mode", "bulk"))
        if mode == "bulkGuided":
            mode = "bulk"
        model_id = str(spec.get("model_id") or "tf7-combined")
        if model_id != "tf7-combined":
            m = get_model(model_id)
            if not m:
                warnings.append("The original custom model %r is no longer available; selected the default TF7 combined model instead." % model_id)
                model_id = "tf7-combined"
        def _norm_curve_pts(raw, dflt):
            try:
                return _norm_pts(raw, dflt)
            except Exception:
                return _norm_pts(None, dflt)
        curves = {}
        raw_curves = spec.get("curves") or {}
        if isinstance(raw_curves, dict):
            for sig, phases in raw_curves.items():
                if not isinstance(phases, dict):
                    continue
                dflt = nikbase if str(sig).upper() == "NIK" else zero
                curves[str(sig)] = {
                    "SS": _norm_curve_pts(phases.get("SS"), dflt),
                    "TC": _norm_curve_pts(phases.get("TC"), dflt),
                }
        for sig, dflt in (("TLR", zero), ("BCR", zero), ("NIK", nikbase)):
            if sig not in curves:
                curves[sig] = {"SS": _norm_pts(None, dflt), "TC": _norm_pts(None, dflt)}
        muts = []
        for m in spec.get("mutations") or []:
            try:
                muts.append([str(m[0]), float(m[1])])
            except (TypeError, IndexError, ValueError):
                pass
        trt = spec.get("treatment") or {}
        targets = []
        for tg in trt.get("targets") or []:
            try:
                targets.append([str(tg[0]), float(tg[1])])
            except (TypeError, IndexError, ValueError):
                pass
        treatment = {
            "name": str(trt.get("name", "") or ""),
            "start_h": float(trt.get("start_h", 0) or 0),
            "targets": targets,
        }
        arrangement = spec.get("arrangement") or {"kind": "preset", "preset": ""}
        if mode == "spatial" and isinstance(arrangement, dict) and arrangement.get("kind") == "custom":
            pts = []
            dim = int(arrangement.get("dim", 2) or 2)
            for p in arrangement.get("points") or []:
                if isinstance(p, list) and len(p) >= 3:
                    try:
                        pts.append([float(p[0]), float(p[1]), float(p[2]), str(p[3] if len(p) > 3 else "Tfh")])
                    except (TypeError, ValueError):
                        pass
            arrangement = {"kind": "custom", "dim": dim, "points": pts}
        payload = {
            "ok": True, "slug": slug, "title": meta.get("title") or slug,
            "job_name": str(spec.get("name") or meta.get("title") or slug),
            "condition_name": str(spec.get("condition_name") or meta.get("condition_name") or meta.get("condition") or ""),
            "model_id": model_id, "mode": mode,
            "run_type": str(spec.get("run_type") or mode),
            "cohort_dataset_id": str(spec.get("cohort_dataset_id") or spec.get("dataset_id") or meta.get("dataset_id") or ""),
            "n_founders": int(spec.get("n_founders", meta.get("n_founders") or 100) or 100),
            "divCV": float(spec.get("divCV", meta.get("divCV") if meta.get("divCV") is not None else 0.072) or 0.0),
            "duration_h": float(spec.get("duration_h", meta.get("duration_h") or 144.0) or 144.0),
            "seed": int(spec.get("seed", 123) if spec.get("seed") is not None else 123),
            "replicates": max(1, int(spec.get("replicates", meta.get("replicates", 1)) or 1)),
            "cores": int(spec.get("cores", 8) or 8),
            "snapshot_cap_mb": importer_mod.normalize_snapshot_cap_mb(spec.get("snapshot_cap_mb", meta.get("snapshot_cap_mb"))),
            "screen": _spec_bool(spec.get("screen"), True),
            "curves": curves, "mutations": muts, "treatment": treatment,
            "arrangement": arrangement,
            "store_all_species": bool(spec.get("store_all_species", False)),
            "store_species": list(spec.get("store_species") or []),
            "exact": True, "source_job": jid, "warnings": warnings,
        }
        for _bk in ("step_min", "pre_sim_time_min", "rng_mode", "param_draw_mode",
                    "zero_myd88", "max_gens", "initial_conditions", "founder_draws"):
            if spec.get(_bk) is not None:
                payload[_bk] = copy.deepcopy(spec[_bk])
        return payload, None

    # ---- fallback for pre-existing imported results without a stored job spec ----
    warnings.append("The original job submission was not stored for this result; settings were reconstructed from the result metadata/config (curves and seed may be approximate).")
    kind = str(meta.get("kind", "bulk")).lower()
    mode = "spatial" if kind == "spatial" else "bulk"
    model_id = str(meta.get("model_id") or "tf7-combined")
    if model_id != "tf7-combined" and not get_model(model_id):
        model_id = "tf7-combined"
    payload = {
        "ok": True, "slug": slug, "title": meta.get("title") or slug,
        "job_name": str(meta.get("title") or meta.get("condition") or slug),
        "condition_name": str(meta.get("condition_name") or meta.get("condition") or ""),
        "model_id": model_id, "mode": mode,
        "n_founders": int(meta.get("n_founders") or 100),
        "divCV": float(meta.get("divCV")) if str(meta.get("divCV", "")).strip() not in ("", "None", "null", "nan") else (0.072 if mode == "spatial" else 0),
        "duration_h": float(meta.get("duration_h") or 144.0),
        "seed": int(meta.get("seed", 123) if meta.get("seed") is not None else 123),
        "replicates": _meta_replicates(meta),
        "cores": 8,
        "snapshot_cap_mb": importer_mod.normalize_snapshot_cap_mb(meta.get("snapshot_cap_mb")),
        "screen": bool(meta.get("screened", True)) if meta.get("screened") is not None else True,
        "curves": {}, "mutations": [], "treatment": {},
        "arrangement": {"kind": "preset", "preset": ""},
        "store_all_species": bool(meta.get("store_all_species", False)),
        "store_species": list(meta.get("store_species") or []),
        "exact": False, "source_job": None, "warnings": warnings,
    }
    if mode == "spatial":
        cfg_text = ""
        for cand in (os.path.join(rdir, "config.txt"), os.path.join(meta.get("source") or "", "config.txt")):
            if os.path.isfile(cand):
                cfg_text = open(cand, errors="replace").read().strip()
                break
        if cfg_text:
            cpg = PACKAGED_CPG_CURVE
            bcrp = PACKAGED_BCR_CURVE
            tlr_name = str(_cfg_regex_value(cfg_text, "tlr_curve") or "none")
            bcr_name = str(_cfg_regex_value(cfg_text, "bcr_curve") or "none")
            payload["curves"] = {
                "TLR": {"SS": _cfg_points_from_text(cfg_text, "tlr_ss_points", zero),
                        "TC": _cfg_points_from_text(cfg_text, "tlr_tc_points", cpg if tlr_name.lower() == "cpg" else zero)},
                "BCR": {"SS": _cfg_points_from_text(cfg_text, "bcr_ss_points", zero),
                        "TC": _cfg_points_from_text(cfg_text, "bcr_tc_points", bcrp if bcr_name.lower() == "bcr" else zero)},
                "NIK": {"SS": _cfg_points_from_text(cfg_text, "nik_ss_points", nikbase),
                        "TC": _cfg_points_from_text(cfg_text, "nik_tc_points", nikbase)},
            }
            payload["n_founders"] = int(_cfg_regex_value(cfg_text, "n_tumour") or payload["n_founders"])
            payload["divCV"] = float(_cfg_regex_value(cfg_text, "divCV") if _cfg_regex_value(cfg_text, "divCV") is not None else payload["divCV"])
            payload["duration_h"] = float(_cfg_regex_value(cfg_text, "duration_h") or payload["duration_h"])
            payload["seed"] = int(_cfg_regex_value(cfg_text, "seed") or payload["seed"])
            trt_name = str(_cfg_regex_value(cfg_text, "treatment") or str(meta.get("treatment") or "none"))
            trt_start = _cfg_regex_value(cfg_text, "treatment_start_h")
            if trt_start is None:
                trt_start = meta.get("treatment_start_h") or 0.0
            if trt_name == "none":
                trt_name = ""
            payload["treatment"] = {"name": trt_name, "start_h": float(trt_start or 0.0), "targets": []}
            pm = _cfg_number_dict_value(cfg_text, "param_mods")
            payload["mutations"] = [[str(k), float(v)] for k, v in pm.items()]
            # arrangement preset/custom from template_csv
            tcfg = _cfg_regex_value(cfg_text, "template_csv")
            if tcfg and os.path.isfile(str(tcfg)):
                base = os.path.basename(str(tcfg))
                preset = base[:-4] if base.lower().endswith(".csv") else base
                if os.path.isfile(os.path.join(JULIA_DIR, "templates", base)):
                    payload["arrangement"] = {"kind": "preset", "preset": preset}
                else:
                    points = []
                    try:
                        with open(str(tcfg), newline="") as f:
                            rd = csv.reader(f)
                            hdr = next(rd, None)
                            for row in rd:
                                if not row or len(row) < 3:
                                    continue
                                try:
                                    if len(row) >= 4 and ("z" in str(hdr).lower()):
                                        points.append([float(row[0]), float(row[1]), float(row[2]), str(row[3])])
                                    else:
                                        points.append([float(row[0]), float(row[1]), 0.0, str(row[2])])
                                except (TypeError, ValueError):
                                    pass
                    except Exception:
                        points = []
                    dim_cfg = int(_cfg_regex_value(cfg_text, "dim") or 2)
                    if points:
                        payload["arrangement"] = {"kind": "custom", "dim": dim_cfg, "points": points}
                    else:
                        payload["arrangement"] = {"kind": "preset", "preset": "follicle_slice2d"}
            else:
                payload["arrangement"] = {"kind": "preset", "preset": "follicle_slice2d"}
    else:
        curves_fb, muts_fb = _recreate_from_condition(meta.get("condition"))
        payload["curves"] = curves_fb
        payload["mutations"] = muts_fb
        trt_name = str(meta.get("treatment") or "")
        if trt_name == "none":
            trt_name = ""
        payload["treatment"] = {"name": trt_name, "start_h": float(meta.get("treatment_start_h") or 0.0), "targets": []}
        payload["arrangement"] = {"kind": "preset", "preset": ""}
    return payload, None


def _cfg_regex_value(text, key):
    m = re.search(r'"' + re.escape(key) + r'"\s*=>\s*("(?:[^"]*)"|true|false|[-0-9.+eE]+)', text)
    if not m:
        return None
    v = m.group(1)
    if v == "true": return True
    if v == "false": return False
    if v.startswith('"'): return v[1:-1]
    try:
        return float(v) if any(c in v for c in ".eE") else int(v)
    except ValueError:
        return v


def _cfg_points_from_text(text, key, fallback):
    m = re.search(r'"' + re.escape(key) + r'"\s*=>\s*(\[\[.*?\]\])', text, re.S)
    if m:
        try:
            arr = json.loads(m.group(1))
            return _norm_pts(arr, fallback)
        except Exception:
            pass
    return _norm_pts(None, fallback)


def result_input_curves(slug):
    """Recover the SS/TC input curves used by a result (job spec, saved run config or
    legacy condition label) for display in the result panel."""
    rdir = os.path.join(RESULTS_DIR, slug)
    mp = os.path.join(rdir, "metadata.json")
    if not (slug_ok(slug) and os.path.isfile(mp)):
        return None
    try:
        meta = json.load(open(mp))
    except Exception:
        meta = {}
    curves = {}
    source = ""
    spec, _jid = _load_job_spec(slug)
    if isinstance(spec, dict):
        curves = _normalize_curves_map(spec.get("curves") or {})
        if curves:
            source = "job specification"
    if not curves:
        for cp in (os.path.join(rdir, "config.json"),
                   os.path.join(str(meta.get("source") or ""), "config.json")):
            if cp and os.path.isfile(cp):
                try:
                    cfg = json.load(open(cp))
                    c = _normalize_curves_map(cfg.get("curves") or {})
                    if c:
                        curves = c
                        source = "run config.json"
                        break
                except Exception:
                    pass
    if not curves:
        cfg_text = ""
        for cp in (os.path.join(rdir, "config.txt"),
                   os.path.join(str(meta.get("source") or ""), "config.txt")):
            if cp and os.path.isfile(cp):
                cfg_text = open(cp, errors="replace").read()
                break
        if cfg_text:
            zero = [[0.0, 0.0], [100000.0, 0.0]]
            nikbase = [[0.0, 0.75], [100000.0, 0.75]]
            tlr_name = str(_cfg_regex_value(cfg_text, "tlr_curve") or "none").lower()
            bcr_name = str(_cfg_regex_value(cfg_text, "bcr_curve") or "none").lower()
            curves = {
                "TLR": {"SS": _cfg_points_from_text(cfg_text, "tlr_ss_points", zero),
                        "TC": _cfg_points_from_text(cfg_text, "tlr_tc_points",
                                                     PACKAGED_CPG_CURVE if tlr_name == "cpg" else zero)},
                "BCR": {"SS": _cfg_points_from_text(cfg_text, "bcr_ss_points", zero),
                        "TC": _cfg_points_from_text(cfg_text, "bcr_tc_points",
                                                     PACKAGED_BCR_CURVE if bcr_name == "bcr" else zero)},
                "NIK": {"SS": _cfg_points_from_text(cfg_text, "nik_ss_points", nikbase),
                        "TC": _cfg_points_from_text(cfg_text, "nik_tc_points", nikbase)},
            }
            source = "run config.txt"
    if not curves:
        cm = _bulk_sheet_curves_mutations_from_condition(meta.get("condition"))
        curves = {
            "TLR": {"SS": cm["tlr_ss"], "TC": cm["tlr_tc"]},
            "BCR": {"SS": cm["bcr_ss"], "TC": cm["bcr_tc"]},
            "NIK": {"SS": cm["nik_ss"], "TC": cm["nik_tc"]},
        }
        source = "condition metadata"
    return {
        "ok": True, "slug": slug, "curves": curves, "source": source,
        "treatment": meta.get("treatment", ""),
        "treatment_start_h": meta.get("treatment_start_h", 0.0),
    }


def _generate_spatial_notebook(slug, meta, cfg_text, manifest):
    zero = [[0.0, 0.0], [100000.0, 0.0]]
    nikbase = [[0.0, 0.75], [100000.0, 0.75]]
    cpg = PACKAGED_CPG_CURVE
    bcrp = PACKAGED_BCR_CURVE
    tlr_name = _cfg_regex_value(cfg_text, "tlr_curve") or "none"
    bcr_name = _cfg_regex_value(cfg_text, "bcr_curve") or "none"
    tlr_tc_default = cpg if str(tlr_name).lower() == "cpg" else zero
    bcr_tc_default = bcrp if str(bcr_name).lower() == "bcr" else zero
    tlr_ss = _cfg_points_from_text(cfg_text, "tlr_ss_points", zero)
    tlr_tc = _cfg_points_from_text(cfg_text, "tlr_tc_points", tlr_tc_default)
    bcr_ss = _cfg_points_from_text(cfg_text, "bcr_ss_points", zero)
    bcr_tc = _cfg_points_from_text(cfg_text, "bcr_tc_points", bcr_tc_default)
    nik_ss = _cfg_points_from_text(cfg_text, "nik_ss_points", nikbase)
    nik_tc = _cfg_points_from_text(cfg_text, "nik_tc_points", nikbase)
    condition_name = _safe_cond_name(meta.get("condition") or meta.get("title") or meta.get("treatment") or slug)
    # mutations from job spec if available else from param_mods in cfg text
    spec, _jid = _load_job_spec(slug)
    muts = []
    if spec and spec.get("mode") == "spatial":
        for m in spec.get("mutations") or []:
            try:
                muts.append([str(m[0]), float(m[1])])
            except (TypeError, IndexError, ValueError):
                pass
    treatment = _cfg_regex_value(cfg_text, "treatment") or "none"
    treatment_start = _cfg_regex_value(cfg_text, "treatment_start_h") or 0.0
    params = {
        "SimName": "reproduce_" + _safe_cond_name(slug),
        "duration_h": _cfg_regex_value(cfg_text, "duration_h"),
        "n_tumour": _cfg_regex_value(cfg_text, "n_tumour"),
        "divCV": _cfg_regex_value(cfg_text, "divCV"),
        "seed": _cfg_regex_value(cfg_text, "seed"),
        "grid": _cfg_regex_value(cfg_text, "grid"),
        "domain_um": _cfg_regex_value(cfg_text, "domain_um"),
        "pitch_um": _cfg_regex_value(cfg_text, "pitch_um"),
        "max_cells": _cfg_regex_value(cfg_text, "max_cells"),
        "max_gens": _cfg_regex_value(cfg_text, "max_gens") or 25,
        "screen_autonomous": _cfg_regex_value(cfg_text, "screen_autonomous"),
        "treatment": treatment,
        "treatment_start_h": treatment_start,
        "model_modules": manifest.get("modules", []) if manifest else [],
        "model_linking": manifest.get("linking", "linking2023") if manifest else "linking2023",
    }
    pnames = ["k1_MYD88SELFACTIVATION-TLR"] + [m[0] for m in muts]
    pvals = [0.0] + [m[1] for m in muts]
    plist = "[" + ", ".join(_jl_str(p) for p in pnames) + "]"
    vlist = "[" + ", ".join(repr(float(v)) for v in pvals) + "]"
    param_lines = []
    for k in ("duration_h", "n_tumour", "divCV", "seed", "grid", "domain_um", "pitch_um", "max_cells", "max_gens", "screen_autonomous", "treatment", "treatment_start_h"):
        v = params[k]
        if isinstance(v, bool):
            sv = "true" if v else "false"
        elif isinstance(v, str):
            sv = _jl_str(v)
        elif v is None:
            sv = "nothing"
        else:
            sv = repr(v)
        param_lines.append(f"{k} = {sv}")
    cell_params = "# Simulation parameters (spatial multiscale run)\nSimName = " + _jl_str(params["SimName"]) + "\n" + "\n".join(param_lines)
    extra_curves_sheet = {}
    if spec and spec.get("mode") == "spatial":
        for sig_name, phases in (spec.get("curves") or {}).items():
            if str(sig_name).upper() in ("TLR", "BCR", "NIK") or not isinstance(phases, dict):
                continue
            extra_curves_sheet[str(sig_name)] = {
                "SS": _norm_pts(phases.get("SS"), zero),
                "TC": _norm_pts(phases.get("TC"), zero),
            }
    cell_cond = _sheet_conditions_cell_text(condition_name,
        {"tlr_ss": tlr_ss, "tlr_tc": tlr_tc, "bcr_ss": bcr_ss, "bcr_tc": bcr_tc,
         "nik_ss": nik_ss, "nik_tc": nik_tc}, muts, extra_signals=extra_curves_sheet)
    # Build the spatial cfg from the original config literal (preserves all fields/signals/curves)
    env_lines = []
    if manifest and not manifest.get("predefined"):
        mods_join = ",".join(manifest.get("modules", []))
        env_lines += [
            'ENV["BCELL_MODEL_MODULES_DIR"] = joinpath(@__DIR__, "multiscaleModel_TF7_fast", "moduleDefinitionFiles")',
            'ENV["BCELL_MODEL_MODULES"] = ' + _jl_str(mods_join),
            'ENV["BCELL_MODEL_LINKING"] = ' + _jl_str(manifest.get("linking", "linking2023")),
        ]
    if manifest and manifest.get("callbacks"):
        cbk_path = os.path.join(DATA_DIR, "tmp")
        os.makedirs(cbk_path, exist_ok=True)
        # callback file is bundled separately; written by caller
        env_lines.append('isfile(joinpath(@__DIR__, "custom_callbacks.jl")) && (ENV["BCELL_CALLBACKS_FILE"] = joinpath(@__DIR__, "custom_callbacks.jl"))')
        if "switch" in (manifest.get("callbacks") or {}):
            env_lines.append('ENV["SPATIAL_RB_CONTINUOUS"] = "1"')
    cell_run = "\n".join(env_lines) + ("\n" if env_lines else "") + '''# Build the spatial run config, write it, and run the spatial engine in a fresh Julia process.
# The configuration below is the exact configuration used for the original run (outputs go to ./outputs).
cfg = ''' + cfg_text + '''
cfg["outdir"] = joinpath(@__DIR__, "outputs")
if isfile(joinpath(@__DIR__, "template.csv"))
    cfg["template_csv"] = joinpath(@__DIR__, "template.csv")
end
open(joinpath(@__DIR__, "repro_config.jl"), "w") do io
    println(io, "cfg = " * repr(cfg))
end
juliabin = joinpath(Sys.BINDIR, "julia")
run(`$juliabin --project=. --threads=auto src/spatial.jl repro_config.jl`)
'''
    nb = {
        "cells": [
            {"cell_type": "markdown", "metadata": {}, "source": [f"# Reproduce spatial run: {slug}\n",
                "\n", "Generated by the Multiscale Modelling Tool. Unzip this bundle into a folder and open this notebook in JupyterHub with a Julia kernel. The cells below follow the sheet convention for parameters, conditions, mutations and input curves, then run the spatial engine with the exact original configuration.\n"]},
            {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": cell_params.splitlines(keepends=True)},
            {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": cell_cond.splitlines(keepends=True)},
            {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": cell_run.splitlines(keepends=True)},
        ],
        "metadata": {"kernelspec": {"display_name": "Julia", "language": "julia", "name": "julia"}, "language_info": {"name": "julia"}},
        "nbformat": 4, "nbformat_minor": 5,
    }
    return json.dumps(nb, indent=1).encode()


def _job_model_manifest(spec):
    mid = None
    if spec:
        mid = spec.get("model_id", "tf7-combined")
    if mid and mid != "tf7-combined":
        m = get_model(mid)
        if m:
            m = dict(m); m["predefined"] = bool(m.get("predefined", False))
            return m
    return dict(PREDEFINED_MODELS[0])


def generate_repro_zip(slug):
    rdir = os.path.join(RESULTS_DIR, slug)
    mp = os.path.join(rdir, "metadata.json")
    if not (slug_ok(slug) and os.path.isfile(mp)):
        return None, "unknown run"
    meta = json.load(open(mp))
    kind = str(meta.get("kind", "")).lower()
    spec, _jid = _load_job_spec(slug)
    manifest = _job_model_manifest(spec)
    if kind == "spatial":
        cfg_text = ""
        for cand in (os.path.join(rdir, "config.txt"), os.path.join(meta.get("source") or "", "config.txt")):
            if os.path.isfile(cand):
                cfg_text = open(cand, errors="replace").read().strip()
                break
        if not cfg_text:
            return None, "no run configuration (config.txt) available for this result"
        if spec and spec.get("mode") == "spatial":
            manifest = _job_model_manifest(spec)
        nb_bytes = _generate_spatial_notebook(slug, meta, cfg_text, manifest)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("reproduce.ipynb", nb_bytes)
            zf.writestr("README.txt", _repro_readme(slug, meta, "spatial"))
            try:
                _anb, _aerr = generate_run_analysis_notebook(slug, include="all")
                if _anb and not _aerr:
                    zf.writestr("analysis.ipynb", _anb)
            except Exception:
                pass
            _bundle_model_into_zip(zf, manifest)
            for fn, arc in [("src/spatial.jl", "src/spatial.jl"), ("core_setup.jl", "core_setup.jl")]:
                srcp = os.path.join(JULIA_DIR, fn)
                if os.path.isfile(srcp):
                    zf.write(srcp, arcname=arc)
            # template arrangement csv (result dir, source output dir, config path, or built-in template)
            tpath = None
            cands = [os.path.join(rdir, "template.csv"),
                     os.path.join(meta.get("source") or "", "template.csv"),
                     os.path.join(os.path.dirname(os.path.realpath(os.path.join(rdir, "config.txt"))), "template.csv")]
            _tcfg = _cfg_regex_value(cfg_text, "template_csv")
            if _tcfg:
                cands.append(str(_tcfg))
                _preset = _cfg_regex_value(cfg_text, "preset")
                if _preset and _preset in ("cd40_feeder_well3d", "dispersed3d", "dispersed_slice2d", "excluded3d", "excluded_slice2d", "follicle_slice2d", "organoid3d"):
                    cands.append(os.path.join(JULIA_DIR, "templates", _preset + ".csv"))
            # fallback: infer template name from run name (e.g. follicle2d -> follicle_slice2d)
            _rn = str(_cfg_regex_value(cfg_text, "runname") or "")
            for key, fn in (("follicle", "follicle_slice2d.csv"), ("dispersed", "dispersed_slice2d.csv"),
                            ("excluded", "excluded_slice2d.csv"), ("organoid", "organoid3d.csv")):
                if key in _rn.lower():
                    cands.append(os.path.join(JULIA_DIR, "templates", fn))
            for cand in cands:
                if cand and os.path.isfile(cand):
                    tpath = cand; break
            if tpath:
                zf.write(tpath, arcname="template.csv")
            # custom callbacks (if any)
            if manifest and manifest.get("callbacks"):
                tmpdir = tempfile.mkdtemp(prefix="cbk-", dir=os.path.join(DATA_DIR, "tmp")) if os.path.isdir(os.path.join(DATA_DIR, "tmp")) else tempfile.mkdtemp(prefix="cbk-")
                try:
                    cp = make_callbacks_file(manifest["callbacks"], os.path.join(tmpdir, "custom_callbacks.jl"))
                    zf.write(cp, arcname="custom_callbacks.jl")
                finally:
                    shutil.rmtree(tmpdir, ignore_errors=True)
        return buf.getvalue(), None
    # bulk
    bspec = _bulk_repro_spec(slug, meta)
    if bspec.get("model_id") and bspec["model_id"] != "tf7-combined":
        m = get_model(bspec["model_id"])
        if m:
            manifest = dict(m); manifest["predefined"] = bool(manifest.get("predefined", False))
    extra_signals = dict(bspec.get("extra_signals") or {})
    if manifest and manifest.get("signal_parameters"):
        zero_sig = {"SS": [[0.0, 0.0], [100000.0, 0.0]], "TC": [[0.0, 0.0], [100000.0, 0.0]]}
        for sig_name in manifest["signal_parameters"]:
            if str(sig_name).upper() not in ("TLR", "BCR", "NIK") and sig_name not in extra_signals:
                extra_signals[sig_name] = zero_sig
    use_driver_notebook = bool(extra_signals)
    if use_driver_notebook:
        bspec["extra_signals"] = extra_signals
        nb_bytes = _generate_bulk_driver_notebook(slug, meta, bspec, manifest)
    else:
        nb_bytes = _generate_bulk_sheet_notebook(slug, meta, bspec, manifest)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("reproduce.ipynb", nb_bytes)
        zf.writestr("README.txt", _repro_readme(slug, meta, "bulk"))
        try:
            _anb, _aerr = generate_run_analysis_notebook(slug, include="all")
            if _anb and not _aerr:
                zf.writestr("analysis.ipynb", _anb)
        except Exception:
            pass
        _bundle_model_into_zip(zf, manifest)
        if use_driver_notebook:
            for fn, arc in [("core_setup.jl", "core_setup.jl"), ("tools/run_bulk.jl", "tools/run_bulk.jl")]:
                srcp = os.path.join(JULIA_DIR, fn)
                if os.path.isfile(srcp):
                    zf.write(srcp, arcname=arc)
        if manifest and manifest.get("callbacks"):
            tmpdir = tempfile.mkdtemp(prefix="cbk-", dir=os.path.join(DATA_DIR, "tmp")) if os.path.isdir(os.path.join(DATA_DIR, "tmp")) else tempfile.mkdtemp(prefix="cbk-")
            try:
                cp = make_callbacks_file(manifest["callbacks"], os.path.join(tmpdir, "custom_callbacks.jl"))
                zf.write(cp, arcname="custom_callbacks.jl")
            finally:
                shutil.rmtree(tmpdir, ignore_errors=True)
    return buf.getvalue(), None


def _repro_readme(slug, meta, kind):
    lines = [
        "Multiscale Modelling Tool — reproducibility bundle",
        f"Result: {slug}",
        f"Title: {meta.get('title', '')}",
        f"Kind: {kind}",
        "",
        "How to run:",
        "1. Unzip this archive into a folder in your JupyterHub workspace.",
        "2. Open reproduce.ipynb in JupyterHub with a Julia kernel (Project.toml and Manifest.toml are included).",
        "3. Run the cells in order. Outputs are written under outputs/ (spatial) or the run's SSDoutputs folder (bulk sheet).",
        "",
        "The notebook follows the multiscale sheet format for simulation parameters, conditions, mutations and SS/TC input curves.",
        "analysis.ipynb is a self-contained Julia analysis notebook (cell-cycle analysis where available, notebook-detected predefined analyses, and run overview plots).",
    ]
    if kind == "spatial":
        lines.append("The spatial notebook's final cell runs the spatial engine (src/spatial.jl) with this run's exact configuration (template.csv included if used).")
    else:
        lines.append("The bulk sheet bundles multiscaleModel_TF7_fast (module definitions, initial conditions, csv2Julia, utilityFunctions) and defines this run's condition(s), mutations and input curves in the conditions cell.")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- model SBGN graph + draft editing
_model_drafts = {}
_model_drafts_lock = threading.Lock()


def _derive_cross_links(ov):
    """Species-level cross-module regulation entries derived from linking-module reactions."""
    if not isinstance(ov, dict):
        return []
    if isinstance(ov.get("cross_links"), list):
        return ov["cross_links"]
    mods_present = [str(m.get("name")) for m in (ov.get("modules") or []) if m.get("name")]
    mods_present_set = set(mods_present)
    link_mod = str((ov.get("linking") or {}).get("name") or (ov.get("linking") or {}).get("id") or "")
    hints = {"cMyc": "cellCycle", "cMyct": "cellCycle", "cycD": "cellCycle", "cycdt": "cellCycle", "Cycdt": "cellCycle",
             "p27": "cellCycle", "Mass": "cellCycle", "GM": "cellCycle", "fateSwitch": "cellCycle", "newSwitch": "cellCycle",
             "r31switch": "cellCycle", "RasP": "cellCycle", "Bcl2t": "apoptosis-new", "Bclxlt": "apoptosis-new",
             "BclxLt": "apoptosis-new", "Mcl1t": "apoptosis-new", "A20": "differentiation", "tA20": "differentiation",
             "IRF4": "differentiation", "Blimp1": "differentiation"}
    links = []
    seen = set()
    for conn in ov.get("connections") or []:
        for ev in conn.get("evidence") or []:
            if not isinstance(ev, dict) or ev.get("type") != "linking_reaction":
                continue
            sub = [t for t in str(ev.get("substrate") or "").split() if t]
            prod = [t for t in str(ev.get("products") or "").split() if t]
            mod_toks = [t for t in str(ev.get("modifiers") or "").split() if t]
            sbm = ev.get("species_by_module") or {}
            sub_set, prod_set, mod_set = set(sub), set(prod), set(mod_toks)
            targets = []
            if prod_set:
                for m, sps in sbm.items():
                    hit = [x for x in sps if x in prod_set]
                    if hit:
                        targets.append({"module": str(m), "species": hit})
            if not targets and sub_set:
                for m, sps in sbm.items():
                    hit = [x for x in sps if x in sub_set]
                    if hit:
                        targets.append({"module": str(m), "species": hit})
            if not targets and prod:
                targets.append({"module": "Linking", "species": prod})
            # Remap linking-only target species to their downstream module when known
            remapped = []
            for t in targets:
                sps = list(t["species"])
                if t["module"] in ("Linking", link_mod):
                    buckets = {}
                    for sp in sps:
                        hint = hints.get(sp)
                        if hint and hint in mods_present_set:
                            buckets.setdefault(hint, []).append(sp)
                        else:
                            buckets.setdefault("Linking", []).append(sp)
                    for md, ss in buckets.items():
                        remapped.append({"module": md, "species": ss})
                else:
                    remapped.append(t)
            targets = remapped
            sources = []
            if mod_set:
                for m, sps in sbm.items():
                    hit = [x for x in sps if x in mod_set]
                    if hit:
                        sources.append({"module": str(m), "species": hit})
            if sub_set:
                for m, sps in sbm.items():
                    hit = [x for x in sps if x in sub_set]
                    if hit and not any(t["module"] == str(m) for t in targets):
                        sources.append({"module": str(m), "species": hit})
            target_mods = set(t["module"] for t in targets)
            sources = [x for x in sources if x["module"] not in target_mods and x["module"] not in ("Linking", link_mod)]
            # dedupe modules/species lists
            def dedupe_items(items):
                out = []
                seen_m = {}
                for it in items:
                    m = it["module"]
                    if m in seen_m:
                        for sp in it["species"]:
                            if sp not in seen_m[m]["species"]:
                                seen_m[m]["species"].append(sp)
                    else:
                        obj = {"module": m, "species": list(dict.fromkeys(it["species"]))}
                        seen_m[m] = obj
                        out.append(obj)
                return out
            sources = dedupe_items(sources)
            targets = dedupe_items(targets)
            if not sources or not targets:
                continue
            if not prod:
                effect = "degradation / removal"
            elif not sub:
                effect = "synthesis / expression"
            else:
                effect = "conversion / processing"
            key = (int(ev.get("row_index", -1)), tuple((x["module"], tuple(sorted(x["species"]))) for x in sources),
                   tuple((x["module"], tuple(sorted(x["species"]))) for x in targets))
            if key in seen:
                continue
            seen.add(key)
            links.append({
                "id": "cross-%d" % len(links),
                "row_index": ev.get("row_index"),
                "linking_module": ev.get("module") or link_mod,
                "sources": sources,
                "targets": targets,
                "from_modules": list(dict.fromkeys(x["module"] for x in sources)),
                "to_modules": list(dict.fromkeys(x["module"] for x in targets)),
                "from_species": sorted(set(sp for x in sources for sp in x["species"])),
                "to_species": sorted(set(sp for x in targets for sp in x["species"])),
                "substrate": " ".join(sub),
                "products": " ".join(prod),
                "modifiers": " ".join(mod_toks),
                "kinetic_law": ev.get("kinetic_law") or "",
                "parameters": ev.get("parameters") or "",
                "effect": effect,
                "raw": ev.get("raw") or ""
            })
    order = {m: i for i, m in enumerate(mods_present)}
    links.sort(key=lambda l: (min([order.get(m, 99) for m in l["to_modules"]] or [99]),
                              min([order.get(m, 99) for m in l["from_modules"]] or [99]), l.get("row_index") if isinstance(l.get("row_index"), int) else 0))
    return links


def _trimmed_model_graph(graph):
    if not isinstance(graph, dict):
        return graph
    try:
        ov = graph.get("overview", graph)
        if isinstance(ov, dict):
            ov["cross_links"] = _derive_cross_links(ov)
        for c in ov.get("connections") or []:
            ev = c.get("evidence") or []
            c["evidence_count"] = len(ev)
            c["evidence"] = ev[:2]
        ov["module_edges"] = ov.get("connections") or []
        for m in ov.get("modules") or []:
            lo = m.get("linking_overrides") or []
            m["linking_overrides_count"] = len(lo)
            m["linking_overrides"] = lo[:2]
        if isinstance(ov.get("linking"), dict):
            lo = ov["linking"].get("overrides") or []
            ov["linking"]["overrides_count"] = len(lo)
            ov["linking"]["overrides"] = lo[:3]
        for ie in ov.get("input_entries") or []:
            rs = ie.get("reactions") or []
            ie["reaction_count"] = len(rs)
            ie["reactions"] = rs[:6]
        for k in list(graph.keys()):
            if k != "overview" and k != "module_graphs":
                pass
        if "overview" in graph:
            graph["overview"] = ov
        return graph
    except Exception:
        return graph


def _model_for_id_or_none(model_id):
    mid = str(model_id or "").strip()
    if not mid:
        return None
    try:
        return get_model(mid)
    except Exception:
        return None


def _draft_get(draft_id):
    with _model_drafts_lock:
        d = _model_drafts.get(str(draft_id or ""))
    return d


def _draft_graph_overview(files):
    if model_graph_mod is None:
        return None
    g = model_graph_mod.build_model_graph_from_files(files)
    return _trimmed_model_graph(g)


def _draft_module_graph(files, module_name):
    if model_graph_mod is None:
        return None
    g = model_graph_mod.build_module_graph_from_files(files, module_name)
    return g


def _draft_apply_edit(files, body):
    action = str(body.get("action") or "").strip()
    module = str(body.get("module") or "").strip()
    if not action:
        return {"error": "action is required"}
    try:
        if action == "update_reaction":
            mod = module or str(body.get("module_name") or "")
            row_index = body.get("row_index")
            fields = body.get("fields") or {}
            if row_index is None or not isinstance(fields, dict):
                return {"error": "row_index and fields are required"}
            row = model_graph_mod.update_reaction_row(files, mod, int(row_index), fields)
            return {"ok": True, "row": row, "module": mod}
        if action == "add_reaction":
            mod = module or str(body.get("module_name") or "")
            reaction = body.get("reaction") or body.get("fields") or {}
            if not isinstance(reaction, dict):
                return {"error": "reaction fields are required"}
            row = model_graph_mod.add_reaction(files, mod, reaction)
            return {"ok": True, "row": row, "module": mod}
        if action == "delete_reaction":
            mod = module or str(body.get("module_name") or "")
            row = model_graph_mod.delete_reaction(files, mod, int(body.get("row_index")))
            return {"ok": True, "row": row, "module": mod}
        if action == "update_parameter":
            mod = module or str(body.get("module_name") or "")
            key = body.get("name") if body.get("name") is not None else body.get("param_name", body.get("row_index"))
            val = body.get("value")
            dist = body.get("distribute")
            row = model_graph_mod.update_parameter(files, mod, key, val, dist)
            return {"ok": True, "row": row, "module": mod}
        if action == "update_rate_law":
            mod = module or str(body.get("module_name") or "")
            key = body.get("name") if body.get("name") is not None else body.get("rate_law", body.get("row_index"))
            df = body.get("definition")
            new_name = body.get("new_name")
            row = model_graph_mod.update_rate_law(files, mod, key, df, new_name=new_name)
            return {"ok": True, "row": row, "module": mod}
        if action == "add_parameter":
            mod = module or str(body.get("module_name") or "")
            name = str(body.get("name") or body.get("parameter") or "").strip()
            val = str(body.get("value") if body.get("value") is not None else "1")
            dist = str(body.get("distribute") if body.get("distribute") is not None else "0")
            if not name:
                return {"error": "parameter name is required"}
            target = files.get("linking") if mod in ("linking", files.get("manifest", {}).get("linking")) else (files.get("modules") or {}).get(mod)
            if not target:
                return {"error": "unknown module: " + mod}
            rows = target.setdefault("parameters", [])
            for r in rows:
                if str(r.get("parameter") or r.get("name") or "").strip() == name:
                    row = model_graph_mod.update_parameter(files, mod, name, val, dist)
                    return {"ok": True, "row": row, "module": mod}
            idx = len(rows)
            row = {"row_index": idx, "line_number": idx + 2, "parameter": name, "name": name, "value": val, "distribute": dist, "raw": ""}
            try:
                model_graph_mod._refresh_parameter_row(row)
            except Exception:
                row["raw"] = name + "," + val + "," + dist
            rows.append(row)
            return {"ok": True, "row": row, "module": mod}
        if action == "update_callbacks":
            cb = body.get("callbacks")
            clean = model_graph_mod.update_callbacks(files, cb)
            return {"ok": True, "callbacks": clean, "module": ""}
        return {"error": "unknown action: " + action}
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}


# ---------------------------------------------------------------- notebook-detected analyses
def _series_table(slug):
    p = os.path.join(RESULTS_DIR, slug, "series.csv")
    if not os.path.isfile(p):
        return [], []
    with open(p, newline="") as f:
        r = list(csv.reader(f))
    if not r:
        return [], []
    cols = r[0]
    rows = []
    for row in r[1:]:
        vals = []
        for v in row:
            try:
                x = float(v)
                vals.append(None if (x != x or x in (float("inf"), float("-inf"))) else x)
            except (TypeError, ValueError):
                vals.append(None)
        rows.append(vals)
    return cols, rows


def run_sheet_analyses_payload(slug):
    rdir = os.path.join(RESULTS_DIR, slug)
    if not (slug_ok(slug) and os.path.isfile(os.path.join(rdir, "metadata.json"))):
        return None, "unknown run"
    meta = json.load(open(os.path.join(rdir, "metadata.json")))
    spec, jid = _load_job_spec(slug)
    analyses_specs = None
    source_label = ""
    if spec:
        if isinstance(spec.get("sheet_analyses"), list) and spec.get("sheet_analyses"):
            analyses_specs = spec.get("sheet_analyses")
            mid = spec.get("model_id") or "tf7-combined"
            m = get_model(mid)
            source_label = (m or {}).get("name") or mid
    if not analyses_specs:
        model_id = None
        if spec:
            model_id = spec.get("model_id")
        if not model_id:
            model_id = meta.get("model_id")
        if model_id:
            m = get_model(model_id)
            if m and isinstance(m.get("sheet_analyses"), list) and m.get("sheet_analyses"):
                analyses_specs = m.get("sheet_analyses")
                source_label = m.get("name") or model_id
    if not analyses_specs:
        return {"ok": True, "slug": slug, "source": "", "analyses": []}, None
    cols, rows = _series_table(slug)
    lower_cols = {str(c).strip().lower(): i for i, c in enumerate(cols)}
    time_idx = 0
    for tname in ("time_h", "time", "t"):
        if tname in lower_cols:
            time_idx = lower_cols[tname]
            break
    time_label = cols[time_idx] if cols else "time_h"
    events_path = os.path.join(rdir, "events.csv")
    lineage_path = os.path.join(rdir, "lineage.csv")
    out = []
    for idx, sp in enumerate(analyses_specs):
        if not isinstance(sp, dict):
            continue
        kind = str(sp.get("type") or "")
        base_id = "%s_%d" % (re.sub(r"[^A-Za-z0-9_]+", "_", kind or "analysis"), idx)
        spec_small = dict(sp)
        if kind == "cell_counts":
            cidx = None
            for cname in ("n_tumour", "n_cells", "total_cells", "cell_count", "cells", "totalcellcounts"):
                if cname in lower_cols:
                    cidx = lower_cols[cname]; break
            if cidx is None:
                for lc, ci in lower_cols.items():
                    if lc.startswith("n_") or "count" in lc:
                        cidx = ci; break
            if cidx is None:
                out.append({"id": base_id, "type": kind, "title": "Cell numbers over time", "available": False,
                            "reason": "No cell-count column was found in this result's series.csv.", "spec": spec_small})
                continue
            pts = []
            for row in rows:
                if len(row) > max(time_idx, cidx) and row[time_idx] is not None and row[cidx] is not None:
                    pts.append([row[time_idx], row[cidx]])
            col_name = cols[cidx]
            title = "Cell numbers over time" + (" (" + sp.get("scope") + ")" if sp.get("scope") == "conditions" else "")
            out.append({"id": base_id, "type": kind, "title": title,
                        "available": bool(pts), "reason": None if pts else "No rows in series.csv.",
                        "x_label": time_label, "y_label": "cells",
                        "series": [{"label": col_name, "points": pts}],
                        "spec": spec_small})
        elif kind in ("species_timecourse", "custom_plot"):
            species = str(sp.get("species") or sp.get("display_name") or "").strip()
            display = str(sp.get("display_name") or species).strip()
            candidates = []
            for cand in [species, display] + list(sp.get("aliases") or []):
                c = str(cand or "").strip()
                if c and c not in candidates:
                    candidates.append(c)
            midx = sdidx = None
            used_species = species
            for cand in candidates:
                for prefix in ("mean_", ""):
                    key = (prefix + cand).lower()
                    if key in lower_cols:
                        midx = lower_cols[key]
                        used_species = cand
                        break
                if midx is not None:
                    break
            if midx is None:
                # try normalized spaces/underscores variants
                for cand in candidates:
                    norm = re.sub(r"[^a-z0-9]+", "", cand.lower())
                    for lc, ci in lower_cols.items():
                        if lc.startswith("mean_") and re.sub(r"[^a-z0-9]+", "", lc[5:]) == norm:
                            midx = ci; used_species = cand; break
                    if midx is not None:
                        break
            if midx is not None:
                sd_key = ("sd_" + used_species).lower()
                sdidx = lower_cols.get(sd_key)
                if sdidx is None:
                    sd_key2 = ("sd_" + str(cols[midx])[5:]).lower() if str(cols[midx]).lower().startswith("mean_") else None
                    if sd_key2:
                        sdidx = lower_cols.get(sd_key2)
            if midx is None:
                avail_mean = [cols[i] for i in sorted(lower_cols.values()) if str(cols[i]).lower().startswith("mean_")]
                reason = "Species %s was not stored in this run." % (display or species or "(unknown)")
                if avail_mean:
                    reason += " Stored mean columns: " + ", ".join(avail_mean[:12]) + ("…" if len(avail_mean) > 12 else "")
                out.append({"id": base_id, "type": kind, "title": (display or species or "Species") + " over time",
                            "available": False, "reason": reason, "spec": spec_small})
                continue
            pts, sd_points = [], []
            for row in rows:
                if len(row) > max(time_idx, midx) and row[time_idx] is not None and row[midx] is not None:
                    t = row[time_idx]; pts.append([t, row[midx]])
                    sdv = row[sdidx] if (sdidx is not None and len(row) > sdidx) else None
                    sd_points.append([t, sdv if sdv is not None else None])
            has_sd = sdidx is not None and any(p[1] is not None for p in sd_points)
            title = (display or used_species) + " over time" + (" (mean ± SD)" if has_sd else " (mean)")
            out.append({"id": base_id, "type": "species_timecourse" if kind == "species_timecourse" else kind,
                        "title": title, "available": bool(pts),
                        "reason": None if pts else "No time points in series.csv.",
                        "species": used_species, "series_label": display or used_species,
                        "x_label": time_label, "y_label": display or used_species,
                        "points": pts, "sd_points": sd_points if has_sd else None,
                        "column": cols[midx], "spec": spec_small})
        elif kind == "lineage":
            ok = os.path.isfile(events_path) or os.path.isfile(lineage_path)
            out.append({"id": base_id, "type": "lineage", "title": "Lineage tree",
                        "available": ok, "reason": None if ok else "No lineage/event data available for this result.",
                        "spec": spec_small})
        else:
            out.append({"id": base_id, "type": kind or "analysis", "title": str(sp.get("title") or kind or "Analysis"),
                        "available": False, "reason": "Custom plot analysis: " + str(sp.get("expression") or "see detected notebook code."),
                        "spec": spec_small})
    return {"ok": True, "slug": slug, "source": source_label, "analyses": out,
            "notebook_url": "/api/runs/" + urllib.parse.quote(slug) + "/analysis_notebook.ipynb"}, None


def _notebook_code_cell(text, idx=0):
    return {"cell_type": "code", "execution_count": None, "id": f"cell-{idx}", "metadata": {}, "outputs": [],
            "source": (text.splitlines(keepends=True) if text else [])}


def _notebook_md_cell(text, idx=0):
    return {"cell_type": "markdown", "id": f"md-{idx}", "metadata": {},
            "source": (text.splitlines(keepends=True) if text else [])}


def _jl_raw_literal(text):
    t = str(text or "")
    if '"""' not in t:
        return 'raw"""' + t + '"""'
    if "'''" not in t:
        return "raw'''" + t + "'''"
    return json.dumps(t)


def _cellcycle_csv_blocks(cc):
    if not cc or not cc.get("available"):
        return None
    lines = ["cell_id,founder,gen,parent,birth_h,end_h,complete,estimated,death_cause,cycle_h,G1,S,G2,M,G1S_t,SG2_t,G2M_t,M_t"]
    for c in cc.get("cells") or []:
        ph = c.get("phases") or {}
        tr = c.get("transitions") or {}
        vals = [c.get("id"), c.get("founder"), c.get("gen"), c.get("parent"), c.get("birth_h"), c.get("end_h"),
                c.get("complete"), c.get("estimated"), c.get("death_cause") or "", c.get("cycle_h"),
                ph.get("G1"), ph.get("S"), ph.get("G2"), ph.get("M"),
                tr.get("G1S_t"), tr.get("SG2_t"), tr.get("G2M_t"), tr.get("M_t")]
        lines.append(",".join("" if v is None else (str(v).replace(",", ";")) for v in vals))
    cells_csv = "\n".join(lines) + "\n"
    sl = ["cell_id,founder,gen,row_index,phase,start_h,end_h"]
    for ri, hc in enumerate(cc.get("heatmap_cells") or []):
        for sg in hc.get("segments") or []:
            sl.append(",".join([str(hc.get("id")), str(hc.get("founder")), str(hc.get("gen")), str(ri), str(sg.get("phase")),
                                str(sg.get("start_h")), str(sg.get("end_h"))]))
    segments_csv = "\n".join(sl) + "\n"
    ml = ["group,marker,t_h,mean,sd,n"]
    mc = cc.get("marker_curves") or {}
    if isinstance(mc, dict) and mc.get("available"):
        ser = mc.get("series") or {}
        for m in mc.get("markers") or []:
            s = ser.get(m) or {}
            ts = s.get("t_h") or []
            for i, tv in enumerate(ts):
                mean_v = (s.get("mean") or [None] * len(ts))[i] if i < len(s.get("mean") or []) else None
                sd_v = (s.get("sd") or [None] * len(ts))[i] if i < len(s.get("sd") or []) else None
                n_v = (s.get("n") or [None] * len(ts))[i] if i < len(s.get("n") or []) else None
                ml.append(",".join("" if v is None else str(v) for v in [mc.get("mode", "birth_synchronized"), m, tv, mean_v, sd_v, n_v]))
    markers_csv = "\n".join(ml) + "\n"
    return cells_csv, segments_csv, markers_csv


_CELLCYCLE_JULIA_CODE = r'''using CSV, DataFrames, Statistics, Plots
gr()
const PHASE_ORDER = ["G1", "S", "G2", "M"]
const PHASE_COLORS = Dict("G1" => "#d64545", "S" => "#2f9e5f", "G2" => "#a7d98b", "M" => "#111827")

cells_df = CSV.read(joinpath("data", "cellcycle_cells.csv"), DataFrame)
segments_df = CSV.read(joinpath("data", "cellcycle_segments.csv"), DataFrame)
markers_path = joinpath("data", "cellcycle_markers.csv")
markers_df = isfile(markers_path) ? CSV.read(markers_path, DataFrame) : DataFrame()
if nrow(markers_df) > 0
    marker_order = ["Cdh1", "cycA", "cycE", "cycB", "cycD"]
    marker_colors = Dict("Cdh1" => "#2f9e5f", "cycA" => "#7b3fa0", "cycE" => "#c7b019", "cycB" => "#d64545", "cycD" => "#2f6fb0")
    pm = plot(title="Cell-cycle marker trajectories — mean ± SD (synchronised to cell birth)",
              xlabel=String(markers_df[1, :group]) == "population_mean" ? "Time (h)" : "Time since birth (h)",
              ylabel="Simulated abundance (AU)", legend=:topright, size=(900, 440))
    for m in marker_order
        sub = markers_df[markers_df.marker .== m, :]
        nrow(sub) == 0 && continue
        sub = sort(sub, :t_h)
        sdv = [x === missing || !isfinite(float(x)) ? 0.0 : float(x) for x in sub[!, :sd]]
        plot!(pm, Float64.(sub[!, :t_h]), Float64.(sub[!, :mean]); ribbon=sdv, fillalpha=0.16,
              label=m, color=marker_colors[m], linewidth=2.2)
    end
    display(pm)
    savefig(pm, "cellcycle_markers_mean_sd.pdf")
    savefig(pm, "cellcycle_markers_mean_sd.png")
end
timings_df = nrow(cells_df) > 0 ? cells_df[cells_df.complete .== true, :] : cells_df
if nrow(timings_df) == 0
    timings_df = cells_df
end
println("Cells with phase timings: ", nrow(timings_df))

function _phase_values(df, ph)
    return Float64.(collect(skipmissing(df[!, Symbol(ph)])))
end

function draw_phase_box(df)
    p = plot(title="Phase durations — box plots (h)", xlabel="Phase", ylabel="Duration (h)", legend=false,
             xticks=(1:4, PHASE_ORDER), size=(700, 420))
    for (i, ph) in enumerate(PHASE_ORDER)
        vals = _phase_values(df, ph)
        isempty(vals) && continue
        col = PHASE_COLORS[ph]
        xs = fill(Float64(i), length(vals)) .+ 0.08 .* (rand(length(vals)) .- 0.5)
        scatter!(p, xs, vals, markersize=2.4, marker_color=col, marker_alpha=0.45, label="")
        q = quantile(vals, [0.25, 0.5, 0.75])
        plot!(p, [i - 0.25, i + 0.25, i + 0.25, i - 0.25, i - 0.25], [q[1], q[1], q[3], q[3], q[1]],
              color=col, linewidth=1.6, label="")
        plot!(p, [i - 0.2, i + 0.2], [q[2], q[2]], color=:black, linewidth=2.2, label="")
    end
    p
end

function _kde_curve(vals; npts=60)
    n = length(vals)
    (n == 0) && return Float64[], Float64[]
    h = 1.06 * std(vals) * n^(-0.2)
    if !isfinite(h) || h <= 0
        h = 0.2
    end
    lo = minimum(vals) - 3h
    hi = maximum(vals) + 3h
    ys = collect(range(lo, hi, length=npts))
    dens = [sum(exp(-0.5 * ((y - v) / h)^2) for v in vals) / (n * h * sqrt(2pi)) for y in ys]
    dmax = maximum(dens)
    dmax <= 0 && (dmax = 1.0)
    return dens ./ dmax, ys
end

function draw_phase_violin(df)
    p = plot(title="Phase durations — violin plots (h)", xlabel="Phase", ylabel="Duration (h)", legend=false,
             xticks=(1:4, PHASE_ORDER), size=(700, 420))
    for (i, ph) in enumerate(PHASE_ORDER)
        vals = _phase_values(df, ph)
        isempty(vals) && continue
        dens, ys = _kde_curve(vals)
        xs_poly = vcat(Float64(i) .+ dens .* 0.35, reverse(Float64(i) .- dens .* 0.35))
        ys_poly = vcat(ys, reverse(ys))
        plot!(p, Shape(xs_poly, ys_poly), color=PHASE_COLORS[ph], alpha=0.35, linecolor=PHASE_COLORS[ph], label="")
        scatter!(p, fill(Float64(i), length(vals)) .+ 0.05 .* (rand(length(vals)) .- 0.5), vals,
                 markersize=2.0, marker_color=PHASE_COLORS[ph], marker_alpha=0.5, label="")
    end
    p
end

box_p = draw_phase_box(timings_df)
display(box_p)
savefig(box_p, "cellcycle_boxplots.pdf")
savefig(box_p, "cellcycle_boxplots.png")
violin_p = draw_phase_violin(timings_df)
display(violin_p)
savefig(violin_p, "cellcycle_violinplots.pdf")
savefig(violin_p, "cellcycle_violinplots.png")

bars_df = timings_df[1:min(nrow(timings_df), 40), :]
pstack = plot(title="Total cell-cycle time split by phase", xlabel="Sample", ylabel="Duration (h)",
              legend=:topright, size=(800, 420))
if nrow(bars_df) > 0
    bottoms = zeros(nrow(bars_df))
    labels = [string(get(bars_df.cell_id, i, i)) for i in 1:nrow(bars_df)]
    for ph in PHASE_ORDER
        vals = _phase_values(bars_df, ph)
        bar!(pstack, 1:length(vals), vals; bottom=bottoms, label=ph, color=PHASE_COLORS[ph], bar_width=0.8)
        bottoms .+= vals
    end
    plot!(pstack, xticks=(1:length(labels), labels), xrotation=45)
end
display(pstack)
savefig(pstack, "cellcycle_stacked.pdf")
savefig(pstack, "cellcycle_stacked.png")

if nrow(segments_df) > 0
    cell_ids = unique(segments_df.cell_id)
    max_t = maximum(Float64.(segments_df.end_h))
    max_t = max(max_t, 1.0)
    ts = collect(range(0, max_t, length=160))
    codes = zeros(length(cell_ids), length(ts))
    for (ri, cid) in enumerate(cell_ids)
        sub = segments_df[segments_df.cell_id .== cid, :]
        for r in eachrow(sub)
            ci = findfirst(==(string(r.phase)), PHASE_ORDER)
            ci === nothing && continue
            for (j, t) in enumerate(ts)
                if t >= r.start_h && t <= r.end_h
                    codes[ri, j] = ci
                end
            end
        end
    end
    cols = cgrad(["#ffffff", PHASE_COLORS["G1"], PHASE_COLORS["S"], PHASE_COLORS["G2"], PHASE_COLORS["M"]])
    p_heat = heatmap(ts, 1:length(cell_ids), codes; color=cols, clim=(0, 4), colorbar=false,
                     title="Cell-cycle phase time course (rows = cells)", xlabel="Time (h)", ylabel="Cell",
                     size=(900, 520))
    display(p_heat)
    savefig(p_heat, "cellcycle_heatmap.pdf")
    savefig(p_heat, "cellcycle_heatmap.png")
end
'''


def generate_run_analysis_notebook(slug, include=None):
    rdir = os.path.join(RESULTS_DIR, slug)
    if not (slug_ok(slug) and os.path.isfile(os.path.join(rdir, "metadata.json"))):
        return None, "unknown run"
    meta = json.load(open(os.path.join(rdir, "metadata.json")))
    inc = set([x.strip().lower() for x in str(include or "").split(",") if x.strip()])
    if not inc:
        inc = {"overview", "cellcycle", "analyses"}
    if "all" in inc:
        inc |= {"overview", "cellcycle", "analyses"}
    cells = []
    body_cells = []
    cells.append(_notebook_md_cell(
        "# Analysis notebook: %s\n\n"
        "Result slug: `%s` (%s)\n\n"
        "Generated by the Multiscale Modelling Tool. This notebook is self-contained: the first code cell embeds this result's data files under `data/`, and the following cells recreate the cell-cycle analysis and/or notebook-detected predefined analyses with Julia (CSV, DataFrames, Statistics, Plots).\n" % (meta.get("title") or slug, slug, meta.get("kind") or "")
    ))
    data_files = {}
    analyses_specs = []
    if "overview" in inc:
        fp = os.path.join(rdir, "series.csv")
        if os.path.isfile(fp):
            try:
                data_files["series.csv"] = open(fp, errors="replace").read()
            except Exception:
                pass
        body_cells.append(_notebook_md_cell("## Run overview: cell numbers and stored species mean ± SD\n\nRecreates the standard result time-course plots from the run's series.csv.\n"))
        body_cells.append(_notebook_code_cell('''using CSV, DataFrames, Plots, Statistics
gr()
series_df = CSV.read(joinpath("data", "series.csv"), DataFrame)
t = Float64.(series_df[!, :time_h])
count_col = nothing
for c in (:n_tumour, :n_cells, :total_cells, :cell_count, :cells)
    if c in propertynames(series_df)
        global count_col = c
        break
    end
end
if count_col !== nothing
    p1 = plot(t, Float64.(series_df[!, count_col]); label="cells", xlabel="Time (h)", ylabel="Cells",
              title="Cell numbers over time", linewidth=2, legend=false, size=(800, 380))
    display(p1)
    savefig(p1, "cell_numbers.pdf")
    savefig(p1, "cell_numbers.png")
end
mean_cols = [c for c in propertynames(series_df) if startswith(string(c), "mean_")]
if !isempty(mean_cols)
    p2 = plot(; xlabel="Time (h)", ylabel="Mean concentration", title="Stored species mean ± SD",
              legend=:topright, size=(900, 460))
    for c in mean_cols
        y = Float64.(series_df[!, c])
        label = replace(string(c), "mean_" => "")
        sdcol = Symbol("sd_" * string(label))
        if sdcol in propertynames(series_df)
            sd = Float64.(series_df[!, sdcol])
            plot!(p2, t, y; ribbon=sd, fillalpha=0.18, label=label, linewidth=1.5)
        else
            plot!(p2, t, y; label=label, linewidth=1.5)
        end
    end
    display(p2)
    savefig(p2, "stored_species_mean_sd.pdf")
    savefig(p2, "stored_species_mean_sd.png")
end
''', len(body_cells)))
    if "analyses" in inc:
        payload, _err = run_sheet_analyses_payload(slug)
        if payload:
            analyses_specs = [x.get("spec") for x in payload.get("analyses") or [] if isinstance(x.get("spec"), dict)]
        if not analyses_specs:
            spec, _jid = _load_job_spec(slug)
            if spec and isinstance(spec.get("sheet_analyses"), list):
                analyses_specs = spec["sheet_analyses"]
        if analyses_specs and notebook_analyses_mod is not None:
            for fn in ("series.csv", "events.csv", "lineage.csv"):
                fp = os.path.join(rdir, fn)
                if os.path.isfile(fp):
                    try:
                        data_files[fn] = open(fp, errors="replace").read()
                    except Exception:
                        pass
    if "cellcycle" in inc and cellcycle_mod is not None:
        try:
            cc = _analyze_cellcycle_result(rdir, slug)
        except Exception:
            cc = None
        blocks = _cellcycle_csv_blocks(cc)
        if blocks:
            data_files["cellcycle_cells.csv"], data_files["cellcycle_segments.csv"] = blocks[0], blocks[1]
            if len(blocks) > 2:
                data_files["cellcycle_markers.csv"] = blocks[2]
            body_cells.append(_notebook_md_cell("## Cell cycle analysis\n\nPhases are inferred from each cell's Cdh1/cycA/cycE/cycB/cycD/Mass trajectory using interpolated switching points (G1/S, S/G2, G2/M, M), and the same markers are plotted as mean ± SD synchronised to cell birth.\n"))
            body_cells.append(_notebook_code_cell(_CELLCYCLE_JULIA_CODE, len(body_cells)))
        elif "analyses" not in inc or not analyses_specs:
            body_cells.append(_notebook_md_cell("## Cell cycle analysis\n\nNo cell-cycle phase data is available for this result (spatial snapshots must include Cdh1, cycA, cycE, cycB and Mass, with optional cycD; new spatial runs record these automatically).\n"))
    if data_files:
        wl = ["# Write the embedded result data next to this notebook", "mkpath(\"data\")"]
        for fn, txt in data_files.items():
            wl.append("open(joinpath(\"data\", %s), \"w\") do io" % json.dumps(fn))
            wl.append("    write(io, " + _jl_raw_literal(txt) + ")")
            wl.append("end")
        cells.append(_notebook_code_cell("\n".join(wl), len(cells)))
    if analyses_specs and notebook_analyses_mod is not None:
        try:
            an_nb = notebook_analyses_mod.build_analysis_notebook(slug, analyses_specs, result_dir="data", title="Predefined analyses from imported notebook")
            body_cells.append(_notebook_md_cell("## Predefined analyses detected from the imported notebook\n\nThese plots mirror the analysis code detected in the model-import notebook.\n"))
            for c in an_nb.get("cells", []):
                if c.get("cell_type") == "code":
                    body_cells.append(_notebook_code_cell("".join(c.get("source", [])), len(body_cells)))
        except Exception:
            pass
    cells.extend(body_cells)
    if len(cells) <= 1:
        cells.append(_notebook_code_cell("# No cell-cycle data or detected analyses were available for this result.\nprintln(\"Nothing to analyse\")", 1))
    nb = {
        "cells": cells,
        "metadata": {"kernelspec": {"display_name": "Julia 1.13", "language": "julia", "name": "julia-1.13"},
                     "language_info": {"name": "julia", "version": "1.13"}},
        "nbformat": 4, "nbformat_minor": 5,
    }
    return json.dumps(nb, indent=1).encode(), None


# ---------------------------------------------------------------- lineage trees
_lineage_cache = {}


def _read_lineage_csv(path):
    nodes = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            try:
                nodes.append([int(float(r["id"])), int(float(r["parent"] or 0)),
                              int(float(r["founder"] or 0)), int(float(r["gen"] or 1)),
                              float(r["t_birth_h"]), float(r["t_end_h"]), int(float(r["fate"] or 0))])
            except (TypeError, ValueError, KeyError):
                continue
    return nodes


def _build_lineage_from_events_snapshots(rdir, meta):
    evp = os.path.join(rdir, "events.csv")
    snp = os.path.join(rdir, "snapshots.csv")
    ev = {}
    has_events = os.path.isfile(evp)
    if has_events:
        with open(evp, newline="", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                try:
                    cid = int(float(row.get("id")))
                except (TypeError, ValueError):
                    continue
                e = ev.setdefault(cid, {})
                try:
                    e["parent"] = int(float(row.get("parent") or 0))
                except (TypeError, ValueError):
                    pass
                try:
                    e["gen"] = int(float(row.get("gen") or 1))
                except (TypeError, ValueError):
                    pass
                try:
                    e["founder"] = int(float(row.get("founder") or 0))
                except (TypeError, ValueError):
                    pass
                try:
                    th = float(row.get("time_h"))
                except (TypeError, ValueError):
                    continue
                et = str(row.get("event") or "").strip().lower()
                if et == "division":
                    e["div"] = th
                elif et in ("death", "treatment"):
                    e["death"] = min(e.get("death", 1e18), th)
    snap = {}
    has_snapshots = os.path.isfile(snp)
    if has_snapshots:
        with open(snp, newline="", encoding="utf-8-sig") as f:
            r = csv.reader(f)
            header = next(r, [])
            hdr = {name.strip().lstrip("\ufeff"): i for i, name in enumerate(header)}
            i_t = hdr.get("time_h", 1); i_id = hdr.get("id", 2); i_type = hdr.get("type", 3)
            i_f = hdr.get("founder", 4); i_g = hdr.get("gen", 5); i_p = hdr.get("parent", 6)
            need = max(i_t, i_id, i_type, i_f, i_g, i_p)
            for row in r:
                if len(row) <= need:
                    continue
                typ = row[i_type].lower()
                if "tumour" not in typ and "tumor" not in typ:
                    continue
                try:
                    cid = int(float(row[i_id])); th = float(row[i_t])
                except (TypeError, ValueError):
                    continue
                d = snap.get(cid)
                if d is None:
                    try:
                        parent = int(float(row[i_p] or 0))
                    except (TypeError, ValueError):
                        parent = 0
                    try:
                        gen = int(float(row[i_g] or 1))
                    except (TypeError, ValueError):
                        gen = 1
                    try:
                        founder = int(float(row[i_f] or 0))
                    except (TypeError, ValueError):
                        founder = 0
                    snap[cid] = {"first": th, "last": th, "parent": parent, "gen": gen, "founder": founder}
                else:
                    if th < d["first"]:
                        d["first"] = th
                    if th > d["last"]:
                        d["last"] = th
    if not has_events and not has_snapshots:
        return None
    try:
        duration = float(meta.get("duration_h"))
    except (TypeError, ValueError):
        duration = 0.0
    if not duration or duration <= 0:
        sm = os.path.join(rdir, "summary.csv")
        if os.path.isfile(sm):
            try:
                with open(sm, newline="") as f:
                    for row in csv.DictReader(f):
                        try:
                            duration = max(duration, float(row["time_h"]))
                        except (KeyError, TypeError, ValueError):
                            pass
            except OSError:
                pass
    if duration <= 0:
        for d in snap.values():
            duration = max(duration, d["last"])
        for e in ev.values():
            for k in ("div", "death"):
                if k in e:
                    duration = max(duration, e[k])
    nodes = []
    for cid in set(ev.keys()) | set(snap.keys()):
        e = ev.get(cid, {})
        s = snap.get(cid)
        gen = e.get("gen") if "gen" in e else (s["gen"] if s else 1)
        founder = e.get("founder") if "founder" in e else (s["founder"] if s else 0)
        parent = e.get("parent") if "parent" in e else (s["parent"] if s else 0)
        if gen <= 1 or parent == cid:
            parent = 0
        div_t = e.get("div")
        death_t = e.get("death")
        if div_t is not None:
            fate = 1; t_end = div_t
        elif death_t is not None:
            fate = 2; t_end = death_t
        else:
            fate = 0; t_end = duration if duration > 0 else (s["last"] if s else 0.0)
        if parent <= 0 or gen <= 1:
            t_birth = 0.0
        else:
            pe = ev.get(parent)
            if pe is not None and "div" in pe:
                t_birth = pe["div"]
            elif s is not None:
                t_birth = s["first"]
            else:
                t_birth = 0.0
        if t_end < t_birth and fate != 0:
            t_end = t_birth
        nodes.append([cid, parent, founder, gen, round(float(t_birth), 5), round(float(t_end), 5), fate])
    nodes.sort(key=lambda n: (n[2], n[4], n[0]))
    src = []
    if has_events:
        src.append("events")
    if has_snapshots:
        src.append("snapshots")
    return {"duration_h": duration, "nodes": nodes, "source": "+".join(src),
            "has_snapshots": bool(has_snapshots)}


def build_lineage(slug):
    if slug in _lineage_cache:
        return _lineage_cache[slug]
    rdir = os.path.join(RESULTS_DIR, slug)
    meta = {}
    mp = os.path.join(rdir, "metadata.json")
    if os.path.isfile(mp):
        try:
            meta = json.load(open(mp))
        except Exception:
            meta = {}
    lin_csv = os.path.join(rdir, "lineage.csv")
    cache_json = os.path.join(rdir, "lineage.json")
    if os.path.isfile(lin_csv):
        nodes = _read_lineage_csv(lin_csv)
        duration = 0.0
        try:
            duration = float(meta.get("duration_h") or 0.0)
        except (TypeError, ValueError):
            duration = 0.0
        if not duration and nodes:
            duration = max(n[5] for n in nodes)
        out = {"duration_h": duration, "nodes": nodes, "source": "cell_events", "has_snapshots": False}
    elif os.path.isfile(cache_json):
        try:
            out = json.load(open(cache_json))
        except Exception:
            out = None
        if not out:
            out = _build_lineage_from_events_snapshots(rdir, meta)
    else:
        out = _build_lineage_from_events_snapshots(rdir, meta)
        if out and out.get("has_snapshots"):
            try:
                with open(cache_json, "w") as f:
                    json.dump(out, f)
            except OSError:
                pass
    if not out:
        return None
    nodes = out.get("nodes", [])
    gens = [n[3] for n in nodes]
    founders = sorted(set(n[2] for n in nodes))
    out = {
        "slug": slug,
        "duration_h": out.get("duration_h", 0.0),
        "source": out.get("source", ""),
        "has_snapshots": out.get("has_snapshots", False),
        "has_lineage": bool(nodes),
        "n_nodes": len(nodes),
        "n_founders": len(founders),
        "max_gen": max(gens) if gens else 0,
        "min_gen": min(gens) if gens else 0,
        "nodes": nodes,
    }
    _lineage_cache[slug] = out
    return out


DEFAULT_SIGNALS = [
    {"name": "CD40", "source": "Tfh", "amplitude": 1.0, "lambda_um": 15.0, "weight_nik": 1.0, "contact": True},
    {"name": "BAFF", "source": "FDC", "amplitude": 0.5, "lambda_um": 200.0, "weight_nik": 0.3, "contact": False},
]


def _field_grid(sources, amp, lam_eff, cutoff, xs, ys, z):
    """Mirror of spatial.jl nik_level per-signal field on a z-slice grid."""
    import math as _m
    nx, ny = len(xs), len(ys)
    grid = [[0.0] * nx for _ in range(ny)]
    if nx < 2 or ny < 2:
        return grid
    dx = xs[1] - xs[0]
    dy = ys[1] - ys[0]
    c2 = cutoff * cutoff
    for sx, sy, sz in sources:
        dz2 = (z - sz) ** 2
        if dz2 > c2:
            continue
        r = _m.sqrt(c2 - dz2)
        ix0 = max(0, int((sx - r - xs[0]) / dx))
        ix1 = min(nx - 1, int((sx + r - xs[0]) / dx) + 1)
        iy0 = max(0, int((sy - r - ys[0]) / dy))
        iy1 = min(ny - 1, int((sy + r - ys[0]) / dy) + 1)
        for iy in range(iy0, iy1 + 1):
            ddy = ys[iy] - sy
            row = grid[iy]
            base = ddy * ddy + dz2
            for ix in range(ix0, ix1 + 1):
                ddx = xs[ix] - sx
                d2 = ddx * ddx + base
                if d2 <= c2:
                    row[ix] += amp * _m.exp(-_m.sqrt(d2) / lam_eff)
    return grid


STROMAL_SIGNAL_TYPE_ALIASES = {
    "cd40 feeder": "Tfh",
    "cd40-feeder": "Tfh",
    "cd40l feeder": "Tfh",
    "feeder": "Tfh",
}


def _signal_stromal_type(typ):
    s = str(typ or "").strip()
    return STROMAL_SIGNAL_TYPE_ALIASES.get(s.lower(), s)


def compute_fields(points, signals, z, density, dim=2, domain_um=600.0, res=61, pitch=11.0):
    """points: [[x,y,z,type]...]; returns dict with grids per signal contribution + combined dose."""
    import math as _m
    res = max(5, min(int(res), 121))
    R = domain_um / 2.0
    xs = [-R + 2 * R * i / (res - 1) for i in range(res)]
    ys = [-R + 2 * R * i / (res - 1) for i in range(res)]
    rho_ref = 1.0 / (pitch ** dim)
    density = max(float(density or 0.0), 1e-12)
    by_type = {}
    for p in points:
        typ = _signal_stromal_type(p[3])
        by_type.setdefault(typ, []).append((float(p[0]), float(p[1]), float(p[2]) if len(p) > 2 else 0.0))
    fields = {}
    surv = [[1.0] * res for _ in range(res)]
    lam_eff_map = {}
    for sig in signals:
        lam0 = float(sig["lambda_um"]); amp = float(sig.get("amplitude", 1.0))
        w = float(sig.get("weight_nik", 0.0))
        if w == 0:
            continue
        contact = bool(sig.get("contact", False))
        lam_eff = lam0 if contact else lam0 * _m.sqrt(rho_ref / density)
        cutoff = 2.5 * lam0 if contact else 3.0 * lam_eff
        lam_eff_map[sig["name"]] = lam_eff
        raw = _field_grid(by_type.get(_signal_stromal_type(sig["source"]), []), amp, lam_eff, cutoff, xs, ys, float(z))
        contrib = [[min(1.0, max(0.0, w * (v / (1.0 + v)))) for v in row] for row in raw]
        fields[sig["name"]] = [[round(v, 4) for v in row] for row in contrib]
        for iy in range(res):
            srow, crow = surv[iy], contrib[iy]
            for ix in range(res):
                srow[ix] *= (1.0 - crow[ix])
    dose = [[round(1.0 - surv[iy][ix], 4) for ix in range(res)] for iy in range(res)]
    return {"xs": xs, "ys": ys, "z": float(z), "fields": fields, "dose": dose,
            "lambda_eff": lam_eff_map, "density": density}


_field_cache = {}


def _run_field(slug, z, t_h, res=61):
    key = (slug, round(float(z), 1), None if t_h is None else round(float(t_h), 1), int(res))
    if key in _field_cache:
        return _field_cache[key]
    rdir = os.path.join(RESULTS_DIR, slug)
    tpath = os.path.join(rdir, "template.csv")
    spath = os.path.join(rdir, "signals.csv")
    _mp = os.path.join(rdir, "metadata.json")
    _src = None
    if os.path.isfile(_mp):
        try:
            _src = json.load(open(_mp)).get("source")
        except Exception:
            _src = None
    if _src and not os.path.isfile(tpath):
        tpath = os.path.join(_src, "template.csv")
    if _src and not os.path.isfile(spath):
        spath = os.path.join(_src, "signals.csv")
    if not (slug_ok(slug) and os.path.isfile(tpath) and os.path.isfile(spath)):
        return None
    points = []
    with open(tpath, newline="") as f:
        for row in csv.DictReader(f):
            points.append([float(row["x_um"]), float(row["y_um"]), float(row.get("z_um") or 0), row["type"]])
    signals = []
    nik_scale = 1.0
    with open(spath, newline="") as f:
        for row in csv.DictReader(f):
            if row["name"].startswith("TREATMENT_"):
                if row["name"] == "TREATMENT_NIK_SCALE":
                    try:
                        nik_scale = float(row["amplitude"])
                    except (TypeError, ValueError):
                        pass
                continue
            signals.append({"name": row["name"], "source": row["source"],
                            "amplitude": float(row["amplitude"]), "lambda_um": float(row["lambda_um"]),
                            "weight_nik": float(row["weight_nik"]), "contact": row["contact"] in ("true", "True", "1")})
    meta = {}
    mp = os.path.join(rdir, "metadata.json")
    if os.path.isfile(mp):
        meta = json.load(open(mp))
    dim = int(meta.get("dim", 3 if any(abs(p[2]) > 1e-9 for p in points) else 2))
    domain_um = float(meta.get("domain_um", 600.0))
    # density at time t_h from summary (mirror engine domain volume/area)
    dens = None
    summ = os.path.join(rdir, "summary.csv")
    if t_h is not None and os.path.isfile(summ):
        vol = (4.0 / 3.0) * 3.141592653589793 * (domain_um / 2) ** 3 if dim == 3 else 3.141592653589793 * (domain_um / 2) ** 2
        best = None
        with open(summ, newline="") as f:
            for row in csv.DictReader(f):
                if float(row["time_h"]) <= float(t_h):
                    best = float(row["n_tumour"])
                else:
                    break
        if best is not None:
            dens = max(best, 1.0) / vol
    if dens is None:
        dens = 1.0 / (11.0 ** dim)
    out = compute_fields(points, signals, z, dens, dim=dim, domain_um=domain_um, res=res)
    out["nik_scale"] = nik_scale
    out["dim"] = dim
    if len(_field_cache) > 64:
        _field_cache.clear()
    _field_cache[key] = out
    return out


PREDEFINED_MODELS = [{
    "id": "tf7-combined", "name": "TF7 combined model (default)", "predefined": True,
    "modules": ["TLR", "BCR", "NFkB-new", "cellCycle", "apoptosis-new", "differentiation"],
    "linking": "linking2023",
}]


def ensure_builtin_models(force=False):
    """Copy tracked published model definitions into data/models for normal model APIs."""
    if not os.path.isdir(PUBLISHED_MODELS_DIR):
        return
    os.makedirs(MODELS_DIR, exist_ok=True)
    for name in sorted(os.listdir(PUBLISHED_MODELS_DIR)):
        src = os.path.join(PUBLISHED_MODELS_DIR, name)
        src_manifest = os.path.join(src, "manifest.json")
        if not os.path.isfile(src_manifest):
            continue
        dst = os.path.join(MODELS_DIR, name)
        dst_manifest = os.path.join(dst, "manifest.json")
        needs_sync = force or not os.path.isfile(dst_manifest)
        if not needs_sync:
            try:
                with open(src_manifest, "rb") as f:
                    src_bytes = f.read()
                with open(dst_manifest, "rb") as f:
                    dst_bytes = f.read()
                needs_sync = src_bytes != dst_bytes
            except OSError:
                needs_sync = True
        if needs_sync:
            try:
                if os.path.isdir(dst):
                    shutil.copytree(src, dst, dirs_exist_ok=True)
                else:
                    shutil.copytree(src, dst)
            except Exception:
                pass


def list_custom_models():
    ensure_builtin_models()
    out = []
    if os.path.isdir(MODELS_DIR):
        for name in sorted(os.listdir(MODELS_DIR)):
            mp = os.path.join(MODELS_DIR, name, "manifest.json")
            if os.path.isfile(mp):
                try:
                    man = json.load(open(mp))
                    _manifest_signal_parameters(man, persist=True)
                    out.append(man)
                except Exception:
                    pass
    return out


_PUBLISHED_CATALOG_CACHE = {"stamp": None, "data": None}
_PUBLISHED_CATALOG_LOCK = threading.Lock()
_PUBLISHED_REPRO_ENSURED = False
_PUBLISHED_REPRO_LOCK = threading.Lock()


def _write_builtin_published_condition(cond, force=False):
    slug = str((cond or {}).get("slug") or "").strip()
    if not slug or not slug_ok(slug):
        raise ValueError("invalid built-in published result slug")
    meta = copy.deepcopy((cond or {}).get("metadata") or {})
    files = (cond or {}).get("files") or {}
    rdir = os.path.join(RESULTS_DIR, slug)
    mp = os.path.join(rdir, "metadata.json")
    if not force and os.path.isfile(mp):
        try:
            with open(mp, encoding="utf-8") as f:
                old = json.load(f)
            if old == meta and all(os.path.isfile(os.path.join(rdir, os.path.basename(fn))) for fn in files):
                return meta
        except Exception:
            pass
    os.makedirs(rdir, exist_ok=True)
    for fn, content in files.items():
        safe = os.path.basename(str(fn))
        if not safe or safe in (".", ".."):
            continue
        with open(os.path.join(rdir, safe), "w", encoding="utf-8", newline="") as f:
            f.write(content if isinstance(content, str) else str(content))
    with open(mp, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=1)
    return meta


def ensure_builtin_published_results(force=False):
    """Materialize tracked built-in published bulk results into data/results."""
    global _PUBLISHED_REPRO_ENSURED
    if _PUBLISHED_REPRO_ENSURED and not force:
        return []
    with _PUBLISHED_REPRO_LOCK:
        if _PUBLISHED_REPRO_ENSURED and not force:
            return []
        os.makedirs(RESULTS_DIR, exist_ok=True)
        metas = []
        bundle_slugs = set()
        bundle_loaded = False
        if os.path.isdir(PUBLISHED_REPRO_DIR):
            for fn in sorted(os.listdir(PUBLISHED_REPRO_DIR)):
                if not fn.endswith(".json.gz"):
                    continue
                try:
                    with gzip.open(os.path.join(PUBLISHED_REPRO_DIR, fn), "rt", encoding="utf-8") as f:
                        bundle = json.load(f)
                    bundle_loaded = True
                    for cond in bundle.get("conditions") or []:
                        try:
                            slug = str((cond or {}).get("slug") or "").strip()
                            if slug:
                                bundle_slugs.add(slug)
                            meta = _write_builtin_published_condition(cond, force=force)
                            if meta:
                                metas.append(meta)
                        except Exception:
                            continue
                except Exception:
                    continue
        idx_path = os.path.join(RESULTS_DIR, "results_index.json")
        entries = []
        if os.path.isfile(idx_path):
            try:
                with open(idx_path, encoding="utf-8") as f:
                    entries = json.load(f) or []
            except Exception:
                entries = []
        if not isinstance(entries, list):
            entries = []
        by_slug = {}
        for ent in entries:
            if isinstance(ent, dict) and ent.get("slug"):
                by_slug[str(ent["slug"])] = ent
        changed = False
        if bundle_loaded:
            # Drop stale materialized copies of built-in published results (e.g.
            # after a built-in condition/slug is corrected or renamed). Only
            # rows carrying the built-in source marker are eligible.
            for slug, ent in list(by_slug.items()):
                if slug in bundle_slugs or not isinstance(ent, dict):
                    continue
                src = str(ent.get("source") or "")
                if not src.startswith("Built-in published reproduction"):
                    continue
                by_slug.pop(slug, None)
                changed = True
                if slug_ok(slug):
                    stale_dir = os.path.join(RESULTS_DIR, slug)
                    if os.path.isdir(stale_dir):
                        shutil.rmtree(stale_dir, ignore_errors=True)
        for meta in metas:
            slug = str(meta.get("slug") or "")
            if slug and (slug not in by_slug or force or by_slug.get(slug) != meta):
                by_slug[slug] = meta
                changed = True
        if changed or not os.path.isfile(idx_path):
            entries_out = list(by_slug.values())
            entries_out.sort(key=lambda e: str(e.get("created") or ""), reverse=True)
            with open(idx_path, "w", encoding="utf-8") as f:
                json.dump(entries_out, f, indent=1)
        _PUBLISHED_REPRO_ENSURED = True
        return metas


def load_published_results_catalog():
    """Load the tracked verified published-result catalog (entries with builder configs)."""
    try:
        st = os.stat(PUBLISHED_RESULTS_PATH)
        stamp = (st.st_mtime_ns, st.st_size)
    except OSError:
        return {"papers": []}
    with _PUBLISHED_CATALOG_LOCK:
        if _PUBLISHED_CATALOG_CACHE["stamp"] == stamp and isinstance(_PUBLISHED_CATALOG_CACHE["data"], dict):
            return copy.deepcopy(_PUBLISHED_CATALOG_CACHE["data"])
        try:
            with open(PUBLISHED_RESULTS_PATH, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            data = {"papers": []}
        if not isinstance(data, dict) or not isinstance(data.get("papers"), list):
            data = {"papers": []}
        _PUBLISHED_CATALOG_CACHE["stamp"] = stamp
        _PUBLISHED_CATALOG_CACHE["data"] = data
        return copy.deepcopy(data)


_MODEL_CAPABILITY_CACHE = {}
_MODEL_CAPABILITY_LOCK = threading.Lock()


def _model_capabilities(model_id):
    mid = str(model_id or "tf7-combined")
    with _MODEL_CAPABILITY_LOCK:
        cached = _MODEL_CAPABILITY_CACHE.get(mid)
    if cached is not None:
        return cached
    modules = []
    try:
        man = get_model(mid) if mid else None
    except Exception:
        man = None
    if isinstance(man, dict) and isinstance(man.get("modules"), list):
        modules = [str(x) for x in man.get("modules") if str(x).strip()]
    lower = [m.lower() for m in modules]
    if modules:
        has_cc = any("cellcycle" in m for m in lower)
        has_apop = any("apoptosis" in m for m in lower)
    else:
        # Unknown/legacy result without a model manifest: keep existing behaviour/features visible.
        has_cc = True
        has_apop = True
    out = (modules, bool(has_cc), bool(has_apop))
    with _MODEL_CAPABILITY_LOCK:
        _MODEL_CAPABILITY_CACHE[mid] = out
    return out


def _apply_result_model_capabilities(meta, model_id):
    if not isinstance(meta, dict):
        return
    mid = str(model_id or "tf7-combined")
    modules, has_cc, has_apop = _model_capabilities(mid)
    meta["model_id"] = mid
    meta["model_modules"] = modules
    meta["has_cellcycle"] = bool(has_cc)
    meta["has_apoptosis"] = bool(has_apop)


def _enrich_result_model_capabilities(slug, meta):
    """Attach model module capabilities to a result metadata payload."""
    if not isinstance(meta, dict):
        return
    spec = None
    try:
        spec, _jid = _load_job_spec(slug)
    except Exception:
        spec = None
    mid = str((spec or {}).get("model_id") or meta.get("model_id") or "tf7-combined")
    _apply_result_model_capabilities(meta, mid)


def _published_result_meta(slug):
    try:
        p = os.path.join(RESULTS_DIR, str(slug), "metadata.json")
        if os.path.isfile(p):
            with open(p, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                return d
    except Exception:
        pass
    return None


def _published_result_info(meta):
    slug = str(meta.get("slug") or "")
    if not slug:
        return None
    fp = None
    try:
        fpp = os.path.join(RESULTS_DIR, slug, "figure_presets.json")
        if os.path.isfile(fpp):
            with open(fpp, encoding="utf-8") as f:
                fp = json.load(f)
    except Exception:
        fp = None
    rep = meta.get("reproduction") if isinstance(meta.get("reproduction"), dict) else {}
    return {
        "slug": slug,
        "title": str(meta.get("title") or slug),
        "url": "#/run/" + urllib.parse.quote(slug, safe=""),
        "n_patients": meta.get("n_patients"),
        "n_completed": meta.get("n_completed"),
        "default_panel_id": (fp or {}).get("default_panel_id") or rep.get("default_panel_id"),
        "created": meta.get("created"),
    }


def _published_meta_matches(meta, entry):
    if not isinstance(meta, dict):
        return False
    match = entry.get("match") if isinstance(entry.get("match"), dict) else {}
    want_kind = str(match.get("kind") or "cohort").lower()
    if str(meta.get("kind", "")).lower() != want_kind:
        return False
    model_ids = {str(x) for x in (match.get("model_ids") or [])}
    if model_ids and str(meta.get("model_id") or "") not in model_ids:
        return False
    if match.get("dataset_id") and str(meta.get("dataset_id") or "") != str(match.get("dataset_id")):
        return False
    if match.get("condition_name"):
        got_cond = str(meta.get("condition_name") or meta.get("condition") or "")
        if got_cond != str(match.get("condition_name")):
            return False
    if match.get("treatment"):
        if str(meta.get("treatment") or "") != str(match.get("treatment")):
            return False
    try:
        if match.get("n_founders") is not None and int(meta.get("n_founders")) != int(match.get("n_founders")):
            return False
    except Exception:
        return False
    try:
        if match.get("seed") is not None and int(meta.get("seed")) != int(match.get("seed")):
            return False
    except Exception:
        return False
    try:
        if match.get("duration_h") is not None and abs(float(meta.get("duration_h")) - float(match.get("duration_h"))) > 1e-9:
            return False
    except Exception:
        return False
    try:
        if match.get("divCV") is not None and abs(float(meta.get("divCV")) - float(match.get("divCV"))) > 1e-9:
            return False
    except Exception:
        return False
    if match.get("screened") is not None and bool(meta.get("screened")) != bool(match.get("screened")):
        return False
    try:
        if int(meta.get("n_failed") or 0) != 0:
            return False
        if meta.get("n_patients") is not None and entry.get("n_patients") is not None and int(meta.get("n_patients")) != int(entry.get("n_patients")):
            return False
    except Exception:
        pass
    return True


def _pub_approx_equal(a, b, tol=1e-9):
    if isinstance(a, bool) or isinstance(b, bool):
        return bool(a) == bool(b)
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        try:
            fa, fb = float(a), float(b)
        except (TypeError, ValueError):
            return False
        if not (math.isfinite(fa) and math.isfinite(fb)):
            return False
        return abs(fa - fb) <= tol * max(1.0, abs(fa), abs(fb))
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_pub_approx_equal(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        if set(a.keys()) != set(b.keys()):
            return False
        return all(_pub_approx_equal(a[k], b[k], tol) for k in a)
    return str(a) == str(b)


def _pub_curve_map_equal(a, b):
    ca = _normalize_curves_map(a or {})
    cb = _normalize_curves_map(b or {})
    if set(ca.keys()) != set(cb.keys()):
        return False
    for sig in ca:
        pa, pb = ca.get(sig) or {}, cb.get(sig) or {}
        if set(pa.keys()) != set(pb.keys()):
            return False
        for ph in pa:
            if not _pub_approx_equal(pa.get(ph) or [], pb.get(ph) or []):
                return False
    return True


def _pub_pairs_equal(a, b):
    def _norm(items):
        out = []
        for x in items or []:
            if isinstance(x, (list, tuple)) and len(x) >= 2:
                try:
                    out.append((str(x[0]), float(x[1])))
                except (TypeError, ValueError):
                    pass
        out.sort(key=lambda t: (t[0], t[1]))
        return out
    na, nb = _norm(a), _norm(b)
    if len(na) != len(nb):
        return False
    return all(x[0] == y[0] and _pub_approx_equal(x[1], y[1]) for x, y in zip(na, nb))


def _pub_treatment_equal(a, b):
    a = a if isinstance(a, dict) else {}
    b = b if isinstance(b, dict) else {}
    if str(a.get("name") or "") != str(b.get("name") or ""):
        return False
    if not _pub_approx_equal(float(a.get("start_h", 0) or 0), float(b.get("start_h", 0) or 0)):
        return False
    return _pub_pairs_equal(a.get("targets") or [], b.get("targets") or [])


def _pub_condition_equal(cond_spec, cond_bc):
    if str(cond_spec.get("name") or "").strip() != str(cond_bc.get("name") or "").strip():
        return False
    if not _pub_curve_map_equal(cond_spec.get("curves") or {}, cond_bc.get("curves") or {}):
        return False
    if not _pub_treatment_equal(cond_spec.get("treatment") or {}, cond_bc.get("treatment") or {}):
        return False
    if not _pub_pairs_equal(cond_spec.get("mutations") or [], cond_bc.get("mutations") or []):
        return False
    return True


def _pub_job_spec_matches_builder(spec, bc):
    if not isinstance(spec, dict) or not isinstance(bc, dict):
        return False
    if str(spec.get("model_id") or "tf7-combined") != str(bc.get("model_id") or "tf7-combined"):
        return False
    mode_spec = str(spec.get("mode") or spec.get("run_type") or "bulk").lower()
    mode_bc = str(bc.get("mode") or bc.get("run_type") or "bulk").lower()
    if mode_spec == "bulkguided":
        mode_spec = "bulk"
    if mode_bc == "bulkguided":
        mode_bc = "bulk"
    if mode_spec != mode_bc:
        return False
    for k in ("n_founders", "duration_h", "seed", "divCV"):
        if bc.get(k) is not None and not _pub_approx_equal(spec.get(k), bc.get(k), 1e-6 if k == "duration_h" else 0):
            return False
    if bc.get("screen") is not None and _spec_bool(spec.get("screen"), False) != bool(bc.get("screen")):
        return False
    if bc.get("store_all_species") is not None and bool(spec.get("store_all_species")) != bool(bc.get("store_all_species")):
        return False
    for k in _MODEL_BULK_DEFAULT_KEYS:
        if k in bc and not _pub_approx_equal(spec.get(k), bc.get(k)):
            return False
    exp_conds = bc.get("conditions")
    if not isinstance(exp_conds, list) or not exp_conds:
        exp_conds = [{"name": bc.get("condition_name", ""), "curves": bc.get("curves") or {},
                      "treatment": bc.get("treatment") or {}, "mutations": bc.get("mutations") or []}]
    spec_conds, _multi = _conditions_from_spec(spec, "")
    if len(spec_conds) != len(exp_conds):
        return False
    for sc, ec in zip(spec_conds, exp_conds):
        if not isinstance(ec, dict) or not _pub_condition_equal(sc, ec):
            return False
    return True


def _published_existing_job(entry):
    if not os.path.isdir(JOBS_DIR):
        return None
    bc = entry.get("builder_config") if isinstance(entry.get("builder_config"), dict) else {}
    best = None
    try:
        names = os.listdir(JOBS_DIR)
    except OSError:
        return None
    for jid in names:
        st = read_status(jid)
        if not isinstance(st, dict) or st.get("status") != "done":
            continue
        if not _pub_job_spec_matches_builder(st.get("spec") or {}, bc):
            continue
        slugs = [x for x in (st.get("result_slugs") or []) if isinstance(x, str) and slug_ok(x)]
        if st.get("result_slug") and slug_ok(st.get("result_slug")) and st.get("result_slug") not in slugs:
            slugs.insert(0, st.get("result_slug"))
        if not slugs:
            continue
        info = {
            "slug": slugs[0],
            "title": str(st.get("name") or entry.get("label") or jid),
            "url": "#/job/" + urllib.parse.quote(jid, safe=""),
            "n_patients": None, "n_completed": None, "default_panel_id": None,
            "created": st.get("finished") or st.get("created"),
            "job_id": jid, "result_slugs": slugs,
        }
        if best is None or str(info.get("created") or "") > str(best.get("created") or ""):
            best = info
    return best


def _published_existing_builtin(entry):
    eid = str(entry.get("id") or "").strip()
    if not eid or not os.path.isdir(RESULTS_DIR):
        return None
    rows = []
    try:
        names = os.listdir(RESULTS_DIR)
    except OSError:
        return None
    for name in names:
        meta = _published_result_meta(name)
        if not meta:
            continue
        rep = meta.get("reproduction") if isinstance(meta.get("reproduction"), dict) else {}
        if str(rep.get("entry_id") or "") != eid:
            continue
        idx = rep.get("condition_index")
        rows.append((idx if isinstance(idx, int) else 0, name, meta))
    if not rows:
        return None
    rows.sort(key=lambda x: (x[0], x[1]))
    first = rows[0][2]
    rep = first.get("reproduction") if isinstance(first.get("reproduction"), dict) else {}
    slugs = [r[1] for r in rows]
    info = _published_result_info(first) or {
        "slug": rows[0][1],
        "title": first.get("title") or entry.get("label") or eid,
        "url": "#/run/" + urllib.parse.quote(rows[0][1], safe=""),
    }
    info["url"] = rep.get("compare_url") or info.get("url")
    info["title"] = rep.get("card_title") or entry.get("label") or info.get("title")
    info["result_slugs"] = slugs
    return info


def _published_existing_result(entry):
    """Return the matching existing result/job if an exact published setup already exists."""
    bc0 = entry.get("builder_config") if isinstance(entry.get("builder_config"), dict) else {}
    if isinstance(bc0.get("conditions"), list) and bc0.get("conditions"):
        return _published_existing_builtin(entry) or _published_existing_job(entry)
    slugs = []
    preferred = str(entry.get("result_slug") or "").strip()
    if preferred:
        slugs.append(preferred)
    idx_path = os.path.join(RESULTS_DIR, "results_index.json")
    if os.path.isfile(idx_path):
        try:
            with open(idx_path, encoding="utf-8") as f:
                idx_entries = json.load(f) or []
            for ent in idx_entries:
                if isinstance(ent, dict) and ent.get("slug"):
                    sl = str(ent["slug"])
                    if sl not in slugs:
                        slugs.append(sl)
        except Exception:
            pass
    try:
        for name in os.listdir(RESULTS_DIR):
            if name not in slugs and os.path.isfile(os.path.join(RESULTS_DIR, name, "metadata.json")):
                slugs.append(name)
    except OSError:
        pass
    candidates = []
    for sl in slugs:
        meta = _published_result_meta(sl)
        if not meta:
            continue
        if sl == preferred or _published_meta_matches(meta, entry):
            info = _published_result_info(meta)
            if info:
                if sl == preferred:
                    return info
                candidates.append(info)
    if candidates:
        candidates.sort(key=lambda x: str(x.get("created") or ""), reverse=True)
        return candidates[0]
    return None


def published_results_payload():
    """GET /api/published-results: verified published-result entries grouped by paper."""
    ensure_builtin_models()
    ensure_builtin_published_results()
    if cohort_mod is not None:
        try:
            cohort_mod.ensure_builtin_cohort_datasets()
            cohort_mod.ensure_builtin_cohort_results()
        except Exception:
            pass
    catalog = load_published_results_catalog()
    papers = []
    for paper in catalog.get("papers") or []:
        if not isinstance(paper, dict):
            continue
        p = {k: copy.deepcopy(v) for k, v in paper.items() if k != "entries"}
        entries = []
        for ent in paper.get("entries") or []:
            if not isinstance(ent, dict):
                continue
            e = copy.deepcopy(ent)
            existing = _published_existing_result(ent)
            e["existing_result"] = existing
            if existing and existing.get("url"):
                e["result_url"] = existing["url"]
                e["result_slug"] = existing.get("slug") or e.get("result_slug")
            entries.append(e)
        p["entries"] = entries
        if entries:
            papers.append(p)
    return {"schema": catalog.get("schema", 1), "papers": papers}


# ---------------------------------------------------------------- sheet / notebook import
def _julia_strip_comments(src):
    """Remove # line comments (and #= =# blocks) while preserving double-quoted/triple-quoted
    strings, character literals and newlines. Single-quote transposes are not treated as strings."""
    import re as _re
    out = []
    i = 0
    n = len(src)
    in_triple = False
    in_double = False
    while i < n:
        ch = src[i]
        if in_triple:
            if src.startswith('"""', i):
                out.append('"""'); i += 3; in_triple = False; continue
            out.append(ch); i += 1; continue
        if in_double:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(src[i + 1]); i += 2; continue
            if ch == '"':
                in_double = False
            i += 1; continue
        if src.startswith('"""', i):
            out.append('"""'); i += 3; in_triple = True; continue
        if ch == '"':
            out.append(ch); i += 1; in_double = True; continue
        if ch == "'":
            m = _re.match(r"'(?:\\.|[^'\\])'", src[i:])
            if m:
                out.append(m.group(0)); i += len(m.group(0)); continue
            out.append(ch); i += 1; continue
        if ch == "#":
            if i + 1 < n and src[i + 1] == "=":
                depth = 1; i += 2
                while i < n and depth > 0:
                    if src.startswith("#=", i): depth += 1; i += 2
                    elif src.startswith("=#", i): depth -= 1; i += 2
                    else:
                        if src[i] == "\n": out.append("\n")
                        i += 1
                continue
            while i < n and src[i] != "\n":
                i += 1
            continue
        out.append(ch); i += 1
    return "".join(out)


def _eval_julia_arith(expr):
    """Safely evaluate simple numeric/bool Julia expressions (numbers, + - * / ^, float(), π)."""
    import ast as _ast
    import math as _math
    s = str(expr).strip().rstrip(";")
    if not s:
        return None
    low = s.lower()
    if low in ("true", "false"):
        return low == "true"
    s = s.replace("π", "pi").replace("^", "**")
    try:
        tree = _ast.parse(s, mode="eval")
    except Exception:
        return None
    def ev(node):
        if isinstance(node, _ast.Expression): return ev(node.body)
        if isinstance(node, _ast.Constant):
            if isinstance(node.value, (int, float, bool)): return node.value
            raise ValueError()
        if isinstance(node, _ast.UnaryOp) and isinstance(node.op, (_ast.USub, _ast.UAdd)):
            v = ev(node.operand); return -v if isinstance(node.op, _ast.USub) else v
        if isinstance(node, _ast.BinOp) and isinstance(node.op, (_ast.Add, _ast.Sub, _ast.Mult, _ast.Div, _ast.Pow)):
            a, b = ev(node.left), ev(node.right)
            if isinstance(node.op, _ast.Add): return a + b
            if isinstance(node.op, _ast.Sub): return a - b
            if isinstance(node.op, _ast.Mult): return a * b
            if isinstance(node.op, _ast.Div): return a / b
            return a ** b
        if isinstance(node, _ast.Name) and node.id == "pi": return _math.pi
        if isinstance(node, _ast.Call) and isinstance(node.func, _ast.Name) and node.func.id in ("float", "Float64", "Int", "int"):
            return ev(node.args[0])
        raise ValueError()
    try:
        return ev(tree)
    except Exception:
        return None


def _julia_split_topitems(s):
    """Split a Julia vector literal body into top-level element strings (commas or newlines)."""
    items = []
    cur = []
    depth = 0
    in_str = None
    i = 0
    while i < len(s):
        ch = s[i]
        if in_str:
            cur.append(ch)
            if ch == "\\" and i + 1 < len(s):
                cur.append(s[i + 1]); i += 2; continue
            if ch == in_str:
                in_str = None
            i += 1; continue
        if ch in ('"', "'"):
            in_str = ch; cur.append(ch); i += 1; continue
        if ch in "([{":
            depth += 1; cur.append(ch); i += 1; continue
        if ch in ")]}":
            depth -= 1; cur.append(ch); i += 1; continue
        if depth == 0 and ch in (",", "\n"):
            item = "".join(cur).strip()
            if item:
                items.append(item)
            cur = []
            i += 1; continue
        cur.append(ch); i += 1
    item = "".join(cur).strip()
    if item:
        items.append(item)
    return items


def _parse_julia_value(expr):
    s = str(expr).strip()
    if not s:
        return None
    if s[0] == '"' and s[-1] == '"' and len(s) >= 2:
        try:
            return json.loads(s)
        except Exception:
            return s[1:-1]
    if s[0] == "[" and s[-1] == "]":
        body = s[1:-1]
        return [_parse_julia_value(it) for it in _julia_split_topitems(body)]
    low = s.lower()
    if low == "true": return True
    if low == "false": return False
    v = _eval_julia_arith(s)
    if v is not None:
        return v
    # identifier / symbol
    return s


def _blank_julia_function_blocks(code):
    """Blank out lines inside `function ... end` / `macro ... end` blocks so helper-function
    push! calls (e.g. generateScanCombos) are not mistaken for top-level condition definitions."""
    import re as _re
    out = []
    depth = 0
    open_kw = _re.compile(r"(?<![A-Za-z0-9_])(function|macro|if|for|while|try|let|begin|do|struct|mutable|quote)(?![A-Za-z0-9_])")
    close_kw = _re.compile(r"(?<![A-Za-z0-9_])end(?![A-Za-z0-9_])")
    for line in code.split("\n"):
        stripped = line.strip()
        if depth == 0:
            if _re.match(r"^(function|macro)\b", stripped):
                opens = len(open_kw.findall(stripped))
                closes = len(close_kw.findall(stripped))
                depth = max(0, opens - closes - 1) + 1 if (opens - closes) <= 0 else max(0, opens - closes)
                # typical header line has opens=1, closes=0 -> depth=1
                if opens <= closes:
                    depth = 0
                out.append("")
                continue
            out.append(line)
            continue
        opens = len(open_kw.findall(stripped))
        closes = len(close_kw.findall(stripped))
        depth += opens - closes
        if depth < 0:
            depth = 0
        out.append("")
    return "\n".join(out)


def _extract_push_calls(code, target_pattern):
    """Find push!(name, expr) calls in comment-stripped code; return list of (name, expr_text)."""
    import re as _re
    out = []
    n = len(code)
    i = 0
    in_str = None
    while i < n:
        if code.startswith("push!(", i):
            m = _re.match(r"push!\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,", code[i:])
            if m:
                name = m.group(1)
                j = i + m.end()
                depth = 1
                st = None
                cur = []
                while j < n and depth > 0:
                    ch = code[j]
                    if st:
                        cur.append(ch)
                        if ch == "\\" and j + 1 < n:
                            cur.append(code[j + 1]); j += 2; continue
                        if ch == st: st = None
                        j += 1; continue
                    if ch in ('"', "'"):
                        st = ch; cur.append(ch); j += 1; continue
                    if ch in "([{":
                        depth += 1; cur.append(ch); j += 1; continue
                    if ch in ")]}":
                        depth -= 1
                        if depth == 0:
                            j += 1; break
                        cur.append(ch); j += 1; continue
                    cur.append(ch); j += 1
                if target_pattern(name):
                    out.append((name, "".join(cur).strip()))
                i = j
                continue
        i += 1
    return out


def _parse_sheetcurve_values(stdout_bytes, tmax_min):
    vals = {}
    for line in (stdout_bytes or b"").decode(errors="replace").splitlines():
        parts = line.split("\t")
        if len(parts) >= 3 and parts[0] == "SHEETCURVE":
            arr = []
            for i, x in enumerate(parts[2].split(",")):
                try:
                    v = float(x)
                except ValueError:
                    v = 0.0
                if v != v:
                    v = 0.0
                arr.append([round(i * float(tmax_min) / 80.0, 4), round(v, 6)])
            vals[parts[1]] = arr
    return vals


def _evaluate_sheet_curves(input_cells_code, func_names, tmax_min, globals_values=None):
    """Evaluate named Julia input functions from sheet code at a time grid using Julia."""
    names = sorted(set([str(x) for x in func_names if x]))
    if not names:
        return {}, None
    const_lines = ["const _SHEET_TMAX = " + repr(float(tmax_min))]
    # provide common sheet scalar globals so functions referencing them work
    for nm, val in (globals_values or {}).items():
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            const_lines.append(f"const {nm} = {repr(float(val))}")
    script = "\n".join(const_lines) + "\n" + "\n".join(input_cells_code) + "\n" + """
const _sheet_ts = collect(range(0.0, _SHEET_TMAX, length=81))
const _sheet_names = """ + json.dumps(names) + """
for _nm in _sheet_names
    if isdefined(Main, Symbol(_nm))
        _v = getfield(Main, Symbol(_nm))
        if _v isa Function
            _vals = String[]
            for _t in _sheet_ts
                _r = try Float64(_v(_t)) catch; NaN end
                push!(_vals, string(_r))
            end
            println("SHEETCURVE\\t" * _nm * "\\t" * join(_vals, ","))
        end
    end
end
"""
    if sandbox_mode_enabled():
        import io as _io
        logf = _io.StringIO()
        try:
            proc = _sandbox_process("curve_eval", {"curve_eval.jl": script}, {}, logf,
                                    jobdir=None, outdir=None, status=None, timeout_s=60,
                                    cpus=1, want_output=False, work_mb=512)
            proc.wait(timeout=90)
            text = logf.getvalue()
            vals = _parse_sheetcurve_values(text.encode("utf-8", errors="replace"), tmax_min)
            err = None if proc.returncode == 0 else text[-400:]
            return vals, err
        except Exception as e:
            return {}, str(e)
    tmp_root = os.path.join(DATA_DIR, "tmp")
    os.makedirs(tmp_root, exist_ok=True)
    tmpdir = tempfile.mkdtemp(prefix="sheet-", dir=tmp_root)
    sp = os.path.join(tmpdir, "curve_eval.jl")
    try:
        with open(sp, "w") as f:
            f.write(script)
        proc = subprocess.run([JULIA_BIN, sp], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        vals = _parse_sheetcurve_values(proc.stdout or b"", tmax_min)
        err = None if proc.returncode == 0 else (proc.stderr or b"").decode(errors="replace")[-400:]
        return vals, err
    except Exception as e:
        return {}, str(e)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)



_CB_BLOCK_OPEN = re.compile(r"(?<![A-Za-z0-9_])(function|if|for|while|try|begin|let|quote|macro|struct|do)(?![A-Za-z0-9_])")
_CB_BLOCK_END = re.compile(r"(?<![A-Za-z0-9_])end(?![A-Za-z0-9_])")


def _julia_mask_strings(src):
    """Replace chars inside string/char literals with spaces, preserving newlines."""
    out = []
    lines = src.split("\n")
    in_triple = False
    in_double = False
    for line in lines:
        res = []
        i = 0
        n = len(line)
        while i < n:
            if in_triple:
                if line.startswith('"""', i):
                    res.append("   "); i += 3; in_triple = False
                else:
                    res.append(" "); i += 1
                continue
            if in_double:
                ch = line[i]
                if ch == "\\" and i + 1 < n:
                    res.append("  "); i += 2; continue
                res.append(" ")
                if ch == '"':
                    in_double = False
                i += 1; continue
            if line.startswith('"""', i):
                res.append("   "); i += 3; in_triple = True; continue
            ch = line[i]
            if ch == '"':
                res.append(" "); i += 1; in_double = True; continue
            if ch == "'" and i + 2 < n and line[i + 2] == "'":
                res.append("   "); i += 3; continue
            res.append(ch); i += 1
        out.append("".join(res))
    return "\n".join(out)


def _julia_function_blocks(clean_code):
    """Extract Julia `function name(args) ... end` definitions from comment-stripped code.
    Each function block is scanned independently (robust to unrelated top-level blocks).
    Returns {name: {'args': raw_arg_string, 'body': body_without_signature_and_closing_end}}."""
    import re as _re
    lines = clean_code.split("\n")
    masked = _julia_mask_strings(clean_code).split("\n")
    funcs = {}
    for idx, raw_line in enumerate(lines):
        mline = masked[idx] if idx < len(masked) else raw_line
        m = _re.match(r"^\s*function\s+([A-Za-z_][A-Za-z0-9_]*!?)\s*\((.*)\)\s*$", mline)
        if not m:
            continue
        name = m.group(1)
        argstr = m.group(2)
        opens = len(_CB_BLOCK_OPEN.findall(mline))
        ends = len(_CB_BLOCK_END.findall(mline))
        d = opens - ends
        raw_m = _re.match(r"^\s*function\s+[A-Za-z_][A-Za-z0-9_]*!?\s*\((.*)\)(.*)$", raw_line)
        if d <= 0:
            rest = raw_m.group(2) if raw_m else ""
            rest = _re.sub(r"\bend\s*$", "", rest).strip()
            funcs[name] = {"args": argstr, "body": rest}
            continue
        depth = d
        body_lines = []
        j = idx + 1
        while j < len(lines) and depth > 0:
            mj = masked[j] if j < len(masked) else lines[j]
            opens = len(_CB_BLOCK_OPEN.findall(mj))
            ends = len(_CB_BLOCK_END.findall(mj))
            nd = depth + opens - ends
            if nd <= 0:
                raw_body = _re.sub(r"\bend\b\s*$", "", lines[j])
                if raw_body.strip():
                    body_lines.append(raw_body)
                depth = 0
                break
            body_lines.append(lines[j])
            depth = nd
            j += 1
        funcs[name] = {"args": argstr, "body": "\n".join(body_lines).strip()}
    return funcs


def _cb_first_arg(argstr):
    a = (argstr or "").split(",")[0].strip()
    a = a.split("::")[0].strip()
    a = a.split("=")[0].strip()
    return a


def _cb_rename_ident(body, old, new):
    if not old or old == new:
        return body
    return re.sub(r"(?<![A-Za-z0-9_!])" + re.escape(old) + r"(?![A-Za-z0-9_!])", new, body)


_CORE_CALLBACK_INDEX_NAMES = {
    "Rb", "E2FRb", "pE2FRb", "HypoPRb", "Switch", "Cdh1", "FateSwitch", "CPARP",
    "Mass", "GM", "IRF4", "AID", "DISC", "Blimp1", "Pax5", "Bcl6", "Bcl2t",
    "BclxLt", "Mcl1t", "Ligand", "NIK", "NewSwitch",
}


def _cb_body(funcs, name, new_arg, index_map=None):
    f = funcs.get(name)
    if not f:
        return None
    body = f["body"].strip()
    first = _cb_first_arg(f["args"])
    if first:
        body = _cb_rename_ident(body, first, new_arg)
    if index_map is not None:
        def _repl(m):
            nm = m.group(1)
            if nm in _CORE_CALLBACK_INDEX_NAMES:
                return m.group(0)
            species = index_map.get(nm, nm)
            return "cbk_idx(" + json.dumps(species) + ")"
        body = re.sub(r"indexOf([A-Za-z0-9_]+)", _repl, body)
    return body


def _extract_callbacks_from_code(raw_code):
    """Extract active callback function bodies from notebook code (commented-out alternatives ignored).
    Returns dict in the custom-model manifest callback schema:
      switch{condition,affect_up,affect_down}, division{condition,affect[,affect_no_new_cells]},
      death{condition,affect}, extra_deaths[{name,condition,affect}]."""
    import re as _re
    clean = _julia_strip_comments(raw_code)
    funcs = _julia_function_blocks(clean)
    # indexOf<Name> definitions active in the notebook (e.g. indexOfpMLKL in the GR sheet)
    index_map = {}
    for m in _re.finditer(r"indexOf([A-Za-z0-9_]+)\s*=\s*findfirst\(\s*x\s*->\s*\"([^\"]+)\"\s*==\s*x\s*,\s*syms\s*\)", clean):
        index_map[m.group(1)] = m.group(2)
    cb = {}
    # Rb / ribosome switch: condition + up/down affects
    if all(k in funcs for k in ("condition", "affect!", "affectNeg!")):
        cb["switch"] = {
            "condition": _cb_body(funcs, "condition", "u", index_map) or "",
            "affect_up": _cb_body(funcs, "affect!", "integrator", index_map) or "",
            "affect_down": _cb_body(funcs, "affectNeg!", "integrator", index_map) or "",
        }
    # Cell division: conditionCdh + affectCdh!
    if "conditionCdh" in funcs and "affectCdh!" in funcs:
        div = {
            "condition": _cb_body(funcs, "conditionCdh", "u", index_map) or "",
            "affect": _cb_body(funcs, "affectCdh!", "integrator", index_map) or "",
        }
        if "affectCdhNoNewCells!" in funcs:
            div["affect_no_new_cells"] = _cb_body(funcs, "affectCdhNoNewCells!", "integrator", index_map) or ""
        cb["division"] = div
    # Cell death (canonical CPARP)
    if "conditionCPARP" in funcs and "affectCPARP!" in funcs:
        cb["death"] = {
            "condition": _cb_body(funcs, "conditionCPARP", "u", index_map) or "",
            "affect": _cb_body(funcs, "affectCPARP!", "integrator", index_map) or "",
        }
    # Additional cell-death callbacks (e.g. pMLKL in the GR model)
    pairs = []
    for m in _re.finditer(r"ContinuousCallback\s*\(\s*([A-Za-z_][A-Za-z0-9_!]*)\s*,\s*([A-Za-z_][A-Za-z0-9_!]*)", clean):
        pairs.append((m.group(1), m.group(2)))
    for cname in funcs.keys():
        if cname.startswith("condition") and cname not in ("condition", "conditionCdh", "conditionCPARP"):
            suffix = cname[len("condition"):]
            aname = "affect" + suffix + "!"
            if aname in funcs:
                pairs.append((cname, aname))
    known_conds = {"condition", "conditionCdh", "conditionCPARP"}
    extra = []
    seen_suffix = set()
    for cname, aname in pairs:
        if cname in known_conds or cname not in funcs or aname not in funcs:
            continue
        abody = _cb_body(funcs, aname, "integrator", index_map) or ""
        is_death = bool(_re.search(r"indexOfFateSwitch\]\s*=\s*2(?![0-9.])", abody) or
                        (_re.search(r"FateSwitch", abody) and _re.search(r"=\s*2(?![0-9.])", abody)))
        if not is_death:
            continue
        suffix = cname[len("condition"):] if cname.startswith("condition") and len(cname) > len("condition") else cname
        suffix = _re.sub(r"[^A-Za-z0-9_]", "", suffix).strip("_") or "extra"
        if not _re.match(r"^[A-Za-z_]", suffix):
            suffix = "X" + suffix
        if suffix in seen_suffix:
            continue
        seen_suffix.add(suffix)
        extra.append({
            "name": suffix,
            "condition": _cb_body(funcs, cname, "u", index_map) or "",
            "affect": abody,
        })
    if extra:
        cb["extra_deaths"] = extra
    return cb


def _cb_body_norm(body):
    """Canonicalize callback body for equivalence checks (strip whitespace/comments/known birth guard/auto_dt_reset)."""
    b = str(body or "")
    b = _julia_strip_comments(b)
    b = re.sub(r"(?<![A-Za-z0-9_])return(?![A-Za-z0-9_])", "", b)
    b = re.sub(r"\s+", "", b)
    b = b.replace("auto_dt_reset!(integrator);", "").replace("auto_dt_reset!(integrator)", "")
    b = re.sub(r"if\(integrator\.t-integrator\.sol\.prob\.tspan\[1\]\)<60(?:\.0)?(?:return)?(?:0(?:\.0)?)?end", "", b)
    b = b.strip(";")
    return b


_template_callbacks_cache = {"loaded": False, "callbacks": {}}


def _template_sheet_callbacks():
    if _template_callbacks_cache["loaded"]:
        return _template_callbacks_cache["callbacks"]
    cb = {}
    try:
        tp = os.path.join(APP_ROOT, "templates", "sheet_template.ipynb")
        nb = json.load(open(tp))
        raw = "\n".join("".join(c.get("source", [])) for c in nb.get("cells", []) if c.get("cell_type") == "code")
        cb = _extract_callbacks_from_code(raw)
    except Exception:
        cb = {}
    _template_callbacks_cache["loaded"] = True
    _template_callbacks_cache["callbacks"] = cb
    return cb


def _callbacks_standard_identity(cb):
    """Return True when callbacks match the standard sheet/core callbacks for switch/division/death."""
    if not cb:
        return True
    std = _template_sheet_callbacks()
    if not std:
        return False
    if cb.get("extra_deaths"):
        return False
    for role in ("switch", "division", "death"):
        ur = cb.get(role)
        if not ur:
            continue
        sr = std.get(role) or {}
        for k, v in ur.items():
            if k not in sr:
                return False
            if _cb_body_norm(v) != _cb_body_norm(sr.get(k)):
                return False
    return True


def _callbacks_identity(cb):
    """Identity for model matching: None means default engine callbacks."""
    if not cb:
        return None
    if _callbacks_standard_identity(cb):
        return None
    def _norm_obj(obj):
        if isinstance(obj, dict):
            return {k: _norm_obj(v) for k, v in sorted(obj.items())}
        if isinstance(obj, list):
            return [_norm_obj(x) for x in obj]
        if isinstance(obj, str):
            return _cb_body_norm(obj)
        return obj
    # normalize keys and body text; face names remain in structured fields
    return json.dumps(_norm_obj(cb), sort_keys=True, separators=(",", ":"))


def _callback_summary(cb):
    out = []
    if cb.get("switch"):
        out.append("Rb / ribosome switch (condition, affect!, affectNeg!)")
    if cb.get("division"):
        extra = ", affectCdhNoNewCells!" if cb["division"].get("affect_no_new_cells") else ""
        out.append("Cell division (conditionCdh -> affectCdh!" + extra + ")")
    if cb.get("death"):
        out.append("Cell death (conditionCPARP -> affectCPARP!)")
    for d in cb.get("extra_deaths") or []:
        out.append("Additional cell death (condition%s -> affect%s!)" % (d.get("name", ""), d.get("name", "")))
    return out


def _extract_julia_string_dict(code, varname):
    """Extract `varname = Dict("key" => "value", ...)` from comment-stripped Julia code."""
    m = re.search(r"(?<![A-Za-z0-9_])" + re.escape(varname) + r"\s*=\s*Dict\s*\(", code)
    if not m:
        return {}
    i = m.end() - 1  # at '('
    depth = 0
    in_str = False
    j = i
    n = len(code)
    while j < n:
        ch = code[j]
        if in_str:
            if ch == "\\" and j + 1 < n:
                j += 2; continue
            if ch == '"':
                in_str = False
            j += 1; continue
        if ch == '"':
            in_str = True; j += 1; continue
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth -= 1
            if depth == 0:
                inner = code[i + 1:j]
                out = {}
                for km in re.finditer(r'"([^"]+)"\s*=>\s*"([^"]*)"', inner):
                    out[km.group(1)] = km.group(2)
                return out
        j += 1
    return {}


_DEFAULT_SIGNAL_PARAMETERS = {
    "TLR": "k2_LPSmod-TLR",
    "BCR": "k3_signal-BCR",
    "NIK": "nik_deg_mod-NFkB-new",
}


def _signal_parameters_identity(sp):
    """Identity for model matching: None means the default core TLR/BCR/NIK mapping."""
    if not isinstance(sp, dict):
        return None
    merged = dict(_DEFAULT_SIGNAL_PARAMETERS)
    for k, v in sp.items():
        if str(k).strip() and str(v).strip():
            merged[str(k).strip()] = str(v).strip()
    if merged == _DEFAULT_SIGNAL_PARAMETERS:
        return None
    return json.dumps(merged, sort_keys=True, separators=(",", ":"))


def validate_signal_parameters(sp):
    if sp is None:
        return {}, None
    if not isinstance(sp, dict):
        return None, "signal_parameters must be an object"
    out = {}
    for k, v in sp.items():
        ks, vs = str(k or "").strip(), str(v or "").strip()
        if not ks or not vs:
            continue
        if not re.fullmatch(r"[A-Za-z0-9_.+-]+", ks):
            return None, f"invalid signal name: {k!r}"
        if not re.fullmatch(r"[A-Za-z0-9_.+-]+", vs):
            return None, f"invalid signal parameter name: {v!r}"
        out[ks] = vs
    return out, None


_TD_FUNC_VALUE_RE = re.compile(r"^\s*t\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*t\s*\)\s*$")


def _csv_param_rows(text):
    rows = _csv_rows(text)
    if not rows:
        return []
    header = [str(h or "").strip().lstrip("\ufeff").lower() for h in rows[0]]
    pi = next((i for i, h in enumerate(header) if h == "parameter"), 0)
    vi = next((i for i, h in enumerate(header) if h == "value"), 1)
    di = next((i for i, h in enumerate(header) if h == "distribute"), 2)
    out = []
    for row in rows[1:]:
        if len(row) <= max(pi, vi):
            continue
        pname = str(row[pi] or "").strip()
        if not pname:
            continue
        val = str(row[vi] or "").strip()
        dist = str(row[di] or "").strip() if len(row) > di else ""
        out.append((pname, val, dist))
    return out


def _reaction_file_info(text):
    """Return (parameter token names, (substrate, products) pairs) from a reactions CSV."""
    rows = _csv_rows(text)
    if not rows:
        return set(), set()
    header = [str(h or "").strip().lstrip("\ufeff").lower() for h in rows[0]]
    si = next((i for i, h in enumerate(header) if h == "substrate"), 0)
    pi = next((i for i, h in enumerate(header) if h == "products"), 1)
    qi = next((i for i, h in enumerate(header) if h == "parameters"), 4)
    tokens = set()
    pairs = set()
    for row in rows[1:]:
        if len(row) > qi:
            for tok in str(row[qi] or "").split():
                if tok:
                    tokens.add(tok)
        sub = str(row[si] or "").strip() if len(row) > si else ""
        prod = str(row[pi] or "").strip() if len(row) > pi else ""
        pairs.add((sub, prod))
    return tokens, pairs


def _normalize_module_payloads(module_files):
    if isinstance(module_files, dict):
        return [(str(n), f or {}) for n, f in module_files.items()]
    out = []
    for m in module_files or []:
        if isinstance(m, dict):
            out.append((str(m.get("name") or ""), m))
    return out


def _discover_td_signal_parameters(module_files, linking_files=None, existing=None, linking_name="linking2023"):
    """Find time-dependent parameters (t->SomeFunc(t)) in model files that are actually used by
    reactions and are not yet mapped in existing signal_parameters. They are mapped to an
    inferred signal name (usually the module name, e.g. GR) so the engines use an input curve
    (zero by default) instead of calling an undefined Julia function such as StressFunc."""
    result = {}
    for k, v in (existing or {}).items():
        ks, vs = str(k or "").strip(), str(v or "").strip()
        if ks and vs:
            result[ks] = vs
    # Core engines always map these default signal parameters; never remap them under a
    # different inferred key (e.g. NFkB-new -> nik_deg_mod-NFkB-new) when existing is empty.
    used_params = set(result.values()) | set(_DEFAULT_SIGNAL_PARAMETERS.values())
    used_keys_lower = {k.lower(): k for k in _DEFAULT_SIGNAL_PARAMETERS}
    for k in result:
        used_keys_lower[k.lower()] = k
    mods = _normalize_module_payloads(module_files)
    link_tokens, link_pairs = _reaction_file_info((linking_files or {}).get("reactions") or "")
    entries = [(name, files, False) for name, files in mods]
    if linking_files:
        entries.append((str(linking_name or linking_files.get("name") or "linking2023"), linking_files, True))

    def _infer_key(param_name, module_name, suffix, func_name):
        candidates = []
        if not is_link and suffix and suffix != "linking":
            candidates.append(suffix)
        elif not is_link and module_name:
            candidates.append(module_name)
        fn = re.sub(r"Func$", "", str(func_name or ""))
        if fn:
            candidates.append(fn)
        if func_name:
            candidates.append(str(func_name))
        for cand in candidates:
            key = re.sub(r"[^A-Za-z0-9_.+-]+", "_", str(cand or "")).strip("_")
            if not key:
                continue
            low = key.lower()
            if low in used_keys_lower:
                if result.get(used_keys_lower[low]) == param_name:
                    return used_keys_lower[low]
                continue
            return key
        base = re.sub(r"^[kK]\d+_", "", str(param_name or ""))
        base = re.sub(r"-.*$", "", base)
        key = re.sub(r"[^A-Za-z0-9_.+-]+", "_", base).strip("_") or "signal"
        stem = key
        n = 2
        while key.lower() in used_keys_lower:
            key = "%s_%d" % (stem, n)
            n += 1
        return key

    for mod_name, files, is_link in entries:
        suffix = "linking" if is_link else mod_name
        tokens, _pairs = _reaction_file_info((files or {}).get("reactions") or "")
        if not is_link and link_pairs:
            # combineModels removes module reactions that are overridden by the linking module
            rows = _csv_rows((files or {}).get("reactions") or "")
            tokens = set()
            if rows:
                header = [str(h or "").strip().lstrip("\ufeff").lower() for h in rows[0]]
                si = next((i for i, h in enumerate(header) if h == "substrate"), 0)
                pi = next((i for i, h in enumerate(header) if h == "products"), 1)
                qi = next((i for i, h in enumerate(header) if h == "parameters"), 4)
                for row in rows[1:]:
                    sub = str(row[si] or "").strip() if len(row) > si else ""
                    prod = str(row[pi] or "").strip() if len(row) > pi else ""
                    if (sub, prod) in link_pairs:
                        continue
                    if len(row) > qi:
                        for tok in str(row[qi] or "").split():
                            if tok:
                                tokens.add(tok)
        for pname, val, _dist in _csv_param_rows((files or {}).get("parameters") or ""):
            m = _TD_FUNC_VALUE_RE.match(val)
            if not m:
                continue
            if pname.endswith("-" + suffix):
                base = pname[:-(len(suffix) + 1)]
                full = pname
            else:
                base = pname
                full = pname + "-" + suffix
            if base not in tokens and pname not in tokens:
                continue
            if full in used_params or pname in used_params:
                continue
            key = _infer_key(full, mod_name, suffix, m.group(1))
            if not key:
                continue
            if key.lower() in used_keys_lower and result.get(used_keys_lower[key.lower()]) != full:
                continue
            result[key] = full
            used_params.add(full)
            used_keys_lower[key.lower()] = key
    return result


def _manifest_signal_parameters(manifest, persist=False):
    """Effective signal_parameters for a model manifest, including time-dependent parameters
    discovered from module/linking parameter + reaction files (e.g. GR's k1_GRSignal)."""
    if not isinstance(manifest, dict):
        return {}
    existing = {}
    for k, v in (manifest.get("signal_parameters") or {}).items():
        ks, vs = str(k or "").strip(), str(v or "").strip()
        if ks and vs:
            existing[ks] = vs
    if manifest.get("predefined"):
        return existing
    try:
        cmap = _model_file_map_from_manifest(manifest)
    except Exception:
        cmap = None
    merged = dict(existing)
    if cmap:
        try:
            merged = _discover_td_signal_parameters(cmap.get("modules") or {}, cmap.get("linking", {}).get("files") if cmap.get("linking") else None,
                                                    existing=existing,
                                                    linking_name=(cmap.get("linking") or {}).get("name") or "linking2023")
        except Exception:
            merged = dict(existing)
    if merged != existing:
        manifest["signal_parameters"] = merged
        if persist:
            mid = str(manifest.get("id") or "")
            if mid and model_id_ok(mid):
                mp = os.path.join(MODELS_DIR, mid, "manifest.json")
                try:
                    _atomic_write_text(mp, json.dumps(manifest, indent=1))
                except Exception:
                    pass
    return merged


def _model_parameter_info(manifest):
    """Return (available combined parameter names, module suffixes) for a custom model."""
    if not isinstance(manifest, dict) or manifest.get("predefined"):
        return set(), set()
    try:
        cmap = _model_file_map_from_manifest(manifest)
    except Exception:
        return set(), set()
    if not cmap:
        return set(), set()
    modules = cmap.get("modules") or {}
    link = cmap.get("linking") or {}
    link_name = str(link.get("name") or manifest.get("linking") or "linking2023")
    avail = set()
    suffixes = []
    for m in list(cmap.get("modules_order") or modules.keys()):
        suffixes.append(str(m))
        for pname, _val, _dist in _csv_param_rows((modules.get(m) or {}).get("parameters") or ""):
            avail.add("%s-%s" % (pname, m))
    suffixes.append("linking")
    for pname, _val, _dist in _csv_param_rows((link.get("files") or {}).get("parameters") or ""):
        avail.add("%s-linking" % pname)
    return avail, set(suffixes)


def _resolve_model_param_name(name, available, suffixes):
    s = str(name or "").strip()
    if not s or s in available:
        return s
    base, matched_suf = s, None
    for cand in sorted(suffixes, key=len, reverse=True):
        if s.endswith("-" + cand):
            base, matched_suf = s[:-(len(cand) + 1)], cand
            break
    if matched_suf is None:
        if "-" not in s:
            return s
        base, matched_suf = s.rsplit("-", 1)
    suf_alts = []
    def _add_suf(x):
        if x and x not in suf_alts:
            suf_alts.append(x)
    _add_suf(matched_suf)
    for cand in sorted(suffixes, key=len, reverse=True):
        if cand == matched_suf:
            continue
        if cand == matched_suf + "-new" or matched_suf == cand + "-new":
            _add_suf(cand)
        elif cand.startswith(matched_suf + "-") or matched_suf.startswith(cand + "-"):
            _add_suf(cand)
    base_alts = [base]
    extra_bases = []
    if base.endswith("_old"):
        extra_bases.append(base[:-4])
    else:
        extra_bases.append(base + "_old")
    if base.endswith("_new"):
        extra_bases.append(base[:-4])
    else:
        extra_bases.append(base + "_new")
    for b in extra_bases:
        if b not in base_alts:
            base_alts.append(b)
    for sa in suf_alts:
        for ba in base_alts:
            cand_name = "%s-%s" % (ba, sa)
            if cand_name in available:
                return cand_name
    return s


def _apply_model_param_aliases(spec, manifest):
    """Resolve legacy mutation/treatment parameter names against a custom model (e.g.
    k1_81-apoptosis -> k1_81_old-apoptosis-new); returns list of [old, new] mappings."""
    if not isinstance(spec, dict) or not manifest:
        return []
    available, suffixes = _model_parameter_info(manifest)
    if not available:
        return []
    mappings = []
    seen = set()

    def _map_name(nm):
        if not isinstance(nm, str):
            return nm
        out = _resolve_model_param_name(nm, available, suffixes)
        if out != nm:
            key = (nm, out)
            if key not in seen:
                seen.add(key)
                mappings.append([nm, out])
        return out

    def _map_pairs(lst):
        if not isinstance(lst, list):
            return lst
        out = []
        for item in lst:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                out.append([_map_name(item[0]), item[1]])
            else:
                out.append(item)
        return out

    if "mutations" in spec:
        spec["mutations"] = _map_pairs(spec.get("mutations"))
    if isinstance(spec.get("treatment"), dict) and "targets" in spec["treatment"]:
        spec["treatment"]["targets"] = _map_pairs(spec["treatment"].get("targets"))
    for cond in spec.get("conditions") or []:
        if not isinstance(cond, dict):
            continue
        if "mutations" in cond:
            cond["mutations"] = _map_pairs(cond.get("mutations"))
        if isinstance(cond.get("treatment"), dict) and "targets" in cond["treatment"]:
            cond["treatment"]["targets"] = _map_pairs(cond["treatment"].get("targets"))
    return mappings


_MODEL_BULK_DEFAULT_KEYS = (
    "step_min", "pre_sim_time_min", "rng_mode", "param_draw_mode",
    "zero_myd88", "max_gens", "initial_conditions", "founder_draws",
)


def _apply_model_bulk_defaults(spec, manifest):
    """Merge a custom/published model's manifest bulk_defaults into a job spec.

    Explicit spec values always win; this supplies paper-model engine options
    (step size, pre-simulation time, founder RNG, initial conditions, etc.)
    without exposing model-specific controls in the generic run builder.
    """
    if not isinstance(spec, dict) or not isinstance(manifest, dict):
        return False
    defaults = manifest.get("bulk_defaults")
    if not isinstance(defaults, dict):
        return False
    changed = False
    for k in _MODEL_BULK_DEFAULT_KEYS:
        if k in defaults and spec.get(k) is None:
            spec[k] = copy.deepcopy(defaults[k])
            changed = True
    return changed


def _ensure_spec_signal_curves(spec, signal_parameters):
    """Make sure every extra signal mapping has an explicit (zero by default) curve in the spec."""
    if not isinstance(spec, dict):
        return
    extra = [str(k).strip() for k in (signal_parameters or {})
             if str(k).strip() and str(k).strip().upper() not in ("TLR", "BCR", "NIK")]
    if not extra:
        return
    zero = [[0.0, 0.0], [100000.0, 0.0]]
    def _ensure(curves):
        if not isinstance(curves, dict):
            return curves
        out = dict(curves)
        for sig in extra:
            if sig not in out:
                out[sig] = {"SS": [list(p) for p in zero], "TC": [list(p) for p in zero]}
        return out
    if isinstance(spec.get("curves"), dict):
        spec["curves"] = _ensure(spec["curves"])
    for cond in spec.get("conditions") or []:
        if isinstance(cond, dict) and isinstance(cond.get("curves"), dict):
            cond["curves"] = _ensure(cond["curves"])


def analyze_sheet(notebook_content, filename=""):
    try:
        nb = json.loads(notebook_content)
    except Exception as e:
        return {"ok": False, "error": f"not a valid notebook JSON: {e}"}
    code_cells = []
    for c in nb.get("cells", []):
        if c.get("cell_type") == "code":
            src = "".join(c.get("source", []))
            code_cells.append(src)
    raw_code = "\n".join(code_cells)
    clean = _julia_strip_comments(raw_code)
    import re as _re

    # module list + linking module
    modules = []
    m = _re.search(r"modulesToInclude\s*=\s*\[([^\]]*)\]", clean)
    if m:
        modules = _re.findall(r'"([^"]+)"', m.group(1))
    if not modules:
        m = _re.search(r"modulesToInclude\s*=\s*\[([^\]]*)\]", raw_code)
        if m:
            modules = _re.findall(r'"([^"]+)"', m.group(1))
    m = _re.search(r'linkingModuleName\s*=\s*"([^"]+)"', clean)
    linking = m.group(1) if m else "linking2023"

    # numeric simulation parameters
    params = {}
    env = {}
    for line in clean.splitlines():
        m = _re.match(r"^\s*(?:global\s+|const\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$", line)
        if m and not line.strip().startswith("if "):
            nm, rhs = m.group(1), m.group(2)
            if nm in ("numCells", "maxTimeTC", "maxGens", "preCV", "divCV", "preSimTime", "delay", "bcrSignalEnd", "startGen", "SaveAllCells"):
                if nm in params:
                    continue
                val = _eval_julia_arith(rhs)
                if val is not None:
                    params[nm] = val
    try:
        max_time = float(params.get("maxTimeTC", 0)) or 8640.0
    except (TypeError, ValueError):
        max_time = 8640.0

    # signal assignments like tlrSignalTC=inputFuncHigh
    signal_vars = {}
    for line in clean.splitlines():
        m = _re.match(r"^\s*([A-Za-z0-9_]+)Signal(SS|TC)\s*=\s*([A-Za-z0-9_]+)\s*$", line)
        if m:
            signal_vars.setdefault(m.group(1).lower(), {})[m.group(2)] = m.group(3)

    # push! arrays (conditions, mutations, signal arrays)
    push_code = _blank_julia_function_blocks(clean)
    push_calls = _extract_push_calls(push_code, lambda nm: nm in ("conditions", "paramsToChange", "modifyAmount") or nm.endswith("Array"))
    arrays = {}
    for nm, expr in push_calls:
        val = _parse_julia_value(expr)
        arrays.setdefault(nm, []).append(val)
    conditions_raw = arrays.get("conditions", [])
    p2c = arrays.get("paramsToChange", [])
    ma = arrays.get("modifyAmount", [])
    signal_array_names = [nm for nm in arrays.keys() if nm.endswith("Array") and nm not in ("paramsToChange", "modifyAmount")]
    func_names_needed = set()
    for kind, d in signal_vars.items():
        for ph, fn in d.items():
            func_names_needed.add(fn)
    for nm in signal_array_names:
        for v in arrays.get(nm, []):
            if isinstance(v, str):
                func_names_needed.add(v)
    # cells likely defining input functions: the cell(s) containing signal assignments, plus any defining referenced functions
    input_cells = []
    for src in code_cells:
        cs = _julia_strip_comments(src)
        has_sig = bool(_re.search(r"Signal(?:SS|TC)\s*=", cs))
        defines_fn = any(_re.search(r"function\s+" + _re.escape(fn) + r"\s*\(", cs) for fn in func_names_needed if fn)
        if has_sig or (defines_fn and len(cs) < 20000):
            input_cells.append(src)
    # de-dup cells preserving order
    seen_cells = set(); input_cells = [x for x in input_cells if not (x in seen_cells or seen_cells.add(x))]
    curves, curve_err = _evaluate_sheet_curves(input_cells, func_names_needed, max_time, {k: v for k, v in params.items() if isinstance(v, (int, float)) and not isinstance(v, bool)})

    def _sig_obj(kind):
        d = signal_vars.get(str(kind).lower(), {})
        out = {}
        for ph in ("SS", "TC"):
            fn = d.get(ph)
            if fn:
                out[ph] = {"function": fn, "points": curves.get(fn)}
        return out

    signals = {}
    all_kinds = set(signal_vars.keys())
    for kind in all_kinds:
        signals[kind] = _sig_obj(kind)

    # conditions with mutations and condition-specific signal arrays
    def _array_kind_phase(nm):
        # e.g. BCRSSArray -> bcr, SS
        low = nm[:-5] if nm.endswith("Array") else nm
        m = _re.match(r"^([A-Za-z0-9]+?)(SS|TC)$", low, _re.I)
        if m:
            return m.group(1).lower(), m.group(2).upper()
        return None, None

    conditions = []
    ncond = kv = len(conditions_raw)
    for i in range(ncond):
        cname = conditions_raw[i]
        if not isinstance(cname, str):
            cname = str(cname)
        muts = []
        if i < len(p2c) and i < len(ma):
            plist = p2c[i] if isinstance(p2c[i], list) else []
            alist = ma[i] if isinstance(ma[i], list) else []
            for a, b in zip(plist, alist):
                if isinstance(a, str) and isinstance(b, (int, float)):
                    muts.append([a, float(b)])
        csig = {}
        for nm in signal_array_names:
            kind, phase = _array_kind_phase(nm)
            if not kind:
                continue
            arr = arrays.get(nm, [])
            if i < len(arr):
                fn = arr[i] if isinstance(arr[i], str) else None
                if fn:
                    csig.setdefault(kind, {})[phase] = {"function": fn, "points": curves.get(fn)}
        conditions.append({"name": cname, "mutations": muts, "signals": csig})

    callbacks = _extract_callbacks_from_code(raw_code)
    td_params = _extract_julia_string_dict(clean, "tdParamDict")
    signal_parameters = dict(_DEFAULT_SIGNAL_PARAMETERS)
    signal_parameters.update({str(k): str(v) for k, v in td_params.items() if str(k).strip() and str(v).strip()})
    analyses = []
    if notebook_analyses_mod is not None:
        try:
            analyses = notebook_analyses_mod.detect_sheet_analyses(nb) or []
        except Exception:
            analyses = []

    # sheet_parameters convenience
    def _minutes_to_h(v):
        try:
            return round(float(v) / 60.0, 4)
        except (TypeError, ValueError):
            return None

    return {
        "ok": True, "filename": filename,
        "modules": modules, "linking": linking, "n_modules": len(modules),
        "parameters": {
            "numCells": params.get("numCells"),
            "maxTimeTC_min": params.get("maxTimeTC"),
            "duration_h": _minutes_to_h(params.get("maxTimeTC")),
            "maxGens": params.get("maxGens"),
            "preCV": params.get("preCV"),
            "divCV": params.get("divCV"),
            "preSimTime_min": params.get("preSimTime"),
            "delay": params.get("delay"),
            "bcrSignalEnd": params.get("bcrSignalEnd"),
        },
        "raw_parameters": params,
        "signals": signals,
        "conditions": conditions,
        "curve_error": curve_err,
        "has_notebook_conditions": len(conditions) > 0,
        "callbacks": callbacks,
        "callback_summary": _callback_summary(callbacks),
        "has_callbacks": bool(callbacks),
        "signal_parameters": signal_parameters,
        "analyses": analyses,
        "analysis_titles": [str(a.get("title") or a.get("type") or "") for a in analyses],
        "analysis_required_species": (notebook_analyses_mod.analysis_required_species(analyses) if (notebook_analyses_mod is not None and analyses) else []),
    }


def _csv_rows(text):
    """Parse CSV text into a list of rows of stripped-ish string fields (BOM/blank lines removed)."""
    txt = str(text or "")
    if txt.startswith("\ufeff"):
        txt = txt[1:]
    rows = []
    try:
        for row in csv.reader(io.StringIO(txt)):
            if any((c or "").strip() for c in row):
                rows.append(row)
    except Exception:
        return None
    return rows


def _csv_text(header, rows):
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(header)
    for r in rows:
        w.writerow(r)
    return buf.getvalue()


def uncombine_model_files(reactions_text, rate_laws_text, parameters_text, modules=None, linking_name="linking2023"):
    """Reverse the sheet's combineModels step: split combined reactions/rateLaws/parameters CSV
    text back into per-module files using the -<module> suffix appended to parameter names
    (linking module parameters use the literal suffix -linking). Returns reconstructed module
    and linking payloads ready for the import/model-creation workflow."""
    p_rows = _csv_rows(parameters_text)
    r_rows = _csv_rows(reactions_text)
    l_rows = _csv_rows(rate_laws_text)
    if p_rows is None or r_rows is None or l_rows is None:
        return {"error": "could not parse one of the combined CSV files"}
    if len(p_rows) < 1 or len(r_rows) < 1 or len(l_rows) < 1:
        return {"error": "combined reactions, rateLaws and parameters files are all required"}

    def col_map(header, names):
        out = {}
        norm = [str(h or "").strip().lstrip("\ufeff") for h in header]
        for key, aliases in names.items():
            found = None
            for i, h in enumerate(norm):
                if h.lower() in [a.lower() for a in aliases]:
                    found = i; break
            if found is None:
                return None
            out[key] = found
        return out

    p_cols = col_map(p_rows[0], {"parameter": ["parameter"], "value": ["value"], "distribute": ["distribute"]})
    r_cols = col_map(r_rows[0], {"substrate": ["substrate"], "products": ["products"],
                                  "kinetic": ["kinetic law", "kineticlaw", "kinetic_law"],
                                  "modifiers": ["modifiers"], "parameters": ["parameters"]})
    l_cols = col_map(l_rows[0], {"name": ["name"], "definition": ["definition"]})
    if not p_cols or not r_cols or not l_cols:
        return {"error": "unexpected combined CSV headers (expected parameter,value,distribute; Substrate,Products,Kinetic Law,Modifiers,Parameters; Name,Definition)"}

    link_name = str(linking_name or "linking2023").strip() or "linking2023"
    mods_in = []
    seen_m = set()
    for m in (modules or []):
        mn = str(m or "").strip()
        if mn and mn not in seen_m and mn != "linking":
            mods_in.append(mn); seen_m.add(mn)

    # parameter rows: (module, unsuffixed_name, value, distribute)
    param_entries = []
    for row in p_rows[1:]:
        if len(row) <= max(p_cols["parameter"], p_cols["value"]):
            continue
        pname = str(row[p_cols["parameter"]]).strip()
        if not pname:
            continue
        val = str(row[p_cols["value"]]).strip()
        dist = str(row[p_cols["distribute"]]).strip() if len(row) > p_cols["distribute"] else ""
        param_entries.append((pname, val, dist))

    # map suffix -> module name (known notebook modules first, then inferred from parameter suffixes)
    suffix_to_module = {}
    for m in mods_in:
        suffix_to_module[m] = m
    suffix_to_module["linking"] = link_name
    if link_name not in suffix_to_module:
        suffix_to_module[link_name] = link_name

    param_names = [p[0] for p in param_entries]
    # helper: map a parameter/suffix token to (module, stripped_name)
    def split_suffix(name, extra_inferred=None):
        cands = dict(suffix_to_module)
        if extra_inferred:
            for k in extra_inferred:
                cands.setdefault(k, extra_inferred[k])
        for suf in sorted(cands.keys(), key=len, reverse=True):
            if suf and name.endswith("-" + suf):
                return cands[suf], name[:-(len(suf) + 1)]
        return None, name

    unresolved = [n for n in param_names if split_suffix(n)[0] is None]
    if unresolved:
        # infer repeated trailing suffixes (longest first) from the combined parameter names
        suffix_counts = {}
        for nm in param_names:
            parts = nm.split("-")
            for k in range(1, len(parts)):
                suf = "-".join(parts[k:])
                if suf:
                    suffix_counts[suf] = suffix_counts.get(suf, 0) + 1
        # candidate suffixes appearing at least twice; prefer longest so NFkB-new beats new
        inferred = {}
        uncovered = set(unresolved)
        for suf in sorted(suffix_counts.keys(), key=lambda x: (-len(x), -suffix_counts[x])):
            if suffix_counts[suf] < 2:
                continue
            matched = [nm for nm in uncovered if nm.endswith("-" + suf)]
            if matched:
                mod = suf if suf != "linking" else link_name
                inferred[suf] = mod
                # assign newly inferred module names to order
                if mod != link_name and mod not in mods_in and mod not in seen_m:
                    mods_in.append(mod); seen_m.add(mod)
                uncovered -= set(matched)
        already_unknown = []
        for nm in unresolved:
            if split_suffix(nm, inferred)[0] is None:
                # last-resort: use final hyphen component as a module suffix
                tail = nm.rsplit("-", 1)[-1] if "-" in nm else "misc"
                inferred.setdefault(tail, tail)
                already_unknown.append(nm)
        # record inferred suffixes in suffix_to_module for later reaction token stripping
        for k, v in inferred.items():
            suffix_to_module.setdefault(k, v)

    def split_token(tok):
        for suf in sorted(suffix_to_module.keys(), key=len, reverse=True):
            if suf and tok.endswith("-" + suf):
                return suffix_to_module[suf], tok[:-(len(suf) + 1)], suf
        return None, tok, None

    warnings = []
    params_by_mod = {}
    param_order = []
    for pname, val, dist in param_entries:
        mod, base = split_suffix(pname)
        if mod is None:
            warnings.append("parameter %s has no recognised module suffix; assigned to %s" % (pname, link_name))
            mod, base = link_name, pname
        if mod not in params_by_mod:
            params_by_mod[mod] = []
            if mod not in mods_in and mod != link_name:
                mods_in.append(mod)
        params_by_mod[mod].append([base, val, dist])

    # reactions: each reaction's Parameters tokens carry module suffixes
    reactions_by_mod = {}
    def add_reaction(mod, row):
        reactions_by_mod.setdefault(mod, []).append(row)

    for row in r_rows[1:]:
        def _cell(key):
            i = r_cols[key]
            return str(row[i]).strip() if len(row) > i else ""
        sub, prod, kin, modif, pars = _cell("substrate"), _cell("products"), _cell("kinetic"), _cell("modifiers"), _cell("parameters")
        toks = [t for t in pars.split() if t]
        stripped_toks = []
        mods_seen = []
        for tok in toks:
            m, base, suf = split_token(tok)
            if m is None:
                stripped_toks.append(tok)
            else:
                stripped_toks.append(base)
                if m not in mods_seen:
                    mods_seen.append(m)
        if not toks:
            mod = link_name  # sheet linking reactions include parameter-less control/remove rows
        elif len(mods_seen) == 1:
            mod = mods_seen[0]
        elif not mods_seen:
            warnings.append("reaction %s -> %s has no recognised parameter suffix; assigned to %s" % (sub, prod, link_name))
            mod = link_name
        else:
            # mixed module parameters in one reaction: keep it with the first module (rare)
            mod = mods_seen[0]
            warnings.append("reaction %s -> %s references parameters from multiple modules (%s)" % (sub, prod, ", ".join(mods_seen)))
        add_reaction(mod, [sub, prod, kin, modif, " ".join(stripped_toks)])
        if mod not in mods_in and mod != link_name:
            mods_in.append(mod)

    # rate laws: combined file is concatenated linking + modules; csv2model uses the last
    # definition for duplicate names. Assign each module the definitions its reactions use.
    rl_names_order = []
    last_defs = {}
    for row in l_rows[1:]:
        if len(row) <= max(l_cols["name"], l_cols["definition"]):
            continue
        nm = str(row[l_cols["name"]]).strip()
        df = str(row[l_cols["definition"]]).strip()
        if not nm:
            continue
        if nm not in last_defs:
            rl_names_order.append(nm)
        last_defs[nm] = df  # later definitions override earlier ones, as in csv2model
    # order of first appearance of each name in combined file
    def rate_laws_for(mod):
        rows = []
        used = []
        seen_u = set()
        for rx in reactions_by_mod.get(mod, []):
            law = rx[2].strip()
            if law and law not in seen_u:
                seen_u.add(law); used.append(law)
        # preserve combined rateLaws order; include only definitions present in combined file
        for nm in rl_names_order:
            if nm in seen_u and nm in last_defs:
                rows.append([nm, last_defs[nm]])
        for nm in used:
            if nm not in last_defs:
                warnings.append("module %s uses kinetic law %r not present in combined rateLaws file" % (mod, nm))
        return rows

    # module ordering: notebook order first, then first appearance order for extra modules
    mod_order = []
    for m in mods_in:
        if m != link_name and m not in mod_order:
            mod_order.append(m)
    # include any modules found only in reactions/parameters
    for m in list(params_by_mod.keys()) + list(reactions_by_mod.keys()):
        if m != link_name and m not in mod_order:
            mod_order.append(m)
    # drop empty modules only if they have neither reactions nor parameters
    mod_order = [m for m in mod_order if params_by_mod.get(m) or reactions_by_mod.get(m)]

    out_mods = []
    for m in mod_order:
        prows = params_by_mod.get(m, [])
        rrows = reactions_by_mod.get(m, [])
        lrows = rate_laws_for(m)
        out_mods.append({
            "name": m,
            "reactions": _csv_text(["Substrate", "Products", "Kinetic Law", "Modifiers", "Parameters"], rrows),
            "rate_laws": _csv_text(["Name", "Definition"], lrows),
            "parameters": _csv_text(["parameter", "value", "distribute"], prows),
            "rows": {"reactions": len(rrows), "rate_laws": len(lrows), "parameters": len(prows)},
        })
    link_prows = params_by_mod.get(link_name, [])
    link_rrows = reactions_by_mod.get(link_name, [])
    link_lrows = rate_laws_for(link_name)
    linking_out = {
        "name": link_name,
        "reactions": _csv_text(["Substrate", "Products", "Kinetic Law", "Modifiers", "Parameters"], link_rrows),
        "rate_laws": _csv_text(["Name", "Definition"], link_lrows),
        "parameters": _csv_text(["parameter", "value", "distribute"], link_prows),
        "rows": {"reactions": len(link_rrows), "rate_laws": len(link_lrows), "parameters": len(link_prows)},
    }
    discovered_sp = _discover_td_signal_parameters(out_mods, linking_out, existing={}, linking_name=link_name)
    return {
        "ok": True,
        "modules": out_mods,
        "linking": linking_out,
        "detected_modules": mod_order,
        "linking_name": link_name,
        "signal_parameters": discovered_sp,
        "warnings": warnings[:20],
    }


def _norm_model_text(txt):
    return "\n".join(line.rstrip() for line in str(txt).replace("\r\n", "\n").replace("\r", "\n").split("\n")).lstrip("\ufeff").strip()


def _model_file_map_from_manifest(manifest):
    """Return normalized content dict {'modules': {mod: {'reactions','rate_laws','parameters'}}, 'linking': {...}, 'modules_order': [...] }"""
    if not manifest:
        return None
    mods = list(manifest.get("modules", []))
    link = manifest.get("linking", "linking2023")
    if manifest.get("predefined"):
        base = os.path.join(JULIA_DIR, "multiscaleModel_TF7_fast", "moduleDefinitionFiles")
    else:
        mid = str(manifest.get("id", ""))
        if not model_id_ok(mid):
            return None
        base = os.path.join(MODELS_DIR, mid)
    out_mods = {}
    for mod in mods:
        d = os.path.join(base, mod)
        files = {}
        for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
            p = os.path.join(d, fn)
            if os.path.isfile(p):
                with open(p, encoding="utf-8-sig", errors="replace") as f:
                    files[key] = _norm_model_text(f.read())
            else:
                files[key] = None
        out_mods[mod] = files
    d = os.path.join(base, link)
    lfiles = {}
    for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
        p = os.path.join(d, fn)
        if os.path.isfile(p):
            with open(p, encoding="utf-8-sig", errors="replace") as f:
                lfiles[key] = _norm_model_text(f.read())
        else:
            lfiles[key] = None
    return {"modules": out_mods, "linking": {"name": link, "files": lfiles}, "modules_order": mods}


def _all_models():
    out = []
    for m in PREDEFINED_MODELS:
        mm = dict(m); mm["id"] = m["id"]; out.append(mm)
    for cm in list_custom_models():
        out.append(cm)
    return out


_PARAM_OVERRIDE_MATCH = {
    "linking2023": {"k1_bclxlExp": 39.0, "k1_mcl1Exp": 39.0, "k5_bclxlExp": 0.3, "k3_x_IRF4": 0.125},
    "linking": {"k3_x_IRF4": 0.125},
    "differentiation": {"k3_x_IRF4": 0.125, "k1_IRF4Deg": 0.0166667, "k3_x_Blimp1": 0.125,
                        "k1_Blimp1Deg": 0.0166667, "k6_e_Blimp1": 0.0166667, "k1_e_pax5": 0.0333333,
                        "k1_Pax5Deg": 0.0166667, "k2_kx_bcl6": 0.125, "k6_kx_Bcl6": 0.125,
                        "k1_Bcl6Deg": 0.0166667, "k2_kx1_AID": 0.00625, "k1_AIDDeg": 0.0016667},
}


def _semantic_csv_rows(txt):
    t = str(txt or "")
    if t.startswith("\ufeff"):
        t = t[1:]
    try:
        rows = [r for r in csv.reader(io.StringIO(t)) if any((c or "").strip() for c in r)]
    except Exception:
        return None
    return rows


def _sem_norm_val(mod, pname, val):
    ov = _PARAM_OVERRIDE_MATCH.get(mod) or {}
    v = ov.get(pname, val)
    try:
        return format(float(str(v).strip()), ".12g")
    except (TypeError, ValueError):
        return str(v or "").strip()


def _sem_model_signature(mod_map):
    """Semantic signature of a module/linking file map so combined-import reconstructions
    (linking override rows removed, rate-law subsets/duplicate-last definitions) match."""
    try:
        modules = mod_map.get("modules") or {}
        order = list(mod_map.get("modules_order") or [])
        link = mod_map.get("linking") or {}
        link_name = str(link.get("name") or "")
        link_files = link.get("files") or {}
    except Exception:
        return None
    if not order:
        return None
    def parse_files(files):
        if not files:
            return None
        pr = _semantic_csv_rows(files.get("parameters"))
        rr = _semantic_csv_rows(files.get("reactions"))
        lr = _semantic_csv_rows(files.get("rate_laws"))
        if pr is None or rr is None or lr is None:
            return None
        return pr, rr, lr
    # parameters
    params = {}
    reactions = {}
    rate_laws_by_mod = {}
    for m in order + [link_name]:
        files = link_files if m == link_name else (modules.get(m) or {})
        parsed = parse_files(files)
        if parsed is None:
            return None
        pr, rr, lr = parsed
        prows = {}
        for row in pr[1:]:
            if len(row) >= 2 and str(row[0]).strip():
                nm = str(row[0]).strip()
                v = str(row[1]).strip()
                if "p[" in v:
                    continue  # combineModels removes p[...] parameter rows from the combined file
                dist = str(row[2]).strip() if len(row) > 2 else ""
                prows[nm] = (_sem_norm_val(m, nm, v), dist)
        params[m] = prows
        rrows = []
        for row in rr[1:]:
            cells = [str(c).strip() for c in (list(row) + [""] * 5)[:5]]
            toks = tuple(sorted(t for t in cells[4].split() if t))
            rrows.append((cells[0], cells[1], cells[2], cells[3], toks))
        reactions[m] = rrows
        lrows = []
        for row in lr[1:]:
            if len(row) >= 2 and str(row[0]).strip():
                lrows.append((str(row[0]).strip(), re.sub(r"\s+", "", str(row[1])).lower()))
        rate_laws_by_mod[m] = lrows
    # linking overrides remove module reaction rows in combineModels
    linking_pairs = set((r[0], r[1]) for r in reactions.get(link_name, []))
    for m in order:
        reactions[m] = sorted([r for r in reactions.get(m, []) if (r[0], r[1]) not in linking_pairs])
    reactions[link_name] = sorted(reactions.get(link_name, []))
    # effective rate laws: concatenated linking then modules; csv2model uses last definition
    eff_rate_laws = {}
    for m in [link_name] + order:
        for nm, df in rate_laws_by_mod.get(m, []):
            eff_rate_laws[nm] = df
    used = set()
    for m in [link_name] + order:
        for r in reactions.get(m, []):
            if r[2]:
                used.add(r[2])
    used_rate_laws = {nm: eff_rate_laws.get(nm) for nm in sorted(used) if eff_rate_laws.get(nm) is not None}
    return {
        "linking_name": link_name,
        "modules": sorted(order),
        "params": params,
        "reactions": reactions,
        "used_rate_laws": used_rate_laws,
    }


def _semantic_files_equal(cand_map, uploaded_map):
    a = _sem_model_signature(cand_map)
    b = _sem_model_signature(uploaded_map)
    if not a or not b:
        return False
    return a == b


def resolve_imported_model(modules_payload, linking_payload, name=None, notebook_content=None, analysis=None, notebook_name="", callbacks=None, signal_parameters=None):
    """Modules payload: [{name, reactions, rate_laws, parameters}], linking: {name, reactions, rate_laws, parameters}.
    Returns {'matched': manifest} | {'needs_name': True} | {'created': manifest} | {'error': msg}."""
    raw_cb = callbacks
    if raw_cb is None and isinstance(analysis, dict):
        raw_cb = analysis.get("callbacks")
    cbks, cbk_err = validate_callbacks(raw_cb)
    if cbk_err:
        return {"error": "callbacks: " + cbk_err}
    req_cb_identity = _callbacks_identity(cbks)
    raw_sp = signal_parameters
    if raw_sp is None and isinstance(analysis, dict):
        raw_sp = analysis.get("signal_parameters")
    sig_params, sig_err = validate_signal_parameters(raw_sp)
    if sig_err:
        return {"error": sig_err}
    req_sig_identity = _signal_parameters_identity(sig_params)
    mods = []
    seen = set()
    for mod in modules_payload or []:
        mn = str(mod.get("name", "")).strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]+", mn or ""):
            return {"error": f"invalid module name: {mn!r}"}
        if mn in seen:
            return {"error": f"duplicate module name: {mn}"}
        seen.add(mn)
        for k in ("reactions", "rate_laws", "parameters"):
            if not isinstance(mod.get(k), str) or not mod.get(k).strip():
                return {"error": f"module {mn}: missing file content for {k}"}
        mods.append({"name": mn, "reactions": mod["reactions"], "rate_laws": mod["rate_laws"], "parameters": mod["parameters"]})
    if not mods:
        return {"error": "at least one module is required"}
    link = linking_payload or {}
    link_name = str(link.get("name", "linking2023") or "linking2023").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]+", link_name):
        return {"error": f"invalid linking module name: {link_name!r}"}
    for k in ("reactions", "rate_laws", "parameters"):
        if not isinstance(link.get(k), str) or not link.get(k).strip():
            return {"error": f"linking module: missing file content for {k}"}
    uploaded = {"modules": {m["name"]: {k: _norm_model_text(m[k]) for k in ("reactions", "rate_laws", "parameters")} for m in mods},
                "linking": {"name": link_name, "files": {k: _norm_model_text(link[k]) for k in ("reactions", "rate_laws", "parameters")}},
                "modules_order": [m["name"] for m in mods]}
    discovered_sp = _discover_td_signal_parameters(mods, link, existing=sig_params, linking_name=link_name)
    if discovered_sp != sig_params:
        sig_params = discovered_sp
        sig_params, sig_err = validate_signal_parameters(sig_params)
        if sig_err:
            return {"error": sig_err}
        req_sig_identity = _signal_parameters_identity(sig_params)
    for cand in _all_models():
        # Model identity includes callbacks: predefined TF7 default has default engine callbacks
        cand_identity = None if cand.get("predefined") else _callbacks_identity(cand.get("callbacks") or {})
        if cand_identity != req_cb_identity:
            continue
        cand_sig_identity = None if cand.get("predefined") else _signal_parameters_identity(cand.get("signal_parameters") or {})
        if cand_sig_identity != req_sig_identity:
            continue
        try:
            cmap = _model_file_map_from_manifest({**cand, "predefined": bool(cand.get("predefined"))})
        except Exception:
            cmap = None
        if not cmap:
            continue
        if set(cmap["modules_order"]) != set(uploaded["modules_order"]):
            continue
        if cmap["linking"]["name"] != uploaded["linking"]["name"]:
            continue
        ok = cmap["linking"]["files"] == uploaded["linking"]["files"]
        if ok:
            for mn in uploaded["modules_order"]:
                if cmap["modules"].get(mn) != uploaded["modules"].get(mn):
                    ok = False; break
        if not ok:
            # semantic fallback (e.g. combined-model files reconstructed by uncombine)
            try:
                if _semantic_files_equal(cmap, uploaded):
                    ok = True
            except Exception:
                ok = False
        if ok:
            matched = {k: cand.get(k) for k in ("id", "name", "modules", "linking", "predefined", "callbacks", "signal_parameters", "sheet_analyses")}
            if isinstance(analysis, dict) and analysis.get("analyses"):
                matched["sheet_analyses"] = analysis.get("analyses")
            return {"matched": matched, "matched_id": cand.get("id"), "sheet_analyses": (analysis.get("analyses") if isinstance(analysis, dict) else None) or []}
    if not name or not str(name).strip():
        return {"needs_name": True}
    name = str(name).strip()
    mid = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "model"
    base_id, suffix = mid, 2
    while os.path.isdir(os.path.join(MODELS_DIR, mid)):
        mid = f"{base_id}-{suffix}"; suffix += 1
    mdir = os.path.join(MODELS_DIR, mid)
    def _write(dname, d):
        md = os.path.join(mdir, dname); os.makedirs(md, exist_ok=True)
        for key, fn in [("reactions", "reactions.csv"), ("rate_laws", "rateLaws.csv"), ("parameters", "parameters.csv")]:
            with open(os.path.join(md, fn), "w") as f:
                f.write(d[key])
    for m in mods:
        _write(m["name"], m)
    _write(link_name, link)
    manifest = {"id": mid, "name": name, "predefined": False, "modules": [m["name"] for m in mods],
                "linking": link_name, "created": time.strftime("%Y-%m-%dT%H:%M:%S")}
    if cbks:
        manifest["callbacks"] = cbks
    if sig_params:
        manifest["signal_parameters"] = sig_params
    if analysis and analysis.get("analyses"):
        manifest["sheet_analyses"] = analysis.get("analyses")
    if analysis:
        summary = {
            "parameters": analysis.get("parameters"),
            "signals": {k: {ph: v.get("function") for ph, v in (d or {}).items()} for k, d in (analysis.get("signals") or {}).items()},
            "conditions": analysis.get("conditions"),
            "callbacks": _callback_summary(cbks or {}),
            "analyses": analysis.get("analysis_titles") or [],
        }
        manifest["sheet_import"] = summary
    if notebook_content:
        try:
            with open(os.path.join(mdir, "source_notebook.ipynb"), "w") as f:
                f.write(notebook_content)
            manifest["source_notebook"] = "source_notebook.ipynb"
        except Exception:
            pass
    _atomic_write_text(os.path.join(mdir, "manifest.json"), json.dumps(manifest, indent=1))
    return {"created": manifest}


def get_model(model_id):
    for m in PREDEFINED_MODELS:
        if m["id"] == model_id:
            return m
    if not model_id_ok(model_id):
        return None
    mp = os.path.join(MODELS_DIR, str(model_id), "manifest.json")
    if os.path.isfile(mp):
        try:
            with open(mp, encoding="utf-8") as f:
                man = json.load(f)
            _manifest_signal_parameters(man, persist=True)
            return man
        except Exception:
            return None
    return None


def stage_custom_model(model_id, jobdir):
    """Copy a custom model's module dirs into jobdir/moduleDefinitionFiles; return (dir, manifest) or (None,None)."""
    if not model_id_ok(model_id):
        return None, None, None
    mdir = os.path.join(MODELS_DIR, str(model_id))
    mp = os.path.join(mdir, "manifest.json")
    if not os.path.isfile(mp):
        return None, None, None
    manifest = json.load(open(mp))
    _manifest_signal_parameters(manifest, persist=True)
    dst = os.path.join(jobdir, "moduleDefinitionFiles")
    os.makedirs(dst, exist_ok=True)
    for mod in list(manifest.get("modules", [])) + [manifest.get("linking", "linking2023")]:
        src = os.path.join(mdir, mod)
        if os.path.isdir(src):
            shutil.copytree(src, os.path.join(dst, mod), dirs_exist_ok=True)
    cbk_path = None
    if manifest.get("callbacks"):
        cbk_path = make_callbacks_file(manifest["callbacks"], os.path.join(jobdir, "custom_callbacks.jl"))
    return dst, manifest, cbk_path


def arrangements():
    out = []
    tdir = os.path.join(JULIA_DIR, "templates")
    if not os.path.isdir(tdir):
        return out
    files = sorted(fn for fn in os.listdir(tdir) if fn.endswith(".csv"))
    files.sort(key=lambda fn: (0 if fn[:-4] == DEFAULT_SPATIAL_PRESET else 1, fn))
    for fn in files:
        name = fn[:-4]
        pts = []
        with open(os.path.join(tdir, fn), newline="") as f:
            for row in csv.DictReader(f):
                pts.append([float(row["x_um"]), float(row["y_um"]), float(row.get("z_um") or 0), row["type"]])
        dim = 3 if ("3d" in name or "organoid" in name) else 2
        meta = ARRANGEMENT_META.get(name, {})
        item = {"name": name, "dim": dim,
                "label": meta.get("label") or name,
                "description": meta.get("description") or f"Template {name} ({len(pts)} cells)",
                "points": pts}
        if meta.get("default"):
            item["default"] = True
        if meta.get("default_z") is not None:
            item["default_z"] = float(meta["default_z"])
        out.append(item)
    return out


def main():
    for d in [RESULTS_DIR, JOBS_DIR, MODELS_DIR, STATIC_DIR]:
        os.makedirs(d, exist_ok=True)
    ensure_builtin_models()
    ensure_builtin_published_results()
    if cohort_mod is not None:
        try:
            cohort_mod.ensure_builtin_cohort_datasets()
            cohort_mod.ensure_builtin_cohort_results()
        except Exception as e:  # noqa: BLE001
            print("Could not materialize built-in reproduced cohorts: %s" % e, flush=True)
    # Requeue any jobs left queued/running by a previous server process.
    requeue_inflight_jobs()
    if (SANDBOX_URL or SANDBOX_WORKERS_RAW or SANDBOX_WORKERS_FILE or SANDBOX_CONFIG_ERROR) and not sandbox_mode_enabled():
        detail = SANDBOX_CONFIG_ERROR or "sandbox client/token configuration is incomplete"
        print("ERROR: sandbox configuration is invalid (%s); refusing local Julia fallback." % detail, flush=True)
        raise SystemExit(2)
    try:
        job_workers = max(1, min(32, int(os.environ.get("BCELLAPP_JOB_WORKERS", "1") or "1")))
    except (TypeError, ValueError):
        job_workers = 1
    for _wi in range(job_workers):
        threading.Thread(target=worker_loop, daemon=True, name="job-worker-%d" % (_wi + 1)).start()
    if not ADMIN_PASSWORD:
        print("NOTE: BCELLAPP_ADMIN_PASSWORD is not set; admin delete endpoints are disabled.", flush=True)
    elif ADMIN_PASSWORD == "bcell-admin":
        print("WARNING: BCELLAPP_ADMIN_PASSWORD is the example value; choose a strong secret for shared deployments.", flush=True)
    if sandbox_mode_enabled():
        print("Julia execution: isolated sandbox workers [%s]; concurrent job workers=%d" % (
            ", ".join("%s=%s" % (w["name"], w["url"]) for w in SANDBOX_WORKERS), job_workers), flush=True)
    else:
        print("Julia execution: local host binary (%s); configure sandbox worker URLs for isolated jobs" % JULIA_BIN, flush=True)
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"B-cell model app on {HOST}:{PORT} (max cores {MAX_CORES}, mem limit {MEM_LIMIT_GB} GiB, "
          f"job disk limit {JOB_DISK_LIMIT_GB} GiB, jobs disk cap {JOBS_DISK_LIMIT_GB} GiB)", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
