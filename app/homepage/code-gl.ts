import {
  COLUMN,
  LINE,
  type Flight,
  type Moment,
  PAD,
  PER_LINE,
  ROW,
  type View,
} from "./code-flight.ts";

/*
 * Draws the flight with WebGL2. The text is drawn once: a layer for each column, with the old
 * version in one channel and the fixed one in the other. After that a frame is one triangle and a
 * few numbers for each line.
 */

/** Pixels of text for each length on the ground, and the height of a layer, which every WebGL2 device can hold. */
const SHARP = 2;
const HEIGHT = 4096;
/** Letters are drawn taller, as they are seen from a low angle. */
const TALL = 2.05;
const TYPE = "500 17.4px ui-monospace, SFMono-Regular, Menlo, monospace";

const VERTEX = `#version 300 es
layout(location = 0) in vec2 corner;
void main() { gl_Position = vec4(corner, 0.0, 1.0); }`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2DArray;
precision highp usampler2D;
uniform vec2 size;       // of the canvas, in its own pixels
uniform float ratio;     // canvas pixels in a CSS pixel
uniform float depth, spread, unit;
uniform float middle, travelled, far, linked, wide, charWidth;
uniform vec2 light;
uniform vec3 link;
uniform ivec2 grid;      // columns and rows
uniform vec3 page, gold, blue;
uniform sampler2DArray text;
uniform usampler2D look; // for each character: how bright, and whether the fix changes it
uniform sampler2D lines;
out vec4 color;

const float COLUMN = ${COLUMN}.0;
const float ROW = ${ROW};
const float FIXED = 1.3;  // seconds after which the old text is gone for good

float bright(uint code) {
  uint shade = code & 3u;
  return shade == 0u ? 0.373 : shade == 1u ? 0.588 : shade == 2u ? 0.745 : 1.0;
}

