"""Security sandbox for path validation, command risk analysis, and confirmation state."""

from __future__ import annotations

import os
import re
import shlex
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

import config

CONFIRMATION_TTL_SECONDS = 300

# Dangerous command patterns: (compiled_regex, risk_level, human_reason)
DANGEROUS_COMMAND_PATTERNS: list[tuple[re.Pattern[str], str, str]] = [
    (
        re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:"),
        "critical",
        "Fork bomb pattern detected",
    ),
    (
        re.compile(r"\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\b|--recursive\b|--force\b)", re.IGNORECASE),
        "critical",
        "Recursive or forced file deletion (rm -r / rm -f)",
    ),
    (
        re.compile(r"\b(?:sudo|su)\b(?:\s|$)", re.IGNORECASE),
        "critical",
        "Privilege escalation command (sudo/su)",
    ),
    (
        re.compile(r"\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|diskutil)\b", re.IGNORECASE),
        "critical",
        "Disk formatting or partitioning utility",
    ),
    (
        re.compile(r"\bdd\s+.*\bof=", re.IGNORECASE),
        "critical",
        "Raw block/device write via dd",
    ),
    (
        re.compile(r"\b(?:dd)\b(?:\s|$)", re.IGNORECASE),
        "high",
        "Low-level disk/data copy utility (dd)",
    ),
    (
        re.compile(r"\b(?:chmod|chown)\s+(?:-[a-zA-Z]*R|--recursive)\b", re.IGNORECASE),
        "high",
        "Recursive permission or ownership modification",
    ),
    (
        re.compile(r"\b(?:shutdown|reboot|halt|poweroff)\b", re.IGNORECASE),
        "critical",
        "System power/reboot command",
    ),
    (
        re.compile(r"\bkill\s+-9\b|\bpkill\b|\bkillall\b", re.IGNORECASE),
        "high",
        "Forceful process termination",
    ),
    (
        re.compile(r"\b(?:curl|wget)\b[^|]*\|\s*(?:ba)?sh\b", re.IGNORECASE),
        "critical",
        "Remote script piped directly to shell",
    ),
    (
        re.compile(r"\beval\s+", re.IGNORECASE),
        "high",
        "Dynamic shell evaluation (eval)",
    ),
    (
        re.compile(r"\bgit\s+push\b.*(?:--force|-f\b|--force-with-lease)", re.IGNORECASE),
        "high",
        "Force push to Git remote",
    ),
    (
        re.compile(r"\bgit\s+reset\s+--hard\b", re.IGNORECASE),
        "high",
        "Hard Git reset that discards uncommitted changes",
    ),
    (
        re.compile(r"\blaunchctl\b", re.IGNORECASE),
        "high",
        "macOS service/daemon control (launchctl)",
    ),
    (
        re.compile(r">\s*/dev/(?!null\b)", re.IGNORECASE),
        "critical",
        "Output redirection to a device file under /dev/",
    ),
]

# Regex to catch absolute/home/relative path-like tokens inside raw shell strings
_PATH_TOKEN_RE = re.compile(r"(?:^|[\s=\"'(:])((?:~|/)[^\s\"'`;|&><)]+|\.\./[^\s\"'`;|&><)]*)")

# Benign system device / pseudo-files commonly used in safe commands
_BENIGN_SYSTEM_PATHS = {"/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"}


def validate_path(path_str: str) -> tuple[bool, Path | None, str]:
    """Validate that a path resolves inside ALLOWED_ROOTS (Home + external drives).

    Returns (is_valid, resolved_path, error_message).
    """
    if not path_str or not isinstance(path_str, str):
        return False, None, "Path must be a non-empty string."

    try:
        expanded = os.path.expanduser(path_str.strip())
        resolved = Path(os.path.realpath(expanded))
    except OSError as exc:
        return False, None, f"Failed to resolve path '{path_str}': {exc}"

    allowed_roots = config.get_allowed_roots()
    for root in allowed_roots:
        if resolved == root or resolved.is_relative_to(root):
            return True, resolved, ""

    roots_preview = ", ".join(str(r) for r in allowed_roots)
    return (
        False,
        None,
        (
            f"Access denied: '{path_str}' (resolved to '{resolved}') is outside permitted directories. "
            f"Only the Home directory and mounted external drives are permitted ({roots_preview})."
        ),
    )


