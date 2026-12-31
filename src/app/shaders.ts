/** All colours are the display values measured in the reference footage. */
const HEAD = `#version 300 es
precision highp float;
`;

/** Expands an instance into a capsule-shaped quad. Sizes are in device pixels. */
const CAPSULE = `
uniform vec2 uSize;   // target size
uniform vec3 uCam;    // offset.xy, scale: px = world * scale + offset
out vec2 vAt;
flat out float vLen;
void capsule(vec2 a, vec2 b, float r) {
  vec2 d = b - a;
  float len = length(d);
  vec2 t = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vAt = vec2(mix(-r, len + r, float(gl_VertexID & 1)), mix(-r, r, float(gl_VertexID >> 1)));
  vLen = len;
  vec2 p = a + t * vAt.x + vec2(-t.y, t.x) * vAt.y;
  gl_Position = vec4(p / uSize * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;
const CAPSULE_FS = `
in vec2 vAt;
flat in float vLen;
float dist() { return length(vec2(vAt.x - clamp(vAt.x, 0.0, vLen), vAt.y)); }`;

/** Unexplored streets, accumulated into the map texture. */
export const mapVs = `${HEAD}${CAPSULE}
layout(location=0) in vec4 aSeg;
uniform vec2 uTile;
uniform float uHalf;
void main() {
  capsule((aSeg.xy + uTile) * uCam.z + uCam.xy, (aSeg.zw + uTile) * uCam.z + uCam.xy, uHalf + 1.0);
}`;
export const mapFs = `${HEAD}${CAPSULE_FS}
uniform float uHalf;
uniform vec4 uColor;
out vec4 o;
const vec3 GROUND = vec3(18.0, 3.0, 12.0) / 255.0;
void main() {
  o = vec4(mix(GROUND, uColor.rgb, uColor.a * clamp(uHalf + 0.5 - dist(), 0.0, 1.0)), 1.0);
}`;

/**
 * Burning streets. Everything about a street's life (how far the flame has run along
 * it, how hot each end is) follows from uTime, so a frame uploads nothing but uniforms.
 */
export const fireVs = `${HEAD}${CAPSULE}
layout(location=0) in vec4 aSeg;
layout(location=1) in vec3 aBurn; // start, stop, rank
uniform float uTime, uSpan, uCool, uPx;
out vec4 vHot;
out float vHalf;
const vec3 RAMP[7] = vec3[7](
  vec3(255., 233., 60.) / 255., vec3(255., 214., 30.) / 255., vec3(214., 146., 24.) / 255.,
  vec3(170., 96., 22.) / 255., vec3(146., 75., 21.) / 255., vec3(125., 58., 21.) / 255.,
  vec3(114., 52., 22.) / 255.);
