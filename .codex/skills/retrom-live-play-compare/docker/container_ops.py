#!/usr/bin/env python3
"""Container-side helper for Wine live-play comparison sessions."""

from __future__ import annotations

import argparse
import io
import json
import math
import mmap
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops

STATE_ROOT = Path(os.environ.get("RETROM_COMPARE_STATE_ROOT", "/work/state"))
GAME_RO_ROOT = Path(os.environ.get("RETROM_COMPARE_GAME_RO", "/game"))
GAME_WORK_ROOT = STATE_ROOT / "game-work"
WINEPREFIX_DIR = STATE_ROOT / "wineprefix"
SNAPSHOTS_ROOT = STATE_ROOT / "snapshots"
GAME_PID_FILE = Path("/tmp/retrom-compare-game.pid")
GAME_LOG_FILE = Path("/tmp/retrom-compare-game.log")
DISPLAY_INFO_FILE = Path("/tmp/retrom-compare-display.json")
FB_PATH = Path("/tmp/fb/Xvfb_screen0")
WIN_CTRL_EXE = "Z:\\usr\\local\\share\\retrom-compare\\win_ctrl.exe"

MUTABLE_EXTS = {
    ".ini", ".cfg", ".conf", ".cf", ".sav", ".save", ".dat", ".bin", ".json",
    ".txt", ".xml", ".log", ".csd", ".ksd", ".rvdata", ".rvdata2",
}
MUTABLE_DIR_PREFIXES = ("save", "config", "userdata")
MUTABLE_DIR_NAMES = {"user"}
MAX_COPY_BYTES = 2 * 1024 * 1024


def load_display_info() -> dict[str, Any] | None:
    if not DISPLAY_INFO_FILE.is_file():
        return None
    try:
        return json.loads(DISPLAY_INFO_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def wine_env() -> dict[str, str]:
    info = load_display_info() or {}
    env = os.environ.copy()
    env["DISPLAY"] = info.get("display") or env.get("DISPLAY") or ":99"
    env.setdefault("WINEPREFIX", str(WINEPREFIX_DIR))
    env.setdefault("WINEARCH", os.environ.get("WINEARCH", "win32"))
    env.setdefault("WINEDEBUG", "-all")
    if "software" in info:
        env["LIBGL_ALWAYS_SOFTWARE"] = "1" if info["software"] else "0"
    else:
        env.setdefault("LIBGL_ALWAYS_SOFTWARE", "1")
    env.setdefault("MESA_GL_VERSION_OVERRIDE", "3.3")
    return env


def _is_mutable_candidate(rel: Path, src: Path) -> bool:
    for part in rel.parts[:-1]:
        low = part.lower()
        if low in MUTABLE_DIR_NAMES or low.startswith(MUTABLE_DIR_PREFIXES):
            return True
    if rel.suffix.lower() in MUTABLE_EXTS:
        try:
            return src.stat().st_size <= MAX_COPY_BYTES
        except OSError:
            return False
    return False


def sync_game_overlay(copy_mutable: bool = True) -> None:
    GAME_WORK_ROOT.mkdir(parents=True, exist_ok=True)
    if not GAME_RO_ROOT.is_dir():
        return
    for dirpath, dirnames, filenames in os.walk(GAME_RO_ROOT):
        rel_dir = Path(dirpath).relative_to(GAME_RO_ROOT)
        dst_dir = GAME_WORK_ROOT / rel_dir
        dst_dir.mkdir(parents=True, exist_ok=True)
        for name in filenames:
            src = Path(dirpath) / name
            dst = dst_dir / name
            if dst.exists() or dst.is_symlink():
                continue
            rel = rel_dir / name
            if copy_mutable and _is_mutable_candidate(rel, src):
                shutil.copy2(src, dst)
                try:
                    os.chmod(dst, dst.stat().st_mode | 0o200)
                except OSError:
                    pass
            else:
                os.symlink(src, dst)


def run_win_ctrl(args: list[str], timeout: float = 15.0) -> subprocess.CompletedProcess[str]:
    # Use regular temp files instead of pipes so background Wine daemons (e.g. explorer.exe)
    # that inherit stdio FDs cannot block subprocess completion waiting for pipe EOF.
    with tempfile.TemporaryFile() as out_f, tempfile.TemporaryFile() as err_f:
        proc = subprocess.Popen(
            ["wine", WIN_CTRL_EXE, *args],
            env=wine_env(),
            stdin=subprocess.DEVNULL,
            stdout=out_f,
            stderr=err_f,
        )
        try:
            rc = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            rc = 124
        out_f.seek(0)
        err_f.seek(0)
        stdout = out_f.read().decode("utf-8", errors="replace")
        stderr = err_f.read().decode("utf-8", errors="replace")
        return subprocess.CompletedProcess(proc.args, rc, stdout, stderr)


_XWININFO_GEOM_RE = re.compile(
    r"\s(\d+)x(\d+)[+-]\d+[+-]\d+\s+([+-]\d+)([+-]\d+)\s*$"
)


def _align_rect_with_xwininfo(
    rect: tuple[int, int, int, int],
    display: str,
) -> tuple[int, int, int, int]:
    """Resolve the true X11 root-window geometry under Xwayland/Sway.

    Under a floating Wayland WM like Sway, Wine's ClientToScreen() can differ from
    the compositor's actual window position by several pixels (e.g. missing frame
    extents or floating centering). Matching against xwininfo gives pixel-exact
    grim capture coordinates.
    """
    cx, cy, cw, ch = rect
    try:
        res = subprocess.run(
            ["xwininfo", "-display", display, "-root", "-tree"],
            capture_output=True,
            text=True,
            timeout=3.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return rect
    if res.returncode != 0:
        return rect

    exact: list[tuple[int, tuple[int, int, int, int]]] = []
    container: list[tuple[int, tuple[int, int, int, int]]] = []
    for line in res.stdout.splitlines():
        m = _XWININFO_GEOM_RE.search(line)
        if not m:
            continue
        w, h, ax, ay = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))
        if w == cw and h == ch:
            dist = abs(ax - cx) + abs(ay - cy)
            exact.append((dist, (ax, ay, cw, ch)))
        elif cw <= w <= cw + 32 and ch <= h <= ch + 64:
            # Menu bar / title bar sits at the top of the X11 window.
            adj_x = ax + (w - cw) // 2
            adj_y = ay + (h - ch)
            dist = abs(adj_x - cx) + abs(adj_y - cy)
            container.append((dist, (adj_x, adj_y, cw, ch)))

    if exact:
        exact.sort(key=lambda item: item[0])
        return exact[0][1]
    if container:
        container.sort(key=lambda item: item[0])
        return container[0][1]
    return rect


