#!/usr/bin/env python3
"""Isolated Docker job spawner for bcellModelApp (stdlib only).

The web/API server never gets access to /var/run/docker.sock.  It submits a
job description to this loopback/private service using a bearer token.  The
spawner starts one ephemeral, non-root, no-network container from the fixed
worker image, copies validated inputs into a per-job Docker volume (no host
bind mounts), waits for completion with resource/timeout limits, and returns
sanitized output files.  The host needs Docker Engine and the docker CLI.
"""
from __future__ import annotations

import base64
import hmac
import http.client
import io
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if APP_ROOT not in sys.path:
    sys.path.insert(0, APP_ROOT)

from sandbox import common  # noqa: E402

MANAGED_LABEL_KEY = "bcell.sandbox.managed"
MANAGED_LABEL_VALUE = "1"
MAX_REQUEST_BYTES = 100 * 1024 * 1024
MAX_ENV_KEYS = 64
MAX_ENV_VALUE = 8192
ALLOWED_ENV_EXACT = {"JULIA_NUM_THREADS", "JULIA_DEBUG", "GKSwstype", "OPENMM_CPU_THREADS"}
ALLOWED_ENV_PREFIXES = ("BCELL_", "SPATIAL_")
BASE_ENV = [
    "PATH=/opt/julia/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "HOME=/work",
    "USER=sandbox",
    "LANG=C.UTF-8",
    "JULIA_DEPOT_PATH=/opt/julia:/work/.julia",
    "JULIA_PROJECT=/work/julia",
    "JULIA_PKG_PRECOMPILE_AUTO=0",
    "JULIA_NUM_THREADS=1",
    "GKSwstype=100",
    "OPENMM_CPU_THREADS=1",
    "PYTHONDONTWRITEBYTECODE=1",
]


def _default_total_mem_mb():
    try:
        with open("/proc/meminfo", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return max(512, int(kb * 0.8 / 1024))
    except Exception:
        pass
    return 8192


def _env_int(name, default, lo=0, hi=None):
    try:
        v = int(os.environ.get(name, default))
    except (TypeError, ValueError):
        v = default
    if v < lo:
        v = lo
    if hi is not None and v > hi:
        v = hi
    return v


class SpawnerConfig:
    def __init__(self):
        self.host = os.environ.get("BCELLAPP_SANDBOX_SPAWNER_HOST", "127.0.0.1")
        self.port = _env_int("BCELLAPP_SANDBOX_SPAWNER_PORT", 8788, 1, 65535)
        self.token = os.environ.get("BCELLAPP_SANDBOX_TOKEN", "").strip()
        self.name = os.environ.get("BCELLAPP_SANDBOX_SERVER_NAME", "").strip() or socket.gethostname()
        self.image = os.environ.get("BCELLAPP_SANDBOX_IMAGE", "bcell-julia-worker:1.13.5").strip()
        self.runtime = os.environ.get("BCELLAPP_SANDBOX_RUNTIME", "").strip()
        self.docker_socket = os.environ.get("BCELLAPP_SANDBOX_DOCKER_SOCKET", "/var/run/docker.sock")
        self.docker_cli = os.environ.get("BCELLAPP_SANDBOX_DOCKER_CLI", "docker")
        self.max_jobs = _env_int("BCELLAPP_SANDBOX_MAX_JOBS", 4, 1, 64)
        self.max_timeout_s = _env_int("BCELLAPP_SANDBOX_TIMEOUT_S", 4 * 3600, 30, 24 * 3600)
        self.max_mem_mb = _env_int("BCELLAPP_SANDBOX_MAX_MEM_MB", 20480, 256, 131072)
        self.max_cpus = float(os.environ.get("BCELLAPP_SANDBOX_MAX_CPUS", "16"))
        self.max_work_mb = _env_int("BCELLAPP_SANDBOX_MAX_WORK_MB", 4096, 256, 16384)
        self.max_pids = _env_int("BCELLAPP_SANDBOX_MAX_PIDS", 512, 64, 4096)
        self.max_output_mb = _env_int("BCELLAPP_SANDBOX_MAX_OUTPUT_MB", 512, 1, 4096)
        self.total_cpus = float(os.environ.get("BCELLAPP_SANDBOX_TOTAL_CPUS", str(os.cpu_count() or 4)))
        self.total_cpus = max(0.25, self.total_cpus)
        try:
            self.cpu_reserve = max(0.0, float(os.environ.get("BCELLAPP_SANDBOX_RESERVED_CPUS", "1")))
        except (TypeError, ValueError):
            self.cpu_reserve = 1.0
        self.total_mem_mb = _env_int("BCELLAPP_SANDBOX_TOTAL_MEM_MB", _default_total_mem_mb(), 256, 1048576)
        self.retain_s = _env_int("BCELLAPP_SANDBOX_RETAIN_S", 600, 30, 86400)
        self.cleanup_interval_s = _env_int("BCELLAPP_SANDBOX_CLEANUP_INTERVAL_S", 30, 5, 3600)

    @property
    def usable_cpus(self):
        """CPU capacity available to jobs, leaving the configured reserve for the host."""
        reserve = min(max(0.0, float(self.cpu_reserve or 0.0)), max(0.0, self.total_cpus - 0.25))
        return max(0.25, self.total_cpus - reserve)


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path, timeout=30):
        super().__init__("localhost", timeout=timeout)
        self.socket_path = socket_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self.socket_path)
        self.sock = sock


