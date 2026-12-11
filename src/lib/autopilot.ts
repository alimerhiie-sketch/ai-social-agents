import { q, sql } from "./db";
import { addDays, todayLocal } from "./dates";
import { nextSlot } from "./publish/schedule";
import { enqueueProduce } from "./queue";
import type { Account } from "./types";

// Autopilot (account setting "approval_mode" = auto): every step that used to wait for the owner runs on its own.
// Called by the cron every 5 minutes. Each step is a cheap, idempotent SQL pass.
//   - scripts whose day has passed unproduced are expired; scripts for the next 2 days go straight to production
//   - rendered pieces skip the final review and are scheduled into the next free slot
//   - posts that failed for a temporary reason (rate limit, a missed slot) are re-slotted, up to 3 times
//   - TikTok posts that would wait on the phone page are not created (and stale ones are cancelled)
//   - the Agent Developer's proposals are applied when they pass the safety filter and score 60+
// The Manager's extra authority on autopilot (volume and posting times) lives in analytics/review.ts.

/** How far ahead scripts are sent to production. Keeps the job queue short so planning jobs aren't stuck behind it. */
const PRODUCE_AHEAD_DAYS = 2;
const MAX_POST_RETRIES = 3;
const UPGRADE_MIN_SCORE = 60;
export const EXPIRED_NOTE = "Expired:";

const RETRYABLE = /request limit|rate limit|too many|temporar|timed? ?out|try again|still processing|missed its slot|\b5\d\d\b|code: (4|17|32|613)\b/i;

export const isAutopilot = (a: Pick<Account, "approval_mode">) => a.approval_mode === "auto";

export async function runAutopilot(): Promise<string[]> {
  const out: string[] = [];
  for (const a of await q.accounts()) {
    if (!isAutopilot(a)) continue;
    try {
      const notes = [
        ...(await expireScripts(a)),
        ...(await produceUpcoming(a)),
        ...(await signOffRendered(a)),
        ...(await retryFailedPosts(a)),
        ...(await scheduleReady(a, true)),
        ...(await applyUpgrades(a)),
      ];
      if (notes.length) out.push(`${a.name} autopilot: ${notes.join("; ")}`);
    } catch (e) {
      out.push(`${a.name} autopilot error: ${(e as Error).message}`);
    }
  }
  return out;
}

async function expireScripts(a: Account): Promise<string[]> {
  const today = todayLocal();
  const late = await sql.run(
    `UPDATE content SET status = 'rejected', feedback = ?, updated_at = datetime('now')
     WHERE account_id = ? AND status IN ('scripted','approved') AND planned_date IS NOT NULL AND planned_date < ?`,
    `${EXPIRED_NOTE} its day passed before it was produced (autopilot housekeeping, not a quality judgment).`,
    a.id,
    today,
  );
  // The Manager can pause feed posts (posts_per_day 0): scripts already written for them are dropped too.
  const paused =
    a.posts_per_day === 0
      ? await sql.run(
          `UPDATE content SET status = 'rejected', feedback = ?, updated_at = datetime('now')
           WHERE account_id = ? AND status IN ('scripted','approved') AND format IN ('carousel','post')`,
          `${EXPIRED_NOTE} feed posts are paused for this account (autopilot housekeeping, not a quality judgment).`,
          a.id,
        )
      : { changes: 0 };
  const out: string[] = [];
  if (late.changes) out.push(`expired ${late.changes} script(s) for past days`);
  if (paused.changes) out.push(`dropped ${paused.changes} feed script(s) (feed posts paused)`);
  return out;
}

async function produceUpcoming(a: Account): Promise<string[]> {
  // Every fresh script is approved at once, so nothing ever sits in "To review"; production still only
  // takes the next few days, which keeps the runner's queue short.
  await sql.run("UPDATE content SET status = 'approved', updated_at = datetime('now') WHERE account_id = ? AND status = 'scripted'", a.id);
  const until = addDays(todayLocal(), PRODUCE_AHEAD_DAYS);
  const due = await sql.all<{ id: number }>(
    `SELECT id FROM content WHERE account_id = ? AND status IN ('scripted','approved') AND (planned_date IS NULL OR planned_date <= ?)
     ORDER BY planned_date IS NULL, planned_date, id LIMIT 30`,
    a.id,
    until,
  );
  let n = 0;
  for (const c of due) if ((await enqueueProduce(c.id)).length) n++;
  return n ? [`sent ${n} script(s) to production`] : [];
}

async function signOffRendered(a: Account): Promise<string[]> {
  const r = await sql.run(
    "UPDATE content SET status = 'ready', updated_at = datetime('now') WHERE account_id = ? AND status = 'review' AND media IS NOT NULL",
    a.id,
  );
  return r.changes ? [`signed off ${r.changes} rendered piece(s)`] : [];
}

