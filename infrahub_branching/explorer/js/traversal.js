// Graph Traversal in the browser: the Dependencies and Path modes of Infrahub 1.11, on the live objects of a context.

// Infrahub always leaves these namespaces out; Ipam is out unless included again.
export const ALWAYS_EXCLUDED = ["Core", "Internal", "Builtin", "Lineage", "Profile", "Template", "Schema"];
export const DEFAULT_EXCLUDED = [...ALWAYS_EXCLUDED, "Ipam"];
// The client stops exploring past this many steps, as the server stops on its time budget.
const WORK_BUDGET = 3_000_000;

export function buildAdjacency(graph, snap, { excludedNamespaces = DEFAULT_EXCLUDED, relationshipFilter = null } = {}) {
  const excluded = new Set(excludedNamespaces);
  const allowed = (node) => snap.exists[node] && !excluded.has(graph.nodeNamespace[node]);
  const adjacency = new Map();
  const add = (from, to, rel) => {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push({ peer: to, rel });
  };
  for (const [rel, [a, b]] of snap.liveRel) {
    if (relationshipFilter && !relationshipFilter.includes(graph.vName[rel])) continue;
    if (!allowed(a) || !allowed(b)) continue;
    add(a, b, rel);
    add(b, a, rel);
  }
  for (const list of adjacency.values()) list.sort((x, y) => graph.label(x.peer).localeCompare(graph.label(y.peer)));
  return { adjacency, allowed };
}

function neighbours(adjacency, node) {
  return adjacency.get(node) ?? [];
}

function bfs(adjacency, source, maxDepth) {
  const distance = new Map([[source, 0]]);
  const parents = new Map([[source, []]]);
  const layers = [[source]];
  let work = 0;
  for (let depth = 0; depth < maxDepth; depth++) {
    const next = [];
    for (const node of layers[depth]) {
      for (const { peer, rel } of neighbours(adjacency, node)) {
        work++;
        if (!distance.has(peer)) {
          distance.set(peer, depth + 1);
          parents.set(peer, [{ node, rel }]);
          next.push(peer);
        } else if (distance.get(peer) === depth + 1) {
          parents.get(peer).push({ node, rel });
        }
      }
    }
    if (!next.length) break;
    layers.push(next);
  }
  return { distance, parents, layers, work };
}

function firstShortestPath(parents, target) {
  const hops = [{ node: target, rel: null }];
  let current = target;
  while (parents.get(current)?.length) {
    const { node, rel } = parents.get(current)[0];
    hops[0].rel = rel;
    hops.unshift({ node, rel: null });
    current = node;
  }
  return hops;
}

function allShortestPaths(parents, target, limit) {
  const result = [];
  const walk = (node, suffix) => {
    if (result.length >= limit) return;
    const options = parents.get(node) ?? [];
    if (!options.length) {
      result.push([{ node, rel: null }, ...suffix]);
      return;
    }
    for (const { node: parent, rel } of options) walk(parent, [{ node, rel }, ...suffix]);
  };
  walk(target, []);
  // Each hop carries the relationship that leads to it; the source has none.
  return result.map((path) => path.map((hop, index) => ({ node: hop.node, rel: index === 0 ? null : hop.rel })));
}

// Every simple path from source to a node accepted by isTarget, depth-first, with a work budget.
function allSimplePaths(adjacency, source, maxDepth, isTarget, maxPaths, bound = null) {
  const paths = [];
  const onPath = new Set([source]);
  const stack = [{ node: source, rel: null }];
  let work = 0;
  let truncatedAtDepth = null;
  const visit = (node, depth) => {
    if (paths.length >= maxPaths) return;
    for (const { peer, rel } of neighbours(adjacency, node)) {
      if (++work > WORK_BUDGET) {
        truncatedAtDepth ??= depth + 1;
        return;
      }
      if (onPath.has(peer)) continue;
      if (bound && depth + 1 + (bound.get(peer) ?? Infinity) > maxDepth) continue;
      stack.push({ node: peer, rel });
      if (isTarget(peer)) paths.push(stack.slice());
      if (depth + 1 < maxDepth && paths.length < maxPaths) {
        onPath.add(peer);
        visit(peer, depth + 1);
        onPath.delete(peer);
      }
      stack.pop();
      if (paths.length >= maxPaths) return;
    }
  };
  visit(source, 0);
  return { paths, work, truncatedAtDepth };
}

