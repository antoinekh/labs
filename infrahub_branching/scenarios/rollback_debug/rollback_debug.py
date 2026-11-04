"""Run the rollback of rollback.py and print every GraphQL request, response and decision on the way."""

import argparse
import asyncio
import json
import logging
import re
import sys
import time
from collections.abc import Awaitable
from pathlib import Path
from typing import Any

from infrahub_sdk import InfrahubClient
from rich.console import Console, Group
from rich.json import JSON
from rich.logging import RichHandler
from rich.panel import Panel
from rich.rule import Rule
from rich.syntax import Syntax
from rich.table import Table

# rollback.py sits one directory up, which Python does not search for a script in a subdirectory.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from rollback import DIFF_TREE, DIFF_UPDATE, exists, snapshot

console = Console(record=True, width=160)
log = logging.getLogger("rollback_debug")


class DryRunSkip(Exception):
    """Raised in place of a write when the script runs with --dry-run."""


class TracingClient(InfrahubClient):
    """An Infrahub client that prints each GraphQL request it sends and each response it receives."""

    dry_run: bool = False
    request_count: int = 0

    async def execute_graphql(
        self,
        query: str,
        variables: dict | None = None,
        branch_name: str | None = None,
        at: Any = None,
        **kwargs: Any,
    ) -> dict:
        self.request_count += 1
        number: int = self.request_count
        field_match = re.search(r"\{\s*(\w+)", query)
        field: str = field_match.group(1) if field_match else "?"
        is_mutation: bool = query.lstrip().startswith("mutation")
        # DiffUpdate only computes and stores a diff, so the dry run still sends it to see what changed.
        is_write: bool = is_mutation and field != "DiffUpdate"
        title: str = (
            f"→ #{number} {'mutation' if is_mutation else 'query'} {field}"
            f"  branch={branch_name or self.default_branch}  at={at or 'now'}"
        )
        request_parts: list[Any] = [Syntax(query.strip(), "graphql", word_wrap=True)]
        if variables:
            request_parts.append(JSON(json.dumps(variables, default=str)))
        if is_write and self.dry_run:
            console.print(
                Panel(Group(*request_parts), title=f"{title}  [bold yellow]NOT SENT (dry run)", border_style="yellow")
            )
            raise DryRunSkip(field)
        console.print(Panel(Group(*request_parts), title=title, border_style="red" if is_write else "blue"))

        started: float = time.monotonic()
        try:
            result: dict = await super().execute_graphql(
                query=query, variables=variables, branch_name=branch_name, at=at, **kwargs
            )
        except Exception:
            log.exception(f"request #{number} {field} failed after {(time.monotonic() - started) * 1000:.0f} ms")
            raise
        elapsed_ms: float = (time.monotonic() - started) * 1000
        console.print(
            Panel(
                JSON(json.dumps(result, default=str)),
                title=f"← #{number} {field}  {elapsed_ms:.0f} ms",
                border_style="green",
            )
        )
        return result


def step(title: str) -> None:
    console.print()
    console.print(Rule(f"[bold cyan]{title}"))


def key_value_table(title: str, rows: dict[str, Any]) -> Table:
    table = Table(title=title, show_header=False, title_justify="left")
    table.add_column(style="bold")
    table.add_column()
    for key, value in rows.items():
        table.add_row(key, repr(value) if not isinstance(value, str) else value)
    return table


async def write(action: Awaitable[Any], description: str) -> bool:
    """Send a write, or report it as skipped on a dry run."""
    try:
        await action
    except DryRunSkip:
        log.warning(f"dry run: {description} not sent")
        return False
    log.info(f"sent: {description}")
    return True


