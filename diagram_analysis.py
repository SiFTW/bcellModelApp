"""On-demand species concentration and reaction-flux analysis for result diagrams.

Uses only the standard library.  The web app calls these helpers when a user clicks a
species node or a reaction arrow on the results-page SBGN model map.

Species concentrations
  * Prefer ``species_series.csv`` (full-model mean ± SD written by the current
    bulk/spatial engines), then ``series.csv`` (mean_/sd_ or direct columns), then
    ``snapshots.csv`` (population mean ± SD across tumour cells at each sampled time).

Reaction flux
  * Looks up the clicked reaction row in the run's model files, builds the Python AST of
    its kinetic-law definition, binds ``[S1]/[S2]``, ``[Mod1]...`` and ``{k...}``
    parameters to the reaction's CSV row, and evaluates it at every stored result time
    using population-mean species trajectories and the run's parameter values (base
    values plus mutations/treatment and time-dependent input curves).  Module rows that
    were overridden by linking reactions use the sum of the effective linking reactions,
    matching the combined model's dynamics.
"""

import ast
import csv
import json
import math
import os
import re

DEFAULT_SIGNAL_PARAMETERS = {
    "TLR": "k2_LPSmod-TLR",
    "BCR": "k3_signal-BCR",
    "NIK": "nik_deg_mod-NFkB-new",
}


class FluxUnavailable(Exception):
    """Raised when a flux cannot be evaluated from the available result/model data."""


# --------------------------------------------------------------------------- CSV helpers
def _finite(v):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _read_csv(path):
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    if not rows:
        return [], []
    header = [str(c or "").strip() for c in rows[0]]
    return header, rows[1:]


def _find_time_col(header):
    low = [str(c or "").strip().lower() for c in header]
    for name in ("time_h", "time", "t_h", "t"):
        if name in low:
            return low.index(name), header[low.index(name)]
    return 0, (header[0] if header else "time_h")


def _find_col(header, candidates, exact_case=False):
    low = [str(c or "").strip().lower() for c in header]
    for cand in candidates:
        c = str(cand or "").strip()
        if not c:
            continue
        if exact_case:
            if c in header:
                return header.index(c)
        else:
            key = c.lower()
            if key in low:
                return low.index(key)
    return None


def _find_species_columns(header, species):
    """Return (mean_idx, sd_idx) for a species in a wide results table."""
    sp = str(species).strip()
    mean_idx = _find_col(header, ["mean_" + sp, sp])
    sd_idx = None
    if mean_idx is not None:
        mcol = str(header[mean_idx])
        if mcol.lower().startswith("mean_"):
            base = mcol[5:]
            sd_idx = _find_col(header, ["sd_" + base, "std_" + base, "sd_" + sp, "std_" + sp])
        else:
            sd_idx = _find_col(header, ["sd_" + sp, "std_" + sp])
    return mean_idx, sd_idx


def _stored_species_list(rdir):
    names = []
    seen = set()

    def add(nm):
        nm = str(nm or "").strip()
        if nm and nm not in seen:
            seen.add(nm)
            names.append(nm)

    for fn in ("species_series.csv", "series.csv"):
        p = os.path.join(rdir, fn)
        if os.path.isfile(p):
            try:
                header, _ = _read_csv(p)
            except Exception:
                header = []
            for c in header:
                cs = str(c or "").strip()
                if cs.lower().startswith("mean_"):
                    add(cs[5:])
                elif cs.lower().startswith("sd_"):
                    add(cs[3:])
    snap = os.path.join(rdir, "snapshots.csv")
    if os.path.isfile(snap):
        try:
            header, _ = _read_csv(snap)
        except Exception:
            header = []
        skip = {"step", "time_h", "time", "id", "type", "founder", "gen", "parent", "x", "y", "z"}
        for c in header:
            if str(c or "").strip().lower() not in skip:
                add(c)
    return names


def _empty_species(species, reason, rdir=None, **extra):
    out = {
        "available": False,
        "reason": reason,
        "species": species,
    }
    if rdir:
        stored = _stored_species_list(rdir)
        out["stored_species"] = stored
        out["stored_count"] = len(stored)
    out.update(extra)
    return out


