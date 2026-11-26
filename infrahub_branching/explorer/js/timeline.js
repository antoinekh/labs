// Branch lanes on a compressed time axis: each tick is a batch of edges written at that time, the playhead is the read time.
import { branchColor, hexCss } from "./lens.js";

const GAP_US = 8 * 60 * 1_000_000;
const GAP_PX = 30;
const LABEL_PX = 136;
const AXIS_PX = 22;

export class Timeline {
  constructor(canvas, graph, { onTime, onBranch }) {
    this.canvas = canvas;
    this.graph = graph;
    this.onTime = onTime;
    this.onBranch = onBranch;
    this.state = { branch: "main", at: graph.endUs };
    this.lanes = graph.branches.map((branch) => branch.name);
    this.#events();
    this.#segments();
    this.hover = null;
    canvas.addEventListener("pointerdown", (event) => this.#down(event));
    canvas.addEventListener("pointermove", (event) => this.#move(event));
    canvas.addEventListener("pointerleave", () => {
      this.hover = null;
      this.draw();
    });
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  #events() {
    const g = this.graph;
    const perStamp = new Int32Array(g.stFrom.length);
    for (let edge = 0; edge < g.M; edge++) perStamp[g.eStamp[edge]]++;
    this.laneOf = new Map(this.lanes.map((name, index) => [name, index]));
    this.events = [];
    for (let stamp = 0; stamp < perStamp.length; stamp++) {
      if (!perStamp[stamp]) continue;
      const lane = this.laneOf.get(g.strings[g.stBranch[stamp]]);
      if (lane === undefined) continue;
      this.events.push({ lane, us: g.stFrom[stamp], count: perStamp[stamp] });
    }
    this.events.sort((a, b) => a.us - b.us);
  }

  #segments() {
    const g = this.graph;
    const times = this.events.map((event) => event.us);
    for (const branch of g.branches) times.push(branch.createdUs, branch.branchedFromUs, branch.mergeUs ?? branch.createdUs);
    times.push(0, g.endUs);
    times.sort((a, b) => a - b);
    const segments = [];
    let start = times[0];
    let previous = times[0];
    for (const time of times) {
      if (time - previous > GAP_US) {
        segments.push([start, previous]);
        start = time;
      }
      previous = time;
    }
    segments.push([start, previous]);
    this.segmentsUs = segments.map(([a, b]) => [a - 20_000_000, b + 20_000_000]);
  }

  resize() {
    // The canvas is sized by CSS; only its backing store follows, so the layout never feeds back into itself.
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(width * ratio));
    this.canvas.height = Math.max(1, Math.round(height * ratio));
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    this.labelPx = width < 560 ? 0 : LABEL_PX;
    // Each active period gets a width that grows with the square root of its length.
    const usable = Math.max(width - this.labelPx - 16 - GAP_PX * (this.segmentsUs.length - 1), 80);
    const weights = this.segmentsUs.map(([a, b]) => Math.sqrt((b - a) / 1e6 + 120));
    const sum = weights.reduce((x, y) => x + y, 0);
    let x = this.labelPx + 8;
    this.segmentsPx = this.segmentsUs.map(([a, b], index) => {
      const w = (weights[index] / sum) * usable;
      const segment = { a, b, x0: x, x1: x + w };
      x += w + GAP_PX;
      return segment;
    });
    this.draw();
  }

  x(us) {
    const segments = this.segmentsPx;
    if (us <= segments[0].a) return segments[0].x0;
    for (let index = 0; index < segments.length; index++) {
      const s = segments[index];
      if (us <= s.b) return s.x0 + ((us - s.a) / (s.b - s.a)) * (s.x1 - s.x0);
      const next = segments[index + 1];
      if (next && us < next.a) return s.x1 + ((us - s.b) / (next.a - s.b)) * GAP_PX;
    }
    return segments[segments.length - 1].x1;
  }

