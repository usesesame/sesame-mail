# Contributing to Sesame Mail

Open an issue before you start on anything larger than a small fix, so that two
people don't change the same code in different directions. Keep a pull request to
one thing.

Sign-in, addresses and settings belong to
[sesame-server](https://github.com/usesesame/sesame-server), and storing and
sending mail belongs to
[sesame-mail-engine](https://github.com/usesesame/sesame-mail-engine). If your
change needs one of them to change too, say so in the issue.

## Never commit secrets

Real mail, addresses, private keys, passphrases, app passwords, access tokens
and screenshots that show any of them stay out of the repository and out of pull
requests. Tests use invented people at `example.test` addresses.

If a secret reaches a branch, replace it. Amending the commit does not make it
private again.

## Where things are

- `src/App.svelte` is the main screen, and `src/lib/components/` holds the
  smaller ones.
- `src/lib/` holds the rest, such as encryption, sync, search and sending.
- `design/` holds the shared Sesame colours, type and fonts.
- `scripts/` checks the build settings and writes the security headers.
- `tests/` runs against a made-up mail server.

## Run the tests

Install Node.js 26.13.1 and run `npm ci` first. Then run the checks near your
change. A pull request runs all of them.

| You changed | Run |
| --- | --- |
| Any code | `npm run lint` and `npm run check` |
| One part of the app | `npx vitest run tests/search.test.ts`, with the test file for that part |
| Many parts of the app | `npm run test` |
| Colours, type or spacing | `npm run design:tokens:check` |
| A build setting or security header | `npm run build:contract` |

`npm run ci` runs everything above and builds the version with sample mail.
CI also builds the Docker image and checks that it serves the app without root
and with its security headers.

The tests in `tests/` talk to a made-up mail server in `tests/support/`, so they
need no account and no network.

## Look at your change

Start Mail with sample messages and try every control you touched, in light and
dark and at phone width.

```sh
npm run dev -- --mode demo
```

## Code and text

- Add a test that fails without your change.
- Never put a message, a subject, an address or a key in an error or a log.
- Treat everything inside a message as hostile. `messageDocument.ts` rebuilds it
  from a short list of allowed tags, and styles and links have their own checks.
  Add to those lists instead of going around them.
- Don't load anything from another site without asking the person first.
- Use the colours, spacing, type and motion in `design/tokens.css`.
- App text is one or two short sentences. It says what happened and what to do
  next, and never promises more than the code does.

## What CI checks

`ci.yml` runs on every pull request with read-only access and no secrets. It also
looks for known problems in the libraries that Mail ships.
