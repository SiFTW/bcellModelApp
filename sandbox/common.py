"""Shared archive helpers for the optional bcellModelApp Julia sandbox.

The web app packages job inputs as a small uncompressed tar archive.  The
spawner injects it into a per-job Docker volume inside a network-isolated
container, and output files are returned as a sanitized tar archive.
No function here trusts archive member paths or member types.
"""
from __future__ import annotations

import io
import os
import posixpath
import tarfile

UID = 10001
GID = 10001
MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_INPUT_FILES = 5000
MAX_OUTPUT_BYTES = 512 * 1024 * 1024
MAX_OUTPUT_FILES = 10000


def safe_relpath(name):
    """Return a normalized relative POSIX path or raise ValueError."""
    raw = str(name or "").replace("\\", "/")
    if not raw or raw.startswith("/") or raw.startswith("./") or raw == ".":
        raise ValueError("unsafe archive path: %r" % (name,))
    norm = posixpath.normpath(raw)
    if norm in ("", ".") or norm.startswith("../") or norm == ".." or norm.startswith("/"):
        raise ValueError("unsafe archive path: %r" % (name,))
    if "\x00" in norm:
        raise ValueError("invalid archive path")
    return norm


def _add_dir(tf, rel, uid=UID, gid=GID):
    rel = str(rel or "").strip("/")
    if not rel or rel == ".":
        return
    if rel in tf.getnames():
        return
    parent = posixpath.dirname(rel)
    if parent and parent != ".":
        _add_dir(tf, parent, uid=uid, gid=gid)
    ti = tarfile.TarInfo(rel)
    ti.type = tarfile.DIRTYPE
    ti.mode = 0o755
    ti.uid = uid
    ti.gid = gid
    ti.mtime = 0
    tf.addfile(ti)


def validate_input_archive(data, max_bytes=MAX_INPUT_BYTES, max_files=MAX_INPUT_FILES):
    """Validate an input tar and return {normalized_name: bytes}."""
    if len(data) > max_bytes:
        raise ValueError("input archive too large (%d > %d bytes)" % (len(data), max_bytes))
    files = {}
    total = 0
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
            for member in tf.getmembers():
                if member.isdir():
                    safe_relpath(member.name)
                    continue
                if not member.isfile():
                    raise ValueError("input archive may contain only regular files and directories")
                rel = safe_relpath(member.name)
                if len(files) >= max_files:
                    raise ValueError("too many input files (maximum %d)" % max_files)
                total += member.size
                if total > max_bytes:
                    raise ValueError("input archive expands beyond maximum size")
                extracted = tf.extractfile(member)
                files[rel] = extracted.read() if extracted is not None else b""
    except tarfile.TarError as e:
        raise ValueError("invalid input archive: %s" % e)
    return files


def build_input_archive(files, uid=UID, gid=GID, mode=0o600):
    """Build an uncompressed tar from {relative_name: bytes|str}."""
    if not isinstance(files, dict):
        raise ValueError("files must be a dict")
    buf = io.BytesIO()
    seen = set()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for raw_name in sorted(files):
            rel = safe_relpath(raw_name)
            if rel in seen:
                raise ValueError("duplicate archive entry: %s" % rel)
            seen.add(rel)
            _add_dir(tf, posixpath.dirname(rel), uid=uid, gid=gid)
            data = files[raw_name]
            if isinstance(data, str):
                data = data.encode("utf-8")
            elif not isinstance(data, (bytes, bytearray)):
                raise ValueError("file content must be bytes or str: %s" % rel)
            data = bytes(data)
            ti = tarfile.TarInfo(rel)
            ti.size = len(data)
            ti.mode = mode
            ti.uid = uid
            ti.gid = gid
            ti.mtime = 0
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def _strip_output_prefix(names):
    """Docker's archive endpoint for /work/output normally prefixes paths with output/."""
    cleaned = []
    for raw in names:
        n = raw.replace("\\", "/")
        while n.startswith("./"):
            n = n[2:]
        n = n.lstrip("/")
        cleaned.append(n)
    if any(n == "output" or n.startswith("output/") for n in cleaned):
        stripped = []
        for n in cleaned:
            if n == "output":
                stripped.append("")
            elif n.startswith("output/"):
                stripped.append(n[len("output/"):])
            else:
                stripped.append(n)
        cleaned = stripped
    return cleaned


