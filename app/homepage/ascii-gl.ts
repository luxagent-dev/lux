/**
 * A character grid drawn on the graphics card. One full-size quad: the shader finds the cell each
 * pixel belongs to, lights it, and looks the character up in a small picture of the alphabet.
 * The script side only sets a few numbers per frame, so it stays smooth on a slow processor.
 */

export type Box = { x: number; y: number; w: number; h: number };

/** Everything in CSS pixels, relative to the hero. */
export type Stage = {
  w: number;
  h: number;
  dpr: number;
  /** design unit, the same as --u in globals.css */
  u: number;
  wide: boolean;
  cw: number;
  ch: number;
  cols: number;
  rows: number;
  ox: number;
  /** headline, text and button together */
  copy: Box;
  /** the headline alone, and the text with the button below it */
  title: Box;
  rest: Box;
  /** what can be seen of each of them: the lines of text without the empty space beside them, and the button */
  ink: Box[];
  /** lower edge of the fixed navigation */
  nav: number;
};

export type Frame = {
  t: number;
  dt: number;
  reduced: boolean;
  set: (name: string, ...v: number[]) => void;
  /** sends the grid again after a change */
  upload: () => void;
  /** sends the small grid of the window that opens on the code, whose characters are cx by cy device pixels */
  uploadCode: (
    data: Uint8Array,
    cols: number,
    rows: number,
    cx: number,
    cy: number,
  ) => void;
};

export type Scene = {
  fragment: string;
  glyphs: string;
  /** Four bytes per cell: glyph, strength, and two for the scene. */
  layout?: (s: Stage) => Uint8Array;
  frame: (s: Stage, f: Frame) => void;
};

