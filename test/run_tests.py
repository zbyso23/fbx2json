#!/usr/bin/env python3
"""Acceptance tests for dist/fbx2json.html, run in headless Chrome straight from file://.

For every FBX in sample/ and test/fixtures/:
  - load through the real file input, read inspector info
  - verify: FBX played by three.js vs. exported JSON (after stringify/parse) evaluated by the
    plain-JS reference player, all joints, world position + rotation
  - repeat with root motion 'separate' and with a 180 deg forward turn
  - export the complete JSON, load it back through the "Načíst JSON" input, check the verification
For the generated fixture also compare against positions computed independently in Python.

usage: python3 test/run_tests.py [--shots]
"""
import json, math, pathlib, sys
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "test" / "out"
OUT.mkdir(parents=True, exist_ok=True)
FILES = sorted((ROOT / "sample").glob("*.fbx")) + sorted((ROOT / "test" / "fixtures").glob("*.fbx"))
SHOTS = "--shots" in sys.argv
fails = []

def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        fails.append(msg)

def compare_expected(doc, expected_path):
    """world positions of the reference player vs. Python's own forward kinematics"""
    exp = json.loads(expected_path.read_text())
    bones = doc["skeleton"]["bones"]
    def qmat(q):
        x, y, z, w = q
        return [[1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w)], [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w)], [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y)]]
    def sample(tr, t):
        ts, vs = tr["times"], tr["values"]
        if t <= ts[0]: return vs[0]
        if t >= ts[-1]: return vs[-1]
        i = max(k for k in range(len(ts)) if ts[k] <= t)
        u = (t - ts[i]) / (ts[i+1] - ts[i])
        a, b = vs[i], vs[i+1]
        if len(a) == 4:
            d = sum(p*q for p, q in zip(a, b))
            if d < 0: b, d = [-x for x in b], -d
            if d > .9995: r = [p+(q-p)*u for p, q in zip(a, b)]
            else:
                th = math.acos(d); s = math.sin(th)
                r = [p*math.sin((1-u)*th)/s + q*math.sin(u*th)/s for p, q in zip(a, b)]
            n = math.sqrt(sum(x*x for x in r)); return [x/n for x in r]
        return [p+(q-p)*u for p, q in zip(a, b)]
    worst = 0
    for anim in doc["animations"]:
        frames = exp["clips"][anim["name"]]
        for fr in frames:
            t = fr["t"]
            loc = {b["id"]: {"position": b["position"], "rotation": b["rotation"], "scale": b["scale"]} for b in bones}
            for tr in anim["tracks"]:
                loc[tr["bone"]][tr["property"]] = sample(tr, t)
            W = {}
            for b in bones:
                l = loc[b["id"]]; R = qmat(l["rotation"]); s = l["scale"]
                M = [[R[i][j]*s[j] for j in range(3)] + [l["position"][i]] for i in range(3)]
                if b["parent"] < 0: W[b["id"]] = M
                else:
                    P = W[b["parent"]]
                    W[b["id"]] = [[sum(P[i][k]*M[k][j] for k in range(3)) + (P[i][3] if j == 3 else 0) for j in range(4)] for i in range(3)]
            for b in bones:
                if b["name"] in fr["joints"]:
                    e = fr["joints"][b["name"]]; w = W[b["id"]]
                    worst = max(worst, math.dist(e, [w[0][3], w[1][3], w[2][3]]))
    return worst

