---
name: hunger-harness-governor
description: >-
  Project governor enforcing Harness² recursive discipline (Propose->Probe->Compose),
  Obsidian persistent memory (Router-First, zero memory loss), 1-Track-Only scope,
  subagent restraint, and strict token/file-size budgets in web-blender-studio.
  Use at the start/end of multi-step work or when modifying skills, rules, or docs.
  Do not use for trivial 1-line Q&A that touches no files.
---

# Hunger Harness² & Token Governor

## 1. Zero-Memory-Loss Boot (Obsidian + Repo)
1. Read `/Users/trantuan/Documents/ObsidianVault/00_MEMORY_ROUTER.md` (`<=40` lines).
2. Follow only needed links: `02_Projects/Web_Blender_Studio/00_Overview.md`, `01_Subsystems_Map.md`, `03_Harness2_Lessons.md`, and the latest entry in `02_Session_Logs.md`.
3. Read only the relevant section of `AUDIT.md` (Checkpoint + active Track IDs) — never read the full 39 KB file unless auditing all tracks.

## 2. Harness² Dual-Level Loop
- **Task-Level (Propose -> Probe -> Compose):**
  - *Propose* the smallest, simplest change (`<=500` lines for any new/refactored file; delete dead/duplicate code before adding).
  - *Probe* with real headless commands (`node --import ./tests/three-resolve-hooks.mjs ...`, `.venv/bin/python -m unittest ...`, `cargo test`, `npm run check:docs`).
  - For asynchronous media, pause the real decoder, use the visible cancel/remove/clear controls, resume and assert zero additional frames at the receiver after an audio barrier. Check both dev and built assets. Exercise explicit server denial, late pickers, partial sends, and continuous PCM under bounded drain. See `tests/track4/probes_track49b_browser.mjs` and `tests/track4/helpers_track49b.mjs`.
  - *Compose* only verified wins; discard unverified speculative refactors.
- **Harnessing-Level (Cross-Session Memory):**
  - Save durable root causes, invariants, and traps into Obsidian (`03_Harness2_Lessons.md` & `02_Session_Logs.md`) using `ADD / UPDATE / NOOP` (`SOP_Memory.md`).
  - **Hard Guards:** Never copy `AUDIT.md` counters/checkboxes into Obsidian; never store API keys, tokens, or `.env`/`ai_config.json` secrets.

## 3. 1-Track-Only & Token Budget
- Work strictly inside the active Track (`Track 0 -> Track 5` in `roadmap_web_saas.md`); do not spawn out-of-track features.
- **Monolith Read-Guard:** Never full-read files `>500` lines (`inspector.js`, `edit-mode.js`, `rig-system.js`, `export-import.js`, `rapid-api.js`, `ai-copilot.js`, `mocap-ui.js`, `server.py`). Always grep first, then `read_file` targeted `StartLine..EndLine` ranges.
- **Progressive Disclosure:** Load only the 1 `hunger-*` skill matching the active Track. Recommend `/compact` when session history grows heavy.

## 4. Subagent Restraint Policy
- Prefer direct targeted `grep`/`read_file` for single-Track edits (0 subagent overhead).
- Invoke `research` subagent only for broad multi-subsystem surveys (`>5` files across distinct modules); cap sibling count and scope strictly so subagents never overlap.
- Pass `Model: "flash"` for `browser` or lightweight read tasks; keep `inherit` only for complex code/architecture work.

## 5. Mandatory Session-End Handoff
1. Update affected `AUD-*` rows (`[x]` only with date + command + `PASS`), `## 0. Session Checkpoint`, and `## 1. Bộ đếm` in `AUDIT.md`.
2. Append a concise `UPDATE` entry to Obsidian `02_Session_Logs.md` if durable decisions/fixes occurred.
3. Run `npm run check:docs` and confirm exit code `0`.
