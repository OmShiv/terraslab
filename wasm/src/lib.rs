use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::UnsafeCell;
use std::f32::consts::PI;

struct DemState {
    width: usize,
    height: usize,
    elev: Vec<f32>, // meters, row-major top (+90 lat) -> bottom (-90 lat)
    min_m: f32,
    max_m: f32,
}

struct DemCell(UnsafeCell<Option<DemState>>);
unsafe impl Sync for DemCell {}

static DEM: DemCell = DemCell(UnsafeCell::new(None));

#[inline]
fn with_dem<R>(f: impl FnOnce(Option<&DemState>) -> R) -> R {
    let opt = unsafe { (*DEM.0.get()).as_ref() };
    f(opt)
}

#[no_mangle]
pub extern "C" fn wasm_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    let layout = match Layout::from_size_align(size, 8) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { std_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn wasm_dealloc(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 8) {
        unsafe { std_dealloc(ptr, layout) }
    }
}

#[inline]
fn decode_terrarium_rgb(r: u8, g: u8, b: u8) -> f32 {
    (r as f32) * 256.0 + (g as f32) + (b as f32) / 256.0 - 32768.0
}

#[inline]
fn decode_mapbox_rgb(r: u8, g: u8, b: u8) -> f32 {
    -10000.0 + (((r as f32) * 65536.0 + (g as f32) * 256.0 + (b as f32)) * 0.1)
}

fn store_dem(width: usize, height: usize, elev: Vec<f32>) -> *const f32 {
    let mut min_m = f32::INFINITY;
    let mut max_m = f32::NEG_INFINITY;
    for &m in &elev {
        if m < min_m {
            min_m = m;
        }
        if m > max_m {
            max_m = m;
        }
    }
    let ptr = elev.as_ptr();
    unsafe {
        *DEM.0.get() = Some(DemState {
            width,
            height,
            elev,
            min_m,
            max_m,
        });
    }
    ptr
}

/// Decodes a 24-bit Terrarium RGBA buffer `(R*256 + G + B/256) - 32768` into float32 meters
/// and stores it in WASM linear memory. Returns pointer to the float32 elevation array.
#[no_mangle]
pub extern "C" fn init_dem(width: usize, height: usize, rgba_ptr: *const u8) -> *const f32 {
    let count = width * height;
    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, count * 4) };
    let mut elev = vec![0.0f32; count];
    for i in 0..count {
        let base = i * 4;
        elev[i] = decode_terrarium_rgb(rgba[base], rgba[base + 1], rgba[base + 2]);
    }
    store_dem(width, height, elev)
}

/// Decodes a Mapbox Terrain-RGB RGBA buffer `-10000 + ((R*65536 + G*256 + B) * 0.1)`
/// into float32 meters and stores it in WASM linear memory.
#[no_mangle]
pub extern "C" fn init_dem_mapbox(width: usize, height: usize, rgba_ptr: *const u8) -> *const f32 {
    let count = width * height;
    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, count * 4) };
    let mut elev = vec![0.0f32; count];
    for i in 0..count {
        let base = i * 4;
        elev[i] = decode_mapbox_rgb(rgba[base], rgba[base + 1], rgba[base + 2]);
    }
    store_dem(width, height, elev)
}

/// Stores a raw float32 meter elevation grid directly in WASM linear memory.
#[no_mangle]
pub extern "C" fn init_dem_f32(width: usize, height: usize, f32_ptr: *const f32) -> *const f32 {
    let count = width * height;
    let src = unsafe { std::slice::from_raw_parts(f32_ptr, count) };
    store_dem(width, height, src.to_vec())
}

