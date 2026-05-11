# Deployment Plan

## Required Environment

Required x402 variables:

- `ADDRESS`
- `NETWORK`
- `FACILITATOR_URL`
- `DEFAULT_PRICE`

Optional data-source variables:

- `ETHEREUM_RPC_URL`
- `BASE_RPC_URL`

The Worker has public RPC fallbacks, so custom RPC URLs increase reliability
but are not required for the service to respond.

## Validation Commands

```bash
npm install
npm run build
npm test
npm audit --audit-level=moderate
npx wrangler deploy --dry-run
```

Live deployment checks:

```bash
curl -fsS https://<domain>/health
curl -fsS https://<domain>/.well-known/agent.json
curl -fsS https://<domain>/entrypoints
```

Expected unauthenticated x402 behavior:

```bash
curl -i -X POST https://<domain>/entrypoints/suggest-slippage/invoke \
  -H 'content-type: application/json' \
  -d '{"input":{"token_in":"0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48","token_out":"0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2","amount_in":"1000","route_hint":"auto","chain":"ethereum","lookback_blocks":1000}}'
```

The response should be HTTP 402 when x402 is configured.

## Submission PR

Add `submissions/slippage-sentinel-douglance.md` to
`daydreamsai/agent-bounties` with:

- bounty issue link `#3`
- live deployment URL
- `/.well-known/agent.json` URL
- source repo URL
- validation commands and observed outputs
- Solana payout wallet
