#!/usr/bin/env python3
"""Make a screened-rerun spatial config from an existing config:
- runname += '_scr'
- outdir = $BCELLAPP_SPATIAL_SCREENED_OUT (default: outputs_screened)
- screen_autonomous = true (explicit)
Usage: make_scr_config.py <in.jl> <out.jl>
"""
import os
import re
import sys

src, dst = sys.argv[1], sys.argv[2]
OUT_DIR = os.environ.get("BCELLAPP_SPATIAL_SCREENED_OUT", "outputs_screened")
with open(src, encoding="utf-8") as f:
    txt = f.read()

m = re.search(r'"runname"\s*=>\s*"([^"]+)"', txt)
assert m, f"no runname in {src}"
newname = m.group(1) + "_scr"
txt = txt[:m.start(1)] + newname + txt[m.end(1):]

if '"outdir"' in txt:
    txt = re.sub(r'"outdir"\s*=>\s*"[^"]*"', lambda _m: '"outdir" => ' + repr(OUT_DIR).replace("'", '"'), txt, count=1)
else:
    txt = txt.replace('cfg = Dict(', 'cfg = Dict(\n  "outdir" => ' + repr(OUT_DIR).replace("'", '"') + ',', 1)

if '"screen_autonomous"' in txt:
    txt = re.sub(r'"screen_autonomous"\s*=>\s*(true|false)', '"screen_autonomous" => true', txt, count=1)
else:
    txt = txt.replace('cfg = Dict(', 'cfg = Dict(\n  "screen_autonomous" => true,', 1)

with open(dst, "w", encoding="utf-8") as f:
    f.write(txt)
print(f"{src} -> {dst} runname={newname}")
