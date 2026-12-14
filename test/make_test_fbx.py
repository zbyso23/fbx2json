#!/usr/bin/env python3
"""Generates an ASCII FBX 7.4 test file that exercises the converter on things Mixamo files do not:
Z-up axes, centimetre units, a non-bone parent (Armature) with its own transform, a skeleton without
any mesh ("Without Skin"), two animation stacks and irregular (non per-frame) key times.

It also writes the expected world-space joint positions, computed here independently of three.js,
in the converter's target space (right-handed, +Y up, metres). test/verify.mjs compares the
converter's JSON against them.

usage: python3 make_test_fbx.py OUT.fbx OUT_expected.json
"""
import json, math, sys

TICKS = 46186158000  # FBX time units per second

# name, parent, Lcl Translation (cm, Z-up), Lcl Rotation (deg, XYZ order), type
NODES = [
    ("Armature", None, (10, 5, 0), (0, 0, 30), "Null"),
    ("Hips", "Armature", (0, 0, 95), (0, 0, 0), "LimbNode"),
    ("Spine", "Hips", (0, 0, 20), (5, 0, 0), "LimbNode"),
    ("Head", "Spine", (0, 2, 40), (0, 0, 0), "LimbNode"),
    ("UpLeg.L", "Hips", (10, 0, -5), (0, 0, 0), "LimbNode"),
    ("Leg.L", "UpLeg.L", (0, 0, -45), (0, 0, 0), "LimbNode"),
    ("Foot.L", "Leg.L", (0, 0, -42), (0, 0, 0), "LimbNode"),
    ("UpLeg.R", "Hips", (-10, 0, -5), (0, 0, 0), "LimbNode"),
    ("Leg.R", "UpLeg.R", (0, 0, -45), (0, 0, 0), "LimbNode"),
]
IDS = {n[0]: 1000 + i for i, n in enumerate(NODES)}

def walk_keys():
    """Clip 1 'Walk': 30 fps, 1 s, Hips moves forward (-Y is front in this Z-up file) and bobs, legs swing."""
    times = [i / 30 for i in range(31)]
    k = {}
    k[("Hips", "T")] = (times, [(0, -120 * t, 95 + 3 * math.sin(t * 4 * math.pi)) for t in times])
    k[("Hips", "R")] = (times, [(0, 0, 8 * math.sin(t * 2 * math.pi)) for t in times])
    k[("UpLeg.L", "R")] = (times, [(35 * math.sin(t * 2 * math.pi), 0, 4) for t in times])
    k[("UpLeg.R", "R")] = (times, [(-35 * math.sin(t * 2 * math.pi), 0, -4) for t in times])
    k[("Leg.L", "R")] = (times, [(-20 - 20 * math.cos(t * 2 * math.pi), 0, 0) for t in times])
    k[("Spine", "R")] = (times, [(5, 10 * math.sin(t * 2 * math.pi), 0) for t in times])
    return k

def wave_keys():
    """Clip 2 'Wave': irregular key times, a rotation beyond 180 deg, a scale channel."""
    t = [0, 0.25, 0.9, 1.5]
    k = {}
    k[("Spine", "R")] = (t, [(5, 0, 0), (5, 0, 60), (5, 0, 150), (5, 0, 200)])
    k[("Head", "R")] = (t[:3], [(0, 0, 0), (20, 0, 0), (-15, 10, 0)])
    k[("Head", "S")] = (t[:3], [(1, 1, 1), (1.2, 1.2, 1.2), (1, 1, 1)])
    return k

CLIPS = [("Walk", walk_keys()), ("Wave", wave_keys())]

# ---------------------------------------------------------------- math (column vectors, 4x4)
def mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]
def trans(t):
    return [[1, 0, 0, t[0]], [0, 1, 0, t[1]], [0, 0, 1, t[2]], [0, 0, 0, 1]]
