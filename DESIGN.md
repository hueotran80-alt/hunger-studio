# DESIGN.md — Hunger 3D Studio (Pure Blender 4.5 / 5.0 Standard)

## 1. Design Read & Calibrated Dials

Hunger 3D Studio is a commercial, browser-native 3D DCC for modeling, parametric CAD, rigging, AI video-to-3D motion capture, physics, and WebGPU path tracing. The UI follows **one single canonical design system: Blender 4.5 / 5.0 Dark** — optically neutral charcoal surfaces so PBR albedo, roughness, HDRI reflections, and viewport silhouettes remain uncolored by chrome.

| Dial | Value | Meaning |
| --- | :---: | --- |
| `DESIGN_VARIANCE` | `2` | Disciplined, symmetrical DCC region layout; predictable muscle memory over marketing novelty. |
| `MOTION_INTENSITY` | `2` | Instant tactile feedback (no heavy box-shadow animations or viewport layout thrashing). |
| `VISUAL_DENSITY` | `8` | High-density technical workspace with tabular numerals and crisp `1px` region gutters. |

## 2. Single-Owner Styling Architecture

Every visual rule lives once in its authoritative stylesheet — **no multi-layer override sheets** and **no `!important` warfare**:

- `css/design-tokens.css` — Color tokens (4 WCAG themes), density tokens, typography, radii, z-index layers, safe-area vars.
- `css/dockview-studio.css` — Dockview outer layout bridge mapped directly to `design-tokens.css` (`1px` Blender area gutters).
- `css/blender-theme.css` — All native Blender chrome, topbar, T-panel, viewport header/overlays, Outliner, vertical Properties rail, bottom status bar, and fluid tablet/phone layouts.
- `css/copilot.css` — Native Blender-style docked/fullscreen/sheet AI Copilot panel using `design-tokens.css` only.
- `css/studio-shell.css` — Preact/React Preferences & Command Palette modal shell.

Deprecated override layer `css/studio-redesign.css` (53 `!important` overrides) is permanently removed.

## 3. Color System (4 WCAG-Verified Themes)

### Default Theme: `blender-classic` (Blender 4.5 / 5.0 Dark)

| Role | Token | Hex | Purpose |
| --- | --- | --- | --- |
| Viewport Canvas | `--surface-canvas` | `#181818` | 3D canvas backdrop & deepest wells |
| Chrome Bar | `--surface-0` | `#202020` | Topbar, viewport header, bottom status bar, opaque overlays |
| Region Surface | `--surface-1` | `#282828` | T-panel, Outliner, Properties body, Copilot body |
| Elevated Panel | `--surface-2` | `#303030` | Active tabs, topbar buttons, raised headers |
| Hover / Widget | `--surface-3` | `#383838` | Hover state, raised controls |
| Input Well | `--surface-input` | `#1d1d1d` | Numeric scrub wells, search inputs, chat composer |
| Region Gutter | `--border-dark` | `#161616` | Crisp `1px` Blender region separators |
| Control Border | `--border-base` | `#222222` | Subtle card & widget borders |
| Raised Border | `--border-strong` | `#404040` | Interactive button borders, modal frames |
| Primary Text | `--text-primary` | `#e6e6e6` | Active labels, statistics values |
| Secondary Text | `--text-secondary` | `#b3b3b3` | Inactive tabs, property labels |
| Muted Text | `--text-muted` | `#a1a1a1` | Shortcuts, subtle hints |
| Primary Accent | `--accent-primary` | `#4772b3` | Blender Blue (active tools, primary Export button, active tab underline) |
| Accent Hover / Active | `--accent-hover` / `--accent-active` | `#4069a6` / `#3a609c` | Interactive blue states (`>= 4.5:1` hover contrast with `#ffffff`) |
| Secondary Accent | `--accent-secondary` | `#e28522` | Blender Orange (Outliner selection stripe & viewport object highlight) |
| On-Accent Text | `--text-on-accent` | `#ffffff` | Contrast `>= 4.5:1` on `#4772b3` |

### Additional Themes (Exact `THEME_IDS` Order Preserved)

1. `studio-graphite` — Alternate warm graphite/amber dark palette.
2. `blender-classic` — **Default** pure Blender 4.5 / 5.0 Dark palette.
3. `obsidian-high-contrast` — WCAG AAA (`>= 7:1` contrast) pure dark palette.
4. `daylight-studio` — Clean light studio palette (`#eef0f4` / `#ffffff`, `#2563eb` accent, dark green connected MCP badge).

## 4. Typography, Spacing & Radius Scale

- **UI Sans:** `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` (crisp Vietnamese diacritics & macOS subpixel rendering).
- **Monospace / Readouts:** `"JetBrains Mono", Consolas, "Courier New", monospace` with `font-variant-numeric: tabular-nums` (`.tabular-nums`).
- **Radii:**
  - `--radius-widget: 3px` — Buttons, tabs, inputs, tool icons, skill pills, quick prompts, overlays.
  - `--radius-popover: 4px` — Dropdown menus, popovers, FAB button.
  - `--radius-dialog: 6px` — Modals and floating dialogs.
