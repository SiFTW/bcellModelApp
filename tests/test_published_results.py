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

_TEST_ROOT = None
_ORIG_RUNTIME_DIRS = {}


def setUpModule():
    """Keep all test materialization inside a temporary runtime data root."""
    global _TEST_ROOT
    _TEST_ROOT = tempfile.mkdtemp(prefix="bcell-published-tests-")
    for name, sub in (("RESULTS_DIR", "results"), ("JOBS_DIR", "jobs"), ("MODELS_DIR", "models")):
        _ORIG_RUNTIME_DIRS[name] = getattr(server, name)
        d = os.path.join(_TEST_ROOT, sub)
        os.makedirs(d, exist_ok=True)
        setattr(server, name, d)


def tearDownModule():
    for name, old in _ORIG_RUNTIME_DIRS.items():
        setattr(server, name, old)
    if _TEST_ROOT:
        shutil.rmtree(_TEST_ROOT, ignore_errors=True)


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

    def test_catalog_groups_vareli_and_jayawant_into_multi_condition_runs(self):
        cat = server.load_published_results_catalog()
        by_paper = {p.get("id"): p for p in cat["papers"]}
        self.assertEqual(set(by_paper), {"norris-2024", "vareli-2025", "jayawant-2023"})
        self.assertEqual(sum(len(p["entries"]) for p in cat["papers"]), 6)

        v = by_paper["vareli-2025"]
        self.assertIn("Vareli et al. 2025", v["heading"])
        self.assertEqual([e["id"] for e in v["entries"]], ["vareli-2025-fig7d", "vareli-2025-fig6ab"])
        v7 = v["entries"][0]["builder_config"]
        self.assertEqual(v7["model_id"], "vareli-2025-bcr-tlr-nfkb")
        self.assertEqual(v7["mode"], "bulk")
        self.assertEqual(v7["n_founders"], 25)
        self.assertEqual(v7["duration_h"], 24.0)
        self.assertEqual(v7["step_min"], 5.0)
        self.assertEqual(v7["pre_sim_time_min"], 60000.0)
        self.assertEqual(v7["rng_mode"], "legacy")
        self.assertEqual(v7["param_draw_mode"], "distributed")
        self.assertFalse(v7["zero_myd88"])
        self.assertTrue(v7["store_all_species"])
        self.assertNotIn("condition_name", v7)
        self.assertEqual([c["name"] for c in v7["conditions"]], ["RIVA in spleen (WT)", "RIVA in eKO", "RIVA in aMut"])
        self.assertEqual(v7["conditions"][0]["curves"]["NIK"]["TC"], [[0.0, 0.9], [100000.0, 0.9]])
        self.assertIn("IKK_activity", v7["conditions"][0]["curves"])
        targets = [c["treatment"]["targets"] for c in v7["conditions"]]
        self.assertEqual(targets, [
            [["kmax_IkBeSynth-NFkB", 10.0]],
            [["kmax_IkBeSynth-NFkB", 0.0]],
            [["kmax_IkBeSynth-NFkB", 10.0], ["k1_IkBaSynth-NFkB", 0.25]],
        ])

        v6 = v["entries"][1]["builder_config"]
        self.assertEqual([c["name"] for c in v6["conditions"]], ["SUDHL8", "RIVA"])
        self.assertEqual(v6["conditions"][0]["curves"]["BCR"]["TC"], [[0.0, 0.005], [100000.0, 0.005]])
        self.assertEqual(v6["conditions"][1]["curves"]["BCR"]["TC"], [[0.0, 0.0], [100000.0, 0.0]])
        self.assertEqual(len(v6["conditions"][0]["curves"]["NIK"]["TC"]), 1441)
        self.assertEqual(v6["conditions"][0]["treatment"]["targets"], [["k1_MYD88SELFACTIVATION-TLR", 0.0], ["k1_IkBdRelA50Ass-NFkB", 0.1]])
        draws = v6["founder_draws"]
        self.assertEqual(len(draws), 51)
        self.assertEqual(len(draws[0]), 25)
        self.assertAlmostEqual(draws[0][0], 0.77622765, places=6)

        j = by_paper["jayawant-2023"]
        self.assertIn("Jayawant et al. 2023", j["heading"])
        self.assertEqual(len(j["entries"]), 1)
        j5 = j["entries"][0]["builder_config"]
        self.assertEqual(j5["model_id"], "jayawant-2023-bcr-tlr-nfkb")
        self.assertEqual(j5["mode"], "bulk")
        self.assertEqual(j5["n_founders"], 25)
        self.assertEqual(j5["duration_h"], 8.0)
        self.assertEqual(j5["step_min"], 1.0)
        self.assertEqual(j5["pre_sim_time_min"], 100000.0)
        self.assertEqual(j5["rng_mode"], "julia18")
        self.assertEqual(j5["param_draw_mode"], "distributed")
        self.assertFalse(j5["zero_myd88"])
        self.assertEqual([c["name"] for c in j5["conditions"]], [
            "U2932R1_noMuts_TLR", "U2932R2_noMuts_TLR",
            "U2932R1_TAK1muts_TLR", "U2932R2_TAK1muts_TLR",
            "HBL1_noMuts_TLR", "HBL1_myd88_Muts_TLR",
            "HBL1_CD79B_Muts_TLR", "HBL1_myd88CD79B_Muts_TLR",
            "RIVA_TLR",
        ])
        c0 = j5["conditions"][0]
        self.assertEqual(c0["curves"]["TLR"]["TC"], [[0.0, 0.0], [10.0, 0.0], [10.0, 100.0], [30.0, 100.0], [30.0, 0.0], [480.0, 0.0]])
        byname = {c["name"]: c for c in j5["conditions"]}
        self.assertEqual(byname["HBL1_CD79B_Muts_TLR"]["curves"]["BCR"]["TC"], [[0.0, 0.05], [100000.0, 0.05]])
        self.assertEqual(byname["HBL1_myd88_Muts_TLR"]["treatment"]["targets"], [["k1_RelASynth-NFkB", 0.6], ["k1_MYD88SELFACTIVATION-TLR", 10.0]])
        riva = byname["RIVA_TLR"]
        self.assertEqual(riva["curves"]["BCR"]["SS"], [[0.0, 0.0], [100000.0, 0.0]])
        self.assertEqual(riva["curves"]["BCR"]["TC"], [[0.0, 0.0], [100000.0, 0.0]])
        self.assertEqual(riva["treatment"]["targets"], [["k1_RelASynth-NFkB", 0.4]])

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

    def test_existing_exact_result_detection_matches_multi_condition_job(self):
        tmp = tempfile.mkdtemp(prefix="published-bulk-test-")
        old_results, old_jobs = server.RESULTS_DIR, server.JOBS_DIR
        try:
            server.RESULTS_DIR = os.path.join(tmp, "results")
            server.JOBS_DIR = os.path.join(tmp, "jobs")
            os.makedirs(server.RESULTS_DIR); os.makedirs(server.JOBS_DIR)
            cat = server.load_published_results_catalog()
            entry = next(e for e in next(p for p in cat["papers"] if p["id"] == "vareli-2025")["entries"]
                         if e["id"] == "vareli-2025-fig6ab")
            bc = entry["builder_config"]
            self.assertIsNone(server._published_existing_result(entry))
            spec = {
                "name": bc["job_name"], "model_id": bc["model_id"], "mode": "bulk", "run_type": "bulk",
                "n_founders": bc["n_founders"], "divCV": bc["divCV"], "duration_h": bc["duration_h"],
                "seed": bc["seed"], "screen": bc["screen"], "store_all_species": bc["store_all_species"],
                "step_min": bc["step_min"], "pre_sim_time_min": bc["pre_sim_time_min"],
                "rng_mode": bc["rng_mode"], "param_draw_mode": bc["param_draw_mode"],
                "zero_myd88": bc["zero_myd88"], "max_gens": bc["max_gens"],
                "initial_conditions": bc["initial_conditions"], "founder_draws": bc["founder_draws"],
                "conditions": [
                    {"name": c["name"], "curves": c["curves"], "treatment": c["treatment"], "mutations": c["mutations"]}
                    for c in bc["conditions"]
                ],
            }
            status = {
                "id": "jobtest1", "status": "done", "name": bc["job_name"],
                "spec": spec, "result_slugs": ["job-jobtest1-c1", "job-jobtest1-c2"],
                "result_slug": "job-jobtest1-c1", "created": "2026-12-19T00:00:00",
            }
            server.write_status("jobtest1", status)
            got = server._published_existing_result(entry)
            self.assertIsNotNone(got)
            self.assertEqual(got["url"], "#/job/jobtest1")
            self.assertEqual(got["slug"], "job-jobtest1-c1")
            # Changing one condition curve/treatment stops matching.
            spec2 = json.loads(json.dumps(spec))
            spec2["conditions"][0]["curves"]["BCR"]["TC"] = [[0.0, 0.0], [100000.0, 0.0]]
            server.write_status("jobtest1", dict(status, spec=spec2))
            self.assertIsNone(server._published_existing_result(entry))
            # Changing founder draws (saved realization) also stops matching.
            spec3 = json.loads(json.dumps(spec))
            spec3["founder_draws"][0][0] += 0.01
            server.write_status("jobtest1", dict(status, spec=spec3))
            self.assertIsNone(server._published_existing_result(entry))
            # Different condition list must not match either.
            spec4 = json.loads(json.dumps(spec))
            spec4["conditions"] = spec4["conditions"][:1]
            server.write_status("jobtest1", dict(status, spec=spec4))
            self.assertIsNone(server._published_existing_result(entry))
        finally:
            server.RESULTS_DIR, server.JOBS_DIR = old_results, old_jobs
            shutil.rmtree(tmp, ignore_errors=True)

    def test_result_model_capability_flags(self):
        server.ensure_builtin_models()
        for mid, cc, apop in [
            ("tf7-combined", True, True),
            ("norris-legacy-multiscale", True, True),
            ("vareli-2025-bcr-tlr-nfkb", False, False),
            ("jayawant-2023-bcr-tlr-nfkb", False, False),
        ]:
            meta = {"model_id": mid}
            server._enrich_result_model_capabilities("unknown-slug", meta)
            self.assertEqual(meta["has_cellcycle"], cc, mid)
            self.assertEqual(meta["has_apoptosis"], apop, mid)
            self.assertEqual(meta["model_id"], mid)

    def test_builtin_published_results_materialize_for_featured_tray_and_results_list(self):
        tmp = tempfile.mkdtemp(prefix="published-builtin-test-")
        old_results = server.RESULTS_DIR
        old_flag = server._PUBLISHED_REPRO_ENSURED
        try:
            server.RESULTS_DIR = tmp
            server._PUBLISHED_REPRO_ENSURED = False
            stale_slug = "jayawant-2023-fig5-riva-tlr-tlr"
            stale_dir = os.path.join(tmp, stale_slug)
            os.makedirs(stale_dir)
            stale_meta = {"slug": stale_slug, "title": "Stale RIVA",
                          "source": "Built-in published reproduction — old"}
            with open(os.path.join(stale_dir, "metadata.json"), "w", encoding="utf-8") as f:
                json.dump(stale_meta, f)
            with open(os.path.join(tmp, "results_index.json"), "w", encoding="utf-8") as f:
                json.dump([stale_meta], f)
            metas = server.ensure_builtin_published_results(force=True)
            self.assertEqual(len(metas), 14)
            by_slug = {m["slug"]: m for m in metas}
            self.assertIn("vareli-2025-fig7d-riva-in-spleen-wt", by_slug)
            self.assertIn("vareli-2025-fig6ab-sudhl8", by_slug)
            self.assertIn("jayawant-2023-fig5-hbl1-nomuts-tlr", by_slug)
            self.assertIn("jayawant-2023-fig5-riva-tlr", by_slug)
            self.assertNotIn(stale_slug, by_slug)
            self.assertFalse(os.path.isdir(stale_dir))
            for slug, meta in by_slug.items():
                rdir = os.path.join(tmp, slug)
                self.assertTrue(os.path.isfile(os.path.join(rdir, "metadata.json")), slug)
                self.assertTrue(os.path.isfile(os.path.join(rdir, "series.csv")), slug)
                self.assertTrue(os.path.isfile(os.path.join(rdir, "species_series.csv")), slug)
                self.assertTrue(os.path.isfile(os.path.join(rdir, "job_spec.json")), slug)
                self.assertEqual(meta["kind"], "bulk")
                self.assertTrue(meta["reproduction"]["featured"])
                self.assertEqual(len(meta["reproduction"]["condition_slugs"]), meta["reproduction"]["n_conditions"])
            with open(os.path.join(tmp, "results_index.json"), encoding="utf-8") as f:
                idx = json.load(f)
            self.assertEqual(len(idx), 14)
            # Built-in published rows are detected for the catalogue entries and link to all conditions.
            cat = server.load_published_results_catalog()
            entry = next(e for e in next(p for p in cat["papers"] if p["id"] == "vareli-2025")["entries"]
                         if e["id"] == "vareli-2025-fig7d")
            got = server._published_existing_result(entry)
            self.assertIsNotNone(got)
            self.assertTrue(got["url"].startswith("#/compare?runs="))
            self.assertEqual(len(got["result_slugs"]), 3)
            # Stored job spec is recoverable for recreate/repro/repro notebook.
            spec, _jid = server._load_job_spec("vareli-2025-fig6ab-sudhl8")
            self.assertEqual(spec["model_id"], "vareli-2025-bcr-tlr-nfkb")
            self.assertEqual(spec["condition_name"], "SUDHL8")
            self.assertEqual(len(spec["founder_draws"]), 51)
        finally:
            server.RESULTS_DIR = old_results
            server._PUBLISHED_REPRO_ENSURED = old_flag
            shutil.rmtree(tmp, ignore_errors=True)

    def test_builtin_published_bundles_include_individual_steady_cells(self):
        import csv as _csv
        import gzip as _gzip
        import io as _io
        base = os.path.join(APP_ROOT, "data", "published_results", "reproduced")
        checked = 0
        for fn in ("jayawant-2023-fig5.json.gz", "vareli-2025-fig7d.json.gz", "vareli-2025-fig6ab.json.gz"):
            with _gzip.open(os.path.join(base, fn), "rt", encoding="utf-8") as f:
                bundle = json.load(f)
            for cond in bundle["conditions"]:
                self.assertIn("steady_cells.csv", cond["files"], cond["slug"])
                cells = list(_csv.DictReader(_io.StringIO(cond["files"]["steady_cells.csv"])))
                self.assertEqual(len(cells), 25, cond["slug"])
                series = list(_csv.DictReader(_io.StringIO(cond["files"]["species_series.csv"])))
                key = "RelAnp50n"
                self.assertIn(key, cells[0], cond["slug"])
                vals = [float(r[key]) for r in cells]
                self.assertAlmostEqual(sum(vals) / len(vals), float(series[0]["mean_" + key]), places=4)
                checked += 1
        self.assertEqual(checked, 14)

    def test_jayawant_builtin_reference_curves_match_figure5_ordering(self):
        import csv as _csv
        import gzip as _gzip
        import io as _io
        bundle_path = os.path.join(APP_ROOT, "data", "published_results", "reproduced", "jayawant-2023-fig5.json.gz")
        with _gzip.open(bundle_path, "rt", encoding="utf-8") as f:
            bundle = json.load(f)
        peaks = {}
        for cond in bundle["conditions"]:
            rows = list(_csv.DictReader(_io.StringIO(cond["files"]["series.csv"])))
            y = [float(r["mean_RelAnp50n"]) for r in rows]
            peaks[cond["metadata"]["condition"]] = max(v / y[0] for v in y)
        self.assertAlmostEqual(peaks["RIVA_TLR"], 2.634228811, places=5)
        # Figure 5B: RIVA is the lowest no-mutation response.
        self.assertLess(peaks["RIVA_TLR"], min(peaks["U2932R1_noMuts_TLR"], peaks["U2932R2_noMuts_TLR"], peaks["HBL1_noMuts_TLR"]))
        # Figure 5E: RIVA is the highest response once mutations are included.
        self.assertGreater(peaks["RIVA_TLR"], max(peaks["U2932R1_TAK1muts_TLR"], peaks["U2932R2_TAK1muts_TLR"], peaks["HBL1_myd88CD79B_Muts_TLR"]))
        self.assertNotIn("RIVA_TLR_TLR", peaks)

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

    def test_builtin_bundle_configs_are_portable_and_match_job_specs(self):
        import gzip as _gzip
        keys = ("n_founders", "divCV", "duration_h", "seed", "screen", "step_min",
                "pre_sim_time_min", "rng_mode", "param_draw_mode", "zero_myd88")
        base = os.path.join(APP_ROOT, "data", "published_results", "reproduced")
        for fn in ("jayawant-2023-fig5.json.gz", "vareli-2025-fig7d.json.gz", "vareli-2025-fig6ab.json.gz"):
            with _gzip.open(os.path.join(base, fn), "rt", encoding="utf-8") as f:
                bundle = json.load(f)
            for cond in bundle["conditions"]:
                files = cond["files"]
                raw_cfg = files["config.json"]
                self.assertNotIn("/home/", raw_cfg, cond["slug"])
                cfg = json.loads(raw_cfg)
                spec = json.loads(files["job_spec.json"])
                self.assertEqual(cfg.get("model_modules_dir"), "data/published_models/" + spec["model_id"])
                for key in keys:
                    if key in spec:
                        self.assertEqual(cfg.get(key), spec[key], (cond["slug"], key))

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