/// Decodes a stitched Web Mercator Terrarium RGBA canvas (merc_sz x merc_sz),
/// reprojects analytically to a 2:1 Equirectangular Float32 DEM (out_w x out_h, -180..+180 x +90..-90)
/// with extremum-preserving peak/trench retention and smooth polar caps.
#[no_mangle]
pub extern "C" fn ingest_mercator_dem(
    merc_sz: usize,
    rgba_ptr: *const u8,
    out_w: usize,
    out_h: usize,
) -> *const f32 {
    let mcount = merc_sz * merc_sz;
    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, mcount * 4) };

    let mut merc = vec![0.0f32; mcount];
    for i in 0..mcount {
        let base = i * 4;
        merc[i] = decode_terrarium_rgb(rgba[base], rgba[base + 1], rgba[base + 2])
            .clamp(-10994.0, 8849.0);
    }

    let max_merc_lat = (std::f64::consts::PI.sinh().atan()).to_degrees();
    let mut elev = vec![0.0f32; out_w * out_h];
    let mut first_valid_row = 0usize;
    let mut last_valid_row = out_h - 1;
    let mut found_valid = false;

    let sample_merc = |x: usize, y: usize| -> f32 { merc[y * merc_sz + (x % merc_sz)] };

    for row_i in 0..out_h {
        let v = (row_i as f64 + 0.5) / (out_h as f64);
        let lat_deg = 90.0 - 180.0 * v;
        if lat_deg.abs() >= max_merc_lat {
            continue;
        }
        if !found_valid {
            first_valid_row = row_i;
            found_valid = true;
        }
        last_valid_row = row_i;

        let lat_rad = lat_deg.to_radians();
        let merc_v =
            (1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / std::f64::consts::PI) * 0.5;
        let sy_f = merc_v * (merc_sz as f64) - 0.5;
        let y0 = (sy_f.floor() as isize).clamp(0, (merc_sz - 1) as isize) as usize;
        let y1 = (y0 + 1).min(merc_sz - 1);
        let fy = (sy_f - sy_f.floor()).clamp(0.0, 1.0) as f32;

        let yc = sy_f.round().clamp(0.0, (merc_sz - 1) as f64) as usize;
        let ya = yc.saturating_sub(1);
        let yb = (yc + 1).min(merc_sz - 1);

        let row_off = row_i * out_w;
        for col_i in 0..out_w {
            let u = (col_i as f64 + 0.5) / (out_w as f64);
            let sx_f = u * (merc_sz as f64) - 0.5;
            let x0 = (sx_f.floor() as isize).rem_euclid(merc_sz as isize) as usize;
            let x1 = (x0 + 1) % merc_sz;
            let fx = (sx_f - sx_f.floor()) as f32;

            let c00 = sample_merc(x0, y0);
            let c10 = sample_merc(x1, y0);
            let c01 = sample_merc(x0, y1);
            let c11 = sample_merc(x1, y1);
            let mut val =
                (c00 + (c10 - c00) * fx) * (1.0 - fy) + (c01 + (c11 - c01) * fx) * fy;

            let xc = (sx_f.round() as isize).rem_euclid(merc_sz as isize) as usize;
            let xm = (xc + merc_sz - 1) % merc_sz;
            let xp = (xc + 1) % merc_sz;
            let mut lmax = val;
            let mut lmin = val;
            for yy in ya..=yb {
                for xx in [xm, xc, xp] {
                    let s = sample_merc(xx, yy);
                    if s > lmax {
                        lmax = s;
                    }
                    if s < lmin {
                        lmin = s;
                    }
                }
            }
            if lmax > 2200.0 {
                let w = ((lmax - 2200.0) / 2500.0).clamp(0.0, 0.72);
                val = val * (1.0 - w) + lmax * w;
            }
            if lmin < -5200.0 {
                let w = ((-5200.0 - lmin) / 2500.0).clamp(0.0, 0.72);
                val = val * (1.0 - w) + lmin * w;
            }
            elev[row_off + col_i] = val;
        }
    }

    for row_i in 0..first_valid_row {
        let v = (row_i as f64 + 0.5) / (out_h as f64);
        let lat_deg = 90.0 - 180.0 * v;
        let t = ((lat_deg - max_merc_lat) / (90.0 - max_merc_lat)).clamp(0.0, 1.0) as f32;
        for col_i in 0..out_w {
            let edge = elev[first_valid_row * out_w + col_i];
            elev[row_i * out_w + col_i] = edge * (1.0 - t) + (-4200.0) * t;
        }
    }
    for row_i in (last_valid_row + 1)..out_h {
        let v = (row_i as f64 + 0.5) / (out_h as f64);
        let lat_deg = 90.0 - 180.0 * v;
        let t = ((-lat_deg - max_merc_lat) / (90.0 - max_merc_lat)).clamp(0.0, 1.0) as f32;
        for col_i in 0..out_w {
            let edge = elev[last_valid_row * out_w + col_i];
            elev[row_i * out_w + col_i] = edge * (1.0 - t) + 2835.0 * t;
        }
    }

    store_dem(out_w, out_h, elev)
}

#[no_mangle]
pub extern "C" fn get_dem_min() -> f32 {
    with_dem(|d| d.map(|s| s.min_m).unwrap_or(-10984.0))
}

#[no_mangle]
pub extern "C" fn get_dem_max() -> f32 {
    with_dem(|d| d.map(|s| s.max_m).unwrap_or(8849.0))
}

