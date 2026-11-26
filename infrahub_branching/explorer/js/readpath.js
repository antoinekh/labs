// The read path: the steps that Infrahub develop runs in Neo4j to read one attribute or one relationship of an object.
// The Cypher follows NodeListGetAttributeQuery and NodeListGetRelationshipsQuery of backend/infrahub/core/query/node.py.
import { E, VT } from "./graph.js";

// Branch filter of Branch.get_query_filter_path, with its parameters.
export function branchFilter(g, ctx) {
  const sets = ctx.isDefault
    ? [{ branches: ["-global-", ctx.branch.name], time: ctx.at }]
    : [
        { branches: ["-global-", ctx.branch.origin_branch ?? "main"], time: ctx.mainTime },
        { branches: [ctx.branch.name], time: ctx.at },
      ];
  const clauses = sets.flatMap((_, index) => [
    `(r.branch IN $branch${index} AND r.from <= $time${index} AND r.to IS NULL)`,
    `(r.branch IN $branch${index} AND r.from <= $time${index} AND r.to > $time${index})`,
  ]);
  const params = Object.fromEntries(
    sets.flatMap((set, index) => [
      [`branch${index}`, set.branches],
      [`time${index}`, g.usToIso(set.time)],
    ]),
  );
  return { sets, cypher: clauses.join("\n   OR "), params };
}

// Why the branch filter keeps or drops one edge.
export function explainEdge(g, edge, ctx, filter) {
  const stamp = g.eStamp[edge];
  const branch = g.strings[g.stBranch[stamp]];
  const index = filter.sets.findIndex((set) => set.branches.includes(branch));
  if (index < 0) return { kept: false, reason: `branch ${branch} is not in the filter` };
  const time = filter.sets[index].time;
  if (g.stFrom[stamp] > time) return { kept: false, reason: `from is after $time${index}` };
  const to = g.stTo[stamp];
  if (to >= 0 && to <= time) return { kept: false, reason: `to is not after $time${index}` };
  return { kept: true, reason: `matches $branch${index} at $time${index}` };
}

function candidates(g, edges, ctx, filter, byLevel) {
  const winner = g.winner(edges, ctx, byLevel);
  return {
    winner,
    rows: edges
      .map((edge) => ({ edge, ...explainEdge(g, edge, ctx, filter), winner: edge === winner }))
      .sort((a, b) => g.stFrom[g.eStamp[b.edge]] - g.stFrom[g.eStamp[a.edge]]),
  };
}

const ORDER_LEVEL = "ORDER BY r.branch_level DESC, r.from DESC";
const ORDER_FROM = "ORDER BY r.from DESC";

