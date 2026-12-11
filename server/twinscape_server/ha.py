"""Home Assistant bridge.

The browser never sees an HA token. The server holds one long-lived token and
exposes ONLY the entities a scene binds — so a kiosk view embedded in an HA
dashboard (or anywhere on the LAN) cannot be used to drive arbitrary devices.

One upstream WebSocket subscription fans out ``state_changed`` events for bound
entities to every connected browser.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Any

import httpx
import websockets

log = logging.getLogger("twinscape.ha")

ALLOWED_SERVICES = {"turn_on", "turn_off", "toggle"}


class HomeAssistant:
    def __init__(self) -> None:
        self.url = os.environ.get("HA_URL", "").rstrip("/")
        self.token = os.environ.get("HA_TOKEN", "")
        self.enabled = bool(self.url and self.token)
        self.states: dict[str, dict] = {}
        # HA area/floor organisation, refreshed at connect and hourly. The
        # browser only receives the SLICE for a scene's bound entities.
        self.areas: dict[str, dict] = {}          # area_id -> {name, floor_id}
        self.entity_area: dict[str, str] = {}     # entity_id -> area_id (entity, else device)
        self.device_area: dict[str, str] = {}     # device_id -> area_id
        self._entity_area_raw: dict[str, str] = {}
        self._entity_device: dict[str, str] = {}
        self.floors: dict[str, dict] = {}         # floor_id -> {name}
        self._areas_task: asyncio.Task | None = None
        self.listeners: set[asyncio.Queue] = set()
        self.connected = False
        self.last_error: str | None = None
        self._task: asyncio.Task | None = None

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"}

    async def start(self) -> None:
        if self.enabled and not self._task:
            self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()

    async def _run(self) -> None:
        ws_url = self.url.replace("http://", "ws://").replace("https://", "wss://") + "/api/websocket"
        backoff = 1
        while True:
            try:
                async with websockets.connect(ws_url, max_size=2**24, ping_interval=30) as ws:
                    await ws.recv()  # auth_required
                    await ws.send(json.dumps({"type": "auth", "access_token": self.token}))
                    msg = json.loads(await ws.recv())
                    if msg.get("type") != "auth_ok":
                        raise RuntimeError(f"auth failed: {msg.get('type')}")
                    await ws.send(json.dumps({"id": 1, "type": "get_states"}))
                    await ws.send(json.dumps({"id": 2, "type": "subscribe_events", "event_type": "state_changed"}))
                    await ws.send(json.dumps({"id": 3, "type": "config/area_registry/list"}))
                    await ws.send(json.dumps({"id": 4, "type": "config/entity_registry/list"}))
                    await ws.send(json.dumps({"id": 5, "type": "config/floor_registry/list"}))
                    await ws.send(json.dumps({"id": 6, "type": "config/device_registry/list"}))
                    self.connected, self.last_error, backoff = True, None, 1
                    log.info("connected to Home Assistant")
                    async for raw in ws:
                        m = json.loads(raw)
                        if m.get("id") == 1 and m.get("type") == "result":
                            self.states = {s["entity_id"]: s for s in m.get("result") or []}
                        elif m.get("id") == 3 and m.get("type") == "result":
                            self.areas = {a["area_id"]: {"name": a.get("name") or a["area_id"],
                                                         "floor_id": a.get("floor_id")}
                                            for a in (m.get("result") or []) if a.get("area_id")}
                        elif m.get("id") == 4 and m.get("type") == "result":
                            self._entity_area_raw = {e["entity_id"]: e["area_id"] or ""
                                                       for e in (m.get("result") or []) if e.get("entity_id")}
                            self._entity_device = {e["entity_id"]: e.get("device_id") or ""
                                                   for e in (m.get("result") or []) if e.get("entity_id")}
                            self._resolve_areas()
                        elif m.get("id") == 6 and m.get("type") == "result":
                            # devices carry the area for most MQTT/switch_as_x
                            # lights (entity area_id is null there); keep it so
                            # organisation() can fall back to it.
                            self.device_area = {d["id"]: d["area_id"]
                                                for d in (m.get("result") or [])
                                                if d.get("id") and d.get("area_id")}
                            self._resolve_areas()
                        elif m.get("id") == 5 and m.get("type") == "result":
                            self.floors = {f["floor_id"]: {"name": f.get("name") or f["floor_id"]}
                                           for f in (m.get("result") or []) if f.get("floor_id")}
                        elif m.get("type") == "event":
                            data = m["event"]["data"]
                            new = data.get("new_state")
                            if new:
                                self.states[data["entity_id"]] = new
                                for q in list(self.listeners):
                                    if q.qsize() < 500:
                                        q.put_nowait(new)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self.connected = False
                self.last_error = f"{type(exc).__name__}: {exc}"
                log.warning("HA connection lost (%s); retry in %ss", self.last_error, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 60)

    def _resolve_areas(self) -> None:
        self.entity_area = {}
        for eid, raw in self._entity_area_raw.items():
            self.entity_area[eid] = raw or self.device_area.get(self._entity_device.get(eid, ""), "")

    def subset(self, entities: set[str]) -> dict[str, dict]:
        return {e: _slim(self.states[e]) for e in entities if e in self.states}

    def organisation(self, entities: set[str]) -> dict[str, Any]:
        """Area/floor membership for exactly the bound entities (nothing
        else leaves the server). Unassigned entities get area=null."""
        area_of = {e: self.entity_area.get(e) for e in sorted(entities)}
        return {
            "areas": {aid: self.areas[aid] for aid in set(area_of.values()) if aid and aid in self.areas},
            "floors": {fid: self.floors[fid] for fid in
                       {a["floor_id"] for a in self.areas.values() if a.get("floor_id")} if fid in self.floors},
            "entityArea": area_of,
        }

    async def call(self, entity: str, service: str, data: dict[str, Any] | None = None) -> None:
        if service not in ALLOWED_SERVICES:
            raise ValueError(f"service {service} not allowed")
        domain = entity.split(".", 1)[0]
        payload = {"entity_id": entity} | {k: v for k, v in (data or {}).items()
                                            if k in ("brightness", "brightness_pct", "color_temp_kelvin", "rgb_color", "transition")}
        async with httpx.AsyncClient(timeout=10) as c:
            r = await c.post(f"{self.url}/api/services/{domain}/{service}", headers=self._headers(), json=payload)
            r.raise_for_status()


def _slim(s: dict) -> dict:
    a = s.get("attributes", {})
    return {"entity_id": s["entity_id"], "state": s.get("state"), "last_changed": s.get("last_changed"),
            "attributes": {k: a.get(k) for k in ("friendly_name", "brightness", "color_mode", "rgb_color",
                                                  "color_temp_kelvin", "hs_color", "supported_color_modes")
                           if k in a}}


def bound_entities(scene: dict) -> set[str]:
    return {b["entity"] for b in ((scene.get("bindings") or {}).get("lights") or []) if b.get("entity")}
