#!/usr/bin/env python3
"""Build tracked compact bundles for the three Norris et al. reproduced cohorts.

Reads verified reproduction outputs from $NORRIS_REPRO_ROOT/results (default ~/norris_repro) and
writes gzip-compressed JSON bundles under data/cohort/reproduced/ so the app can
materialize them as built-in cohort results (with exact published Figure 4/5 KM
stratification presets) on startup.
"""
import gzip
import json
import math
import os
import sys
from collections import OrderedDict

import pandas as pd

APP_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPRO_ROOT = os.environ.get("NORRIS_REPRO_ROOT", os.path.expanduser("~/norris_repro"))
REPRO_RES = os.path.join(REPRO_ROOT, "results")
OUT_DIR = os.path.join(APP_ROOT, "data", "cohort", "reproduced")

sys.path.insert(0, APP_ROOT)
sys.path.insert(0, os.path.join(REPRO_ROOT, "scripts"))
import cohort as cohort_mod  # noqa: E402
import stratify  # noqa: E402

SURV_DAY_SCALE = 30.4375

COHORTS = {
    "C1": {
        "slug": "norris-c1-chapuy-dfci-2018",
        "title": "Chapuy/DFCI 2018 (C1) — Norris Figure 4/5 reproduction",
        "short": "C1",
        "dataset_id": "norris-c1-chapuy-dfci-2018",
        "dataset_name": "Chapuy et al. 2018 DLBCL (DFCI, C1)",
        "citation": "Chapuy et al., Nature Medicine 2018; Norris et al., Blood Cancer Journal 2024",
        "description": "112 clinical patients from the Chapuy/DFCI cohort with 6-hour cumulative model outputs; reproduces Norris et al. Figures 4A/B and 5C/D.",
        "n_founders": 100,
        "metric_order": ["PFS", "OS"],
        "figure_metric": "PFS",
        "scale": 1.0,
        "clinical_fields": ["Cluster(number)", "IPI(number)", "COO", "PFS_status_string", "OS_status_string"],
        "order": 1,
        "panels": [
            {
                "id": "fig4a", "label": "Figure 4A", "title": "AAPP vs non-AAPP — progression-free survival",
                "description": "Chapuy/DFCI C1 patients stratified into simultaneous anti-apoptotic + pro-proliferative signalling (AAPP) versus all other patients (published category method AAPPonly).",
                "method": "AAPPonly", "metric": "PFS", "stat_kind": "two",
                "group_order": ["AAPP", "other"],
                "colors": {"AAPP": "#ea580c", "other": "#2563eb"},
                "note": "PFS; reproduced from published category generation including the published AA threshold rule.",
            },
            {
                "id": "fig4b", "label": "Figure 4B", "title": "AAPP / AA or PP / neither — progression-free survival",
                "description": "Chapuy/DFCI C1 patients stratified into AAPP, one or more AA/PP signalling states (AAorPP), and neither (other) (published category method AAandOr).",
                "method": "AAandOr", "metric": "PFS", "stat_kind": "multi",
                "group_order": ["AAPP", "AAorPP", "other"],
                "colors": {"AAPP": "#ea580c", "AAorPP": "#16a34a", "other": "#2563eb"},
                "note": "PFS; reproduced from published category generation.",
            },
            {
                "id": "fig5c", "label": "Figure 5C", "title": "IPI + AAPP — progression-free survival",
                "description": "Chapuy/DFCI C1 patients stratified by low/high IPI and AAPP status (published category method IPIAAPPGoodBad).",
                "method": "IPIAAPPGoodBad", "metric": "PFS", "stat_kind": "multi",
                "group_order": ["1/2/3_no", "1/2/3", "4/5", "4/5_AAPP"],
                "colors": {"1/2/3_no": "#2563eb", "1/2/3": "#7c3aed", "4/5": "#16a34a", "4/5_AAPP": "#ea580c"},
                "note": "PFS; high-IPI + AAPP median 8.41 months (article 8.4 months).",
            },
            {
                "id": "fig5d", "label": "Figure 5D", "title": "Genetic cluster + AAPP — progression-free survival",
                "description": "Chapuy/DFCI C1 patients stratified by good/poor prognosis genetic cluster (AIC) and AAPP status (published category method AICclusterAAPPSplitGoodBad).",
                "method": "AICclusterAAPPSplitGoodBad", "metric": "PFS", "stat_kind": "multi",
                "group_order": ["14_no", "14", "235", "235_AAPP"],
                "colors": {"14_no": "#2563eb", "14": "#7c3aed", "235": "#16a34a", "235_AAPP": "#ea580c"},
                "note": "PFS; published category file reproduced exactly.",
            },
        ],
    },
    "C2": {
        "slug": "norris-c2-lacy-2020",
        "title": "Lacy 2020 (C2 strict) — Norris Figure 4/5 reproduction",
        "short": "C2",
        "dataset_id": "norris-c2-lacy-2020",
        "dataset_name": "Lacy et al. 2020 DLBCL (strict R-CHOP cohort, C2)",
        "citation": "Lacy et al., Blood 2020; Norris et al., Blood Cancer Journal 2024",
        "description": "354 strict de-novo R-CHOP patients from Lacy et al. 2020 with single-cell old-model outputs mapped from raw S2/S3 mutations and CNAs; reproduces Norris et al. Figures 4C/D and 5E/F.",
        "n_founders": 1,
        "metric_order": ["PFS", "OS"],
        "figure_metric": "PFS",
        "scale": SURV_DAY_SCALE,
        "clinical_fields": ["age_gt_60", "IPI", "rchop_treated", "de_novo", "cluster_AIC", "cluster_ICL", "cell_of_origin"],
        "order": 2,
        "panels": [
            {
                "id": "fig4c", "label": "Figure 4C", "title": "AAPP vs non-AAPP — progression-free survival",
                "description": "Lacy C2 strict patients stratified into AAPP versus all other patients (published category method AAPPonly).",
                "method": "AAPPonly", "metric": "PFS", "stat_kind": "two",
                "group_order": ["AAPP", "other"],
                "colors": {"AAPP": "#ea580c", "other": "#2563eb"},
                "note": "PFS; log-rank p=0.000500. Cox AAPP vs other HR 2.58 in the published comparison.",
            },
            {
                "id": "fig4d", "label": "Figure 4D", "title": "AAPP / AA or PP / neither — progression-free survival",
                "description": "Lacy C2 strict patients stratified into AAPP, one or more AA/PP signalling states (AAorPP), and neither (other) (published category method AAandOr).",
                "method": "AAandOr", "metric": "PFS", "stat_kind": "multi",
                "group_order": ["AAPP", "AAorPP", "other"],
                "colors": {"AAPP": "#ea580c", "AAorPP": "#16a34a", "other": "#2563eb"},
                "note": "PFS; 3-group log-rank p=0.000548.",
            },
            {
                "id": "fig5e", "label": "Figure 5E", "title": "IPI + AAPP — progression-free survival",
                "description": "Lacy C2 strict patients stratified by low/high IPI and AAPP status (published category method IPIAAPPGoodBad).",
                "method": "IPIAAPPGoodBad", "metric": "PFS", "stat_kind": "multi",
                "group_order": ["Low_no", "Low", "Hi", "Hi_AAPP"],
                "colors": {"Low_no": "#2563eb", "Low": "#7c3aed", "Hi": "#16a34a", "Hi_AAPP": "#ea580c"},
                "note": "PFS; high-IPI + AAPP median 3.68 months (article ~4 months).",
            },
            {
                "id": "fig5f", "label": "Figure 5F", "title": "Genetic cluster + AAPP — progression-free survival",
                "description": "Lacy C2 strict patients stratified by good/poor prognosis genetic cluster (AIC) and AAPP status (published category method AICclusterAAPPSplitGoodBad).",
                "method": "AICclusterAAPPSplitGoodBad", "metric": "PFS", "stat_kind": "multi",
                "group_order": ["goodProg_no", "goodProg", "poorProg", "poorProg_AAPP"],
                "colors": {"goodProg_no": "#2563eb", "goodProg": "#7c3aed", "poorProg": "#16a34a", "poorProg_AAPP": "#ea580c"},
                "note": "PFS published category table gives poorProg+AAPP median 4.70 months; the article prose value 7.8 months corresponds to the OS category table (7.82 months).",
            },
        ],
    },
    "C4": {
        "slug": "norris-c4-msk-impact-2024",
        "title": "MSK-IMPACT 2024 (C4) — Norris Figure 4/5 reproduction",
        "short": "C4",
        "dataset_id": "norris-c4-msk-impact-2024",
        "dataset_name": "MSK-IMPACT Heme 2024 DLBCL (C4)",
        "citation": "MSK-IMPACT Heme 2024; Norris et al., Blood Cancer Journal 2024",
        "description": "276 clinical DLBCL patients from MSK-IMPACT Heme with single-cell old-model outputs mapped from raw mutations, CNAs and SVs; reproduces Norris et al. Figures 4E/F and 5G/H.",
        "n_founders": 1,
        "metric_order": ["OS"],
        "figure_metric": "OS",
        "scale": 1.0,
        "clinical_fields": ["Stage", "Prior"],
        "order": 3,
        "panels": [
            {
                "id": "fig4e", "label": "Figure 4E", "title": "AAPP vs non-AAPP — overall survival",
                "description": "MSK-IMPACT C4 patients stratified into AAPP versus all other patients (published category method AAPPonly).",
                "method": "AAPPonly", "metric": "OS", "stat_kind": "two",
                "group_order": ["AAPP", "other"],
                "colors": {"AAPP": "#ea580c", "other": "#2563eb"},
                "note": "OS; log-rank p=0.000384.",
            },
            {
                "id": "fig4f", "label": "Figure 4F", "title": "AAPP / AA or PP / neither — overall survival",
                "description": "MSK-IMPACT C4 patients stratified into AAPP, one or more AA/PP signalling states (AAorPP), and neither (other) (published category method AAandOr).",
                "method": "AAandOr", "metric": "OS", "stat_kind": "multi",
                "group_order": ["AAPP", "AAorPP", "other"],
                "colors": {"AAPP": "#ea580c", "AAorPP": "#16a34a", "other": "#2563eb"},
                "note": "OS; 3-group log-rank p=1.91e-06.",
            },
            {
                "id": "fig5g", "label": "Figure 5G", "title": "Stage + AAPP — overall survival",
                "description": "MSK-IMPACT C4 patients stratified by stage (<=3 / stage 4) and AAPP status (published category method addAAPPToStageGoodBad).",
                "method": "addAAPPToStageGoodBad", "metric": "OS", "stat_kind": "multi",
                "group_order": ["Stage 1-3_no", "Stage 1-3", "Stage 4", "Stage 4_AAPP", "Unknown"],
                "colors": {"Stage 1-3_no": "#2563eb", "Stage 1-3": "#7c3aed", "Stage 4": "#16a34a", "Stage 4_AAPP": "#ea580c", "Unknown": "#64748b"},
                "note": "OS; stage <=3 without AAPP has 120-month OS 96.0% (article 96%).",
            },
            {
                "id": "fig5h", "label": "Figure 5H", "title": "Prior treatment + AAPP — overall survival",
                "description": "MSK-IMPACT C4 patients stratified by prior treatment status and AAPP status (published category method addAAPPToPriorGoodBad).",
                "method": "addAAPPToPriorGoodBad", "metric": "OS", "stat_kind": "multi",
                "group_order": ["No prior medications_no", "No prior medications", "Prior medications to MSK", "Prior medications to MSK_AAPP", "Unknown"],
                "colors": {"No prior medications_no": "#2563eb", "No prior medications": "#7c3aed", "Prior medications to MSK": "#16a34a", "Prior medications to MSK_AAPP": "#ea580c", "Unknown": "#64748b"},
                "note": "OS; prior treatment + AAPP median 17.92 months (article 17.9), treatment-naive without AAPP 120-month OS 91.6% (article 92%).",
            },
        ],
    },
}