def _extract_path_candidates(command: str, cwd_path: Path) -> list[str]:
    """Extract path-like tokens from a shell command for boundary checking."""
    candidates: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        cleaned = tok.strip("\"'`,;)")
        if not cleaned or cleaned in seen:
            return
        if cleaned.startswith(("http://", "https://", "ws://", "wss://", "ssh://")):
            return
        if cleaned.startswith("/") or cleaned.startswith("~") or cleaned.startswith("../") or cleaned == "..":
            seen.add(cleaned)
            candidates.append(cleaned)

    try:
        tokens = shlex.split(command)
    except ValueError:
        tokens = command.split()

    for token in tokens:
        # Handle flag=value like --config=/etc/passwd
        if "=" in token and not token.startswith("="):
            _, val = token.split("=", 1)
            _add(val)
        _add(token)

    for match in _PATH_TOKEN_RE.finditer(command):
        _add(match.group(1))

    # Resolve relative '..' tokens against cwd_path
    resolved_candidates: list[str] = []
    for cand in candidates:
        if cand.startswith(".."):
            resolved_candidates.append(str(cwd_path / cand))
        else:
            resolved_candidates.append(cand)
    return resolved_candidates


def analyze_command(command: str, cwd: str | None = None) -> tuple[bool, str, str]:
    """Analyze a shell command and its working directory for security risks.

    Returns (requires_confirmation, risk_level, reason).
    """
    if not command or not command.strip():
        return True, "medium", "Empty command."

    target_cwd = cwd if cwd is not None else str(Path.home())
    cwd_ok, resolved_cwd, cwd_err = validate_path(target_cwd)
    if not cwd_ok or resolved_cwd is None:
        return True, "critical", cwd_err

    reasons: list[str] = []
    highest_risk = "low"
    risk_rank = {"low": 0, "medium": 1, "high": 2, "critical": 3}

    def _bump(level: str, msg: str) -> None:
        nonlocal highest_risk
        if risk_rank.get(level, 0) > risk_rank.get(highest_risk, 0):
            highest_risk = level
        if msg not in reasons:
            reasons.append(msg)

    # 1. Check dangerous command patterns
    for pattern, level, reason in DANGEROUS_COMMAND_PATTERNS:
        if pattern.search(command):
            _bump(level, reason)

    # 2. Check path-like tokens against ALLOWED_ROOTS
    for candidate in _extract_path_candidates(command, resolved_cwd):
        real_cand = os.path.realpath(os.path.expanduser(candidate))
        if real_cand in _BENIGN_SYSTEM_PATHS:
            continue
        ok, _, _ = validate_path(candidate)
        if not ok:
            _bump(
                "high",
                f"Command references path outside permitted directories: '{candidate}'",
            )

    if reasons:
        return True, highest_risk, "; ".join(reasons)

    return False, "low", ""


@dataclass
class PendingCommand:
    confirmation_id: str
    command: str
    cwd: str
    reason: str
    risk_level: str
    expires_at: float


class ConfirmationStore:
    """In-memory store for pending user-confirmed commands with 300s TTL."""

    def __init__(self, ttl_seconds: int = CONFIRMATION_TTL_SECONDS) -> None:
        self._ttl = ttl_seconds
        self._items: dict[str, PendingCommand] = {}

    def _purge_expired(self) -> None:
        now = time.time()
        expired = [cid for cid, item in self._items.items() if item.expires_at <= now]
        for cid in expired:
            del self._items[cid]

    def create(self, command: str, cwd: str, reason: str, risk_level: str) -> PendingCommand:
        self._purge_expired()
        cid = uuid.uuid4().hex[:12]
        pending = PendingCommand(
            confirmation_id=cid,
            command=command,
            cwd=cwd,
            reason=reason,
            risk_level=risk_level,
            expires_at=time.time() + self._ttl,
        )
        self._items[cid] = pending
        return pending

    def consume(self, confirmation_id: str) -> PendingCommand | None:
        self._purge_expired()
        pending = self._items.pop(confirmation_id, None)
        if pending is None or pending.expires_at <= time.time():
            return None
        return pending


confirmation_store = ConfirmationStore()
