"""Model graph / SBGN-style representation and in-memory model-file editing helpers.

Pure standard library, JSON-serialisable.  Designed to sit beside server.py without
importing it (so it can be used from tests, scripts or request handlers alike).

Public API
----------
Model files / editing
    load_model_files(manifest, base_dir=None) -> files dict
    update_reaction_row(files, module, row_index, fields) -> row
    update_parameter(files, module, param_name_or_row_index, value=None, distribute=None) -> row
    update_rate_law(files, module, name_or_index, definition, new_name=None) -> row/list
    add_reaction(files, module, reaction) -> row
    delete_reaction(files, module, row_index) -> row
    update_callbacks(files, callbacks) -> callbacks
    validate_model_files(files, include_warnings=False) -> list[error dict]
    render_model_files_to_dict(files) -> import/resolve-save payload

Graphs
    build_model_graph(model_manifest, base_dir=None, include_module_graphs=False) -> dict
    build_module_graph(model_manifest, module_name, base_dir=None) -> dict
    build_model_graph_from_files(files, include_module_graphs=False) -> dict
    build_module_graph_from_files(files, module_name) -> dict
"""

import copy
import csv
import io
import itertools
import json
import os
import re
from collections import defaultdict

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
JULIA_DIR = os.path.join(APP_ROOT, "julia")
MODELS_DIR = os.path.join(APP_ROOT, "data", "models")
PREDEFINED_MODEL_ID = "tf7-combined"
PREDEFINED_BASE_DIR = os.path.join(
    JULIA_DIR, "multiscaleModel_TF7_fast", "moduleDefinitionFiles"
)
DEFAULT_LINKING = "linking2023"
DEFAULT_MODULES = [
    "TLR", "BCR", "NFkB-new", "cellCycle", "apoptosis-new", "differentiation"
]
DEFAULT_SIGNAL_PARAMETERS = {
    "TLR": "k2_LPSmod-TLR",
    "BCR": "k3_signal-BCR",
    "NIK": "nik_deg_mod-NFkB-new",
}

REACTION_HEADER = ["Substrate", "Products", "Kinetic Law", "Modifiers", "Parameters"]
RATE_LAW_HEADER = ["Name", "Definition"]
PARAMETER_HEADER = ["parameter", "value", "distribute"]

CALLBACK_ROLES = {
    "switch": ("condition", "affect_up", "affect_down"),
    "division": ("condition", "affect"),
    "death": ("condition", "affect"),
}
CALLBACK_BANNED = (
    "include(", "eval(", "run(", "download(", "open(", "rm(", "mv(", "cp(",
    "mkpath(", "`", "parse(",
)

FATE_CANDIDATES = [
    "fateSwitch", "CPARP", "Cdh1", "Mass", "newSwitch", "r31switch", "GM",
    "Rb", "E2FRb", "pE2FRb", "HypoPRb", "cMyc", "Bcl2c", "BclxL", "Mcl1",
    "Bcl2t", "BclxLt", "Bclxlt", "Mcl1t", "IRF4", "Blimp1", "Pax5", "Bcl6", "AID", "NIK",
]
CORE_CALLBACK_INDEX_SPECIES = {
    "Switch": "r31switch",
    "NewSwitch": "newSwitch",
    "FateSwitch": "fateSwitch",
}

_HEADER_ALIASES = {
    "reactions": {
        "substrate": ("substrate", "substrates"),
        "products": ("products", "product"),
        "kinetic_law": ("kinetic law", "kineticlaw", "kinetic_law"),
        "modifiers": ("modifiers", "modifier"),
        "parameters": ("parameters", "parameter", "params"),
    },
    "rate_laws": {
        "name": ("name", "rate law", "ratelaw", "rate_law"),
        "definition": ("definition", "law", "expression"),
    },
    "parameters": {
        "parameter": ("parameter", "name"),
        "value": ("value", "val"),
        "distribute": ("distribute", "distributed"),
    },
}
_DEFAULT_COLUMNS = {
    "reactions": {"substrate": 0, "products": 1, "kinetic_law": 2, "modifiers": 3, "parameters": 4},
    "rate_laws": {"name": 0, "definition": 1},
    "parameters": {"parameter": 0, "value": 1, "distribute": 2},
}


# --------------------------------------------------------------------------- utilities

def _csv_line(cells):
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(["" if c is None else str(c) for c in cells])
    return buf.getvalue().rstrip("\r\n")


def _csv_text(header, rows):
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(header)
    for row in rows:
        writer.writerow(["" if c is None else str(c) for c in row])
    return buf.getvalue()


def _split_tokens(text, respect_parens=False):
    """Split whitespace-separated tokens; optionally keep (...) groups intact."""
    s = "" if text is None else str(text).strip()
    if not s:
        return []
    if not respect_parens:
        return s.split()
    tokens = []
    cur = []
    depth = 0
    for ch in s:
        if ch == "(":
            depth += 1
            cur.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            cur.append(ch)
        elif ch.isspace() and depth == 0:
            if cur:
                tokens.append("".join(cur))
                cur = []
        else:
            cur.append(ch)
    if cur:
        tokens.append("".join(cur))
    return [t.strip() for t in tokens if t.strip()]


def _modifier_base_info(token):
    """Return (species_name, delay_or_None) for a modifier token."""
    t = str(token or "").strip()
    m = re.match(r"^delay\s*\(\s*([^,()]+?)\s*(?:,\s*([^()]+?)\s*)?\)$", t)
    if m:
        return m.group(1).strip(), (m.group(2).strip() if m.group(2) else None)
    return t, None


def _modifier_base_name(token):
    return _modifier_base_info(token)[0]


def _row_species_tokens(row):
    """(substrate_tokens, product_tokens, modifier_base_names)."""
    sub = (row.get("substrate_tokens")
           if isinstance(row.get("substrate_tokens"), list)
           else _split_tokens(row.get("substrate", "")))
    prod = (row.get("product_tokens")
            if isinstance(row.get("product_tokens"), list)
            else _split_tokens(row.get("products", "")))
    mods_raw = (row.get("modifier_tokens")
                if isinstance(row.get("modifier_tokens"), list)
                else _split_tokens(row.get("modifiers", ""), respect_parens=True))
    mods = [_modifier_base_name(t) for t in mods_raw]
    return list(sub), list(prod), mods


def _row_all_species(row):
    sub, prod, mods = _row_species_tokens(row)
    out = []
    seen = set()
    for t in sub + prod + mods:
        if t and t not in seen:
            out.append(t)
            seen.add(t)
    return out


def _species_from_rows(rows):
    species = set()
    for row in rows or []:
        species.update(_row_all_species(row))
    return species


def _manifest_copy(manifest):
    try:
        return json.loads(json.dumps(manifest))
    except (TypeError, ValueError):
        return copy.deepcopy(manifest)


def _resolve_manifest_and_base(manifest, base_dir=None):
    if isinstance(manifest, str):
        mid = str(manifest)
        if mid != PREDEFINED_MODEL_ID and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}", mid):
            raise ValueError("invalid model id: %r" % (mid,))
        if mid == PREDEFINED_MODEL_ID:
            manifest = {
                "id": PREDEFINED_MODEL_ID,
                "name": "TF7 combined model (default)",
                "predefined": True,
                "modules": list(DEFAULT_MODULES),
                "linking": DEFAULT_LINKING,
            }
        else:
            mp = os.path.join(MODELS_DIR, mid, "manifest.json")
            if not os.path.isfile(mp):
                raise ValueError("unknown model id: %r (no manifest at %s)" % (mid, mp))
            with open(mp, "r", encoding="utf-8") as f:
                manifest = json.load(f)
    if not isinstance(manifest, dict):
        raise ValueError("model_manifest must be a dict or model id string")
    man = _manifest_copy(manifest)
    predef = bool(man.get("predefined")) or str(man.get("id", "")) == PREDEFINED_MODEL_ID
    if base_dir:
        base = os.path.abspath(str(base_dir))
    elif predef:
        base = PREDEFINED_BASE_DIR
    else:
        mid = str(man.get("id", ""))
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}", mid):
            raise ValueError("invalid model id in manifest: %r" % (mid,))
        base = os.path.join(MODELS_DIR, mid)
    # Be forgiving if caller passed a parent directory containing moduleDefinitionFiles.
    if not os.path.isdir(base) and os.path.isdir(os.path.join(base, "moduleDefinitionFiles")):
        base = os.path.join(base, "moduleDefinitionFiles")
    man["predefined"] = predef
    modules = man.get("modules")
    if not isinstance(modules, list) or not modules:
        if os.path.isdir(base):
            link_guess = man.get("linking") or DEFAULT_LINKING
            modules = sorted(
                d for d in os.listdir(base)
                if os.path.isdir(os.path.join(base, d)) and d != link_guess
                and os.path.isfile(os.path.join(base, d, "reactions.csv"))
            )
        if not modules:
            modules = list(DEFAULT_MODULES) if predef else []
    modules = [str(m).strip() for m in modules if str(m or "").strip()]
    man["modules"] = modules
    man["linking"] = str(man.get("linking") or DEFAULT_LINKING).strip() or DEFAULT_LINKING
    if "id" not in man:
        man["id"] = str(man.get("name") or "model").lower().replace(" ", "-")
    if "name" not in man:
        man["name"] = man.get("id")
    return man, base


# --------------------------------------------------------------------------- loading

def _map_columns(kind, header):
    aliases = _HEADER_ALIASES[kind]
    defaults = _DEFAULT_COLUMNS[kind]
    norm = [str(h or "").strip().lstrip("\ufeff").lower() for h in (header or [])]
    out = {}
    matched = 0
    for key, names in aliases.items():
        found = None
        for i, h in enumerate(norm):
            if h in names:
                found = i
                break
        if found is None:
            found = defaults[key]
        else:
            matched += 1
        out[key] = found
    return out, matched > 0


