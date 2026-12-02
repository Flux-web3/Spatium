FROM node:26-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/worker/package.json apps/worker/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/exchange-adapters/package.json packages/exchange-adapters/package.json
COPY packages/ingestion/package.json packages/ingestion/package.json
COPY packages/persistence/package.json packages/persistence/package.json
COPY packages/research/package.json packages/research/package.json
COPY packages/features/package.json packages/features/package.json
COPY packages/performance/package.json packages/performance/package.json
COPY packages/notifications/package.json packages/notifications/package.json
COPY apps/publication/package.json apps/publication/package.json
RUN npm ci

COPY tsconfig.base.json ./
COPY apps/worker/tsconfig.json apps/worker/tsconfig.json
COPY apps/worker/src apps/worker/src
COPY packages/domain/tsconfig.json packages/domain/tsconfig.json
COPY packages/domain/src packages/domain/src
COPY packages/exchange-adapters/tsconfig.json packages/exchange-adapters/tsconfig.json
COPY packages/exchange-adapters/src packages/exchange-adapters/src
COPY packages/ingestion/tsconfig.json packages/ingestion/tsconfig.json
COPY packages/ingestion/src packages/ingestion/src
COPY packages/persistence/tsconfig.json packages/persistence/tsconfig.json
COPY packages/persistence/src packages/persistence/src
COPY packages/research/tsconfig.json packages/research/tsconfig.json
COPY packages/research/src packages/research/src
COPY packages/features/tsconfig.json packages/features/tsconfig.json
COPY packages/features/src packages/features/src
COPY packages/performance/tsconfig.json packages/performance/tsconfig.json
COPY packages/performance/src packages/performance/src
COPY packages/notifications/tsconfig.json packages/notifications/tsconfig.json
COPY packages/notifications/src packages/notifications/src
COPY apps/publication/tsconfig.json apps/publication/tsconfig.json
COPY apps/publication/src apps/publication/src

RUN npm run build && npm prune --omit=dev

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production
# Safe by default: no exchange connections or database writes unless VIE_MODE=ingest or research.
# The read-only publication service (apps/publication/dist/main.js) refuses to start unless
# VIE_PUBLICATION_ENABLED=true; it is not the default command and is not deployed.
ENV VIE_MODE=safe
WORKDIR /app

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=build --chown=node:node /app/apps/worker/dist ./apps/worker/dist
COPY --from=build --chown=node:node /app/packages/domain/package.json ./packages/domain/package.json
COPY --from=build --chown=node:node /app/packages/domain/dist ./packages/domain/dist
COPY --from=build --chown=node:node /app/packages/exchange-adapters/package.json ./packages/exchange-adapters/package.json
COPY --from=build --chown=node:node /app/packages/exchange-adapters/dist ./packages/exchange-adapters/dist
COPY --from=build --chown=node:node /app/packages/ingestion/package.json ./packages/ingestion/package.json
COPY --from=build --chown=node:node /app/packages/ingestion/dist ./packages/ingestion/dist
COPY --from=build --chown=node:node /app/packages/persistence/package.json ./packages/persistence/package.json
COPY --from=build --chown=node:node /app/packages/persistence/dist ./packages/persistence/dist
COPY --from=build --chown=node:node /app/packages/research/package.json ./packages/research/package.json
COPY --from=build --chown=node:node /app/packages/research/dist ./packages/research/dist
COPY --from=build --chown=node:node /app/packages/features/package.json ./packages/features/package.json
COPY --from=build --chown=node:node /app/packages/features/dist ./packages/features/dist
COPY --from=build --chown=node:node /app/packages/performance/package.json ./packages/performance/package.json
COPY --from=build --chown=node:node /app/packages/performance/dist ./packages/performance/dist
COPY --from=build --chown=node:node /app/packages/notifications/package.json ./packages/notifications/package.json
COPY --from=build --chown=node:node /app/packages/notifications/dist ./packages/notifications/dist
COPY --from=build --chown=node:node /app/apps/publication/package.json ./apps/publication/package.json
COPY --from=build --chown=node:node /app/apps/publication/dist ./apps/publication/dist
COPY --chown=node:node db/migrations ./db/migrations
COPY --chown=node:node config ./config

USER node
STOPSIGNAL SIGTERM
CMD ["node", "apps/worker/dist/main.js"]
