# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# Multi-target Dockerfile for the Expo frontend app
#   - `dev`     → Metro dev server (use with `docker compose watch`)
#   - `runtime` → caddy-served expo web export (default)

ARG WORKDIR=/opt/r9lab

# --- Shared deps stage ---
FROM node:26-slim@sha256:ec7758ee051e457b468b32bde57b0879010b325bb9862718e9615225ce4aaae1 AS deps

ARG WORKDIR
WORKDIR $WORKDIR

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH

# node:26 no longer bundles corepack. A checksummed tarball, not `npm install -g`:
# the npm path cannot pin by hash.
ADD --checksum=sha256:f62535fc7be1f77e4b12cd1e420b8542b8e895cbb14178926963a41a9232a4fe \
    https://registry.npmjs.org/corepack/-/corepack-0.35.0.tgz /tmp/corepack.tgz
RUN mkdir -p /usr/local/lib/node_modules/corepack \
    && tar -xzf /tmp/corepack.tgz --strip-components=1 -C /usr/local/lib/node_modules/corepack \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && rm /tmp/corepack.tgz \
    && corepack enable

COPY package.json pnpm-lock.yaml ./
COPY pnpm-workspace.yaml ./
COPY app/package.json app/package.json
RUN --mount=type=cache,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter ./app... --prefer-offline

# --- Dev stage (Metro dev server) ---
FROM deps AS dev

ARG WORKDIR
WORKDIR $WORKDIR

ENV CHOKIDAR_USEPOLLING=true \
    CHOKIDAR_INTERVAL=500 \
    WATCHPACK_POLLING=true

COPY app/ app/

WORKDIR $WORKDIR/app

EXPOSE 8081

# Keep Metro's cache across restarts; use the explicit dev-clean task when we
# actually need a cold cache.
CMD ["pnpm", "exec", "expo", "start", "--port", "8081", "--web"]

# --- Build stage (expo web export) ---
FROM deps AS build

ARG WORKDIR
WORKDIR $WORKDIR

ENV CI=1

COPY app/app.json app/babel.config.js app/tsconfig.json app/metro.config.js app/postcss.config.mjs app/global.css app/
COPY app/plugins/ app/plugins/
COPY app/public/ app/public/
COPY app/src/ app/src/

ARG ENVIRONMENT=prod
ARG EXPO_PUBLIC_API_URL
ARG EXPO_PUBLIC_WEBSITE_URL
ARG EXPO_PUBLIC_DOCS_URL
ENV ENVIRONMENT=${ENVIRONMENT} \
    EXPO_PUBLIC_API_URL=${EXPO_PUBLIC_API_URL} \
    EXPO_PUBLIC_WEBSITE_URL=${EXPO_PUBLIC_WEBSITE_URL} \
    EXPO_PUBLIC_DOCS_URL=${EXPO_PUBLIC_DOCS_URL}

WORKDIR $WORKDIR/app

# Expo points Metro's FileStore at $TMPDIR/metro-cache; keeping it across builds
# saves a full re-transpile.
# NOTE: BuildKit cache mounts are builder-local and do not export into
# `type=gha`, so this helps local and dev-host builds, not CI.
#
# The `id` must name every EXPO_PUBLIC_* value the transform bakes in.
# babel-preset-expo's inline-env-vars plugin REPLACES each `process.env.EXPO_PUBLIC_*`
# read with a literal in a production web export, but Metro's transform cache key is a
# hash of the metro version, cacheVersion, the transformer, globalPrefix and the file's
# own contents — nothing env-valued, and @expo/metro-config sets no cacheVersion. So a
# cache warmed by an earlier build returns modules carrying that build's URLs, silently
# and with exit 0. Without an explicit id BuildKit derives one from the target and shares
# it across every build on the daemon, which is what makes an origin change in the host's
# `.env` rebuild into a bundle still pointing at the previous API.
#
# Keyed on the URLs and not on ENVIRONMENT: the environment does not change when a prod
# origin does, which is exactly the case that has to miss the cache. The cost is one cache
# per set of origins, which is one per host in practice.
RUN --mount=type=cache,target=/tmp/metro-cache,id=metro-${EXPO_PUBLIC_API_URL}-${EXPO_PUBLIC_WEBSITE_URL}-${EXPO_PUBLIC_DOCS_URL} \
    pnpm exec expo export -p web

# --- Runtime stage (default) ---
# --- Caddy binary, built from source ---
# Built rather than copied from caddy:2-alpine, whose binary only picks up Go and
# module fixes when upstream cuts an image: here a builder digest bump brings the
# current Go toolchain. XCADDY_SETCAP=0 skips the builder's cap_net_bind_service:
# R9lab serves on high ports, so the capability is dead weight next to
# no-new-privileges.
# caddy:2-builder-alpine, caddy v2.11.9, Go 1.27.5 (checked on this digest, 2026-12-19)
FROM caddy:2-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS caddybin
# The builder image sets CADDY_VERSION, so a digest bump moves caddy too.
# TODO(drop-by 2027-03-15): each --replace lifts a module past a fixed advisory;
# drop it once caddy's own go.mod requires that version or later.
RUN XCADDY_SETCAP=0 xcaddy build "$CADDY_VERSION" \
    --output /usr/bin/caddy \
    --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2 \
    --replace golang.org/x/net=golang.org/x/net@v0.64.0

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS runtime

ARG WORKDIR

# ca-certificates for egress TLS, mailcap for MIME types by extension. The
# healthcheck uses busybox wget, so no curl. Upgrade keeps patches current.
RUN apk upgrade --no-cache \
    && apk add --no-cache ca-certificates mailcap \
    && install -d -o 65532 -g 65532 /config /data

COPY --link --from=caddybin /usr/bin/caddy /usr/bin/caddy

# Inherited from the official Caddy image, which this stage no longer uses.
ENV XDG_CONFIG_HOME=/config \
    XDG_DATA_HOME=/data
WORKDIR /srv
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]

COPY --link --from=build ${WORKDIR}/app/dist /srv
COPY --link app/Caddyfile /etc/caddy/Caddyfile

USER 65532:65532

EXPOSE 8081

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://localhost:8081/health || exit 1
