"""Polling runner. Run on a dedicated Docker host. Only the parent knows the token."""

import argparse
import json
import pathlib
import re
import secrets
import subprocess
import tempfile
import threading
import time
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Runner redirects are forbidden")


# Input contains an admin-configured argv, edits, then the GitHub archive.
# Never unpack a repository onto the runner host.
BOOT = r"""
import json, os, pathlib, sys, tarfile
payload = json.loads(sys.stdin.buffer.readline())
os.chdir('/tmp')
os.mkdir('repo')
os.chdir('repo')
total = 0
with tarfile.open(fileobj=sys.stdin.buffer, mode='r|gz') as archive:
    for entry in archive:
        if not entry.isfile():
            continue
        parts = pathlib.PurePosixPath(entry.name).parts[1:]
        if not parts or '..' in parts or entry.name.startswith('/'):
            raise ValueError('bad archive')
        total += entry.size
        if total > 750000000:
            raise ValueError('archive too large')
        path = pathlib.Path(*parts)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as dest:
            dest.write(archive.extractfile(entry).read())
        if entry.mode & 0o111:
            path.chmod(0o755)
for edit in payload['files']:
    path = pathlib.Path(edit['path'])
    if path.is_absolute() or '..' in path.parts:
        raise ValueError('invalid path')
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() == (edit['path'] == payload['test']):
        raise ValueError('unexpected source state')
    path.write_text(edit['content'])
argv = [arg.replace('{test}',payload['test']) for arg in payload['argv']]
os.execvp(argv[0],argv)
"""


def execute(image, archive, data, timeout=300, active=None):
    if not re.fullmatch(r"[a-z0-9][a-z0-9.:/_-]+@sha256:[a-f0-9]{64}", image):
        raise ValueError("immutable image required")
    name = "trex-triage-" + secrets.token_hex(12)
    args = [
        "docker",
        "run",
        "--rm",
        "-i",
        "--pull=never",
        "--name",
        name,
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=65534:65534",
        "--pids-limit=128",
        "--cpus=2",
        "--memory=2g",
        "--tmpfs=/tmp:rw,nosuid,nodev,size=1024m",
        "--env=HOME=/tmp",
        "--entrypoint=python3",
        image,
        "-I",
        "-c",
        BOOT,
    ]
    with tempfile.TemporaryFile() as stream:
        stream.write(json.dumps(data).encode() + b"\n")
        size = 0
        while chunk := archive.read(65536):
            size += len(chunk)
            if size > 250000000:
                raise ValueError("archive too large")
            stream.write(chunk)
        stream.seek(0)
        proc = None
        try:
            # Retain only the tail and never forward repository output to the host API.
            proc = subprocess.Popen(args, stdin=stream, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

            tail = bytearray()

            def drain():
                while block := proc.stdout.read(8192):
                    tail.extend(block)
                    del tail[:-32768]

            reader = threading.Thread(target=drain, daemon=True)
            reader.start()
            deadline = time.monotonic() + timeout
            while proc.poll() is None:
                try:
                    proc.wait(timeout=min(5, max(0, deadline - time.monotonic())))
                except subprocess.TimeoutExpired:
                    if time.monotonic() >= deadline or (active and not active()):
                        raise RuntimeError("expired job") from None
            code = proc.returncode
            reader.join(timeout=2)
            assertion = bool(
                re.search(rb"AssertionError|assertion failed|Assertion failed|ERR_ASSERTION|assertion .* failed", tail)
            )
            if not data.get("repair"):
                assertion = assertion and pathlib.PurePosixPath(data["test"]).name.encode() in tail
            return {"code": code, "assertion": assertion}
        finally:
            if proc is not None:
                try:
                    subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=20, check=False)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                    proc.wait()
                    proc.stdout.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url", help="HTTPS runner endpoint copied from DevX")
    parser.add_argument("token_file", type=pathlib.Path)
    args = parser.parse_args()
    if not args.url.startswith("https://"):
        parser.error("HTTPS required")
    opener = urllib.request.build_opener(NoRedirect())

    def call(path, body=None):
        req = urllib.request.Request(
            args.url + path,
            None if body is None else json.dumps(body).encode(),
            {"Authorization": "Bearer " + args.token_file.read_text().strip(), "Content-Type": "application/json"},
        )
        return opener.open(req, timeout=100)

    while True:
        try:
            with call("/claim", {}) as response:
                task = json.load(response)
            if task:
                result = {"code": -1, "assertion": False}
                try:
                    with call("/archive/" + task["id"]) as archive:

                        def active():
                            with call("/active/" + task["id"]) as response:
                                return response.status == 204

                        result = execute(task["image"], archive, task["payload"], active=active)
                finally:
                    call("/result/" + task["id"], result).close()
        except Exception as error:
            print(type(error).__name__, flush=True)
        time.sleep(3)


if __name__ == "__main__":
    main()
