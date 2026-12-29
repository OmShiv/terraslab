import * as THREE from "three";
import { TerrainEngine, type CropUVBounds } from "./wasm.js";
import {
  TERRAIN_VERTEX_SHADER,
  TERRAIN_FRAGMENT_SHADER,
  CRUST_SKIRT_VERTEX_SHADER,
  CRUST_SKIRT_FRAGMENT_SHADER,
  WATER_SURFACE_VERTEX_SHADER,
  WATER_SURFACE_FRAGMENT_SHADER,
  WATER_WALL_VERTEX_SHADER,
  WATER_WALL_FRAGMENT_SHADER,
  DETAIL_PATCH_VERTEX_SHADER,
  DETAIL_PATCH_FRAGMENT_SHADER,
} from "./shaders.js";

export type ShadingMode = "satellite" | "hypsometric" | "sculpted";
export type QualityProfile = "desktop" | "mobile";

export interface ReliefSlabOptions {
  engine: TerrainEngine;
  elevationMeters: Float32Array;
  satelliteTexture?: THREE.Texture | null;
  bathymetryTexture?: THREE.Texture | null;
  planeWidth?: number;
  planeDepth?: number;
  metersPerUnit?: number;
  baseMantleElevM?: number;
  quality?: QualityProfile;
  exaggeration?: number;
  seaLevelM?: number;
  waterEnabled?: boolean;
  waterOpacity?: number;
  shadingMode?: ShadingMode;
  showContours?: boolean;
  sunDirection?: THREE.Vector3;
}

export interface TerrainHitResult {
  lat: number;
  lon: number;
  u: number;
  v: number;
  elevationM: number;
  worldPoint: THREE.Vector3;
}

export interface DetailStreamerOptions {
  engine: TerrainEngine;
  planeWidth?: number;
  planeDepth?: number;
  demTileUrl: (z: number, x: number, y: number) => string;
  imageryTileUrl?: (z: number, x: number, y: number) => string;
  uniforms: Record<string, THREE.IUniform>;
  onStatus?: (label: string) => void;
  meshRes?: number;
  maxZoom?: number;
  tilesPerSide?: number;
  maxDistance?: number;
  debounceMs?: number;
  idleLabel?: string;
}

const SHADING_TO_INT: Record<ShadingMode, number> = {
  satellite: 0,
  hypsometric: 1,
  sculpted: 2,
};

/**
 * Plug-and-play Three.js / WebGL2 3D relief & bathymetry slab with GPU R32F DEM
 * displacement, Rust WASM stratified crustal cutaway walls, physical translucent
 * ocean volume + aquarium glass walls, and iterative heightfield raycasting.
 */
export class ReliefSlab {
  public readonly group = new THREE.Group();
  public readonly uniforms: Record<string, THREE.IUniform>;
  public readonly terrainMesh: THREE.Mesh;
  public readonly crustMesh: THREE.Mesh;
  public readonly waterTopMesh: THREE.Mesh;
  public readonly waterWallMesh: THREE.Mesh;
  public readonly perimeterLine: THREE.LineLoop;

  public readonly planeWidth: number;
  public readonly planeDepth: number;
  public readonly metersPerUnit: number;
  public readonly baseMantleElevM: number;
  public readonly engine: TerrainEngine;

  private demTexture: THREE.DataTexture;
  private crustGeo = new THREE.BufferGeometry();
  private waterWallGeo = new THREE.BufferGeometry();
  private perimeterGeo = new THREE.BufferGeometry();
  private skirtSegsX: number;
  private skirtSegsZ: number;

  private exaggeration: number;
  private seaLevelM: number;
  private waterEnabled: boolean;
  private waterOpacity: number;
  private crop: CropUVBounds = { u0: 0, u1: 1, v0: 0, v1: 1 };

  private rayHitPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private rayHitPt = new THREE.Vector3();

