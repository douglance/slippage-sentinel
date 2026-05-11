import app, { estimateSlippageBps } from "./index.js";

const response = await app.request("/health");
if (!response.ok) {
  throw new Error(`health failed: ${response.status}`);
}

const manifest = await app.request("/.well-known/agent.json");
if (!manifest.ok) {
  throw new Error(`manifest failed: ${manifest.status}`);
}

const body = await manifest.json() as any;
if (!JSON.stringify(body).includes("suggest-slippage")) {
  throw new Error("manifest missing suggest-slippage entrypoint");
}

const smallTrade = estimateSlippageBps({
  amountIn: 1_000n,
  reserveIn: 1_000_000n,
  reserveOut: 1_000_000n,
  recentTradeSizeP95: 5_000n,
  feeBps: 30,
});

if (smallTrade.minSafeSlipBps < 20 || smallTrade.minSafeSlipBps > 80) {
  throw new Error(`unexpected small-trade slippage: ${JSON.stringify(smallTrade)}`);
}

const largeTrade = estimateSlippageBps({
  amountIn: 100_000n,
  reserveIn: 1_000_000n,
  reserveOut: 1_000_000n,
  recentTradeSizeP95: 80_000n,
  feeBps: 30,
});

if (largeTrade.minSafeSlipBps <= smallTrade.minSafeSlipBps || largeTrade.priceImpactBps < 900) {
  throw new Error(`expected larger trade to require materially higher slippage: ${JSON.stringify(largeTrade)}`);
}

console.log("smoke ok: health + manifest + slippage scoring coverage");
