"""Add the core NetBox objects the firewall policies point at: firewalls, HA pairs, a virtual firewall cluster, owners and the compliance choice set."""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

NETBOX_URL: str = os.environ.get("NETBOX_URL", "http://localhost:8890")
NETBOX_TOKEN: str = os.environ["NETBOX_TOKEN"]


def api(method: str, path: str, body: dict | None = None) -> dict:
    request = urllib.request.Request(
        f"{NETBOX_URL}/api/{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Authorization": f"Bearer {NETBOX_TOKEN}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request) as response:
            return json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        sys.exit(f"{method} {path}: {error.code} {error.read().decode()}")


def get_or_create(path: str, lookup: dict, extra: dict | None = None) -> dict:
    query = urllib.parse.urlencode(lookup)
    found = api("GET", f"{path}?{query}")["results"]
    if found:
        return found[0]
    created = api("POST", path, {**lookup, **(extra or {})})
    print(f"created {path}{created['display']}")
    return created


@dataclass
class FirewallPair:
    name: str
    site: str
    device_type: str
    tenant: str | None


PAIRS: list[FirewallPair] = [
    FirewallPair("fw-nyc", "dm-nyc", "pa-3220", None),
    FirewallPair("fw-scranton", "dm-scranton", "fortigate-200f", None),
    FirewallPair("fw-jbb-104", "jbb-branch-104", "pa-3220", "jimbobs-banking-trust"),
    FirewallPair("fw-jbb-109", "jbb-branch-109", "pa-3220", "jimbobs-banking-trust"),
    FirewallPair("fw-lab", "ncsu-118", "fortigate-200f", None),
]


def main() -> None:
    palo_alto = get_or_create("dcim/manufacturers/", {"slug": "palo-alto"}, {"name": "Palo Alto"})
    fortinet = get_or_create("dcim/manufacturers/", {"slug": "fortinet"}, {"name": "Fortinet"})
    device_types = {
        "pa-3220": get_or_create(
            "dcim/device-types/", {"slug": "pa-3220"}, {"model": "PA-3220", "manufacturer": palo_alto["id"]}
        ),
        "fortigate-200f": get_or_create(
            "dcim/device-types/", {"slug": "fortigate-200f"}, {"model": "FortiGate 200F", "manufacturer": fortinet["id"]}
        ),
    }
    role = get_or_create("dcim/device-roles/", {"slug": "firewall"}, {"name": "Firewall", "color": "f44336"})

    for pair in PAIRS:
        site = api("GET", f"dcim/sites/?slug={pair.site}")["results"][0]
        tenant = api("GET", f"tenancy/tenants/?slug={pair.tenant}")["results"][0]["id"] if pair.tenant else None
        chassis = get_or_create("dcim/virtual-chassis/", {"name": pair.name})
        for position in (1, 2):
            get_or_create(
                "dcim/devices/",
                {"name": f"{pair.name}-0{position}"},
                {
                    "site": site["id"],
                    "role": role["id"],
                    "device_type": device_types[pair.device_type]["id"],
                    "tenant": tenant,
                    "status": "active",
                    "virtual_chassis": chassis["id"],
                    "vc_position": position,
                },
            )

    cluster_type = get_or_create("virtualization/cluster-types/", {"slug": "virtual-firewall"}, {"name": "Virtual firewall"})
    get_or_create("virtualization/clusters/", {"name": "vfw-nyc-dc"}, {"type": cluster_type["id"], "status": "active"})

    vsphere = get_or_create("virtualization/cluster-types/", {"slug": "vmware-vsphere"}, {"name": "VMware vSphere"})
    mgmt_cluster = get_or_create("virtualization/clusters/", {"name": "nyc-mgmt"}, {"type": vsphere["id"], "status": "active"})
    manager_role = get_or_create(
        "dcim/device-roles/", {"slug": "firewall-manager"}, {"name": "Firewall manager", "color": "9c27b0", "vm_role": True}
    )
    for vm_name in ("panorama-01", "fortimanager-01"):
        get_or_create(
            "virtualization/virtual-machines/",
            {"name": vm_name},
            {"cluster": mgmt_cluster["id"], "role": manager_role["id"], "status": "active"},
        )

    owner_group = get_or_create("users/owner-groups/", {"name": "IT"})
    for team in ("Security team", "Network team"):
        get_or_create("users/owners/", {"name": team}, {"group": owner_group["id"]})

    get_or_create(
        "extras/custom-field-choice-sets/",
        {"name": "Firewall compliance"},
        {
            "extra_choices": [
                ["non-prod", "Non-prod"],
                ["standard-prod", "Standard prod"],
                ["pci", "PCI"],
                ["other", "Other"],
            ]
        },
    )


if __name__ == "__main__":
    main()
