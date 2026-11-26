// The raw graph lens: the real Neo4j vertices and edges behind one object, or one stored diff, drawn in 3D.
import * as THREE from "three";
import { CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { E, ET, VT, VT_NAMES } from "./graph.js";

export const VERTEX_COLORS = {
  Root: 0xdfe3ea,
  Branch: 0x9b8ad6,
  Node: 0x6f93d9,
  Peer: 0x8aa3d1,
  Attribute: 0x8d97ab,
  AttributeValue: 0x7fb894,
  Relationship: 0xd5a866,
  Boolean: 0xb4bac6,
  DiffRoot: 0x9b8ad6,
  DiffNode: 0x8aa3d1,
  DiffAttribute: 0x8d97ab,
  DiffRelationship: 0xd5a866,
  DiffRelationshipElement: 0xdcbf8c,
  DiffProperty: 0x7fb894,
  DiffConflict: 0xd47466,
};
const BRANCH_PALETTE = [0x9b8ad6, 0xcf8fb3, 0xd8a46a, 0xc9c27a, 0x7fb9cf, 0x9fbf7a, 0xd48a7f, 0xa9a1d9, 0x86c4aa, 0xc7a0c4];

export function branchColor(graph, name) {
  if (name === "main") return 0x6f93d9;
  if (name === "-global-") return 0x6fb3a8;
  const index = graph.branches.filter((branch) => branch.hierarchy_level === 2).findIndex((branch) => branch.name === name);
  return BRANCH_PALETTE[(index < 0 ? 0 : index) % BRANCH_PALETTE.length];
}

export function hexCss(hex) {
  return `#${hex.toString(16).padStart(6, "0")}`;
}

const MAX_RELATIONSHIPS = 48;

// ---- spec builders ----------------------------------------------------------------------------

export function rawSpec(graph, node, ctx, { protectedEdges = true, includeRel = null } = {}) {
  const g = graph;
  const vertices = new Map();
  const edges = [];
  const center = g.nodeV[node];
  const notes = [];
  const add = (v, extra) => {
    if (!vertices.has(v)) vertices.set(v, { key: v, vertex: v, ...describeVertex(g, v, node), ...extra });
    return vertices.get(v);
  };
  const groups = new Map();
  const edge = (id, group) => {
    edges.push({ id, a: g.eSrc[id], b: g.eDst[id], group });
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(id);
  };

  add(center, { role: "center" });
  for (const id of g.nodePartOf[node]) {
    add(g.eDst[id]);
    edge(id, `part:${node}`);
  }
  const attributes = g.attributes(node).sort((a, b) => g.vName[a].localeCompare(g.vName[b]));
  const metaEdges = (v) => {
    g.forOut(v, (id) => {
      const type = g.eType[id];
      if (type === E.IS_PROTECTED && protectedEdges) {
        add(g.eDst[id]);
        edge(id, `prot:${v}`);
      } else if (type === E.HAS_SOURCE || type === E.HAS_OWNER) {
        add(g.eDst[id], { role: "meta" });
        edge(id, `${ET[type]}:${v}`);
      }
    });
  };
  for (const attr of attributes) {
    add(attr);
    for (const id of g.edgesBetween(center, attr, E.HAS_ATTRIBUTE)) edge(id, `attr:${attr}`);
    for (const id of g.outOfType(attr, E.HAS_VALUE)) {
      add(g.eDst[id]);
      edge(id, `value:${attr}`);
    }
    metaEdges(attr);
  }
  let rels = g.relationshipVertices(node);
  if (rels.length > MAX_RELATIONSHIPS) {
    notes.push(`${rels.length - MAX_RELATIONSHIPS} more relationships not drawn`);
    rels = rels.slice(0, MAX_RELATIONSHIPS);
    if (includeRel !== null && !rels.includes(includeRel)) rels.push(includeRel);
  }
  for (const rel of rels) {
    add(rel);
    for (const id of g.relEdges(center, rel)) edge(id, `rel:${node}:${rel}`);
    for (const peer of g.relEnds.get(rel) ?? []) {
      if (peer === node) continue;
      add(g.nodeV[peer], { role: "peer" });
      for (const id of g.relEdges(g.nodeV[peer], rel)) edge(id, `rel:${peer}:${rel}`);
    }
    metaEdges(rel);
  }
  g.forOut(center, (id) => {
    if (g.eType[id] === E.IS_RESERVED) {
      add(g.eDst[id], { role: "peer" });
      edge(id, `res:${id}`);
    }
  });

  // Edge state in the context: the winner of its group, overridden, or out of the context.
  for (const entry of edges) {
    const winner = g.winner(groups.get(entry.group), ctx);
    const visible = g.stampVisible(g.eStamp[entry.id], ctx);
    const deleted = g.stStatus[g.eStamp[entry.id]] === 1;
    entry.state = entry.id === winner ? (deleted ? "win-deleted" : "win") : visible ? "live" : "ghost";
    entry.type = ET[g.eType[entry.id]];
    entry.branch = g.strings[g.stBranch[g.eStamp[entry.id]]];
    entry.color = branchColor(g, entry.branch);
    entry.deleted = deleted;
  }
  layoutRaw(g, vertices, edges, attributes, rels, center);
  return { kind: "raw", node, vertices: [...vertices.values()], edges, notes };
}

function describeVertex(g, v, focusNode) {
  const type = VT_NAMES[g.vType[v]];
  if (type === "Node") {
    const node = g.vProp[v];
    return { type, title: g.label(node), sub: g.nodeKind[node], node, color: VERTEX_COLORS[node === focusNode ? "Node" : "Peer"] };
  }
  if (type === "Attribute") return { type, title: g.vName[v], sub: "Attribute", color: VERTEX_COLORS.Attribute };
  if (type === "Relationship") return { type, title: g.vName[v], sub: "Relationship", color: VERTEX_COLORS.Relationship };
  if (type === "AttributeValue") {
    const index = g.vProp[v];
    const text = g.valText[index];
    return {
      type,
      title: text.length > 34 ? `${text.slice(0, 32)}…` : text,
      full: text,
      sub: `AttributeValue${g.valLabel[index] ? ` · ${g.valLabel[index]}` : ""}${g.valDefault[index] ? " · default" : ""}`,
      color: VERTEX_COLORS.AttributeValue,
    };
  }
  if (type === "Boolean") return { type, title: g.vProp[v] ? "true" : "false", sub: "Boolean", color: VERTEX_COLORS.Boolean };
  return { type, title: type, sub: "", color: VERTEX_COLORS[type] ?? 0xffffff };
}

function layoutRaw(g, vertices, edges, attributes, rels, center) {
  const pos = (v, x, y, z) => vertices.get(v) && (vertices.get(v).pos = new THREE.Vector3(x, y, z));
  pos(center, 0, 0, 0);
  const ringA = Math.max(26, attributes.length * 2.6);
  const angleOf = new Map();
  attributes.forEach((attr, index) => {
    const angle = (index / Math.max(attributes.length, 1)) * Math.PI * 2;
    angleOf.set(attr, angle);
    pos(attr, Math.cos(angle) * ringA, 0, Math.sin(angle) * ringA);
  });
  // Values: beside their attribute, or between the attributes that share them.
  const users = new Map();
  for (const entry of edges) {
    if (entry.type !== "HAS_VALUE") continue;
    if (!users.has(entry.b)) users.set(entry.b, new Set());
    users.get(entry.b).add(entry.a);
  }
  const perAttr = new Map();
  for (const [value, set] of users) {
    if (set.size === 1) {
      const [attr] = set;
      if (!perAttr.has(attr)) perAttr.set(attr, []);
      perAttr.get(attr).push(value);
    }
  }
  for (const [attr, values] of perAttr) {
    const base = angleOf.get(attr);
    values.forEach((value, index) => {
      const angle = base + (index - (values.length - 1) / 2) * 0.13;
      const radius = ringA + 16 + index * 2;
      pos(value, Math.cos(angle) * radius, (index - (values.length - 1) / 2) * 3, Math.sin(angle) * radius);
    });
  }
  let shared = 0;
  for (const [value, set] of users) {
    if (set.size === 1) continue;
    let sx = 0;
    let sz = 0;
    for (const attr of set) {
      sx += Math.cos(angleOf.get(attr));
      sz += Math.sin(angleOf.get(attr));
    }
    const angle = Math.atan2(sz, sx) + shared * 0.3;
    const radius = sx * sx + sz * sz < 0.5 ? 10 + shared * 4 : ringA + 28;
    pos(value, Math.cos(angle) * radius, 12 + shared * 3, Math.sin(angle) * radius);
    shared++;
  }
  const ringR = Math.max(22, rels.length * 2.6);
  rels.forEach((rel, index) => {
    const angle = (index / Math.max(rels.length, 1)) * Math.PI * 2 + 0.3;
    pos(rel, Math.cos(angle) * ringR, -22, Math.sin(angle) * ringR);
  });
  // Peers below their relationship vertex.
  const placedPeers = new Set();
  for (const entry of edges) {
    if (entry.type !== "IS_RELATED") continue;
    const [relV, nodeV] = g.vType[entry.a] === VT.Relationship ? [entry.a, entry.b] : [entry.b, entry.a];
    if (nodeV === center || placedPeers.has(nodeV)) continue;
    const rel = vertices.get(relV);
    if (!rel?.pos) continue;
    placedPeers.add(nodeV);
    const out = rel.pos.clone().setY(0).normalize().multiplyScalar(ringR + 18);
    pos(nodeV, out.x, -36, out.z);
  }
  let others = 0;
  for (const vertex of vertices.values()) {
    if (vertex.pos) continue;
    if (vertex.type === "Root") vertex.pos = new THREE.Vector3(0, 34, 0);
    else if (vertex.type === "Boolean") vertex.pos = new THREE.Vector3(vertex.title === "true" ? 8 : 0, 20, -(ringA * 0.5));
    else {
      const angle = others++ * 0.7;
      vertex.pos = new THREE.Vector3(Math.cos(angle) * (ringA + 26), 14, Math.sin(angle) * (ringA + 26));
    }
  }
}

export function diffSpec(graph, rootIndex, { maxNodes = 80 } = {}) {
  const { vertices: all, edges: links } = graph.diffData;
  const children = new Map();
  const partners = [];
  const proposedChanges = [];
  for (const [type, a, b, nodeV] of links) {
    if (type === "DIFF_HAS_PARTNER") partners.push([a, b]);
    else if (type === "DIFF_FOR_PROPOSED_CHANGE") proposedChanges.push([a, nodeV]);
    else {
      if (!children.has(a)) children.set(a, []);
      children.get(a).push({ child: b, type });
    }
  }
  const vertices = new Map();
  const edges = [];
  const notes = [];
  const add = (index, extra = {}) => {
    if (vertices.has(index)) return vertices.get(index);
    const data = all[index];
    const vertex = { key: `d${index}`, diff: index, type: data.t, color: VERTEX_COLORS[data.t] ?? 0xffffff, data, ...describeDiff(data), ...extra };
    vertices.set(index, vertex);
    return vertex;
  };
  const root = add(rootIndex);
  root.pos = new THREE.Vector3(0, 24, 0);
  const partner = partners.find(([a]) => a === rootIndex)?.[1];
  if (partner !== undefined) {
    add(partner).pos = new THREE.Vector3(34, 24, 0);
    edges.push({ a: `d${rootIndex}`, b: `d${partner}`, type: "DIFF_HAS_PARTNER", state: "live", color: 0x4c8dff });
  }
  for (const [diffRoot, nodeV] of proposedChanges) {
    if (diffRoot !== rootIndex) continue;
    const key = `v${nodeV}`;
    vertices.set(key, {
      key,
      type: "Node",
      title: graph.label(graph.vProp[nodeV]),
      sub: "CoreProposedChange",
      node: graph.vProp[nodeV],
      color: VERTEX_COLORS.Peer,
      pos: new THREE.Vector3(-34, 24, 0),
    });
    edges.push({ a: `d${rootIndex}`, b: key, type: "DIFF_FOR_PROPOSED_CHANGE", state: "live", color: 0x9aa7c7 });
  }
  let level1 = (children.get(rootIndex) ?? []).filter(({ child }) => all[child].t === "DiffNode");
  if (level1.length > maxNodes) {
    notes.push(`${level1.length - maxNodes} more DiffNode vertices not drawn`);
    level1 = level1.slice(0, maxNodes);
  }
  // Radial tree: each subtree gets an angle span in proportion to its leaves.
  const leaves = (index, depth) => {
    const list = depth > 4 ? [] : children.get(index) ?? [];
    if (!list.length) return 1;
    return list.reduce((sum, { child }) => sum + leaves(child, depth + 1), 0);
  };
  const total = level1.reduce((sum, { child }) => sum + leaves(child, 1), 0) || 1;
  const radius = Math.max(18, Math.sqrt(total) * 6);
  const place = (index, depth, start, span, parentKey, type, nodeAction = null) => {
    const vertex = add(index);
    const action = depth === 1 ? vertex.data.action : nodeAction;
    // Deep levels stay unlabelled (hover shows them), except conflicts and values changed on an existing object.
    const valueChange = vertex.type === "DiffProperty" && vertex.data.property_type === "HAS_VALUE" && action === "updated";
    vertex.quiet = depth >= 2 && vertex.type !== "DiffConflict" && !valueChange;
    const angle = start + span / 2;
    const r = radius * (0.5 + depth * 0.42);
    vertex.pos = new THREE.Vector3(Math.cos(angle) * r, 24 - depth * 13, Math.sin(angle) * r);
    edges.push({ a: parentKey, b: vertex.key, type, state: "win", color: VERTEX_COLORS[vertex.type] ?? 0xffffff });
    const list = depth > 4 ? [] : children.get(index) ?? [];
    const count = list.reduce((sum, { child }) => sum + leaves(child, depth + 1), 0) || 1;
    let cursor = start;
    for (const { child, type: childType } of list) {
      const share = (leaves(child, depth + 1) / count) * span;
      place(child, depth + 1, cursor, share, vertex.key, childType, action);
      cursor += share;
    }
  };
  let cursor = 0;
  for (const { child, type } of level1) {
    const share = (leaves(child, 1) / total) * Math.PI * 2;
    place(child, 1, cursor, share, root.key, type);
    cursor += share;
  }
  return { kind: "diff", root: rootIndex, vertices: [...vertices.values()], edges, notes };
}

function describeDiff(data) {
  switch (data.t) {
    case "DiffRoot":
      return { title: data.diff_branch, sub: `DiffRoot · ${data.tracking_id ?? ""}` };
    case "DiffNode":
      return { title: data.label || data.kind, sub: `DiffNode · ${data.kind} · ${data.action}` };
    case "DiffAttribute":
      return { title: data.name, sub: `DiffAttribute · ${data.action}` };
    case "DiffRelationship":
      return { title: data.name, sub: `DiffRelationship · ${data.action}` };
    case "DiffRelationshipElement":
      return { title: data.peer_label ?? data.peer_id, sub: `DiffRelationshipElement · ${data.action}` };
    case "DiffProperty":
      return { title: `${short(data.previous_value)} → ${short(data.new_value)}`, sub: `DiffProperty · ${data.property_type}` };
    case "DiffConflict":
      return { title: `${data.base_branch_value} ⟷ ${data.diff_branch_value}`, sub: `DiffConflict · selected ${data.selected_branch ?? "none"}` };
    default:
      return { title: data.t, sub: "" };
  }
}

function short(value) {
  if (value === null || value === undefined || value === "NULL") return "∅";
  const text = String(value);
  return text.length > 18 ? `${text.slice(0, 16)}…` : text;
}

// ---- renderer ---------------------------------------------------------------------------------

export class Lens {
  constructor(stage, graph) {
    this.stage = stage;
    this.graph = graph;
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x14171c, 260, 700);
    this.view = stage.addView("lens", this.scene, { position: new THREE.Vector3(0, 46, 78), target: new THREE.Vector3(0, -2, 0) });
    this.group = new THREE.Group();
    this.scene.add(this.group);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x2a2f3a, 2.2));
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(40, 80, 60);
    this.scene.add(key);
    this.meshes = [];
    this.lines = [];
    this.flows = [];
    this.sphere = new THREE.IcosahedronGeometry(1, 3);
    this.handlers = {};
    const grid = new THREE.PolarGridHelper(110, 16, 8, 64, 0x262b36, 0x1d2129);
    grid.position.y = -32;
    this.scene.add(grid);
  }

  on(name, handler) {
    this.handlers[name] = handler;
  }

  clear() {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      if (child.isCSS2DObject) child.element.remove();
      child.geometry?.dispose?.();
      if (child.material && child.material !== this.flowMaterial) child.material.dispose?.();
    }
    this.meshes = [];
    this.lines = [];
    this.flows = [];
  }

  show(spec, { edgeChips = true } = {}) {
    this.clear();
    this.spec = spec;
    const byKey = new Map(spec.vertices.map((vertex) => [vertex.key, vertex]));
    for (const vertex of spec.vertices) {
      const size = vertex.role === "center" || vertex.type === "DiffRoot" ? 2.4 : vertex.type === "Root" ? 2.2 : vertex.type === "Node" ? 1.6 : 1.05;
      const mesh = new THREE.Mesh(this.sphere, new THREE.MeshLambertMaterial({ color: vertex.color }));
      mesh.scale.setScalar(size);
      mesh.position.copy(vertex.pos);
      mesh.userData.vertex = vertex;
      vertex.mesh = mesh;
      this.group.add(mesh);
      this.meshes.push(mesh);
      if (vertex.quiet) continue;
      const element = document.createElement("div");
      element.className = `vlabel t-${vertex.type}${vertex.role === "center" ? " center" : ""}`;
      const title = document.createElement("b");
      title.textContent = vertex.title;
      const sub = document.createElement("span");
      sub.textContent = vertex.sub;
      element.append(title, sub);
      vertex.labelElement = element;
      const label = new CSS2DObject(element);
      label.position.copy(vertex.pos).add(new THREE.Vector3(0, size + 1.2, 0));
      this.group.add(label);
    }
    // Parallel edges between the same two vertices bend apart.
    const pairCount = new Map();
    const pairIndex = new Map();
    for (const entry of spec.edges) {
      const pair = [entry.a, entry.b].sort().join("|");
      pairCount.set(pair, (pairCount.get(pair) ?? 0) + 1);
    }
    const resolution = new THREE.Vector2(this.stage.size.width, this.stage.size.height);
    for (const entry of spec.edges) {
      const a = byKey.get(entry.a);
      const b = byKey.get(entry.b);
      if (!a?.pos || !b?.pos) continue;
      const pair = [entry.a, entry.b].sort().join("|");
      const index = pairIndex.get(pair) ?? 0;
      pairIndex.set(pair, index + 1);
      const n = pairCount.get(pair);
      const direction = b.pos.clone().sub(a.pos);
      let side = new THREE.Vector3().crossVectors(direction, new THREE.Vector3(0, 1, 0));
      if (side.lengthSq() < 1e-6) side = new THREE.Vector3(1, 0, 0);
      side.normalize().multiplyScalar((index - (n - 1) / 2) * 2.6);
      const control = a.pos.clone().add(b.pos).multiplyScalar(0.5).add(side).add(new THREE.Vector3(0, direction.length() * 0.06, 0));
      const curve = new THREE.QuadraticBezierCurve3(a.pos.clone(), control, b.pos.clone());
      const points = curve.getPoints(28);
      const geometry = new LineGeometry();
      geometry.setPositions(points.flatMap((point) => [point.x, point.y, point.z]));
      const style = EDGE_STYLE[entry.state] ?? EDGE_STYLE.live;
      const color = new THREE.Color(entry.color);
      if (entry.deleted) color.lerp(new THREE.Color(0xff3355), 0.55);
      const material = new LineMaterial({
        color: color.multiplyScalar(style.light),
        linewidth: style.width,
        dashed: style.dashed,
        dashSize: 0.9,
        gapSize: 0.7,
        transparent: true,
        opacity: style.opacity,
        depthWrite: false,
      });
      material.resolution.copy(resolution);
      const line = new Line2(geometry, material);
      line.computeLineDistances();
      line.userData.edge = entry;
      line.userData.base = { color: material.color.clone(), width: style.width };
      entry.line = line;
      this.group.add(line);
      this.lines.push(line);
      // "smart" keeps the chips that tell a versioning story: other branches, overridden, out of context or deleted edges.
      const interesting = entry.branch !== "main" || entry.state !== "win" || entry.deleted;
      const chipped = edgeChips === "all" || (edgeChips === "smart" && interesting) || edgeChips === true;
      if (chipped && entry.type !== "IS_PROTECTED") {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `chip state-${entry.state}`;
        chip.style.setProperty("--c", hexCss(entry.color));
        chip.textContent = entry.branch ? `${entry.type} · ${entry.branch}` : entry.type;
        chip.addEventListener("pointerenter", () => this.highlight(entry, true));
        chip.addEventListener("pointerleave", () => this.highlight(entry, false));
        chip.addEventListener("click", () => this.handlers.edge?.(entry));
        entry.chip = chip;
        const object = new CSS2DObject(chip);
        object.position.copy(curve.getPoint(0.62));
        this.group.add(object);
      }
    }
    this.frame();
  }

  // Keep some vertices and edges in front, fade the rest; null keys clear the focus.
  focus(vertexKeys, edgeIds) {
    for (const vertex of this.spec?.vertices ?? []) {
      const on = !vertexKeys || vertexKeys.has(vertex.key);
      vertex.mesh?.material.color.setHex(on ? vertex.color : 0x2a2f39);
      vertex.labelElement?.classList.toggle("faded", !on);
    }
    for (const line of this.lines) {
      const entry = line.userData.edge;
      const on = !edgeIds || (entry.id !== undefined && edgeIds.has(entry.id));
      const base = line.userData.base;
      line.material.opacity = on ? 1 : 0.08;
      line.material.linewidth = on && edgeIds ? base.width + 1.6 : base.width;
      entry.chip?.classList.toggle("faded", !on);
    }
  }

  highlight(entry, on) {
    const line = entry.line;
    if (!line) return;
    const base = line.userData.base;
    line.material.linewidth = on ? base.width + 3 : base.width;
    line.material.color.copy(on ? new THREE.Color(0xffffff) : base.color);
    if (on) this.handlers.edgeHover?.(entry);
  }

  frame() {
    const box = new THREE.Box3();
    for (const mesh of this.meshes) box.expandByPoint(mesh.position);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length();
    this.stage.fly(this.view, center, Math.max(size * 0.62, 40), { direction: new THREE.Vector3(0.12, 0.95, 0.75), duration: 700 });
  }

  resize() {
    for (const line of this.lines) line.material.resolution.set(this.stage.size.width, this.stage.size.height);
  }

  pick(raycaster) {
    const hit = raycaster.intersectObjects(this.meshes, false)[0];
    return hit ? hit.object.userData.vertex : null;
  }

  pickEdge(raycaster) {
    raycaster.params.Line2 = { threshold: 6 };
    const hit = raycaster.intersectObjects(this.lines, false)[0];
    return hit ? hit.object.userData.edge : null;
  }

}

const EDGE_STYLE = {
  win: { width: 2.4, light: 1, opacity: 1, dashed: false },
  "win-deleted": { width: 2, light: 1, opacity: 0.9, dashed: true },
  live: { width: 1.5, light: 0.7, opacity: 0.75, dashed: true },
  ghost: { width: 1.1, light: 0.45, opacity: 0.45, dashed: true },
};
