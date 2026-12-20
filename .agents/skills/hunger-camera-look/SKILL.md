---
name: hunger-camera-look
description: Plan and verify cinematic Hunger camera, World/HDRI, key/fill/practical lighting, AgX exposure and Master/Key/Child continuity through the shared Look-Dev Contract, capability gates and real-render QA.
---

# Hunger Camera & Lighting Look-Dev

Use this skill for cinematic camera placement, architectural/product framing, sunlight, HDRI, studio/interior lighting, exposure, post-processing and rendered-shot QA in **Hunger 3D Studio**. Translate photographic intent into Hunger's web runtime; never copy Blender units or claim unsupported features.

Follow the source-backed workflow in [cinematic-lighting-research.md](references/cinematic-lighting-research.md). Use the shared [Look-Dev Contract](references/lookdev-contract.md) so UI and AI produce identical camera, environment, lighting and exposure.

## 1. Capability Gate — Run First

1. Identify the execution target: browser main DSL, Copilot Worker, `agent.exec`, Remote MCP, or a still/video render engine.
2. Read [runtime-capability-matrix.md](references/runtime-capability-matrix.md) and probe live methods before writing code.
3. Browser-main helpers such as `window.engine`, `window.environmentStudio`, `cameraManager`, projection-matrix edits and canvas readback are unavailable in isolated Workers.
4. Return `E_UNSUPPORTED` for absent light-linking, IES, gobo, negative-intensity lights, composition guides and true raster volumetrics. Sensor shift, f-stop and DOF metadata exist, but their optical behavior is only partially consistent across engines.
5. Distinguish **viewport preview**, **raster still**, **WebGPU Cycles X**, **Rust CPU WASM**, and **video export**. Approval in one engine is not approval in another.
6. Use `studio.applyLookDevContract(...)` as the shared UI/AI path. Browser main exposes read/validate/apply/audit; the Copilot Worker exposes only live `applyLookDevContract` and must receive a complete serializable contract.

## 2. Mandatory Cinematic Production Workflow

### Step 1 — Lock Shot and Continuity Contract

Record hero root, world bounds, output aspect, delivery engine, shot role, story beat and reference before placing lights.

- **Master:** widest establishing view; approve global environment, primary shadow direction, palette and light hierarchy first.
- **Key:** clone the approved Master; change camera and only the motivated rim/fill/practical adjustment required by that angle.
- **Child:** clone the Key/Master for coverage; change camera or render cost only unless a documented exception is approved.
- Save the complete normalized contract JSON. Hunger has no linked Master hierarchy or per-camera light linking; `readLookDevContract()` resets `shot.role` to `master` and `lighting.primary` to `none`, so it is not a shot-database read.

### Step 2 — Frame Before Lighting

Preserve the user's viewport camera unless camera placement or capture is explicitly requested; never move `engine.camera.position` or lock `controls.enabled` from AI-generated code.

1. Compute hero bounds excluding helpers, ground, sky and camera bodies.
2. Choose lens and camera distance together; matching FOV alone does not match perspective compression.
3. Compute horizontal/vertical FOV from the actual aspect and lens; use the projected-width formula in [optics-composition.md](references/optics-composition.md).
4. Lock focal point, negative/leading space, foreground/background separation and horizon in a captured frame.
5. For architecture, keep the optical axis level and use `shiftY` instead of tilting up; verify straight verticals after rendering.
6. Use `studio.addCamera({...})` with `sensorWidth`, `sensorHeight`, `sensorFit`, `shiftX`, `shiftY`, `focusDistance`, `apertureFstop`, `dof`, and `frameFillRatio`. Browser-main `studio.configureCamera(camera, {...})` and `studio.frameCamera(heroRoot, { fillRatio })` refine optics/framing; these methods are not Worker facades.

Lens starting points: architecture 18–35 mm, product/macro 85–105 mm, cinema 24–35 mm wide / 50 mm medium / 85 mm close. Recompute for vertical output rather than cropping a 16:9 composition blindly.

### Step 3 — Build the World/HDRI Base

1. Set `environment.hdriEnabled/hdriPreset/hdriIntensity/hdriRotation` or `environment.skyEnabled/turbidity/rayleigh` in the contract.
2. Rotate the brightest useful region toward the intended key. Do not add a second key to compensate for a badly rotated environment.
3. Use procedural presets `studio-softbox`, `golden-sunset`, `cyberpunk-neon`, or `industrial-warehouse`; the shared contract does not ingest arbitrary `.hdr` files.
4. Render environment-only illumination. Run the **Daylight Balance Test**: disable the primary sun/key and confirm HDRI/Sky plus bounce/fill forms a readable base before restoring the key.
5. Keep `environment.fog*` as distance fog; do not describe it as participating media.

### Step 4 — Build One Primary Key

