// The part of the connector that runs Posto from chat: settings, sources, schedule, email, sweep, their own CVs, exports and deleting.
// Passwords, API keys, the digest's web address and the account itself stay in the app: nothing here reads or changes them.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { now } from "./db.mjs";
import { httpErr } from "./auth.mjs";
import * as store from "./store.mjs";
import { normalizeProfile, describeProfile, SENIORITY, MODES, EMPLOYMENT } from "./profile.mjs";
import { saveProfile, addBoard, setFeedsOff, disabledFeeds, feedNames } from "./sweep.mjs";
import { ADAPTERS } from "./sources/index.mjs";
import { getSchedule, setSchedule, getSetting, sweepAndNotify } from "./scheduler.mjs";
import { checkMail } from "./mail/check.mjs";
import { countryList } from "./geo.mjs";
import { textFromUpload } from "./cv.mjs";
import { renderCvHtml } from "./cvbuild.mjs";

export const S = (description, more = {}) => ({ type: "string", description, ...more }), N = description => ({ type: "integer", description }), B = description => ({ type: "boolean", description });
export const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
export const strings = { type: "array", items: { type: "string" } }, words = description => ({ ...strings, description }), oneOf = (list, description) => ({ type: "array", items: { type: "string", enum: list }, description });
export const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, CHANGE = { ...WRITE, destructiveHint: true }, ONLINE = { ...WRITE, openWorldHint: true };

const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const something = a => { if (!Object.keys(a).length) throw httpErr(400, "Say what to change."); };
const between = (v, lo, hi, what) => { if (v !== undefined && (v < lo || v > hi)) throw httpErr(400, `${what} must be from ${lo} to ${hi}.`); };
const CODES = new Set(countryList().map(c => c.code));
const countries = list => {
  const up = [...new Set(list.map(c => c.trim().toUpperCase()))], bad = up.filter(c => !CODES.has(c));
  if (bad.length) throw httpErr(400, `Not a country code Posto knows: ${bad.join(", ")}. Use two letters, for example DE.`);
  if (up.length > 30) throw httpErr(400, "At most 30 countries. For any country, leave relocate_to empty and use never_relocate_to."); return up;
};
// Deleting takes two calls. The first shows what would go; its code only fits that exact thing, so a changed or different one is refused.
const codeFor = thing => crypto.createHash("sha256").update(JSON.stringify(thing)).digest("hex").slice(0, 8);
function twoSteps(thing, given, show, run) {
  const code = codeFor(thing); if (given === code) return run();
  if (given) throw httpErr(409, "That confirmation code does not fit what is there now. Nothing was deleted. Call again without it and show them what would go.");
  return { deleted: false, this_would_delete: show, cannot_be_undone: true, next: "Show them this and ask. Only if they say yes, call again with the confirm code.", confirm: code };
}
const CONFIRM = S("Leave out the first time: you get what would be deleted, and a code. Pass the code only after the person said yes.", { maxLength: 20 });

