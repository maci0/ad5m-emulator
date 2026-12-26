# Builds the printer model and bakes its ambient occlusion.
#
#   blender -b --factory-startup --python web/src/scene/model/build_printer.py -- OUT_DIR [--no-bake]
#
# Writes OUT_DIR/printer-raw.glb and OUT_DIR/ao-*.png. scripts in package.json
# compress them into web/src/scene/model/. Everything is generated here; no
# vendor geometry is imported. Dimensions come from dims.json.
#
# SPDX-License-Identifier: GPL-2.0-or-later

import json
import math
import os
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else ["."]
OUT = os.path.abspath(ARGS[0])
BAKE = "--no-bake" not in ARGS
REUSE = "--reuse-ao" in ARGS
D = json.load(open(os.path.join(HERE, "dims.json")))

bpy.ops.wm.read_factory_settings(use_empty=True)
SCENE = bpy.context.scene
COL = SCENE.collection
KY = D["klipperY0"]
NZ = D["nozzleZ"]
S = D["shell"]

# Base colours only matter for previews; the page assigns its own materials
# by these names.
MATS = {
    "shell": (0.035, 0.037, 0.042), "liner": (0.028, 0.029, 0.032),
    "frame": (0.05, 0.052, 0.056), "rod": (0.75, 0.76, 0.78),
    "screw": (0.6, 0.6, 0.62), "fastener": (0.08, 0.08, 0.085),
    "alu": (0.62, 0.63, 0.65), "strip": (0.75, 0.76, 0.78),
    "pei": (0.03, 0.03, 0.032), "heater": (0.12, 0.075, 0.07),
    "bedrim": (0.36, 0.37, 0.39), "toolgrey": (0.42, 0.44, 0.47),
    "toolgrey2": (0.33, 0.35, 0.38), "black": (0.02, 0.02, 0.022),
    "joint": (0.02, 0.02, 0.022),
    "sock": (0.016, 0.016, 0.017), "clip": (0.62, 0.03, 0.07),
    "brass": (0.72, 0.5, 0.2), "copper": (0.75, 0.33, 0.18),
    "nozzle": (0.6, 0.56, 0.5), "glass": (0.1, 0.09, 0.08),
    "lidglass": (0.3, 0.3, 0.3), "led": (1, 1, 1),
    "pcbblack": (0.015, 0.016, 0.018), "pcbgreen": (0.02, 0.16, 0.06),
    "chip": (0.02, 0.02, 0.022), "chiptop": (0.03, 0.03, 0.032),
    "sink": (0.7, 0.7, 0.72), "white": (0.78, 0.78, 0.76),
    "yellow": (0.85, 0.6, 0.03), "blue": (0.03, 0.12, 0.55),
    "red": (0.6, 0.03, 0.03), "psu": (0.55, 0.56, 0.57),
    "rubber": (0.02, 0.02, 0.02), "screenglass": (0.008, 0.008, 0.01),
    "lcd": (0.1, 0.1, 0.1), "label": (0.85, 0.85, 0.83),
    "motor": (0.025, 0.025, 0.027), "tape": (0.75, 0.55, 0.05),
    "filament": (0.8, 0.75, 0.1), "filter": (0.7, 0.7, 0.66),
    "foam": (0.05, 0.05, 0.05),
    "wire": (0.03, 0.03, 0.03), "chain": (0.035, 0.034, 0.032),
}
for name, rgb in MATS.items():
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*rgb, 1)
    bsdf.inputs["Roughness"].default_value = 0.5


# ---------------------------------------------------------------- helpers

def node(name, parent=None, loc=(0, 0, 0)):
    o = bpy.data.objects.new(name, None)
    COL.objects.link(o)
    o.location = loc
    o.parent = parent
    o["n"] = 1  # tells the loader this is a named part, not a mesh split
    return o


def from_bm(bm, name, mat, parent=None, loc=(0, 0, 0)):
    me = bpy.data.meshes.new(name)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new(name, me)
    COL.objects.link(o)
    me.materials.append(bpy.data.materials[mat])
    o.location = loc
    o.parent = parent
    return o


def bevel_bm(bm, w, seg=2, angle=30, edges=None):
    if w <= 0:
        return
    lim = math.radians(angle)
    es = edges or [e for e in bm.edges if e.is_manifold and e.calc_face_angle(0) > lim]
    bmesh.ops.bevel(bm, geom=es, offset=w, segments=seg, profile=0.5,
                    affect="EDGES", clamp_overlap=True)


def box(name, c, s, mat, bev=0.4, seg=2, parent=None):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1)
    bmesh.ops.scale(bm, vec=s, verts=bm.verts)
    bevel_bm(bm, min(bev, min(s) * 0.45), seg)
    return from_bm(bm, name, mat, parent, c)


AX = {"Z": Matrix.Identity(3), "X": Matrix.Rotation(math.pi / 2, 3, "Y"),
      "Y": Matrix.Rotation(-math.pi / 2, 3, "X")}


def cyl(name, c, r, h, mat, axis="Z", n=32, bev=0.0, r2=None, parent=None, seg=1):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=n, radius1=r,
                          radius2=r if r2 is None else r2, depth=h)
    if bev:
        bevel_bm(bm, bev, seg, 50)
    bmesh.ops.rotate(bm, matrix=AX[axis], verts=bm.verts)
    return from_bm(bm, name, mat, parent, c)


def rrect(w, h, r, n=6, cx=0.0, cy=0.0):
    r = min(r, w / 2 - 1e-3, h / 2 - 1e-3)
    pts = []
    for qx, qy, a0 in ((1, 1, 0), (-1, 1, 90), (-1, -1, 180), (1, -1, 270)):
        ox, oy = cx + qx * (w / 2 - r), cy + qy * (h / 2 - r)
        for i in range(n + 1):
            a = math.radians(a0 + 90 * i / n)
            pts.append((ox + r * math.cos(a), oy + r * math.sin(a)))
    return pts


def round_poly(pts, radii, n=5):
    """Fillet each corner of a closed polygon."""
    out = []
    m = len(pts)
    for i in range(m):
        p, a, b = Vector(pts[i]), Vector(pts[i - 1]), Vector(pts[(i + 1) % m])
        r = radii[i] if isinstance(radii, (list, tuple)) else radii
        da, db = (a - p), (b - p)
        half = da.angle(db) / 2
        t = min(r / math.tan(half), da.length * 0.49, db.length * 0.49) if r else 0
        if t < 1e-4:
            out.append(tuple(p))
            continue
        rr = t * math.tan(half)
        ctr = p + (da.normalized() + db.normalized()).normalized() * (rr / math.sin(half))
        s, e = p + da.normalized() * t - ctr, p + db.normalized() * t - ctr
        ang = s.angle_signed(e)
        for k in range(n + 1):
            c, sn = math.cos(-ang * k / n), math.sin(-ang * k / n)
            out.append((ctr.x + s.x * c - s.y * sn, ctr.y + s.x * sn + s.y * c))
    return out


