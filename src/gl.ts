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

// Geometric dirt: how much each pixel sits in a corner, from the world positions and normals of the render.
// For sample points around the pixel, the part that rises above the pixel's tangent plane (and is near it) occludes.
// Output: 1 = clean, lower = darker. Pixels without geometry (sky) stay clean.
const DIRT_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uPos, uNrm;
uniform float uR, uReach, uBias, uK;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 sz = textureSize(uPos, 0);
  vec3 P = texelFetch(uPos, p, 0).rgb;
  vec3 nr = texelFetch(uNrm, p, 0).rgb * 2.0 - 1.0;
  if (length(P) < 1e-3 || abs(length(nr) - 1.0) > 0.25) { o = vec4(1.0); return; }
  vec3 N = normalize(nr);
  float rot = hash(gl_FragCoord.xy) * 6.2831853;
  float occ = 0.0, cnt = 0.0;
  for (int k = 0; k < 16; k++) {
    float r = uReach * sqrt((float(k) + 0.5) / 16.0);
    float th = float(k) * 2.39996 + rot;
    ivec2 q = p + ivec2(round(vec2(cos(th), sin(th)) * r));
    if (q.x < 0 || q.y < 0 || q.x >= sz.x || q.y >= sz.y) continue;
    vec3 Q = texelFetch(uPos, q, 0).rgb;
    if (length(Q) < 1e-3) continue;
    vec3 V = Q - P;
    float d = length(V);
    if (d < 1e-4) continue;
    float c = dot(N, V) / d;
    occ += max(c - uBias, 0.0) * (1.0 - smoothstep(0.0, uR, d));
    cnt += 1.0;
  }
  float a = cnt > 0.0 ? occ / cnt : 0.0;
  o = vec4(vec3(clamp(1.0 - uK * a, 0.0, 1.0)), 1.0);
}`;

// Removes the relief of the old covering from a lighting / reflection element inside the surface mask.
// Mode 0: border pixels mixed with other objects take the value of the nearest clean pixels of the surface.
// Mode 1: median over a 3x3 grid with a growing step removes thin joints.
// Mode 2: edge-preserving blur removes weak relief and grain; shadows are much stronger than it and stay.
const CLEAN_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uSrc, uMask;
uniform int uMode, uStep;
uniform float uRange;
#define SWAP(a, b) { vec3 t = min(a, b); b = max(a, b); a = t; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 sz = textureSize(uSrc, 0) - 1;
  vec4 c0 = texelFetch(uSrc, p, 0);
  if (uMode == 0) {
    if (texelFetch(uMask, p, 0).r > 0.97) { o = vec4(c0.rgb, 1.0); return; }
    vec4 acc = vec4(0.0);
    for (int dy = -4; dy <= 4; dy++) for (int dx = -4; dx <= 4; dx++) {
      ivec2 q = clamp(p + ivec2(dx, dy), ivec2(0), sz);
      float w = step(0.97, texelFetch(uMask, q, 0).r) * exp(-float(dx * dx + dy * dy) / 3.0);
      acc += w * vec4(texelFetch(uSrc, q, 0).rgb, 1.0);
    }
    o = acc.a > 0.0 ? vec4(acc.rgb / acc.a, 1.0) : vec4(c0.rgb, 0.0);
    return;
  }
  if (c0.a < 0.5) { o = c0; return; }
  if (uMode == 2) {
    float l0 = log(dot(c0.rgb, vec3(1.0)) + 1e-3);
    vec4 acc = vec4(0.0);
    for (int dy = -2; dy <= 2; dy++) for (int dx = -2; dx <= 2; dx++) {
      vec4 s = texelFetch(uSrc, clamp(p + ivec2(dx, dy) * uStep, ivec2(0), sz), 0);
      float d = (log(dot(s.rgb, vec3(1.0)) + 1e-3) - l0) / uRange;
      acc += vec4(s.rgb, 1.0) * step(0.5, s.a) * exp(-float(dx * dx + dy * dy) / 3.0 - d * d);
    }
    o = vec4(acc.rgb / acc.a, 1.0);
    return;
  }
  vec3 v[9];
  int k = 0;
  for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
    vec4 s = texelFetch(uSrc, clamp(p + ivec2(dx, dy) * uStep, ivec2(0), sz), 0);
    v[k++] = s.a > 0.5 ? s.rgb : c0.rgb;
  }
  SWAP(v[1], v[2]) SWAP(v[4], v[5]) SWAP(v[7], v[8]) SWAP(v[0], v[1]) SWAP(v[3], v[4]) SWAP(v[6], v[7]) SWAP(v[1], v[2]) SWAP(v[4], v[5]) SWAP(v[7], v[8])
  SWAP(v[0], v[3]) SWAP(v[5], v[8]) SWAP(v[4], v[7]) SWAP(v[3], v[6]) SWAP(v[1], v[4]) SWAP(v[2], v[5]) SWAP(v[4], v[7]) SWAP(v[4], v[2]) SWAP(v[6], v[4]) SWAP(v[4], v[2])
  o = vec4(v[4], 1.0);
}`;