export function attributeReadPath(g, node, name, ctx) {
  const filter = branchFilter(g, ctx);
  const nodeV = g.nodeV[node];
  const attrs = g.attributeVertex(node, name);
  const steps = [
    {
      title: "Find the object",
      text: "Infrahub starts from the Node vertex, found by its uuid.",
      cypher: "MATCH (n:Node) WHERE n.uuid IN $ids",
      params: { ids: [g.nodeUuid[node]] },
      vertices: [nodeV],
      edges: [],
    },
    {
      title: "Every vertex of the attribute",
      text: `All Attribute vertices named ${name} that hang off the object, on any branch.`,
      cypher: "MATCH (n)-[:HAS_ATTRIBUTE]-(a:Attribute)\nWHERE (a.name IN $field_names OR size($field_names) = 0)\nWITH DISTINCT n, a",
      params: { field_names: [name] },
      vertices: [nodeV, ...attrs],
      edges: attrs.flatMap((attr) => g.edgesBetween(nodeV, attr, E.HAS_ATTRIBUTE)),
    },
  ];
  let value = null;
  for (const attr of attrs) {
    const hasAttribute = candidates(g, g.edgesBetween(nodeV, attr, E.HAS_ATTRIBUTE), ctx, filter, true);
    steps.push({
      title: "Pick the HAS_ATTRIBUTE edge",
      text: "Keep the edges that pass the branch filter, take the first by branch_level then from, and go on only if it is active.",
      cypher: `CALL (n, a) {\n  MATCH (n)-[r:HAS_ATTRIBUTE]-(a:Attribute)\n  WHERE ${filter.cypher}\n  RETURN r AS r1\n  ${ORDER_LEVEL}\n  LIMIT 1\n}\nWITH n, r1, a WHERE r1.status = "active"`,
      params: filter.params,
      vertices: [nodeV, attr],
      edges: hasAttribute.rows.map((row) => row.edge),
      candidates: hasAttribute.rows,
      outcome: g.isActive(hasAttribute.winner) ? "r1 is active: the attribute exists in this context." : "No active r1: the attribute is not read.",
    });
    if (!g.isActive(hasAttribute.winner)) continue;
    const valueEdges = g.outOfType(attr, E.HAS_VALUE);
    const hasValue = candidates(g, valueEdges, ctx, filter, true);
    const valueVertices = [...new Set(valueEdges.map((edge) => g.eDst[edge]))];
    const winnerValue = hasValue.winner >= 0 ? g.valText[g.vProp[g.eDst[hasValue.winner]]] : null;
    steps.push({
      title: "Pick the HAS_VALUE edge",
      text: "Every value this attribute ever had is a candidate. The branch filter and the order pick one.",
      cypher: `CALL (a) {\n  MATCH (a)-[r:HAS_VALUE]-(av:AttributeValue)\n  WHERE ${filter.cypher}\n  RETURN r AS r2, av\n  ${ORDER_LEVEL}\n  LIMIT 1\n}\nWITH n, r1, a, r2, av WHERE r2.status = "active"`,
      params: filter.params,
      vertices: [attr, ...valueVertices],
      edges: hasValue.rows.map((row) => row.edge),
      candidates: hasValue.rows,
      outcome: g.isActive(hasValue.winner) ? `av.value = ${JSON.stringify(winnerValue)}` : "No active r2: no value in this context.",
    });
    if (g.isActive(hasValue.winner)) value = { text: winnerValue, edge: hasValue.winner, attr };
    const protectedEdges = g.outOfType(attr, E.IS_PROTECTED);
    const isProtected = candidates(g, protectedEdges, ctx, filter, true);
    steps.push({
      title: "Read the IS_PROTECTED flag",
      text: "The flag is a shared Boolean vertex, read with the same filter.",
      cypher: `CALL (a) {\n  MATCH (a)-[r:IS_PROTECTED]-(isp:Boolean)\n  WHERE (${filter.cypher})\n  RETURN r AS rel_isp, isp\n  ORDER BY rel_isp.branch_level DESC, rel_isp.from DESC, rel_isp.status ASC\n  LIMIT 1\n}`,
      params: filter.params,
      vertices: [attr, ...new Set(protectedEdges.map((edge) => g.eDst[edge]))],
      edges: isProtected.rows.map((row) => row.edge),
      candidates: isProtected.rows,
      outcome: isProtected.winner >= 0 ? `isp.value = ${g.vProp[g.eDst[isProtected.winner]] ? "true" : "false"}` : "No flag in this context.",
    });
  }
  steps.push({
    title: "Result",
    text: value ? `${name} = ${value.text}` : `${name} has no value on ${ctx.branch.name} at this time.`,
    cypher: "RETURN n, a, av, r1, r2, isp, rel_isp\nORDER BY n.uuid, a.name",
    params: {},
    vertices: value ? [nodeV, value.attr, g.eDst[value.edge]] : [nodeV],
    edges: value ? [...g.edgesBetween(nodeV, value.attr, E.HAS_ATTRIBUTE).filter((edge) => edge === g.winner(g.edgesBetween(nodeV, value.attr, E.HAS_ATTRIBUTE), ctx)), value.edge] : [],
  });
  return { kind: "attribute", node, name, steps, filter };
}

