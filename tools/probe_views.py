"""Ad-hoc visual probe: frames named views and captures them (debug aid, not a test)."""
import base64, json, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

base = sys.argv[1]
out = Path(sys.argv[2] if len(sys.argv) > 2 else "/opt/data/cache/scratch/twin/shots")
out.mkdir(parents=True, exist_ok=True)
ARGS = ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader", "--ignore-gpu-blocklist"]


def canvas(page, name):
    try:
        page.screenshot(path=str(out / name), timeout=15000)
        return
    except Exception:
        pass
    d = page.evaluate("() => { const e = window.__twinscape.engine; e.renderer.render(e.scene, e.camera); return e.renderer.domElement.toDataURL('image/png') }")
    (out / name).write_bytes(base64.b64decode(d.split(",", 1)[1]))


with sync_playwright() as p:
    b = p.chromium.launch(args=ARGS)
    page = b.new_page(viewport={"width": 1500, "height": 950})
    page.goto(f"{base}/s/achterhekers57/studio", wait_until="commit")
    page.wait_for_function("() => window.__twinscape && window.__twinscape.store.getState().runtime.house?.phase === 'ready'", timeout=180000)
    time.sleep(2)
    # what sits far below the ground floor?
    low = page.evaluate("""() => {
      const {engine, THREE} = window.__twinscape; const L = engine.layers.get('house'); const idx = L.index; const out = [];
      L.root.traverse(o => { if (!o.isMesh || !o.visible) return; const b = new THREE.Box3().setFromObject(o);
        if (b.min.y < -3.2) out.push({key: o.userData.key, type: idx.elements[o.userData.key]?.type, storey: idx.elements[o.userData.key]?.storey, name: idx.elements[o.userData.key]?.name, min: b.min.toArray().map(v=>+v.toFixed(2)), max: b.max.toArray().map(v=>+v.toFixed(2))}); });
      return out; }""")
    print("below -3.2 m:", json.dumps(low[:30], indent=0)[:3000], len(low))
    # splat close-up from inside the living room
    page.evaluate("() => window.__twinscape.store.getState().setVisible('splat-living-kitchen', true)")
    page.wait_for_function("() => window.__twinscape.store.getState().runtime['splat-living-kitchen']?.phase === 'ready'", timeout=180000)
    page.evaluate("() => window.__twinscape.store.getState().setVisible('house', false)")
    page.evaluate("() => { const {engine, THREE} = window.__twinscape; engine.flyTo(new THREE.Vector3(-3.5, 0.2, 7.5), new THREE.Vector3(0.0, -1.6, 2.0), false); }")
    time.sleep(4)
    canvas(page, "splat_close.png")
    page.evaluate("() => window.__twinscape.store.getState().setVisible('house', true)")
    page.evaluate("() => window.__twinscape.store.getState().set({storeys: ['A_Gelijkvloers Vloer']})")
    page.evaluate("() => { const {engine, THREE} = window.__twinscape; engine.flyTo(new THREE.Vector3(-9, 9, 12), new THREE.Vector3(-1.5, -2.0, 2.5), false); }")
    time.sleep(4)
    canvas(page, "splat_in_house.png")
    # bathroom close-up, +1 storey
    page.evaluate("() => window.__twinscape.store.getState().setVisible('splat-living-kitchen', false)")
    page.evaluate("() => window.__twinscape.store.getState().set({storeys: ['A_Verdieping +1'], hiddenTypes: ['IfcRoof']})")
    page.evaluate("() => { const {engine, THREE} = window.__twinscape; engine.flyTo(new THREE.Vector3(-1.5, 6.5, 3.5), new THREE.Vector3(1.3, 0.6, -1.0), false); }")
    time.sleep(3)
    canvas(page, "bathroom.png")
    # night, ground floor, from above
    page.evaluate("() => window.__twinscape.store.getState().set({storeys: ['A_Gelijkvloers Vloer'], hiddenTypes: [], night: true})")
    page.evaluate("() => { const {engine, THREE} = window.__twinscape; engine.flyTo(new THREE.Vector3(-6, 16, 14), new THREE.Vector3(-2, -2, 3), false); }")
    time.sleep(3)
    canvas(page, "night_ground.png")
    print(json.dumps(page.evaluate("() => Object.fromEntries(Object.entries(window.__twinscape.store.getState().haStates).map(([k,v]) => [k, v.state]))")))
    b.close()
