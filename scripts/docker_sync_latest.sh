#!/usr/bin/env bash
# Manually restore latest to a published stable version after a rollback.
set -euo pipefail

if [[ $# != 1 || ! $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: bash scripts/docker_sync_latest.sh <major.minor.patch>" >&2
  exit 2
fi

image="ghcr.io/biaobiaobiao108/qwenpaw"
echo "Updating ${image}:latest from ${image}:$1"
docker buildx imagetools create --tag "${image}:latest" "${image}:$1"
