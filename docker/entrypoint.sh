#!/bin/sh
set -e

# The container starts as root only to hand the folder of the database to the unprivileged "node" user. A new volume,
# and one that was filled by an older image, is owned by root. The server itself never runs as root.
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /app/packages/core/data
  # A database elsewhere, such as file:/data/pigeons.db on a volume of its own
  case "$PIGEONS_DATABASE_URL" in
    file:/*)
      file="/$(echo "${PIGEONS_DATABASE_URL#file:}" | sed 's|^/*||; s|?.*||')"
      folder="$(dirname "$file")"
      if [ "$folder" != "/" ]; then
        mkdir -p "$folder"
        chown node:node "$folder"
        # Only the files of the database: whatever else is in that folder belongs to somebody else
        for part in "$file" "$file-wal" "$file-shm" "$file-journal"; do
          if [ -e "$part" ]; then chown node:node "$part"; fi
        done
      fi
      ;;
  esac
  exec su-exec node "$@"
fi

exec "$@"
