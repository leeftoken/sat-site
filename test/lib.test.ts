import { describe, expect, it } from "vitest";
import { airdropTableHtml, AIRDROP_MEMO_PREFIX, AIRDROP_PAGE_SIZE, bucketLines, canon, collectOfficialSatLpPositions, dec, dedupeAirdropTransfers, esc, feePct, lockedSatTotal, lpShare, officialLockedSatLps, OFFICIAL_LP_ACCOUNTS, paginateAirdrop, parseAirdropTransfers, planPrices, quorum, sortAirdropTransfers, summarizeAirdrop, tokenomics, tvl, usd } from "../src/lib";
import { accIncrease, airdropWithinCap, approvalReached, claimableUnits, classifyStakeMemo, formatSat, join128, limitsError, parseSatInput, pendingReward, pickLockedPosition, quorumReached, requireQuorum, signingAllowed, splitError, STAKE_CODE_SHA256, STAKE_SCALE, stakeBoundsHtml, stakeCodeLive, stakeCodeNote, stakeTransferAction, unstakeAction, claimAction, withdrawAction, SAT_CONTRACT, STAKE_ACCOUNT, STAKE_AIRDROP_ACCOUNT, canClaim, canCompound, canCompoundAirdrop, canUnstake, canWithdraw, compoundAction, stakerCompoundActions, vestProgress, estimatedAprPct, vestAnnualUnits, rankStakers, stakeDisplayName, livePlanRows, codeHashKind, shortHash, WAX_RPC_NODES } from "../src/lib";

describe("usd", () => {
  it("never uses scientific notation", () => {
    expect(usd(1.69e-5)).toBe("$0.0000169");
    expect(usd(1.59e-7)).toBe("$0.000000159");
    expect(usd(0.00468511)).toBe("$0.00469");
    expect(usd(0)).toBe("$0");
    for (const n of [1e-9, 3.3e-12, 0.0099]) expect(usd(n)).not.toMatch(/e/i);
  });
  it("formats normal values with 2 decimals", () => {
    expect(usd(339.4)).toBe("$339.4");
    expect(usd(1234.567)).toBe("$1,234.57");
  });
  it("dec", () => { expect(dec(0.0000339632)).toBe("0.000034"); expect(dec(106.3887)).toBe("106.39"); });
});

describe("plans", () => {
  const P = [
    { id: 1, price: { quantity: "213.00000000 WAX", contract: "eosio.token" }, days: 30, active: 1 },
    { id: 11, price: { quantity: "0.975000 USDT", contract: "wrap.alcor" }, days: 30, active: 1 },
    { id: 2, price: { quantity: "427.00000000 WAX", contract: "eosio.token" }, days: 30, active: 0 },
  ];
  it("maps WAX ids 1-3 and USDT ids 11-13", () => {
    expect(planPrices(P, 1)).toEqual({ wax: 213, usdt: 0.975 });
    expect(planPrices(P, 2)).toEqual({ wax: undefined, usdt: undefined });
  });
});

describe("pool maths", () => {
  it("fee pips", () => expect(feePct(3000)).toBe(0.3));
  it("tvl estimate doubles LEEF side when Alcor reports 0", () => {
    expect(tvl(0, 1_063_887_425, 1.59e-7)).toEqual({ usd: 1_063_887_425 * 1.59e-7 * 2, estimate: true });
    expect(tvl(500, 1, 1)).toEqual({ usd: 500, estimate: false });
  });
  it("lp share from splits", () => {
    expect(lpShare([{ bucket: "satlp", bps: 3000 }, { bucket: "leeflp", bps: 2000 }, { bucket: "ops", bps: 3000 }])).toBe(50);
  });
});

describe("tokenomics", () => {
  it("issued vs max and locked share", () => {
    const t = tokenomics(20_000_000, 100_000_000, 10_000_000, 10_000_000);
    expect(t.mintable).toBe(80_000_000);
    expect(t.issuedPct).toBe(20);
    expect(t.lockedPctMax).toBe(10);
    expect(t.lockedPctIssued).toBe(50);
    expect(t.other).toBe(0);
  });
});

describe("buckets", () => {
  it("renders extended_asset rows, not [object Object]", () => {
    const l = bucketLines([["satlp", [{ balance: { quantity: "3.00000000 WAX", contract: "eosio.token" }, day: 1, spent_today: 0 }]]], (b) => b.toUpperCase());
    expect(l).toEqual(["SATLP: 3 WAX"]);
    expect(l.join()).not.toContain("[object");
  });
});

