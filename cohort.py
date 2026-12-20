#!/usr/bin/env python3
"""Patient-cohort workflow for the B-cell multiscale modelling app.

Stdlib-only module implementing a practical recreation of the Norris et al.
mutation -> parameter pipeline for cBioPortal datasets:

* unpack/parse a cBioPortal .tar.gz study (clinical patient/sample, MAF,
  structural variants and optional CNA matrix);
* keep clinical annotations paired with their unique sample/patient IDs;
* map mutations to model parameters using the bundled Norris et al.
  muts2Params table (fully editable per dataset);
* optional OncoKB annotation/filtering (requires an API key; base URL can be
  overridden with ONCOKB_API_BASE for testing/proxies);
* infer gain-of-function / loss-of-function effects (OncoKB when available,
  otherwise a transparent local heuristic);
* build per-patient parameter multipliers, aggregate cohort results, compute
  survival summaries and run Kaplan-Meier / log-rank / Cox analyses.

No result is fabricated when OncoKB/network is unavailable: annotation errors
are reported to the caller and existing local mappings keep working.
"""
import csv
import gzip
import io
import json
import math
import os
import re
import shutil
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, as_completed

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(APP_ROOT, "data")
COHORT_DIR = os.path.join(DATA_DIR, "cohort")
DATASETS_DIR = os.path.join(COHORT_DIR, "datasets")
RESULTS_ROOT = os.path.join(DATA_DIR, "results")
DEFAULT_TABLE_PATH = os.path.join(COHORT_DIR, "muts2params_norris.csv")
BUILTIN_REPRO_DIR = os.path.join(COHORT_DIR, "reproduced")
BUILTIN_DATASET_DIR = os.path.join(COHORT_DIR, "reproduced_datasets")
ONCOKB_BASE = os.environ.get("ONCOKB_API_BASE", "https://www.oncokb.org/api/v1").rstrip("/")
MAX_UPLOAD_BYTES = 512 * 1024 * 1024
MAX_EXTRACT_BYTES = 4 * 1024 ** 3
MAX_TABLE_ROWS = 6000
MAX_TAR_MEMBERS = 60000

_DATASET_LOCK = threading.RLock()
_TABLE_CACHE = {"mtime": None, "rows": None}
_BUILTIN_ENSURED = False
_BUILTIN_DATASETS_ENSURED = False
_COHORT_SERIES_CACHE = OrderedDict()
_COHORT_SERIES_CACHE_LOCK = threading.RLock()
_COHORT_SERIES_CACHE_MAX = 16


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------
def _safe_float(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return None
    try:
        x = float(str(v).strip().replace(",", ""))
    except (TypeError, ValueError):
        return None
    if not math.isfinite(x):
        return None
    return x


def _clean_json_value(v):
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {str(k): _clean_json_value(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_clean_json_value(x) for x in v]
    return v


def _json_dump(path, obj):
    """Atomically write JSON via a unique temp file in the destination directory."""
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(_clean_json_value(obj), f, indent=1, allow_nan=False)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _json_load(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def safe_id(s, fallback="item"):
    s = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(s or "")).strip("._-")
    return s[:120] or fallback


def valid_dataset_id(dsid):
    return bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}", str(dsid or "")))


def dataset_dir(dsid):
    return os.path.join(DATASETS_DIR, dsid)


# ---------------------------------------------------------------------------
# Norris et al. default muts2Params table
# ---------------------------------------------------------------------------
def _norm_alt(s):
    """Normalise a protein alteration / fusion label for comparisons."""
    s = str(s or "").strip()
    if s[:2].lower() == "p.":
        s = s[2:]
    s = s.replace("\u00a0", " ")
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _alt_key(s):
    return _norm_alt(s).upper()


def _row_effect(parameter, amount):
    p = str(parameter or "").strip()
    if p in ("", "0", "0.0", "none", "None", "-"):
        return "neutral"
    a = _safe_float(amount)
    if a is None:
        return "unknown"
    if a > 1.0 + 1e-9:
        return "GOF"
    if a < 1.0 - 1e-9:
        return "LOF"
    return "neutral"


def _normalise_table_row(row, source=None, idx=0):
    if not isinstance(row, dict):
        row = {}
    rtype = str(row.get("type", row.get("TYPE", row.get("Type", "MISSENSE"))) or "MISSENSE").strip().upper()
    gene = str(row.get("gene", row.get("GENE", row.get("Gene", ""))) or "").strip()
    alt = _norm_alt(row.get("alteration", row.get("ALTERATION", row.get("Alteration", ""))))
    param = str(row.get("parameter", row.get("PARAMETER", row.get("Parameter", "0"))) or "0").strip()
    raw_amount = row.get("amount", row.get("AMOUNT", row.get("Amount", 1.0)))
    amt = _safe_float(raw_amount)
    if amt is None:
        try:
            amt = float(str(raw_amount).strip())
        except Exception:
            amt = 1.0
    if not math.isfinite(amt):
        amt = 1.0
    if param in ("", "-", "none", "None"):
        param = "0"
    try:
        amt_out = int(amt) if abs(amt - round(amt)) < 1e-12 else amt
    except Exception:
        amt_out = amt
    src = str(row.get("source", source or row.get("SOURCE", "")) or ("Norris et al." if source is None and idx < 100000 else "custom"))
    if row.get("custom") or row.get("edited"):
        src = "custom"
    return {
        "type": rtype,
        "alteration": alt,
        "gene": gene,
        "parameter": param,
        "amount": amt_out,
        "effect": _row_effect(param, amt_out),
        "source": src or "custom",
        "notes": str(row.get("notes", row.get("NOTES", "")) or "").strip(),
    }


def load_default_table():
    """Return the bundled Norris et al. table with stable dict rows."""
    try:
        mtime = os.path.getmtime(DEFAULT_TABLE_PATH)
    except OSError:
        return []
    with _DATASET_LOCK:
        if _TABLE_CACHE["rows"] is not None and _TABLE_CACHE["mtime"] == mtime:
            return [dict(r) for r in _TABLE_CACHE["rows"]]
    rows = []
    try:
        with open(DEFAULT_TABLE_PATH, newline="", encoding="utf-8-sig") as f:
            for i, row in enumerate(csv.DictReader(f)):
                r = _normalise_table_row(row, source="Norris et al.", idx=i)
                if r["gene"] and r["alteration"]:
                    rows.append(r)
    except OSError:
        rows = []
    with _DATASET_LOCK:
        _TABLE_CACHE["mtime"] = mtime
        _TABLE_CACHE["rows"] = [dict(r) for r in rows]
    return rows


def _table_path(dsid):
    return os.path.join(dataset_dir(dsid), "muts2params.json")


def load_table(dsid):
    p = _table_path(dsid)
    rows = _json_load(p, None)
    if isinstance(rows, list):
        out = []
        for i, r in enumerate(rows):
            nr = _normalise_table_row(r, source=(r.get("source") if isinstance(r, dict) else None), idx=100000 + i)
            if nr["gene"] and nr["alteration"]:
                out.append(nr)
        return out
    return load_default_table()


def _build_table_index(rows):
    exact = {}
    sv_by_gene = {}
    known_genes = set()
    for row in rows:
        g = str(row.get("gene") or "").strip().upper()
        a = _alt_key(row.get("alteration"))
        if not g:
            continue
        known_genes.add(g)
        exact[(g, a)] = row
        rt = str(row.get("type") or "").upper()
        if rt in ("FUSION", "STRUCVAR"):
            toks = set(re.findall(r"[A-Z0-9]+", a))
            # drop generic words that aren't gene symbols
            toks -= {"FUSION", "TRANSCRIPT", "ANTISENSE", "PROTEIN", "FRAME", "OUT", "IN", "OF", "THE"}
            sv_by_gene.setdefault(g, []).append((row, toks, a))
    return {"exact": exact, "sv_by_gene": sv_by_gene, "known_genes": known_genes}


def _lookup_row(rec, table_index, mtype=None):
    """Resolve a variant record against the muts2params table."""
    gene = str(rec.get("gene") or "").strip().upper()
    if not gene:
        return None
    mt = str(mtype or rec.get("mutation_type") or rec.get("type") or "").upper()
    exact = table_index["exact"]
    alts = []
    for k in ("alteration", "hgvsp_short", "protein_change", "event_info"):
        v = _norm_alt(rec.get(k))
        if v:
            alts.append(v)
    for a in alts:
        key = (gene, a.upper())
        if key in exact:
            return exact[key]
    if mt in ("FUSION", "STRUCVAR"):
        svs = table_index["sv_by_gene"].get(gene) or []
        if svs:
            event_tokens = set()
            for v in [rec.get("event_info"), rec.get("alteration"), rec.get("sv_partner")]:
                if v:
                    event_tokens |= set(re.findall(r"[A-Z0-9]+", str(v).upper()))
            for g in rec.get("sv_genes") or []:
                event_tokens.add(str(g).upper())
            event_norm = _alt_key(rec.get("event_info") or rec.get("alteration"))
            # exact / substring match of full alteration text
            for row, toks, a in svs:
                if a and (a in event_norm or (event_norm and event_norm in a)):
                    return row
            # token overlap
            best = None
            best_score = 0
            for row, toks, a in svs:
                score = len(toks & event_tokens)
                if score > best_score:
                    best, best_score = row, score
            if best is not None and best_score >= 2:
                return best
            # gene-level consensus (many Norris fusion rows share one mapping)
            pairs = {(str(r.get("parameter")), str(r.get("amount"))) for r, _t, _a in svs}
            if len(pairs) == 1:
                return svs[0][0]
        return None
    # CNA exact matches were handled above; try gene-level CNA consensus if exact missing
    if mt == "CNA":
        alts_cna = []
        if str(rec.get("alteration") or "").upper() in ("AMP", "HETLOSS"):
            alts_cna.append(str(rec.get("alteration")).upper())
        for row_gene, row_alt in []:
            pass
        # If an AMP/HETLOSS row exists for this gene, the exact lookup caught it.
    return None


# ---------------------------------------------------------------------------
# Local GOF/LOF heuristics
# ---------------------------------------------------------------------------
GOF_GENES = {
    "MYC", "BCL2", "BCL2L1", "MCL1", "CARD11", "CD79B", "MYD88", "REL", "RELB",
    "IRF4", "BCL6", "CCND1", "CCND2", "CCND3", "CCNE1", "CCNB1", "BCL10", "NFKB2",
    "NOTCH2", "EZH2", "PIM1", "SGK1", "TCL1A", "MALT1", "CD274", "PDCD1LG2",
    "TNFRSF14", "P2RY8", "GNA13", "XPO1", "SETD2", "CREBBP", "EP300",
}
LOF_GENES = {
    "TP53", "TNFAIP3", "PRDM1", "PAX5", "CDKN1B", "CDKN2A", "RB1", "NFKBIA",
    "NFKBIE", "IRF8", "CASP3", "BAX", "BAD", "PARP1", "CDH1", "KMT2D", "ARID1A",
    "FAS", "B2M", "CD58", "SOCS1", "BTG1", "SPEN", "DTX1", "CREBBP", "EP300",
    "TET2", "HIST1H1E", "HIST1H1C",
}
TRUNCATING_MTYPES = {"TRUNC", "SPLICE"}
TRUNCATING_CLASSES = {
    "nonsense_mutation", "frame_shift_del", "frame_shift_ins", "splice_site",
    "splice_region", "nonstop_mutation", "translation_start_site",
}


def heuristic_effect(rec):
    """Transparent local GOF/LOF guess (OncoKB overrides it when available)."""
    gene = str(rec.get("gene") or "").upper()
    mt = str(rec.get("mutation_type") or "").upper()
    vc = str(rec.get("classification") or "").lower()
    if mt == "CNA":
        alt = str(rec.get("alteration") or "").upper()
        if alt == "AMP":
            return "GOF"
        if alt == "HETLOSS":
            return "LOF"
        return "unknown"
    if mt in ("FUSION", "STRUCVAR"):
        return "GOF" if gene in GOF_GENES else "unknown"
    if mt in TRUNCATING_MTYPES or vc in TRUNCATING_CLASSES:
        return "LOF"
    if mt == "MISSENSE" or vc == "missense_mutation":
        if gene in LOF_GENES:
            return "LOF"
        if gene in GOF_GENES:
            return "GOF"
        return "unknown"
    if mt == "INFRAME":
        if gene in LOF_GENES:
            return "LOF"
        if gene in GOF_GENES:
            return "GOF"
        return "unknown"
    return "unknown"


def _apply_effect(rec, row, onco=None):
    """Attach assignment/effect fields to a dataset variant record."""
    if row is not None:
        rec["assigned"] = True
        rec["parameter"] = str(row.get("parameter", "0"))
        rec["amount"] = row.get("amount", 1)
        rec["mapping_type"] = row.get("type", "")
        rec["effect"] = _row_effect(rec["parameter"], rec["amount"])
        rec["effect_source"] = "muts2params"
        rec["assigned_neutral"] = rec["parameter"] in ("", "0")
        # keep an inferred base effect for the table editing hints
        he = heuristic_effect(rec)
        rec["inferred_effect"] = he
        rec["inferred_effect_source"] = "heuristic"
    else:
        rec["assigned"] = False
        rec["parameter"] = ""
        rec["amount"] = 1
        rec["mapping_type"] = ""
        rec["assigned_neutral"] = False
        rec["effect"] = heuristic_effect(rec)
        rec["effect_source"] = "heuristic"
        rec["inferred_effect"] = rec["effect"]
        rec["inferred_effect_source"] = "heuristic"
    if onco is not None:
        known = str(onco.get("known_effect") or "")
        mapped = _map_oncokb_effect(known)
        if mapped in ("GOF", "LOF", "neutral", "unknown") and mapped != "unknown":
            rec["inferred_effect"] = mapped
            rec["inferred_effect_source"] = "OncoKB"
            if row is None:
                rec["effect"] = mapped
                rec["effect_source"] = "OncoKB"
        if row is not None and rec.get("effect") in ("neutral",) and mapped in ("GOF", "LOF"):
            # table row explicitly neutral: keep neutral mapping but record inferred effect
            pass


def _map_oncokb_effect(known_effect):
    k = str(known_effect or "").strip().lower()
    if not k:
        return "unknown"
    if "gain-of-function" in k or "switch-of-function" in k or "gain of function" in k:
        return "GOF"
    if "loss-of-function" in k or "loss of function" in k:
        return "LOF"
    if "neutral" in k:
        return "neutral"
    return "unknown"


# ---------------------------------------------------------------------------
# cBioPortal parsing
# ---------------------------------------------------------------------------
def _read_cbio_tsv(path):
    if not os.path.isfile(path):
        return [], []
    with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
        lines = [ln for ln in f if not ln.startswith("#")]
    if not lines:
        return [], []
    # Remove BOM/blank lines
    reader = csv.DictReader(io.StringIO("".join(lines)), delimiter="\t")
    fields = [str(x or "").strip() for x in (reader.fieldnames or [])]
    rows = []
    for raw in reader:
        if not raw:
            continue
        row = {}
        any_val = False
        for k, v in raw.items():
            if k is None:
                continue
            kk = str(k).strip()
            vv = "" if v is None else str(v).strip()
            row[kk] = vv
            if vv and vv.upper() not in ("NA", "N/A", "NAN", "NULL", "NONE"):
                any_val = True
        if any_val:
            rows.append(row)
    return fields, rows


def _parse_cbio_meta(path):
    out = {}
    if not os.path.isfile(path):
        return out
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or ":" not in line:
                    continue
                k, v = line.split(":", 1)
                out[k.strip()] = v.strip()
    except OSError:
        pass
    return out


def _find_study_root(root):
    """Locate the directory containing the cBioPortal study files."""
    best = None
    for cur, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d != "__MACOSX"]
        if any(f.startswith("data_clinical") or f.startswith("data_mutations") or f.startswith("meta_") for f in files):
            depth = len(os.path.relpath(cur, root).split(os.sep))
            if best is None or depth < best[0]:
                best = (depth, cur)
    return best[1] if best else root


