"""Create the author and reviewer accounts of the change approval scenarios, with their roles and groups."""

import asyncio
from dataclasses import dataclass

from infrahub_sdk import InfrahubClient
from infrahub_sdk.node import InfrahubNode

ALLOW_OTHER = 4
ALLOW_ALL = 6
PASSWORD = "infrahub"


@dataclass
class Role:
    name: str
    global_actions: list[str]
    object_permissions: list[tuple[str, str, str, int]]


@dataclass
class Group:
    name: str
    role: Role
    members: list[str]


# Opening, reviewing and merging a proposed change are mutations on main, so they need edit_default_branch;
# allow_other on the objects still keeps engineers from editing data on main.
# Merging a branch outside a proposed change stays allowed, so that the approval policy, not a missing permission,
# is what refuses it.
ENGINEER = Role(
    name="Network Engineer",
    global_actions=["edit_default_branch", "merge_proposed_change", "merge_branch", "rebase_branch"],
    object_permissions=[
        ("*", "*", "view", ALLOW_ALL),
        ("*", "*", "any", ALLOW_OTHER),
        ("Core", "ProposedChange", "create", ALLOW_ALL),
        ("Core", "ProposedChange", "update", ALLOW_ALL),
        ("Core", "ChangeComment", "any", ALLOW_ALL),
        ("Core", "ChangeThread", "any", ALLOW_ALL),
        ("Core", "ThreadComment", "any", ALLOW_ALL),
    ],
)
REVIEWER = Role(
    name="Network Change Reviewer",
    global_actions=["review_proposed_change"],
    object_permissions=[("Core", "ProposedChange", "update", ALLOW_ALL)],
)
GROUPS = [
    Group(name="Network Engineers", role=ENGINEER, members=["alice", "bob", "carol"]),
    Group(name="Network Change Reviewers", role=REVIEWER, members=["bob", "carol"]),
]


async def upsert(client: InfrahubClient, kind: str, **data: object) -> InfrahubNode:
    node = await client.create(kind=kind, **data)
    await node.save(allow_upsert=True)
    return node


async def create_role(client: InfrahubClient, role: Role) -> InfrahubNode:
    permissions = [
        await upsert(client, "CoreGlobalPermission", action=action, decision=ALLOW_ALL)
        for action in role.global_actions
    ]
    permissions += [
        await upsert(client, "CoreObjectPermission", namespace=namespace, name=name, action=action, decision=decision)
        for namespace, name, action, decision in role.object_permissions
    ]
    return await upsert(client, "CoreAccountRole", name=role.name, permissions=permissions)


async def main() -> None:
    client = InfrahubClient()
    accounts = {
        name: await upsert(client, "CoreAccount", name=name, password=PASSWORD, account_type="User")
        for name in sorted({member for group in GROUPS for member in group.members})
    }
    for group in GROUPS:
        role = await create_role(client, group.role)
        await upsert(
            client,
            "CoreAccountGroup",
            name=group.name,
            roles=[role],
            members=[accounts[member] for member in group.members],
        )
        print(f"{group.name}: role {group.role.name}, members {', '.join(group.members)}")


if __name__ == "__main__":
    asyncio.run(main())
