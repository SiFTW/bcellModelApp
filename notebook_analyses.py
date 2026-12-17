"""Detect predefined analyses (plots) from imported Julia/Jupyter notebooks.

This module is intentionally self-contained and uses only the Python standard
library.  It inspects active (non-commented) code cells, detects common
multiscale-model plotting patterns, maps human-readable species labels to likely
model species symbols, and generates standalone Julia notebook/script code that
recreates those analyses from an exported result directory
(``series.csv`` / ``events.csv``).

Public API
----------
detect_sheet_analyses(notebook_content_or_dict) -> list[dict]
analysis_required_species(specs) -> list[str]
generate_julia_analysis_code(specs, result_dir, title=...) -> str
generate_julia_analysis_notebook_code(specs, result_dir, title=...) -> list[str]
build_analysis_notebook(slug, specs, result_dir=None, title=None) -> dict
"""

from __future__ import annotations

import hashlib
import json
import os
import re

# ---------------------------------------------------------------------------
# Comment stripping (self-contained; mirrors server.py's comment stripper)
# ---------------------------------------------------------------------------


def _julia_strip_comments(src):
    """Remove # line comments and #= ... =# blocks while preserving strings/newlines."""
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
        if ch == "'":
            m = re.match(r"'(?:\\.|[^'\\])'", src[i:])
            if m:
                out.append(m.group(0))
                i += len(m.group(0))
                continue
            out.append(ch)
            i += 1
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
    """Blank out characters inside string/char literals, preserving newlines and length."""
    out = []
    i = 0
    n = len(src)
    in_triple = False
    in_double = False
    while i < n:
        ch = src[i]
        if in_triple:
            if src.startswith('"""', i):
                out.append("   ")
                i += 3
                in_triple = False
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                if src[i + 1] == "\n":
                    out.append(" \n")
                else:
                    out.append("  ")
                i += 2
                continue
            if ch == '"':
                out.append(" ")
                i += 1
                in_double = False
            elif ch == "\n":
                out.append("\n")
                i += 1
                in_double = False
            else:
                out.append(" ")
                i += 1
            continue
        if src.startswith('"""', i):
            out.append("   ")
            i += 3
            in_triple = True
            continue
        if ch == '"':
            out.append(" ")
            i += 1
            in_double = True
            continue
        if ch == "'":
            m = re.match(r"'(?:\\.|[^'\\])'", src[i:])
            if m:
                out.append(" " * len(m.group(0)))
                i += len(m.group(0))
                continue
            out.append(ch)
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


# ---------------------------------------------------------------------------
# Species label mapping
# ---------------------------------------------------------------------------

_KNOWN_MODEL_SPECIES = [
    "RelAnp50n", "cRelnp50n", "RelBnp52n", "RelA", "RelB", "cRel", "p50", "p52",
    "IKK_on", "IKK_off", "NIK", "CPARP", "PARP", "CpBM", "BclxL", "Bcl2", "Mcl1",
    "cMyc", "Myc", "TNFRM", "pMLKL", "MLKL", "A20", "IkBa", "IkBb", "IkBe", "IkBd",
    "cRelp50IkBa", "cRelp50IkBb", "cRelp50IkBe", "cRelp50IkBd",
    "Cdh1", "E2F_Rb", "pE2F_Rb", "Rb", "fateSwitch", "r31switch", "Mass", "GM",
    "NFkB", "TNF", "TLR4", "CD14", "MYD88", "IRF3", "IRF4", "AID", "Blimp1",
    "Pax5", "Bcl6",
]

_KNOWN_NORM_TO_CANON = {}
for _sp in _KNOWN_MODEL_SPECIES:
    _KNOWN_NORM_TO_CANON[re.sub(r"[^a-z0-9]+", "", _sp.lower())] = _sp

# Human-readable labels / aliases -> likely model species symbol.
_ALIAS_NORM = {
    "relap50": "RelAnp50n",
    "relap50n": "RelAnp50n",
    "relanp50": "RelAnp50n",
    "relanp50n": "RelAnp50n",
    "relap50nuclear": "RelAnp50n",
    "relap50nfkb": "RelAnp50n",
    "crelp50": "cRelnp50n",
    "crelp50n": "cRelnp50n",
    "crelnp50": "cRelnp50n",
    "crelnp50n": "cRelnp50n",
    "relbp52": "RelBnp52n",
    "relbp52n": "RelBnp52n",
    "relbnp52": "RelBnp52n",
    "relbnp52n": "RelBnp52n",
    "rela": "RelA",
    "relb": "RelB",
    "bclxl": "BclxL",
    "bclx1": "BclxL",
    "bcl2": "Bcl2",
    "mcl1": "Mcl1",
    "cmyc": "cMyc",
    "myc": "cMyc",
    "tnfrm": "TNFRM",
    "tnfreceptormembrane": "TNFRM",
    "ikkon": "IKK_on",
    "ikkoff": "IKK_off",
    "cparp": "CPARP",
    "parp": "PARP",
    "cpbm": "CpBM",
    "nik": "NIK",
    "crel": "cRel",
    "pmlkl": "pMLKL",
    "mlkl": "MLKL",
    "a20": "A20",
    "ikba": "IkBa",
    "ikbb": "IkBb",
    "ikbe": "IkBe",
    "ikbd": "IkBd",
}


def _norm_label(label):
    return re.sub(r"[^a-z0-9]+", "", str(label or "").lower())


def _canonical_species(label):
    """Return (likely_model_symbol, original_display_name) for a label."""
    if label is None:
        return None, None
    raw = str(label).strip()
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        raw = raw[1:-1]
    if raw.startswith(":"):
        raw = raw[1:]
    raw = raw.strip()
    if not raw:
        return None, None
    norm = _norm_label(raw)
    if norm in _ALIAS_NORM:
        return _ALIAS_NORM[norm], raw
    if norm in _KNOWN_NORM_TO_CANON:
        return _KNOWN_NORM_TO_CANON[norm], raw
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", raw):
        return raw, raw
    compact = re.sub(r"[^A-Za-z0-9_]+", "", raw)
    if compact:
        cn = _norm_label(compact)
        if cn in _ALIAS_NORM:
            return _ALIAS_NORM[cn], raw
        if cn in _KNOWN_NORM_TO_CANON:
            return _KNOWN_NORM_TO_CANON[cn], raw
    return (compact or raw), raw


