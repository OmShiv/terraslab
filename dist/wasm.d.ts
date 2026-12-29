export interface WasmExports {
    memory: WebAssembly.Memory;
    wasm_alloc(size: number): number;
    wasm_dealloc(ptr: number, size: number): void;
    init_dem(width: number, height: number, rgbaPtr: number): number;
    init_dem_mapbox(width: number, height: number, rgbaPtr: number): number;
    init_dem_f32(width: number, height: number, f32Ptr: number): number;
    ingest_mercator_dem(mercSz: number, rgbaPtr: number, outW: number, outH: number): number;
    get_dem_min(): number;
    get_dem_max(): number;
    sample_elevation_uv(u: number, v: number): number;
    sample_elevation_latlon(lat: number, lon: number): number;
    sample_slope_deg(u: number, v: number): number;
    extract_profile(u0: number, v0: number, u1: number, v1: number, samples: number, outElevPtr: number, outStatsPtr: number): void;
    extract_band_envelope(u0: number, u1: number, v0: number, v1: number, samples: number, outMaxPtr: number, outMinPtr: number, outStatsPtr: number): void;
    build_crust_skirts_ex(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, baseElevM: number, planeW: number, planeD: number, emitEwWalls: number, emitBottom: number, outPosPtr: number, outNormPtr: number, outElevPtr: number): number;
    build_crust_skirts(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, baseElevM: number, planeW: number, planeD: number, outPosPtr: number, outNormPtr: number, outElevPtr: number): number;
    build_water_walls_ex(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, seaLevelM: number, planeW: number, planeD: number, emitEwWalls: number, outPosPtr: number, outNormPtr: number, outDepthPtr: number): number;
    build_water_walls(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, seaLevelM: number, planeW: number, planeD: number, outPosPtr: number, outNormPtr: number, outDepthPtr: number): number;
    build_detail_patch(rgbaPtr: number, imgW: number, imgH: number, z: number, tx0: number, ty0: number, tilesX: number, tilesY: number, uMin: number, uMax: number, vMin: number, vMax: number, meshX: number, meshZ: number, planeW: number, planeD: number, heightScale: number, outPosPtr: number, outNormPtr: number, outUvPtr: number, outElevPtr: number): number;
    decode_terrarium_tile(rgbaPtr: number, tilePx: number, outElevPtr: number): void;
    build_tile_mesh_from_elev(elevPtr: number, tilePx: number, z: number, tx: number, ty: number, meshRes: number, planeW: number, planeD: number, outGeoUvPtr: number, outPatchUvPtr: number, outElevPtr: number, outGradPtr: number, outSkirtPtr: number): number;
}
export type WasmSource = string | URL | Response | ArrayBuffer | ArrayBufferView;
export interface ProfileResult {
    elevations: Float32Array;
    minM: number;
    maxM: number;
    minT: number;
    maxT: number;
}
export interface BandEnvelopeResult {
    maxElevs: Float32Array;
    minElevs: Float32Array;
    minM: number;
    maxM: number;
    minT: number;
    maxT: number;
}
export interface GeometryBuffers {
    positions: Float32Array;
    normals: Float32Array;
    scalar: Float32Array;
    vertexCount: number;
}
export interface DetailPatchBuffers {
    positions: Float32Array;
    normals: Float32Array;
    uvs: Float32Array;
    elevations: Float32Array;
    vertexCount: number;
}
export interface TileMeshBuffers {
    geoUvs: Float32Array;
    patchUvs: Float32Array;
    elevs: Float32Array;
    grads: Float32Array;
    skirts: Float32Array;
    vertexCount: number;
}
export interface CropUVBounds {
    u0: number;
    u1: number;
    v0: number;
    v1: number;
}
/**
 * Framework-agnostic Rust WebAssembly terrain & bathymetry kernel.
 * Decodes Terrarium & Mapbox Terrain-RGB elevation rasters, reprojects Web Mercator
 * tiles into Equirectangular grids, queries elevation/slope, extracts cross-section
 * profiles & peak-to-trench envelopes, and synthesizes watertight 3D cutaway skirt
 * and translucent ocean side-wall geometry buffers.
 */
export declare class TerrainEngine {
    private exports;
    demWidth: number;
    demHeight: number;
    minElevationM: number;
    maxElevationM: number;
    private constructor();
    /**
     * Loads and instantiates the `terraslab` WebAssembly module.
     * Accepts an explicit URL, `Response`, `ArrayBuffer`/`Uint8Array`, or omits the argument
     * to resolve the bundled `terraslab.wasm` automatically via `import.meta.url`.
     */
    static load(source?: WasmSource): Promise<TerrainEngine>;
    /** Decodes a 24-bit Terrarium RGBA buffer `(R*256 + G + B/256) - 32768` into float32 meters. */
    ingestTerrariumRGBA(width: number, height: number, rgba: Uint8ClampedArray | Uint8Array): Float32Array;
    /** Decodes a Mapbox Terrain-RGB RGBA buffer `-10000 + ((R*65536 + G*256 + B) * 0.1)` into float32 meters. */
    ingestMapboxRGB(width: number, height: number, rgba: Uint8ClampedArray | Uint8Array): Float32Array;
    /** Ingests an already-decoded float32 meter elevation grid directly into WASM memory. */
    ingestFloat32Meters(width: number, height: number, meters: Float32Array): Float32Array;
    /** Decodes and reprojects a stitched Web Mercator Terrarium RGBA canvas to 2:1 Equirectangular meters. */
    ingestMercatorDem(mercSize: number, rgba: Uint8ClampedArray | Uint8Array, outW?: number, outH?: number): Float32Array;
    sampleElevationUV(u: number, v: number): number;
    sampleElevationLatLon(lat: number, lon: number): number;
    sampleSlopeDeg(u: number, v: number): number;
    extractProfile(u0: number, v0: number, u1: number, v1: number, samples?: number): ProfileResult;
    extractBandEnvelope(u0: number, u1: number, v0: number, v1: number, samples?: number): BandEnvelopeResult;
    buildCrustSkirtsEx(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, baseElevM: number, planeW: number, planeD: number, emitEwWalls: boolean, emitBottom: boolean): GeometryBuffers;
    buildCrustSkirts(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, baseElevM: number, planeW: number, planeD: number): GeometryBuffers;
    buildWaterWallsEx(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, seaLevelM: number, planeW: number, planeD: number, emitEwWalls: boolean): GeometryBuffers;
    buildWaterWalls(u0: number, u1: number, v0: number, v1: number, segsX: number, segsZ: number, heightScale: number, seaLevelM: number, planeW: number, planeD: number): GeometryBuffers;
    buildDetailPatch(rgba: Uint8ClampedArray | Uint8Array, imgW: number, imgH: number, z: number, tx0: number, ty0: number, tilesX: number, tilesY: number, uMin: number, uMax: number, vMin: number, vMax: number, meshX: number, meshZ: number, planeW: number, planeD: number, heightScale: number): DetailPatchBuffers;
    /** Decodes a single Terrarium RGBA tile (`tilePx x tilePx`) into clamped float32 meters. */
    decodeTerrariumTile(tilePx: number, rgba: Uint8ClampedArray | Uint8Array): Float32Array;
    /**
     * Builds a height-scale-independent per-tile mesh (surface grid + 4-edge micro-skirt lip)
     * from a decoded float32 meter elevation grid (`tilePx x tilePx`).
     */
    buildTileMeshFromElev(elev: Float32Array, tilePx: number, z: number, tx: number, ty: number, meshRes: number, planeW?: number, planeD?: number): TileMeshBuffers;
}
//# sourceMappingURL=wasm.d.ts.map