def _parse_csv_file(path, kind, warnings):
    if not os.path.isfile(path):
        warnings.append("missing file: %s" % path)
        return []
    try:
        with open(path, "r", encoding="utf-8-sig", errors="replace", newline="") as f:
            txt = f.read()
    except OSError as exc:
        warnings.append("could not read %s: %s" % (path, exc))
        return []
    if txt.startswith("\ufeff"):
        txt = txt[1:]
    raw_lines = txt.splitlines()
    reader = csv.reader(io.StringIO(txt))
    prev_line = 0
    header_seen = False
    colmap = _DEFAULT_COLUMNS[kind]
    rows = []
    row_index = 0
    try:
        for cells in reader:
            start_line = prev_line + 1
            end_line = reader.line_num
            if start_line - 1 < len(raw_lines):
                raw = "\n".join(raw_lines[start_line - 1:end_line])
            else:
                raw = ",".join(cells)
            prev_line = end_line
            if not any((str(c or "")).strip() for c in cells):
                continue
            if not header_seen:
                header_seen = True
                colmap, matched = _map_columns(kind, cells)
                if not matched:
                    warnings.append(
                        "unexpected header in %s; using positional columns" % path
                    )
                continue
            def _cell(key):
                idx = colmap.get(key)
                if idx is None or idx < 0 or idx >= len(cells):
                    return ""
                return str(cells[idx] or "").strip()
            if kind == "reactions":
                row = {
                    "row_index": row_index,
                    "line_number": start_line,
                    "raw": raw.rstrip("\r\n"),
                    "substrate": _cell("substrate"),
                    "products": _cell("products"),
                    "kinetic_law": _cell("kinetic_law"),
                    "modifiers": _cell("modifiers"),
                    "parameters": _cell("parameters"),
                }
                _refresh_reaction_row(row, keep_raw=True)
            elif kind == "rate_laws":
                row = {
                    "row_index": row_index,
                    "line_number": start_line,
                    "raw": raw.rstrip("\r\n"),
                    "name": _cell("name"),
                    "definition": _cell("definition"),
                }
                _refresh_rate_law_row(row, keep_raw=True)
            else:
                row = {
                    "row_index": row_index,
                    "line_number": start_line,
                    "raw": raw.rstrip("\r\n"),
                    "parameter": _cell("parameter"),
                    "value": _cell("value"),
                    "distribute": _cell("distribute"),
                }
                row["name"] = row["parameter"]
                _refresh_parameter_row(row, keep_raw=True)
            rows.append(row)
            row_index += 1
    except Exception as exc:  # pragma: no cover - malformed input guard
        warnings.append("CSV parse error in %s: %s" % (path, exc))
    return rows


def _refresh_reaction_row(row, keep_raw=False):
    sub = "" if row.get("substrate") is None else str(row.get("substrate", "")).strip()
    prod = "" if row.get("products") is None else str(row.get("products", "")).strip()
    law = "" if row.get("kinetic_law") is None else str(row.get("kinetic_law", "")).strip()
    mods = "" if row.get("modifiers") is None else str(row.get("modifiers", "")).strip()
    pars = "" if row.get("parameters") is None else str(row.get("parameters", "")).strip()
    row["substrate"] = sub
    row["products"] = prod
    row["kinetic_law"] = law
    row["modifiers"] = mods
    row["parameters"] = pars
    row["substrate_tokens"] = _split_tokens(sub)
    row["product_tokens"] = _split_tokens(prod)
    row["modifier_tokens"] = _split_tokens(mods, respect_parens=True)
    row["parameter_tokens"] = _split_tokens(pars)
    if not keep_raw:
        row["raw"] = _csv_line([sub, prod, law, mods, pars])
    return row


def _refresh_rate_law_row(row, keep_raw=False):
    name = "" if row.get("name") is None else str(row.get("name", "")).strip()
    definition = ("" if row.get("definition") is None
                  else str(row.get("definition", "")).strip())
    row["name"] = name
    row["definition"] = definition
    if not keep_raw:
        row["raw"] = _csv_line([name, definition])
    return row


def _refresh_parameter_row(row, keep_raw=False):
    name = row.get("parameter")
    if name is None:
        name = row.get("name", "")
    name = "" if name is None else str(name).strip()
    value = "" if row.get("value") is None else str(row.get("value", "")).strip()
    distribute = ("" if row.get("distribute") is None
                  else str(row.get("distribute", "")).strip())
    row["parameter"] = name
    row["name"] = name
    row["value"] = value
    row["distribute"] = distribute
    if not keep_raw:
        row["raw"] = _csv_line([name, value, distribute])
    return row


def _load_container(dirpath, name, kind, warnings):
    files = {
        "reactions": os.path.join(dirpath, "reactions.csv"),
        "rate_laws": os.path.join(dirpath, "rateLaws.csv"),
        "parameters": os.path.join(dirpath, "parameters.csv"),
    }
    return {
        "name": name,
        "kind": kind,
        "reactions": _parse_csv_file(files["reactions"], "reactions", warnings),
        "rate_laws": _parse_csv_file(files["rate_laws"], "rate_laws", warnings),
        "parameters": _parse_csv_file(files["parameters"], "parameters", warnings),
    }


def load_model_files(manifest, base_dir=None):
    """Load a model's module CSV files into an editable, JSON-safe in-memory form.

    Returns:
      {
        "manifest": {...}, "base_dir": str, "modules_order": [...],
        "modules": {module: {"name","kind","reactions":[...],"rate_laws":[...],"parameters":[...]}},
        "linking": {"name","kind":"linking","reactions":[...],"rate_laws":[...],"parameters":[...]},
        "warnings": [...]
      }
    Each row carries canonical fields, a 0-based row_index, 1-based line_number and raw CSV line.
    """
    man, base = _resolve_manifest_and_base(manifest, base_dir)
    warnings = []
    modules = {}
    for mod in man.get("modules", []):
        d = os.path.join(base, mod)
        if not os.path.isdir(d):
            warnings.append("module directory not found: %s" % d)
        modules[mod] = _load_container(d, mod, "module", warnings)
    link_name = man.get("linking") or DEFAULT_LINKING
    d = os.path.join(base, link_name)
    if not os.path.isdir(d):
        warnings.append("linking directory not found: %s" % d)
    linking = _load_container(d, link_name, "linking", warnings)
    return {
        "manifest": man,
        "base_dir": base,
        "modules_order": list(man.get("modules", [])),
        "modules": modules,
        "linking": linking,
        "warnings": warnings,
    }


# --------------------------------------------------------------------------- editing helpers

def _get_container(files, module):
    if not isinstance(files, dict):
        raise TypeError("files must be a dict returned by load_model_files")
    mods = files.get("modules") or {}
    link = files.get("linking") or {}
    link_name = str(link.get("name") or (files.get("manifest") or {}).get("linking") or "")
    if module in mods:
        return mods[module]
    if module in ("linking", link_name) or (module is None and link):
        if link:
            return link
    if isinstance(module, str):
        for k in mods:
            if k.lower() == module.lower():
                return mods[k]
    raise KeyError("unknown module or linking name: %r" % (module,))


def _canonical_reaction_field(key):
    k = re.sub(r"[\s_\-]+", "", str(key or "")).lower()
    aliases = {
        "substrate": "substrate", "substrates": "substrate",
        "products": "products", "product": "products",
        "kineticlaw": "kinetic_law", "law": "kinetic_law",
        "modifiers": "modifiers", "modifier": "modifiers",
        "parameters": "parameters", "parameter": "parameters", "params": "parameters",
    }
    if k not in aliases:
        raise ValueError("unknown reaction field: %r" % (key,))
    return aliases[k]


_SPECIES_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:+\-]+$")
_PARAM_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:+\-]+$")


def _normalize_reaction_field(field, value):
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        if field == "kinetic_law":
            raise ValueError("kinetic_law must be a string, not a list")
        parts = []
        for item in value:
            if item is None:
                continue
            parts.extend(_split_tokens(str(item), respect_parens=(field == "modifiers")))
        tokens = parts
    elif isinstance(value, str):
        txt = value.strip()
        if not txt:
            return ""
        if "\n" in txt or "\r" in txt or "\x00" in txt:
            raise ValueError("%s must not contain newlines or NUL bytes" % field)
        if field == "kinetic_law":
            return txt
        tokens = _split_tokens(txt, respect_parens=(field == "modifiers"))
    else:
        raise ValueError("%s must be a string or list of strings" % field)
    out = []
    for tok in tokens:
        tok = str(tok or "").strip()
        if not tok:
            continue
        if field == "modifiers":
            base, delay = _modifier_base_info(tok)
            if not _SPECIES_TOKEN_RE.match(base):
                raise ValueError("invalid modifier token %r" % tok)
            if delay is not None and ("\n" in tok or "\r" in tok):
                raise ValueError("invalid modifier token %r" % tok)
        elif field == "parameters":
            if not _PARAM_TOKEN_RE.match(tok):
                raise ValueError("invalid parameter token %r" % tok)
        else:
            if not _SPECIES_TOKEN_RE.match(tok):
                raise ValueError("invalid species token %r" % tok)
        out.append(tok)
    return " ".join(out)


def _reindex_rows(rows, kind):
    for i, row in enumerate(rows):
        row["row_index"] = i
        row["line_number"] = i + 2
        if kind == "reactions":
            _refresh_reaction_row(row)
        elif kind == "rate_laws":
            _refresh_rate_law_row(row)
        else:
            row["name"] = row.get("parameter", row.get("name", ""))
            _refresh_parameter_row(row)


def _reaction_index(container, row_index):
    rows = container.get("reactions") or []
    if isinstance(row_index, bool) or not isinstance(row_index, int):
        try:
            row_index = int(row_index)
        except (TypeError, ValueError):
            raise ValueError("row_index must be an integer")
    if row_index < 0 or row_index >= len(rows):
        raise IndexError("reaction row_index %d out of range (0..%d)" % (row_index, len(rows) - 1))
    return row_index


def update_reaction_row(files, module, row_index, fields):
    """Update fields of a reaction row in-place; validates tokens and maps blank/None to ''.

    fields accepts aliases such as Substrate/Products/Kinetic Law/Modifiers/Parameters.
    Returns the updated row dict.
    """
    container = _get_container(files, module)
    idx = _reaction_index(container, row_index)
    if not isinstance(fields, dict):
        raise ValueError("fields must be a dict")
    clean = {}
    for key, val in fields.items():
        canon = _canonical_reaction_field(key)
        clean[canon] = _normalize_reaction_field(canon, val)
    if not clean:
        raise ValueError("no reaction fields supplied")
    row = container["reactions"][idx]
    row.update(clean)
    _refresh_reaction_row(row)
    return row


def add_reaction(files, module, reaction):
    """Append a reaction row (dict with Substrate/Products/Kinetic Law/Modifiers/Parameters)."""
    if not isinstance(reaction, dict):
        raise ValueError("reaction must be a dict")
    container = _get_container(files, module)
    row = {
        "substrate": "", "products": "", "kinetic_law": "",
        "modifiers": "", "parameters": "",
    }
    for key, val in reaction.items():
        canon = _canonical_reaction_field(key)
        row[canon] = _normalize_reaction_field(canon, val)
    rows = container.setdefault("reactions", [])
    row["row_index"] = len(rows)
    row["line_number"] = len(rows) + 2
    row["raw"] = ""
    _refresh_reaction_row(row)
    rows.append(row)
    return row


