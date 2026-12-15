#!/usr/bin/env python3
"""CLI wrapper: import all bulk + spatial outputs into data/results/ (see importer.py)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import importer

if __name__ == "__main__":
    importer.main()
