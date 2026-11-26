"""Build the Graph Atlas scenario on a clean Infrahub: a small Net backbone, PCI firewalls, branches, conflicts and diffs."""

import argparse
import asyncio
import subprocess
import time

from infrahub_sdk import InfrahubClient
from infrahub_sdk.timestamp import Timestamp

LAB = "/lab"
# Pauses between steps keep each change at its own moment on the timeline.
PAUSE = 20

DIFF_UPDATE = """
mutation($branch: String!) { DiffUpdate(data: {branch: $branch}, wait_until_completion: true) { ok } }
"""
REBASE = """
mutation($branch: String!) { BranchRebase(data: {name: $branch}, wait_until_completion: true) { ok } }
"""
MERGE_PC = """
mutation($id: String!) { CoreProposedChangeMerge(data: {id: $id}, wait_until_completion: true) { ok } }
"""
CONFLICTS = """
query($branch: String!) {
  DiffTree(branch: $branch) {
    nodes { label attributes { name conflict { uuid base_branch_value diff_branch_value } } }
  }
}
"""
RESOLVE = """
mutation($id: String!) { ResolveDiffConflict(data: {conflict_id: $id, selected_branch: DIFF_BRANCH}) { ok } }
"""


def log(message: str) -> None:
    print(f"{Timestamp().to_string()}  {message}", flush=True)


def lab(*args: str) -> None:
    log(f"run {' '.join(args)}")
    subprocess.run(["python", *args], check=True)


async def pause() -> None:
    await asyncio.sleep(PAUSE)


async def set_value(client: InfrahubClient, kind: str, name: str, attribute: str, value: object, branch: str) -> None:
    node = await client.get(kind=kind, name__value=name, branch=branch)
    getattr(node, attribute).value = value
    await node.save()
    log(f"{branch}: {name}.{attribute} = {value}")


async def create_branch(client: InfrahubClient, name: str) -> None:
    if name not in await client.branch.all():
        await client.branch.create(branch_name=name, sync_with_git=False, wait_until_completion=True)
    log(f"branch {name} created")


async def proposed_change(client: InfrahubClient, branch: str, name: str) -> str:
    change = await client.create(kind="CoreProposedChange", name=name, source_branch=branch, destination_branch="main")
    await change.save()
    log(f"proposed change {name}: {change.id}")
    return change.id


async def resolve_conflicts(client: InfrahubClient, branch: str) -> None:
    await client.execute_graphql(query=DIFF_UPDATE, variables={"branch": branch}, timeout=300)
    tree = await client.execute_graphql(query=CONFLICTS, variables={"branch": branch})
    for node in tree["DiffTree"]["nodes"]:
        for attribute in node["attributes"]:
            conflict = attribute.get("conflict")
            if conflict:
                await client.execute_graphql(query=RESOLVE, variables={"id": conflict["uuid"]})
                log(f"{branch}: conflict on {node['label']}.{attribute['name']} resolved for the branch")


async def wait_validators(client: InfrahubClient, change_id: str) -> None:
    query = "query($pc: ID!) { CoreValidator(proposed_change__ids: [$pc]) { edges { node { state { value } } } } }"
    for _ in range(60):
        result = await client.execute_graphql(query=query, variables={"pc": change_id})
        states = [edge["node"]["state"]["value"] for edge in result["CoreValidator"]["edges"]]
        if states and all(state == "completed" for state in states):
            return
        await asyncio.sleep(5)


async def merge_change(client: InfrahubClient, change_id: str) -> None:
    await wait_validators(client, change_id)
    await client.execute_graphql(query=MERGE_PC, variables={"id": change_id}, timeout=600)
    log(f"proposed change {change_id} merged")


async def main(first_step: int) -> None:
    client = InfrahubClient()
    steps = [
        ("Net schema and a 3-site backbone", backbone),
        ("PCI firewalls on main", firewalls),
        ("Maintenance of rr-lys-01, with a conflict on main", maintenance),
        ("Rebase", rebase),
        ("PCI onboarding: a failing change, then its fix", pci),
        ("A bad cleanup merged, then rolled back", cleanup),
        ("Bulk owner change, left open", bulk),
        ("A change on the OpsMill demo objects", demo),
    ]
    for index, (title, function) in enumerate(steps, start=1):
        if index < first_step:
            continue
        log(f"--- step {index}: {title}")
        await function(client)
        await pause()


