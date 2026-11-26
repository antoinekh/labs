// Wires the graph, the 3D views, the timeline and the panels together.
import * as THREE from "three";
import { loadGraph, E, ET, VT_NAMES } from "./graph.js";
import { Stage } from "./stage.js";
import { World, groupOf, ROLE_COLORS, STATUS_COLORS, CRITICALITY_COLORS } from "./world.js";
import { Lens, rawSpec, diffSpec, branchColor, hexCss, VERTEX_COLORS } from "./lens.js";
import { Timeline } from "./timeline.js";
import { buildAdjacency, dependencies, paths, DEFAULT_EXCLUDED, ALWAYS_EXCLUDED } from "./traversal.js";
import { scenarioPanel } from "./notebook.js";
import { attributeReadPath, relationshipReadPath } from "./readpath.js";
import { branchChanges, mainChanges, fieldSummary } from "./changes.js";

// ---- tiny DOM helper -------------------------------------------------------------------------

function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") element.className = value;
    else if (key === "style" && typeof value === "object") Object.assign(element.style, value);
    else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else if (key === "html") element.innerHTML = value;
    else element.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}
const $ = (selector) => document.querySelector(selector);
// replaceChildren with the same flattening and skipping of empty children as h().
function fill(element, ...children) {
  element.replaceChildren(...h("div", {}, ...children).childNodes);
}

// ---- boot --------------------------------------------------------------------------------------

const loading = $("#loading");
const bar = $("#loading .bar i");
let g;
try {
  g = await loadGraph("data/graph.json", (progress) => (bar.style.width = `${Math.round(progress * 100)}%`));
} catch (error) {
  $("#loading p").textContent = `The graph did not load: ${error.message}`;
  throw error;
}
$("#loading p").textContent = "Building the 3D scene…";
$("#brand-sub").textContent = `Infrahub ${g.meta.infrahub} · raw Neo4j graph`;
await new Promise((resolve) => setTimeout(resolve, 30));

const stage = new Stage($("#stage"));

function updateInsets() {
  const box = (selector) => {
    const element = $(selector);
    return element && !element.hidden ? element.getBoundingClientRect() : null;
  };
  const inspector = box("#inspector");
  document.documentElement.style.setProperty("--inset-right", `${inspector ? innerWidth - inspector.left : 0}px`);
  stage.setInsets({
    top: box(".topbar")?.bottom ?? 0,
    right: inspector ? innerWidth - inspector.left : 0,
    bottom: innerHeight - (box(".dock")?.top ?? innerHeight),
    left: (box("#panel") ?? box(".side"))?.right ?? 0,
  });
}
const insetObserver = new ResizeObserver(updateInsets);
for (const selector of [".topbar", ".side", "#panel", "#inspector", ".dock"]) insetObserver.observe($(selector));
const world = new World(stage, g, { space: g.layout, flat: g.flat });
const lens = new Lens(stage, g);
stage.show("world");

const state = {
  onlyResult: false,
  arrangeResult: false,
  changesView: { only: false, arrange: false, impact: false },
  changes: null,
  mainRange: null,
  branch: "main",
  at: g.endUs,
  view: "world",
  panel: "atlas",
  selected: -1,
  lensSubject: null,
  protectedEdges: true,
  edgeChips: "smart",
  traversal: null,
  diffRoot: null,
  playing: null,
};
let ctx = g.context("main", state.at);
let snap = g.snapshot(ctx);
const touchedCache = new Map();

const timeline = new Timeline($("#timeline"), g, {
  onTime: (us) => setContext(state.branch, us, { throttle: true }),
  onBranch: (name) => setContext(name, state.at),
});

// ---- context -----------------------------------------------------------------------------------

let pending = null;
let lastApply = 0;
function setContext(branch, at, { throttle = false } = {}) {
  state.branch = branch;
  state.at = Math.max(0, Math.min(at, g.endUs));
  timeline.setState({ branch: state.branch, at: state.at });
  updateTopbar();
  const now = performance.now();
  if (throttle && now - lastApply < 110) {
    clearTimeout(pending);
    pending = setTimeout(() => applyContext(), 120);
    return;
  }
  applyContext();
}

function applyContext() {
  lastApply = performance.now();
  ctx = g.context(state.branch, state.at);
  snap = g.snapshot(ctx);
  world.apply(snap);
  showBranchChanges();
  if (state.selected >= 0) renderInspector();
  if (state.view === "lens" && state.panel === "read" && state.readPath) refreshReadPath();
  else if (state.view === "lens" && state.lensSubject?.kind === "raw") openRaw(state.lensSubject.node, { keepCamera: true });
  if (state.traversal) rerunTraversal();
  if (state.panel === "changes" && !$("#panel").hidden) applyChangesView();
  renderPanel({ soft: true });
  updateCounters();
  updateTopbar();
  renderLegend();
}

function touched(branchName) {
  if (!touchedCache.has(branchName)) {
    const branch = g.branchByName.get(branchName);
    touchedCache.set(branchName, branch.sIndex >= 0 ? g.touchedBy(branch.sIndex) : new Map());
  }
  return touchedCache.get(branchName);
}

function showBranchChanges() {
  if (ctx.isDefault) {
    world.setHalos("branch", []);
    world.setLabels("branch", []);
    return;
  }
  const map = touched(state.branch);
  const hex = branchColor(g, state.branch);
  const entries = [...map.keys()].filter((node) => !g.nodeKind[node].startsWith("Core")).map((node) => ({ node, hex, size: 1.2 }));
  world.setHalos("branch", entries);
  world.setLabels("branch", entries.length <= 40 ? entries.map((entry) => entry.node) : [], "tag obj branch");
}

