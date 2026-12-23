import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "posto-manage-")); process.env.DATA_DIR = dir;
const { openDb } = await import("../src/db.mjs");
const { signup } = await import("../src/auth.mjs");
const { ingest, matchUser } = await import("../src/sweep.mjs");
const { normalizeProfile } = await import("../src/profile.mjs");
const { applyMail } = await import("../src/mail/check.mjs");
const { saveBuild, addJobs } = await import("../src/store.mjs");
const { tools } = await import("../src/connector.mjs");
const { answer } = await import("../src/mcp-stdio.mjs");

const CV = "Ada Lovelace\nProduct manager at Airline, Rome, 2022 - 2025. Cut refund time by 30%.";
function boot(more = {}) {
  const db = openDb(":memory:"), uid = signup(db, "a@example.com", "correct horse battery"), other = signup(db, "b@example.com", "another long password");
  ingest(db, [{ source: "t", ext_id: "1", company: "Acme", title: "Product Manager", location: "Milan, Italy", url: "https://x/1", employment: "part_time", description: "Own it.", posted_at: new Date().toISOString() }]);
  db.prepare("INSERT INTO profiles (user_id, json, updated_at) VALUES (?, ?, '')").run(uid, JSON.stringify(normalizeProfile({ home_country: "IT", tracks: [{ name: "Product", keywords: ["product manager"] }] }))); matchUser(db, uid);
  const list = tools(db, () => uid, { pdf: async () => ({ pages: 1, pdf: Buffer.from("%PDF-1.4") }), outDir: path.join(dir, "out"), ...more });
  const call = async (name, args = {}) => { const r = (await answer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { tools: list })).result; let data = r.content[0].text; try { data = JSON.parse(data); } catch {} return { bad: !!r.isError, data }; };
  return { db, uid, other, call, ok: async (n, a) => { const r = await call(n, a); assert.equal(r.bad, false, `${n}: ${JSON.stringify(r.data)}`); return r.data; }, no: async (n, a, re = /./) => { const r = await call(n, a); assert.ok(r.bad, `${n} should refuse ${JSON.stringify(a)}`); assert.match(String(r.data), re); } };
}
const box = (db, uid) => db.prepare("INSERT INTO mail_accounts (user_id, provider, mail_user, pass_enc, host, port) VALUES (?, 'gmail', 'a@example.com', 'SECRET', 'h', 993)").run(uid);

test("adds jobs with all their details, skips known ones, and filters and edits them", async () => {
  const s = boot(), jobs = [{ company: "Chekin", role: "PM", url: "https://x/c", salary: "EUR 50K", cv: "Mine", location: "EU remote", mode: "Remote", type: "Full-time", source: "LinkedIn", top: true, easy: true, notes: "Good" }, { company: "Bolt", role: "PO" }, { company: "chekin", role: "pm" }];
  const r = await s.ok("add_jobs", { jobs }); assert.deepEqual([r.added, r.skipped], [2, 1]); assert.equal(r.already_there[0].application_id, r.new_applications[0].application_id);
  const top = await s.ok("list_applications", { top: true, easy_apply: true, added_since: "2020-01-01" }); assert.equal(top.total, 1); assert.equal(top.applications[0].salary, "EUR 50K"); assert.equal(top.applications[0].url, "https://x/c");
  assert.equal((await s.ok("list_applications", { top: false })).applications[0].company, "Bolt"); assert.equal((await s.ok("list_applications", { added_since: "2999-01-01" })).total, 0); assert.equal((await s.ok("list_applications", { offset: 1 })).applications.length, 1);
  const id = r.new_applications[1].application_id, u = await s.ok("update_application", { application_id: id, salary: "60K", top: true, url: "https://x/b", add_note: "one" }); assert.deepEqual([u.salary, u.top, u.url, u.notes, u.status, u.role], ["60K", true, "https://x/b", "one", "Found", "PO"]);
  assert.equal((await s.ok("update_application", { application_id: id, replace_notes: "new", top: false })).notes, "new");
  await s.no("add_jobs", { jobs: [] }); await s.no("add_jobs", { jobs: [{ company: "X" }] }, /jobs\[0\]\.role/); await s.no("add_jobs", { jobs: [{ company: "X", role: "y", top: "yes" }] }, /true or false/); await s.no("add_jobs", { jobs: [{ company: "X", role: "y", url: "javascript:1" }] }, /http/);
  await s.no("update_application", { application_id: id }); await s.no("update_application", { application_id: id, url: "javascript:1" }); await s.no("update_application", { application_id: id, company: " " }); await s.no("list_applications", { added_since: "yesterday" });
});

