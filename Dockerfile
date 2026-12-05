FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Demo mode by default so registry sandboxes (Glama, Smithery) can run
# initialize / tools-list without a payer keyfile. For paid mode, run with
# -e MCP_DEMO= (empty) and provide a payer keyfile via the *_KEYFILE env var.
ENV MCP_DEMO=1

CMD ["node", "src/index.js"]
