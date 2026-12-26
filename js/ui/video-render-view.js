
export const videoRenderViewMethods = {
  _buildDialog() {
    const backdrop = document.createElement('div');
    backdrop.id = 'video-render-backdrop';
    backdrop.className = 'vr-backdrop';
    backdrop.innerHTML = `

      <div class="vr-dialog" role="dialog" aria-modal="true" aria-labelledby="vr-dialog-title">
        <div class="vr-header">
          <div class="vr-header-left">
            <span class="vr-title" id="vr-dialog-title" data-i18n="panel.animation">Render Animation</span>
            <span class="vr-badge" id="vr-engine-badge">EEVEE · WebGL + Rust Video Kernel</span>
            <span class="vr-shortcut-pill">Ctrl+F12</span>
          </div>
          <button type="button" class="vr-close-btn" id="vr-btn-close" title="Close (Esc)">✕</button>
        </div>

        <div class="vr-body">
          <!-- LEFT: Render Result Preview & Player -->
          <div class="vr-preview-col">
            <div class="vr-stage" id="vr-stage">
              <div class="vr-overlay-pill">
                <span class="vr-pill" id="vr-pill-left"><span data-i18n="panel.ready">Ready</span></span>
                <span class="vr-pill" id="vr-pill-right">1280×720 · 30 FPS</span>
              </div>
              <div class="vr-stage-empty" id="vr-stage-empty">
                <strong>Blender-Style Animation Render Studio</strong>
                Click <b>Preview Frame</b> to inspect lighting & camera, or <b>Render Animation</b> to export deterministic video with Rust WASM acceleration.
              </div>
              <canvas id="vr-preview-canvas"></canvas>
              <video id="vr-result-video" controls loop muted playsinline></video>
            </div>

            <div class="vr-progress-wrap">
              <div class="vr-progress-track">
                <div class="vr-progress-fill" id="vr-progress-fill"></div>
              </div>
              <div class="vr-status-line" id="vr-status-line" role="status">
                <span id="vr-status-text"><span data-i18n="panel.readyAnimation">Ready to render timeline animation.</span></span>
                <span id="vr-status-metrics"></span>
              </div>
            </div>

            <div class="vr-actions">
              <button type="button" class="vr-btn" id="vr-btn-preview" title="Render current frame only with selected settings" data-i18n="panel.previewFrame">Preview Frame</button>
              <button type="button" class="vr-btn primary" id="vr-btn-start" data-i18n="panel.animation">Render Animation</button>
              <button type="button" class="vr-btn danger" id="vr-btn-cancel" disabled data-i18n="panel.cancel">Cancel</button>
              <button type="button" class="vr-btn success" id="vr-btn-download" hidden data-i18n="panel.download">Download</button>
            </div>
          </div>

          <!-- RIGHT: Blender Render & Output Properties -->
          <div class="vr-props-col">
            <!-- 1. Render Engine -->
            <div class="vr-card">
              <div class="vr-card-title">
                <span data-i18n="panel.properties">Render Properties</span>
                <span id="vr-wasm-badge" style="color:var(--semantic-ok);font-weight:600;">Rust WASM SIMD128</span>
              </div>

              <div class="vr-field">
                <label for="vr-engine" data-i18n="panel.engine">Render Engine</label>
                <select id="vr-engine" class="vr-select">
                  <option value="raster">EEVEE · WebGL Look-Dev (Fastest · Zero-Copy GPU)</option>
                  <option value="webgpu">Cycles X · WebGPU + Rust BVH (QMC · BSDF v2 · HDRI MIS · SVGF)</option>
                  <option value="rust">Cycles · Rust CPU Path Tracer (WASM Multi-Thread + SAB)</option>
                </select>
              </div>

              <!-- EEVEE Look-Dev Options -->
              <div id="vr-eevee-opts">
                <div class="vr-field">
                  <label for="vr-post-preset">Look-Dev Quality (Post-Processing)</label>
                  <select id="vr-post-preset" class="vr-select">
                    <option value="fast">Fast (Direct PBR, No Post)</option>
                    <option value="studio" selected>Studio (GTAO + Bloom + AgX)</option>
                    <option value="cinematic">Cinematic (GTAO + Bloom + DOF + AgX)</option>
                  </select>
                </div>
              </div>

              <!-- Cycles (Rust WASM) Options -->
              <div id="vr-cycles-opts" style="display:none;">
                <div class="vr-grid-3">
                  <div class="vr-field">
                    <label for="vr-rust-samples" data-i18n="panel.samples">Samples (SPP)</label>
                    <select id="vr-rust-samples" class="vr-select">
                      <option value="1">1 (Draft · Architectural 1080p→4K)</option>
                      <option value="2">2 (Quality · 4K TSR)</option>
                      <option value="4">4 (Ultra-Fast Draft)</option>
                      <option value="8" selected>8 (Fast + Temporal)</option>
                      <option value="16">16 (Standard)</option>
                      <option value="32">32 (High)</option>
                      <option value="64">64 (Production)</option>
                      <option value="128">128 (Ultra)</option>
                    </select>
                  </div>
                  <div class="vr-field">
                    <label for="vr-rust-bounces" data-i18n="panel.maxBounces">Max Bounces</label>
                    <input type="number" id="vr-rust-bounces" class="vr-input" min="1" max="12" value="5">
                  </div>
                  <div class="vr-field">
                    <label for="vr-rust-threads" data-i18n="panel.threads">CPU Threads</label>
                    <select id="vr-rust-threads" class="vr-select">
                      <option value="0" selected data-i18n="panel.automatic">Auto</option>
                      <option value="1">1</option>
                      <option value="2">2</option>
                      <option value="4">4</option>
                      <option value="8">8</option>
                    </select>
                  </div>
                </div>
                <div class="vr-grid-2">
                  <div class="vr-field">
                    <label for="vr-rust-tonemap" data-i18n="panel.color">Color Management</label>
                    <select id="vr-rust-tonemap" class="vr-select">
                      <option value="agx" selected>AgX (Blender 4.x)</option>
                      <option value="aces">ACES Filmic</option>
                      <option value="neutral">Khronos Neutral</option>
                      <option value="linear">Linear</option>
                    </select>
                  </div>
                  <div class="vr-field">
                    <label for="vr-rust-look">AgX Look (OCIO)</label>
                    <select id="vr-rust-look" class="vr-select">
                      <option value="base" selected>None (Base)</option>
                      <option value="punchy">Punchy</option>
                      <option value="medium-high">Medium High Contrast</option>
                      <option value="high-contrast">High Contrast</option>
                      <option value="low-contrast">Low Contrast</option>
                    </select>
                  </div>
                </div>
                <div class="vr-field">
                  <label for="vr-rust-shutter"><span>Motion Blur Shutter (Camera + Object)</span><span id="vr-shutter-val">0.00</span></label>
                  <input type="range" id="vr-rust-shutter" min="0" max="1" step="0.05" value="0">
                </div>
                <div class="vr-inline-row">
                  <label class="vr-check-row"><input type="checkbox" id="vr-rust-denoise" checked> SVGF Denoise (Rust)</label>
                  <label class="vr-check-row"><input type="checkbox" id="vr-rust-temporal" checked> Temporal Anti-Flicker</label>
                </div>
                <div class="vr-field" id="vr-webgpu-upscale-wrap" style="margin-top:6px;">
                  <label for="vr-4k-profile" data-i18n="panel.profile">WebGPU 4K Quick Profile</label>
                  <select id="vr-4k-profile" class="vr-select" style="margin-bottom:6px;">
                    <option value="custom" selected data-i18n="panel.customProfile">Custom</option>
                    <option value="opt_a3">Opt A3 — iGPU (720p→4K 3× TSR · 2 spp)</option>
                    <option value="opt_a1" data-i18n="panel.architectureProfile">Opt A1 — Architecture (1080p→4K 2× TSR · 1 spp)</option>
                    <option value="opt_a2" data-i18n="panel.studio">Opt A2 — Studio M3/dGPU (1080p→4K 2× TSR · 2 spp)</option>
                  </select>
                  <label for="vr-upscale">WebGPU 4K TSR / EASU+RCAS Upscaling</label>
                  <select id="vr-upscale" class="vr-select">
                    <option value="auto" selected>Auto (Adaptive by GPU Tier)</option>
                    <option value="tsr_3x">Opt A3 · 3× TSR (720p→4K · 0.33×)</option>
                    <option value="tsr_2x">Opt A1/A2 · 2× TSR (1080p→4K · 0.50×)</option>
                    <option value="performance">Performance (0.50× TSR)</option>
                    <option value="balanced">Balanced (0.58× TSR)</option>
                    <option value="quality">Quality (0.67× TSR)</option>
                    <option value="off">Native · No upscaling (1.00×)</option>
                  </select>
                </div>
              </div>

              <label class="vr-check-row" id="vr-transparent-wrap">
                <input type="checkbox" id="vr-transparent">
                <span>Film → Transparent Background (PNG Sequence / WebM)</span>
              </label>
            </div>

            <!-- 2. Camera, Dimensions & Frame Range -->
            <div class="vr-card">
              <div class="vr-card-title">
                <span>Dimensions & Timeline</span>
                <span id="vr-summary-tag" style="color:var(--accent-primary);font-variant-numeric:tabular-nums;">101f · 3.37s</span>
              </div>

              <div class="vr-grid-2">
                <div class="vr-field">
                  <label for="vr-camera">Render Camera</label>
                  <select id="vr-camera" class="vr-select"></select>
                </div>
                <div class="vr-field">
                  <label for="vr-res-preset">Resolution Preset</label>
                  <select id="vr-res-preset" class="vr-select">
                    <option value="720p" selected>1280×720 (HD 16:9)</option>
                    <option value="1080p">1920×1080 (Full HD 16:9)</option>
                    <option value="4k">3840×2160 (4K UHD · WebGPU)</option>
                    <option value="vertical-1080">1080 × 1920 (Vertical 9:16)</option>
                    <option value="vertical-720">720×1280 (9:16 Vertical HD)</option>
                    <option value="square-1080">1080×1080 (1:1 Square)</option>
                    <option value="480p">854×480 (480p Draft)</option>
                    <option value="viewport">Match Viewport</option>
                    <option value="custom">Custom…</option>
                  </select>
                </div>
              </div>

              <div class="vr-grid-3">
                <div class="vr-field">
                  <label for="vr-width">Width (px)</label>
                  <input type="number" id="vr-width" class="vr-input" min="16" max="1920" step="2" value="1280">
                </div>
                <div class="vr-field">
                  <label for="vr-height">Height (px)</label>
                  <input type="number" id="vr-height" class="vr-input" min="16" max="1920" step="2" value="720">
                </div>
                <div class="vr-field">
                  <label for="vr-scale-pct">Scale %</label>
                  <select id="vr-scale-pct" class="vr-select">
                    <option value="25">25% (Fast Test)</option>
                    <option value="50">50% (Half)</option>
                    <option value="75">75%</option>
                    <option value="100" selected>100% (Full)</option>
                  </select>
                </div>
              </div>

              <div class="vr-grid-3">
                <div class="vr-field">
                  <label for="vr-start" data-i18n="panel.start">Start Frame</label>
                  <input type="number" id="vr-start" class="vr-input" min="0" max="10000" value="0">
                </div>
                <div class="vr-field">
                  <label for="vr-end" data-i18n="panel.end">End Frame</label>
                  <input type="number" id="vr-end" class="vr-input" min="0" max="10000" value="100">
                </div>
                <div class="vr-field">
                  <label for="vr-step" data-i18n="panel.step">Frame Step</label>
                  <input type="number" id="vr-step" class="vr-input" min="1" max="30" value="1">
                </div>
              </div>

              <div class="vr-inline-row" style="margin-top:6px;">
                <select id="vr-fps" class="vr-select" style="width:105px;">
                  <option value="24">24 FPS</option>
                  <option value="25">25 FPS</option>
                  <option value="30" selected>30 FPS</option>
                  <option value="60">60 FPS</option>
                </select>
                <button type="button" class="vr-btn sm" id="vr-btn-sync-tl">Sync Timeline</button>
                <button type="button" class="vr-btn sm" id="vr-btn-fit-kf">Fit Keyframes</button>
                <label class="vr-check-row" style="margin-left:auto;">
                  <input type="checkbox" id="vr-turntable"> Turntable 360°
                </label>
              </div>

              <div id="vr-physics-row" class="vr-inline-row" style="display:none;margin-top:6px;padding-top:6px;border-top:1px solid var(--border-base);">
                <label class="vr-check-row"><input type="checkbox" id="vr-step-physics"> Step Rapier Physics during render</label>
                <button type="button" class="vr-btn sm" id="vr-btn-bake-physics">Bake to Timeline</button>
              </div>
            </div>

            <!-- 3. Output Format, Audio & Metadata Burn-In -->
            <div class="vr-card">
              <div class="vr-card-title"><span>Output, Audio & Metadata (Rust Kernel)</span></div>
              <div class="vr-cap-bar" id="vr-cap-bar">Checking browser WebCodecs capabilities…</div>

              <div class="vr-grid-2">
                <div class="vr-field">
                  <label for="vr-format">File Format</label>
                  <select id="vr-format" class="vr-select">
                    <option value="mp4" selected>MP4 · H.264 + AAC (Universal)</option>
                    <option value="webm">WebM · VP9/VP8 + Opus (Open Web)</option>
                    <option value="png-sequence">PNG Sequence (.zip · Lossless/Alpha)</option>
                  </select>
                </div>
                <div class="vr-field" id="vr-quality-field">
                  <label for="vr-quality">Encoding Quality</label>
                  <select id="vr-quality" class="vr-select">
                    <option value="draft">Draft (Fast / Small)</option>
                    <option value="standard" selected>Standard (Balanced)</option>
                    <option value="high">High (Sharp Web)</option>
                    <option value="master">Master (Studio Bitrate)</option>
                  </select>
                </div>
              </div>

              <div class="vr-field">
                <label for="vr-filename">Output Filename</label>
                <input type="text" id="vr-filename" class="vr-input" value="animation_render" placeholder="animation_render">
              </div>

              <!-- Audio Track -->
              <div id="vr-audio-section" style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-base);">
                <div class="vr-inline-row">
                  <input type="file" id="vr-audio-input" accept="audio/*,video/*" hidden>
                  <button type="button" class="vr-btn sm" id="vr-btn-audio">Attach Audio / Music…</button>
                  <button type="button" class="vr-btn sm" id="vr-btn-mocap-audio" style="display:none;">Use Mocap Audio</button>
                  <button type="button" class="vr-btn sm" id="vr-btn-audio-clear" style="display:none;">✕</button>
                  <span id="vr-audio-label" class="vr-hint" style="margin:0;">No audio track</span>
                </div>
              </div>

              <!-- Metadata Burn-In Stamp & Look Grade (Rust video_kernel.wasm) -->
              <div style="margin-top:8px;padding-top:6px;border-top:1px solid var(--border-base);">
                <div class="vr-inline-row" style="justify-content:space-between;">
                  <label class="vr-check-row">
                    <input type="checkbox" id="vr-metadata-burnin">
                    <span>Burn-In Metadata Stamp (Frame · Timecode · Camera)</span>
                  </label>
                  <select id="vr-metadata-pos" class="vr-select" style="width:92px;">
                    <option value="bottom" selected>Bottom</option>
                    <option value="top">Top</option>
                  </select>
                </div>
                <div class="vr-grid-3" style="margin-top:6px;">
                  <div class="vr-field">
                    <label for="vr-exposure"><span>Exposure</span><span id="vr-exp-val">1.0</span></label>
                    <input type="range" id="vr-exposure" min="0.3" max="2.5" step="0.05" value="1.0">
                  </div>
                  <div class="vr-field">
                    <label for="vr-contrast"><span>Contrast</span><span id="vr-con-val">1.0</span></label>
                    <input type="range" id="vr-contrast" min="0.5" max="1.8" step="0.05" value="1.0">
                  </div>
                  <div class="vr-field">
                    <label for="vr-vignette"><span>Vignette</span><span id="vr-vig-val">0.0</span></label>
                    <input type="range" id="vr-vignette" min="0" max="0.8" step="0.05" value="0">
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);
    this._backdrop = backdrop;
    this._bindDialogEvents();
  },
};
