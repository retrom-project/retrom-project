#!/usr/bin/env python3
"""Unit tests for wine_env.py host CLI."""

from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "scripts" / "wine_env.py"
SPEC = importlib.util.spec_from_file_location("wine_env", SCRIPT_PATH)
assert SPEC and SPEC.loader
wine_env = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(wine_env)


class TestWineEnv(unittest.TestCase):
    def test_validate_session_name(self) -> None:
        self.assertEqual(wine_env.validate_session_name("amakano2s"), "amakano2s")
        self.assertEqual(wine_env.validate_session_name("cs2_abi-70"), "cs2_abi-70")
        for bad in ["", "../escape", "UPPER", "has space", "-leading", "a" * 49]:
            with self.assertRaises(ValueError):
                wine_env.validate_session_name(bad)

    def test_validate_screen_size(self) -> None:
        self.assertEqual(wine_env.validate_screen_size("1360x820"), "1360x820")
        self.assertEqual(wine_env.validate_screen_size("1920x1080"), "1920x1080")
        for bad in ["0x0", "800", "800x600x24", "1360x820;rm"]:
            with self.assertRaises(ValueError):
                wine_env.validate_screen_size(bad)

    def test_build_start_cmd_mounts_game_readonly_and_sets_user(self) -> None:
        cmd = wine_env.build_start_cmd(
            session="demo1",
            game_dir=Path("/data/game/demo"),
            state_dir=Path("/tmp/state/demo1"),
            image="retrom-live-compare-wine:bookworm",
            arch="win32",
            locale="ja_JP.UTF-8",
            screen="1360x820",
            exe="game.exe",
            uid=1000,
            gid=1000,
        )
        self.assertIn("retrom-compare-demo1", cmd)
        self.assertIn("/data/game/demo:/game:ro", cmd)
        self.assertIn("/tmp/state/demo1:/work/state:rw", cmd)
        self.assertIn("1000:1000", cmd)
        self.assertIn("RETROM_COMPARE_AUTO_EXE=game.exe", cmd)
        self.assertIn("WINEARCH=win32", cmd)
        self.assertIn("RETROM_COMPARE_GPU=none", cmd)
        self.assertEqual(cmd[-1], "retrom-live-compare-wine:bookworm")

    def test_build_start_cmd_gpu_dri_passes_device_and_groups(self) -> None:
        cmd = wine_env.build_start_cmd(
            session="gpu1",
            game_dir=Path("/data/game/demo"),
            state_dir=Path("/tmp/state/gpu1"),
            image="retrom-live-compare-wine:bookworm",
            arch="win32",
            locale="ja_JP.UTF-8",
            screen="1600x960",
            exe="game.exe",
            uid=1000,
            gid=1000,
            gpu_mode="dri",
            dri_gids=[44, 106],
        )
        self.assertIn("RETROM_COMPARE_GPU=dri", cmd)
        self.assertIn("/dev/dri:/dev/dri", cmd)
        self.assertIn("44", cmd)
        self.assertIn("106", cmd)

    def test_build_start_cmd_rejects_invalid_arch(self) -> None:
        with self.assertRaises(ValueError):
            wine_env.build_start_cmd(
                session="demo1",
                game_dir=Path("/data/game/demo"),
                state_dir=Path("/tmp/state/demo1"),
                image="retrom-live-compare-wine:bookworm",
                arch="arm64",
                locale="ja_JP.UTF-8",
                screen="1360x820",
                exe=None,
                uid=1000,
                gid=1000,
            )

    def test_parser_subcommands(self) -> None:
        parser = wine_env.build_parser()
        args = parser.parse_args([
            "start", "--name", "cs2-test", "--game-dir", "/tmp/g", "--exe", "app.exe"
        ])
        self.assertEqual(args.command, "start")
        self.assertEqual(args.name, "cs2-test")
        self.assertEqual(args.arch, "win32")

        args2 = parser.parse_args(["save-snapshot", "--name", "cs2-test", "--label", "branch-a", "--force"])
        self.assertEqual(args2.command, "save-snapshot")
        self.assertEqual(args2.label, "branch-a")
        self.assertTrue(args2.force)

        args3 = parser.parse_args(["burst", "--name", "cs2-test", "--out-dir", "/tmp/out", "--hz", "120"])
        self.assertEqual(args3.command, "burst")
        self.assertEqual(args3.hz, 120.0)


if __name__ == "__main__":
    unittest.main()