  us(x) {
    const segments = this.segmentsPx;
    if (x <= segments[0].x0) return Math.max(segments[0].a, 0);
    for (let index = 0; index < segments.length; index++) {
      const s = segments[index];
      if (x <= s.x1) return s.a + ((x - s.x0) / (s.x1 - s.x0)) * (s.b - s.a);
      const next = segments[index + 1];
      if (next && x < next.x0) return s.b + ((x - s.x1) / GAP_PX) * (next.a - s.b);
    }
    return this.graph.endUs;
  }

  laneY(index) {
    const usable = this.height - AXIS_PX - 6;
    const step = Math.min(usable / this.lanes.length, 16);
    return AXIS_PX + 4 + step * index + step / 2;
  }

  setState(state) {
    this.state = { ...this.state, ...state };
    this.draw();
  }

  draw() {
    const { canvas, graph: g } = this;
    if (!this.segmentsPx || !this.width) return;
    const context = canvas.getContext("2d");
    context.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    context.clearRect(0, 0, this.width, this.height);
    const font = getComputedStyle(document.body).getPropertyValue("--font-mono") || "monospace";
    context.font = `9.5px ${font}`;
    context.textBaseline = "middle";
    const step = this.laneY(1) - this.laneY(0);

    // Active periods and the breaks between them.
    for (let index = 0; index < this.segmentsPx.length; index++) {
      const s = this.segmentsPx[index];
      context.fillStyle = "rgba(111, 147, 217, 0.05)";
      context.fillRect(s.x0, AXIS_PX - 2, s.x1 - s.x0, this.height - AXIS_PX);
      context.fillStyle = "rgba(170, 186, 220, 0.75)";
      context.textAlign = "left";
      const startLabel = this.#clock(s.a, index === 0 || this.#day(s.a) !== this.#day(this.segmentsPx[index - 1].b));
      if (s.x1 - s.x0 > 70) context.fillText(startLabel, s.x0 + 2, 10);
      else if (s.x1 - s.x0 > 30) context.fillText(this.#clock(s.a, false), s.x0 + 2, 10);
      const next = this.segmentsPx[index + 1];
      if (next) {
        context.strokeStyle = "rgba(170, 186, 220, 0.25)";
        context.setLineDash([2, 3]);
        context.beginPath();
        context.moveTo(s.x1 + GAP_PX / 2, AXIS_PX);
        context.lineTo(s.x1 + GAP_PX / 2, this.height);
        context.stroke();
        context.setLineDash([]);
        context.fillStyle = "rgba(170, 186, 220, 0.5)";
        context.textAlign = "center";
        context.fillText(this.#gap(next.a - s.b), s.x1 + GAP_PX / 2, AXIS_PX - 9 + 12);
      }
    }

    // Lanes: life of each branch, its merge into main, its rebase.
    this.lanes.forEach((name, index) => {
      const branch = g.branchByName.get(name);
      const y = this.laneY(index);
      const color = hexCss(branchColor(g, name));
      const selected = name === this.state.branch;
      if (selected) {
        context.fillStyle = "rgba(255, 255, 255, 0.06)";
        context.fillRect(0, y - step / 2, this.width, step);
      }
      if (this.labelPx) {
        context.textAlign = "right";
        context.fillStyle = selected ? "#ffffff" : "rgba(200, 210, 235, 0.72)";
        context.fillText(name.length > 19 ? `${name.slice(0, 18)}…` : name, this.labelPx - 8, y);
      }
      const start = this.x(branch.createdUs);
      const end = this.x(branch.mergeUs ?? (branch.hierarchy_level === 1 ? g.endUs : g.endUs));
      context.strokeStyle = color;
      context.globalAlpha = branch.status === "MERGED" ? 0.45 : 0.8;
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(start, y);
      context.lineTo(Math.max(end, start + 2), y);
      context.stroke();
      context.globalAlpha = 1;
      context.fillStyle = color;
      context.beginPath();
      context.arc(start, y, 3, 0, Math.PI * 2);
      context.fill();
      if (branch.branchedFromUs - branch.createdUs > 1_000_000) {
        const rx = this.x(branch.branchedFromUs);
        context.save();
        context.translate(rx, y);
        context.rotate(Math.PI / 4);
        context.strokeStyle = "#ffffff";
        context.strokeRect(-3.5, -3.5, 7, 7);
        context.restore();
      }
      if (branch.mergeUs) {
        const mx = this.x(branch.mergeUs);
        const mainY = this.laneY(0);
        context.strokeStyle = color;
        context.globalAlpha = 0.85;
        context.beginPath();
        context.moveTo(mx, y);
        context.bezierCurveTo(mx + 6, y, mx + 6, mainY, mx + 10, mainY);
        context.stroke();
        context.globalAlpha = 1;
        context.fillStyle = color;
        context.beginPath();
        context.arc(mx + 10, mainY, 2.6, 0, Math.PI * 2);
        context.fill();
      }
    });

    // Edge batches: one tick per write time, height on a log scale.
    const bins = new Map();
    for (const event of this.events) {
      const key = `${event.lane}:${Math.round(this.x(event.us))}`;
      bins.set(key, (bins.get(key) ?? 0) + event.count);
    }
    for (const [key, count] of bins) {
      const [lane, x] = key.split(":").map(Number);
      const y = this.laneY(lane);
      const h = Math.min(step * 0.9, 2 + Math.log2(1 + count) * 1.3);
      context.fillStyle = hexCss(branchColor(g, this.lanes[lane]));
      context.globalAlpha = 0.9;
      context.fillRect(x, y - h / 2, 1.4, h);
    }
    context.globalAlpha = 1;

    // Playhead: the read time.
    const px = this.x(this.state.at);
    context.strokeStyle = "#ffffff";
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(px, AXIS_PX - 4);
    context.lineTo(px, this.height);
    context.stroke();
    context.fillStyle = "#ffffff";
    context.beginPath();
    context.moveTo(px - 5, AXIS_PX - 9);
    context.lineTo(px + 5, AXIS_PX - 9);
    context.lineTo(px, AXIS_PX - 2);
    context.fill();

    if (this.hover) {
      const text = `${g.usToIso(this.hover.us, { micro: false }).replace("T", " ").replace("Z", " UTC")}`;
      context.font = `11px ${font}`;
      const w = context.measureText(text).width + 12;
      const hx = Math.min(Math.max(this.hover.x - w / 2, this.labelPx), this.width - w - 2);
      context.fillStyle = "rgba(10, 14, 26, 0.92)";
      context.fillRect(hx, this.height - 20, w, 18);
      context.fillStyle = "#e6ebf5";
      context.textAlign = "left";
      context.fillText(text, hx + 6, this.height - 11);
    }
  }

  #day(us) {
    return this.graph.usToIso(us).slice(0, 10);
  }

  #clock(us, withDay) {
    const iso = this.graph.usToIso(Math.max(us, 0), { micro: false });
    return withDay ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : iso.slice(11, 16);
  }