  constructor(options: ReliefSlabOptions) {
    this.engine = options.engine;
    this.planeWidth = options.planeWidth ?? 360;
    this.planeDepth = options.planeDepth ?? 180;
    this.metersPerUnit = options.metersPerUnit ?? 111_319.5;
    this.baseMantleElevM = options.baseMantleElevM ?? -12_600;

    const mobile = options.quality === "mobile";
    this.skirtSegsX = mobile ? 160 : 360;
    this.skirtSegsZ = mobile ? 80 : 180;

    this.exaggeration = options.exaggeration ?? 48;
    this.seaLevelM = options.seaLevelM ?? 0;
    this.waterEnabled = options.waterEnabled ?? true;
    this.waterOpacity = options.waterOpacity ?? 0.74;

    this.demTexture = new THREE.DataTexture(
      options.elevationMeters,
      this.engine.demWidth,
      this.engine.demHeight,
      THREE.RedFormat,
      THREE.FloatType
    );
    this.demTexture.minFilter = THREE.NearestFilter;
    this.demTexture.magFilter = THREE.NearestFilter;
    this.demTexture.wrapS = THREE.RepeatWrapping;
    this.demTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.demTexture.flipY = false;
    this.demTexture.needsUpdate = true;

    const fallbackTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    fallbackTex.needsUpdate = true;

    const sunDir = (options.sunDirection ?? new THREE.Vector3(0.62, 0.68, 0.38)).clone().normalize();
    const hs = this.getHeightScale();

    this.uniforms = {
      uDemTex: { value: this.demTexture },
      uDemSize: { value: new THREE.Vector2(this.engine.demWidth, this.engine.demHeight) },
      uSatTex: { value: options.satelliteTexture ?? fallbackTex },
      uBathyTex: { value: options.bathymetryTexture ?? fallbackTex },
      uHasSatTex: { value: options.satelliteTexture ? 1.0 : 0.0 },
      uHasBathyTex: { value: options.bathymetryTexture ? 1.0 : 0.0 },
      uCropMin: { value: new THREE.Vector2(0, 0) },
      uCropMax: { value: new THREE.Vector2(1, 1) },
      uPlaneSize: { value: new THREE.Vector2(this.planeWidth, this.planeDepth) },
      uHeightScale: { value: hs },
      uSeaLevelM: { value: this.seaLevelM },
      uSeaY: { value: this.seaLevelM * hs },
      uShadingMode: { value: SHADING_TO_INT[options.shadingMode ?? "satellite"] },
      uShowContours: { value: options.showContours ? 1.0 : 0.0 },
      uWaterEnabled: { value: this.waterEnabled ? 1.0 : 0.0 },
      uWaterOpacity: { value: this.waterOpacity },
      uSunDir: { value: sunDir },
      uTime: { value: 0 },
    };

    const terrainGeo = new THREE.PlaneGeometry(1, 1, mobile ? 256 : 640, mobile ? 128 : 320);
    const terrainMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: TERRAIN_VERTEX_SHADER,
      fragmentShader: TERRAIN_FRAGMENT_SHADER,
      uniforms: this.uniforms,
      side: THREE.FrontSide,
    });
    this.terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    this.terrainMesh.frustumCulled = false;
    this.group.add(this.terrainMesh);

    const crustMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CRUST_SKIRT_VERTEX_SHADER,
      fragmentShader: CRUST_SKIRT_FRAGMENT_SHADER,
      uniforms: {
        uSeaLevelM: this.uniforms.uSeaLevelM,
        uSunDir: this.uniforms.uSunDir,
      },
      side: THREE.DoubleSide,
    });
    this.crustMesh = new THREE.Mesh(this.crustGeo, crustMat);
    this.crustMesh.frustumCulled = false;
    this.group.add(this.crustMesh);

    const waterTopGeo = new THREE.PlaneGeometry(1, 1, mobile ? 64 : 128, mobile ? 32 : 64);
    const waterTopMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: WATER_SURFACE_VERTEX_SHADER,
      fragmentShader: WATER_SURFACE_FRAGMENT_SHADER,
      uniforms: this.uniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.waterTopMesh = new THREE.Mesh(waterTopGeo, waterTopMat);
    this.waterTopMesh.renderOrder = 3;
    this.waterTopMesh.frustumCulled = false;
    this.group.add(this.waterTopMesh);

    const waterWallMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: WATER_WALL_VERTEX_SHADER,
      fragmentShader: WATER_WALL_FRAGMENT_SHADER,
      uniforms: {
        uWaterOpacity: this.uniforms.uWaterOpacity,
        uSunDir: this.uniforms.uSunDir,
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.waterWallMesh = new THREE.Mesh(this.waterWallGeo, waterWallMat);
    this.waterWallMesh.renderOrder = 4;
    this.waterWallMesh.frustumCulled = false;
    this.group.add(this.waterWallMesh);

    const perimeterMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.32,
    });
    this.perimeterLine = new THREE.LineLoop(this.perimeterGeo, perimeterMat);
    this.group.add(this.perimeterLine);

    this.rebuildSkirts();
  }

  getHeightScale(): number {
    return this.exaggeration / this.metersPerUnit;
  }

  setExaggeration(exaggeration: number): void {
    this.exaggeration = exaggeration;
    this.rebuildSkirts();
  }

  setSeaLevel(seaLevelM: number): void {
    this.seaLevelM = seaLevelM;
    this.rebuildSkirts();
  }

  setWater(enabled: boolean, opacity?: number): void {
    this.waterEnabled = enabled;
    if (opacity !== undefined) this.waterOpacity = opacity;
    this.rebuildSkirts();
  }

  setWaterOpacity(opacity: number): void {
    this.waterOpacity = opacity;
    this.uniforms.uWaterOpacity.value = opacity;
  }

  setShadingMode(mode: ShadingMode | number): void {
    this.uniforms.uShadingMode.value = typeof mode === "number" ? mode : SHADING_TO_INT[mode];
  }

  setContours(enabled: boolean): void {
    this.uniforms.uShowContours.value = enabled ? 1.0 : 0.0;
  }

  setCropBounds(bounds: CropUVBounds): void {
    this.crop = { ...bounds };
    this.rebuildSkirts();
  }

  setCropLatLon(lonMin: number, lonMax: number, latMin: number, latMax: number): void {
    this.setCropBounds({
      u0: (lonMin + 180) / 360,
      u1: (lonMax + 180) / 360,
      v0: (90 - latMax) / 180,
      v1: (90 - latMin) / 180,
    });
  }

  update(timeSeconds: number): void {
    this.uniforms.uTime.value = timeSeconds;
  }

  rebuildSkirts(): void {
    const hs = this.getHeightScale();
    const { u0, u1, v0, v1 } = this.crop;

    this.uniforms.uCropMin.value.set(u0, v0);
    this.uniforms.uCropMax.value.set(u1, v1);
    this.uniforms.uHeightScale.value = hs;
    this.uniforms.uSeaLevelM.value = this.seaLevelM;
    this.uniforms.uSeaY.value = this.seaLevelM * hs;
    this.uniforms.uWaterEnabled.value = this.waterEnabled ? 1.0 : 0.0;
    this.uniforms.uWaterOpacity.value = this.waterOpacity;

    const crustBuf = this.engine.buildCrustSkirts(
      u0,
      u1,
      v0,
      v1,
      this.skirtSegsX,
      this.skirtSegsZ,
      hs,
      this.baseMantleElevM,
      this.planeWidth,
      this.planeDepth
    );
    this.crustGeo.setAttribute("position", new THREE.BufferAttribute(crustBuf.positions, 3));
    this.crustGeo.setAttribute("normal", new THREE.BufferAttribute(crustBuf.normals, 3));
    this.crustGeo.setAttribute("aElevM", new THREE.BufferAttribute(crustBuf.scalar, 1));
    this.crustGeo.setDrawRange(0, crustBuf.vertexCount);

    this.waterTopMesh.visible = this.waterEnabled;
    this.waterWallMesh.visible = this.waterEnabled;
    if (this.waterEnabled) {
      const waterBuf = this.engine.buildWaterWalls(
        u0,
        u1,
        v0,
        v1,
        this.skirtSegsX,
        this.skirtSegsZ,
        hs,
        this.seaLevelM,
        this.planeWidth,
        this.planeDepth
      );
      this.waterWallGeo.setAttribute("position", new THREE.BufferAttribute(waterBuf.positions, 3));
      this.waterWallGeo.setAttribute("normal", new THREE.BufferAttribute(waterBuf.normals, 3));
      this.waterWallGeo.setAttribute("aDepthM", new THREE.BufferAttribute(waterBuf.scalar, 1));
      this.waterWallGeo.setDrawRange(0, waterBuf.vertexCount);
    }

    const x0 = (u0 - 0.5) * this.planeWidth;
    const x1 = (u1 - 0.5) * this.planeWidth;
    const z0 = (v0 - 0.5) * this.planeDepth;
    const z1 = (v1 - 0.5) * this.planeDepth;
    const seaY = this.seaLevelM * hs + 0.01;
    this.perimeterGeo.setFromPoints([
      new THREE.Vector3(x0, seaY, z0),
      new THREE.Vector3(x1, seaY, z0),
      new THREE.Vector3(x1, seaY, z1),
      new THREE.Vector3(x0, seaY, z1),
    ]);
  }

  /** Iterative heightfield intersection against the displaced terrain using Rust WASM. */
  raycastTerrain(ray: THREE.Ray): TerrainHitResult | null {
    this.rayHitPlane.constant = 0;
    if (!ray.intersectPlane(this.rayHitPlane, this.rayHitPt)) return null;

    const hs = this.getHeightScale();
    for (let iter = 0; iter < 4; iter++) {
      const u = this.rayHitPt.x / this.planeWidth + 0.5;
      const v = this.rayHitPt.z / this.planeDepth + 0.5;
      if (u < 0 || u > 1 || v < 0 || v > 1) break;
      const hY = this.engine.sampleElevationUV(u, v) * hs;
      this.rayHitPlane.constant = -hY;
      if (!ray.intersectPlane(this.rayHitPlane, this.rayHitPt)) break;
    }

    const u = this.rayHitPt.x / this.planeWidth + 0.5;
    const v = this.rayHitPt.z / this.planeDepth + 0.5;
    if (u < this.crop.u0 || u > this.crop.u1 || v < this.crop.v0 || v > this.crop.v1) {
      return null;
    }
    const elevationM = this.engine.sampleElevationUV(u, v);
    return {
      u,
      v,
      lat: 90 - 180 * v,
      lon: u * 360 - 180,
      elevationM,
      worldPoint: new THREE.Vector3(this.rayHitPt.x, elevationM * hs, this.rayHitPt.z),
    };
  }

  dispose(): void {
    this.terrainMesh.geometry.dispose();
    (this.terrainMesh.material as THREE.Material).dispose();
    this.crustGeo.dispose();
    (this.crustMesh.material as THREE.Material).dispose();
    this.waterTopMesh.geometry.dispose();
    (this.waterTopMesh.material as THREE.Material).dispose();
    this.waterWallGeo.dispose();
    (this.waterWallMesh.material as THREE.Material).dispose();
    this.perimeterGeo.dispose();
    (this.perimeterLine.material as THREE.Material).dispose();
    this.demTexture.dispose();
  }
}

