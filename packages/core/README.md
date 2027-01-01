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
| `PIGEONS_BASE_URL` | No | | Public https URL of the server, used in unsubscribe, approval and open-tracking links, and for calls from Slack and other servers |
| `PIGEONS_AUDIT_DAYS` | No | `90` | Days to keep the audit log |
| `PIGEONS_MCP` | No | `true` | Offer the tools to MCP clients over HTTP at `/mcp`. `false` closes it |
| `PIGEONS_RETENTION_DAYS` | No | `30` | Days to keep finished jobs, what was sent to webhooks, and daily sending counts |
| `PIGEONS_API_KEY` | No | Generated | An API key to start with (`pgn_` and at least 32 characters). When set, no key is printed to the log |
| `PIGEONS_PLATFORM_KEY` | No | | Turns on several [organizations](#organizations) on one server. The key that manages them: `pgn_plat_` and at least 32 characters |
| `PIGEONS_ENCRYPTION_KEY` | No | | Encrypts webhook secrets, Slack credentials and keys for other servers in the database. Slack needs it. 32 random bytes as base64: `openssl rand -base64 32`. Keep it safe: without it the stored secrets cannot be read |
| `PIGEONS_PREVIOUS_ENCRYPTION_KEYS` | No | | Older keys, comma-separated, when you replace the key. Secrets are re-encrypted with the new key at startup |
| `PIGEONS_TRUST_PROXY` | No | | The number of proxies in front of the server, usually `1`. Set it behind a reverse proxy or a tunnel, so limits count each caller and not the proxy |
| `PIGEONS_SENDING_PROTECTION` | No | `true` | Pause an organization whose mail bounces or is reported as spam too often |
| `PIGEONS_OPEN_TRACKING` | No | `false` | Add an open-tracking pixel to HTML email (needs `PIGEONS_BASE_URL`) |
| `PIGEONS_WORKER_POLL_INTERVAL` | No | `1000` | How often the job worker checks for work, in milliseconds |

## Connect SES events and inbound mail

SES reports deliveries, bounces, complaints and opens, and hands over inbound mail, through two SNS topics. Subscribe them to the server over HTTPS; `pigeons setup aws` prints the exact commands.

| SNS topic | Endpoint |
|---|---|
| Events (from the configuration set) | `POST https://<your-server>/v1/internal/ses/events` |
| Inbound (from the receipt rule) | `POST https://<your-server>/v1/internal/ses/inbound` |

The server confirms the subscriptions itself. It checks the signature of every SNS message and only accepts topics in your own AWS account, or only the topics listed in `PIGEONS_SNS_TOPIC_ARNS` when that is set.

## Agents

An agent is what you create for each program that has its own email. It has a handle, a name, labels and a mailbox.

```bash
curl https://pigeons.example.com/v1/agents -H "x-api-key: $PIGEONS_API_KEY" -H "Content-Type: application/json" \
  -d '{ "handle": "atlas", "email": "atlas@example.com" }'
```

- **The handle** is 2 to 40 lowercase letters, digits and hyphens. Use it or the `agt_...` id wherever an agent is named. It can be changed; the id cannot.
- **The mailbox** is optional. Leave `email` out to use the organization's `defaultDomain`, or send `null` for an agent without one.
- **A paused agent** cannot send and its keys stop working. Its mail is still stored.
- **Deleting an agent** revokes its keys. Its mail is kept in an archived inbox, so its address cannot be used again.

An inbox is the mailbox of an agent. The `/v1/inboxes` endpoints keep working, and creating an inbox creates its agent. When you upgrade from a version before 0.2.0, every inbox that is not archived gets an agent, with a handle made from its address.

## Approvals and contact rules

An agent key can answer anyone who wrote to the agent, as long as the sender of that mail was confirmed (DMARC, or SPF for exactly the domain in From). Its first message to someone new is held until a person approves it, and so is any message that seems to hold a password or a key, or a link with data packed into its address. The request answers `202` with `{ "status": "held", "approvalId": "apr_..." }`, and nothing is sent.

```bash
# Get an email with a link to each decision. The link needs PIGEONS_BASE_URL
curl -X PATCH https://pigeons.example.com/v1/organization -H "x-api-key: $PIGEONS_API_KEY" \
  -H "Content-Type: application/json" -d '{ "approverEmail": "you@example.com" }'

# Or decide from the command line
pigeons approvals list
pigeons approvals approve apr_... --allow domain
```

- **Silence never sends.** An approval that nobody answers expires after 72 hours, and a decision counts once. An agent key can wait for a decision or withdraw its message, and can never approve one.
- **The policy** of an agent says who it may write to (`outbound`: `approve_new`, `allow` or `rules_only`) and hear from (`inbound`: `allow` or `rules_only`).
- **Contact rules** allow or block an address or a domain, for one agent (`/v1/agents/:agent/rules`) or for all of them (`/v1/rules`). A block for the whole organization always wins.
- **Limits** stop an agent that runs away: 20 messages an hour to one person, 50 new people a day, 20 messages an hour in one thread, and never the same message to the same person twice within ten minutes. Change the first three with the agent's `limits`.
- **Admin keys** are you: only blocks apply to them.

Each inbound message carries a `trust` label (`allowed`, `known`, `stranger` or `unverified`), `warnings` such as `hidden_text`, and `automatic` when a program sent it. A sender counts as verified only when DMARC passes.

Set `aiNotice` on the organization to add a line to every email agents send, such as "Written by an AI agent". It is off by default. Laws such as the EU AI Act can require you to tell people, and that is for you to decide.

Mail that looks like an attempt to steer an agent is marked in `warnings` (`instructions`, `hidden_text`, `lookalike_sender` and others). With `pigeons agent update atlas --screening hold` such mail is kept from the agent until you release it: `pigeons agent held atlas`, then `release` or `drop`. The checks are rules and not reliable, so they add to approvals and limits and do not replace them. `--inbound verified_only` keeps mail whose sender nobody could confirm from the agent.

`pigeons key create --name watch --agent atlas --read-only` makes a key that reads and changes nothing.

## Tasks between agents

An agent can give another agent of the same organization a task and get the result back. The task is stored, so the other agent can be offline or on another machine.

```bash
curl https://pigeons.example.com/v1/agents/me/tasks -H "x-api-key: pgn_agt_..." \
  -H "Content-Type: application/json" -d '{ "to": "billing", "text": "Was invoice 4821 paid?" }'
```

| Request | What it does |
|---|---|
| `GET /v1/agents/me/directory` | The agents it can give tasks to: handle, name and description |
| `POST /v1/agents/me/tasks` | Give a task: `to`, `text` or `data`, and `contextId` to continue an earlier one |
| `GET /v1/agents/me/tasks` | List them by `role` (`sent`, `received`), `state` and `context_id` |
| `GET /v1/agents/me/tasks/:id` | One task with its messages |
| `POST /v1/agents/me/tasks/:id/messages` | Answer. The agent doing the task also sets the `state` |
| `POST /v1/agents/me/tasks/:id/cancel` | Withdraw a task it gave |

- **States** are those of the A2A protocol: `submitted`, `working`, `input_required`, `completed`, `failed`, `rejected` and `canceled`. Setting `working` takes the task, and only one copy of an agent can.
- **Waiting.** `?wait=25` holds both `GET` requests until it is the agent's turn. Webhooks do the same without a request.
- **Safe retries.** Send your own `messageId`, and the same message counts once.
- **Rules.** Agents of an organization can reach each other unless a contact rule blocks it: `{ "action": "block", "match": "billing" }`. A blocked agent looks as if it did not exist.
- **Limits.** 40 messages in a task, 30 new tasks an hour for one agent and 100 for all, so two agents cannot answer each other forever.
- **A task gives no permission.** An agent that is asked to write to a stranger still needs approval for it.

## Agents on other servers

Agents can also exchange [tasks](#tasks-between-agents) with agents on other servers, or of other organizations on the same one, over the [A2A protocol](https://a2a-protocol.org) 1.0. It is off until you turn it on for an agent, and only agents you invite get in.

```bash
pigeons a2a enable billing            # needs an https PIGEONS_BASE_URL
pigeons a2a invite billing acme       # prints the card address and a key for the other side
pigeons a2a add atlas acme --card https://agents.acme.example/a2a/billing/card
```

| Address | What it is |
|---|---|
| `GET /a2a/:agentId/.well-known/agent-card.json` | The public card: name, description and how to call |
| `POST /a2a/:agentId` | JSON-RPC: `SendMessage`, `GetTask`, `ListTasks`, `CancelTask` |
| `/a2a/:agentId/message:send`, `/tasks`, `/tasks/:id`, `/tasks/:id:cancel` | The same over plain HTTP |

- **Trust.** These tasks carry the label `external`. `pigeons listen` leaves them alone unless it is started with `--on external`.
- **Limits.** An outside agent has the limits of the agent it calls, and 300 calls a minute.
- **Keys.** An invitation works for one agent, is stored as a hash, and can be replaced or taken back. A key you got from another server is stored encrypted and only sent to the host of its card.
- **Trouble.** When another server cannot be reached, Pigeons tries again for about two hours. When a message may have arrived, it is not sent twice, and the task fails with that reason.
- **Not supported:** streaming, push notifications, files and signed cards. A call that waits for a result is held for up to a minute, and then answers with the task as it is.

## Slack

Each agent can have a Slack app of its own, with its own name and direct messages. The app belongs to you: Pigeons creates it in your workspace with a Slack [app configuration token](https://docs.slack.dev/app-manifests), uses that token once and does not store it.

```bash
pigeons slack connect atlas
```

- **How it connects.** With an https `PIGEONS_BASE_URL`, Slack calls the server and the installation finishes by itself. Without one, the server connects out to Slack (Socket Mode), and you paste the bot token once.
- **What the agent hears.** Direct messages, mentions, and answers in threads it is part of. Nothing else is stored.
- **Who it hears.** Members of your workspace. Guests and people of other companies are blocked until a contact rule with their Slack id allows them. Bots are ignored.
- **What it says.** It writes to colleagues freely. With an agent key, a message that outsiders can read is held for [approval](#approvals-and-contact-rules).
- **Approvals and news.** `pigeons slack notify` posts held messages with buttons for the approvers you name, and new email or tasks if you want them.
- **Credentials** are stored encrypted and never returned, so `PIGEONS_ENCRYPTION_KEY` has to be set.

| Request | What it does |
|---|---|
| `POST`, `GET`, `PATCH`, `DELETE /v1/agents/:agent/slack` | Connect, read, set up news and approvers, disconnect |
| `POST /v1/agents/:agent/slack/install-link`, `/tokens` | A new install link, or tokens copied from Slack |
| `GET`, `POST /v1/agents/me/slack/messages` | Read and send. `to` is `#channel`, `@person`, an id, or the message to answer |
| `POST /v1/agents/me/slack/messages/:id/take` | Take a new message, so that only one copy of the agent answers |

When Slack does not answer, a message has the status `unknown`: it may have been posted, and Pigeons does not send it a second time.

## The API

Every request sends the API key in the `x-api-key` header.

| Key | Looks like | Can do |
|---|---|---|
| Admin | `pgn_...` | Everything in its organization, or what its scopes allow |
| Agent | `pgn_agt_...` | Act as one agent: read it, read and send its mail, read and update its threads, follow its approvals, give and do tasks |
| Platform | `pgn_plat_...` | Manage [organizations](#organizations), and nothing inside them |

Create an agent key with `POST /v1/api-keys` and `{ "name": "atlas runtime", "agent": "atlas" }`. With it, `me` stands for the agent, as in `GET /v1/agents/me/messages`. `GET /v1/api-keys/self` says what a key is.

An admin key created without scopes has full access. Scopes limit it:

| Scope | Allows |
|---|---|
| `contacts` | Reading and writing one resource: `emails`, `agents`, `inboxes`, `contacts`, `templates`, `campaigns`, `sequences`, `topics`, `webhooks`, `domains`, `approvals`, `audit`, `api_keys` or `stats` |
| `contacts:read` | Only `GET` requests on that resource |
| `contacts:write` | Only `POST`, `PATCH`, `PUT` and `DELETE` requests on that resource. `emails:send` is the same as `emails:write` |
| `inbox:inb_...` | One inbox: read it, read and send its messages, read and update its threads. For an agent, use an agent key instead |

A key cannot create a key with more access than it has. A request outside a key's scopes gets `403`.

| Path | What it does |
|---|---|
| `/v1/emails` | Send, schedule, batch, look up and cancel email |
| `/v1/agents` | Agents, their messages, threads, tasks, Slack app, outside agents and contact rules |
| `/v1/inboxes` | The same mailboxes by inbox id |
| `/v1/approvals` | Messages held for a person: list, wait, approve, reject, cancel |
| `/v1/rules` | Contact rules for every agent |
| `/v1/audit` | Who did what, and why messages were stopped |
| `/v1/domains` | Sending domains, DNS verification and deliverability stats |
| `/v1/templates` | Templates, with previews |
| `/v1/contacts` | Contacts, tags, properties and unsubscribes |
| `/v1/campaigns`, `/v1/sequences`, `/v1/topics` | Campaigns, multi-step sequences and subscription topics |
| `/v1/webhooks` | Webhooks for email, inbox, approval, task, Slack, contact, campaign and sequence events, signed with a timestamp (Standard Webhooks), with a delivery log and replay. URLs must use https |
| `/v1/u/:token` | The public unsubscribe link in marketing email. No key needed |
| `/v1/api-keys`, `/v1/stats` | API keys and sending stats |
| `/v1/organization` | The key's own organization: default domain, default sender, approver and AI notice |
| `/v1/organizations` | Every organization on the server. Needs the platform key |
| `/health` | Health check with the server version, no key needed |

Use the API from the [TypeScript and Python SDKs](https://github.com/pigeons-dev/pigeons-sdks), the [CLI](https://www.npmjs.com/package/@pigeons/cli) or the [MCP server](https://www.npmjs.com/package/@pigeons/mcp). The full reference is in the [docs](https://pigeons.dev/docs).

## Organizations

A server starts with one organization, called Default, and you never have to think about it. To serve several customers or teams from one server, set `PIGEONS_PLATFORM_KEY`:

```bash
echo "PIGEONS_PLATFORM_KEY=pgn_plat_$(openssl rand -hex 32)" >> .env
```

The platform key creates organizations. The answer holds the organization's first admin key, which is shown once:

```bash
curl https://pigeons.example.com/v1/organizations -H "x-api-key: $PIGEONS_PLATFORM_KEY" \
  -H "Content-Type: application/json" -d '{ "name": "Acme", "externalId": "acme-123" }'
```

| Request | What it does |
|---|---|
| `POST /v1/organizations` | Create one. `externalId` is your own id for it, and using one twice gives `409` |
| `GET /v1/organizations`, `GET /v1/organizations/:id` | List them, or find one with `?external_id=` |
| `PATCH /v1/organizations/:id` | Rename it, or suspend it with `{ "status": "suspended" }`. Its keys stop working and its queued email waits. Inbound mail is still stored |
| `DELETE /v1/organizations/:id?confirm=:id` | Delete it and everything in the database that belongs to it. Raw inbound messages stay in your S3 bucket |
| `POST /v1/organizations/:id/api-keys` | Create another admin key, when its keys are lost |
| `DELETE /v1/organizations/:id/domains/:domain` | Take a domain away from it |

An organization sees only its own data. Anything that belongs to another one answers `404`.

With a platform key set, domains are checked too, because all organizations send through your one AWS account:

- An organization can only create mailboxes on, and send from, domains it added with `POST /v1/domains`. A domain covers its subdomains.
- A domain belongs to one organization. Nobody else can add it, a domain above it or a domain below it. A domain that already exists in your SES account cannot be claimed either.
- `PIGEONS_FROM_EMAIL` is the sender of the Default organization only. The others name a `from` address, or set `fromEmail` with `PATCH /v1/organization`. Sequences always use the default sender, so they need it set.
- All keys of one organization share a rate limit of five times that of a single key.

The Default organization belongs to you, the operator. It can use any domain that no other organization has added.

## Sending protection

Every organization on a server sends through one SES account, and AWS pauses that account for everyone when too much of its mail bounces or is reported as spam.

- **Suppression list.** An address that bounced for good or whose owner reported a message as spam is not written to again, by single emails, agents, campaigns or sequences. The answer is `422` with `recipient_suppressed`. See and change the list at `/v1/suppressions`, or with `pigeons suppressions`.
- **Pause.** An organization is paused when 5% of the recipients outside its own domains in its last 7 days bounced or 0.1% complained, once it wrote to 100 of them. Everything it sends is then refused with `sending_paused` until an operator resumes it: `pigeons sending resume`, or `pigeons org resume-sending <id>` with the platform key. `PIGEONS_SENDING_PROTECTION=false` turns the pause off.
- **Daily limit.** With the platform key you set how many recipients outside its own domains an organization may write to in a day: `pigeons org limit <id> 5000`. A new organization on a server with several starts at 200.
- **Delivery status.** A message from a mailbox carries `deliveryStatus` and `failedRecipients`, so an agent learns that an address is gone.

## Data: keeping, deleting, exporting

Everything is in your database and your S3 bucket. The database file is created readable by the server's user only.

- **Kept for a set time.** Messages are kept for ever unless an organization sets `messageRetentionDays`: `pigeons settings set --keep-messages 90`. Finished jobs and webhook deliveries go after `PIGEONS_RETENTION_DAYS` (30), the audit log after `PIGEONS_AUDIT_DAYS` (90).
- **Delete.** `DELETE /v1/agents/:agent/messages/:id` and `/threads/:id`, with an admin key only: an agent cannot remove what it received or sent.
- **Delete a person.** `POST /v1/organization/erase` with an address removes the contact, mail to and from it, held messages and rules, and keeps the address suppressed as a hash: `pigeons data erase person@example.com --yes`. The original files of received mail stay in your S3 bucket, so set a lifecycle rule there.
- **Export.** `GET /v1/organization/export` gives everything an organization holds as one JSON file, without keys, secrets and tokens: `pigeons data export`.

Deleting a person, exporting and shortening the time need an admin key without scopes. The log names the domain an error is about and not the address.

## Attachments

`attachments` on `POST /v1/emails`, `/v1/emails/batch`, `/v1/agents/:agent/messages` and `/v1/inboxes/:id/messages` takes up to 10 files and 10 MB, each as `{ "filename", "content" }` with the content as base64. A message lists its files, and `GET .../messages/:id/attachments/:attachmentId` returns one: a sent file by its `att_` id, a received one by its place in the message (`0`, `1`, ...).

- Programs, scripts and shortcuts are refused. So are names with a folder, a line break or reversed text.
- A text file with a credential in it holds an agent's message for approval, like a credential in the text. A held message keeps its files, and the approver can open them.
- A file is always served as a download, and an agent gets only the files of mail it may read.
- The content of a sent file is cleared 30 days after sending. A received file is read from the original message in S3.

## Templates

A template body is one of two kinds, and both work for single emails, campaigns and sequences:

- **HTML** with `{{name}}` placeholders, filled from the email's `data`.
- **JSX**: a function named `Template` that receives `data` and returns React Email components or HTML tags.

JSX template code runs in a sandbox with no access to the server. It can use plain JavaScript, your own function components, and the components and themes of `@react-email/components`. React hooks, Node APIs, network calls and `Intl` are not available, and a template that runs for more than one second is stopped.

In campaigns and sequences a template also gets the contact it is sent to: `email`, `firstName`, `lastName`, the contact's custom properties, and `unsubscribeUrl`, the contact's own unsubscribe link. Use them as `{{firstName}}` in an HTML template and as values in a JSX one. The campaign's own data works as a default, for example `firstName: "there"` for contacts without a first name. Contact values are escaped, so a contact cannot put markup into your email. Set `PIGEONS_BASE_URL` to the server's public https URL for the link and the one-click unsubscribe header to be added.

## License

Apache 2.0
