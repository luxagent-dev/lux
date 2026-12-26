"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "./motion.tsx";

/*
 * A photograph of a lighthouse at night with a beam that turns.
 *
 * The file holds the picture twice over: the scene without its light, and the light by itself.
 * The shader puts them back together, moves the light, and presses the hero's characters into the
 * surface as a fine grain. The characters only ever nudge the brightness of the photograph.
 */

/** Where the photograph sits: at least this share of the window's width and height, with the lamp at `at`. */
type Fit = {
  width: number;
  height: number;
  px?: number;
  /** share of the width; share of the height, or when negative, rem up from the bottom */
  at: [number, number];
};

export type Photo = {
  image: string;
  aspect: number;
  /** the part kept in the phone file: left, top, right, bottom */
  phoneCrop: [number, number, number, number];
  /** where the lamp is, and the foot of the tower, as shares of the photograph */
  lamp: [number, number];
  foot: number;
  wide: Fit;
  phone: Fit;
  /** how much of the scene is seen without the beam on it, and how much the beam adds */
  night: number;
  lit: number;
  /** how strong the light of the photograph is, and how strong the turning beam */
  own: number;
  beam: number;
  /** the slope of a beam that comes toward the viewer, and of one that goes away */
  lean: [number, number];
  /** right of this share of the width, things stand in front of the beam */
  behind?: number;
  /** how quickly each edge falls into the dark: left, top, right, bottom */
  edges: [number, number, number, number];
};

/** The characters: how wide they are in CSS pixels, and how deep they press, from 0 to 1. */
export type Grain = { size: number; depth: number };

const PHONE = "(max-width: 639px)";
const WIDTHS = [1400, 2000];
const FPS = 30;
/** The browser is late when it leaves this many milliseconds between two frames of its own. */
const LATE = 42;
/** This many milliseconds late in all, and the picture stops where it is. */
const TOO_LATE = 500;
/** Seconds for one full turn. Two beams, so something passes twice as often. */
const TURN = 44;
/** The angle shown with reduced motion. */
const STILL = 2.62;
/** The hero's characters, without its dashes: at this size they join up into stripes. */
const GLYPHS = " .:+xX08S#@";

const VERT = `#version 300 es
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2. - 1., 0., 1.); }`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uPhoto, uGlyphs;
uniform vec4 uCrop, uPlace, uEdges;
uniform vec2 uSize, uCell, uLamp, uLean;
uniform float uTime, uTurn, uText, uLod, uDepth, uAspect, uFoot, uNight, uLit, uOwn, uBeam, uBehind;
out vec4 color;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * .1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}

/** x: the scene without its light. y: the light. Both as they were on the film. */
vec2 photo(vec2 uv, float lod) {
  vec3 c = textureLod(uPhoto, (uv - uCrop.xy) / (uCrop.zw - uCrop.xy), lod).rgb;
  return vec2(.45 * pow((c.r + c.g) * .5, 1.9), c.b * c.b);
}
float edges(vec2 uv) {
  vec4 e = smoothstep(vec4(0.), max(uEdges, vec4(.0001)), vec4(uv.x, uv.y, 1. - uv.x, 1. - uv.y));
  return e.x * e.y * e.z * e.w;
}
/** How closely two directions agree, for either of the two opposite beams. */
float facing(float a, float width) {
  float d = abs(mod(a - uTurn + 1.5708, 3.14159265) - 1.5708);
  return exp(-d * d / (width * width));
}

/** The turning beam: a cone of lit haze, soft at its sides, thinning with distance. */
float cone(vec2 d) {
  float sum = 0.;
  for (int i = 0; i < 2; i++) {
    float a = uTurn + float(i) * 3.14159265;
    float near = sin(a);
    vec2 dir = vec2(cos(a), near > 0. ? near * uLean.x : near * uLean.y);
    float reach = length(dir);
    dir /= reach;
    float along = dot(d, dir);
    if (along <= 0.) continue;
    float across = abs(d.x * dir.y - d.y * dir.x);
    float width = .0022 + along * mix(.045, .105, near * .5 + .5);
    float q = across / width;
    float body = exp(-q * q * 1.3);
    float haze = .72 + .56 * noise(vec2(along * 7. - uTime * .035, q * 1.2 + a * 2.)) * noise(d * 11. + uTime * .02);
    // the light is packed near the lamp and spreads as it goes
    sum += body * haze * (.60 / (1. + along * 20.) + .16 * exp(-along * 3.6)) * smoothstep(.22, .72, reach) * mix(.55, 1., near * .5 + .5);
  }
  return sum;
}

