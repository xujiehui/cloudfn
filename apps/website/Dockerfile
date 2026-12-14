FROM nginx:stable-alpine

# Build apps/website/dist/ first. The Docker build context is the monorepo root.
RUN rm -f /usr/share/nginx/html/index.html /usr/share/nginx/html/50x.html
COPY apps/website/deployment/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/website/dist/ /usr/share/nginx/html/

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1

CMD ["nginx", "-g", "daemon off;"]

