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

/// Folds arbitrary unwrapped `(u, v)` coordinates across both the antimeridian
/// (periodic East-West wrap) and the poles (pure mirror triangle-wave reflection in v)
/// for watertight C0 height and texture continuation on a flat infinite plane.
#[inline]
pub(crate) fn fold_uv(u: f32, v: f32) -> (f32, f32) {
    let p = v - 2.0 * (v * 0.5).floor();
    let fv = if p <= 1.0 { p } else { 2.0 - p };
    (u.rem_euclid(1.0), fv.clamp(0.0, 1.0))
}

#[inline]
fn sample_uv_inner(dem: &DemState, u: f32, v: f32) -> f32 {
    let w = dem.width as f32;
    let h = dem.height as f32;
    let (uu, vv) = fold_uv(u, v);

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

/// Generates solid geological cross-section cutaway walls with optional East/West
/// end caps and bottom lithosphere plate (omit EW caps for infinite E-W ribbon mode).
#[no_mangle]
pub extern "C" fn build_crust_skirts_ex(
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
    emit_ew_walls: u32,
    emit_bottom: u32,
    out_pos_ptr: *mut f32,
    out_norm_ptr: *mut f32,
    out_elev_ptr: *mut f32,
) -> usize {
    let ew_count = if emit_ew_walls != 0 { 2 * segs_z } else { 0 };
    let bot_count = if emit_bottom != 0 { 1 } else { 0 };
    let max_verts = (2 * segs_x + ew_count + bot_count) * 6;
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
        if emit_ew_walls != 0 {
            emit_wall(segs_z, (u1, v1), (u1, v0), 1.0, 0.0);
            emit_wall(segs_z, (u0, v0), (u0, v1), -1.0, 0.0);
        }

        if emit_bottom != 0 {
            let (x0, z0) = uv_to_xz(u0, v0);
            let (x1, z1) = uv_to_xz(u1, v1);
            push_vert(pos, norm, elev_attr, &mut vi, x0, base_y, z0, 0.0, -1.0, 0.0, base_elev_m);
            push_vert(pos, norm, elev_attr, &mut vi, x1, base_y, z0, 0.0, -1.0, 0.0, base_elev_m);
            push_vert(pos, norm, elev_attr, &mut vi, x1, base_y, z1, 0.0, -1.0, 0.0, base_elev_m);

            push_vert(pos, norm, elev_attr, &mut vi, x0, base_y, z0, 0.0, -1.0, 0.0, base_elev_m);
            push_vert(pos, norm, elev_attr, &mut vi, x1, base_y, z1, 0.0, -1.0, 0.0, base_elev_m);
            push_vert(pos, norm, elev_attr, &mut vi, x0, base_y, z1, 0.0, -1.0, 0.0, base_elev_m);
        }

        vi
    })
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
    build_crust_skirts_ex(
        u0,
        u1,
        v0,
        v1,
        segs_x,
        segs_z,
        height_scale,
        base_elev_m,
        plane_w,
        plane_d,
        1,
        1,
        out_pos_ptr,
        out_norm_ptr,
        out_elev_ptr,
    )
}

