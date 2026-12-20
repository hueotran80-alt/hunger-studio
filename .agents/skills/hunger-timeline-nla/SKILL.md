---
name: hunger-timeline-nla
description: Use for timeline edits, keyframe timing, F-curves, actions, clip overlap, strip blending, drivers or playback. Send skeleton changes to hunger-character-mocap.
---

# Keyframes, curves, NLA and drivers

External MCP tools include `studio_timeline_control`, `studio_animation_control`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Read timing and ownership

Inspect `timeline.status`. Record the frame rate, range, current frame and playback state. Resolve a unique target and property before writing. List keyframes, actions, NLA tracks and drivers for that channel. If an action or driver already owns it, isolate the source of motion first.

## Shape the motion

1. Mark the start, anticipation, contact and settle frames. Convert seconds using the actual frame rate. Keep the original endpoint convention when exporting.
2. Insert a key only on the intended property. Inspect `timeline.getCurve` and sample `timeline.evalCurve` on either side of the key. Check extrema between keys for overshoot and verify held poses stay still.
3. Test a strip in isolation and then with its neighbors. Compare the blend interval and root position at both boundaries. Inspect driver dependencies before changing an input. Avoid cycles or a driver fighting manually keyed motion.
4. Simplify a duplicate curve only after measuring its error at contacts and high-curvature regions. Compare both the value and direction of travel.

## Playback and handoff

Use `anim.clips` to discover playable clips. Scrub and play the same interval. Look for sliding contacts, abrupt rotations and one-frame pops, including at the loop boundary. Restore the playhead and previous playback state after inspection. Check unrelated tracks and verify a changed value after reload. For a skeleton confirm binding names with [rig checks](../hunger-character-mocap/SKILL.md). Report the exact frame range and any unverified export behavior.
