// What Posto does with its data, shared by the app (server.mjs) and the connector for AI apps (mcp.mjs). No HTTP here.
import { now } from "./db.mjs";
import { httpErr } from "./auth.mjs";
import { parseLocation } from "./geo.mjs";
import { detectEmployment } from "./eligibility.mjs";
import { getSetting } from "./scheduler.mjs";
import { cleanCv, cvToText } from "./cvbuild.mjs";

export const STATUSES = ["Found", "Ready to send", "Applied", "Replied", "Interviewing", "Offer", "Rejected", "Withdrawn"];
export const today = () => new Date().toISOString().slice(0, 10);
export const cap = (v, n) => String(v ?? "").slice(0, n);
export const J = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };

// labels shown on tracker cards and used by its filters
const MODE = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site" };
const TYPE = { full_time: "Full-time", part_time: "Part-time", internship: "Internship", contract: "Contract", freelance: "Freelance" };
export const modeOf = (location, remote) => MODE[parseLocation(location, { remote }).mode] || "";
export const typeOf = job => TYPE[detectEmployment(job).value] || "";

export const jobFor = (db, userId, id) => db.prepare("SELECT j.*, uj.track, uj.cv FROM user_jobs uj JOIN jobs j ON j.id = uj.job_id WHERE uj.user_id = ? AND uj.job_id = ?").get(userId, +id);

export function feed(db, userId, q) {
  const v = q.verdict, st = q.state || "new";
  const where = ["uj.user_id = ?"], args = [userId];
  if (st !== "all") { where.push("uj.state = ?"); args.push(st); }
  if (v === "fit" || v === "check") { where.push("uj.verdict = ?"); args.push(v); }
  const limit = Math.min(Math.max(+q.limit || 40, 1), 100), offset = Math.max(+q.offset || 0, 0);
  const rows = db.prepare(`SELECT uj.job_id AS id, uj.verdict, uj.score, uj.reasons_json, uj.track, uj.cv, uj.state, j.company, j.title, j.location, j.url, j.source, j.posted_at, j.first_seen, j.salary_json
    FROM user_jobs uj JOIN jobs j ON j.id = uj.job_id WHERE ${where.join(" AND ")} ORDER BY (uj.verdict = 'fit') DESC, uj.score DESC, COALESCE(j.posted_at, j.first_seen) DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) n FROM user_jobs uj WHERE ${where.join(" AND ")}`).get(...args).n;
  const ms = total === 0 ? getSetting(db, userId, "match_stats") : null;
  return { total, explain: ms ? JSON.parse(ms) : null, jobs: rows.map(r => ({ id: r.id, verdict: r.verdict, score: r.score, reasons: JSON.parse(r.reasons_json), track: r.track, cv: r.cv, state: r.state, company: r.company, title: r.title, location: r.location, url: r.url, source: r.source, posted_at: r.posted_at || r.first_seen, salary: r.salary_json ? JSON.parse(r.salary_json) : null })) };
}

export function insights(db, userId) {
  const apps = db.prepare("SELECT * FROM applications WHERE user_id = ?").all(userId);
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, 0])); apps.forEach(a => { byStatus[a.status] = (byStatus[a.status] || 0) + 1; });
  const sent = apps.filter(a => ["Applied", "Replied", "Interviewing", "Offer", "Rejected"].includes(a.status));
  const answered = sent.filter(a => ["Replied", "Interviewing", "Offer", "Rejected"].includes(a.status));
  const byCv = {}; for (const a of sent) { const k = a.cv || "(no CV set)"; (byCv[k] ||= { sent: 0, answered: 0, interviews: 0 }); byCv[k].sent++; if (["Replied", "Interviewing", "Offer", "Rejected"].includes(a.status)) byCv[k].answered++; if (["Interviewing", "Offer"].includes(a.status)) byCv[k].interviews++; }
  const gaps = db.prepare(`SELECT a.date_applied d, MIN(m.ts) t FROM applications a JOIN messages m ON m.application_id = a.id AND m.dir = 'in' WHERE a.user_id = ? AND a.date_applied != '' GROUP BY a.id`).all(userId)
    .map(r => (Date.parse(r.t) - Date.parse(r.d)) / 864e5).filter(x => x >= 0).sort((a, b) => a - b);
  const feedCounts = db.prepare("SELECT verdict, COUNT(*) n FROM user_jobs WHERE user_id = ? AND state = 'new' GROUP BY verdict").all(userId);
  return { total: apps.length, byStatus, sent: sent.length, answered: answered.length, responseRate: sent.length ? Math.round(100 * answered.length / sent.length) : null,
    medianDaysToReply: gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)] * 10) / 10 : null, byCv, newFit: feedCounts.find(f => f.verdict === "fit")?.n || 0, newCheck: feedCounts.find(f => f.verdict === "check")?.n || 0 };
}

