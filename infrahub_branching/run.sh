#!/bin/bash
# Run a command in a one-off task-worker container, with this lab folder mounted on /lab.
set -euo pipefail

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h] COMMAND [ARGS...]

Run COMMAND in a one-off task-worker container of the lab stack.
The container uses the SDK and infrahubctl of the running Infrahub image.
This folder is mounted on /lab.

Environment:
  STACK                              community (default, project infrahub-bench)
                                     or enterprise (project infrahub-ent)
  INFRAHUB_MAX_CONCURRENT_EXECUTION  SDK batch concurrency (default: 2)

Examples:
  $(basename "$0") infrahubctl schema load /lab/setup/net.yml --wait 30
  $(basename "$0") python /lab/setup/gen_data.py --sites 2
  STACK=enterprise $(basename "$0") python /lab/enterprise/setup_accounts.py
USAGE
}

if [[ -z ${1:-} || $1 == "-h" || $1 == "--help" ]]; then
  usage
  [[ -z ${1:-} ]] && exit 1 || exit 0
fi

cd "$(dirname "$0")"
case ${STACK:-community} in
  community) compose=(-p infrahub-bench) ;;
  enterprise) compose=(-p infrahub-ent -f enterprise/docker-compose.yml -f enterprise/docker-compose.override.yml) ;;
  *) usage >&2; exit 1 ;;
esac
# --no-deps: without it, compose re-creates a running server that was started with other sizing variables.
docker compose "${compose[@]}" run --rm --no-deps -v "$PWD:/lab" \
  -e INFRAHUB_MAX_CONCURRENT_EXECUTION="${INFRAHUB_MAX_CONCURRENT_EXECUTION:-2}" \
  task-worker "$@"
