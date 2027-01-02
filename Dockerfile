# Both build stages run on the builder's own platform. npm downloads the native
# packages for the target, so other architectures need no emulated install.
FROM --platform=$BUILDPLATFORM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM --platform=$BUILDPLATFORM node:26-bookworm-slim AS deps
ARG TARGETARCH
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# npm calls amd64 x64.
RUN npm ci --omit=dev --ignore-scripts --os=linux --libc=glibc \
      --cpu="$(echo "$TARGETARCH" | sed s/amd64/x64/)"

# Debian, not Alpine: agents expect bash and GNU tools, and the native module
# for Matrix calls is built for glibc only.
FROM node:26-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json ./
COPY src/database/migrations src/database/migrations

# Appended, so that `pi` is available without shadowing system commands.
ENV NODE_ENV=production \
    HOME=/home/node \
    PATH=$PATH:/app/node_modules/.bin
USER node
# Volumes mounted here take over these directories' owner.
RUN mkdir -p /home/node/.agentqueue /home/node/.pi/agent /home/node/agents
EXPOSE 3000
CMD ["sh", "-c", "dbmate --migrations-dir src/database/migrations --no-dump-schema up && exec node dist/src/main.js"]
