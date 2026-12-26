# syntax=docker/dockerfile:1
FROM tomcat:9.0-jre17-temurin@sha256:f2519be348d84b1e0a685a8b1bb8ae689bfe927292cdb792ca45abb306a35ce9
ADD --checksum=sha256:febf6e6c473c83771ba22c97304d26cae968c3ce6874f8ce9e12584c0f6fab0a --chmod=0444 https://repo.maven.apache.org/maven2/org/eclipse/rdf4j/rdf4j-http-server/5.3.2/rdf4j-http-server-5.3.2.war /usr/local/tomcat/webapps/rdf4j-server.war
ADD --checksum=sha256:5a4b70b1f15b1dee3ed9c585bbfbf9019e32c413435b259daf18c8c390717c29 --chmod=0444 https://repo.maven.apache.org/maven2/org/eclipse/rdf4j/rdf4j-http-workbench/5.3.2/rdf4j-http-workbench-5.3.2.war /usr/local/tomcat/webapps/rdf4j-workbench.war
ENV JAVA_TOOL_OPTIONS="-Xms128m -Xmx850m"
EXPOSE 8080
