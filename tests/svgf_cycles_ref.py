"""
Headless Blender 4.5.16 LTS Cycles Ground-Truth Reference Renderer for GĐ5 SVGF 2.0 (S1..S4)
Strictly Headless / CLI ONLY (`blender --background --python tests/svgf_cycles_ref.py -- <out_dir>`).

Generates 256 spp Cycles + AgX ground-truth PNGs and scene ROI telemetry JSON for:
  S1: Clearcoat + Kulla-Conty (Bot_CC0.glb + clearcoat carpaint & rough gold spheres + 3-point + studio env)
  S2: Low-Roughness Continuity Sweep (7 glossy metal plates r=0.04..0.30 reflecting man_face_portrait.jpg + checker)
  S3: X_virtual Anti-Ghosting Frame 9 Static Reference (glossy reflector reflecting LeePerrySmith.glb + emissive)
  S4: Volumetric Fog God-Rays (homogeneous density=0.45, anisotropy=0.72 + glossy pillar blocker)
"""

import json
import math
import os
import sys
import time
import bpy
from mathutils import Vector

argv = sys.argv
if "--" in argv:
    args = argv[argv.index("--") + 1:]
else:
    args = []

OUT_DIR = os.path.abspath(args[0]) if len(args) > 0 else os.path.abspath("svgf_cycles_out")
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
MODELS_DIR = os.path.join(REPO_ROOT, "models")
os.makedirs(OUT_DIR, exist_ok=True)

RES_W = int(os.environ.get("SVGF_REF_W", "320"))
RES_H = int(os.environ.get("SVGF_REF_H", "180"))
CYCLES_SPP = int(os.environ.get("SVGF_CYCLES_SPP", "256"))


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = CYCLES_SPP
    sc.cycles.use_adaptive_sampling = True
    sc.cycles.adaptive_threshold = 0.01
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 6
    sc.cycles.diffuse_bounces = 3
    sc.cycles.glossy_bounces = 4
    sc.cycles.transmission_bounces = 4
    sc.cycles.volume_bounces = 1
    sc.render.resolution_x = RES_W
    sc.render.resolution_y = RES_H
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    try:
        sc.view_settings.view_transform = "AgX"
        sc.view_settings.look = "AgX - Base Contrast"
    except Exception:
        sc.view_settings.view_transform = "Standard"
    sc.view_settings.exposure = 0.0

    world = bpy.data.worlds.new("World")
    sc.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (0.04, 0.045, 0.055, 1.0)
    bg.inputs["Strength"].default_value = 1.0
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    return sc


def add_camera(sc, loc, target, lens_deg=45.0):
    cam_data = bpy.data.cameras.new("Cam")
    cam_data.lens_unit = "FOV"
    cam_data.angle = math.radians(lens_deg)
    cam_obj = bpy.data.objects.new("Cam", cam_data)
    sc.collection.objects.link(cam_obj)
    cam_obj.location = Vector(loc)
    direction = Vector(target) - Vector(loc)
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    sc.camera = cam_obj
    return cam_obj


def add_sun(sc, name, loc, target, energy=3.0, color=(1, 1, 1), angle_deg=1.5):
    ldata = bpy.data.lights.new(name, type="SUN")
    ldata.energy = energy
    ldata.color = color
    ldata.angle = math.radians(angle_deg)
    lobj = bpy.data.objects.new(name, ldata)
    sc.collection.objects.link(lobj)
    lobj.location = Vector(loc)
    lobj.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return lobj


def add_area_light(sc, name, loc, target, energy=120.0, size=2.5, color=(1, 1, 1)):
    ldata = bpy.data.lights.new(name, type="AREA")
    ldata.energy = energy
    ldata.size = size
    ldata.color = color
    lobj = bpy.data.objects.new(name, ldata)
    sc.collection.objects.link(lobj)
    lobj.location = Vector(loc)
    lobj.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return lobj


