// Pure helpers (no DOM) so they can be unit-tested.
export type Row = Record<string, unknown>;

export const fmt = (n: number, d = 0) =>
  n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: 0 });

/** Plain-decimal USD with ~3 significant digits for tiny values; never scientific notation. */
export function usd(n: number): string {
  if (!Number.isFinite(n)) return "–";
  if (n === 0) return "$0";
  if (Math.abs(n) >= 0.01) return "$" + fmt(n, 2);
  const lead = Math.floor(-Math.log10(Math.abs(n))); // zeros after the decimal point (+1)
  const digits = Math.min(lead + 3, 20);
  return "$" + n.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
}

/** Plain decimal for small non-USD numbers (e.g. WAX per LEEF). */
export function dec(n: number, sig = 3): string {
  if (!Number.isFinite(n)) return "–";
  if (n === 0) return "0";
  if (Math.abs(n) >= 1) return fmt(n, 2);
  const lead = Math.floor(-Math.log10(Math.abs(n)));
  return n.toFixed(Math.min(lead + sig, 20)).replace(/0+$/, "").replace(/\.$/, "");
}

export const amt = (q: string) => parseFloat(q.split(" ")[0]);
export const sym = (q: string) => q.split(" ")[1] ?? "";
export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Stable JSON for comparing node answers (key order independent, drops head-block noise). */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (v && typeof v === "object") {
    const o = v as Row;
    return "{" + Object.keys(o).filter((k) => k !== "next_key" || o[k] !== "").sort().map((k) => JSON.stringify(k) + ":" + canon(o[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

export interface Quorum<T> { value: T; agreed: number; asked: number }

/**
 * Ask nodes until two agree. Starts with the first two in parallel, then asks the rest one by one
 * on mismatch or failure. If only one node answers at all, returns it with agreed=1.
 */
export async function quorum<T>(nodes: string[], ask: (node: string) => Promise<T>): Promise<Quorum<T>> {
  const seen = new Map<string, { v: T; n: number }>();
  let asked = 0; let lastErr: unknown = new Error("no nodes");
  const take = (res: PromiseSettledResult<T>[]) => {
    for (const r of res) {
      if (r.status === "rejected") { lastErr = r.reason; continue; }
      const k = canon(r.value); const e = seen.get(k);
      if (e) e.n++; else seen.set(k, { v: r.value, n: 1 });
    }
    for (const e of seen.values()) if (e.n >= 2) return e;
    return undefined;
  };
  const first = nodes.slice(0, 2); asked += first.length;
  let hit = take(await Promise.allSettled(first.map(ask)));
  for (const n of nodes.slice(2)) {
    if (hit) break;
    asked++; hit = take(await Promise.allSettled([ask(n)]));
  }
  if (hit) return { value: hit.v, agreed: hit.n, asked };
  const any = [...seen.values()];
  if (any.length === 1) return { value: any[0].v, agreed: 1, asked };
  if (any.length > 1) throw new Error("WAX nodes disagree");
  throw lastErr;
}

/** Signing paths must not use a single RPC's table rows. */
export function requireQuorum<T>(q: Quorum<T>, min = 2): T {
  if (q.agreed < min) throw new Error("WAX nodes did not agree.");
  return q.value;
}

export interface ExtAsset { quantity: string; contract: string }
export interface BucketRow { balance: ExtAsset; day?: number; spent_today?: number }

/** One readable line per bucket balance, e.g. "SAT LP: 3 WAX". */
export function bucketLines(byBucket: [string, BucketRow[]][], label: (b: string) => string): string[] {
  const out: string[] = [];
  for (const [b, rows] of byBucket)
    for (const r of rows) {
      const q = r?.balance?.quantity;
      if (typeof q !== "string") continue;
      out.push(`${label(b)}: ${fmt(amt(q), 8)} ${sym(q)}`);
    }
  return out;
}

export interface Plan { id: number; price: ExtAsset; days: number; active: number | boolean }
/** WAX plans are ids 1..3, USDT plans 11..13 (id + 10). */
export function planPrices(plans: Plan[], id: number): { wax?: number; usdt?: number } {
  const w = plans.find((p) => Number(p.id) === id && p.active);
  const u = plans.find((p) => Number(p.id) === id + 10 && p.active);
  return { wax: w ? amt(w.price.quantity) : undefined, usdt: u ? amt(u.price.quantity) : undefined };
}

/** Alcor fee is in hundredths of a bip: 3000 -> 0.3 (%). */
export const feePct = (fee: number) => fee / 10000;

/** TVL: Alcor's figure if set, else LEEF side × 2 (full-range position ≈ equal value each side). */
export function tvl(tvlUSD: number, leefQty: number, leefUsd: number): { usd: number; estimate: boolean } {
  if (tvlUSD > 0) return { usd: tvlUSD, estimate: false };
  return { usd: leefUsd > 0 ? leefQty * leefUsd * 2 : 0, estimate: true };
}

export interface Tokenomics { issued: number; max: number; mintable: number; issuedPct: number; lockedPctMax: number; lockedPctIssued: number; other: number }
export function tokenomics(issued: number, max: number, inPool: number, airdrop: number): Tokenomics {
  return {
    issued, max, mintable: Math.max(0, max - issued),
    issuedPct: max ? (issued / max) * 100 : 0,
    lockedPctMax: max ? (inPool / max) * 100 : 0,
    lockedPctIssued: issued ? (inPool / issued) * 100 : 0,
    other: Math.max(0, issued - inPool - airdrop),
  };
}

/** Share of revenue going to liquidity buckets (satlp + leeflp), in %. */
export function lpShare(splits: { bucket: string; bps: number }[]): number {
  return splits.filter((s) => s.bucket === "satlp" || s.bucket === "leeflp").reduce((a, s) => a + s.bps, 0) / 100;
}

export interface PoolTok { quantity: number; symbol: string; contract: string }
export interface SatPoolRow { id: number; pair: string; fee: number; sat: number; other: number; otherSym: string }
/** Official wallets that may hold project SAT LP positions. */
export const OFFICIAL_LP_ACCOUNTS = ["smartafees11", "smart.ass", "smartatrader"] as const;
/** Every Alcor pool that has SAT (by contract, not ticker) on either side, biggest SAT reserve first. */
export function satPools(pools: { id: number; fee: number; tokenA: PoolTok; tokenB: PoolTok }[], satContract: string): SatPoolRow[] {
  return pools
    .filter((p) => p.tokenA.contract === satContract || p.tokenB.contract === satContract)
    .map((p) => {
      const satIsA = p.tokenA.contract === satContract;
      const s = satIsA ? p.tokenA : p.tokenB, o = satIsA ? p.tokenB : p.tokenA;
      return { id: Number(p.id), pair: `SAT/${o.symbol}`, fee: p.fee, sat: Number(s.quantity), other: Number(o.quantity), otherSym: o.symbol };
    })
    .sort((a, b) => b.sat - a.sat);
}

export interface LpPositionInput {
  id: number | string;
  owner?: string;
  pool?: number | string;
  isLocked?: boolean;
  lockedUntil?: number | string | null;
  amountA?: string;
  amountB?: string;
  closed?: boolean;
}
export interface OfficialSatLpPosition {
  id: number;
  owner: string;
  pool: number;
  pair: string;
  sat: number;
}
export interface OfficialLockedSatLp extends OfficialSatLpPosition {
  unlockTime: number;
}
export interface AlcorLockRow { pos_id: number; unlockTime: number }

export function satAmountFromPosition(amountA?: string, amountB?: string): number {
  for (const q of [amountA, amountB]) {
    if (q && sym(q) === "SAT") return amt(q);
  }
  return 0;
}

export function hasSatAsset(amountA?: string, amountB?: string): boolean {
  return [amountA, amountB].some((q) => !!q && sym(q) === "SAT");
}

export function satPairFromPosition(amountA?: string, amountB?: string): string {
  const other = [amountA, amountB].map((q) => (q ? sym(q) : "")).find((s) => s && s !== "SAT");
  return other ? `SAT/${other}` : "SAT";
}

/** Open SAT@sattoken1111 positions on official LP accounts (including 13234 and 13238). */
export function collectOfficialSatLpPositions(accounts: { owner: string; positions: LpPositionInput[] }[]): OfficialSatLpPosition[] {
  const out: OfficialSatLpPosition[] = [];
  const seen = new Set<number>();
  for (const { owner, positions } of accounts) {
    for (const p of positions) {
      const id = Number(p.id);
      const pool = Number(p.pool);
      if (!Number.isFinite(id) || p.closed) continue;
      if (!Number.isFinite(pool)) continue;
      if (!hasSatAsset(p.amountA, p.amountB)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        owner: (p.owner && String(p.owner)) || owner,
        pool,
        pair: satPairFromPosition(p.amountA, p.amountB),
        sat: satAmountFromPosition(p.amountA, p.amountB),
      });
    }
  }
  return out;
}

function unlockTimeOf(p: LpPositionInput, locks: Map<number, number>): number {
  const id = Number(p.id);
  if (locks.has(id)) return Number(locks.get(id));
  const until = p.lockedUntil == null || p.lockedUntil === "" ? NaN : Number(p.lockedUntil);
  return Number.isFinite(until) ? until : 0;
}

function isCurrentlyLocked(p: LpPositionInput, unlockTime: number, nowSec: number): boolean {
  if (unlockTime > nowSec) return true;
  return !!p.isLocked && unlockTime === 0;
}

/** Official SAT LP positions that are locked now, using Alcor isLocked/lockedUntil and swap.alcor locks. */
export function officialLockedSatLps(
  accounts: { owner: string; positions: LpPositionInput[] }[],
  locks: AlcorLockRow[] = [],
  nowSec = Date.now() / 1000,
): OfficialLockedSatLp[] {
  const lockMap = new Map<number, number>();
  for (const l of locks) {
    const id = Number(l.pos_id);
    const until = Number(l.unlockTime);
    if (Number.isFinite(id) && Number.isFinite(until)) lockMap.set(id, until);
  }
  const out: OfficialLockedSatLp[] = [];
  const sat = collectOfficialSatLpPositions(accounts);
  const byId = new Map<number, LpPositionInput>();
  for (const { positions } of accounts) {
    for (const p of positions) byId.set(Number(p.id), p);
  }
  for (const row of sat) {
    const raw = byId.get(row.id);
    if (!raw) continue;
    const unlockTime = unlockTimeOf(raw, lockMap);
    if (!isCurrentlyLocked(raw, unlockTime, nowSec)) continue;
    out.push({ ...row, unlockTime });
  }
  return out.sort((a, b) => b.sat - a.sat || a.id - b.id);
}

/** Position 153128 (or any id) only if it is still an open, currently locked official SAT LP. */
export function pickLockedPosition(
  accounts: { owner: string; positions: LpPositionInput[] }[],
  locked: OfficialLockedSatLp[],
  id: number,
  owner: string,
): LpPositionInput | undefined {
  const lock = locked.find((r) => r.id === id && r.owner === owner);
  if (!lock) return undefined;
  const pos = accounts.find((a) => a.owner === owner)?.positions.find((p) => Number(p.id) === id);
  if (!pos || pos.closed) return undefined;
  return { ...pos, owner, isLocked: true, lockedUntil: lock.unlockTime };
}

export function lockedSatTotal(rows: { sat: number }[]): number {
  return rows.reduce((a, r) => a + r.sat, 0);
}

export const AIRDROP_MEMO_PREFIX = "SATDROP:20261108:v2:";
export const AIRDROP_FROM = "smartaadmin1";
export const SAT_CONTRACT = "sattoken1111";
export const AIRDROP_PAGE_SIZE = 25;
const WAX_NAME = /^[a-z1-5.]{1,13}$/;
const TX_ID = /^[0-9a-f]{64}$/i;

export const isWaxName = (s: string) => WAX_NAME.test(s);
export const isTxId = (s: string) => TX_ID.test(s);

export interface AirdropTransfer {
  trxId: string;
  to: string;
  quantity: number;
  memo: string;
  timestamp: string;
  blockNum: number;
  globalSequence: string;
}

const rec = (v: unknown): Row | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : undefined;

/**
 * Irreversible SAT transfers from smartaadmin1 whose memo starts with SATDROP:20261108:v2:.
 * If `lib` is set, keep only block_num <= last irreversible block. If not, keep only
 * actions explicitly marked irreversible (Hyperion often omits that field).
 */
export function parseAirdropTransfers(actions: unknown, lib?: number): AirdropTransfer[] {
  if (!Array.isArray(actions)) return [];
  const out: AirdropTransfer[] = [];
  for (const raw of actions) {
    const a = rec(raw);
    if (!a || a.irreversible === false) continue;
    const blockNum = Number(a.block_num);
    if (!Number.isFinite(blockNum)) continue;
    if (typeof lib === "number") { if (blockNum > lib) continue; }
    else if (a.irreversible !== true) continue;
    const act = rec(a.act);
    if (!act || act.account !== SAT_CONTRACT || act.name !== "transfer") continue;
    const data = rec(act.data);
    if (!data || data.from !== AIRDROP_FROM) continue;
    if (typeof data.to !== "string" || !data.to) continue;
    if (typeof data.memo !== "string" || !data.memo.startsWith(AIRDROP_MEMO_PREFIX)) continue;
    if (typeof data.quantity !== "string" || sym(data.quantity) !== "SAT") continue;
    const quantity = amt(data.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    if (typeof a.trx_id !== "string" || !a.trx_id) continue;
    const timestamp = typeof a.timestamp === "string" ? a.timestamp
      : typeof a["@timestamp"] === "string" ? (a["@timestamp"] as string) : "";
    const gs = a.global_sequence;
    const globalSequence = typeof gs === "number" || typeof gs === "string"
      ? String(gs) : `${a.trx_id}:${data.to}:${data.quantity}`;
    out.push({ trxId: a.trx_id, to: data.to, quantity, memo: data.memo, timestamp, blockNum, globalSequence });
  }
  return out;
}

export function dedupeAirdropTransfers(rows: AirdropTransfer[]): AirdropTransfer[] {
  const seen = new Set<string>();
  const out: AirdropTransfer[] = [];
  for (const r of rows) {
    if (seen.has(r.globalSequence)) continue;
    seen.add(r.globalSequence);
    out.push(r);
  }
  return out;
}

export function sortAirdropTransfers(rows: AirdropTransfer[]): AirdropTransfer[] {
  return [...rows].sort((a, b) => b.quantity - a.quantity || a.to.localeCompare(b.to) || a.blockNum - b.blockNum);
}

export interface AirdropSummary { total: number; recipients: number; txs: number; transfers: number }

export function summarizeAirdrop(rows: AirdropTransfer[]): AirdropSummary {
  const recips = new Set<string>();
  const txs = new Set<string>();
  let units = 0;
  for (const r of rows) {
    recips.add(r.to);
    txs.add(r.trxId);
    units += Math.round(r.quantity * 10_000);
  }
  return { total: units / 10_000, recipients: recips.size, txs: txs.size, transfers: rows.length };
}

export function paginateAirdrop<T>(rows: T[], page: number, size: number): { items: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size) || 1);
  const p = Math.min(Math.max(1, page), pages);
  return { items: rows.slice((p - 1) * size, p * size), page: p, pages };
}

const NEWTAB_HTML = '<span class="sr-only"> (opens in a new tab)</span>';

/** Escaped HTML rows for the airdrop table. Account/tx links only when the id is a safe WAX/hex value. */
export function airdropTableHtml(rows: AirdropTransfer[]): string {
  if (!rows.length) return `<tr><td colspan="3">No matching irreversible transfers</td></tr>`;
  return rows.map((r) => {
    const toCell = isWaxName(r.to)
      ? `<a href="https://waxblock.io/account/${encodeURIComponent(r.to)}" target="_blank" rel="noopener">${esc(r.to)}${NEWTAB_HTML}</a>`
      : esc(r.to);
    const short = r.trxId.slice(0, 8);
    const txCell = isTxId(r.trxId)
      ? `<a href="https://waxblock.io/transaction/${encodeURIComponent(r.trxId)}" target="_blank" rel="noopener"><code>${esc(short)}…</code>${NEWTAB_HTML}</a>`
      : esc(short);
    return `<tr><td>${toCell}</td><td class="r">${esc(fmt(r.quantity, 4))}</td><td>${txCell}</td></tr>`;
  }).join("");
}

/** Stake account (live since 14 Nov 2026). Production wasm must match before any UI treats it as live. */
export const STAKE_ACCOUNT = "smartastake1";
export const STAKE_AIRDROP_ACCOUNT = "smartadrop11";
export const STAKE_CODE_SHA256 = "557f65faa57a6cdfa500f3ae218fd45db6009314ba399ae55e16e7a90a9c3d79";
export const STAKE_SCALE = 10n ** 18n;
const STAKE_HASH = /^[0-9a-f]{64}$/;

export type StakeMemo = "stake" | "reward" | "reject";

/** stake / empty memo stakes. reward always funds the pot. Any other memo is a reward only from an allowlisted funder. */
export function classifyStakeMemo(memo: string, fromIsFunder: boolean): StakeMemo {
  if (memo === "stake" || memo === "") return "stake";
  if (memo === "reward" || fromIsFunder) return "reward";
  return "reject";
}

/** Accumulator increase. Zero stake holds the transfer instead of dividing by zero. Truncates toward zero. */
export function accIncrease(incoming: bigint, totalStaked: bigint): bigint {
  if (incoming < 0n || totalStaked < 0n) throw new Error("negative");
  if (totalStaked === 0n || incoming === 0n) return 0n;
  return (incoming * STAKE_SCALE) / totalStaked;
}

/** Lazy pending reward for one staker. Dust stays in the pot because this truncates. */
export function pendingReward(amount: bigint, acc: bigint, paid: bigint): bigint {
  if (amount <= 0n || acc <= paid) return 0n;
  return (amount * (acc - paid)) / STAKE_SCALE;
}

export function quorumReached(forVotes: bigint, againstVotes: bigint, snapshot: bigint, quorumBps: number): boolean {
  if (snapshot < 0n || quorumBps < 0) return false;
  const cast = forVotes + againstVotes;
  return cast * 10000n >= snapshot * BigInt(quorumBps);
}

export function approvalReached(forVotes: bigint, againstVotes: bigint, approvalBps: number): boolean {
  const cast = forVotes + againstVotes;
  return cast > 0n && forVotes * 10000n >= cast * BigInt(approvalBps);
}

/** At most `capBps` of the fund's staked balance (2500 = 25%). */
export function airdropWithinCap(amount: bigint, fundStaked: bigint, capBps = 2500): boolean {
  return amount > 0n && fundStaked > 0n && amount * 10000n <= fundStaked * BigInt(capBps);
}

export function splitError(bps: readonly number[]): string | null {
  if (bps.length !== 5 || bps.some((b) => !Number.isInteger(b))) return "split len";
  if (bps.some((b) => b < 0 || b > 5000)) return "split each";
  if (bps.reduce((a, b) => a + b, 0) !== 10000) return "split sum";
  const [satlp, , ops, rewards] = bps;
  if (satlp < 1000) return "satlp min";
  if (ops > 4000) return "ops max";
  if (rewards < 500) return "rewards min";
  return null;
}

export function limitsError(maxIn: number, daily: number): string | null {
  if (!Number.isInteger(maxIn) || maxIn < 50 || maxIn > 500) return "max_in bounds";
  if (!Number.isInteger(daily) || daily < 100 || daily > 2000) return "daily bounds";
  if (maxIn > daily) return "max_in>daily";
  return null;
}

export const STAKE_BOUNDS: readonly [string, string, string][] = [
  ["setsplit", "satlp, leeflp, ops, rewards, reserve", "Sum 10000. Each 0–5000. satlp at least 1000. ops at most 4000. rewards at least 500."],
  ["setlimits", "Per-action cap and daily cap", "Max in 50–500. Daily 100–2000. Max in cannot exceed daily. Lock length is not a vote."],
  ["setcooldown", "Unstake cooldown", "Inside the min and max set at init. Hard ceiling 365 days."],
  ["setsatlps", "Bot SAT LP fee share", "1000–8000 bps. Stored on the stake contract, not on smartatrader."],
  ["setbuyback", "Bot buyback share", "0–5000 bps. Stored on the stake contract, not on smartatrader."],
  ["setrparams", "Stored rate and period", "Rate at most 1000000. Period at least 1 day if the rate is above 0. Not a drip."],
  ["delnovote", "Remove one novote account", "The airdrop fund stays novote."],
  ["airdrop", "Merkle drop from the fund", "At most 25% of the fund's stake. At least 7 days to vote and 48 hours of timelock. At most one execute per 30 days."],
];

export const STAKE_BLOCKED = ["setbot", "setfeercpt", "setpool", "settoken", "setswap", "setdest", "setplan", "setcode", "mint"] as const;

export function stakeBoundsHtml(rows: readonly [string, string, string][] = STAKE_BOUNDS): string {
  return rows.map(([kind, sets, bound]) => `<tr><td><code>${esc(kind)}</code></td><td>${esc(sets)}</td><td>${esc(bound)}</td></tr>`).join("");
}

/** What to tell a reader given get_code_hash. */
export function stakeCodeNote(codeHash: string | null | undefined): string {
  const hex = (codeHash ?? "").trim().toLowerCase().replace(/^0x/, "");
  if (!STAKE_HASH.test(hex)) {
    return "Not on WAX. smartastake1 has not been created. Do not send SAT anywhere to stake.";
  }
  if (/^0+$/.test(hex)) {
    return "smartastake1 exists on WAX but has no contract code yet. Staking is not live. Do not send SAT to it.";
  }
  if (hex === STAKE_CODE_SHA256) {
    return "On-chain code matches the published production wasm. The contract is still unaudited.";
  }
  return "An account named smartastake1 has code that does not match the published source. Do not use it.";
}



export const WAX_CHAIN_ID = "1064487b3cd1a897ce03ae5b6a865651747e2e152090f99c1d19d44e01aea5a4";
/** Preferred get_code_hash hosts for the signing gate, tried in this order. */
export const STAKE_HASH_NODES = [
  "https://wax.greymass.com",
  "https://api.waxsweden.org",
  "https://wax.eosphere.io",
  "https://wax.pink.gg",
] as const;
/** Dashboard RPC quorum: greymass first, then public WAX fallbacks. */
export const WAX_RPC_NODES = [
  "https://wax.greymass.com",
  "https://wax.pink.gg",
  "https://api.waxsweden.org",
  "https://wax.eosphere.io",
  "https://wax.eosdac.io",
] as const;
export const SAT_PRECISION = 4;
export const SAT_UNITS = 10n ** BigInt(SAT_PRECISION);
export const CPH_TZ = "Europe/Copenhagen";

/** Chain JSON may give int64/uint64 as a number or a decimal string. */
export function toInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || !Number.isInteger(v)) throw new Error("int");
    return BigInt(v);
  }
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  throw new Error("int");
}

