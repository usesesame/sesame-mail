# Sesame Mail

This is the web app for Sesame Mail. It encrypts and decrypts mail in the
browser with OpenPGP. When people with a Sesame key write to each other, the
mail server gets the message already encrypted.

Mail is still being built and is not open to everyone yet. Nobody independent
has reviewed it, so don't rely on it for mail you can't afford to lose or
expose.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens-dark.png">
  <img src="docs/screens-light.png" alt="An open encrypted message in Sesame Mail on a computer, and the inbox on a phone, with sample mail">
</picture>

## Try it

You need Node.js 26.13.1. This starts Mail with sample messages, and needs no
account or server.

```sh
npm ci
npm run dev -- --mode demo
```

Then open `http://127.0.0.1:4177`.

## What it does

- Encrypts a message in the browser when every recipient has a Sesame key and
  yours is unlocked, and warns you if someone's key has changed.
- Tells you before you send when a message won't be end-to-end encrypted.
- Groups mail into conversations, with folders, stars, snooze, undo send and
  send later.
- Searches the whole mailbox on your device, with terms such as `from:`,
  `in:` and `has:attachment`.
- Finds sign-in codes, newsletters, packages and receipts on your device and
  gives each its own view.
- Gives you aliases, filters, an automatic reply and passwords for other mail
  apps.
- Waits for your yes before it loads remote images.

## What the server can still see

- Who sends and receives each message, and when.
- The subject of most mail. Encrypted mail sent from Sesame hides it.
- The text of mail from outside while it arrives, unless the sender encrypted
  it. The server normally stores it encrypted with your key.
- The text of mail you send to people without a Sesame key, while it goes out.

The [privacy policy](https://usesesame.app/privacy) has the full list.

## Run it with real mail

Mail needs two servers, and has none of its own:

- [sesame-server](https://github.com/usesesame/sesame-server) handles sign-in,
  addresses, keys and settings. Its
  [deployment guide](https://github.com/usesesame/sesame-server/blob/main/DEPLOYMENT.md)
  explains how to turn Mail on.
- [sesame-mail-engine](https://github.com/usesesame/sesame-mail-engine) stores,
  receives and sends the mail. Mail talks to it over JMAP.

Tell the build where they are. It stops if a required setting is missing.

| Setting | What it is |
| --- | --- |
| `VITE_SESAME_OIDC_ISSUER` | Address of the server that signs people in |
| `VITE_SESAME_ACCOUNT_API_URL` | Address of the account API |
| `VITE_SESAME_ACCOUNT_ORIGIN` | Address of the account website |
| `VITE_SESAME_JMAP_URL` | Address of the mail engine |
| `VITE_SESAME_MAIL_DOMAIN` | Domain of the mail addresses |
| `VITE_SESAME_MAIL_HOSTNAME` | Host name the mail engine uses for itself |
| `VITE_SESAME_OIDC_CLIENT_ID` | Optional, `sesame-mail` when empty |
| `VITE_SESAME_IMAGE_PROXY_ORIGIN` | Optional address of an image proxy |

These values end up in the public JavaScript, so never put a secret in them.
Pass each one to Docker with `--build-arg`:

```sh
docker build -t sesame-mail \
  --build-arg VITE_SESAME_OIDC_ISSUER=https://api.example.com \
  --build-arg VITE_SESAME_ACCOUNT_API_URL=https://api.example.com \
  --build-arg VITE_SESAME_ACCOUNT_ORIGIN=https://account.example.com \
  --build-arg VITE_SESAME_JMAP_URL=https://engine.example.com \
  --build-arg VITE_SESAME_MAIL_DOMAIN=example.com \
  --build-arg VITE_SESAME_MAIL_HOSTNAME=mx.example.com .
```

The image serves the app on port 8080 without root and sets its security
headers. Put a proxy with HTTPS in front of it.

## Project structure

- `src/App.svelte` is the main screen, and `src/lib/components/` holds the
  smaller ones.
- `src/lib/` holds the rest, such as encryption, sync, search and sending.
- `design/` holds the shared Sesame colours, type and fonts.
- `scripts/` checks the build settings and writes the security headers.
- `tests/` runs against a made-up mail server.

[CONTRIBUTING.md](CONTRIBUTING.md) explains the tests and the rules for changes.

## Licence and security

Sesame Mail is licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE). The fonts in
`design/fonts` keep their own Open Font License. A modified build can't present
itself as official Sesame, and the
[trademark policy](https://github.com/usesesame/sesame-desktop/blob/main/TRADEMARKS.md)
says what it must rename.

Report security problems through [SECURITY.md](SECURITY.md), not a public issue.
Use made-up mail in examples, screenshots and bug reports.
