<img src="https://raw.githubusercontent.com/pigeons-dev/pigeons/main/.github/assets/logo.png" alt="Pigeons" width="64">

# @pigeons/core

The [Pigeons](https://github.com/pigeons-dev/pigeons) server: open source, self-hosted email for developers and AI agents. It sends transactional email, receives mail into agent inboxes, and runs campaigns and sequences, on your own AWS account through Amazon SES.

## Run it

Pigeons needs Node.js 22 or later and an AWS account with SES. The quickest way to create the AWS resources is the setup wizard in the CLI, which prints the variables below:

```bash
npx @pigeons/cli setup aws --domain example.com
```

Put the variables in a `.env` file and start the server in the same directory:

```bash
npx @pigeons/core
```

The server applies its database migrations, prints an API key on the first start (save it, it is shown only once) and listens on port 3891. Its data is stored in `./data/pigeons.db`.

To install it instead of running it with `npx`:

```bash
npm install -g @pigeons/core
pigeons-server
```

The same server is published as a Docker image, `ghcr.io/pigeons-dev/pigeons`:

```bash
docker run -d --env-file .env -p 3891:3891 \
  -v pigeons-data:/app/packages/core/data \
  ghcr.io/pigeons-dev/pigeons:latest
```

The server in the container runs as the unprivileged `node` user, and the image has a health check on `/health`.

## Configuration

Variables come from the environment or from a `.env` file in the directory the server starts in. Variables already set in the environment win.

| Variable | Required | Default | Description |
|---|---|---|---|
| `PIGEONS_AWS_ACCESS_KEY_ID` | No | IAM role | AWS access key. Leave both key variables out to use an IAM role or the AWS default credentials |
| `PIGEONS_AWS_SECRET_ACCESS_KEY` | No | IAM role | AWS secret key |
| `PIGEONS_AWS_REGION` | Yes | | AWS region, such as `us-east-1` |
| `PIGEONS_FROM_EMAIL` | Yes | | Default sender address |
| `PIGEONS_PORT` | No | `3891` | Port the server listens on |
| `PIGEONS_DATABASE_URL` | No | `file:data/pigeons.db` | libSQL URL, such as a Turso database |
| `PIGEONS_CONFIGURATION_SET` | No | | SES configuration set for delivery, bounce, complaint and open events |
| `PIGEONS_INBOUND_S3_BUCKET` | No | | S3 bucket the SES receipt rule writes inbound mail to |
| `PIGEONS_INBOUND_S3_KEY_PREFIX` | No | `inbound/` | Key prefix of inbound mail in that bucket |
| `PIGEONS_SNS_TOPIC_ARNS` | No | Topics in your AWS account | Comma-separated SNS topic ARNs the server accepts events and inbound mail from |
| `PIGEONS_BASE_URL` | No | | Public https URL of the server, used in unsubscribe and open-tracking links |
| `PIGEONS_API_KEY` | No | Generated | An API key to start with (`pgn_` and at least 32 characters). When set, no key is printed to the log |
| `PIGEONS_ENCRYPTION_KEY` | No | | Encrypts webhook secrets in the database. 32 random bytes as base64: `openssl rand -base64 32`. Keep it safe: without it the stored secrets cannot be read |
| `PIGEONS_PREVIOUS_ENCRYPTION_KEYS` | No | | Older keys, comma-separated, when you replace the key. Secrets are re-encrypted with the new key at startup |
| `PIGEONS_OPEN_TRACKING` | No | `false` | Add an open-tracking pixel to HTML email (needs `PIGEONS_BASE_URL`) |
| `PIGEONS_WORKER_POLL_INTERVAL` | No | `1000` | How often the job worker checks for work, in milliseconds |

## Connect SES events and inbound mail

SES reports deliveries, bounces, complaints and opens, and hands over inbound mail, through two SNS topics. Subscribe them to the server over HTTPS; `pigeons setup aws` prints the exact commands.

| SNS topic | Endpoint |
|---|---|
| Events (from the configuration set) | `POST https://<your-server>/v1/internal/ses/events` |
| Inbound (from the receipt rule) | `POST https://<your-server>/v1/internal/ses/inbound` |

The server confirms the subscriptions itself. It checks the signature of every SNS message and only accepts topics in your own AWS account, or only the topics listed in `PIGEONS_SNS_TOPIC_ARNS` when that is set.

## The API

Every request sends the API key in the `x-api-key` header.

A key created without scopes has full access. Scopes limit it:

| Scope | Allows |
|---|---|
| `contacts` | Reading and writing one resource: `emails`, `inboxes`, `contacts`, `templates`, `campaigns`, `sequences`, `topics`, `webhooks`, `domains`, `api_keys` or `stats` |
| `contacts:read` | Only `GET` requests on that resource |
| `contacts:write` | Only `POST`, `PATCH`, `PUT` and `DELETE` requests on that resource. `emails:send` is the same as `emails:write` |
| `inbox:inb_...` | One inbox: read it, read and send its messages, read and update its threads. Made for one agent per inbox |

A key cannot create a key with more access than it has. A request outside a key's scopes gets `403`.

| Path | What it does |
|---|---|
| `/v1/emails` | Send, schedule, batch, look up and cancel email |
| `/v1/inboxes` | Agent inboxes, their messages and their threads |
| `/v1/domains` | Sending domains, DNS verification and deliverability stats |
| `/v1/templates` | Templates, with previews |
| `/v1/contacts` | Contacts, tags, properties and unsubscribes |
| `/v1/campaigns`, `/v1/sequences`, `/v1/topics` | Campaigns, multi-step sequences and subscription topics |
| `/v1/webhooks` | Webhooks for email, inbox, contact, campaign and sequence events, signed with a timestamp (Standard Webhooks). URLs must use https |
| `/v1/u/:token` | The public unsubscribe link in marketing email. No key needed |
| `/v1/api-keys`, `/v1/stats` | API keys and sending stats |
| `/health` | Health check with the server version, no key needed |

Use the API from the [TypeScript and Python SDKs](https://github.com/pigeons-dev/pigeons-sdks), the [CLI](https://www.npmjs.com/package/@pigeons/cli) or the [MCP server](https://www.npmjs.com/package/@pigeons/mcp). The full reference is in the [docs](https://pigeons.dev/docs).

## Templates

A template body is one of two kinds, and both work for single emails, campaigns and sequences:

- **HTML** with `{{name}}` placeholders, filled from the email's `data`.
- **JSX**: a function named `Template` that receives `data` and returns React Email components or HTML tags.

JSX template code runs in a sandbox with no access to the server. It can use plain JavaScript, your own function components, and the components and themes of `@react-email/components`. React hooks, Node APIs, network calls and `Intl` are not available, and a template that runs for more than one second is stopped.

In campaigns and sequences a template also gets the contact it is sent to: `email`, `firstName`, `lastName`, the contact's custom properties, and `unsubscribeUrl`, the contact's own unsubscribe link. Use them as `{{firstName}}` in an HTML template and as values in a JSX one. The campaign's own data works as a default, for example `firstName: "there"` for contacts without a first name. Contact values are escaped, so a contact cannot put markup into your email. Set `PIGEONS_BASE_URL` to the server's public https URL for the link and the one-click unsubscribe header to be added.

## License

Apache 2.0
