# sat-site

Live: https://sat-info.vercel.app

Info site for SAT (Smart Ass Trading), the WAX token behind LEEF Trader — not Bitcoin satoshis. Vite + vanilla TypeScript, mobile-first, no backend.

Live data is fetched in the browser every 30 s from public WAX RPC (greymass + pink.gg queried in parallel and compared; waxsweden, eosphere and eosdac break ties or stand in when one fails) and the Alcor API (both send `Access-Control-Allow-Origin: *`):
`sattoken1111` stat, `smartavest11` streams, `smartatrader` config/splits/plans/pools/subs and per-bucket balances (`buckets` is scoped by bucket name), `smartastake1` config/stakes/novote, `get_code_hash` for core accounts, Alcor pool 12905 plus every SAT@sattoken1111 pool, LEEF and WAX prices, official SAT LP positions on `smartafees11`, `smart.ass` and `smartatrader`, and the `swap.alcor` `locks` table (scope `swap.alcor`) for every official locked SAT position.

The airdrop distribution table is loaded once from Hyperion history (`/v2/history/get_actions`) on waxsweden, eosdac, then eosphere. It lists irreversible `sattoken1111::transfer` actions from `smartaadmin1` whose memo starts with `SATDROP:20261108:v2:`.

The staking section on `#stake` is a wallet UI for the `smartastake` contract from `leeftoken/sat-contracts`, live on WAX as `smartastake1` since 14 Nov 2026 (not independently audited). Until the hash check below passes, the page shows a banner that staking is not live and nobody should send SAT to `smartastake1` or `smartadrop11`; once it passes, the banner says the code matches and the contract is not independently audited. Wallet connect uses WharfKit SessionKit (WAX Cloud Wallet and Anchor; app name `SAT Staker`). All signing buttons stay disabled unless at least two public WAX RPCs agree that the on-chain code hash of `smartastake1` is the published production wasm sha256 `557f65faa57a6cdfa500f3ae218fd45db6009314ba399ae55e16e7a90a9c3d79` and the contract is inited. Claimable rewards are computed from contract state (stored `pending_rewards` is stale until settle). One-click Compound for regular stakers re-reads `config`/`stakes` until two public WAX RPCs agree, confirms the quantity, then sends `claim` + `transfer` memo `stake` in a single tx; the airdrop fund uses the live ABI `compound` action. Reward, hash-gate, quorum, cap, vest, and split checks live in `src/lib.ts` and are unit-tested. The Governance tab reads live `smartatrader` splits/caps/setgov/pools and `smartastake1` vote weight (personal wallets are never named).

## Develop
    npm install
    npm run dev

## Deploy on Vercel
1. vercel.com → Add New → Project → import `leeftoken/sat-site` (grant Vercel access to this private repo).
2. Framework: Vite (auto, `vercel.json` sets build `npm run build`, output `dist`). No env vars needed.
3. Deploy. Every push to `main` redeploys; PRs get preview URLs.

Content rules: no keys or secrets, never link t.me/leeftoken (community is https://t.me/leefmaincorp), contracts are not independently audited — keep the not-financial-advice note. SAT is a WAX token, not Bitcoin satoshis. All 100,000,000 SAT was issued on 14 Nov 2026 (supply equals max supply), matching the live UI. Share-card URLs assume https://sat-info.vercel.app.

## Test and CI
    npm test        # vitest
    npm run build

GitHub Actions runs `npm test` and `npm run build` from `.github/workflows/ci.yml`. Refresh pauses in hidden tabs and never overlaps. Security headers (CSP allowing only the WAX/Alcor API hosts, including wax.pink.gg) are in `vercel.json`.

Official LEEF site: https://leeftoken.io. Official GitHub: https://github.com/leeftoken (`leeftoken/sat-site`).

## Audit
9 Nov 2026 recheck (first SAT airdrop sent; copy and share URLs): [AUDIT.md](AUDIT.md).
