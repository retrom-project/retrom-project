#!/usr/bin/env bash
set -euo pipefail

SCREEN_SIZE="${RETROM_COMPARE_SCREEN:-1360x820}"
SCREEN_W="${SCREEN_SIZE%x*}"
SCREEN_H="${SCREEN_SIZE#*x}"
WINEARCH="${WINEARCH:-win32}"
STATE_ROOT="${RETROM_COMPARE_STATE_ROOT:-/work/state}"
GPU_MODE="${RETROM_COMPARE_GPU:-none}"
TEMPLATE_DIR="/opt/wine-prefix-template"
DISPLAY_INFO_FILE="/tmp/retrom-compare-display.json"

export HOME="${HOME:-$STATE_ROOT/home}"
export USER="${USER:-compare}"
export WINEPREFIX="$STATE_ROOT/wineprefix"
export WINEARCH
export WINEDEBUG="${WINEDEBUG:--all}"
export MESA_GL_VERSION_OVERRIDE="${MESA_GL_VERSION_OVERRIDE:-3.3}"

mkdir -p /tmp/fb "$HOME" "$STATE_ROOT/game-work" "$STATE_ROOT/snapshots" "$STATE_ROOT/artifacts"
rm -f "$DISPLAY_INFO_FILE"

# Initialize Wine prefix atomically once per persistent state directory.
if [[ ! -f "$WINEPREFIX/system.reg" ]]; then
  STAGING_PREFIX="${WINEPREFIX}.init.$$"
  rm -rf "$STAGING_PREFIX" "$WINEPREFIX"
  mkdir -p "$STAGING_PREFIX"
  if [[ "$WINEARCH" == "win32" && -f "$TEMPLATE_DIR/system.reg" ]]; then
    cp -a "$TEMPLATE_DIR/." "$STAGING_PREFIX/"
    chmod -R u+rwX "$STAGING_PREFIX"
  else
    WINEPREFIX="$STAGING_PREFIX" wineboot -u >/dev/null 2>&1 || true
    WINEPREFIX="$STAGING_PREFIX" wineserver -w >/dev/null 2>&1 || true
    if [[ -f /usr/local/share/retrom-compare/jp-fonts.reg ]]; then
      WINEPREFIX="$STAGING_PREFIX" wine regedit /usr/local/share/retrom-compare/jp-fonts.reg >/dev/null 2>&1 || true
      WINEPREFIX="$STAGING_PREFIX" wineserver -w >/dev/null 2>&1 || true
    fi
  fi
  if [[ -d "$STAGING_PREFIX/drive_c/users" ]]; then
    for udir in "$STAGING_PREFIX/drive_c/users"/*; do
      [[ -d "$udir" && ! -L "$udir" ]] || continue
      for sub in Desktop Documents Downloads Music Pictures Videos "My Documents" "Saved Games"; do
        if [[ -L "$udir/$sub" ]]; then
          rm -f "$udir/$sub"
          mkdir -p "$udir/$sub"
        fi
      done
    done
  fi
  # Align Wine NLS ACP/OEMCP with container LANG (template defaults to 932/ja_JP).
  TARGET_CP="932"
  case "${LANG:-ja_JP.UTF-8}" in
    zh_CN* ) TARGET_CP="936" ;;
    zh_TW*|zh_HK* ) TARGET_CP="950" ;;
    ko_KR* ) TARGET_CP="949" ;;
    en_* ) TARGET_CP="1252" ;;
  esac
  if [[ "$TARGET_CP" != "932" ]]; then
    CP_REG="/tmp/retrom-cp-${TARGET_CP}-$$.reg"
    printf 'REGEDIT4\n\n[HKEY_LOCAL_MACHINE\\System\\CurrentControlSet\\Control\\Nls\\CodePage]\n"ACP"="%s"\n"OEMCP"="%s"\n' "$TARGET_CP" "$TARGET_CP" > "$CP_REG"
    WINEPREFIX="$STAGING_PREFIX" wine regedit "$CP_REG" >/dev/null 2>&1 || true
    WINEPREFIX="$STAGING_PREFIX" wineserver -w >/dev/null 2>&1 || true
    rm -f "$CP_REG"
  fi
  mv "$STAGING_PREFIX" "$WINEPREFIX"
fi

DISPLAY_PID=""
ACTIVE_MODE="software-xvfb"
GL_RENDERER="llvmpipe"
WAYLAND_SOCK=""
XDG_RT_DIR=""

cleanup() {
  trap - TERM INT
  if [[ -f /tmp/retrom-compare-game.pid ]]; then
    GAME_PID="$(cat /tmp/retrom-compare-game.pid 2>/dev/null || true)"
    if [[ -n "$GAME_PID" ]]; then
      kill -TERM -- "-$GAME_PID" "$GAME_PID" 2>/dev/null || true
    fi
  fi
  if [[ -n "$DISPLAY_PID" ]]; then
    kill -TERM "$DISPLAY_PID" 2>/dev/null || true
    wait "$DISPLAY_PID" 2>/dev/null || true
  fi
}
trap 'cleanup; exit 143' TERM INT

USE_GPU="false"
if [[ "$GPU_MODE" == "dri" && -r /dev/dri/renderD128 && -w /dev/dri/renderD128 ]]; then
  USE_GPU="true"
fi

if [[ "$USE_GPU" == "true" ]]; then
  export LIBGL_ALWAYS_SOFTWARE=0
  XDG_RT_DIR="/tmp/xdg-rt"
  export XDG_RUNTIME_DIR="$XDG_RT_DIR"
  mkdir -p "$XDG_RUNTIME_DIR"
  chmod 700 "$XDG_RUNTIME_DIR"
  cat > /tmp/retrom-sway.conf <<EOF
xwayland force
output HEADLESS-1 mode ${SCREEN_W}x${SCREEN_H}@60Hz
for_window [class=.*] floating enable, border none
EOF
  WLR_BACKENDS=headless \
  WLR_LIBINPUT_NO_DEVICES=1 \
  WLR_RENDERER=gles2 \
  WLR_RENDER_DRM_DEVICE=/dev/dri/renderD128 \
    sway -c /tmp/retrom-sway.conf >/tmp/sway.log 2>&1 &
  DISPLAY_PID=$!

  X11_NUM=""
  for _ in $(seq 1 100); do
    for sock in /tmp/.X11-unix/X*; do
      if [[ -S "$sock" ]]; then
        X11_NUM="${sock##*/X}"
        break 2
      fi
    done
    sleep 0.1
  done
  for sock in "$XDG_RUNTIME_DIR"/wayland-*; do
    if [[ -S "$sock" ]]; then
      WAYLAND_SOCK="$(basename "$sock")"
      break
    fi
  done

  if [[ -n "$X11_NUM" && -n "$WAYLAND_SOCK" ]]; then
    export DISPLAY=":${X11_NUM}"
    export WAYLAND_DISPLAY="$WAYLAND_SOCK"
    GL_RENDERER=""
    if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
      GL_RENDERER="$(glxinfo -B 2>/dev/null | sed -n 's/^OpenGL renderer string: //p' | head -n 1 || true)"
    fi
    if [[ -n "$GL_RENDERER" ]]; then
      ACTIVE_MODE="gpu-dri"
    else
      kill -TERM "$DISPLAY_PID" 2>/dev/null || true
      wait "$DISPLAY_PID" 2>/dev/null || true
      USE_GPU="false"
      WAYLAND_SOCK=""
      XDG_RT_DIR=""
    fi
  else
    kill -TERM "$DISPLAY_PID" 2>/dev/null || true
    wait "$DISPLAY_PID" 2>/dev/null || true
    USE_GPU="false"
    WAYLAND_SOCK=""
    XDG_RT_DIR=""
  fi
