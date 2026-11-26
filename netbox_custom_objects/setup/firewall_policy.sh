#!/bin/bash
# Create the Firewall policy type from its schema document, then its display expression and the Panorama config template.
set -euo pipefail

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h]

Apply schema/firewall_policy.yaml (6 fields, 2 constraints) through the schema
API, set the display expression that the document cannot carry, and create the
config template templates/panorama.j2 on the VM panorama-01.

Run setup/base_data.py first: the document points to the "Firewall compliance"
choice set, and the template goes on panorama-01.

Environment:
  NETBOX_URL    NetBox URL (default: http://localhost:8890)
  NETBOX_TOKEN  API token with write access (required)

Example:
  $(basename "$0")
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
auth=(-H "Authorization: Bearer $NETBOX_TOKEN")
json=(-H "Content-Type: application/json" -H "Accept: application/json")

document=$(mktemp)
trap 'rm -f "$document"' EXIT
{
  echo 'allow_destructive: false'
  echo 'schema:'
  sed 's/^/  /' schema/firewall_policy.yaml
} > "$document"
curl -fsS "${auth[@]}" -H "Content-Type: application/yaml" -H "Accept: application/json" \
  -X POST --data-binary @"$document" "$url/plugins/custom-objects/schema/apply/" \
  | python3 -c 'import json, sys; d = json.load(sys.stdin); print("schema applied:", d["applied"])'

type_id=$(curl -fsS "${auth[@]}" "${json[@]}" "$url/plugins/custom-objects/custom-object-types/?slug=firewall-policies" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["results"][0]["id"])')
curl -fsS "${auth[@]}" "${json[@]}" -X PATCH "$url/plugins/custom-objects/custom-object-types/$type_id/" \
  -d '{"display_expression": "{{ cluster }} / {{ name }}"}' > /dev/null
echo "display expression set on type $type_id"

template=$(python3 -c 'import json, sys; print(json.dumps({"name": "Panorama policy tags", "template_code": open(sys.argv[1]).read()}))' templates/panorama.j2)
template_id=$(curl -fsS "${auth[@]}" "${json[@]}" -X POST "$url/extras/config-templates/" -d "$template" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["id"])')
vm_id=$(curl -fsS "${auth[@]}" "${json[@]}" "$url/virtualization/virtual-machines/?name=panorama-01" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["results"][0]["id"])')
curl -fsS "${auth[@]}" "${json[@]}" -X PATCH "$url/virtualization/virtual-machines/$vm_id/" \
  -d "{\"config_template\": $template_id}" > /dev/null
echo "config template $template_id set on panorama-01"
