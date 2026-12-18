"""Sandboxed filesystem tools enforcing security.validate_path."""

from __future__ import annotations

import fnmatch
import os
from pathlib import Path
from typing import Any

import security

MAX_READ_BYTES = 512 * 1024  # 512 KB cap per read_file call
SKIP_SEARCH_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv"}


def read_file(path: str, offset: int = 0, limit: int = 500) -> dict[str, Any]:
    """Read a text file with line numbers, respecting offset, limit, and size cap."""
    ok, resolved, err = security.validate_path(path)
    if not ok or resolved is None:
        return {"status": "error", "error": err}

    if not resolved.exists():
        return {"status": "error", "error": f"File not found: {resolved}"}
    if not resolved.is_file():
        return {"status": "error", "error": f"Path is not a regular file: {resolved}"}

    offset = max(0, int(offset))
    limit = max(1, min(int(limit), 2000))

    try:
        file_size = resolved.stat().st_size
        lines: list[str] = []
        total_lines = 0
        bytes_collected = 0
        truncated_by_size = False

        with resolved.open("r", encoding="utf-8", errors="replace") as fh:
            for idx, line in enumerate(fh):
                total_lines = idx + 1
                if idx < offset:
                    continue
                if len(lines) >= limit:
                    continue
                line_bytes = len(line.encode("utf-8", errors="replace"))
                if bytes_collected + line_bytes > MAX_READ_BYTES:
                    truncated_by_size = True
                    break
                bytes_collected += line_bytes
                clean_line = line.rstrip("\r\n")
                lines.append(f"{idx + 1}: {clean_line}")

        return {
            "status": "ok",
            "path": str(resolved),
            "offset": offset,
            "limit": limit,
            "total_lines": total_lines,
            "file_size_bytes": file_size,
            "truncated": truncated_by_size or (offset + len(lines) < total_lines),
            "content": "\n".join(lines),
        }
    except OSError as exc:
        return {"status": "error", "error": f"Failed to read file: {exc}"}


def write_file(path: str, content: str, append: bool = False) -> dict[str, Any]:
    """Write or append text content to a file inside permitted roots."""
    ok, resolved, err = security.validate_path(path)
    if not ok or resolved is None:
        return {"status": "error", "error": err}

    try:
        resolved.parent.mkdir(parents=True, exist_ok=True)
        mode = "a" if append else "w"
        with resolved.open(mode, encoding="utf-8") as fh:
            fh.write(content)
        return {
            "status": "ok",
            "path": str(resolved),
            "mode": "append" if append else "overwrite",
            "bytes_written": len(content.encode("utf-8")),
        }
    except OSError as exc:
        return {"status": "error", "error": f"Failed to write file: {exc}"}


def edit_file(path: str, old_text: str, new_text: str) -> dict[str, Any]:
    """Replace an exact text occurrence in a file inside permitted roots."""
    ok, resolved, err = security.validate_path(path)
    if not ok or resolved is None:
        return {"status": "error", "error": err}

    if not resolved.exists() or not resolved.is_file():
        return {"status": "error", "error": f"File not found: {resolved}"}

    if not old_text:
        return {"status": "error", "error": "old_text must be a non-empty string."}

    try:
        original = resolved.read_text(encoding="utf-8")
        count = original.count(old_text)
        if count == 0:
            return {"status": "error", "error": "old_text not found in file."}
        if count > 1:
            return {
                "status": "error",
                "error": f"old_text matched {count} times; provide a more specific snippet to avoid ambiguity.",
            }

        updated = original.replace(old_text, new_text, 1)
        resolved.write_text(updated, encoding="utf-8")
        return {
            "status": "ok",
            "path": str(resolved),
            "replacements": 1,
        }
    except OSError as exc:
        return {"status": "error", "error": f"Failed to edit file: {exc}"}


def list_directory(path: str, max_entries: int = 200) -> dict[str, Any]:
    """List directory contents inside permitted roots."""
    ok, resolved, err = security.validate_path(path)
    if not ok or resolved is None:
        return {"status": "error", "error": err}

    if not resolved.exists():
        return {"status": "error", "error": f"Directory not found: {resolved}"}
    if not resolved.is_dir():
        return {"status": "error", "error": f"Path is not a directory: {resolved}"}

    max_entries = max(1, min(int(max_entries), 1000))

    try:
        raw_entries = list(resolved.iterdir())
        raw_entries.sort(key=lambda p: (not p.is_dir(), p.name.lower()))

        entries: list[dict[str, Any]] = []
        for entry in raw_entries[:max_entries]:
            item: dict[str, Any] = {
                "name": entry.name,
                "type": "dir" if entry.is_dir() else ("symlink" if entry.is_symlink() else "file"),
            }
            if entry.is_file():
                try:
                    item["size"] = entry.stat().st_size
                except OSError:
                    item["size"] = None
            entries.append(item)

        return {
            "status": "ok",
            "path": str(resolved),
            "count": len(entries),
            "total_entries": len(raw_entries),
            "truncated": len(raw_entries) > max_entries,
            "entries": entries,
        }
    except OSError as exc:
        return {"status": "error", "error": f"Failed to list directory: {exc}"}


def search_files(path: str, pattern: str, max_results: int = 100) -> dict[str, Any]:
    """Recursively search for files matching a glob/substring pattern inside permitted roots."""
    ok, resolved, err = security.validate_path(path)
    if not ok or resolved is None:
        return {"status": "error", "error": err}

    if not resolved.exists() or not resolved.is_dir():
        return {"status": "error", "error": f"Directory not found: {resolved}"}

    max_results = max(1, min(int(max_results), 500))
    matches: list[str] = []
    truncated = False

    has_glob = any(ch in pattern for ch in "*?[]")
    pat_lower = pattern.lower()

    try:
        for dirpath, dirnames, filenames in os.walk(resolved, followlinks=False):
            # Prune noisy directories unless explicitly inside them
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_SEARCH_DIRS)
            for name in sorted(filenames):
                full_path = Path(dirpath) / name
                rel_path = str(full_path.relative_to(resolved))
                if has_glob:
                    matched = fnmatch.fnmatch(name, pattern) or fnmatch.fnmatch(rel_path, pattern)
                else:
                    matched = pat_lower in name.lower() or pat_lower in rel_path.lower()

                if matched:
                    # Verify symlink/path stays inside permitted roots
                    item_ok, _, _ = security.validate_path(str(full_path))
                    if item_ok:
                        matches.append(str(full_path))
                        if len(matches) >= max_results:
                            truncated = True
                            break
            if truncated:
                break

        return {
            "status": "ok",
            "root": str(resolved),
            "pattern": pattern,
            "count": len(matches),
            "truncated": truncated,
            "matches": matches,
        }
    except OSError as exc:
        return {"status": "error", "error": f"Failed to search files: {exc}"}
