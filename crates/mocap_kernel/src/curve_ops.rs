//! High-speed F-Curve batch evaluation (Bezier/Hermite/Linear/Step) & RDP keyframe decimation.

pub const INTERP_LINEAR: u8 = 0;
pub const INTERP_STEP: u8 = 1;
pub const INTERP_SMOOTH: u8 = 2;
pub const INTERP_BEZIER: u8 = 3;
pub const INTERP_EASE_IN: u8 = 4;
pub const INTERP_EASE_OUT: u8 = 5;
pub const INTERP_EASE_IN_OUT: u8 = 6;

pub const EXTRAP_CONSTANT: u32 = 0;
pub const EXTRAP_LINEAR: u32 = 1;
pub const EXTRAP_CYCLIC: u32 = 2;

#[inline]
fn cubic_bezier_1d(p0: f64, p1: f64, p2: f64, p3: f64, u: f64) -> f64 {
    let inv = 1.0 - u;
    let inv2 = inv * inv;
    let u2 = u * u;
    inv2 * inv * p0 + 3.0 * inv2 * u * p1 + 3.0 * inv * u2 * p2 + u2 * u * p3
}

#[inline]
fn cubic_bezier_deriv(p0: f64, p1: f64, p2: f64, p3: f64, u: f64) -> f64 {
    let inv = 1.0 - u;
    3.0 * inv * inv * (p1 - p0) + 6.0 * inv * u * (p2 - p1) + 3.0 * u * u * (p3 - p2)
}

/// Solves x(u) = target_x for u in [0, 1] using Newton-Raphson with bisection fallback.
fn solve_bezier_u(x0: f64, x1: f64, x2: f64, x3: f64, target_x: f64) -> f64 {
    let span = x3 - x0;
    if span.abs() <= 1e-12 {
        return 0.0;
    }
    let mut lo = 0.0f64;
    let mut hi = 1.0f64;
    let mut u = ((target_x - x0) / span).clamp(0.0, 1.0);
    for _ in 0..10 {
        let fx = cubic_bezier_1d(x0, x1, x2, x3, u) - target_x;
        if fx.abs() < 1e-9 {
            return u;
        }
        if fx < 0.0 {
            lo = u;
        } else {
            hi = u;
        }
        let dfx = cubic_bezier_deriv(x0, x1, x2, x3, u);
        if dfx.abs() > 1e-10 {
            let next = u - fx / dfx;
            if next > lo && next < hi {
                u = next;
                continue;
            }
        }
        u = 0.5 * (lo + hi);
    }
    u
}

fn eval_segment(
    t0: f64,
    v0: f64,
    t1: f64,
    v1: f64,
    mode: u8,
    handles: &[f32],
    k0: usize,
    k1: usize,
    frame: f64,
) -> f64 {
    let dt = t1 - t0;
    if dt <= 1e-12 {
        return v0;
    }
    let s = ((frame - t0) / dt).clamp(0.0, 1.0);
    match mode {
        INTERP_STEP => v0,
        INTERP_SMOOTH => {
            let w = s * s * (3.0 - 2.0 * s);
            v0 + (v1 - v0) * w
        }
        INTERP_EASE_IN => v0 + (v1 - v0) * (s * s),
        INTERP_EASE_OUT => {
            let inv = 1.0 - s;
            v0 + (v1 - v0) * (1.0 - inv * inv)
        }
        INTERP_EASE_IN_OUT => {
            let w = if s < 0.5 {
                4.0 * s * s * s
            } else {
                let p = -2.0 * s + 2.0;
                1.0 - (p * p * p) * 0.5
            };
            v0 + (v1 - v0) * w
        }
        INTERP_BEZIER => {
            let (mut out_dx, mut out_dy) = if handles.len() >= (k0 + 1) * 4 {
                let b = k0 * 4;
                let dx = f64::from(handles[b + 2]);
                let dy = f64::from(handles[b + 3]);
                if dx.is_finite() && dy.is_finite() {
                    (dx.max(0.0), dy)
                } else {
                    (dt / 3.0, 0.0)
                }
            } else {
                (dt / 3.0, 0.0)
            };
            let (mut in_dx, mut in_dy) = if handles.len() >= (k1 + 1) * 4 {
                let b = k1 * 4;
                let dx = f64::from(handles[b]);
                let dy = f64::from(handles[b + 1]);
                if dx.is_finite() && dy.is_finite() {
                    (dx.min(0.0), dy)
                } else {
                    (-dt / 3.0, 0.0)
                }
            } else {
                (-dt / 3.0, 0.0)
            };
            // Blender correct_bezpart: proportional monotonicity scaling when handles overlap segment span
            let sum_dx = out_dx + (-in_dx);
            if dt > 1e-9 && sum_dx > dt {
                let scale = dt / sum_dx;
                out_dx *= scale;
                out_dy *= scale;
                in_dx *= scale;
                in_dy *= scale;
            }
            let x1 = t0 + out_dx;
            let y1 = v0 + out_dy;
            let x2 = t1 + in_dx;
            let y2 = v1 + in_dy;
            let u = solve_bezier_u(t0, x1, x2, t1, frame);
            cubic_bezier_1d(v0, y1, y2, v1, u)
        }
        _ => v0 + (v1 - v0) * s,
    }
}