def scale(s):
    return [[s[0], 0, 0, 0], [0, s[1], 0, 0], [0, 0, s[2], 0], [0, 0, 0, 1]]
def rx(a):
    c, s = math.cos(a), math.sin(a); return [[1, 0, 0, 0], [0, c, -s, 0], [0, s, c, 0], [0, 0, 0, 1]]
def ry(a):
    c, s = math.cos(a), math.sin(a); return [[c, 0, s, 0], [0, 1, 0, 0], [-s, 0, c, 0], [0, 0, 0, 1]]
def rz(a):
    c, s = math.cos(a), math.sin(a); return [[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
def euler_xyz(d):  # FBX eEulerXYZ: X applied first -> R = Rz * Ry * Rx
    r = [math.radians(v) for v in d]
    return mat_mul(rz(r[2]), mat_mul(ry(r[1]), rx(r[0])))

def local(name, clip, ti):
    node = next(n for n in NODES if n[0] == name)
    t, r, s = node[2], node[3], (1, 1, 1)
    keys = clip[1]
    for ch in ("T", "R", "S"):
        if (name, ch) in keys:
            kt, kv = keys[(name, ch)]
            # value at this clip time: exact key if present, else the channel holds its last/first key
            tt = clip_times(clip)[ti]
            idx = max([i for i, x in enumerate(kt) if x <= tt + 1e-9] or [0])
            assert abs(kt[idx] - tt) < 1e-9 or tt > kt[-1], "expected values are only defined at key times"
            v = kv[idx]
            t, r, s = (v, r, s) if ch == "T" else (t, v, s) if ch == "R" else (t, r, v)
    return mat_mul(trans(t), mat_mul(euler_xyz(r), scale(s)))

def world(name, clip, ti):
    node = next(n for n in NODES if n[0] == name)
    m = local(name, clip, ti)
    return m if node[1] is None else mat_mul(world(node[1], clip, ti), m)

def clip_times(clip):
    ts = set()
    for kt, _ in clip[1].values():
        ts.update(kt)
    return sorted(ts)

def channel_times_ok(clip, name, t):
    """True if every animated channel of this joint and its ancestors has a key at t or is past its last key."""
    node = next(n for n in NODES if n[0] == name)
    for ch in ("T", "R", "S"):
        if (node[0], ch) in clip[1]:
            kt = clip[1][(node[0], ch)][0]
            if not (any(abs(x - t) < 1e-9 for x in kt) or t > kt[-1]):
                return False
    return node[1] is None or channel_times_ok(clip, node[1], t)

# ---------------------------------------------------------------- FBX writer
def fbx(out_path):
    L = []
    w = L.append
    w("; FBX 7.4.0 project file")
    w("; generated by fbx2json/test/make_test_fbx.py")
    w("FBXHeaderExtension:  {\n\tFBXHeaderVersion: 1003\n\tFBXVersion: 7400\n\tCreator: \"fbx2json test generator\"\n}")
    w("GlobalSettings:  {\n\tVersion: 1000\n\tProperties70:  {")
    for k, v in [("UpAxis", 2), ("UpAxisSign", 1), ("FrontAxis", 1), ("FrontAxisSign", -1), ("CoordAxis", 0),
                 ("CoordAxisSign", 1), ("OriginalUpAxis", 2), ("OriginalUpAxisSign", 1)]:
        w(f'\t\tP: "{k}", "int", "Integer", "",{v}')
    w('\t\tP: "UnitScaleFactor", "double", "Number", "",1')
    w('\t\tP: "OriginalUnitScaleFactor", "double", "Number", "",1')
    w('\t\tP: "TimeMode", "enum", "", "",6')
    w("\t}\n}")
    w("Objects:  {")
    for name, parent, t, r, typ in NODES:
        w(f'\tModel: {IDS[name]}, "Model::{name}", "{typ}" {{\n\t\tVersion: 232\n\t\tProperties70:  {{')
        w(f'\t\t\tP: "Lcl Translation", "Lcl Translation", "", "A",{t[0]},{t[1]},{t[2]}')
        w(f'\t\t\tP: "Lcl Rotation", "Lcl Rotation", "", "A",{r[0]},{r[1]},{r[2]}')
        w('\t\t\tP: "Lcl Scaling", "Lcl Scaling", "", "A",1,1,1')
        w("\t\t}\n\t}")
    conns = []
    nid = 5000
    for ci, (cname, keys) in enumerate(CLIPS):
        stack, layer = 3000 + ci * 2, 3001 + ci * 2
        stop = int(round(max(max(v[0]) for v in keys.values()) * TICKS))
        w(f'\tAnimationStack: {stack}, "AnimStack::{cname}", "" {{\n\t\tProperties70:  {{')
        w(f'\t\t\tP: "LocalStart", "KTime", "Time", "",0\n\t\t\tP: "LocalStop", "KTime", "Time", "",{stop}')
        w("\t\t}\n\t}")
        w(f'\tAnimationLayer: {layer}, "AnimLayer::BaseLayer", "" {{\n\t}}')
        conns.append(f'\tC: "OO",{layer},{stack}')
        for (bone, ch), (kt, kv) in keys.items():
            prop = {"T": "Lcl Translation", "R": "Lcl Rotation", "S": "Lcl Scaling"}[ch]
            cn = nid; nid += 1
            w(f'\tAnimationCurveNode: {cn}, "AnimCurveNode::{ch}", "" {{\n\t\tProperties70:  {{')
            for ax, v in zip("XYZ", kv[0]):
                w(f'\t\t\tP: "d|{ax}", "Number", "", "A",{v}')
            w("\t\t}\n\t}")
            conns.append(f'\tC: "OO",{cn},{layer}')
            conns.append(f'\tC: "OP",{cn},{IDS[bone]}, "{prop}"')
            for ai, ax in enumerate("XYZ"):
                cid = nid; nid += 1
                times = ",".join(str(int(round(x * TICKS))) for x in kt)
                vals = ",".join(repr(float(v[ai])) for v in kv)
                w(f'\tAnimationCurve: {cid}, "AnimCurve::", "" {{\n\t\tDefault: 0\n\t\tKeyVer: 4009')
                w(f'\t\tKeyTime: *{len(kt)} {{\n\t\t\ta: {times}\n\t\t}}')
                w(f'\t\tKeyValueFloat: *{len(kt)} {{\n\t\t\ta: {vals}\n\t\t}}\n\t}}')
                conns.append(f'\tC: "OP",{cid},{cn}, "d|{ax}"')
    w("}")
    w("Connections:  {")
    for name, parent, *_ in NODES:
        w(f'\tC: "OO",{IDS[name]},{IDS[parent] if parent else 0}')
    L.extend(conns)
    w("}")
    open(out_path, "w").write("\n".join(L) + "\n")

def expected(out_path):
    """World positions in target space: Z-up cm -> Y-up m. Rx(-90deg): (x, y, z) -> (x, z, -y), then * 0.01."""
    res = {"space": "right-handed, +Y up, metres", "clips": {}}
    for clip in CLIPS:
        frames = []
        for ti, t in enumerate(clip_times(clip)):
            joints = {}
            for name, *_ in NODES:
                if name == "Armature" or not channel_times_ok(clip, name, t):
                    continue
                m = world(name, clip, ti)
                x, y, z = m[0][3], m[1][3], m[2][3]
                joints[name] = [x * 0.01, z * 0.01, -y * 0.01]
            frames.append({"t": t, "joints": joints})
        res["clips"][clip[0]] = frames
    json.dump(res, open(out_path, "w"), indent=1)

if __name__ == "__main__":
    fbx(sys.argv[1])
    expected(sys.argv[2])
    print("wrote", sys.argv[1], sys.argv[2])
