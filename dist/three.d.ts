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
/** Folds unwrapped UV coordinates across antimeridian and polar great-circle reflection. */
export declare function foldGeoUV(u: number, v: number): [number, number];
/**
 * Plug-and-play Three.js / WebGL2 3D relief & bathymetry slab with GPU R32F DEM
 * displacement, optional 3x3 infinite-scroll world continuation, Rust WASM stratified
 * crustal cutaway walls (full box or endless E-W ribbon), physical translucent ocean
 * volume + aquarium glass walls, and iterative heightfield raycasting.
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
    private terrainGeo;
    private waterTopGeo;
    private terrainTiles;
    private waterTopTiles;
    private terrainTileMats;
    private waterTopTileMats;
    private demTexture;
    private fallbackTex;
    private ownedSatTex;
    private ownedBathyTex;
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
    private infiniteScroll;
    private infiniteRibbonCutaway;
    private centerCellX;
    private centerCellZ;
    private customElevSampler;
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
    setInfiniteScroll(enabled: boolean): void;
    setInfiniteRibbonCutaway(enabled: boolean): void;
    setInfiniteCenterCell(cellX: number, cellZ: number): void;
    setCustomElevationSampler(fn: ((u: number, v: number) => number | null) | null): void;
    /** Lazily upgrades the base DEM and/or satellite/bathymetry textures without recreating the slab. */
    updateBaseAssets(update: BaseAssetUpdate): void;
    update(timeSeconds: number): void;
    rebuildSkirts(): void;
    private sampleElevAny;
    /** Iterative heightfield intersection against the displaced terrain using Rust WASM / live tiles. */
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
/**
 * Progressive per-tile WebGL2 elevation + satellite streamer with LRU GPU mesh cache,
 * shared micro-skirt index buffer, height-scale-independent analytical normals,
 * parent fallback retention, spherical infinite-scroll wrapping, and live height sampling.
 */
export declare class TiledDetailStreamer {
    readonly group: THREE.Group<THREE.Object3DEventMap>;
    private engine;
    private sharedUniforms;
    private planeW;
    private planeD;
    private demTileUrl;
    private imageryTileUrl;
    private loadTileDataFn?;
    private onStatus?;
    private meshRes;
    private minZoom;
    private maxZoom;
    private tilesPerSide;
    private maxDistance;
    private maxCachedMeshes;
    private maxConcurrent;
    private debounceMs;
    private idleLabel;
    private sharedIndexAttr;
    private cache;
    private inflight;
    private failedCooldown;
    private tickCounter;
    private debounceTimer;
    private activeGridKey;
    private activeZoom;
    private activeVisibleCount;
    private activeMinZ;
    private activeMaxZ;
    private desiredSet;
    private detailCenter;
    private detailHalfSpan;
    private cropWorldMin;
    private cropWorldMax;
    private useCropClip;
    constructor(options: TiledDetailStreamerOptions);
    private pickZoom;
    getTileGridForView(targetWorldX: number, targetWorldZ: number, cameraDist: number, infiniteScroll?: boolean, cropBounds?: CropUVBounds): {
        z: number;
        bandZ: number;
        polarFlip: boolean;
        tiles: Array<{
            tx: number;
            ty: number;
        }>;
    } | null;
    private computeTilePlacement;
    scheduleUpdate(targetWorldX: number, targetWorldZ: number, cameraDist: number, _heightScale: number, cropBounds: CropUVBounds, infiniteScroll?: boolean, activeRibbon?: boolean): void;
    private dispatchFetches;
    private fetchOneTile;
    private defaultLoadTile;
    private insertPayload;
    private evictIfNeeded;
    /** Samples elevation in meters from the highest-zoom cached tile covering `(rawU, rawV)`. */
    sampleElevationUV(rawU: number, rawV: number): number | null;
    getActiveZoomRange(): {
        minZ: number;
        maxZ: number;
        activeTiles: number;
        cachedTiles: number;
    } | null;
    clearCache(): void;
    dispose(): void;
}
//# sourceMappingURL=three.d.ts.map