def prism(name, pts, h, mat, plane="XY", at=0.0, bev=0.0, seg=2, angle=40,
          loc=(0, 0, 0), parent=None):
    """Extrude a polygon by h along the plane normal, starting at `at`."""
    bm = bmesh.new()
    put = {"XY": lambda u, v, w: (u, v, w), "XZ": lambda u, v, w: (u, w, v),
           "YZ": lambda u, v, w: (w, u, v)}[plane]
    lo = [bm.verts.new(put(u, v, at)) for u, v in pts]
    hi = [bm.verts.new(put(u, v, at + h)) for u, v in pts]
    n = len(pts)
    bm.faces.new(lo)
    bm.faces.new(hi[::-1])
    for i in range(n):
        bm.faces.new((lo[i], hi[i], hi[(i + 1) % n], lo[(i + 1) % n]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    if bev:
        bevel_bm(bm, bev, seg, angle)
    return from_bm(bm, name, mat, parent, loc)


def loft(name, rings, mat, parent=None):
    """Skin over closed outlines (points, z) of equal length, from bottom to top."""
    bm = bmesh.new()
    rows = [[bm.verts.new((u, v, z)) for u, v in pts] for pts, z in rings]
    n = len(rows[0])
    for lo, hi in zip(rows, rows[1:]):
        for i in range(n):
            bm.faces.new((lo[i], lo[(i + 1) % n], hi[(i + 1) % n], hi[i]))
    bm.faces.new(rows[0][::-1])
    bm.faces.new(rows[-1])
    return from_bm(bm, name, mat, parent)


def lathe(name, prof, mat, n=32, loc=(0, 0, 0), axis="Z", parent=None):
    """Revolve (r, z) points around the axis."""
    bm = bmesh.new()
    rings = []
    for r, z in prof:
        if r < 1e-5:
            rings.append([bm.verts.new((0, 0, z))])
        else:
            rings.append([bm.verts.new((r * math.cos(2 * math.pi * i / n),
                                        r * math.sin(2 * math.pi * i / n), z))
                          for i in range(n)])
    for a, b in zip(rings, rings[1:]):
        for i in range(n):
            j = (i + 1) % n
            q = [a[i % len(a)], a[j % len(a)], b[j % len(b)], b[i % len(b)]]
            q = list(dict.fromkeys(q))
            if len(q) > 2:
                bm.faces.new(q)
    # A profile that ends where it starts gives a closed solid.
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-4)
    bmesh.ops.rotate(bm, matrix=AX[axis], verts=bm.verts)
    return from_bm(bm, name, mat, parent, loc)


def tube(name, pts, r, mat, n=8, parent=None):
    """Sweep a circle along a polyline smoothed with Catmull-Rom."""
    P = [Vector(p) for p in pts]
    path = []
    for i in range(len(P) - 1):
        a, b, c, d = P[max(i - 1, 0)], P[i], P[i + 1], P[min(i + 2, len(P) - 1)]
        for k in range(8):
            t = k / 8
            path.append(0.5 * ((2 * b) + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t
                               + (3 * b - a - 3 * c + d) * t ** 3))
    path.append(P[-1])
    bm = bmesh.new()
    rings, up = [], Vector((0.13, 0.31, 0.94)).normalized()
    for i, p in enumerate(path):
        t = (path[min(i + 1, len(path) - 1)] - path[max(i - 1, 0)]).normalized()
        u = t.cross(up).normalized()
        up = u.cross(t)
        rings.append([bm.verts.new(p + r * (math.cos(2 * math.pi * k / n) * u
                                            + math.sin(2 * math.pi * k / n) * up))
                      for k in range(n)])
    for a, b in zip(rings, rings[1:]):
        for k in range(n):
            bm.faces.new((a[k], a[(k + 1) % n], b[(k + 1) % n], b[k]))
    bm.faces.new(rings[0])
    bm.faces.new(rings[-1][::-1])
    return from_bm(bm, name, mat, parent)


def bake_down(o):
    """Apply modifiers and the object transform's location stays."""
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(o.evaluated_get(dg))
    o.modifiers.clear()
    old = o.data
    o.data = me
    bpy.data.meshes.remove(old)
    return o


def kill(o):
    me = o.data
    bpy.data.objects.remove(o)
    if me and me.users == 0:
        bpy.data.meshes.remove(me)


def merge(objs, name=None):
    """Join meshes into the first one, keeping its parent and origin."""
    base = objs[0]
    if len(objs) == 1:
        if name:
            base.name = name
        return base
    bpy.context.view_layer.update()
    inv = base.matrix_world.inverted()
    bm = bmesh.new()
    mats = []
    for o in objs:
        tmp = o.data.copy()
        tmp.transform(inv @ o.matrix_world)
        remap = []
        for m in o.data.materials:
            if m not in mats:
                mats.append(m)
            remap.append(mats.index(m))
        n0 = len(bm.faces)
        bm.from_mesh(tmp)
        bm.faces.ensure_lookup_table()
        for f in bm.faces[n0:]:
            f.material_index = remap[f.material_index] if remap else 0
        bpy.data.meshes.remove(tmp)
    # Slots first: writing the mesh clamps face indices to the slots it has.
    base.data.materials.clear()
    for m in mats:
        base.data.materials.append(m)
    bm.to_mesh(base.data)
    bm.free()
    for o in objs[1:]:
        kill(o)
    if name:
        base.name = name
    return base


def boolean(o, cutters, op="DIFFERENCE", keep=False):
    c = merge(cutters) if len(cutters) > 1 else cutters[0]
    if o.parent and not c.parent:
        # Cutters are written in the target's own frame.
        c.parent = o.parent
        print("CUT in parent frame:", o.name)
    bpy.context.view_layer.update()
    mod = o.modifiers.new("b", "BOOLEAN")
    mod.operation = op
    mod.solver = "MANIFOLD"
    mod.object = c
    bake_down(o)
    if not keep:
        kill(c)
    return o


def mirrored(o, axis):
    """Mirror the mesh along one of its own axes and keep the normals outward."""
    m = Matrix.Identity(4)
    m[axis][axis] = -1
    o.data.transform(m)
    o.data.flip_normals()
    return o


def soften(o, w=0.5, seg=2, angle=35):
    mod = o.modifiers.new("v", "BEVEL")
    mod.width = w
    mod.segments = seg
    mod.limit_method = "ANGLE"
    mod.angle_limit = math.radians(angle)
    mod.use_clamp_overlap = True
    return bake_down(o)


def dup(o, name, parent=None):
    c = o.copy()
    c.data = o.data.copy()
    c.name = name
    COL.objects.link(c)
    c.parent = parent if parent else o.parent
    return c


def screw_head(c, r=2.7, axis="Z", mat="fastener", parent=None):
    """Button head with a hex socket, facing +axis."""
    o = lathe("screw", [(0, 0.2), (r * 0.42, 0.2), (r * 0.46, 1.5), (r * 0.8, 1.35),
                        (r, 0.7), (r, 0)], mat, 14, c, axis, parent)
    return o


ROOT = node("printer")

# ---------------------------------------------------------------- enclosure

W = S["x"]
F, R, B, T = S["front"], S["rear"], S["bottom"], S["top"]
STRIP = S["stripZ"]
TILT = S["tilt"]
COVER_Z, SKIRT_Z = 410, 34


def shell_solid(name, inset, mat, ledge=True):
    """The enclosure as one solid. The header starts on a ledge above the door;
    the pillars beside it lean back without one."""
    i = inset
    top_y = F + 4 + (T - STRIP) * math.tan(TILT)
    lean = (F + 4 + i, STRIP + 0.01) if ledge else (F + 4 + i + (COVER_Z - STRIP) * math.tan(TILT), COVER_Z)
    pts = [(F + i, B + i), (F + i, STRIP), lean,
           (top_y + i, T - i), (R - i, T - i), (R - i, B + i)]
    pts = round_poly(pts, [10 - i * 0.5, 0, 0, 24 - i, 26 - i, 10 - i * 0.5], 7)
    o = prism(name, pts, 2 * (W - i), mat, "YZ", -(W - i))
    bm = bmesh.new()
    bm.from_mesh(o.data)
    side = [e for e in bm.edges if abs(abs(e.verts[0].co.x) - (W - i)) < 1e-3
            and abs(e.verts[0].co.x - e.verts[1].co.x) < 1e-3]
    bmesh.ops.bevel(bm, geom=side, offset=20 - i, segments=8, profile=0.5,
                    affect="EDGES", clamp_overlap=False)
    bm.to_mesh(o.data)
    bm.free()
    return o


FP, RP = 172, 160


def cut_openings(o, mat):
    """Door bay and lid recess. The bay is square at the top and ends behind the
    trim, so that no part of the shell stands in front of it."""
    w, top = FP + 0.9, STRIP + 1.5
    boolean(o, [prism("c", round_poly([(-w, 22), (w, 22), (w, top), (-w, top)], [9, 9, 0, 0], 6), 60, mat,
                      "XZ", F - 40)])
    # Measured in two photographs, as is the opening below it.
    boolean(o, [prism("c", rrect(318, 289, 5, 4, 0, -17.5), 60, mat, "XY", T - 40)])


outer = shell_solid("outer", 0, "shell")
pillars = shell_solid("pillars", 0, "shell", ledge=False)
for o in (outer, pillars):
    boolean(o, [shell_solid("inner", 3, "liner", ledge=o == outer)])
    cut_openings(o, "liner")


def dull_joint(o):
    """Matte faces on the ledges below the horizontal joints. The rear light
    casts no shadow, and the ledges are narrower than a texel of the baked map."""
    o.data.materials.append(bpy.data.materials["joint"])
    slot = len(o.data.materials) - 1
    for f in o.data.polygons:
        if f.normal.z > 0.3 and any(-1.2 < f.center.z - z < 0 for z in (COVER_Z, SKIRT_Z)):
            f.material_index = slot


def piece(name, lo, hi, outline=None):
    """Part of the shell between two heights, inside a box or a plan outline."""
    o = dup(pillars if outline else outer, name, ROOT)
    if outline:
        k = prism("k", outline, hi[2] - lo[2], "shell", "XY", lo[2])
    else:
        k = box("k", [(a + b) / 2 for a, b in zip(lo, hi)], [b - a for a, b in zip(lo, hi)], "shell", 0)
    boolean(o, [k], "INTERSECT")
    soften(o, 0.45, 2, 40)
    dull_joint(o)
    o["n"] = 1
    return o


# Half a joint. Wider ones and deeper lips let the room show at the outline.
G = 0.15


def wing(sx_, g):
    """Plan outline of a side panel: seams on the front and the rear face."""
    return [(sx_ * x, y) for x, y in ((300, -300), (FP + g, -300), (FP + g, 0), (RP + g, 0), (RP + g, 300), (300, 300))]


z0, z1 = SKIRT_Z + G, COVER_Z - G
shell_parts = [
    piece("cover_top", (-300, -300, COVER_Z + G), (300, 300, 500)),
    piece("panel_left", (0, 0, z0), (0, 0, z1), wing(-1, G)),
    piece("panel_right", (0, 0, z0), (0, 0, z1), wing(1, G)),
    piece("panel_rear", (-RP + G, 0, z0), (RP - G, 300, z1)),
    piece("panel_front", (-FP + G, -300, z0), (FP - G, -100, z1)),
    piece("base_skirt", (-300, -300, 0), (300, 300, SKIRT_Z - G)),
]

# Lips behind the joints, as on the moulded parts: no light passes a seam.
lip = shell_solid("lip", 0.5, "black")
boolean(lip, [shell_solid("li", 3.25, "black")])
cut_openings(lip, "black")


def add_lip(target, lo, hi):
    c = [(a + b) / 2 for a, b in zip(lo, hi)]
    o = dup(lip, "lip", ROOT)
    boolean(o, [box("k", c, [b - a for a, b in zip(lo, hi)], "black", 0)], "INTERSECT")
    merge([target, o], target.name)


kill(outer)
kill(pillars)
COVER, PLEFT, PRIGHT, PREAR, PFRONT, SKIRT = shell_parts
add_lip(COVER, (-300, -300, COVER_Z - 6), (300, 300, COVER_Z + 6))
add_lip(SKIRT, (-300, -300, SKIRT_Z - 6), (300, 300, SKIRT_Z + 6))
for sx_ in (-1, 1):
    add_lip(PFRONT, (sx_ * FP - 6, -300, SKIRT_Z + 6), (sx_ * FP + 6, -150, COVER_Z - 6))
    add_lip(PREAR, (sx_ * RP - 6, 0, SKIRT_Z + 6), (sx_ * RP + 6, 300, COVER_Z - 6))
kill(lip)

# Rear panel, from the maker's shop photograph of the rear, its video about the
# main board and a review photograph; x is the world axis. The upper round
# grille lies before the fan of the power supply.
cut = []
hoods = []
for cx_ in (36,):
    for row in range(10):
        z = 162 + row * 12.3
        cut.append(box("c", (cx_, R, z), (43.5, 12, 4.2), "liner", 2, 2))
        # Pressed louvre: a sheet that leans out over the slot, open below.
        sheet = [(R - 0.2, z + 3.4), (R + 3.4, z - 0.8), (R + 3.4, z - 2.4), (R + 2.5, z - 2.4), (R + 2.5, z - 1.2), (R - 0.2, z + 1.9)]
        hoods.append(prism("hood", sheet, 43.6, "shell", "YZ", cx_ - 21.8))
        side = [(R - 0.2, z + 3.4), (R + 3.4, z - 0.8), (R + 3.4, z - 2.4), (R - 0.2, z - 2.4)]
        hoods += [prism("hood", side, 1, "shell", "YZ", cx_ + e) for e in (-21.8, 20.8)]
for gx, gz, rings in ((125, 63, 5), (-73, 226, 6)):
    for ring in range(rings):
        k = max(1, ring * 7)
        for i in range(k):
            a = 2 * math.pi * i / k
            cut.append(cyl("c", (gx + ring * 5 * math.cos(a), R, gz + ring * 5 * math.sin(a)), 1.7, 12, "liner", "Y", 8))
for sx, sz in ((119, 355), (-124, 336)):
    cut.append(prism("c", rrect(43, 16, 7.8, 5, sx, sz), 14, "liner", "XZ", R - 7))
for i in range(7):
    for j in range(5):
        cut.append(box("c", (86.5 + (i - 3) * 6.4, R, 241 + (j - 2) * 5.8), (4.4, 12, 3.8), "liner", 0.8, 1))
for sx in (151, 105):
    cut.append(cyl("c", (sx, R, 265), 2.6, 12, "liner", "Y", 16))
boolean(PREAR, cut)
# Shallow moulded bezel framing the 7x5 upper exhaust vent (matching rear photo).
vent_rim = prism("vent_rim", rrect(48, 32, 3, 4, 86.5, 241), 3.4, "shell", "XZ", R - 2.6)
boolean(vent_rim, [prism("c", rrect(44.6, 28.6, 2, 4, 86.5, 241), 10, "liner", "XZ", R - 6)])
rear = [PREAR, vent_rim] + hoods
for sx, sz in ((119, 355), (-124, 336)):
    for k in (-10, 10):
        rear.append(screw_head((sx + k, R - 5, sz), 3.1, "Y", "alu"))
for sx, sz in ((0, 401), (-151, 316), (151, 316), (-151, 190), (151, 190), (-151, 44), (151, 44)):
    rear.append(screw_head((sx, R, sz), 2.7, "Y"))
rear.append(box("lbl", (-102, R + 0.05, 62), (74, 0.3, 53), "label", 0.1, 1))
merge(rear, "panel_rear")
for sx_, pn in ((-1, PLEFT), (1, PRIGHT)):
    merge([pn] + [screw_head((sx_ * 166, R, sz), 2.7, "Y") for sz in (316, 190, 63)], pn.name)

# Ethernet, caution label, switch and mains inlet in the skirt.
inl = [prism("inlet", rrect(116, 23, 5, 5, -10, 21.5), 2, "black", "XZ", R - 1.4, 0.4, 2, 40, parent=SKIRT),
       box("i", (-50, R - 2, 20.5), (32, 7, 21), "black", 1.5, 3),
       box("i", (-50, R + 1.4, 20.5), (28, 1.2, 20), "rubber", 0.5, 1),
       box("i", (-50, R + 1.8, 20.5), (22, 1.4, 14), "chip", 2, 2),
       box("i", (-14, R - 1, 20.5), (15, 5, 21), "black", 1, 2),
       box("i", (-14, R + 1.6, 20.5), (11, 2.4, 16), "black", 1, 2),
       box("i", (2, R + 0.7, 20.5), (9, 0.4, 18), "tape", 0.1, 1),
       box("i", (28, R - 0.6, 19), (17, 4, 14), "alu", 0.4, 1),
       box("i", (28, R + 1.2, 19), (12.5, 0.8, 10), "chip", 0.2, 1)]
merge(inl, "inlet")
for fx in (-150, 150):
    for fy in (-160, 146):
        lathe("foot", [(0, 0), (12, 0), (13, 1), (14, 9), (14, 12), (0, 12)], "rubber", 24,
              (fx, fy, 0), "Z", SKIRT)

# Header parts live in a frame tilted with the panel face.
HEAD = node("header", PFRONT)
HEAD.location = (0, F + 4, STRIP)
HEAD.rotation_euler = (-TILT, 0, 0)


def head(z):
    """Height above the table to distance along the tilted face."""
    return (z - STRIP) / math.cos(TILT)


# The header face is split between cover and front panel by the seam plane;
# a proud fascia hides that line the way the real moulded front does.
# It reaches over the trim: a gap there would be a black line along it.
fas = prism("fascia", round_poly([(-FP + 1, 2.2), (FP - 1, 2.2), (FP - 1, 84), (-FP + 1, 84)],
                                 [1, 1, 15, 15], 8), 3.2, "shell", "XZ", -2.6, 0.9, 3, 40, parent=HEAD)
sx, sz = D["screen"]["x"], head(401.5)
# The screen lies at the bottom of a broad slope that is part of the front.
# Its rim is rounded here: a bevel along the corners would break them up.
frame = loft("c", [(rrect(97.6 + 2 * o, 59.4 + 2 * o, 1.6 + o, 12), h) for o, h in
                   ((0, -6), (0, 0.9), (2.6, 2.3), (2.9, 2.44), (3.2, 2.54), (3.6, 2.61), (3.6, 6))], "shell")
frame.data.transform(Matrix.Translation((sx, 0, sz)) @ Matrix.Rotation(math.radians(90), 4, "X"))
boolean(fas, [cyl("c", (151.5, 0, head(415)), 9.6, 20, "black", "Y", 48),
              box("c", (149, 0, head(383)), (15.6, 20, 8.4), "black", 1, 2)])
soften(fas, 0.45, 3, 30)
boolean(fas, [frame])
# The upper edge is less than a pixel high from the front and faces the light.
fas.data.materials.append(bpy.data.materials["joint"])
for f in fas.data.polygons:
    if f.normal.z > 0.2 and (f.center.z > 81.5 or (f.center.z > 65 and abs(f.center.x) > FP - 6)):
        f.material_index = len(fas.data.materials) - 1
box("strip", (0, -1.6, -0.2), (2 * FP - 2, 3.4, 6.4), "strip", 0.6, 2, HEAD)
prism("bezel", rrect(99, 61, 2, 5, sx, sz), 1, "black", "XZ", -0.4, parent=HEAD)
# How deep the glass lies is not known. Its edge meets the slope: a wall there
# would be a line thinner than a pixel, drawn in one place and missing in the next.
prism("screen_glass", rrect(98, 59.8, 1.6, 4, sx, sz), 0.85, "screenglass", "XZ", -0.95, parent=HEAD)
lcd = bpy.data.meshes.new("lcd")
w2, h2 = D["screen"]["w"] / 2, D["screen"]["h"] / 2
lcd.from_pydata([(sx - w2, -1.03, sz - h2), (sx + w2, -1.03, sz - h2),
                 (sx + w2, -1.03, sz + h2), (sx - w2, -1.03, sz + h2)], [], [(0, 1, 2, 3)])
uv = lcd.uv_layers.new(name="UVMap")
for i, c in enumerate(((0, 0), (1, 0), (1, 1), (0, 1))):
    uv.data[i].uv = c
lcd.materials.append(bpy.data.materials["lcd"])
lo = bpy.data.objects.new("lcd", lcd)
COL.objects.link(lo)
lo.parent = HEAD
mirrored(lathe("power_ring", [(9.4, -2), (9.4, 1), (8.8, 1.4), (8.2, 1), (8, -2)], "black", 48,
      (151.5, -0.6, head(415)), "Y", HEAD), 1)
pb = lathe("power_button", [(0, 1.0), (5, 1.1), (7.2, 1.5), (7.7, 1.1), (7.8, -2), (0, -2)],
           "shell", 48, (151.5, -0.8, head(415)), "Y", HEAD)
mirrored(pb, 1)
merge([box("usb", (149, 0.4, head(383)), (15, 5, 7.8), "alu", 0.6, 2, HEAD),
       box("u", (149, -2.15, head(383)), (13.4, 0.4, 6.2), "chip", 0.1, 1, HEAD),
       box("u", (149, -2.4, head(383) + 1.1), (11.6, 0.4, 1.7), "white", 0.1, 1, HEAD)], "usb")

# Door frame behind the door, magnets and hinges.
fr = prism("door_frame", rrect(371, STRIP - 23, 8, 5, 0, (24 + STRIP) / 2), 5, "shell", "XZ", F + 15)
boolean(fr, [prism("c", rrect(314, 311, 10, 5, 0, 191.5), 40, "liner", "XZ", F)])
soften(fr, 0.8, 3, 40)
fr.parent = PFRONT
ledbar = [box("led_house", (0, -176, 354), (236, 13, 9), "liner", 1.2, 2, PFRONT)]
merge(ledbar)
box("led_bar", (0, -174.5, 349.1), (220, 7, 1.4), "led", 0.5, 2, PFRONT)
# FlashForge's guides "Replace the camera" and "Add a camera to your Adventurer
# 5M" show the camera inside the front right pillar, below the gantry corner. Its
# screw hole there is 335 mm above the table in the open frame STEP. The lens is
# at the origin of these parts and looks to the rear.
cam = [box("camera", (0, -11, 0), (30, 20, 26), "black", 4, 3),
       cyl("c", (0, -0.6, 0), 7.2, 2.4, "black", "Y", 32, 0.6),
       cyl("c", (0, 0.3, 0), 4.2, 1.2, "screenglass", "Y", 24, 0.3)]
cam = merge(cam)
lens, aim = (Vector(D["chamberCamera"][k]) for k in ("lens", "aim"))
bpy.context.view_layer.update()
cam.parent = PFRONT
cam.matrix_basis = (PFRONT.matrix_world.inverted() @ Matrix.Translation(lens)
                    @ (aim - lens).to_track_quat("Y", "Z").to_matrix().to_4x4() @ Matrix.Translation((0, -11, 0)))

dx, dy = D["door"]["hingeX"], D["door"]["hingeY"]
DOOR = node("door", ROOT, (dx, dy, 0))
dz0, dz1 = 20, STRIP - 3.5


def pane(inset, top, bottom):
    """Outline of the door: nearly square at the trim, round at the skirt."""
    w, lo, hi = 171.8 - inset, dz0 + inset, dz1 - inset
    return round_poly([(-dx - w, lo), (-dx + w, lo), (-dx + w, hi), (-dx - w, hi)], [bottom, bottom, top, top], 6)


# A narrow edge: a broad one flashes at the corner beside the trim.
prism("door_glass", pane(0, 0.8, 9), 4, "glass", "XZ", -5, 0.3, 2, 40, parent=DOOR)
band = prism("door_band", pane(0.3, 1.3, 8.7), 0.5, "black", "XZ", -0.95, parent=DOOR)
boolean(band, [prism("c", pane(3.5, 3, 6), 6, "black", "XZ", -4)])
band.parent = DOOR
hinges = []
for hz in (62, 306):
    hinges += [box("hinge", (13, 3.6, hz), (20, 8, 30), "black", 1.6, 3, DOOR),
               cyl("h", (2.5, 4.4, hz), 4, 40, "black", "Z", 24, 0.8, parent=DOOR)]
merge(hinges, "hinges")
# Finger recess at the right edge and the two round magnets.
grip = prism("door_grip", rrect(14, 109, 6.6, 6, 343, 185.5), 1.6, "black", "XZ", -0.9, 0.4, 2, 40)
boolean(grip, [prism("c", rrect(10.5, 105, 5, 6, 343, 185.5), 3, "black", "XZ", -2.2)])
grip.parent = DOOR
merge([grip] + [cyl("k", (x - dx, 0.2, z), 4.6, 1.6, "fastener", "Y", 28, 0.4, parent=DOOR) for x, z in ((163, 339), (164, 29))], "door_grip")

LID = node("lid", ROOT, (0, 126, T - 5))
prism("lid_glass", rrect(315, 285, 4.5, 5, 0, -143.5), 4, "lidglass", "XY", 0.6, 0.7, 3, 40, parent=LID)
seat = prism("lid_seat", rrect(326, 299, 5, 4, 0, -17.5), 3, "liner", "XY", T - 9)
boolean(seat, [prism("c", rrect(296, 262, 1.5, 3, 0, -7), 30, "liner", "XY", T - 20)])
soften(seat, 0.5, 2, 40)
seat.parent = COVER
# Foam strip under the lid on three sides; the hinge is on the fourth.
foam = prism("lid_foam", rrect(316, 287, 3, 3, 0, -17.5), 1.8, "foam", "XY", T - 6)
boolean(foam, [prism("c", rrect(300, 284, 1.5, 3, 0, 3), 30, "foam", "XY", T - 20)])
foam.parent = COVER

# ---------------------------------------------------------------- frame

FRAME = node("frame", ROOT)


def ring_part(name, z0, z1, boxes):
    o = prism(name, rrect(363, 363, 20, 8), z1 - z0, "frame", "XY", z0)
    boolean(o, [prism("c", rrect(360, 360, 18.5, 8), z1 - z0 + 20, "frame", "XY", z0 - 10)])
    if boxes:
        boolean(o, [box("k", c, s, "frame", 0) for c, s in boxes], "INTERSECT")
    return o


posts = ring_part("posts", 46, 418, [((x, y, 232), (91, 91, 400))
                                     for x in (-181.5, 181.5) for y in (-181.5, 181.5)])
soften(posts, 0.35, 2, 40)
top = ring_part("top_ring", 385, 420, None)
plate = prism("tp", rrect(362, 362, 19.5, 8), 1.4, "frame", "XY", 418.5)
boolean(plate, [prism("c", rrect(304, 286, 8, 5, 0, 0), 20, "frame", "XY", 410)])
top = merge([top, plate], "top_ring")
soften(top, 0.3, 1, 40)
rails = []
for x in (-178.5, 178.5):
    rails += [box("rail", (x, -4, 305), (2.4, 290, 25), "frame", 0.5, 2),
              box("r", (x * 0.958, -4, 317), (15, 290, 1.6), "frame", 0.4, 2)]
for x in (-180, 180):
    for y in (-152, 148):
        for z in (75, 190, 285, 392, 412):
            rails.append(screw_head((x * 1.008, y, z), 2.7, "X"))
            if x < 0:
                mirrored(rails[-1], 0)
# Wall behind the head; the motors and the rear belt run are behind it.
rails.append(box("rear_wall", (0, 148, 370), (262, 1.8, 99), "frame", 0.4, 2))
fm = merge([posts, top] + rails, "frame_mesh")
fm.parent = FRAME

base = prism("tray", rrect(364, 366, 21, 8), 38, "frame", "XY", 12)
boolean(base, [prism("c", rrect(356, 358, 17, 8), 30, "frame", "XY", 14.5 - 5 + 0)])
ribs = [base]
for k in range(-3, 4):
    ribs += [box("rib", (k * 48, 0, 34), (2, 352, 18), "frame", 0), box("rib", (0, k * 48, 34), (352, 2, 18), "frame", 0)]
base = merge(ribs, "tray")
base.parent = FRAME
soften(base, 0.4, 1, 50)

# Chamber liner: side walls, rear wall with channel, filter covers.
LINER = node("liner_group", ROOT)
lin = [box("liner", (-175, -4, 185), (2, 290, 270), "liner", 0.4),
       box("l", (175, -4, 185), (2, 290, 270), "liner", 0.4),
       box("l", (-110.5, 128, 185), (131, 2, 270), "liner", 0.4),
       box("l", (108.5, 128, 185), (135, 2, 270), "liner", 0.4),
       box("l", (-2, 136, 185), (90, 2, 270), "liner", 0.4),
       box("l", (-44, 132, 185), (2.4, 9, 270), "liner", 0.5),
       box("l", (40, 132, 185), (2.4, 9, 270), "liner", 0.5),
       box("l", (0, 138, 319), (352, 22, 2), "liner", 0.5),
       cyl("l", (0, 134.6, 181), 9, 1.2, "black", "Y", 32, 0.4)]
# Moulded structural waffle ribs on the rear face of the chamber liner
# (visible in the open rear bay above the PSU and around the upper air duct).
for rx_ in (-125, -95, -65, -35, -5, 25):
    lin.append(box("rib", (rx_, 132.5, 292), (1.8, 7, 52), "liner", 0.2))
for rz_ in (272, 294, 312):
    lin.append(box("rib", (-50, 132.5, rz_), (154, 7, 1.8), "liner", 0.2))
# Upper rear CoreXY belt tensioner blocks with hex adjustment screws
# (aligned with the two oval access windows in panel_rear).
for tx_, tz_ in ((119, 355), (-124, 336)):
    lin.append(box("tens", (tx_, 168, tz_), (44, 16, 15), "black", 1.0, 2))
    for kx_ in (-10, 10):
        lin.append(screw_head((tx_ + kx_, 176.5, tz_), 3.2, "Y", "alu"))
# Upper mounts of the rods and lead screws, just under the X rods.
lin.append(box("l", (0, 114, 309), (72, 28, 16), "black", 1.5, 2))
for sx_ in (-1, 1):
    lin += [prism("l", round_poly([(sx_ * 178, -146), (sx_ * 139, -146), (sx_ * 139, -99), (sx_ * 178, -99)],
                                  [0, 6, 6, 0]), 16, "black", "XY", 301, 1, 2)]
for wx in (-122, -69.5):
    for wz in (90, 249):
        boolean(lin[2], [cyl("c", (wx, 128, wz), 4.4, 8, "sock", "Y", 24)])
        lin.append(cyl("l", (wx, 131.4, wz), 6, 1, "sock", "Y", 20))
        lin.append(screw_head((wx, 130.8, wz), 2.8, "Y", "fastener"))
        mirrored(lin[-1], 1)
# Cable slot over the ribbon cable of the bed.
for k in range(3):
    lin.append(box("l", (60, 126.6, 198 + k * 6), (34, 1.4, 3.2), "black", 0.6, 2))
# Right wall: grille of the outlet with a ledge, and the lamp connector.
lin.append(box("l", (170, 29, 289), (9, 178, 6), "liner", 1, 2))
lin.append(box("l", (173.6, 29, 307), (0.8, 178, 30), "black", 0))
for k in range(5):
    lin.append(box("l", (173, 29, 295 + k * 6), (1.4, 178, 1.2), "liner", 0))
for k in range(30):
    lin.append(box("l", (173, -57 + k * 6, 307), (1.2, 1.2, 30), "liner", 0))
lin += [box("l", (169, 75, 262), (10, 24, 16), "black", 1, 2), box("l", (163.8, 72, 262), (1.2, 14, 11), "chip", 0.2, 1),
        prism("l", round_poly([(66, 271), (86, 285), (82, 290), (62, 276)], 1, 2), 0.6, "label", "YZ", 164.6)]
# Double lip along the left wall, above the duct of the blower.
lin += [box("l", (-170.5, 14, z), (7, 232, 1.4), "liner", 0.3, 1) for z in (311, 317.4)]
merge(lin, "liner")
bpy.data.objects["liner"].parent = LINER

for i, fz in enumerate((102, 256)):
    fg = node(f"filter_{i}", LINER, (131, 126.5, fz))
    g = box("filter_cover", (0, -2, 0), (55, 4, 106), "liner", 1.2, 3, None)
    holes = [cyl("c", (-24 + 6 * a, -2, -48 + 6 * b), 2, 12, "liner", "Y", 10)
             for a in range(9) for b in range(17)]
    boolean(g, holes)
    g.parent = fg
    box("filter_paper", (0, 0.6, 0), (34, 1, 84), "filter", 0.1, 1, fg)
    merge([box("latch", (-42.5, 0.2, 0), (29, 1, 18), "black", 0.3, 1, fg),
           box("l", (-31, -1.8, 0), (10, 3.6, 15), "liner", 1, 2, fg),
           box("l", (-38, -2.2, 0), (7, 1.6, 10), "liner", 0.6, 2, fg)], "latch")

# Chamber blower on the left wall.
CF = node("chamber_fan", ROOT, (-172, 51, 169))
hs = prism("blower", round_poly([(77, -74), (-62, -67), (-62, 71), (-8, 71), (-76, 140), (77, 140)],
                                [4, 10, 8, 4, 4, 4], 6), 18, "liner", "YZ", 0, 1.6, 3, 40)
boolean(hs, [cyl("c", (18, 0, 0), 40.5, 26, "liner", "X", 56)])
hs.parent = CF
lathe("blower_ring", [(40.5, 0), (43.6, 0), (44, 1), (42.4, 1.8), (40.5, 1)], "liner", 56,
      (17.6, 0, 0), "X", CF)
CR = node("chamber_rotor", CF, (11, 0, 0))


def rotor(parent, r, hub, h, blades, axis, mat="black", squirrel=True, chord=None):
    parts = [lathe("rotor", [(0, h * 0.5), (hub - 1.1, h * 0.5), (hub, h * 0.5 - 0.9), (hub, -h * 0.5), (0, -h * 0.5)],
                   mat, 32)]
    for i in range(blades):
        a = 2 * math.pi * i / blades
        if squirrel:
            b = box("b", (0, 0, 0), (r * 0.2, 0.7, h * 0.86), mat, 0)
            b.matrix_world = Matrix.Rotation(a, 4, "Z") @ Matrix.Translation((r * 0.88, 0, 0)) \
                @ Matrix.Rotation(0.75, 4, "Z")
        else:
            b = box("b", (0, 0, 0), ((r - hub) * 1.04, chord or h * 0.9, 0.8), mat, 0)
            b.matrix_world = Matrix.Rotation(a, 4, "Z") @ Matrix.Translation(((r + hub) / 2, 0, 0)) \
                @ Matrix.Rotation(0.65, 4, "X")
        parts.append(b)
    o = merge(parts, "rotor")
    o.data.transform(AX[axis].to_4x4())
    o.parent = parent
    return o


rotor(CR, 39, 27, 10, 40, "X")

# Lower-left rear exhaust fan: centred directly behind the rear panel grille at (125, 63).
E_EXT = node("external_fan", ROOT, (125, 176, 63))
fb = prism("fan_body", rrect(50, 50, 4, 4), 15, "black", "XZ", -7, 0.8, 2, 40)
boolean(fb, [cyl("c", (0, 0, 0), 23.4, 40, "black", "Y", 40)])
fb.parent = E_EXT
# Four diagonal stator struts and rear motor hub cap with silver centre disc (matches teardown photo).
ext_parts = [fb,
             cyl("hubcap", (0, 7.2, 0), 12.2, 1.4, "black", "Y", 28, 0.3, parent=E_EXT),
             cyl("hublbl", (0, 8.0, 0), 8.2, 0.2, "label", "Y", 24, 0, parent=E_EXT)]
for ang in (0.7, 2.27, 3.84, 5.41):
    st = box("s", (0, 7.0, 0), (23, 1.5, 2.4), "black", 0.3, 1)
    st.matrix_world = Matrix.Rotation(ang, 4, "Y") @ Matrix.Translation((12, 0, 0))
    st.parent = E_EXT
    ext_parts.append(st)
# Short intake shroud linking the rear chamber filter opening to the exhaust fan.
ext_shroud = prism("s", rrect(50, 50, 4, 4), 38, "black", "XZ", -45, 0.8, 2, 40)
boolean(ext_shroud, [prism("c", rrect(45, 45, 3, 4), 44, "black", "XZ", -48)])
ext_shroud.parent = E_EXT
ext_parts.append(ext_shroud)
for sx_ in (-20, 20):
    for sz_ in (-20, 20):
        ext_parts.append(screw_head((sx_, 8, sz_), 2.2, "Y", "fastener", E_EXT))
merge(ext_parts, "fan_body")
fr_ext = node("external_rotor", E_EXT)
# Five wide blades around a large hub: photograph with the filter taken out.
rotor(fr_ext, 22.6, 12.9, 11, 5, "Y", squirrel=False, chord=14)

# Upper filtration fan and moulded L-shaped rear air duct above the mainboard
# (FlashForge maintenance videos "Replace the back fan" and "Replace the motherboard").
E_INT = node("internal_fan", ROOT, (38, 150, 276))
fb_i = prism("fan_body", rrect(50, 50, 4, 4), 15, "black", "XZ", -7, 0.8, 2, 40)
boolean(fb_i, [cyl("c", (0, 0, 0), 23.4, 40, "black", "Y", 40)])
fb_i.parent = E_INT
# L-shaped duct cover routing air from the upper fan across to the filter bay
# and out the rectangular exhaust snorkel behind the 7x5 rear grille at (86.5, 241).
duct_poly = round_poly([(-25, -24), (104, -24), (104, 12), (28, 12), (28, 38), (-25, 38)],
                       [6, 5, 5, 14, 4, 4], 5)
duct_box = prism("duct", duct_poly, 24, "black", "XZ", 9, 1.4, 2, 40, parent=E_INT)
# Exhaust snorkel at world (86.5, 174..188, 241) -> local (48.5, 24..38, -35),
# closed at the back (local y = 24) so the mainboard does not show through the 7x5 vent.
snorkel = prism("sn", rrect(46, 30, 2.5, 4, 48.5, -35), 14, "black", "XZ", 24, 0.8, 2, 40)
boolean(snorkel, [prism("c", rrect(41, 25, 1.5, 4, 48.5, -35), 16, "black", "XZ", 26.5)])
snorkel.parent = E_INT
merge([fb_i, box("s", (0, 7, 0), (48, 1.6, 4), "black", 0.4, 1, E_INT),
       box("s", (0, 7, 0), (4, 1.6, 48), "black", 0.4, 1, E_INT),
       duct_box, snorkel], "fan_body")
fr_int = node("internal_rotor", E_INT)
rotor(fr_int, 22.6, 12.9, 11, 5, "Y", squirrel=False, chord=14)

# ---------------------------------------------------------------- Z drive

ZG = node("zdrive", ROOT)
zr = []
for x, y in D["zRods"]:
    zr.append(cyl("zrods", (x, y, 180.5), 4, 263, "rod", "Z", 24, 0.5))
    zr.append(lathe("c", [(4.2, 0), (8, 0), (8, 3), (7, 4), (4.2, 4)], "black", 20, (x, y, 49.8)))
merge(zr, "zrods")
bpy.data.objects["zrods"].parent = ZG


def lead_screw(name, x, y):
    # The 2 mm thread is drawn in the surface shader, which can fade it with
    # distance. Its phase follows vertex height and the angle of the normal.
    g = node(name, ZG, (x, y, 0))
    o = lathe(name + "_mesh", [(0, 16), (3.8, 16), (3.8, 312), (0, 312)], "screw", 24, (0, 0, 0), "Z", g)
    p = lathe("zpulley", [(4, 0), (11, 0), (11, 1.4), (9.4, 1.4), (9.4, 8.6), (11, 8.6), (11, 10),
                          (6, 10), (6, 15), (4, 15)], "alu", 30, (0, 0, 13), "Z", g)
    return g, o, p


for i, (x, y) in enumerate(D["zScrews"]):
    lead_screw(f"zscrew_{i}", x, y)
    lathe("zbearing", [(4.6, 0), (11, 0), (11, 2.2), (10, 2.8), (6, 2.8), (4.6, 2.2)], "alu", 28,
          (x, y, 49.6), "Z", ZG)


def nema17(name, parent, loc, length=40, up=True, plug=-1):
    g = node(name, parent, loc)
    s = 1 if up else -1
    oct_ = [(15.5 + 5.6, -15.5), (21.1, 15.5), (15.5, 21.1), (-15.5, 21.1), (-21.1, 15.5),
            (-21.1, -15.5), (-15.5, -21.1), (15.5, -21.1)]
    parts = [prism("m", oct_, length * 0.52, "motor", "XY", -length * 0.76, 0.5, 2, 30, parent=g),
             prism("m", oct_, length * 0.24, "alu", "XY", -length * 0.24, 0.9, 2, 30, parent=g),
             prism("m", oct_, length * 0.24, "alu", "XY", -length, 0.9, 2, 30, parent=g),
             lathe("m", [(0, 0), (11, 0), (11, 1.6), (10.2, 2), (0, 2)], "alu", 32, (0, 0, 0), "Z", g)]
    for a in (-15.5, 15.5):
        for b in (-15.5, 15.5):
            parts.append(screw_head((a, b, 0), 2.6, "Z", "fastener", g))
    parts.append(box("m", (0, plug * 22.6, -length * 0.8), (15, 7, 9), "white", 0.8, 1, g))
    o = merge(parts, name + "_body")
    if s < 0:
        o.rotation_euler = (math.pi, 0, 0)
    return g


def pulley(parent, name, z, r, w=7.4, mat="brass", teeth=20, bore=2.5, floor=None):
    """GT2 pulley; its tooth count matches the 40 mm rotation distance."""
    n = teeth * 4
    pts = []
    for i in range(n):
        q = r - 0.25 if i % 4 in (0, 1) else r - 1.0
        a = 2 * math.pi * i / n
        pts.append((q * math.cos(a), q * math.sin(a)))
    parts = [prism(name, pts, w, mat, "XY", z - w / 2, parent=parent)]
    for zz in (z - w / 2 - 0.9, z + w / 2 + 0.9):
        parts.append(cyl("f", (0, 0, zz), r + 1.3, 1.6, mat, "Z", 32, 0.3, parent=parent))
    parts.append(cyl("h", (0, 0, z - w / 2 - 4.6), r + 0.4, 6, mat, "Z", 32, 0.4, parent=parent))
    lo, hi = z - w - 18, z + 6
    lo = lo if floor is None else floor
    parts.append(cyl("s", (0, 0, (lo + hi) / 2), bore, hi - lo, "rod", "Z", 16, 0.4, parent=parent))
    parts.append(cyl("g", (r + 0.3, 0, z - w / 2 - 4.6), 1.3, 1.4, "chip", "X", 12, parent=parent))
    return merge(parts, name)


zm = nema17("motor_z", ZG, (*D["zMotor"], 51), 40, True)
bpy.data.objects["motor_z_body"].rotation_euler = (math.pi, 0, 0)
bpy.data.objects["motor_z_body"].location = (0, 0, 0)
ZP = node("zmotor_pulley", ZG, (*D["zMotor"], 0))
pulley(ZP, "zmp", 22, 9.55, teeth=30, floor=15)
merge([box("tensioner", (10, 62, 24), (24, 26, 14), "alu", 1.2, 2, ZG),
       cyl("t", (10, 52, 24), 8, 9, "alu", "Z", 28, 0.6, parent=ZG)], "tensioner")

# ---------------------------------------------------------------- gantry

b = D["belt"]
FIX = node("gantry_fixed", ROOT)
yr = [cyl("yrods", (sx_ * D["yRod"]["x"], 0, D["yRod"]["z"]), 4, 336, "rod", "Y", 24, 0.5, parent=FIX)
      for sx_ in (-1, 1)]
merge(yr, "yrods")
mount = []
rI = b["r"]
MX = b["inner"] + rI
for sx_ in (-1, 1):
    # Front corner blocks with the smooth return idler.
    mount += [box("mount", (sx_ * 160, -167, 375), (34, 16, 19), "black", 1.4, 2, FIX),
              box("m", (sx_ * MX, -157, 370), (30, 26, 3), "black", 0.8, 2, FIX),
              box("m", (sx_ * MX, -157, 335), (30, 26, 3), "black", 0.8, 2, FIX),
              cyl("m", (sx_ * MX, b["front"], 352), 2, 38, "alu", "Z", 12, parent=FIX),
              box("m", (sx_ * MX, -168.6, 352), (30, 3, 36), "black", 0.8, 2, FIX)]
    # Rear motor plates.
    mount += [box("m", (sx_ * 156, 152, 331.6), (44, 48, 3), "black", 0.9, 2, FIX),
              box("m", (sx_ * 156, 170, 375), (34, 14, 19), "black", 1.4, 2, FIX),
              box("m", (sx_ * 175.4, 152, 352), (3, 48, 40), "black", 0.8, 2, FIX),
              cyl("m", (sx_ * (b["inner"] - rI), b["rear"] - rI, 352), 2, 40, "alu", "Z", 12, parent=FIX),
              box("m", (sx_ * 146, 150, 371), (26, 24, 3), "black", 0.8, 2, FIX)]
merge(mount, "gantry_mounts")

MA = nema17("motor_a", FIX, (-MX, b["rear"] - rI, 330), 40, plug=1)
MB = nema17("motor_b", FIX, (MX, b["rear"] - rI, 330), 40, plug=1)
PA = node("pulley_a", FIX, (-MX, b["rear"] - rI, 0))
pulley(PA, "pa", b["zA"], rI)
PB = node("pulley_b", FIX, (MX, b["rear"] - rI, 0))
pulley(PB, "pb", b["zB"], rI)


def idler(name, parent, x, y, z, smooth):
    g = node(name, parent, (x, y, z))
    rr = rI - (0.2 if smooth else 0.6)
    parts = [lathe("i", [(2, 4.4), (rr + 1.4, 4.4), (rr + 1.6, 3.9), (rr, 3.4), (rr, -3.4),
                         (rr + 1.6, -3.9), (rr + 1.4, -4.4), (2, -4.4)], "alu", 32, (0, 0, 0), "Z", g)]
    for i in range(3):
        a = 2 * math.pi * i / 3
        parts.append(cyl("i", (4 * math.cos(a), 4 * math.sin(a), 4.4), 0.8, 0.5, "chip", "Z", 10, parent=g))
    merge(parts, name + "_mesh")
    return g


idler("idler_fa", FIX, -MX, b["front"], b["zA"], True)
idler("idler_fb", FIX, MX, b["front"], b["zB"], True)
idler("idler_ra", FIX, b["inner"] - rI, b["rear"] - rI, b["zA"], False)
idler("idler_rb", FIX, -(b["inner"] - rI), b["rear"] - rI, b["zB"], False)

# Moving in Y. Origin at the X rods' axis plane.
GX = node("gantry", ROOT, (0, KY + D["xRod"]["dy"], 0))
merge([cyl("xrods", (0, 0, z), 4, 306, "rod", "X", 24, 0.5, parent=GX)
       for z in (D["xRod"]["zTop"], D["xRod"]["zBottom"])], "xrods")
# The ends are thin printed brackets, open to the middle, with windows for the
# belts and slanted ribs, as in the photos from the front and from above.
X0, X1 = 138.5, 174
for sx_, nm in ((-1, "l"), (1, "r")):
    def span(x0, x1):
        return sx_ * (x0 + x1) / 2, x1 - x0

    def slab(x0, x1, y0, y1, z0, z1, bev=0.6):
        cx_, w = span(x0, x1)
        return box("c", (cx_, (y0 + y1) / 2, (z0 + z1) / 2), (w, y1 - y0, z1 - z0), "black", bev, 2)

    blk = slab(X0, X1, -18, 18, 320, 386, 2.2)
    blk.name = "xend_" + nm
    cuts = [slab(X0 - 2, X1 - 3, -15.4, 15.4, 323.4, 382.6)]
    for zb in (b["zA"], b["zB"]):
        cuts.append(slab(b["inner"] - 5, X1 - 6, -30, 30, zb - 5.5, zb + 5.5))
    boolean(blk, cuts)
    # The front wall is cut back at the open corners.
    for z, up in ((386, 1), (320, -1)):
        boolean(blk, [prism("c", [(sx_ * (X0 - 1), z + up), (sx_ * (X0 + 8), z + up), (sx_ * (X0 - 1), z - up * 12)],
                            5, "black", "XZ", -19)])
    soften(blk, 0.4, 2, 40)
    blk.parent = GX
    ps = [blk, cyl("x", (sx_ * D["yRod"]["x"], 0, D["yRod"]["z"]), 7.6, 40, "alu", "Y", 28, 0.8, parent=GX)]
    for z in (D["xRod"]["zTop"], D["xRod"]["zBottom"]):
        ps.append(cyl("x", (sx_ * 152, 0, z), 6.2, 9, "black", "X", 24, 0.6, parent=GX))
    for z in (331, 352.5, 370):
        cx_, w = span(X0 + 3, X1 - 3)
        o = box("x", (0, 0, 0), (w, 31.4, 1.3), "black", 0)
        o.data.transform(Matrix.Translation((cx_, 0, z)) @ Matrix.Rotation(math.radians(14), 4, "X"))
        o.parent = GX
        ps.append(o)
    for q in (-12, 12):
        for z in (330, 376):
            ps.append(screw_head((sx_ * X1, q, z), 2.6, "X", "fastener", GX))
            if sx_ < 0:
                mirrored(ps[-1], 0)
    merge(ps, "xend_" + nm)
# Belt A enters the left X end from the front and leaves the right one to the
# rear; belt B is its mirror image.
idler("idler_xla", GX, -(b["inner"] - rI), -rI, b["zA"], False)
idler("idler_xra", GX, b["inner"] - rI, rI, b["zA"], False)
idler("idler_xlb", GX, -(b["inner"] - rI), rI, b["zB"], False)
idler("idler_xrb", GX, b["inner"] - rI, -rI, b["zB"], False)

# ---------------------------------------------------------------- toolhead
# Origin at the nozzle tip.

TH = node("toolhead", ROOT, (0, KY, NZ))

FS = node("th_front", TH, (0, 0, 0))
prof = [(-31.6, 26), (-29.6, 112), (29.6, 112), (31.6, 26), (28, 11), (15, 5), (-15, 5), (-28, 11)]
rad = [12, 4.5, 4.5, 12, 8, 3, 3, 8]
fs = prism("front_shell", round_poly(prof, rad, 5), 40, "toolgrey", "XZ", -30, 0)
bm = bmesh.new()
bm.from_mesh(fs.data)
fe = [e for e in bm.edges if all(abs(v.co.y + 30) < 1e-3 for v in e.verts)]
bmesh.ops.bevel(bm, geom=fe, offset=5, segments=5, profile=0.5, affect="EDGES", clamp_overlap=True)
bm.to_mesh(fs.data)
bm.free()
# Arch over the hot end, open to below.
boolean(fs, [prism("c", round_poly([(-14.6, -20), (-14.6, 34), (14.6, 34), (14.6, -20)], [0, 11, 11, 0], 8), 60,
                   "toolgrey2", "XZ", -40)])
cav = prism("c", round_poly([(-28, 36), (-28, 109), (28, 109), (28, 36)], 8), 40, "black", "XZ", -26.5)
boolean(fs, [cav])
# The cowl behind this line, with the opening for the tube, is the rear part.
COWL_Y, COWL_Z = -13.3, 48
boolean(fs, [box("c", (0, COWL_Y + 20, COWL_Z + 40), (80, 40, 80), "black", 0)])
boolean(fs, [cyl("c", (sx_ * 23, -17.6, 112), 2.2, 0.8, "toolgrey", "Z", 20) for sx_ in (-1, 1)])
for sx_ in (-1, 1):
    cyl("front_plug", (sx_ * 23, -17.6, 111.7), 1.8, 0.5, "toolgrey", "Z", 20, 0.12, parent=FS)
FZ, FR = 77.6, 24
slots = [cyl("c", (0, -30, FZ), 15.1, 14, "black", "Y", 56)]
for i in range(60):
    a0 = 2 * math.pi * i / 60
    pts = []
    for side in (1, -1):
        rng = range(6) if side > 0 else range(5, -1, -1)
        for k in rng:
            q = 15.8 + (FR - 15.8) * k / 5
            a = a0 + 0.62 * (k / 5) ** 1.1 + side * 0.33 / q
            pts.append((q * math.cos(a), FZ + q * math.sin(a)))
    # Grooves 1.4 mm deep; the photos show no light behind them.
    slots.append(prism("c", pts, 8.6, "black", "XZ", -37))
boolean(fs, slots)
# The parting line splits the front into the cowl and the darker duct.
def seam_z(x):
    return 48 - 6.2 * (1 - (x / 31) ** 2)


line = [(x, seam_z(x)) for x in [-36 + k * 6 for k in range(13)]]
duct = dup(fs, "front_duct", FS)
boolean(duct, [prism("c", [(x, z - 0.12) for x, z in line] + [(36, -20), (-36, -20)], 90, "toolgrey", "XZ", -45)], "INTERSECT")
boolean(fs, [prism("c", [(x, z + 0.12) for x, z in line] + [(36, 140), (-36, 140)], 90, "toolgrey", "XZ", -45)], "INTERSECT")
for k in range(len(duct.data.materials)):
    duct.data.materials[k] = bpy.data.materials["toolgrey2"]
duct.data.update()
soften(duct, 0.25, 2, 45)
soften(fs, 0.25, 2, 45)
fs.parent = FS
prism("warn_label", rrect(31.8, 9, 1.3, 5, 0, 50.6), 0.5, "label", "XZ", -30.45, parent=FS)
# Duct outlets either side of the nozzle.
for sx_ in (-1, 1):
    prism("duct", round_poly([(-14, 5), (6, 5), (9, 22), (-16, 22)], 3), 4, "toolgrey2", "YZ",
          sx_ * 17 - 2, 0.8, 2, 40, parent=FS)

PFR = node("part_fan", TH, (0, -17, FZ))
vol = lathe("part_fan_case", [(27, -9), (27.4, -8.4), (27.4, 8.4), (27, 9), (24.6, 9), (24.6, -7.6), (0, -7.6), (0, -9)],
            "black", 48, (0, 0, 0), "Y", PFR)
cyl("part_fan_back", (0, 8.6, 0), 26.8, 1, "sock", "Y", 40, parent=PFR)
PFROT = node("part_fan_rotor", PFR, (0, -1.5, 0))
r_ = rotor(PFROT, 24, 12.6, 15, 38, "Y")
r_ = merge([r_, lathe("m", [(1.4, 7.4), (1.4, 7.9), (2, 7.9), (2, 7.4)], "black", 20, (0, 0, 0), "Y", PFROT),
            lathe("m", [(1.4, -7.4), (1.4, -7.9), (2, -7.9), (2, -7.4)], "black", 20, (0, 0, 0), "Y", PFROT)], "rotor")
mirrored(r_, 1)

BS = node("th_back", TH, (0, 0, 0))
bs = prism("back_shell", round_poly([(-31, 28), (-31, 112), (31, 112), (31, 28)], [3, 4.5, 4.5, 3], 6), 56.2 - COWL_Y,
           "toolgrey", "XZ", COWL_Y + 0.2)
bm = bmesh.new()
bm.from_mesh(bs.data)
be = [e for e in bm.edges if all(abs(v.co.y - 56.4) < 1e-3 for v in e.verts)]
bmesh.ops.bevel(bm, geom=be, offset=3, segments=4, profile=0.5, affect="EDGES", clamp_overlap=True)
bm.to_mesh(bs.data)
bm.free()
# The filament tube enters through an arch that is open to the front; the
# outline to its right is a shallow recess.
cuts = [prism("c", round_poly([(-28.6, 20), (-28.6, 109.4), (28.6, 109.4), (28.6, 20)], [0, 3, 3, 0], 5), 85,
              "black", "XZ", -20),
        prism("c", round_poly([(-10.3, -30), (10.3, -30), (10.3, 15.4), (-10.3, 15.4)], [0, 0, 10.2, 10.2], 10), 40, "black", "XY", 90),
        merge([box("c", (0, 60, 60), (64, 26, 76), "black", 0),
               box("c", (0, COWL_Y, 20), (80, 2 * (10.4 - COWL_Y), 2 * COWL_Z + 0.4 - 40), "black", 0)])]
for z in (D["xRod"]["zTop"] - NZ, D["xRod"]["zBottom"] - NZ):
    cuts.append(cyl("c", (0, D["xRod"]["dy"], z), 5, 90, "black", "X", 24))
boolean(bs, [cuts[1]])
boolean(bs, [cuts[0]])
boolean(bs, [cuts[2]])
boolean(bs, [merge(cuts[3:])])
boolean(bs, [prism("c", rrect(24, 15, 7.4, 8, 5, 29), 3, "toolgrey", "XY", 111.6)])
boolean(bs, [cyl("c", (29.6, 24.6, 112), 2.4, 8, "black", "Z", 20)])
vents = [box("c", (30, 23, 62 + k * 7), (8, 12, 2.6), "black", 1.2, 2) for k in range(5)]
vents += [box("c", (-30, 23, 62 + k * 7), (8, 12, 2.6), "black", 1.2, 2) for k in range(5)]
boolean(bs, [merge(vents)])
soften(bs, 0.3, 2, 45)
bs.parent = BS
for sx_ in (-1, 1):
    merge([prism("clip", rrect(8, 9, 3, 4, sx_ * 33, 34.5), 13, "clip", "XZ", -1, 1.1, 3, 40, parent=BS),
           cyl("k", (sx_ * 33, 5.5, 34.5), 2.2, 16, "clip", "Y", 16, 0.4, parent=BS)], "clip")

# Block with the funnel that the filament tube is pushed into.
seat = box("tube_seat", (0, 1, 99), (19.4, 26, 9), "toolgrey2", 1.2, 2)
boolean(seat, [cyl("c", (*D["chain"]["tubeHole"][:2], 103), 4.4, 6, "black", "Z", 24),
               box("c", (0, -12, 103), (12, 14, 5), "black", 0.6, 2)])
soften(seat, 0.4, 2, 40)
seat.parent = BS
lathe("tube_collar", [(2.2, 0), (4.2, 0), (4.2, 5.4), (3.6, 6), (2.2, 6)], "black", 24,
      (*D["chain"]["tubeHole"][:2], 100), "Z", BS)
lathe("cable_gland", [(2.7, 0), (4.4, 0), (4.4, 1.6), (3.8, 2.2), (2.7, 2.2)], "black", 24,
      (*D["chain"]["cableHole"][:2], 111.8), "Z", BS)

# Strap between the last chain link and the top cover: a frame of flat walls
# with a tab for the screw in its rear corner. It turns on the screw, so the
# origin is the screw, and +X is the direction in which the chain ends.
C_ = D["chain"]
CB = node("cable_bracket", TH, (C_["screw"][0], C_["screw"][1], C_["anchor"][2] - NZ))
pin = (-C_["bracket"] * math.cos(C_["bracketSkew"]), -C_["bracket"] * math.sin(C_["bracketSkew"]))
zb = 112.2 - (C_["anchor"][2] - NZ)
strap = prism("strap", round_poly([(-23.5, 8.2), (2.6, 5.2), (5, -1.5), (0.6, -7.2), (-19.7, -11.6), (-24.6, -7.6)],
                                  [4, 3, 3, 4, 4, 4], 6), 2.5 - zb, "chain", "XY", zb, 0, parent=CB)
boolean(strap, [prism("c", round_poly([(-21.2, 6), (1.2, 3.4), (2.8, -1.3), (-0.6, -5.3), (-19.2, -9.2), (-22.4, -6.6)],
                                      [2.4, 1.2, 1.2, 2.4, 2.4, 2.4], 5), 60, "chain", "XY", zb + 1.7),
                box("c", (-15.4, -2, zb), (18, 30, 20), "chain", 0)])
soften(strap, 0.4, 2, 40)
merge([strap, screw_head((0, 0, zb + 1.7), 2.9, "Z", "alu", CB),
       prism("p", rrect(12, 10, 4.6, 5, pin[0] + 2, pin[1]), 1.3, "chain", "XY", 4.5, 0.2, 1, 40, parent=CB),
       prism("p", rrect(12, 10, 4.6, 5, pin[0] + 2, pin[1]), 1.3, "chain", "XY", -5.8, 0.2, 1, 40, parent=CB)], "strap")

CA = node("th_carriage", TH, (0, D["xRod"]["dy"], 0))
cz = (D["xRod"]["zTop"] + D["xRod"]["zBottom"]) / 2 - NZ
cr = box("carriage", (0, 2, cz), (56, 22, 74), "toolgrey", 2, 3)
boolean(cr, [cyl("c", (0, 0, cz), 18.6, 60, "black", "Y", 48),
             cyl("c", (0, 0, D["xRod"]["zTop"] - NZ), 7.6, 80, "black", "X", 28),
             cyl("c", (0, 0, D["xRod"]["zBottom"] - NZ), 7.6, 80, "black", "X", 28)])
soften(cr, 0.6, 2, 40)
cr.parent = CA
ps = [cr]
for z in (D["xRod"]["zTop"] - NZ, D["xRod"]["zBottom"] - NZ):
    ps.append(cyl("c", (0, 0, z), 7.4, 48, "alu", "X", 28, 0.8, parent=CA))
for zz, s_ in ((cz + 26, 1), (cz - 26, -1)):
    ps.append(prism("c", round_poly([(-22, zz - 8), (22, zz - 8), (17, zz + 8), (-17, zz + 8)][::1], 2), 1.6, "frame",
                    "XZ", 13, 0.4, parent=CA))
    for q in (-17, 17):
        ps.append(screw_head((q, 14.6, zz - 3), 2.5, "Y", "fastener", CA))
merge(ps, "carriage")

EM = node("e_motor", TH, (0, 57, cz))
merge([lathe("e_motor_body", [(0, -9), (17.6, -9), (18, -8.4), (18, 8.4), (17.4, 9), (0, 9)], "motor", 48, (0, 0, 0), "Y", EM),
       cyl("e", (0, 9.4, 0), 5, 1, "alu", "Y", 24, 0.2, parent=EM),
       box("e", (0, 9.2, -11), (16, 0.3, 5), "label", 0, parent=EM)], "e_motor_body")
ER = node("e_shaft", EM)
merge([cyl("e_shaft_mesh", (0, 0, 0), 2.5, 24, "rod", "Y", 16, 0.4, parent=ER),
       box("s", (1.5, 9.9, 0), (2.4, 0.6, 0.8), "red", 0, parent=ER)], "e_shaft_mesh")

EX = node("extruder", TH, (0, 8, 78))
eh = box("extruder_body", (0, 6, 2), (38, 24, 26), "toolgrey2", 2.4, 3)
boolean(eh, [box("c", (0, -4, 1), (28, 12, 17), "black", 1.5, 2), cyl("c", (0, 0, 0), 2, 60, "black", "Z", 16)])
soften(eh, 0.5, 2, 40)
eh.parent = EX
merge([eh, cyl("e", (0, 0, 18), 4.4, 10, "toolgrey2", "Z", 28, 0.6, parent=EX),
       cyl("e", (0, 0, -16), 7.4, 14, "toolgrey2", "Z", 28, 0.6, parent=EX),
       screw_head((14, -6.2, 10), 2.4, "Y", "fastener", EX)], "extruder_body")


def spur(name, parent, r, h, teeth, mat, loc):
    pts = []
    for i in range(teeth * 4):
        q = r + (0.55 if i % 4 in (0, 1) else -0.55)
        a = 2 * math.pi * i / (teeth * 4)
        pts.append((q * math.cos(a), q * math.sin(a)))
    g = node(name, parent, loc)
    merge([prism(name + "_m", pts, h, mat, "XZ", -h / 2, 0.15, 1, 40, parent=g),
           cyl("a", (0, 0, 0), r * 0.42, h + 3, "rod", "Y", 16, 0.3, parent=g)], name + "_m")
    return g


spur("e_gear_drive", EX, 5.6, 7, 17, "screw", (-6.6, -4, 1))
spur("e_gear_idle", EX, 5.6, 7, 17, "screw", (6.6, -4, 1))

HE = node("hotend", TH, (0, 0, 0))
fins = [(0, 34), (3.2, 34)]
for k in range(13):
    z = 36 + k * 2.5
    fins += [(3.4, z), (7.6, z), (7.6, z + 0.9), (3.4, z + 0.9)]
fins += [(3.4, 70), (6.6, 70), (6.6, 74), (0, 74)]
lathe("heatsink", fins, "copper", 36, (0, 0, 0), "Z", HE)
cyl("heatbreak", (0, 0, 33), 2.4, 5, "alu", "Z", 20, parent=HE)
# A rounded block that narrows downwards, with a groove above the nozzle.
rings = [(9, 4.4, 6.2), (11.6, 5.4, 6.5), (13.8, 6, 7.8), (15.6, 6.2, 10.6), (16.3, 6.2, 12.2), (15.5, 5.8, 12.6),
         (15.7, 5.8, 13.6), (17.1, 6.2, 14), (18.6, 6, 18), (19.8, 5.8, 23), (20.4, 5.8, 27.5), (20.4, 5.8, 30.6),
         (19.6, 5.6, 31.6), (17.6, 5, 32.2)]
sk = loft("sock", [(rrect(w, w, q, 6), z) for w, q, z in rings], "sock", HE)
soften(sk, 0.2, 2, 50)
merge([sk, cyl("s", (0, 0, 32.6), 5.4, 3, "sock", "Z", 32, 0.8, parent=HE)], "sock")
hex_ = [(3.6 * math.cos(math.pi * i / 3), 3.6 * math.sin(math.pi * i / 3)) for i in range(6)]
merge([lathe("nozzle", [(0, 0), (0.42, 0), (0.5, 0.05), (2.6, 2.5), (3.0, 2.7), (3.0, 3.4), (0, 3.4)], "nozzle", 36, (0, 0, 0), "Z", HE),
       prism("n", hex_, 3.4, "nozzle", "XY", 3.2, 0.35, 2, 20, parent=HE)], "nozzle")

HF = node("hb_fan", TH, (-23.5, 14, 52))
hf = prism("hb_case", rrect(26, 26, 2.4, 4), 8, "black", "YZ", -4, 0.6, 2, 40)
boolean(hf, [cyl("c", (0, 0, 0), 12.2, 30, "black", "X", 36)])
hf.parent = HF
HR = node("hb_rotor", HF)
rotor(HR, 11.6, 5.6, 6, 7, "X", squirrel=False)

EB = node("eboard", TH, (0, 30, 101))
pb = prism("eboard_pcb", round_poly([(-26, -24), (-9, -24), (-9, -6), (9, -6), (9, -24), (26, -24), (26, 22), (-26, 22)],
                                    [1.5, 1, 3, 3, 1, 1.5, 2, 2], 4), 1.6, "pcbgreen", "XY", -0.8, parent=EB)


def comp(parent, name, x, y, w, h, z, mat, bev=0.12, z0=0.8):
    return box(name, (x, y, z0 + z / 2), (w, h, z), mat, bev, 1, parent)


def ic(parent, name, x, y, w, h, z=1.1, legs=0, z0=0.8):
    g = node(name, parent, (x, y, z0))
    parts = [box(name + "_m", (0, 0, z / 2 + 0.08), (w, h, z), "chip", 0.16, 1, g)]
    if legs:
        for k in range(legs):
            t = (k - (legs - 1) / 2) * (w - 1.8) / max(1, legs - 1)
            for s_ in (-1, 1):
                parts.append(box("l", (t, s_ * (h / 2 + 0.45), 0.12), (0.2, 1.1, 0.16), "alu", 0, 1, g))
                t2 = (k - (legs - 1) / 2) * (h - 1.8) / max(1, legs - 1)
                parts.append(box("l", (s_ * (w / 2 + 0.45), t2, 0.12), (1.1, 0.2, 0.16), "alu", 0, 1, g))
    merge(parts, name + "_m")
    # Marking face, textured by the page.
    me = bpy.data.meshes.new(name + "_top")
    q = z + 0.1
    me.from_pydata([(-w / 2 + .3, -h / 2 + .3, q), (w / 2 - .3, -h / 2 + .3, q), (w / 2 - .3, h / 2 - .3, q), (-w / 2 + .3, h / 2 - .3, q)],
                   [], [(0, 1, 2, 3)])
    u = me.uv_layers.new(name="UVMap")
    for i, c in enumerate(((0, 0), (1, 0), (1, 1), (0, 1))):
        u.data[i].uv = c
    me.materials.append(bpy.data.materials["chiptop"])
    t = bpy.data.objects.new(name + "_top", me)
    COL.objects.link(t)
    t.parent = g
    return g


ic(EB, "mcu_tool", 14, 6, 10, 10, 1.1, 12)
ic(EB, "tmc_e", -15, 4, 5, 5, 0.9)
ic(EB, "adxl345", 0, 14, 5, 3, 0.9)
eb = [comp(EB, "eb_parts", -15, 4, 8.6, 8.6, 5, "sink", 0.2, 1.8)]
eb += [comp(EB, "c", -2, -1.5, 22, 6, 6.5, "white", 0.5)]
for (x, y, w, h, z, m) in [(20, -16, 7, 8, 6, "white"), (-19, -16, 9, 7, 6, "white"), (-20, 15, 6, 6, 4, "chip"),
                           (22, 16, 4, 3, 1, "chip"), (-6, 17, 3, 2, 1, "chip"), (6, 6, 2, 3, 1, "chip"),
                           (3, 9, 2, 1.2, .8, "white"), (-6, 8, 2, 1.2, .8, "chip"), (22, 0, 1.2, 2, .8, "chip"),
                           (-24, -4, 1.2, 2, .8, "white"), (10, 17, 2, 1.2, .8, "chip"), (15, 17, 2, 1.2, .8, "white")]:
    eb.append(comp(EB, "c", x, y, w, h, z, m))
for k in range(8):
    eb.append(box("c", (-11 + k * 2.54, -1.5, 7.6), (0.8, 3, 0.8), "alu", 0, 1, EB))
merge(eb, "eb_parts")

# ---------------------------------------------------------------- bed
# Origin at the plate surface centre.

BED = node("bed", ROOT, (0, KY, NZ))
H = D["bed"]["half"]
pl = node("build_plate", BED, (0, 0, 0))
pts = round_poly([(-H, -H), (-62, -H), (-59, -H - 9), (59, -H - 9), (62, -H), (H, -H), (H, H), (-H, H)],
                 [4, 3, 4, 4, 3, 4, 4, 4], 4)
prism("plate", pts, 0.8, "pei", "XY", -0.8, 0.15, 1, 40, parent=pl)
prism("plate_grip", rrect(120, 9, 2.4, 4, 0, -H - 7), 6, "black", "XY", -5, 1, 3, 40, parent=pl)
# Bare steel at the cut edge of the sheet, and the corner guards at the rear.
edge = prism("plate_edge", pts, 0.5, "strip", "XY", -0.9, 0, parent=pl)
edge.scale = (1.0045, 1.0045, 1)
for sx_ in (-1, 1):
    cg = prism("plate_corner", round_poly([(sx_ * (H - 9), H + 1.6), (sx_ * (H + 1.6), H + 1.6), (sx_ * (H + 1.6), H - 9),
                                           (sx_ * (H - 1.5), H - 7), (sx_ * (H - 7), H - 1.5)], [1, 2.4, 1, 1, 1], 3), 2.2,
               "alu", "XY", -1.2, 0.3, 1, 40, parent=pl)
hp = node("heat_plate", BED, (0, 0, 0))
prism("heater", rrect(2 * H - 2, 2 * H - 2, 4, 4), 4, "heater", "XY", -4.9, 0.3, 1, 40, parent=hp)
hs_ = []
for x in (-98, 98):
    for y in (-98, 0, 98):
        hs_.append(screw_head((x, y, -1.75), 3.4, "Z", "alu", hp))
        hs_[-1].scale = (1, 1, 0.6)
merge(hs_, "heater_screws")
rim = prism("bed_rim", rrect(2 * H + 4, 2 * H + 4, 5, 5), 19, "bedrim", "XY", -20.4)
boolean(rim, [prism("c", rrect(2 * H + 0.6, 2 * H + 0.6, 4, 5), 40, "bedrim", "XY", -13),
              prism("c", rrect(2 * H - 24, 2 * H - 24, 10, 5), 60, "bedrim", "XY", -40)])
soften(rim, 0.6, 3, 40)
rim.parent = BED
arm = [box("bed_arms", (0, 0, -19), (150, 200, 3), "frame", 0.6, 2, BED)]
for sx_ in (-1, 1):
    y0 = -108.6 - KY
    arm += [box("a", (sx_ * 108, y0 - 6, -19), (90, 34, 3), "frame", 0.6, 2, BED),
            box("a", (sx_ * 154, y0 - 15, -17), (32, 58, 13), "black", 1.8, 3, BED),
            box("a", (sx_ * 134, y0 - 4, -11), (16, 24, 9), "black", 1, 2, BED),
            cyl("a", (sx_ * 153, -138.9 - KY, -20), 7.8, 28, "black", "Z", 28, 0.8, parent=BED),
            lathe("a", [(4.2, 0), (11, 0), (11, 3), (5.6, 3), (5.6, 12), (4.2, 12)], "black", 28,
                  (sx_ * 158, -108.6 - KY, -10.6), "Z", BED)]
    for q in (-8, 8):
        arm.append(screw_head((sx_ * 134, y0 - 4 + q, -6.5), 2.4, "Z", "alu", BED))
    # Arrow label towards the bed, 12 mm long.
    ax_, ay_ = sx_ * 144, y0 + 41
    arm.append(box("a", (sx_ * 146, y0 + 36, -10), (26, 24, 3), "black", 0.8, 2, BED))
    arm.append(prism("a", [(ax_ - sx_ * 6, ay_), (ax_, ay_ + 4.2), (ax_, ay_ + 1.9), (ax_ + sx_ * 6, ay_ + 1.9),
                           (ax_ + sx_ * 6, ay_ - 1.9), (ax_, ay_ - 1.9), (ax_, ay_ - 4.2)], 0.4, "yellow", "XY", -8.45, parent=BED))
yb = 113.1 - KY
arm += [box("a", (0, yb - 14, -19), (70, 40, 3), "frame", 0.6, 2, BED),
        box("a", (0, yb, -17), (72, 20, 13), "black", 1.8, 3, BED),
        lathe("a", [(4.2, 0), (11, 0), (11, 3), (5.6, 3), (5.6, 12), (4.2, 12)], "black", 28, (0, yb, -10.6), "Z", BED)]
for sx_ in (-1, 1):
    arm.append(cyl("a", (sx_ * 25, yb, -20), 7.8, 28, "black", "Z", 28, 0.8, parent=BED))
    arm.append(prism("a", [(sx_ * 10 - 3, yb - 14), (sx_ * 10 + 3, yb - 14), (sx_ * 10, yb - 19)], 0.4, "yellow", "XY", -5, parent=BED))
merge(arm, "bed_arms")

# Position of the levelling servo is not documented. It is drawn as a small
# arm at the rear of the bed frame and only shows the reported angle.
SV = node("servo", BED, (52, yb - 16, -10))
merge([box("servo_body", (0, 0, -6), (12, 23, 14), "blue", 0.8, 2, SV),
       box("s", (0, 0, -3), (12, 32, 2), "blue", 0.4, 1, SV),
       cyl("s", (0, -5, 2.5), 5, 4, "blue", "Z", 24, 0.4, parent=SV)], "servo_body")
SH = node("servo_horn", SV, (0, -5, 5.4))
merge([prism("horn", round_poly([(-3.4, -3.4), (3.4, -3.4), (1.8, 17), (-1.8, 17)], 1.7, 4), 1.6, "white", "XY", 0, 0.3, 1, 40, parent=SH),
       cyl("h", (0, 0, 1.4), 1.6, 1.4, "alu", "Z", 16, 0.2, parent=SH)], "horn")

# ---------------------------------------------------------------- electronics
# Board coordinates: u to the right and v up as seen from the rear.
# Component layout from photographs of FFP0286_Main_Board_V3.0.2 and
# FlashForge's rear teardown video "Replace the motherboard".

EL = node("electronics", ROOT)
MBD = node("mainboard", EL, (72, 160, 182))
# u,v,w -> x=-u, y=+w, z=v
MBD.rotation_euler = (math.pi / 2, 0, math.pi)
BWX, BWY = 124, 134
prism("mb_pcb", rrect(BWX, BWY, 3, 4), 1.6, "pcbblack", "XY", -0.8, parent=MBD)
ic(MBD, "soc_t113", -11, 36, 14, 14, 1.2, 26)
ic(MBD, "emmc", 12, 35, 11.5, 13, 1.0)
ic(MBD, "mcu_main", -16, -12, 14, 14, 1.2, 22)
ic(MBD, "wifi", -51, 2, 10.5, 12.5, 1.5, z0=1.7)
ic(MBD, "pmic", -36, 24, 6, 6, 0.9, 8)
ic(MBD, "max31856", 24, -4, 5, 4.4, 0.9, 6)
ic(MBD, "max31865", 24, -13, 5, 5, 0.9, 6)
for k, nm in enumerate(("tmc_x", "tmc_y", "tmc_z")):
    ic(MBD, nm, 31, 50 - k * 17, 5, 5, 0.9)
mb = []
# Blue Wi-Fi daughter-PCB with castellated silver edge pads and gold U.FL coaxial jack above it.
mb.append(comp(MBD, "mb_parts", -51, 2, 14, 16, 0.9, "blue", 0.1))
for kp in range(-3, 4):
    mb.append(comp(MBD, "wpad", -58.0, 2 + kp * 2.0, 0.6, 0.9, 0.5, "alu", 0, 0.8))
    mb.append(comp(MBD, "wpad", -44.0, 2 + kp * 2.0, 0.6, 0.9, 0.5, "alu", 0, 0.8))
mb.append(comp(MBD, "ufl_b", -56, 14, 3.2, 3.2, 0.5, "white", 0.05))
mb.append(cyl("ufl", (-56, 14, 1.5), 1.3, 1.1, "brass", "Z", 16, 0.1, parent=MBD))
mb.append(cyl("ufl_p", (-56, 14, 2.0), 0.45, 0.6, "alu", "Z", 12, 0, parent=MBD))
# Three 6-fin aluminum heatsinks over the TMC2209 stepper drivers, plus the
# fourth heatsink at bottom-centre over the bed MOSFET above BED-CON.
for hx, hy in ((31, 50), (31, 33), (31, 16), (14, -51)):
    mb.append(comp(MBD, "htape", hx, hy, 8.8, 8.8, 0.3, "black", 0, 1.6))
    mb.append(comp(MBD, "hs", hx, hy, 9.2, 9.2, 1.5, "sink", 0.15, 1.9))
    for q in range(6):
        mb.append(comp(MBD, "f", hx - 3.75 + q * 1.5, hy, 0.65, 9.2, 4.6, "sink", 0.08, 3.3))
# Flat white PN/SN barcode label pad in the centre of the PCB.
mb.append(comp(MBD, "pnsn", 1, 6, 8, 22, 0.14, "white", 0))
# Supporting ICs: Ethernet PHY QFN (top-centre-right), USB hub/ESD, SOIC-8 op-amps/buffers,
# and 3 silver-lid SMD crystal oscillators (near T113, N32G455, Ethernet PHY).
for (qx, qy, qw, qh) in ((8, 56, 5.5, 5.5), (-34, 48, 4.5, 4.5), (46, 12, 4.2, 8.5),
                         (-24, 10, 4.2, 5.2), (18, -36, 4.0, 5.0)):
    mb.append(comp(MBD, "qfn", qx, qy, qw, qh, 0.9, "chip", 0.12))
for (cx_, cy_) in ((-22, 42), (-4, -18), (15, 54)):
    mb.append(comp(MBD, "xtal", cx_, cy_, 3.2, 2.5, 0.7, "alu", 0.08))
    mb.append(comp(MBD, "xtalb", cx_, cy_, 3.4, 2.7, 0.25, "chip", 0))
# Four shielded grey SMD power inductors (470 12x12, 150 7x7, two 470 7x7) with silver solder tabs.
for (lx, ly, lw, lh, lz) in ((34, -9, 12, 12, 6.2), (12, -32, 7.4, 7.4, 4.2),
                             (-36, -54, 7.4, 7.4, 4.2), (-20, -54, 7.4, 7.4, 4.2)):
    mb.append(comp(MBD, "indp", lx, ly, lw + 1.0, lh * 0.55, 0.45, "alu", 0))
    mb.append(comp(MBD, "ind", lx, ly, lw, lh, lz, "toolgrey", 0.8))
# Four D2PAK/TO-252 power MOSFETs in a neat row along the bottom-left.
for mx in (-36, -25, -14, -3):
    mb.append(comp(MBD, "mos", mx, -42, 6.5, 6.2, 2.2, "chip", 0.2))
    mb.append(comp(MBD, "mtab", mx, -38.4, 5.4, 2.0, 0.6, "alu", 0))
    for leg in (-2.2, 2.2):
        mb.append(comp(MBD, "mleg", mx + leg, -46.2, 0.85, 2.4, 0.5, "alu", 0))
# Pin headers & debug pads (USB, USB0, Debug, SWD, ISP, DC24 unpopulated through-hole rings).
for (px, py, n_, horiz) in ((-53, 22, 5, True), (12, 20, 5, True), (56, -17, 4, False),
                            (-4, -14, 3, False), (-28, -26, 4, False)):
    for q in range(n_):
        t = (q - (n_ - 1) / 2) * 2.54
        ux, uy = px + (t if horiz else 0), py + (0 if horiz else t)
        mb.append(cyl("th", (ux, uy, 0.86), 1.0, 0.14, "brass", "Z", 12, 0, parent=MBD))
        mb.append(cyl("thh", (ux, uy, 0.90), 0.45, 0.18, "black", "Z", 10, 0, parent=MBD))


def jst_connector(x, y, w, h, z, mat, horiz=False):
    """Shrouded JST/VH header with recessed cavity walls and silver pins inside."""
    wt = 1.0
    # Solid base floor + 4 perimeter shroud walls so it looks hollow and realistic.
    mb.append(comp(MBD, "cb", x, y, w, h, 1.8, mat, 0.15))
    mb.append(comp(MBD, "cw", x, y + (h - wt) / 2, w, wt, z - 1.4, mat, 0.12, 2.2))
    mb.append(comp(MBD, "cw", x, y - (h - wt) / 2, w, wt, z - 1.4, mat, 0.12, 2.2))
    mb.append(comp(MBD, "cw", x + (w - wt) / 2, y, wt, h, z - 1.4, mat, 0.12, 2.2))
    mb.append(comp(MBD, "cw", x - (w - wt) / 2, y, wt, h, z - 1.4, mat, 0.12, 2.2))
    span = max(w, h) - 3.0
    n_ = max(2, int(round(span / 2.5)) + 1)
    for q in range(n_):
        t = (q - (n_ - 1) / 2) * (span / max(1, n_ - 1))
        px = x + (t if horiz else 0)
        py = y + (0 if horiz else t)
        mb.append(box("pin", (px, py, 2.4 + (z - 2.6) / 2), (0.65, 0.65, z - 2.4), "alu", 0, 1, MBD))


# Edge connectors matching FFP0286_Main_Board_V3.0.2 (exact colours, sizes and orientations).
for (x, y, w, h, z, m, hz) in [
        (56, 52, 8.5, 13, 9, "yellow", False), (56, 36, 8.5, 13, 9, "blue", False), (56, 20, 8.5, 13, 9, "red", False),
        (56, 1, 8.5, 19, 9.5, "white", False), (56, -36, 9, 15.5, 10.5, "white", False),
        (-11, 60, 16, 7.5, 6.0, "white", True),
        (-56, -46, 7.5, 10, 7.5, "white", False), (-56, -58, 7.5, 9, 7.5, "red", False),
        (-45, -57, 9, 7.5, 7.5, "yellow", True), (-37, -62, 13, 7, 7.5, "white", True),
        (-24, -62, 9, 7, 7.5, "chip", True), (12, -62, 36, 6.2, 6.4, "white", True)]:
    jst_connector(x, y, w, h, z, m, hz)
# Tall vertical LCD FPC ZIF connector with dark brown/black flip actuator bar.
mb.append(comp(MBD, "lcd_zif", -55, 46, 5.2, 25, 3.0, "white", 0.2))
mb.append(comp(MBD, "lcd_act", -53.2, 46, 1.8, 23.4, 1.4, "chip", 0.1, 3.0))
# SMD aluminum electrolytic capacitors with black square base plates, silver tabs,
# polarity stripe, K-vent top cross, and sculpted white silicone glue blobs.
for (x, y, r, h, glue) in [
        (35, -22, 5, 10.5, True), (34, -54, 5, 10.5, True),
        (2, -26, 4, 8, True), (-1, -35, 4, 8, True), (10, -23, 4, 8, True), (20, -23, 4, 8, True),
        (-46, 32, 4, 8, True), (-38, -2, 4, 8, True), (-8, 10, 3.4, 6.2, False), (46, 3, 3.4, 6.2, False)]:
    mb.append(comp(MBD, "cbase", x, y, r * 2.08, r * 2.08, 0.7, "chip", 0.1))
    mb.append(comp(MBD, "ctab", x, y, r * 2.35, r * 0.45, 0.3, "alu", 0))
    if glue:
        mb.append(cyl("gl", (x + r * 0.35, y - r * 0.25, 1.5), r * 0.85, 1.4, "white", "Z", 16, 0.5, parent=MBD))
    mb.append(lathe("cap", [(0, h), (r - 0.7, h), (r, h - 0.6), (r, 0.6), (r + 0.2, 0.5), (r + 0.2, 0), (0, 0)],
                    "alu", 24, (x, y, 1.4), "Z", MBD))
    mb.append(box("k", (x - r * 0.55, y, 1.42 + h), (r * 0.68, r * 1.05, 0.12), "chip", 0, 1, MBD))
# Standing copper-wound toroidal choke at bottom-right beside DC24V (amber glue bed + ferrite core + 18 copper turns).
mb.append(comp(MBD, "chglue", 38, -38, 13, 6.5, 1.1, "tape", 0.3))
tor = lathe("choke", [(5.6 + 2.4 * math.cos(2 * math.pi * k / 12), 2.4 * math.sin(2 * math.pi * k / 12)) for k in range(13)],
            "chip", 36, (38, -38, 9.2), "Y", MBD)
wnd = [tor]
for k in range(18):
    a = 2 * math.pi * k / 19
    pp = []
    for q in range(9):
        t = 2 * math.pi * q / 8
        rr = 5.6 + 3.0 * math.cos(t)
        aa = a + 0.04 * math.sin(t)
        pp.append((38 + rr * math.cos(aa), -38 + 3.0 * math.sin(t), 9.2 + rr * math.sin(aa)))
    wnd.append(tube("w", pp, 0.56, "copper", 6, MBD))
mb += wnd
bz = lathe("buzzer", [(0, 5.4), (1.2, 5.4), (1.2, 4.6), (1.3, 6), (5.6, 6), (6, 5.5), (6, 0), (0, 0)], "chip", 32, (-38, -16, 0.8), "Z", MBD)
mb.append(bz)
# Structured banks of SMD resistors, tan ceramic capacitors, and tiny SOT-23 transistors
# aligned to real PCB functional zones (LCD bus, motor drivers, SoC/MCU decoupling, MOSFET gates).
import random
rnd = random.Random(7)
keep = [(-11, 36, 12), (12, 35, 11), (-16, -12, 12), (-51, 2, 12), (-38, -16, 8), (38, -38, 12),
        (31, 33, 25), (14, -51, 9), (1, 6, 13), (34, -9, 10), (12, -32, 7), (24, -9, 8),
        (56, 0, 10), (-55, 46, 14), (-11, 60, 10), (12, -62, 20), (-20, -42, 20),
        (35, -22, 7), (34, -54, 7), (8, 56, 5), (-46, 32, 6), (-38, -2, 6)]
# Parallel resistor arrays along LCD FPC and motor driver outputs (prominent in real photo).
for ky in range(8):
    mb.append(comp(MBD, "ra", -44, 58 - ky * 3.2, 3.0, 1.4, 0.5, "chip", 0))
    mb.append(comp(MBD, "rb", -39, 58 - ky * 3.2, 1.6, 0.8, 0.5, "copper", 0))
for driver_y in (50, 33, 16):
    for q in range(4):
        mb.append(comp(MBD, "mr", 44, driver_y - 5 + q * 3.2, 2.0, 1.2, 0.5, "chip", 0))
        mb.append(comp(MBD, "mc", 47.5, driver_y - 5 + q * 3.2, 1.6, 0.9, 0.5, "copper", 0))
cnt = 0
while cnt < 300:
    x, y = rnd.uniform(-58, 49), rnd.uniform(-56, 62)
    if any(math.hypot(x - a, y - q) < r for a, q, r in keep):
        continue
    x, y = round(x / 1.6) * 1.6, round(y / 1.6) * 1.6
    s_ = rnd.choice(((1.6, 0.8, 0.5), (1.0, 0.5, 0.4), (2.0, 1.25, 0.65)))
    w, h = (s_[0], s_[1]) if rnd.random() < 0.6 else (s_[1], s_[0])
    mb.append(comp(MBD, "r", x, y, w, h, s_[2], rnd.choice(("chip", "chip", "copper", "copper", "alu")), 0))
    cnt += 1
merge(mb, "mb_parts")
for q in ((-52, 61), (56, 61), (-52, -61), (56, -61)):
    cyl("pad", (q[0], q[1], 0.85), 3.6, 0.12, "brass", "Z", 20, 0, parent=MBD)
    screw_head((q[0], q[1], 0.9), 2.6, "Z", "alu", MBD)

# Power supply: 350 W 24 V unit on the right as viewed from the rear (-X).
# Fan grille and rotor at local (15, *, 61) -> world (-73, *, 226), aligned
# directly behind the rear cover's round PSU grille at (-73, 226).
PSU = node("psu", EL, (-88, 162.5, 165))
pc = box("psu_case", (0, 0, 0), (115, 48, 215), "psu", 1.2, 2)
vc = []
# Real stamped PSU fan grille: two concentric rings of rounded arc slots around a solid centre boss.
for ring, n_, w_, h_ in ((12.5, 6, 8.2, 5.2), (21.5, 10, 9.6, 5.6)):
    for k in range(n_):
        a = 2 * math.pi * k / n_ + (0.26 if ring > 15 else 0)
        o = prism("c", rrect(w_, h_, 2.4, 4), 8, "psu", "XZ", 20)
        o.matrix_world = Matrix.Translation((15, 0, 61)) @ Matrix.Rotation(-a, 4, "Y") @ Matrix.Translation((0, 0, ring))
        vc.append(o)
# Lower twin banks of 4 horizontal ventilation slots (punched into a dark recess so they have real depth).
for k in range(2):
    for q in range(4):
        vc.append(box("c", (-28 + k * 52, 24, -38 - q * 7), (34, 8, 2.8), "psu", 1.2, 2))
boolean(pc, vc)
# Room for the fan behind the grille and dark interior behind the lower vents.
boolean(pc, [cyl("c", (15, 14.6, 61), 28, 14.8, "black", "Y", 40),
             box("c", (-2, 16, -48.5), (96, 12, 34), "black", 0)])
soften(pc, 0.35, 1, 45)
pc.parent = PSU
cyl("psu_back", (15, 8, 61), 27.6, 1, "black", "Y", 40, parent=PSU)
box("psu_vent_bg", (-2, 10, -48.5), (95, 1, 33), "black", 0, 1, PSU)
PF = node("psu_rotor", PSU, (15, 17, 61))
rotor(PF, 26, 11, 8, 9, "Y", squirrel=False)
# Terminal barrier strip with molded dividers, silver Phillips screws, insulated crimp fork lugs,
# and mounting screws around the PSU grille.
ps = [box("psu_term", (0, 14, -101), (108, 18, 13), "black", 0.8, 2, PSU),
      box("t", (0, 24.2, -72), (86, 0.3, 18), "label", 0, 1, PSU),
      screw_head((-7, 24.1, 83), 2.5, "Y", "alu", PSU),
      screw_head((37, 24.1, 39), 2.5, "Y", "alu", PSU),
      screw_head((-52, 24.1, 98), 2.3, "Y", "alu", PSU),
      screw_head((52, 24.1, 98), 2.3, "Y", "alu", PSU)]
for k in range(10):
    ps.append(box("div", (-51.75 + k * 11.5, 22.5, -101), (1.8, 7.5, 13), "black", 0.2, 1, PSU))
for k in range(9):
    tx = -46 + k * 11.5
    ps.append(screw_head((tx, 23.4, -100.5), 3.1, "Y", "alu", PSU))
    lug_mat = "red" if k >= 6 else ("black" if k >= 3 else ("yellow" if k == 2 else ("blue" if k == 1 else "red")))
    ps.append(box("lug", (tx, 23.0, -107.5), (4.6, 3.2, 7.0), lug_mat, 0.6, 1, PSU))
merge(ps, "psu_term")

# Wiring looms between supply, mainboard, exhaust fan, Z motor, and upper XY motors
# (wide ribbed BED-CON ribbon, LCD/Ethernet ribbons, U.FL Wi-Fi coax, white heat-shrink sleeves,
# and heavy 24V power wires routed into the PSU screw terminals).
loom = []
rn = random.Random(3)
# Heavy red + black 24V power leads from mainboard DC24V (world x=16, z=146) to PSU terminals.
for k, (m, pz) in enumerate((("red", -36), ("red", -48), ("wire", -60), ("wire", -72))):
    loom.append(tube("pwr", [(16, 171, 148 - k * 2.5), (6, 178, 138 - k * 2), (2, 177, 88),
                             (pz, 180, 66), (pz, 185, 58)], 1.35, m, 8, EL))
# Motor & extruder harnesses from right-edge mainboard plugs with white heat-shrink tags.
for k in range(8):
    m = ("yellow", "blue", "red", "white", "wire", "red", "yellow", "blue")[k % 8]
    x0 = 7 + rn.uniform(-2.5, 2.5)
    loom.append(tube("loom", [(16, 170 + rn.uniform(-1.5, 1.5), 234 - k * 11), (x0, 177, 224 - k * 11),
                              (x0 - 3 + k * 0.5, 175, 154 - k * 6), (x0 - 8, 173, 94), (-22 - k * 6, 178, 66)],
                     0.8, m, 6, EL))
for wz in (220, 202, 184):
    loom.append(cyl("slv", (9.5, 178, wz), 2.5, 13, "white", "Z", 12, 0.4, parent=EL))
# Wide black ribbed ribbon cable exiting BED-CON at the bottom of the mainboard (world x=60, z=118).
loom.append(box("bed_rib", (60, 170, 110), (35, 1.6, 22), "wire", 0.3, 1, EL))
for kr in range(9):
    loom.append(box("br", (44.5 + kr * 3.8, 171.0, 110), (1.0, 0.4, 21), "black", 0, 1, EL))
# Flat LCD ribbon exiting top-left of mainboard (world x=127, z=228) and curving into left channel.
loom.append(tube("lcd_c", [(127, 165, 228), (138, 168, 226), (144, 164, 210), (146, 152, 180)], 1.1, "wire", 6, EL))
# Black Wi-Fi coaxial antenna cable from gold U.FL jack (world x=128, z=196) up left channel.
loom.append(tube("coax", [(128, 163, 196), (138, 166, 202), (143, 168, 240), (145, 162, 290)], 0.55, "black", 6, EL))
# Twisted red/black fan lead from lower-left exhaust fan (125, 176, 63) up to mainboard bottom-left plugs.
for off_, m in ((0, "red"), (1.2, "wire")):
    loom.append(tube("efan", [(125 + off_, 173, 88), (126 + off_, 173, 108), (128 + off_, 169, 124)], 0.6, m, 6, EL))
# Upper XY motor cables routed neatly along the upper bay to the mainboard.
for k in range(4):
    m = ("red", "blue", "yellow", "wire")[k]
    loom.append(tube("l", [(-126, 172 + k * 0.8, 298), (-95, 175 + k * 0.8, 286), (-36, 170 + k * 0.8, 280),
                           (4, 175 + k * 0.8, 264), (16, 171, 234 - k * 2)], 0.7, m, 6, EL))
    loom.append(tube("l", [(126, 172 + k * 0.8, 298), (96, 174 + k * 0.8, 286), (16, 175 + k * 0.8, 262),
                           (12, 175 + k * 0.8, 244), (16, 171, 234 - k * 2)], 0.7, m, 6, EL))
merge(loom, "loom")

# ---------------------------------------------------------------- filament path

sp = D["spool"]
SH_ = node("spool_holder", ROOT, (sp["x"], R, sp["z"]))
merge([box("holder", (0, 3, 0), (60, 6, 26), "black", 1.4, 2, SH_),
       box("h", (0, 40, 8), (44, 76, 5), "black", 1.4, 2, SH_),
       box("h", (0, 40, 1), (5, 76, 12), "black", 1, 2, SH_),
       box("h", (0, 77, 14), (44, 4, 18), "black", 1.4, 2, SH_)], "holder")
SPG = node("spool", SH_, (0, sp["y"] - R, -12))
fl = []
for s_ in (-1, 1):
    prof = [(26, 0), (100, 0), (100.4, 0.8), (100, 2.6), (97, 3), (26, 3), (26, 0)]
    rim_ = lathe("spool_mesh", [(r, s_ * z) for r, z in prof], "black", 72, (0, s_ * (sp["width"] / 2 - 2), 0), "Y")
    wins = []
    for k in range(6):
        a0 = math.pi / 3 * k + 0.10
        a1 = math.pi / 3 * (k + 1) - 0.10
        pts = [(88 * math.cos(a0 + (a1 - a0) * q / 8), 88 * math.sin(a0 + (a1 - a0) * q / 8)) for q in range(9)]
        pts += [(38 * math.cos(a1 - (a1 - a0) * q / 5), 38 * math.sin(a1 - (a1 - a0) * q / 5)) for q in range(6)]
        wins.append(prism("c", round_poly(pts, 3, 3), 20, "black", "XZ", s_ * sp["width"] / 2 - 10))
    boolean(rim_, wins)
    soften(rim_, 0.5, 2, 40)
    fl.append(rim_)
fl.append(lathe("s", [(26, -30), (30, -30), (30, 30), (26, 30), (26, -30)], "black", 48, (0, 0, 0), "Y"))
sm = merge(fl, "spool_mesh")
sm.parent = SPG
# The page draws the filament (../turns.ts). Here it only shades the spool in the bake, and goes before the export.
rr = sp["wind"] - 1.2
lathe("spool_wind", [(30, -28.9), (rr, -28.9), (rr, 28.9), (30, 28.9)], "filament", 72, (0, 0, 0), "Y", SPG)

FSN = node("filament_sensor", ROOT, (150, 168, 424))
merge([box("fsensor", (0, 0, 4), (30, 22, 16), "black", 1.6, 3, FSN),
       cyl("f", (0, 14, 4), 4.4, 8, "black", "Y", 24, 0.6, parent=FSN),
       cyl("f", (-17, 0, 4), 4.4, 8, "black", "X", 24, 0.6, parent=FSN)], "fsensor")
# White inlet tube at the rear edge of the cover.
merge([tube("inlet_tube", [(150, 183, 428), (151, 196, 427), (153.5, 209, 421), (159, 218, 406), (167.5, 220, 387)], 2.6, "white", 12, ROOT),
       cyl("i", (151, 193.4, 427), 5, 3, "black", "Y", 24, 0.6)], "inlet_tube")
CM = node("chain_mount", ROOT, tuple(D["chain"]["anchor"]))
mt = [box("chain_bracket", (12, 1, -8.6), (34, 17, 1.8), "frame", 0.5, 2, CM),
      box("c", (9, 0, 0), (12, 12, 15), "chain", 1, 2, CM),
      screw_head((24, 0, -7.8), 2.7, "Z", "alu", CM)]
merge(mt, "chain_bracket").rotation_euler.z = math.radians(D["chain"]["anchorTurn"])

# One drag chain link, instanced by the page. Origin at the first pin, the next
# pin at +X. The round end of each plate lies over the tongue of the next link.
LK = node("chain_link", ROOT)
P_, W_, H_ = C_["pitch"], C_["halfWidth"] - 0.2, C_["halfHeight"]
lk = []
a0 = math.asin(W_ / (W_ + 0.5))
back = [((W_ + 0.5) * math.cos(a0 - 2 * a0 * k / 8), (W_ + 0.5) * math.sin(a0 - 2 * a0 * k / 8)) for k in range(9)]
nose = [(P_ + W_ * math.cos(math.radians(-90 + 15 * k)), W_ * math.sin(math.radians(-90 + 15 * k))) for k in range(13)]
for s_ in (-1, 1):
    lk.append(prism("link", back + nose, 1.5, "chain", "XY", H_ - 1.5 if s_ > 0 else -H_, 0.35, 2, 50, parent=LK))
    lk.append(prism("l", rrect(15, 2 * W_ - 1.6, 5, 5, 2.4, 0), 1.3, "chain", "XY",
                    H_ - 2.9 if s_ > 0 else -H_ + 1.6, 0.2, 1, 50, parent=LK))
    lk.append(cyl("l", (P_, 0, s_ * (H_ + 0.05)), 1.9, 0.5, "chain", "Z", 16, 0.15, parent=LK))
    lk.append(box("l", (P_ * 0.52, 0, s_ * (H_ + 0.02)), (0.9, 2.4, 0.3), "chain", 0.1, 1, LK))
    lk.append(box("l", (P_ * 0.5 + 0.6, s_ * (W_ - 0.7), 0), (6.4, 1.3, 2 * H_ - 4.4), "chain", 0.3, 1, LK))
merge(lk, "link")

# ---------------------------------------------------------------- finish

def tidy(me):
    """Cuts next to bevels leave strips 0.03 mm wide and up to 380 mm long. Drawn
    by software, single pixels of them come out at a wrong depth, in front of
    everything."""
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=0.06)
    bm.to_mesh(me)
    bm.free()