function updateTopbar() {
  const select = $("#branch");
  if (select.value !== state.branch) select.value = state.branch;
  const iso = g.usToIso(state.at, { micro: false });
  const live = state.at >= g.endUs;
  $("#time-chip").textContent = live ? "latest" : `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
  $("#time-chip").classList.toggle("past", !live);
  const branch = g.branchByName.get(state.branch);
  $("#branch-dot").style.background = hexCss(branchColor(g, state.branch));
  const rule = ctx?.isDefault
    ? "reads main and -global- at this time"
    : `reads main as of ${shortTime(Math.min(state.at, branch.branchedFromUs))} + ${state.branch} as of ${live ? "now" : shortTime(state.at)}`;
  $("#read-rule").textContent = rule;
  $("#read-rule").title = rule;
}

function shortTime(us) {
  const iso = g.usToIso(us, { micro: false });
  return `${iso.slice(5, 10)} ${iso.slice(11, 19)}`;
}

function updateCounters() {
  let objects = 0;
  for (let node = 0; node < g.N; node++) objects += snap.exists[node];
  fill($("#counters"), 
    h("span", {}, h("b", {}, objects.toLocaleString("en-US")), " objects"),
    h("span", {}, h("b", {}, snap.liveRel.size.toLocaleString("en-US")), " relationships"),
    h("span", { class: "muted" }, `of ${g.V.toLocaleString("en-US")} vertices · ${g.M.toLocaleString("en-US")} edges`),
  );
}

// ---- topbar ------------------------------------------------------------------------------------

for (const branch of g.branches) {
  $("#branch").append(h("option", { value: branch.name }, `${branch.name}${branch.status === "MERGED" ? " · merged" : ""}`));
}
$("#branch").addEventListener("change", (event) => setContext(event.target.value, state.at));
$("#now").addEventListener("click", () => setContext(state.branch, g.endUs));
$("#play").addEventListener("click", () => (state.playing ? stopPlay() : play({ from: state.at >= g.endUs ? 0 : state.at, to: g.endUs, ms: 22000, pixel: true })));
$("#time-chip").addEventListener("click", () => openPanel("branches"));

function play({ from, to, ms, pixel }) {
  stopPlay();
  const x0 = timeline.x(from);
  const x1 = timeline.x(to);
  const start = performance.now();
  $("#play").textContent = "Pause";
  $("#play").setAttribute("aria-pressed", "true");
  const step = () => {
    const progress = Math.min((performance.now() - start) / ms, 1);
    const us = pixel ? timeline.us(x0 + (x1 - x0) * progress) : from + (to - from) * progress;
    setContext(state.branch, us, { throttle: true });
    if (progress < 1 && state.playing) state.playing = requestAnimationFrame(step);
    else stopPlay();
  };
  state.playing = requestAnimationFrame(step);
}

function stopPlay() {
  if (state.playing) cancelAnimationFrame(state.playing);
  state.playing = null;
  $("#play").textContent = "Play";
  $("#play").setAttribute("aria-pressed", "false");
}

// ---- picking -----------------------------------------------------------------------------------

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const tooltip = $("#tooltip");
let downAt = null;
let hoveredEdge = null;
const canvas = stage.renderer.domElement;

function rayFrom(event) {
  const rect = canvas.getBoundingClientRect();
  pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(pointer, stage.active.camera);
}

canvas.addEventListener("pointermove", (event) => {
  if (event.buttons) return;
  rayFrom(event);
  let text = null;
  if (state.view === "world") {
    const node = world.pick(raycaster);
    world.setHovered(node);
    if (node >= 0) text = [g.label(node), g.nodeKind[node]];
  } else {
    const vertex = lens.pick(raycaster);
    if (vertex) text = [vertex.full ?? vertex.title, vertex.sub];
    else {
      const entry = lens.pickEdge(raycaster);
      if (hoveredEdge && hoveredEdge !== entry) lens.highlight(hoveredEdge, false);
      hoveredEdge = entry;
      if (entry) {
        lens.highlight(entry, true);
        text = [`[:${entry.type}]`, entry.branch ? `${entry.branch} · ${entry.state}` : entry.state];
      }
    }
  }
  canvas.style.cursor = text ? "pointer" : "grab";
  if (text) {
    tooltip.hidden = false;
    fill(tooltip, h("b", {}, text[0]), h("span", {}, text[1]));
    tooltip.style.transform = `translate(${event.clientX + 14}px, ${event.clientY + 12}px)`;
  } else tooltip.hidden = true;
});
canvas.addEventListener("pointerdown", (event) => (downAt = [event.clientX, event.clientY]));
canvas.addEventListener("pointerup", (event) => {
  if (!downAt || Math.hypot(event.clientX - downAt[0], event.clientY - downAt[1]) > 5) return;
  rayFrom(event);
  if (state.view === "world") {
    const node = world.pick(raycaster);
    if (node >= 0) select(node);
  } else {
    const vertex = lens.pick(raycaster);
    if (!vertex) {
      const entry = lens.pickEdge(raycaster);
      if (entry) showEdge(entry, true);
      return;
    }
    if (vertex.node !== undefined && state.lensSubject?.kind === "raw" && vertex.node !== state.lensSubject.node) {
      select(vertex.node, { fly: false });
      openRaw(vertex.node);
    } else if (vertex.node !== undefined) select(vertex.node, { fly: false });
    else if (vertex.diff !== undefined) showDiffVertex(vertex);
    else showLensVertex(vertex);
  }
});
canvas.addEventListener("dblclick", () => state.view === "world" && state.selected >= 0 && world.flyTo(state.selected));

// ---- selection and inspector -------------------------------------------------------------------

function select(node, { fly = true } = {}) {
  state.selected = node;
  world.setSelected(node);
  renderInspector();
  if (fly && state.view === "world") world.flyTo(node);
}

function kindChip(node) {
  return h("span", { class: "kind" }, h("i", { style: { background: hexCss(world.nodeColor(node, ctx)) } }), g.nodeKind[node]);
}

function renderInspector() {
  const node = state.selected;
  const panel = $("#inspector");
  if (node < 0) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const exists = g.nodeExists(node, ctx);
  const kind = g.nodeKind[node];
  const mainCtx = g.context("main", state.at);
  const attributes = g.attributes(node).sort((a, b) => g.vName[a].localeCompare(g.vName[b]));
  const seen = new Set();
  const rows = [];
  for (const attr of attributes) {
    const name = g.vName[attr];
    if (seen.has(name)) continue;
    seen.add(name);
    const value = g.value(node, name, ctx);
    const onMain = ctx.isDefault ? value : g.value(node, name, mainCtx);
    const differs = !ctx.isDefault && (value?.text ?? null) !== (onMain?.text ?? null);
    const history = g.attributeVertex(node, name).flatMap((vertex) => g.outOfType(vertex, E.HAS_VALUE));
    const row = h(
      "tr",
      { class: `${differs ? "differs" : ""} ${value?.isDefault ? "default" : ""}` },
      h("th", {}, name),
      h("td", {}, value ? formatValue(value.text) : h("span", { class: "muted" }, "—")),
      h(
        "td",
        { class: "count" },
        h("button", { class: "mini", title: "Show the database read path", onclick: () => openReadPath(attributeReadPath(g, node, name, ctx)) }, "read"),
        history.length > 1 && h("button", { class: "mini", onclick: () => toggleHistory(row, attr, name) }, `${history.length} edges`),
      ),
    );
    rows.push(row);
  }
  const relations = exists ? g.relations(node, ctx) : [];
  const byName = new Map();
  const firstLink = new Map();
  for (const { rel, identifier, peer } of relations) {
    const name = g.relationshipName(kind, identifier, g.nodeKind[peer]);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(peer);
    if (!firstLink.has(name)) firstLink.set(name, { rel, peer });
  }
  const branchesTouching = g.branches.filter((branch) => branch.hierarchy_level === 2 && touched(branch.name).has(node));
  fill(panel, 
    h(
      "header",
      {},
      h("div", {}, kindChip(node), h("h2", {}, g.label(node))),
      h("button", { class: "icon", "aria-label": "Close the inspector", onclick: () => select(-1) }, "×"),
    ),
    !exists && h("p", { class: "warn" }, `Not in ${state.branch} at this time: not created yet, or deleted.`),
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "uuid"),
      h("dd", { class: "mono" }, g.nodeUuid[node]),
      h("dt", {}, "namespace"),
      h("dd", {}, g.nodeNamespace[node]),
      h("dt", {}, "branch support"),
      h("dd", {}, g.kinds[kind]?.branch_support ?? "—"),
      h("dt", {}, "created"),
      h("dd", { class: "mono" }, g.usToIso(g.nodeCreated[node], { micro: false })),
      h("dt", {}, "labels"),
      h("dd", { class: "mono small" }, ["Node", kind, ...(g.kinds[kind]?.labels ?? [])].join(" · ")),
    ),
    h(
      "div",
      { class: "actions" },
      h("button", { class: "primary", onclick: () => openRaw(node) }, "Raw graph"),
      h("button", { onclick: () => openReadPath(attributeReadPath(g, node, g.attributeVertex(node, "name").length ? "name" : "display_label", ctx)) }, "Read path"),
      h("button", { onclick: () => startTraversalFrom(node) }, "Traverse from here"),
      h("button", { onclick: () => (switchView("world"), world.flyTo(node)) }, "Fly to"),
    ),
    branchesTouching.length > 0 &&
      h(
        "div",
        { class: "touched" },
        h("h3", {}, "Written on branches"),
        h("div", { class: "pills" }, branchesTouching.map((branch) => branchPill(branch.name, () => setContext(branch.name, g.endUs)))),
      ),
    h("h3", {}, `Attributes on ${state.branch}`),
    h("table", { class: "attrs" }, h("tbody", {}, rows)),
    byName.size > 0 && h("h3", {}, "Relationships"),
    [...byName.entries()].map(([name, peers]) =>
      h(
        "div",
        { class: "rel" },
        h(
          "span",
          { class: "rel-name" },
          name,
          h("small", {}, ` ${peers.length}`),
          h("button", { class: "mini", title: "Show the database read path", onclick: () => openReadPath(relationshipReadPath(g, node, firstLink.get(name).rel, firstLink.get(name).peer, ctx)) }, "read"),
        ),
        h(
          "div",
          { class: "pills" },
          peers.slice(0, 24).map((peer) => h("button", { class: "pill", onclick: () => select(peer) }, g.label(peer))),
          peers.length > 24 && h("span", { class: "muted" }, `+${peers.length - 24}`),
        ),
      ),
    ),
    h("h3", {}, "Cypher"),
    codeBlock(
      `MATCH (n:${kind} {uuid: "${g.nodeUuid[node]}"})-[r1:HAS_ATTRIBUTE]->(a:Attribute)\n      -[r2:HAS_VALUE]->(v:AttributeValue)\nRETURN a.name, r2.branch, v.value, r2.from, r2.to, r2.status\nORDER BY a.name, r2.from`,
    ),
  );
}

function formatValue(text) {
  if (text === "NULL") return h("span", { class: "muted" }, "NULL");
  if (text.length > 120) return h("span", { class: "long", title: text }, `${text.slice(0, 118)}…`);
  return text;
}

function toggleHistory(row, attrVertexUnused, name) {
  const next = row.nextElementSibling;
  if (next?.classList.contains("history")) {
    next.remove();
    return;
  }
  const node = state.selected;
  const vertices = g.attributeVertex(node, name);
  const edges = vertices.flatMap((vertex) => g.outOfType(vertex, E.HAS_VALUE));
  const winners = new Set(vertices.map((vertex) => g.valueEdge(vertex, ctx)));
  edges.sort((a, b) => g.stFrom[g.eStamp[a]] - g.stFrom[g.eStamp[b]]);
  const list = h(
    "tr",
    { class: "history" },
    h(
      "td",
      { colspan: 3 },
      h(
        "ol",
        {},
        edges.map((edge) => {
          const stamp = g.eStamp[edge];
          const branch = g.strings[g.stBranch[stamp]];
          return h(
            "li",
            { class: `${winners.has(edge) ? "win" : g.stampVisible(stamp, ctx) ? "live" : "ghost"}` },
            branchPill(branch),
            h("b", {}, g.valText[g.vProp[g.eDst[edge]]]),
            h("span", { class: "mono" }, `${shortTime(g.stFrom[stamp])} → ${g.stTo[stamp] < 0 ? "null" : shortTime(g.stTo[stamp])}`),
            g.stStatus[stamp] === 1 && h("em", {}, "deleted"),
            winners.has(edge) && h("em", { class: "winner" }, "wins"),
          );
        }),
      ),
    ),
  );
  row.after(list);
}

function branchPill(name, onclick) {
  return h(onclick ? "button" : "span", { class: "bpill", style: { "--c": hexCss(branchColor(g, name)) }, onclick }, name);
}

function codeBlock(text) {
  const pre = h("pre", { class: "code" }, h("code", {}, text));
  const copy = h("button", { class: "copy", type: "button" }, "Copy");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(pre);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      copy.textContent = "Selected";
    }
    setTimeout(() => (copy.textContent = "Copy"), 1400);
  });
  return h("div", { class: "codewrap" }, pre, copy);
}

// ---- lens -------------------------------------------------------------------------------------

function switchView(view) {
  state.view = view;
  stage.show(view);
  document.body.dataset.view = view;
  tooltip.hidden = true;
  $("#view-toggle").textContent = view === "world" ? "Raw graph" : "Atlas";
  renderLegend();
}

$("#layout-toggle").addEventListener("click", () => {
  const mode = world.mode === "flat" ? "space" : "flat";
  if (state.view !== "world") switchView("world");
  world.setLayout(mode);
  if (state.traversal && state.arrangeResult) world.arrange(arrangement(state.traversal.result));
  if (state.panel === "changes" && state.changesView.arrange) applyChangesView();
  $("#layout-toggle").textContent = mode === "flat" ? "3D view" : "Flat view";
  if (world.focus) frameNodes(world.focus);
  else if (state.selected >= 0) world.flyTo(state.selected);
  else overview();
});

function overview() {
  if (world.mode === "flat") frameNodes(Array.from({ length: g.N }, (_, node) => node));
  else world.flyToPoint(new THREE.Vector3(0, 30, 20), 760, new THREE.Vector3(0.05, 0.72, 1));
}
$("#view-toggle").addEventListener("click", () => {
  if (state.view === "lens") switchView("world");
  else if (state.lensSubject) {
    switchView("lens");
  } else openRaw(state.selected >= 0 ? state.selected : findByLabel("rr-lys-01"));
});

function openRaw(node, { keepCamera = false, readPath = null } = {}) {
  state.lensSubject = { kind: "raw", node };
  const camera = lens.view.camera.position.clone();
  const target = lens.view.controls.target.clone();
  const options = { protectedEdges: state.protectedEdges || readPath?.kind === "attribute", includeRel: readPath?.rel ?? null };
  lens.show(rawSpec(g, node, ctx, options), { edgeChips: readPath ? "none" : state.edgeChips });
  if (keepCamera) {
    lens.view.flight = null;
    lens.view.camera.position.copy(camera);
    lens.view.controls.target.copy(target);
  }
  switchView("lens");
  if (readPath) return;
  if (state.panel !== "raw" && state.panel !== "diffs") openPanel("raw");
  else renderPanel();
}

// ---- read path ---------------------------------------------------------------------------------

function openReadPath(path, { step = 0, keepCamera = false } = {}) {
  state.readPath = { path, step: Math.min(step, path.steps.length - 1) };
  openRaw(path.node, { keepCamera, readPath: path });
  openPanel("read");
  showReadStep();
}

function refreshReadPath() {
  const { path, step } = state.readPath;
  const next = path.kind === "attribute" ? attributeReadPath(g, path.node, path.name, ctx) : relationshipReadPath(g, path.node, path.rel, path.peer, ctx);
  openReadPath(next, { step, keepCamera: true });
}

function showReadStep() {
  const { path, step } = state.readPath;
  const current = path.steps[step];
  lens.focus(new Set(current.vertices), new Set(current.edges));
  renderPanel();
}

function moveReadStep(delta) {
  const { path, step } = state.readPath;
  state.readPath.step = Math.max(0, Math.min(path.steps.length - 1, step + delta));
  showReadStep();
}

function renderReadPath() {
  if (!state.readPath) return h("p", { class: "muted" }, "Select an object, then press read beside an attribute or a relationship.");
  const { path, step } = state.readPath;
  const current = path.steps[step];
  const subject = path.kind === "attribute" ? `${g.label(path.node)} · ${path.name}` : `${g.label(path.node)} → ${g.label(path.peer)}`;
  const paramsText = Object.keys(current.params).length ? `\n\n// parameters\n${Object.entries(current.params).map(([key, value]) => `$${key} = ${JSON.stringify(value)}`).join("\n")}` : "";
  return h(
    "div",
    {},
    h("p", { class: "lede" }, "The steps that Infrahub runs in Neo4j to read ", h("b", {}, subject), ` on ${state.branch}. Each step keeps the vertices and edges it touches in front.`),
    h(
      "ol",
      { class: "steps" },
      path.steps.map((item, index) =>
        h("li", {}, h("button", { class: index === step ? "on" : "", "aria-current": index === step ? "step" : null, onclick: () => ((state.readPath.step = index), showReadStep()) }, item.title)),
      ),
    ),
    h("div", { class: "actions" }, h("button", { disabled: step === 0, onclick: () => moveReadStep(-1) }, "Previous"), h("button", { class: "primary", disabled: step === path.steps.length - 1, onclick: () => moveReadStep(1) }, "Next step")),
    h("h3", {}, `Step ${step + 1} of ${path.steps.length}`),
    h("p", {}, current.text),
    current.candidates &&
      h(
        "table",
        { class: "candidates" },
        h("thead", {}, h("tr", {}, h("th", {}, "edge"), h("th", {}, "to"), h("th", {}, "from → to"), h("th", {}, "filter"))),
        h(
          "tbody",
          {},
          current.candidates.map((row) => {
            const stamp = g.eStamp[row.edge];
            return h(
              "tr",
              {
                class: `${row.kept ? "kept" : "dropped"} ${row.winner ? "winner" : ""}`,
                onmouseenter: () => highlightLensEdge(row.edge, true),
                onmouseleave: () => highlightLensEdge(row.edge, false),
              },
              h("td", {}, branchPill(g.strings[g.stBranch[stamp]]), g.stStatus[stamp] ? h("em", {}, " deleted") : ""),
              h("td", { class: "mono" }, describe(g.eDst[row.edge] === g.nodeV[path.node] ? g.eSrc[row.edge] : g.eDst[row.edge])),
              h("td", { class: "mono small" }, `${shortTime(g.stFrom[stamp])} → ${g.stTo[stamp] < 0 ? "null" : shortTime(g.stTo[stamp])}`),
              h("td", { class: "small" }, row.winner ? h("b", {}, "LIMIT 1 keeps it") : row.kept ? "kept, ranked lower" : row.reason),
            );
          }),
        ),
      ),
    current.outcome && h("p", { class: "outcome" }, current.outcome),
    h("h3", {}, "Cypher of this step"),
    codeBlock(current.cypher + paramsText),
  );
}

