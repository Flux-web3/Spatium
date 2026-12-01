FROM node:26-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/worker/package.json apps/worker/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/exchange-adapters/package.json packages/exchange-adapters/package.json
RUN npm ci

COPY tsconfig.base.json ./
COPY apps/worker/tsconfig.json apps/worker/tsconfig.json
COPY apps/worker/src apps/worker/src
COPY packages/domain/tsconfig.json packages/domain/tsconfig.json
COPY packages/domain/src packages/domain/src
COPY packages/exchange-adapters/tsconfig.json packages/exchange-adapters/tsconfig.json
COPY packages/exchange-adapters/src packages/exchange-adapters/src

RUN npm run build

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=build --chown=node:node /app/apps/worker/dist ./apps/worker/dist
COPY --from=build --chown=node:node /app/packages/domain/package.json ./packages/domain/package.json
COPY --from=build --chown=node:node /app/packages/domain/dist ./packages/domain/dist
COPY --from=build --chown=node:node /app/packages/exchange-adapters/package.json ./packages/exchange-adapters/package.json
COPY --from=build --chown=node:node /app/packages/exchange-adapters/dist ./packages/exchange-adapters/dist

USER node
CMD ["node", "apps/worker/dist/main.js"]
