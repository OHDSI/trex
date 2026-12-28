"""Local Docker regression check, using a pre-pulled disposable Python image."""
import io
import tarfile
import unittest

from runner import execute

IMAGE = "python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc"


def snapshot():
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        entry = tarfile.TarInfo("repo/a.py")
        entry.size = 3
        tar.addfile(entry, io.BytesIO(b"x=0"))
    archive.seek(0)
    return archive


class RunnerTest(unittest.TestCase):
    def test_red_then_green(self):
        payload = {
            "test": "test_a.py",
            "files": [{"path": "test_a.py", "content": "import a;assert a.x==1"}],
            "argv": ["python3", "{test}"],
        }
        self.assertEqual(execute(IMAGE, snapshot(), payload), {"code": 1, "assertion": True})
        payload["files"].append({"path": "a.py", "content": "x=1"})
        self.assertEqual(execute(IMAGE, snapshot(), payload)["code"], 0)

    def test_boot_failure_is_not_reproduction(self):
        payload = {"test": "test_a.py", "files": [], "argv": ["python3", "-c", "assert False"]}
        self.assertFalse(execute(IMAGE, snapshot(), payload)["assertion"])

    def test_unpinned_image_never_runs(self):
        with self.assertRaises(ValueError):
            execute("python:latest", snapshot(), {})


if __name__ == "__main__":
    unittest.main()