/** Puts every ready piece into its next free slot. On autopilot, only on platforms that post on their own. */
export async function scheduleReady(a: Account, autoOnly: boolean): Promise<string[]> {
  const ready = await q.content({ accountId: a.id, status: "ready", limit: 100 });
  let n = 0;
  for (const c of ready) {
    if (!c.media) continue;
    const ig = !!(await q.connection(a.id, "instagram"));
    const tt = !!(await q.connection(a.id, "tiktok"));
    let want = (c.platform === "both" ? ["instagram", "tiktok"] : [c.platform]).filter((p) => a.platforms.includes(p));
    if (autoOnly) want = want.filter((p) => (p === "instagram" ? ig : tt));
    if (!want.length) continue;
    const at = await nextSlot(a, c);
    for (const platform of want)
      await sql.run(
        "INSERT INTO posts (content_id, account_id, platform, method, status, scheduled_at) VALUES (?, ?, ?, ?, 'scheduled', ?)",
        c.id,
        a.id,
        platform,
        (platform === "instagram" && ig) || (platform === "tiktok" && tt) ? "api" : "phone",
        at,
      );
    await sql.run("UPDATE content SET status = 'scheduled', updated_at = datetime('now') WHERE id = ?", c.id);
    n++;
  }
  if (autoOnly) {
    // Phone-page posts need a person: on autopilot they are cancelled instead of piling up.
    const stale = await sql.run(
      "UPDATE posts SET status = 'cancelled', error = 'Cancelled by autopilot: this platform is not connected, so it would wait for a person.' WHERE account_id = ? AND method = 'phone' AND status = 'scheduled'",
      a.id,
    );
    if (stale.changes) {
      const ids = await sql.all<{ content_id: number }>("SELECT DISTINCT content_id FROM posts WHERE account_id = ? AND method = 'phone' AND status = 'cancelled'", a.id);
      const { markContentPostedIfDone } = await import("./queue");
      for (const r of ids) await markContentPostedIfDone(r.content_id);
    }
    return [n ? `scheduled ${n} piece(s)` : "", stale.changes ? `cancelled ${stale.changes} phone-page post(s)` : ""].filter(Boolean);
  }
  return n ? [`scheduled ${n} piece(s)`] : [];
}

/** A post that failed for a temporary reason goes back to "ready" and gets a new slot. Up to 3 tries per piece. */
async function retryFailedPosts(a: Account): Promise<string[]> {
  const stale = addDays(todayLocal(), -2);
  const failed = await sql.all<{ id: number; content_id: number; error: string | null; planned_date: string | null }>(
    `SELECT p.id, p.content_id, p.error, c.planned_date FROM posts p JOIN content c ON c.id = p.content_id
     WHERE p.account_id = ? AND p.status = 'failed' AND c.status = 'scheduled' AND c.media IS NOT NULL`,
    a.id,
  );
  let n = 0;
  let gaveUp = 0;
  for (const p of failed) {
    const key = `retries:content:${p.content_id}`;
    const tries = Number(await q.setting(key, "0")) || 0;
    // Timely pieces go stale: anything planned more than 2 days ago is dropped rather than posted late.
    const tooOld = !!p.planned_date && p.planned_date < stale;
    if (!RETRYABLE.test(p.error ?? "") || tries >= MAX_POST_RETRIES || tooOld) {
      // Leave it failed (visible on the Schedule page), but stop it blocking: the piece counts as done with.
      await sql.run("UPDATE posts SET status = 'cancelled', error = ? WHERE id = ?", `Gave up (autopilot): ${p.error ?? "unknown error"}`.slice(0, 1500), p.id);
      await sql.run("UPDATE content SET status = 'rejected', feedback = ? WHERE id = ? AND status = 'scheduled'", `${EXPIRED_NOTE} it could not be posted (${(p.error ?? "").slice(0, 200)}).`, p.content_id);
      gaveUp++;
      continue;
    }
    await q.setSetting(key, String(tries + 1));
    await sql.run("UPDATE posts SET status = 'cancelled', error = ? WHERE id = ?", `Re-slotted by autopilot (try ${tries + 1}): ${p.error ?? ""}`.slice(0, 1500), p.id);
    await sql.run("UPDATE content SET status = 'ready', updated_at = datetime('now') WHERE id = ?", p.content_id);
    n++;
  }
  return [n ? `re-slotted ${n} failed post(s)` : "", gaveUp ? `gave up on ${gaveUp} post(s) that can't be fixed by retrying` : ""].filter(Boolean);
}

async function applyUpgrades(a: Account): Promise<string[]> {
  const r = await sql.run(
    `UPDATE agent_upgrades SET status = 'approved', decision_note = 'Applied automatically (autopilot: passed the safety filter, score ${UPGRADE_MIN_SCORE}+).',
       decided_at = datetime('now'), applied_at = datetime('now')
     WHERE status = 'pending' AND account_id = ? AND quality_score >= ?`,
    a.id,
    UPGRADE_MIN_SCORE,
  );
  const low = await sql.run(
    `UPDATE agent_upgrades SET status = 'rejected', decision_note = 'Skipped automatically (autopilot: score under ${UPGRADE_MIN_SCORE}).', decided_at = datetime('now')
     WHERE status = 'pending' AND account_id = ? AND quality_score < ?`,
    a.id,
    UPGRADE_MIN_SCORE,
  );
  return [r.changes ? `applied ${r.changes} agent upgrade(s)` : "", low.changes ? `skipped ${low.changes} low-scoring upgrade(s)` : ""].filter(Boolean);
}

