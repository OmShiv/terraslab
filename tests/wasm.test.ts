import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, beforeAll } from "vitest";
import { TerrainEngine } from "../src/wasm.js";

function encodeTerrarium(elevM: number): [number, number, number, number] {
  const v = Math.max(0, Math.min(65535.99, elevM + 32768));
  const r = Math.floor(v / 256);
  const rem = v - r * 256;
  const g = Math.floor(rem);
  const b = Math.floor((rem - g) * 256);
  return [r, g, b, 255];
}

function encodeMapbox(elevM: number): [number, number, number, number] {
  const v = Math.round((elevM + 10000) * 10);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255];
}

describe("terraslab WASM TerrainEngine", () => {
  let engine: TerrainEngine;

  beforeAll(async () => {
    const wasmBytes = readFileSync(resolve(process.cwd(), "dist/terraslab.wasm"));
    engine = await TerrainEngine.load(wasmBytes);
  });

  it("decodes Terrarium 24-bit RGB and wraps longitude seamlessly", () => {
    const w = 8;
    const h = 4;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const m = x < 4 ? -10984 : 8849;
        rgba.set(encodeTerrarium(m), (y * w + x) * 4);
      }
    }
    const floats = engine.ingestTerrariumRGBA(w, h, rgba);
    expect(floats.length).toBe(w * h);
    expect(engine.minElevationM).toBeCloseTo(-10984, 0);
    expect(engine.maxElevationM).toBeCloseTo(8849, 0);

    expect(engine.sampleElevationUV(0.15, 0.5)).toBeCloseTo(-10984, 0);
    expect(engine.sampleElevationUV(0.85, 0.5)).toBeCloseTo(8849, 0);
    // Wrap u = 1.15 === 0.15
    expect(engine.sampleElevationUV(1.15, 0.5)).toBeCloseTo(-10984, 0);
  });

  it("decodes Mapbox Terrain-RGB encoding accurately", () => {
    const rgba = new Uint8ClampedArray(4 * 4);
    rgba.set(encodeMapbox(4207.3), 0);
    rgba.set(encodeMapbox(-5120.5), 4);
    rgba.set(encodeMapbox(0.0), 8);
    rgba.set(encodeMapbox(8848.8), 12);

    const floats = engine.ingestMapboxRGB(2, 2, rgba);
    expect(floats[0]).toBeCloseTo(4207.3, 1);
    expect(floats[1]).toBeCloseTo(-5120.5, 1);
    expect(floats[2]).toBeCloseTo(0.0, 1);
    expect(floats[3]).toBeCloseTo(8848.8, 1);
  });

  it("extracts peak-to-trench band envelopes and builds crust & water wall geometry", () => {
    const w = 16;
    const h = 8;
    const meters = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        meters[y * w + x] = x < 8 ? -6500 : 5200;
      }
    }
    engine.ingestFloat32Meters(w, h, meters);

    const env = engine.extractBandEnvelope(0, 1, 0, 1, 16);
    expect(env.minM).toBeCloseTo(-6500, 1);
    expect(env.maxM).toBeCloseTo(5200, 1);
    expect(env.maxElevs.length).toBe(16);

    const skirts = engine.buildCrustSkirts(0, 1, 0, 1, 8, 4, 0.001, -12000, 360, 180);
    expect(skirts.vertexCount).toBe((2 * 8 + 2 * 4 + 1) * 6);
    expect(skirts.positions.length).toBe(skirts.vertexCount * 3);

    const water = engine.buildWaterWalls(0, 1, 0, 1, 8, 4, 0.001, 0, 360, 180);
    expect(water.vertexCount).toBeGreaterThan(0);

    const dryWater = engine.buildWaterWalls(0.6, 0.9, 0, 1, 8, 4, 0.001, 0, 360, 180);
    expect(dryWater.vertexCount).toBe(0);
  });

  it("reprojects Web Mercator Terrarium canvases into Equirectangular grids", () => {
    const mercSz = 16;
    const rgba = new Uint8ClampedArray(mercSz * mercSz * 4);
    for (let i = 0; i < mercSz * mercSz; i++) {
      rgba.set(encodeTerrarium(1500), i * 4);
    }
    const eq = engine.ingestMercatorDem(mercSz, rgba, 128, 64);
    expect(eq.length).toBe(128 * 64);
    // Equator row stays at ~1500m, Arctic pole (>85.05°N) smoothly blends toward -4200m
    expect(engine.sampleElevationLatLon(0, 0)).toBeCloseTo(1500, 0);
    expect(engine.sampleElevationLatLon(89.5, 0)).toBeLessThan(0);
  });

  it("folds polar coordinates, builds EW-open ribbon cutaways, and synthesizes per-tile meshes", () => {
    const w = 8;
    const h = 4;
    const meters = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        meters[y * w + x] = x < 4 ? -4500 : 3500;
      }
    }
    engine.ingestFloat32Meters(w, h, meters);

    // Crossing North Pole reflects latitude and shifts longitude by +0.5
    expect(engine.sampleElevationUV(0.15, -0.5)).toBeCloseTo(3500, 1);

    const ribbonCrust = engine.buildCrustSkirtsEx(-1, 2, 0, 1, 12, 4, 0.001, -12000, 360, 180, false, false);
    expect(ribbonCrust.vertexCount).toBe(2 * 12 * 6);

    const ribbonWater = engine.buildWaterWallsEx(-1, 2, 0, 1, 12, 4, 0.001, 0, 360, 180, false);
    expect(ribbonWater.vertexCount).toBeGreaterThan(0);
    expect(ribbonWater.vertexCount).toBeLessThanOrEqual(2 * 12 * 6);

    const tilePx = 16;
    const rgba = new Uint8ClampedArray(tilePx * tilePx * 4);
    for (let y = 0; y < tilePx; y++) {
      for (let x = 0; x < tilePx; x++) {
        rgba.set(encodeTerrarium(1200 + x * 90), (y * tilePx + x) * 4);
      }
    }
    const tileElev = engine.decodeTerrariumTile(tilePx, rgba);
    expect(tileElev[0]).toBeCloseTo(1200, 0);
    expect(tileElev[15]).toBeCloseTo(1200 + 15 * 90, 0);

    const meshRes = 8;
    const expectedVerts = (meshRes + 1) * (meshRes + 1) + 4 * (meshRes + 1);
    const tileMesh = engine.buildTileMeshFromElev(tileElev, tilePx, 5, 24, 13, meshRes, 360, 180);
    expect(tileMesh.vertexCount).toBe(expectedVerts);
    expect(tileMesh.skirts[0]).toBe(0);
    expect(tileMesh.skirts[expectedVerts - 1]).toBe(1);
    expect(tileMesh.grads[2 * 4]).toBeGreaterThan(0);
  });
});