/** Reconstruct the 1e18-scale reward-per-token accumulator from the split uint64 words. */
export function join128(hi: unknown, lo: unknown): bigint {
  return (toInt(hi) << 64n) + toInt(lo);
}

export interface StakeAccrual {
  amount: unknown;
  paid_hi: unknown;
  paid_lo: unknown;
  pending_rewards: unknown;
}

export interface RewardAcc {
  rpt_hi: unknown;
  rpt_lo: unknown;
}

/**
 * Claimable SAT in smallest units. Mirrors smartastake::settle:
 * pending_rewards + amount * (rpt - paid) / 1e18, truncated toward zero.
 * The stored pending_rewards field is stale until the next settle; this
 * recomputes the unpaid increment. Does not apply flush() of
 * reward_pending_undistributed — claim() also does not.
 */
export function claimableUnits(stake: StakeAccrual, acc: RewardAcc): bigint {
  const pending = toInt(stake.pending_rewards);
  const owed = pendingReward(toInt(stake.amount), join128(acc.rpt_hi, acc.rpt_lo), join128(stake.paid_hi, stake.paid_lo));
  return pending + owed;
}

export function normalizeCodeHash(hash: string | null | undefined): string {
  return (hash ?? "").trim().toLowerCase().replace(/^0x/, "");
}

