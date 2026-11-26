// What one branch changed, object by object: the branch read against its base, main frozen at branched_from.
import { VT, E } from "./graph.js";

const SYSTEM_NAMESPACES = ["Core", "Internal", "Builtin", "Lineage", "Profile", "Template", "Schema"];
const ACTION_ORDER = { added: 0, updated: 1, removed: 2 };
// Infrahub computes these from other fields: they change with them and only repeat them.
const DERIVED_FIELDS = new Set(["display_label", "human_friendly_id"]);

// What one branch changed: the branch read against its base, main frozen at branched_from; "main" is main at the same time.
export function branchChanges(g, branchName, at) {
  const branch = g.branchByName.get(branchName);
  const onBranch = g.context(branchName, at);
  const base = g.context("main", onBranch.mainTime);
  const mainNow = g.context("main", at);
  if (!branch || onBranch.isDefault || branch.sIndex < 0) return { branch, base, onBranch, mainNow, objects: [] };
  const written = (stamp) => g.stBranch[stamp] === branch.sIndex && g.stFrom[stamp] <= at;
  return { branch, base, onBranch, mainNow, objects: compare(g, base, onBranch, written, mainNow) };
}

// What main changed between two times, such as the writes of a merge.
export function mainChanges(g, fromUs, toUs) {
  const before = g.context("main", fromUs);
  const after = g.context("main", toUs);
  const branches = new Set([g.mainS, g.globalS]);
  const inRange = (us) => us > fromUs && us <= toUs;
  const written = (stamp) => branches.has(g.stBranch[stamp]) && (inRange(g.stFrom[stamp]) || inRange(g.stTo[stamp]));
  return { before, after, objects: compare(g, before, after, written, null) };
}

// Objects whose edges match `written`, read in two contexts; `third` adds the value of a third context to each field.
function compare(g, before, after, written, third) {
  const objects = [];
  const fieldsOf = new Map();
  const relsOf = new Map();
  const add = (map, node, value) => {
    if (!map.has(node)) map.set(node, new Set());
    map.get(node).add(value);
  };
  for (let edge = 0; edge < g.M; edge++) {
    if (!written(g.eStamp[edge])) continue;
    const node = g.ownerNode(edge);
    if (node < 0 || SYSTEM_NAMESPACES.includes(g.nodeNamespace[node])) continue;
    const source = g.eSrc[edge];
    const target = g.eDst[edge];
    if (g.vType[source] === VT.Attribute) add(fieldsOf, node, g.vName[source]);
    else if (g.eType[edge] === E.HAS_ATTRIBUTE) add(fieldsOf, node, g.vName[target]);
    else if (g.vType[source] === VT.Relationship) add(relsOf, node, source);
    else if (g.vType[target] === VT.Relationship) add(relsOf, node, target);
    else add(fieldsOf, node, null);
  }
  for (const node of new Set([...fieldsOf.keys(), ...relsOf.keys()])) {
    const inBefore = g.nodeExists(node, before);
    const inAfter = g.nodeExists(node, after);
    if (!inBefore && !inAfter) continue;
    const action = !inBefore ? "added" : !inAfter ? "removed" : "updated";
    const fields = [];
    const relationships = [];
    if (action !== "removed") {
      for (const name of fieldsOf.get(node) ?? []) {
        if (name === null || DERIVED_FIELDS.has(name)) continue;
        const was = action === "added" ? null : g.text(node, name, before);
        const now = g.text(node, name, after);
        if (was === now) continue;
        const main = third ? g.text(node, name, third) : now;
        fields.push({ name, base: was, branch: now, main, conflict: Boolean(third) && action === "updated" && main !== was && main !== now });
      }
      if (relsOf.has(node)) {
        const peers = (ctx) => new Map(g.relations(node, ctx).map((link) => [`${link.rel}:${link.peer}`, link]));
        const previous = action === "added" ? new Map() : peers(before);
        const next = peers(after);
        for (const [key, link] of next) if (!previous.has(key)) relationships.push({ ...link, change: "added" });
        for (const [key, link] of previous) if (!next.has(key)) relationships.push({ ...link, change: "removed" });
      }
    }
    if (action === "updated" && fields.length === 0 && relationships.length === 0) continue;
    objects.push({ node, action, fields, relationships, conflict: fields.some((field) => field.conflict), inMain: third ? g.nodeExists(node, third) : true });
  }
  objects.sort((a, b) => Number(b.conflict) - Number(a.conflict) || ACTION_ORDER[a.action] - ACTION_ORDER[b.action] || g.nodeKind[a.node].localeCompare(g.nodeKind[b.node]) || g.label(a.node).localeCompare(g.label(b.node)));
  return objects;
}

// How many objects changed each field, for a bulk change.
export function fieldSummary(objects) {
  const counts = new Map();
  for (const object of objects) {
    for (const field of object.fields) counts.set(field.name, (counts.get(field.name) ?? 0) + 1);
    for (const link of object.relationships) counts.set(link.identifier, (counts.get(link.identifier) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}
