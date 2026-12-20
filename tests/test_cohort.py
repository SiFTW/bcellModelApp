"""Unit tests for the cohort workflow (stdlib-only, no Julia required)."""
import io
import json
import math
import os
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if APP_ROOT not in sys.path:
    sys.path.insert(0, APP_ROOT)
import cohort  # noqa: E402

_TEST_ROOT = None
_ORIG_RUNTIME_DIRS = {}


def setUpModule():
    """Keep built-in dataset/result materialization out of the checkout."""
    global _TEST_ROOT
    _TEST_ROOT = tempfile.mkdtemp(prefix="bcell-cohort-tests-")
    for name, sub in (("RESULTS_ROOT", "results"), ("DATASETS_DIR", "cohort_datasets")):
        _ORIG_RUNTIME_DIRS[name] = getattr(cohort, name)
        d = os.path.join(_TEST_ROOT, sub)
        os.makedirs(d, exist_ok=True)
        setattr(cohort, name, d)
    _ORIG_RUNTIME_DIRS["_BUILTIN_ENSURED"] = cohort._BUILTIN_ENSURED
    _ORIG_RUNTIME_DIRS["_BUILTIN_DATASETS_ENSURED"] = cohort._BUILTIN_DATASETS_ENSURED
    cohort._BUILTIN_ENSURED = False
    cohort._BUILTIN_DATASETS_ENSURED = False


def tearDownModule():
    for name, old in _ORIG_RUNTIME_DIRS.items():
        setattr(cohort, name, old)
    if _TEST_ROOT:
        shutil.rmtree(_TEST_ROOT, ignore_errors=True)


class CohortParsingTests(unittest.TestCase):
    def _make_tiny_study(self, root):
        os.makedirs(root, exist_ok=True)
        files = {
            "meta_study.txt": "cancer_study_identifier: tiny\nname: Tiny study\n",
            "data_clinical_patient.txt": (
                "#comment\n"
                "PATIENT_ID\tOS_MONTHS\tOS_STATUS\tPFS_MONTHS\tPFS_STATUS\n"
                "P1\t10\t1:DECEASED\t5\t1:Progressed\n"
                "P2\t24\t0:LIVING\t20\t0:Not Progressed\n"
                "P3\t15\t1:DECEASED\t12\t1:Progressed\n"
            ),
            "data_clinical_sample.txt": (
                "#comment\nSAMPLE_ID\tPATIENT_ID\tANY_COO\n"
                "S1\tP1\tABC\nS2\tP2\tGCB\nS3\tP3\tABC\n"
            ),
            "data_mutations.txt": (
                "Hugo_Symbol\tTumor_Sample_Barcode\tVariant_Classification\tHGVSp_Short\tChromosome\tStart_Position\tReference_Allele\tTumor_Seq_Allele2\n"
                "MYD88\tS1\tMissense_Mutation\tp.L265P\t3\t1\tT\tC\n"
                "TP53\tS1\tMissense_Mutation\tp.R175H\t17\t2\tC\tT\n"
                "BCL2\tS2\tMissense_Mutation\tp.N172S\t18\t3\tA\tG\n"
                "UNKNOWN\tS2\tMissense_Mutation\tp.A1V\t1\t4\tA\tG\n"
                "TP53\tS3\tNonsense_Mutation\tp.R213*\t17\t5\tC\tT\n"
                "PTPRC\tS3\tSilent\tp.S1=\t1\t6\tA\tG\n"
            ),
            "data_sv.txt": (
                "Sample_Id\tSite1_Hugo_Symbol\tSite2_Hugo_Symbol\tClass\tEvent_Info\n"
                "S2\tACTB\tMYC\tINTERCHROMOSOMAL_TRANSLOCATION\tTranscript fusion (MYC-ACTB)\n"
            ),
        }
        for name, body in files.items():
            with open(os.path.join(root, name), "w") as f:
                f.write(body)

    def test_tar_parse_frequency_and_survival(self):
        tmp = tempfile.mkdtemp(prefix="cohort-test-")
        try:
            study = os.path.join(tmp, "tiny")
            self._make_tiny_study(study)
            tar_path = os.path.join(tmp, "tiny.tar.gz")
            with tarfile.open(tar_path, "w:gz") as tf:
                tf.add(study, arcname="tiny")
            ds = cohort._parse_study(os.path.join(tmp), "tiny-id", "tiny.tar.gz")
            self.assertEqual(ds["stats"]["n_patients"], 3)
            self.assertEqual(ds["stats"]["n_samples"], 3)
            self.assertEqual(ds["stats"]["raw_mutation_rows"], 7)
            self.assertEqual(ds["stats"]["unique_variants"], 6)
            metrics = {m["id"]: m for m in ds["clinical_metrics"]}
            self.assertIn("OS", metrics)
            self.assertIn("PFS", metrics)
            self.assertEqual(metrics["OS"]["n_valid"], 3)
            self.assertEqual(metrics["OS"]["n_events"], 2)
            p1 = next(p for p in ds["patients"] if p["patient_id"] == "P1")
            self.assertEqual(p1["survival"]["OS"], {"time": 10.0, "event": 1})
            # duplicate-free variant counts (raw rows = 6 MAF + 1 SV, functional = 5 MAF + 1 SV)
            self.assertEqual(ds["stats"]["functional_mutation_rows"], 6)
            for v in ds["variants"]:
                self.assertEqual(v["n_rows"], 1, v.get("gene"))
            # table assignment
            with mock.patch.object(cohort, 'save_dataset', lambda _ds: None):
                cohort._assign_dataset_variants(ds, cohort.load_default_table())
            idx = cohort._build_table_index(cohort.load_default_table())
            unm, summary = cohort._compute_unassigned(ds, idx)
            self.assertEqual([u["gene"] for u in unm], ["UNKNOWN"])
            # Norris grouping: MYD88 + TP53 R175H on P1 map to k2_scalingNumber (1.5) and k1_bcl2Exp-linking (1.5)
            mods = cohort.patient_param_mods(ds, p1, idx)
            self.assertAlmostEqual(mods.get("k2_scalingNumber-NFkB", 0), 1.5)
            self.assertAlmostEqual(mods.get("k1_bcl2Exp-linking", 0), 1.5)
            # repeated same (parameter, amount) raises amount to count
            ds2 = {
                "id": "dummy",
                "variants": [
                    {"variant_id": "A|MISSENSE|X", "gene": "MYD88", "alteration": "L265P",
                     "mutation_type": "MISSENSE", "functional": True},
                    {"variant_id": "B|MISSENSE|Y", "gene": "MYD88", "alteration": "S243N",
                     "mutation_type": "MISSENSE", "functional": True},
                ],
                "oncokb": {"active": False},
            }
            p2 = {"variant_ids": ["A|MISSENSE|X", "B|MISSENSE|Y"]}
            self.assertAlmostEqual(cohort.patient_param_mods(ds2, p2, idx)["k2_scalingNumber-NFkB"], 2.25)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_default_table(self):
        rows = cohort.load_default_table()
        self.assertEqual(len(rows), 263)
        self.assertEqual(rows[0]["type"], "CNA")
        self.assertEqual(rows[0]["gene"], "BAD")
        idx = cohort._build_table_index(rows)
        rec = {"gene": "MYD88", "alteration": "L265P", "mutation_type": "MISSENSE"}
        row = cohort._lookup_row(rec, idx)
        self.assertIsNotNone(row)
        self.assertEqual(row["parameter"], "k2_scalingNumber-NFkB")