def _lookup_known_species(label, discovered_species=None, allow_fallback=False):
    raw = str(label or "").strip()
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        raw = raw[1:-1]
    if raw.startswith(":"):
        raw = raw[1:]
    raw = raw.strip()
    if not raw:
        return None
    norm = _norm_label(raw)
    if norm in _ALIAS_NORM:
        return _ALIAS_NORM[norm]
    if norm in _KNOWN_NORM_TO_CANON:
        return _KNOWN_NORM_TO_CANON[norm]
    if discovered_species:
        for sp in discovered_species:
            if _norm_label(sp) == norm:
                return sp
    if allow_fallback:
        return _canonical_species(raw)[0]
    return None


# ---------------------------------------------------------------------------
# Literal / expression parsing helpers
# ---------------------------------------------------------------------------


def _split_top_level(text, sep_re=r","):
    """Split text on a single-character separator outside quotes/brackets."""
    parts = []
    start = 0
    depth = 0
    i = 0
    n = len(text)
    in_double = False
    in_triple = False
    while i < n:
        ch = text[i]
        if in_triple:
            if text.startswith('"""', i):
                in_triple = False
                i += 3
                continue
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if text.startswith('"""', i):
            in_triple = True
            i += 3
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if ch == "'":
            m = re.match(r"'(?:\\.|[^'\\])'", text[i:])
            if m:
                i += len(m.group(0))
                continue
        if sep_re == "," and ch == "," and depth == 0:
            parts.append(text[start:i].strip())
            start = i + 1
            i += 1
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        i += 1
    tail = text[start:].strip()
    if tail or parts:
        parts.append(tail)
    return parts


def _parse_quoted_string(s):
    """Parse a complete Julia double-quoted string literal; return None if not one."""
    s = s.strip()
    if len(s) < 2 or not s.startswith('"'):
        return None
    if s.startswith('"""'):
        if not s.endswith('"""') or len(s) < 6:
            return None
        return s[3:-3]
    i = 1
    n = len(s)
    chars = []
    esc_map = {"n": "\n", "r": "\r", "t": "\t", "\\": "\\", '"': '"', "$": "$", "'": "'"}
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            nxt = s[i + 1]
            chars.append(esc_map.get(nxt, nxt))
            i += 2
            continue
        if ch == '"':
            if s[i + 1:].strip():
                return None
            return "".join(chars)
        chars.append(ch)
        i += 1
    return None


def _parse_scalar_label(s):
    s = s.strip()
    if not s:
        return None
    val = _parse_quoted_string(s)
    if val is not None:
        return val
    if re.match(r"^:[A-Za-z_][A-Za-z0-9_!]*$", s):
        return s[1:]
    return None


def _parse_species_literal(expr):
    """Parse a string/symbol or array of strings/symbols; return list or None."""
    if expr is None:
        return None
    s = str(expr).strip()
    while s.endswith(";"):
        s = s[:-1].strip()
    if not s:
        return None
    if s.startswith("vcat(") and s.endswith(")"):
        s = s[5:-1].strip()
    if s.startswith("["):
        # find matching final bracket
        if not s.endswith("]"):
            return None
        inner = s[1:-1].strip()
        if not inner:
            return []
        vals = []
        for part in _split_top_level(inner, ","):
            part = part.strip()
            if not part:
                continue
            v = _parse_scalar_label(part)
            if v is None:
                return None
            vals.append(v)
        return vals
    v = _parse_scalar_label(s)
    if v is not None:
        return [v]
    return None


def _split_args(argstr):
    if not argstr or not argstr.strip():
        return []
    parts = _split_top_level(argstr, ",")
    # drop empty trailing component from trailing comma
    if parts and parts[-1] == "":
        parts = parts[:-1]
    return parts


def _extract_paren_args(text, open_idx):
    """Given index of '(' in text, return (argstr, close_idx) respecting strings."""
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "(":
        return "", None
    i = open_idx
    n = len(text)
    depth = 0
    in_double = False
    in_triple = False
    while i < n:
        ch = text[i]
        if in_triple:
            if text.startswith('"""', i):
                in_triple = False
                i += 3
                continue
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if text.startswith('"""', i):
            in_triple = True
            i += 3
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if ch == "'":
            m = re.match(r"'(?:\\.|[^'\\])'", text[i:])
            if m:
                i += len(m.group(0))
                continue
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1:i], i
        i += 1
    return text[open_idx + 1:], None


def _parse_number_list(expr):
    if not expr:
        return None
    s = str(expr).strip()
    if s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        if not inner:
            return None
        vals = []
        for p in _split_top_level(inner, ","):
            p = p.strip()
            if not p:
                continue
            try:
                if re.match(r"^[+-]?\d+$", p):
                    vals.append(int(p))
                else:
                    vals.append(float(p))
            except Exception:
                return None
        return vals
    return None


# ---------------------------------------------------------------------------
# Julia block / function scanning
# ---------------------------------------------------------------------------

_BLOCK_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])(function|if|for|while|try|begin|let|quote|macro|struct|module|do|end)(?![A-Za-z0-9_])"
)
_FUNC_HEADER_RE = re.compile(r"^\s*function\s+([A-Za-z_][A-Za-z0-9_!]*)\s*\(([^)]*)\)")
_FOR_HEADER_RE = re.compile(r"^\s*for\s+(.+?)\s+in\s+(.+?)\s*$")
_CALL_RE = re.compile(r"(?<![A-Za-z0-9_!])([A-Za-z_][A-Za-z0-9_!]*)\s*\(")
_ASSIGN_RE = re.compile(
    r"^\s*(?:(?:global|local|const)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.*)$"
)


def _iter_block_tokens(masked_line):
    """Yield (token, start, end); ignore `end` used as an array index inside [... ]."""
    depth = 0
    pos = 0
    tokens = []
    for m in _BLOCK_TOKEN_RE.finditer(masked_line):
        for ch in masked_line[pos:m.start()]:
            if ch == "[":
                depth += 1
            elif ch == "]":
                depth = max(0, depth - 1)
        pos = m.end()
        tok = m.group(1)
        if tok == "end" and depth > 0:
            continue
        tokens.append((tok, m.start(), m.end()))
    return tokens


