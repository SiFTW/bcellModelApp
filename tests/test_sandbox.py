"""Unit tests for the isolated Julia sandbox archive, spawner and client."""
import base64
import io
import queue
import json
import os
import shutil
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if APP_ROOT not in sys.path:
    sys.path.insert(0, APP_ROOT)

from sandbox import common  # noqa: E402
import server  # noqa: E402
from sandbox import spawner  # noqa: E402
from sandbox.client import (SandboxClient, SandboxError, SandboxPool, SandboxProcess,
                            SandboxUnavailableError)  # noqa: E402


def _tar_with(entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for name, data, kind in entries:
            ti = tarfile.TarInfo(name)
            if kind == "file":
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
            elif kind == "dir":
                ti.type = tarfile.DIRTYPE
                tf.addfile(ti)
            elif kind == "symlink":
                ti.type = tarfile.SYMTYPE
                ti.linkname = data
                tf.addfile(ti)
    return buf.getvalue()


class ArchiveTests(unittest.TestCase):
    def test_input_roundtrip_and_validation(self):
        files = {"bulk_config.json": b'{"seed":123}', "moduleDefinitionFiles/BCR/reactions.csv": b"a,b\n"}
        raw = common.build_input_archive(files)
        parsed = common.validate_input_archive(raw)
        self.assertEqual(parsed, files)
        self.assertEqual(len(common.build_input_archive({"a": b"x"})), 10240)

    def test_input_rejects_traversal_and_links(self):
        bad = _tar_with([("../evil", b"x", "file")])
        with self.assertRaises(ValueError):
            common.validate_input_archive(bad)
        bad2 = _tar_with([("link", "/etc/passwd", "symlink")])
        with self.assertRaises(ValueError):
            common.validate_input_archive(bad2)
        bad3 = _tar_with([("/abs", b"x", "file")])
        with self.assertRaises(ValueError):
            common.validate_input_archive(bad3)

    def test_output_sanitize_and_extract(self):
        raw = _tar_with([
            ("output/", b"", "dir"),
            ("output/series.csv", b"time,value\n0,1\n", "file"),
            ("output/run/a.txt", b"hello", "file"),
        ])
        clean = common.sanitize_output_tar(raw)
        with tarfile.open(fileobj=io.BytesIO(clean), mode="r:*") as tf:
            names = sorted(tf.getnames())
        self.assertEqual(names, ["run", "run/a.txt", "series.csv"])
        tmp = tempfile.mkdtemp(prefix="sandbox-extract-")
        try:
            common.extract_tar_bytes(clean, tmp)
            with open(os.path.join(tmp, "series.csv"), encoding="utf-8") as f:
                self.assertEqual(f.read(), "time,value\n0,1\n")
            with open(os.path.join(tmp, "run", "a.txt"), encoding="utf-8") as f:
                self.assertEqual(f.read(), "hello")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_output_rejects_links(self):
        raw = _tar_with([("output/link", "/etc/passwd", "symlink")])
        with self.assertRaises(ValueError):
            common.sanitize_output_tar(raw)

    def test_docker_log_demux(self):
        def frame(stream, data):
            return bytes([stream, 0, 0, 0]) + len(data).to_bytes(4, "big") + data
        raw = frame(1, b"hello ") + frame(2, b"world\n")
        self.assertEqual(spawner.demux_docker_logs(raw), "hello world\n")
        self.assertEqual(spawner.demux_docker_logs(b"plain text"), "plain text")


class FakeDocker:
    def __init__(self):
        self.bodies = {}
        self.created = []
        self.started = []
        self.helpers = set()
        self.inputs = {}
        self.removed = []
        self.logs_data = ""
        self.state = "running"
        self.exit_code = 0
        self.archive_raw = _tar_with([
            ("output/", b"", "dir"),
            ("output/series.csv", b"a,b\n1,2\n", "file"),
        ])
        self.memory_bytes = 256 * 1024 * 1024
        self._next = 0

    def image_exists(self, image):
        return True

    def request_json(self, method, path, obj=None, timeout=30, body=None):
        if method == "POST" and path.startswith("/containers/create"):
            self._next += 1
            cid = "cid%d" % self._next
            self.created.append((cid, obj, path))
            if isinstance(obj, dict) and obj.get("Cmd") == ["chmod", "1777", "/work"]:
                self.helpers.add(cid)
            return {"Id": cid}
        if method == "POST" and path.endswith("/start"):
            cid = path.split("/")[2]
            self.started.append(cid)
            return {}
        if method == "POST" and "/cancel" in path:
            return {}
        if method == "GET" and path.startswith("/containers/json"):
            return []
        if method == "GET" and path.startswith("/images/"):
            return {}
        return {}

    def put_archive(self, container_id, path, data, timeout=60):
        self.inputs.setdefault(container_id, []).append((path, data))
        return {}

    def archive_to_bytes(self, container_id, path, max_bytes, timeout=60):
        if path == "/work/output":
            return self.archive_raw
        return None

    def logs(self, container_id, max_bytes=2 * 1024 * 1024):
        return self.logs_data

    def inspect(self, container_id):
        if container_id in self.helpers:
            return {"State": {"Running": False, "ExitCode": 0}}
        if self.state == "running":
            return {"State": {"Running": True, "ExitCode": 0}}
        return {"State": {"Running": False, "ExitCode": self.exit_code, "OOMKilled": False}}

    def kill(self, container_id, signal="SIGKILL"):
        self.state = "exited"
        self.exit_code = 137

    def remove(self, container_id):
        self.removed.append(container_id)

    def list_managed(self):
        return []

    def create_volume(self, name, labels=None):
        self.volumes = getattr(self, "volumes", [])
        self.volumes.append(name)
        return {"Name": name}

    def remove_volume(self, name):
        self.volumes = [v for v in getattr(self, "volumes", []) if v != name]

    def list_managed_volumes(self):
        return []

    def disk_usage_kb(self, container_id, timeout=8):
        return 0

    def memory_usage_bytes(self, container_id, timeout=5):
        return self.memory_bytes

    def image_info(self, image):
        return {"image_id": "sha256:test", "image_revision": "testrev"}


class EnvPolicyTests(unittest.TestCase):
    def test_unrelated_host_env_is_ignored_even_when_large(self):
        from sandbox import client as sc
        env = {("PATH_%d" % i): "x" for i in range(200)}
        env.update({"BCELL_MODEL_MODULES": "BCR,TLR", "JULIA_NUM_THREADS": "2",
                    "JULIA_PROJECT": "/host/path", "BCELLAPP_SANDBOX_TOKEN": "secret"})
        out = sc.validate_env(env)
        self.assertEqual(out, {"BCELL_MODEL_MODULES": "BCR,TLR", "JULIA_NUM_THREADS": "2"})
        out2 = spawner.validate_env(env)
        self.assertEqual(out2, out)


class SpawnerTests(unittest.TestCase):
    def _manager(self):
        cfg = spawner.SpawnerConfig()
        cfg.token = "test-token"
        cfg.name = "test-worker"
        cfg.image = "test-image"
        cfg.max_jobs = 2
        cfg.max_timeout_s = 600
        cfg.max_mem_mb = 2048
        cfg.total_cpus = 4.0
        cfg.cpu_reserve = 1.0
        cfg.total_mem_mb = 2048
        cfg.max_work_mb = 1024
        cfg.max_output_mb = 16
        cfg.retain_s = 60
        cfg.cleanup_interval_s = 3600
        fake = FakeDocker()
        return spawner.JobManager(cfg, fake), fake, cfg

    def test_submit_create_body_is_hardened_and_limits(self):
        mgr, fake, cfg = self._manager()
        try:
            files = common.build_input_archive({"bulk_config.json": b"{}"})
            jid = mgr.submit({
                "kind": "bulk",
                "files_tar_b64": base64.b64encode(files).decode(),
                "env": {"BCELL_MODEL_MODULES": "BCR,TLR", "PATH": "/evil", "BCELLAPP_SANDBOX_TOKEN": "x"},
                "timeout_s": 60, "mem_limit_mb": 512, "cpus": 2,
                "pids_limit": 128, "work_mb": 512, "output_limit_mb": 8,
            })
            self.assertTrue(jid)
            job_created = [c for c in fake.created if c[1].get("Cmd") == ["/opt/bcell/bin/run-job"]]
            helper_created = [c for c in fake.created if c[1].get("Cmd") == ["chmod", "1777", "/work"]]
            self.assertEqual(len(job_created), 1)
            self.assertEqual(len(helper_created), 1)
            job_cid, body, _ = job_created[0]
            hc = body["HostConfig"]
            self.assertEqual(hc["NetworkMode"], "none")
            self.assertTrue(hc["ReadonlyRootfs"])
            self.assertFalse(hc["Privileged"])
            self.assertEqual(hc["CapDrop"], ["ALL"])
            self.assertIn("no-new-privileges:true", hc["SecurityOpt"])
            self.assertEqual(hc["PidsLimit"], 128)
            self.assertEqual(hc["Memory"], 512 * 1024 * 1024)
            self.assertEqual(hc["NanoCpus"], 2_000_000_000)
            self.assertNotIn("Binds", hc)
            self.assertEqual(len(hc["Mounts"]), 1)
            self.assertEqual(hc["Mounts"][0]["Type"], "volume")
            self.assertEqual(hc["Mounts"][0]["Target"], "/work")
            self.assertEqual(hc["Mounts"][0]["Source"], "bcell-vol-" + jid)
            self.assertEqual(body["User"], "10001:10001")
            self.assertEqual(body["Cmd"], ["/opt/bcell/bin/run-job"])
            self.assertNotIn("/work", hc["Tmpfs"])
            self.assertIn("/tmp", hc["Tmpfs"])
            env = body["Env"]
            self.assertIn("BCELL_MODEL_MODULES=BCR,TLR", env)
            self.assertIn("BCELL_JOB_KIND=bulk", env)
            self.assertFalse(any(e.startswith("PATH=/evil") for e in env))
            self.assertFalse(any(e.startswith("BCELLAPP_SANDBOX_TOKEN") for e in env))
            # Inputs + readiness marker were copied in (not bind-mounted) to the job container.
            self.assertIn(job_cid, fake.started)
            self.assertEqual(len(fake.inputs[job_cid]), 2)
            self.assertEqual(fake.volumes, ["bcell-vol-" + jid])
        finally:
            mgr.shutdown()

    def test_health_reports_capacity_and_reserves_cpu_memory(self):
        mgr, fake, cfg = self._manager()
        try:
            h = mgr.health()
            self.assertEqual(h["server_name"], "test-worker")
            self.assertEqual(h["max_jobs"], 2)
            self.assertEqual(h["available_slots"], 2)
            self.assertEqual(h["max_cpus"], 3.0)
            self.assertEqual(h["host_cpus"], 4.0)
            self.assertEqual(h["host_reserved_cpus"], 1.0)
            self.assertEqual(h["max_mem_mb"], 2048)
            self.assertEqual(h["image_revision"], "testrev")
            files = common.build_input_archive({"bulk_config.json": b"{}"})
            b64 = base64.b64encode(files).decode()
            jid = mgr.submit({"kind": "bulk", "files_tar_b64": b64,
                              "mem_limit_mb": 1024, "cpus": 3, "work_mb": 256})
            h2 = mgr.health()
            self.assertEqual(h2["active_jobs"], 1)
            self.assertEqual(h2["available_slots"], 1)
            self.assertEqual(h2["reserved_cpus"], 3.0)
            self.assertEqual(h2["available_cpus"], 0.0)
            self.assertEqual(h2["reserved_mem_mb"], 1024)
            self.assertEqual(h2["available_mem_mb"], 1024)
            with self.assertRaises(RuntimeError) as ctx:
                mgr.submit({"kind": "bulk", "files_tar_b64": b64,
                            "mem_limit_mb": 1024, "cpus": 4, "work_mb": 256})
            self.assertIn("sandbox capacity reached", str(ctx.exception))
            self.assertTrue(jid)
        finally:
            mgr.shutdown()

    def test_cpu_reserve_and_underpowered_request_clamped(self):
        mgr, fake, cfg = self._manager()
        try:
            files = common.build_input_archive({"bulk_config.json": b"{}"})
            jid = mgr.submit({
                "kind": "bulk", "files_tar_b64": base64.b64encode(files).decode(),
                "env": {"JULIA_NUM_THREADS": "16"},
                "mem_limit_mb": 512, "cpus": 16, "work_mb": 256,
            })
            job = mgr.jobs[jid]
            self.assertEqual(job["requested_cpus"], 16.0)
            self.assertEqual(job["cpus"], 3.0)
            job_created = [c for c in fake.created if c[1].get("Cmd") == ["/opt/bcell/bin/run-job"]]
            body = job_created[0][1]
            self.assertEqual(body["HostConfig"]["NanoCpus"], 3_000_000_000)
            self.assertIn("JULIA_NUM_THREADS=3", body["Env"])
            h = mgr.health()
            self.assertEqual(h["max_cpus"], 3.0)
            self.assertEqual(h["available_cpus"], 0.0)
            self.assertEqual(h["reserved_cpus"], 3.0)
        finally:
            mgr.shutdown()

    def test_docker_memory_usage_subtracts_page_cache(self):
        eng = spawner.DockerEngine("/nonexistent/docker.sock")
        with mock.patch.object(eng, "request_json", return_value={
                "memory_stats": {"usage": 1000, "stats": {"cache": 100}}}) as rq:
            self.assertEqual(eng.memory_usage_bytes("cid"), 900)
            self.assertIn("/containers/cid/stats?", rq.call_args[0][1])
        with mock.patch.object(eng, "request_json", return_value={
                "memory_stats": {"usage": 1000, "stats": {"inactive_file": 250}}}):
            self.assertEqual(eng.memory_usage_bytes("cid"), 750)
        with mock.patch.object(eng, "request_json", side_effect=RuntimeError("no stats")):
            self.assertIsNone(eng.memory_usage_bytes("cid"))
        with mock.patch.object(eng, "request_json", return_value={"memory_stats": {}}):
            self.assertIsNone(eng.memory_usage_bytes("cid"))

    def test_status_logs_and_archive_flow(self):
        mgr, fake, _ = self._manager()
        try:
            files = common.build_input_archive({"bulk_config.json": b"{}"})
            jid = mgr.submit({"kind": "bulk", "files_tar_b64": base64.b64encode(files).decode()})
            fake.logs_data = "running step 1/2"
            st = mgr.status(jid)
            self.assertEqual(st["status"], "running")
            self.assertIn("memory_bytes", st)
            self.assertEqual(st["memory_bytes"], 256 * 1024 * 1024)
            self.assertIn("step 1/2", st["log"])
            fake.state = "exited"
            fake.exit_code = 0
            fake.logs_data = "done"
            st = mgr.status(jid)
            self.assertEqual(st["status"], "done")
            self.assertEqual(st["exit_code"], 0)
            code, archive, err = mgr.get_archive(jid)
            self.assertEqual(code, 200, err)
            self.assertIsNotNone(archive)
            self.assertEqual(mgr.get_archive(jid)[0], 410)
            job_cid = [c[0] for c in fake.created if c[1].get("Cmd") == ["/opt/bcell/bin/run-job"]][0]
            self.assertIn(job_cid, fake.removed)
        finally:
            mgr.shutdown()

    def test_failure_timeout_cancel_and_auth_server(self):
        mgr, fake, cfg = self._manager()
        try:
            files = common.build_input_archive({"bulk_config.json": b"{}"})
            jid = mgr.submit({"kind": "bulk", "files_tar_b64": base64.b64encode(files).decode()})
            fake.state = "exited"
            fake.exit_code = 1
            fake.logs_data = "failed log"
            st = mgr.status(jid)
            self.assertEqual(st["status"], "failed")
            self.assertEqual(st["exit_code"], 1)
            jid2 = mgr.submit({"kind": "bulk", "files_tar_b64": base64.b64encode(files).decode()})
            st2 = mgr.cancel(jid2)
            self.assertEqual(st2["status"], "cancelled")
            # Tiny HTTP server with fake manager for auth/status protocol.
            srv = ThreadingHTTPServer(("127.0.0.1", 0), spawner.Handler)
            srv.config = cfg
            srv.manager = mgr
            srv.daemon_threads = True
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            try:
                client = SandboxClient("http://127.0.0.1:%d" % srv.server_port, "test-token")
                self.assertEqual(client.status(jid)["status"], "failed")
                bad = SandboxClient("http://127.0.0.1:%d" % srv.server_port, "wrong")
                with self.assertRaises(SandboxError):
                    bad.status(jid)
            finally:
                srv.shutdown()
                srv.server_close()
        finally:
            mgr.shutdown()


class FakeClient:
    def __init__(self):
        self.submitted = None
        self.cancelled = []
        self.status_calls = 0
        self.archive = common.sanitize_output_tar(_tar_with([
            ("output/", b"", "dir"),
            ("output/series.csv", b"x\n", "file"),
        ]))

    def submit(self, kind, files, env=None, timeout_s=None, mem_limit_mb=4096,
               cpus=2, pids_limit=256, work_mb=4096, output_limit_mb=512):
        self.submitted = {"kind": kind, "files": files, "env": env,
                          "timeout_s": timeout_s, "mem": mem_limit_mb, "cpus": cpus}
        return "sandbox1"

    def status(self, jid):
        self.status_calls += 1
        if self.status_calls < 2:
            return {"status": "running", "log": "line 1\n", "memory_bytes": 2 * 1024 ** 3}
        return {"status": "done", "exit_code": 0, "log": "line 1\nline 2\n"}

    def cancel(self, jid):
        self.cancelled.append(jid)

    def download_archive(self, jid, dest):
        with open(dest, "wb") as f:
            f.write(self.archive)
        return dest


class ProcessAdapterTests(unittest.TestCase):
    def test_adapter_preserves_prefix_streams_log_and_extracts_output(self):
        tmp = tempfile.mkdtemp(prefix="sandbox-process-")
        try:
            outdir = os.path.join(tmp, "out")
            os.makedirs(outdir)
            logpath = os.path.join(tmp, "job.log")
            with open(logpath, "w") as logf:
                logf.write("header line\n")
                logf.flush()
                proc = SandboxProcess(FakeClient(), "bulk", {"bulk_config.json": b"{}"},
                                      {"BCELL_X": "1"}, logf, outdir=outdir,
                                      timeout_s=30, work_mb=512)
                self.assertIsNone(proc.poll())
                self.assertAlmostEqual(proc.rss_gb, 2.0)
                rc = proc.poll()
                self.assertEqual(rc, 0)
                self.assertEqual(proc.returncode, 0)
                with open(logpath, encoding="utf-8") as lf:
                    content = lf.read()
                self.assertIn("header line", content)
                self.assertIn("line 2", content)
            with open(os.path.join(outdir, "series.csv"), encoding="utf-8") as f:
                self.assertEqual(f.read(), "x\n")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class ServerSandboxJobTests(unittest.TestCase):
    def test_run_job_bulk_through_sandbox_adapter_and_import(self):
        from unittest import mock
        tmp = tempfile.mkdtemp(prefix="sandbox-job-")
        old_results, old_jobs = server.RESULTS_DIR, server.JOBS_DIR
        old_imp_root = server.importer_mod.RESULTS_ROOT
        try:
            server.RESULTS_DIR = os.path.join(tmp, "results")
            server.JOBS_DIR = os.path.join(tmp, "jobs")
            server.importer_mod.RESULTS_ROOT = server.RESULTS_DIR
            os.makedirs(server.RESULTS_DIR)
            os.makedirs(server.JOBS_DIR)
            fake = FakeClient()
            fake.archive = common.sanitize_output_tar(_tar_with([
                ("output/", b"", "dir"),
                ("output/series.csv", b"time_h,n_tumour,mean_RelAnp50n,mean_IKK_activity\n0,1,0.1,0\n1,2,0.2,0\n", "file"),
            ]))
            spec = {
                "name": "sandbox smoke", "model_id": "tf7-combined", "mode": "bulk", "run_type": "bulk",
                "n_founders": 2, "divCV": 0.0, "duration_h": 0.1, "seed": 123,
                "screen": False, "store_all_species": False, "curves": {},
                "treatment": {"name": "none", "start_h": 0, "targets": []}, "mutations": [],
            }
            jid = "job-sandbox-test"
            status = {
                "id": jid, "status": "queued", "name": "sandbox smoke", "mode": "bulk",
                "spec": spec, "progress": {}, "resources": {"cores": 1},
                "result_slug": None,
            }
            server.write_status(jid, status)
            with mock.patch.object(server, "sandbox_mode_enabled", return_value=True), \
                 mock.patch.object(server, "_get_sandbox_client", return_value=fake):
                server.run_job(jid)
            st = server.read_status(jid)
            self.assertEqual(st["status"], "done", st.get("error"))
            self.assertEqual(st["result_slug"], "job-" + jid)
            self.assertAlmostEqual(st["resources"]["rss_gb"], 2.0)
            self.assertIsNotNone(fake.submitted)
            self.assertEqual(fake.submitted["kind"], "bulk")
            self.assertIn("bulk_config.json", fake.submitted["files"])
            self.assertTrue(os.path.isfile(os.path.join(server.RESULTS_DIR, "job-" + jid, "series.csv")))
            self.assertTrue(os.path.isfile(os.path.join(server.RESULTS_DIR, "job-" + jid, "metadata.json")))
        finally:
            server.RESULTS_DIR, server.JOBS_DIR = old_results, old_jobs
            server.importer_mod.RESULTS_ROOT = old_imp_root
            shutil.rmtree(tmp, ignore_errors=True)


class CohortParallelAndCancelTests(unittest.TestCase):
    def _patch_cohort(self, ds, patients):
        def _fake_import(ds_arg, patient_outputs, spec, slug=None):
            # Regression: the progress loop must not shadow the dataset object.
            if not isinstance(ds_arg, dict):
                raise AssertionError("cohort import received dataset of type %s" % type(ds_arg).__name__)
            if not isinstance(patient_outputs, list) or not all(isinstance(x, dict) for x in patient_outputs):
                raise AssertionError("cohort import received malformed patient outputs")
            return "cohort-test", {}
        return [
            mock.patch.object(server.cohort_mod, "load_dataset", return_value=ds),
            mock.patch.object(server.cohort_mod, "dataset_patients_for_simulation", return_value=(ds, patients)),
            mock.patch.object(server.cohort_mod, "import_cohort_result", side_effect=_fake_import),
            mock.patch.object(server.importer_mod, "build_index", return_value=[]),
        ]

    def test_parallel_cohort_patients_run_concurrently(self):
        tmp = tempfile.mkdtemp(prefix="cohort-parallel-")
        old_results, old_jobs = server.RESULTS_DIR, server.JOBS_DIR
        old_imp_root = server.importer_mod.RESULTS_ROOT
        jid = "job-cohort-parallel"
        try:
            server.RESULTS_DIR = os.path.join(tmp, "results")
            server.JOBS_DIR = os.path.join(tmp, "jobs")
            server.importer_mod.RESULTS_ROOT = server.RESULTS_DIR
            os.makedirs(server.JOBS_DIR)
            ds = {"id": "ds-small"}
            patients = [
                {"patient_id": "P%d" % i, "param_mods": {}, "sample_ids": ["S%d" % i],
                 "mutation_count": 0, "assigned_mutations": []}
                for i in range(1, 5)
            ]
            jobdir = os.path.join(tmp, "workspace")
            os.makedirs(jobdir)
            outdir = os.path.join(jobdir, "output")
            logpath = os.path.join(jobdir, "job.log")
            status = {
                "id": jid, "status": "running", "spec": {"mode": "cohort", "n_founders": 1, "duration_h": 2},
                "progress": {}, "resources": {"cores": 1, "rss_gb": None, "disk_gb": 0.0},
                "result_slug": None,
            }
            server.write_status(jid, status)
            track = {"active": 0, "max": 0, "lock": threading.Lock()}

            class Proc:
                def __init__(self, log_file):
                    self.log_file = log_file
                    self.is_sandbox = True
                    self.pid = 0
                    self.rss_gb = 0.1
                    self.worker = "jlp"
                    self.started = time.time()
                    self.done = False
                    self.terminated = False
                    with track["lock"]:
                        track["active"] += 1
                        track["max"] = max(track["max"], track["active"])
                    log_file.write("step 0/2\n")
                    log_file.flush()

                def _finish(self):
                    if not self.done:
                        self.done = True
                        with track["lock"]:
                            track["active"] -= 1

                def poll(self):
                    if self.terminated:
                        self._finish()
                        return 137
                    if time.time() - self.started >= 0.15:
                        self.log_file.write("step 2/2\n")
                        self.log_file.flush()
                        self._finish()
                        return 0
                    self.log_file.write("step 1/2\n")
                    self.log_file.flush()
                    return None

                def terminate_sandbox(self):
                    self.terminated = True
                    self._finish()

            def fake_process(kind, files, env, log_file, **kw):
                return Proc(log_file)

            patches = self._patch_cohort(ds, patients) + [
                mock.patch.object(server, "sandbox_mode_enabled", return_value=True),
                mock.patch.object(server, "_sandbox_process", side_effect=fake_process),
                mock.patch.dict(os.environ, {"BCELLAPP_COHORT_POLL": "0.03", "BCELLAPP_COHORT_CONCURRENCY": "3"}),
            ]
            for pch in patches:
                pch.start()
            try:
                server._run_cohort_job(
                    jid, {"mode": "cohort", "n_founders": 1, "duration_h": 2, "divCV": 0.0,
                          "cohort_dataset_id": "ds-small", "curves": {}, "treatment": {}},
                    jobdir, outdir, logpath, {}, status, time.time(), "parallel test", 123,
                    None, None, {},
                )
            finally:
                for pch in reversed(patches):
                    pch.stop()
            st = server.read_status(jid)
            self.assertEqual(st["status"], "done", st.get("error"))
            self.assertEqual(st["progress"]["cohort_total"], 4)
            self.assertEqual(st["progress"]["cohort_completed"], 4)
            self.assertGreaterEqual(track["max"], 2, "cohort patients did not run concurrently")
            self.assertIn("server", st["progress"])
        finally:
            server._clear_job_runtime(jid)
            server.RESULTS_DIR, server.JOBS_DIR = old_results, old_jobs
            server.importer_mod.RESULTS_ROOT = old_imp_root
            shutil.rmtree(tmp, ignore_errors=True)

    def test_cancel_job_terminates_running_cohort_processes(self):
        tmp = tempfile.mkdtemp(prefix="cohort-cancel-")
        old_results, old_jobs = server.RESULTS_DIR, server.JOBS_DIR
        old_imp_root = server.importer_mod.RESULTS_ROOT
        jid = "job-cohort-cancel"
        try:
            server.RESULTS_DIR = os.path.join(tmp, "results")
            server.JOBS_DIR = os.path.join(tmp, "jobs")
            server.importer_mod.RESULTS_ROOT = server.RESULTS_DIR
            os.makedirs(server.JOBS_DIR)
            ds = {"id": "ds-small"}
            patients = [
                {"patient_id": "P%d" % i, "param_mods": {}, "sample_ids": [], "mutation_count": 0,
                 "assigned_mutations": []}
                for i in range(1, 3)
            ]
            jobdir = os.path.join(tmp, "workspace")
            os.makedirs(jobdir)
            outdir = os.path.join(jobdir, "output")
            logpath = os.path.join(jobdir, "job.log")
            status = {
                "id": jid, "status": "queued", "spec": {"mode": "cohort", "n_founders": 1, "duration_h": 2},
                "progress": {}, "resources": {"cores": 1, "rss_gb": None, "disk_gb": 0.0},
                "result_slug": None,
            }
            server.write_status(jid, status)
            created = threading.Event()
            procs = []

            class SlowProc:
                def __init__(self, log_file):
                    self.log_file = log_file
                    self.is_sandbox = True
                    self.pid = 0
                    self.rss_gb = 0.1
                    self.worker = "jlp"
                    self.terminated = False
                    procs.append(self)
                    created.set()
                    log_file.write("step 0/2\n")
                    log_file.flush()

                def poll(self):
                    return 137 if self.terminated else None

                def terminate_sandbox(self):
                    self.terminated = True

            def fake_process(kind, files, env, log_file, **kw):
                return SlowProc(log_file)

            patches = self._patch_cohort(ds, patients) + [
                mock.patch.object(server, "sandbox_mode_enabled", return_value=True),
                mock.patch.object(server, "_sandbox_process", side_effect=fake_process),
                mock.patch.dict(os.environ, {"BCELLAPP_COHORT_POLL": "0.03", "BCELLAPP_COHORT_CONCURRENCY": "2"}),
            ]
            for pch in patches:
                pch.start()
            err = {}

            def runner():
                try:
                    server._run_cohort_job(
                        jid, {"mode": "cohort", "n_founders": 1, "duration_h": 2, "divCV": 0.0,
                              "cohort_dataset_id": "ds-small", "curves": {}, "treatment": {}},
                        jobdir, outdir, logpath, {}, status, time.time(), "cancel test", 123,
                        None, None, {},
                    )
                except Exception as e:  # noqa: BLE001
                    err["exc"] = e

            th = threading.Thread(target=runner, daemon=True)
            th.start()
            self.assertTrue(created.wait(5.0), "no patient process started")
            deadline = time.time() + 5.0
            while len(procs) < 2 and time.time() < deadline:
                time.sleep(0.02)
            out = server.cancel_job(jid)
            self.assertEqual(out["status"], "cancelled")
            th.join(timeout=10.0)
            self.assertFalse(th.is_alive(), "cohort runner did not stop after cancel")
            self.assertIsInstance(err.get("exc"), server.JobCancelled)
            self.assertTrue(procs and all(p.terminated for p in procs))
            self.assertEqual(server.read_status(jid)["status"], "cancelled")
        finally:
            for pch in reversed(patches):
                pch.stop()
            server._clear_job_runtime(jid)
            server.RESULTS_DIR, server.JOBS_DIR = old_results, old_jobs
            server.importer_mod.RESULTS_ROOT = old_imp_root
            shutil.rmtree(tmp, ignore_errors=True)


class FakeWorker:
    def __init__(self, name, active=0, max_jobs=2, cpus=8.0, mem=8192,
                 fail_submit=False, health_error=None):
        self.name = name
        self.active = active
        self.reserved_cpus = 0.0
        self.reserved_mem = 0
        self.max_jobs = max_jobs
        self.max_cpus = cpus
        self.max_mem = mem
        self.fail_submit = fail_submit
        self.health_error = health_error
        self.health_calls = 0
        self.submitted = []
        self.cancelled = []
        self.archives = {}
        self.next_id = 0
        self.statuses = {}

    def health(self, timeout=2.0):
        self.health_calls += 1
        if self.health_error:
            raise SandboxError(self.health_error)
        return {
            "status": "ok", "active_jobs": self.active, "max_jobs": self.max_jobs,
            "available_slots": max(0, self.max_jobs - self.active),
            "reserved_cpus": self.reserved_cpus,
            "available_cpus": max(0.0, self.max_cpus - self.reserved_cpus),
            "max_cpus": self.max_cpus,
            "reserved_mem_mb": self.reserved_mem,
            "available_mem_mb": max(0, self.max_mem - self.reserved_mem),
            "max_mem_mb": self.max_mem,
        }

    def submit_payload(self, payload):
        if self.fail_submit:
            raise SandboxError("submit failed")
        self.next_id += 1
        jid = "%s-job%d" % (self.name, self.next_id)
        self.submitted.append((jid, payload))
        self.active += 1
        self.reserved_cpus += float(payload.get("cpus", 0))
        self.reserved_mem += int(payload.get("mem_limit_mb", 0))
        self.statuses[jid] = {"status": "running", "log": "started\n"}
        return jid

    def status(self, jid):
        val = self.statuses[jid]
        if isinstance(val, Exception):
            raise val
        if callable(val):
            return val()
        return val

    def finish(self, jid, exit_code=0, log="done\n"):
        self.statuses[jid] = {"status": "done" if exit_code == 0 else "failed",
                              "exit_code": exit_code, "log": log}

    def cancel(self, jid):
        self.cancelled.append(jid)
        self.statuses[jid] = {"status": "cancelled", "exit_code": 137, "log": "cancel\n"}
        return {"id": jid, "status": "cancelled"}

    def download_archive(self, jid, dest):
        raw = self.archives.get(jid)
        if raw is None:
            raw = common.sanitize_output_tar(_tar_with([
                ("output/", b"", "dir"),
                ("output/series.csv", b"a\n", "file"),
            ]))
        with open(dest, "wb") as f:
            f.write(raw)
        return dest


class PoolTests(unittest.TestCase):
    def _pool(self, *fakes):
        workers = [{"name": f.name, "url": "http://%s:8788" % f.name, "token": "tok"} for f in fakes]
        pool = SandboxPool(workers, default_timeout_s=60)
        pool.clients = {f.name: f for f in fakes}
        return pool

    def test_least_loaded_spreads_concurrent_jobs(self):
        a, b = FakeWorker("a"), FakeWorker("b")
        pool = self._pool(a, b)
        p1 = SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(), timeout_s=60)
        self.assertEqual(p1.worker, "a")
        p2 = SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(), timeout_s=60)
        self.assertEqual(p2.worker, "b")
        a.finish(p1.sandbox_id)
        b.finish(p2.sandbox_id)
        self.assertEqual(p1.poll(), 0)
        self.assertEqual(p2.poll(), 0)

    def test_capacity_skips_full_worker_and_submit_failure_fails_over(self):
        a = FakeWorker("a", active=2, max_jobs=2)
        b = FakeWorker("b", active=0)
        pool = self._pool(a, b)
        p = SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(),
                           timeout_s=60, cpus=2, mem_limit_mb=512)
        self.assertEqual(p.worker, "b")
        self.assertEqual(a.submitted, [])
        b.finish(p.sandbox_id)
        self.assertEqual(p.poll(), 0)

        a2 = FakeWorker("a2", fail_submit=True)
        b2 = FakeWorker("b2")
        pool2 = self._pool(a2, b2)
        p2 = SandboxProcess(pool2, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(),
                            timeout_s=60, cpus=2, mem_limit_mb=512)
        self.assertEqual(p2.worker, "b2")
        self.assertTrue(p2._pool._circuits[a2.name]["failures"] > 0)
        b2.finish(p2.sandbox_id)
        self.assertEqual(p2.poll(), 0)

    def test_underpowered_worker_runs_with_available_cpus(self):
        small = FakeWorker("small", cpus=4.0, mem=8192, max_jobs=2)
        small.reserved_cpus = 1.0  # only 3 CPUs free right now
        pool = self._pool(small)
        p = SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(),
                           timeout_s=60, cpus=16, mem_limit_mb=512)
        self.assertEqual(p.worker, "small")
        self.assertEqual(p.cpus, 3.0)
        self.assertEqual(small.submitted[0][1]["cpus"], 3.0)
        small.finish(p.sandbox_id)
        self.assertEqual(p.poll(), 0)

    def test_midrun_worker_loss_retries_on_another_worker(self):
        a = FakeWorker("a")
        b = FakeWorker("b")
        pool = self._pool(a, b)
        log = _LogSink()
        p = SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, log,
                           timeout_s=60, cpus=2, mem_limit_mb=512)
        self.assertEqual(p.worker, "a")
        a.statuses[p.sandbox_id] = SandboxError("job lost", status_code=404)
        self.assertIsNone(p.poll())  # discovers loss and resubmits to b
        self.assertEqual(p.worker, "b")
        self.assertIsNone(p.poll())  # still running on b
        b.finish(p.sandbox_id, exit_code=0, log="done on b\n")
        self.assertEqual(p.poll(), 0)
        self.assertIn("retrying on another worker", log.getvalue())
        self.assertEqual(len(b.submitted), 1)

    def test_all_workers_unavailable_raises(self):
        pool = self._pool(FakeWorker("a", health_error="down"), FakeWorker("b", health_error="down"))
        with self.assertRaises(SandboxUnavailableError):
            SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(), timeout_s=60)

    def test_all_workers_lost_midrun_raises_unavailable(self):
        a = FakeWorker("a")
        pool = self._pool(a)
        p = SandboxProcess(pool, "bulk", {"bulk_config.json": b"{}"}, {}, _LogSink(),
                           timeout_s=60, cpus=2, mem_limit_mb=512)
        a.statuses[p.sandbox_id] = SandboxError("lost", status_code=404)
        with self.assertRaises(SandboxUnavailableError):
            p.poll()

    def test_requeue_inflight_jobs_on_startup(self):
        tmp = tempfile.mkdtemp(prefix="requeue-test-")
        old_jobs, old_q = server.JOBS_DIR, server.job_queue
        try:
            server.JOBS_DIR = tmp
            server.job_queue = queue.Queue()
            for jid, status in [("run1", "running"), ("queued1", "queued"), ("done1", "done")]:
                server.write_status(jid, {"id": jid, "status": status,
                                          "progress": {"stage": "running", "server": "jlp"},
                                          "error": "old"})
            n = server.requeue_inflight_jobs()
            self.assertEqual(n, 2)
            items = []
            while not server.job_queue.empty():
                items.append(server.job_queue.get_nowait())
            self.assertEqual(sorted(items), ["queued1", "run1"])
            r = server.read_status("run1")
            self.assertEqual(r["status"], "queued")
            self.assertIsNone(r["error"])
            self.assertIn("requeued", r["progress"]["detail"])
            self.assertNotIn("server", r["progress"])
            self.assertEqual(server.read_status("done1")["status"], "done")
        finally:
            server.JOBS_DIR, server.job_queue = old_jobs, old_q
            shutil.rmtree(tmp, ignore_errors=True)

    def test_sandbox_server_progress_tracks_worker_and_failover(self):
        class Proc:
            is_sandbox = True
            worker = "priti"

        proc = Proc()
        status = {"progress": {"stage": "running"}}
        server._record_sandbox_server(status, proc)
        self.assertEqual(status["progress"]["server"], "priti")
        proc.worker = "jeanlucpackard"
        server._record_sandbox_server(status, proc)
        self.assertEqual(status["progress"]["server"], "jeanlucpackard")

        class LocalProc:
            pid = 1

        server._record_sandbox_server(status, LocalProc())
        self.assertEqual(status["progress"]["server"], "jeanlucpackard")
        server._clear_progress_server(status)
        self.assertNotIn("server", status["progress"])

    def test_server_parser_and_client_factory(self):
        raw = "jlp|http://100.64.0.1:8788|t1;server2|http://100.64.0.2:8788|t2"
        workers, err = server.parse_sandbox_workers(raw)
        self.assertIsNone(err)
        self.assertEqual([w["name"] for w in workers], ["jlp", "server2"])
        self.assertEqual(workers[1]["token"], "t2")
        workers2, err2 = server.parse_sandbox_workers("a|http://x:8788;b|http://y:8788", token_default="shared")
        self.assertIsNone(err2)
        self.assertEqual({w["name"]: w["token"] for w in workers2}, {"a": "shared", "b": "shared"})
        js = json.dumps([{"name": "j", "url": "http://j:8788/", "token": "t"}])
        workers3, err3 = server.parse_sandbox_workers(js)
        self.assertIsNone(err3)
        self.assertEqual(workers3[0]["url"], "http://j:8788")
        for bad in ("dup|http://a:1|t;dup|http://b:1|t", "onlyname|http://a:1", "a|ftp://x|t", "x|http://a:1"):
            w, e = server.parse_sandbox_workers(bad)
            self.assertEqual(w, [])
            self.assertIsNotNone(e)
        with mock.patch.object(server, "SANDBOX_WORKERS", workers), \
             mock.patch.object(server, "SANDBOX_CONFIG_ERROR", None), \
             mock.patch.object(server, "SANDBOX_URL", ""), \
             mock.patch.object(server, "_SANDBOX_CLIENT", None):
            c = server._get_sandbox_client()
            self.assertIsInstance(c, SandboxPool)
            self.assertEqual(len(c), 2)
        with mock.patch.object(server, "SANDBOX_WORKERS", [workers[0]]), \
             mock.patch.object(server, "SANDBOX_CONFIG_ERROR", None), \
             mock.patch.object(server, "SANDBOX_URL", ""), \
             mock.patch.object(server, "_SANDBOX_CLIENT", None):
            c1 = server._get_sandbox_client()
            self.assertIsInstance(c1, SandboxClient)
            self.assertEqual(c1.worker_name, "jlp")


