FROM node:24-bookworm-slim AS build
WORKDIR /cloudfn
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/platform/package.json ./apps/platform/package.json
COPY apps/website/package.json ./apps/website/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/brand/package.json ./packages/brand/package.json
COPY packages/upload-client/package.json ./packages/upload-client/package.json
RUN pnpm install --frozen-lockfile
COPY apps/platform ./apps/platform
COPY packages ./packages
COPY tooling ./tooling
RUN pnpm --filter @cloudfn/contracts build \
    && pnpm --filter @cloudfn/upload-client build \
    && pnpm --filter @cloudfn/platform build:selfhost

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_PATH=/data/cloudfn.sqlite FILES_DIR=/data/files
WORKDIR /cloudfn
# Preserve the relative pnpm links between this root, the app and shared packages.
# The TypeScript Node entry point still uses tsx, so runtime dependencies include it.
COPY --from=build /cloudfn/package.json ./package.json
COPY --from=build /cloudfn/node_modules ./node_modules
COPY --from=build /cloudfn/packages ./packages
COPY --from=build /cloudfn/apps/platform/package.json ./apps/platform/package.json
COPY --from=build /cloudfn/apps/platform/node_modules ./apps/platform/node_modules
COPY --from=build /cloudfn/apps/platform/lib ./apps/platform/lib
COPY --from=build /cloudfn/apps/platform/db ./apps/platform/db
COPY --from=build /cloudfn/apps/platform/deploy ./apps/platform/deploy
COPY --from=build /cloudfn/apps/platform/drizzle ./apps/platform/drizzle
COPY --from=build /cloudfn/apps/platform/vendor ./apps/platform/vendor
COPY --from=build /cloudfn/apps/platform/selfhost-dist ./apps/platform/selfhost-dist
COPY --from=build /cloudfn/apps/platform/sandbox-dist ./apps/platform/sandbox-dist
RUN mkdir -p /data && chown node:node /data
WORKDIR /cloudfn/apps/platform
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "deploy/server.ts"]
