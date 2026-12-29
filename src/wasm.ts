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
  extract_profile(
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    samples: number,
    outElevPtr: number,
    outStatsPtr: number
  ): void;
  extract_band_envelope(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    samples: number,
    outMaxPtr: number,
    outMinPtr: number,
    outStatsPtr: number
  ): void;
  build_crust_skirts_ex(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    baseElevM: number,
    planeW: number,
    planeD: number,
    emitEwWalls: number,
    emitBottom: number,
    outPosPtr: number,
    outNormPtr: number,
    outElevPtr: number
  ): number;
  build_crust_skirts(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    baseElevM: number,
    planeW: number,
    planeD: number,
    outPosPtr: number,
    outNormPtr: number,
    outElevPtr: number
  ): number;
  build_water_walls_ex(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    seaLevelM: number,
    planeW: number,
    planeD: number,
    emitEwWalls: number,
    outPosPtr: number,
    outNormPtr: number,
    outDepthPtr: number
  ): number;
  build_water_walls(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    seaLevelM: number,
    planeW: number,
    planeD: number,
    outPosPtr: number,
    outNormPtr: number,
    outDepthPtr: number
  ): number;
  build_detail_patch(
    rgbaPtr: number,
    imgW: number,
    imgH: number,
    z: number,
    tx0: number,
    ty0: number,
    tilesX: number,
    tilesY: number,
    uMin: number,
    uMax: number,
    vMin: number,
    vMax: number,
    meshX: number,
    meshZ: number,
    planeW: number,
    planeD: number,
    heightScale: number,
    outPosPtr: number,
    outNormPtr: number,
    outUvPtr: number,
    outElevPtr: number
  ): number;
  decode_terrarium_tile(rgbaPtr: number, tilePx: number, outElevPtr: number): void;
  build_tile_mesh_from_elev(
    elevPtr: number,
    tilePx: number,
    z: number,
    tx: number,
    ty: number,
    meshRes: number,
    planeW: number,
    planeD: number,
    outGeoUvPtr: number,
    outPatchUvPtr: number,
    outElevPtr: number,
    outGradPtr: number,
    outSkirtPtr: number
  ): number;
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
export class TerrainEngine {
  private exports: WasmExports;
  public demWidth = 0;
  public demHeight = 0;
  public minElevationM = -10984;
  public maxElevationM = 8849;

  private constructor(exports: WasmExports) {
    this.exports = exports;
  }

  /**
   * Loads and instantiates the `terraslab` WebAssembly module.
   * Accepts an explicit URL, `Response`, `ArrayBuffer`/`Uint8Array`, or omits the argument
   * to resolve the bundled `terraslab.wasm` automatically via `import.meta.url`.
   */
  static async load(source?: WasmSource): Promise<TerrainEngine> {
    let instance: WebAssembly.Instance;
    try {
      if (source instanceof ArrayBuffer) {
        const res = await WebAssembly.instantiate(source, {});
        instance = res.instance;
      } else if (source && ArrayBuffer.isView(source)) {
        const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        const res = await WebAssembly.instantiate(bytes.slice().buffer, {});
        instance = res.instance;
      } else {
        const resp =
          source instanceof Response
            ? source
            : await fetch(source ?? new URL("./terraslab.wasm", import.meta.url));
        if (!resp.ok) {
          throw new Error(`Failed to fetch terraslab WASM (${resp.status})`);
        }
        if (typeof WebAssembly.instantiateStreaming === "function") {
          try {
            const res = await WebAssembly.instantiateStreaming(resp.clone(), {});
            instance = res.instance;
          } catch {
            const bytes = await resp.arrayBuffer();
            const res = await WebAssembly.instantiate(bytes, {});
            instance = res.instance;
          }
        } else {
          const bytes = await resp.arrayBuffer();
          const res = await WebAssembly.instantiate(bytes, {});
          instance = res.instance;
        }
      }
    } catch (err) {
      throw new Error(`Unable to initialize terraslab WASM engine: ${err}`);
    }
    return new TerrainEngine(instance.exports as unknown as WasmExports);
  }

