# Build from the repository root: docker build -f apps/api/Dockerfile .
FROM node:26-bookworm-slim AS base
RUN npm install -g pnpm@12.16.1
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/

FROM base AS build
RUN pnpm install --frozen-lockfile --filter @opspilot/api
COPY apps/api apps/api
RUN pnpm --filter @opspilot/api build

FROM base AS production-dependencies
RUN pnpm install --frozen-lockfile --prod --filter @opspilot/api

FROM node:26-bookworm-slim
ENV NODE_ENV=production
WORKDIR /repo/apps/api
COPY --from=production-dependencies /repo/node_modules /repo/node_modules
COPY --from=production-dependencies /repo/apps/api/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
COPY apps/api/package.json ./
COPY apps/api/migrations ./migrations
USER node
EXPOSE 3001
CMD ["node", "dist/main.js"]
