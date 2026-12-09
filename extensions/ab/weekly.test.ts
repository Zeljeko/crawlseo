import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import type { EmailMessage } from "@/lib/email/send";
import { REPORT_FAILED, REPORT_SENT, runWeeklyReport } from "./weekly";

// The weekly run against the real Prisma client on PGlite. The crawl and the
// email are replaced: the stand-in crawl marks the job done and stores a scan.

let t: TestDb;
let db: PrismaClient;
const DAY = 86_400_000;
const NOW = new Date("2026-12-14T00:05:00Z").getTime();
const env = { AB_REPORT_EMAILS: "zj@ab.test" };

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  await db.user.create({ data: { id: "u1", email: "owner@ab.test" } });
  await db.site.create({ data: { id: "s1", userId: "u1", domain: "ab.test", gscProperty: "https://ab.test/" } });
  const old = await db.crawl.create({
    data: { siteId: "s1", status: "COMPLETED", startedAt: new Date(NOW - 7 * DAY), finishedAt: new Date(NOW - 7 * DAY), healthScore: 80 },
  });
  await db.crawlIssue.createMany({
    data: [
      { crawlId: old.id, url: "https://ab.test/a", type: "MISSING_DESCRIPTION", severity: "WARNING", message: "m" },
      { crawlId: old.id, url: "https://ab.test/b", type: "MISSING_DESCRIPTION", severity: "WARNING", message: "m" },
    ],
  });
  await db.page.create({ data: { siteId: "s1", url: "https://ab.test/", date: new Date(NOW - 3 * DAY), clicks: 4, impressions: 90 } });
  await db.abSuggestion.create({
    data: { siteId: "s1", type: "title", newValue: "x", model: "m", inputTokens: 1, outputTokens: 1, estCostUsd: 0.01 },
  });
}, 120_000);

afterAll(async () => {
  await t?.close();
});

beforeEach(async () => {
  await db.abAuditLog.deleteMany();
  await db.job.deleteMany();
});

/** A stand-in for runJobNow: the crawl succeeds with health 90 and one problem left. */
const goodScan = vi.fn(async (d: PrismaClient, jobId: string) => {
  const crawl = await d.crawl.create({
    data: { siteId: "s1", status: "COMPLETED", startedAt: new Date(NOW), finishedAt: new Date(NOW), healthScore: 90 },
  });
  await d.crawlIssue.create({ data: { crawlId: crawl.id, url: "https://ab.test/a", type: "MISSING_DESCRIPTION", severity: "WARNING", message: "m" } });
  await d.job.update({ where: { id: jobId }, data: { status: "SUCCEEDED", activeKey: null, finishedAt: new Date(NOW) } });
});

const failedScan = vi.fn(async (d: PrismaClient, jobId: string) => {
  await d.job.update({ where: { id: jobId }, data: { status: "FAILED", activeKey: null, lastError: "site returned 503" } });
});

function sender() {
  const sent: EmailMessage[] = [];
  return { sent, send: vi.fn(async (m: EmailMessage) => (sent.push(m), { ok: true as const })) };
}

const run = (deps: Parameters<typeof runWeeklyReport>[2], force = false) =>
  runWeeklyReport(db, { force, scanDeadline: NOW + 200_000 }, { now: () => NOW, env, ...deps });

describe("runWeeklyReport", () => {
  it("scans, compares with last week, emails and logs", async () => {
    const { sent, send } = sender();
    expect(await run({ send, runJob: goodScan as never })).toEqual([{ siteId: "s1", status: "sent" }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["zj@ab.test"]);
    expect(sent[0].subject).toBe("Weekly report: ab.test, health 90/100");
    expect(sent[0].text).toContain("Health score: 90/100 (+10 since");
    expect(sent[0].text).toContain("Fixed this week:");
    expect(sent[0].text).toContain("Pages without a meta description: 1");
    expect(sent[0].text).toContain("Clicks: 4");
    expect(sent[0].text).toContain("1 suggestion is waiting for review.");
    const log = await db.abAuditLog.findMany();
    expect(log.map((l) => [l.action, l.actor])).toEqual([[REPORT_SENT, "system"]]);
    expect((log[0].details as { siteId: string }).siteId).toBe("s1");
  });

  it("sends once a week unless forced", async () => {
    const { sent, send } = sender();
    await run({ send, runJob: goodScan as never });
    expect(await run({ send, runJob: goodScan as never })).toEqual([{ siteId: "s1", status: "skipped", detail: "already sent this week" }]);
    expect(sent).toHaveLength(1);
    await run({ send, runJob: goodScan as never }, true);
    expect(sent).toHaveLength(2);
  });

  it("still reports when the scan fails, and says so", async () => {
    const { sent, send } = sender();
    await run({ send, runJob: failedScan as never });
    expect(sent[0].subject).toContain("scan did not finish");
    expect(sent[0].text).toContain("site returned 503");
  });

  it("logs a failure without recipients or when the email fails", async () => {
    const { send } = sender();
    expect((await run({ send, runJob: goodScan as never, env: {} }))[0].status).toBe("failed");
    expect(send).not.toHaveBeenCalled();
    const bad = vi.fn(async () => ({ ok: false as const, error: "Could not send the email: refused", retryable: false }));
    expect(await run({ send: bad, runJob: goodScan as never })).toEqual([
      { siteId: "s1", status: "failed", detail: "Could not send the email: refused" },
    ]);
    const actions = (await db.abAuditLog.findMany()).map((l) => l.action);
    expect(actions).toEqual([REPORT_FAILED, REPORT_FAILED]);
  });
});
