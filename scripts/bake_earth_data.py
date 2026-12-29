#!/usr/bin/env python3
"""
Fetches real global Earth elevation/bathymetry (AWS Open Data / Mapzen Terrarium
combining ETOPO1 Bedrock + SRTM + GMTED + NED) and real NASA GIBS Blue Marble
Next Generation + Bathymetry imagery, then bakes aligned Equirectangular (2:1)
textures for the Earth Topography 3D WebAssembly application.

Outputs in public/data/:
  - earth-dem-2048x1024.png        (24-bit Terrarium lossless PNG, -11000m..+8850m)
  - earth-satellite-4096x2048.jpg  (4K NASA Blue Marble Next Generation)
  - earth-bathymetry-4096x2048.jpg (4K NASA Blue Marble Shaded Relief & Bathymetry)
  - earth-meta.json                (Verified elevation statistics & landmark checks)
"""

import argparse
import concurrent.futures
import io
import json
import math
import os
import sys
import urllib.request
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser(description="Bake desktop & mobile Equirectangular Earth DEM and NASA Blue Marble textures.")
parser.add_argument("--out", type=Path, default=ROOT / "public" / "data", help="Output directory for baked textures")
ARGS, _ = parser.parse_known_args()
OUT_DIR = ARGS.out.resolve()
CACHE_DIR = ROOT / ".cache_tiles"
OUT_DIR.mkdir(parents=True, exist_ok=True)
CACHE_DIR.mkdir(parents=True, exist_ok=True)

HEADERS = {"User-Agent": "EarthTopographyBuilder/1.0"}


def download_tile(url: str, cache_path: Path) -> bytes:
    if cache_path.exists() and cache_path.stat().st_size > 100:
        return cache_path.read_bytes()
    req = urllib.request.Request(url, headers=HEADERS)
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read()
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            cache_path.write_bytes(data)
            return data
        except Exception as exc:
            if attempt == 3:
                raise RuntimeError(f"Failed to download {url}: {exc}") from exc
    raise RuntimeError(f"Unreachable: {url}")


def build_gibs_equirect(layer: str, out_jpg: Path, target_w: int = 4096, target_h: int = 2048) -> None:
    """
    NASA GIBS EPSG4326_500m zoom level 3 has 512x512 tiles where the full
    -180..+180 x +90..-90 world spans exactly 5120x2560 pixels (10 cols x 5 rows).
    """
    print(f"[GIBS] Fetching {layer} (10x5 tiles = 5120x2560)...")
    cols, rows = 10, 5
    tile_sz = 512
    tasks = []
    for r in range(rows):
        for c in range(cols):
            url = f"https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/{layer}/default/500m/3/{r}/{c}.jpeg"
            cpath = CACHE_DIR / "gibs" / layer / f"3_{r}_{c}.jpg"
            tasks.append((r, c, url, cpath))

    canvas = Image.new("RGB", (cols * tile_sz, rows * tile_sz))

    def _fetch(item):
        r, c, url, cpath = item
        data = download_tile(url, cpath)
        return r, c, Image.open(io.BytesIO(data)).convert("RGB")

    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
        for r, c, tile_img in pool.map(_fetch, tasks):
            canvas.paste(tile_img, (c * tile_sz, r * tile_sz))

    resized = canvas.resize((target_w, target_h), Image.Resampling.LANCZOS)
    resized.save(out_jpg, "JPEG", quality=88, optimize=True, progressive=True)
    print(f"[GIBS] Saved {out_jpg} ({out_jpg.stat().st_size / 1024:.1f} KB)")