#[inline]
fn sample_uv_inner(dem: &DemState, u: f32, v: f32) -> f32 {
    let w = dem.width as f32;
    let h = dem.height as f32;
    let uu = u.rem_euclid(1.0);
    let vv = v.clamp(0.0, 1.0);

    let fx = uu * w - 0.5;
    let fy = vv * h - 0.5;

    let x0 = (fx.floor() as isize).rem_euclid(dem.width as isize) as usize;
    let x1 = (x0 + 1) % dem.width;
    let tx = fx - fx.floor();

    let y0_i = fy.floor() as isize;
    let y0 = y0_i.clamp(0, (dem.height - 1) as isize) as usize;
    let y1 = (y0_i + 1).clamp(0, (dem.height - 1) as isize) as usize;
    let ty = (fy - fy.floor()).clamp(0.0, 1.0);

    let c00 = dem.elev[y0 * dem.width + x0];
    let c10 = dem.elev[y0 * dem.width + x1];
    let c01 = dem.elev[y1 * dem.width + x0];
    let c11 = dem.elev[y1 * dem.width + x1];

    let a = c00 + (c10 - c00) * tx;
    let b = c01 + (c11 - c01) * tx;
    a + (b - a) * ty
}

#[no_mangle]
pub extern "C" fn sample_elevation_uv(u: f32, v: f32) -> f32 {
    with_dem(|opt| match opt {
        Some(dem) => sample_uv_inner(dem, u, v),
        None => 0.0,
    })
}

#[no_mangle]
pub extern "C" fn sample_elevation_latlon(lat: f32, lon: f32) -> f32 {
    let u = (lon + 180.0) / 360.0;
    let v = (90.0 - lat) / 180.0;
    sample_elevation_uv(u, v)
}

/// Computes local terrain slope in degrees using spherical ground spacing at (u, v).
#[no_mangle]
pub extern "C" fn sample_slope_deg(u: f32, v: f32) -> f32 {
    with_dem(|opt| {
        let Some(dem) = opt else {
            return 0.0;
        };
        let du = 1.0 / (dem.width as f32);
        let dv = 1.0 / (dem.height as f32);
        let h_l = sample_uv_inner(dem, u - du, v);
        let h_r = sample_uv_inner(dem, u + du, v);
        let h_u = sample_uv_inner(dem, u, (v - dv).max(0.0));
        let h_d = sample_uv_inner(dem, u, (v + dv).min(1.0));

        let lat_rad = (0.5 - v) * PI;
        let cos_lat = lat_rad.cos().abs().max(0.15);
        let dx_m = (40_075_000.0 * cos_lat) * (2.0 * du);
        let dy_m = 20_004_000.0 * (2.0 * dv);

        let gx = (h_r - h_l) / dx_m;
        let gy = (h_d - h_u) / dy_m;
        (gx * gx + gy * gy).sqrt().atan().to_degrees()
    })
}

/// Extracts an elevation transect from (u0, v0) to (u1, v1) with `samples` points.
/// Writes meters to out_elev_ptr, and writes [min_m, max_m, min_t, max_t] to out_stats_ptr.
#[no_mangle]
pub extern "C" fn extract_profile(
    u0: f32,
    v0: f32,
    u1: f32,
    v1: f32,
    samples: usize,
    out_elev_ptr: *mut f32,
    out_stats_ptr: *mut f32,
) {
    if samples < 2 || out_elev_ptr.is_null() {
        return;
    }
    with_dem(|opt| {
        let Some(dem) = opt else {
            return;
        };
        let out = unsafe { std::slice::from_raw_parts_mut(out_elev_ptr, samples) };
        let mut min_m = f32::INFINITY;
        let mut max_m = f32::NEG_INFINITY;
        let mut min_t = 0.0f32;
        let mut max_t = 0.0f32;

        let denom = (samples - 1) as f32;
        for i in 0..samples {
            let t = (i as f32) / denom;
            let u = u0 + (u1 - u0) * t;
            let v = v0 + (v1 - v0) * t;
            let m = sample_uv_inner(dem, u, v);
            out[i] = m;
            if m < min_m {
                min_m = m;
                min_t = t;
            }
            if m > max_m {
                max_m = m;
                max_t = t;
            }
        }

        if !out_stats_ptr.is_null() {
            let stats = unsafe { std::slice::from_raw_parts_mut(out_stats_ptr, 4) };
            stats[0] = min_m;
            stats[1] = max_m;
            stats[2] = min_t;
            stats[3] = max_t;
        }
    });
}

