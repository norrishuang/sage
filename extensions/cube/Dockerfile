FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY cube.js serve.cjs ./
COPY model ./model
RUN chown node:node /app
USER node
ENV SAGE_CUBE_BIND_HOST=0.0.0.0
EXPOSE 14000
CMD ["node", "serve.cjs"]
