# Rendered QA and Audit Procedure

## Preflight Checklist

1. **Shot contract:** hero root, bounds, aspect, lens/FOV, shot role and delivery engine are recorded.
2. **Camera ownership:** user viewport is preserved unless a camera/capture was requested; camera bodies/helpers do not block the view.
3. **Framing:** hero fits with intended fill ratio; no clipped roof, feet, product edges or important negative space.
4. **Architecture:** optical axis is level and verticals are straight in the rendered frame.
5. **Shadow fit:** `texelWorldSize <= 0.04 m` for architecture or `<= 0.005 m` for product detail; oversized ground does not cast shadows.
6. **Light discipline:** one primary key, unique `lgt_*` roles, no duplicate position/role, no negative intensity.
7. **Daylight balance:** with the primary sun disabled, sky/HDRI + bounce/fill still forms a balanced base.
8. **Interior:** eye-height and doorway views retain detail; fill lights do not blow exterior openings.
9. **PBR handoff:** material validation passes before exposure/light changes.
10. **Post/exposure:** no hero clipping, crushed shadows, excessive bloom or uncompensated threshold after exposure changes.
11. **Engine parity:** critical shots are rendered in the delivery engine; differences are documented.
12. **Runtime hygiene:** zero console errors/warnings, zero failed required resources, controls restored after captures.

## Histogram / Clipping Proxy

Measure the displayed frame separately from the path tracer diagnostic. Use browser-main `studio.auditExposure()` or the World Settings **Exposure QA** card to analyze a real rendered frame. The report includes mean luminance, P05/P50/P95, dynamic range, histogram and clipped black/white ratios.

```js
const report = studio.auditExposure({ width: 384 });
if (!report.ok) throw new Error(report.error || report.code || 'E_EXPOSURE_AUDIT');
console.log(report.meanLuma, report.histogram, report.assessment);
```

Treat `<1%` fully clipped white/black pixels as a warning threshold for a typical hero frame, not a universal law. Region-specific clipping still requires visual inspection. This is an sRGB display proxy, not scene-linear AgX False Color.

## Staged Cinematic QA

Render the same approved camera in this order and retain the frames:

1. **Environment only:** HDRI/Sky plus bounce; confirm the base is readable without the primary key (Daylight Balance Test).
2. **Key only + environment:** confirm one shaping direction, shadow intent and material response.
3. **Key + fill/bounce:** confirm the shadow-side hierarchy without flattening the key.
4. **Full rig:** add negative fill/practicals/rim, then inspect the complete image and each isolated contribution.
5. **Delivery engine:** repeat critical frames in raster/path-tracer/video as requested; inspect AgX highlight roll-off, fireflies, DOF, fog and encoded motion.

For each stage record camera/optics, environment rotation/intensity, every `lgt_*` role and state, exposure/quality/tone mapping, and engine. Restore `studio.isolateLight(light, false)` after each isolation pass and verify the full-rig baseline is unchanged.

## Required Captures

- Overview / macro elevation.
- 3/4 hero and side or rear massing.
- Close-up micro-detail with raking light.
- Hollow interior at eye height, when applicable.
- Reference composite, when a reference is supplied.

For each capture, record camera pose, target, FOV/lens, environment, exposure, light roles and render engine.

## Audit Queries

```js
const sun = studio.setupSunLight({ elevation: 38, azimuth: 142, shadowMapSize: 4096 });
const budget = studio.inspectSceneBudget('product');
const camera = window.cameraManager?.getActiveCameraData?.();
const post = window.engine?.rasterRenderer?.postProcessing;
```

Reject the shot if `sun.texelWorldSize` misses the target, the camera is obscured, the hero is clipped, the interior is unreadable, the material validation fails, or the final engine differs materially from the approved preview.

## Reading AgX False Color

Use a linear neutral card in a controlled scene. In the WebGPU diagnostic the input is exposure-scaled linear luminance. Compute EV as `log2(Y / 0.18)`. A display RGB triplet from a JPEG cannot be used directly. Sample the center of the card away from edges and specular reflections.

| EV | Linear Y | Approximate display cue |
|---|---|---|
| −4 | 0.01125 | Blue to cyan |
| −2 | 0.045 | Green |
| 0 | 0.18 | Neutral gray |
| +2 | 0.72 | Yellow |
| +4 | 2.88 | Orange |
| +6.5 | 16.29 | Red |

Check a one-stop exposure change with the same camera. The reference should move one stop, while geometry and albedo stay fixed. Red marks high exposure. Inspect the beauty render separately for channel clipping. Preserve deliberate dark backgrounds and small bright practicals. Report the engine, exposure, view and sampled region. Avoid assigning absolute photometric values to a reference with unknown grading.
