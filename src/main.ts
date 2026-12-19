import { classifyDataQuality, nextRefreshDelayMs, recordLastGoodRefresh, SAT_REFRESH_INTERVAL_MS } from "./status";
import {
  amt, airdropTableHtml, AIRDROP_FROM, AIRDROP_PAGE_SIZE, bucketLines, BUCKET_PLAIN, codeHashKind,
  collectOfficialSatLpPositions, CORE_HASH_ACCOUNTS, dec, dedupeAirdropTransfers, esc, estimatedAprPct,
  feePct, fmt, formatSat, FLYWHEEL_SPLIT_ORDER, isOfficialPublicAccount,   livePlanRows, lockedSatTotal,
  lpShare, officialLockedSatLps, OFFICIAL_LP_ACCOUNTS, paginateAirdrop, parseAirdropTransfers, parseVestStream,
  pickLockedPosition,
  quorum, rankStakers, SAT_CONTRACT, satPools, shortHash, sortAirdropTransfers, splitPctMap,
  STAKE_ACCOUNT, STAKE_AIRDROP_ACCOUNT, STAKE_BLOCKED, STAKE_CODE_SHA256, stakeBoundsHtml, summarizeAirdrop,
  toInt, tokenomics, tvl, usd, vestAnnualUnits, vestProgress, waxblockAccount, WAX_RPC_NODES,
  type AirdropTransfer, type AlcorLockRow, type BucketRow, type LpPositionInput, type OfficialLockedSatLp,
  type Plan, type Row,
} from "./lib";

const NODES = [...WAX_RPC_NODES];
// Hyperion history (same CSP hosts). greymass has no /v2/history; aloha 403s it. Prefer sweden (limit 1000), then eosdac, then eosphere.
const HISTORY_NODES = ["https://api.waxsweden.org", "https://wax.eosdac.io", "https://wax.eosphere.io"];
const ALCOR = "https://wax.alcor.exchange/api/v2";
const POOL = 12905;
const AIRDROP_BUDGET = 10_000_000; // SAT issued to smartaadmin1 for the airdrop (tx cde3ce9c…)
const SAT = SAT_CONTRACT;
const REFRESH_MS = SAT_REFRESH_INTERVAL_MS;
let lastGoodLoadAt = 0;
let lastAttemptAt = 0;
let lastLoadErrors: string[] = [];
let lastLoadSingleSource = false;
let refreshInFlight = false;
let degradedRefreshStreak = 0;
let nextRefreshMs = REFRESH_MS;
const TIMEOUT_MS = 6000;
const HISTORY_TIMEOUT_MS = 15_000;
const HISTORY_PAGE = 100;
const HISTORY_MAX = 2000;

let singleSource = false;
const deadNodes = new Set<string>();

function markDead(node: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b420\b|\b429\b/.test(msg)) deadNodes.add(node);
}

async function withTimeout(url: string, init?: RequestInit, ms = TIMEOUT_MS): Promise<Response> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const headers = new Headers(init?.headers);
    if ((init?.method ?? "GET").toUpperCase() === "POST" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const r = await fetch(url, { ...init, headers, signal: c.signal });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return r;
  } finally { clearTimeout(t); }
}

async function rpc<T>(path: string, body: unknown): Promise<T> {
  const live = NODES.filter((n) => !deadNodes.has(n));
  const ask = async (n: string) => {
    try {
      const r = await withTimeout(n + path, { method: "POST", body: JSON.stringify(body) });
      return r.json() as Promise<T>;
    } catch (e) {
      markDead(n, e);
      throw e;
    }
  };
  const q = await quorum<T>(live.length ? live : NODES, ask);
  if (q.agreed < 2) singleSource = true;
  return q.value;
}

/** One node, then fallbacks — for bulk telemetry so we do not rate-limit greymass. */
async function rpcFirst<T>(path: string, body: unknown): Promise<T> {
  let lastErr: unknown = new Error("no nodes");
  const order = [...NODES.filter((n) => !deadNodes.has(n)), ...NODES.filter((n) => deadNodes.has(n))];
  for (const n of order) {
    try {
      const r = await withTimeout(n + path, { method: "POST", body: JSON.stringify(body) });
      return r.json() as Promise<T>;
    } catch (e) {
      markDead(n, e);
      lastErr = e;
    }
  }
  throw lastErr;
}

const rows = (code: string, table: string, scope = code, extra: Row = {}) =>
  rpcFirst<{ rows: Row[] }>("/v1/chain/get_table_rows", { code, scope, table, json: true, limit: 100, ...extra }).then((r) => r.rows);

async function allRows(code: string, table: string, scope = code): Promise<Row[]> {
  const out: Row[] = [];
  let next: string | undefined;
  for (let i = 0; i < 30; i++) {
    const body: Row = { code, scope, table, json: true, limit: 1000 };
    if (next) body.lower_bound = next;
    const r = await rpcFirst<{ rows: Row[]; more?: boolean; next_key?: string }>("/v1/chain/get_table_rows", body);
    const batch = Array.isArray(r.rows) ? r.rows : [];
    if (next && batch.length && out.length) {
      const first = batch[0];
      const prev = out[out.length - 1];
      if (canonish(first) === canonish(prev)) batch.shift();
    }
    out.push(...batch);
    if (!r.more || !r.next_key || !batch.length) break;
    next = String(r.next_key);
  }
  return out;
}

function canonish(v: unknown): string {
  try { return JSON.stringify(v); } catch { return ""; }
}
const bal = (account: string) =>
  rpcFirst<string[]>("/v1/chain/get_currency_balance", { code: "sattoken1111", account, symbol: "SAT" }).then((b) => (b[0] ? amt(b[0]) : 0));
const alcor = <T>(p: string) => withTimeout(ALCOR + p).then((r) => r.json() as Promise<T>);

const set = (k: string, v: string) => document.querySelectorAll<HTMLElement>(`[data-k="${k}"]`).forEach((e) => (e.textContent = v));
const setId = (id: string, v: string) => {
  const el = document.getElementById(id);
  if (el) el.textContent = v;
};

