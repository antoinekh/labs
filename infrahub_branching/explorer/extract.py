# /// script
# requires-python = ">=3.12"
# dependencies = ["neo4j>=5.28", "networkx>=3.4", "numpy>=2.1", "scipy>=1.14"]
# ///
"""Export the raw Neo4j graph of the lab Infrahub to the compact JSON file read by the 3D explorer."""

import argparse
import json
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import networkx as nx
import numpy as np
from neo4j import GraphDatabase

VERTEX_LABELS = ["Root", "Branch", "Node", "Attribute", "AttributeValue", "Relationship", "Boolean"]
EDGE_TYPES = ["IS_PART_OF", "HAS_ATTRIBUTE", "HAS_VALUE", "IS_RELATED", "IS_PROTECTED", "HAS_SOURCE", "HAS_OWNER", "IS_RESERVED"]
DIFF_LABELS = ["DiffRoot", "DiffNode", "DiffAttribute", "DiffProperty", "DiffRelationship", "DiffRelationshipElement", "DiffConflict"]
DIFF_EDGE_TYPES = [
    "DIFF_HAS_PARTNER",
    "DIFF_HAS_NODE",
    "DIFF_HAS_ATTRIBUTE",
    "DIFF_HAS_PROPERTY",
    "DIFF_HAS_RELATIONSHIP",
    "DIFF_HAS_ELEMENT",
    "DIFF_HAS_CONFLICT",
    "DIFF_FOR_PROPOSED_CHANGE",
]
# Secrets stay in the database: the page only shows that a value exists.
REDACTED_ATTRIBUTES = {"password", "token"}
REDACTED = "•••• redacted"
STATUS = {"active": 0, "deleted": 1}


def to_micro(value: str | None, origin: datetime) -> int:
    """Microseconds since the origin keep the exact ordering of the Infrahub timestamps."""
    if value is None:
        return -1
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    delta = moment - origin
    return delta.days * 86_400_000_000 + delta.seconds * 1_000_000 + delta.microseconds


@dataclass
class Table:
    """Deduplicated strings, referenced by index from the compact arrays."""

    items: list[str] = field(default_factory=list)
    index: dict[str, int] = field(default_factory=dict)

    def get(self, value: str) -> int:
        if value not in self.index:
            self.index[value] = len(self.items)
            self.items.append(value)
        return self.index[value]


SYSTEM_GROUPS = {"Schema": "schema", "Core": "core", "Internal": "core", "Builtin": "core", "Lineage": "core", "Profile": "core", "Template": "core"}
# Data in the middle, the schema and the core objects in their own clusters beside it.
GROUP_OFFSETS = {"data": (0.0, 0.0, 0.0), "schema": (-520.0, 0.0, -80.0), "core": (480.0, 0.0, -60.0)}
GROUP_SCALES = {"data": 260.0, "schema": 150.0, "core": 120.0}