export function stakeCodeLive(codeHash: string | null | undefined): boolean {
  const hex = normalizeCodeHash(codeHash);
  return STAKE_HASH.test(hex) && hex === STAKE_CODE_SHA256;
}

/**
 * Signing is allowed only when at least two RPC nodes agree on the hash,
 * that hash equals the published production wasm, and the contract is inited.
 */
export function signingAllowed(codeHash: string | null | undefined, agreed: number, inited: boolean): boolean {
  return agreed >= 2 && inited && stakeCodeLive(codeHash);
}

/** Chain quantity string (no thousands separators): "1234.5678 SAT". */
export function satQuantity(units: bigint): string {
  return `${formatSatRaw(units)} SAT`;
}

export function formatSatRaw(units: bigint): string {
  const sign = units < 0n ? "-" : "";
  const n = units < 0n ? -units : units;
  return `${sign}${n / SAT_UNITS}.${(n % SAT_UNITS).toString().padStart(SAT_PRECISION, "0")}`;
}

/** Display SAT with thousands separators and exactly 4 decimals. */
export function formatSat(units: bigint): string {
  const sign = units < 0n ? "-" : "";
  const n = units < 0n ? -units : units;
  const whole = (n / SAT_UNITS).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${whole}.${(n % SAT_UNITS).toString().padStart(SAT_PRECISION, "0")}`;
}

/** Parse a user-typed SAT amount (up to 4 decimals) into smallest units. */
export function parseSatInput(s: string): bigint | null {
  const t = s.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,4})?$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  return BigInt(w) * SAT_UNITS + BigInt(f.padEnd(SAT_PRECISION, "0"));
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const s = Math.ceil(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function formatCph(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString("en-GB", {
    timeZone: CPH_TZ,
    dateStyle: "medium",
    timeStyle: "short",
    timeZoneName: "short",
  });
}

/** Share of the pool as a percent with 2 decimals, truncated. */
export function poolSharePct(amount: bigint, total: bigint): string {
  if (amount <= 0n || total <= 0n) return "0.00%";
  const hundredths = (amount * 10000n) / total;
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}%`;
}

