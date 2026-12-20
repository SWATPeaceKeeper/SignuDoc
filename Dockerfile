# Digest of the multi-arch index, not of a single architecture.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG NEXT_DEPLOYMENT_ID
ENV NEXT_STANDALONE=1
RUN NEXT_DEPLOYMENT_ID="${NEXT_DEPLOYMENT_ID:-$(node -p 'require("node:crypto").randomUUID()')}" npm run build

FROM base AS production-dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Standalone tracing can omit notices from packages that supply runtime code.
FROM production-dependencies AS dependency-notices
WORKDIR /app/node_modules
RUN mkdir -p /app/LICENSES/npm \
    && find . -type f \( -iname 'license*' -o -iname 'notice*' -o -iname 'copying*' \
      -o -iname 'copyright*' -o -iname 'unlicense*' -o -iname 'patents*' \) \
      -exec cp --parents -t /app/LICENSES/npm -- {} +

FROM base AS migrate
ENV NODE_ENV=production
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY package.json LICENSE ./
COPY LICENSES/HarfBuzz-COPYING.txt ./LICENSES/HarfBuzz-COPYING.txt
COPY db ./db
USER 1000:1000
CMD ["node", "db/migrate.mjs"]

FROM base AS runner
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY LICENSES/Apache-2.0.txt LICENSES/HarfBuzz-COPYING.txt ./LICENSES/
COPY --from=dependency-notices /app/LICENSES/npm ./LICENSES/npm
COPY scripts/container/run-job.mjs scripts/container/scheduler.mjs ./scripts/container/
# These files are read at runtime, outside the JS bundle.
COPY --from=build /app/src/assets/fonts ./src/assets/fonts
COPY --from=build /app/node_modules/harfbuzzjs/dist/harfbuzz-subset.wasm ./node_modules/harfbuzzjs/dist/harfbuzz-subset.wasm
RUN mkdir -p .next/cache .data/storage && chown node:node .next/cache .data/storage
USER 1000:1000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "server.js"]
