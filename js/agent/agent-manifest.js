/** Public API contracts and a historical live-DOM control catalogue.
 * Metadata does not install handlers or prove their behavior. Main supplies ctx.ui.
 */
import { AgentError, ERROR_CODES } from './agent-core.js';
import { CONTROL_SELECTOR, PANELS } from './agent-ui.js';

export const SHORTCUTS = Object.freeze([
  ['Tab', 'Toggle Object / Edit Mode', 'engine'],
  ['Ctrl+Z', 'Undo; engine also accepts Cmd+Z', 'engine'],
  ['Ctrl+Shift+Z', 'Redo; engine also accepts Cmd+Shift+Z', 'engine'],
  ['Ctrl+Y', 'Redo; engine also accepts Cmd+Y', 'engine'],
  ['G', 'Translate tool; app starts modal grab when possible', 'engine+app'],
  ['R', 'Rotate tool; app starts modal rotate when possible', 'engine+app'],
  ['S', 'Scale tool; app starts modal scale when possible', 'engine+app'],
  ['Shift+D', 'Duplicate active object and activate translate', 'engine'],
  ['X', 'Delete selected objects; bypasses AgentUI confirmation', 'engine', true],
  ['Delete', 'Delete selected objects; bypasses AgentUI confirmation', 'engine', true],
  ['Escape', 'Exit camera view, otherwise clear selection', 'engine'],
  ['F', 'Frame active object', 'engine'],
  ['Period', 'Frame active object using the period key', 'engine'],
  ['0 / Numpad0', 'Toggle active camera view', 'engine'],
  ['Alt+0', 'Toggle active camera view', 'engine'],
  ['Numpad1', 'Front view', 'engine'], ['Ctrl+Numpad1', 'Back view', 'engine'],
  ['Alt+1', 'Front view', 'engine'], ['Ctrl+Alt+1', 'Back view', 'engine'],
  ['Numpad3', 'Right view', 'engine'], ['Ctrl+Numpad3', 'Left view', 'engine'],
  ['Alt+3', 'Right view', 'engine'], ['Ctrl+Alt+3', 'Left view', 'engine'],
  ['Numpad7', 'Top view', 'engine'], ['Ctrl+Numpad7', 'Bottom view', 'engine'],
  ['Alt+7', 'Top view', 'engine'], ['Ctrl+Alt+7', 'Bottom view', 'engine'],
  ['Numpad4 / Numpad6', 'Orbit view left / right', 'engine'],
  ['Numpad8 / Numpad2', 'Orbit view up / down', 'engine'],
  ['Numpad+ / Numpad-', 'Zoom in / out', 'engine'],
  ['Shift+A', 'Toggle Add menu dropdown', 'app'], ['Alt+A', 'Deselect all', 'app'],
  ['N', 'Toggle right sidebar', 'app'], ['T', 'Toggle left toolbar', 'app'],
  ['H', 'Hide active object', 'app'], ['Alt+H', 'Unhide all registered objects', 'app'],
  ['Z', 'Cycle solid / wireframe / material / rendered shading', 'app'],
  ['Shift+F12', 'Render viewport to PNG; bare F12 belongs to browser DevTools', 'app'],
  ['F3', 'Toggle AI copilot', 'app'], ['Ctrl+Space', 'Toggle AI copilot', 'app']
].map(([keys, description, source, requiresConfirm = false]) => Object.freeze({
  keys, description, source: source.split('+').map(s => `js/${s === 'engine' ? 'core/engine' : 'app'}.js`),
  requiresConfirm, agentCallable: !requiresConfirm,
  pitfalls: 'Mode, focus and modal transforms affect dispatch. Global viewport shortcuts are blocked while typing, while a dialog is open, and Tab is not hijacked from focused controls. Bare F12 opens DevTools; use Shift+F12. Destructive shortcuts bypass ui.click confirmation; do not automate them.'
})));
export const shortcuts = SHORTCUTS;

export const ERROR_CONTRACT = Object.freeze({
  direct: 'Public agent methods resolve {ok:true,data} or {ok:false,error:{code,message,hint,toolId}}. Internal ctx tools (including AgentUI and AgentManifest docs) return raw results or throw AgentError.',
  codes: ERROR_CODES,
  success: { type: 'object', required: ['ok', 'data'], properties: { ok: { const: true }, data: {} } },
  failure: { type: 'object', required: ['ok', 'error'], properties: {
    ok: { const: false }, error: { type: 'object', required: ['code', 'message', 'hint', 'toolId'], properties: {
      code: { type: 'string', enum: [...ERROR_CODES] }, message: { type: 'string' }, hint: { type: 'string' }, toolId: { type: ['string', 'null'] }
    } }
  } }
});
const str = description => ({ type: 'string', description });
const num = description => ({ type: 'number', description });
const int = description => ({ type: 'integer', description });
const bool = description => ({ type: 'boolean', description });
const en = (values, description) => ({ type: 'string', enum: values, description });
const arr = (items, description) => ({ type: 'array', items, description });
const obj = (properties, required = [], description = '') => ({ type: 'object', properties, required, additionalProperties: false, description });
const openObj = (properties = {}, required = [], description = '') => ({ type: 'object', properties, required, additionalProperties: true, description });
const vector = (length, description) => ({ type: 'array', items: { type: 'number' }, minItems: length, maxItems: length, description });
const scalarVector = (length, description) => ({ anyOf: [num(description), vector(length, description)] });
const bounded = (min, max, description, integer = false) => ({ type: integer ? 'integer' : 'number', minimum: min, maximum: max, description });
const idSchema = { ...str('Stable scene agentId from scene.tree/find, not a DOM id or Three.js UUID.'), minLength: 1 };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'RGB hex color (#rrggbb).' };
const p = (name, schema, required = true) => ({ name, required, ...schema });
const opt = (name, schema) => p(name, schema, false);
const callback = { 'x-js-type': 'function', description: 'Browser JavaScript callback; cannot be supplied as JSON.' };
const files = { 'x-js-type': 'File[]|FileList', description: 'Browser File objects, not paths, base64 strings or JSON objects.' };
const channel = bounded(0, 3, 'UV channel: 0 is uv, 1–3 are uv1–uv3.', true);
const margin = bounded(0, 0.49, 'UV-space chart padding; default 0.02.');
const space = en(['local', 'world'], 'Coordinate space; default local.');
const faceIndices = arr({ type: 'integer', minimum: 0 }, 'Triangle face indices, not vertex indices.');
const region = { anyOf: [
  faceIndices,
  obj({ faceIndices, meshAgentId: idSchema, mode: { type: ['string', 'null'] }, faceCount: { type: 'integer', minimum: 0 } }, ['faceIndices']),
  obj({ mode: { const: 'box' }, space, min: vector(3, 'Box minimum.'), max: vector(3, 'Box maximum.'), forceJs: bool('Force JS fallback.') }, ['mode', 'min', 'max']),
  obj({ mode: { const: 'sphere' }, space, center: vector(3, 'Sphere center.'), radius: { type: 'number', minimum: 0 }, forceJs: bool('Force JS fallback.') }, ['mode', 'center', 'radius']),
  obj({ mode: { const: 'normal' }, space, normal: vector(3, 'Nonzero direction.'), angleLimit: bounded(0, 180, 'Angular tolerance in degrees; default 30.'), forceJs: bool('Force JS fallback.') }, ['mode', 'normal']),
  obj({ mode: { const: 'normal' }, space, direction: vector(3, 'Alias for normal; do not pass both.'), angleLimit: bounded(0, 180, 'Angular tolerance in degrees.'), forceJs: bool('Force JS fallback.') }, ['mode', 'direction']),
  obj({ mode: { const: 'byName' }, name: { ...str('Named face region, mesh, group or material name.'), minLength: 1 }, forceJs: bool('Force JS fallback.') }, ['mode', 'name'])
], description: '3D face-region descriptor or selection returned by uv.selectRegion; not a rectangle in UV space.' };
const pbr = obj({
  baseColor: color, emissive: color, metalness: bounded(0, 1, 'Metallic fraction.'), roughness: bounded(0, 1, 'Roughness.'),
  emissiveIntensity: { type: 'number', minimum: 0 }, specularIntensity: bounded(0, 1, 'Specular intensity; prefer IOR to avoid double attenuation.'),
  clearcoat: bounded(0, 1, 'Clearcoat amount.'), clearcoatRoughness: bounded(0, 1, 'Clearcoat roughness.'),
  transmission: bounded(0, 1, 'Transmission amount.'), thickness: bounded(0, 10, 'Glass/volume thickness (0–10).'),
  thinWalled: bool('Treat transmissive surface as thin-walled sheet without volumetric refraction.'),
  ior: bounded(1, 2.5, 'Index of refraction.'),
  sheen: bounded(0, 1, 'Sheen amount.'), sheenRoughness: bounded(0, 1, 'Sheen roughness.'), sheenColor: color,
  opacity: bounded(0, 1, 'Opacity; transparency is derived automatically.')
}, [], 'Supported agent PBR patch keys; baseColor is used instead of Three.js color.');
const pbrSpec = obj({
  baseColor: color, colorLinear: vector(3, 'Linear RGB (supports HDR > 1.0 when provided without a conflicting baseColor).'),
  metalness: bounded(0, 1, 'Metallic fraction; pure materials normalize to 0 or 1.'), roughness: bounded(0, 1, 'Roughness.'),
  ior: bounded(1, 2.5, 'Index of refraction.'), specularIntensity: bounded(0, 1, 'Optional specular intensity; do not combine with non-default IOR to reproduce the same F0.'),
  opacity: bounded(0, 1, 'Opacity.'), transparent: bool('Explicit transparency; otherwise derived from opacity.'),
  emissive: color, emissiveIntensity: { type: 'number', minimum: 0 },
  clearcoat: bounded(0, 1, 'Clearcoat amount.'), clearcoatRoughness: bounded(0, 1, 'Clearcoat roughness.'),
  transmission: bounded(0, 1, 'Transmission amount.'), sheen: bounded(0, 1, 'Sheen amount.'),
  sheenRoughness: bounded(0, 1, 'Sheen roughness.'), sheenColor: color
}, [], 'Full calibrated PBR specification. Unsupported Blender-only layers are rejected rather than emulated.');
const pbrCalibrationOptions = obj({
  albedoPolicy: en(['realtime', 'photoreal'], 'Albedo validation policy; both use the supplied 30–240 sRGB envelope.'),
  allowLayeredMetalness: bool('Allow intermediate metalness only for an explicit layered mask.')
});
const pbrApplyOptions = obj({
  ...pbrCalibrationOptions.properties,
  slotIndex: { type: 'integer', minimum: 0, description: 'Optional material slot; omitted patches every slot.' },
  materialName: { ...str('Optional material name.'), minLength: 1, maxLength: 200 }
});
const pbrValidateOptions = obj({
  ...pbrCalibrationOptions.properties,
  maxTextureSize: { type: 'integer', minimum: 64, maximum: 4096, description: 'Maximum accepted texture dimension; default 2048.' }
});
const ingestOptions = obj({
  uvChannel: channel, wrap: en(['repeat', 'clamp', 'mirror'], 'Wrapping mode.'),
  repeat: vector(2, 'UV repeat.'), offset: vector(2, 'UV offset.'), rotation: num('Texture rotation radians; normal maps must remain zero.'),
  flipY: bool('Vertical flip.'), normalConvention: en(['opengl', 'directx'], 'DirectX inverts the green channel.'),
  roughnessMode: en(['roughness', 'glossiness'], 'Glossiness is inverted to roughness.'), bumpScale: bounded(0, 10, 'Height-to-bump strength.'),
  slotIndex: { type: 'integer', minimum: 0 }, materialName: { ...str('Optional material name.'), minLength: 1, maxLength: 200 }
});
const textureSet = obj({
  baseColor: { type: ['string', 'null'] }, normal: { type: ['string', 'null'] }, roughness: { type: ['string', 'null'] },
  metalness: { type: ['string', 'null'] }, ao: { type: ['string', 'null'] }, emissive: { type: ['string', 'null'] }, height: { type: ['string', 'null'] }
}, [], 'Map slot to registered textureId; null removes that map.');
const assetTypes = ['auto', 'glb', 'gltf', 'fbx', 'obj', 'stl', 'ply', 'hdr', 'exr', 'texture'];
const importOptions = obj({ type: en(assetTypes, 'Explicit type or auto inference.'), name: str('Imported root name.'),
  position: vector(3, 'Root position.'), scale: scalarVector(3, 'Root scale.'), colorSpace: en(['srgb', 'linear'], 'For image assets.'), onProgress: callback
});
const approve = obj({ confirm: bool('Request trusted user approval; never a confirmation bypass.') });
const vec3OrObj = description => ({
  anyOf: [
    vector(3, description),
    obj({ x: num('X coordinate.'), y: num('Y coordinate.'), z: num('Z coordinate.') }, ['x', 'y', 'z'], description)
  ],
  description
});
const cameraOpticsFields = {
  focalLength: bounded(8, 300, 'Focal length in millimeters (8–300 mm).'),
  focalLengthMm: bounded(8, 300, 'Alias for focalLength in millimeters.'),
  fov: bounded(1, 150, 'Vertical field of view in degrees (used when focalLength is omitted).'),
  sensorWidth: bounded(1, 100, 'Sensor width in millimeters; default 36.'),
  sensorWidthMm: bounded(1, 100, 'Alias for sensorWidth in millimeters.'),
  sensorHeight: bounded(1, 100, 'Sensor height in millimeters; default 24.'),
  sensorHeightMm: bounded(1, 100, 'Alias for sensorHeight in millimeters.'),
  sensorFit: en(['vertical', 'horizontal', 'auto'], 'Sensor fit mode; default vertical.'),
  shiftX: bounded(-1, 1, 'Horizontal lens shift (-1..1).'),
  shiftY: bounded(-1, 1, 'Vertical lens shift (-1..1).'),
  focusDistance: bounded(0.01, 10000, 'DOF focus distance in scene units.'),
  apertureFstop: bounded(0, 64, 'Aperture f-stop (0 disables DOF blur).'),
  dof: bool('Enable depth of field.'),
  dofEnabled: bool('Alias for dof.'),
  frameFillRatio: bounded(0.3, 0.95, 'Target framing fill ratio (0.3–0.95).'),
  near: { type: 'number', exclusiveMinimum: 0, description: 'Near clipping plane (> 0).' },
  far: { type: 'number', exclusiveMinimum: 0, description: 'Far clipping plane (> near).' }
};

