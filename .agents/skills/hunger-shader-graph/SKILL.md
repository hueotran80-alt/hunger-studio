---
name: hunger-shader-graph
description: Use for procedural shading, texture coordinates, TSL node graphs, ramps and shader compilation. Simple material calibration belongs to hunger-surface-pbr.
---

# Shader graph authoring

External MCP tools include `studio_shader_graph`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Inspect before wiring

Read `shader.listNodeTypes` and `shader.inspect`. Preserve the existing graph, material slot and input textures. Inspect supported sockets and defaults on this host. A graph on a shared material can change several objects. Confirm that scope before editing.

## Build a minimal graph

1. Start with a constant base color on `PrincipledBSDF` and route it to `MaterialOutput`. Use returned node IDs and socket names. Compile the smallest connected graph first.
2. Choose `UVMap` for authored UVs or `TextureCoord` for another coordinate source. Test a checker before tuning frequency. Add `ImageTexture`, `NoiseTexture` or `VoronoiTexture` one at a time.
3. Shape a scalar through `ColorRamp` or `Math`. Check both endpoints and inspect the mask as gray. Test `Mix` at zero and one. Use `Fresnel` or `LayerWeight` for view dependence. Feed height to `Bump` and normal data to `NormalMap`. Keep scalar and normal data linear.
4. Reject cycles and incompatible sockets. Run `shader.compile` and inspect the resulting material under fixed light. Save a known-good state before changing topology.

## Validate the consumer

Check persistence through `material.userData.shaderGraphJson` and a reload. A serialized graph alone proves neither rendering nor portability. Compare constant and procedural output on the intended renderer. For a delivery format without equivalent node support, obtain approval for a [baked texture](../hunger-paint-bake/SKILL.md) and re-import the artifact. Report any lost view-dependent effects.
