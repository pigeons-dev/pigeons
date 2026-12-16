# Changelog

## 0.1.6 (2026-12-16)

### Features

- print a new PIGEONS_ENCRYPTION_KEY from the setup wizard
- give campaign and sequence templates the contact's fields, escaped in HTML templates

### Fixes

- make the --url and --api-key flags work on every CLI command, including login

### Security

- answer bad JSON with 400, limit floods on public endpoints and keep the CLI config file private
- encrypt webhook secrets at rest when PIGEONS_ENCRYPTION_KEY is set

### Documentation

- describe secret encryption, contact fields in templates and CLI flags

## 0.1.5 (2026-12-16)

### Fixes

- filter inbox lists by several labels and accept threadId as a query parameter
- render JSX templates in campaigns and sequences, and HTML templates in single emails

## 0.1.4 (2026-12-16)

### Features

- one-click unsubscribe links for campaigns and sequences (RFC 8058)

### Security

- mark inbound email as untrusted in the MCP server, add tool annotations and a read-only mode
- run the Docker image as a non-root user with a health check, and accept a preset PIGEONS_API_KEY
- give the server least-privilege AWS credentials and support IAM roles
- sign webhooks with a timestamp (Standard Webhooks) and require https for new webhook URLs
- enforce read and write scopes, add per-inbox keys and stop keys granting more than they have
- bind idempotency keys to the request they were first used for
- store SES sender verdicts with inbound mail and drop mail that fails a DMARC reject policy

### Documentation

- describe scopes, sender verification, one-click unsubscribe and the hardened Docker image

## 0.1.3 (2026-12-16)

### Security

- upgrade dependencies with known vulnerabilities, including zod 4 and drizzle-orm 0.45
- accept SNS messages only from this server's topics and store redelivered mail once
- pin webhook deliveries to validated addresses and stop following redirects
- only join a thread by subject when the sender or recipient is already in it
- run template code in a QuickJS WebAssembly sandbox instead of node:vm

### Documentation

- describe the template sandbox

## 0.1.2 (2026-12-16)

Maintenance release.

## 0.1.1 (2026-12-16)

### Documentation

- use the Pigeons logo in READMEs

## 0.1.0 (2026-12-16)

### Features

- replace placeholder bootstrap with a one-time first release
- add pigeons-server command so @pigeons/core runs with npx
- add 19 examples covering quick starts, transactional, inbound, AI, marketing, and full-stack
- add pigeons setup aws CLI wizard for SES/S3/SNS provisioning
- add deliverability stats API with warmup guidance
- add optional open tracking with privacy-respecting tracking pixel
- add topic-based unsubscribes with campaign and sequence filtering
- add campaigns, sequences, and audience filtering (phase 4)
- add agent inboxes, inbound email, threading, and webhooks (phase 3)
- add SES event processing, template and contact CLI commands
- add templates, contacts, and React Email rendering (phase 2)
- initial phase 1 — core server, cli, and mcp scaffold

### Fixes

- use a bootstrap placeholder version npm accepts
- report the package version instead of a hardcoded one
- resolve drizzle migrations relative to the core package
- store null html for text-only inbound emails
- handle existing SES identities when adding domains

### Security

- harden auth, SNS validation, template sandbox, and SSRF prevention

### Documentation

- explain why Pigeons exists and add package READMEs
- rewrite README, add examples, contributing and security docs
- update SDK package name to @pigeons/pigeons-ts