function definition(id, description, params, args, result, pitfalls, related, extra = {}) {
  const properties = Object.fromEntries(params.map(({ name, required, ...schema }) => [name, schema]));
  return {
    id, toolId: id, method: id, kind: 'api', label: id, description,
    when: `Use this operation to ${description.charAt(0).toLowerCase()}${description.slice(1)}`,
    params, parameters: obj(properties, params.filter(v => v.required).map(v => v.name), 'Signature order; HTTP transport sends positional args.'),
    argsSchema: { type: 'array', prefixItems: params.map(({ name, required, ...schema }) => schema),
      minItems: params.reduce((n, value, index) => value.required ? index + 1 : n, 0), maxItems: params.length, items: false },
    returns: { data: result, success: ERROR_CONTRACT.success, failure: ERROR_CONTRACT.failure }, errors: ERROR_CONTRACT,
    examples: [{ method: id, args }], exampleCall: `await agent.${id}(${args.map(v => JSON.stringify(v)).join(', ')})`,
    steps: ['Discover prerequisite object, asset or control ids using related tools.', 'Call the method with the documented arguments; inspect ok, then data or error.'],
    pitfalls: [pitfalls, 'A ToolDef documents a contract, not proof of a working handler. available is null when no public facade is supplied.'],
    related, agentCallable: true, requiresConfirm: false, ...extra
  };
}