def delete_reaction(files, module, row_index):
    """Delete a reaction row by 0-based row_index; returns the deleted row."""
    container = _get_container(files, module)
    idx = _reaction_index(container, row_index)
    rows = container["reactions"]
    deleted = rows.pop(idx)
    _reindex_rows(rows, "reactions")
    return deleted


def _parse_parameter_index(container, key):
    rows = container.get("parameters") or []
    if isinstance(key, bool):
        raise ValueError("parameter key must be a parameter name or row index")
    if isinstance(key, int):
        if key < 0 or key >= len(rows):
            raise IndexError("parameter row_index %d out of range" % key)
        return key
    skey = str(key or "").strip()
    matches = []
    for i, row in enumerate(rows):
        if str(row.get("parameter", row.get("name", ""))).strip() == skey:
            matches.append(i)
    if matches:
        # csv2Julia dictionary semantics: later duplicate names win.
        return matches[-1]
    if skey.isdigit():
        idx = int(skey)
        if 0 <= idx < len(rows):
            return idx
    raise KeyError("parameter not found: %r" % (key,))


def update_parameter(files, module, param_name_or_row_index, value=None, distribute=None):
    """Update a parameter's value and/or distribute flag (by name or 0-based row index).

    value may also be a dict {"value": ..., "distribute": ...}.
    Returns the updated row dict.
    """
    container = _get_container(files, module)
    if isinstance(value, dict):
        distribute = value.get("distribute", distribute) if distribute is None else distribute
        value = value.get("value")
    idx = _parse_parameter_index(container, param_name_or_row_index)
    row = container["parameters"][idx]
    if value is not None:
        if isinstance(value, bool):
            raise ValueError("parameter value must be a string or number")
        val = str(value).strip()
        if not val:
            raise ValueError("parameter value must be non-empty")
        if "\n" in val or "\r" in val or "\x00" in val:
            raise ValueError("parameter value must not contain newlines")
        row["value"] = val
    if distribute is not None:
        if isinstance(distribute, bool):
            dist = "1" if distribute else "0"
        elif isinstance(distribute, (int, float)):
            if float(distribute) not in (0.0, 1.0):
                raise ValueError("distribute must be 0 or 1")
            dist = str(int(distribute))
        else:
            ds = str(distribute).strip().lower()
            if ds in ("1", "true", "yes"):
                dist = "1"
            elif ds in ("0", "false", "no", ""):
                dist = "0"
            else:
                raise ValueError("distribute must be 0 or 1")
        row["distribute"] = dist
    row["parameter"] = str(row.get("parameter", row.get("name", ""))).strip()
    row["name"] = row["parameter"]
    _refresh_parameter_row(row)
    return row


def _parse_rate_law_indices(container, key):
    rows = container.get("rate_laws") or []
    if isinstance(key, bool):
        raise ValueError("rate law key must be a name or row index")
    if isinstance(key, int):
        if key < 0 or key >= len(rows):
            raise IndexError("rate law row_index %d out of range" % key)
        return [key]
    skey = str(key or "").strip()
    matches = [i for i, row in enumerate(rows)
               if str(row.get("name", "")).strip() == skey]
    if matches:
        return matches
    if skey.isdigit():
        idx = int(skey)
        if 0 <= idx < len(rows):
            return [idx]
    raise KeyError("rate law not found: %r" % (key,))


def update_rate_law(files, module, name_or_index, definition, new_name=None):
    """Update a rate law definition by exact name or 0-based row index.

    If a name occurs more than once, all matching rows are updated (csv2Julia uses
    later rows as effective definitions); returns a row dict for one match or a list.
    """
    container = _get_container(files, module)
    indices = _parse_rate_law_indices(container, name_or_index)
    if definition is None:
        raise ValueError("definition must be non-empty")
    definition = str(definition).strip()
    if not definition:
        raise ValueError("definition must be non-empty")
    if "\n" in definition or "\r" in definition:
        raise ValueError("definition must not contain newlines")
    if new_name is not None:
        nn = str(new_name).strip()
        if not nn:
            raise ValueError("new_name must be non-empty")
    else:
        nn = None
    updated = []
    for idx in indices:
        row = container["rate_laws"][idx]
        row["definition"] = definition
        if nn is not None:
            row["name"] = nn
        _refresh_rate_law_row(row)
        updated.append(row)
    return updated[0] if len(updated) == 1 else updated


def _validate_callbacks(cb):
    """Validate/normalize callbacks to the manifest schema; returns (clean, error)."""
    if cb is None:
        return {}, None
    if not isinstance(cb, dict):
        return None, "callbacks must be an object"

    def _check(v, label):
        if not isinstance(v, str) or not v.strip():
            return None, "%s is required and must be non-empty Julia code" % label
        if len(v) > 8000:
            return None, "%s is too long (max 8000 chars)" % label
        low = v.lower()
        if any(b in low for b in CALLBACK_BANNED):
            return None, "%s contains a disallowed construct" % label
        return v, None

    out = {}
    for role, fields in CALLBACK_ROLES.items():
        if role not in cb or cb.get(role) is None:
            continue
        spec = cb[role]
        if not isinstance(spec, dict):
            return None, "callbacks.%s must be an object" % role
        clean = {}
        for fld in fields:
            v, err = _check(spec.get(fld), "callbacks.%s.%s" % (role, fld))
            if err:
                return None, err
            clean[fld] = v
        if role == "division" and spec.get("affect_no_new_cells"):
            v, err = _check(spec.get("affect_no_new_cells"),
                            "callbacks.division.affect_no_new_cells")
            if err:
                return None, err
            clean["affect_no_new_cells"] = v
        out[role] = clean
    if cb.get("extra_deaths") is not None:
        ed = cb.get("extra_deaths")
        if not isinstance(ed, list):
            return None, "callbacks.extra_deaths must be a list"
        if len(ed) > 10:
            return None, "callbacks.extra_deaths supports at most 10 callbacks"
        cleaner = []
        seen = set()
        for i, d in enumerate(ed):
            if not isinstance(d, dict):
                return None, "callbacks.extra_deaths[%d] must be an object" % i
            nm = str(d.get("name", "") or "").strip()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", nm or ""):
                return None, "callbacks.extra_deaths[%d].name must be a valid Julia identifier" % i
            if nm in seen:
                return None, "callbacks.extra_deaths: duplicate name %r" % nm
            seen.add(nm)
            cnd, err = _check(d.get("condition"), "callbacks.extra_deaths[%d].condition" % i)
            if err:
                return None, err
            aff, err = _check(d.get("affect"), "callbacks.extra_deaths[%d].affect" % i)
            if err:
                return None, err
            cleaner.append({"name": nm, "condition": cnd, "affect": aff})
        if cleaner:
            out["extra_deaths"] = cleaner
    return out, None


def update_callbacks(files, callbacks):
    """Validate and set (or clear) manifest callbacks. Returns clean callbacks dict."""
    man = files.setdefault("manifest", {})
    clean, err = _validate_callbacks(callbacks)
    if err:
        raise ValueError(err)
    if clean:
        man["callbacks"] = clean
    else:
        man.pop("callbacks", None)
    return clean


def _callback_summary(cb):
    out = []
    if not isinstance(cb, dict):
        return out
    if cb.get("switch"):
        out.append("Rb / ribosome switch (condition, affect!, affectNeg!)")
    if cb.get("division"):
        extra = ", affectCdhNoNewCells!" if cb["division"].get("affect_no_new_cells") else ""
        out.append("Cell division (conditionCdh -> affectCdh!" + extra + ")")
    if cb.get("death"):
        out.append("Cell death (conditionCPARP -> affectCPARP!)")
    for d in cb.get("extra_deaths") or []:
        out.append("Additional cell death (condition%s -> affect%s!)" %
                   (d.get("name", ""), d.get("name", "")))
    return out


def render_model_files_to_dict(files):
    """Render in-memory model files to the app's /api/models resolve-save payload shape.

    Returns {"name", "id", "modules":[{name,reactions,rate_laws,parameters}],
             "linking":{name,reactions,rate_laws,parameters}, "callbacks",
             "signal_parameters", "manifest", ...}.
    """
    if not isinstance(files, dict):
        raise TypeError("files must be a dict")
    man = copy.deepcopy(files.get("manifest") or {})
    modules_order = list(files.get("modules_order") or man.get("modules") or [])
    modules_map = files.get("modules") or {}
    for m in modules_map:
        if m not in modules_order:
            modules_order.append(m)

    def _render_container(cont):
        rrows = []
        for row in cont.get("reactions") or []:
            rrows.append([
                row.get("substrate", ""), row.get("products", ""),
                row.get("kinetic_law", ""), row.get("modifiers", ""),
                row.get("parameters", ""),
            ])
        lrows = []
        for row in cont.get("rate_laws") or []:
            lrows.append([row.get("name", ""), row.get("definition", "")])
        prows = []
        for row in cont.get("parameters") or []:
            prows.append([
                row.get("parameter", row.get("name", "")),
                row.get("value", ""), row.get("distribute", ""),
            ])
        return {
            "reactions": _csv_text(REACTION_HEADER, rrows),
            "rate_laws": _csv_text(RATE_LAW_HEADER, lrows),
            "parameters": _csv_text(PARAMETER_HEADER, prows),
        }

    out_modules = []
    for mod in modules_order:
        cont = modules_map.get(mod)
        if cont is None:
            continue
        rendered = _render_container(cont)
        out_modules.append({
            "name": mod,
            "reactions": rendered["reactions"],
            "rate_laws": rendered["rate_laws"],
            "parameters": rendered["parameters"],
        })
    linking = files.get("linking") or {}
    link_name = str(linking.get("name") or man.get("linking") or DEFAULT_LINKING)
    lrendered = _render_container(linking)
    linking_out = {
        "name": link_name,
        "reactions": lrendered["reactions"],
        "rate_laws": lrendered["rate_laws"],
        "parameters": lrendered["parameters"],
    }
    out = {
        "name": man.get("name") or man.get("id") or "model",
        "id": man.get("id"),
        "predefined": bool(man.get("predefined")),
        "modules": out_modules,
        "linking": linking_out,
        "linking_name": link_name,
        "callbacks": copy.deepcopy(man.get("callbacks") or {}),
        "signal_parameters": copy.deepcopy(man.get("signal_parameters") or {}),
        "manifest": man,
    }
    return out


# --------------------------------------------------------------------------- validation

def _all_containers(files):
    out = []
    for name, cont in (files.get("modules") or {}).items():
        out.append((name, "module", cont))
    linking = files.get("linking")
    if isinstance(linking, dict):
        out.append((linking.get("name") or "linking", "linking", linking))
    return out