with sync_playwright() as p:
    import os
    br = p.chromium.launch(executable_path=os.environ.get("CHROME") or None, args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    page = br.new_page(viewport={"width": 1500, "height": 900}, accept_downloads=True)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: m.type == "error" and errors.append(m.text))
    page.goto((ROOT / "dist" / "fbx2json.html").as_uri())
    page.wait_for_function("window.FBX2JSON")
    for f in FILES:
        print("\n==", f.relative_to(ROOT))
        page.set_input_files("#fileFbx", str(f))
        page.wait_for_function("document.getElementById('status').textContent.endsWith(%s)" % json.dumps(f.name), timeout=120000)
        info = page.evaluate("FBX2JSON.info()")
        check(info is not None, "načteno")
        if not info: continue
        st = info["stats"]
        print("   ", json.dumps(st), "| fps", [c["fps"] for c in info["clips"]], "| src", {k: info["source"][k] for k in ("application", "upAxis", "unitScaleFactor", "timeMode")})
        check(st["bones"] > 0, "kostra nalezena (%d kostí)" % st["bones"])
        check(st["clips"] > 0, "animace nalezeny (%d)" % st["clips"])
        for label, opts in [("výchozí", {"rootMotion": "keep", "forwardYaw": 0}), ("root motion samostatně", {"rootMotion": "separate", "forwardYaw": 0}),
                            ("otočení 180° + jednotky zdroje", {"rootMotion": "keep", "forwardYaw": 180, "units": "source"})]:
            page.evaluate("o => FBX2JSON.setOptions(o)", {"units": "meters", **opts})
            res = page.evaluate("FBX2JSON.verify()")
            for r in res:
                check(r.get("ok"), "%s: %s pozice %.2e (tol %.1e) rotace %.2e° [%d vzorků]" % (label, r["clip"], r["maxPos"], r["tolPos"], r["maxRot"], r["samples"]))
        page.evaluate("FBX2JSON.setOptions({units:'meters',forwardYaw:0,rootMotion:'keep'})")
        doc = page.evaluate("FBX2JSON.document('complete')")
        out = OUT / (f.stem + ".json")
        out.write_text(json.dumps(doc))
        b0 = doc["skeleton"]["bones"]
        check(all(b["parent"] < b["id"] for b in b0), "rodič vždy před potomkem")
        check(all(abs(sum(x*x for x in b["rotation"]) - 1) < 1e-5 for b in b0), "kvaterniony skeletonu jednotkové")
        check(all(abs(sum(x*x for x in v) - 1) < 1e-5 for a in doc["animations"] for t in a["tracks"] if t["property"] == "rotation" for v in t["values"]), "kvaterniony animace jednotkové")
        check(all(len(t["times"]) == len(t["values"]) and all(t["times"][i] <= t["times"][i+1] for i in range(len(t["times"])-1)) for a in doc["animations"] for t in a["tracks"]), "časy rostoucí, počet = hodnoty")
        heights = [b["bindPose"][13] for b in b0]
        print("    výška kostry v JSON: %.3f m, root %s, %d kB" % (max(heights) - min(heights), b0[doc["skeleton"]["rootBone"]]["name"], out.stat().st_size // 1024))
        exp = f.with_suffix("").with_suffix(".expected.json") if False else f.parent / (f.stem + ".expected.json")
        if exp.exists():
            worst = compare_expected(doc, exp)
            check(worst < 1e-5, "nezávislý výpočet v Pythonu (Z-up cm -> Y-up m): max odchylka %.2e m" % worst)
        # load the exported file back through the UI
        page.set_input_files("#fileJson", str(out))
        page.wait_for_function("document.getElementById('verifyOut').textContent.includes('shoda') || document.getElementById('verifyOut').textContent.includes('rozdíl')", timeout=60000)
        txt = page.inner_text("#verifyOut")
        check("rozdíl" not in txt and "shoda" in txt, "znovu načtený JSON souhlasí s FBX")
        if SHOTS:
            page.wait_for_timeout(600)
            page.screenshot(path=str(OUT / (f.stem + ".png")))
    check(not errors, "žádné chyby v konzoli" + ("" if not errors else ": " + " | ".join(errors[:5])))
    br.close()

print("\n" + ("VŠE OK" if not fails else "%d CHYB" % len(fails)))
sys.exit(1 if fails else 0)
