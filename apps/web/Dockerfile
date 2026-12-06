# Build context: repository root (docker build -f apps/web/Dockerfile .)

FROM node:26.14-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/crdt/package.json packages/crdt/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci -w @syncpad/crdt -w @syncpad/web --include-workspace-root
COPY tsconfig.base.json ./
COPY packages/crdt packages/crdt
COPY apps/web apps/web
RUN npm run build -w @syncpad/crdt && npm run build -w @syncpad/web

# Unprivileged nginx: runs as uid 101 and listens on 8080.
FROM nginxinc/nginx-unprivileged:1.31-alpine AS runtime
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=5 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]
