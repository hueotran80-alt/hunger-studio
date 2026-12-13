/**
 * Hunger 3D Studio — Remote Streamable HTTP MCP Endpoint (`/mcp`) & CLI REST Bridge
 *
 * Implements:
 *  1. CLI & local `studio_mcp.py` REST endpoints backed by `StudioBridgeHub` Durable Object:
 *     - `/api/bridge/ws` (WebSocket upgrade from browser tab)
 *     - `/api/agent/call`, `/api/agent/allowlist`, `/api/execute`, `/api/generate`,
 *       `/api/scene`, `/api/screenshot`, `/api/export`, `/api/select`, `/api/clear`
 *  2. Remote Streamable HTTP MCP server (`POST /mcp` JSON-RPC 2.0):
 *     - `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`
 *     - Exposes all 28 Hunger 3D Studio MCP tools directly over HTTPS!
 */

const SAFE_SESSION_RE = /^[A-Za-z0-9_-]{4,64}$/;
const PROXY_ALLOWLIST = new Set([
  'dl.polyhaven.org',
  'cdn.polyhaven.org',
  'cdn.polyhaven.com',
  'api.polyhaven.com',
  'raw.githubusercontent.com',
]);
const PROXY_RATE_BUCKETS = new Map();
const MAX_PROXY_REDIRECTS = 3;

function timingSafeEqualStr(a, b) {
  const ba = new TextEncoder().encode(String(a || ''));
  const bb = new TextEncoder().encode(String(b || ''));
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i += 1) diff |= (ba[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

function isIpLiteralOrPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(':')) return true; // IPv6 literal
  return false;
}

function validateProxyTargetUrl(rawUrl, baseUrl = undefined) {
  let parsed;
  try {
    parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: 'Invalid proxy URL' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    isIpLiteralOrPrivateHost(host) ||
    !PROXY_ALLOWLIST.has(host)
  ) {
    return { ok: false, status: 403, error: 'Host not in proxy allowlist' };
  }
  return { ok: true, url: parsed };
}

function isProxyCallerAuthorized(request, url, env, token) {
  const expectedToken = String(env?.STUDIO_BRIDGE_TOKEN || '').trim();
  if (expectedToken && token && timingSafeEqualStr(token, expectedToken)) {
    return true;
  }
  const fetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'same-origin') return true;
  const origin = request.headers.get('origin') || '';
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase() === url.host.toLowerCase();
    } catch {
      return false;
    }
  }
  const referer = request.headers.get('referer') || '';
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === url.host.toLowerCase();
    } catch {
      return false;
    }
  }
  return false;
}

async function checkProxyRateLimit(request, env, limit = 60) {
  const windowMs = 60_000;
  const ip = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'anon';
  const key = `proxy:${ip}`;
  const stub = getHubStub(env, '__ratelimit__');
  if (stub) {
    try {
      const resp = await stub.fetch(new Request('https://bridge.internal/rate-limit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, limit, windowMs }),
      }));
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        if (data && typeof data.allowed === 'boolean') return data.allowed;
      }
    } catch {
      // Fall back to isolate bucket if DO mock doesn't support /rate-limit
    }
  }
  const now = Date.now();
  let bucket = PROXY_RATE_BUCKETS.get(key);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    bucket = { windowStart: now, count: 0 };
  }
  bucket.count += 1;
  PROXY_RATE_BUCKETS.set(key, bucket);
  if (PROXY_RATE_BUCKETS.size > 4000) {
    for (const [k, b] of PROXY_RATE_BUCKETS) {
      if (now - b.windowStart >= windowMs) PROXY_RATE_BUCKETS.delete(k);
    }
  }
  return bucket.count <= limit;
}
const MOCAP_SAMPLES = Object.freeze([
  { id: 'shuffle', name: 'Shuffle Dance (shuffle_dance.mp4)', file: 'models/shuffle_dance.mp4', desc: 'Full-body shuffle dance routine (20s)' },
  { id: 'guitarist', name: 'Guitarist Motion (sample_human_motion.webm)', file: 'models/sample_human_motion.webm', desc: 'Upper body & guitar strumming motion (56s)' },
  { id: 'aerobics', name: 'Aerobics Workout (aerobics_exercise.webm)', file: 'models/aerobics_exercise.webm', desc: 'Full-body fitness squats and jumps (12s)' },
]);
const HUNYUAN_SAMPLES = Object.freeze([]);

const PBR_ARCHETYPES_CATALOG = Object.freeze({
  schemaVersion: 1,
  units: 'meters',
  colorConvention: 'colorLinear is linear RGB; baseColor is sRGB #rrggbb',
  defaults: {
    albedoPolicy: 'realtime',
    albedoSrgbRange: [30, 240],
    allowLayeredMetalness: false,
  },
  materials: {
    gold: { label: 'Gold', class: 'metal', baseColor: '#ffe496', colorLinear: [1.059, 0.773, 0.307], metalness: 1, ior: 1.5, roughnessByFinish: { polished: 0.15, satin: 0.25, weathered: 0.6 }, defaultFinish: 'satin', confidence: 'mixed' },
    copper: { label: 'Copper', class: 'metal', baseColor: '#f7cfbf', colorLinear: [0.932, 0.623, 0.522], metalness: 1, ior: 1.5, roughnessByFinish: { polished: 0.15, satin: 0.25, oxidized: 0.6 }, defaultFinish: 'satin', confidence: 'mixed' },
    iron: { label: 'Iron', class: 'metal', baseColor: '#c0bebb', colorLinear: [0.53, 0.513, 0.494], metalness: 1, ior: 1.5, roughnessByFinish: { polished: 0.1, brushed: 0.35, weathered: 0.6 }, defaultFinish: 'brushed', confidence: 'mixed' },
    steel: { label: 'Steel', class: 'metal', baseColor: '#dadada', colorLinear: [0.7, 0.7, 0.7], metalness: 1, ior: 1.5, roughnessByFinish: { polished: 0.1, brushed: 0.32, weathered: 0.6 }, defaultFinish: 'brushed', confidence: 'practice' },
    chrome: { label: 'Chromium', class: 'metal', baseColor: '#d3d8da', colorLinear: [0.654, 0.685, 0.701], metalness: 1, ior: 1.5, roughnessByFinish: { polished: 0.03 }, defaultFinish: 'polished', confidence: 'mixed' },
    concrete: { label: 'Concrete', class: 'dielectric', baseColor: '#bdbdbd', colorLinear: [0.51, 0.51, 0.51], metalness: 0, ior: 1.5, roughnessByFinish: { matte: 0.85, damp: 0.55 }, defaultFinish: 'matte', confidence: 'mixed' },
    porcelain: { label: 'Porcelain', class: 'dielectric', baseColor: '#e0e0dd', colorLinear: [0.745, 0.745, 0.723], metalness: 0, ior: 1.5, roughnessByFinish: { glazed: 0.2, unglazed: 0.7 }, defaultFinish: 'glazed', confidence: 'mixed' },
    nano_matte: { label: 'Ultra-matte laminate', class: 'dielectric', baseColor: '#d6d2ca', metalness: 0, ior: 1.5, roughnessByFinish: { matte: 0.7 }, defaultFinish: 'matte', requiresOverride: ['baseColor'], confidence: 'practice' },
    water: { label: 'Water', class: 'transmissive', baseColor: '#fbffff', colorLinear: [0.969, 0.996, 0.997], metalness: 0, ior: 1.333, transmission: 1, roughnessByFinish: { still: 0.02 }, defaultFinish: 'still', confidence: 'mixed' },
    glass: { label: 'Float glass', class: 'transmissive', baseColor: '#ffffff', colorLinear: [1, 1, 1], metalness: 0, ior: 1.52, transmission: 1, roughnessByFinish: { clear: 0 }, defaultFinish: 'clear', confidence: 'practice' },
    car_paint: { label: 'Coated car paint', class: 'coated', baseColor: '#c31e1e', metalness: 0, ior: 1.5, roughnessByFinish: { gloss: 0.3 }, defaultFinish: 'gloss', clearcoat: 1, clearcoatRoughness: 0.05, requiresOverride: ['baseColor'], confidence: 'practice' },
    skin: { label: 'Human skin base', class: 'organic', baseColor: '#e8beac', metalness: 0, ior: 1.4, roughnessByFinish: { natural: 0.5 }, defaultFinish: 'natural', unsupported: ['subsurface'], confidence: 'practice' },
    velvet: { label: 'Velvet', class: 'fabric', baseColor: '#24214f', metalness: 0, ior: 1.5, roughnessByFinish: { soft: 0.8 }, defaultFinish: 'soft', sheen: 0.5, sheenRoughness: 0.5, confidence: 'practice' },
    rubber: { label: 'Matte rubber', class: 'dielectric', baseColor: '#222428', metalness: 0, ior: 1.45, roughnessByFinish: { matte: 0.92 }, defaultFinish: 'matte', confidence: 'practice' },
    wood: { label: 'Varnished wood', class: 'dielectric', baseColor: '#8b5a2b', metalness: 0, ior: 1.5, roughnessByFinish: { matte: 0.65, varnished: 0.4 }, defaultFinish: 'varnished', clearcoat: 0.25, clearcoatRoughness: 0.25, confidence: 'practice' },
    fabric: { label: 'Woven fabric', class: 'fabric', baseColor: '#64748b', metalness: 0, ior: 1.5, roughnessByFinish: { matte: 0.9 }, defaultFinish: 'matte', sheen: 0.3, sheenRoughness: 0.65, confidence: 'practice' },
  },
});

