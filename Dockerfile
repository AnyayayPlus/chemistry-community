FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN NODE_USE_ENV_PROXY=1 pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build
FROM build AS runtime-deps
RUN CI=true pnpm install --prod --frozen-lockfile --offline --ignore-scripts
FROM node:24-bookworm-slim AS private-proxy
WORKDIR /app
COPY --chmod=0644 server/private-proxy.mjs server/ingress-proof.mjs ./
USER node
ENTRYPOINT ["node", "/app/private-proxy.mjs"]
FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=runtime-deps /app/node_modules ./node_modules
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATABASE_PATH=/data/community.sqlite
COPY --from=build /app/dist ./dist
COPY server ./server
VOLUME /data
EXPOSE 3000
CMD ["node", "server/index.mjs"]