def _parameter_name_set(container):
    names = set()
    for row in container.get("parameters") or []:
        nm = str(row.get("parameter", row.get("name", ""))).strip()
        if nm:
            names.add(nm)
    return names


def _global_rate_laws(files):
    """Combined-map semantics: linking first, then modules in manifest order; last wins."""
    laws = {}
    containers = []
    if isinstance(files.get("linking"), dict):
        containers.append((files["linking"].get("name") or "linking", files["linking"]))
    mods_map = files.get("modules") or {}
    order = list(files.get("modules_order") or [])
    for m in mods_map:
        if m not in order:
            order.append(m)
    for m in order:
        if m in mods_map:
            containers.append((m, mods_map[m]))
    for mod, cont in containers:
        for row in cont.get("rate_laws") or []:
            nm = str(row.get("name", "")).strip()
            if not nm:
                continue
            laws[nm] = {
                "name": nm,
                "definition": str(row.get("definition", "")),
                "source_module": mod,
                "row_index": row.get("row_index"),
                "line_number": row.get("line_number"),
                "raw": row.get("raw", ""),
            }
    return laws


def _placeholders(definition):
    return set(re.findall(r"\{(\w{1,20})\}", str(definition or "")))


def _error_entry(severity, code, message, module=None, row_index=None,
                 field=None, line_number=None):
    d = {
        "severity": severity,
        "code": code,
        "message": message,
        "module": module,
        "row_index": row_index,
        "field": field,
    }
    if line_number is not None:
        d["line_number"] = line_number
    return d


def validate_model_files(files, include_warnings=False):
    """Validate in-memory model files; returns a list of error dicts.

    By default only severity == "error" entries are returned; pass
    include_warnings=True to also receive advisory entries.  Checks include missing
    rate laws, missing parameter references (and rate-law placeholder coverage),
    blank fields, distribute values and callbacks.  Linking overrides are relaxed:
    module rows superseded by a linking reaction with the same substrate/products
    pair are not required to resolve locally.
    """
    errors = []
    if not isinstance(files, dict):
        return [_error_entry("error", "invalid_files", "files must be a dict")]

    global_laws = _global_rate_laws(files)
    containers = _all_containers(files)
    linking = files.get("linking") or {}
    link_name = linking.get("name") or "linking"
    link_pairs = set()
    for row in linking.get("reactions") or []:
        link_pairs.add((
            str(row.get("substrate", "")).strip(),
            str(row.get("products", "")).strip(),
        ))
    linking_params = _parameter_name_set(linking)
    all_module_params = set()
    for m, kind, cont in containers:
        if kind == "module":
            all_module_params |= _parameter_name_set(cont)

    for mod, kind, cont in containers:
        # ---- rate laws
        seen_laws = set()
        for i, row in enumerate(cont.get("rate_laws") or []):
            ri = row.get("row_index", i)
            ln = row.get("line_number")
            nm = str(row.get("name", "")).strip()
            df = str(row.get("definition", "")).strip()
            if not nm:
                errors.append(_error_entry("error", "blank_rate_law_name",
                                           "%s: rate law row %s has an empty name" % (mod, ri),
                                           mod, ri, "name", ln))
            elif nm in seen_laws and include_warnings:
                errors.append(_error_entry("warning", "duplicate_rate_law",
                                           "%s: duplicate rate law name %r" % (mod, nm),
                                           mod, ri, "name", ln))
            seen_laws.add(nm)
            if not df:
                errors.append(_error_entry("error", "blank_rate_law_definition",
                                           "%s: rate law %r has an empty definition" % (mod, nm or ri),
                                           mod, ri, "definition", ln))

        # ---- parameters
        seen_params = {}
        local_params = set()
        for i, row in enumerate(cont.get("parameters") or []):
            ri = row.get("row_index", i)
            ln = row.get("line_number")
            nm = str(row.get("parameter", row.get("name", ""))).strip()
            val = str(row.get("value", "")).strip()
            dist = str(row.get("distribute", "")).strip()
            if not nm:
                errors.append(_error_entry("error", "blank_parameter_name",
                                           "%s: parameter row %s has an empty name" % (mod, ri),
                                           mod, ri, "parameter", ln))
            else:
                local_params.add(nm)
                if nm in seen_params and include_warnings:
                    errors.append(_error_entry("warning", "duplicate_parameter",
                                               "%s: duplicate parameter name %r" % (mod, nm),
                                               mod, ri, "parameter", ln))
                seen_params.setdefault(nm, ri)
            if not val:
                errors.append(_error_entry("error", "blank_parameter_value",
                                           "%s: parameter %r has an empty value" % (mod, nm or ri),
                                           mod, ri, "value", ln))
            if dist not in ("0", "1"):
                errors.append(_error_entry("error", "invalid_distribute",
                                           "%s: parameter %r distribute must be 0 or 1, got %r"
                                           % (mod, nm or ri, dist),
                                           mod, ri, "distribute", ln))

        # ---- reactions
        for i, row in enumerate(cont.get("reactions") or []):
            ri = row.get("row_index", i)
            ln = row.get("line_number")
            sub = str(row.get("substrate", "")).strip()
            prod = str(row.get("products", "")).strip()
            law_name = str(row.get("kinetic_law", "")).strip()
            overridden = (kind == "module" and (sub, prod) in link_pairs)
            law_entry = global_laws.get(law_name)
            if not law_name:
                errors.append(_error_entry("error", "blank_kinetic_law",
                                           "%s: reaction row %s has an empty kinetic law" % (mod, ri),
                                           mod, ri, "kinetic_law", ln))
                law_def = ""
            else:
                law_def = law_entry.get("definition", "") if law_entry else ""
                if not law_entry:
                    msg = "%s: reaction row %s references unknown rate law %r" % (mod, ri, law_name)
                    if overridden:
                        if include_warnings:
                            errors.append(_error_entry("warning", "missing_rate_law_overridden", msg,
                                                       mod, ri, "kinetic_law", ln))
                    else:
                        errors.append(_error_entry("error", "missing_rate_law", msg,
                                                   mod, ri, "kinetic_law", ln))
            _, _, mod_bases = _row_species_tokens(row)
            param_tokens = (row.get("parameter_tokens")
                            if isinstance(row.get("parameter_tokens"), list)
                            else _split_tokens(row.get("parameters", "")))
            placeholders = _placeholders(law_def)
            for tok in param_tokens:
                if tok in local_params:
                    continue
                prefix = tok.split("_", 1)[0]
                if kind == "module" and tok in linking_params:
                    if include_warnings:
                        errors.append(_error_entry(
                            "warning", "parameter_supplied_by_linking",
                            "%s: reaction row %s token %r is defined only in linking parameters"
                            % (mod, ri, tok), mod, ri, "parameters", ln))
                    continue
                if kind == "linking" and tok in all_module_params:
                    if include_warnings:
                        errors.append(_error_entry(
                            "warning", "linking_parameter_from_module",
                            "%s: linking reaction row %s token %r exists only in a module parameter file"
                            % (mod, ri, tok), mod, ri, "parameters", ln))
                    continue
                if overridden:
                    if include_warnings:
                        errors.append(_error_entry(
                            "warning", "missing_parameter_overridden",
                            "%s: overridden reaction row %s references missing parameter %r"
                            % (mod, ri, tok), mod, ri, "parameters", ln))
                    continue
                if prefix in placeholders:
                    errors.append(_error_entry(
                        "error", "missing_parameter",
                        "%s: reaction row %s references missing parameter %r" % (mod, ri, tok),
                        mod, ri, "parameters", ln))
                elif include_warnings:
                    errors.append(_error_entry(
                        "warning", "unused_missing_parameter_token",
                        "%s: reaction row %s parameter token %r is not defined (and is not used by rate law %r)"
                        % (mod, ri, tok, law_name), mod, ri, "parameters", ln))
            token_prefixes = {str(t).split("_", 1)[0] for t in param_tokens}
            for ph in sorted(placeholders):
                if ph not in token_prefixes:
                    msg = ("%s: reaction row %s rate law %r placeholder {%s} has no matching parameter token"
                           % (mod, ri, law_name, ph))
                    if overridden:
                        if include_warnings:
                            errors.append(_error_entry("warning", "missing_parameter_placeholder_overridden",
                                                       msg, mod, ri, "parameters", ln))
                    else:
                        errors.append(_error_entry("error", "missing_parameter_placeholder",
                                                   msg, mod, ri, "parameters", ln))

    # ---- callbacks
    raw_cb = (files.get("manifest") or {}).get("callbacks")
    if raw_cb:
        _, cb_err = _validate_callbacks(raw_cb)
        if cb_err:
            errors.append(_error_entry("error", "invalid_callbacks", cb_err,
                                       field="callbacks"))
    # ---- signal parameters (warnings only)
    sp = (files.get("manifest") or {}).get("signal_parameters")
    if sp is not None:
        if not isinstance(sp, dict):
            errors.append(_error_entry("error", "invalid_signal_parameters",
                                       "signal_parameters must be an object",
                                       field="signal_parameters"))
        else:
            for k, v in sp.items():
                if not str(k or "").strip() or not str(v or "").strip():
                    if include_warnings:
                        errors.append(_error_entry(
                            "warning", "empty_signal_parameter",
                            "ignored empty signal mapping %r -> %r" % (k, v),
                            field="signal_parameters"))
    if not include_warnings:
        errors = [e for e in errors if e.get("severity") == "error"]
    return errors


# --------------------------------------------------------------------------- callbacks (core defaults)

def _strip_julia_comments(src):
    out = []
    i = 0
    n = len(src)
    in_triple = False
    in_double = False
    while i < n:
        ch = src[i]
        if in_triple:
            if src.startswith('"""', i):
                out.append('"""')
                i += 3
                in_triple = False
                continue
            out.append(ch)
            i += 1
            continue
        if in_double:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(src[i + 1])
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if src.startswith('"""', i):
            out.append('"""')
            i += 3
            in_triple = True
            continue
        if ch == '"':
            out.append(ch)
            i += 1
            in_double = True
            continue
        if ch == "#":
            if i + 1 < n and src[i + 1] == "=":
                depth = 1
                i += 2
                while i < n and depth > 0:
                    if src.startswith("#=", i):
                        depth += 1
                        i += 2
                    elif src.startswith("=#", i):
                        depth -= 1
                        i += 2
                    else:
                        if src[i] == "\n":
                            out.append("\n")
                        i += 1
                continue
            while i < n and src[i] != "\n":
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _mask_julia_strings(src):
    out = []
    in_triple = False
    in_double = False
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        if in_triple:
            if src.startswith('"""', i):
                out.append("   ")
                i += 3
                in_triple = False
            else:
                out.append("\n" if ch == "\n" else " ")
                i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                out.append("  ")
                i += 2
                continue
            out.append("\n" if ch == "\n" else " ")
            if ch == '"':
                in_double = False
            i += 1
            continue
        if src.startswith('"""', i):
            out.append("   ")
            i += 3
            in_triple = True
            continue
        if ch == '"':
            out.append(" ")
            in_double = True
            i += 1
            continue
        if ch == "'" and i + 2 < n and src[i + 2] == "'":
            out.append("   ")
            i += 3
            continue
        out.append(ch)
        i += 1
    return "".join(out)