interface LoadedPatchMeta {
  key: string;
  z: number;
  tx0: number;
  ty0: number;
  tilesX: number;
  tilesY: number;
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
  demRgba: Uint8ClampedArray;
  imgW: number;
  imgH: number;
  satTexture: THREE.CanvasTexture;
}

function latToMercY(latDeg: number): number {
  const clamped = Math.max(-85.0, Math.min(85.0, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) * 0.5;
}

function mercYToLat(my: number): number {
  const n = Math.PI * (1 - 2 * my);
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}

function loadTileImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    const onAbort = () => {
      img.src = "";
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    img.onload = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve(img);
    };
    img.onerror = () => {
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`Tile failed: ${url}`));
    };
    img.src = url;
  });
}

/**
 * Streams higher-zoom Web Mercator DEM & satellite imagery tiles on demand when
 * zoomed into a region, using Rust WASM `buildDetailPatch` to synthesize a feathered 3D overlay.
 */
export class RegionalDetailStreamer {
  public readonly mesh: THREE.Mesh;
  public readonly material: THREE.ShaderMaterial;
  private geometry = new THREE.BufferGeometry();
  private engine: TerrainEngine;
  private planeW: number;
  private planeD: number;
  private demTileUrl: (z: number, x: number, y: number) => string;
  private imageryTileUrl: (z: number, x: number, y: number) => string;
  private onStatus?: (label: string) => void;
  private meshRes: number;
  private maxZoom: number;
  private tilesPerSide: number;
  private maxDistance: number;
  private debounceMs: number;
  private idleLabel: string;

