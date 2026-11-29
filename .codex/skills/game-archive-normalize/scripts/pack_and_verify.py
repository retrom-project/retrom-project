#!/usr/bin/env python3
"""Pack normalized game root directories as store-mode ZIP64 archives and verify them."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

BACKUP_DIR_NAMES = {
    "汉化补丁备份",
    "汉化补丁单独备份",
    "R18补丁备份",
    "官方修正补丁备份",
    "免CD补丁备份",
    "免DVD补丁备份",
    "原版备份",
    "全CG存档",
}


def pack_one(src_dir: Path, out_zip: Path) -> tuple[int, int]:
    if not src_dir.is_dir():
        raise ValueError(f"Source directory does not exist: {src_dir}")

    out_zip.parent.mkdir(parents=True, exist_ok=True)
    tmp_zip = out_zip.with_suffix(out_zip.suffix + ".tmp")
    if tmp_zip.exists():
        tmp_zip.unlink()

    file_count = 0
    try:
        with zipfile.ZipFile(
            tmp_zip,
            mode="w",
            compression=zipfile.ZIP_STORED,
            allowZip64=True,
        ) as zf:
            for dirpath, dirnames, filenames in os.walk(src_dir):
                dirnames.sort()
                filenames.sort()
                for filename in filenames:
                    full_path = Path(dirpath) / filename
                    rel_path = full_path.relative_to(src_dir).as_posix()
                    zf.write(full_path, arcname=rel_path)
                    file_count += 1
        if file_count == 0:
            raise ValueError(f"Refusing to create empty archive from {src_dir}")
        tmp_zip.replace(out_zip)
    except Exception:
        if tmp_zip.exists():
            tmp_zip.unlink()
        raise

    return file_count, out_zip.stat().st_size


def verify_zip(
    zip_path: Path,
    *,
    require_root_exe: bool = True,
    allow_backups: bool = False,
) -> tuple[int, int, list[str]]:
    if not zip_path.is_file():
        raise ValueError(f"ZIP file not found: {zip_path}")

    with zipfile.ZipFile(zip_path, mode="r") as zf:
        infos = zf.infolist()
        if not infos:
            raise ValueError(f"{zip_path.name}: archive is empty")

        non_store = [
            (i.filename, i.compress_type)
            for i in infos
            if i.compress_type != zipfile.ZIP_STORED
        ]
        if non_store:
            sample = ", ".join(f"{n}(method={m})" for n, m in non_store[:5])
            raise ValueError(f"{zip_path.name}: non-store entries found: {sample}")

        size_mismatch = [
            i.filename for i in infos if i.compress_size != i.file_size
        ]
        if size_mismatch:
            raise ValueError(
                f"{zip_path.name}: compress_size != file_size for {size_mismatch[:5]}"
            )

        tops = sorted({i.filename.split("/", 1)[0] for i in infos})
        if len(tops) == 1 and any("/" in i.filename for i in infos):
            raise ValueError(
                f"{zip_path.name}: archive is wrapped in a single top-level directory ({tops[0]}/); "
                "repack with game directory contents directly at archive root"
            )

        if require_root_exe:
            root_files = [
                i.filename
                for i in infos
                if "/" not in i.filename and not i.is_dir()
            ]
            if not any(f.lower().endswith(".exe") for f in root_files):
                raise ValueError(
                    f"{zip_path.name}: no .exe found at archive root (top entries: {tops[:8]})"
                )

        if not allow_backups:
            found_backups = sorted(set(tops) & BACKUP_DIR_NAMES)
            if found_backups:
                raise ValueError(
                    f"{zip_path.name}: leftover backup folders at root: {found_backups}"
                )

        if shutil.which("7z") is None:
            bad = zf.testzip()
            if bad is not None:
                raise ValueError(f"{zip_path.name}: CRC failure on entry {bad}")

    if shutil.which("7z") is not None:
        proc = subprocess.run(
            ["7z", "t", str(zip_path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        if proc.returncode != 0:
            raise ValueError(f"{zip_path.name}: 7z integrity test failed:\n{proc.stdout}")

    return len(infos), zip_path.stat().st_size, tops


def cmd_pack_one(args: argparse.Namespace) -> int:
    src = Path(args.src_dir).resolve()
    out = Path(args.out_zip).resolve()
    count, size = pack_one(src, out)
    print(f"PACKED: {out} | {count} files | {size:,} bytes", flush=True)
    if not args.no_verify:
        v_count, v_size, tops = verify_zip(
            out,
            require_root_exe=not args.no_exe_check,
            allow_backups=args.allow_backups,
        )
        print(
            f"OK: {out.name} | {v_count} files | {v_size:,} bytes | store-only | tops={tops[:6]}",
            flush=True,
        )
    return 0


def cmd_pack_dir(args: argparse.Namespace) -> int:
    staged = Path(args.staged_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    if not staged.is_dir():
        raise ValueError(f"Staged directory does not exist: {staged}")

    subdirs = sorted(p for p in staged.iterdir() if p.is_dir())
    if not subdirs:
        raise ValueError(f"No game directories found under {staged}")

    for src in subdirs:
        out = out_dir / f"{src.name}.zip"
        count, size = pack_one(src, out)
        print(f"PACKED: {out} | {count} files | {size:,} bytes", flush=True)
        if not args.no_verify:
            v_count, v_size, tops = verify_zip(
                out,
                require_root_exe=not args.no_exe_check,
                allow_backups=args.allow_backups,
            )
            print(
                f"OK: {out.name} | {v_count} files | {v_size:,} bytes | store-only | tops={tops[:6]}",
                flush=True,
            )
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    target = Path(args.target).resolve()
    if target.is_file():
        zips = [target]
    elif target.is_dir():
        zips = sorted(p for p in target.iterdir() if p.is_file() and p.suffix.lower() == ".zip")
    else:
        raise ValueError(f"Target not found: {target}")

    if not zips:
        raise ValueError(f"No .zip files found in {target}")

    for zp in zips:
        v_count, v_size, tops = verify_zip(
            zp,
            require_root_exe=not args.no_exe_check,
            allow_backups=args.allow_backups,
        )
        print(
            f"OK: {zp.name} | {v_count} files | {v_size:,} bytes | store-only | tops={tops[:6]}",
            flush=True,
        )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Pack normalized game directories as store-mode ZIP64 archives and verify them."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_one = sub.add_parser("pack-one", help="Pack a single game root directory into a ZIP file.")
    p_one.add_argument("src_dir", help="Normalized game root directory (its contents become ZIP root).")
    p_one.add_argument("out_zip", help="Output .zip file path.")
    p_one.add_argument("--no-verify", action="store_true", help="Skip verification after packing.")
    p_one.add_argument("--no-exe-check", action="store_true", help="Do not require a .exe at ZIP root.")
    p_one.add_argument("--allow-backups", action="store_true", help="Allow known backup directory names at root.")
    p_one.set_defaults(func=cmd_pack_one)

    p_dir = sub.add_parser("pack-dir", help="Pack every immediate subdirectory of staged_dir into out_dir.")
    p_dir.add_argument("staged_dir", help="Directory containing one subdirectory per normalized game.")
    p_dir.add_argument("out_dir", help="Output directory for <game>.zip archives.")
    p_dir.add_argument("--no-verify", action="store_true", help="Skip verification after packing.")
    p_dir.add_argument("--no-exe-check", action="store_true", help="Do not require a .exe at ZIP root.")
    p_dir.add_argument("--allow-backups", action="store_true", help="Allow known backup directory names at root.")
    p_dir.set_defaults(func=cmd_pack_dir)

    p_ver = sub.add_parser("verify", help="Verify a single ZIP file or all ZIP files in a directory.")
    p_ver.add_argument("target", help="Path to a .zip file or a directory of .zip files.")
    p_ver.add_argument("--no-exe-check", action="store_true", help="Do not require a .exe at ZIP root.")
    p_ver.add_argument("--allow-backups", action="store_true", help="Allow known backup directory names at root.")
    p_ver.set_defaults(func=cmd_verify)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
