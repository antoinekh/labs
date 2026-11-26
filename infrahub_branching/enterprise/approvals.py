"""Run the change approval scenarios of Infrahub Enterprise, each step as the account that a real team would use."""

import argparse
import asyncio
import sys
from collections.abc import Awaitable
from pathlib import Path

from infrahub_sdk import Config, InfrahubClient
from infrahub_sdk.exceptions import AuthenticationError, GraphQLError
from infrahub_sdk.timestamp import Timestamp

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scenarios"))
from add_backup_rr import add_backup_sessions

# The admin account of the release compose file has the same password as the lab accounts.
PASSWORD = "infrahub"

REVIEW = """
mutation($id: String!, $decision: ProposedChangeApprovalDecision!) {
  CoreProposedChangeReview(data: {id: $id, decision: $decision}) { ok }
}
"""
MERGE = """
mutation($id: String!) {
  CoreProposedChangeMerge(data: {id: $id}, wait_until_completion: true) { ok }
}
"""
BRANCH_MERGE = """
mutation($name: String!) {
  BranchMerge(data: {name: $name}, wait_until_completion: true) { ok }
}
"""
BRANCH_REBASE = """
mutation($name: String!) {
  BranchRebase(data: {name: $name}, wait_until_completion: true) { ok }
}
"""
RUN_CHECKS = """
mutation($id: String!) {
  CoreProposedChangeRunCheck(data: {id: $id, check_type: ALL}) { ok }
}
"""
CHECK_REVOKE = """
mutation($id: String!) {
  CoreProposedChangeCheckForApprovalRevoke(data: {ids: [$id]}) { ok }
}
"""
SET_APPROVERS = """
mutation($id: String!, $account: String!) {
  CoreProposedChangeUpdate(data: {id: $id, approved_by: [{hfid: [$account]}]}) { ok }
}
"""
STATE = """
query($id: ID!) {
  CoreProposedChange(ids: [$id]) {
    edges { node {
      state { value }
      approved_by { edges { node { display_label } } }
      rejected_by { edges { node { display_label } } }
    } }
  }
  CoreValidator(proposed_change__ids: [$id]) {
    edges { node { display_label state { value } conclusion { value } started_at { value } } }
  }
  CoreCheckDefinition { edges { node { name { value } } } }
}
"""


def actor(name: str) -> InfrahubClient:
    return InfrahubClient(config=Config(username=name, password=PASSWORD, api_token=None))


async def attempt(who: str, what: str, call: Awaitable[object]) -> bool:
    try:
        await call
    except GraphQLError as exc:
        messages = "; ".join(error.get("message", str(error)) for error in exc.errors)
        print(f"  {who:<6} {what:<46} REFUSED  {messages.strip()}")
        return False
    except AuthenticationError as exc:
        print(f"  {who:<6} {what:<46} REFUSED  {exc.message}")
        return False
    print(f"  {who:<6} {what:<46} OK")
    return True


async def set_status(client: InfrahubClient, branch: str, device: str, status: str) -> None:
    node = await client.get(kind="NetDevice", name__value=device, branch=branch)
    node.status.value = status
    await node.save()


async def open_proposed_change(client: InfrahubClient, name: str, branch: str) -> str:
    proposed_change = await client.create(
        kind="CoreProposedChange", name=name, source_branch=branch, destination_branch="main"
    )
    await proposed_change.save()
    return proposed_change.id


async def review(client: InfrahubClient, pc_id: str, decision: str) -> None:
    await client.execute_graphql(query=REVIEW, variables={"id": pc_id, "decision": decision})


async def merge(client: InfrahubClient, pc_id: str) -> None:
    await client.execute_graphql(query=MERGE, variables={"id": pc_id}, timeout=300)


async def wait_for_checks(client: InfrahubClient, pc_id: str, since: Timestamp | None = None) -> None:
    """Wait until every check definition has a completed validator, started after `since`, then print them."""
    while True:
        await asyncio.sleep(10)
        result = await client.execute_graphql(query=STATE, variables={"id": pc_id})
        validators = [edge["node"] for edge in result["CoreValidator"]["edges"]]
        by_label = {v["display_label"]: v for v in validators}
        # The repository checks get their validators some time after the proposed change opens.
        user_checks = [
            by_label.get(f"Check: {e['node']['name']['value']}") for e in result["CoreCheckDefinition"]["edges"]
        ]
        if any(v is None for v in user_checks):
            continue
        if since and any(Timestamp(v["started_at"]["value"]) < since for v in user_checks):
            continue
        if all(v["state"]["value"] == "completed" for v in validators):
            break
    for validator in sorted(validators, key=lambda v: v["display_label"]):
        print(f"         check  {validator['display_label']}: {validator['conclusion']['value']}")


async def show_reviews(client: InfrahubClient, pc_id: str) -> None:
    result = await client.execute_graphql(query=STATE, variables={"id": pc_id})
    node = result["CoreProposedChange"]["edges"][0]["node"]
    approved = [edge["node"]["display_label"] for edge in node["approved_by"]["edges"]]
    rejected = [edge["node"]["display_label"] for edge in node["rejected_by"]["edges"]]
    print(f"         state={node['state']['value']} approved_by={approved} rejected_by={rejected}")


