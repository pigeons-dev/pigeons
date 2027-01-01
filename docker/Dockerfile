FROM node:24-alpine AS builder

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY turbo.json tsconfig.base.json ./
# The server offers the MCP tools over HTTP, so it is built together with them
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
RUN pnpm install --frozen-lockfile

COPY packages/core/ packages/core/
COPY packages/mcp/ packages/mcp/
RUN pnpm --filter "@pigeons/core..." build

FROM node:24-alpine

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=builder /app/packages/core/package.json packages/core/
COPY --from=builder /app/packages/mcp/package.json packages/mcp/
RUN pnpm install --frozen-lockfile --prod

COPY --from=builder /app/packages/core/dist packages/core/dist/
COPY --from=builder /app/packages/mcp/dist packages/mcp/dist/
COPY --from=builder /app/packages/core/drizzle packages/core/drizzle/

RUN apk add --no-cache su-exec \
  && mkdir -p /app/packages/core/data \
  && chown node:node /app/packages/core/data
COPY docker/entrypoint.sh /usr/local/bin/pigeons-entrypoint

EXPOSE 3891
VOLUME ["/app/packages/core/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PIGEONS_PORT:-3891}/health" >/dev/null || exit 1

WORKDIR /app/packages/core
ENTRYPOINT ["pigeons-entrypoint"]
CMD ["node", "dist/server.js"]
