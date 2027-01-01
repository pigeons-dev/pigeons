# Contributing to Pigeons

Thanks for your interest in contributing to Pigeons. This guide covers how to set up the project, make changes, and submit a pull request.

## Getting Started

```bash
git clone https://github.com/pigeons-dev/pigeons.git
cd pigeons
pnpm install
pnpm build
```

### Running the dev server

```bash
pnpm dev
```

This starts the core server with hot reload on port 3891.

### Running tests

```bash
pnpm test                    # all unit tests
pnpm typecheck               # type check all packages

# Single package
pnpm --filter @pigeons/core test
pnpm --filter @pigeons/core test -- --run src/__tests__/emails.test.ts
```

Unit tests use in-memory SQLite and do not require AWS credentials.

The machines that check pull requests can be ten times slower than yours. Never wait a fixed time in a test and expect work to be done: wait for the result with `until()` from `src/__tests__/helpers/until.ts`.

Some tests list everything there is and fail when something new is missing from them. That is on purpose:

- **A new API route** needs its router in `organization-isolation.test.ts`, which asks every route with every kind of key. Then run `UPDATE_ROUTES=1 pnpm --filter @pigeons/core test` to write it down in `api-routes.json`, and copy that file to `contract/` in the SDK repository.
- **A new CLI command** needs a line in `packages/cli/src/__tests__/commands.test.ts` with what it asks the server.
- **A new MCP tool** that changes something needs a line in `packages/mcp/src/__tests__/server.test.ts`.

`pnpm --filter @pigeons/core test:coverage` shows what no test runs.

### E2E tests

E2E tests run against real AWS SES and require credentials. See `e2e/README.md` for setup.

```bash
cd e2e && pnpm e2e
```

A second suite needs no AWS. It runs two installed servers against each other and against the official A2A SDKs, over HTTPS. See `e2e/a2a/README.md`.

```bash
pnpm build && pnpm --filter @pigeons/e2e a2a
```

## Project Structure

```
packages/
  core/     @pigeons/core    API server (Apache 2.0)
  cli/      @pigeons/cli     CLI tool (MIT)
  mcp/      @pigeons/mcp     MCP server (MIT)
e2e/        E2E test suite
examples/   Runnable examples
```

This is a pnpm monorepo managed with Turborepo. Dependencies are pinned via pnpm catalogs in `pnpm-workspace.yaml`.

## Making Changes

1. Fork the repo and create a branch from `main`.
2. Make your changes. Add tests if you're adding or changing behavior.
3. Run `pnpm check`. It is exactly what GitHub runs for a pull request: type check, build and all unit tests.
4. Commit with a short, descriptive message (e.g., `feat: add webhook retry logic`).
5. Open a pull request against `main`.

### Commit messages

Use single-line semantic commit messages:

```
feat: add email scheduling
fix: handle SES throttle on batch send
docs: add webhook setup guide
test: add inbox threading tests
refactor: extract email validation
```

### Code style

- TypeScript strict mode is on.
- No comments unless the "why" is non-obvious.
- No em dashes in content. Use hyphens.
- "Open source" not "Open-source".

## Releasing

Maintainers release from an up-to-date `main`. `@pigeons/core`, `@pigeons/cli` and `@pigeons/mcp` share one version.

```bash
pnpm release minor            # or patch, major, or an exact version like 0.2.0
pnpm release minor --dry-run  # preview the version and changelog without changing anything
```

`pnpm release` runs the checks, bumps every package, writes `CHANGELOG.md` from the commit messages since the last release, commits, tags `v<version>`, pushes `main` and the tag together, and follows the release workflow. The workflow publishes to npm with trusted publishing (no tokens), creates the GitHub release and pushes the Docker image.

- `pnpm release:status` shows each package's version locally, on GitHub and on npm, and flags anything out of sync.
- `pnpm release:retry` re-runs a release that failed. Never bump the version to retry: anything already published is skipped.
- Packages are published by CI. The one exception was the first release, `pnpm release:first`, which published to npm from a maintainer's machine once, because npm can only link a package to GitHub after it exists.

## Reporting Bugs

Open an issue on GitHub with:

- What you expected to happen.
- What actually happened.
- Steps to reproduce.
- Pigeons version and environment details.

## Feature Requests

Open a GitHub issue describing the use case. Explain what you're trying to accomplish and why existing features don't cover it.

## License

By contributing, you agree that your contributions will be licensed under the same license as the package you're contributing to (Apache 2.0 for core, MIT for CLI and MCP).
