/*
 * Draws a black hole out of characters with WebGL2, in two steps. The first follows light backwards
 * from the eye, four rays for each character: gravity bends them around the hole and through the
 * disk of glowing gas that turns around it. The side of the disk that comes toward the viewer is
 * brighter. The second turns each brightness into a character and a color.
 */

/** Characters across when there is room for them, and the least width of one in CSS pixels, on a phone and elsewhere. */
const ACROSS = 370;
const SMALLEST = [2.7, 4] as const;
const TALL = 1.62;
/** From the thinnest to the fullest. */
const GLYPHS = ".:;-=+ixcoesXS%#8@";

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2. - 1., 0., 1.); }`;

const SCENE = `#version 300 es
precision highp float;
uniform vec2 grid;   // characters across and down
uniform float shape, time;
out vec4 color;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
/** Noise that joins up after \`turn\` steps, once around the hole. */
float noise(vec2 p, float turn) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  float next = mod(i.y + 1., turn);
  i.y = mod(i.y, turn);
  return mix(mix(hash(i), hash(vec2(i.x + 1., i.y)), f.x),
    mix(hash(vec2(i.x, next)), hash(vec2(i.x + 1., next)), f.x), f.y);
}
/** The gas after \`t\` seconds. What is closer to the hole goes around faster. */
float gas(float r, float angle, float t) {
  float u = (angle - t * 3.2 * pow(r, -1.5)) / 6.2831853;
  return .6 * noise(vec2(r * 5.5, u * 14.), 14.) + .4 * noise(vec2(r * 13., u * 30. + 7.), 30.);
}
float disk(vec3 p, vec3 ray) {
  float r = length(p.xz);
  if (r < 2.6 || r > 11.) return 0.;
  // The gas would wind up tighter for ever, so it starts again and again, and one fades into the next.
  const float AGAIN = 26.;
  float angle = atan(p.z, p.x), f = fract(time / AGAIN);
  float streak = smoothstep(.22, .85, mix(gas(r, angle, (f + 1.) * AGAIN), gas(r, angle, f * AGAIN), f));
  float body = pow(2.9 / r, 2.1) * smoothstep(2.6, 3.1, r) * smoothstep(11., 5., r);
  float speed = .40 / sqrt(r - .9);
  float toward = sqrt(1. - speed * speed) / (1. + speed * dot(normalize(vec3(-p.z, 0., p.x)), ray));
  return body * (.12 + 2.5 * streak * streak) * pow(toward, 3.4) * 1.25;
}

void main() {
  vec2 at = (gl_FragCoord.xy / grid - .5) * vec2(1.76, 1.76 / shape) + vec2(0., .028);
  float sum = 0.;
  for (int k = 0; k < 4; k++) {
    vec2 u = at + (vec2(k & 1, k >> 1) - .5) * .5 / grid * vec2(1.76, 1.76 / shape);
    float roll = -.09 + .02 * sin(time * .11), tilt = .105 + .035 * sin(time * .17);
    u = mat2(cos(roll), -sin(roll), sin(roll), cos(roll)) * u;
    vec3 x = 22. * vec3(0., sin(tilt), -cos(tilt));
    vec3 ahead = normalize(-x), right = normalize(cross(vec3(0., 1., 0.), ahead)), up = cross(ahead, right);
    vec3 ray = normalize(ahead * 1.55 + u.x * right + u.y * up);
    vec3 spin = cross(x, ray);
    float bend = -1.5 * dot(spin, spin), light = 0., clear = 1., nearest = 99.;
    bool fell = false;
    for (int i = 0; i < STEPS; i++) {
      float r = length(x);
      nearest = min(nearest, r);
      if (r < 1.02) { fell = true; break; }
      if (r > 30.) break;
      float dt = clamp(.13 * (r - .7), .03, 1.2);
      if (abs(x.y) < 1.5 && r < 13.) dt = min(dt, .28);
      ray += bend * x / pow(r, 5.) * dt;
      vec3 y = x + ray * dt;
      if (x.y * y.y < 0.) {
        float glow = disk(mix(x, y, x.y / (x.y - y.y)), normalize(ray));
        light += clear * glow;
        clear *= 1. - clamp(glow * .9, 0., .75);
      }
      x = y;
    }
    // the thin ring of light that went around the hole
    if (!fell) light += clear * 1.5 * exp(-pow((nearest - 1.5) / .17, 2.)) * (.75 - .35 * sign(u.x) * smoothstep(0., .25, abs(u.x)));
    sum += light;
  }
  color = vec4(vec3(1. - exp(-sum * .25 * 1.75)), 1.);
}`;

const DRAW = `#version 300 es
precision highp float;
uniform sampler2D scene, font;
uniform vec2 grid, cell;
out vec4 color;

