"""Computer-use tools: screen capture, coordinate mapping, mouse, and keyboard control."""

from __future__ import annotations

import base64
import io
import platform
from typing import Any

import aiohttp
from PIL import Image

import config


def _get_pyautogui() -> Any:
    import pyautogui

    pyautogui.FAILSAFE = config.PYAUTOGUI_FAILSAFE
    pyautogui.PAUSE = 0.05
    return pyautogui


def _get_mss() -> Any:
    import mss

    return mss


def _get_pyperclip() -> Any:
    import pyperclip

    return pyperclip


def _map_coordinates(
    x: float,
    y: float,
    screen_width: int | float | None = None,
    screen_height: int | float | None = None,
) -> tuple[int, int]:
    """Map coordinates from a scaled screenshot to logical screen coordinates."""
    if screen_width and screen_height and screen_width > 0 and screen_height > 0:
        pyautogui = _get_pyautogui()
        logical_w, logical_h = pyautogui.size()
        mapped_x = round(float(x) * (logical_w / float(screen_width)))
        mapped_y = round(float(y) * (logical_h / float(screen_height)))
        return mapped_x, mapped_y
    return round(float(x)), round(float(y))


def get_screen_info() -> dict[str, Any]:
    """Return monitor list, logical screen resolution, and display scale factor."""
    mss = _get_mss()
    pyautogui = _get_pyautogui()

    logical_w, logical_h = pyautogui.size()
    with mss.mss() as sct:
        monitors = []
        for idx, mon in enumerate(sct.monitors):
            if idx == 0:
                continue  # index 0 is the combined virtual bounding box
            monitors.append(
                {
                    "index": idx,
                    "left": mon["left"],
                    "top": mon["top"],
                    "width": mon["width"],
                    "height": mon["height"],
                }
            )
        primary = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
        scale_factor = round(primary["width"] / logical_w, 4) if logical_w else 1.0

    return {
        "status": "ok",
        "logical_width": logical_w,
        "logical_height": logical_h,
        "scale_factor": scale_factor,
        "monitors": monitors,
    }


async def screenshot(
    monitor_index: int = 1,
    region: dict[str, int] | list[int] | None = None,
    max_width: int | None = None,
) -> dict[str, Any]:
    """Capture screen, resize if needed, upload to Worker, and return metadata + base64."""
    mss = _get_mss()
    target_max_width = max_width if max_width is not None else config.SCREENSHOT_MAX_WIDTH

    with mss.mss() as sct:
        if region is not None:
            if isinstance(region, dict):
                capture_area = {
                    "left": int(region["left"]),
                    "top": int(region["top"]),
                    "width": int(region["width"]),
                    "height": int(region["height"]),
                }
            else:
                capture_area = {
                    "left": int(region[0]),
                    "top": int(region[1]),
                    "width": int(region[2]),
                    "height": int(region[3]),
                }
        else:
            if monitor_index < 0 or monitor_index >= len(sct.monitors):
                return {
                    "status": "error",
                    "error": f"Invalid monitor_index {monitor_index}; available: 1..{len(sct.monitors) - 1}",
                }
            capture_area = sct.monitors[monitor_index]

        raw = sct.grab(capture_area)
        img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")

    original_width, original_height = img.size

    if target_max_width and original_width > target_max_width:
        ratio = target_max_width / float(original_width)
        new_height = max(1, round(original_height * ratio))
        img = img.resize((target_max_width, new_height), Image.Resampling.LANCZOS)

    width, height = img.size
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    png_bytes = buf.getvalue()
    b64_str = base64.b64encode(png_bytes).decode("ascii")

    uploaded_url: str | None = None
    if config.WORKER_HTTP_URL:
        upload_endpoint = f"{config.WORKER_HTTP_URL}/api/screenshots"
        headers = {"Content-Type": "image/png"}
        if config.AGENT_SECRET:
            headers["Authorization"] = f"Bearer {config.AGENT_SECRET}"
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(upload_endpoint, data=png_bytes, headers=headers, timeout=15) as resp:
                    if 200 <= resp.status < 300:
                        payload = await resp.json(content_type=None)
                        if isinstance(payload, dict):
                            uploaded_url = payload.get("url")
        except Exception:
            uploaded_url = None

    return {
        "url": uploaded_url,
        "base64": b64_str,
        "mimeType": "image/png",
        "width": width,
        "height": height,
        "original_width": original_width,
        "original_height": original_height,
        "scale_factor": round(original_width / width, 4) if width else 1.0,
    }


