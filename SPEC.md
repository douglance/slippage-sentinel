# Slippage Sentinel MVP

Target: https://github.com/daydreamsai/agent-bounties/issues/3

## Goal

Deploy an x402-reachable `@lucid-dreams/agent-kit` agent that suggests safe
slippage for AMM swap routes from live pool depth and recent swap-size data.

The implementation returns:

- `min_safe_slip_bps`
- `expected_amount_out`
- `price_impact_bps`
- `route_size_bps`
- `pool_depths`
- `recent_trade_size_p95`
- `notes`
- `data_sources`
- `confidence`

## Entrypoint

`POST /entrypoints/suggest-slippage/invoke`

Input:

```json
{
  "token_in": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  "token_out": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  "amount_in": "1000",
  "route_hint": "auto",
  "chain": "ethereum",
  "lookback_blocks": 2000
}
```

Supported chains:

- `ethereum`
- `base`

Supported routes:

- `auto`
- `uniswap-v2`
- `sushiswap`

## Data Strategy

The sentinel uses live JSON-RPC data:

- factory `getPair(tokenA, tokenB)`
- pair `token0` and `getReserves`
- ERC-20 `symbol` and `decimals`
- chunked V2 `Swap` log scans to compute same-direction recent trade-size p95

## Risk Rules

The recommendation combines:

- constant-product price impact
- route fee
- input size as a percentage of pool reserve
- 95th-percentile recent same-direction swap size
- a bounded liquidity buffer

The output is intentionally a slippage floor recommendation, not a guarantee.
It reports route/source confidence and adds notes when sample size is thin or
the route is large relative to pool depth.

## Validation

```bash
npm run build
npm test
npm audit --audit-level=moderate
npx wrangler deploy --dry-run
```

Direct live RPC smoke:

```bash
npx tsx -e 'import { suggestSlippage } from "./src/index.ts"; (async () => { const out = await suggestSlippage({token_in:"0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",token_out:"0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",amount_in:"1000",route_hint:"auto",chain:"ethereum",lookback_blocks:1000}, {}); console.log(JSON.stringify({min_safe_slip_bps:out.min_safe_slip_bps,route:out.route,recent_trade_size_p95:out.recent_trade_size_p95,confidence:out.confidence}, null, 2)); })();'
```
