# QwenPaw production image: Bun runtime only, no Python.
# Override BUN_IMAGE to use a mirror where Docker Hub is unavailable.
ARG BUN_IMAGE=oven/bun:1.5.0

# -----------------------------------------------------------------------------
# Stage 1: build the console frontend with Bun.build.
# -----------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS console-builder
WORKDIR /app
COPY package.json bun.lock ./
COPY console ./console
COPY server ./server
COPY packages ./packages
RUN bun install --frozen-lockfile && cd console && bun run build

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

ARG DEBIAN_FRONTEND=noninteractive

# bubblewrap backs the command sandbox; chromium backs the browser tool
# (headless only); git backs checkpoint diffs; ffmpeg converts audio for
# the view-media tool; curl serves the compose healthcheck.
RUN apt-get update && apt-get install -y --fix-missing \
    ca-certificates \
    curl \
    bubblewrap \
    git \
    ffmpeg \
    fonts-wqy-zenhei \
    fonts-wqy-microhei \
    fonts-liberation \
  && apt-get update && apt-get install -y --fix-missing \
    chromium \
    chromium-sandbox \
    libx11-xcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxtst6 \
    libnss3 \
    libglib2.0-0t64 \
    libdrm2 \
    libgbm1 \
    libasound2t64 \
    libu2f-udev \
  && sed -i 's/^CHROMIUM_FLAGS=""/CHROMIUM_FLAGS="--no-sandbox"/' /usr/bin/chromium \
  && rm -rf /var/lib/apt/lists/* \
  && apt-get clean

WORKDIR ${WORKSPACE_DIR}

COPY package.json bun.lock ./
COPY server ./server
COPY packages ./packages
COPY --from=console-builder /app/console/dist/ ./console/dist/
RUN bun install --production --frozen-lockfile \
  && mkdir -p ${QWENPAW_WORKING_DIR} ${QWENPAW_SECRET_DIR} ${QWENPAW_BACKUP_DIR}

COPY --chmod=755 deploy/entrypoint.sh /entrypoint.sh

EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${QWENPAW_PORT}/api/healthz" || exit 1

CMD ["/entrypoint.sh"]