def _parse_for_header(line):
    m = _FOR_HEADER_RE.match(line.strip())
    if not m:
        return None, None
    var = m.group(1).strip()
    expr = m.group(2).strip().rstrip(";").strip()
    return var, expr


def _scan_cell_lines(cell_index, clean):
    """Return (line_metas, function_defs) for comment-stripped cell text."""
    lines = clean.split("\n")
    masked_text = _mask_julia_strings(clean)
    masked_lines = masked_text.split("\n")
    stack = []
    metas = []
    func_defs = []
    for li, line in enumerate(lines):
        masked = masked_lines[li] if li < len(masked_lines) else ""
        inside_func = any(e[0] == "function" for e in stack)
        active_func = None
        for e in reversed(stack):
            if e[0] == "function":
                active_func = e[1]
                break
        active_loops = [(e[1], e[2], e[3]) for e in stack if e[0] == "loop"]
        fh = _FUNC_HEADER_RE.match(line) if not inside_func else None
        metas.append({
            "line_no": li + 1,
            "text": line,
            "masked": masked,
            "inside_function": bool(inside_func or fh),
            "is_function_header": bool(fh),
            "function_name": fh.group(1) if fh else active_func,
            "function_args": fh.group(2).strip() if fh else "",
            "active_loops": active_loops,
        })
        if fh and not inside_func:
            func_defs.append({
                "name": fh.group(1),
                "args": fh.group(2).strip(),
                "cell": cell_index,
                "line": li + 1,
                "snippet": line.strip(),
            })
        for tok, _, _ in _iter_block_tokens(masked):
            if tok == "function":
                fname = fh.group(1) if fh else "?"
                fargs = fh.group(2).strip() if fh else ""
                stack.append(["function", fname, fargs, li + 1])
            elif tok == "for":
                var, expr = _parse_for_header(line)
                stack.append(["loop", var or "?", expr or "", li + 1])
            elif tok == "end":
                if stack:
                    stack.pop()
            else:
                stack.append(["block", tok, None, li + 1])
    return metas, func_defs


def _find_interesting_calls(clean, masked):
    """Extract plot helper calls from a cell using balanced parentheses."""
    found = []
    for m in _CALL_RE.finditer(masked):
        name = clean[m.start(1):m.end(1)]
        lname = name.lower()
        kind = _classify_call_name(name)
        if kind is None:
            continue
        open_idx = masked.find("(", m.end(1))
        if open_idx < 0:
            continue
        argstr, close_idx = _extract_paren_args(clean, open_idx)
        start_line = clean.count("\n", 0, m.start(1))
        end_line = clean.count("\n", 0, close_idx if close_idx is not None else open_idx)
        raw_end = (close_idx + 1) if close_idx is not None else len(clean)
        raw = clean[m.start(1):raw_end]
        found.append({
            "name": name,
            "kind": kind,
            "argstr": argstr,
            "args": _split_args(argstr),
            "start_line": start_line,
            "end_line": end_line,
            "raw": raw,
            "compact": re.sub(r"\s+", " ", raw).strip(),
        })
    return found


def _classify_call_name(name):
    l = name.lower().strip()
    if l in ("plot", "plot!"):
        return "generic_plot"
    if l == "plotcellsandmean":
        return "species"
    if l.startswith("plot") and "species" in l:
        return "species"
    if l.startswith("plot") and "cell" in l and ("num" in l or "count" in l):
        return "cell_counts"
    if "lineage" in l and (l.startswith("plot") or l.startswith("compare")):
        return "lineage"
    return None


# ---------------------------------------------------------------------------
# Main detection
# ---------------------------------------------------------------------------


def _notebook_code_cells(notebook_content):
    if isinstance(notebook_content, (bytes, bytearray)):
        try:
            notebook_content = notebook_content.decode("utf-8", errors="replace")
        except Exception:
            return []
    if isinstance(notebook_content, str):
        if not notebook_content.strip():
            return []
        try:
            notebook_content = json.loads(notebook_content)
        except Exception:
            return []
    cells = None
    if isinstance(notebook_content, dict):
        cells = notebook_content.get("cells")
    elif isinstance(notebook_content, list):
        cells = notebook_content
    if not isinstance(cells, list):
        return []
    out = []
    for idx, cell in enumerate(cells):
        if not isinstance(cell, dict):
            continue
        if str(cell.get("cell_type", "")).lower() != "code":
            continue
        src = cell.get("source", cell.get("input", ""))
        if isinstance(src, list):
            try:
                src = "".join(str(x) for x in src)
            except Exception:
                continue
        elif not isinstance(src, str):
            continue
        if src.strip():
            out.append((idx, src))
    return out


def _clip(s, n=360):
    s = str(s or "").strip()
    return s if len(s) <= n else s[: n - 3] + "..."


def _source_label(cell_index, evidence):
    return "cell %d: %s" % (cell_index, _clip(evidence, 240))


def _merge_hints(dst, src):
    if not isinstance(dst, dict):
        dst = {}
    for k, v in (src or {}).items():
        if v is None or v == "":
            continue
        if k not in dst or dst[k] in (None, "", []):
            dst[k] = v
    return dst


def _state_hints_snapshot(state_hints, loops):
    hints = {}
    for k in ("maxTime", "maxTimeTC", "maxGens", "numCells", "linLog",
              "yAxisPoints", "xAxisPoints", "saveplot", "conditionToPlot"):
        if k in state_hints:
            hints[k] = state_hints[k]
    if "conditions" in state_hints:
        cond_rhs = str(state_hints["conditions"])
        if len(cond_rhs) <= 300:
            hints["conditions"] = cond_rhs
    for var, expr, _hline in loops:
        lv = str(var).lower()
        if "founder" in lv:
            hints.setdefault("founder_filter", expr)
            hints["founder_loop"] = "for %s in %s" % (var, expr)
        elif "species" in lv:
            hints.setdefault("species_loop", "for %s in %s" % (var, expr))
        elif "cond" in lv:
            hints["condition_loop"] = "for %s in %s" % (var, expr)
            hints["condition_expr"] = expr
            if re.search(r"\[[^\]]*:[^\]]*\]", expr):
                hints["condition_filter"] = expr
    return hints


