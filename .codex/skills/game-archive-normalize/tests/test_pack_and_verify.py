import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "pack_and_verify.py"


class PackagingTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        self.staged = self.work / "staged"
        self.out = self.work / "output"
        self.manifest = self.work / "reference.json"

    def game(self, name, files):
        root = self.staged / name
        for member, content in {"play.exe": b"launcher", **files}.items():
            path = root / member
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        return root

    def references(self, titles):
        manifest = {
            title: {path: hashlib.sha256(data).hexdigest() for path, data in files.items()}
            for title, files in titles.items()
        }
        self.manifest.write_text(json.dumps(manifest), encoding="utf-8")
        return ["--runtime-manifest", self.manifest]

    def cli(self, *args, success=True):
        result = subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0 if success else 1, result.stdout + result.stderr)
        return result

    def test_install_output_coexists_with_media_and_wrong_bytes_cannot_replace_it(self):
        root = self.game("Mixed", {"data/story": b"live", "media/story": b"disc"})
        out = self.out / "Mixed.zip"
        reference = self.references({out.name: {"data/story": b"live"}})
        self.cli("pack-one", root, out, *reference)
        original = out.read_bytes()
        with zipfile.ZipFile(out) as archive:
            self.assertEqual(archive.read("media/story"), b"disc")
        (root / "data/story").write_bytes(b"disc")
        failed = self.cli("pack-one", root, out, *reference, success=False)
        self.assertIn("SHA-256 mismatch", failed.stderr)
        self.assertEqual(out.read_bytes(), original)
        self.cli("verify", out, *reference)
        self.assertEqual(list(self.out.iterdir()), [out])

    def test_batch_with_missing_target_keeps_going_and_accepts_byte_copy(self):
        self.game("A", {"media/content": b"source"})
        self.game("B", {"data/content": b"source"})
        self.game("C", {"play.exe": b"unassessed"})
        reference = self.references({title: {"data/content": b"source"} for title in ("A.zip", "B.zip")})
        result = self.cli("pack-dir", self.staged, self.out, *reference, success=False)
        self.assertIn("data/content", result.stderr)
        self.assertIn("No runtime manifest entry for C.zip", result.stderr)
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), ["B.zip"])
        self.cli("verify", self.out, *reference)

    def test_validator_checks_late_content_inside_candidate_and_existing_zip(self):
        root = self.game("Story", {"chapters": b"opening\nending"})
        out = self.out / "Story.zip"
        validator = self.work / "check chapters"
        validator.write_text(
            f"#!{sys.executable}\n"
            "import sys, zipfile\n"
            "from pathlib import Path\n"
            "path = Path(sys.argv[1])\n"
            "with zipfile.ZipFile(path) as archive:\n"
            "    valid = path.name == 'Story.zip' and archive.read('chapters').splitlines() == [b'opening', b'ending']\n"
            "sys.exit(0 if valid else 1)\n"
        )
        validator.chmod(0o700)
        self.cli("pack-one", root, out, "--runtime-check", validator)
        original = out.read_bytes()
        (root / "chapters").write_bytes(b"opening\nbroken")
        self.cli("pack-one", root, out, "--runtime-check", validator, success=False)
        self.assertEqual(out.read_bytes(), original)
        diagnostic = self.work / "diagnostic" / out.name
        self.cli("pack-one", root, diagnostic)
        self.cli("verify", diagnostic, "--runtime-check", validator, success=False)
        self.cli("verify", out, "--runtime-check", validator)

    def test_container_failure_and_conflicting_options_keep_previous_output(self):
        root = self.game("Title", {"data/table": b"v1"})
        out = self.out / "Title.zip"
        self.cli("pack-one", root, out)
        original = out.read_bytes()
        (root / "play.exe").unlink()
        self.cli("pack-one", root, out, success=False)
        reference = self.references({out.name: {"data/table": b"v1"}})
        self.cli("pack-one", root, out, "--no-verify", *reference, success=False)
        self.assertEqual(out.read_bytes(), original)

    def test_portable_entrypoint_uses_the_same_runtime_checks(self):
        root = self.game("Portable", {"run": b"launcher", "assets/index": b"index"})
        (root / "play.exe").unlink()
        out = self.out / "Portable.zip"
        reference = self.references({out.name: {"run": b"launcher", "assets/index": b"index"}})
        self.cli("pack-one", root, out, "--no-exe-check", *reference)
        self.cli("verify", out, "--no-exe-check", *reference)
        structure_only = self.cli("verify", out, "--no-exe-check")
        self.assertIn("runtime resources not checked", structure_only.stdout)


if __name__ == "__main__":
    unittest.main()