/// Generates vertical translucent ocean "aquarium glass" side-walls with optional
/// East/West end caps (omit EW caps for infinite E-W ribbon cutaway mode).
#[no_mangle]
pub extern "C" fn build_water_walls_ex(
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
    emit_ew_walls: u32,
    out_pos_ptr: *mut f32,
    out_norm_ptr: *mut f32,
    out_depth_ptr: *mut f32,
) -> usize {
    let ew_count = if emit_ew_walls != 0 { 2 * segs_z } else { 0 };
    let max_verts = (2 * segs_x + ew_count) * 6;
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
        if emit_ew_walls != 0 {
            emit_water_wall(segs_z, (u1, v1), (u1, v0), 1.0, 0.0);
            emit_water_wall(segs_z, (u0, v0), (u0, v1), -1.0, 0.0);
        }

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
    build_water_walls_ex(
        u0,
        u1,
        v0,
        v1,
        segs_x,
        segs_z,
        height_scale,
        sea_level_m,
        plane_w,
        plane_d,
        1,
        out_pos_ptr,
        out_norm_ptr,
        out_depth_ptr,
    )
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

/// Decodes a single 24-bit Terrarium RGBA tile (tile_px x tile_px) into float32 meters,
/// clamped to Earth's physical elevation bounds `[-10994, 8849]`.
#[no_mangle]
pub extern "C" fn decode_terrarium_tile(
    rgba_ptr: *const u8,
    tile_px: usize,
    out_elev_ptr: *mut f32,
) {
    let count = tile_px * tile_px;
    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, count * 4) };
    let out = unsafe { std::slice::from_raw_parts_mut(out_elev_ptr, count) };
    for i in 0..count {
        let base = i * 4;
        out[i] = decode_terrarium_rgb(rgba[base], rgba[base + 1], rgba[base + 2])
            .clamp(-10994.0, 8849.0);
    }
}

