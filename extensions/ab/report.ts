import type { PrismaClient } from "@prisma/client";
import { visibleIssuesWhere } from "@/lib/crawler/issue-filter";
import type { EmailMessage } from "@/lib/email/send";
import { costInWords, issueText } from "./display";

/*
 * The weekly report email (extensions/ab/weekly.ts sends it).
 * gatherWeeklyReport reads real data only; never sample numbers.
 * The email has plain text plus simple HTML: no tracking pixel, no remote
 * image, and links only to this app (NEXTAUTH_URL).
 */

const DAY = 86_400_000;
const WEEK_DAYS = 7;

type Env = Record<string, string | undefined>;

/** Who gets the report: AB_REPORT_EMAILS, comma-separated. */
export function reportRecipients(env: Env = process.env): string[] {
  return [...new Set((env.AB_REPORT_EMAILS ?? "").split(/[,\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")))];
}

export type IssueKey = { type: string; url: string };
export type IssueChange = { type: string; title: string; count: number };

/** Problems that appeared and problems that went away between two scans, by kind, biggest first. */
export function compareIssues(before: IssueKey[], now: IssueKey[]): { added: IssueChange[]; fixed: IssueChange[] } {
  const key = (i: IssueKey) => `${i.type}\u0000${i.url}`;
  const beforeKeys = new Set(before.map(key));
  const nowKeys = new Set(now.map(key));
  const group = (list: IssueKey[]): IssueChange[] => {
    const counts = new Map<string, number>();
    for (const i of list) counts.set(i.type, (counts.get(i.type) ?? 0) + 1);
    return [...counts.entries()]
      .map(([type, count]) => ({ type, title: issueText(type).title, count }))
      .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
  };
  return {
    added: group(now.filter((i) => !beforeKeys.has(key(i)))),
    fixed: group(before.filter((i) => !nowKeys.has(key(i)))),
  };
}

type SearchRow = { date: Date; clicks: number; impressions: number };
export type WeekSearch = { from: string; to: string; clicks: number; impressions: number; clicksBefore: number | null; impressionsBefore: number | null };

/** Search Console: the last 7 days with data against the 7 days before. Null without data. */
export function weekSearch(rows: SearchRow[], now = Date.now()): WeekSearch | null {
  if (rows.length === 0) return null;
  const last = Math.min(now, Math.max(...rows.map((r) => r.date.getTime())));
  const start = last - (WEEK_DAYS - 1) * DAY;
  const prevStart = start - WEEK_DAYS * DAY;
  const sum = (list: SearchRow[]) => ({
    clicks: list.reduce((n, r) => n + r.clicks, 0),
    impressions: list.reduce((n, r) => n + r.impressions, 0),
  });
  const current = sum(rows.filter((r) => r.date.getTime() >= start && r.date.getTime() <= last));
  const previousRows = rows.filter((r) => r.date.getTime() >= prevStart && r.date.getTime() < start);
  const previous = previousRows.length ? sum(previousRows) : null;
  return {
    from: new Date(start).toISOString().slice(0, 10),
    to: new Date(last).toISOString().slice(0, 10),
    clicks: current.clicks,
    impressions: current.impressions,
    clicksBefore: previous?.clicks ?? null,
    impressionsBefore: previous?.impressions ?? null,
  };
}

export type WeeklyReport = {
  siteId: string;
  domain: string;
  /** Set when this week's scan did not finish; the report then uses the last good scan. */
  scanError: string | null;
  scan: { at: Date; health: number | null; pages: number; problems: number } | null;
  previousScan: { at: Date; health: number | null; problems: number } | null;
  added: IssueChange[];
  fixed: IssueChange[];
  search: WeekSearch | null;
  ai: { pending: number; writtenThisWeek: number; spendThisWeekUsd: number };
};

type Db = Pick<PrismaClient, "site" | "crawl" | "crawlIssue" | "auditPage" | "page" | "abSuggestion">;

/**
 * Everything the report shows, for one site. "Last week" is the newest scan
 * that finished at least 6 days before the latest one, else the one just
 * before it, so a manual scan in between does not hide the week's change.
 */
export async function gatherWeeklyReport(db: Db, siteId: string, opts: { now?: number; scanError?: string | null } = {}): Promise<WeeklyReport> {
  const now = opts.now ?? Date.now();
  const site = await db.site.findUniqueOrThrow({ where: { id: siteId }, select: { domain: true } });
  const crawls = await db.crawl.findMany({
    where: { siteId, status: "COMPLETED", finishedAt: { not: null } },
    orderBy: { finishedAt: "desc" },
    take: 20,
    select: { id: true, finishedAt: true, healthScore: true },
  });
  const latest = crawls[0] ?? null;
  const older = crawls.slice(1);
  const previous = latest
    ? (older.find((c) => c.finishedAt!.getTime() <= latest.finishedAt!.getTime() - 6 * DAY) ?? older[0] ?? null)
    : null;

  const issuesOf = (crawlId: string) =>
    db.crawlIssue.findMany({ where: visibleIssuesWhere(crawlId), select: { type: true, url: true } });
  const weekAgo = new Date(now - WEEK_DAYS * DAY);

  const [nowIssues, beforeIssues, pages, searchRows, pending, written] = await Promise.all([
    latest ? issuesOf(latest.id) : Promise.resolve([]),
    previous ? issuesOf(previous.id) : Promise.resolve([]),
    latest ? db.auditPage.count({ where: { crawlId: latest.id } }) : Promise.resolve(0),
    db.page.findMany({
      where: { siteId, date: { gte: new Date(now - 3 * WEEK_DAYS * DAY) } },
      select: { date: true, clicks: true, impressions: true },
    }),
    db.abSuggestion.count({ where: { siteId, status: "pending" } }),
    db.abSuggestion.aggregate({ where: { siteId, createdAt: { gte: weekAgo } }, _count: { _all: true }, _sum: { estCostUsd: true } }),
  ]);

  const { added, fixed } = previous ? compareIssues(beforeIssues, nowIssues) : { added: [], fixed: [] };
  return {
    siteId,
    domain: site.domain,
    scanError: opts.scanError ?? null,
    scan: latest ? { at: latest.finishedAt!, health: latest.healthScore, pages, problems: nowIssues.length } : null,
    previousScan: previous ? { at: previous.finishedAt!, health: previous.healthScore, problems: beforeIssues.length } : null,
    added,
    fixed,
    search: weekSearch(searchRows, now),
    ai: { pending, writtenThisWeek: written._count._all, spendThisWeekUsd: written._sum.estCostUsd ?? 0 },
  };
}

/* ------------------------------ Email ------------------------------ */

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function oneLine(s: string): string {
  return s.replace(/[\r\n\t]+/g, " ").trim();
}

/** "+3", "-2", "no change"; null when there is nothing to compare with. */
export function delta(now: number, before: number | null): string | null {
  if (before === null) return null;
  const d = now - before;
  if (d === 0) return "no change";
  return d > 0 ? `+${d.toLocaleString("en-US")}` : `-${Math.abs(d).toLocaleString("en-US")}`;
}

function dateText(d: Date | string): string {
  const date = typeof d === "string" ? new Date(`${d}T00:00:00Z`) : d;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "Asia/Manila" });
}

function num(n: number): string {
  return n.toLocaleString("en-US");
}

type Section = { heading: string; lines: string[] };

/** The report as sections of plain sentences; the text and the HTML email both render these. */
export function reportSections(r: WeeklyReport): { headline: string; sections: Section[] } {
  const sections: Section[] = [];

  const scanLines: string[] = [];
  if (r.scanError) scanLines.push(`This week's scan did not finish (${r.scanError}). The numbers below are from the last scan that did.`);
  if (r.scan) {
    const h = r.scan.health;
    const hb = r.previousScan?.health ?? null;
    const healthChange = h !== null && hb !== null ? delta(h, hb) : null;
    scanLines.push(`Health score: ${h ?? "n/a"}/100${healthChange ? ` (${healthChange} since ${dateText(r.previousScan!.at)})` : ""}.`);
    const pc = r.previousScan ? delta(r.scan.problems, r.previousScan.problems) : null;
    scanLines.push(`Problems found: ${num(r.scan.problems)} on ${num(r.scan.pages)} pages${pc ? ` (${pc})` : ""}.`);
    scanLines.push(`Scanned on ${dateText(r.scan.at)}.`);
  } else {
    scanLines.push("No scan has finished yet.");
  }
  sections.push({ heading: "Website scan", lines: scanLines });

  if (r.previousScan) {
    const list = (items: IssueChange[]) => items.slice(0, 5).map((i) => `${i.title}: ${num(i.count)}`);
    const lines: string[] = [];
    if (r.added.length) lines.push("New this week:", ...list(r.added).map((l) => `  ${l}`));
    if (r.fixed.length) lines.push("Fixed this week:", ...list(r.fixed).map((l) => `  ${l}`));
    if (!lines.length) lines.push("No problems appeared or went away since the last scan.");
    sections.push({ heading: "What changed", lines });
  }

  const s = r.search;
  sections.push({
    heading: "Google search",
    lines: s
      ? [
          `${dateText(s.from)} to ${dateText(s.to)}:`,
          `Clicks: ${num(s.clicks)}${s.clicksBefore !== null ? ` (${delta(s.clicks, s.clicksBefore)} vs the week before)` : ""}.`,
          `Times shown in Google: ${num(s.impressions)}${s.impressionsBefore !== null ? ` (${delta(s.impressions, s.impressionsBefore)} vs the week before)` : ""}.`,
        ]
      : ["No Search Console data yet."],
  });

  const ai = r.ai;
  sections.push({
    heading: "AI Optimizer",
    lines: [
      ai.pending === 0
        ? "Nothing is waiting for review."
        : `${num(ai.pending)} ${ai.pending === 1 ? "suggestion is" : "suggestions are"} waiting for review.`,
      ai.writtenThisWeek === 0
        ? "No new AI suggestions this week."
        : `Written this week: ${num(ai.writtenThisWeek)} (AI cost ${costInWords(ai.spendThisWeekUsd)}).`,
    ],
  });

  const health = r.scan?.health;
  const headline = r.scanError
    ? `Weekly report: ${r.domain} (scan did not finish)`
    : `Weekly report: ${r.domain}${health != null ? `, health ${health}/100` : ""}`;
  return { headline: oneLine(headline), sections };
}

export function reportEmail(to: string[], r: WeeklyReport, baseUrl: string | null): EmailMessage {
  const { headline, sections } = reportSections(r);
  const link = baseUrl ? `${baseUrl}/sites/${encodeURIComponent(r.siteId)}/ab/dashboard` : null;
  const review = baseUrl && r.ai.pending > 0 ? `${baseUrl}/sites/${encodeURIComponent(r.siteId)}/ab` : null;
  const footer = "Sent every Monday by the AI Website Optimizer.";

  const text = [
    headline,
    "",
    ...sections.flatMap((s) => [s.heading.toUpperCase(), ...s.lines.map((l) => (l.startsWith("  ") ? `  - ${l.trim()}` : l)), ""]),
    ...(link ? [`Open the Dashboard: ${link}`] : []),
    ...(review ? [`Review the suggestions: ${review}`] : []),
    "",
    footer,
  ].join("\n");

  const block = (s: Section) => {
    const parts: string[] = [`<h2 style="font-size:15px;margin:20px 0 6px;color:#0f264c">${escapeHtml(s.heading)}</h2>`];
    let list: string[] = [];
    const flush = () => {
      if (list.length) parts.push(`<ul style="margin:0 0 8px;padding-left:20px">${list.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>`);
      list = [];
    };
    for (const l of s.lines) {
      if (l.startsWith("  ")) list.push(l.trim());
      else {
        flush();
        parts.push(`<p style="margin:0 0 6px">${escapeHtml(l)}</p>`);
      }
    }
    flush();
    return parts.join("");
  };
  const button = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="display:inline-block;background:#0f264c;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;font-weight:600;margin:0 8px 8px 0">${escapeHtml(label)}</a>`;
  const html = [
    `<!doctype html><html><body style="margin:0;background:#f5f5f4;font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:14px;line-height:1.5;color:#1c1917">`,
    `<div style="max-width:560px;margin:0 auto;padding:24px;background:#fff">`,
    `<div style="font-size:12px;font-weight:700;letter-spacing:.06em;color:#0f264c;margin-bottom:8px">AI WEBSITE OPTIMIZER</div>`,
    `<h1 style="font-size:20px;margin:0 0 4px">${escapeHtml(headline)}</h1>`,
    ...sections.map(block),
    `<div style="margin-top:20px">`,
    link ? button(link, "Open the Dashboard") : "",
    review ? button(review, "Review suggestions") : "",
    `</div>`,
    `<p style="margin:16px 0 0;color:#78716c;font-size:12px">${escapeHtml(footer)}</p>`,
    `</div></body></html>`,
  ].join("");

  return { to, subject: headline, text, html };
}