/** Signatures match the public facade and its asset/geometry/animation/tutorial adapters. */
export const API_TOOL_DEFS = [
  definition('exec', 'Execute isolated JavaScript against a mirrored studio scene.', [p('code', { ...str('Worker source, at most 200000 characters; use studio and $(agentId).'), maxLength: 200000 }), opt('options', obj({ label: str('Undo label.'), timeout: bounded(1, 120000, 'Worker timeout milliseconds; default 30000.', true), dryRun: bool('Preview without changing the live scene.'), autoCommit: bool('false leaves an explicit transaction open.'), confirm: bool('Request approval if the script deletes objects.') }))], ["$('obj_1').position.x = 2; return $('obj_1').name;", { dryRun: true }], '{value,logs,changes,txId,dryRun,autoCommit}; exec also exposes top-level value/logs.', 'Requires worker CSP isolation and no pending writes/transactions. Main-thread DOM, Modifiers, Physics and sceneManager are unsupported (E_UNSUPPORTED); inspect caps.features.execStudioMethods for supported studio.* helpers.', ['tx.commit', 'observe.logs', 'caps']),
  definition('caps', 'Discover tool contracts, shortcuts, limits and live-DOM audit differences.', [opt('options', obj({ deep: bool('Visit dock and inspector tabs only; default false.') }))], [], 'Capability descriptor with tools, shortcuts, features, limits and audit.', 'Automatic mappings do not prove event-handler coverage; absent historical controls are not unmapped.', ['ui.list', 'docs.all']),
  definition('scene.tree', 'Inspect the scene hierarchy with stable agentIds.', [opt('options', obj({ depth: { type: 'integer', minimum: 0, description: 'Maximum child depth; default 20.' }, compact: bool('Omit children.') }))], [], 'Array of root descriptors with transform, material and children.', 'System/helper nodes are excluded. Names are not stable ids.', ['scene.find', 'scene.info']),
  definition('scene.find', 'Find scene objects by name substring, id, type, tag or material name.', [opt('query', obj({ name: str('Case-insensitive name substring.'), agentId: idSchema, type: str('Exact Three.js type.'), tag: str('One user tag.'), materialName: str('Exact material name.') }))], [{ name: 'Cube', type: 'Mesh' }], 'Compact object descriptor array.', 'No regex, exact-name option or tags array is accepted by this facade.', ['scene.tree', 'scene.info']),
  definition('scene.get', 'Explain the restriction on public live scene handles.', [], [], 'Always an E_PERMISSION error; mirrored handles are exposed only inside exec.', 'Do not call scene.get(id) expecting an Object3D. Use scene.info(id) or $(id) inside isolated exec.', ['scene.info', 'exec'], { agentCallable: false }),
  definition('scene.info', 'Read mesh geometry, bounds, bones, morph targets and PBR material details.', [p('agentId', idSchema)], ['obj_1'], 'Object descriptor including materials with matId and textureIds.', 'Geometry/material sharing and animation bindings require care; a scene id is not a material id.', ['scene.find', 'material.listMaps']),
  definition('scene.select', 'Replace the current selection with an array of scene agentIds.', [p('ids', arr(idSchema, 'Array only; [] clears selection.'))], [['obj_1']], 'The selected id array.', 'A scalar id and additive options are not supported. Selection controls many inspector/UV prerequisites.', ['scene.find', 'ui.list']),
  definition('scene.focus', 'Frame a scene object in the viewport.', [p('agentId', idSchema)], ['obj_1'], '{agentId}.', 'Camera state and empty geometry can affect framing.', ['scene.select', 'observe.screenshot']),
  definition('scene.rename', 'Rename an object while preserving its agentId.', [p('agentId', idSchema), p('name', { ...str('Nonempty name; surrounding whitespace is trimmed.'), minLength: 1, maxLength: 200 })], ['obj_1', 'Hero'], 'Updated compact descriptor.', 'Names are made unique. Name-bound animation tracks can be affected.', ['scene.info', 'undo']),
  definition('scene.delete', 'Delete one scene object and its descendants after user approval.', [p('agentId', idSchema), opt('options', approve)], ['obj_1', { confirm: true }], '{agentId,deleted:true}.', 'Destructive: inspect descendants first. This accepts one id, not an array.', ['scene.tree', 'undo'], { requiresConfirm: true }),
  definition('scene.clear', 'Clear all user scene objects after user approval.', [opt('options', approve)], [{ confirm: true }], '{cleared:true}.', 'Destructive: not a selection or console clear. Helpers are outside agent-visible scope.', ['scene.tree', 'undo'], { requiresConfirm: true }),
  definition('object.create', 'Create a structured 3D primitive or group inside an undoable transaction.', [p('spec', obj({
    type: en(['cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'group'], 'Primitive kind; default cube.'),
    name: { ...str('Object name (1–200 chars).'), minLength: 1, maxLength: 200 },
    position: vector(3, 'World/local position [x,y,z].'),
    rotation: vector(3, 'Euler rotation radians [rx,ry,rz].'),
    scale: { type: 'array', items: { type: 'number', exclusiveMinimum: 0 }, minItems: 3, maxItems: 3, description: 'Positive scale [sx,sy,sz].' },
    dimensions: obj({
      size: bounded(0.01, 500, 'Uniform size.'), width: bounded(0.01, 500, 'Width.'), height: bounded(0.01, 500, 'Height.'), depth: bounded(0.01, 500, 'Depth.'),
      radius: bounded(0.01, 500, 'Radius.'), radiusTop: bounded(0.01, 500, 'Top radius.'), radiusBottom: bounded(0.01, 500, 'Bottom radius.'), tube: bounded(0.01, 500, 'Torus tube radius.'),
      segments: bounded(3, 96, 'Subdivision segments.', true), radialSegments: bounded(3, 48, 'Torus radial segments.', true), tubularSegments: bounded(3, 96, 'Torus tubular segments.', true),
    }, [], 'Optional primitive dimensions.'),
    color: color,
    roughness: bounded(0, 1, 'Initial roughness.'),
    metalness: bounded(0, 1, 'Initial metalness.'),
    visible: bool('Initial visibility; default true.'),
    parentId: { anyOf: [idSchema, { type: 'null' }], description: 'Optional parent agentId.' },
    select: bool('Select created object; default false.'),
  }, [], 'Structured primitive specification.'))], [{ type: 'cube', name: 'HeroCube', position: [0, 1, 0], color: '#3b82f6' }], 'Compact object descriptor with agentId and bounds.', 'Runs inside a single undoable transaction. Rejects unsupported primitive types or non-positive scales.', ['object.transform', 'material.set', 'undo']),
  definition('object.transform', 'Update position, rotation, scale or visibility of an existing scene object in one undoable transaction.', [p('agentId', idSchema), p('patch', obj({
    position: vector(3, 'Position [x,y,z] (or delta when relative=true).'),
    rotation: vector(3, 'Euler radians [rx,ry,rz] (or delta when relative=true).'),
    scale: { type: 'array', items: { type: 'number', exclusiveMinimum: 0 }, minItems: 3, maxItems: 3, description: 'Positive scale [sx,sy,sz] (or multiplier when relative=true).' },
    visible: bool('Visibility flag.'),
    relative: bool('Apply position/rotation as additive delta and scale as multiplier; default false.'),
  }, [], 'Transform patch object.'))], ['obj_1', { position: [2, 1, 0], scale: [1.5, 1.5, 1.5] }], 'Updated object descriptor with transform and bounds.', 'Requires at least one transform field and positive finite scale components.', ['object.create', 'scene.info', 'undo']),
  definition('camera.list', 'List all scene cameras with active/view state, world position, optics and clip planes.', [], [], 'Array of {agentId,name,active,lookingThrough,position,optics,near,far}.', 'Lists persisted scene cameras managed by CameraManager, not the viewport orbit camera.', ['camera.create', 'camera.setActive', 'camera.lookThrough']),
  definition('camera.create', 'Create a scene camera object with physical lens, sensor, shift, DOF and clip settings.', [opt('options', obj({ name: { ...str('Camera name; default Camera.'), minLength: 1, maxLength: 200 }, position: vec3OrObj('World position [x,y,z] or {x,y,z}.'), target: vec3OrObj('Look-at target [x,y,z] or {x,y,z}.'), makeActive: bool('Make the created camera active; default true.'), ...cameraOpticsFields }, [], 'Camera creation options.'))], [{ name: 'HeroCam', position: [6, 4, 8], target: [0, 1, 0], focalLength: 50 }], '{agentId,name,active,optics}.', 'far must exceed near. Creating a camera records an undoable scene command.', ['camera.list', 'camera.configure', 'camera.frame']),
  definition('camera.configure', 'Configure lens, sensor, shift, DOF and clip planes on an existing scene camera with undo support.', [p('agentId', idSchema), opt('options', obj({ ...cameraOpticsFields, description: str('Optional undo label.'), recordHistory: bool('Record undo history; default true.') }, [], 'Camera optics and clip patch.'))], ['obj_1', { focalLength: 85, apertureFstop: 2.8, dof: true }], 'Updated configuration {agentId,name,...optics,near,far}.', 'Rejects invalid clip ranges where far <= near or near <= 0. Pass a camera agentId from camera.list.', ['camera.list', 'camera.frame', 'undo']),
  definition('camera.setActive', 'Set the active scene camera used for rendering and camera view.', [p('agentId', idSchema)], ['obj_1'], '{agentId,name,active:true}.', 'Does not automatically enter look-through view; call camera.lookThrough(agentId) to switch viewport.', ['camera.list', 'camera.lookThrough']),
  definition('camera.frame', 'Position and aim a scene camera to frame a target object or current selection.', [p('agentId', idSchema), opt('targetId', { anyOf: [idSchema, { type: 'null' }, arr(idSchema, 'Array of target object agentIds.')], description: 'Target object agentId, array of agentIds, or null/[] to frame current selection.' }), opt('options', obj({ fillRatio: bounded(0.3, 0.95, 'Target frame fill ratio (0.3–0.95).'), padding: bounded(1, 2, 'Extra distance multiplier (1–2).') }, [], 'Framing options.'))], ['obj_1', 'obj_2', { fillRatio: 0.8 }], '{agentId,name,targetId,position,framed:true}.', 'Ground, sky, camera bodies and helpers are excluded from framing bounds. Fails with E_NOT_FOUND if no frameable target exists.', ['camera.list', 'camera.lookThrough', 'scene.select']),
  definition('camera.lookThrough', 'Enter look-through view for a scene camera, or pass null to exit back to the viewport camera.', [opt('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Camera agentId to look through; null exits camera view.' })], ['obj_1'], '{agentId,name,lookingThrough,active:true} or {lookingThrough:null,active:false,exited}.', 'Entering camera view hides the camera body/frustum helper and sets that camera active.', ['camera.list', 'camera.setActive', 'observe.screenshot']),
  definition('assets.importURL', 'Import a model or image asset from a URL.', [p('url', { ...str('HTTP(S), same-origin relative URL, uploaded blob, or bounded PNG/JPEG/WebP data URL.'), minLength: 1 }), opt('options', importOptions)], ['models/model.glb', { type: 'glb', name: 'ImportedModel', scale: 1 }], 'Model handle {assetId,agentId,clips,textures,bones,size}, or image texture handle.', 'External HTTP resources use the server proxy allowlist. Models and batches have 50MB/5000-object limits; onProgress is browser-only.', ['assets.list', 'scene.tree']),
  definition('assets.importFiles', 'Import a browser File array or FileList supplied by the user.', [p('files', files)], [], 'Array of imported asset handles.', 'JSON paths are not File objects. A batch is limited to 50MB; files also provide dependencies to model loaders.', ['assets.pickFile', 'assets.importURL'], { agentCallable: false, browserOnly: true, examples: [{ method: 'assets.importFiles', browserCall: 'const picked = await agent.assets.pickFile({accept:".glb"}); if (picked.ok && picked.data) await agent.assets.importFiles([picked.data]);' }], exampleCall: 'const picked = await agent.assets.pickFile({accept:".glb"}); if (picked.ok && picked.data) await agent.assets.importFiles([picked.data]);' }),
  definition('assets.pickFile', 'Ask the user to choose one local file through a trusted browser gesture.', [opt('options', obj({ accept: str('File accept filter; default common model/image formats.') }))], [{ accept: '.glb,.gltf' }], 'One browser File or null on cancellation.', 'No multiple option is supported. File objects cannot be faithfully serialized over HTTP; prefer importURL for remote automation.', ['assets.importFiles', 'assets.importURL'], { browserOnly: true }),
  definition('assets.list', 'List imported asset records that still have live scene roots.', [], [], 'Asset catalogue with assetId, source, type and available object/texture ids.', 'Records are an asset catalogue, not the entire scene or every material-created texture.', ['assets.delete', 'assets.loadTexture']),
  definition('assets.loadTexture', 'Load and register an image, HDR or EXR texture.', [p('source', { anyOf: [str('URL or image data URL.'), { 'x-js-type': 'File', description: 'Browser File; not JSON serializable.' }] }), opt('options', obj({ type: en(['texture', 'hdr', 'exr', 'auto'], 'Explicit loader type; URL default texture.'), name: str('Texture name.'), colorSpace: en(['srgb', 'linear'], 'Color textures use srgb; data maps use linear.') }))], ['models/albedo.png', { type: 'texture', colorSpace: 'srgb' }], '{textureId,assetId,size:[width,height],format}.', 'GPU maximum texture size and 50MB resource limits apply. Set HDR/EXR type explicitly for URL loads.', ['material.setMap', 'assets.list']),
  definition('assets.delete', 'Delete an asset catalogue entry and its model or unassigned texture.', [p('assetId', str('assetId from assets.list, not textureId.')), opt('options', approve)], ['asset_1', { confirm: true }], '{assetId,deleted:true}.', 'Destructive. Assigned textures cannot be deleted until their scene material maps are removed.', ['assets.list', 'material.setMap'], { requiresConfirm: true }),
  definition('material.create', 'Create a named physical PBR material and register its matId.', [p('name', str('Material name; empty string falls back to Material.')), opt('pbr', pbr)], ['Copper', { baseColor: '#b87333', roughness: 0.3, metalness: 1 }], 'matId string, e.g. mat_1.', 'Pass supported agent PBR keys; color, map and arbitrary Three.js options are not accepted.', ['material.assign', 'material.set']),
  definition('material.calibrate', 'Normalize and validate a full PBR specification without mutating the scene.', [p('spec', pbrSpec), opt('options', pbrCalibrationOptions)], [{ baseColor: '#f7cfbf', metalness: 0.85, roughness: 0.25, ior: 1.5 }], '{ok,spec,colorLinear,warnings,issues,policy}.', 'Pure metals normalize to metalness 1; error-level albedo issues must be corrected before applySpec.', ['material.applySpec', 'material.validate']),
  definition('material.validate', 'Validate live material scalars, physical layers, color spaces, UVs and texture budgets.', [p('agentId', idSchema), opt('options', pbrValidateOptions)], ['obj_1'], '{ok,errors,warnings,checks,materials}.', 'Read-only; visual LookDev still requires rendered multi-zoom inspection.', ['material.calibrate', 'scene.info', 'material.listMaps']),
  definition('material.applySpec', 'Clone and apply one calibrated PBR specification in a single undoable agent transaction.', [p('agentId', idSchema), p('spec', pbrSpec), opt('options', pbrApplyOptions)], ['obj_1', { baseColor: '#f7cfbf', metalness: 1, roughness: 0.25, ior: 1.5 }, { materialName: 'MAT-copper_satin' }], '{agentId,calibration,materials}.', 'Preserves maps and material slots; slotIndex limits the patch. Shared source materials are not mutated.', ['material.calibrate', 'material.validate', 'undo']),
  definition('material.ingest', 'Attach a texture set with correct color spaces and optional DirectX/glossiness conversion in one transaction.', [p('agentId', idSchema), p('maps', textureSet), opt('options', ingestOptions)], ['obj_1', { baseColor: 'tex_1', normal: 'tex_2', roughness: 'tex_3', ao: 'tex_4' }, { normalConvention: 'directx', repeat: [2, 2] }], '{agentId,maps,materials}; map keys use agent slot names.', 'Normal-map UV rotation must be zero. Pixel conversion requires decodable same-origin image data; AO uses aoMap, not albedo multiplication.', ['assets.loadTexture', 'material.listMaps', 'material.validate']),
  definition('material.assign', 'Assign a registered material to a mesh, replacing its material array.', [p('agentId', idSchema), p('matId', str('Material id returned by material.create.'))], ['obj_1', 'mat_1'], '{agentId,matId}.', 'A mesh id is required. No material slot option is supported; this replaces every material slot.', ['material.create', 'scene.info']),
  definition('material.set', 'Clone and patch every material on a scene mesh (including thickness and thinWalled).', [p('agentId', idSchema), p('patch', pbr)], ['obj_1', { roughness: 0.4, baseColor: '#ff8800', thickness: 0.25, thinWalled: false }], 'Updated material detail array with thickness and thinWalled.', 'The first argument is a mesh agentId, not matId. Cloning avoids mutating other meshes sharing the original materials. Supports thickness (0..10) and thinWalled (boolean).', ['material.assign', 'scene.info']),
  definition('material.listMaps', 'Inspect supported texture map slots on a scene mesh.', [p('agentId', idSchema)], ['obj_1'], 'Object mapping baseColor/normal/roughness/metalness/ao/emissive/height to per-material texture arrays.', 'The first argument is a mesh agentId. Empty slots are null.', ['material.setMap', 'scene.info']),
  definition('material.setMap', 'Clone mesh materials and attach or remove a texture map.', [p('agentId', idSchema), p('slot', en(['baseColor', 'normal', 'roughness', 'metalness', 'ao', 'emissive', 'height'], 'Agent map slot, not raw Three.js map property.')), p('textureId', { type: ['string', 'null'], description: 'Registered texture id; null removes the map.' }), opt('options', obj({ uvChannel: channel, wrap: en(['repeat', 'clamp', 'mirror'], 'Wrapping mode.'), repeat: vector(2, 'UV repeat.'), offset: vector(2, 'UV offset.'), rotation: num('Texture rotation radians.'), flipY: bool('Vertical flip; default false.') }))], ['obj_1', 'baseColor', 'tex_1', { repeat: [2, 2], wrap: 'repeat', uvChannel: 0 }], '{agentId,slot,textureId}; attached texture is cloned and receives a new textureId.', 'The mesh must have the requested UV channel. Color space is chosen by slot; use baseColor instead of map.', ['assets.loadTexture', 'material.listMaps', 'uv.list']),
  definition('uv.list', 'Inspect available UV channels and their coordinate bounds on a mesh.', [p('agentId', idSchema)], ['obj_1'], '{meshAgentId,channels:[{channel,attribute,vertices,min,max}]}.', 'No coordinate sampling or limit option is exposed. Only triangle BufferGeometry and channels 0–3 are supported.', ['uv.unwrap', 'scene.info']),
  definition('uv.unwrap', 'Generate and pack UV charts using xatlas-wasm, Rust-accelerated LSCM conformal, smart, or cube projection.', [p('agentId', idSchema), opt('options', obj({ method: en(['smart', 'cube', 'xatlas', 'lscm', 'conformal', 'angle'], 'xatlas/lscm/conformal/smart/cube supported; angle returns E_UNSUPPORTED.'), angleLimit: bounded(0, 180, 'Degrees; default 66, smart only.'), margin, channel, padding: bounded(0, 64, 'xatlas pixel padding.'), resolution: bounded(0, 8192, 'xatlas target atlas resolution.', true), texelsPerUnit: bounded(0, 4096, 'xatlas texels per unit.'), maxChartArea: num('xatlas max chart area.'), normalDeviationWeight: num('xatlas normal deviation weight.'), normalSeamWeight: num('xatlas normal seam weight.'), rotateCharts: bool('Allow chart rotation in xatlas.'), bruteForce: bool('Enable xatlas bruteForce packing.'), rotate: bool('Allow island rotation.'), averageScale: bool('Equalize island texel density.'), seamKeys: arr(str('Quantized edge seam key.')), forceJs: bool('Force JS solver fallback.'), textureResolution: bounded(1, 16384, 'Reference resolution for quality metrics.') }))], ['obj_1', { method: 'xatlas', margin: 0.02, channel: 0 }], 'UV summary including charts, utilization, vertices, faces, accelBackend, and SOTA quality metrics.', 'xatlas preserves indexed geometry, material groups, skin weights, and morph attributes; angle returns E_UNSUPPORTED.', ['uv.diagnose', 'uv.pack', 'uv.list', 'undo']),
  definition('uv.diagnose', 'Compute quantitative UV quality diagnostics (islands, flipped triangles, angle/area stretch, utilization, bounds, texel density) via fused Rust WASM kernel.', [p('agentId', idSchema), opt('options', obj({ channel, textureResolution: bounded(1, 16384, 'Reference texture resolution; default 1024.'), forceJs: bool('Force JS fallback.') }))], ['obj_1', { channel: 0, textureResolution: 1024 }], '{meshAgentId,channel,attribute,triangleCount,islands,flippedTriangles,outOfBoundsCount,bounds,utilization,angleStretch,areaStretch,texelDensity,accelBackend}.', 'Read-only quantitative UV audit accelerated by crates/mesh_kernel.', ['uv.unwrap', 'uv.pack', 'uv.list']),
  definition('uv.project', 'Project mesh UVs from a preset, camera direction or explicit direction vector.', [p('agentId', idSchema), opt('options', obj({ from: { anyOf: [en(['front', 'back', 'left', 'right', 'top', 'bottom', 'camera'], 'Projection direction; default front.'), vector(3, 'Nonzero direction.')] }, channel, scale: scalarVector(2, 'UV scale.'), offset: vector(2, 'UV offset.') }))], ['obj_1', { from: 'camera', channel: 0, scale: [1, 1], offset: [0, 0] }], 'Projection summary with meshAgentId, channel, from, scale and offset.', 'Camera mode projects world coordinates orthographically along camera direction, not a perspective screenshot. Other directions use local geometry.', ['scene.focus', 'uv.list', 'undo']),
  definition('uv.pack', 'Pack existing UV islands into [0,1]^2 with optional texel-density equalization via Rust WASM.', [p('agentId', idSchema), opt('options', obj({ margin, rotate: bool('Allow chart rotation; default true.'), averageScale: bool('Equalize island texel density before packing; default false.'), channel, forceJs: bool('Force JS fallback.'), textureResolution: bounded(1, 16384, 'Reference resolution for quality metrics.') }))], ['obj_1', { margin: 0.02, rotate: true, averageScale: true, channel: 0 }], 'Packing summary including charts, packingScale, margin, rotate, accelBackend, and quality metrics.', 'Existing UVs are required. Excess chart margins can fail E_TOO_LARGE.', ['uv.unwrap', 'uv.diagnose', 'uv.list']),
  definition('uv.transform', 'Transform mesh UVs around the fixed pivot [0.5,0.5], optionally by face region.', [p('agentId', idSchema), opt('options', obj({ channel, offset: vector(2, 'Translation.'), scale: scalarVector(2, 'UV scale.'), rotation: num('Radians.'), region: { anyOf: [region, { type: 'null' }], description: 'null selects all faces.' }, forceJs: bool('Force JS fallback.') }))], ['obj_1', { scale: [0.5, 0.5], offset: [0.25, 0], rotation: 0 }], 'UV summary with faceIndices/transformedFaces, or modified:false for an empty region.', 'No custom center or vertex indices option is supported; operation clones and expands indexed geometry.', ['uv.selectRegion', 'uv.list', 'undo']),
  definition('uv.selectRegion', 'Resolve a 3D face region without changing scene selection.', [p('agentId', idSchema), opt('region', region)], ['obj_1', { mode: 'box', min: [-1, -1, -1], max: [1, 1, 1], space: 'local' }], '{meshAgentId,mode,faceCount,faceIndices}.', 'Box/sphere tests use face centroids. This is not a UV rectangle or a vertex-selection operation.', ['uv.transform', 'scene.info']),
  definition('decal.project', 'Project or bake an image decal onto a target mesh.', [p('options', obj({ meshAgentId: idSchema, textureId: str('Registered source texture id.'), position: vector(3, 'World-space projector center.'), normal: vector(3, 'Nonzero world-space facing normal.'), size: scalarVector(3, 'Positive world-space projector size.'), rotation: num('Radians about normal.'), opacity: bounded(0, 1, 'Opacity; default 1.'), blendMode: en(['normal'], 'Only normal blending is implemented.'), bake: bool('Bake into base maps instead of creating geometry; default false.') }, ['meshAgentId', 'textureId', 'position', 'normal', 'size']))], [{ meshAgentId: 'obj_1', textureId: 'tex_1', position: [0, 1, 0], normal: [0, 1, 0], size: [0.5, 0.5, 0.5], bake: false }], 'Created decal summary, or baked map/texture summary with decalAgentId:null.', 'Skinned meshes/active morphs require baking. Baking rejects overlapping/wrapped UVs, unsupported textures and unsafe material groups.', ['assets.loadTexture', 'uv.unwrap', 'undo']),
  definition('anim.clips', 'List animation clips on an object root.', [opt('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Object agentId; null resolves unique animated or selected object.' })], ['obj_1'], '[{clipId,name,duration,tracks}].', 'Use clipId when names are duplicated. Imported mesh children may not own root clips.', ['anim.play', 'anim.retarget']),
  definition('anim.play', 'Play one clip, transitioning away from other actions.', [p('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Object agentId; null resolves unique animated or selected object.' }), p('clipId', str('Clip id or unique exact clip name.')), opt('options', obj({ loop: bool('true repeats; false plays once and clamps final pose.'), speed: { type: 'number', exclusiveMinimum: 0, description: 'Positive time scale; default 1.' }, weight: bounded(0, 1, 'Blend weight; default 1.'), fadeIn: { type: 'number', minimum: 0, description: 'Transition seconds; default 0.' } }))], ['obj_1', 'Walk', { loop: true, speed: 1 }], '{id,clipId,loop,speed,weight,fadeIn}.', 'loop is boolean, not once/repeat/pingpong. Calling play again resets the action; use pause for zero speed.', ['anim.clips', 'anim.pause', 'anim.blend']),
  definition('anim.stop', 'Stop all animation actions on an object root.', [opt('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Object agentId; null resolves unique animated or selected object.' })], ['obj_1'], '{id,stopped:true}.', 'No optional clip argument is supported. Stopping may restore original property values.', ['anim.pause', 'anim.play']),
  definition('anim.pause', 'Pause an existing object mixer without resetting playback time.', [opt('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Object agentId; null resolves unique animated or selected object.' })], ['obj_1'], '{id,paused}.', 'There is no paused=false argument. Play/blend resume the mixer; play also resets its clip.', ['anim.seek', 'anim.play']),
  definition('anim.seek', 'Seek active actions to a nonnegative time in seconds.', [p('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Object agentId; null resolves unique animated or selected object.' }), p('time', { type: 'number', minimum: 0, description: 'Seconds, not timeline frames.' })], ['obj_1', 1.25], '{id,time}.', 'Play a clip first; no mixer returns E_NOT_FOUND. Repeating actions wrap, one-shot actions clamp.', ['anim.pause', 'anim.clips']),
  definition('anim.blend', 'Blend a nonempty array of clip weights on one object root.', [p('agentId', { anyOf: [idSchema, { type: 'null' }], description: 'Object agentId; null resolves unique animated or selected object.' }), p('entries', { ...arr(obj({ clipId: str('Clip id or unique name.'), weight: bounded(0, 1, 'Blend weight.') }, ['clipId', 'weight']), 'Unique clips; weights are not automatically normalized.'), minItems: 1 }), opt('options', obj({ duration: { type: 'number', minimum: 0, description: 'Transition seconds; default 0.' } }))], ['obj_1', [{ clipId: 'Idle', weight: 0.5 }, { clipId: 'Walk', weight: 0.5 }], { duration: 0.3 }], '{id,clips:[{clipId,weight}],duration}.', 'Entries must resolve to distinct clips. New blend actions loop; actions omitted from entries fade out and stop.', ['anim.clips', 'anim.play']),
  definition('anim.retarget', 'Retarget all source clips onto a compatible target named-bone hierarchy.', [p('sourceId', idSchema), p('targetId', idSchema), opt('mapping', { type: 'object', additionalProperties: { type: 'string' }, description: 'Source bone name to target bone name; default matching names.' })], ['obj_1', 'obj_2', { Hips: 'pelvis' }], '{sourceId,targetId,supported,retargeted,clips,limitations}; unsupported rigs return supported:false with code:E_UNSUPPORTED inside successful data.', 'Only named-bone position/quaternion tracks are supported. Samples are 30 fps; scale, morphs, IK and constraints are not transferred.', ['anim.clips', 'scene.info']),
  definition('anim.mixer', 'Access the live Three.js mixer in the browser.', [p('agentId', idSchema)], ['obj_1'], 'Live AnimationMixer in the success data field.', 'Not a JSON-safe handle; remote serialization may fail. Mutations bypass the high-level playback API.', ['anim.play', 'anim.pause'], { agentCallable: false, browserOnly: true }),
  definition('anim.onEnd', 'Subscribe a browser callback to final animation completion.', [p('agentId', idSchema), p('callback', callback)], [], 'Unsubscribe function in success data.', 'Functions cannot travel over JSON. Repeating clips do not normally finish; unsubscribe to release listeners.', ['anim.play', 'anim.stop'], { agentCallable: false, browserOnly: true, examples: [{ method: 'anim.onEnd', browserCall: 'const result = await agent.anim.onEnd("obj_1", event => console.log(event)); if (result.ok) result.data();' }], exampleCall: 'const result = await agent.anim.onEnd("obj_1", event => console.log(event)); if (result.ok) result.data();' }),
  definition('observe.screenshot', 'Capture the current viewport as an image data URL.', [opt('options', obj({ format: en(['png', 'jpeg', 'webp'], 'Default png.'), width: bounded(1, 4096, 'Output width; defaults to canvas width.', true), height: bounded(1, 4096, 'Output height; defaults to source aspect ratio.', true), viewportOnly: bool('Must remain true; false returns E_UNSUPPORTED.') }))], [{ format: 'png', width: 960, viewportOnly: true }], 'Image data URL string.', 'Full-DOM capture is unsupported. quality is fixed internally, not a supported option; cross-origin textures may taint capture.', ['scene.focus', 'observe.state']),
  definition('observe.logs', 'Read bounded recent log entries with severity/source filters.', [opt('query', obj({ since: num('Unix timestamp milliseconds, not seq.'), level: en(['debug', 'log', 'info', 'warn', 'error'], 'Minimum severity.'), source: str('Exact source filter.'), limit: { type: 'integer', minimum: 1, description: 'Maximum entries; default 200.' } }))], [{ level: 'warn', limit: 50 }], 'Log entry array with seq, ts, level, source, message and optional data.', 'Buffer history is bounded and may omit old entries.', ['exec', 'observe.state']),
  definition('observe.state', 'Read active panels, selection, mode, dirty state, object count and fps.', [], [], '{activePanel,selection,mode,dirty,objectCount,fps}.', 'dirty reflects canUndo, not a persisted-save comparison. State is not a project backup.', ['scene.tree', 'ui.activePanel']),
  definition('observe.performance', 'Read renderer/frame counters without a benchmark run.', [], [], '{fps,drawCalls,tris,textures,gpuMemMB:null}.', 'GPU memory is unavailable; counters are instantaneous, not benchmark evidence.', ['observe.state', 'observe.screenshot']),
  definition('tx.begin', 'Begin an explicit labelled deep-snapshot scene transaction.', [opt('label', str('Undo label; default Agent action.'))], ['UV edit'], 'txId string.', 'Deep mode is always enabled by the facade; no options argument is accepted. One explicit transaction at a time; bridge writes and closure require the same session; 120s idle auto-rollback and deep-copy budget apply.', ['tx.commit', 'tx.rollback', 'tx.list']),
  definition('tx.commit', 'Commit the current transaction as one shared undo command.', [opt('txId', str('Open transaction id; omitted means current.'))], ['tx_1'], '{txId,label,committed,changes,deepSkipped}.', 'Nested transactions must close first. Empty commits create no undo entry.', ['tx.begin', 'undo']),
  definition('tx.rollback', 'Revert and close the current snapshot-based transaction.', [opt('txId', str('Open transaction id; omitted means current.'))], ['tx_1'], '{txId,label,rolledBack,reverted,deepSkipped}.', 'External I/O and geometry skipped by the deep-copy budget cannot be fully reversed.', ['tx.begin', 'tx.list']),
  definition('tx.list', 'List bounded recent and currently open transaction records.', [], [], 'Array of {txId,label,ts,status,ops,nested,changes?}.', 'Only open transactions can be committed or rolled back.', ['tx.commit', 'tx.rollback']),
  definition('ui.list', 'Discover live controls with values, constraints and documentation ids.', [opt('query', obj({ panel: str('Exact panel or panel-prefix filter.'), visibleOnly: bool('Default false.'), type: str('Exact control type.'), query: str('Case-insensitive id/label/tooltip search.') }))], [{ panel: 'inspector', visibleOnly: true }], 'Live Control[] including id,type,label,panel,disabled,docsToolId,options,range.', 'Presence is not handler verification. Previously rendered controls are retained in the manifest, not ui.list.', ['ui.openPanel', 'docs.get']),
  definition('ui.click', 'Activate a rendered button, menu item, tab or summary toggle.', [p('id', str('Control id from ui.list, not ui.control ToolDef id.')), opt('options', approve)], ['btn-file-new', { confirm: true }], '{id,value,activePanel}.', 'Canvas clicks are unsupported; file inputs cannot be safely automated. Disabled controls throw E_DISABLED. Destructive controls request trusted approval.', ['ui.list', 'ui.waitFor', 'docs.get']),
  definition('ui.setValue', 'Set an input/select value and dispatch its DOM events.', [p('id', str('Control id.')), p('value', { type: ['string', 'number', 'boolean'], description: 'Number for numeric inputs, boolean for checked state, string for text/select/color.' })], ['viewport-shading-mode', 'solid'], '{id,value}.', 'Use exact select values and #rrggbb colors. Numbers are clamped. Text inputs also emit Enter; file inputs return E_PERMISSION.', ['ui.list', 'ui.waitFor']),
  definition('ui.openPanel', 'Activate a dock, inspector tab, menu, workspace or sidebar.', [p('panelId', en(Object.keys(PANELS), 'Known panel id.'))], ['inspector.material'], '{panel,active}.', 'Workspace changes may alter mode/selection; deep audits must not visit them. Inspector content can require a selected mesh.', ['ui.list', 'ui.activePanel']),
  definition('ui.closePanel', 'Close a supported menu, popover, sidebar, toolbar or copilot.', [p('panelId', en(Object.keys(PANELS), 'Known panel id.'))], ['menu-file'], '{panel,active} or {panel,note}.', 'Dock panes generally cannot be closed; open another pane instead.', ['ui.openPanel', 'ui.activePanel']),
  definition('ui.activePanel', 'Read active dock, workspace, menu, popover, inspector and copilot state.', [], [], '{dock,workspace,menu,popover,inspectorTab,copilot}.', 'Active state does not indicate every control visibility.', ['ui.openPanel', 'observe.state']),
  definition('ui.waitFor', 'Wait for a control presence, visibility or enabled state.', [p('id', str('Control id.')), opt('options', obj({ state: en(['visible', 'hidden', 'enabled', 'disabled', 'present', 'absent'], 'Default visible.'), timeout: { type: 'number', minimum: 0, description: 'Milliseconds; default 5000.' } }))], ['btn-edit-delete', { state: 'enabled', timeout: 5000 }], '{id,state,elapsedMs}.', 'Missing satisfies absent, not hidden. Open the owning panel first.', ['ui.openPanel', 'ui.list']),
  definition('ui.shortcut', 'Dispatch a key combination through current engine/app bindings.', [p('keys', str('For example Shift+D, Numpad1, Ctrl+Space.'))], ['Numpad1'], '{keys,key,code,mods}.', 'This blurs focused inputs. Destructive shortcuts bypass confirmation and must not be automated; mode and modifiers affect behavior.', ['ui.click', 'ui.activePanel'], { shortcuts: SHORTCUTS }),
  definition('ui.highlight', 'Outline a control or its nearest visible ancestor temporarily.', [p('id', str('Control id.')), opt('ms', num('Milliseconds; default 1200, minimum effective 100.'))], ['btn-edit-delete', 1200], '{id,highlighted,target?}.', 'Highlighting does not enable or invoke a handler.', ['ui.list', 'tutorial.step']),
  definition('ui.status', 'Show or dismiss a short agent status message.', [p('text', str('Empty string dismisses.')), opt('options', obj({ tone: en(['info', 'warn', 'error'], 'Default info.'), ttl: num('Auto-dismiss milliseconds; 0 stays visible.') }))], ['Reviewing materials', { tone: 'info', ttl: 2000 }], '{shown,text?}.', 'Text is truncated to 200 characters; this is not a confirmation dialog.', ['ui.highlight', 'observe.logs']),
  definition('docs.get', 'Read task-oriented documentation for a ToolDef.', [p('toolId', str('API id or ui.control.<controlId>.'))], ['scene.select'], '{toolId,overview,when,params,steps,pitfalls,exampleCall,related}.', 'Historical control documentation remains after re-render; check available before using its example.', ['docs.search', 'ui.list']),
  definition('docs.search', 'Search descriptions, parameter contracts and pitfalls.', [p('query', str('Case-insensitive search terms.'))], ['texture'], 'Matching documentation record array.', 'Only previously observed controls are searchable; the public facade forwards query only.', ['docs.get', 'docs.all']),
  definition('docs.all', 'Read all API and historical control documentation.', [], [], 'Documentation record array.', 'Catalogue size is not handler coverage.', ['docs.search', 'caps']),
  definition('tutorial.start', 'Start a new tutorial recording with a title and audience.', [p('options', obj({ title: { ...str('Nonempty tutorial title.'), minLength: 1 }, audience: str('Audience; default empty.') }, ['title']))], [{ title: 'Apply a material', audience: 'Beginners' }], '{title,audience,stepCount:0}.', 'Starting replaces the previous session and revokes its export URL; recording grants no destructive permission.', ['tutorial.step', 'tutorial.export']),
  definition('tutorial.step', 'Record instructions, arguments, optional documentation, highlight and screenshot.', [p('options', obj({ text: { ...str('Nonempty instructions.'), minLength: 1 }, toolId: str('Optional documented ToolDef id.'), args: { description: 'JSON-compatible example arguments; not executed.' }, screenshot: bool('Capture JPEG viewport; default true.'), highlight: str('Optional rendered control id.') }, ['text']))], [{ text: 'Select a target mesh before editing its material.', toolId: 'scene.select', args: [['obj_1']], screenshot: false }], 'Recorded step number.', 'Requires tutorial.start first. Arguments are snapshotted, not executed; screenshot/highlight prerequisites can fail.', ['tutorial.start', 'docs.get', 'ui.highlight']),
  definition('tutorial.export', 'Export recorded steps as Markdown, HTML, JSON or PDF with a blob URL.', [opt('options', obj({ format: en(['markdown', 'html', 'json', 'pdf'], 'Default markdown.'), embedScreenshots: bool('Default true.') }))], [{ format: 'json', embedScreenshots: false }], '{url,content,mime,sizeBytes}.', 'Exports above 10MB request user approval. PDF text uses a basic Latin font; export URL is revoked by the next export/start.', ['tutorial.start', 'tutorial.step']),
  definition('util.hash', 'Compute a stable non-cryptographic FNV-1a hash of a value.', [p('value', { description: 'JSON-compatible value; object keys are sorted.' })], [{ name: 'Cube', position: [0, 0, 0] }], 'Eight-character hexadecimal string.', 'Not safe for authentication, secrets or collision-free identity.', ['observe.state', 'scene.info']),
  definition('util.raycast', 'Find object surface hits under normalized viewport coordinates.', [p('point', obj({ x: bounded(-1, 1, 'NDC x: left -1, right +1.'), y: bounded(-1, 1, 'NDC y: bottom -1, top +1.') }, ['x', 'y']))], [{ x: 0, y: 0 }], 'Hit array with agentId,point,normal,distance,faceIndex.', 'Coordinates are not pixels; face normals are local-space normals, not guaranteed world normals for decal projection.', ['scene.select', 'decal.project']),
  definition('undo', 'Undo the latest command on the shared scene stack.', [], [], '{undone,canUndo,canRedo}.', 'Pending writes/open transactions prevent undo; empty stack returns E_NOT_FOUND.', ['redo', 'tx.list']),
  definition('redo', 'Redo the next command on the shared scene stack.', [], [], '{redone,canUndo,canRedo}.', 'Pending writes/open transactions prevent redo; new edits can discard redo history.', ['undo', 'tx.list']),
  definition('history.snapshot', 'Inspect the unified undo/redo history stack and memory stats.', [], [], '{items,currentIndex,undoCount,redoCount,usedBytes?,maxBytes?}.', 'Item indices start at 0 (Initial Scene). Raw command handles are omitted from snapshots.', ['history.jumpTo', 'history.memory', 'undo']),
  definition('history.jumpTo', 'Jump deterministically to a target index on the undo/redo history stack.', [p('index', { type: 'integer', minimum: 0, description: 'Target history index (0 is Initial Scene).' })], [0], '{moved,undoCount,redoCount,currentIndex,usedBytes,maxBytes}.', 'Pending writes/open transactions prevent jumping; index is clamped to available stack bounds.', ['history.snapshot', 'undo', 'redo']),
  definition('history.memory', 'Read undo/redo history byte usage against the configured budget.', [], [], '{usedBytes,maxBytes,ratio,count?}.', 'Memory stats reflect tracked command byte footprints.', ['history.snapshot', 'history.clear']),
  definition('history.clear', 'Clear and dispose all undo and redo history entries.', [], [], '{cleared:true}.', 'Clears both undo and redo stacks irreversibly; blocked while another write is in progress.', ['history.snapshot', 'history.memory']),
  definition('render.pathtrace', 'Render the current scene with the WebGPU or Rust CPU path tracer.', [opt('options', obj({ samples: bounded(1, 256, 'Samples per pixel (1–256); default 32.', true), tonemap: en(['auto', 'agx', 'aces', 'neutral', 'linear', 'false_color'], 'Tonemap operator; default auto.'), engine: en(['auto', 'webgpu', 'rust'], 'Path-tracing backend; default auto.'), scale: bounded(0.1, 2, 'Resolution scale.'), width: bounded(1, 4096, 'Explicit pixel width.', true), height: bounded(1, 4096, 'Explicit pixel height.', true), denoise: bool('Enable denoiser.') }, [], 'Path-tracing render options.'))], [{ samples: 32, tonemap: 'auto', engine: 'auto' }], '{width,height,samples,engine,tonemap,ms,meshCount,dataUrl}.', 'Lazy-initializes PathTraceRenderManager on first call. Returns E_NOT_FOUND if render is cancelled or produces null.', ['render.setShading', 'render.setLookDev', 'observe.screenshot']),
  definition('render.setShading', 'Switch the viewport shading mode.', [p('mode', en(['solid', 'wireframe', 'material', 'rendered'], 'Viewport shading mode.'))], ['rendered'], '{mode}.', 'Switching shading mode updates materials and viewport look-dev helpers.', ['render.setLookDev', 'render.pathtrace']),
  definition('render.setLookDev', 'Configure raster Look-Dev preset, false-color exposure audit and fast-orbit governor.', [opt('options', obj({ preset: en(['fast', 'studio', 'cinematic'], 'Raster look-dev preset.'), falseColor: bool('Toggle false_color tonemap for exposure audit.'), fastOrbit: bool('Toggle adaptive viewport governor during orbit.') }, [], 'Look-Dev configuration patch.'))], [{ preset: 'studio', falseColor: false, fastOrbit: true }], '{preset,falseColor,fastOrbit}.', 'Updates active popover states and requests a viewport redraw.', ['render.setShading', 'render.pathtrace']),
  definition('export.glb', 'Export the current scene as a binary GLB with optional quantization, meshopt, and WebP compression.', [opt('options', obj({ compression: en(['none', 'quantize', 'quantize_webp', 'meshopt', 'meshopt_webp'], 'GLB compression mode; default quantize_webp.'), meshoptLevel: en(['medium', 'high'], 'Meshopt compression level; default medium.'), webpQuality: bounded(0, 1, 'WebP texture quality (0–1); default 0.85.'), maxTextureSize: bounded(64, 4096, 'Maximum embedded texture dimension (64–4096); default 1024.', true), lossyDataMaps: bool('Allow lossy compression on normal/ORM maps; default false.'), includeBase64: bool('Include base64-encoded GLB payload; default true.') }, [], 'GLB export options.'))], [{ compression: 'meshopt', webpQuality: 0.85, maxTextureSize: 1024, includeBase64: false }], '{filename,sizeBytes,compressionStats,base64?}.', 'Set includeBase64:false to inspect sizeBytes and compressionStats without serializing large binary payloads.', ['observe.state', 'scene.tree']),
  definition('physics.status', 'Read current Rapier physics simulation status, gravity, ground plane and counts.', [], [], '{available,initialized,running,gravity,groundPlane,bodyCount,jointCount}.', 'Read-only inspection; Rapier WASM is lazy-loaded only when initialized or stepped.', ['physics.configure', 'physics.setBody', 'physics.step']),
  definition('physics.configure', 'Configure global physics gravity vector and ground plane.', [opt('options', obj({ gravity: vec3OrObj('Gravity vector [x,y,z] or {x,y,z}.'), groundPlane: bool('Enable or disable ground collider plane.') }, [], 'Global physics configuration.'))], [{ gravity: [0, -9.81, 0], groundPlane: true }], '{available,initialized,running,gravity,groundPlane,bodyCount,jointCount}.', 'Requires SimulationManager to be present on the app.', ['physics.status', 'physics.setBody', 'physics.step']),
  definition('physics.setBody', 'Configure rigid-body physics properties on a scene object.', [p('agentId', idSchema), opt('config', obj({ enabled: bool('Enable rigid body.'), type: en(['dynamic', 'fixed', 'kinematic'], 'Body type alias.'), body: en(['dynamic', 'fixed', 'kinematic'], 'Rigid body type.'), collider: en(['auto', 'box', 'sphere', 'capsule', 'cylinder', 'convex'], 'Collider shape.'), mass: { type: 'number', exclusiveMinimum: 0, description: 'Mass (> 0).' }, friction: bounded(0, 2, 'Friction coefficient.'), restitution: bounded(0, 1, 'Bounciness (0–1).'), linearDamping: { type: 'number', minimum: 0 }, angularDamping: { type: 'number', minimum: 0 } }, [], 'Rigid body configuration.'))], ['obj_1', { body: 'dynamic', collider: 'box', mass: 1 }], '{agentId,physics}.', 'Syncs the live Rapier body immediately if the simulation world is already initialized.', ['physics.status', 'physics.step']),
  definition('physics.step', 'Initialize physics if needed, step fixed frames forward, and optionally bake to timeline.', [opt('options', obj({ frames: bounded(1, 300, 'Number of 60Hz frames to step (1–300); default 30.', true), bake: bool('Bake simulation keyframes to timeline; default false.') }, [], 'Physics step options.'))], [{ frames: 30, bake: false }], '{frames,baked,bodyCount}.', 'Lazy-loads Rapier WASM on first initialization. Large frame counts can take noticeable CPU time.', ['physics.status', 'physics.setBody', 'physics.configure']),
  definition('preferences.get', 'Read all persistent user studio preferences.', [], [], 'Plain preferences object.', 'Returns {} if UserPreferencesStore is unavailable.', ['preferences.update']),
  definition('preferences.update', 'Update persistent user studio preferences and apply them to the DOM.', [p('patch', { type: 'object', additionalProperties: true, description: 'Preferences patch object (theme, density, uiScale, navigationPreset, inspectorMode, etc.).' })], [{ theme: 'studio-graphite', inspectorMode: 'pro' }], 'Updated preferences object.', 'Unknown or out-of-range fields are sanitized by UserPreferencesStore.', ['preferences.get']),
  definition('community.list', 'List community gallery items merged with optional built-in seed entries.', [opt('options', obj({ category: str('Optional category filter.'), q: str('Optional search query.') }, [], 'Community filter options.'))], [{}], '{items}.', 'Gracefully returns {items:[]} when no seed module or items are configured.', ['assets.importURL']),
  definition('observe.inspectSheet', 'Render a multi-angle auto-framed visual QA sheet (Front, Hero 3/4, Profile, Back, Clay MatCap, Normal+Wireframe, Closeup, or Reference Silhouette Diff) with mesh topology diagnostics.', [opt('options', obj({ preset: en(['sculpt_qa', 'closeup', 'turnaround', 'compare_ref'], 'Inspection preset; default sculpt_qa.'), agentId: idSchema, targets: arr(obj({ name: str('Label.'), center: vector(3, 'World focus point.'), radius: num('Zoom radius.'), azimuth: num('Azimuth deg.'), elevation: num('Elevation deg.') }), 'Closeup focus targets.'), refImage: str('Reference image URL or data URL for compare_ref.'), refAzimuth: num('Reference camera azimuth deg.'), refElevation: num('Reference camera elevation deg.'), shading: en(['shaded', 'clay', 'red-wax', 'normal', 'normal_wire'], 'Default shading mode.'), includeDiagnostics: bool('Include geometry diagnostics; default true.'), width: bounded(512, 2560, 'Sheet width px.', true), height: bounded(512, 2048, 'Sheet height px.', true) }))], [{ preset: 'sculpt_qa' }], '{dataUrl,width,height,preset,agentId,panels,diagnostics,comparison}.', 'Strictly restores camera, materials, helpers and background after capture.', ['observe.screenshot', 'sculpt.diagnose']),
  definition('sculpt.enter', 'Enter Sculpt Mode on a mesh and warm up the Rust WASM mesh kernel.', [p('agentId', idSchema)], ['obj_1'], '{active,agentId,wasmReady,verts,tris}.', 'Exits Edit/Paint modes if active; stores mask color backups while active.', ['sculpt.exit', 'sculpt.guidedPass']),
  definition('sculpt.exit', 'Exit Sculpt Mode and return to Object Mode.', [], [], '{active}.', 'Restores pre-sculpt vertex color state if mask preview was attached.', ['sculpt.enter']),
  definition('sculpt.buildClay', 'Build a watertight organic clay mesh from SDF primitives (sphere, ellipsoid, capsule, tube, box) with union/subtract/intersect booleans, symmetryX, Surface-Nets & Taubin smoothing.', [p('primitives', arr({ description: 'SDF primitive object or [x,y,z,r] sphere.' }, '1..3000 SDF primitives.')), opt('options', obj({ name: str('Mesh name.'), gridRes: bounded(16, 128, 'Grid resolution; default 88.', true), smoothK: bounded(0, 0.5, 'Smooth-min blending radius; default 0.08.'), smoothIterations: bounded(0, 12, 'Taubin smoothing passes; default 3.', true), removeIslands: bool('Strip micro-islands; default true.'), color: color, roughness: bounded(0, 1, 'Material roughness.'), metalness: bounded(0, 1, 'Material metalness.') }))], [[{ type: 'capsule', a: [0, 0, 0], b: [0, 0.8, 0], radiusA: 0.35, radiusB: 0.25 }, { type: 'sphere', center: [0.3, 0.4, 0], radius: 0.2, symmetryX: true }], { name: 'Organic_Clay', gridRes: 72 }], '{agentId,name,verts,tris,primitivesCount,elapsedMs}.', 'Supports capsule/tube/box/ellipsoid/sphere and CSG subtract for sockets/cavities.', ['sculpt.fuseMeshes', 'sculpt.strokePaths', 'sculpt.diagnose']),
  definition('sculpt.buildClayFromBalls', 'Union clay spheres into a watertight Surface-Nets clay mesh with Taubin smoothing.', [p('balls', arr(arr(num('Coordinate or radius'), '[x,y,z,r]'), '1..2000 clay spheres.')), opt('options', obj({ name: str('Mesh name.'), gridRes: bounded(16, 128, 'Grid resolution; default 88.', true), smoothK: bounded(0, 0.5, 'Smooth-min blending radius; default 0.08.'), smoothIterations: bounded(0, 12, 'Taubin smoothing passes; default 3.', true), color: color, roughness: bounded(0, 1, 'Material roughness.'), metalness: bounded(0, 1, 'Material metalness.') }))], [[[0, 0, 0, 0.5], [0.3, 0.2, 0, 0.4]], { name: 'Clay_Sculpt', gridRes: 56 }], '{agentId,name,verts,tris,ballsCount,elapsedMs}.', 'Higher gridRes increases voxel build time and polygon count.', ['sculpt.buildClay', 'sculpt.voxelRemesh']),
  definition('sculpt.fuseMeshes', 'Fuse two or more overlapping scene meshes into a single watertight manifold sculpt mesh via Rust WASM voxel remeshing.', [p('agentIds', arr(idSchema, '2..32 mesh agentIds to fuse.')), opt('options', obj({ name: str('Result mesh name.'), voxelSize: bounded(0.002, 2.0, 'Target voxel size.'), smoothIterations: bounded(0, 12, 'Taubin smoothing iterations; default 2.', true), removeIslands: bool('Remove detached debris; default true.'), keepOriginals: bool('Keep source meshes; default true.') }))], [['obj_1', 'obj_2'], { name: 'Fused_Sculpt', keepOriginals: false }], '{agentId,name,verts,tris,fusedCount,voxelSize,islandsRemoved,elapsedMs}.', 'Uses signed-winding ray casting so overlapping closed shells stay solid.', ['sculpt.buildClay', 'sculpt.voxelRemesh', 'sculpt.removeIslands']),
  definition('sculpt.voxelRemesh', 'Voxel-remesh the target mesh using the Rust WASM Surface-Nets remesher.', [p('agentId', idSchema), opt('options', obj({ voxelSize: bounded(0.002, 2.0, 'Target voxel size.') }))], ['obj_1', { voxelSize: 0.06 }], '{ok,agentId,verts,tris,voxelSize}.', 'Replaces geometry topology and clears existing UVs.', ['sculpt.subdivide', 'sculpt.enter']),
  definition('sculpt.subdivide', 'Subdivide a mesh using Rust WASM (or Catmull-Clark fallback) for higher sculpt resolution.', [p('agentId', idSchema), opt('options', obj({ levels: bounded(1, 2, 'Subdivision levels (1–2); default 1.', true), smooth: bool('Apply smooth subdivision; default true.') }))], ['obj_1', { levels: 1, smooth: true }], '{agentId,verts,tris,levels,wasmUsed}.', 'Multiplies triangle count by 4 per level.', ['sculpt.guidedPass', 'sculpt.voxelRemesh']),
  definition('sculpt.smoothMesh', 'Run volume-preserving Taubin smoothing globally or inside an optional 3D ellipsoid region.', [p('agentId', idSchema), opt('options', obj({ iterations: bounded(1, 20, 'Smoothing iterations; default 3.', true), lambda: num('Shrink step; default 0.45.'), mu: num('Inflate step; default -0.47.'), region: obj({ center: vector(3, 'Center.'), radii: vector(3, 'Positive radii.'), symmetryX: bool('Mirror across X=0.') }, ['center', 'radii']) }))], ['obj_1', { iterations: 3 }], '{agentId,iterations,verticesAffected,elapsedMs}.', 'Requires indexed geometry; pushes Undo command.', ['sculpt.strokePaths', 'sculpt.diagnose']),
  definition('sculpt.removeIslands', 'Remove disconnected floating micro-islands while keeping main connected body components.', [p('agentId', idSchema), opt('options', obj({ keepTopN: bounded(1, 100, 'Maximum components to retain; default 1.', true), minVerts: bounded(1, 100000, 'Minimum vertex threshold; default 24.', true) }))], ['obj_1', { keepTopN: 1, minVerts: 24 }], '{agentId,beforeVerts,afterVerts,componentsFound,keptComponents,islandsRemoved}.', 'Always preserves the single largest component.', ['sculpt.diagnose', 'sculpt.fuseMeshes']),
  definition('sculpt.diagnose', 'Analyze mesh topology health: connected islands, open/non-manifold edges, degenerate/inverted normals, edge stretch ratio, and bilateral X-symmetry score.', [p('agentId', idSchema)], ['obj_1'], '{agentId,name,verts,tris,bounds,connectedComponents,openBoundaryEdges,nonManifoldEdges,degenerateTris,invertedNormalRatio,edgeLengthStats,symmetryScoreX,warnings}.', 'Read-only geometric audit for closed-loop self-critique.', ['observe.inspectSheet', 'sculpt.removeIslands', 'sculpt.voxelRemesh']),
  definition('sculpt.strokeBatch', 'Execute a batch of Sculpt 2.0 brush strokes in Rust WASM on a mesh.', [p('agentId', idSchema), p('strokes', arr(obj({ brush: str('Brush name.'), point: vector(3, 'Local center.'), center: vector(3, 'Alias for point.'), normal: vector(3, 'Brush normal.'), delta: vector(3, 'Grab/hook delta.'), radius: num('Brush radius.'), strength: num('Brush strength.'), invert: bool('Invert brush direction.') }), 'Up to 10000 strokes.')), opt('options', obj({ recordUndo: bool('Record undo command; default true.') }))], ['obj_1', [{ brush: 'draw', point: [0, 0.5, 0], normal: [0, 1, 0], radius: 0.2, strength: 0.5 }]], '{agentId,applied,modifiedVerts,wasmUsed,elapsedMs}.', 'Coordinates are in mesh local space.', ['sculpt.guidedPass', 'sculpt.enter']),
  definition('sculpt.strokePaths', 'Sample continuous 3D stroke polylines onto the live mesh surface and execute Rust WASM brush dabs.', [p('agentId', idSchema), p('paths', arr(obj({ brush: str('Brush name.'), points: arr(vector(3, '3D polyline vertex.'), '1+ points.'), radius: num('Start brush radius.'), radiusEnd: num('Optional end brush radius.'), strength: num('Brush strength.'), invert: bool('Invert direction.'), symmetryX: bool('Mirror stroke across X=0.'), spacing: num('Dab spacing fraction of radius.'), snapToSurface: bool('Snap dabs to nearest mesh surface; default true.'), taper: bool('Taper strength along ends; default true.'), pullScale: num('Directional pull multiplier.'), pullDir: vector(3, 'Explicit pull vector.') }), 'Up to 500 stroke paths.')), opt('options', obj({ symmetryX: bool('Default X-symmetry for paths.'), relaxStrength: bounded(0, 0.5, 'Optional tangential relaxation after dabs; default 0.'), recordUndo: bool('Record undo command; default true.') }))], ['obj_1', [{ brush: 'crease', points: [[0.05, 0.2, 0.4], [0.2, 0.28, 0.35]], radius: 0.03, strength: 0.5, symmetryX: true }]], '{agentId,pathsCount,dabsExecuted,modifiedVerts,wasmUsed,elapsedMs}.', 'Executes all sampled dabs in Rust WASM with optional X-symmetry and relaxation.', ['sculpt.strokeBatch', 'sculpt.smoothMesh', 'sculpt.subdivide']),
  definition('sculpt.guidedPass', 'Run closed-loop BVH-guided Rust WASM sculpt passes toward a 3D guide mesh.', [p('agentId', idSchema), p('targetId', idSchema), opt('options', obj({ brush: str('Sculpt brush name; default draw.'), radius: bounded(0.005, 2.0, 'Brush radius.'), strength: bounded(0.01, 1.0, 'Brush strength.'), passes: bounded(1, 10, 'Number of passes.', true), maxStrokesPerPass: bounded(16, 8000, 'Maximum strokes per pass.', true), errorThreshold: num('Minimum error threshold.') }))], ['obj_1', 'obj_2', { brush: 'clay', radius: 0.14, strength: 0.45, passes: 3 }], '{agentId,targetId,brush,radius,passes,strokesExecuted,modifiedVerts,meanErrorBefore,meanErrorAfter,wasmUsed,elapsedMs}.', 'Requires both source and target meshes in the scene.', ['sculpt.subdivide', 'sculpt.shrinkwrap']),
  definition('sculpt.shrinkwrap', 'Snap source mesh vertices cleanly onto a target 3D guide mesh via BVH.', [p('sourceId', idSchema), p('targetId', idSchema), opt('options', obj({ mode: en(['nearest_surface', 'project_normal', 'project_axis'], 'Projection mode.'), offset: num('Normal surface offset.'), mix: bounded(0, 1, 'Blend factor (0–1); default 1.') }))], ['obj_1', 'obj_2', { mode: 'nearest_surface', mix: 1.0 }], '{agentId,targetId,verts,tris,mode,mix}.', 'Preserves vertex topology when mix < 1.', ['sculpt.guidedPass', 'paint.projectGuideColors']),
  definition('paint.dirtyVertexColors', 'Bake curvature/cavity ambient occlusion into mesh vertex colors.', [p('agentId', idSchema), opt('options', obj({ strength: bounded(0, 1, 'Cavity darkening strength.'), contrast: bounded(0.2, 3.0, 'Cavity contrast.') }))], ['obj_1', { strength: 0.65, contrast: 1.25 }], '{agentId,verts,strength,contrast}.', 'Enables material.vertexColors on the target mesh.', ['paint.curvatureTint', 'paint.strokePaths']),
  definition('paint.projectGuideColors', 'Project a 2D guide image onto mesh vertex colors with 360° back blending and cavity AO.', [p('agentId', idSchema), p('options', obj({ imageUrl: str('Image URL or data URL.'), bounds: obj({ minX: num('Min X'), maxX: num('Max X'), minY: num('Min Y'), maxY: num('Max Y') }), cavityStrength: bounded(0, 1, 'Cavity AO strength.'), cavityContrast: bounded(0.2, 3.0, 'Cavity AO contrast.'), backColor: vector(3, 'sRGB back color [r,g,b] in 0..1.'), ridgeHighlight: num('Back rim highlight factor.'), roughness: bounded(0, 1, 'Material roughness.'), metalness: bounded(0, 1, 'Material metalness.') }, ['imageUrl']))], ['obj_1', { imageUrl: '/assets/guide_front.png', cavityStrength: 0.55 }], '{agentId,verts,imageSize,cavityStrength}.', 'Converts sRGB image samples to linear Three.js vertex colors.', ['paint.dirtyVertexColors', 'sculpt.shrinkwrap']),
  definition('paint.curvatureTint', 'Paint vertex colors procedurally from 3D surface curvature (crevice-to-ridge ramp) and 3D anatomical regions.', [p('agentId', idSchema), opt('options', obj({ creviceColor: vector(3, 'sRGB crevice color.'), midColor: vector(3, 'sRGB mid color.'), ridgeColor: vector(3, 'sRGB ridge color.'), curvatureRange: num('Curvature normalization range.'), regions: arr(obj({ center: vector(3, 'Center.'), radii: vector(3, 'Ellipsoid radii.'), color: vector(3, 'sRGB color.'), strength: num('Blend strength.'), symmetryX: bool('Mirror across X=0.') }), 'Anatomical color regions.'), cavityStrength: bounded(0, 1, 'Cavity AO strength.'), cavityContrast: bounded(0.2, 3.0, 'Cavity AO contrast.'), roughness: bounded(0, 1, 'Material roughness.'), metalness: bounded(0, 1, 'Material metalness.') }))], ['obj_1', { cavityStrength: 0.45 }], '{agentId,verts,regionsApplied,cavityStrength}.', 'Converts sRGB colors to linear Three.js vertex colors.', ['paint.dirtyVertexColors', 'paint.strokePaths']),
  definition('paint.strokePaths', 'Paint vertex colors directly along 3D curves with brush falloff, hardness, blend modes, and X-symmetry.', [p('agentId', idSchema), p('paths', arr(obj({ points: arr(vector(3, '3D polyline vertex.'), '1+ points.'), color: str('Hex or [r,g,b] color.'), radius: num('Brush radius.'), radiusEnd: num('Optional end radius.'), strength: bounded(0.01, 1.0, 'Opacity/strength.'), hardness: bounded(0, 0.95, 'Core hardness; default 0.4.'), blendMode: en(['mix', 'multiply', 'add', 'overlay'], 'Blend mode; default mix.'), symmetryX: bool('Mirror across X=0.') }), 'Up to 500 paint paths.')), opt('options', obj({ symmetryX: bool('Default X-symmetry.'), roughness: bounded(0, 1, 'Material roughness.'), metalness: bounded(0, 1, 'Material metalness.') }))], ['obj_1', [{ points: [[0.1, 0.2, 0.4], [0.2, 0.22, 0.35]], color: '#e6b85c', radius: 0.04, symmetryX: true }]], '{agentId,pathsApplied,dabsApplied,verticesTouched,elapsedMs}.', 'Converts sRGB colors to linear Three.js vertex colors.', ['paint.curvatureTint', 'paint.dirtyVertexColors']),
  definition('edit.status', 'Inspect active Edit Mode session, target mesh, selection mode, topology counts, and selected element counts.', [], [], '{isActive,targetAgentId,targetName,selectionMode,counts,selected}.', 'Read-only Edit Mode status snapshot.', ['edit.enter', 'edit.select']),
  definition('edit.enter', 'Enter Half-Edge Edit Mode on a scene mesh.', [p('agentId', idSchema)], ['obj_1'], 'Active Edit Mode status snapshot.', 'Switches out of any previous active Edit Mode target.', ['edit.select', 'edit.extrude', 'edit.exit']),
  definition('edit.exit', 'Exit Half-Edge Edit Mode and return to Object Mode.', [], [], 'Edit Mode status snapshot with isActive:false.', 'Restores Object Mode cleanly.', ['edit.enter']),
  definition('edit.setMode', 'Set Edit Mode selection granularity (vertex, edge, or face).', [p('mode', en(['vertex', 'edge', 'face'], 'Edit selection mode.'))], ['face'], 'Updated Edit Mode status snapshot.', 'Applies to active or upcoming Edit Mode sessions.', ['edit.select']),
  definition('edit.select', 'Select vertices, edges, or faces by indices, topological action (all/none/linked/more/less/loop/ring/seams), or Rust-accelerated semantic spatial region.', [p('options', obj({ agentId: idSchema, selectionMode: en(['vertex', 'edge', 'face']), action: en(['all', 'none', 'deselect', 'toggle', 'linked', 'more', 'less', 'seams', 'loop', 'ring']), vertices: arr(int('Vertex index.')), edges: arr(int('Edge index.')), faces: arr(int('Face index.')), edgeIndex: int('Edge index for loop/ring.'), index: int('Alias for edgeIndex.'), replace: bool('Replace existing selection; default true.'), region: obj({ mode: en(['box', 'sphere', 'normal']), space: en(['local', 'world']), min: vector(3), max: vector(3), center: vector(3), radius: num(), normal: vector(3), direction: vector(3), angleLimit: bounded(0, 180) }), forceJs: bool('Force JS fallback.') }))], [{ selectionMode: 'face', region: { mode: 'normal', normal: [0, 1, 0], angleLimit: 20 } }], 'Edit Mode status snapshot plus accelBackend.', 'Semantic face regions run through Rust WASM spatial selection when ready.', ['edit.extrude', 'edit.inset', 'edit.bevel']),
  definition('edit.extrude', 'Extrude selected faces/edges/vertices along normal distance.', [opt('options', obj({ agentId: idSchema, distance: num('Extrusion distance; default 0.5.') }))], [{ distance: 0.4 }], 'Updated Edit Mode status snapshot.', 'Commits as a single atomic Undo/Redo transaction.', ['edit.inset', 'edit.bevel', 'undo']),
  definition('edit.inset', 'Inset selected faces by offsetRatio.', [opt('options', obj({ agentId: idSchema, offsetRatio: bounded(0.001, 0.999, 'Inset ratio in (0,1); default 0.25.') }))], [{ offsetRatio: 0.2 }], 'Updated Edit Mode status snapshot.', 'Requires face selection.', ['edit.extrude', 'undo']),
  definition('edit.bevel', 'Bevel selected edges or faces with width and segments.', [opt('options', obj({ agentId: idSchema, width: num('Positive bevel width; default 0.08.'), segments: bounded(1, 16, 'Bevel segments; default 1.', true) }))], [{ width: 0.08, segments: 2 }], 'Updated Edit Mode status snapshot.', 'Commits as a single atomic Undo/Redo transaction.', ['edit.extrude', 'undo']),
  definition('edit.subdivide', 'Subdivide selected faces/edges in Edit Mode.', [opt('options', obj({ agentId: idSchema }))], [{}], 'Updated Edit Mode status snapshot.', 'Commits as a single atomic Undo/Redo transaction.', ['edit.loopCut', 'undo']),
  definition('edit.loopCut', 'Insert quad edge loop cuts across an edge ring.', [p('options', obj({ agentId: idSchema, edgeIndex: int('Seed edge index.'), cuts: bounded(1, 32, 'Number of loop cuts; default 1.', true), slideOffset: bounded(-1, 1, 'Slide offset in [-1,1]; default 0.') }, ['edgeIndex']))], [{ edgeIndex: 0, cuts: 2, slideOffset: 0 }], 'Updated Edit Mode status snapshot.', 'Works on quad rings.', ['edit.subdivide', 'undo']),
  definition('edit.merge', 'Merge selected vertices (center, first, last, cursor, collapse, by_distance).', [opt('options', obj({ agentId: idSchema, mode: en(['center', 'first', 'last', 'cursor', 'collapse', 'by_distance']) }))], [{ mode: 'center' }], 'Updated Edit Mode status snapshot.', 'Commits atomically.', ['edit.dissolve', 'undo']),
  definition('edit.dissolve', 'Dissolve selected vertices, edges, or faces without leaving holes.', [opt('options', obj({ agentId: idSchema }))], [{}], 'Updated Edit Mode status snapshot.', 'Commits atomically.', ['edit.delete', 'undo']),
  definition('edit.fill', 'Fill selected boundary edges/vertices with a face.', [opt('options', obj({ agentId: idSchema }))], [{}], 'Updated Edit Mode status snapshot.', 'Commits atomically.', ['edit.bridge', 'undo']),
  definition('edit.bridge', 'Bridge two selected edge loops.', [opt('options', obj({ agentId: idSchema }))], [{}], 'Updated Edit Mode status snapshot.', 'Commits atomically.', ['edit.fill', 'undo']),
  definition('edit.delete', 'Delete selected mesh elements (auto, vertices, edges, faces, only_faces).', [opt('options', obj({ agentId: idSchema, mode: en(['auto', 'vertices', 'edges', 'faces', 'only_faces']) }))], [{ mode: 'faces' }], 'Updated Edit Mode status snapshot.', 'Commits atomically.', ['edit.dissolve', 'undo']),
  definition('edit.translate', 'Translate selected Edit Mode elements by local [dx,dy,dz] delta.', [p('options', obj({ agentId: idSchema, delta: vector(3, 'Local translation delta.') }, ['delta']))], [{ delta: [0, 0.5, 0] }], 'Updated Edit Mode status snapshot.', 'Commits atomically.', ['edit.select', 'undo']),
  definition('edit.markSeam', 'Mark or clear UV seams on selected edges.', [opt('options', obj({ agentId: idSchema, clear: bool('Clear seams instead of marking; default false.') }))], [{ clear: false }], 'Updated Edit Mode status snapshot with seam count.', 'Synchronizes seam keys for subsequent LSCM unwrapping.', ['uv.unwrap', 'edit.select']),
  definition('edit.separate', 'Separate selected faces into a new mesh object.', [opt('options', obj({ agentId: idSchema }))], [{}], 'Updated Edit Mode status snapshot with separatedAgentId.', 'Commits atomically.', ['scene.tree', 'undo']),
  definition('modifier.types', 'List all supported non-destructive modifier types, display names, aliases, and default parameters.', [], [], '{count,aliases,types:[{type,displayName,defaultParams}]}.', 'Read-only modifier catalog.', ['modifier.add', 'modifier.list']),
  definition('modifier.list', 'Inspect the non-destructive modifier stack attached to a mesh.', [p('agentId', idSchema)], ['obj_1'], '{meshAgentId,count,stackRevision,hasBaseGeometry,modifiers}.', 'Read-only inspection of mesh.userData.modifierStack.', ['modifier.add', 'modifier.bake']),
  definition('modifier.add', 'Append and evaluate a non-destructive modifier (bevel, subdivision, boolean, solidify, mirror, array, decimate, etc.).', [p('agentId', idSchema), p('type', str('Modifier type or alias.')), opt('params', openObj({}, [], 'Modifier parameters object.'))], ['obj_1', 'bevel', { amount: 0.08, segments: 2 }], '{meshAgentId,modifierId,index,type,count,vertices,triangles}.', 'Supports live Manifold-3D boolean via params.targetAgentId. Single atomic Undo/Redo restores both geometry and modifierStack.', ['modifier.update', 'modifier.bake', 'undo']),
  definition('modifier.update', 'Update parameters of an existing modifier by index or modifier id.', [p('agentId', idSchema), p('indexOrId', { type: ['integer', 'string'] }), p('params', openObj({}, [], 'Modifier parameter patch.'))], ['obj_1', 0, { segments: 3 }], '{meshAgentId,index,modifierId,type,params}.', 'Re-evaluates stack atomically.', ['modifier.list', 'undo']),
  definition('modifier.remove', 'Remove a modifier from a mesh stack by index or modifier id.', [p('agentId', idSchema), p('indexOrId', { type: ['integer', 'string'] })], ['obj_1', 0], '{meshAgentId,removedIndex,removedId,count}.', 'Re-evaluates stack atomically.', ['modifier.list', 'undo']),
  definition('modifier.toggle', 'Enable or disable a modifier in the stack by index or modifier id.', [p('agentId', idSchema), p('indexOrId', { type: ['integer', 'string'] }), opt('enabled', bool('Optional explicit enabled state.'))], ['obj_1', 0, false], '{meshAgentId,index,modifierId,enabled,changed}.', 'Commits atomically.', ['modifier.list', 'undo']),
  definition('modifier.reorder', 'Move a modifier in the stack from source index/id to destination index.', [p('agentId', idSchema), p('from', { type: ['integer', 'string'] }), p('to', int('Destination index.'))], ['obj_1', 1, 0], '{meshAgentId,from,to,order}.', 'Re-evaluates stack in new order.', ['modifier.list', 'undo']),
  definition('modifier.bake', 'Bake modifier stack prefix 0..upTo into baseGeometry cleanly without duplicating modifiers.', [p('agentId', idSchema), opt('upTo', { type: ['integer', 'string', 'null'] })], ['obj_1', null], '{meshAgentId,bakedCount,remainingCount,vertices,triangles}.', 'Atomic Undo/Redo restores both baseGeometry and modifierStack.', ['modifier.list', 'undo']),
  definition('modifier.evaluate', 'Evaluate modifier stack in preview/final/render quality without mutating the scene.', [p('agentId', idSchema), opt('options', obj({ quality: en(['preview', 'final', 'render']) }))], ['obj_1', { quality: 'final' }], '{meshAgentId,quality,modifierCount,vertices,triangles}.', 'Read-only evaluation and budget check.', ['modifier.list']),
  definition('cad.status', 'Inspect lazy LGPL-2.1 OpenCASCADE Worker status, supported B-Rep ops, and B-Rep scene objects.', [], [], '{workerActive,lgplIsolated,supportedPrimitives,supportedBooleans,supportedOps,brepObjectCount,brepObjects}.', 'Read-only status check; does not spawn the OCCT Worker.', ['cad.primitive', 'cad.inspect']),
  definition('cad.primitive', 'Create an exact OCCT B-Rep primitive (box, cylinder, sphere, cone, torus) with optional all-edge fillet.', [p('options', openObj({ primitive: en(['box', 'cylinder', 'sphere', 'cone', 'torus']), kind: en(['box', 'cylinder', 'sphere', 'cone', 'torus']), width: num(), height: num(), depth: num(), radius: num(), radiusBottom: num(), radiusTop: num(), majorRadius: num(), minorRadius: num(), filletRadius: num(), name: str(), position: vector(3), linearDeflection: num(), angularDeflection: num(), params: openObj() }, [], 'CAD primitive options.'))], [{ primitive: 'box', width: 2, height: 1, depth: 1, filletRadius: 0.1 }], 'Created CAD mesh summary with hasBrep:true and valid:true.', 'Runs strictly inside the isolated LGPL-2.1 OCCT Web Worker.', ['cad.fillet', 'cad.chamfer', 'cad.inspect']),
  definition('cad.boolean', 'Run exact B-Rep boolean (cut, fuse, common) between two B-Rep meshes.', [p('options', obj({ targetId: idSchema, agentId: idSchema, toolId: idSchema, op: en(['cut', 'fuse', 'common', 'union', 'intersect']), replaceTarget: bool(), removeTool: bool(), name: str(), color, position: vector(3), linearDeflection: num(), angularDeflection: num() }, ['toolId']))], [{ targetId: 'obj_1', toolId: 'obj_2', op: 'cut' }], 'Updated or newly created CAD mesh summary.', 'Both meshes must carry occtBrep; tool world transform is mapped into target local space.', ['cad.inspect', 'cad.fillet', 'undo']),
  definition('cad.fillet', 'Apply exact B-Rep fillet to edges chosen by index array or semantic edgeSelector (axis, plane, box, curveType, minLength/maxLength).', [p('options', obj({ agentId: idSchema, radius: { anyOf: [num(), arr(num())] }, edgeSelector: {}, linearDeflection: num(), angularDeflection: num() }, ['agentId', 'radius']))], [{ agentId: 'obj_1', radius: 0.1, edgeSelector: { axis: 'z' } }], 'Updated CAD mesh summary with matchedEdges and valid flag.', 'Semantic selectors avoid fragile raw index guessing across B-Rep edits.', ['cad.inspect', 'cad.chamfer', 'undo']),
  definition('cad.chamfer', 'Apply exact B-Rep chamfer (symmetric or distance+angle) to edges selected semantically or by index.', [p('options', obj({ agentId: idSchema, distance: { anyOf: [num(), arr(num())] }, angleDeg: bounded(0.1, 89.9), edgeSelector: {}, faceSelector: {}, linearDeflection: num(), angularDeflection: num() }, ['agentId', 'distance']))], [{ agentId: 'obj_1', distance: 0.08, edgeSelector: { plane: 'top' } }], 'Updated CAD mesh summary with matchedEdges and valid flag.', 'Supports chamferDistAngle when angleDeg is supplied.', ['cad.inspect', 'cad.fillet', 'undo']),
  definition('cad.extrude', 'Extrude a 2D sketch profile (rectangle/circle/polygon with optional holes) or existing B-Rep face/wire along a vector.', [p('options', openObj({ agentId: idSchema, brep: str(), profile: openObj(), vector: vector(3), direction: vector(3), distance: num(), replaceTarget: bool(), name: str(), position: vector(3), linearDeflection: num(), angularDeflection: num() }, [], 'CAD extrude options.'))], [{ profile: { kind: 'rectangle', width: 2, height: 1 }, vector: [0, 0, 1.5] }], 'Created or updated CAD B-Rep solid summary.', 'Supports polygon outer contours with inner holes.', ['cad.fillet', 'cad.shell', 'cad.inspect']),
  definition('cad.revolve', 'Revolve a 2D sketch profile or existing B-Rep face/wire around an axis.', [p('options', openObj({ agentId: idSchema, brep: str(), profile: openObj(), axis: obj({ point: vector(3), direction: vector(3) }), axisPoint: vector(3), axisDirection: vector(3), angleDeg: num(), angleRad: num(), replaceTarget: bool(), name: str(), position: vector(3), linearDeflection: num(), angularDeflection: num() }, [], 'CAD revolve options.'))], [{ profile: { kind: 'rectangle', width: 0.5, height: 1, origin: [1, 0, 0] }, axis: { point: [0, 0, 0], direction: [0, 1, 0] }, angleDeg: 360 }], 'Created or updated CAD B-Rep solid summary.', 'Default angle is 360 degrees.', ['cad.inspect', 'cad.fillet']),
  definition('cad.shell', 'Hollow a B-Rep solid by removing open faces chosen via semantic faceSelector and offsetting walls by thickness.', [p('options', obj({ agentId: idSchema, thickness: num(), faceSelector: {}, tolerance: num(), joinType: en(['arc', 'intersection']), linearDeflection: num(), angularDeflection: num() }, ['agentId', 'thickness']))], [{ agentId: 'obj_1', thickness: 0.1, faceSelector: { plane: 'top' } }], 'Updated hollow CAD solid summary with matchedFaces.', 'Positive thickness offsets inward; negative offsets outward.', ['cad.inspect', 'cad.fillet', 'undo']),
  definition('cad.inspect', 'Inspect exact B-Rep topology, validity, volume, surface area, center of mass, bounds, edges, and faces.', [p('options', { anyOf: [idSchema, obj({ agentId: idSchema, includeEdges: bool(), includeFaces: bool(), maxItems: bounded(1, 256, '', true) }, ['agentId'])] })], [{ agentId: 'obj_1' }], '{agentId,shapeType,valid,volume,surfaceArea,centerOfMass,bounds,counts,edges,faces}.', 'Read-only B-Rep engineering inspection for closed-loop agentic CAD verification.', ['cad.fillet', 'cad.chamfer', 'cad.heal']),
  definition('cad.heal', 'Repair B-Rep topology via OCCT fixShape and optional unifySameDomain.', [p('options', { anyOf: [idSchema, obj({ agentId: idSchema, unifySameDomain: bool(), linearDeflection: num(), angularDeflection: num() }, ['agentId'])] })], [{ agentId: 'obj_1', unifySameDomain: true }], 'Updated CAD mesh summary with validBefore/validAfter.', 'Commits atomically.', ['cad.inspect', 'undo']),
  definition('cad.importStep', 'Import STEP AP214/AP203 text as a B-Rep mesh in the isolated OCCT Worker.', [p('options', { anyOf: [str(), obj({ data: str(), name: str(), color, position: vector(3), linearDeflection: num(), angularDeflection: num() }, ['data'])] })], [{ data: 'ISO-10303-21;...' }], 'Imported CAD mesh summary with occtBrep preserved.', 'Commits atomically.', ['cad.inspect', 'cad.exportStep']),
  definition('cad.importBrep', 'Import OCCT BREP ASCII/binary data as a B-Rep mesh.', [p('options', { anyOf: [str(), obj({ data: {}, binary: bool(), name: str(), color, position: vector(3), linearDeflection: num(), angularDeflection: num() }, ['data'])] })], [{ data: 'DBRep_DrawableShape...' }], 'Imported CAD mesh summary with occtBrep preserved.', 'Commits atomically.', ['cad.inspect', 'cad.exportStep']),
  definition('cad.importIges', 'Import IGES CAD data via the isolated IGES + OCCT Workers.', [p('options', { anyOf: [str(), obj({ data: {}, name: str(), color, position: vector(3), linearDeflection: num(), angularDeflection: num() }, ['data'])] })], [{ data: '...' }], 'Imported CAD mesh summary with occtBrep preserved.', 'Commits atomically.', ['cad.inspect', 'cad.exportStep']),
  definition('cad.exportStep', 'Export a B-Rep mesh as STEP AP214/AP203 text respecting its world transform.', [p('options', { anyOf: [idSchema, obj({ agentId: idSchema, unit: str(), schema: str(), applyWorldTransform: bool() }, ['agentId'])] })], [{ agentId: 'obj_1' }], '{agentId,bytes,unit,schema,stepText}.', 'Read-only export returning STEP text directly.', ['cad.importStep', 'cad.inspect'])
];

