# QwenPaw production image: Bun runtime only, no Python.
# Override BUN_IMAGE to use a mirror where Docker Hub is unavailable.
ARG BUN_IMAGE=oven/bun:1.5.0-alpine

# -----------------------------------------------------------------------------
# Stage 1: build frontend and server bundles with Bun.build.
# -----------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS builder
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY console ./console
COPY server ./server
COPY scripts ./scripts
COPY tsconfig.json bunfig.toml ./
RUN bun run build

# -----------------------------------------------------------------------------
# Stage 2: runtime image.
# -----------------------------------------------------------------------------
FROM ${BUN_IMAGE}

ENV NODE_ENV=production
ENV WORKSPACE_DIR=/app
ENV QWENPAW_WORKING_DIR=/app/working
ENV QWENPAW_SECRET_DIR=/app/working.secret
ENV QWENPAW_BACKUP_DIR=/app/working.backups
ENV QWENPAW_PORT=8088
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV QWENPAW_RUNNING_IN_CONTAINER=1

# Only five channels are bundled: wechat, discord, feishu, telegram, qq.
ARG QWENPAW_ENABLED_CHANNELS="wechat,discord,feishu,telegram,qq"
ENV QWENPAW_ENABLED_CHANNELS=${QWENPAW_ENABLED_CHANNELS}

# bubblewrap backs the command sandbox; chromium backs the browser tool
# (headless only); git backs checkpoint diffs; ffmpeg converts audio for
# the view-media tool; curl serves the compose healthcheck.
# ENGINE launches Chromium as root, where upstream refuses to run without
# --no-sandbox; Alpine's launcher sources /etc/chromium/chromium.conf for it.
RUN apk add --no-cache \
    ca-certificates \
    curl \
    bubblewrap \
    git \
    ffmpeg \
    tzdata \
    fonts-wqy-zenhei \
    fonts-wqy-microhei \
    fonts-liberation \
    chromium \
  && printf '%s\n' 'CHROMIUM_FLAGS="--no-sandbox"' > /etc/chromium/chromium.conf

WORKDIR ${WORKSPACE_DIR}

COPY package.json bun.lock ./
COPY --from=builder /app/dist ./dist
RUN bun install --production --frozen-lockfile \
  && mkdir -p ${QWENPAW_WORKING_DIR} ${QWENPAW_SECRET_DIR} ${QWENPAW_BACKUP_DIR}

COPY --chmod=755 deploy/entrypoint.sh /entrypoint.sh

EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${QWENPAW_PORT}/api/healthz" || exit 1

CMD ["/entrypoint.sh"]
