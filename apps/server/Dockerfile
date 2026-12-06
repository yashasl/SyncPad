# Build context: repository root (docker build -f apps/server/Dockerfile .)

FROM node:26.14-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/crdt/package.json packages/crdt/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci -w @syncpad/crdt -w @syncpad/server --include-workspace-root
COPY tsconfig.base.json ./
COPY packages/crdt packages/crdt
COPY apps/server apps/server
RUN npm run build -w @syncpad/crdt && npm run build -w @syncpad/server

FROM node:26.14-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/crdt/package.json packages/crdt/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# Production dependencies of the server only (pg, ws and the @syncpad/crdt workspace link).
RUN npm ci --omit=dev -w @syncpad/server && npm cache clean --force
COPY --from=build /app/packages/crdt/dist packages/crdt/dist
COPY --from=build /app/apps/server/dist apps/server/dist
COPY apps/server/migrations apps/server/migrations
# Files stay owned by root; the process runs as the unprivileged "node" user.
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "apps/server/dist/index.js"]
