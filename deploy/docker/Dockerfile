# syntax=docker/dockerfile:1
# =============================================================================
# YoYoRemote v13 — production server image (multi-stage, prod deps only)
#
# Build:  docker build -f deploy/docker/Dockerfile -t yoyoremote:v13 .
# Run:    docker compose -f deploy/docker/docker-compose.yml up -d
# (the repo-root Dockerfile / docker-compose.yml remain valid for the
#  server-only quickstart; this image is the hardened v13 deployment)
#
# Node 22 strips TypeScript types natively, so no compile step is needed:
# the runtime stage copies sources and installs production deps only.
# =============================================================================

# --- Stage 1: resolve production dependencies --------------------------------
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/server/package.json packages/server/
COPY packages/agent/package.json packages/agent/
RUN npm ci --omit=dev --ignore-scripts --workspaces=false && npm cache clean --force

# --- Stage 2: runtime (non-root, read-only app tree) --------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    YOYO_DATA_DIR=/data
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY packages ./packages
COPY apps ./apps
RUN mkdir -p node_modules/@yoyoremote \
 && ln -sfn /app/packages/protocol node_modules/@yoyoremote/protocol \
 && ln -sfn /app/packages/server node_modules/@yoyoremote/server \
 && ln -sfn /app/packages/agent node_modules/@yoyoremote/agent

# Unprivileged service user owning only the data volume mount point.
RUN groupadd --system yoyo && useradd --system --gid yoyo --no-create-home yoyo \
 && mkdir -p /data && chown yoyo:yoyo /data
USER yoyo
VOLUME ["/data"]
EXPOSE 8787

# Liveness first, then readiness: fall back to /api/health until the wiring
# wave mounts /healthz + /readyz from packages/server/src/v13-ops.ts.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1)))"

# STOPSIGNAL SIGTERM lets the graceful-shutdown coordinator drain WS (1012).
STOPSIGNAL SIGTERM
CMD ["node", "packages/server/src/index.ts"]
