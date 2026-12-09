"""Pipeline runs as Kubernetes Jobs (same image, `tsp build ...`).

The web pod never converts anything itself: an IFC conversion takes a minute
of CPU and gigabytes of RAM, which would starve the viewer. A Job gets its own
limits, its own logs and survives a viewer restart.
"""
from __future__ import annotations

import datetime as dt
import logging
import os
import re

log = logging.getLogger("twinscape.jobs")


class Jobs:
    def __init__(self) -> None:
        self.namespace = os.environ.get("TWINSCAPE_NAMESPACE") or _ns_from_sa()
        self.image = os.environ.get("TWINSCAPE_IMAGE", "")
        self.secrets = [s for s in os.environ.get("TWINSCAPE_JOB_SECRETS", "").split(",") if s]
        self.error: str | None = None
        self.batch = self.core = None
        try:
            from kubernetes import client, config
            config.load_incluster_config()
            self.batch, self.core = client.BatchV1Api(), client.CoreV1Api()
        except Exception as exc:  # noqa: BLE001
            self.error = f"pipelines disabled: not running in a cluster ({type(exc).__name__})"

    @property
    def enabled(self) -> bool:
        return self.batch is not None and bool(self.image) and bool(self.namespace)

    def create(self, scene_id: str, scene_uri: str, layer_id: str) -> str:
        from kubernetes import client
        if not self.enabled:
            raise RuntimeError(self.error or "pipelines disabled (no TWINSCAPE_IMAGE)")
        ts = dt.datetime.now(dt.timezone.utc).strftime("%m%d%H%M%S")
        name = re.sub(r"[^a-z0-9-]", "-", f"build-{scene_id}-{layer_id}".lower())[:50] + f"-{ts}"
        env_from = [client.V1EnvFromSource(secret_ref=client.V1SecretEnvSource(name=s)) for s in self.secrets]
        labels = {"app.kubernetes.io/name": "twinscape-build", "twinscape/scene": scene_id[:63], "twinscape/layer": layer_id[:63]}
        job = client.V1Job(
            metadata=client.V1ObjectMeta(name=name, labels=labels),
            spec=client.V1JobSpec(
                backoff_limit=0,
                ttl_seconds_after_finished=7 * 24 * 3600,
                active_deadline_seconds=3600,
                template=client.V1PodTemplateSpec(
                    metadata=client.V1ObjectMeta(labels=labels),
                    spec=client.V1PodSpec(
                        restart_policy="Never",
                        security_context=client.V1PodSecurityContext(
                            run_as_non_root=True, run_as_user=10001,
                            seccomp_profile=client.V1SeccompProfile(type="RuntimeDefault")),
                        containers=[client.V1Container(
                            name="build", image=self.image, image_pull_policy="IfNotPresent",
                            command=["tsp", "build", scene_uri, "--layer", layer_id],
                            env=[client.V1EnvVar(name="TMPDIR", value="/work")],
                            env_from=env_from,
                            security_context=client.V1SecurityContext(
                                allow_privilege_escalation=False,
                                capabilities=client.V1Capabilities(drop=["ALL"])),
                            resources=client.V1ResourceRequirements(
                                requests={"cpu": "500m", "memory": "1Gi"}, limits={"memory": "6Gi"}),
                            volume_mounts=[client.V1VolumeMount(name="work", mount_path="/work")],
                        )],
                        volumes=[client.V1Volume(name="work", empty_dir=client.V1EmptyDirVolumeSource(size_limit="20Gi"))],
                    ),
                ),
            ),
        )
        self.batch.create_namespaced_job(self.namespace, job)
        return name

    def runs(self, scene_id: str | None = None) -> list[dict]:
        if not self.enabled:
            return []
        sel = "app.kubernetes.io/name=twinscape-build" + (f",twinscape/scene={scene_id}" if scene_id else "")
        out = []
        for j in self.batch.list_namespaced_job(self.namespace, label_selector=sel).items:
            st = j.status
            state = "running" if (st.active or 0) else "succeeded" if (st.succeeded or 0) else "failed" if (st.failed or 0) else "pending"
            out.append({"name": j.metadata.name, "layer": j.metadata.labels.get("twinscape/layer"),
                        "scene": j.metadata.labels.get("twinscape/scene"), "state": state,
                        "started": st.start_time.isoformat() if st.start_time else None,
                        "finished": st.completion_time.isoformat() if st.completion_time else None})
        return sorted(out, key=lambda x: x["started"] or "", reverse=True)

    def logs(self, name: str) -> str:
        if not self.enabled:
            return ""
        pods = self.core.list_namespaced_pod(self.namespace, label_selector=f"job-name={name}").items
        if not pods:
            return "(no pod yet)"
        try:
            return self.core.read_namespaced_pod_log(pods[0].metadata.name, self.namespace, tail_lines=400)
        except Exception as exc:  # noqa: BLE001
            return f"(logs unavailable: {exc})"


def _ns_from_sa() -> str | None:
    p = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"
    try:
        with open(p) as fh:
            return fh.read().strip()
    except OSError:
        return None
