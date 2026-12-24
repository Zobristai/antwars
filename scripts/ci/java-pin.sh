# shellcheck shell=bash disable=SC2034
# The one Java runtime CI and scripts/ci/full-suite.sh use (for the Firestore emulator): Eclipse
# Temurin's Java 21 JRE for Linux x64, a release file pinned by SHA-256. Sourced by
# scripts/ci/install-java.sh and scripts/ci/full-suite.sh, which check the file before unpacking it.
# When changing the version, take the new SHA-256 from a record other than the download itself.
java_version=21.0.13.1+2
java_sha256=18f44fab9065217f3ba61d0eef8a7b5f3c3713aa7293001b0d4ac10ede3850f0
java_file="OpenJDK21U-jre_x64_linux_hotspot_${java_version/+/_}.tar.gz"
java_url="https://github.com/adoptium/temurin21-binaries/releases/download/jdk-${java_version/+/%2B}/$java_file"
# The directory the archive unpacks to.
java_dir="jdk-$java_version-jre"
