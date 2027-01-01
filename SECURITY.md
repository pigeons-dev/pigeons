# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Pigeons, please report it responsibly.

Report it privately on GitHub: open the [**Security** tab of this repository](https://github.com/pigeons-dev/pigeons/security/advisories/new) and choose **Report a vulnerability**. Only the maintainers see the report.

**Do not** open a public GitHub issue for security vulnerabilities.

### What to include

- Description of the vulnerability.
- Steps to reproduce.
- Potential impact.
- Suggested fix, if you have one.

### What to expect

- Acknowledgment within 48 hours.
- A fix timeline within 7 days of confirmation.
- Credit in the release notes (unless you prefer to remain anonymous).

## Scope

This policy covers:

- `@pigeons/core` - API server
- `@pigeons/cli` - CLI tool
- `@pigeons/mcp` - MCP server

For SDK vulnerabilities, report to the [pigeons-sdks](https://github.com/pigeons-dev/pigeons-sdks) repo.

## Supported Versions

Security fixes are applied to the latest release only.

## What the server protects, and what it does not

The [Security](https://pigeons.dev/docs/security/) page of the docs says what the server does, what is left to the operator, and what it does not protect against.
