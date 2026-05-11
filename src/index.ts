import { createAgentApp, paymentsFromEnv } from "@lucid-dreams/agent-kit";
import { createPublicClient, erc20Abi, formatUnits, http, isAddress, parseAbi, parseAbiItem, parseUnits } from "viem";
import { z } from "zod";

type RuntimeEnv = Record<string, string | undefined>;
type ChainName = keyof typeof chains;
type RouteHint = keyof typeof dexes | "auto";

const chains = {
  ethereum: {
    chainId: 1,
    rpcUrl: "https://ethereum.publicnode.com",
    rpcEnv: "ETHEREUM_RPC_URL",
  },
  base: {
    chainId: 8453,
    rpcUrl: "https://base-rpc.publicnode.com",
    rpcEnv: "BASE_RPC_URL",
  },
} as const;

const dexes = {
  "uniswap-v2": {
    name: "Uniswap V2",
    feeBps: 30,
    factories: {
      ethereum: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
      base: "0x8909dc15e40173ff4699343b6eb8132c65e18ec6",
    },
  },
  sushiswap: {
    name: "SushiSwap V2",
    feeBps: 30,
    factories: {
      ethereum: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac",
      base: "0x71524B4f93c58fcbF659783284E38825f0622859",
    },
  },
} as const;

const factoryAbi = parseAbi(["function getPair(address tokenA, address tokenB) view returns (address pair)"]);
const pairAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const swapEvent = parseAbiItem("event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)");
const zeroAddress = "0x0000000000000000000000000000000000000000";

const inputSchema = z.object({
  token_in: z.string().refine(isAddress, "token_in must be an EVM address"),
  token_out: z.string().refine(isAddress, "token_out must be an EVM address"),
  amount_in: z.string().min(1).max(80),
  route_hint: z.enum(["auto", "uniswap-v2", "sushiswap"]).default("auto"),
  chain: z.enum(["ethereum", "base"]).default("ethereum"),
  lookback_blocks: z.number().int().min(100).max(10_000).default(2_000),
});

type RouteQuote = {
  dex: keyof typeof dexes;
  pair: `0x${string}`;
  tokenInIs0: boolean;
  reserveIn: bigint;
  reserveOut: bigint;
  amountIn: bigint;
  expectedOut: bigint;
  priceImpactBps: number;
  recentTradeSizeP95: bigint;
  recentSwapCount: number;
  feeBps: number;
};

function runtimeEnv(): RuntimeEnv {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

function percentile(values: bigint[], p: number): bigint {
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function ratioBps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) return 0;
  return Number((numerator * 1_000_000n) / denominator) / 100;
}

function getAmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: number): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const feeDenom = 10_000n;
  const amountInWithFee = amountIn * BigInt(10_000 - feeBps);
  return (amountInWithFee * reserveOut) / (reserveIn * feeDenom + amountInWithFee);
}

export function estimateSlippageBps(input: {
  amountIn: bigint;
  reserveIn: bigint;
  reserveOut: bigint;
  recentTradeSizeP95: bigint;
  feeBps?: number;
}) {
  const feeBps = input.feeBps ?? 30;
  const expectedOut = getAmountOut(input.amountIn, input.reserveIn, input.reserveOut, feeBps);
  const midPriceOut = input.reserveIn > 0n ? (input.amountIn * input.reserveOut) / input.reserveIn : 0n;
  const impactBps = midPriceOut > 0n && expectedOut <= midPriceOut
    ? ratioBps(midPriceOut - expectedOut, midPriceOut)
    : 0;
  const tradeP95Bps = Math.min(2_000, ratioBps(input.recentTradeSizeP95, input.reserveIn));
  const sizeBps = ratioBps(input.amountIn, input.reserveIn);
  const liquidityBufferBps = sizeBps >= 500 ? 80 : sizeBps >= 100 ? 45 : 20;
  const p95BufferBps = Math.ceil(tradeP95Bps * 0.35);
  const minSafeSlipBps = Math.max(10, Math.min(3_000, Math.ceil(impactBps + p95BufferBps + liquidityBufferBps)));

  return {
    expectedOut,
    priceImpactBps: Math.round(impactBps * 100) / 100,
    recentTradeP95Bps: Math.round(tradeP95Bps * 100) / 100,
    routeSizeBps: Math.round(sizeBps * 100) / 100,
    minSafeSlipBps,
  };
}