// Draws the material colour of the new covering: boards laid out on the surface in real millimetres.
// Result: rgb = linear colour, a = 1 - joint coverage.
const COVER_FS = `#version 300 es
precision highp float;
precision highp int;
out vec4 o;
uniform sampler2D uTex, uMask, uPlane;
uniform mat3 uH[6];         // per face: (pixel - centre, 1) -> surface, mm (homogeneous)
uniform vec2 uCenter[6];
uniform vec3 uEdge[24];     // 4 per face: a*u + b*v + c = distance to the corner with another face, mm
uniform int uEdgeN[6];
uniform vec2 uOff, uBoard, uTexMM; // board: length, width; texture: along the grain, across
uniform float uAngle, uShift, uGap, uGapDark, uVar;
uniform int uLayout;        // 0 sheet, 1 plank, 2 herringbone, 3 chevron, 4 tile
int face;
uniform bool uGrainX;       // grain runs along the picture's x axis
float hash(ivec2 p, int s) {
  uint h = uint(p.x) * 0x8da6b343u ^ uint(p.y) * 0xd8163841u ^ uint(s) * 0xcb1ab31fu;
  h ^= h >> 16; h *= 0x7feb352du; h ^= h >> 15; h *= 0x846ca68bu; h ^= h >> 16;
  return float(h >> 8) / 16777216.0;
}
vec2 surf(vec2 px) { vec3 q = uH[face] * vec3(px - uCenter[face], 1.0); return q.xy / q.z; }
// share of the footprint fw (mm) covered by a joint whose axis is d mm away
float joint(float d, float fw) {
  float a = max(d - fw * 0.5, -uGap * 0.5), b = min(d + fw * 0.5, uGap * 0.5);
  return clamp((b - a) / max(fw, 1e-4), 0.0, 1.0);
}
vec3 tex(vec2 st, vec2 sx, vec2 sy) { // along, across (mm)
  vec2 uv = st / uTexMM, ux = sx / uTexMM, uy = sy / uTexMM;
  return uGrainX ? textureGrad(uTex, uv, ux, uy).rgb : textureGrad(uTex, uv.yx, ux.yx, uy.yx).rgb;
}
vec4 cover(vec2 q, vec2 dx, vec2 dy) {
  float L = uBoard.x, W = uBoard.y;
  if (uLayout == 0) return vec4(tex(vec2(q.x, uGrainX ? uTexMM.y - q.y : q.y), dx, dy), 1.0);
  ivec2 id = ivec2(0);
  vec2 st = vec2(0.0), dir = vec2(1.0, 0.0);
  float len = L, dEnd = 1e6;
  vec2 endN = vec2(1.0, 0.0);
  if (uLayout == 4) {
    vec2 c = floor(q / uBoard);
    id = ivec2(c);
    st = q - c * uBoard;
    dEnd = min(st.x, L - st.x);
  } else if (uLayout == 1) {
    float row = floor(q.y / W);
    float sh = uShift < 0.0 ? hash(ivec2(int(row), 7), 3) : fract(row * uShift);
    float x = q.x + sh * L, col = floor(x / L);
    id = ivec2(int(col), int(row));
    st = vec2(x - col * L, q.y - row * W);
    dEnd = min(st.x, L - st.x);
  } else if (uLayout == 2) {
    float k0 = floor((q.x - q.y) / (2.0 * L) + 0.5);
    for (int j = -1; j <= 1; j++) {
      float k = k0 + float(j);
      float i = floor((q.y + k * L) / W);
      float s = q.x - i * W - k * L;
      if (s >= 0.0 && s < L) { id = ivec2(int(i) * 2, int(k)); st = vec2(s, q.y + k * L - i * W); dir = vec2(1.0, 0.0); break; }
      i = floor((q.x - k * L) / W) + 1.0;
      s = q.y - i * W + k * L;
      if (s >= 0.0 && s < L) { id = ivec2(int(i) * 2 + 1, int(k)); st = vec2(s, i * W + k * L - q.x); dir = vec2(0.0, 1.0); break; }
    }
    endN = dir;
    dEnd = min(st.x, L - st.x);
  } else {
    const float C45 = 0.70710678;
    float C = L * C45, H = W / C45;
    float col = floor(q.x / C), lx = q.x - col * C;
    bool ev = mod(col, 2.0) < 0.5;
    float y = ev ? q.y - lx : q.y + lx - C;
    float row = floor(y / H);
    id = ivec2(int(col), int(row));
    float t = (y - row * H) * C45;
    dir = ev ? vec2(C45, C45) : vec2(C45, -C45);
    st = vec2(lx / C45 + (ev ? t : W - t), t);
    len = L + W;
    dEnd = min(lx, C - lx);
  }
  vec2 nrm = vec2(-dir.y, dir.x);
  vec2 sx = vec2(dot(dx, dir), dot(dx, nrm)), sy = vec2(dot(dy, dir), dot(dy, nrm));
  float dSide = min(st.y, W - st.y);
  if (uLayout == 4) st.y = W - st.y; // pictures are stored top row first
  float g = max(joint(dSide, abs(sx.y) + abs(sy.y)), joint(dEnd, abs(dot(dx, endN)) + abs(dot(dy, endN))));
  if (hash(id, 5) > 0.5) { st = vec2(len, W) - st; sx = -sx; sy = -sy; }
  // every board is cut from its own place of the sheet; when the picture is smaller it is mirrored
  vec2 room = uTexMM - vec2(len, W);
  st += vec2(hash(id, 1), hash(id, 2)) * mix(uTexMM, room, step(vec2(0.0), room));
  vec3 c = tex(st, sx, sy) * exp2((hash(id, 4) - 0.5) * uVar);
  return vec4(c * (1.0 - g * uGapDark), 1.0 - g);
}
void main() {
  ivec2 ip = ivec2(gl_FragCoord.xy);
  if (texelFetch(uMask, ip, 0).r <= 0.0) { o = vec4(0.0); return; }
  float ca = cos(uAngle), sa = sin(uAngle);
  mat2 R = mat2(ca, -sa, sa, ca);
  face = min(int(texelFetch(uPlane, ip, 0).r * 255.0 + 0.5), 5);
  const int N = 3;
  vec4 acc = vec4(0.0);
  for (int j = 0; j < N; j++) for (int i = 0; i < N; i++) {
    vec2 px = vec2(ip) + (vec2(float(i), float(j)) + 0.5) / float(N) - 0.5;
    vec2 a = surf(px);
    float e = 1.0 / float(N);
    vec2 dx = surf(px + vec2(e, 0.0)) - a, dy = surf(px + vec2(0.0, e)) - a;
    vec4 c = cover(R * (a - uOff), R * dx, R * dy);
    if (uLayout != 0) {
      // mitred corner: one thin joint, half of it on each face
      float g = 0.0;
      for (int k = 0; k < uEdgeN[face]; k++) {
        vec3 E = uEdge[face * 4 + k];
        g = max(g, joint(dot(E.xy, a) + E.z, abs(dot(E.xy, dx)) + abs(dot(E.xy, dy))));
      }
      float was = 1.0 - c.a;
      c.rgb *= (1.0 - max(g, was) * uGapDark) / max(1.0 - was * uGapDark, 1e-3);
      c.a = min(c.a, 1.0 - g);
    }
    acc += c;
  }
  o = acc / float(N * N);
}`;

