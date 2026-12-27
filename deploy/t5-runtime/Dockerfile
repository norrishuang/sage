# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM rust:1.92-bookworm AS build-sma
RUN apt-get update && apt-get install -y --no-install-recommends gcc-x86-64-linux-gnu g++-x86-64-linux-gnu cmake \
    && rm -rf /var/lib/apt/lists/*
RUN rustup target add x86_64-unknown-linux-gnu
ENV CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc \
    CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc \
    CXX_x86_64_unknown_linux_gnu=x86_64-linux-gnu-g++
ADD --checksum=sha256:a8a4f41e94cbe1eb8a9997a70fc1d6f94494616e33066b25006e0881e7ac8c6e https://codeload.github.com/aws/aws-workload-credentials-provider/tar.gz/e374c491bbe2f590c0cdeea4f8213189eb656689 /tmp/sma.tar.gz
WORKDIR /src
RUN tar xzf /tmp/sma.tar.gz --strip-components=1 \
    && cargo build --locked --release --target x86_64-unknown-linux-gnu -p aws_secretsmanager_agent

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build-sma /src/target/x86_64-unknown-linux-gnu/release/aws_secretsmanager_agent /usr/local/bin/sma
ADD --chmod=0555 --checksum=sha256:b51530a81e6266d8c0e35ffacc35bae9779c1305a91392197e4d59f4a891e8d5 https://raw.githubusercontent.com/aws/agent-toolkit-for-aws/554ab0a7d67c5f12181c09873c1cf19afa3b270a/plugins/aws-core/skills/aws-secrets-manager/references/asm-exec /usr/local/bin/asm-exec
COPY runtime/domains/package.json runtime/domains/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY runtime/domains/server.mjs runtime/domains/auth.mjs runtime/domains/registry.mjs runtime/domains/catalog.json runtime/domains/manifest.schema.json ./
COPY runtime/domains/t4.mjs runtime/domains/t4-aws.mjs runtime/domains/t5.mjs runtime/domains/t5-mapping.mjs runtime/domains/t5-vocbench.mjs runtime/domains/t5-vocbench-client.mjs ./
COPY runtime/domains/t6.mjs runtime/domains/t6-sample.mjs runtime/domains/t6-rdf4j.mjs ./
COPY runtime/domains/t7.mjs runtime/domains/t8*.mjs runtime/domains/t9*.mjs ./
COPY runtime/domains/manifests/ ./manifests/
COPY runtime/domains/ui/ ./ui/
COPY deploy/t5-runtime/sma.toml deploy/t5-runtime/launch.py /opt/t5/
COPY extensions/vocbench/t5-bootstrap.mjs ./extensions/vocbench/
USER node
EXPOSE 8080
ENTRYPOINT ["python3", "/opt/t5/launch.py"]
CMD ["node", "server.mjs"]
