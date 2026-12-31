import { EXTENT, RANKS } from "../shared/roads.ts";
import type { Route } from "../engine/protocol.ts";
import * as S from "./shaders.ts";

export interface Camera {
  /** World point at the centre of the canvas. */
  x: number;
  y: number;
  /** CSS pixels per world unit. */
  k: number;
}

export interface Dot {
  x: number;
  y: number;
  flare: number;
  alpha: number;
}

export interface Frame {
  /** Seconds into the burn, or -1 when nothing burns. */
  burn: number;
  reveal: number;
  ember: number;
  fade: number;
  dots: Dot[];
}

interface Program {
  id: WebGLProgram;
  u: Record<string, WebGLUniformLocation>;
}
interface Target {
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  w: number;
  h: number;
}
interface Roads {
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  count: number;
  rank: number;
  x: number;
  y: number;
  born: number;
}

/** colour, opacity and width in reference pixels, by road rank */
const ROAD: [number, number, number, number, number][] = [
  [72, 32, 28, 1, 1.6],
  [64, 28, 26, 1, 1.1],
  [55, 24, 23, 1, 1],
  [50, 21, 22, 1, 1],
];
const FADE_IN = 700; // ms for newly arrived streets
const SETTLED = 6; // seconds of cooling after which a street stops changing
const GLOW = 600; // reach of the reveal glow in reference pixels
const HALO = 150; // reach of the halo that stays on the route afterwards
/**
 * Glow strength by blur size in CSS pixels, fitted to the falloff measured in the
 * reference: a tight halo plus a haze that still tints the ground 150 px away.
 */
const HAZE: [number, number][] = [[2, 0.22], [4, 0.18], [8, 0.17], [16, 0.2], [32, 0.28], [64, 0.6], [128, 1.6]];
const LONGEST = 0.75; // seconds a single street can take to burn

export class Renderer {
  gl!: WebGL2RenderingContext;
  private readonly canvas: HTMLCanvasElement;
  private linking: [string, WebGLProgram][] = [];
  private p: Record<"map" | "fire" | "field" | "soften" | "core" | "gather" | "down" | "up" | "final" | "dot", Program> = {} as never;
  /** Shaders compile in the background; nothing can be drawn before this is true. */
  ready = false;
  private deep = false;
  private parallel = false;
  private empty!: WebGLVertexArrayObject;

  private map!: Target; // unexplored streets
  private cold!: Target; // streets that finished cooling
  private live!: Target; // streets still changing
  private bloom: Target[] = [];
  private blur: Target[] = [];
  private near!: Target; // distance to the route, as drawn
  private field!: Target; // the same, with creases smoothed out

  private roads: Roads[] = [];
  private fireVao!: WebGLVertexArrayObject;
  private fireBuffer: WebGLBuffer | null = null;
  private route: Route | null = null;
  private coreVao!: WebGLVertexArrayObject;
  private coreBuffer!: WebGLBuffer;
  private thinVao!: WebGLVertexArrayObject;
  private thinBuffer!: WebGLBuffer;
  private frozen = 0; // instances already in the cold layer
  private cool = 1;

  private cam: Camera = { x: 0, y: 0, k: 0.01 };
  private camPx: [number, number, number] = [0, 0, 1];
  private mapStale = true;
  private fieldStale = true;
  private reach = GLOW;
  private cssW = 1;
  private cssH = 1;
  private dpr = 1;
  /** Resolution multiplier, lowered when the GPU cannot keep up. */
  scale = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  /** Creates the WebGL context, which blocks for a while when the GPU process is cold. */
  start(): void {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL2 unavailable");
    this.gl = gl;
    this.setup();
  }