- **Exterior:** use exactly one `lighting.primary:'sun'` via `studio.setupSunLight(...)` or the contract's `lighting.sun`.
- **Product/interior/night:** use `lighting.primary:'none'` and exactly one `lighting.lights[]` entry with `role:'key'`, normally `type:'area'` for a window/softbox or `type:'spot'`/`directional` for harder light.
- Aim and size an area emitter like the real source. Larger area size softens shadows/reflections; Hunger has no public normalize-power control, so recalibrate intensity after resizing.
- Three.js WebGL area lights do not cast shadows. If a visible shadow is required, add a same-position/target shadow-casting spot/directional **shadow twin**, not a second full-energy key direction.
- Name lights by physical source and role: `lgt_sun`, `lgt_window_key`, `lgt_interior_bounce`, `lgt_practical_lamp`, `lgt_rim`, `lgt_negative_fill`.
- Never copy Blender watts. Point/spot intensity is renderer-relative; with `decay = 2`, scale approximately with `distance²`.
- For sun shadows, set oversized ground/horizon meshes to `castShadow: false` and `receiveShadow: true`. Record browser-main `texelWorldSize`; target `<= 0.04 m` for architecture and `<= 0.005 m` for product detail. Worker stubs cannot prove shadow fit.

### Step 5 — Add Fill, Bounce, Negative Fill and Practicals

- Add one lower-energy `role:'fill'` or `role:'bounce'` only where the subject needs shape. Place bounce at the reflecting surface; avoid equal-energy fill/rim that flattens the key.
- Use **Negative Fill** when it improves separation: place a dark matte `studio.addCube()`/`addPlane()` blocker between source and subject, set `castShadow:true`, mark it helper/non-hero, keep it out of frame and exclude it from hero bounds. Hunger has no negative light intensity, flag or gobo API.
- Place `role:'practical'` lights at visible emitters. Pair with restrained `studio.setEmissive(mesh, color, intensity)` only after material validation. IES and blackbody/Kelvin controls are unsupported.
- For hollow interiors, combine daylight through openings with warm non-shadow fills. Verify at eye height and from the doorway; do not crush exterior exposure to fix a dark interior.

### Step 6 — Isolate One-by-One, Then Inspect the Full Rig

1. Use `studio.setLightInfluence(light, true)` for range/cone/area overlays; an overlay proves aim/range, not rendered contribution.
2. Toggle environment, key, fill and accents separately with `studio.isolateLight(light, true/false)`; inspect each, then restore and inspect the full rig.
3. In browser main DSL, use `studio.renderLightStudy(light)` for baseline/without-target/isolated images and luminance metrics. Environment remains active, so compare against the environment-only base and record environment state.
4. Remove duplicate primary lights, conflicting shadow directions and any source without an observable job.

### Step 7 — Calibrate AgX Exposure and Post-Processing

1. Validate PBR first with `studio.validatePBRMaterial(...)`; hand albedo/metalness/normal/UV/color-space faults to `hunger-surface-pbr` instead of distorting lights.
2. Set contract `render.quality`, `render.exposure` and `render.toneMapping:'agx'`; `studio.setRenderQuality('fast'|'studio'|'cinematic', { exposure, ao, bloom, dof })` is the direct browser-main path.
3. If advanced tuning is required in browser main DSL, use `window.engine.setToneMapping('agx', exposure)` or `window.engine.rasterRenderer.postProcessing.configurePasses(...)`. `studio.setToneMapping` is not public.
4. Use browser-main `studio.auditExposure()` or the World Settings **Exposure QA** card for real-render luminance, histogram, percentiles and clipping. `studio.auditLookDev()` checks contract thresholds. This is an sRGB clipping proxy, not scene-linear AgX False Color.
5. Keep daylight bloom subtle. After exposure multiplier `M`, compensate scene-linear bloom threshold with `threshold *= 2 ** (-log2(M))`.

### Step 8 — Render, Compare and Validate

- Capture overview/Master, 3/4 hero, micro-detail, rear/side, interior and reference views as applicable.
- Use staged QA: environment-only → key+environment → key+fill → full rig → delivery engine. Details: [qa-audit.md](references/qa-audit.md).
- Inspect focal hierarchy, shadow direction/softness, straight verticals, clipping, crushed interiors, fireflies, bloom, fog, material response and encoded-video motion.
- Repeat critical shots in the delivery engine. Report engine-specific differences instead of claiming Cycles/Blender parity.
- Record camera pose/optics, environment rotation/intensity, every light role/state, exposure/post settings, contract JSON and QA images.

### Step 9 — Run the Continuity Pass

Compare Master, Key and Child side-by-side. Preserve sun direction, exposure, palette, shadow softness and practical placement unless the shot requires a documented change. A Key may rotate a camera-dependent rim or add motivated fill; it must not silently become a new lighting world.

## 3. Safe Hunger API Patterns

