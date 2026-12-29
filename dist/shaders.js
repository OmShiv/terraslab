// Custom WebGL2 GLSL3 shaders for terraslab relief slabs, bathymetry,
// geological cutaway skirts, physical translucent ocean volumes, and detail patches.
const DEM_BILINEAR_GLSL = /* glsl */ `
uniform sampler2D uDemTex;
uniform vec2 uDemSize;

vec2 foldGeoUV(vec2 rawUv) {
  float p = rawUv.y - 2.0 * floor(rawUv.y * 0.5);
  if (p <= 1.0) {
    return vec2(fract(rawUv.x), clamp(p, 0.0, 1.0));
  }
  return vec2(fract(rawUv.x + 0.5), clamp(2.0 - p, 0.0, 1.0));
}

float sampleDemMeters(vec2 uv) {
  vec2 wrapped = foldGeoUV(uv);
  vec2 f = wrapped * uDemSize - 0.5;
  vec2 base = floor(f);
  vec2 frac = fract(f);

  int w = int(uDemSize.x);
  int h = int(uDemSize.y);
  int x0 = ((int(base.x) % w) + w) % w;
  int x1 = (x0 + 1) % w;
  int y0 = clamp(int(base.y), 0, h - 1);
  int y1 = clamp(y0 + 1, 0, h - 1);

  float c00 = texelFetch(uDemTex, ivec2(x0, y0), 0).r;
  float c10 = texelFetch(uDemTex, ivec2(x1, y0), 0).r;
  float c01 = texelFetch(uDemTex, ivec2(x0, y1), 0).r;
  float c11 = texelFetch(uDemTex, ivec2(x1, y1), 0).r;

  return mix(mix(c00, c10, frac.x), mix(c01, c11, frac.x), frac.y);
}
`;
const HYPSOMETRIC_RAMP_GLSL = /* glsl */ `
vec3 hypsometricColor(float elevM, float seaLevelM) {
  float rel = elevM - seaLevelM;
  if (rel < 0.0) {
    float d = clamp(-rel / 10500.0, 0.0, 1.0);
    vec3 shelf   = vec3(0.28, 0.72, 0.78);
    vec3 slope   = vec3(0.11, 0.44, 0.68);
    vec3 abyss   = vec3(0.05, 0.21, 0.44);
    vec3 trench  = vec3(0.03, 0.08, 0.21);
    if (d < 0.12) return mix(shelf, slope, d / 0.12);
    if (d < 0.48) return mix(slope, abyss, (d - 0.12) / 0.36);
    return mix(abyss, trench, (d - 0.48) / 0.52);
  } else {
    float h = clamp(rel / 8850.0, 0.0, 1.0);
    vec3 coast   = vec3(0.22, 0.49, 0.31);
    vec3 plains  = vec3(0.45, 0.62, 0.36);
    vec3 plateau = vec3(0.76, 0.67, 0.42);
    vec3 alpine  = vec3(0.60, 0.43, 0.31);
    vec3 peak    = vec3(0.86, 0.85, 0.87);
    vec3 snow    = vec3(0.98, 0.99, 1.00);
    if (h < 0.08) return mix(coast, plains, h / 0.08);
    if (h < 0.24) return mix(plains, plateau, (h - 0.08) / 0.16);
    if (h < 0.48) return mix(plateau, alpine, (h - 0.24) / 0.24);
    if (h < 0.72) return mix(alpine, peak, (h - 0.48) / 0.24);
    return mix(peak, snow, (h - 0.72) / 0.28);
  }
}
`;
export const TERRAIN_VERTEX_SHADER = /* glsl */ `
precision highp float;
precision highp int;

${DEM_BILINEAR_GLSL}

uniform vec2 uCropMin;
uniform vec2 uCropMax;
uniform vec2 uPlaneSize;
uniform float uHeightScale;

out vec2 vGeoUv;
out float vElevM;
out vec3 vWorldPos;

void main() {
  float geoU = mix(uCropMin.x, uCropMax.x, uv.x);
  float geoV = mix(uCropMin.y, uCropMax.y, 1.0 - uv.y);

  float elevM = sampleDemMeters(vec2(geoU, geoV));
  float x = (geoU - 0.5) * uPlaneSize.x;
  float z = (geoV - 0.5) * uPlaneSize.y;
  float y = elevM * uHeightScale;

  vGeoUv = vec2(geoU, geoV);
  vElevM = elevM;

  vec4 worldPos = modelMatrix * vec4(x, y, z, 1.0);
  vWorldPos = worldPos.xyz;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;
export const TERRAIN_FRAGMENT_SHADER = /* glsl */ `
precision highp float;
precision highp int;