def _safe_extract_tar(tar_path, dest):
    total = 0
    count = 0
    dest_real = os.path.realpath(dest)
    with tarfile.open(tar_path, "r:*") as tf:
        for member in tf:
            count += 1
            if count > MAX_TAR_MEMBERS:
                raise ValueError("archive contains too many entries")
            if member.isdir():
                rel = os.path.normpath(member.name)
                if rel.startswith("..") or os.path.isabs(rel):
                    continue
                os.makedirs(os.path.join(dest, rel), exist_ok=True)
                continue
            if not member.isfile():
                # skip links/devices/fifos
                continue
            rel = os.path.normpath(member.name)
            if rel.startswith("..") or os.path.isabs(rel):
                raise ValueError("archive contains an unsafe path")
            if member.size < 0 or total + member.size > MAX_EXTRACT_BYTES:
                raise ValueError("archive expands beyond the allowed size limit")
            target = os.path.realpath(os.path.join(dest, rel))
            if not (target == dest_real or target.startswith(dest_real + os.sep)):
                raise ValueError("archive contains an unsafe path")
            parent = os.path.dirname(target)
            os.makedirs(parent, exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                continue
            with open(target, "wb") as out:
                shutil.copyfileobj(src, out)
            total += member.size


def _is_functional_class(vc):
    s = str(vc or "").strip().lower()
    if not s:
        return False
    if s in ("silent", "intron", "rna", "igr", "lincrna", "3'utr", "5'utr", "3'flank", "5'flank", "targeted_region"):
        return False
    if "utr" in s or "intron" in s or "flank" in s or "silent" in s:
        return False
    return True


def _mutation_type(vc):
    s = str(vc or "").strip().lower()
    if s == "missense_mutation" or s == "missense":
        return "MISSENSE"
    if s in ("nonsense_mutation", "frame_shift_del", "frame_shift_ins", "nonstop_mutation",
             "translation_start_site", "nonsense", "frameshift"):
        return "TRUNC"
    if s.startswith("splice"):
        return "SPLICE"
    if s.startswith("in_frame"):
        return "INFRAME"
    if s == "silent":
        return "SILENT"
    if s in ("intron", "3'utr", "5'utr", "5'flank", "3'flank", "rna", "igr"):
        return "NONCODING"
    return "OTHER"


def _status_event(val):
    """Parse cBioPortal/clinical status text into 1 (event) / 0 (censored)."""
    s = str(val if val is not None else "").strip().lower()
    if not s or s in ("na", "n/a", "nan", "null", "none", "unknown", "not reported", "not available"):
        return None
    head = s.split(":", 1)[0].strip()
    if re.fullmatch(r"[01]", head):
        return int(head)
    if re.fullmatch(r"[01]\.0+", head):
        return int(float(head))
    if "not progressed" in s or "not progressed".replace(" ", "") in s:
        return 0
    if "progressed" in s or "recurred" in s or "relapsed" in s:
        return 1
    if any(w in s for w in ("deceased", "dead")):
        return 1
    if any(w in s for w in ("living", "alive")):
        return 0
    if any(w in s for w in ("yes", "positive", "event")):
        return 1
    if any(w in s for w in ("no", "negative", "censored")):
        return 0
    return None


def _discover_survival_metrics(clinical_columns, patients):
    """Detect time/status pairs in clinical columns and extract per-patient values."""
    cols = [str(c) for c in clinical_columns]
    upper_to_col = {c.upper(): c for c in cols}
    metrics = []
    seen = set()
    for col in cols:
        up = col.upper().strip()
        m = re.match(r"^(.*?)(?:_|^)(MONTHS?|TIME|DAYS?|YEARS?)$", up)
        if not m:
            continue
        prefix = m.group(1).rstrip("_")
        unit_raw = m.group(2)
        if not prefix:
            # e.g. TIME/STATUS has no readable prefix
            continue
        status_candidates = [
            f"{prefix}_STATUS", f"{prefix}_EVENT", f"{prefix}_CENSOR",
            f"{prefix}STATUS", f"{prefix}EVENT",
        ]
        status_col = None
        for sc in status_candidates:
            if sc in upper_to_col:
                status_col = upper_to_col[sc]
                break
        if status_col is None:
            continue
        mid = re.sub(r"[^A-Za-z0-9]+", "_", prefix).strip("_") or "SURVIVAL"
        mid = mid.upper()
        if mid in seen:
            continue
        # convert days/years to months when needed
        factor = 1.0
        unit = "months"
        if unit_raw.startswith("DAY"):
            factor = 1.0 / 30.4375
        elif unit_raw.startswith("YEAR"):
            factor = 12.0
        time_vals = {}
        n_valid = 0
        n_events = 0
        survival_map = {}
        for p in patients:
            pid = p.get("patient_id")
            clin = p.get("clinical") or {}
            raw_t = None
            raw_s = None
            for k, v in clin.items():
                if k.upper() == up:
                    raw_t = v
                elif k.upper() == status_col.upper():
                    raw_s = v
            t = _safe_float(raw_t)
            ev = _status_event(raw_s)
            if t is None or ev is None:
                continue
            t = t * factor
            if not math.isfinite(t):
                continue
            survival_map[pid] = {"time": round(t, 6), "event": int(ev)}
            n_valid += 1
            n_events += int(ev)
        if n_valid < 2:
            continue
        label = _friendly_metric_label(mid, prefix)
        md = {
            "id": mid,
            "label": label,
            "time_field": col,
            "status_field": status_col,
            "unit": unit,
            "n_valid": n_valid,
            "n_events": n_events,
            "values": survival_map,
        }
        metrics.append(md)
        seen.add(mid)
    # Prefer common metrics in a useful order (OS, PFS, DSS, DFS ...)
    order = {"OS": 0, "PFS": 1, "DSS": 2, "DFS": 3, "EFS": 4, "RFS": 5, "MFS": 6, "TTP": 7}
    metrics.sort(key=lambda x: (order.get(x["id"], 50), x["id"]))
    return metrics


def _friendly_metric_label(mid, prefix):
    p = prefix.replace("_", " ").strip().title()
    if mid == "OS":
        return "OS — Overall survival"
    if mid == "PFS":
        return "PFS — Progression-free survival"
    if mid == "DSS":
        return "DSS — Disease-specific survival"
    if mid == "DFS":
        return "DFS — Disease-free survival"
    if mid == "EFS":
        return "EFS — Event-free survival"
    if mid == "RFS":
        return "RFS — Relapse-free survival"
    return mid + " — " + p


def _parse_cna_file(path, sample_to_patient, known_genes, add_variant):
    """Parse a cBioPortal GISTIC CNA matrix (genes x samples) if present."""
    if not os.path.isfile(path):
        return
    try:
        with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
            lines = [ln for ln in f if not ln.startswith("#")]
        if not lines:
            return
        reader = csv.reader(io.StringIO("".join(lines)), delimiter="\t")
        header = next(reader, None)
        if not header or len(header) < 2:
            return
        sample_cols = [(i, header[i].strip()) for i in range(1, len(header)) if header[i].strip()]
        for row in reader:
            if not row or not row[0].strip():
                continue
            gene = row[0].strip()
            if gene.startswith("Entrez") or gene == "Hugo_Symbol":
                continue
            for idx, sid in sample_cols:
                if idx >= len(row):
                    continue
                val = _safe_float(row[idx])
                if val is None:
                    continue
                alt = None
                if val >= 2:
                    alt = "AMP"
                elif val <= -1:
                    alt = "HETLOSS"
                if not alt:
                    continue
                pid = sample_to_patient.get(sid) or sample_to_patient.get(sid.upper()) or sid
                rec = {
                    "gene": gene,
                    "alteration": alt,
                    "classification": "CNA_" + alt,
                    "mutation_type": "CNA",
                    "consequence": "copy_number_alteration",
                    "variant_type": "CNA",
                    "sample_hint": sid,
                }
                add_variant(pid, sid, rec, dedupe_key=f"{gene}|CNA|{alt}")
    except OSError:
        return


def _parse_study(root, dsid, filename):
    """Parse an unpacked cBioPortal study directory into a dataset dict."""
    root = _find_study_root(root)
    meta = {}
    for fn in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        if fn.startswith("meta_") and fn.endswith(".txt"):
            meta[fn] = _parse_cbio_meta(os.path.join(root, fn))
    study_meta = {}
    for fn, m in meta.items():
        if fn == "meta_study.txt":
            study_meta = dict(m)
            break
    if not study_meta:
        # merge identifiers from first meta
        if meta:
            study_meta = dict(next(iter(meta.values())))

    def find_data(meta_key, defaults):
        m = meta.get(meta_key) or {}
        fn = m.get("data_filename")
        if fn and os.path.isfile(os.path.join(root, os.path.basename(fn))):
            return [os.path.join(root, os.path.basename(fn))]
        out = []
        for pat in defaults:
            if "*" in pat:
                import glob as _glob
                out.extend(sorted(_glob.glob(os.path.join(root, pat))))
            else:
                p = os.path.join(root, pat)
                if os.path.isfile(p):
                    out.append(p)
        # de-duplicate exact + wildcard matches (order preserved)
        seen = set()
        uniq = []
        for x in out:
            rp = os.path.realpath(x)
            if rp not in seen:
                seen.add(rp)
                uniq.append(x)
        return uniq

    patient_files = find_data("meta_clinical_patient.txt", ["data_clinical_patient.txt", "data_clinical_patient.tsv"])
    sample_files = find_data("meta_clinical_sample.txt", ["data_clinical_sample.txt", "data_clinical_sample.tsv"])
    if not patient_files and not sample_files:
        patient_files = [p for p in [os.path.join(root, "data_clinical.txt")] if os.path.isfile(p)]
        if patient_files:
            sample_files = patient_files
    mut_files = find_data("meta_mutations.txt", ["data_mutations.txt", "data_mutations_mskcc.txt", "data_mutations_extended.txt", "data_mutations*.txt", "data_mutations*.maf"])
    sv_files = find_data("meta_sv.txt", ["data_sv.txt", "data_sv*.txt"])
    cna_files = find_data("meta_cna.txt", ["data_cna.txt", "data_cna*.txt"])

    patient_clin = {}
    sample_clin = {}
    clinical_columns = []
    for pth in patient_files:
        fields, rows = _read_cbio_tsv(pth)
        for f in fields:
            if f and f not in clinical_columns:
                clinical_columns.append(f)
        for row in rows:
            pid = row.get("PATIENT_ID") or row.get("Patient_ID") or row.get("patient_id") or row.get("PATIENT") or ""
            pid = pid.strip()
            if not pid:
                continue
            cur = patient_clin.setdefault(pid, {})
            for k, v in row.items():
                if k:
                    cur[k] = v
    for pth in sample_files:
        fields, rows = _read_cbio_tsv(pth)
        for f in fields:
            if f and f not in clinical_columns:
                clinical_columns.append(f)
        for row in rows:
            sid = row.get("SAMPLE_ID") or row.get("Sample_ID") or row.get("sample_id") or row.get("Tumor_Sample_Barcode") or ""
            sid = sid.strip()
            if not sid:
                continue
            pid = (row.get("PATIENT_ID") or row.get("Patient_ID") or row.get("patient_id") or sid).strip()
            cur = sample_clin.setdefault(sid, {"_patient_id": pid, "clinical": {}})
            cur["_patient_id"] = pid or cur["_patient_id"]
            for k, v in row.items():
                if k:
                    cur["clinical"][k] = v
                    if k not in clinical_columns:
                        clinical_columns.append(k)

    samples_by_patient = {}
    sample_to_patient = {}
    for sid, info in sample_clin.items():
        pid = info.get("_patient_id") or sid
        sample_to_patient[sid] = pid
        samples_by_patient.setdefault(pid, [])
        if sid not in samples_by_patient[pid]:
            samples_by_patient[pid].append(sid)
    # infer patients from patient clinical
    for pid in patient_clin:
        samples_by_patient.setdefault(pid, [])

    patients = {}
    patient_order = []

    def ensure_patient(pid, sample_id=None):
        pid = str(pid or "").strip()
        if not pid:
            pid = str(sample_id or "").strip() or "UNKNOWN"
        if pid not in patients:
            patients[pid] = {
                "patient_id": pid,
                "sample_ids": [],
                "sample_clinical": [],
                "clinical": {},
                "variant_ids": [],
                "_var_set": set(),
                "mutation_rows": 0,
            }
            patient_order.append(pid)
        p = patients[pid]
        if sample_id:
            sid = str(sample_id).strip()
            if sid and sid not in p["sample_ids"]:
                p["sample_ids"].append(sid)
        return p

    for pid in sorted(patient_clin):
        ensure_patient(pid)
    for pid in sorted(samples_by_patient):
        p = ensure_patient(pid)
        for sid in samples_by_patient.get(pid, []):
            if sid not in p["sample_ids"]:
                p["sample_ids"].append(sid)

    # merged clinical: patient-level first, then primary sample-level fills missing columns
    for pid, p in patients.items():
        clin = {}
        clin.update(patient_clin.get(pid, {}))
        p["sample_clinical"] = []
        for sid in p["sample_ids"]:
            sc = dict((sample_clin.get(sid) or {}).get("clinical") or {})
            if sc:
                p["sample_clinical"].append({"sample_id": sid, "clinical": sc})
            for k, v in sc.items():
                if k not in clin or clin.get(k) in ("", None, "NA", "N/A"):
                    clin[k] = v
        p["clinical"] = clin

    # shared variant registry
    variants = {}
    variant_order = []

    def get_variant(rec):
        vid = rec["variant_id"]
        if vid not in variants:
            rec = dict(rec)
            rec["n_rows"] = 0
            rec["patient_set"] = set()
            rec["sample_set"] = set()
            rec["patients"] = []
            variants[vid] = rec
            variant_order.append(vid)
        v = variants[vid]
        v["n_rows"] = int(v.get("n_rows") or 0) + 1
        return v

    def add_variant(pid, sample_id, rec, dedupe_key=None):
        p = ensure_patient(pid, sample_id)
        mt = rec.get("mutation_type") or _mutation_type(rec.get("classification"))
        gene = str(rec.get("gene") or "").strip()
        if not gene:
            return
        if not rec.get("variant_id"):
            alt = _norm_alt(rec.get("alteration")) or str(rec.get("classification") or "")
            if mt in ("FUSION", "STRUCVAR"):
                alt = _norm_alt(rec.get("event_info") or alt)
            if not alt:
                alt = f"{rec.get('chromosome','')}:{rec.get('start','')}:{rec.get('ref','')}>{rec.get('alt','')}"
            rec["alteration"] = alt
            rec["variant_id"] = f"{gene.upper()}|{mt}|{alt.upper()}"
        else:
            rec.setdefault("alteration", _norm_alt(rec.get("alteration")))
        rec["patient_id"] = pid
        rec["sample_id"] = str(sample_id or "")
        rec["mutation_type"] = mt
        rec.setdefault("functional", True)
        # store first-example fields on aggregate below
        v = get_variant(rec)
        v["n_rows"] = v.get("n_rows", 0)
        if pid not in v["patient_set"]:
            v["patient_set"].add(pid)
            v["patients"].append(pid)
        if str(sample_id or "") and str(sample_id) not in v["sample_set"]:
            v["sample_set"].add(str(sample_id))
        # fill missing aggregate fields from example
        for k in ("classification", "consequence", "variant_type", "hgvsp_short", "hgvsp",
                  "protein_change", "chromosome", "start", "end", "ref", "alt",
                  "event_info", "sv_class", "sv_genes", "sv_partner", "transcript"):
            if rec.get(k) not in (None, "") and v.get(k) in (None, ""):
                v[k] = rec[k]
        if rec.get("variant_id") not in p["_var_set"]:
            p["_var_set"].add(rec["variant_id"])
            p["variant_ids"].append(rec["variant_id"])

    # MAF files
    MAF_FIELD_ALIASES = {
        "gene": ["Hugo_Symbol", "Hugo_Symbol "],
        "sample": ["Tumor_Sample_Barcode", "Tumor_Sample_Barcode ", "Sample_ID", "sample_id"],
    }
    for mpath in mut_files:
        fields, rows = _read_cbio_tsv(mpath)
        for row in rows:
            gene = (row.get("Hugo_Symbol") or row.get("Gene") or row.get("gene") or "").strip()
            sid = (row.get("Tumor_Sample_Barcode") or row.get("Sample_ID") or row.get("sample_id") or "").strip()
            if not gene or not sid:
                continue
            pid = sample_to_patient.get(sid) or sample_to_patient.get(sid.upper())
            if not pid:
                # try matching sample id as patient id directly
                if sid in patients:
                    pid = sid
                else:
                    pid = sid
            vc = (row.get("Variant_Classification") or row.get("Consequence") or "").strip()
            mt = _mutation_type(vc)
            if mt in ("SILENT", "NONCODING"):
                # count raw rows on patient for statistics, but do not simulate
                p = ensure_patient(pid, sid)
                p["mutation_rows"] = int(p.get("mutation_rows") or 0) + 1
                p.setdefault("nonfunctional_rows", 0)
                p["nonfunctional_rows"] = int(p.get("nonfunctional_rows") or 0) + 1
                continue
            if not _is_functional_class(vc) and mt not in ("OTHER",):
                p = ensure_patient(pid, sid)
                p["mutation_rows"] = int(p.get("mutation_rows") or 0) + 1
                p.setdefault("nonfunctional_rows", 0)
                p["nonfunctional_rows"] = int(p.get("nonfunctional_rows") or 0) + 1
                continue
            hgvsp_short = _norm_alt(row.get("HGVSp_Short") or row.get("Protein_Change") or "")
            hgvsp = str(row.get("HGVSp") or "").strip()
            protein_change = str(row.get("Protein_Change") or row.get("Protein_Change") or "").strip()
            alt = hgvsp_short or _norm_alt(protein_change) or _norm_alt(hgvsp)
            if not alt:
                chrom = str(row.get("Chromosome") or "").strip()
                start = str(row.get("Start_Position") or "").strip()
                ref = str(row.get("Reference_Allele") or "").strip()
                alt_base = str(row.get("Tumor_Seq_Allele2") or "").strip()
                alt = f"{chrom}:{start}:{ref}>{alt_base}"
            rec = {
                "gene": gene,
                "alteration": alt,
                "hgvsp_short": hgvsp_short,
                "hgvsp": hgvsp,
                "protein_change": protein_change,
                "classification": vc,
                "consequence": str(row.get("Consequence") or "").strip(),
                "variant_type": str(row.get("Variant_Type") or "").strip(),
                "mutation_type": mt,
                "chromosome": str(row.get("Chromosome") or "").strip(),
                "start": str(row.get("Start_Position") or "").strip(),
                "end": str(row.get("End_Position") or "").strip(),
                "ref": str(row.get("Reference_Allele") or "").strip(),
                "alt": str(row.get("Tumor_Seq_Allele2") or "").strip(),
                "transcript": str(row.get("Transcript_ID") or "").strip(),
                "functional": True,
            }
            add_variant(pid, sid, rec)
            p = ensure_patient(pid, sid)
            p["mutation_rows"] = int(p.get("mutation_rows") or 0) + 1

    # Structural variants
    for spath in sv_files:
        fields, rows = _read_cbio_tsv(spath)
        for row in rows:
            sid = (row.get("Sample_Id") or row.get("Sample_ID") or row.get("Tumor_Sample_Barcode") or "").strip()
            if not sid:
                continue
            pid = sample_to_patient.get(sid) or sample_to_patient.get(sid.upper()) or sid
            g1 = (row.get("Site1_Hugo_Symbol") or "").strip()
            g2 = (row.get("Site2_Hugo_Symbol") or "").strip()
            event_info = (row.get("Event_Info") or "").strip()
            sv_class = (row.get("Class") or "").strip()
            if not event_info and not g1 and not g2:
                continue
            # ignore pure intragenic deletions without a fusion partner unless known gene
            ev_upper = event_info.upper()
            genes = [g for g in (g1, g2) if g]
            known_genes_all = {r.get("gene", "").upper() for r in load_default_table()}
            chosen = next((g for g in genes if g.upper() in known_genes_all), None)
            if not chosen:
                # prefer the first symbol in event info / site2
                chosen = g2 or g1 or ""
            if not chosen:
                continue
            is_fusion = ("FUSION" in ev_upper or "TRANSLOCATION" in sv_class.upper() or "FUSION" in sv_class.upper())
            mt = "FUSION" if is_fusion else "STRUCVAR"
            # only keep events relevant to known genes or true fusions? keep fusions/rearrangements
            if not is_fusion and chosen.upper() not in known_genes_all:
                continue
            # Normalise verbose transcript fusion labels to a canonical partner pair when possible
            alt_event = event_info
            m = re.search(r"\(([A-Za-z0-9-]+)\s*[-–]\s*([A-Za-z0-9-]+)\)", event_info)
            if m:
                alt_event = f"{m.group(1)}-{m.group(2)} Fusion"
            rec = {
                "gene": chosen,
                "alteration": alt_event,
                "event_info": event_info,
                "sv_class": sv_class,
                "sv_genes": genes,
                "sv_partner": ",".join([g for g in genes if g != chosen]),
                "classification": sv_class or "Structural_Variant",
                "consequence": "structural_variant",
                "variant_type": "SV",
                "mutation_type": mt,
                "functional": True,
            }
            add_variant(pid, sid, rec)
            p = ensure_patient(pid, sid)
            p["mutation_rows"] = int(p.get("mutation_rows") or 0) + 1

    # Copy-number alterations (optional matrix)
    known_genes_all = {r.get("gene", "").upper() for r in load_default_table()}
    for cpath in cna_files:
        _parse_cna_file(cpath, sample_to_patient, known_genes_all, add_variant)

    # Finalise aggregate variants
    out_variants = []
    for vid in variant_order:
        v = variants[vid]
        v["n_patients"] = len(v.get("patients") or [])
        v["n_samples"] = len(v.get("sample_set") or [])
        v["patients"] = sorted(v.get("patients") or [])
        v["sample_ids"] = sorted(v.get("sample_set") or [])
        v.pop("patient_set", None)
        v.pop("sample_set", None)
        v["variant_id"] = vid
        out_variants.append(v)
    # sort registry by frequency descending for deterministic public order
    out_variants.sort(key=lambda v: (-int(v.get("n_patients") or 0), -int(v.get("n_rows") or 0),
                                     str(v.get("gene") or ""), str(v.get("alteration") or "")))

    # Build public patient list (ordered)
    patients_list = []
    for pid in patient_order:
        p = patients[pid]
        p.pop("_var_set", None)
        if not p["sample_ids"]:
            p["sample_ids"] = [pid]
        p["mutation_count"] = len(p.get("variant_ids") or [])
        clinical = p.get("clinical") or {}
        p["clinical"] = clinical
        p["sample_clinical"] = p.get("sample_clinical") or []
        patients_list.append(p)
    # survival extraction needs patients list
    metrics = _discover_survival_metrics(clinical_columns, patients_list)
    for md in metrics:
        vals = md.pop("values", {})
        for p in patients_list:
            p.setdefault("survival", {})[md["id"]] = vals.get(p["patient_id"])

    raw_count = sum(int(p.get("mutation_rows") or 0) for p in patients_list)
    nonfunctional = sum(int(p.get("nonfunctional_rows") or 0) for p in patients_list)
    functional_rows = sum(int(v.get("n_rows") or 0) for v in out_variants)
    study = {
        "id": study_meta.get("cancer_study_identifier") or study_meta.get("stable_id") or dsid,
        "name": study_meta.get("name") or study_meta.get("short_name") or filename,
        "description": study_meta.get("description") or "",
        "citation": study_meta.get("citation") or "",
        "pmid": study_meta.get("pmid") or "",
        "type_of_cancer": study_meta.get("type_of_cancer") or "",
    }
    ds = {
        "id": dsid,
        "filename": filename,
        "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "study": study,
        "clinical_columns": clinical_columns,
        "clinical_metrics": metrics,
        "patients": patients_list,
        "variants": out_variants,
        "stats": {
            "n_patients": len(patients_list),
            "n_samples": sum(len(p.get("sample_ids") or []) for p in patients_list),
            "n_clinical_columns": len(clinical_columns),
            "raw_mutation_rows": raw_count,
            "functional_mutation_rows": functional_rows,
            "nonfunctional_rows": nonfunctional,
            "unique_variants": len(out_variants),
            "n_genes": len({v.get("gene") for v in out_variants if v.get("gene")}),
            "n_structural_variants": sum(1 for v in out_variants if v.get("mutation_type") in ("FUSION", "STRUCVAR")),
            "n_cna_events": sum(1 for v in out_variants if v.get("mutation_type") == "CNA"),
        },
        "oncokb": {
            "active": False, "scope": "mapped", "annotated": 0, "kept": 0,
            "filtered": 0, "total_targets": 0, "updated": None,
        },
    }
    return ds


# ---------------------------------------------------------------------------
# Dataset upload / load / save
# ---------------------------------------------------------------------------
def _dataset_path(dsid):
    return os.path.join(dataset_dir(dsid), "dataset.json")


def load_dataset(dsid, with_table_assignments=False):
    if not valid_dataset_id(dsid):
        return None
    p = _dataset_path(dsid)
    ds = _json_load(p, None)
    if not isinstance(ds, dict):
        return None
    return ds


def save_dataset(ds):
    os.makedirs(dataset_dir(ds["id"]), exist_ok=True)
    _json_dump(_dataset_path(ds["id"]), ds)


def list_datasets():
    out = []
    if os.path.isdir(DATASETS_DIR):
        for dsid in sorted(os.listdir(DATASETS_DIR)):
            p = os.path.join(DATASETS_DIR, dsid, "dataset.json")
            if not os.path.isfile(p):
                continue
            ds = _json_load(p)
            if isinstance(ds, dict):
                out.append({
                    "id": ds.get("id", dsid),
                    "filename": ds.get("filename", ""),
                    "created": ds.get("created", ""),
                    "study": ds.get("study") or {},
                    "stats": ds.get("stats") or {},
                    "oncokb": ds.get("oncokb") or {},
                })
    out.sort(key=lambda x: x.get("created", ""), reverse=True)
    return out


def create_dataset_from_tar(filename, content):
    """Validate/extract a cBioPortal tar.gz upload and persist parsed dataset."""
    if not isinstance(content, (bytes, bytearray)) or not content:
        raise ValueError("empty upload")
    if len(content) > MAX_UPLOAD_BYTES:
        raise ValueError(f"upload too large ({len(content)} bytes; maximum {MAX_UPLOAD_BYTES})")
    if not (str(filename).lower().endswith(".tar.gz") or str(filename).lower().endswith(".tgz") or str(filename).lower().endswith(".tar")):
        raise ValueError("expected a cBioPortal .tar.gz archive")
    os.makedirs(DATASETS_DIR, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="cbio-upload-", dir=COHORT_DIR if os.path.isdir(COHORT_DIR) else None)
    try:
        tar_path = os.path.join(tmp, "upload.tar.gz")
        with open(tar_path, "wb") as f:
            f.write(bytes(content))
        extract_dir = os.path.join(tmp, "extracted")
        os.makedirs(extract_dir, exist_ok=True)
        try:
            _safe_extract_tar(tar_path, extract_dir)
        except (tarfile.TarError, EOFError) as e:
            raise ValueError("could not unpack archive: " + str(e))
        dsid = time.strftime("%Y%m%dT%H%M%S") + "-" + os.urandom(3).hex()
        ds = _parse_study(extract_dir, dsid, os.path.basename(str(filename)))
        ds["archive_size"] = len(content)
        ddir = dataset_dir(dsid)
        os.makedirs(ddir, exist_ok=True)
        # persist source archive for traceability
        try:
            with open(os.path.join(ddir, "source.tar.gz"), "wb") as f:
                f.write(bytes(content))
        except OSError:
            pass
        # initialise table from Norris defaults
        _json_dump(_table_path(dsid), load_default_table())
        _assign_dataset_variants(ds, load_table(dsid))
        save_dataset(ds)
        return ds
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def update_dataset_table(dsid, rows=None, reset=False):
    ds = load_dataset(dsid)
    if not ds:
        raise KeyError("unknown cohort dataset")
    if reset:
        table = load_default_table()
    else:
        if not isinstance(rows, list):
            raise ValueError("rows must be a list")
        if len(rows) > MAX_TABLE_ROWS:
            raise ValueError(f"too many muts2params rows (maximum {MAX_TABLE_ROWS})")
        table = []
        for i, r in enumerate(rows):
            if not isinstance(r, dict):
                raise ValueError(f"row {i + 1}: invalid row object")
            if not str(r.get("parameter", "")).strip():
                raise ValueError(f"row {i + 1}: parameter is required (use 0 for an explicit neutral row)")
            nr = _normalise_table_row(r, source="custom", idx=100000 + i)
            if not nr["gene"] or not nr["alteration"]:
                raise ValueError(f"row {i + 1}: gene and alteration are required")
            if _safe_float(r.get("amount")) is None:
                raise ValueError(f"row {i + 1}: amount must be a finite number")
            table.append(nr)
    _json_dump(_table_path(dsid), table)
    return _assign_dataset_variants(ds, table)


def _active_variant(ds, rec):
    if rec.get("functional") is False:
        return False
    ok = ds.get("oncokb") or {}
    if ok.get("active") and rec.get("oncokb_keep") is False:
        return False
    return True


def _assign_dataset_variants(ds, table=None):
    """Attach assignment/effect info to all variants and persist dataset."""
    if table is None:
        table = load_table(ds["id"])
    tindex = _build_table_index(table)
    for rec in ds.get("variants") or []:
        row = _lookup_row(rec, tindex)
        onco = rec.get("oncokb") if isinstance(rec.get("oncokb"), dict) else None
        _apply_effect(rec, row, onco)
        rec["active"] = _active_variant(ds, rec)
    ds["table_summary"] = {
        "rows": len(table),
        "updated": ds.get("table_summary", {}).get("updated") if table is None else time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    save_dataset(ds)
    return ds


def _variant_public(rec, include_patients=False):
    out = {
        "key": rec.get("variant_id"),
        "gene": rec.get("gene", ""),
        "alteration": rec.get("alteration", ""),
        "type": rec.get("mutation_type", ""),
        "classification": rec.get("classification", ""),
        "n_patients": int(rec.get("n_patients") or 0),
        "n_rows": int(rec.get("n_rows") or 0),
        "assigned": bool(rec.get("assigned")),
        "assigned_neutral": bool(rec.get("assigned_neutral")),
        "parameter": rec.get("parameter", ""),
        "amount": rec.get("amount", 1),
        "mapping_type": rec.get("mapping_type", ""),
        "effect": rec.get("effect", "unknown"),
        "effect_source": rec.get("effect_source", "heuristic"),
        "inferred_effect": rec.get("inferred_effect", rec.get("effect", "unknown")),
        "inferred_effect_source": rec.get("inferred_effect_source", "heuristic"),
        "active": bool(rec.get("active", rec.get("functional", True))),
    }
    ok = rec.get("oncokb") if isinstance(rec.get("oncokb"), dict) else None
    if ok:
        out["oncokb"] = {
            "oncogenic": ok.get("oncogenic"),
            "known_effect": ok.get("known_effect"),
            "highest_sensitive_level": ok.get("highest_sensitive_level"),
            "highest_resistance_level": ok.get("highest_resistance_level"),
            "kept": rec.get("oncokb_keep"),
        }
    if include_patients:
        out["patients"] = rec.get("patients") or []
        out["sample_ids"] = rec.get("sample_ids") or []
        out["examples"] = {k: rec.get(k) for k in ("hgvsp_short", "hgvsp", "protein_change", "event_info", "sv_genes", "chromosome", "start", "ref", "alt") if rec.get(k) not in (None, "")}
    return out


def _compute_unassigned(ds, table_index=None):
    if table_index is None:
        table_index = _build_table_index(load_table(ds["id"]))
    unassigned = []
    assigned_count = 0
    neutral_count = 0
    active_total = 0
    for rec in ds.get("variants") or []:
        if not _active_variant(ds, rec):
            continue
        active_total += 1
        row = _lookup_row(rec, table_index)
        if row is None:
            unassigned.append(rec)
        elif str(row.get("parameter", "0")).strip() in ("", "0"):
            neutral_count += 1
        else:
            assigned_count += 1
    unassigned.sort(key=lambda v: (-int(v.get("n_patients") or 0), -int(v.get("n_rows") or 0),
                                   str(v.get("gene") or ""), str(v.get("alteration") or "")))
    return unassigned, {"active_variants": active_total, "assigned": assigned_count,
                        "neutral": neutral_count, "unassigned": len(unassigned)}


def patient_param_mods(ds, patient, table_index=None, include_detail=False):
    """Compute a patient's parameter multipliers following the Norris grouping.

    Mutations are grouped by (parameter, amount) and counted; the amount is
    raised to that count (val^count), then factors for the same parameter from
    different amounts are multiplied together. Parameters mapped to 0/neutral
    are ignored.
    """
    if table_index is None:
        table_index = _build_table_index(load_table(ds.get("id", "")))
    vmap = {v.get("variant_id"): v for v in ds.get("variants") or []}
    pairs = []
    details = []
    for vid in patient.get("variant_ids") or []:
        rec = vmap.get(vid)
        if not rec or not _active_variant(ds, rec):
            continue
        row = _lookup_row(rec, table_index)
        if row is None:
            continue
        param = str(row.get("parameter", "0")).strip()
        if param in ("", "0"):
            continue
        amt = _safe_float(row.get("amount"))
        if amt is None:
            continue
        pairs.append((param, amt))
        details.append({
            "gene": rec.get("gene", ""), "alteration": rec.get("alteration", ""),
            "type": rec.get("mutation_type", ""), "parameter": param, "amount": amt,
            "_vid": vid,
        })
    groups = {}
    for p, a in pairs:
        groups[(p, a)] = groups.get((p, a), 0) + 1
    mods = {}
    for (p, a), cnt in groups.items():
        try:
            fac = a ** cnt
        except OverflowError:
            fac = float("inf")
        if not math.isfinite(fac):
            continue
        mods[p] = mods.get(p, 1.0) * fac
    mods = {p: _clean_num(v) for p, v in mods.items() if math.isfinite(v)}
    if include_detail:
        return mods, details
    return mods


def _clean_num(v):
    try:
        f = float(v)
    except Exception:
        return v
    if abs(f - round(f)) < 1e-12:
        return int(round(f))
    return round(f, 10)


def dataset_public(dsid, unassigned_limit=400, unassigned_offset=0, include_all_unassigned=False):
    ds = load_dataset(dsid)
    if not ds:
        raise KeyError("unknown cohort dataset")
    table = load_table(dsid)
    tindex = _build_table_index(table)
    unassigned, summary = _compute_unassigned(ds, tindex)
    if include_all_unassigned:
        unassigned_limit = len(unassigned)
        unassigned_offset = 0
    try:
        limit = max(0, min(int(unassigned_limit), 20000))
    except Exception:
        limit = 400
    try:
        offset = max(0, int(unassigned_offset))
    except Exception:
        offset = 0
    sliced = unassigned[offset:offset + limit]
    variants_by_id = {v.get("variant_id"): v for v in (ds.get("variants") or [])}
    patients = []
    for p in ds.get("patients") or []:
        try:
            mods, detail = patient_param_mods(ds, p, tindex, include_detail=True)
        except Exception:
            mods, detail = {}, []
        assigned_muts = [{k: v for k, v in d.items() if not k.startswith("_")} for d in detail]
        active_vids = [vid for vid in (p.get("variant_ids") or [])
                       if variants_by_id.get(vid) and _active_variant(ds, variants_by_id[vid])]
        patients.append({
            "patient_id": p.get("patient_id"),
            "sample_ids": p.get("sample_ids") or [],
            "clinical": p.get("clinical") or {},
            "sample_clinical": p.get("sample_clinical") or [],
            "survival": p.get("survival") or {},
            "mutation_count": len(active_vids),
            "param_mods": mods,
            "assigned_mutations": assigned_muts,
        })
    metrics = []
    for md in ds.get("clinical_metrics") or []:
        metrics.append({k: v for k, v in md.items() if k != "values"})
    ok = dict(ds.get("oncokb") or {})
    out = {
        "id": ds.get("id"),
        "filename": ds.get("filename"),
        "created": ds.get("created"),
        "study": ds.get("study") or {},
        "stats": ds.get("stats") or {},
        "clinical_columns": ds.get("clinical_columns") or [],
        "clinical_metrics": metrics,
        "patients": patients,
        "muts2params": {
            "rows": len(table),
            "active_variants": summary["active_variants"],
            "assigned": summary["assigned"],
            "neutral": summary["neutral"],
            "unassigned": summary["unassigned"],
            "updated": (ds.get("table_summary") or {}).get("updated"),
        },
        "unassigned": [_variant_public(v, include_patients=True) for v in sliced],
        "unassigned_total": len(unassigned),
        "unassigned_offset": offset,
        "unassigned_limit": limit,
        "oncokb": ok,
        "variants_summary": {
            "total": len(ds.get("variants") or []),
            "active": summary["active_variants"],
            "top_mutations": [_variant_public(v) for v in sorted(
                [x for x in (ds.get("variants") or []) if _active_variant(ds, x)],
                key=lambda v: (-int(v.get("n_patients") or 0), -int(v.get("n_rows") or 0),
                               str(v.get("gene") or ""), str(v.get("alteration") or "")))[:25]],
        },
    }
    return out


def get_table_public(dsid=None):
    rows = load_table(dsid) if dsid else load_default_table()
    out = []
    for i, r in enumerate(rows):
        rr = dict(r)
        rr["index"] = i
        out.append(rr)
    return {
        "dataset_id": dsid,
        "default_source": "Norris et al. (SiFTW/norrisEtAl Figure3/muts2ParamsNEW.csv)",
        "rows": out,
    }


def dataset_patients_for_simulation(dsid, patient_ids=None):
    """Return internal patients with effective mutation details for a run."""
    ds = load_dataset(dsid)
    if not ds:
        raise KeyError("unknown cohort dataset")
    table = load_table(dsid)
    tindex = _build_table_index(table)
    vmap = {v.get("variant_id"): v for v in ds.get("variants") or []}
    wanted = None
    if patient_ids:
        wanted = {str(x) for x in patient_ids}
    out = []
    for p in ds.get("patients") or []:
        pid = str(p.get("patient_id"))
        if wanted is not None and pid not in wanted:
            continue
        mods, details = patient_param_mods(ds, p, tindex, include_detail=True)
        active_vids = [vid for vid in (p.get("variant_ids") or [])
                       if vmap.get(vid) and _active_variant(ds, vmap[vid])]
        assigned_vids = {d.get("_vid") for d in details if d.get("_vid")}
        out.append({
            "patient_id": pid,
            "sample_ids": p.get("sample_ids") or [],
            "clinical": p.get("clinical") or {},
            "survival": p.get("survival") or {},
            "param_mods": mods,
            "assigned_mutations": [{k: v for k, v in d.items() if not k.startswith("_")} for d in details],
            "mutation_count": len(active_vids),
            "unassigned_mutation_count": max(0, len(active_vids) - len({d.get("_vid") for d in details if d.get("_vid")})),
        })
    return ds, out


# ---------------------------------------------------------------------------
# Optional OncoKB annotation / filtering
# ---------------------------------------------------------------------------
def _oncokb_cache_path(dsid):
    return os.path.join(dataset_dir(dsid), "oncokb_cache.json")


class _SameOriginRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow redirects only when scheme and host stay the same (never leak Authorization)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old = urllib.parse.urlsplit(req.full_url)
        new = urllib.parse.urlsplit(newurl)
        if (old.scheme, old.netloc.lower()) != (new.scheme, new.netloc.lower()):
            raise RuntimeError("OncoKB redirect to a different origin was blocked")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _oncokb_fetch(gene, alteration, api_key, base_url=None):
    base = (base_url or ONCOKB_BASE).rstrip("/")
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        raise RuntimeError("invalid OncoKB API base URL")
    qs = urllib.parse.urlencode({
        "hugoSymbol": gene,
        "alteration": alteration,
        "referenceGenome": "GRCh37",
    })
    url = base + "/annotate/mutations/byProteinChange?" + qs
    req = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + str(api_key),
        "Accept": "application/json",
        "User-Agent": "bcellModelApp-cohort/1.0",
    })
    opener = urllib.request.build_opener(_SameOriginRedirectHandler())
    try:
        with opener.open(req, timeout=20) as resp:
            raw = resp.read()
        data = json.loads(raw.decode("utf-8", errors="replace") or "{}")
        if not isinstance(data, dict):
            return {"_status": "invalid_response"}
        return data
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise PermissionError("OncoKB rejected the API key (HTTP %d)." % e.code)
        if e.code in (400, 404, 422):
            return {"_status": "not_found", "_http": e.code}
        if e.code == 429:
            raise RuntimeError("OncoKB rate limit reached (HTTP 429); try again later.")
        raise RuntimeError("OncoKB request failed (HTTP %d)" % e.code)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise RuntimeError("OncoKB request failed: " + str(getattr(e, "reason", e)))