const ARCHETYPE_SPEC_KEYS = ['baseColor', 'colorLinear', 'metalness', 'ior', 'clearcoat', 'clearcoatRoughness', 'transmission', 'sheen', 'sheenRoughness'];

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function resolveMaterialArchetype(archetypeId, finish, overrides) {
  const entry = PBR_ARCHETYPES_CATALOG.materials[archetypeId];
  if (!entry) {
    throw new Error(`Unknown archetype '${archetypeId}'. Use studio_material_catalog.`);
  }
  const ov = overrides === undefined || overrides === null ? {} : overrides;
  if (!isPlainObject(ov)) {
    throw new Error('spec must be a JSON object.');
  }
  for (const reqKey of entry.requiresOverride || []) {
    if (!(reqKey in ov)) {
      throw new Error(`Archetype '${archetypeId}' requires spec.${reqKey}.`);
    }
  }
  const selectedFinish = finish || entry.defaultFinish || '';
  const finishes = entry.roughnessByFinish || {};
  if (selectedFinish && !(selectedFinish in finishes)) {
    throw new Error(`Unknown finish '${selectedFinish}' for '${archetypeId}': ${Object.keys(finishes).join(', ')}`);
  }
  const spec = {};
  for (const key of ARCHETYPE_SPEC_KEYS) {
    if (key in entry) spec[key] = entry[key];
  }
  if (selectedFinish) {
    spec.roughness = finishes[selectedFinish];
  }
  Object.assign(spec, ov);
  return { spec, selectedFinish, entry };
}

function buildExportCommand(params = {}) {
  const format = String(params.format || 'glb').toLowerCase();
  const compression = String(params.compression || 'none').trim().toLowerCase() || 'none';
  const rawQuality = params.webpQuality ?? params.webp_quality;
  const webpQuality = Number.isFinite(Number(rawQuality)) ? Math.max(0, Math.min(1, Number(rawQuality))) : 0.85;
  const rawMaxTex = params.maxTextureSize ?? params.max_texture_size;
  const maxTextureSize = Number.isFinite(Number(rawMaxTex)) ? Math.max(64, Math.round(Number(rawMaxTex))) : 1024;
  return {
    action: 'export',
    format,
    compression,
    webpQuality,
    maxTextureSize,
  };
}