def _condition_from_arg(arg, env, env_meta, loops):
    """Return (literal_condition_or_None, extra_hints)."""
    s = str(arg or "").strip()
    extra = {}
    lits = _parse_species_literal(s)
    if lits:
        return lits[0], extra
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", s):
        if s in env and env[s]:
            return env[s][0], extra
        for var, expr, _line in reversed(loops):
            if var == s:
                extra["condition_expr"] = expr
                if re.search(r"\[[^\]]*:[^\]]*\]", expr):
                    extra["condition_filter"] = expr
                extra["condition_loop"] = "for %s in %s" % (var, expr)
                return None, extra
    if s and ("conditions" in s or "[" in s):
        extra["condition_expr"] = s
        if re.search(r"\[[^\]]*:[^\]]*\]", s):
            extra["condition_filter"] = s
    return None, extra


def _discover_species_refs(expr, env, discovered_species):
    """Find known model species referenced by a plot(...) call expression."""
    refs = []
    display = {}

    def add(sym, disp=None):
        if not sym:
            return
        if sym not in refs:
            refs.append(sym)
        if disp and sym not in display:
            display[sym] = disp

    # string literals in args/expression
    for m in re.finditer(r'"((?:[^"\\]|\\.)*)"', expr):
        label = m.group(1)
        sym = _lookup_known_species(label, discovered_species, allow_fallback=False)
        if sym:
            add(sym, label)
    masked = re.sub(r'"(?:[^"\\]|\\.)*"', " ", expr)
    for m in re.finditer(r"(?<![A-Za-z0-9_!])([A-Za-z_][A-Za-z0-9_!]*)(?![A-Za-z0-9_!])", masked):
        tok = m.group(1)
        if tok in ("plot", "plot!", "true", "false", "nothing", "missing", "end",
                   "begin", "if", "else", "elseif", "for", "in", "let", "do"):
            continue
        base = tok
        for pref in ("mean_", "sd_"):
            if base.startswith(pref):
                base = base[len(pref):]
                break
        sym = _lookup_known_species(base, discovered_species, allow_fallback=False)
        if sym:
            add(sym, base)
            continue
        if tok in env and "species" in tok.lower() and isinstance(env[tok], list):
            for lbl in env[tok]:
                s2, disp = _canonical_species(lbl)
                if s2:
                    add(s2, disp)
    return refs, display


