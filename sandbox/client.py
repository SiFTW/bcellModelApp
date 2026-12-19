"""Client and process adapter for the isolated Julia job spawner (stdlib only)."""
from __future__ import annotations

import base64
import io
import json
import os
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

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

    def submit(self, kind, files, env=None, timeout_s=None, mem_limit_mb=4096,
               cpus=2, pids_limit=256, work_mb=4096, output_limit_mb=512):
        if kind not in ("bulk", "spatial", "curve_eval"):
            raise ValueError("unsupported sandbox job kind: %s" % (kind,))
        archive = common.build_input_archive(files)
        payload = {
            "kind": kind,
            "files_tar_b64": base64.b64encode(archive).decode("ascii"),
            "env": validate_env(env or {}),
            "timeout_s": int(timeout_s or self.default_timeout_s),
            "mem_limit_mb": int(mem_limit_mb),
            "cpus": float(cpus),
            "pids_limit": int(pids_limit),
            "work_mb": int(work_mb),
            "output_limit_mb": int(output_limit_mb),
        }
        res = self._request("POST", "/v1/jobs", payload, timeout=60)
        if not res.get("id"):
            raise SandboxError("sandbox spawner did not return a job id")
        return res["id"]

    def status(self, job_id):
        return self._request("GET", "/v1/jobs/" + urllib.parse.quote(str(job_id), safe=""), timeout=30)

    def cancel(self, job_id):
        try:
            return self._request("POST", "/v1/jobs/" + urllib.parse.quote(str(job_id), safe="") + "/cancel", {}, timeout=20)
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


class SandboxProcess:
    """Popen-like adapter used by the job runner for one isolated container."""

    is_sandbox = True

    def __init__(self, client, kind, files, env, log_file, outdir=None, timeout_s=None,
                 mem_limit_mb=4096, cpus=2, pids_limit=256, work_mb=4096,
                 output_limit_mb=512, want_output=True):
        self.client = client
        self.kind = kind
        self.outdir = outdir
        self.want_output = bool(want_output and outdir)
        self.returncode = None
        self.error = None
        self.pid = 0
        self.rss_gb = None
        self._started_at = time.time()
        self._timeout_s = int(timeout_s or client.default_timeout_s)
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
        output_bytes = int(output_limit_mb) * 1024 * 1024
        self._max_output_bytes = output_bytes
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

    def poll(self):
        if self.returncode is not None:
            return self.returncode
        try:
            st = self.client.status(self.sandbox_id)
        except SandboxError as e:
            if getattr(e, "status_code", None) == 404:
                # The spawner restarted/culled the job; fail instead of hanging forever.
                self.error = "sandbox job disappeared: %s" % (e,)
                self._write_log((self._log_prefix or "") + "\n[sandbox] " + self.error + "\n")
                self.returncode = 1
                return self.returncode
            if time.time() - self._started_at > self._timeout_s + 120:
                self.error = "sandbox spawner unavailable beyond job timeout"
                self._write_log((self._log_prefix or "") + "\n[sandbox] " + self.error + "\n")
                self.returncode = 124
                return self.returncode
            return None
        except Exception:  # noqa: BLE001
            if time.time() - self._started_at > self._timeout_s + 120:
                self.error = "sandbox spawner unavailable beyond job timeout"
                self._write_log((self._log_prefix or "") + "\n[sandbox] " + self.error + "\n")
                self.returncode = 124
                return self.returncode
            return None
        self._write_log(st.get("log") or "")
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
        self.client.cancel(self.sandbox_id)
