#!/bin/bash
# Build and start the lab: netbox-docker 5.1.1, NetBox 4.7.4, Custom Objects 1.0.0, Branching 1.2.3, demo data.
set -euo pipefail

NETBOX_DOCKER_TAG="5.1.1"
DEMO_SQL_URL="https://raw.githubusercontent.com/netbox-community/netbox-demo-data/master/sql/netbox-demo-v4.7.sql"
PROJECT="netbox-co"

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h] [--reset]

Clone netbox-docker $NETBOX_DOCKER_TAG into ./netbox-docker, add the lab overlay
(plugin image, port 8890, plugin configuration), load the NetBox 4.7 demo data
and start the stack as the compose project "$PROJECT".

Options:
  --reset     Delete the stack and its volumes first (all data is lost)
  -h, --help  Show this help

Environment:
  DEMO_SQL    Path of a local netbox-demo-v4.7.sql (default: download it)

Examples:
  $(basename "$0")
  DEMO_SQL=~/netbox-demo-data/sql/netbox-demo-v4.7.sql $(basename "$0") --reset
USAGE
}

if [[ -t 1 ]]; then
  bold=$'\e[1;36m'
  reset=$'\e[0m'
else
  bold=""
  reset=""
fi

step() {
  printf '\n%s==> %s%s\n' "$bold" "$1" "$reset"
}

reset_stack=false
case "${1:-}" in
  "") ;;
  --reset) reset_stack=true ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage
    exit 1
    ;;
esac

cd "$(dirname "$0")"
compose() {
  docker compose -p "$PROJECT" --project-directory netbox-docker "$@"
}

step "netbox-docker $NETBOX_DOCKER_TAG"
if [[ ! -d netbox-docker ]]; then
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$NETBOX_DOCKER_TAG" \
    https://github.com/netbox-community/netbox-docker.git netbox-docker
fi
cp overlay/Dockerfile-Plugins overlay/docker-compose.override.yml netbox-docker/
cp overlay/configuration/plugins.py netbox-docker/configuration/plugins.py

if [[ $reset_stack == true ]]; then
  step "Delete the stack and its volumes"
  compose down -v
fi

step "Build the plugin image"
compose build

step "Load the demo data"
compose up -d --wait postgres
tables=$(compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT count(*) FROM pg_tables WHERE schemaname = '"'public'"'"')
if (( tables == 0 )); then
  sql=${DEMO_SQL:-netbox-demo-v4.7.sql}
  [[ -f $sql ]] || curl -fsSL -o "$sql" "$DEMO_SQL_URL"
  compose exec -T postgres sh -c 'psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$sql" > /dev/null
else
  echo "The database already has $tables tables: demo data not loaded again."
fi

step "Start NetBox (migrations run at the first start)"
compose up -d --wait

step "Ready"
echo "UI: http://localhost:8890 (admin / admin)"
