# syntax=docker/dockerfile:1

# ---- stage 1: fetch the pinned upstream LuCI sources -----------------------
FROM alpine:3.23 AS luci

RUN apk add --no-cache bash git

WORKDIR /src
COPY scripts/fetch-luci.sh scripts/

# Override with --build-arg LUCI_REF=<sha|branch> to package another revision.
ARG LUCI_REF=""
RUN LUCI_REF="${LUCI_REF}" scripts/fetch-luci.sh \
 && rm -rf vendor/luci/.git \
 && find vendor/luci -type d -name po -prune -exec rm -rf {} +

# ---- stage 2: runtime --------------------------------------------------------
FROM node:26-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    LUCI_DEMO_STATE=/var/lib/luci-demo

WORKDIR /app

# Application files stay root-owned and read-only to the runtime user; only
# the persist-mode state directory is writable.
COPY package.json ./
COPY server ./server
COPY data ./data
COPY --from=luci /src/vendor ./vendor

RUN mkdir -p /var/lib/luci-demo && chown node:node /var/lib/luci-demo

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q --spider "http://127.0.0.1:${PORT}/luci-static/bootstrap/logo.svg" || exit 1

CMD ["node", "server/main.js"]