```js
// Browser main: tracked camera and optical framing.
const camera = studio.addCamera({
  name: 'Camera_Hero', x: 9, y: 6, z: 12,
  targetX: 0, targetY: 3, targetZ: 0,
  focalLength: 48, sensorWidth: 36, sensorHeight: 24,
  sensorFit: 'vertical', shiftY: 0.08,
  focusDistance: 12, apertureFstop: 5.6, dof: true,
  frameFillRatio: 0.8,
});
studio.configureCamera(camera, { focalLength: 48, shiftY: 0.08 });
studio.frameCamera('HeroRoot', { fillRatio: 0.8 });

// Exterior direct diagnostic; prefer a validated contract for delivery.
const sun = studio.setupSunLight({
  elevation: 38, azimuth: 142, intensity: 2.2,
  shadowMapSize: 4096, withSky: true,
});
for (const ground of [studio.scene.getObjectByName('Ground')]) {
  if (ground) { ground.castShadow = false; ground.receiveShadow = true; }
}

// Browser main: one contract transaction plus rendered audit.
const contract = studio.normalizeLookDevContract({
  id: 'seq01_key', shot: { role: 'key' },
  camera: { frameTarget: 'HeroRoot', focalLengthMm: 50, frameFillRatio: 0.8, focusDistance: 5, apertureFstop: 5.6, dof: true },
  environment: { hdriEnabled: true, hdriPreset: 'studio-softbox', hdriIntensity: 0.7, hdriRotation: 25, skyEnabled: false },
  lighting: {
    primary: 'none',
    lights: [
      { name: 'lgt_window_key', role: 'key', type: 'area', position: [0, 3, 4], target: [0, 1.5, 0], width: 3, height: 2, intensity: 4, color: '#cfe0ff', castShadow: false },
      { name: 'lgt_interior_bounce', role: 'bounce', type: 'point', position: [0, 1.2, 0], intensity: 18, distance: 8, decay: 2, color: '#ffd6a5', castShadow: false },
    ],
  },
  render: { quality: 'studio', exposure: 1, toneMapping: 'agx' },
});
const validation = studio.validateLookDevContract(contract);
if (!validation.ok) throw new Error(validation.errors[0]?.code || 'E_INVALID_CONTRACT');
const applied = studio.applyLookDevContract(contract, { audit: true });
const audit = studio.auditLookDev();
```

Contract fields use `focalLengthMm/sensorWidthMm/sensorHeightMm`; direct `addCamera` uses `focalLength/sensorWidth/sensorHeight`. Numeric light values above are room-scale probe starts, not physical presets. In a Worker, send the full contract to `applyLookDevContract`; do not call missing read/validate/audit methods or inspect `window.engine`.

## 4. Renderer Routing

- **WebGL raster:** interactive lighting, GTAO, bloom and BokehPass; RectAreaLight has no native shadow.
- **WebGPU Cycles X / Rust CPU WASM:** unified path tracers with camera aperture/focus through camera metadata (legacy `three-gpu-pathtracer` was removed in `v1.0` Stage 1); volume support is partial and lacks a complete raster Look-Dev UI.
- **Video:** Rust/WebGPU may apply post color grading differently; validate exposure, vignette and motion on encoded output.

## 5. Hard Acceptance Rules

- Reject duplicate primary keys, clipped hero surfaces, crushed interior detail, conflicting shadows, unmotivated practicals or unverified straight verticals.
- Reject approval based only on source inspection, viewport appearance or influence overlays; require real rendered frames and console/network hygiene.
- Reject claims of “photoreal”, “Cycles parity”, “false-color checked”, “volumetric”, “light-linked”, “IES” or “negative fill light” unless that exact runtime path was exercised.
- Reject Child shots that silently change the Master's lighting story; preserve or document the continuity delta.

## References

- [Look-Dev Contract and shared UI/AI API](references/lookdev-contract.md)
- [Source-backed cinematic workflow and API map](references/cinematic-lighting-research.md)
- [Optics, framing and camera motion](references/optics-composition.md)
- [Lighting, exposure and Look-Dev](references/lighting-lookdev.md)
- [Hunger runtime capability matrix](references/runtime-capability-matrix.md)
- [Rendered QA and audit procedure](references/qa-audit.md)

## External MCP workflow

`studio_camera_list`, `studio_camera_create`, `studio_camera_frame`, `studio_set_lookdev`, `studio_render_pathtrace`, `studio_video_lookdev`. Check the live schema before use.

For a matched view, record focal length, crop, horizon and two vanishing directions. Lock geometry and camera before lighting. Compare the same neutral patch in key-only, fill-only and combined frames. A colored rim is weak evidence about the base color. Check shadow contact and edge separation at thumbnail size.

For AgX False Color use the path tracer with `tonemap: "false_color"` on WebGPU or Rust CPU. Read the [EV guide](references/qa-audit.md). Restore the original tone map and exposure for delivery. For motion, check `video.probe` first. Default to WebM, check MP4 encoder support and verify decoded frames and actual audio status. Custom HDR loading must be capability-checked on the chosen host.
