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
        by_paper = {p.get("id"): p for p in papers}
        self.assertIn("norris-2024", by_paper)
        self.assertIn("vareli-2025", by_paper)
        self.assertIn("jayawant-2023", by_paper)
        paper = by_paper["norris-2024"]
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

    def test_catalog_includes_vareli_and_jayawant_close_reproductions(self):
        cat = server.load_published_results_catalog()
        by_paper = {p.get("id"): p for p in cat["papers"]}
        v = by_paper["vareli-2025"]
        self.assertIn("Vareli et al. 2025", v["heading"])
        self.assertEqual([e["id"] for e in v["entries"]], [
            "vareli-2025-fig7d-wt",
            "vareli-2025-fig7d-ikbe-ko",
            "vareli-2025-fig7d-ikba-mut",
        ])
        for e in v["entries"]:
            bc = e["builder_config"]
            self.assertEqual(bc["model_id"], "vareli-2025-bcr-tlr-nfkb")
            self.assertEqual(bc["mode"], "bulk")
            self.assertEqual(bc["n_founders"], 25)
            self.assertEqual(bc["duration_h"], 24.0)
            self.assertEqual(bc["step_min"], 5.0)
            self.assertEqual(bc["pre_sim_time_min"], 60000.0)
            self.assertEqual(bc["rng_mode"], "legacy")
            self.assertEqual(bc["param_draw_mode"], "distributed")
            self.assertFalse(bc["zero_myd88"])
            self.assertTrue(bc["store_all_species"])
            self.assertEqual(bc["curves"]["NIK"]["TC"], [[0.0, 0.9], [100000.0, 0.9]])
            self.assertIn("IKK_activity", bc["curves"])
            self.assertEqual(e["match"]["kind"], "bulk")
        targets = {e["id"]: e["builder_config"]["treatment"]["targets"] for e in v["entries"]}
        self.assertEqual(targets["vareli-2025-fig7d-wt"], [["kmax_IkBeSynth-NFkB", 10.0]])
        self.assertEqual(targets["vareli-2025-fig7d-ikbe-ko"], [["kmax_IkBeSynth-NFkB", 0.0]])
        self.assertEqual(targets["vareli-2025-fig7d-ikba-mut"], [["kmax_IkBeSynth-NFkB", 10.0], ["k1_IkBaSynth-NFkB", 0.25]])

        j = by_paper["jayawant-2023"]
        self.assertIn("Jayawant et al. 2023", j["heading"])
        self.assertEqual(len(j["entries"]), 9)
        conds = [e["builder_config"]["condition_name"] for e in j["entries"]]
        self.assertEqual(conds, [
            "U2932R1_noMuts_TLR", "U2932R2_noMuts_TLR",
            "U2932R1_TAK1muts_TLR", "U2932R2_TAK1muts_TLR",
            "HBL1_noMuts_TLR", "HBL1_myd88_Muts_TLR",
            "HBL1_CD79B_Muts_TLR", "HBL1_myd88CD79B_Muts_TLR",
            "RIVA_TLR_TLR",
        ])
        for e in j["entries"]:
            bc = e["builder_config"]
            self.assertEqual(bc["model_id"], "jayawant-2023-bcr-tlr-nfkb")
            self.assertEqual(bc["mode"], "bulk")
            self.assertEqual(bc["n_founders"], 25)
            self.assertEqual(bc["duration_h"], 8.0)
            self.assertEqual(bc["step_min"], 1.0)
            self.assertEqual(bc["pre_sim_time_min"], 100000.0)
            self.assertEqual(bc["rng_mode"], "julia18")
            self.assertEqual(bc["param_draw_mode"], "distributed")
            self.assertFalse(bc["zero_myd88"])
            self.assertEqual(bc["curves"]["TLR"]["TC"], [[0.0, 0.0], [10.0, 0.0], [10.0, 100.0], [30.0, 100.0], [30.0, 0.0], [480.0, 0.0]])
            self.assertEqual(e["match"]["kind"], "bulk")
        hbl1 = {e["builder_config"]["condition_name"]: e["builder_config"] for e in j["entries"]}
        self.assertEqual(hbl1["HBL1_CD79B_Muts_TLR"]["curves"]["BCR"]["TC"], [[0.0, 0.05], [100000.0, 0.05]])
        self.assertEqual(hbl1["HBL1_myd88_Muts_TLR"]["treatment"]["targets"], [["k1_RelASynth-NFkB", 0.6], ["k1_MYD88SELFACTIVATION-TLR", 10.0]])

    def test_bulk_model_manifests_and_defaults(self):
        for mid, expected in [
            ("vareli-2025-bcr-tlr-nfkb", {"step_min": 5.0, "pre_sim_time_min": 60000.0, "rng_mode": "legacy"}),
            ("jayawant-2023-bcr-tlr-nfkb", {"step_min": 1.0, "pre_sim_time_min": 100000.0, "rng_mode": "julia18"}),
        ]:
            base = os.path.join(APP_ROOT, "data", "published_models", mid)
            with open(os.path.join(base, "manifest.json"), encoding="utf-8") as mf:
                man = json.load(mf)
            self.assertEqual(man["modules"], ["BCR", "TLR", "NFkB"])
            self.assertTrue(man["skip_param_overrides"])
            self.assertEqual(man["signal_parameters"]["IKK_activity"], "ikk1_ikkactivity-NFkB")
            for k, v in expected.items():
                self.assertEqual(man["bulk_defaults"][k], v)
            self.assertEqual(man["bulk_defaults"]["param_draw_mode"], "distributed")
            self.assertFalse(man["bulk_defaults"]["zero_myd88"])
            for mod in man["modules"] + [man["linking"]]:
                for fn in ("reactions.csv", "parameters.csv", "rateLaws.csv"):
                    self.assertTrue(os.path.isfile(os.path.join(base, mod, fn)))
        with open(os.path.join(APP_ROOT, "data", "published_models", "jayawant-2023-bcr-tlr-nfkb", "manifest.json"), encoding="utf-8") as mf:
            man = json.load(mf)
        spec = {"model_id": "jayawant-2023-bcr-tlr-nfkb", "step_min": 2.0}
        self.assertTrue(server._apply_model_bulk_defaults(spec, man))
        self.assertEqual(spec["step_min"], 2.0)  # explicit spec wins
        self.assertEqual(spec["pre_sim_time_min"], 100000.0)
        self.assertEqual(spec["rng_mode"], "julia18")
        self.assertEqual(spec["initial_conditions"]["MYD88"], 0.1)

    def test_existing_exact_result_detection_for_bulk_entry(self):
        tmp = tempfile.mkdtemp(prefix="published-bulk-test-")
        old_results = server.RESULTS_DIR
        try:
            server.RESULTS_DIR = tmp
            cat = server.load_published_results_catalog()
            entry = next(e for e in next(p for p in cat["papers"] if p["id"] == "jayawant-2023")["entries"]
                         if e["builder_config"]["condition_name"] == "HBL1_noMuts_TLR")
            self.assertIsNone(server._published_existing_result(entry))
            rdir = os.path.join(tmp, "bulk-rerun")
            os.makedirs(rdir)
            meta = {
                "slug": "bulk-rerun", "title": "HBL1 rerun", "kind": "bulk",
                "model_id": "jayawant-2023-bcr-tlr-nfkb",
                "condition_name": "HBL1_noMuts_TLR", "treatment": "HBL1_noMuts_TLR",
                "n_founders": 25, "duration_h": 8.0, "seed": 123, "divCV": 0.0,
                "screened": False, "created": "2026-12-19T00:00:00",
            }
            with open(os.path.join(rdir, "metadata.json"), "w") as f:
                json.dump(meta, f)
            got = server._published_existing_result(entry)
            self.assertIsNotNone(got)
            self.assertEqual(got["slug"], "bulk-rerun")
            # Another Jayawant condition must not match this result.
            other = next(e for e in next(p for p in cat["papers"] if p["id"] == "jayawant-2023")["entries"]
                         if e["builder_config"]["condition_name"] == "HBL1_myd88_Muts_TLR")
            self.assertIsNone(server._published_existing_result(other))
        finally:
            server.RESULTS_DIR = old_results
            shutil.rmtree(tmp, ignore_errors=True)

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
