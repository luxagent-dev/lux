import {
  COLUMN,
  LINE,
  POINTER,
  type Flight,
  type Moment,
  PAD,
  PASSED,
  ROW,
  type View,
} from "./code-flight.ts";

/*
 * Draws the flight with WebGL2. The text is drawn once: a layer for each column, with the old
 * version in one channel and the fixed one in the other. After that a frame is one triangle and a
 * few numbers for each line.
 */

/** Pixels of text for each length on the ground, and for the height of a line where the device can hold that. */
const SHARP = 2;
const LINE_HEIGHT = 80;
/** Letters are drawn taller, as they are seen from a low angle. */
const TALL = 2.05;
const FONT_SIZE = 17.4;
/** The widest character with which the longest line still fits its column. */
const WIDEST = (COLUMN - PAD) / LINE;

/** Safari's own font for code is wider than the others, so there it is a little smaller. */
function setFont(context: CanvasRenderingContext2D) {
  const font = (size: number) =>
    `500 ${size}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  context.font = font(FONT_SIZE);
  const width = context.measureText("m").width;
  if (width > WIDEST) context.font = font((FONT_SIZE * WIDEST) / width);
}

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
uniform float middle, travelled, turned, held, charWidth;
uniform vec4 light;      // on the tip of the pointer, and how far it reaches, in CSS pixels
uniform vec4 pointer;    // the tip, its width, and how close it is to the ground
uniform ivec2 grid;      // columns and rows
uniform vec3 page, gold, blue;
uniform sampler2DArray text;
uniform usampler2D look; // for each character: how bright, and whether the fix changes it
uniform sampler2D lines; // for each line: whether it is new, and what is selected
out vec4 color;

const float COLUMN = ${COLUMN}.0;
const float ROW = ${ROW};
const vec2 ARROW[7] = vec2[7](vec2(0.0), vec2(21.5, 19.77), vec2(11.21, 20.05), vec2(17.56, 33.42),
  vec2(14.22, 34.8), vec2(7.74, 21.34), vec2(0.01, 28.47));

/** How far a place is from the arrow, inside it less than nothing. */
float arrow(vec2 p) {
  float d = dot(p, p), side = 1.0;
  for (int i = 0, j = 6; i < 7; j = i, i++) {
    vec2 e = ARROW[j] - ARROW[i], w = p - ARROW[i];
    vec2 b = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
    d = min(d, dot(b, b));
    bvec3 c = bvec3(p.y >= ARROW[i].y, p.y < ARROW[j].y, e.x * w.y > e.y * w.x);
    if (all(c) || all(not(c))) side = -side;
  }
  return side * sqrt(d);
}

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

  int character = clamp(int((inside - ${PAD}.0) / charWidth), 0, ${LINE - 1});
  uvec2 codes = texelFetch(look, ivec2(column * ${LINE} + character, line), 0).rg;

  // A line of a fix is new once the tip of the pointer has left it. What has passed is right, and what
  // comes up a lap later is not yet. Only one of the repeated columns has something wrong. Every
  // other line is the same one for ever.
  bool passed = d + fract(row) * ROW < ${PASSED}.0 + ROW * float(grid.y);
  bool only = x >= 0.0 && x < COLUMN * float(grid.x);
  vec4 now = !only ? vec4(1.0, 0.0, 0.0, 0.0) : passed ? texelFetch(lines, ivec2(column, line), 0) : vec4(0.0);

  vec3 uv = vec3(inside / COLUMN, row / float(grid.y), float(column));
  vec2 perX = vec2(dFdx(x) / COLUMN, dFdx(y) / (ROW * float(grid.y)));
  vec2 perY = vec2(dFdy(x) / COLUMN, dFdy(y) / (ROW * float(grid.y)));
  vec2 ink = textureGrad(text, uv, perX, perY).rg;
  bool fresh = now.x > 0.5;
  float letter = fresh ? ink.g : ink.r;
  uint code = fresh ? codes.g : codes.r;
  float hue = bright(code);
  float changed = only && (code & 4u) != 0u ? 1.0 : 0.0;
  // night, but for the light Lux brings
  vec2 off = (vec2(gl_FragCoord.x / ratio, at.y) - light.xy) / light.zw;
  float pool = exp(-dot(off, off) * 1.4);
  float haze = smoothstep(4.0, 120.0, below);
  float lit = smoothstep(0.1, 0.55, pool);
  vec3 tone = mix(mix(vec3(0.17), vec3(0.40), hue * 0.65), mix(vec3(0.34), vec3(0.94, 0.92, 0.85), hue), lit);
  tone = mix(tone, fresh ? blue : gold, changed);
  // far away the letters are too thin to show their color
  tone *= 1.0 + changed * 1.8 * smoothstep(450.0, 1500.0, d);

  vec3 seen = page;
  float blur = abs(perX.x) * COLUMN;
  float selected = smoothstep(now.y - blur, now.y + blur, inside) * (1.0 - smoothstep(now.z - blur, now.z + blur, inside));
  // it lies under the letters
  seen += gold * 0.2 * selected * held * step(now.y + 0.01, now.z) * (1.0 - letter);
  seen += tone * letter * haze;
  seen += (vec3(0.95, 0.90, 0.79) * 0.03 + mix(gold, blue, turned) * 0.085) * pool;

  // it runs out before the hero does, so there is no edge to see
  seen = mix(page, seen, smoothstep(0.0, 72.0 * unit, size.y / ratio - at.y));

  // The pointer stands on the code: its shadow lies on the ground, closer while it touches a line.
  vec2 on = (vec2(gl_FragCoord.x / ratio, at.y) - pointer.xy) * ${POINTER.width}.0 / pointer.z;
  if (all(greaterThan(on, vec2(-14.0))) && all(lessThan(on, vec2(48.0, 62.0)))) {
    float high = mix(1.0, 0.45, pointer.w);
    float shade = 1.0 - smoothstep(-5.0 * high, 11.0 * high, arrow(on - vec2(5.0, 8.0) * high));
    seen = mix(seen, vec3(0.008), shade * 0.82);
    float edge = arrow(on), soft = 0.5 * ${POINTER.width}.0 / (pointer.z * ratio);
    seen = mix(seen, vec3(0.016, 0.016, 0.024), smoothstep(soft, -soft, edge - 2.415));
    seen = mix(seen, vec3(0.961, 0.647, 0.145), smoothstep(soft, -soft, edge));
  }
  // a grain too fine to see, so the dark does not band
  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  color = vec4(seen + (grain - 0.5) / 255.0, 1.0);
}`;

/** The font decides how far apart the characters are, so the flight is planned with it. */
export function measureCharacter() {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return null;
  setFont(context);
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
  const height = Math.min(
    gl.getParameter(gl.MAX_TEXTURE_SIZE),
    rows * LINE_HEIGHT,
  );
  texture(0, gl.TEXTURE_2D_ARRAY, gl.LINEAR_MIPMAP_LINEAR);
  gl.texStorage3D(
    gl.TEXTURE_2D_ARRAY,
    Math.floor(Math.log2(Math.max(width, height))) + 1,
    gl.RG8,
    width,
    height,
    columns,
  );
  const slant = gl.getExtension("EXT_texture_filter_anisotropic");
  if (slant)
    gl.texParameterf(
      gl.TEXTURE_2D_ARRAY,
      slant.TEXTURE_MAX_ANISOTROPY_EXT,
      Math.min(16, gl.getParameter(slant.MAX_TEXTURE_MAX_ANISOTROPY_EXT)),
    );
  const paper = document.createElement("canvas");
  paper.width = width;
  paper.height = height;
  const pen = paper.getContext("2d");
  if (!pen) return null;
  const rowHeight = height / rows;
  const codes = new Uint8Array(columns * LINE * rows * 2);
  for (let column = 0; column < columns; column++) {
    await rest();
    if (gl.isContextLost()) return null;
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.globalCompositeOperation = "source-over";
    pen.fillStyle = "#000";
    pen.fillRect(0, 0, width, height);
    pen.globalCompositeOperation = "lighter";
    setFont(pen);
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
      height,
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
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, columns, rows);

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
  gl.uniform3f(place("page"), ...channels(colors.page));
  gl.uniform3f(place("gold"), ...channels(colors.gold));
  gl.uniform3f(place("blue"), ...channels(colors.blue));
  set("charWidth", charWidth);
  set("middle", flight.middle);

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
      set("held", moment.held);
      const { pointer } = moment;
      gl.uniform4f(
        place("pointer"),
        pointer.x,
        pointer.y,
        pointer.size,
        pointer.near,
      );
      const { x, y, wide, tall, turned } = moment.light;
      set("turned", turned);
      gl.uniform4f(place("light"), x, y, wide, tall);
      gl.activeTexture(gl.TEXTURE2);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        columns,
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