/// Computes the exact maximum (tallest peaks) and minimum (deepest trenches/seabed)
/// elevation envelope along longitude [u0..u1] across latitude band [v0..v1].
#[no_mangle]
pub extern "C" fn extract_band_envelope(
    u0: f32,
    u1: f32,
    v0: f32,
    v1: f32,
    samples: usize,
    out_max_ptr: *mut f32,
    out_min_ptr: *mut f32,
    out_stats_ptr: *mut f32,
) {
    if samples < 2 || out_max_ptr.is_null() || out_min_ptr.is_null() {
        return;
    }
    with_dem(|opt| {
        let Some(dem) = opt else {
            return;
        };
        let out_max = unsafe { std::slice::from_raw_parts_mut(out_max_ptr, samples) };
        let out_min = unsafe { std::slice::from_raw_parts_mut(out_min_ptr, samples) };

        let w = dem.width;
        let h = dem.height;
        let y_start = ((v0.clamp(0.0, 1.0) * (h as f32)).floor() as usize).min(h - 1);
        let y_end = ((v1.clamp(0.0, 1.0) * (h as f32)).ceil() as usize).clamp(y_start + 1, h);

        let mut global_min = f32::INFINITY;
        let mut global_max = f32::NEG_INFINITY;
        let mut min_t = 0.0f32;
        let mut max_t = 0.0f32;

        let denom = (samples - 1) as f32;
        for i in 0..samples {
            let t0 = (i as f32) / (samples as f32);
            let t1 = ((i + 1) as f32) / (samples as f32);
            let ua = u0 + (u1 - u0) * t0;
            let ub = u0 + (u1 - u0) * t1;
            let x_start = ((ua.clamp(0.0, 1.0) * (w as f32)).floor() as usize).min(w - 1);
            let x_end = ((ub.clamp(0.0, 1.0) * (w as f32)).ceil() as usize).clamp(x_start + 1, w);

            let mut col_max = f32::NEG_INFINITY;
            let mut col_min = f32::INFINITY;
            for y in y_start..y_end {
                let row = y * w;
                for x in x_start..x_end {
                    let m = dem.elev[row + x];
                    if m > col_max {
                        col_max = m;
                    }
                    if m < col_min {
                        col_min = m;
                    }
                }
            }

            out_max[i] = col_max;
            out_min[i] = col_min;
            let t = (i as f32) / denom;
            if col_min < global_min {
                global_min = col_min;
                min_t = t;
            }
            if col_max > global_max {
                global_max = col_max;
                max_t = t;
            }
        }

        if !out_stats_ptr.is_null() {
            let stats = unsafe { std::slice::from_raw_parts_mut(out_stats_ptr, 4) };
            stats[0] = global_min;
            stats[1] = global_max;
            stats[2] = min_t;
            stats[3] = max_t;
        }
    });
}

#[inline]
fn push_vert(
    pos: &mut [f32],
    norm: &mut [f32],
    scalar_attr: &mut [f32],
    vi: &mut usize,
    x: f32,
    y: f32,
    z: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    s: f32,
) {
    let i3 = *vi * 3;
    pos[i3] = x;
    pos[i3 + 1] = y;
    pos[i3 + 2] = z;
    norm[i3] = nx;
    norm[i3 + 1] = ny;
    norm[i3 + 2] = nz;
    scalar_attr[*vi] = s;
    *vi += 1;
}