def species_payload(rdir, slug, species):
    """Return mean ± SD time course for one species in a result directory."""
    species = str(species or "").strip()
    if not species:
        return _empty_species(species, "No species name was provided.")

    # 1) Explicit full-model series file (newer engines) then the standard results series.
    for fn, source_name in (("species_series.csv", "species_series"), ("series.csv", "series")):
        p = os.path.join(rdir, fn)
        if not os.path.isfile(p):
            continue
        try:
            header, rows = _read_csv(p)
        except Exception:
            continue
        mi, sdi = _find_species_columns(header, species)
        if mi is None:
            continue
        mcol = str(header[mi] or "").strip()
        rep_candidates = []
        if mcol.lower().startswith("mean_"):
            rep_candidates.append("rep_sd_" + mcol)
        rep_candidates.extend(["rep_sd_" + species, "rep_sd_mean_" + species])
        rdi = None
        for cand in rep_candidates:
            idx = _find_col(header, [cand])
            if idx is not None:
                rdi = idx
                break
        ti, tlabel = _find_time_col(header)
        times, means, sds, rep_sds = [], [], [], []
        for row in rows:
            if len(row) <= max(ti, mi):
                continue
            t = _finite(row[ti])
            v = _finite(row[mi])
            if t is None or v is None:
                continue
            sdv = _finite(row[sdi]) if (sdi is not None and len(row) > sdi) else None
            rsv = _finite(row[rdi]) if (rdi is not None and len(row) > rdi) else None
            times.append(t)
            means.append(v)
            sds.append(sdv)
            rep_sds.append(rsv)
        if not times:
            continue
        has_sd = any(x is not None for x in sds)
        has_rep_sd = any(x is not None for x in rep_sds)
        reps = 1
        try:
            reps = max(1, int(json.load(open(os.path.join(rdir, "metadata.json"))).get("replicates") or 1))
        except Exception:
            reps = 1
        note_parts = ["from " + source_name]
        if has_rep_sd and reps > 1:
            note_parts.append(str(reps) + " replicates (SD across replicate means)")
        if has_sd:
            note_parts.append("cell-level SD")
        return {
            "available": True,
            "slug": slug,
            "species": species,
            "source": source_name,
            "time_label": tlabel or "time_h",
            "time": times,
            "mean": means,
            "sd": sds if has_sd else None,
            "rep_sd": rep_sds if has_rep_sd else None,
            "has_sd": has_sd,
            "has_rep_sd": has_rep_sd,
            "replicates": reps,
            "n_points": len(times),
            "note": "Mean ± " + (", ".join(note_parts)) + ".",
        }

    # 2) Fallback: compute population mean ± SD from per-cell spatial snapshots.
    snap = os.path.join(rdir, "snapshots.csv")
    if os.path.isfile(snap):
        try:
            header, rows = _read_csv(snap)
        except Exception:
            header, rows = [], []
        si = _find_col(header, [species])
        if si is not None:
            ti, tlabel = _find_time_col(header)
            typi = _find_col(header, ["type"])
            by_time = {}
            for row in rows:
                if len(row) <= max(ti, si):
                    continue
                if typi is not None and len(row) > typi:
                    typ = str(row[typi] or "").lower()
                    if "tumour" not in typ and "tumor" not in typ:
                        continue
                t = _finite(row[ti])
                v = _finite(row[si])
                if t is None or v is None:
                    continue
                by_time.setdefault(t, []).append(v)
            times, means, sds, counts = [], [], [], []
            for t in sorted(by_time):
                vals = by_time[t]
                if not vals:
                    continue
                n = len(vals)
                mean = sum(vals) / n
                if n > 1:
                    sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / (n - 1))
                else:
                    sd = 0.0
                times.append(t)
                means.append(mean)
                sds.append(sd)
                counts.append(n)
            if times:
                return {
                    "available": True,
                    "slug": slug,
                    "species": species,
                    "source": "snapshots",
                    "time_label": tlabel or "time_h",
                    "time": times,
                    "mean": means,
                    "sd": sds,
                    "has_sd": True,
                    "n_cells": counts,
                    "n_points": len(times),
                    "note": "Mean ± SD across tumour cells recorded in snapshots.csv.",
                }

    stored = _stored_species_list(rdir)
    sample = ", ".join(stored[:18]) + ("…" if len(stored) > 18 else "")
    reason = "Species %s was not stored in this result (%d stored species%s)." % (
        species, len(stored), (": " + sample) if sample else "")
    if stored:
        reason += " Recreate this run with species storage set to “Store all species” to evaluate any node or arrow."
    return _empty_species(species, reason, rdir)


