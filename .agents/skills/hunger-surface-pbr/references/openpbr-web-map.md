# OpenPBR → Hunger capability map

Use this map instead of Blender `bpy` socket names. Hunger renders with Three.js `MeshPhysicalMaterial`; the agent must probe the live material before claiming a feature exists.

| Blender / OpenPBR concept | Hunger implementation | Support rule |
| --- | --- | --- |
| Base Color / Albedo | `color` or `map` | Hex is sRGB; `colorLinear` is linear RGB. Color maps use sRGB. |
| Metallic | `metalness` | Pure materials are exactly 0 or 1. Intermediate values require an explicit layered mask. |
| Roughness | `roughness`, `roughnessMap` | Scalar is 0–1; roughness map is Non-Color data. |
| IOR / Fresnel | `ior` | Keep 1–2.5. Do not also lower `specularIntensity` to reproduce the same F0 reduction. |
| Specular IOR Level | `specularIntensity` | Approximate only; Three.js default is 1, not Blender's 0.5. Prefer IOR. |
| Normal | `normalMap`, `normalScale` | Non-Color data; tangent-space by default. Never rotate tangent-space normal UVs without rotating normal vectors. |
| Alpha | `opacity`, `transparent`, `alphaMap` | Alpha is cutout/opacity, not refractive transmission. |
| Transmission | `transmission`, `thickness`, `attenuationColor`, `attenuationDistance` | Physical material required. Use volume absorption for thick tinted glass when available. |
| Coat / Clearcoat | `clearcoat`, `clearcoatRoughness`, `clearcoatNormalMap` | Physical material required; keep coat normal separate when scratches belong only to the coating. |
| Sheen | `sheen`, `sheenRoughness`, `sheenColor` | Physical material required; cloth grazing-angle response, not plastic gloss. |
| Anisotropic | `anisotropy`, `anisotropyRotation` | Use only if the live material exposes it; keep the grain direction physical. |
| Thin Film | `iridescence` | Approximate visual analogue, not a claim of Blender thin-film parity. |
| Subsurface / SSS | No direct standard equivalent | Report `E_UNSUPPORTED_FEATURE`; do not fake measured scattering with metalness or clearcoat. |
| Diffuse Roughness | No direct standard equivalent | Use roughness plus micro-normal; report the limitation for Oren-Nayar-specific requests. |
| Thin Wall / Dispersion / node graph | `thinWalled` applies to transmissive path-traced sheets. Shader nodes use the graph editor. | Keep raster calibration warnings. Check dispersion support separately. |
| AO | `aoMap`, `aoMapIntensity` | Non-Color data; verify the UV channel. Do not bake AO into albedo by default in Three.js. |
| Emission | `emissive`, `emissiveMap`, `emissiveIntensity` | Emission color map uses sRGB; tune strength under AgX instead of over-saturating albedo. |

## Anti-tiling decision

1. Use `studio.boxProjectUV(target, { metersPerTile, worldSpace: true })` before large-surface textures.
2. For directionless surfaces, vary offset/scale and use a Worker pattern such as `weathered_concrete`, `noise`, or `voronoi`.
3. If a tangent-space normal map is present, lock UV rotation at zero unless the normal vectors are rotated too. Prefer a height-derived bump path for freely rotated tiles.
4. For directional surfaces such as bricks or panels, preserve normal orientation and break repetition with a second large-scale material/weathering layer.
5. Keep texture resolution within the runtime budget: 1024 for hero surfaces, 512 for secondary props, never above 2048.

## LookDev acceptance

- `studio.calibratePBR` returns no error-level issues.
- `agent.material.validate` returns `ok: true`.
- Albedo-only flat-light inspection shows no baked shadows or highlights.
- Rotating the key/HDRI reveals correct convex/concave relief and Fresnel at grazing angles.
- Overview, 3/4, close-up, and interior/reference shots pass `hunger-multizoom-qa-delivery`.
- Undo restores the exact prior material references and texture leases; redo reapplies the calibrated material.
