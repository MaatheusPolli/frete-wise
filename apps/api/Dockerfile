FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm --filter @frete-wise/api install --frozen-lockfile
COPY apps/api/ apps/api/
RUN pnpm --filter @frete-wise/api build
RUN pnpm --filter @frete-wise/api deploy --legacy --prod /runtime

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /runtime/ ./
COPY --from=build --chown=node:node /app/apps/api/dist ./dist
COPY --from=build --chown=node:node /app/apps/api/data/transportadora-sul.csv ./data/transportadora-sul.csv
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
