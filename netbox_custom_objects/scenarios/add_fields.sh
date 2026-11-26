#!/bin/bash
# Add the fields of the Firewall policy type through the REST API (the cluster field was added in the UI).
set -euo pipefail

usage() {
  cat <<USAGE
Usage: $(basename "$0") [-h] TYPE_ID

Add the name, compliance, vendor, manager and last_audit fields to the Custom Object Type TYPE_ID.

Environment:
  NETBOX_URL    NetBox URL (default: http://localhost:8890)
  NETBOX_TOKEN  API token with write access (required)

Example:
  $(basename "$0") 1
USAGE
}

if [[ -z ${1:-} || $1 == "-h" || $1 == "--help" ]]; then
  usage
  [[ -z ${1:-} ]] && exit 1 || exit 0
fi

type_id=$1
url="${NETBOX_URL:-http://localhost:8890}/api"
headers=(-H "Authorization: Bearer $NETBOX_TOKEN" -H "Content-Type: application/json" -H "Accept: application/json")

choice_set=$(curl -fsS "${headers[@]}" "$url/extras/custom-field-choice-sets/?name=Firewall%20compliance" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["results"][0]["id"])')

add_field() {
  curl -fsS "${headers[@]}" -X POST "$url/plugins/custom-objects/custom-object-type-fields/" -d "$1" \
    | python3 -c 'import json, sys; f = json.load(sys.stdin); print("field", f["schema_id"], f["name"], f["type"])'
}

add_field '{"custom_object_type": '"$type_id"', "name": "name", "label": "Name", "type": "text", "primary": true, "required": true, "weight": 100}'
add_field '{"custom_object_type": '"$type_id"', "name": "compliance", "label": "Compliance", "type": "select", "choice_set": '"$choice_set"', "required": true, "weight": 110}'
add_field '{"custom_object_type": '"$type_id"', "name": "vendor", "label": "Vendor", "type": "object", "app_label": "dcim", "model": "manufacturer", "related_name": "firewall_policies", "on_delete_behavior": "protect", "weight": 130}'
add_field '{"custom_object_type": '"$type_id"', "name": "manager", "label": "Manager", "type": "object", "app_label": "virtualization", "model": "virtualmachine", "related_object_filter": {"role": "firewall-manager"}, "related_name": "firewall_policies", "weight": 135}'
add_field '{"custom_object_type": '"$type_id"', "name": "last_audit", "label": "Last audit", "type": "date", "weight": 140}'
