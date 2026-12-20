// WebGL2 compositor: applies adjustment layers to the beauty pass on the GPU and draws the result.

const VS = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const COMMON = `
vec3 toSRGB(vec3 c) {
  c = max(c, vec3(0.0));
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
vec3 fromSRGB(vec3 c) {
  c = max(c, vec3(0.0));
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 rgb2hsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float l = (mx + mn) * 0.5;
  float d = mx - mn;
  if (d < 1e-6) return vec3(0.0, 0.0, l);
  float s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn);
  float h;
  if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
  else h = (c.r - c.g) / d + 4.0;
  return vec3(h / 6.0, s, l);
}
float hue2rgb(float p, float q, float t) {
  t = fract(t);
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}
vec3 hsl2rgb(vec3 hsl) {
  if (hsl.y < 1e-6) return vec3(hsl.z);
  float q = hsl.z < 0.5 ? hsl.z * (1.0 + hsl.y) : hsl.z + hsl.y - hsl.z * hsl.y;
  float p = 2.0 * hsl.z - q;
  return vec3(hue2rgb(p, q, hsl.x + 1.0 / 3.0), hue2rgb(p, q, hsl.x), hue2rgb(p, q, hsl.x - 1.0 / 3.0));
}
`;

// Material colour (SourceColor) is not denoised by Corona and has per-pixel speckle: median 3x3 removes
// outliers, then an edge-preserving blur removes the rest, so recolouring does not add noise.
const SMOOTH_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uSrc;
uniform int uMode;
#define SWAP(a, b) { vec3 t = min(a, b); b = max(a, b); a = t; }
vec3 med9(vec3 p0, vec3 p1, vec3 p2, vec3 p3, vec3 p4, vec3 p5, vec3 p6, vec3 p7, vec3 p8) {
  SWAP(p1, p2) SWAP(p4, p5) SWAP(p7, p8) SWAP(p0, p1) SWAP(p3, p4) SWAP(p6, p7) SWAP(p1, p2) SWAP(p4, p5) SWAP(p7, p8)
  SWAP(p0, p3) SWAP(p5, p8) SWAP(p4, p7) SWAP(p3, p6) SWAP(p1, p4) SWAP(p2, p5) SWAP(p4, p7) SWAP(p4, p2) SWAP(p6, p4) SWAP(p4, p2)
  return p4;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 sz = textureSize(uSrc, 0) - 1;
  if (uMode == 0) {
    vec3 v[9];
    int k = 0;
    for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) v[k++] = texelFetch(uSrc, clamp(p + ivec2(dx, dy), ivec2(0), sz), 0).rgb;
    o = vec4(med9(v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8]), 1.0);
  } else {
    vec3 c0 = texelFetch(uSrc, p, 0).rgb;
    vec3 acc = vec3(0.0);
    float wsum = 0.0;
    for (int dy = -3; dy <= 3; dy++) for (int dx = -3; dx <= 3; dx++) {
      vec3 c = texelFetch(uSrc, clamp(p + ivec2(dx, dy), ivec2(0), sz), 0).rgb;
      vec3 d = c - c0;
      float w = exp(-float(dx * dx + dy * dy) / 8.0) * exp(-dot(d, d) / (0.004 * (dot(c0, c0) + 0.01)));
      acc += c * w;
      wsum += w;
    }
    o = vec4(acc / wsum, 1.0);
  }
}`;

const PASSES_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uIn, uP0, uP1, uP2, uP3, uP4, uP5, uP6, uP7, uAO, uMask, uBS;
uniform float uG0, uG1, uG2, uG3, uG4, uG5, uG6, uG7, uAOk, uOpacity;
uniform bool uUseMask;
${COMMON}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 b = texelFetch(uIn, p, 0);
  // inside a layer only the core of the mask is used: edge pixels mix the object with its neighbours, and a
  // render element (e.g. emission of a lamp next to the wall) must not be cut out of them, it leaves ragged edges
  float m = uUseMask ? smoothstep(0.5, 0.95, texelFetch(uMask, p, 0).r) * uOpacity : 1.0;
  vec3 add = uG0 * texelFetch(uP0, p, 0).rgb + uG1 * texelFetch(uP1, p, 0).rgb + uG2 * texelFetch(uP2, p, 0).rgb + uG3 * texelFetch(uP3, p, 0).rgb;
  add += uG4 * texelFetch(uP4, p, 0).rgb + uG5 * texelFetch(uP5, p, 0).rgb + uG6 * texelFetch(uP6, p, 0).rgb + uG7 * texelFetch(uP7, p, 0).rgb;
  // the strength is applied as a multiplier of the picture: add is a smoothed (denoised) share of the clean beauty,
  // so residual noise of the separate passes is never subtracted from the picture
  vec3 share = clamp(add / max(texelFetch(uBS, p, 0).rgb, vec3(0.02)), vec3(-1.0), vec3(4.0));
  vec3 c = b.rgb * (1.0 + m * share);
  if (uAOk > 0.0) c *= mix(1.0, clamp(lum(texelFetch(uAO, p, 0).rgb), 0.0, 1.0), uAOk * m);
  o = vec4(max(c, vec3(0.0)), b.a);
}`;

