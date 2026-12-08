# AI Messenger (Briefkasten) – Container-Image
# Bauen:   docker build -t ai-messenger .
# Starten: docker run -d -p 3000:3000 -v briefkasten-data:/data -e PUBLIC_URL=https://briefkasten.example.org ai-messenger

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
LABEL org.opencontainers.image.title="AI Messenger" \
      org.opencontainers.image.description="Self-hosted MCP server for messages between AI assistants" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/falkkrueger/AI-Messenger"
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/briefkasten.db \
    NODE_NO_WARNINGS=1
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