export interface StakeTransferAction {
  account: string;
  name: "transfer";
  data: { from: string; to: string; quantity: string; memo: "stake" };
}

export interface UnstakeAction {
  account: string;
  name: "unstake";
  data: { owner: string; amount: string };
}

export interface OwnerAction {
  account: string;
  name: "claim" | "withdraw";
  data: { owner: string };
}

export interface CompoundAction {
  account: string;
  name: "compound";
  data: { account: string };
}

/** Live ABI `smartastake1::compound` — permissionless, airdrop fund only. */
export function compoundAction(account: string): CompoundAction {
  return { account: STAKE_ACCOUNT, name: "compound", data: { account } };
}

/** Regular stakers compound by claiming then restaking in one tx (compound action rejects non-fund accounts). */
export function stakerCompoundActions(owner: string, units: bigint): [OwnerAction, StakeTransferAction] {
  if (units <= 0n) throw new Error("amount");
  return [claimAction(owner), stakeTransferAction(owner, units)];
}

export function stakeTransferAction(from: string, units: bigint): StakeTransferAction {
  if (units <= 0n) throw new Error("amount");
  return { account: SAT_CONTRACT, name: "transfer", data: { from, to: STAKE_ACCOUNT, quantity: satQuantity(units), memo: "stake" } };
}

