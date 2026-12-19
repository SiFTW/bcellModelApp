"""Tests for the verified published-result reproduction catalog and detection."""
import json
import os
import shutil
import sys
import tempfile
import unittest

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if APP_ROOT not in sys.path:
    sys.path.insert(0, APP_ROOT)
import server  # noqa: E402


class PublishedResultsCatalogTests(unittest.TestCase):
    def test_catalog_groups_verified_norris_results(self):
        cat = server.load_published_results_catalog()
        self.assertEqual(cat.get("schema"), 1)
        papers = cat.get("papers") or []
        self.assertEqual(len(papers), 1)
        paper = papers[0]
        self.assertIn("Norris et al. 2024", paper["heading"])
        entries = paper["entries"]
        self.assertEqual([e["id"] for e in entries], [
            "norris-c1-chapuy-dfci-2018",
            "norris-c2-lacy-2020",
            "norris-c4-msk-impact-2024",
        ])
        by_id = {e["id"]: e for e in entries}
        self.assertEqual(by_id["norris-c1-chapuy-dfci-2018"]["builder_config"]["n_founders"], 100)
        self.assertEqual(by_id["norris-c2-lacy-2020"]["builder_config"]["n_founders"], 1)
        self.assertEqual(by_id["norris-c4-msk-impact-2024"]["builder_config"]["n_founders"], 1)
        for e in entries:
            cfg = e["builder_config"]
            self.assertEqual(cfg["model_id"], "norris-legacy-multiscale")
            self.assertEqual(cfg["mode"], "cohort")
            self.assertEqual(cfg["cohort_dataset_id"], e["dataset_id"])
            self.assertEqual(cfg["duration_h"], 6.0)
            self.assertEqual(cfg["seed"], 123)
            self.assertAlmostEqual(cfg["divCV"], 0.11)
            self.assertFalse(cfg["screen"])
            self.assertTrue(cfg["store_all_species"])
            self.assertTrue(cfg["oncokb"]["enabled"])
            self.assertNotIn("api_key", cfg["oncokb"])
            self.assertIn("IKK_activity", cfg["curves"])
            pts = cfg["curves"]["IKK_activity"]["TC"]
            self.assertGreater(len(pts), 300)
            self.assertAlmostEqual(pts[0][1], 0.0)
            self.assertGreater(pts[-1][1], 70.0)

    def test_builtin_legacy_model_manifest_order_and_flags(self):
        path = os.path.join(APP_ROOT, "data", "published_models", "norris-legacy-multiscale", "manifest.json")
        with open(path, encoding="utf-8") as f:
            man = json.load(f)
        self.assertEqual(man["modules"], ["NFkB", "cellCycle", "apoptosis", "differentiation"])
        self.assertTrue(man["skip_param_overrides"])
        self.assertTrue(man["distribute_mutated"])
        for mod in man["modules"] + [man["linking"]]:
            for fn in ("reactions.csv", "parameters.csv", "rateLaws.csv"):
                self.assertTrue(os.path.isfile(os.path.join(APP_ROOT, "data", "published_models", "norris-legacy-multiscale", mod, fn)))

    def test_existing_exact_result_detection_prefers_builtin_and_matches_rerun(self):
        tmp = tempfile.mkdtemp(prefix="published-results-test-")
        old_results = server.RESULTS_DIR
        try:
            server.RESULTS_DIR = tmp
            entry = server.load_published_results_catalog()["papers"][0]["entries"][0]
            # No results directory content yet.
            self.assertIsNone(server._published_existing_result(entry))
            # Builtin/named slug is detected.
            pdir = os.path.join(tmp, entry["result_slug"])
            os.makedirs(pdir)
            meta = {
                "slug": entry["result_slug"], "title": "Built-in C1", "kind": "cohort",
                "model_id": "norris-legacy-multiscale", "dataset_id": entry["dataset_id"],
                "n_founders": 100, "duration_h": 6.0, "seed": 123, "divCV": 0.11,
                "screened": False, "n_patients": 112, "n_failed": 0, "created": "2026-12-19T00:00:00",
            }
            with open(os.path.join(pdir, "metadata.json"), "w") as f:
                json.dump(meta, f)
            got = server._published_existing_result(entry)
            self.assertIsNotNone(got)
            self.assertEqual(got["slug"], entry["result_slug"])
            self.assertEqual(got["url"], "#/run/" + entry["result_slug"])
            # A separate rerun with the same exact setup is also detected if built-in is absent.
            shutil.rmtree(pdir)
            rdir = os.path.join(tmp, "cohort-rerun1")
            os.makedirs(rdir)
            rerun_meta = dict(meta, slug="cohort-rerun1", title="Rerun C1", created="2026-12-20T00:00:00")
            with open(os.path.join(rdir, "metadata.json"), "w") as f:
                json.dump(rerun_meta, f)
            with open(os.path.join(tmp, "results_index.json"), "w") as f:
                json.dump([{"slug": "cohort-rerun1"}], f)
            got = server._published_existing_result(entry)
            self.assertIsNotNone(got)
            self.assertEqual(got["slug"], "cohort-rerun1")
            # Non-matching setup is ignored when no exact match exists.
            shutil.rmtree(rdir)
            bad_meta = dict(rerun_meta, slug="cohort-other", n_founders=2, created="2026-12-21T00:00:00")
            odir = os.path.join(tmp, "cohort-other")
            os.makedirs(odir)
            with open(os.path.join(odir, "metadata.json"), "w") as f:
                json.dump(bad_meta, f)
            with open(os.path.join(tmp, "results_index.json"), "w") as f:
                json.dump([{"slug": "cohort-other"}], f)
            self.assertIsNone(server._published_existing_result(entry))
        finally:
            server.RESULTS_DIR = old_results
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