function highlightLensEdge(edge, on) {
  const entry = lens.spec?.edges.find((item) => item.id === edge);
  if (entry) lens.highlight(entry, on);
}

lens.on("edge", (entry) => showEdge(entry, true));
lens.on("edgeHover", (entry) => showEdge(entry, false));

function showEdge(entry, pin) {
  const box = $("#edge-box");
  if (!box || (state.edgePinned && !pin)) return;
  if (pin) state.edgePinned = true;
  if (entry.id === undefined) {
    fill(box, h("h3", {}, entry.type));
    return;
  }
  const stamp = g.eStamp[entry.id];
  const source = describe(g.eSrc[entry.id]);
  const target = describe(g.eDst[entry.id]);
  const props = [
    ["branch", g.strings[g.stBranch[stamp]]],
    ["branch_level", g.stLevel[stamp]],
    ["from", g.usToIso(g.stFrom[stamp])],
    ["to", g.stTo[stamp] < 0 ? "null" : g.usToIso(g.stTo[stamp])],
    ["status", g.stStatus[stamp] ? "deleted" : "active"],
    ["from_user_id", g.strings[g.stFromUser[stamp]] || "—"],
    ["to_user_id", g.strings[g.stToUser[stamp]] || "—"],
  ];
  if (g.strings[g.stHierarchy[stamp]]) props.push(["hierarchy", g.strings[g.stHierarchy[stamp]]]);
  const verdict = {
    win: "Wins: this is the edge Infrahub reads in the current context.",
    "win-deleted": "Wins, but its status is deleted: the link does not exist in this context.",
    live: "Visible in this context, but a higher branch_level or a later edge wins.",
    ghost: "Out of this context: another branch, or outside its time range.",
  }[entry.state];
  fill(box, 
    h("h3", {}, `${source} `, h("span", { class: "etype" }, `-[:${entry.type}]->`), ` ${target}`),
    h("p", { class: `verdict state-${entry.state}` }, verdict),
    h("dl", { class: "facts" }, props.map(([key, value]) => [h("dt", {}, key), h("dd", { class: "mono" }, String(value))])),
    pin && h("button", { class: "mini", onclick: () => (state.edgePinned = false) }, "Unpin"),
  );
}

function describe(vertex) {
  const type = VT_NAMES[g.vType[vertex]];
  if (type === "Node") return `(:${g.nodeKind[g.vProp[vertex]]} ${g.label(g.vProp[vertex])})`;
  if (type === "Attribute" || type === "Relationship") return `(:${type} ${g.vName[vertex]})`;
  if (type === "AttributeValue") return `(:AttributeValue "${g.valText[g.vProp[vertex]].slice(0, 30)}")`;
  if (type === "Boolean") return `(:Boolean ${g.vProp[vertex] ? "true" : "false"})`;
  return `(:${type})`;
}

function showLensVertex(vertex) {
  const box = $("#edge-box");
  if (!box) return;
  const edges = state.lensLastSpec?.edges ?? [];
  fill(box, h("h3", {}, `${vertex.type}: ${vertex.full ?? vertex.title}`), h("p", { class: "muted" }, vertex.sub));
  if (vertex.type === "AttributeValue") {
    let users = 0;
    g.forIn(vertex.vertex, (edge) => g.eType[edge] === E.HAS_VALUE && users++);
    box.append(h("p", {}, `${users.toLocaleString("en-US")} HAS_VALUE edges in the whole database point to this one vertex: values are shared.`));
  }
  if (vertex.type === "Boolean") {
    let users = 0;
    g.forIn(vertex.vertex, () => users++);
    box.append(h("p", {}, `${users.toLocaleString("en-US")} edges point to this vertex: one Boolean vertex per value for the whole graph.`));
  }
  void edges;
}

function showDiffVertex(vertex) {
  const box = $("#edge-box") ?? $("#diff-box");
  if (!box) return;
  const data = vertex.data;
  fill(box, 
    h("h3", {}, data.t),
    h(
      "dl",
      { class: "facts" },
      Object.entries(data)
        .filter(([key]) => key !== "t")
        .map(([key, value]) => [h("dt", {}, key), h("dd", { class: "mono" }, value === null ? "null" : String(value))]),
    ),
  );
  const uuid = /^data\/([0-9a-f-]{36})/.exec(data.path_identifier ?? "")?.[1];
  if (uuid && g.uuidToNode.has(uuid)) {
    box.append(h("button", { class: "mini", onclick: () => select(g.uuidToNode.get(uuid), { fly: false }) }, `Inspect ${g.label(g.uuidToNode.get(uuid))}`));
  }
}

// ---- panels ------------------------------------------------------------------------------------

const PANELS = {
  atlas: { title: "Atlas", render: renderAtlas },
  raw: { title: "Raw graph", render: renderRaw },
  read: { title: "Read path", render: renderReadPath },
  branches: { title: "Branches", render: renderBranches },
  changes: { title: "Changes", render: renderChanges },
  diffs: { title: "Diffs", render: renderDiffs },
  traversal: { title: "Traversal", render: renderTraversal },
  checks: { title: "Proposed changes", render: renderChecks },
  schema: { title: "Schema", render: renderSchema },
  load: { title: "Load", render: renderLoad },
  scenario: { title: "Scenario", render: () => scenarioPanel(h, { g, setContext, select, findByLabel, runPreset, openDiffForBranch, branchPill, shortTime, showChanges, showMerge, readField }) },
};

for (const button of document.querySelectorAll(".rail button[data-panel]")) {
  button.addEventListener("click", () => openPanel(button.dataset.panel, { toggle: true }));
}
$("#panel-close").addEventListener("click", () => closePanel());

function openPanel(name, { toggle = false } = {}) {
  if (toggle && state.panel === name && !$("#panel").hidden) {
    closePanel();
    return;
  }
  if (state.panel === "changes" && name !== "changes") clearChangesView();
  state.panel = name;
  $("#panel").hidden = false;
  if (name === "changes") applyChangesView();
  for (const button of document.querySelectorAll(".rail button[data-panel]")) button.setAttribute("aria-current", button.dataset.panel === name ? "true" : "false");
  if (name === "raw" && state.view !== "lens") {
    if (state.lensSubject) switchView("lens");
    else {
      openRaw(state.selected >= 0 ? state.selected : findByLabel("rr-lys-01"));
      return;
    }
  }
  if (!["raw", "diffs", "read"].includes(name) && state.view === "lens") switchView("world");
  renderPanel();
}

function closePanel() {
  $("#panel").hidden = true;
  for (const button of document.querySelectorAll(".rail button[data-panel]")) button.setAttribute("aria-current", "false");
}

function renderPanel({ soft = false, force = false } = {}) {
  const panel = PANELS[state.panel];
  if (!panel || $("#panel").hidden) return;
  if (soft && !force && ["traversal", "scenario", "atlas"].includes(state.panel)) return;
  const body = $("#panel-body");
  const scroll = body.scrollTop;
  $("#panel-title").textContent = panel.title;
  body.replaceChildren(panel.render());
  if (soft) body.scrollTop = scroll;
}

function findByLabel(label) {
  let fallback = -1;
  for (let node = 0; node < g.N; node++) {
    if (g.label(node) !== label) continue;
    if (snap.exists[node]) return node;
    fallback = node;
  }
  return fallback;
}

function legendRow(hex, text) {
  return h("li", {}, h("i", { style: { background: hexCss(hex) } }), text);
}

// Several swatches for one line of the legend, such as the three criticality levels.
function legendSwatches(hexes, text) {
  return h("li", {}, h("span", { class: "swatches" }, hexes.map((hex) => h("i", { style: { background: hexCss(hex) } }))), text);
}

function legendLine(hex, text) {
  return h("li", {}, h("i", { class: "line", style: { background: hexCss(hex) } }), text);
}

const DIFF_ACTION_COLORS = { added: 0x86b894, updated: 0xd8b45e, removed: 0xd47466, unchanged: 0x8f97a8 };
const EDGE_STATES = [
  ["win", "Read by Infrahub"],
  ["live", "Visible, overridden"],
  ["ghost", "Other branch or time"],
  ["win-deleted", "Read, status deleted"],
];

function renderLegend() {
  const body = [];
  const section = (title, rows) => body.push(h("h4", {}, title), h("ul", { class: "legend" }, rows));
  if (state.view === "lens" && state.lensSubject?.kind === "diff") {
    section("Diff vertices", ["DiffRoot", "DiffNode", "DiffAttribute", "DiffRelationship", "DiffRelationshipElement", "DiffProperty", "DiffConflict"].map((type) => legendRow(VERTEX_COLORS[type], type.replace("Diff", "Diff "))));
  } else if (state.view === "lens") {
    section("Vertices", ["Root", "Node", "Attribute", "AttributeValue", "Relationship", "Boolean"].map((type) => legendRow(VERTEX_COLORS[type], type)));
    section("Edges", EDGE_STATES.map(([key, text]) => h("li", {}, h("i", { class: `line state-${key}` }), text)));
    section(
      "Edge colour",
      [...new Set(["main", "-global-", state.branch])].map((name) => legendLine(branchColor(g, name), name)),
    );
  } else {
    section("Objects", [
      legendRow(ROLE_COLORS.core, "P router"),
      legendRow(ROLE_COLORS.pe, "PE router"),
      legendRow(ROLE_COLORS.rr, "Route reflector"),
      legendRow(ROLE_COLORS.firewall, "Firewall"),
      legendRow(0x7fb0d6, "Demo device"),
      legendSwatches([STATUS_COLORS.maintenance, STATUS_COLORS.down], "Maintenance, down"),
      legendSwatches([CRITICALITY_COLORS.low, CRITICALITY_COLORS.high, CRITICALITY_COLORS.critical], "Service: low to critical"),
      legendRow(0x7c95d9, "PCI-DSS service"),
      legendRow(0xa892cf, "BGP session"),
      legendRow(0x7aaec4, "Interco"),
      legendRow(0xd2b46e, "Demo site"),
      legendRow(0x8f97a8, "Other: its namespace"),
    ]);
    section("Links", [legendLine(0xa892cf, "BGP peer"), legendLine(0x7aaec4, "Physical link"), legendLine(0x86b894, "Service on device"), legendLine(0x4a5263, "Other relationship")]);
    const rings = [legendRow(0xe8ebf2, "Selected")];
    if (!ctx.isDefault && world.halos.has("branch")) rings.push(legendRow(branchColor(g, state.branch), `Written on ${state.branch}`));
    if (world.halos.has("changes")) {
      rings.push(
        legendSwatches([CHANGE_COLORS.added, CHANGE_COLORS.updated, CHANGE_COLORS.removed], "Added, updated, removed"),
        legendRow(CHANGE_COLORS.conflict, "Conflict with main"),
        legendLine(CHANGE_COLORS.added, "Link added"),
        h("li", {}, h("i", { class: "line state-win-deleted" }), "Link removed"),
      );
    }
    if (world.halos.has("diff")) rings.push(legendSwatches([DIFF_ACTION_COLORS.added, DIFF_ACTION_COLORS.updated, DIFF_ACTION_COLORS.removed], "Diff: added, updated, removed"));
    if (state.traversal) rings.push(legendRow(0xe39b7f, "Traversal result"), legendLine(0xf0a283, "Traversal path"));
    section("Rings", rings);
  }
  $("#legend-body").replaceChildren(...body);
}