async def backbone(client: InfrahubClient) -> None:
    subprocess.run(["infrahubctl", "schema", "load", f"{LAB}/setup/net.yml", "--wait", "60"], check=True)
    lab(f"{LAB}/setup/gen_data.py", "--sites", "3")


async def firewalls(client: InfrahubClient) -> None:
    lab(f"{LAB}/scenarios/pci_demo.py", "firewalls")


async def maintenance(client: InfrahubClient) -> None:
    branch = "maint-rr-lys-01"
    await create_branch(client, branch)
    await set_value(client, "NetDevice", "rr-lys-01", "status", "maintenance", branch)
    await pause()
    lab(f"{LAB}/scenarios/add_backup_rr.py", "--branch", branch, "--drained", "rr-lys-01", "--backup", "rr-mrs-01")
    await pause()
    await set_value(client, "NetDevice", "rr-lys-01", "status", "down", "main")
    change = await proposed_change(client, branch, "Maintenance on rr-lys-01")
    await pause()
    await resolve_conflicts(client, branch)
    await merge_change(client, change)


async def rebase(client: InfrahubClient) -> None:
    branch = "rebase-demo"
    await create_branch(client, branch)
    await set_value(client, "NetAppService", "svc-pe-par-01-2", "criticality", "low", branch)
    await pause()
    await set_value(client, "NetAppService", "svc-pe-par-01-1", "owner", "team-changed-on-main", "main")
    await pause()
    await client.execute_graphql(query=REBASE, variables={"branch": branch}, timeout=300)
    log(f"{branch} rebased")


async def pci(client: InfrahubClient) -> None:
    branch = "pci-onboarding"
    await create_branch(client, branch)
    lab(f"{LAB}/scenarios/pci_demo.py", "onboard", "--branch", branch)
    await client.execute_graphql(query=DIFF_UPDATE, variables={"branch": branch}, timeout=300)
    await pause()
    lab(f"{LAB}/scenarios/pci_demo.py", "fix", "--branch", branch)
    await client.execute_graphql(query=DIFF_UPDATE, variables={"branch": branch}, timeout=300)


async def cleanup(client: InfrahubClient) -> None:
    branch = "cleanup-lys"
    # The lab script waits for 3 validators, but a stack without a Git repository has only 2: merge here instead.
    if branch not in await client.branch.all():
        lab(f"{LAB}/scenarios/rollback_demo.py", "--no-merge")
    before = (await client.branch.get(branch)).branched_from
    changes = await client.filters(kind="CoreProposedChange", source_branch__value=branch)
    await merge_change(client, changes[0].id)
    await asyncio.sleep(5)
    after = Timestamp().to_string()
    await pause()
    lab(f"{LAB}/scenarios/rollback.py", "--before", before, "--after", after, "--branch", "rollback-cleanup-lys")
    change = await proposed_change(client, "rollback-cleanup-lys", "Roll back the Lyon cleanup")
    await merge_change(client, change)


async def bulk(client: InfrahubClient) -> None:
    branch = "bulk-owner"
    await create_branch(client, branch)
    services = await client.filters(kind="NetAppService", branch=branch)
    for service in sorted(services, key=lambda node: node.name.value)[:10]:
        service.owner.value = "team-noc"
        await service.save()
    log(f"{branch}: owner of 10 services set to team-noc")
    await client.execute_graphql(query=DIFF_UPDATE, variables={"branch": branch}, timeout=300)


async def demo(client: InfrahubClient) -> None:
    branch = "demo-edge-maintenance"
    await create_branch(client, branch)
    devices = await client.filters(kind="InfraDevice", branch=branch, limit=2)
    for device in devices:
        device.status.value = "maintenance"
        await device.save()
        log(f"{branch}: {device.name.value} status = maintenance")
    vlans = await client.filters(kind="InfraVLAN", branch=branch, limit=1)
    for vlan in vlans:
        await vlan.delete()
        log(f"{branch}: VLAN {vlan.name.value} deleted")
    await client.execute_graphql(query=DIFF_UPDATE, variables={"branch": branch}, timeout=300)
    await proposed_change(client, branch, "Edge maintenance on the demo sites")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from-step", type=int, default=1, help="skip the steps before this one")
    arguments = parser.parse_args()
    started = time.monotonic()
    asyncio.run(main(arguments.from_step))
    log(f"done in {time.monotonic() - started:.0f} s")