const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 outColor;
uniform vec2 uRes, uCell, uCellPx, uDim;
uniform float uOx, uDpr, uTime, uN;
uniform vec4 uTitle, uRest;
uniform sampler2D uAtlas, uLarge, uText;
uniform highp usampler2D uGrid, uCode;
/* the page color, #040404 */
const vec3 BG = vec3(4.0 / 255.0);
const vec3 BLUE = vec3(0.373, 0.706, 0.890);
const vec3 GOLD = vec3(0.929, 0.761, 0.420);
float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
/* 0 behind the headline, text and button, 1 well away from them */
float calm(vec2 p, vec2 soft) {
  vec2 a = max(abs(p - uTitle.xy) - uTitle.zw, 0.0) / soft;
  vec2 b = max(abs(p - uRest.xy) - uRest.zw, 0.0) / soft;
  return smoothstep(0.0, 1.0, length(a)) * smoothstep(0.0, 1.0, length(b));
}
/* css pixel position of this fragment, from the top left */
vec2 here() { return vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / uDpr; }
/* the cell this fragment is in, and its center */
ivec2 cellAt(out vec2 mid, out ivec2 inner) {
  vec2 px = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) - vec2(uOx, 0.0);
  vec2 c = floor(px / uCellPx);
  inner = ivec2(px - c * uCellPx);
  mid = (c * uCellPx + uCellPx * 0.5 + vec2(uOx, 0.0)) / uDpr;
  return ivec2(c);
}
float glyph(float i, ivec2 inner) {
  return texelFetch(uAtlas, ivec2(int(i) * int(uCellPx.x), 0) + inner, 0).r;
}
/* the same at twice the size; part says which quarter of the character this cell shows */
float glyphLarge(float i, ivec2 inner, ivec2 part) {
  ivec2 cell = ivec2(uCellPx);
  return texelFetch(uLarge, ivec2(int(i) * cell.x * 2, 0) + part * cell + inner, 0).r;
}
/* a grain of noise under one level of brightness, so the dark gradients do not band; none where there is nothing to hide */
vec4 finish(vec3 c, float grain) { return vec4(c + grain * (hash(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5) / 255.0, 1.0); }
`;

const VERT = `#version 300 es
layout(location = 0) in vec2 corner;
void main() { gl_Position = vec4(corner, 0.0, 1.0); }`;

/** Decoration must never take the page down: if anything goes wrong at the start, the hero stays black. */
export function mountAscii(
  host: HTMLElement,
  reduced: boolean,
  scene: Scene,
): () => void {
  try {
    return mount(host, reduced, scene);
  } catch (error) {
    console.error(error);
    host.querySelector("canvas")?.remove();
    return () => {};
  }
}

function mount(host: HTMLElement, reduced: boolean, scene: Scene): () => void {
  const section = host.closest("section") ?? host;
  const canvas = document.createElement("canvas");
  canvas.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;display:block";
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    powerPreference: "low-power",
  });
  // without WebGL the hero is simply black, and everything in it still reads
  if (!gl) return () => {};
  host.append(canvas);

  let program: WebGLProgram | null = null;
  let atlas: WebGLTexture | null = null;
  let large: WebGLTexture | null = null;
  let grid: WebGLTexture | null = null;
  let text: WebGLTexture | null = null;
  let lines: WebGLTexture | null = null;
  let places = new Map<string, WebGLUniformLocation | null>();
  let stage: Stage | null = null;
  let data: Uint8Array = new Uint8Array(4);
  let raf = 0;
  let last = 0;
  let t = 0;
  let visible = false;
  let lost = false;
  let drawn = "";
  let typed = "";

  const set = (name: string, ...v: number[]) => {
    if (!places.has(name))
      places.set(name, gl.getUniformLocation(program!, name));
    const at = places.get(name) ?? null;
    if (v.length === 1) gl.uniform1f(at, v[0]!);
    else if (v.length === 2) gl.uniform2f(at, v[0]!, v[1]!);
    else if (v.length === 3) gl.uniform3f(at, v[0]!, v[1]!, v[2]!);
    else gl.uniform4f(at, v[0]!, v[1]!, v[2]!, v[3]!);
  };
  const upload = () => {
    if (!stage) return;
    gl.activeTexture(gl.TEXTURE1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8UI,
      stage.cols,
      stage.rows,
      0,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_BYTE,
      data,
    );
  };

  const alphabet = (unit: number, w: number, h: number, ink = 0) => {
    const pic = document.createElement("canvas");
    pic.width = w * scene.glyphs.length;
    pic.height = h;
    const ctx = pic.getContext("2d")!;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, pic.width, pic.height);
    ctx.fillStyle = "#fff";
    ctx.font = `${(w / 0.6).toFixed(2)}px "Courier New", Courier, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = ink;
    Array.from(scene.glyphs).forEach((ch, i) => {
      ctx.fillText(ch, (i + 0.5) * w, h * 0.54);
      if (ink) ctx.strokeText(ch, (i + 0.5) * w, h * 0.54);
    });
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pic);
  };
  const uploadCode = (
    cells: Uint8Array,
    cols: number,
    rows: number,
    cx: number,
    cy: number,
  ) => {
    if (stage && typed !== `${cx}x${cy}`) {
      typed = `${cx}x${cy}`;
      // small and to be read, so a little stronger than the shop
      alphabet(3, cx, cy, stage.dpr * 0.45);
    }
    gl.activeTexture(gl.TEXTURE4);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8UI,
      cols,
      rows,
      0,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_BYTE,
      cells,
    );
  };

  const texture = (unit: number) => {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
      gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
    return tex;
  };

  const build = () => {
    places = new Map();
    program = gl.createProgram();
    for (const [type, src] of [
      [gl.VERTEX_SHADER, VERT],
      [gl.FRAGMENT_SHADER, HEAD + scene.fragment],
    ] as const) {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost())
        console.error(gl.getShaderInfoLog(sh));
      gl.attachShader(program, sh);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    // one triangle that covers everything
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    atlas = texture(0);
    grid = texture(1);
    large = texture(2);
    text = texture(3);
    lines = texture(4);
    uploadCode(new Uint8Array(4), 1, 1, 1, 1);
    gl.uniform1i(gl.getUniformLocation(program, "uAtlas"), 0);
    gl.uniform1i(gl.getUniformLocation(program, "uGrid"), 1);
    gl.uniform1i(gl.getUniformLocation(program, "uLarge"), 2);
    gl.uniform1i(gl.getUniformLocation(program, "uText"), 3);
    gl.uniform1i(gl.getUniformLocation(program, "uCode"), 4);
  };

  const measure = () => {
    const box = host.getBoundingClientRect();
    if (!box.width || !box.height || lost) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = box.width;
    const h = box.height;
    // Ask what the styles ask. window.innerWidth is not the same: on a phone it grows when anything on the page sticks out.
    const from = (px: number) =>
      window.matchMedia(`(min-width: ${px}px)`).matches;
    const wide = from(1024);
    const u = wide ? Math.min(w / 1440, h / 1024) : 0.767;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    // Characters grow slower than the headline and never get tiny: a bigger window shows more, not just larger.
    const size = u > 0.9 ? 0.9 + (u - 0.9) * 0.35 : Math.max(u, 0.76);
    // whole device pixels, so every character is sharp
    const cx = Math.max(4, Math.round(9.6 * size * dpr));
    const cy = Math.max(7, Math.round(16 * size * dpr));
    const cols = Math.ceil(canvas.width / cx / 2) * 2;
    const rows = Math.ceil(canvas.height / cy);
    const ox = Math.round((canvas.width - cols * cx) / 2);

    const rel = (els: Element[]): Box => {
      const r = els.map((el) => el.getBoundingClientRect());
      const x = Math.min(...r.map((b) => b.left)) - box.left;
      const y = Math.min(...r.map((b) => b.top)) - box.top;
      return {
        x,
        y,
        w: Math.max(...r.map((b) => b.right)) - box.left - x,
        h: Math.max(...r.map((b) => b.bottom)) - box.top - y,
      };
    };
    const h1 = section.querySelector("h1");
    const mid: Box = { x: w * 0.25, y: h * 0.45, w: w * 0.5, h: h * 0.3 };
    const title = h1 ? rel([h1]) : mid;
    const rest = h1?.nextElementSibling
      ? rel([...section.querySelectorAll("h1 ~ *")])
      : title;
    const copy = h1?.parentElement ? rel([...h1.parentElement.children]) : mid;
    const seen = (el: Element) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return rel([
        el.matches("a, button") ? el : (range as unknown as Element),
      ]);
    };
    const ink = h1
      ? [...section.querySelectorAll("h1, h1 ~ *")].map(seen)
      : [mid];
    const nav =
      parseFloat(getComputedStyle(document.documentElement).fontSize) *
      (from(768) ? 5 : 4);
    stage = {
      w,
      h,
      dpr,
      u,
      wide,
      cw: cx / dpr,
      ch: cy / dpr,
      cols,
      rows,
      ox: ox / dpr,
      copy,
      title,
      rest,
      ink,
      nav,
    };

    if (drawn !== `${cx}x${cy}`) {
      drawn = `${cx}x${cy}`;
      alphabet(0, cx, cy);
      alphabet(2, cx * 2, cy * 2);
    }

    data = scene.layout?.(stage) ?? new Uint8Array(cols * rows * 4);
    upload();
    gl.viewport(0, 0, canvas.width, canvas.height);
    set("uRes", canvas.width, canvas.height);
    set("uCellPx", cx, cy);
    set("uCell", cx / dpr, cy / dpr);
    set("uDim", cols, rows);
    set("uOx", ox);
    set("uDpr", dpr);
    set("uN", scene.glyphs.length);
    const middle = (b: Box) => [b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2];
    set("uTitle", ...middle(title));
    set("uRest", ...middle(rest));
  };

  const draw = (dt: number) => {
    if (!stage || lost) return;
    set("uTime", reduced ? 0 : t);
    scene.frame(stage, { t, dt, reduced, set, upload, uploadCode });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const tick = (now: number) => {
    raf = 0;
    if (!visible) return;
    // time stands still off screen
    const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
    last = now;
    t += dt;
    draw(dt);
    raf = requestAnimationFrame(tick);
  };
  /** With reduced motion the one picture drawn for each size is enough. */
  const start = () => {
    if (reduced || !visible || raf) return;
    last = 0;
    raf = requestAnimationFrame(tick);
  };

  const onLost = (e: Event) => {
    e.preventDefault();
    lost = true;
  };
  const onRestored = () => {
    lost = false;
    drawn = "";
    typed = "";
    build();
    measure();
    draw(0);
  };

  build();
  measure();
  draw(0);
  const ro = new ResizeObserver(() => {
    try {
      measure();
      draw(0);
      canvas.style.visibility = "";
    } catch (error) {
      // no drawing at this size, but the page and the next size are fine
      console.error(error);
      canvas.style.visibility = "hidden";
      stage = null;
    }
  });
  ro.observe(host);
  const h1 = section.querySelector("h1");
  if (h1) ro.observe(h1);
  const io = new IntersectionObserver(([e]) => {
    visible = e!.isIntersecting;
    start();
  });
  io.observe(host);
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);
  return () => {
    visible = false;
    cancelAnimationFrame(raf);
    ro.disconnect();
    io.disconnect();
    canvas.removeEventListener("webglcontextlost", onLost);
    canvas.removeEventListener("webglcontextrestored", onRestored);
    for (const tex of [atlas, large, grid, text, lines]) gl.deleteTexture(tex);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    canvas.remove();
  };
}