/** x: scene, y: light, z: how close to the lamp */
vec3 expose(vec2 uv, float lod) {
  vec2 p = photo(uv, lod);
  vec2 d = vec2(uv.x - uLamp.x, (uv.y - uLamp.y) / uAspect);
  float r = length(d);

  // where the beam falls on the ground, seen from above and to one side
  vec2 g = vec2(d.x, (uv.y - uFoot) / uAspect);
  float ground = atan(g.y / .52, g.x);
  float falls = facing(ground, .42) * exp(-length(g) * 2.4) * smoothstep(-.02, .03, g.y);
  float air = facing(atan(d.y / (d.y > 0. ? uLean.x : uLean.y), d.x), .62);
  float scene = p.x * (uNight + uLit * falls + uLit * .35 * air * exp(-r * 3.));

  float bulb = exp(-r * r / .00012);
  float light = p.y * mix(uOwn * (.45 + .75 * air), 1.1, bulb) + cone(d) * uBeam * (1. - bulb);
  // rock comes up out of the shadow, foam and white walls hold back
  scene = scene * 2. / (1. + scene * 5.);
  scene += p.x * .5 * exp(-r * 26.);
  light *= 1. - smoothstep(uBehind, uBehind + .07, uv.x);
  float seen = edges(uv);
  return vec3(scene * seen, light * seen, r);
}

