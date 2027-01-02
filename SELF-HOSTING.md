# Run Sesame Mail with real mail

The app in this repository is only the part people see. It needs two servers:

- [sesame-server](https://github.com/usesesame/sesame-server) handles sign-in,
  addresses, keys and settings. Its
  [deployment guide](https://github.com/usesesame/sesame-server/blob/main/DEPLOYMENT.md)
  explains how to turn Mail on.
- [sesame-mail-engine](https://github.com/usesesame/sesame-mail-engine) stores,
  receives and sends the mail. Mail talks to it over JMAP.

## Settings

Tell the build where the servers are. It stops if a required setting is missing.

| Setting | What it is |
| --- | --- |
| `VITE_SESAME_OIDC_ISSUER` | Address of the server that signs people in |
| `VITE_SESAME_ACCOUNT_API_URL` | Address of the account API |
| `VITE_SESAME_ACCOUNT_ORIGIN` | Address of the account website |
| `VITE_SESAME_JMAP_URL` | Address of the mail engine |
| `VITE_SESAME_MAIL_DOMAIN` | Domain of the mail addresses |
| `VITE_SESAME_MAIL_HOSTNAME` | Host name the mail engine uses for itself |
| `VITE_SESAME_OIDC_CLIENT_ID` | Optional, `sesame-mail` when empty |

These values end up in the public JavaScript, so never put a secret in them.

## Build the image

Pass each setting to Docker with `--build-arg`:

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