test("a wrong email match is moved or taken off, and stays off when the mail is read again", async () => {
  const s = boot(), [a, b] = addJobs(s.db, s.uid, [{ company: "Norda", role: "PM" }, { company: "Norda Homes", role: "Agent" }]).added.map(x => x.id);
  s.db.prepare("UPDATE applications SET status = 'Applied'").run();
  const mail = n => ({ from: "Norda <jobs@norda.example>", subject: "Norda: interview invitation", text: "We would like to invite you to an interview for the PM role at Norda.", date: new Date(), messageId: `<${n}>` });
  s.db.prepare("DELETE FROM applications WHERE id = ?").run(b); for (const n of [1, 2]) assert.equal(applyMail(s.db, s.uid, mail(n)).outcome, "applied");
  const c = addJobs(s.db, s.uid, [{ company: "Homes", role: "Agent" }]).added[0].id, read = await s.ok("read_application", { application_id: a }); assert.equal(read.messages.length, 2); assert.equal(read.new_replies, 2);
  const [m1, m2] = read.messages.map(m => m.message_id), r = await s.ok("fix_email_match", { message_ids: [m1], move_to: c }); assert.equal(r.moved_to.application_id, c);
  assert.equal((await s.ok("read_application", { application_id: c })).new_replies, 1); assert.equal((await s.ok("read_application", { application_id: a })).new_replies, 1);
  await s.ok("fix_email_match", { message_ids: [m2] }); for (const n of [1, 2]) assert.equal(applyMail(s.db, s.uid, mail(n)).outcome, "ignored");
  assert.equal((await s.ok("read_application", { application_id: a })).messages.length, 0); assert.equal((await s.ok("update_application", { application_id: c, mark_replies_read: true })).new_replies, 0);
  await s.no("fix_email_match", { message_ids: [m2] }, /no message/); await s.no("fix_email_match", { message_ids: [] });
  const theirs = addJobs(s.db, s.other, [{ company: "Z", role: "z" }]).added[0].id; s.db.prepare("INSERT INTO messages (application_id, ext_id, dir, platform, text, ts) VALUES (?, 'q', 'in', 'email', 'x', '')").run(theirs); const q = Number(s.db.prepare("SELECT id FROM messages WHERE ext_id = 'q'").get().id);
  await s.no("fix_email_match", { message_ids: [q] }, /no message/); await s.no("fix_email_match", { message_ids: [Number(s.db.prepare("SELECT id FROM messages WHERE application_id = ?").get(c).id)], move_to: theirs }, /no application/);
});

test("email, sweep and digest run from chat, and the app password is never shown", async () => {
  const seen = [], s = boot({ mail: async (db, uid, o) => (seen.push(o), db.prepare("SELECT 1 FROM mail_accounts WHERE user_id = ?").get(uid) ? { configured: true, scanned: 4, applied: ["Acme: Applied -> Rejected"] } : { configured: false }), sweep: async () => ({ added: 7, counts: { wwr: 7 }, errors: {} }) });
  await s.no("check_email", {}, /never typed in chat/); box(s.db, s.uid); const r = await s.ok("check_email", { days: 14, preview: true }); assert.deepEqual(seen.at(-1), { days: 14, dryRun: true, rescan: false }); assert.equal(r.emails_read, 4); await s.no("check_email", { days: 500 });
  assert.match(await s.ok("read_digest"), /no digest/); assert.equal((await s.ok("run_sweep")).new_postings, 7);
  const sch = await s.ok("update_schedule", { sweep_hour: 7, ignore_companies: ["Norda"] }); assert.equal(sch.now.sweep_hour, 7); assert.equal(sch.now.check_email_every_minutes, 30); assert.deepEqual(sch.now.email.ignore_companies, ["Norda"]);
  assert.ok(!JSON.stringify(await s.ok("read_settings")).includes("SECRET")); await s.no("update_schedule", {}); await s.no("update_schedule", { sweep_hour: 24 });
});

test("sources: feeds and career pages, checked before they are added", async () => {
  const s = boot({ adapters: { lever: async n => { if (n !== "stripe") throw new Error("404"); return [1, 2]; } } });
  const r = await s.ok("update_sources", { turn_off: ["wwr"], add_page: { system: "lever", name: "Stripe" } }); assert.equal(r.open_postings, 2); assert.ok(r.now.career_pages.includes("lever/stripe")); assert.deepEqual(r.now.feeds_off, ["wwr"]);
  await s.no("update_sources", { add_page: { system: "lever", name: "nope" }, turn_on: ["wwr"] }, /Could not read/); assert.deepEqual((await s.ok("read_settings")).sources.feeds_off, ["wwr"], "a failed change changes nothing");
  const x = await s.ok("update_sources", { turn_on: ["wwr"], remove_pages: ["lever/stripe"] }); assert.deepEqual(x.now.feeds_off, []); assert.ok(!x.now.career_pages.includes("lever/stripe")); await s.no("update_sources", { remove_pages: ["lever/none"] }); await s.no("update_sources", { turn_off: ["linkedin"] }); await s.no("update_sources", {});
});

