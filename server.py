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
import csv
import glob
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(APP_ROOT, "app", "static")
JULIA_DIR = os.path.join(APP_ROOT, "julia")
DATA_DIR = os.path.join(APP_ROOT, "data")
RESULTS_DIR = os.path.join(DATA_DIR, "results")
JOBS_DIR = os.path.join(DATA_DIR, "jobs")
MODELS_DIR = os.path.join(DATA_DIR, "models")
JULIA_BIN = os.environ.get("BCELLAPP_JULIA", "/home/simon/juliaModel_fast/julia-1.13.5/bin/julia")
PORT = int(os.environ.get("BCELLAPP_PORT", "8030"))

CPU = os.cpu_count() or 4
MAX_CORES_HARD = int(os.environ.get("BCELLAPP_MAX_CORES", "16"))
MAX_CORES = max(1, min(MAX_CORES_HARD, CPU - 4 if CPU > 8 else CPU))
MEM_LIMIT_GB = float(os.environ.get("BCELLAPP_MEM_LIMIT_GB", "20"))
JOB_DISK_LIMIT_GB = float(os.environ.get("BCELLAPP_JOB_DISK_GB", "10"))
JOBS_DISK_LIMIT_GB = float(os.environ.get("BCELLAPP_JOBS_DISK_GB", "200"))

import importer as importer_mod  # noqa: E402