async def main(before: str, after: str, branch: str, dry_run: bool) -> None:
    client = TracingClient()
    client.dry_run = dry_run

    step("1. Parameters")
    console.print(
        key_value_table(
            "Run",
            {
                "server": client.address,
                "before (start of the window)": before,
                "after (end of the window)": after,
                "rollback branch": branch,
                "dry run": dry_run,
            },
        )
    )

    step("2. What changed on main between before and after")
    window: dict[str, str] = {"from": before, "to": after}
    log.info(f"DiffUpdate: compute and store a diff of main with itself, named rollback-{branch}")
    await client.execute_graphql(query=DIFF_UPDATE, variables={"name": f"rollback-{branch}", **window})
    log.info("DiffTree: read the stored diff")
    diff: dict = await client.execute_graphql(query=DIFF_TREE, variables=window)
    nodes: list[dict] = diff["DiffTree"]["nodes"]
    diff_table = Table(title=f"DiffTree: {len(nodes)} changed objects", title_justify="left")
    for column in ("kind", "uuid", "label", "status", "attributes", "relationships"):
        diff_table.add_column(column, overflow="fold")
    for node in nodes:
        diff_table.add_row(
            node["kind"],
            node["uuid"],
            node["label"] or "[dim](empty)",
            node["status"],
            ", ".join(f"{a['name']}={a['status']}" for a in node["attributes"]),
            ", ".join(f"{r['name']}={r['status']}" for r in node["relationships"]),
        )
    console.print(diff_table)

    step("3. Rollback branch")
    branches = await client.branch.all()
    log.debug(f"branches on the server: {sorted(branches)}")
    if branch in branches:
        log.info(f"branch {branch} exists, the rollback reuses it")
        read_branch: str = branch
    elif dry_run:
        # A new branch starts as a copy of main, so main stands in for it until the branch exists.
        log.warning(f"dry run: branch {branch} not created, its reads use main")
        read_branch = "main"
    else:
        log.info(f"create branch {branch} (sync_with_git=False)")
        await client.branch.create(branch_name=branch, sync_with_git=False, wait_until_completion=True)
        read_branch = branch

    step("4. Decide and write, object by object")
    new_ids: dict[str, str] = {}
    relationship_checks: list[tuple[str, str, str, list[str]]] = []
    decisions: list[tuple[str, str, str]] = []
    for node in nodes:
        kind: str = node["kind"]
        uuid: str = node["uuid"]
        console.print(Rule(f"{kind} {node['label'] or uuid}", style="magenta"))
        existed_before: bool = await exists(client, kind, uuid, branch="main", at=before)
        exists_now: bool = await exists(client, kind, uuid, branch=read_branch)
        console.print(
            key_value_table(
                "Existence",
                {
                    "status in the diff": node["status"],
                    f"on main at {before}": existed_before,
                    f"on {read_branch} now": exists_now,
                },
            )
        )
        if node["status"] != "REMOVED" and existed_before and not exists_now:
            log.warning("the diff says the object changed, but it is gone: a merge deleted it (#11344)")

        if exists_now and not existed_before:
            log.info("decision: DELETE, the object did not exist before the window")
            obj = await client.get(kind=kind, id=uuid, branch=read_branch)
            await write(obj.delete(), f"delete {obj.display_label}")
            decisions.append((kind, obj.display_label or uuid, "deleted"))
            continue

        data: dict = await snapshot(client, kind, uuid, before)
        console.print(key_value_table(f"State on main at {before} (from the snapshot)", data))

        if existed_before and not exists_now:
            log.info("decision: CREATE AGAIN, the object existed before the window and is gone now")
            obj = await client.create(kind=kind, branch=read_branch, **data)
            if await write(obj.save(), f"create {kind} {data.get('name', uuid)} again"):
                new_ids[uuid] = obj.id
                log.info(f"new id {obj.id} for the old id {uuid}")
            decisions.append((kind, str(data.get("name", uuid)), "created again"))
            continue

        log.info("decision: SET BACK the attributes that changed in the window")
        obj = await client.get(kind=kind, id=uuid, branch=read_branch)
        changes = Table(title="Attributes written back", title_justify="left")
        for column in ("attribute", f"now on {read_branch}", f"at {before}"):
            changes.add_column(column, overflow="fold")
        for attribute in node["attributes"]:
            name: str = attribute["name"]
            changes.add_row(name, repr(getattr(obj, name).value), repr(data[name]))
            getattr(obj, name).value = data[name]
        console.print(changes)
        await write(obj.save(), f"update {obj.display_label}")
        decisions.append((kind, obj.display_label or uuid, "set back"))
        for relationship in node["relationships"]:
            relationship_checks.append((kind, uuid, relationship["name"], data.get(relationship["name"], [])))

    step("5. Relationships compared with their state before the window")
    relationship_table = Table(title_justify="left")
    for column in ("object", "relationship", "expected (old ids mapped to new ids)", "now", "result"):
        relationship_table.add_column(column, overflow="fold")
    for kind, uuid, name, peers_before in relationship_checks:
        expected_peers: list[str] = peers_before if isinstance(peers_before, list) else [peers_before]
        expected: set[str] = {new_ids.get(peer, peer) for peer in expected_peers}
        current = await client.get(kind=kind, id=uuid, branch=read_branch)
        await getattr(current, name).fetch()
        current_peers: set[str] = {peer.id for peer in getattr(current, name).peers}
        result: str = "[green]back to its state" if current_peers == expected else "[red]differs, fix it by hand"
        relationship_table.add_row(
            current.display_label or uuid, name, "\n".join(sorted(expected)), "\n".join(sorted(current_peers)), result
        )
    console.print(relationship_table if relationship_checks else "[dim]no relationship changed in the window")

    step("6. Summary")
    summary = Table(title_justify="left")
    for column in ("kind", "object", "action"):
        summary.add_column(column)
    for row in decisions:
        summary.add_row(*row)
    console.print(summary)
    if new_ids:
        console.print(key_value_table("New ids of the objects created again", new_ids))
    console.print(f"{client.request_count} GraphQL requests")
    if dry_run:
        console.print("[yellow]dry run: nothing was written, run again without --dry-run to build the branch")
    else:
        console.print(f"branch {branch} ready: open a proposed change to review the rollback")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", required=True, help="a time before the bad merge, for example 2026-10-30T08:00:00Z")
    parser.add_argument("--after", required=True, help="a time after the bad merge and before any change to keep")
    parser.add_argument("--branch", required=True, help="the rollback branch to create")
    parser.add_argument("--dry-run", action="store_true", help="read and print everything, but send no write")
    parser.add_argument("--save", type=Path, help="also write the output to this file (.html for colors, else text)")
    parser.add_argument("--log-level", default="DEBUG", choices=["DEBUG", "INFO", "WARNING"], help="level of the logs")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.WARNING,
        format="%(message)s",
        handlers=[RichHandler(console=console, rich_tracebacks=True, show_path=False, markup=False)],
    )
    log.setLevel(args.log_level)
    # One INFO line per HTTP call shows the REST calls too, such as the schema reads of the snapshot.
    logging.getLogger("httpx").setLevel(logging.INFO)
    try:
        asyncio.run(main(before=args.before, after=args.after, branch=args.branch, dry_run=args.dry_run))
    finally:
        if args.save:
            if args.save.suffix == ".html":
                console.save_html(str(args.save))
            else:
                console.save_text(str(args.save))
            print(f"output saved to {args.save}")