  #gap(us) {
    const minutes = us / 60e6;
    if (minutes < 90) return `${Math.round(minutes)}m`;
    const hours = minutes / 60;
    return hours < 48 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`;
  }

  #local(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  #laneAt(y) {
    const step = this.laneY(1) - this.laneY(0);
    const index = Math.floor((y - (this.laneY(0) - step / 2)) / step);
    return index >= 0 && index < this.lanes.length ? index : -1;
  }

  #down(event) {
    const { x, y } = this.#local(event);
    if (this.labelPx && x < this.labelPx) {
      const lane = this.#laneAt(y);
      if (lane >= 0) this.onBranch(this.lanes[lane]);
      return;
    }
    this.canvas.setPointerCapture(event.pointerId);
    this.dragging = true;
    this.onTime(this.us(x));
    const up = () => {
      this.dragging = false;
      this.canvas.removeEventListener("pointerup", up);
    };
    this.canvas.addEventListener("pointerup", up);
  }

  #move(event) {
    const { x } = this.#local(event);
    this.canvas.style.cursor = this.labelPx && x < this.labelPx ? "pointer" : "ew-resize";
    if (x < this.labelPx) {
      this.hover = null;
    } else {
      this.hover = { x, us: this.us(x) };
      if (this.dragging) this.onTime(this.hover.us);
    }
    this.draw();
  }
}
