FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY src ./src
COPY drizzle ./drizzle
RUN mkdir -p /data/uploads /data/logs && chown node:node /data/uploads /data/logs
USER node
# Last, so a new version doesn't rebuild the layers above
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
# Migrations are their own step: compose.coolify.yml's migrate service, after its backup service dumps the database
CMD ["node", "--import", "./src/instrument.ts", "src/index.ts"]
