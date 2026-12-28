# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS node
WORKDIR /app/runtime/workbench
COPY runtime/workbench/package.json runtime/workbench/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM ontop/ontop:5.5.0@sha256:6cdf44a6126b026a9a7a0846a7c93bfc60af01afc52503563beb6a8e0b7b7fb7
USER root
RUN install -d -m 0755 /opt/ontop/jdbc
ADD --checksum=sha256:7cee403af62c51d2dc0d6fe70e1f6901d14fb7a3de732a9657148d6aa9f8ccf5 --chmod=0444 https://aws-analytics-downloads-us-east-1.s3.us-east-1.amazonaws.com/athena/JDBC/SimbaAthenaJDBC-2.3.0.1001/AthenaJDBC42-2.3.0.1001.jar /opt/ontop/jdbc/AthenaJDBC42-2.3.0.1001.jar
ADD --checksum=sha256:d76b23cd2092b7d06ce8b73a9d038835417aa839de3f5e3d40fea4bc502e16d3 --chmod=0444 https://repo.maven.apache.org/maven2/com/amazonaws/aws-java-sdk-core/1.12.687/aws-java-sdk-core-1.12.687.jar /opt/ontop/jdbc/aws-java-sdk-core-1.12.687.jar
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# Mirror the repository layout so relative imports resolve the same way as in tests.
WORKDIR /app
COPY --from=node /app/runtime/workbench/node_modules ./runtime/workbench/node_modules
COPY runtime/context/runtime.mjs ./runtime/context/runtime.mjs
COPY runtime/workbench/ontop/server.mjs ./runtime/workbench/ontop/server.mjs
COPY runtime/workbench/release/inventory.mjs runtime/workbench/release/ontop.mjs runtime/workbench/release/supply.mjs ./runtime/workbench/release/
COPY runtime/workbench/errors.mjs ./runtime/workbench/errors.mjs
COPY runtime/workbench/validation/sample.mjs ./runtime/workbench/validation/sample.mjs
USER ontop
ENTRYPOINT ["node", "/app/runtime/workbench/ontop/server.mjs"]