class SurvivalStatsTests(unittest.TestCase):
    def test_km_and_logrank(self):
        km = cohort._km([(1, 1), (2, 1), (3, 1), (4, 0)])
        self.assertEqual(km["median_survival"], 2.0)
        self.assertEqual([p[1] for p in km["step"]], [1.0, 0.75, 0.5, 0.25, 0.25])
        self.assertAlmostEqual(km["rmst"], 2.5)
        lr = cohort._logrank([[(1, 1), (2, 1)], [(1, 0), (2, 0)]])
        self.assertAlmostEqual(lr["chi2"], 2.0, places=6)
        self.assertAlmostEqual(lr["p"], 0.157299207, places=6)

    def test_cox_recovers_positive_effect(self):
        # deterministic-ish exponential sample with positive x effect
        times, events, xs = [], [], []
        for i in range(60):
            x = (i % 7) - 3.0
            t = max(0.2, 8.0 * math.exp(-0.35 * x) + (i % 5) * 0.37)
            times.append(t)
            events.append(1 if (i % 4) != 0 else 0)
            xs.append(x)
        fit = cohort._cox_fit(times, events, [[x] for x in xs])
        self.assertTrue(fit["converged"])
        self.assertTrue(fit["beta"][0] > 0)
        self.assertTrue(fit["se"][0] > 0)



