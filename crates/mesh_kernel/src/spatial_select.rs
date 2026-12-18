use std::slice;

use crate::get_buffers_mut;

/// High-speed zero-allocation spatial/normal triangle face selection kernel.
///
/// `mode`:
/// - `0` (box): `params = [minX, minY, minZ, maxX, maxY, maxZ]`
/// - `1` (sphere): `params = [cx, cy, cz, radius]`
/// - `2` (normal): `params = [nx, ny, nz, cosLimit, handedness]`
///
/// Matching triangle indices are written into `BUFFERS.map` (read via
/// `mesh_kernel_get_out_map_ptr` / `mesh_kernel_get_out_map_len`).
/// Returns `1` on success, `0` on invalid arguments.
#[no_mangle]
pub extern "C" fn mesh_kernel_select_faces_spatial(
    pos_ptr: *const f32,
    pos_len: usize,
    idx_ptr: *const u32,
    idx_len: usize,
    mode: u32,
    params_ptr: *const f32,
    params_len: usize,
) -> u32 {
    if pos_ptr.is_null() || params_ptr.is_null() || pos_len < 9 || params_len < 4 {
        return 0;
    }

    let positions = unsafe { slice::from_raw_parts(pos_ptr, pos_len) };
    let params = unsafe { slice::from_raw_parts(params_ptr, params_len) };
    let v_count = pos_len / 3;

    let indices = if !idx_ptr.is_null() && idx_len >= 3 {
        Some(unsafe { slice::from_raw_parts(idx_ptr, idx_len) })
    } else {
        None
    };

    let tri_count = match indices {
        Some(idx) => idx.len() / 3,
        None => v_count / 3,
    };
    if tri_count == 0 {
        get_buffers_mut().map.clear();
        return 1;
    }

    let bufs = get_buffers_mut();
    bufs.map.clear();

    match mode {
        0 => {
            // Box centroid test
            if params_len < 6 {
                return 0;
            }
            let min_x = params[0] as f64;
            let min_y = params[1] as f64;
            let min_z = params[2] as f64;
            let max_x = params[3] as f64;
            let max_y = params[4] as f64;
            let max_z = params[5] as f64;
            if ![min_x, min_y, min_z, max_x, max_y, max_z].iter().all(|v| v.is_finite())
                || min_x > max_x
                || min_y > max_y
                || min_z > max_z
            {
                return 0;
            }

            for t in 0..tri_count {
                let (i0, i1, i2) = match indices {
                    Some(idx) => (idx[t * 3] as usize, idx[t * 3 + 1] as usize, idx[t * 3 + 2] as usize),
                    None => (t * 3, t * 3 + 1, t * 3 + 2),
                };
                if i0 >= v_count || i1 >= v_count || i2 >= v_count {
                    return 0;
                }
                let cx = (positions[i0 * 3] as f64 + positions[i1 * 3] as f64 + positions[i2 * 3] as f64) * (1.0 / 3.0);
                let cy = (positions[i0 * 3 + 1] as f64 + positions[i1 * 3 + 1] as f64 + positions[i2 * 3 + 1] as f64) * (1.0 / 3.0);
                let cz = (positions[i0 * 3 + 2] as f64 + positions[i1 * 3 + 2] as f64 + positions[i2 * 3 + 2] as f64) * (1.0 / 3.0);
                if cx >= min_x && cx <= max_x && cy >= min_y && cy <= max_y && cz >= min_z && cz <= max_z {
                    bufs.map.push(t as u32);
                }
            }
            1
        }
        1 => {
            // Sphere centroid test
            let sx = params[0] as f64;
            let sy = params[1] as f64;
            let sz = params[2] as f64;
            let r = params[3] as f64;
            if ![sx, sy, sz, r].iter().all(|v| v.is_finite()) || r < 0.0 {
                return 0;
            }
            let r_sq = r * r;

            for t in 0..tri_count {
                let (i0, i1, i2) = match indices {
                    Some(idx) => (idx[t * 3] as usize, idx[t * 3 + 1] as usize, idx[t * 3 + 2] as usize),
                    None => (t * 3, t * 3 + 1, t * 3 + 2),
                };
                if i0 >= v_count || i1 >= v_count || i2 >= v_count {
                    return 0;
                }
                let cx = (positions[i0 * 3] as f64 + positions[i1 * 3] as f64 + positions[i2 * 3] as f64) * (1.0 / 3.0) - sx;
                let cy = (positions[i0 * 3 + 1] as f64 + positions[i1 * 3 + 1] as f64 + positions[i2 * 3 + 1] as f64) * (1.0 / 3.0) - sy;
                let cz = (positions[i0 * 3 + 2] as f64 + positions[i1 * 3 + 2] as f64 + positions[i2 * 3 + 2] as f64) * (1.0 / 3.0) - sz;
                if cx * cx + cy * cy + cz * cz <= r_sq + 1e-12 {
                    bufs.map.push(t as u32);
                }
            }
            1
        }
        2 => {
            // Normal direction + angle limit test
            if params_len < 5 {
                return 0;
            }
            let dx = params[0] as f64;
            let dy = params[1] as f64;
            let dz = params[2] as f64;
            let cos_raw = params[3] as f64;
            let hand_raw = params[4] as f64;
            if ![dx, dy, dz, cos_raw, hand_raw].iter().all(|v| v.is_finite()) {
                return 0;
            }
            let d_len = (dx * dx + dy * dy + dz * dz).sqrt();
            if !d_len.is_finite() || d_len <= 1e-12 {
                return 0;
            }
            let ux = dx / d_len;
            let uy = dy / d_len;
            let uz = dz / d_len;
            let cos_limit = cos_raw - 1e-12;
            let handedness = if hand_raw < 0.0 { -1.0_f64 } else { 1.0_f64 };

            for t in 0..tri_count {
                let (i0, i1, i2) = match indices {
                    Some(idx) => (idx[t * 3] as usize, idx[t * 3 + 1] as usize, idx[t * 3 + 2] as usize),
                    None => (t * 3, t * 3 + 1, t * 3 + 2),
                };
                if i0 >= v_count || i1 >= v_count || i2 >= v_count {
                    return 0;
                }
                let p0x = positions[i0 * 3] as f64;
                let p0y = positions[i0 * 3 + 1] as f64;
                let p0z = positions[i0 * 3 + 2] as f64;
                let e1x = positions[i1 * 3] as f64 - p0x;
                let e1y = positions[i1 * 3 + 1] as f64 - p0y;
                let e1z = positions[i1 * 3 + 2] as f64 - p0z;
                let e2x = positions[i2 * 3] as f64 - p0x;
                let e2y = positions[i2 * 3 + 1] as f64 - p0y;
                let e2z = positions[i2 * 3 + 2] as f64 - p0z;

                let nx = (e1y * e2z - e1z * e2y) * handedness;
                let ny = (e1z * e2x - e1x * e2z) * handedness;
                let nz = (e1x * e2y - e1y * e2x) * handedness;
                let n_len_sq = nx * nx + ny * ny + nz * nz;
                if n_len_sq <= 1e-24 {
                    continue;
                }
                let inv_len = 1.0 / n_len_sq.sqrt();
                let dot = (nx * ux + ny * uy + nz * uz) * inv_len;
                if dot >= cos_limit {
                    bufs.map.push(t as u32);
                }
            }
            1
        }
        _ => 0,
    }
}
