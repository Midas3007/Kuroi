# The bot alone: contracts are compiled beforehand and their bytecode is in bot/src/generated.
FROM node:22-slim
ENV NODE_ENV=production NODE_NO_WARNINGS=1
WORKDIR /app
RUN corepack enable
COPY bot/package.json bot/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY bot/src ./src
COPY bot/seed ./seed
# Not through pnpm, so that a stop signal reaches the bot and it can save its state.
CMD ["node", "src/cli/watch.ts"]
