import { timingSafeEqual } from "crypto";
import { db } from "@/lib/db";
import { runWeeklyReport } from "@/extensions/ab/weekly";

/*
 * AB fork: the weekly scan and report email (extensions/ab/weekly.ts).
 * Vercel Cron calls it every Monday 00:00 UTC (vercel.json) with
 * "Authorization: Bearer <CRON_SECRET>". Without CRON_SECRET every request is
 * refused. ?force=1 sends again even if this week's report went out (for a test).
 */

export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** The scan gets this long; the rest of the 300 s is for the report and the email. */
const SCAN_BUDGET_MS = 220_000;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = Buffer.from(req.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(req: Request) {
  if (!authorized(req)) return new Response("Unauthorized", { status: 401 });
  try {
    const force = new URL(req.url).searchParams.get("force") === "1";
    const sites = await runWeeklyReport(db, { force, scanDeadline: Date.now() + SCAN_BUDGET_MS });
    return Response.json({ sites });
  } catch (error) {
    console.error("Weekly report failed:", error);
    return Response.json({ error: "Weekly report failed" }, { status: 500 });
  }
}