/** Dark behind the words, open below them, and nothing at all along the top edge. */
float veil(float y) {
  return mix(.42 * smoothstep(0., uText, y), 1., smoothstep(uText - uSize.y * .02, uText + uSize.y * .16, y));
}
vec3 develop(vec3 e) {
  vec3 cool = mix(vec3(.88, .94, 1.03), vec3(.98, .99, 1.01), smoothstep(0., .5, e.x));
  // gold only at the lamp and in the heart of the beam
  float heart = exp(-e.z * 13.) * smoothstep(.02, .35, e.y);
  vec3 warm = mix(vec3(.86, .92, 1.), vec3(1.05, .76, .38), heart);
  warm = mix(warm, vec3(1.05, .97, .82), smoothstep(.55, 1.1, e.y));
  vec3 c = cool * e.x + warm * e.y;
  // a film curve: the shadows stay deep, the lamp rolls off
  c = 1. - exp(-c * 2.3);
  return c * c * (3. - 2. * c) * .35 + c * .65;
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y);
  vec2 uv = (px - uPlace.xy) / uPlace.zw;
  vec3 c = develop(expose(uv, 0.) * vec3(vec2(veil(px.y)), 1.));

  // the grain. Its character comes from the photograph alone, so it never changes while the light moves
  float col = floor(px.x / uCell.x);
  vec2 drop = vec2(0., mod(col, 2.) * floor(uCell.y * .5));
  vec2 cell = vec2(col, floor((px.y - drop.y) / uCell.y));
  vec2 mid = (cell + .5) * uCell + drop;
  vec2 still = photo((mid - uPlace.xy) / uPlace.zw, uLod);
  float level = pow(clamp(still.x * 2.6 + still.y * 1.3, 0., 1.), .5);
  float count = ${GLYPHS.length.toFixed(1)};
  float index = clamp(floor(level * (count - 1.) + (hash(cell) - .5) * 1.4 + .5), 1., count - 1.);
  vec2 inside = floor(px - drop - cell * uCell);
  vec2 ink = texelFetch(uGlyphs, ivec2(vec2(index * uCell.x, 0.) + inside), 0).rg;

  // brighter on the strokes and darker between them, by as much as it takes to leave the tone alone
  float bright = max(c.r, max(c.g, c.b));
  float bite = uDepth * smoothstep(.035, .30, bright) * (1. - .55 * smoothstep(.80, 1., bright));
  // where the photograph has detail finer than a character, the photograph wins
  vec2 here = photo(uv, 0.);
  float fine = abs(here.x - still.x) / (here.x + still.x + .012);
  bite *= 1. - .85 * smoothstep(.10, .42, fine);
  c *= 1. + bite * (ink.r - ink.g) * 1.6;

  // too fine to see, but it keeps the near-blacks from banding
  c += (hash(gl_FragCoord.xy) - .5) / 255.;
  color = vec4(vec3(4. / 255.) + c * (251. / 255.), 1.);
}`;

/** Red: the characters. Green: how much of its cell each one covers. */
function drawGlyphs(cw: number, ch: number) {
  const c = document.createElement("canvas");
  c.width = cw * GLYPHS.length;
  c.height = ch;
  const x = c.getContext("2d", { willReadFrequently: true })!;
  x.fillRect(0, 0, c.width, ch);
  x.fillStyle = "#fff";
  x.font = `700 ${(cw / 0.6) * 1.04}px "Courier New", Courier, monospace`;
  x.textAlign = "center";
  x.textBaseline = "middle";
  Array.from(GLYPHS).forEach((g, i) =>
    x.fillText(g, (i + 0.5) * cw, ch * 0.54),
  );
  const image = x.getImageData(0, 0, c.width, ch);
  Array.from(GLYPHS).forEach((_, i) => {
    let sum = 0;
    for (let y = 0; y < ch; y++)
      for (let k = 0; k < cw; k++)
        sum += image.data[(y * c.width + i * cw + k) * 4]!;
    for (let y = 0; y < ch; y++)
      for (let k = 0; k < cw; k++)
        image.data[(y * c.width + i * cw + k) * 4 + 1] = sum / (cw * ch);
  });
  return image;
}

/** Returns what draws one frame, or null when the browser cannot. */
function setup(
  canvas: HTMLCanvasElement,
  img: HTMLImageElement,
  photo: Photo,
  grain: Grain,
) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    powerPreference: "low-power",
  });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERT],
    [gl.FRAGMENT_SHADER, FRAG],
  ] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (
      process.env.NODE_ENV !== "production" &&
      !gl.getShaderParameter(s, gl.COMPILE_STATUS)
    )
      console.error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const at = (name: string) => gl.getUniformLocation(program, name);
  const texture = (unit: number, src: TexImageSource, smooth: boolean) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    if (smooth) gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      smooth ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST,
    );
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MAG_FILTER,
      smooth ? gl.LINEAR : gl.NEAREST,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  gl.uniform1i(at("uPhoto"), 0);
  gl.uniform1i(at("uGlyphs"), 1);
  gl.uniform2f(at("uLamp"), ...photo.lamp);
  gl.uniform2f(at("uLean"), ...photo.lean);
  gl.uniform4f(at("uEdges"), ...photo.edges);
  gl.uniform1f(at("uAspect"), photo.aspect);
  gl.uniform1f(at("uFoot"), photo.foot);
  gl.uniform1f(at("uNight"), photo.night);
  gl.uniform1f(at("uLit"), photo.lit);
  gl.uniform1f(at("uOwn"), photo.own);
  gl.uniform1f(at("uBeam"), photo.beam);
  gl.uniform1f(at("uBehind"), photo.behind ?? 2);
  gl.uniform1f(at("uDepth"), grain.depth);
  texture(0, img, true);
  let glyphs: WebGLTexture | null = null;

  const measure = (textEnd: number) => {
    const phone = window.matchMedia(PHONE).matches;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    gl.viewport(0, 0, canvas.width, canvas.height);

    const fit = phone ? photo.phone : photo.wide;
    const pw = Math.max(w * fit.width, h * fit.height, fit.px ?? 0);
    const ph = pw / photo.aspect;
    const x = w * fit.at[0] - pw * photo.lamp[0];
    const y =
      (fit.at[1] < 0 ? h + fit.at[1] * rem : h * fit.at[1]) -
      ph * photo.lamp[1];
    const crop = phone ? photo.phoneCrop : [0, 0, 1, 1];
    // whole device pixels, so the characters stay sharp
    const cw = Math.max(
      3,
      Math.round(grain.size * (phone ? 0.9 : Math.max(1, w / 1700)) * dpr),
    );
    const ch = Math.round(cw * 1.55);

    gl.uniform2f(at("uSize"), canvas.width, canvas.height);
    gl.uniform2f(at("uCell"), cw, ch);
    gl.uniform4f(at("uPlace"), x * dpr, y * dpr, pw * dpr, ph * dpr);
    gl.uniform4f(at("uCrop"), crop[0]!, crop[1]!, crop[2]!, crop[3]!);
    gl.uniform1f(at("uText"), textEnd * dpr);
    gl.uniform1f(
      at("uLod"),
      Math.max(
        0,
        Math.log2((img.naturalWidth / (crop[2]! - crop[0]!) / (pw * dpr)) * cw),
      ),
    );
    gl.deleteTexture(glyphs);
    glyphs = texture(1, drawGlyphs(cw, ch), false);
  };
  const time = at("uTime");
  const turn = at("uTurn");
  const draw = (t: number) => {
    gl.uniform1f(time, t);
    gl.uniform1f(
      turn,
      (((STILL - (t / TURN) * Math.PI * 2) % (Math.PI * 2)) + Math.PI * 2) %
        (Math.PI * 2),
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  return { measure, draw };
}

/**
 * Calls back once the form this picture stands beside is on the screen. While the form loads, its
 * heading is missing or its place is marked busy. Drawing without a graphics card holds the whole
 * page back, so it must not begin before that. Without a form it calls back at once.
 */
function afterForm(box: Element, ready: () => void) {
  const form = box.closest("main")?.querySelector("[data-scene-after]");
  if (!form) {
    ready();
    return () => {};
  }
  let raf = 0;
  let timer = 0;
  const look = () => {
    if (!form.querySelector("h1") || form.querySelector("[aria-busy=true]"))
      return;
    changes.disconnect();
    // the frame that shows the form goes out first
    raf = requestAnimationFrame(() => {
      timer = window.setTimeout(ready);
    });
  };
  const changes = new MutationObserver(look);
  changes.observe(form, {
    subtree: true,
    childList: true,
    attributeFilter: ["aria-busy"],
  });
  look();
  return () => {
    changes.disconnect();
    cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
}

export function PhotoScene({ photo, grain }: { photo: Photo; grain: Grain }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduced = useReducedMotion();
  const [near, setNear] = useState(false);
  const [clear, setClear] = useState(false);
  const [file, setFile] = useState<HTMLImageElement | null>(null);
  const [state, setState] = useState<"waiting" | "drawn" | "plain">("waiting");

  useEffect(() => {
    const io = new IntersectionObserver(
      ([e]) => e!.isIntersecting && setNear(true),
      { rootMargin: "100% 0px" },
    );
    io.observe(boxRef.current!);
    return () => io.disconnect();
  }, []);

  useEffect(() => afterForm(boxRef.current!, () => setClear(true)), []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !file || !clear) return;
    const text = canvas.closest("footer")?.querySelector("[data-scene-text]");
    let view: ReturnType<typeof setup> = null;
    let raf = 0;
    let last = 0;
    let seen = 0;
    let longest = 0;
    let clock = 0;
    let late = 0;
    let visible = false;
    let stopped = false;

    const measure = () => {
      const top = canvas.getBoundingClientRect().top;
      view?.measure(text ? text.getBoundingClientRect().bottom - top : 0);
      view?.draw(clock);
    };
    const start = () => {
      view = setup(canvas, file, photo, grain);
      if (view) measure();
      setState(view ? "drawn" : "plain");
    };
    const tick = (now: number) => {
      raf = 0;
      if (!visible || reduced) return;
      const took = now - last;
      // measured between the screen's own frames, as a 40 Hz screen shows every second one after 50 ms
      longest = Math.max(longest, now - seen);
      seen = now;
      if (took >= 1000 / FPS - 2) {
        // now and then a frame is late; when most are, the last one stays as a still picture
        late = Math.max(0, late + Math.min(longest, 150) - LATE);
        longest = 0;
        if (late > TOO_LATE) {
          stopped = true;
          return;
        }
        // a pause does not make the beam jump
        clock += Math.min(took, 100) / 1000;
        last = now;
        view?.draw(clock);
      }
      raf = requestAnimationFrame(tick);
    };
    const lost = (e: Event) => {
      e.preventDefault();
      view = null;
      setState("plain");
    };

    start();
    const ro = new ResizeObserver(measure);
    ro.observe(canvas);
    if (text) ro.observe(text);
    const io = new IntersectionObserver(([e]) => {
      visible = e!.isIntersecting;
      if (!visible || reduced || stopped || raf) return;
      last = seen = performance.now();
      raf = requestAnimationFrame(tick);
    });
    // time in another tab does not count as a late frame
    const back = () => {
      last = seen = performance.now();
    };
    io.observe(canvas);
    document.addEventListener("visibilitychange", back);
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", start);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", back);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", start);
    };
  }, [file, clear, photo, grain, reduced]);

  return (
    <div
      ref={boxRef}
      aria-hidden="true"
      data-ready={state === "drawn" ? "" : undefined}
      className="pointer-events-none absolute inset-0 -z-10 select-none"
    >
      {near && (
        <picture>
          <source media={PHONE} srcSet={`${photo.image}-phone.webp`} />
          {/* the file is read by the canvas; by itself it only shows, in gray, where WebGL is missing */}
          <img
            alt=""
            fetchPriority="low"
            src={`${photo.image}-2000.webp`}
            srcSet={WIDTHS.map((w) => `${photo.image}-${w}.webp ${w}w`).join(
              ", ",
            )}
            sizes="70vw"
            onLoad={(e) => setFile(e.currentTarget)}
            className={`absolute bottom-0 left-0 h-3/5 w-full object-cover [mask-image:linear-gradient(transparent,#000_60%)] ${state === "plain" ? "opacity-60 grayscale" : "invisible"}`}
          />
        </picture>
      )}
      <canvas
        ref={canvasRef}
        className={`absolute inset-0 size-full transition-opacity duration-700 ${state === "drawn" ? "opacity-100" : "opacity-0"}`}
      />
    </div>
  );
}
