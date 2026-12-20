---
name: hunger-edit-modifiers
description: Use for mesh vertices, faces, edge loops, seams, bevels, subdivision and non-destructive modifier order. Use hunger-parametric-cad for exact B-Rep edges.
---

# Component edits and modifier stacks

External MCP tools include `studio_edit_control`, `studio_modifier_control`. Check the live schema before calling. Dotted methods below refer to the Agent API. For isolated scripts consult [host parity](../hunger-orchestrator/references/api-parity.md).

## Pin identity and topology

Read `edit.status`, `modifier.types` and `modifier.list`. Identify the mesh and check whether its geometry is shared. Record the current stack, enabled flags, UV channels and scale. Use [engineering CAD](../hunger-parametric-cad/SKILL.md) when a manufacturing feature must survive a STEP round trip.

## Choose a reversible operation

1. Enter edit mode for the chosen mesh. Select the intended component kind and inspect the count. Stop on an empty selection. For a recessed panel, inset the selected face and verify the rim before extrusion.
2. Inspect winding, open boundaries, overlapping faces and corner poles. Re-select after every topology change. Component indices can move after a loop cut, merge or dissolve.
3. Mark the intended seam and run a checker test. Avoid welding across a UV or hard-normal split without approval. Preserve the unmodified source before changing a skinned mesh.
4. Prefer an adjustable modifier while dimensions are uncertain. Test bevel width on the narrowest corner. Compare the wireframe and highlights with subdivision before and after bevel. Query the stack again after reordering or toggling.

## Verify persistence

Keep the base geometry and evaluated mesh distinct. Compare silhouette, boundaries and UV continuity at two distances. Bake only after approval. Check Undo and Redo against the original base, stack order, seam marks and object identity. A matching face count alone cannot establish that the source is recoverable. Recheck triangle cost with [scene diagnostics](../hunger-runtime-budget-agent/SKILL.md).
