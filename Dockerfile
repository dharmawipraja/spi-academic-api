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
CMD ["sh", "-c", "node src/db/migrate.ts && node --import ./src/instrument.ts src/index.ts"]
