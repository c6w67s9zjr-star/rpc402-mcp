// Shared x402 payment client builder (mirrors the proven trigger packs in
// ~/workspace/rpc402/trigger and ~/workspace/radar402-portfolio/trigger,
// @x402/* v2.33.0). One keyfile, auto-detected by format:
//   - "0x..." 64-hex text        -> EVM signer (Base + Polygon accepts)
//   - JSON byte array / base58   -> Solana signer (Solana accept)
// The key is read locally, used only to sign payment authorizations, and
// never logged or sent anywhere except inside the signed payment payload.
import { readFile } from "node:fs/promises";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { ExactSvmScheme } from "@x402/svm";
import {
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  getBase58Decoder,
} from "@solana/kit";
import { privateKeyToAccount } from "viem/accounts";

export const NETWORK_IDS = {
  base: "eip155:8453",
  polygon: "eip155:137",
  solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};
// v1 (legacy body) network names the servers also accept.
const V1_NAMES = { "eip155:8453": "base", "eip155:137": "polygon", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana" };

export async function loadKeyMaterial(keyfile) {
  const raw = (await readFile(keyfile, "utf8")).trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(raw.replace(/\s+/g, ""))) {
    return { kind: "evm", account: privateKeyToAccount(raw.replace(/\s+/g, "")) };
  }
  let secretBytes;
  if (raw.startsWith("[")) {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
      throw new Error("keyfile looks like JSON but is not a byte array");
    secretBytes = new Uint8Array(arr);
  } else {
    secretBytes = getBase58Decoder().decode(raw.replace(/\s+/g, ""));
  }
  if (secretBytes.length === 64) return { kind: "svm", signer: await createKeyPairSignerFromBytes(secretBytes) };
  if (secretBytes.length === 32) return { kind: "svm", signer: await createKeyPairSignerFromPrivateKeyBytes(secretBytes) };
  throw new Error(`unexpected secret key length: ${secretBytes.length} bytes (expected 64 or 32)`);
}

/**
 * Returns a fetch implementation that pays per call via x402, or, in demo
 * mode (MCP_DEMO=1), a plain fetch that sends `X-PAYMENT: demo`.
 * config: { prefix, defaultBaseUrl }
 */
export async function buildPayingFetch({ prefix, defaultBaseUrl }) {
  const baseUrl = (process.env[`${prefix}_BASE_URL`] || defaultBaseUrl).replace(/\/$/, "");
  if (process.env.MCP_DEMO === "1") {
    const demoFetch = async (url, init = {}) => {
      const headers = { ...(init.headers || {}), "X-PAYMENT": "demo" };
      return fetch(url, { ...init, headers });
    };
    return { fetchImpl: demoFetch, baseUrl, mode: "demo" };
  }
  const keyfile = process.env[`${prefix}_KEYFILE`];
  if (!keyfile) {
    throw new Error(
      `${prefix}_KEYFILE is not set. Set it to your payer keyfile path, or set MCP_DEMO=1 to run against a local DEMO_MODE=1 instance.`
    );
  }
  const prefName = (process.env[`${prefix}_PAY_NETWORK`] || "base").toLowerCase();
  const prefId = NETWORK_IDS[prefName];
  if (!prefId) throw new Error(`${prefix}_PAY_NETWORK must be one of: base, solana, polygon (got "${prefName}")`);
  const material = await loadKeyMaterial(keyfile);
  // Selector: honour the preferred settlement network; refuse if the server
  // does not offer it or the key type cannot sign for it.
  const selector = (_version, requirements) => {
    const wanted = requirements.find(
      (r) => r.scheme === "exact" && (r.network === prefId || r.network === prefName)
    );
    if (!wanted) throw new Error(`server did not offer the preferred settlement network "${prefName}" — aborting, nothing signed`);
    return wanted;
  };
  const client = new x402Client(selector);
  if (material.kind === "evm") {
    if (prefName === "solana") throw new Error("EVM keyfile cannot settle on solana; set PAY_NETWORK to base or polygon");
    client.register("eip155:8453", new ExactEvmScheme(material.account));
    client.register("eip155:137", new ExactEvmScheme(material.account));
  } else {
    if (prefName !== "solana") throw new Error("Solana keyfile can only settle on solana; set PAY_NETWORK=solana");
    const rpcUrl = process.env.SOLANA_RPC_URL || undefined;
    client.register(NETWORK_IDS.solana, new ExactSvmScheme(material.signer, rpcUrl ? { rpcUrl } : undefined));
  }
  return { fetchImpl: wrapFetchWithPayment(fetch, client), baseUrl, mode: `paid:${prefName}` };
}

export async function callEndpoint(fetchImpl, baseUrl, path, body) {
  const res = await fetchImpl(baseUrl + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, parsed, text };
}

export function toToolResult({ status, parsed, text }) {
  const payload = parsed ?? text;
  const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  if (status >= 200 && status < 300) {
    return { content: [{ type: "text", text: body }] };
  }
  return { content: [{ type: "text", text: `HTTP ${status}: ${body}` }], isError: true };
}
