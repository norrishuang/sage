FROM node:22-bookworm-slim
WORKDIR /srv
COPY agent.mjs index.html expedited-replenishment-sop.txt ./
COPY queries ./queries
USER node
EXPOSE 8080
CMD ["node", "agent.mjs"]