def mouse_click(
    x: float,
    y: float,
    button: str = "left",
    clicks: int = 1,
    screen_width: int | float | None = None,
    screen_height: int | float | None = None,
) -> dict[str, Any]:
    """Click at (x, y), automatically mapping from scaled screenshot coordinates if provided."""
    pyautogui = _get_pyautogui()
    tx, ty = _map_coordinates(x, y, screen_width, screen_height)
    pyautogui.click(x=tx, y=ty, clicks=int(clicks), button=button)
    return {"status": "ok", "x": tx, "y": ty, "button": button, "clicks": int(clicks)}


def mouse_move(
    x: float,
    y: float,
    duration: float = 0.2,
    screen_width: int | float | None = None,
    screen_height: int | float | None = None,
) -> dict[str, Any]:
    """Move the mouse cursor to (x, y)."""
    pyautogui = _get_pyautogui()
    tx, ty = _map_coordinates(x, y, screen_width, screen_height)
    pyautogui.moveTo(tx, ty, duration=float(duration))
    return {"status": "ok", "x": tx, "y": ty}


def mouse_drag(
    start_x: float,
    start_y: float,
    end_x: float,
    end_y: float,
    duration: float = 0.4,
    button: str = "left",
    screen_width: int | float | None = None,
    screen_height: int | float | None = None,
) -> dict[str, Any]:
    """Drag from (start_x, start_y) to (end_x, end_y)."""
    pyautogui = _get_pyautogui()
    sx, sy = _map_coordinates(start_x, start_y, screen_width, screen_height)
    ex, ey = _map_coordinates(end_x, end_y, screen_width, screen_height)
    pyautogui.moveTo(sx, sy)
    pyautogui.dragTo(ex, ey, duration=float(duration), button=button)
    return {"status": "ok", "start": [sx, sy], "end": [ex, ey], "button": button}


def mouse_scroll(
    x: float | None = None,
    y: float | None = None,
    delta_x: int = 0,
    delta_y: int = 0,
    screen_width: int | float | None = None,
    screen_height: int | float | None = None,
) -> dict[str, Any]:
    """Scroll horizontally and/or vertically, optionally moving to (x, y) first."""
    pyautogui = _get_pyautogui()
    tx, ty = (None, None)
    if x is not None and y is not None:
        tx, ty = _map_coordinates(x, y, screen_width, screen_height)
        pyautogui.moveTo(tx, ty)

    if delta_y:
        pyautogui.scroll(int(delta_y), x=tx, y=ty)
    if delta_x and hasattr(pyautogui, "hscroll"):
        pyautogui.hscroll(int(delta_x), x=tx, y=ty)

    return {"status": "ok", "x": tx, "y": ty, "delta_x": int(delta_x), "delta_y": int(delta_y)}


def keyboard_type(text: str, interval: float = 0.02) -> dict[str, Any]:
    """Type text; uses clipboard paste for non-ASCII/CJK characters."""
    pyautogui = _get_pyautogui()
    has_non_ascii = any(ord(ch) > 127 for ch in text)

    if has_non_ascii:
        pyperclip = _get_pyperclip()
        pyperclip.copy(text)
        modifier = "command" if platform.system() == "Darwin" else "ctrl"
        pyautogui.hotkey(modifier, "v")
        method = "clipboard_paste"
    else:
        pyautogui.write(text, interval=float(interval))
        method = "direct_write"

    return {"status": "ok", "length": len(text), "method": method}


def keyboard_hotkey(keys: list[str]) -> dict[str, Any]:
    """Press a key or key combination such as ['command', 'c'] or ['enter']."""
    if not keys:
        return {"status": "error", "error": "keys must be a non-empty list."}
    pyautogui = _get_pyautogui()
    normalized = [k.strip().lower() for k in keys if k and k.strip()]
    if len(normalized) == 1:
        pyautogui.press(normalized[0])
    else:
        pyautogui.hotkey(*normalized)
    return {"status": "ok", "keys": normalized}
