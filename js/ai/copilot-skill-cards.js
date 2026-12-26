// One card feeds discovery, routing and both prompt sizes. Deep workflows stay on disk.
// A structured method is a capability hint, never permission to call it in a JS Worker.
function card(id, dir, label, icon, title, aliases, intent, summary, methods, detail) {
  const header = '[SKILL: ' + title + ']';
  const compact = header + '\n' + summary;
  Object.freeze(methods);
  const prompt = compact + '\n' + detail + '\nStructured tools only if offered: ' + methods.join(', ') + '.';
  return Object.freeze({ id, antigravitySkill: 'hunger-' + dir, label, icon, title,
    aliases: Object.freeze(aliases.split(' ')), intent, methods, summary, compact, prompt });
}

// Keep a foot-contact request on both rig and timing cards. "Edit" on its
// own is a mesh cue, but shouldn't outrank a named animation operation.
const footContact = /(?:truot|khoa) chan|chan (?:trai |phai )?truot|foot (?:slid(?:e|ing)|lock)/;
const timingTarget = /anim(?:ations?)?|key ?frames?|motion path|nla|timeline|f[ -]?curves?|clip speed/;
const timingTerms = [
  timingTarget, footContact,
  /chuyen dong|hoat canh|quay tron|drivers?|easing|hoat anh|khung hinh chinh|dong thoi gian/,
  /animate[ds]?|edit (?:the )?motion(?! blur\b)|retim(?:e|ing)|time remap|vong lap(?! canh\b)/,
  /(?:dat|doi|dich|doi vi tri|xoa|chen|chinh|chuyen) (?:(?:mot|rieng) )?key(?! (?:light|api)\b)/,
  /(?:noi|ghep|tron|tach|cat|tua|keo dai|toc do(?: cua)?) (?:hai |2 )?clip(?! (?:mask|plane)\b)/,
  /blend clips|clip cross[ -]?fade/,
];
const timingIntent = new RegExp(String.raw`\b(?:${timingTerms.map(term=>term.source).join('|')})\b`);