class _LogSink(io.StringIO):
    pass


class ServerSandboxHelperTests(unittest.TestCase):
    def test_spatial_config_maps_paths_into_work(self):
        tmp = tempfile.mkdtemp(prefix="sandbox-spatial-")
        old = server.DEFAULT_SPATIAL_PRESET
        try:
            spec = {"n_founders": 3, "arrangement": {"kind": "preset", "preset": "follicle_slice2d"}}
            cfg_path = server.build_spatial_config(spec, tmp, "jobX", os.path.join(tmp, "out"), sandbox=True)
            with open(cfg_path, encoding="utf-8") as cfgf:
                txt = cfgf.read()
            self.assertIn('"outdir" => "/work/output"', txt)
            self.assertIn('"template_csv" => "/opt/bcell/julia/templates/follicle_slice2d.csv"', txt)
            # Custom arrangements write a host template only for input packaging;
            # the container config points at the container work path.
            spec2 = {"n_founders": 2, "arrangement": {"kind": "custom", "dim": 2, "points": [[1, 2, 0, "Tfh"]]}}
            cfg2 = server.build_spatial_config(spec2, tmp, "jobY", os.path.join(tmp, "out2"), sandbox=True)
            with open(cfg2, encoding="utf-8") as cfgf:
                txt2 = cfgf.read()
            self.assertIn('"template_csv" => "/work/custom_template.csv"', txt2)
            self.assertTrue(os.path.isfile(os.path.join(tmp, "custom_template.csv")))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_env_and_input_mapping(self):
        tmp = tempfile.mkdtemp(prefix="sandbox-inputs-")
        try:
            jd = os.path.join(tmp, "job1")
            md = os.path.join(jd, "moduleDefinitionFiles", "BCR")
            os.makedirs(md)
            with open(os.path.join(md, "reactions.csv"), "w") as f:
                f.write("reaction\n")
            with open(os.path.join(jd, "custom_callbacks.jl"), "w") as f:
                f.write("# callback\n")
            with open(os.path.join(jd, "bulk_config.json"), "w") as f:
                f.write('{"seed":123}')
            files = server._sandbox_input_files(jd, os.path.join(jd, "bulk_config.json"), "bulk_config.json")
            self.assertIn("bulk_config.json", files)
            self.assertIn("moduleDefinitionFiles/BCR/reactions.csv", files)
            self.assertIn("custom_callbacks.jl", files)
            env = server._sandbox_env({
                "BCELL_MODEL_MODULES_DIR": os.path.join(jd, "moduleDefinitionFiles"),
                "BCELL_CALLBACKS_FILE": os.path.join(jd, "custom_callbacks.jl"),
                "JULIA_NUM_THREADS": "2",
                "SECRET": "not-forwarded",
            }, jd)
            self.assertEqual(env["BCELL_MODEL_MODULES_DIR"], "/work/moduleDefinitionFiles")
            self.assertEqual(env["BCELL_CALLBACKS_FILE"], "/work/custom_callbacks.jl")
            self.assertEqual(env["JULIA_NUM_THREADS"], "2")
            self.assertNotIn("SECRET", env)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