/// Generates the 4 solid geological cross-section cutaway walls + bottom plate for
/// the active [u0..u1] x [v0..v1] slab. Returns exact vertex count written.
#[no_mangle]
pub extern "C" fn build_crust_skirts(
    u0: f32,
    u1: f32,
    v0: f32,
    v1: f32,
    segs_x: usize,
    segs_z: usize,
    height_scale: f32,
    base_elev_m: f32,
    plane_w: f32,
    plane_d: f32,
    out_pos_ptr: *mut f32,
    out_norm_ptr: *mut f32,
    out_elev_ptr: *mut f32,
) -> usize {
    let max_verts = (2 * segs_x + 2 * segs_z + 1) * 6;
    let pos = unsafe { std::slice::from_raw_parts_mut(out_pos_ptr, max_verts * 3) };
    let norm = unsafe { std::slice::from_raw_parts_mut(out_norm_ptr, max_verts * 3) };
    let elev_attr = unsafe { std::slice::from_raw_parts_mut(out_elev_ptr, max_verts) };

    with_dem(|opt| {
        let Some(dem) = opt else {
            return 0;
        };

        let base_y = base_elev_m * height_scale;
        let mut vi = 0usize;

        let uv_to_xz = |u: f32, v: f32| -> (f32, f32) {
            ((u - 0.5) * plane_w, (v - 0.5) * plane_d)
        };

        let mut emit_wall = |segs: usize,
                             pa: (f32, f32),
                             pb: (f32, f32),
                             nx: f32,
                             nz: f32| {
            for i in 0..segs {
                let t0 = (i as f32) / (segs as f32);
                let t1 = ((i + 1) as f32) / (segs as f32);
                let ua = pa.0 + (pb.0 - pa.0) * t0;
                let va = pa.1 + (pb.1 - pa.1) * t0;
                let ub = pa.0 + (pb.0 - pa.0) * t1;
                let vb = pa.1 + (pb.1 - pa.1) * t1;

                let ea = sample_uv_inner(dem, ua, va);
                let eb = sample_uv_inner(dem, ub, vb);
                let ya = ea * height_scale;
                let yb = eb * height_scale;

                let (xa, za) = uv_to_xz(ua, va);
                let (xb, zb) = uv_to_xz(ub, vb);

                push_vert(pos, norm, elev_attr, &mut vi, xa, base_y, za, nx, 0.0, nz, base_elev_m);
                push_vert(pos, norm, elev_attr, &mut vi, xb, base_y, zb, nx, 0.0, nz, base_elev_m);
                push_vert(pos, norm, elev_attr, &mut vi, xb, yb, zb, nx, 0.0, nz, eb);

                push_vert(pos, norm, elev_attr, &mut vi, xa, base_y, za, nx, 0.0, nz, base_elev_m);
                push_vert(pos, norm, elev_attr, &mut vi, xb, yb, zb, nx, 0.0, nz, eb);
                push_vert(pos, norm, elev_attr, &mut vi, xa, ya, za, nx, 0.0, nz, ea);
            }
        };

        emit_wall(segs_x, (u0, v1), (u1, v1), 0.0, 1.0);
        emit_wall(segs_x, (u1, v0), (u0, v0), 0.0, -1.0);
        emit_wall(segs_z, (u1, v1), (u1, v0), 1.0, 0.0);
        emit_wall(segs_z, (u0, v0), (u0, v1), -1.0, 0.0);

        let (x0, z0) = uv_to_xz(u0, v0);
        let (x1, z1) = uv_to_xz(u1, v1);
        push_vert(pos, norm, elev_attr, &mut vi, x0, base_y, z0, 0.0, -1.0, 0.0, base_elev_m);
        push_vert(pos, norm, elev_attr, &mut vi, x1, base_y, z0, 0.0, -1.0, 0.0, base_elev_m);
        push_vert(pos, norm, elev_attr, &mut vi, x1, base_y, z1, 0.0, -1.0, 0.0, base_elev_m);

        push_vert(pos, norm, elev_attr, &mut vi, x0, base_y, z0, 0.0, -1.0, 0.0, base_elev_m);
        push_vert(pos, norm, elev_attr, &mut vi, x1, base_y, z1, 0.0, -1.0, 0.0, base_elev_m);
        push_vert(pos, norm, elev_attr, &mut vi, x0, base_y, z1, 0.0, -1.0, 0.0, base_elev_m);

        vi
    })
}