fi

if [[ "$USE_GPU" != "true" ]]; then
  export LIBGL_ALWAYS_SOFTWARE=1
  export DISPLAY=":99"
  Xvfb :99 -screen 0 "${SCREEN_SIZE}x24" -fbdir /tmp/fb -nolisten tcp >/tmp/xvfb.log 2>&1 &
  DISPLAY_PID=$!
  for _ in $(seq 1 100); do
    if [[ -f /tmp/fb/Xvfb_screen0 ]]; then
      break
    fi
    sleep 0.1
  done
  GL_RENDERER="$(glxinfo -B 2>/dev/null | sed -n 's/^OpenGL renderer string: //p' | head -n 1 || echo 'llvmpipe')"
  ACTIVE_MODE="software-xvfb"
fi

# Start persistent wineserver and warm up Wine's X11 explorer.exe once before games launch
# (prevents first-launch explorer.exe race under Xwayland).
wineserver -p >/dev/null 2>&1 || true
python3 -c 'import sys; sys.path.insert(0, "/usr/local/share/retrom-compare"); import container_ops; container_ops.sync_game_overlay(True)'
if [[ "$ACTIVE_MODE" == "gpu-dri" ]]; then
  wine 'Z:\usr\local\share\retrom-compare\win_ctrl.exe' windows </dev/null >/dev/null 2>&1 || true
  sleep 0.4
  wine 'Z:\usr\local\share\retrom-compare\win_ctrl.exe' windows </dev/null >/dev/null 2>&1 || true
fi

python3 - "$DISPLAY_INFO_FILE" "$ACTIVE_MODE" "$DISPLAY" "$SCREEN_W" "$SCREEN_H" "$GL_RENDERER" "$LIBGL_ALWAYS_SOFTWARE" "$WAYLAND_SOCK" "$XDG_RT_DIR" <<'PY'
import json, sys
from pathlib import Path
Path(sys.argv[1]).write_text(json.dumps({
    "mode": sys.argv[2],
    "display": sys.argv[3],
    "width": int(sys.argv[4]),
    "height": int(sys.argv[5]),
    "glRenderer": sys.argv[6],
    "software": sys.argv[7] == "1",
    "waylandDisplay": sys.argv[8] or None,
    "xdgRuntimeDir": sys.argv[9] or None,
}, indent=2), encoding="utf-8")
PY

if [[ -n "${RETROM_COMPARE_AUTO_EXE:-}" ]]; then
  python3 /usr/local/share/retrom-compare/container_ops.py launch --exe "$RETROM_COMPARE_AUTO_EXE" --wait-window 0 >/tmp/retrom-compare-autolaunch.log 2>&1 || true
fi

wait "$DISPLAY_PID"
