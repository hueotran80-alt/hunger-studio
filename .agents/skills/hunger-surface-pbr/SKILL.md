---
name: hunger-surface-pbr
description: Create, calibrate, ingest, weather, and validate physically based materials natively in Hunger 3D Studio. Use for standardized metalness/albedo/IOR, material archetypes, PBR texture sets, DirectX normal or glossiness conversion, anti-tiling, edge wear, multi-slot edits, and LookDev QA through studio.* or the Hunger MCP plugin.
---

# Hunger Surface PBR & Look-Dev

Use this skill for all PBR material authoring, off-main-thread procedural texture synthesis, physical UV projection, multi-material slot editing, and multi-zoom surface calibration in **Hunger 3D Studio**.

## 1. Procedural Worker PBR Catalog (13 Built-In Patterns)
Generate tileable, seam-continuous sRGB Albedo + Linear Sobel Normal + Linear Roughness maps off-main-thread with `await studio.applyProceduralPBR(target, options)`:

| Category | Pattern ID | Best For & Key Options |
| :--- | :--- | :--- |
| **Architectural** | `weathered_concrete` | Cast stone, aged mortar, brutalist concrete (`color1`, `color2`, `rainStreaks`, `weathering`, `scale`) |
| **Architectural** | `ashlar_stone` | Dressed stone blocks with mortar courses (`courses`, `blocksPerCourse`, `color1`, `color2`, `mortarColor`) |
| **Architectural** | `stucco_plaster` | Troweled plaster, limewash walls (`color1`, `color2`, `roughnessMin`, `roughnessMax`) |
| **Architectural** | `clay_roof_tiles` | Terracotta/ceramic barrel roof tiles (`rows`, `cols`, `color1`, `color2`) |
| **Architectural** | `roof_slates` | Overlapping slate/shingle roofing (`rows`, `cols`, `color1`, `color2`) |
| **Architectural** | `wood_grain` | Timber planks, beams, furniture (`planks`, `color1`, `color2`, `ringScale`) |
| **Architectural** | `checkered_marble` | Periodic veined marble tiles (`tiles` auto-clamped even for seam parity, `diagonal`, `veinColor`) |
| **Architectural** | `mullioned_glass` | Framed window panes & muntin grids (`rows`, `cols`, `color1` glass, `color2` mullions) |
| **Architectural** | `stained_mosaic` | Cellular leaded mosaic / decorative glass (`cells`, `color1`, `color2`, `emissiveFromMap`) |
| **Universal** | `brushed`, `carbon`, `voronoi`, `noise` | Brushed steel/aluminum (`grain`), carbon weave, cellular relief, organic grunge (`octaves`, `persistence`, `lacunarity`) |

### Key `applyProceduralPBR` Options
```js
await studio.applyProceduralPBR(target, {
  pattern: 'ashlar_stone',
  resolution: 1024,          // 1024 hero surfaces; 512 secondary trims/props (max 2048)
  repeat: [2, 2],            // or repeatX / repeatY
  uvScale: 2.0,              // physical meters/tile when auto-generating missing UVs
  normalScale: 0.85,         // 0 disables normalMap
  useDiffuseMap: true,       // false keeps solid albedo + procedural micro-normal/roughness
  useRoughnessMap: true,
  slotIndex: 0,              // optional: target ONLY one slot on multi-material meshes!
  tint: 0xffffff,            // optional color tint multiplier
  roughness: 0.85,
  metalness: 0.0,
  clearcoat: undefined,      // setting clearcoat/sheen/transmission auto-upgrades to MeshPhysicalMaterial
});
```
- **Full Property Preservation & 1-Step Undo:** `applyProceduralPBR` clones `srcMat` (or upgrades `Standard -> Physical` via `.copy()`), preserving `clearcoatNormalScale`, `normalMapType`, `alphaHash`, `depthWrite`, `depthTest`, `polygonOffset`, `aoMap`, `metalnessMap`, `emissiveMap`, and records **1 atomic Undo/Redo step** in `SceneManager`.
- **Signage & Inscriptions (Browser Main DSL / DOM only — NOT inside Copilot Worker):**
  `const signTex = studio.createSignTexture({ text, bg, color, borderColor, width: 1024, height: 256 });`

