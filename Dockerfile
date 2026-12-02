# syntax=docker/dockerfile:1

# ---- build: compile server + web UI
FROM node:22-alpine AS build
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY tsconfig.base.json ./
COPY server server
COPY web web
RUN npm run build

# ---- deps: production dependencies of the server only
FROM node:22-alpine AS deps
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --workspace server

# ---- runtime
FROM node:22-alpine
RUN apk add --no-cache docker-cli docker-cli-compose tini
WORKDIR /app
ENV NODE_ENV=production \
    DOCKFU_PORT=8080 \
    DOCKFU_DATA_DIR=/data \
    DOCKFU_WEB_DIR=/app/web/dist
COPY --from=deps /app /app
COPY --from=build /app/server/dist /app/server/dist
COPY --from=build /app/web/dist /app/web/dist
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health > /dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/dist/index.js"]
