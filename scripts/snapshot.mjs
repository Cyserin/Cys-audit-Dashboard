// Builds a standalone copy of the dashboard with the data inlined, so it can be
// shared or opened as a single file. Usage: node scripts/snapshot.mjs [out.html]
import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const CLASS_BY_ID = { 1: "Warrior", 2: "Paladin", 3: "Hunter", 4: "Rogue", 5: "Priest", 7: "Shaman", 8: "Mage", 9: "Warlock", 11: "Druid" };

const html = await readFile(new URL("index.html", root), "utf8");
const data = JSON.parse(await readFile(new URL("data/roster.json", root), "utf8"));
let guild = null;
try {
  const g = JSON.parse(await readFile(new URL("data/raw/guild-roster.json", root), "utf8"));
  guild = (g.members || []).map(({ character: c, rank }) => ({
    name: c.name + (c.surname ? " " + c.surname : ""), level: c.level, cls: CLASS_BY_ID[c.playable_class?.id] || "?", rank,
  }));
} catch {}

let overrides = {};
try { overrides = JSON.parse(await readFile(new URL("item-overrides.json", root), "utf8")); } catch {}

const roster = JSON.parse(await readFile(new URL("roster.json", root), "utf8"));

const safe = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
const inject = `<script>window.CYS_DATA=${safe(data)};window.CYS_GUILD=${safe(guild)};window.CYS_OVERRIDES=${safe(overrides)};window.CYS_ROSTER=${safe(roster)};</script>\n<script>\n/* CysAudit dashboard.`;
let out = html.replace("<script>\n/* CysAudit dashboard.", () => inject);
if (out === html) throw new Error("Couldn't find the script marker in index.html");

// Fonts go inside the file too, so the copy looks the same anywhere.
for (const f of ["marcellus", "source-sans-3"]) {
  const b = await readFile(new URL(`fonts/${f}.woff2`, root));
  out = out.replace(`fonts/${f}.woff2`, `data:font/woff2;base64,${b.toString("base64")}`);
}

const file = process.argv[2] || "cysaudit-snapshot.html";
await writeFile(file, out);
console.log(`Wrote ${file} (data from ${data.updated})`);
