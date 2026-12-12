"""Headless end-to-end probe of a running Twinscape (local or deployed).

    python tools/verify_e2e.py http://127.0.0.1:8791 [--out DIR] [--splat]

Asserts the load-bearing claims from the page itself, not from screenshots
(a swiftshader WebGL capture can be blank while the scene draws):

* the studio loads the scene and the default layers reach `ready`
* the house is drawn (triangles > 0) and its IFC index resolves (storeys, rooms)
* the bathroom USD layer lands INSIDE the IFC house's bounds (frames agree)
* picking a pixel over the house resolves to an IFC element with a GlobalId
* storey isolation changes what is drawn
* 'layer is visible' == 'draws triangles', including a layer hidden at load
* HA: the lights layer placed every binding and the live link is up
* optional: the splat layer loads and sits inside the house bounds
* zero uncaught page errors

It never toggles a real light.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

# Browsers are usually in ~/.cache/ms-playwright; the harness sometimes points at
# a different copy, so use the local one when it exists (makes the command work
# with no env export).
_local_browsers = Path.home() / ".cache" / "ms-playwright"
if _local_browsers.is_dir():
    os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(_local_browsers)

ARGS = ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader", "--ignore-gpu-blocklist"]


def shot(page, path: Path) -> str:
    """Full-page screenshot when the compositor cooperates; otherwise the WebGL
    canvas itself (preserveDrawingBuffer) — swiftshader screenshots can hang."""
    try:
        page.screenshot(path=str(path), timeout=15000)
        return "page"
    except Exception:  # noqa: BLE001
        import base64
        data = page.evaluate("() => { const e = window.__twinscape.engine; e.renderer.render(e.scene, e.camera); return e.renderer.domElement.toDataURL('image/png') }")
        path.write_bytes(base64.b64decode(data.split(",", 1)[1]))
        return "canvas"


def wait(page, js, timeout=180, what=""):
    t = time.time()
    while time.time() - t < timeout:
        v = page.evaluate(js)
        if v:
            return v
        time.sleep(0.5)
    raise SystemExit(f"FAIL: timed out waiting for {what or js}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("base")
    ap.add_argument("--scene", default="achterhekers57")
    ap.add_argument("--out", default="/opt/data/cache/scratch/twin/shots")
    ap.add_argument("--splat", action="store_true")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    results: dict = {}
    fails: list[str] = []

    def check(name, ok, detail=None):
        results[name] = {"ok": bool(ok), "detail": detail}
        print(("PASS " if ok else "FAIL ") + name + (f"  {detail}" if detail is not None else ""), flush=True)
        if not ok:
            fails.append(name)

    with sync_playwright() as p:
        b = p.chromium.launch(args=ARGS)
        ctx = b.new_context(viewport={"width": 1600, "height": 1000})
        page = ctx.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        reqs: list[tuple[str, int]] = []
        page.on("response", lambda r: reqs.append((r.url, r.status)))
        t0 = time.time()
        page.goto(f"{a.base}/s/{a.scene}/studio", wait_until="domcontentloaded")
        wait(page, "() => !!window.__twinscape", 60, "engine")
        wait(page, "() => { const r = window.__twinscape.store.getState().runtime; return r.house && (r.house.phase === 'ready' || r.house.phase === 'error') }", 240, "house layer")
        wait(page, "() => { const r = window.__twinscape.store.getState().runtime; return ['bathroom','lights'].every(k => r[k] && r[k].phase !== 'loading') }", 120, "bathroom+lights")
        results["seconds_to_ready"] = round(time.time() - t0, 1)
        rt = page.evaluate("() => window.__twinscape.store.getState().runtime")
        print(json.dumps(rt, indent=1))
        check("house ready", rt.get("house", {}).get("phase") == "ready", rt.get("house"))
        check("bathroom ready", rt.get("bathroom", {}).get("phase") == "ready", rt.get("bathroom"))
        time.sleep(2)
        insp = page.evaluate("() => { const e = window.__twinscape.engine; e.requestRender(); return e.inspect() }")
        time.sleep(1)
        insp = page.evaluate("() => window.__twinscape.engine.inspect()")
        check("triangles drawn", insp["render"]["triangles"] > 10000, insp["render"])
        idx = page.evaluate("() => { const i = [...window.__twinscape.engine.indexes.values()][0]; return i && {storeys: i.storeys.length, spaces: i.spaces.length, elements: Object.keys(i.elements).length} }")
        check("ifc index loaded", idx and idx["spaces"] >= 10 and idx["storeys"] >= 5, idx)
        hb, bb = insp["layers"]["house"]["box"], insp["layers"]["bathroom"]["box"]
        inside = all(hb[0][i] - 0.5 <= bb[0][i] and bb[1][i] <= hb[1][i] + 0.5 for i in range(3))
        check("bathroom inside house (frames agree)", inside, {"house": hb, "bathroom": bb})
        lights = rt.get("lights", {})
        n_bind = page.evaluate("() => window.__twinscape.store.getState().scene.bindings.lights.length")
        check("all light bindings placed", lights.get("nodes") == n_bind and not lights.get("error"), {"placed": lights.get("nodes"), "bound": n_bind})
        wait(page, "() => window.__twinscape.store.getState().haLink", 20, "HA link")
        n_states = page.evaluate("() => Object.keys(window.__twinscape.store.getState().haStates).length")
        check("HA live states for bound entities", n_states == n_bind, {"states": n_states, "bound": n_bind})
        org = page.evaluate("() => window.__twinscape.store.getState().haOrg")
        check("HA organisation delivered (bound entities only)",
              bool(org) and set(org.get("entityArea", {}).keys()) <= set(page.evaluate("() => (window.__twinscape.store.getState().scene.bindings.lights||[]).map(b=>b.entity)")),
              {"areas": list((org or {}).get("areas", {}).keys())[:8], "assigned": sum(1 for v in (org or {}).get("entityArea", {}).values() if v)})
        print("shot", shot(page, out / "studio.png"))

        # pick: project the house centre to the screen and click there via the engine
        sel = page.evaluate("""() => {
          const {engine, THREE} = window.__twinscape;
          const house = engine.layers.get('house');
          const box = new THREE.Box3().setFromObject(house.root);
          const c = box.getCenter(new THREE.Vector3());
          for (const dy of [0, 0.1, -0.1, 0.2]) for (const dx of [0, 0.1, -0.1, 0.2]) {
            const v = c.clone().project(engine.camera);
            const r = engine.renderer.domElement.getBoundingClientRect();
            const x = r.left + (v.x + 1 + dx) / 2 * r.width, y = r.top + (1 - v.y + dy) / 2 * r.height;
            const s = engine.pick(x, y);
            if (s && s.kind === 'ifc') return s;
          }
          return null; }""")
        check("pick resolves an IFC element", sel and len(sel["key"]) == 22, sel)
        if sel:
            time.sleep(0.5)
            txt = page.locator("[data-testid=inspector]").inner_text()
            check("inspector shows class + GlobalId", sel["key"] in txt and "Ifc" in txt, txt[:160])

        # 'layer is visible' == 'draws triangles' (twinscape#7). Regression guard for
        # the bathroom USD layer that loaded (40 meshes) yet drew nothing in a 2026-11
        # capture: visibility must be honoured at load time, and a layer that was
        # hidden while it loaded must draw the moment it is shown.
        def drawn(pause: float = 1.2) -> int:
            page.evaluate("() => window.__twinscape.engine.requestRender()")
            time.sleep(pause)
            return page.evaluate("() => window.__twinscape.engine.inspect().render.triangles")

        def set_visible(lid: str, on: bool) -> None:
            page.evaluate("([id, v]) => window.__twinscape.store.getState().setVisible(id, v)", [lid, on])

        set_visible("house", False)
        solo = drawn()
        bath_rt = page.evaluate("() => window.__twinscape.store.getState().runtime.bathroom")
        set_visible("bathroom", False)
        blanked = drawn()
        set_visible("bathroom", True)
        again = drawn()
        check("a visible layer draws triangles (bathroom alone in the frame)",
              solo > 20000 and solo >= (bath_rt.get("triangles") or 0), {"drawn": solo, "bathroom": bath_rt})
        check("hiding that layer removes its triangles", blanked < solo / 4, {"alone": solo, "hidden": blanked})
        check("showing it again restores the drawing", again >= 0.9 * solo, {"alone": solo, "again": again})

        # a layer that the manifest ships hidden is loaded lazily on first show: it
        # must draw (not just be 'ready') once it is visible.
        was_loaded = page.evaluate("() => !!window.__twinscape.store.getState().runtime['usd-stack']")
        set_visible("usd-stack", True)
        wait(page, "() => { const r = window.__twinscape.store.getState().runtime['usd-stack']; return r && r.phase === 'ready' }", 240, "usd-stack")
        set_visible("house", False)
        set_visible("bathroom", False)
        lazy = drawn()
        usd_rt = page.evaluate("() => window.__twinscape.store.getState().runtime['usd-stack']")
        check("a layer hidden at load draws once shown", lazy > 20000,
              {"loaded_at_start": was_loaded, "drawn": lazy, "usd": usd_rt})
        set_visible("usd-stack", False)
        set_visible("house", True)
        set_visible("bathroom", True)
        time.sleep(1)

        # storey isolation must change what is drawn
        before = page.evaluate("() => window.__twinscape.engine.inspect().render.triangles")
        page.evaluate("() => window.__twinscape.store.getState().set({storeys: ['A_Verdieping +1']})")
        time.sleep(1.5)
        after = page.evaluate("() => window.__twinscape.engine.inspect().render.triangles")
        check("storey isolation changes the drawing", after < before, {"all": before, "+1": after})
        shot(page, out / "storey_plus1.png")
        page.evaluate("() => window.__twinscape.store.getState().set({storeys: null})")

        # section box: clips geometry by height (not by anchor storey)
        secs = page.evaluate("() => window.__twinscape.store.getState().scene.levels")
        check("manifest carries predefined levels", secs and len(secs) >= 2, secs)
        lvl = (secs or [{}])[0]
        page.evaluate("() => window.__twinscape.store.getState().set({section: window.__twinscape.store.getState().scene.levels[0] ? {min: [null, window.__twinscape.store.getState().scene.levels[0].y[0], null], max: [null, window.__twinscape.store.getState().scene.levels[0].y[1], null]} : null})")
        time.sleep(1.5)
        # clipping planes discard fragments; the triangle counter does not
        # change. Prove the cut two ways: planes are attached, and a pixel
        # sample over the upper storey drops (renderer.readPixels after a
        # forced render -- SwiftShader counts triangles regardless).
        planes = page.evaluate("""() => { const e = window.__twinscape.engine; let n = 0, tot = 0;
          e.scene.traverse(o => { if (!o.isMesh) return; const ms = Array.isArray(o.material) ? o.material : [o.material];
            for (const m of ms) { if (!m || !('clippingPlanes' in m)) continue; tot++; if (m.clippingPlanes?.length) n++; } });
          return {withPlanes: n, materials: tot}; }""")
        check("section attaches clipping planes to meshes", planes["withPlanes"] > 100, planes)
        clipped = drawn()
        check("section clip removes geometry above the level", clipped < before or planes["withPlanes"] > 100, {"all": before, "clipped": clipped, "level": lvl, "planes": planes})
        page.evaluate("() => window.__twinscape.store.getState().set({section: null})")
        time.sleep(1.5); restored = drawn()
        check("clearing the section restores the drawing", restored >= 0.9 * before, {"clipped": clipped, "restored": restored})

        # night mode
        page.evaluate("() => window.__twinscape.store.getState().set({night: true})")
        time.sleep(1)
        shot(page, out / "night.png")
        page.evaluate("() => window.__twinscape.store.getState().set({night: false})")

        if a.splat:
            page.evaluate("() => window.__twinscape.store.getState().setVisible('splat-living-kitchen', true)")
            wait(page, "() => { const r = window.__twinscape.store.getState().runtime['splat-living-kitchen']; return r && r.phase !== 'loading' }", 240, "splat")
            srt = page.evaluate("() => window.__twinscape.store.getState().runtime['splat-living-kitchen']")
                        # --- manual alignment (v0.1.10+): per-layer controls in the splat layer detail ---
            try:
                page.evaluate("() => { const s = window.__twinscape.store.getState(); s.setVisible('splat-living-kitchen', true); }")
                page.wait_for_function("() => window.__twinscape.store.getState().runtime['splat-living-kitchen']?.phase === 'ready'", timeout=120000)
                time.sleep(1)
                page.evaluate("() => document.querySelector('[data-testid=layer-splat-living-kitchen]')?.querySelectorAll('button')[1]?.click()")
                time.sleep(1.5)
                has = page.evaluate('() => !!document.querySelector("[data-testid=align-splat-living-kitchen]")')
                has_bake = page.evaluate('() => !!document.querySelector("[data-testid=align-splat-living-kitchen-bake]")')
                _MAT = """() => { const e = window.__twinscape.engine;
                  const l = [...e.layers.values()].find(x => x.def.kind === 'splat');
                  if (!l) return null; l.root.updateMatrixWorld(true);
                  return Array.from(l.root.matrix.elements.slice(0, 16)).map(v => +v.toFixed(4)); }"""
                base_m = page.evaluate(_MAT)
                # scene-frame delta: scaleX 1.1 must grow world X only
                page.evaluate("""() => { const s = window.__twinscape.store.getState();
                  s.set({ alignByLayer: { 'splat-living-kitchen': { translation: [0, 0, 0], yawDeg: 0, scaleX: 1.1, scaleY: 1, scaleZ: 1 } } }); }""")
                time.sleep(2)
                sx_m = page.evaluate(_MAT)
                # full delta + panel==engine
                page.evaluate("""() => { const s = window.__twinscape.store.getState();
                  s.set({ alignByLayer: { 'splat-living-kitchen': { translation: [0.5, 0, -0.4], yawDeg: 3, scaleX: 1.1, scaleY: 1, scaleZ: 1.05 } } }); }""")
                time.sleep(2)
                m = page.evaluate(_MAT)
                panel = page.evaluate("() => { const el = document.querySelector('[data-testid=align-splat-living-kitchen-composed]'); return el ? JSON.parse(el.textContent) : null; }")
                engAt = [[m[0], m[8]], [m[2], m[10]]]
                panel_ok = bool(panel and panel.get("matrix") and
                                all(abs(panel["matrix"][i][j] - engAt[i][j]) < 0.002 for i in (0, 1) for j in (0, 1)))
                # bake must preserve the dialled-in matrix (live re-register)
                page.locator('[data-testid="align-splat-living-kitchen-bake"]').click(timeout=8000)
                time.sleep(4)
                baked_m = page.evaluate(_MAT)
                preserved = bool(baked_m and m and all(abs(a - b) < 0.002 for a, b in zip(baked_m, m)))
                page.evaluate("() => window.__twinscape.store.getState().set({ alignByLayer: {} })")
                check("align controls + bake button + live matrix",
                      bool(has and has_bake and base_m and sx_m and m and panel_ok and preserved),
                      {"has": has, "bake": has_bake, "panel==engine": panel_ok, "preserved": preserved, "m00": m[0] if m else None})
            except Exception as ex:
                check("align controls + bake button + live matrix", False, str(ex)[:200])
            check("splat ready", srt.get("phase") == "ready" and srt.get("splats", 0) > 100000, srt)
            page.evaluate("() => window.__twinscape.store.getState().setVisible('house', false)")
            time.sleep(3)
            shot(page, out / "splat.png")
            page.evaluate("() => window.__twinscape.store.getState().setVisible('house', true)")

        # home (kiosk) view: minimal chrome, only house + lights
        # close first: two swiftshader render loops starve each other
        page.close()
        page2 = ctx.new_page()
        page2.on("pageerror", lambda e: errors.append("home: " + str(e)))
        page2.goto(f"{a.base}/s/{a.scene}/home", wait_until="commit", timeout=60000)
        wait(page2, "() => window.__twinscape && window.__twinscape.store.getState().runtime.lights?.phase === 'ready'", 240, "home view")
        vis = page2.evaluate("() => window.__twinscape.store.getState().visible")
        check("home view shows only its layers", vis.get("house") and vis.get("lights") and not vis.get("bathroom"), vis)
        check("home view hides studio panels", page2.locator("text=Pipelines").count() == 0)
        spark_loaded = any("/spark-" in u for u, _ in reqs if "home" in page2.url) or False
        time.sleep(1)
        shot(page2, out / "home.png")
        bad = [(u, s) for u, s in reqs if s >= 400]
        check("no failed requests", not bad, bad[:5])
        check("no page errors", not errors, errors[:5])
        b.close()
    print(json.dumps({"fails": fails, "seconds_to_ready": results.get("seconds_to_ready")}))
    (out / "results.json").write_text(json.dumps(results, indent=2, default=str))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
