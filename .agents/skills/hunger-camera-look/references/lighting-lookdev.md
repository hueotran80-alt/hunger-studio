# Lighting, Exposure and Look-Dev

## Cinematic Build Sequence

Use this order for exterior, product, interior and narrative night shots. It adapts Chris Brejon's Master/Shot process, Creative Shrimp's HDRI look-dev, iMeshh's block-light-first workflow and current Blender Manual guidance; see [cinematic-lighting-research.md](cinematic-lighting-research.md).

1. **Camera and composition first.** Lock output aspect, shot role, lens/sensor, camera distance, focal plane, horizon and negative/leading space. Reject a poor composition before adding lights.
2. **World/HDRI base.** Set `environment.hdriEnabled/hdriPreset/hdriIntensity/hdriRotation` or `skyEnabled`. Rotate the useful bright region toward the intended key; inspect environment-only illumination.
3. **One primary key.** Exteriors use `lighting.primary:'sun'`. Product/interior/night scenes use one `role:'key'` area/spot/directional entry. For an area key, size and aim the emitter like the real window/softbox/practical; recalibrate intensity when size changes.
4. **Fill/bounce, negative fill and practicals.** Add a lower-energy fill only where the subject needs shape. Place bounce at the reflecting surface and practicals at visible emitters. Use dark geometry—not negative intensity—for negative fill.
5. **Isolation and hierarchy.** Toggle environment, key, fill and accents separately, then together. Remove duplicate key directions, equal-energy rim/fill and unmotivated lights.
6. **AgX/exposure and render QA.** Calibrate on real frames; preserve highlight detail and readable shadows. Render the delivery engine and encoded video, not only the viewport.

## Master / Key / Child Workflow

1. **Master Shot:** establish environment, global illumination, primary shadow direction and atmosphere independently of a close-up camera.
2. **Key Shot:** adjust only the requested angle, focal hierarchy and motivated accents.
3. **Child Shot:** inherit the approved rig and optimize render cost; do not silently change the lighting story.

Lock composition before lighting. A light rig cannot repair a poor layout or an incorrect PBR surface.

## Light Roles and Naming

Use `lgt_*` names tied to the physical source:

- `lgt_sun`: one primary directional source.
- `lgt_window_key`: daylight entering a specific opening.
- `lgt_interior_bounce`: soft fill inside a cavity.
- `lgt_practical_lamp`: light motivated by a visible emitter.
- `lgt_rim`: separation from a darker background.
- `lgt_negative_fill`: a dark card/blocker, not an emissive light.

Each source must have one observable contribution. Isolate every light, then inspect the full rig. Remove duplicate keys and conflicting shadows.

## Units and Scaling

There is no safe 1:1 conversion from Blender watts to Three.js intensity.

- `PointLight` / `SpotLight`: use renderer-relative intensity with `decay = 2`; approximate scaling as `I2 = I1 * (d2 / d1)²` for the same target illuminance.
- `DirectionalLight`: treat intensity as a renderer-relative directional illumination value; calibrate with exposure and a real frame.
- `RectAreaLight`: intensity is tied to emitter luminance and area. Changing width/height changes the look; Hunger has no public normalize-power control.
- Kelvin temperature is not exposed on Hunger lights. An sRGB color is only an approximation, not a blackbody model.

For a room-scale point fill, start with tens of candela-like renderer units, not `1.5–4.0`, then measure. The correct value depends on room scale, albedo, opening area, decay and exposure.

## Contrast and Exposure

- Use lighting ratio as a creative guide: `(Key + Fill) : Fill`; 2 stops ≈ 4:1, 3 stops ≈ 8:1.
- Prefer scene exposure for global brightness. Preserve physical light ratios when possible.
- Keep middle-toned diffuse surfaces readable; avoid white clipping and featureless black shadows.
- Bloom threshold is scene-linear. When exposure changes by `EV`, compensate with `threshold *= 2 ** (-EV)`.
- Hunger's exposure control is a multiplier, not an EV field: `EV = log2(exposureMultiplier)`.

