// One WebGL renderer and one label layer, shared by the scenes of the explorer.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";

export const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export class Stage {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x14171c, 1);
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.classList.add("gl");
    this.views = new Map();
    this.active = null;
    this.timer = new THREE.Timer();
    this.frameHooks = new Set();
    this.insets = { top: 0, right: 0, bottom: 0, left: 0 };
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    const loop = () => {
      requestAnimationFrame(loop);
      this.frame();
    };
    requestAnimationFrame(loop);
  }

  // A view is a scene, its camera, its controls and its own label layer.
  addView(name, scene, { position, target }) {
    const camera = new THREE.PerspectiveCamera(50, 1, 0.3, 9000);
    camera.position.copy(position);
    const controls = new OrbitControls(camera, this.renderer.domElement);
    controls.target.copy(target);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxDistance = 3200;
    controls.enabled = false;
    const labels = new CSS2DRenderer();
    labels.domElement.className = "labels";
    labels.domElement.hidden = true;
    this.container.appendChild(labels.domElement);
    const view = { name, scene, camera, controls, labels, flight: null };
    this.views.set(name, view);
    this.resize();
    return view;
  }

  show(name) {
    for (const view of this.views.values()) {
      const on = view.name === name;
      view.controls.enabled = on;
      view.labels.domElement.hidden = !on;
    }
    this.active = this.views.get(name);
  }

  resize() {
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    this.renderer.setSize(width, height);
    for (const view of this.views.values()) {
      view.camera.aspect = width / height;
      view.labels.setSize(width, height);
    }
    this.size = { width, height };
    this.applyInsets();
  }

  // Panels and the timeline cover the edges of the canvas: the projection centers on the free area.
  setInsets(insets) {
    this.insets = insets;
    this.applyInsets();
  }

  applyInsets() {
    const { width, height } = this.size;
    const { top, right, bottom, left } = this.insets;
    for (const view of this.views.values()) view.camera.setViewOffset(width, height, (right - left) / 2, (bottom - top) / 2, width, height);
  }

  // How much farther the camera must be so that what fits the full canvas fits the free area.
  coverScale() {
    const { width, height } = this.size;
    const { top, right, bottom, left } = this.insets;
    const free = Math.min(Math.max(width - left - right, 1) / width, Math.max(height - top - bottom, 1) / height);
    return Math.min(1 / free, 2.2);
  }

  // Smooth camera move to look at a point from a given distance.
  fly(view, target, distance, { direction = null, duration = 1100 } = {}) {
    const camera = view.camera;
    const from = { position: camera.position.clone(), target: view.controls.target.clone() };
    const dir = (direction ?? camera.position.clone().sub(view.controls.target)).normalize();
    const to = { position: target.clone().add(dir.multiplyScalar(distance * this.coverScale())), target: target.clone() };
    view.flight = { from, to, start: performance.now(), duration: reducedMotion ? 1 : duration };
  }

  frame() {
    const view = this.active;
    if (!view) return;
    this.timer.update();
    const elapsed = this.timer.getElapsed();
    if (view.flight) {
      const { from, to, start, duration } = view.flight;
      const progress = Math.min((performance.now() - start) / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      view.camera.position.lerpVectors(from.position, to.position, eased);
      view.controls.target.lerpVectors(from.target, to.target, eased);
      if (progress >= 1) view.flight = null;
    }
    view.controls.update();
    for (const hook of this.frameHooks) hook(elapsed, view);
    this.renderer.render(view.scene, view.camera);
    view.labels.render(view.scene, view.camera);
  }
}