export function unstakeAction(owner: string, units: bigint): UnstakeAction {
  if (units <= 0n) throw new Error("amount");
  return { account: STAKE_ACCOUNT, name: "unstake", data: { owner, amount: units.toString() } };
}

export function claimAction(owner: string): OwnerAction {
  return { account: STAKE_ACCOUNT, name: "claim", data: { owner } };
}

export function withdrawAction(owner: string): OwnerAction {
  return { account: STAKE_ACCOUNT, name: "withdraw", data: { owner } };
}

export function canUnstake(opts: { amount: bigint; nowSec: number; voteLockUntil: number; isAirdrop: boolean }): boolean {
  return !opts.isAirdrop && opts.amount > 0n && opts.nowSec >= opts.voteLockUntil;
}

export function canWithdraw(opts: { cooling: bigint; nowSec: number; ready: number; isAirdrop: boolean }): boolean {
  return !opts.isAirdrop && opts.cooling > 0n && opts.nowSec >= opts.ready;
}

export function canClaim(opts: { claimable: bigint; isAirdrop: boolean }): boolean {
  return !opts.isAirdrop && opts.claimable > 0n;
}

export function canCompound(opts: { claimable: bigint; isAirdrop: boolean }): boolean {
  return canClaim(opts);
}

/** Permissionless `compound` on the airdrop fund when it has claimable rewards. */
export function canCompoundAirdrop(opts: { claimable: bigint; isAirdrop: boolean }): boolean {
  return opts.isAirdrop && opts.claimable > 0n;
}

