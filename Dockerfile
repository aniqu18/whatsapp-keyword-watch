# Multi-arch base image: works on Raspberry Pi (arm64 / armv7) and x86.
FROM node:22-bookworm-slim AS build
# git is needed because Baileys pulls libsignal from GitHub
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    DATA_DIR=/data \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=8080
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json index.js web.js config.example.json ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "index.js"]
