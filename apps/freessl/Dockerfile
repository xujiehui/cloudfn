FROM node:24.24.0-bookworm-slim AS web
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/brand/ packages/brand/
COPY apps/freessl/package.json apps/freessl/package.json
RUN pnpm install --filter @cloudfn/freessl --frozen-lockfile
COPY apps/freessl/ apps/freessl/
RUN pnpm --filter @cloudfn/freessl build

FROM golang:1.26.0-bookworm AS server
WORKDIR /build
COPY apps/freessl/go.mod apps/freessl/go.sum ./
RUN go mod download
COPY apps/freessl/server/ server/
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/freessl ./server && mkdir -p /out/data

FROM gcr.io/distroless/static-debian13:nonroot
WORKDIR /app
COPY --from=server /out/freessl /app/freessl
COPY --from=server --chown=65532:65532 /out/data /data
COPY --from=web /workspace/apps/freessl/dist/ /app/dist/
ENV FREESSL_LISTEN=0.0.0.0:8090 FREESSL_DB_PATH=/data/freessl.sqlite FREESSL_STATIC_DIR=/app/dist
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD ["/app/freessl", "health"]
ENTRYPOINT ["/app/freessl"]
