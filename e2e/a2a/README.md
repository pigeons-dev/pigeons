# A2A, for real

The unit tests replace the internet. This does not: it installs two Pigeons servers from the packages as they would be published, and has them work with each other and with agents built on the official A2A SDKs for JavaScript and Python, over HTTPS.

```bash
pnpm build && pnpm --filter @pigeons/e2e a2a          # everything but the AI agents, about four minutes
pnpm --filter @pigeons/e2e a2a sdk                    # one set: basic, sdk, trouble or ai
pnpm --filter @pigeons/e2e a2a --ai                   # also with Claude Code as buyer and seller. This uses your Claude plan
```

It needs `openssl`, `uv` and the free ports 3992 to 3997 and 8443. It uses no AWS and sends no email.

The servers listen on the public IPv6 address of the machine, with a certificate made for the run. To go over the internet, open a tunnel to `http://127.0.0.1:3995` and give its address: `LIVE_URL=https://... pnpm --filter @pigeons/e2e a2a`.

| Set | What it does |
|---|---|
| `basic` | Tasks with questions, results and data, cancel and refuse, fifty at once, long texts, keys, addresses that lead inside |
| `sdk` | The official SDKs call us and are called by us, over both bindings, also when they are slow |
| `trouble` | Servers are killed and started again, the line is cut, a key is taken away |
| `ai` | Two AI agents of two companies agree on a quote, and one tries to take over the other |