/// Builds a height-scale-independent per-tile mesh with 4-edge micro-skirt lip vertices
/// from a decoded float32 meter tile grid (`tile_px x tile_px`).
/// Vertex count written = `(mesh_res + 1)^2 + 4 * (mesh_res + 1)`.
/// Stores canonical `aGeoUv`, Mercator `patchUv`, `aElevM` (meters), world gradient
/// `aGradXZ` (`dh/dx_world, dh/dz_world` in meters per world unit), and `aSkirt` (`0.0` or `1.0`).
#[no_mangle]
pub extern "C" fn build_tile_mesh_from_elev(
    elev_ptr: *const f32,
    tile_px: usize,
    z: u32,
    tx: u32,
    ty: u32,
    mesh_res: usize,
    plane_w: f32,
    plane_d: f32,
    out_geo_uv_ptr: *mut f32,
    out_patch_uv_ptr: *mut f32,
    out_elev_ptr: *mut f32,
    out_grad_ptr: *mut f32,
    out_skirt_ptr: *mut f32,
) -> usize {
    let cols = mesh_res + 1;
    let rows = mesh_res + 1;
    let surface_verts = cols * rows;
    let total_verts = surface_verts + 4 * cols;

    let elev = unsafe { std::slice::from_raw_parts(elev_ptr, tile_px * tile_px) };
    let out_geo_uv = unsafe { std::slice::from_raw_parts_mut(out_geo_uv_ptr, total_verts * 2) };
    let out_patch_uv = unsafe { std::slice::from_raw_parts_mut(out_patch_uv_ptr, total_verts * 2) };
    let out_elev = unsafe { std::slice::from_raw_parts_mut(out_elev_ptr, total_verts) };
    let out_grad = unsafe { std::slice::from_raw_parts_mut(out_grad_ptr, total_verts * 2) };
    let out_skirt = unsafe { std::slice::from_raw_parts_mut(out_skirt_ptr, total_verts) };

    let n_tiles = (1u32 << z) as f64;
    let tx_f = tx as f64;
    let ty_f = ty as f64;
    let max_merc_lat = (std::f64::consts::PI.sinh().atan()).to_degrees();

    let merc_y_to_lat = |my: f64| -> f64 {
        let n = std::f64::consts::PI * (1.0 - 2.0 * my);
        n.sinh().atan().to_degrees()
    };

    let lat_north = merc_y_to_lat(ty_f / n_tiles).clamp(-max_merc_lat, max_merc_lat);
    let lat_south = merc_y_to_lat((ty_f + 1.0) / n_tiles).clamp(-max_merc_lat, max_merc_lat);
    let v_north = (90.0 - lat_north) / 180.0;
    let v_south = (90.0 - lat_south) / 180.0;

    let sample_tile = |px: f64, py: f64| -> f32 {
        let fx = px.clamp(0.0, (tile_px - 1) as f64);
        let fy = py.clamp(0.0, (tile_px - 1) as f64);
        let x0 = fx.floor() as usize;
        let y0 = fy.floor() as usize;
        let x1 = (x0 + 1).min(tile_px - 1);
        let y1 = (y0 + 1).min(tile_px - 1);
        let txf = (fx - x0 as f64) as f32;
        let tyf = (fy - y0 as f64) as f32;

        let c00 = elev[y0 * tile_px + x0];
        let c10 = elev[y0 * tile_px + x1];
        let c01 = elev[y1 * tile_px + x0];
        let c11 = elev[y1 * tile_px + x1];
        let a = c00 + (c10 - c00) * txf;
        let b = c01 + (c11 - c01) * txf;
        (a + (b - a) * tyf).clamp(-10994.0, 8849.0)
    };

    let inv_res = 1.0 / (mesh_res as f64);
    for rz in 0..rows {
        let tz = (rz as f64) * inv_res;
        let v = v_north + (v_south - v_north) * tz;
        let lat_deg = (90.0 - 180.0 * v).clamp(-max_merc_lat + 1e-6, max_merc_lat - 1e-6);
        let lat_rad = lat_deg.to_radians();
        let merc_y =
            (1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / std::f64::consts::PI) * 0.5;
        let merc_frac = (merc_y * n_tiles - ty_f).clamp(0.0, 1.0);
        let py = merc_frac * (tile_px as f64) - 0.5;

        for rx in 0..cols {
            let tx_frac = (rx as f64) * inv_res;
            let u = (tx_f + tx_frac) / n_tiles;
            let px = tx_frac * (tile_px as f64) - 0.5;

            let idx = rz * cols + rx;
            out_geo_uv[idx * 2] = u as f32;
            out_geo_uv[idx * 2 + 1] = v as f32;
            out_patch_uv[idx * 2] = tx_frac as f32;
            out_patch_uv[idx * 2 + 1] = (1.0 - merc_frac) as f32;
            out_elev[idx] = sample_tile(px, py);
            out_skirt[idx] = 0.0;
        }
    }

    // Central-difference world-space gradients (meters per world unit)
    for rz in 0..rows {
        let rm = rz.saturating_sub(1);
        let rp = (rz + 1).min(rows - 1);
        for rx in 0..cols {
            let cm = rx.saturating_sub(1);
            let cp = (rx + 1).min(cols - 1);

            let il = rz * cols + cm;
            let ir = rz * cols + cp;
            let iu = rm * cols + rx;
            let id = rp * cols + rx;

            let dx_world = ((out_geo_uv[ir * 2] - out_geo_uv[il * 2]) * plane_w).max(1e-6);
            let dz_world = ((out_geo_uv[id * 2 + 1] - out_geo_uv[iu * 2 + 1]) * plane_d).max(1e-6);

            let idx = rz * cols + rx;
            out_grad[idx * 2] = (out_elev[ir] - out_elev[il]) / dx_world;
            out_grad[idx * 2 + 1] = (out_elev[id] - out_elev[iu]) / dz_world;
        }
    }

    // Append 4-edge micro-skirt vertices (top, bottom, left, right)
    let mut sv = surface_verts;
    let copy_skirt = |src: usize, dst: usize, g_uv: &mut [f32], p_uv: &mut [f32], el: &mut [f32], gr: &mut [f32], sk: &mut [f32]| {
        g_uv[dst * 2] = g_uv[src * 2];
        g_uv[dst * 2 + 1] = g_uv[src * 2 + 1];
        p_uv[dst * 2] = p_uv[src * 2];
        p_uv[dst * 2 + 1] = p_uv[src * 2 + 1];
        el[dst] = el[src];
        gr[dst * 2] = gr[src * 2];
        gr[dst * 2 + 1] = gr[src * 2 + 1];
        sk[dst] = 1.0;
    };

    // North edge (rz = 0)
    for rx in 0..cols {
        copy_skirt(rx, sv, out_geo_uv, out_patch_uv, out_elev, out_grad, out_skirt);
        sv += 1;
    }
    // South edge (rz = mesh_res)
    for rx in 0..cols {
        copy_skirt(mesh_res * cols + rx, sv, out_geo_uv, out_patch_uv, out_elev, out_grad, out_skirt);
        sv += 1;
    }
    // West edge (rx = 0)
    for rz in 0..rows {
        copy_skirt(rz * cols, sv, out_geo_uv, out_patch_uv, out_elev, out_grad, out_skirt);
        sv += 1;
    }
    // East edge (rx = mesh_res)
    for rz in 0..rows {
        copy_skirt(rz * cols + mesh_res, sv, out_geo_uv, out_patch_uv, out_elev, out_grad, out_skirt);
        sv += 1;
    }

    sv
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
    fn test_fold_uv_spherical_continuation() {
        let (u1, v1) = fold_uv(1.25, 0.4);
        assert!((u1 - 0.25).abs() < 1e-5 && (v1 - 0.4).abs() < 1e-5);

        let (u2, v2) = fold_uv(-0.2, 0.5);
        assert!((u2 - 0.8).abs() < 1e-5 && (v2 - 0.5).abs() < 1e-5);

        // Crossing North Pole (v = -0.15) mirrors to v = 0.15 without shifting u
        let (u3, v3) = fold_uv(0.2, -0.15);
        assert!((u3 - 0.2).abs() < 1e-5 && (v3 - 0.15).abs() < 1e-5);

        // Crossing South Pole (v = 1.15) mirrors to v = 0.85 without shifting u
        let (u4, v4) = fold_uv(0.8, 1.15);
        assert!((u4 - 0.8).abs() < 1e-5 && (v4 - 0.85).abs() < 1e-5);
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

        // Polar mirror sampling across v < 0 preserves longitude
        assert!((sample_elevation_uv(0.15, -0.5) - (-5000.0)).abs() < 1.0);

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

        // Ribbon cutaway without East/West end caps or bottom plate -> exact 2 * segs_x * 6 verts
        let rib_written = build_crust_skirts_ex(
            -1.0, 2.0, 0.0, 1.0, segs_x, segs_z, 0.001, -12000.0, 360.0, 180.0, 0, 0,
            pos.as_mut_ptr(), norm.as_mut_ptr(), elev.as_mut_ptr(),
        );
        assert_eq!(rib_written, 2 * segs_x * 6);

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

    #[test]
    fn test_decode_and_build_tile_mesh() {
        let tile_px = 16usize;
        let mut rgba = Vec::with_capacity(tile_px * tile_px * 4);
        for _y in 0..tile_px {
            for x in 0..tile_px {
                rgba.extend_from_slice(&encode_terrarium(1000.0 + (x as f32) * 100.0));
            }
        }
        let mut elev = vec![0.0f32; tile_px * tile_px];
        decode_terrarium_tile(rgba.as_ptr(), tile_px, elev.as_mut_ptr());
        assert!((elev[0] - 1000.0).abs() < 0.1);
        assert!((elev[15] - 2500.0).abs() < 0.1);

        let mesh_res = 8usize;
        let expected_verts = (mesh_res + 1) * (mesh_res + 1) + 4 * (mesh_res + 1);
        let mut geo_uv = vec![0.0f32; expected_verts * 2];
        let mut patch_uv = vec![0.0f32; expected_verts * 2];
        let mut out_elev = vec![0.0f32; expected_verts];
        let mut grads = vec![0.0f32; expected_verts * 2];
        let mut skirts = vec![0.0f32; expected_verts];

        let written = build_tile_mesh_from_elev(
            elev.as_ptr(),
            tile_px,
            5,
            24,
            13,
            mesh_res,
            360.0,
            180.0,
            geo_uv.as_mut_ptr(),
            patch_uv.as_mut_ptr(),
            out_elev.as_mut_ptr(),
            grads.as_mut_ptr(),
            skirts.as_mut_ptr(),
        );
        assert_eq!(written, expected_verts);
        assert_eq!(skirts[0], 0.0);
        assert_eq!(skirts[expected_verts - 1], 1.0);
        // Gradient along +X should be strictly positive because elevation rises with x
        assert!(grads[2 * (mesh_res / 2)] > 0.0);
    }
}