// One relationship of the object, toward one peer: n, the Relationship vertex, the peer.
export function relationshipReadPath(g, node, rel, peer, ctx) {
  const filter = branchFilter(g, ctx);
  const nodeV = g.nodeV[node];
  const peerV = g.nodeV[peer];
  const nodeEdges = g.relEdges(nodeV, rel);
  const peerEdges = g.relEdges(peerV, rel);
  const nodeOut = nodeEdges.some((edge) => g.eSrc[edge] === nodeV);
  const peerOut = peerEdges.some((edge) => g.eSrc[edge] === peerV);
  const direction = nodeOut && !peerOut ? "outbound" : !nodeOut && peerOut ? "inbound" : "bidirectional";
  const pattern = {
    outbound: ["(n)-[:IS_RELATED]->(rel:Relationship)-[:IS_RELATED]->(peer)", "(n)-[r:IS_RELATED]->(rel)", "(rel)-[r:IS_RELATED]->(peer)"],
    inbound: ["(n)<-[:IS_RELATED]-(rel:Relationship)<-[:IS_RELATED]-(peer)", "(n)<-[r:IS_RELATED]-(rel)", "(rel)<-[r:IS_RELATED]-(peer)"],
    bidirectional: ["(n)-[:IS_RELATED]->(rel:Relationship)<-[:IS_RELATED]-(peer)", "(n)-[r:IS_RELATED]->(rel)", "(rel)<-[r:IS_RELATED]-(peer)"],
  }[direction];
  const first = candidates(g, nodeEdges, ctx, filter, false);
  const second = candidates(g, peerEdges, ctx, filter, false);
  const steps = [
    {
      title: "Find the object",
      text: "Infrahub starts from the Node vertex, found by its uuid.",
      cypher: "MATCH (n:Node) WHERE n.uuid IN $ids",
      params: { ids: [g.nodeUuid[node]] },
      vertices: [nodeV],
      edges: [],
    },
    {
      title: `Follow ${direction} IS_RELATED edges`,
      text: `The relationship ${g.vName[rel]} is a vertex in the middle. The direction of its two edges tells the query which pattern matches.`,
      cypher: `MATCH ${pattern[0]}\nWHERE rel.name IN $identifiers AND n.uuid <> peer.uuid\nWITH DISTINCT n, rel, peer`,
      params: { identifiers: [g.vName[rel]] },
      vertices: [nodeV, rel, peerV],
      edges: [...nodeEdges, ...peerEdges],
    },
    {
      title: "Pick the edge on the object side",
      text: "Relationship reads order by from only, then keep the first edge if it is active.",
      cypher: `MATCH ${pattern[1]}\nWHERE (${filter.cypher})\n${ORDER_FROM}\nLIMIT 1\nWITH r AS r1 WHERE r1.status = "active"`,
      params: filter.params,
      vertices: [nodeV, rel],
      edges: nodeEdges,
      candidates: first.rows,
      outcome: g.isActive(first.winner) ? "r1 is active." : "No active r1: the link is not read.",
    },
    {
      title: "Pick the edge on the peer side",
      text: "The same choice on the other half of the link.",
      cypher: `MATCH ${pattern[2]}\nWHERE (${filter.cypher})\n${ORDER_FROM}\nLIMIT 1\nWITH r1, r AS r2 WHERE r2.status = "active"`,
      params: filter.params,
      vertices: [rel, peerV],
      edges: peerEdges,
      candidates: second.rows,
      outcome: g.isActive(second.winner) ? "r2 is active." : "No active r2: the link is not read.",
    },
    {
      title: "Result",
      text: g.isActive(first.winner) && g.isActive(second.winner) ? `${g.label(node)} → ${g.label(peer)} through ${g.vName[rel]}` : "The link does not exist in this context.",
      cypher: `RETURN n.uuid AS n_uuid, rel, peer.uuid AS peer_uuid, peer.kind AS peer_kind, "${direction}" AS direction, r1, r2`,
      params: {},
      vertices: [nodeV, rel, peerV],
      edges: [first.winner, second.winner].filter((edge) => edge >= 0),
    },
  ];
  return { kind: "relationship", node, rel, peer, steps, filter };
}

export function isRelationshipVertex(g, vertex) {
  return g.vType[vertex] === VT.Relationship;
}