def _summarise_oncokb_response(data):
    if not isinstance(data, dict) or data.get("_status") or data.get("_error"):
        return None
    eff = data.get("mutationEffect") if isinstance(data.get("mutationEffect"), dict) else {}
    return {
        "oncogenic": data.get("oncogenic") or data.get("oncogenicClassification") or "",
        "known_effect": eff.get("knownEffect") or data.get("mutationEffect") or "",
        "effect_description": eff.get("description") or "",
        "highest_sensitive_level": data.get("highestSensitiveLevel") or "",
        "highest_resistance_level": data.get("highestResistanceLevel") or "",
        "query": data.get("query") if isinstance(data.get("query"), dict) else {},
        "raw_status": data.get("_status"),
    }


def _oncokb_target_variants(ds, table, scope="mapped"):
    if scope == "all":
        genes = None
    else:
        genes = {str(r.get("gene") or "").strip().upper() for r in table if r.get("gene")}
    out = []
    for rec in ds.get("variants") or []:
        mt = str(rec.get("mutation_type") or "").upper()
        if mt not in ("MISSENSE", "TRUNC", "SPLICE", "INFRAME"):
            continue
        gene = str(rec.get("gene") or "").strip()
        alt = _norm_alt(rec.get("alteration"))
        if not gene or not alt:
            continue
        if genes is not None and gene.upper() not in genes:
            continue
        out.append((gene, alt, rec))
    return out