def detect_sheet_analyses(notebook_content):
    """Detect predefined plot analyses from a Julia/Jupyter notebook.

    Accepts raw notebook JSON text, a parsed notebook dict, or a list of cells.
    Returns a JSON-serialisable list of analysis spec dicts.  Never raises on
    empty/invalid input (returns [] for malformed notebooks).
    """
    try:
        cells = _notebook_code_cells(notebook_content)
    except Exception:
        return []
    if not cells:
        return []

    specs = []
    species_specs = {}       # species -> spec dict
    cell_count_specs = {}    # scope -> spec dict
    custom_specs = []
    custom_seen = set()
    lineage_events = []      # call evidence dicts
    lineage_defs = []        # function def dicts

    env = {}                 # variable -> list[str]
    env_meta = {}            # variable -> assignment meta
    state_hints = {}         # latest top-level hint assignments
    discovered_species = set()

    hint_keys = {
        "linLog", "yAxisPoints", "xAxisPoints", "maxTime", "maxTimeTC",
        "maxGens", "numCells", "saveplot", "conditionToPlot", "conditions",
    }

    for cell_index, raw_src in cells:
        clean = _julia_strip_comments(raw_src)
        if not clean.strip():
            continue
        metas, func_defs = _scan_cell_lines(cell_index, clean)
        for fd in func_defs:
            lname = fd["name"].lower()
            if "lineage" in lname and (lname.startswith("plot") or lname.startswith("compare")):
                lineage_defs.append(fd)
        calls = _find_interesting_calls(clean, _mask_julia_strings(clean))
        calls_by_line = {}
        for call in calls:
            calls_by_line.setdefault(call["start_line"], []).append(call)

        for li, meta in enumerate(metas):
            line = meta["text"]
            line_no = meta["line_no"]
            loops = meta["active_loops"]

            # ----- active assignments -------------------------------------
            if not meta["inside_function"] and not meta["is_function_header"]:
                stripped = line.strip()
                if stripped and not stripped.startswith(("for ", "if ", "elseif ", "while ", "function ")):
                    am = _ASSIGN_RE.match(line)
                    if am:
                        var = am.group(1)
                        rhs_raw = am.group(2).strip()
                        # ignore compound/for-like assignments weirdness
                        rhs_clean = rhs_raw.strip()
                        while rhs_clean.endswith(";"):
                            rhs_clean = rhs_clean[:-1].strip()
                        if var in hint_keys and rhs_clean:
                            state_hints[var] = re.sub(r"\s+", " ", rhs_clean).strip()
                        val = None
                        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", rhs_clean) and rhs_clean in env:
                            val = list(env[rhs_clean])
                        else:
                            val = _parse_species_literal(rhs_clean)
                        if val is not None:
                            txt = _parse_quoted_string(rhs_clean)
                            if txt is not None:
                                val = [txt]
                            env[var] = val
                            env_meta[var] = {
                                "cell": cell_index,
                                "line": line_no,
                                "snippet": line.strip(),
                            }
                            if "species" in var.lower():
                                for lbl in val:
                                    sp, _disp = _canonical_species(lbl)
                                    if sp:
                                        discovered_species.add(sp)

            # ----- detected calls on this line ----------------------------
            for call in calls_by_line.get(li, []):
                if meta["inside_function"] or meta["is_function_header"]:
                    continue
                kind = call["kind"]
                name = call["name"]
                lname = name.lower()
                args = call["args"]
                evidence = _clip(meta["text"].strip() or call["compact"], 300)
                line_hints = _state_hints_snapshot(state_hints, loops)

                if kind == "species":
                    if not args:
                        continue
                    first = args[0].strip()
                    labels = None
                    assign_meta = None
                    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", first):
                        if first in env:
                            labels = list(env[first])
                            assign_meta = env_meta.get(first)
                    if labels is None:
                        labels = _parse_species_literal(first)
                    if not labels:
                        continue
                    cond_val = None
                    cond_extra = {}
                    if len(args) >= 2:
                        cond_val, cond_extra = _condition_from_arg(args[1], env, env_meta, loops)
                    folder = None
                    if len(args) >= 3:
                        folder = _parse_quoted_string(args[2].strip())
                    call_hints = dict(line_hints)
                    _merge_hints(call_hints, cond_extra)
                    if cond_val is not None and "condition_filter" not in call_hints:
                        # no filter needed; literal condition recorded on spec
                        pass
                    source = _source_label(cell_index, evidence)
                    for lbl in labels:
                        sp, disp = _canonical_species(lbl)
                        if not sp:
                            continue
                        discovered_species.add(sp)
                        if sp not in species_specs:
                            spec = {
                                "type": "species_timecourse",
                                "species": sp,
                                "display_name": disp or sp,
                                "aliases": [disp or sp],
                                "generator": name,
                                "conditions": [],
                                "hints": dict(call_hints),
                                "source": source,
                                "evidence": evidence,
                                "cell": cell_index,
                                "line": line_no,
                                "occurrences": 0,
                                "evidence_lines": [],
                            }
                            if folder:
                                spec["folder"] = folder
                            if assign_meta and assign_meta.get("snippet"):
                                spec["assignment_evidence"] = assign_meta["snippet"]
                            species_specs[sp] = spec
                            specs.append(spec)
                        spec = species_specs[sp]
                        if disp and disp not in spec["aliases"]:
                            spec["aliases"].append(disp)
                        if cond_val is not None and cond_val not in spec["conditions"]:
                            spec["conditions"].append(cond_val)
                        _merge_hints(spec["hints"], call_hints)
                        if folder and "folder" not in spec:
                            spec["folder"] = folder
                        spec["occurrences"] += 1
                        if evidence not in spec["evidence_lines"] and len(spec["evidence_lines"]) < 20:
                            spec["evidence_lines"].append(evidence)
                        if len(spec.get("generators", [])) == 0:
                            spec["generators"] = [name]
                        elif name not in spec["generators"]:
                            spec["generators"].append(name)

                elif kind == "cell_counts":
                    scope = "conditions" if (
                        "percond" in lname or "per_cond" in lname or "condition" in lname
                    ) else "all"
                    first_input = args[0].strip() if args else ""
                    first_label = _parse_scalar_label(first_input)
                    inputs = []
                    if first_label:
                        inputs.append(first_label)
                    elif first_input:
                        inputs.append(first_input)
                    if scope == "conditions" and not any("condition" in k for k in line_hints):
                        # loop over conditions hint is already in line_hints if present
                        pass
                    source = _source_label(cell_index, evidence)
                    if scope not in cell_count_specs:
                        spec = {
                            "type": "cell_counts",
                            "scope": scope,
                            "source": source,
                            "evidence": evidence,
                            "cell": cell_index,
                            "line": line_no,
                            "generator": name,
                            "generators": [name],
                            "inputs": list(inputs),
                            "hints": dict(line_hints),
                            "evidence_lines": [evidence],
                        }
                        cell_count_specs[scope] = spec
                        specs.append(spec)
                    else:
                        spec = cell_count_specs[scope]
                        _merge_hints(spec["hints"], line_hints)
                        for inp in inputs:
                            if inp not in spec["inputs"]:
                                spec["inputs"].append(inp)
                        if name not in spec["generators"]:
                            spec["generators"].append(name)
                        if evidence not in spec["evidence_lines"] and len(spec["evidence_lines"]) < 20:
                            spec["evidence_lines"].append(evidence)

                elif kind == "lineage":
                    lineage_events.append({
                        "name": name,
                        "cell": cell_index,
                        "line": line_no,
                        "snippet": evidence,
                        "hints": dict(line_hints),
                    })

                elif kind == "generic_plot":
                    expr = call["compact"]
                    arg_text = call["argstr"]
                    refs, display_map = _discover_species_refs(arg_text, env, discovered_species)
                    if refs:
                        key = (cell_index, re.sub(r"\s+", "", expr)[:500])
                        if key in custom_seen:
                            continue
                        custom_seen.add(key)
                        hints = _state_hints_snapshot(state_hints, loops)
                        spec = {
                            "type": "custom_plot",
                            "expression": _clip(expr, 800),
                            "snippet": evidence,
                            "species": refs,
                            "display_names": [display_map.get(s, s) for s in refs],
                            "hints": hints,
                            "source": _source_label(cell_index, evidence),
                            "evidence": evidence,
                            "cell": cell_index,
                            "line": line_no,
                            "generator": name,
                        }
                        custom_specs.append(spec)
                        specs.append(spec)
                    else:
                        low_arg = (arg_text or "").lower()
                        if re.search(r"cell\s*count|cellcount|total_cells|accuratecellcounts", low_arg):
                            scope = "conditions" if any(
                                "cond" in str(v).lower() for v, _e, _l in loops
                            ) else "all"
                            source = _source_label(cell_index, evidence)
                            if scope not in cell_count_specs:
                                spec = {
                                    "type": "cell_counts",
                                    "scope": scope,
                                    "source": source,
                                    "evidence": evidence,
                                    "cell": cell_index,
                                    "line": line_no,
                                    "generator": name,
                                    "generators": [name],
                                    "inputs": [],
                                    "hints": _state_hints_snapshot(state_hints, loops),
                                    "evidence_lines": [evidence],
                                    "expression": _clip(expr, 600),
                                }
                                cell_count_specs[scope] = spec
                                specs.append(spec)
                            else:
                                spec = cell_count_specs[scope]
                                _merge_hints(spec["hints"], _state_hints_snapshot(state_hints, loops))
                                if evidence not in spec["evidence_lines"] and len(spec["evidence_lines"]) < 20:
                                    spec["evidence_lines"].append(evidence)

    # lineage spec (call evidence preferred; function definitions also count)
    if lineage_events or lineage_defs:
        ev = None
        called = bool(lineage_events)
        if lineage_events:
            ev = lineage_events[0]
            cell = ev["cell"]
            line = ev["line"]
            evidence = ev["snippet"]
            hints = ev.get("hints", {})
            source = _source_label(cell, evidence)
            funcs = []
            for x in lineage_events:
                if x["name"] not in funcs:
                    funcs.append(x["name"])
        else:
            ev = lineage_defs[0]
            cell = ev["cell"]
            line = ev["line"]
            evidence = ev["snippet"]
            hints = {}
            source = _source_label(cell, evidence)
            funcs = []
        for fd in lineage_defs:
            if fd["name"] not in funcs:
                funcs.append(fd["name"])
        spec = {
            "type": "lineage",
            "generator": funcs[0] if funcs else "plotLineageTrees",
            "generators": funcs,
            "defined": bool(lineage_defs),
            "called": called,
            "source": source,
            "evidence": _clip(evidence, 300),
            "cell": cell,
            "line": line,
            "hints": hints,
        }
        if lineage_defs:
            spec["definition_source"] = _source_label(
                lineage_defs[0]["cell"], lineage_defs[0]["snippet"]
            )
        if lineage_events:
            spec["called_source"] = _source_label(
                lineage_events[0]["cell"], lineage_events[0]["snippet"]
            )
        specs.append(spec)

    # stable ordering: cell_counts, species_timecourse in first-seen order, lineage, custom_plot
    order = {"cell_counts": 0, "species_timecourse": 1, "lineage": 2, "custom_plot": 3}
    # specs already in encounter order except lineage appended after; sort stably by type
    # but keep original order within type as encountered (Python sort is stable).
    specs.sort(key=lambda s: order.get(s.get("type"), 9))
    return specs