function renderAtlas() {
  const byNamespace = new Map();
  for (let node = 0; node < g.N; node++) {
    if (!snap.exists[node]) continue;
    byNamespace.set(g.nodeNamespace[node], (byNamespace.get(g.nodeNamespace[node]) ?? 0) + 1);
  }
  const labels = g.meta.counts.labels;
  const vertexRows = Object.entries(labels)
    .filter(([key]) => !key.startsWith("Node,") && !key.includes("Telemetry"))
    .slice(0, 10);
  const nodeTotal = Object.entries(labels)
    .filter(([key]) => key.startsWith("Node,") || key === "Node")
    .reduce((sum, [, count]) => sum + count, 0);
  const groupPlace = (group, title) =>
    world.groups.has(group) && [
      title,
      () => {
        const entry = world.groups.get(group);
        world.flyToPoint(entry.center, entry.size * 0.9, new THREE.Vector3(0.2, 0.5, 1));
      },
    ];
  const objectPlace = (label) => {
    const node = findByLabel(label);
    return node >= 0 && [label, () => select(node)];
  };
  const places = [
    ["Whole graph", overview],
    groupPlace("data", "Your data"),
    groupPlace("schema", "Schema"),
    groupPlace("core", "Core objects"),
    objectPlace("rr-lys-01"),
    objectPlace("fw-par-01"),
    objectPlace("svc-pe-par-01-1"),
  ].filter(Boolean);
  return h(
    "div",
    {},
    h(
      "p",
      { class: "lede" },
      "Every sphere is one Infrahub object: one ",
      h("code", {}, "Node"),
      " vertex of the Neo4j graph. Lines are relationships. Your data sits in the middle; the schema and the core objects, which live in the same graph, sit beside it.",
    ),
    h("div", { class: "pills" }, places.map(([text, action]) => h("button", { class: "pill", onclick: action }, text))),
    h("h3", {}, "In the database"),
    h(
      "table",
      { class: "numbers" },
      h(
        "tbody",
        {},
        h("tr", {}, h("th", {}, "Node (objects)"), h("td", {}, nodeTotal.toLocaleString("en-US"))),
        vertexRows.map(([key, count]) => h("tr", {}, h("th", {}, key.replace(",AttributeValueIndexed", "")), h("td", {}, count.toLocaleString("en-US")))),
        Object.entries(g.meta.counts.edges)
          .slice(0, 6)
          .map(([key, count]) => h("tr", { class: "edge-row" }, h("th", {}, `[:${key}]`), h("td", {}, count.toLocaleString("en-US")))),
      ),
    ),
    h("h3", {}, `Objects on ${state.branch}, by namespace`),
    h(
      "div",
      { class: "bars" },
      [...byNamespace.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([namespace, count]) =>
          h("div", { class: "barrow" }, h("span", {}, namespace), h("i", { style: { width: `${Math.max(2, (count / g.N) * 100 * 1.4)}%` } }), h("b", {}, count.toLocaleString("en-US"))),
        ),
    ),
    h("p", { class: "muted small" }, "Status, role and criticality colours are read at the selected branch and time. Drag the timeline to travel in time; pick a branch to read it."),
  );
}

function renderRaw() {
  const subject = state.lensSubject;
  const node = subject?.kind === "raw" ? subject.node : null;
  return h(
    "div",
    {},
    node !== null
      ? h("p", { class: "lede" }, "The raw vertices of ", h("b", {}, g.label(node)), ` as Infrahub stores them in Neo4j, read on ${state.branch}. Click a vertex; click an edge chip to pin its properties.`)
      : h("p", { class: "lede" }, "Select an object in the atlas, then open its raw graph."),
    h("div", { id: "edge-box", class: "edge-box" }, h("p", { class: "muted" }, "Hover an edge chip to read its branch, from, to and status.")),
    h("h3", {}, "Read through another branch"),
    h("div", { class: "pills" }, g.branches.map((branch) => branchPill(branch.name, () => setContext(branch.name, state.at)))),
    h("h3", {}, "Options"),
    toggle("IS_PROTECTED edges to the Boolean vertices", state.protectedEdges, (on) => {
      state.protectedEdges = on;
      if (node !== null) openRaw(node, { keepCamera: true });
    }),
    h("label", { for: "chip-mode" }, "Edge chips"),
    h(
      "select",
      {
        id: "chip-mode",
        class: "select",
        onchange: (event) => {
          state.edgeChips = event.target.value;
          if (node !== null) openRaw(node, { keepCamera: true });
        },
      },
      [
        ["smart", "Only versioning edges"],
        ["all", "Every edge"],
        ["none", "None"],
      ].map(([value, text]) => h("option", { value, selected: state.edgeChips === value }, text)),
    ),
    h("p", { class: "muted small" }, "Hover any line to read its edge; click to pin it."),
    lens.spec?.notes?.length > 0 && h("p", { class: "warn" }, lens.spec.notes.join(" · ")),
    h("h3", {}, "How Infrahub picks the edge"),
    h(
      "ol",
      { class: "rules" },
      h("li", {}, "Keep edges of main and -global- valid at the read time, frozen at branched_from on a branch."),
      h("li", {}, "Keep edges of the selected branch valid at the read time."),
      h("li", {}, "Among competing edges: highest branch_level, then latest from, then active before deleted."),
    ),
    node !== null && h("h3", {}, "Same query in Cypher"),
    node !== null &&
      codeBlock(
        `MATCH (n:Node {uuid: "${g.nodeUuid[node]}"})-[r]-(x)\nRETURN type(r), labels(x), r.branch, r.branch_level,\n       r.from, r.to, r.status`,
      ),
  );
}

function toggle(text, on, onChange) {
  const id = `t-${text.replace(/\W+/g, "-").toLowerCase()}`;
  return h(
    "label",
    { class: "toggle", for: id },
    h("input", { type: "checkbox", id, checked: on, onchange: (event) => onChange(event.target.checked) }),
    h("span", {}, text),
  );
}

function renderBranches() {
  const counts = new Map();
  for (let edge = 0; edge < g.M; edge++) {
    const name = g.strings[g.stBranch[g.eStamp[edge]]];
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const current = g.branchByName.get(state.branch);
  const map = ctx.isDefault ? null : touched(state.branch);
  return h(
    "div",
    {},
    h("p", { class: "lede" }, "A branch is a filter, not a copy: its edges carry its name. Pick one to read the graph through it."),
    h(
      "div",
      { class: "branch-list" },
      g.branches.map((branch) =>
        h(
          "button",
          { class: `branch-card ${branch.name === state.branch ? "on" : ""}`, style: { "--c": hexCss(branchColor(g, branch.name)) }, onclick: () => setContext(branch.name, g.endUs) },
          h("b", {}, branch.name),
          h("span", { class: `status s-${(branch.status ?? "").toLowerCase()}` }, branch.status),
          h("small", {}, `${(counts.get(branch.name) ?? 0).toLocaleString("en-US")} edges`),
        ),
      ),
    ),
    h("h3", {}, `${current.name}`),
    h(
      "dl",
      { class: "facts" },
      [
        ["status", current.status],
        ["created_at", current.created_at],
        ["branched_from", current.branched_from],
        ["merge_started_at", current.merge_started_at ?? "—"],
        ["hierarchy_level", current.hierarchy_level],
        ["is_isolated", String(current.is_isolated)],
        ["sync_with_git", String(current.sync_with_git)],
        ["origin_branch", current.origin_branch ?? "—"],
        ["uuid", current.uuid],
      ].map(([key, value]) => [h("dt", {}, key), h("dd", { class: "mono" }, String(value))]),
    ),
    current.branchedFromUs - current.createdUs > 1e6 && h("p", { class: "note" }, `Rebased: branched_from moved ${Math.round((current.branchedFromUs - current.createdUs) / 1e6)} s after the creation. A rebase moves this timestamp; it replays nothing.`),
    map &&
      h(
        "div",
        {},
        h("h3", {}, `${map.size} objects written on ${current.name}`),
        h(
          "div",
          { class: "pills" },
          [...map.entries()]
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, 80)
            .map(([node, edges]) => h("button", { class: "pill", onclick: () => select(node) }, g.label(node), h("small", {}, ` ${edges.length}`))),
          map.size > 80 && h("span", { class: "muted" }, `+${map.size - 80}`),
        ),
        h("button", { class: "mini", onclick: () => world.setFocus(new Set(map.keys())) }, "Dim everything else"),
        h("button", { class: "mini", onclick: () => world.setFocus(null) }, "Show everything"),
      ),
    h("h3", {}, "Cypher"),
    codeBlock(`MATCH ()-[r]->()\nWHERE r.branch = "${current.name}"\nRETURN type(r), r.status, count(*)`),
  );
}

// ---- diffs --------------------------------------------------------------------------------------

function diffRoots() {
  const roots = [];
  g.diffData.vertices.forEach((vertex, index) => vertex.t === "DiffRoot" && roots.push({ ...vertex, index }));
  return roots.sort((a, b) => (a.from_time ?? "").localeCompare(b.from_time ?? ""));
}

function diffChildren(index) {
  return g.diffData.edges.filter(([type, a]) => a === index && type === "DIFF_HAS_NODE").map(([, , b]) => b);
}

function renderDiffs() {
  const roots = diffRoots();
  const selected = state.diffRoot !== null ? g.diffData.vertices[state.diffRoot] : null;
  const nodes = state.diffRoot !== null ? diffChildren(state.diffRoot).map((index) => g.diffData.vertices[index]) : [];
  return h(
    "div",
    {},
    h("p", { class: "lede" }, "Diffs are not computed on the fly: a flow stores them in the graph as DiffRoot, DiffNode, DiffAttribute, DiffProperty and DiffConflict vertices. These are the stored ones."),
    h(
      "div",
      { class: "diff-list" },
      roots.map((root) =>
        h(
          "button",
          { class: `diff-card ${root.index === state.diffRoot ? "on" : ""}`, style: { "--c": hexCss(branchColor(g, root.diff_branch)) }, onclick: () => openDiff(root.index) },
          h("b", {}, root.diff_branch, root.diff_branch === root.base_branch ? h("small", {}, " (main over a time range)") : ""),
          h("small", { class: "mono" }, `${(root.from_time ?? "").slice(5, 19).replace("T", " ")} → ${(root.to_time ?? "").slice(5, 19).replace("T", " ")}`),
          h(
            "span",
            { class: "nums" },
            root.num_added !== undefined && h("i", { class: "add" }, `+${root.num_added}`),
            root.num_updated !== undefined && h("i", { class: "upd" }, `~${root.num_updated}`),
            root.num_removed !== undefined && h("i", { class: "del" }, `−${root.num_removed}`),
            root.num_conflicts ? h("i", { class: "conf" }, `${root.num_conflicts} conflict`) : "",
            root.tracking_id && h("i", { class: "muted" }, root.tracking_id),
          ),
        ),
      ),
    ),
    selected &&
      h(
        "div",
        {},
        h("div", { id: "edge-box", class: "edge-box" }, h("p", { class: "muted" }, "Click a vertex of the diff tree to read its properties.")),
        h("h3", {}, `${nodes.length} DiffNode vertices`),
        h(
          "div",
          { class: "pills" },
          nodes.slice(0, 120).map((node) => {
            const target = g.uuidToNode.get(node.uuid);
            return h("button", { class: `pill act-${node.action}`, onclick: () => target !== undefined && select(target, { fly: false }) }, node.label || node.kind, h("small", {}, ` ${node.action}`));
          }),
        ),
        h("button", { class: "mini", onclick: () => switchView("world") }, "See the changed objects in the atlas"),
        h("h3", {}, "Cypher"),
        codeBlock(`MATCH (r:DiffRoot {uuid: "${selected.uuid}"})-[:DIFF_HAS_NODE]->(n:DiffNode)\n      -[:DIFF_HAS_ATTRIBUTE]->(a:DiffAttribute)-[:DIFF_HAS_PROPERTY]->(p)\nRETURN n.label, a.name, p.previous_value, p.new_value`),
      ),
  );
}

