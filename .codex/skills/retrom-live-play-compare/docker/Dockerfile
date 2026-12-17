# syntax=docker/dockerfile:1

FROM debian:bookworm-slim AS win-ctrl-builder
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        gcc-mingw-w64-i686 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY win_ctrl.c /src/win_ctrl.c
RUN mkdir -p /out \
    && i686-w64-mingw32-gcc -O2 -s -Wall -Wextra -o /out/win_ctrl.exe /src/win_ctrl.c -luser32 -lkernel32

FROM debian:bookworm-slim

RUN dpkg --add-architecture i386 \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        wine \
        wine32:i386 \
        wine64 \
        libgl1 \
        libgl1-mesa-dri \
        libglx-mesa0 \
        libgl1:i386 \
        libgl1-mesa-dri:i386 \
        libglx-mesa0:i386 \
        libxcomposite1 \
        libxcomposite1:i386 \
        libxcursor1 \
        libxcursor1:i386 \
        libxi6:i386 \
        libxinerama1:i386 \
        libxrandr2:i386 \
        libxrender1:i386 \
        mesa-utils \
        sway \
        xwayland \
        grim \
        x11-utils \
        xvfb \
        xauth \
        xdotool \
        locales \
        fonts-wine \
        fonts-vlgothic \
        fonts-wqy-microhei \
        python3 \
        python3-pil \
        procps \
        ca-certificates \
    && sed -i 's/# ja_JP.UTF-8 UTF-8/ja_JP.UTF-8 UTF-8/' /etc/locale.gen \
    && sed -i 's/# zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen \
    && sed -i 's/# en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen \
    && locale-gen \
    && mkdir -p /tmp/.X11-unix /usr/local/share/retrom-compare /work /game \
    && chmod 1777 /tmp/.X11-unix \
    && printf 'pcm.!default { type null }\nctl.!default { type null }\n' > /etc/asound.conf \
    && rm -rf /var/lib/apt/lists/*

# Allow arbitrary host --user uid:gid without an /etc/passwd entry to connect to container-local Xwayland.
RUN mv /usr/bin/Xwayland /usr/bin/Xwayland.real \
    && printf '#!/bin/sh\nexec /usr/bin/Xwayland.real -ac "$@"\n' > /usr/bin/Xwayland \
    && chmod 0755 /usr/bin/Xwayland

COPY --from=win-ctrl-builder /out/win_ctrl.exe /usr/local/share/retrom-compare/win_ctrl.exe
COPY jp-fonts.reg /usr/local/share/retrom-compare/jp-fonts.reg
COPY container_ops.py /usr/local/share/retrom-compare/container_ops.py
COPY entrypoint.sh /usr/local/bin/retrom-compare-entrypoint.sh
RUN chmod 0755 /usr/local/bin/retrom-compare-entrypoint.sh /usr/local/share/retrom-compare/container_ops.py

# Pre-warm a reusable win32 Wine prefix with CJK fonts and CP932 defaults so container startup takes ~1-2s.
RUN WINEPREFIX=/opt/wine-prefix-template WINEARCH=win32 WINEDEBUG=-all \
    sh -c ' \
      mkdir -p "$WINEPREFIX" && \
      wineboot -u && \
      wineserver -w && \
      mkdir -p "$WINEPREFIX/drive_c/windows/Fonts" && \
      cp /usr/share/fonts/truetype/vlgothic/VL-Gothic-Regular.ttf "$WINEPREFIX/drive_c/windows/Fonts/" && \
      cp /usr/share/fonts/truetype/vlgothic/VL-PGothic-Regular.ttf "$WINEPREFIX/drive_c/windows/Fonts/" && \
      cp /usr/share/fonts/truetype/wqy/wqy-microhei.ttc "$WINEPREFIX/drive_c/windows/Fonts/" && \
      wine regedit /usr/local/share/retrom-compare/jp-fonts.reg && \
      wineserver -w && \
      chmod -R a+rX "$WINEPREFIX" \
    '

ENV HOME=/work/state/home \
    LANG=ja_JP.UTF-8 \
    LC_ALL=ja_JP.UTF-8 \
    WINEDEBUG=-all \
    WINEDLLOVERRIDES=winegstreamer=d \
    MESA_GL_VERSION_OVERRIDE=3.3

WORKDIR /work
ENTRYPOINT ["/usr/local/bin/retrom-compare-entrypoint.sh"]