def analysis_required_species(specs):
    """Return unique required model species names from detected analysis specs."""
    out = []
    seen = set()
    if not isinstance(specs, (list, tuple)):
        return out
    for spec in specs:
        if not isinstance(spec, dict):
            continue
        t = spec.get("type")
        names = []
        if t == "species_timecourse":
            if spec.get("species"):
                names.append(spec.get("species"))
        elif t == "custom_plot":
            sp = spec.get("species")
            if isinstance(sp, list):
                names.extend(sp)
            elif sp:
                names.append(sp)
        for s in names:
            if isinstance(s, str) and s.strip() and s not in seen:
                seen.add(s)
                out.append(s)
    return out


# ---------------------------------------------------------------------------
# Julia code generation
# ---------------------------------------------------------------------------


def _jl_str(value):
    """Return a safely escaped Julia double-quoted string literal."""
    s = str(value if value is not None else "")
    out = ['"']
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif ch == "$":
            out.append("\\$")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _jl_comment_lines(text):
    lines = str(text or "").splitlines() or [""]
    return "\n".join("# " + ln.rstrip() for ln in lines)


def _julia_setup_cell(result_dir, title):
    rd = _jl_str(result_dir)
    return "\n".join([
        _jl_comment_lines("Auto-generated predefined analyses: " + str(title or "")),
        _jl_comment_lines("Result directory: " + str(result_dir)),
        "using CSV",
        "using DataFrames",
        "using Plots",
        "using Statistics",
        "",
        "gr()",
        "",
        "const RESULT_DIR = " + rd,
        "const SERIES_PATH = joinpath(RESULT_DIR, \"series.csv\")",
        "const EVENTS_PATH = joinpath(RESULT_DIR, \"events.csv\")",
        "",
        "series_df = if isfile(SERIES_PATH)",
        "    CSV.read(SERIES_PATH, DataFrame)",
        "else",
        "    @warn \"series.csv not found at $(SERIES_PATH); plot analyses will be skipped\"",
        "    DataFrame()",
        "end",
        "events_df = if isfile(EVENTS_PATH)",
        "    CSV.read(EVENTS_PATH, DataFrame)",
        "else",
        "    DataFrame()",
        "end",
        "",
        "function _num_vector(df, col::Symbol)",
        "    return [ismissing(v) ? NaN : Float64(v) for v in df[!, col]]",
        "end",
        "",
        "function analysis_time_values(df)",
        "    isempty(df) && return Float64[]",
        "    for c in (:time_h, :time, :Time, :t)",
        "        if c in propertynames(df)",
        "            return _num_vector(df, c)",
        "        end",
        "    end",
        "    return _num_vector(df, propertynames(df)[1])",
        "end",
        "",
        "time_values = analysis_time_values(series_df)",
        "",
        "function analysis_count_column(df)",
        "    isempty(df) && return nothing",
        "    for name in (:n_tumour, :n_cells, :total_cells, :cell_count, :cells, :totalCellCounts)",
        "        if name in propertynames(df)",
        "            return name",
        "        end",
        "    end",
        "    for name in propertynames(df)",
        "        low = lowercase(string(name))",
        "        if occursin(\"count\", low) || startswith(low, \"n_\")",
        "            return name",
        "        end",
        "    end",
        "    return nothing",
        "end",
        "",
        "function plot_species_series(df, time_values, species::AbstractString, display_name::AbstractString)",
        "    if isempty(df)",
        "        @warn \"series.csv is empty; skipping species plot for $(display_name)\"",
        "        return nothing",
        "    end",
        "    mean_col = Symbol(\"mean_\" * species)",
        "    sd_col = Symbol(\"sd_\" * species)",
        "    if !(mean_col in propertynames(df))",
        "        alt_mean = Symbol(\"mean_\" * display_name)",
        "        alt_sd = Symbol(\"sd_\" * display_name)",
        "        if alt_mean in propertynames(df)",
        "            mean_col = alt_mean",
        "            sd_col = alt_sd",
        "        else",
        "            @warn \"Column $(mean_col) not found in series.csv for $(display_name); skipping plot. Available columns: $(join(string.(propertynames(df)), \", \"))\"",
        "            return nothing",
        "        end",
        "    end",
        "    y = _num_vector(df, mean_col)",
        "    p = if sd_col in propertynames(df)",
        "        sd = [ismissing(v) ? 0.0 : Float64(v) for v in df[!, sd_col]]",
        "        plot(time_values, y; label=display_name, ribbon=sd, fillalpha=0.25,",
        "             xlabel=\"Time (h)\", ylabel=display_name, title=display_name, linewidth=2)",
        "    else",
        "        @info \"No $(sd_col) column found for $(display_name); plotting mean only\"",
        "        plot(time_values, y; label=display_name,",
        "             xlabel=\"Time (h)\", ylabel=display_name, title=display_name, linewidth=2)",
        "    end",
        "    display(p)",
        "    return p",
        "end",
    ])