const CURATED_CONFIRM = new Set(['btn-file-new', 'btn-edit-delete', 'btn-edit-delete-geometry', 'btn-reset-scene', 'btn-clear-code', 'btn-clear-console', 'btn-clear-all-modifiers', 'tl-btn-delete-kf']);
const destructive = c => CURATED_CONFIRM.has(c.id) || (!['input', 'select', 'slider', 'color', 'viewport'].includes(c.type) &&
  /\b(delete|clear|remove all|new scene|new file)\b|(?:xoá|xóa|xóa)/iu.test(`${c.id.replace(/[._-]/g, ' ')} ${c.label} ${c.tooltip || ''}`));
const clone = value => JSON.parse(JSON.stringify(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const duplicateValues = values => {
  const counts = new Map(); values.forEach(v => counts.set(v, (counts.get(v) || 0) + 1));
  return [...counts].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count }));
};

export class AgentManifest {
  constructor(ctx) {
    this.ctx = ctx;
    this._api = new Map(API_TOOL_DEFS.map(def => [def.id, def]));
    this._controls = new Map(); this._liveIds = new Set(); this._refreshing = false; this._auditing = false;
    this.docs = Object.freeze({ get: this.get.bind(this), search: this.search.bind(this), all: this.all.bind(this) });
    this.shortcuts = SHORTCUTS;
  }