function renderDataStatus(announce = false) {
  const status = document.getElementById("status");
  if (!status) return;
  const announcement = document.getElementById("status-announcement");
  const now = Date.now();
  const ageMs = lastGoodLoadAt > 0 ? now - lastGoodLoadAt : null;
  const quality = classifyDataQuality(ageMs, lastLoadErrors.length > 0, lastLoadSingleSource);
  const labels = {
    loading: "CONNECTING",
    live: "LIVE",
    limited: "LIMITED SOURCE",
    partial: "PARTIAL",
    stale: "STALE",
  } as const;
  const detail = lastLoadErrors.length
    ? ` · failed: ${lastLoadErrors.join(", ")}`
    : lastLoadSingleSource
      ? " · at least one WAX read had only single-node confirmation"
      : " · WAX RPC + Alcor (display) · 2-node quorum for signing";
  const ageText = ageMs == null
    ? lastAttemptAt > 0 ? " · no complete refresh has succeeded yet" : ""
    : ` · last complete update ${new Date(lastGoodLoadAt).toLocaleTimeString()} · ${Math.max(0, Math.floor(ageMs / 1_000))}s ago`;
  const nextText = lastAttemptAt > 0
    ? ` · next refresh in ${Math.max(0, Math.ceil((lastAttemptAt + nextRefreshMs - now) / 1_000))}s`
    : "";
  const refreshingText = refreshInFlight ? " · refreshing" : "";
  status.className = quality === "live" ? "status" : quality === "partial" ? "status err" : "status warn";
  status.textContent = `${labels[quality]}${ageText}${nextText}${refreshingText}${quality === "loading" ? "" : detail}`;
  if (announce && announcement) {
    announcement.textContent = `SAT dashboard: ${labels[quality].toLowerCase()}. ${ageMs == null ? lastAttemptAt > 0 ? "No complete refresh has succeeded yet." : "Waiting for first data." : `Last complete data refresh ${Math.floor(ageMs / 1_000)} seconds ago.`}${detail.replaceAll(" · ", ". ")}`;
  }
}

function bars(id: string, items: [string, number][]) {
  const el = document.getElementById(id)!;
  const max = Math.max(...items.map((i) => i[1]), 1);
  el.innerHTML = items.map(([l, v]) => `<div class="bar"><span>${esc(l)}</span><div class="t"><div class="f" data-w="${(v / max) * 100}"></div></div><span class="r">${fmt(v, 1)}%</span></div>`).join("");
  // CSP-safe: set widths via CSSOM instead of inline style attributes.
  el.querySelectorAll<HTMLElement>(".f").forEach((f) => (f.style.width = `${f.dataset.w}%`));
}

bars("alloc", [["Locked LP (pools + 4-year vesting)", 35], ["User rewards (4-year vesting + airdrop fund)", 25], ["Treasury (4-year vesting)", 15], ["Team (1-year cliff, 3-year vesting)", 15], ["LEEF community airdrop (sent)", 10]]);

document.getElementById("stake-bounds")!.innerHTML = stakeBoundsHtml();
document.getElementById("stake-blocked")!.textContent = STAKE_BLOCKED.join(", ");

const NEWTAB = '<span class="sr-only"> (opens in a new tab)</span>';
const ACCOUNTS: [string, string][] = [
  ["sattoken1111", "SAT token contract (eosio.token code)"],
  ["smart.ass", "Project LP and SAT operations wallet: holds official SAT liquidity positions, including locked LPs"],
  ["smartatrader", "leeftrader contract: plans, splits, caps, and LP positions"],
  ["smartastake1", "Staking and governance contract: stake, rewards, unstake cooldown, proposals"],
  ["smartavest11", "Vesting contract: treasury, team, LP and user-reward streams (claims are permissionless and pay only the fixed beneficiary)"],
  ["smartaadmin1", "SAT admin and issuer; verify the live authority threshold and signers on-chain. Sent the first SAT airdrop (remainder held here)."],
  ["smartafees11", "Fee contract: receives LP fees and holds official SAT LP positions, including locked position 153128; verify its live signer threshold on-chain."],
  ["smartabot111", "Bot account with limited permission"],
  ["smartadrop11", "Airdrop fund: 1.25M SAT staked in smartastake1; it can move only through a passed airdrop proposal"],
  ["leefmaincorp", "LEEF token contract"],
  ["swap.alcor", "Alcor CLMM: pools, swaps, lockpos"],
  ["wrap.alcor", "USDT used for USDT plans"],
  ["eosio.token", "WAX system token used for WAX plans"],
];
document.getElementById("accounts-body")!.innerHTML = ACCOUNTS.map(([a, r]) => `<tr><td><a href="https://waxblock.io/account/${a}" target="_blank" rel="noopener">${`<code>${a}</code>`}${NEWTAB}</a></td><td>${esc(r)}</td></tr>`).join("");

const PLAN_INFO: Record<number, [string, string, string]> = {
  1: ["Basic, 30 days", "75", "2-pool arbitrage, 50 WAX per trade, hourly report"],
  2: ["Pro, 30 days", "150", "3-pool routes, 150 WAX per trade, reserved slots"],
  3: ["Pro, 365 days", "1,500", "Pro for a year at 10 months' price"],
};

const LABEL: Record<string, string> = { satlp: "SAT LP", ops: "Ops (CPU, RAM, hosting)", leeflp: "LEEF LP / backing", rewards: "Rewards", reserve: "Reserve" };
const label = (b: string) => LABEL[b] ?? b;
const SHORT: Record<string, string> = { satlp: "SAT LP", leeflp: "LEEF LP", ops: "Ops", rewards: "Stakers", reserve: "Reserve" };

interface Telemetry {
  splits: { bucket: string; bps: number }[];
  buckets: Record<string, string>;
  paused: boolean;
  caps: string;
  subs: number;
  gov: string;
  lockedSat: number;
  pot: string;
  staked: string;
  stakers: number;
  rewardSat: string;
}

let telemetry: Telemetry = {
  splits: [], buckets: {}, paused: false, caps: "–", subs: 0, gov: "–",
  lockedSat: 0, pot: "–", staked: "–", stakers: 0, rewardSat: "–",
};
let vestCache: Row[] = [];
let totalStakedUnits = 0n;

const NEWTAB_A = '<span class="sr-only"> (opens in a new tab)</span>';

function acctLink(name: string, text = name): string {
  return `<a href="${waxblockAccount(name)}" target="_blank" rel="noopener"><code>${esc(text)}</code>${NEWTAB_A}</a>`;
}