export const MCP_TOOLS = Object.freeze([
  {
    name: 'studio_agent_call',
    description: 'Call a public window.agent method (e.g. scene.tree, object.create, camera.frame) with positional args.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'Dotted agent method name, e.g. "scene.tree"' },
        args: { type: 'array', items: {}, description: 'Positional arguments array', default: [] },
      },
      required: ['method'],
    },
  },
  {
    name: 'studio_list_agent_tools',
    description: 'Discover available window.agent tools and capability contracts, or search docs by keyword.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword to search docs.search; empty returns caps summary', default: '' },
      },
    },
  },
  {
    name: 'studio_execute_dsl',
    description: 'Execute JavaScript 3D modeling DSL code in the live Hunger 3D Studio viewport.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'JavaScript code using studio.* DSL and THREE' },
      },
      required: ['code'],
    },
  },
  {
    name: 'studio_generate_3d',
    description: 'Prompt Hunger AI Copilot to generate or modify a 3D scene from natural language.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Natural language 3D modeling instruction' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'studio_get_scene',
    description: 'Inspect all active 3D meshes, hierarchy, polygon/vertex counts, materials, transforms, and selection.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_capture_viewport',
    description: 'Capture a PNG screenshot of the live 3D viewport in Hunger 3D Studio.',
    inputSchema: {
      type: 'object',
      properties: {
        save_path: { type: 'string', description: 'Optional local file path hint (ignored in remote mode)', default: '' },
      },
    },
  },
  {
    name: 'studio_export_model',
    description: 'Export the active 3D scene as GLB, GLTF, OBJ, STL, PLY, or JSON with optional compression.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['glb', 'gltf', 'obj', 'stl', 'ply', 'json'], default: 'glb' },
        save_path: { type: 'string', description: 'Optional local file path hint (ignored in remote mode)', default: '' },
        compression: { type: 'string', description: 'Compression mode (none, meshopt, draco, webp)', default: 'none' },
        webp_quality: { type: 'number', description: 'WebP texture quality (0..1)', default: 0.85 },
        max_texture_size: { type: 'integer', description: 'Maximum texture size in pixels', default: 1024 },
      },
    },
  },
  {
    name: 'studio_select_object',
    description: 'Select a specific 3D object by its name or ID in the Hunger viewport.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Object name or UUID' },
      },
      required: ['name'],
    },
  },
  {
    name: 'studio_clear_scene',
    description: 'Clear all objects and reset the 3D scene in Hunger 3D Studio.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_material_catalog',
    description: 'Return the versioned Hunger PBR archetype catalog and provenance notes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_material_calibrate',
    description: 'Normalize a PBR spec without changing the scene; returns scalar, color-space and capability issues.',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'object', description: 'PBR specification object' },
        options: { type: 'object', description: 'Calibration options', default: {} },
      },
      required: ['spec'],
    },
  },
  {
    name: 'studio_material_apply',
    description: 'Apply a calibrated archetype or full PBR spec to a mesh in one undoable agent transaction.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Scene mesh agentId' },
        archetype: { type: 'string', description: 'PBR archetype ID from studio_material_catalog', default: '' },
        finish: { type: 'string', description: 'Archetype finish variant', default: '' },
        spec: { type: 'object', description: 'PBR spec or archetype overrides' },
        slot_index: { type: 'integer', description: 'Optional zero-based material slot index' },
        options: { type: 'object', description: 'Apply options (materialName, albedoPolicy, etc.)' },
      },
      required: ['target'],
    },
  },
  {
    name: 'studio_material_validate',
    description: 'Validate a live mesh material, including color spaces, UVs, physical layers and texture budgets.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Scene mesh agentId' },
        options: { type: 'object', description: 'Validation options', default: {} },
      },
      required: ['target'],
    },
  },
  {
    name: 'studio_material_ingest',
    description: 'Attach baseColor/normal/roughness/metalness/ao/emissive/height textures in one undoable transaction.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Scene mesh agentId' },
        maps: { type: 'object', description: 'Map of PBR slot names to textureIds' },
        options: { type: 'object', description: 'Ingest options (normalConvention, roughnessMode, uvChannel, etc.)', default: {} },
      },
      required: ['target', 'maps'],
    },
  },
  {
    name: 'studio_material_set',
    description: 'Update live PBR material properties (including thickness and thinWalled) on a mesh.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Scene mesh agentId' },
        patch: { type: 'object', description: 'PBR property patch object' },
      },
      required: ['target', 'patch'],
    },
  },
  {
    name: 'studio_camera_list',
    description: 'List all scene cameras with active/view state, world position, optics and clip planes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_camera_create',
    description: 'Create a scene camera object with physical lens, sensor, shift, DOF and clip settings.',
    inputSchema: {
      type: 'object',
      properties: {
        options: { type: 'object', description: 'Camera creation options', default: {} },
      },
    },
  },
  {
    name: 'studio_camera_frame',
    description: 'Position and aim a scene camera to frame target objects or current selection.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Camera agentId' },
        target_ids: { type: 'array', items: { type: 'string' }, description: 'Target object agentIds', default: [] },
        options: { type: 'object', description: 'Framing options (fillRatio, padding)', default: {} },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'studio_render_pathtrace',
    description: 'Render a Cycles-style path-traced frame (WebGPU or Rust CPU WASM) and return PNG + metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        samples: { type: 'integer', description: 'Samples per pixel', default: 32 },
        width: { type: 'integer', description: 'Optional render width in px (0 = viewport)', default: 0 },
        height: { type: 'integer', description: 'Optional render height in px (0 = viewport)', default: 0 },
        scale: { type: 'number', description: 'Resolution scale when width/height are 0', default: 0.5 },
        denoise: { type: 'boolean', description: 'Enable path-trace denoising', default: true },
        engine: { type: 'string', description: 'Path tracing engine (auto, webgpu, rust)', default: 'auto' },
        tonemap: { type: 'string', description: 'Tonemapper (auto, agx, aces, neutral, linear)', default: 'auto' },
        save_path: { type: 'string', description: 'Optional local file path hint (ignored in remote mode)', default: '' },
      },
    },
  },
  {
    name: 'studio_set_lookdev',
    description: 'Configure viewport shading mode and/or Look-Dev raster preset, false color, and fast orbit.',
    inputSchema: {
      type: 'object',
      properties: {
        shading_mode: { type: 'string', description: 'Shading mode (wireframe, solid, material, rendered)', default: '' },
        raster_preset: { type: 'string', description: 'Look-Dev quality preset (fast, studio, cinematic)', default: '' },
        false_color: { type: 'boolean', description: 'Toggle false-color exposure view' },
        fast_orbit: { type: 'boolean', description: 'Toggle fast orbit viewport LOD' },
      },
    },
  },
  {
    name: 'studio_history_inspect',
    description: 'Inspect the Studio undo/redo history stack and memory snapshot.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_history_jump',
    description: 'Navigate or clear the Studio history stack (jump, undo, redo, or clear).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['jump', 'undo', 'redo', 'clear'], default: 'jump' },
        index: { type: 'integer', description: 'Target history index when action is jump', default: -1 },
      },
    },
  },
  {
    name: 'studio_animation_control',
    description: 'Control timeline or character animation playback (clips, play, pause, stop, seek).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['clips', 'play', 'pause', 'stop', 'seek'], default: 'clips' },
        clip: { type: 'string', description: 'Clip ID or name for play', default: '' },
        time: { type: 'number', description: 'Seek time in seconds', default: 0.0 },
        loop: { type: 'boolean', description: 'Loop playback', default: true },
        agent_id: { type: 'string', description: 'Optional target object agentId', default: '' },
      },
    },
  },
  {
    name: 'studio_uv_unwrap',
    description: 'Inspect, unwrap, project, or pack UVs for a mesh (smart, cube, pack, or list).',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Mesh agentId' },
        method: { type: 'string', description: 'UV operation (smart, cube, pack, list)', default: 'smart' },
        options: { type: 'object', description: 'UV operation options', default: {} },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'studio_physics_control',
    description: 'Inspect, configure, bind rigid bodies, or step/bake Rapier physics (status, configure, set_body, step).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'configure', 'set_body', 'step'], default: 'status' },
        agent_id: { type: 'string', description: 'Target object agentId for set_body', default: '' },
        config: { type: 'object', description: 'Physics world or rigid body configuration', default: {} },
        frames: { type: 'integer', description: 'Number of simulation frames to step', default: 30 },
        bake: { type: 'boolean', description: 'Bake stepped simulation to timeline keyframes', default: false },
      },
    },
  },
  {
    name: 'studio_preferences',
    description: 'Get or update Studio user preferences (get or update).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update'], default: 'get' },
        patch: { type: 'object', description: 'Preferences patch object when action is update' },
      },
    },
  },
  {
    name: 'studio_community_list',
    description: 'Browse or search published Hunger 3D Studio community scenes and assets.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category filter', default: 'all' },
        query: { type: 'string', description: 'Search keyword', default: '' },
      },
    },
  },
  {
    name: 'studio_sculpt_control',
    description: 'Run Sculpt Mode 2.0 & Rust WASM operations (enter, exit, build_clay, fuse_meshes, voxel_remesh, subdivide, smooth_mesh, remove_islands, diagnose, stroke_batch, stroke_paths, guided_pass, shrinkwrap).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enter', 'exit', 'build_clay', 'fuse_meshes', 'voxel_remesh', 'subdivide', 'smooth_mesh', 'remove_islands', 'diagnose', 'stroke_batch', 'stroke_paths', 'guided_pass', 'shrinkwrap'], default: 'diagnose' },
        agent_id: { type: 'string', default: '' },
        target_id: { type: 'string', default: '' },
        agent_ids: { type: 'array', items: { type: 'string' } },
        primitives: { type: 'array' },
        balls: { type: 'array' },
        strokes: { type: 'array' },
        paths: { type: 'array' },
        options: { type: 'object', additionalProperties: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_paint_control',
    description: 'Run 3D Vertex Polypaint tools (curvature_tint, stroke_paths, dirty_vertex_colors, project_guide_colors).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['curvature_tint', 'stroke_paths', 'dirty_vertex_colors', 'project_guide_colors'], default: 'curvature_tint' },
        agent_id: { type: 'string', default: '' },
        paths: { type: 'array' },
        options: { type: 'object', additionalProperties: true },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_inspect_visual',
    description: 'Capture an auto-framed multi-angle visual QA sheet (sculpt_qa, closeup, turnaround, compare_ref) with Clay/Normal MatCap + Wireframe overlays, optional Silhouette IoU diff map, and mesh topology diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: ['sculpt_qa', 'closeup', 'turnaround', 'compare_ref'], default: 'sculpt_qa' },
        agent_id: { type: 'string', default: '' },
        targets: { type: 'array' },
        ref_image_url: { type: 'string', default: '' },
        ref_azimuth: { type: 'number', default: 0 },
        ref_elevation: { type: 'number', default: 4 },
        shading: { type: 'string', enum: ['shaded', 'clay', 'red-wax', 'normal', 'normal_wire'], default: 'shaded' },
        include_diagnostics: { type: 'boolean', default: true },
        width: { type: 'integer', minimum: 512, maximum: 2560 },
        height: { type: 'integer', minimum: 512, maximum: 2048 },
      },
      required: [],
      additionalProperties: false,
    },
  },
]);