${DEM_BILINEAR_GLSL}
${HYPSOMETRIC_RAMP_GLSL}

uniform sampler2D uSatTex;
uniform sampler2D uBathyTex;
uniform float uHasSatTex;
uniform float uHasBathyTex;
uniform vec2 uPlaneSize;
uniform float uHeightScale;
uniform float uSeaLevelM;
uniform int uShadingMode;
uniform float uShowContours;
uniform float uWaterEnabled;
uniform float uWaterOpacity;
uniform vec3 uSunDir;

in vec2 vGeoUv;
in float vElevM;
in vec3 vWorldPos;

out vec4 fragColor;

void main() {
  vec2 texel = 1.0 / uDemSize;
  float hL = sampleDemMeters(vGeoUv - vec2(texel.x, 0.0));
  float hR = sampleDemMeters(vGeoUv + vec2(texel.x, 0.0));
  float hU = sampleDemMeters(vGeoUv - vec2(0.0, texel.y));
  float hD = sampleDemMeters(vGeoUv + vec2(0.0, texel.y));
  float hC = sampleDemMeters(vGeoUv);

  float dx = 2.0 * texel.x * uPlaneSize.x;
  float dz = 2.0 * texel.y * uPlaneSize.y;

  vec3 tangentX = vec3(dx, (hR - hL) * uHeightScale, 0.0);
  vec3 tangentZ = vec3(0.0, (hD - hU) * uHeightScale, dz);
  vec3 N = normalize(cross(tangentZ, tangentX));

  float laplacian = ((hL + hR + hU + hD) * 0.25 - hC);
  float ao = clamp(1.0 - laplacian * 0.00032, 0.62, 1.16);

  vec2 rawTexUv = vec2(vGeoUv.x, 1.0 - vGeoUv.y);
  vec2 folded = foldGeoUV(vGeoUv);
  vec2 texUv = vec2(folded.x, 1.0 - folded.y);
  float pBand = vGeoUv.y - 2.0 * floor(vGeoUv.y * 0.5);
  float ySign = pBand <= 1.0 ? 1.0 : -1.0;
  vec2 dUvDx = dFdx(rawTexUv);
  vec2 dUvDy = dFdy(rawTexUv);
  vec2 gradX = vec2(dUvDx.x, dUvDx.y * ySign);
  vec2 gradY = vec2(dUvDy.x, dUvDy.y * ySign);

  vec3 hypso = hypsometricColor(hC, uSeaLevelM);
  vec3 satCol = uHasSatTex > 0.5 ? textureGrad(uSatTex, texUv, gradX, gradY).rgb : hypso;
  vec3 bathyCol = uHasBathyTex > 0.5 ? textureGrad(uBathyTex, texUv, gradX, gradY).rgb : hypso;

  float landMask = smoothstep(uSeaLevelM - 35.0, uSeaLevelM + 25.0, hC);

  vec3 albedo;
  if (uShadingMode == 0) {
    vec3 richBathy = mix(bathyCol, hypso, 0.34);
    float depthNorm = clamp((uSeaLevelM - hC) / 10000.0, 0.0, 1.0);
    richBathy *= mix(1.12, 0.74, depthNorm);

    float highSnow = smoothstep(5000.0, 7200.0, hC) * smoothstep(0.3, 0.85, N.y);
    vec3 enhancedLand = mix(satCol * 1.08, vec3(0.96, 0.98, 1.0), highSnow * 0.45);
    albedo = mix(richBathy, enhancedLand, landMask);
  } else if (uShadingMode == 1) {
    albedo = hypso;
  } else {
    vec3 landClay = mix(vec3(0.76, 0.73, 0.67), vec3(0.95, 0.94, 0.92), clamp((hC - uSeaLevelM) / 7000.0, 0.0, 1.0));
    vec3 seaClay = mix(vec3(0.45, 0.54, 0.60), vec3(0.18, 0.24, 0.31), clamp((uSeaLevelM - hC) / 9000.0, 0.0, 1.0));
    albedo = mix(seaClay, landClay, landMask);
  }

  vec3 L = normalize(uSunDir);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 H = normalize(L + V);

  float ndl = max(dot(N, L), 0.0);
  float wrapDiff = max((dot(N, L) + 0.28) / 1.28, 0.0);
  vec3 hemi = mix(vec3(0.11, 0.14, 0.19), vec3(0.42, 0.54, 0.68), N.y * 0.5 + 0.5) * 0.42;

  float specPower = mix(18.0, 42.0, smoothstep(4500.0, 7500.0, hC));
  float spec = pow(max(dot(N, H), 0.0), specPower) * mix(0.08, 0.24, landMask);
  float rim = pow(1.0 - max(dot(N, V), 0.0), 3.2) * 0.16 * max(N.y, 0.0);

  vec3 color = albedo * (hemi + vec3(1.06, 1.02, 0.95) * (ndl * 0.72 + wrapDiff * 0.26)) * ao;
  color += vec3(0.95, 0.97, 1.0) * spec + vec3(0.55, 0.75, 0.92) * rim;

  if (uWaterEnabled > 0.5 && hC < uSeaLevelM) {
    float depthM = uSeaLevelM - hC;
    float absorb = 1.0 - exp(-depthM * 0.00018 * (0.4 + uWaterOpacity));
    color = mix(color, vec3(0.03, 0.16, 0.30), absorb * 0.48 * uWaterOpacity);
  }

  if (uShowContours > 0.5) {
    float stepM = 1000.0;
    float cFrac = abs(fract((hC - uSeaLevelM) / stepM + 0.5) - 0.5);
    float cDeriv = max(fwidth((hC - uSeaLevelM) / stepM), 0.001);
    float cLine = 1.0 - smoothstep(0.0, cDeriv * 1.35, cFrac);
    vec3 contourColor = hC >= uSeaLevelM ? vec3(0.95, 0.89, 0.72) : vec3(0.38, 0.82, 0.98);
    color = mix(color, contourColor, cLine * 0.28);

    float shore = 1.0 - smoothstep(0.0, max(fwidth(hC - uSeaLevelM), 4.0) * 1.6, abs(hC - uSeaLevelM));
    color = mix(color, vec3(0.55, 0.96, 1.0), shore * 0.55);
  }

  float dist = length(cameraPosition - vWorldPos);
  float fog = smoothstep(320.0, 950.0, dist) * 0.38;
  color = mix(color, vec3(0.035, 0.055, 0.085), fog);

  fragColor = vec4(color, 1.0);
}
`;
export const CRUST_SKIRT_VERTEX_SHADER = /* glsl */ `
precision highp float;
attribute float aElevM;