  toolIdForControl(id) { return `ui.control.${id}`; }

  _live() {
    if (this._refreshing) return [];
    this._refreshing = true;
    try {
      const controls = this.ctx.ui?.list() || [];
      this._liveIds = new Set(controls.map(c => c.id));
      for (const control of controls) {
        const el = this.ctx.ui?.idToEl?.get(control.id);
        const existing = this._controls.get(control.id);
        const dom = el ? { tag: el.tagName, inputType: el.type, editable: !!el.isContentEditable } : existing?.dom || null;
        const signature = c => ({ id: c.id, type: c.type, label: c.label, panel: c.panel, options: c.options, range: c.range, accept: c.accept });
        if (!existing) this._controls.set(control.id, { latest: clone(control), history: [clone(control)], dom });
        else {
          if (!same(signature(existing.latest), signature(control)) || !same(existing.dom, dom)) existing.history.push(clone(control));
          existing.latest = clone(control); existing.dom = dom;
        }
      }
      return controls;
    } finally { this._refreshing = false; }
  }

  _controlTool(entry) {
    const c = entry.latest, dom = entry.dom;
    const fileInput = c.accept !== undefined || dom?.inputType === 'file';
    const viewport = c.type === 'viewport' || dom?.tag === 'CANVAS';
    const settable = !fileInput && (dom ? ['INPUT', 'SELECT', 'TEXTAREA'].includes(dom.tag) || dom.editable
      : ['input', 'select', 'slider', 'color'].includes(c.type));
    let value = str('Text value.'), exampleValue = typeof c.value === 'string' ? c.value : '';
    if (c.options) { const values = c.options.map(o => String(o.value)); value = { ...str('Exact option value, not label.'), enum: values }; exampleValue = values[0] ?? ''; }
    else if (c.type === 'slider' || c.range) {
      value = num('Number; AgentUI clamps to HTML min/max.');
      if (c.range?.min != null) value.minimum = c.range.min;
      if (c.range?.max != null) value.maximum = c.range.max;
      if (c.range?.step != null) value['x-html-step'] = c.range.step;
      exampleValue = typeof c.value === 'number' ? c.value : c.range?.min ?? 0;
    } else if (c.type === 'color') { value = color; exampleValue = '#ff8800'; }
    else if (c.type === 'toggle' && settable) { value = bool('Desired checked state.'); exampleValue = true; }
    const requiresConfirm = destructive(c), method = settable ? 'ui.setValue' : 'ui.click';
    const args = settable ? [c.id, exampleValue] : requiresConfirm ? [c.id, { confirm: true }] : [c.id];
    const params = [p('id', { ...str('Fixed control id.'), const: c.id }), ...(settable ? [p('value', value)] : [opt('options', approve)])];
    const description = viewport ? 'Inspect canvas metadata; direct canvas automation is unsupported.'
      : fileInput ? 'Request a local file through the asset picker rather than setting this file input.'
      : settable ? `Set ${c.label} in ${c.panel} and dispatch its DOM value events.` : `Activate ${c.label} in ${c.panel} through its DOM click behavior.`;
    const related = viewport ? ['scene.select', 'util.raycast'] : fileInput ? ['assets.pickFile', 'assets.importFiles', 'assets.importURL'] : [method, 'ui.list', 'ui.waitFor'];
    const def = definition(this.toolIdForControl(c.id), description, params, args,
      settable ? '{id,value}.' : '{id,value,activePanel}.',
      viewport ? 'Canvas clicks return E_UNSUPPORTED; use scene.select/util.raycast.' : fileInput ? 'File inputs cannot be set programmatically; local paths are not browser Files.'
        : 'A rendered control may lack a real handler. Open its panel, inspect disabled/visible state and verify the resulting application state.', related);
    Object.assign(def, {
      kind: 'control', method, label: c.label, panel: c.panel, controlId: c.id, controlType: c.type,
      requiresConfirm, agentCallable: !viewport && !fileInput, available: this._liveIds.has(c.id),
      disabled: !!c.disabled, visible: !!c.visible, control: clone(c), history: clone(entry.history),
      examples: [{ method, args }], exampleCall: `await agent.${method}(${args.map(v => JSON.stringify(v)).join(', ')})`,
      coverage: { source: 'live-dom', handlerVerified: false }
    });
    if (c.disabled) def.pitfalls.push('Currently disabled: satisfy selection, mesh, mode or asset prerequisites.');
    if (!def.available) def.pitfalls.push('Historical definition, currently absent: reopen the panel and rediscover the control. Absence is not unmapped coverage.');
    if (requiresConfirm) def.pitfalls.push('Destructive: ui.click requires {confirm:true}, which asks the user and does not bypass approval.');
    if (c.tooltip) def.pitfalls.push(`UI guidance: ${c.tooltip}`);
    if (c.options) def.pitfalls.push(`Option values: ${c.options.map(o => JSON.stringify(o.value)).join(', ')}.`);
    if (c.range) def.pitfalls.push(`HTML range: ${JSON.stringify(c.range)}; step metadata does not prove handler quantization.`);
    def.steps = [
      PANELS[c.panel] ? `await agent.ui.openPanel(${JSON.stringify(c.panel)});` : `Locate the owning panel (${c.panel}) using ui.list/openPanel.`,
      `Inspect await agent.ui.list({query:${JSON.stringify(c.id)}}) for current prerequisites.`,
      ...(def.agentCallable ? [def.exampleCall, 'Inspect ok/data and application state; dispatch success does not prove the intended handler ran.'] : ['Use the related supported APIs; do not invoke this control programmatically.'])
    ];
    if (!def.agentCallable) { def.examples = []; def.exampleCall = viewport ? 'await agent.util.raycast({x:0,y:0})' : 'await agent.assets.pickFile({accept:"*"})'; }
    return def;
  }

