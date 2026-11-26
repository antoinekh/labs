#!/bin/bash
# Send writes that break the rules of the Firewall policy type, through the API and in SQL.
set -euo pipefail

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h]

Try to create invalid firewall policies: a PCI policy with no audit date, a
duplicate name on one cluster, an unknown compliance value, a device as the
cluster, and a direct SQL insert. Every write must be refused.

Environment:
  NETBOX_URL    NetBox URL (default: http://localhost:8890)
  NETBOX_TOKEN  API token with write access (required)

Example:
  $(basename "$0") | tee results/constraints.txt
USAGE
}

case "${1:-}" in
  "") ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage
    exit 1
    ;;
esac

cd "$(dirname "$0")/.."
url="${NETBOX_URL:-http://localhost:8890}/api"
headers=(-H "Authorization: Bearer $NETBOX_TOKEN" -H "Content-Type: application/json" -H "Accept: application/json")
policies="$url/plugins/custom-objects/firewall-policies/"
chassis=$(curl -fsS "${headers[@]}" "$url/dcim/virtual-chassis/?name=fw-jbb-109" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["results"][0]["id"])')

try() {
  printf -- '--- %s\n' "$1"
  curl -sS -w ' HTTP %{http_code}\n' "${headers[@]}" -X POST "$policies" -d "$2"
}

try "PCI policy without an audit date" \
  '{"name": "loyalty-app", "compliance": "pci", "cluster": {"app_label": "dcim", "model": "virtualchassis", "object_id": '"$chassis"'}}'
try "second cardholder-data on fw-jbb-109" \
  '{"name": "cardholder-data", "compliance": "pci", "last_audit": "2026-11-01", "cluster": {"app_label": "dcim", "model": "virtualchassis", "object_id": '"$chassis"'}}'
try "compliance value outside the choice set" \
  '{"name": "x", "compliance": "sox", "cluster": {"app_label": "dcim", "model": "virtualchassis", "object_id": '"$chassis"'}}'
try "a device as the cluster" \
  '{"name": "x", "compliance": "other", "cluster": {"app_label": "dcim", "model": "device", "object_id": 1}}'

table=$(curl -fsS "${headers[@]}" "$url/plugins/custom-objects/custom-object-types/?slug=firewall-policies" \
  | python3 -c 'import json, sys; print("custom_objects_" + str(json.load(sys.stdin)["results"][0]["id"]))')
psql_lab() {
  docker compose -p netbox-co --project-directory netbox-docker exec -T postgres psql -U netbox -d netbox "$@"
}
# A URL field adds a NOT NULL title column; fill it so that only the PCI rule can refuse the row.
title_column=$(psql_lab -tAc "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '$table' AND column_name = 'audit_ticket_title'")
columns="name, compliance"
values="'sql-bypass', 'pci'"
if [[ -n $title_column ]]; then
  columns+=", audit_ticket_title"
  values+=", ''"
fi
printf -- '--- direct SQL insert of a PCI policy with no audit date\n'
psql_lab -c "INSERT INTO $table ($columns) VALUES ($values);" 2>&1 || true
