# One image: the Rust engine, the seat gateway and the built screen.
#
#   docker build --build-arg GITHUB_TOKEN=<token with read on shesha-engine> -t shesha-terminal .
#   docker run -p 4173:4173 -e PORT=4173 shesha-terminal
#
# The engine is cloned from its own repository at build time, so this image never
# carries a fork of it. The token is a build secret, needed only because that
# repository is private; it is not in any layer the runtime uses.

FROM rust:1-slim AS engine
RUN apt-get update && apt-get install -y --no-install-recommends git pkg-config libssl-dev ca-certificates && rm -rf /var/lib/apt/lists/*
ARG GITHUB_TOKEN
WORKDIR /src
RUN git clone --depth 1 "https://x-access-token:${GITHUB_TOKEN}@github.com/dakshpanchal22/shesha-engine.git" . \
 && cargo build --release -p shesha-engine

FROM node:22-slim AS screen
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=engine /src/target/release/shesha-engine /usr/local/bin/shesha-engine
COPY --from=engine /src/config /app/config
COPY --from=screen /app/dist /app/dist
COPY --from=screen /app/node_modules /app/node_modules
COPY --from=screen /app/package.json /app/package.json
COPY server /app/server
COPY scripts/container-entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh
ENV PORT=4173
EXPOSE 4173
ENTRYPOINT ["/app/entrypoint.sh"]
