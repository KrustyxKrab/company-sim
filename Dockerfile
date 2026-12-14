# company-sim in one container: MCP over Streamable HTTP on :8787.
# Build:  docker build -t company-sim .
# Run:    docker run -p 8787:8787 -e SIM_MCP_TOKEN=... -v $PWD/packs:/app/packs -v $PWD/scenarios:/app/scenarios company-sim
# Or with Postgres: docker compose -f deploy/docker-compose.yml up -d
FROM node:22-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile
COPY packs ./packs
COPY scenarios ./scenarios
COPY examples ./examples
# Build the web UI when this version has one.
RUN if [ -d packages/web ]; then pnpm build:web; fi
ENV NODE_ENV=production
EXPOSE 8787
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# --http alone listens on 0.0.0.0:$PORT (set by most container hosts), default 8787.
CMD ["node", "--import", "tsx", "packages/mcp/src/index.ts", "--http"]
