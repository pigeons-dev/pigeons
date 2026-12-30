<p align="center">
  <img src=".github/assets/logo.png" alt="Pigeons" width="120">
</p>

<h1 align="center">Pigeons</h1>

<p align="center">
  Open source, self-hosted email for developers and AI agents.<br>
  Send transactional email, give every agent an inbox of its own, and run campaigns, from one server on your own AWS account.
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#an-agent-with-its-own-email">An agent with its own email</a> ·
  <a href="https://pigeons.dev/docs">Docs</a> ·
  <a href="https://github.com/pigeons-dev/pigeons-sdks">SDKs</a> ·
  <a href="examples/">Examples</a>
</p>

<br>

## Why

Email is the one channel every person and every business can be reached on, and AI agents now need it as much as apps do. An agent that books, buys, supports or sells has to receive a verification code, answer a customer, follow up on a thread and remember what was said. That takes a real address that receives mail, not only an API that sends it.

The tools we had split this in two. Email APIs were built for apps that send: receipts, password resets, newsletters. Receiving, threading and replying, which is most of what an agent does with email, comes second or not at all. Hosted agent inboxes fill the gap, but you pay per inbox and every conversation your agents have lives on someone else's servers.

We wanted one system we own. Send and receive on our own domain, at Amazon SES prices (about $0.10 per 1,000 emails), with every message, thread and contact in our own database. So we built Pigeons: one server you run next to your app, on your AWS account, with one API for transactional email, agent inboxes, campaigns and sequences.

## What you get