bpy.context.view_layer.update()
for o in list(bpy.data.objects):
    if o.type != "MESH":
        continue
    me = o.data
    tidy(me)
    for p in me.polygons:
        p.use_smooth = True
    me.set_sharp_from_angle(angle=math.radians(38))
    mod = o.modifiers.new("n", "WEIGHTED_NORMAL")
    mod.keep_sharp = True
    mod.weight = 80
    # After the normals, which go by the size of a face.
    mod = o.modifiers.new("t", "TRIANGULATE")
    mod.min_vertices = 5
    mod.ngon_method = "BEAUTY"
    mod.keep_custom_normals = True
tris = 0
for o in bpy.data.objects:
    if o.type == "MESH":
        o.data.calc_loop_triangles()
        tris += len(o.data.loop_triangles)
print("BUILD objects", len(bpy.data.objects), "tris", tris)

# ---------------------------------------------------------------- AO bake

NO_AO = {"filter_paper", "door_band", "door_glass", "lid_glass", "lcd", "led_bar", "screen_glass", "link", "loom", "strip"}


def under(o, names):
    while o:
        if o.name in names:
            return True
        o = o.parent
    return False


# Roots, size of the map, and the space between two faces in it. The bed is one
# large light face among dark ones, and is seen from afar.
GROUPS = {
    "tool": ({"toolhead"}, 1024, 0.0015),
    "bed": ({"bed"}, 1024, 0.004),
    "elec": ({"electronics"}, 1024, 0.0015),
    "body": ({"printer"}, 2048, 0.0015),
}


