# syntax=docker/dockerfile:1
FROM eclipse-temurin:17-jre@sha256:7b3f930567d8ba7b2abb76dda6a57a4ee8d626e561358e59913dd10a86284acf AS download
ADD --checksum=sha256:99abcb5905ca0e5a7f5bc0ec18920ca9ab0dd2c65db89f113ca0eefd41d909ec https://api.bitbucket.org/2.0/repositories/art-uniroma2/vocbench3/downloads/vocbench3-15.2.0-full.zip /tmp/vocbench.zip
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
    && unzip -q /tmp/vocbench.zip -d /opt

FROM eclipse-temurin:17-jre@sha256:7b3f930567d8ba7b2abb76dda6a57a4ee8d626e561358e59913dd10a86284acf
COPY --from=download /opt/semanticturkey-15.2.0 /work
WORKDIR /work
ENV JAVA_TOOL_OPTIONS="-Xms256m -Xmx1536m"
EXPOSE 1979
CMD ["sh", "bin/semanticturkey.sh"]
