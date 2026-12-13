# Build context: repository root (docker build -f apps/web/Dockerfile .)

FROM node:26.15-alpine AS build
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

# Unprivileged nginx: runs as uid 101 and listens on 8080 (and 8443 in HTTPS mode, where
# docker-compose.tls.yml mounts apps/web/nginx/tls.conf over default.conf).
FROM nginxinc/nginx-unprivileged:1.30-alpine AS runtime
COPY apps/web/nginx/common.conf /etc/nginx/conf.d/00-common.conf
COPY apps/web/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY apps/web/nginx/site.conf /etc/nginx/syncpad/site.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080 8443
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=5 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]