const float AT[7] = float[7](0.0, 0.6, 1.2, 2.2, 3.2, 5.0, 8.0);
vec4 heat(float age) {
  vec3 c = RAMP[0];
  for (int i = 0; i < 6; i++) c = mix(c, RAMP[i + 1], clamp((age - AT[i]) / (AT[i + 1] - AT[i]), 0.0, 1.0));
  return vec4(c, exp(-age * 0.75));
}
void main() {
  float t0 = aBurn.x / 65535.0 * uSpan, t1 = aBurn.y / 65535.0 * uSpan;
  float head = clamp((uTime - t0) / max(t1 - t0, 1e-3), 0.0, 1.0);
  vec2 a = aSeg.xy * uCam.z + uCam.xy;
  vec2 b = mix(a, aSeg.zw * uCam.z + uCam.xy, head);
  vec4 ha = heat(max(uTime - t0, 0.0) * uCool);
  vec4 hb = heat(max(uTime - mix(t0, t1, head), 0.0) * uCool);
  vHot = (gl_VertexID & 1) == 0 ? ha : hb;
  float major = aBurn.z < 1.5 ? 0.3 : 0.0;
  vHalf = max(0.5, uPx * (0.6 + major + 0.65 * vHot.a));
  capsule(a, b, max(0.5, uPx * (0.6 + major + 0.65 * max(ha.a, hb.a))) + 1.0);
}`;
export const fireFs = `${HEAD}${CAPSULE_FS}
in vec4 vHot;
in float vHalf;
out vec4 o;
void main() { o = vHot * clamp(vHalf + 0.5 - dist(), 0.0, 1.0); }`;

/** Distance to the route, stored as 1 - sqrt(d / R) so MAX blending keeps the nearest. */
export const fieldVs = `${HEAD}${CAPSULE}
layout(location=0) in vec4 aSeg;
uniform float uHalf;
void main() { capsule(aSeg.xy * uCam.z + uCam.xy, aSeg.zw * uCam.z + uCam.xy, uHalf); }`;
export const fieldFs = `${HEAD}${CAPSULE_FS}
uniform float uHalf;
out vec4 o;
void main() { o = vec4(max(0.0, 1.0 - sqrt(dist() / uHalf))); }`;
/** Averages distance over a ring that grows with distance, hiding creases at corners. */
export const softenFs = `${HEAD}
in vec2 vUv;
uniform sampler2D uA;
uniform vec2 uTexel;
uniform float uHalf;
out vec4 o;
float at(vec2 p) { float e = 1.0 - texture(uA, p).r; return e * e; }
void main() {
  float d = at(vUv), sum = d * 2.0, n = 2.0;
  for (int ring = 1; ring <= 3; ring++)
    for (int i = 0; i < 12; i++) {
      float a = (float(i) + 0.5 * float(ring)) * 0.5235988;
      sum += at(vUv + vec2(cos(a), sin(a)) * uTexel * d * uHalf * 0.27 * float(ring));
      n += 1.0;
    }
  o = vec4(1.0 - sqrt(clamp(sum / n, 0.0, 1.0)));
}`;
export const coreFs = `${HEAD}${CAPSULE_FS}
uniform float uHalf;
uniform vec4 uColor;
out vec4 o;
void main() { o = uColor * (1.0 - smoothstep(uHalf * 0.45, uHalf, dist())); }`;

export const quadVs = `${HEAD}
out vec2 vUv;
void main() {
  vUv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0;
  gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
}`;

/** First bloom level: gathers light from both street layers, weighted by heat. */
export const gatherFs = `${HEAD}
in vec2 vUv;
uniform sampler2D uA, uB;
uniform vec2 uStep;
out vec4 o;
vec3 at(vec2 p) {
  vec4 c = max(texture(uA, p), texture(uB, p));
  return c.rgb * (0.55 + 2.1 * c.a);
}
void main() {
  o = vec4(0.25 * (at(vUv + uStep) + at(vUv - uStep) + at(vUv + uStep * vec2(1, -1)) + at(vUv + uStep * vec2(-1, 1))), 1.0);
}`;
export const downFs = `${HEAD}
in vec2 vUv;
uniform sampler2D uA;
uniform vec2 uStep;
out vec4 o;
void main() {
  o = 0.5 * texture(uA, vUv) + 0.125 * (texture(uA, vUv + uStep) + texture(uA, vUv - uStep)
    + texture(uA, vUv + uStep * vec2(1, -1)) + texture(uA, vUv + uStep * vec2(-1, 1)));
}`;
/** Adds the blurred coarser level to this one, tinted: far light is redder. */
export const upFs = `${HEAD}
in vec2 vUv;
uniform sampler2D uA, uB;
uniform vec2 uStep;
uniform vec3 uNear, uFar;
out vec4 o;
void main() {
  vec3 c = vec3(0.0);
  c += texture(uB, vUv + uStep * vec2(-1, 0)).rgb + texture(uB, vUv + uStep * vec2(1, 0)).rgb;
  c += texture(uB, vUv + uStep * vec2(0, -1)).rgb + texture(uB, vUv + uStep * vec2(0, 1)).rgb;
  c += 2.0 * (texture(uB, vUv + uStep * 0.5).rgb + texture(uB, vUv - uStep * 0.5).rgb);
  c += 2.0 * (texture(uB, vUv + uStep * vec2(0.5, -0.5)).rgb + texture(uB, vUv + uStep * vec2(-0.5, 0.5)).rgb);
  o = vec4(texture(uA, vUv).rgb * uNear + c / 12.0 * uFar, 1.0);
}`;

export const finalFs = `${HEAD}
in vec2 vUv;
uniform sampler2D uMap, uCold, uLive, uBloom, uField;
uniform float uFire;    // streets and their glow, 0 or 1
uniform float uReveal;  // opaque route layer
uniform float uEmber;   // route left glowing afterwards
uniform float uRadius;  // field radius in reference pixels
uniform float uFade;
out vec4 o;
vec3 rgb(float r, float g, float b) { return vec3(r, g, b) / 255.0; }
// Least-squares fit to both reveals in the footage, within 2/255 out to 600 px.
vec3 glow(float d) {
  return rgb(
    96.0 + 30.2 * exp(-d / 20.6) + 130.5 * exp(-d / 129.4),
    35.0 + 104.0 * exp(-d / 15.3) + 106.9 * exp(-d / 104.7),
    74.0 + 150.0 * exp(-d * d / 8.0));
}
void main() {
  vec3 c = texture(uMap, vUv).rgb;
  if (uFire > 0.0) {
    c = max(c, max(texture(uCold, vUv).rgb, texture(uLive, vUv).rgb));
    vec3 b = texture(uBloom, vUv).rgb;
    // Haze warms the ground: it takes blue out as it adds red.
    c.b *= 1.0 - 0.55 * min(b.r * 5.0, 1.0);
    c += b * (1.0 - c);
  }
  if (uReveal + uEmber > 0.0) {
    float e = 1.0 - texture(uField, vUv).r;
    float d = e * e * uRadius;
    vec3 g = glow(d);
    c += g * uEmber * (0.8 * exp(-d / 7.0) + 0.34 * exp(-d / 34.0)) * vec3(1.0, 0.78, 0.45) * (1.0 - smoothstep(90.0, 150.0, d)) * (1.0 - c);
    c = mix(c, g, uReveal);
  }
  // Dither: these are very dark gradients on 8-bit displays.
  float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  o = vec4(c * uFade + (n - 0.5) / 255.0, 1.0);
}`;

/** Start and goal markers: a small disc, a halo, and a flare while they arrive. */
export const dotVs = `${HEAD}
uniform vec2 uSize, uAt;
uniform float uReach;
out vec2 vP;
void main() {
  vP = (vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0) * uReach;
  gl_Position = vec4((uAt + vP) / uSize * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;
export const dotFs = `${HEAD}
in vec2 vP;
uniform float uPx, uFlare, uAlpha;
out vec4 o;
void main() {
  float d = length(vP) / uPx;
  float core = clamp((3.5 + uFlare * 1.5 - d) * uPx + 0.5, 0.0, 1.0);
  float halo = 0.5 * exp(-d * d / 90.0) + uFlare * (0.75 * exp(-d * d / 900.0) + 0.3 * exp(-d * d / 5200.0));
  vec3 c = vec3(1.0, 1.0, 0.53) * core + vec3(1.0, 0.66, 0.13) * halo * (1.0 - core);
  o = vec4(c * uAlpha, core * uAlpha);
}`;