def set_principled(mat, *, base=(0.8, 0.8, 0.8), metallic=0.0, roughness=0.5,
                   coat=0.0, coat_rough=0.05, emission=None, emission_strength=0.0):
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        nt.nodes.clear()
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    bsdf.inputs["Base Color"].default_value = (*base, 1.0)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat
        bsdf.inputs["Coat Roughness"].default_value = coat_rough
    if emission is not None and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = (*emission, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def make_mesh_sphere(sc, name, loc, radius, mat):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=radius, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    bpy.ops.object.shade_smooth()
    obj.data.materials.append(mat)
    return obj


def make_mesh_plane(sc, name, loc, rot_deg, size_xy, mat):
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = (size_xy[0], size_xy[1], 1.0)
    obj.rotation_euler = tuple(math.radians(a) for a in rot_deg)
    obj.data.materials.append(mat)
    return obj


def make_mesh_box(sc, name, loc, scale_xyz, mat):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = scale_xyz
    obj.data.materials.append(mat)
    return obj


def import_glb_centered(glb_path, loc=(0, 0, 0), target_height=1.5):
    if not os.path.exists(glb_path):
        return []
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=glb_path)
    added = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in added if o.type == "MESH"]
    if not meshes:
        return added
    bpy.context.view_layer.update()
    min_v = Vector((1e9, 1e9, 1e9))
    max_v = Vector((-1e9, -1e9, -1e9))
    for m in meshes:
        for c in m.bound_box:
            wc = m.matrix_world @ Vector(c)
            min_v.x = min(min_v.x, wc.x); min_v.y = min(min_v.y, wc.y); min_v.z = min(min_v.z, wc.z)
            max_v.x = max(max_v.x, wc.x); max_v.y = max(max_v.y, wc.y); max_v.z = max(max_v.z, wc.z)
    h = max(max_v.z - min_v.z, 1e-4)
    s = target_height / h
    cx = 0.5 * (min_v.x + max_v.x)
    cy = 0.5 * (min_v.y + max_v.y)
    roots = [o for o in added if o.parent is None]
    for r in roots:
        r.scale = (r.scale.x * s, r.scale.y * s, r.scale.z * s)
        r.location = (loc[0] - cx * s, loc[1] - cy * s, loc[2] - min_v.z * s)
    return added


def render_to(sc, filename):
    out_path = os.path.join(OUT_DIR, filename)
    sc.render.filepath = out_path
    t0 = time.time()
    bpy.ops.render.render(write_still=True)
    dt = time.time() - t0
    print(f"[cycles-ref] rendered {filename} ({RES_W}x{RES_H} @ {CYCLES_SPP}spp) in {dt:.2f}s")
    return {"path": out_path, "seconds": round(dt, 3), "samples": CYCLES_SPP}


def build_s1_clearcoat():
    sc = reset_scene()
    # Floor
    m_floor = set_principled(bpy.data.materials.new("Floor"), base=(0.25, 0.27, 0.30), roughness=0.75)
    make_mesh_plane(sc, "Floor", (0, 0, 0), (0, 0, 0), (16, 16), m_floor)

    # 3 Hero PBR spheres: (left) rough gold Kulla-Conty, (center) deep maroon clearcoat carpaint, (right) dark coated metal
    m_gold = set_principled(bpy.data.materials.new("RoughGold"), base=(0.92, 0.68, 0.25), metallic=1.0, roughness=0.82)
    m_coat = set_principled(bpy.data.materials.new("ClearcoatMaroon"), base=(0.28, 0.025, 0.035), metallic=0.0, roughness=0.35, coat=1.0, coat_rough=0.05)
    m_dark_metal = set_principled(bpy.data.materials.new("CoatedBlueMetal"), base=(0.08, 0.14, 0.26), metallic=0.85, roughness=0.25, coat=1.0, coat_rough=0.05)

    make_mesh_sphere(sc, "SphereGold", (-1.5, 0.0, 0.60), 0.60, m_gold)
    make_mesh_sphere(sc, "SphereCoat", (0.0, 0.0, 0.60), 0.60, m_coat)
    make_mesh_sphere(sc, "SphereDarkMetal", (1.5, 0.0, 0.60), 0.60, m_dark_metal)
    import_glb_centered(os.path.join(MODELS_DIR, "Bot_CC0.glb"), loc=(0.0, 1.35, 0.0), target_height=1.85)

    # Studio 3-point softbox lighting
    add_area_light(sc, "Key", (3.2, -3.5, 4.2), (0, 0, 0.65), energy=450.0, size=2.2, color=(1.0, 0.98, 0.95))
    add_area_light(sc, "Fill", (-3.8, -2.5, 2.8), (0, 0, 0.65), energy=190.0, size=3.0, color=(0.85, 0.92, 1.0))
    add_area_light(sc, "Rim", (0.0, 3.6, 3.2), (0, 0, 0.65), energy=280.0, size=2.4, color=(0.95, 0.98, 1.0))

    add_camera(sc, (0.0, -5.6, 1.65), (0.0, 0.2, 0.72), lens_deg=44.0)
    return render_to(sc, "S1_clearcoat_cycles.png")


