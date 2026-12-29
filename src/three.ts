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
  DETAIL_TILE_VERTEX_SHADER,
  DETAIL_TILE_FRAGMENT_SHADER,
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
  infiniteScroll?: boolean;
}

export interface TerrainHitResult {
  lat: number;
  lon: number;
  u: number;
  v: number;
  elevationM: number;
  worldPoint: THREE.Vector3;
}

export interface BaseAssetUpdate {
  elevationMeters?: Float32Array;
  demWidth?: number;
  demHeight?: number;
  satelliteTexture?: THREE.Texture | null;
  bathymetryTexture?: THREE.Texture | null;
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

function fract(x: number): number {
  return x - Math.floor(x);
}

/** Folds unwrapped UV coordinates across antimeridian and polar great-circle reflection. */
export function foldGeoUV(u: number, v: number): [number, number] {
  const p = v - 2 * Math.floor(v * 0.5);
  if (p <= 1) {
    return [fract(u), Math.max(0, Math.min(1, p))];
  }
  return [fract(u + 0.5), Math.max(0, Math.min(1, 2 - p))];
}

function configureBaseWrap(tex: THREE.Texture | null | undefined): THREE.Texture | null {
  if (!tex) return null;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Plug-and-play Three.js / WebGL2 3D relief & bathymetry slab with GPU R32F DEM
 * displacement, optional 3x3 infinite-scroll world continuation, Rust WASM stratified
 * crustal cutaway walls (full box or endless E-W ribbon), physical translucent ocean
 * volume + aquarium glass walls, and iterative heightfield raycasting.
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

  private terrainGeo: THREE.PlaneGeometry;
  private waterTopGeo: THREE.PlaneGeometry;
  private terrainTiles: THREE.Mesh[] = [];
  private waterTopTiles: THREE.Mesh[] = [];
  private terrainTileMats: THREE.ShaderMaterial[] = [];
  private waterTopTileMats: THREE.ShaderMaterial[] = [];

  private demTexture: THREE.DataTexture;
  private fallbackTex: THREE.DataTexture;
  private ownedSatTex: THREE.Texture | null = null;
  private ownedBathyTex: THREE.Texture | null = null;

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

  private infiniteScroll = false;
  private infiniteRibbonCutaway = false;
  private centerCellX = 0;
  private centerCellZ = 0;
  private customElevSampler: ((u: number, v: number) => number | null) | null = null;

  private rayHitPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private rayHitPt = new THREE.Vector3();

  constructor(options: ReliefSlabOptions) {
    this.engine = options.engine;
    this.planeWidth = options.planeWidth ?? 360;
    this.planeDepth = options.planeDepth ?? 180;
    this.metersPerUnit = options.metersPerUnit ?? 111_319.5;
    this.baseMantleElevM = options.baseMantleElevM ?? -12_600;
    this.infiniteScroll = options.infiniteScroll ?? false;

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

    this.fallbackTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    this.fallbackTex.needsUpdate = true;

    this.ownedSatTex = configureBaseWrap(options.satelliteTexture);
    this.ownedBathyTex = configureBaseWrap(options.bathymetryTexture);

    const sunDir = (options.sunDirection ?? new THREE.Vector3(0.62, 0.68, 0.38)).clone().normalize();
    const hs = this.getHeightScale();

    this.uniforms = {
      uDemTex: { value: this.demTexture },
      uDemSize: { value: new THREE.Vector2(this.engine.demWidth, this.engine.demHeight) },
      uSatTex: { value: this.ownedSatTex ?? this.fallbackTex },
      uBathyTex: { value: this.ownedBathyTex ?? this.fallbackTex },
      uHasSatTex: { value: this.ownedSatTex ? 1.0 : 0.0 },
      uHasBathyTex: { value: this.ownedBathyTex ? 1.0 : 0.0 },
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

    // Shared 3x3 pool (index 4 is center cell dx=0, dz=0)
    this.terrainGeo = new THREE.PlaneGeometry(1, 1, mobile ? 256 : 512, mobile ? 128 : 256);
    this.waterTopGeo = new THREE.PlaneGeometry(1, 1, mobile ? 48 : 96, mobile ? 24 : 48);

    for (let i = 0; i < 9; i++) {
      const tMat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: TERRAIN_VERTEX_SHADER,
        fragmentShader: TERRAIN_FRAGMENT_SHADER,
        uniforms: {
          ...this.uniforms,
          uCropMin: { value: new THREE.Vector2(0, 0) },
          uCropMax: { value: new THREE.Vector2(1, 1) },
        },
        side: THREE.FrontSide,
      });
      const tMesh = new THREE.Mesh(this.terrainGeo, tMat);
      tMesh.frustumCulled = false;
      this.terrainTileMats.push(tMat);
      this.terrainTiles.push(tMesh);
      this.group.add(tMesh);

      const wMat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: WATER_SURFACE_VERTEX_SHADER,
        fragmentShader: WATER_SURFACE_FRAGMENT_SHADER,
        uniforms: {
          ...this.uniforms,
          uCropMin: { value: new THREE.Vector2(0, 0) },
          uCropMax: { value: new THREE.Vector2(1, 1) },
        },
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const wMesh = new THREE.Mesh(this.waterTopGeo, wMat);
      wMesh.renderOrder = 3;
      wMesh.frustumCulled = false;
      this.waterTopTileMats.push(wMat);
      this.waterTopTiles.push(wMesh);
      this.group.add(wMesh);
    }

    this.terrainMesh = this.terrainTiles[4];
    this.waterTopMesh = this.waterTopTiles[4];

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

  setInfiniteScroll(enabled: boolean): void {
    if (this.infiniteScroll === enabled) return;
    this.infiniteScroll = enabled;
    if (!enabled) {
      this.infiniteRibbonCutaway = false;
      this.centerCellX = 0;
      this.centerCellZ = 0;
    }
    this.rebuildSkirts();
  }

  setInfiniteRibbonCutaway(enabled: boolean): void {
    if (this.infiniteRibbonCutaway === enabled) return;
    this.infiniteRibbonCutaway = enabled;
    this.rebuildSkirts();
  }

  setInfiniteCenterCell(cellX: number, cellZ: number): void {
    if (this.centerCellX === cellX && this.centerCellZ === cellZ) return;
    this.centerCellX = cellX;
    this.centerCellZ = cellZ;
    if (this.infiniteScroll) {
      this.rebuildSkirts();
    }
  }

  setCustomElevationSampler(fn: ((u: number, v: number) => number | null) | null): void {
    this.customElevSampler = fn;
  }

  /** Lazily upgrades the base DEM and/or satellite/bathymetry textures without recreating the slab. */
  updateBaseAssets(update: BaseAssetUpdate): void {
    if (update.elevationMeters) {
      const w = update.demWidth ?? this.engine.demWidth;
      const h = update.demHeight ?? this.engine.demHeight;
      const nextDem = new THREE.DataTexture(
        update.elevationMeters,
        w,
        h,
        THREE.RedFormat,
        THREE.FloatType
      );
      nextDem.minFilter = THREE.NearestFilter;
      nextDem.magFilter = THREE.NearestFilter;
      nextDem.wrapS = THREE.RepeatWrapping;
      nextDem.wrapT = THREE.ClampToEdgeWrapping;
      nextDem.flipY = false;
      nextDem.needsUpdate = true;

      const oldDem = this.demTexture;
      this.demTexture = nextDem;
      this.uniforms.uDemTex.value = nextDem;
      this.uniforms.uDemSize.value.set(w, h);
      oldDem.dispose();
    }

    if (update.satelliteTexture !== undefined) {
      const nextSat = configureBaseWrap(update.satelliteTexture);
      const oldSat = this.ownedSatTex;
      this.ownedSatTex = nextSat;
      this.uniforms.uSatTex.value = nextSat ?? this.fallbackTex;
      this.uniforms.uHasSatTex.value = nextSat ? 1.0 : 0.0;
      if (oldSat && oldSat !== nextSat && oldSat !== this.fallbackTex) {
        oldSat.dispose();
      }
    }

    if (update.bathymetryTexture !== undefined) {
      const nextBathy = configureBaseWrap(update.bathymetryTexture);
      const oldBathy = this.ownedBathyTex;
      this.ownedBathyTex = nextBathy;
      this.uniforms.uBathyTex.value = nextBathy ?? this.fallbackTex;
      this.uniforms.uHasBathyTex.value = nextBathy ? 1.0 : 0.0;
      if (oldBathy && oldBathy !== nextBathy && oldBathy !== this.fallbackTex) {
        oldBathy.dispose();
      }
    }

    this.rebuildSkirts();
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

    // Update 3x3 infinite-scroll pool visibility and UV tile bounds
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const idx = (dz + 1) * 3 + (dx + 1);
        const tMesh = this.terrainTiles[idx];
        const wMesh = this.waterTopTiles[idx];
        const tMat = this.terrainTileMats[idx];
        const wMat = this.waterTopTileMats[idx];

        let tileVisible = false;
        let tu0 = u0;
        let tu1 = u1;
        let tv0 = v0;
        let tv1 = v1;

        if (!this.infiniteScroll) {
          tileVisible = dx === 0 && dz === 0;
        } else if (this.infiniteRibbonCutaway) {
          tileVisible = dz === 0;
          tu0 = this.centerCellX + dx;
          tu1 = tu0 + 1;
          tv0 = this.centerCellZ + v0;
          tv1 = this.centerCellZ + v1;
        } else {
          tileVisible = true;
          tu0 = this.centerCellX + dx;
          tu1 = tu0 + 1;
          tv0 = this.centerCellZ + dz;
          tv1 = tv0 + 1;
        }

        tMesh.visible = tileVisible;
        wMesh.visible = tileVisible && this.waterEnabled;
        if (tileVisible) {
          tMat.uniforms.uCropMin.value.set(tu0, tv0);
          tMat.uniforms.uCropMax.value.set(tu1, tv1);
          wMat.uniforms.uCropMin.value.set(tu0, tv0);
          wMat.uniforms.uCropMax.value.set(tu1, tv1);
        }
      }
    }

