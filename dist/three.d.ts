import * as THREE from "three";
import { TerrainEngine, type CropUVBounds } from "./wasm.js";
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
/**
 * Plug-and-play Three.js / WebGL2 3D relief & bathymetry slab with GPU R32F DEM
 * displacement, Rust WASM stratified crustal cutaway walls, physical translucent
 * ocean volume + aquarium glass walls, and iterative heightfield raycasting.
 */
export declare class ReliefSlab {
    readonly group: THREE.Group<THREE.Object3DEventMap>;
    readonly uniforms: Record<string, THREE.IUniform>;
    readonly terrainMesh: THREE.Mesh;
    readonly crustMesh: THREE.Mesh;
    readonly waterTopMesh: THREE.Mesh;
    readonly waterWallMesh: THREE.Mesh;
    readonly perimeterLine: THREE.LineLoop;
    readonly planeWidth: number;
    readonly planeDepth: number;
    readonly metersPerUnit: number;
    readonly baseMantleElevM: number;
    readonly engine: TerrainEngine;
    private demTexture;
    private crustGeo;
    private waterWallGeo;
    private perimeterGeo;
    private skirtSegsX;
    private skirtSegsZ;
    private exaggeration;
    private seaLevelM;
    private waterEnabled;
    private waterOpacity;
    private crop;
    private rayHitPlane;
    private rayHitPt;
    constructor(options: ReliefSlabOptions);
    getHeightScale(): number;
    setExaggeration(exaggeration: number): void;
    setSeaLevel(seaLevelM: number): void;
    setWater(enabled: boolean, opacity?: number): void;
    setWaterOpacity(opacity: number): void;
    setShadingMode(mode: ShadingMode | number): void;
    setContours(enabled: boolean): void;
    setCropBounds(bounds: CropUVBounds): void;
    setCropLatLon(lonMin: number, lonMax: number, latMin: number, latMax: number): void;
    update(timeSeconds: number): void;
    rebuildSkirts(): void;
    /** Iterative heightfield intersection against the displaced terrain using Rust WASM. */
    raycastTerrain(ray: THREE.Ray): TerrainHitResult | null;
    dispose(): void;
}
/**
 * Streams higher-zoom Web Mercator DEM & satellite imagery tiles on demand when
 * zoomed into a region, using Rust WASM `buildDetailPatch` to synthesize a feathered 3D overlay.
 */
export declare class RegionalDetailStreamer {
    readonly mesh: THREE.Mesh;
    readonly material: THREE.ShaderMaterial;
    private geometry;
    private engine;
    private planeW;
    private planeD;
    private demTileUrl;
    private imageryTileUrl;
    private onStatus?;
    private meshRes;
    private maxZoom;
    private tilesPerSide;
    private maxDistance;
    private debounceMs;
    private idleLabel;
    private activeMeta;
    private inflightKey;
    private abortCtrl;
    private debounceTimer;
    constructor(options: DetailStreamerOptions);
    scheduleUpdate(targetWorldX: number, targetWorldZ: number, cameraDist: number, heightScale: number, cropBounds: CropUVBounds): void;
    rebuildVerticalScale(heightScale: number): void;
    dispose(): void;
    private fetchAndBuild;
    private uploadFromMeta;
}
//# sourceMappingURL=three.d.ts.map