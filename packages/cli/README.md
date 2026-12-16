<img src="https://raw.githubusercontent.com/pigeons-dev/pigeons/main/.github/assets/logo.png" alt="Pigeons" width="64">

# @pigeons/cli

`pigeons`, the command line for [Pigeons](https://github.com/pigeons-dev/pigeons): open source, self-hosted email for developers and AI agents. It sets up the AWS resources a Pigeons server needs, and manages a running server: email, agent inboxes, domains, templates, contacts, campaigns, sequences and webhooks.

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

`login` saves the URL and key to `~/.config/pigeons/config.json`, readable only by you, and asks for whichever you leave out. `PIGEONS_URL` and `PIGEONS_API_KEY` in the environment take precedence over the saved file, and `--url` and `--api-key` on any command take precedence over both.

## Commands

| Command | Subcommands |
|---|---|
| `pigeons send` | Send an email: `--to`, `--subject`, `--html` or `--text`, optional `--from` |
| `pigeons emails` | `list`, `get` |
| `pigeons inboxes` | `create`, `list`, `get`, `pause`, `resume`, `messages-list`, `messages-get`, `messages-send`, `threads-list`, `threads-get` |
| `pigeons domains` | `add`, `list`, `verify` |
| `pigeons templates` | `list`, `get`, `push` (from a file or a directory), `pull` (to a directory), `preview`, `delete` |
| `pigeons contacts` | `list`, `get`, `create`, `delete`, `unsubscribe`, `import` (from CSV) |
| `pigeons campaigns` | `list`, `get`, `create`, `send`, `cancel`, `stats` |
| `pigeons sequences` | `list`, `get`, `create`, `activate`, `pause`, `enroll`, `enrollments` |
| `pigeons topics` | `list`, `get`, `create`, `delete` |
| `pigeons webhooks` | `create`, `list`, `get`, `delete` |
| `pigeons setup aws` | Create the AWS resources, see above |

`pigeons <command> --help` lists the options of each one.

## An agent inbox from the command line

```bash
pigeons inboxes create --name "Support agent" --email support@example.com
pigeons inboxes messages-list inb_...
pigeons inboxes messages-send inb_... --to customer@example.com --subject "Re: Login issue" \
  --in-reply-to imsg_... --text "Thanks, it's fixed."
```

Replying with `--in-reply-to` keeps the conversation in one thread for both sides.

## License

MIT
