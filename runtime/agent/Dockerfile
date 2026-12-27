FROM node:22-bookworm-slim AS dependencies
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS runtime
WORKDIR /srv
COPY agent.mjs governed.mjs index.html expedited-replenishment-sop.txt ./
COPY queries ./queries
USER node
EXPOSE 8080
CMD ["node", "agent.mjs"]

FROM runtime AS web
COPY agentcore-client.mjs ./
COPY --from=dependencies /srv/node_modules ./node_modules