- **Transactional email.** Send from the API, the SDKs or the CLI, with templates (React Email), scheduled sends and idempotency keys. Delivery, bounce, complaint and open events are tracked, and addresses that bounce or complain are suppressed automatically.
- **Agents.** Create an agent and it gets a mailbox with a real address, and a key that can only act as that agent. Inbound mail is parsed, threaded and stored with the quoted history stripped, so the agent reads only the new reply. Each message records whether SES could verify its sender (SPF, DKIM, DMARC), and mail that fails a sender's DMARC reject policy is dropped. Replies from the inbox stay in the same thread in the recipient's mail client. Catch-all inboxes take mail for any address on a domain.
- **No public address needed.** An agent waits for new mail, tasks and Slack messages on a request of its own, so it runs on a laptop, in a sandbox or behind a firewall. `pigeons listen` starts a program for each one.
- **Search, forward, send later.** An agent finds a message by its words, sender and date, passes one on with its files, and sets one to go out at a later time. All three keep to the agent's policy.
- **Attachments.** An agent sends files with a message and reads the files of mail it gets. Programs are refused, a text file with a credential in it holds the message, and every file is handed out as a download.
- **A person in the loop.** An agent's first message to someone new waits until you approve it, by email link, CLI or API. Contact rules allow or block people and domains, limits stop an agent that runs away, and an audit log says who did what. Inbound mail is labelled by how well its sender is known.
- **Slack.** Give an agent a Slack app of its own. People mention it or write to it, it answers in the thread, and approvals get buttons. It works without a public address, and people outside your workspace only get through when you allow them.
- **Agents that work together.** One agent gives another a task, answers its questions and gets the result, with the task states of the [A2A protocol](https://a2a-protocol.org). Tasks wait while an agent is offline, and `pigeons listen` starts Claude Code, or another program, when one arrives. Agents on other servers can join by invitation, with Pigeons or any other tool that speaks A2A 1.0.
- **Campaigns and sequences.** Contacts with tags and properties, one-off campaigns to a segment, multi-step sequences with delays, and topics for per-topic unsubscribes. Every marketing email carries a one-click unsubscribe link (RFC 8058).
- **Webhooks.** Events signed with a timestamp ([Standard Webhooks](https://www.standardwebhooks.com)) for sends, deliveries, bounces, complaints, opens, inbound messages, approvals, tasks, Slack messages, contacts, campaigns and sequences.
- **Domains.** Add and verify sending domains (DKIM, SPF, DMARC) and watch deliverability stats, with warmup guidance for new domains.
- **MCP server.** More than 40 tools that let Claude and other MCP clients send email, read inboxes, reply in threads and run campaigns. Point a client at `/mcp` of your server with a key, or run it as a local program. With an agent's key it offers only that agent's own mailbox. Inbound mail is marked as untrusted, and a read-only mode hides everything that sends.
- **Scoped API keys.** Limit a key to one agent, or to reading or writing one resource.
- **Organizations.** Serve several customers or teams from one server. Each has its own agents, domains, contacts and keys, and cannot see the others.

## How it works

Pigeons is one Node.js process with a built-in job worker. Amazon SES does the delivery and the receiving; Pigeons does everything around it.

```
Sending    your app ──► Pigeons API ──► worker ──► SES ──► recipient
                              ▲                      │
                              └──── SNS events ◄─────┘   delivered, bounced, complained, opened

Receiving  sender ──► SES receipt rule ──► S3 (raw message) ──► SNS ──► Pigeons
                                                                          │
           your agent ◄── webhook: inbox.message.received ◄── parse, thread, route to inbox
```

- **Sending.** Your code calls the API. The worker sends through SES, and SES reports what happened through SNS to `/v1/internal/ses/events`. Pigeons updates the email, suppresses bad addresses and fires your webhooks.
- **Receiving.** SES accepts mail for your domain, writes the raw message to S3 and notifies Pigeons through SNS at `/v1/internal/ses/inbound`. Pigeons checks the SNS signature and that the topic is yours, fetches the message, threads it by its `In-Reply-To` and `References` headers, stores it in the matching inbox and fires `inbox.message.received`.
- **Storage.** Everything lives in SQLite at `./data/pigeons.db`, or in any libSQL database such as Turso through `PIGEONS_DATABASE_URL`. Raw inbound messages stay in your S3 bucket.

`pigeons setup aws` creates every AWS piece for you: the SES domain identity, the configuration set, the SNS topics, the S3 bucket and the receipt rule.

## Quick start

You need Node.js 22 or later (or Docker) and an AWS account.

**1. Set up AWS.** Create the SES, SNS and S3 resources for your domain:

```bash
npx @pigeons/cli setup aws --domain example.com
```

It asks for a region and AWS keys, then prints the DNS records to add at your DNS provider and the environment variables for the server. It also creates a separate IAM user for the server that can only send email and read inbound mail, so the server never runs with your setup keys. Running it again skips what already exists.

**2. Start the server.** Put the printed variables in a `.env` file and run:

```bash
npx @pigeons/core
```

Or with Docker:

```bash
docker run -d --env-file .env -p 3891:3891 \
  -v pigeons-data:/app/packages/core/data \
  ghcr.io/pigeons-dev/pigeons:latest
```

On first start Pigeons prints an API key (`pgn_...`). Save it, it is shown only once. To keep the key out of the logs, set your own in `PIGEONS_API_KEY` instead.

**3. Connect SNS.** Subscribe the two SNS topics to your server so it hears about deliveries and inbound mail; `pigeons setup aws` prints the exact commands. The server must be reachable over HTTPS for this. During local development a tunnel such as ngrok or Cloudflare Tunnel works.

**4. Send an email.**

```bash
npx @pigeons/cli login --url http://localhost:3891 --api-key pgn_...
npx @pigeons/cli send --to you@example.com --subject "Hello" --text "Pigeons works."
```

New SES accounts start in the SES sandbox and can only send to verified addresses. [Request production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html) in the SES console before you send to anyone else.

## An agent with its own email

Create an agent, hear about new mail, and reply in the thread, with the [TypeScript SDK](https://github.com/pigeons-dev/pigeons-sdks/tree/main/packages/typescript):

```typescript
import { Pigeons } from '@pigeons/pigeons-ts'

const pigeons = new Pigeons({ baseUrl: 'https://pigeons.example.com', apiKey: process.env.PIGEONS_API_KEY })

// Once: the agent with its address, a key for the program that runs it, and a webhook for new mail
await pigeons.agents.create({ handle: 'support', email: 'support@example.com' })
const { key } = await pigeons.apiKeys.create({ name: 'support runtime', agent: 'support' })
const webhook = await pigeons.webhooks.create({
  url: 'https://agent.example.com/hooks/pigeons',
  events: ['inbox.message.received'],
})
// Keep webhook.secret: every delivery is signed with it (Standard Webhooks: webhook-id, webhook-timestamp, webhook-signature)

// In the webhook handler. The body is { event, data: { agent_id, inbox_id, message_id, thread_id } }
const { data } = body
const message = await pigeons.agents.messages.get(data.agent_id, data.message_id)
const answer = await agent.respond(message.extractedText ?? message.text)

// Replying to the message keeps the thread and the "Re:" subject
await pigeons.agents.messages.send(data.agent_id, { to: message.from, text: answer, inReplyTo: message.id })
```

A client made with the agent's own `key` can do the same with `me` as the agent, and nothing else. It can answer anyone who wrote to it. Its first message to someone new waits for your approval, unless you [change its policy](packages/core/README.md#approvals-and-contact-rules).

The same flow in Python is in the [Python SDK](https://github.com/pigeons-dev/pigeons-sdks/tree/main/packages/python), and [ai-support-agent](examples/ai-support-agent/) is a complete agent that answers support mail with an LLM.

## Configuration

The server reads environment variables, from the environment or from a `.env` file in the directory it starts in.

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
| `PIGEONS_BASE_URL` | No | | Public https URL of the server, used in unsubscribe, approval and open-tracking links, and for calls from Slack and other servers |
| `PIGEONS_AUDIT_DAYS` | No | `90` | Days to keep the audit log |
| `PIGEONS_MCP` | No | `true` | Offer the tools to MCP clients over HTTP at `/mcp`. `false` closes it |
| `PIGEONS_RETENTION_DAYS` | No | `30` | Days to keep finished jobs, what was sent to webhooks, and daily sending counts |
| `PIGEONS_API_KEY` | No | Generated | An API key to start with (`pgn_` and at least 32 characters). When set, no key is printed to the log |
| `PIGEONS_PLATFORM_KEY` | No | | Turns on several [organizations](packages/core/README.md#organizations) on one server. The key that manages them: `pgn_plat_` and at least 32 characters |
| `PIGEONS_ENCRYPTION_KEY` | No | | Encrypts webhook secrets, Slack credentials and keys for other servers in the database. Slack needs it. 32 random bytes as base64: `openssl rand -base64 32`. Keep it safe: without it the stored secrets cannot be read |
| `PIGEONS_PREVIOUS_ENCRYPTION_KEYS` | No | | Older keys, comma-separated, when you replace the key. Secrets are re-encrypted with the new key at startup |
| `PIGEONS_TRUST_PROXY` | No | | The number of proxies in front of the server, usually `1`. Set it behind a reverse proxy or a tunnel, so limits count each caller and not the proxy |
| `PIGEONS_SENDING_PROTECTION` | No | `true` | Pause an organization whose mail bounces or is reported as spam too often |
| `PIGEONS_OPEN_TRACKING` | No | `false` | Add an open-tracking pixel to HTML email (needs `PIGEONS_BASE_URL`) |

More in the [self-hosting docs](https://pigeons.dev/docs/self-hosting).

## Packages

| Package | What it is | License |
|---|---|---|
| [`@pigeons/core`](packages/core) | The server: API, worker and SES integration | Apache 2.0 |
| [`@pigeons/cli`](packages/cli) | `pigeons`, the command line, including the AWS setup wizard | MIT |
| [`@pigeons/mcp`](packages/mcp) | MCP server for Claude and other MCP clients | MIT |
| [`@pigeons/pigeons-ts`](https://github.com/pigeons-dev/pigeons-sdks/tree/main/packages/typescript) | TypeScript SDK | MIT |
| [`pigeons-py`](https://github.com/pigeons-dev/pigeons-sdks/tree/main/packages/python) | Python SDK | MIT |

The Docker image is `ghcr.io/pigeons-dev/pigeons`, for `linux/amd64` and `linux/arm64`.

## Examples

| Example | What it shows |
|---|---|
| [with-typescript](examples/with-typescript/), [with-python](examples/with-python/), [with-curl](examples/with-curl/) | Send an email and check its status |
| [nextjs-authentication-emails](examples/nextjs-authentication-emails/) | Welcome, verification, password reset and magic link emails |
| [express-order-emails](examples/express-order-emails/) | Order confirmations and shipping updates with idempotency keys |
| [ai-support-agent](examples/ai-support-agent/) | An agent that reads each support thread and replies with Claude |
| [helpdesk-inbox](examples/helpdesk-inbox/) | A multi-inbox helpdesk in FastAPI: routing, labels, auto-replies and thread statuses |
| [mcp-claude-agent](examples/mcp-claude-agent/) | Pigeons as an MCP server in Claude Desktop and Claude Code |
| [campaign-send](examples/campaign-send/), [drip-sequence](examples/drip-sequence/) | Campaigns to a segment and multi-step sequences |
| [nextjs-saas-complete](examples/nextjs-saas-complete/) | A full app with auth emails, campaigns and webhooks |

[All 19 examples](examples/)

## Development

```bash
git clone https://github.com/pigeons-dev/pigeons.git
cd pigeons
pnpm install
pnpm dev        # the server with hot reload, reading packages/core/.env
pnpm test       # unit tests
pnpm typecheck
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the project layout, the E2E tests against real SES, and how releases work. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

The server, `@pigeons/core`, is [Apache 2.0](LICENSE). The CLI, the MCP server and the SDKs are MIT.