export function dependencies(graph, adjacency, source, { targetKinds, maxDepth = 5, maxResults = 50, maxPaths = 500, shortestOnly = true }) {
  const kinds = new Set(targetKinds);
  const isTarget = (node) => node !== source && kinds.has(graph.nodeKind[node]);
  const started = performance.now();
  const search = bfs(adjacency, source, maxDepth);
  let results = [];
  let work = search.work;
  let truncatedAtDepth = null;
  if (shortestOnly) {
    const targets = [...search.distance.keys()].filter(isTarget);
    targets.sort((a, b) => search.distance.get(a) - search.distance.get(b) || graph.label(a).localeCompare(graph.label(b)));
    results = targets.slice(0, maxResults).map((node) => ({
      node,
      depth: search.distance.get(node),
      paths: [firstShortestPath(search.parents, node)],
    }));
  } else {
    const found = allSimplePaths(adjacency, source, maxDepth, isTarget, maxPaths);
    work += found.work;
    truncatedAtDepth = found.truncatedAtDepth;
    const byTarget = new Map();
    for (const path of found.paths) {
      const target = path[path.length - 1].node;
      if (!byTarget.has(target)) byTarget.set(target, []);
      byTarget.get(target).push(path);
    }
    results = [...byTarget.entries()]
      .map(([node, paths]) => ({ node, depth: Math.min(...paths.map((path) => path.length - 1)), paths }))
      .sort((a, b) => a.depth - b.depth || graph.label(a.node).localeCompare(graph.label(b.node)))
      .slice(0, maxResults);
  }
  return {
    mode: "dependencies",
    source,
    results,
    count: results.length,
    layers: search.layers,
    work,
    truncatedAtDepth,
    ms: performance.now() - started,
  };
}

export function paths(graph, adjacency, source, target, { maxDepth = 5, maxPaths = 10, shortestOnly = true, includeKinds = null, excludeKinds = null }) {
  const started = performance.now();
  const include = includeKinds?.length ? new Set(includeKinds) : null;
  const exclude = excludeKinds?.length ? new Set(excludeKinds) : null;
  // Kind filters apply to the hops between the two ends.
  const filtered = new Map();
  for (const [node, list] of adjacency) {
    filtered.set(
      node,
      list.filter(({ peer }) => {
        if (peer === source || peer === target) return true;
        const kind = graph.nodeKind[peer];
        if (include && !include.has(kind)) return false;
        return !exclude?.has(kind);
      }),
    );
  }
  const search = bfs(filtered, source, maxDepth);
  const layers = search.layers;
  let found = [];
  let work = search.work;
  let truncatedAtDepth = null;
  if (search.distance.has(target)) {
    if (shortestOnly) {
      found = allShortestPaths(search.parents, target, maxPaths);
    } else {
      const fromTarget = bfs(filtered, target, maxDepth);
      const result = allSimplePaths(filtered, source, maxDepth, (node) => node === target, maxPaths, fromTarget.distance);
      found = result.paths.sort((a, b) => a.length - b.length);
      work += result.work + fromTarget.work;
      truncatedAtDepth = result.truncatedAtDepth;
    }
  }
  return {
    mode: "path",
    source,
    target,
    results: found.map((path) => ({ node: target, depth: path.length - 1, paths: [path] })),
    count: found.length,
    layers,
    work,
    truncatedAtDepth,
    ms: performance.now() - started,
  };
}
