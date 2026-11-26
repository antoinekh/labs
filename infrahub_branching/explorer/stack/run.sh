#!/bin/bash
# Run a command in a one-off task-worker container of the infrahub-atlas stack, with the lab folder on /lab.
set -euo pipefail

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h] COMMAND [ARGS...]

Run COMMAND in a one-off task-worker container of the infrahub-atlas stack
(Infrahub develop). The lab folder (infrahub_branching) is mounted on /lab.

Environment:
  INFRAHUB_MAX_CONCURRENT_EXECUTION  SDK batch concurrency (default: 1)

Examples:
  $(basename "$0") infrahubctl schema load models/base --wait 60
  $(basename "$0") python /lab/explorer/stack/scenario.py
USAGE
}

if [[ -z ${1:-} || $1 == "-h" || $1 == "--help" ]]; then
  usage
  [[ -z ${1:-} ]] && exit 1 || exit 0
fi

cd "$(dirname "$0")"
docker compose -p infrahub-atlas run --rm -v "$PWD/../..:/lab" \
  -e INFRAHUB_TIMEOUT=300 \
  -e INFRAHUB_MAX_CONCURRENT_EXECUTION="${INFRAHUB_MAX_CONCURRENT_EXECUTION:-1}" \
  task-worker "$@"
