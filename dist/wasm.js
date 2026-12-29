/**
 * Framework-agnostic Rust WebAssembly terrain & bathymetry kernel.
 * Decodes Terrarium & Mapbox Terrain-RGB elevation rasters, reprojects Web Mercator
 * tiles into Equirectangular grids, queries elevation/slope, extracts cross-section
 * profiles & peak-to-trench envelopes, and synthesizes watertight 3D cutaway skirt
 * and translucent ocean side-wall geometry buffers.
 */
export class TerrainEngine {
    exports;
    demWidth = 0;
    demHeight = 0;
    minElevationM = -10984;
    maxElevationM = 8849;
    constructor(exports) {
        this.exports = exports;
    }
    /**
     * Loads and instantiates the `terraslab` WebAssembly module.
     * Accepts an explicit URL, `Response`, `ArrayBuffer`/`Uint8Array`, or omits the argument
     * to resolve the bundled `terraslab.wasm` automatically via `import.meta.url`.
     */
    static async load(source) {
        let instance;
        try {
            if (source instanceof ArrayBuffer) {
                const res = await WebAssembly.instantiate(source, {});
                instance = res.instance;
            }
            else if (source && ArrayBuffer.isView(source)) {
                const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
                const res = await WebAssembly.instantiate(bytes.slice().buffer, {});
                instance = res.instance;
            }
            else {
                const resp = source instanceof Response
                    ? source
                    : await fetch(source ?? new URL("./terraslab.wasm", import.meta.url));
                if (!resp.ok) {
                    throw new Error(`Failed to fetch terraslab WASM (${resp.status})`);
                }
                if (typeof WebAssembly.instantiateStreaming === "function") {
                    try {
                        const res = await WebAssembly.instantiateStreaming(resp.clone(), {});
                        instance = res.instance;
                    }
                    catch {
                        const bytes = await resp.arrayBuffer();
                        const res = await WebAssembly.instantiate(bytes, {});
                        instance = res.instance;
                    }
                }
                else {
                    const bytes = await resp.arrayBuffer();
                    const res = await WebAssembly.instantiate(bytes, {});
                    instance = res.instance;
                }
            }
        }
        catch (err) {
            throw new Error(`Unable to initialize terraslab WASM engine: ${err}`);
        }
        return new TerrainEngine(instance.exports);
    }
    /** Decodes a 24-bit Terrarium RGBA buffer `(R*256 + G + B/256) - 32768` into float32 meters. */
    ingestTerrariumRGBA(width, height, rgba) {
        this.demWidth = width;
        this.demHeight = height;
        const byteLen = rgba.byteLength;
        const ptr = this.exports.wasm_alloc(byteLen);
        if (!ptr)
            throw new Error("WASM alloc failed for Terrarium RGBA");
        try {
            new Uint8Array(this.exports.memory.buffer, ptr, byteLen).set(rgba);
            const floatPtr = this.exports.init_dem(width, height, ptr);
            this.minElevationM = this.exports.get_dem_min();
            this.maxElevationM = this.exports.get_dem_max();
            return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, width * height));
        }
        finally {
            this.exports.wasm_dealloc(ptr, byteLen);
        }
    }
    /** Decodes a Mapbox Terrain-RGB RGBA buffer `-10000 + ((R*65536 + G*256 + B) * 0.1)` into float32 meters. */
    ingestMapboxRGB(width, height, rgba) {
        this.demWidth = width;
        this.demHeight = height;
        const byteLen = rgba.byteLength;
        const ptr = this.exports.wasm_alloc(byteLen);
        if (!ptr)
            throw new Error("WASM alloc failed for Mapbox RGB");
        try {
            new Uint8Array(this.exports.memory.buffer, ptr, byteLen).set(rgba);
            const floatPtr = this.exports.init_dem_mapbox(width, height, ptr);
            this.minElevationM = this.exports.get_dem_min();
            this.maxElevationM = this.exports.get_dem_max();
            return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, width * height));
        }
        finally {
            this.exports.wasm_dealloc(ptr, byteLen);
        }
    }
    /** Ingests an already-decoded float32 meter elevation grid directly into WASM memory. */
    ingestFloat32Meters(width, height, meters) {
        this.demWidth = width;
        this.demHeight = height;
        const byteLen = meters.byteLength;
        const ptr = this.exports.wasm_alloc(byteLen);
        if (!ptr)
            throw new Error("WASM alloc failed for Float32 DEM");
        try {
            new Float32Array(this.exports.memory.buffer, ptr, meters.length).set(meters);
            const floatPtr = this.exports.init_dem_f32(width, height, ptr);
            this.minElevationM = this.exports.get_dem_min();
            this.maxElevationM = this.exports.get_dem_max();
            return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, width * height));
        }
        finally {
            this.exports.wasm_dealloc(ptr, byteLen);
        }
    }
    /** Decodes and reprojects a stitched Web Mercator Terrarium RGBA canvas to 2:1 Equirectangular meters. */
    ingestMercatorDem(mercSize, rgba, outW = 1536, outH = 768) {
        this.demWidth = outW;
        this.demHeight = outH;
        const byteLen = rgba.byteLength;
        const ptr = this.exports.wasm_alloc(byteLen);
        if (!ptr)
            throw new Error("WASM alloc failed for Mercator DEM RGBA");
        try {
            new Uint8Array(this.exports.memory.buffer, ptr, byteLen).set(rgba);
            const floatPtr = this.exports.ingest_mercator_dem(mercSize, ptr, outW, outH);
            this.minElevationM = this.exports.get_dem_min();
            this.maxElevationM = this.exports.get_dem_max();
            return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, outW * outH));
        }
        finally {
            this.exports.wasm_dealloc(ptr, byteLen);
        }
    }
    sampleElevationUV(u, v) {
        return this.exports.sample_elevation_uv(u, v);
    }
    sampleElevationLatLon(lat, lon) {
        return this.exports.sample_elevation_latlon(lat, lon);
    }
    sampleSlopeDeg(u, v) {
        return this.exports.sample_slope_deg(u, v);
    }
    extractProfile(u0, v0, u1, v1, samples = 360) {
        const elevBytes = samples * 4;
        const statsBytes = 16;
        const elevPtr = this.exports.wasm_alloc(elevBytes);
        const statsPtr = this.exports.wasm_alloc(statsBytes);
        try {
            this.exports.extract_profile(u0, v0, u1, v1, samples, elevPtr, statsPtr);
            const elevations = new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, samples));
            const stats = new Float32Array(this.exports.memory.buffer, statsPtr, 4);
            return { elevations, minM: stats[0], maxM: stats[1], minT: stats[2], maxT: stats[3] };
        }
        finally {
            this.exports.wasm_dealloc(elevPtr, elevBytes);
            this.exports.wasm_dealloc(statsPtr, statsBytes);
        }
    }
    extractBandEnvelope(u0, u1, v0, v1, samples = 420) {
        const bytes = samples * 4;
        const maxPtr = this.exports.wasm_alloc(bytes);
        const minPtr = this.exports.wasm_alloc(bytes);
        const statsPtr = this.exports.wasm_alloc(16);
        try {
            this.exports.extract_band_envelope(u0, u1, v0, v1, samples, maxPtr, minPtr, statsPtr);
            const maxElevs = new Float32Array(new Float32Array(this.exports.memory.buffer, maxPtr, samples));
            const minElevs = new Float32Array(new Float32Array(this.exports.memory.buffer, minPtr, samples));
            const stats = new Float32Array(this.exports.memory.buffer, statsPtr, 4);
            return { maxElevs, minElevs, minM: stats[0], maxM: stats[1], minT: stats[2], maxT: stats[3] };
        }
        finally {
            this.exports.wasm_dealloc(maxPtr, bytes);
            this.exports.wasm_dealloc(minPtr, bytes);
            this.exports.wasm_dealloc(statsPtr, 16);
        }
    }
    buildCrustSkirts(u0, u1, v0, v1, segsX, segsZ, heightScale, baseElevM, planeW, planeD) {
        const maxVerts = (2 * segsX + 2 * segsZ + 1) * 6;
        const posBytes = maxVerts * 12;
        const normBytes = maxVerts * 12;
        const elevBytes = maxVerts * 4;
        const posPtr = this.exports.wasm_alloc(posBytes);
        const normPtr = this.exports.wasm_alloc(normBytes);
        const elevPtr = this.exports.wasm_alloc(elevBytes);
        try {
            const count = this.exports.build_crust_skirts(u0, u1, v0, v1, segsX, segsZ, heightScale, baseElevM, planeW, planeD, posPtr, normPtr, elevPtr);
            return {
                positions: new Float32Array(new Float32Array(this.exports.memory.buffer, posPtr, count * 3)),
                normals: new Float32Array(new Float32Array(this.exports.memory.buffer, normPtr, count * 3)),
                scalar: new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, count)),
                vertexCount: count,
            };
        }
        finally {
            this.exports.wasm_dealloc(posPtr, posBytes);
            this.exports.wasm_dealloc(normPtr, normBytes);
            this.exports.wasm_dealloc(elevPtr, elevBytes);
        }
    }
    buildWaterWalls(u0, u1, v0, v1, segsX, segsZ, heightScale, seaLevelM, planeW, planeD) {
        const maxVerts = (2 * segsX + 2 * segsZ) * 6;
        const posBytes = maxVerts * 12;
        const normBytes = maxVerts * 12;
        const depthBytes = maxVerts * 4;
        const posPtr = this.exports.wasm_alloc(posBytes);
        const normPtr = this.exports.wasm_alloc(normBytes);
        const depthPtr = this.exports.wasm_alloc(depthBytes);
        try {
            const count = this.exports.build_water_walls(u0, u1, v0, v1, segsX, segsZ, heightScale, seaLevelM, planeW, planeD, posPtr, normPtr, depthPtr);
            return {
                positions: new Float32Array(new Float32Array(this.exports.memory.buffer, posPtr, count * 3)),
                normals: new Float32Array(new Float32Array(this.exports.memory.buffer, normPtr, count * 3)),
                scalar: new Float32Array(new Float32Array(this.exports.memory.buffer, depthPtr, count)),
                vertexCount: count,
            };
        }
        finally {
            this.exports.wasm_dealloc(posPtr, posBytes);
            this.exports.wasm_dealloc(normPtr, normBytes);
            this.exports.wasm_dealloc(depthPtr, depthBytes);
        }
    }
    buildDetailPatch(rgba, imgW, imgH, z, tx0, ty0, tilesX, tilesY, uMin, uMax, vMin, vMax, meshX, meshZ, planeW, planeD, heightScale) {
        const vcount = (meshX + 1) * (meshZ + 1);
        const rgbaBytes = rgba.byteLength;
        const posBytes = vcount * 12;
        const normBytes = vcount * 12;
        const uvBytes = vcount * 8;
        const elevBytes = vcount * 4;
        const rgbaPtr = this.exports.wasm_alloc(rgbaBytes);
        const posPtr = this.exports.wasm_alloc(posBytes);
        const normPtr = this.exports.wasm_alloc(normBytes);
        const uvPtr = this.exports.wasm_alloc(uvBytes);
        const elevPtr = this.exports.wasm_alloc(elevBytes);
        try {
            new Uint8Array(this.exports.memory.buffer, rgbaPtr, rgbaBytes).set(rgba);
            const count = this.exports.build_detail_patch(rgbaPtr, imgW, imgH, z, tx0, ty0, tilesX, tilesY, uMin, uMax, vMin, vMax, meshX, meshZ, planeW, planeD, heightScale, posPtr, normPtr, uvPtr, elevPtr);
            return {
                positions: new Float32Array(new Float32Array(this.exports.memory.buffer, posPtr, count * 3)),
                normals: new Float32Array(new Float32Array(this.exports.memory.buffer, normPtr, count * 3)),
                uvs: new Float32Array(new Float32Array(this.exports.memory.buffer, uvPtr, count * 2)),
                elevations: new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, count)),
                vertexCount: count,
            };
        }
        finally {
            this.exports.wasm_dealloc(rgbaPtr, rgbaBytes);
            this.exports.wasm_dealloc(posPtr, posBytes);
            this.exports.wasm_dealloc(normPtr, normBytes);
            this.exports.wasm_dealloc(uvPtr, uvBytes);
            this.exports.wasm_dealloc(elevPtr, elevBytes);
        }
    }
}
//# sourceMappingURL=wasm.js.map