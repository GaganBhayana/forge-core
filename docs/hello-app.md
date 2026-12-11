# Run the hello app locally

[`examples/hello-app/`](../examples/hello-app/) is a complete GitHub App built on forge-core. When a pull request is opened it leaves one comment saying hello. The comment is sticky: a redelivery or a second run finds it by its marker and leaves it alone, and a comment carrying the same marker from anyone but the app is ignored.

| File | What it does |
| --- | --- |
| `hello.ts` | The handler: `sayHello` upserts the comment with `upsertStickyComment`; `helloHandlers` maps `pull_request.opened` to it. |
| `main.ts` | Reads settings from the environment and serves `createApp` on `127.0.0.1` with an installation token cache. |
| `hello.test.ts` | Sends signed deliveries to a real server built from the handlers, with GitHub faked. |

You need Node 22.18 or newer (it runs the TypeScript sources directly), a GitHub account and a repository to test on.

## 1. Get a webhook proxy URL

GitHub can't reach `localhost`, so a proxy forwards deliveries to your machine. [smee.io](https://smee.io) is free and needs no account: open <https://smee.io/new> and copy the channel URL, such as `https://smee.io/AbC123xYz`.

Anyone who knows a smee channel URL can read the deliveries sent to it, so use it only with a test repository.

## 2. Create the GitHub App

In GitHub, go to **Settings → Developer settings → GitHub Apps → New GitHub App** and set:

- **Webhook URL:** your smee channel URL.
- **Webhook secret:** a long random string, for example from `openssl rand -hex 32`. Keep it for step 4.
- **Repository permissions → Pull requests:** Read and write. That is all the app needs to list and post comments on pull requests.
- **Subscribe to events:** Pull request.
- **Where can this GitHub App be installed?** Only on this account.

After creating it, note the **App ID** at the top of the settings page, then under **Private keys** click **Generate a private key** and save the `.pem` file outside any repository. Finally use **Install App** to install it on your test repository.

The app's bot login is its slug followed by `[bot]`: an app at `github.com/apps/my-hello-app` comments as `my-hello-app[bot]`.

## 3. Start the proxy

In one terminal, forward the channel to the app's port:

```sh
npx smee-client --url https://smee.io/AbC123xYz --target http://127.0.0.1:3000/
```

`smee-client` is a development tool you run separately; forge-core does not depend on it.

## 4. Start the app

In a second terminal, from a clone of forge-core:

```sh
npm install
APP_ID=123456 \
PRIVATE_KEY_PATH=$HOME/keys/my-hello-app.private-key.pem \
WEBHOOK_SECRET=the-secret-from-step-2 \
BOT_LOGIN='my-hello-app[bot]' \
node --conditions=forge-core-source examples/hello-app/main.ts
```

`PORT` is optional and defaults to 3000. The `forge-core-source` condition makes `import 'forge-core/...'` load the sources in `src/`; an app that installs forge-core as a dependency leaves it out and gets the built `dist/`. The app logs JSON lines and never logs headers, bodies, URLs or the secret.

## 5. Try it

Open a pull request on the test repository. Within a few seconds the app comments:

> Hello! :wave: Thanks for opening this pull request.

To check the comment stays single, open the app's settings, go to **Advanced → Recent Deliveries**, pick the `pull_request.opened` delivery and click **Redeliver**. GitHub sends it with the same delivery ID, so the app answers `200 duplicate` and does nothing. If you restart the app first, it has forgotten that ID; the handler then runs again, finds its comment unchanged and sends nothing.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| The proxy shows `401` | `WEBHOOK_SECRET` differs from the app's webhook secret. The signature covers the exact bytes GitHub sent, so a proxy that rewrites the body also gives 401; with the right secret, try a tunnel that forwards the body unchanged. |
| `202` but no comment, and the log shows `UNAUTHORIZED` | The app lacks **Pull requests: Read and write**, or the installation has not accepted the new permissions yet (the owner accepts them under the installation's settings). |
| `cannot read PRIVATE_KEY_PATH (ENOENT)` at start | The path is wrong. Give the full path: a `~` inside quotes is not expanded. |
| The app exits at start with a message about the key | `PRIVATE_KEY_PATH` points to something other than the App's RSA private key, or the key is encrypted. |
| A second hello comment | `BOT_LOGIN` does not match the app's bot user, so the app does not recognise its own comment. |

## Going further

- Put handler work on a queue with retries: see `examples/queue.ts` in the README.
- Read per-repository settings from a YAML file with `forge-core/config`: see `examples/config.ts`.
- In production, serve `createApp` behind HTTPS on a public URL instead of smee, and pass a shared `dedup` store when you run more than one instance.
