---
name: hunger-physics-rapier
description: Use for rigid bodies, colliders, hinges, fixed joints, limits, motors and baking simulated motion into timeline keys.
---

# Rapier bodies, constraints and baked motion

External MCP tools include `studio_physics_control`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Establish a controlled scene

Check `physics.status` for availability, initialization, gravity and playback. Record the start transforms, frame rate and ground setting. Use meters and Y up. Check whether a parent transform changes world scale. Pause the timeline before editing initial conditions.

## Solve a small case first

1. Name the fixed support and dynamic body. Inspect collider dimensions and center offsets. Avoid starting with intersecting colliders. Step briefly with no motor and watch the free direction of travel.
2. Read `physics.listJoints` before creating another constraint. Choose a revolute joint for a hinge or a fixed joint for a rigid link. Express the same world pivot in both local frames. Check that the transformed anchors coincide and axes align.
3. Set limits before increasing motor strength. Test both ends of travel. If a body jitters, inspect overlapping colliders, conflicting constraints and the time step before adding damping.
4. Reset to the recorded start state. Run a short repeatable sequence with `physics.step`. Compare the contact frame, drift of the support and distance between anchors. An available engine can still be uninitialized.

## Bake and verify

Set the explicit range and target bodies before `physics.bake`. Check existing keys before replacing them. Inspect start, impact and rest frames with the live solver stopped. Compare angular continuity through a half turn and watch for a jump of a full revolution. Inspect the resulting [timeline curves](../hunger-timeline-nla/SKILL.md) and verify Undo restores the previous tracks. Report any simulation features that cannot be reproduced by baked transforms.
