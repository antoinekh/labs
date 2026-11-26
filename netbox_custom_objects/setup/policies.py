"""Create the firewall policies of the lab through the REST API of the Firewall policy type."""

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


def first_id(path: str, **lookup: str) -> int:
    return api("GET", f"{path}?{urllib.parse.urlencode(lookup)}")["results"][0]["id"]


@dataclass
class Policy:
    name: str
    compliance: str
    cluster_model: str
    cluster_name: str
    vendor: str
    owner: str
    last_audit: str | None


POLICIES: list[Policy] = [
    Policy("internet-edge", "standard-prod", "virtualchassis", "fw-nyc", "palo-alto", "Network team", "2026-03-12"),
    Policy("dmz-web", "standard-prod", "virtualchassis", "fw-nyc", "palo-alto", "Security team", "2026-05-04"),
    Policy("partner-vpn", "other", "virtualchassis", "fw-nyc", "palo-alto", "Security team", None),
    Policy("internet-edge", "standard-prod", "virtualchassis", "fw-scranton", "fortinet", "Network team", None),
    Policy("cardholder-data", "pci", "virtualchassis", "fw-jbb-104", "palo-alto", "Security team", "2026-09-30"),
    Policy("atm-network", "pci", "virtualchassis", "fw-jbb-104", "palo-alto", "Security team", "2026-09-30"),
    Policy("cardholder-data", "pci", "virtualchassis", "fw-jbb-109", "palo-alto", "Security team", "2026-10-14"),
    Policy("lab-default", "non-prod", "virtualchassis", "fw-lab", "fortinet", "Network team", None),
    Policy("tenant-isolation", "standard-prod", "cluster", "vfw-nyc-dc", "palo-alto", "Network team", "2026-06-20"),
]


def main() -> None:
    cluster_paths = {"virtualchassis": "dcim/virtual-chassis/", "cluster": "virtualization/clusters/"}
    cluster_apps = {"virtualchassis": "dcim", "cluster": "virtualization"}
    managers = {"palo-alto": "panorama-01", "fortinet": "fortimanager-01"}
    for policy in POLICIES:
        created = api(
            "POST",
            "plugins/custom-objects/firewall-policies/",
            {
                "name": policy.name,
                "compliance": policy.compliance,
                "cluster": {
                    "app_label": cluster_apps[policy.cluster_model],
                    "model": policy.cluster_model,
                    "object_id": first_id(cluster_paths[policy.cluster_model], name=policy.cluster_name),
                },
                "vendor": first_id("dcim/manufacturers/", slug=policy.vendor),
                "manager": first_id("virtualization/virtual-machines/", name=managers[policy.vendor]),
                "owner": first_id("users/owners/", name=policy.owner),
                "last_audit": policy.last_audit,
            },
        )
        print(f"created {created['id']}: {created['display']} on {policy.cluster_name}")


if __name__ == "__main__":
    main()
