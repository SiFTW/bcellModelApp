#!/usr/bin/env python3
"""Make a screened-rerun spatial config from an existing config:
- runname += '_scr'
- outdir = /home/simon/spatialBcellModel/outputs_screened
- screen_autonomous = true (explicit)
Usage: make_scr_config.py <in.jl> <out.jl>
"""
import re
import sys

src, dst = sys.argv[1], sys.argv[2]
txt = open(src).read()

m = re.search(r'"runname"\s*=>\s*"([^"]+)"', txt)
assert m, f"no runname in {src}"
newname = m.group(1) + "_scr"
txt = txt[:m.start(1)] + newname + txt[m.end(1):]

if '"outdir"' in txt:
    txt = re.sub(r'"outdir"\s*=>\s*"[^"]*"', '"outdir" => "/home/simon/spatialBcellModel/outputs_screened"', txt, count=1)
else:
    txt = txt.replace('cfg = Dict(', 'cfg = Dict(\n  "outdir" => "/home/simon/spatialBcellModel/outputs_screened",', 1)

if '"screen_autonomous"' in txt:
    txt = re.sub(r'"screen_autonomous"\s*=>\s*(true|false)', '"screen_autonomous" => true', txt, count=1)
else:
    txt = txt.replace('cfg = Dict(', 'cfg = Dict(\n  "screen_autonomous" => true,', 1)

open(dst, "w").write(txt)
print(f"{src} -> {dst} runname={newname}")