export interface CoverUniforms {
  texKey: string;
  faces: { h: number[]; center: [number, number]; edges: [number, number, number][] }[]; // h: row-major, output in mm
  /** Face number per pixel, null when there is only one. */
  index: Uint8Array | null;
  layout: number;
  board: [number, number];
  texMM: [number, number]; // along the grain, across
  grainX: boolean;
  angle: number;
  offset: [number, number];
  shift: number;
  gap: number;
  gapDark: number;
  gapColor: [number, number, number] | null; // sRGB 0..1
  variation: number;
  clean: number; // 0..1
}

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
uniform sampler2D uIn, uMask, uAlbedo, uLight, uReflect, uBeautyS, uBeautyO, uCoverAlb, uCoverL, uCoverR;
uniform bool uCover, uPhysical, uHasReflect, uSplit, uColorize, uReplace;
uniform float uHue, uSat, uLightness, uBright, uContrast, uOpacity, uReflGain, uKeep;
uniform vec2 uColorizeHS;
uniform vec3 uReplaceColor, uMeanEnc, uGrout;
uniform bool uGroutOn;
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
  if (uCover) {
    // new covering: its own colour under the cleaned light of the scene plus the cleaned reflections
    vec4 cv = texelFetch(uCoverAlb, p, 0);
    vec3 alb = clamp(fromSRGB(adjust(toSRGB(cv.rgb), uKeep)), 0.0, 1.0);
    if (uGroutOn) alb = mix(fromSRGB(uGrout), alb, cv.a);
    res = alb * texelFetch(uCoverL, p, 0).rgb;
    if (uSplit) res += uReflGain * mix(0.35, 1.0, cv.a) * texelFetch(uCoverR, p, 0).rgb;
    o = vec4(mix(inC.rgb, max(res, vec3(0.0)), m), inC.a);
    return;
  }
  if (uPhysical) {
    vec3 alb = texelFetch(uAlbedo, p, 0).rgb;          // material colour, already denoised (median + bilateral)
    vec3 L = texelFetch(uLight, p, 0).rgb;
    vec3 newAlb = clamp(fromSRGB(adjust(toSRGB(alb), uKeep)), 0.0, 1.0);
    vec3 ratio = clamp((newAlb + 0.01) / (alb + 0.01), 0.0, 8.0); // exactly 1 when nothing is changed, even on black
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
uniform sampler2D uImg, uOrig, uMask, uHover, uSel;
uniform vec2 uImgSize, uPan;
uniform float uZoom, uCanvasH, uSplit, uExposure, uHighlights, uSat, uContrast;
uniform bool uShowMask, uRawDisplay, uFlipForExport, uHoverOn, uSelOn;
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
// x: inside, y: contour. Blurs the coverage (gaussian, sigma 1.6 image px), then draws the 50% iso-line with a
// constant on-screen width: one smooth contour, independent of the pixel grid and of the shown layer
vec2 outline(sampler2D tex, vec2 uv) {
  const float SG = 1.6;
  float sm = 0.0, ws = 0.0, gx = 0.0, gy = 0.0;
  for (int j = -4; j <= 4; j++) {
    for (int i = -4; i <= 4; i++) {
      vec2 p = vec2(float(i), float(j));
      float w = exp(-dot(p, p) / (2.0 * SG * SG));
      float v = texture(tex, uv + p / uImgSize).r;
      sm += w * v; ws += w; gx += w * p.x * v; gy += w * p.y * v;
    }
  }
  float m = sm / ws;
  float g = length(vec2(gx, gy)) / (SG * SG * ws);
  float dist = (m - 0.5) / max(g, 0.02) * uZoom;
  return vec2(smoothstep(0.3, 0.7, m), (1.0 - smoothstep(0.5, 1.6, abs(dist))) * smoothstep(0.015, 0.05, g));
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
  if (uSelOn) c = mix(c, vec3(1.0, 0.82, 0.45), outline(uSel, uv).y * 0.9);
  if (uHoverOn) {
    vec2 q = outline(uHover, uv);
    c = mix(c, vec3(1.0), q.x * 0.16);
    c = mix(c, vec3(1.0, 0.82, 0.45), q.y * 0.9);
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
  cover?: CoverUniforms | null;
  /** Change when the mask / the source passes change (cache keys of the covering). */
  maskVersion?: string;
  srcVersion?: string;
}

export interface DisplayOptions {
  zoom: number;
  panX: number;
  panY: number;
  split: number | null;
  showMaskKey: string | null;
  hoverKey?: string | null;
  /** Mask outlined permanently (the selected objects). */
  selKey?: string | null;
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
  private clean: Program;
  private dirt: Program;
  private coverProg: Program;
  private coverKeys = new Map<string, string>();
  private images = new Map<string, WebGLTexture>();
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
    this.clean = this.program(CLEAN_FS);
    this.dirt = this.program(DIRT_FS);
    this.coverProg = this.program(COVER_FS);
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    for (const p of [this.composite, this.passes, this.smooth, this.display, this.clean, this.coverProg, this.dirt]) {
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
      for (let k = 0; k < info.size; k++) {
        const name = info.size > 1 ? info.name.replace('[0]', `[${k}]`) : info.name;
        loc[name] = gl.getUniformLocation(prog, name);
      }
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
    this.coverKeys.clear();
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

  /** Geometric dirt (see DIRT_FS) from the world positions and normals, RGBA16 data; stored under `key`. */
  computeDirt(key: string, pos: Uint16Array, nrm: Uint16Array, radius: number, reach: number) {
    const gl = this.gl;
    const [w, h] = [this.width, this.height];
    const tp = this.texHalf(w, h, pos, false);
    const tn = this.texHalf(w, h, nrm, false);
    const raw = this.texHalf(w, h, null, false);
    const mid = this.texHalf(w, h, null, false);
    const out = this.texHalf(w, h, null, false);
    const fbo = gl.createFramebuffer()!;
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, w, h);
    const q = this.dirt;
    gl.useProgram(q.prog);
    gl.uniform1i(q.loc.uPos, 0);
    gl.uniform1i(q.loc.uNrm, 1);
    gl.uniform1f(q.loc.uR, radius);
    gl.uniform1f(q.loc.uReach, reach);
    gl.uniform1f(q.loc.uBias, 0.12);
    gl.uniform1f(q.loc.uK, 4.0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, raw, 0);
    this.bind(0, tp, this.black);
    this.bind(1, tn, this.black);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // two median passes remove the noise of the sampling, as for the render elements
    const sm = this.smooth;
    gl.useProgram(sm.prog);
    gl.uniform1i(sm.loc.uSrc, 0);
    gl.uniform1i(sm.loc.uMode, 1);
    let src = raw;
    for (const dst of [mid, out, mid, out]) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
      this.bind(0, src, this.black);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = dst;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    for (const t of [tp, tn, raw, mid]) gl.deleteTexture(t);
    this.deleteTexture(key);
    this.textures.set(key, out);
  }

  hasImage(key: string) {
    return this.images.has(key);
  }

  /** A plain colour used like a material picture. */
  setSolid(key: string, rgb: [number, number, number]) {
    this.setImage(key, new ImageData(new Uint8ClampedArray([...rgb, 255]), 1, 1));
  }

  /** Uploads a material picture (sRGB, mipmaps). Kept across renders. At most 6 stay in video memory. */
  setImage(key: string, img: ImageBitmap | ImageData) {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    const an = gl.getExtension('EXT_texture_filter_anisotropic');
    if (an) gl.texParameteri(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(an.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    this.images.set(key, t);
    if (this.images.size > 6) {
      const old = [...this.images.keys()].find((k) => k !== key && !this.coverUse.has(k));
      if (old) {
        gl.deleteTexture(this.images.get(old)!);
        this.images.delete(old);
      }
    }
  }

  /** Pictures needed by the current layers; never evicted. */
  coverUse = new Set<string>();

  /** Forgets everything derived for coverings of layers that are not in the list. */
  keepCovers(ids: Set<string>) {
    for (const k of [...this.textures.keys()]) {
      const m = /^cv[alri]:(.*)$/.exec(k);
      if (m && !ids.has(m[1])) this.deleteTexture(k);
    }
    for (const k of [...this.coverKeys.keys()]) if (!ids.has(k.slice(2))) this.coverKeys.delete(k);
  }

  /** Prepares the three textures of a covering; recomputes only what changed. */
  private prepareCover(maskKey: string, maskVersion: string, c: CoverUniforms, srcVersion: string) {
    const gl = this.gl;
    const id = maskKey.slice(5);
    const mask = this.textures.get(maskKey)!;
    const fbo = gl.createFramebuffer()!;
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.width, this.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const target = (t: WebGLTexture) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);

    const cleanKey = [maskVersion, srcVersion, c.clean].join('|');
    if (this.coverKeys.get('c:' + id) !== cleanKey) {
      this.coverKeys.set('c:' + id, cleanKey);
      const q = this.clean;
      gl.useProgram(q.prog);
      gl.uniform1i(q.loc.uSrc, 0);
      gl.uniform1i(q.loc.uMask, 1);
      // the window grows with the picture size, so the result looks the same at any resolution
      const reach = c.clean * 5 * (Math.max(this.width, this.height) / 1000);
      for (const [role, key] of [['lighting', 'cvl:'], ['reflect', 'cvr:']]) {
        let a = this.texHalf(this.width, this.height, null);
        let b = this.texHalf(this.width, this.height, null);
        const go = (src: WebGLTexture, mode: number, step: number) => {
          target(b);
          this.bind(1, mask, this.emptyMask); // creating a texture rebinds the active unit
          this.bind(0, src, this.black);
          gl.uniform1i(q.loc.uMode, mode);
          gl.uniform1i(q.loc.uStep, step);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          [a, b] = [b, a];
        };
        go(this.textures.get(role) ?? this.black, 0, 1);
        for (let s = 1; s <= reach; s *= 2) go(a, 1, s);
        if (c.clean > 0) {
          gl.uniform1f(q.loc.uRange, (key === 'cvr:' ? 0.2 : 0.07) * c.clean);
          for (let s = 1; s <= reach; s *= 2) go(a, 2, s);
        }
        gl.deleteTexture(b);
        this.deleteTexture(key + id);
        this.textures.set(key + id, a);
      }
    }

    const coverKey = JSON.stringify([maskVersion, { ...c, clean: 0, index: !!c.index, gapColor: null }]);
    if (this.coverKeys.get('i:' + id) !== maskVersion) {
      this.coverKeys.set('i:' + id, maskVersion);
      this.deleteTexture('cvi:' + id);
      if (c.index) this.textures.set('cvi:' + id, this.tex8(this.width, this.height, c.index, gl.R8, gl.RED));
    }
    if (this.coverKeys.get('a:' + id) !== coverKey) {
      this.coverKeys.set('a:' + id, coverKey);
      if (!this.textures.has('cva:' + id)) this.textures.set('cva:' + id, this.texHalf(this.width, this.height, null));
      const q = this.coverProg;
      gl.useProgram(q.prog);
      target(this.textures.get('cva:' + id)!);
      gl.uniform1i(q.loc.uTex, 0);
      gl.uniform1i(q.loc.uMask, 1);
      this.bind(0, this.images.get(c.texKey), this.black);
      this.bind(1, mask, this.emptyMask);
      gl.uniform1i(q.loc.uPlane, 2);
      this.bind(2, this.textures.get('cvi:' + id), this.emptyMask);
      c.faces.forEach((f, i) => {
        gl.uniformMatrix3fv(q.loc[`uH[${i}]`], true, f.h);
        gl.uniform2f(q.loc[`uCenter[${i}]`], ...f.center);
        gl.uniform1i(q.loc[`uEdgeN[${i}]`], f.edges.length);
        f.edges.forEach((e, k) => gl.uniform3f(q.loc[`uEdge[${i * 4 + k}]`], ...e));
      });
      gl.uniform2f(q.loc.uOff, ...c.offset);
      gl.uniform2f(q.loc.uBoard, ...c.board);
      gl.uniform2f(q.loc.uTexMM, ...c.texMM);
      gl.uniform1f(q.loc.uAngle, c.angle);
      gl.uniform1f(q.loc.uShift, c.shift);
      gl.uniform1f(q.loc.uGap, c.gap);
      gl.uniform1f(q.loc.uGapDark, c.gapDark);
      gl.uniform1f(q.loc.uVar, c.variation);
      gl.uniform1i(q.loc.uLayout, c.layout);
      gl.uniform1i(q.loc.uGrainX, c.grainX ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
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
    for (const l of layers) if (l.cover && this.textures.has(l.maskKey)) this.prepareCover(l.maskKey, l.maskVersion ?? '', l.cover, l.srcVersion ?? '');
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
    gl.uniform1i(p.loc.uCoverAlb, 7);
    gl.uniform1i(p.loc.uCoverL, 8);
    gl.uniform1i(p.loc.uCoverR, 9);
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
      gl.uniform1i(p.loc.uCover, l.cover ? 1 : 0);
      gl.uniform1i(p.loc.uGroutOn, l.cover?.gapColor ? 1 : 0);
      gl.uniform3fv(p.loc.uGrout, l.cover?.gapColor ?? [0, 0, 0]);
      // always rebound: a leftover from the previous run may be the texture being drawn into
      const id = l.maskKey.slice(5);
      this.bind(7, l.cover ? this.textures.get('cva:' + id) : undefined, this.black);
      this.bind(8, l.cover ? this.textures.get('cvl:' + id) : undefined, this.black);
      this.bind(9, l.cover ? this.textures.get('cvr:' + id) : undefined, this.black);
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
    this.bind(0, this.ping[this.resultIndex].tex, this.black);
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
    const selTex = o.selKey && !forExport ? this.textures.get(o.selKey) : undefined;
    gl.uniform1i(p.loc.uSel, 4);
    this.bind(4, selTex, this.emptyMask);
    gl.uniform1i(p.loc.uSelOn, selTex ? 1 : 0);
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