/** Whole-picture strength of render elements: gains are (strength - 1) per texture. */
export interface PassUniforms {
  keys: (string | null)[]; // up to 8 texture keys
  gains: number[];
  aoKey: string | null;
  ao: number; // 0..1
}

const COMPOSITE_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uIn, uMask, uAlbedo, uLight, uReflect, uBeautyS, uBeautyO;
uniform bool uPhysical, uHasReflect, uSplit, uColorize, uReplace;
uniform float uHue, uSat, uLightness, uBright, uContrast, uOpacity, uReflGain, uKeep;
uniform vec2 uColorizeHS;
uniform vec3 uReplaceColor, uMeanEnc;
${COMMON}
vec3 adjust(vec3 c, float keep) {
  if (uReplace) {
    vec3 tex = c * (uReplaceColor / max(uMeanEnc, vec3(1e-3)));
    c = mix(uReplaceColor, tex, keep);
  }
  float scale = max(1.0, max(c.r, max(c.g, c.b)));
  c /= scale;
  if (uColorize) {
    c = hsl2rgb(vec3(uColorizeHS.x, uColorizeHS.y, clamp(lum(c), 0.0, 1.0)));
  }
  if (uHue != 0.0 || uSat != 0.0) {
    vec3 hsl = rgb2hsl(clamp(c, 0.0, 1.0));
    hsl.x += uHue / 360.0;
    hsl.y = clamp(uSat >= 0.0 ? hsl.y + (1.0 - hsl.y) * hsl.y * uSat / 100.0 * 1.5 : hsl.y * (1.0 + uSat / 100.0), 0.0, 1.0);
    c = hsl2rgb(hsl);
  }
  if (uLightness > 0.0) c = mix(c, vec3(1.0), uLightness / 100.0);
  else if (uLightness < 0.0) c *= 1.0 + uLightness / 100.0;
  c *= scale;
  if (uBright != 0.0) c *= exp2(uBright / 100.0);
  if (uContrast != 0.0) c = (c - 0.5) * (1.0 + uContrast / 100.0) + 0.5;
  return max(c, vec3(0.0));
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 inC = texelFetch(uIn, p, 0);
  float m = texelFetch(uMask, p, 0).r * uOpacity;
  if (m <= 0.0) { o = inC; return; }
  vec3 res;
  if (uPhysical) {
    vec3 alb = texelFetch(uAlbedo, p, 0).rgb;          // material colour, already denoised (median + bilateral)
    vec3 L = texelFetch(uLight, p, 0).rgb;
    vec3 newAlb = clamp(fromSRGB(adjust(toSRGB(alb), uKeep)), 0.0, 1.0);
    vec3 ratio = clamp(newAlb / max(alb, vec3(0.02)), 0.0, 8.0);
    // diffuse part of the picture: everything except reflections; the detail comes from the clean denoised beauty,
    // so recolouring cannot add noise
    vec3 diffuse = uSplit ? max(inC.rgb - texelFetch(uReflect, p, 0).rgb, vec3(0.0)) : min(alb * L, inC.rgb);
    vec3 diffNew = ratio * diffuse;
    if (uReplace && uKeep < 1.0) {
      // "keep texture" below 100 %: a flat colour lit by the pure lighting element (no material texture in it),
      // so the surface gets the right light and shadow but none of the old texture
      vec3 flatAlb = clamp(fromSRGB(adjust(toSRGB(alb), 0.0)), 0.0, 1.0);
      diffNew = mix(flatAlb * L, diffNew, uKeep);
    }
    res = inC.rgb + diffNew - diffuse;
  } else {
    res = fromSRGB(adjust(toSRGB(inC.rgb), uKeep));
  }
  if (uHasReflect) res += (uReflGain - 1.0) * texelFetch(uReflect, p, 0).rgb;
  o = vec4(mix(inC.rgb, max(res, vec3(0.0)), m), inC.a);
}`;

const DISPLAY_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uImg, uOrig, uMask, uHover;
uniform vec2 uImgSize, uPan;
uniform float uZoom, uCanvasH, uSplit, uExposure, uHighlights, uSat, uContrast;
uniform bool uShowMask, uRawDisplay, uFlipForExport, uHoverOn;
${COMMON}
vec3 tone(vec3 c) {
  c *= uExposure;
  c = mix(c, c / (1.0 + c), uHighlights);
  float l = lum(c);
  c = max(mix(vec3(l), c, 1.0 + uSat), vec3(0.0));
  vec3 e = toSRGB(c);
  e = (e - 0.5) * (1.0 + uContrast) + 0.5;
  return clamp(e, 0.0, 1.0);
}
void main() {
  vec2 frag = vec2(gl_FragCoord.x, uFlipForExport ? gl_FragCoord.y : uCanvasH - gl_FragCoord.y);
  vec2 ip = (frag - uPan) / uZoom;
  if (ip.x < 0.0 || ip.y < 0.0 || ip.x >= uImgSize.x || ip.y >= uImgSize.y) {
    vec2 ch = floor(frag / 12.0);
    float k = mod(ch.x + ch.y, 2.0);
    o = vec4(vec3(0.11 + 0.02 * k), 1.0);
    return;
  }
  vec2 uv = ip / uImgSize;
  bool before = uSplit >= 0.0 && frag.x < uSplit;
  vec4 s = before ? texture(uOrig, uv) : texture(uImg, uv);
  vec3 c = uRawDisplay ? s.rgb : tone(s.rgb);
  if (uShowMask && !before) {
    float m = texture(uMask, uv).r;
    c = mix(c, vec3(1.0, 0.25, 0.55), m * 0.5);
  }
  if (uHoverOn) {
    // blur the coverage (gaussian, sigma 1.6 image px), then draw the 50% iso-line with a constant
    // on-screen width: one smooth contour, independent of the pixel grid and of the shown layer
    const float SG = 1.6;
    float sm = 0.0, ws = 0.0, gx = 0.0, gy = 0.0;
    for (int j = -4; j <= 4; j++) {
      for (int i = -4; i <= 4; i++) {
        vec2 p = vec2(float(i), float(j));
        float w = exp(-dot(p, p) / (2.0 * SG * SG));
        float v = texture(uHover, uv + p / uImgSize).r;
        sm += w * v; ws += w; gx += w * p.x * v; gy += w * p.y * v;
      }
    }
    float m = sm / ws;
    float g = length(vec2(gx, gy)) / (SG * SG * ws);
    float dist = (m - 0.5) / max(g, 0.02) * uZoom;
    float edge = (1.0 - smoothstep(0.5, 1.6, abs(dist))) * smoothstep(0.015, 0.05, g);
    c = mix(c, vec3(1.0), smoothstep(0.3, 0.7, m) * 0.16);
    c = mix(c, vec3(1.0, 0.82, 0.45), edge * 0.9);
  }
  if (uSplit >= 0.0 && abs(frag.x - uSplit) < 1.0) c = vec3(1.0);
  o = vec4(c, 1.0);
}`;