_CB_BLOCK_OPEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])(function|if|for|while|try|begin|let|quote|macro|struct|do)(?![A-Za-z0-9_])"
)
_CB_BLOCK_END_RE = re.compile(r"(?<![A-Za-z0-9_])end(?![A-Za-z0-9_])")


def _extract_julia_functions(clean_code):
    lines = clean_code.split("\n")
    masked = _mask_julia_strings(clean_code).split("\n")
    funcs = {}
    for idx, raw_line in enumerate(lines):
        mline = masked[idx] if idx < len(masked) else raw_line
        m = re.match(r"^\s*function\s+([A-Za-z_][A-Za-z0-9_]*!?)\s*\((.*)\)\s*$", mline)
        if not m:
            continue
        name = m.group(1)
        argstr = m.group(2)
        opens = len(_CB_BLOCK_OPEN_RE.findall(mline))
        ends = len(_CB_BLOCK_END_RE.findall(mline))
        depth = opens - ends
        if depth <= 0:
            raw_m = re.match(
                r"^\s*function\s+[A-Za-z_][A-Za-z0-9_]*!?\s*\((.*)\)(.*)$", raw_line
            )
            rest = raw_m.group(2) if raw_m else ""
            rest = re.sub(r"\bend\s*$", "", rest).strip()
            funcs[name] = {"args": argstr, "body": rest}
            continue
        body_lines = []
        j = idx + 1
        while j < len(lines) and depth > 0:
            ml = masked[j] if j < len(masked) else lines[j]
            o = len(_CB_BLOCK_OPEN_RE.findall(ml))
            e = len(_CB_BLOCK_END_RE.findall(ml))
            nd = depth + o - e
            if nd <= 0:
                raw_body = re.sub(r"\bend\b\s*$", "", lines[j])
                if raw_body.strip():
                    body_lines.append(raw_body)
                depth = 0
                break
            body_lines.append(lines[j])
            depth = nd
            j += 1
        funcs[name] = {"args": argstr, "body": "\n".join(body_lines).strip()}
    return funcs


def _first_arg(argstr):
    a = (argstr or "").split(",")[0].strip()
    a = a.split("::")[0].strip()
    a = a.split("=")[0].strip()
    return a


def _rename_ident(body, old, new):
    if not old or old == new:
        return body
    return re.sub(r"(?<![A-Za-z0-9_!])" + re.escape(old) + r"(?![A-Za-z0-9_!])",
                  new, body)


def _core_default_callbacks():
    core_path = os.path.join(JULIA_DIR, "core_setup.jl")
    if not os.path.isfile(core_path):
        return {}
    try:
        with open(core_path, "r", encoding="utf-8", errors="replace") as f:
            raw = f.read()
    except OSError:
        return {}
    clean = _strip_julia_comments(raw)
    funcs = _extract_julia_functions(clean)

    def body_for(fname, new_arg):
        f = funcs.get(fname)
        if not f:
            return None
        body = (f.get("body") or "").strip()
        first = _first_arg(f.get("args"))
        if first:
            body = _rename_ident(body, first, new_arg)
        return body

    cb = {}
    sw = {}
    c = body_for("condition", "u")
    up = body_for("affect!", "integrator")
    down = body_for("affectNeg!", "integrator")
    if c and up and down:
        sw = {"condition": c, "affect_up": up, "affect_down": down}
        cb["switch"] = sw
    div_c = body_for("conditionCdh", "u")
    div_a = body_for("affectCdh!", "integrator")
    if div_c and div_a:
        div = {"condition": div_c, "affect": div_a}
        non = body_for("affectCdhNoNewCells!", "integrator")
        if non:
            div["affect_no_new_cells"] = non
        cb["division"] = div
    death_c = body_for("conditionCPARP", "u")
    death_a = body_for("affectCPARP!", "integrator")
    if death_c and death_a:
        cb["death"] = {"condition": death_c, "affect": death_a}
    return cb


def _callbacks_overview(manifest):
    raw = manifest.get("callbacks") if isinstance(manifest, dict) else None
    if isinstance(raw, dict) and raw:
        clean, err = _validate_callbacks(raw)
        callbacks = clean if (clean is not None and not err) else copy.deepcopy(raw)
        source = "manifest"
        is_default = False
        validation_error = err
    else:
        callbacks = _core_default_callbacks()
        source = "core_defaults" if callbacks else "none"
        is_default = bool(callbacks)
        validation_error = None
    summary = _callback_summary(callbacks)
    roles = [r for r in ("switch", "division", "death") if callbacks.get(r)]
    if callbacks.get("extra_deaths"):
        roles.append("extra_deaths")
    out = {
        "source": source,
        "is_default": is_default,
        "roles": roles,
        "summary": summary,
        "callbacks": callbacks,
    }
    if validation_error:
        out["validation_error"] = validation_error
    return out


# --------------------------------------------------------------------------- graph internals

def _reaction_ref(module, row, module_kind=None):
    d = {
        "module": module,
        "row_index": row.get("row_index"),
        "line_number": row.get("line_number"),
        "substrate": str(row.get("substrate", "")),
        "products": str(row.get("products", "")),
        "kinetic_law": str(row.get("kinetic_law", "")),
        "modifiers": str(row.get("modifiers", "")),
        "parameters": str(row.get("parameters", "")),
        "raw": row.get("raw", ""),
    }
    if module_kind:
        d["module_kind"] = module_kind
    return d


def _species_info(species, owners, linking_species, link_name):
    mods = sorted(owners.get(species, set()))
    in_link = species in linking_species
    exported = bool(in_link and mods)
    shared = bool(len(mods) > 1 or (in_link and mods))
    shared_modules = sorted(set(mods) | ({link_name} if in_link else set()))
    return {
        "modules": mods,
        "in_linking": bool(in_link),
        "shared": shared,
        "exported": exported,
        "linking_only": bool(in_link and not mods),
        "shared_modules": shared_modules,
    }


def _graph_context(files):
    manifest = files.get("manifest") or {}
    link_cont = files.get("linking") or {}
    link_name = str(link_cont.get("name") or manifest.get("linking") or DEFAULT_LINKING)
    modules_order = list(files.get("modules_order") or
                         list((files.get("modules") or {}).keys()))
    mods_map = files.get("modules") or {}
    for m in mods_map:
        if m not in modules_order:
            modules_order.append(m)
    module_species = {}
    owners = defaultdict(set)
    for m in modules_order:
        cont = mods_map.get(m) or {}
        sp = _species_from_rows(cont.get("reactions") or [])
        module_species[m] = sp
        for s in sp:
            owners[s].add(m)
    linking_species = _species_from_rows(link_cont.get("reactions") or [])
    law_map = _global_rate_laws(files)
    return {
        "manifest": manifest,
        "link_name": link_name,
        "link_cont": link_cont,
        "modules_order": modules_order,
        "mods_map": mods_map,
        "module_species": module_species,
        "owners": owners,
        "linking_species": linking_species,
        "law_map": law_map,
    }


def _infer_modifier_role(law_name, definition, index, total):
    """Infer a coarse SBGN-ish modifier role: activator / inhibitor / modifier."""
    name = str(law_name or "")
    low_name = name.lower()
    d = str(definition or "")
    if not d:
        return {"role": "modifier", "basis": "no_rate_law"}
    num = index + 1
    ph = r"\[\s*mod%s\s*\]" % num
    occurrences = list(re.finditer(ph, d, re.I))
    if not occurrences:
        return {"role": "modifier", "basis": "placeholder_absent"}

    def _named(tag):
        return re.search(re.escape(tag) + r"(?:\s*by)?\s*mod(?:ifier)?\s*" + str(num) + r"(?![0-9])",
                         low_name)

    if _named("inhibition") or _named("inhibit"):
        return {"role": "inhibitor", "basis": "law_name"}
    if _named("activation") or _named("activat"):
        return {"role": "activator", "basis": "law_name"}

    # Explicit negative form: 1 - [Mod1], - [Mod1], -(Mod1)
    neg_patterns = [
        r"\(\s*1(?:\.0)?\s*-\s*" + ph,
        r"(?<![A-Za-z0-9_])-\s*" + ph,
        r"(?<![A-Za-z0-9_])-\s*\(\s*" + ph,
        r"1\s*-\s*" + ph,
    ]
    for pat in neg_patterns:
        if re.search(pat, d, re.I):
            return {"role": "inhibitor", "basis": "formula_negative"}

    if "inhibit" in low_name and total == 1:
        return {"role": "inhibitor", "basis": "law_name"}
    # Mixed "Activation_bymod1_inhibitionbymod2": first modifier in a name saying activation
    if ("activation" in low_name or "activator" in low_name or "kinase" in low_name) \
            and index == 0 and total >= 1:
        return {"role": "activator", "basis": "law_name"}
    if ("promotion" in low_name or "activation" in low_name) and "rep" not in low_name:
        # Promotion/activation laws: modifiers are generally activating inputs.
        return {"role": "activator", "basis": "law_name"}

    # Denominator-only occurrence heuristic: e.g. ( ... ) / ( ... [Mod2] ... )
    # Avoid complex parsing: if all occurrences are after the last '/' with no '+'
    # before them in the same top-level group, call it inhibitor.
    last_slash = d.rfind("/")
    if last_slash >= 0:
        after = d[last_slash + 1:]
        if all(m.start() > last_slash for m in occurrences):
            # If modifier is multiplied by [s1] in a product law, it's likely inhibitory.
            if re.search(r"\)\s*\*\s*" + ph, after, re.I) or re.search(ph, after, re.I):
                # denominator contains placeholder; check no positive term before slash
                if not any(m.start() < last_slash for m in occurrences):
                    return {"role": "inhibitor", "basis": "formula_denominator"}

    # A positive occurrence in the numerator of a simple product/additive term.
    if re.search(r"\{\w+\}\s*\*\s*" + ph, d, re.I) or \
            re.search(ph + r"\s*\*", d, re.I) or \
            re.search(r"\(\s*" + ph + r"\s*\+", d, re.I):
        if "modifier" in low_name and "activation" not in low_name:
            return {"role": "modifier", "basis": "generic_modifier_law"}
        return {"role": "activator", "basis": "formula_positive"}
    return {"role": "modifier", "basis": "default"}


