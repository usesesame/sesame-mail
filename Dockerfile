FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --allow-git=none
COPY . .
ARG VITE_SESAME_OIDC_ISSUER
ARG VITE_SESAME_OIDC_CLIENT_ID
ARG VITE_SESAME_JMAP_URL
ARG VITE_SESAME_ACCOUNT_API_URL
ARG VITE_SESAME_ACCOUNT_ORIGIN
ARG VITE_SESAME_MAIL_DOMAIN
ARG VITE_SESAME_IMAGE_PROXY_ORIGIN
ARG VITE_SESAME_MAIL_HOSTNAME
ENV VITE_SESAME_OIDC_ISSUER=$VITE_SESAME_OIDC_ISSUER \
    VITE_SESAME_OIDC_CLIENT_ID=$VITE_SESAME_OIDC_CLIENT_ID \
    VITE_SESAME_JMAP_URL=$VITE_SESAME_JMAP_URL \
    VITE_SESAME_ACCOUNT_API_URL=$VITE_SESAME_ACCOUNT_API_URL \
    VITE_SESAME_ACCOUNT_ORIGIN=$VITE_SESAME_ACCOUNT_ORIGIN \
    VITE_SESAME_MAIL_DOMAIN=$VITE_SESAME_MAIL_DOMAIN \
    VITE_SESAME_IMAGE_PROXY_ORIGIN=$VITE_SESAME_IMAGE_PROXY_ORIGIN \
    VITE_SESAME_MAIL_HOSTNAME=$VITE_SESAME_MAIL_HOSTNAME
RUN npm run build

FROM nginx:1.31@sha256:f9ea18bfa4fad859e1ed38259d711da7ccad2c3516e875cec3351a57c859f571
ARG SESAME_SOURCE_URL=https://github.com/usesesame/sesame-mail
LABEL org.opencontainers.image.title="Sesame Mail web client" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="${SESAME_SOURCE_URL}"
RUN sed -i -e '/^user /d' -e 's,^pid .*,pid /tmp/nginx.pid;,' /etc/nginx/nginx.conf \
 && printf '%s\n' \
  'client_body_temp_path /tmp/client_temp;' \
  'proxy_temp_path /tmp/proxy_temp;' \
  'fastcgi_temp_path /tmp/fastcgi_temp;' \
  'uwsgi_temp_path /tmp/uwsgi_temp;' \
  'scgi_temp_path /tmp/scgi_temp;' \
  'server {' \
  '  listen 8080;' \
  '  server_tokens off;' \
  '  root /usr/share/nginx/html;' \
  '  include /etc/nginx/sesame-security-headers.conf;' \
  '  location = /_headers { return 404; }' \
  '  location = /security-headers.conf { return 404; }' \
  '  location /assets/ {' \
  '    include /etc/nginx/sesame-security-headers.conf;' \
  '    add_header Cache-Control "public, max-age=31536000, immutable" always;' \
  '  }' \
  '  location / { try_files $uri /index.html; }' \
  '}' > /etc/nginx/conf.d/default.conf
COPY --from=build /src/dist /usr/share/nginx/html
COPY --from=build /src/dist/security-headers.conf /etc/nginx/sesame-security-headers.conf
USER 101:101
EXPOSE 8080
