// CysAudit fetcher: reads roster.json, pulls each character's gear from
// Blizzard's WoW Forever API, works out item levels, writes data/roster.json.
// Needs env vars BLIZZARD_CLIENT_ID and BLIZZARD_CLIENT_SECRET (GitHub secrets).

import { readFile, writeFile, mkdir } from "node:fs/promises";

const ROOT = new URL("../", import.meta.url);
const DATA = new URL("data/", ROOT);
const RAW = new URL("data/raw/", ROOT);
const CACHE_FILE = new URL("data/item-cache.json", ROOT);

const ID = process.env.BLIZZARD_CLIENT_ID;
const SECRET = process.env.BLIZZARD_CLIENT_SECRET;
if (!ID || !SECRET) {
  console.error("Missing BLIZZARD_CLIENT_ID or BLIZZARD_CLIENT_SECRET.");
  process.exit(1);
}

const roster = JSON.parse(await readFile(new URL("roster.json", ROOT), "utf8"));
const region = (roster.region || "us").toLowerCase();
const API = `https://${region}.api.blizzard.com`;
const PROFILE_NS = `profile-forever-${region}`;
const STATIC_NS = `static-forever-${region}`;

// Slots that count toward average item level (shirt and tabard don't).
const ILVL_SLOTS = [
  "HEAD", "NECK", "SHOULDER", "BACK", "CHEST", "WRIST", "HANDS", "WAIST",
  "LEGS", "FEET", "FINGER_1", "FINGER_2", "TRINKET_1", "TRINKET_2",
  "MAIN_HAND", "OFF_HAND", "RANGED",
];
// Slots we flag when they have no enchant.
const ENCHANT_SLOTS = ["HEAD", "SHOULDER", "BACK", "CHEST", "WRIST", "HANDS", "LEGS", "FEET", "MAIN_HAND"];

await mkdir(RAW, { recursive: true });

let cache = {};
// Hand-entered item levels for items Blizzard's API can't find: { "itemId": ilvl }
let overrides = {};
try { overrides = JSON.parse(await readFile(new URL("item-overrides.json", ROOT), "utf8")); } catch {}
try { cache = JSON.parse(await readFile(CACHE_FILE, "utf8")); } catch {}

