//! Fast, zero-GC skin vertex weight cleaning, top-4 renormalization, and Laplacian smoothing.

/// Cleans and normalizes 4-influence skin weights in-place for `n_verts` vertices.
/// - Drops OOB bone indices (`>= max_bone_idx`), non-finite/negative weights, and weights `< min_threshold`.
/// - Merges duplicate bone indices on the same vertex.
/// - Sorts descending and renormalizes sum to `1.0` (in `f64`).
/// Returns the number of vertices whose weights or indices were modified.
pub fn weight_normalize_clean(
    indices: &mut [u16],
    weights: &mut [f32],
    n_verts: usize,
    max_bone_idx: u16,
    min_threshold: f32,
) -> usize {
    let needed = match n_verts.checked_mul(4) {
        Some(v) => v,
        None => return 0,
    };
    if indices.len() < needed || weights.len() < needed || max_bone_idx == 0 {
        return 0;
    }
    let thresh = if min_threshold.is_finite() && min_threshold > 0.0 {
        f64::from(min_threshold)
    } else {
        0.0
    };

    let mut modified = 0usize;
    for v in 0..n_verts {
        let base = v * 4;
        let orig_i = [
            indices[base],
            indices[base + 1],
            indices[base + 2],
            indices[base + 3],
        ];
        let orig_w = [
            weights[base],
            weights[base + 1],
            weights[base + 2],
            weights[base + 3],
        ];

        // Deduplicate bone indices and accumulate valid weights
        let mut merged_i = [0u16; 4];
        let mut merged_w = [0.0f64; 4];
        let mut count = 0usize;

        for k in 0..4 {
            let bi = orig_i[k];
            let wf = f64::from(orig_w[k]);
            if bi >= max_bone_idx || !wf.is_finite() || wf <= 0.0 || wf < thresh {
                continue;
            }
            let mut found = false;
            for j in 0..count {
                if merged_i[j] == bi {
                    merged_w[j] += wf;
                    found = true;
                    break;
                }
            }
            if !found && count < 4 {
                merged_i[count] = bi;
                merged_w[count] = wf;
                count += 1;
            }
        }

        // Insertion sort descending by weight (tie-break by bone index ascending for determinism)
        for a in 1..count {
            let ki = merged_i[a];
            let kw = merged_w[a];
            let mut b = a;
            while b > 0 && (merged_w[b - 1] < kw || (merged_w[b - 1] == kw && merged_i[b - 1] > ki))
            {
                merged_i[b] = merged_i[b - 1];
                merged_w[b] = merged_w[b - 1];
                b -= 1;
            }
            merged_i[b] = ki;
            merged_w[b] = kw;
        }

        let mut sum = 0.0f64;
        for j in 0..count {
            sum += merged_w[j];
        }

        let mut out_i = [0u16; 4];
        let mut out_w = [0.0f32; 4];
        if sum > 1e-12 {
            let inv = 1.0 / sum;
            for j in 0..count {
                out_i[j] = merged_i[j];
                out_w[j] = (merged_w[j] * inv) as f32;
            }
        } else {
            // Preserve first in-range bone at weight 1.0 if vertex had only sub-threshold weights,
            // otherwise default to bone 0 = 1.0 so SkinnedMesh never collapses to origin.
            let fallback_bone = orig_i
                .iter()
                .copied()
                .find(|&b| b < max_bone_idx)
                .unwrap_or(0);
            out_i[0] = fallback_bone;
            out_w[0] = 1.0;
        }

        let mut changed = false;
        for k in 0..4 {
            if out_i[k] != orig_i[k] || (out_w[k] - orig_w[k]).abs() > 1e-7 || !orig_w[k].is_finite()
            {
                changed = true;
            }
            indices[base + k] = out_i[k];
            weights[base + k] = out_w[k];
        }
        if changed {
            modified += 1;
        }
    }
    modified
}

