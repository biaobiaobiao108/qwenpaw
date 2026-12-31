# QwenPaw production image: Bun runtime only, no Python.
# Override BUN_IMAGE to use a mirror where Docker Hub is unavailable.
ARG BUN_IMAGE=oven/bun:1.5.0-slim

# Chrome headless shell must match playwright-core's pinned revision
# (see node_modules/playwright-core/browsers.json: chromium-headless-shell).
ARG CHROME_VERSION=161.0.8219.4
# firecrawl-blood releases: https://github.com/firecrawl/firecrawl-blood/releases
ARG FCB_VERSION=v0.6.0
ARG FCB_LICENSE_SHA256=9b4649365c4f29d8f41301f4cda1e5bd9da51cf1bbb19ab9d568ff57d56e3b33

# Stage 1: build frontend and server bundles with Bun.build.
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS builder
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY console ./console
COPY server ./server
COPY scripts ./scripts
COPY tsconfig.json bunfig.toml ./
RUN bun run build

# Stage 2: runtime image.
FROM ${BUN_IMAGE}

ARG CHROME_VERSION
ARG FCB_VERSION
ARG FCB_LICENSE_SHA256
ARG TARGETARCH

ENV NODE_ENV=production
ENV WORKSPACE_DIR=/app
ENV QWENPAW_WORKING_DIR=/app/working
ENV QWENPAW_SECRET_DIR=/app/working.secret
ENV QWENPAW_BACKUP_DIR=/app/working.backups
ENV QWENPAW_PORT=8088
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/lib/chrome-headless-shell/chrome-headless-shell
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV QWENPAW_RUNNING_IN_CONTAINER=1

# Only five channels are bundled: wechat, discord, feishu, telegram, qq.
ARG QWENPAW_ENABLED_CHANNELS="wechat,discord,feishu,telegram,qq"
ENV QWENPAW_ENABLED_CHANNELS=${QWENPAW_ENABLED_CHANNELS}

