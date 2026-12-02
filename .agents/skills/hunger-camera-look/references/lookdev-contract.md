# Shared Look-Dev Contract

The Look-Dev Contract is the single source of truth for Hunger camera, environment, lighting and exposure work. The Inspector and AI use the same runtime API and presets.

> Follow the source-backed order in [cinematic-lighting-research.md](cinematic-lighting-research.md): camera/composition → World/HDRI → one primary key → motivated support → AgX/exposure → rendered QA → shot continuity.

## Presets

- `archviz_day`: daylight architecture master shot.
- `golden_hour`: warm key shot with HDRI, low sun and subtle shift.
- `studio_product`: softbox product lighting with long lens and DOF.
- `interior_warm`: interior camera with warm bounce and cool window fill.

## Public API

```js
const presets = studio.listLookDevPresets();
const current = studio.readLookDevContract();
const validation = studio.validateLookDevContract(current);
const applied = studio.applyLookDevContract('archviz_day', {
  label: 'Apply Archviz Day',
  selectCamera: true,
  audit: true,
});
const audit = studio.auditLookDev();
```

`applyLookDevContract` accepts a preset id or a full contract object. It runs as one transaction, replaces only objects marked as previous Look-Dev-owned objects, and leaves unrelated user scene objects untouched.

## Contract Shape

- `shot.role`: `master`, `key`, or `child`.
- `camera`: position/target, sensor size/fit, focal length, shift, focus, f-stop, DOF, frame-fill.
- `environment`: HDRI preset/intensity/rotation, sky, fog density/color.
- `lighting`: primary sun plus named `lgt_*` lights with roles and physical parameters.
- `render`: quality, exposure and tone mapping.
- `qa`: texel target and clipping thresholds.

## Parity Rules

1. UI preset buttons and AI commands must call `studio.applyLookDevContract`.
2. Do not create a second camera/lighting implementation in the skill or Inspector.
3. Use `studio.readLookDevContract` before modifying an existing approved look in browser-main DSL; preserve an external snapshot of the approved full contract.
4. Validate before apply; stop on `E_INVALID_CONTRACT`.
5. Run `studio.auditLookDev` after apply when exposure matters.
6. Report renderer-specific limitations instead of silently changing the contract.

## Execution Boundaries

- **Browser main DSL:** probe `listLookDevPresets`, `readLookDevContract`, `validateLookDevContract`, `applyLookDevContract`, `auditLookDev`, `auditExposure` and `renderLightStudy` before use.
- **Copilot Worker:** the facade exposes `applyLookDevContract(contract, options)` as a live command. Build a complete serializable contract; do not call missing read/validate/audit methods, access `window.engine`, or treat facade return values as rendered evidence.
- `applyLookDevContract` normalizes a preset or full object and applies one undoable transaction. Default `replace:true` removes only prior `lookdevOwned` objects. `replace:false` adds to the existing owned rig; use it deliberately because the environment/exposure remain global.
- Contract field names differ from direct camera options: `camera.sensorWidthMm/sensorHeightMm/focalLengthMm`, not `sensorWidth/sensorHeight/focalLength`. Use `camera.frameTarget` with `frameFillRatio` for auto-framing.
- `lighting.primary` is only `'sun'` or `'none'`. An area/spot key belongs in `lighting.lights[]` with `role:'key'`; the sun is not automatically detected by `readLookDevContract()`.

## Master / Key / Child Continuity

1. Build and approve the widest **Master** contract first. Save the complete normalized JSON, including `shot`, `camera`, `environment`, `lighting`, `render` and `qa`.
2. Test that exact rig on adjacent angles. Derive a **Key** contract by changing the camera and the smallest motivated rim/fill/practical adjustment needed for that angle.
3. Derive **Child** coverage by changing camera/render cost only. Record any exception that changes sun direction, exposure, palette, shadow softness or practical placement.
4. Reapply each saved full contract for comparison; the runtime does not maintain a linked Master hierarchy, shot database or per-camera light linking.
5. `readLookDevContract()` is a scene snapshot, not a hierarchy read: it normalizes `shot.role` to `'master'` and `lighting.primary` to `'none'`. Do not use those two values to infer the original shot's intent.