function extractSessionAndToken(request, url) {
  const rawSession = (
    url.searchParams.get('session') ||
    request.headers.get('x-studio-session') ||
    'default'
  ).trim();
  const sessionId = SAFE_SESSION_RE.test(rawSession) ? rawSession : 'default';
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const token = (
    request.headers.get('x-studio-token') ||
    bearer ||
    url.searchParams.get('token') ||
    ''
  ).trim();
  return { sessionId, token };
}

function getHubStub(env, sessionId) {
  if (!env?.BRIDGE_HUB) return null;
  if (typeof env.BRIDGE_HUB.getByName === 'function') {
    return env.BRIDGE_HUB.getByName(sessionId);
  }
  const id = env.BRIDGE_HUB.idFromName(sessionId);
  return env.BRIDGE_HUB.get(id);
}

export async function getBridgeConnectedCount(env, sessionId = 'default') {
  const stub = getHubStub(env, sessionId);
  if (!stub) return 0;
  try {
    const resp = await stub.fetch(new Request('https://bridge.internal/status'));
    const data = await resp.json();
    return Number(data?.connectedBrowsers) || 0;
  } catch {
    return 0;
  }
}

async function dispatchBridgeCommand(env, sessionId, token, payload) {
  const stub = getHubStub(env, sessionId);
  if (!stub) {
    return {
      status: 503,
      data: {
        success: false,
        ok: false,
        error: { code: 'E_DISABLED', message: 'BRIDGE_HUB Durable Object is not configured.' },
      },
    };
  }
  const headers = { 'Content-Type': 'application/json', 'X-Studio-Session': sessionId };
  if (token) headers['X-Studio-Token'] = token;
  const resp = await stub.fetch(
    new Request(`https://bridge.internal/command?session=${encodeURIComponent(sessionId)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }),
  );
  const data = await resp.json().catch(() => ({ success: false, ok: false, error: 'Invalid bridge response' }));
  return { status: resp.status, data };
}

async function readJsonSafe(request) {
  try {
    const txt = await request.text();
    if (!txt.trim()) return {};
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function handleBridgeRoute(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const { sessionId, token } = extractSessionAndToken(request, url);

  if (path === '/api/bridge/ws') {
    const stub = getHubStub(env, sessionId);
    if (!stub) return new Response('Bridge unavailable', { status: 503 });
    const qs = new URLSearchParams({ session: sessionId });
    if (token) qs.set('token', token);
    return stub.fetch(new Request(`https://bridge.internal/ws?${qs.toString()}`, request));
  }

  if (path === '/api/agent/allowlist' && method === 'GET') {
    return Response.json(
      { ok: true, success: true, hosts: [...PROXY_ALLOWLIST] },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (path === '/api/agent/proxy' && (method === 'GET' || method === 'HEAD')) {
    if (!isProxyCallerAuthorized(request, url, env, token)) {
      return Response.json(
        { ok: false, success: false, error: 'Proxy requires same-origin browser request or valid studio bridge token' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const allowed = await checkProxyRateLimit(request, env, 60);
    if (!allowed) {
      return Response.json(
        { ok: false, success: false, error: 'Proxy rate limit exceeded' },
        { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } },
      );
    }
    const rawTarget = (url.searchParams.get('url') || '').trim();
    const initialCheck = validateProxyTargetUrl(rawTarget);
    if (!initialCheck.ok) {
      return Response.json({ ok: false, success: false, error: initialCheck.error }, { status: initialCheck.status });
    }
    let currentUrl = initialCheck.url;
    let upstream = null;
    for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop += 1) {
      upstream = await fetch(currentUrl.toString(), {
        method,
        headers: { 'User-Agent': 'HungerStudio/2.0' },
        redirect: 'manual',
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        const loc = upstream.headers.get('location') || '';
        if (!loc || hop === MAX_PROXY_REDIRECTS) {
          return Response.json({ ok: false, success: false, error: 'Too many redirects or missing Location header' }, { status: 502 });
        }
        const hopCheck = validateProxyTargetUrl(loc, currentUrl.toString());
        if (!hopCheck.ok) {
          return Response.json({ ok: false, success: false, error: 'Redirected host not allowed' }, { status: 403 });
        }
        currentUrl = hopCheck.url;
        continue;
      }
      break;
    }
    const headers = new Headers();
    const ct = upstream.headers.get('content-type');
    if (ct) headers.set('Content-Type', ct);
    const cl = upstream.headers.get('content-length');
    if (cl) headers.set('Content-Length', cl);
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    headers.set('Cache-Control', 'public, max-age=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
  }

  // Native Edge responses for TTS, Browser-WASM Mocap, and Hunyuan3D status (zero 503 noise)
  if (path === '/api/tts') {
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }
  if (path === '/api/mocap/samples' && method === 'GET') {
    return Response.json({ success: true, samples: MOCAP_SAMPLES }, { headers: { 'Cache-Control': 'public, max-age=300' } });
  }
  if (path === '/api/mocap/health' && method === 'GET') {
    return Response.json({
      success: true,
      available: false,
      browserWasm: true,
      model: 'pose_landmarker_full.task',
      error: 'Cloudflare Edge (Browser WASM Mode)',
      hint: 'Video-to-3D Mocap chạy trực tiếp bằng MediaPipe WASM trên trình duyệt (Zero-Server-GPU).',
    }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (path === '/api/mocap/progress' && method === 'GET') {
    return Response.json({ success: true, active: false, stage: 'idle', processed: 0, total: 0, percent: 0, fps: 0, etaSec: 0 }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (!env?.API_ORIGIN && path === '/api/hunyuan3d/status' && method === 'GET') {
    return Response.json({
      success: true,
      engineReady: false,
      mode: 'maintenance',
      message: 'Image-to-3D cần gắn GPU backend tùy chọn (API_ORIGIN). Các tính năng 3D, Mocap WASM, AI Copilot và Cloud chạy 100% trực tiếp trên Edge.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (!env?.API_ORIGIN && path === '/api/hunyuan3d/samples' && method === 'GET') {
    return Response.json({ success: true, samples: HUNYUAN_SAMPLES }, { headers: { 'Cache-Control': 'public, max-age=300' } });
  }
  if (!env?.API_ORIGIN && path === '/api/hunyuan3d/progress' && method === 'GET') {
    return Response.json({ success: true, active: false, stage: 'idle', percent: 0 }, { headers: { 'Cache-Control': 'no-store' } });
  }

  let commandPayload = null;
  if (path === '/api/agent/call' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = { action: 'agent', method: body.method, args: Array.isArray(body.args) ? body.args : [] };
  } else if (path === '/api/execute' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = {
      action: 'execute',
      code: String(body.code || ''),
      timeoutMs: (Number(body.timeout) || 90) * 1000,
    };
  } else if (path === '/api/generate' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = { action: 'generate', prompt: String(body.prompt || ''), timeoutMs: 105000 };
  } else if (path === '/api/scene' && method === 'GET') {
    commandPayload = { action: 'get_scene' };
  } else if (path === '/api/screenshot' && method === 'GET') {
    commandPayload = { action: 'screenshot' };
  } else if (path === '/api/export' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = buildExportCommand(body);
  } else if (path === '/api/select' && method === 'POST') {
    const body = await readJsonSafe(request);
    commandPayload = { action: 'select', name: String(body.name || '') };
  } else if (path === '/api/clear' && method === 'POST') {
    commandPayload = { action: 'clear' };
  }

  if (!commandPayload) return null;

  const { status, data } = await dispatchBridgeCommand(env, sessionId, token, commandPayload);
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function mcpResult(id, result) {
  return Response.json(
    { jsonrpc: '2.0', id, result },
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    },
  );
}

function mcpError(id, code, message, httpStatus = 200) {
  return Response.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
    {
      status: httpStatus,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    },
  );
}

function formatSceneText(scene = {}) {
  const objs = Array.isArray(scene.objects) ? scene.objects : [];
  const lines = [
    `=== Hunger 3D Scene Overview (${scene.totalObjects ?? objs.length} objects) ===`,
    `Active Object: ${scene.activeObject || 'None'}`,
    '',
  ];
  for (const o of objs) {
    const pos = o.position || [0, 0, 0];
    const g = o.geometry || {};
    const m = o.material || {};
    const sel = o.selected ? ' [SELECTED]' : '';
    lines.push(`- ${o.name} (${o.type})${sel}: Pos=${JSON.stringify(pos)}, Verts=${g.vertices || 0}, Faces=${g.faces || 0}, Color=${m.color || '-'}`);
  }
  return lines.join('\n');
}

export async function handleMcpEndpoint(request, env, url) {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Studio-Token, X-Studio-Session, Mcp-Session-Id',
      },
    });
  }
  if (method === 'GET') {
    return Response.json(
      {
        name: 'hunger-3d-studio',
        protocol: 'mcp-streamable-http',
        endpoint: `${url.origin}/mcp`,
        tools: MCP_TOOLS.map((t) => t.name),
      },
      { headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } },
    );
  }
  if (method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let req;
  try {
    req = await request.json();
  } catch {
    return mcpError(null, -32700, 'Parse error: invalid JSON', 400);
  }
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0') {
    return mcpError(req?.id ?? null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object', 400);
  }

  const { id, method: rpcMethod, params = {} } = req;

  if (rpcMethod === 'initialize') {
    return mcpResult(id, {
      protocolVersion: params.protocolVersion || '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'hunger-3d-studio', version: '2.0.0' },
    });
  }
  if (rpcMethod === 'notifications/initialized') {
    return new Response(null, { status: 202, headers: { 'Access-Control-Allow-Origin': '*' } });
  }
  if (rpcMethod === 'ping') {
    return mcpResult(id, {});
  }
  if (rpcMethod === 'tools/list') {
    return mcpResult(id, { tools: MCP_TOOLS });
  }
  if (rpcMethod !== 'tools/call') {
    return mcpError(id, -32601, `Method not found: ${rpcMethod}`);
  }

  const toolName = String(params?.name || '');
  const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  const { sessionId, token } = extractSessionAndToken(request, url);

  const toolArgError = (code, message, hint = '') =>
    mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message, hint, toolId: null } }) }],
      isError: true,
    });

  const requireAgentIdArg = (val, field = 'agent_id') => {
    if (typeof val !== 'string' || !val.trim() || val.length > 200) {
      throw new Error(`${field} must be a non-empty scene agentId.`);
    }
    return val.trim();
  };

  if (toolName === 'studio_material_catalog') {
    if (env?.BRIDGE_HUB) {
      const { status, data } = await dispatchBridgeCommand(env, sessionId, token, {
        action: 'agent',
        method: 'material.catalog',
        args: [],
      });
      if (status < 400 && data?.ok === true) {
        return mcpResult(id, {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          isError: false,
        });
      }
      if (status === 401 || status === 403) {
        return mcpResult(id, {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          isError: true,
        });
      }
    }
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: PBR_ARCHETYPES_CATALOG }) }],
    });
  }

  if (toolName === 'studio_set_lookdev') {
    const shading = String(args.shading_mode || '').trim();
    const lookdevOpts = {};
    if (String(args.raster_preset || '').trim()) lookdevOpts.preset = String(args.raster_preset).trim();
    if (args.false_color !== undefined && args.false_color !== null) lookdevOpts.falseColor = Boolean(args.false_color);
    if (args.fast_orbit !== undefined && args.fast_orbit !== null) lookdevOpts.fastOrbit = Boolean(args.fast_orbit);

    if (shading && Object.keys(lookdevOpts).length > 0) {
      const shadingRes = await dispatchBridgeCommand(env, sessionId, token, {
        action: 'agent',
        method: 'render.setShading',
        args: [shading],
      });
      if (shadingRes.data?.ok !== true) {
        return mcpResult(id, {
          content: [{ type: 'text', text: JSON.stringify(shadingRes.data) }],
          isError: true,
        });
      }
      const lookdevRes = await dispatchBridgeCommand(env, sessionId, token, {
        action: 'agent',
        method: 'render.setLookDev',
        args: [lookdevOpts],
      });
      const okBoth = lookdevRes.data?.ok === true;
      const merged = {
        ok: okBoth,
        data: { shading: shadingRes.data?.data ?? null, lookdev: lookdevRes.data?.data ?? null },
        ...(okBoth ? {} : { error: lookdevRes.data?.error }),
      };
      return mcpResult(id, {
        content: [{ type: 'text', text: JSON.stringify(merged) }],
        isError: !okBoth,
      });
    }
    const singlePayload = shading
      ? { action: 'agent', method: 'render.setShading', args: [shading] }
      : { action: 'agent', method: 'render.setLookDev', args: [lookdevOpts] };
    const { data } = await dispatchBridgeCommand(env, sessionId, token, singlePayload);
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      isError: data?.ok !== true,
    });
  }

  let commandPayload;
  let applyArchetypeEntry = null;
  let isListToolsCaps = false;

  try {
    switch (toolName) {
      case 'studio_agent_call':
        commandPayload = { action: 'agent', method: String(args.method || ''), args: Array.isArray(args.args) ? args.args : [] };
        break;
      case 'studio_list_agent_tools': {
        const q = String(args.query || '').trim();
        if (q) {
          commandPayload = { action: 'agent', method: 'docs.search', args: [q] };
        } else {
          isListToolsCaps = true;
          commandPayload = { action: 'agent', method: 'caps', args: [] };
        }
        break;
      }
      case 'studio_execute_dsl':
        commandPayload = { action: 'execute', code: String(args.code || ''), timeoutMs: 90000 };
        break;
      case 'studio_generate_3d':
        commandPayload = { action: 'generate', prompt: String(args.prompt || ''), timeoutMs: 105000 };
        break;
      case 'studio_get_scene':
        commandPayload = { action: 'get_scene' };
        break;
      case 'studio_capture_viewport':
        commandPayload = { action: 'screenshot' };
        break;
      case 'studio_export_model':
        commandPayload = buildExportCommand(args);
        break;
      case 'studio_select_object':
        commandPayload = { action: 'select', name: String(args.name || '') };
        break;
      case 'studio_clear_scene':
        commandPayload = { action: 'clear' };
        break;
      case 'studio_material_calibrate': {
        if (!isPlainObject(args.spec)) throw new Error('spec must be a JSON object.');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.calibrate', args: [args.spec, args.options || {}] };
        break;
      }
      case 'studio_material_apply': {
        const target = requireAgentIdArg(args.target, 'target');
        if (args.spec !== undefined && args.spec !== null && !isPlainObject(args.spec)) {
          throw new Error('spec must be a JSON object.');
        }
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const archetype = String(args.archetype || '').trim();
        const finish = String(args.finish || '').trim();
        let resolvedSpec;
        let selectedFinish = '';
        if (archetype) {
          const out = resolveMaterialArchetype(archetype, finish, args.spec || {});
          resolvedSpec = out.spec;
          selectedFinish = out.selectedFinish;
          applyArchetypeEntry = out.entry;
        } else {
          resolvedSpec = args.spec || {};
        }
        if (!Object.keys(resolvedSpec).length) {
          throw new Error('Provide archetype or a non-empty spec.');
        }
        const applyOptions = { ...(args.options || {}) };
        if (args.slot_index !== undefined && args.slot_index !== null) {
          if (!Number.isInteger(args.slot_index) || args.slot_index < 0) {
            throw new Error('slot_index must be a non-negative integer.');
          }
          applyOptions.slotIndex = args.slot_index;
        }
        if (archetype && !('materialName' in applyOptions)) {
          applyOptions.materialName = `MAT-${archetype}${selectedFinish ? `_${selectedFinish}` : ''}`;
        }
        commandPayload = { action: 'agent', method: 'material.applySpec', args: [target, resolvedSpec, applyOptions] };
        break;
      }
      case 'studio_material_validate': {
        const target = requireAgentIdArg(args.target, 'target');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.validate', args: [target, args.options || {}] };
        break;
      }
      case 'studio_material_ingest': {
        const target = requireAgentIdArg(args.target, 'target');
        if (!isPlainObject(args.maps) || !Object.keys(args.maps).length) {
          throw new Error('maps must be a non-empty JSON object.');
        }
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.ingest', args: [target, args.maps, args.options || {}] };
        break;
      }
      case 'studio_material_set': {
        const target = requireAgentIdArg(args.target, 'target');
        if (!isPlainObject(args.patch) || !Object.keys(args.patch).length) {
          throw new Error('patch must be a non-empty JSON object.');
        }
        commandPayload = { action: 'agent', method: 'material.set', args: [target, args.patch] };
        break;
      }
      case 'studio_camera_list':
        commandPayload = { action: 'agent', method: 'camera.list', args: [] };
        break;
      case 'studio_camera_create': {
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = { action: 'agent', method: 'camera.create', args: [args.options || {}] };
        break;
      }
      case 'studio_camera_frame': {
        const cid = requireAgentIdArg(args.agent_id, 'agent_id');
        if (args.target_ids !== undefined && args.target_ids !== null && !Array.isArray(args.target_ids)) {
          throw new Error('target_ids must be an array of agentIds.');
        }
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        commandPayload = {
          action: 'agent',
          method: 'camera.frame',
          args: [cid, Array.isArray(args.target_ids) ? args.target_ids : [], args.options || {}],
        };
        break;
      }
      case 'studio_render_pathtrace': {
        const w = Number(args.width) || 0;
        const h = Number(args.height) || 0;
        const opts = {
          samples: Number.isFinite(Number(args.samples)) ? Math.round(Number(args.samples)) : 32,
          scale: Number.isFinite(Number(args.scale)) ? Number(args.scale) : 0.5,
          denoise: args.denoise !== undefined ? Boolean(args.denoise) : true,
          engine: String(args.engine || 'auto'),
          tonemap: String(args.tonemap || 'auto'),
          ...(w > 0 && h > 0 ? { width: Math.round(w), height: Math.round(h) } : {}),
        };
        commandPayload = { action: 'agent', method: 'render.pathtrace', args: [opts], timeoutMs: 120000 };
        break;
      }
      case 'studio_history_inspect':
        commandPayload = { action: 'agent', method: 'history.snapshot', args: [] };
        break;
      case 'studio_history_jump': {
        const act = String(args.action || 'jump').trim().toLowerCase();
        if (act === 'undo') {
          commandPayload = { action: 'agent', method: 'undo', args: [] };
        } else if (act === 'redo') {
          commandPayload = { action: 'agent', method: 'redo', args: [] };
        } else if (act === 'clear') {
          commandPayload = { action: 'agent', method: 'history.clear', args: [] };
        } else if (act === 'jump') {
          const idx = Number.isFinite(Number(args.index)) ? Math.round(Number(args.index)) : -1;
          commandPayload = { action: 'agent', method: 'history.jumpTo', args: [idx] };
        } else {
          throw new Error(`Unknown history action '${args.action}'. Use jump, undo, redo, or clear.`);
        }
        break;
      }
      case 'studio_animation_control': {
        const act = String(args.action || 'clips').trim().toLowerCase();
        const aid = String(args.agent_id || '').trim();
        const clipRef = String(args.clip || '').trim();
        const loopFlag = args.loop !== undefined ? Boolean(args.loop) : true;
        if (act === 'clips') {
          commandPayload = { action: 'agent', method: 'anim.clips', args: aid ? [aid] : [] };
        } else if (act === 'play') {
          const playArgs = aid
            ? [aid, clipRef, { loop: loopFlag }]
            : (clipRef ? [clipRef, { loop: loopFlag }] : []);
          commandPayload = { action: 'agent', method: 'anim.play', args: playArgs };
        } else if (act === 'pause') {
          commandPayload = { action: 'agent', method: 'anim.pause', args: aid ? [aid] : [] };
        } else if (act === 'stop') {
          commandPayload = { action: 'agent', method: 'anim.stop', args: aid ? [aid] : [] };
        } else if (act === 'seek') {
          const t = Number.isFinite(Number(args.time)) ? Number(args.time) : 0;
          commandPayload = { action: 'agent', method: 'anim.seek', args: aid ? [aid, t] : [t] };
        } else {
          throw new Error(`Unknown animation action '${args.action}'. Use clips, play, pause, stop, or seek.`);
        }
        break;
      }
      case 'studio_uv_unwrap': {
        const aid = requireAgentIdArg(args.agent_id, 'agent_id');
        if (args.options !== undefined && args.options !== null && !isPlainObject(args.options)) {
          throw new Error('options must be a JSON object.');
        }
        const opts = args.options || {};
        const m = String(args.method || 'smart').trim().toLowerCase();
        if (m === 'list') {
          commandPayload = { action: 'agent', method: 'uv.list', args: [aid] };
        } else if (m === 'pack') {
          commandPayload = { action: 'agent', method: 'uv.pack', args: [aid, opts] };
        } else if (m === 'cube') {
          commandPayload = { action: 'agent', method: 'uv.project', args: [aid, opts] };
        } else {
          const unwrapOpts = 'method' in opts ? opts : { method: m, ...opts };
          commandPayload = { action: 'agent', method: 'uv.unwrap', args: [aid, unwrapOpts] };
        }
        break;
      }
      case 'studio_physics_control': {
        const act = String(args.action || 'status').trim().toLowerCase();
        if (args.config !== undefined && args.config !== null && !isPlainObject(args.config)) {
          throw new Error('config must be a JSON object.');
        }
        const cfg = args.config || {};
        if (act === 'status') {
          commandPayload = { action: 'agent', method: 'physics.status', args: [] };
        } else if (act === 'configure') {
          commandPayload = { action: 'agent', method: 'physics.configure', args: [cfg] };
        } else if (act === 'set_body') {
          const aid = requireAgentIdArg(args.agent_id, 'agent_id');
          commandPayload = { action: 'agent', method: 'physics.setBody', args: [aid, cfg] };
        } else if (act === 'step') {
          const frames = Number.isFinite(Number(args.frames)) ? Math.round(Number(args.frames)) : 30;
          commandPayload = { action: 'agent', method: 'physics.step', args: [{ frames, bake: Boolean(args.bake) }] };
        } else {
          throw new Error(`Unknown physics action '${args.action}'. Use status, configure, set_body, or step.`);
        }
        break;
      }
      case 'studio_preferences': {
        const act = String(args.action || 'get').trim().toLowerCase();
        if (act === 'update') {
          if (!isPlainObject(args.patch)) throw new Error('patch must be a JSON object.');
          commandPayload = { action: 'agent', method: 'preferences.update', args: [args.patch] };
        } else if (act === 'get') {
          commandPayload = { action: 'agent', method: 'preferences.get', args: [] };
        } else {
          throw new Error(`Unknown preferences action '${args.action}'. Use get or update.`);
        }
        break;
      }
      case 'studio_community_list':
        commandPayload = {
          action: 'agent',
          method: 'community.list',
          args: [{ category: String(args.category || 'all'), q: String(args.query || '') }],
        };
        break;
      case 'studio_sculpt_control': {
        const act = String(args.action || 'diagnose').trim().toLowerCase();
        const opts = isPlainObject(args.options) ? args.options : {};
        if (act === 'exit') {
          commandPayload = { action: 'agent', method: 'sculpt.exit', args: [] };
        } else if (act === 'build_clay') {
          if (Array.isArray(args.primitives) && args.primitives.length > 0) {
            commandPayload = { action: 'agent', method: 'sculpt.buildClay', args: [args.primitives, opts] };
          } else if (Array.isArray(args.balls) && args.balls.length > 0) {
            commandPayload = { action: 'agent', method: 'sculpt.buildClayFromBalls', args: [args.balls, opts] };
          } else {
            throw new Error('primitives (or balls) must be a non-empty array.');
          }
        } else if (act === 'fuse_meshes') {
          if (!Array.isArray(args.agent_ids) || args.agent_ids.length < 2) {
            throw new Error('agent_ids must be an array of 2..32 mesh IDs.');
          }
          const ids = args.agent_ids.map((x) => requireAgentIdArg(x, 'agent_ids[]'));
          commandPayload = { action: 'agent', method: 'sculpt.fuseMeshes', args: [ids, opts] };
        } else {
          const aid = requireAgentIdArg(args.agent_id, 'agent_id');
          if (act === 'enter') commandPayload = { action: 'agent', method: 'sculpt.enter', args: [aid] };
          else if (act === 'voxel_remesh') commandPayload = { action: 'agent', method: 'sculpt.voxelRemesh', args: [aid, opts] };
          else if (act === 'subdivide') commandPayload = { action: 'agent', method: 'sculpt.subdivide', args: [aid, opts] };
          else if (act === 'smooth_mesh') commandPayload = { action: 'agent', method: 'sculpt.smoothMesh', args: [aid, opts] };
          else if (act === 'remove_islands') commandPayload = { action: 'agent', method: 'sculpt.removeIslands', args: [aid, opts] };
          else if (act === 'diagnose') commandPayload = { action: 'agent', method: 'sculpt.diagnose', args: [aid] };
          else if (act === 'stroke_batch') {
            if (!Array.isArray(args.strokes)) throw new Error('strokes must be an array.');
            commandPayload = { action: 'agent', method: 'sculpt.strokeBatch', args: [aid, args.strokes, opts] };
          } else if (act === 'stroke_paths') {
            if (!Array.isArray(args.paths)) throw new Error('paths must be an array.');
            commandPayload = { action: 'agent', method: 'sculpt.strokePaths', args: [aid, args.paths, opts] };
          } else if (act === 'guided_pass' || act === 'shrinkwrap') {
            const tid = requireAgentIdArg(args.target_id, 'target_id');
            commandPayload = { action: 'agent', method: act === 'guided_pass' ? 'sculpt.guidedPass' : 'sculpt.shrinkwrap', args: [aid, tid, opts] };
          } else {
            throw new Error(`Unknown sculpt action '${args.action}'.`);
          }
        }
        break;
      }
      case 'studio_paint_control': {
        const act = String(args.action || 'curvature_tint').trim().toLowerCase();
        const aid = requireAgentIdArg(args.agent_id, 'agent_id');
        const opts = isPlainObject(args.options) ? args.options : {};
        if (act === 'dirty_vertex_colors') commandPayload = { action: 'agent', method: 'paint.dirtyVertexColors', args: [aid, opts] };
        else if (act === 'project_guide_colors') commandPayload = { action: 'agent', method: 'paint.projectGuideColors', args: [aid, opts] };
        else if (act === 'curvature_tint') commandPayload = { action: 'agent', method: 'paint.curvatureTint', args: [aid, opts] };
        else if (act === 'stroke_paths') {
          if (!Array.isArray(args.paths)) throw new Error('paths must be an array.');
          commandPayload = { action: 'agent', method: 'paint.strokePaths', args: [aid, args.paths, opts] };
        } else {
          throw new Error(`Unknown paint action '${args.action}'.`);
        }
        break;
      }
      case 'studio_inspect_visual': {
        const opts = {
          preset: String(args.preset || 'sculpt_qa').trim().toLowerCase(),
          shading: String(args.shading || 'shaded').trim().toLowerCase(),
          includeDiagnostics: args.include_diagnostics !== false,
        };
        if (String(args.agent_id || '').trim()) {
          opts.agentId = requireAgentIdArg(args.agent_id, 'agent_id');
        }
        if (Array.isArray(args.targets) && args.targets.length > 0) opts.targets = args.targets;
        if (Number.isFinite(Number(args.width)) && Number(args.width) > 0) opts.width = Math.round(Number(args.width));
        if (Number.isFinite(Number(args.height)) && Number(args.height) > 0) opts.height = Math.round(Number(args.height));
        if (String(args.ref_image_url || '').trim()) {
          opts.refImage = String(args.ref_image_url).trim();
          opts.refAzimuth = Number.isFinite(Number(args.ref_azimuth)) ? Number(args.ref_azimuth) : 0;
          opts.refElevation = Number.isFinite(Number(args.ref_elevation)) ? Number(args.ref_elevation) : 4;
        }
        commandPayload = { action: 'agent', method: 'observe.inspectSheet', args: [opts] };
        break;
      }
      default:
        return mcpError(id, -32602, `Unknown tool: ${toolName}`);
    }
  } catch (err) {
    return toolArgError('E_INVALID_ARG', err?.message || 'Invalid tool arguments.');
  }

  const { status, data } = await dispatchBridgeCommand(env, sessionId, token, commandPayload);

  if (toolName === 'studio_render_pathtrace') {
    if (status >= 400 || data?.ok !== true) {
      return mcpResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        isError: true,
      });
    }
    const d = data?.data || {};
    const rawUrl = String(d.dataUrl || '');
    const base64 = rawUrl.includes(',') ? rawUrl.split(',', 2)[1] : rawUrl;
    const meta = {
      width: d.width ?? (Number(args.width) > 0 ? Math.round(Number(args.width)) : null),
      height: d.height ?? (Number(args.height) > 0 ? Math.round(Number(args.height)) : null),
      samples: d.samples ?? (Number.isFinite(Number(args.samples)) ? Math.round(Number(args.samples)) : 32),
      engine: d.engine ?? String(args.engine || 'auto'),
      tonemap: d.tonemap ?? String(args.tonemap || 'auto'),
      ms: d.ms ?? null,
    };
    const content = [];
    if (base64) {
      content.push({ type: 'image', data: base64, mimeType: 'image/png' });
    }
    content.push({ type: 'text', text: JSON.stringify(meta) });
    return mcpResult(id, { content });
  }

  if (toolName === 'studio_inspect_visual') {
    if (status >= 400 || data?.ok !== true) {
      return mcpResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        isError: true,
      });
    }
    const d = data?.data || {};
    const rawUrl = String(d.dataUrl || '');
    const base64 = rawUrl.includes(',') ? rawUrl.split(',', 2)[1] : rawUrl;
    const meta = {
      ok: true,
      preset: d.preset ?? null,
      width: d.width ?? null,
      height: d.height ?? null,
      agentId: d.agentId ?? null,
      panels: d.panels ?? null,
      diagnostics: d.diagnostics ?? null,
      comparison: d.comparison ?? null,
    };
    const content = [];
    if (base64) {
      content.push({ type: 'image', data: base64, mimeType: 'image/png' });
    }
    content.push({ type: 'text', text: JSON.stringify(meta) });
    return mcpResult(id, { content });
  }

  if (toolName === 'studio_list_agent_tools' && isListToolsCaps && data?.ok === true && isPlainObject(data?.data)) {
    const tools = Array.isArray(data.data.tools) ? data.data.tools : [];
    const summary = {
      version: data.data.version,
      features: data.data.features,
      toolCount: tools.length,
      tools: tools.map((t) => (isPlainObject(t) ? { id: t.id, summary: t.summary } : t)),
    };
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: summary }) }],
      isError: false,
    });
  }

  if (toolName === 'studio_material_apply' && data?.ok === true && applyArchetypeEntry?.unsupported?.length) {
    data.data = data.data && typeof data.data === 'object' ? data.data : {};
    data.data.capabilityWarnings = [...(data.data.capabilityWarnings || []), ...applyArchetypeEntry.unsupported];
  }

  if (commandPayload.action === 'agent') {
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      isError: data?.ok !== true,
    });
  }

  if (status >= 400 || data?.success === false) {
    const errText = typeof data?.error === 'object'
      ? `${data.error.message || 'Bridge error'}${data.error.hint ? ` (${data.error.hint})` : ''}`
      : String(data?.error || `HTTP ${status}`);
    return mcpResult(id, {
      content: [{ type: 'text', text: errText }],
      isError: true,
    });
  }

  if (toolName === 'studio_get_scene') {
    return mcpResult(id, { content: [{ type: 'text', text: formatSceneText(data.scene) }] });
  }
  if (toolName === 'studio_capture_viewport') {
    const rawUrl = String(data.dataUrl || '');
    const base64 = rawUrl.includes(',') ? rawUrl.split(',', 2)[1] : rawUrl;
    return mcpResult(id, {
      content: [
        { type: 'image', data: base64, mimeType: 'image/png' },
        { type: 'text', text: `Captured viewport (${data.width || 0}x${data.height || 0})` },
      ],
    });
  }
  if (toolName === 'studio_export_model') {
    const fmt = String(args.format || 'glb').toLowerCase();
    const content = String(data.content || '');
    const sizeKb = (data.isBase64 ? (content.length * 0.75) : content.length) / 1024;
    const out = { format: fmt, isBase64: Boolean(data.isBase64), sizeKb: Number(sizeKb.toFixed(1)), content };
    if (data.compressionStats !== undefined) {
      out.compressionStats = data.compressionStats;
    }
    return mcpResult(id, {
      content: [{ type: 'text', text: JSON.stringify(out) }],
    });
  }

  return mcpResult(id, {
    content: [{ type: 'text', text: JSON.stringify(data) }],
  });
}
