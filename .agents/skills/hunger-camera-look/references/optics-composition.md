# Optics, Framing and Camera Motion

## Coordinate and Sensor Model

Hunger is Y-up; the source report's Blender Z-up examples must be converted before use. Camera optics are stored in `camera.userData` and exposed through `studio.addCamera`, `studio.configureCamera`, `studio.frameCamera`, and the Inspector.

```text
VFOV = 2 * atan(activeSensorHeight / (2 * focalLengthMm))
HFOV = 2 * atan(tan(VFOV / 2) * aspect)
```

Sensor fit supports `vertical`, `horizontal`, and `auto`. Shift uses a native camera view offset; raster and Three GPU consume it directly, while Rust/WebGPU packers bake it into the forward ray.

## Auto-Framing

Given hero bounds size `(Wx, Hy, Dz)`, azimuth `theta`, vertical/horizontal FOV and target fill ratio `k`:

```text
Wproj = Wx * abs(cos(theta)) + Dz * abs(sin(theta))
D = max(
  Hy / (2 * k * tan(VFOV / 2)),
  Wproj / (2 * k * tan(HFOV / 2))
)
```

Use `k = 0.65–0.80` for hero/product frames. Increase distance for overview coverage. `cameraManager.frameSelection()` now applies this formula with the current aspect/FOV and accepts an explicit target, current selection, or last valid hero target. It still preserves the current camera azimuth/elevation rather than choosing them automatically.

For a level architectural camera, keep the optical axis horizontal. A vertical shift can be approximated in browser main DSL with `camera.setViewOffset(...)` or a projection-matrix adjustment, but this is not exposed to Workers and must be visually verified. Do not tilt the camera up merely to fit the roof; that creates converging verticals.

## Lens Starting Points

| Subject | Equivalent lens | F-stop intent | Framing rule |
|---|---:|---:|---|
| Architecture exterior | 18–24 mm | f/8–f/11 | Level camera, preserve verticals, leave roof/foreground breathing room |
| Architecture interior | 24–35 mm | f/8–f/11 | Eye height 1.6–1.8 m, avoid wide-angle corner exaggeration |
| Product hero | 85–105 mm | f/5.6–f/8 | Longer distance, 30–45° azimuth, negative fill |
| Material macro | 85–105 mm | f/2.8–f/4 | Raking light, focus on relief rather than glare |
| Cinema wide / medium / close | 24–35 / 50 / 85 mm | f/2–f/2.8 | Match lens to narrative distance, not to a single “cinematic” value |
| Vertical social | 35–50 mm | f/2–f/4 | Recompute HFOV/VFOV for 9:16; do not crop a 16:9 composition blindly |

Perspective compression depends on camera distance and viewing angle, not sensor size alone. A longer lens at the same framing distance changes perspective; matching FOV and camera position is required for equivalence.

## Composition

- Place the focal subject on a third or golden-ratio intersection when the shot benefits.
- Prefer lens/frame offset over orbit changes when moving the subject within the frame.
- Reserve negative space for titles, motion direction or environmental context.
- Keep the horizon level unless a Dutch angle is explicitly requested.
- Use leading space in the direction of gaze or movement.

## Camera-First Pass

Before lighting, lock and capture these decisions at the delivery aspect:

1. **Intent and role:** Master/Key/Child, subject, story beat, output aspect and delivery engine.
2. **Lens and distance:** choose focal length and camera position together; matching FOV alone does not match perspective compression.
3. **Frame:** use `frameFillRatio`/`frameTarget`, then inspect crop, focal placement, negative/leading space and foreground/background separation in the captured frame.
4. **Architecture:** keep the optical axis level and use `shiftY` rather than tilting up; confirm verticals after render.
5. **Focus:** place the focal plane on the narrative subject; enable DOF only when it supports that subject and verify engine-specific bokeh.
6. **Continuity:** save the approved camera/optics with the full Look-Dev Contract before deriving coverage.

Hunger does not currently expose Blender-style composition-guide overlays. Use captured-frame analysis or browser-main overlays; do not claim built-in guides.

## Camera Motion Grammar

| Move | Locked invariant | Hunger implementation status |
|---|---|---|
| Pan / Tilt | Camera position fixed; rotate smoothly, ease out at stops | Possible with keyframes; no dedicated public preset |
| Truck / Lateral glide | Position moves along a straight line; orientation stays fixed | Possible with keyframes |
| Parallel tracking | Camera and subject maintain relative screen position and distance | Requires scripted rig/keyframes |
| Parallax arc | Small radius/height change around the hero | Possible with keyframes |
| Hero orbit | Radius, elevation and target remain constant | Turntable exists but must be user-requested |
| Handheld micro-shake | Small rotational noise, no large translational drift | No public camera-noise modifier; video grading is not a substitute |

For animated cameras, keyframe the scene camera or a parent rig, keep motion on one primary axis, and verify the encoded result for easing, target drift and clipping.
