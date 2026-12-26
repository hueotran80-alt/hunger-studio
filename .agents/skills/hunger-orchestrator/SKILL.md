---
name: hunger-orchestrator
description: Plan Hunger 3D Studio work across modeling, scenes, animation edits, lighting and delivery. Select specialists by the requested change and preserve existing assets.
---

# Hunger 3D Orchestrator

Start with the deliverable and the smallest change that can achieve it. Read the [Vietnamese production guide](../../../docs/track4/3D_WORKFLOW.md) for routing examples, Copilot commands and concrete acceptance checks. Keep the project profile outside shared skills and engine code.

## 1. Execution Environment & Capability Preflight
Before writing or running geometry code, identify the active execution target and respect its exact boundary:

| Target | Entry Point | Capabilities & Hard Limits |
| :--- | :--- | :--- |
| **Browser Main DSL** | `window.studio.*` (in-browser script/console host) | Probe for `studio.*` CAD, procedural PBR, `createSignTexture` (DOM canvas), `exportModel`, `renderVideo`, `Modifiers`, `simulationManager`, `SceneManager` Undo/Redo. |
| **Copilot Worker** | `js/ai/copilot-exec-worker.js` via `CopilotRuntime` | Isolated CSP Worker (`connect-src 'none'`, `worker-src 'none'`), mirrored `THREE` + `studio.*` CAD/Instancing/Budget + allowlisted LIVE commands (`LIVE_COMMAND_META`). **No DOM (`createSignTexture`), no `fetch`, no storage.** |
| **Agent Exec Worker** | `agent.exec()` / Remote MCP `studio_execute_dsl` | Isolated CSP Worker (`caps.features.execStudioMethods`) with `ALLOWED_NEW_NODE_TYPES` allowlist (`E_UNSUPPORTED` on unsupported `studio.*` methods or main-thread globals), UUID-keyed queued host commands (`applyProceduralPBR`, `boolean`, `exportModel`), early monotonic deadline. |
| **Structured Agent API** | `studio_agent_call` and domain MCP tools | Inspect live schemas, tool permissions and target IDs. Only `exec` enters the Agent Exec Worker. |
| **Headless QA / CLI** | `bash tests/run_all.sh`, headless Chromium CDP, headless Blender/Godot | Always prefer headless/CLI execution for verification, builds, and DCC import checks; never launch desktop GUI tools unless explicitly requested. |

### Mandatory Preflight Rules
1. Choose a delivery tier (`mobile`, `product`, or `architecture`) for the target device. The desktop HUD starts at `studio`, whereas `diag.budget()` defaults to `architecture`. Compare the same tier and roots. In the browser use `studio.inspectSceneBudget(root, {tier: 'studio'})` for a desktop subtree. Check the exposed schema before requesting a tier remotely.
2. Verify all required external `.glb` or texture URLs exist and pass provenance/size checks before scene mutation.
3. If a required capability or asset is unavailable, fail explicitly (`E_UNSUPPORTED`, `E_ASSET`, `E_PERMISSION`, `E_TX_CONFLICT`, `E_TIMEOUT`, `E_BUSY`) — **never** fabricate success or swallow required-asset errors in empty `catch (_) {}` blocks.
4. Keep Antigravity skills (`.agents/skills/hunger-*`) synchronized with the in-app Copilot skill engine (`js/ai/copilot-skills.js`) whenever new `studio.*` capabilities ship.

## 2. Choose the entry point

Inspect the scene tree, selected root, scale, existing tracks, shared data and output format. Record what must stay fixed. Use one primary specialist per pass. Add one supporting specialist for a real dependency. Reuse the approved measurements and previous checks between passes.

| Request | First pass | Advance when |
|---|---|---|
| Inspect or plan | Read scene and capability information. Use [budget and diagnostics](../hunger-runtime-budget-agent/SKILL.md) for concrete faults. | The cause, evidence and uncertain areas are clear. End here for read-only work. |
| Edit animation on an existing asset | Start at [timeline](../hunger-timeline-nla/SKILL.md). Inspect the actual motion source and neighboring frames before changing keys. | The intended property changes after a seek and playback. Preserve other channels and the original clip. |
| Edit an existing surface, shape or shot | Use the relevant row below. Snapshot the same view and time before editing. | The change is local and the baseline still matches outside the target. |
| Build from a brief or reference | Start with [project contract](../hunger-project-contract/SKILL.md). Include the moving parts, target camera, contact constraints, frame rate and delivery tier when applicable. | The main proportions, negative spaces and intended motion read in a low-cost preview. |

### Route by dependency

1. **Layout and geometry.** Establish scale, pivots, parenting, clearances and camera blocking first. Use [parametric CAD](../hunger-parametric-cad/SKILL.md) for measured forms and repeatable modules, [mesh edits](../hunger-edit-modifiers/SKILL.md) for topology or a modifier stack, and [sculpt](../hunger-sculpt-polypaint/SKILL.md) for organic shapes. Keep articulated pieces separate. Instance repeated static geometry with shared materials. Merge only after checking selection, bindings and export needs.
2. **Animation blocking.** Test extreme poses and camera visibility before detailed surfaces. Use [rigging](../hunger-character-mocap/SKILL.md) for deformation, IK and retargeting, [timing](../hunger-timeline-nla/SKILL.md) for keys, NLA, drivers and loops, or [physics](../hunger-physics-rapier/SKILL.md) for collision-driven motion. Verify baked motion with live simulation stopped. Skip this pass for stills without moving parts.
3. **Surfaces and shots.** Once topology is stable, use [PBR and UV](../hunger-surface-pbr/SKILL.md), [texture layers](../hunger-paint-bake/SKILL.md) for maps, or [shader graph](../hunger-shader-graph/SKILL.md) for node logic. Use [camera and lighting](../hunger-camera-look/SKILL.md) to check silhouettes, exposure and continuity on the delivery renderer. Return to the affected pass if a check fails.
4. **Verification.** Compare the same views and times. Recheck [scene cost](../hunger-runtime-budget-agent/SKILL.md) after expensive changes. For requested deliverables use [multi-view QA and delivery](../hunger-multizoom-qa-delivery/SKILL.md), reopen the actual output and report any limitations. Do not create additional exports or publish by default.

For each handoff record the target path and current ID, revision, changed properties, preserved data, tested views or frames, remaining uncertainty and next action. Resolve IDs again after reload.

## 3. Zero-Hardcode & Commercial Architecture Rules
- **0% Project Hardcoding:** Engine modules (`js/`, `index.html`, `dist/`) and the shared `.agents/skills/hunger-*` skills must remain 100% domain-agnostic and reusable across any architecture, product, mechanical, vehicle, or character domain.
- **Project Isolation:** Put single-project coordinates, palettes, asset lists, and reference shot matrices exclusively inside a thin Project Profile or JSON contract.
- **Atomic Undo Discipline:** Wrap multi-step destructive merges, instancing, and procedural material swaps so a single `Ctrl+Z` cleanly restores the scene without orphaned geometry or leaked GPU leases.

## External MCP workflow

`studio_list_agent_tools`, `studio_agent_call`, `studio_get_scene`, `studio_select_object`, `studio_clear_scene`, `studio_preferences`, `studio_community_list`. Check the live schema before use.

Host workflows use SKILL.md files. In-app Copilot uses [compact cards](../../../js/ai/copilot-skill-cards.js), up to three by default. Local Only uses a separate read-only prompt without cards. Preserve room for image and scene cues. Split broad prompts into separate passes. Never expose project governance as a user action. `studio_generate_3d` remains disabled. Confirm destructive operations according to the active host. See [host parity](references/api-parity.md).