/// Generates vertical translucent ocean "aquarium glass" side-walls along the 4 edges
/// wherever terrain elevation is below `sea_level_m`.
#[no_mangle]
pub extern "C" fn build_water_walls(
    u0: f32,
    u1: f32,
    v0: f32,
    v1: f32,
    segs_x: usize,
    segs_z: usize,
    height_scale: f32,
    sea_level_m: f32,
    plane_w: f32,
    plane_d: f32,
    out_pos_ptr: *mut f32,
    out_norm_ptr: *mut f32,
    out_depth_ptr: *mut f32,
) -> usize {
    let max_verts = (2 * segs_x + 2 * segs_z) * 6;
    let pos = unsafe { std::slice::from_raw_parts_mut(out_pos_ptr, max_verts * 3) };
    let norm = unsafe { std::slice::from_raw_parts_mut(out_norm_ptr, max_verts * 3) };
    let depth_attr = unsafe { std::slice::from_raw_parts_mut(out_depth_ptr, max_verts) };

    with_dem(|opt| {
        let Some(dem) = opt else {
            return 0;
        };

        let sea_y = sea_level_m * height_scale;
        let mut vi = 0usize;

        let uv_to_xz = |u: f32, v: f32| -> (f32, f32) {
            ((u - 0.5) * plane_w, (v - 0.5) * plane_d)
        };

        let mut emit_water_wall = |segs: usize,
                                   pa: (f32, f32),
                                   pb: (f32, f32),
                                   nx: f32,
                                   nz: f32| {
            for i in 0..segs {
                let t0 = (i as f32) / (segs as f32);
                let t1 = ((i + 1) as f32) / (segs as f32);
                let ua = pa.0 + (pb.0 - pa.0) * t0;
                let va = pa.1 + (pb.1 - pa.1) * t0;
                let ub = pa.0 + (pb.0 - pa.0) * t1;
                let vb = pa.1 + (pb.1 - pa.1) * t1;

                let ea = sample_uv_inner(dem, ua, va);
                let eb = sample_uv_inner(dem, ub, vb);
                if ea >= sea_level_m && eb >= sea_level_m {
                    continue;
                }

                let bot_a_m = ea.min(sea_level_m);
                let bot_b_m = eb.min(sea_level_m);
                let da = (sea_level_m - bot_a_m).max(0.0);
                let db = (sea_level_m - bot_b_m).max(0.0);
                let ya = bot_a_m * height_scale;
                let yb = bot_b_m * height_scale;

                let (xa, za) = uv_to_xz(ua, va);
                let (xb, zb) = uv_to_xz(ub, vb);

                push_vert(pos, norm, depth_attr, &mut vi, xa, ya, za, nx, 0.0, nz, da);
                push_vert(pos, norm, depth_attr, &mut vi, xb, yb, zb, nx, 0.0, nz, db);
                push_vert(pos, norm, depth_attr, &mut vi, xb, sea_y, zb, nx, 0.0, nz, 0.0);

                push_vert(pos, norm, depth_attr, &mut vi, xa, ya, za, nx, 0.0, nz, da);
                push_vert(pos, norm, depth_attr, &mut vi, xb, sea_y, zb, nx, 0.0, nz, 0.0);
                push_vert(pos, norm, depth_attr, &mut vi, xa, sea_y, za, nx, 0.0, nz, 0.0);
            }
        };

        emit_water_wall(segs_x, (u0, v1), (u1, v1), 0.0, 1.0);
        emit_water_wall(segs_x, (u1, v0), (u0, v0), 0.0, -1.0);
        emit_water_wall(segs_z, (u1, v1), (u1, v0), 1.0, 0.0);
        emit_water_wall(segs_z, (u0, v0), (u0, v1), -1.0, 0.0);

        vi
    })
}

