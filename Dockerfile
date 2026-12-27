# syntax=docker/dockerfile:1

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist ./dist
COPY queries ./queries
COPY data/config.example.json ./data/config.example.json
RUN mkdir -p /app/data && chown node:node /app /app/data
ENV EFC_DATA_DIR=/app/data
USER node
VOLUME ["/app/data"]
ENTRYPOINT ["node", "dist/cli.js"]