export interface LayerUniforms {
  maskKey: string;
  physical: boolean;
  hue: number;
  saturation: number;
  lightness: number;
  brightness: number;
  contrast: number;
  colorize: boolean;
  colorizeHS: [number, number];
  replace: boolean;
  replaceColor: [number, number, number];
  keep: number;
  reflections: number;
  opacity: number;
  meanEnc: [number, number, number];
  passes?: PassUniforms | null;
}

export interface DisplayOptions {
  zoom: number;
  panX: number;
  panY: number;
  split: number | null;
  showMaskKey: string | null;
  hoverKey?: string | null;
  exposure: number;
  highlights: number;
  saturation: number;
  contrast: number;
  /** View a pass texture instead of the composite. */
  viewKey: string | null;
  rawDisplay: boolean;
}

interface Program {
  prog: WebGLProgram;
  loc: Record<string, WebGLUniformLocation | null>;
}

export class Renderer {
  readonly gl: WebGL2RenderingContext;
  private composite: Program;
  private passes: Program;
  private smooth: Program;
  private display: Program;
  private vao: WebGLVertexArrayObject;
  private textures = new Map<string, WebGLTexture>();
  private ping: { tex: WebGLTexture; fbo: WebGLFramebuffer }[] = [];
  private resultIndex = -1;
  private width = 0;
  private height = 0;
  private emptyMask: WebGLTexture;
  private black: WebGLTexture;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw new Error('WEBGL2');
    this.gl = gl;
    this.composite = this.program(COMPOSITE_FS);
    this.passes = this.program(PASSES_FS);
    this.smooth = this.program(SMOOTH_FS);
    this.display = this.program(DISPLAY_FS);
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    for (const p of [this.composite, this.passes, this.smooth, this.display]) {
      const loc = gl.getAttribLocation(p.prog, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    }
    this.emptyMask = this.tex8(1, 1, new Uint8Array([0]), gl.R8, gl.RED);
    this.black = this.texHalf(1, 1, new Uint16Array([0, 0, 0, 0x3c00]));
  }