/// Decodes a stitched Web Mercator Terrarium RGBA buffer and reprojects it into an
/// Equirectangular 3D mesh patch with smooth boundary feathering and central-difference normals.
#[no_mangle]
pub extern "C" fn build_detail_patch(
    rgba_ptr: *const u8,
    img_w: usize,
    img_h: usize,
    z: u32,
    tx0: u32,
    ty0: u32,
    tiles_x: u32,
    tiles_y: u32,
    u_min: f32,
    u_max: f32,
    v_min: f32,
    v_max: f32,
    mesh_x: usize,
    mesh_z: usize,
    plane_w: f32,
    plane_d: f32,
    height_scale: f32,
    out_pos_ptr: *mut f32,
    out_norm_ptr: *mut f32,
    out_uv_ptr: *mut f32,
    out_elev_ptr: *mut f32,
) -> usize {
    let cols = mesh_x + 1;
    let rows = mesh_z + 1;
    let vcount = cols * rows;

    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, img_w * img_h * 4) };
    let out_pos = unsafe { std::slice::from_raw_parts_mut(out_pos_ptr, vcount * 3) };
    let out_norm = unsafe { std::slice::from_raw_parts_mut(out_norm_ptr, vcount * 3) };
    let out_uv = unsafe { std::slice::from_raw_parts_mut(out_uv_ptr, vcount * 2) };
    let out_elev = unsafe { std::slice::from_raw_parts_mut(out_elev_ptr, vcount) };

    let n_tiles = (1u32 << z) as f64;
    let tx0_f = tx0 as f64;
    let ty0_f = ty0 as f64;
    let tw_f = tiles_x as f64;
    let th_f = tiles_y as f64;

    let sample_merc_rgba = |px: f64, py: f64| -> f32 {
        let fx = px.clamp(0.0, (img_w - 1) as f64);
        let fy = py.clamp(0.0, (img_h - 1) as f64);
        let x0 = fx.floor() as usize;
        let y0 = fy.floor() as usize;
        let x1 = (x0 + 1).min(img_w - 1);
        let y1 = (y0 + 1).min(img_h - 1);
        let tx = (fx - x0 as f64) as f32;
        let ty = (fy - y0 as f64) as f32;

        let dec = |x: usize, y: usize| -> f32 {
            let idx = (y * img_w + x) * 4;
            decode_terrarium_rgb(rgba[idx], rgba[idx + 1], rgba[idx + 2])
        };
        let a = dec(x0, y0) + (dec(x1, y0) - dec(x0, y0)) * tx;
        let b = dec(x0, y1) + (dec(x1, y1) - dec(x0, y1)) * tx;
        a + (b - a) * ty
    };

    with_dem(|dem_opt| {
        for rz in 0..rows {
            let tz = (rz as f32) / (mesh_z as f32);
            let v = v_min + (v_max - v_min) * tz;
            let lat_deg = (90.0 - 180.0 * v as f64).clamp(-85.05, 85.05);
            let lat_rad = lat_deg.to_radians();
            let merc_y =
                (1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / std::f64::consts::PI) * 0.5;
            let tile_y_f = merc_y * n_tiles;
            let py = ((tile_y_f - ty0_f) / th_f) * (img_h as f64) - 0.5;

            let edge_z = (tz.min(1.0 - tz) / 0.08).clamp(0.0, 1.0);
            let smooth_z = edge_z * edge_z * (3.0 - 2.0 * edge_z);

            for rx in 0..cols {
                let tx = (rx as f32) / (mesh_x as f32);
                let u = u_min + (u_max - u_min) * tx;
                let tile_x_f = (u as f64) * n_tiles;
                let px = ((tile_x_f - tx0_f) / tw_f) * (img_w as f64) - 0.5;

                let edge_x = (tx.min(1.0 - tx) / 0.08).clamp(0.0, 1.0);
                let smooth_x = edge_x * edge_x * (3.0 - 2.0 * edge_x);
                let blend = smooth_x * smooth_z;

                let hi_m = sample_merc_rgba(px, py).clamp(-10994.0, 8849.0);
                let base_m = dem_opt.map(|d| sample_uv_inner(d, u, v)).unwrap_or(hi_m);
                let m = base_m + (hi_m - base_m) * blend;

                let idx = rz * cols + rx;
                let x = (u - 0.5) * plane_w;
                let z_pos = (v - 0.5) * plane_d;
                let lift = 0.015 * blend;
                let y = m * height_scale + lift;

                out_pos[idx * 3] = x;
                out_pos[idx * 3 + 1] = y;
                out_pos[idx * 3 + 2] = z_pos;
                out_uv[idx * 2] = ((tile_x_f - tx0_f) / tw_f) as f32;
                out_uv[idx * 2 + 1] = 1.0 - ((tile_y_f - ty0_f) / th_f) as f32;
                out_elev[idx] = m;
            }
        }
    });

    for rz in 0..rows {
        let rm = rz.saturating_sub(1);
        let rp = (rz + 1).min(rows - 1);
        for rx in 0..cols {
            let cm = rx.saturating_sub(1);
            let cp = (rx + 1).min(cols - 1);

            let il = (rz * cols + cm) * 3;
            let ir = (rz * cols + cp) * 3;
            let iu = (rm * cols + rx) * 3;
            let id = (rp * cols + rx) * 3;

            let dx_x = out_pos[ir] - out_pos[il];
            let dx_y = out_pos[ir + 1] - out_pos[il + 1];
            let dx_z = out_pos[ir + 2] - out_pos[il + 2];

            let dz_x = out_pos[id] - out_pos[iu];
            let dz_y = out_pos[id + 1] - out_pos[iu + 1];
            let dz_z = out_pos[id + 2] - out_pos[iu + 2];

            let mut nx = dz_y * dx_z - dz_z * dx_y;
            let mut ny = dz_z * dx_x - dz_x * dx_z;
            let mut nz = dz_x * dx_y - dz_y * dx_x;
            let len = (nx * nx + ny * ny + nz * nz).sqrt().max(1e-6);
            nx /= len;
            ny /= len;
            nz /= len;

            let i3 = (rz * cols + rx) * 3;
            out_norm[i3] = nx;
            out_norm[i3 + 1] = ny;
            out_norm[i3 + 2] = nz;
        }
    }

    vcount
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_terrarium(elev_m: f32) -> [u8; 4] {
        let v = (elev_m + 32768.0).clamp(0.0, 65535.99);
        let r = (v / 256.0).floor() as u8;
        let rem = v - (r as f32) * 256.0;
        let g = rem.floor() as u8;
        let b = ((rem - g as f32) * 256.0).floor() as u8;
        [r, g, b, 255]
    }

    fn encode_mapbox(elev_m: f32) -> [u8; 4] {
        let v = ((elev_m + 10000.0) * 10.0).round() as u32;
        [
            ((v >> 16) & 255) as u8,
            ((v >> 8) & 255) as u8,
            (v & 255) as u8,
            255,
        ]
    }

    #[test]
    fn test_terrarium_and_mapbox_decoders() {
        let ev = encode_terrarium(8848.86);
        assert!((decode_terrarium_rgb(ev[0], ev[1], ev[2]) - 8848.86).abs() < 0.02);

        let cd = encode_terrarium(-10984.0);
        assert!((decode_terrarium_rgb(cd[0], cd[1], cd[2]) - (-10984.0)).abs() < 0.02);

        let mb = encode_mapbox(4207.3);
        assert!((decode_mapbox_rgb(mb[0], mb[1], mb[2]) - 4207.3).abs() < 0.11);
    }

    #[test]
    fn test_dem_sampling_skirts_water_walls_and_envelope() {
        // 8x4 synthetic grid: west half = -5000m ocean, east half = +4000m mountain
        let w = 8usize;
        let h = 4usize;
        let mut rgba = Vec::with_capacity(w * h * 4);
        for _y in 0..h {
            for x in 0..w {
                let m = if x < 4 { -5000.0 } else { 4000.0 };
                rgba.extend_from_slice(&encode_terrarium(m));
            }
        }
        init_dem(w, h, rgba.as_ptr());
        assert!((get_dem_min() - (-5000.0)).abs() < 0.5);
        assert!((get_dem_max() - 4000.0).abs() < 0.5);

        // Bilinear sampling & longitude wrap
        assert!((sample_elevation_uv(0.15, 0.5) - (-5000.0)).abs() < 1.0);
        assert!((sample_elevation_uv(0.85, 0.5) - 4000.0).abs() < 1.0);
        assert!((sample_elevation_uv(1.15, 0.5) - (-5000.0)).abs() < 1.0);

        // Band envelope
        let mut max_e = [0.0f32; 8];
        let mut min_e = [0.0f32; 8];
        let mut stats = [0.0f32; 4];
        extract_band_envelope(0.0, 1.0, 0.0, 1.0, 8, max_e.as_mut_ptr(), min_e.as_mut_ptr(), stats.as_mut_ptr());
        assert!((stats[0] - (-5000.0)).abs() < 1.0);
        assert!((stats[1] - 4000.0).abs() < 1.0);

        // Crust skirts: exact vertex count = (2*segs_x + 2*segs_z + 1)*6
        let segs_x = 4usize;
        let segs_z = 2usize;
        let max_v = (2 * segs_x + 2 * segs_z + 1) * 6;
        let mut pos = vec![0.0f32; max_v * 3];
        let mut norm = vec![0.0f32; max_v * 3];
        let mut elev = vec![0.0f32; max_v];
        let written = build_crust_skirts(
            0.0, 1.0, 0.0, 1.0, segs_x, segs_z, 0.001, -12000.0, 360.0, 180.0,
            pos.as_mut_ptr(), norm.as_mut_ptr(), elev.as_mut_ptr(),
        );
        assert_eq!(written, max_v);

        // Full slab contains ocean -> emits positive water wall vertices
        let wmax_v = (2 * segs_x + 2 * segs_z) * 6;
        let mut wpos = vec![0.0f32; wmax_v * 3];
        let mut wnorm = vec![0.0f32; wmax_v * 3];
        let mut wdepth = vec![0.0f32; wmax_v];
        let w_written = build_water_walls(
            0.0, 1.0, 0.0, 1.0, segs_x, segs_z, 0.001, 0.0, 360.0, 180.0,
            wpos.as_mut_ptr(), wnorm.as_mut_ptr(), wdepth.as_mut_ptr(),
        );
        assert!(w_written > 0 && w_written <= wmax_v);

        // Pure dry-land crop [0.6..0.9] emits zero water wall vertices
        let w_dry = build_water_walls(
            0.6, 0.9, 0.0, 1.0, segs_x, segs_z, 0.001, 0.0, 360.0, 180.0,
            wpos.as_mut_ptr(), wnorm.as_mut_ptr(), wdepth.as_mut_ptr(),
        );
        assert_eq!(w_dry, 0);
    }
}
