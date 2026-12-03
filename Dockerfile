FROM oven/bun:1.4-alpine

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

COPY src ./src

RUN mkdir -p /data && chown -R bun:bun /app /data

ENV HOST=0.0.0.0
ENV PORT=8787
ENV DATA_DIR=/data

USER bun

EXPOSE 8787
VOLUME ["/data"]

CMD ["bun", "src/index.mjs"]
