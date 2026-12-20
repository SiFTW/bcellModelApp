"""Regression tests for path validation, statistics and OncoKB state handling."""
import itertools
import json
import os
import shutil
import stat
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if APP_ROOT not in sys.path:
    sys.path.insert(0, APP_ROOT)
import cohort  # noqa: E402
import server  # noqa: E402


class ValidationTests(unittest.TestCase):
    def test_slug_and_model_id_reject_traversal(self):
        for bad in ("", ".", "..", ".hidden", "a/b", "a\\b", "a..b", "x\x00y"):
            self.assertFalse(server.slug_ok(bad), bad)
            self.assertFalse(server.model_id_ok(bad), bad)
        for good in ("job-20261219T120000-abcdef", "bulk-sheet13-div0.072", "norris-c1-chapuy-dfci-2018"):
            self.assertTrue(server.slug_ok(good), good)
        for good in ("tf7-combined", "norris-legacy-multiscale", "my_model-2"):
            self.assertTrue(server.model_id_ok(good), good)

    def test_get_model_rejects_traversal_ids(self):
        self.assertIsNone(server.get_model("../../etc"))
        self.assertIsNone(server.get_model(".."))
        self.assertIsNone(server.get_model(".hidden"))

    def test_job_spec_fallback_when_jobs_dir_missing(self):
        tmp = tempfile.mkdtemp(prefix="job-spec-test-")
        old_results, old_jobs = server.RESULTS_DIR, server.JOBS_DIR
        try:
            server.RESULTS_DIR = os.path.join(tmp, "results")
            server.JOBS_DIR = os.path.join(tmp, "missing-jobs")
            slug = "job-demo"
            rdir = os.path.join(server.RESULTS_DIR, slug)
            os.makedirs(rdir)
            with open(os.path.join(rdir, "job_spec.json"), "w", encoding="utf-8") as f:
                f.write('{"model_id": "tf7-combined"}')
            spec, jid = server._load_job_spec(slug)
            self.assertIsNone(jid)
            self.assertEqual(spec["model_id"], "tf7-combined")
        finally:
            server.RESULTS_DIR, server.JOBS_DIR = old_results, old_jobs
            shutil.rmtree(tmp, ignore_errors=True)


class JobCancelTokenTests(unittest.TestCase):
    def test_cancel_endpoint_requires_per_job_token(self):
        tmp = tempfile.mkdtemp(prefix="cancel-token-")
        old_jobs = server.JOBS_DIR
        old_admin = server.ADMIN_PASSWORD
        srv = None
        try:
            server.JOBS_DIR = tmp
            server.ADMIN_PASSWORD = ""
            jid = "job-cancel-token"
            server.write_status(jid, {"id": jid, "status": "running", "created": "2026-12-20T12:00:00"})
            token = "job-specific-cancel-token"
            server.write_job_cancel_token(jid, token)
            tok_path = server._job_cancel_token_path(jid)
            self.assertEqual(stat.S_IMODE(os.stat(tok_path).st_mode), 0o600)
            with open(os.path.join(tmp, jid, "status.json"), encoding="utf-8") as f:
                self.assertNotIn(token, f.read())

            class QuietHandler(server.Handler):
                def log_message(self, *args):
                    pass

            srv = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
            thread = threading.Thread(target=srv.serve_forever, daemon=True)
            thread.start()
            base = "http://127.0.0.1:%d/api/jobs/%s/cancel" % (srv.server_address[1], jid)

            def post(url, headers=None):
                hdrs = {"Content-Type": "application/json"}
                hdrs.update(headers or {})
                req = urllib.request.Request(url, data=b"{}", headers=hdrs, method="POST")
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        return resp.status, json.load(resp)
                except urllib.error.HTTPError as exc:
                    return exc.code, json.loads(exc.read().decode("utf-8"))

            self.assertEqual(post(base)[0], 403)
            self.assertEqual(post(base, {"X-Cancel-Token": "wrong-token"})[0], 403)
            self.assertEqual(server.read_status(jid)["status"], "running")
            code, body = post(base, {"X-Cancel-Token": token})
            self.assertEqual(code, 200)
            self.assertEqual(body.get("status"), "cancelled")
            self.assertEqual(server.read_status(jid)["status"], "cancelled")

            # Admin password remains an explicit emergency override for legacy jobs.
            server.ADMIN_PASSWORD = "test-admin-password"
            legacy = "job-legacy-cancel"
            server.write_status(legacy, {"id": legacy, "status": "running", "created": "2026-12-20T12:00:01"})
            legacy_url = "http://127.0.0.1:%d/api/jobs/%s/cancel" % (srv.server_address[1], legacy)
            self.assertEqual(post(legacy_url, {"X-Admin-Password": "wrong-password"})[0], 403)
            self.assertEqual(server.read_status(legacy)["status"], "running")
            self.assertEqual(post(legacy_url, {"X-Admin-Password": "test-admin-password"})[0], 200)
            self.assertEqual(server.read_status(legacy)["status"], "cancelled")
        finally:
            if srv is not None:
                srv.shutdown()
                srv.server_close()
            server.JOBS_DIR = old_jobs
            server.ADMIN_PASSWORD = old_admin
            shutil.rmtree(tmp, ignore_errors=True)


