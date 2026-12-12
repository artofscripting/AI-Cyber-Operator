#!/bin/sh
# Check the settings, make a self-signed certificate if asked to, then start nginx.
set -eu
CERT=${TLS_CERT:-/certs/tls.crt}
KEY=${TLS_KEY:-/certs/tls.key}
export PUBLIC_HTTPS_PORT="${PUBLIC_HTTPS_PORT:-8443}"

problems=0
fail() { echo "{\"level\":\"error\",\"event\":\"config.error\",\"message\":\"$1\"}" >&2; problems=$((problems + 1)); }

if [ -f "$CERT" ] && [ -f "$KEY" ]; then
  :
elif [ "${TLS_SELF_SIGNED:-true}" = "true" ]; then
  names="DNS:localhost,IP:127.0.0.1"
  for n in $(echo "${TLS_HOSTS:-}" | tr ',' ' '); do
    case "$n" in *[!0-9.]*) names="$names,DNS:$n" ;; *) names="$names,IP:$n" ;; esac
  done
  mkdir -p "$(dirname "$CERT")"
  openssl req -x509 -newkey rsa:3072 -sha256 -days 825 -nodes -keyout "$KEY" -out "$CERT" \
    -subj "/CN=localhost/O=AI Cyber Operator standalone (self-signed)" -addext "subjectAltName=$names" 2>/dev/null
  chmod 600 "$KEY"
  echo "{\"level\":\"warn\",\"event\":\"tls.self_signed_created\",\"names\":\"$names\"}"
else
  fail "No certificate: put tls.crt and tls.key in /certs (or set TLS_CERT and TLS_KEY), or set TLS_SELF_SIGNED=true."
fi
case "$PUBLIC_HTTPS_PORT" in ''|*[!0-9]*) fail "PUBLIC_HTTPS_PORT must be a port number." ;; esac
[ -f /usr/share/nginx/html/standalone.html ] || fail "standalone.html is missing from the image."
if [ "$problems" -gt 0 ]; then exit 1; fi

sed "s#\${PUBLIC_HTTPS_PORT}#$PUBLIC_HTTPS_PORT#g; s#/certs/tls.crt#$CERT#; s#/certs/tls.key#$KEY#" /etc/nginx/aco.conf.template > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf -q
echo "{\"level\":\"info\",\"event\":\"app.started\",\"https\":8443,\"redirect\":8080}"
exec nginx -c /tmp/nginx.conf -g "daemon off;"
