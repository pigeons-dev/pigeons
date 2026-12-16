#!/bin/sh
set -e

# The container starts as root only to hand the data volume to the unprivileged "node" user. A volume created
# by an older image is owned by root. The server itself never runs as root.
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /app/packages/core/data
  exec su-exec node "$@"
fi

exec "$@"