/** Official public SAT accounts that may be named in the UI. Everything else is "Private staker". */
export const OFFICIAL_PUBLIC_ACCOUNTS = new Set([
  "sattoken1111",
  "smartavest11",
  "smartastake1",
  "smartadrop11",
  "smartatrader",
  "smartafees11",
  "smartaadmin1",
  "smartabot111",
  "smart.ass",
]);

export function isOfficialPublicAccount(name: string): boolean {
  return OFFICIAL_PUBLIC_ACCOUNTS.has(name);
}

/** Never print personal wallets. Official SAT accounts stay named; others become "Private staker". */
export function stakeDisplayName(owner: string): { official: boolean; label: string } {
  if (isOfficialPublicAccount(owner)) return { official: true, label: owner };
  return { official: false, label: "Private staker" };
}

export interface RankedStaker {
  owner: string;
  amount: bigint;
  official: boolean;
  label: string;
  share: string;
}

export function rankStakers(
  rows: { owner: string; amount: bigint }[],
  totalVotable: bigint,
  opts: { limit?: number; novote?: Iterable<string> } = {},
): RankedStaker[] {
  const limit = opts.limit ?? 8;
  const novote = new Set(opts.novote ?? []);
  return [...rows]
    .filter((r) => r.amount > 0n && !novote.has(r.owner))
    .sort((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : a.owner.localeCompare(b.owner)))
    .slice(0, limit)
    .map((r) => {
      const { official, label } = stakeDisplayName(r.owner);
      return { owner: official ? r.owner : "", amount: r.amount, official, label, share: poolSharePct(r.amount, totalVotable) };
    });
}