export function manageTools(db, T, { profileOf, cvsOf, pdf, outDir = path.join(os.homedir(), "Downloads"), sweep = sweepAndNotify, mail = checkMail, adapters = ADAPTERS }) {
  const needProfile = uid => { const p = profileOf(uid); if (!p) throw httpErr(400, "Their situation is not filled in yet. Ask them to describe it in Posto first."); return p; };
  const situation = p => ({ roles: p.tracks.map(x => ({ name: x.name, title_words: x.keywords, cv: x.cv })),
    relocation: { relocate: p.relocation.open, relocate_to: p.relocation.countries.length ? [...p.relocation.countries] : "any country", never_relocate_to: [...p.relocation.except], needs_visa_sponsorship: p.relocation.needs_sponsorship },
    home_country: p.home_country, home_city: p.home_city, onsite_countries: [...p.onsite_countries], work_modes: [...p.modes], remote_must_accept_home_country: p.remote_needs_home_ok, contract_types: [...p.employment], freelance_ok: p.self_employed_ok, max_hours_week: p.max_hours_week || "no limit",
    languages: [...p.languages], highest_seniority: p.seniority_max, minimum_salary: p.salary_floor.amount ? { ...p.salary_floor } : "none", excluded_companies: [...p.excluded_companies], excluded_title_words: [...p.titles_exclude], extra_title_words: [...p.titles_include] });
  const mailbox = uid => db.prepare("SELECT * FROM mail_accounts WHERE user_id = ?").get(uid);
  const schedule = uid => { const s = getSchedule(db), m = mailbox(uid); return { daily_sweep: s.enabled, sweep_hour: s.hour, check_email_every_minutes: s.mailEveryMinutes, email: m ? { connected: true, last_check: m.last_check, last_error: m.last_error || null, ignore_companies: store.J(m.skip_json, []) } : { connected: false } }; };
  const sources = () => { const off = disabledFeeds(db), last = db.prepare("SELECT v FROM kv WHERE k = 'last_sweep'").get(), l = last && JSON.parse(last.v); return { feeds_on: feedNames().filter(f => !off.includes(f)), feeds_off: off, career_pages: db.prepare("SELECT ats, slug FROM boards ORDER BY ats, slug").all().map(b => `${b.ats}/${b.slug}`), last_sweep: l ? { at: l.at, new_postings: l.added, failed: Object.keys(l.errors || {}) } : null }; };
  const free = name => { fs.mkdirSync(outDir, { recursive: true }); const { name: n, ext } = path.parse(name); for (let i = 1; ; i++) { const f = path.join(outDir, i === 1 ? name : `${n} (${i})${ext}`); if (!fs.existsSync(f)) return f; } };

  return [
    T("read_settings", "Read settings", "Everything that can be changed from chat: the roles they look for, where they can work, their limits, the schedule, and the sources jobs come from.", obj({}), READ, uid => { const p = profileOf(uid); return { situation: p ? situation(p) : "Not filled in yet. They describe it in Posto first.", schedule: schedule(uid), sources: sources() }; }),
    T("update_settings", "Update settings", "Changes what they look for and what they can accept, then checks every job again. Only when the person asks. Fields you leave out stay as they are; a list replaces the old list, so call read_settings first.",
      obj({ remove_roles: words("Names of role types to stop looking for"),
        set_role: { ...obj({ name: S("Name of the role type. An existing name changes that one.", { maxLength: 60 }), title_words: words("Words in a job title that match it. Replaces the old list."), cv: S("Label of the CV to use", { maxLength: 80 }) }, ["name"]), description: "Add or change one role type" },
        relocate: B("Whether they would relocate at all"), relocate_to: words("Two-letter country codes. An empty list means any country."), never_relocate_to: words("Two-letter codes of countries they would never move to"), needs_visa_sponsorship: B("Whether they need the employer to sponsor a visa to move"),
        home_country: S("Two-letter code of the country they live in", { maxLength: 2 }), home_city: S("City they live in", { maxLength: 80 }), onsite_countries: words("Countries where on-site or hybrid is fine without moving"), work_modes: oneOf(MODES, "Work modes they accept"), remote_must_accept_home_country: B("Drop remote jobs that are limited to other countries"),
        contract_types: oneOf(EMPLOYMENT, "Contract types they accept"), freelance_ok: B("Whether freelance or self-employed contracts are fine"), max_hours_week: N("Most hours a week they may work. 0 means no limit."),
        languages: words("Two-letter language codes they can work in, for example en"), highest_seniority: S("Highest level to show", { enum: SENIORITY }),
        minimum_salary: { ...obj({ amount: N("0 means no minimum"), currency: S("Three letters, for example EUR", { maxLength: 3 }), period: S("Per what", { enum: ["year", "month", "hour"] }) }, ["amount"]), description: "Jobs that state less are dropped" },
        excluded_companies: words("Companies to never show"), excluded_title_words: words("Words in a title that rule a job out"), extra_title_words: words("Title words that also count as a match, outside the role types") }), CHANGE, (uid, a) => {
        something(a); const p = needProfile(uid), before = situation(p);
        for (const name of a.remove_roles || []) { if (!p.tracks.some(x => same(x.name, name))) throw httpErr(404, `There is no role type called "${name}". They have: ${p.tracks.map(x => x.name).join(", ") || "none"}.`); p.tracks = p.tracks.filter(x => !same(x.name, name)); }
        if (a.set_role) {
          const s = a.set_role, old = p.tracks.find(x => same(x.name, s.name)), next = { name: old?.name || s.name.trim(), keywords: s.title_words || old?.keywords || [], cv: s.cv ?? old?.cv ?? "" };
          if (!next.name) throw httpErr(400, "The role type needs a name."); if (!next.keywords.some(w => w.trim())) throw httpErr(400, `"${next.name}" needs at least one title word, or no job can match it.`);
          if (!old && p.tracks.length >= 12) throw httpErr(400, "They already have 12 role types, the most Posto keeps.");
          p.tracks = old ? p.tracks.map(x => x === old ? next : x) : [...p.tracks, next];
        }
        if (before.roles.length && !p.tracks.length) throw httpErr(400, "That would leave no role types, so every job would match. Keep at least one.");
        const r = p.relocation; if (a.relocate !== undefined) r.open = a.relocate; if (a.relocate_to) r.countries = countries(a.relocate_to); if (a.never_relocate_to) r.except = countries(a.never_relocate_to); if (a.needs_visa_sponsorship !== undefined) r.needs_sponsorship = a.needs_visa_sponsorship;
        const clash = r.countries.filter(c => r.except.includes(c)); if (clash.length) throw httpErr(400, `${clash.join(", ")} is in both lists. Take it out of one.`);
        for (const [k, to] of [["work_modes", "modes"], ["contract_types", "employment"], ["languages", "languages"], ["onsite_countries", "onsite_countries"]]) if (a[k]) { if (!a[k].length) throw httpErr(400, `"${k}" needs at least one.`); p[to] = k === "onsite_countries" ? countries(a[k]) : a[k]; }
        const lang = (a.languages || []).find(l => !/^[a-z]{2}$/i.test(l.trim())); if (lang !== undefined) throw httpErr(400, `"${lang}" is not a two-letter language code, for example en.`);
        if (a.home_country !== undefined) { const [c] = countries([a.home_country]); if (!a.onsite_countries && p.onsite_countries.join() === p.home_country) p.onsite_countries = [c]; p.home_country = c; }
        between(a.max_hours_week, 0, 80, "max_hours_week"); if (a.max_hours_week !== undefined) p.max_hours_week = a.max_hours_week || null;
        if (a.minimum_salary) { const m = a.minimum_salary; between(m.amount, 0, 5e6, "The minimum salary"); if (m.currency !== undefined && !/^[a-z]{3}$/i.test(m.currency)) throw httpErr(400, "The currency has three letters, for example EUR."); p.salary_floor = { ...p.salary_floor, ...m }; }
        for (const [k, to] of [["home_city", "home_city"], ["remote_must_accept_home_country", "remote_needs_home_ok"], ["freelance_ok", "self_employed_ok"], ["highest_seniority", "seniority_max"], ["excluded_companies", "excluded_companies"], ["excluded_title_words", "titles_exclude"], ["extra_title_words", "titles_include"]]) if (a[k] !== undefined) p[to] = a[k];
        const saved = normalizeProfile(p), stats = saveProfile(db, uid, saved), after = situation(saved), changed = Object.keys(after).filter(k => JSON.stringify(after[k]) !== JSON.stringify(before[k])), only = x => Object.fromEntries(changed.map(k => [k, x[k]]));
        return { before: only(before), now: only(after), situation: describeProfile(saved), jobs_checked_again: { fit: stats.fit, needs_a_check: stats.check, does_not_fit: stats.no } };
      }),
    T("update_schedule", "Update the schedule", "Changes when Posto sweeps for jobs and how often it reads their email, or which companies' emails it ignores. It runs only while the Posto app is open.",
      obj({ daily_sweep: B("Run the daily sweep"), sweep_hour: N("0 to 23, their local time"), check_email_every_minutes: N("5 to 1440"), ignore_companies: words("Emails about these companies are not matched. Replaces the list.") }), CHANGE, (uid, a) => {
        something(a); between(a.sweep_hour, 0, 23, "sweep_hour"); between(a.check_email_every_minutes, 5, 1440, "check_email_every_minutes");
        if (a.ignore_companies && !mailbox(uid)) throw httpErr(400, "No mailbox is connected. They connect it in Posto, Settings.");
        const before = schedule(uid);
        if (a.ignore_companies) db.prepare("UPDATE mail_accounts SET skip_json = ? WHERE user_id = ?").run(JSON.stringify(a.ignore_companies.map(s => s.trim().slice(0, 80)).filter(Boolean).slice(0, 20)), uid);
        setSchedule(db, { enabled: a.daily_sweep, hour: a.sweep_hour, mailEveryMinutes: a.check_email_every_minutes }); return { before, now: schedule(uid) };
      }),
    T("update_sources", "Update the sources", "Turns job feeds on or off, and adds or removes company career pages. A new page is read once to check that it works. For a page like jobs.lever.co/stripe the system is lever and the name is stripe.",
      obj({ turn_on: oneOf(feedNames(), "Feeds to turn on"), turn_off: oneOf(feedNames(), "Feeds to turn off"), add_page: { ...obj({ system: S("Hiring system", { enum: Object.keys(ADAPTERS) }), name: S("The company's name in the page's address", { maxLength: 80 }) }, ["system", "name"]), description: "Career page to watch" }, remove_pages: words("As read_settings lists them, for example lever/stripe") }), { ...CHANGE, openWorldHint: true }, async (uid, a) => {
        something(a); const have = new Set(sources().career_pages), gone = (a.remove_pages || []).map(x => x.trim().toLowerCase()), missing = gone.filter(x => !have.has(x)), both = (a.turn_on || []).filter(f => a.turn_off?.includes(f));
        if (missing.length) throw httpErr(404, `Not watched: ${missing.join(", ")}. read_settings lists the pages.`); if (both.length) throw httpErr(400, `${both.join(", ")} is in both turn_on and turn_off.`);
        const added = a.add_page ? await addBoard(db, a.add_page.system, a.add_page.name, adapters) : null; // first: the only step that can fail
        for (const x of gone) { const [ats, slug] = x.split("/"); db.prepare("DELETE FROM boards WHERE ats = ? AND slug = ?").run(ats, slug); }
        if (a.turn_on || a.turn_off) setFeedsOff(db, [...new Set([...disabledFeeds(db).filter(f => !a.turn_on?.includes(f)), ...(a.turn_off || [])])]);
        return { ...(added ? { added_page: `${added.ats}/${added.slug}`, open_postings: added.postings } : {}), ...(gone.length ? { removed: gone } : {}), now: sources() };
      }),
    T("run_sweep", "Run the sweep now", "Reads all their job sources and checks every new posting, like the daily sweep. Takes a minute or more. If they set a digest address in Posto, the digest is sent there too.", obj({}), ONLINE, async uid => {
      const r = await sweep(db), d = store.J(getSetting(db, uid, "last_digest"), null); return { new_postings: r.added, by_source: r.counts, failed: r.errors, digest: d && { new_that_fit: d.newCount, waiting: d.waiting, text: d.text } };
    }),
    T("read_digest", "Read the digest", "The digest from the last sweep: new jobs that fit, and applications with new replies.", obj({}), READ, uid => { const d = store.J(getSetting(db, uid, "last_digest"), null); return d ? { at: d.at, new_that_fit: d.newCount, waiting: d.waiting, applications_with_new_replies: d.unread, interviews: d.interviews, text: d.text } : "There is no digest yet. It is made by the first sweep."; }),
    T("check_email", "Check email now", "Reads their mailbox for replies and updates the tracker. Nothing in the mailbox is changed. With preview, the tracker isn't changed either.",
      obj({ days: N("How far back, 1 to 120. Default 3."), preview: B("Only show what would change"), read_again: B("Also look at emails read before") }), ONLINE, async (uid, a) => {
        between(a.days, 1, 120, "days"); const r = await mail(db, uid, { days: a.days || 3, dryRun: !!a.preview, rescan: !!a.read_again });
        if (!r.configured) throw httpErr(400, "No mailbox is connected. They connect it in Posto, Settings: the app password is never typed in chat."); if (r.error) throw httpErr(502, r.error);
        return { preview: !!a.preview, emails_read: r.scanned, status_changes: r.applied, waiting_for_them: db.prepare("SELECT id AS application_id, company, role, status, unread AS new_replies FROM applications WHERE user_id = ? AND unread > 0 ORDER BY updated DESC LIMIT 50").all(uid) };
      }),
    T("fix_email_match", "Fix a wrong email match", "Takes emails off an application they don't belong to, or moves them to the right one. Posto won't match them there again. The status is not changed: use update_application if the email had set it.",
      obj({ message_ids: { type: "array", items: { type: "integer" }, description: "message_id values from read_application" }, move_to: N("application_id they belong to. Leave out to only take them off.") }, ["message_ids"]), CHANGE, (uid, a) => {
        const ids = [...new Set(a.message_ids)], one = db.prepare("SELECT m.*, a.company, a.role, a.status FROM messages m JOIN applications a ON a.id = m.application_id WHERE m.id = ? AND a.user_id = ?"), rows = ids.map(id => one.get(id, uid)); if (!ids.length) throw httpErr(400, "Give at least one message.");
        const lost = ids.filter((_, i) => !rows[i]); if (lost.length) throw httpErr(404, `There is no message ${lost.join(", ")}. read_application lists them.`);
        const to = a.move_to === undefined ? null : db.prepare("SELECT id, company, role, status FROM applications WHERE id = ? AND user_id = ?").get(a.move_to, uid); if (a.move_to !== undefined && !to) throw httpErr(404, "There is no application with that number. list_applications lists them.");
        if (to && rows.some(r => r.application_id === to.id)) throw httpErr(400, "Some of these emails are already on that application.");
        const at = now(); db.exec("BEGIN IMMEDIATE");
        try {
          for (const r of rows) {
            if (to && db.prepare("INSERT OR IGNORE INTO messages (application_id, ext_id, dir, platform, text, ts) VALUES (?, ?, ?, ?, ?, ?)").run(to.id, r.ext_id, r.dir, r.platform, r.text, r.ts).changes && r.dir === "in") db.prepare("UPDATE applications SET unread = unread + 1, updated = ? WHERE id = ?").run(at, to.id);
            db.prepare("DELETE FROM messages WHERE id = ?").run(r.id); db.prepare("INSERT OR IGNORE INTO mail_unmatched (user_id, msg_id) VALUES (?, ?)").run(uid, r.ext_id);
          }
          for (const id of new Set(rows.map(r => r.application_id))) db.prepare("UPDATE applications SET unread = MIN(unread, (SELECT COUNT(*) FROM messages WHERE application_id = ? AND dir = 'in')), updated = ? WHERE id = ?").run(id, at, id);
          db.exec("COMMIT");
        } catch (e) { db.exec("ROLLBACK"); throw e; }
        return { fixed: rows.length, taken_off: [...new Map(rows.map(r => [r.application_id, { application_id: r.application_id, company: r.company, role: r.role, status: r.status }])).values()], moved_to: to && { application_id: to.id, company: to.company, role: to.role, status: to.status }, check: "Ask whether the status is still right: it was not changed." };
      }),
    T("save_own_cv", "Save their own CV", "Adds one of the person's own CVs, or replaces it. Only text or a file they gave you for this. Never add or reword a claim here to get past a check in save_cv.",
      obj({ name: S("For example Product EN", { maxLength: 80 }), text: S("The CV's text, exactly as they gave it", { maxLength: 40000 }), file: S("Or the full path of a .pdf or .docx on this computer that they named", { maxLength: 500 }), replace: B("Needed when a CV with this name exists") }, ["name"]), CHANGE, (uid, a) => {
        if (!a.text === !a.file) throw httpErr(400, "Give the text or a file, one of them."); if (/^built:/i.test(a.name.trim())) throw httpErr(400, "Names that start with \"Built:\" are for CVs from the CV builder. Pick another.");
        const old = db.prepare("SELECT name FROM cvs WHERE user_id = ? AND lower(name) = lower(?)").get(uid, a.name.trim()); if (old && !a.replace) throw httpErr(409, `There is already a CV called "${old.name}". Ask whether to replace it, then call again with replace.`);
        let text = a.text || "", filename = "";
        if (a.file) { if (!path.isAbsolute(a.file) || !/\.(pdf|docx)$/i.test(a.file)) throw httpErr(400, "The file must be the full path of a .pdf or .docx."); let buf; try { if (fs.statSync(a.file).size > 4e6) throw httpErr(400, "The file is larger than 4 MB."); buf = fs.readFileSync(a.file); } catch (e) { throw e.status ? e : httpErr(404, "That file can't be read. Check the path."); } filename = path.basename(a.file); try { text = textFromUpload(filename, buf); } catch (e) { throw httpErr(400, e.message); } }
        const r = store.saveCv(db, uid, { name: old?.name || a.name, text, filename }); return { saved: r.name, replaced: !!old, characters: r.chars, starts_with: text.trim().slice(0, 200) };
      }),
    T("delete_cv", "Delete a CV", "Deletes one of their saved CVs, or one made in the CV builder. Two calls: the first only shows what would go.", obj({ name: S("From overview", { maxLength: 80 }), confirm: CONFIRM }, ["name"]), CHANGE, (uid, a) => {
      const c = db.prepare("SELECT * FROM cvs WHERE user_id = ? AND name = ?").get(uid, a.name); if (!c) throw httpErr(404, `There is no CV called "${a.name}". Their CVs: ${cvsOf(uid).map(x => x.name).join(", ") || "none"}.`);
      const build = c.filename === "built here" ? db.prepare("SELECT id, name, updated_at FROM cv_builds WHERE user_id = ?").all(uid).find(b => ("Built: " + b.name).slice(0, 80) === c.name) : null, used = db.prepare("SELECT COUNT(*) n FROM applications WHERE user_id = ? AND cv = ?").get(uid, c.name).n;
      return twoSteps([uid, "cv", c.id, c.updated_at], a.confirm, { cv: c.name, characters: c.text.length, also_from_the_cv_builder: !!build, named_on_applications: used }, () => { db.prepare("DELETE FROM cvs WHERE id = ?").run(c.id); if (build) db.prepare("DELETE FROM cv_builds WHERE id = ?").run(build.id); return { deleted: true, cv: c.name }; });
    }),
    T("export_cv_pdf", "Export a CV as PDF", "Prints a CV from the CV builder to a PDF in their Downloads folder. CVs they uploaded can't be printed: only built ones.", obj({ name: S("As save_cv or overview names it", { maxLength: 90 }) }, ["name"]), WRITE, async (uid, a) => {
      const all = db.prepare("SELECT * FROM cv_builds WHERE user_id = ?").all(uid), b = all.find(x => x.name === a.name || ("Built: " + x.name).slice(0, 80) === a.name); if (!b) throw httpErr(404, `There is no built CV called "${a.name}". Built CVs: ${all.map(x => x.name).join(", ") || "none"}.`);
      let out; try { out = await pdf(renderCvHtml(store.J(b.data_json, {}))); } catch (e) { throw httpErr(502, e.message); }
      const file = free(`${b.name.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 60) || "cv"}.pdf`); fs.writeFileSync(file, out.pdf, { flag: "wx" }); return { file, pages: out.pages };
    }),
    T("export_data", "Export all data", "Saves everything they have in Posto (situation, applications, CVs, matched emails) to one JSON file in their Downloads folder. No passwords or keys.", obj({}), WRITE, uid => {
      const d = store.exportData(db, uid), file = free(`posto-data-${store.today()}.json`); fs.writeFileSync(file, JSON.stringify(d, null, 1), { flag: "wx" }); return { file, applications: d.applications.length, cvs: d.cvs.length, emails: d.messages.length };
    }),
    T("delete_application", "Delete an application", "Removes one application from the tracker, with its notes, cover letter and matched emails. For a job they no longer want, the status Withdrawn is usually better. Two calls: the first only shows what would go.", obj({ application_id: N("From list_applications"), confirm: CONFIRM }, ["application_id"]), CHANGE, (uid, a) => {
      const r = db.prepare("SELECT * FROM applications WHERE id = ? AND user_id = ?").get(a.application_id, uid); if (!r) throw httpErr(404, "There is no application with that number. list_applications lists them.");
      const emails = db.prepare("SELECT COUNT(*) n FROM messages WHERE application_id = ?").get(r.id).n;
      return twoSteps([uid, "application", r.id, r.updated, emails], a.confirm, { application_id: r.id, company: r.company, role: r.role, status: r.status, notes: r.notes.slice(0, 300), has_cover_letter: !!r.letter, emails }, () => { db.prepare("DELETE FROM applications WHERE id = ?").run(r.id); return { deleted: true, company: r.company, role: r.role, url: r.url }; });
    }),
  ];
}
