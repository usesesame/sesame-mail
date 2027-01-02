<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-dark.png">
    <img src="docs/hero-light.png" alt="The Sesame logo and the words Letters, not postcards. Below them Sesame Mail on a computer and on a phone, with sample mail">
  </picture>
</h1>

<p align="center">
  <b>Ordinary email is a postcard. The servers that carry it can read it.</b><br>
  Write to someone else with a Sesame key, and your browser can seal the letter<br>
  before it leaves your computer.
</p>

<p align="center">
  <a href="#try-it-in-two-commands"><b>Try it</b></a>
  &nbsp;·&nbsp;
  <a href="#what-the-server-can-still-see">What the server sees</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/usesesame/sesame-desktop">Sesame for your passwords</a>
  &nbsp;·&nbsp;
  <a href="https://usesesame.app">Website</a>
</p>

Sesame Mail is still being built, and it is open to people with an invitation for
now. Don't rely on it yet for mail you can't afford to lose or expose. You can try
it with sample mail today.

## A calm place for your mail

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/compose-dark.png">
        <img src="docs/compose-light.png" alt="A new message marked End-to-end encrypted">
      </picture>
      <br><b>Look for the label</b><br>
      It says whether your message is end-to-end encrypted before you send it. If
      someone's key has changed, Mail stops and asks you first.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/parcels-dark.png">
        <img src="docs/parcels-light.png" alt="The Packages view with a parcel that arrives today">
      </picture>
      <br><b>Where is my parcel?</b><br>
      Packages, receipts, sign-in codes and newsletters each get a view of their
      own. Nothing is moved, so each message stays
      in its folder too.
    </td>
  </tr>
</table>

- **Sealed needs everyone's key.** Mail seals a message when your key is unlocked and
  it can check and use the key of everyone you write to. If one is missing or can't
  be checked, the message can go out as ordinary email, so look at the label first.
- **Changed your mind?** Undo a send, send it later, or snooze a message until
  you have time for it.
- **Hand out an alias, not your address.** When a shop gets annoying, turn that
  alias off.
- **Search stays with you.** Mail searches on your own device. It finds the text of a
  sealed message once you have opened it.
- **Pictures wait for you.** Remote images can tell the sender that you opened a
  message, so Mail asks first.

## Try it in two commands

You need Node.js 26.13.1. No account, no server, just sample mail.

```sh
npm ci
npm run dev -- --mode demo
```

Then open `http://127.0.0.1:4177` and click around. Is a `VITE_SESAME_` setting for a
real server set in your terminal or an `.env` file? Remove it first, or this can
start a real sign-in.

## What the server can still see

An envelope still has an address on it. The server can see:

- who writes to whom, and when
- the subject of most mail, though sealed mail from Sesame hides it
- mail from outside while it arrives, unless the sender sealed it. It is normally
  stored encrypted with your key
- mail you send to people without a Sesame key, while it goes out

The [privacy policy](https://usesesame.app/privacy) has the full list.

## Find your way

| You want to | Go to |
| --- | --- |
| Run it with real mail | [Self-hosting](SELF-HOSTING.md) |
| Report a security problem | [Security](SECURITY.md) |
| Fix or improve something | [Contributing](CONTRIBUTING.md) |
| See the servers behind it | [Accounts](https://github.com/usesesame/sesame-server) and [mail engine](https://github.com/usesesame/sesame-mail-engine) |

Sesame Mail is free software under the [AGPL 3.0 or later](LICENSE). The fonts in
`design/fonts` keep their own Open Font License. If you share your own version,
[give it its own name](https://github.com/usesesame/sesame-desktop/blob/main/TRADEMARKS.md).
