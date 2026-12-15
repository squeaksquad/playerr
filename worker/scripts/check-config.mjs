#!/usr/bin/env node
// Runs before `npm run deploy`. wrangler.jsonc is each deployment's own file
// and is not in git, so nothing else notices when it falls behind the code:
// this compares it with wrangler.example.jsonc and refuses to deploy when a
// setting the template has is missing, or a placeholder was never filled in.
//
// It also remembers the file's SHA-256 from the last time you confirmed it
// matches the copy in your password manager (`npm run config:saved`, kept in
// the gitignored .saved-copy.sha256), and says whether it has changed since,
// so a deploy from an unchanged file needs no trip to the password manager.
//
//   node scripts/check-config.mjs [config] [template]
//   node scripts/check-config.mjs --saved      (record the current file as saved)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";

const SAVED = ".saved-copy.sha256";
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
if (process.argv[2] === "--saved") {
  writeFileSync(SAVED, sha("wrangler.jsonc") + "\n");
  console.log(`✓ recorded wrangler.jsonc as matching your saved copy (${SAVED})`);
  process.exit(0);
}

const [config = "wrangler.jsonc", template = "wrangler.example.jsonc"] = process.argv.slice(2);

/** JSONC → value: drop // and /* *\/ comments outside strings, then trailing commas. */
function parseJsonc(text) {
  let out = "", i = 0, inString = false;
  while (i < text.length) {
    const c = text[i], d = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") { out += d; i += 2; continue; }
      if (c === '"') inString = false;
      i++;
    } else if (c === '"') { inString = true; out += c; i++; }
    else if (c === "/" && d === "/") { while (i < text.length && text[i] !== "\n") i++; }
    else if (c === "/" && d === "*") { i = text.indexOf("*/", i + 2); i = i < 0 ? text.length : i + 2; }
    else { out += c; i++; }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Every setting as a path. Array items are named by what identifies them (a binding, a name) so order doesn't matter. */
function paths(value, prefix = "", into = new Set()) {
  if (Array.isArray(value)) {
    value.forEach((item, n) => {
      const id = item && typeof item === "object" ? item.binding ?? item.name ?? item.class_name ?? item.tag : undefined;
      paths(item, `${prefix}[${id ?? n}]`, into);
    });
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) paths(v, prefix ? `${prefix}.${k}` : k, into);
  } else if (prefix) into.add(prefix);
  return into;
}

function fail(lines) {
  console.error(`\n✘ ${config} is not ready to deploy:\n` + lines.map((l) => `  - ${l}`).join("\n") +
    `\n\n  If another machine or your password manager has a newer copy, use that one.\n  Otherwise add what is missing from ${template}, then save the new file to your\n  password manager. See "Working from another computer" in the README.\n`);
  process.exit(1);
}

if (!existsSync(config)) fail([`the file is missing. Restore your saved copy, or for a new deployment: cp ${template} ${config} and fill it in (README, Self-hosting).`]);
let mine, theirs;
try { mine = parseJsonc(readFileSync(config, "utf8")); } catch (e) { fail([`it does not parse: ${e.message}`]); }
theirs = parseJsonc(readFileSync(template, "utf8"));

const have = paths(mine);
const problems = [...paths(theirs)].filter((p) => !have.has(p) && p !== "$schema").map((p) => `missing ${p} (the template has it)`);
const raw = JSON.stringify(mine);
if (/example\.com/.test(raw)) problems.push("it still has example.com placeholders (hostname, base URLs or sender addresses)");
if (/"database_id":"0{8}-0{4}-0{4}-0{4}-0{12}"/.test(raw)) problems.push("d1_databases database_id is still the placeholder");
if (/"id":"0{32}"/.test(raw)) problems.push("kv_namespaces id is still the placeholder (npx wrangler kv namespace create OAUTH_KV)");
if (/"R2_ACCOUNT_ID":"</.test(raw)) problems.push("vars.R2_ACCOUNT_ID is still the placeholder (your Cloudflare account id: npx wrangler whoami)");
if (problems.length) fail(problems);
console.log(`✓ ${config} has every setting in ${template}`);

if (config === "wrangler.jsonc") {
  const recorded = existsSync(SAVED) ? readFileSync(SAVED, "utf8").trim() : null;
  if (recorded === sha(config)) {
    console.log(`✓ unchanged since it last matched your password manager's copy`);
  } else {
    console.error(`\n✘ ${config} ${recorded ? "has changed since it last matched" : "has not been confirmed against"} your password manager's copy.\n` +
      `  Compare the two (or save this one there if it's the newer), then run\n` +
      `  \`npm run config:saved\` and deploy again.\n`);
    process.exit(1);
  }
}