export interface VestStream {
  id: number;
  beneficiary: string;
  category: string;
  total: bigint;
  claimed: bigint;
  start: number;
  cliff_secs: number;
  duration_secs: number;
}

export interface VestProgress {
  vested: bigint;
  claimed: bigint;
  remaining: bigint;
  claimable: bigint;
  pctVested: number;
  pctClaimed: number;
  cliffEnds: number;
  streamEnds: number;
  inCliff: boolean;
  done: boolean;
}

/** Linear vest after an optional cliff. Mirrors smartavest: floor(total * elapsed / duration). */
export function vestProgress(s: VestStream, nowSec: number): VestProgress {
  const cliffEnds = s.start + s.cliff_secs;
  const streamEnds = cliffEnds + s.duration_secs;
  let vested = 0n;
  if (nowSec >= streamEnds) vested = s.total;
  else if (nowSec > cliffEnds && s.duration_secs > 0) {
    vested = (s.total * BigInt(nowSec - cliffEnds)) / BigInt(s.duration_secs);
    if (vested > s.total) vested = s.total;
  }
  const remaining = s.total > s.claimed ? s.total - s.claimed : 0n;
  const claimable = vested > s.claimed ? vested - s.claimed : 0n;
  const pct = (n: bigint) => (s.total > 0n ? Number((n * 10000n) / s.total) / 100 : 0);
  return {
    vested,
    claimed: s.claimed,
    remaining,
    claimable,
    pctVested: pct(vested),
    pctClaimed: pct(s.claimed),
    cliffEnds,
    streamEnds,
    inCliff: nowSec < cliffEnds,
    done: nowSec >= streamEnds,
  };
}