# --------------------------------------------------------------------------- flux evaluator
_ALLOWED_FUNCS = {
    "exp": math.exp,
    "sqrt": math.sqrt,
    "log": math.log,
    "abs": abs,
    "maximum": max,
    "minimum": min,
    "max": max,
    "min": min,
}
_BINOPS = {
    ast.Add: lambda a, b: a + b,
    ast.Sub: lambda a, b: a - b,
    ast.Mult: lambda a, b: a * b,
    ast.Div: lambda a, b: a / b,
    ast.Pow: lambda a, b: a ** b,
}


def _map_param_placeholders(defn, param_tokens):
    """Map each {placeholder} in a rate-law definition to its row parameter token."""
    tokens = [str(t) for t in (param_tokens or []) if str(t).strip()]
    out = {}
    for name in re.findall(r"\{([^{}]+)\}", defn or ""):
        key = name.strip()
        if key in out:
            continue
        hit = None
        for tok in tokens:
            if tok == key or tok.startswith(key + "_"):
                hit = tok
                break
        if hit is None:
            # tolerate case differences between placeholder and token prefix
            low_key = key.lower()
            for tok in tokens:
                tl = tok.lower()
                if tl == low_key or tl.startswith(low_key + "_"):
                    hit = tok
                    break
        if hit is None:
            raise FluxUnavailable(
                "Rate-law placeholder {%s} could not be matched to parameter tokens (%s)."
                % (key, ", ".join(tokens) or "none"))
        out[key] = hit
    return out


def _species_placeholders(defn, reaction):
    """Return mapping placeholder-lower -> species token for [s1]/[s2]/[mod1]... ."""
    subs = [str(x) for x in (reaction.get("substrate_tokens") or [])]
    mods = [str(x) for x in (reaction.get("modifier_tokens") or [])]
    out = {}
    for raw in re.findall(r"\[([^\[\]]+)\]", defn or ""):
        key = raw.strip()
        low = key.lower()
        if low.startswith("s"):
            try:
                idx = int(low[1:]) - 1
            except ValueError:
                raise FluxUnavailable("Unsupported rate-law species placeholder [%s]." % key)
            if idx < 0 or idx >= len(subs):
                raise FluxUnavailable(
                    "Rate-law placeholder [%s] refers to substrate %d but the reaction has %d substrate token(s)."
                    % (key, idx + 1, len(subs)))
            out[low] = subs[idx]
        elif low.startswith("mod"):
            try:
                idx = int(low[3:]) - 1
            except ValueError:
                raise FluxUnavailable("Unsupported rate-law modifier placeholder [%s]." % key)
            if idx < 0 or idx >= len(mods):
                raise FluxUnavailable(
                    "Rate-law placeholder [%s] refers to modifier %d but the reaction has %d modifier token(s)."
                    % (key, idx + 1, len(mods)))
            out[low] = mods[idx]
        else:
            raise FluxUnavailable("Unsupported rate-law species placeholder [%s]." % key)
    return out


def _resolved_definition(defn, reaction):
    """Human-readable rate-law definition with placeholders bound to species/parameter names."""
    try:
        pmap = _map_param_placeholders(defn, reaction.get("parameter_tokens") or [])
        smap = _species_placeholders(defn, reaction)
        out = re.sub(r"\{([^{}]+)\}", lambda m: "{" + pmap[m.group(1).strip()] + "}", str(defn or ""))
        out = re.sub(r"\[([^\[\]]+)\]", lambda m: "[" + smap[m.group(1).strip().lower()] + "]", out)
        return out
    except Exception:
        return str(defn or "")


