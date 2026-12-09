# Kubernetes reference manifests

The live deployment for the home cluster lives in `nikoraes/home-k8s/twinscape/`
(this repo builds the image; home-k8s pins its tag). These files are the
reference for any other cluster: namespace, RBAC for build Jobs, deployment,
service. Secrets are created out of band:

```bash
kubectl -n twinscape create secret generic twinscape-s3 \
  --from-literal=S3_ENDPOINT=https://s3.example \
  --from-literal=S3_REGION=us-east-1 \
  --from-literal=S3_BIM_ACCESS_KEY=... --from-literal=S3_BIM_SECRET_KEY=...
kubectl -n twinscape create secret generic twinscape-ha \
  --from-literal=HA_URL=http://homeassistant.homeassistant.svc.cluster.local:8123 \
  --from-literal=HA_TOKEN=...
```
