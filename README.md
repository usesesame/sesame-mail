# Sesame Mail

Sesame Mail is email in your browser. When you write to someone who also has a
Sesame key, your browser encrypts the message before it leaves your computer.

Mail is still being built and you need an invitation to use it. Nobody
independent has reviewed it, so don't use it for mail you can't afford to lose or
expose.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens-dark.png">
  <img src="docs/screens-light.png" alt="An open encrypted message in Sesame Mail on a computer, and the inbox on a phone, with sample mail">
</picture>

## Try it

You need Node.js 26.13.1. This opens Mail with sample messages. You don't need an
account or a server.

```sh
npm ci
npm run dev -- --mode demo
```

Then open `http://127.0.0.1:4177`.

## What it does

- Encrypts a message when everyone you send it to has a Sesame key and yours is
  unlocked.
- Tells you before you send when a message won't be end-to-end encrypted, and
  warns you if someone's key has changed.
- Has conversations, folders, stars, snooze, undo send and send later.
- Searches all your mail on your own device.
- Finds sign-in codes, newsletters, packages and receipts for you.
- Gives you aliases, filters, automatic replies and passwords for other mail
  apps.
- Asks before it loads remote images.

## What the server can still see

- Who sends and receives each message, and when.
- The subject of most mail. Encrypted mail sent from Sesame hides it.
- The text of mail from outside while it arrives, unless the sender encrypted
  it. The server normally stores it encrypted with your key.
- The text of mail you send to people without a Sesame key, while it goes out.

The [privacy policy](https://usesesame.app/privacy) has the full list.

## Read more

- [Self-hosting](SELF-HOSTING.md): how to run it with real mail.
- [Contributing](CONTRIBUTING.md): where things are, the tests and the rules.
- [Security](SECURITY.md): how to report a problem.

Mail needs [sesame-server](https://github.com/usesesame/sesame-server) for
accounts and [sesame-mail-engine](https://github.com/usesesame/sesame-mail-engine)
to store, receive and send the mail.

## Licence

Sesame Mail is free software under the [AGPL 3.0 or later](LICENSE). The fonts in
`design/fonts` keep their own Open Font License. If you share a changed version,
the [trademark policy](https://github.com/usesesame/sesame-desktop/blob/main/TRADEMARKS.md)
says what to rename.