const FW_COPY: Record<string, { kicker: string; title: string; acct: string; body: () => string }> = {
  fees: {
    kicker: "Input",
    title: "Fees & subscriptions",
    acct: "smartatrader",
    body: () => `People pay WAX, USDT, or Stars for LEEF Trader. Those payments land on ${acctLink("smartatrader")}. Live active subscribers: ${fmt(telemetry.subs)}. Every sat of that cash is split on-chain — nothing is “maybe later”.`,
  },
  trader: {
    kicker: "Engine",
    title: "smartatrader",
    acct: "smartatrader",
    body: () => `The live engine. ${telemetry.paused ? "PAUSED." : "Not paused."} Caps: ${esc(telemetry.caps)}. Governance hook (setgov): ${esc(telemetry.gov)}. Bot ${acctLink("smartabot111")} may spend only inside those caps, and only through the 14 whitelisted Alcor pools.`,
  },
  satlp: {
    kicker: "30% · satlp",
    title: "SAT LP bucket",
    acct: "smartatrader",
    body: () => `${BUCKET_PLAIN.satlp} Live: ${esc(telemetry.buckets.satlp || "empty")}.`,
  },
  leeflp: {
    kicker: "20% · leeflp",
    title: "LEEF LP bucket",
    acct: "smartatrader",
    body: () => `${BUCKET_PLAIN.leeflp} Live: ${esc(telemetry.buckets.leeflp || "empty")}.`,
  },
  ops: {
    kicker: "30% · ops",
    title: "Ops bucket",
    acct: "smartatrader",
    body: () => `${BUCKET_PLAIN.ops} Live: ${esc(telemetry.buckets.ops || "empty")}.`,
  },
  rewards: {
    kicker: "10% · rewards",
    title: "Staker rewards · rewardpay",
    acct: "smartastake1",
    body: () => `${BUCKET_PLAIN.rewards} Live rewards bucket: ${esc(telemetry.buckets.rewards || "empty")}. ${acctLink("smartatrader")} <code>rewardpay</code> pushes SAT into ${acctLink("smartastake1")}. Live reward_pot: ${esc(telemetry.pot)}.`,
  },
  reserve: {
    kicker: "10% · reserve",
    title: "Reserve",
    acct: "smartatrader",
    body: () => `${BUCKET_PLAIN.reserve} Live: ${esc(telemetry.buckets.reserve || "empty")}.`,
  },
  lock: {
    kicker: "Output",
    title: "Permanently locked LP + growing staker pot",
    acct: "smartafees11",
    body: () => `Official locked SAT LP: ${fmt(telemetry.lockedSat, 4)} SAT (including ${acctLink("smartafees11")} pos#153128 on pool 12905, locked until 2068). Staker pot: ${esc(telemetry.pot)} across ${fmt(telemetry.stakers)} stakers (${esc(telemetry.staked)} staked). Liquidity does not come back.`,
  },
};

function showFlyNode(id: string, scroll = false) {
  const n = FW_COPY[id];
  const panel = document.getElementById("flywheel-detail");
  if (!n || !panel) return;
  document.querySelectorAll(".fn").forEach((el) => el.classList.toggle("is-on", el.getAttribute("data-node") === id));
  const k = document.getElementById("fw-detail-kicker");
  const t = document.getElementById("fw-detail-title");
  const b = document.getElementById("fw-detail-body");
  const live = document.getElementById("fw-detail-live");
  const a = document.getElementById("fw-detail-link") as HTMLAnchorElement | null;
  if (k) k.textContent = n.kicker;
  if (t) t.textContent = n.title;
  if (b) b.innerHTML = n.body();
  if (live) live.textContent = `Live from WAX · ${n.acct}`;
  if (a) {
    a.href = waxblockAccount(n.acct);
    a.innerHTML = `Verify ${esc(n.acct)} on WAXBlock${NEWTAB_A}`;
  }
  if (scroll && window.matchMedia("(max-width: 720px)").matches) {
    panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

document.getElementById("flywheel-stage")?.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>(".fn");
  if (btn?.dataset.node) showFlyNode(btn.dataset.node, true);
});
document.getElementById("flywheel-stage")?.addEventListener("pointerover", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>(".fn");
  if (btn?.dataset.node) showFlyNode(btn.dataset.node);
});

function setHtml(id: string, html: string) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function bucketSummary(rows: BucketRow[]): string {
  const parts = rows.map((r) => {
    const q = r?.balance?.quantity;
    return typeof q === "string" ? `${fmt(amt(q), 8)} ${symOf(q)}` : "";
  }).filter(Boolean);
  return parts.join(" · ") || "empty";
}

function symOf(q: string) {
  return q.split(" ")[1] ?? "";
}

function renderStartPlans(plans: Plan[]) {
  const live = livePlanRows(plans);
  const ul = document.getElementById("start-plans");
  if (ul) {
    ul.innerHTML = live.map((p) => {
      const price = [
        p.usdt !== undefined ? `${fmt(p.usdt, 3)} USDT` : "",
        p.wax !== undefined ? `${fmt(p.wax)} WAX` : "",
        `${p.stars} Stars`,
      ].filter(Boolean).join(" / ");
      return `<li><strong>${esc(p.title)}</strong> — ${esc(price)}${p.active ? "" : " (inactive)"}</li>`;
    }).join("");
  }
}

function renderVest(raw: Row[]) {
  const now = Math.floor(Date.now() / 1000);
  const host = document.getElementById("vest-streams");
  if (!host) return;
  const streams = raw.map(parseVestStream).filter((s): s is NonNullable<typeof s> => !!s);
  if (!streams.length) {
    host.innerHTML = `<p class="muted">No vesting streams readable right now.</p>`;
    return;
  }
  host.innerHTML = streams.map((s) => {
    const p = vestProgress(s, now);
    const ben = isOfficialPublicAccount(s.beneficiary)
      ? acctLink(s.beneficiary)
      : `<span>Official beneficiary</span>`;
    return `<article class="vest">
      <div class="vest-top"><strong>${esc(s.category)} · stream ${s.id}</strong><span>pays ${ben}</span></div>
      <p class="muted">${formatSat(s.claimed)} claimed · ${formatSat(p.remaining)} remaining of ${formatSat(s.total)} SAT · vested ${fmt(p.pctVested, 2)}%${p.inCliff ? " · still in cliff" : ""}${p.done ? " · fully vested" : ""}</p>
      <div class="t"><div class="f" data-w="${p.pctClaimed}"></div></div>
    </article>`;
  }).join("");
  host.querySelectorAll<HTMLElement>(".f").forEach((f) => { f.style.width = `${f.dataset.w}%`; });
}