class CohortSeriesAndRulesTests(unittest.TestCase):
    def test_per_patient_series_and_species_peak_time_rules(self):
        slug = "test-cohort-series-rules"
        rdir = os.path.join(cohort.RESULTS_ROOT, slug)
        try:
            if os.path.isdir(rdir):
                shutil.rmtree(rdir)
            metrics = {
                "p1": {"peak_cMyc": 3.0, "avg_cMyc": 2.0},
                "p2": {"peak_cMyc": 5.0, "avg_cMyc": 3.5},
                "p3": {"peak_cMyc": 9.0, "avg_cMyc": 6.0},
            }
            patients = [
                {"patient_id": "p1", "safe_id": "p1", "status": "completed", "output_dir": "patients/p1",
                 "survival": {"OS": {"time": 10.0, "event": 1}}},
                {"patient_id": "p2", "safe_id": "p2", "status": "completed", "output_dir": "patients/p2",
                 "survival": {"OS": {"time": 20.0, "event": 0}}},
                {"patient_id": "p3", "safe_id": "p3", "status": "completed", "output_dir": "patients/p3",
                 "survival": {"OS": {"time": 15.0, "event": 1}}},
            ]
            rows = {
                "p1": [(0, 100, 1), (2, 200, 3)],
                "p2": [(0, 100, 2), (2, 300, 5)],
                "p3": [(0, 100, 4), (2, 400, 9)],
            }
            for pid, pts in rows.items():
                pdir = os.path.join(rdir, "patients", pid)
                os.makedirs(pdir)
                with open(os.path.join(pdir, "series.csv"), "w") as f:
                    f.write("time_h,n_tumour,mean_cMyc\n")
                    for t, nt, myc in pts:
                        f.write("%s,%s,%s\n" % (t, nt, myc))
            os.makedirs(rdir, exist_ok=True)
            catalog = cohort.build_metrics_catalog(list(metrics.values()))
            with open(os.path.join(rdir, "metadata.json"), "w") as f:
                json.dump({
                    "slug": slug, "kind": "cohort", "n_patients": 3, "n_completed": 3,
                    "duration_h": 2.0, "clinical_metrics": [{"id": "OS", "label": "OS"}],
                    "metrics_catalog": catalog,
                }, f)
            with open(os.path.join(rdir, "patients.json"), "w") as f:
                json.dump({"slug": slug, "patients": patients}, f)
            with open(os.path.join(rdir, "metrics.json"), "w") as f:
                json.dump(metrics, f)
            p = cohort.cohort_payload(slug)
            self.assertIn("n_tumour", p["species_catalog"])
            self.assertIn("cMyc", p["species_catalog"])
            self.assertTrue(p["summary"]["has_patient_series"])
            series = cohort.cohort_patient_series(slug, "n_tumour")
            self.assertEqual(series["n_patients"], 3)
            self.assertEqual(series["time_min"], 0.0)
            self.assertEqual(series["time_max"], 2.0)
            self.assertEqual(series["patients"][0]["points"], [[0.0, 100.0], [2.0, 200.0]])
            self.assertAlmostEqual(cohort._interp_points([[0, 100], [2, 300]], 1), 200.0)
            with self.assertRaises(ValueError):
                cohort.cohort_patient_series(slug, "NotASpecies")
            out = cohort.cohort_analysis(slug, {
                "survival_metric": "OS", "include_regression": False,
                "rules": [
                    {"species": "n_tumour", "basis": "time", "time_h": 1, "mode": "median", "op": ">="},
                    {"species": "cMyc", "basis": "peak", "mode": "median", "op": ">="},
                ],
            })
            self.assertTrue(out["ok"])
            self.assertEqual(len(out["rules"]), 2)
            self.assertEqual(out["rules"][0]["species"], "n_tumour")
            self.assertEqual(out["rules"][0]["basis"], "time")
            self.assertEqual(out["rules"][0]["time_h"], 1.0)
            self.assertAlmostEqual(out["rules"][0]["threshold"], 200.0)
            self.assertIn("n_tumour at 1 h", out["rules"][0]["label"])
            self.assertAlmostEqual(out["rules"][1]["threshold"], 5.0)
            self.assertIn("cMyc peak", out["rules"][1]["label"])
            self.assertEqual(len(out["strata"]), 2)
            self.assertTrue(any("high n_tumour at 1 h" in s["label"] for s in out["strata"]))
        finally:
            shutil.rmtree(rdir, ignore_errors=True)


class BuiltinReproductionTests(unittest.TestCase):
    def test_builtin_cohort_presets_materialize(self):
        tmp = tempfile.mkdtemp(prefix="cohort-builtin-test-")
        old_root = cohort.RESULTS_ROOT
        old_flag = cohort._BUILTIN_ENSURED
        try:
            cohort.RESULTS_ROOT = tmp
            cohort._BUILTIN_ENSURED = False
            metas = cohort.ensure_builtin_cohort_results(force=True)
            slugs = {m["slug"] for m in metas}
            self.assertEqual(slugs, {
                "norris-c1-chapuy-dfci-2018",
                "norris-c2-lacy-2020",
                "norris-c4-msk-impact-2024",
            })
            p = cohort.cohort_payload("norris-c2-lacy-2020")
            self.assertEqual(p["summary"]["n_patients"], 354)
            fp = p["figure_presets"]
            self.assertEqual(fp["default_panel_id"], "fig4c")
            self.assertEqual([x["label"] for x in fp["panels"]],
                             ["Figure 4C", "Figure 4D", "Figure 5E", "Figure 5F"])
            panel = fp["panels"][0]
            self.assertAlmostEqual(panel["logrank"]["p"], 0.0004998032331247164, places=10)
            self.assertEqual([s["label"] for s in panel["strata"]], ["AAPP", "other"])
            self.assertAlmostEqual(panel["strata"][0]["median_survival"], 5.6838, places=4)
            # single-cell / 100-cell survival times are stored in months for plotting
            surv = p["patients"][0]["survival"]["PFS"]
            self.assertEqual(set(surv), {"time", "event"})
        finally:
            cohort.RESULTS_ROOT = old_root
            cohort._BUILTIN_ENSURED = old_flag
            shutil.rmtree(tmp, ignore_errors=True)

if __name__ == "__main__":
    unittest.main()