def _parameter_lookup(container):
    out = {}
    for i, row in enumerate(container.get("parameters") or []):
        nm = str(row.get("parameter", row.get("name", ""))).strip()
        if not nm:
            continue
        ri = row.get("row_index", i)
        out[nm] = {
            "name": nm,
            "parameter": nm,
            "value": str(row.get("value", "")),
            "distribute": str(row.get("distribute", "")),
            "src_row": ri,
            "row_index": ri,
            "line_number": row.get("line_number"),
            "raw": row.get("raw", ""),
        }
    return out


def _rate_law_lookup(container):
    out = {}
    for i, row in enumerate(container.get("rate_laws") or []):
        nm = str(row.get("name", "")).strip()
        if not nm:
            continue
        ri = row.get("row_index", i)
        out[nm] = {
            "name": nm,
            "definition": str(row.get("definition", "")),
            "src_row": ri,
            "row_index": ri,
            "line_number": row.get("line_number"),
            "raw": row.get("raw", ""),
        }
    return out


def _linking_pair_maps(files, ctx):
    link_name = ctx["link_name"]
    link_cont = ctx["link_cont"]
    link_pairs = {}
    for row in link_cont.get("reactions") or []:
        pair = (str(row.get("substrate", "")).strip(),
                str(row.get("products", "")).strip())
        link_pairs.setdefault(pair, []).append(row)
    module_pairs = {}
    for mod in ctx["modules_order"]:
        cont = ctx["mods_map"].get(mod) or {}
        mp = {}
        for row in cont.get("reactions") or []:
            pair = (str(row.get("substrate", "")).strip(),
                    str(row.get("products", "")).strip())
            mp.setdefault(pair, []).append(row)
        module_pairs[mod] = mp
    return link_pairs, module_pairs


def _overrides_for_module_row(mod, row, files, ctx, link_pairs):
    pair = (str(row.get("substrate", "")).strip(),
            str(row.get("products", "")).strip())
    out = []
    for lrow in link_pairs.get(pair, []):
        ref = _reaction_ref(ctx["link_name"], lrow, "linking")
        out.append(ref)
    return out


def _overrides_for_linking_row(lrow, files, ctx, module_pairs):
    pair = (str(lrow.get("substrate", "")).strip(),
            str(lrow.get("products", "")).strip())
    out = []
    for mod in ctx["modules_order"]:
        for mrow in module_pairs.get(mod, {}).get(pair, []):
            out.append(_reaction_ref(mod, mrow, "module"))
    return out


def _fate_species_list(all_species, callbacks):
    present = set(all_species)
    out = []
    for s in FATE_CANDIDATES:
        if s in present:
            out.append(s)
    cb_text = json.dumps(callbacks or {}, ensure_ascii=False)
    for m in re.finditer(r"indexOf([A-Za-z0-9_]+)", cb_text):
        suffix = m.group(1)
        sp = CORE_CALLBACK_INDEX_SPECIES.get(suffix, suffix)
        if sp in present and sp not in out:
            out.append(sp)
    for s in sorted(present):
        if s not in out and ("fate" in s.lower() or s.lower() in ("cpgr",)):
            out.append(s)
    return out


def _resolve_signal_entries(files, ctx):
    manifest = ctx["manifest"]
    link_name = ctx["link_name"]
    mods_map = ctx["mods_map"]
    link_cont = ctx["link_cont"]
    raw_sp = manifest.get("signal_parameters")
    explicit = raw_sp if isinstance(raw_sp, dict) else {}
    merged = dict(DEFAULT_SIGNAL_PARAMETERS)
    for k, v in explicit.items():
        ks = str(k or "").strip()
        vs = str(v or "").strip()
        if ks and vs:
            merged[ks] = vs

    suffix_candidates = []
    for mod in ctx["modules_order"]:
        suffix_candidates.append(("-" + mod, mod))
    suffix_candidates.append(("-linking", link_name))
    suffix_candidates.append(("-" + link_name, link_name))
    # Longest suffix first so NFkB-new / apoptosis-new win over shorter names.
    suffix_candidates.sort(key=lambda x: len(x[0]), reverse=True)

    def _split(combined):
        for suf, mod in suffix_candidates:
            if combined.endswith(suf) and len(combined) > len(suf):
                return mod, combined[:-len(suf)]
        return None, combined

    # Precompute last-wins parameter lookup and reaction index per module.
    param_lookups = {}
    reaction_param_refs = {}
    for mod in ctx["modules_order"]:
        cont = mods_map.get(mod) or {}
        param_lookups[mod] = _parameter_lookup(cont)
        refs = defaultdict(list)
        for row in cont.get("reactions") or []:
            toks = (row.get("parameter_tokens")
                    if isinstance(row.get("parameter_tokens"), list)
                    else _split_tokens(row.get("parameters", "")))
            for tok in toks:
                refs[tok].append(row)
        reaction_param_refs[mod] = refs
    # linking
    param_lookups[link_name] = _parameter_lookup(link_cont)
    refs = defaultdict(list)
    for row in link_cont.get("reactions") or []:
        toks = (row.get("parameter_tokens")
                if isinstance(row.get("parameter_tokens"), list)
                else _split_tokens(row.get("parameters", "")))
        for tok in toks:
            refs[tok].append(row)
    reaction_param_refs[link_name] = refs

    entries = []
    signal_order = [k for k in DEFAULT_SIGNAL_PARAMETERS if k in merged]
    signal_order += sorted(k for k in merged if k not in DEFAULT_SIGNAL_PARAMETERS)
    for signal in signal_order:
        combined = merged[signal]
        source = "manifest" if signal in explicit else "default"
        mod, base = _split(combined)
        entry = {
            "signal": signal,
            "parameter": combined,
            "parameter_name": combined,
            "combined_parameter": combined,
            "base_parameter": base,
            "module": mod,
            "module_kind": None,
            "source": source,
            "resolved": False,
            "time_dependent": False,
            "functions": [],
            "species": [],
            "target_species": [],
            "reactions": [],
            "parameter_row_index": None,
            "range": {},
        }
        if mod is not None:
            if mod == link_name:
                entry["module_kind"] = "linking"
                cont_params = param_lookups.get(link_name, {})
                cont_refs = reaction_param_refs.get(link_name, {})
            else:
                entry["module_kind"] = "module"
                cont_params = param_lookups.get(mod, {})
                cont_refs = reaction_param_refs.get(mod, {})
            prow = cont_params.get(base)
            if prow is None and base != combined:
                # direct lookup fallback (e.g. mapping without suffix)
                prow = cont_params.get(combined)
            if prow is None:
                # search every module/linking for a direct match
                for cand_mod, lookup in param_lookups.items():
                    if combined in lookup:
                        prow = lookup[combined]
                        mod = cand_mod
                        entry["module"] = cand_mod
                        entry["module_kind"] = "linking" if cand_mod == link_name else "module"
                        base = combined
                        entry["base_parameter"] = base
                        cont_params = lookup
                        cont_refs = reaction_param_refs.get(cand_mod, {})
                        break
            if prow is not None:
                entry["resolved"] = True
                entry["parameter_row_index"] = prow.get("row_index")
                entry["parameter_line_number"] = prow.get("line_number")
                entry["value"] = prow.get("value", "")
                entry["distribute"] = prow.get("distribute", "")
                entry["raw"] = prow.get("raw", "")
                val = str(prow.get("value", ""))
                entry["time_dependent"] = bool("(t)" in val or "->" in val)
                fns = []
                for fm in re.finditer(r"([A-Za-z_][A-Za-z0-9_!]*)\s*\(", val):
                    fn = fm.group(1)
                    if fn not in ("t",) and fn not in fns:
                        fns.append(fn)
                entry["functions"] = fns
                reactions = []
                species = []
                for row in cont_refs.get(base, []):
                    ref = _reaction_ref(entry["module"], row)
                    reactions.append(ref)
                    sub, prod, mods = _row_species_tokens(row)
                    for sp in sub + prod + mods:
                        if sp not in species:
                            species.append(sp)
                entry["reactions"] = reactions
                entry["species"] = species
                entry["target_species"] = list(species)
            else:
                entry["warning"] = "parameter %r not found in module %r" % (base, entry["module"])
        else:
            # Try direct parameter-name lookup anywhere
            found = None
            for cand_mod, lookup in param_lookups.items():
                if combined in lookup:
                    found = (cand_mod, combined, lookup, reaction_param_refs.get(cand_mod, {}))
                    break
            if found:
                cand_mod, base2, lookup, refs2 = found
                prow = lookup[base2]
                entry.update({
                    "module": cand_mod,
                    "module_kind": "linking" if cand_mod == link_name else "module",
                    "base_parameter": base2,
                    "resolved": True,
                    "parameter_row_index": prow.get("row_index"),
                    "parameter_line_number": prow.get("line_number"),
                    "value": prow.get("value", ""),
                    "distribute": prow.get("distribute", ""),
                    "raw": prow.get("raw", ""),
                })
                val = str(prow.get("value", ""))
                entry["time_dependent"] = bool("(t)" in val or "->" in val)
                fns = []
                for fm in re.finditer(r"([A-Za-z_][A-Za-z0-9_!]*)\s*\(", val):
                    fn = fm.group(1)
                    if fn != "t" and fn not in fns:
                        fns.append(fn)
                entry["functions"] = fns
                reactions = []
                species = []
                for row in refs2.get(base2, []):
                    reactions.append(_reaction_ref(cand_mod, row))
                    sub, prod, mods = _row_species_tokens(row)
                    for sp in sub + prod + mods:
                        if sp not in species:
                            species.append(sp)
                entry["reactions"] = reactions
                entry["species"] = species
                entry["target_species"] = list(species)
            else:
                entry["warning"] = "could not resolve signal parameter %r" % combined
        entries.append(entry)
    return entries, merged


