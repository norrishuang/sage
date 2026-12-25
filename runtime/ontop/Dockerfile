# syntax=docker/dockerfile:1
FROM ontop/ontop:5.5.0@sha256:6cdf44a6126b026a9a7a0846a7c93bfc60af01afc52503563beb6a8e0b7b7fb7
USER root
RUN install -d -m 0755 /opt/ontop/jdbc
ADD --checksum=sha256:7cee403af62c51d2dc0d6fe70e1f6901d14fb7a3de732a9657148d6aa9f8ccf5 --chmod=0444 https://aws-analytics-downloads-us-east-1.s3.us-east-1.amazonaws.com/athena/JDBC/SimbaAthenaJDBC-2.3.0.1001/AthenaJDBC42-2.3.0.1001.jar /opt/ontop/jdbc/AthenaJDBC42-2.3.0.1001.jar
# Simba 2.3.0.1001 links the unshaded AWS credentials provider interface when opening Athena.
ADD --checksum=sha256:d76b23cd2092b7d06ce8b73a9d038835417aa839de3f5e3d40fea4bc502e16d3 --chmod=0444 https://repo.maven.apache.org/maven2/com/amazonaws/aws-java-sdk-core/1.12.687/aws-java-sdk-core-1.12.687.jar /opt/ontop/jdbc/aws-java-sdk-core-1.12.687.jar
COPY --chmod=0444 replenishment-ontology.ttl replenishment.r2rml.ttl /opt/ontop/
COPY --chmod=0555 start.sh /opt/ontop/sage-start.sh
USER ontop
ENTRYPOINT ["/opt/ontop/sage-start.sh"]
