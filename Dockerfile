FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY src ./src
COPY drizzle ./drizzle
RUN mkdir -p /data/uploads && chown node:node /data/uploads
USER node
# Last, so a new version doesn't rebuild the layers above
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
# Migrations are their own step (the compose file's migrate service), run by release.sh after a backup
CMD ["node", "--import", "./src/instrument.ts", "src/index.ts"]
