# Veyra server with the Chromium verification lane enabled.
#
# The browser lane is deliberately part of the default production image. This
# prevents a Render service that builds Dockerfile (instead of the blueprint's
# Dockerfile.browser) from silently deploying a proxy-only runtime. Chromium is
# used for challenge verification and interactive checks; ordinary traffic is
# still handed back to Fast Proxy by the application.
FROM mcr.microsoft.com/playwright:v1.65.0-jammy

ENV NODE_ENV=production \
    VEYRA_ENV=production \
    PORT=10000 \
    VEYRA_DATA_DIR=/data \
    BROWSER_ENABLED=true \
    VEYRA_CHROMIUM_ENABLED=true \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Install production dependencies before copying source so source-only changes
# do not invalidate the expensive dependency layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Wireproxy is optional. The installer deliberately succeeds when no matching
# binary exists, leaving HTTP/SOCKS5 VPN profiles available.
RUN node scripts/install-wireproxy.js || true \
    && mkdir -p /data \
    && chown -R pwuser:pwuser /app /data

USER pwuser

EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||10000)+'/health').then(r=>r.json()).then(j=>process.exit(j.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
