"""Client, multi-worker pool and process adapter for the isolated Julia spawner."""
from __future__ import annotations

import base64
import json
import math
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

from . import common

DEFAULT_TIMEOUT_S = 4 * 3600
MAX_ENV_KEYS = 64
MAX_ENV_VALUE = 8192
ALLOWED_ENV_EXACT = {"JULIA_NUM_THREADS", "JULIA_DEBUG", "GKSwstype", "OPENMM_CPU_THREADS"}
ALLOWED_ENV_PREFIXES = ("BCELL_", "SPATIAL_")


class SandboxError(RuntimeError):
    def __init__(self, message, status_code=None):
        super().__init__(message)
        self.status_code = status_code


class SandboxUnavailableError(SandboxError):
    """No sandbox worker was available or reachable; safe to retry later."""


def validate_env(env):
    if not isinstance(env, dict):
        return {}
    out = {}
    # Ignore unrelated host environment variables (CI runners often have >64).
    for k, v in env.items():
        ks = str(k)
        vs = str(v)
        if not (ks in ALLOWED_ENV_EXACT or any(ks.startswith(p) for p in ALLOWED_ENV_PREFIXES)):
            continue
        if len(out) >= MAX_ENV_KEYS:
            raise ValueError("too many sandbox environment variables")
        if len(ks) > 128 or len(vs) > MAX_ENV_VALUE or "\x00" in ks or "\x00" in vs:
            raise ValueError("invalid sandbox environment value")
        out[ks] = vs
    return out


def build_job_payload(kind, archive, env=None, timeout_s=0, mem_limit_mb=4096,
                      cpus=2, pids_limit=256, work_mb=4096, output_limit_mb=512,
                      default_timeout_s=DEFAULT_TIMEOUT_S):
    if kind not in ("bulk", "spatial", "curve_eval"):
        raise ValueError("unsupported sandbox job kind: %s" % (kind,))
    return {
        "kind": kind,
        "files_tar_b64": base64.b64encode(archive).decode("ascii"),
        "env": validate_env(env or {}),
        "timeout_s": int(timeout_s or default_timeout_s),
        "mem_limit_mb": int(mem_limit_mb),
        "cpus": float(cpus),
        "pids_limit": int(pids_limit),
        "work_mb": int(work_mb),
        "output_limit_mb": int(output_limit_mb),
    }


class SandboxClient:
    def __init__(self, base_url, token, default_timeout_s=DEFAULT_TIMEOUT_S):
        self.base_url = str(base_url or "").rstrip("/")
        self.token = str(token or "")
        if not self.base_url or not self.token:
            raise ValueError("sandbox spawner URL and token are required")
        self.default_timeout_s = int(default_timeout_s)

    def _request(self, method, path, obj=None, timeout=30):
        url = self.base_url + path
        data = None
        headers = {"Authorization": "Bearer " + self.token}
        if obj is not None:
            data = json.dumps(obj).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                return json.loads(raw.decode("utf-8") or "{}")
        except urllib.error.HTTPError as e:
            try:
                detail = e.read().decode("utf-8", errors="replace")[:2000]
            except Exception:
                detail = ""
            raise SandboxError("sandbox spawner HTTP %s: %s" % (e.code, detail or e.reason), status_code=e.code)
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise SandboxError("sandbox spawner unavailable: %s" % (e,))

    def health(self, timeout=2.0):
        return self._request("GET", "/health", timeout=timeout)

    def submit_payload(self, payload):
        res = self._request("POST", "/v1/jobs", payload, timeout=60)
        if not res.get("id"):
            raise SandboxError("sandbox spawner did not return a job id")
        return res["id"]

    def submit(self, kind, files, env=None, timeout_s=None, mem_limit_mb=4096,
               cpus=2, pids_limit=256, work_mb=4096, output_limit_mb=512):
        archive = common.build_input_archive(files)
        payload = build_job_payload(
            kind, archive, env=env, timeout_s=timeout_s, mem_limit_mb=mem_limit_mb,
            cpus=cpus, pids_limit=pids_limit, work_mb=work_mb,
            output_limit_mb=output_limit_mb, default_timeout_s=self.default_timeout_s,
        )
        return self.submit_payload(payload)

    def status(self, job_id):
        return self._request("GET", "/v1/jobs/" + urllib.parse.quote(str(job_id), safe=""), timeout=10)

    def cancel(self, job_id):
        try:
            return self._request("POST", "/v1/jobs/" + urllib.parse.quote(str(job_id), safe="") + "/cancel", {}, timeout=5)
        except SandboxError:
            return None

    def download_archive(self, job_id, dest_path, timeout=300):
        url = self.base_url + "/v1/jobs/" + urllib.parse.quote(str(job_id), safe="") + "/archive"
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + self.token}, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp, open(dest_path, "wb") as out:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", errors="replace")[:1000]
            except Exception:
                pass
            raise SandboxError("sandbox archive HTTP %s: %s" % (e.code, detail or e.reason), status_code=e.code)
        except (urllib.error.URLError, OSError) as e:
            raise SandboxError("sandbox archive unavailable: %s" % (e,))
        return dest_path