def _build_connections(files, ctx):
    modules_order = ctx["modules_order"]
    mods_map = ctx["mods_map"]
    link_name = ctx["link_name"]
    link_cont = ctx["link_cont"]
    owners = ctx["owners"]
    link_pairs, module_pairs = _linking_pair_maps(files, ctx)

    edges = {}

    def _edge(a, b):
        a, b = sorted([str(a), str(b)])
        key = (a, b)
        if key not in edges:
            edges[key] = {
                "id": "connection:%s--%s" % (a, b),
                "source": a,
                "target": b,
                "modules": [a, b],
                "kind": None,
                "kinds": [],
                "shared_species": [],
                "evidence": [],
                "evidence_count": 0,
                "linking_reaction_count": 0,
                "shared_species_count": 0,
            }
        return edges[key]

    def _add(a, b, kind, evidence_item, species=None):
        e = _edge(a, b)
        if kind not in e["kinds"]:
            e["kinds"].append(kind)
        if species is not None and species not in e["shared_species"]:
            e["shared_species"].append(species)
        e["evidence"].append(evidence_item)

    # shared species across non-linking modules
    for species in sorted(owners):
        mods = sorted(owners.get(species, set()))
        if len(mods) < 2:
            continue
        occ = {}
        for mod in mods:
            cont = mods_map.get(mod) or {}
            refs = []
            for row in cont.get("reactions") or []:
                if species in _row_all_species(row):
                    refs.append(_reaction_ref(mod, row))
            occ[mod] = refs
        item = {
            "type": "shared_species",
            "species": species,
            "modules": mods,
            "reactions": occ,
        }
        for a, b in itertools.combinations(mods, 2):
            _add(a, b, "shared_species", item, species=species)

    # linking reactions connect modules they touch, plus linking <-> touched modules
    for lrow in link_cont.get("reactions") or []:
        sp_set = _row_all_species(lrow)
        species_by_module = defaultdict(set)
        for sp in sp_set:
            for mod in owners.get(sp, set()):
                species_by_module[mod].add(sp)
        touched = sorted(species_by_module.keys())
        overrides = _overrides_for_linking_row(lrow, files, ctx, module_pairs)
        item = _reaction_ref(link_name, lrow, "linking")
        item.update({
            "type": "linking_reaction",
            "linking_module": link_name,
            "touched_modules": touched,
            "species_by_module": {m: sorted(v) for m, v in sorted(species_by_module.items())},
            "overrides": overrides,
        })
        if len(touched) >= 2:
            for a, b in itertools.combinations(touched, 2):
                _add(a, b, "linking_reaction", item)
        for mod in touched:
            _add(link_name, mod, "linking_module", item)

    priority = ["linking_reaction", "shared_species", "linking_module"]
    out = []
    for e in edges.values():
        ordered_kinds = [k for k in priority if k in e["kinds"]]
        ordered_kinds += sorted(k for k in e["kinds"] if k not in ordered_kinds)
        e["kinds"] = ordered_kinds
        e["kind"] = ordered_kinds[0] if ordered_kinds else None
        e["shared_species"] = sorted(e["shared_species"])
        e["evidence_count"] = len(e["evidence"])
        e["linking_reaction_count"] = sum(
            1 for it in e["evidence"] if it.get("type") == "linking_reaction"
        )
        e["shared_species_count"] = len(e["shared_species"])
        out.append(e)
    out.sort(key=lambda e: e["id"])
    return out


def _build_overview(files):
    ctx = _graph_context(files)
    manifest = ctx["manifest"]
    modules_order = ctx["modules_order"]
    mods_map = ctx["mods_map"]
    link_name = ctx["link_name"]
    link_cont = ctx["link_cont"]
    owners = ctx["owners"]
    linking_species = ctx["linking_species"]
    warnings = list(files.get("warnings") or [])
    link_pairs, _module_pairs = _linking_pair_maps(files, ctx)

    mod_entries = []
    for mod in modules_order:
        cont = mods_map.get(mod) or {}
        sp = ctx["module_species"].get(mod, set())
        rows = cont.get("reactions") or []
        params = cont.get("parameters") or []
        laws = cont.get("rate_laws") or []
        shared = sorted(
            s for s in sp
            if len(owners.get(s, set())) > 1 or (s in linking_species and owners.get(s))
        )
        linked_species = sorted(s for s in sp if s in linking_species)
        overrides = []
        for row in rows:
            refs = _overrides_for_module_row(mod, row, files, ctx, link_pairs)
            if refs:
                ov = _reaction_ref(mod, row, "module")
                ov["overridden_by"] = refs
                overrides.append(ov)
        stats = {
            "species": len(sp),
            "reactions": len(rows),
            "parameters": len(params),
            "rate_laws": len(laws),
            "num_species": len(sp),
            "num_reactions": len(rows),
            "num_parameters": len(params),
            "num_rate_laws": len(laws),
            "shared_species": len(shared),
        }
        mod_entries.append({
            "id": mod,
            "name": mod,
            "kind": "module",
            "stats": stats,
            "species_count": len(sp),
            "reaction_count": len(rows),
            "shared_species": shared,
            "linked_species": linked_species,
            "linking_overrides": overrides,
        })

    link_species_sorted = sorted(linking_species)
    exported = sorted(s for s in link_species_sorted if owners.get(s))
    linking_only = sorted(s for s in link_species_sorted if not owners.get(s))
    shared_linking = sorted(
        s for s in link_species_sorted
        if len(owners.get(s, set())) > 1 or (s in link_species_sorted and owners.get(s))
    )
    all_overrides = []
    for lrow in link_cont.get("reactions") or []:
        pair = (str(lrow.get("substrate", "")).strip(),
                str(lrow.get("products", "")).strip())
        refs = []
        for mod in modules_order:
            cont = mods_map.get(mod) or {}
            for mrow in cont.get("reactions") or []:
                if (str(mrow.get("substrate", "")).strip(),
                        str(mrow.get("products", "")).strip()) == pair:
                    refs.append(_reaction_ref(mod, mrow, "module"))
        if refs:
            lr = _reaction_ref(link_name, lrow, "linking")
            lr["overrides"] = refs
            all_overrides.append(lr)
    link_rows = link_cont.get("reactions") or []
    link_params = link_cont.get("parameters") or []
    link_laws = link_cont.get("rate_laws") or []
    link_stats = {
        "species": len(linking_species),
        "reactions": len(link_rows),
        "parameters": len(link_params),
        "rate_laws": len(link_laws),
        "num_species": len(linking_species),
        "num_reactions": len(link_rows),
        "num_parameters": len(link_params),
        "num_rate_laws": len(link_laws),
        "exported_species": len(exported),
        "linking_only_species": len(linking_only),
    }
    link_entry = {
        "id": link_name,
        "name": link_name,
        "kind": "linking",
        "is_linking": True,
        "stats": link_stats,
        "species_count": len(linking_species),
        "reaction_count": len(link_rows),
        "exported_species": exported,
        "linking_only_species": linking_only,
        "shared_species": shared_linking,
        "overrides": all_overrides,
        "num_overrides": len(all_overrides),
    }

    connections = _build_connections(files, ctx)
    input_entries, effective_sp = _resolve_signal_entries(files, ctx)
    callbacks_obj = _callbacks_overview(manifest)
    all_species = set(linking_species)
    for sset in ctx["module_species"].values():
        all_species |= sset
    fate_species = _fate_species_list(all_species, callbacks_obj.get("callbacks"))
    total_reactions = sum(len((mods_map.get(m) or {}).get("reactions") or [])
                          for m in modules_order) + len(link_rows)
    total_parameters = sum(len((mods_map.get(m) or {}).get("parameters") or [])
                           for m in modules_order) + len(link_params)
    total_rate_laws = sum(len((mods_map.get(m) or {}).get("rate_laws") or [])
                          for m in modules_order) + len(link_laws)
    overview = {
        "model": {
            "id": manifest.get("id"),
            "name": manifest.get("name"),
            "predefined": bool(manifest.get("predefined")),
            "modules": modules_order,
            "linking": link_name,
        },
        "modules": mod_entries,
        "linking": link_entry,
        "connections": connections,
        "module_edges": connections,
        "input_entries": input_entries,
        "effective_signal_parameters": effective_sp,
        "fate_species": fate_species,
        "callbacks": callbacks_obj,
        "callbacks_summary": callbacks_obj.get("summary", []),
        "stats": {
            "modules": len(modules_order),
            "species": len(all_species),
            "reactions": total_reactions,
            "parameters": total_parameters,
            "rate_laws": total_rate_laws,
            "connections": len(connections),
        },
        "warnings": warnings,
    }
    return overview, ctx


