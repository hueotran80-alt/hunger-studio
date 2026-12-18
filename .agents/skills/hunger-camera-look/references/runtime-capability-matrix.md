# Hunger Runtime Capability Matrix

Last verified: 2026-11-29. Update this matrix when public APIs or Inspector controls change.

| Area | Status | Current runtime | Skill rule |
|---|---|---|---|
| Sun shadow frustum | Implemented | `studio.setupSunLight()` → `engine.fitShadowFrustumToScene()`; returns `texelWorldSize` | Use it; exclude oversized ground from shadow casting |
| Sky / HDRI | Implemented | `studio.setSkyDome()`, `studio.setupProStudio()`, `window.environmentStudio` rotation/intensity/background | Browser-main only for direct environment controls |
| Basic lights | Implemented | `studio.addLight()` point/directional/spot/area/ambient; Inspector color/intensity/range/decay/cone/area size/shadows | Set extra object properties after creation when needed |
| Area-light shadows | Absent in WebGL | `RectAreaLight.castShadow` is not a native Three.js WebGL feature | Pair with a shadow-casting source; do not promise area shadows |
| Temperature / exposure / normalize | Absent as public light controls | Inspector exposes color and intensity only | Use approximate color + calibrated intensity; report limitation |
| Light / shadow linking | Absent | No receiver/blocker collection API in Hunger runtime | Use layers, placement or geometry blockers only with explicit verification |
| IES / gobo | Absent | No public IES profile or gobo-card authoring API | Do not claim support; use ordinary spot/blocker fallback |
| Scene camera creation | Implemented | `studio.addCamera()`; `cameraManager.createCamera()` | Use tracked cameras and preserve user camera ownership |
| Lens / FOV | Implemented | Configurable sensor width/height/fit and focal length; Inspector lens/sensor controls | Recompute when output aspect changes for horizontal/auto fit |
| Sensor size / shift | Implemented | `addCamera`/`configureCamera`; view offset in raster and shifted forward ray in Rust/WebGPU packer | Verify straight verticals and path-tracer shift in delivery engine |
| Focus / f-stop / DOF | Partial | Focus/aperture metadata, BokehPass and Rust/WebGPU aperture; DOF enables studio post when needed | Optical coherence differs across raster and path tracers |
| Primary area/spot key | Implemented through contract | `lighting.primary:'none'` plus one `lighting.lights[]` entry with `role:'key'`; area supports position/target/width/height | Do not add a second full-energy key to imitate area shadows |
| Negative fill / blockers | Geometry fallback only | No negative light intensity; use dark matte `studio.addCube()`/`addPlane()` with `castShadow:true` | Mark blocker as helper, exclude from hero bounds, verify it is out of frame |
| Arbitrary HDRI ingest in contract | Absent | Contract selects procedural `hdriPreset`; direct environment studio has separate custom-texture plumbing | Do not promise `.hdr` upload through `applyLookDevContract` |
| Frame selection | Partial | `frameSelection(entry, targetRoot?, {fillRatio,padding})` uses projected width/height and aspect; `studio.frameCamera()` exposes it | Automatic azimuth/elevation placement and composition guides remain follow-ups |
| DOF | Partial | BokehPass in raster; `camera.userData.aperture/focusDistance` in Rust/WebGPU packers | Not physically consistent across engines; verify delivery engine |
| Composition guides | Absent | No built-in thirds/golden-ratio overlay API | Use captured-frame analysis or browser-main overlay |
| Camera motion presets | Absent | Generic keyframes/turntable exist | Script and verify axis locks/easing |
| AgX / exposure | Implemented | `studio.setRenderQuality()`, browser-main `window.engine.setToneMapping()` | `studio.setToneMapping` does not exist |
| GTAO / Bloom / Bokeh | Implemented | `setRenderQuality` normalizes boolean pass options; advanced object tuning remains browser-main | Verify `bokehPass.enabled` after changing DOF |
| Light influence overlay | Implemented | Point sphere, spot cone, area rectangle and directional rays; Inspector Show Influence | Range=0 shows decay references, not infinite brightness |
| Light Study render | Implemented | Browser-main `studio.renderLightStudy()` renders baseline, without-target and isolated with luminance metrics | Environment remains active; contribution is baseline minus without-target |
| Shared Look-Dev Contract | Implemented | Browser-main `studio.listLookDevPresets/readLookDevContract/validateLookDevContract/applyLookDevContract/auditLookDev`; Worker exposes only live `applyLookDevContract` | Probe methods; do not call missing Worker read/audit APIs or build parallel camera/lighting logic |
| Shot hierarchy / light linking | Absent | Contract has `shot.role`, but runtime has no linked Master/Key/Child database or per-camera light linking | Save full approved contracts and clone deliberately; `readLookDevContract()` resets role to `master` and primary to `none` |
| Exposure histogram / clipping | Implemented | Browser-main `studio.auditExposure()` and Inspector Exposure QA card | sRGB proxy from a real render; not scene-linear false color |
| AgX False Color | Absent | No scene-linear false-color view or exposure audit pass | Use histogram/clipping proxy + real image; never call it false color |
| Vignette | Partial | Video color grading supports vignette; raster post stack does not expose it | Do not claim universal viewport vignette |
| Distance fog | Implemented | Density slider maps to `THREE.Fog` `near/far`; presets keep density synchronized | Verify `scene.fog.near/far`; do not describe as true volumetric fog |
| True volume / god rays | Partial | Rust/WebGPU volume parameters exist; no raster authoring UI | Verify per engine; otherwise `E_UNSUPPORTED` |
| Renderer parity | Partial | Raster, WebGPU and Rust differ in DOF, area lights, volumes and post *(Three GPU path tracer removed in v1.0 Stage 1)* | Test the actual delivery engine |

## Public API Probe

```js
const methods = [
  'addCamera', 'addLight', 'setupSunLight', 'setupProStudio',
  'setRenderQuality', 'setAtmosphericFog', 'setSkyDome',
  'applyLookDevContract', 'readLookDevContract', 'validateLookDevContract',
  'auditLookDev', 'auditExposure', 'renderLightStudy'
];
const caps = Object.fromEntries(methods.map(k => [k, typeof studio[k]]));
```

For browser-main-only features, also probe `window.engine`, `window.environmentStudio`, `window.cameraManager` and `window.engine.rasterRenderer.postProcessing`. Their absence in a Worker is a capability boundary, not an invitation to use `AsyncFunction` on the main thread.