async def gate() -> None:
    """The maintenance change of the post, with the approval policy on top of the check."""
    alice, bob, carol = actor("alice"), actor("bob"), actor("carol")
    branch = "maint-rr-lys-01"
    print(f"\n# Gate: {branch}, author alice, reviewers bob and carol")
    await alice.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
    await set_status(alice, branch, "rr-lys-01", "maintenance")
    pc_id = await open_proposed_change(alice, "Drain rr-lys-01", branch)
    print("  alice  set rr-lys-01 to maintenance, open the proposed change")
    await wait_for_checks(alice, pc_id)

    await attempt("alice", "merge: no approval, failed check", merge(alice, pc_id))
    await attempt("alice", "approve her own change", review(alice, pc_id, "APPROVE"))
    await attempt("bob", "approve", review(bob, pc_id, "APPROVE"))
    await attempt("alice", "merge: approved, failed check", merge(alice, pc_id))

    added = await add_backup_sessions(alice, branch=branch, drained="rr-lys-01", backup="rr-mrs-01")
    print(f"  alice  fix: {added} PE sessions to rr-mrs-01, run the checks again")
    rerun = Timestamp()
    await alice.execute_graphql(query=RUN_CHECKS, variables={"id": pc_id})
    await wait_for_checks(alice, pc_id, since=rerun)
    await show_reviews(alice, pc_id)
    await attempt("alice", "merge: checks pass, approval before the fix", merge(alice, pc_id))
    await show_reviews(alice, pc_id)

    await attempt("carol", "reject", review(carol, pc_id, "REJECT"))
    await attempt("alice", "merge: rejected by carol, no approval", merge(alice, pc_id))
    await attempt("bob", "approve again", review(bob, pc_id, "APPROVE"))
    await show_reviews(alice, pc_id)
    await attempt("alice", "merge: approved by bob, rejected by carol", merge(alice, pc_id))
    await show_reviews(alice, pc_id)


async def self_review() -> None:
    """Who counts as the author, and what revokes an approval."""
    alice, bob, admin = actor("alice"), actor("bob"), actor("admin")

    print("\n# Self-review: bob opens a proposed change on his own work")
    branch = "svc-bob-1"
    await bob.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
    await set_status(bob, branch, "pe-par-01", "maintenance")
    pc_id = await open_proposed_change(bob, "Bob drains pe-par-01", branch)
    await attempt("bob", "approve his own proposed change", review(bob, pc_id, "APPROVE"))

    print("\n# Self-review: bob writes the change, alice opens the proposed change")
    branch = "svc-bob-2"
    await bob.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
    await set_status(bob, branch, "pe-par-02", "maintenance")
    pc_id = await open_proposed_change(alice, "Drain pe-par-02", branch)
    await attempt("bob", "approve the change he wrote", review(bob, pc_id, "APPROVE"))
    await wait_for_checks(alice, pc_id)
    await attempt("alice", "merge", merge(alice, pc_id))

    print("\n# Revoke: a rebase after the approval, with nothing new on the branch itself")
    branch = "rebase-after-approval"
    await alice.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
    await set_status(alice, branch, "pe-par-03", "maintenance")
    pc_id = await open_proposed_change(alice, "Drain pe-par-03", branch)
    await wait_for_checks(alice, pc_id)
    await attempt("bob", "approve", review(bob, pc_id, "APPROVE"))
    await set_status(admin, "main", "pe-lys-01", "maintenance")
    print("  admin  change pe-lys-01 on main")
    await attempt("alice", "rebase the branch", alice.execute_graphql(query=BRANCH_REBASE, variables={"name": branch}))
    await attempt(
        "alice", "ask for an approval revoke check", alice.execute_graphql(query=CHECK_REVOKE, variables={"id": pc_id})
    )
    await show_reviews(alice, pc_id)
    await attempt("alice", "merge", merge(alice, pc_id))
    await show_reviews(alice, pc_id)


async def break_glass() -> None:
    """The ways around a proposed change, for an engineer and for a Super Administrator."""
    alice, admin = actor("alice"), actor("admin")

    print("\n# Break-glass: alice")
    branch = "direct-merge"
    await alice.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
    await set_status(alice, branch, "pe-par-04", "maintenance")
    await attempt(
        "alice",
        "merge the branch with no proposed change",
        alice.execute_graphql(query=BRANCH_MERGE, variables={"name": branch}),
    )
    await attempt("alice", "edit main directly", set_status(alice, "main", "pe-lys-02", "maintenance"))
    pc_id = await open_proposed_change(alice, "Drain pe-par-04", branch)
    await attempt(
        "alice",
        "write bob into approved_by",
        alice.execute_graphql(query=SET_APPROVERS, variables={"id": pc_id, "account": "bob"}),
    )
    await show_reviews(alice, pc_id)
    await attempt("alice", "merge", merge(alice, pc_id))

    print("\n# Break-glass: admin (Super Administrator)")
    await attempt("admin", "edit main directly", set_status(admin, "main", "pe-lys-02", "maintenance"))
    branch = "admin-change"
    await admin.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
    await set_status(admin, branch, "pe-lys-03", "maintenance")
    pc_id = await open_proposed_change(admin, "Admin drains pe-lys-03", branch)
    await attempt("admin", "approve his own proposed change", review(admin, pc_id, "APPROVE"))
    await wait_for_checks(admin, pc_id)
    await attempt("admin", "merge with no approval", merge(admin, pc_id))
    await attempt(
        "admin",
        "merge a branch with no proposed change",
        admin.execute_graphql(query=BRANCH_MERGE, variables={"name": "direct-merge"}),
    )


SCENARIOS = {"gate": gate, "self-review": self_review, "break-glass": break_glass}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scenario", choices=[*SCENARIOS, "all"])
    args = parser.parse_args()
    selected = list(SCENARIOS.values()) if args.scenario == "all" else [SCENARIOS[args.scenario]]
    for scenario in selected:
        asyncio.run(scenario())