async function readToken(client: ReturnType<typeof createPublicClient>, address: `0x${string}`) {
  const [symbolResult, decimalsResult] = await Promise.allSettled([
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return {
    symbol: symbolResult.status === "fulfilled" ? String(symbolResult.value) : address.slice(0, 8),
    decimals: decimalsResult.status === "fulfilled" ? Number(decimalsResult.value) : 18,
  };
}

async function collectSwapSizes(
  client: ReturnType<typeof createPublicClient>,
  pair: `0x${string}`,
  tokenInIs0: boolean,
  fromBlock: bigint,
  toBlock: bigint,
) {
  const sizes: bigint[] = [];
  const chunkSize = 1_000n;
  for (let start = fromBlock; start <= toBlock; start += chunkSize + 1n) {
    const end = start + chunkSize > toBlock ? toBlock : start + chunkSize;
    const logs = await client.getLogs({
      address: pair,
      event: swapEvent,
      fromBlock: start,
      toBlock: end,
    });
    for (const log of logs) {
      const amountIn = tokenInIs0 ? BigInt(log.args.amount0In || 0n) : BigInt(log.args.amount1In || 0n);
      if (amountIn > 0n) sizes.push(amountIn);
    }
  }
  return sizes;
}

async function quoteRoute(
  client: ReturnType<typeof createPublicClient>,
  chain: ChainName,
  dex: keyof typeof dexes,
  tokenIn: `0x${string}`,
  tokenOut: `0x${string}`,
  amountIn: bigint,
  lookbackBlocks: number,
): Promise<RouteQuote | null> {
  const factory = dexes[dex].factories[chain] as `0x${string}`;
  const pair = await client.readContract({
    address: factory,
    abi: factoryAbi,
    functionName: "getPair",
    args: [tokenIn, tokenOut],
  }) as `0x${string}`;
  if (!pair || pair.toLowerCase() === zeroAddress) return null;

  const [token0, reserves, latestBlock] = await Promise.all([
    client.readContract({ address: pair, abi: pairAbi, functionName: "token0" }) as Promise<`0x${string}`>,
    client.readContract({ address: pair, abi: pairAbi, functionName: "getReserves" }),
    client.getBlockNumber(),
  ]);
  const tokenInIs0 = token0.toLowerCase() === tokenIn.toLowerCase();
  const reserve0 = BigInt(reserves[0]);
  const reserve1 = BigInt(reserves[1]);
  const reserveIn = tokenInIs0 ? reserve0 : reserve1;
  const reserveOut = tokenInIs0 ? reserve1 : reserve0;
  const fromBlock = latestBlock > BigInt(lookbackBlocks) ? latestBlock - BigInt(lookbackBlocks) : 0n;
  const sizes = await collectSwapSizes(client, pair, tokenInIs0, fromBlock, latestBlock);
  const slippage = estimateSlippageBps({
    amountIn,
    reserveIn,
    reserveOut,
    recentTradeSizeP95: percentile(sizes, 95),
    feeBps: dexes[dex].feeBps,
  });

  return {
    dex,
    pair,
    tokenInIs0,
    reserveIn,
    reserveOut,
    amountIn,
    expectedOut: slippage.expectedOut,
    priceImpactBps: slippage.priceImpactBps,
    recentTradeSizeP95: percentile(sizes, 95),
    recentSwapCount: sizes.length,
    feeBps: dexes[dex].feeBps,
  };
}

export async function suggestSlippage(input: z.infer<typeof inputSchema>, env: RuntimeEnv = runtimeEnv()) {
  const parsed = inputSchema.parse(input);
  const config = chains[parsed.chain];
  const client = createPublicClient({
    transport: http(env[config.rpcEnv] || config.rpcUrl, { timeout: 8_000 }),
  });
  const tokenIn = parsed.token_in as `0x${string}`;
  const tokenOut = parsed.token_out as `0x${string}`;
  const [inMeta, outMeta] = await Promise.all([
    readToken(client, tokenIn),
    readToken(client, tokenOut),
  ]);
  const amountIn = parseUnits(parsed.amount_in, inMeta.decimals);
  const routeKeys = parsed.route_hint === "auto"
    ? Object.keys(dexes) as Array<keyof typeof dexes>
    : [parsed.route_hint as keyof typeof dexes];
  const routeResults = await Promise.allSettled(
    routeKeys.map((route) => quoteRoute(client, parsed.chain, route, tokenIn, tokenOut, amountIn, parsed.lookback_blocks)),
  );
  const quotes = routeResults
    .filter((result): result is PromiseFulfilledResult<RouteQuote | null> => result.status === "fulfilled")
    .map((result) => result.value)
    .filter((quote): quote is RouteQuote => Boolean(quote));

  if (quotes.length === 0) {
    return {
      min_safe_slip_bps: 300,
      route: null,
      pool_depths: [],
      recent_trade_size_p95: "0",
      notes: [
        "No supported V2 pool was found for the requested route on the selected chain.",
        "Fallback recommendation uses a conservative 300 bps slippage cap until a liquid route is available.",
      ],
      data_sources: {
        chain: parsed.chain,
        chain_id: config.chainId,
        rpc: env[config.rpcEnv] ? "custom" : "public-fallback",
        route_hint: parsed.route_hint,
      },
      confidence: 0.2,
    };
  }

  const ranked = quotes
    .map((quote) => ({
      quote,
      slippage: estimateSlippageBps({
        amountIn: quote.amountIn,
        reserveIn: quote.reserveIn,
        reserveOut: quote.reserveOut,
        recentTradeSizeP95: quote.recentTradeSizeP95,
        feeBps: quote.feeBps,
      }),
    }))
    .sort((a, b) => {
      if (a.slippage.minSafeSlipBps !== b.slippage.minSafeSlipBps) {
        return a.slippage.minSafeSlipBps - b.slippage.minSafeSlipBps;
      }
      return a.quote.reserveIn > b.quote.reserveIn ? -1 : 1;
    });
  const best = ranked[0];
  const notes = [
    "Recommendation is based on constant-product price impact, route fee, and 95th-percentile recent same-direction swap size.",
    "Use private routing or split the order when recommended slippage is high.",
  ];
  if (best.slippage.routeSizeBps >= 500) notes.push("Requested amount is large relative to pool depth.");
  if (best.quote.recentSwapCount < 20) notes.push("Recent swap sample is small, so confidence is reduced.");

  return {
    min_safe_slip_bps: best.slippage.minSafeSlipBps,
    expected_amount_out: formatUnits(best.quote.expectedOut, outMeta.decimals),
    price_impact_bps: best.slippage.priceImpactBps,
    route_size_bps: best.slippage.routeSizeBps,
    route: {
      dex: best.quote.dex,
      dex_name: dexes[best.quote.dex].name,
      pair: best.quote.pair,
      fee_bps: best.quote.feeBps,
    },
    pool_depths: ranked.map(({ quote, slippage }) => ({
      dex: quote.dex,
      pair: quote.pair,
      token_in_symbol: inMeta.symbol,
      token_out_symbol: outMeta.symbol,
      reserve_in: formatUnits(quote.reserveIn, inMeta.decimals),
      reserve_out: formatUnits(quote.reserveOut, outMeta.decimals),
      min_safe_slip_bps: slippage.minSafeSlipBps,
      price_impact_bps: slippage.priceImpactBps,
      recent_swap_count: quote.recentSwapCount,
    })),
    recent_trade_size_p95: formatUnits(best.quote.recentTradeSizeP95, inMeta.decimals),
    notes,
    data_sources: {
      chain: parsed.chain,
      chain_id: config.chainId,
      rpc: env[config.rpcEnv] ? "custom" : "public-fallback",
      route_hint: parsed.route_hint,
      lookback_blocks: parsed.lookback_blocks,
    },
    confidence: Math.min(1, 0.45 + Math.min(0.3, best.quote.recentSwapCount / 300) + (best.quote.reserveIn > amountIn * 50n ? 0.2 : 0.05)),
  };
}

export function createSlippageSentinelApp(env: RuntimeEnv = runtimeEnv()) {
  const previousEnv = typeof process !== "undefined" ? process.env : undefined;
  if (previousEnv) {
    Object.assign(previousEnv, {
      ...(env.FACILITATOR_URL ? { FACILITATOR_URL: env.FACILITATOR_URL } : {}),
      ...(env.ADDRESS ? { ADDRESS: env.ADDRESS } : {}),
      ...(env.NETWORK ? { NETWORK: env.NETWORK } : {}),
      ...(env.DEFAULT_PRICE ? { DEFAULT_PRICE: env.DEFAULT_PRICE } : {}),
    });
  }

  const { app, addEntrypoint } = createAgentApp(
    {
      name: "slippage-sentinel",
      version: "0.1.0",
      description: "Suggests safe AMM slippage from live pool depth and recent swap-size signals.",
    },
    {
      payments: paymentsFromEnv({ defaultPrice: env.DEFAULT_PRICE || "1000" }),
    },
  );

  addEntrypoint({
    key: "suggest-slippage",
    description: "Estimate a safe slippage tolerance for a token swap route.",
    input: inputSchema,
    async handler({ input }) {
      const output = await suggestSlippage(input, env);
      return {
        output,
        usage: {
          total_tokens: JSON.stringify(output).length,
        },
      };
    },
  });

  return app;
}

const app = createSlippageSentinelApp();

export default app;
