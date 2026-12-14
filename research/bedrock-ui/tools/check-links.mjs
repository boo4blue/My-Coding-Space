// Checks every link in the notes. Run: node tools/check-links.mjs
// A link passes on any 2xx or 3xx answer after redirects.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const files = fs
  .readdirSync(ROOT)
  .filter((name) => name.endsWith(".md") || name.endsWith(".json"))
  .map((name) => path.join(ROOT, name));

const found = new Map(); // url -> first file that names it
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
    const url = match[0].replace(/[.,;:]+$/, "");
    if (!found.has(url)) found.set(url, path.basename(file));
  }
}

const urls = [...found.keys()].sort();
console.log(`links: ${urls.length} in ${files.length} files`);

let failed = 0;
for (const url of urls) {
  let code = "000";
  try {
    code = execFileSync(
      "curl",
      ["-sSL", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "25", url],
      { encoding: "utf8" },
    ).trim();
  } catch {
    code = "000";
  }
  const good = /^[23]\d\d$/.test(code);
  if (!good) failed++;
  console.log(`${good ? "ok  " : "FAIL"} ${code}  ${url}  (${found.get(url)})`);
}

if (failed) {
  console.error(`${failed} link(s) did not open`);
  process.exit(1);
}
console.log("all links open");
