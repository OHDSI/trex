# Releasing Trex

Push **one new tag** to OHDSI/trex at a tested commit containing the release workflow.
The tag selects the commit and supplies the version for every distribution.
Branch pushes to `main` and `develop`, pull requests and manual builds run CI without releasing.

For example, after confirming the chosen version is unused in GitHub, GHCR and the Trex npm feed:

```bash
git fetch origin develop --tags
git tag -a v0.5.0-rc.1 origin/develop -m "Trex 0.5.0 release candidate 1"
git push origin refs/tags/v0.5.0-rc.1
```

For a stable release, tag the reviewed commit with `v0.5.0` instead. Wait for one
release to finish before pushing another. GitHub can replace pending runs in a
concurrency group.

| Tag format | npm channel | GHCR moving tags | GitHub |
| --- | --- | --- | --- |
| `vX.Y.Z` | `latest` | `trexsql:latest`, `:dev`, `:prod` and `trex-studio:latest` | Latest release and Pages |
| `vX.Y.Z-alpha.N`, `-beta.N`, `-rc.N` | `next` | `trexsql:next`, `:prod-next` and `trex-studio:next` | Prerelease |

Both channels publish versioned multi-platform images under `ghcr.io/ohdsi`.
For example, `v0.5.0` publishes `trexsql:0.5.0`, `trexsql:prod-0.5.0` and
`trex-studio:0.5.0`. Commit-based tags remain available for released builds.
Use `images.txt` from the GitHub release to pin image digests.

## What runs

[Plugin CI](../../.github/workflows/plugin-ci.yml) validates the tag and coordinates
the existing build matrices, CLI, JAR and documentation builds. Each architecture
stages images under run-specific tags. The publish job waits for the builds,
server tests and D2E checks, verifies the staged files, then publishes the
`@trex` packages to the existing Azure Artifacts Trex feed and creates the image
manifests. A single GitHub release collects the six CLI archives, versioned JAR,
Linux extensions and WebAPI libraries for both architectures, image references
and `SHA256SUMS`. Pages follows a successful stable release.

Keep the existing npm feed token (`NPM_PROJECT_TOKEN`) and extension signing
configuration available to tag runs. The GitHub Actions token needs package
and release write access. Allow stable tags in the `github-pages` environment
deployment rules. Branch protection and branch history are independent of CI.

## Verification and recovery

Run `python3 -m unittest discover -s scripts/release` with Python 3.11 or newer.
The tests use temporary files and mock remote writes.

Publishing across services is not atomic. If a release fails, inspect the failed
job and rerun failed jobs in the same Actions run to reuse its artifacts. The
publisher skips matching npm tarballs and stops on conflicting versions.
If GitHub already has a draft, inspect it before retrying. Use a new version
for changed artifacts. Never move a published tag.
