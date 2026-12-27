FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.mjs auth.mjs registry.mjs t4.mjs t4-aws.mjs catalog.json manifest.schema.json ./
COPY t5*.mjs t6.mjs t6-sample.mjs t6-rdf4j.mjs t7.mjs ./
COPY t8*.mjs t9*.mjs ./
COPY manifests/ ./manifests/
COPY ui/ ./ui/
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