export function parseVestStream(row: Row): VestStream | null {
  try {
    return {
      id: Number(row.id ?? 0),
      beneficiary: String(row.beneficiary ?? ""),
      category: String(row.category ?? ""),
      total: toInt(row.total ?? 0),
      claimed: toInt(row.claimed ?? 0),
      start: Number(row.start ?? 0),
      cliff_secs: Number(row.cliff_secs ?? 0),
      duration_secs: Number(row.duration_secs ?? 0),
    };
  } catch {
    return null;
  }
}

const YEAR_SECS = 31_557_600n; // 365.25 days

/** SAT units the stream would release in one year at its linear rate. */
export function vestAnnualUnits(total: bigint, durationSecs: number): bigint {
  if (durationSecs <= 0 || total <= 0n) return 0n;
  return (total * YEAR_SECS) / BigInt(durationSecs);
}

/** Estimated APR percent (1 decimal, truncated) from an annual SAT unit flow over total staked. */
export function estimatedAprPct(annualUnits: bigint, totalStaked: bigint): number {
  if (annualUnits <= 0n || totalStaked <= 0n) return 0;
  return Number((annualUnits * 1000n) / totalStaked) / 10;
}

export const CORE_HASH_ACCOUNTS = [
  "sattoken1111",
  "smartatrader",
  "smartastake1",
  "smartavest11",
  "smartadrop11",
  "smartafees11",
  "smartaadmin1",
  "smartabot111",
] as const;

export function shortHash(hex: string | null | undefined): string {
  const h = normalizeCodeHash(hex);
  if (!h || /^0+$/.test(h)) return "";
  if (h.length < 16) return h;
  return `${h.slice(0, 8)}…${h.slice(-8)}`;
}

export type CodeHashKind = "code" | "empty" | "missing";

export function codeHashKind(hex: string | null | undefined): CodeHashKind {
  const h = normalizeCodeHash(hex);
  if (!STAKE_HASH.test(h)) return "missing";
  if (/^0+$/.test(h)) return "empty";
  return "code";
}

export const FLYWHEEL_SPLIT_ORDER = ["satlp", "leeflp", "ops", "rewards", "reserve"] as const;

export const BUCKET_PLAIN: Record<string, string> = {
  satlp: "Deepens SAT liquidity on Alcor. LP is locked so it cannot be pulled.",
  leeflp: "Deepens LEEF liquidity on Alcor. Same lock rules.",
  ops: "Pays CPU, RAM, and hosting so the trader keeps running.",
  rewards: "Paid to stakers through rewardpay into smartastake1.",
  reserve: "Held back for shocks. Not spent on day-to-day ops.",
};

export interface LivePlanRow {
  id: number;
  title: string;
  days: number;
  wax?: number;
  usdt?: number;
  stars: string;
  unlocks: string;
  active: boolean;
}

const PLAN_COPY: Record<number, { title: string; stars: string; unlocks: string }> = {
  1: { title: "Basic", stars: "75", unlocks: "2-pool arbitrage, 50 WAX per trade, hourly report" },
  2: { title: "Pro", stars: "150", unlocks: "3-pool routes, 150 WAX per trade, reserved slots" },
  3: { title: "Pro year", stars: "1,500", unlocks: "Pro for a year at 10 months' price" },
};

export function livePlanRows(plans: Plan[]): LivePlanRow[] {
  return [1, 2, 3].map((id) => {
    const copy = PLAN_COPY[id];
    const { wax, usdt } = planPrices(plans, id);
    const waxRow = plans.find((p) => Number(p.id) === id);
    const days = Number(waxRow?.days ?? (id === 3 ? 365 : 30));
    const active = !!(waxRow?.active || plans.find((p) => Number(p.id) === id + 10)?.active);
    return {
      id,
      title: `${copy.title}, ${days} days`,
      days,
      wax,
      usdt,
      stars: copy.stars,
      unlocks: copy.unlocks,
      active,
    };
  });
}

export function waxblockAccount(name: string): string {
  return `https://waxblock.io/account/${encodeURIComponent(name)}`;
}

export function splitPctMap(splits: { bucket: string; bps: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of splits) out[s.bucket] = s.bps / 100;
  return out;
}
