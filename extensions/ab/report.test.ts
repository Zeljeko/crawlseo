import { describe, expect, it } from "vitest";
import { compareIssues, delta, reportEmail, reportRecipients, reportSections, weekSearch, type WeeklyReport } from "./report";

const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe("reportRecipients", () => {
  it("splits, lowercases, dedupes and drops junk", () => {
    expect(reportRecipients({ AB_REPORT_EMAILS: "Zj@ab.test, zj@ab.test  boss@ab.test,,nope" })).toEqual(["zj@ab.test", "boss@ab.test"]);
    expect(reportRecipients({})).toEqual([]);
  });
});

describe("compareIssues", () => {
  it("lists new and fixed problems by kind, biggest first", () => {
    const before = [
      { type: "MISSING_DESCRIPTION", url: "/a" },
      { type: "MISSING_DESCRIPTION", url: "/b" },
      { type: "BROKEN_LINK", url: "/x" },
    ];
    const now = [
      { type: "MISSING_DESCRIPTION", url: "/a" },
      { type: "MISSING_ALT", url: "/c" },
      { type: "MISSING_ALT", url: "/d" },
      { type: "BROKEN_LINK", url: "/y" },
    ];
    const r = compareIssues(before, now);
    expect(r.added).toEqual([
      { type: "MISSING_ALT", title: "Images without a description", count: 2 },
      { type: "BROKEN_LINK", title: "Broken links", count: 1 },
    ]);
    expect(r.fixed.map((f) => [f.type, f.count])).toEqual([
      ["BROKEN_LINK", 1],
      ["MISSING_DESCRIPTION", 1],
    ]);
  });
});

describe("weekSearch", () => {
  it("compares the last 7 days with data to the 7 before", () => {
    const rows = [
      { date: day("2026-12-06"), clicks: 3, impressions: 100 },
      { date: day("2026-11-30"), clicks: 2, impressions: 50 },
      { date: day("2026-11-29"), clicks: 1, impressions: 40 },
      { date: day("2026-11-23"), clicks: 9, impressions: 9 },
      { date: day("2026-11-22"), clicks: 100, impressions: 100 },
    ];
    expect(weekSearch(rows, day("2026-12-08").getTime())).toEqual({
      from: "2026-11-30",
      to: "2026-12-06",
      clicks: 5,
      impressions: 150,
      clicksBefore: 10,
      impressionsBefore: 49,
    });
  });

  it("is null without data and has no comparison without an earlier week", () => {
    expect(weekSearch([])).toBeNull();
    const only = weekSearch([{ date: day("2026-12-06"), clicks: 1, impressions: 2 }], day("2026-12-08").getTime());
    expect(only?.clicksBefore).toBeNull();
  });
});

describe("delta", () => {
  it("formats changes", () => {
    expect(delta(5, 3)).toBe("+2");
    expect(delta(3, 5)).toBe("-2");
    expect(delta(3, 3)).toBe("no change");
    expect(delta(3, null)).toBeNull();
  });
});

const base: WeeklyReport = {
  siteId: "s1",
  domain: "ab.test",
  scanError: null,
  scan: { at: day("2026-12-07"), health: 86, pages: 41, problems: 120 },
  previousScan: { at: day("2026-11-30"), health: 84, problems: 125 },
  added: [{ type: "BROKEN_LINK", title: "Broken links", count: 1 }],
  fixed: [{ type: "MISSING_DESCRIPTION", title: "Pages without a meta description", count: 6 }],
  search: { from: "2026-11-30", to: "2026-12-06", clicks: 5, impressions: 150, clicksBefore: 10, impressionsBefore: 49 },
  ai: { pending: 2, writtenThisWeek: 3, spendThisWeekUsd: 0.03 },
};

describe("reportEmail", () => {
  it("states health, changes, search and AI in plain words", () => {
    const m = reportEmail(["zj@ab.test"], base, "https://app.test");
    expect(m.subject).toBe("Weekly report: ab.test, health 86/100");
    expect(m.text).toContain("Health score: 86/100 (+2 since Nov 30).");
    expect(m.text).toContain("Problems found: 120 on 41 pages (-5).");
    expect(m.text).toContain("  - Broken links: 1");
    expect(m.text).toContain("  - Pages without a meta description: 6");
    expect(m.text).toContain("Clicks: 5 (-5 vs the week before).");
    expect(m.text).toContain("2 suggestions are waiting for review.");
    expect(m.text).toContain("AI cost about 3 cents");
    expect(m.text).toContain("https://app.test/sites/s1/ab/dashboard");
    expect(m.html).toContain('href="https://app.test/sites/s1/ab"');
  });

  it("escapes HTML and keeps the subject on one line", () => {
    const m = reportEmail(["a@b.test"], { ...base, domain: "<b>x</b>\nevil" }, null);
    expect(m.html).not.toContain("<b>x</b>");
    expect(m.subject).not.toMatch(/\n/);
    expect(m.html).not.toContain("href=");
  });

  it("says when the scan did not finish and when nothing waits", () => {
    const r = { ...base, scanError: "the scan ran out of time", ai: { pending: 0, writtenThisWeek: 0, spendThisWeekUsd: 0 } };
    const { headline, sections } = reportSections(r);
    expect(headline).toBe("Weekly report: ab.test (scan did not finish)");
    expect(sections[0].lines[0]).toContain("did not finish (the scan ran out of time)");
    expect(sections.at(-1)!.lines).toEqual(["Nothing is waiting for review.", "No new AI suggestions this week."]);
  });

  it("handles a site with no scan and no search data", () => {
    const r = { ...base, scan: null, previousScan: null, added: [], fixed: [], search: null };
    const { sections } = reportSections(r);
    expect(sections.map((s) => s.heading)).toEqual(["Website scan", "Google search", "AI Optimizer"]);
    expect(sections[0].lines).toEqual(["No scan has finished yet."]);
  });
});
