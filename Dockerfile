# syntax=docker/dockerfile:1
# =============================================================================
# YoYoRemote v6 - production self-hosting image
#
# One-command deploy:  docker compose up -d --build
#
# Runs TypeScript directly on Node 22 (native type stripping, no build step),
# stores all persistent state in the /data volume (YOYO_DATA_DIR).
# =============================================================================
FROM node:22-alpine

# --- Runtime environment ------------------------------------------------------
ENV NODE_ENV=production \
    PORT=8787 \
    YOYO_DATA_DIR=/data

WORKDIR /app

# --- Dependencies (cached layer) ---------------------------------------------
# Copy manifests and sources first; workspace packages live under packages/
# and apps/ so `npm ci` resolves the local workspaces correctly.
COPY package*.json ./
COPY packages/ ./packages/
COPY apps/ ./apps/
RUN npm ci --omit=dev || npm install --omit=dev && \
    npm cache clean --force

# --- Non-root user ------------------------------------------------------------
# Never run as root: create a dedicated system user/group owning the app and
# the data volume mount point.
RUN addgroup -S yoyo && adduser -S yoyo -G yoyo && \
    mkdir -p /data && \
    chown -R yoyo:yoyo /app /data
USER yoyo

# --- Storage & network --------------------------------------------------------
VOLUME ["/data"]
EXPOSE 8787

# --- Healthcheck --------------------------------------------------------------
# Poll the server's own health endpoint; the container is marked unhealthy
# after repeated failures so orchestrators can restart or alert.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# --- Entrypoint ---------------------------------------------------------------
# Node 22 strips TypeScript types natively (>=22.6), so the TS source runs
# directly without a compile step.
CMD ["node", "packages/server/src/index.ts"]