  /** Decodes a 24-bit Terrarium RGBA buffer `(R*256 + G + B/256) - 32768` into float32 meters. */
  ingestTerrariumRGBA(width: number, height: number, rgba: Uint8ClampedArray | Uint8Array): Float32Array {
    this.demWidth = width;
    this.demHeight = height;
    const byteLen = rgba.byteLength;
    const ptr = this.exports.wasm_alloc(byteLen);
    if (!ptr) throw new Error("WASM alloc failed for Terrarium RGBA");
    try {
      new Uint8Array(this.exports.memory.buffer, ptr, byteLen).set(rgba);
      const floatPtr = this.exports.init_dem(width, height, ptr);
      this.minElevationM = this.exports.get_dem_min();
      this.maxElevationM = this.exports.get_dem_max();
      return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, width * height));
    } finally {
      this.exports.wasm_dealloc(ptr, byteLen);
    }
  }

  /** Decodes a Mapbox Terrain-RGB RGBA buffer `-10000 + ((R*65536 + G*256 + B) * 0.1)` into float32 meters. */
  ingestMapboxRGB(width: number, height: number, rgba: Uint8ClampedArray | Uint8Array): Float32Array {
    this.demWidth = width;
    this.demHeight = height;
    const byteLen = rgba.byteLength;
    const ptr = this.exports.wasm_alloc(byteLen);
    if (!ptr) throw new Error("WASM alloc failed for Mapbox RGB");
    try {
      new Uint8Array(this.exports.memory.buffer, ptr, byteLen).set(rgba);
      const floatPtr = this.exports.init_dem_mapbox(width, height, ptr);
      this.minElevationM = this.exports.get_dem_min();
      this.maxElevationM = this.exports.get_dem_max();
      return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, width * height));
    } finally {
      this.exports.wasm_dealloc(ptr, byteLen);
    }
  }

  /** Ingests an already-decoded float32 meter elevation grid directly into WASM memory. */
  ingestFloat32Meters(width: number, height: number, meters: Float32Array): Float32Array {
    this.demWidth = width;
    this.demHeight = height;
    const byteLen = meters.byteLength;
    const ptr = this.exports.wasm_alloc(byteLen);
    if (!ptr) throw new Error("WASM alloc failed for Float32 DEM");
    try {
      new Float32Array(this.exports.memory.buffer, ptr, meters.length).set(meters);
      const floatPtr = this.exports.init_dem_f32(width, height, ptr);
      this.minElevationM = this.exports.get_dem_min();
      this.maxElevationM = this.exports.get_dem_max();
      return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, width * height));
    } finally {
      this.exports.wasm_dealloc(ptr, byteLen);
    }
  }

  /** Decodes and reprojects a stitched Web Mercator Terrarium RGBA canvas to 2:1 Equirectangular meters. */
  ingestMercatorDem(
    mercSize: number,
    rgba: Uint8ClampedArray | Uint8Array,
    outW = 1536,
    outH = 768
  ): Float32Array {
    this.demWidth = outW;
    this.demHeight = outH;
    const byteLen = rgba.byteLength;
    const ptr = this.exports.wasm_alloc(byteLen);
    if (!ptr) throw new Error("WASM alloc failed for Mercator DEM RGBA");
    try {
      new Uint8Array(this.exports.memory.buffer, ptr, byteLen).set(rgba);
      const floatPtr = this.exports.ingest_mercator_dem(mercSize, ptr, outW, outH);
      this.minElevationM = this.exports.get_dem_min();
      this.maxElevationM = this.exports.get_dem_max();
      return new Float32Array(new Float32Array(this.exports.memory.buffer, floatPtr, outW * outH));
    } finally {
      this.exports.wasm_dealloc(ptr, byteLen);
    }
  }

  sampleElevationUV(u: number, v: number): number {
    return this.exports.sample_elevation_uv(u, v);
  }

  sampleElevationLatLon(lat: number, lon: number): number {
    return this.exports.sample_elevation_latlon(lat, lon);
  }

  sampleSlopeDeg(u: number, v: number): number {
    return this.exports.sample_slope_deg(u, v);
  }

  extractProfile(u0: number, v0: number, u1: number, v1: number, samples = 360): ProfileResult {
    const elevBytes = samples * 4;
    const statsBytes = 16;
    const elevPtr = this.exports.wasm_alloc(elevBytes);
    const statsPtr = this.exports.wasm_alloc(statsBytes);
    try {
      this.exports.extract_profile(u0, v0, u1, v1, samples, elevPtr, statsPtr);
      const elevations = new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, samples));
      const stats = new Float32Array(this.exports.memory.buffer, statsPtr, 4);
      return { elevations, minM: stats[0], maxM: stats[1], minT: stats[2], maxT: stats[3] };
    } finally {
      this.exports.wasm_dealloc(elevPtr, elevBytes);
      this.exports.wasm_dealloc(statsPtr, statsBytes);
    }
  }

  extractBandEnvelope(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    samples = 420
  ): BandEnvelopeResult {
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
    } finally {
      this.exports.wasm_dealloc(maxPtr, bytes);
      this.exports.wasm_dealloc(minPtr, bytes);
      this.exports.wasm_dealloc(statsPtr, 16);
    }
  }

  buildCrustSkirtsEx(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    baseElevM: number,
    planeW: number,
    planeD: number,
    emitEwWalls: boolean,
    emitBottom: boolean
  ): GeometryBuffers {
    const ewCount = emitEwWalls ? 2 * segsZ : 0;
    const botCount = emitBottom ? 1 : 0;
    const maxVerts = (2 * segsX + ewCount + botCount) * 6;
    const posBytes = maxVerts * 12;
    const normBytes = maxVerts * 12;
    const elevBytes = maxVerts * 4;

    const posPtr = this.exports.wasm_alloc(posBytes);
    const normPtr = this.exports.wasm_alloc(normBytes);
    const elevPtr = this.exports.wasm_alloc(elevBytes);
    try {
      const count = this.exports.build_crust_skirts_ex(
        u0,
        u1,
        v0,
        v1,
        segsX,
        segsZ,
        heightScale,
        baseElevM,
        planeW,
        planeD,
        emitEwWalls ? 1 : 0,
        emitBottom ? 1 : 0,
        posPtr,
        normPtr,
        elevPtr
      );
      return {
        positions: new Float32Array(new Float32Array(this.exports.memory.buffer, posPtr, count * 3)),
        normals: new Float32Array(new Float32Array(this.exports.memory.buffer, normPtr, count * 3)),
        scalar: new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, count)),
        vertexCount: count,
      };
    } finally {
      this.exports.wasm_dealloc(posPtr, posBytes);
      this.exports.wasm_dealloc(normPtr, normBytes);
      this.exports.wasm_dealloc(elevPtr, elevBytes);
    }
  }

  buildCrustSkirts(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    baseElevM: number,
    planeW: number,
    planeD: number
  ): GeometryBuffers {
    return this.buildCrustSkirtsEx(
      u0,
      u1,
      v0,
      v1,
      segsX,
      segsZ,
      heightScale,
      baseElevM,
      planeW,
      planeD,
      true,
      true
    );
  }

  buildWaterWallsEx(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    seaLevelM: number,
    planeW: number,
    planeD: number,
    emitEwWalls: boolean
  ): GeometryBuffers {
    const ewCount = emitEwWalls ? 2 * segsZ : 0;
    const maxVerts = (2 * segsX + ewCount) * 6;
    const posBytes = maxVerts * 12;
    const normBytes = maxVerts * 12;
    const depthBytes = maxVerts * 4;

    const posPtr = this.exports.wasm_alloc(posBytes);
    const normPtr = this.exports.wasm_alloc(normBytes);
    const depthPtr = this.exports.wasm_alloc(depthBytes);
    try {
      const count = this.exports.build_water_walls_ex(
        u0,
        u1,
        v0,
        v1,
        segsX,
        segsZ,
        heightScale,
        seaLevelM,
        planeW,
        planeD,
        emitEwWalls ? 1 : 0,
        posPtr,
        normPtr,
        depthPtr
      );
      return {
        positions: new Float32Array(new Float32Array(this.exports.memory.buffer, posPtr, count * 3)),
        normals: new Float32Array(new Float32Array(this.exports.memory.buffer, normPtr, count * 3)),
        scalar: new Float32Array(new Float32Array(this.exports.memory.buffer, depthPtr, count)),
        vertexCount: count,
      };
    } finally {
      this.exports.wasm_dealloc(posPtr, posBytes);
      this.exports.wasm_dealloc(normPtr, normBytes);
      this.exports.wasm_dealloc(depthPtr, depthBytes);
    }
  }

  buildWaterWalls(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    segsX: number,
    segsZ: number,
    heightScale: number,
    seaLevelM: number,
    planeW: number,
    planeD: number
  ): GeometryBuffers {
    return this.buildWaterWallsEx(
      u0,
      u1,
      v0,
      v1,
      segsX,
      segsZ,
      heightScale,
      seaLevelM,
      planeW,
      planeD,
      true
    );
  }

  buildDetailPatch(
    rgba: Uint8ClampedArray | Uint8Array,
    imgW: number,
    imgH: number,
    z: number,
    tx0: number,
    ty0: number,
    tilesX: number,
    tilesY: number,
    uMin: number,
    uMax: number,
    vMin: number,
    vMax: number,
    meshX: number,
    meshZ: number,
    planeW: number,
    planeD: number,
    heightScale: number
  ): DetailPatchBuffers {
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
      const count = this.exports.build_detail_patch(
        rgbaPtr,
        imgW,
        imgH,
        z,
        tx0,
        ty0,
        tilesX,
        tilesY,
        uMin,
        uMax,
        vMin,
        vMax,
        meshX,
        meshZ,
        planeW,
        planeD,
        heightScale,
        posPtr,
        normPtr,
        uvPtr,
        elevPtr
      );
      return {
        positions: new Float32Array(new Float32Array(this.exports.memory.buffer, posPtr, count * 3)),
        normals: new Float32Array(new Float32Array(this.exports.memory.buffer, normPtr, count * 3)),
        uvs: new Float32Array(new Float32Array(this.exports.memory.buffer, uvPtr, count * 2)),
        elevations: new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, count)),
        vertexCount: count,
      };
    } finally {
      this.exports.wasm_dealloc(rgbaPtr, rgbaBytes);
      this.exports.wasm_dealloc(posPtr, posBytes);
      this.exports.wasm_dealloc(normPtr, normBytes);
      this.exports.wasm_dealloc(uvPtr, uvBytes);
      this.exports.wasm_dealloc(elevPtr, elevBytes);
    }
  }

  /** Decodes a single Terrarium RGBA tile (`tilePx x tilePx`) into clamped float32 meters. */
  decodeTerrariumTile(tilePx: number, rgba: Uint8ClampedArray | Uint8Array): Float32Array {
    const count = tilePx * tilePx;
    const rgbaBytes = count * 4;
    const elevBytes = count * 4;
    const rgbaPtr = this.exports.wasm_alloc(rgbaBytes);
    const elevPtr = this.exports.wasm_alloc(elevBytes);
    if (!rgbaPtr || !elevPtr) {
      if (rgbaPtr) this.exports.wasm_dealloc(rgbaPtr, rgbaBytes);
      if (elevPtr) this.exports.wasm_dealloc(elevPtr, elevBytes);
      throw new Error("WASM alloc failed for decodeTerrariumTile");
    }
    try {
      new Uint8Array(this.exports.memory.buffer, rgbaPtr, rgbaBytes).set(rgba.subarray(0, rgbaBytes));
      this.exports.decode_terrarium_tile(rgbaPtr, tilePx, elevPtr);
      return new Float32Array(new Float32Array(this.exports.memory.buffer, elevPtr, count));
    } finally {
      this.exports.wasm_dealloc(rgbaPtr, rgbaBytes);
      this.exports.wasm_dealloc(elevPtr, elevBytes);
    }
  }

  /**
   * Builds a height-scale-independent per-tile mesh (surface grid + 4-edge micro-skirt lip)
   * from a decoded float32 meter elevation grid (`tilePx x tilePx`).
   */
  buildTileMeshFromElev(
    elev: Float32Array,
    tilePx: number,
    z: number,
    tx: number,
    ty: number,
    meshRes: number,
    planeW = 360,
    planeD = 180
  ): TileMeshBuffers {
    const cols = meshRes + 1;
    const totalVerts = cols * cols + 4 * cols;
    const elevInBytes = tilePx * tilePx * 4;
    const geoUvBytes = totalVerts * 8;
    const patchUvBytes = totalVerts * 8;
    const elevOutBytes = totalVerts * 4;
    const gradBytes = totalVerts * 8;
    const skirtBytes = totalVerts * 4;

    const elevInPtr = this.exports.wasm_alloc(elevInBytes);
    const geoUvPtr = this.exports.wasm_alloc(geoUvBytes);
    const patchUvPtr = this.exports.wasm_alloc(patchUvBytes);
    const elevOutPtr = this.exports.wasm_alloc(elevOutBytes);
    const gradPtr = this.exports.wasm_alloc(gradBytes);
    const skirtPtr = this.exports.wasm_alloc(skirtBytes);

    try {
      new Float32Array(this.exports.memory.buffer, elevInPtr, tilePx * tilePx).set(
        elev.subarray(0, tilePx * tilePx)
      );
      const count = this.exports.build_tile_mesh_from_elev(
        elevInPtr,
        tilePx,
        z,
        tx,
        ty,
        meshRes,
        planeW,
        planeD,
        geoUvPtr,
        patchUvPtr,
        elevOutPtr,
        gradPtr,
        skirtPtr
      );
      return {
        geoUvs: new Float32Array(new Float32Array(this.exports.memory.buffer, geoUvPtr, count * 2)),
        patchUvs: new Float32Array(new Float32Array(this.exports.memory.buffer, patchUvPtr, count * 2)),
        elevs: new Float32Array(new Float32Array(this.exports.memory.buffer, elevOutPtr, count)),
        grads: new Float32Array(new Float32Array(this.exports.memory.buffer, gradPtr, count * 2)),
        skirts: new Float32Array(new Float32Array(this.exports.memory.buffer, skirtPtr, count)),
        vertexCount: count,
      };
    } finally {
      this.exports.wasm_dealloc(elevInPtr, elevInBytes);
      this.exports.wasm_dealloc(geoUvPtr, geoUvBytes);
      this.exports.wasm_dealloc(patchUvPtr, patchUvBytes);
      this.exports.wasm_dealloc(elevOutPtr, elevOutBytes);
      this.exports.wasm_dealloc(gradPtr, gradBytes);
      this.exports.wasm_dealloc(skirtPtr, skirtBytes);
    }
  }
}
