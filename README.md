# terraslab

**Rust WebAssembly + WebGL2 engine for 3D flat-Earth and regional topography slabs, ocean floor bathymetry, translucent aquarium-glass ocean volumes, geological cutaway skirts, and cross-section elevation profiles.**

Live interactive showcase: **[omshankar.app/projects/earth-topography/](https://omshankar.app/projects/earth-topography/)**

---

## Features

- **40 KB Rust WebAssembly Kernel (`terraslab/wasm`)** — Zero runtime dependencies, framework-agnostic (plugs into Three.js, Babylon.js, PlayCanvas, WebGPU, or raw WebGL2):
  - Decodes 24-bit **Terrarium** (`(R*256 + G + B/256) - 32768`), **Mapbox Terrain-RGB**, and raw `Float32Array` elevation rasters.
  - Analytically reprojects Web Mercator DEM tile sheets into 2:1 Equirectangular grids with extremum-preserving peak and ocean-trench retention.
  - Synthesizes watertight 3D geological crustal cutaway side-walls (`buildCrustSkirts`) and vertical ocean side-walls (`buildWaterWalls`) for any lat/lon crop box.
  - Computes real-time elevation/slope queries (`sampleElevationLatLon`, `sampleSlopeDeg`), single transects (`extractProfile`), and sideways peak-to-trench envelopes (`extractBandEnvelope`).
- **Plug-and-Play Three.js WebGL2 Renderer (`terraslab/three`)**:
  - `ReliefSlab` — R32F Float32 manual bilinear GPU displacement (zero Terrarium contour stepping), optional `infiniteScroll` 3×3 wrap pool with mirror polar folding and `setInfiniteRibbonCutaway`, `updateBaseAssets` lazy upgrades, analytical high-resolution fragment normals, satellite/hypsometric/sculpted modes, 1 km contours, physical translucent water surface + vertical glass walls, iterative WASM raycasting, and built-in `desktop` / `mobile` quality tiers.
  - `TiledDetailStreamer` — Progressive per-tile WebGL2 elevation + satellite streamer with LRU GPU mesh cache, micro-skirts, ancestor fallback, infinite-scroll placement, and live elevation sampling (alongside `RegionalDetailStreamer`).
- **Standalone 2D Cross-Section Widget (`terraslab/profile`)**:
  - `ElevationProfileCanvas` — High-DPI canvas plotting tallest summits, translucent ocean fill, and deepest seabed trenches with automatic compact mobile layout and non-overlapping header truncation.
- **Open-Data Texture Baker (`scripts/bake_earth_data.py`)**:
  - Reproducibly builds aligned desktop (`4K`/`2K`) and mobile (`2K`/`1K`) Equirectangular DEM & imagery packs from AWS Open Data Mapzen Terrarium (ETOPO1 Bedrock + SRTM) and NASA GIBS Blue Marble.

---

## Installation

```bash
# Once published on npm:
npm install terraslab three

# Or install the prebuilt v0.2.1 release directly from GitHub (zero Rust or build scripts required):
npm install https://github.com/OmShiv/terraslab/archive/refs/tags/v0.2.1.tar.gz three
```

> `three` is an optional peer dependency—if you only import `terraslab/wasm` or `terraslab/profile`, no WebGL library is required.

---

## Quickstart

```ts
import * as THREE from "three";
import { TerrainEngine } from "terraslab/wasm";
import { ReliefSlab } from "terraslab/three";
import { ElevationProfileCanvas } from "terraslab/profile";

// 1. Load the Rust WASM kernel (auto-resolves bundled terraslab.wasm)
const engine = await TerrainEngine.load();

// 2. Decode a Terrarium (or Mapbox Terrain-RGB) RGBA buffer into float32 meters
const elevationMeters = engine.ingestTerrariumRGBA(width, height, rgbaPixels);

// 3. Drop a complete 3D relief + ocean cutaway slab into your Three.js scene
const slab = new ReliefSlab({
  engine,
  elevationMeters,
  satelliteTexture,
  bathymetryTexture,
  quality: window.innerWidth <= 900 ? "mobile" : "desktop",
  exaggeration: 48,
  waterEnabled: true,
  waterOpacity: 0.74,
  infiniteScroll: true,
});
scene.add(slab.group);

// Slice to any region (e.g., Himalayas to Mariana Trench)
slab.setCropLatLon(68, 154, 10, 40);

// 4. Render a 2D peak-to-trench cross-section envelope
const profile = new ElevationProfileCanvas(profileCanvas, engine);
profile.render({ u0: 0, v0: 0, u1: 1, v1: 1, label: "Global Peak & Trench Envelope" }, 0);
```

See [examples/minimal/main.ts](./examples/minimal/main.ts) for a full animation loop.

---

## Package Exports

| Subpath | Contents | Dependencies |
|---|---|---|
| `terraslab/wasm` | `TerrainEngine`, DEM decoders, Mercator reprojector, skirt/water builders, per-tile mesh builder, profile & envelope extractors | Zero |
| `terraslab/three` | `ReliefSlab`, `TiledDetailStreamer`, `RegionalDetailStreamer`, raycasting & lifecycle helpers | `three` (peer) |
| `terraslab/shaders` | Raw WebGL2 GLSL3 vertex/fragment shader strings for custom materials | Zero |
| `terraslab/profile` | `ElevationProfileCanvas` responsive 2D cross-section chart | Zero |
| `terraslab/terraslab.wasm` | Prebuilt optimized `wasm32-unknown-unknown` binary | — |

---

## Baking Real Earth Datasets

```bash
pip install pillow numpy
python3 scripts/bake_earth_data.py --out ./public/data
```

Generates both desktop (`2048×1024` DEM, `4096×2048` NASA satellite & bathymetry) and mobile (`1024×512` DEM, `2048×1024` satellite & bathymetry) Equirectangular assets with landmark elevation checks.

---

## Development & Testing

```bash
npm install
npm test            # Runs Rust `cargo test`, wasm32 release build, TS build, and Vitest suite
npm run typecheck   # Strict TypeScript check
```

## License

MIT © [Om Shankar](https://omshankar.app)
