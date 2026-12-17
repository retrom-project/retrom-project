#!/usr/bin/env python3
"""Host-side CLI for starting, driving, snapshotting, and stopping isolated Wine live-play comparison environments."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

DEFAULT_IMAGE = "retrom-live-compare-wine:bookworm"
CONTAINER_PREFIX = "retrom-compare-"
SESSION_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
SCREEN_RE = re.compile(r"^[1-9][0-9]{2,3}x[1-9][0-9]{2,3}$")
LABEL_MANAGED = "retrom.live-compare=true"
LABEL_SESSION = "retrom.live-compare.session"
LABEL_STATE_DIR = "retrom.live-compare.state-dir"
LABEL_GAME_DIR = "retrom.live-compare.game-dir"
SKILL_ROOT = Path(__file__).resolve().parent.parent
DOCKER_DIR = SKILL_ROOT / "docker"
DEFAULT_STATE_BASE = Path(tempfile.gettempdir()) / "retrom-live-compare"


def validate_session_name(name: str) -> str:
    if not SESSION_RE.fullmatch(name):
        raise ValueError(
            f"invalid session name {name!r}: must match {SESSION_RE.pattern}"
        )
    return name


def validate_screen_size(screen: str) -> str:
    if not SCREEN_RE.fullmatch(screen):
        raise ValueError(f"invalid screen size {screen!r}: expected WxH (e.g. 1360x820)")
    return screen


def container_name(session: str) -> str:
    return f"{CONTAINER_PREFIX}{validate_session_name(session)}"


def default_state_dir(session: str) -> Path:
    return (DEFAULT_STATE_BASE / validate_session_name(session)).resolve()


def _run(cmd: list[str], *, check: bool = True, capture: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        check=check,
        capture_output=capture,
        text=True,
    )


def image_exists(image: str) -> bool:
    res = _run(["docker", "image", "inspect", image], check=False, capture=True)
    return res.returncode == 0


def build_image_cmd(image: str, docker_dir: Path = DOCKER_DIR) -> list[str]:
    return ["docker", "build", "-t", image, str(docker_dir)]


def ensure_image(image: str, *, force: bool = False) -> bool:
    if not force and image_exists(image):
        return False
    _run(build_image_cmd(image), check=True, capture=False)
    return True


def detect_host_dri_gids() -> list[int] | None:
    render_node = Path("/dev/dri/renderD128")
    if not render_node.exists() or not os.access(render_node, os.R_OK | os.W_OK):
        return None
    gids: list[int] = []
    for candidate in (Path("/dev/dri/card0"), render_node):
        if candidate.exists():
            try:
                gid = candidate.stat().st_gid
                if gid not in gids:
                    gids.append(gid)
            except OSError:
                pass
    return gids


def build_start_cmd(
    *,
    session: str,
    game_dir: Path,
    state_dir: Path,
    image: str,
    arch: str,
    locale: str,
    screen: str,
    exe: str | None,
    uid: int,
    gid: int,
    dll_overrides: str | None = None,
    gpu_mode: str = "none",
    dri_gids: list[int] | None = None,
) -> list[str]:
    cname = container_name(session)
    validate_screen_size(screen)
    if arch not in {"win32", "win64"}:
        raise ValueError(f"unsupported WINEARCH: {arch!r}")
    if gpu_mode not in {"dri", "none"}:
        raise ValueError(f"unsupported resolved gpu_mode: {gpu_mode!r}")
    cmd = [
        "docker", "run", "-d",
        "--name", cname,
        "--user", f"{uid}:{gid}",
        "--label", LABEL_MANAGED,
        "--label", f"{LABEL_SESSION}={session}",
        "--label", f"{LABEL_STATE_DIR}={state_dir}",
        "--label", f"{LABEL_GAME_DIR}={game_dir}",
        "-e", f"WINEARCH={arch}",
        "-e", f"LANG={locale}",
        "-e", f"LC_ALL={locale}",
        "-e", f"RETROM_COMPARE_SCREEN={screen}",
        "-e", f"RETROM_COMPARE_GPU={gpu_mode}",
        "-v", f"{game_dir}:/game:ro",
        "-v", f"{state_dir}:/work/state:rw",
    ]
    if gpu_mode == "dri":
        cmd.extend(["--device", "/dev/dri:/dev/dri"])
        for g in (dri_gids or []):
            cmd.extend(["--group-add", str(g)])
    if dll_overrides is not None:
        cmd.extend(["-e", f"WINEDLLOVERRIDES={dll_overrides}"])
    if exe:
        cmd.extend(["-e", f"RETROM_COMPARE_AUTO_EXE={exe}"])
    cmd.append(image)
    return cmd


def _inspect_container(cname: str) -> dict[str, Any] | None:
    res = _run(["docker", "inspect", cname], check=False, capture=True)
    if res.returncode != 0:
        return None
    data = json.loads(res.stdout)
    return data[0] if data else None


def _require_running_container(session: str) -> tuple[str, dict[str, Any]]:
    cname = container_name(session)
    info = _inspect_container(cname)
    if not info:
        raise SystemExit(f"session container not found: {cname}")
    if not info.get("State", {}).get("Running"):
        raise SystemExit(f"session container is not running: {cname}")
    return cname, info


def _exec_ops(cname: str, ops_args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return _run(
        ["docker", "exec", cname, "python3", "/usr/local/share/retrom-compare/container_ops.py", *ops_args],
        check=check,
        capture=True,
    )


def cmd_build(args: argparse.Namespace) -> int:
    built = ensure_image(args.image, force=args.force)
    print(json.dumps({"image": args.image, "built": built, "dockerDir": str(DOCKER_DIR)}))
    return 0


def cmd_start(args: argparse.Namespace) -> int:
    session = validate_session_name(args.name)
    cname = container_name(session)
    game_dir = Path(args.game_dir).expanduser().resolve()
    if not game_dir.is_dir():
        raise SystemExit(f"game directory does not exist: {game_dir}")
    state_dir = Path(args.state_dir).expanduser().resolve() if args.state_dir else default_state_dir(session)
    state_dir.mkdir(parents=True, exist_ok=True)

    existing = _inspect_container(cname)
    if existing is not None:
        if existing.get("State", {}).get("Running"):
            raise SystemExit(f"session already running: {session} ({cname}); run 'stop --name {session}' first")
        _run(["docker", "rm", "-f", cname], check=True, capture=True)

    if not args.no_build:
        ensure_image(args.image, force=False)
    elif not image_exists(args.image):
        raise SystemExit(f"image not found: {args.image} (run 'build' or omit --no-build)")

    dri_gids = detect_host_dri_gids()
    if args.gpu == "dri":
        if dri_gids is None:
            raise SystemExit("GPU passthrough requested (--gpu dri) but /dev/dri/renderD128 is unavailable or not accessible")
        resolved_gpu = "dri"
    elif args.gpu == "auto":
        resolved_gpu = "dri" if dri_gids is not None else "none"
    else:
        resolved_gpu = "none"

    cmd = build_start_cmd(
        session=session,
        game_dir=game_dir,
        state_dir=state_dir,
        image=args.image,
        arch=args.arch,
        locale=args.locale,
        screen=args.screen,
        exe=args.exe,
        uid=os.getuid(),
        gid=os.getgid(),
        dll_overrides=args.dll_overrides,
        gpu_mode=resolved_gpu,
        dri_gids=dri_gids if resolved_gpu == "dri" else None,
    )
    _run(cmd, check=True, capture=True)

    # Wait for Xvfb framebuffer ready
    status_data: dict[str, Any] = {}
    deadline = time.monotonic() + args.ready_timeout
    while time.monotonic() < deadline:
        res = _exec_ops(cname, ["status"], check=False)
        if res.returncode == 0 and res.stdout.strip():
            try:
                status_data = json.loads(res.stdout)
                if status_data.get("framebufferReady"):
                    break
            except json.JSONDecodeError:
                pass
        time.sleep(0.25)
    else:
        logs = _run(["docker", "logs", "--tail", "40", cname], check=False, capture=True)
        raise SystemExit(f"timed out waiting for Xvfb framebuffer in {cname}\n{logs.stdout}\n{logs.stderr}")

    print(json.dumps({
        "session": session,
        "container": cname,
        "image": args.image,
        "gameDir": str(game_dir),
        "stateDir": str(state_dir),
        "status": status_data,
    }, indent=2))
    return 0


def cmd_launch(args: argparse.Namespace) -> int:
    cname, _ = _require_running_container(args.name)
    ops = ["launch", "--exe", args.exe, "--wait-window", str(args.wait_window)]
    if args.restart:
        ops.append("--restart")
    if args.no_copy_mutable:
        ops.append("--no-copy-mutable")
    if args.exe_args:
        ops.append("--")
        ops.extend(args.exe_args)
    res = _exec_ops(cname, ops, check=False)
    if res.stdout:
        sys.stdout.write(res.stdout)
    if res.stderr:
        sys.stderr.write(res.stderr)
    return res.returncode


def cmd_status(args: argparse.Namespace) -> int:
    cname, info = _require_running_container(args.name)
    res = _exec_ops(cname, ["status"], check=False)
    if res.returncode != 0:
        sys.stderr.write(res.stderr)
        return res.returncode
    data = json.loads(res.stdout)
    labels = info.get("Config", {}).get("Labels", {}) or {}
    data["session"] = args.name
    data["container"] = cname
    data["gameDir"] = labels.get(LABEL_GAME_DIR)
    data["stateDir"] = labels.get(LABEL_STATE_DIR)
    print(json.dumps(data, indent=2))
    return 0


def cmd_input(args: argparse.Namespace) -> int:
    cname, _ = _require_running_container(args.name)
    res = _exec_ops(cname, ["input", args.action, *args.params], check=False)
    if res.stdout:
        sys.stdout.write(res.stdout)
    if res.stderr:
        sys.stderr.write(res.stderr)
    return res.returncode


def cmd_capture(args: argparse.Namespace) -> int:
    cname, info = _require_running_container(args.name)
    labels = info.get("Config", {}).get("Labels", {}) or {}
    state_dir = Path(labels[LABEL_STATE_DIR])
    token = f"cap-{uuid.uuid4().hex[:12]}.png"
    in_container = f"/work/state/artifacts/{token}"
    host_stage = state_dir / "artifacts" / token
    ops = ["capture", "--out", in_container]
    if args.full_screen:
        ops.append("--full-screen")
    if args.fallback_full:
        ops.append("--fallback-full")
    res = _exec_ops(cname, ops, check=False)
    if res.returncode != 0:
        sys.stderr.write(res.stderr)
        return res.returncode
    host_out = Path(args.out).expanduser().resolve()
    host_out.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(host_stage), str(host_out))
    meta = json.loads(res.stdout)
    meta["out"] = str(host_out)
    print(json.dumps(meta, indent=2))
    return 0


def cmd_burst(args: argparse.Namespace) -> int:
    cname, info = _require_running_container(args.name)
    labels = info.get("Config", {}).get("Labels", {}) or {}
    state_dir = Path(labels[LABEL_STATE_DIR])
    token = f"burst-{uuid.uuid4().hex[:12]}"
    in_container = f"/work/state/artifacts/{token}"
    host_stage = state_dir / "artifacts" / token
    ops = [
        "burst",
        "--out-dir", in_container,
        "--duration", str(args.duration),
        "--hz", str(args.hz),
        "--save-diff-threshold", str(args.save_diff_threshold),
        "--save-every", str(args.save_every),
        "--max-jump-saves", str(args.max_jump_saves),
    ]
    if args.full_screen:
        ops.append("--full-screen")
    res = _exec_ops(cname, ops, check=False)
    if res.returncode != 0:
        sys.stderr.write(res.stderr)
        return res.returncode
    host_out = Path(args.out_dir).expanduser().resolve()
    host_out.mkdir(parents=True, exist_ok=True)
    for item in host_stage.iterdir():
        target = host_out / item.name
        if target.exists():
            target.unlink()
        shutil.move(str(item), str(target))
    shutil.rmtree(host_stage, ignore_errors=True)
    meta = json.loads(res.stdout)
    meta["outDir"] = str(host_out)
    print(json.dumps(meta, indent=2))
    return 0


def cmd_save_snapshot(args: argparse.Namespace) -> int:
    cname, _ = _require_running_container(args.name)
    ops = ["save-snapshot", "--label", args.label]
    if args.force:
        ops.append("--force")
    res = _exec_ops(cname, ops, check=False)
    if res.stdout:
        sys.stdout.write(res.stdout)
    if res.stderr:
        sys.stderr.write(res.stderr)
    return res.returncode


def cmd_restore_snapshot(args: argparse.Namespace) -> int:
    cname, _ = _require_running_container(args.name)
    res = _exec_ops(cname, ["restore-snapshot", "--label", args.label], check=False)
    if res.stdout:
        sys.stdout.write(res.stdout)
    if res.stderr:
        sys.stderr.write(res.stderr)
    return res.returncode


def cmd_list_snapshots(args: argparse.Namespace) -> int:
    cname, _ = _require_running_container(args.name)
    res = _exec_ops(cname, ["list-snapshots"], check=False)
    if res.stdout:
        sys.stdout.write(res.stdout)
    if res.stderr:
        sys.stderr.write(res.stderr)
    return res.returncode


def cmd_compare(args: argparse.Namespace) -> int:
    img_a = Path(args.a).expanduser().resolve()
    img_b = Path(args.b).expanduser().resolve()
    if not img_a.is_file():
        raise SystemExit(f"image A not found: {img_a}")
    if not img_b.is_file():
        raise SystemExit(f"image B not found: {img_b}")
    if not image_exists(args.image):
        ensure_image(args.image, force=False)
    cmd = [
        "docker", "run", "--rm",
        "--user", f"{os.getuid()}:{os.getgid()}",
        "--entrypoint", "python3",
        "-v", f"{img_a}:/in/a.png:ro",
        "-v", f"{img_b}:/in/b.png:ro",
    ]
    ops = [
        "/usr/local/share/retrom-compare/container_ops.py",
        "compare",
        "--a", "/in/a.png",
        "--b", "/in/b.png",
        "--threshold", str(args.threshold),
    ]
    diff_out_host: Path | None = None
    if args.diff_out:
        diff_out_host = Path(args.diff_out).expanduser().resolve()
        diff_out_host.parent.mkdir(parents=True, exist_ok=True)
        cmd.extend(["-v", f"{diff_out_host.parent}:/out:rw"])
        ops.extend(["--diff-out", f"/out/{diff_out_host.name}"])
    cmd.append(args.image)
    cmd.extend(ops)
    res = _run(cmd, check=False, capture=True)
    if res.returncode != 0:
        sys.stderr.write(res.stderr)
        return res.returncode
    data = json.loads(res.stdout)
    if diff_out_host is not None:
        data["diffOut"] = str(diff_out_host)
    print(json.dumps(data, indent=2))
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    session = validate_session_name(args.name)
    cname = container_name(session)
    info = _inspect_container(cname)
    state_dir: Path | None = None
    if info is not None:
        labels = info.get("Config", {}).get("Labels", {}) or {}
        if labels.get(LABEL_STATE_DIR):
            state_dir = Path(labels[LABEL_STATE_DIR])
        _run(["docker", "rm", "-f", cname], check=True, capture=True)
    cleaned_state = False
    if args.clean_state:
        target = Path(args.state_dir).expanduser().resolve() if args.state_dir else state_dir
        if target is not None and target.is_dir():
            if target in {Path("/"), Path.home().resolve()}:
                raise SystemExit(f"refusing to delete unsafe state dir: {target}")
            shutil.rmtree(target)
            cleaned_state = True
    print(json.dumps({
        "session": session,
        "container": cname,
        "existed": info is not None,
        "cleanedState": cleaned_state,
        "stateDir": str(state_dir) if state_dir else None,
    }, indent=2))
    return 0


def cmd_list(_args: argparse.Namespace) -> int:
    res = _run(
        ["docker", "ps", "-a", "--filter", f"label={LABEL_MANAGED}", "--format", "{{.Names}}"],
        check=True,
        capture=True,
    )
    sessions = []
    for cname in [line.strip() for line in res.stdout.splitlines() if line.strip()]:
        info = _inspect_container(cname)
        if not info:
            continue
        labels = info.get("Config", {}).get("Labels", {}) or {}
        sessions.append({
            "session": labels.get(LABEL_SESSION),
            "container": cname,
            "running": bool(info.get("State", {}).get("Running")),
            "status": info.get("State", {}).get("Status"),
            "gameDir": labels.get(LABEL_GAME_DIR),
            "stateDir": labels.get(LABEL_STATE_DIR),
        })
    print(json.dumps({"sessions": sessions}, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wine_env.py",
        description="Manage isolated, reusable Wine D3D9 containers for Retrom live-play comparison.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_build = sub.add_parser("build", help="Build the reusable Wine comparison Docker image.")
    p_build.add_argument("--image", default=DEFAULT_IMAGE)
    p_build.add_argument("--force", action="store_true")
    p_build.set_defaults(func=cmd_build)

    p_start = sub.add_parser("start", help="Start an isolated Wine comparison session container.")
    p_start.add_argument("--name", required=True, help="Session name (alphanumeric, -, _).")
    p_start.add_argument("--game-dir", required=True, help="Host game directory (mounted read-only).")
    p_start.add_argument("--state-dir", default=None, help="Writable session state directory (saves, wineprefix, snapshots).")
    p_start.add_argument("--exe", default=None, help="Optional relative Windows executable to launch on startup.")
    p_start.add_argument("--arch", choices=["win32", "win64"], default="win32")
    p_start.add_argument("--locale", default="ja_JP.UTF-8")
    p_start.add_argument("--screen", default="1360x820")
    p_start.add_argument("--gpu", choices=["auto", "dri", "none"], default="auto", help="GPU rendering mode: auto (use /dev/dri when available), dri (require GPU), none (software Xvfb).")
    p_start.add_argument("--dll-overrides", default=None, help="Optional WINEDLLOVERRIDES value (overrides image default).")
    p_start.add_argument("--image", default=DEFAULT_IMAGE)
    p_start.add_argument("--no-build", action="store_true")
    p_start.add_argument("--ready-timeout", type=float, default=30.0)
    p_start.set_defaults(func=cmd_start)

    p_launch = sub.add_parser("launch", help="Launch or restart a Windows EXE inside a running session.")
    p_launch.add_argument("--name", required=True)
    p_launch.add_argument("--exe", required=True)
    p_launch.add_argument("--restart", action="store_true")
    p_launch.add_argument("--wait-window", type=float, default=15.0)
    p_launch.add_argument("--no-copy-mutable", action="store_true")
    p_launch.add_argument("exe_args", nargs="*")
    p_launch.set_defaults(func=cmd_launch)

    p_status = sub.add_parser("status", help="Inspect running game status and Win32 window geometry.")
    p_status.add_argument("--name", required=True)
    p_status.set_defaults(func=cmd_status)

    p_input = sub.add_parser("input", help="Send Win32 input (click, rclick, move, wheel, key, keydown, keyup, rawclick, rawkey, windows, rect).")
    p_input.add_argument("--name", required=True)
    p_input.add_argument("action")
    p_input.add_argument("params", nargs="*")
    p_input.set_defaults(func=cmd_input)

    p_cap = sub.add_parser("capture", help="Capture the game client area (or full screen) as PNG.")
    p_cap.add_argument("--name", required=True)
    p_cap.add_argument("--out", required=True)
    p_cap.add_argument("--full-screen", action="store_true")
    p_cap.add_argument("--fallback-full", action="store_true")
    p_cap.set_defaults(func=cmd_capture)

    p_burst = sub.add_parser("burst", help="Sample framebuffer at high frequency (60-120Hz) to capture transitions/animations.")
    p_burst.add_argument("--name", required=True)
    p_burst.add_argument("--out-dir", required=True)
    p_burst.add_argument("--duration", type=float, default=3.0)
    p_burst.add_argument("--hz", type=float, default=60.0)
    p_burst.add_argument("--save-diff-threshold", type=float, default=12.0)
    p_burst.add_argument("--save-every", type=int, default=0)
    p_burst.add_argument("--max-jump-saves", type=int, default=5)
    p_burst.add_argument("--full-screen", action="store_true")
    p_burst.set_defaults(func=cmd_burst)

    p_save = sub.add_parser("save-snapshot", help="Snapshot current writable saves and Wine profile state for branch exploration / fix re-verification.")
    p_save.add_argument("--name", required=True)
    p_save.add_argument("--label", required=True)
    p_save.add_argument("--force", action="store_true")
    p_save.set_defaults(func=cmd_save_snapshot)

    p_restore = sub.add_parser("restore-snapshot", help="Stop game and restore a previously saved snapshot.")
    p_restore.add_argument("--name", required=True)
    p_restore.add_argument("--label", required=True)
    p_restore.set_defaults(func=cmd_restore_snapshot)

    p_lsnap = sub.add_parser("list-snapshots", help="List available save snapshots in a session.")
    p_lsnap.add_argument("--name", required=True)
    p_lsnap.set_defaults(func=cmd_list_snapshots)

    p_cmp = sub.add_parser("compare", help="Compute pixel MAE/RMSE/changed% and optional visual diff PNG between two screenshots.")
    p_cmp.add_argument("--a", required=True)
    p_cmp.add_argument("--b", required=True)
    p_cmp.add_argument("--threshold", type=int, default=8)
    p_cmp.add_argument("--diff-out", default=None)
    p_cmp.add_argument("--image", default=DEFAULT_IMAGE)
    p_cmp.set_defaults(func=cmd_compare)

    p_stop = sub.add_parser("stop", help="Stop and remove the session container.")
    p_stop.add_argument("--name", required=True)
    p_stop.add_argument("--clean-state", action="store_true")
    p_stop.add_argument("--state-dir", default=None)
    p_stop.set_defaults(func=cmd_stop)

    p_list = sub.add_parser("list", help="List managed Wine live-play comparison containers.")
    p_list.set_defaults(func=cmd_list)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