ZERO_CURVE = [[0, 0], [100000, 0]]
CURVE_PRESETS = {
    "TLR": {
        "none": {"SS": ZERO_CURVE, "TC": ZERO_CURVE},
        "CpG": {"SS": ZERO_CURVE, "TC": [[0, 1], [4320, 1], [4380, 0], [100000, 0]]},
    },
    "BCR": {
        "none": {"SS": ZERO_CURVE, "TC": ZERO_CURVE},
        "BCR": {"SS": ZERO_CURVE, "TC": [[0, 0.103], [4320, 0.103], [4380, 0], [100000, 0]]},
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
    {"name": "rchop", "start_h": 0, "targets": [["k1_109_IC-apoptosis-new", 3.0], ["k1_111_IC-apoptosis-new", 3.0], ["k1_113_IC-apoptosis-new", 3.0], ["k1_bcl2Exp-linking", 0.5], ["k1_mcl1Exp-linking", 0.5], ["k1_bclxlExp", 0.5]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.008, "div_suppress": 0.7},
    {"name": "rchop_ven", "start_h": 0, "targets": [["k1_109_IC-apoptosis-new", 3.0], ["k1_111_IC-apoptosis-new", 3.0], ["k1_113_IC-apoptosis-new", 3.0], ["k1_bcl2Exp-linking", 0.05], ["k1_mcl1Exp-linking", 0.5], ["k1_bclxlExp", 0.5]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.008, "div_suppress": 0.7},
    {"name": "pola_rchp", "start_h": 0, "targets": [["k1_109_IC-apoptosis-new", 3.0], ["k1_111_IC-apoptosis-new", 3.0], ["k1_113_IC-apoptosis-new", 3.0], ["k1_bcl2Exp-linking", 0.5], ["k1_mcl1Exp-linking", 0.5], ["k1_bclxlExp", 0.5]], "bcr_scale": 1.0, "nik_scale": 1.0, "hazard_h": 0.012, "div_suppress": 0.15},
    {"name": "nikinh", "start_h": 0, "targets": [], "bcr_scale": 1.0, "nik_scale": 0.05, "hazard_h": 0.0, "div_suppress": 0.0},
    {"name": "nikinh_ven", "start_h": 0, "targets": [["k1_bcl2Exp-linking", 0.1]], "bcr_scale": 1.0, "nik_scale": 0.05, "hazard_h": 0.0, "div_suppress": 0.0},
]
BUILTIN_TREATMENTS = {t["name"] for t in TREATMENT_PRESETS}


def clamp_cores(requested):
    try:
        c = int(requested)
    except (TypeError, ValueError):
        c = 8
    return max(1, min(c, MAX_CORES))


def dir_size_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def process_rss_gb(pid):
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return float(line.split()[1]) / 1024 / 1024
    except (OSError, ValueError, IndexError):
        pass
    return None


def slug_ok(s):
    return bool(re.fullmatch(r"[A-Za-z0-9_.-]+", s or ""))


# ---------------------------------------------------------------- frames cache
_frames_cache = {}
_frames_lock = threading.Lock()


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
        return json.load(open(p))
    except Exception:
        return None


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


def build_spatial_config(spec, jobdir, job_id, outdir):
    """Write a spatial.jl config file for this job; return its path."""
    curves = spec.get("curves", {})
    def pts(sig, phase):
        return curves.get(sig, {}).get(phase)
    dim = int(spec.get("arrangement", {}).get("dim", 2)) if spec.get("mode") == "spatial" else 2
    arr = spec.get("arrangement", {})
    cfg = {
        "runname": f"job-{job_id}",
        "outdir": outdir,
        "dim": dim,
        "grid": "cubic" if dim == 3 else "hex",
        "domain_um": 600.0, "pitch_um": 11.0,
        "n_tumour": int(spec.get("n_founders", 200)),
        "duration_h": float(spec.get("duration_h", 72)),
        "dt_min": 60.0, "divCV": float(spec.get("divCV", 0.072)),
        "seed": int(spec.get("seed", 123)), "max_cells": 4000, "max_gens": 25,
        "screen_autonomous": True,
        "tlr_curve": "none", "bcr_curve": "none", "c3d_bcr_boost": 0.0,
    }
    if spec.get("store_all_species"):
        cfg["store_all_species"] = True
    elif spec.get("store_species"):
        cfg["store_species"] = [str(s) for s in spec["store_species"]]
    for sig, sskey, tckey in [("TLR", "tlr_ss_points", "tlr_tc_points"),
                              ("BCR", "bcr_ss_points", "bcr_tc_points"),
                              ("NIK", "nik_ss_points", "nik_tc_points")]:
        if pts(sig, "SS"):
            cfg[sskey] = [[float(t), float(v)] for t, v in pts(sig, "SS")]
        if pts(sig, "TC"):
            cfg[tckey] = [[float(t), float(v)] for t, v in pts(sig, "TC")]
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
        cfg["template_csv"] = tpath
        cfg["archetype"] = "dispersed"
    elif arr.get("preset"):
        tfile = os.path.join(JULIA_DIR, "templates", arr["preset"] + ".csv")
        if os.path.isfile(tfile):
            cfg["template_csv"] = tfile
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


def run_job(job_id):
    status = read_status(job_id)
    if not status:
        return
    spec = status["spec"]
    jobdir, _p = job_paths(job_id)
    outdir = os.path.join(jobdir, "output")
    os.makedirs(outdir, exist_ok=True)
    logpath = os.path.join(jobdir, "job.log")
    cores = status["resources"]["cores"]
    status["status"] = "running"
    status["progress"] = {"stage": "setup", "fraction": None, "eta_seconds": None,
                          "elapsed_seconds": 0, "detail": "starting…"}
    write_status(job_id, status)
    t_start = time.time()
    env = dict(os.environ, JULIA_NUM_THREADS=str(cores))
    _model_id = spec.get("model_id", "tf7-combined")
    _model_manifest = None
    _model_dir = None
    if _model_id and _model_id != "tf7-combined":
        _model_dir, _model_manifest, _cbk_path = stage_custom_model(_model_id, jobdir)
        if _model_manifest:
            env["BCELL_MODEL_MODULES_DIR"] = _model_dir
            env["BCELL_MODEL_MODULES"] = ",".join(_model_manifest.get("modules", []))
            env["BCELL_MODEL_LINKING"] = _model_manifest.get("linking", "linking2023")
        if _cbk_path:
            env["BCELL_CALLBACKS_FILE"] = _cbk_path
            if "switch" in (_model_manifest.get("callbacks") or {}):
                env["SPATIAL_RB_CONTINUOUS"] = "1"  # custom Rb switch needs the continuous-callback path
    if spec.get("mode") == "spatial":
        cfg_path = build_spatial_config(spec, jobdir, job_id, outdir)
        cmd = [JULIA_BIN, f"--project={JULIA_DIR}", os.path.join(JULIA_DIR, "src", "spatial.jl"), cfg_path]
        expected_steps = float(spec.get("duration_h", 72))
    else:
        bulk_cfg = {
            "name": spec.get("name", job_id), "n_founders": int(spec.get("n_founders", 100)),
            "divCV": float(spec.get("divCV", 0.072)), "duration_h": float(spec.get("duration_h", 144)),
            "seed": int(spec.get("seed", 123)), "screen": True, "max_gens": 12,
            "curves": spec.get("curves", {}), "treatment": spec.get("treatment", {}),
        }
        if spec.get("store_all_species"):
            bulk_cfg["store_all_species"] = True
        elif spec.get("store_species"):
            bulk_cfg["store_species"] = [str(s) for s in spec["store_species"]]
        if spec.get("mutations"):
            bulk_cfg["mutations"] = [[str(p), float(m)] for p, m in spec["mutations"]]
        if _model_manifest:
            bulk_cfg["model_modules_dir"] = _model_dir
            bulk_cfg["model_modules"] = list(_model_manifest.get("modules", []))
            bulk_cfg["model_linking"] = _model_manifest.get("linking", "linking2023")
        cfg_path = os.path.join(jobdir, "bulk_config.json")
        with open(cfg_path, "w") as f:
            json.dump(bulk_cfg, f, indent=1)
        cmd = [JULIA_BIN, f"--project={JULIA_DIR}", os.path.join(JULIA_DIR, "tools", "run_bulk.jl"), cfg_path, outdir]
        expected_steps = float(spec.get("duration_h", 144))
    log_tail = ""
    with open(logpath, "w") as logf:
        proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, cwd=JULIA_DIR,
                                env=env, start_new_session=True)
        first_obs = None
        last_disk_check = 0.0
        total_hint = None
        while True:
            rc = proc.poll()
            now = time.time()
            elapsed = int(now - t_start)
            status["progress"]["elapsed_seconds"] = elapsed
            # --- progress from outputs ---
            done_steps = None
            stage = status["progress"]["stage"]
            log_tail = tail_file(logpath)
            if spec.get("mode") == "spatial":
                rundirs = sorted(glob.glob(os.path.join(outdir, f"job-{job_id}_*")))
                summ = None
                for rd in rundirs:
                    sp = os.path.join(rd, "summary.csv")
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
                m = re.findall(r"(?i)step\s+(\d+)\s*/\s*(\d+)", log_tail)
                if m:
                    done_steps = int(m[-1][0]); total_hint = int(m[-1][1]); stage = "running"
                elif "SCREEN" in log_tail:
                    stage = "screening"
                if total_hint:
                    expected_steps = total_hint
            if done_steps is not None and expected_steps:
                frac = min(done_steps / expected_steps, 0.99 if rc is None else 1.0)
                status["progress"]["fraction"] = frac
                if first_obs is None and done_steps > 0:
                    first_obs = (now, done_steps)
                if first_obs and now > first_obs[0] + 5 and done_steps > first_obs[1]:
                    rate = (done_steps - first_obs[1]) / (now - first_obs[0])
                    if rate > 0:
                        status["progress"]["eta_seconds"] = int(max(0, (expected_steps - done_steps) / rate))
                status["progress"]["stage"] = stage
            # --- resources / guardrails ---
            rss = process_rss_gb(proc.pid) if rc is None else None
            if rss is not None:
                status["resources"]["rss_gb"] = round(rss, 3)
            if now - last_disk_check > 15:
                last_disk_check = now
                try:
                    dgb = dir_size_bytes(jobdir) / 1024 ** 3
                    status["resources"]["disk_gb"] = round(dgb, 3)
                    if dgb > JOB_DISK_LIMIT_GB and rc is None:
                        status["error"] = f"disk limit exceeded ({dgb:.1f} GiB > {JOB_DISK_LIMIT_GB} GiB); job terminated"
                        _terminate(proc)
                        rc = proc.wait()
                        break
                except OSError:
                    pass
            if rss is not None and rss > MEM_LIMIT_GB and rc is None:
                status["error"] = f"memory limit exceeded ({rss:.1f} GiB > {MEM_LIMIT_GB} GiB); job terminated"
                _terminate(proc)
                rc = proc.wait()
                break
            write_status(job_id, status)
            if rc is not None:
                break
            time.sleep(5)
    status["progress"]["elapsed_seconds"] = int(time.time() - t_start)
    if status.get("error"):
        status["status"] = "failed"
        status["progress"]["stage"] = "failed"
        status["progress"]["detail"] = status["error"]
        write_status(job_id, status)
        return
    if rc != 0:
        status["status"] = "failed"
        status["progress"]["stage"] = "failed"
        status["progress"]["detail"] = f"process exited with code {rc}"
        status["error"] = status["progress"]["detail"]
        status["log_tail"] = tail_file(logpath, 20000)
        write_status(job_id, status)
        return
    # --- import result ---
    status["progress"]["stage"] = "importing"
    status["progress"]["fraction"] = 1.0
    write_status(job_id, status)
    try:
        slug = f"job-{job_id}"
        meta_extra = {
            "title": spec.get("name") or slug,
            "treatment": (spec.get("treatment") or {}).get("name", "none"),
            "treatment_start_h": float((spec.get("treatment") or {}).get("start_h", 0)),
            "n_founders": int(spec.get("n_founders", 0)) or None,
            "duration_h": float(spec.get("duration_h", 0)) or None,
        }
        if spec.get("mode") == "spatial":
            rundirs = sorted(glob.glob(os.path.join(outdir, f"job-{job_id}_*")),
                             key=os.path.getmtime)
            rd = rundirs[-1] if rundirs else None
            res = importer_mod.import_spatial_run_dir(rd, screened=True, slug_override=slug,
                                                      meta_extra=meta_extra) if rd else None
        else:
            res = importer_mod.import_bulk_outdir(outdir, meta_extra, slug)
        importer_mod.build_index()
        status["result_slug"] = res
        status["status"] = "done"
        status["progress"]["stage"] = "done"
        status["progress"]["detail"] = "complete"
    except Exception as e:  # noqa: BLE001
        status["status"] = "failed"
        status["progress"]["stage"] = "failed"
        status["error"] = f"import failed: {e}"
    status["log_tail"] = tail_file(logpath, 20000)
    status["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    write_status(job_id, status)


def _terminate(proc):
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


def worker_loop():
    while True:
        job_id = job_queue.get()
        try:
            run_job(job_id)
        except Exception as e:  # noqa: BLE001
            st = read_status(job_id)
            if st:
                st["status"] = "failed"
                st["error"] = str(e)
                write_status(job_id, st)
        finally:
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
        n = int(self.headers.get("Content-Length", 0))
        if n > cap:
            raise ValueError("request too large")
        raw = self.rfile.read(n) if n else b"{}"
        return json.loads(raw.decode() or "{}")

    def _err(self, code, msg):
        self._json({"error": msg}, code)

    # -- routes --
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        path = u.path
        try:
            if path == "/" or path == "/index.html":
                p = os.path.join(STATIC_DIR, "index.html")
                return self._send(200, open(p, "rb").read(), "text/html")
            # Assets are linked relative to "/" (index.html sits at the root),
            # so serve them at the root as well as under /static/.
            _asset = path.lstrip("/")
            if _asset and "/" not in _asset:
                _p = os.path.join(STATIC_DIR, _asset)
                if os.path.isfile(_p):
                    _ct = "text/css" if _asset.endswith(".css") else "application/javascript" if _asset.endswith(".js") else "text/html"
                    return self._send(200, open(_p, "rb").read(), _ct)
            if path.startswith("/static/"):
                rel = os.path.basename(urllib.parse.unquote(path[len("/static/"):]))
                p = os.path.join(STATIC_DIR, rel)
                if not os.path.isfile(p):
                    return self._err(404, "not found")
                ctype = "text/css" if rel.endswith(".css") else "application/javascript" if rel.endswith(".js") else "text/html"
                return self._send(200, open(p, "rb").read(), ctype)
            if path == "/api/results":
                idx = os.path.join(RESULTS_DIR, "results_index.json")
                if os.path.isfile(idx):
                    return self._send(200, open(idx, "rb").read())
                return self._json([])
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
                return self._json(meta)
            m = re.match(r"^/api/runs/([^/]+)/series$", path)
            if m:
                slug = m.group(1)
                p = os.path.join(RESULTS_DIR, slug, "series.csv")
                if not slug_ok(slug) or not os.path.isfile(p):
                    return self._err(404, "no series")
                with open(p, newline="") as f:
                    r = list(csv.reader(f))
                def _num(v):
                    if v in ("", None):
                        return None
                    try:
                        x = float(v)
                    except (TypeError, ValueError):
                        return None
                    return None if (x != x or x in (float("inf"), float("-inf"))) else x
                cols, rows = r[0], [[_num(v) for v in row] for row in r[1:]]
                return self._json({"columns": cols, "rows": rows})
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
                return self._send(200, open(p, "rb").read(), "application/octet-stream", filename=name)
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
                if not p.startswith(base) or not os.path.isfile(p):
                    return self._err(404, "file not found")
                data = open(p, "rb").read(2 * 1024 * 1024)
                return self._send(200, data, "text/plain; charset=utf-8")
            if path == "/api/models":
                return self._json({"predefined": PREDEFINED_MODELS, "custom": list_custom_models()})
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
                    mm = re.match(r"^mean_(.+)$", var)
                    sd_name = ("sd_" + mm.group(1)) if mm else None
                    with open(sp, newline="") as f:
                        rdr = csv.reader(f)
                        header = next(rdr, [])
                        if var not in header:
                            errors.append({"slug": slug, "error": f"variable {var} not in series"})
                            continue
                        ti = header.index("time_h") if "time_h" in header else 0
                        vi = header.index(var)
                        si = header.index(sd_name) if (sd_name and sd_name in header) else -1
                        pts_all = []
                        for row in rdr:
                            if len(row) <= max(ti, vi):
                                continue
                            t, v = _num(row[ti]), _num(row[vi])
                            if t is None or v is None:
                                continue
                            sd = _num(row[si]) if (si >= 0 and len(row) > si) else None
                            pts_all.append((t, v, sd))
                    if len(pts_all) > max_points:
                        stride = (len(pts_all) + max_points - 1) // max_points
                        sampled = pts_all[::stride]
                        if sampled[-1] != pts_all[-1]:
                            sampled.append(pts_all[-1])
                    else:
                        sampled = pts_all
                    pts = [[t, v] for t, v, sd in sampled]
                    has_sd = any(sd is not None for t, v, sd in sampled)
                    sd_pts = ([[t, sd] if sd is not None else None for t, v, sd in sampled]
                              if si >= 0 else [])
                    label = meta.get("condition") or meta.get("treatment") or meta.get("title") or slug
                    series_out.append({
                        "slug": slug, "label": label, "condition": meta.get("condition", ""),
                        "treatment": meta.get("treatment", ""), "kind": meta.get("kind", ""),
                        "n_founders": meta.get("n_founders"), "title": meta.get("title", ""),
                        "points": pts, "sd_points": sd_pts, "has_sd": bool(has_sd),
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
                return self._json(list_jobs())
            m = re.match(r"^/api/jobs/([^/]+)$", path)
            if m:
                st = read_status(m.group(1))
                if not st:
                    return self._err(404, "unknown job")
                if st.get("status") == "running":
                    jd, _ = job_paths(m.group(1))
                    st["log_tail"] = tail_file(os.path.join(jd, "job.log"), 20000)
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
                with open(os.path.join(mdir, "manifest.json"), "w") as f:
                    json.dump(manifest, f, indent=1)
                return self._json(manifest)
            if path == "/api/model/upload":
                body = self._read_json()
                fname = os.path.basename(str(body.get("filename", "uploaded.txt")))
                content = str(body.get("content", ""))
                os.makedirs(MODELS_DIR, exist_ok=True)
                p = os.path.join(MODELS_DIR, fname)
                with open(p, "w") as f:
                    f.write(content)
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
                    "mode": body.get("mode", "bulkGuided"), "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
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
                job_queue.put(job_id)
                return self._json({"id": job_id, "status": "queued", "cores": cores})
            return self._err(404, "not found")
        except BrokenPipeError:
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self._err(500, str(e))
            except Exception:
                pass


    def do_DELETE(self):
        u = urllib.parse.urlparse(self.path)
        m = re.match(r"^/api/models/([^/]+)$", u.path)
        if m:
            mid = m.group(1)
            if any(p["id"] == mid for p in PREDEFINED_MODELS):
                return self._err(400, "predefined models cannot be deleted")
            mp = os.path.join(MODELS_DIR, mid, "manifest.json")
            if slug_ok(mid) and os.path.isfile(mp):
                shutil.rmtree(os.path.join(MODELS_DIR, mid))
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
    out = {}
    for role, (fields, _fns) in CALLBACK_ROLES.items():
        if role not in cb or cb.get(role) is None:
            continue
        spec = cb[role]
        if not isinstance(spec, dict):
            return None, f"callbacks.{role} must be an object"
        clean = {}
        for fld in fields:
            v = spec.get(fld)
            if not isinstance(v, str) or not v.strip():
                return None, f"callbacks.{role}.{fld} is required and must be non-empty Julia code"
            if len(v) > 8000:
                return None, f"callbacks.{role}.{fld} is too long (max 8000 chars)"
            low = v.lower()
            if any(b in low for b in _CALLBACK_BANNED):
                return None, f"callbacks.{role}.{fld} contains a disallowed construct"
            clean[fld] = v
        out[role] = clean
    return out, None


def make_callbacks_file(callbacks, path):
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
    if "death" in callbacks:
        s = callbacks["death"]
        lines += ["", "function conditionCPARP(u, t, integrator)", s["condition"], "end",
                  "function affectCPARP!(integrator)", s["affect"], "end"]
    with open(path, "w") as f:
        f.write("\n".join(lines) + "\n")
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
        by_type.setdefault(str(p[3]), []).append((float(p[0]), float(p[1]), float(p[2]) if len(p) > 2 else 0.0))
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
        raw = _field_grid(by_type.get(str(sig["source"]), []), amp, lam_eff, cutoff, xs, ys, float(z))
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


def list_custom_models():
    out = []
    if os.path.isdir(MODELS_DIR):
        for name in sorted(os.listdir(MODELS_DIR)):
            mp = os.path.join(MODELS_DIR, name, "manifest.json")
            if os.path.isfile(mp):
                try:
                    out.append(json.load(open(mp)))
                except Exception:
                    pass
    return out


def get_model(model_id):
    for m in PREDEFINED_MODELS:
        if m["id"] == model_id:
            return m
    mp = os.path.join(MODELS_DIR, str(model_id), "manifest.json")
    if os.path.isfile(mp):
        try:
            return json.load(open(mp))
        except Exception:
            return None
    return None


def stage_custom_model(model_id, jobdir):
    """Copy a custom model's module dirs into jobdir/moduleDefinitionFiles; return (dir, manifest) or (None,None)."""
    mdir = os.path.join(MODELS_DIR, str(model_id))
    mp = os.path.join(mdir, "manifest.json")
    if not os.path.isfile(mp):
        return None, None, None
    manifest = json.load(open(mp))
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
    for fn in sorted(os.listdir(tdir)):
        if not fn.endswith(".csv"):
            continue
        name = fn[:-4]
        pts = []
        with open(os.path.join(tdir, fn), newline="") as f:
            for row in csv.DictReader(f):
                pts.append([float(row["x_um"]), float(row["y_um"]), float(row.get("z_um") or 0), row["type"]])
        dim = 3 if ("3d" in name or "organoid" in name) else 2
        out.append({"name": name, "dim": dim, "description": f"Template {name} ({len(pts)} cells)",
                    "points": pts})
    return out


def main():
    for d in [RESULTS_DIR, JOBS_DIR, MODELS_DIR, STATIC_DIR]:
        os.makedirs(d, exist_ok=True)
    # Requeue any jobs left queued/running by a previous server process.
    for st in list_jobs():
        if st.get("status") in ("queued", "running"):
            st["status"] = "queued"
            write_status(st["id"], st)
            job_queue.put(st["id"])
    threading.Thread(target=worker_loop, daemon=True).start()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"B-cell model app on port {PORT} (max cores {MAX_CORES}, mem limit {MEM_LIMIT_GB} GiB, "
          f"job disk limit {JOB_DISK_LIMIT_GB} GiB, jobs disk cap {JOBS_DISK_LIMIT_GB} GiB)", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