// put a job from the feed into the tracker, once
export function trackJob(db, userId, jobId) {
  const r = db.prepare("SELECT j.*, uj.cv FROM user_jobs uj JOIN jobs j ON j.id = uj.job_id WHERE uj.user_id = ? AND uj.job_id = ?").get(userId, +jobId);
  if (!r) throw httpErr(404, "Job not found.");
  const dup = db.prepare("SELECT id FROM applications WHERE user_id = ? AND job_id = ?").get(userId, r.id);
  if (dup) return { id: dup.id, existing: true };
  const sal = r.salary_json ? JSON.parse(r.salary_json) : null, t = now();
  const id = db.prepare(`INSERT INTO applications (user_id, job_id, company, role, url, status, cv, location, mode, type, source, salary, added, updated) VALUES (?, ?, ?, ?, ?, 'Found', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, r.id, r.company, r.title, r.url, r.cv || "", r.location, modeOf(r.location, r.remote == null ? null : !!r.remote), typeOf({ title: r.title, description: r.description, employment: r.employment }), r.source, sal ? `${sal.min ?? ""}-${sal.max ?? ""} ${sal.currency || ""}/${sal.period || "year"}` : "", t, t).lastInsertRowid;
  db.prepare("UPDATE user_jobs SET state = 'saved' WHERE user_id = ? AND job_id = ?").run(userId, r.id);
  return { id: Number(id) };
}

export const buildRow = r => ({ id: r.id, name: r.name, job_id: r.job_id, updated_at: r.updated_at, data: cleanCv(J(r.data_json, {})) });
// save a CV from the builder, and its text copy, which is what the comparison with a job reads
export function saveBuild(db, userId, body) {
  const name = cap(body.name, 80).trim(); if (!name) throw httpErr(400, "Give the CV a name, for example \"Product EN\".");
  const data = cleanCv(body.data), jobId = Number.isInteger(+body.job_id) && +body.job_id > 0 ? +body.job_id : null, t = now(), text = cvToText(data);
  if (!data.name && !data.experience.length) throw httpErr(400, "Add at least your name and one role first.");
  const same = body.id ? db.prepare("SELECT id, name FROM cv_builds WHERE id = ? AND user_id = ?").get(+body.id, userId) : null;
  if (same && same.name !== name) db.prepare("DELETE FROM cvs WHERE user_id = ? AND name = ? AND filename = 'built here'").run(userId, ("Built: " + same.name).slice(0, 80));
  if (same) db.prepare("UPDATE cv_builds SET name = ?, job_id = ?, data_json = ?, updated_at = ? WHERE id = ?").run(name, jobId, JSON.stringify(data), t, same.id);
  else db.prepare("INSERT INTO cv_builds (user_id, name, job_id, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO UPDATE SET job_id = excluded.job_id, data_json = excluded.data_json, updated_at = excluded.updated_at").run(userId, name, jobId, JSON.stringify(data), t, t);
  const row = db.prepare("SELECT * FROM cv_builds WHERE user_id = ? AND name = ?").get(userId, name);
  if (text.length >= 20) db.prepare("INSERT INTO cvs (user_id, name, text, filename, created_at, updated_at) VALUES (?, ?, ?, 'built here', ?, ?) ON CONFLICT(user_id, name) DO UPDATE SET text = excluded.text, filename = excluded.filename, updated_at = excluded.updated_at").run(userId, ("Built: " + name).slice(0, 80), text, t, t);
  return buildRow(row);
}

// add many jobs to the tracker at once; one already there (same link, or same company and role) is skipped
export function addJobs(db, userId, jobs) {
  const have = db.prepare("SELECT id, url, lower(company) c, lower(role) r FROM applications WHERE user_id = ?").all(userId), urls = new Map(have.filter(h => h.url).map(h => [h.url, h.id])), keys = new Map(have.map(h => [h.c + "|" + h.r, h.id]));
  const ins = db.prepare("INSERT INTO applications (user_id, company, role, url, status, cv, notes, salary, location, mode, type, source, top, easy, added, updated) VALUES (?, ?, ?, ?, 'Found', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const out = { added: [], skipped: [], invalid: [] }, t = now();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const j of jobs) {
      const company = cap(j.company, 120).trim(), role = cap(j.role || j.title, 160).trim(), url = /^https?:\/\//i.test(j.url || "") ? cap(j.url, 600) : "";
      if (!company || !role) { out.invalid.push({ company, role }); continue; }
      const key = company.toLowerCase() + "|" + role.toLowerCase(), dup = (url && urls.get(url)) || keys.get(key);
      if (dup) { out.skipped.push({ id: dup, company, role }); continue; }
      const id = Number(ins.run(userId, company, role, url, cap(j.cv, 80), cap(j.notes, 4000), cap(j.salary, 80), cap(j.location, 120), cap(j.mode, 30), cap(j.type, 30), cap(j.source, 80), j.top ? 1 : 0, j.easy ? 1 : 0, t, t).lastInsertRowid);
      if (url) urls.set(url, id); keys.set(key, id); out.added.push({ id, company, role });
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return out;
}

export function saveCv(db, userId, { name, text, filename = "" }) {
  name = cap(name, 80).trim(); if (!name) throw httpErr(400, "Give the CV a name, for example \"Product EN\".");
  text = cap(text, 40000); if (text.trim().length < 20) throw httpErr(400, "The CV is empty. Paste its text or upload a file.");
  const t = now();
  db.prepare("INSERT INTO cvs (user_id, name, text, filename, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO UPDATE SET text = excluded.text, filename = excluded.filename, updated_at = excluded.updated_at").run(userId, name, text, cap(filename, 200), t, t);
  return { name, chars: text.length };
}

// everything a person has in Posto, without passwords or keys
export function exportData(db, userId) {
  const all = sql => db.prepare(sql).all(userId);
  return { exported_at: now(), user: db.prepare("SELECT id, email FROM users WHERE id = ?").get(userId), profile: J(db.prepare("SELECT json FROM profiles WHERE user_id = ?").get(userId)?.json, null),
    applications: all("SELECT * FROM applications WHERE user_id = ?"), cvs: all("SELECT name, filename, text FROM cvs WHERE user_id = ?"), cv_builds: all("SELECT name, data_json FROM cv_builds WHERE user_id = ?").map(r => ({ name: r.name, data: J(r.data_json, {}) })), messages: all("SELECT m.* FROM messages m JOIN applications a ON a.id = m.application_id WHERE a.user_id = ?") };
}