def _julia_cell_counts_cell(spec):
    scope = str(spec.get("scope", "all"))
    title_text = "Cell counts (all conditions)" if scope == "all" else "Cell counts (per condition)"
    hints = spec.get("hints") if isinstance(spec.get("hints"), dict) else {}
    lines = [
        "# Cell counts analysis (scope: %s)" % scope,
    ]
    if spec.get("source"):
        lines.append(_jl_comment_lines("Detected in " + str(spec.get("source"))))
    if spec.get("evidence_lines"):
        lines.append(_jl_comment_lines("Evidence: " + "; ".join(str(x) for x in spec["evidence_lines"][:3])))
    for k in ("linLog", "yAxisPoints", "maxTime", "maxTimeTC", "condition_loop", "condition_filter", "founder_filter"):
        if k in hints:
            lines.append(_jl_comment_lines("Hint %s = %s" % (k, hints[k])))
    lines += [
        "let",
        "    if isempty(series_df)",
        "        @warn \"series.csv is empty; skipping cell-count plot\"",
        "    else",
        "        count_col = analysis_count_column(series_df)",
        "        if count_col === nothing",
        "            @warn \"No cell-count column (n_tumour/n_cells/total_cells) found in series.csv; skipping cell-count plot\"",
        "        else",
        "            y = _num_vector(series_df, count_col)",
    ]
    yaxis = None
    linlog = str(hints.get("linLog", "")).lower()
    if "log10" in linlog:
        yaxis = ":log10"
    elif "log" in linlog and "linear" not in linlog and "identity" not in linlog:
        yaxis = ":log"
    kwargs = [
        "xlabel=\"Time (h)\"",
        "ylabel=\"Cell count\"",
        "title=%s" % _jl_str(title_text),
        "label=\"cell count\"",
        "linewidth=2",
        "legend=:topleft",
    ]
    if yaxis:
        kwargs.append("yaxis=%s" % yaxis)
    ypts = _parse_number_list(hints.get("yAxisPoints"))
    if ypts and not yaxis:
        nums = "[" + ", ".join(str(x) for x in ypts) + "]"
        labels = "[" + ", ".join(_jl_str(str(x)) for x in ypts) + "]"
        kwargs.append("yticks=(%s, %s)" % (nums, labels))
    lines.append("            p = plot(time_values, y; " + ", ".join(kwargs) + ")")
    lines += [
        "            display(p)",
        "        end",
        "    end",
        "end",
    ]
    return "\n".join(lines)


def _julia_species_cell(spec):
    sp = str(spec.get("species") or "")
    disp = str(spec.get("display_name") or sp)
    hints = spec.get("hints") if isinstance(spec.get("hints"), dict) else {}
    lines = ["# Species timecourse: %s%s" % (
        sp, (" (display: %s)" % disp) if disp and disp != sp else ""
    )]
    gen = spec.get("generators") or spec.get("generator")
    if gen:
        if isinstance(gen, (list, tuple)):
            gen = ", ".join(str(x) for x in gen)
        lines.append(_jl_comment_lines("Detected by: " + str(gen)))
    if spec.get("conditions"):
        lines.append(_jl_comment_lines("Conditions: " + ", ".join(str(c) for c in spec["conditions"])))
    if spec.get("evidence"):
        lines.append(_jl_comment_lines("Evidence: " + str(spec.get("evidence"))))
    for k in ("condition_filter", "condition_loop", "maxTime", "linLog"):
        if k in hints:
            lines.append(_jl_comment_lines("Hint %s = %s" % (k, hints[k])))
    lines += [
        "let",
        "    plot_species_series(series_df, time_values, %s, %s)" % (_jl_str(sp), _jl_str(disp)),
        "end",
    ]
    return "\n".join(lines)


def _julia_custom_plot_cell(spec):
    expr = str(spec.get("expression") or spec.get("snippet") or "")
    species = spec.get("species")
    if isinstance(species, str):
        species = [species]
    if not isinstance(species, list):
        species = []
    display_names = spec.get("display_names")
    if not isinstance(display_names, list) or len(display_names) < len(species):
        disp_map = dict(zip(species, display_names or []))
    else:
        disp_map = dict(zip(species, display_names))
    lines = ["# Custom plot detected in notebook"]
    if expr:
        lines.append(_jl_comment_lines("Original expression: " + expr))
    if spec.get("source"):
        lines.append(_jl_comment_lines("Detected in " + str(spec.get("source"))))
    hints = spec.get("hints") if isinstance(spec.get("hints"), dict) else {}
    for k in ("maxTime", "linLog", "condition_filter", "condition_loop"):
        if k in hints:
            lines.append(_jl_comment_lines("Hint %s = %s" % (k, hints[k])))
    if species:
        pairs = []
        for s in species:
            d = disp_map.get(s) or s
            pairs.append("(%s, %s)" % (_jl_str(s), _jl_str(d)))
        lines += [
            "let",
            "    for (sp, disp) in [%s]" % ", ".join(pairs),
            "        plot_species_series(series_df, time_values, sp, disp)",
            "    end",
            "end",
        ]
    else:
        lines.append("@info \"Custom plot detected but no model species could be mapped; see comment above\"")
    return "\n".join(lines)


def _julia_lineage_cell(spec):
    lines = [
        "# Lineage tree analysis",
        _jl_comment_lines("Detected in " + str(spec.get("source") or "notebook")),
    ]
    if spec.get("evidence"):
        lines.append(_jl_comment_lines("Evidence: " + str(spec.get("evidence"))))
    lines += [
        "if isempty(events_df)",
        "    @warn \"events.csv not found or empty; lineage tree plot skipped\"",
        "else",
        "    cols_str = join(string.(names(events_df)), \", \")",
        "    @info \"events.csv loaded with $(nrow(events_df)) rows and columns: $cols_str\"",
        "    @info \"Lineage tree plot is notebook-specific; reconstruct trees from events_df (id, parent, founder, gen, event, time_h) or use the app's lineage view.\"",
        "end",
    ]
    return "\n".join(lines)


