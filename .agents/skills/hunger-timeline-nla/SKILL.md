---
name: hunger-timeline-nla
description: Use for editing animation (chỉnh anim), retiming, keyframes, F-curves, actions, clip overlap, strip blending, drivers, loops or playback. Send skeleton changes to hunger-character-mocap.
---

# Keyframes, curves, NLA and drivers

External MCP tools include `studio_timeline_control`, `studio_animation_control`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Read timing and ownership

Inspect `timeline.status`. Record the frame rate, range, current frame and playback state. Resolve a unique target and property before writing. List keyframes, actions, NLA tracks and drivers for that channel. If an action or driver already owns it, isolate the source of motion first.

## Identify the writer before editing

- Use `timeline.listKeyframes(id)`, `timeline.listActions()`, `timeline.listNla(id)`, `timeline.listDrivers({agentId: id})` and `anim.clips(id)` as applicable. An available clip is not proof that it controls the playhead. For an attached clip check `getAttachedClip(object)` on the browser timeline if available.
- Inside `TimelineEngine.evaluate`, NLA runs first, then object and bone keys, attached clips, active camera turntable, and finally drivers. At full weight a normal attached clip overrides keys on the bound property. A vector track writes all three position axes, while `.position[x]` leaves the other axes alone. Compare the evaluated transform with the curve sample. Seek the same frame twice, then approach it from a neighbor. Expect identical poses for deterministic sources. If the intended key is hidden, isolate the clip in a copy before editing or baking.
- `anim.play` and `anim.seek` (seconds) control a preview mixer. The Agent API also has `anim.blend`, which is absent from the `studio_animation_control` action list. Verify persistent motion separately. Attaching a new clip to the same root replaces its current attachment. Keep the source.
- A reusable Action can be shared by several strips. To retime a single strip use `timeline.manageNla(id, {op: 'update_strip', trackId, stripId, patch})`. A strip may itself repeat. Isolate the intended repeat before changing its timing.
- Record auto-key and playback settings. Resolve a bone by its exact binding and confirm that its track exists. With bone-only tracks, auto selection can pick the first bone. An unknown bone can fall back to the object. Stop on ambiguous identity.

## Shape the motion

1. Mark the start, anticipation, contact and settle frames. Convert seconds using the actual frame rate. Keep the original endpoint convention when exporting.
2. Insert a key only on the intended property. Inspect `timeline.getCurve` and sample `timeline.evalCurve` on either side of the key. Check extrema between keys for overshoot and verify held poses stay still.
3. Test a strip in isolation and then with its neighbors. Compare the blend interval and root position at both boundaries. Inspect driver dependencies before changing an input. Avoid cycles or a driver fighting manually keyed motion.
4. Simplify a duplicate curve only after measuring its error at contacts and high-curvature regions. Compare both the value and direction of travel.

For a key move inspect the destination, then use `timeline.updateFCurve(id, {channel, frame, newFrame})` with `boneName` where applicable. Recheck sibling channels because interpolation can be shared on the same frame. For retiming by speed factor k > 0 around anchor A, map each time to A + (time − A) / k. Plan all destinations before writing, including collisions and strip overlaps. Preserve the source on a separate revision.

## Frame conventions

For timeline-attached clips local time in seconds is max(0, (frame − startFrame) / fps). Drivers receive time = frame / fps. Keep the timeline origin when exporting a subrange. Loop playback wraps at endFrame. Video export samples startFrame + i × frameStep through the last value at or below endFrame. A 72-frame cycle starting at 100 wraps at 172. Render frames 100 through 171 at step 1 for 3 seconds at 24 fps. A one-shot may need its final pose on the last encoded frame. Check the file and compare the two seam-adjacent frames.

## Playback and handoff

Scrub and play the same interval. Look for sliding contacts, abrupt rotations and one-frame pops, including at the loop boundary. Restore the playhead and previous playback state after inspection. Check unrelated tracks and verify a changed value after reload. For a skeleton confirm binding names with [rig checks](../hunger-character-mocap/SKILL.md). Report the exact frame range and any unverified export behavior.
