import json
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


TOOLS_DIR = Path(__file__).resolve().parent
SANITIZE = TOOLS_DIR / "sanitize.py"
ROLLBACK = TOOLS_DIR / "rollback.py"


def write_log(path, root, entry):
    with path.open("w", encoding="utf-8") as handle:
        handle.write(json.dumps({
            "op": "meta",
            "version": "1.8",
            "mode": "apply",
            "target": f"utf8:{root}",
        }) + "\n")
        handle.write(json.dumps(entry) + "\n")


class SanitizeToolsTests(unittest.TestCase):
    def test_dry_run_command_applies_with_a_new_journal(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "target with spaces"
            root.mkdir()
            (root / "bad:name").write_text("content", encoding="utf-8")
            dry_run_log = Path(temp_dir) / "dry-run.jsonl"

            dry_run = subprocess.run(
                [sys.executable, str(SANITIZE), str(root), "--log", str(dry_run_log)],
                check=True,
                capture_output=True,
                text=True,
            )
            command_text = dry_run.stdout.split("Для применения выполните:\n", 1)[1].splitlines()[0].strip()
            command = shlex.split(command_text)
            self.assertNotIn("--log", command)

            applied = subprocess.run(command, check=True, capture_output=True, text=True)
            self.assertEqual((root / "bad_name").read_text(encoding="utf-8"), "content")
            self.assertTrue(dry_run_log.exists())
            apply_log = applied.stdout.strip().split("Журнал: ")[-1]
            self.assertTrue(Path(apply_log).exists())
            self.assertNotEqual(Path(apply_log), dry_run_log)
            rename_records = [
                item for item in map(json.loads, Path(apply_log).read_text(encoding="utf-8").splitlines())
                if item.get("op") == "rename"
            ]
            rename_record = rename_records[-1]
            self.assertEqual(rename_record["status"], "applied")
            self.assertIsInstance(rename_record["source_dev"], int)
            self.assertIsInstance(rename_record["source_ino"], int)

    def test_recover_planned_restores_the_original_object(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "root"
            root.mkdir()
            old_path = root / "old:name"
            new_path = root / "old_name"
            old_path.write_text("original", encoding="utf-8")
            source_info = old_path.lstat()
            old_path.rename(new_path)
            log_path = Path(temp_dir) / "apply.jsonl"
            write_log(log_path, root, {
                "op": "rename",
                "id": 1,
                "old": f"utf8:{old_path}",
                "new": f"utf8:{new_path}",
                "status": "planned",
                "source_dev": source_info.st_dev,
                "source_ino": source_info.st_ino,
            })

            dry_run = subprocess.run(
                [sys.executable, str(ROLLBACK), str(log_path), "--recover-planned"],
                capture_output=True,
                text=True,
            )
            command_text = dry_run.stdout.split("Для выполнения отката:\n", 1)[1].splitlines()[0].strip()
            result = subprocess.run(shlex.split(command_text), capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(old_path.read_text(encoding="utf-8"), "original")
            self.assertFalse(new_path.exists())

    def test_recover_planned_refuses_a_different_object_at_new_path(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "root"
            root.mkdir()
            old_path = root / "old:name"
            parked_path = root / "parked"
            new_path = root / "old_name"
            old_path.write_text("original", encoding="utf-8")
            source_info = old_path.lstat()
            old_path.rename(parked_path)
            new_path.write_text("unrelated", encoding="utf-8")
            log_path = Path(temp_dir) / "apply.jsonl"
            write_log(log_path, root, {
                "op": "rename",
                "id": 1,
                "old": f"utf8:{old_path}",
                "new": f"utf8:{new_path}",
                "status": "planned",
                "source_dev": source_info.st_dev,
                "source_ino": source_info.st_ino,
            })

            result = subprocess.run(
                [sys.executable, str(ROLLBACK), str(log_path), "--recover-planned", "--apply"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("не совпадает с исходным", result.stderr)
            self.assertEqual(new_path.read_text(encoding="utf-8"), "unrelated")

    def test_rollback_rejects_symlink_parent_directories(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "root"
            outside = Path(temp_dir) / "outside"
            root.mkdir()
            outside.mkdir()
            (root / "nested").symlink_to(outside, target_is_directory=True)
            current_path = root / "nested" / "sanitized"
            original_path = root / "nested" / "original"
            actual_current_path = outside / "sanitized"
            actual_current_path.write_text("keep", encoding="utf-8")
            source_info = actual_current_path.lstat()
            log_path = Path(temp_dir) / "apply.jsonl"
            write_log(log_path, root, {
                "op": "rename",
                "id": 1,
                "old": f"utf8:{original_path}",
                "new": f"utf8:{current_path}",
                "status": "applied",
                "source_dev": source_info.st_dev,
                "source_ino": source_info.st_ino,
            })

            result = subprocess.run(
                [sys.executable, str(ROLLBACK), str(log_path), "--apply"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("проходит через ссылку", result.stderr)
            self.assertEqual(actual_current_path.read_text(encoding="utf-8"), "keep")

    def test_malformed_non_object_journal_fails_cleanly(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            log_path = Path(temp_dir) / "malformed.jsonl"
            log_path.write_text("[]\n", encoding="utf-8")

            result = subprocess.run(
                [sys.executable, str(ROLLBACK), str(log_path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 2)
            self.assertNotIn("Traceback", result.stderr)
            self.assertIn("JSON-объектом", result.stderr)

    def test_recover_planned_requires_object_identity(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "root"
            root.mkdir()
            old_path = root / "old:name"
            new_path = root / "old_name"
            old_path.write_text("original", encoding="utf-8")
            old_path.rename(new_path)
            log_path = Path(temp_dir) / "apply.jsonl"
            write_log(log_path, root, {
                "op": "rename",
                "id": 1,
                "old": f"utf8:{old_path}",
                "new": f"utf8:{new_path}",
                "status": "planned",
            })

            result = subprocess.run(
                [sys.executable, str(ROLLBACK), str(log_path), "--recover-planned", "--apply"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("нет идентификатора исходного объекта", result.stderr)
            self.assertEqual(new_path.read_text(encoding="utf-8"), "original")


if __name__ == "__main__":
    unittest.main()