# Turns with the drag chain, so it may not leave its shade on the head.
TURNING = {"strap"}
# Baked at twice the size with a quarter of the rays: faces narrower than a texel get a value of their own.
FINER = 2


def bake_ao(img, objs):
    """Occlusion of `objs` as rows of RGBA, at the size of the map. Alpha is 1 where a face lies.

    Blender bakes object by object, and its own margin would lie over the faces
    of the objects before."""
    turning = [o for o in objs if o.name.split(".")[0] in TURNING]
    # The spool turns under its holder: it shades the panel, but takes no shade that would turn with it.
    spool = [o for o in objs if under(o, {"spool"})]
    rest = [o for o in objs if o not in turning and o not in spool]
    for batch, seen in ((rest, rest + spool), (turning, turning), (spool, spool)):
        if not batch:
            continue
        for o in objs:
            o.hide_render = o not in seen
            o.select_set(o in batch)
        bpy.context.view_layer.objects.active = batch[0]
        bpy.ops.object.bake(type="AO", margin=0, use_clear=False)
    for o in objs:
        o.hide_render = False
    w, h = (n // FINER for n in img.size)
    px = np.empty(img.size[0] * img.size[1] * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(h, FINER, w, FINER, 4)
    have = px[..., 3:] > 0.5
    n = have.sum((1, 3))
    out = ((px * have).sum((1, 3)) / np.maximum(n, 1)).astype(np.float32)
    out[..., 3:] = n > 0
    return out


def fill_margin(px, reach=16):
    """Continue the faces into the free space around them, half way to the next one. The rest is white."""
    have = np.pad(px[..., 3] > 0.5, 1)
    c = np.pad(px[..., :3], ((1, 1), (1, 1), (0, 0))) * have[..., None]
    for _ in range(reach):
        n = np.zeros(have.shape, dtype=np.float32)
        near = np.zeros_like(c)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                n += np.roll(have, (dy, dx), (0, 1))
                near += np.roll(c, (dy, dx), (0, 1))
        new = ~have & (n > 0)
        new[0] = new[-1] = new[:, 0] = new[:, -1] = False
        c[new] = near[new] / n[new][:, None]
        have |= new
    c[~have] = 1
    px[..., :3] = c[1:-1, 1:-1]
    px[..., 3] = 1


def prepare_uv(objs, margin):
    for o in bpy.data.objects:
        o.select_set(False)
    for o in objs:
        if not o.data.uv_layers:
            o.data.uv_layers.new(name="UVMap")
        ao = o.data.uv_layers.new(name="AO")
        o.data.uv_layers.active = ao
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    # Islands come out at true scale. Averaging them again would blow up the
    # zero-area slivers that boolean cuts leave.
    bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.0, area_weight=0.6,
                             correct_aspect=True, scale_to_bounds=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    for o in objs:
        if o.name == "spool_wind":
            for v in o.data.uv_layers["AO"].data:
                v.uv *= 0.02
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.pack_islands(margin=margin, rotate=True, shape_method="AABB")
    bpy.ops.object.mode_set(mode="OBJECT")


if BAKE:
    for m in bpy.data.materials:
        m.use_nodes = True
    SCENE.render.engine = "CYCLES"
    SCENE.cycles.samples = 48 // FINER ** 2
    SCENE.cycles.device = "CPU"
    SCENE.render.threads_mode = "FIXED"
    SCENE.render.threads = 4
    if SCENE.world is None:
        SCENE.world = bpy.data.worlds.new("w")
    SCENE.world.light_settings.distance = 90
    SCENE.render.bake.use_clear = False
    taken = set()
    glassy = [o for o in bpy.data.objects if o.name in {"door_glass", "lid_glass", "door_band", "link"}]
    for o in glassy:
        o.hide_render = True
    for g, (roots, size, margin) in GROUPS.items():
        objs = [o for o in bpy.data.objects if o.type == "MESH" and o not in taken
                and under(o, roots) and o.name.split(".")[0] not in NO_AO and not o.name.endswith("_top")]
        taken.update(objs)
        prepare_uv(objs, margin)
        img = bpy.data.images.new("bake-" + g, size * FINER, size * FINER, alpha=True)
        img.colorspace_settings.name = "Non-Color"
        img.generated_color = (1, 1, 1, 0)
        for m in bpy.data.materials:
            nt = m.node_tree
            t = nt.nodes.get("AOT") or nt.nodes.new("ShaderNodeTexImage")
            t.name = "AOT"
            t.image = img
            nt.nodes.active = t
        # Parts that move against each other must not shade each other.
        hidden = []
        for o in bpy.data.objects:
            if o.type == "MESH" and o not in objs and not o.hide_render:
                o.hide_render = True
                hidden.append(o)
        reuse = os.path.join(OUT, f"ao-{g}.png")
        if REUSE and os.path.exists(reuse):
            # UV layout is deterministic, so an earlier bake still fits.
            for o in hidden:
                o.hide_render = False
            for o in objs:
                o["ao"] = g
            continue
        px = bake_ao(img, objs)
        if g == "body":
            # Green: how much of the room a point sees. The chamber sees little.
            SCENE.world.light_settings.distance = 4000
            px[..., 1] = bake_ao(img, objs)[..., 0]
            SCENE.world.light_settings.distance = 90
            px[..., 2] = 0
        fill_margin(px)
        img = bpy.data.images.new("ao-" + g, size, size, alpha=False)
        img.colorspace_settings.name = "Non-Color"
        img.pixels.foreach_set(px.ravel())
        for o in hidden:
            o.hide_render = False
        img.filepath_raw = os.path.join(OUT, f"ao-{g}.png")
        img.file_format = "PNG"
        img.save()
        for o in objs:
            o["ao"] = g
        print("BAKED", g, len(objs))
    # Contact shadow on the table, 1400 mm square.
    bm = bmesh.new()
    bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=700, calc_uvs=True)
    gnd = from_bm(bm, "ground", "white", None, (0, 0, 0))
    if not gnd.data.uv_layers:
        u = gnd.data.uv_layers.new(name="UVMap")
        for lp in gnd.data.loops:
            v = gnd.data.vertices[lp.vertex_index].co
            u.data[lp.index].uv = (v.x / 1400 + 0.5, v.y / 1400 + 0.5)
    img = bpy.data.images.new("ao-ground", 512, 512, alpha=False)
    img.colorspace_settings.name = "Non-Color"
    for m in bpy.data.materials:
        m.node_tree.nodes["AOT"].image = img
    for o in bpy.data.objects:
        o.select_set(o == gnd)
    bpy.context.view_layer.objects.active = gnd
    SCENE.world.light_settings.distance = 900
    SCENE.cycles.samples = 96
    bpy.ops.object.bake(type="AO", margin=2, use_clear=True)
    img.filepath_raw = os.path.join(OUT, "ao-ground.png")
    img.file_format = "PNG"
    img.save()
    kill(gnd)
    for m in bpy.data.materials:
        t = m.node_tree.nodes.get("AOT")
        if t:
            m.node_tree.nodes.remove(t)
    for o in glassy:
        o.hide_render = False

os.makedirs(OUT, exist_ok=True)
bpy.data.objects.remove(bpy.data.objects["spool_wind"])
bpy.ops.export_scene.gltf(filepath=os.path.join(OUT, "printer-raw.glb"), export_format="GLB",
                          export_yup=True, export_apply=True, export_extras=True, export_animations=False,
                          export_skins=False, export_morph=False, export_texcoords=True, export_normals=True,
                          export_materials="EXPORT", export_cameras=False, export_lights=False)
print("DONE", os.path.getsize(os.path.join(OUT, "printer-raw.glb")))