  private activeMeta: LoadedPatchMeta | null = null;
  private inflightKey: string | null = null;
  private abortCtrl: AbortController | null = null;
  private debounceTimer: number | null = null;

  constructor(options: DetailStreamerOptions) {
    this.engine = options.engine;
    this.planeW = options.planeWidth ?? 360;
    this.planeD = options.planeDepth ?? 180;
    this.demTileUrl = options.demTileUrl;
    this.imageryTileUrl =
      options.imageryTileUrl ??
      ((z, x, y) =>
        `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`);
    this.onStatus = options.onStatus;
    this.meshRes = options.meshRes ?? 160;
    this.maxZoom = options.maxZoom ?? 9;
    this.tilesPerSide = options.tilesPerSide ?? 3;
    this.maxDistance = options.maxDistance ?? 125;
    this.debounceMs = options.debounceMs ?? 240;
    this.idleLabel = options.idleLabel ?? "Global 4K DEM + NASA Blue Marble";

    const indices: number[] = [];
    const cols = this.meshRes + 1;
    for (let rz = 0; rz < this.meshRes; rz++) {
      for (let rx = 0; rx < this.meshRes; rx++) {
        const a = rz * cols + rx;
        const b = a + 1;
        const c = (rz + 1) * cols + rx;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    this.geometry.setIndex(indices);

    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: DETAIL_PATCH_VERTEX_SHADER,
      fragmentShader: DETAIL_PATCH_FRAGMENT_SHADER,
      uniforms: {
        uDetailSatTex: { value: null },
        uSeaLevelM: options.uniforms.uSeaLevelM,
        uShadingMode: options.uniforms.uShadingMode,
        uShowContours: options.uniforms.uShowContours,
        uWaterEnabled: options.uniforms.uWaterEnabled,
        uWaterOpacity: options.uniforms.uWaterOpacity,
        uSunDir: options.uniforms.uSunDir,
      },
      side: THREE.FrontSide,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
  }

  scheduleUpdate(
    targetWorldX: number,
    targetWorldZ: number,
    cameraDist: number,
    heightScale: number,
    cropBounds: CropUVBounds
  ): void {
    if (cameraDist > this.maxDistance) {
      if (this.mesh.visible) {
        this.mesh.visible = false;
        this.onStatus?.(this.idleLabel);
      }
      return;
    }

    let z = 5;
    if (cameraDist < 78) z = 6;
    if (cameraDist < 48) z = 7;
    if (cameraDist < 28) z = 8;
    if (cameraDist < 16) z = 9;
    z = Math.min(z, this.maxZoom);

    const u = Math.max(cropBounds.u0 + 0.01, Math.min(cropBounds.u1 - 0.01, targetWorldX / this.planeW + 0.5));
    const v = Math.max(cropBounds.v0 + 0.01, Math.min(cropBounds.v1 - 0.01, targetWorldZ / this.planeD + 0.5));
    const lat = 90 - 180 * v;
    if (Math.abs(lat) > 82) {
      this.mesh.visible = false;
      return;
    }

    const n = 1 << z;
    const cx = Math.floor(u * n);
    const cy = Math.floor(latToMercY(lat) * n);
    const tilesX = Math.min(n, this.tilesPerSide);
    const tilesY = Math.min(n, this.tilesPerSide);
    const half = Math.floor(tilesX / 2);
    const tx0 = Math.max(0, Math.min(n - tilesX, cx - half));
    const ty0 = Math.max(0, Math.min(n - tilesY, cy - half));

    const key = `${z}/${tx0}/${ty0}/${cropBounds.u0.toFixed(2)}_${cropBounds.u1.toFixed(2)}_${cropBounds.v0.toFixed(2)}_${cropBounds.v1.toFixed(2)}`;
    if (this.activeMeta?.key === key) {
      this.mesh.visible = true;
      return;
    }
    if (this.inflightKey === key) return;

    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.fetchAndBuild(key, z, tx0, ty0, tilesX, tilesY, heightScale, cropBounds);
    }, this.debounceMs);
  }