test("the rest of the situation can be changed, and only what was asked changes", async () => {
  const s = boot(), before = (await s.ok("read_settings")).situation;
  const r = await s.ok("update_settings", { languages: ["en", "IT"], highest_seniority: "senior", minimum_salary: { amount: 30000 }, max_hours_week: 20, excluded_companies: ["Acme"], contract_types: ["part_time"], work_modes: ["remote", "onsite"], freelance_ok: true, home_city: "Milan" });
  assert.equal(r.jobs_checked_again.fit + r.jobs_checked_again.needs_a_check, 0, "Acme is now excluded"); const now = (await s.ok("read_settings")).situation;
  assert.deepEqual([now.languages, now.highest_seniority, now.minimum_salary, now.max_hours_week, now.work_modes], [["en", "it"], "senior", { amount: 30000, currency: "EUR", period: "year" }, 20, ["remote", "onsite"]]); assert.deepEqual(now.roles, before.roles); assert.deepEqual(now.relocation, before.relocation);
  const off = await s.ok("update_settings", { max_hours_week: 0, minimum_salary: { amount: 0 }, excluded_companies: [] }); assert.deepEqual([off.now.max_hours_week, off.now.minimum_salary], ["no limit", "none"]);
});

test("their own CVs, the PDF, the export, and deleting only after a confirmed second call", async () => {
  const s = boot(); await s.ok("save_own_cv", { name: "Mine", text: CV }); await s.no("save_own_cv", { name: "mine", text: CV }, /already/); assert.equal((await s.ok("save_own_cv", { name: "mine", text: CV + " SQL", replace: true })).saved, "Mine"); assert.match(await s.ok("read_cv", { name: "Mine" }), /SQL/);
  await s.no("save_own_cv", { name: "Built: x", text: CV }); await s.no("save_own_cv", { name: "Y" }); await s.no("save_own_cv", { name: "Y", file: path.join(dir, "secret.key") }, /pdf or .docx/); await s.no("save_own_cv", { name: "Y", file: "cv.pdf" }, /full path/); await s.no("save_own_cv", { name: "Y", file: path.join(dir, "none.pdf") }, /can't be read/);
  saveBuild(s.db, s.uid, { name: "For Acme", data: { name: "Ada", experience: [{ role: "PM", employer: "Airline", bullets: ["Cut refund time by 30%"] }] } });
  const one = await s.ok("export_cv_pdf", { name: "Built: For Acme" }), two = await s.ok("export_cv_pdf", { name: "For Acme" }); assert.notEqual(one.file, two.file, "never overwrites"); assert.ok(fs.existsSync(one.file)); await s.no("export_cv_pdf", { name: "Mine" });
  const ids = (await s.ok("add_jobs", { jobs: [{ company: "A", role: "x" }, { company: "B", role: "x" }] })).new_applications.map(x => x.application_id); box(s.db, s.uid);
  const e = await s.ok("export_data"), dump = fs.readFileSync(e.file, "utf8"); assert.equal(JSON.parse(dump).applications.length, 2); assert.ok(!/SECRET|pass_hash/.test(dump));
  const ask = await s.ok("delete_application", { application_id: ids[0] }); assert.equal(ask.deleted, false); assert.equal(ask.this_would_delete.company, "A"); assert.equal((await s.ok("list_applications")).total, 2);
  await s.no("delete_application", { application_id: ids[1], confirm: ask.confirm }, /Nothing was deleted/); s.db.prepare("UPDATE applications SET updated = 'later' WHERE id = ?").run(ids[0]); await s.no("delete_application", { application_id: ids[0], confirm: ask.confirm }, /Nothing was deleted/);
  const again = await s.ok("delete_application", { application_id: ids[0] }); assert.equal((await s.ok("delete_application", { application_id: ids[0], confirm: again.confirm })).deleted, true); assert.equal((await s.ok("list_applications")).total, 1);
  const cv = await s.ok("delete_cv", { name: "Built: For Acme" }); assert.equal(cv.this_would_delete.also_from_the_cv_builder, true); await s.ok("delete_cv", { name: "Built: For Acme", confirm: cv.confirm }); assert.equal(s.db.prepare("SELECT COUNT(*) n FROM cv_builds").get().n, 0); assert.deepEqual((await s.ok("overview")).cvs, ["Mine"]);
  const theirs = addJobs(s.db, s.other, [{ company: "Z", role: "z" }]).added[0].id; await s.no("delete_application", { application_id: theirs }, /no application/);
});
