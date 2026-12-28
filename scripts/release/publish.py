"""Prepare and publish a Trex tag from the artifacts of a single Actions run."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile

ARCHES = ("amd64", "arm64")
IMAGES = (("trexsql", ""), ("trexsql", "prod-"), ("trex-studio", ""))


def config(tag):
    number = r"(?:0|[1-9][0-9]*)"
    if not re.fullmatch(rf"v{number}\.{number}\.{number}(?:-(?:alpha|beta|rc)\.{number})?", tag):
        raise ValueError("Expected vX.Y.Z with optional -alpha.N, -beta.N or -rc.N")
    return tag[1:], "next" if "-" in tag else "latest"


def digest(path, algorithm="sha256"):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()


def packages(stage, version, count):
    if count < 1:
        raise ValueError("No packages expected")
    result = {}
    for index in range(count):
        [path] = (stage / f"npm-{index}").glob("*.tgz")
        with tarfile.open(path) as archive:
            manifest = json.load(archive.extractfile("package/package.json"))
        name = manifest["name"]
        if not re.fullmatch(r"@trex/[a-z0-9-]+", name) or name in result or manifest["version"] != version:
            raise ValueError(f"Unexpected package {name}@{manifest['version']} in {path}")
        result[name] = path
    return result


def assets(stage, output, version, extension_count):
    output.mkdir()
    for os_name in ("linux", "darwin", "windows"):
        for arch in ARCHES:
            name = f"cli_{os_name}_{arch}.tar.gz"
            shutil.copy(stage / "release-cli" / name, output)
    for path in (stage / "release-cli").glob("*checksums.txt"):
        shutil.copy(path, output)
    shutil.copy(stage / "release-jar" / f"trexsql-{version}.jar", output)
    extensions = {}
    for arch in ARCHES:
        shutil.copy(stage / f"webapi-native-{arch}" / f"libwebapi-native-{arch}.so", output)
        seen = set()
        for pattern in ("ext", "dx"):
            for path in stage.glob(f"{pattern}-*-{arch}/*.trex"):
                if path.name in seen:
                    raise ValueError(f"Duplicate {arch} extension {path.name}")
                seen.add(path.name)
                shutil.copy(path, output / f"{path.stem}-linux-{arch}.trex")
        extensions[arch] = seen
        if not seen or len(seen) < extension_count:
            raise ValueError(f"Incomplete {arch} extension set")
    if extensions["amd64"] != extensions["arm64"]:
        raise ValueError("Extension names differ between architectures")
    if any(not p.stat().st_size for p in output.iterdir()):
        raise ValueError("Empty release asset")


def tags(image, prefix, version, channel, sha):
    names = [prefix + version, prefix + "sha-" + sha]
    if channel == "latest":
        names.append(prefix.rstrip("-") or "latest")
        if image == "trexsql" and not prefix:
            names.extend(["dev", "dev-sha-" + sha])
    else:
        names.append(prefix + "next")
    return names


def image_digest(ref):
    info = subprocess.check_output(["docker", "buildx", "imagetools", "inspect", ref], text=True)
    match = re.search(r"^Digest:\s+(sha256:[0-9a-f]{64})$", info, re.MULTILINE)
    if not match:
        raise ValueError(f"No image digest for {ref}")
    return match[1]


def image_plan(version, channel, sha, run_id):
    for image, prefix in IMAGES:
        repo = f"ghcr.io/ohdsi/{image}"
        sources = []
        for arch in ARCHES:
            ref = f"{repo}:{prefix}stage-{run_id}-{arch}"
            sources.append(f"{repo}@{image_digest(ref)}")
        targets = [f"{repo}:{tag}" for tag in tags(image, prefix, version, channel, sha)]
        yield sources, targets


def unpublished(name, version, path):
    # A retry may encounter an immutable version from an earlier publish step.
    spec = f"{name}@{version}"
    lookup = subprocess.run(["npm", "view", spec, "dist.shasum", "--json"], check=False, capture_output=True, text=True)
    if lookup.returncode:
        if "E404" in lookup.stderr:
            return True
        raise RuntimeError(f"Registry lookup failed for {spec}: {lookup.stderr}")
    if json.loads(lookup.stdout) != digest(path, "sha1"):
        raise ValueError(f"Registry already contains a different tarball for {spec}")
    return False


def publish(tag, version, channel):
    stage, output = Path("staging"), Path("release-assets")
    tarballs = packages(stage, version, int(os.environ["PACKAGE_COUNT"]))
    assets(stage, output, version, int(os.environ["EXTENSION_COUNT"]))
    images = list(image_plan(version, channel, os.environ["GITHUB_SHA"], os.environ["GITHUB_RUN_ID"]))
    pending = [path for name, path in tarballs.items() if unpublished(name, version, path)]
    for path in pending:
        subprocess.run(["npm", "publish", str(path), "--ignore-scripts", "--tag", channel], check=True)

    with (output / "images.txt").open("w") as manifest:
        for sources, targets in images:
            flags = [arg for target in targets for arg in ("--tag", target)]
            subprocess.run(["docker", "buildx", "imagetools", "create", *flags, *sources], check=True)
            print(f"{targets[0]}@{image_digest(targets[0])}", file=manifest)

    files = sorted(output.iterdir())
    checksums = output / "SHA256SUMS"
    checksums.write_text("".join(f"{digest(path)}  {path.name}\n" for path in files))
    flags = ["--prerelease"] if channel == "next" else ["--latest"]
    subprocess.run(
        ["gh", "release", "create", tag, "--verify-tag", "--generate-notes", *flags, *files, checksums], check=True
    )


if __name__ == "__main__":
    tag = os.environ["GITHUB_REF_NAME"]
    version, channel = config(tag)
    if sys.argv[1:] == ["config"]:
        print(f"version={version}\nchannel={channel}")
    elif sys.argv[1:] == ["publish"]:
        publish(tag, version, channel)
    else:
        raise SystemExit("Expected config or publish")