async function getToken() {
  const res = await fetch("https://oauth.battle.net/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${ID}:${SECRET}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

const token = await getToken();

async function api(path, namespace) {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${API}${path}${sep}namespace=${namespace}&locale=en_US`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return { error: res.status, url };
  return res.json();
}

function slugify(name) {
  return encodeURIComponent(name.trim().toLowerCase().replace(/\s+/g, "-"));
}

const itemErrors = [];
async function getJson(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); continue; }
    return { error: res.status };
  }
  return { error: "retries" };
}

async function itemLevel(item) {
  if (item.level?.value) return item.level.value; // if Blizzard still sends it
  const id = item.item?.id;
  if (!id) return null;
  if (overrides[id] != null) return overrides[id];
  if (cache[id] != null) return cache[id];
  // Try the exact versioned link Blizzard gives first, then the plain alias.
  const urls = [];
  if (item.item?.key?.href) urls.push(item.item.key.href + "&locale=en_US");
  urls.push(`${API}/data/wow/item/${id}?namespace=${STATIC_NS}&locale=en_US`);
  // Fallbacks: Forever's item database is missing many items, but most
  // Forever items share IDs with Classic Era / Season of Discovery.
  urls.push(`${API}/data/wow/item/${id}?namespace=static-classic1x-${region}&locale=en_US`);
  urls.push(`${API}/data/wow/item/${id}?namespace=static-classic-${region}&locale=en_US`);
  for (const url of urls) {
    const data = await getJson(url);
    if (!data.error && data.level != null) { cache[id] = data.level; return data.level; }
    if (url === urls[urls.length - 1]) itemErrors.push({ id, name: item.name?.en_US ?? item.name, url: url.replace(/access_token=[^&]*/, ""), error: data.error ?? "no level field", keys: data.error ? undefined : Object.keys(data) });
  }
  return null;
}

// Optional: save the guild roster so full names can be picked from it.
if (roster.guild) {
  const g = encodeURIComponent(roster.guild.trim().toLowerCase().replace(/\s+/g, "-"));
  const gr = await api(`/data/wow/guild/${g}/roster`, PROFILE_NS);
  await writeFile(new URL("guild-roster.json", RAW), JSON.stringify(gr, null, 2));
  console.log(gr.error ? `Guild roster: error ${gr.error}` : `Guild roster: ${gr.members?.length ?? 0} members`);
}

const results = [];
for (const entry of roster.characters) {
  const slug = slugify(entry.name);
  const profile = await api(`/profile/wow/character/${slug}`, PROFILE_NS);
  const equip = await api(`/profile/wow/character/${slug}/equipment`, PROFILE_NS);
  await writeFile(new URL(`${slug}.json`, RAW), JSON.stringify({ profile, equip }, null, 2));

  if (profile.error || equip.error) {
    console.log(`${entry.name}: not found or not readable (profile ${profile.error ?? 200}, equipment ${equip.error ?? 200})`);
    results.push({ name: entry.name, group: entry.group ?? "main", error: profile.error || equip.error });
    continue;
  }

  const slots = {};
  for (const it of equip.equipped_items ?? []) {
    const type = it.slot?.type;
    slots[type] = {
      name: it.name,
      id: it.item?.id,
      quality: it.quality?.type,
      ilvl: await itemLevel(it),
      enchanted: Array.isArray(it.enchantments) && it.enchantments.length > 0,
      inventoryType: it.inventory_type?.type,
    };
  }

  // Average like the game: empty slots count as 0; a two-hander with no
  // off-hand counts twice.
  let total = 0;
  let counted = 0;
  const empty = [];
  const unknown = [];
  for (const s of ILVL_SLOTS) {
    if (s === "OFF_HAND" && !slots.OFF_HAND && slots.MAIN_HAND?.inventoryType === "TWOHWEAPON") {
      if (slots.MAIN_HAND.ilvl != null) { total += slots.MAIN_HAND.ilvl; counted++; }
      continue;
    }
    if (!slots[s]) { empty.push(s); counted++; continue; } // empty slot counts as 0
    if (slots[s].ilvl == null) { unknown.push(s); continue; } // unknown item: left out
    total += slots[s].ilvl; counted++;
  }
  const avgIlvl = counted ? Math.round((total / counted) * 10) / 10 : null;

  let lowest = null;
  for (const s of ILVL_SLOTS) {
    const v = slots[s]?.ilvl;
    if (v != null && (!lowest || v < lowest.ilvl)) lowest = { slot: s, ilvl: v, name: slots[s].name };
  }

  const missingEnchants = ENCHANT_SLOTS.filter((s) => slots[s] && !slots[s].enchanted);

  results.push({
    name: entry.name,
    group: entry.group ?? "main",
    role: entry.role ?? null,
    level: profile.level,
    class: profile.character_class?.name,
    spec: profile.active_spec?.name ?? null,
    guild: profile.guild?.name ?? null,
    lastLogin: profile.last_login_timestamp ?? null,
    avgIlvl,
    lowest,
    emptySlots: empty,
    unknownIlvlSlots: unknown,
    missingEnchants,
    slots,
  });
  console.log(`${entry.name}: level ${profile.level} ${profile.character_class?.name ?? ""}, avg ilvl ${avgIlvl}, missing enchants: ${missingEnchants.join(", ") || "none"}`);
}

const main = results.filter((r) => !r.error && r.group === "main");
const raidAvg = main.length ? Math.round((main.reduce((a, r) => a + r.avgIlvl, 0) / main.length) * 10) / 10 : null;

await writeFile(new URL("roster.json", DATA), JSON.stringify({ updated: new Date().toISOString(), region, raidAvg, characters: results }, null, 2));
await writeFile(CACHE_FILE, JSON.stringify(cache, null, 2));
await writeFile(new URL("item-errors.json", RAW), JSON.stringify(itemErrors, null, 2));
if (itemErrors.length) console.log(`Item lookups that failed: ${itemErrors.length} (see data/raw/item-errors.json)`);
console.log(`Raid average (main roster): ${raidAvg}`);