/// Multi-iteration Laplacian smoothing of top-4 skin weights using CSR vertex adjacency.
/// `adj_offsets` has length `n_verts + 1`; neighbors of vertex `v` live in
/// `adj_neighbors[adj_offsets[v]..adj_offsets[v + 1]]`.
/// Optional `mask` (length `n_verts`): `0` = locked vertex, non-zero = smoothable.
/// Returns number of vertices updated.
#[allow(clippy::too_many_arguments)]
pub fn weight_smooth_laplacian(
    indices: &mut [u16],
    weights: &mut [f32],
    n_verts: usize,
    adj_offsets: &[u32],
    adj_neighbors: &[u32],
    max_bone_idx: u16,
    iterations: u32,
    factor: f32,
    mask: Option<&[u8]>,
) -> usize {
    let needed = match n_verts.checked_mul(4) {
        Some(v) => v,
        None => return 0,
    };
    if n_verts == 0
        || iterations == 0
        || max_bone_idx == 0
        || indices.len() < needed
        || weights.len() < needed
        || adj_offsets.len() < n_verts + 1
        || !factor.is_finite()
        || factor <= 0.0
    {
        return 0;
    }
    let alpha = f64::from(factor.clamp(0.0, 1.0));
    let keep = 1.0 - alpha;

    let mut cur_i = indices[..needed].to_vec();
    let mut cur_w = weights[..needed].to_vec();
    let mut nxt_i = vec![0u16; needed];
    let mut nxt_w = vec![0.0f32; needed];
    let mut acc: Vec<(u16, f64)> = Vec::with_capacity(32);

    let add_influence = |acc: &mut Vec<(u16, f64)>, bi: u16, w: f64| {
        if bi >= max_bone_idx || !w.is_finite() || w <= 0.0 {
            return;
        }
        for pair in acc.iter_mut() {
            if pair.0 == bi {
                pair.1 += w;
                return;
            }
        }
        acc.push((bi, w));
    };

    for _ in 0..iterations {
        for v in 0..n_verts {
            let base = v * 4;
            if let Some(m) = mask {
                if v < m.len() && m[v] == 0 {
                    nxt_i[base..base + 4].copy_from_slice(&cur_i[base..base + 4]);
                    nxt_w[base..base + 4].copy_from_slice(&cur_w[base..base + 4]);
                    continue;
                }
            }
            let start = adj_offsets[v] as usize;
            let end = adj_offsets[v + 1] as usize;
            if end <= start || end > adj_neighbors.len() {
                nxt_i[base..base + 4].copy_from_slice(&cur_i[base..base + 4]);
                nxt_w[base..base + 4].copy_from_slice(&cur_w[base..base + 4]);
                continue;
            }

            acc.clear();
            for k in 0..4 {
                add_influence(&mut acc, cur_i[base + k], f64::from(cur_w[base + k]) * keep);
            }
            let mut valid_neighbors = 0usize;
            for &nb_u32 in &adj_neighbors[start..end] {
                let nb = nb_u32 as usize;
                if nb < n_verts {
                    valid_neighbors += 1;
                }
            }
            if valid_neighbors > 0 {
                let nb_scale = alpha / (valid_neighbors as f64);
                for &nb_u32 in &adj_neighbors[start..end] {
                    let nb = nb_u32 as usize;
                    if nb >= n_verts {
                        continue;
                    }
                    let nb_base = nb * 4;
                    for k in 0..4 {
                        add_influence(
                            &mut acc,
                            cur_i[nb_base + k],
                            f64::from(cur_w[nb_base + k]) * nb_scale,
                        );
                    }
                }
            }

            // Sort descending by weight, deterministic bone-index tie-breaker
            acc.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.0.cmp(&b.0))
            });
            let take = acc.len().min(4);
            let mut sum = 0.0f64;
            for j in 0..take {
                sum += acc[j].1;
            }
            if sum > 1e-12 {
                let inv = 1.0 / sum;
                for j in 0..4 {
                    if j < take {
                        nxt_i[base + j] = acc[j].0;
                        nxt_w[base + j] = (acc[j].1 * inv) as f32;
                    } else {
                        nxt_i[base + j] = 0;
                        nxt_w[base + j] = 0.0;
                    }
                }
            } else {
                nxt_i[base..base + 4].copy_from_slice(&cur_i[base..base + 4]);
                nxt_w[base..base + 4].copy_from_slice(&cur_w[base..base + 4]);
            }
        }
        std::mem::swap(&mut cur_i, &mut nxt_i);
        std::mem::swap(&mut cur_w, &mut nxt_w);
    }

    let mut modified = 0usize;
    for v in 0..n_verts {
        let base = v * 4;
        let mut changed = false;
        for k in 0..4 {
            if cur_i[base + k] != indices[base + k]
                || !weights[base + k].is_finite()
                || (cur_w[base + k] - weights[base + k]).abs() > 1e-7
            {
                changed = true;
            }
            indices[base + k] = cur_i[base + k];
            weights[base + k] = cur_w[base + k];
        }
        if changed {
            modified += 1;
        }
    }
    modified
}
