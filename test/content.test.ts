import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stakeBoundsHtml } from "../src/lib";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

describe("public copy", () => {
  it("does not describe the first airdrop as upcoming", () => {
    expect(html).not.toMatch(/Once the Telegram bot is live/);
    expect(html).not.toMatch(/exact split still being decided/);
    expect(html).not.toMatch(/Taken at an unannounced time/);
    expect(html).toMatch(/first SAT airdrop was sent on 9 Nov 2026/);
    expect(html).toMatch(/SATDROP:20261108:v2:5518f421926a/);
    expect(html).toMatch(/9,999,999\.9635 SAT/);
    expect(html).toMatch(/706 wallets/);
  });

  it("says SAT is a WAX token, not Bitcoin satoshis, and that all 100M is issued", () => {
    expect(html).toMatch(/not Bitcoin satoshis/);
    expect(html).toMatch(/SAT@sattoken1111/);
    expect(html).toMatch(/All 100,000,000 SAT has been issued/);
    expect(html).toMatch(/100,000,000/);
  });

  it("does not claim the contracts are audited", () => {
    for (const text of [html, main, readme]) {
      expect(text).not.toMatch(/have been audited/i);
      expect(text).not.toMatch(/have been independently audited/i);
      expect(text).not.toMatch(/\bare independently audited/i);
      expect(text).not.toMatch(/\bare audited/i);
    }
    expect(html).toMatch(/not independently audited/);
    expect(html).toMatch(/These contracts are not independently audited/);
  });

  it("uses only t.me/leefmaincorp as the community Telegram and sat-info.vercel.app as the canonical host", () => {
    expect(html).not.toMatch(/href=["'][^"']*t\.me\/leeftoken/i);
    expect(main).not.toMatch(/t\.me\/leeftoken/i);
    expect(html).toContain("https://t.me/leefmaincorp");
    expect(html).toContain('href="https://sat-info.vercel.app/"');
    expect(html).not.toMatch(/smart-ass-trading\.vercel\.app/);
    expect(readme).toContain("https://t.me/leefmaincorp");
  });

  it("keeps the staking UI behind a not-live banner and disabled signing buttons", () => {
    expect(html).toMatch(/id="stake"/);
    expect(html).toMatch(/Staking not live yet — contract not deployed, not audited/);
    expect(html).toMatch(/Do not send SAT/);
    expect(html).toContain("https://github.com/leeftoken/sat-contracts/tree/main/smartastake");
    expect(html).toContain("557f65faa57a6cdfa500f3ae218fd45db6009314ba399ae55e16e7a90a9c3d79");
    expect(html).toContain(stakeBoundsHtml());
    expect(html).not.toMatch(/staking is live/i);
    expect(html).not.toMatch(/stake now/i);
    expect(html).toMatch(/Stake SAT/);
    expect(html).toMatch(/id="stake-submit"[^>]*disabled/);
    expect(html).toMatch(/id="unstake-submit"[^>]*disabled/);
    expect(html).toMatch(/id="withdraw-submit"[^>]*disabled/);
    expect(html).toMatch(/id="claim-submit"[^>]*disabled/);
    expect(html).toMatch(/id="compound-submit"[^>]*disabled/);
    expect(html).toMatch(/id="tab-gov"/);
    expect(html).not.toMatch(/Governance \(coming soon\)/);
    expect(html).toContain("https://t.me/leefmaincorp");
  });
});

  it("lists official SAT accounts including smart.ass and excludes personal wallets", () => {
    expect(main).toMatch(/\["smart\.ass"/);
    expect(main).toContain("https://waxblock.io/account/");
    expect(html).toContain('id="accounts"');
    for (const wallet of ["danishcrypto", "dustwizard42", "mywaxgallery", "skgaw.wam", "qu.ui.wam", "niftywarlord"]) {
      expect(main).not.toMatch(new RegExp(`\\["${wallet.replace(".", "\\.")}"`));
    }
  });

  it("uses only waxblock.io or Alcor for WAX and pool links, never wx.network or eosauthority", () => {
    for (const text of [html, main, readme]) {
      expect(text).not.toMatch(/wx\.network/i);
      expect(text).not.toMatch(/eosauthority\.com/i);
    }
  });

  it("shows 23.77M user rewards and both current official locked LP positions", () => {
    expect(html).toMatch(/23\.77M SAT/);
    expect(html).not.toMatch(/23\.75M SAT/);
    expect(html).toMatch(/153128/);
    expect(html).toMatch(/155666/);
    expect(html).toMatch(/22 Oct 2068/);
    expect(html).toContain('id="lockedlps"');
    expect(html).toContain('href="#lockedlps">Locked LPs</a>');
    expect(main).toContain("OFFICIAL_LP_ACCOUNTS");
    expect(main).toContain("officialLockedSatLps");
    expect(main).not.toMatch(/const LOCK_POS\s*=/);
  });


describe("dashboard navigation and live status controls", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

  it("puts the live dashboard before explanatory detail and exposes manual refresh", () => {
    expect(html.indexOf('id="flywheel"')).toBeLessThan(html.indexOf('id="stats"'));
    expect(html.indexOf('id="start"')).toBeLessThan(html.indexOf('id="stats"'));
    expect(html.indexOf('id="stats"')).toBeLessThan(html.indexOf('id="what"'));
    expect(html).toContain('id="refresh-now"');
    expect(html).toContain('id="status-announcement"');
    expect(html).toContain('href="#satpools">Pools</a>');
    expect(html).toContain('id="command"');
    expect(html).toContain("Smart Ass Flywheel");
    expect(html).toContain("t.me/leefmaincorp");
    expect(html).toContain("https://github.com/leeftoken/sat-site");
  });

  it("keeps SAT snapshot metrics readable in a two-column mobile layout", () => {
    expect(css).toContain(".metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }");
    expect(css).toContain(".metrics:not(.stake-metrics) .metric:last-child { grid-column: 1 / -1; }");
  });

  it("uses a short active refresh cadence and renders data quality", () => {
    expect(main).toContain("SAT_REFRESH_INTERVAL_MS");
    expect(main).toContain("renderDataStatus");
    expect(main).toContain("status-announcement");
  });
});
