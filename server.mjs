import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Everything writable must live under /tmp: Render's disk is ephemeral and the
// container may start with a read-only home.
const HOME = process.env.RUNNER_HOME || "/tmp/runner-home";
const WORKDIR = process.env.RUNNER_WORKDIR || "/tmp/runner-work";
process.env.HOME = HOME;
process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
process.env.XDG_DATA_HOME = path.join(HOME, ".local", "share");
process.env.XDG_CACHE_HOME = path.join(HOME, ".cache");
process.env.XDG_STATE_HOME = path.join(HOME, ".local", "state");
for (const d of [HOME, WORKDIR, process.env.XDG_CONFIG_HOME, process.env.XDG_DATA_HOME, process.env.XDG_CACHE_HOME, process.env.XDG_STATE_HOME, path.join(HOME, ".local", "bin")]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
}

const TOKEN = process.env.RUNNER_TOKEN || "";
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const TIMEOUT_MS = Number(process.env.RUNNER_TIMEOUT_MS || 140000);

function resolveBin() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  const candidates = [];
  try {
    const found = execFileSync("sh", ["-c", "command -v opencode"], { encoding: "utf8", timeout: 10000 }).trim();
    if (found) candidates.push(found);
  } catch {}
  candidates.push(
    "/usr/local/bin/opencode",
    path.join(HOME, ".local", "bin", "opencode"),
    "/usr/bin/opencode",
  );
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch {}
  }
  return "";
}

let BIN = resolveBin();
const BIN_ERROR = BIN ? "" : "opencode binary not found (build should run: npm i -g opencode-ai)";
let busy = false;

function freeModels() {
  if (!BIN) { BIN = resolveBin(); if (!BIN) return []; }
  try {
    const out = execFileSync(BIN, ["models"], { encoding: "utf8", timeout: 30000, env: process.env });
    return out.split("\n").map(s => s.trim()).filter(s => s && s.endsWith("-free"));
  } catch { return []; }
}

let MODELS = freeModels();
let DEFAULT_MODEL = MODELS.find(m => m.includes("deepseek")) || MODELS[0] || "";

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ""; let size = 0;
    req.on("data", c => { size += c.length; if (size > 100000) { reject(new Error("too large")); req.destroy(); } else data += c; });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function runTask(prompt, model) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(BIN, ["run", "--model", model, "--auto", prompt], { cwd: WORKDIR, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, TIMEOUT_MS);
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    child.on("error", e => { clearTimeout(timer); resolve({ ok: false, model, ms: Date.now() - started, error: String(e && e.message || e) }); });
    child.on("close", code => {
      clearTimeout(timer);
      const clean = out.replace(/\x1b\[[0-9;]*m/g, "");
      const lines = clean.split("\n").map(l => l.trim()).filter(Boolean);
      const answer = lines.filter(l => !l.startsWith(">") && !l.startsWith("→") && !l.startsWith("✱") && !l.startsWith("✓") && !l.startsWith("✗")).join("\n");
      resolve({ ok: code === 0, model, ms: Date.now() - started, output: answer || clean.trim(), error: code === 0 ? undefined : (err || `exit ${code}`) });
    });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    if (!MODELS.length) { MODELS = freeModels(); DEFAULT_MODEL = MODELS.find(m => m.includes("deepseek")) || MODELS[0] || ""; }
    return send(res, 200, {
      ok: MODELS.length > 0,
      models: MODELS,
      busy,
      default_model: DEFAULT_MODEL,
      bin: BIN ? "found" : "missing",
      error: MODELS.length ? undefined : (BIN_ERROR || "opencode listed no free models"),
    });
  }
  if (req.method === "POST" && req.url === "/task") {
    const auth = req.headers.authorization || "";
    if (!TOKEN || auth !== `Bearer ${TOKEN}`) return send(res, 401, { error: "unauthorized" });
    if (busy) return send(res, 409, { error: "busy" });
    let body;
    try { body = JSON.parse(await readBody(req) || "{}"); } catch { return send(res, 400, { error: "bad json" }); }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return send(res, 400, { error: "empty prompt" });
    if (prompt.length > 4000) return send(res, 400, { error: "prompt too long" });
    if (!MODELS.length) { MODELS = freeModels(); DEFAULT_MODEL = MODELS.find(m => m.includes("deepseek")) || MODELS[0] || ""; }
    if (!MODELS.length) return send(res, 503, { error: BIN_ERROR || "no free models available" });
    const model = body.model || DEFAULT_MODEL;
    if (!MODELS.includes(model)) return send(res, 400, { error: "model not allowed" });
    busy = true;
    try { const result = await runTask(prompt, model); send(res, result.ok ? 200 : 502, result); }
    finally { busy = false; }
    return;
  }
  send(res, 404, { error: "not found" });
});

server.listen(PORT, HOST, () => console.log(`runner on ${HOST}:${PORT} bin=${BIN || "missing"} models=${MODELS.length} default=${DEFAULT_MODEL}`));

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { server.close(); } catch {} process.exit(0); });
