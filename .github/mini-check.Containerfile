# Build from a trusted commit with an up-to-date dependency cache.
# git archive <trusted-commit> .github/mini-check.Containerfile package.json bun.lock bunfig.toml patches docs/package.json docs/bun.lock | podman build -f .github/mini-check.Containerfile -t localhost/lux-mini-check:offline -
# On macOS select the rootless connection to a dedicated Podman machine.
# If Fedora adds default host mounts, create an empty override for the worker
# account inside that machine. This command stops if the file already exists.
# podman machine ssh <name> 'mkdir -p ~/.config/containers && (set -C; : > ~/.config/containers/mounts.conf)'
# LUX_MINI_CHECK_IMAGE can select a different trusted image in local storage.
# Refresh the trusted image when Bun or dependencies needed offline change.
FROM docker.io/oven/bun:1.5.0 AS bun
FROM docker.io/library/node:24.19.0-bookworm-slim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV BUN_INSTALL_CACHE_DIR=/opt/bun-cache
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
WORKDIR /tmp/seed
COPY package.json bun.lock bunfig.toml ./
COPY patches/ patches/
COPY docs/package.json docs/bun.lock docs/
RUN groupadd --gid 10001 lux-check \
    && useradd --uid 10001 --gid 10001 --home-dir /worker/home lux-check \
    && bun install --frozen-lockfile --ignore-scripts \
    && bun install --cwd docs --frozen-lockfile --ignore-scripts \
    && apt-get update \
    && apt-get install -y --no-install-recommends curl git libnss3-tools postgresql python3 uuid-runtime \
    && node node_modules/playwright/cli.js install --with-deps chromium firefox \
    && chmod -R a+rX /opt/bun-cache /opt/playwright \
    && rm -rf /tmp/seed /var/lib/apt/lists/*
WORKDIR /