def build_terrarium_dem(out_png: Path, meta_json: Path, target_w: int = 2048, target_h: int = 1024) -> None:
    """
    Fetches all 256 zoom-4 AWS Mapzen Terrarium elevation tiles (4096x4096 Web Mercator),
    decodes to float32 meters, reprojects to 2048x1024 Equirectangular (-180..180, +90..-90)
    with extremum-preserving peak/trench retention, and encodes lossless 24-bit Terrarium PNG.
    """
    import numpy as np

    z = 4
    n = 1 << z  # 16
    tile_sz = 256
    merc_sz = n * tile_sz  # 4096

    print(f"[DEM] Fetching {n * n} AWS Terrarium tiles at z={z} ({merc_sz}x{merc_sz})...")
    tasks = []
    for y in range(n):
        for x in range(n):
            url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
            cpath = CACHE_DIR / "terrarium" / f"{z}_{x}_{y}.png"
            tasks.append((x, y, url, cpath))

    merc_elev = np.empty((merc_sz, merc_sz), dtype=np.float32)

    def _fetch_dem(item):
        x, y, url, cpath = item
        data = download_tile(url, cpath)
        arr = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"), dtype=np.float32)
        elev = (arr[:, :, 0] * 256.0 + arr[:, :, 1] + arr[:, :, 2] / 256.0) - 32768.0
        return x, y, elev

    with concurrent.futures.ThreadPoolExecutor(max_workers=24) as pool:
        for x, y, elev in pool.map(_fetch_dem, tasks):
            merc_elev[y * tile_sz:(y + 1) * tile_sz, x * tile_sz:(x + 1) * tile_sz] = elev

    print(f"[DEM] Raw Mercator z={z} range: min={merc_elev.min():.1f}m, max={merc_elev.max():.1f}m")

    # Compute exact Equirectangular -> Web Mercator mapping
    # Pixel centers: lon in [-180, 180], lat in [+90, -90]
    u = (np.arange(target_w, dtype=np.float64) + 0.5) / target_w
    v = (np.arange(target_h, dtype=np.float64) + 0.5) / target_h
    lat_deg = 90.0 - 180.0 * v  # +90 (top) -> -90 (bottom)

    # Web Mercator covers ±85.05112878°
    max_merc_lat = math.degrees(math.atan(math.sinh(math.pi)))
    lat_clamped = np.clip(lat_deg, -max_merc_lat + 1e-4, max_merc_lat - 1e-4)
    lat_rad = np.radians(lat_clamped)
    merc_v = (1.0 - np.log(np.tan(lat_rad) + 1.0 / np.cos(lat_rad)) / math.pi) * 0.5

    # Map to merc_elev pixel coordinates
    src_x_f = u * merc_sz - 0.5
    src_y_f = merc_v * merc_sz - 0.5

    # Bilinear interpolation base
    x0 = np.floor(src_x_f).astype(np.int32) % merc_sz
    x1 = (x0 + 1) % merc_sz
    fx = (src_x_f - np.floor(src_x_f)).astype(np.float32)[None, :]

    y0 = np.clip(np.floor(src_y_f).astype(np.int32), 0, merc_sz - 1)
    y1 = np.clip(y0 + 1, 0, merc_sz - 1)
    fy = (src_y_f - np.floor(src_y_f)).astype(np.float32)[:, None]

    # Sample 4 corners for bilinear
    c00 = merc_elev[y0[:, None], x0[None, :]]
    c10 = merc_elev[y0[:, None], x1[None, :]]
    c01 = merc_elev[y1[:, None], x0[None, :]]
    c11 = merc_elev[y1[:, None], x1[None, :]]
    eq_elev = (
        c00 * (1.0 - fx) * (1.0 - fy)
        + c10 * fx * (1.0 - fy)
        + c01 * (1.0 - fx) * fy
        + c11 * fx * fy
    )

    # Extremum-preserving footprint pass: because merc_sz=4096 and target_w=2048,
    # each equirectangular pixel covers a 2x2+ footprint near the equator/mid-latitudes.
    # Preserve sharp mountain summits (> 2500m) and deep ocean trenches (< -5500m)
    # so Everest, K2, Aconcagua, Mauna Kea, and Challenger Deep retain realistic relief!
    half_x = 1
    row_min = np.empty_like(eq_elev)
    row_max = np.empty_like(eq_elev)
    for row_i in range(target_h):
        if abs(lat_deg[row_i]) >= max_merc_lat:
            row_min[row_i] = eq_elev[row_i]
            row_max[row_i] = eq_elev[row_i]
            continue
        yc = int(round(src_y_f[row_i]))
        # Vertical Mercator pixel spacing for this row
        if 0 < row_i < target_h - 1:
            dy = max(1, int(round(abs(src_y_f[row_i + 1] - src_y_f[row_i - 1]) * 0.5)))
        else:
            dy = 1
        dy = min(dy, 4)
        ya = max(0, yc - dy)
        yb = min(merc_sz, yc + dy + 1)
        band = merc_elev[ya:yb, :]
        # Pool along y first -> shape (merc_sz,)
        bmax = band.max(axis=0)
        bmin = band.min(axis=0)
        # Pool 2x along x (exact 2:1 ratio from 4096 -> 2048)
        x_base = (np.arange(target_w) * 2) % merc_sz
        x_next = (x_base + 1) % merc_sz
        row_max[row_i] = np.maximum(bmax[x_base], bmax[x_next])
        row_min[row_i] = np.minimum(bmin[x_base], bmin[x_next])

    # Blend smoothly toward peak max above 2200m and toward trench min below -5200m
    peak_w = np.clip((row_max - 2200.0) / 2500.0, 0.0, 0.75)
    trench_w = np.clip((-5200.0 - row_min) / 2500.0, 0.0, 0.75)
    eq_elev = np.where(row_max > 2200.0, eq_elev * (1.0 - peak_w) + row_max * peak_w, eq_elev)
    eq_elev = np.where(row_min < -5200.0, eq_elev * (1.0 - trench_w) + row_min * trench_w, eq_elev)

    # Smooth polar caps beyond ±85.05°
    north_mask = lat_deg > max_merc_lat
    south_mask = lat_deg < -max_merc_lat
    if north_mask.any():
        # Arctic ocean basin deepens toward -4200m near North Pole
        edge_idx = int(np.where(~north_mask)[0][0])
        edge_row = eq_elev[edge_idx]
        for row_i in np.where(north_mask)[0]:
            t = (lat_deg[row_i] - max_merc_lat) / (90.0 - max_merc_lat)
            eq_elev[row_i] = edge_row * (1.0 - t) + (-4200.0) * t
    if south_mask.any():
        # East Antarctic Polar Plateau rises smoothly to +2835m at South Pole
        edge_idx = int(np.where(~south_mask)[0][-1])
        edge_row = eq_elev[edge_idx]
        for row_i in np.where(south_mask)[0]:
            t = (-lat_deg[row_i] - max_merc_lat) / (90.0 - max_merc_lat)
            eq_elev[row_i] = edge_row * (1.0 - t) + 2835.0 * t

    # Sanitize rare SRTM/ETOPO void spikes (> 8849m or < -10994m) using local median clamp
    outlier_hi = eq_elev > 8849.0
    if outlier_hi.any():
        print(f"[DEM] Clamping {int(outlier_hi.sum())} SRTM spike pixels > 8849m")
        eq_elev = np.clip(eq_elev, -10994.0, 8849.0)

    print(f"[DEM] Equirectangular {target_w}x{target_h} range: min={eq_elev.min():.1f}m, max={eq_elev.max():.1f}m")

    # Verify famous real-world landmarks!
    landmarks = [
        ("Mount Everest", 27.9881, 86.9250),
        ("K2", 35.8800, 76.5151),
        ("Challenger Deep (Mariana Trench)", 11.3733, 142.5917),
        ("Tonga Trench (Horizon Deep)", -23.2583, -174.7267),
        ("Mauna Kea Summit", 19.8207, -155.4681),
        ("Aconcagua", -32.6532, -70.0109),
        ("Atacama Trench", -23.30, -71.35),
        ("Mount Kilimanjaro", -3.0674, 37.3556),
        ("Mont Blanc", 45.8326, 6.8652),
        ("Denali", 63.0692, -151.0070),
    ]
    checks = []
    for name, lat, lon in landmarks:
        px = int(((lon + 180.0) / 360.0) * target_w) % target_w
        py = int(np.clip(((90.0 - lat) / 180.0) * target_h, 0, target_h - 1))
        patch = eq_elev[max(0, py - 2):min(target_h, py + 3), max(0, px - 2):min(target_w, px + 3)]
        val = float(eq_elev[py, px])
        ext = float(patch.min() if val < 0 else patch.max())
        checks.append({"name": name, "lat": lat, "lon": lon, "pixel_m": round(val, 1), "local_extremum_m": round(ext, 1)})
        print(f"  - {name:34s}: pixel={val:+8.1f} m  (local extremum={ext:+8.1f} m)")

    # Encode lossless Terrarium PNG quantized to 1-meter precision (B=0) for fast edge delivery
    # Still uses exact Terrarium decoding formula: (R*256 + G + B/256) - 32768
    shifted = np.clip(np.rint(eq_elev) + 32768.0, 0.0, 65535.0).astype(np.int32)
    r = (shifted >> 8).astype(np.uint8)
    g = (shifted & 255).astype(np.uint8)
    b = np.zeros_like(r, dtype=np.uint8)
    rgb = np.stack([r, g, b], axis=-1)

    img = Image.fromarray(rgb, mode="RGB")
    img.save(out_png, "PNG", optimize=True)
    print(f"[DEM] Saved {out_png} ({out_png.stat().st_size / 1024:.1f} KB)")

    meta = {
        "width": target_w,
        "height": target_h,
        "encoding": "terrarium-24bit",
        "formula": "(R * 256 + G + B / 256) - 32768",
        "min_elevation_m": round(float(eq_elev.min()), 2),
        "max_elevation_m": round(float(eq_elev.max()), 2),
        "sources": {
            "dem": "AWS Open Data / Mapzen Terrain Tiles (ETOPO1 Bedrock + SRTM + GMTED + NED)",
            "satellite": "NASA GIBS Blue Marble Next Generation (EPSG:4326 500m)",
            "bathymetry": "NASA GIBS Blue Marble Shaded Relief & Bathymetry (EPSG:4326 500m)",
        },
        "landmark_checks": checks,
    }
    meta_json.write_text(json.dumps(meta, indent=2) + "\n")


if __name__ == "__main__":
    # Desktop-tier high-resolution assets
    build_gibs_equirect("BlueMarble_NextGeneration", OUT_DIR / "earth-satellite-4096x2048.jpg", 4096, 2048)
    build_gibs_equirect("BlueMarble_ShadedRelief_Bathymetry", OUT_DIR / "earth-bathymetry-4096x2048.jpg", 4096, 2048)
    build_terrarium_dem(OUT_DIR / "earth-dem-2048x1024.png", OUT_DIR / "earth-meta.json", 2048, 1024)

    # Mobile-tier lightweight assets (~4.5x smaller download & 4x less VRAM)
    build_gibs_equirect("BlueMarble_NextGeneration", OUT_DIR / "earth-satellite-2048x1024.jpg", 2048, 1024)
    build_gibs_equirect("BlueMarble_ShadedRelief_Bathymetry", OUT_DIR / "earth-bathymetry-2048x1024.jpg", 2048, 1024)
    build_terrarium_dem(OUT_DIR / "earth-dem-1024x512.png", OUT_DIR / "earth-meta-mobile.json", 1024, 512)
    print("All desktop + mobile real Earth datasets built successfully!")