  _availableAPI(def) {
    const facade = this.ctx.agent || this.ctx.api || this.ctx.app?.agent || globalThis.window?.agent;
    for (const candidate of [facade, this.ctx]) {
      let value = candidate; for (const part of def.method.split('.')) value = value?.[part];
      if (typeof value === 'function') return true;
    }
    if (def.method.startsWith('docs.')) return typeof this.docs[def.method.slice(5)] === 'function';
    return facade ? false : null;
  }

  _tools() {
    return [...this._api.values()].map(def => ({ ...clone(def), available: this._availableAPI(def) }))
      .concat([...this._controls.values()].map(entry => this._controlTool(entry))).sort((a, b) => a.id.localeCompare(b.id));
  }
  tools() { this._live(); return this._tools(); }
  getTool(id) {
    this._live(); const api = this._api.get(id);
    if (api) return { ...clone(api), available: this._availableAPI(api) };
    const entry = typeof id === 'string' && id.startsWith('ui.control.') ? this._controls.get(id.slice(11)) : null;
    return entry ? this._controlTool(entry) : null;
  }
  _doc(tool) {
    return { toolId: tool.id, kind: tool.kind, overview: tool.description, when: tool.when,
      params: tool.params, parameters: tool.parameters, argsSchema: tool.argsSchema, steps: tool.steps, pitfalls: tool.pitfalls,
      exampleCall: tool.exampleCall, examples: tool.examples, returns: tool.returns, errors: tool.errors, related: tool.related,
      agentCallable: tool.agentCallable, browserOnly: Boolean(tool.browserOnly), requiresConfirm: tool.requiresConfirm, available: tool.available };
  }
  get(id) {
    const tool = this.getTool(id);
    if (!tool) throw new AgentError('E_NOT_FOUND', `No documentation for '${id}'`, 'Use docs.search or ui.list to discover a ToolDef id.', 'docs.get');
    return this._doc(tool);
  }
  all() { return this.tools().map(tool => this._doc(tool)); }
  search(query, { limit = 50, kind } = {}) {
    if (typeof query !== 'string' || !Number.isInteger(limit) || limit < 1 || (kind && !['api', 'control'].includes(kind))) throw new AgentError('E_INVALID_ARG', 'Search requires a string query and positive integer limit.', 'Optional kind must be api or control.', 'docs.search');
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return this.tools().filter(tool => (!kind || tool.kind === kind) && words.every(word =>
      JSON.stringify([tool.id, tool.label, tool.description, tool.params, tool.pitfalls, tool.related]).toLowerCase().includes(word)
    )).slice(0, limit).map(tool => this._doc(tool));
  }

