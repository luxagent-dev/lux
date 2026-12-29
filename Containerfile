# The self-hosted Lux server. Build with:
#   podman build -f Containerfile --ignorefile Containerfile.dockerignore -t lux .
# compose.yaml runs it with PostgreSQL and MinIO.
FROM docker.io/oven/bun:1.5.0 AS bun

FROM docker.io/library/node:24-bookworm-slim AS dependencies
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json bun.lock ./
COPY patches ./patches

FROM dependencies AS build
RUN bun install --frozen-lockfile --ignore-scripts
# The build captures design previews with Chromium.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
RUN node node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/*
COPY . .
ARG LUX_BUILD_SOURCE_SHA=""
# The public pages are made during the build. They leave out links to the
# homepage, which a self-hosted server does not have.
ENV NEXT_TELEMETRY_DISABLED=1 LUX_BUILD_SOURCE_SHA=${LUX_BUILD_SOURCE_SHA} LUX_IDENTITY=local LUX_BUILD_CACHE=off
RUN bun run build && rm -rf .next/cache

FROM dependencies AS server
RUN bun install --frozen-lockfile --production --ignore-scripts \
    && rm -rf /root/.bun/install/cache
# Next writes its image cache under .next at runtime.
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/dist ./dist
COPY next.config.ts tsconfig.json tsconfig.production.json ./
# next.config.ts imports some of these when the server starts.
COPY app/*.ts ./app/
COPY migrations ./migrations
COPY src ./src
COPY scripts/serve.ts scripts/migrate.ts ./scripts/
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 LUX_IDENTITY=local
USER node
EXPOSE 3000
CMD ["node", "scripts/serve.ts"]