function renderHashes(rows: { acct: string; hash: string }[]) {
  const body = document.getElementById("hash-body");
  if (!body) return;
  body.innerHTML = rows.map(({ acct, hash }) => {
    const kind = codeHashKind(hash);
    const status = kind === "code"
      ? (acct === STAKE_ACCOUNT && hash.toLowerCase() === STAKE_CODE_SHA256
        ? `<span class="hash-ok">Matches published smartastake wasm</span>`
        : `<span class="hash-ok">Contract code on-chain</span>`)
      : kind === "empty"
        ? `<span class="hash-empty">Account only · no contract code</span>`
        : `<span class="hash-miss">Hash unavailable</span>`;
    const shown = kind === "code" ? `<code>${esc(shortHash(hash))}</code>` : "—";
    return `<tr><td>${acctLink(acct)}</td><td class="r">${shown}</td><td>${status}</td></tr>`;
  }).join("");
}

function renderBucketGrid(per: [string, BucketRow[]][]) {
  const host = document.getElementById("bucket-grid");
  if (!host) return;
  const pct = splitPctMap(telemetry.splits);
  host.innerHTML = FLYWHEEL_SPLIT_ORDER.map((b) => {
    const found = per.find(([n]) => n === b);
    const line = found ? bucketSummary(found[1]) : "–";
    telemetry.buckets[b] = line;
    const share = pct[b] !== undefined ? `${fmt(pct[b], 1)}%` : "";
    return `<div class="bucket"><b>${esc(SHORT[b] ?? b)} ${esc(share)}</b><span>${esc(line)}</span></div>`;
  }).join("");
}

function renderGov(opts: {
  paused: boolean;
  caps: string;
  gov: string;
  poolIds: number[];
  quorumBps?: number;
  approvalBps?: number;
  threshold?: bigint;
  proposals: number;
  novote: string[];
  ranked: ReturnType<typeof rankStakers>;
  votable: string;
}) {
  setId("gov-paused", opts.paused ? "YES" : "No");
  setId("gov-setgov", opts.gov);
  setId("gov-caps", opts.caps);
  setId("gov-votable", opts.votable);
  setId("gov-threshold", opts.threshold !== undefined ? `${formatSat(opts.threshold)} SAT` : "—");
  setId("gov-quorum", opts.quorumBps !== undefined
    ? `${opts.quorumBps / 100}% quorum · ${opts.approvalBps ? opts.approvalBps / 100 : "–"}% approval of votes cast`
    : "—");
  setId("gov-props", opts.proposals ? `${fmt(opts.proposals)} open` : "None open");
  if (opts.poolIds.length) setId("gov-pools", opts.poolIds.map(String).join(", "));
  const novote = opts.novote.map((n) => isOfficialPublicAccount(n) ? n : "Private account");
  setId("gov-novote", novote.length
    ? `${novote.join(", ")}. The airdrop fund stays novote and cannot vote.`
    : "None readable.");
  const body = document.getElementById("gov-stakers");
  if (body) {
    body.innerHTML = opts.ranked.length
      ? opts.ranked.map((r) => {
        const name = r.official
          ? `<a href="${waxblockAccount(r.owner)}" target="_blank" rel="noopener"><code>${esc(r.label)}</code>${NEWTAB}</a>`
          : esc(r.label);
        return `<tr><td>${name}</td><td class="r">${formatSat(r.amount)}</td><td class="r">${esc(r.share)}</td></tr>`;
      }).join("")
      : `<tr><td colspan="3">—</td></tr>`;
  }
  if (telemetry.splits.length) {
    bars("gov-splits", [...telemetry.splits].sort((a, b) => b.bps - a.bps).map((r) => [label(r.bucket), r.bps / 100]));
  }
}

function prettyAsset(q: string): string {
  const n = amt(q);
  const s = q.split(" ")[1] ?? "";
  return Number.isFinite(n) ? `${fmt(n, 4)} ${s}` : q;
}

function feeRecipientLabel(name: string): string {
  if (!name) return "–";
  return isOfficialPublicAccount(name) ? acctLink(name) : "live fee_recipient";
}

function renderFeeProof(pos: LpPositionInput | undefined, feeRecipient: string, dests: string[], lockKnown: boolean) {
  if (lockKnown) {
    if (pos) {
      const a = pos.amountA ? prettyAsset(pos.amountA) : "–";
      const b = pos.amountB ? prettyAsset(pos.amountB) : "–";
      set("fee-pos", `pos#${pos.id} · pool ${pos.pool}`);
      set("fee-bal", `${a} + ${b}`);
      set("fee-unlock", formatUnlock(Number(pos.lockedUntil ?? 0)));
    } else {
      set("fee-pos", "pos#153128 · pool 12905");
      set("fee-bal", "–");
      set("fee-unlock", "Not a live locked SAT LP right now");
    }
  }
  const recip = feeRecipientLabel(feeRecipient);
  const destLine = dests.length
    ? `Payout dests: ${dests.map((n) => isOfficialPublicAccount(n) ? acctLink(n) : "official dest").join(", ")}. `
    : "";
  const lockedNote = lockKnown && pos
    ? " Fees stay claimable on the locked position."
    : lockKnown
      ? " Position 153128 is not a live locked SAT LP in this refresh."
      : "";
  const el = document.querySelector('[data-k="fee-fwd"]');
  if (el) el.innerHTML = `${destLine}${acctLink("smartatrader")} collectfees pays ${recip} (live fee_recipient).${lockedNote}`;
}

interface Tok { quantity: number; symbol: string }
interface Pool { priceB: number; fee: number; tokenA: Tok; tokenB: Tok; tvlUSD: number; volumeUSD24: number; volumeUSDWeek: number; volumeA24?: number; volumeAWeek?: number }

