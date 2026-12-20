---
name: hunger-sculpt-polypaint
description: Use for clay blocking, voxel remeshing, sculpt strokes, painted vertices or checking a sculpt from several views. Route texture stacks to hunger-paint-bake.
---

# Sculpt form and vertex color

External MCP tools include `studio_sculpt_control`, `studio_paint_control`, `studio_inspect_visual`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Establish scale and form

Read `sculpt.diagnose` on the explicit mesh. Record the bounds, vertex count and triangle count. For a new form build a few overlapping volumes with a shared scale. Inspect the front and side outlines before fusing. Keep a copy of the source before remeshing, especially for rigged or UV-mapped input. A changed vertex order can invalidate weights and correspondence.

## Work from large to small

1. Block the largest mass, tilt and negative spaces. Compare landmark height divided by total height with the reference. Correct the silhouette before adding folds.
2. Check that the smallest intentional gap spans several voxels. Remesh a duplicate and compare the gaps, rim thickness and underside. Undo if a gap seals or two fingers fuse.
3. Smooth only the intended area. Inspect a neutral rough surface under a grazing light. If ripples move with the camera, check normals and lighting before carving them into the form.
4. Test a short `sculpt.strokePaths` pass. Keep the same target for subsequent strokes. Recheck bounds after shrinkwrap and inspect the back for a projection onto the opposite side.

## Color and evidence

Use `paint.strokePaths` on a sufficiently dense mesh. Check vertex colors with neutral lighting and compare against the material with colors disabled. A shadow in the reference is weak evidence for a dark pigment. Use `observe.inspectSheet` for a matched turnaround and a close-up. Report any underside or occluded region you could not inspect. For a UV texture handoff use [texture layers](../hunger-paint-bake/SKILL.md).
