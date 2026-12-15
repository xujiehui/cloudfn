FROM node:24-alpine

# Build apps/website/dist/ first. Context: the monorepo root. Runtime has no
# third-party packages; the public bundle and private gateway remain separate.
WORKDIR /app
ENV NODE_ENV=production WEBSITE_HOST=0.0.0.0 WEBSITE_PORT=8080
COPY --chown=node:node apps/website/server/ /app/server/
COPY --chown=node:node apps/website/dist/ /app/dist/
USER node

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node --input-type=module -e "const r = await fetch('http://127.0.0.1:8080/api/playground/status', {signal: AbortSignal.timeout(3000)}); if (!r.ok) process.exit(1);" || exit 1

CMD ["node", "server/index.mjs"]