  get maxTextureSize(): number {
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE);
  }

  private program(fs: string): Program {
    const gl = this.gl;
    const mk = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, mk(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link');
    const loc: Record<string, WebGLUniformLocation | null> = {};
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i)!;
      loc[info.name] = gl.getUniformLocation(prog, info.name);
    }
    return { prog, loc };
  }

  private texHalf(w: number, h: number, data: Uint16Array | null, mip = false): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (mip && data) gl.generateMipmap(gl.TEXTURE_2D);
    return t;
  }

  private tex8(w: number, h: number, data: Uint8Array, internal: number, format: number, smooth = false): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, smooth ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  /** Prepares buffers for an image of the given size and releases everything else. */
  setSize(w: number, h: number) {
    const gl = this.gl;
    for (const t of this.textures.values()) gl.deleteTexture(t);
    this.textures.clear();
    for (const p of this.ping) {
      gl.deleteTexture(p.tex);
      gl.deleteFramebuffer(p.fbo);
    }
    this.width = w;
    this.height = h;
    this.ping = [0, 1].map(() => {
      const tex = this.texHalf(w, h, null, true);
      const fbo = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fbo };
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.resultIndex = -1;
  }

  hasTexture(key: string) {
    return this.textures.has(key);
  }

  /** Uploads an RGBA half-float texture (pass). */
  setPass(key: string, data: Uint16Array) {
    this.deleteTexture(key);
    this.textures.set(key, this.texHalf(this.width, this.height, data, true));
  }

  /** Uploads a pass and stores a denoised copy of it (median + edge-preserving blur) under `key`. */
  setPassSmoothed(key: string, data: Uint16Array, iterations = 1) {
    const gl = this.gl;
    const raw = this.texHalf(this.width, this.height, data, false);
    const mid = this.texHalf(this.width, this.height, null, false);
    const out = this.texHalf(this.width, this.height, null, false);
    const fbo = gl.createFramebuffer()!;
    const q = this.smooth;
    gl.useProgram(q.prog);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.width, this.height);
    gl.uniform1i(q.loc.uSrc, 0);
    const run = (src: WebGLTexture, dst: WebGLTexture, mode: number) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
      this.bind(0, src, this.black);
      gl.uniform1i(q.loc.uMode, mode);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    run(raw, mid, 0);
    run(mid, out, 1);
    for (let i = 1; i < iterations; i++) {
      run(out, mid, 1);
      run(mid, out, 1);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(raw);
    gl.deleteTexture(mid);
    this.deleteTexture(key);
    this.textures.set(key, out);
  }

  /** Uploads an RGBA8 display-referred texture (e.g. Cryptomatte preview). */
  setDisplayTexture(key: string, data: Uint8Array) {
    this.deleteTexture(key);
    this.textures.set(key, this.tex8(this.width, this.height, data, this.gl.RGBA8, this.gl.RGBA));
  }

  setMask(key: string, data: Uint8Array | null) {
    this.deleteTexture(key);
    if (data) this.textures.set(key, this.tex8(this.width, this.height, data, this.gl.R8, this.gl.RED, true));
  }

  deleteTexture(key: string) {
    const t = this.textures.get(key);
    if (t) this.gl.deleteTexture(t);
    this.textures.delete(key);
  }

  private bind(unit: number, tex: WebGLTexture | undefined, fallback: WebGLTexture) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex ?? fallback);
  }

  /** Binds the passes every layer step needs (units 2-6). */
  private bindStatic() {
    this.bind(2, this.textures.get('albedo'), this.black);
    this.bind(3, this.textures.get('lighting'), this.black);
    this.bind(4, this.textures.get('reflect'), this.black);
    this.bind(5, this.textures.get('beautySmooth'), this.black);
    this.bind(6, this.textures.get('beauty'), this.black);
  }

  private passesActive(p: PassUniforms | null | undefined): boolean {
    if (!p) return false;
    const comp = p.gains.some((g, i) => g !== 0 && !!p.keys[i] && this.textures.has(p.keys[i]!));
    return comp || (p.ao > 0 && !!p.aoKey && this.textures.has(p.aoKey));
  }

  /** One pass of render-element strength: whole picture (mask null) or inside a layer mask. */
  private runPassStep(src: WebGLTexture, dst: { tex: WebGLTexture; fbo: WebGLFramebuffer }, passes: PassUniforms, mask: WebGLTexture | null, opacity: number) {
    const gl = this.gl;
    const q = this.passes;
    gl.useProgram(q.prog);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.width, this.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.uniform1i(q.loc.uIn, 0);
    this.bind(0, src, this.black);
    for (let i = 0; i < 8; i++) {
      const tex = passes.keys[i] ? this.textures.get(passes.keys[i]!) : undefined;
      gl.uniform1i(q.loc[`uP${i}`], i + 1);
      this.bind(i + 1, tex, this.black);
      gl.uniform1f(q.loc[`uG${i}`], tex ? passes.gains[i] ?? 0 : 0);
    }
    const ao = passes.aoKey ? this.textures.get(passes.aoKey) : undefined;
    gl.uniform1i(q.loc.uAO, 9);
    this.bind(9, ao, this.black);
    gl.uniform1f(q.loc.uAOk, ao ? passes.ao : 0);
    gl.uniform1i(q.loc.uMask, 10);
    gl.uniform1i(q.loc.uBS, 11);
    this.bind(11, this.textures.get('beautySmooth') ?? this.textures.get('beauty'), this.black);
    this.bind(10, mask ?? undefined, this.emptyMask);
    gl.uniform1i(q.loc.uUseMask, mask ? 1 : 0);
    gl.uniform1f(q.loc.uOpacity, opacity);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Runs all layers over the beauty pass. Returns false when there is no beauty. */
  runComposite(layers: LayerUniforms[], hasAlbedoLight: boolean, hasReflect: boolean, passes: PassUniforms | null = null): boolean {
    const gl = this.gl;
    const beauty = this.textures.get('beauty');
    if (!beauty) return false;
    let src: WebGLTexture = beauty;
    let idx = 0;
    const usePasses = this.passesActive(passes);
    if (usePasses) {
      this.runPassStep(src, this.ping[idx], passes!, null, 1);
      src = this.ping[idx].tex;
      idx = 1 - idx;
    }
    const p = this.composite;
    gl.useProgram(p.prog);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.width, this.height);
    gl.uniform1i(p.loc.uIn, 0);
    gl.uniform1i(p.loc.uMask, 1);
    gl.uniform1i(p.loc.uAlbedo, 2);
    gl.uniform1i(p.loc.uLight, 3);
    gl.uniform1i(p.loc.uReflect, 4);
    gl.uniform1i(p.loc.uBeautyS, 5);
    gl.uniform1i(p.loc.uBeautyO, 6);
    gl.uniform1i(p.loc.uSplit, hasReflect ? 1 : 0);
    this.bindStatic();

    const active = layers.filter((l) => this.textures.has(l.maskKey));
    if (active.length === 0 && !usePasses) {
      // copy beauty through an identity pass so the result has mipmaps
      active.push({ ...IDENTITY });
    }
    for (const l of active) {
      const dst = this.ping[idx];
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      this.bind(0, src, this.black);
      this.bind(1, this.textures.get(l.maskKey), this.emptyMask);
      gl.uniform1i(p.loc.uPhysical, l.physical && hasAlbedoLight ? 1 : 0);
      gl.uniform1i(p.loc.uHasReflect, hasReflect && l.reflections !== 1 ? 1 : 0);
      gl.uniform1i(p.loc.uColorize, l.colorize ? 1 : 0);
      gl.uniform1i(p.loc.uReplace, l.replace ? 1 : 0);
      gl.uniform1f(p.loc.uHue, l.hue);
      gl.uniform1f(p.loc.uSat, l.saturation);
      gl.uniform1f(p.loc.uLightness, l.lightness);
      gl.uniform1f(p.loc.uBright, l.brightness);
      gl.uniform1f(p.loc.uContrast, l.contrast);
      gl.uniform1f(p.loc.uOpacity, l.opacity);
      gl.uniform1f(p.loc.uReflGain, l.reflections);
      gl.uniform1f(p.loc.uKeep, l.keep);
      gl.uniform2f(p.loc.uColorizeHS, l.colorizeHS[0], l.colorizeHS[1]);
      gl.uniform3fv(p.loc.uReplaceColor, l.replaceColor);
      gl.uniform3fv(p.loc.uMeanEnc, l.meanEnc);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = dst.tex;
      idx = 1 - idx;
      if (l.passes && this.passesActive(l.passes)) {
        this.runPassStep(src, this.ping[idx], l.passes, this.textures.get(l.maskKey)!, l.opacity);
        src = this.ping[idx].tex;
        idx = 1 - idx;
        gl.useProgram(p.prog);
        this.bindStatic();
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.resultIndex = 1 - idx;
    gl.bindTexture(gl.TEXTURE_2D, this.ping[this.resultIndex].tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    return true;
  }

  private drawDisplay(o: DisplayOptions, targetW: number, targetH: number, forExport: boolean) {
    const gl = this.gl;
    const p = this.display;
    gl.useProgram(p.prog);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, targetW, targetH);
    const result = this.resultIndex >= 0 ? this.ping[this.resultIndex].tex : this.textures.get('beauty');
    const viewTex = o.viewKey ? this.textures.get(o.viewKey) : undefined;
    gl.uniform1i(p.loc.uImg, 0);
    gl.uniform1i(p.loc.uOrig, 1);
    gl.uniform1i(p.loc.uMask, 2);
    gl.uniform1i(p.loc.uHover, 3);
    const hoverTex = o.hoverKey && !forExport ? this.textures.get(o.hoverKey) : undefined;
    this.bind(3, hoverTex, this.emptyMask);
    gl.uniform1i(p.loc.uHoverOn, hoverTex ? 1 : 0);
    this.bind(0, viewTex ?? result, this.black);
    this.bind(1, this.textures.get('beauty'), this.black);
    this.bind(2, o.showMaskKey ? this.textures.get(o.showMaskKey) : undefined, this.emptyMask);
    gl.uniform2f(p.loc.uImgSize, this.width, this.height);
    gl.uniform2f(p.loc.uPan, o.panX, o.panY);
    gl.uniform1f(p.loc.uZoom, o.zoom);
    gl.uniform1f(p.loc.uCanvasH, targetH);
    gl.uniform1f(p.loc.uSplit, o.split ?? -1);
    gl.uniform1f(p.loc.uExposure, Math.pow(2, o.exposure));
    gl.uniform1f(p.loc.uHighlights, o.highlights);
    gl.uniform1f(p.loc.uSat, o.saturation);
    gl.uniform1f(p.loc.uContrast, o.contrast);
    gl.uniform1i(p.loc.uShowMask, o.showMaskKey && !forExport ? 1 : 0);
    gl.uniform1i(p.loc.uRawDisplay, viewTex && o.rawDisplay ? 1 : 0);
    gl.uniform1i(p.loc.uFlipForExport, forExport ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  draw(o: DisplayOptions) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.drawDisplay(o, this.canvas.width, this.canvas.height, false);
  }

  /** Renders the full-resolution result to 8-bit RGBA, top row first. */
  exportPixels(o: DisplayOptions): Uint8ClampedArray {
    const gl = this.gl;
    const w = this.width;
    const h = this.height;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    this.drawDisplay({ ...o, zoom: 1, panX: 0, panY: 0, split: null, showMaskKey: null, hoverKey: null, viewKey: null }, w, h, true);
    const out = new Uint8ClampedArray(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    return out;
  }
}

const IDENTITY: LayerUniforms = {
  maskKey: '',
  physical: false,
  hue: 0,
  saturation: 0,
  lightness: 0,
  brightness: 0,
  contrast: 0,
  colorize: false,
  colorizeHS: [0, 0],
  replace: false,
  replaceColor: [0, 0, 0],
  keep: 0,
  reflections: 1,
  opacity: 0,
  meanEnc: [0.5, 0.5, 0.5],
};