  audit({ deep = false } = {}) { return deep ? this._deepAudit() : this._auditLive(); }
  _auditLive() {
    const controls = this._live(), tools = this._tools(), byId = new Map(tools.map(t => [t.id, t]));
    const unmappedControls = controls.filter(c => !byId.has(this.toolIdForControl(c.id))).map(c => c.id);
    const differences = {
      unmappedControls,
      mismatchedDocsToolIds: controls.filter(c => c.docsToolId !== this.toolIdForControl(c.id)).map(c => ({ id: c.id, actual: c.docsToolId ?? null, expected: this.toolIdForControl(c.id) })),
      duplicateControlIds: duplicateValues(controls.map(c => c.id)), duplicateToolIds: duplicateValues(tools.map(t => t.id)),
      duplicateDOMIds: typeof document === 'undefined' ? [] : duplicateValues([...document.querySelectorAll('[id]')].map(el => el.id).filter(Boolean)),
      untaggedControls: typeof document === 'undefined' ? [] : [...document.querySelectorAll(CONTROL_SELECTOR)].filter(el => !el.closest('.agent-ui-root') && !el.dataset.agentId).map(el => ({ id: el.id || null, tag: el.tagName.toLowerCase() })),
      missingDocs: tools.filter(t => !t.description || !t.when || !t.params || !t.steps?.length || !t.pitfalls?.length || !t.exampleCall).map(t => t.id)
    };
    const diff = Object.fromEntries(Object.entries(differences).map(([key, values]) => [key, values.length]));
    return {
      source: 'live-dom', deep: false, totalControls: controls.length, mappedControls: controls.length - unmappedControls.length,
      totalTools: tools.length, historicalControls: this._controls.size,
      absentHistoricalControls: [...this._controls.keys()].filter(id => !this._liveIds.has(id)),
      unsupportedControls: tools.filter(t => t.kind === 'control' && !t.agentCallable).map(t => t.controlId),
      diff, differences, ok: Object.values(diff).every(n => n === 0),
      coverage: { source: 'live-dom', uiReady: !!this.ctx.ui, handlerCoverage: 'unknown', handlerVerified: false, limitations: [
        'Exactly one ToolDef is automatically generated per observed control id. Zero mapping differences do not prove real event-handler coverage.',
        'Absent controls are not unmapped; historical definitions remain discoverable.',
        'Menus, dialogs, workspaces, alternate selections, assets and unvisited states are not exhaustively covered.',
        'Canvas/file inputs are documented but not agent-callable. Disabled controls require prerequisites.',
        'API metadata does not install handlers; availability can be unknown until main exposes the facade.'
      ] }
    };
  }