- **Densities:** `compact` (`22px` row), `comfortable` default (`26px` row), `spacious` (`32px` row).

## 5. Layout Regions & Chrome Contract

- **Topbar (`.blender-header`):**
  - Ultrawide desktop (`>= 1700px`): **single row**, `30–34px` height (`var(--b-header-height)`), flat `22px` uniform controls (`Search`, `AI Copilot`, `Preferences`, `EN/VI`, `Feedback`, Budget chip, subtle Blender Blue `Export`). Legacy header numeric stats (`Objects / Verts / Faces / FPS / Frame`) are hidden in favor of the viewport overlay and status bar.
  - Standard desktop (`861px–1699px`): wraps `.workspace-tabs` cleanly to row 2 so all 7 tabs + `+` remain 100% unclipped in both `EN` and `VI` (verified at `1280×720` and `1440×900`).
- **Left T-Panel (`.blender-toolbar`):** Flat docked `36–44px` vertical rail (`border-right: 1px solid var(--border-dark)`), zero floating drop shadow or outer margin.
- **Viewport Sub-Header (`.viewport-header`):** Shading cluster including 1-click Blender Solid Clay `No Shader` toggle (`#btn-toggle-no-shader`) and horizontally scrollable `#edit-mode-selector-group`.
- **Top-Left Info & Blender Statistics (`#viewport-stats-overlay`):** Opaque `var(--surface-0)` plates with `contain: layout style paint`; shows `Objects / Vertices / Edges / Faces / Triangles` (`selected/total` in Edit Mode), toggleable via Overlays (`#check-viewport-stats`).
- **Right Sidebar (Outliner & Properties):** Desktop (`>= 861px`) uses Blender's authentic **32px vertical left Properties icon rail** (`.properties-category-tabs`) and subtle `2px` X/Y/Z axis stripes on transform scrub fields. Outliner selected row carries a `2px` Blender Orange (`var(--accent-secondary)`) left indicator.
- **Bottom Status Bar (`#studio-status-bar`):** Slim `22px` footer with interaction hints (desktop) and live topology stats (`contain: layout style paint`).
- **AI Copilot (`.blender-copilot-panel`):**
  - Desktop (`>= 861px`): sleek bottom-left floating panel (`left: 48px`, `bottom: 34px`, `clamp(360px, 28vw, 410px)`) — never covers Outliner, Properties, or right Bottom Dock.
  - Fullscreen (`.copilot-expanded`): full viewport below topbar and above status bar, centered `860px` reading & composer column.
  - Mobile/Tablet (`<= 860px`): slide-up sheet capped at `62dvh`.
  - Unclipped 5×3 skill tag grid (`.copilot-skills-bar`), soft pill single-row quick prompts (`.copilot-quick-prompts`), unified rounded composer card with borderless textarea and quiet monochrome icon actions.

## 6. Iconography & Anti-Patterns

- **Iconography:** Monochrome `14–16px` inline SVGs (`fill="none"`, `stroke="currentColor"`, `stroke-width="1.6"`, round caps/joins).
- **Explicit Bans:**
  - **Zero emojis** in pro UI chrome (topbar, Copilot header, skill pills, quick prompt chips, composer buttons, placeholders, FAB).
  - **Zero stacked CSS override sheets** or `!important` warfare across stylesheets.
  - **Zero Spline/C4D/Cursor color mashups** (no loud orange CTA pills fighting Blender Blue chrome).
  - **Zero fixed-frame mobile blockers** (every control remains reachable and unclipped at `360×800`, `390×844`, `860×720`, `1280×800`, and `1440×900`).
  - **Zero semi-transparent `.viewport-info-tag`** backgrounds (strictly opaque RGB for `>= 4.5:1` contrast).

## 7. Fluid Responsive Breakpoints

| Breakpoint | Layout Behavior |
| --- | --- |
| `>= 1700px` | 1-row topbar, Dockview outer layout + BSP 3D areas, vertical Properties icon rail, docked right Copilot. |
| `861px–1699px` | 2-row header wrap (all 7 tabs + `+` unclipped in EN/VI), Dockview outer layout, vertical Properties rail, docked right Copilot. |
| `601px–860px` | Native drawers (Dockview suspended), `#sidebar-right` keeps `top: var(--b-header-actual-height, var(--b-header-height))`, horizontal Properties tabs, single-row scrollable `.viewport-header`, slide-up Copilot sheet (`62dvh`). |
| `<= 600px` | 2-row CSS Grid phone header (`<= 80px`), hides secondary header badges (`Feedback`, `Search`, Budget, MCP), single-row viewport header (`<= 40px`), collapsible left T-panel (`#btn-mobile-tools`), `>= 72%` unobstructed viewport, `0px` horizontal overflow, compact `V · E · F · T` status bar. |
| `pointer: coarse` | Minimum `40px` hit target on `.mobile-drawer-toggle` and `.blender-toolbar .tool-btn`. |