# bubblewrap backs the command sandbox; the headless shell backs the
# browser tool; fcb (firecrawl-blood) backs web_fetch; git backs
# checkpoint diffs; ffmpeg converts audio for the view-media tool;
# curl serves the compose healthcheck; bash replaces BusyBox sh;
# fonts give headless pages CJK glyphs. The remaining lib* packages
# are the headless shell's runtime deps (its deb.deps). The browser
# runs unprivileged, which is the primary containment bound;
# engine.ts passes --no-sandbox when QWENPAW_RUNNING_IN_CONTAINER=1
# because Docker's default seccomp profile can block Chromium's own.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    acl \
    bash \
    bubblewrap \
    ca-certificates \
    curl \
    ffmpeg \
    fonts-liberation \
    fonts-noto-cjk \
    git \
    gosu \
    iptables \
    libcap2-bin \
    libasound2t64 \
    libatk-bridge2.0-0t64 \
    libatk1.0-0t64 \
    libatspi2.0-0t64 \
    libcups2t64 \
    libdbus-1-3 \
    libgbm1 \
    libglib2.0-0t64 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libudev1 \
    libvulkan1 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    tzdata \
    unzip \
    wget \
  && rm -rf /var/lib/apt/lists/* \
  && if [ "$TARGETARCH" = "arm64" ]; then \
       chrome_dir=linux-arm64; \
       chrome_zip=chrome-headless-shell-linux-arm64.zip; \
       chrome_sha=92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9; \
       fcb_bin=fcb-linux-arm64; \
       fcb_sha=7f36679a43de3a6745033fd2a0742d861fcdd44e8f379a858d4c71321032b713; \
     elif [ "$TARGETARCH" = "amd64" ]; then \
       chrome_dir=linux64; \
       chrome_zip=chrome-headless-shell-linux64.zip; \
       chrome_sha=5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430; \
       fcb_bin=fcb-linux-x86_64; \
       fcb_sha=7b2d6ae937367aa9c533ebf787353dd3ceb74aa8651978db4c5eccce11101062; \
     else \
       echo "unsupported TARGETARCH: $TARGETARCH (expected amd64 or arm64)" >&2; \
       exit 1; \
     fi \
  && curl -fsSL --retry 3 -o /tmp/chrome-headless-shell.zip \
       "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/${chrome_dir}/${chrome_zip}" \
  && echo "${chrome_sha}  /tmp/chrome-headless-shell.zip" | sha256sum -c - \
  && mkdir -p /usr/lib/chrome-headless-shell \
  && unzip -q -o /tmp/chrome-headless-shell.zip -d /tmp/chrome-shell \
  && cp -a /tmp/chrome-shell/*/. /usr/lib/chrome-headless-shell/ \
  && rm -rf /tmp/chrome-headless-shell.zip /tmp/chrome-shell \
  && curl -fsSL --retry 3 -o /usr/local/bin/fcb \
       "https://github.com/firecrawl/firecrawl-blood/releases/download/${FCB_VERSION}/${fcb_bin}" \
  && echo "${fcb_sha}  /usr/local/bin/fcb" | sha256sum -c - \
  && chmod 755 /usr/local/bin/fcb \
  && mkdir -p /usr/share/doc/firecrawl-blood \
  && curl -fsSL --retry 3 -o /usr/share/doc/firecrawl-blood/LICENSE \
       "https://raw.githubusercontent.com/firecrawl/firecrawl-blood/${FCB_VERSION}/LICENSE" \
  && echo "${FCB_LICENSE_SHA256}  /usr/share/doc/firecrawl-blood/LICENSE" | sha256sum -c - \
  && printf '%s\n' \
       "firecrawl-blood (fcb) ${FCB_VERSION}, AGPL-3.0" \
       "Upstream: https://github.com/firecrawl/firecrawl-blood" \
       "Release: https://github.com/firecrawl/firecrawl-blood/releases/tag/${FCB_VERSION}" \
       > /usr/share/doc/firecrawl-blood/SOURCE.txt \
  && groupadd -g 10001 qwenpaw \
  && useradd -u 10001 -g qwenpaw -d /app -s /usr/bin/bash qwenpaw \
  && groupadd -g 10002 qwenpaw-child \
  && useradd -u 10002 -g qwenpaw-child -d /app -s /usr/bin/bash qwenpaw-child \
  && groupadd -g 10003 qwenpaw-fetch \
  && useradd -u 10003 -g qwenpaw-fetch -d /app -s /usr/bin/bash qwenpaw-fetch \
  && id qwenpaw

WORKDIR ${WORKSPACE_DIR}

COPY package.json bun.lock ./
COPY --from=builder /app/dist ./dist
RUN bun install --production --frozen-lockfile \
  && mkdir -p ${QWENPAW_WORKING_DIR} ${QWENPAW_SECRET_DIR} ${QWENPAW_BACKUP_DIR} \
  && chown -R qwenpaw:qwenpaw /app

# The server spawns shell/fetch children under low-privilege uids
# (kernel-enforced: children cannot signal the server, the server
# reclaims children with CAP_KILL). File capabilities on the bun
# binary are the only privilege the server process ever holds.
RUN setcap 'cap_kill,cap_setuid,cap_setgid+ep' "$(command -v bun)" \
  && getcap "$(command -v bun)"

COPY --chmod=755 deploy/entrypoint.sh /entrypoint.sh

EXPOSE 8088

# No USER directive: the entrypoint starts as root only to fix
# volume ownership, install workspace ACLs for the low-privilege
# child uids, and install per-uid egress rules, then drops to
# qwenpaw via gosu before anything else runs. Named volumes copy
# up ownership from the image directories created above;
# bind-mounted host directories must be writable by uid 10001.

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${QWENPAW_PORT}/api/healthz" || exit 1

CMD ["/entrypoint.sh"]
