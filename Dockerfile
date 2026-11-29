FROM node:20-bookworm-slim AS runtime

ENV NODE_ENV=production \
    VEYRA_ENV=production \
    PORT=10000 \
    VEYRA_DATA_DIR=/data \
    BROWSER_ENABLED=false \
    VEYRA_CHROMIUM_ENABLED=false

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tar tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install production dependencies before copying the source so ordinary source
# changes do not invalidate the expensive dependency layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Wireproxy is optional. The installer deliberately exits successfully when a
# platform has no matching binary, leaving HTTP/SOCKS5 VPN profiles available.
RUN node scripts/install-wireproxy.js || true \
    && mkdir -p /data \
    && chown -R node:node /app /data

USER node

EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||10000)+'/health').then(r=>r.json()).then(j=>process.exit(j.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js"]