    if (this.infiniteScroll && !this.infiniteRibbonCutaway) {
      this.crustMesh.visible = false;
      this.waterWallMesh.visible = false;
      this.perimeterLine.visible = false;
      return;
    }

    const isRibbon = this.infiniteScroll && this.infiniteRibbonCutaway;
    const skU0 = isRibbon ? this.centerCellX - 1 : u0;
    const skU1 = isRibbon ? this.centerCellX + 2 : u1;
    const skV0 = isRibbon ? this.centerCellZ + v0 : v0;
    const skV1 = isRibbon ? this.centerCellZ + v1 : v1;
    const skSegsX = isRibbon ? this.skirtSegsX * 3 : this.skirtSegsX;

    this.crustMesh.visible = true;
    const crustBuf = this.engine.buildCrustSkirtsEx(
      skU0,
      skU1,
      skV0,
      skV1,
      skSegsX,
      this.skirtSegsZ,
      hs,
      this.baseMantleElevM,
      this.planeWidth,
      this.planeDepth,
      !isRibbon,
      !isRibbon
    );
    this.crustGeo.setAttribute("position", new THREE.BufferAttribute(crustBuf.positions, 3));
    this.crustGeo.setAttribute("normal", new THREE.BufferAttribute(crustBuf.normals, 3));
    this.crustGeo.setAttribute("aElevM", new THREE.BufferAttribute(crustBuf.scalar, 1));
    this.crustGeo.setDrawRange(0, crustBuf.vertexCount);