export const COPILOT_SKILLS = Object.freeze([
  card('reference-3d', 'project-contract', 'Ref', '🖼️', 'Reference-Locked Image-to-3D Reconstruction',
    'ref-3d reference', /\b(reference|blueprint|photo|picture|image|concept art|orthographic|silhouette|reconstruct|theo anh|ban ve|hinh mau|ti le|ty le|match photo|anh mau|anh tham chieu|giong anh|tu anh)\b/,
    'Lock the crop and camera first. Measure silhouette, ratios and negative spaces. Label hidden surfaces as estimates.',
    ['observe.inspectSheet'],
    'Use normalized image coordinates for 3–5 landmarks. Separate perspective foreshortening from scale. Compare foreground overlaps, horizon and vanishing lines before adding detail. Sample broad midtones away from shadows and reflections. Record uncertain dimensions instead of treating pixels as meters. Recheck with the same view after each structural change.'),

  card('cad-modeling', 'parametric-cad', 'CAD', '📐', 'Parametric CAD & 3-Tier 3D Craftsmanship',
    'modeling brep occt', /\b(cad|occt|b[ -]?rep|fillet|chamfer|step file|(?:import|export|file|nhap|xuat|tep) step|iges|loft|sweep|lathe|extrude|boolean|instance[ds]?|catenary|flange|valve|co khi|bien dang|nhan ban|mai vom|mat tien|toa nha|cot|banh rang|van ong|architecture|arch|building|balcony|stair|roof|pillar|railing|window|door|tower|vase|lamp|dome|sofa|room|interior|furniture|car|kien truc|biet thu|lau dai|noi that|duong cong|cua so|cau thang|lan can|house|villa|bridge|facade|vehicle|gear|robot|pipe|chair|bottle|xe co|o to|xe dap|phong khach|canh rung|hang cay|dia hinh|terrain|forest)\b|\.step\b/,
    'Lock shared dimensions in meters, Y up. Check silhouette, structural joins and repeated detail separately. Inspect a solid before changing its topology.',
    ['cad.status', 'cad.inspect', 'cad.fillet'],
    'Use studio.sampleContour and studio.addExtrude for cutouts, studio.addLoft for changing sections and studio.addInstancedMesh for repeated parts. Test clearances and intersections in side view. For exact B-Rep operations check cad.status and resolve semantic selectors again after each cut. A tessellated mesh alone cannot certify a solid.'),

  card('surface-pbr', 'surface-pbr', 'PBR', '🎨', 'Surface PBR, Procedural Maps & UVs',
    'material materials uv decal', /\b(pbr|materials?|normal map|bump|roughness|metalness|recolor|(?<!false )colou?r|chat lieu|doi mau|to mau|mau vat lieu|be tong|kim loai|van go|van da|gach|thep|nhua|gom|bricks?|plaster|timber|tiles?|glass|thin wall(ed)?|vat lieu|do nham|kinh mong|mau sac|albedo|textures?|uv[0-9]?|unwrap|xatlas|lscm|decal|trai uv|dan nhan|wood|concrete|marble|metal|stone)\b/,
    'Keep base color and emissive color textures sRGB, data maps linear. Check UV stretch, seams, slot identity and highlights under fixed light.',
    ['uv.list', 'uv.diagnose', 'decal.project', 'material.validate'],
    'Use studio.calibratePBR and studio.validatePBRMaterial. Compare an unlit color patch against a lit swatch before changing albedo. Set physical tile scale using a checker. Preserve skinning, morphs and existing UVs. Thin glass requires a transmissive path-traced material with thinWalled metadata. Respect raster warnings.'),

  card('camera-lighting', 'camera-look', 'Look', '📷', 'Cinematic Look-Dev — Camera → World → Key → Support → AgX → QA',
    'light lighting lookdev look-dev camera video', /\b(camera|dolly|tracking shot|lens|light(s|ing)?|sky|sunlight|sun|sunrise|daylight|golden hour|shadows?|three point|rim light|dof|depth of field|mat troi|bong do|bau troi|binh minh|goc quay|dien anh|suong mu|sunset|look ?dev|hdr[i]?|agx|false colou?r|exposure|video|mp4|webm|lam phim|cinematic|anh sang|phoi sang|hoang hon|goc may|chieu sang|quay phim|can bang trang|tone mapping|path ?trac(?:e|er|ing))\b/,
    'Match field of view and horizon. Lock exposure and white balance. Inspect a neutral patch, skin and speculars separately. Restore the beauty view after False Color.',
    ['lookdev.presets', 'lookdev.audit', 'render.pathtrace', 'video.probe'],
    'Daylight Balance Test: isolate sky, then sun, then fill. For a point source scale intensity with distance² for constant illuminance. Path-traced false_color maps 18% gray to 0 EV. Compare framing, edge separation and clipped highlights at identical exposure. Probe codec and audio support before video. Report E_UNSUPPORTED for unavailable paths.'),

  card('character-mocap', 'character-mocap', 'Rig', '🦴', 'Characters, Rigging & Animation',
    'character mocap pose rig/anim', new RegExp(String.raw`\b(rig(ging)?|armature|avatar|actor|skeleton|skinning|skin weights?|weight paint(?:ing)?|trong so xuong|human|tpose|walk|idle|dance|gan xuong|tu the|bones?|ik|springbone|mocap|characters?|vrm|nhan vat|khung xuong|chuyen dong nguoi|di bo|${footContact.source}|pose|retarget)\b`),
    'Preserve bone names, bind matrices and skin weights. Confirm target rig and rest pose before applying motion.',
    ['rig.status', 'rig.listBones', 'rig.inspectWeights'],
    'Check hip scale and handedness, compare wrist and foot landmarks at start, contact and end. Inspect shoulder collapse, planted-foot drift and root travel independently. Test one limb before solving a full pose. Verify clips and skin attributes after re-import.'),

  card('edit-modifiers', 'edit-modifiers', 'Edit', '✂️', 'Mesh Edit & Modifier Stack',
    'mod modifiers mod/phys edit-modifiers-physics', new RegExp(String.raw`\b(edit(?! (?:the )?(?:${timingTarget.source}|motion)\b)( mode)?|modifier[s]?|bevel|mirror|decimate|displace|weld|vertices|vertex|edges?|faces?|catmull|solidify|chia luoi|lam day|doi xung|giam luoi|khoet lo|subdivi(de|sion)|opensubdiv|loop cut|inset|edge loop|vong lap canh|mark seam|chinh sua luoi|cat vong|vat canh|bo bien|luoi da giac)\b`),
    'Confirm the mesh, component mode and nonempty selection. Preview a modifier before baking. Keep an undo boundary.',
    ['edit.status', 'modifier.list', 'modifier.types'],
    'Inspect boundary loops and normals. Prefer a reversible stack for repeated changes. Compare a grazing highlight and wireframe before and after. Check UV seams, base geometry and modifier order after Undo.'),

  card('physics-rapier', 'physics-rapier', 'Physics', '⚙️', 'Rapier Dynamics, Joints & Bake',
    'rapier dynamics', /\b(physics|rapier|rigid ?body|gravity|collider|revolute|hinge|fixed joint|(?<=hinge )joint|khop co dinh|roi tu do|khop noi|dong luc hoc|motor|vat ly|trong luc|va cham|ban le|khop quay|mo phong roi)\b/,
    'Identify bodies and anchors, check units, step a short interval and inspect drift before baking.',
    ['physics.status', 'physics.listJoints', 'physics.step'],
    'Use a fixed support and a dynamic body. Check local hinge axes at both anchors. Distinguish a free hinge from a locked joint. Stop playback before changing initial conditions. Check the baked keys for angular jumps.'),

  card('sculpt-polypaint', 'sculpt-polypaint', 'Sculpt', '🗿', 'Sculpt, Vertex Color & Inspection',
    'polypaint sculpting', /\b(sculpt(ing)?|vertex paint|clay|voxel|remesh|sinh vat|creature|organic sculpt|turnaround|inspect ?sheet|polypaint|vertex colou?rs?|shrinkwrap|dieu khac|dat set|to mau dinh)\b/,
    'Check topology before remeshing. Block the silhouette before surface detail. Keep vertex color separate from texture layers.',
    ['sculpt.diagnose', 'paint.strokePaths', 'observe.inspectSheet'],
    'Evaluate front, profile and three-quarter views under a neutral material. Preserve a source mesh before destructive work. Compare curvature at grazing angles. Recheck density, seams and painted boundaries after topology changes.'),

  card('paint-bake', 'paint-bake', 'Bake', '🖌️', 'Texture Layers & Map Baking',
    'paint layers', /\b(paint layers?|paint mask|paint a texture|texture paint(ing)?|paintlayer|layer mask|bake (ao|maps?|normal|texture)|ambient occlusion|height to normal|ve texture|lop son|lop ve|to mau texture|nuong ban do)\b/,
    'Check the UV target and map slot. Composite color in the correct space. Inspect padding and seams before committing a bake.',
    ['paintLayer.status', 'bake.listModes'],
    'Test a small contrasting stroke first. Inspect the isolated layer and composite. Treat normal and AO as data. Check a low-resolution bake on a neutral material under a moving key before increasing resolution.'),

  card('shader-graph', 'shader-graph', 'Shader', '🔗', 'Shader Graph & TSL',
    'nodes tsl', /\b(shader(s| graph)?|node graph|tsl|noi node|do thi vat lieu|nut vat lieu|nut shader|so do nut)\b/,
    'Check node types and socket compatibility. Preserve the original material and validate the compiled graph on the active renderer.',
    ['shader.listNodeTypes', 'shader.inspect', 'shader.compile'],
    'Begin with a constant output. Change one connection at a time. Inspect scalar ranges and texture color spaces. Compare with the baseline under identical lighting and check graph persistence after reload.'),

  card('timeline-nla', 'timeline-nla', 'Time', '🎞️', 'Timeline, F-Curves, NLA & Drivers',
    'anim animation nla timeline', timingIntent,
    'Check target, frame rate and range before editing. Sample endpoints and in-between poses. Restore the playhead.',
    ['timeline.status', 'timeline.getCurve', 'timeline.listNla'],
    'Identify the channel owner first. If the host cannot inspect it, ask for the missing track data before writing. NLA runs before object and bone keys, attached clips, turntable and drivers. Seek the same frame twice to catch conflicting writers. Protect sibling channels, shared actions and contact frames. Verify cuts and loop seams at playback speed. Video export includes both ends at step 1.'),

  card('runtime-budget', 'runtime-budget-agent', 'Budget', '📊', 'Scene Budget, Diagnostics & LOD',
    'diag lod', /\b(budget|draw calls?|vram|fps|lag|poly count|memory|giam da giac|thong ke|triangles?|lod|diagnostics?|collection[s]?|canh rung|hang cay|forest|performance|optimi[sz]e|ngan sach|toi uu|chan doan|hieu nang|sua luoi)\b/,
    'Measure the requested tier before repair. Compare rendered triangles, draw calls and texture memory after the change.',
    ['diag.intel', 'diag.spatial', 'diag.framing', 'diag.budget', 'diag.mesh', 'collection.tree'],
    'Use diag.intel/spatial/framing for world bounds, support, z-fight and camera checks. Separate geometry cost from material switches. Check UVs, seams and CAD metadata before repair. Report any remaining overages.'),

  card('budget-export', 'multizoom-qa-delivery', 'Export', '📦', 'Cloud, Embed & Multi-Format Export',
    'glb qa cloud embed delivery budget/glb', /\b(export|(?<=export )step|(?<=xuat )step|json|download|tai xuong|obj|ply|glb|gltf|usdz|3mf|wbs|fbx|stl|bvh|cloud|embed|iframe|upload|share|xuat|chia se|tai len|luu du an|dong goi|kiem tra da goc)\b/,
    'Check scope and format. Default to private. Require confirmation and a matching revision for overwrite. Reconcile outcomeUnknown before retry.',
    ['export.formats', 'cloud.status', 'embed.validateUrl'],
    'Use the exporter registry. Reopen the artifact and compare scale, materials and animation. A private owner URL grants no public access. Never publish without explicit approval. Compare full view, medium shot, detail, reverse and contact shadows.'),

  card('studio-guide', 'orchestrator', 'Guide', '📚', 'Step-by-Step Studio Walkthrough',
    'tutor-coach tutor coach', /\b(tutorial|guide me|how to|lam the nao|cach dung|walkthrough|teach me|step by step|huong dan|tung buoc|chi cach|day toi)\b/,
    'Teach one visible operation at a time. State its expected effect and wait for feedback before continuing.',
    ['tutorial.start', 'tutorial.step'],
    'Use current panel names and check the selection. Explain how to undo the change. Keep a walkthrough read-only until the user requests an edit. If a capability is missing, explain the available alternative.'),
]);