def layout(node_count: int, namespaces: list[str], links: list[tuple[int, int]], dim: int = 3) -> list[float]:
    """One force layout per group, so the system objects never crowd the data; a 2D layout lies on the ground plane (x, z)."""
    positions = np.zeros((node_count, 3))
    axes = [0, 1, 2] if dim == 3 else [0, 2]
    # A flat layout has one dimension less to spread the same objects.
    spread_factor = 1.0 if dim == 3 else 1.5
    groups: dict[str, list[int]] = {}
    for node, namespace in enumerate(namespaces):
        groups.setdefault(SYSTEM_GROUPS.get(namespace, "data"), []).append(node)
    for name, members in groups.items():
        graph = nx.Graph()
        graph.add_nodes_from(members)
        member_set = set(members)
        graph.add_edges_from((a, b) for a, b in links if a in member_set and b in member_set)
        spread = nx.spring_layout(graph, dim=dim, seed=7, iterations=120, k=1.6 / np.sqrt(max(len(members), 1)))
        coordinates = np.array([spread[node] for node in members])
        coordinates -= coordinates.mean(axis=0)
        coordinates /= max(np.abs(coordinates).max(), 1e-9)
        offset = np.array(GROUP_OFFSETS[name])
        positions[np.ix_(members, axes)] = coordinates * GROUP_SCALES[name] * spread_factor + offset[axes] * spread_factor
    return [round(float(value), 1) for value in positions.flatten()]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uri", default="bolt://localhost:7688")
    parser.add_argument("--user", default="neo4j")
    parser.add_argument("--password", default="admin")
    parser.add_argument("--infrahub", default="develop", help="Infrahub version shown in the page")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "data" / "graph.json")
    args = parser.parse_args()

    driver = GraphDatabase.driver(args.uri, auth=(args.user, args.password))
    with driver.session() as session:

        def run(query: str) -> list[dict[str, Any]]:
            return [record.data() for record in session.run(query)]

        root = run("MATCH (r:Root) RETURN properties(r) AS p")[0]["p"]
        origin = datetime.fromisoformat(root["created_at"].replace("Z", "+00:00")).replace(microsecond=0)

        strings = Table()
        values = Table()
        stamps = Table()
        stamp_rows: list[list[int]] = []

        def stamp(props: dict[str, Any]) -> int:
            row = [
                strings.get(props.get("branch") or ""),
                int(props.get("branch_level") or 0),
                to_micro(props.get("from"), origin),
                to_micro(props.get("to"), origin),
                STATUS.get(props.get("status") or "active", 0),
                strings.get(props.get("from_user_id") or ""),
                strings.get(props.get("to_user_id") or ""),
                strings.get(props.get("hierarchy") or ""),
            ]
            key = ",".join(map(str, row))
            before = len(stamps.items)
            position = stamps.get(key)
            if position == before:
                stamp_rows.append(row)
            return position

        vertex_ids: dict[str, int] = {}
        vertex_type: list[int] = []
        vertex_prop: list[int] = []
        nodes: dict[str, list[Any]] = {"v": [], "uuid": [], "kind": [], "created": []}
        kinds: dict[str, dict[str, Any]] = {}
        branches: list[dict[str, Any]] = []

        secret_rows = run(
            "MATCH (a:Attribute)-[:HAS_VALUE]->(v:AttributeValue) WHERE a.name IN $names RETURN DISTINCT elementId(v) AS id, v.value AS value".replace(
                "$names", json.dumps(sorted(REDACTED_ATTRIBUTES))
            )
        )
        redacted_values: set[str] = {row["id"] for row in secret_rows}
        # A token value is also copied into the human_friendly_id and display_label of its object.
        secrets: set[str] = {str(row["value"]) for row in secret_rows if row["value"] and len(str(row["value"])) >= 8}

        for type_code, label in enumerate(VERTEX_LABELS):
            rows = run(f"MATCH (n:{label}) RETURN elementId(n) AS id, labels(n) AS labels, properties(n) AS p")
            for row in rows:
                position = len(vertex_type)
                vertex_ids[row["id"]] = position
                vertex_type.append(type_code)
                props = row["p"]
                if label == "Node":
                    kind = props.get("kind", "")
                    if kind not in kinds:
                        kinds[kind] = {
                            "namespace": props.get("namespace", ""),
                            "labels": [item for item in row["labels"] if item not in ("Node", kind)],
                            "branch_support": props.get("branch_support", ""),
                        }
                    vertex_prop.append(len(nodes["v"]))
                    nodes["v"].append(position)
                    nodes["uuid"].append(props.get("uuid", ""))
                    nodes["kind"].append(strings.get(kind))
                    nodes["created"].append(to_micro(props.get("created_at"), origin))
                elif label in ("Attribute", "Relationship"):
                    vertex_prop.append(strings.get(f"{props.get('name', '')}|{props.get('branch_support', '')}"))
                elif label == "AttributeValue":
                    text = str(props.get("value"))
                    if row["id"] in redacted_values or any(secret in text for secret in secrets):
                        text = REDACTED
                    extra = [item for item in row["labels"] if item not in ("AttributeValue", "AttributeValueIndexed")]
                    marker = ("D" if props.get("is_default") else "") + (f"#{extra[0]}" if extra else "")
                    vertex_prop.append(values.get(f"{marker}\u0000{text}"))
                elif label == "Boolean":
                    vertex_prop.append(1 if props.get("value") else 0)
                elif label == "Branch":
                    vertex_prop.append(len(branches))
                    branches.append(
                        {
                            # Infrahub writes the string "NULL" for an empty branch timestamp.
                            key: None if props.get(key) == "NULL" else props.get(key)
                            for key in (
                                "name",
                                "status",
                                "branched_from",
                                "created_at",
                                "updated_at",
                                "merge_started_at",
                                "is_default",
                                "is_global",
                                "is_isolated",
                                "sync_with_git",
                                "hierarchy_level",
                                "origin_branch",
                                "description",
                                "uuid",
                                "created_by",
                                "graph_version",
                                "schema_changed_at",
                            )
                        }
                    )
                else:
                    vertex_prop.append(0)

        edges: dict[str, list[int]] = {}
        for edge_type in EDGE_TYPES:
            flat: list[int] = []
            rows = run(
                f"MATCH (a)-[r:{edge_type}]->(b) RETURN elementId(a) AS a, elementId(b) AS b, properties(r) AS p"
            )
            for row in rows:
                # Telemetry snapshots also hang off the root; they are not Infrahub data.
                if row["a"] not in vertex_ids or row["b"] not in vertex_ids:
                    continue
                flat.extend((vertex_ids[row["a"]], vertex_ids[row["b"]], stamp(row["p"])))
            edges[edge_type] = flat

        diff_ids: dict[str, int] = {}
        diff_vertices: list[dict[str, Any]] = []
        for label in DIFF_LABELS:
            for row in run(f"MATCH (n:{label}) RETURN elementId(n) AS id, properties(n) AS p"):
                diff_ids[row["id"]] = len(diff_vertices)
                props = {key: value for key, value in row["p"].items() if key != "db_id"}
                diff_vertices.append({"t": label, **props})
        diff_edges: list[list[Any]] = []
        for edge_type in DIFF_EDGE_TYPES:
            for row in run(f"MATCH (a)-[r:{edge_type}]->(b) RETURN elementId(a) AS a, elementId(b) AS b"):
                target = diff_ids.get(row["b"])
                # The proposed change is a data Node, so its edge points into the vertex table.
                if target is None:
                    diff_edges.append([edge_type, diff_ids[row["a"]], None, vertex_ids[row["b"]]])
                else:
                    diff_edges.append([edge_type, diff_ids[row["a"]], target, None])

        node_index = {vertex: index for index, vertex in enumerate(nodes["v"])}
        relationship_ends: dict[int, set[int]] = {}
        flat = edges["IS_RELATED"]
        for index in range(0, len(flat), 3):
            a, b = flat[index], flat[index + 1]
            rel, node = (a, b) if vertex_type[a] == VERTEX_LABELS.index("Relationship") else (b, a)
            relationship_ends.setdefault(rel, set()).add(node_index[node])
        links = [tuple(sorted(ends)) for ends in relationship_ends.values() if len(ends) == 2]
        namespaces = [kinds[strings.items[kind]]["namespace"] for kind in nodes["kind"]]
        positions = layout(len(nodes["v"]), namespaces, links)
        flat_positions = layout(len(nodes["v"]), namespaces, links, dim=2)

        counts = {
            "labels": {
                ",".join(row["l"]): row["c"] for row in run("MATCH (n) RETURN labels(n) AS l, count(*) AS c ORDER BY c DESC")
            },
            "edges": {row["t"]: row["c"] for row in run("MATCH ()-[r]->() RETURN type(r) AS t, count(*) AS c ORDER BY c DESC")},
        }

    driver.close()

    data = {
        "meta": {
            "origin": origin.isoformat().replace("+00:00", "Z"),
            "extracted_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "root": root,
            "infrahub": args.infrahub,
            "neo4j": "2026.05.0 Community",
            "vertex_types": VERTEX_LABELS,
            "stamp_fields": ["branch", "branch_level", "from", "to", "status", "from_user_id", "to_user_id", "hierarchy"],
            "counts": counts,
        },
        "strings": strings.items,
        "values": values.items,
        "stamps": [value for row in stamp_rows for value in row],
        "vertices": {"type": vertex_type, "prop": vertex_prop},
        "nodes": nodes,
        "layout": positions,
        "flat": flat_positions,
        "kinds": kinds,
        "branches": branches,
        "edges": edges,
        "diff": {"vertices": diff_vertices, "edges": diff_edges},
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    leaked = [secret[:4] for secret in secrets if secret in payload]
    if leaked:
        raise SystemExit(f"a secret value is still in the output (starts with {leaked}): not written")
    args.output.write_text(payload)
    size = args.output.stat().st_size
    summary = Counter({edge_type: len(flat) // 3 for edge_type, flat in edges.items()})
    print(f"{args.output}: {size / 1e6:.1f} MB, {len(vertex_type)} vertices, {sum(summary.values())} edges, {len(stamp_rows)} stamps")
    print(dict(summary))


if __name__ == "__main__":
    main()
