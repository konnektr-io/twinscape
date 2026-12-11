import type { HaState, IfcIndex, LayerStatus, PipelineRun, SceneDef, SceneDebug } from "./types";

const TOKEN_KEY = "twinscape.editToken";

async function j<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = (await res.json()).detail ?? detail;
    } catch {
      /* not json */
    }
    throw new Error(`${res.status} ${detail}`);
  }
  return res.json() as Promise<T>;
}

function editHeaders(): Record<string, string> {
  const t = localStorage.getItem(TOKEN_KEY);
  return t ? { "x-twinscape-token": t } : {};
}

export const api = {
  status: () => fetch("/api/status").then(j<Record<string, any>>),
  scenes: () => fetch("/api/scenes").then(j<{ id: string; title: string; views: string[] }[]>),
  scene: (id: string) => fetch(`/api/scenes/${id}`, { cache: "no-cache" }).then(j<SceneDef>),
  saveScene: (scene: SceneDef) =>
    fetch(`/api/scenes/${scene.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...editHeaders() },
      body: JSON.stringify(scene),
    }).then(j<SceneDef>),
  layerStatus: (id: string) => fetch(`/api/scenes/${id}/status`).then(j<Record<string, LayerStatus>>),
  buildReport: (id: string, layer: string) =>
    fetch(`/api/scenes/${id}/layers/${layer}/build`).then(j<Record<string, any>>),
  triggerBuild: (id: string, layer: string) =>
    fetch(`/api/scenes/${id}/layers/${layer}/build`, { method: "POST", headers: editHeaders() }).then(j<{ job: string }>),
  runs: (id: string) => fetch(`/api/pipelines?scene=${id}`).then(j<{ enabled: boolean; error?: string; runs: PipelineRun[] }>),
  debugScene: (id: string) => fetch(`/api/scenes/${id}/debug`).then(j<SceneDebug>),
  runLogs: (name: string) => fetch(`/api/pipelines/${name}/logs`).then((r) => r.text()),
  assetUrl: (id: string, path: string) => `/api/scenes/${id}/assets/${path.replace(/^\//, "")}`,
  index: (id: string, path: string) => fetch(`/api/scenes/${id}/assets/${path}`).then(j<IfcIndex>),
  haCall: (id: string, entity: string, service: "toggle" | "turn_on" | "turn_off", data?: Record<string, unknown>) =>
    fetch(`/api/scenes/${id}/ha/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity, service, data }),
    }).then(j<{ ok: boolean }>),
  setEditToken: (t: string) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY)),
};

/** Live HA states for the scene's bound entities; reconnects forever. */
export function subscribeHa(
  sceneId: string,
  onSnapshot: (states: Record<string, HaState>, connected: boolean, organisation?: import("./types").HaOrganisation | null) => void,
  onState: (s: HaState) => void,
  onLink: (up: boolean) => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let delay = 1000;
  const open = () => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/scenes/${sceneId}/ha/stream`);
    ws.onopen = () => {
      delay = 1000;
      onLink(true);
    };
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === "snapshot") onSnapshot(m.states, m.connected, m.organisation ?? null);
      else if (m.type === "state") onState(m.state);
    };
    ws.onclose = () => {
      onLink(false);
      if (!closed) setTimeout(open, (delay = Math.min(delay * 2, 30000)));
    };
  };
  open();
  return () => {
    closed = true;
    ws?.close();
  };
}