class _Expression:
    """Compiled kinetic-law expression with sentinel names for species/parameters."""

    def __init__(self, definition, reaction):
        self.definition = str(definition or "").strip()
        if not self.definition:
            raise FluxUnavailable("This reaction has no kinetic-law definition.")
        self.param_tokens = _map_param_placeholders(self.definition, reaction.get("parameter_tokens") or [])
        self.species_map = _species_placeholders(self.definition, reaction)
        self.param_names = {}
        self.species_names = {}
        self.param_order = []
        self.species_order = []
        for tok in self.param_tokens.values():
            if tok not in self.param_names:
                self.param_names[tok] = "__P%d" % len(self.param_names)
                self.param_order.append(tok)
        for sp in self.species_map.values():
            if sp not in self.species_names:
                self.species_names[sp] = "__V%d" % len(self.species_names)
                self.species_order.append(sp)
        expr = self.definition
        expr = expr.replace(".^", "^").replace("./", "/")
        expr = re.sub(r"\{([^{}]+)\}", lambda m: self.param_names[self.param_tokens[m.group(1).strip()]], expr)
        expr = re.sub(r"\[([^\[\]]+)\]", lambda m: self.species_names[self.species_map[m.group(1).strip().lower()]], expr)
        expr = expr.replace("^", "**")
        try:
            tree = ast.parse(expr, mode="eval")
        except Exception as e:
            raise FluxUnavailable("Could not parse kinetic law %r: %s" % (self.definition, e))
        self.tree = self._validate(tree)

    def _validate(self, node):
        if isinstance(node, ast.Expression):
            return self._validate(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return node
        if isinstance(node, ast.Name):
            if node.id in self.param_names.values() or node.id in self.species_names.values():
                return node
            raise FluxUnavailable("Unknown symbol %r in kinetic law." % node.id)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            return ast.UnaryOp(op=node.op, operand=self._validate(node.operand))
        if isinstance(node, ast.BinOp) and type(node.op) in _BINOPS:
            return ast.BinOp(left=self._validate(node.left), op=node.op, right=self._validate(node.right))
        if isinstance(node, (ast.List, ast.Tuple)):
            return ast.List(elts=[self._validate(e) for e in node.elts], ctx=ast.Load())
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _ALLOWED_FUNCS:
            if node.keywords:
                raise FluxUnavailable("Keyword arguments are not supported in kinetic laws.")
            return ast.Call(func=node.func, args=[self._validate(a) for a in node.args], keywords=[])
        raise FluxUnavailable("Unsupported syntax in kinetic law %r." % self.definition)

    def _eval_node(self, node, env):
        if isinstance(node, ast.Constant):
            return float(node.value)
        if isinstance(node, ast.Name):
            v = env.get(node.id)
            if v is None:
                raise FluxUnavailable("Missing value for %s." % node.id)
            return v
        if isinstance(node, ast.UnaryOp):
            v = self._eval_node(node.operand, env)
            return v if isinstance(node.op, ast.UAdd) else -v
        if isinstance(node, ast.BinOp):
            a = self._eval_node(node.left, env)
            b = self._eval_node(node.right, env)
            if isinstance(node.op, ast.Pow):
                if a < 0 and abs(b - round(b)) > 1e-12:
                    raise ValueError("negative base with fractional exponent")
                if a == 0 and b < 0:
                    raise ZeroDivisionError()
            try:
                return float(_BINOPS[type(node.op)](a, b))
            except (OverflowError, ZeroDivisionError, ValueError) as e:
                raise FluxUnavailable("Kinetic law evaluation failed: %s" % e)
        if isinstance(node, ast.List):
            return [self._eval_node(e, env) for e in node.elts]
        if isinstance(node, ast.Call):
            fn = node.func.id
            args = [self._eval_node(a, env) for a in node.args]
            if fn in ("maximum", "minimum", "max", "min") and len(args) == 1 and isinstance(args[0], list):
                vals = args[0]
                return float(max(vals) if fn in ("maximum", "max") else min(vals))
            try:
                return float(_ALLOWED_FUNCS[fn](*args))
            except (ValueError, OverflowError, ZeroDivisionError) as e:
                raise FluxUnavailable("Kinetic law evaluation failed: %s" % e)
        raise FluxUnavailable("Unsupported kinetic-law syntax.")

    def evaluate(self, species_values, param_values):
        env = {}
        for sp, name in self.species_names.items():
            if sp not in species_values or species_values[sp] is None:
                raise FluxUnavailable("Missing concentration for species %s." % sp)
            env[name] = float(species_values[sp])
        for tok, name in self.param_names.items():
            if tok not in param_values or param_values[tok] is None:
                raise FluxUnavailable("Missing parameter value for %s." % tok)
            env[name] = float(param_values[tok])
        val = self._eval_node(self.tree, env)
        if not math.isfinite(val):
            raise FluxUnavailable("Kinetic law produced a non-finite value.")
        return val


def _curve_value(points, t_minutes):
    if not points:
        return None
    pts = sorted(points, key=lambda p: p[0])
    if t_minutes <= pts[0][0]:
        return float(pts[0][1])
    if t_minutes >= pts[-1][0]:
        return float(pts[-1][1])
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        if x0 <= t_minutes <= x1:
            if x1 == x0:
                return float(y1)
            f = (t_minutes - x0) / (x1 - x0)
            return float(y0 + f * (y1 - y0))
    return float(pts[-1][1])


def _make_run_context(files, payload):
    payload = payload or {}
    curves_raw = payload.get("curves") or {}
    curves = {}
    for sig, phases in curves_raw.items():
        if not isinstance(phases, dict):
            continue
        raw = phases.get("TC")
        if not raw:
            raw = phases.get("tc") or phases.get("SS") or phases.get("ss") or []
        pts = []
        for p in raw or []:
            if isinstance(p, (list, tuple)) and len(p) >= 2:
                t = _finite(p[0])
                v = _finite(p[1])
                if t is not None and v is not None:
                    pts.append((t, v))
        curves[str(sig)] = sorted(pts, key=lambda p: p[0])
    signal_params = dict(DEFAULT_SIGNAL_PARAMETERS)
    manifest_sp = ((files or {}).get("manifest") or {}).get("signal_parameters") or {}
    if isinstance(manifest_sp, dict):
        for k, v in manifest_sp.items():
            if str(k).strip() and str(v).strip():
                signal_params[str(k).strip()] = str(v).strip()
    muts = []
    for entry in payload.get("mutations") or []:
        if isinstance(entry, (list, tuple)) and len(entry) >= 2:
            mult = _finite(entry[1])
            if mult is not None:
                muts.append((str(entry[0]), mult))
    treat = payload.get("treatment") or {}
    targets = []
    for entry in treat.get("targets") or []:
        if isinstance(entry, (list, tuple)) and len(entry) >= 2:
            mult = _finite(entry[1])
            if mult is not None:
                targets.append((str(entry[0]), mult))
    return {
        "curves": curves,
        "signal_params": signal_params,
        "mutations": muts,
        "treatment_targets": targets,
        "treatment_start_h": _finite(treat.get("start_h")) or 0.0,
    }


def _find_container(files, module_name):
    mods = files.get("modules") or {}
    link = files.get("linking") or {}
    link_name = str(link.get("name") or (files.get("manifest") or {}).get("linking") or "")
    if module_name in mods:
        return mods[module_name], module_name, "module"
    if module_name in ("linking", link_name) or (module_name is None and link):
        return link, "linking", "linking"
    for k in mods:
        if str(k).lower() == str(module_name).lower():
            return mods[k], k, "module"
    if str(module_name).lower() in ("linking", link_name.lower()):
        return link, "linking", "linking"
    raise FluxUnavailable("Unknown model module %r." % module_name)


def _link_container_and_name(files):
    link = files.get("linking") or {}
    link_name = str(link.get("name") or (files.get("manifest") or {}).get("linking") or "linking2023")
    return link, link_name


def _build_graph(files, module_name):
    import model_graph
    return model_graph.build_module_graph_from_files(files, module_name)


def _effective_reactions(files, module_name, row_index):
    """Return effective reaction nodes and their containers for a clicked row."""
    graph = _build_graph(files, module_name)
    node = None
    for r in graph.get("reactions") or []:
        if int(r.get("row_index", -1)) == int(row_index):
            node = r
            break
    if node is None:
        raise FluxUnavailable("Reaction row %s was not found in module %s." % (row_index, module_name))
    cont, cont_name, kind = _find_container(files, module_name)
    if kind != "linking" and node.get("overridden_by_linking"):
        link_cont, link_name = _link_container_and_name(files)
        link_graph = _build_graph(files, link_name)
        by_row = {int(r.get("row_index", -1)): r for r in link_graph.get("reactions") or []}
        rows = []
        for o in node.get("overridden_by_linking") or []:
            oi = o.get("row_index")
            onode = by_row.get(int(oi)) if oi is not None else None
            if onode is None:
                continue
            rows.append((onode, link_cont, "linking", link_name))
        if rows:
            return node, rows, True, link_name
    return node, [(node, cont, kind, cont_name)], False, None


def _parameter_rows_by_name(cont):
    out = {}
    for r in cont.get("parameters") or []:
        nm = str(r.get("parameter", r.get("name", ""))).strip()
        if nm:
            out[nm] = r
    return out


def _resolve_parameter(files, ctx, token, cont, cont_name, kind, t_h):
    """Resolve one reaction parameter token at one result time (hours)."""
    params = _parameter_rows_by_name(cont)
    origin_cont = cont
    origin_name = cont_name
    origin_kind = kind
    row = params.get(token)
    if row is None:
        # Fall back to the linking parameter table, then any module parameter table.
        link_cont, link_name = _link_container_and_name(files)
        lparams = _parameter_rows_by_name(link_cont)
        if token in lparams:
            row = lparams[token]
            origin_cont, origin_name, origin_kind = link_cont, "linking", "linking"
        else:
            for mod_name, mod_cont in (files.get("modules") or {}).items():
                mp = _parameter_rows_by_name(mod_cont)
                if token in mp:
                    row = mp[token]
                    origin_cont, origin_name, origin_kind = mod_cont, mod_name, "module"
                    break
    if row is None:
        raise FluxUnavailable("Parameter %s was not found in the model files." % token)
    value_str = str(row.get("value", "")).strip()
    numeric = _finite(value_str)
    combined_key = token + "-" + ("linking" if origin_kind == "linking" else origin_name)
    if numeric is not None:
        val = numeric
        for target, mult in ctx["mutations"]:
            if target == combined_key or target == token:
                val *= mult
        if t_h >= ctx["treatment_start_h"] - 1e-9:
            for target, mult in ctx["treatment_targets"]:
                if target == combined_key or target == token:
                    val *= mult
        return val
    # Non-numeric parameter value: a time-dependent model input function.
    signal = None
    for sig, mapped in ctx["signal_params"].items():
        if mapped == combined_key or mapped == token or str(mapped).startswith(token + "-"):
            signal = sig
            break
    if signal is None:
        m = re.search(r"t\s*->\s*([A-Za-z_][A-Za-z0-9_]*)", value_str)
        if m:
            fn = m.group(1)
            for sig in ctx["signal_params"]:
                if str(sig).lower() in fn.lower():
                    signal = sig
                    break
    if signal is not None and signal in ctx["curves"]:
        val = _curve_value(ctx["curves"][signal], t_h * 60.0)
        if val is not None:
            return val
    raise FluxUnavailable(
        "Time-dependent parameter %s (%s) could not be resolved from this run’s input curves."
        % (token, value_str or "non-numeric"))


# --------------------------------------------------------------------------- species trajectories
def _load_trajectories(rdir, species_names, hints=None):
    """Load population-mean trajectories for a set of species.

    Returns (times, {species: values}, sources, missing).
    """
    wanted = [str(s) for s in species_names]
    table_file = None
    table_src = None
    for fn, src in (("species_series.csv", "species_series"),
                    ("series.csv", "series")):
        p = os.path.join(rdir, fn)
        if os.path.isfile(p):
            table_file, table_src = p, src
            break
    header, rows, times, tlabel = [], [], [], "time_h"
    if table_file:
        try:
            header, rows = _read_csv(table_file)
        except Exception:
            header, rows = [], []
        if header:
            ti, tlabel = _find_time_col(header)
            times = []
            for row in rows:
                t = _finite(row[ti]) if len(row) > ti else None
                if t is not None:
                    times.append(t)
    # Snapshot fallback cache (per species time -> mean).
    snap_cache = {}
    snap_times = None
    snap_path = os.path.join(rdir, "snapshots.csv")
    snap_header = None
    if os.path.isfile(snap_path):
        try:
            snap_header, snap_rows = _read_csv(snap_path)
            snap_ti, _ = _find_time_col(snap_header)
            snap_typi = _find_col(snap_header, ["type"])
        except Exception:
            snap_header, snap_rows = None, []
    else:
        snap_rows = []

    def snapshot_series(sp):
        nonlocal snap_times
        if sp in snap_cache:
            return snap_cache[sp]
        if not snap_header:
            snap_cache[sp] = None
            return None
        si = _find_col(snap_header, [sp])
        if si is None:
            snap_cache[sp] = None
            return None
        by_t = {}
        for row in snap_rows:
            if len(row) <= max(snap_ti, si):
                continue
            if snap_typi is not None and len(row) > snap_typi:
                typ = str(row[snap_typi] or "").lower()
                if "tumour" not in typ and "tumor" not in typ:
                    continue
            t = _finite(row[snap_ti])
            v = _finite(row[si])
            if t is None or v is None:
                continue
            by_t.setdefault(t, []).append(v)
        out = {t: sum(vs) / len(vs) for t, vs in by_t.items() if vs}
        snap_cache[sp] = out
        if snap_times is None:
            snap_times = sorted(out)
        return out

    if not times:
        # No usable series time axis: use snapshots for all requested species first.
        for sp in wanted:
            s = snapshot_series(sp) or {}
            if s:
                if snap_times is None:
                    snap_times = sorted(s)
        if snap_times:
            times = list(snap_times)

    data = {}
    sources = {}
    missing = []
    for sp in wanted:
        vals = None
        src = None
        if header:
            mi, _ = _find_species_columns(header, sp)
            if mi is not None:
                ti, _ = _find_time_col(header)
                col = []
                for row in rows:
                    col.append(_finite(row[mi]) if len(row) > mi else None)
                vals = col
                src = table_src
        if vals is None:
            s = snapshot_series(sp)
            if s:
                if not times:
                    times = sorted(s)
                vals = [s.get(t) for t in times]
                src = "snapshots"
                # if main table times differ, fill exactly matching times only (same hourly grid expected)
        if vals is None or len(vals) != len(times):
            missing.append(sp)
            continue
        data[sp] = vals
        sources[sp] = src
    return times, data, sources, missing, tlabel


# --------------------------------------------------------------------------- main flux API
def flux_payload(rdir, slug, module_name, row_index, files, run_payload, edge_type=None, edge_species=None):
    """Evaluate reaction flux over time for a clicked arrow / reaction row."""
    try:
        row_index = int(row_index)
    except (TypeError, ValueError):
        return {"available": False, "reason": "Reaction row_index must be an integer."}
    module_name = str(module_name or "").strip()
    if not module_name:
        return {"available": False, "reason": "No module was specified for the reaction."}
    if not isinstance(files, dict) or not files:
        return {"available": False, "reason": "The model definition for this run could not be loaded."}
    try:
        node, eff_rows, overridden, link_name = _effective_reactions(files, module_name, row_index)
        ctx = _make_run_context(files, run_payload or {})
        # Compile each effective reaction's rate law.
        compiled = []
        species_needed = []
        seen_sp = set()
        for enode, econt, ekind, ename in eff_rows:
            expr = _Expression(enode.get("law_definition") or "", enode)
            for sp in expr.species_order:
                if sp not in seen_sp:
                    seen_sp.add(sp)
                    species_needed.append(sp)
            compiled.append({
                "node": enode,
                "cont": econt,
                "cont_name": ename,
                "kind": ekind,
                "expr": expr,
            })
        times, traj, sources, missing, tlabel = _load_trajectories(rdir, species_needed)
        if missing:
            stored = _stored_species_list(rdir)
            sample = ", ".join(stored[:18]) + ("…" if len(stored) > 18 else "")
            reason = ("Flux needs %s, which %s not stored in this result (%d stored species%s)." % (
                ", ".join(missing),
                "was" if len(missing) == 1 else "were",
                len(stored), (": " + sample) if sample else ""))
            if stored:
                reason += " Recreate this run with “Store all species” to evaluate every arrow."
            return {
                "available": False,
                "reason": reason,
                "module": module_name,
                "row_index": row_index,
                "missing_species": missing,
                "stored_species": stored,
                "reaction": {
                    "substrate": node.get("substrate"),
                    "products": node.get("products"),
                    "kinetic_law": node.get("kinetic_law"),
                },
            }
        if not times:
            return {
                "available": False,
                "reason": "This result has no stored time points to evaluate the rate law against.",
                "module": module_name,
                "row_index": row_index,
            }
        out_t, out_flux = [], []
        for i, t_h in enumerate(times):
            species_vals = {}
            for sp in species_needed:
                v = traj[sp][i] if i < len(traj[sp]) else None
                if v is None:
                    break
                species_vals[sp] = v
            if len(species_vals) != len(species_needed):
                continue  # skip times where a required species is missing/NaN
            total = 0.0
            ok = True
            for item in compiled:
                enode = item["node"]
                params = {}
                try:
                    for tok in item["expr"].param_order:
                        params[tok] = _resolve_parameter(files, ctx, tok, item["cont"], item["cont_name"], item["kind"], t_h)
                    total += item["expr"].evaluate(species_vals, params)
                except FluxUnavailable:
                    if len(compiled) == 1:
                        raise
                    ok = False
                    break
            if ok:
                out_t.append(t_h)
                out_flux.append(total)
        if not out_flux:
            return {
                "available": False,
                "reason": "No stored time points contained finite values for all species/parameters needed by this rate law.",
                "module": module_name,
                "row_index": row_index,
                "species_used": species_needed,
            }
        reactions_detail = []
        for item in compiled:
            enode = item["node"]
            reactions_detail.append({
                "module": item["cont_name"],
                "row_index": enode.get("row_index"),
                "substrate": enode.get("substrate"),
                "products": enode.get("products"),
                "modifiers": enode.get("modifiers"),
                "kinetic_law": enode.get("kinetic_law"),
                "law_definition": enode.get("law_definition"),
                "resolved_definition": _resolved_definition(enode.get("law_definition") or "", enode),
                "parameters": enode.get("parameters"),
                "parameter_tokens": item["expr"].param_order,
            })
        peak_i = max(range(len(out_flux)), key=lambda k: abs(out_flux[k])) if out_flux else None
        return {
            "available": True,
            "slug": slug,
            "module": module_name,
            "row_index": row_index,
            "substrate": node.get("substrate"),
            "products": node.get("products"),
            "kinetic_law": node.get("kinetic_law"),
            "law_definition": node.get("law_definition"),
            "law_source_module": node.get("law_source_module"),
            "time_label": tlabel or "time_h",
            "time": out_t,
            "flux": out_flux,
            "n_points": len(out_t),
            "species_used": species_needed,
            "trajectory_sources": sources,
            "effective_reactions": reactions_detail,
            "used_linking_overrides": bool(overridden),
            "override_count": len(compiled) if overridden else 0,
            "arrow": {
                "type": str(edge_type or ""),
                "species": str(edge_species or ""),
            },
            "peak": {
                "time": out_t[peak_i],
                "value": out_flux[peak_i],
            } if peak_i is not None else None,
            "method": (
                "Rate-law flux evaluated from population-mean species trajectories and the run’s "
                "parameter values (mutations, treatment and time-dependent input curves applied)."
                + (" Module row is overridden in the combined model; flux is the sum of the %d effective linking reaction(s)." % len(compiled) if overridden else "")
            ),
        }
    except FluxUnavailable as e:
        return {
            "available": False,
            "reason": str(e),
            "module": module_name,
            "row_index": row_index,
        }
    except Exception as e:  # noqa: BLE001
        return {
            "available": False,
            "reason": "Could not evaluate flux: %s" % e,
            "module": module_name,
            "row_index": row_index,
        }
