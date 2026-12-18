"""Configuration loader and dynamic ALLOWED_ROOTS calculation for local-agent."""

from __future__ import annotations

import os
import platform
import string
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

WORKER_WS_URL: str = os.getenv("WORKER_WS_URL", "").strip()
WORKER_HTTP_URL: str = os.getenv("WORKER_HTTP_URL", "").strip().rstrip("/")
AGENT_SECRET: str = os.getenv("AGENT_SECRET", "").strip()
EXTRA_ALLOWED_DIRS_RAW: str = os.getenv("EXTRA_ALLOWED_DIRS", "").strip()


def _parse_int_env(name: str, default: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on"}


SCREENSHOT_MAX_WIDTH: int = _parse_int_env("SCREENSHOT_MAX_WIDTH", 1440)
COMMAND_TIMEOUT: int = _parse_int_env("COMMAND_TIMEOUT", 30)
PYAUTOGUI_FAILSAFE: bool = _parse_bool_env("PYAUTOGUI_FAILSAFE", True)


def _parse_extra_dirs(raw: str) -> list[Path]:
    if not raw:
        return []
    paths: list[Path] = []
    for item in raw.split(","):
        cleaned = item.strip()
        if not cleaned:
            continue
        expanded = os.path.expanduser(cleaned)
        resolved = Path(os.path.realpath(expanded))
        if resolved.exists():
            paths.append(resolved)
    return paths


def get_allowed_roots() -> list[Path]:
    """Dynamically compute permitted root directories for file & command access."""
    roots: list[Path] = []
    seen: set[Path] = set()

    def _add(p: Path) -> None:
        resolved = Path(os.path.realpath(p))
        if resolved not in seen:
            seen.add(resolved)
            roots.append(resolved)

    # 1. Always include user's Home directory
    _add(Path.home().resolve())

    # 2. OS-specific external / mounted drives
    system = platform.system()

    if system == "Darwin":
        volumes_dir = Path("/Volumes")
        if volumes_dir.is_dir():
            for entry in volumes_dir.iterdir():
                try:
                    real = os.path.realpath(entry)
                    # Exclude symlink to '/' (e.g. Macintosh HD -> /)
                    if real != "/" and Path(real).is_dir():
                        _add(Path(real))
                except OSError:
                    continue

    elif system == "Linux":
        for base in (Path("/media"), Path("/mnt")):
            if base.is_dir():
                for entry in base.iterdir():
                    try:
                        if entry.is_dir():
                            _add(entry)
                    except OSError:
                        continue

    elif system == "Windows":
        system_drive = os.environ.get("SystemDrive", "C:").upper().rstrip("\\")
        for letter in string.ascii_uppercase:
            drive_str = f"{letter}:"
            if drive_str == system_drive:
                continue
            drive_path = Path(f"{drive_str}\\")
            if drive_path.exists():
                _add(drive_path)

    # 3. Extra user-configured directories
    for extra in _parse_extra_dirs(EXTRA_ALLOWED_DIRS_RAW):
        _add(extra)

    return roots


ALLOWED_ROOTS: list[Path] = get_allowed_roots()