## 2. Physically-Based Surface Recipes
| Surface Class | Roughness | Metalness | Extra Physical Parameters |
| :--- | :--- | :--- | :--- |
| Matte Stone / Stucco / Plaster | `0.80 – 0.94` | `0.0` | `normalScale: 0.7 – 1.1`, subtle cavity AO |
| Glazed Terracotta / Ceramic | `0.38 – 0.58` | `0.0` | `clearcoat: 0.25`, `clearcoatRoughness: 0.3` |
| Cast Iron / Weathered Bronze | `0.35 – 0.55` | `1.0` | `brushed` or `noise` micro-normal; rust/dirt masks return metalness to 0 |
| Polished Gold / Brass / Chrome | `0.14 – 0.26` | `1.0` | Low roughness, avoid oversaturated neon yellow |
| Architectural Window Glass | `0.08 – 0.22` | `0.0` | Dark exterior tint (`#0c121b`) or `transmission: 0.85, ior: 1.5` |
| Varnished Wood / Hardwood | `0.35 – 0.62` | `0.0` | `wood_grain` + optional `clearcoat: 0.3` |
| Fabric / Cloth / Upholstery | `0.85 – 0.96` | `0.0` | `sheen: 0.6 – 1.0`, `sheenRoughness: 0.65` |

## 2A. Capability Guard (run first)

- Confirm the execution target: browser main DSL, Copilot Worker, `agent.exec`, or Remote MCP. Do not send browser-only texture conversion into a Worker.
- Read [openpbr-web-map.md](references/openpbr-web-map.md) before translating Blender/OpenPBR terminology.
- Probe `typeof studio.calibratePBR` and `typeof studio.validatePBRMaterial`. If absent, report `E_UNSUPPORTED` instead of writing a Blender compatibility shim.
- Check the live material for `isMeshPhysicalMaterial` before using clearcoat, sheen, transmission, IOR, iridescence, or anisotropy.
- Raster calibration warns on SSS, diffuse roughness, thinWall, dispersion and arbitrary node graphs. Handle these warnings per renderer. Never approximate transmission using metalness.

## 2B. PBR Physics Calibrator

- Start every new material with `const result = studio.calibratePBR(spec, options)`. Do not apply when `result.ok === false`.
- Enforce `metalness` exactly 0 or 1 for pure materials. Set `allowLayeredMetalness: true` only for a real mask transitioning between metal and dielectric/rust/paint.
- Keep dielectric albedo in the supplied 30–240 sRGB envelope. Do not crush black rubber or charcoal below the floor merely to look darker; use lighting and roughness for depth.
- Keep IOR in 1–2.5 and prefer it for Fresnel/refraction. Do not also lower `specularIntensity` to reproduce the same F0 reduction.
- Treat warnings as delivery notes: normalized metalness, unsupported layers, and photoreal dark-albedo exceptions must remain visible in the final report.

## 2C. Archetype Builder

- Read [pbr-archetypes.json](references/pbr-archetypes.json); do not invent a second constant table in prompt memory.
- Through MCP, call `studio_material_catalog`, then `studio_material_apply` with `target`, `archetype`, `finish`, and only justified overrides.
- Through the public facade, call `await agent.material.applySpec(agentId, spec, { materialName, slotIndex })`; this is one undoable transaction and preserves maps/sibling slots.
- Use `MAT-{purpose}_{material}_{finish}` names. Override `baseColor` when the catalog marks `requiresOverride`.
- Keep provenance and confidence: measured F0/IOR values are not the same as practical roughness defaults.

## 2D. Weathering & Anti-Tiling

- Apply `studio.boxProjectUV(target, { metersPerTile, worldSpace: true })` before large architectural surfaces.
- Prefer Worker patterns `weathered_concrete`, `noise`, `voronoi`, `brushed`, or `wood_grain`; vary physical scale and large-scale color/roughness instead of mirroring one tiny tile.
- Lock tangent-space normal-map rotation at zero. For freely rotated directionless tiles, use a height map through Bump instead of rotating the normal vectors.
- Build rust/dirt/paint masks procedurally: rust and dirt are dielectric (`metalness: 0`), so masks must return exposed metal to 1 and covered regions to 0.
- For edge wear/cavity dirt, use existing vertex AO/crease-normal tools and Worker roughness variation. Do not claim Cycles Bevel/Pointiness nodes exist in Hunger.