    this.waterWallMesh.visible = this.waterEnabled;
    if (this.waterEnabled) {
      const waterBuf = this.engine.buildWaterWallsEx(
        skU0,
        skU1,
        skV0,
        skV1,
        skSegsX,
        this.skirtSegsZ,
        hs,
        this.seaLevelM,
        this.planeWidth,
        this.planeDepth,
        !isRibbon
      );
      this.waterWallGeo.setAttribute("position", new THREE.BufferAttribute(waterBuf.positions, 3));
      this.waterWallGeo.setAttribute("normal", new THREE.BufferAttribute(waterBuf.normals, 3));
      this.waterWallGeo.setAttribute("aDepthM", new THREE.BufferAttribute(waterBuf.scalar, 1));
      this.waterWallGeo.setDrawRange(0, waterBuf.vertexCount);
    }

    this.perimeterLine.visible = !isRibbon;
    if (!isRibbon) {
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
  }

  private sampleElevAny(rawU: number, rawV: number): number {
    if (this.customElevSampler) {
      const hit = this.customElevSampler(rawU, rawV);
      if (hit !== null) return hit;
    }
    return this.engine.sampleElevationUV(rawU, rawV);
  }

  /** Iterative heightfield intersection against the displaced terrain using Rust WASM / live tiles. */
  raycastTerrain(ray: THREE.Ray): TerrainHitResult | null {
    this.rayHitPlane.constant = 0;
    if (!ray.intersectPlane(this.rayHitPlane, this.rayHitPt)) return null;

    const hs = this.getHeightScale();
    for (let iter = 0; iter < 4; iter++) {
      const u = this.rayHitPt.x / this.planeWidth + 0.5;
      const v = this.rayHitPt.z / this.planeDepth + 0.5;
      if (!this.infiniteScroll && (u < 0 || u > 1 || v < 0 || v > 1)) break;
      const hY = this.sampleElevAny(u, v) * hs;
      this.rayHitPlane.constant = -hY;
      if (!ray.intersectPlane(this.rayHitPlane, this.rayHitPt)) break;
    }

    const u = this.rayHitPt.x / this.planeWidth + 0.5;
    const v = this.rayHitPt.z / this.planeDepth + 0.5;

    if (!this.infiniteScroll) {
      if (u < this.crop.u0 || u > this.crop.u1 || v < this.crop.v0 || v > this.crop.v1) {
        return null;
      }
      const elevationM = this.sampleElevAny(u, v);
      return {
        u,
        v,
        lat: 90 - 180 * v,
        lon: u * 360 - 180,
        elevationM,
        worldPoint: new THREE.Vector3(this.rayHitPt.x, elevationM * hs, this.rayHitPt.z),
      };
    }

    if (this.infiniteRibbonCutaway) {
      const minV = this.centerCellZ + this.crop.v0;
      const maxV = this.centerCellZ + this.crop.v1;
      if (v < minV || v > maxV) return null;
    }

    const [fu, fv] = foldGeoUV(u, v);
    const elevationM = this.sampleElevAny(u, v);
    return {
      u: fu,
      v: fv,
      lat: 90 - 180 * fv,
      lon: fu * 360 - 180,
      elevationM,
      worldPoint: new THREE.Vector3(this.rayHitPt.x, elevationM * hs, this.rayHitPt.z),
    };
  }

