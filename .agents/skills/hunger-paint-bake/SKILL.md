---
name: hunger-paint-bake
description: Use for texture paint layers, masks, height conversion, compositing, AO and normal map baking. For per-vertex color use hunger-sculpt-polypaint.
---

# Texture layers and map baking

External MCP tools include `studio_paint_layers`, `studio_texture_bake`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Identify the destination

Read `paintLayer.status` on the chosen mesh and material slot. Keep the map channel, slot index, selected UV set and intended resolution explicit. List the existing layers. Check seams and overlap in [UV diagnostics](../hunger-surface-pbr/SKILL.md) before painting. Intentional mirrored UVs also mirror dirt and lettering.

## Build a reversible stack

1. Keep the base map. Add a named layer and place a small asymmetric stroke at a known UV. Inspect both the texture and the model for a flipped axis or wrong material slot.
2. Check opacity and layer order on a neutral background. Inspect the isolated stroke and the composite separately. For height conversion, light the surface from opposite sides to distinguish relief from inverted normals.
3. Use sRGB for color sources and linear data for roughness, metalness, AO and normals. Never encode an extra display transform into a scalar mask. Avoid destructive flattening until the result is approved.

## Bake a proof

Query `bake.listModes`. The current set is `ao`, `normal`, `worldNormal`, `position`, `curvature`, `combined`, `thickness` and `cavity`. Choose the space required by the consumer. Test a single low-resolution map with `bake.map` before using `bake.batch`. Inspect empty islands, boundary bleed and gradients at reduced mip levels. Compare a seam at normal incidence and grazing incidence. Reopen the exported texture and confirm its dimensions and slot. A queued bake or a filled canvas alone cannot establish correct mapping.