vec3 heat(float l) {
  vec3 gray = vec3(.24, .215, .19), brown = vec3(.50, .31, .10), amber = vec3(1., .655, .16), white = vec3(1., .95, .86);
  return l < .22 ? mix(gray * .55, gray, l / .22) : l < .45 ? mix(gray, brown, (l - .22) / .23)
    : l < .74 ? mix(brown, amber, (l - .45) / .29) : mix(amber, white, (l - .74) / .26);
}

void main() {
  vec2 at = floor(gl_FragCoord.xy / cell);
  float l = texelFetch(scene, ivec2(at), 0).r;
  vec2 inside = gl_FragCoord.xy - at * cell;
  float glyph = floor(clamp(pow(l, .8), 0., .999) * ${GLYPHS.length}.);
  float ink = l < .035 ? 0. : texelFetch(font, ivec2(glyph * cell.x + inside.x, cell.y - inside.y), 0).r;
  float glow = 0.;
  for (int y = -3; y <= 3; y++) for (int x = -3; x <= 3; x++) {
    vec2 s = vec2(x, y);
    glow += texture(scene, (gl_FragCoord.xy / cell + s * 2.6) / grid).r * exp(-dot(s, s) * .18);
  }
  color = vec4(vec3(4. / 255.) + heat(l) * ink + vec3(1., .56, .14) * pow(glow / 16., 1.5) * .24, 1.);
}`;

function drawGlyphs(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width * GLYPHS.length;
  canvas.height = height;
  const pen = canvas.getContext("2d")!;
  pen.fillRect(0, 0, canvas.width, height);
  pen.fillStyle = "#fff";
  pen.font = `600 ${height * 0.98}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  Array.from(GLYPHS).forEach((glyph, i) =>
    pen.fillText(glyph, (i + 0.5) * width, height * 0.53),
  );
  return canvas;
}

/** Chrome can say that drawing is fast when the processor does it. The name of the renderer tells. */
function drawsInSoftware(gl: WebGL2RenderingContext) {
  let name = String(gl.getParameter(gl.RENDERER));
  // Chrome and Safari keep the real name apart. Firefox warns when it is asked for that way.
  if (name.startsWith("WebKit")) {
    const real = gl.getExtension("WEBGL_debug_renderer_info");
    if (real) name = String(gl.getParameter(real.UNMASKED_RENDERER_WEBGL));
  }
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

/**
 * Returns what draws one frame, or null when the browser cannot, or not without holding the page
 * back when `quick`.
 */
export async function openHole(canvas: HTMLCanvasElement, quick: boolean) {
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    alpha: false,
    depth: false,
    powerPreference: "low-power",
    failIfMajorPerformanceCaveat: quick,
  });
  if (!gl || (quick && drawsInSoftware(gl))) return null;
  const build = (fragment: string) => {
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    return program;
  };
  const programs = [build(SCENE.replace("STEPS", "150")), build(DRAW)] as const;
  // The page goes on while the graphics card gets ready.
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  while (
    parallel &&
    !gl.isContextLost() &&
    !programs.every((program) =>
      gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR),
    )
  )
    await new Promise((done) => setTimeout(done, 10));
  for (const program of programs)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) console.error(gl.getProgramInfoLog(program));
      return null;
    }
  const [scene, draw] = programs;
  const texture = (unit: number, filter: number) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture;
  };
  const light = texture(0, gl.LINEAR);
  texture(1, gl.NEAREST);
  const frame = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    light,
    0,
  );
  const time = gl.getUniformLocation(scene, "time");
  let across = 0;
  let down = 0;

  return {
    /** Fits the drawing to the canvas. */
    measure() {
      const ratio = Math.min(window.devicePixelRatio || 1, 3);
      const width = Math.round(canvas.clientWidth * ratio);
      const height = Math.round(canvas.clientHeight * ratio);
      if (!width || !height) return;
      canvas.width = width;
      canvas.height = height;
      const smallest = SMALLEST[canvas.clientWidth < 640 ? 0 : 1];
      // whole pixels of the screen, so the characters are sharp
      const cell = Math.round(Math.max(width / ACROSS, smallest * ratio));
      const tall = Math.round(cell * TALL);
      across = Math.ceil(width / cell);
      down = Math.ceil(height / tall);
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        across,
        down,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        drawGlyphs(cell, tall),
      );
      for (const program of programs) {
        gl.useProgram(program);
        gl.uniform2f(gl.getUniformLocation(program, "grid"), across, down);
      }
      gl.uniform1i(gl.getUniformLocation(draw, "font"), 1);
      gl.uniform2f(gl.getUniformLocation(draw, "cell"), cell, tall);
      gl.useProgram(scene);
      gl.uniform1f(gl.getUniformLocation(scene, "shape"), width / height);
    },
    draw(seconds: number) {
      if (!across) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.viewport(0, 0, across, down);
      gl.useProgram(scene);
      gl.uniform1f(time, seconds);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(draw);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    /** Gives the graphics memory back at once. */
    close: () => gl.getExtension("WEBGL_lose_context")?.loseContext(),
  };
}