class DockerEngine:
    def __init__(self, socket_path, docker_cli="docker"):
        self.socket_path = socket_path
        self.docker_cli = docker_cli or "docker"

    def _conn(self, timeout=30):
        return UnixHTTPConnection(self.socket_path, timeout=timeout)

    @staticmethod
    def _error_text(resp, data):
        try:
            j = json.loads(data.decode("utf-8", errors="replace") or "{}")
            return str(j.get("message") or data[:400])
        except Exception:
            return data[:400].decode("utf-8", errors="replace")

    def request_json(self, method, path, obj=None, timeout=30, body=None):
        headers = {"Host": "localhost"}
        raw = None
        if obj is not None:
            raw = json.dumps(obj).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif body is not None:
            raw = body
            headers["Content-Type"] = "application/x-tar"
        conn = self._conn(timeout=timeout)
        try:
            conn.request(method, path, body=raw, headers=headers)
            resp = conn.getresponse()
            data = resp.read()
            if resp.status >= 400:
                raise RuntimeError("Docker %s %s: HTTP %s %s" % (method, path, resp.status, self._error_text(resp, data)))
            if not data:
                return {}
            try:
                return json.loads(data.decode("utf-8"))
            except Exception:
                return {}
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def put_archive(self, container_id, path, data, timeout=60):
        """Inject a validated tar into /work inside the running container.

        Docker's /containers/{id}/archive endpoint refuses copies into a
        read-only rootfs even when the destination is a writable volume.  A
        fixed `docker exec tar` stdin copy writes only to the per-job /work
        volume as the container's non-root user.
        """
        if path.rstrip("/") != "/work":
            raise RuntimeError("unsupported archive destination")
        try:
            proc = subprocess.run(
                [self.docker_cli, "exec", "-i", container_id, "tar", "-xf", "-", "-C", "/work"],
                input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
            )
        except FileNotFoundError:
            raise RuntimeError("docker CLI not found; install docker and set BCELLAPP_SANDBOX_DOCKER_CLI")
        except subprocess.TimeoutExpired:
            raise RuntimeError("docker exec tar timed out")
        if proc.returncode != 0:
            detail = (proc.stderr or b"").decode("utf-8", errors="replace")[-500:]
            raise RuntimeError("docker exec tar failed: %s" % (detail or ("exit %d" % proc.returncode)))
        return {}

    def archive_to_bytes(self, container_id, path, max_bytes, timeout=60):
        q = urllib.parse.urlencode({"path": path})
        url = "/containers/%s/archive?%s" % (urllib.parse.quote(container_id, safe=""), q)
        conn = self._conn(timeout=timeout)
        try:
            conn.request("GET", url, headers={"Host": "localhost"})
            resp = conn.getresponse()
            if resp.status == 404:
                resp.read()
                return None
            if resp.status != 200:
                data = resp.read(2048)
                raise RuntimeError("Docker archive HTTP %s: %s" % (resp.status, self._error_text(resp, data)))
            buf = io.BytesIO()
            total = 0
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("archive exceeds safety limit (%d bytes)" % max_bytes)
                buf.write(chunk)
            return buf.getvalue()
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def logs(self, container_id, max_bytes=2 * 1024 * 1024):
        url = "/containers/%s/logs?stdout=1&stderr=1&timestamps=0" % urllib.parse.quote(container_id, safe="")
        conn = self._conn(timeout=20)
        try:
            conn.request("GET", url, headers={"Host": "localhost"})
            resp = conn.getresponse()
            data = resp.read(max_bytes + 1024)
            if resp.status >= 400:
                return ""
            return demux_docker_logs(data[:max_bytes])
        except Exception:
            return ""
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def inspect(self, container_id):
        return self.request_json("GET", "/containers/%s/json" % urllib.parse.quote(container_id, safe=""), timeout=20)

    def memory_usage_bytes(self, container_id, timeout=5):
        """Return current container memory usage in bytes (cache-adjusted)."""
        try:
            stats = self.request_json(
                "GET", "/containers/%s/stats?%s" % (
                    urllib.parse.quote(container_id, safe=""),
                    urllib.parse.urlencode({"stream": "0", "one-shot": "1"}),
                ), timeout=timeout)
        except Exception:
            return None
        if not isinstance(stats, dict):
            return None
        ms = stats.get("memory_stats")
        if not isinstance(ms, dict):
            return None
        try:
            usage = int(ms.get("usage"))
        except (TypeError, ValueError):
            return None
        if usage < 0:
            return None
        st = ms.get("stats") if isinstance(ms.get("stats"), dict) else {}
        cache = st.get("cache")
        if cache is None:
            cache = st.get("inactive_file")
        try:
            if cache is not None:
                usage -= max(0, int(cache))
        except (TypeError, ValueError):
            pass
        return max(0, usage)

    def kill(self, container_id, signal="SIGKILL"):
        q = urllib.parse.urlencode({"signal": signal})
        try:
            self.request_json("POST", "/containers/%s/kill?%s" % (urllib.parse.quote(container_id, safe=""), q), timeout=15)
        except Exception:
            pass

    def remove(self, container_id):
        q = urllib.parse.urlencode({"force": "1", "v": "1"})
        try:
            self.request_json("DELETE", "/containers/%s?%s" % (urllib.parse.quote(container_id, safe=""), q), timeout=30)
        except Exception:
            pass

    def list_managed(self):
        filters = json.dumps({"label": ["%s=%s" % (MANAGED_LABEL_KEY, MANAGED_LABEL_VALUE)]})
        q = urllib.parse.urlencode({"all": "1", "filters": filters})
        try:
            arr = self.request_json("GET", "/containers/json?" + q, timeout=20)
            return arr if isinstance(arr, list) else []
        except Exception:
            return []

    def create_volume(self, name, labels=None):
        body = {"Name": name, "Labels": dict(labels or {})}
        return self.request_json("POST", "/volumes/create", obj=body, timeout=20)

    def remove_volume(self, name):
        try:
            self.request_json("DELETE", "/volumes/%s?force=1" % urllib.parse.quote(str(name), safe=""), timeout=20)
        except Exception:
            pass

    def list_managed_volumes(self):
        filters = json.dumps({"label": ["%s=%s" % (MANAGED_LABEL_KEY, MANAGED_LABEL_VALUE)]})
        q = urllib.parse.urlencode({"filters": filters})
        try:
            res = self.request_json("GET", "/volumes?" + q, timeout=20)
            vols = res.get("Volumes") if isinstance(res, dict) else None
            return vols if isinstance(vols, list) else []
        except Exception:
            return []

    def disk_usage_kb(self, container_id, timeout=8):
        """Return approximate KiB used under /work (monitor only)."""
        try:
            proc = subprocess.run(
                [self.docker_cli, "exec", container_id, "du", "-sk", "/work"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        except Exception:
            return None
        if proc.returncode != 0:
            return None
        try:
            return int(proc.stdout.decode("utf-8", errors="replace").split()[0])
        except Exception:
            return None

    def image_exists(self, image):
        try:
            self.request_json("GET", "/images/%s/json" % urllib.parse.quote(image, safe=""), timeout=20)
            return True
        except Exception:
            return False

    def image_info(self, image):
        try:
            info = self.request_json("GET", "/images/%s/json" % urllib.parse.quote(image, safe=""), timeout=20)
            labels = ((info.get("Config") or {}).get("Labels") or {}) if isinstance(info, dict) else {}
            return {
                "image_id": str(info.get("Id") or "")[:19],
                "image_revision": str(labels.get("org.opencontainers.image.revision") or "unknown"),
            }
        except Exception:
            return {"image_id": "unknown", "image_revision": "unknown"}


def demux_docker_logs(data):
    """Decode Docker's 8-byte multiplexed log frames (falls back to plain text)."""
    if not data:
        return ""
    out = bytearray()
    i = 0
    framed = True
    while i + 8 <= len(data):
        stream = data[i]
        size = int.from_bytes(data[i + 4:i + 8], "big")
        if stream not in (0, 1, 2) or size > 8 * 1024 * 1024 or i + 8 + size > len(data):
            framed = False
            break
        out.extend(data[i + 8:i + 8 + size])
        i += 8 + size
    if not framed or i != len(data):
        return data.decode("utf-8", errors="replace")
    return out.decode("utf-8", errors="replace")


def validate_env(env):
    if env is None:
        return {}
    if not isinstance(env, dict):
        raise ValueError("env must be an object")
    out = {}
    # Ignore unrelated host environment variables (CI runners often have >64).
    for k, v in env.items():
        ks = str(k)
        vs = str(v)
        if not (ks in ALLOWED_ENV_EXACT or any(ks.startswith(p) for p in ALLOWED_ENV_PREFIXES)):
            continue
        if len(out) >= MAX_ENV_KEYS:
            raise ValueError("too many environment variables")
        if len(ks) > 128 or len(vs) > MAX_ENV_VALUE or "\x00" in ks or "\x00" in vs:
            raise ValueError("invalid environment variable")
        out[ks] = vs
    return out


def _env_list(env):
    out = list(BASE_ENV)
    merged = {}
    for item in out:
        if "=" in item:
            k, v = item.split("=", 1)
            merged[k] = v
    merged.update(env)
    return [f"{k}={v}" for k, v in merged.items()]


class JobManager:
    def __init__(self, config, docker_engine):
        self.config = config
        self.docker = docker_engine
        self.lock = threading.RLock()
        self.jobs = {}
        self._monitor_events = {}
        self._stop = threading.Event()
        self._cleanup_thread = threading.Thread(target=self._cleanup_loop, daemon=True)
        self._cleanup_thread.start()
        self.cleanup_orphans()

    def cleanup_orphans(self):
        for c in self.docker.list_managed():
            cid = c.get("Id")
            if cid:
                self.docker.remove(cid)
        try:
            for v in self.docker.list_managed_volumes():
                name = v.get("Name") if isinstance(v, dict) else None
                if name:
                    self.docker.remove_volume(name)
        except Exception:
            pass

    def _active_count_locked(self):
        return sum(1 for j in self.jobs.values() if j.get("status") in ("queued", "running"))

    def _active_resources_locked(self):
        active = [j for j in self.jobs.values() if j.get("status") in ("queued", "running")]
        return len(active), sum(float(j.get("cpus") or 0) for j in active), sum(int(j.get("mem_mb") or 0) for j in active)

    def _remove_container_locked(self, job):
        cid = job.get("container_id")
        if cid and not job.get("container_removed"):
            job["container_removed"] = True
            try:
                self.docker.remove(cid)
            except Exception:
                pass
        vol = job.get("volume_name")
        if vol and not job.get("volume_removed"):
            job["volume_removed"] = True
            try:
                self.docker.remove_volume(vol)
            except Exception:
                pass
        ev = self._monitor_events.pop(job.get("id"), None)
        if ev is not None:
            ev.set()

    def _build_create_body(self, job_id, kind, env, timeout_s, mem_mb, cpus, pids, work_mb, volume_name):
        work_mb = max(256, min(int(work_mb), self.config.max_work_mb))
        host_config = {
            "NetworkMode": "none",
            "ReadonlyRootfs": True,
            "CapDrop": ["ALL"],
            "CapAdd": [],
            "SecurityOpt": ["no-new-privileges:true"],
            "Privileged": False,
            "PidsLimit": int(pids),
            "Memory": int(mem_mb) * 1024 * 1024,
            "MemorySwap": int(mem_mb) * 1024 * 1024,
            "NanoCpus": int(float(cpus) * 1_000_000_000),
            "Tmpfs": {"/tmp": "rw,nosuid,nodev,size=256m,mode=1777"},
            "Mounts": [{"Type": "volume", "Source": volume_name, "Target": "/work"}],
            "AutoRemove": False,
            "LogConfig": {"Type": "json-file", "Config": {"max-size": "1m", "max-file": "1"}},
            "Ulimits": [{"Name": "nofile", "Soft": 1024, "Hard": 1024}],
            "ShmSize": 64 * 1024 * 1024,
            "IpcMode": "private",
        }
        if self.config.runtime:
            host_config["Runtime"] = self.config.runtime
        full_env = _env_list(env)
        full_env.append("BCELL_JOB_KIND=" + kind)
        return {
            "Image": self.config.image,
            "Cmd": ["/opt/bcell/bin/run-job"],
            "WorkingDir": "/opt/bcell/julia",
            "User": "%d:%d" % (common.UID, common.GID),
            "Env": full_env,
            "AttachStdout": False,
            "AttachStderr": False,
            "Tty": False,
            "OpenStdin": False,
            "NetworkDisabled": True,
            "HostConfig": host_config,
            "Labels": {
                MANAGED_LABEL_KEY: MANAGED_LABEL_VALUE,
                "bcell.sandbox.job_id": job_id,
                "bcell.sandbox.kind": kind,
            },
        }

    def _init_volume(self, job_id, volume_name):
        name = "bcell-sandbox-init-" + job_id
        body = {
            "Image": self.config.image,
            "Cmd": ["chmod", "1777", "/work"],
            "WorkingDir": "/",
            "User": "0:0",
            "NetworkDisabled": True,
            "HostConfig": {
                "NetworkMode": "none",
                "ReadonlyRootfs": True,
                "CapDrop": ["ALL"],
                "CapAdd": ["FOWNER"],
                "SecurityOpt": ["no-new-privileges:true"],
                "Privileged": False,
                "PidsLimit": 32,
                "Memory": 64 * 1024 * 1024,
                "MemorySwap": 64 * 1024 * 1024,
                "NanoCpus": 250_000_000,
                "Mounts": [{"Type": "volume", "Source": volume_name, "Target": "/work"}],
                "AutoRemove": False,
                "LogConfig": {"Type": "json-file", "Config": {"max-size": "64k", "max-file": "1"}},
            },
            "Labels": {MANAGED_LABEL_KEY: MANAGED_LABEL_VALUE, "bcell.sandbox.job_id": job_id},
        }
        cid = None
        try:
            created = self.docker.request_json("POST", "/containers/create?" + urllib.parse.urlencode({"name": name}), obj=body, timeout=30)
            cid = created.get("Id")
            if not cid:
                raise RuntimeError("volume init container creation failed")
            self.docker.request_json("POST", "/containers/%s/start" % urllib.parse.quote(cid, safe=""), timeout=20)
            deadline = time.time() + 10
            while time.time() < deadline:
                info = self.docker.inspect(cid)
                st = info.get("State") or {}
                if not st.get("Running"):
                    if int(st.get("ExitCode") or 0) != 0:
                        raise RuntimeError("could not initialize job volume permissions: %s" % self.docker.logs(cid, 4096))
                    return
                time.sleep(0.05)
            raise RuntimeError("volume init container timed out")
        finally:
            if cid:
                self.docker.remove(cid)

    def _watch_volume(self, job_id, stop_event):
        while not stop_event.wait(1.0):
            with self.lock:
                job = self.jobs.get(job_id)
                if not job or job.get("status") not in ("queued", "running"):
                    return
                cid = job.get("container_id")
                limit_kb = int(job.get("work_mb") or 2048) * 1024
                work_mb = job.get("work_mb")
            if not cid:
                continue
            kb = self.docker.disk_usage_kb(cid)
            if kb is not None and work_mb and kb > limit_kb:
                with self.lock:
                    cur = self.jobs.get(job_id)
                    if cur and cur.get("status") == "running":
                        cur["error"] = "work volume limit exceeded (%d MiB > %d MiB)" % (kb // 1024, int(work_mb))
                        self.docker.kill(cid)
                        self._finalize(cur, "failed", 137, cur["error"])
                return

    def submit(self, body):
        if not isinstance(body, dict):
            raise ValueError("job body must be an object")
        kind = str(body.get("kind") or "")
        if kind not in ("bulk", "spatial", "curve_eval"):
            raise ValueError("unsupported job kind")
        b64 = body.get("files_tar_b64")
        if not isinstance(b64, str) or not b64:
            raise ValueError("files_tar_b64 is required")
        try:
            raw_tar = base64.b64decode(b64, validate=True)
        except Exception:
            raise ValueError("invalid files_tar_b64")
        files = common.validate_input_archive(raw_tar, max_bytes=common.MAX_INPUT_BYTES, max_files=common.MAX_INPUT_FILES)
        if ".bcell_ready" in files:
            raise ValueError("reserved input path")
        env = validate_env(body.get("env") or {})
        timeout_s = int(float(body.get("timeout_s") or self.config.max_timeout_s))
        timeout_s = max(1, min(timeout_s, self.config.max_timeout_s))
        mem_mb = int(float(body.get("mem_limit_mb") or 4096))
        mem_mb = max(128, min(mem_mb, self.config.max_mem_mb))
        cpus_req = float(body.get("cpus") or 2)
        cpus_req = max(0.25, min(cpus_req, self.config.max_cpus))
        pids = int(float(body.get("pids_limit") or 256))
        pids = max(32, min(pids, self.config.max_pids))
        work_mb = int(float(body.get("work_mb") or 2048))
        work_mb = max(256, min(work_mb, self.config.max_work_mb))
        output_mb = int(float(body.get("output_limit_mb") or self.config.max_output_mb))
        output_mb = max(1, min(output_mb, self.config.max_output_mb))

        job_id = secrets.token_urlsafe(12)
        volume_name = "bcell-vol-" + job_id
        with self.lock:
            active_n, used_cpus, used_mem = self._active_resources_locked()
            usable_cpus = self.config.usable_cpus
            avail_cpus = max(0.0, usable_cpus - used_cpus)
            if (active_n >= self.config.max_jobs
                    or avail_cpus < 0.25 - 1e-9
                    or used_mem + mem_mb > self.config.total_mem_mb):
                raise RuntimeError(
                    "sandbox capacity reached (jobs %d/%d, cpus %.1f/%.1f, mem %d/%d MB)" % (
                        active_n, self.config.max_jobs, used_cpus, usable_cpus,
                        used_mem + mem_mb, self.config.total_mem_mb))
            cpus = max(0.25, min(cpus_req, avail_cpus))
            job = {
                "id": job_id, "kind": kind, "status": "queued", "volume_name": volume_name,
                "created": time.time(), "deadline": time.monotonic() + timeout_s,
                "timeout_s": timeout_s, "mem_mb": mem_mb, "cpus": cpus,
                "requested_cpus": cpus_req,
                "pids": pids, "work_mb": work_mb, "output_mb": output_mb,
                "log": "", "exit_code": None, "error": None,
                "memory_bytes": None,
                "container_id": None, "container_removed": False,
                "archive_fetched": False, "archive_preparing": False,
                "finished": None,
            }
            self.jobs[job_id] = job
        # If fewer cores were allocated than requested, cap Julia threads to the
        # actual container CPU allocation so jobs on small/busy workers do not
        # oversubscribe the host.
        env_for_job = dict(env)
        try:
            req_threads = int(float(env_for_job.get("JULIA_NUM_THREADS", "1")))
        except (TypeError, ValueError):
            req_threads = 1
        max_threads = max(1, int(cpus + 1e-9))
        if req_threads > max_threads:
            env_for_job["JULIA_NUM_THREADS"] = str(max_threads)
        try:
            self.docker.create_volume(volume_name, {
                MANAGED_LABEL_KEY: MANAGED_LABEL_VALUE,
                "bcell.sandbox.job_id": job_id,
            })
            self._init_volume(job_id, volume_name)
            name = "bcell-sandbox-" + job_id
            create = self._build_create_body(job_id, kind, env_for_job, timeout_s, mem_mb, cpus, pids, work_mb, volume_name)
            created = self.docker.request_json(
                "POST", "/containers/create?" + urllib.parse.urlencode({"name": name}),
                obj=create, timeout=60)
            cid = created.get("Id")
            if not cid:
                raise RuntimeError("Docker did not return a container id")
            with self.lock:
                job["container_id"] = cid
            self.docker.request_json("POST", "/containers/%s/start" % urllib.parse.quote(cid, safe=""), timeout=30)
            # The entrypoint waits for /work/.bcell_ready; put inputs first, marker last.
            self.docker.put_archive(cid, "/work", raw_tar, timeout=60)
            ready = common.build_input_archive({".bcell_ready": b"1"})
            self.docker.put_archive(cid, "/work", ready, timeout=30)
            ev = threading.Event()
            with self.lock:
                job["status"] = "running"
                self._monitor_events[job_id] = ev
            threading.Thread(target=self._watch_volume, args=(job_id, ev), daemon=True).start()
            return job_id
        except Exception as e:  # noqa: BLE001
            with self.lock:
                job = self.jobs.get(job_id)
                if job:
                    job["status"] = "failed"
                    job["error"] = "could not start sandbox: %s" % (e,)
                    job["finished"] = time.time()
                    self._remove_container_locked(job)
            raise RuntimeError("could not start sandbox: %s" % (e,))

    def _finalize(self, job, status, exit_code, error=None):
        job["status"] = status
        job["exit_code"] = exit_code
        job["error"] = error
        job["finished"] = time.time()
        cid = job.get("container_id")
        if cid and not job.get("container_removed"):
            job["log"] = self.docker.logs(cid)
        if job.get("kind") == "curve_eval" or status != "done":
            # No output archive is needed for curve evaluation or failed jobs.
            self._remove_container_locked(job)

    def status(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return None
            snapshot = dict(job)
        cid = snapshot.get("container_id")
        status = snapshot.get("status")
        if status in ("queued", "running") and cid:
            now = time.monotonic()
            if status == "running" and now > snapshot.get("deadline", now + 1):
                self.docker.kill(cid)
                with self.lock:
                    cur = self.jobs.get(job_id)
                    if cur and cur["status"] == "running":
                        self._finalize(cur, "timeout", 124, "sandbox timeout exceeded")
                with self.lock:
                    return dict(self.jobs[job_id])
            try:
                info = self.docker.inspect(cid)
                st = info.get("State") or {}
                if st.get("Running"):
                    log = self.docker.logs(cid)
                    mem_bytes = self.docker.memory_usage_bytes(cid)
                    with self.lock:
                        cur = self.jobs.get(job_id)
                        if cur and cur["status"] == "running":
                            cur["log"] = log
                            if mem_bytes is not None:
                                cur["memory_bytes"] = int(mem_bytes)
                    with self.lock:
                        return dict(self.jobs.get(job_id))
                exit_code = st.get("ExitCode")
                if exit_code is None:
                    exit_code = 1
                with self.lock:
                    cur = self.jobs.get(job_id)
                    if cur and cur["status"] in ("queued", "running"):
                        oom = bool(st.get("OOMKilled"))
                        err = cur.get("error") or ("sandbox OOM-killed" if oom else None)
                        final_status = "done" if int(exit_code) == 0 and not oom and not err else "failed"
                        self._finalize(cur, final_status, int(exit_code) if not oom else 137, err)
                    return dict(self.jobs.get(job_id))
            except Exception as e:  # noqa: BLE001
                with self.lock:
                    cur = self.jobs.get(job_id)
                    if cur and cur["status"] in ("queued", "running"):
                        self._finalize(cur, "failed", 1, "container inspect failed: %s" % (e,))
                    return dict(self.jobs.get(job_id)) if cur else None
        with self.lock:
            return dict(self.jobs.get(job_id)) if job_id in self.jobs else None

    def cancel(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return None
            if job["status"] in ("queued", "running"):
                cid = job.get("container_id")
                if cid:
                    self.docker.kill(cid)
                self._finalize(job, "cancelled", 137, "cancelled by server")
            return dict(job)

    def get_archive(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return 404, None, "unknown sandbox job"
            snapshot = dict(job)
        if snapshot.get("status") != "done":
            return 409, None, "sandbox job did not complete successfully"
        if snapshot.get("archive_fetched"):
            return 410, None, "output archive already fetched"
        cid = snapshot.get("container_id")
        if not cid:
            return 404, None, "sandbox container is gone"
        max_raw = int(snapshot.get("output_mb") or self.config.max_output_mb) * 1024 * 1024
        # Allow tar headers/padding around file payload, but keep a firm bound.
        raw_limit = max_raw + 16 * 1024 * 1024
        try:
            raw = self.docker.archive_to_bytes(cid, "/work/output", max_bytes=raw_limit, timeout=120)
        except Exception as e:  # noqa: BLE001
            with self.lock:
                cur = self.jobs.get(job_id)
                if cur:
                    cur["error"] = "archive export failed: %s" % (e,)
                    self._finalize(cur, "failed", 1, cur["error"])
            return 500, None, "archive export failed: %s" % (e,)
        if raw is None:
            with self.lock:
                cur = self.jobs.get(job_id)
                if cur:
                    cur["error"] = "output directory missing"
                    self._finalize(cur, "failed", 1, cur["error"])
            return 404, None, "output directory missing"
        try:
            clean = common.sanitize_output_tar(raw, max_bytes=max_raw, max_files=common.MAX_OUTPUT_FILES, prefix="output")
        except Exception as e:  # noqa: BLE001
            with self.lock:
                cur = self.jobs.get(job_id)
                if cur:
                    cur["error"] = "invalid output archive: %s" % (e,)
                    self._finalize(cur, "failed", 1, cur["error"])
            return 500, None, "invalid output archive: %s" % (e,)
        with self.lock:
            cur = self.jobs.get(job_id)
            if cur:
                cur["archive_fetched"] = True
                self._remove_container_locked(cur)
        return 200, clean, None

    def health(self):
        info = self.docker.image_info(self.config.image)
        with self.lock:
            active, used_cpus, used_mem = self._active_resources_locked()
            return {
                "status": "ok",
                "server_name": self.config.name,
                "active_jobs": active,
                "max_jobs": self.config.max_jobs,
                "available_slots": max(0, self.config.max_jobs - active),
                "reserved_cpus": round(used_cpus, 2),
                "max_cpus": round(self.config.usable_cpus, 2),
                "available_cpus": round(max(0.0, self.config.usable_cpus - used_cpus), 2),
                "host_cpus": round(self.config.total_cpus, 2),
                "host_reserved_cpus": round(self.config.total_cpus - self.config.usable_cpus, 2),
                "reserved_mem_mb": used_mem,
                "max_mem_mb": self.config.total_mem_mb,
                "available_mem_mb": max(0, self.config.total_mem_mb - used_mem),
                "image": self.config.image,
                "image_id": info.get("image_id", "unknown"),
                "image_revision": info.get("image_revision", "unknown"),
                "runtime": self.config.runtime or "runc",
            }

    def _cleanup_loop(self):
        while not self._stop.wait(self.config.cleanup_interval_s):
            try:
                now = time.time()
                with self.lock:
                    ids = list(self.jobs)
                for jid in ids:
                    with self.lock:
                        job = self.jobs.get(jid)
                        if not job:
                            continue
                        final = job.get("status") in ("done", "failed", "cancelled", "timeout")
                        finished = job.get("finished") or job.get("created")
                        expired = final and (now - float(finished or now)) > self.config.retain_s
                        # Completed jobs awaiting archive keep their container briefly.
                        if expired:
                            self._remove_container_locked(job)
                            self.jobs.pop(jid, None)
                    # Running jobs past deadline are enforced on status polling; also enforce here.
                    if not final and time.monotonic() > (job.get("deadline") or 0) and job.get("status") == "running":
                        self.status(jid)
            except Exception:
                pass

    def shutdown(self):
        self._stop.set()


class Handler(BaseHTTPRequestHandler):
    server_version = "bcell-sandbox-spawner/1"

    def log_message(self, fmt, *args):
        # Keep request logs but never print authorization headers or bodies.
        sys.stderr.write("sandbox-spawner %s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), fmt % args))

    def _auth_ok(self):
        auth = self.headers.get("Authorization", "")
        expected = "Bearer " + self.server.config.token
        return bool(self.server.config.token) and hmac.compare_digest(auth, expected)

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def _send_bytes(self, code, data, ctype="application/x-tar"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except BrokenPipeError:
            pass

    def _read_json(self):
        try:
            n = int(self.headers.get("Content-Length", "0") or "0")
        except (TypeError, ValueError):
            raise ValueError("invalid Content-Length")
        if n < 0 or n > MAX_REQUEST_BYTES:
            raise ValueError("request body too large")
        raw = self.rfile.read(n) if n else b"{}"
        try:
            return json.loads(raw.decode("utf-8") or "{}")
        except Exception as e:
            raise ValueError("invalid JSON body: %s" % e)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        path = u.path
        if path == "/health":
            return self._send_json(200, self.server.manager.health())
        if not self._auth_ok():
            return self._send_json(401, {"error": "unauthorized"})
        m = re.match(r"^/v1/jobs/([A-Za-z0-9_-]+)$", path)
        if m:
            st = self.server.manager.status(m.group(1))
            if not st:
                return self._send_json(404, {"error": "unknown job"})
            return self._send_json(200, st)
        m = re.match(r"^/v1/jobs/([A-Za-z0-9_-]+)/archive$", path)
        if m:
            code, data, err = self.server.manager.get_archive(m.group(1))
            if code != 200:
                return self._send_json(code, {"error": err})
            return self._send_bytes(200, data, "application/x-tar")
        return self._send_json(404, {"error": "not found"})

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        path = u.path
        if path == "/v1/jobs":
            if not self._auth_ok():
                return self._send_json(401, {"error": "unauthorized"})
            try:
                body = self._read_json()
                job_id = self.server.manager.submit(body)
                return self._send_json(201, {"id": job_id, "status": "running"})
            except ValueError as e:
                return self._send_json(400, {"error": str(e)})
            except RuntimeError as e:
                msg = str(e)
                code = 429 if "capacity" in msg else 500
                return self._send_json(code, {"error": msg})
            except Exception as e:  # noqa: BLE001
                return self._send_json(500, {"error": str(e)})
        m = re.match(r"^/v1/jobs/([A-Za-z0-9_-]+)/cancel$", path)
        if m:
            if not self._auth_ok():
                return self._send_json(401, {"error": "unauthorized"})
            st = self.server.manager.cancel(m.group(1))
            if not st:
                return self._send_json(404, {"error": "unknown job"})
            return self._send_json(200, st)
        return self._send_json(404, {"error": "not found"})


def main():
    cfg = SpawnerConfig()
    if not cfg.token:
        sys.stderr.write("ERROR: BCELLAPP_SANDBOX_TOKEN must be set to a strong secret.\n")
        return 2
    if not shutil.which(cfg.docker_cli) and not os.path.isfile(cfg.docker_cli):
        sys.stderr.write("ERROR: Docker CLI %r not found (needed for fixed docker exec input copy).\n" % cfg.docker_cli)
        return 2
    engine = DockerEngine(cfg.docker_socket, docker_cli=cfg.docker_cli)
    if not engine.image_exists(cfg.image):
        sys.stderr.write(
            "ERROR: sandbox worker image %r not found. Build it with:\n"
            "  docker build -f sandbox/Dockerfile.worker -t %s .\n" % (cfg.image, cfg.image)
        )
        return 2
    mgr = JobManager(cfg, engine)
    srv = ThreadingHTTPServer((cfg.host, cfg.port), Handler)
    srv.daemon_threads = True
    srv.config = cfg
    srv.manager = mgr
    sys.stderr.write(
        "bcell sandbox spawner %s on %s:%d image=%s runtime=%s max_jobs=%d cpus=%.1f (usable %.1f, reserve %.1f) mem=%dMB\n"
        % (cfg.name, cfg.host, cfg.port, cfg.image, cfg.runtime or "runc", cfg.max_jobs,
           cfg.total_cpus, cfg.usable_cpus, cfg.total_cpus - cfg.usable_cpus, cfg.total_mem_mb)
    )
    sys.stderr.flush()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        mgr.shutdown()
        mgr.cleanup_orphans()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