class SandboxPool:
    """Health-aware multi-worker scheduler with load spreading and failover."""

    is_pool = True

    def __init__(self, workers, default_timeout_s=DEFAULT_TIMEOUT_S):
        if not isinstance(workers, list) or not workers:
            raise ValueError("at least one sandbox worker is required")
        seen = set()
        self.workers = []
        for i, raw in enumerate(workers):
            if not isinstance(raw, dict):
                raise ValueError("invalid sandbox worker entry %d" % i)
            name = str(raw.get("name") or ("worker-%d" % (i + 1))).strip()
            url = str(raw.get("url") or "").strip().rstrip("/")
            token = str(raw.get("token") or "").strip()
            if not name or not url or not token:
                raise ValueError("sandbox worker %r needs name, url and token" % (name or i))
            if name in seen:
                raise ValueError("duplicate sandbox worker name: %s" % name)
            seen.add(name)
            self.workers.append({"name": name, "url": url, "token": token})
        self.default_timeout_s = int(default_timeout_s)
        self.clients = {}
        for w in self.workers:
            c = SandboxClient(w["url"], w["token"], default_timeout_s=self.default_timeout_s)
            c.worker_name = w["name"]
            self.clients[w["name"]] = c
        self._lock = threading.RLock()
        self._circuits = {w["name"]: {"failures": 0, "open_until": 0.0, "last_error": ""} for w in self.workers}
        self._pending = {w["name"]: {"jobs": 0, "cpus": 0.0, "mem": 0} for w in self.workers}

    def __len__(self):
        return len(self.workers)

    def _record_failure_locked(self, name, reason):
        c = self._circuits.get(name)
        if c is None:
            return
        c["failures"] = int(c.get("failures") or 0) + 1
        c["last_error"] = str(reason or "")[:300]
        c["open_until"] = time.time() + min(60.0, 2.0 ** min(c["failures"], 5))

    def mark_worker_failed(self, name, reason=""):
        with self._lock:
            self._record_failure_locked(name, reason)

    def _probe(self, name, client):
        try:
            h = client.health(timeout=2.0)
            if not isinstance(h, dict) or h.get("status") != "ok":
                raise SandboxError("worker health returned %r" % (h,))
            return name, h, None
        except Exception as e:  # noqa: BLE001
            return name, None, str(e)

    def _probe_workers(self, exclude):
        now = time.time()
        probe_names = []
        with self._lock:
            for w in self.workers:
                name = w["name"]
                if name in exclude:
                    continue
                c = self._circuits[name]
                if now < float(c.get("open_until") or 0):
                    continue
                probe_names.append(name)
        results = {}
        errors = {}
        if not probe_names:
            return results, errors
        with ThreadPoolExecutor(max_workers=min(8, len(probe_names))) as ex:
            futs = [ex.submit(self._probe, name, self.clients[name]) for name in probe_names]
            for fut in as_completed(futs):
                name, h, err = fut.result()
                if err is None:
                    results[name] = h
                    with self._lock:
                        self._circuits[name]["failures"] = 0
                        self._circuits[name]["last_error"] = ""
                else:
                    errors[name] = err
                    with self._lock:
                        self._record_failure_locked(name, err)
        return results, errors

    def _select_worker(self, cpus, mem_limit_mb, exclude):
        health, errors = self._probe_workers(exclude)
        requested_cpus = float(cpus)
        min_alloc = min(requested_cpus, 1.0)
        with self._lock:
            candidates = []
            for idx, w in enumerate(self.workers):
                name = w["name"]
                if name in exclude and name not in health:
                    continue
                h = health.get(name)
                if not h:
                    continue
                p = self._pending[name]
                active_jobs = int(h.get("active_jobs", 0) or 0) + p["jobs"]
                max_jobs = max(1, int(h.get("max_jobs", 1) or 1))
                if active_jobs >= max_jobs:
                    continue
                if "available_cpus" in h:
                    avail_cpus = float(h.get("available_cpus", 0) or 0) - p["cpus"]
                elif "reserved_cpus" in h and "max_cpus" in h:
                    avail_cpus = float(h["max_cpus"]) - float(h["reserved_cpus"]) - p["cpus"]
                else:
                    avail_cpus = requested_cpus
                if avail_cpus + 1e-9 < min_alloc:
                    continue
                alloc_cpus = min(requested_cpus, max(0.0, avail_cpus))
                if alloc_cpus + 1e-9 < 0.25:
                    continue
                if "available_mem_mb" in h:
                    avail_mem = int(h.get("available_mem_mb", 0) or 0) - p["mem"]
                    if avail_mem < int(mem_limit_mb):
                        continue
                elif "reserved_mem_mb" in h and "max_mem_mb" in h:
                    avail_mem = int(h["max_mem_mb"]) - int(h["reserved_mem_mb"]) - p["mem"]
                    if avail_mem < int(mem_limit_mb):
                        continue
                # Least-loaded fraction first; ties prefer earlier/primary workers.
                score = (active_jobs / float(max_jobs), active_jobs, idx)
                candidates.append((score, w, alloc_cpus))
            if not candidates:
                detail = "; ".join("%s: %s" % (n, e) for n, e in errors.items())
                raise SandboxUnavailableError("no healthy sandbox worker with capacity" + ((" (" + detail + ")") if detail else ""))
            candidates.sort(key=lambda x: x[0])
            _score, chosen, alloc_cpus = candidates[0]
            p = self._pending[chosen["name"]]
            p["jobs"] += 1
            p["cpus"] += float(alloc_cpus)
            p["mem"] += int(mem_limit_mb)
            return chosen, float(alloc_cpus)

    def _release_pending(self, name, cpus, mem_limit_mb):
        with self._lock:
            p = self._pending.get(name)
            if p is not None:
                p["jobs"] = max(0, p["jobs"] - 1)
                p["cpus"] = max(0.0, p["cpus"] - float(cpus))
                p["mem"] = max(0, p["mem"] - int(mem_limit_mb))

    def submit_process(self, kind, files, env=None, timeout_s=None, mem_limit_mb=4096,
                       cpus=2, pids_limit=256, work_mb=4096, output_limit_mb=512,
                       exclude_workers=None):
        archive = common.build_input_archive(files)
        base_payload = build_job_payload(
            kind, archive, env=env, timeout_s=timeout_s, mem_limit_mb=mem_limit_mb,
            cpus=cpus, pids_limit=pids_limit, work_mb=work_mb,
            output_limit_mb=output_limit_mb, default_timeout_s=self.default_timeout_s,
        )
        attempted = set(str(x) for x in (exclude_workers or []))
        errors = []
        fatal = True
        for _ in range(len(self.workers)):
            try:
                w, alloc_cpus = self._select_worker(cpus, mem_limit_mb, attempted)
            except SandboxUnavailableError as e:
                errors.append(str(e))
                fatal = False
                break
            except SandboxError as e:
                errors.append(str(e))
                break
            name = w["name"]
            client = self.clients[name]
            payload = dict(base_payload)
            payload["cpus"] = alloc_cpus
            try:
                jid = client.submit_payload(payload)
            except Exception as e:  # noqa: BLE001
                self._release_pending(name, alloc_cpus, mem_limit_mb)
                self.mark_worker_failed(name, str(e))
                attempted.add(name)
                errors.append("%s: %s" % (name, e))
                code = getattr(e, "status_code", None)
                if code not in (400, 401, 403):
                    fatal = False
                continue
            self._release_pending(name, alloc_cpus, mem_limit_mb)
            return {"client": client, "id": jid, "worker": name,
                    "cpus": alloc_cpus, "requested_cpus": float(cpus)}
        msg = "no sandbox worker could start job" + ((": " + "; ".join(errors)) if errors else "")
        if fatal and errors:
            raise SandboxError(msg)
        raise SandboxUnavailableError(msg)

    def health_all(self):
        health, errors = self._probe_workers(set())
        return {"health": health, "errors": errors}