/// Evaluates an F-Curve at every frame in `query_frames`, writing results into `out_values`.
/// `frames` must be sorted ascending. Returns number of evaluated samples.
pub fn eval_fcurve_batch(
    frames: &[f32],
    values: &[f32],
    interp_modes: &[u8],
    handles: &[f32],
    query_frames: &[f32],
    out_values: &mut [f32],
    extrap_mode: u32,
) -> usize {
    let nk = frames.len().min(values.len());
    let nq = query_frames.len().min(out_values.len());
    if nk == 0 || nq == 0 {
        return 0;
    }
    if nk == 1 {
        let v = if values[0].is_finite() { values[0] } else { 0.0 };
        for o in &mut out_values[..nq] {
            *o = v;
        }
        return nq;
    }

    let first_t = f64::from(frames[0]);
    let last_t = f64::from(frames[nk - 1]);
    let total_span = last_t - first_t;

    for qi in 0..nq {
        let raw_q = f64::from(query_frames[qi]);
        if !raw_q.is_finite() {
            out_values[qi] = 0.0;
            continue;
        }
        let mut q = raw_q;
        if extrap_mode == EXTRAP_CYCLIC && total_span > 1e-12 && (q < first_t || q > last_t) {
            let m = (q - first_t).rem_euclid(total_span);
            q = first_t + m;
        }

        if q <= first_t {
            if extrap_mode == EXTRAP_LINEAR && q < first_t {
                let dt = f64::from(frames[1]) - first_t;
                if dt > 1e-12 {
                    let slope = (f64::from(values[1]) - f64::from(values[0])) / dt;
                    out_values[qi] = (f64::from(values[0]) + slope * (q - first_t)) as f32;
                    continue;
                }
            }
            out_values[qi] = values[0];
            continue;
        }
        if q >= last_t {
            if extrap_mode == EXTRAP_LINEAR && q > last_t {
                let dt = last_t - f64::from(frames[nk - 2]);
                if dt > 1e-12 {
                    let slope = (f64::from(values[nk - 1]) - f64::from(values[nk - 2])) / dt;
                    out_values[qi] = (f64::from(values[nk - 1]) + slope * (q - last_t)) as f32;
                    continue;
                }
            }
            out_values[qi] = values[nk - 1];
            continue;
        }

        // Binary search largest k0 with frames[k0] <= q
        let mut lo = 0usize;
        let mut hi = nk - 1;
        while lo + 1 < hi {
            let mid = (lo + hi) >> 1;
            if f64::from(frames[mid]) <= q {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let mode = if lo < interp_modes.len() {
            interp_modes[lo]
        } else {
            INTERP_LINEAR
        };
        let val = eval_segment(
            f64::from(frames[lo]),
            f64::from(values[lo]),
            f64::from(frames[hi]),
            f64::from(values[hi]),
            mode,
            handles,
            lo,
            hi,
            q,
        );
        out_values[qi] = if val.is_finite() { val as f32 } else { values[lo] };
    }
    nq
}

/// Iterative Ramer-Douglas-Peucker F-Curve keyframe decimation using exact vertical value deviation.
/// Guarantees |v_i - lerp(v_a, v_b, (f_i - f_a)/(f_b - f_a))| <= tolerance for all dropped keys.
/// Writes `1` (keep) or `0` (drop) to `out_keep_mask` and returns the kept key count.
pub fn simplify_fcurve_rdp(
    frames: &[f32],
    values: &[f32],
    tolerance: f32,
    out_keep_mask: &mut [u8],
) -> usize {
    let n = frames.len().min(values.len()).min(out_keep_mask.len());
    if n == 0 {
        return 0;
    }
    for m in &mut out_keep_mask[..n] {
        *m = 0;
    }
    if n <= 2 {
        for m in &mut out_keep_mask[..n] {
            *m = 1;
        }
        return n;
    }
    let tol = if tolerance.is_finite() && tolerance > 0.0 {
        f64::from(tolerance)
    } else {
        0.0
    };
    out_keep_mask[0] = 1;
    out_keep_mask[n - 1] = 1;
    let mut kept = 2usize;

    let mut stack: Vec<(usize, usize)> = Vec::with_capacity(64);
    stack.push((0, n - 1));

    while let Some((a, b)) = stack.pop() {
        if b <= a + 1 {
            continue;
        }
        let fa = f64::from(frames[a]);
        let fb = f64::from(frames[b]);
        let va = f64::from(values[a]);
        let vb = f64::from(values[b]);
        let span = fb - fa;

        let mut max_err = -1.0f64;
        let mut split_idx = a;
        for i in (a + 1)..b {
            let fi = f64::from(frames[i]);
            let vi = f64::from(values[i]);
            if !fi.is_finite() || !vi.is_finite() {
                continue;
            }
            let interp = if span.abs() > 1e-12 {
                let t = ((fi - fa) / span).clamp(0.0, 1.0);
                va + (vb - va) * t
            } else {
                va
            };
            let err = (vi - interp).abs();
            if err > max_err {
                max_err = err;
                split_idx = i;
            }
        }

        if max_err > tol && split_idx > a && split_idx < b {
            out_keep_mask[split_idx] = 1;
            kept += 1;
            stack.push((a, split_idx));
            stack.push((split_idx, b));
        }
    }
    kept
}
