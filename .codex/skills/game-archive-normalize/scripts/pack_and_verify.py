#!/usr/bin/env python3
"""Pack normalized game root directories as store-mode ZIP64 archives and verify them."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from collections import Counter
from collections.abc import Callable, Iterable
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


def write_zip(src_dir: Path, candidate: Path) -> int:
    def raise_walk_error(error: OSError) -> None:
        raise error

    file_count = 0
    with zipfile.ZipFile(candidate, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
        for dirpath, dirnames, filenames in os.walk(src_dir, onerror=raise_walk_error):
            dirnames.sort()
            for filename in sorted(filenames):
                full_path = Path(dirpath) / filename
                zf.write(full_path, arcname=full_path.relative_to(src_dir).as_posix())
                file_count += 1
    if not file_count:
        raise ValueError(f"Refusing to create empty archive from {src_dir}")
    return file_count


def verify_runtime_files(zf: zipfile.ZipFile, expected: dict) -> None:
    counts = Counter(info.filename for info in zf.infolist() if not info.is_dir())
    for member, digest in expected.items():
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
            raise ValueError(f"Invalid SHA-256 in runtime manifest for {member!r}")
        if counts[member] != 1:
            raise ValueError(f"Expected one runtime member {member!r}, found {counts[member]}")
        with zf.open(member) as source:
            checksum = hashlib.sha256()
            for block in iter(lambda: source.read(1024 * 1024), b""):
                checksum.update(block)
        if checksum.hexdigest() != digest.lower():
            raise ValueError(f"Runtime SHA-256 mismatch for {member!r}")


def verify_zip(
    zip_path: Path,
    *,
    require_root_exe: bool = True,
    allow_backups: bool = False,
    runtime_files: dict | None = None,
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

        if runtime_files is not None:
            verify_runtime_files(zf, runtime_files)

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


def check_candidate(path: Path, args: argparse.Namespace) -> None:
    evidence = ["ZIP structure and CRC"]
    runtime_files = None
    if args.references is not None:
        if path.name not in args.references:
            raise ValueError(f"No runtime manifest entry for {path.name}")
        runtime_files = args.references[path.name]
        if not isinstance(runtime_files, dict) or not runtime_files:
            raise ValueError("Runtime manifest needs a non-empty file map for this ZIP")
        evidence.append(f"{len(runtime_files)} runtime file hash(es)")
    count, size, tops = verify_zip(
        path,
        require_root_exe=not args.no_exe_check,
        allow_backups=args.allow_backups,
        runtime_files=runtime_files,
    )
    if args.runtime_check:
        subprocess.run([args.runtime_check, path], check=True)
        evidence.append("runtime validator passed")
    elif runtime_files is None:
        evidence.append("runtime resources not checked")
    print(
        f"OK: {path.name} | {count} files | {size:,} bytes | {', '.join(evidence)} | tops={tops[:6]}",
        flush=True,
    )


def pack_one(src: Path, out: Path, args: argparse.Namespace) -> None:
    if not src.is_dir():
        raise ValueError(f"Source directory does not exist: {src}")
    if out.is_relative_to(src.resolve()):
        raise ValueError(f"Output must be outside the game directory: {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent, prefix=".normalize-") as work:
        candidate = Path(work) / out.name
        count = write_zip(src, candidate)
        size = candidate.stat().st_size
        if not args.no_verify:
            check_candidate(candidate, args)
        candidate.replace(out)
    status = " (unverified)" if args.no_verify else ""
    print(f"PACKED{status}: {out} | {count} files | {size:,} bytes", flush=True)


def cmd_pack_one(args: argparse.Namespace) -> int:
    pack_one(Path(args.src_dir).resolve(), Path(args.out_zip).resolve(), args)
    return 0


def cmd_pack_dir(args: argparse.Namespace) -> int:
    staged = Path(args.staged_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    if not staged.is_dir():
        raise ValueError(f"Staged directory does not exist: {staged}")

    subdirs = sorted(p for p in staged.iterdir() if p.is_dir())
    if not subdirs:
        raise ValueError(f"No game directories found under {staged}")

    return run_batch(subdirs, lambda src: pack_one(src, out_dir / f"{src.name}.zip", args))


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

    return run_batch(zips, lambda path: check_candidate(path, args))


def run_batch(paths: Iterable[Path], operation: Callable[[Path], None]) -> int:
    result = 0
    for path in paths:
        try:
            operation(path)
        except (ValueError, OSError, RuntimeError, zipfile.BadZipFile, subprocess.CalledProcessError) as exc:
            print(f"ERROR: {path.name}: {exc}", file=sys.stderr, flush=True)
            result = 1
    return result


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Pack normalized game directories as store-mode ZIP64 archives and verify them."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_one = sub.add_parser("pack-one", help="Pack a single game root directory into a ZIP file.")
    p_one.add_argument("src_dir", help="Normalized game root directory (its contents become ZIP root).")
    p_one.add_argument("out_zip", help="Output .zip file path.")
    p_one.add_argument("--no-verify", action="store_true", help="Write an unverified diagnostic ZIP.")
    p_one.add_argument("--no-exe-check", action="store_true", help="Do not require a .exe at ZIP root.")
    p_one.add_argument("--allow-backups", action="store_true", help="Allow known backup directory names at root.")
    p_one.set_defaults(func=cmd_pack_one)

    p_dir = sub.add_parser("pack-dir", help="Pack every immediate subdirectory of staged_dir into out_dir.")
    p_dir.add_argument("staged_dir", help="Directory containing one subdirectory per normalized game.")
    p_dir.add_argument("out_dir", help="Output directory for <game>.zip archives.")
    p_dir.add_argument("--no-verify", action="store_true", help="Write unverified diagnostic ZIPs.")
    p_dir.add_argument("--no-exe-check", action="store_true", help="Do not require a .exe at ZIP root.")
    p_dir.add_argument("--allow-backups", action="store_true", help="Allow known backup directory names at root.")
    p_dir.set_defaults(func=cmd_pack_dir)

    p_ver = sub.add_parser("verify", help="Verify a single ZIP file or all ZIP files in a directory.")
    p_ver.add_argument("target", help="Path to a .zip file or a directory of .zip files.")
    p_ver.add_argument("--no-exe-check", action="store_true", help="Do not require a .exe at ZIP root.")
    p_ver.add_argument("--allow-backups", action="store_true", help="Allow known backup directory names at root.")
    p_ver.set_defaults(func=cmd_verify)

    for command in (p_one, p_dir, p_ver):
        command.add_argument(
            "--runtime-manifest", type=Path,
            help="JSON mapping ZIP names to runtime member paths and their reference SHA-256 hashes.",
        )
        command.add_argument(
            "--runtime-check", type=Path,
            help="Path to a trusted executable that takes one ZIP path and exits zero on success.",
        )

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        if getattr(args, "no_verify", False) and (args.runtime_manifest or args.runtime_check):
            raise ValueError("--no-verify conflicts with runtime verification")
        args.references = None
        if args.runtime_manifest is not None:
            args.references = json.loads(args.runtime_manifest.read_text(encoding="utf-8"))
            if not isinstance(args.references, dict):
                raise ValueError("Runtime manifest must map ZIP names to runtime files")
        if args.runtime_check:
            args.runtime_check = args.runtime_check.resolve()
        return args.func(args)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
