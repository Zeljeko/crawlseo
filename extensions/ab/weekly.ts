import type { PrismaClient } from "@prisma/client";
import { runJobNow } from "@/lib/jobs/dispatch";
import { requestCrawl } from "@/lib/jobs/site-jobs";
import { sendEmail, type EmailMessage, type EmailResult } from "@/lib/email/send";
import { appUrl } from "@/lib/webhooks/deliver";
import { logAudit } from "./audit";
import { gatherWeeklyReport, reportEmail, reportRecipients } from "./report";

/*
 * The weekly scan and report (cron: app/api/ab/cron/weekly, Mondays 00:00
 * UTC = 8:00 Manila, vercel.json). Per site: scan inside this request (no
 * worker on Vercel runs scheduled crawls), compare with last week, email
 * AB_REPORT_EMAILS through the SMTP_* settings, log to AbAuditLog.
 * A site that got a report in the last 6 days is skipped unless `force`, so
 * a cron retry never sends twice.
 */

const DAY = 86_400_000;
export const REPORT_SENT = "report.sent";
export const REPORT_FAILED = "report.failed";

export type SiteOutcome = { siteId: string; status: "sent" | "skipped" | "failed"; detail?: string };

type Deps = {
  now?: () => number;
  send?: (m: EmailMessage) => Promise<EmailResult>;
  runJob?: typeof runJobNow;
  env?: Record<string, string | undefined>;
};

function short(s: string | null | undefined, fallback: string): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  if (!t) return fallback;
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

/** Scans one site now. Returns null when the scan finished, else why not. */
async function scanNow(db: PrismaClient, site: { id: string; userId: string }, deadline: number, runJob: typeof runJobNow): Promise<string | null> {
  const req = await requestCrawl(db, site, { source: "schedule" });
  if (req.status === "refused") return short(req.reason, "scan refused");
  if (req.job.status === "RUNNING") return "another scan was still running";
  await runJob(db, req.job.id, { deadline });
  const job = await db.job.findUnique({ where: { id: req.job.id }, select: { status: true, lastError: true } });
  if (job?.status === "SUCCEEDED") return null;
  if (job?.status === "FAILED") return short(job.lastError, "scan failed");
  return "the scan ran out of time";
}

export async function runWeeklyReport(
  db: PrismaClient,
  opts: { force?: boolean; scanDeadline: number },
  deps: Deps = {}
): Promise<SiteOutcome[]> {
  const now = deps.now ?? Date.now;
  const send = deps.send ?? ((m: EmailMessage) => sendEmail(m));
  const runJob = deps.runJob ?? runJobNow;
  const to = reportRecipients(deps.env);
  const sites = await db.site.findMany({ select: { id: true, userId: true }, orderBy: { createdAt: "asc" } });
  const out: SiteOutcome[] = [];

  for (const site of sites) {
    if (!opts.force) {
      const recent = await db.abAuditLog.findFirst({
        where: { action: REPORT_SENT, createdAt: { gte: new Date(now() - 6 * DAY) }, details: { path: ["siteId"], equals: site.id } },
        select: { id: true },
      });
      if (recent) {
        out.push({ siteId: site.id, status: "skipped", detail: "already sent this week" });
        continue;
      }
    }

    let scanError: string | null;
    try {
      scanError = await scanNow(db, site, opts.scanDeadline, runJob);
    } catch (err) {
      scanError = short(err instanceof Error ? err.message : String(err), "scan failed");
    }

    const report = await gatherWeeklyReport(db, site.id, { now: now(), scanError });
    const base = { siteId: site.id, recipients: to.length, scanError };
    if (to.length === 0) {
      await logAudit(db, { actor: "system", action: REPORT_FAILED, targetType: "Site", targetId: site.id, details: { ...base, error: "AB_REPORT_EMAILS is not set" } });
      out.push({ siteId: site.id, status: "failed", detail: "AB_REPORT_EMAILS is not set" });
      continue;
    }
    const result = await send(reportEmail(to, report, appUrl()));
    if (result.ok) {
      await logAudit(db, { actor: "system", action: REPORT_SENT, targetType: "Site", targetId: site.id, details: { ...base, health: report.scan?.health ?? null } });
      out.push({ siteId: site.id, status: "sent" });
    } else {
      await logAudit(db, { actor: "system", action: REPORT_FAILED, targetType: "Site", targetId: site.id, details: { ...base, error: result.error } });
      out.push({ siteId: site.id, status: "failed", detail: result.error });
    }
  }
  return out;
}