  dispose(): void {
    this.terrainGeo.dispose();
    this.waterTopGeo.dispose();
    for (const m of this.terrainTileMats) m.dispose();
    for (const m of this.waterTopTileMats) m.dispose();
    this.crustGeo.dispose();
    (this.crustMesh.material as THREE.Material).dispose();
    this.waterWallGeo.dispose();
    (this.waterWallMesh.material as THREE.Material).dispose();
    this.perimeterGeo.dispose();
    (this.perimeterLine.material as THREE.Material).dispose();
    this.demTexture.dispose();
    this.fallbackTex.dispose();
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

export interface BuiltTilePayload {
  z: number;
  tx: number;
  ty: number;
  meshRes: number;
  tilePx: number;
  elevsTile: Float32Array;
  geoUvs: Float32Array;
  patchUvs: Float32Array;
  elevs: Float32Array;
  grads: Float32Array;
  skirts: Float32Array;
  vertexCount: number;
  satBitmap?: ImageBitmap | HTMLImageElement | HTMLCanvasElement | null;
  satTexture?: THREE.Texture | null;
}

export interface TiledDetailStreamerOptions {
  engine: TerrainEngine;
  planeWidth?: number;
  planeDepth?: number;
  demTileUrl?: (z: number, x: number, y: number) => string;
  imageryTileUrl?: (z: number, x: number, y: number) => string;
  loadTileData?: (z: number, tx: number, ty: number, signal: AbortSignal) => Promise<BuiltTilePayload>;
  uniforms: Record<string, THREE.IUniform>;
  onStatus?: (label: string) => void;
  meshRes?: number;
  minZoom?: number;
  maxZoom?: number;
  tilesPerSide?: number;
  maxDistance?: number;
  maxCachedMeshes?: number;
  maxConcurrent?: number;
  debounceMs?: number;
  idleLabel?: string;
}

interface CachedTileEntry {
  key: string;
  z: number;
  tx: number;
  ty: number;
  tilePx: number;
  elevsTile: Float32Array;
  geo: THREE.BufferGeometry;
  mat: THREE.ShaderMaterial;
  mesh: THREE.Mesh;
  satTex: THREE.Texture;
  lastUsed: number;
}

function buildTileIndexBuffer(meshRes: number): THREE.BufferAttribute {
  const cols = meshRes + 1;
  const surfaceVerts = cols * cols;
  const totalVerts = surfaceVerts + 4 * cols;
  const indices: number[] = [];

  for (let rz = 0; rz < meshRes; rz++) {
    for (let rx = 0; rx < meshRes; rx++) {
      const a = rz * cols + rx;
      const b = a + 1;
      const c = (rz + 1) * cols + rx;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  // North skirt (rz = 0)
  for (let rx = 0; rx < meshRes; rx++) {
    const a = rx;
    const b = rx + 1;
    const sa = surfaceVerts + rx;
    const sb = sa + 1;
    indices.push(a, b, sb, a, sb, sa);
  }
  // South skirt (rz = meshRes)
  for (let rx = 0; rx < meshRes; rx++) {
    const a = meshRes * cols + rx;
    const b = a + 1;
    const sa = surfaceVerts + cols + rx;
    const sb = sa + 1;
    indices.push(a, sa, sb, a, sb, b);
  }
  // West skirt (rx = 0)
  for (let rz = 0; rz < meshRes; rz++) {
    const a = rz * cols;
    const b = (rz + 1) * cols;
    const sa = surfaceVerts + 2 * cols + rz;
    const sb = sa + 1;
    indices.push(a, sa, sb, a, sb, b);
  }
  // East skirt (rx = meshRes)
  for (let rz = 0; rz < meshRes; rz++) {
    const a = rz * cols + meshRes;
    const b = (rz + 1) * cols + meshRes;
    const sa = surfaceVerts + 3 * cols + rz;
    const sb = sa + 1;
    indices.push(a, b, sb, a, sb, sa);
  }

  const arr = totalVerts <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices);
  return new THREE.BufferAttribute(arr, 1);
}

/**
 * Progressive per-tile WebGL2 elevation + satellite streamer with LRU GPU mesh cache,
 * shared micro-skirt index buffer, height-scale-independent analytical normals,
 * parent fallback retention, spherical infinite-scroll wrapping, and live height sampling.
 */
export class TiledDetailStreamer {
  public readonly group = new THREE.Group();

  private engine: TerrainEngine;
  private sharedUniforms: Record<string, THREE.IUniform>;
  private planeW: number;
  private planeD: number;
  private demTileUrl: (z: number, x: number, y: number) => string;
  private imageryTileUrl: (z: number, x: number, y: number) => string;
  private loadTileDataFn?: (z: number, tx: number, ty: number, signal: AbortSignal) => Promise<BuiltTilePayload>;
  private onStatus?: (label: string) => void;
  private meshRes: number;
  private minZoom: number;
  private maxZoom: number;
  private tilesPerSide: number;
  private maxDistance: number;
  private maxCachedMeshes: number;
  private maxConcurrent: number;
  private debounceMs: number;
  private idleLabel: string;

  private sharedIndexAttr: THREE.BufferAttribute;
  private cache = new Map<string, CachedTileEntry>();
  private inflight = new Map<string, AbortController>();
  private failedCooldown = new Map<string, number>();
  private tickCounter = 0;
  private debounceTimer: number | null = null;
  private activeGridKey = "";
  private activeZoom = 0;
  private activeVisibleCount = 0;
  private activeMinZ = 0;
  private activeMaxZ = 0;
  private desiredSet = new Set<string>();
  private detailCenter = new THREE.Vector2(0, 0);
  private detailHalfSpan = new THREE.Vector2(50, 50);
  private cropWorldMin = new THREE.Vector2(-180, -90);
  private cropWorldMax = new THREE.Vector2(180, 90);
  private useCropClip = { value: 0.0 };

  constructor(options: TiledDetailStreamerOptions) {
    this.engine = options.engine;
    this.sharedUniforms = options.uniforms;
    this.planeW = options.planeWidth ?? 360;
    this.planeD = options.planeDepth ?? 180;
    this.demTileUrl =
      options.demTileUrl ??
      ((z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`);
    this.imageryTileUrl =
      options.imageryTileUrl ??
      ((z, x, y) =>
        `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`);
    this.loadTileDataFn = options.loadTileData;
    this.onStatus = options.onStatus;
    this.meshRes = options.meshRes ?? 32;
    this.minZoom = options.minZoom ?? 5;
    this.maxZoom = options.maxZoom ?? 12;
    this.tilesPerSide = options.tilesPerSide ?? 4;
    this.maxDistance = options.maxDistance ?? 185;
    this.maxCachedMeshes = options.maxCachedMeshes ?? 64;
    this.maxConcurrent = options.maxConcurrent ?? 6;
    this.debounceMs = options.debounceMs ?? 120;
    this.idleLabel = options.idleLabel ?? "Global 4K DEM + 8K Satellite";

    this.sharedIndexAttr = buildTileIndexBuffer(this.meshRes);
  }

  private pickZoom(cameraDist: number): number {
    let z = 5;
    if (cameraDist < 115) z = 6;
    if (cameraDist < 68) z = 7;
    if (cameraDist < 40) z = 8;
    if (cameraDist < 24) z = 9;
    if (cameraDist < 13) z = 10;
    if (cameraDist < 6.5) z = 11;
    if (cameraDist < 3.4) z = 12;
    return Math.max(this.minZoom, Math.min(this.maxZoom, z));
  }

  getTileGridForView(
    targetWorldX: number,
    targetWorldZ: number,
    cameraDist: number,
    infiniteScroll = true,
    cropBounds: CropUVBounds = { u0: 0, u1: 1, v0: 0, v1: 1 }
  ): { z: number; bandZ: number; polarFlip: boolean; tiles: Array<{ tx: number; ty: number }> } | null {
    if (cameraDist > this.maxDistance) return null;

    const z = this.pickZoom(cameraDist);
    const rawU = targetWorldX / this.planeW + 0.5;
    const rawV = targetWorldZ / this.planeD + 0.5;
    const bandZ = Math.floor(rawV);
    const polarFlip = infiniteScroll && Math.abs(bandZ) % 2 === 1;
    const [fu, fv] = infiniteScroll ? foldGeoUV(rawU, rawV) : [
      Math.max(cropBounds.u0, Math.min(cropBounds.u1, rawU)),
      Math.max(cropBounds.v0, Math.min(cropBounds.v1, rawV)),
    ];

    const lat = 90 - 180 * fv;
    if (Math.abs(lat) > 83) return null;

    const n = 1 << z;
    const cx = Math.floor(fu * n);
    const cy = Math.floor(latToMercY(lat) * n);
    const countX = Math.min(n, this.tilesPerSide);
    const countY = Math.min(n, this.tilesPerSide);
    const half = Math.floor((countX - 1) / 2);
    const halfY = Math.floor((countY - 1) / 2);

    const tiles: Array<{ tx: number; ty: number }> = [];
    for (let dy = 0; dy < countY; dy++) {
      const ty = Math.max(0, Math.min(n - 1, cy - halfY + dy));
      if (ty < 0 || ty >= n) continue;
      const latN = mercYToLat(ty / n);
      const latS = mercYToLat((ty + 1) / n);
      if (Math.abs((latN + latS) * 0.5) > 84.5) continue;

      for (let dx = 0; dx < countX; dx++) {
        let tx = cx - half + dx;
        if (infiniteScroll) {
          tx = ((tx % n) + n) % n;
        } else {
          if (tx < 0 || tx >= n) continue;
          const u0 = tx / n;
          const u1 = (tx + 1) / n;
          if (u1 < cropBounds.u0 || u0 > cropBounds.u1) continue;
        }
        const v0 = (90 - latN) / 180;
        const v1 = (90 - latS) / 180;
        if (!infiniteScroll && (v1 < cropBounds.v0 || v0 > cropBounds.v1)) continue;
        // Avoid duplicates near edges
        if (!tiles.some((t) => t.tx === tx && t.ty === ty)) {
          tiles.push({ tx, ty });
        }
      }
    }
    return { z, bandZ, polarFlip, tiles };
  }

  private computeTilePlacement(
    z: number,
    tx: number,
    rawU: number,
    bandZ: number,
    polarFlip: boolean
  ): { wrapX: number; wrapY: number } {
    const n = 1 << z;
    const uCenter = (tx + 0.5) / n;
    if (!polarFlip) {
      return {
        wrapX: Math.round(rawU - uCenter),
        wrapY: bandZ,
      };
    }
    const k = Math.round(rawU - (uCenter + 0.5));
    return {
      wrapX: k + 0.5,
      wrapY: bandZ + 1,
    };
  }

  scheduleUpdate(
    targetWorldX: number,
    targetWorldZ: number,
    cameraDist: number,
    _heightScale: number,
    cropBounds: CropUVBounds,
    infiniteScroll = true,
    activeRibbon = false
  ): void {
    const rawU = targetWorldX / this.planeW + 0.5;
    const rawV = targetWorldZ / this.planeD + 0.5;

    if (infiniteScroll && !activeRibbon) {
      this.useCropClip.value = 0.0;
    } else if (infiniteScroll && activeRibbon) {
      const bandZ = Math.floor(rawV);
      this.useCropClip.value = 1.0;
      this.cropWorldMin.set(-1e6, (bandZ + cropBounds.v0 - 0.5) * this.planeD);
      this.cropWorldMax.set(1e6, (bandZ + cropBounds.v1 - 0.5) * this.planeD);
    } else {
      this.useCropClip.value = 1.0;
      this.cropWorldMin.set((cropBounds.u0 - 0.5) * this.planeW, (cropBounds.v0 - 0.5) * this.planeD);
      this.cropWorldMax.set((cropBounds.u1 - 0.5) * this.planeW, (cropBounds.v1 - 0.5) * this.planeD);
    }

    const plan = this.getTileGridForView(targetWorldX, targetWorldZ, cameraDist, infiniteScroll, cropBounds);
    if (!plan || plan.tiles.length === 0) {
      if (this.activeVisibleCount > 0) {
        for (const entry of this.cache.values()) entry.mesh.visible = false;
        this.activeVisibleCount = 0;
        this.activeZoom = 0;
        this.activeMinZ = 0;
        this.activeMaxZ = 0;
        this.activeGridKey = "";
        this.onStatus?.(this.idleLabel);
      }
      return;
    }

    const { z, bandZ, polarFlip, tiles } = plan;
    const n = 1 << z;

    // Update feather window around desired grid in world space
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const t of tiles) {
      const pl = this.computeTilePlacement(z, t.tx, rawU, bandZ, polarFlip);
      const u0 = t.tx / n + pl.wrapX;
      const u1 = (t.tx + 1) / n + pl.wrapX;
      const latN = mercYToLat(t.ty / n);
      const latS = mercYToLat((t.ty + 1) / n);
      const vN = (90 - latN) / 180;
      const vS = (90 - latS) / 180;
      const rv0 = polarFlip ? pl.wrapY - vS : vN + pl.wrapY;
      const rv1 = polarFlip ? pl.wrapY - vN : vS + pl.wrapY;
      minX = Math.min(minX, (u0 - 0.5) * this.planeW);
      maxX = Math.max(maxX, (u1 - 0.5) * this.planeW);
      minZ = Math.min(minZ, (rv0 - 0.5) * this.planeD);
      maxZ = Math.max(maxZ, (rv1 - 0.5) * this.planeD);
    }
    this.detailCenter.set((minX + maxX) * 0.5, (minZ + maxZ) * 0.5);
    this.detailHalfSpan.set(Math.max(0.5, (maxX - minX) * 0.5), Math.max(0.5, (maxZ - minZ) * 0.5));

    // Reconcile visibility immediately (including ancestor fallback)
    this.tickCounter++;
    this.desiredSet.clear();
    const missing: Array<{ tx: number; ty: number; key: string }> = [];
    for (const entry of this.cache.values()) entry.mesh.visible = false;

    let visibleCount = 0;
    let minZShown = Infinity;
    let maxZShown = 0;
    const now = Date.now();

    for (const t of tiles) {
      const key = `${z}/${t.tx}/${t.ty}`;
      this.desiredSet.add(key);
      const hit = this.cache.get(key);
      if (hit) {
        const pl = this.computeTilePlacement(z, t.tx, rawU, bandZ, polarFlip);
        hit.mat.uniforms.uTileWrapOffset.value.set(pl.wrapX, pl.wrapY);
        hit.mat.uniforms.uPolarFlip.value = polarFlip ? 1.0 : 0.0;
        hit.mat.uniforms.uTileLift.value = 0.012 + (z - 5) * 0.0025;
        hit.mesh.renderOrder = 1 + (z - 4) * 0.01;
        hit.mesh.visible = true;
        hit.lastUsed = this.tickCounter;
        visibleCount++;
        minZShown = Math.min(minZShown, z);
        maxZShown = Math.max(maxZShown, z);
      } else {
        const failedAt = this.failedCooldown.get(key);
        if (!failedAt || now - failedAt > 15_000) {
          missing.push({ tx: t.tx, ty: t.ty, key });
        }
        // Keep nearest loaded ancestor visible until this child tile arrives
        for (let az = z - 1; az >= this.minZoom; az--) {
          const shift = z - az;
          const atx = t.tx >> shift;
          const aty = t.ty >> shift;
          const aKey = `${az}/${atx}/${aty}`;
          const anc = this.cache.get(aKey);
          if (anc) {
            const pl = this.computeTilePlacement(az, atx, rawU, bandZ, polarFlip);
            anc.mat.uniforms.uTileWrapOffset.value.set(pl.wrapX, pl.wrapY);
            anc.mat.uniforms.uPolarFlip.value = polarFlip ? 1.0 : 0.0;
            anc.mat.uniforms.uTileLift.value = 0.008 + (az - 5) * 0.0025;
            anc.mesh.renderOrder = 1 + (az - 4) * 0.01;
            if (!anc.mesh.visible) {
              anc.mesh.visible = true;
              visibleCount++;
            }
            anc.lastUsed = this.tickCounter;
            minZShown = Math.min(minZShown, az);
            maxZShown = Math.max(maxZShown, az);
            break;
          }
        }
      }
    }

    this.activeVisibleCount = visibleCount;
    this.activeZoom = z;
    this.activeMinZ = visibleCount > 0 ? minZShown : 0;
    this.activeMaxZ = visibleCount > 0 ? maxZShown : 0;

    const gridKey = `${z}:${bandZ}:${polarFlip ? 1 : 0}:${tiles.map((t) => `${t.tx}_${t.ty}`).join(",")}`;
    if (gridKey !== this.activeGridKey) {
      this.activeGridKey = gridKey;
      // Abort inflight requests that are no longer desired
      for (const [k, ctrl] of this.inflight.entries()) {
        if (!this.desiredSet.has(k)) {
          ctrl.abort();
          this.inflight.delete(k);
        }
      }
    }

    if (missing.length === 0) {
      if (visibleCount > 0) {
        this.onStatus?.(`Cached HD z${z} (${visibleCount}/${tiles.length} tiles)`);
      }
      return;
    }

    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.dispatchFetches(z, missing);
    }, this.debounceMs);
  }

  private dispatchFetches(z: number, missing: Array<{ tx: number; ty: number; key: string }>): void {
    const slots = Math.max(0, this.maxConcurrent - this.inflight.size);
    if (slots === 0) return;
    const toStart = missing.filter((m) => !this.inflight.has(m.key) && !this.cache.has(m.key)).slice(0, slots);
    if (toStart.length === 0) return;

    this.onStatus?.(`Streaming z${z} (${this.activeVisibleCount} cached, +${toStart.length})…`);
    for (const item of toStart) {
      const ctrl = new AbortController();
      this.inflight.set(item.key, ctrl);
      this.fetchOneTile(item.key, z, item.tx, item.ty, ctrl.signal);
    }
  }

  private async fetchOneTile(
    key: string,
    z: number,
    tx: number,
    ty: number,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const payload = this.loadTileDataFn
        ? await this.loadTileDataFn(z, tx, ty, signal)
        : await this.defaultLoadTile(z, tx, ty, signal);

      if (signal.aborted) {
        payload.satBitmap && "close" in payload.satBitmap && payload.satBitmap.close();
        payload.satTexture?.dispose();
        return;
      }

      this.insertPayload(key, payload);
      this.inflight.delete(key);
      // Force re-evaluation on next frame via clearing activeGridKey so remaining queued tiles dispatch
      this.activeGridKey = "";
      this.onStatus?.(`Live HD z${this.activeZoom || z} (${this.cache.size} cached)`);
    } catch (err) {
      this.inflight.delete(key);
      if ((err as Error)?.name !== "AbortError") {
        this.failedCooldown.set(key, Date.now());
      }
    }
  }

  private async defaultLoadTile(
    z: number,
    tx: number,
    ty: number,
    signal: AbortSignal
  ): Promise<BuiltTilePayload> {
    const [demImg, satImg] = await Promise.all([
      loadTileImage(this.demTileUrl(z, tx, ty), signal),
      loadTileImage(this.imageryTileUrl(z, tx, ty), signal),
    ]);
    const tilePx = 256;
    const canvas = document.createElement("canvas");
    canvas.width = tilePx;
    canvas.height = tilePx;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(demImg, 0, 0, tilePx, tilePx);
    const rgba = ctx.getImageData(0, 0, tilePx, tilePx).data;
    const elevsTile = this.engine.decodeTerrariumTile(tilePx, rgba);
    const meshBuf = this.engine.buildTileMeshFromElev(
      elevsTile,
      tilePx,
      z,
      tx,
      ty,
      this.meshRes,
      this.planeW,
      this.planeD
    );
    return {
      z,
      tx,
      ty,
      meshRes: this.meshRes,
      tilePx,
      elevsTile,
      ...meshBuf,
      satBitmap: satImg,
    };
  }

  private insertPayload(key: string, payload: BuiltTilePayload): void {
    const existing = this.cache.get(key);
    if (existing) {
      existing.lastUsed = ++this.tickCounter;
      payload.satBitmap && "close" in payload.satBitmap && payload.satBitmap.close();
      payload.satTexture?.dispose();
      return;
    }

    const geo = new THREE.BufferGeometry();
    geo.setIndex(this.sharedIndexAttr);
    geo.setAttribute("aGeoUv", new THREE.BufferAttribute(payload.geoUvs, 2));
    geo.setAttribute("uv", new THREE.BufferAttribute(payload.patchUvs, 2));
    geo.setAttribute("aElevM", new THREE.BufferAttribute(payload.elevs, 1));
    geo.setAttribute("aGradXZ", new THREE.BufferAttribute(payload.grads, 2));
    geo.setAttribute("aSkirt", new THREE.BufferAttribute(payload.skirts, 1));
    // Dummy position attribute not needed since shader reads aGeoUv, though Three.js expects position count for non-indexed draw check
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(payload.vertexCount * 3), 3));

    let satTex: THREE.Texture;
    let isBitmap = false;
    if (payload.satTexture) {
      satTex = payload.satTexture;
      isBitmap = typeof ImageBitmap !== "undefined" && satTex.image instanceof ImageBitmap;
    } else if (payload.satBitmap) {
      isBitmap = typeof ImageBitmap !== "undefined" && payload.satBitmap instanceof ImageBitmap;
      satTex = new THREE.Texture(payload.satBitmap);
      satTex.flipY = !isBitmap;
      satTex.colorSpace = THREE.NoColorSpace;
      satTex.wrapS = THREE.ClampToEdgeWrapping;
      satTex.wrapT = THREE.ClampToEdgeWrapping;
      satTex.minFilter = THREE.LinearMipmapLinearFilter;
      satTex.magFilter = THREE.LinearFilter;
      satTex.anisotropy = 8;
      satTex.needsUpdate = true;
    } else {
      satTex = new THREE.DataTexture(new Uint8Array([90, 110, 130, 255]), 1, 1);
      satTex.needsUpdate = true;
    }

    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: DETAIL_TILE_VERTEX_SHADER,
      fragmentShader: DETAIL_TILE_FRAGMENT_SHADER,
      uniforms: {
        uDemTex: this.sharedUniforms.uDemTex,
        uDemSize: this.sharedUniforms.uDemSize,
        uPlaneSize: this.sharedUniforms.uPlaneSize,
        uHeightScale: this.sharedUniforms.uHeightScale,
        uSeaLevelM: this.sharedUniforms.uSeaLevelM,
        uShadingMode: this.sharedUniforms.uShadingMode,
        uShowContours: this.sharedUniforms.uShowContours,
        uWaterEnabled: this.sharedUniforms.uWaterEnabled,
        uWaterOpacity: this.sharedUniforms.uWaterOpacity,
        uSunDir: this.sharedUniforms.uSunDir,
        uDetailSatTex: { value: satTex },
        uFlipSatY: { value: isBitmap ? 1.0 : 0.0 },
        uDetailCenter: { value: this.detailCenter },
        uDetailHalfSpan: { value: this.detailHalfSpan },
        uTileWrapOffset: { value: new THREE.Vector2(0, 0) },
        uPolarFlip: { value: 0.0 },
        uTileLift: { value: 0.012 + (payload.z - 5) * 0.0025 },
        uCropWorldMin: { value: this.cropWorldMin },
        uCropWorldMax: { value: this.cropWorldMax },
        uUseCropClip: this.useCropClip,
      },
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.visible = false;
    this.group.add(mesh);

    this.cache.set(key, {
      key,
      z: payload.z,
      tx: payload.tx,
      ty: payload.ty,
      tilePx: payload.tilePx,
      elevsTile: payload.elevsTile,
      geo,
      mat,
      mesh,
      satTex,
      lastUsed: ++this.tickCounter,
    });

    this.evictIfNeeded();
  }

  private evictIfNeeded(): void {
    while (this.cache.size > this.maxCachedMeshes) {
      let oldestKey: string | null = null;
      let oldestTick = Infinity;
      for (const [k, entry] of this.cache.entries()) {
        if (!entry.mesh.visible && entry.lastUsed < oldestTick) {
          oldestTick = entry.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) {
        // Fallback: evict least recently used even if visible
        for (const [k, entry] of this.cache.entries()) {
          if (entry.lastUsed < oldestTick) {
            oldestTick = entry.lastUsed;
            oldestKey = k;
          }
        }
      }
      if (!oldestKey) break;
      const victim = this.cache.get(oldestKey)!;
      this.group.remove(victim.mesh);
      victim.geo.dispose();
      victim.mat.dispose();
      const img = victim.satTex.image as unknown;
      if (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap) {
        img.close();
      }
      victim.satTex.dispose();
      this.cache.delete(oldestKey);
    }
  }

  /** Samples elevation in meters from the highest-zoom cached tile covering `(rawU, rawV)`. */
  sampleElevationUV(rawU: number, rawV: number): number | null {
    const [fu, fv] = foldGeoUV(rawU, rawV);
    const lat = 90 - 180 * fv;
    if (Math.abs(lat) > 84.8) return null;
    const my = latToMercY(lat);

    for (let z = this.maxZoom; z >= this.minZoom; z--) {
      const n = 1 << z;
      const txf = fu * n;
      const tyf = my * n;
      const tx = ((Math.floor(txf) % n) + n) % n;
      const ty = Math.max(0, Math.min(n - 1, Math.floor(tyf)));
      const entry = this.cache.get(`${z}/${tx}/${ty}`);
      if (!entry) continue;

      const px = Math.max(0, Math.min(entry.tilePx - 1, (txf - Math.floor(txf)) * entry.tilePx - 0.5));
      const py = Math.max(0, Math.min(entry.tilePx - 1, (tyf - Math.floor(tyf)) * entry.tilePx - 0.5));
      const x0 = Math.floor(px);
      const y0 = Math.floor(py);
      const x1 = Math.min(entry.tilePx - 1, x0 + 1);
      const y1 = Math.min(entry.tilePx - 1, y0 + 1);
      const fx = px - x0;
      const fy = py - y0;
      const w = entry.tilePx;
      const c00 = entry.elevsTile[y0 * w + x0];
      const c10 = entry.elevsTile[y0 * w + x1];
      const c01 = entry.elevsTile[y1 * w + x0];
      const c11 = entry.elevsTile[y1 * w + x1];
      const a = c00 + (c10 - c00) * fx;
      const b = c01 + (c11 - c01) * fx;
      return a + (b - a) * fy;
    }
    return null;
  }

  getActiveZoomRange(): { minZ: number; maxZ: number; activeTiles: number; cachedTiles: number } | null {
    if (this.activeVisibleCount === 0) return null;
    return {
      minZ: this.activeMinZ,
      maxZ: this.activeMaxZ,
      activeTiles: this.activeVisibleCount,
      cachedTiles: this.cache.size,
    };
  }

  clearCache(): void {
    for (const ctrl of this.inflight.values()) ctrl.abort();
    this.inflight.clear();
    this.failedCooldown.clear();
    for (const entry of this.cache.values()) {
      this.group.remove(entry.mesh);
      entry.geo.dispose();
      entry.mat.dispose();
      const img = entry.satTex.image as unknown;
      if (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap) {
        img.close();
      }
      entry.satTex.dispose();
    }
    this.cache.clear();
    this.activeVisibleCount = 0;
    this.activeZoom = 0;
    this.activeGridKey = "";
  }

  dispose(): void {
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.clearCache();
  }
}