  /** Creates every GL object. Runs again after a lost context is restored. */
  setup(): void {
    const { gl } = this;
    // Without float targets, 10-bit colour still avoids visible banding.
    this.deep = !!gl.getExtension("EXT_color_buffer_float") || !!gl.getExtension("EXT_color_buffer_half_float");
    this.parallel = !!gl.getExtension("KHR_parallel_shader_compile");
    this.ready = false;
    this.linking = [];

    gl.disable(gl.DITHER);
    this.empty = gl.createVertexArray();
    this.fireVao = gl.createVertexArray();
    this.fireBuffer = null;
    this.coreVao = gl.createVertexArray();
    this.coreBuffer = gl.createBuffer();
    this.thinVao = gl.createVertexArray();
    this.thinBuffer = gl.createBuffer();
    for (const [vao, buffer] of [[this.coreVao, this.coreBuffer], [this.thinVao, this.thinBuffer]] as const) {
      // Consecutive points of one polyline serve as both ends of each segment.
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 8, 0);
      gl.vertexAttribDivisor(0, 1);
    }
    this.roads = [];
    this.route = null;
    this.bloom = [];
    this.blur = [];
    this.map = this.cold = this.live = this.near = this.field = undefined!;
    if (this.cssW > 1) this.allocate();
  }

  /**
   * Queues every program. Comes after anything that waits for the GPU process, such as
   * creating targets, because that would otherwise wait for the compiler too.
   */
  private compile(): void {
    const { gl } = this;
    // Start every compile before waiting on any, so drivers can run them in parallel.
    const src = {
      map: [S.mapVs, S.mapFs], fire: [S.fireVs, S.fireFs], field: [S.fieldVs, S.fieldFs],
      soften: [S.quadVs, S.softenFs], core: [S.fieldVs, S.coreFs], gather: [S.quadVs, S.gatherFs], down: [S.quadVs, S.downFs],
      up: [S.quadVs, S.upFs], final: [S.quadVs, S.finalFs], dot: [S.dotVs, S.dotFs],
    } as const;
    this.linking = Object.entries(src).map(([name, [vs, fs]]) => {
      const id = gl.createProgram();
      for (const [type, text] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
        const sh = gl.createShader(type)!;
        gl.shaderSource(sh, text);
        gl.compileShader(sh);
        gl.attachShader(id, sh);
      }
      gl.linkProgram(id);
      return [name, id];
    });
  }

  /** Collects finished programs without ever stalling the page on the compiler. */
  private link(): boolean {
    const { gl } = this;
    const COMPLETION_STATUS = 0x91b1;
    if (this.parallel && this.linking.some(([, id]) => !gl.getProgramParameter(id, COMPLETION_STATUS))) return false;
    for (const [name, id] of this.linking) {
      if (!gl.getProgramParameter(id, gl.LINK_STATUS)) {
        if (gl.isContextLost()) return false;
        const logs = gl.getAttachedShaders(id)!.map((s) => gl.getShaderInfoLog(s));
        throw new Error(`${name}: ${gl.getProgramInfoLog(id)} ${logs.join(" ")}`);
      }
      const u: Program["u"] = {};
      const n = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) as number;
      for (let i = 0; i < n; i++) {
        const key = gl.getActiveUniform(id, i)!.name;
        u[key] = gl.getUniformLocation(id, key)!;
      }
      this.p[name as keyof Renderer["p"]] = { id, u };
    }
    return (this.ready = true);
  }

  resize(cssW: number, cssH: number, dpr: number): void {
    this.cssW = cssW;
    this.cssH = cssH;
    // Beyond about 2.5K the extra pixels cost far more than they show.
    const budget = Math.sqrt(3_700_000 / (cssW * cssH));
    this.dpr = Math.min(dpr, 2.5, Math.max(budget, 1));
    if (this.gl) this.allocate();
  }

  setScale(scale: number): void {
    this.scale = scale;
    this.allocate();
  }

  private target(old: Target | undefined, w: number, h: number, format: "color" | "light" | "field"): Target {
    const { gl } = this;
    if (old) {
      gl.deleteTexture(old.tex);
      gl.deleteFramebuffer(old.fb);
    }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const internal =
      format === "color" ? gl.RGBA8 : !this.deep ? gl.RGB10_A2 : format === "field" ? gl.R16F : gl.R11F_G11F_B10F;
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (this.deep && format !== "color" && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.deep = false;
      return this.target({ tex, fb, w, h }, w, h, format);
    }
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fb, w, h };
  }

  private allocate(): void {
    const px = this.dpr * this.scale;
    const w = Math.max(1, Math.round(this.cssW * px));
    const h = Math.max(1, Math.round(this.cssH * px));
    if (this.map && this.map.w === w && this.map.h === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.map = this.target(this.map, w, h, "color");
    this.cold = this.target(this.cold, w, h, "color");
    this.live = this.target(this.live, w, h, "color");
    // The glow is smooth and its core is drawn separately, so a coarse field is enough.
    const coarse = 4 * Math.max(1, px);
    this.near = this.target(this.near, Math.ceil(w / coarse), Math.ceil(h / coarse), "field");
    this.field = this.target(this.field, Math.ceil(w / coarse), Math.ceil(h / coarse), "field");
    // Bloom levels run from about 2 to 128 CSS pixels per texel at any pixel density.
    const base = px > 1.4 ? 4 : 2;
    let i = 0;
    for (let d = base; d <= 128 * Math.max(1, px); d *= 2, i++) {
      const bw = Math.max(1, Math.ceil(w / d));
      const bh = Math.max(1, Math.ceil(h / d));
      this.bloom[i] = this.target(this.bloom[i], bw, bh, "light");
      this.blur[i] = this.target(this.blur[i], bw, bh, "light");
    }
    for (const list of [this.bloom, this.blur])
      for (const t of list.splice(i)) {
        this.gl.deleteTexture(t.tex);
        this.gl.deleteFramebuffer(t.fb);
      }
    this.look(this.cam);
    if (!this.linking.length) this.compile();
  }

  /** Moves the camera. Cached layers are redrawn on the next frame. */
  look(cam: Camera): void {
    this.cam = { ...cam };
    const px = this.dpr * this.scale;
    const k = cam.k * px;
    this.camPx = [(this.cssW * px) / 2 - cam.x * k, (this.cssH * px) / 2 - cam.y * k, k];
    this.mapStale = true;
    this.fieldStale = true;
    this.frozen = 0;
  }

  /** Same as look(), but free when the camera has not moved. */
  follow(cam: Camera): void {
    if (cam.x !== this.cam.x || cam.y !== this.cam.y || cam.k !== this.cam.k) this.look(cam);
  }

  /** Reference pixels to device pixels. Small screens get slightly finer lines. */
  private get px(): number {
    return this.dpr * this.scale * Math.max(0.72, Math.min(1.25, Math.sqrt(this.cssW * this.cssH) / 1440));
  }

  addRoads(x: number, y: number, rank: number, seg: Uint16Array<ArrayBuffer>, now: number): void {
    const { gl } = this;
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, seg, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.UNSIGNED_SHORT, false, 8, 0);
    gl.vertexAttribDivisor(0, 1);
    this.roads.push({ vao, buffer, count: seg.length / 4, rank: Math.min(rank, RANKS - 1), x, y, born: now });
  }

  clearRoads(): void {
    for (const r of this.roads) {
      this.gl.deleteBuffer(r.buffer);
      this.gl.deleteVertexArray(r.vao);
    }
    this.roads = [];
    this.mapStale = true;
    this.setRoute(null);
  }

  setRoute(route: Route | null): void {
    const { gl } = this;
    this.route = route;
    this.frozen = 0;
    this.fieldStale = true;
    if (!route) return;
    // Shorter burns cool faster, so the bright rim keeps the same proportions.
    this.cool = Math.max(1, Math.min(2, 15 / route.end));
    if (this.fireBuffer) gl.deleteBuffer(this.fireBuffer);
    this.fireBuffer = gl.createBuffer();
    gl.bindVertexArray(this.fireVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.fireBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, route.data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribDivisor(0, 1);
    gl.vertexAttribDivisor(1, 1);
    for (const [buffer, points] of [[this.coreBuffer, route.path], [this.thinBuffer, route.thin]] as const) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
    }
  }

  /** True while streets are still fading in and need another frame. */
  get settling(): boolean {
    return this.roads.length > 0 && performance.now() - this.roads.at(-1)!.born < FADE_IN + 50;
  }

  private use(p: Program, into: Target | null): void {
    const { gl } = this;
    gl.useProgram(p.id);
    gl.bindFramebuffer(gl.FRAMEBUFFER, into ? into.fb : null);
    const w = into ? into.w : this.canvas.width;
    const h = into ? into.h : this.canvas.height;
    gl.viewport(0, 0, w, h);
    if (p.u.uSize) gl.uniform2f(p.u.uSize, w, h);
  }

  private bind(p: Program, name: string, unit: number, t: Target): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(p.u[name]!, unit);
  }

  private wipe(t: Target, r: number, g: number, b: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.clearColor(r, g, b, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * MAX blending only ever brightens, so streets fading in are drawn over the previous
   * frame's texture; finished ones are never touched again until the camera moves.
   */
  private drawMap(now: number): void {
    const { gl } = this;
    const all = this.mapStale;
    if (all) this.wipe(this.map, 18 / 255, 3 / 255, 12 / 255);
    this.mapStale = false;
    const p = this.p.map;
    let ready = false;
    const [ox, oy, k] = this.camPx;
    const size = EXTENT * k;
    for (const r of this.roads) {
      const age = now - r.born;
      if (!all && age > FADE_IN + 50) continue;
      const left = r.x * size + ox;
      const top = r.y * size + oy;
      if (left > this.map.w || top > this.map.h || left + size < 0 || top + size < 0) continue;
      if (!ready) {
        ready = true;
        this.use(p, this.map);
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.MAX);
        gl.uniform3f(p.u.uCam!, ox, oy, k);
      }
      const [red, green, blue, alpha, width] = ROAD[r.rank]!;
      const half = Math.max(0.5, (width * this.px) / 2);
      const t = Math.min(1, Math.max(0, age / FADE_IN));
      gl.uniform2f(p.u.uTile!, r.x * EXTENT, r.y * EXTENT);
      gl.uniform1f(p.u.uHalf!, half);
      gl.uniform4f(p.u.uColor!, red / 255, green / 255, blue / 255, alpha * t * (2 - t));
      gl.bindVertexArray(r.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, r.count);
    }
    gl.disable(gl.BLEND);
  }

  /** Instances that ignited before a moment. */
  private litBy(t: number): number {
    const { t0, count } = this.route!;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (t0[mid]! <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private burn(into: Target, from: number, to: number, time: number): void {
    const { gl } = this;
    if (to <= from) return;
    const p = this.p.fire;
    this.use(p, into);
    gl.uniform3f(p.u.uCam!, ...this.camPx);
    gl.uniform1f(p.u.uTime!, time);
    gl.uniform1f(p.u.uSpan!, this.route!.span);
    gl.uniform1f(p.u.uCool!, this.cool);
    gl.uniform1f(p.u.uPx!, this.px);
    gl.bindVertexArray(this.fireVao);
    // WebGL2 has no base instance, so the draw window is set through the pointers.
    gl.bindBuffer(gl.ARRAY_BUFFER, this.fireBuffer);
    gl.vertexAttribPointer(0, 4, gl.UNSIGNED_SHORT, false, 16, from * 16);
    gl.vertexAttribPointer(1, 3, gl.UNSIGNED_SHORT, false, 16, from * 16 + 8);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, to - from);
    gl.disable(gl.BLEND);
  }

  private drawFire(time: number): void {
    if (this.frozen === 0) this.wipe(this.cold, 0, 0, 0);
    const done = this.litBy(time - SETTLED / this.cool - LONGEST);
    if (done > this.frozen) {
      // Far-future time: these streets are drawn in their final colour, once.
      this.burn(this.cold, this.frozen, done, 1e4);
      this.frozen = done;
    }
    this.wipe(this.live, 0, 0, 0);
    this.burn(this.live, this.frozen, this.litBy(time), time);
    this.drawBloom();
  }

  private drawBloom(): void {
    const { gl } = this;
    const { bloom, blur } = this;
    const last = bloom.length - 1;
    gl.bindVertexArray(this.empty);
    const g = this.p.gather;
    this.use(g, bloom[0]!);
    this.bind(g, "uA", 0, this.cold);
    this.bind(g, "uB", 1, this.live);
    // Four bilinear taps cover the whole 2x2 or 4x4 source block exactly.
    const reach = this.map.w / bloom[0]!.w > 3 ? 1 : 0.5;
    gl.uniform2f(g.u.uStep!, reach / this.map.w, reach / this.map.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 3);
    const d = this.p.down;
    for (let i = 1; i <= last; i++) {
      this.use(d, bloom[i]!);
      this.bind(d, "uA", 0, bloom[i - 1]!);
      gl.uniform2f(d.u.uStep!, 1 / bloom[i - 1]!.w, 1 / bloom[i - 1]!.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 3);
    }
    const u = this.p.up;
    const weigh = (i: number, at: WebGLUniformLocation) => {
      const size = this.map.w / bloom[i]!.w / this.px;
      let w = HAZE[0]![1];
      for (const [s, v] of HAZE) if (size >= s * 0.7) w = v;
      gl.uniform3f(at, w, w * 0.42, w * 0.08);
    };
    let wide = bloom[last]!;
    for (let i = last - 1; i >= 0; i--) {
      this.use(u, blur[i]!);
      this.bind(u, "uA", 0, bloom[i]!);
      this.bind(u, "uB", 1, wide);
      gl.uniform2f(u.u.uStep!, 1 / wide.w, 1 / wide.h);
      weigh(i, u.u.uNear!);
      if (i === last - 1) weigh(last, u.u.uFar!);
      else gl.uniform3f(u.u.uFar!, 1, 1, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 3);
      wide = blur[i]!;
    }
  }

  private drawField(): void {
    const { gl } = this;
    this.fieldStale = false;
    this.wipe(this.near, 0, 0, 0);
    const p = this.p.field;
    this.use(p, this.near);
    const s = this.field.w / this.map.w;
    const [ox, oy, k] = this.camPx;
    gl.uniform3f(p.u.uCam!, ox * s, oy * s, k * s);
    gl.uniform1f(p.u.uHalf!, this.reach * this.px * s);
    gl.bindVertexArray(this.thinVao);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.route!.thin.length / 2 - 1);
    gl.disable(gl.BLEND);
    const q = this.p.soften;
    this.use(q, this.field);
    this.bind(q, "uA", 0, this.near);
    gl.uniform2f(q.u.uTexel!, 1 / this.near.w, 1 / this.near.h);
    gl.uniform1f(q.u.uHalf!, this.reach * this.px * s);
    gl.bindVertexArray(this.empty);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 3);
  }

  /**
   * Draws one hidden frame of everything: drivers finish compiling a shader the first
   * time it is used with a given target, and that must not happen during the reveal.
   */
  warm(now: number): void {
    if (!this.route || !this.ready) return;
    this.draw(now, { burn: 0.001, reveal: 1, ember: 0.5, fade: 1, dots: [{ x: 0, y: 0, flare: 1, alpha: 0 }] });
    this.burn(this.cold, 0, 1, -1);
  }

  draw(now: number, f: Frame): void {
    const { gl } = this;
    if (!this.map || gl.isContextLost() || (!this.ready && !this.link())) return;
    this.drawMap(now);
    const fire = this.route !== null && f.burn >= 0;
    if (fire) this.drawFire(f.burn);
    const trail = this.route !== null && f.reveal + f.ember > 0;
    // Panning redraws the field, so only pay for the wide glow while it can be seen.
    if (trail && (this.fieldStale || (f.reveal > 0 && this.reach < GLOW))) {
      this.reach = f.reveal > 0 ? GLOW : HALO;
      this.drawField();
    }

    const p = this.p.final;
    this.use(p, null);
    this.bind(p, "uMap", 0, this.map);
    this.bind(p, "uCold", 1, this.cold);
    this.bind(p, "uLive", 2, this.live);
    this.bind(p, "uBloom", 3, this.blur[0] ?? this.map);
    this.bind(p, "uField", 4, this.field);
    gl.uniform1f(p.u.uFire!, fire ? 1 : 0);
    gl.uniform1f(p.u.uReveal!, trail ? f.reveal : 0);
    gl.uniform1f(p.u.uEmber!, trail ? f.ember : 0);
    gl.uniform1f(p.u.uRadius!, this.reach);
    gl.uniform1f(p.u.uFade!, f.fade);
    gl.bindVertexArray(this.empty);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (trail) {
      const c = this.p.core;
      this.use(c, null);
      gl.uniform3f(c.u.uCam!, ...this.camPx);
      gl.uniform1f(c.u.uHalf!, (3 - 0.8 * f.ember) * this.px);
      const a = Math.max(f.reveal, f.ember * 0.9) * f.fade;
      gl.uniform4f(c.u.uColor!, a, (0.99 - 0.05 * f.ember) * a, (0.98 - 0.35 * f.ember) * a, a);
      gl.bindVertexArray(this.coreVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.route!.path.length / 2 - 1);
    }
    if (f.dots.length) {
      const d = this.p.dot;
      this.use(d, null);
      gl.bindVertexArray(this.empty);
      gl.uniform1f(d.u.uPx!, this.px);
      const [ox, oy, k] = this.camPx;
      for (const dot of f.dots) {
        gl.uniform2f(d.u.uAt!, dot.x * k + ox, dot.y * k + oy);
        gl.uniform1f(d.u.uReach!, (dot.flare > 0 ? 170 : 30) * this.px);
        gl.uniform1f(d.u.uFlare!, dot.flare);
        gl.uniform1f(d.u.uAlpha!, dot.alpha * f.fade);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }
    gl.disable(gl.BLEND);
  }
}