def generate_julia_analysis_notebook_code(specs, result_dir, title="Predefined analyses from notebook import"):
    """Return a list of Julia code-cell strings recreating detected plots.

    The generated code is standalone (independent of the Python app) and reads
    ``series.csv`` / ``events.csv`` from ``result_dir`` using CSV, DataFrames,
    Plots and Statistics.
    """
    if not isinstance(specs, (list, tuple)):
        specs = []
    cells = [_julia_setup_cell(result_dir, title)]
    for spec in specs:
        if not isinstance(spec, dict):
            continue
        t = spec.get("type")
        if t == "cell_counts":
            cells.append(_julia_cell_counts_cell(spec))
        elif t == "species_timecourse":
            cells.append(_julia_species_cell(spec))
        elif t == "lineage":
            cells.append(_julia_lineage_cell(spec))
        elif t == "custom_plot":
            cells.append(_julia_custom_plot_cell(spec))
    if len(cells) == 1:
        cells.append("# No predefined analyses detected in the notebook.\n@info \"No analyses to plot\"")
    return cells


def generate_julia_analysis_code(specs, result_dir, title="Predefined analyses from notebook import"):
    """Return one Julia code string (cells separated by blank lines)."""
    cells = generate_julia_analysis_notebook_code(specs, result_dir, title=title)
    return "\n\n".join(cells) + "\n"


def _nb_cell_id(prefix, idx, content):
    h = hashlib.sha1(("%s:%d:%s" % (prefix, idx, content)).encode("utf-8")).hexdigest()[:12]
    return "%s-%s" % (prefix, h)


def build_analysis_notebook(slug, specs, result_dir=None, title=None):
    """Build a Jupyter nbformat-4 notebook dict for the detected analyses."""
    slug = str(slug or "result")
    if result_dir is None:
        result_dir = os.path.join("results", slug)
    if title is None:
        title = "Predefined analyses: %s" % slug
    code_cells = generate_julia_analysis_notebook_code(specs, result_dir, title=title)

    def _src_lines(text):
        if text == "":
            return []
        return text.splitlines(keepends=True)

    cells = []
    md = "# %s\n\nResult directory: `%s`\n\nSpecies required: %s" % (
        title, result_dir, ", ".join(analysis_required_species(specs)) or "(none)"
    )
    cells.append({
        "cell_type": "markdown",
        "id": _nb_cell_id("md", 0, md),
        "metadata": {},
        "source": _src_lines(md),
    })
    for i, code in enumerate(code_cells):
        cells.append({
            "cell_type": "code",
            "id": _nb_cell_id("cell", i, code),
            "execution_count": None,
            "metadata": {},
            "outputs": [],
            "source": _src_lines(code),
        })
    return {
        "cells": cells,
        "metadata": {
            "kernelspec": {
                "display_name": "Julia 1.13",
                "language": "julia",
                "name": "julia-1.13",
            },
            "language_info": {
                "name": "julia",
                "version": "1.13",
            },
            "bcell_analyses": {
                "slug": slug,
                "result_dir": result_dir,
                "analyses": specs if isinstance(specs, list) else [],
            },
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    }


# Convenient aliases
generate_julia_analysis_cells = generate_julia_analysis_notebook_code


# ---------------------------------------------------------------------------
# Self-test
# ---------------------------------------------------------------------------

_TEST_NOTEBOOKS = [
    "/tmp/opencode/uploads/e81f804d-1bb1-45e7-9f8c-4d957feb11d5/runMM_auto_sm-2023 (1).ipynb",
    "/tmp/opencode/uploads/dd3ba18c-1423-415f-a53c-ff752463d307/with Graphs FINAL - GR Validation (1).ipynb",
    "/home/simon/juliaModel_latest/runMM_auto_sm-2023-withRas-cellcountgraphs_TF5_100cells_overexpression.ipynb",
]


if __name__ == "__main__":
    for path in _TEST_NOTEBOOKS:
        if not os.path.isfile(path):
            print("MISSING:", path)
            continue
        text = open(path, encoding="utf-8", errors="replace").read()
        specs = detect_sheet_analyses(text)
        print("=" * 78)
        print(os.path.basename(path))
        print("specs:", len(specs), "types:", [s.get("type") for s in specs])
        print("required species:", analysis_required_species(specs))
        for s in specs:
            summary = {k: s.get(k) for k in (
                "type", "scope", "species", "display_name", "generator", "generators",
                "conditions", "source", "evidence", "expression", "defined", "called", "hints"
            ) if k in s}
            print(json.dumps(summary, ensure_ascii=False))

    print("=" * 78)
    print("invalid/empty notebook tests:")
    for bad in ["", "not json", "{}", {"cells": []},
                {"cells": [{"cell_type": "code", "source": []}]},
                {"cells": [{"cell_type": "markdown", "source": "# hi"}]}]:
        out = detect_sheet_analyses(bad)
        assert out == [], out
        print("  ok ->", out)

    print("human-label / custom plot test:")
    synthetic = {
        "cells": [
            {"cell_type": "code",
             "source": 'speciesToPlot=["RelA P50", "RelA/p50"]\nplotSpecies(speciesToPlot, "TLRonly", "out")\n'},
            {"cell_type": "code",
             "source": 'plot(sol.t, sol[!, "BclxL"], ylabel="BclxL")\n# plot(sol.t, sol.RelA)\n'},
            {"cell_type": "code",
             "source": 'function plotLineageTrees(f)\n  plot(x,y)\nend\n'},
        ]
    }
    syn_specs = detect_sheet_analyses(synthetic)
    print("  ", json.dumps(syn_specs, ensure_ascii=False))
    print("   required:", analysis_required_species(syn_specs))
    print("julia code sample (first 25 lines):")
    sample = generate_julia_analysis_code(
        detect_sheet_analyses(_TEST_NOTEBOOKS[2]) if os.path.isfile(_TEST_NOTEBOOKS[2]) else syn_specs,
        "/tmp/opencode/example-result",
    )
    print("\n".join(sample.splitlines()[:25]))
    nb = build_analysis_notebook("demo", syn_specs)
    print("nbformat:", nb["nbformat"], "cells:", len(nb["cells"]))