def _build_module_graph(files, module_name, ctx=None):
    if ctx is None:
        ctx = _graph_context(files)
    mods_map = ctx["mods_map"]
    link_name = ctx["link_name"]
    link_cont = ctx["link_cont"]
    if module_name in mods_map:
        mod = module_name
        kind = "module"
        cont = mods_map[module_name]
    elif module_name in ("linking", link_name):
        mod = link_name
        kind = "linking"
        cont = link_cont
    else:
        # forgiving case-insensitive lookup
        found = None
        for k in mods_map:
            if k.lower() == str(module_name).lower():
                found = k
                break
        if found is not None:
            mod = found
            kind = "module"
            cont = mods_map[found]
        elif str(module_name).lower() in ("linking", link_name.lower()):
            mod = link_name
            kind = "linking"
            cont = link_cont
        else:
            raise KeyError(
                "unknown module %r (available: %s)" %
                (module_name, ", ".join(list(mods_map.keys()) + [link_name, "linking"]))
            )
    owners = ctx["owners"]
    linking_species = ctx["linking_species"]
    law_map = ctx["law_map"]
    local_params = _parameter_lookup(cont)
    local_laws = _rate_law_lookup(cont)
    local_param_names = set(local_params.keys())
    link_pairs, module_pairs = _linking_pair_maps(files, ctx)

    reaction_nodes = []
    edges = []
    species_roles = defaultdict(lambda: {"substrate": [], "product": [], "modifier": []})
    modifier_role_counts = {"activator": 0, "inhibitor": 0, "modifier": 0}

    all_species = _species_from_rows(cont.get("reactions") or [])
    for sp in all_species:
        species_roles[sp]  # ensure entry

    for i, row in enumerate(cont.get("reactions") or []):
        ri = row.get("row_index", i)
        rid = "reaction:%s:%s" % (mod, ri)
        sub_tokens = _split_tokens(row.get("substrate", ""))
        prod_tokens = _split_tokens(row.get("products", ""))
        mod_raw_tokens = _split_tokens(row.get("modifiers", ""), respect_parens=True)
        param_tokens = _split_tokens(row.get("parameters", ""))
        law_name = str(row.get("kinetic_law", "")).strip()
        law_entry = law_map.get(law_name)
        law_def = law_entry.get("definition", "") if law_entry else ""
        law_src = law_entry.get("source_module") if law_entry else None

        modifier_roles = []
        mod_names = []
        for mi, mtok in enumerate(mod_raw_tokens):
            base, delay = _modifier_base_info(mtok)
            role_info = _infer_modifier_role(law_name, law_def, mi, len(mod_raw_tokens))
            mrole = role_info.get("role", "modifier")
            if mrole not in modifier_role_counts:
                mrole = "modifier"
            modifier_role_counts[mrole] += 1
            mr = {
                "modifier": base,
                "species": base,
                "token": mtok,
                "role": mrole,
                "placeholder": "[Mod%d]" % (mi + 1),
                "index": mi,
                "role_basis": role_info.get("basis"),
            }
            if delay is not None:
                mr["delay"] = delay
            modifier_roles.append(mr)
            mod_names.append(base)
            if base in species_roles:
                species_roles[base]["modifier"].append(rid)
        missing_params = [t for t in param_tokens if t not in local_param_names]

        pair = (str(row.get("substrate", "")).strip(),
                str(row.get("products", "")).strip())
        if kind == "linking":
            overrides = []
            for mmod in ctx["modules_order"]:
                for mrow in module_pairs.get(mmod, {}).get(pair, []):
                    overrides.append(_reaction_ref(mmod, mrow, "module"))
            node = {
                "id": rid,
                "type": "reaction",
                "kind": "reaction",
                "module": mod,
                "reaction_id": "%s:%s" % (mod, ri),
                "row_index": ri,
                "line_number": row.get("line_number"),
                "substrate": str(row.get("substrate", "")),
                "products": str(row.get("products", "")),
                "kinetic_law": law_name,
                "modifiers": str(row.get("modifiers", "")),
                "parameters": str(row.get("parameters", "")),
                "substrate_tokens": sub_tokens,
                "product_tokens": prod_tokens,
                "modifier_tokens": mod_raw_tokens,
                "modifiers_list": mod_names,
                "modifier_roles": modifier_roles,
                "parameter_tokens": param_tokens,
                "missing_parameter_tokens": missing_params,
                "law_definition": law_def,
                "law_source_module": law_src,
                "law_found": bool(law_entry),
                "raw": row.get("raw", ""),
                "is_override": bool(overrides),
                "overrides": overrides,
            }
        else:
            overrides_by = _overrides_for_module_row(mod, row, files, ctx, link_pairs)
            node = {
                "id": rid,
                "type": "reaction",
                "kind": "reaction",
                "module": mod,
                "reaction_id": "%s:%s" % (mod, ri),
                "row_index": ri,
                "line_number": row.get("line_number"),
                "substrate": str(row.get("substrate", "")),
                "products": str(row.get("products", "")),
                "kinetic_law": law_name,
                "modifiers": str(row.get("modifiers", "")),
                "parameters": str(row.get("parameters", "")),
                "substrate_tokens": sub_tokens,
                "product_tokens": prod_tokens,
                "modifier_tokens": mod_raw_tokens,
                "modifiers_list": mod_names,
                "modifier_roles": modifier_roles,
                "parameter_tokens": param_tokens,
                "missing_parameter_tokens": missing_params,
                "law_definition": law_def,
                "law_source_module": law_src,
                "law_found": bool(law_entry),
                "raw": row.get("raw", ""),
                "overridden": bool(overrides_by),
                "overridden_by_linking": overrides_by,
            }
        reaction_nodes.append(node)

        for si, tok in enumerate(sub_tokens):
            sid = "species:%s:%s" % (mod, tok)
            eid = "edge:consume:%s:%s:%d" % (mod, ri, si)
            edges.append({
                "id": eid,
                "source": sid,
                "target": rid,
                "type": "consumption",
                "role": "substrate",
                "module": mod,
                "row_index": ri,
                "species": tok,
                "reaction_id": rid,
            })
            species_roles[tok]["substrate"].append(rid)
        for pi, tok in enumerate(prod_tokens):
            sid = "species:%s:%s" % (mod, tok)
            eid = "edge:produce:%s:%s:%d" % (mod, ri, pi)
            edges.append({
                "id": eid,
                "source": rid,
                "target": sid,
                "type": "production",
                "role": "product",
                "module": mod,
                "row_index": ri,
                "species": tok,
                "reaction_id": rid,
            })
            species_roles[tok]["product"].append(rid)
        for mi, mr in enumerate(modifier_roles):
            base = mr["species"]
            sid = "species:%s:%s" % (mod, base)
            eid = "edge:modulate:%s:%s:%d" % (mod, ri, mi)
            edges.append({
                "id": eid,
                "source": sid,
                "target": rid,
                "type": "modulation",
                "role": mr["role"],
                "modifier_role": mr["role"],
                "role_basis": mr.get("role_basis"),
                "placeholder": mr["placeholder"],
                "module": mod,
                "row_index": ri,
                "species": base,
                "modifier_token": mr["token"],
                "reaction_id": rid,
            })
            species_roles[base]["modifier"].append(rid)

    callbacks_obj = _callbacks_overview(ctx["manifest"])
    fate_set = set(_fate_species_list(
        set(linking_species) | set().union(*ctx["module_species"].values()) if ctx["module_species"] else set(linking_species),
        callbacks_obj.get("callbacks"),
    ))
    species_nodes = []
    for sp in sorted(species_roles.keys()):
        meta = _species_info(sp, owners, linking_species, link_name)
        roles = []
        if species_roles[sp]["substrate"]:
            roles.append("substrate")
        if species_roles[sp]["product"]:
            roles.append("product")
        if species_roles[sp]["modifier"]:
            roles.append("modifier")
        node = {
            "id": "species:%s:%s" % (mod, sp),
            "type": "species",
            "kind": "species",
            "name": sp,
            "label": sp,
            "module": mod,
            "shared": meta["shared"],
            "shared_modules": meta["shared_modules"],
            "modules": meta["modules"],
            "in_linking": meta["in_linking"],
            "exported": meta["exported"],
            "linking_only": meta["linking_only"],
            "is_fate": sp in fate_set,
            "substrate_of": species_roles[sp]["substrate"],
            "product_of": species_roles[sp]["product"],
            "modifier_of": species_roles[sp]["modifier"],
            "roles": roles,
        }
        species_nodes.append(node)

    if kind == "linking":
        exported_species = sorted(sp for sp in all_species if owners.get(sp))
        linking_only_species = sorted(sp for sp in all_species if not owners.get(sp))
        all_overrides = []
        for lrow in cont.get("reactions") or []:
            pair = (str(lrow.get("substrate", "")).strip(),
                    str(lrow.get("products", "")).strip())
            refs = []
            for mmod in ctx["modules_order"]:
                for mrow in module_pairs.get(mmod, {}).get(pair, []):
                    refs.append(_reaction_ref(mmod, mrow, "module"))
            if refs:
                lr = _reaction_ref(mod, lrow, "linking")
                lr["overrides"] = refs
                all_overrides.append(lr)
        linking_info = {
            "name": link_name,
            "is_linking": True,
            "exported_species": exported_species,
            "linking_only_species": linking_only_species,
            "shared_species": sorted(
                sp for sp in all_species
                if len(owners.get(sp, set())) > 1 or owners.get(sp)
            ),
            "overrides": all_overrides,
            "num_overrides": len(all_overrides),
        }
        shared_top = sorted(sp for sp in all_species if _species_info(sp, owners, linking_species, link_name)["shared"])
        exported_top = exported_species
    else:
        mod_overrides = []
        for mrow in cont.get("reactions") or []:
            refs = _overrides_for_module_row(mod, mrow, files, ctx, link_pairs)
            if refs:
                lr = _reaction_ref(mod, mrow, "module")
                lr["overridden_by"] = refs
                mod_overrides.append(lr)
        linking_info = {
            "name": link_name,
            "is_linking": False,
            "linking_overrides": mod_overrides,
            "num_overrides": len(mod_overrides),
        }
        shared_top = sorted(
            sp for sp in all_species
            if _species_info(sp, owners, linking_species, link_name)["shared"]
        )
        exported_top = sorted(sp for sp in all_species if sp in linking_species)

    nodes = list(species_nodes) + list(reaction_nodes)
    edge_counts = {"consumption": 0, "production": 0, "modulation": 0}
    for e in edges:
        t = e.get("type")
        if t in edge_counts:
            edge_counts[t] += 1
    graph = {
        "model": {
            "id": ctx["manifest"].get("id"),
            "name": ctx["manifest"].get("name"),
            "predefined": bool(ctx["manifest"].get("predefined")),
            "linking": link_name,
        },
        "module": {
            "id": mod,
            "name": mod,
            "kind": kind,
            "is_linking": kind == "linking",
            "linking_name": link_name,
        },
        "module_id": mod,
        "module_name": mod,
        "kind": kind,
        "stats": {
            "species": len(species_nodes),
            "reactions": len(reaction_nodes),
            "nodes": len(nodes),
            "edges": len(edges),
            "parameters": len(local_params),
            "rate_laws": len(local_laws),
            "edges_by_type": edge_counts,
            "modifier_roles": modifier_role_counts,
        },
        "nodes": nodes,
        "species": species_nodes,
        "reactions": reaction_nodes,
        "edges": edges,
        "parameters": local_params,
        "rate_laws": local_laws,
        "parameter_rows": copy.deepcopy(cont.get("parameters") or []),
        "rate_law_rows": copy.deepcopy(cont.get("rate_laws") or []),
        "shared_species": shared_top,
        "exported_species": exported_top,
        "linking": linking_info,
        "callbacks": callbacks_obj,
        "warnings": list(files.get("warnings") or []),
    }
    return graph


# --------------------------------------------------------------------------- public graph API

def build_model_graph(model_manifest, base_dir=None, include_module_graphs=False):
    """Build model overview graph (and optional detailed module graphs)."""
    files = load_model_files(model_manifest, base_dir=base_dir)
    return build_model_graph_from_files(files, include_module_graphs=include_module_graphs)


def build_model_graph_from_files(files, include_module_graphs=False):
    overview, ctx = _build_overview(files)
    out = {
        "model": overview["model"],
        "overview": overview,
    }
    if include_module_graphs:
        graphs = {}
        for mod in ctx["modules_order"]:
            graphs[mod] = _build_module_graph(files, mod, ctx)
        graphs[ctx["link_name"]] = _build_module_graph(files, ctx["link_name"], ctx)
        out["module_graphs"] = graphs
    return out


def build_module_graph(model_manifest, module_name, base_dir=None):
    """Build a detailed SBGN-like graph for one module (or the linking module)."""
    files = load_model_files(model_manifest, base_dir=base_dir)
    return build_module_graph_from_files(files, module_name)


def build_module_graph_from_files(files, module_name):
    return _build_module_graph(files, module_name, ctx=_graph_context(files))


if __name__ == "__main__":  # lightweight CLI: python3 model_graph.py [model_id]
    import sys
    model_id = sys.argv[1] if len(sys.argv) > 1 else PREDEFINED_MODEL_ID
    graph = build_model_graph(model_id)
    print(json.dumps(graph["overview"]["stats"], indent=2))
