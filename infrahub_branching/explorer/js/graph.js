// Decodes the raw Neo4j export and applies the Infrahub read rules (branch, time, winner edge) in the browser.

export const VT = { Root: 0, Branch: 1, Node: 2, Attribute: 3, AttributeValue: 4, Relationship: 5, Boolean: 6 };
export const VT_NAMES = ["Root", "Branch", "Node", "Attribute", "AttributeValue", "Relationship", "Boolean"];
export const ET = ["IS_PART_OF", "HAS_ATTRIBUTE", "HAS_VALUE", "IS_RELATED", "IS_PROTECTED", "HAS_SOURCE", "HAS_OWNER", "IS_RESERVED"];
export const E = Object.fromEntries(ET.map((name, index) => [name, index]));

const GLOBAL = "-global-";

export async function loadGraph(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Cannot load ${url}: HTTP ${response.status}`);
  const total = Number(response.headers.get("content-length")) || 0;
  let text;
  if (response.body && total) {
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      onProgress?.(Math.min(received / total, 1));
    }
    const all = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    text = new TextDecoder().decode(all);
  } else {
    text = await response.text();
  }
  onProgress?.(1);
  return new Graph(JSON.parse(text));
}

export class Graph {
  constructor(data) {
    this.meta = data.meta;
    this.strings = data.strings;
    this.kinds = data.kinds;
    this.diffData = data.diff;
    this.layout = data.layout;
    this.flat = data.flat;
    this.originMs = Date.parse(data.meta.origin);

    this.#decodeValues(data.values);
    this.#decodeStamps(data.stamps);
    this.vType = Int8Array.from(data.vertices.type);
    this.vProp = Int32Array.from(data.vertices.prop);
    this.V = this.vType.length;

    const nodes = data.nodes;
    this.nodeV = Int32Array.from(nodes.v);
    this.nodeUuid = nodes.uuid;
    this.nodeKind = nodes.kind.map((index) => this.strings[index]);
    this.nodeCreated = Float64Array.from(nodes.created);
    this.N = this.nodeV.length;
    this.uuidToNode = new Map(this.nodeUuid.map((uuid, index) => [uuid, index]));
    this.nodeNamespace = this.nodeKind.map((kind) => this.kinds[kind]?.namespace ?? "");

    this.#decodeBranches(data.branches);
    this.#buildEdges(data.edges);
    this.#buildNamedVertices();
    this.#buildNodeIndexes();
    this.rootV = this.vType.indexOf(VT.Root);
    this.booleanV = [];
    for (let v = 0; v < this.V; v++) if (this.vType[v] === VT.Boolean) this.booleanV.push(v);
    this.endUs = this.#lastEventUs();
    this.labelCache = new Map();
    this.schema = this.#buildSchema();
  }

  #decodeValues(values) {
    const count = values.length;
    this.valText = new Array(count);
    this.valDefault = new Uint8Array(count);
    this.valLabel = new Array(count);
    for (let index = 0; index < count; index++) {
      const raw = values[index];
      const split = raw.indexOf("\u0000");
      const marker = raw.slice(0, split);
      this.valText[index] = raw.slice(split + 1);
      this.valDefault[index] = marker.startsWith("D") ? 1 : 0;
      const hash = marker.indexOf("#");
      this.valLabel[index] = hash >= 0 ? marker.slice(hash + 1) : null;
    }
  }

  #decodeStamps(flat) {
    const count = flat.length / 8;
    this.stBranch = new Int32Array(count);
    this.stLevel = new Int8Array(count);
    this.stFrom = new Float64Array(count);
    this.stTo = new Float64Array(count);
    this.stStatus = new Int8Array(count);
    this.stFromUser = new Int32Array(count);
    this.stToUser = new Int32Array(count);
    this.stHierarchy = new Int32Array(count);
    for (let index = 0; index < count; index++) {
      const base = index * 8;
      this.stBranch[index] = flat[base];
      this.stLevel[index] = flat[base + 1];
      this.stFrom[index] = flat[base + 2];
      this.stTo[index] = flat[base + 3];
      this.stStatus[index] = flat[base + 4];
      this.stFromUser[index] = flat[base + 5];
      this.stToUser[index] = flat[base + 6];
      this.stHierarchy[index] = flat[base + 7];
    }
  }

  #decodeBranches(branches) {
    const stringIndex = new Map(this.strings.map((value, index) => [value, index]));
    this.branches = branches
      .map((branch) => ({
        ...branch,
        sIndex: stringIndex.has(branch.name) ? stringIndex.get(branch.name) : -1,
        createdUs: this.isoToUs(branch.created_at),
        branchedFromUs: this.isoToUs(branch.branched_from),
        mergeUs: branch.merge_started_at ? this.isoToUs(branch.merge_started_at) : null,
        updatedUs: branch.updated_at ? this.isoToUs(branch.updated_at) : null,
      }))
      .sort((a, b) => a.createdUs - b.createdUs);
    this.branchByName = new Map(this.branches.map((branch) => [branch.name, branch]));
    this.mainS = this.branchByName.get("main").sIndex;
    this.globalS = this.branchByName.get(GLOBAL)?.sIndex ?? -2;
  }

  #buildEdges(edgeLists) {
    let total = 0;
    for (const name of ET) total += (edgeLists[name]?.length ?? 0) / 3;
    this.M = total;
    this.eType = new Uint8Array(total);
    this.eSrc = new Int32Array(total);
    this.eDst = new Int32Array(total);
    this.eStamp = new Int32Array(total);
    let edge = 0;
    for (const name of ET) {
      const flat = edgeLists[name] ?? [];
      const type = E[name];
      for (let index = 0; index < flat.length; index += 3) {
        this.eType[edge] = type;
        this.eSrc[edge] = flat[index];
        this.eDst[edge] = flat[index + 1];
        this.eStamp[edge] = flat[index + 2];
        edge++;
      }
    }
    // Compressed adjacency: outgoing and incoming edge ids per vertex.
    const build = (ends) => {
      const offsets = new Int32Array(this.V + 1);
      for (let index = 0; index < total; index++) offsets[ends[index] + 1]++;
      for (let index = 0; index < this.V; index++) offsets[index + 1] += offsets[index];
      const fill = offsets.slice(0, this.V);
      const list = new Int32Array(total);
      for (let index = 0; index < total; index++) list[fill[ends[index]]++] = index;
      return { offsets, list };
    };
    this.out = build(this.eSrc);
    this.inc = build(this.eDst);
  }

  #buildNamedVertices() {
    // Attribute and Relationship vertices store "name|branch_support" in one string.
    this.vName = new Array(this.V);
    this.vSupport = new Array(this.V);
    const cache = new Map();
    for (let v = 0; v < this.V; v++) {
      const type = this.vType[v];
      if (type !== VT.Attribute && type !== VT.Relationship) continue;
      const key = this.vProp[v];
      let parsed = cache.get(key);
      if (!parsed) {
        parsed = this.strings[key].split("|");
        cache.set(key, parsed);
      }
      this.vName[v] = parsed[0];
      this.vSupport[v] = parsed[1];
    }
  }

  #buildNodeIndexes() {
    const { N } = this;
    const attrStart = new Int32Array(N + 1);
    const relStart = new Int32Array(N + 1);
    const attrList = [];
    const relList = [];
    for (let node = 0; node < N; node++) {
      const v = this.nodeV[node];
      attrStart[node] = attrList.length;
      relStart[node] = relList.length;
      const seenAttr = new Set();
      const seenRel = new Set();
      this.forOut(v, (edge) => {
        const type = this.eType[edge];
        const target = this.eDst[edge];
        if (type === E.HAS_ATTRIBUTE && !seenAttr.has(target)) {
          seenAttr.add(target);
          attrList.push(target);
        } else if (type === E.IS_RELATED && !seenRel.has(target)) {
          seenRel.add(target);
          relList.push(target);
        }
      });
      this.forIn(v, (edge) => {
        const source = this.eSrc[edge];
        if (this.eType[edge] === E.IS_RELATED && !seenRel.has(source)) {
          seenRel.add(source);
          relList.push(source);
        }
      });
    }
    attrStart[N] = attrList.length;
    relStart[N] = relList.length;
    this.attrStart = attrStart;
    this.attrList = Int32Array.from(attrList);
    this.relStart = relStart;
    this.relList = Int32Array.from(relList);

    // Every Relationship vertex links its node ends; the layout and the traversal use these ends.
    this.relEnds = new Map();
    for (let v = 0; v < this.V; v++) {
      if (this.vType[v] !== VT.Relationship) continue;
      const ends = new Set();
      this.forOut(v, (edge) => this.eType[edge] === E.IS_RELATED && ends.add(this.eDst[edge]));
      this.forIn(v, (edge) => this.eType[edge] === E.IS_RELATED && ends.add(this.eSrc[edge]));
      this.relEnds.set(v, [...ends].map((nodeVertex) => this.vProp[nodeVertex]));
    }
    this.attrByName = new Array(N);

    // Per-object edge lists, so that a whole-graph snapshot stays fast enough for playback.
    this.nodePartOf = new Array(N);
    for (let node = 0; node < N; node++) this.nodePartOf[node] = this.outOfType(this.nodeV[node], E.IS_PART_OF);
    this.relEndEdges = new Map();
    for (const [rel, ends] of this.relEnds) {
      this.relEndEdges.set(rel, ends.map((node) => this.relEdges(this.nodeV[node], rel)));
    }
  }

  #lastEventUs() {
    let last = 0;
    for (let stamp = 0; stamp < this.stFrom.length; stamp++) {
      last = Math.max(last, this.stFrom[stamp], this.stTo[stamp]);
    }
    for (const branch of this.branches) last = Math.max(last, branch.updatedUs ?? 0, branch.branchedFromUs);
    return last;
  }

  forOut(v, callback) {
    const { offsets, list } = this.out;
    for (let index = offsets[v]; index < offsets[v + 1]; index++) callback(list[index]);
  }

  forIn(v, callback) {
    const { offsets, list } = this.inc;
    for (let index = offsets[v]; index < offsets[v + 1]; index++) callback(list[index]);
  }

  // ---- time --------------------------------------------------------------------------------

  isoToUs(iso) {
    const match = iso && /^(.*T\d\d:\d\d:\d\d)(?:\.(\d+))?Z?$/.exec(iso.replace("+00:00", ""));
    if (!match) return -1;
    const ms = Date.parse(`${match[1]}Z`);
    const fraction = (match[2] ?? "").padEnd(6, "0").slice(0, 6);
    return (ms - this.originMs) * 1000 + Number(fraction);
  }

  usToIso(us, { micro = true } = {}) {
    if (us < 0) return null;
    const ms = this.originMs + Math.floor(us / 1000);
    const base = new Date(ms).toISOString().slice(0, 19);
    if (!micro) return `${base}Z`;
    const fraction = String(Math.round(us % 1_000_000)).padStart(6, "0");
    return `${base}.${fraction}Z`;
  }

  // ---- read context --------------------------------------------------------------------------

  context(branchName, atUs) {
    const branch = this.branchByName.get(branchName) ?? this.branchByName.get("main");
    const at = atUs ?? this.endUs;
    const isDefault = branch.is_default || branch.name === GLOBAL;
    // A branch reads main frozen at branched_from, or at the query time when that is earlier.
    const mainTime = isDefault ? at : Math.min(at, branch.branchedFromUs);
    return { branch, at, mainTime, isDefault, branchS: branch.sIndex };
  }

  stampVisible(stamp, ctx) {
    const branch = this.stBranch[stamp];
    let time;
    if (branch === this.mainS || branch === this.globalS) time = ctx.mainTime;
    else if (!ctx.isDefault && branch === ctx.branchS) time = ctx.at;
    else return false;
    const to = this.stTo[stamp];
    return this.stFrom[stamp] <= time && (to < 0 || to > time);
  }

  // Highest branch_level, then latest from, then active before deleted.
  // Relationship reads order by from only; attribute and node reads put branch_level first.
  better(a, b, byLevel = true) {
    const sa = this.eStamp[a];
    const sb = this.eStamp[b];
    if (byLevel && this.stLevel[sa] !== this.stLevel[sb]) return this.stLevel[sa] > this.stLevel[sb];
    if (this.stFrom[sa] !== this.stFrom[sb]) return this.stFrom[sa] > this.stFrom[sb];
    return this.stStatus[sa] < this.stStatus[sb];
  }

  winner(edges, ctx, byLevel = true) {
    let best = -1;
    for (const edge of edges) {
      if (!this.stampVisible(this.eStamp[edge], ctx)) continue;
      if (best < 0 || this.better(edge, best, byLevel)) best = edge;
    }
    return best;
  }

  isActive(edge) {
    return edge >= 0 && this.stStatus[this.eStamp[edge]] === 0;
  }

  edgesBetween(source, target, type) {
    const result = [];
    this.forOut(source, (edge) => {
      if (this.eDst[edge] === target && (type === undefined || this.eType[edge] === type)) result.push(edge);
    });
    return result;
  }

  outOfType(v, type) {
    const result = [];
    this.forOut(v, (edge) => this.eType[edge] === type && result.push(edge));
    return result;
  }

  // ---- objects -------------------------------------------------------------------------------

  nodeExists(node, ctx) {
    return this.isActive(this.winner(this.nodePartOf[node], ctx));
  }

  attributes(node) {
    const result = [];
    for (let index = this.attrStart[node]; index < this.attrStart[node + 1]; index++) result.push(this.attrList[index]);
    return result;
  }

  attributeVertex(node, name) {
    let map = this.attrByName[node];
    if (!map) {
      map = new Map();
      for (const attr of this.attributes(node)) {
        if (!map.has(this.vName[attr])) map.set(this.vName[attr], []);
        map.get(this.vName[attr]).push(attr);
      }
      this.attrByName[node] = map;
    }
    return map.get(name) ?? [];
  }

  // The value edge that wins for an attribute vertex, or -1.
  valueEdge(attr, ctx) {
    return this.winner(this.outOfType(attr, E.HAS_VALUE), ctx);
  }

  attributeLive(node, attr, ctx) {
    return this.isActive(this.winner(this.edgesBetween(this.nodeV[node], attr, E.HAS_ATTRIBUTE), ctx));
  }

  // Resolved value of a named attribute: {text, isDefault, edge, attr} or null.
  value(node, name, ctx) {
    for (const attr of this.attributeVertex(node, name)) {
      if (!this.attributeLive(node, attr, ctx)) continue;
      const edge = this.valueEdge(attr, ctx);
      if (!this.isActive(edge)) continue;
      const valueIndex = this.vProp[this.eDst[edge]];
      return { text: this.valText[valueIndex], isDefault: !!this.valDefault[valueIndex], edge, attr };
    }
    return null;
  }

  text(node, name, ctx) {
    const resolved = this.value(node, name, ctx);
    return resolved && resolved.text !== "NULL" ? resolved.text : null;
  }

  // Last value ever written, for objects that no longer exist in the selected context.
  anyText(node, name) {
    let best = -1;
    for (const attr of this.attributeVertex(node, name)) {
      for (const edge of this.outOfType(attr, E.HAS_VALUE)) {
        if (this.stStatus[this.eStamp[edge]] !== 0) continue;
        if (best < 0 || this.stFrom[this.eStamp[edge]] > this.stFrom[this.eStamp[best]]) best = edge;
      }
    }
    if (best < 0) return null;
    const text = this.valText[this.vProp[this.eDst[best]]];
    return text === "NULL" ? null : text;
  }

  label(node) {
    let label = this.labelCache.get(node);
    if (label === undefined) {
      label = this.anyText(node, "display_label") ?? this.anyText(node, "name") ?? `${this.nodeKind[node]} ${this.nodeUuid[node].slice(0, 8)}`;
      this.labelCache.set(node, label);
    }
    return label;
  }

  relationshipVertices(node) {
    const result = [];
    for (let index = this.relStart[node]; index < this.relStart[node + 1]; index++) result.push(this.relList[index]);
    return result;
  }

  // Edges between a node vertex and a relationship vertex, in either direction.
  relEdges(nodeVertex, rel) {
    const result = [];
    this.forOut(nodeVertex, (edge) => this.eType[edge] === E.IS_RELATED && this.eDst[edge] === rel && result.push(edge));
    this.forIn(nodeVertex, (edge) => this.eType[edge] === E.IS_RELATED && this.eSrc[edge] === rel && result.push(edge));
    return result;
  }

  // Live peers of a node in a context: [{rel, identifier, peer}].
  relations(node, ctx) {
    const nodeVertex = this.nodeV[node];
    const result = [];
    for (const rel of this.relationshipVertices(node)) {
      if (!this.isActive(this.winner(this.relEdges(nodeVertex, rel), ctx, false))) continue;
      for (const peer of this.relEnds.get(rel) ?? []) {
        if (peer === node) continue;
        if (!this.isActive(this.winner(this.relEdges(this.nodeV[peer], rel), ctx, false))) continue;
        if (!this.nodeExists(peer, ctx)) continue;
        result.push({ rel, identifier: this.vName[rel], peer });
      }
    }
    return result;
  }

  // Whole-graph state for a context, used by the 3D scene and the traversal.
  snapshot(ctx) {
    const exists = new Uint8Array(this.N);
    for (let node = 0; node < this.N; node++) exists[node] = this.nodeExists(node, ctx) ? 1 : 0;
    const liveRel = new Map();
    for (const [rel, ends] of this.relEnds) {
      if (ends.length !== 2) continue;
      const [a, b] = ends;
      if (!exists[a] || !exists[b]) continue;
      const [edgesA, edgesB] = this.relEndEdges.get(rel);
      if (!this.isActive(this.winner(edgesA, ctx, false)) || !this.isActive(this.winner(edgesB, ctx, false))) continue;
      liveRel.set(rel, ends);
    }
    return { ctx, exists, liveRel };
  }

  // Nodes that own at least one edge written on a branch.
  touchedBy(branchS) {
    const touched = new Map();
    const mark = (node, edge) => {
      if (node === undefined || node < 0) return;
      if (!touched.has(node)) touched.set(node, []);
      touched.get(node).push(edge);
    };
    for (let edge = 0; edge < this.M; edge++) {
      if (this.stBranch[this.eStamp[edge]] !== branchS) continue;
      mark(this.ownerNode(edge), edge);
    }
    return touched;
  }

  // The data object an edge belongs to.
  ownerNode(edge) {
    const source = this.eSrc[edge];
    const type = this.vType[source];
    if (type === VT.Node) return this.vProp[source];
    if (type === VT.Attribute) {
      let owner = -1;
      this.forIn(source, (incoming) => {
        if (this.eType[incoming] === E.HAS_ATTRIBUTE) owner = this.vProp[this.eSrc[incoming]];
      });
      return owner;
    }
    if (type === VT.Relationship) {
      const target = this.eDst[edge];
      return this.vType[target] === VT.Node ? this.vProp[target] : -1;
    }
    return -1;
  }

  // ---- schema, read from the graph itself -----------------------------------------------------

  #buildSchema() {
    const ctx = this.context("main");
    const kinds = new Map();
    const relationshipByKind = new Map();
    for (let node = 0; node < this.N; node++) {
      const kind = this.nodeKind[node];
      if (kind !== "SchemaNode" && kind !== "SchemaGeneric") continue;
      if (!this.nodeExists(node, ctx)) continue;
      const fullName = `${this.text(node, "namespace", ctx) ?? ""}${this.text(node, "name", ctx) ?? ""}`;
      const entry = {
        node,
        kind: fullName,
        generic: kind === "SchemaGeneric",
        namespace: this.text(node, "namespace", ctx),
        label: this.text(node, "label", ctx),
        icon: this.text(node, "icon", ctx),
        branch: this.text(node, "branch", ctx),
        inheritFrom: this.text(node, "inherit_from", ctx),
        attributes: [],
        relationships: [],
      };
      for (const { identifier, peer } of this.relations(node, ctx)) {
        if (identifier === "schema__node__attributes") {
          entry.attributes.push({
            node: peer,
            name: this.text(peer, "name", ctx),
            kind: this.text(peer, "kind", ctx),
            optional: this.text(peer, "optional", ctx),
            unique: this.text(peer, "unique", ctx),
            inherited: this.text(peer, "inherited", ctx),
            defaultValue: this.text(peer, "default_value", ctx),
            choices: this.text(peer, "choices", ctx),
            label: this.text(peer, "label", ctx),
            order: Number(this.text(peer, "order_weight", ctx) ?? 0),
          });
        } else if (identifier === "schema__node__relationships") {
          entry.relationships.push({
            node: peer,
            name: this.text(peer, "name", ctx),
            peer: this.text(peer, "peer", ctx),
            identifier: this.text(peer, "identifier", ctx),
            cardinality: this.text(peer, "cardinality", ctx),
            kind: this.text(peer, "kind", ctx),
            direction: this.text(peer, "direction", ctx),
            optional: this.text(peer, "optional", ctx),
            label: this.text(peer, "label", ctx),
            inherited: this.text(peer, "inherited", ctx),
            order: Number(this.text(peer, "order_weight", ctx) ?? 0),
          });
        }
      }
      entry.attributes.sort((a, b) => a.order - b.order);
      entry.relationships.sort((a, b) => a.order - b.order);
      kinds.set(fullName, entry);
      const byIdentifier = new Map();
      for (const relationship of entry.relationships) {
        if (!byIdentifier.has(relationship.identifier)) byIdentifier.set(relationship.identifier, []);
        byIdentifier.get(relationship.identifier).push(relationship);
      }
      relationshipByKind.set(fullName, byIdentifier);
    }
    return { kinds, relationshipByKind };
  }

  // Schema name of a relationship seen from one kind, for example "bgp_sessions".
  relationshipName(kind, identifier, peerKind) {
    const candidates = this.schema.relationshipByKind.get(kind)?.get(identifier);
    if (!candidates?.length) return identifier;
    const exact = candidates.find((candidate) => candidate.peer === peerKind);
    return (exact ?? candidates[0]).name ?? identifier;
  }
}