LABELS = {
    "PFS": "Progression-free survival (PFS)",
    "OS": "Overall survival (OS)",
}


def clean(v):
    if isinstance(v, dict):
        return {str(k): clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [clean(x) for x in v]
    if isinstance(v, bool):
        return v
    if isinstance(v, (int,)):
        return int(v)
    if isinstance(v, float):
        if not math.isfinite(v):
            return None
        return float(v)
    return v


def parse_mods(text):
    try:
        pairs = json.loads(text) if isinstance(text, str) else text
    except Exception:
        return {}
    out = {}
    for p, a in pairs or []:
        try:
            out[str(p)] = clean(cohort_mod._clean_num(float(a)))
        except Exception:
            pass
    return out


def survival_at(km, t):
    val = 1.0
    for tt, ss in km.get("step") or []:
        if float(tt) <= float(t) + 1e-12:
            val = float(ss)
        else:
            break
    return val


def build_cohort(key, cfg):
    joined = pd.read_csv(os.path.join(REPRO_RES, f"{key}_joined_final.csv"))
    model = pd.read_csv(os.path.join(REPRO_RES, f"{key}_modelResults_final.csv"))
    model_cols = [c for c in model.columns if c != "patient_ID"]
    mmap = {str(r.patient_ID): r for r in model.itertuples(index=False)}
    scale = float(cfg.get("scale") or 1.0)
    metric_order = list(cfg["metric_order"])
    clinical_fields = [c for c in cfg["clinical_fields"] if c in joined.columns]

    # Mapping provenance (parameter multipliers) if available
    mods_by_pid = {}
    mpath = None
    if key == "C1":
        mpath = os.path.join(REPRO_RES, "C1_patient_mods.csv")
        if os.path.isfile(mpath):
            md = pd.read_csv(mpath)
            for r in md.itertuples():
                mods_by_pid[str(r.patient_ID)] = parse_mods(r.mods_json)
    elif key == "C2":
        mpath = os.path.join(REPRO_RES, "C2_patient_mods.csv")
        if os.path.isfile(mpath):
            md = pd.read_csv(mpath)
            for r in md.itertuples():
                mods_by_pid[str(r.patient_ID)] = parse_mods(r.mods_json)
    elif key == "C4":
        mpath = os.path.join(REPRO_RES, "C4_patient_mods.csv")
        if os.path.isfile(mpath):
            md = pd.read_csv(mpath)
            for r in md.itertuples():
                mods_by_pid[str(r.patient_ID)] = parse_mods(r.mods_json)

    # Survival metadata and patients
    metric_defs = []
    for mid in metric_order:
        tcol, ecol = f"{mid}_time", f"{mid}_status"
        if tcol not in joined.columns or ecol not in joined.columns:
            continue
        vals = []
        for v in joined[ecol].tolist():
            try:
                x = float(v)
                if math.isfinite(x) and x in (0.0, 1.0):
                    vals.append(int(x))
            except Exception:
                pass
        metric_defs.append({
            "id": mid,
            "label": LABELS.get(mid, mid),
            "unit": "months",
            "n_valid": int(len(vals)),
            "n_events": int(sum(vals)),
        })

    patients = []
    metrics = {}
    survival_rows = {}
    for row in joined.to_dict("records"):
        pid = str(row["patient_ID"])
        survival = {}
        for mid in metric_order:
            tcol, ecol = f"{mid}_time", f"{mid}_status"
            if tcol not in row or ecol not in row:
                continue
            tv = cohort_mod._safe_float(row.get(tcol))
            ev = cohort_mod._safe_float(row.get(ecol))
            if tv is None or ev is None or int(round(ev)) not in (0, 1):
                continue
            tmonths = tv / scale
            survival[mid] = {"time": round(tmonths, 8), "event": int(round(ev))}
            survival_rows[(pid, mid)] = (tmonths, int(round(ev)))
        clinical = {}
        for f in clinical_fields:
            v = row.get(f)
            if pd.isna(v):
                continue
            clinical[f] = clean(v)
        mr = mmap.get(pid)
        patient_metrics = {}
        for c in model_cols:
            try:
                v = float(getattr(mr, c)) if mr is not None else float(row.get(c))
                if math.isfinite(v):
                    patient_metrics[c] = v
            except Exception:
                pass
        metrics[pid] = patient_metrics
        patients.append({
            "patient_id": pid,
            "sample_ids": [pid],
            "clinical": clinical,
            "survival": survival,
            "status": "completed",
            "error": None,
            "param_mods": mods_by_pid.get(pid, {}),
            "assigned_mutations": [],
            "mutation_count": 0,
            "unassigned_mutation_count": None,
            "output_dir": None,
            "log_file": None,
        })

    # Presets / panels
    all_model_labels = {c: c for c in model_cols}
    catalog = {
        "all": list(model_cols),
        "protein": list(model_cols),
        "count": [],
        "labels": all_model_labels,
        "groups": {c: "protein" for c in model_cols},
    }

    panels = []
    for pcfg in cfg["panels"]:
        method = pcfg["method"]
        metric = pcfg["metric"]
        cat = stratify.make_categories(joined, method)
        labels = cat["AAPPBreakdown"].astype(str).tolist()
        pids = cat["patient_ID"].astype(str).tolist()
        groups_data = OrderedDict()
        group_order = list(pcfg.get("group_order") or sorted(set(labels)))
        for g in list(group_order) + [x for x in sorted(set(labels)) if x not in group_order]:
            idxs = [i for i, l in enumerate(labels) if l == g]
            if not idxs:
                continue
            data = []
            for i in idxs:
                pid = pids[i]
                se = survival_rows.get((pid, metric))
                if se is not None:
                    data.append(se)
            if not data:
                continue
            km = cohort_mod._km(data)
            groups_data[g] = {
                "label": g,
                "color": (pcfg.get("colors") or {}).get(g, "#64748b"),
                "n": int(km["n"]),
                "events": int(km["events"]),
                "censored": int(km["censored"]),
                "median_survival": km["median_survival"],
                "s120": round(survival_at(km, 120.0), 8),
                "rmst": km["rmst"],
                "max_time": km["max_time"],
                "km": km,
                "patient_ids": [pids[i] for i in idxs if (pids[i], metric) in survival_rows],
                "pct": round(100.0 * int(km["n"]) / max(1, len(patients)), 2),
            }
        strata = list(groups_data.values())
        km_groups = [[(survival_rows[(pid, metric)]) for pid in s["patient_ids"]] for s in strata]
        lr = cohort_mod._logrank(km_groups) if len(km_groups) >= 2 else {"chi2": 0.0, "df": 0, "p": 1.0}
        n_subjects = sum(int(s["n"]) for s in strata)
        n_events = sum(int(s["events"]) for s in strata)
        panel = {
            "id": pcfg["id"],
            "label": pcfg["label"],
            "title": pcfg["title"],
            "description": pcfg["description"],
            "note": pcfg.get("note", ""),
            "metric": metric,
            "metric_label": LABELS.get(metric, metric),
            "method": method,
            "strata": strata,
            "logrank": {
                "chi2": lr.get("chi2"),
                "df": lr.get("df"),
                "p": lr.get("p"),
                "n_subjects": int(n_subjects),
                "n_events": int(n_events),
                "n_groups": len(strata),
            },
        }
        # Attach exact Cox comparisons from verified reproduction stats where available.
        f4p = os.path.join(REPRO_RES, "figure4_stats.json")
        if os.path.isfile(f4p):
            try:
                f4 = {x["cohort"]: x for x in json.load(open(f4p))}
                st = f4.get(key) or {}
                if pcfg.get("stat_kind") == "two":
                    cox = (st.get("AAPP_vs_not") or {}).get("cox")
                    if cox:
                        panel["hazard_ratio"] = {
                            "comparison": "AAPP vs non-AAPP",
                            "hr": cox.get("hr"), "ci_low": cox.get("ci_low"), "ci_high": cox.get("ci_high"), "p": cox.get("p"),
                        }
                elif pcfg.get("stat_kind") == "multi" and method == "AAandOr":
                    cox = (st.get("AAPP_vs_other") or {}).get("cox")
                    if cox:
                        panel["hazard_ratio"] = {
                            "comparison": "AAPP vs other (neither AA nor PP)",
                            "hr": cox.get("hr"), "ci_low": cox.get("ci_low"), "ci_high": cox.get("ci_high"), "p": cox.get("p"),
                        }
            except Exception:
                pass
        panels.append(panel)

    metadata = {
        "slug": cfg["slug"],
        "title": cfg["title"],
        "kind": "cohort",
        "mode": "cohort",
        "run_type": "cohort",
        "condition": "Norris et al. Figure 4/5 reproduction",
        "treatment": "none",
        "treatment_start_h": 0.0,
        "divCV": 0.11,
        "n_founders": int(cfg.get("n_founders", 1)),
        "duration_h": 6.0,
        "seed": 123,
        "replicates": 1,
        "replicate_seeds": [123],
        "screened": False,
        "has_snapshots": False,
        "series_vars": [],
        "created": "2026-12-19T04:30:00",
        "source": "Norris et al. Figure 4/5 reproduction (verified raw-data patient mapping + old multiscale model simulations)",
        "model_id": "norris-legacy-multiscale",
        "dataset_id": cfg["dataset_id"],
        "dataset_name": cfg["dataset_name"],
        "n_patients": len(patients),
        "n_completed": len(patients),
        "n_failed": 0,
        "failed_patients": [],
        "completed_patients": [p["patient_id"] for p in patients],
        "clinical_metrics": metric_defs,
        "metrics_catalog": catalog,
        "files": ["metadata.json", "patients.json", "metrics.json", "metrics.csv", "clinical.csv", "patient_parameters.csv", "figure_presets.json"],
        "reproduction": {
            "featured": True,
            "order": cfg.get("order", 99),
            "cohort": key,
            "short_label": cfg["short"],
            "citation": cfg.get("citation", ""),
            "description": cfg.get("description", ""),
            "default_panel_id": panels[0]["id"] if panels else None,
            "reference": "Norris et al., Blood Cancer Journal 2024, Figures 4–5",
        },
    }
    figure_presets = {
        "schema": 1,
        "cohort": key,
        "default_panel_id": panels[0]["id"] if panels else None,
        "panels": panels,
    }
    bundle = {
        "slug": cfg["slug"],
        "metadata": metadata,
        "patients": {"slug": cfg["slug"], "dataset_id": cfg["dataset_id"], "patients": patients},
        "metrics": metrics,
        "figure_presets": figure_presets,
    }
    os.makedirs(OUT_DIR, exist_ok=True)
    outpath = os.path.join(OUT_DIR, cfg["slug"] + ".json.gz")
    with gzip.open(outpath, "wt", encoding="utf-8") as f:
        json.dump(clean(bundle), f, separators=(",", ":"), allow_nan=False)
    print("wrote", outpath, os.path.getsize(outpath), "bytes;", len(patients), "patients;", len(panels), "panels")
    for p in panels:
        print("  ", p["id"], p["label"], "p=", p["logrank"]["p"], [(s["label"], s["n"], s["median_survival"]) for s in p["strata"]])


def main():
    for key, cfg in COHORTS.items():
        build_cohort(key, cfg)


if __name__ == "__main__":
    main()