## Environment and Interiors

- Rotate HDRI so the bright region supports the key direction; do not add a second key to compensate for a badly rotated environment.
- Run the Daylight Balance Test with the primary sun disabled.
- For interiors, combine daylight through openings with warm non-shadow fills. Verify at eye height and from the doorway.
- Three.js RectAreaLight does not cast WebGL shadows. Use it for soft shape/reflection and add a shadow-casting source only when the shot requires a visible shadow.
- Practical emitters should be paired with a restrained real light. Avoid high-intensity emission inside transmissive geometry unless the delivery engine has been tested for fireflies.

## Fog and Volumetrics

Hunger's public fog is distance fog (`THREE.Fog`), not participating media. Rust and WebGPU pack volume parameters in some paths, but there is no complete raster volume/god-ray authoring UI.

Do not attach an infinite world volume as a shortcut. When true volumetrics become available, bound the volume, derive density from visibility (`density = 3.912 / visibilityMeters`), and validate shadowed scattering in the delivery engine.

## PBR Handoff

Before changing lights, verify albedo range, binary metalness, IOR, roughness, normal convention, UVs and color spaces with `studio.validatePBRMaterial`. Dark materials need environment/Fresnel support; bright surfaces may require lower exposure or corrected albedo, not weaker physical lights.

## Contract Recipes and Evidence

```js
// Exterior: World/Sky plus one fitted sun key.
const exterior = {
  id: 'seq01_master', shot: { role: 'master' },
  camera: { frameTarget: 'HeroRoot', focalLengthMm: 35, sensorWidthMm: 36, sensorHeightMm: 24, sensorFit: 'vertical', frameFillRatio: 0.8 },
  environment: { skyEnabled: true, hdriEnabled: false, hdriRotation: 0, hdriIntensity: 1 },
  lighting: { primary: 'sun', sun: { elevation: 38, azimuth: 142, intensity: 2.2, shadowMapSize: 4096 }, lights: [] },
  render: { quality: 'studio', exposure: 1, toneMapping: 'agx' },
  qa: { targetTexelSize: 0.04, maxClippedWhite: 0.01, maxClippedBlack: 0.03 },
};

// Interior/product: HDRI base plus one shaped area key and restrained bounce.
const interior = {
  id: 'seq01_key', shot: { role: 'key' },
  camera: { frameTarget: 'HeroRoot', focalLengthMm: 50, frameFillRatio: 0.8, focusDistance: 5, apertureFstop: 5.6, dof: true },
  environment: { hdriEnabled: true, hdriPreset: 'studio-softbox', hdriIntensity: 0.7, hdriRotation: 25, skyEnabled: false },
  lighting: {
    primary: 'none',
    lights: [
      { name: 'lgt_window_key', role: 'key', type: 'area', position: [0, 3, 4], target: [0, 1.5, 0], width: 3, height: 2, color: '#cfe0ff', intensity: 4, castShadow: false },
      { name: 'lgt_interior_bounce', role: 'bounce', type: 'point', position: [0, 1.2, 0], color: '#ffd6a5', intensity: 18, distance: 8, decay: 2, castShadow: false },
    ],
  },
  render: { quality: 'studio', exposure: 1, toneMapping: 'agx' },
};
```

Values are probe starting points, not physical presets. In browser main DSL, run `studio.validateLookDevContract(contract)` before `studio.applyLookDevContract(contract, { audit: true })`. In a Worker, pass the complete contract to `applyLookDevContract` and do not claim audit results from its queued return.

For contribution evidence, use this loop:

1. Render the environment-only base and the full baseline.
2. For each `lgt_*`, enable `studio.setLightInfluence(light, true)`, then `studio.isolateLight(light, true)` and capture; restore with `isolateLight(light, false)`.
3. In browser main DSL, call `studio.renderLightStudy(light)` for baseline/without-target/isolated images. The environment remains active; record it and compare against the environment-only base.
4. Inspect the full rig again after every restore. An influence overlay proves range/aim, not rendered contribution.
