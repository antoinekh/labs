#!/bin/bash
# Compare REST and GraphQL filters on the firewall policies, to show the REST date lookups that 1.0.0 ignores.
set -euo pipefail

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h]

Count the firewall policies returned by REST filters (exact values and date
lookups), then run the same date filter through GraphQL.

Environment:
  NETBOX_URL    NetBox URL (default: http://localhost:8890)
  NETBOX_TOKEN  API token (required)

Example:
  $(basename "$0") | tee results/filters.txt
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

base="${NETBOX_URL:-http://localhost:8890}"
headers=(-H "Authorization: Bearer $NETBOX_TOKEN" -H "Accept: application/json")

for query in 'compliance=pci' 'last_audit=2026-09-30' 'last_audit__lt=2026-10-01' 'last_audit__gte=2030-01-01' \
  'last_audit__empty=true' 'compliance=pci&last_audit__lt=2026-10-01' 'name__ic=card' 'compliance__n=pci'; do
  count=$(curl -fsS "${headers[@]}" "$base/api/plugins/custom-objects/firewall-policies/?$query&brief=1" \
    | python3 -c 'import json, sys; print(json.load(sys.stdin)["count"])')
  printf 'REST %-42s %s policies\n' "$query" "$count"
done

graphql='{"query": "{ custom_objects_firewall_policies_list(filters: {compliance: {exact: \"pci\"}, last_audit: {lt: \"2026-10-01\"}}) { display last_audit } }"}'
printf 'GraphQL compliance=pci, last_audit < 2026-10-01:\n'
curl -fsS "${headers[@]}" -H "Content-Type: application/json" "$base/graphql/" -d "$graphql" \
  | python3 -c 'import json, sys; [print("  ", p["display"], p["last_audit"]) for p in json.load(sys.stdin)["data"]["custom_objects_firewall_policies_list"]]'