def annotate_oncokb(dsid, api_key, scope="mapped", apply_filter=True, base_url=None, max_workers=4):
    ds = load_dataset(dsid)
    if not ds:
        raise KeyError("unknown cohort dataset")
    if not api_key or not str(api_key).strip():
        raise ValueError("An OncoKB API key is required to use OncoKB filtering.")
    scope = "all" if str(scope).lower() == "all" else "mapped"
    table = load_table(dsid)
    targets = _oncokb_target_variants(ds, table, scope=scope)
    # unique query keys
    queries = {}
    for gene, alt, rec in targets:
        qkey = f"{gene.upper()}|{alt.upper()}"
        if qkey not in queries:
            queries[qkey] = (gene, alt)
    cache = _json_load(_oncokb_cache_path(dsid), {})
    if not isinstance(cache, dict):
        cache = {}
    # only fetch keys for the selected scope/genes that are not cached
    to_fetch = {}
    for qkey, (gene, alt) in queries.items():
        if qkey in cache:
            continue
        # cached not_found entries are considered cached; retry only if explicit force? keep
        to_fetch[qkey] = (gene, alt)
    if to_fetch:
        base = base_url or ONCOKB_BASE
        errors = []
        with ThreadPoolExecutor(max_workers=max(1, min(int(max_workers or 4), 8))) as ex:
            futs = {ex.submit(_oncokb_fetch, g, a, api_key, base): (k, g, a) for k, (g, a) in to_fetch.items()}
            for fut in as_completed(futs):
                qkey, gene, alt = futs[fut]
                try:
                    res = fut.result()
                    cache[qkey] = res if isinstance(res, dict) else {"_status": "invalid_response"}
                except PermissionError:
                    # abort remaining work; propagate permission error
                    for f2 in futs:
                        f2.cancel()
                    raise
                except Exception as e:  # network/rate errors -> fail whole annotation clearly
                    errors.append(str(e))
                    for f2 in futs:
                        f2.cancel()
                    break
        _json_dump(_oncokb_cache_path(dsid), cache)
        if errors:
            raise RuntimeError(errors[0])
    # apply annotations to all variants (including targets outside selected scope if cached? only targets)
    target_ids = {rec.get("variant_id") for _g, _a, rec in targets}
    for rec in ds.get("variants") or []:
        gene = str(rec.get("gene") or "").strip().upper()
        alt = _norm_alt(rec.get("alteration")).upper()
        qkey = f"{gene}|{alt}"
        if rec.get("variant_id") in target_ids and qkey in cache:
            summary = _summarise_oncokb_response(cache[qkey])
            if summary is not None:
                rec["oncokb"] = summary
                rec["oncokb_keep"] = str(summary.get("oncogenic") or "").lower() in ("oncogenic", "likely oncogenic")
            else:
                rec["oncokb"] = None
                rec["oncokb_keep"] = False
        elif rec.get("variant_id") in target_ids:
            rec["oncokb_keep"] = False
        else:
            # Non-target variants (CNA/SV/genes outside mapped scope) are not
            # filtered; clear any stale keep=False from an earlier wider scope.
            rec["oncokb_keep"] = True
    # if filter is disabled, mark all keep true conceptually; active flag drives exclusion
    total_targets = len(target_ids)
    annotated = sum(1 for _g, _a, rec in targets if isinstance(rec.get("oncokb"), dict))
    kept_targets = sum(1 for _g, _a, rec in targets if isinstance(rec.get("oncokb"), dict)
                       and str((rec.get("oncokb") or {}).get("oncogenic") or "").lower() in ("oncogenic", "likely oncogenic"))
    # re-apply assignments/effects (OncoKB effect can update inferred effect for unassigned variants)
    ds["oncokb"] = {
        "active": bool(apply_filter),
        "scope": scope,
        "annotated": annotated,
        "kept": kept_targets,
        "filtered": max(0, total_targets - kept_targets),
        "total_targets": total_targets,
        "updated": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    tindex = _build_table_index(table)
    for rec in ds.get("variants") or []:
        row = _lookup_row(rec, tindex)
        onco = rec.get("oncokb") if isinstance(rec.get("oncokb"), dict) else None
        _apply_effect(rec, row, onco)
        rec["active"] = _active_variant(ds, rec)
    save_dataset(ds)
    return ds


def set_oncokb_filter(dsid, active):
    ds = load_dataset(dsid)
    if not ds:
        raise KeyError("unknown cohort dataset")
    ok = ds.get("oncokb") or {}
    if active and not ok.get("updated"):
        raise ValueError("Annotate the dataset with OncoKB first (API key required).")
    ok["active"] = bool(active)
    ds["oncokb"] = ok
    for rec in ds.get("variants") or []:
        rec["active"] = _active_variant(ds, rec)
    save_dataset(ds)
    return ds


# ---------------------------------------------------------------------------
# Metrics / cohort result import & analysis
# ---------------------------------------------------------------------------
_COUNT_BASES = {"n_tumour", "n_genmax", "births", "deaths_mito", "deaths_other"}


def compute_patient_metrics(series_path, species_path=None):
    metrics = {}
    species_names = set()
    # series.csv
    if series_path and os.path.isfile(series_path):
        try:
            with open(series_path, newline="", encoding="utf-8-sig") as f:
                rd = csv.DictReader(f)
                rows = list(rd)
            if rows and rd.fieldnames:
                tcol = rd.fieldnames[0]
                times_all = [_safe_float(r.get(tcol)) for r in rows]
                for col in rd.fieldnames[1:]:
                    if not col or col.startswith("sd_"):
                        continue
                    base = col[5:] if col.startswith("mean_") else col
                    if not base:
                        continue
                    pts = []
                    for r, t in zip(rows, times_all):
                        v = _safe_float(r.get(col))
                        if t is not None and v is not None:
                            pts.append((t, v))
                    if not pts:
                        continue
                    pts.sort(key=lambda x: x[0])
                    metrics["avg_" + base] = _trapz_avg(pts)
                    metrics["peak_" + base] = max(v for _, v in pts)
                    metrics["final_" + base] = pts[-1][1]
                    metrics["auc_" + base] = _trapz_auc(pts)
                    if base in _COUNT_BASES:
                        species_names.add(base)
        except Exception:
            pass
    # species_series.csv (all species means, including those not in series.csv)
    if species_path and os.path.isfile(species_path):
        try:
            with open(species_path, newline="", encoding="utf-8-sig") as f:
                rd = csv.DictReader(f)
                rows = list(rd)
            if rows and rd.fieldnames:
                tcol = rd.fieldnames[0]
                times_all = [_safe_float(r.get(tcol)) for r in rows]
                for col in rd.fieldnames[1:]:
                    if not col or not col.startswith("mean_"):
                        continue
                    base = col[5:]
                    if not base or base in _COUNT_BASES:
                        continue
                    species_names.add(base)
                    # skip duplicate species metrics already computed from series.csv
                    if ("avg_" + base) in metrics:
                        continue
                    pts = []
                    for r, t in zip(rows, times_all):
                        v = _safe_float(r.get(col))
                        if t is not None and v is not None:
                            pts.append((t, v))
                    if not pts:
                        continue
                    pts.sort(key=lambda x: x[0])
                    metrics["avg_" + base] = _trapz_avg(pts)
                    metrics["peak_" + base] = max(v for _, v in pts)
                    metrics["final_" + base] = pts[-1][1]
                    metrics["auc_" + base] = _trapz_auc(pts)
        except Exception:
            pass
    # ensure every count/species has finite metrics; clean nonfinite
    out = {}
    for k, v in metrics.items():
        try:
            fv = float(v)
            if math.isfinite(fv):
                out[k] = round(fv, 8)
        except Exception:
            pass
    return out


def _trapz_auc(pts):
    if not pts:
        return None
    if len(pts) == 1:
        return 0.0
    area = 0.0
    for (t0, v0), (t1, v1) in zip(pts, pts[1:]):
        dt = t1 - t0
        if dt > 0:
            area += (v0 + v1) * 0.5 * dt
    return area


def _trapz_avg(pts):
    if not pts:
        return None
    if len(pts) == 1:
        return pts[0][1]
    t0, t1 = pts[0][0], pts[-1][0]
    area = _trapz_auc(pts)
    if t1 > t0:
        return area / (t1 - t0)
    return sum(v for _, v in pts) / len(pts)


def _aggregate_cohort_series(patient_outputs, dest_dir):
    """Create a top-level mean n_tumour series across patients for Compare."""
    per_time = {}
    per_time_counts = {}
    for po in patient_outputs or []:
        if not po.get("ok"):
            continue
        sp = os.path.join(po.get("result_patient_dir") or "", "series.csv")
        if not os.path.isfile(sp):
            continue
        try:
            with open(sp, newline="", encoding="utf-8-sig") as f:
                rd = csv.DictReader(f)
                if not rd.fieldnames or "n_tumour" not in rd.fieldnames:
                    continue
                tcol = rd.fieldnames[0]
                for row in rd:
                    t = _safe_float(row.get(tcol))
                    v = _safe_float(row.get("n_tumour"))
                    if t is None or v is None:
                        continue
                    per_time.setdefault(t, []).append(v)
        except Exception:
            continue
    if not per_time:
        return None
    times = sorted(per_time)
    out_path = os.path.join(dest_dir, "series.csv")
    with open(out_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["time_h", "n_tumour", "rep_sd_n_tumour"])
        for t in times:
            vals = per_time[t]
            mean_v = sum(vals) / len(vals)
            if len(vals) > 1:
                var = sum((v - mean_v) ** 2 for v in vals) / (len(vals) - 1)
                sd_v = math.sqrt(max(0.0, var))
            else:
                sd_v = 0.0
            w.writerow([_fmt_num(t), _fmt_num(mean_v), _fmt_num(sd_v)])
    return out_path


def _fmt_num(v):
    try:
        f = float(v)
    except Exception:
        return ""
    if not math.isfinite(f):
        return ""
    if abs(f - round(f)) < 1e-9:
        return str(int(round(f)))
    return ("%.8g" % f)


def build_metrics_catalog(metrics_maps):
    names = set()
    for m in metrics_maps:
        names.update(m.keys())
    all_names = sorted(names)

    def group_of(name):
        base = re.sub(r"^(avg|peak|final|auc)_", "", name)
        if base in _COUNT_BASES:
            return "count"
        return "protein"

    def nice_label(name):
        m = re.match(r"^(avg|peak|final|auc)_(.*)$", name)
        pref = {"avg": "Average", "peak": "Peak", "final": "Final", "auc": "AUC"}.get(m.group(1), m.group(1)) if m else ""
        base = m.group(2) if m else name
        return (pref + " " + base).strip()

    catalog = {"all": all_names, "protein": [], "count": [], "labels": {}, "groups": {}}
    for n in all_names:
        g = group_of(n)
        catalog[g].append(n)
        catalog["labels"][n] = nice_label(n)
        catalog["groups"][n] = g
    return catalog


def import_cohort_result(ds, patient_outputs, spec, slug=None):
    """Import all per-patient bulk outputs into one cohort result directory.

    patient_outputs: list of {patient_id, ok, outdir, error, param_mods, details}
    """
    import shutil as _shutil
    if slug is None:
        slug = "cohort-" + re.sub(r"[^a-z0-9]+", "-", str(spec.get("_job_id") or time.strftime("%Y%m%dT%H%M%S"))).strip("-")
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", slug).strip("-").lower()
    if not slug:
        slug = "cohort-" + os.urandom(3).hex()
    rdir = os.path.join(RESULTS_ROOT, slug)
    if os.path.isdir(rdir):
        _shutil.rmtree(rdir)
    os.makedirs(os.path.join(rdir, "patients"), exist_ok=True)
    dsid = ds.get("id")
    ds_table_index = _build_table_index(load_table(dsid)) if dsid else None
    pvmap = {v.get("variant_id"): v for v in (ds.get("variants") or [])}
    used_dirs = set()
    patients_meta = []
    metrics_by_pid = {}
    for idx, po in enumerate(patient_outputs or []):
        pid = str(po.get("patient_id") or ("patient-%d" % (idx + 1)))
        safe = safe_id(pid, "patient")
        base_safe = safe
        n = 2
        while safe in used_dirs:
            safe = base_safe + "-" + str(n)
            n += 1
        used_dirs.add(safe)
        pdir = os.path.join(rdir, "patients", safe)
        os.makedirs(pdir, exist_ok=True)
        ok = bool(po.get("ok"))
        error = po.get("error")
        metrics = {}
        output_dir_rel = None
        if ok and po.get("outdir") and os.path.isdir(po["outdir"]):
            src = po["outdir"]
            copied = []
            for fn in ("series.csv", "species_series.csv", "config.json", "timing.txt"):
                sp = os.path.join(src, fn)
                if os.path.isfile(sp):
                    shutil.copy(sp, os.path.join(pdir, fn))
                    copied.append(fn)
            # optional run log trimmed
            logp = po.get("log_path")
            if logp and os.path.isfile(logp):
                try:
                    tail = ""
                    with open(logp, "rb") as lf:
                        lf.seek(max(0, os.path.getsize(logp) - 8000))
                        tail = lf.read().decode(errors="replace")
                    with open(os.path.join(pdir, "run.log"), "w") as outl:
                        outl.write(tail)
                except Exception:
                    pass
            if copied:
                output_dir_rel = "patients/" + safe
            metrics = compute_patient_metrics(os.path.join(pdir, "series.csv"),
                                              os.path.join(pdir, "species_series.csv"))
        metrics_by_pid[pid] = metrics
        # find dataset patient record for clinical/survival/variant ids
        dspat = None
        for p in ds.get("patients") or []:
            if str(p.get("patient_id")) == pid:
                dspat = p
                break
        clin = (dspat or {}).get("clinical") or {}
        surv = (dspat or {}).get("survival") or {}
        assigned = []
        # derive assigned mutation details from param mods? use po details if supplied
        for d in po.get("details") or []:
            assigned.append({
                "gene": d.get("gene", ""), "alteration": d.get("alteration", ""),
                "type": d.get("type", ""), "parameter": d.get("parameter", ""),
                "amount": d.get("amount", 1),
            })
        patients_meta.append({
            "patient_id": pid,
            "safe_id": safe,
            "sample_ids": (dspat or {}).get("sample_ids") or po.get("sample_ids") or [],
            "clinical": clin,
            "survival": surv,
            "status": "completed" if ok else "failed",
            "error": error,
            "param_mods": po.get("param_mods") or {},
            "assigned_mutations": assigned,
            "mutation_count": int((po.get("mutation_count") if po.get("mutation_count") is not None else (dspat or {}).get("mutation_count")) or 0),
            "unassigned_mutation_count": po.get("unassigned_mutation_count"),
            "output_dir": output_dir_rel,
            "log_file": ("patients/" + safe + "/run.log") if os.path.isfile(os.path.join(pdir, "run.log")) else None,
        })
    # aggregate top-level series for Compare
    agg_po = []
    for pm in patients_meta:
        if pm.get("status") == "completed" and pm.get("output_dir"):
            agg_po.append({"ok": True, "result_patient_dir": os.path.join(rdir, pm["output_dir"])})
    _aggregate_cohort_series(agg_po, rdir)
    # metrics catalog
    catalog = build_metrics_catalog(list(metrics_by_pid.values()))
    # write metrics.json & metrics.csv
    _json_dump(os.path.join(rdir, "metrics.json"), metrics_by_pid)
    all_metrics = catalog["all"]
    with open(os.path.join(rdir, "metrics.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["patient_id", "status"] + all_metrics)
        for pm in patients_meta:
            m = metrics_by_pid.get(pm["patient_id"], {})
            w.writerow([pm["patient_id"], pm["status"]] + [_fmt_num(m.get(k)) if k in m else "" for k in all_metrics])
    # clinical.csv (merged clinical columns + survival fields)
    all_clin_cols = []
    for pm in patients_meta:
        for k in (pm.get("clinical") or {}):
            if k not in all_clin_cols:
                all_clin_cols.append(k)
    surv_ids = [m.get("id") for m in (ds.get("clinical_metrics") or [])]
    with open(os.path.join(rdir, "clinical.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["patient_id", "sample_ids"] + all_clin_cols + ["SURVIVAL_" + str(s) + "_MONTHS" for s in surv_ids] +
                   ["SURVIVAL_" + str(s) + "_EVENT" for s in surv_ids])
        for pm in patients_meta:
            clin = pm.get("clinical") or {}
            surv = pm.get("survival") or {}
            row = [pm["patient_id"], ",".join(pm.get("sample_ids") or [])]
            row += [clin.get(k, "") for k in all_clin_cols]
            for sid in surv_ids:
                sv = surv.get(sid) or {}
                row.append(_fmt_num(sv.get("time")) if sv.get("time") is not None else "")
            for sid in surv_ids:
                sv = surv.get(sid) or {}
                row.append(str(sv.get("event")) if sv.get("event") is not None else "")
            w.writerow(row)
    # patient assignments/params CSV
    with open(os.path.join(rdir, "patient_parameters.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["patient_id", "parameter", "multiplier"])
        for pm in patients_meta:
            for p_, v_ in sorted((pm.get("param_mods") or {}).items()):
                w.writerow([pm["patient_id"], p_, _fmt_num(v_)])
    _json_dump(os.path.join(rdir, "patients.json"), {
        "slug": slug,
        "dataset_id": dsid,
        "patients": patients_meta,
    })
    # metadata
    n_done = sum(1 for pm in patients_meta if pm["status"] == "completed")
    n_fail = len(patients_meta) - n_done
    title = str(spec.get("name") or "").strip() or ("Cohort — " + str((ds.get("study") or {}).get("name") or dsid))
    cond_spec = spec
    if isinstance(spec.get("conditions"), list) and spec["conditions"]:
        c0 = spec["conditions"][0] if isinstance(spec["conditions"][0], dict) else {}
        cond_spec = dict(spec, **{k: c0[k] for k in ("curves", "treatment", "mutations", "name") if k in c0})
    treat = cond_spec.get("treatment") if isinstance(cond_spec.get("treatment"), dict) else {}
    series_path = os.path.join(rdir, "series.csv")
    ser_vars = []
    if os.path.isfile(series_path):
        try:
            with open(series_path, newline="") as f:
                ser_vars = next(csv.reader(f), [])
        except Exception:
            ser_vars = []
    meta = {
        "slug": slug,
        "title": title,
        "kind": "cohort",
        "mode": "cohort",
        "run_type": "cohort",
        "condition": str(cond_spec.get("condition_name") or cond_spec.get("name") or "cohort"),
        "treatment": treat.get("name", "none"),
        "treatment_start_h": float(treat.get("start_h", 0) or 0),
        "divCV": cond_spec.get("divCV"),
        "n_founders": int(cond_spec.get("n_founders", 100) or 100),
        "duration_h": float(cond_spec.get("duration_h", 72) or 72),
        "seed": int(cond_spec.get("seed", 123) or 123),
        "replicates": 1,
        "replicate_seeds": [int(cond_spec.get("seed", 123) or 123)],
        "screened": bool(spec.get("_screen", False)),
        "has_snapshots": False,
        "series_vars": ser_vars,
        "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "source": "cohort dataset " + str(ds.get("filename") or dsid),
        "model_id": spec.get("model_id", "tf7-combined"),
        "dataset_id": dsid,
        "dataset_name": (ds.get("study") or {}).get("name") or dsid,
        "dataset_filename": ds.get("filename"),
        "n_patients": len(patients_meta),
        "n_completed": n_done,
        "n_failed": n_fail,
        "failed_patients": [pm["patient_id"] for pm in patients_meta if pm["status"] != "completed"],
        "completed_patients": [pm["patient_id"] for pm in patients_meta if pm["status"] == "completed"],
        "clinical_metrics": [{k: v for k, v in md.items() if k != "values"} for md in (ds.get("clinical_metrics") or [])],
        "metrics_catalog": catalog,
        "job_id": spec.get("_job_id"),
        "files": [],
    }
    # top-level files list (excluding dirs)
    meta["files"] = sorted(x for x in os.listdir(rdir) if os.path.isfile(os.path.join(rdir, x)))
    _json_dump(os.path.join(rdir, "metadata.json"), meta)
    return slug, meta


def generate_cohort_repro_zip(slug):
    """Build a self-contained zip for a cohort result (metadata, tables, patient configs/series)."""
    import io as _io
    import zipfile as _zipfile
    payload = cohort_payload(slug)
    if not payload:
        return None
    meta = payload.get("metadata") or {}
    rdir = os.path.join(RESULTS_ROOT, slug)
    buf = _io.BytesIO()
    with _zipfile.ZipFile(buf, "w", _zipfile.ZIP_DEFLATED) as zf:
        def add_file(path, arcname=None):
            if os.path.isfile(path):
                zf.write(path, arcname or os.path.basename(path))
        for fn in ("metadata.json", "patients.json", "metrics.csv", "metrics.json", "clinical.csv",
                   "patient_parameters.csv", "series.csv", "figure_presets.json"):
            add_file(os.path.join(rdir, fn), fn)
        # Include top-level cohort config / tables where present
        for pm in payload.get("patients") or []:
            od = pm.get("output_dir")
            if not od:
                continue
            base = os.path.join(rdir, od)
            for fn in ("config.json", "series.csv", "run.log"):
                add_file(os.path.join(base, fn), od + "/" + fn)
        # active muts2params table for reproducibility (if dataset remains available)
        dsid = meta.get("dataset_id")
        if dsid and valid_dataset_id(dsid):
            table = load_table(dsid)
            if table:
                lines = ["TYPE,ALTERATION,GENE,PARAMETER,AMOUNT"]
                for r in table:
                    def q(v):
                        sv = str(v if v is not None else "")
                        return '"' + sv.replace('"', '""') + '"' if ("," in sv or '"' in sv) else sv
                    lines.append(",".join(q(r.get(k, "")) for k in ("type", "alteration", "gene", "parameter", "amount")))
                zf.writestr("cohort_muts2params.csv", "\n".join(lines) + "\n")
        readme = (
            "Patient cohort result reproduction bundle\n"
            "=========================================\n\n"
            "Slug: %s\nTitle: %s\nDataset: %s (%s)\n"
            "Run type: cohort (patient-specific bulk simulations)\n"
            "Model: %s\nFounders per patient: %s\nDuration (h): %s\nSeed: %s\n"
            "Patients: %s (%s completed, %s failed)\n\n"
            "This bundle contains the cohort metadata, per-patient clinical/survival information,\n"
            "derived metrics, patient parameters, and each patient's Julia bulk-run config.json.\n"
            "To recreate the cohort in the web app:\n"
            "  Open New run -> Run type = Cohort, load or upload the same cBioPortal .tar.gz,\n"
            "  ensure the muts2params table matches cohort_muts2params.csv, set Founders/Duration/Seed,\n"
            "  configure the same model, curves and treatment, then Submit run.\n\n"
            "To reproduce per-patient runs directly with Julia:\n"
            "  JULIA_NUM_THREADS=<cores> julia --project=<app>/julia <app>/julia/tools/run_bulk.jl \\\n"
            "      patients/<patient>/config.json <outdir>\n"
            "Each config.json includes the patient's mapped mutation multipliers.\n"
        ) % (
            slug, meta.get("title", ""), meta.get("dataset_name", ""), meta.get("dataset_id", ""),
            meta.get("model_id", "tf7-combined"), meta.get("n_founders"), meta.get("duration_h"),
            meta.get("seed"), meta.get("n_patients"), meta.get("n_completed"), meta.get("n_failed"),
        )
        zf.writestr("README.txt", readme)
    return buf.getvalue()


def _write_builtin_result_files(bundle, force=False):
    """Materialize one tracked reproduced-cohort bundle into data/results/<slug>."""
    slug = str(bundle.get("slug") or "").strip()
    if not slug or not valid_dataset_id(slug):
        raise ValueError("invalid builtin cohort slug")
    rdir = os.path.join(RESULTS_ROOT, slug)
    meta = bundle.get("metadata") or {}
    if os.path.isfile(os.path.join(rdir, "metadata.json")) and not force:
        return meta
    os.makedirs(rdir, exist_ok=True)
    _json_dump(os.path.join(rdir, "metadata.json"), meta)
    _json_dump(os.path.join(rdir, "patients.json"), bundle.get("patients") or {"slug": slug, "patients": []})
    metrics = bundle.get("metrics") or {}
    _json_dump(os.path.join(rdir, "metrics.json"), metrics)
    fp = bundle.get("figure_presets")
    if isinstance(fp, dict):
        _json_dump(os.path.join(rdir, "figure_presets.json"), fp)
    patients = (bundle.get("patients") or {}).get("patients") or []
    # metrics.csv
    catalog = meta.get("metrics_catalog") or {}
    all_metrics = catalog.get("all") or []
    with open(os.path.join(rdir, "metrics.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["patient_id", "status"] + all_metrics)
        for p in patients:
            pid = str(p.get("patient_id"))
            mvals = metrics.get(pid) or {}
            w.writerow([pid, p.get("status", "completed")] + [_fmt_num(mvals.get(k)) if mvals.get(k) is not None else "" for k in all_metrics])
    # clinical.csv
    clin_cols = []
    for p in patients:
        for k in (p.get("clinical") or {}):
            if k not in clin_cols:
                clin_cols.append(k)
    sids = [str(m.get("id")) for m in (meta.get("clinical_metrics") or []) if m.get("id")]
    with open(os.path.join(rdir, "clinical.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["patient_id", "sample_ids"] + clin_cols + ["SURVIVAL_" + x + "_MONTHS" for x in sids] + ["SURVIVAL_" + x + "_EVENT" for x in sids])
        for p in patients:
            clin = p.get("clinical") or {}
            surv = p.get("survival") or {}
            row = [str(p.get("patient_id")), ",".join(p.get("sample_ids") or [])]
            row += [clin.get(k, "") for k in clin_cols]
            for sid in sids:
                sv = surv.get(sid) or {}
                row.append(_fmt_num(sv.get("time")) if sv.get("time") is not None else "")
            for sid in sids:
                sv = surv.get(sid) or {}
                row.append(str(sv.get("event")) if sv.get("event") is not None else "")
            w.writerow(row)
    # patient_parameters.csv
    with open(os.path.join(rdir, "patient_parameters.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["patient_id", "parameter", "multiplier"])
        for p in patients:
            for pname, val in sorted((p.get("param_mods") or {}).items()):
                w.writerow([str(p.get("patient_id")), pname, _fmt_num(val)])
    return meta


def ensure_builtin_cohort_datasets(force=False):
    """Materialize tracked reproduced cohort datasets + exact mapping tables into data/cohort/datasets."""
    global _BUILTIN_DATASETS_ENSURED
    if _BUILTIN_DATASETS_ENSURED and not force:
        return []
    if not os.path.isdir(BUILTIN_DATASET_DIR):
        _BUILTIN_DATASETS_ENSURED = True
        return []
    os.makedirs(DATASETS_DIR, exist_ok=True)
    out = []
    for fn in sorted(os.listdir(BUILTIN_DATASET_DIR)):
        if not fn.endswith('.json.gz'):
            continue
        path = os.path.join(BUILTIN_DATASET_DIR, fn)
        try:
            with gzip.open(path, 'rt', encoding='utf-8') as f:
                bundle = json.load(f)
            ds = bundle.get('dataset') or {}
            slug = str(bundle.get('slug') or ds.get('id') or fn[:-8])
            if not valid_dataset_id(slug):
                continue
            ddir = dataset_dir(slug)
            dpath = os.path.join(ddir, 'dataset.json')
            tpath = os.path.join(ddir, 'muts2params.json')
            if force or not os.path.isfile(dpath) or not os.path.isfile(tpath):
                os.makedirs(ddir, exist_ok=True)
                ds['id'] = slug
                _json_dump(dpath, ds)
                _json_dump(tpath, bundle.get('table') or [])
            out.append({'id': slug, 'dataset': ds})
        except Exception:
            continue
    _BUILTIN_DATASETS_ENSURED = True
    return out


def ensure_builtin_cohort_results(force=False):
    """Ensure tracked reproduced cohorts are present as built-in cohort results."""
    global _BUILTIN_ENSURED
    try:
        ensure_builtin_cohort_datasets(force=force)
    except Exception:
        pass
    if _BUILTIN_ENSURED and not force:
        return []
    if not os.path.isdir(BUILTIN_REPRO_DIR):
        _BUILTIN_ENSURED = True
        return []
    os.makedirs(RESULTS_ROOT, exist_ok=True)
    metas = []
    for fn in sorted(os.listdir(BUILTIN_REPRO_DIR)):
        if not fn.endswith(".json.gz"):
            continue
        path = os.path.join(BUILTIN_REPRO_DIR, fn)
        try:
            with gzip.open(path, "rt", encoding="utf-8") as f:
                bundle = json.load(f)
            meta = _write_builtin_result_files(bundle, force=force)
            if meta:
                metas.append(meta)
        except Exception:
            continue
    # Merge built-in entries into results_index.json without dropping other results.
    idx_path = os.path.join(RESULTS_ROOT, "results_index.json")
    entries = _json_load(idx_path, [])
    if not isinstance(entries, list):
        entries = []
    by_slug = OrderedDict()
    for ent in entries:
        if isinstance(ent, dict) and ent.get("slug"):
            by_slug[str(ent["slug"])] = ent
    changed = False
    for meta in metas:
        slug = str(meta.get("slug") or "")
        if slug and (slug not in by_slug or force or by_slug.get(slug) != meta):
            by_slug[slug] = meta
            changed = True
    if changed or not os.path.isfile(idx_path):
        # preserve the server's usual newest-first ordering, but keep featured cohort order deterministic
        entries_out = list(by_slug.values())
        entries_out.sort(key=lambda e: str(e.get("created") or ""), reverse=True)
        _json_dump(idx_path, entries_out)
    _BUILTIN_ENSURED = True
    return metas


def _metric_species_base(name):
    return re.sub(r"^(avg|peak|final|auc)_", "", str(name or "").strip())


def cohort_species_catalog(meta=None, catalog=None):
    """Ordered species/measurement names available for cohort plots and rules."""
    cat = catalog or (meta or {}).get("metrics_catalog") or {}
    names = set()
    for name in cat.get("all") or []:
        base = _metric_species_base(name)
        if base:
            names.add(base)
    if "n_tumour" not in names:
        names.add("n_tumour")
    counts = set(_COUNT_BASES)
    return sorted(names, key=lambda n: (
        0 if n == "n_tumour" else (1 if n in counts else 2),
        n.lower(),
    ))


def _normalise_species_request(value):
    s = str(value or "").strip()
    if not s:
        return "n_tumour"
    for pref in ("mean_", "sd_", "rep_sd_", "avg_", "peak_", "final_", "auc_"):
        if s.startswith(pref) and len(s) > len(pref):
            s = s[len(pref):]
            break
    return s


def resolve_cohort_species(meta, requested, catalog=None):
    raw = str(requested or "").strip()
    norm = _normalise_species_request(raw)
    options = cohort_species_catalog(meta, catalog)
    if not raw:
        return "n_tumour" if "n_tumour" in options else (options[0] if options else None)
    by_lower = {str(x).lower(): str(x) for x in options}
    return by_lower.get(raw.lower()) or by_lower.get(norm.lower())


def _load_patient_points(rdir, patient, species):
    safe = str(patient.get("safe_id") or "").strip() or safe_id(str(patient.get("patient_id") or ""), "patient")
    pdir = os.path.join(rdir, "patients", safe)
    for fn in ("species_series.csv", "series.csv"):
        path = os.path.join(pdir, fn)
        if not os.path.isfile(path):
            continue
        try:
            with open(path, newline="", encoding="utf-8-sig") as f:
                rd = csv.reader(f)
                header = next(rd, None)
                if not header:
                    continue
                col = None
                for cand in (species, "mean_" + species):
                    if cand in header:
                        col = header.index(cand)
                        break
                if col is None:
                    continue
                tcol = 0
                for want in ("time_h", "time"):
                    if want in header:
                        tcol = header.index(want)
                        break
                pts = []
                for row in rd:
                    if len(row) <= max(tcol, col):
                        continue
                    t = _safe_float(row[tcol])
                    v = _safe_float(row[col])
                    if t is not None and v is not None:
                        pts.append([t, v])
                if pts:
                    pts.sort(key=lambda p: p[0])
                    return pts
        except Exception:
            continue
    return []


def cohort_patient_series_map(slug, species):
    """Map patient_id -> [[time_h, value], ...] for one species."""
    if not slug or not re.fullmatch(r"[A-Za-z0-9_.-]+", str(slug)):
        return {}
    species = _normalise_species_request(species)
    rdir = os.path.join(RESULTS_ROOT, slug)
    meta_path = os.path.join(rdir, "metadata.json")
    meta = _json_load(meta_path)
    if not isinstance(meta, dict) or str(meta.get("kind")).lower() != "cohort":
        return {}
    try:
        stamp = os.path.getmtime(meta_path)
    except OSError:
        stamp = 0
    cache_key = (slug, stamp, species)
    with _COHORT_SERIES_CACHE_LOCK:
        cached = _COHORT_SERIES_CACHE.get(cache_key)
        if cached is not None:
            _COHORT_SERIES_CACHE.move_to_end(cache_key)
            return dict(cached)
    pdata = _json_load(os.path.join(rdir, "patients.json"), {}) or {}
    patients = pdata.get("patients") or []
    out = OrderedDict()
    for p in patients:
        if p.get("status") not in (None, "completed"):
            continue
        pid = str(p.get("patient_id"))
        pts = _load_patient_points(rdir, p, species)
        if pts:
            out[pid] = pts
    with _COHORT_SERIES_CACHE_LOCK:
        _COHORT_SERIES_CACHE[cache_key] = out
        _COHORT_SERIES_CACHE.move_to_end(cache_key)
        while len(_COHORT_SERIES_CACHE) > _COHORT_SERIES_CACHE_MAX:
            _COHORT_SERIES_CACHE.popitem(last=False)
    return dict(out)


def _interp_points(pts, t):
    if not pts or t is None:
        return None
    t = _safe_float(t)
    if t is None:
        return None
    first_t, last_t = pts[0][0], pts[-1][0]
    if t < first_t - 1e-9 or t > last_t + 1e-9:
        return None
    if abs(t - first_t) <= 1e-9:
        return pts[0][1]
    if abs(t - last_t) <= 1e-9:
        return pts[-1][1]
    lo, hi = 0, len(pts) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if pts[mid][0] <= t:
            lo = mid
        else:
            hi = mid
    t0, v0 = pts[lo]
    t1, v1 = pts[hi]
    if t1 <= t0:
        return v1
    return v0 + (v1 - v0) * ((t - t0) / (t1 - t0))


def cohort_patient_series(slug, species=None):
    """Per-patient time series for one species/measurement."""
    payload = cohort_payload(slug)
    if not payload:
        raise KeyError("unknown cohort result")
    meta = payload["metadata"]
    canonical = resolve_cohort_species(meta, species, payload.get("metrics_catalog"))
    if not canonical:
        raise ValueError("unknown species: %s" % (species,))
    series_map = cohort_patient_series_map(slug, canonical)
    patients_out = [{"patient_id": pid, "points": pts} for pid, pts in series_map.items()]
    times = [p[0] for pts in series_map.values() for p in pts if pts]
    return {
        "slug": slug,
        "species": canonical,
        "label": canonical,
        "species_catalog": payload.get("species_catalog") or cohort_species_catalog(meta, payload.get("metrics_catalog")),
        "duration_h": meta.get("duration_h"),
        "n_patients": len(patients_out),
        "patients": patients_out,
        "has_series": bool(patients_out),
        "time_min": min(times) if times else None,
        "time_max": max(times) if times else None,
    }


def cohort_payload(slug):
    """Return metadata + patient metadata + metrics + catalog for a cohort result."""
    if not slug or not re.fullmatch(r"[A-Za-z0-9_.-]+", str(slug)):
        return None
    rdir = os.path.join(RESULTS_ROOT, slug)
    meta = _json_load(os.path.join(rdir, "metadata.json"))
    if not isinstance(meta, dict) or str(meta.get("kind")).lower() != "cohort":
        return None
    pdata = _json_load(os.path.join(rdir, "patients.json"), {}) or {}
    metrics = _json_load(os.path.join(rdir, "metrics.json"), {}) or {}
    patients = pdata.get("patients") or []
    catalog = meta.get("metrics_catalog") or build_metrics_catalog(list(metrics.values()))
    summary = {
        "n_patients": meta.get("n_patients", len(patients)),
        "n_completed": meta.get("n_completed", sum(1 for p in patients if p.get("status") == "completed")),
        "n_failed": meta.get("n_failed", sum(1 for p in patients if p.get("status") != "completed")),
        "dataset_id": meta.get("dataset_id"),
        "dataset_name": meta.get("dataset_name"),
        "duration_h": meta.get("duration_h"),
        "n_founders": meta.get("n_founders"),
        "seed": meta.get("seed"),
        "has_patient_series": any(p.get("status") == "completed" and p.get("output_dir") for p in patients),
    }
    fp = _json_load(os.path.join(rdir, "figure_presets.json"), None)
    return {
        "slug": slug,
        "metadata": meta,
        "patients": patients,
        "metrics": metrics,
        "metrics_catalog": catalog,
        "species_catalog": cohort_species_catalog(meta, catalog),
        "clinical_metrics": meta.get("clinical_metrics") or [],
        "summary": summary,
        "figure_presets": fp if isinstance(fp, dict) else None,
    }


def cohort_figure_presets(slug):
    if not slug or not re.fullmatch(r"[A-Za-z0-9_.-]+", str(slug)):
        return None
    fp = _json_load(os.path.join(RESULTS_ROOT, slug, "figure_presets.json"), None)
    return fp if isinstance(fp, dict) else None


# ---------------------------------------------------------------------------
# Survival statistics: Kaplan-Meier, log-rank and Cox PH (stdlib implementation)
# ---------------------------------------------------------------------------
def _normal_cdf(z):
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def _normal_sf_abs(z):
    return math.erfc(abs(z) / math.sqrt(2.0))


def _gammaincc(a, x):
    """Regularised upper incomplete gamma Q(a, x) (Numerical Recipes)."""
    if x <= 0:
        return 1.0
    if a <= 0:
        return 0.0
    gln = math.lgamma(a)
    if x < a + 1.0:
        # series for P(a,x)
        ap = a
        summ = 1.0 / a
        delt = summ
        for _ in range(1000):
            ap += 1.0
            delt *= x / ap
            summ += delt
            if abs(delt) < abs(summ) * 1e-15:
                break
        p = summ * math.exp(-x + a * math.log(x) - gln)
        return max(0.0, min(1.0, 1.0 - p))
    # continued fraction for Q(a,x)
    tiny = 1e-300
    b = x + 1.0 - a
    c = 1.0 / tiny
    d = 1.0 / b
    h = d
    for i in range(1, 1000):
        an = -i * (i - a)
        b += 2.0
        d = an * d + b
        if abs(d) < tiny:
            d = tiny
        c = b + an / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        delt = d * c
        h *= delt
        if abs(delt - 1.0) < 1e-15:
            break
    q = math.exp(-x + a * math.log(x) - gln) * h
    return max(0.0, min(1.0, q))


def _chi2_sf(x, df):
    if x <= 0:
        return 1.0
    df = max(1, int(df))
    return _gammaincc(df / 2.0, x / 2.0)


def _solve_linear(A, b):
    """Gaussian elimination with partial pivoting (small dense systems)."""
    n = len(A)
    M = [list(map(float, A[i])) + [float(b[i])] for i in range(n)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(M[r][col]))
        if abs(M[piv][col]) < 1e-14:
            return None
        if piv != col:
            M[col], M[piv] = M[piv], M[col]
        pv = M[col][col]
        for j in range(col, n + 1):
            M[col][j] /= pv
        for r in range(n):
            if r == col:
                continue
            f = M[r][col]
            if f == 0:
                continue
            for j in range(col, n + 1):
                M[r][j] -= f * M[col][j]
    return [M[i][n] for i in range(n)]


def _km(data):
    """Kaplan-Meier curve for data [(time, event), ...]."""
    pts = sorted([(float(t), int(e)) for t, e in data if t is not None and e in (0, 1)], key=lambda x: x[0])
    n = len(pts)
    if n == 0:
        return {"n": 0, "events": 0, "median_survival": None, "times": [], "survival": [],
                "step": [[0.0, 1.0]], "censor": [], "rmst": None, "max_time": None}
    times = sorted(set(t for t, _e in pts))
    surv = 1.0
    at_risk = n
    curve_t = [0.0]
    curve_s = [1.0]
    censor = []
    median = None
    # compute survival table by unique times
    i = 0
    # group subjects by time
    by_t = {}
    for t, e in pts:
        by_t.setdefault(t, []).append(e)
    prev_s = 1.0
    for t in times:
        evs = by_t[t]
        d = sum(1 for e in evs if e == 1)
        c = sum(1 for e in evs if e == 0)
        if at_risk > 0 and d > 0:
            surv *= (1.0 - d / at_risk)
            curve_t.append(t)
            curve_s.append(surv)
            if median is None and surv <= 0.5 + 1e-15:
                prev_time = curve_t[-3] if len(curve_t) >= 3 else 0.0
                # median estimate is the event time where survival first <= .5
                median = t
        # censored marks at this time after survival computed
        if c > 0:
            # ensure a point for this time at current survival
            if curve_t[-1] != t:
                curve_t.append(t)
                curve_s.append(surv)
            for _ in range(c):
                censor.append([t, surv])
        at_risk -= (d + c)
        i += 1
    last_t = times[-1] if times else 0.0
    # RMST up to max observed time if median not reached else max time
    rmst = _km_rmst(curve_t, curve_s, last_t)
    return {
        "n": n,
        "events": sum(1 for _t, e in pts if e == 1),
        "censored": sum(1 for _t, e in pts if e == 0),
        "median_survival": round(median, 4) if median is not None else None,
        "times": curve_t,
        "survival": curve_s,
        "step": [[round(t, 6), round(s, 6)] for t, s in zip(curve_t, curve_s)],
        "censor": [[round(t, 6), round(s, 6)] for t, s in censor],
        "max_time": round(last_t, 4),
        "rmst": round(rmst, 4) if rmst is not None else None,
    }


def _km_rmst(times, surv, tau):
    """Restricted mean survival time up to tau."""
    if not times:
        return None
    area = 0.0
    for i in range(len(times) - 1):
        t0, t1 = times[i], times[i + 1]
        if t0 >= tau:
            break
        t1c = min(t1, tau)
        area += surv[i] * max(0.0, t1c - t0)
    if times[-1] < tau:
        area += surv[-1] * (tau - times[-1])
    return area


def _logrank(groups):
    """k-group log-rank test. groups: list of [(time,event),...]."""
    groups = [g for g in groups]
    k = len(groups)
    if k < 2:
        return {"chi2": 0.0, "df": 0, "p": 1.0}
    all_times = sorted(set(t for g in groups for t, e in g if e == 1))
    # observed - expected per group
    O = [0.0] * k
    E = [0.0] * k
    V = [[0.0] * k for _ in range(k)]
    for t in all_times:
        at_risk = [sum(1 for tt, _ee in g if tt >= t - 1e-12) for g in groups]
        events_t = [sum(1 for tt, ee in g if abs(tt - t) <= 1e-12 and ee == 1) for g in groups]
        N = sum(at_risk)
        D = sum(events_t)
        if N <= 1 or D <= 0:
            continue
        for i in range(k):
            O[i] += events_t[i]
            E[i] += at_risk[i] * D / N
        for i in range(k):
            for j in range(k):
                if i == j:
                    V[i][j] += D * (at_risk[i] / N) * (1.0 - at_risk[i] / N) * (N - D) / (N - 1.0)
                else:
                    V[i][j] -= D * (at_risk[i] / N) * (at_risk[j] / N) * (N - D) / (N - 1.0)
    # use k-1 groups for statistic (sum d=0)
    m = k - 1
    dvec = [O[i] - E[i] for i in range(m)]
    Vm = [[V[i][j] for j in range(m)] for i in range(m)]
    sol = _solve_linear(Vm, dvec)
    if sol is None:
        # fallback diagonal approximation
        chi2 = sum((O[i] - E[i]) ** 2 / V[i][i] for i in range(m) if V[i][i] > 1e-15)
    else:
        chi2 = sum(dvec[i] * sol[i] for i in range(m))
    if chi2 < 0:
        chi2 = 0.0
    return {"chi2": round(chi2, 6), "df": m, "p": _chi2_sf(chi2, m)}


def _cox_fit(times, events, X, max_iter=60, tol=1e-9):
    """Breslow-ties Cox PH fit by Newton-Raphson.

    X: list of rows (each row list of p covariates). Returns dict or raises.
    """
    n = len(times)
    if n == 0:
        raise ValueError("no data")
    p = len(X[0]) if X else 0
    if p == 0:
        raise ValueError("no covariates")
    # sort descending by time once
    idx = sorted(range(n), key=lambda i: times[i], reverse=True)
    beta = [0.0] * p
    events_total = sum(events)
    if events_total <= 0:
        raise ValueError("no events")
    prev_ll = None
    converged = False
    ll = 0.0
    for _it in range(max_iter):
        # risk set accumulators
        S0 = 0.0
        S1 = [0.0] * p
        S2 = [[0.0] * p for _ in range(p)]
        ll = 0.0
        grad = [0.0] * p
        H = [[0.0] * p for _ in range(p)]
        i = 0
        while i < n:
            t = times[idx[i]]
            # all subjects at this time are added to risk set before events at t
            j = i
            d = 0
            event_x = [0.0] * p
            while j < n and abs(times[idx[j]] - t) <= 1e-12:
                k = idx[j]
                x = X[k]
                lp = sum(x[q] * beta[q] for q in range(p))
                w = math.exp(max(-700.0, min(700.0, lp)))
                S0 += w
                for q in range(p):
                    S1[q] += w * x[q]
                    for r in range(p):
                        S2[q][r] += w * x[q] * x[r]
                if events[k] == 1:
                    d += 1
                    for q in range(p):
                        event_x[q] += x[q]
                j += 1
            if d > 0 and S0 > 0:
                mean_x = [S1[q] / S0 for q in range(p)]
                ll += sum(event_x[q] * beta[q] for q in range(p)) - d * math.log(S0)
                for q in range(p):
                    grad[q] += event_x[q] - d * mean_x[q]
                    for r in range(p):
                        H[q][r] -= d * (S2[q][r] / S0 - mean_x[q] * mean_x[r])
            i = j
        # Newton step: beta_new = beta - H^{-1} grad = beta + (-H)^{-1} grad
        negH = [[-H[q][r] for r in range(p)] for q in range(p)]
        # small ridge for numerical stability
        for q in range(p):
            negH[q][q] += 1e-9
        step = _solve_linear(negH, grad)
        if step is None:
            # try gradient ascent tiny step
            step = [0.01 * g for g in grad]
        # line search to ensure non-decreasing likelihood
        alpha = 1.0
        improved = False
        for _ls in range(20):
            cand = [beta[q] + alpha * step[q] for q in range(p)]
            ll_cand = _cox_loglik(times, events, X, cand)
            if ll_cand is None or (not math.isfinite(ll_cand)):
                alpha *= 0.5
                continue
            if prev_ll is None or ll_cand >= prev_ll - 1e-9:
                beta = cand
                prev_ll = ll_cand
                improved = True
                break
            alpha *= 0.5
        if not improved:
            prev_ll = ll
            break
        if max(abs(alpha * s) for s in step) < tol:
            converged = True
            break
    # final quantities at beta
    ll = _cox_loglik(times, events, X, beta)
    # recompute Hessian at beta for SEs
    S0 = 0.0
    S1 = [0.0] * p
    S2 = [[0.0] * p for _ in range(p)]
    # reuse pass
    grad = [0.0] * p
    info = [[0.0] * p for _ in range(p)]
    i = 0
    idx = sorted(range(n), key=lambda i: times[i], reverse=True)
    while i < n:
        t = times[idx[i]]
        j = i
        d = 0
        while j < n and abs(times[idx[j]] - t) <= 1e-12:
            k = idx[j]
            x = X[k]
            lp = sum(x[q] * beta[q] for q in range(p))
            w = math.exp(max(-700.0, min(700.0, lp)))
            S0 += w
            for q in range(p):
                S1[q] += w * x[q]
                for r in range(p):
                    S2[q][r] += w * x[q] * x[r]
            if events[k] == 1:
                d += 1
            j += 1
        if d > 0 and S0 > 0:
            mean_x = [S1[q] / S0 for q in range(p)]
            for q in range(p):
                for r in range(p):
                    info[q][r] += d * (S2[q][r] / S0 - mean_x[q] * mean_x[r])
        i = j
    # invert info
    se = [None] * p
    for q in range(p):
        e = [0.0] * p
        e[q] = 1.0
        sol = _solve_linear([[info[a][b] + (1e-9 if a == b else 0.0) for b in range(p)] for a in range(p)], e)
        if sol is not None and sol[q] > 0:
            se[q] = math.sqrt(sol[q])
    lr_stat = 2.0 * (ll - _cox_loglik(times, events, X, [0.0] * p))
    return {
        "beta": beta, "se": se, "loglik": ll, "ll_null": _cox_loglik(times, events, X, [0.0] * p),
        "lr_stat": lr_stat, "converged": converged, "n": n, "events": int(events_total),
    }


def _cox_loglik(times, events, X, beta):
    n = len(times)
    p = len(beta)
    idx = sorted(range(n), key=lambda i: times[i], reverse=True)
    S0 = 0.0
    ll = 0.0
    i = 0
    while i < n:
        t = times[idx[i]]
        j = i
        d = 0
        event_lp = 0.0
        while j < n and abs(times[idx[j]] - t) <= 1e-12:
            k = idx[j]
            x = X[k]
            lp = sum(x[q] * beta[q] for q in range(p))
            w = math.exp(max(-700.0, min(700.0, lp)))
            S0 += w
            if events[k] == 1:
                d += 1
                event_lp += lp
            j += 1
        if d > 0 and S0 > 0:
            ll += event_lp - d * math.log(S0)
        elif d > 0:
            return None
        i = j
    return ll


def _c_index(times, events, risk_scores):
    """Harrell's concordance index for higher risk = shorter survival."""
    n = len(times)
    conc = 0.0
    comparable = 0.0
    for i in range(n):
        for j in range(i + 1, n):
            ti, ei = times[i], events[i]
            tj, ej = times[j], events[j]
            if ti < tj and ei == 1:
                comparable += 1.0
                if risk_scores[i] > risk_scores[j]:
                    conc += 1.0
                elif risk_scores[i] == risk_scores[j]:
                    conc += 0.5
            elif tj < ti and ej == 1:
                comparable += 1.0
                if risk_scores[j] > risk_scores[i]:
                    conc += 1.0
                elif risk_scores[j] == risk_scores[i]:
                    conc += 0.5
            elif ti == tj:
                # At tied times an event precedes censoring; tied events or tied
                # censorings are not comparable (Harrell convention, order-invariant).
                if ei == 1 and ej == 0:
                    comparable += 1.0
                    if risk_scores[i] > risk_scores[j]:
                        conc += 1.0
                    elif risk_scores[i] == risk_scores[j]:
                        conc += 0.5
                elif ej == 1 and ei == 0:
                    comparable += 1.0
                    if risk_scores[j] > risk_scores[i]:
                        conc += 1.0
                    elif risk_scores[j] == risk_scores[i]:
                        conc += 0.5
    return (conc / comparable) if comparable > 0 else None


def cohort_analysis(slug, body=None):
    """Stratification KM + log-rank + Cox predictor regression endpoint logic."""
    body = body if isinstance(body, dict) else {}
    payload = cohort_payload(slug)
    if not payload:
        raise KeyError("unknown cohort result")
    meta = payload["metadata"]
    patients = payload["patients"]
    metrics = payload["metrics"]
    clinical_metrics = payload["clinical_metrics"]
    # select survival metric
    requested_metric = str(body.get("survival_metric") or "").strip()
    metric_defs = {m.get("id"): m for m in clinical_metrics if m.get("id")}
    if not metric_defs:
        return {
            "ok": False, "error": "No survival metrics (time/status pairs) were detected in the dataset clinical annotations.",
            "available_survival_metrics": [], "strata": [], "logrank": None, "regression": [], "multivariate": None,
        }
    if requested_metric not in metric_defs:
        # default first metric with enough events, else first
        ordered = [m.get("id") for m in clinical_metrics if m.get("id") in metric_defs]
        requested_metric = ordered[0]
    surv_metric = requested_metric
    # build per-patient survival + metric lookup
    subject_rows = []
    for p in patients:
        pid = str(p.get("patient_id"))
        if p.get("status") not in (None, "completed"):
            # failed patients have no model metrics; include only for survival? exclude from model analyses
            continue
        sv = (p.get("survival") or {}).get(surv_metric)
        t = _safe_float(sv.get("time")) if isinstance(sv, dict) else None
        e = sv.get("event") if isinstance(sv, dict) else None
        if t is None or e not in (0, 1):
            continue
        subject_rows.append({
            "patient_id": pid,
            "patient": p,
            "time": t,
            "event": int(e),
            "metrics": metrics.get(pid) or {},
        })
    # Rule evaluation
    rules_raw = body.get("rules") if isinstance(body.get("rules"), list) else []
    rules = []
    time_series_cache = {}
    for r in rules_raw:
        if not isinstance(r, dict):
            continue
        mode = str(r.get("mode") or "avg").strip().lower()
        if mode not in ("avg", "mean", "average", "median", "custom"):
            mode = "avg"
        op = str(r.get("op") or ">=").strip()
        if op not in (">=", ">", "<=", "<", "=="):
            op = ">="
        threshold = _safe_float(r.get("threshold"))
        species_req = str(r.get("species") or "").strip()
        metric = str(r.get("metric") or "").strip()
        if species_req:
            canonical = resolve_cohort_species(meta, species_req, payload.get("metrics_catalog"))
            species = canonical or _normalise_species_request(species_req)
            basis = str(r.get("basis") or r.get("value_mode") or "peak").strip().lower()
            if basis in ("specific_time", "specific", "time_point", "timepoint", "time"):
                basis = "time"
            elif basis != "peak":
                basis = "peak"
            time_h = _safe_float(r.get("time_h"))
            if basis == "time" and (time_h is None or time_h < 0):
                continue
            rules.append({
                "metric": None, "species": species, "basis": basis,
                "time_h": time_h if basis == "time" else None,
                "mode": mode, "op": op, "threshold": threshold,
            })
            if basis == "time" and species not in time_series_cache:
                time_series_cache[species] = cohort_patient_series_map(slug, species)
        elif metric:
            rules.append({"metric": metric, "species": None, "basis": None, "time_h": None,
                          "mode": mode, "op": op, "threshold": threshold})

    def _rule_value(pid, row_metrics, rule):
        if rule.get("species"):
            if rule.get("basis") == "time":
                pts = (time_series_cache.get(rule["species"]) or {}).get(pid)
                return _interp_points(pts, rule.get("time_h"))
            return _safe_float((row_metrics or {}).get("peak_" + rule["species"]))
        return _safe_float((row_metrics or {}).get(rule.get("metric")))

    def _rule_label(rule):
        if rule.get("species"):
            if rule.get("basis") == "time":
                return "%s at %s h" % (rule["species"], _fmt_num(rule.get("time_h")))
            return "%s peak" % rule["species"]
        return (payload["metrics_catalog"].get("labels") or {}).get(rule["metric"], rule["metric"])

    # compute thresholds for avg/median from all subjects with finite metric (across valid survival cohort? use all completed patients with finite metric)
    rule_eval = []
    for rule in rules:
        vals_all = []
        for p in patients:
            if p.get("status") not in (None, "completed"):
                continue
            pid = str(p.get("patient_id"))
            v = _rule_value(pid, metrics.get(pid) or {}, rule)
            if v is not None:
                vals_all.append(v)
        if rule["mode"] in ("avg", "mean", "average", "median"):
            if not vals_all:
                threshold = None
            elif rule["mode"] in ("avg", "mean", "average"):
                threshold = sum(vals_all) / len(vals_all)
            else:
                s = sorted(vals_all)
                n = len(s)
                threshold = s[n // 2] if n % 2 == 1 else 0.5 * (s[n // 2 - 1] + s[n // 2])
            rule["resolved_threshold"] = threshold
            rule["threshold_source"] = rule["mode"]
            # default average/median split is "above threshold"; keep explicit custom comparator if supplied
            if rule["op"] not in (">=", ">", "<=", "<"):
                rule["op"] = ">="
        else:
            threshold = rule["threshold"]
            rule["resolved_threshold"] = threshold
            rule["threshold_source"] = "custom"
        rule_eval.append({
            "metric": rule.get("metric") or rule.get("species"),
            "species": rule.get("species"),
            "basis": rule.get("basis"),
            "time_h": rule.get("time_h"),
            "label": _rule_label(rule),
            "mode": rule["mode"], "op": rule["op"],
            "threshold": round(threshold, 8) if threshold is not None and math.isfinite(threshold) else None,
            "n_above": sum(1 for v in vals_all if threshold is not None and _cmp(v, rule["op"], threshold)),
            "n_values": len(vals_all),
        })
    # assign groups
    # If multiple rules, use all combinations of high/low (only patients finite for all rule metrics)
    groups = {}
    included_rows = []
    for row in subject_rows:
        if not rules:
            label = "All patients"
            groups.setdefault(label, []).append(row)
            included_rows.append(row)
            continue
        bin_vals = []
        ok = True
        for rule in rules:
            v = _rule_value(row["patient_id"], row["metrics"], rule)
            thr = rule.get("resolved_threshold")
            if v is None or thr is None:
                ok = False
                break
            high = _cmp(v, rule["op"], thr)
            bin_vals.append(bool(high))
        if not ok:
            continue
        parts = []
        for rule, high in zip(rules, bin_vals):
            if rule.get("species"):
                base = rule["species"] + (" at %s h" % _fmt_num(rule.get("time_h")) if rule.get("basis") == "time" else " peak")
            else:
                base = _metric_species_base(rule["metric"])
            # compact readable label
            lab = (("low " if rule["op"] in ("<", "<=") else "high ") if high else ("high " if rule["op"] in ("<", "<=") else "low ")) + base
            if rule.get("threshold_source") == "custom":
                lab += " (%s %s)" % ("≥" if rule["op"] in (">=", ">") else "≤", _fmt_num(rule.get("resolved_threshold")))
            parts.append(lab)
        label = " · ".join(parts)
        groups.setdefault(label, []).append(row)
        row["_stratum"] = label
        included_rows.append(row)
    palette = ["#24507a", "#b7791f", "#1b7a6e", "#c0392b", "#7d3c98", "#2e86ab", "#e67e22", "#16a085", "#8e44ad", "#922b21"]
    strata_out = []
    km_data_groups = []
    for gi, (label, rows_g) in enumerate(groups.items()):
        data_g = [(r["time"], r["event"]) for r in rows_g]
        km = _km(data_g)
        km_data_groups.append(data_g)
        strata_out.append({
            "label": label,
            "color": palette[gi % len(palette)],
            "n": km["n"],
            "events": km["events"],
            "censored": km["censored"],
            "median_survival": km["median_survival"],
            "rmst": km["rmst"],
            "max_time": km["max_time"],
            "km": km,
            "patient_ids": [r["patient_id"] for r in rows_g],
        })
    # Sort strata by label maybe keep high/low order; if only one group just it
    logrank = None
    if len(km_data_groups) >= 2:
        lr = _logrank(km_data_groups)
        logrank = {
            "chi2": lr["chi2"], "df": lr["df"], "p": lr["p"],
            "n_groups": len(km_data_groups),
            "n_subjects": sum(len(g) for g in km_data_groups),
            "n_events": sum(sum(e for _t, e in g) for g in km_data_groups),
        }
        # pairwise log-rank for 2 groups also HR via Cox
        if len(km_data_groups) == 2:
            # Cox with binary high (group 1) vs group 0 reference
            t_all, e_all, x_all = [], [], []
            for gidx, rows_g in enumerate(groups.values()):
                for r in rows_g:
                    t_all.append(r["time"]); e_all.append(r["event"]); x_all.append([1.0 if gidx == 1 else 0.0])
            try:
                fit = _cox_fit(t_all, e_all, x_all)
                b = fit["beta"][0]
                se = fit["se"][0] if fit["se"] and fit["se"][0] is not None else None
                logrank["hazard_ratio"] = round(math.exp(b), 4)
                if se is not None:
                    logrank["hr_ci_low"] = round(math.exp(b - 1.96 * se), 4)
                    logrank["hr_ci_high"] = round(math.exp(b + 1.96 * se), 4)
                    logrank["hr_p"] = _normal_sf_abs(b / se)
            except Exception:
                pass
    # Regression: univariate Cox for candidate model metrics
    regression = []
    regression_error = None
    multivariate = None
    include_regression = body.get("include_regression", True) is not False
    if include_regression and subject_rows:
        # base arrays in fixed subject order; fit each metric with finite values
        selected_metrics = body.get("regression_metrics")
        if isinstance(selected_metrics, list) and selected_metrics:
            cand_metrics = [str(x) for x in selected_metrics if str(x)]
            cand_metrics = [m for m in cand_metrics if m in (payload["metrics_catalog"].get("all") or [])]
        else:
            cand_metrics = list(payload["metrics_catalog"].get("all") or [])
        # Exclude survival / clinical-ish names just in case (catalog only model metrics)
        for mname in cand_metrics:
            rows_m = []
            for r in subject_rows:
                v = _safe_float(r["metrics"].get(mname))
                if v is not None:
                    rows_m.append((r["time"], r["event"], v))
            if len(rows_m) < 3 or sum(e for _t, e, _x in rows_m) < 1:
                continue
            xs_vals = [x for _t, _e, x in rows_m]
            mean_x = sum(xs_vals) / len(xs_vals)
            var_x = sum((x - mean_x) ** 2 for x in xs_vals)
            if var_x <= 1e-18:
                continue
            sd_x = math.sqrt(var_x / (len(xs_vals) - 1)) if len(xs_vals) > 1 else math.sqrt(var_x)
            if not sd_x or not math.isfinite(sd_x) or sd_x <= 0:
                continue
            times_m = [t for t, _e, _x in rows_m]
            events_m = [e for _t, e, _x in rows_m]
            Xs = [[(x - mean_x) / sd_x] for _t, _e, x in rows_m]
            try:
                fit = _cox_fit(times_m, events_m, Xs)
                beta = fit["beta"][0]
                se = fit["se"][0] if fit["se"] else None
                if se is None or not math.isfinite(se) or se <= 0:
                    continue
                z = beta / se
                p = _normal_sf_abs(z)
                hr = math.exp(beta)
                cidx = _c_index(times_m, events_m, [Xs[i][0] * beta for i in range(len(Xs))])
                regression.append({
                    "metric": mname,
                    "label": (payload["metrics_catalog"].get("labels") or {}).get(mname, mname),
                    "group": (payload["metrics_catalog"].get("groups") or {}).get(mname, "protein"),
                    "n": len(rows_m),
                    "events": int(sum(events_m)),
                    "hr_per_sd": round(hr, 5),
                    "beta": round(beta, 6),
                    "se": round(se, 6),
                    "z": round(z, 4),
                    "p": p,
                    "ci_low": round(math.exp(beta - 1.96 * se), 5),
                    "ci_high": round(math.exp(beta + 1.96 * se), 5),
                    "concordance": round(cidx, 4) if cidx is not None else None,
                    "loglik": round(fit["loglik"], 4),
                    "converged": bool(fit["converged"]),
                })
            except Exception:
                continue
        # multiple-testing BH q-values
        if regression:
            regression.sort(key=lambda x: (x["p"], abs(x["z"]) * -1))
            m = len(regression)
            running = 1.0
            for rank_idx in range(m - 1, -1, -1):
                rank = rank_idx + 1
                q = min(1.0, regression[rank_idx]["p"] * m / rank)
                running = min(running, q)
                regression[rank_idx]["q_value"] = round(running, 8)
            for r in regression:
                r["p"] = float(r["p"])
        # multivariate Cox if requested
        mv_metrics = body.get("multivariate_metrics")
        multivariate = None
        if isinstance(mv_metrics, list) and mv_metrics:
            mv_names = [str(m) for m in mv_metrics if str(m)]
            mv_names = [m for m in mv_names if m in (payload["metrics_catalog"].get("all") or [])]
            if mv_names:
                rows_mv = []
                for r in subject_rows:
                    vals = []
                    ok = True
                    for mn in mv_names:
                        v = _safe_float(r["metrics"].get(mn))
                        if v is None:
                            ok = False; break
                        vals.append(v)
                    if ok:
                        rows_mv.append((r["time"], r["event"], vals))
                if len(rows_mv) >= max(4, len(mv_names) + 2) and sum(e for _t, e, _v in rows_mv) >= 2:
                    means = [sum(row[2][j] for row in rows_mv) / len(rows_mv) for j in range(len(mv_names))]
                    sds = []
                    for j in range(len(mv_names)):
                        var = sum((row[2][j] - means[j]) ** 2 for row in rows_mv)
                        sds.append(math.sqrt(var / (len(rows_mv) - 1)) if len(rows_mv) > 1 else 0.0)
                    if all(s > 1e-18 for s in sds):
                        times_mv = [row[0] for row in rows_mv]
                        events_mv = [row[1] for row in rows_mv]
                        Xmv = [[(row[2][j] - means[j]) / sds[j] for j in range(len(mv_names))] for row in rows_mv]
                        try:
                            fit = _cox_fit(times_mv, events_mv, Xmv)
                            coefs = []
                            for j, mn in enumerate(mv_names):
                                b = fit["beta"][j]
                                se = fit["se"][j] if fit["se"] else None
                                entry = {
                                    "metric": mn,
                                    "label": (payload["metrics_catalog"].get("labels") or {}).get(mn, mn),
                                    "beta": round(b, 6),
                                    "hr_per_sd": round(math.exp(max(-700, min(700, b))), 5),
                                }
                                if se is not None and se > 0:
                                    z = b / se
                                    entry.update({
                                        "se": round(se, 6), "z": round(z, 4),
                                        "p": _normal_sf_abs(z),
                                        "ci_low": round(math.exp(b - 1.96 * se), 5),
                                        "ci_high": round(math.exp(b + 1.96 * se), 5),
                                    })
                                coefs.append(entry)
                            cidx = _c_index(times_mv, events_mv, [sum(Xmv[i][j] * fit["beta"][j] for j in range(len(mv_names))) for i in range(len(Xmv))])
                            multivariate = {
                                "metrics": mv_names,
                                "n": len(rows_mv),
                                "events": int(sum(events_mv)),
                                "coefficients": coefs,
                                "concordance": round(cidx, 4) if cidx is not None else None,
                                "lr_stat": round(fit["lr_stat"], 5) if fit.get("lr_stat") is not None else None,
                                "lr_df": len(mv_names),
                                "lr_p": _chi2_sf(max(0.0, fit.get("lr_stat") or 0.0), len(mv_names)),
                                "converged": bool(fit["converged"]),
                            }
                        except Exception as e:
                            multivariate = {"error": str(e), "metrics": mv_names}
                    else:
                        multivariate = {"error": "one or more selected metrics are constant", "metrics": mv_names}
                else:
                    multivariate = {"error": "not enough patients/events for the selected multivariate model", "metrics": mv_names}
            else:
                multivariate = {"error": "no valid modelling metrics selected", "metrics": mv_names}
    else:
        regression_error = "No completed patient simulations with valid survival data are available."
    return {
        "ok": True,
        "survival_metric": surv_metric,
        "survival_metric_label": metric_defs[surv_metric].get("label", surv_metric),
        "available_survival_metrics": list(metric_defs.values()),
        "rules": rule_eval,
        "n_subjects": len(subject_rows),
        "n_excluded_by_rules": max(0, len(subject_rows) - len(included_rows)),
        "strata": strata_out,
        "logrank": logrank,
        "regression": regression,
        "regression_error": regression_error,
        "multivariate": multivariate,
    }


def _cmp(v, op, thr):
    if v is None or thr is None:
        return False
    if op == ">=":
        return v >= thr
    if op == ">":
        return v > thr
    if op == "<=":
        return v <= thr
    if op == "<":
        return v < thr
    if op == "==":
        return abs(v - thr) < 1e-12
    return False
