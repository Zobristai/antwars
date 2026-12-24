#!/usr/bin/env bash
# Installs the pinned Java runtime (scripts/ci/java-pin.sh) for the later steps of a GitHub Actions
# job: downloads it, checks its SHA-256, unpacks it into RUNNER_TEMP and sets JAVA_HOME and PATH.
# A file that does not match its SHA-256 fails the step before anything is unpacked.
set -euo pipefail
. "$(dirname -- "${BASH_SOURCE[0]}")/java-pin.sh"

archive="$RUNNER_TEMP/$java_file"
curl -fsSL -o "$archive" "$java_url"
echo "$java_sha256  $archive" | sha256sum -c -
tar -xzf "$archive" -C "$RUNNER_TEMP"
rm -f -- "$archive"
home="$RUNNER_TEMP/$java_dir"
"$home/bin/java" -version
echo "JAVA_HOME=$home" >> "$GITHUB_ENV"
echo "$home/bin" >> "$GITHUB_PATH"
