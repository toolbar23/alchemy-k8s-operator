FROM oven/bun:1.4.0-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY examples/cloudflare-webapp/operator.config.ts ./examples/cloudflare-webapp/operator.config.ts
ENV OPERATOR_CONFIG=/app/examples/cloudflare-webapp/operator.config.ts
USER 1000:1000
ENTRYPOINT ["bun", "run", "/app/src/main.ts"]
