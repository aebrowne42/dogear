# Dogear: one small Node container. No AI model inside: each account connects its own.
#
# Built from the repository root (the compose file next to this one does that):
#   docker compose -f docker/compose.yaml up -d --build
# or by hand:
#   docker build -f docker/Dockerfile -t dogear .
FROM node:22-bookworm-slim

# Fonts: page images of PDFs are drawn in the container, and a PDF that doesn't carry its own fonts (most invoices made
# by software) needs some on the system or its text comes out blank. Liberation stands in for Helvetica, Times and
# Courier; DejaVu covers symbols and other scripts.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fontconfig fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/data \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY schemas ./schemas
# the command-line tools that are useful inside the container: accounts, and re-checking stored documents
COPY scripts/users.mjs scripts/reverify.mjs ./scripts/

# Runs as the unprivileged "node" user (uid 1000). Everything it writes lives in /app/data (mount it).
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME /app/data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