function openDiff(index) {
  state.diffRoot = index;
  state.lensSubject = { kind: "diff", root: index };
  lens.show(diffSpec(g, index), { edgeChips: false });
  const colors = DIFF_ACTION_COLORS;
  const entries = diffChildren(index)
    .map((child) => g.diffData.vertices[child])
    .map((node) => ({ node: g.uuidToNode.get(node.uuid), hex: colors[node.action] ?? 0xffffff, size: 1.3 }))
    .filter((entry) => entry.node !== undefined);
  world.setHalos("diff", entries);
  world.setLabels("diff", entries.length <= 30 ? entries.map((entry) => entry.node) : []);
  switchView("lens");
  if (state.panel !== "diffs") openPanel("diffs");
  else renderPanel();
}

function openDiffForBranch(name) {
  const root = diffRoots().filter((item) => item.diff_branch === name).pop();
  if (root) openDiff(root.index);
  else openPanel("diffs");
}

// ---- traversal ----------------------------------------------------------------------------------

const traversalForm = {
  mode: "dependencies",
  source: null,
  target: null,
  targetKinds: ["NetAppService"],
  maxDepth: 5,
  maxResults: 50,
  maxPaths: 500,
  shortestOnly: true,
  includeIpam: false,
  relationshipFilter: "",
  includeKinds: [],
  excludeKinds: [],
};

function startTraversalFrom(node) {
  traversalForm.source = node;
  openPanel("traversal");
}

// Distinct write times of a branch, to land between two of its changes.
function branchWrites(name) {
  const branch = g.branchByName.get(name);
  const times = new Set();
  for (let stamp = 0; stamp < g.stFrom.length; stamp++) if (g.stBranch[stamp] === branch?.sIndex) times.add(g.stFrom[stamp]);
  return [...times].sort((a, b) => a - b);
}

function firstOfKind(kind, pattern = null) {
  for (let node = 0; node < g.N; node++) {
    if (g.nodeKind[node] === kind && snap.exists[node] && (!pattern || pattern.test(g.label(node)))) return node;
  }
  return -1;
}

const PRESETS = {
  rr: { title: "Services behind rr-lys-01", run: () => ({ branch: "main", form: { mode: "dependencies", source: findByLabel("rr-lys-01"), targetKinds: ["NetAppService"], maxDepth: 5, shortestOnly: true } }) },
  "rr-maint": { title: "Same, on maint-rr-lys-01 before the merge", run: () => ({ branch: "maint-rr-lys-01", at: (g.branchByName.get("maint-rr-lys-01")?.mergeUs ?? g.endUs) - 1e6, form: { mode: "dependencies", source: findByLabel("rr-lys-01"), targetKinds: ["NetAppService"], maxDepth: 5, shortestOnly: true } }) },
  path: { title: "pe-par-01 → pe-lys-01", run: () => ({ branch: "main", form: { mode: "path", source: findByLabel("pe-par-01"), target: findByLabel("pe-lys-01"), maxDepth: 6, maxPaths: 10, shortestOnly: true } }) },
  "path-peer": { title: "Same, BGP relationships only", run: () => ({ branch: "main", form: { mode: "path", source: findByLabel("pe-par-01"), target: findByLabel("pe-lys-01"), maxDepth: 8, maxPaths: 20, shortestOnly: false, relationshipFilter: "net_bgp_session__peer, net_device__bgp_session" } }) },
  "path-physical": { title: "Same, physical links only", run: () => ({ branch: "main", form: { mode: "path", source: findByLabel("pe-par-01"), target: findByLabel("pe-lys-01"), maxDepth: 12, maxPaths: 10, shortestOnly: true, excludeKinds: ["NetBgpSession"] } }) },
  "pci-fail": {
    title: "PCI rule, before the fix",
    run: () => {
      const writes = branchWrites("pci-onboarding");
      return { branch: "pci-onboarding", at: writes.length > 1 ? (writes[0] + writes[writes.length - 1]) / 2 : g.endUs, form: { mode: "path", source: findByLabel("svc-pe-par-01-1"), target: findByLabel("pe-par-01"), maxDepth: 5, maxPaths: 100, shortestOnly: false } };
    },
  },
  "pci-fix": { title: "PCI rule, after the fix", run: () => ({ branch: "pci-onboarding", form: { mode: "path", source: findByLabel("svc-pe-par-01-1"), target: findByLabel("pe-par-01"), maxDepth: 5, maxPaths: 100, shortestOnly: false } }) },
  demo: {
    title: "Demo device: circuits and BGP",
    run: () => ({ branch: "main", form: { mode: "dependencies", source: firstOfKind("InfraDevice", /edge1$/), targetKinds: ["InfraCircuit", "InfraBGPSession", "OrganizationProvider"], maxDepth: 4, shortestOnly: true } }),
  },
  "demo-path": {
    title: "Demo: two edge routers",
    run: () => {
      const devices = [];
      for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === "InfraDevice" && snap.exists[node] && /edge1$/.test(g.label(node))) devices.push(node);
      return { branch: "main", form: { mode: "path", source: devices[0] ?? -1, target: devices[1] ?? -1, maxDepth: 6, maxPaths: 10, shortestOnly: true, excludeKinds: ["LocationSite"] } };
    },
  },
};

function runPreset(name) {
  const preset = PRESETS[name].run();
  if (preset.branch !== state.branch || (preset.at ?? g.endUs) !== state.at) setContext(preset.branch, preset.at ?? g.endUs);
  Object.assign(traversalForm, { relationshipFilter: "", includeKinds: [], excludeKinds: [] }, preset.form);
  openPanel("traversal");
  runTraversal();
}

