# AI Cyber Operator, standalone page: served over HTTPS by unprivileged nginx.
#   docker compose up -d --build      then open https://localhost:8443
FROM nginxinc/nginx-unprivileged:1.27-alpine
USER root
RUN apk add --no-cache openssl \
 && mkdir -p /certs && chown nginx:nginx /certs
COPY docker/nginx.conf /etc/nginx/aco.conf.template
COPY docker/entrypoint.sh /entrypoint.sh
COPY standalone.html index.html /usr/share/nginx/html/
RUN chmod 755 /entrypoint.sh && rm -f /usr/share/nginx/html/50x.html /usr/share/nginx/html/index.html \
 && cp /usr/share/nginx/html/standalone.html /usr/share/nginx/html/index.html
USER nginx
VOLUME ["/certs"]
EXPOSE 8443 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/entrypoint.sh"]