void main() {
  vec2 at = vec2(gl_FragCoord.x / ratio - size.x / ratio * 0.5, (size.y - gl_FragCoord.y) / ratio);
  float below = at.y / unit;             // the horizon is the top edge
  float d = depth / max(at.y, 0.5);
  float x = at.x / (max(at.y, 0.5) * spread) + middle;
  float y = -(d + travelled);

  float across = mod(x, COLUMN * float(grid.x));
  int column = int(across / COLUMN);
  float inside = across - float(column) * COLUMN;
  float row = mod(y / ROW, float(grid.y));
  int line = min(int(row), grid.y - 1);

  vec4 state = texelFetch(lines, ivec2(column * 2, line), 0);
  vec4 marks = texelFetch(lines, ivec2(column * 2 + 1, line), 0);
  float since = state.x, typed = state.w;

  vec3 uv = vec3(inside / COLUMN, row / float(grid.y), float(column));
  vec2 perX = vec2(dFdx(x) / COLUMN, dFdx(y) / (ROW * float(grid.y)));
  vec2 perY = vec2(dFdy(x) / COLUMN, dFdy(y) / (ROW * float(grid.y)));
  vec2 ink = textureGrad(text, uv, perX, perY).rg;
  int character = clamp(int((inside - ${PAD}.0) / charWidth), 0, ${LINE - 1});
  uvec2 codes = texelFetch(look, ivec2(column * ${LINE} + character, line), 0).rg;
  bool wasChanged = (codes.r & 4u) != 0u, isChanged = (codes.g & 4u) != 0u;

  // the old text until it is deleted, then the new text as far as it is typed
  float done = step(FIXED, since);
  bool editing = (wasChanged || isChanged) && since > -0.5 && since < FIXED;
  if (editing) done = step(inside, typed);
  if (editing && wasChanged) ink.r *= state.z;
  bool fresh = done > 0.5;
  float letter = fresh ? ink.g : ink.r;
  float hue = bright(fresh ? codes.g : codes.r);
  float changed = (fresh ? isChanged : wasChanged) ? 1.0 : 0.0;
  float found = smoothstep(-0.28, -0.06, since);

  // night, but for the light Lux brings
  vec2 off = vec2((x - light.x) / wide, (d - light.y) / 270.0);
  float pool = exp(-dot(off, off) * 1.4);
  float haze = smoothstep(4.0, 120.0, below);
  float lit = max(smoothstep(0.1, 0.55, pool), changed * found);
  vec3 tone = mix(mix(vec3(0.17), vec3(0.40), hue * 0.65), mix(vec3(0.34), vec3(0.94, 0.92, 0.85), hue), lit);
  vec3 mark = mix(gold, blue, done);
  bool comment = abs(hue - 0.745) < 0.06;
  if (!comment) mark = mix(mark, vec3(0.74, 0.86, 0.93), done * smoothstep(1.5, 2.3, since));
  tone = mix(tone, mark, changed * found);
  if (typed >= 0.0) tone += changed * done * exp(-max(typed - inside, 0.0) / 70.0) * vec3(0.3, 0.32, 0.3);

  vec3 seen = page;
  // the selection
  seen = mix(seen, gold * 0.62, step(marks.x, x) * step(x, marks.y) * smoothstep(0.49, 0.45, abs(fract(row) - 0.5)) * haze * 0.62);
  seen += tone * letter * haze;
  // the caret
  seen = mix(seen, vec3(0.80, 0.93, 1.0), smoothstep(3.6, 2.2, abs(inside - marks.z)) * step(abs(fract(row) - 0.5), 0.42) * haze);
  seen += vec3(0.95, 0.90, 0.79) * pool * 0.03 * haze;
  seen += mix(gold, blue, smoothstep(0.4, 0.8, since)) * found * pow(max(0.0, sin(3.14159 * inside / COLUMN)), 1.5)
    * exp(-pow((state.y + fract(row) * marks.w - 0.5) / 0.3, 2.0)) * (1.0 - smoothstep(1.5, 2.2, since)) * 0.085 * haze;

  // the line that joins the two halves of the first bug
  if (link.z >= 0.0) {
    float rows = float(grid.y);
    float near = abs(mod(row - link.z + rows * 0.5, rows) - rows * 0.5) * ROW;
    float drawn = (1.0 - smoothstep(1.2, 1.2 + fwidth(d), near)) * step(link.x, across)
      * step(across, mix(link.x, link.y, smoothstep(-0.24, -0.02, linked)));
    seen = mix(seen, mix(gold, blue, smoothstep(0.36, 0.6, linked)),
      drawn * step(-0.25, linked) * (1.0 - smoothstep(1.3, 1.8, linked)) * haze * 0.9);
  }

  // far ahead, more bugs turn from gold to blue
  vec2 cell = vec2(floor(x / COLUMN), floor((d + far) / (6.0 * ROW)));
  float pick = fract(sin(dot(cell, vec2(41.3, 289.1))) * 9137.7);
  float turn = 1500.0 + fract(pick * 71.0) * 500.0;
  float glint = step(0.80, pick) * smoothstep(turn + 320.0, turn + 260.0, d) * smoothstep(turn - 420.0, turn - 160.0, d);
  seen += mix(blue, gold, smoothstep(turn - 40.0, turn + 40.0, d)) * glint * letter * 0.75 * smoothstep(4.0, 60.0, below);

  // it runs out before the hero does, so there is no edge to see
  seen = mix(page, seen, smoothstep(0.0, 72.0 * unit, size.y / ratio - at.y));
  // a grain too fine to see, so the dark does not band
  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  color = vec4(seen + (grain - 0.5) / 255.0, 1.0);
}`;

/** The font decides how far apart the characters are, so the flight is planned with it. */
export function measureCharacter() {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return null;
  context.font = TYPE;
  return context.measureText("m").width;
}

const channels = (color: string) =>
  [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];

export type Colors = { page: string; gold: string; blue: string };

/**
 * Prepares the drawing on `canvas`, or returns null where that can't be done. `rest` is called
 * between the steps, so the page can answer someone who is already using it.
 */
export async function openScene(
  canvas: HTMLCanvasElement,
  flight: Flight,
  colors: Colors,
  rest: () => Promise<void>,
) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    powerPreference: "low-power",
  });
  const program = gl?.createProgram();
  if (!gl || !program) return null;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  const { columns, rows, charWidth } = flight;

  const texture = (unit: number, target: number, filter: number) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, gl.createTexture());
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(
      target,
      gl.TEXTURE_MAG_FILTER,
      filter === gl.NEAREST ? gl.NEAREST : gl.LINEAR,
    );
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  };

  const width = COLUMN * SHARP;
  texture(0, gl.TEXTURE_2D_ARRAY, gl.LINEAR_MIPMAP_LINEAR);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 11, gl.RG8, width, HEIGHT, columns);
  const slant = gl.getExtension("EXT_texture_filter_anisotropic");
  if (slant)
    gl.texParameterf(
      gl.TEXTURE_2D_ARRAY,
      slant.TEXTURE_MAX_ANISOTROPY_EXT,
      Math.min(16, gl.getParameter(slant.MAX_TEXTURE_MAX_ANISOTROPY_EXT)),
    );
  const paper = document.createElement("canvas");
  paper.width = width;
  paper.height = HEIGHT;
  const pen = paper.getContext("2d");
  if (!pen) return null;
  const rowHeight = HEIGHT / rows;
  const codes = new Uint8Array(columns * LINE * rows * 2);
  for (let column = 0; column < columns; column++) {
    await rest();
    if (gl.isContextLost()) return null;
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.globalCompositeOperation = "source-over";
    pen.fillStyle = "#000";
    pen.fillRect(0, 0, width, HEIGHT);
    pen.globalCompositeOperation = "lighter";
    pen.font = TYPE;
    pen.textBaseline = "middle";
    [flight.before, flight.after].forEach((ground, version) => {
      pen.fillStyle = version ? "#0f0" : "#f00";
      ground[column]!.forEach((line, row) => {
        pen.setTransform(
          SHARP,
          0,
          0,
          (TALL * rowHeight) / ROW,
          PAD * SHARP,
          (row + 0.5) * rowHeight,
        );
        for (const { text, at, shade, changed } of line) {
          pen.fillText(text, at * charWidth, 0);
          for (let i = at; i < at + text.length; i++)
            codes[(row * columns * LINE + column * LINE + i) * 2 + version] =
              shade + (changed ? 4 : 0);
        }
      });
    });
    gl.activeTexture(gl.TEXTURE0);
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      0,
      0,
      column,
      width,
      HEIGHT,
      1,
      gl.RG,
      gl.UNSIGNED_BYTE,
      paper,
    );
  }
  paper.width = paper.height = 0;
  await rest();
  if (gl.isContextLost()) return null;
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);

  texture(1, gl.TEXTURE_2D, gl.NEAREST);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RG8UI,
    columns * LINE,
    rows,
    0,
    gl.RG_INTEGER,
    gl.UNSIGNED_BYTE,
    codes,
  );
  texture(2, gl.TEXTURE_2D, gl.NEAREST);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, columns * 2, rows);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    if (!gl.isContextLost()) console.error(gl.getProgramInfoLog(program));
    return null;
  }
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

  const places = new Map<string, WebGLUniformLocation | null>();
  const place = (name: string) => {
    if (!places.has(name))
      places.set(name, gl.getUniformLocation(program, name));
    return places.get(name)!;
  };
  const set = (name: string, value: number) => gl.uniform1f(place(name), value);
  gl.uniform1i(place("text"), 0);
  gl.uniform1i(place("look"), 1);
  gl.uniform1i(place("lines"), 2);
  gl.uniform2i(place("grid"), columns, rows);
  gl.uniform3f(place("link"), ...flight.link);
  gl.uniform3f(place("page"), ...channels(colors.page));
  gl.uniform3f(place("gold"), ...channels(colors.gold));
  gl.uniform3f(place("blue"), ...channels(colors.blue));
  set("middle", flight.middle);
  set("charWidth", charWidth);

  return {
    draw(moment: Moment, view: View, height: number, ratio: number) {
      const w = Math.round(view.width * ratio);
      const h = Math.round(height * ratio);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
      }
      gl.uniform2f(place("size"), w, h);
      set("ratio", ratio);
      set("depth", view.depth);
      set("spread", view.spread);
      set("unit", view.unit);
      set("travelled", moment.travelled);
      set("far", moment.far);
      set("linked", moment.link);
      set("wide", moment.light.wide);
      gl.uniform2f(place("light"), moment.light.x, moment.light.ahead);
      gl.activeTexture(gl.TEXTURE2);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        columns * (PER_LINE / 4),
        rows,
        gl.RGBA,
        gl.FLOAT,
        moment.lines,
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    /** Gives the graphics memory back at once. */
    close: () => gl.getExtension("WEBGL_lose_context")?.loseContext(),
  };
}
export type Scene = NonNullable<Awaited<ReturnType<typeof openScene>>>;
