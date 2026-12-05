#!/usr/bin/env node
/**
 * RPC402 MCP server — composed on-chain reads over MCP (stdio).
 *
 * Each tool call is one paid RPC402 call ($0.002 USDC via x402, settled on
 * Base, Solana or Polygon), unless MCP_DEMO=1 is set, in which case calls go
 * to RPC402_BASE_URL with header `X-PAYMENT: demo` (local DEMO_MODE=1 only).
 *
 * Env:
 *   RPC402_KEYFILE     payer keyfile (0x EVM private-key text, Solana CLI
 *                      keypair JSON, or base58 secret) — paid mode only
 *   RPC402_PAY_NETWORK settlement network preference: base|solana|polygon
 *                      (default base; must match the keyfile type)
 *   RPC402_BASE_URL    API base URL (default https://rpc.zero-orbit.online)
 *   MCP_DEMO=1         demo mode, no keyfile, no payment
 *   SOLANA_RPC_URL     optional custom Solana RPC for building payment txs
 */
process.env.NODE_USE_ENV_PROXY ??= "1";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { buildPayingFetch, callEndpoint, toToolResult } from "./x402-client.js";

// Lazy payment-client init: tools/list works with no env set (registry
// crawlers, config checks); the keyfile is only required on the first call.
let ctxPromise = null;
function getCtx() {
  if (!ctxPromise) {
    ctxPromise = buildPayingFetch({
      prefix: "RPC402",
      defaultBaseUrl: "https://rpc.zero-orbit.online",
    }).then((ctx) => {
      console.error(`[rpc402-mcp] base=${ctx.baseUrl} mode=${ctx.mode}`);
      return ctx;
    });
  }
  return ctxPromise;
}

const server = new McpServer({ name: "rpc402-mcp", version: "1.0.3" });

const chainEnum = z
  .enum(["ethereum", "solana", "base", "polygon", "arbitrum", "bsc", "optimism", "avalanche", "robinhood", "monad", "sonic", "berachain", "sei", "hyperevm", "megaeth"])
  .describe("Chain to READ (settlement network is separate, configured by env)");

function tool(name, path, description, inputSchema) {
  server.registerTool(name, { title: name, description, inputSchema }, async (args) =>
    toToolResult(await (async () => { const { fetchImpl, baseUrl } = await getCtx(); return callEndpoint(fetchImpl, baseUrl, path, args); })())
  );
}

tool(
  "token_balance",
  "/api/token-balance",
  "Balance of one token for one wallet, composed in a single RPC402 call ($0.002 USDC via x402): ERC-20 balanceOf+decimals+symbol (EVM) or SPL token-account sum + mint decimals (Solana). Returns balance (raw integer string), decimals, symbol (null on Solana), formatted.",
  {
    chain: chainEnum,
    wallet: z.string().describe("Wallet address: 0x… (EVM) or base58 (solana)"),
    token: z.string().describe("Token contract (EVM) or mint (Solana) address"),
  }
);

tool(
  "wallet_balances",
  "/api/wallet-balances",
  "Whole wallet snapshot in ONE RPC402 call ($0.002 USDC via x402): native balance plus up to 20 token balances. Per-token failures degrade to marked entries (partial: true) instead of failing the call.",
  {
    chain: chainEnum,
    wallet: z.string().describe("Wallet address: 0x… (EVM) or base58 (solana)"),
    tokens: z
      .array(z.string())
      .max(20)
      .optional()
      .describe("Token contract / mint addresses (optional, max 20)"),
  }
);

tool(
  "chain_status",
  "/api/chain-status",
  "Chain status bundle in one RPC402 call ($0.002 USDC via x402). EVM: block number, chain id, gas price (wei + gwei), head block timestamp/age. Solana: slot, block height, epoch, latest blockhash, health.",
  { chain: chainEnum }
);

tool(
  "tx_lookup",
  "/api/tx-lookup",
  "Transaction lookup composed in one RPC402 call ($0.002 USDC via x402): transaction + receipt — found, status (confirmed/pending/not_found), success, confirmations, value, gas used, effective gas price (EVM); slot, block time, fee, success (Solana). A nonexistent hash returns found:false, which is the answer, not an error.",
  {
    chain: chainEnum,
    hash: z.string().describe("Transaction hash (0x…, EVM) or signature (base58, solana)"),
  }
);

tool(
  "event_logs",
  "/api/event-logs",
  "Event logs for one contract in one RPC402 call ($0.002 USDC via x402). EVM: eth_getLogs (range cap 2,000 blocks, result cap 1,000; defaults fromBlock=toBlock-99, toBlock=head). Solana: latest transaction signatures for the account (getSignaturesForAddress) — Solana has no block-range log query; the response carries a note saying so.",
  {
    chain: chainEnum,
    address: z.string().describe("Contract / account address: 0x… (EVM) or base58 (solana)"),
    fromBlock: z
      .union([z.number().int(), z.string()])
      .optional()
      .describe('EVM only. Block number or "latest". Default: toBlock - 99'),
    toBlock: z
      .union([z.number().int(), z.string()])
      .optional()
      .describe('EVM only. Block number or "latest" (default)'),
    topics: z
      .array(z.union([z.string(), z.null()]))
      .max(4)
      .optional()
      .describe("EVM only. Topic filters: 0x + 64 hex chars, or null per position"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Solana only. Max signatures to return (default 100)"),
  }
);

await server.connect(new StdioServerTransport());