class ConcordanceTests(unittest.TestCase):
    def test_tied_event_pairs_are_excluded_and_order_invariant(self):
        times = [1.0, 1.0]
        events = [1, 1]
        risks = [10.0, 1.0]
        self.assertIsNone(cohort._c_index(times, events, risks))
        self.assertIsNone(cohort._c_index(times[::-1], events[::-1], risks[::-1]))

    def test_event_precedes_censoring_at_tied_time(self):
        self.assertEqual(cohort._c_index([1.0, 1.0], [1, 0], [2.0, 1.0]), 1.0)
        self.assertEqual(cohort._c_index([1.0, 1.0], [1, 0], [1.0, 2.0]), 0.0)
        self.assertEqual(cohort._c_index([1.0, 1.0], [1, 0], [1.0, 1.0]), 0.5)

    def test_c_index_permutation_invariant_with_mixed_ties(self):
        times = [1.0, 2.0, 2.0, 3.0, 4.0, 5.0]
        events = [1, 1, 0, 1, 0, 1]
        risks = [0.9, 0.2, 0.8, 0.4, 0.7, 0.1]
        expected = cohort._c_index(times, events, risks)
        self.assertIsNotNone(expected)
        for order in list(itertools.permutations(range(len(times))))[:25]:
            got = cohort._c_index([times[i] for i in order], [events[i] for i in order],
                                  [risks[i] for i in order])
            self.assertAlmostEqual(got, expected, places=12)


class OncoKBTests(unittest.TestCase):
    def test_non_target_variants_reset_stale_filter_flag(self):
        tmp = tempfile.mkdtemp(prefix="oncokb-test-")
        old_datasets = cohort.DATASETS_DIR
        try:
            cohort.DATASETS_DIR = tmp
            dsid = "tiny-oncokb"
            os.makedirs(cohort.dataset_dir(dsid))
            ds = {
                "id": dsid,
                "variants": [
                    {"variant_id": "v1", "gene": "MYD88", "alteration": "p.L265P",
                     "mutation_type": "MISSENSE", "functional": True, "oncokb_keep": False},
                    {"variant_id": "v2", "gene": "UNMAPPEDGENE", "alteration": "p.X1Y",
                     "mutation_type": "MISSENSE", "functional": True,
                     "oncokb": {"oncogenic": "Oncogenic"}, "oncokb_keep": False},
                ],
                "oncokb": {"active": True, "scope": "all"},
            }
            cohort.save_dataset(ds)
            with mock.patch.object(cohort, "_oncokb_fetch", return_value={
                    "oncogenic": "Oncogenic", "mutationEffect": {"knownEffect": "Gain-of-function"}}):
                out = cohort.annotate_oncokb(dsid, "test-key", scope="mapped", apply_filter=True)
            by_id = {v["variant_id"]: v for v in out["variants"]}
            self.assertTrue(by_id["v1"]["oncokb_keep"])
            self.assertTrue(by_id["v1"]["active"])
            self.assertTrue(by_id["v2"]["oncokb_keep"])
            self.assertTrue(by_id["v2"]["active"])
        finally:
            cohort.DATASETS_DIR = old_datasets
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