def detect_client_rect(min_w: int = 320, min_h: int = 240) -> tuple[int, int, int, int] | None:
    res = run_win_ctrl(["rect", str(min_w), str(min_h)])
    rect: tuple[int, int, int, int] | None = None
    for line in res.stdout.splitlines():
        if line.startswith("CLIENT "):
            parts = line.split()
            if len(parts) == 5:
                rect = (int(parts[1]), int(parts[2]), int(parts[3]), int(parts[4]))
                break
    if rect is None:
        return None
    dinfo = load_display_info() or {}
    if dinfo.get("mode") == "gpu-dri":
        rect = _align_rect_with_xwininfo(rect, str(dinfo.get("display") or ":0"))
    return rect


class _GrimFrameGrabber:
    def __init__(self, dinfo: dict[str, Any]):
        self.width = int(dinfo.get("width") or 1360)
        self.height = int(dinfo.get("height") or 820)
        self._env = os.environ.copy()
        if dinfo.get("waylandDisplay"):
            self._env["WAYLAND_DISPLAY"] = str(dinfo["waylandDisplay"])
        if dinfo.get("xdgRuntimeDir"):
            self._env["XDG_RUNTIME_DIR"] = str(dinfo["xdgRuntimeDir"])

    def grab(self, rect: tuple[int, int, int, int] | None) -> Image.Image:
        cmd = ["grim", "-t", "ppm"]
        if rect is not None:
            x0, y0, w, h = rect
            x0 = max(0, min(x0, self.width - 1))
            y0 = max(0, min(y0, self.height - 1))
            w = max(1, min(w, self.width - x0))
            h = max(1, min(h, self.height - y0))
            cmd.extend(["-g", f"{x0},{y0} {w}x{h}"])
        cmd.append("-")
        res = subprocess.run(cmd, env=self._env, capture_output=True, check=False)
        if res.returncode != 0 or not res.stdout:
            err = res.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"grim capture failed (rc={res.returncode}): {err}")
        return Image.open(io.BytesIO(res.stdout)).convert("RGB")

    def fast_luma(self, rect: tuple[int, int, int, int]) -> tuple[float, Image.Image]:
        img = self.grab(rect)
        small = img.resize((max(1, img.width // 16), max(1, img.height // 16)), Image.Resampling.NEAREST)
        return _image_mean_luma(small), img

    def close(self) -> None:
        return None


def _open_fb() -> tuple[Any, mmap.mmap, int, int, int, int]:
    if not FB_PATH.is_file():
        raise RuntimeError(f"Xvfb framebuffer not found at {FB_PATH}")
    fd = FB_PATH.open("rb")
    mm = mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ)
    hdr_size, _, _, _, pixmap_w, pixmap_h, _, _, _, _, _, _bpp, bpl = struct.unpack_from(">13I", mm, 0)
    ncolors = struct.unpack_from(">I", mm, 76)[0]
    px_off = hdr_size + ncolors * 12
    return fd, mm, pixmap_w, pixmap_h, bpl, px_off


def _grab_image_from_mm(
    mm: mmap.mmap,
    pixmap_w: int,
    pixmap_h: int,
    bpl: int,
    px_off: int,
    rect: tuple[int, int, int, int] | None,
) -> Image.Image:
    raw = mm[px_off : px_off + pixmap_h * bpl]
    full = Image.frombytes(
        "RGB",
        (pixmap_w, pixmap_h),
        raw,
        "raw",
        "BGRX",
        bpl,
        1,
    )
    if rect is None:
        return full
    x0, y0, w, h = rect
    x0 = max(0, min(x0, pixmap_w - 1))
    y0 = max(0, min(y0, pixmap_h - 1))
    x1 = max(x0 + 1, min(x0 + w, pixmap_w))
    y1 = max(y0 + 1, min(y0 + h, pixmap_h))
    return full.crop((x0, y0, x1, y1))


def _image_mean_luma(img: Image.Image) -> float:
    gray = img.convert("L")
    hist = gray.histogram()
    total = sum(hist)
    if total <= 0:
        return 0.0
    weighted = sum(i * c for i, c in enumerate(hist))
    return weighted / total


def _fast_luma(mm: mmap.mmap, bpl: int, px_off: int, rect: tuple[int, int, int, int]) -> float:
    x0, y0, w, h = rect
    s = 0.0
    n = 0
    for y in range(y0, y0 + h, 16):
        base = px_off + y * bpl
        for x in range(x0, x0 + w, 16):
            o = base + x * 4
            b = mm[o]
            g = mm[o + 1]
            r = mm[o + 2]
            s += 0.299 * r + 0.587 * g + 0.114 * b
            n += 1
    return s / max(1, n)


def _game_pid() -> int | None:
    if not GAME_PID_FILE.is_file():
        return None
    try:
        pid = int(GAME_PID_FILE.read_text(encoding="utf-8").strip())
        os.kill(pid, 0)
        return pid
    except (ValueError, OSError):
        return None


def stop_game() -> bool:
    pid = _game_pid()
    if pid is None:
        return False
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.monotonic() + 4.0
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except OSError:
            break
        time.sleep(0.1)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    GAME_PID_FILE.unlink(missing_ok=True)
    return True


def cmd_launch(args: argparse.Namespace) -> int:
    sync_game_overlay(copy_mutable=not args.no_copy_mutable)
    if args.restart:
        stop_game()
    exe_rel = Path(args.exe)
    exe_path = (GAME_WORK_ROOT / exe_rel).resolve()
    if not exe_path.exists():
        print(json.dumps({"error": f"exe not found: {exe_rel}"}), file=sys.stderr)
        return 1
    cwd = (GAME_WORK_ROOT / exe_rel).parent
    log_f = GAME_LOG_FILE.open("ab")
    proc = subprocess.Popen(
        ["wine", exe_rel.name, *args.exe_args],
        cwd=str(cwd),
        env=wine_env(),
        stdout=log_f,
        stderr=log_f,
        start_new_session=True,
    )
    GAME_PID_FILE.write_text(f"{proc.pid}\n", encoding="utf-8")
    rect = None
    if args.wait_window > 0:
        deadline = time.monotonic() + args.wait_window
        while time.monotonic() < deadline:
            rect = detect_client_rect()
            if rect is not None:
                break
            time.sleep(0.3)
    print(json.dumps({"pid": proc.pid, "exe": str(exe_rel), "rect": list(rect) if rect else None}))
    return 0


def cmd_status(_args: argparse.Namespace) -> int:
    pid = _game_pid()
    dinfo = load_display_info()
    ready = dinfo is not None and (WINEPREFIX_DIR / "system.reg").is_file()
    if not ready:
        print(json.dumps({
            "gamePid": pid,
            "gameRunning": pid is not None,
            "clientRect": None,
            "windows": [],
            "framebufferReady": False,
            "displayMode": None,
            "glRenderer": None,
        }, indent=2))
        return 0
    rect = detect_client_rect()
    win_res = run_win_ctrl(["windows"])
    windows = [line for line in win_res.stdout.splitlines() if line.startswith("WIN ")]
    print(json.dumps({
        "gamePid": pid,
        "gameRunning": pid is not None,
        "clientRect": list(rect) if rect else None,
        "windows": windows,
        "framebufferReady": True,
        "displayMode": dinfo.get("mode"),
        "display": dinfo.get("display"),
        "glRenderer": dinfo.get("glRenderer"),
    }, indent=2))
    return 0


def cmd_input(args: argparse.Namespace) -> int:
    res = run_win_ctrl([args.action, *args.params])
    if res.stdout:
        sys.stdout.write(res.stdout)
    if res.stderr:
        sys.stderr.write(res.stderr)
    return res.returncode


def cmd_capture(args: argparse.Namespace) -> int:
    rect = None if args.full_screen else detect_client_rect()
    if not args.full_screen and rect is None and not args.fallback_full:
        print(json.dumps({"error": "no visible game window found; pass --full-screen or --fallback-full"}), file=sys.stderr)
        return 1
    dinfo = load_display_info() or {}
    if dinfo.get("mode") == "gpu-dri" or not FB_PATH.is_file():
        grabber = _GrimFrameGrabber(dinfo)
        try:
            img = grabber.grab(rect)
            pw, ph = grabber.width, grabber.height
        finally:
            grabber.close()
    else:
        fd, mm, pw, ph, bpl, px_off = _open_fb()
        try:
            img = _grab_image_from_mm(mm, pw, ph, bpl, px_off, rect)
        finally:
            mm.close()
            fd.close()
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="PNG")
    luma = _image_mean_luma(img)
    print(json.dumps({
        "out": str(out_path),
        "width": img.width,
        "height": img.height,
        "rect": list(rect) if rect else [0, 0, pw, ph],
        "meanLuma": round(luma, 3),
        "displayMode": dinfo.get("mode"),
    }))
    return 0


def cmd_burst(args: argparse.Namespace) -> int:
    rect = None if args.full_screen else detect_client_rect()
    dinfo = load_display_info() or {}
    use_x11 = dinfo.get("mode") == "gpu-dri" or not FB_PATH.is_file()
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    interval = 1.0 / max(1.0, args.hz)
    count = max(1, int(math.ceil(args.duration * args.hz)))
    trace: list[dict[str, Any]] = []
    prev_luma: float | None = None
    last_raw: tuple[int, Image.Image] | None = None
    jumps_saved = 0

    if use_x11:
        grabber = _GrimFrameGrabber(dinfo)
        effective_rect = rect if rect is not None else (0, 0, grabber.width, grabber.height)
        t0 = time.monotonic()
        try:
            for i in range(count):
                t_ms = (time.monotonic() - t0) * 1000.0
                luma, cur_img = grabber.fast_luma(effective_rect)
                dl = 0.0 if prev_luma is None else (luma - prev_luma)
                rec: dict[str, Any] = {"i": i, "t_ms": round(t_ms, 2), "luma": round(luma, 3), "dl": round(dl, 3)}
                if abs(dl) >= args.save_diff_threshold and jumps_saved < args.max_jump_saves:
                    post_name = f"jump_{jumps_saved:02d}_post_i{i:04d}.png"
                    cur_img.save(out_dir / post_name, format="PNG")
                    rec["postFile"] = post_name
                    if last_raw is not None:
                        pre_i, pre_img = last_raw
                        pre_name = f"jump_{jumps_saved:02d}_pre_i{pre_i:04d}.png"
                        pre_img.save(out_dir / pre_name, format="PNG")
                        rec["preFile"] = pre_name
                    jumps_saved += 1
                elif args.save_every > 0 and i % args.save_every == 0:
                    fname = f"frame_{i:04d}.png"
                    cur_img.save(out_dir / fname, format="PNG")
                    rec["file"] = fname
                    last_raw = (i, cur_img)
                elif prev_luma is None or abs(dl) > 0.05:
                    last_raw = (i, cur_img)
                trace.append(rec)
                prev_luma = luma
                sleep_for = (t0 + (i + 1) * interval) - time.monotonic()
                if sleep_for > 0:
                    time.sleep(sleep_for)
        finally:
            grabber.close()
    else:
        fd, mm, pw, ph, bpl, px_off = _open_fb()
        effective_rect = rect if rect is not None else (0, 0, pw, ph)
        t0 = time.monotonic()
        try:
            for i in range(count):
                t_ms = (time.monotonic() - t0) * 1000.0
                luma = _fast_luma(mm, bpl, px_off, effective_rect)
                dl = 0.0 if prev_luma is None else (luma - prev_luma)
                rec = {"i": i, "t_ms": round(t_ms, 2), "luma": round(luma, 3), "dl": round(dl, 3)}
                if abs(dl) >= args.save_diff_threshold and jumps_saved < args.max_jump_saves:
                    post_img = _grab_image_from_mm(mm, pw, ph, bpl, px_off, effective_rect)
                    post_name = f"jump_{jumps_saved:02d}_post_i{i:04d}.png"
                    post_img.save(out_dir / post_name, format="PNG")
                    rec["postFile"] = post_name
                    if last_raw is not None:
                        pre_i, pre_img = last_raw
                        pre_name = f"jump_{jumps_saved:02d}_pre_i{pre_i:04d}.png"
                        pre_img.save(out_dir / pre_name, format="PNG")
                        rec["preFile"] = pre_name
                    jumps_saved += 1
                elif args.save_every > 0 and i % args.save_every == 0:
                    snap = _grab_image_from_mm(mm, pw, ph, bpl, px_off, effective_rect)
                    fname = f"frame_{i:04d}.png"
                    snap.save(out_dir / fname, format="PNG")
                    rec["file"] = fname
                    last_raw = (i, snap)
                elif prev_luma is None or abs(dl) > 0.05:
                    last_raw = (i, _grab_image_from_mm(mm, pw, ph, bpl, px_off, effective_rect))
                trace.append(rec)
                prev_luma = luma
                sleep_for = (t0 + (i + 1) * interval) - time.monotonic()
                if sleep_for > 0:
                    time.sleep(sleep_for)
        finally:
            mm.close()
            fd.close()

    (out_dir / "trace.json").write_text(json.dumps(trace, indent=2), encoding="utf-8")
    unique = []
    for r in trace:
        if not unique or abs(r["luma"] - unique[-1]["luma"]) > 0.001:
            unique.append(r)
    max_drop = min((unique[k]["luma"] - unique[k - 1]["luma"] for k in range(1, len(unique))), default=0.0)
    max_rise = max((unique[k]["luma"] - unique[k - 1]["luma"] for k in range(1, len(unique))), default=0.0)
    print(json.dumps({
        "outDir": str(out_dir),
        "samples": len(trace),
        "uniqueFrames": len(unique),
        "jumpsSaved": jumps_saved,
        "maxSingleFrameDrop": round(max_drop, 3),
        "maxSingleFrameRise": round(max_rise, 3),
    }))
    return 0


def _validate_label(label: str) -> str:
    if not label or "/" in label or "\\" in label or label in {".", ".."}:
        raise ValueError(f"invalid snapshot label: {label!r}")
    return label


def _iter_user_save_roots() -> list[Path]:
    users_root = WINEPREFIX_DIR / "drive_c" / "users"
    if not users_root.is_dir() or users_root.is_symlink():
        return []
    targets: list[Path] = []
    for user_dir in sorted(users_root.iterdir()):
        if user_dir.is_symlink() or not user_dir.is_dir():
            continue
        for rel in ("AppData", "Documents", "Saved Games", "My Documents"):
            p = user_dir / rel
            if not p.is_symlink() and p.is_dir():
                targets.append(p)
    return targets


def _walk_real_files(root_dir: Path):
    for dirpath, dirnames, filenames in os.walk(root_dir, followlinks=False):
        dirnames[:] = [d for d in dirnames if not (Path(dirpath) / d).is_symlink()]
        for name in filenames:
            src = Path(dirpath) / name
            if not src.is_symlink() and src.is_file():
                yield src


def cmd_save_snapshot(args: argparse.Namespace) -> int:
    label = _validate_label(args.label)
    snap_dir = SNAPSHOTS_ROOT / label
    if snap_dir.exists():
        if not args.force:
            print(json.dumps({"error": f"snapshot already exists: {label} (pass --force to overwrite)"}), file=sys.stderr)
            return 1
        shutil.rmtree(snap_dir)
    game_snap = snap_dir / "game-work"
    users_snap = snap_dir / "users"
    game_snap.mkdir(parents=True, exist_ok=True)
    users_snap.mkdir(parents=True, exist_ok=True)

    copied_game_files = 0
    if GAME_WORK_ROOT.is_dir():
        for src in _walk_real_files(GAME_WORK_ROOT):
            rel = src.relative_to(GAME_WORK_ROOT)
            dst = game_snap / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            copied_game_files += 1

    copied_user_files = 0
    users_root = WINEPREFIX_DIR / "drive_c" / "users"
    for root_dir in _iter_user_save_roots():
        for src in _walk_real_files(root_dir):
            rel = src.relative_to(users_root)
            dst = users_snap / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            copied_user_files += 1

    meta = {
        "label": label,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "gameFiles": copied_game_files,
        "userFiles": copied_user_files,
    }
    (snap_dir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps(meta))
    return 0


def cmd_restore_snapshot(args: argparse.Namespace) -> int:
    label = _validate_label(args.label)
    snap_dir = SNAPSHOTS_ROOT / label
    if not snap_dir.is_dir():
        print(json.dumps({"error": f"snapshot not found: {label}"}), file=sys.stderr)
        return 1
    stopped = stop_game()
    game_snap = snap_dir / "game-work"
    users_snap = snap_dir / "users"

    # Remove non-symlink mutable files in game-work so stale newer saves do not leak across branches.
    if GAME_WORK_ROOT.is_dir():
        for p in list(_walk_real_files(GAME_WORK_ROOT)):
            p.unlink()
    restored_game = 0
    if game_snap.is_dir():
        for src in _walk_real_files(game_snap):
            rel = src.relative_to(game_snap)
            dst = GAME_WORK_ROOT / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            if dst.is_symlink():
                dst.unlink()
            shutil.copy2(src, dst)
            restored_game += 1
    sync_game_overlay(copy_mutable=True)

    restored_user = 0
    users_root = WINEPREFIX_DIR / "drive_c" / "users"
    for root_dir in _iter_user_save_roots():
        for p in list(_walk_real_files(root_dir)):
            p.unlink()
    if users_snap.is_dir():
        for src in _walk_real_files(users_snap):
            rel = src.relative_to(users_snap)
            dst = users_root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            restored_user += 1

    print(json.dumps({
        "label": label,
        "stoppedRunningGame": stopped,
        "restoredGameFiles": restored_game,
        "restoredUserFiles": restored_user,
    }))
    return 0


def cmd_list_snapshots(_args: argparse.Namespace) -> int:
    items = []
    if SNAPSHOTS_ROOT.is_dir():
        for entry in sorted(SNAPSHOTS_ROOT.iterdir()):
            meta_file = entry / "meta.json"
            if meta_file.is_file():
                items.append(json.loads(meta_file.read_text(encoding="utf-8")))
            elif entry.is_dir():
                items.append({"label": entry.name})
    print(json.dumps({"snapshots": items}, indent=2))
    return 0


def cmd_compare(args: argparse.Namespace) -> int:
    img_a = Image.open(args.a).convert("RGB")
    img_b = Image.open(args.b).convert("RGB")
    resized = False
    if img_b.size != img_a.size:
        img_b = img_b.resize(img_a.size, Image.Resampling.BILINEAR)
        resized = True
    diff = ImageChops.difference(img_a, img_b)
    px = diff.tobytes()
    total_pixels = img_a.width * img_a.height
    abs_sum = 0
    sq_sum = 0
    changed = 0
    max_diff = 0
    thr = args.threshold
    for i in range(0, len(px), 3):
        dr, dg, db = px[i], px[i + 1], px[i + 2]
        m = dr if dr >= dg and dr >= db else (dg if dg >= db else db)
        if m > max_diff:
            max_diff = m
        if m > thr:
            changed += 1
        abs_sum += dr + dg + db
        sq_sum += dr * dr + dg * dg + db * db
    channels = max(1, total_pixels * 3)
    mae = abs_sum / channels
    rmse = math.sqrt(sq_sum / channels)
    changed_pct = (changed * 100.0) / max(1, total_pixels)
    if args.diff_out:
        out_p = Path(args.diff_out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        # Amplify diff x4 for easier visual inspection
        amp = diff.point(lambda v: min(255, v * 4))
        amp.save(out_p, format="PNG")
    print(json.dumps({
        "width": img_a.width,
        "height": img_a.height,
        "resizedBToMatchA": resized,
        "meanLumaA": round(_image_mean_luma(img_a), 3),
        "meanLumaB": round(_image_mean_luma(img_b), 3),
        "mae": round(mae, 3),
        "rmse": round(rmse, 3),
        "maxChannelDiff": max_diff,
        "threshold": thr,
        "changedPixels": changed,
        "changedPercent": round(changed_pct, 3),
        "diffOut": args.diff_out,
    }, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="container_ops.py")
    sub = parser.add_subparsers(dest="command", required=True)

    p_launch = sub.add_parser("launch")
    p_launch.add_argument("--exe", required=True)
    p_launch.add_argument("--restart", action="store_true")
    p_launch.add_argument("--wait-window", type=float, default=15.0)
    p_launch.add_argument("--no-copy-mutable", action="store_true")
    p_launch.add_argument("exe_args", nargs="*")
    p_launch.set_defaults(func=cmd_launch)

    p_status = sub.add_parser("status")
    p_status.set_defaults(func=cmd_status)

    p_input = sub.add_parser("input")
    p_input.add_argument("action")
    p_input.add_argument("params", nargs="*")
    p_input.set_defaults(func=cmd_input)

    p_cap = sub.add_parser("capture")
    p_cap.add_argument("--out", required=True)
    p_cap.add_argument("--full-screen", action="store_true")
    p_cap.add_argument("--fallback-full", action="store_true")
    p_cap.set_defaults(func=cmd_capture)

    p_burst = sub.add_parser("burst")
    p_burst.add_argument("--out-dir", required=True)
    p_burst.add_argument("--duration", type=float, default=3.0)
    p_burst.add_argument("--hz", type=float, default=60.0)
    p_burst.add_argument("--save-diff-threshold", type=float, default=12.0)
    p_burst.add_argument("--save-every", type=int, default=0)
    p_burst.add_argument("--max-jump-saves", type=int, default=5)
    p_burst.add_argument("--full-screen", action="store_true")
    p_burst.set_defaults(func=cmd_burst)

    p_save = sub.add_parser("save-snapshot")
    p_save.add_argument("--label", required=True)
    p_save.add_argument("--force", action="store_true")
    p_save.set_defaults(func=cmd_save_snapshot)

    p_restore = sub.add_parser("restore-snapshot")
    p_restore.add_argument("--label", required=True)
    p_restore.set_defaults(func=cmd_restore_snapshot)

    p_list = sub.add_parser("list-snapshots")
    p_list.set_defaults(func=cmd_list_snapshots)

    p_cmp = sub.add_parser("compare")
    p_cmp.add_argument("--a", required=True)
    p_cmp.add_argument("--b", required=True)
    p_cmp.add_argument("--threshold", type=int, default=8)
    p_cmp.add_argument("--diff-out", default=None)
    p_cmp.set_defaults(func=cmd_compare)

    return parser


def main() -> int:
    args = build_parser().parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
