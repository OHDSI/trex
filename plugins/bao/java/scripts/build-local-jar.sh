#!/usr/bin/env bash
# Build the trexsql jar from this checkout without a Rust toolchain.
#
# The release workflow (.github/workflows/trexsql-jar.yml) compiles the engine
# and downloads libtrexsql and circe.trex. Locally those three already exist,
# matched to each other, in any trexsql image, so take them from one. The jar
# is for trying a change against a WebAPI; releases still come from the
# workflow.
#
#   scripts/build-local-jar.sh [image]     default: ghcr.io/ohdsi/trexsql:latest
#
# Writes target/trexsql-local.jar. x86-64 only, like the released jar.
set -euo pipefail

IMAGE="${1:-ghcr.io/ohdsi/trexsql:latest}"
cd "$(dirname "$0")/.."

mkdir -p resources/linux-x86-64 resources/extensions
cid="$(docker create --platform linux/amd64 "$IMAGE")"
trap 'docker rm -f "$cid" >/dev/null' EXIT
docker cp -L "$cid:/usr/lib/libtrexsql.so" resources/linux-x86-64/libtrexsql.so
docker cp -L "$cid:/usr/lib/libtrexsql_engine.so" resources/linux-x86-64/libtrexsql_engine.so
docker cp -L "$cid:/usr/lib/trexsql/extensions/circe.trex" resources/extensions/circe.trex

lein uberjar
jar="$(ls target/trexsql-*-standalone.jar | head -1)"
cp "$jar" target/trexsql-local.jar
unzip -p target/trexsql-local.jar META-INF/MANIFEST.MF | grep -E '^Main-Class:[[:space:]]*trexsql\.core' >/dev/null
echo "Built $(pwd)/target/trexsql-local.jar from natives in $IMAGE"