function kindOptions() {
  const counts = new Map();
  const excluded = traversalForm.includeIpam ? ALWAYS_EXCLUDED : DEFAULT_EXCLUDED;
  for (let node = 0; node < g.N; node++) {
    if (!snap.exists[node] || excluded.includes(g.nodeNamespace[node])) continue;
    counts.set(g.nodeKind[node], (counts.get(g.nodeKind[node]) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function objectPicker(id, value, onPick) {
  const input = h("input", { id, type: "search", value: value >= 0 && value !== null ? g.label(value) : "", placeholder: "Type a name…", autocomplete: "off", list: `${id}-list` });
  const list = h("datalist", { id: `${id}-list` });
  input.addEventListener("input", () => {
    const query = input.value.toLowerCase();
    list.replaceChildren(...searchObjects(query, 12).map((node) => h("option", { value: g.label(node) })));
    const exact = searchObjects(query, 50).find((node) => g.label(node).toLowerCase() === query);
    if (exact !== undefined) onPick(exact);
  });
  return [input, list];
}

function kindChecks(prefix, selected, onChange) {
  return h(
    "div",
    { class: "checks" },
    kindOptions().map(([kind, count]) =>
      h(
        "label",
        { class: "check", for: `${prefix}-${kind}` },
        h("input", {
          type: "checkbox",
          id: `${prefix}-${kind}`,
          checked: selected.includes(kind),
          onchange: (event) => onChange(event.target.checked ? [...selected.filter((item) => item !== kind), kind] : selected.filter((item) => item !== kind)),
        }),
        kind,
        h("small", {}, ` ${count}`),
      ),
    ),
  );
}

function renderTraversal() {
  const f = traversalForm;
  if (f.source === null) f.source = findByLabel("rr-lys-01");
  const result = state.traversal?.result;
  const form = h(
    "form",
    {
      class: "form",
      onsubmit: (event) => {
        event.preventDefault();
        runTraversal();
      },
    },
    h(
      "div",
      { class: "seg" },
      ["dependencies", "path"].map((mode) =>
        h("button", { type: "button", "aria-pressed": f.mode === mode ? "true" : "false", onclick: () => ((f.mode = mode), renderPanel()) }, mode === "dependencies" ? "Dependencies" : "Path"),
      ),
    ),
    h("label", { for: "tv-source" }, "Source object"),
    objectPicker("tv-source", f.source, (node) => (f.source = node)),
    f.mode === "path" && h("label", { for: "tv-target" }, "Destination object"),
    f.mode === "path" && objectPicker("tv-target", f.target, (node) => (f.target = node)),
    f.mode === "dependencies" && h("label", {}, `Target kinds (${f.targetKinds.length} selected)`),
    f.mode === "dependencies" && kindChecks("k", f.targetKinds, (list) => (f.targetKinds = list)),
    h(
      "div",
      { class: "row" },
      numberField("tv-depth", "Max depth", f.maxDepth, 1, 30, (value) => (f.maxDepth = value)),
      f.mode === "dependencies" && numberField("tv-results", "Max results", f.maxResults, 1, 200, (value) => (f.maxResults = value)),
      numberField("tv-paths", "Max paths", f.mode === "path" ? Math.min(f.maxPaths, 100) : f.maxPaths, 1, f.mode === "path" ? 100 : 5000, (value) => (f.maxPaths = value)),
    ),
    toggle("Shortest paths only", f.shortestOnly, (on) => (f.shortestOnly = on)),
    toggle("Include the Ipam namespace", f.includeIpam, (on) => ((f.includeIpam = on), renderPanel())),
    f.mode === "path" && h("label", { for: "tv-filter" }, "Relationship filter (identifiers, comma separated)"),
    f.mode === "path" && h("input", { id: "tv-filter", value: f.relationshipFilter, placeholder: "net_bgp_session__peer, net_device__bgp_session", oninput: (event) => (f.relationshipFilter = event.target.value) }),
    f.mode === "path" && h("details", { open: f.includeKinds.length > 0 }, h("summary", {}, `Kinds to include on the hops (${f.includeKinds.length})`), kindChecks("ki", f.includeKinds, (list) => (f.includeKinds = list))),
    f.mode === "path" && h("details", { open: f.excludeKinds.length > 0 }, h("summary", {}, `Kinds to exclude from the hops (${f.excludeKinds.length})`), kindChecks("ke", f.excludeKinds, (list) => (f.excludeKinds = list))),
    h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, `Run on ${state.branch}`), result && h("button", { type: "button", onclick: clearTraversal }, "Clear")),
  );
  return h(
    "div",
    {},
    h("p", { class: "lede" }, "The Graph Traversal of Infrahub, replayed on the live objects of the selected branch and time. ", h("span", { class: "muted" }, `Always excluded: ${ALWAYS_EXCLUDED.join(", ")}.`)),
    h("div", { class: "pills" }, Object.entries(PRESETS).map(([name, preset]) => h("button", { class: "pill", onclick: () => runPreset(name) }, preset.title))),
    form,
    result && renderTraversalResult(result),
  );
}

function numberField(id, text, value, min, max, onChange) {
  return h(
    "div",
    { class: "field" },
    h("label", { for: id }, text),
    h("input", { id, type: "number", min, max, value, oninput: (event) => onChange(Math.max(min, Math.min(max, Number(event.target.value) || min))) }),
  );
}

function allPaths(result) {
  return result.results.flatMap((item) => item.paths);
}

function renderTraversalResult(result) {
  const certified = new Set();
  for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === "NetDevice" && g.text(node, "pci_certified", ctx)?.toLowerCase() === "true") certified.add(node);
  const pciCheck = result.mode === "path" && g.nodeKind[result.source] === "NetAppService";
  const emphasis = state.traversal.emphasis ?? -1;
  const list = allPaths(result);
  return h(
    "div",
    { class: "result" },
    h(
      "div",
      { class: "kpis" },
      h("div", {}, h("b", {}, result.count), h("span", {}, result.mode === "path" ? "paths" : "objects")),
      h("div", {}, h("b", {}, result.work.toLocaleString("en-US")), h("span", {}, "edges explored")),
      h("div", {}, h("b", {}, `${result.ms.toFixed(1)} ms`), h("span", {}, "in this browser")),
    ),
    result.truncatedAtDepth && h("p", { class: "warn" }, `Search cut short at depth ${result.truncatedAtDepth}: a missing path could be the bypass.`),
    result.count === 0 && h("p", { class: "muted" }, "No result within this depth."),
    list.length > 0 && h("p", { class: "muted small" }, "Click a result to isolate its path in 3D. Press read on a hop to see how Infrahub reads that link."),
    list.length > 0 &&
      toggle("Show only the result", state.onlyResult || state.arrangeResult, (on) => {
        state.onlyResult = on;
        if (!on) state.arrangeResult = false;
        redrawTraversal();
      }),
    list.length > 0 &&
      toggle("Arrange the result by depth", state.arrangeResult, (on) => {
        state.arrangeResult = on;
        redrawTraversal();
      }),
    emphasis >= 0 && h("button", { class: "mini", onclick: () => emphasizePath(-1) }, "Show every path again"),
    h(
      "ol",
      { class: "paths" },
      list.slice(0, 200).map((path, index) =>
        h(
          "li",
          { class: index === emphasis ? "on" : "", tabindex: 0, onclick: (event) => !event.target.closest("button") && emphasizePath(index), onkeydown: (event) => event.key === "Enter" && emphasizePath(index) },
          h("span", { class: "depth" }, `#${index + 1} · depth ${path.length - 1} · ${g.label(path[path.length - 1].node)}`),
          pciCheck && h("span", { class: path.some((hop) => certified.has(hop.node)) ? "ok" : "bad" }, path.some((hop) => certified.has(hop.node)) ? "crosses a certified firewall" : "no certified firewall"),
          h(
            "div",
            { class: "hops" },
            path.map((hop, hopIndex) => [
              hopIndex > 0 &&
                h(
                  "span",
                  { class: "via" },
                  g.relationshipName(g.nodeKind[path[hopIndex - 1].node], g.vName[hop.rel], g.nodeKind[hop.node]),
                  index === emphasis && h("button", { class: "mini", title: "How Infrahub reads this link", onclick: () => openReadPath(relationshipReadPath(g, path[hopIndex - 1].node, hop.rel, hop.node, ctx)) }, "read"),
                ),
              h("button", { class: "hop", title: g.nodeKind[hop.node], onclick: () => select(hop.node, { fly: false }) }, g.label(hop.node)),
            ]),
          ),
        ),
      ),
    ),
  );
}

function runTraversal() {
  const f = traversalForm;
  if (f.source === null || f.source < 0) return;
  const excluded = f.includeIpam ? ALWAYS_EXCLUDED : DEFAULT_EXCLUDED;
  const filter = f.mode === "path" && f.relationshipFilter.trim() ? f.relationshipFilter.split(",").map((item) => item.trim()).filter(Boolean) : null;
  const { adjacency } = buildAdjacency(g, snap, { excludedNamespaces: excluded, relationshipFilter: filter });
  const result =
    f.mode === "dependencies"
      ? dependencies(g, adjacency, f.source, { targetKinds: f.targetKinds, maxDepth: f.maxDepth, maxResults: f.maxResults, maxPaths: f.maxPaths, shortestOnly: f.shortestOnly })
      : f.target === null || f.target < 0
        ? null
        : paths(g, adjacency, f.source, f.target, { maxDepth: f.maxDepth, maxPaths: Math.min(f.maxPaths, 100), shortestOnly: f.shortestOnly, includeKinds: f.includeKinds, excludeKinds: f.excludeKinds });
  if (!result) return;
  state.traversal = { result, form: { ...f, targetKinds: [...f.targetKinds], includeKinds: [...f.includeKinds], excludeKinds: [...f.excludeKinds] }, emphasis: -1 };
  showTraversal(result);
  renderPanel();
}

function rerunTraversal() {
  const saved = state.traversal;
  if (!saved) return;
  Object.assign(traversalForm, saved.form);
  runTraversal();
}

function frameNodes(nodes, minimum = 40) {
  const box = new THREE.Box3();
  for (const node of nodes) if (world.shown(node)) box.expandByPoint(world.position(node));
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  let distance = size.length() * 1.1;
  // A flat or arranged result is a wide, thin shape: fit its width and its height, not its diagonal.
  if (world.mode === "flat" || world.placed) {
    const camera = world.view.camera;
    const vertical = THREE.MathUtils.degToRad(camera.fov) / 2;
    const horizontal = Math.atan(Math.tan(vertical) * camera.aspect);
    const height = world.mode === "flat" ? size.z : size.y;
    distance = Math.max(height / 2 / Math.tan(vertical), size.x / 2 / Math.tan(horizontal)) * 1.15 + 20;
  }
  world.flyToPoint(box.getCenter(new THREE.Vector3()), Math.max(distance, minimum), new THREE.Vector3(0.25, 0.55, 1));
}

function showTraversal(result) {
  if (state.view !== "world") switchView("world");
  const list = allPaths(result);
  const focus = new Set([result.source]);
  for (const path of list) for (const hop of path) focus.add(hop.node);
  const targets = [...new Set(result.results.map((item) => item.node))];
  world.arrange(state.arrangeResult ? arrangement(result) : null);
  world.setFocus(focus, { hide: state.onlyResult || state.arrangeResult });
  world.showPaths(list);
  // Arranged layers leave room for a label on every hop; the layout in place does not.
  world.setLabels("traversal", state.arrangeResult ? [...focus].slice(0, 120) : [result.source, ...targets].slice(0, 40), "tag obj trav");
  world.setHalos("traversal", [{ node: result.source, hex: 0xe8ebf2, size: 1.6 }, ...targets.map((node) => ({ node, hex: 0xe39b7f, size: 1.3 }))]);
  frameNodes(focus);
  renderLegend();
}

// One path in front: its nodes, its tube and a label on every hop.
function emphasizePath(index) {
  const saved = state.traversal;
  if (!saved) return;
  saved.emphasis = index;
  const list = allPaths(saved.result);
  if (index < 0) {
    showTraversal(saved.result);
    renderPanel();
    return;
  }
  const path = list[index];
  const nodes = new Set(path.map((hop) => hop.node));
  world.setFocus(nodes, { hide: state.onlyResult || state.arrangeResult });
  world.showPaths(list, { emphasis: index });
  world.setLabels("traversal", [...nodes], "tag obj trav");
  world.setHalos("traversal", [{ node: path[0].node, hex: 0xe8ebf2, size: 1.6 }, { node: path[path.length - 1].node, hex: 0xe39b7f, size: 1.5 }]);
  frameNodes(nodes, 30);
  renderPanel({ soft: true, force: true });
}

function redrawTraversal() {
  const saved = state.traversal;
  showTraversal(saved.result);
  if ((saved.emphasis ?? -1) >= 0) emphasizePath(saved.emphasis);
  else renderPanel({ soft: true, force: true });
}

// Layers by depth from the source, in a vertical plane (3D) or on the ground (flat), around the place of the source.
function arrangement(result) {
  const list = allPaths(result);
  const depth = new Map([[result.source, 0]]);
  const parents = new Map();
  for (const path of list) {
    path.forEach((hop, index) => {
      if (!depth.has(hop.node) || depth.get(hop.node) > index) depth.set(hop.node, index);
      if (index > 0) {
        if (!parents.has(hop.node)) parents.set(hop.node, new Set());
        parents.get(hop.node).add(path[index - 1].node);
      }
    });
  }
  const layers = [];
  for (const [node, level] of depth) (layers[level] ??= []).push(node);
  const order = new Map([[result.source, 0]]);
  for (const layer of layers.slice(1)) {
    // Each node sits near the mean place of its parents, which keeps the lines from crossing.
    const mean = (node) => {
      const places = [...(parents.get(node) ?? [])].filter((parent) => order.has(parent)).map((parent) => order.get(parent));
      return places.length ? places.reduce((sum, value) => sum + value, 0) / places.length : 0;
    };
    layer.sort((a, b) => mean(a) - mean(b) || g.label(a).localeCompare(g.label(b)));
    layer.forEach((node, index) => order.set(node, index - (layer.length - 1) / 2));
  }
  return placeLayers(layers, world.basePosition(result.source));
}

// Columns side by side, each centred on the origin; a long layer wraps into several columns.
function placeLayers(layers, origin, { step = 72, spacing = 10, wrap = 32 } = {}) {
  const columns = layers.flatMap((layer) => Array.from({ length: Math.ceil(layer.length / wrap) }, (_, index) => layer.slice(index * wrap, (index + 1) * wrap)));
  const placed = new Map();
  columns.forEach((column, index) => {
    const x = origin.x + (index - (columns.length - 1) / 2) * step;
    column.forEach((node, row) => {
      const offset = (row - (column.length - 1) / 2) * spacing;
      placed.set(node, world.mode === "flat" ? new THREE.Vector3(x, 0, origin.z + offset) : new THREE.Vector3(x, origin.y - offset, origin.z));
    });
  });
  return placed;
}

function clearTraversal() {
  state.traversal = null;
  world.arrange(null);
  world.setFocus(null);
  world.clearPaths();
  world.setHalos("traversal", []);
  world.setLabels("traversal", []);
  renderPanel();
  renderLegend();
}

// ---- branch changes ------------------------------------------------------------------------------

const CHANGE_COLORS = { added: 0x86b894, updated: 0xd8b45e, removed: 0xd47466, conflict: 0xc98bd6 };

// Services reached from the changed objects on the branch, with the Graph Traversal rules.
function changeImpact(objects) {
  if (!g.kinds.NetAppService) return [];
  const adjacency = buildAdjacency(g, snap, { excludedNamespaces: DEFAULT_EXCLUDED }).adjacency;
  const changed = new Set(objects.map((object) => object.node));
  const services = new Set();
  for (const object of objects.slice(0, 80)) {
    if (object.action === "removed") continue;
    if (g.nodeKind[object.node] === "NetAppService") continue;
    for (const item of dependencies(g, adjacency, object.node, { targetKinds: ["NetAppService"], maxDepth: 5, maxResults: 200, maxPaths: 1, shortestOnly: true }).results) {
      if (!changed.has(item.node)) services.add(item.node);
    }
  }
  return [...services].sort((a, b) => g.label(a).localeCompare(g.label(b)));
}

function applyChangesView() {
  if (ctx.isDefault && !state.mainRange) {
    clearChangesView();
    return;
  }
  if (state.traversal) {
    state.traversal = null;
    world.clearPaths();
    world.setHalos("traversal", []);
    world.setLabels("traversal", []);
  }
  const result = ctx.isDefault ? { ...mainChanges(g, state.mainRange.from, state.mainRange.to), range: state.mainRange } : branchChanges(g, state.branch, state.at);
  result.impact = state.changesView.impact ? changeImpact(result.objects) : [];
  state.changes = result;
  const removed = new Set(result.objects.filter((object) => object.action === "removed").map((object) => object.node));
  world.setGhosts(removed);
  world.setHalos("branch", []);
  world.setLabels("branch", []);
  world.setHalos(
    "changes",
    result.objects.map((object) => ({ node: object.node, hex: object.conflict ? CHANGE_COLORS.conflict : CHANGE_COLORS[object.action], size: 1.35 })),
  );
  const view = state.changesView;
  const changed = result.objects.map((object) => object.node);
  const peers = result.objects.flatMap((object) => object.relationships.map((link) => link.peer)).filter((node) => snap.exists[node] || removed.has(node));
  const focus = new Set([...changed, ...peers, ...result.impact]);
  if (view.arrange) {
    const byKind = new Map();
    for (const node of changed) {
      if (!byKind.has(g.nodeKind[node])) byKind.set(g.nodeKind[node], []);
      byKind.get(g.nodeKind[node]).push(node);
    }
    const layers = [...byKind.values()];
    const context = [...new Set(peers)].filter((node) => !changed.includes(node));
    if (context.length) layers.push(context.sort((a, b) => g.label(a).localeCompare(g.label(b))));
    if (result.impact.length) layers.push(result.impact);
    const center = new THREE.Vector3();
    for (const node of changed) center.add(world.basePosition(node));
    world.arrange(placeLayers(layers, center.divideScalar(Math.max(changed.length, 1))));
  } else world.arrange(null);
  world.setFocus(view.only || view.arrange ? focus : null, { hide: view.only || view.arrange });
  // Both ends of a link list it: draw it once.
  const links = new Map();
  for (const object of result.objects) {
    for (const link of object.relationships) {
      const key = `${link.rel}:${Math.min(object.node, link.peer)}:${Math.max(object.node, link.peer)}`;
      links.set(key, { a: object.node, b: link.peer, hex: CHANGE_COLORS[link.change], dashed: link.change === "removed" });
    }
  }
  world.showChangeLinks([...links.values()]);
  world.setLabels("changes", focus.size <= 120 && (view.only || view.arrange) ? [...focus] : changed.slice(0, 40), "tag obj branch");
  if (view.only || view.arrange) frameNodes(focus);
  renderLegend();
}

// One-click entry points for the questions of the Scenario view.
function showChanges(branchName, at, options = {}) {
  Object.assign(state.changesView, { only: true, arrange: true, impact: false }, options);
  setContext(branchName, at);
  openPanel("changes");
}

function showMerge(branchName, options = {}) {
  const branch = g.branchByName.get(branchName);
  state.mainRange = { from: branch.mergeUs - 1e6, to: (branch.updatedUs ?? branch.mergeUs) + 1e6 };
  showChanges("main", state.mainRange.to, options);
}

function readField(label, field, branchName, at) {
  setContext(branchName, at);
  openReadPath(attributeReadPath(g, findByLabel(label), field, ctx));
}

function clearChangesView() {
  state.changes = null;
  world.setGhosts(null);
  world.setHalos("changes", []);
  world.setLabels("changes", []);
  world.showChangeLinks(null);
  world.arrange(null);
  world.setFocus(null);
  showBranchChanges();
  renderLegend();
}

function changeValue(text) {
  return text === null || text === undefined ? "—" : text;
}

function renderChanges() {
  const result = state.changes;
  const branchPills = h(
    "div",
    { class: "pills" },
    g.branches.filter((branch) => branch.hierarchy_level === 2).map((branch) => branchPill(branch.name, () => setContext(branch.name, g.endUs))),
  );
  const merged = g.branches.filter((branch) => branch.mergeUs);
  const showRange = (from, to) => {
    state.mainRange = { from, to };
    setContext("main", to);
  };
  const mainPills = h(
    "div",
    { class: "pills" },
    merged.map((branch) => h("button", { class: "pill", onclick: () => showRange(branch.mergeUs - 1e6, (branch.updatedUs ?? branch.mergeUs) + 1e6) }, `Merge of ${branch.name}`)),
    state.at < g.endUs && h("button", { class: "pill", onclick: () => showRange(state.at, g.endUs) }, `Main since ${shortTime(state.at)}`),
  );
  if (!result) {
    return h(
      "div",
      {},
      h("p", { class: "lede" }, "Pick a branch: this view lists what it changed against its base, main frozen at branched_from, and shows it in 3D."),
      branchPills,
      h("h3", {}, "Main between two times"),
      h("p", { class: "muted small" }, "What a merge wrote to main, or what main changed since the playhead: drag the playhead on main first."),
      mainPills,
    );
  }
  const { branch, objects } = result;
  const onMain = Boolean(result.range);
  const summary = fieldSummary(objects);
  const counts = { added: 0, updated: 0, removed: 0 };
  for (const object of objects) counts[object.action]++;
  const conflicts = objects.filter((object) => object.conflict).length;
  const view = state.changesView;
  const setView = (key) => (on) => {
    view[key] = on;
    if (key === "arrange" && on) view.only = true;
    if (key === "only" && !on) view.arrange = false;
    applyChangesView();
    renderPanel({ soft: true, force: true });
  };
  const byKind = new Map();
  for (const object of objects) {
    if (!byKind.has(g.nodeKind[object.node])) byKind.set(g.nodeKind[object.node], []);
    byKind.get(g.nodeKind[object.node]).push(object);
  }
  const readField = (node, name) => openReadPath(attributeReadPath(g, node, name, ctx));
  return h(
    "div",
    {},
    onMain
      ? h("p", { class: "lede" }, h("b", {}, "main"), ` between ${shortTime(result.range.from)} and ${shortTime(result.range.to)}: the objects written in this window, read before and after it.`)
      : h(
          "p",
          { class: "lede" },
          h("b", {}, branch.name),
          ` read ${state.at >= g.endUs ? "now" : `at ${shortTime(state.at)}`}, against its base: main at ${shortTime(result.base.at)}. "main now" is main at the same time.`,
        ),
    !onMain &&
      branch.mergeUs &&
      (state.at < branch.mergeUs
        ? h(
            "p",
            { class: "note" },
            `Read before its merge at ${shortTime(branch.mergeUs)}: main does not hold these changes yet. `,
            h("button", { class: "mini", onclick: () => setContext(branch.name, g.endUs) }, "Read it after the merge"),
          )
        : h(
            "p",
            { class: "note" },
            `Merged at ${shortTime(branch.mergeUs)}: main now holds these changes. `,
            h("button", { class: "mini", onclick: () => setContext(branch.name, branch.mergeUs - 1e6) }, "Read it before the merge"),
          )),
    h(
      "div",
      { class: "kpis four" },
      [["added", counts.added], ["updated", counts.updated], ["removed", counts.removed], ["conflicts", conflicts]].map(([name, value]) =>
        h("div", {}, h("b", { style: { color: hexCss(name === "conflicts" ? CHANGE_COLORS.conflict : CHANGE_COLORS[name]) } }, value), h("span", {}, name)),
      ),
    ),
    summary.length > 0 && h("p", { class: "muted small" }, "By field: ", summary.slice(0, 8).map(([name, count]) => h("span", { class: "mono" }, `${name} ×${count}  `))),
    toggle("Show only the changes", view.only || view.arrange, setView("only")),
    toggle("Arrange by kind", view.arrange, setView("arrange")),
    toggle("Add the services that depend on them", view.impact, setView("impact")),
    view.impact &&
      h(
        "p",
        { class: "muted small" },
        result.impact.length ? `${result.impact.length} ${result.impact.length === 1 ? "service depends" : "services depend"} on the changed objects: ` : "No other service depends on the changed objects.",
        result.impact.slice(0, 12).map((node) => h("button", { class: "hop", onclick: () => select(node) }, g.label(node))),
        result.impact.length > 12 ? ` and ${result.impact.length - 12} more` : "",
      ),
    objects.length === 0 && h("p", { class: "muted" }, "No change on this branch at this time."),
    [...byKind].map(([kind, list]) =>
      h(
        "details",
        { class: "change-group", open: list.length <= 12 || byKind.size === 1 },
        h("summary", {}, `${kind} (${list.length})`),
        h(
          "ul",
          { class: "changes" },
          list.map((object) =>
            h(
              "li",
              {},
              h(
                "div",
                { class: "change-head" },
                h("span", { class: `badge ${object.conflict ? "conflict" : object.action}` }, object.conflict ? "conflict" : object.action),
                h("button", { class: "hop", onclick: () => select(object.node) }, g.label(object.node)),
                !object.inMain && object.action !== "removed" && h("span", { class: "muted small" }, "not in main"),
              ),
              object.fields.map((field) =>
                h(
                  "div",
                  { class: `field-line ${field.conflict ? "conflict" : ""}` },
                  h("span", { class: "mono" }, field.name),
                  h("span", { class: "mono" }, `${changeValue(field.base)} → ${changeValue(field.branch)}`),
                  field.main !== field.branch && h("span", { class: "mono muted" }, `main now: ${changeValue(field.main)}`),
                  h("button", { class: "mini", title: "How Infrahub reads this field on the branch", onclick: () => readField(object.node, field.name) }, "read"),
                ),
              ),
              object.relationships.map((link) =>
                h(
                  "div",
                  { class: "field-line" },
                  h("span", { class: `mono ${link.change}` }, link.change === "added" ? "+" : "−"),
                  h("span", { class: "mono" }, g.relationshipName(g.nodeKind[object.node], link.identifier, g.nodeKind[link.peer])),
                  h("button", { class: "hop", onclick: () => select(link.peer) }, g.label(link.peer)),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h("h3", {}, "Other branches"),
    branchPills,
    h("h3", {}, "Main between two times"),
    mainPills,
  );
}

// ---- checks -------------------------------------------------------------------------------------

function renderChecks() {
  const read = g.context("main", state.at);
  const changes = [];
  for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === "CoreProposedChange" && g.nodeExists(node, read)) changes.push(node);
  const definitions = [];
  for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === "CoreCheckDefinition" && g.nodeExists(node, read)) definitions.push(node);
  return h(
    "div",
    {},
    h("p", { class: "lede" }, "Proposed changes, their validators and their check results are objects in the same graph. Move the playhead: a check that failed earlier shows its old message."),
    changes.length === 0 && h("p", { class: "muted" }, "No proposed change at this time."),
    changes.map((change) => {
      const source = g.text(change, "source_branch", read);
      const validators = g.relations(change, read).filter((relation) => relation.identifier === "proposed_change__validator").map((relation) => relation.peer);
      return h(
        "article",
        { class: "pc" },
        h(
          "header",
          {},
          h("button", { class: "link", onclick: () => select(change, { fly: false }) }, g.text(change, "name", read)),
          h("span", { class: `status s-${g.text(change, "state", read)}` }, g.text(change, "state", read)),
        ),
        h("p", { class: "muted small" }, branchPill(source, g.branchByName.has(source) ? () => setContext(source, g.endUs) : undefined), " → main"),
        h(
          "ul",
          { class: "validators" },
          validators.map((validator) => {
            const conclusion = g.text(validator, "conclusion", read) ?? "unknown";
            const checks = g.relations(validator, read).filter((relation) => relation.identifier === "validator__check").map((relation) => relation.peer);
            return h(
              "li",
              { class: `c-${conclusion}` },
              h("b", {}, g.text(validator, "label", read) ?? g.label(validator)),
              h("span", { class: "status" }, `${g.text(validator, "state", read) ?? ""} · ${conclusion}`),
              checks.map((check) => {
                const message = g.text(check, "message", read);
                return h(
                  "div",
                  { class: `check c-${g.text(check, "conclusion", read)}` },
                  h("small", {}, `${g.nodeKind[check]} · ${g.text(check, "severity", read) ?? ""}`),
                  message && h("pre", {}, linkify(message)),
                );
              }),
            );
          }),
        ),
      );
    }),
    h("h3", {}, "Check definitions"),
    h(
      "ul",
      { class: "defs" },
      definitions.map((definition) => h("li", {}, h("button", { class: "link", onclick: () => select(definition, { fly: false }) }, g.text(definition, "name", read)), h("small", { class: "mono" }, ` ${g.text(definition, "file_path", read)}`))),
    ),
  );
}

let netNames;
function linkify(text) {
  if (!netNames) {
    netNames = new Map();
    for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === "NetDevice" || g.nodeKind[node] === "NetAppService") netNames.set(g.label(node), node);
  }
  const parts = text.split(/([a-z]+-[a-z0-9]+-\d\d(?:-\d)?)/g);
  return parts.map((part) => (netNames.has(part) ? h("button", { class: "inline", onclick: () => select(findByLabel(part)) }, part) : part));
}

// ---- schema -------------------------------------------------------------------------------------

function renderSchema() {
  const kinds = [...g.schema.kinds.values()].sort((a, b) => a.kind.localeCompare(b.kind));
  const counts = new Map();
  for (let node = 0; node < g.N; node++) if (snap.exists[node]) counts.set(g.nodeKind[node], (counts.get(g.nodeKind[node]) ?? 0) + 1);
  const current = g.schema.kinds.get(state.schemaKind ?? "NetDevice");
  const namespaces = [...new Set(kinds.map((kind) => kind.namespace))].sort();
  return h(
    "div",
    {},
    h("p", { class: "lede" }, `The schema lives in the graph too: ${kinds.length} SchemaNode and SchemaGeneric objects with their SchemaAttribute and SchemaRelationship objects, versioned like the data.`),
    h(
      "div",
      { class: "schema-kinds" },
      namespaces.map((namespace) =>
        h(
          "details",
          { open: namespace === "Net" },
          h("summary", {}, namespace ?? "—"),
          h(
            "div",
            { class: "pills" },
            kinds
              .filter((kind) => kind.namespace === namespace)
              .map((kind) => h("button", { class: `pill ${kind.kind === current?.kind ? "on" : ""} ${kind.generic ? "generic" : ""}`, onclick: () => ((state.schemaKind = kind.kind), renderPanel()) }, kind.kind.slice((namespace ?? "").length) || kind.kind, h("small", {}, ` ${counts.get(kind.kind) ?? ""}`))),
          ),
        ),
      ),
    ),
    current &&
      h(
        "div",
        { class: "schema-detail" },
        h("h3", {}, current.kind, current.generic && h("small", {}, " generic")),
        h("p", { class: "muted small" }, [current.label, current.icon, current.branch && `branch support: ${current.branch}`, current.inheritFrom && current.inheritFrom !== "[]" && `inherits ${current.inheritFrom}`].filter(Boolean).join(" · ")),
        h(
          "table",
          { class: "attrs" },
          h("thead", {}, h("tr", {}, h("th", {}, "attribute"), h("th", {}, "kind"), h("th", {}, "flags"))),
          h(
            "tbody",
            {},
            current.attributes.map((attribute) =>
              h(
                "tr",
                {},
                h("th", {}, attribute.name),
                h("td", {}, attribute.kind, choices(attribute.choices)),
                h("td", { class: "small muted" }, [attribute.unique === "true" && "unique", attribute.optional === "true" && "optional", attribute.inherited === "true" && "inherited", attribute.defaultValue && attribute.defaultValue !== "NULL" && `default ${attribute.defaultValue}`].filter(Boolean).join(" · ")),
              ),
            ),
          ),
        ),
        h(
          "table",
          { class: "attrs" },
          h("thead", {}, h("tr", {}, h("th", {}, "relationship"), h("th", {}, "peer"), h("th", {}, "identifier"))),
          h(
            "tbody",
            {},
            current.relationships.map((relationship) =>
              h(
                "tr",
                {},
                h("th", {}, relationship.name, h("small", { class: "muted" }, ` ${relationship.cardinality} · ${relationship.kind}`)),
                h("td", {}, g.schema.kinds.has(relationship.peer) ? h("button", { class: "inline", onclick: () => ((state.schemaKind = relationship.peer), renderPanel()) }, relationship.peer) : relationship.peer),
                h("td", { class: "mono small" }, relationship.identifier),
              ),
            ),
          ),
        ),
        h(
          "div",
          { class: "actions" },
          h("button", { onclick: () => focusKind(current.kind) }, "Show these objects"),
          h("button", { onclick: () => (select(current.node, { fly: false }), openRaw(current.node)) }, "Raw graph of the SchemaNode"),
        ),
      ),
  );
}

function choices(text) {
  if (!text || text === "NULL") return "";
  try {
    const list = JSON.parse(text);
    return h("div", { class: "choices" }, list.map((choice) => h("span", { class: "choice", style: { "--c": choice.color ?? "#888" } }, choice.name)));
  } catch {
    return "";
  }
}

function focusKind(kind) {
  const nodes = new Set();
  for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === kind && snap.exists[node]) nodes.add(node);
  switchView("world");
  world.setFocus(nodes);
  const box = new THREE.Box3();
  for (const node of nodes) box.expandByPoint(world.position(node));
  if (!box.isEmpty()) world.flyToPoint(box.getCenter(new THREE.Vector3()), Math.max(box.getSize(new THREE.Vector3()).length() * 0.8, 50), new THREE.Vector3(0.2, 0.8, 1));
}

// ---- load replay --------------------------------------------------------------------------------

const dataCreated = [];
for (let node = 0; node < g.N; node++) if (groupOf(g.nodeNamespace[node]) === "data") dataCreated.push(g.nodeCreated[node]);
dataCreated.sort((a, b) => a - b);
const loadStart = dataCreated[0];
const loadEnd = dataCreated[Math.floor(dataCreated.length * 0.97)];

function renderLoad() {
  const counts = new Map();
  for (let node = 0; node < g.N; node++) {
    if (groupOf(g.nodeNamespace[node]) !== "data" || !snap.exists[node]) continue;
    counts.set(g.nodeKind[node], (counts.get(g.nodeKind[node]) ?? 0) + 1);
  }
  let generatorDefinitions = 0;
  for (let node = 0; node < g.N; node++) if (g.nodeKind[node] === "CoreGeneratorDefinition") generatorDefinitions++;
  return h(
    "div",
    {},
    h("p", { class: "lede" }, "Two scripts filled this database through the SDK: the OpsMill demo (", h("code", {}, "models/infrastructure_edge.py"), ", inside the image) and the lab backbone (", h("code", {}, "setup/gen_data.py --sites 3"), "). Replay the load: each object appears at the time of its IS_PART_OF edge."),
    h(
      "div",
      { class: "actions" },
      h("button", { class: "primary", onclick: () => (setContext("main", loadStart - 2e6), world.flyToPoint(world.groups.get("data").center, world.groups.get("data").size * 0.9, new THREE.Vector3(0.2, 0.5, 1)), play({ from: loadStart - 2e6, to: loadEnd, ms: 20000, pixel: false })) }, "Replay the load"),
      h("button", { onclick: () => stopPlay() }, "Stop"),
    ),
    h("h3", {}, `Objects on ${state.branch} at this time`),
    h(
      "table",
      { class: "numbers" },
      h("tbody", {}, [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([kind, count]) => h("tr", {}, h("th", {}, kind), h("td", {}, count.toLocaleString("en-US"))))),
    ),
    h("h3", {}, "Infrahub Generators"),
    h("p", {}, `Infrahub has its own Generator feature: a GraphQL query plus Python code, run by a task worker, that creates objects from a design object. This database holds ${generatorDefinitions} CoreGeneratorDefinition: both loads ran from outside, with the SDK.`),
  );
}

// ---- search -------------------------------------------------------------------------------------

const searchIndex = [];
for (let node = 0; node < g.N; node++) searchIndex.push([g.label(node).toLowerCase(), node]);

function searchObjects(query, limit = 30) {
  if (!query) return [];
  const starts = [];
  const contains = [];
  for (const [label, node] of searchIndex) {
    const index = label.indexOf(query);
    if (index < 0) continue;
    const bucket = index === 0 ? starts : contains;
    bucket.push(node);
  }
  const rank = (node) => (g.nodeNamespace[node] === "Net" ? 0 : g.nodeNamespace[node] === "Schema" ? 2 : 1) + (snap.exists[node] ? 0 : 3);
  const sort = (list) => list.sort((a, b) => rank(a) - rank(b) || g.label(a).length - g.label(b).length);
  return [...sort(starts), ...sort(contains)].slice(0, limit);
}

const palette = $("#palette");
const paletteInput = $("#palette input");
const paletteList = $("#palette ul");
let paletteIndex = 0;
function openPalette() {
  palette.hidden = false;
  paletteInput.value = "";
  paletteList.replaceChildren(h("li", { class: "muted" }, "Try rr-lys-01, svc-pe-par-01-1, fw-par-01, NetBgpSession…"));
  paletteInput.focus();
}
function closePalette() {
  palette.hidden = true;
}
function paletteResults() {
  const results = searchObjects(paletteInput.value.trim().toLowerCase(), 40);
  paletteIndex = 0;
  paletteList.replaceChildren(
    ...results.map((node, index) =>
      h(
        "li",
        { class: index === 0 ? "on" : "", onclick: () => pickFromPalette(node) },
        h("b", {}, g.label(node)),
        h("span", {}, g.nodeKind[node]),
        !snap.exists[node] && h("em", {}, "not in this context"),
      ),
    ),
  );
  paletteList.results = results;
}
function pickFromPalette(node) {
  closePalette();
  if (state.view !== "world") switchView("world");
  select(node);
}
paletteInput.addEventListener("input", paletteResults);
paletteInput.addEventListener("keydown", (event) => {
  const results = paletteList.results ?? [];
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    paletteIndex = (paletteIndex + (event.key === "ArrowDown" ? 1 : -1) + results.length) % Math.max(results.length, 1);
    [...paletteList.children].forEach((item, index) => item.classList.toggle("on", index === paletteIndex));
  } else if (event.key === "Enter" && results[paletteIndex] !== undefined) pickFromPalette(results[paletteIndex]);
});
palette.addEventListener("click", (event) => event.target === palette && closePalette());
$("#search-btn").addEventListener("click", openPalette);
window.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openPalette();
  } else if (event.key === "Escape") {
    if (!palette.hidden) closePalette();
    else if (state.view === "lens") switchView("world");
  } else if (event.key === "/" && document.activeElement === document.body) {
    event.preventDefault();
    openPalette();
  }
});

$("#dock-toggle").addEventListener("click", () => {
  const collapsed = document.body.classList.toggle("dock-collapsed");
  $("#dock-toggle").textContent = collapsed ? "Show timeline" : "Hide timeline";
  setTimeout(() => timeline.resize(), 220);
});
if (window.innerWidth < 700) {
  document.body.classList.add("dock-collapsed");
  $("#dock-toggle").textContent = "Show timeline";
}
window.addEventListener("resize", () => lens.resize());

// ---- start ---------------------------------------------------------------------------------------

applyContext();
updateTopbar();
openPanel(window.innerWidth < 700 ? "atlas" : "atlas");
if (window.innerWidth < 700) closePanel();
document.body.dataset.view = "world";
loading.classList.add("done");
setTimeout(() => loading.remove(), 700);
overview();

// Handle for the browser console, to drive the views by hand.
window.atlas = { g, state, select, openPanel, setContext, runPreset, openRaw, openDiff, findByLabel, world, lens, switchView };
