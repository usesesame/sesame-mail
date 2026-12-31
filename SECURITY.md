# Security policy

Sesame Mail is still being built and has not had an independent security audit.
If you find a way to read, change, send or lose someone else's mail, please tell
us before anyone else.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a security
problem.** A public report reaches attackers before it reaches the people whose
mail is at risk.

Open the repository's **Security** tab and choose **Report a vulnerability**. Only
the maintainers can see what you send.

If you can't use GitHub, open a request on the
[support page](https://usesesame.app/support) and ask for a security contact.
Leave the details out of that first message, because more people read it.

### What to include

- What an attacker gains, in one sentence.
- The version or commit, the browser and its version.
- The steps to reproduce it, in order.
- Whether it needs an unlocked key, a signed-in browser or a message that the
  person opens.

Never send real mail, a private key, a passphrase, an app password or an access
token. Use made-up data. If you can only show the problem with real data, say so
and we will find a safe way.

### What happens next

- We acknowledge within 5 working days.
- We give an assessment and a rough timeline within 10 working days.
- We tell you when a fix ships and credit you unless you prefer otherwise.

If you have not heard back in that time, send a follow-up.

## Supported versions

Mail runs from the latest commit on main. Check a finding against that.

## Scope

In scope:

- Encryption and keys in the browser, such as making, unlocking, copying and
  forgetting a key, and noticing that someone's key changed.
- A message that runs code, loads something without a yes, or pretends to be
  part of Mail.
- Sign-in, sign-out and locking in this app.
- What Mail keeps in the browser.
- The Docker image and its security headers.

Report problems with accounts and addresses in
[sesame-server](https://github.com/usesesame/sesame-server) and problems with
storing, receiving or sending mail in
[sesame-mail-engine](https://github.com/usesesame/sesame-mail-engine). If a
finding crosses more than one, report it once and say so.

Out of scope:

- A browser extension or malware that already controls the browser or computer.
- Missing hardening with no demonstrated effect, and scanner output with no way
  to exploit it.
- Spam, social engineering, physical attacks and denial of service through
  traffic volume.

## Safe harbour

We will not pursue or support legal action against research that:

- stays within the scope above,
- uses only your own accounts and mail,
- avoids accessing, changing or keeping anyone else's data,
- avoids degrading the service for others, and
- gives us reasonable time to ship a fix before you publish.

If you are unsure whether something is allowed, report it and ask.

## Known limits

- The server sees who writes to whom and when, and the subject of most mail.
- Mail from outside arrives readable unless the sender encrypted it, and mail to
  someone without a Sesame key leaves readable.
- The app is a website, so you trust the server that delivers it each time you
  open it.
- Anyone using the browser while Mail is unlocked can read the mail in it.
