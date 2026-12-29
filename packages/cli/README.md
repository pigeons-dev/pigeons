<img src="https://raw.githubusercontent.com/pigeons-dev/pigeons/main/.github/assets/logo.png" alt="Pigeons" width="64">

# @pigeons/cli

`pigeons`, the command line for [Pigeons](https://github.com/pigeons-dev/pigeons): open source, self-hosted email for developers and AI agents. It sets up the AWS resources a Pigeons server needs, and manages a running server: email, agents, inboxes, API keys, domains, templates, contacts, campaigns, sequences and webhooks.

## Install

```bash
npm install -g @pigeons/cli
```

Or run any command without installing, with `npx @pigeons/cli <command>`. It needs Node.js 22 or later.

## Set up AWS

`pigeons setup aws` creates everything a Pigeons server uses in your AWS account: the SES domain identity with DKIM, a configuration set for delivery events, the SNS topics, the S3 bucket for inbound mail and the SES receipt rule.

```bash
pigeons setup aws --domain example.com
```

It asks for anything you don't pass (`--region`, `--access-key-id`, `--secret-access-key`), then prints the DNS records to add, the environment variables for the server, and the commands that connect the SNS topics to it. `--skip-inbound` leaves out the receiving side.

The printed variables include a new `PIGEONS_ENCRYPTION_KEY`, which makes the server encrypt webhook secrets in its database. If your server already has one, keep the old key.

The wizard also creates an IAM user named `pigeons-server-<domain>` that can only send email and read inbound mail, and prints its access key for the server. Your setup keys can create buckets and topics; the server never needs that. With `--no-iam-user`, or when your keys cannot create IAM users, it prints the policy instead, for you to attach to a user or an IAM role. Running it again skips what already exists, so it is safe to re-run after fixing a permission.

## Connect to a server

```bash
pigeons login --url https://pigeons.example.com --api-key pgn_...
pigeons whoami
pigeons status
```

`whoami` also shows what the key is: an admin key with its scopes, or the agent it acts as.

`login` saves the URL and key to `~/.config/pigeons/config.json`, readable only by you, and asks for whichever you leave out. `PIGEONS_URL` and `PIGEONS_API_KEY` in the environment take precedence over the saved file, and `--url` and `--api-key` on any command take precedence over both.

## Commands

| Command | Subcommands |
|---|---|
| `pigeons send` | Send an email: `--to`, `--subject`, `--html` or `--text`, optional `--from` |
| `pigeons emails` | `list`, `get` |
| `pigeons agent` | `create`, `list`, `get`, `update`, `delete`, `messages`, `message`, `search`, `attachment`, `send` (with `--attach` and `--at`), `forward`, `scheduled`, `cancel-scheduled`, `held`, `release`, `drop`, `delete-message`, `delete-thread`, and `rules` with `list`, `add`, `remove` |
| `pigeons approvals` | `list`, `show`, `approve`, `reject`, `wait` |
| `pigeons task` | `agents`, `send`, `list`, `show`, `reply`, `wait`, `cancel` |
| `pigeons slack` | `connect`, `install`, `status`, `notify`, `send`, `messages`, `disconnect` |
| `pigeons a2a` | `status`, `enable`, `disable`, `invite`, `add`, `new-key`, `remove`: agents on other servers |
| `pigeons listen` | Start a program for each task, Slack message or email an agent gets |
| `pigeons settings` | `show`, `set`: approver email, AI notice, default domain and sender, how long messages are kept |
| `pigeons data` | `export` everything the organization holds to a file, `erase` everything about one address |
| `pigeons audit` | Who did what, and why messages were stopped |
| `pigeons key` | `create` (with `--agent` for an agent key), `list`, `revoke` |
| `pigeons org` | `create`, `list`, `get`, `suspend`, `resume`, `delete`, `create-key`. For servers with several organizations, needs `PIGEONS_PLATFORM_KEY` |
| `pigeons inboxes` | `create`, `list`, `get`, `pause`, `resume`, `messages-list`, `messages-get`, `messages-send`, `threads-list`, `threads-get` |
| `pigeons domains` | `add`, `list`, `verify` |
| `pigeons templates` | `list`, `get`, `push` (from a file or a directory), `pull` (to a directory), `preview`, `delete` |
| `pigeons contacts` | `list`, `get`, `create`, `delete`, `unsubscribe`, `import` (from CSV) |
| `pigeons campaigns` | `list`, `get`, `create`, `send`, `cancel`, `stats` |
| `pigeons sequences` | `list`, `get`, `create`, `activate`, `pause`, `enroll`, `enrollments` |
| `pigeons topics` | `list`, `get`, `create`, `delete` |
| `pigeons webhooks` | `create`, `list`, `get`, `delete`, `deliveries`, `replay` |
| `pigeons setup aws` | Create the AWS resources, see above |

`pigeons <command> --help` lists the options of each one.

## An agent from the command line

```bash
pigeons agent create support --email support@example.com
pigeons agent messages support
pigeons agent send support --to customer@example.com --in-reply-to imsg_... --text "Thanks, it's fixed."
```

Give the program that runs the agent a key of its own. It can only act as that agent, and calls it `me`:

```bash
pigeons key create --name "support runtime" --agent support
PIGEONS_API_KEY=pgn_agt_... pigeons agent messages me
```

Replying with `--in-reply-to` keeps the conversation in one thread for both sides.

## Approve what agents send

An agent's first message to someone new waits for a person. Say who gets the email about it, or decide here:

```bash
pigeons settings set --approver-email you@example.com
pigeons approvals list
pigeons approvals show apr_...
pigeons approvals approve apr_... --allow domain
pigeons approvals reject apr_... --reason "Not a customer" --block address
```

`--allow` and `--block` remember the decision for that `address` or its whole `domain`. Set rules directly, for one agent or for `all`:

```bash
pigeons agent rules add support --allow partner.example
pigeons agent rules add all --block spam.example
pigeons agent update support --outbound allow
```

A script that runs with an agent key can wait for the answer. It exits with 0 when the message was sent, 10 when it was rejected, 11 when there is no answer yet and 12 when it expired:

```bash
pigeons agent send me --to new@example.com --subject "Hello" --text "Hi" --reason "Asked for a quote" --wait
```

## Let agents work together

An agent gives another one a task, and waits for the result:

```bash
export PIGEONS_API_KEY=pgn_agt_...
pigeons task agents
pigeons task send billing "Was invoice 4821 paid?" --wait
```

`--wait` prints the result and exits with 0 when it is completed, 10 when it failed or was rejected or canceled, 11 when it is not finished yet and 13 when the other agent asked something. Answer with `pigeons task reply tsk_... "Acme"`.

On the machine of the other agent, `listen` starts a program for each task. It needs no public address:

```bash
PIGEONS_API_KEY=pgn_agt_... pigeons listen --run "claude -p"
```

The program runs in the current folder, reads the task on standard input, and what it prints is the result. It runs with its own permissions: `listen` adds none, so set up what the program may do without asking. It also gets the agent's key in its environment. Use `--parallel` for several tasks at once and `--timeout` for longer than 30 minutes. A task that was cut off by a crash is marked as failed and not run again.

## Work with agents on other servers

Let an agent of someone else give yours tasks, or the other way round:

```bash
pigeons a2a enable billing
pigeons a2a invite billing acme
pigeons a2a add billing acme --card https://agents.acme.example/card
pigeons task send acme "Was invoice 4821 paid?" --as billing --wait
```

`invite` prints the address of the card and a key for the other side. `add` asks for the key they gave you. `listen` only takes tasks from outside with `--on external`, because it starts a program on your machine for someone else.

## Put an agent in Slack

```bash
pigeons slack connect support
```

It asks for a Slack app configuration token, creates the app and gives you the link to install it. Tokens are typed in, or read from `PIGEONS_SLACK_CONFIG_TOKEN` and `PIGEONS_SLACK_BOT_TOKEN`, and are never options, because other programs can read a command line.

Then invite the app to a channel, let it ask for approvals there, and start a coding agent for each message:

```bash
pigeons slack notify support --channel "#agents" --approver @sam --on approvals,email
PIGEONS_API_KEY=pgn_agt_... pigeons listen --on tasks,slack --run "claude -p"
```

What the program prints is posted as the answer, in the same thread. Everyone in your workspace can write to the agent, so let the program do only what any of them may ask for.

## License

MIT
