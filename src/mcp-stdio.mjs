// The Model Context Protocol over stdin and stdout, as much of it as a set of tools needs. Standard library only.
// The AI app starts this program itself and talks to it one JSON line at a time; nothing listens on the network.
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** What is wrong with the arguments, in words the AI can act on, or "" when they fit the tool's schema. */
export function checkArgs(schema, args, at = "") {
  const props = schema.properties || {};
  for (const k of schema.required || []) if (args[k] === undefined || args[k] === null || args[k] === "") return `"${at}${k}" is missing.`;
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(props, k)) return `"${at}${k}" is not one of ${at ? "its" : "this tool's"} fields (${Object.keys(props).join(", ") || "it takes none"}).`;
    const wrong = checkValue(props[k], v, at + k); if (wrong) return wrong;
  }
  return "";
}
const KIND = { integer: "a whole number", number: "a number", array: "a list", object: "an object", string: "text", boolean: "true or false" };
const isA = { integer: Number.isInteger, array: Array.isArray, object: v => !!v && typeof v === "object" && !Array.isArray(v) };
function checkValue(s, v, name) {
  if (!(isA[s.type] ? isA[s.type](v) : typeof v === s.type)) return `"${name}" must be ${KIND[s.type]}.`;
  if (s.enum && !s.enum.includes(v)) return `"${name}" must be one of: ${s.enum.join(", ")}.`;
  if (s.maxLength && v.length > s.maxLength) return `"${name}" is longer than ${s.maxLength} characters.`;
  if (s.maxItems && v.length > s.maxItems) return `"${name}" has more than ${s.maxItems} items.`;
  if (s.type === "object" && s.additionalProperties === false) return checkArgs(s, v, name + ".");
  if (s.type === "array" && (s.items?.type !== "object" || s.items.additionalProperties === false)) for (const [i, x] of v.entries()) { const wrong = s.items ? checkValue(s.items, x, `${name}[${i}]`) : ""; if (wrong) return wrong; }
  return "";
}

/** Answers one message. tools: [{ name, title, description, inputSchema, annotations, run(args) }]. Returns null when no answer is due. */
export async function answer(msg, { info, instructions, tools }) {
  const reply = result => ({ jsonrpc: "2.0", id: msg.id, result }), fail = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return msg && typeof msg === "object" && ("result" in msg || "error" in msg) ? null : fail(-32600, "Not a valid request.");
  if (msg.id === undefined) return null; // a notification
  if (msg.method === "initialize") return reply({ protocolVersion: VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: info, instructions });
  if (msg.method === "ping") return reply({});
  if (msg.method === "tools/list") return reply({ tools: tools.map(({ run, ...t }) => t) });
  if (msg.method !== "tools/call") return fail(-32601, `Unknown method: ${msg.method}`);
  const tool = tools.find(t => t.name === msg.params?.name); if (!tool) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
  const say = (text, isError) => reply({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
  const args = msg.params.arguments ?? {}, wrong = checkArgs(tool.inputSchema, args); if (wrong) return say(wrong, true);
  try { const out = await tool.run(args); return say(typeof out === "string" ? out : JSON.stringify(out, null, 1)); }
  catch (e) { if (!e.status) console.error(e); return say(e.status ? e.message : "Something went wrong.", true); }
}

export function serve(server, { input = process.stdin, output = process.stdout } = {}) {
  let rest = ""; const send = m => m && output.write(JSON.stringify(m) + "\n");
  input.setEncoding("utf8");
  input.on("data", chunk => {
    const lines = (rest + chunk).split("\n"); rest = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON." } }); continue; }
      answer(msg, server).then(send);
    }
  });
}

/** Whose data: the only account there is, or the one named after --account. */
export function pickAccount(db, email) {
  const users = db.prepare("SELECT id, email FROM users ORDER BY id").all();
  if (email) return users.find(u => u.email === email.trim().toLowerCase()) || null;
  return users.length === 1 ? users[0] : null;
}
/** What an AI app needs to start the connector: full paths, because it starts it from its own folder. */
export function howToStart(script, db, { account, dbFile = process.env.DB_FILE, resolve }) {
  const many = db.prepare("SELECT COUNT(*) n FROM users").get().n > 1;
  return { command: process.execPath, args: [script, ...(dbFile ? ["--db", resolve(dbFile)] : []), ...(many ? ["--account", account] : [])] };
}