class SandboxProcess:
    """Popen-like adapter used by the job runner for one isolated container."""

    is_sandbox = True

    def __init__(self, client, kind, files, env, log_file, outdir=None, timeout_s=None,
                 mem_limit_mb=4096, cpus=2, pids_limit=256, work_mb=4096,
                 output_limit_mb=512, want_output=True):
        self._pool = client if getattr(client, "is_pool", False) else None
        self.kind = kind
        self.outdir = outdir
        self.want_output = bool(want_output and outdir)
        self.returncode = None
        self.error = None
        self.pid = 0
        self.rss_gb = None
        self.cpus = float(cpus)
        self.requested_cpus = float(cpus)
        self._started_at = time.time()
        self._last_ok = time.time()
        self._consecutive_errors = 0
        self._timeout_s = int(timeout_s or getattr(client, "default_timeout_s", DEFAULT_TIMEOUT_S))
        self.log_file = log_file
        self._log_prefix = ""
        try:
            log_file.flush()
            name = getattr(log_file, "name", None)
            if name and os.path.isfile(str(name)):
                with open(str(name), encoding="utf-8", errors="replace") as f:
                    self._log_prefix = f.read()
            log_file.seek(0, os.SEEK_END)
        except Exception:
            self._log_prefix = ""
        self._max_output_bytes = int(output_limit_mb) * 1024 * 1024
        self._args = {
            "kind": kind, "files": files, "env": env, "timeout_s": timeout_s,
            "mem_limit_mb": mem_limit_mb, "cpus": cpus, "pids_limit": pids_limit,
            "work_mb": work_mb, "output_limit_mb": output_limit_mb,
        }
        self._attempted_workers = set()
        if self._pool is not None:
            # submit_process raises SandboxUnavailableError when no worker is
            # reachable; the job dispatcher requeues the job for a later try.
            routed = self._pool.submit_process(
                kind, files, env=env, timeout_s=timeout_s, mem_limit_mb=mem_limit_mb,
                cpus=cpus, pids_limit=pids_limit, work_mb=work_mb,
                output_limit_mb=int(output_limit_mb), exclude_workers=self._attempted_workers,
            )
            self.client = routed["client"]
            self.sandbox_id = routed["id"]
            self.worker = routed["worker"]
            self.cpus = float(routed.get("cpus", cpus))
            self.requested_cpus = float(routed.get("requested_cpus", cpus))
            self._attempted_workers.add(self.worker)
        else:
            self.client = client
            self.worker = getattr(client, "worker_name", "default")
            self.sandbox_id = client.submit(
                kind, files, env=env, timeout_s=timeout_s, mem_limit_mb=mem_limit_mb,
                cpus=cpus, pids_limit=pids_limit, work_mb=work_mb,
                output_limit_mb=int(output_limit_mb),
            )

    def _write_log(self, text):
        try:
            self.log_file.seek(0)
            self.log_file.truncate(0)
            self.log_file.write(self._log_prefix)
            self.log_file.write(text or "")
            self.log_file.flush()
        except Exception:
            pass

    def _try_failover(self, reason):
        if self._pool is None:
            return False
        old = self.worker
        try:
            self.client.cancel(self.sandbox_id)
        except Exception:
            pass
        self._pool.mark_worker_failed(old, reason)
        self._attempted_workers.add(old)
        if len(self._attempted_workers) >= len(self._pool):
            return False
        self._log_prefix += "\n[sandbox] worker %s failed (%s); retrying on another worker\n" % (old, reason)
        self._write_log("")
        a = self._args
        try:
            routed = self._pool.submit_process(
                a["kind"], a["files"], env=a["env"], timeout_s=a["timeout_s"],
                mem_limit_mb=a["mem_limit_mb"], cpus=a["cpus"], pids_limit=a["pids_limit"],
                work_mb=a["work_mb"], output_limit_mb=a["output_limit_mb"],
                exclude_workers=set(self._attempted_workers),
            )
        except Exception as e:  # noqa: BLE001
            self.error = "sandbox failover failed: %s" % (e,)
            self._log_prefix += "[sandbox] %s\n" % self.error
            self._write_log("")
            if isinstance(e, SandboxUnavailableError):
                raise SandboxUnavailableError(self.error)
            return False
        self.client = routed["client"]
        self.sandbox_id = routed["id"]
        self.worker = routed["worker"]
        self.cpus = float(routed.get("cpus", self._args.get("cpus", self.cpus)))
        self._attempted_workers.add(self.worker)
        self.rss_gb = None
        self._started_at = time.time()
        self._last_ok = time.time()
        self._consecutive_errors = 0
        self._log_prefix += "[sandbox] retrying on worker %s\n" % self.worker
        self._write_log("")
        return True

    def poll(self):
        if self.returncode is not None:
            return self.returncode
        try:
            st = self.client.status(self.sandbox_id)
            self._consecutive_errors = 0
            self._last_ok = time.time()
        except SandboxError as e:
            lost = getattr(e, "status_code", None) in (404, 410)
            if lost:
                if self._try_failover(str(e)):
                    return None
                if self._pool is not None:
                    raise SandboxUnavailableError(self.error or "sandbox workers unavailable")
                self.error = "sandbox job disappeared: %s" % (e,)
                self._log_prefix += "[sandbox] %s\n" % self.error
                self._write_log("")
                self.returncode = 1
                return self.returncode
            self._consecutive_errors += 1
            stale = (time.time() - self._last_ok) > 15.0
            if self._pool is not None and (self._consecutive_errors >= 2 or stale):
                if self._try_failover(str(e)):
                    return None
                if self._pool is not None:
                    raise SandboxUnavailableError(self.error or "sandbox workers unavailable")
                self.returncode = 1
                return self.returncode
            if time.time() - self._started_at > self._timeout_s + 120:
                self.error = "sandbox spawner unavailable beyond job timeout"
                self._write_log((self._log_prefix or "") + "\n[sandbox] " + self.error + "\n")
                self.returncode = 124
                return self.returncode
            return None
        except Exception as e:  # noqa: BLE001
            self._consecutive_errors += 1
            if self._pool is not None and self._consecutive_errors >= 2:
                if self._try_failover(str(e)):
                    return None
                if self._pool is not None:
                    raise SandboxUnavailableError(self.error or "sandbox workers unavailable")
                self.returncode = 1
                return self.returncode
            return None
        self._write_log(st.get("log") or "")
        if isinstance(st.get("cpus"), (int, float)) and st.get("cpus") > 0:
            self.cpus = float(st["cpus"])
        mem_bytes = st.get("memory_bytes")
        if mem_bytes is not None:
            try:
                mem_val = float(mem_bytes)
                if math.isfinite(mem_val) and mem_val >= 0:
                    self.rss_gb = mem_val / (1024.0 ** 3)
            except (TypeError, ValueError):
                pass
        status = str(st.get("status") or "")
        if status in ("queued", "running"):
            return None
        exit_code = st.get("exit_code")
        if status == "done" and exit_code in (0, None):
            rc = 0
        elif status == "timeout":
            rc = 124
        elif status == "cancelled":
            rc = 137
        else:
            rc = int(exit_code) if isinstance(exit_code, (int, float)) and int(exit_code) != 0 else 1
        if st.get("error"):
            self.error = str(st.get("error"))
            self._write_log((st.get("log") or "") + "\n[sandbox] " + self.error + "\n")
        if rc == 0 and self.want_output:
            tmp_path = os.path.join(self.outdir, ".sandbox-output-%s.tar" % self.sandbox_id)
            try:
                self.client.download_archive(self.sandbox_id, tmp_path)
                try:
                    with open(tmp_path, "rb") as f:
                        raw = f.read()
                    common.extract_tar_bytes(raw, self.outdir, max_bytes=self._max_output_bytes)
                finally:
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass
            except Exception as e:  # noqa: BLE001
                self.error = "sandbox output extraction failed: %s" % (e,)
                self._write_log((st.get("log") or "") + "\n[sandbox] " + self.error + "\n")
                rc = 1
        self.returncode = rc
        return rc

    def wait(self, timeout=None):
        if timeout is None:
            timeout = 120
        deadline = time.time() + timeout
        while self.returncode is None:
            self.poll()
            if self.returncode is not None:
                break
            if time.time() >= deadline:
                raise TimeoutError("sandbox process wait timed out")
            time.sleep(0.25)
        return self.returncode

    def terminate_sandbox(self):
        try:
            self.client.cancel(self.sandbox_id)
        except Exception:
            pass