out float vElevM;
out vec3 vNormal;
out vec3 vWorldPos;

void main() {
  vElevM = aElevM;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
export const CRUST_SKIRT_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uSeaLevelM;
uniform vec3 uSunDir;

in float vElevM;
in vec3 vNormal;
in vec3 vWorldPos;

out vec4 fragColor;

void main() {
  vec3 deepMantle = vec3(0.055, 0.068, 0.090);
  vec3 lowerCrust = vec3(0.11, 0.135, 0.175);
  vec3 oceanicBasalt = vec3(0.17, 0.20, 0.24);
  vec3 continentalGranite = vec3(0.34, 0.31, 0.27);
  vec3 alpineCap = vec3(0.58, 0.55, 0.50);

  vec3 base;
  if (vElevM < -8000.0) {
    base = mix(deepMantle, lowerCrust, clamp((vElevM + 12500.0) / 4500.0, 0.0, 1.0));
  } else if (vElevM < 0.0) {
    base = mix(lowerCrust, oceanicBasalt, clamp((vElevM + 8000.0) / 8000.0, 0.0, 1.0));
  } else if (vElevM < 4000.0) {
    base = mix(oceanicBasalt, continentalGranite, clamp(vElevM / 4000.0, 0.0, 1.0));
  } else {
    base = mix(continentalGranite, alpineCap, clamp((vElevM - 4000.0) / 4800.0, 0.0, 1.0));
  }

  float tickStep = 2000.0;
  float tickDist = abs(fract((vElevM - uSeaLevelM) / tickStep + 0.5) - 0.5);
  float tickDeriv = max(fwidth((vElevM - uSeaLevelM) / tickStep), 0.002);
  float tickLine = 1.0 - smoothstep(0.0, tickDeriv * 1.4, tickDist);
  base = mix(base, vec3(0.45, 0.58, 0.72), tickLine * 0.22);

  float seaLine = 1.0 - smoothstep(0.0, max(fwidth(vElevM - uSeaLevelM), 35.0) * 1.8, abs(vElevM - uSeaLevelM));
  base = mix(base, vec3(0.35, 0.86, 0.98), seaLine * 0.55);

  vec3 N = normalize(vNormal);
  vec3 L = normalize(uSunDir);
  float ndl = max(dot(N, L), 0.0);
  vec3 col = base * (0.48 + 0.52 * ndl);

  fragColor = vec4(col, 1.0);
}
`;
export const WATER_SURFACE_VERTEX_SHADER = /* glsl */ `
precision highp float;

uniform vec2 uCropMin;
uniform vec2 uCropMax;
uniform vec2 uPlaneSize;
uniform float uSeaY;

out vec2 vGeoUv;
out vec3 vWorldPos;

void main() {
  float geoU = mix(uCropMin.x, uCropMax.x, uv.x);
  float geoV = mix(uCropMin.y, uCropMax.y, 1.0 - uv.y);

  float x = (geoU - 0.5) * uPlaneSize.x;
  float z = (geoV - 0.5) * uPlaneSize.y;

  vGeoUv = vec2(geoU, geoV);
  vec4 wp = modelMatrix * vec4(x, uSeaY, z, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
export const WATER_SURFACE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;
precision highp int;

${DEM_BILINEAR_GLSL}

uniform float uSeaLevelM;
uniform float uWaterOpacity;
uniform float uTime;
uniform vec3 uSunDir;

in vec2 vGeoUv;
in vec3 vWorldPos;

out vec4 fragColor;

void main() {
  float elevM = sampleDemMeters(vGeoUv);
  float depthM = uSeaLevelM - elevM;
  if (depthM <= 2.0) discard;

  vec2 p = vWorldPos.xz;
  float w1 = sin(p.x * 0.45 + uTime * 0.9) * cos(p.y * 0.42 - uTime * 0.7);
  float w2 = sin((p.x + p.y) * 1.15 - uTime * 1.35) * 0.5;
  vec3 N = normalize(vec3((w1 + w2) * 0.032, 1.0, (w1 - w2) * 0.032));

  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  vec3 H = normalize(L + V);

  float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.5);
  float spec = pow(max(dot(N, H), 0.0), 96.0) * 0.65;

  float dNorm = clamp(depthM / 7500.0, 0.0, 1.0);
  vec3 shallowCol = vec3(0.16, 0.72, 0.78);
  vec3 midCol     = vec3(0.05, 0.34, 0.58);
  vec3 deepCol    = vec3(0.02, 0.14, 0.34);
  vec3 waterCol   = dNorm < 0.25
    ? mix(shallowCol, midCol, dNorm / 0.25)
    : mix(midCol, deepCol, (dNorm - 0.25) / 0.75);

  vec3 skyReflect = vec3(0.42, 0.72, 0.92);
  vec3 col = mix(waterCol, skyReflect, fresnel * 0.65) + vec3(1.0, 0.98, 0.92) * spec;

  float coast = 1.0 - smoothstep(2.0, 140.0, depthM);
  col = mix(col, vec3(0.65, 0.94, 0.98), coast * 0.38);

  float depthAlpha = mix(0.26, 0.62, pow(dNorm, 0.65));
  float alpha = clamp((depthAlpha + fresnel * 0.28) * uWaterOpacity, 0.06, 0.88);

  fragColor = vec4(col, alpha);
}
`;
export const WATER_WALL_VERTEX_SHADER = /* glsl */ `
precision highp float;
attribute float aDepthM;

out float vDepthM;
out vec3 vNormal;
out vec3 vWorldPos;

void main() {
  vDepthM = aDepthM;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
export const WATER_WALL_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uWaterOpacity;
uniform vec3 uSunDir;

in float vDepthM;
in vec3 vNormal;
in vec3 vWorldPos;

out vec4 fragColor;

void main() {
  float dNorm = clamp(vDepthM / 9000.0, 0.0, 1.0);
  vec3 topGlass  = vec3(0.24, 0.78, 0.90);
  vec3 midGlass  = vec3(0.06, 0.38, 0.66);
  vec3 deepGlass = vec3(0.02, 0.14, 0.34);

  vec3 col = dNorm < 0.3
    ? mix(topGlass, midGlass, dNorm / 0.3)
    : mix(midGlass, deepGlass, (dNorm - 0.3) / 0.7);

  float meniscus = 1.0 - smoothstep(0.0, 180.0, vDepthM);
  col = mix(col, vec3(0.62, 0.96, 1.0), meniscus * 0.55);

  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  float fresnel = pow(1.0 - abs(dot(N, V)), 2.5);
  float ndl = abs(dot(N, L)) * 0.35 + 0.65;

  col = col * ndl + vec3(0.45, 0.82, 0.98) * fresnel * 0.25;
  float alpha = clamp((mix(0.36, 0.62, dNorm) + meniscus * 0.25) * uWaterOpacity, 0.10, 0.85);
  fragColor = vec4(col, alpha);
}
`;
export const DETAIL_PATCH_VERTEX_SHADER = /* glsl */ `
precision highp float;
attribute float aElevM;

out vec2 vPatchUv;
out vec3 vNormal;
out float vElevM;
out vec3 vWorldPos;

void main() {
  vPatchUv = uv;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vElevM = aElevM;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
export const DETAIL_PATCH_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

${HYPSOMETRIC_RAMP_GLSL}

uniform sampler2D uDetailSatTex;
uniform float uSeaLevelM;
uniform int uShadingMode;
uniform float uShowContours;
uniform float uWaterEnabled;
uniform float uWaterOpacity;
uniform vec3 uSunDir;

in vec2 vPatchUv;
in vec3 vNormal;
in float vElevM;
in vec3 vWorldPos;

out vec4 fragColor;

void main() {
  vec3 N = normalize(vNormal);
  vec3 L = normalize(uSunDir);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 H = normalize(L + V);

  vec3 satCol = texture(uDetailSatTex, vPatchUv).rgb;
  float landMask = smoothstep(uSeaLevelM - 25.0, uSeaLevelM + 20.0, vElevM);

  vec3 albedo;
  if (uShadingMode == 0) {
    vec3 bathyCol = hypsometricColor(vElevM, uSeaLevelM);
    albedo = mix(mix(satCol, bathyCol, 0.55), satCol * 1.05, landMask);
  } else if (uShadingMode == 1) {
    albedo = hypsometricColor(vElevM, uSeaLevelM);
  } else {
    vec3 landClay = mix(vec3(0.76, 0.73, 0.67), vec3(0.95, 0.94, 0.92), clamp((vElevM - uSeaLevelM) / 7000.0, 0.0, 1.0));
    vec3 seaClay = mix(vec3(0.45, 0.54, 0.60), vec3(0.18, 0.24, 0.31), clamp((uSeaLevelM - vElevM) / 9000.0, 0.0, 1.0));
    albedo = mix(seaClay, landClay, landMask);
  }

  float ndl = max(dot(N, L), 0.0);
  float wrapDiff = max((dot(N, L) + 0.25) / 1.25, 0.0);
  vec3 hemi = mix(vec3(0.11, 0.14, 0.19), vec3(0.42, 0.54, 0.68), N.y * 0.5 + 0.5) * 0.42;
  float spec = pow(max(dot(N, H), 0.0), 32.0) * 0.12;
  float rim = pow(1.0 - max(dot(N, V), 0.0), 3.0) * 0.14 * max(N.y, 0.0);

  vec3 col = albedo * (hemi + vec3(1.06, 1.02, 0.95) * (ndl * 0.74 + wrapDiff * 0.26));
  col += vec3(0.95, 0.97, 1.0) * spec + vec3(0.55, 0.75, 0.92) * rim;

  if (uWaterEnabled > 0.5 && vElevM < uSeaLevelM) {
    float depthM = uSeaLevelM - vElevM;
    float absorb = 1.0 - exp(-depthM * 0.00018 * (0.4 + uWaterOpacity));
    col = mix(col, vec3(0.03, 0.16, 0.30), absorb * 0.48 * uWaterOpacity);
  }

  if (uShowContours > 0.5) {
    float stepM = 500.0;
    float cFrac = abs(fract((vElevM - uSeaLevelM) / stepM + 0.5) - 0.5);
    float cDeriv = max(fwidth((vElevM - uSeaLevelM) / stepM), 0.001);
    float cLine = 1.0 - smoothstep(0.0, cDeriv * 1.35, cFrac);
    vec3 contourColor = vElevM >= uSeaLevelM ? vec3(0.95, 0.89, 0.72) : vec3(0.38, 0.82, 0.98);
    col = mix(col, contourColor, cLine * 0.28);
  }

  fragColor = vec4(col, 1.0);
}
`;
export const DETAIL_TILE_VERTEX_SHADER = /* glsl */ `
precision highp float;
precision highp int;

${DEM_BILINEAR_GLSL}

attribute vec2 aGeoUv;
attribute float aElevM;
attribute vec2 aGradXZ;
attribute float aSkirt;

uniform vec2 uPlaneSize;
uniform float uHeightScale;
uniform vec2 uDetailCenter;
uniform vec2 uDetailHalfSpan;
uniform vec2 uTileWrapOffset;
uniform float uPolarFlip;
uniform float uTileLift;

out vec2 vPatchUv;
out float vElevM;
out vec2 vGradXZ;
out vec3 vWorldPos;

void main() {
  float rawU = aGeoUv.x + uTileWrapOffset.x;
  float rawV = uPolarFlip > 0.5 ? (uTileWrapOffset.y - aGeoUv.y) : (aGeoUv.y + uTileWrapOffset.y);

  float worldX = (rawU - 0.5) * uPlaneSize.x;
  float worldZ = (rawV - 0.5) * uPlaneSize.y;

  float baseElevM = sampleDemMeters(vec2(rawU, rawV));
  vec2 texel = 1.0 / uDemSize;
  float dxBase = 2.0 * texel.x * uPlaneSize.x;
  float dzBase = 2.0 * texel.y * uPlaneSize.y;
  float bL = sampleDemMeters(vec2(rawU - texel.x, rawV));
  float bR = sampleDemMeters(vec2(rawU + texel.x, rawV));
  float bU = sampleDemMeters(vec2(rawU, rawV - texel.y));
  float bD = sampleDemMeters(vec2(rawU, rawV + texel.y));
  vec2 baseGrad = vec2((bR - bL) / dxBase, (bD - bU) / dzBase);

  vec2 tileGrad = uPolarFlip > 0.5 ? vec2(aGradXZ.x, -aGradXZ.y) : aGradXZ;

  vec2 normDist = abs(vec2(worldX, worldZ) - uDetailCenter) / max(uDetailHalfSpan, vec2(0.001));
  float edgeMetric = max(normDist.x, normDist.y);
  float blend = 1.0 - smoothstep(0.84, 1.0, edgeMetric);

  float elevM = mix(baseElevM, aElevM, blend);
  float skirtDrop = aSkirt * (0.035 + 160.0 * uHeightScale) * max(blend, 0.25);
  float y = elevM * uHeightScale + uTileLift * blend - skirtDrop;

  vPatchUv = uv;
  vElevM = elevM;
  vGradXZ = mix(baseGrad, tileGrad, blend);

  vec4 wp = modelMatrix * vec4(worldX, y, worldZ, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
export const DETAIL_TILE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

${HYPSOMETRIC_RAMP_GLSL}

uniform sampler2D uDetailSatTex;
uniform float uFlipSatY;
uniform float uHeightScale;
uniform float uSeaLevelM;
uniform int uShadingMode;
uniform float uShowContours;
uniform float uWaterEnabled;
uniform float uWaterOpacity;
uniform vec3 uSunDir;
uniform vec2 uCropWorldMin;
uniform vec2 uCropWorldMax;
uniform float uUseCropClip;

in vec2 vPatchUv;
in float vElevM;
in vec2 vGradXZ;
in vec3 vWorldPos;

out vec4 fragColor;

void main() {
  if (uUseCropClip > 0.5) {
    if (
      vWorldPos.x < uCropWorldMin.x || vWorldPos.x > uCropWorldMax.x ||
      vWorldPos.z < uCropWorldMin.y || vWorldPos.z > uCropWorldMax.y
    ) {
      discard;
    }
  }

  vec3 N = normalize(vec3(-vGradXZ.x * uHeightScale, 1.0, -vGradXZ.y * uHeightScale));
  vec3 L = normalize(uSunDir);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 H = normalize(L + V);

  vec2 satUv = uFlipSatY > 0.5 ? vec2(vPatchUv.x, 1.0 - vPatchUv.y) : vPatchUv;
  vec3 satCol = texture(uDetailSatTex, satUv).rgb;
  float landMask = smoothstep(uSeaLevelM - 25.0, uSeaLevelM + 20.0, vElevM);

  vec3 albedo;
  if (uShadingMode == 0) {
    vec3 bathyCol = hypsometricColor(vElevM, uSeaLevelM);
    float highSnow = smoothstep(5000.0, 7200.0, vElevM) * smoothstep(0.3, 0.85, N.y);
    vec3 enhancedLand = mix(satCol * 1.06, vec3(0.96, 0.98, 1.0), highSnow * 0.35);
    albedo = mix(mix(satCol, bathyCol, 0.52), enhancedLand, landMask);
  } else if (uShadingMode == 1) {
    albedo = hypsometricColor(vElevM, uSeaLevelM);
  } else {
    vec3 landClay = mix(vec3(0.76, 0.73, 0.67), vec3(0.95, 0.94, 0.92), clamp((vElevM - uSeaLevelM) / 7000.0, 0.0, 1.0));
    vec3 seaClay = mix(vec3(0.45, 0.54, 0.60), vec3(0.18, 0.24, 0.31), clamp((uSeaLevelM - vElevM) / 9000.0, 0.0, 1.0));
    albedo = mix(seaClay, landClay, landMask);
  }

  float ndl = max(dot(N, L), 0.0);
  float wrapDiff = max((dot(N, L) + 0.25) / 1.25, 0.0);
  vec3 hemi = mix(vec3(0.11, 0.14, 0.19), vec3(0.42, 0.54, 0.68), N.y * 0.5 + 0.5) * 0.42;
  float specPower = mix(18.0, 42.0, smoothstep(4500.0, 7500.0, vElevM));
  float spec = pow(max(dot(N, H), 0.0), specPower) * mix(0.08, 0.22, landMask);
  float rim = pow(1.0 - max(dot(N, V), 0.0), 3.0) * 0.14 * max(N.y, 0.0);

  vec3 col = albedo * (hemi + vec3(1.06, 1.02, 0.95) * (ndl * 0.74 + wrapDiff * 0.26));
  col += vec3(0.95, 0.97, 1.0) * spec + vec3(0.55, 0.75, 0.92) * rim;

  if (uWaterEnabled > 0.5 && vElevM < uSeaLevelM) {
    float depthM = uSeaLevelM - vElevM;
    float absorb = 1.0 - exp(-depthM * 0.00018 * (0.4 + uWaterOpacity));
    col = mix(col, vec3(0.03, 0.16, 0.30), absorb * 0.48 * uWaterOpacity);
  }

  if (uShowContours > 0.5) {
    float stepM = 500.0;
    float cFrac = abs(fract((vElevM - uSeaLevelM) / stepM + 0.5) - 0.5);
    float cDeriv = max(fwidth((vElevM - uSeaLevelM) / stepM), 0.001);
    float cLine = 1.0 - smoothstep(0.0, cDeriv * 1.35, cFrac);
    vec3 contourColor = vElevM >= uSeaLevelM ? vec3(0.95, 0.89, 0.72) : vec3(0.38, 0.82, 0.98);
    col = mix(col, contourColor, cLine * 0.28);
  }

  float dist = length(cameraPosition - vWorldPos);
  float fog = smoothstep(320.0, 950.0, dist) * 0.38;
  col = mix(col, vec3(0.035, 0.055, 0.085), fog);

  fragColor = vec4(col, 1.0);
}
`;
//# sourceMappingURL=shaders.js.map