FROM docker.io/oven/bun:1.4.2

WORKDIR /app
COPY . .
RUN bun install --production --frozen-lockfile --ignore-scripts --no-cache
RUN bun build packages/atproto/src/index.ts --outfile=packages/atproto/dist/index.js --target=bun --packages=external

USER bun
ENV HOST=0.0.0.0 PORT=8080
CMD ["sh", "-ec", "exec bun run apps/${APP}/src/index.ts"]