function formatUnlock(unlockTime: number): string {
  if (!unlockTime) return "Locked (unlock date not reported)";
  return new Date(unlockTime * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

function subExpirySec(row: Row): number {
  const exp = row.expires;
  if (typeof exp === "number" && Number.isFinite(exp)) return exp > 1e12 ? Math.floor(exp / 1000) : exp;
  if (typeof exp === "string") {
    if (/^\d+$/.test(exp)) return Number(exp);
    const t = Date.parse(exp);
    return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
  }
  if (exp && typeof exp === "object") {
    const sec = Number((exp as { sec?: unknown }).sec ?? (exp as { seconds?: unknown }).seconds ?? 0);
    return Number.isFinite(sec) ? sec : 0;
  }
  return 0;
}

function renderLockedLps(rows: OfficialLockedSatLp[]) {
  const body = document.getElementById("lockedlps-body");
  if (!body) return;
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="5">None found right now</td></tr>`;
    return;
  }
  body.innerHTML = rows.map((r) => {
    const owner = esc(r.owner);
    const pair = esc(r.pair);
    return `<tr><td>${r.id}</td><td><a href="https://wax.alcor.exchange/swap?pool=${r.pool}" target="_blank" rel="noopener">${pair} (${r.pool})${NEWTAB}</a></td><td><a href="https://waxblock.io/account/${encodeURIComponent(r.owner)}" target="_blank" rel="noopener"><code>${owner}</code>${NEWTAB}</a></td><td class="r">${fmt(r.sat, 4)}</td><td>${esc(formatUnlock(r.unlockTime))}</td></tr>`;
  }).join("");
}

async function load() {
  const errs: string[] = [];
  singleSource = false;
  deadNodes.clear();
  const run = async (name: string, f: () => Promise<void>) => { try { await f(); } catch { errs.push(name); } };
  let leefUsd = 0;
  let splitRows: { bucket: string; bps: number }[] = [];
  let feeProofPos: LpPositionInput | undefined;
  let feeLockKnown = false;
  let feeRecipient = "";
  let destNames: string[] = [];
  const paintFeeProof = () => renderFeeProof(feeProofPos, feeRecipient, destNames, feeLockKnown);

  await Promise.all([
    run("token stats", async () => {
      const [s, admin, inAlcor, vest, stake, ...accountPositions] = await Promise.all([
        rpcFirst<Record<string, { supply: string; max_supply: string }>>("/v1/chain/get_currency_stats", { code: SAT, symbol: "SAT" }),
        bal("smartaadmin1"), bal("swap.alcor"), bal("smartavest11"), bal("smartastake1"),
        ...OFFICIAL_LP_ACCOUNTS.map((owner) => alcor<LpPositionInput[]>(`/account/${encodeURIComponent(owner)}/positions`)),
      ]);
      const accounts = OFFICIAL_LP_ACCOUNTS.map((owner, i) => ({
        owner,
        positions: Array.isArray(accountPositions[i]) ? accountPositions[i] as LpPositionInput[] : [],
      }));
      const officialIds = collectOfficialSatLpPositions(accounts).map((p) => p.id);
      const lockRows = (await Promise.all(officialIds.map(async (id) => {
        try { return (await rows("swap.alcor", "locks", "swap.alcor", { lower_bound: id, upper_bound: id })) as unknown as AlcorLockRow[]; }
        catch { return [] as AlcorLockRow[]; }
      }))).flat();
      const lockedRows = officialLockedSatLps(accounts, lockRows);
      const locked = lockedSatTotal(lockedRows);
      renderLockedLps(lockedRows);
      const t = tokenomics(amt(s.SAT.supply), amt(s.SAT.max_supply), locked, admin);
      const otherPools = Math.max(0, inAlcor - locked);
      const holders = Math.max(0, t.other - otherPools - vest - stake);
      const sent = Math.max(0, AIRDROP_BUDGET - admin);
      set("supply", fmt(t.issued)); set("max", `of ${fmt(t.max)} max`);
      set("airdrop", fmt(admin, 4)); set("airdrop-amount", `${fmt(AIRDROP_BUDGET)} SAT budget. Sent: ${fmt(sent, 4)} SAT; still in smartaadmin1: ${fmt(admin, 4)} SAT (live).`);
      set("airdrop-sent", sent > 0 ? `${fmt(sent, 4)} SAT sent (${fmt((sent / AIRDROP_BUDGET) * 100, 2)}%)` : "First airdrop recorded as sent 9 Nov 2026");
      set("t-issued", `${fmt(t.issued)} SAT (${fmt(t.issuedPct, 1)}% of max)`);
      set("cmd-issued-n", fmt(t.issued));
      set("t-max", `${fmt(t.max)} SAT`);
      set("t-mintable", `${fmt(t.mintable)} SAT not issued yet. The configured issuer account can still mint up to the cap; its live authority threshold and signers must be verified independently.`);
      set("t-pool", lockedRows.length ? `${fmt(locked, 4)} SAT across ${lockedRows.length} official locked position${lockedRows.length === 1 ? "" : "s"}` : "No official locked SAT LP positions readable right now");
      set("t-otherpools", `${fmt(otherPools)} SAT in other Alcor positions (not locked)`);
      set("t-locked", `${fmt(t.lockedPctMax, 1)}% of max supply · ${fmt(t.lockedPctIssued, 1)}% of issued supply`);
      set("t-admin", `${fmt(admin, 4)} SAT remaining in smartaadmin1 after the first airdrop`);
      set("t-vest", `${fmt(vest)} SAT still locked in the vesting contract smartavest11`);
      set("t-stake", `${fmt(stake)} SAT in the staking contract smartastake1 (stakes, cooling and reward pot)`);
      set("t-other", holders > 0 ? `${fmt(holders)} SAT (includes airdrop recipients)` : "None");
      bars("issued", [["Locked LP (official positions)", t.lockedPctMax], ["Other Alcor pools", t.max ? (otherPools / t.max) * 100 : 0], ["Vesting (smartavest11)", t.max ? (vest / t.max) * 100 : 0], ["Staking (smartastake1)", t.max ? (stake / t.max) * 100 : 0], ["Airdrop remainder (smartaadmin1)", t.max ? (admin / t.max) * 100 : 0], ["Other holders (incl. airdrop)", t.max ? (holders / t.max) * 100 : 0], ["Not issued (mintable)", t.max ? (t.mintable / t.max) * 100 : 0]]);
      const inMainPool = lockedRows.filter((r) => r.pool === POOL);
      set("lock", inMainPool.length
        ? inMainPool.map((r) => `Position ${r.id} locked with Alcor lockpos until ${formatUnlock(r.unlockTime)}; owned by ${r.owner}, so trading fees stay claimable`).join(" · ")
        : "No official locked SAT LP in this pool right now");
      telemetry.lockedSat = locked;
      set("cmd-locked", fmt(locked, 1));
      set("cmd-staked", fmt(stake, 1));
      set("cmd-stat", `${fmt(t.issued)} issued / ${fmt(t.max)} max · issuer smartaadmin1`);
      feeProofPos = pickLockedPosition(accounts, lockedRows, 153128, "smartafees11");
      feeLockKnown = true;
      paintFeeProof();
    }),
    run("prices", async () => {
      const [l, w] = await Promise.all([alcor<{ usd_price: number; system_price: number }>("/tokens/leef-leefmaincorp"), alcor<{ usd_price: number }>("/tokens/wax-eosio.token")]);
      leefUsd = l.usd_price;
      set("leef", `${usd(l.usd_price)} (${dec(l.system_price)} WAX)`); set("wax", usd(w.usd_price));
    }),
    run("contract config", async () => {
      const c = (await rows("smartatrader", "config"))[0] as {
        paused: number; max_in_bps: number; daily_cap_bps: number; gov?: string; fee_recipient?: string;
      };
      const caps = `${c.max_in_bps / 100}% of a bucket per action, ${c.daily_cap_bps / 100}% per day`;
      telemetry.paused = !!c.paused;
      telemetry.caps = caps;
      telemetry.gov = c.gov ? String(c.gov) : "not set";
      feeRecipient = c.fee_recipient ? String(c.fee_recipient) : "";
      paintFeeProof();
      set("config", `${c.paused ? "Paused" : "Not paused"}; per-action cap ${c.max_in_bps / 100}%, daily cap ${c.daily_cap_bps / 100}%`);
      set("caps", caps);
      set("cmd-gov", c.gov ? `${c.gov} (setgov live)` : "setgov empty");
      const pill = document.getElementById("engine-paused");
      if (pill) {
        pill.textContent = c.paused ? "PAUSED" : "NOT PAUSED";
        pill.classList.toggle("off", !!c.paused);
      }
      setId("gov-paused", c.paused ? "YES" : "No");
      setId("gov-setgov", telemetry.gov);
    }),
    run("splits", async () => {
      splitRows = (await rows("smartatrader", "splits")) as { bucket: string; bps: number }[];
      telemetry.splits = splitRows;
      const sorted = [...splitRows].sort((a, b) => b.bps - a.bps).map((r) => [label(r.bucket), r.bps / 100] as [string, number]);
      bars("splits", sorted);
      bars("gov-splits", sorted);
      set("lpshare", `${fmt(lpShare(splitRows), 1)}%`);
      const pct = splitPctMap(splitRows);
      for (const b of FLYWHEEL_SPLIT_ORDER) {
        const node = document.querySelector(`.fn[data-node="${b}"] .fn-k`);
        if (node && pct[b] !== undefined) node.textContent = `${fmt(pct[b], 0)}%`;
      }
    }),
    run("plans", async () => {
      const p = (await rows("smartatrader", "plans")) as unknown as Plan[];
      const body = document.getElementById("plans-body")!;
      const free = body.firstElementChild!.outerHTML;
      body.innerHTML = free + livePlanRows(p).map((row) =>
        `<tr><td>${esc(row.title)}</td><td class="r">${esc(row.stars)}</td><td class="r">${row.usdt !== undefined ? fmt(row.usdt, 3) : "–"}</td><td class="r">${row.wax !== undefined ? fmt(row.wax) : "–"}</td><td>${esc(row.unlocks)}</td></tr>`
      ).join("");
      renderStartPlans(p);
    }),
    run("vesting", async () => {
      vestCache = (await rpcFirst<{ rows: Row[] }>("/v1/chain/get_table_rows", {
        code: "smartavest11", scope: "smartavest11", table: "streams", json: true, limit: 20,
      })).rows ?? [];
      renderVest(vestCache);
    }),
    run("code hashes", async () => {
      const hashes = await Promise.all(CORE_HASH_ACCOUNTS.map(async (acct) => {
        try {
          const j = await rpcFirst<{ code_hash?: string }>("/v1/chain/get_code_hash", { account_name: acct });
          return { acct, hash: typeof j.code_hash === "string" ? j.code_hash : "" };
        } catch {
          return { acct, hash: "" };
        }
      }));
      renderHashes(hashes);
    }),
    run("stake tables", async () => {
      const [cfgRows, stakeRows, novoteRows, propRows, dropBal, dropStake] = await Promise.all([
        rows(STAKE_ACCOUNT, "config"),
        allRows(STAKE_ACCOUNT, "stakes"),
        rows(STAKE_ACCOUNT, "novote"),
        rows(STAKE_ACCOUNT, "proposals"),
        bal(STAKE_AIRDROP_ACCOUNT),
        rows(STAKE_ACCOUNT, "stakes", STAKE_ACCOUNT, { lower_bound: STAKE_AIRDROP_ACCOUNT, upper_bound: STAKE_AIRDROP_ACCOUNT, limit: 1 }),
      ]);
      const cfg = cfgRows[0] as Row | undefined;
      const totalStaked = cfg ? toInt(cfg.total_staked ?? 0) : 0n;
      totalStakedUnits = totalStaked;
      const pot = cfg ? toInt(cfg.reward_pot ?? 0) : 0n;
      const votable = cfg ? toInt(cfg.total_votable ?? 0) : 0n;
      telemetry.stakers = stakeRows.length;
      telemetry.staked = `${formatSat(totalStaked)} SAT`;
      telemetry.pot = `${formatSat(pot)} SAT`;
      set("cmd-stakers", `${fmt(stakeRows.length)} stakers`);
      set("cmd-staker-n", `${fmt(stakeRows.length)} accounts`);
      set("cmd-total-staked", `${formatSat(totalStaked)} SAT`);
      set("cmd-pot", `${formatSat(pot)} SAT`);
      set("cmd-votable", `${formatSat(votable)} SAT`);
      const dropAmt = dropStake[0] ? toInt((dropStake[0] as Row).amount ?? 0) : 0n;
      set("cmd-drop", `${formatSat(dropAmt)} SAT staked (novote) · wallet ${fmt(dropBal, 4)} SAT`);
      const novote = [
        ...novoteRows.map((r) => String(r.account ?? "")).filter(Boolean),
        STAKE_AIRDROP_ACCOUNT,
      ];
      const ranked = rankStakers(
        stakeRows.map((r) => ({ owner: String(r.owner ?? ""), amount: toInt(r.amount ?? 0) })),
        votable,
        { novote },
      );
      renderGov({
        paused: telemetry.paused,
        caps: telemetry.caps,
        gov: telemetry.gov,
        poolIds: [],
        quorumBps: cfg ? Number(cfg.quorum_bps ?? 0) : undefined,
        approvalBps: cfg ? Number(cfg.approval_bps ?? 0) : undefined,
        threshold: cfg ? toInt(cfg.proposal_threshold ?? 0) : undefined,
        proposals: propRows.filter((p) => Number(p.status ?? 0) === 1).length,
        novote: [...new Set(novote)],
        ranked,
        votable: `${formatSat(votable)} SAT`,
      });
    }),
    run("subs", async () => {
      const now = Math.floor(Date.now() / 1000);
      const subs = await allRows("smartatrader", "subs");
      const active = subs.filter((s) => subExpirySec(s) > now).length;
      telemetry.subs = active;
      set("cmd-subs", `${fmt(active)} active (${fmt(subs.length)} rows)`);
      set("fw-subs", `${fmt(active)} live`);
    }),
    run("stake contract", () => refreshStakeUi()),
  ]);

  // Buckets are scoped per bucket name, one row per token.
  await run("buckets", async () => {
    const names = splitRows.length ? splitRows.map((s) => s.bucket) : [...FLYWHEEL_SPLIT_ORDER];
    const per = await Promise.all(names.map(async (b) => [b, (await rows("smartatrader", "buckets", b)) as unknown as BucketRow[]] as [string, BucketRow[]]));
    const lines = bucketLines(per, label);
    set("buckets", lines.length ? lines.join(" · ") : "Empty so far; no subscriptions paid yet");
    renderBucketGrid(per);
    for (const [b] of per) {
      const line = telemetry.buckets[b] ?? "–";
      set(`fw-${b}`, line.split(" · ")[0] || line);
    }
    const rewardLine = telemetry.buckets.rewards ?? "empty";
    telemetry.rewardSat = rewardLine;
    set("cmd-rewardpay", `rewardpay sends the rewards bucket into smartastake1. Live: ${rewardLine}.`);
    set("fw-paused", telemetry.paused ? "PAUSED" : "live");
    set("fw-lock", telemetry.lockedSat ? `${fmt(telemetry.lockedSat, 1)} SAT locked` : "–");
    set("fw-rewards", telemetry.pot);
  });

  await run("pool", async () => {
    const p = await alcor<Pool>(`/swap/pools/${POOL}`);
    set("price", fmt(p.priceB, 2)); set("fee", `${feePct(p.fee)}%`);
    set("reserves", `${fmt(p.tokenA.quantity)} ${p.tokenA.symbol} + ${fmt(p.tokenB.quantity, 2)} ${p.tokenB.symbol}`);
    const v = tvl(p.tvlUSD, p.tokenA.quantity, leefUsd);
    set("tvl", !v.estimate ? usd(v.usd) : v.usd ? `About ${usd(v.usd)} (estimate from the LEEF price; Alcor shows no USD TVL yet)` : "Not available");
    // Alcor has no trusted SAT USD price yet, so its USD volume undercounts; show the LEEF side too.
    set("volume", `24h ${fmt(p.volumeA24 ?? 0)} LEEF · 7d ${fmt(p.volumeAWeek ?? 0)} LEEF (Alcor USD figure: 24h ${usd(p.volumeUSD24)}, 7d ${usd(p.volumeUSDWeek)})`);
    set("satusd", leefUsd ? `${usd(p.priceB * leefUsd)} (from LEEF price × pool price)` : "–");
  });

  await run("sat pools", async () => {
    const [all, allowed, dests] = await Promise.all([
      alcor<{ id: number; fee: number; tokenA: Tok & { contract: string }; tokenB: Tok & { contract: string } }[]>("/swap/pools"),
      rows("smartatrader", "pools"),
      rows("smartatrader", "dests"),
    ]);
    const list = satPools(all, SAT);
    document.getElementById("satpools-body")!.innerHTML = list.map((p) => `<tr><td><a href="https://wax.alcor.exchange/swap?pool=${p.id}" target="_blank" rel="noopener">${p.id}${NEWTAB}</a></td><td>${esc(p.pair)}</td><td class="r">${feePct(p.fee)}%</td><td class="r">${fmt(p.sat)}</td><td class="r">${fmt(p.other, 6)} ${esc(p.otherSym)}</td></tr>`).join("") || `<tr><td colspan="5">None found</td></tr>`;
    const ids = allowed.map((r) => Number(r.id)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    const byId = new Map(all.map((p) => [Number(p.id), p]));
    const wlBody = document.getElementById("whitelist-body");
    if (wlBody) {
      wlBody.innerHTML = ids.map((id) => {
        const p = byId.get(id);
        if (!p) return `<tr><td><a href="https://wax.alcor.exchange/swap?pool=${id}" target="_blank" rel="noopener">${id}${NEWTAB}</a></td><td colspan="4">Whitelisted · Alcor row not loaded</td></tr>`;
        const satIsA = p.tokenA.contract === SAT;
        const sat = satIsA ? p.tokenA : p.tokenB.contract === SAT ? p.tokenB : undefined;
        const other = satIsA ? p.tokenB : p.tokenA;
        const pair = sat ? `SAT/${other.symbol}` : `${p.tokenA.symbol}/${p.tokenB.symbol}`;
        return `<tr><td><a href="https://wax.alcor.exchange/swap?pool=${id}" target="_blank" rel="noopener">${id}${NEWTAB}</a></td><td>${esc(pair)}</td><td class="r">${feePct(p.fee)}%</td><td class="r">${sat ? fmt(Number(sat.quantity)) : "–"}</td><td class="r">${fmt(Number(other.quantity), 6)} ${esc(other.symbol)}</td></tr>`;
      }).join("") || `<tr><td colspan="5">None found</td></tr>`;
    }
    setId("gov-pools", ids.length ? `${ids.length} pools: ${ids.join(", ")}` : "—");
    destNames = dests.map((d) => String(d.account ?? "")).filter(Boolean);
    paintFeeProof();
  });

  setId("gov-paused", telemetry.paused ? "YES" : "No");
  setId("gov-setgov", telemetry.gov);
  setId("gov-caps", telemetry.caps);

  const rewards = vestCache.map(parseVestStream).find((s) => s?.category === "rewards");
  const annual = rewards ? vestAnnualUnits(rewards.total, rewards.duration_secs) : 0n;
  const apr = estimatedAprPct(annual, totalStakedUnits);
  if (totalStakedUnits > 0n && annual > 0n) {
    set("cmd-apr", `${fmt(apr, 1)}%`);
    set("cmd-apr-long", `${fmt(apr, 1)}% estimated from the live smartavest11 rewards stream (${formatSat(annual)} SAT/year) over ${formatSat(totalStakedUnits)} SAT staked. Not a promise.`);
  } else {
    set("cmd-apr", "–");
    set("cmd-apr-long", "Not enough live stake/vest data to estimate.");
  }

  const on = document.querySelector(".fn.is-on")?.getAttribute("data-node") || "trader";
  showFlyNode(on);

  lastAttemptAt = Date.now();
  lastGoodLoadAt = recordLastGoodRefresh(lastGoodLoadAt, lastAttemptAt, errs.length > 0);
  lastLoadErrors = errs;
  lastLoadSingleSource = singleSource;
  degradedRefreshStreak = errs.length > 0 || singleSource
    ? Math.min(2, degradedRefreshStreak + 1)
    : 0;
  nextRefreshMs = nextRefreshDelayMs(degradedRefreshStreak);
  renderDataStatus(true);
}

async function lastIrreversible(): Promise<number> {
  let lastErr: unknown = new Error("no nodes");
  for (const n of NODES) {
    try {
      const j = await withTimeout(n + "/v1/chain/get_info", { method: "POST", body: "{}" }).then((r) => r.json() as Promise<Row>);
      const lib = Number(j.last_irreversible_block_num);
      if (Number.isFinite(lib) && lib > 0) return lib;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function historyPage(node: string, skip: number, limit: number): Promise<{ actions: unknown[]; total?: number }> {
  const u = `${node}/v2/history/get_actions?account=${encodeURIComponent(AIRDROP_FROM)}&filter=${encodeURIComponent(SAT + ":transfer")}&skip=${skip}&limit=${limit}&sort=asc`;
  const d = await withTimeout(u, undefined, HISTORY_TIMEOUT_MS).then((r) => r.json() as Promise<{ actions?: unknown[]; total?: { value?: number } }>);
  const actions = Array.isArray(d.actions) ? d.actions : [];
  const total = Number(d.total?.value);
  return { actions, total: Number.isFinite(total) ? total : undefined };
}

async function historyAll(node: string): Promise<unknown[]> {
  const all: unknown[] = [];
  let skip = 0;
  let limit = 1000;
  try {
    const first = await historyPage(node, 0, 1000);
    all.push(...first.actions);
    if (first.total !== undefined && all.length >= first.total) return all;
    if (first.total === undefined && first.actions.length > 0 && first.actions.length < 1000) return all;
    skip = all.length;
    limit = HISTORY_PAGE;
  } catch { limit = HISTORY_PAGE; }
  for (; skip < HISTORY_MAX; skip += limit) {
    const page = await historyPage(node, skip, limit);
    all.push(...page.actions);
    if (page.total !== undefined && all.length >= page.total) break;
    if (page.actions.length < limit) break;
  }
  if (!all.length) throw new Error(`empty history from ${node}`);
  return all;
}

let airdropRows: AirdropTransfer[] = [];
let airdropPage = 1;
let airdropQuery = "";
let airdropOk = false;
let airdropRunning: Promise<void> | null = null;

function airdropVisible(): AirdropTransfer[] {
  const q = airdropQuery.trim().toLowerCase();
  if (!q) return airdropRows;
  return airdropRows.filter((r) => r.to.toLowerCase().includes(q));
}

function renderAirdropPage() {
  const summary = document.getElementById("airdrop-summary");
  const body = document.getElementById("airdrop-body");
  const pageEl = document.getElementById("airdrop-page");
  const prev = document.getElementById("airdrop-prev") as HTMLButtonElement | null;
  const next = document.getElementById("airdrop-next") as HTMLButtonElement | null;
  if (!summary || !body || !airdropOk) return;
  const s = summarizeAirdrop(airdropRows);
  const shown = airdropVisible();
  const q = airdropQuery.trim();
  summary.textContent = q
    ? `On-chain: ${fmt(s.total, 4)} SAT to ${fmt(s.recipients)} wallets in ${fmt(s.txs)} irreversible transactions (${fmt(s.transfers)} transfers, deduped). ${fmt(shown.length)} match “${q}”.`
    : `On-chain: ${fmt(s.total, 4)} SAT to ${fmt(s.recipients)} wallets in ${fmt(s.txs)} irreversible transactions (${fmt(s.transfers)} transfers, deduped).`;
  const { items, page, pages } = paginateAirdrop(shown, airdropPage, AIRDROP_PAGE_SIZE);
  airdropPage = page;
  body.innerHTML = airdropTableHtml(items);
  if (pageEl) pageEl.textContent = `Page ${page} of ${pages}`;
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
}

document.getElementById("airdrop-prev")?.addEventListener("click", () => { airdropPage--; renderAirdropPage(); });
document.getElementById("airdrop-next")?.addEventListener("click", () => { airdropPage++; renderAirdropPage(); });
document.getElementById("airdrop-find")?.addEventListener("input", (event) => {
  airdropQuery = (event.target as HTMLInputElement).value;
  airdropPage = 1;
  renderAirdropPage();
});

async function loadAirdropHistory() {
  const lib = await lastIrreversible();
  let lastErr: unknown = new Error("no history node");
  let actions: unknown[] | undefined;
  for (const node of HISTORY_NODES) {
    try { actions = await historyAll(node); break; }
    catch (e) { lastErr = e; }
  }
  if (!actions) throw lastErr;
  const rows = sortAirdropTransfers(dedupeAirdropTransfers(parseAirdropTransfers(actions, lib)));
  if (!rows.length) throw new Error("no matching irreversible SATDROP transfers");
  airdropRows = rows;
  airdropOk = true;
  airdropPage = 1;
  renderAirdropPage();
}

function maybeAirdrop() {
  if (airdropOk || document.hidden) return;
  if (!airdropRunning) {
    airdropRunning = loadAirdropHistory().catch(() => {
      const summary = document.getElementById("airdrop-summary");
      if (summary && !airdropOk) summary.textContent = "Couldn't load the live distribution list from WAX history right now. The send facts above still stand; retrying…";
    }).finally(() => { airdropRunning = null; });
  }
}

// Single-flight live refresh. Active tabs pull every 30 seconds; hidden tabs
// stop polling and immediately refresh when visible again.
let running: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
function tick() {
  clearTimeout(timer);
  if (document.hidden) return;
  if (!running) {
    refreshInFlight = true;
    renderDataStatus();
    const button = document.getElementById("refresh-now") as HTMLButtonElement | null;
    if (button) button.disabled = true;
    running = load()
      .catch(() => {
        lastAttemptAt = Date.now();
        lastLoadErrors = ["dashboard refresh failed"];
        lastLoadSingleSource = false;
        degradedRefreshStreak = Math.min(2, degradedRefreshStreak + 1);
        nextRefreshMs = nextRefreshDelayMs(degradedRefreshStreak);
        renderDataStatus(true);
      })
      .finally(() => {
        running = null;
        refreshInFlight = false;
        renderDataStatus();
        if (button) button.disabled = false;
        if (!document.hidden) timer = setTimeout(tick, nextRefreshMs);
      });
  }
  maybeAirdrop();
}
document.getElementById("refresh-now")?.addEventListener("click", tick);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearTimeout(timer);
  } else {
    renderDataStatus();
    tick();
  }
});
window.setInterval(() => renderDataStatus(), 1_000);
let refreshStakeUi: () => Promise<void> = async () => {};
void import("./stake").then((m) => {
  refreshStakeUi = m.refreshStakeUi;
  return m.initStake({ rpc, rows, withTimeout });
});
tick();
