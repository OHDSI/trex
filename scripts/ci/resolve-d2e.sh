#!/usr/bin/env bash
# Run inside the fresh D2E checkout, before installing or generating anything.
# D2E promotes floating tags independently of its develop branch. Resolve both
# the Playwright suite and the service images from one published revision.
set -euo pipefail

pull_set() {
  local revision=$1 tag=$2 images image prefix=${DOCKER_IMAGE_PREFIX:-ghcr.io/ohdsi/}
  # Trex typically finishes last. Check it first to avoid probing all the
  # smaller images for each in-flight build.
  docker manifest inspect "${prefix}d2e-trex:$tag" >/dev/null || return 1
  images=$(git show "$revision:docker-compose.yml" "$revision:docker-compose-ci.yml" |
    sed -nE '/image:.*\$\{DOCKER_IMAGE_PREFIX[^}]*\}[a-z0-9-]+:\$\{DOCKER_TAG_NAME/s/.*\}([a-z0-9-]+):\$\{DOCKER_TAG_NAME.*/\1/p' |
    sort -u) || return 1
  grep -qx d2e-trex <<< "$images" || return 1

  # Probe before downloading. A pruned tag can still disappear mid-pull.
  for image in $images; do
    [[ "$image" == d2e-trex ]] && continue
    docker manifest inspect "${prefix}$image:$tag" >/dev/null || return 1
  done
  for image in $images; do
    docker pull -q "${prefix}$image:$tag" || return 1
  done
}

head=$(git rev-parse HEAD)
revisions=$head
if [[ "$D2E_BRANCH" == develop ]]; then
  revisions=$(git rev-list --first-parent --max-count=30 HEAD)
fi

for attempt in 1 2 3; do
  for revision in $revisions; do
    tag="develop-${revision:0:7}"
    echo "Checking D2E $tag (attempt $attempt)"
    if pull_set "$revision" "$tag"; then
      if [[ "$revision" != "$head" ]]; then
        git checkout --detach "$revision"
      fi
      echo "Using D2E $revision with $tag"
      echo "DOCKER_TAG_NAME=$tag" >> "$GITHUB_ENV"
      exit 0
    fi
  done
  # A manually selected branch must keep its own tests and configuration.
  if [[ "$D2E_BRANCH" != develop ]] && pull_set "$head" "$D2E_BRANCH"; then
    echo "DOCKER_TAG_NAME=$D2E_BRANCH" >> "$GITHUB_ENV"
    exit 0
  fi
  if [[ "$attempt" != 3 ]]; then sleep 60; fi
done
echo "::error::No complete D2E image set found for the requested checkout"
exit 1