  async _deepAudit() {
    if (this._auditing) throw new AgentError('E_TX_CONFLICT', 'A deep UI audit is already running', 'Await its completion.', 'caps');
    if (!this.ctx.ui || typeof document === 'undefined') throw new AgentError('E_NOT_FOUND', 'Deep audit requires an initialized browser UI', 'Set ctx.ui before auditing.', 'caps');
    this._auditing = true;
    const ui = this.ctx.ui, visitedPanels = [], skippedPanels = [], restoreErrors = [], samples = [];
    let state, styles, activeFlags, focus, focusId, scroll;
    try {
      state = clone(ui.activePanel()); focus = document.activeElement; focusId = focus?.dataset?.agentId;
      styles = [...document.querySelectorAll('#sidebar-right,#bottom-dock,#dock-mocap,.blender-toolbar')].map(el => ({ el, style: el.getAttribute('style'), mocapFocus: el.classList.contains('mocap-focus') }));
      activeFlags = [...document.querySelectorAll('.dock-tab,.dock-pane,.prop-tab-btn,.menu-item,.menu-dropdown,#viewport-shading-popover')].map(el => ({ el, active: el.classList.contains('active'), open: el.classList.contains('open'), visible: el.classList.contains('visible') }));
      scroll = [...document.querySelectorAll('#properties-content-body,.properties-content,.dock-pane')].map(el => ({ el, id: el.id, top: el.scrollTop, left: el.scrollLeft }));
      samples.push(this._auditLive());
      for (const [panelId, panel] of Object.entries(PANELS)) {
        if (!['dock', 'inspector-tab'].includes(panel.kind)) continue;
        const selector = panel.kind === 'dock' ? `.dock-tab[data-pane="${panel.pane}"]` : `.prop-tab-btn[data-tab="${panel.tab}"]`;
        if (!document.querySelector(selector)) { skippedPanels.push({ panel: panelId, reason: 'Tab is not rendered.' }); continue; }
        try {
          await ui.openPanel(panelId); const active = ui.activePanel();
          if ((panel.kind === 'dock' ? active.dock : active.inspectorTab) !== (panel.kind === 'dock' ? panelId : panel.tab)) skippedPanels.push({ panel: panelId, reason: 'Activation was not observed; handler coverage remains unknown.' });
          else visitedPanels.push(panelId);
          samples.push(this._auditLive());
        } catch (error) { skippedPanels.push({ panel: panelId, reason: error.message || String(error) }); }
      }
    } finally {
      try {
        // Restore internal tab state through tab handlers, then restore presentation.
        for (const panelId of [state?.dock, state?.inspectorTab ? `inspector.${state.inspectorTab}` : null]) {
          if (!panelId || !PANELS[panelId]) continue;
          try { await ui.openPanel(panelId); } catch (error) { restoreErrors.push({ panel: panelId, message: error.message || String(error) }); }
        }
        for (const entry of activeFlags || []) if (entry.el.isConnected) {
          for (const name of ['active', 'open', 'visible']) entry.el.classList.toggle(name, entry[name]);
        }
        for (const entry of styles || []) if (entry.el.isConnected) {
          if (entry.style === null) entry.el.removeAttribute('style'); else entry.el.setAttribute('style', entry.style);
          entry.el.classList.toggle('mocap-focus', entry.mocapFocus);
        }
        this.ctx.engine?.onResize?.(); ui.tagAll?.();
        for (const entry of scroll || []) { const el = entry.el.isConnected ? entry.el : entry.id ? document.getElementById(entry.id) : null; if (el) { el.scrollTop = entry.top; el.scrollLeft = entry.left; } }
        const target = focus?.isConnected ? focus : focusId ? ui.idToEl?.get(focusId) : null; target?.focus?.({ preventScroll: true });
      } catch (error) { restoreErrors.push({ message: error.message || String(error) }); }
      finally { this._auditing = false; }
    }
    const report = this._auditLive(); samples.push(report);
    // Retain failures observed in temporary panels, not just the final restored DOM.
    report.differences = Object.fromEntries(Object.keys(report.differences).map(key => [key,
      [...new Map(samples.flatMap(sample => sample.differences[key]).map(value => [JSON.stringify(value), value])).values()]
    ]));
    report.diff = Object.fromEntries(Object.entries(report.differences).map(([key, values]) => [key, values.length]));
    report.deep = true; report.visitedPanels = visitedPanels; report.skippedPanels = skippedPanels; report.restoreErrors = restoreErrors;
    report.restoredState = ui.activePanel(); report.diff.restoreErrors = restoreErrors.length;
    report.diff.stateRestoreMismatch = same(state, report.restoredState) ? 0 : 1;
    report.ok = Object.values(report.diff).every(n => n === 0);
    report.coverage.visitedPanels = visitedPanels; report.coverage.samples = samples.length;
    report.coverage.observedControlDefinitions = this._controls.size;
    report.coverage.limitations.push('Deep audit visits only dock/inspector tabs and restores UI in finally. Totals describe the restored DOM; differences include every sampled panel. It does not execute controls or visit workspace tabs.');
    return report;
  }
}
export default AgentManifest;