  rebuildVerticalScale(heightScale: number): void {
    if (!this.activeMeta || !this.mesh.visible) return;
    this.uploadFromMeta(this.activeMeta, heightScale);
  }

  dispose(): void {
    this.abortCtrl?.abort();
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.activeMeta?.satTexture.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }

  private async fetchAndBuild(
    key: string,
    z: number,
    tx0: number,
    ty0: number,
    tilesX: number,
    tilesY: number,
    heightScale: number,
    cropBounds: CropUVBounds
  ): Promise<void> {
    this.abortCtrl?.abort();
    this.abortCtrl = new AbortController();
    const signal = this.abortCtrl.signal;
    this.inflightKey = key;
    this.onStatus?.(`Streaming Live z${z} Elevation + Satellite…`);

    const n = 1 << z;
    const rawUMin = tx0 / n;
    const rawUMax = (tx0 + tilesX) / n;
    const latNorth = mercYToLat(ty0 / n);
    const latSouth = mercYToLat((ty0 + tilesY) / n);
    const rawVMin = (90 - latNorth) / 180;
    const rawVMax = (90 - latSouth) / 180;

    const uMin = Math.max(rawUMin, cropBounds.u0);
    const uMax = Math.min(rawUMax, cropBounds.u1);
    const vMin = Math.max(rawVMin, cropBounds.v0);
    const vMax = Math.min(rawVMax, cropBounds.v1);
    if (uMax - uMin < 0.0005 || vMax - vMin < 0.0005) {
      this.mesh.visible = false;
      return;
    }

    const tileSz = 256;
    const imgW = tilesX * tileSz;
    const imgH = tilesY * tileSz;

    try {
      const demPromises: Promise<{ dx: number; dy: number; img: HTMLImageElement }>[] = [];
      const satPromises: Promise<{ dx: number; dy: number; img: HTMLImageElement }>[] = [];

      for (let dy = 0; dy < tilesY; dy++) {
        for (let dx = 0; dx < tilesX; dx++) {
          const tx = tx0 + dx;
          const ty = ty0 + dy;
          demPromises.push(loadTileImage(this.demTileUrl(z, tx, ty), signal).then((img) => ({ dx, dy, img })));
          satPromises.push(loadTileImage(this.imageryTileUrl(z, tx, ty), signal).then((img) => ({ dx, dy, img })));
        }
      }

      const [demTiles, satTiles] = await Promise.all([Promise.all(demPromises), Promise.all(satPromises)]);
      if (signal.aborted) return;

      const demCanvas = document.createElement("canvas");
      demCanvas.width = imgW;
      demCanvas.height = imgH;
      const demCtx = demCanvas.getContext("2d", { willReadFrequently: true })!;
      for (const t of demTiles) {
        demCtx.drawImage(t.img, t.dx * tileSz, t.dy * tileSz, tileSz, tileSz);
      }
      const demRgba = demCtx.getImageData(0, 0, imgW, imgH).data;

      const satCanvas = document.createElement("canvas");
      satCanvas.width = imgW;
      satCanvas.height = imgH;
      const satCtx = satCanvas.getContext("2d")!;
      for (const t of satTiles) {
        satCtx.drawImage(t.img, t.dx * tileSz, t.dy * tileSz, tileSz, tileSz);
      }
      const satTexture = new THREE.CanvasTexture(satCanvas);
      satTexture.colorSpace = THREE.NoColorSpace;
      satTexture.anisotropy = 8;
      satTexture.minFilter = THREE.LinearMipmapLinearFilter;
      satTexture.magFilter = THREE.LinearFilter;

      this.activeMeta?.satTexture.dispose();
      this.activeMeta = {
        key,
        z,
        tx0,
        ty0,
        tilesX,
        tilesY,
        uMin,
        uMax,
        vMin,
        vMax,
        demRgba,
        imgW,
        imgH,
        satTexture,
      };
      this.inflightKey = null;
      this.material.uniforms.uDetailSatTex.value = satTexture;
      this.uploadFromMeta(this.activeMeta, heightScale);
      this.mesh.visible = true;
      this.onStatus?.(`Live HD Zoom z${z} Active (WASM Mesh)`);
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        this.inflightKey = null;
        this.onStatus?.(this.idleLabel);
      }
    }
  }

  private uploadFromMeta(meta: LoadedPatchMeta, heightScale: number): void {
    const buffers = this.engine.buildDetailPatch(
      meta.demRgba,
      meta.imgW,
      meta.imgH,
      meta.z,
      meta.tx0,
      meta.ty0,
      meta.tilesX,
      meta.tilesY,
      meta.uMin,
      meta.uMax,
      meta.vMin,
      meta.vMax,
      this.meshRes,
      this.meshRes,
      this.planeW,
      this.planeD,
      heightScale
    );

    this.geometry.setAttribute("position", new THREE.BufferAttribute(buffers.positions, 3));
    this.geometry.setAttribute("normal", new THREE.BufferAttribute(buffers.normals, 3));
    this.geometry.setAttribute("uv", new THREE.BufferAttribute(buffers.uvs, 2));
    this.geometry.setAttribute("aElevM", new THREE.BufferAttribute(buffers.elevations, 1));
    this.geometry.computeBoundingSphere();
  }
}
