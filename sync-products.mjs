// =========================================================
// BUDGETBASE - builds products-en.json and products-es.json
// from your Google Sheet. It is run automatically by GitHub
// (see .github/workflows/sync-products.yml). You do not need
// to run it yourself.
//
// Safety rules:
//  - Only secure links to temu.com / temu.to are accepted.
//  - If the sheet looks broken (empty, not shared, or most products
//    suddenly missing), the existing files are NOT replaced.
// =========================================================

import fs from "node:fs";
import path from "node:path";

const SHEET_ID = "1xxvg5UBodhCkLkFEZLhfcFdUihDANzXEya_4a0uWk2I";
const TABS = { en: "Sheet1", es: "Sheet2" };
const ALLOWED_LINK_HOSTS = ["temu.com", "temu.to"];

// Do not replace the files if fewer than this share of the products
// survive (protects against a wiped or damaged sheet).
const MIN_KEEP_RATIO = 0.5;
const MIN_PRODUCTS_TO_CHECK_RATIO = 10;

const FORCE = String(process.env.FORCE || "").toLowerCase() === "true";
const OUT_DIR = process.env.OUT_DIR || ".";
// Only used for testing: replace the Google address with another one
const SOURCE_OVERRIDE = { en: process.env.SYNC_SOURCE_EN, es: process.env.SYNC_SOURCE_ES };

const COLUMN_ALIASES = {
  image: ["imageurl", "image", "imagen", "urlimagen", "urldeimagen", "foto"],
  name: ["name", "nombre", "title", "titulo", "producto", "product"],
  link: ["link", "enlace", "url", "affiliatelink", "enlacedeafiliado", "linkdeafiliado"],
  category: ["category", "categoria", "categorias"]
};

function normalizeKey(text) {
  return String(text).toLowerCase().normalize("NFD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");
}

function parseCSV(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell); cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      rows.push(row); row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ""));
}

function findColumn(headers, key, fallback) {
  const index = headers.findIndex(h => COLUMN_ALIASES[key].includes(normalizeKey(h)));
  return index === -1 ? fallback : index;
}

function cleanUrl(value, mustBeTemu) {
  try {
    const url = new URL(String(value || "").trim());
    if (url.protocol !== "https:") return "";
    if (mustBeTemu) {
      const host = url.hostname.toLowerCase();
      if (!ALLOWED_LINK_HOSTS.some(a => host === a || host.endsWith("." + a))) return "";
    }
    return url.href;
  } catch (error) {
    return "";
  }
}

function sheetUrl(lang) {
  return SOURCE_OVERRIDE[lang] ||
    `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(TABS[lang])}`;
}

async function download(url) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error("HTTP " + response.status);
      return await response.text();
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, attempt * 2000));
    }
  }
  throw lastError;
}

function readExisting(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch (error) {
    return [];
  }
}

async function buildLanguage(lang) {
  const file = path.join(OUT_DIR, `products-${lang}.json`);
  console.log(`\n[${lang}] reading ${TABS[lang]}...`);

  const text = await download(sheetUrl(lang));
  if (/^\s*</.test(text)) {
    throw new Error("Google returned a web page, not data. Is the sheet shared as 'Anyone with the link: Viewer'?");
  }

  const table = parseCSV(text);
  if (table.length < 2) throw new Error("The sheet tab is empty.");

  const headers = table[0];
  const col = {
    image: findColumn(headers, "image", 0),
    name: findColumn(headers, "name", 1),
    link: findColumn(headers, "link", 2),
    category: findColumn(headers, "category", 3)
  };

  const products = [];
  let skipped = 0;
  table.slice(1).forEach((cells, index) => {
    const name = String(cells[col.name] || "").trim();
    const link = cleanUrl(cells[col.link], true);
    if (!name || !link) {
      skipped++;
      console.log(`  skipped sheet row ${index + 2}: ${name ? "link is not a Temu link" : "no name"}`);
      return;
    }
    products.push({
      image: cleanUrl(cells[col.image], false),
      name: name,
      link: link,
      category: String(cells[col.category] || "").trim()
    });
  });

  const before = readExisting(file).length;
  console.log(`  valid products: ${products.length}, skipped rows: ${skipped}, products in current file: ${before}`);

  if (products.length === 0) {
    throw new Error("No valid products found. Keeping the current file.");
  }
  if (!FORCE && before >= MIN_PRODUCTS_TO_CHECK_RATIO && products.length < before * MIN_KEEP_RATIO) {
    throw new Error(
      `Only ${products.length} valid products now, against ${before} before. ` +
      "That looks like a damaged sheet, so the current file was kept. " +
      "If you really removed that many, run the workflow again with 'force' ticked."
    );
  }

  const output = JSON.stringify(products, null, 2) + "\n";
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current === output) {
    console.log("  no changes");
  } else {
    fs.writeFileSync(file, output, "utf8");
    console.log(`  wrote ${file}`);
  }
}

let failed = false;
for (const lang of ["en", "es"]) {
  try {
    await buildLanguage(lang);
  } catch (error) {
    failed = true;
    console.error(`  [${lang}] NOT UPDATED: ${error.message}`);
  }
}
if (failed) process.exit(1);
console.log("\nDone.");