## 2E. Texture Ingest & Bake

- Load each image with `agent.assets.loadTexture(source, { colorSpace: 'srgb' | 'linear' })`, then call `agent.material.ingest(agentId, maps, options)` once for the whole set.
- Use agent slots `baseColor`, `normal`, `roughness`, `metalness`, `ao`, `emissive`, and `height`. Color slots become sRGB; every data slot becomes Non-Color.
- Set `normalConvention: 'directx'` to invert Green, `roughnessMode: 'glossiness'` to invert Glossiness, and `bumpScale` for height-derived relief.
- Map AO to `aoMap`; do not multiply AO into albedo by default in Three.js. Verify the AO UV channel.
- Hunger bakes procedural results through its Worker texture maps and GLB exporter, not an arbitrary Blender node baker. Await `studio.applyProceduralPBR` before reading/exporting maps.

## 2F. LookDev QA & MCP Delivery

- Run `studio_material_calibrate` before mutation and `studio_material_validate` after mutation. Require `ok: true`, then inspect every warning.
- Render an albedo-only flat-light check: no baked highlights, contact shadows, or directional shading may remain in the base color.
- Rotate the key light/HDRI and inspect convex/concave relief plus Fresnel at grazing angles. AgX contrast belongs in lighting/post-processing, not oversaturated albedo.
- Capture overview, 3/4, close-up, and interior/reference views with `studio_capture_viewport`; follow `hunger-multizoom-qa-delivery`.
- Verify `studio.inspectSceneBudget(root, { tier })`, GLB color/data-map formats, one-step undo/redo, and zero console errors before delivery.

## 3. Texture Lifecycle, Memory & Color-Space Invariants
1. **Material Sharing:** Define one canonical material per surface class and share across meshes. Never `.clone()` inside per-mesh loops unless splitting `vertexColors` (cache the split pair once).
2. **Physical UV Projection:** Run `studio.boxProjectUV(target, { metersPerTile, worldSpace: true })` on architectural/extruded meshes so tile scale stays identical across small trims and large walls.
3. **Color vs Data Map Integrity:**
   - Color maps (`map`, `emissiveMap`) use `THREE.SRGBColorSpace` and compress cleanly to JPEG on web export.
   - Data maps (`normalMap`, `roughnessMap`, `metalnessMap`, `aoMap`, `clearcoatNormalMap`) use linear space and **MUST ALWAYS export as lossless PNG** (`lossyDataMaps: false`).
4. **Lease Safety (`TextureLeaseRegistry`):** Procedural cache entries are refcounted centrally across `ProceduralTextureClient`, `MaterialStudio.upgradeToPhysicalMaterial`, `RapidStudio`, `Inspector`, and `SceneManager.disposeMaterial`. Never manually call `texture.dispose()` on a procedural texture owned by the registry, and never store runtime texture leases inside `material.userData` (keeps WBS/JSON serialization lightweight).
5. **Vertex Color Parity:** Always ensure `material.vertexColors === Boolean(geometry.attributes.color)` so WebGL never multiplies albedo by `(0, 0, 0)`.

## External MCP workflow

`studio_material_catalog`, `studio_material_calibrate`, `studio_material_validate`, `studio_material_apply`, `studio_material_ingest`, `studio_material_set`, `studio_uv_unwrap`, `studio_decal_project`. Check the live schema before use.

For Thin Wall glass, check the path tracer transmission and `material.userData.thinWalled` flag on a single sheet. Compare a straight line behind the sheet against a thick solid at the same IOR. Do not infer a working volume or subsurface layer from transparency alone. Use the [shader graph](../hunger-shader-graph/SKILL.md) for typed nodes. Keep raster calibration and path-traced capabilities separate.

Run `uv.list` and `uv.diagnose` before unwrapping. Compare checker aspect ratio, overlap and seams. Choose xatlas or LSCM for the target channel, verify UV0, skin and morph data after vertex splits. Check decal orientation and depth against a grazing view. Use [paint and bake](../hunger-paint-bake/SKILL.md) for texture layers. Sample several diffuse midtones and compare under a neutral illuminant before changing reflectance.
