# One image, two roles: the web/API server (default CMD) and the pipeline
# worker (`tsp build ...`, run as a Kubernetes Job by the server). Shipping both
# in one image keeps the converter version and the viewer version in lockstep.

# ---- web SPA ----
FROM node:22-bookworm-slim AS web
WORKDIR /src
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- node CLIs the recipes shell out to (gltf-transform, splat-transform) ----
FROM node:22-bookworm-slim AS tools
WORKDIR /opt/tools
COPY pipelines/package.json pipelines/package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime ----
FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    STATIC_ROOT=/app/web/dist SCENE_SEED_DIR=/app/scenes \
    TWINSCAPE_NODE_TOOLS=/opt/tools/node_modules/.bin PORT=8080
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=tools /usr/local/bin/node /usr/local/bin/node
COPY --from=tools /opt/tools /opt/tools
WORKDIR /app
COPY pipelines/ /app/pipelines/
COPY server/ /app/server/
RUN pip install --no-cache-dir /app/pipelines /app/server && rm -rf /root/.cache
COPY scenes/ /app/scenes/
COPY --from=web /src/dist /app/web/dist
RUN useradd --uid 10001 --create-home app && mkdir -p /work && chown app /work
USER 10001
EXPOSE 8080
CMD ["sh", "-c", "exec uvicorn twinscape_server.main:app --host 0.0.0.0 --port ${PORT}"]
