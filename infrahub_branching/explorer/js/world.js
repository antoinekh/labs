// The atlas: every Node vertex of the database in one 3D scene, placed by the force layout of the extract script.
import * as THREE from "three";
import { CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";

export const ROLE_COLORS = { core: 0x8e9bd6, pe: 0xbf93c4, rr: 0x7fc2c2, firewall: 0xd99c82 };
export const STATUS_COLORS = { maintenance: 0xd8b45e, down: 0xd47466, drained: 0xd8b45e, provisioning: 0x9aa7bd };
export const CRITICALITY_COLORS = { low: 0x86b894, high: 0xd8b45e, critical: 0xd47466 };
const NAMESPACE_COLORS = {
  Net: 0x8e9bd6,
  Infra: 0x6fa8c9,
  Ipam: 0x6fb9a8,
  Location: 0xc9ad6f,
  Organization: 0xc48fa8,
  Schema: 0x7d8799,
  Core: 0x9d8fc4,
  Internal: 0xb57b7b,
  Builtin: 0x7fae8c,
  Profile: 0xc79a72,
  Lineage: 0x8c8c8c,
};
const KIND_COLORS = { NetInterface: 0x6f7a91, NetInterco: 0x7aaec4, NetBgpSession: 0xa892cf, InfraDevice: 0x7fb0d6, LocationSite: 0xd2b46e };
const LINK_COLORS = {
  net_bgp_session__peer: 0xa892cf,
  net_device__app_service: 0x86b894,
  net_interco__interface: 0x7aaec4,
};
const SIZES = { NetDevice: 2.2, InfraDevice: 2.2, LocationSite: 2.6, NetAppService: 1.3, NetBgpSession: 1.0, InfraBGPSession: 1.0, NetInterface: 0.7, NetInterco: 0.9 };
const GROUP_TITLES = { data: "Your data", schema: "Schema in the graph", core: "Core objects" };
// Straight down with a hair of z, so OrbitControls keeps a defined up direction.
const TOP_DOWN = new THREE.Vector3(0, 1, 0.001);
const SYSTEM_NAMESPACES = ["Core", "Internal", "Builtin", "Lineage", "Profile", "Template"];

const vertexShader = /* glsl */ `
  varying vec3 vColor;
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    vec4 local = vec4(position, 1.0);
    vec3 n = normal;
    #ifdef USE_INSTANCING
      local = instanceMatrix * local;
      n = mat3(instanceMatrix) * n;
    #endif
    vColor = vec3(1.0);
    #ifdef USE_INSTANCING_COLOR
      vColor = instanceColor;
    #endif
    vec4 mv = modelViewMatrix * local;
    vNormal = normalize(normalMatrix * n);
    vView = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }`;
// Matte shading: a soft key light from above, no glow.
const fragmentShader = /* glsl */ `
  varying vec3 vColor;
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    float key = max(dot(vNormal, normalize(vec3(0.3, 0.8, 0.5))), 0.0);
    float facing = max(dot(vNormal, vView), 0.0);
    vec3 color = vColor * (0.42 + 0.48 * key + 0.12 * facing);
    gl_FragColor = vec4(color, 1.0);
  }`;

const ringVertex = /* glsl */ `
  attribute vec3 color;
  attribute float size;
  uniform float projection;
  varying vec3 vColor;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * projection / -mv.z;
    vColor = color;
    gl_Position = projectionMatrix * mv;
  }`;
const ringFragment = /* glsl */ `
  varying vec3 vColor;
  void main() {
    float r = length(gl_PointCoord - 0.5) * 2.0;
    float ring = smoothstep(0.74, 0.8, r) * (1.0 - smoothstep(0.9, 0.96, r));
    if (ring < 0.02) discard;
    gl_FragColor = vec4(vColor, ring * 0.9);
  }`;

export function groupOf(namespace) {
  if (namespace === "Schema") return "schema";
  return SYSTEM_NAMESPACES.includes(namespace) ? "core" : "data";
}

export class World {
  // layouts: { space, flat }, flat x, y, z per node; the flat one lies on the ground plane.
  constructor(stage, graph, layouts) {
    this.stage = stage;
    this.graph = graph;
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x14171c, 900, 2600);
    this.view = stage.addView("world", this.scene, { position: new THREE.Vector3(0, 380, 980), target: new THREE.Vector3(0, 0, 0) });
    this.layouts = layouts;
    this.mode = "space";
    this.positions = Float32Array.from(layouts.space);
    this.position = (node) => new THREE.Vector3(this.positions[node * 3], this.positions[node * 3 + 1], this.positions[node * 3 + 2]);
    this.halos = new Map();
    this.labelSets = new Map();
    this.hovered = -1;
    this.selected = -1;
    this.focus = null;
    this.hideOthers = false;
    this.placed = null;
    this.ghosts = null;
    this.pathArgs = null;
    this.#ground();
    this.#buildNodes();
    this.#buildLinks();
    this.#buildRings();
    this.#groupLabels();
    this.paths = new THREE.Group();
    this.scene.add(this.paths);
    this.changeLinks = new THREE.Group();
    this.scene.add(this.changeLinks);
    this.changeLinkArgs = null;
  }

  #ground() {
    const grid = new THREE.GridHelper(2400, 60, 0x232833, 0x1b1f27);
    grid.position.y = -320;
    this.scene.add(grid);
  }

  label(text, position, className = "tag") {
    const element = document.createElement("div");
    element.className = className;
    element.textContent = text;
    const object = new CSS2DObject(element);
    object.position.copy(position);
    return object;
  }

  #groupLabels() {
    for (const object of this.groupLabelObjects ?? []) this.scene.remove(object);
    this.groupLabelObjects = [];
    const g = this.graph;
    const boxes = new Map();
    for (let node = 0; node < g.N; node++) {
      const group = groupOf(g.nodeNamespace[node]);
      if (!boxes.has(group)) boxes.set(group, new THREE.Box3());
      boxes.get(group).expandByPoint(this.position(node));
    }
    this.groups = new Map();
    for (const [group, box] of boxes) {
      const center = box.getCenter(new THREE.Vector3());
      this.groups.set(group, { center, size: box.getSize(new THREE.Vector3()).length() });
      const at = this.mode === "flat" ? new THREE.Vector3(center.x, 0, box.min.z - 30) : new THREE.Vector3(center.x, box.max.y + 30, center.z);
      const object = this.label(GROUP_TITLES[group], at, "tag group");
      this.groupLabelObjects.push(object);
      this.scene.add(object);
    }
  }

  #buildNodes() {
    const g = this.graph;
    const material = new THREE.ShaderMaterial({ vertexShader, fragmentShader });
    this.mesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 2), material, g.N);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(g.N * 3), 3);
    this.scale = new Float32Array(g.N);
    for (let node = 0; node < g.N; node++) {
      const kind = g.nodeKind[node];
      let size = SIZES[kind] ?? (g.nodeNamespace[node] === "Schema" ? 0.9 : 1.2);
      if (kind === "NetDevice" && g.anyText(node, "role") === "rr") size = 2.8;
      this.scale[node] = size;
    }
    this.baseColor = new Float32Array(g.N * 3);
    this.visible = new Uint8Array(g.N).fill(1);
    this.#writeMatrices();
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  #writeMatrices() {
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    for (let node = 0; node < this.graph.N; node++) {
      const s = this.shown(node) ? this.scale[node] * (node === this.selected ? 1.5 : node === this.hovered ? 1.3 : 1) : 0;
      scale.set(s, s, s);
      matrix.compose(this.position(node), quaternion, scale);
      this.mesh.setMatrixAt(node, matrix);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.computeBoundingSphere();
  }

  #buildLinks() {
    const g = this.graph;
    this.linkIndex = new Map();
    this.linkBase = [];
    const color = new THREE.Color();
    for (const [rel, ends] of g.relEnds) {
      if (ends.length !== 2) continue;
      this.linkIndex.set(rel, this.linkBase.length);
      color.setHex(LINK_COLORS[g.vName[rel]] ?? 0x4a5263);
      this.linkBase.push([rel, color.r, color.g, color.b]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.#linkPositions(), 3));
    // RGBA: a hidden link gets alpha 0.
    this.linkColors = new Float32Array(this.linkBase.length * 8);
    geometry.setAttribute("color", new THREE.BufferAttribute(this.linkColors, 4));
    this.links = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false }));
    this.links.frustumCulled = false;
    this.scene.add(this.links);
  }

  #linkPositions() {
    const positions = new Float32Array(this.linkBase.length * 6);
    for (const [rel] of this.linkBase) {
      const [a, b] = this.graph.relEnds.get(rel);
      const index = this.linkIndex.get(rel) * 6;
      for (let axis = 0; axis < 3; axis++) {
        positions[index + axis] = this.positions[a * 3 + axis];
        positions[index + 3 + axis] = this.positions[b * 3 + axis];
      }
    }
    return positions;
  }

  // Switch between the 3D layout and the flat one; the flat one is read from above, without rotation.
  setLayout(mode) {
    this.mode = mode;
    this.#applyPositions();
    // The flat overview is seen from farther away than the 3D one.
    this.scene.fog.near = mode === "flat" ? 4000 : 900;
    this.scene.fog.far = mode === "flat" ? 9000 : 2600;
    this.view.controls.enableRotate = mode !== "flat";
    this.view.controls.mouseButtons.LEFT = mode === "flat" ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
  }

  // Put some nodes at other places, over the layout: a Map of node to Vector3, or null to go back.
  arrange(placed) {
    this.placed = placed;
    this.#applyPositions();
  }

  basePosition(node) {
    const layout = this.layouts[this.mode];
    return new THREE.Vector3(layout[node * 3], layout[node * 3 + 1], layout[node * 3 + 2]);
  }

  #applyPositions() {
    this.positions = Float32Array.from(this.layouts[this.mode]);
    for (const [node, point] of this.placed ?? []) this.positions.set([point.x, point.y, point.z], node * 3);
    this.#writeMatrices();
    this.links.geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.#linkPositions(), 3));
    this.#groupLabels();
    for (const objects of this.labelSets.values()) {
      for (const object of objects) object.position.copy(this.#labelPosition(object.userData.node));
    }
    this.#drawHalos();
    if (this.pathArgs) this.showPaths(...this.pathArgs);
    if (this.changeLinkArgs) this.showChangeLinks(this.changeLinkArgs);
  }

  // Links a branch added (solid) or removed (dashed), drawn even when the link no longer exists.
  showChangeLinks(links) {
    for (const child of [...this.changeLinks.children]) {
      child.geometry.dispose();
      this.changeLinks.remove(child);
    }
    this.changeLinkArgs = links?.length ? links : null;
    for (const { a, b, hex, dashed } of links ?? []) {
      const geometry = new THREE.BufferGeometry().setFromPoints([this.position(a), this.position(b)]);
      const material = dashed ? new THREE.LineDashedMaterial({ color: hex, dashSize: 2.5, gapSize: 2 }) : new THREE.LineBasicMaterial({ color: hex });
      const line = new THREE.Line(geometry, material);
      if (dashed) line.computeLineDistances();
      this.changeLinks.add(line);
    }
  }

  // A node is drawn when it exists in the context and, when the rest is hidden, belongs to the focus.
  shown(node) {
    return Boolean(this.visible[node]) && (!this.hideOthers || !this.focus || this.focus.has(node));
  }

  #buildRings() {
    this.ringMaterial = new THREE.ShaderMaterial({
      vertexShader: ringVertex,
      fragmentShader: ringFragment,
      uniforms: { projection: { value: 1 } },
      transparent: true,
      depthWrite: false,
    });
    // Pixels per world unit at distance 1, so a ring keeps the same size as its sphere on any screen.
    this.stage.frameHooks.add((elapsed, view) => {
      if (view !== this.view) return;
      const height = this.stage.renderer.getDrawingBufferSize(new THREE.Vector2()).y;
      this.ringMaterial.uniforms.projection.value = height / (2 * Math.tan(THREE.MathUtils.degToRad(view.camera.fov) / 2));
    });
    this.rings = new THREE.Points(new THREE.BufferGeometry(), this.ringMaterial);
    this.rings.frustumCulled = false;
    this.scene.add(this.rings);
  }

  nodeColor(node, ctx) {
    const g = this.graph;
    const kind = g.nodeKind[node];
    if (kind === "NetDevice" || kind === "InfraDevice") {
      const status = g.text(node, "status", ctx);
      if (STATUS_COLORS[status]) return STATUS_COLORS[status];
      if (kind === "NetDevice") return ROLE_COLORS[g.text(node, "role", ctx)] ?? 0xc0c6d4;
    }
    if (kind === "NetAppService") {
      if (g.text(node, "compliance", ctx) === "pci_dss") return 0x7c95d9;
      return CRITICALITY_COLORS[g.text(node, "criticality", ctx)] ?? 0x86b894;
    }
    return KIND_COLORS[kind] ?? NAMESPACE_COLORS[g.nodeNamespace[node]] ?? 0x8f97a8;
  }

  apply(snap) {
    const g = this.graph;
    this.snap = snap;
    const color = new THREE.Color();
    for (let node = 0; node < g.N; node++) {
      this.visible[node] = snap.exists[node] || (this.ghosts?.has(node) ?? false);
      color.setHex(this.nodeColor(node, snap.ctx));
      this.baseColor.set([color.r, color.g, color.b], node * 3);
    }
    this.#paint();
    this.#writeMatrices();
  }

  // Objects drawn although they do not exist in the context, such as the objects a branch deleted.
  setGhosts(nodes) {
    this.ghosts = nodes?.size ? nodes : null;
    if (this.snap) this.apply(this.snap);
    this.#drawHalos();
  }

  setFocus(nodes, { hide = false } = {}) {
    this.focus = nodes && nodes.size ? nodes : null;
    this.hideOthers = hide;
    this.#paint();
    this.#writeMatrices();
    this.#drawHalos();
  }

  #paint() {
    const g = this.graph;
    const colors = this.mesh.instanceColor.array;
    // Vertex colours are linear: the fade target must be the clear colour converted to linear too.
    const clear = new THREE.Color(0x14171c);
    const background = [clear.r, clear.g, clear.b];
    for (let node = 0; node < g.N; node++) {
      let keep = !this.focus || this.focus.has(node) ? 1 : 0.14;
      if (this.ghosts?.has(node) && !this.snap?.exists[node]) keep *= 0.45;
      for (let channel = 0; channel < 3; channel++) {
        colors[node * 3 + channel] = this.baseColor[node * 3 + channel] * keep + background[channel] * (1 - keep);
      }
    }
    this.mesh.instanceColor.needsUpdate = true;
    const live = this.snap?.liveRel;
    for (const [rel, r, gr, b] of this.linkBase) {
      const index = this.linkIndex.get(rel) * 8;
      const ends = g.relEnds.get(rel);
      const outside = this.focus && !(this.focus.has(ends[0]) && this.focus.has(ends[1]));
      const alpha = (live && !live.has(rel)) || (outside && this.hideOthers) ? 0 : 1;
      const factor = outside ? 0.12 : 1;
      for (let offset = 0; offset < 8; offset += 4) {
        this.linkColors[index + offset] = r * factor + background[0] * (1 - factor);
        this.linkColors[index + offset + 1] = gr * factor + background[1] * (1 - factor);
        this.linkColors[index + offset + 2] = b * factor + background[2] * (1 - factor);
        this.linkColors[index + offset + 3] = alpha;
      }
    }
    this.links.geometry.attributes.color.needsUpdate = true;
  }

  // Named groups of thin static rings: selection, branch changes, diff, traversal.
  setHalos(name, entries) {
    if (entries?.length) this.halos.set(name, entries);
    else this.halos.delete(name);
    this.#drawHalos();
  }

  #drawHalos() {
    const positions = [];
    const colors = [];
    const sizes = [];
    const color = new THREE.Color();
    for (const list of this.halos.values()) {
      for (const { node, hex, size } of list) {
        if (!this.shown(node)) continue;
        const p = this.position(node);
        positions.push(p.x, p.y, p.z);
        color.setHex(hex);
        colors.push(color.r, color.g, color.b);
        sizes.push((size ?? 1) * Math.max(this.scale[node], 1) * 3.2);
      }
    }
    const geometry = this.rings.geometry;
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.setAttribute("size", new THREE.Float32BufferAttribute(sizes, 1));
  }

  setLabels(name, nodes, className = "tag obj") {
    const previous = this.labelSets.get(name);
    if (previous) for (const object of previous) this.scene.remove(object);
    const objects = [];
    for (const node of nodes ?? []) {
      const object = this.label(this.graph.label(node), this.#labelPosition(node), className);
      object.userData.node = node;
      objects.push(object);
      this.scene.add(object);
    }
    this.labelSets.set(name, objects);
  }

  #labelPosition(node) {
    const lift = this.scale[node] * 1.6 + 1.5;
    return this.position(node).add(this.mode === "flat" ? new THREE.Vector3(0, 0, -lift) : new THREE.Vector3(0, lift, 0));
  }

  setHovered(node) {
    if (node === this.hovered) return;
    this.hovered = node;
    this.#writeMatrices();
  }

  setSelected(node) {
    this.selected = node;
    this.#writeMatrices();
    this.setHalos("selected", node >= 0 ? [{ node, hex: 0xe8ebf2, size: 1.4 }] : []);
    this.setLabels("selected", node >= 0 ? [node] : [], "tag obj selected");
  }

  pick(raycaster) {
    for (const hit of raycaster.intersectObject(this.mesh, false)) {
      if (hit.instanceId !== undefined && this.shown(hit.instanceId)) return hit.instanceId;
    }
    return -1;
  }

  flyTo(node, distance = 70) {
    this.stage.fly(this.view, this.position(node), distance);
  }

  flyToPoint(point, distance, direction) {
    this.stage.fly(this.view, point, distance, { direction: this.mode === "flat" ? TOP_DOWN.clone() : direction });
  }

  // Traversal paths: plain tubes, the chosen one stronger.
  showPaths(paths, { emphasis = -1 } = {}) {
    this.clearPaths();
    this.pathArgs = [paths, { emphasis }];
    const soft = new THREE.MeshBasicMaterial({ color: 0xd98a6f, transparent: true, opacity: emphasis >= 0 ? 0.18 : 0.75, depthWrite: false });
    const strong = new THREE.MeshBasicMaterial({ color: 0xf0a283 });
    paths.slice(0, 200).forEach((path, index) => {
      const points = path.map((hop) => this.position(hop.node));
      if (points.length < 2) return;
      const curve = new THREE.CatmullRomCurve3(points, false, "centripetal", 0.2);
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, points.length * 12, index === emphasis ? 0.55 : 0.3, 6, false), index === emphasis ? strong : soft);
      this.paths.add(tube);
    });
  }

  clearPaths() {
    this.pathArgs = null;
    for (const child of [...this.paths.children]) {
      child.geometry.dispose();
      this.paths.remove(child);
    }
  }
}