describe("quorum", () => {
  const nodes = ["a", "b", "c", "d"];
  it("accepts when first two agree", async () => {
    const q = await quorum(nodes, async () => ({ x: 1 }));
    expect(q).toEqual({ value: { x: 1 }, agreed: 2, asked: 2 });
  });
  it("breaks a tie with the next node", async () => {
    const ans: Record<string, number> = { a: 1, b: 2, c: 2, d: 9 };
    const q = await quorum(nodes, async (n) => ans[n]);
    expect(q.value).toBe(2); expect(q.asked).toBe(3);
  });
  it("falls back when nodes fail", async () => {
    const q = await quorum(nodes, async (n) => { if (n !== "d") throw new Error("down"); return 5; });
    expect(q).toMatchObject({ value: 5, agreed: 1 });
  });
  it("throws when all disagree", async () => {
    await expect(quorum(nodes, async (n) => n)).rejects.toThrow(/disagree/);
  });
  it("canon ignores key order", () => expect(canon({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(canon({ a: [1, { c: 3, d: 2 }], b: 1 })));
});

import { satPools } from "../src/lib";
describe("esc", () => {
  it("escapes HTML so chain/history strings cannot XSS", () => {
    expect(esc(`<img src=x onerror="alert(1)">`)).toBe("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(esc("a&b'c")).toBe("a&amp;b&#39;c");
  });
});

describe("airdrop history", () => {
  const memo = `${AIRDROP_MEMO_PREFIX}5518f421926a | sat-info.vercel.app | leef-trader.vercel.app`;
  const act = (over: Record<string, unknown> = {}, dataOver: Record<string, unknown> = {}) => ({
    trx_id: "aa".repeat(32),
    block_num: 465527789,
    timestamp: "2026-11-09T19:11:44.500",
    global_sequence: 1,
    irreversible: true,
    act: {
      account: "sattoken1111",
      name: "transfer",
      data: { from: "smartaadmin1", to: "alice.wam", quantity: "10.0000 SAT", memo, ...dataOver },
    },
    ...over,
  });

  it("keeps only irreversible SATDROP transfers from smartaadmin1", () => {
    const rows = parseAirdropTransfers([
      act(),
      act({ irreversible: false, global_sequence: 2 }, { to: "skiprev.wam" }),
      act({ block_num: 500_000_000, global_sequence: 3 }, { to: "afterlib.wam" }),
      act({ global_sequence: 4 }, { from: "other", to: "notfrom.wam" }),
      act({ global_sequence: 5 }, { memo: "SAT/LEEF launch LP", to: "smartafees11", quantity: "10000000.0000 SAT" }),
      act({ global_sequence: 6 }, { to: "bob.wam", quantity: "5.0000 WAX" }),
      act({ act: { account: "eosio.token", name: "transfer", data: { from: "smartaadmin1", to: "x", quantity: "1 SAT", memo } }, global_sequence: 7 }),
      act({ global_sequence: 8 }, { to: "carol.wam", quantity: "3.5000 SAT" }),
    ], 465539000);
    expect(rows.map((r) => r.to)).toEqual(["alice.wam", "carol.wam"]);
    expect(summarizeAirdrop(rows)).toEqual({ total: 13.5, recipients: 2, txs: 1, transfers: 2 });
  });

  it("drops actions when lib is unknown unless marked irreversible", () => {
    expect(parseAirdropTransfers([act({ irreversible: undefined })])).toEqual([]);
    const kept = parseAirdropTransfers([act({ irreversible: true })]);
    expect(kept[0]?.to).toBe("alice.wam");
  });

  it("dedupes by global sequence and paginates", () => {
    const a = parseAirdropTransfers([act(), act({ global_sequence: 1 }, { to: "alice.wam" }), act({ global_sequence: 9, trx_id: "bb".repeat(32) }, { to: "z.wam", quantity: "1.0000 SAT" })], 5e8);
    const d = sortAirdropTransfers(dedupeAirdropTransfers(a));
    expect(d.map((r) => r.to)).toEqual(["alice.wam", "z.wam"]);
    expect(paginateAirdrop(d, 1, 1)).toMatchObject({ page: 1, pages: 2, items: [d[0]] });
    expect(paginateAirdrop(d, 9, 1).page).toBe(2);
    expect(AIRDROP_PAGE_SIZE).toBe(25);
  });

  it("sums 4-decimal SAT without float drift", () => {
    const rows = parseAirdropTransfers([
      act({ global_sequence: 1 }, { to: "a.wam", quantity: "136363.6363 SAT" }),
      act({ global_sequence: 2 }, { to: "b.wam", quantity: "11.9189 SAT" }),
      act({ global_sequence: 3 }, { to: "c.wam", quantity: "9863624.4083 SAT" }),
    ], 5e8);
    expect(summarizeAirdrop(rows).total).toBe(9_999_999.9635);
  });

  it("never emits unescaped HTML for hostile account or tx id", () => {
    const html = airdropTableHtml([{
      trxId: `"><img src=x onerror=alert(1)>`,
      to: `<script>alert(1)</script>`,
      quantity: 1,
      memo: `<b>${AIRDROP_MEMO_PREFIX}</b>`,
      timestamp: "",
      blockNum: 1,
      globalSequence: "1",
    }]);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/onerror=/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("href=\"javascript:");
  });

  it("only links well-formed WAX names and 64-char tx ids", () => {
    const good = airdropTableHtml([{
      trxId: "c7dc4b012e668c9826106a7e6f73db6858b9a283aaf16e32bd0ab775f9d8f7b2",
      to: "af3bi.wam",
      quantity: 11.9189,
      memo,
      timestamp: "",
      blockNum: 1,
      globalSequence: "1",
    }]);
    expect(good).toContain("https://waxblock.io/account/af3bi.wam");
    expect(good).toContain("https://waxblock.io/transaction/c7dc4b012e668c9826106a7e6f73db6858b9a283aaf16e32bd0ab775f9d8f7b2");
  });
});

describe("satPools", () => {
  it("keeps only SAT@sattoken1111 pools, either side, biggest SAT first", () => {
    const t = (symbol: string, contract: string, quantity: number) => ({ symbol, contract, quantity });
    const r = satPools([
      { id: 1, fee: 3000, tokenA: t("LEEF", "leefmaincorp", 10), tokenB: t("SAT", "sattoken1111", 5) },
      { id: 2, fee: 10000, tokenA: t("SAT", "sattoken1111", 50), tokenB: t("USDC", "wrap.alcor", 1) },
      { id: 3, fee: 3000, tokenA: t("SAT", "fake.token", 999), tokenB: t("WAX", "eosio.token", 1) },
      { id: 13234, fee: 10000, tokenA: t("WAXUSDT", "eth.token", 1), tokenB: t("SAT", "sattoken1111", 11) },
      { id: 13238, fee: 3000, tokenA: t("WAXWBTC", "eth.token", 1), tokenB: t("SAT", "sattoken1111", 1) },
    ], "sattoken1111");
    expect(r.map((p) => p.id)).toEqual([2, 13234, 1, 13238]);
    expect(r[0]).toMatchObject({ pair: "SAT/USDC", sat: 50, other: 1, otherSym: "USDC" });
  });
});

describe("official locked SAT LPs", () => {
  const now = 1_776_000_000; // 2026-04-ish, well before Oct 2068
  const accounts = [
    {
      owner: "smartafees11",
      positions: [
        { id: 153128, owner: "smartafees11", pool: 12905, isLocked: true, lockedUntil: 3118144759, amountA: "1612101927.6269 LEEF", amountB: "6599380.6178 SAT", closed: false },
      ],
    },
    {
      owner: "smart.ass",
      positions: [
        { id: 155666, pool: 12905, isLocked: true, lockedUntil: 3118144086, amountA: "1760212.7325 LEEF", amountB: "10783.0000 SAT", closed: false },
        { id: 155692, pool: 12905, isLocked: false, lockedUntil: null, amountA: "610729.1193 LEEF", amountB: "3634.4322 SAT", closed: false },
        { id: 155741, pool: 12925, isLocked: false, amountA: "0.16047980 WAX", amountB: "20.2871 SAT", closed: false },
        { id: 151454, pool: 12361, isLocked: false, amountA: "15.65684315 WAX", amountB: "0.052137 USDC", closed: false },
        { id: 155700, pool: 13232, isLocked: true, lockedUntil: 3118144086, amountA: "500.0000 SAT", amountB: "10.000000 USDC", closed: false },
        { id: 132340, pool: 13234, isLocked: true, lockedUntil: 3118144086, amountA: "1 WAXUSDT", amountB: "99.0000 SAT", closed: false },
        { id: 132380, pool: 13238, isLocked: true, lockedUntil: 3118144086, amountA: "1 WAXWBTC", amountB: "88.0000 SAT", closed: false },
        { id: 155701, pool: 12905, isLocked: true, lockedUntil: 3118144086, amountA: "1 LEEF", amountB: "1.0000 SAT", closed: true },
      ],
    },
    {
      owner: "smartatrader",
      positions: [
        { id: 153124, owner: "smartatrader", pool: 12405, isLocked: true, lockedUntil: 3118144086, amountA: "2.31718598 WAX", amountB: "0.002788 USDT", closed: false },
      ],
    },
  ];

  it("lists official LP wallets including smart.ass", () => {
    expect([...OFFICIAL_LP_ACCOUNTS]).toEqual(["smartafees11", "smart.ass", "smartatrader"]);
  });

  it("collects only open SAT positions on official accounts, including 13234 and 13238", () => {
    const rows = collectOfficialSatLpPositions(accounts);
    expect(rows.map((r) => r.id).sort((a, b) => a - b)).toEqual([132340, 132380, 153128, 155666, 155692, 155700, 155741]);
    expect(rows.find((r) => r.id === 155700)).toMatchObject({ pair: "SAT/USDC", sat: 500, owner: "smart.ass" });
  });

  it("sums locked SAT across official accounts and SAT pairs", () => {
    const locked = officialLockedSatLps(accounts, [
      { pos_id: 153128, unlockTime: 3118144759 },
      { pos_id: 155666, unlockTime: 3118144086 },
      { pos_id: 155700, unlockTime: 3118144086 },
    ], now);
    expect(locked.map((r) => r.id)).toEqual([153128, 155666, 155700, 132340, 132380]);
    expect(locked[0]).toMatchObject({ owner: "smartafees11", pool: 12905, pair: "SAT/LEEF", sat: 6599380.6178, unlockTime: 3118144759 });
    expect(locked[1]).toMatchObject({ owner: "smart.ass", pool: 12905, pair: "SAT/LEEF", sat: 10783, unlockTime: 3118144086 });
    expect(locked[2]).toMatchObject({ owner: "smart.ass", pool: 13232, pair: "SAT/USDC", sat: 500 });
    expect(locked[3]).toMatchObject({ owner: "smart.ass", pool: 13234, pair: "SAT/WAXUSDT", sat: 99 });
    expect(locked[4]).toMatchObject({ owner: "smart.ass", pool: 13238, pair: "SAT/WAXWBTC", sat: 88 });
    expect(lockedSatTotal(locked)).toBeCloseTo(6610850.6178, 4);
  });

  it("treats the swap.alcor locks table as authoritative when the API isUnlocked", () => {
    const locked = officialLockedSatLps([
      { owner: "smart.ass", positions: [
        { id: 155666, pool: 12905, isLocked: false, lockedUntil: null, amountA: "1 LEEF", amountB: "10783.0000 SAT" },
      ] },
    ], [{ pos_id: 155666, unlockTime: 3118144086 }], now);
    expect(locked).toHaveLength(1);
    expect(locked[0].sat).toBe(10783);
    expect(locked[0].unlockTime).toBe(3118144086);
  });

  it("ignores expired locks and unlocked SAT positions", () => {
    const locked = officialLockedSatLps([
      { owner: "smartafees11", positions: [
        { id: 1, pool: 12905, isLocked: true, lockedUntil: now - 10, amountA: "1 LEEF", amountB: "100.0000 SAT" },
        { id: 2, pool: 12905, isLocked: false, amountA: "1 LEEF", amountB: "200.0000 SAT" },
        { id: 3, pool: 12925, isLocked: true, lockedUntil: now + 10, amountA: "1 WAX", amountB: "50.0000 SAT" },
      ] },
    ], [{ pos_id: 1, unlockTime: now - 10 }], now);
    expect(locked.map((r) => r.id)).toEqual([3]);
    expect(lockedSatTotal(locked)).toBe(50);
  });

  it("counts an isLocked position with no unlock timestamp", () => {
    const locked = officialLockedSatLps([
      { owner: "smartafees11", positions: [
        { id: 9, pool: 12905, isLocked: true, amountA: "1 LEEF", amountB: "12.5000 SAT" },
      ] },
    ], [], now);
    expect(locked).toEqual([expect.objectContaining({ id: 9, sat: 12.5, unlockTime: 0 })]);
  });

  it("only picks pos 153128 when it is still an open locked SAT LP", () => {
    const locked = officialLockedSatLps(accounts, [{ pos_id: 153128, unlockTime: 3118144759 }], now);
    const hit = pickLockedPosition(accounts, locked, 153128, "smartafees11");
    expect(hit).toMatchObject({ id: 153128, isLocked: true, closed: false });
    expect(pickLockedPosition(accounts, [], 153128, "smartafees11")).toBeUndefined();
    const closed = pickLockedPosition(
      [{ owner: "smartafees11", positions: [{ id: 153128, pool: 12905, closed: true, isLocked: true, amountB: "1 SAT" }] }],
      [{ id: 153128, owner: "smartafees11", pool: 12905, pair: "SAT/LEEF", sat: 1, unlockTime: now + 10 }],
      153128,
      "smartafees11",
    );
    expect(closed).toBeUndefined();
  });

  it("uses the fetched account when a position omits owner", () => {
    const rows = collectOfficialSatLpPositions([
      { owner: "smart.ass", positions: [{ id: 155666, pool: 12905, amountA: "1 LEEF", amountB: "1.0000 SAT" }] },
    ]);
    expect(rows[0].owner).toBe("smart.ass");
  });
});

describe("stake maths", () => {
  it("pays 75/25 of 100 SAT and holds a reward when nobody is staked", () => {
    const incoming = 1_000_000n;
    const total = 40_000_000n;
    const acc = accIncrease(incoming, total);
    expect(pendingReward(30_000_000n, acc, 0n)).toBe(750_000n);
    expect(pendingReward(10_000_000n, acc, 0n)).toBe(250_000n);
    expect(accIncrease(incoming, 0n)).toBe(0n);
    expect(pendingReward(30_000_000n, acc, acc)).toBe(0n);
    expect(STAKE_SCALE).toBe(10n ** 18n);
  });

  it("quorum is of votable stake and approval is of votes cast", () => {
    const snapshot = 41_100_000n;
    expect(quorumReached(10_000_000n, 0n, snapshot, 5500)).toBe(false);
    expect(quorumReached(30_000_000n, 10_000_000n, snapshot, 5500)).toBe(true);
    expect(approvalReached(30_000_000n, 10_000_000n, 5000)).toBe(true);
    expect(approvalReached(1n, 2n, 5000)).toBe(false);
  });

  it("caps an airdrop at 25% and rejects bad splits", () => {
    expect(airdropWithinCap(50_000_000n, 200_000_000n)).toBe(true);
    expect(airdropWithinCap(50_000_001n, 200_000_000n)).toBe(false);
    expect(splitError([3000, 2000, 2000, 2000, 1000])).toBeNull();
    expect(splitError([500, 2000, 3000, 2000, 2500])).toBe("satlp min");
    expect(limitsError(200, 800)).toBeNull();
    expect(limitsError(400, 300)).toBe("max_in>daily");
    expect(classifyStakeMemo("vest", true)).toBe("reward");
    expect(classifyStakeMemo("vest", false)).toBe("reject");
    expect(classifyStakeMemo("", false)).toBe("stake");
  });

  it("treats a missing or foreign code hash as do-not-use", () => {
    expect(stakeCodeNote("")).toMatch(/has not been created/);
    expect(stakeCodeNote("0".repeat(64))).toMatch(/has no contract code yet/);
    expect(stakeCodeNote("0".repeat(64))).not.toMatch(/has not been created/);
    expect(stakeCodeNote(STAKE_CODE_SHA256)).toMatch(/matches the published/);
    expect(stakeCodeNote("ab".repeat(32))).toMatch(/does not match/);
    expect(stakeBoundsHtml()).toContain("<code>setsplit</code>");
    const hostile = stakeBoundsHtml([["<b>", "x", "y"]]);
    expect(hostile).not.toContain("<b>");
    expect(hostile).toContain("&" + "lt;b&" + "gt;");
  });
});

describe("claimable reward math", () => {
  it("joins the 128-bit accumulator and adds stale pending_rewards", () => {
    const incoming = 1_000_000n;
    const total = 40_000_000n;
    const acc = accIncrease(incoming, total);
    const hi = acc >> 64n;
    const lo = acc & ((1n << 64n) - 1n);
    expect(join128(hi, lo)).toBe(acc);
    expect(join128(String(hi), String(lo))).toBe(acc);
    // Stored pending is stale (100), plus unpaid increment 750_000 on 30 SAT.
    const claimable = claimableUnits(
      { amount: 30_000_000n, paid_hi: 0, paid_lo: 0, pending_rewards: 100 },
      { rpt_hi: hi, rpt_lo: lo },
    );
    expect(claimable).toBe(750_100n);
    expect(claimableUnits(
      { amount: 30_000_000n, paid_hi: hi, paid_lo: lo, pending_rewards: 750_000n },
      { rpt_hi: hi, rpt_lo: lo },
    )).toBe(750_000n);
    expect(claimableUnits(
      { amount: 0n, paid_hi: 0, paid_lo: 0, pending_rewards: 5 },
      { rpt_hi: hi, rpt_lo: lo },
    )).toBe(5n);
  });

  it("formats and parses 4-decimal SAT", () => {
    expect(formatSat(12_345_6789n)).toBe("12,345.6789");
    expect(formatSat(0n)).toBe("0.0000");
    expect(parseSatInput("12,345.6789")).toBe(123456789n);
    expect(parseSatInput("1.5")).toBe(15_000n);
    expect(parseSatInput("1.55555")).toBeNull();
    expect(parseSatInput("-1")).toBeNull();
  });
});

describe("hash gate", () => {
  it("enables signing only when two nodes agree on the published hash and the contract is inited", () => {
    expect(stakeCodeLive(STAKE_CODE_SHA256)).toBe(true);
    expect(stakeCodeLive("0x" + STAKE_CODE_SHA256.toUpperCase())).toBe(true);
    expect(stakeCodeLive("0".repeat(64))).toBe(false);
    expect(stakeCodeLive("")).toBe(false);
    expect(stakeCodeLive("ab".repeat(32))).toBe(false);
    expect(signingAllowed(STAKE_CODE_SHA256, 2, true)).toBe(true);
    expect(signingAllowed(STAKE_CODE_SHA256, 1, true)).toBe(false);
    expect(signingAllowed(STAKE_CODE_SHA256, 2, false)).toBe(false);
    expect(signingAllowed("", 2, true)).toBe(false);
    expect(signingAllowed("ab".repeat(32), 2, true)).toBe(false);
  });
  it("refuses a single-node quorum for signing reads", () => {
    expect(requireQuorum({ value: "ok", agreed: 2, asked: 2 })).toBe("ok");
    expect(() => requireQuorum({ value: "lie", agreed: 1, asked: 3 })).toThrow(/did not agree/);
  });
});

describe("stake actions", () => {
  it("builds ABI-accurate actions", () => {
    expect(stakeTransferAction("alice.wam", 15_000n)).toEqual({
      account: SAT_CONTRACT,
      name: "transfer",
      data: { from: "alice.wam", to: STAKE_ACCOUNT, quantity: "1.5000 SAT", memo: "stake" },
    });
    expect(unstakeAction("alice.wam", 15_000n)).toEqual({
      account: STAKE_ACCOUNT,
      name: "unstake",
      data: { owner: "alice.wam", amount: "15000" },
    });
    expect(claimAction("alice.wam")).toEqual({ account: STAKE_ACCOUNT, name: "claim", data: { owner: "alice.wam" } });
    expect(withdrawAction("alice.wam")).toEqual({ account: STAKE_ACCOUNT, name: "withdraw", data: { owner: "alice.wam" } });
    expect(compoundAction(STAKE_AIRDROP_ACCOUNT)).toEqual({
      account: STAKE_ACCOUNT,
      name: "compound",
      data: { account: STAKE_AIRDROP_ACCOUNT },
    });
    expect(stakerCompoundActions("alice.wam", 15_000n)).toEqual([
      { account: STAKE_ACCOUNT, name: "claim", data: { owner: "alice.wam" } },
      { account: SAT_CONTRACT, name: "transfer", data: { from: "alice.wam", to: STAKE_ACCOUNT, quantity: "1.5000 SAT", memo: "stake" } },
    ]);
  });

  it("gates unstake, withdraw and claim the same way the contract does", () => {
    expect(canUnstake({ amount: 1n, nowSec: 10, voteLockUntil: 20, isAirdrop: false })).toBe(false);
    expect(canUnstake({ amount: 1n, nowSec: 20, voteLockUntil: 20, isAirdrop: false })).toBe(true);
    expect(canUnstake({ amount: 1n, nowSec: 30, voteLockUntil: 0, isAirdrop: true })).toBe(false);
    expect(canWithdraw({ cooling: 1n, nowSec: 10, ready: 20, isAirdrop: false })).toBe(false);
    expect(canWithdraw({ cooling: 1n, nowSec: 20, ready: 20, isAirdrop: false })).toBe(true);
    expect(canClaim({ claimable: 0n, isAirdrop: false })).toBe(false);
    expect(canClaim({ claimable: 1n, isAirdrop: false })).toBe(true);
    expect(canClaim({ claimable: 1n, isAirdrop: true })).toBe(false);
    expect(canCompound({ claimable: 1n, isAirdrop: false })).toBe(true);
    expect(canCompound({ claimable: 1n, isAirdrop: true })).toBe(false);
    expect(canCompoundAirdrop({ claimable: 1n, isAirdrop: true })).toBe(true);
    expect(canCompoundAirdrop({ claimable: 1n, isAirdrop: false })).toBe(false);
  });
});

describe("vesting and APR", () => {
  it("vests linearly after the cliff", () => {
    const s = { id: 1, beneficiary: "smartastake1", category: "rewards", total: 1000n, claimed: 100n, start: 0, cliff_secs: 100, duration_secs: 100 };
    expect(vestProgress(s, 50).inCliff).toBe(true);
    expect(vestProgress(s, 50).vested).toBe(0n);
    expect(vestProgress(s, 150).vested).toBe(500n);
    expect(vestProgress(s, 150).claimable).toBe(400n);
    expect(vestProgress(s, 200).done).toBe(true);
    expect(vestProgress(s, 200).vested).toBe(1000n);
  });
  it("estimates APR from an annual flow", () => {
    expect(vestAnnualUnits(4_000n, 31_557_600)).toBe(4_000n);
    expect(estimatedAprPct(200n, 100n)).toBe(200);
    expect(estimatedAprPct(0n, 100n)).toBe(0);
  });
});

describe("staker privacy", () => {
  it("names official SAT accounts and hides everyone else", () => {
    expect(stakeDisplayName("smartadrop11")).toEqual({ official: true, label: "smartadrop11" });
    expect(stakeDisplayName("alice.wam")).toEqual({ official: false, label: "Private staker" });
    const ranked = rankStakers([
      { owner: "smartadrop11", amount: 100n },
      { owner: "alice.wam", amount: 50n },
    ], 50n, { novote: ["smartadrop11"] });
    expect(ranked.map((r) => r.label)).toEqual(["Private staker"]);
    expect(ranked[0].owner).toBe("");
    expect(ranked[0].official).toBe(false);
    expect(ranked[0].share).toBe("100.00%");
  });
});

describe("live plans and hashes", () => {
  it("maps on-chain plans 1-3 plus USDT +10 ids", () => {
    const rows = livePlanRows([
      { id: 1, price: { quantity: "213.00000000 WAX", contract: "eosio.token" }, days: 30, active: 1 },
      { id: 11, price: { quantity: "0.975000 USDT", contract: "wrap.alcor" }, days: 30, active: 1 },
    ]);
    expect(rows[0]).toMatchObject({ wax: 213, usdt: 0.975, stars: "75", active: true });
  });
  it("classifies get_code_hash results", () => {
    expect(codeHashKind(STAKE_CODE_SHA256)).toBe("code");
    expect(codeHashKind("0".repeat(64))).toBe("empty");
    expect(codeHashKind("")).toBe("missing");
    expect(shortHash(STAKE_CODE_SHA256)).toMatch(/…/);
  });
  it("uses greymass then pink.gg and waxsweden", () => {
    expect(WAX_RPC_NODES[0]).toBe("https://wax.greymass.com");
    expect(WAX_RPC_NODES).toContain("https://wax.pink.gg");
    expect(WAX_RPC_NODES).toContain("https://api.waxsweden.org");
  });
});
