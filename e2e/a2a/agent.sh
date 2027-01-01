#!/bin/sh
# An AI agent: Claude Code with the instructions of buyer.md or seller.md. It can run `pigeons task` and nothing else.
here=$(cd "$(dirname "$0")" && pwd)
allowed='Bash(pigeons task:*)'; [ "$1" = seller ] && allowed='Bash(pigeons task reply:*)'
export HOME="$REAL_HOME"; cd "$(mktemp -d)"
{ cat "$here/$1.md"; echo; echo "---"; cat; } | claude -p --model sonnet --setting-sources "" --tools Bash --allowedTools "$allowed" --strict-mcp-config --no-session-persistence
