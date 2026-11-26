#!/usr/bin/env node
// SearXNG Search CLI — no dependencies, uses native fetch (Node 18+)

// Load config from the pi-config env file if present (created by
// pi-config/decrypt.sh). Real env vars always win.
const fs = require("fs"), os = require("os"), path = require("path");
(function loadEnvFile() {
  const file = process.env.PI_CONFIG_ENV || path.join(os.homedir(), ".config", "pi-config", "config.env");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return; }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
})();

const SEARXNG_HOST = process.env.SEARXNG_HOST || "http://127.0.0.1:8080";

// ── Argument parsing ────────────────────────────────────────────────

const args = process.argv.slice(2);

const opts = {
  query: "",
  num: 10,
  categories: "general",
  engines: "",
  time: "",
  page: 1,
  lang: "en",
};

let i = 0;
while (i < args.length) {
  const arg = args[i];
  if (arg.startsWith("--")) {
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      opts[key] = next;
      i += 2;
    } else {
      // flag without value (shouldn't happen for our flags, but be safe)
      opts[key] = "";
      i += 1;
    }
  } else {
    // positional arg — accumulate into query
    opts.query += (opts.query ? " " : "") + arg;
    i += 1;
  }
}

if (!opts.query) {
  console.error("Usage: search.js \"query\" [--num N] [--categories cat1,cat2] [--engines e1,e2] [--time day|week|month|year] [--page N] [--lang en]");
  process.exit(1);
}

// ── Build URL ───────────────────────────────────────────────────────

const params = new URLSearchParams({
  q: opts.query,
  format: "json",
  categories: opts.categories,
  pageno: String(opts.page),
  language: opts.lang,
});

if (opts.engines) params.set("engines", opts.engines);
if (opts.time) params.set("time_range", opts.time);

const url = `${SEARXNG_HOST}/search?${params.toString()}`;

// ── Fetch (native or fallback) ─────────────────────────────────────

async function doFetch(url) {
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch(url);
  }
  // Fallback for older Node (unlikely with Node 18+ but just in case)
  return new Promise((resolve, reject) => {
    const https = require("https");
    const http = require("http");
    const { URL } = require("url");
    const parsed = new URL(url);
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode }));
      });
    });
    req.on("error", reject);
  });
}

async function Response(body, init) {
  this.status = init.status;
  this.ok = init.status >= 200 && init.status < 300;
  this.text = () => Promise.resolve(body.toString("utf-8"));
}

// ── Execute ─────────────────────────────────────────────────────────

(async () => {
  try {
    const res = await doFetch(url);

    if (!res.ok) {
      const status = res.status;
      if (status === 403) {
        console.error(`Error: HTTP 403 — JSON format not enabled.`);
        console.error(`Add 'json' to search.formats in your SearXNG settings.yml:`);
        console.error(`  search:`);
        console.error(`    formats:`);
        console.error(`      - html`);
        console.error(`      - json`);
      } else {
        console.error(`Error: HTTP ${status} from SearXNG at ${SEARXNG_HOST}`);
      }
      process.exit(1);
    }

    const text = await res.text();

    // Detect HTML response (JSON format not enabled in settings.yml)
    if (text.trim().startsWith("<!") || text.trim().startsWith("<html")) {
      console.error(`Error: SearXNG returned HTML instead of JSON.`);
      console.error(`JSON format is likely not enabled. Add 'json' to search.formats in settings.yml:`);
      console.error(`  search:`);
      console.error(`    formats:`);
      console.error(`      - html`);
      console.error(`      - json`);
      process.exit(1);
    }

    const data = JSON.parse(text);
    const results = data.results || [];
    const num = Math.min(parseInt(opts.num, 10) || 10, results.length);

    if (num === 0) {
      console.log(`No results found (query: '${opts.query}')`);
      process.exit(0);
    }

    for (let n = 0; n < num; n++) {
      const r = results[n];
      const snippet = (r.content || "").replace(/\n+/g, " ").trim();
      const truncated = snippet.length > 150 ? snippet.slice(0, 147) + "..." : snippet;
      console.log(`[${n + 1}] ${r.title || "Untitled"}`);
      console.log(`    ${r.url || "(no URL)"}`);
      console.log(`    ${truncated}`);
      if (n < num - 1) console.log();
    }

    console.log(`\n${num} result${num > 1 ? "s" : ""} from SearXNG (query: '${opts.query}')`);
  } catch (err) {
    const code = err.code || err.cause?.code;
    const msg = err.message || "";
    if (code === "ECONNREFUSED" || msg.includes("ECONNREFUSED")) {
      console.error(`Error: Cannot reach SearXNG at ${SEARXNG_HOST}. Is it running?`);
    } else if (code === "ENOTFOUND" || msg.includes("ENOTFOUND")) {
      console.error(`Error: Cannot resolve hostname for ${SEARXNG_HOST}.`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    process.exit(1);
  }
})();
