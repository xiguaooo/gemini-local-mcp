"""WebSocket daemon connecting the local agent to the Cloudflare Worker MCP server."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
from typing import Any, Callable

import websockets

import config
import tools_computer
import tools_fs
import tools_terminal

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("local-agent")

TOOL_REGISTRY: dict[str, Callable[..., Any]] = {
    # Filesystem tools
    "read_file": tools_fs.read_file,
    "write_file": tools_fs.write_file,
    "edit_file": tools_fs.edit_file,
    "list_directory": tools_fs.list_directory,
    "search_files": tools_fs.search_files,
    # Terminal tools
    "run_command": tools_terminal.run_command,
    "confirm_command": tools_terminal.confirm_command,
    # Computer-use tools
    "get_screen_info": tools_computer.get_screen_info,
    "screenshot": tools_computer.screenshot,
    "mouse_click": tools_computer.mouse_click,
    "mouse_move": tools_computer.mouse_move,
    "mouse_drag": tools_computer.mouse_drag,
    "mouse_scroll": tools_computer.mouse_scroll,
    "keyboard_type": tools_computer.keyboard_type,
    "keyboard_hotkey": tools_computer.keyboard_hotkey,
}


async def _dispatch_tool(tool_name: str, arguments: dict[str, Any]) -> Any:
    handler = TOOL_REGISTRY.get(tool_name)
    if handler is None:
        raise ValueError(f"Unknown tool: '{tool_name}'")

    if inspect.iscoroutinefunction(handler):
        return await handler(**arguments)
    return await asyncio.to_thread(handler, **arguments)


async def _handle_message(ws: Any, raw_message: str) -> None:
    try:
        payload = json.loads(raw_message)
    except json.JSONDecodeError as exc:
        logger.warning("Received invalid JSON: %s", exc)
        return

    msg_type = payload.get("type")
    if msg_type == "ping":
        await ws.send(json.dumps({"type": "pong"}))
        return

    if msg_type != "tool_call":
        logger.debug("Ignoring message type: %s", msg_type)
        return

    call_id = payload.get("id")
    tool_name = payload.get("tool", "")
    arguments = payload.get("arguments") or payload.get("args") or {}

    logger.info("Executing tool '%s' (id=%s)", tool_name, call_id)
    try:
        result = await _dispatch_tool(tool_name, arguments)
        response = {"type": "tool_result", "id": call_id, "result": result}
    except Exception as exc:
        logger.exception("Tool '%s' failed (id=%s)", tool_name, call_id)
        response = {"type": "tool_error", "id": call_id, "error": str(exc)}

    await ws.send(json.dumps(response))


async def _connect_and_serve() -> None:
    if not config.WORKER_WS_URL:
        raise RuntimeError("WORKER_WS_URL is not configured in environment.")

    headers = {}
    if config.AGENT_SECRET:
        headers["Authorization"] = f"Bearer {config.AGENT_SECRET}"

    connect_kwargs: dict[str, Any] = {
        "ping_interval": 20,
        "ping_timeout": 20,
        "max_size": 16 * 1024 * 1024,
    }
    # websockets >= 13 uses additional_headers; 12.x uses extra_headers
    sig = inspect.signature(websockets.connect)
    if "additional_headers" in sig.parameters:
        connect_kwargs["additional_headers"] = headers
    else:
        connect_kwargs["extra_headers"] = headers

    backoff = 1.0
    max_backoff = 60.0

    while True:
        try:
            logger.info("Connecting to %s ...", config.WORKER_WS_URL)
            async with websockets.connect(config.WORKER_WS_URL, **connect_kwargs) as ws:
                logger.info("Connected to Worker WebSocket.")
                backoff = 1.0
                async for raw_message in ws:
                    if isinstance(raw_message, bytes):
                        raw_message = raw_message.decode("utf-8", errors="replace")
                    asyncio.create_task(_handle_message(ws, raw_message))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("WebSocket disconnected (%s). Reconnecting in %.1fs...", exc, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, max_backoff)


def main() -> None:
    try:
        asyncio.run(_connect_and_serve())
    except KeyboardInterrupt:
        logger.info("Local agent stopped by user.")


if __name__ == "__main__":
    main()