def build_s2_roughness():
    sc = reset_scene()
    m_floor = set_principled(bpy.data.materials.new("Floor"), base=(0.12, 0.13, 0.15), roughness=0.8)
    make_mesh_plane(sc, "Floor", (0, 0, 0), (0, 0, 0), (16, 16), m_floor)

    # Textured portrait + high-contrast checker backdrop behind camera so all 7 plates reflect crisp edges
    m_wall = bpy.data.materials.new("PortraitWall")
    m_wall.use_nodes = True
    nt = m_wall.node_tree
    nt.nodes.clear()
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.9
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    tex_path = os.path.join(MODELS_DIR, "man_face_portrait.jpg")
    chk = nt.nodes.new("ShaderNodeTexChecker")
    chk.inputs["Scale"].default_value = 14.0
    chk.inputs["Color1"].default_value = (0.95, 0.93, 0.88, 1.0)
    chk.inputs["Color2"].default_value = (0.06, 0.08, 0.14, 1.0)
    if os.path.exists(tex_path):
        img = bpy.data.images.load(tex_path)
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = img
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.inputs["Factor"].default_value = 0.35
        nt.links.new(tex.outputs["Color"], mix.inputs["A"])
        nt.links.new(chk.outputs["Color"], mix.inputs["B"])
        nt.links.new(mix.outputs["Result"], bsdf.inputs["Base Color"])
        if "Emission Color" in bsdf.inputs:
            nt.links.new(mix.outputs["Result"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = 2.0
    else:
        nt.links.new(chk.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    make_mesh_plane(sc, "ReflectTarget", (0.0, -5.2, 1.8), (90, 0, 0), (9.5, 4.0), m_wall)

    # 7 plates sweeping roughness [0.04, 0.05, 0.06, 0.07, 0.09, 0.15, 0.30] — all 7 fully inside frame
    roughs = [0.04, 0.05, 0.06, 0.07, 0.09, 0.15, 0.30]
    for i, r in enumerate(roughs):
        x = (i - 3) * 0.72
        m = set_principled(bpy.data.materials.new(f"Plate_{i}"), base=(0.86, 0.88, 0.92), metallic=0.92, roughness=r)
        make_mesh_box(sc, f"Plate_{i}", (x, 0.5, 0.8), (0.62, 0.10, 1.5), m)

    add_area_light(sc, "TopStrip", (0, -1.5, 4.0), (0, 0.5, 0.8), energy=360.0, size=3.5)
    add_camera(sc, (0.0, -4.4, 1.2), (0.0, 0.5, 0.8), lens_deg=54.0)
    return render_to(sc, "S2_roughness_cycles.png")


def build_s3_xvirtual():
    sc = reset_scene()
    m_floor = set_principled(bpy.data.materials.new("Floor"), base=(0.18, 0.19, 0.22), roughness=0.75)
    make_mesh_plane(sc, "Floor", (0, 0, 0), (0, 0, 0), (14, 14), m_floor)

    # Glossy reflector plane facing camera + angled toward LeePerrySmith & emissive beacon
    m_ref = set_principled(bpy.data.materials.new("MirrorPlate"), base=(0.90, 0.92, 0.95), metallic=0.95, roughness=0.05)
    make_mesh_box(sc, "Reflector", (0.0, 1.2, 1.1), (3.4, 0.12, 2.0), m_ref)

    # Emissive Clean beacon strip in foreground-left (6x6 checker matching Three.js BoxGeometry UV)
    m_emit = bpy.data.materials.new("CleanEmissive")
    m_emit.use_nodes = True
    nt = m_emit.node_tree
    nt.nodes.clear()
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (0.0, 0.0, 0.0, 1.0)
    bsdf.inputs["Roughness"].default_value = 1.0
    if "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = 8.0
    tc = nt.nodes.new("ShaderNodeTexCoord")
    chk = nt.nodes.new("ShaderNodeTexChecker")
    chk.inputs["Scale"].default_value = 6.0
    chk.inputs["Color1"].default_value = (1.0, 0.55, 0.15, 1.0)
    chk.inputs["Color2"].default_value = (0.15, 0.0825, 0.0225, 1.0)
    nt.links.new(tc.outputs["UV"], chk.inputs["Vector"])
    if "Emission Color" in bsdf.inputs:
        nt.links.new(chk.outputs["Color"], bsdf.inputs["Emission Color"])
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    beacon_obj = make_mesh_box(sc, "EmissiveBeacon", (-1.35, 0.5, 0.9), (0.35, 0.35, 1.2), m_emit)
    uv_layer = beacon_obj.data.uv_layers.active.data
    quad_uvs = ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))
    for poly in beacon_obj.data.polygons:
        for li_idx, loop_idx in enumerate(poly.loop_indices):
            uv_layer[loop_idx].uv = quad_uvs[li_idx % 4]

    # LeePerrySmith mesh in front of reflector so it appears both directly and in reflection
    import_glb_centered(os.path.join(MODELS_DIR, "LeePerrySmith.glb"), loc=(0.55, -0.35, 0.05), target_height=1.5)

    add_area_light(sc, "Key", (2.5, -2.8, 3.6), (0.3, 0, 0.9), energy=280.0, size=2.0)
    add_camera(sc, (-0.35, -3.4, 1.2), (0.0, 0.4, 1.0), lens_deg=45.0)
    return render_to(sc, "S3_xvirtual_cycles.png")


def build_s4_volume():
    sc = reset_scene()
    sc.world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.015, 0.02, 0.035, 1.0)
    sc.world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.6

    m_floor = set_principled(bpy.data.materials.new("Floor"), base=(0.28, 0.30, 0.32), roughness=0.8)
    make_mesh_plane(sc, "Floor", (0, 0, 0), (0, 0, 0), (18, 18), m_floor)

    # Glossy dark pillar blocker with clear top & side silhouette against fog sky
    m_pillar = set_principled(bpy.data.materials.new("Pillar"), base=(0.15, 0.17, 0.22), metallic=0.85, roughness=0.14)
    make_mesh_box(sc, "Pillar", (-0.55, 0.8, 0.95), (0.65, 0.65, 1.9), m_pillar)

    # Homogeneous Volume Scatter box covering the scene (density=0.45, anisotropy=0.72)
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 2.5))
    vol_box = bpy.context.active_object
    vol_box.name = "FogDomain"
    vol_box.scale = (16.0, 16.0, 6.0)
    m_vol = bpy.data.materials.new("FogVolume")
    m_vol.use_nodes = True
    nt = m_vol.node_tree
    nt.nodes.clear()
    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Color"].default_value = (0.85, 0.90, 0.96, 1.0)
    pv.inputs["Density"].default_value = 0.45
    pv.inputs["Anisotropy"].default_value = 0.72
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    vol_box.data.materials.append(m_vol)

    # Strong directional sun shining across the right side of the pillar for bright god-ray shaft vs dark pillar shadow
    add_sun(sc, "GodRaySun", (2.5, 4.5, 2.8), (-0.4, -1.0, 0.5), energy=14.0, color=(1.0, 0.93, 0.80), angle_deg=1.0)
    add_camera(sc, (0.0, -5.8, 1.4), (0.0, 0.5, 1.0), lens_deg=45.0)
    return render_to(sc, "S4_volumetric_cycles.png")


results = {
    "blender_version": bpy.app.version_string,
    "resolution": [RES_W, RES_H],
    "samples": CYCLES_SPP,
    "scenarios": {
        "S1": build_s1_clearcoat(),
        "S2": build_s2_roughness(),
        "S3": build_s3_xvirtual(),
        "S4": build_s4_volume(),
    },
}
manifest_path = os.path.join(OUT_DIR, "cycles_ref_manifest.json")
with open(manifest_path, "w") as f:
    json.dump(results, f, indent=2)
print("[cycles-ref] wrote", manifest_path)
