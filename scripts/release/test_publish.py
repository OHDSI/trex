import io
import json
import os
from contextlib import chdir
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import publish


class ReleaseTest(unittest.TestCase):
    def test_channels(self):
        self.assertEqual(publish.config("v1.2.3"), ("1.2.3", "latest"))
        for label in ("alpha", "beta", "rc"):
            version = f"0.5.0-{label}.1"
            self.assertEqual(publish.config("v" + version), (version, "next"))

    def test_invalid_tags(self):
        for tag in ("v", "1.2.3", "v1", "v1.0", "v01.2.3", "v1.2.3-rc", "v1.2.3-rc.01", "v1.2.3/foo"):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                publish.config(tag)

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.enterContext(chdir(folder.name))
        self.enterContext(
            patch.dict(os.environ, PACKAGE_COUNT="1", EXTENSION_COUNT="1", GITHUB_SHA="commit", GITHUB_RUN_ID="123")
        )
        self.stage = Path("staging")
        self.tarball = self.stage / "npm-0/plugin.tgz"
        self.tarball.parent.mkdir(parents=True)
        self.version = "1.2.3-rc.1"
        data = json.dumps({"version": self.version, "name": "@trex/db"}).encode()
        with tarfile.open(self.tarball, "w:gz") as archive:
            info = tarfile.TarInfo("package/package.json")
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
        files = [f"release-jar/trexsql-{self.version}.jar"]
        for arch in publish.ARCHES:
            files.extend([f"ext-db-{arch}/db.trex", f"webapi-native-{arch}/libwebapi-native-{arch}.so"])
            files.extend(f"release-cli/cli_{system}_{arch}.tar.gz" for system in ("linux", "darwin", "windows"))
        for name in files:
            path = self.stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"asset")

    def test_wrong_version_and_missing_packages(self):
        with self.assertRaises(ValueError):
            publish.packages(self.stage, "9.9.9", 1)
        with self.assertRaises(ValueError):
            publish.packages(self.stage, self.version, 2)

    def test_missing_arch_blocks_publication(self):
        (self.stage / "ext-db-arm64/db.trex").unlink()
        with patch("publish.subprocess.run") as run, self.assertRaises(ValueError):
            publish.publish("v" + self.version, self.version, "next")
        run.assert_not_called()

    def test_mismatched_architectures(self):
        path = self.stage / "ext-db-arm64/db.trex"
        path.rename(path.with_name("other.trex"))
        with self.assertRaisesRegex(ValueError, "differ"):
            publish.assets(self.stage, Path("output"), self.version, 1)

    def test_registry_retry(self):
        with patch("publish.subprocess.run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, json.dumps(publish.digest(self.tarball, "sha1")))
            self.assertFalse(publish.unpublished("@trex/db", self.version, self.tarball))
            run.return_value = subprocess.CompletedProcess([], 0, '"different"')
            with self.assertRaises(ValueError):
                publish.unpublished("@trex/db", self.version, self.tarball)
            run.return_value = subprocess.CompletedProcess([], 1, "", "E403")
            with self.assertRaises(RuntimeError):
                publish.unpublished("@trex/db", self.version, self.tarball)

    def test_stable_image_aliases(self):
        self.assertEqual(
            publish.tags("trexsql", "", "1.2.3", "latest", "abc"), ["1.2.3", "sha-abc", "latest", "dev", "dev-sha-abc"]
        )
        self.assertEqual(
            publish.tags("trexsql", "prod-", "1.2.3", "latest", "abc"), ["prod-1.2.3", "prod-sha-abc", "prod"]
        )

    def test_prerelease_end_to_end(self):
        with (
            patch("publish.subprocess.check_output", return_value="Digest: sha256:" + "a" * 64),
            patch("publish.subprocess.run") as run,
        ):
            run.return_value = subprocess.CompletedProcess([], 1, "", "E404")
            publish.publish("v" + self.version, self.version, "next")
        calls = [call.args[0] for call in run.call_args_list]
        self.assertEqual(calls[1][-2:], ["--tag", "next"])
        self.assertEqual(len(calls), 6)
        for command in calls[2:5]:
            self.assertEqual(command[:4], ["docker", "buildx", "imagetools", "create"])
            self.assertEqual(sum("@sha256:" in arg for arg in command), 2)
            self.assertFalse(any(arg.endswith((":latest", ":dev", ":prod")) for arg in command))
        self.assertEqual(calls[-1][:4], ["gh", "release", "create", "v" + self.version])
        self.assertIn("--prerelease", calls[-1])
        checksums = Path("release-assets/SHA256SUMS").read_text()
        self.assertIn("db-linux-amd64.trex", checksums)
        self.assertIn("images.txt", checksums)