def sanitize_output_tar(raw, max_bytes=MAX_OUTPUT_BYTES, max_files=MAX_OUTPUT_FILES, prefix="output"):
    """Repack a Docker output archive using only safe directories and regular files.

    Returns a cleaned tar archive (bytes) with paths relative to the requested
    output directory, stripping Docker's leading ``output/`` prefix when present.
    """
    if len(raw) > max_bytes:
        raise ValueError("output archive too large (%d > %d bytes)" % (len(raw), max_bytes))
    src = io.BytesIO(raw)
    out = io.BytesIO()
    total = 0
    count = 0
    seen = set()
    try:
        with tarfile.open(fileobj=src, mode="r:*") as rtf, tarfile.open(fileobj=out, mode="w") as wtf:
            for member in rtf.getmembers():
                if not (member.isfile() or member.isdir()):
                    raise ValueError("output archive contains unsupported member type: %s" % member.name)
                name = member.name.replace("\\", "/")
                while name.startswith("./"):
                    name = name[2:]
                name = name.lstrip("/")
                if prefix and (name == prefix or name.startswith(prefix + "/")):
                    name = "" if name == prefix else name[len(prefix) + 1:]
                if not name:
                    continue
                rel = safe_relpath(name)
                if member.isdir():
                    if rel in seen:
                        continue
                    seen.add(rel)
                    _add_dir(wtf, rel)
                    continue
                if rel in seen:
                    raise ValueError("duplicate output path: %s" % rel)
                seen.add(rel)
                count += 1
                if count > max_files:
                    raise ValueError("too many output files (maximum %d)" % max_files)
                total += member.size
                if total > max_bytes:
                    raise ValueError("output files exceed maximum size (%d bytes)" % max_bytes)
                extracted = rtf.extractfile(member)
                data = extracted.read() if extracted is not None else b""
                if len(data) != member.size:
                    raise ValueError("truncated output member: %s" % rel)
                _add_dir(wtf, posixpath.dirname(rel))
                ti = tarfile.TarInfo(rel)
                ti.size = len(data)
                ti.mode = 0o644
                ti.uid = UID
                ti.gid = GID
                ti.mtime = 0
                wtf.addfile(ti, io.BytesIO(data))
    except tarfile.TarError as e:
        raise ValueError("invalid output archive: %s" % e)
    return out.getvalue()


def extract_tar_bytes(data, dest_dir, max_bytes=MAX_OUTPUT_BYTES, max_files=MAX_OUTPUT_FILES):
    """Safely extract regular files/dirs from a sanitized tar into dest_dir."""
    os.makedirs(dest_dir, exist_ok=True)
    dest_real = os.path.realpath(dest_dir)
    total = 0
    count = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
        for member in tf.getmembers():
            if not (member.isfile() or member.isdir()):
                raise ValueError("unsupported archive member: %s" % member.name)
            rel = safe_relpath(member.name)
            target = os.path.realpath(os.path.join(dest_real, rel))
            if target != dest_real and not target.startswith(dest_real + os.sep):
                raise ValueError("archive path escapes destination: %s" % member.name)
            if member.isdir():
                if os.path.islink(target):
                    raise ValueError("refusing symlink in output directory")
                os.makedirs(target, exist_ok=True)
                continue
            count += 1
            if count > max_files:
                raise ValueError("too many extracted files")
            total += member.size
            if total > max_bytes:
                raise ValueError("extracted files exceed maximum size")
            if os.path.islink(target):
                raise ValueError("refusing symlink target: %s" % rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            # Re-check after parent creation in case anything was replaced by a link.
            parent_real = os.path.realpath(os.path.dirname(target))
            if parent_real != dest_real and not parent_real.startswith(dest_real + os.sep):
                raise ValueError("archive parent escapes destination")
            extracted = tf.extractfile(member)
            tmp = target + ".tmp-%d" % os.getpid()
            with open(tmp, "wb") as f:
                if extracted is not None:
                    while True:
                        chunk = extracted.read(1024 * 1024)
                        if not chunk:
                            break
                        f.write(chunk)
            os.replace(tmp, target)
