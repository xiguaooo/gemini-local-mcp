"""Async terminal execution tools with security policy interception and confirmation."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import config
import security

MAX_OUTPUT_CHARS = 100_000


def _truncate(text: str) -> str:
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    return text[:MAX_OUTPUT_CHARS] + f"\n... [truncated {len(text) - MAX_OUTPUT_CHARS} chars]"


async def _execute_shell(command: str, cwd: str, timeout: int) -> dict[str, Any]:
    proc = await asyncio.create_subprocess_shell(
        command,
        cwd=cwd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_bytes, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
            await proc.wait()
        except ProcessLookupError:
            pass
        return {
            "status": "error",
            "error": f"Command timed out after {timeout}s.",
            "exit_code": -1,
            "stdout": "",
            "stderr": "",
        }

    return {
        "status": "ok",
        "exit_code": proc.returncode,
        "stdout": _truncate(stdout_bytes.decode("utf-8", errors="replace")),
        "stderr": _truncate(stderr_bytes.decode("utf-8", errors="replace")),
    }


async def run_command(
    command: str,
    cwd: str | None = None,
    timeout: int | None = None,
) -> dict[str, Any]:
    """Analyze a shell command for safety; execute or return confirmation_required."""
    effective_timeout = int(timeout) if timeout is not None else config.COMMAND_TIMEOUT
    target_cwd = cwd if cwd is not None else str(Path.home())

    requires_confirmation, risk_level, reason = security.analyze_command(command, target_cwd)
    _, resolved_cwd, _ = security.validate_path(target_cwd)
    cwd_str = str(resolved_cwd) if resolved_cwd is not None else target_cwd

    if requires_confirmation:
        pending = security.confirmation_store.create(
            command=command,
            cwd=cwd_str,
            reason=reason,
            risk_level=risk_level,
        )
        return {
            "status": "confirmation_required",
            "confirmation_id": pending.confirmation_id,
            "command": pending.command,
            "cwd": pending.cwd,
            "risk_level": pending.risk_level,
            "reason": pending.reason,
            "message": "该命令被安全策略拦截，需要用户确认后才能执行。请向用户展示命令与风险原因，用户同意后再调用 confirm_command。",
        }

    return await _execute_shell(command, cwd_str, effective_timeout)


async def confirm_command(
    confirmation_id: str,
    approved: bool,
    timeout: int | None = None,
) -> dict[str, Any]:
    """Execute or cancel a previously intercepted command by confirmation_id."""
    if not approved:
        security.confirmation_store.consume(confirmation_id)
        return {"status": "cancelled", "confirmation_id": confirmation_id}

    pending = security.confirmation_store.consume(confirmation_id)
    if pending is None:
        return {
            "status": "error",
            "error": f"Confirmation '{confirmation_id}' not found or expired.",
        }

    # Re-validate cwd before executing
    cwd_ok, resolved_cwd, cwd_err = security.validate_path(pending.cwd)
    if not cwd_ok or resolved_cwd is None:
        return {"status": "error", "error": cwd_err}

    effective_timeout = int(timeout) if timeout is not None else config.COMMAND_TIMEOUT
    return await _execute_shell(pending.command, str(resolved_cwd), effective_timeout)
