import React, { useState, useEffect, useCallback, useRef } from 'react';
import * as XLSX from 'xlsx';
import {
  Upload, Image as ImageIcon, Package, Boxes, Search, Truck, ClipboardList,
  FileSpreadsheet, Download, CheckCircle2, XCircle, Trash2, Loader2,
  AlertCircle, LayoutDashboard, FileText, Archive, ListChecks, Plus, RefreshCw, Link2, Info, Check,
} from 'lucide-react';
/* ============================== helpers ============================== */
const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return isNaN(n) ? 0 : n;
};
const genId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
async function resizeImageToBase64(file, maxDim = 1500, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) { height = Math.round((height * maxDim) / width); width = maxDim; }
          else { width = Math.round((width * maxDim) / height); height = maxDim; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', quality), base64: canvas.toDataURL('image/jpeg', quality).split(',')[1] });
      };
      img.onerror = () => reject(new Error('IMAGE_DECODE_FAILED'));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error('FILE_READ_FAILED'));
    reader.readAsDataURL(file);
  });
}
let pdfjsLoadPromise = null;
function loadPdfJs() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
  if (pdfjsLoadPromise) return pdfjsLoadPromise;
  pdfjsLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    script.onload = () => {
      try {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      } catch (e) { reject(e); }
    };
    script.onerror = () => reject(new Error('PDFJS_LOAD_FAILED'));
    document.body.appendChild(script);
  });
  return pdfjsLoadPromise;
}
function canvasToScaled(canvas, maxDim, quality) {
  let { width, height } = canvas;
  let out = canvas;
  if (width > maxDim || height > maxDim) {
    let w = width, h = height;
    if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; } else { w = Math.round((w * maxDim) / h); h = maxDim; }
    const resized = document.createElement('canvas');
    resized.width = w; resized.height = h;
    resized.getContext('2d').drawImage(canvas, 0, 0, w, h);
    out = resized;
  }
  const dataUrl = out.toDataURL('image/jpeg', quality);
  return { dataUrl, base64: dataUrl.split(',')[1] };
}
// Physically rotates a base64 JPEG by a multiple of 90° (positive = clockwise, matching how
// consumption_sheet's "orientation" field is worded) before a corrected re-extraction call — used
// only for a page the model itself reported as sideways; every other document type never calls this.
function rotateBase64Image(base64, degreesClockwise) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const swap = degreesClockwise === 90 || degreesClockwise === -90;
      const canvas = document.createElement('canvas');
      canvas.width = swap ? img.height : img.width;
      canvas.height = swap ? img.width : img.height;
      const ctx = canvas.getContext('2d');
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((degreesClockwise * Math.PI) / 180);
      ctx.drawImage(img, -img.width / 2, -img.height / 2);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      resolve(dataUrl.split(',')[1]);
    };
    img.onerror = () => reject(new Error('ROTATE_IMAGE_DECODE_FAILED'));
    img.src = `data:image/jpeg;base64,${base64}`;
  });
}
const ORIENTATION_TO_ROTATE_DEG = { rotate_cw: 90, rotate_ccw: -90, upside_down: 180 };
// Must stay byte-identical to the fixed part of the interior-gap flag reason set inside
// consumption_sheet's shape() — see the comment next to where that string is built. Checking the
// reason text (rather than a separate internal field) means this never has to touch what a row
// actually carries once it's on screen or saved; it just reads what's already there.
const DROPPED_ROW_FLAG_MARKER = 'usually means a row was skipped during extraction';
// Detects which printed copy a PDF page is (Original/Duplicate/Triplicate/Extra/e-Way Bill) by reading
// the PDF's own text layer — free, instant, no API call. Only works for real digital PDFs (which is
// exactly how dispatch bills come in); photographed JPG/PNG pages have no text layer, so this always
// returns 'unknown' for those and nothing changes for them. Used to skip sending duplicate/e-Way Bill
// pages to the vision API at all for dispatch-bill uploads, since sending all of them was burning
// through the rate limit on a single multi-copy bill for pages we were always going to discard anyway.
function detectCopyLabel(text) {
  const t = (text || '').replace(/\s+/g, ' ');
  if (/e-?way\s*bill\s*details/i.test(t)) return 'ewaybill';
  if (/original\s*for\s*recipient/i.test(t)) return 'original';
  if (/duplicate\s*for\s*transporter/i.test(t)) return 'duplicate';
  if (/triplicate\s*for\s*supplier/i.test(t)) return 'triplicate';
  if (/extra\s*copy/i.test(t)) return 'extra';
  if (/quadruplicate/i.test(t)) return 'extra';
  return 'unknown';
}
async function pdfFileToPages(file, maxDim = 1500, quality = 0.85) {
  const pdfjsLib = await loadPdfJs();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width; canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
    const { dataUrl, base64 } = canvasToScaled(canvas, maxDim, quality);
    let copyLabel = 'unknown';
    try {
      const textContent = await page.getTextContent();
      copyLabel = detectCopyLabel(textContent.items.map(it => it.str).join(' '));
    } catch (e) { /* no text layer (scanned PDF) — leave as unknown, nothing gets auto-skipped */ }
    pages.push({ dataUrl, base64, page: i, copyLabel });
  }
  return pages;
}
// Triggers a real file download of a workbook. Only ever called from a direct, explicit click on the
// "Download .xlsx" button inside the export modal (never automatically) — each call is therefore its
// own fresh user gesture, which is what browsers require before they'll reliably allow a download.
// Earlier versions of this app ALSO called window.open() as an automatic "fallback" any time the artifact
// was running inside an iframe — which, inside Claude.ai, is always. That meant every single export
// silently fired two download attempts back-to-back (the <a download> click, then a second one via
// window.open), which is exactly the kind of back-to-back automatic download pattern Chrome and other
// browsers throttle after the first one in a session — the second, third, etc. get silently swallowed
// with no error thrown, which is consistent with "the first export I tried worked, later ones didn't."
// That automatic second attempt has been removed; this function now makes exactly one attempt per click.
function downloadWorkbook(wb, filename) {
  const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([wbout], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
}
// Tab-separated text pastes into Excel/Google Sheets as real columns — this is the export path that is
// guaranteed to work no matter what the browser does with actual file downloads, because selecting text
// and pressing Ctrl+C is a native browser action, not a scriptable API call that a sandbox can block.
function toTSV(rows, columns) {
  const esc = (v) => String(v ?? '').replace(/\t/g, ' ').replace(/\r?\n/g, ' ');
  const header = columns.map(c => esc(c.label)).join('\t');
  const body = rows.map(r => columns.map(c => esc(r[c.key])).join('\t')).join('\n');
  return rows.length ? `${header}\n${body}` : header;
}
// For a multi-sheet export (e.g. one item per customer-stock sheet), stacks every sheet's title + TSV
// block into ONE pasteable string, separated by a blank line. This exists so a 15-36-item customer
// stock export doesn't require selecting the dropdown and copy-pasting once per item — one paste gets
// everything, landing as stacked title/header/data blocks in a single Excel sheet (not separate tabs,
// but every row of every item is present in one action). The per-item dropdown view is kept alongside
// this for anyone who specifically wants to paste one item into its own existing tab.
function toMultiBlockTSV(sheets) {
  return sheets.map(s => `${s.name}\n${toTSV(s.rows, s.columns)}`).join('\n\n');
}
// Builds a valid, UNIQUE Excel worksheet name from arbitrary text: strips the characters Excel forbids
// in sheet names (\ / ? * [ ] :), enforces the 31-character limit, falls back to "Sheet" if nothing is
// left, and de-dupes case-insensitively (Excel treats "Kaju Bake" and "kaju bake" as the same name) by
// appending _2, _3, ... Tested against duplicate, empty, overlong, unicode, and symbol-only names.
function sanitizeSheetName(rawName, usedNamesLower) {
  let base = String(rawName || '').replace(/[\\/*?:[\]]/g, '').trim();
  if (!base) base = 'Sheet';
  base = base.slice(0, 31);
  let candidate = base;
  let n = 2;
  while (usedNamesLower.has(candidate.toLowerCase())) {
    const suffix = `_${n}`;
    candidate = base.slice(0, Math.max(1, 31 - suffix.length)) + suffix;
    n++;
  }
  usedNamesLower.add(candidate.toLowerCase());
  return candidate;
}
// A worksheet with a title line above the table (used for per-customer stock ledgers). Built as one
// array-of-arrays so the title never overwrites real header cells — an earlier version wrote the title
// into cell A1 with sheet_add_aoa AFTER json_to_sheet had already put "Date" there, silently clobbering
// the header of every stock export.
function buildTitledSheet(title, rows, columns) {
  const header = columns.map(c => c.label);
  const body = rows.map(r => columns.map(c => r[c.key] ?? ''));
  return XLSX.utils.aoa_to_sheet([[title], [], header, ...body]);
}
function buildTableSheet(rows, columns) {
  const data = rows.length ? rows.map(r => { const o = {}; columns.forEach(c => { o[c.label] = r[c.key]; }); return o; }) : [{}];
  return XLSX.utils.json_to_sheet(data);
}
// Builds the actual .xlsx workbook from the modal's sheet list, on demand, only when the person clicks
// "Download .xlsx" — kept separate from the copy-paste view (which is built instantly and can't fail)
// so a workbook-building problem never blocks the one export path that's guaranteed to work.
function buildWorkbookFromSheets(sheets) {
  const wb = XLSX.utils.book_new();
  const usedNamesLower = new Set();
  sheets.forEach(s => {
    const ws = s.kind === 'titled' ? buildTitledSheet(s.title || s.name, s.rows, s.columns) : buildTableSheet(s.rows, s.columns);
    const safeName = sanitizeSheetName(s.name, usedNamesLower);
    XLSX.utils.book_append_sheet(wb, ws, safeName);
  });
  return wb;
}
function repairTruncatedJson(text) {
  // Best-effort recovery when a response got cut off mid-object: trim back to the
  // last fully-closed brace/bracket, then close whatever's still left open.
  const lastGood = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (lastGood === -1) throw new Error('UNPARSEABLE');
  let s = text.slice(0, lastGood + 1);
  const stack = [];
  for (const ch of s) {
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' && stack[stack.length - 1] === '{') stack.pop();
    else if (ch === ']' && stack[stack.length - 1] === '[') stack.pop();
  }
  while (stack.length) s += (stack.pop() === '{' ? '}' : ']');
  s = s.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(s);
}
// Standalone-hosting version: extraction always goes through OUR OWN backend at /api/extract,
// which holds the real Anthropic API key server-side and forwards to Anthropic. The browser never
// sees the key at all — there's no "own key vs free proxy" branch anymore because there's only one
// path now, and it's never rate-limited by a shared quota (the whole point of this migration).
// A 401 here means the login session expired; dispatching 'fims-unauthorized' sends the app back
// to the login screen instead of showing a confusing extraction error.
async function callClaudeExtract(systemPrompt, base64Image, signal) {
  const res = await fetch('/api/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    signal,
    body: JSON.stringify({ systemPrompt, base64Image }),
  });
  if (res.status === 401) {
    window.dispatchEvent(new Event('fims-unauthorized'));
    throw new Error('EXTRACT_HTTP_401: session expired, please log in again');
  }
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`EXTRACT_HTTP_${res.status}: ${bodyText.slice(0, 300)}`);
    err.status = res.status;
    // surface a Retry-After hint if the server sent one — used to size the backoff wait
    const retryAfter = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
    if (retryAfter) err.retryAfterMs = (parseFloat(retryAfter) || 0) * 1000;
    throw err;
  }
  const data = await res.json();
  const block = (data.content || []).find(b => b.type === 'text');
  if (!block) throw new Error('EXTRACT_EMPTY: no text block in response');
  let clean = block.text.trim();
  clean = clean.replace(/^```(json)?/i, '').replace(/```$/,'').trim();
  const firstBrace = Math.min(
    ...['[', '{'].map(ch => { const i = clean.indexOf(ch); return i === -1 ? Infinity : i; })
  );
  if (firstBrace > 0 && firstBrace !== Infinity) clean = clean.slice(firstBrace);
  // Anthropic's own signal for "I was cut off by max_tokens before I finished" — confirmed directly:
  // a dense production-register page came back with only 1 of ~33 real rows, another with 23 of 31,
  // both silently "successful" because the truncated JSON still happened to parse (or repair-parse)
  // cleanly. Trusting stop_reason here, rather than only reacting to a JSON.parse failure, is what
  // catches BOTH failure shapes: a response cut off cleanly between two complete items (parses fine,
  // just missing everything after) and one cut off mid-item (fails to parse, needs repairTruncatedJson).
  const truncated = data.stop_reason === 'max_tokens';
  try {
    return { raw: JSON.parse(clean), truncated };
  } catch (parseErr) {
    // response was cut off badly enough that even a well-formed prefix doesn't exist — needing the
    // salvage repair is itself evidence of truncation, regardless of what stop_reason said.
    return { raw: repairTruncatedJson(clean), truncated: true };
  }
}
/* ============================== storage ============================== */
const STORAGE_KEYS = {
  // ALL CAPS on purpose, unlike every other tab here — a person-facing choice (this is the tab that
  // gets opened/searched by hand most often in the raw Google Sheet, so it's meant to stand out at a
  // glance in the tab strip against the lowercase fims_* tabs). IMPORTANT: this must exactly match the
  // real tab's name in the Sheet — if you rename the tab in Sheets, update this string to match (and
  // vice versa: changing this string alone, without renaming the actual tab, makes the app start a
  // brand-new empty tab under the new name instead of finding the existing one with its data).
  rawMaterialIn: 'RAW_MATERIAL_IN',
  // Tukda (leftover) reels — same ALL CAPS treatment as RAW_MATERIAL_IN above and for the same reason,
  // plus it keeps the two visually paired in the tab strip. Kept as its own tab entirely, not a flag on
  // rawMaterialIn rows, so original reels and leftover stock are separated at the Sheet level too, not
  // just in the app.
  rawMaterialLeftover: 'RAW_MATERIAL_TUKDA',
  consumption: 'fims_consumption',
  production: 'fims_production',
  customerDispatch: 'fims_customer_dispatch',
  daburSpecs: 'fims_dabur_specs',
  daburPO: 'fims_dabur_po',
  daburDispatch: 'fims_dabur_dispatch',
  // ONE row holding the linked external cutting-spec Google Sheet's ID — see the "Cutting-Spec Sheet"
  // panel on the Dabur — Spec Master tab. Stored as just another tiny flat register (same generic
  // tab-bridge, zero new backend storage code) rather than browser localStorage, so which sheet is
  // linked survives across devices/browsers the same way every other piece of app data does.
  daburSpecSheetConfig: 'fims_dabur_spec_sheet_config',
  // A local mirror of every customer's real Sheet content (every ledger row across every block/tab),
  // refreshed whenever a Sheet ID is imported or pushed to — see confirmSheetImport/pushCustomerSheetNow.
  // Stored as just another flat register (same generic tab-bridge everything else here uses), so global
  // search can look through every customer's real Sheet data locally, without a live API call per search.
  customerSheetsMirror: 'fims_customer_sheets_mirror',
  // One row per (customer, sheetTab, block): how many real rows that block held as of the last time this
  // app actually looked (a push succeeding, an import, or an explicit "Sync from Sheet") — the baseline
  // syncFromSheet compares a fresh read against to find rows someone added by hand directly in the real
  // Sheet. See updateKnownCountsFromMirrorRows/syncFromSheet.
  customerSheetKnownCounts: 'fims_customer_sheet_known_counts',
};
// Every STORAGE_KEYS register that's "one row per real thing" AND realistically gets hand-edited in
// the raw Google Sheet (a person typing a reel straight into RAW_MATERIAL_IN being the confirmed real
// case) — used by the id-backfill pass on load (see the initial load effect) to catch a row that has
// no internal id because nothing in the Sheet UI ever prompted for one. Deliberately excludes the
// STORAGE_KEYS entries that aren't this shape: daburSpecSheetConfig is a single config blob, not row
// data with its own identity; customerSheetsMirror and customerSheetKnownCounts are both system-managed
// reflections of a customer's OWN external Sheet, never a tab a person hand-edits directly.
const ID_BACKFILL_REGISTERS = Object.keys(STORAGE_KEYS).filter(k => k !== 'daburSpecSheetConfig' && k !== 'customerSheetsMirror' && k !== 'customerSheetKnownCounts');
const CATALOG_KEY = 'fims_product_catalog';
// Exact item names, one per customer — used to correct handwriting misreads during extraction (e.g.
// "g" vs "9", "&" vs "8"). Starts EMPTY on purpose: every customer's items get added by importing
// their Google Sheet ID (see the Customer Sheets tab) rather than being hardcoded here, so this app
// works for whichever customers you actually have, not just the three it happened to be built
// against. `sheetGroup` is the tab name this item lands under in that customer's own Google Sheet —
// several variants of the same base item (e.g. "IT 500 Lid" and "IT 500 Container") share one tab.
const catalogEntries = (customer, pairs) => pairs.map(([item, sheetGroup]) => ({ id: genId(), customer, item, sheetGroup }));
const DEFAULT_PRODUCT_CATALOG = [];
const CUSTOMER_MAPPING_KEY = 'fims_customer_mapping';
// Which external Google Sheet ID each customer's own stock sheet lives at (see the "Customer
// Sheets" tab) — a separate, customer-owned spreadsheet, never a tab on the main FIMS sheet. Also
// doubles as the "already imported" registry for the Customer Sheets CRUD workflow (tracks when
// each customer's sheet was last imported from / pushed to).
const CUSTOMER_SHEET_IDS_KEY = 'fims_customer_sheet_ids';
// Maps the raw text a dispatch bill's Party field (or a production row's bracketed customer) was
// actually written as, to the one real known customer it means — e.g. "Bindal technopolymer pvt.
// ltd." really is "BINDAL STOCK 1.08.26". Checked before the fuzzy substring-containment guess in
// matchCustomer, so once taught, a legal-name variant resolves straight to the right customer
// instead of spinning up a disconnected duplicate with no Sheet ID and no visible data anywhere.
const CUSTOMER_NAME_ALIASES_KEY = 'fims_customer_name_aliases';
// Lower-priority fallback keywords — only used when a ledger entry doesn't exactly match one of the
// catalog's known item names above (e.g. a pack-size variant that isn't in the catalog yet). Starts
// empty along with the catalog above; importing a customer sheet adds both an exact-name rule per
// item and a broader fallback rule automatically (see confirmSheetImport).
const FALLBACK_CUSTOMER_MAPPING = [];
// Word-level shorthand a person can teach the app themselves ("J" -> "Jumbo", "CONT" -> "Container")
// instead of asking for a code change every time a new abbreviation shows up on a handwritten sheet.
// Applied in two places: (1) fed into the extraction prompt so Claude writes the expanded form
// directly into "description" when it recognizes one of these, and (2) run as a text substitution
// inside normalizeVariant/normalizeForCatalogMatch below, so even an entry that DIDN'T get expanded
// at extraction time (typed by hand, or extracted before this abbreviation was taught) still matches
// the right catalog item / customer-stock variant. Starts empty — nothing is assumed.
const ABBREVIATIONS_KEY = 'fims_abbreviations';
const DEFAULT_ABBREVIATIONS = [];
function buildAbbreviationsText(abbreviations) {
  if (!abbreviations || !abbreviations.length) return '  (none taught yet)';
  return abbreviations.map(a => `  "${a.short}" = "${a.long}"`).join('\n');
}
// The mapping actually used: one EXACT-item-name rule per catalog entry (checked first, most reliable),
// then the broader fallback keywords above for anything that doesn't hit an exact match.
const DEFAULT_CUSTOMER_MAPPING = [
  ...DEFAULT_PRODUCT_CATALOG.map(c => ({ id: genId(), keyword: c.item.toLowerCase(), customer: c.customer })),
  ...FALLBACK_CUSTOMER_MAPPING,
];
function buildCatalogText(catalog) {
  if (!catalog || !catalog.length) return '  (no known items yet)';
  const byCustomer = {};
  catalog.forEach(c => { (byCustomer[c.customer] = byCustomer[c.customer] || []).push(c.item); });
  return Object.entries(byCustomer).map(([customer, items]) => `  ${customer}: ${items.join(', ')}`).join('\n');
}
// Recent CONFIRMED register rows, given to the model as a cross-check reference for the {{RECENT_
// ENTRIES}} placeholder — a SELF-CHECK AID, not a skip-instruction (see the prompt text around that
// placeholder): the same physical page can get re-uploaded once new rows are added below earlier ones,
// so a row on THIS page might be one already recorded correctly last time. Giving the model something
// concrete to compare its OWN reading against lets a misread digit get caught before it's finalized,
// rather than only after (see flagLikelyReReadDuplicates, the deterministic client-side backup check
// for the exact same failure — this is the same protection, applied earlier, before a bad number is
// even written down, instead of only catching it once it's already sitting in the review queue).
// Capped to a recent window so this can't grow unbounded as the register accumulates months/years of
// history — 30 days comfortably covers how long a single physical page realistically stays in use
// before it's full and a new one is started.
const RECENT_ENTRIES_WINDOW_DAYS = 30;
function buildRecentEntriesText(rows) {
  if (!rows || !rows.length) return '  (none yet)';
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RECENT_ENTRIES_WINDOW_DAYS);
  const cutoffKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
  const recent = rows.filter(r => (r.description || '').trim() && dateSortKey(r.date) >= cutoffKey);
  if (!recent.length) return `  (none in the last ${RECENT_ENTRIES_WINDOW_DAYS} days)`;
  const sorted = [...recent].sort((a, b) => dateSortKey(a.date).localeCompare(dateSortKey(b.date)));
  return sorted.map(r => `  ${r.date} | ${r.description} | ${r.pieces || 0} pieces`).join('\n');
}
// A row coming back from Google Sheets is always made of strings — every cell, no matter what was
// written into it. That's fine for most fields (the `num()` helper already tolerates numeric
// strings), but `stockConfirmed` is checked as a real boolean (`!row.stockConfirmed`), and the
// string `"false"` is truthy in JS — so without this fix, every row would look permanently
// "confirmed" after a single round trip through the Sheet. This coerces just that one known
// boolean field back to a real boolean on the way in; everything else passes through untouched.
function coerceStorageValue(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  if ('stockConfirmed' in out) out.stockConfirmed = out.stockConfirmed === true || out.stockConfirmed === 'true';
  return out;
}
// window.storage shim: the original Claude.ai artifact persisted data through a built-in
// `window.storage.get/set/delete(key, ephemeral)` API baked into the artifact sandbox. That API
// doesn't exist outside Claude.ai, so this shim reimplements the same interface on top of our own
// backend's /api/sheets/:tab endpoint (which in turn reads/writes a real Google Sheet tab) — every
// other function in this file that calls window.storage needed zero further changes.
// The backend's sheets endpoint speaks in arrays of flat row objects (so the Sheet stays a normal,
// readable spreadsheet with real columns) — this shim bridges that to the original blob-string
// interface, JSON-stringifying/parsing on the way through, and coercing row types on read.
window.storage = {
  async get(key) {
    const res = await fetch(`/api/sheets/${encodeURIComponent(key)}`, { credentials: 'include' });
    if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return null; }
    if (!res.ok) throw new Error(`Sheets read failed: HTTP ${res.status}`);
    const data = await res.json();
    const rows = Array.isArray(data.rows) ? data.rows.map(coerceStorageValue) : [];
    if (!rows.length) return null;
    return { value: JSON.stringify(rows) };
  },
  async set(key, value) {
    let rows = [];
    try { rows = JSON.parse(value); } catch (e) { rows = []; }
    if (!Array.isArray(rows)) rows = [];
    const res = await fetch(`/api/sheets/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ rows }),
    });
    if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return; }
    if (!res.ok) throw new Error(`Sheets write failed: HTTP ${res.status}`);
  },
  async delete(key) {
    // Deleting = writing an empty array, which clears the tab's contents (the tab itself stays).
    await window.storage.set(key, '[]');
  },
};
// A transient read failure (Render cold-start, a dropped request, a momentary Sheets API hiccup) used
// to be swallowed here and silently treated as "this register has no rows" — indistinguishable from a
// genuinely empty register. Confirmed directly as the real cause of a severe data-loss incident: one
// bad read of fims_customer_dispatch on page load silently seeded React state with [] instead of its
// real multi-week history; the very next confirm/push then persisted that near-empty state, overwriting
// the real Sheet's full history with just the one new row. Retries first (most transient failures clear
// within a couple seconds), and if every attempt still fails, THROWS instead of returning [] — the
// caller (the main load effect) must never treat "couldn't read this register" the same as "read it,
// it's empty," since persisting the former back is exactly how real history gets destroyed.
async function loadRegister(key, attempt = 0) {
  try {
    const r = await window.storage.get(key, false);
    if (r && r.value) return JSON.parse(r.value);
    return [];
  } catch (e) {
    if (attempt < 2) { await sleep(600 * (attempt + 1)); return loadRegister(key, attempt + 1); }
    throw e;
  }
}
// Deliberately does NOT swallow its own errors — a confirmed row already shows in the app's local
// state the instant it's confirmed, completely independent of whether this save actually reaches the
// Sheet. If this throws and nothing catches it, that row LOOKS saved forever (right there in the
// register, editable, exportable) while the Sheet itself never received it — with zero indication
// anything went wrong. Confirmed directly as a real, reproducible failure mode: a Customer Dispatch
// row visible in the app, permanently absent from the actual Sheet, no error shown anywhere. The
// caller (scheduleSave, below) is what actually surfaces a failure to the person and offers a retry.
async function saveRegister(key, rows) {
  await window.storage.set(key, JSON.stringify(rows), false);
}
const TRAINING_KEY = 'fims_training_examples';
const MAX_EXAMPLES_STORED = 15;
const MAX_EXAMPLES_IN_PROMPT = 6;
// Rate-limit handling: how long to wait before automatically retrying a page that got rate-limited,
// growing each time in case the window hasn't reset yet. After exhausting these, we stop and let the
// person resume manually via "Retry remaining" — that way we never spin forever silently.
const RATE_LIMIT_BACKOFFS_MS = [20000, 40000, 60000];
// A 502/503/504 here comes from Render's own proxy in front of OUR backend, never from Anthropic —
// it means the backend itself was momentarily unreachable (mid-restart/redeploy, or waking back up
// from an idle sleep on plans that do that), not a problem with the image or the request. That kind
// of gap is usually much shorter than a rate-limit window, hence its own, snappier schedule.
const SERVER_ERROR_BACKOFFS_MS = [5000, 10000, 20000];
// Pacing gap between consecutive requests in a batch. Our backend uses a dedicated, spend-capped
// Anthropic API key (1,000 requests/minute standard limit) instead of Claude.ai's shared free quota,
// so this just needs to avoid firing a literal burst in the same instant — no long throttling needed.
const BATCH_REQUEST_GAP_MS = 400;
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  if (!signal) return;
  if (signal.aborted) { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); return; }
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
});
const isCancelled = (e) => e && e.name === 'AbortError';
// Training examples are stored as one JS object (keyed by document type), not an array of flat rows
// like every other register — so they don't fit the generic array-shaped window.storage shim above.
// Instead this talks to the same /api/sheets/:tab backend endpoint directly, wrapping the whole
// object as a single row with one 'blob' column. It'll show up in the Sheet as one JSON cell rather
// than readable columns, which is fine — these are internal correction examples, not data anyone
// needs to read or edit directly in the spreadsheet.
async function loadTraining() {
  try {
    const res = await fetch(`/api/sheets/${TRAINING_KEY}`, { credentials: 'include' });
    if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return {}; }
    if (!res.ok) return {};
    const data = await res.json();
    const row = Array.isArray(data.rows) && data.rows[0];
    if (row && row.blob) return JSON.parse(row.blob);
    return {};
  } catch (e) { return {}; }
}
async function saveTraining(obj) {
  try {
    await fetch(`/api/sheets/${TRAINING_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ rows: [{ blob: JSON.stringify(obj) }] }),
    });
  } catch (e) { /* noop */ }
}
// ex.after === null means the row was deleted entirely during review, not edited — a person decided
// it should never have been extracted in the first place (e.g. a blank pre-ruled line with no real
// data, a duplicate, a total row). That's a distinct kind of lesson from a field-level misread, so it
// gets its own sentence rather than being described as a "correction" to a value.
function buildPromptWithTraining(basePrompt, examples) {
  if (!examples || !examples.length) return basePrompt;
  const recent = examples.slice(-MAX_EXAMPLES_IN_PROMPT);
  const examplesText = recent.map((ex, i) => {
    if (ex.after === null) {
      return `Example ${i + 1}:\nExtracted (WRONG — a person deleted this row entirely because it should never have been output at all): ${JSON.stringify(ex.before)}\nDo not produce a row like this — recognize the same underlying situation (e.g. a blank line, a duplicate, a total row) and skip it.`;
    }
    return `Example ${i + 1}:\nExtracted (this had a mistake): ${JSON.stringify(ex.before)}\nHuman-corrected (this is right): ${JSON.stringify(ex.after)}`;
  }).join('\n\n');
  return `${basePrompt}
LEARNED CORRECTIONS — a person has corrected real extraction mistakes on this exact document type before. Each item below shows a row as it was first extracted (with a mistake) and how a human corrected it, OR a row a human deleted entirely because it shouldn't have been extracted at all. Study the pattern behind each one — what kind of value was misread, which field it belongs in, when a "row" isn't really a row — and apply that same fix logic to this new document. Do not copy exact values into unrelated rows; only apply the underlying pattern.
${examplesText}`;
}
// Every date the app touches should end up in the Sheet's own dot-separated D.M.YY convention
// (e.g. "16.7.26") — extraction sources disagree though: Production Register OCR tends to read as
// "02/01/2026" (slash), Customer Dispatch Bill extraction reads as "16-Jul-26" (dash + month
// abbreviation), and manually-typed rows are already dot-formatted. Fixing this only at push time
// let three different formats sit mixed together in a live sheet (confirmed directly in Bindal's
// N200 tab) and let same-day duplicate rows slip past the "already in the sheet" check, since a
// duplicate check that compares raw strings never sees "18.07.26" and "18-Jul-26" as the same date.
// This normalizer now runs immediately when a row is shaped from a fresh extraction — see each
// DOCUMENT_TYPES `shape()` below — so a mismatched format is never even created in the first place.
// It's also still called again right before a push (see buildCustomerSheetPayload) as a safety net
// for anything that entered the ledger some other way (a manually typed/edited row, for instance).
// Anything unrecognized is left exactly as-is rather than guessed at, so a genuinely new format
// shows up untouched (and visibly odd) instead of silently mangled.
const MONTH_ABBR_TO_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function normalizeDateToDots(raw) {
  const s = String(raw || '').trim();
  if (!s) return s;
  // Dot-separated ("5.1.24", "13.08.24", "23.07.2026") — normalize even when it already matches this
  // pattern, since a leading-zero month/day ("08" not "8") or a 4-digit year ("2026" not "26") would
  // otherwise pass through completely untouched and sit inconsistently next to rows that came out the
  // "clean" way — this is exactly what let "23.07.2026" and "12.4.26" end up side by side in the same
  // register. Number(...) strips the leading zero; the year is always truncated to its last 2 digits.
  let m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (m) {
    const yy = m[3].length > 2 ? m[3].slice(-2) : m[3];
    return `${Number(m[1])}.${Number(m[2])}.${yy}`;
  }
  // Slash-separated DD/MM/YYYY or D/M/YY (what the Production Register's OCR tends to produce).
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const yy = m[3].length > 2 ? m[3].slice(-2) : m[3];
    return `${Number(m[1])}.${Number(m[2])}.${yy}`;
  }
  // Dash + month-abbreviation ("16-Jul-26", what Customer Dispatch Bill extraction produces).
  m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const monthNum = MONTH_ABBR_TO_NUM[m[2].toLowerCase()];
    if (monthNum) {
      const yy = m[3].length > 2 ? m[3].slice(-2) : m[3];
      return `${Number(m[1])}.${monthNum}.${yy}`;
    }
  }
  // Slash + month-abbreviation ("24/Jul/2026") — confirmed directly: this exact format let the same
  // physical reel get entered into Raw Material In twice, once as "24.7.26" and once as "24/Jul/2026",
  // since a format this normalizer didn't recognize passed through untouched and never matched the
  // dot-formatted version by rowDedupKey's exact-string comparison.
  m = s.match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{2,4})$/);
  if (m) {
    const monthNum = MONTH_ABBR_TO_NUM[m[2].toLowerCase()];
    if (monthNum) {
      const yy = m[3].length > 2 ? m[3].slice(-2) : m[3];
      return `${Number(m[1])}.${monthNum}.${yy}`;
    }
  }
  // Unrecognized format — don't guess, leave untouched.
  return s;
}
// Collapses a numeric-looking string down to its plain numeric form — "59.50" -> "59.5", "140.0" ->
// "140" — so the SAME real size/GSM written with a different number of trailing zero decimals is
// stored as the exact same string everywhere, not just compared loosely downstream. Applied at
// extraction shape() time (mill_slip, consumption_sheet) so the inconsistency is never created in the
// first place — matching normalizeDateToDots's approach. Non-numeric input (blank, illegible) passes
// through unchanged rather than being coerced to "0".
function normalizeNumericStr(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return s;
  const n = parseFloat(s);
  if (Number.isNaN(n)) return s;
  return String(n);
}
// Pulls the spreadsheet ID out of a pasted Google Sheets URL (the long id/d/<THIS>/edit segment), or
// accepts the bare ID itself if that's what was pasted instead of a full URL.
function parseSheetIdFromUrl(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s;
  return '';
}
// Real chronological ordering for D.M.YY / D.M.YYYY dot-formatted dates. A plain string compare
// (what the ledger sort used before) sorts "11.8.26" before "3.8.26" because '1' < '3' character by
// character, even though August 3rd is chronologically first — confirmed live in the Customer Sheets
// review screen (Hit & Run 30g showed 1.08.26, 11.8.26, 3.8.26, 5.8.26 in that literal order). Opening/
// closing balances are a running total down the ledger, so a misordered row corrupts every balance
// after it. Parses into a zero-padded YYYY-MM-DD sort key instead; anything that isn't a clean D.M.YY
// date sorts to the end rather than crashing or silently miscomparing.
function dateSortKey(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (!m) return `9999-99-99::${s}`;
  const day = m[1].padStart(2, '0');
  const month = m[2].padStart(2, '0');
  const year = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${year}-${month}-${day}`;
}
const REAL_DATE_RE = /^\d{1,2}\.\d{1,2}\.\d{2,4}$/;
// Rows genuinely representing the SAME real-world line, extracted twice (the same page uploaded twice,
// or included in two overlapping photos), should never both land in a register — see addRows, which
// uses this to skip a newly-extracted row that already exactly matches one already there. Deliberately
// EXACT, not fuzzy: a looser match (say, just date+description) risks silently dropping a genuinely
// different row that happens to share those two fields, which is a far worse failure than occasionally
// missing a duplicate whose OCR reading varied slightly between two extractions of the same page.
//
// Matched by an EXPLICIT, fixed field list per register — never by "whatever keys happen to be on this
// particular object" (Object.keys(row)). That used to be the whole key: filter out a few known
// lifecycle fields (id, stockConfirmed, confirmedCustomer, flagged, flagReason) and hash the rest. It
// silently broke the moment TWO DIFFERENT CODE PATHS produce rows with different shapes for the exact
// same real entry — confirmed directly as a real duplicate: an extraction-shaped production row (always
// carries shade/size/gsm/weight, even blank, for Style B) and a row pulled in via Sync from Sheet
// (carries pushedToSheet/pulledFromSheet instead, never shade/size/gsm/weight) hashed to two completely
// different keys for what was the same physical entry, so the "already here" check never found a match,
// ever, for that row — regardless of how many times it got re-extracted. An explicit field list is
// immune to this: it only ever looks at the fields that actually define a row's real-world identity for
// that register, so an extra or missing bookkeeping field from any current or future code path can never
// affect the result.
const DEDUP_FIELDS = {
  rawMaterialIn: ['date', 'mill', 'reel_no', 'size', 'unit', 'gsm', 'bf', 'shade', 'weight_kg'],
  consumption: ['sl_no', 'date', 'shade', 'size', 'gsm', 'weight_consumed', 'leftover_weight'],
  // party and customerHint were dropped from this list on purpose, per explicit instruction: the real-
  // world identity of a Production Register row is its date, item, and quantity — a page-header party
  // name is noise for this purpose (it can be misread once and correctly re-read every time after,
  // which used to mean two readings of the exact same physical row would never stop disagreeing — see
  // "N 100 Jumbo Container"/"N 100 Jumbo Lid" 16.10.26, misread as party "रिटलाई" once, correctly
  // "सिलाई" every time since, flagged as a mismatch on every single re-extraction forever, for a field
  // that was never what made the row the row it is).
  production: ['date', 'description', 'pieces'],
  customerDispatch: ['date', 'invoice_no', 'party', 'buyer_order_no', 'description', 'quantity', 'rate', 'amount'],
  daburPO: ['po_number', 'date', 'material_desc', 'hsn', 'quantity', 'rate', 'delivery_date'],
  daburDispatch: ['date', 'invoice_no', 'party', 'buyer_order_no', 'description', 'quantity', 'rate', 'amount'],
  daburSpecs: [
    'item_code', 'item_name', 'no_of_ply', 'box_length_mm', 'box_width_mm', 'box_height_mm', 'paper_comb',
    'box_length_inch', 'box_width_inch', 'box_height_inch', 'sheet_size_inch', 'no_of_partitions',
    'paper_comb_partitions', 'partition_longer_piece', 'partition_shorter_piece', 'partition_longer_piece_inch',
    'partition_shorter_piece_inch', 'partition_longer_qty', 'partition_shorter_qty', 'no_of_plate',
    'paper_comb_plate', 'plate_size_mm', 'plate_size_inch',
  ],
};
function rowDedupKey(fields, row) {
  return fields
    .map(k => `${k}=${typeof row[k] === 'number' ? row[k] : String(row[k] ?? '').trim().toLowerCase()}`)
    .join('|');
}
// Safety net for ditto marks (a tick, quote mark, "11", "//", "do", a dash, etc. — handwritten
// shorthand for "same date as the row above"). The extraction prompt already asks Claude to resolve
// these itself, but that's a probabilistic instruction — this is a deterministic backstop that runs
// on every extraction regardless of whether the model actually followed it. Any row whose date, after
// normalizeDateToDots, still isn't a real-looking D.M.YY date (i.e. the ditto symbol came through
// literally, or the field was left blank) gets filled in from the nearest row ABOVE it that does have
// a real date — exactly what a ditto mark means on the page. The very first row can't borrow from
// anything above it, so an unresolved ditto there is left as-is (visibly wrong, not silently guessed).
function fillDittoDates(rows) {
  let lastDate = '';
  rows.forEach(r => {
    if (REAL_DATE_RE.test((r.date || '').trim())) { lastDate = r.date; }
    else if (lastDate) { r.date = lastDate; }
  });
  return rows;
}
/* ============================== document type configs ============================== */
const DOCUMENT_TYPES = [
  {
    key: 'mill_slip',
    label: 'Mill Packing Slip (raw material inward)',
    hint: 'Printed packing slip from a paper mill listing cardboard reels — e.g. Ashoka Pulp & Paper, Hanumant Paper Mills, Sardhana Papers, Shree Sidhbali.',
    register: 'rawMaterialIn',
    systemPrompt: `You read printed packing slips from paper mills that supply cardboard reels to a corrugated box factory. Extract every reel line item on the slip — there may be 2 to 80+ reels, do not stop early, and do not include "Total"/"Grand Total" summary rows. Return ONLY one JSON object in this exact shape, with the mill name and date given ONCE at the top level, not repeated per item:
{"mill":"mill or company name","date":"slip date, DD/MM/YYYY","items":[{"reel_no":"reel number as string","size":"size only, e.g. 55 or 59.5","unit":"the size's unit of measure as printed, e.g. Inch or CM — leave empty string only if truly not shown anywhere on the slip","gsm":"GSM only, e.g. 140","bf":"BF only, e.g. 18","shade":"shade code if present, e.g. NS or GY, else empty string","weight_kg":number}]}
IMPORTANT — column format varies between mills, read carefully:
- Some slips have separate BF / GSM / SIZE / Unit columns already split out — just copy each value into its matching field. If there's a single "Unit" column applying to all rows, use that same value for every item.
- Other slips (e.g. Ashoka Pulp & Paper) print a single combined column, sometimes mislabeled "SIZE * GSM", where each value is actually three numbers joined by "*" in the order Size*GSM*BF — for example "34*180*18" means size=34, gsm=180, bf=18, and "59.5*140*18" means size=59.5, gsm=140, bf=18. Do NOT put the whole compound string into the "size" field — split it into its three separate size/gsm/bf values. Do not assume which number is which; the pattern is always Size, then GSM, then BF, in that left-to-right order.
- SHADE: some slips have their own dedicated "Shade" column (e.g. values like GY, NS) — use that value directly. Other slips have no separate shade column, but the GSM value has a letter code stuck to the end of it, e.g. "120NS" — in that case the number is the GSM (120) and the letters are the shade (NS); split them into "gsm":"120" and "shade":"NS". A third pattern: some slips group reels under bold section headings instead of a shade column — sometimes the heading directly names a shade code as one of its parts (e.g. "Kraft Paper - 25 - GY" means every row under it is shade GY, and the "25" there is the BF, not a separate thing to worry about if BF already has its own column), and sometimes the heading only names a paper type/colour with no explicit code (e.g. "BR Golden Yellow" or "Golden Yellow" means shade GY, "Kraft Paper" alone with no code means shade NS/Natural Shade). Either way, apply the heading's shade to every row listed under it until the next heading appears. Only do this when you are confident in the mapping — if a heading is unfamiliar or ambiguous, leave "shade" as an empty string rather than guessing. If there is genuinely no shade information anywhere for a row (no column, no code, no heading), also leave "shade" as an empty string.
FINAL COUNT CHECK — MANDATORY BEFORE YOU FINALIZE: count the actual number of reel line items printed on this slip (excluding "Total"/"Grand Total" rows). Your "items" array must contain EXACTLY that many entries, no more and no fewer. If your count is off, a reel was skipped somewhere in the middle — go find it and insert it in the right place; do NOT compensate by inventing an extra item or duplicating one you already have. Every item must correspond to one real, physically-printed reel line you can point to on the slip.`,
    shape: (raw) => {
      if (!raw || !Array.isArray(raw.items)) return [];
      // consumed starts empty on purpose — it's a placeholder for a future feature that matches this
      // reel/slip against consumption reports and records the date it actually got used up; nothing
      // populates it yet, so every fresh row just carries the field so it exists to edit/fill by hand.
      const date = normalizeDateToDots(raw.date || '');
      // A reel entered with no date is exactly how an untraceable row (unclear which day it actually
      // arrived, unmatchable against "what came in this week") ends up sitting in the register —
      // flagged here (pre-confirm review only; the confirmed register itself suppresses flags, see
      // RAW_MATERIAL_SIZE_COLUMNS's EditableTable) instead of silently letting a blank date through.
      const dateFlag = date ? null : 'No date found anywhere on this slip — check the original document and fill in the date before confirming.';
      return raw.items.map(it => ({
        id: genId(), date, mill: raw.mill || '', reel_no: it.reel_no || '', size: normalizeNumericStr(it.size), unit: it.unit || '', gsm: normalizeNumericStr(it.gsm), bf: normalizeNumericStr(it.bf), shade: it.shade || '', weight_kg: num(it.weight_kg), consumed: '',
        flagged: !!dateFlag, flagReason: dateFlag || '',
      }));
    },
  },
  {
    key: 'consumption_sheet',
    label: 'Daily Consumption Report (raw material)',
    hint: 'The handwritten daily sheet workers use to record raw material consumed — columns are usually Shade, GSM, Size, Weight, and Balance Left.',
    register: 'consumption',
    systemPrompt: `You read a handwritten daily raw-material consumption report from a corrugated box factory. The sheet has Hindi column headers. Most rows share one date written once at the top. Photos of this exact form sometimes arrive rotated 90° or 180° from upright (confirmed directly: scans from one phone scanning app come in sideways every time, while others are upright) — reading a sideways table is much more error-prone than reading an upright one, so orientation must be settled FIRST, before any row data is read. Return ONLY one JSON object:
{"orientation":"REQUIRED, and decide this before reading anything else: find the printed header row (DATE / SL.NO. / S/K / ग्रा / साइज़ / वजन / टुकड़ा) and judge how the image itself is turned relative to upright — \\"upright\\" if those headers already read normally left-to-right along the top; \\"rotate_cw\\" if you would need to spin the IMAGE (not your head) 90° clockwise for the headers to read normally; \\"rotate_ccw\\" if spinning it 90° counter-clockwise would; \\"upside_down\\" if it's 180° off. If orientation is anything other than \\"upright\\": set \\"items\\" to an empty array and stop — do NOT attempt to read any row data from a sideways image, since that's exactly the condition that causes rows to get skipped or misread; a corrected, upright copy of this same page will be sent to you right after, and you'll read it then. Only read row data below when orientation is \\"upright\\".","date":"as written at the top, DD/MM/YYYY","items":[{"sl_no":"this row's own SL.NO./serial number exactly as printed in that column, as a string — see rules below","shade":"shade code — see rules below","gsm":"the ग्रा / GMS column value","size":"the साइज़ / Size column value","weight_consumed":"the वजन / Weight column value, as a number — this is the reel's own TOTAL weight (matches what was recorded when it came in), not an amount used up — see rules below","leftover_weight":"the टुकड़ा / Tukda column value, as a number, ONLY if that row actually has one written — omit entirely if the row has nothing there, do not default it to 0","leftover_sl_no":"REQUIRED whenever leftover_weight is present, else omit entirely — see the LEFTOVER ROW CHECK rule below","date_override":"only include this if a specific row has a different date than the header, else omit","flag":"only if you couldn't reliably read this row's weight — e.g. a column looks cut off/missing, or there's a crossed-out number and you're unsure which replacement is correct — a short reason why, else omit"}]}
IMPORTANT:
- SKIP TRULY BLANK LINES. This sheet is pre-ruled with a fixed number of numbered SL.NO. slots/columns, and it is completely normal for a real day's report to only fill in the first several and leave the rest of the printed grid blank. A line that has ONLY a pre-printed SL.NO. with no shade, no GSM, no size, and no weight actually written on it is not a row of data — do not output an item for it. Only extract a line that has genuine handwritten content in it.
- SL.NO IS YOUR ROW-ALIGNMENT ANCHOR. This sheet's rows are frequently laid out as narrow vertical strips (SL.NO increasing left-to-right or in whatever direction the page actually runs, sometimes numbered right-to-left, e.g. strip "20" on the far left and strip "1" on the far right) with every strip looking nearly identical (same date, same shade, similar GSM) — the kind of layout where it's extremely easy for a value to silently slide into the wrong row, or for an entire strip to get skipped without you noticing. To prevent that: for EACH row, first locate its SL.NO in the image, then read every other field (shade, GSM, size, weight, leftover) from that exact same physical strip/line — never from a neighboring one — before moving to the next SL.NO.
- FINAL COUNT CHECK — MANDATORY BEFORE YOU FINALIZE: count the actual number of physical strips/lines visible in the image that have genuine handwritten content (not the pre-printed grid — the ones you're actually meant to extract per the "skip truly blank lines" rule above). Your "items" array must contain EXACTLY that many entries, no more and no fewer. The sl_no values you produced should appear once each, in the same order they run on the page, with no duplicates and no unexplained gaps. If your count is off, that means a real row got skipped somewhere in the middle — go find it and insert it in the right place; do NOT compensate by inventing an extra row at the end, and do NOT pad the count by duplicating a row you already extracted. Every single item in your output must correspond to one real, physically-located strip you can point to in the image — never a row assembled by guessing at a plausible-looking combination of values.
- WEIGHT vs. LEFTOVER — these are two DIFFERENT numbers with two different meanings, never the same value: "weight_consumed" (वजन) is the reel's own original total weight, exactly as it was recorded when that reel first arrived — it identifies WHICH reel this row is about, it is not how much was used today. "leftover_weight" (टुकड़ा) is how much of that reel is left over/remaining after this — genuinely optional, only present when the row actually has a value written in that column (a reel that got fully used up has nothing written there).
- LEFTOVER/TUKDA IS THE COLUMN MOST LIKELY TO DRIFT BETWEEN ROWS — it's usually blank for most rows and only has a handwritten value here and there, which makes it easy to accidentally attach the one value you DO see to the wrong nearby row (the one just above or just below it) instead of leaving the blank ones blank. Before including a leftover_weight for a row, re-confirm it is physically written on THAT row's own strip/line, at THAT row's SL.NO, not just "somewhere near it" or "the closest number below it." If you are not fully certain which row a leftover figure belongs to, omit leftover_weight for that row entirely rather than guessing — an omitted value is far less harmful than one attached to the wrong reel, which would misidentify which physical reel gets marked as used up.
- LEFTOVER ROW CHECK — MANDATORY SECOND READ, whenever you include a leftover_weight: after you've filled in the row's sl_no and leftover_weight, go back and independently re-locate that SAME leftover figure on the page a second time, as if you had not already decided which row it belongs to — trace your eye along its physical strip/line all the way over to that strip's own SL.NO., ignoring what you already wrote down. Put THAT freshly re-read SL.NO. into "leftover_sl_no". This is a genuine independent re-check, not a copy of "sl_no" — if your first read had already slid the value onto the wrong strip, blindly repeating "sl_no" here would hide the mistake instead of catching it. It is fine, and expected sometimes, for leftover_sl_no to disagree with sl_no — when that happens it means the figure is actually harder to place confidently than it first looked, which is exactly what this second read is for.
- The column that looks like it's labeled "S/K" is actually the SHADE column, not a party name or code. Decode its handwritten values: "S.K" or "SK" means shade NS (Sada Kraft / natural shade). "G.Y" or "GY" means shade GY (Golden Yellow). If you see a different value you don't recognize, copy it as written rather than forcing it into NS or GY.
- There is no BF field on this document — do not invent one. What might look like a stray extra column is the Size column.
- CROSSED-OUT / CORRECTED VALUES: this is a real working register — a number is sometimes struck through with the corrected number written right next to it in that same row. Use only the number that is NOT crossed out; ignore the struck-through one entirely. This stays within one row — never borrow a number from the row above or below because a cell looks messy.
- MISSING/CUT-OFF COLUMNS: if a column genuinely isn't visible for a row (cropped off the scan, torn page, etc.), do not invent a value by reading unrelated nearby text. Leave that field empty/0 and set "flag" to a short reason instead.
- Interpret unclear handwriting as best you can; if a value is genuinely illegible leave it as an empty string rather than guessing wildly. If the SL.NO itself is illegible, still extract the row's other fields as best you can and set "flag" to say the serial number wasn't legible — do not drop the row.`,
    shape: (raw) => {
      if (!raw || !Array.isArray(raw.items)) return [];
      const rows = raw.items.map(it => ({
        id: genId(), sl_no: it.sl_no != null ? String(it.sl_no) : '', date: normalizeDateToDots(it.date_override || raw.date || ''), shade: it.shade || '', size: normalizeNumericStr(it.size), gsm: normalizeNumericStr(it.gsm),
        weight_consumed: num(it.weight_consumed),
        leftover_weight: it.leftover_weight === '' || it.leftover_weight == null ? '' : num(it.leftover_weight),
        // Only used below (LEFTOVER ROW CHECK), then stripped before the rows are returned — it's a
        // verification artifact, not a real column this register keeps.
        leftover_sl_no: it.leftover_sl_no != null ? String(it.leftover_sl_no) : '',
        flagged: !!(it.flag && String(it.flag).trim()), flagReason: (it.flag || '').trim(),
      }));
      const filled = fillDittoDates(rows);
      // A row with no date — the header date never resolved AND no ditto mark tied it to a row above
      // that did — is exactly how an untraceable, unmatchable entry gets into the register (which day
      // was this actually consumed on?). Flagged here rather than silently let through with a blank
      // date; doesn't overwrite an existing flag reason, just adds this one where there isn't one yet.
      filled.forEach(r => { if (!r.date) { r.flagged = true; r.flagReason = r.flagReason || 'No date found for this row — check the original report and fill in the date before confirming.'; } });
      // A leftover can never be >= the reel's own total weight — that's not a possible physical
      // state, it's the signature of a leftover value that drifted onto the wrong row (the prompt
      // warns against this, but has no code-level backstop until now). Flag instead of silently
      // accepting it, so it gets a human look before it misidentifies which reel got used up.
      filled.forEach(r => {
        if (r.leftover_weight !== '' && Number(r.leftover_weight) >= Number(r.weight_consumed)) {
          r.flagged = true;
          r.flagReason = r.flagReason || `Leftover (${r.leftover_weight}) is not less than the reel weight (${r.weight_consumed}) — likely landed on the wrong row. Check the original sheet.`;
        }
      });
      // LEFTOVER ROW CHECK: the model re-reads which SL.NO a leftover figure actually sits on,
      // independently of the row it initially attached it to (see the prompt rule of the same name).
      // When the two disagree, the model's own two reads couldn't agree on which row this belongs to
      // — flagged for a human look rather than silently trusting whichever read happened to land in
      // the row object.
      filled.forEach(r => {
        if (r.leftover_weight !== '' && r.leftover_sl_no && r.leftover_sl_no.trim() !== (r.sl_no || '').trim()) {
          r.flagged = true;
          r.flagReason = r.flagReason || `Leftover (${r.leftover_weight}) was re-read as belonging to SL.NO ${r.leftover_sl_no}, but this row is SL.NO ${r.sl_no} — check which row it actually belongs to on the original sheet.`;
        }
      });
      // Code-level backstop for a real, repeated failure confirmed directly (2026-11-18): the prompt's
      // own "count every strip" self-check above is not reliable by itself — on a page where SL.NO 1
      // through 20 ALL genuinely had handwritten data, four separate extraction runs each silently
      // dropped several strips from the MIDDLE of that run (e.g. only 6 or 7 of the 20 real rows came
      // back), with nothing visibly wrong about the result. A gap in the extracted SL.NO sequence is a
      // reliable sign of exactly that: on this sheet a genuinely unused part of the pre-printed grid is
      // always TRAILING (every sample seen has one single filled block from SL.NO 1 up to some point,
      // then blank the rest of the way to 20) — never sandwiched between two rows that do have data. So
      // an INTERIOR gap (missing SL.NOs with extracted rows on both sides) almost always means a row got
      // skipped, not that it was genuinely blank. This can't recover the missing row — only a person
      // checking the original sheet can — so it flags the row right after the gap instead of silently
      // trusting an incomplete page. This sheet also prints "0" in place of "4" (confirmed on every
      // sample seen), so a "0" fills that slot rather than counting as a gap on its own.
      const slNoNum = (slNo) => { const n = parseInt(String(slNo || '').trim(), 10); return Number.isNaN(n) ? null : (n === 0 ? 4 : n); };
      const presentNums = new Set(filled.map(r => slNoNum(r.sl_no)).filter(n => n !== null));
      if (presentNums.size) {
        const lo = Math.min(...presentNums);
        filled.forEach(r => {
          const n = slNoNum(r.sl_no);
          if (n === null || n <= lo || r.flagged) return;
          const missing = [];
          for (let m = n - 1; m > lo - 1 && !presentNums.has(m); m--) missing.unshift(m);
          if (!missing.length) return;
          const names = missing.map(m => m === 4 ? '0 (printed in place of 4)' : String(m));
          r.flagged = true;
          // DROPPED_ROW_FLAG_MARKER (near maybeRetryForDroppedRows) must stay inside this exact string —
          // that's how a fresh extraction attempt gets triggered for this specific flag reason (an
          // interior gap, a real failure mode a repeat call can self-heal) and not for any other reason
          // a row might be flagged (a scribble, a leftover/weight mismatch — those need a person, not a
          // retry).
          r.flagReason = `SL.NO ${names.join(', ')} ${names.length > 1 ? 'seem' : 'seems'} to be missing — this page has real data both before and after, which usually means a row was skipped during extraction. Check the original sheet and add it by hand if it has real data.`;
        });
      }
      return filled.map(({ leftover_sl_no, ...row }) => row);
    },
  },
  {
    key: 'production_sheet',
    label: 'Production Register (finished goods input)',
    hint: 'The handwritten daily production register — covers both page styles: the shade/size/GSM/weight/tukda style, and the product-description + quantity style. Extracted into one unified register.',
    register: 'production',
    systemPrompt: `You read a handwritten factory production register from a corrugated box factory. There are TWO different page styles used in this register — figure out which one you're looking at and extract accordingly:
STYLE A — shade/size/GSM style: columns are typically SL.NO. (ignore it), a column commonly headed "S/K" (this records paper SHADE, not a party name — decode 'S.K'/'S/K' as shade NS, 'G.Y' as shade GY, normalize to the 2-letter code, leave blank if unfamiliar rather than guessing), then GMS (GSM), Size (no separate BF column exists here), Weight (kg), and Tukda (count of pieces produced for that row). Most rows share one date at the top of the page. This sheet is pre-ruled with a fixed number of numbered SL.NO. slots, and it's completely normal for a real day to only fill in the first several and leave the rest blank — a line that has ONLY a pre-printed SL.NO. with no shade/GSM/size/weight actually written on it is not a row of data; do not output an item for it.
STYLE B — product ledger style: each line has a DATE and a product DESCRIPTION, plus one or two quantity columns.
- Extract the FULL item name exactly as it appears in the factory's own product catalog below — including the weight and pack count (e.g. "Butter Bake 65g x60", "T50 64g x60"). Do NOT shorten it to just the brand/family word (do not output just "T50" or "Butter Bake" alone) — the weight and pack count are part of the item name, not separate data.
- Known handwriting misreads to correct, using the reference catalog below: the letter "g" (grams) is very often misread as the digit "9" — a pattern like "120g x60" is almost always grams, essentially never "1209 x60"; "&" is often misread as "8" or "5"; "Run" is often misread as "Rum". When a line clearly matches one of the catalog items below (allowing for this kind of misread), use the catalog's exact spelling. If it doesn't resemble anything in the catalog, transcribe your best reading rather than forcing a match.
- Reference catalog of known exact item names (case as shown), grouped by customer for your own matching confidence only — still extract just the item name into "description", not the customer name:
{{PRODUCT_CATALOG}}
  (This list isn't exhaustive — other legitimate products exist too. Only use it to correct obvious misreads of these specific items, never to force an unrelated line into matching one of them.)
- A line is a real row the moment it has a date (or ditto) and a product name with a quantity next to it — regardless of what script or language the product name is written in. This register is not limited to the English/abbreviated item names shown in the catalog above; a row can just as validly be written in Hindi/Devanagari or any other script (e.g. a product name like "च्यवनप्राश 800gm"), and must be extracted exactly like any other row — transcribe it as written, do not force it into a catalog item it doesn't resemble, and never drop a row just because it's unfamiliar or doesn't look like the other entries on the page.
- Word abbreviations this factory uses that a person has taught the app — expand these to their full form wherever they appear inside "description" (e.g. write "IT 500 Jumbo Container", not "IT 500 J Cont"), so the same item is always written the same way no matter which shorthand a given page happened to use:
{{ABBREVIATIONS}}
- RECENT ENTRIES ALREADY RECORDED (Style B, cross-check reference ONLY — NOT a list of rows to skip; every row on this page still needs its own item in your output, see the mandatory count check near the end): the same physical page sometimes gets re-uploaded once new rows are added below earlier ones, so a row you're reading here might be the SAME real entry as one already recorded from a previous upload. If a row's date and item look like they match one already in this list, but your reading of its quantity DISAGREES with the number already recorded there, take a second, careful look at that specific digit before finalizing — a handwritten "1" read as "4", or "2" as "9", is exactly the kind of mistake this is meant to catch. If you're still not confident which number is right after that careful re-check, set "flag" for that row to something like "reading disagrees with an existing recorded entry for what looks like the same item — verify." Never silently copy the reference list's number just because it's sitting there — only use it as a prompt to look more carefully at what's actually written on the page, and never skip or omit a row just because it resembles one already in this list:
{{RECENT_ENTRIES}}
- IMPORTANT: a customer name is sometimes written in brackets right next to the item name, either before or after it — e.g. "(Diamond) Cream Burst 30g x140" or "Cream Burst 30g x140 (Diamond)". Pull that bracketed name OUT into its own "customer_hint" field and do NOT leave it inside "description" — "description" should be just the clean item name with no bracket in it. "customer_hint" is ONLY for an actual customer/party name — never put a bracketed word that describes the ITEM itself there (e.g. "(रद्दी)"/scrap, "(new)", "(old)", "(second quality)"). A bracketed word like that is not a customer name at all; leave customer_hint empty for that row and keep the bracketed word as part of "description" instead, exactly as written.
- Dates are VERY often written once then repeated below with a ditto mark for every following row that shares that same date — this could be a tick, a quote mark ("), the digits 11, two short slashes (//), the word "do", a dash, or any other short repeat-symbol instead of an actual date. Whenever a row's date cell is anything other than a clearly legible date, treat it as a ditto mark and resolve it to the SAME date as the row directly above it — copy that exact date into "date_override" for the row. Never leave a row's date blank or output the ditto symbol itself just because it wasn't written out in full.
- Some pages have a single "Quantity" column — put that value into "pieces". Other pages have TWO numeric columns side by side for the same row (regardless of what they're headed with, e.g. small letters like S/D, two batch tallies, etc.) — both of these are PRODUCTION quantities, never a dispatch quantity. If a row has a number in only one of the two columns, put that number in "pieces". If a row genuinely has a number in BOTH columns, add them together into "pieces" — do not put the second column's number into "dispatch". The "dispatch" field on this register is rare — only use it if the page has an explicit, separately-written note that some of that day's production was sent out immediately (e.g. an actual word like "dispatch"/"bheja" next to a number), never just because a second quantity column exists.
- CROSSED-OUT / CORRECTED VALUES: this is a real working register, so a number is sometimes struck through (a line drawn through it, or scribbled over) with the CORRECTED number written right next to it (before, after, above, or below the crossed-out one, still within that same row). When you see this, use ONLY the number that is NOT crossed out as the real value — completely ignore the struck-through one. This correction always stays within its own row — never borrow a number from the row above or below just because a cell looks messy or hard to read; re-examine that exact row instead of guessing from a neighboring row.
- MISSING/CUT-OFF COLUMNS: if the quantity column (or any column Style A/B normally has) genuinely is not visible for a row — cropped off the edge of the scan, torn page, or the column simply doesn't exist on this particular page — do NOT invent a number by reading some other nearby text instead (e.g. do not use a pack-size number like "120" from "32g x120", and do not use the word "Pkt"/"Pakt"/"Packet" or any part of it as if it were a quantity). Leave "pieces" as 0 for that row and set "flag" to a short reason like "quantity column not visible in this scan" instead. If this affects the WHOLE page (e.g. the entire quantity column got cropped out of the photo), still extract every row's date/description as normal, just flag each one the same way rather than skipping the page.
- NEVER LET THE ITEM NAME'S OWN NUMBERS LEAK INTO THE QUANTITY: many item names contain a number that's part of the product code itself, not a quantity — "IT 500", "N 200", "T 50" are product codes, the "500"/"200"/"50" there is not a piece count. The quantity always comes from its own separate column, physically apart from the description. If the quantity column is faint or hard to read, re-examine ONLY that column's own digits — never construct a quantity by combining or confusing it with a digit that's actually part of the item name right next to it (e.g. reading "IT 500" plus a faint "1480" in the quantity column as "17500" is exactly the mistake to avoid — the item code and the quantity are two separate numbers written in two separate places, never merge them). If you are not genuinely confident in the quantity digits after that re-check, set "flag" rather than output a number assembled from the wrong place.
For EITHER style: do not include page-total or running-total rows (a lone number with no row content, usually at the bottom of a page or column). Extract every real row on the page, in order, exactly once — do not skip rows and do not repeat any row, even if faint printing or ruling lines make it look duplicated. If an actual customer/party name is written somewhere on the page itself (separate from the shade column — e.g. as a page header/title, applying to the WHOLE page, not a per-row bracket), include it as "party" for every item on that page; otherwise omit "party" entirely — never leave it blank for only SOME rows on a page that has a header name and populated for others; a page-header party applies to every single row on that page, with no exceptions.
- THE SAME ITEM NAME CAN GENUINELY APPEAR MORE THAN ONCE ON ONE PAGE — confirmed directly as a real miss: a page with "च्यवनप्राश 900gm" written on two separate, non-adjacent dated rows (different quantities each time, with a different item's row physically in between them) had only the FIRST of the two extracted — the second was silently dropped, almost certainly because its description text already appeared once earlier in your own output and looked redundant. It is NOT redundant: a repeated item name on a DIFFERENT row (different date, different position on the page, even if the quantity also happens to repeat) is a second, equally real physical row and must get its own separate entry in "items". Never let an item's description having already appeared earlier in your output be a reason to omit, merge, or skip a later row with that same description — judge every row only by whether it is physically written on the page, never by whether you already have one that looks similar.
FINAL COUNT CHECK — MANDATORY BEFORE YOU FINALIZE: count the actual number of physical rows on this page that have genuine handwritten content (not a blank pre-printed SL.NO. slot — see the blank-line rule above). Your "items" array must contain EXACTLY that many entries, no more and no fewer. Do this by physically tracing down the page top to bottom, row by row, checking off each one against an item in your output as you go — not by comparing two totals after the fact, which is exactly how a row with the same description as an earlier one silently vanishes without the count ever catching it (the total can come out right by coincidence even with a real row missing, if you'd also drifted an extra one in somewhere, or it can look "probably fine" and never get re-traced at all). If your count is off, or tracing finds a row with no matching item, a real row was skipped somewhere in the middle — go find it and insert it in the right place; do NOT compensate by inventing an extra item at the end or duplicating one you already have. Every item must correspond to one real, physically-written row you can point to on the page — this matters especially when the SAME page is being re-uploaded because new rows were added below earlier ones: every one of those earlier rows still needs to come through correctly too, not just the new ones at the bottom.
Return ONLY one JSON object: {"date":"shared header date if Style A, DD/MM/YYYY, else omit","items":[{"date_override":"the row's own date if Style A/B and it differs from the header, OR the ditto-resolved date copied from the row above if this row used a ditto mark — include this whenever you're not 100% sure the header date alone is right, else omit","party":"only if found as a whole-page header, else omit","customer_hint":"Style B only — a bracketed customer name found next to this specific item, else omit","shade":"Style A only, else omit","size":"Style A only, else omit","gsm":"Style A only, else omit","weight":"Style A only (number), else omit","description":"Style B only — the FULL exact item name including weight and pack count, with no bracketed customer name in it, else omit","pieces":"number — pieces produced (Tukda in Style A; in Style B, the single Quantity column, or the SUM of both quantity columns if the page has two side by side; the CORRECTED number if this row had a crossed-out value; 0 if the quantity column isn't actually visible for this row)","dispatch":"number — ONLY if the page has an explicit, separately-written dispatch/sent notation for this row (rare) — never just because a second quantity column exists, else 0","flag":"only if you couldn't reliably read this row's quantity — e.g. the column looks cut off/missing, or you're genuinely unsure which of two numbers is the corrected one — a short reason why, else omit"}]}`,
    shape: (raw) => {
      if (!raw || !Array.isArray(raw.items)) return [];
      const rows = raw.items.map(it => ({
        id: genId(), date: normalizeDateToDots(it.date_override || raw.date || it.date || ''), party: it.party || '', shade: it.shade || '',
        size: it.size || '', gsm: it.gsm || '', weight: num(it.weight), description: it.description || '',
        customerHint: it.customer_hint || '', pieces: num(it.pieces), dispatch: num(it.dispatch),
        stockConfirmed: false, confirmedCustomer: '',
        flagged: !!(it.flag && String(it.flag).trim()), flagReason: (it.flag || '').trim(),
      }));
      return fillDittoDates(rows);
    },
  },
  {
    key: 'dispatch_bill',
    label: 'Dispatch Bill / Tax Invoice',
    hint: 'A printed tax invoice / dispatch bill sent to any customer (Bindal, Diamond, Anmol, or otherwise) — lands in its own Customer Dispatch Bills tab, separate from the Production Register, and reduces that customer’s stock balance on the Customer Stock tab.',
    register: 'customerDispatch',
    systemPrompt: `You read a printed GST tax invoice / dispatch bill for corrugated boxes sent to a customer.
CRITICAL — you are shown ONE PAGE at a time, in isolation. You have no memory of any other page in this document, so you must decide what to do based only on what's printed on THIS page. Every dispatch bill is printed as a set of near-identical copies, each one labeled directly beside or below the words "Tax Invoice" at the very top: "(ORIGINAL FOR RECIPIENT)", "(DUPLICATE FOR TRANSPORTER)", "(TRIPLICATE FOR SUPPLIER)", "(EXTRA COPY)" — plus separate e-Way Bill pages mixed in between them. These copies are NOT separate invoices and NOT separate deliveries — they are the identical invoice printed several times.
Extract line items ONLY from the page labeled exactly "(ORIGINAL FOR RECIPIENT)". For every other page — one labeled "(DUPLICATE FOR TRANSPORTER)", "(TRIPLICATE FOR SUPPLIER)", "(EXTRA COPY)", or any e-Way Bill page — return the same JSON shape with an empty items array, no matter how clear or legible that particular page is. Do not extract from a Duplicate/Triplicate/Extra copy just because it happens to be easier to read than the Original — a different page in this same upload batch is the Original and will be extracted from instead. If the page has NO visible copy label at all near "Tax Invoice" (no "ORIGINAL"/"DUPLICATE"/"TRIPLICATE"/"EXTRA" text), that almost always means this particular bill was simply never printed with multiple labeled copies in the first place — treat that page AS the Original and extract it normally. Only return empty items for a page that DOES carry an explicit copy label that isn't "(ORIGINAL FOR RECIPIENT)", or for a page that's clearly a separate e-Way Bill document.
If the page you are looking at right now is purely an e-Way Bill, or is any non-Original copy you're deliberately skipping per the rule above, do NOT treat that as an error and do NOT refuse or apologize — just return the same JSON shape with an empty items array: {"invoice_no":"","date":"","party":"","buyer_order_no":"","items":[]}. An empty result is a completely valid, expected answer for most pages in a batch like this.
Extract (only from the Original page):
- "invoice_no": the Invoice No.
- "date": the invoice date
- "party": the Buyer (Bill to) name — the actual company name, e.g. "BINDAL TECHNOPOLYMER PVT. LTD." or "ANMOL INDUSTRIES LTD." — copy it as printed
- "buyer_order_no": the Buyer's Order No. / PO reference if printed, else empty string
- "items": one entry per line under "Description of Goods". Each line typically shows "CORRUGATED BOX" as a generic heading with the real product name in italics underneath (e.g. "IT 500 CONT", "HANDLE LOCK", "N 100 JUMBO XL CONT", "JEERA DHAMAL 35G x 144PKT") — use that italic sub-line as the description, NOT the generic "CORRUGATED BOX" text. Ignore the "(BOX:- N*M = total)" annotation underneath — it's just arithmetic, not part of the item name. "quantity" is the Quantity column value (e.g. 500 from "500.0 nos.").
- Word abbreviations this factory uses that a person has taught the app — expand these to their full form wherever they appear inside "description" (e.g. write "IT 500 Jumbo Container", not "IT 500 J Cont"), so the same item is always written the same way no matter which shorthand a given invoice happened to print:
{{ABBREVIATIONS}}
FINAL COUNT CHECK — MANDATORY BEFORE YOU FINALIZE, on the Original page only: count the actual number of distinct line items listed under "Description of Goods" on this invoice. Your "items" array must contain EXACTLY that many entries, no more and no fewer. If your count is off, an item was skipped — go find it and insert it in the right place; do NOT compensate by inventing an extra item or duplicating one you already have.
Return ONLY one JSON object: {"invoice_no":"","date":"","party":"","buyer_order_no":"","items":[{"description":"","quantity":number,"rate":number,"amount":number}]}`,
    shape: (raw) => {
      if (!raw || !Array.isArray(raw.items)) return [];
      return raw.items.map(it => ({
        id: genId(), date: normalizeDateToDots(raw.date || ''), party: raw.party || '', description: it.description || '',
        customerHint: raw.party || '', invoice_no: raw.invoice_no || '', buyer_order_no: raw.buyer_order_no || '',
        quantity: num(it.quantity), rate: num(it.rate), amount: num(it.amount),
        stockConfirmed: false, confirmedCustomer: '',
      }));
    },
  },
  {
    key: 'dabur_pm_spec_cutting',
    label: 'Dabur PM Spec (cutting sheet)',
    hint: 'Printed Dabur PM Specification sheet — extracts the cutting dimensions and paper combinations needed for the box/partition/plate sheet sizes, and computes the derived inch/sheet-size fields. Confirmed rows push straight to the external cutting-spec Google Sheet linked below (and save locally too, in the same Dabur — Spec Master tab as the reference-notes type).',
    register: 'daburSpecs',
    systemPrompt: `You read a printed "Dabur India Limited" PM/packaging specification sheet for a corrugated box. Different print runs of this document use different layouts — adapt to whichever one this specific page actually uses, using the row LABELS (Product/Item, Item Code, Number of Plies, Length, Width, Height, Paper Combination, Partition Size, Central Plate, etc.) as your anchor, not one fixed column structure. Two layouts seen in practice:
- LAYOUT A: header has a single "Product" line combining the code and name (e.g. "1223069359 CFB Ghrit Common- New specs"); the spec table has columns S.No / TEST / SPECIFICATION / STANDARD TEST PROCEDURE, with a row's full tolerance range written as one combined text value (e.g. "338.00 - 344.00mm").
- LAYOUT B: header has SEPARATE "Item:" and "Item Code:" fields instead of one combined "Product" line; the spec table has columns like TEST ID / TEST NAME / SPECIFICATION / LOWER VALUE / TARGET / UPPER VALUE / UOM / STP REFERENCE, with a row's range split into separate LOWER VALUE and UPPER VALUE numeric columns instead of one combined text value (ignore the TARGET column — it's neither the min nor the max).
Extract ONLY the specific fields listed below — ignore Shelf Life, Creation/Revision/Valid dates, Visual Check/Description defect-criteria text, Total GSM (Box), Bursting factor, Flutes type, Flute Direction, Thickness (board), Moisture Content, Packing configuration, and any Instructions-to-Plant/Vendor/Storage rows — none of those are used here.
CRITICAL — you are shown ONE PAGE at a time, in isolation, and this may be one page out of several in a multi-page file. Default to extracting normally — most pages in a batch like this ARE genuine spec pages, just possibly in the less-common layout above, or with a slightly different header block than either example. Only return an empty "item_code" (leaving every other field at its default/empty/zero value) when this page is CLEARLY not a spec sheet at all — genuinely blank, a bare signature/approval stamp with no spec content, or unrelated to Dabur PM specifications entirely. Do not skip a page just because it doesn't match Layout A or Layout B exactly, or because a column is labeled slightly differently than expected — read the actual row labels and values in front of you.
CONTINUATION PAGES: some real specs run onto a second page that has NO "Item"/"Item Code" header on it at all — just a few more rows continuing the same spec table (most often Partition Size and/or Central Plate, sometimes also a Storage Condition / Mfg. Locations block), before the sheet ends. A page like this is NOT "not a spec sheet" — leave item_code and item_name empty (they genuinely aren't printed on this page), but still extract every other listed field that IS visible here exactly per the field notes below, the same as you would on any other page. Never zero out or omit a Partition Size / Central Plate row's data just because this particular page doesn't show the item header — that header is on the page before it.
Return ONLY one JSON object:
{"item_code":"the item code — the leading numeric code from a combined Product line (Layout A), or the separate Item Code field (Layout B)","item_name":"the item name — the rest of the Product line after the code (Layout A), or the separate Item field (Layout B)","no_of_ply":number (from Number of Plies),"box_length_min":number,"box_length_max":number,"box_width_min":number,"box_width_max":number,"box_height_min":number,"box_height_max":number,"paper_comb":"the Paper Combination and GSM text exactly as printed, e.g. '140(VK)/120(SK)/120(SK)/120(SK)/150(SK) ±10%'","partition_tier_count":number,"partition_longer_length_mm":number,"partition_longer_height_mm":number,"partition_longer_qty_total":number,"partition_shorter_width_mm":number,"partition_shorter_height_mm":number,"partition_shorter_qty_total":number,"paper_comb_partitions":"the Paper combination (Partition) text exactly as printed","no_of_plate":number,"paper_comb_plate":"the Paper combination (Plate) text exactly as printed","plate_length_mm":number,"plate_width_mm":number,"compression_strength":"the Compression Strength spec exactly as printed, see field notes","bursting_strength":"the Bursting Strength spec exactly as printed, see field notes"}
FIELD NOTES:
- box_length_min/max, box_width_min/max, box_height_min/max: from the Length/Width/Height rows. Layout A: one combined range like "338.00 - 344.00mm" -> min=338, max=344 (strip "mm"). Layout B: separate LOWER VALUE / UPPER VALUE columns on that row -> min=LOWER VALUE, max=UPPER VALUE. Keep the numbers exactly as printed, do not average them yourself.
- The Partition Size row typically reads like "337(L)X95(H)±2mm-Longer side-5 nos for 1st tier and 5 for 2nd tier" plus a second line like "330(W)X95(H)-short side-5 nos for 1st tier and 5 for 2nd tier": partition_longer_length_mm/partition_longer_height_mm come from the "Longer side" line's two dimensions (337 and 95 here) — drop the ± tolerance. partition_shorter_width_mm/partition_shorter_height_mm come from the "short side" line the same way (330 and 95 here).
- A DIFFERENT real partition row format, seen under a row labeled "Number of Sets of Partition" (not "Partition Size"): a single plain count with ONE size for every piece, e.g. "No. of partitions - 2 Vertical Plates" plus "Vertical Plate Size - 200mm (W) x 257mm (H)" — no "longer"/"shorter" split at all, every partition piece is the same size. Map the single size into the LONGER fields (partition_longer_length_mm/partition_longer_height_mm from the two dimensions given, e.g. 200 and 257) and the count into partition_longer_qty_total (e.g. 2) — leave every SHORTER field at 0, since this format genuinely has no second size, not because it's missing data.
- CRITICAL DISAMBIGUATION, confirmed directly as a real misread: a "Number of Sets of Partition" row's own text routinely uses the word "Plate(s)" to describe the partition pieces themselves (they're literally flat, plate-shaped dividers — "2 Vertical Plates" means 2 partition pieces, NOT 2 Central Plates). The word "Plate" appearing inside a row whose LABEL says "Partition" is still partition data start to finish — it must land in partition_tier_count/partition_longer_*/partition_shorter_*/paper_comb_partitions, never in no_of_plate/plate_length_mm/plate_width_mm/paper_comb_plate. The no_of_plate/plate_* fields exist ONLY for a row independently labeled something like "Central Plate" or "Number of Center Plate" — a genuinely separate row that never has the word "Partition" anywhere in its own label. When in doubt, go by the ROW'S OWN LABEL, never by a word that happens to appear inside its value text.
- partition_tier_count: count the DISTINCT tiers mentioned in the Partition Size row (e.g. "1st tier" and "2nd tier" mentioned -> 2). If the row gives just one plain count with no tier language at all, use 1.
- partition_longer_qty_total / partition_shorter_qty_total: the TOTAL piece count for that side, summed across every tier mentioned (e.g. "5 nos for 1st tier and 5 for 2nd tier" -> 5+5=10 for that side). Do not just copy the per-tier number if more than one tier is mentioned — add them up.
- If the sheet has no Partition Size / Number of Sets of Partition row at all (some box specs genuinely have no internal partitions), set partition_tier_count to 0, all four partition dimension fields and both partition qty fields to 0, and paper_comb_partitions to an empty string — do not invent partition data that isn't printed on this specific sheet. Same rule for plate fields (no_of_plate=0, plate_length_mm/plate_width_mm=0, paper_comb_plate="") if there's no SEPARATELY-labeled Central Plate / Number of Center Plate row.
- compression_strength / bursting_strength: both are usually printed as a single "NLT <number> <unit>" / "Not Less Than <number> <unit>" spec (e.g. "NLT 300 kgf (with partition)", "NLT 11.5 Kg / cm²") — when the SPECIFICATION cell's own text already has the full number and unit, copy it verbatim, qualifier in parentheses included. Some pages (Layout B) instead split this across columns, with the SPECIFICATION cell holding only partial wording (e.g. just "Not Less Than") and the actual number sitting alone in whichever of LOWER VALUE / TARGET / UPPER VALUE is filled in for that row (the other two are blank) — in that case, combine the SPECIFICATION text with that number and the UOM column into one string the same way, e.g. "Not Less Than 350 KG". This is combining text that's already on the page, never inventing or calculating a number that isn't printed anywhere — if the row is entirely missing or blank, leave the field as an empty string.
- Never do any arithmetic yourself — no averaging, no unit conversion, no multiplying tier counts. Extract every number exactly as printed; all calculation happens after this, outside your response.`,
    shape: (raw) => {
      // A page that isn't a genuine spec page (blank, a signature page, an OCR text dump, a
      // continuation page — see the prompt above) comes back with an empty item_code on purpose. That
      // must produce ZERO rows here, not one row full of blanks/zeros needing to be noticed and
      // manually discarded — confirmed directly: a 15-page upload where several pages weren't real
      // spec pages was showing a garbage all-zero row to review for each one.
      if (!raw || !String(raw.item_code || '').trim()) return [];
      // All rounding happens ONLY at the point a field is stored/displayed — every intermediate step
      // (box inches feeding into Sheet_len/Sheet_wid) is computed at full floating-point precision, so
      // rounding box_length_inch to 2dp for display never compounds into a slightly-off Sheet_size_inch.
      const round2 = (n) => Math.round(n * 100) / 100;
      const mmToInRaw = (mm) => num(mm) / 25.4;
      const boxL = (num(raw.box_length_min) + num(raw.box_length_max)) / 2;
      const boxW = (num(raw.box_width_min) + num(raw.box_width_max)) / 2;
      const boxH = (num(raw.box_height_min) + num(raw.box_height_max)) / 2;
      const boxLInRaw = mmToInRaw(boxL), boxWInRaw = mmToInRaw(boxW), boxHInRaw = mmToInRaw(boxH);
      // Sheet_len = (len + wid) x 2 + 1.5 — a fixed 1.5" trim allowance added to twice the box's own
      // length+width. Sheet_wid = (wid + height) x FLOOR(|46 / (wid + height)|) — 46" is the roll/sheet
      // width this factory cuts from; the floor of how many (wid+height) units fit across that 46"
      // multiplied back gives the actual usable sheet width (never the raw, unrounded division).
      const sheetLen = round2((boxLInRaw + boxWInRaw) * 2 + 1.5);
      const widHeightSumRaw = boxWInRaw + boxHInRaw;
      const widthDivisor = widHeightSumRaw > 0 ? Math.floor(Math.abs(46 / widHeightSumRaw)) : 0;
      const sheetWid = round2(widHeightSumRaw * widthDivisor);
      const tierCount = num(raw.partition_tier_count);
      const hasPartitions = tierCount > 0;
      const plateCount = num(raw.no_of_plate);
      const hasPlate = plateCount > 0;
      const partLongerLIn = round2(mmToInRaw(raw.partition_longer_length_mm)), partLongerHIn = round2(mmToInRaw(raw.partition_longer_height_mm));
      const partShorterWIn = round2(mmToInRaw(raw.partition_shorter_width_mm)), partShorterHIn = round2(mmToInRaw(raw.partition_shorter_height_mm));
      const plateLIn = round2(mmToInRaw(raw.plate_length_mm)), plateWIn = round2(mmToInRaw(raw.plate_width_mm));
      return [{
        id: genId(),
        item_code: String(raw.item_code || '').trim(),
        item_name: String(raw.item_name || '').trim(),
        no_of_ply: num(raw.no_of_ply),
        box_length_mm: boxL, box_width_mm: boxW, box_height_mm: boxH,
        paper_comb: raw.paper_comb || '',
        box_length_inch: round2(boxLInRaw), box_width_inch: round2(boxWInRaw), box_height_inch: round2(boxHInRaw),
        // Width first, then length — matches the factory's own cutting-sheet convention, flipped from
        // this function's own internal sheetLen/sheetWid naming (which follows the Sheet_len/Sheet_wid
        // formula comment above, length first) purely because that's the order people actually read
        // this value in.
        sheet_size_inch: `${sheetWid} x ${sheetLen}`,
        no_of_partitions: tierCount,
        paper_comb_partitions: hasPartitions ? (raw.paper_comb_partitions || '') : '',
        partition_longer_piece: hasPartitions ? `${num(raw.partition_longer_length_mm)}x${num(raw.partition_longer_height_mm)}` : '',
        partition_shorter_piece: hasPartitions ? `${num(raw.partition_shorter_width_mm)}x${num(raw.partition_shorter_height_mm)}` : '',
        partition_longer_piece_inch: hasPartitions ? `${partLongerLIn} x ${partLongerHIn}` : '',
        partition_shorter_piece_inch: hasPartitions ? `${partShorterWIn} x ${partShorterHIn}` : '',
        partition_longer_qty: hasPartitions ? num(raw.partition_longer_qty_total) : 0,
        partition_shorter_qty: hasPartitions ? num(raw.partition_shorter_qty_total) : 0,
        no_of_plate: plateCount,
        paper_comb_plate: hasPlate ? (raw.paper_comb_plate || '') : '',
        plate_size_mm: hasPlate ? `${num(raw.plate_length_mm)}x${num(raw.plate_width_mm)}` : '',
        plate_size_inch: hasPlate ? `${plateLIn} x ${plateWIn}` : '',
        compression_strength: String(raw.compression_strength || '').trim(),
        bursting_strength: String(raw.bursting_strength || '').trim(),
      }];
    },
    // Real gap, confirmed directly against real 2-page Dabur spec sheets (e.g. "CFB Bucket Pack
    // (1Lx4) RGP'26", "CFB Real Standup Pouch 3L RGP'26"): the partition spec lives ONLY on page 2,
    // which has no item header printed on it at all — just a few more rows continuing page 1's table.
    // Since every page is extracted completely independently (see runExtraction/extractQueue), page 1
    // correctly produced a row with everything EXCEPT partition data (page 1 genuinely doesn't show
    // it), and page 2 — having no item_code to key a row off — produced nothing, silently discarding
    // the only place the partition spec actually appears. isContinuationPage/mergeContinuationFields
    // let the orchestration recognize that case and fold page 2's fields back into page 1's row
    // instead of treating a blank item_code as "nothing on this page."
    isContinuationPage: (raw) => !String(raw && raw.item_code || '').trim() && (num(raw && raw.partition_tier_count) > 0 || num(raw && raw.no_of_plate) > 0),
    // Only overwrites a field GROUP (partition fields together, plate fields together) when the
    // continuation page actually reports data for that group — never lets a continuation page that
    // only adds plate info silently wipe out partition data a real page already established (or vice
    // versa), and never lets an empty/zeroed group on this page overwrite a non-empty one already set.
    mergeContinuationFields: (prevRaw, raw) => {
      const merged = { ...prevRaw };
      if (num(raw.partition_tier_count) > 0) {
        merged.partition_tier_count = raw.partition_tier_count;
        merged.partition_longer_length_mm = raw.partition_longer_length_mm;
        merged.partition_longer_height_mm = raw.partition_longer_height_mm;
        merged.partition_longer_qty_total = raw.partition_longer_qty_total;
        merged.partition_shorter_width_mm = raw.partition_shorter_width_mm;
        merged.partition_shorter_height_mm = raw.partition_shorter_height_mm;
        merged.partition_shorter_qty_total = raw.partition_shorter_qty_total;
        merged.paper_comb_partitions = raw.paper_comb_partitions;
      }
      if (num(raw.no_of_plate) > 0) {
        merged.no_of_plate = raw.no_of_plate;
        merged.paper_comb_plate = raw.paper_comb_plate;
        merged.plate_length_mm = raw.plate_length_mm;
        merged.plate_width_mm = raw.plate_width_mm;
      }
      return merged;
    },
  },
  {
    key: 'dabur_po',
    label: 'Dabur Purchase Order (printed)',
    hint: 'Printed purchase order from Dabur — creates entries on the Pending PO list.',
    register: 'daburPO',
    systemPrompt: `You read a printed Dabur purchase order (may be titled "Draft Purchase Order").
FINAL COUNT CHECK — MANDATORY BEFORE YOU FINALIZE: count the actual number of distinct material line items listed on this PO. Your "items" array must contain EXACTLY that many entries, no more and no fewer. If your count is off, an item was skipped — go find it and insert it in the right place; do NOT compensate by inventing an extra item or duplicating one you already have.
Return ONLY one JSON object:
{"po_number":"P.O. Number","date":"PO date DD/MM/YYYY","items":[{"material_desc":"material/description text","hsn":"HSN/SAC code if present","quantity":number,"rate":number,"delivery_date":"delivery date if present, else empty string"}]}`,
    shape: (raw) => {
      if (!raw || !Array.isArray(raw.items)) return [];
      return raw.items.map(it => ({
        id: genId(), po_number: raw.po_number || '', date: normalizeDateToDots(raw.date || ''), material_desc: it.material_desc || '',
        hsn: it.hsn || '', quantity: num(it.quantity), rate: num(it.rate), delivery_date: normalizeDateToDots(it.delivery_date || '')
      }));
    },
  },
  {
    key: 'dabur_dispatch',
    label: 'Dabur Dispatch Bill (updates Pending PO)',
    hint: 'The dispatch bill / invoice sent against a Dabur PO — reduces the pending quantity on that PO.',
    register: 'daburDispatch',
    systemPrompt: `You read a printed tax invoice / dispatch bill for goods dispatched against a Dabur purchase order.
CRITICAL — you are shown ONE PAGE at a time, in isolation. You have no memory of any other page in this document, so you must decide what to do based only on what's printed on THIS page. Every dispatch bill is printed as a set of near-identical copies, each one labeled directly beside or below the words "Tax Invoice" at the very top: "(ORIGINAL FOR RECIPIENT)", "(DUPLICATE FOR TRANSPORTER)", "(TRIPLICATE FOR SUPPLIER)", "(EXTRA COPY)" — plus separate e-Way Bill pages mixed in between them. These copies are NOT separate invoices — they are the identical invoice printed several times.
Extract line items ONLY from the page labeled exactly "(ORIGINAL FOR RECIPIENT)". For every other page — "(DUPLICATE FOR TRANSPORTER)", "(TRIPLICATE FOR SUPPLIER)", "(EXTRA COPY)", or any e-Way Bill page — return the same JSON shape with an empty items array, no matter how clear or legible that page is. Do not extract from a Duplicate/Triplicate/Extra copy just because it's easier to read than the Original — a different page in this same batch is the Original and will be extracted from instead. If the page has NO visible copy label at all near "Tax Invoice" (no "ORIGINAL"/"DUPLICATE"/"TRIPLICATE"/"EXTRA" text), that almost always means this particular bill was simply never printed with multiple labeled copies in the first place — treat that page AS the Original and extract it normally. Only return empty items for a page that DOES carry an explicit copy label that isn't "(ORIGINAL FOR RECIPIENT)", or for a page that's clearly a separate e-Way Bill document.
If the page you are looking at right now is purely an e-Way Bill, or is any non-Original copy you're deliberately skipping per the rule above, do NOT treat that as an error and do NOT refuse or apologize — just return the same JSON shape with an empty items array. An empty result is a completely valid, expected answer for most pages in a batch like this.
FINAL COUNT CHECK — MANDATORY BEFORE YOU FINALIZE, on the Original page only: count the actual number of distinct line items listed on this invoice. Your "items" array must contain EXACTLY that many entries, no more and no fewer. If your count is off, an item was skipped — go find it and insert it in the right place; do NOT compensate by inventing an extra item or duplicating one you already have.
Return ONLY one JSON object:
{"invoice_no":"invoice number","date":"invoice date","party":"buyer name, usually Dabur / Anmol Industries etc.","buyer_order_no":"the Buyer's Order No. / PO number referenced on the invoice — this is critical, look carefully, there may be more than one","items":[{"description":"item description","quantity":number,"rate":number,"amount":number}]}
If multiple buyer order numbers are listed, use the first one and mention any others inside the description field of the relevant item.`,
    shape: (raw) => {
      if (!raw || !Array.isArray(raw.items)) return [];
      return raw.items.map(it => ({
        id: genId(), date: normalizeDateToDots(raw.date || ''), invoice_no: raw.invoice_no || '', party: raw.party || '',
        buyer_order_no: raw.buyer_order_no || '', description: it.description || '', quantity: num(it.quantity), rate: num(it.rate), amount: num(it.amount)
      }));
    },
  },
];
const COLUMNS = {
  rawMaterialIn: [
    { key: 'date', label: 'Date' }, { key: 'mill', label: 'Mill' }, { key: 'reel_no', label: 'Reel No' },
    { key: 'size', label: 'Size' }, { key: 'unit', label: 'Unit' }, { key: 'gsm', label: 'GSM' }, { key: 'bf', label: 'BF' }, { key: 'shade', label: 'Shade' },
    { key: 'weight_kg', label: 'Weight (kg)', type: 'number' }, { key: 'consumed', label: 'Consumed (date)' },
  ],
  // Same shape as rawMaterialIn — a tukda row is a reel in every way except origin (spawned from a
  // partial consumption instead of a mill slip), so it's edited/exported/matched-against identically.
  get rawMaterialLeftover() { return COLUMNS.rawMaterialIn; },
  consumption: [
    { key: 'sl_no', label: 'SL. No.' },
    { key: 'date', label: 'Date' }, { key: 'shade', label: 'Shade' }, { key: 'size', label: 'Size' }, { key: 'gsm', label: 'GSM' },
    { key: 'weight_consumed', label: 'Weight', type: 'number' }, { key: 'leftover_weight', label: 'Leftover (Tukda)', type: 'number' },
  ],
  production: [
    { key: 'date', label: 'Date' }, { key: 'party', label: 'Party (if noted)' }, { key: 'description', label: 'Description (as written)' },
    { key: 'customerHint', label: 'Bracketed Customer' },
    { key: 'pieces', label: 'Pieces Produced', type: 'number' }, { key: 'dispatch', label: 'Dispatch (handwritten, if noted)', type: 'number' },
  ],
  customerDispatch: [
    { key: 'date', label: 'Date' }, { key: 'invoice_no', label: 'Invoice No' }, { key: 'party', label: 'Party' },
    { key: 'buyer_order_no', label: 'Buyer Order No' }, { key: 'description', label: 'Description' },
    { key: 'quantity', label: 'Quantity Dispatched', type: 'number' }, { key: 'rate', label: 'Rate', type: 'number' }, { key: 'amount', label: 'Amount', type: 'number' },
  ],
  // Mirrors the exact 25-column layout of the external cutting-spec Google Sheet this pushes to (see
  // DABUR_SPEC_COLUMN_ORDER in server/lib/sheets.js) — column order here doesn't need to match that
  // list exactly (this is just for on-screen review/local display), but the field KEYS must, since
  // that's what actually gets sent to the sheet.
  daburSpecCutting: [
    { key: 'item_code', label: 'Item Code' }, { key: 'item_name', label: 'Item Name' }, { key: 'no_of_ply', label: 'No. of Ply', type: 'number' },
    { key: 'box_length_mm', label: 'Box Length (mm)', type: 'number' }, { key: 'box_width_mm', label: 'Box Width (mm)', type: 'number' }, { key: 'box_height_mm', label: 'Box Height (mm)', type: 'number' },
    { key: 'paper_comb', label: 'Paper Combination' },
    { key: 'box_length_inch', label: 'Box Length (in)', type: 'number' }, { key: 'box_width_inch', label: 'Box Width (in)', type: 'number' }, { key: 'box_height_inch', label: 'Box Height (in)', type: 'number' },
    { key: 'sheet_size_inch', label: 'Sheet Size (in)' },
    { key: 'no_of_partitions', label: 'No. of Partitions (tiers)', type: 'number' }, { key: 'paper_comb_partitions', label: 'Paper Comb (Partitions)' },
    { key: 'partition_longer_piece', label: 'Partition Longer (mm)' }, { key: 'partition_shorter_piece', label: 'Partition Shorter (mm)' },
    { key: 'partition_longer_piece_inch', label: 'Partition Longer (in)' }, { key: 'partition_shorter_piece_inch', label: 'Partition Shorter (in)' },
    { key: 'partition_longer_qty', label: 'Partition Longer Qty', type: 'number' }, { key: 'partition_shorter_qty', label: 'Partition Shorter Qty', type: 'number' },
    { key: 'no_of_plate', label: 'No. of Plate', type: 'number' }, { key: 'paper_comb_plate', label: 'Paper Comb (Plate)' },
    { key: 'plate_size_mm', label: 'Plate Size (mm)' }, { key: 'plate_size_inch', label: 'Plate Size (in)' },
    { key: 'compression_strength', label: 'Compression Strength' }, { key: 'bursting_strength', label: 'Bursting Strength' },
  ],
  daburPO: [
    { key: 'po_number', label: 'PO Number' }, { key: 'date', label: 'Date' }, { key: 'material_desc', label: 'Material' },
    { key: 'hsn', label: 'HSN' }, { key: 'quantity', label: 'Ordered Qty', type: 'number' }, { key: 'rate', label: 'Rate', type: 'number' }, { key: 'delivery_date', label: 'Delivery Date' },
  ],
  daburDispatch: [
    { key: 'date', label: 'Date' }, { key: 'invoice_no', label: 'Invoice No' }, { key: 'party', label: 'Party' },
    { key: 'buyer_order_no', label: 'PO Ref No' }, { key: 'description', label: 'Description' },
    { key: 'quantity', label: 'Quantity', type: 'number' }, { key: 'rate', label: 'Rate', type: 'number' }, { key: 'amount', label: 'Amount', type: 'number' },
  ],
};
// Per-register overrides for the pre-confirm EXTRACTION REVIEW table only (see its EditableTable
// below) — falls back to COLUMNS[register] for anything not listed here. "Consumed" is always blank
// at extraction time (mill_slip's shape() never sets it — that only gets filled in later, once the
// row is matched against a consumption report), so showing it as an editable column during review
// just invites confusion over a field that can't mean anything yet. Export and the Sheet itself still
// use the full COLUMNS.rawMaterialIn — this only trims what's shown during review.
const REVIEW_COLUMNS = {
  rawMaterialIn: COLUMNS.rawMaterialIn.filter(c => c.key !== 'consumed'),
  // COLUMNS.daburSpecs no longer exists (the old free-text reference-notes type was removed) — every
  // row landing in the daburSpecs register now comes from the cutting-sheet extraction, so review uses
  // its column list. Without this override, the review table fell through to COLUMNS.daburSpecs
  // (undefined) and crashed the whole app the instant someone reviewed a Dabur PM Spec upload —
  // confirmed directly as a real, reproducible crash (EditableTable calling .some() on undefined
  // columns, no error boundary to contain it, so the entire page went blank).
  daburSpecs: COLUMNS.daburSpecCutting,
};
// The Raw Material Register view is grouped into one table per size (see rawMaterialBySize in
// FIMSApp), matching how the physical mill-slip register book itself is organized — a size's own
// page. "Size" itself is dropped from these per-row columns since it's now the group heading, not a
// repeated cell; "Reel No" and "Unit" are dropped too since they're not part of what was asked for
// here. No "Consumed" column here — this view (rawMaterialGroupsFiltered, fed from rawMaterialBySize)
// already filters OUT every consumed row, so that column would only ever show blank on anything
// visible in this table. "Consumed" is still a real, persisted field on the row (see mill_slip's
// shape() and COLUMNS.rawMaterialIn above) and still gets written to the Sheet tab — just not shown
// as a column here, where it can never carry information.
const RAW_MATERIAL_SIZE_COLUMNS = [
  { key: 'date', label: 'Date' }, { key: 'mill', label: 'Mill' }, { key: 'weight_kg', label: 'Weight (kg)', type: 'number' },
  { key: 'gsm', label: 'GSM' }, { key: 'bf', label: 'BF' }, { key: 'shade', label: 'Shade' },
];
const NAV = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { key: 'upload', label: 'Upload & Extract', icon: Upload },
  { key: 'rawMaterialIn', label: 'Raw Material Register', icon: Archive },
  { key: 'consumption', label: 'Consumption', icon: ListChecks },
  { key: 'production', label: 'Production Register', icon: ClipboardList },
  { key: 'customerDispatch', label: 'Customer Dispatch Bills', icon: Package },
  { key: 'daburSpecs', label: 'Dabur — Spec Master', icon: FileText },
  { key: 'daburPO', label: 'Dabur — Pending PO', icon: ListChecks },
  { key: 'daburDispatch', label: 'Dabur — Dispatch Log', icon: Truck },
  { key: 'customerStock', label: 'Customer Stock', icon: Boxes },
  { key: 'customerMapping', label: 'Customer Mapping', icon: ListChecks },
  { key: 'aliases', label: 'Aliases', icon: Link2 },
  { key: 'customerSheets', label: 'Customer Sheets', icon: FileSpreadsheet },
  { key: 'settings', label: 'Settings', icon: Trash2 },
];
// Friendly name for a register key in the save-failure banner — reuses NAV's own labels where a tab
// exists for it, falls back to the raw key for the handful of internal-only registers that don't have
// their own tab (customerSheetsMirror).
function registerDisplayName(key) {
  return (NAV.find(n => n.key === key) || {}).label || key;
}
const GUIDE_STEPS = [
  {
    title: 'Upload a document',
    tab: 'upload',
    what: 'This is where every photo, scan, or PDF enters the system — mill slips, consumption sheets, production register pages, dispatch bills, Dabur specs/POs, all of it.',
    how: 'Pick the document type from the dropdown first (this tells the system what to look for), then upload the file. JPG, PNG, and PDF all work. For iPhone photos, make sure they’re saved as JPG/PNG, not HEIC.',
  },
  {
    title: 'Extract, then review before anything is saved',
    tab: 'upload',
    what: 'Click "Extract data" and it reads the document into a table. Nothing is saved yet — this is a proposal, not a done deal.',
    how: 'Check every row against the actual document. Fix anything wrong by clicking directly into a cell. Delete a row if it shouldn’t be there. Only once it looks right, click "Add rows to register."',
  },
  {
    title: 'Raw Material Register fills itself in from there',
    tab: 'rawMaterialIn',
    what: 'Mill slips become inward entries; daily consumption sheets become consumption entries. The Balance table at the top (In minus Consumed, by size/GSM) is fully automatic — you never edit it directly.',
    how: 'Upload slips and consumption sheets as they come in. If a balance looks wrong, the fix is correcting the underlying inward/consumption row below, not the balance itself.',
  },
  {
    title: 'Production Register handles two different page styles',
    tab: 'production',
    what: 'Some of your handwritten pages track shade/size/GSM (box blanks); others list a product description and quantity (finished goods, e.g. "Butter Bake 65g x60"). Both land in this one table — the system figures out which style a page is automatically.',
    how: 'Upload as usual. If a page has a customer name written on it (as a page header, not a bracket next to one item), it’s worth double-checking the Party column got filled in — that field is searchable from the search bar at the top of the app.',
  },
  {
    title: 'New finished-goods rows wait in Customer Stock for your OK',
    tab: 'customerStock',
    what: 'Any Production Register row with a product description, and any Customer Dispatch Bill row, shows up in "Pending Review" at the top of Customer Stock. Neither counts toward any customer’s balance, and nothing is pushed to their Sheet, until you confirm it.',
    how: 'Check the suggested customer for each row (auto-matched, editable if it’s wrong), then confirm one at a time or use "Push to Sheet" to confirm and push everything resolved in one go. Duplicate rows already in the real Sheet are skipped automatically.',
  },
  {
    title: 'Customer Mapping decides who gets what',
    tab: 'customerMapping',
    what: 'This is the rulebook Customer Stock uses to guess which customer a product belongs to — plus the reference catalog of exact item names that helps correct handwriting misreads during extraction.',
    how: 'Paste a customer’s Google Sheet ID/link on the Customer Sheets tab (new or already-added) to add its products automatically. You can also add, edit, or delete individual rules by hand at any time — rules are checked top to bottom, first match wins.',
  },
  {
    title: 'Dispatch bills record what actually went out',
    tab: 'upload',
    what: 'Upload dispatch bills / tax invoices from the same dropdown as everything else — they land in their own Customer Dispatch Bills tab (kept separate from the Production Register) and, once confirmed, reduce that customer’s balance on Customer Stock.',
    how: 'Same upload-extract-review-confirm pattern as everywhere else. These invoices are usually printed with several duplicate copies (Original/Duplicate/Triplicate/Extra Copy) plus an e-Way Bill page — the extraction already knows to count the transaction once, not once per copy.',
  },
  {
    title: 'The Dabur side runs in parallel: Specs → PO → Dispatch',
    tab: 'daburSpecs',
    what: 'Spec Master replaces the manual diary — one row per box item. Pending PO tracks what Dabur has ordered and what’s still owed, with a 10% tolerance (a PO counts as Fulfilled once you’ve dispatched 90%+ of it). Dabur Dispatch Log is what drives that pending calculation, matched by PO number.',
    how: 'Upload spec sheets once per item. Upload each PO as it arrives. Upload dispatch bills against Dabur POs to keep the pending list current.',
  },
  {
    title: 'Export whenever you need an actual Excel file',
    tab: 'dashboard',
    what: 'Every table has its own "Export" button for just that data. The top-right "Export all to Excel" button bundles everything — every register, plus one sheet per customer’s stock — into one file. Every export opens a window with your data ready to copy-paste (always works), plus a "Download .xlsx" button for a real file (usually works — click Cancel then Export again if a download seems to silently do nothing, since browsers sometimes block a second automatic-feeling download in the same session).',
    how: 'The app itself is the real, permanent record — it doesn’t reset. Exporting just gives you a snapshot copy to hand off or back up; export as often or as rarely as you like.',
  },
];
/* ============================== small components ============================== */
function Pill({ tone = 'neutral', children, title }) {
  return <span className={`pill pill-${tone}`} title={title}>{children}</span>;
}
// A 'fillable' row's Sheet already has a row for this date — just missing production, missing dispatch,
// or missing both — so the label always says exactly which column(s) will actually get written, instead
// of a generic "gap" that could mean either.
function fillableLabel(r) {
  if (r.fillProduction && r.fillDispatch) return 'Fills gap (both)';
  if (r.fillProduction) return 'Fills production';
  if (r.fillDispatch) return 'Fills dispatch';
  return 'Fills gap';
}
function fillableTitle(r) {
  const parts = [];
  if (r.fillProduction) parts.push(`Production (${r.production})`);
  if (r.fillDispatch) parts.push(`Dispatch (${r.dispatch})`);
  const cols = parts.length ? parts.join(' and ') : 'this cell';
  return `This date already has a row in the Sheet, but ${cols} ${parts.length > 1 ? 'were' : 'was'} blank — will fill in just ${parts.length > 1 ? 'those cells' : 'that cell'}, without touching anything else on the row.`;
}
// Bold section separator used on Customer Stock to keep its three very different zones (needs your
// input, nobody's claimed this at all, and the running per-customer ledgers) from blurring into one
// long wall of similar-looking panels.
function SectionDivider({ icon: Icon, label, hint }) {
  return (
    <div className="stock-section-divider">
      {Icon && <Icon size={15} />}
      <span className="stock-section-divider-label">{label}</span>
      {hint && <span className="doc-hint">{hint}</span>}
    </div>
  );
}
// "Suggested Customer" cell on the Pending Production/Dispatch Review tables. Replaces a free-text
// input with a dropdown of customers the app already knows about, plus an explicit "+ New customer"
// option — so a dispatch bill's Party field (or a production row's bracketed name) that doesn't match
// anyone known can never silently spin up a duplicate, disconnected customer the way a free-text field
// pre-filled with a guess could. When the guess IS a real known customer (an alias hit, a mapping-rule
// match, or a fuzzy legal-name match against an existing customer), it's pre-selected as before so the
// already-reliable flows aren't disrupted — only a genuinely unresolved hint forces an explicit pick.
function CustomerSuggestCell({ value, guess, isKnownGuess, knownCustomers, onChange }) {
  const [customMode, setCustomMode] = useState(false);
  const current = value || (isKnownGuess ? guess : '');
  const isCustomValue = !!current && current !== 'Unassigned' && !knownCustomers.includes(current);
  if (customMode || isCustomValue) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <input className="cell-input" placeholder="Type new customer name" value={current}
          onChange={e => onChange(e.target.value)} />
        <button type="button" className="icon-btn" title="Pick from existing customers instead"
          onClick={() => { setCustomMode(false); onChange(''); }}><XCircle size={14} /></button>
      </div>
    );
  }
  return (
    <select className="cell-input" value={current} onChange={e => {
      if (e.target.value === '__new__') { setCustomMode(true); onChange(''); return; }
      onChange(e.target.value);
    }}>
      <option value="" disabled>Select customer…</option>
      {knownCustomers.map(c => <option key={c} value={c}>{c}</option>)}
      <option value="Unassigned">Unassigned</option>
      <option value="__new__">+ New customer…</option>
    </select>
  );
}
// "Sheet tab" / "Block" cells on a Pending Production/Dispatch Review row, shown only once a real
// customer is picked/confirmed AND the Product Catalog doesn't already know this item — i.e. exactly
// the case Customer Stock's "not routed to a Sheet tab yet" section exists to catch, just settled here
// instead, in the same step as picking the customer. Confirming the row (see confirmStockRow) reads
// this draft and registers it as a Product Catalog alias, so it's remembered for every future row with
// this same wording — no second pass needed. Both fields are flagged red until EXPLICITLY filled in —
// leaving Block blank still functionally falls back to a new block named after the item on confirm, but
// the row stays flagged until that choice is made on purpose (e.g. picking "+ New block" from its own
// dropdown), not left blank by default.
function TabBlockPickerCells({ rowId, description, sheetGroupOptions, blockOptions, draft, onChange }) {
  const sheetGroup = (draft && draft.sheetGroup) || '';
  const block = (draft && draft.block) || '';
  const tabUnresolved = !sheetGroup.trim();
  const blockUnresolved = !block.trim();
  return (
    <>
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input className="cell-input" style={{ width: 110, fontSize: 12, borderColor: tabUnresolved ? 'var(--ledger-red)' : undefined }}
            list={`pending-sheetgroup-${rowId}`}
            placeholder="Sheet tab" value={sheetGroup} onChange={e => onChange('sheetGroup', e.target.value)} />
          <datalist id={`pending-sheetgroup-${rowId}`}>{sheetGroupOptions.map(s => <option key={s} value={s} />)}</datalist>
          {tabUnresolved && (
            <AlertCircle size={14} color="var(--ledger-red)" style={{ flexShrink: 0 }}
              title="Not yet assigned to a Sheet tab — pick one, or type a new one." />
          )}
        </div>
      </td>
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input className="cell-input" style={{ width: 140, fontSize: 12, borderColor: blockUnresolved ? 'var(--ledger-red)' : undefined }}
            list={`pending-block-${rowId}`}
            placeholder="Block (blank = new block)" value={block} onChange={e => onChange('block', e.target.value)} />
          <datalist id={`pending-block-${rowId}`}>
            {blockOptions.map(b => <option key={b} value={b} />)}
            <option value={description}>{`+ New block: "${description}"`}</option>
          </datalist>
          {blockUnresolved && (
            <AlertCircle size={14} color="var(--ledger-red)" style={{ flexShrink: 0 }}
              title={`Not yet assigned to a block — pick an existing one, or "+ New block: \"${description}\"" to confirm this should be its own new block.`} />
          )}
        </div>
      </td>
    </>
  );
}
// One dropdown per real-world invoice/party, above the itemized Pending Review table, so picking a
// customer for a multi-line bill doesn't mean repeating the same pick on every one of its rows.
// Applying it sets every row in the group at once; "Confirm all N" then confirms just this group
// without waiting for (or being blocked by) anything else still pending elsewhere in the table.
function PendingGroupBar({ group, guess, isKnownGuess, knownCustomers, onBulkChange, onConfirmGroup }) {
  const values = Array.from(new Set(group.rows.map(r => (r.confirmedCustomer || '').trim())));
  const commonValue = values.length === 1 ? values[0] : '';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', border: '1px dashed var(--accent)', borderRadius: 6, marginBottom: 6, flexWrap: 'wrap', background: 'var(--accent-soft)' }}>
      <span style={{ fontSize: 12, flex: '1 1 auto', minWidth: 120 }}>{group.rows.length} rows — <strong>{group.key}</strong></span>
      <CustomerSuggestCell value={commonValue} guess={guess} isKnownGuess={isKnownGuess} knownCustomers={knownCustomers}
        onChange={v => onBulkChange(group.rows.map(r => r.id), v)} />
      <button type="button" className="btn btn-ghost" style={{ padding: '4px 8px', fontSize: 12 }} disabled={!commonValue}
        title={commonValue ? `Confirm all ${group.rows.length} rows as ${commonValue}` : 'Pick a customer above first'}
        onClick={onConfirmGroup}>
        <CheckCircle2 size={13} /> Confirm all {group.rows.length}
      </button>
    </div>
  );
}
// Every register table with a "date" column renders in real chronological order (dateSortKey — see
// its own comment — handles D.M.YY correctly, unlike a plain string sort). Rows get appended to a
// register in whatever order they're extracted/confirmed, which is routinely NOT chronological order
// (a page dated last week uploaded today lands after today's already-confirmed rows) — sorting here,
// once, covers every register/search-result table that has a date column, rather than needing every
// call site to remember to sort its own rows before passing them in. A stable sort (guaranteed by the
// spec), so rows sharing the same date keep their existing relative order. sortByDate={false} opts a
// caller out — used only by the pre-confirm extraction review table, which must stay in the exact
// order the model returned it (matching the physical page top-to-bottom) so a row can be cross-checked
// against the original photo by position; sorting THAT one by date would scramble the correspondence.
// showBatchFill (opt-in, only the pre-confirm extraction review table uses it): a row of per-column
// batch controls instead of clicking into every row by hand — up to three actions per column:
// - Fill blanks: sets ONLY the currently-blank cells (e.g. no party/customer name written anywhere on
//   the page, so it's blank on every row) — never overwrites a row that already has a real per-row
//   value, so a page where only some lines had an exception noted never gets a legitimate value
//   clobbered. Disabled when the column has no blank cells at all (nothing to fill).
// - Overwrite all: sets EVERY row's cell to this value, replacing anything already there — for
//   correcting a systematic misread across the whole page (e.g. the model got one column's value
//   wrong for every row). Confirms first whenever it would actually replace an existing value (never
//   for a column that's already all-blank, where it's equivalent to Fill blanks), since this one really
//   can lose real per-row data if clicked on the wrong column.
// - Apply to selected: only shown once at least one row is selected via the gutter (see EditableTable)
//   — sets just the selected rows' cell, ignoring blank/non-blank status entirely, since picking exact
//   rows by hand is itself the deliberate scoping (no confirm needed the way Overwrite all needs one).
function BatchFillRow({ columns, rows, onUpdate, selectedIds, onClearSelection }) {
  const [batchValues, setBatchValues] = useState({});
  const fillBlanks = (colKey) => {
    const value = (batchValues[colKey] ?? '').trim();
    if (!value) return;
    rows.forEach(row => { if (!String(row[colKey] ?? '').trim()) onUpdate(row.id, colKey, value); });
    setBatchValues(prev => ({ ...prev, [colKey]: '' }));
  };
  const overwriteAll = (colKey, label) => {
    const value = (batchValues[colKey] ?? '').trim();
    if (!value) return;
    const nonBlankCount = rows.filter(r => String(r[colKey] ?? '').trim()).length;
    if (nonBlankCount > 0 && !window.confirm(`Set every row's ${label} to "${value}"? This REPLACES ${nonBlankCount} row${nonBlankCount === 1 ? '' : 's'} that already ha${nonBlankCount === 1 ? 's' : 've'} a value here — not just the blank ones.`)) return;
    rows.forEach(row => onUpdate(row.id, colKey, value));
    setBatchValues(prev => ({ ...prev, [colKey]: '' }));
  };
  const applyToSelected = (colKey) => {
    const value = (batchValues[colKey] ?? '').trim();
    if (!value || !selectedIds.size) return;
    rows.forEach(row => { if (selectedIds.has(row.id)) onUpdate(row.id, colKey, value); });
    setBatchValues(prev => ({ ...prev, [colKey]: '' }));
  };
  return (
    <tr className="batch-fill-row">
      <th className="col-select">
        {selectedIds.size > 0 && (
          <button type="button" className="icon-btn" title={`${selectedIds.size} row(s) selected — click to clear`} onClick={onClearSelection} style={{ fontSize: 10, padding: '2px 4px' }}>
            {selectedIds.size}✕
          </button>
        )}
      </th>
      {columns.map(c => {
        const hasBlank = rows.some(r => !String(r[c.key] ?? '').trim());
        return (
          <th key={c.key}>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input
                className="cell-input"
                style={{ fontSize: 11.5 }}
                placeholder="Batch value"
                type={c.type === 'number' ? 'number' : 'text'}
                value={batchValues[c.key] || ''}
                onChange={e => setBatchValues(prev => ({ ...prev, [c.key]: e.target.value }))}
                // Enter goes to whichever action is actually in play: with rows selected, apply to just
                // those (matches the obvious intent of selecting rows then typing a value — and avoids
                // the trap where Fill-blanks silently does nothing because the selected rows already
                // have a value in this column, which looked exactly like "multi-select isn't working").
                // With nothing selected, Enter falls back to filling blanks, same as before.
                onKeyDown={e => { if (e.key === 'Enter') { if (selectedIds.size) applyToSelected(c.key); else fillBlanks(c.key); } }}
              />
              <button type="button" className="icon-btn" title={hasBlank ? `Fill every blank ${c.label} cell with this value` : `No blank ${c.label} cells — nothing to fill`} disabled={!hasBlank || !(batchValues[c.key] || '').trim()} onClick={() => fillBlanks(c.key)}>
                <Check size={13} />
              </button>
              <button type="button" className="icon-btn" title={`Set EVERY row's ${c.label} to this value, replacing anything already there`} disabled={!(batchValues[c.key] || '').trim()} onClick={() => overwriteAll(c.key, c.label)}>
                <RefreshCw size={13} />
              </button>
              {selectedIds.size > 0 && (
                <button type="button" className="icon-btn" title={`Set just the ${selectedIds.size} selected row(s)' ${c.label} to this value`} disabled={!(batchValues[c.key] || '').trim()} onClick={() => applyToSelected(c.key)}>
                  <CheckCircle2 size={13} />
                </button>
              )}
            </div>
          </th>
        );
      })}
      <th className="col-action"></th>
    </tr>
  );
}
// A register cell's own in-progress edit, held locally and committed to the real row data only on
// blur or Enter — never on every keystroke. Real gap, confirmed directly: an editable date cell wired
// straight to the row's committed value (plain value={row.date} + onChange={commit immediately}) fed
// grouping/sorting logic (Consumption's group-by-date, EditableTable's own sort-by-date) that
// recomputes on every render, so deleting a single digit of the year moved the row to a different date
// group — or a brand-new one-row group — before a person had even finished typing the corrected date,
// let alone pressed Enter or clicked away. `draft` only re-syncs from the real `value` while NOT
// actively being edited, so an edit in progress is never overwritten out from under someone by an
// unrelated re-render — e.g. another row's change flowing through the same `rows` array.
function BufferedCellInput({ value, onCommit, type = 'text', className }) {
  const [draft, setDraft] = useState(value ?? '');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(value ?? '');
  }, [value, editing]);
  const commit = () => {
    setEditing(false);
    if (draft !== (value ?? '')) onCommit(draft);
  };
  return (
    <input
      className={className}
      type={type}
      value={draft}
      onFocus={() => setEditing(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
    />
  );
}
function EditableTable({ columns, rows, onUpdate, onDelete, emptyLabel = 'No entries yet.', suppressFlags = false, highlightRow, sortByDate = true, showBatchFill = false, slNoZeroMeansFour = false }) {
  // Row selection (also showBatchFill-only, see BatchFillRow's "Apply to selected"): a plain click
  // TOGGLES just that row's checkbox without touching any other row's selection — matches the literal
  // checkbox rendered in the gutter (Gmail-style: click one, click another, both end up checked),
  // rather than resetting the whole selection down to one row the way a file-explorer single-click
  // does (that was the earlier behavior here, and it's exactly why clicking several checkboxes one at
  // a time silently ended up with only the last one selected — "multi-select isn't working"). A drag
  // starting from that click paints every row it crosses to that SAME new state (checks them if the
  // first row just got checked, unchecks them if it just got unchecked), so dragging down a column of
  // checkboxes still works as a fast way to select/deselect a whole block. Shift-click is kept
  // separately for setting a contiguous range from the last row touched, spreadsheet-style. Declared
  // before the `!rows.length` early return below (rules of hooks: must run in the same order every
  // render) even though selection is meaningless on an empty table. Kept local to this table instance
  // rather than lifted to the caller — intersected against the CURRENT rows on every read rather than
  // reset via an effect keyed on page identity, so switching to a different file's review table
  // silently drops ids that no longer exist, no extra plumbing needed.
  const [rawSelectedIds, setRawSelectedIds] = useState(() => new Set());
  const [dragAnchorId, setDragAnchorId] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragPaintValue, setDragPaintValue] = useState(true);
  useEffect(() => {
    if (!isDragging) return;
    const stop = () => setIsDragging(false);
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, [isDragging]);
  if (!rows.length) return <div className="empty-state">{emptyLabel}</div>;
  const hasDateColumn = sortByDate && columns.some(c => c.key === 'date');
  // SL. No. sorts ascending whenever the register has that column, in BOTH the persisted register
  // table and the pre-confirm extraction review — unlike date sorting (gated behind sortByDate, since
  // scrambling the review table by date would break cross-checking a row against the original photo
  // by position), SL. No. is the row's own real identity, not something tied to upload/confirm order.
  // Some source sheets (e.g. Consumption) physically lay their columns out in decreasing SL. No. order
  // left-to-right, so preserving "the model's read order" there means preserving a page that's
  // ALREADY backwards — sorting numerically fixes that instead of faithfully reproducing it. Also
  // genuinely needed even once a page is read upright: the model's own row order isn't stable run to
  // run (confirmed directly — the exact same page came back in reverse SL.NO order on one extraction),
  // so cross-checking against the photo needs the TABLE to always land in a fixed, predictable order,
  // not whatever order this particular response happened to list rows in.
  // Compares numerically when both sides parse as numbers (so "10" sorts after "2", not before).
  // slNoZeroMeansFour (consumption_sheet only — see its "0 printed in place of 4" prompt rule and
  // shape()'s own slNoNum helper): without this, a literal "0" sorts to the very front of the table
  // instead of into the row's real 4th position, which is exactly the kind of mismatch against the
  // physical page a person is trying to cross-check against. Every other register's sl_no (if it ever
  // gets one) keeps sorting on the literal value, since this printed quirk is specific to this one form.
  const hasSlNoColumn = columns.some(c => c.key === 'sl_no');
  const slNoSortValue = (slNo) => {
    const n = parseFloat(slNo);
    if (Number.isNaN(n)) return null;
    return slNoZeroMeansFour && n === 0 ? 4 : n;
  };
  const slNoCompare = (a, b) => {
    const na = slNoSortValue(a.sl_no), nb = slNoSortValue(b.sl_no);
    if (na !== null && nb !== null) return na - nb;
    return String(a.sl_no ?? '').localeCompare(String(b.sl_no ?? ''), undefined, { numeric: true });
  };
  const sortedRows = hasDateColumn
    ? [...rows].sort((a, b) => {
        const dateCmp = dateSortKey(a.date).localeCompare(dateSortKey(b.date));
        if (dateCmp !== 0) return dateCmp;
        return hasSlNoColumn ? slNoCompare(a, b) : 0;
      })
    : (hasSlNoColumn ? [...rows].sort(slNoCompare) : rows);
  const rowIdOrder = sortedRows.map(r => r.id);
  // Re-derived every render rather than trusted as-is: an id that no longer exists in the current
  // `rows` (switched to a different file, or the row got deleted) just silently drops out here.
  const selectedIds = showBatchFill ? new Set(rowIdOrder.filter(id => rawSelectedIds.has(id))) : rawSelectedIds;
  const rangeBetween = (fromId, toId) => {
    const fromIdx = rowIdOrder.indexOf(fromId), toIdx = rowIdOrder.indexOf(toId);
    if (fromIdx === -1 || toIdx === -1) return [toId];
    const [lo, hi] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
    return rowIdOrder.slice(lo, hi + 1);
  };
  const handleGutterMouseDown = (rowId, e) => {
    e.preventDefault(); // stop the browser's own text-selection drag from fighting the row-drag below
    if (e.shiftKey && dragAnchorId) {
      setRawSelectedIds(new Set(rangeBetween(dragAnchorId, rowId)));
      return;
    }
    const willSelect = !rawSelectedIds.has(rowId);
    setDragPaintValue(willSelect);
    setRawSelectedIds(prev => {
      const next = new Set(prev);
      if (willSelect) next.add(rowId); else next.delete(rowId);
      return next;
    });
    setDragAnchorId(rowId);
    setIsDragging(true);
  };
  const handleGutterMouseEnter = (rowId) => {
    if (!isDragging) return;
    setRawSelectedIds(prev => {
      const next = new Set(prev);
      if (dragPaintValue) next.add(rowId); else next.delete(rowId);
      return next;
    });
  };
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {showBatchFill && <th className="col-select"></th>}
            {columns.map(c => <th key={c.key}>{c.label}</th>)}
            <th className="col-action"></th>
          </tr>
          {showBatchFill && <BatchFillRow columns={columns} rows={rows} onUpdate={onUpdate} selectedIds={selectedIds} onClearSelection={() => setRawSelectedIds(new Set())} />}
        </thead>
        <tbody>
          {sortedRows.map(row => {
            const isSelected = showBatchFill && selectedIds.has(row.id);
            return (
              <tr key={row.id} className={[
                (!suppressFlags && row.flagged) ? 'flagged-row' : '',
                (highlightRow && highlightRow(row)) ? 'needs-customer-row' : '',
                isSelected ? 'row-selected' : '',
              ].filter(Boolean).join(' ')}>
                {showBatchFill && (
                  <td className="col-select"
                    onMouseDown={(e) => handleGutterMouseDown(row.id, e)}
                    onMouseEnter={() => handleGutterMouseEnter(row.id)}>
                    <input type="checkbox" checked={isSelected} readOnly style={{ pointerEvents: 'none' }} />
                  </td>
                )}
                {columns.map((c, ci) => (
                  <td key={c.key}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      {ci === 0 && !suppressFlags && row.flagged && (
                        <AlertCircle size={13} color="var(--ledger-red)" style={{ flexShrink: 0 }} title={row.flagReason || 'Flagged during extraction — the model wasn\'t confident about this row. Check it against the original document.'} />
                      )}
                      <BufferedCellInput
                        className="cell-input"
                        type={c.type === 'number' ? 'number' : 'text'}
                        value={row[c.key]}
                        onCommit={(v) => onUpdate(row.id, c.key, v)}
                      />
                    </div>
                  </td>
                ))}
                <td className="col-action">
                  <button className="icon-btn danger" title="Delete row" onClick={() => onDelete(row.id)}>
                    <Trash2 size={15} />
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
function RegisterPanel({ title, subtitle, columns, rows, onUpdate, onDelete, onExport, extra, suppressFlags = false, highlightRow }) {
  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <h2>{title}</h2>
          {subtitle && <p className="subtitle">{subtitle}</p>}
        </div>
        <button className="btn btn-ghost" onClick={onExport}><Download size={15} /> Export this table</button>
      </div>
      {extra}
      <EditableTable columns={columns} rows={rows} onUpdate={onUpdate} onDelete={onDelete} suppressFlags={suppressFlags} highlightRow={highlightRow} />
    </div>
  );
}
// The export window for every "Export" button in the app. Opens INSTANTLY with the data already laid
// out as copy-paste-ready text (this can never fail — it's just string formatting, no browser API
// involved), and additionally offers a "Download .xlsx" button that builds and downloads a real file
// on click. Building the workbook happens lazily, right here, only when that button is pressed — so if
// anything about a particular table's data ever did trip up the xlsx library, it would show as a small
// inline message in this window with the copy-paste data still sitting right there, not as a silent
// "nothing happened" click.
function CopyExportModal({ data, onClose }) {
  const isMulti = data.sheets.length > 1;
  const [activeIdx, setActiveIdx] = useState(0);
  // 'all' pastes every sheet as one stacked block in a single Ctrl+C — the default for multi-sheet
  // exports (customer stock, export-all) so getting the complete data never requires repeating the
  // copy-paste once per item. 'single' keeps the original one-sheet-at-a-time dropdown view, for anyone
  // who specifically wants to paste one item into its own existing Excel tab.
  const [copyMode, setCopyMode] = useState(isMulti ? 'all' : 'single');
  const [downloadState, setDownloadState] = useState('idle'); // idle | done | error:<msg>
  const textareaRef = useRef(null);
  const sheet = data.sheets[activeIdx] || data.sheets[0];
  const tsv = isMulti && copyMode === 'all' ? toMultiBlockTSV(data.sheets) : toTSV(sheet.rows, sheet.columns);
  useEffect(() => {
    if (textareaRef.current) { textareaRef.current.focus(); textareaRef.current.select(); }
  }, [activeIdx, copyMode, sheet]);
  const selectAll = () => { if (textareaRef.current) { textareaRef.current.focus(); textareaRef.current.select(); } };
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
  const downloadXlsx = () => {
    try {
      const wb = buildWorkbookFromSheets(data.sheets);
      downloadWorkbook(wb, `${data.title.replace(/\s+/g, '_')}.xlsx`);
      setDownloadState('done');
    } catch (e) {
      console.error('Download error:', e);
      setDownloadState(`error:${e.message || 'unknown error'}`);
    }
  };
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(35,38,43,0.55)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={onClose}>
      <div style={{ background: '#fff', borderRadius: 8, padding: 22, maxWidth: 760, width: '100%', maxHeight: '85vh', display: 'flex', flexDirection: 'column' }} onClick={e => e.stopPropagation()}>
        <h2 style={{ marginBottom: 6 }}>{data.title}</h2>
        <p className="subtitle" style={{ marginBottom: 10 }}>
          Two ways to get this out — the copy-paste method below always works: click "Select all", press {isMac ? 'Cmd+C' : 'Ctrl+C'}, then paste into a blank Excel or Google Sheets cell — it splits into columns automatically. "Download .xlsx" gives you a real file (one sheet per item, matching your usual layout) and usually works too; if a download seems to do nothing, it's likely your browser silently blocking a second automatic-feeling download in this session — the copy-paste data above is unaffected either way.
        </p>
        {isMulti && (
          <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
            <button className={`btn ${copyMode === 'all' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setCopyMode('all')}>All {data.sheets.length} items (one paste)</button>
            <button className={`btn ${copyMode === 'single' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setCopyMode('single')}>One item at a time</button>
          </div>
        )}
        {isMulti && copyMode === 'all' && (
          <p className="doc-hint" style={{ marginTop: -4, marginBottom: 10 }}>
            Pastes every item's ledger stacked into one sheet, each with its own name and header row — everything in a single paste. Not split into separate tabs like your original files; use "One item at a time" below, or "Download .xlsx", if you need that exact layout.
          </p>
        )}
        {isMulti && copyMode === 'single' && (
          <select className="doc-select" value={activeIdx} onChange={e => setActiveIdx(Number(e.target.value))} style={{ marginBottom: 10 }}>
            {data.sheets.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
          </select>
        )}
        <textarea ref={textareaRef} readOnly value={tsv}
          style={{ flex: 1, minHeight: 260, fontFamily: "'IBM Plex Mono', monospace", fontSize: 12, padding: 10, border: '1px solid var(--rule)', borderRadius: 6, resize: 'vertical' }}
          onFocus={(e) => e.target.select()} />
        {downloadState === 'done' && (
          <div className="doc-hint" style={{ color: 'var(--ok)', marginTop: 8 }}>
            Download triggered — check your browser's downloads (or the tab bar for a new tab). If you don't see it after a few seconds, use copy-paste above instead; it's unaffected.
          </div>
        )}
        {typeof downloadState === 'string' && downloadState.startsWith('error:') && (
          <div className="error-box" style={{ marginTop: 8 }}><AlertCircle size={16} /><span>Couldn't build the file ({downloadState.slice(6)}) — the copy-paste data above is unaffected, use that instead.</span></div>
        )}
        <div className="review-actions" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={selectAll}>Select all</button>
          <button className="btn btn-ghost" onClick={downloadXlsx}><Download size={15} /> Download .xlsx</button>
          <button className="btn btn-ghost" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
// Full-size view of the uploaded document — the inline preview during extraction is already sized
// to roughly match the review table, but small handwriting can still need a closer look. Click
// anywhere on the backdrop (or the × ) to close.
function ImageZoomModal({ src, onClose }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(35,38,43,0.8)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20, cursor: 'zoom-out' }} onClick={onClose}>
      <img src={src} alt="Full-size preview" style={{ maxWidth: '95vw', maxHeight: '92vh', objectFit: 'contain', borderRadius: 6, boxShadow: '0 6px 30px rgba(0,0,0,0.4)' }} />
      <button
        onClick={onClose}
        title="Close"
        style={{ position: 'fixed', top: 16, right: 20, width: 32, height: 32, borderRadius: '50%', border: 'none', background: '#fff', color: '#23262b', fontSize: 16, cursor: 'pointer' }}
      >
        ×
      </button>
    </div>
  );
}
/* ============================== main app ============================== */
function FIMSApp() {
  const [activeTab, setActiveTab] = useState('dashboard');
  const [loaded, setLoaded] = useState(false);
  // Set only when the initial register load fails even after loadRegister's own retries -- see its
  // comment. The app must never fall through to its normal "loaded" state in this case: every register
  // not yet seeded with its REAL data would sit at its useState([]) default, and the very next confirm/
  // push would persist that empty default back, permanently overwriting real history with nothing.
  // Rendered as a hard blocking screen (see below) instead of the normal UI -- the only way out is an
  // actual reload, never a silent continue.
  const [loadFailed, setLoadFailed] = useState(false);
  const [rawMaterialIn, setRawMaterialIn] = useState([]);
  const [rawMaterialLeftover, setRawMaterialLeftover] = useState([]);
  const [consumption, setConsumption] = useState([]);
  const [production, setProduction] = useState([]);
  const [customerDispatch, setCustomerDispatch] = useState([]);
  const [daburSpecs, setDaburSpecs] = useState([]);
  // The linked external cutting-spec Google Sheet — daburSpecSheetId is what's actually saved/used;
  // daburSpecSheetUrlInput is just the text box's own live value (starts equal to the saved ID/URL,
  // diverges as the person types, until they hit Save).
  const [daburSpecSheetId, setDaburSpecSheetId] = useState('');
  const [daburSpecSheetUrlInput, setDaburSpecSheetUrlInput] = useState('');
  const [daburSpecSheetSaveMsg, setDaburSpecSheetSaveMsg] = useState('');
  const [daburSpecPushMsg, setDaburSpecPushMsg] = useState('');
  const [daburPO, setDaburPO] = useState([]);
  const [daburDispatch, setDaburDispatch] = useState([]);
  const [customerSheetsMirror, setCustomerSheetsMirror] = useState([]); // [{id, customer, sheetTab, block, date, opening, production, dispatch, closing}]
  const [customerSheetKnownCounts, setCustomerSheetKnownCounts] = useState([]); // [{id, customer, sheetTab, block, count}]
  const [trainingExamples, setTrainingExamples] = useState({});
  const [customerMapping, setCustomerMapping] = useState(DEFAULT_CUSTOMER_MAPPING);
  const [productCatalog, setProductCatalog] = useState(DEFAULT_PRODUCT_CATALOG);
  const [abbreviations, setAbbreviations] = useState(DEFAULT_ABBREVIATIONS); // [{id, short, long}]
  const [customerSheetIds, setCustomerSheetIds] = useState([]); // [{id, customer, sheetId}]
  const [customerNameAliases, setCustomerNameAliases] = useState([]); // [{id, alias, customer}]
  const [pushStatus, setPushStatus] = useState({}); // { [customer]: { state: 'idle'|'pushing'|'done'|'error', message, unmatched } }
  const [serviceAccountEmail, setServiceAccountEmail] = useState('');
  // reviewByCustomer holds the last fetched diff against a customer's REAL Sheet (a dry run — see
  // /api/customer-sheets/preview): existingTabNames/existingBlockTitles feed the Sheet-tab/Block
  // datalist suggestions in Pending Review and Customer Sheets.
  const [reviewByCustomer, setReviewByCustomer] = useState({}); // { [customer]: { loading, error, tabs, existingTabNames } }
  // Always empty now — nothing sets it since the review-and-edit UI it backed was removed (pushing
  // happens straight from Pending Review, see pushPendingRows) — kept only because applyReviewEdits/
  // getEditedPayload still read it as a harmless no-op rather than reworking that whole call chain.
  const [reviewEdits, setReviewEdits] = useState({}); // { [customer]: { [variantTitle]: { tabNameOverride, rowEdits: { [rowIndex]: {date,production,dispatch} }, deletedRows: { [rowIndex]: true } } } }
  const registerState = { rawMaterialIn, rawMaterialLeftover, consumption, production, customerDispatch, daburSpecs, daburPO, daburDispatch };
  const registerSetters = { rawMaterialIn: setRawMaterialIn, rawMaterialLeftover: setRawMaterialLeftover, consumption: setConsumption, production: setProduction, customerDispatch: setCustomerDispatch, daburSpecs: setDaburSpecs, daburPO: setDaburPO, daburDispatch: setDaburDispatch, customerSheetsMirror: setCustomerSheetsMirror, customerSheetKnownCounts: setCustomerSheetKnownCounts };
  useEffect(() => {
    (async () => {
      let entries;
      try {
        entries = await Promise.all(Object.entries(STORAGE_KEYS).map(async ([k, storageKey]) => [k, await loadRegister(storageKey)]));
      } catch (e) {
        // loadRegister already retried internally -- this is a real, persistent failure, not a blip.
        // Stop here: never seed registerState with their useState([]) defaults and call that "loaded."
        console.error('Initial register load failed after retries:', e);
        setLoadFailed(true);
        return;
      }
      const loadedMap = Object.fromEntries(entries);
      // A row typed straight into the Google Sheet by hand (rather than extracted/confirmed through
      // the app) has no way to get the internal "id" every row is otherwise keyed by — nothing in the
      // Sheet UI prompts for one, and there's no sensible value a person could type there anyway. Left
      // blank, EVERY hand-typed row in a tab ends up sharing the exact same id (the empty string), so
      // anything that looks a row up "by id" — the Consumption↔Raw Material matcher chief among them —
      // can no longer tell those rows apart: matching or updating "the" row with that id actually hits
      // all of them at once. Confirmed directly as the cause of real data corruption: a single genuine
      // consumption match got its "consumed" date smeared across every other hand-typed reel sharing
      // that same blank id, and every one of them then looked "already used up" and stopped being
      // offered as a match to anything else — a growing pile of reels silently locked out of matching.
      // Backfilled here, before a single row ever reaches React state or any id-keyed effect, so
      // nothing downstream (the matcher included) ever sees a blank or duplicate id in the first place.
      // Runs on every load but only ever touches rows that actually need it — once a tab's ids are all
      // real and unique, this is a genuine no-op from then on.
      const idBackfilledRegisters = [];
      ID_BACKFILL_REGISTERS.forEach(k => {
        const rows = loadedMap[k];
        if (!Array.isArray(rows) || !rows.length) return;
        const seen = new Set();
        let changed = false;
        const next = rows.map(r => {
          const currentId = (r && r.id) ? String(r.id).trim() : '';
          if (!currentId || seen.has(currentId)) {
            changed = true;
            const freshId = genId();
            seen.add(freshId);
            return { ...r, id: freshId };
          }
          seen.add(currentId);
          return r;
        });
        if (changed) { loadedMap[k] = next; idBackfilledRegisters.push(k); }
      });
      // pushedToSheet migration: every ALREADY-CONFIRMED Production/Customer Dispatch row that predates
      // this flag's existence has no way to say whether it was already pushed to the customer's real
      // Sheet — and a push now only ever sends rows NOT marked pushed (see buildCustomerSheetPayload),
      // since the server no longer compares against the Sheet's content to work that out itself. Left
      // unmarked, EVERY row of a customer's confirmed history would look "new" the moment this code
      // first runs, and the next push would resend and duplicate a customer's entire history in the
      // real Sheet. Defaulted to already-pushed here instead: this app's whole workflow is
      // confirm-then-push, so a row that's already confirmed has almost certainly already been pushed.
      // The one-time cost of that assumption is the opposite, far safer failure mode — a row genuinely
      // confirmed but never actually pushed would just need a manual nudge (edit and re-save it) to be
      // picked up, rather than flooding the Sheet with duplicates.
      ['production', 'customerDispatch'].forEach(k => {
        const rows = loadedMap[k];
        if (!Array.isArray(rows) || !rows.length) return;
        let changed = false;
        const next = rows.map(r => {
          if (r && r.stockConfirmed && r.pushedToSheet === undefined) { changed = true; return { ...r, pushedToSheet: true }; }
          return r;
        });
        if (changed) { loadedMap[k] = next; if (!idBackfilledRegisters.includes(k)) idBackfilledRegisters.push(k); }
      });
      Object.entries(loadedMap).forEach(([k, rows]) => registerSetters[k] && registerSetters[k](rows));
      const specSheetCfg = (loadedMap.daburSpecSheetConfig || [])[0];
      if (specSheetCfg && specSheetCfg.spreadsheetId) {
        setDaburSpecSheetId(specSheetCfg.spreadsheetId);
        setDaburSpecSheetUrlInput(specSheetCfg.spreadsheetId);
      }
      setTrainingExamples(await loadTraining());
      try {
        const r = await window.storage.get(CUSTOMER_MAPPING_KEY, false);
        if (r && r.value) setCustomerMapping(JSON.parse(r.value));
        else await window.storage.set(CUSTOMER_MAPPING_KEY, JSON.stringify(DEFAULT_CUSTOMER_MAPPING), false);
      } catch (e) { /* keep defaults */ }
      try {
        const r2 = await window.storage.get(CATALOG_KEY, false);
        if (r2 && r2.value) setProductCatalog(JSON.parse(r2.value));
        else await window.storage.set(CATALOG_KEY, JSON.stringify(DEFAULT_PRODUCT_CATALOG), false);
      } catch (e) { /* keep defaults */ }
      try {
        const r3 = await window.storage.get(CUSTOMER_SHEET_IDS_KEY, false);
        if (r3 && r3.value) setCustomerSheetIds(JSON.parse(r3.value));
      } catch (e) { /* keep empty — nothing pushed yet */ }
      try {
        const r5 = await window.storage.get(ABBREVIATIONS_KEY, false);
        if (r5 && r5.value) setAbbreviations(JSON.parse(r5.value));
      } catch (e) { /* keep empty — none taught yet */ }
      try {
        const r6 = await window.storage.get(CUSTOMER_NAME_ALIASES_KEY, false);
        if (r6 && r6.value) setCustomerNameAliases(JSON.parse(r6.value));
      } catch (e) { /* keep empty — none taught yet */ }
      try {
        const r4 = await fetch('/api/service-account-email', { credentials: 'include' });
        if (r4.ok) { const j = await r4.json(); setServiceAccountEmail(j.email || ''); }
      } catch (e) { /* shown as blank below; the per-error messages still work without this */ }
      setLoaded(true);
      // Write the freshly-assigned ids back to the Sheet itself, so they're permanent from here on —
      // not just patched in this one browser tab's local state. `persist` is declared further down in
      // this same component; safe to reference here because this callback doesn't actually run until
      // well after the whole component body (persist included) has finished executing for this render.
      idBackfilledRegisters.forEach(k => persist(k, loadedMap[k]));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Google Sheets allows only 60 write requests/minute per user (300/minute per project — see
  // https://developers.google.com/workspace/sheets/api/limits). Saving on every single keystroke or
  // row edit blows through that almost immediately — e.g. clicking "Confirm all" on a batch of
  // pending stock rows used to fire one full-register rewrite PER ROW. This debounces every save: an
  // edit schedules a write ~1.5s in the future, and each further edit to the same thing within that
  // window just reschedules it, so a whole burst of edits collapses into exactly one network write
  // of the latest state. flushPendingSaves forces any still-pending writes out immediately when the
  // tab is about to be hidden or closed, so a save scheduled just before that isn't silently lost.
  const SAVE_DEBOUNCE_MS = 1500;
  const saveTimerRef = useRef({});
  const pendingSaveRef = useRef({});
  const retryTimeoutRef = useRef({});
  // A confirmed row shows in the app's local state the instant it's confirmed — completely
  // independent of whether the actual write to the Sheet succeeds. Without this, a save that failed
  // (a network blip, the session briefly expiring, the server waking up from idle, a Sheets API
  // hiccup) used to just vanish: the row LOOKED saved forever, right there in the register, while the
  // Sheet itself never received it, with nothing anywhere to say a save had failed. Confirmed directly
  // as a real, reproducible failure mode — a Customer Dispatch row visible in the app, permanently
  // absent from the actual Sheet. attemptSave retries automatically a couple of times first (most
  // failures here are transient and clear within seconds); only after those also fail does it surface
  // a persistent, named banner with a manual Retry button — see saveFailures below.
  const [saveFailures, setSaveFailures] = useState({}); // { [key]: { message } }
  const attemptSave = useCallback(async (key, fn, attempt = 0) => {
    try {
      await fn();
      setSaveFailures(prev => { if (!(key in prev)) return prev; const next = { ...prev }; delete next[key]; return next; });
    } catch (e) {
      console.error(`Save failed for ${key} (attempt ${attempt + 1}):`, e);
      if (attempt < 2) {
        retryTimeoutRef.current[key] = setTimeout(() => attemptSave(key, fn, attempt + 1), 3000 * (attempt + 1));
        return;
      }
      setSaveFailures(prev => ({ ...prev, [key]: { message: e.message || 'Unknown error', retry: () => attemptSave(key, fn, 0) } }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const scheduleSave = useCallback((key, fn) => {
    pendingSaveRef.current[key] = fn;
    if (saveTimerRef.current[key]) clearTimeout(saveTimerRef.current[key]);
    if (retryTimeoutRef.current[key]) { clearTimeout(retryTimeoutRef.current[key]); delete retryTimeoutRef.current[key]; }
    // A fresh edit supersedes any old failure banner for this key — the upcoming save already carries
    // whatever was in the failed one (persist always writes the FULL current array, never a partial
    // diff), so there's nothing left for that stale banner to warn about once this one lands.
    setSaveFailures(prev => { if (!(key in prev)) return prev; const next = { ...prev }; delete next[key]; return next; });
    saveTimerRef.current[key] = setTimeout(() => {
      delete saveTimerRef.current[key];
      const run = pendingSaveRef.current[key];
      delete pendingSaveRef.current[key];
      if (run) attemptSave(key, run);
    }, SAVE_DEBOUNCE_MS);
  }, [attemptSave]);
  const flushPendingSaves = useCallback(() => {
    Object.values(saveTimerRef.current).forEach(t => clearTimeout(t));
    saveTimerRef.current = {};
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = {};
    Object.entries(pending).forEach(([key, run]) => attemptSave(key, run));
  }, [attemptSave]);
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushPendingSaves(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flushPendingSaves);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flushPendingSaves);
    };
  }, [flushPendingSaves]);
  const persist = useCallback((registerKey, rows) => {
    scheduleSave(`register:${registerKey}`, () => saveRegister(STORAGE_KEYS[registerKey], rows));
  }, [scheduleSave]);
  // Extra safety for AUTOMATIC background writes specifically — effects that recompute and save
  // without the person having clicked or typed anything (the date/number normalize sweep, the raw-
  // material duplicate-reel merge, the consumption↔raw-material matcher). Those all depend on a
  // register's state and re-fire whenever it changes, in every open tab. A tab that's been sitting
  // open a while can end up with a stale, incomplete local copy of a register if something was added
  // to it from a DIFFERENT tab/session in the meantime — and since a save always overwrites that
  // register's ENTIRE Sheet tab (never a partial diff), a stale tab's next automatic write would
  // silently erase that newer row. Confirmed as the actual cause of real data loss (a Production row
  // and a Customer Dispatch row both vanished from the Sheet while still showing in a different tab's
  // local state).
  //
  // Re-reads the server's CURRENT row count immediately before writing and compares it against
  // `rowsBeforeChange` — the array this computation actually STARTED from, e.g. rawMaterialIn as it
  // was when the merge/match effect ran — NOT `rowsToWrite`, the (possibly intentionally smaller,
  // for a duplicate merge, or intentionally larger, for a new leftover row) result. Comparing against
  // the result would block every legitimate merge too, since consolidating duplicates is SUPPOSED to
  // write fewer rows than are currently on the server. Comparing against the starting point instead
  // asks the right question: "has the server grown since this tab last saw it?" — if the server
  // already has MORE rows than this computation even started from, this tab is behind, so its own
  // local copy is refreshed from the server instead of writing over it (the effect that called this
  // will naturally recompute against the fresher data on its own).
  //
  // Never used for a person's own direct edit (updateRow/deleteRow/addRows/confirm buttons) — those
  // are always intentional, on data the person is looking at right now; this guard is only for writes
  // that happen without anyone having done anything.
  const persistIfNotStale = useCallback(async (registerKey, rowsBeforeChange, rowsToWrite) => {
    try {
      const serverRows = await loadRegister(STORAGE_KEYS[registerKey]);
      if (serverRows.length > rowsBeforeChange.length) {
        registerSetters[registerKey](serverRows);
        return false;
      }
    } catch (e) { /* if the check itself fails, fall through — don't block a well-intentioned save */ }
    registerSetters[registerKey](rowsToWrite);
    persist(registerKey, rowsToWrite);
    return true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persist]);
  // One-time correction for a specific row the (now-reverted) mirror-reconciliation effect wrongly
  // marked pushedToSheet — reported directly: 2.10.26, "Cream Burst 30g x144 Packet (new)", 3254
  // pieces, genuinely still outstanding, incorrectly hidden by that bug. Self-terminating: once the
  // flag flips back to false the condition below no longer matches, so this becomes a permanent no-op
  // the moment it's done its one job — nothing to remember to remove later.
  useEffect(() => {
    const target = production.find(r =>
      r.pushedToSheet && String(r.date || '').trim() === '2.10.26' &&
      String(r.description || '').trim() === 'Cream Burst 30g x144 Packet (new)' &&
      Number(r.pieces) === 3254
    );
    if (!target) return;
    const next = production.map(r => r.id === target.id ? { ...r, pushedToSheet: false } : r);
    persistIfNotStale('production', production, next);
  }, [production, persistIfNotStale]);
  // Full-resync semantics for ONE customer's slice of the Customer Sheets Mirror: replaces every row
  // this customer already had with the fresh set just read from their real Sheet (at import or push
  // time — see confirmSheetImport/pushCustomerSheetNow), so a block/row renamed or removed for real
  // never lingers as a stale, unfindable-in-real-life search result. A functional update — not a plain
  // `setCustomerSheetsMirror([...customerSheetsMirror.filter(...), ...fresh])` reading the outer
  // closure — for the exact same reason registerAliases needs one: guards against two customers'
  // imports/pushes landing in the same render tick and silently clobbering each other.
  const replaceCustomerMirrorRows = (customer, freshRowsForCustomer) => {
    setCustomerSheetsMirror(prev => {
      const next = [...prev.filter(r => r.customer !== customer), ...(freshRowsForCustomer || []).map(r => ({ id: genId(), customer, ...r }))];
      persist('customerSheetsMirror', next);
      return next;
    });
  };
  // Re-baselines this customer's "how many rows does each real block have" counters to whatever a fresh
  // read of their Sheet just showed — called every time this app actually looks at the real Sheet (a
  // push succeeding, an import/re-sync, or syncFromSheet itself once it's done pulling in whatever was
  // new). This is the ONLY thing syncFromSheet compares a later fresh read against, never the Sheet's
  // row CONTENT — see syncFromSheet for why (the app's own count-based rule, not a content diff).
  const updateKnownCountsFromMirrorRows = (customer, freshMirrorRows) => {
    const counts = new Map(); // `${sheetTab}||${block}` -> { sheetTab, block, count }
    (freshMirrorRows || []).forEach(r => {
      const key = `${r.sheetTab}||${r.block}`;
      const existing = counts.get(key);
      if (existing) existing.count += 1;
      else counts.set(key, { sheetTab: r.sheetTab, block: r.block, count: 1 });
    });
    setCustomerSheetKnownCounts(prev => {
      const next = [
        ...prev.filter(c => c.customer !== customer),
        ...Array.from(counts.values()).map(v => ({ id: genId(), customer, sheetTab: v.sheetTab, block: v.block, count: v.count })),
      ];
      persist('customerSheetKnownCounts', next);
      return next;
    });
  };
  /* -------- Settings: Clear App Data — a UI version of the direct-API wipe used earlier this
     session, so this doesn't need a one-off script every time a clean retest is wanted. Writes go
     out immediately (not through the debounced `persist`/scheduleSave path) since a clear should be
     final the moment it's confirmed, not sit in a 1.5s window where a tab close could drop it.
     Training examples are deliberately NOT clearable here — they improve extraction accuracy rather
     than being test data, same reasoning as when this was first done manually. -------- */
  const CLEAR_GROUPS = [
    { key: 'rawMaterialIn', label: 'Raw Material Register (reels + tukda)', registerKeys: ['rawMaterialIn', 'rawMaterialLeftover'] },
    { key: 'consumption', label: 'Consumption', registerKeys: ['consumption'] },
    { key: 'production', label: 'Production Register', registerKeys: ['production'] },
    { key: 'customerDispatch', label: 'Customer Dispatch Bills', registerKeys: ['customerDispatch'] },
    { key: 'dabur', label: 'Dabur (Specs, PO, Dispatch)', registerKeys: ['daburSpecs', 'daburPO', 'daburDispatch'] },
    { key: 'catalogMapping', label: 'Product Catalog & Customer Mapping', catalogMapping: true },
    { key: 'sheetIds', label: 'Customer Sheet IDs (tracked links to customer sheets — the sheets themselves are untouched)', sheetIds: true },
    { key: 'abbreviations', label: 'Word Abbreviations', abbreviations: true },
  ];
  const [clearSelected, setClearSelected] = useState({});
  const [clearBusy, setClearBusy] = useState(false);
  const [clearMessage, setClearMessage] = useState('');
  const toggleClearGroup = (key) => setClearSelected(prev => ({ ...prev, [key]: !prev[key] }));
  const runClearSelected = async () => {
    const chosen = CLEAR_GROUPS.filter(g => clearSelected[g.key]);
    if (!chosen.length) return;
    // Clearing Consumption always puts back in stock whatever it had consumed — on by default, not an
    // opt-in, since leaving those reels stuck "consumed" forever with the record that explained why now
    // gone is a worse default than reverting them. Only skipped when Raw Material Register is ALSO being
    // cleared in the same run, since there'd be nothing to revert onto. See below for the actual revert
    // logic and its one known limitation (untraceable leftover rows from before leftoverRawMaterialId
    // existed).
    const revertRawMaterial = clearSelected.consumption && !clearSelected.rawMaterialIn;
    const summary = chosen.map(g => g.label).join(', ') + (revertRawMaterial ? ' (and putting the Raw Material reels this data consumed back in stock)' : '');
    if (!window.confirm(`Permanently clear: ${summary}?\n\nThis cannot be undone.`)) return;
    setClearBusy(true); setClearMessage('');
    let untraceableLeftoverNote = '';
    try {
      // Snapshotted BEFORE the loop runs — reverting must read Consumption and Raw Material In exactly
      // as they stood the moment Clear was pressed. Since revertRawMaterial is only ever true when
      // rawMaterialIn ISN'T also in `chosen`, nothing else in this same run touches rawMaterialIn before
      // this reads it, so the outer closure's `rawMaterialIn`/`consumption` are safe to use directly.
      if (revertRawMaterial) {
        const matchedIds = new Set();
        const leftoverIdsToRemove = new Set();
        const untraceableLeftoverRows = [];
        consumption.forEach(r => {
          if (r.matchStatus !== 'matched' || !r.matchedRawMaterialId) return;
          matchedIds.add(r.matchedRawMaterialId);
          if (r.leftoverRawMaterialId) leftoverIdsToRemove.add(r.leftoverRawMaterialId);
          else if (num(r.leftover_weight) > 0) untraceableLeftoverRows.push(r);
        });
        // Un-consumes every reel a cleared row actually matched (traceable via matchedRawMaterialId),
        // and REMOVES (not un-consumes) every leftover row a cleared row spawned — that row only exists
        // because of the match being undone here, so leaving it behind unconsumed would double-count
        // the same physical material as two separate stock entries once the original reel reappears.
        // A matched reel or a spawned leftover can now be in EITHER register — a tukda reel is matched
        // and consumed just like an original one (see the matcher), and a spawned leftover always lands
        // in rawMaterialLeftover regardless of which register the reel it came from lives in — so this
        // is applied to both registers uniformly rather than assuming which one a given id belongs to.
        const revertOneRawMaterialRegister = (rows) => rows
          .filter(r => !leftoverIdsToRemove.has(r.id))
          .map(r => matchedIds.has(r.id) ? { ...r, consumed: '' } : r);
        const nextRawMaterial = revertOneRawMaterialRegister(rawMaterialIn);
        const nextLeftover = revertOneRawMaterialRegister(rawMaterialLeftover);
        registerSetters.rawMaterialIn(nextRawMaterial);
        registerSetters.rawMaterialLeftover(nextLeftover);
        await saveRegister(STORAGE_KEYS.rawMaterialIn, nextRawMaterial);
        await saveRegister(STORAGE_KEYS.rawMaterialLeftover, nextLeftover);
        if (untraceableLeftoverRows.length) {
          const dates = [...new Set(untraceableLeftoverRows.map(r => r.date))].join(', ');
          untraceableLeftoverNote = ` Note: ${untraceableLeftoverRows.length} of the cleared rows had a leftover (Tukda) amount recorded from before this app could trace which Raw Material row it created — those leftover reels are still sitting in the Raw Material Register and were NOT removed automatically. Check entries dated ${dates} there by hand.`;
        }
      }
      for (const g of chosen) {
        if (g.registerKeys) {
          for (const rk of g.registerKeys) {
            registerSetters[rk]([]);
            await saveRegister(STORAGE_KEYS[rk], []);
          }
        } else if (g.catalogMapping) {
          setProductCatalog([]); await window.storage.set(CATALOG_KEY, JSON.stringify([]), false);
          setCustomerMapping([]); await window.storage.set(CUSTOMER_MAPPING_KEY, JSON.stringify([]), false);
        } else if (g.sheetIds) {
          setCustomerSheetIds([]); await window.storage.set(CUSTOMER_SHEET_IDS_KEY, JSON.stringify([]), false);
        } else if (g.abbreviations) {
          setAbbreviations([]); await window.storage.set(ABBREVIATIONS_KEY, JSON.stringify([]), false);
        }
      }
      setClearMessage(`Cleared: ${summary}.${untraceableLeftoverNote}`);
      setClearSelected({});
    } catch (e) {
      setClearMessage(`Something went wrong partway through (${e.message || 'unknown error'}) — check which registers above still show data and retry just those.`);
    } finally {
      setClearBusy(false);
    }
  };
  // --- Google Sheet maintenance (Settings tab): scan every tab in the main Shyam Adarsh sheet and
  // delete a person-confirmed list. Only "internal" tabs (bookkeeping the app needs but that never
  // renders as a table anywhere — training examples, the customer-sheets search mirror) get
  // pre-checked; "unrecognized" tabs are shown but left unchecked, since only a person looking at the
  // actual name can tell whether one is stray clutter or something still needed. See
  // KNOWN_APP_TAB_KEYS/INTERNAL_ONLY_TAB_KEYS in server/lib/sheets.js for how a tab gets labeled.
  const [sheetTabs, setSheetTabs] = useState(null); // null = not scanned yet this session
  const [sheetTabsBusy, setSheetTabsBusy] = useState(false);
  const [sheetTabsMessage, setSheetTabsMessage] = useState('');
  const [tabsToDelete, setTabsToDelete] = useState({});
  const scanSheetTabs = async () => {
    setSheetTabsBusy(true); setSheetTabsMessage('');
    try {
      const res = await fetch('/api/maintenance/tabs', { credentials: 'include' });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const data = await res.json();
      setSheetTabs(data.tabs || []);
      setTabsToDelete(Object.fromEntries((data.tabs || []).filter(t => t.kind === 'internal').map(t => [t.title, true])));
    } catch (e) {
      setSheetTabsMessage(`Couldn't scan the sheet (${e.message || 'unknown error'}).`);
    } finally {
      setSheetTabsBusy(false);
    }
  };
  const toggleTabToDelete = (title) => setTabsToDelete(prev => ({ ...prev, [title]: !prev[title] }));
  const deleteSelectedTabs = async () => {
    const chosen = Object.keys(tabsToDelete).filter(t => tabsToDelete[t]);
    if (!chosen.length) return;
    if (!window.confirm(`Permanently delete these tabs from the Shyam Adarsh sheet:\n\n${chosen.join('\n')}\n\nThis cannot be undone.`)) return;
    setSheetTabsBusy(true); setSheetTabsMessage('');
    try {
      const res = await fetch('/api/maintenance/delete-tabs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ tabNames: chosen }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const data = await res.json();
      setSheetTabsMessage(`Deleted: ${data.deleted.length ? data.deleted.join(', ') : '(none)'}.${data.notFound.length ? ` Already gone: ${data.notFound.join(', ')}.` : ''}`);
      await scanSheetTabs();
    } catch (e) {
      setSheetTabsMessage(`Something went wrong (${e.message || 'unknown error'}).`);
    } finally {
      setSheetTabsBusy(false);
    }
  };
  // --- Date & numeric-format self-healing sweep: normalizeDateToDots/normalizeNumericStr (above) run
  // on every FRESH extraction, but a row that entered a register before a normalizer bug was fixed, or
  // was typed/edited by hand, can still be sitting there in the wrong shape (e.g. "23.07.2026" next to
  // "12.4.26", or "59.50" next to "59.5", in the same register). Runs automatically ONCE, right after
  // this tab's own initial load finishes (dependency is [loaded], not the registers themselves) — NOT
  // on every subsequent register change. This used to depend on every register directly, so it re-ran
  // (and re-persisted, a FULL overwrite of that register's whole tab) after every single edit anywhere
  // in the app — including in a tab that's been sitting open a while with a now-stale, incomplete local
  // copy of a register. If a fresher row had been added to that register from a DIFFERENT tab/session
  // in the meantime, this stale tab's very next edit-triggered normalize pass would silently overwrite
  // the Sheet with its own outdated snapshot, erasing that newer row — confirmed as the likely cause of
  // real data loss (a Production row and a Customer Dispatch row both went missing from the Sheet while
  // still showing in a different tab's local state). Running once at load — using whatever this tab
  // freshly read moments ago, then never again on its own — closes that off; a genuine formatting bug
  // still gets caught the next time ANY tab loads, same as before.
  const NORMALIZE_FIELD_REGISTERS = {
    rawMaterialIn: { date: normalizeDateToDots, size: normalizeNumericStr, gsm: normalizeNumericStr, bf: normalizeNumericStr },
    rawMaterialLeftover: { date: normalizeDateToDots, size: normalizeNumericStr, gsm: normalizeNumericStr, bf: normalizeNumericStr },
    consumption: { date: normalizeDateToDots, size: normalizeNumericStr, gsm: normalizeNumericStr },
    production: { date: normalizeDateToDots },
    customerDispatch: { date: normalizeDateToDots },
    daburPO: { date: normalizeDateToDots, delivery_date: normalizeDateToDots },
    daburDispatch: { date: normalizeDateToDots },
  };
  useEffect(() => {
    if (!loaded) return;
    Object.entries(NORMALIZE_FIELD_REGISTERS).forEach(([registerKey, fieldNormalizers]) => {
      const rows = registerState[registerKey] || [];
      if (!rows.length) return;
      let changed = false;
      const next = rows.map(r => {
        let patched = null;
        Object.entries(fieldNormalizers).forEach(([field, normalize]) => {
          const current = r[field] || '';
          const normalized = normalize(current);
          if (normalized !== current) { patched = patched || { ...r }; patched[field] = normalized; }
        });
        if (patched) changed = true;
        return patched || r;
      });
      if (changed) persistIfNotStale(registerKey, rows, next);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);
  // --- Raw Material Register view: filter dropdowns narrow the per-size tables down to one size
  // and/or one GSM at a time, without summing anything.
  const [rmSizeFilter, setRmSizeFilter] = useState('');
  const [rmGsmFilter, setRmGsmFilter] = useState('');
  const [rmTypeFilter, setRmTypeFilter] = useState(''); // '' | 'reel' | 'tukda'
  const updateRow = (registerKey) => (id, field, value) => {
    registerSetters[registerKey](prev => {
      const next = prev.map(r => r.id === id ? { ...r, [field]: value } : r);
      persist(registerKey, next);
      return next;
    });
  };
  const deleteRow = (registerKey) => (id) => {
    registerSetters[registerKey](prev => {
      const next = prev.filter(r => r.id !== id);
      persist(registerKey, next);
      return next;
    });
  };
  // Bulk version of deleteRow — one state update/one save for the whole set instead of calling
  // deleteRow in a loop (which would fire N separate persists back to back). Used by "Discard all
  // pending" on the Pending Production/Dispatch Review panels.
  const deleteRows = (registerKey) => (ids) => {
    const idSet = new Set(ids);
    registerSetters[registerKey](prev => {
      const next = prev.filter(r => !idSet.has(r.id));
      persist(registerKey, next);
      return next;
    });
  };
  // Every extraction-driven register gets de-duplicated on add — any of them can suffer the same
  // re-photographed-page or overlapping-scan mistake, not just Production/Dispatch. Checked against the
  // CURRENT register via registerState (read from the outer render closure, not a functional-updater
  // `prev` — safe here specifically because addRows is only ever called once per user action, never in
  // a loop the way some other multi-row confirms elsewhere in this app are, so there's no risk of the
  // staleness that pattern would otherwise need guarding against) plus within the new batch itself, so
  // two copies of the same page queued together in one "Confirm all" don't both land either. Returns how
  // many were skipped so the caller can tell the user.
  const DEDUP_REGISTERS = new Set(['rawMaterialIn', 'consumption', 'production', 'customerDispatch', 'daburSpecs', 'daburPO', 'daburDispatch']);
  const addRows = (registerKey, rawRows) => {
    // Strip pre-confirm review metadata (flagged/flagReason) before a row ever reaches the actual
    // register — once a row is confirmed there is no flag anymore, the person just reviewed and
    // accepted it as-is. Carrying these fields forward leaked them into the Sheet itself as permanent
    // extra columns (confirmed directly: an otherwise-empty rawMaterialIn tab already showing
    // "flagged"/"flagReason" as real columns before a single row had even been added). rowDedupKey
    // already ignores both fields when comparing for duplicates, so this doesn't change dedup
    // behavior — it only affects what actually gets persisted.
    const rows = rawRows.map(({ flagged, flagReason, ...rest }) => rest);
    let toAdd = rows;
    let skipped = 0;
    if (DEDUP_REGISTERS.has(registerKey)) {
      const existing = registerState[registerKey] || [];
      const seenInBatch = [];
      toAdd = rows.filter(r => {
        const isDup = existing.some(e => rowsMatchForDedup(registerKey, e, r)) || seenInBatch.some(e => rowsMatchForDedup(registerKey, e, r));
        if (isDup) { skipped++; return false; }
        seenInBatch.push(r);
        return true;
      });
    }
    if (toAdd.length) {
      registerSetters[registerKey](prev => {
        const next = [...prev, ...toAdd];
        persist(registerKey, next);
        return next;
      });
    }
    return skipped;
  };
  // Sidebar is a collapsed icon rail by default, purely so the upload preview (and the review table
  // next to it) has more room to breathe on a laptop-width screen — expands only while the cursor is
  // actually over it (pick a tab, move away, it collapses again) rather than staying open as a lasting
  // preference. Transient render state on purpose, not persisted anywhere: "default" means every load,
  // not "whatever I last had it set to."
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  // Topbar search — replaced the old dedicated "Order Availability Check" tab. Instead of a single
  // party/keyword form scoped to just Production + Dispatch, this is a plain substring search across
  // every flat register PLUS Customer Stock (produced/dispatched/balance by customer+item), so the same
  // box that finds "was this order dispatched" also finds a mill slip, a Dabur PO, anything else.
  const [globalQuery, setGlobalQuery] = useState('');
  /* -------- upload & extract state -------- */
  const [docType, setDocType] = useState(DOCUMENT_TYPES[0].key);
  const [preview, setPreview] = useState(null);
  const [base64Img, setBase64Img] = useState(null);
  const [zoomedImage, setZoomedImage] = useState(null); // full-size lightbox for the upload preview, so tiny handwriting is actually legible
  const [queuedPages, setQueuedPages] = useState([]); // [{id, dataUrl, base64, label}] — one entry per image file, or per PDF page
  const [skippedPages, setSkippedPages] = useState([]); // pages auto-detected as a non-original copy / e-Way Bill — never sent to the API
  const [queuedIndex, setQueuedIndex] = useState(0);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const abortControllerRef = useRef(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [fileResults, setFileResults] = useState([]); // [{id, label, status: pending|extracting|done|error, rows, originalRows, error}]
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const activeConfig = DOCUMENT_TYPES.find(d => d.key === docType);
  const docTypeLabel = (key) => (DOCUMENT_TYPES.find(d => d.key === key) || {}).label || key;
  const isDispatchDocType = docType === 'dispatch_bill' || docType === 'dabur_dispatch';
  // ADDS to whatever's already queued/reviewed instead of wiping it — uploading a second batch (same
  // type or a different one picked from the dropdown first) no longer discards files already extracted
  // and possibly hand-corrected in review but not yet confirmed. Each newly queued page is tagged with
  // the CURRENTLY selected docType at the moment it's added (docTypeKey) — extraction, review columns,
  // and confirming all resolve a page's document-type config from ITS OWN tag from here on, never from
  // whatever happens to be selected in the dropdown by the time extraction/confirm actually runs. See
  // resetUploadState for the explicit "start over" action (the button the person can reach for
  // instead), used only when they actually want to clear everything.
  const handleFiles = async (fileList) => {
    setErrorMsg('');
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const uploadDocTypeKey = docType;
    const startIndex = queuedPages.length;
    setPdfLoading(true);
    try {
      const allPages = [];
      const failedFiles = [];
      for (const file of files) {
        const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
        // One id per UPLOADED FILE (not per page) — shared by every page split out of it. Otherwise-
        // independent per-page extraction (see runExtraction/extractQueue) uses this to find "the
        // other page(s) of THIS SAME document" for a type that needs a later page's fields merged back
        // into an earlier page's row (see isContinuationPage on dabur_pm_spec_cutting) — never mixed
        // across two separately-uploaded files, even two of the exact same document type.
        const fileId = genId();
        try {
          if (isPdf) {
            const pages = await pdfFileToPages(file);
            if (!pages.length) throw new Error('NO_PAGES');
            pages.forEach((p, idx) => allPages.push({
              id: genId(), fileId, dataUrl: p.dataUrl, base64: p.base64, copyLabel: p.copyLabel, docTypeKey: uploadDocTypeKey,
              label: pages.length > 1 ? `${file.name} — page ${idx + 1}` : file.name,
            }));
          } else {
            const { dataUrl, base64 } = await resizeImageToBase64(file);
            allPages.push({ id: genId(), fileId, dataUrl, base64, copyLabel: 'unknown', docTypeKey: uploadDocTypeKey, label: file.name });
          }
        } catch (e) {
          failedFiles.push(file.name);
        }
      }
      if (!allPages.length) throw new Error('NO_READABLE_FILES');
      // For dispatch-bill uploads, a single bill's PDF usually contains 5-6 near-identical copies
      // (Original, Duplicate, Triplicate, Extra, plus e-Way Bill pages) that we only ever want the
      // Original from anyway (see the extraction prompt). Sending every copy to the vision API just
      // to get an empty result back was burning through the rate limit on a single bill — since the
      // PDF has a real text layer, we can tell copies apart for free and skip the API call entirely
      // for ones we're always going to discard. Pages we can't confidently classify (e.g. photographed
      // JPGs with no text layer) stay queued as normal, nothing is silently dropped.
      let toQueue = allPages;
      let toSkip = [];
      if (isDispatchDocType) {
        const original = allPages.filter(p => p.copyLabel === 'original');
        const undetermined = allPages.filter(p => p.copyLabel === 'unknown');
        const nonOriginal = allPages.filter(p => p.copyLabel && !['original', 'unknown'].includes(p.copyLabel));
        // if nothing was confidently detected as the Original, don't skip anything — safer to let
        // extraction run on every page (as before) than to risk silently discarding the real bill
        if (original.length > 0) { toQueue = [...original, ...undetermined]; toSkip = nonOriginal; }
      }
      setQueuedPages(prev => [...prev, ...toQueue]);
      setSkippedPages(prev => [...prev, ...toSkip]);
      setQueuedIndex(startIndex);
      setPreview(toQueue[0].dataUrl);
      setBase64Img(toQueue[0].base64);
      const notes = [];
      if (toSkip.length) notes.push(`Detected and skipped ${toSkip.length} duplicate/e-Way Bill page(s) automatically — no API calls used for those. ${toQueue.length} original page(s) left to extract.`);
      if (failedFiles.length) notes.push(`Couldn't read: ${failedFiles.join(', ')}. If any is a HEIC photo, re-save as JPG/PNG first. The rest loaded fine below.`);
      if (notes.length) setErrorMsg(notes.join(' '));
    } catch (e) {
      setErrorMsg('Could not read any of these files. If they’re HEIC photos from an iPhone, re-save as JPG/PNG first (Settings → Camera → Formats → Most Compatible), or take a screenshot and upload that instead.');
    } finally {
      setPdfLoading(false);
    }
  };
  // Explicit "start over" — clears every queued/skipped/reviewed file and the preview, for when the
  // person genuinely wants a clean slate instead of continuing to add to what's already there.
  const resetUploadState = () => {
    setFileResults([]); setActiveResultIndex(0); setPreview(null); setBase64Img(null);
    setQueuedPages([]); setSkippedPages([]); setQueuedIndex(0); setErrorMsg('');
  };
  const restoreSkippedPage = (id) => {
    setSkippedPages(prev => {
      const page = prev.find(p => p.id === id);
      if (page) setQueuedPages(q => [...q, page]);
      return prev.filter(p => p.id !== id);
    });
  };
  const selectQueuedPage = (idx) => {
    setQueuedIndex(idx);
    setPreview(queuedPages[idx].dataUrl);
    setBase64Img(queuedPages[idx].base64);
    setActiveResultIndex(idx);
  };
  // Detects both textual "rate limit" wording in an error body and a raw 429 status code —
  // some responses phrase it as "rate_limit_error" (underscore, no space) which the old text-only
  // check could miss, which is why dispatch-bill batches (many requests back-to-back) were slipping
  // through as generic failures instead of being treated as rate limits.
  const isRateLimitError = (e) => e?.status === 429 || /rate limit/i.test(e?.message || '') || /EXTRACT_HTTP_429/.test(e?.message || '');
  // See SERVER_ERROR_BACKOFFS_MS above for what these actually are (Render's proxy, not Anthropic).
  const isTransientServerError = (e) => [502, 503, 504].includes(e?.status) || /EXTRACT_HTTP_50[234]/.test(e?.message || '');
  // attempts=3 (was 2): EXTRACT_EMPTY ("no text block in response") shows up occasionally and is a
  // transient API hiccup, not a property of the image — a plain retry usually succeeds. One extra
  // attempt costs little (it's only reached on a genuine failure) and cuts down on files landing in
  // the error state that otherwise just needed a second try, which the person had to trigger by hand.
  const extractWithRetry = async (prompt, base64, signal, attempts = 3) => {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        return await callClaudeExtract(prompt, base64, signal);
      } catch (e) {
        lastErr = e;
        // let the caller handle rate limits/gateway blips with a longer backoff, cancellation with a
        // clean stop — not this quick retry (600ms is nowhere near enough for either of those to clear)
        if (isCancelled(e) || isRateLimitError(e) || isTransientServerError(e)) break;
        if (i < attempts - 1) await sleep(600, signal); // brief pause before retry
      }
    }
    throw lastErr;
  };
  // Runs one extraction, and if it's specifically a rate-limit or transient-server error, waits and
  // retries automatically (growing backoff, on whichever schedule matches the error) before giving up
  // — both are usually gone within seconds to a couple minutes, so a wait-and-retry recovers most of
  // the time without the person having to notice the failure and click retry themselves.
  // onTick fires every second during a wait so the UI can show a live countdown instead of a frozen
  // message, and the whole wait aborts immediately if `signal` is cancelled (the person hit Cancel).
  const extractWithRateLimitBackoff = async (prompt, base64, signal, onWaiting, onTick) => {
    const maxAttempts = Math.max(RATE_LIMIT_BACKOFFS_MS.length, SERVER_ERROR_BACKOFFS_MS.length);
    for (let i = 0; i <= maxAttempts; i++) {
      try {
        return await extractWithRetry(prompt, base64, signal);
      } catch (e) {
        const kind = isRateLimitError(e) ? 'rate_limit' : isTransientServerError(e) ? 'server_error' : null;
        const backoffs = kind === 'rate_limit' ? RATE_LIMIT_BACKOFFS_MS : kind === 'server_error' ? SERVER_ERROR_BACKOFFS_MS : null;
        if (backoffs && i < backoffs.length) {
          const waitMs = e.retryAfterMs && e.retryAfterMs > 0 ? e.retryAfterMs : backoffs[i];
          if (onWaiting) onWaiting(waitMs, i + 1, backoffs.length, kind);
          let remaining = Math.ceil(waitMs / 1000);
          if (onTick) onTick(remaining);
          const tickTimer = setInterval(() => { remaining -= 1; if (onTick) onTick(Math.max(remaining, 0)); }, 1000);
          try {
            await sleep(waitMs, signal);
          } finally {
            clearInterval(tickTimer);
          }
          continue;
        }
        throw e;
      }
    }
  };
  // consumption_sheet-only: that document type's prompt reports "orientation" before reading any row
  // data (see its systemPrompt) because scans from one phone scanning app come in sideways every time
  // — confirmed directly by rendering real uploaded pages, see client/src/App.jsx's rotateBase64Image.
  // Every other document type's raw response never has an "orientation" field, so the check below is a
  // no-op for them. Loops instead of correcting just once (real, directly-captured evidence, 2026-11-20:
  // on one actual upload, the model reported "rotate_cw", got rotated by +90 and re-sent, and STILL came
  // back "upside_down" on that corrected copy — one fixed correction isn't always enough, and the old
  // code gave up right there and used that still-sideways, zero-row result as final). Each pass rotates
  // whatever image was just judged non-upright by the exact delta reported FOR that image — never
  // re-rotates from the original — so a wrong first guess still converges. Capped at
  // MAX_ORIENTATION_ATTEMPTS corrections (3: enough to reach upright from any of the other 3 possible
  // states one 90° turn at a time) so a page the model simply can't judge can't loop forever; whatever
  // the last attempt returned is used as final, same as the old single-retry behavior.
  const MAX_ORIENTATION_ATTEMPTS = 3;
  const maybeCorrectOrientationAndRetry = async (pageConfig, result, base64, prompt, signal, onWaiting, onTick) => {
    if (pageConfig.key !== 'consumption_sheet') return { ...result, base64 };
    let current = result;
    let currentBase64 = base64;
    for (let attempt = 0; attempt < MAX_ORIENTATION_ATTEMPTS; attempt++) {
      const orientation = current.raw && current.raw.orientation;
      const deg = ORIENTATION_TO_ROTATE_DEG[orientation];
      if (!orientation || orientation === 'upright' || !deg) break;
      currentBase64 = await rotateBase64Image(currentBase64, deg);
      current = await extractWithRateLimitBackoff(prompt, currentBase64, signal, onWaiting, onTick);
    }
    return { ...current, base64: currentBase64 };
  };
  // consumption_sheet-only, and only for the specific interior-gap flag (DROPPED_ROW_FLAG_MARKER) —
  // confirmed directly (2026-11-19): the same already-upright page, re-sent unchanged, came back with
  // all 11 real rows the second time after silently dropping 5 of them the first time. That's genuine
  // run-to-run non-determinism in the model, not anything about the image — so a second, fresh attempt
  // on the exact same image is a real fix, not a guess. Never retried for any OTHER flag reason (a
  // scribble, a leftover/weight mismatch) — those reflect something genuinely ambiguous on the page
  // itself, which asking again won't resolve; only a person can. One retry only, same as orientation.
  // The retry is NOT trusted blindly: this same non-determinism means a second attempt can just as
  // easily come back WORSE than the first (drop even more real strips) — confirmed directly as a real
  // complaint, not a hypothetical. So the retry only replaces the original when it actually extracted
  // at least as many rows; a retry that came back thinner is discarded and the original (with its gap
  // flag intact, same as if no retry had run) is kept instead — a person checking by hand is strictly
  // better than silently swapping in a worse result.
  const maybeRetryForDroppedRows = async (pageConfig, result, base64, prompt, signal, onWaiting, onTick) => {
    if (pageConfig.key !== 'consumption_sheet' || result.truncated) return result;
    const shaped = pageConfig.shape(result.raw);
    if (!shaped.some(r => r.flagged && r.flagReason && r.flagReason.includes(DROPPED_ROW_FLAG_MARKER))) return result;
    const retried = await extractWithRateLimitBackoff(prompt, base64, signal, onWaiting, onTick);
    if (retried.truncated) return result;
    const retriedShaped = pageConfig.shape(retried.raw);
    if (retriedShaped.length < shaped.length) return result;
    return { raw: retried.raw, truncated: retried.truncated };
  };
  const cancelExtraction = () => {
    setCancelRequested(true);
    if (abortControllerRef.current) abortControllerRef.current.abort();
  };
  // Shared by the × on a queued thumbnail (one id) and confirming a page/batch (possibly several ids
  // at once) — removes from both the queue and any review results, and re-points the single-file
  // preview at whatever's left so it never shows a page that's already gone.
  const removeQueuedPages = (ids) => {
    const idSet = new Set(ids);
    setQueuedPages(prev => {
      const next = prev.filter(p => !idSet.has(p.id));
      const clampedIdx = Math.max(0, Math.min(queuedIndex, next.length - 1));
      if (next.length) { setPreview(next[clampedIdx].dataUrl); setBase64Img(next[clampedIdx].base64); }
      else { setPreview(null); setBase64Img(null); }
      setQueuedIndex(clampedIdx);
      return next;
    });
    setFileResults(prev => prev.filter(r => !idSet.has(r.id)));
  };
  const removeQueuedPage = (id) => removeQueuedPages([id]);
  // The friendly explanation appends the raw server response (what e.message actually contains, e.g.
  // "EXTRACT_HTTP_429: {...}") so the real diagnostic text is right there to copy over if needed,
  // instead of requiring browser DevTools.
  const retryExhaustedExplainer = (e) => {
    const friendly = isTransientServerError(e)
      ? 'The server hosting this app (Render, not Anthropic) was still unreachable even after automatic retries — usually a brief restart, redeploy, or the service waking back up from being idle. This almost always clears within well under a minute; wait a bit and try again.'
      : 'Still hitting a rate limit even after automatic retries — unusual at normal usage (this app\'s API key gets 1,000 requests/minute). Wait a minute and try again, or check the Anthropic Console for the account this key belongs to.';
    const detail = e && e.message ? String(e.message).slice(0, 300) : '';
    return detail ? `${friendly} (Server said: ${detail})` : friendly;
  };
  // Shared by runExtraction/extractQueue: handles a just-extracted page's raw payload for a document
  // type that supports continuation pages (currently only dabur_pm_spec_cutting — see
  // isContinuationPage/mergeContinuationFields on it). Returns 'merged' or 'unmatched' when this page
  // WAS a continuation and has been fully handled (either way) — the caller must stop immediately
  // rather than also creating this page's own row. Returns false for a page that isn't a continuation
  // at all, telling the caller to proceed normally. The string (not just a boolean) is what lets
  // extractQueue's own end-of-batch summary report what actually happened instead of unconditionally
  // overwriting it — see the real bug this fixed: a continuation page's "merged" confirmation was
  // being set mid-loop via setErrorMsg below, then silently wiped out by extractQueue's own
  // setErrorMsg('') once the whole batch finished successfully, so NOTHING ever visibly told a person
  // their 2-page document's second page had actually been folded in — confirmed directly: a real
  // 2-page upload just "vanished" the second page with no visible trace at all.
  //
  // localIndex: optional, { fileId -> { id, raw } } — passed by extractQueue's loop, which maintains
  // its own always-current accumulator rather than relying on this component's `fileResults` state,
  // since that state is a STALE snapshot for the rest of one loop run no matter how many setFileResults
  // calls already fired within it (same reason extractedThisRunByRegister exists, see its comment).
  // Omitted by runExtraction, where every call is its own fresh invocation after a real render, so the
  // live `fileResults` closure is always current there.
  const tryMergeContinuationPage = (pageConfig, current, raw, truncated, localIndex) => {
    if (!pageConfig.isContinuationPage || !pageConfig.isContinuationPage(raw)) return false;
    // Latest (not just any) matching entry, so a document with MORE than one continuation page (e.g.
    // partition on page 2, a central plate addendum on page 3) keeps folding into the same growing
    // row rather than each one separately racing to find the original page 1.
    const target = localIndex
      ? localIndex[current.fileId]
      : [...fileResults].reverse().find(r =>
          r.id !== current.id && r.fileId === current.fileId && r.docTypeKey === current.docTypeKey &&
          r.status === 'done' && r.raw && String(r.raw.item_code || '').trim()
        );
    if (target) {
      const mergedRaw = pageConfig.mergeContinuationFields(target.raw, raw);
      const mergedRows = pageConfig.shape(mergedRaw);
      setFileResults(prev => prev.map(r => r.id === target.id
        ? { ...r, raw: mergedRaw, rows: mergedRows, originalRows: mergedRows.map(x => ({ ...x })), truncated: r.truncated || truncated }
        : r));
      if (localIndex) localIndex[current.fileId] = { id: target.id, raw: mergedRaw };
      // Deliberately silent on success — per explicit instruction, a clean merge doesn't need to
      // interrupt anyone with a message, red-error-box-styled or otherwise (this shares errorMsg's
      // display with genuine errors, and a successful merge isn't one). The 'unmatched' case below
      // still speaks up, since that one's an actual problem someone needs to notice and act on.
      removeQueuedPages([current.id]);
      return 'merged';
    }
    setErrorMsg('This looks like a continuation page (partition/plate details, no item header) but no matching earlier page from the same upload was found to merge it into — make sure every page of this document is uploaded together, then try again.');
    removeQueuedPages([current.id]);
    return 'unmatched';
  };
  const runExtraction = async () => {
    // Defensive guard against a double-fire (e.g. a fast double-click landing before React re-renders
    // the button's disabled state) — without this, two overlapping calls could each open their own
    // AbortController and fire their own API request for what was visually a single click.
    if (extracting || !base64Img || !queuedPages.length) return;
    const current = queuedPages[queuedIndex];
    // Resolved from the page's OWN tag, not the dropdown's current value — the dropdown may have moved
    // on to a different type since this page was queued (that's the whole point of allowing a mixed
    // queue), and this page must still extract/shape as whatever it actually is.
    const pageConfig = DOCUMENT_TYPES.find(d => d.key === current.docTypeKey) || activeConfig;
    setExtracting(true); setErrorMsg(''); setCancelRequested(false);
    abortControllerRef.current = new AbortController();
    setFileResults(prev => {
      const existing = prev.find(r => r.id === current.id);
      const base = existing || { id: current.id, fileId: current.fileId, label: current.label, docTypeKey: current.docTypeKey, status: 'pending', rows: [], originalRows: [], error: '' };
      const next = prev.some(r => r.id === current.id) ? prev.map(r => r.id === current.id ? { ...base, status: 'extracting' } : r) : [...prev, { ...base, status: 'extracting' }];
      return next;
    });
    setActiveResultIndex(queuedIndex);
    try {
      const basePrompt = pageConfig.systemPrompt.replace('{{PRODUCT_CATALOG}}', buildCatalogText(productCatalog)).replace('{{ABBREVIATIONS}}', buildAbbreviationsText(abbreviations)).replace('{{RECENT_ENTRIES}}', pageConfig.register === 'production' ? buildRecentEntriesText(registerState.production) : '');
      const promptWithTraining = buildPromptWithTraining(basePrompt, trainingExamples[current.docTypeKey]);
      const onWaitingCb = (waitMs, attempt, total, kind) => {
        const label = kind === 'server_error' ? 'Server temporarily unreachable' : 'Rate limit hit';
        setErrorMsg(`${label} — waiting ${Math.round(waitMs / 1000)}s and retrying automatically (attempt ${attempt} of ${total})… Click Cancel below if you'd rather stop.`);
      };
      const onTickCb = (secondsLeft) => {
        setErrorMsg(prevMsg => prevMsg.replace(/waiting \d+s/, `waiting ${secondsLeft}s`));
      };
      const firstResult = await extractWithRateLimitBackoff(promptWithTraining, base64Img, abortControllerRef.current.signal, onWaitingCb, onTickCb);
      const oriented = await maybeCorrectOrientationAndRetry(pageConfig, firstResult, base64Img, promptWithTraining, abortControllerRef.current.signal, onWaitingCb, onTickCb);
      const { raw, truncated } = await maybeRetryForDroppedRows(pageConfig, oriented, oriented.base64, promptWithTraining, abortControllerRef.current.signal, onWaitingCb, onTickCb);
      if (tryMergeContinuationPage(pageConfig, current, raw, truncated)) return;
      // Rows from other pages already extracted (but not yet confirmed) for this SAME register — see
      // flagLikelyReReadDuplicates' comment. fileResults is fresh here (this function call is a fresh
      // closure each time it fires), so this reads whatever's actually sitting in the review queue right
      // now, not a stale snapshot.
      const extraExistingForDedup = fileResults
        .filter(r => r.id !== current.id && (DOCUMENT_TYPES.find(d => d.key === r.docTypeKey) || {}).register === pageConfig.register)
        .flatMap(r => r.rows || []);
      const shapedRows = flagLikelyReReadDuplicates(pageConfig.register, pageConfig.shape(raw), extraExistingForDedup);
      const rows = dropAlreadyConfirmedDuplicates(pageConfig.register, shapedRows, extraExistingForDedup);
      if (!rows.length && !truncated) {
        // A clean, confident "nothing here" result (a duplicate copy, an e-Way Bill page, a non-spec
        // page) needs zero decisions from anyone — it's removed from the queue right away instead of
        // sitting there as a result someone has to notice and manually discard. A TRUNCATED empty
        // result is different — the response may have been cut off before it could produce anything,
        // so that one still needs a person's attention (falls through to the normal 'done' path below).
        // Two different reasons land here, worth telling apart: genuinely nothing extracted at all, vs.
        // everything extracted turned out to already be sitting in the register (a page re-uploaded
        // after new rows were added below already-confirmed ones) — dropAlreadyConfirmedDuplicates
        // removed it above, so shapedRows still has the original count to tell the two apart by.
        setErrorMsg(shapedRows.length
          ? 'Every row on this page was already in the register — nothing new to add, so it was skipped automatically.'
          : 'No data found on this page — it was automatically skipped.');
        removeQueuedPages([current.id]);
      } else {
        if (truncated) setErrorMsg(`Claude's response was cut off before it finished this page — it may have more rows than the ${rows.length} shown below. Check against the original, and use "Re-extract this file" if anything's missing.`);
        else setErrorMsg('');
        setFileResults(prev => prev.map(r => r.id === current.id ? { ...r, status: 'done', rows, originalRows: rows.map(x => ({ ...x })), truncated, raw } : r));
      }
    } catch (e) {
      console.error('Extraction error:', e);
      if (isCancelled(e)) {
        setErrorMsg('Cancelled.');
        setFileResults(prev => prev.map(r => r.id === current.id ? { ...r, status: 'pending', error: '' } : r));
      } else if (isRateLimitError(e) || isTransientServerError(e)) {
        setErrorMsg(retryExhaustedExplainer(e));
        setFileResults(prev => prev.map(r => r.id === current.id ? { ...r, status: 'pending', error: '' } : r));
      } else {
        const msg = e.message || 'unknown error';
        setErrorMsg(`Extraction failed (${msg}). Retried automatically already — try a clearer photo, better lighting, or make sure the whole document fits in frame.`);
        setFileResults(prev => prev.map(r => r.id === current.id ? { ...r, status: 'error', error: msg } : r));
      }
    } finally {
      setExtracting(false);
      abortControllerRef.current = null;
    }
  };
  const extractQueue = async (targets) => {
    setExtracting(true); setErrorMsg(''); setCancelRequested(false);
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;
    const gapMs = BATCH_REQUEST_GAP_MS;
    let anySucceeded = false;
    let anyTruncated = false;
    let haltedForRetry = false;
    let lastHaltError = null;
    let cancelled = false;
    let continuationMerges = 0;
    let continuationUnmatched = 0;
    // Rows extracted so far in THIS SAME batch run, per register — fileResults (component state) is a
    // stale snapshot for the rest of this loop no matter how many setFileResults calls already fired,
    // since this whole function is one continuous execution, not a fresh render per target. Without this
    // local accumulator, two pages in one "Extract all" both capturing the same physical entries (new
    // rows added below old ones on the same sheet, whole page rephotographed) would each check dedup
    // against an "existing" set that has neither of them — see flagLikelyReReadDuplicates' comment.
    const extractedThisRunByRegister = {};
    // See tryMergeContinuationPage's own comment for why this has to be a local accumulator rather than
    // reading fileResults directly: within this one loop run, a page's primary row may have been
    // produced just one or two iterations ago, and this component's own fileResults state hasn't
    // caught up to that setFileResults call yet by the time a later continuation page needs to find it.
    const continuationIndexByFileId = {};
    for (let t = 0; t < targets.length; t++) {
      const p = targets[t];
      // skip files that were removed from the queue mid-batch (e.g. via the × on a thumbnail)
      if (!queuedPages.some(q => q.id === p.id)) continue;
      // Resolved PER TARGET, not once for the whole batch — a mixed queue (say, mill slips queued
      // alongside consumption reports) needs each page extracted with its own prompt/shape, not
      // whichever type happened to be selected when this batch was kicked off.
      const pageConfig = DOCUMENT_TYPES.find(d => d.key === p.docTypeKey) || activeConfig;
      const basePrompt = pageConfig.systemPrompt.replace('{{PRODUCT_CATALOG}}', buildCatalogText(productCatalog)).replace('{{ABBREVIATIONS}}', buildAbbreviationsText(abbreviations)).replace('{{RECENT_ENTRIES}}', pageConfig.register === 'production' ? buildRecentEntriesText(registerState.production) : '');
      const promptWithTraining = buildPromptWithTraining(basePrompt, trainingExamples[p.docTypeKey]);
      try {
        // small pacing gap between requests (skip before the very first one) so a big multi-copy
        // dispatch-bill upload doesn't fire a literal burst of requests in the same instant.
        if (t > 0) await sleep(gapMs, signal);
      } catch (e) { cancelled = true; break; }
      setFileResults(prev => prev.map(r => r.id === p.id ? { ...r, status: 'extracting' } : r));
      try {
        const onWaitingCb = (waitMs, attempt, total, kind) => {
          const label = kind === 'server_error' ? `Server temporarily unreachable while extracting "${p.label}"` : `Rate limit hit on "${p.label}"`;
          setErrorMsg(`${label} — waiting ${Math.round(waitMs / 1000)}s and retrying automatically (attempt ${attempt} of ${total})… Click Cancel below if you'd rather stop.`);
        };
        const onTickCb = (secondsLeft) => {
          setErrorMsg(prevMsg => prevMsg.replace(/waiting \d+s/, `waiting ${secondsLeft}s`));
        };
        const firstResult = await extractWithRateLimitBackoff(promptWithTraining, p.base64, signal, onWaitingCb, onTickCb);
        const oriented = await maybeCorrectOrientationAndRetry(pageConfig, firstResult, p.base64, promptWithTraining, signal, onWaitingCb, onTickCb);
        const { raw, truncated } = await maybeRetryForDroppedRows(pageConfig, oriented, oriented.base64, promptWithTraining, signal, onWaitingCb, onTickCb);
        const continuationResult = tryMergeContinuationPage(pageConfig, p, raw, truncated, continuationIndexByFileId);
        if (continuationResult) {
          anySucceeded = true;
          if (truncated) anyTruncated = true;
          if (continuationResult === 'merged') continuationMerges++; else continuationUnmatched++;
          continue;
        }
        const extraExistingForDedup = extractedThisRunByRegister[pageConfig.register] || [];
        const rows = dropAlreadyConfirmedDuplicates(pageConfig.register, flagLikelyReReadDuplicates(pageConfig.register, pageConfig.shape(raw), extraExistingForDedup), extraExistingForDedup);
        extractedThisRunByRegister[pageConfig.register] = [...extraExistingForDedup, ...rows];
        anySucceeded = true;
        if (!rows.length && !truncated) {
          // Same reasoning as the single-file path (runExtraction): a clean, confident "nothing here"
          // result needs zero decisions from anyone, so it's removed from the queue immediately rather
          // than left sitting there as a result to notice and manually discard. A truncated empty
          // result is kept — the response may have been cut off before producing anything, which does
          // need a person's attention.
          removeQueuedPages([p.id]);
        } else {
          if (truncated) anyTruncated = true;
          setFileResults(prev => prev.map(r => r.id === p.id ? { ...r, status: 'done', rows, originalRows: rows.map(x => ({ ...x })), truncated, raw } : r));
          // Record this as a possible merge target for a LATER continuation page from the same upload
          // (see tryMergeContinuationPage) — only when this type actually supports the feature, and
          // only a genuine primary page (a real item_code), never a page that merely didn't produce
          // rows for some unrelated reason.
          if (pageConfig.isContinuationPage && String(raw.item_code || '').trim()) {
            continuationIndexByFileId[p.fileId] = { id: p.id, raw };
          }
        }
      } catch (e) {
        console.error('Extraction error:', e);
        if (isCancelled(e)) {
          cancelled = true;
          setFileResults(prev => prev.map(r => r.id === p.id ? { ...r, status: 'pending', error: '' } : r));
          break;
        }
        if (isRateLimitError(e) || isTransientServerError(e)) {
          haltedForRetry = true;
          lastHaltError = e;
          setFileResults(prev => prev.map(r => r.id === p.id ? { ...r, status: 'pending', error: '' } : r));
          break; // stop hammering the same wall even after retries — leftover files stay pending, resumable
        }
        setFileResults(prev => prev.map(r => r.id === p.id ? { ...r, status: 'error', error: e.message || 'unknown error' } : r));
      }
    }
    if (cancelled) {
      setErrorMsg('Cancelled — files not yet extracted are still queued below, untouched. Remove any you don\'t want with the × on its thumbnail, or hit "Retry remaining" to pick back up.');
    } else if (haltedForRetry) {
      setErrorMsg(`${retryExhaustedExplainer(lastHaltError)} Anything already extracted in this batch is safe and untouched — use "Retry remaining" below once you're ready to continue.`);
    } else if (!anySucceeded && targets.length) {
      setErrorMsg('Every file in this batch failed to extract. Check your connection and try again, or extract one file at a time to isolate the problem.');
    } else if (anyTruncated) {
      setErrorMsg('One or more files in this batch had a response cut off before it finished the page — they\'re marked below. Check each against the original and use "Re-extract this file" for any that look incomplete.');
    } else if (continuationUnmatched) {
      // The only continuation outcome that still speaks up — a clean merge (continuationMerges) is
      // deliberately silent per explicit instruction (see tryMergeContinuationPage's own comment);
      // this one is a genuine problem someone needs to notice and act on, not just a status update.
      setErrorMsg(`${continuationUnmatched} continuation page${continuationUnmatched === 1 ? '' : 's'} (partition/plate details, no item header) had no matching earlier page from the same upload to merge into — make sure every page of a multi-page document is uploaded together, then try again.${continuationMerges ? ` (${continuationMerges} other continuation page${continuationMerges === 1 ? '' : 's'} merged in fine.)` : ''}`);
    } else {
      setErrorMsg('');
    }
    setExtracting(false);
    abortControllerRef.current = null;
  };
  // Every queued page that still needs extracting: no result yet at all (just appended to a batch
  // that's already partway through review), or a previous attempt left it pending/error. Deliberately
  // never includes an already-'done' page — shared by "Extract all"/"Retry remaining" so either one
  // can be used to keep going after adding more files without re-running (and re-billing) anything
  // already extracted, and without wiping rows a person may have already hand-corrected in review.
  const pagesNeedingExtraction = () => queuedPages.filter(p => {
    const r = fileResults.find(fr => fr.id === p.id);
    return !r || r.status === 'pending' || r.status === 'error';
  });
  // extractQueue only ever UPDATES an existing fileResults entry (see its setFileResults(prev =>
  // prev.map(...)) calls) — it can't create one for a page that's never had a result at all, which is
  // exactly the state a freshly-appended page is in. This creates that starting entry first, without
  // touching any page that already has one (done, pending, or error).
  const ensureResultEntries = (targets) => {
    setFileResults(prev => {
      const existingIds = new Set(prev.map(r => r.id));
      const missing = targets.filter(p => !existingIds.has(p.id))
        .map(p => ({ id: p.id, fileId: p.fileId, label: p.label, docTypeKey: p.docTypeKey, status: 'pending', rows: [], originalRows: [], error: '' }));
      return missing.length ? [...prev, ...missing] : prev;
    });
  };
  // Backs both "Extract all N" (upload panel) and "Retry remaining" (review panel) — same operation,
  // just reachable from two different points in the flow.
  const runExtractionAllQueued = async () => {
    if (extracting || !queuedPages.length) return;
    const targets = pagesNeedingExtraction();
    if (!targets.length) return;
    ensureResultEntries(targets);
    await extractQueue(targets);
  };
  const runExtractionRemaining = runExtractionAllQueued;
  // Re-runs extraction for ONE already-"done" file — the response to being told a page's response was
  // cut off (page.truncated) is to just try again, since a fresh request isn't guaranteed to hit the
  // same wall a second time. Resets that file back to 'pending' first (clearing its old rows/truncated
  // flag) rather than appending to what's already there, so a second cut-off attempt can't leave stale
  // rows from the first mixed in with a fresh partial result.
  const reextractFile = async (id) => {
    if (extracting) return;
    const page = queuedPages.find(p => p.id === id);
    if (!page) return;
    setFileResults(prev => prev.map(r => r.id === id ? { ...r, status: 'pending', rows: [], originalRows: [], error: '', truncated: false } : r));
    await extractQueue([page]);
  };
  // Walks the ORIGINAL rows (not the final ones) specifically so a row deleted entirely during review
  // — e.g. a blank pre-ruled line the model hallucinated a row for — still gets picked up as a lesson
  // (recorded as {after: null}, see buildPromptWithTraining), not just rows that survived with an
  // edited field. Previously only field-level edits were recorded, so "delete the junk rows and
  // confirm" taught the model nothing and the same blank rows kept coming back on the next upload.
  // docTypeKey is the CONFIRMED page's own tag, not necessarily the currently-selected dropdown value
  // — a correction made while reviewing a mill-slip page must be recorded as a mill-slip lesson even
  // if the dropdown has since moved on to a different document type.
  const recordCorrections = (docTypeKey, originalRows, finalRows) => {
    if (!originalRows || !originalRows.length) return;
    const corrections = [];
    const finalById = new Map(finalRows.map(r => [r.id, r]));
    originalRows.forEach(orig => {
      const { id: _oi, ...beforeClean } = orig;
      const row = finalById.get(orig.id);
      if (!row) { corrections.push({ before: beforeClean, after: null }); return; }
      const changed = Object.keys(row).some(k => k !== 'id' && String(orig[k] ?? '') !== String(row[k] ?? ''));
      if (changed) {
        const { id: _i2, ...afterClean } = row;
        corrections.push({ before: beforeClean, after: afterClean });
      }
    });
    if (!corrections.length) return;
    setTrainingExamples(prev => {
      const list = [...(prev[docTypeKey] || []), ...corrections].slice(-MAX_EXAMPLES_STORED);
      const next = { ...prev, [docTypeKey]: list };
      saveTraining(next);
      return next;
    });
  };
  const clearTrainingForType = () => {
    setTrainingExamples(prev => {
      const next = { ...prev };
      delete next[docType];
      saveTraining(next);
      return next;
    });
  };
  // Saves the linked external cutting-spec sheet — parses whatever was pasted (a full URL or a bare
  // ID) down to just the ID, which is all the backend actually needs.
  const saveDaburSpecSheetUrl = async () => {
    const id = parseSheetIdFromUrl(daburSpecSheetUrlInput);
    if (!id) { setDaburSpecSheetSaveMsg('That doesn\'t look like a Google Sheet URL or ID — paste the link from the address bar (or Share → Copy link).'); return; }
    setDaburSpecSheetId(id);
    setDaburSpecSheetUrlInput(id);
    await saveRegister(STORAGE_KEYS.daburSpecSheetConfig, [{ spreadsheetId: id }]);
    setDaburSpecSheetSaveMsg('Saved — confirmed "Dabur PM Spec (cutting sheet)" extractions will push here automatically from now on.');
  };
  // Appends confirmed cutting-spec rows straight to the linked external sheet — happens automatically
  // as part of confirming (no separate push step/button), per how this feature was asked for. A row
  // whose Item Code already exists in that sheet is skipped there (server-side dedup, separate from
  // the LOCAL exact-duplicate dedup addRows already did against the shared daburSpecs register) —
  // reported back so it's not silent.
  const pushDaburSpecRowsExternally = async (rows) => {
    if (!daburSpecSheetId || !rows.length) return;
    setDaburSpecPushMsg('Pushing to the linked sheet…');
    try {
      const res = await fetch('/api/dabur-spec-sheet/push', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ spreadsheetId: daburSpecSheetId, rows }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setDaburSpecPushMsg(`Saved locally, but couldn't push to the linked sheet: ${data.error || `HTTP ${res.status}`}`); return; }
      const parts = [];
      if (data.added) parts.push(`${data.added} row${data.added === 1 ? '' : 's'} added`);
      if (data.skipped) parts.push(`${data.skipped} skipped — Item Code already there`);
      setDaburSpecPushMsg(parts.length ? `Pushed to the linked sheet: ${parts.join(', ')}.` : 'Nothing new to push — every row was already in the linked sheet.');
    } catch (e) {
      setDaburSpecPushMsg(`Saved locally, but couldn't reach the linked sheet: ${e.message || 'unknown error'}`);
    }
  };
  const confirmPage = (idx) => {
    const page = fileResults[idx];
    if (!page || !page.rows.length) return;
    const pageConfig = DOCUMENT_TYPES.find(d => d.key === page.docTypeKey) || activeConfig;
    recordCorrections(page.docTypeKey, page.originalRows, page.rows);
    const skipped = addRows(pageConfig.register, page.rows);
    // Clears the queued page too, not just the review result — otherwise a confirmed page's thumbnail
    // stays in the queue with no result attached, and a later "Extract all"/"Retry remaining" would
    // pointlessly re-extract (and re-attempt adding, though dedup would catch it) a page that's
    // already safely in the register.
    removeQueuedPages([page.id]);
    // Keyed off the DOCUMENT TYPE, not the register — the cutting-sheet and reference-notes types now
    // share the same daburSpecs register, so register alone can't distinguish which rows should also
    // go to the external sheet.
    if (page.docTypeKey === 'dabur_pm_spec_cutting') pushDaburSpecRowsExternally(page.rows);
    if (skipped) window.alert(`${skipped} row${skipped === 1 ? '' : 's'} exactly matched one already in the register and ${skipped === 1 ? "wasn't" : "weren't"} added again — looks like this page (or part of it) was uploaded before.`);
  };
  const confirmAllPages = () => {
    const allDonePages = fileResults.filter(r => r.status === 'done' && r.rows.length);
    if (!allDonePages.length) return;
    // A page carrying a flag — the disagreeing-numbers likely-duplicate warning, or any other
    // extraction-uncertainty flag — is EXCLUDED from the bulk path entirely, not just visually
    // highlighted. Flagging alone doesn't stop anything from reaching the register if the only thing
    // standing between it and "Confirm all" is a color a person might not have actually looked at —
    // confirmed directly as a real gap: this used to bulk-confirm every done page regardless of flags.
    // A held-back page stays in the queue, visible and selectable, so it still needs its own individual
    // "Confirm this page" click — the same moment the flag's warning banner is right there to see.
    const donePages = allDonePages.filter(p => !p.rows.some(r => r.flagged));
    const heldBackPages = allDonePages.filter(p => p.rows.some(r => r.flagged));
    if (!donePages.length) {
      if (heldBackPages.length) window.alert(`${heldBackPages.length} page${heldBackPages.length === 1 ? '' : 's'} still need${heldBackPages.length === 1 ? 's' : ''} individual review — every completed page has a flagged row on it. Open each one and confirm it separately once you've checked the flag.`);
      return;
    }
    donePages.forEach(page => recordCorrections(page.docTypeKey, page.originalRows, page.rows));
    // Grouped by register, not lumped under one type — a batch can now legitimately mix document
    // types (e.g. mill slips queued alongside consumption reports), and each register's rows need to
    // land under its own key rather than all under whichever type happens to be selected right now.
    const rowsByRegister = {};
    donePages.forEach(page => {
      const pageConfig = DOCUMENT_TYPES.find(d => d.key === page.docTypeKey) || activeConfig;
      (rowsByRegister[pageConfig.register] = rowsByRegister[pageConfig.register] || []).push(...page.rows);
    });
    let totalSkipped = 0;
    Object.entries(rowsByRegister).forEach(([register, rows]) => { totalSkipped += addRows(register, rows); });
    // Keyed off the DOCUMENT TYPE, not the register — see confirmPage's identical note.
    const cuttingSheetRows = donePages.filter(p => p.docTypeKey === 'dabur_pm_spec_cutting').flatMap(p => p.rows);
    if (cuttingSheetRows.length) pushDaburSpecRowsExternally(cuttingSheetRows);
    // Only the pages just confirmed drop out of the queue/results — anything still pending, mid-
    // extraction, errored, or held back for a flag stays put, since "confirm all completed" was never
    // meant to also discard or silently push through whatever hadn't finished or hadn't been checked.
    removeQueuedPages(donePages.map(p => p.id));
    const notes = [];
    if (totalSkipped) notes.push(`${totalSkipped} row${totalSkipped === 1 ? '' : 's'} exactly matched one already in the register and ${totalSkipped === 1 ? "wasn't" : "weren't"} added again — looks like a page (or part of it) was uploaded before.`);
    if (heldBackPages.length) notes.push(`${heldBackPages.length} page${heldBackPages.length === 1 ? '' : 's'} skipped here — flagged for a possible issue, still waiting in the queue for you to check and confirm individually.`);
    if (notes.length) window.alert(notes.join(' '));
  };
  const discardPage = (idx) => {
    setFileResults(prev => prev.filter((_, i) => i !== idx));
    setActiveResultIndex(prev => Math.max(0, Math.min(prev, fileResults.length - 2)));
  };
  const discardAllPages = () => { setFileResults([]); setActiveResultIndex(0); };
  // Editing a flagged row's cell IS the review the flag was asking for — confirmed directly as a real
  // bug: correcting a flagged value left the row still marked flagged, which kept excluding that whole
  // page from "Confirm all" (see confirmAllPages/cleanDoneCount) even after the person had already
  // fixed it, with no way to bulk-confirm it short of re-uploading. Clears flagged/flagReason on
  // WHICHEVER row is being edited, regardless of which field — the flag isn't tied to one specific
  // column (flagReason is a free-text note, not a per-column marker), so any edit to that row is
  // treated as the person having looked at and addressed it.
  const updateReviewCell = (pageIdx, rowId, field, value) => {
    setFileResults(prev => prev.map((page, i) => i !== pageIdx ? page : { ...page, rows: page.rows.map(r => r.id === rowId ? { ...r, [field]: value, flagged: false, flagReason: '' } : r) }));
  };
  const deleteReviewRow = (pageIdx, rowId) => {
    setFileResults(prev => prev.map((page, i) => i !== pageIdx ? page : { ...page, rows: page.rows.filter(r => r.id !== rowId) }));
  };
  /* -------- raw material balance -------- */
  const balanceRows = (() => {
    const map = {};
    // weight_consumed on a consumption row is the REEL'S OWN total weight, not an amount used up — a
    // partially-used reel counts its FULL weight here, with the un-used remainder re-entering stock as
    // its own leftover row (below) rather than being subtracted here. So weight_in has to include both
    // registers too, or a leftover reel's weight would only ever get subtracted (via its source reel
    // counting as fully consumed) and never added back — this mirrors exactly how it worked before
    // tukda reels had their own register, when a leftover row was still just another rawMaterialIn row.
    [...rawMaterialIn, ...rawMaterialLeftover].forEach(r => {
      const key = `${(r.size || '').trim()}|${(r.gsm || '').trim()}`;
      if (!map[key]) map[key] = { id: key, size: r.size, gsm: r.gsm, weight_in: 0, weight_consumed: 0 };
      map[key].weight_in += num(r.weight_kg);
    });
    consumption.forEach(c => {
      const key = `${(c.size || '').trim()}|${(c.gsm || '').trim()}`;
      if (!map[key]) map[key] = { id: key, size: c.size, gsm: c.gsm, weight_in: 0, weight_consumed: 0 };
      map[key].weight_consumed += num(c.weight_consumed);
    });
    return Object.values(map).map(v => ({ ...v, balance: v.weight_in - v.weight_consumed }));
  })();
  // One group per distinct size, exactly as the physical register book itself is organized (each
  // size gets its own page). Deliberately NOT summed the way balanceRows above is — every individual
  // mill-slip/leftover line item stays its own row; grouping only changes which table it's displayed
  // in, never the data itself. Row order within a group is left to EditableTable's own date sort (its
  // default), rather than sorted here too, to avoid sorting the same rows twice. Excludes consumed
  // rows — this is "what's still in stock," not the full history; the underlying registers (and their
  // Sheet tabs) still have every row forever, this view just doesn't show them. Combines both
  // registers, each row tagged with which one it came from (`_stockType`), so a size's stock always
  // reads as one pool split by type, not two disconnected views.
  const rawMaterialBySize = (() => {
    const groups = {};
    const combined = [
      ...rawMaterialIn.filter(r => !r.consumed).map(r => ({ ...r, _stockType: 'reel' })),
      ...rawMaterialLeftover.filter(r => !r.consumed).map(r => ({ ...r, _stockType: 'tukda' })),
    ];
    combined.forEach(r => {
      const raw = (r.size || '').trim();
      const n = parseFloat(raw);
      // Collapse an all-zero decimal tail ("62.00" -> "62") so it groups with plain "62" instead of
      // splitting into its own table — String(Number(...)) drops trailing zeros but keeps a real
      // fraction intact ("56.50" -> "56.5"), so nothing here ever changes the actual size value.
      const size = raw ? (Number.isNaN(n) ? raw : String(n)) : '(no size)';
      (groups[size] = groups[size] || []).push(r);
    });
    return Object.entries(groups)
      .map(([size, rows]) => ({ size, rows }))
      .sort((a, b) => {
        const na = parseFloat(a.size), nb = parseFloat(b.size);
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
        return a.size.localeCompare(b.size, undefined, { numeric: true });
      });
  })();
  // Distinct GSM values present among UNCONSUMED stock (both registers), for the filter dropdown below
  // — sorted numerically the same way sizes are, so "100" doesn't land before "62" the way a plain
  // string sort would.
  const rawMaterialGsmOptions = Array.from(new Set([
    ...rawMaterialIn.filter(r => !r.consumed).map(r => (r.gsm || '').trim()),
    ...rawMaterialLeftover.filter(r => !r.consumed).map(r => (r.gsm || '').trim()),
  ].filter(Boolean)))
    .sort((a, b) => {
      const na = parseFloat(a), nb = parseFloat(b);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return a.localeCompare(b, undefined, { numeric: true });
    });
  // Narrows the per-size tables down to just the selected size and/or GSM, without summing or hiding
  // anything else. reelCount/tukdaCount are captured here — after size+GSM narrowing but BEFORE the
  // type filter below — so the group header can always show both counts regardless of which type is
  // currently filtered to.
  const rawMaterialGroupsBySizeGsm = rawMaterialBySize
    .filter(g => !rmSizeFilter || g.size === rmSizeFilter)
    .map(g => ({ ...g, rows: rmGsmFilter ? g.rows.filter(r => (r.gsm || '').trim() === rmGsmFilter) : g.rows }))
    .filter(g => g.rows.length > 0)
    .map(g => ({
      ...g,
      reelCount: g.rows.filter(r => r._stockType === 'reel').length,
      tukdaCount: g.rows.filter(r => r._stockType === 'tukda').length,
    }));
  // Type filter narrows which rows actually list below the header — the header's own counts above
  // stay unaffected by it, so switching the filter never hides "how many of the other type are here."
  const rawMaterialGroupsFiltered = rawMaterialGroupsBySizeGsm
    .map(g => ({ ...g, rows: rmTypeFilter ? g.rows.filter(r => r._stockType === rmTypeFilter) : g.rows }))
    .filter(g => g.rows.length > 0);
  // --- Raw Material In duplicate-reel merge: rowDedupKey (via addRows) only stops a NEW row from
  // being added on top of an identical EXISTING one — it can't undo damage from before a date/number
  // normalizer bug was fixed, when the same physical reel got written twice under two different-
  // looking strings that only became identical after normalization (confirmed directly: a
  // "24.7.26"/"24/Jul/2026" pair for the same reel, invisible to the date-format bug that let it
  // through, only converges once the format fix above runs). Self-healing merge, not a one-time
  // cleanup: groups by every real identity field EXCEPT `consumed` — a genuine duplicate reel can have
  // one copy marked consumed and the other not (that's the bug itself, not a reason to treat them as
  // two different reels) — and collapses each group down to ONE row, preferring whichever copy
  // already has `consumed` set (the more complete, more recently-confirmed information) over a still-
  // unconsumed copy. Runs off the same `rawMaterialIn` the format-normalize effect above also writes
  // to, so a pair that needs BOTH a format fix and a merge resolves automatically over two passes —
  // no ordering dependency between the two effects to get right.
  useEffect(() => {
    if (rawMaterialIn.length < 2) return;
    const groups = new Map();
    rawMaterialIn.forEach(r => {
      const key = Object.keys(r)
        .filter(k => !['id', 'consumed', 'stockConfirmed', 'confirmedCustomer', 'flagged', 'flagReason'].includes(k))
        .sort()
        .map(k => `${k}=${String(r[k] ?? '').trim().toLowerCase()}`)
        .join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    });
    let mergedAny = false;
    const next = [];
    groups.forEach(rowsInGroup => {
      if (rowsInGroup.length === 1) { next.push(rowsInGroup[0]); return; }
      mergedAny = true;
      next.push(rowsInGroup.find(r => r.consumed) || rowsInGroup[0]);
    });
    if (mergedAny) persistIfNotStale('rawMaterialIn', rawMaterialIn, next);
  }, [rawMaterialIn]);
  // One-time migration for every leftover row spawned BEFORE rawMaterialLeftover existed as its own
  // register: back then, a spawned leftover just re-entered rawMaterialIn indistinguishable from a
  // real mill reel — but it's still traceable, because the consumption row that spawned it recorded
  // the spawned row's id as leftoverRawMaterialId (see the matcher below). Moves any rawMaterialIn row
  // whose id shows up as SOME consumption row's leftoverRawMaterialId into rawMaterialLeftover,
  // preserving it exactly (including its own `consumed` status, if it's since been used up itself).
  // Self-healing like the merge above: converges to a no-op once nothing is left to move, so it's safe
  // to leave running rather than gating it to run only once.
  useEffect(() => {
    const leftoverIds = new Set(consumption.map(r => r.leftoverRawMaterialId).filter(Boolean));
    if (!leftoverIds.size) return;
    const toMove = rawMaterialIn.filter(r => leftoverIds.has(r.id));
    if (!toMove.length) return;
    const nextRawMaterial = rawMaterialIn.filter(r => !leftoverIds.has(r.id));
    const nextLeftover = [...rawMaterialLeftover, ...toMove];
    persistIfNotStale('rawMaterialIn', rawMaterialIn, nextRawMaterial);
    persistIfNotStale('rawMaterialLeftover', rawMaterialLeftover, nextLeftover);
  }, [consumption, rawMaterialIn, rawMaterialLeftover]);
  // Content-based dedup for rawMaterialLeftover, same pattern as the rawMaterialIn merge above —
  // needed because the migration effect right above this one isn't the only thing that writes
  // rawMaterialIn: the auto-matcher below computes ITS OWN nextRawMaterial as
  // `rawMaterialIn.map(...)` off whatever closure IT captured, which still includes any row the
  // migration effect is concurrently removing. If that write lands on the server after the
  // migration's removal, it silently restores the "removed" row — so next time this migration
  // effect's condition re-checks (a later reload, a different tab), it finds that same legacy row
  // still sitting in rawMaterialIn and moves it again, under a brand-new id. Confirmed as the actual
  // cause of the duplicate tukda rows reported directly (two batches of identical data, different ids,
  // Date.now()-based id prefixes days apart — one per app load where the race re-triggered).
  // Keyed by an EXPLICIT field list (DEDUP_FIELDS.rawMaterialIn), NOT Object.keys(r) like the
  // rawMaterialIn merge above still does — learned from the real Production Register dedup bug this
  // session: two rows representing the same real entry aren't guaranteed to carry the same set of
  // keys (a spawned leftover row never gets a `flagged`/`flagReason` key at all, unlike an
  // extraction-shaped row), so a dynamic key comparison here would silently miss the very duplicates
  // this exists to catch.
  useEffect(() => {
    if (rawMaterialLeftover.length < 2) return;
    const groups = new Map();
    rawMaterialLeftover.forEach(r => {
      const key = rowDedupKey(DEDUP_FIELDS.rawMaterialIn, r);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    });
    let mergedAny = false;
    const next = [];
    groups.forEach(rowsInGroup => {
      if (rowsInGroup.length === 1) { next.push(rowsInGroup[0]); return; }
      mergedAny = true;
      next.push(rowsInGroup.find(r => r.consumed) || rowsInGroup[0]);
    });
    if (mergedAny) persistIfNotStale('rawMaterialLeftover', rawMaterialLeftover, next);
  }, [rawMaterialLeftover]);
  // Matches each Consumption row against the ONE reel it's about — size + GSM + the "wajan" weight
  // together, since "wajan" is that reel's own original total weight (a lookup key, not an amount used
  // up), and an exact weight is effectively unique per physical reel. Searches BOTH rawMaterialIn
  // (original mill reels) and rawMaterialLeftover (tukda reels) — a tukda reel is consumed exactly like
  // an original one, since it's the same physical kind of stock, just tracked separately. On a match:
  // dates whichever register the reel actually came from (never removes it — see the Inward Entries
  // filter below, which is what actually hides it from that view; the Sheet tab keeps every row
  // forever too). If the same consumption row also carries a leftover_weight (Tukda — remaining after a
  // PARTIAL consumption), a brand-new row is created for that remainder ALWAYS in rawMaterialLeftover
  // (even when the reel consumed was itself already a tukda reel — so leftover-of-a-leftover still ends
  // up in the tukda register, not back in rawMaterialIn): same mill/size/gsm/bf/shade, weight_kg = the
  // leftover, dated to the consumption report's own date, unconsumed — so it re-enters the trackable
  // pool and a later consumption report can match against IT in turn. A consumption row with no match
  // gets flagged 'unmatched' (surfaced in the Consumed Material section below, same "just show it,
  // don't build a picker" treatment as Customer Stock's Unassigned list) — never silently dropped or
  // guessed. Self-healing like that Unassigned list too: an 'unmatched' row is retried on every pass,
  // not just once, so it resolves itself automatically the moment a matching reel becomes available —
  // no manual re-trigger needed. Only rows already 'matched' are skipped for good (that reel is
  // genuinely spoken for). Re-flagging an already-'unmatched' row as 'unmatched' again is deliberately
  // NOT written back to state — it's still the same fact, and writing a fresh object reference for it
  // every pass would retrigger this same effect forever.
  useEffect(() => {
    const pending = consumption.filter(r => r.matchStatus !== 'matched');
    if (!pending.length) return;
    const claimedIds = new Set();
    const rawMaterialConsumedDateById = {};
    const leftoverConsumedDateById = {};
    const leftoverRowsToAdd = [];
    const consumptionUpdateById = {};
    // Reconciliation for a split-write failure: this effect writes matchStatus (to consumption) and
    // the reel's consumed date (to rawMaterialIn/rawMaterialLeftover) as two separate persistIfNotStale
    // calls — one can succeed while the other gets dropped by its own staleness check, leaving a
    // consumption row stuck "Unmatched" even though the reel it was actually about already shows
    // consumed. This used to be a SEPARATE effect, but a separate effect means a SEPARATE independent
    // write to `consumption` — and since this main effect ALSO writes the full consumption array
    // (preserving every row it didn't mean to touch, from whatever stale closure IT captured) whenever
    // even one unrelated row needs an update, whichever effect's write lands second would silently
    // undo the other's fix. Folded in here instead, so there's only ever ONE decision per pass about
    // what every row's matchStatus should be, from ONE consistent closure.
    const alreadyClaimedIds = new Set(consumption.filter(r => r.matchStatus === 'matched' && r.matchedRawMaterialId).map(r => r.matchedRawMaterialId));
    const consumedPool = [...rawMaterialIn, ...rawMaterialLeftover].filter(r => r.consumed);
    pending.forEach(cRow => {
      // Numeric comparison for ALL THREE fields, not just weight — "59.5" (consumption) and "59.50"
      // (raw material, or vice versa) are the exact same size but different STRINGS, so a strict
      // string match here would silently flag a genuine match as "unmatched" purely over formatting.
      // This is the same class of bug fixed for display grouping earlier (see rawMaterialBySize).
      const size = num(cRow.size);
      const gsm = num(cRow.gsm);
      const weight = num(cRow.weight_consumed);
      // Checked BEFORE ever claiming a fresh unconsumed reel: if this row already has an orphaned
      // match sitting unclaimed (same date/size/GSM/weight, already consumed, no matched consumption
      // row pointing at it), that's almost certainly THIS row's own match that lost the other half of
      // its write on an earlier pass — not a brand-new row. Claiming a fresh reel first, the way this
      // used to work, let a retry grab a SECOND, different physical reel of the same weight instead of
      // reconnecting to the one it already used — confirmed directly as the actual cause of two
      // same-weight reels both ending up marked consumed from what was really only one real event (see
      // the cleanup effect below for repairing the reels this already happened to).
      const reconciled = consumedPool.find(rRow =>
        !alreadyClaimedIds.has(rRow.id) &&
        rRow.consumed === cRow.date &&
        num(rRow.size) === size && num(rRow.gsm) === gsm && num(rRow.weight_kg) === weight
      );
      if (reconciled) {
        alreadyClaimedIds.add(reconciled.id);
        consumptionUpdateById[cRow.id] = { matchStatus: 'matched', matchedRawMaterialId: reconciled.id };
        return;
      }
      const findCandidate = (rRow) =>
        !rRow.consumed && !claimedIds.has(rRow.id) &&
        num(rRow.size) === size && num(rRow.gsm) === gsm && num(rRow.weight_kg) === weight;
      // Original reels are searched first purely as a stable tie-break (older stock first) when both
      // registers happen to have a candidate — either is an equally valid match.
      const matchInReel = rawMaterialIn.find(findCandidate);
      const matchInLeftover = matchInReel ? null : rawMaterialLeftover.find(findCandidate);
      const match = matchInReel || matchInLeftover;
      if (match) {
        claimedIds.add(match.id);
        if (matchInReel) rawMaterialConsumedDateById[match.id] = cRow.date;
        else leftoverConsumedDateById[match.id] = cRow.date;
        const leftover = num(cRow.leftover_weight);
        // Recorded on the consumption row itself (not just created and forgotten) so a later "clear
        // Consumption, put the reels back" can find and remove exactly this spawned row — without this,
        // reverting the ORIGINAL reel back to unconsumed while this leftover row silently stays behind
        // would double-count that material as two separate stock entries. See runClearSelected's
        // automatic revert-on-clear behavior.
        let leftoverRawMaterialId = null;
        if (leftover > 0) {
          leftoverRawMaterialId = genId();
          leftoverRowsToAdd.push({
            id: leftoverRawMaterialId, date: cRow.date, mill: match.mill, reel_no: match.reel_no, size: match.size,
            unit: match.unit, gsm: match.gsm, bf: match.bf, shade: match.shade, weight_kg: leftover, consumed: '',
          });
        }
        consumptionUpdateById[cRow.id] = {
          matchStatus: 'matched', matchedRawMaterialId: match.id,
          ...(leftoverRawMaterialId ? { leftoverRawMaterialId } : {}),
        };
      } else if (cRow.matchStatus !== 'unmatched') {
        consumptionUpdateById[cRow.id] = { matchStatus: 'unmatched' };
      }
    });
    if (Object.keys(consumptionUpdateById).length) {
      const nextConsumption = consumption.map(r => consumptionUpdateById[r.id] ? { ...r, ...consumptionUpdateById[r.id] } : r);
      persistIfNotStale('consumption', consumption, nextConsumption);
    }
    if (Object.keys(rawMaterialConsumedDateById).length) {
      const nextRawMaterial = rawMaterialIn.map(r => rawMaterialConsumedDateById[r.id] ? { ...r, consumed: rawMaterialConsumedDateById[r.id] } : r);
      persistIfNotStale('rawMaterialIn', rawMaterialIn, nextRawMaterial);
    }
    if (Object.keys(leftoverConsumedDateById).length || leftoverRowsToAdd.length) {
      const nextLeftover = [
        ...rawMaterialLeftover.map(r => leftoverConsumedDateById[r.id] ? { ...r, consumed: leftoverConsumedDateById[r.id] } : r),
        ...leftoverRowsToAdd,
      ];
      persistIfNotStale('rawMaterialLeftover', rawMaterialLeftover, nextLeftover);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consumption, rawMaterialIn, rawMaterialLeftover]);
  // Cleanup for the damage the pre-reordering matcher already did: before the fix above, a retry on an
  // orphaned consumption row (its match write lost, see above) would claim a FRESH unconsumed reel
  // instead of reconnecting to the one it already used — and when a second reel of the exact same
  // weight/size/GSM happened to exist, that left BOTH marked consumed from what was really only one
  // real consumption event, each with its own spawned leftover. Confirmed directly: two reels at
  // 988kg, both dated consumed 1.10.26, only one consumption row at that weight/date. Detects this by
  // counting, per (consumed date, size, GSM, weight) profile: how many reels are marked consumed vs.
  // how many actual consumption rows share that exact profile. More consumed reels than consumption
  // rows means the excess is provably wrong — reverts the unclaimed excess back to unconsumed (never
  // touches a reel a matched consumption row is actually pointing at — which specific unclaimed one
  // gets reverted doesn't matter, they're indistinguishable by the data itself), and removes the
  // leftover row each reverted reel spawned, found by mill+reel_no+date — a spawn always copies those
  // from its parent reel, so this stays reliable even without leftoverRawMaterialId, which these lost
  // writes never got to record. Self-healing: converges to a no-op once nothing is left to revert.
  useEffect(() => {
    const consumedReels = [...rawMaterialIn, ...rawMaterialLeftover].filter(r => r.consumed);
    if (consumedReels.length < 2) return;
    const claimedIds = new Set(consumption.filter(r => r.matchStatus === 'matched' && r.matchedRawMaterialId).map(r => r.matchedRawMaterialId));
    const groups = new Map();
    consumedReels.forEach(r => {
      const key = `${r.consumed}|${num(r.size)}|${num(r.gsm)}|${num(r.weight_kg)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    });
    const toRevertIds = new Set();
    groups.forEach((reels, key) => {
      if (reels.length < 2) return;
      const [date, size, gsm, weight] = key.split('|');
      const consumptionRowsForProfile = consumption.filter(c =>
        c.date === date && num(c.size) === Number(size) && num(c.gsm) === Number(gsm) && num(c.weight_consumed) === Number(weight)
      ).length;
      const excessCount = reels.length - consumptionRowsForProfile;
      if (excessCount <= 0) return;
      reels.filter(r => !claimedIds.has(r.id)).slice(0, excessCount).forEach(r => toRevertIds.add(r.id));
    });
    if (!toRevertIds.size) return;
    const revertedReels = consumedReels.filter(r => toRevertIds.has(r.id));
    const leftoverIdsToRemove = new Set();
    rawMaterialLeftover.forEach(lr => {
      if (lr.consumed) return;
      if (revertedReels.some(r => r.mill === lr.mill && r.reel_no === lr.reel_no && r.consumed === lr.date)) {
        leftoverIdsToRemove.add(lr.id);
      }
    });
    if (rawMaterialIn.some(r => toRevertIds.has(r.id))) {
      const nextRawMaterial = rawMaterialIn.map(r => toRevertIds.has(r.id) ? { ...r, consumed: '' } : r);
      persistIfNotStale('rawMaterialIn', rawMaterialIn, nextRawMaterial);
    }
    if (rawMaterialLeftover.some(r => toRevertIds.has(r.id) || leftoverIdsToRemove.has(r.id))) {
      const nextLeftover = rawMaterialLeftover
        .filter(r => !leftoverIdsToRemove.has(r.id))
        .map(r => toRevertIds.has(r.id) ? { ...r, consumed: '' } : r);
      persistIfNotStale('rawMaterialLeftover', rawMaterialLeftover, nextLeftover);
    }
  }, [consumption, rawMaterialIn, rawMaterialLeftover]);
  // Manual match: for a consumption row the automatic matcher couldn't resolve, lets a person pick
  // which unconsumed Raw Material In reel it's actually about — same effect as if the automatic match
  // had found it (dates that reel's `consumed`, creates a leftover row if leftover_weight is set), just
  // triggered by hand instead of by an exact size/gsm/weight match. Candidate dropdown, keyed by the
  // consumption row's id, is separate per-row state since several rows can be mid-pick at once.
  const [manualMatchPicks, setManualMatchPicks] = useState({});
  const manuallyMatchConsumptionRow = (consumptionRowId, rawMaterialRowId) => {
    const cRow = consumption.find(r => r.id === consumptionRowId);
    // The picked reel can be an original mill reel or a tukda reel — same manual-pick treatment either
    // way, since a tukda reel is consumed identically to an original one (see the automatic matcher).
    const inReel = rawMaterialIn.find(r => r.id === rawMaterialRowId);
    const rRow = inReel || rawMaterialLeftover.find(r => r.id === rawMaterialRowId);
    if (!cRow || !rRow) return;
    // A manual match almost always exists BECAUSE the consumption row's own shade/size/GSM/weight was
    // slightly off (a typo or OCR misread) — that's exactly what made the automatic exact-match miss
    // it. Once a person has confirmed by eye which real reel this row is about, the reel's own values
    // are the source of truth, so the consumption row gets corrected to match it instead of keeping
    // whatever was originally (mis)read. weight_consumed specifically means the reel's own total
    // weight (see the "WEIGHT vs. LEFTOVER" extraction rule above), i.e. exactly rRow.weight_kg — not
    // an amount used up. leftover_weight is left untouched: it's this consumption row's own reading of
    // how much was left over, independent of which reel it turned out to be.
    const leftover = num(cRow.leftover_weight);
    // Same id captured back onto the consumption row as the automatic matcher does above — see that
    // effect's comment on leftoverRawMaterialId for why (traces a manual match's leftover row too, so
    // "clear Consumption, put the reels back" can find and remove it either way).
    const leftoverRawMaterialId = leftover > 0 ? genId() : null;
    const nextConsumption = consumption.map(r => r.id === consumptionRowId
      ? {
          ...r, matchStatus: 'matched', matchedRawMaterialId: rawMaterialRowId, shade: rRow.shade, size: rRow.size, gsm: rRow.gsm, weight_consumed: rRow.weight_kg,
          ...(leftoverRawMaterialId ? { leftoverRawMaterialId } : {}),
        }
      : r);
    setConsumption(nextConsumption);
    persist('consumption', nextConsumption);
    // The picked reel is consumed in whichever register it actually lives in; a spawned leftover always
    // lands in rawMaterialLeftover (same rule as the automatic matcher), regardless of which register
    // the consumed reel came from. Each register is written at most once, in a single pass, so a reel
    // consumed from rawMaterialLeftover that ALSO spawns a new leftover doesn't get two separate,
    // conflicting writes to the same register.
    if (inReel) {
      const nextRawMaterial = rawMaterialIn.map(r => r.id === rawMaterialRowId ? { ...r, consumed: cRow.date } : r);
      setRawMaterialIn(nextRawMaterial);
      persist('rawMaterialIn', nextRawMaterial);
    }
    if (leftoverRawMaterialId || !inReel) {
      const nextLeftover = rawMaterialLeftover.map(r => (!inReel && r.id === rawMaterialRowId) ? { ...r, consumed: cRow.date } : r);
      if (leftoverRawMaterialId) {
        nextLeftover.push({
          id: leftoverRawMaterialId, date: cRow.date, mill: rRow.mill, reel_no: rRow.reel_no, size: rRow.size,
          unit: rRow.unit, gsm: rRow.gsm, bf: rRow.bf, shade: rRow.shade, weight_kg: leftover, consumed: '',
        });
      }
      setRawMaterialLeftover(nextLeftover);
      persist('rawMaterialLeftover', nextLeftover);
    }
    setManualMatchPicks(prev => { const next = { ...prev }; delete next[consumptionRowId]; return next; });
  };
  // Net consumption for a set of rows: weight_consumed identifies the reel and its total weight, not
  // an amount used up (see the "WEIGHT vs. LEFTOVER" extraction rule) — what actually got consumed out
  // of stock is that total MINUS whatever was left over (Tukda) from it, summed across every row.
  const netConsumption = (rows) => rows.reduce((sum, r) => sum + num(r.weight_consumed) - num(r.leftover_weight), 0);
  const todayKey = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const todaysConsumption = netConsumption(consumption.filter(r => dateSortKey(r.date) === todayKey));
  const thisMonthsConsumption = netConsumption(consumption.filter(r => dateSortKey(r.date).startsWith(todayKey.slice(0, 7))));
  // Consumption Entries grouped by date, oldest first, for the collapsible table below. A group whose
  // every row is already 'matched' defaults to collapsed (nothing left to act on there); a group with
  // even one unmatched row defaults open, since that's exactly what needs attention. Explicit
  // expand/collapse clicks are tracked separately (consumptionGroupOverrides) and always win over that
  // default — a person's own choice shouldn't silently flip back just because a row inside it gets
  // matched a moment later.
  const [consumptionGroupOverrides, setConsumptionGroupOverrides] = useState({});
  const consumptionByDate = (() => {
    const groups = {};
    consumption.forEach(r => {
      const d = r.date || '(no date)';
      (groups[d] = groups[d] || []).push(r);
    });
    return Object.entries(groups)
      .map(([date, rows]) => ({
        date,
        // Same "0 printed in place of 4" mapping as the pre-confirm review table (EditableTable's
        // slNoZeroMeansFour) — without it a literal "0" sorts to the front of the group instead of
        // into the row's real 4th position, which is exactly the mismatch against the physical page
        // that makes cross-checking a saved entry against the original sheet harder than it should be.
        rows: [...rows].sort((a, b) => {
          const sortVal = (slNo) => { const n = parseFloat(slNo); return Number.isNaN(n) ? null : (n === 0 ? 4 : n); };
          const na = sortVal(a.sl_no), nb = sortVal(b.sl_no);
          if (na !== null && nb !== null) return na - nb;
          return String(a.sl_no ?? '').localeCompare(String(b.sl_no ?? ''), undefined, { numeric: true });
        }),
        allMatched: rows.every(r => r.matchStatus === 'matched'),
        netWeight: netConsumption(rows),
      }))
      .sort((a, b) => dateSortKey(a.date).localeCompare(dateSortKey(b.date)));
  })();
  const isConsumptionGroupOpen = (group) => consumptionGroupOverrides[group.date] !== undefined ? consumptionGroupOverrides[group.date] : !group.allMatched;
  /* -------- dabur PO pending calc -------- */
  const PO_TOLERANCE = 0.10; // ±10% — a PO counts as fulfilled once dispatched qty reaches 90% of ordered qty
  const daburPOWithPending = daburPO.map(po => {
    const matched = daburDispatch.filter(d => d.buyer_order_no && po.po_number && d.buyer_order_no.replace(/\s/g, '') === String(po.po_number).replace(/\s/g, ''));
    const dispatchedQty = matched.reduce((s, d) => s + num(d.quantity), 0);
    const orderedQty = num(po.quantity);
    const fulfilled = orderedQty > 0 && dispatchedQty >= orderedQty * (1 - PO_TOLERANCE);
    const shortfall = orderedQty - dispatchedQty;
    return { ...po, dispatched_qty: dispatchedQty, pending_qty: fulfilled ? 0 : Math.max(0, shortfall), fulfilled };
  });
  /* -------- customer mapping (editable) -------- */
  const persistCustomerMapping = (next) => {
    setCustomerMapping(next);
    scheduleSave('customerMapping', () => window.storage.set(CUSTOMER_MAPPING_KEY, JSON.stringify(next), false).catch(() => {}));
  };
  const addMappingRow = () => persistCustomerMapping([...customerMapping, { id: genId(), keyword: '', customer: '' }]);
  const updateMappingRow = (id, field, value) => persistCustomerMapping(customerMapping.map(r => r.id === id ? { ...r, [field]: value } : r));
  const deleteMappingRow = (id) => persistCustomerMapping(customerMapping.filter(r => r.id !== id));
  // "Merge duplicate customer" form state — was a per-customer inline dropdown on the (now removed)
  // Customer Ledgers review panel; moved here since it's a genuine recovery tool worth keeping, not
  // something that only made sense next to a review UI that no longer exists.
  const [mergeFromCustomer, setMergeFromCustomer] = useState('');
  const [mergeToCustomer, setMergeToCustomer] = useState('');
  /* -------- word abbreviations (editable; "J" -> "Jumbo", "CONT" -> "Container", etc.) -------- */
  const persistAbbreviations = (next) => {
    setAbbreviations(next);
    scheduleSave('abbreviations', () => window.storage.set(ABBREVIATIONS_KEY, JSON.stringify(next), false).catch(() => {}));
  };
  const addAbbreviationRow = () => persistAbbreviations([...abbreviations, { id: genId(), short: '', long: '' }]);
  const updateAbbreviationRow = (id, field, value) => persistAbbreviations(abbreviations.map(a => a.id === id ? { ...a, [field]: value } : a));
  const deleteAbbreviationRow = (id) => persistAbbreviations(abbreviations.filter(a => a.id !== id));
  /* -------- customer name aliases (a dispatch bill's/register's raw "as written" customer text ->
     the one real known customer it means, e.g. "Bindal technopolymer pvt. ltd." -> "BINDAL STOCK
     1.08.26") -------- */
  // Functional setState updater (never a plain `setCustomerNameAliases([...customerNameAliases, entry])`
  // reading the outer closure) — required because pushPendingRows calls this once per row via
  // confirmStockRow in a tight synchronous loop, and a closure-based read would have every call but
  // the last one silently clobber the ones before it.
  const registerCustomerNameAlias = (alias, customer) => {
    const a = (alias || '').trim();
    const c = (customer || '').trim();
    if (!a || !c || a.toLowerCase() === c.toLowerCase()) return;
    const key = a.toLowerCase();
    setCustomerNameAliases(prev => {
      if (prev.some(x => (x.alias || '').trim().toLowerCase() === key)) return prev;
      const next = [...prev, { id: genId(), alias: a, customer: c }];
      scheduleSave('customerNameAliases', () => window.storage.set(CUSTOMER_NAME_ALIASES_KEY, JSON.stringify(next), false).catch(() => {}));
      return next;
    });
  };
  // Recovery tool for exactly the "phantom customer" situation the dropdown above now mostly prevents
  // going forward: an existing bucket of confirmed Production/Dispatch rows sitting under a name that
  // turned out to be a duplicate/misspelling of a real customer (e.g. "Bindal technopolymer pvt. ltd."
  // instead of "BINDAL STOCK 1.08.26"). Reassigns every confirmed row, catalog entry, mapping rule, and
  // Sheet ID from one name to the other, then teaches the alias so the same raw text never creates a
  // new duplicate again. Nothing in the underlying Production Register or Dispatch Bills is deleted —
  // only which customer each row is attributed to changes.
  const mergeCustomerInto = (fromCustomer, toCustomer) => {
    const from = (fromCustomer || '').trim();
    const to = (toCustomer || '').trim();
    if (!from || !to || from.toLowerCase() === to.toLowerCase()) return;
    if (!window.confirm(`Merge everything under "${from}" into "${to}"?\n\nThis moves all their confirmed Production Register and Dispatch Bill rows, Product Catalog entries, Customer Mapping rules, and Sheet ID (if any) over to "${to}", and remembers "${from}" as an alias for "${to}" going forward. The underlying register/dispatch rows themselves are never deleted — only the customer they're attributed to changes.`)) return;
    ['production', 'customerDispatch'].forEach(key => {
      registerSetters[key](prev => {
        const next = prev.map(r => r.confirmedCustomer === from ? { ...r, confirmedCustomer: to } : r);
        persist(key, next);
        return next;
      });
    });
    if (productCatalog.some(c => c.customer === from)) persistCatalog(productCatalog.map(c => c.customer === from ? { ...c, customer: to } : c));
    if (customerMapping.some(r => r.customer === from)) persistCustomerMapping(customerMapping.map(r => r.customer === from ? { ...r, customer: to } : r));
    if (customerSheetIds.some(c => c.customer === from) && !getCustomerSheetId(to).trim()) {
      persistCustomerSheetIds(customerSheetIds.map(c => c.customer === from ? { ...c, customer: to } : c));
    } else if (customerSheetIds.some(c => c.customer === from)) {
      persistCustomerSheetIds(customerSheetIds.filter(c => c.customer !== from));
    }
    registerCustomerNameAlias(from, to);
  };
  // Whole-word, case-insensitive replacement of every taught abbreviation — used both to normalize
  // descriptions for catalog/variant matching (see normalizeForCatalogMatch/normalizeVariant below)
  // and available for anything else that wants a "read as the person would say it" version of a raw
  // description. Word-boundary matching so "J" only matches the standalone letter, never part of a
  // longer word.
  const applyAbbreviations = (s) => {
    let out = s || '';
    abbreviations.forEach(a => {
      const short = (a.short || '').trim();
      const long = (a.long || '').trim();
      if (!short || !long) return;
      const escaped = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let pattern = `\\b${escaped}\\b`;
      // Most real abbreviations are the long form's own opening word ("Jeera" -> "Jeera Dhamal",
      // "CONT" -> "Container") — without this guard, text that was ALREADY written out in full gets
      // re-expanded on top of itself ("Jeera Dhamal 35g" -> "Jeera Dhamal Dhamal 35g"), which then fails
      // to match anything. So if the long form starts with the short form, skip an occurrence that's
      // already immediately followed by the rest of the long form — it's already expanded.
      if (long.length > short.length && long.toLowerCase().startsWith(short.toLowerCase())) {
        const rest = long.slice(short.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        pattern += `(?!${rest})`;
      }
      out = out.replace(new RegExp(pattern, 'gi'), long);
    });
    return out;
  };
  // Used by addRows for the dedup check — normalizes JUST the free-text `description` field before
  // hashing, so a re-extraction of the same physical row that comes back worded slightly differently
  // ("N200 J Container" vs "N200 Jumbo Container" — confirmed directly: same date, same 310 pieces,
  // only the abbreviation differs) still hashes to the same key and gets caught as a duplicate instead
  // of silently becoming a second real row. Reuses the SAME abbreviation-expansion already taught for
  // extraction/matching, rather than a separate normalization — teaching "J" = "Jumbo" once, in
  // Settings, fixes both extraction consistency AND this dedup check together. Deliberately goes no
  // further than that (no pack-count stripping, no unit-word removal like normalizeVariant does for
  // ledger grouping) — rowDedupKey already compares every other field exactly, and stripping more here
  // risks the opposite, worse failure: silently treating two genuinely different rows as duplicates and
  // dropping a real one. Only touches `description`; every other field still goes through rowDedupKey
  // completely unmodified.
  const dedupKeyForRow = (registerKey, row) => {
    const fields = DEDUP_FIELDS[registerKey];
    const r = (row && row.description) ? { ...row, description: applyAbbreviations(String(row.description)) } : row;
    return rowDedupKey(fields, r);
  };
  // DEDUP_FIELDS entries where neither side being blank should count as a disagreement — see
  // rowsMatchForDedup. Empty now: this used to carry Production's party/customerHint (tolerating a
  // blank-vs-populated reading of a sometimes-missed bracketed note), but those two fields were
  // dropped from DEDUP_FIELDS.production entirely, per explicit instruction — party/customerHint
  // never determine a Production row's real-world identity now, blank or not, so there's nothing left
  // for this exemption to apply to there. Kept as a live mechanism (not deleted outright) in case a
  // future register needs this same blank-tolerance for some other field.
  const BLANK_WILDCARD_DEDUP_FIELDS = {};
  // Same real-world-identity check as dedupKeyForRow (same fields, same description normalization),
  // but tolerant of BLANK_WILDCARD_DEDUP_FIELDS — used everywhere "is this actually the same confirmed
  // row" needs to survive that specific kind of noise instead of either silently creating a duplicate
  // (if treated as a plain new row) or forcing a person to re-confirm something that was never
  // genuinely in question (if flagged every time).
  // Always coerces to a STRING before comparing, even when the field is already typeof 'number' --
  // unlike a plain `typeof row[f] === 'number' ? row[f] : String(...)` branch (what this looked like
  // before), which left a genuine number un-coerced on one side while the other side got stringified,
  // so `1490 === "1490"` (strict, cross-type) silently came back false. Confirmed directly as a real
  // bug: a row already in the register (pieces loaded back from the Sheet as a string) compared against
  // a freshly-extracted row (pieces as an actual JS number) never matched on ANY numeric field, no
  // matter how identical the real values were -- quietly defeating the whole blank-wildcard tolerance
  // this function exists for, for every row with at least one numeric field. rowDedupKey/rowDedupKey's
  // template-literal interpolation never had this bug (interpolation always coerces to string), which
  // is exactly why it went unnoticed until this function was added.
  const dedupFieldValue = (row, f) => (typeof row[f] === 'number' ? String(row[f]) : String(row[f] ?? '').trim().toLowerCase());
  // description went through only applyAbbreviations here (mild: taught shorthand only) while
  // looseDateDescKey -- the check that decides whether a row is even a CANDIDATE match in the first
  // place -- already used normalizeForCatalogMatch (aggressive: also strips punctuation, "pkt",
  // trailing pack-count notation, gm/g). That asymmetry meant a row could pass the loose candidate
  // check (found as a plausible match) but then fail THIS comparison purely on formatting -- e.g. the
  // same real description re-extracted as "T 50 32G*120PKT" one time and "T 50 32G * 120 PKT" another
  // -- getting flagged for a person to check instead of silently recognized as the same real row, pure
  // re-upload noise every time it happened. Using the same aggressive normalizer here closes that gap:
  // a genuine word-level difference ("(new)" present or absent) still survives normalization and still
  // disagrees; only punctuation/spacing/wording-convention noise is now tolerated, consistently with
  // every other normalization decision already made in this file.
  const rowsMatchForDedup = (registerKey, a, b) => {
    const fields = DEDUP_FIELDS[registerKey];
    const wildcard = BLANK_WILDCARD_DEDUP_FIELDS[registerKey] || new Set();
    const norm = (row) => (row && row.description) ? { ...row, description: normalizeForCatalogMatch(String(row.description)) } : row;
    const ra = norm(a);
    const rb = norm(b);
    return fields.every(f => {
      const av = dedupFieldValue(ra, f);
      const bv = dedupFieldValue(rb, f);
      if (wildcard.has(f) && (av === '' || bv === '')) return true;
      // description: tolerate one normalized reading being a PREFIX of the other, not just exact
      // equality — confirmed directly: "T 50 32G * 120 PKT new" vs "T 50 32G * 120 PKT" (the "new"
      // was actually an illegible colour annotation on a second read) normalize to "t5032gnew" vs
      // "t5032g" — never equal, but always a clean prefix relationship for this exact class of case
      // (a trailing handwritten qualifier present on one read, missing on another). Every OTHER field
      // in `fields` (date, pieces, dispatch, party/customerHint) still has to match first — this only
      // loosens description, and only once the row's date and exact quantities already agree, which
      // is already a strong real-world fingerprint on its own. A minimum length on the shorter side
      // guards against a near-empty string trivially prefix-matching almost anything.
      if (f === 'description' && av !== bv && av.length >= 4 && bv.length >= 4 && (av.startsWith(bv) || bv.startsWith(av))) return true;
      return av === bv;
    });
  };
  // Same per-field comparison as rowsMatchForDedup (identical normalization, identical tolerances —
  // kept side by side rather than refactored into one shared implementation so a future change to one
  // can't silently drift the other out of sync unnoticed), but instead of stopping at the first
  // disagreement, collects every field that actually disagrees — so flagLikelyReReadDuplicates' own
  // message can name the real field(s) involved, instead of always assuming "the numbers," which is
  // wrong whenever the real disagreement is on date, party, or description. THE LIVE BUG, confirmed
  // directly: a Production Register row flagged "the numbers on this reading don't match" when the
  // numbers (date + pieces) were actually identical — the real disagreement was the `party` field (a
  // page-header name misread once as "रिटलाई", correctly as "सिलाई" on re-extraction) — the message's
  // own wording pointed a person at the wrong thing to go check.
  const disagreeingDedupFields = (registerKey, a, b) => {
    const fields = DEDUP_FIELDS[registerKey];
    const wildcard = BLANK_WILDCARD_DEDUP_FIELDS[registerKey] || new Set();
    const norm = (row) => (row && row.description) ? { ...row, description: normalizeForCatalogMatch(String(row.description)) } : row;
    const ra = norm(a);
    const rb = norm(b);
    return fields.filter(f => {
      const av = dedupFieldValue(ra, f);
      const bv = dedupFieldValue(rb, f);
      if (wildcard.has(f) && (av === '' || bv === '')) return false;
      if (f === 'description' && av !== bv && av.length >= 4 && bv.length >= 4 && (av.startsWith(bv) || bv.startsWith(av))) return false;
      return av !== bv;
    });
  };
  const DEDUP_FIELD_LABELS = {
    date: 'date', party: 'party (page header)', description: 'item name', customerHint: 'bracketed customer note',
    pieces: 'pieces', dispatch: 'dispatch', invoice_no: 'invoice no.', buyer_order_no: "buyer's order no.",
    quantity: 'quantity', rate: 'rate', amount: 'amount',
  };
  // date + normalized description ONLY — deliberately ignores every numeric field, unlike
  // dedupKeyForRow. This is what lets flagLikelyReReadDuplicates (below) recognize "same real row" even
  // when a number was misread, which an exact/near-exact dedup key never can (the numbers genuinely
  // differ, so no dedup key built from them will ever match).
  // Uses normalizeForCatalogMatch (defined below — safe to reference here, see persist's identical note
  // further up: this closure doesn't actually run until long after the whole component body has
  // executed), not just applyAbbreviations+trim+lowercase as this used to. A re-extraction of the same
  // physical row routinely comes back with cosmetically different punctuation/spacing/pack-count
  // notation even when the model's catalog-matching converges on the same item (confirmed directly: the
  // SAME already-confirmed row re-read as "Butter Plus 28gm x 140 Pkt" one time and "BUTTER PLUS
  // 28G*140PKT" — its own catalog-exact spelling — another). The old plain-lowercase key treated those
  // as two totally unrelated rows, so this flag path — the one thing standing between a stray
  // re-extraction and a silent, unflagged duplicate — never even triggered. normalizeForCatalogMatch
  // already strips exactly this kind of surface noise (pkt, trailing pack-count, gm/g, punctuation) for
  // the same reason elsewhere in this file, so reusing it here closes the gap instead of inventing a new
  // one. Only loosens the FLAG-for-review path — dedupKeyForRow/dropAlreadyConfirmedDuplicates (the
  // silent-drop path) stay deliberately exact, unchanged.
  const looseDateDescKey = (row) => `${String(row.date || '').trim().toLowerCase()}||${normalizeForCatalogMatch(row.description || '')}`;
  // The structured-register counterpart of looseDateDescKey, for the two registers that have no
  // free-text description to match on — a mill slip (Raw Material In) and a consumption report both
  // get re-uploaded the same way a production register page does (new reels/strips added below
  // earlier ones), so the same physical reel/strip can get re-extracted and land as a second row. The
  // field list for each deliberately EXCLUDES whichever field is (a) most exposed to OCR drift across
  // two separate extractions of the same page, and (b) not even shown in that register's own confirmed
  // table, so a stray misread there would otherwise sit invisibly duplicated in front of the person's
  // eyes: reel_no/unit for Raw Material In (confirmed directly — RAW_MATERIAL_SIZE_COLUMNS drops both
  // from the per-size view precisely because they weren't asked for there), sl_no/leftover_weight for
  // Consumption (the extraction prompt itself warns these two are the ones most likely to slide onto
  // the wrong row in that sheet's narrow-strip layout). weight_kg / weight_consumed stay IN the key
  // rather than being the "disagreeing" field — unlike a handwritten piece-count, a mill's own recorded
  // reel weight is about as close to a unique fingerprint as this data has, so two rows agreeing on
  // every other structured field AND that exact weight are overwhelmingly more likely to be one real
  // reel counted twice than two different reels that coincidentally weigh the same to the kg.
  const STRUCTURED_LOOSE_KEY_FIELDS = {
    rawMaterialIn: ['date', 'mill', 'size', 'gsm', 'bf', 'shade', 'weight_kg'],
    consumption: ['date', 'shade', 'size', 'gsm', 'weight_consumed'],
  };
  const structuredLooseKey = (registerKey, row) =>
    STRUCTURED_LOOSE_KEY_FIELDS[registerKey].map(f => String(row[f] ?? '').trim().toLowerCase()).join('||');
  // Catches the failure dedupKeyForRow structurally cannot: a freshly-extracted row that's clearly the
  // SAME real entry as one already confirmed (same date, same item once abbreviations are expanded, or
  // same reel/strip identity for a structured register) but whose NUMBERS disagree — exactly what a
  // misread digit on a re-extraction produces (an already-correct "10080" re-read as "40080" is a real,
  // confirmed case this session). Exact dedup can't catch this at all, since the numbers genuinely
  // differ, so nothing stops it from silently becoming a second, wrong row sitting next to the correct
  // one. This flags it instead — visible in the normal pre-confirm review UI (the same red-highlight/
  // warning-icon flag every other extraction uncertainty already uses) — so a person decides which
  // reading is actually right, rather than either one just winning by default.
  // extraExisting: rows already extracted earlier in the SAME "Extract all" batch, for this same
  // register, but not yet confirmed/added — so not yet in registerState. Without these, two pages
  // uploaded together that both capture the same physical entries (routine here: new rows get added
  // below old ones on the same sheet, and the whole page gets rephotographed) each pass their OWN dedup
  // check clean, since neither has been confirmed yet and so neither sees the other as "already there."
  // Confirmed directly as the cause of real duplicate rows landing in the Production Register.
  // Non-trivial words a description is actually built from — pure packaging/unit noise ("pkt",
  // "packet", bare "g"/"gm"/"x", "new"/"old", anything under 3 letters) is excluded, same spirit as
  // normalizeForCatalogMatch's own noise-stripping but kept as real whole words instead of a collapsed
  // string, since what SIGNIFICANT_WORD_OVERLAP_FIELDS needs is "do these two sets of real words
  // overlap," not "are these two strings similar."
  const DESCRIPTION_NOISE_WORDS = new Set(['pkt', 'pkts', 'packet', 'packets', 'gm', 'new', 'old', 'and']);
  const significantWords = (desc) => new Set(
    String(desc || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/)
      .filter(w => w.length >= 3 && !DESCRIPTION_NOISE_WORDS.has(w))
  );
  // Fields (excluding description) that, together, are already a strong real-world fingerprint for
  // "same physical entry" on their own — confirmed directly: a date and an exact-to-the-piece quantity
  // match is a far stronger signal than two rows coincidentally sharing both by chance.
  const NUMERIC_FINGERPRINT_FIELDS = { production: ['date', 'pieces', 'dispatch'], customerDispatch: ['date', 'quantity', 'rate', 'amount'] };
  // Catches the failure Fix B (the prefix tolerance in rowsMatchForDedup) structurally cannot: a
  // description that was abbreviated DIFFERENTLY between two reads, not just missing/gaining a trailing
  // qualifier — confirmed directly: an already-confirmed "CREAM 60G*70PKT" (itself a shortened read
  // from some earlier extraction) re-read correctly as "Cream Burst 60g x70 Packet" shares no prefix
  // relationship at all ("cream60g" vs "creamburst60gpacket"), so it would otherwise sail through as a
  // plain, unflagged "new" row even though the date (22.9.26) and exact piece count (2944) are
  // identical. Deliberately a FLAG, never a silent match — unlike Fix B's prefix case, a bare word-set
  // overlap is nowhere near as reliable a signal on its own (e.g. two single-word items sharing one
  // common word but differing in the other), so this only ever asks a person to look, never assumes.
  const findNumericFingerprintMatch = (registerKey, row, existing) => {
    const fields = NUMERIC_FINGERPRINT_FIELDS[registerKey];
    if (!fields || !row.description) return null;
    const rowWords = significantWords(row.description);
    if (!rowWords.size) return null;
    return existing.find(e => {
      if (!e.description) return false;
      if (!fields.every(f => dedupFieldValue(e, f) === dedupFieldValue(row, f))) return false;
      if (rowsMatchForDedup(registerKey, e, row)) return false; // already a silent match, nothing to flag
      const eWords = significantWords(e.description);
      if (!eWords.size) return false;
      return [...rowWords].every(w => eWords.has(w)) || [...eWords].every(w => rowWords.has(w));
    }) || null;
  };
  const flagLikelyReReadDuplicates = (registerKey, rows, extraExisting = []) => {
    const isDescriptionBased = registerKey === 'production' || registerKey === 'customerDispatch';
    const isStructured = !!STRUCTURED_LOOSE_KEY_FIELDS[registerKey];
    if (!isDescriptionBased && !isStructured) return rows;
    const existing = [...(registerState[registerKey] || []), ...extraExisting];
    const looseKeyOf = isDescriptionBased ? looseDateDescKey : (r) => structuredLooseKey(registerKey, r);
    return rows.map(r => {
      if (r.flagged) return r;
      if (isDescriptionBased && !r.description) return r;
      const loose = looseKeyOf(r);
      const match = existing.find(e => (isDescriptionBased ? !!e.description : true) && looseKeyOf(e) === loose);
      if (match && !rowsMatchForDedup(registerKey, match, r)) {
        const disagreeing = isDescriptionBased ? disagreeingDedupFields(registerKey, match, r) : [];
        const disagreeingLabel = disagreeing.length
          ? disagreeing.map(f => DEDUP_FIELD_LABELS[f] || f).join(', ')
          : 'the numbers'; // fields list came back empty only if rowsMatchForDedup's own verdict and this check somehow disagree — falls back to the old generic wording rather than naming nothing
        const reason = isDescriptionBased
          ? `Looks like the same entry as an existing confirmed row from ${match.date} ("${match.description}") — but this reading's ${disagreeingLabel} ${disagreeing.length === 1 ? "doesn't" : "don't"} match that entry's. Check the original document before confirming; this may be a misread re-extraction of a row already in the register.`
          : registerKey === 'rawMaterialIn'
            ? `Looks like the same reel as an existing entry already in the Raw Material Register (${match.date}, ${match.mill}, size ${match.size}, GSM ${match.gsm}, ${match.weight_kg} kg) — but this reading's Reel No/Unit doesn't match that entry's. Check the original mill slip before confirming; this may be a misread re-extraction of a reel already recorded.`
            : `Looks like the same strip as an existing entry already in the Consumption register (${match.date}, shade ${match.shade}, size ${match.size}, GSM ${match.gsm}, ${match.weight_consumed} kg) — but this reading's SL.No/leftover doesn't match that entry's. Check the original report before confirming; this may be a misread re-extraction of a row already recorded.`;
        return { ...r, flagged: true, flagReason: reason };
      }
      if (isDescriptionBased) {
        const fpMatch = findNumericFingerprintMatch(registerKey, r, existing);
        if (fpMatch) {
          return {
            ...r, flagged: true,
            flagReason: `Same date and quantity as an existing confirmed row from ${fpMatch.date} ("${fpMatch.description}") — but the item name read differently this time. Check the original document before confirming; this may be the same entry already in the register, read with a different/abbreviated name.`,
          };
        }
      }
      return r;
    });
  };
  // A page gets re-uploaded once new rows are added below earlier ones on the same physical sheet —
  // the model is deliberately NOT told to skip rows it recognizes (see production_sheet's systemPrompt
  // note on {{RECENT_ENTRIES}}), specifically so the mandatory row-count check never has a reason to
  // omit a real row. That means a re-extraction routinely reproduces rows that are ALREADY sitting in
  // the register, confirmed, exactly as before. addRows already silently skips those at confirm time
  // (see dedupKeyForRow) — they were never going to reach the Sheet a second time — but leaving them
  // VISIBLE in the pre-confirm review is exactly the "why is this old row still showing up" confusion:
  // it looks like it needs checking when it's actually just noise. Dropped here, right after
  // extraction, using the SAME exact-match key addRows itself uses, so a row disappears from the
  // preview if and only if it was always going to be silently skipped anyway — never a behavior change,
  // only a visibility one. Never touches a flagged row: flagLikelyReReadDuplicates already decided that
  // one needs a person's eyes (a misread re-extraction, not a clean duplicate), and a byte-exact
  // duplicate is never flagged in the first place, so this ordering never conflicts with that check.
  const dropAlreadyConfirmedDuplicates = (registerKey, rows, extraExisting = []) => {
    const existing = [...(registerState[registerKey] || []), ...extraExisting];
    if (!existing.length) return rows;
    return rows.filter(r => r.flagged || !existing.some(e => rowsMatchForDedup(registerKey, e, r)));
  };
  /* -------- product catalog (editable; populated via Customer Sheets tab's Sheet-ID import) -------- */
  const persistCatalog = (next) => {
    setProductCatalog(next);
    scheduleSave('catalog', () => window.storage.set(CATALOG_KEY, JSON.stringify(next), false).catch(() => {}));
  };
  // Shared dedup keys for the Sheet-ID import flow below — trims BOTH sides before comparing.
  // Catalog items imported from a Sheet are always already trimmed at extraction time, but a row
  // added by hand through the UI might have stray leading/trailing whitespace; without trimming both
  // sides symmetrically, a manually-entered "Hit & Run 120g " with a trailing space wouldn't match an
  // incoming "Hit & Run 120g" and would get silently re-added as a duplicate. Same reasoning for
  // mapping keywords.
  const catalogDedupKey = (customer, item) => `${(customer || '').trim().toLowerCase()}||${(item || '').trim().toLowerCase()}`;
  const mappingDedupKey = (keyword) => (keyword || '').trim().toLowerCase();
  // Deleting or renaming a catalog item ("alias") also keeps its paired exact-match Customer Mapping
  // keyword rule in sync (if one exists) — same idea everywhere in the app that creates one of these
  // pairs (see registerAliases below): a name that routes to a Sheet tab and a name that routes to a
  // customer should never be able to silently drift apart just because they're stored in two arrays.
  // Used by both the Known Product Catalog table (Customer Mapping tab) and the dedicated Aliases tab
  // — one implementation, so editing/deleting behaves identically no matter which screen you're on.
  const deleteCatalogItem = (id) => {
    const entry = productCatalog.find(c => c.id === id);
    if (!entry) return;
    persistCatalog(productCatalog.filter(c => c.id !== id));
    const exact = mappingDedupKey(entry.item);
    const rule = customerMapping.find(r => mappingDedupKey(r.keyword) === exact && r.customer === entry.customer);
    if (rule) persistCustomerMapping(customerMapping.filter(r => r.id !== rule.id));
  };
  const updateCatalogItem = (id, field, value) => {
    const entry = productCatalog.find(c => c.id === id);
    if (!entry) return;
    persistCatalog(productCatalog.map(c => c.id === id ? { ...c, [field]: value } : c));
    if (field === 'item' || field === 'customer') {
      const oldExact = mappingDedupKey(entry.item);
      const rule = customerMapping.find(r => mappingDedupKey(r.keyword) === oldExact && r.customer === entry.customer);
      if (rule) {
        persistCustomerMapping(customerMapping.map(r => r.id === rule.id
          ? { ...r, keyword: field === 'item' ? mappingDedupKey(value) : r.keyword, customer: field === 'customer' ? value : r.customer }
          : r));
      }
    }
  };
  // Registers one or more alias/name spellings for a customer + sheet tab as a single batch — adds a
  // Product Catalog entry (routes to the right Sheet tab) and an exact-match Customer Mapping keyword
  // rule (routes to the right customer) for whichever names aren't already known.
  // Uses FUNCTIONAL setState updaters (reading `prev`, never the outer `productCatalog`/`customerMapping`
  // closure) — required because pushPendingRows now calls this once per row in a tight synchronous
  // loop (via confirmStockRow) to register each row's picked block. With a
  // plain `persistCatalog([...productCatalog, ...newEntries])` call, EVERY call in that loop would read
  // the SAME pre-loop snapshot of productCatalog (React doesn't re-render between them), so each call's
  // write would silently clobber the previous one's — only the LAST row's alias would ever actually
  // persist. The functional form correctly threads the real, up-to-date array through every call.
  // `block` (optional): the REAL block title in the customer's actual Sheet this name should land
  // under, when it differs from the name itself (e.g. alias "HANDLE LOCK" really means block "Tijori
  // Handle") — stored on the entry only when it differs, same "blank = same as item name" convention
  // the Sheet Tab column already uses. Read back at push time by buildCustomerSheetPayload, which
  // applies it as an automatic blockTitleOverride — so once an alias's real block is known here, every
  // future row with that same wording routes straight into the right block, no manual re-picking.
  const registerAliases = (customer, names, sheetGroup, block) => {
    const c = (customer || '').trim();
    const sg = (sheetGroup || '').trim();
    const blk = (block || '').trim();
    const list = Array.from(new Set((names || []).map(n => (n || '').trim()).filter(Boolean)));
    if (!c || !sg || !list.length) return;
    setProductCatalog(prev => {
      const existingItems = new Set(prev.map(x => catalogDedupKey(x.customer, x.item)));
      const seenCatalogKeys = new Set();
      const newCatalogEntries = [];
      list.forEach(name => {
        const key = catalogDedupKey(c, name);
        if (existingItems.has(key) || seenCatalogKeys.has(key)) return;
        seenCatalogKeys.add(key);
        newCatalogEntries.push({ id: genId(), customer: c, item: name, sheetGroup: sg, ...(blk && blk !== name ? { block: blk } : {}) });
      });
      if (!newCatalogEntries.length) return prev;
      const next = [...prev, ...newCatalogEntries];
      scheduleSave('catalog', () => window.storage.set(CATALOG_KEY, JSON.stringify(next), false).catch(() => {}));
      return next;
    });
    setCustomerMapping(prev => {
      const existingKeywords = new Set(prev.map(r => mappingDedupKey(r.keyword)));
      const seenKeywords = new Set();
      const newMappingRules = [];
      list.forEach(name => {
        const exact = mappingDedupKey(name);
        if (!exact || existingKeywords.has(exact) || seenKeywords.has(exact)) return;
        seenKeywords.add(exact);
        newMappingRules.push({ id: genId(), keyword: exact, customer: c });
      });
      if (!newMappingRules.length) return prev;
      const next = [...newMappingRules, ...prev];
      scheduleSave('customerMapping', () => window.storage.set(CUSTOMER_MAPPING_KEY, JSON.stringify(next), false).catch(() => {}));
      return next;
    });
  };
  const matchCustomer = (row) => {
    const hint = (row.customerHint || '').trim();
    const d = (row.description || '').toLowerCase();
    if (hint) {
      // A dispatch bill's Party field often carries a full legal name ("Anmol Industries
      // Ltd.") rather than the short name we already track ("Anmol"). Before treating this
      // hint as a brand-new customer, check it against customers we already know — anyone
      // with a tracked Sheet, or anyone already used in Customer Mapping. If the hint
      // contains (or is contained by) a known customer's name, route there instead of
      // spinning up a disconnected duplicate. This is what makes it sustainable: a new
      // legal-name variant of an EXISTING customer resolves automatically from now on, no
      // code change needed — only a genuinely new customer still lands here as "new," and
      // that just needs a Customer Mapping keyword rule (added from the UI, not code).
      const hintLower = hint.toLowerCase();
      // Explicit, exact alias someone has already taught (see Customer Name Aliases) — checked before
      // the fuzzy guess below since it's unambiguous by construction.
      const aliasHit = customerNameAliases.find(a => (a.alias || '').trim().toLowerCase() === hintLower);
      if (aliasHit) return aliasHit.customer;
      const knownCustomers = new Set([
        ...customerSheetIds.map(c => c.customer),
        ...customerMapping.map(r => r.customer),
      ].filter(Boolean));
      for (const known of knownCustomers) {
        const knownLower = known.toLowerCase();
        if (hintLower.includes(knownLower) || knownLower.includes(hintLower)) return known;
      }
      return hint.charAt(0).toUpperCase() + hint.slice(1).toLowerCase();
    }
    for (const rule of customerMapping) {
      if (rule.keyword && d.includes(rule.keyword.toLowerCase())) return rule.customer || 'Unassigned';
    }
    // THE LIVE GAP, confirmed directly against the real test environment, 2026-10-14: a Production
    // Register row read as "T 50 32g x 120 PKT" never matched the Customer Mapping rule keyed
    // "t 50 32g * 120 pkt" — correctly taught, correctly pointing at DIAMOND, sitting right there in
    // Customer Mapping — because the raw substring check above is plain, unnormalized text: "x" and "*"
    // are the exact same real-world pack-count separator (the Sheet itself writes it as "*", the
    // register as "x"), but `.includes()` on raw lowercase text treats them as different characters, so
    // the row fell through to "Unassigned" every time despite being completely unambiguous. Every OTHER
    // matching step in this app (catalog lookup, dedup, block titles) already runs through
    // normalizeForCatalogMatch for exactly this reason — this is the one place that still didn't. Tried
    // only as a FALLBACK, after every raw-text rule has already had its shot, so no keyword that already
    // matches today can ever match a DIFFERENT rule because of this — it only rescues rows that
    // currently fall all the way through to Unassigned for no real reason.
    const normalizedDescription = normalizeForCatalogMatch(row.description || '');
    if (normalizedDescription) {
      for (const rule of customerMapping) {
        const normalizedKeyword = normalizeForCatalogMatch(rule.keyword || '');
        if (normalizedKeyword && normalizedDescription.includes(normalizedKeyword)) return rule.customer || 'Unassigned';
      }
    }
    return 'Unassigned';
  };
  // Strips a trailing "x<digits>"/"×<digits>" pack-count — e.g. "Kaju Bake 65g x60" -> "Kaju Bake
  // 65g" — the SAME pattern normalizeForCatalogMatch strips below. That day's carton count isn't part
  // of the item's identity: the same physical item shows up with a different count on every
  // production day, and without stripping it here too, "Kaju Bake 65g x60" and "Kaju Bake 65g x40"
  // (or a day with no count at all, just "Kaju Bake 65g") would each become a SEPARATE stock group —
  // fragmenting one item's ledger into several, each looking like its own new, disconnected variant.
  const stripPackCount = (s) => (s || '').replace(/\s*[x×]\s*\d+\s*$/i, '').trim();
  // NOTE: this used to also strip "container"/"lid"/"jumbo"/"j" as noise words — found while testing
  // the fix above that this silently merges GENUINELY DIFFERENT real items into one stock group,
  // because both words normalize to nothing: "IT 500 Lid" and "IT 500 Container" both became "it500";
  // "IT 500 Container" and "IT 500 Jumbo Container" (two separate real rows in Bindal's own summary
  // sheet) both became "it500" too. That's a silent-data-merging bug — production/dispatch quantities
  // for two different physical items would get added into one blended ledger. Fixed the same way
  // normalizeForCatalogMatch already handles this below: FOLD the "cont" abbreviation into "container"
  // instead of erasing it, and only strip words that are genuinely never part of an item's identity
  // (pure packaging/count units).
  const normalizeVariant = (description) => {
    // Expand taught abbreviations FIRST — "IT 500 J Cont" and "IT 500 Jumbo Cont" are the same real
    // item written two different ways, and should land in the same group; without this they normalize
    // to different keys and silently fragment into two "different" items.
    let s = stripPackCount(applyAbbreviations(description)).toLowerCase();
    s = s.replace(/\(diamond\)/g, '');
    s = s.replace(/\bcorrugated box\b/g, '');
    s = s.replace(/\bcont\.?\b/g, 'container');
    s = s.replace(/\b(pkt|pkts|pcs|nos)\b/g, '');
    s = s.replace(/[^a-z0-9]/g, '');
    return s.trim();
  };
  /* -------- customer stock: combine confirmed Production Register rows (stock in) with confirmed
     Customer Dispatch Bill rows (stock out), grouped by customer + variant -------- */
  const pendingProductionRows = production.filter(row => (row.description || '').trim() && !row.stockConfirmed);
  const pendingDispatchRows = customerDispatch.filter(row => (row.description || '').trim() && !row.stockConfirmed);
  const confirmedProductionRows = production.filter(row => (row.description || '').trim() && row.stockConfirmed);
  const confirmedDispatchRows = customerDispatch.filter(row => (row.description || '').trim() && row.stockConfirmed);
  const confirmStockRow = (registerKey, row, chosenCustomer) => {
    // NOTE: must be `||`, not `??` — every fresh row starts with confirmedCustomer as '' (empty
    // string, not null/undefined), so `??` would treat that '' as "already chosen" and never fall
    // through to the matched suggestion, silently confirming everything as Unassigned.
    const customer = (chosenCustomer || row.confirmedCustomer || matchCustomer(row)).trim() || 'Unassigned';
    // A dispatch bill's Party field (or a production row's bracketed name) is "as written" real-world
    // text — a legal-name variant, a typo, whatever. Whenever confirming lands this row on a REAL
    // customer that's spelled differently from that raw text, remember the mapping so the next bill
    // that says the exact same thing routes straight there next time, no re-picking needed. No-ops
    // automatically when the hint already IS the customer name, or when there's nothing to learn.
    const rawHint = (row.customerHint || '').trim();
    if (rawHint && customer !== 'Unassigned') registerCustomerNameAlias(rawHint, customer);
    // If a Sheet tab (and optionally a block) was picked right here on the Pending Review row for an
    // item the Product Catalog didn't already know, register it now — same alias mechanism as Customer
    // Stock's "not routed" flow, just settled in this same confirm step instead of a second pass later.
    const tabBlockDraft = pendingTabBlockForms[row.id];
    const draftSheetGroup = (tabBlockDraft && tabBlockDraft.sheetGroup || '').trim();
    if (customer !== 'Unassigned' && draftSheetGroup) {
      const description = (row.description || '').trim();
      const block = (tabBlockDraft.block || description).trim();
      registerAliases(customer, [description], draftSheetGroup, block);
    }
    // A manual correction to an already-matched row's Sheet tab/Block (see manualTabBlockOverrides) is
    // registered as an alias too, same as a first-time pick above, so the correction sticks for the
    // next item that says the same thing instead of needing to be re-typed every time.
    const manualOverride = manualTabBlockOverrides[row.id];
    const manualSheetGroup = (manualOverride && manualOverride.sheetGroup || '').trim();
    if (customer !== 'Unassigned' && manualSheetGroup) {
      const description = (row.description || '').trim();
      const block = (manualOverride.block || description).trim();
      registerAliases(customer, [description], manualSheetGroup, block);
    }
    registerSetters[registerKey](prev => {
      const next = prev.map(r => r.id === row.id ? { ...r, confirmedCustomer: customer, stockConfirmed: true } : r);
      persist(registerKey, next);
      return next;
    });
    if (tabBlockDraft) setPendingTabBlockForms(prev => { const next = { ...prev }; delete next[row.id]; return next; });
    if (manualOverride) setManualTabBlockOverrides(prev => { const next = { ...prev }; delete next[row.id]; return next; });
  };
  // The ONE way any pending row gets confirmed, anywhere in this app — the bulk "Push to Sheet"
  // button, the per-group confirm, and the single-row confirm icon all call this same function.
  // Confirming a row without pushing it used to be possible (a separate confirmStockRow-only path on
  // the single-row and group buttons) and it was a real trap: a row confirmed that way vanishes from
  // Pending Review immediately, with nothing in the UI showing it's still sitting there unsent — it
  // would only ever surface again, invisibly bundled in, the next time ANYTHING else got pushed for
  // that same customer. Confirmed directly as genuinely confusing: a push reported "5 items" when only
  // 4 rows were visible anywhere on screen, the 5th being exactly this kind of forgotten leftover.
  // Every confirm path now goes through here so a row is never left in that limbo state again — it's
  // either still pending (visible, actionable) or confirmed-and-pushed, never confirmed-and-forgotten.
  //
  // Must never silently confirm a row onto a fabricated new-customer guess — only rows that are either
  // already explicitly picked (row.confirmedCustomer set via the dropdown) or whose automatic guess is
  // a real known customer get confirmed and pushed. Anything genuinely unresolved is left pending and
  // reported, so it gets a deliberate pick instead of a phantom customer.
  //
  // Pushes EXACTLY these rows — nothing else, ever. This used to hand off to pushCustomerSheetNow via a
  // queued customer name, which then rebuilt its OWN payload from "everything currently unpushed for
  // that customer" — meaning a push could silently include something confirmed in a completely earlier,
  // unrelated action. Explicit instruction after that caused real confusion and a real duplicated row:
  // a push must only ever send what was just confirmed in THIS action. So the confirmed row objects are
  // built right here, in memory, and handed straight to pushCustomerSheetNow — no re-reading of register
  // state, no rebuilt "what's outstanding" sweep, no render-cycle wait.
  //
  // Committing to the register (confirmStockRow — sets stockConfirmed, registers catalog/name aliases)
  // is deliberately DEFERRED until pushCustomerSheetNow's own confirm() dialog is actually accepted, not
  // done eagerly here. It used to run immediately, before the dialog even appeared — so clicking Cancel
  // on "Send 4 items to X?" still silently confirmed those rows and removed them from Pending Review,
  // even though nothing was actually sent. Per explicit instruction: Cancel must mean nothing happened
  // at all — the rows stay exactly as they were, still pending, still visible, still editable. Only an
  // actual Discard (deleteRow/deleteRows) removes a row now, and that already deletes it from the
  // register outright, not just from this view.
  const pushPendingRows = (registerKey, rows) => {
    const resolved = rows.filter(r => r.confirmedCustomer || isKnownCustomerGuess(r));
    const skipped = rows.length - resolved.length;
    // Still waiting on the eager, non-debounced review fetch for this customer (see
    // isReviewReadyForCustomer) — pushing now would risk treating a genuinely-matched item as
    // unmatched just because its real Sheet data hasn't loaded yet. Hold these rows back entirely;
    // they stay pending and visibly "(checking…)" until the fetch completes, then push normally.
    const notYetReady = resolved.filter(r => {
      const customer = (r.confirmedCustomer || matchCustomer(r)).trim();
      return customer && !isReviewReadyForCustomer(customer);
    });
    const readyRows = resolved.filter(r => !notYetReady.includes(r));
    const byCustomer = new Map(); // customer -> { rows: [...], routingOverrides: {...}, commit: fn }
    readyRows.forEach(r => {
      const customer = (r.confirmedCustomer || matchCustomer(r)).trim() || 'Unassigned';
      if (customer === 'Unassigned') return; // never auto-pushed — needs a deliberate pick first
      if (!byCustomer.has(customer)) byCustomer.set(customer, { rows: [], routingOverrides: {}, commits: [] });
      const bucket = byCustomer.get(customer);
      bucket.rows.push({ ...r, confirmedCustomer: customer, stockConfirmed: true });
      // Carries its own description (not just a bare commit fn) so commitAll can withhold exactly the
      // rows whose item turns out NOT to really match a real Sheet block (see onConfirmed below) — a
      // row must never get silently confirmed/removed from Pending Review for an item that didn't
      // actually get sent, even though the dialog the user accepted said it would be.
      bucket.commits.push({ description: r.description || '', run: () => confirmStockRow(registerKey, r, customer) });
      // Read now, not inside the deferred commit — pendingTabBlockForms[r.id] only exists while the row
      // is genuinely still pending; confirmStockRow itself clears it once it actually runs.
      //
      // THE LIVE BUG, confirmed directly against the real test environment, 2026-10-14: "Vishesh 100
      // ML" showed correctly matched (catalog block "100 ML", genuinely real) and still got refused by
      // the server for trying to create a brand-new block literally titled "Vishesh 100 ML" — the row's
      // own raw description. Root cause: pendingTabBlockForms[r.id] is read and trusted UNCONDITIONALLY
      // here, with no check for whether the row still actually needs it. A draft left over from BEFORE
      // the row became correctly catalog-matched (Sheet Tab picked, Block left blank — which the picker
      // itself labels "blank = new block", correct for a genuinely new item at the time) survives in
      // this plain useState across renders. Once the row later resolves to a real catalog match, this
      // stale draft is still here, still gets read, and — worse — because it's placed into
      // routingOverrides, buildCustomerSheetPayloadFromRows treats it as a DELIBERATE pick and skips its
      // own realBlocks safety check entirely, so the raw-description fallback for a blank Block sails
      // straight through to the server instead of being caught. A draft only ever belongs in
      // routingOverrides while the row still genuinely needs picking — once it's resolved some other
      // way (a fresh catalog entry, a newly-synced real block), the leftover draft must be ignored, not
      // trusted as if a person had just picked it.
      const catalogEntryForRow = getCatalogEntryForItem(customer, r.description);
      const stillNeedsPicker = !catalogEntryForRow || !isCatalogEntryBlockReal(customer, catalogEntryForRow, r.description);
      const tabBlockDraft = stillNeedsPicker ? pendingTabBlockForms[r.id] : undefined;
      const draftSheetGroup = (tabBlockDraft && tabBlockDraft.sheetGroup || '').trim();
      if (draftSheetGroup) {
        const key = normalizeForCatalogMatch(r.description || '');
        bucket.routingOverrides[key] = { sheetGroup: draftSheetGroup, block: (tabBlockDraft.block || r.description || '').trim() };
      }
      // The Sheet tab / Block cells stay editable even once a row is already correctly catalog-matched
      // (so a wrong auto-match can be corrected by hand) — tracked in a SEPARATE bucket from the
      // "still needs a picker" draft above, so a leftover stale draft from before the row resolved can
      // never be mistaken for a deliberate correction made after it resolved (the exact live bug the
      // stillNeedsPicker gate above already exists to prevent).
      const manualOverride = manualTabBlockOverrides[r.id];
      const manualSheetGroup = (manualOverride && manualOverride.sheetGroup || '').trim();
      if (!stillNeedsPicker && manualSheetGroup) {
        const key = normalizeForCatalogMatch(r.description || '');
        bucket.routingOverrides[key] = { sheetGroup: manualSheetGroup, block: (manualOverride.block || r.description || '').trim() };
      }
    });
    if (skipped > 0) window.alert(`Skipped ${skipped} row${skipped === 1 ? '' : 's'} whose customer couldn't be matched automatically — pick a customer in the dropdown for ${skipped === 1 ? 'it' : 'them'}, then push again.`);
    if (notYetReady.length > 0) window.alert(`Skipped ${notYetReady.length} row${notYetReady.length === 1 ? '' : 's'} still checking the real Sheet for ${notYetReady.length === 1 ? 'its' : 'their'} customer — wait a moment for "(checking…)" to resolve, then push again.`);
    // Sequential, one customer fully before the next starts — not Promise.all/forEach-fire-all.
    // Confirmed directly as a real, live failure (2026-11-21): a single bulk push spanning several
    // customers (each with its own preview/verify read, its own push read, its own post-push mirror
    // read) fired all of them concurrently, comfortably enough reads in one tight window to trip
    // Google's per-user read quota partway through — on a push covering nothing unusual in size (a
    // few dozen rows). withGoogleApiRetry (server/lib/sheets.js) now retries a single momentarily-
    // rate-limited call on its own, but spreading N customers' read bursts out across time, instead of
    // firing them all at once, is what keeps the burst from needing that retry margin in the first
    // place. A customer whose push is slow (or itself queued/retrying) no longer makes every other
    // customer's push wait behind IT — this only serializes the START of each customer's own push;
    // pushCustomerSheetNow's own in-flight/queueing logic still applies per customer exactly as before.
    (async () => {
      for (const [customer, { rows: confirmedRows, routingOverrides, commits }] of byCustomer) {
        // Called with pushCustomerSheetNow's own `unmatched` list (description strings) once the user
        // has accepted the confirm() dialog — any row whose description is in that list did NOT
        // actually get sent (its block didn't check out against the real Sheet, fresh), so it must stay
        // exactly as it was: still pending, still visible, still showing the Tab/Block picker, never
        // silently confirmed.
        const commitAll = (unmatchedDescriptions = []) => {
          const skip = new Set((unmatchedDescriptions || []).map(d => normalizeForCatalogMatch(d)));
          commits.forEach(({ description, run }) => { if (!skip.has(normalizeForCatalogMatch(description))) run(); });
        };
        // No Sheet linked yet — nothing to push to, so there's no confirm() dialog to gate on; commit
        // straight away, exactly like before. Only the "there IS a Sheet, and a push dialog is about to
        // ask" path needs the defer-until-accepted treatment.
        if (!getCustomerSheetId(customer).trim()) { commitAll(); continue; }
        await pushCustomerSheetNow(
          customer,
          registerKey === 'production' ? confirmedRows : [],
          registerKey === 'customerDispatch' ? confirmedRows : [],
          routingOverrides,
          commitAll,
        );
      }
    })();
  };
  const updatePendingCustomer = (registerKey) => (id, value) => {
    registerSetters[registerKey](prev => {
      const next = prev.map(r => r.id === id ? { ...r, confirmedCustomer: value } : r);
      persist(registerKey, next);
      return next;
    });
  };
  // Same real-world invoice/party almost always means several pending rows in a row — picking a
  // customer separately for each line item of the same bill is exactly the busywork this avoids. Rows
  // are grouped by the raw text that produced them (customerHint for production, Party/customerHint
  // for dispatch; falls back to Invoice No if that's blank), so one dropdown pick applies to every
  // line of that same bill at once.
  const groupKeyForRow = (row) => (row.customerHint || '').trim() || (row.invoice_no || '').trim();
  const buildPendingGroups = (rows) => {
    const map = {};
    rows.forEach(row => {
      const key = groupKeyForRow(row);
      if (!key) return;
      if (!map[key]) map[key] = [];
      map[key].push(row);
    });
    // Only surface groups that actually need the help: more than one row, sharing a raw hint, with at
    // least one row still lacking both an explicit pick and a resolvable automatic guess — otherwise
    // "Push to Sheet" already handles it without any extra UI.
    return Object.entries(map)
      .map(([key, groupRows]) => ({ key, rows: groupRows }))
      .filter(g => g.rows.length > 1 && g.rows.some(r => !r.confirmedCustomer && !isKnownCustomerGuess(r)));
  };
  const updatePendingCustomerBulk = (registerKey) => (ids, value) => {
    registerSetters[registerKey](prev => {
      const idSet = new Set(ids);
      const next = prev.map(r => idSet.has(r.id) ? { ...r, confirmedCustomer: value } : r);
      persist(registerKey, next);
      return next;
    });
  };
  // Shared by customerStockGroups (the full-history view this page displays and searches) and the
  // push-payload builder (buildCustomerSheetPayload), which needs this exact same customer+item+date
  // merge run over only the not-yet-pushed subset of rows — one implementation so the two can never
  // disagree about how a date's production+dispatch gets combined.
  const buildStockGroupsFrom = (productionRows, dispatchRows) => {
    const groups = {};
    // Merges by DATE within each customer+item group — a Production Register row and a Customer
    // Dispatch Bill row landing on the same date are two separate approvals (confirmed independently,
    // on their own timelines, in their own registers) but describe ONE real row in the real Sheet, so
    // they combine into one ledger entry here rather than becoming two competing half-rows that each
    // show 0 in the column the other one owns. Production Register rows can ALSO carry their own
    // handwritten dispatch figure (noted on the same page) — that's a second, independent source of
    // dispatch for the same date, summed in alongside any dispatch bill's quantity, not overwritten by
    // it. `productionIds`/`dispatchIds` keep every contributing row's real id (there can be more than
    // one dispatch bill for the same item on the same day), so a delete on the merged row can still
    // reach back to the exact underlying register row(s) it came from, and so a push can mark exactly
    // those ids as pushed once it succeeds.
    const addEntry = (row, source) => {
      const customer = row.confirmedCustomer || matchCustomer(row);
      const variantKey = normalizeVariant(row.description);
      const key = `${customer}||${variantKey}`;
      // Display description is the pack-count-stripped, clean item name — not whichever day's raw
      // register wording happened to create this group first. Without this, the group's permanent
      // label (and the Sheet tab this pushes to) would be whatever pack count was on THAT entry,
      // e.g. "Kaju Bake 65g x60" forever, even on a day production ran a batch of 40 instead.
      if (!groups[key]) groups[key] = { id: key, customer, description: stripPackCount(row.description) || row.description, byDate: {} };
      const dateKey = dateSortKey(row.date);
      if (!groups[key].byDate[dateKey]) {
        groups[key].byDate[dateKey] = { date: row.date, pieces: 0, dispatch: 0, productionIds: [], dispatchIds: [], hasDispatch: false };
      }
      const entry = groups[key].byDate[dateKey];
      if (source === 'production') {
        entry.pieces += num(row.pieces);
        entry.productionIds.push(row.id);
        // The Production Register's own handwritten dispatch column, if noted — a second, independent
        // source of dispatch for the same date. Only counts as a real dispatch opinion when it's
        // actually non-zero; a blank/0 handwritten field isn't "we know dispatch was zero," it's just
        // that column going unused, same as everywhere else in this app.
        const handDispatch = num(row.dispatch);
        if (handDispatch) { entry.dispatch += handDispatch; entry.hasDispatch = true; }
      } else {
        entry.dispatch += num(row.quantity);
        entry.dispatchIds.push(row.id);
        entry.hasDispatch = true;
      }
    };
    productionRows.forEach(row => addEntry(row, 'production'));
    dispatchRows.forEach(row => addEntry(row, 'customerDispatch'));
    return Object.values(groups).map(g => {
      const sorted = Object.values(g.byDate).sort((a, b) => dateSortKey(a.date).localeCompare(dateSortKey(b.date)));
      let running = 0;
      const ledger = sorted.map(e => {
        const opening = running;
        running = opening + num(e.pieces) - num(e.dispatch);
        return { ...e, opening, closing: running };
      });
      const totalProduction = sorted.reduce((s, e) => s + num(e.pieces), 0);
      const totalDispatch = sorted.reduce((s, e) => s + num(e.dispatch), 0);
      return { id: g.id, customer: g.customer, description: g.description, ledger, totalProduction, totalDispatch, closingBalance: running };
    });
  };
  const customerStockGroups = buildStockGroupsFrom(confirmedProductionRows, confirmedDispatchRows);
  const customerNames = Array.from(new Set(customerStockGroups.map(g => g.customer))).sort((a, b) => (a === 'Unassigned') - (b === 'Unassigned') || a.localeCompare(b));
  // Every flat register the topbar search box can look through — one entry per register, carrying its
  // own rows/columns so the results panel can render each with the exact same EditableTable used on
  // that register's own tab (fix a row right from the search results, no need to go find it by hand).
  const SEARCHABLE_REGISTERS = [
    { key: 'rawMaterialIn', label: 'Raw Material Register', rows: rawMaterialIn, columns: COLUMNS.rawMaterialIn },
    { key: 'rawMaterialLeftover', label: 'Raw Material Register — Tukda', rows: rawMaterialLeftover, columns: COLUMNS.rawMaterialLeftover },
    { key: 'consumption', label: 'Consumption', rows: consumption, columns: COLUMNS.consumption },
    { key: 'production', label: 'Production Register', rows: production, columns: COLUMNS.production },
    { key: 'customerDispatch', label: 'Customer Dispatch Bills', rows: customerDispatch, columns: COLUMNS.customerDispatch },
    { key: 'daburSpecs', label: 'Dabur — Cutting Specs', rows: daburSpecs, columns: COLUMNS.daburSpecCutting },
    { key: 'daburPO', label: 'Dabur — Pending PO', rows: daburPO, columns: COLUMNS.daburPO },
    { key: 'daburDispatch', label: 'Dabur — Dispatch Log', rows: daburDispatch, columns: COLUMNS.daburDispatch },
  ];
  // Plain case-insensitive substring match against every column's own displayed value — deliberately
  // simple (no fuzzy matching, no per-register special-casing) so the same box that used to only search
  // Production's Party field for Order Availability Check now finds a party name, an item description,
  // an invoice number, a PO number, anything, in whichever register it actually lives in. The Customer
  // Stock match is kept separate from the register matches (not just another "register") since it's the
  // one search result showing the produced/dispatched/balance-so-far numbers the old dedicated check
  // used to show, matched against the customer name and item description together. The Customer Sheets
  // Mirror match is ALSO kept separate — it's read-only (reflects each customer's real, external Sheet;
  // editing a search result row there would silently diverge from the real Sheet instead of fixing
  // anything), and can genuinely be large across many customers/blocks/dates, so it's capped rather than
  // ever rendering an unbounded table.
  const MIRROR_SEARCH_RESULT_CAP = 300;
  const globalSearchResults = (() => {
    const q = globalQuery.trim().toLowerCase();
    if (!q) return null;
    const registerMatches = SEARCHABLE_REGISTERS
      .map(reg => ({ ...reg, rows: reg.rows.filter(row => reg.columns.some(c => String(row[c.key] ?? '').toLowerCase().includes(q))) }))
      .filter(reg => reg.rows.length > 0);
    const stockMatches = customerStockGroups.filter(g => g.customer.toLowerCase().includes(q) || g.description.toLowerCase().includes(q));
    const allMirrorMatches = customerSheetsMirror.filter(r =>
      r.customer.toLowerCase().includes(q) || r.sheetTab.toLowerCase().includes(q) || r.block.toLowerCase().includes(q) || String(r.date || '').toLowerCase().includes(q)
    );
    const mirrorMatches = allMirrorMatches.slice(0, MIRROR_SEARCH_RESULT_CAP);
    const mirrorMatchesTruncated = allMirrorMatches.length > MIRROR_SEARCH_RESULT_CAP;
    return { registerMatches, stockMatches, mirrorMatches, mirrorMatchesTotal: allMirrorMatches.length, mirrorMatchesTruncated };
  })();
  /* -------- Customer Sheets: push a customer's stock ledger out to THEIR OWN separate Google
     Sheet (not a tab on this app's main sheet) — matching the real BINDAL STOCK.xlsx / DIAMOND.xlsx /
     anmol stock dec 22.xlsx layout exactly: one tab per base item ("IT 500", "Digestive", "CREAM"),
     with every variant of that item as its own side-by-side table within that tab. This is a
     write-only computed mirror (the Production Register and Customer Dispatch Bills stay the real
     source of truth) and is pushed ONLY when you click "Push to Sheet" on the Customer Stock tab,
     right under that customer's own preview — never automatically. The item/variant tabs are MERGED,
     never overwritten: the backend reads what's
     already in each tab first and only appends rows for dates it doesn't already have there, using
     the SAME formula convention already used throughout the real file (Opening references the
     previous row's Closing cell, Closing = Opening+Production-Dispatch) — anything already in the
     sheet, pushed by the app before or typed in by hand, is never touched, not even to re-write it
     unchanged. The "summary" tab is never read or written at all: it's a handful of formulas that
     already point at each item's block's own last row, so it keeps calculating itself correctly for
     as long as a block only ever grows downward. */
  // "Unassigned" is deliberately excluded here — it's not a real customer with a Sheet to push to, so
  // it should never get a Sheet-ID field, a Push button, or a preview/review panel. It's just the
  // holding pen for register/dispatch rows that didn't match any customer at all (a DIFFERENT,
  // earlier problem than an item not matching a customer's catalog) — those get resolved by fixing
  // Customer Mapping and re-syncing, not by pushing anything for "Unassigned" itself.
  const allCustomerTabNames = Array.from(new Set([
    ...productCatalog.map(c => c.customer),
    ...customerNames,
  ])).filter(c => c && c !== 'Unassigned');
  // A guess is "known" when matchCustomer resolved the row to a real, already-tracked customer (an
  // alias hit, a Customer Mapping rule, or a fuzzy legal-name match) or explicitly to 'Unassigned'.
  // It's "unknown" only in the one fallback case matchCustomer has left: a hint that didn't match
  // anything, title-cased and returned as-is — a fabricated new-customer guess that should never be
  // silently confirmed. Used to decide whether the Pending Review dropdown can safely pre-select the
  // guess, or must force an explicit pick instead.
  const isKnownCustomerGuess = (row) => {
    const guess = (row.confirmedCustomer || matchCustomer(row)).trim();
    return guess === 'Unassigned' || allCustomerTabNames.includes(guess);
  };
  // Row-level highlight for the Production Register and Customer Dispatch Bills tabs themselves — so
  // a row that's confirmed-but-Unassigned, or still pending with no resolvable customer, is easy to
  // spot right there (and delete, if that's the right call) without having to go hunt for it on the
  // Customer Stock tab. Clears itself the instant the row gets a real customer — nothing to "undo" by
  // hand. Rows with no description are the shade/size/GSM style entries that never feed Customer Stock
  // at all, so they're never in scope for this.
  const needsCustomerHighlight = (row) => {
    if (!(row.description || '').trim()) return false;
    if (row.stockConfirmed) return (row.confirmedCustomer || '').trim() === 'Unassigned';
    return !isKnownCustomerGuess(row);
  };
  // Groups this customer's variant ledgers under the tab name (sheetGroup) their catalog entry
  // says they belong to. A variant whose description doesn't exactly match any catalog item for
  // this customer falls back to using its own description as the tab name AND is flagged in
  // `unmatched` — surfaced as a warning before pushing, since an unmapped/misspelled item (e.g. a
  // dispatch bill saying "HANDLE LOCK" when the catalog only knows "Tijori Handle") would otherwise
  // silently land in the wrong tab of a sheet that looks like an official customer record.
  // Dispatch bills and handwritten ledgers routinely abbreviate ("IT 500 CONT" for what the catalog
  // calls "IT 500 Container") — a plain case-insensitive string match would flag nearly everything
  // as unmapped. This folds that one specific abbreviation and strips spacing/punctuation noise, but
  // deliberately does NOT strip words like "Lid"/"Container" themselves (unlike normalizeVariant
  // above) — those are exactly what tells two real catalog entries apart, so erasing them would
  // silently merge "IT 500 Lid" and "IT 500 Container" into looking like the same item. Verified
  // against all 4 real dispatch bills: correctly matches every real abbreviation variant, and still
  // correctly flags a genuinely different name ("HANDLE LOCK" vs. catalog's "Tijori Handle") as
  // unmatched rather than guessing.
  //
  // The Production Register has its own systematic abbreviation, found by tracing a real scanned
  // page (Anmol, Dec 2025) through this exact matching logic: every entry is written as "<item> x<N>"
  // — e.g. "Hit & Run 128g x30", "Digestive 120g x60" — where "x<N>" is that day's carton/batch count,
  // NOT part of the item's own identity (the catalog just calls it "hit & run 128g" / "Digestive
  // 120g"). Without stripping it, EVERY register entry for an item whose catalog name has no such
  // suffix fails to match — which is exactly what was flooding customer sheets with one tab per
  // register line instead of grouping into the item's real tab. This strips a trailing "x<digits>"
  // (or "×<digits>") ONLY at the end of the string, so it's safe against catalog items whose own name
  // legitimately ends in a pack count written the OTHER way round ("64gm * 60pkt", "32g*144pkt" —
  // neither has a literal "x" immediately before the trailing digits, so neither is touched).
  const normalizeForCatalogMatch = (s) => applyAbbreviations(s || '')
    .toLowerCase()
    // "pkt"/"pkt." is pure packaging noise (pack-count units), not part of an item's identity — strip
    // the word itself first (no word-boundary requirement, since it's routinely glued straight onto a
    // digit with no space: "40pkt", "70pkt"). Stripping it here — rather than trying to match the whole
    // "x<N> pkt" phrase as one pattern — is what lets the trailing x<N> strip below actually reach the
    // end of the string in cases like "65g x 70 pkt", which previously survived untouched because the
    // string ended in "pkt", not a digit.
    .replace(/pkt\.?/g, '')
    // Trailing pack-count separator — Sheet block titles write this as "x", "×", or a bare "*"
    // ("35g*144", as opposed to the register's "35g x144"). All three mean the same thing here.
    //
    // Lookahead instead of a hard `$` anchor: a handwritten qualifier after the pack count ("T 50
    // 32G * 120 PKT new") used to survive completely untouched, since the old end-anchored version
    // only fired when the pack count was the literal last thing in the string. Confirmed directly as
    // a real re-upload case: the SAME physical row, same date, same exact piece count, read once as
    // "...PKT new" and once as "...PKT" (the handwritten annotation — actually a colour note, not
    // "new" at all — wasn't legible the second time) normalized to "t5032gnew" vs "t5032g", sharing
    // nothing recognizable, so the row silently looked brand new on re-upload instead of being
    // recognized as the one already confirmed. The lookahead only requires that nothing WITH A DIGIT
    // follows the matched pack count — i.e. it still only strips the LAST pack-count-shaped number in
    // the string, never one sitting mid-string before another real number — so this stays exactly as
    // safe as before for genuinely different items; it only stops refusing to strip the pack count
    // just because trailing text follows it.
    .replace(/\s*[x×*]\s*\d+(?=[^\d]*$)/i, '')
    // "gm" and "g" both mean grams — real Sheet block titles and the handwritten register don't agree
    // on which one to use for the same item ("64gm" vs "64g"), so fold "gm" down to "g" wherever it's
    // written immediately after a digit, before the final alphanumeric-only strip below would otherwise
    // let that one-letter difference silently keep them apart.
    .replace(/(\d)\s*gm\b/g, '$1g')
    .replace(/\bcont\.?\b/g, 'container')
    .replace(/[^a-z0-9]/g, '');
  // The Product Catalog entry (if any) a description already resolves to for this customer — i.e.
  // where it would land on push without needing a Sheet tab/Block picked for it anywhere. Used both to
  // decide whether the Pending Review tables need to show the tab/block picker for a row at confirm
  // time (before it's even reached Customer Stock's "not routed" fallback section), and, when it IS
  // already known, to actually show what it's routed to instead of just a blank dash.
  const getCatalogEntryForItem = (customer, description) => {
    if (!customer || customer === 'Unassigned') return null;
    const key = normalizeForCatalogMatch(description || '');
    return productCatalog.find(c => c.customer === customer && normalizeForCatalogMatch(c.item) === key) || null;
  };
  // Whether a catalog entry's resolved block (or, when block is blank, the item's own description —
  // see "blank = same as item name" on the Known Product Catalog) actually corresponds to a REAL block
  // already in that customer's real Sheet tab. A catalog entry existing at all used to be treated as
  // "this item is fully routed, no picker needed" — but a catalog entry can point at a block that
  // doesn't actually exist (a typo, or — the real case this was confirmed against — a punctuation
  // mismatch like "(new)" vs "new"), and nothing ever caught that: the row sailed through Pending
  // Review with no picker shown, then silently got a brand-new duplicate block on push instead of
  // being flagged for a person to look at.
  // Deliberately does NOT special-case "the tab has zero real blocks yet" as automatically fine
  // anymore — per explicit instruction: a new block is never created unless a person deliberately
  // assigned it, full stop, including a genuinely first-ever block for a brand-new tab. That used to
  // return true here (nothing to be ambiguous with yet), which silently created a real duplicate block
  // ("TOOTI FRUTI 28G * 120 PKT", right alongside the real "...PKT (new)" block the catalog should
  // have matched) — getRealBlocksForTab reads a separate, debounced background fetch that may simply
  // not have populated yet for this tab, which is indistinguishable from "genuinely empty" and was
  // being treated as permission to proceed. Now every unmatched case shows the picker and waits for an
  // actual person to look at it, whether that's because the tab is genuinely new or because its real
  // blocks just haven't loaded into this check yet — never a silent assumption either way.
  const isCatalogEntryBlockReal = (customer, catalogEntry, description) => {
    if (!catalogEntry) return true; // irrelevant — the caller already treats a missing entry as needing the picker
    const effectiveBlockTitle = (catalogEntry.block && catalogEntry.block.trim()) || description || '';
    const realBlocks = getRealBlocksForTab(customer, catalogEntry.sheetGroup);
    return realBlocks.some(rb => normalizeForCatalogMatch(rb) === normalizeForCatalogMatch(effectiveBlockTitle));
  };
  // Every real customer Sheet writes dates as dot-separated D.M.YY ("5.1.24", "26.1.24") — never with
  // Rows land in the ledger already dot-formatted now (normalizeDateToDots runs at extraction time,
  // see DOCUMENT_TYPES above) — this second call right before push is a safety net for anything that
  // reached the ledger some other way (a manually typed/edited row), not the primary defense anymore.
  // customer's own confirmed history — for showing "what's still outstanding" (the Customer Sheets tab
  // count, refreshReview's live diff/block-picker) — NOT for deciding what an actual push sends. An
  // explicit instruction after real confusion and a real duplicated row: pushing must never silently
  // sweep in anything beyond the exact rows just confirmed in THAT action, no matter what else happens
  // to be sitting around unpushed for the same customer. See pushCustomerSheetNow, the only place that
  // decides what actually gets sent — it calls buildCustomerSheetPayloadFromRows directly with the
  // specific rows it was handed, never this function.
  const buildCustomerSheetPayloadFromRows = (customer, productionRows, dispatchRows, routingOverrides = {}) => {
    const groups = buildStockGroupsFrom(productionRows, dispatchRows).filter(g => g.customer === customer);
    const unmatched = [];
    const tabsMap = {};
    groups.forEach(g => {
      const key = normalizeForCatalogMatch(g.description);
      // Resolved through the EXACT SAME getCatalogEntryForItem used everywhere else (Pending Review's
      // own display, and pushPendingRows' stillNeedsPicker gate) — confirmed directly as a real live bug
      // (2026-12-10): this used to re-derive its own sheetGroup/block lookup here with a plain forEach
      // over every catalog row for the customer, keyed by fuzzy match with LAST-ONE-WINS. When two
      // catalog rows happened to share the same fuzzy key (e.g. "T 50 32g x120PKT" vs "T 50 32g X120
      // PKT" — different raw spelling/casing, same item once normalized) but disagreed on Block,
      // Pending Review showed whichever row getCatalogEntryForItem's `.find()` hit FIRST (the correct
      // one), while this forEach silently ended up keyed to whichever row came LAST in the array (the
      // wrong one, "T 50 32G * 120 PKT (new)") — so the actual push posted to a different block than
      // what was ever shown on screen, with no warning. Calling the same single lookup function here
      // removes the second, independent implementation that could ever disagree with it.
      // A routingOverride (a tab/block just picked or corrected in THIS SAME action — see
      // pushPendingRows) is a deliberate, just-made choice and always wins over whatever the catalog says.
      const override = routingOverrides[key];
      const catalogEntry = getCatalogEntryForItem(customer, g.description);
      const sheetGroup = (override && override.sheetGroup) || (catalogEntry && (catalogEntry.sheetGroup || catalogEntry.item || '').trim());
      // An item with no catalog match must NEVER get pushed under its own improvised tab — that's
      // exactly what fragmented real customer sheets into one tab per pack-size variant instead of
      // one tab per product category. It's reported in `unmatched` so it's visible and fixable, but
      // it's excluded from itemGroups entirely: nothing gets written to the Sheet for it until it's
      // deliberately mapped in the Known Product Catalog with the exact wording that customer's own
      // Sheet uses for that variant's shared tab.
      if (!sheetGroup) { unmatched.push(g.description || '(blank description)'); return; }
      // blockTitleOverride from the catalog's stored alias->block mapping (see registerAliases) — set
      // automatically here so a wording once routed by hand through the block picker never needs to be
      // re-picked on a later push; an explicit routingOverride (picked fresh in THIS action) still wins
      // over this.
      const catalogBlock = (override && override.block) || (catalogEntry && catalogEntry.block && catalogEntry.block.trim()) || '';
      // A resolved block that doesn't match any real block in the tab is unsafe to silently create —
      // confirmed directly as the actual cause of two separate real duplicate blocks now ("T 50 32G *
      // 120 PKT (new)" vs "...new", purely a punctuation mismatch; "TOOTI FRUTI 28G * 120 PKT" created
      // fresh right alongside the real "...PKT (new)" block the catalog should have matched). Per
      // explicit instruction, this is never auto-created even for a tab with zero real blocks yet — a
      // new block is created ONLY when a person deliberately assigns it, no exception for "nothing to
      // be ambiguous with yet". Skipped ONLY when this item was JUST explicitly routed in THIS SAME
      // action (routingOverrides) — that's the deliberate, confirmed choice this check defers to.
      if (!override) {
        const effectiveBlockTitle = catalogBlock || g.description || 'Item';
        const realBlocks = getRealBlocksForTab(customer, sheetGroup);
        if (!realBlocks.some(rb => normalizeForCatalogMatch(rb) === normalizeForCatalogMatch(effectiveBlockTitle))) {
          unmatched.push(g.description || '(blank description)');
          return;
        }
      }
      if (!tabsMap[sheetGroup]) tabsMap[sheetGroup] = [];
      tabsMap[sheetGroup].push({
        title: g.description || 'Item',
        header: ['Date', 'Opening', 'Production', 'Dispatch', 'Closing'],
        // null (not 0) whenever this date has NO real production/dispatch entry behind it at all — a
        // dispatch bill has no opinion on production, and vice versa. A literal 0 would misrepresent a
        // column this upload has no opinion on as a confirmed zero.
        rows: g.ledger.map(e => [
          normalizeDateToDots(e.date), e.opening,
          (e.productionIds && e.productionIds.length) ? (e.pieces || 0) : null,
          e.hasDispatch ? (e.dispatch || 0) : null,
          e.closing,
        ]),
        // Parallel array to `rows` — which underlying Production/Customer Dispatch register row ids fed
        // each row, so pushCustomerSheetNow can mark exactly those ids pushedToSheet once the push
        // actually succeeds, and never sends this to the server (stripped before the fetch body is built).
        rowSourceIds: g.ledger.map(e => ({ productionIds: e.productionIds, dispatchIds: e.dispatchIds })),
        ...(catalogBlock ? { blockTitleOverride: catalogBlock } : {}),
      });
    });
    const itemGroups = Object.entries(tabsMap).map(([tabName, variants]) => ({ tabName, variants }));
    // No summary payload here on purpose — the real "summary" tab in every customer's own Sheet is a
    // handful of live formulas (one per item, pointing at that item's block's own last row), which
    // already keeps itself correct as long as the app only ever appends rows to a block and never
    // rewrites it. The app never reads or writes that tab at all now, for any customer.
    return { itemGroups, unmatched: Array.from(new Set(unmatched)) };
  };
  // Display-only view of everything still outstanding (confirmed, not yet pushed) for a customer —
  // used purely to show counts/diffs on screen. Never used to decide what a push actually sends; see
  // buildCustomerSheetPayloadFromRows above. excludedFromPush rows are left out entirely — set when a
  // person deletes a stale entry from the "Preview outstanding" list: the underlying register row is
  // NEVER touched or removed, it just permanently stops counting as outstanding, rather than coming
  // back the next time this is computed (which a one-push-only skip would have let happen).
  const buildCustomerSheetPayload = (customer) => buildCustomerSheetPayloadFromRows(
    customer,
    confirmedProductionRows.filter(row => !row.pushedToSheet && !row.excludedFromPush),
    confirmedDispatchRows.filter(row => !row.pushedToSheet && !row.excludedFromPush),
  );
  // reviewEdits[customer] is always empty now (see its declaration) — kept as a harmless no-op pass-
  // through rather than reworking every call site that still asks for the "edited" payload.
  const applyReviewEdits = (itemGroups, editsForCustomer) => {
    if (!editsForCustomer || !Object.keys(editsForCustomer).length) return itemGroups;
    const regrouped = {};
    itemGroups.forEach(g => (g.variants || []).forEach(v => {
      const e = editsForCustomer[v.title];
      const finalTab = (e && e.tabNameOverride && e.tabNameOverride.trim()) ? e.tabNameOverride.trim() : g.tabName;
      const deletedRows = (e && e.deletedRows) || {};
      const rows = (v.rows || [])
        .map((r, i) => {
          if (deletedRows[i]) return null;
          const re = e && e.rowEdits && e.rowEdits[i];
          if (!re) return r;
          return [
            re.date !== undefined ? re.date : r[0],
            r[1],
            (re.production !== undefined && re.production !== '') ? Number(re.production) : r[2],
            (re.dispatch !== undefined && re.dispatch !== '') ? Number(re.dispatch) : r[3],
            r[4],
          ];
        })
        .filter(Boolean);
      if (!regrouped[finalTab]) regrouped[finalTab] = [];
      // blockTitleOverride: which of the tab's REAL existing blocks this item was explicitly assigned
      // to — v.title itself (the item's real name) is never rewritten, so it keeps working as the
      // stable key reviewEdits is keyed by. Only sent when actually set, so an untouched item's
      // behavior is unchanged. reviewEdits is always empty now (see its declaration), so this whole
      // function is a no-op in practice — left in place rather than reworking every caller.
      const blockTitleOverride = (e && e.blockTitleOverride && e.blockTitleOverride.trim()) ? e.blockTitleOverride.trim() : undefined;
      regrouped[finalTab].push(blockTitleOverride ? { ...v, rows, blockTitleOverride } : { ...v, rows });
    }));
    return Object.entries(regrouped).map(([tabName, variants]) => ({ tabName, variants }));
  };
  const getEditedPayload = (customer) => {
    const { itemGroups, unmatched } = buildCustomerSheetPayload(customer);
    return { itemGroups: applyReviewEdits(itemGroups, reviewEdits[customer]), unmatched };
  };
  const getEditedPayloadFromRows = (customer, productionRows, dispatchRows, routingOverrides) => {
    const { itemGroups, unmatched } = buildCustomerSheetPayloadFromRows(customer, productionRows, dispatchRows, routingOverrides);
    return { itemGroups: applyReviewEdits(itemGroups, reviewEdits[customer]), unmatched };
  };
  // Declared up here (rather than down by the rest of their assign-form logic, further below) because
  // refreshReview/reviewRefreshKey read them and reviewRefreshKey's value is computed synchronously on
  // every render, not deferred inside a callback — referencing a later `const [x] = useState()` from
  // here would be a genuine temporal-dead-zone crash, not just a stale-closure issue.
  const [assignForms, setAssignForms] = useState({});
  const [unmatchedAssignForms, setUnmatchedAssignForms] = useState({}); // keyed by `${customer}::${description}`
  // Sheet tab / Block picked directly on a Pending Production/Dispatch Review row, for an item that
  // isn't in the Product Catalog yet — keyed by the register row's own id. Applied at confirm time (see
  // confirmStockRow) so an unknown item's routing is settled in the SAME step as picking its customer,
  // instead of needing a second pass through Customer Stock's "not routed" section afterward.
  const [pendingTabBlockForms, setPendingTabBlockForms] = useState({});
  const updatePendingTabBlockForm = (id, field, value) => setPendingTabBlockForms(prev => ({ ...prev, [id]: { ...prev[id], [field]: value } }));
  // A manual correction to the Sheet tab / Block of a row that's ALREADY correctly catalog-matched —
  // kept entirely separate from pendingTabBlockForms above (which only ever means "this row still
  // needs a first-time pick") so a leftover draft from before a row resolved can never be mistaken for
  // a deliberate edit made after it resolved. Keyed by the register row's own id, same as above.
  const [manualTabBlockOverrides, setManualTabBlockOverrides] = useState({});
  // `base` seeds the OTHER field (the one not being typed into right now) from whatever was showing
  // before this edit — the catalog's own pre-filled default on a first edit — so editing just the
  // Block field, say, can never blank out a Sheet tab the person never touched.
  const updateManualTabBlockOverride = (id, field, value, base) => setManualTabBlockOverrides(prev => ({ ...prev, [id]: { ...(prev[id] || base), [field]: value } }));
  // Dry-runs the CURRENT (edited) payload against the customer's real Sheet so the review area always
  // shows an accurate diff — old row (from the real Sheet, read fresh every time) next to the new
  // row(s) about to be appended — rather than a locally-guessed one. Called automatically whenever the
  // computed payload changes (a new register entry gets confirmed, a catalog mapping changes, or a
  // review edit is made), debounced below, and manually never needs to be triggered by hand.
  const refreshReview = async (customer) => {
    const sheetId = getCustomerSheetId(customer).trim();
    const { itemGroups } = getEditedPayload(customer);
    // Bare tab-name probes: whatever's currently typed into this customer's "Sheet tab" field on the
    // unassigned / not-yet-routed assign forms, even before anything is confirmed to land there. Sent
    // as tabName-only groups (no variants) so readPushState/previewCustomerSheet still read that tab's
    // REAL current blocks — otherwise a tab with zero currently-routed items never gets read at all,
    // and the Block picker for a customer whose items are ALL still unmatched would always show empty.
    const pendingRowsForCustomer = [...pendingProductionRows, ...pendingDispatchRows].filter(row => {
      const guess = row.confirmedCustomer || (isKnownCustomerGuess(row) ? matchCustomer(row) : '');
      return (guess || '').trim().toLowerCase() === customer.toLowerCase();
    });
    const probeTabNames = Array.from(new Set([
      ...Object.entries(unmatchedAssignForms)
        .filter(([key]) => key.startsWith(`${customer}::`))
        .map(([, f]) => (f.sheetGroup || '').trim()),
      ...Object.values(assignForms)
        .filter(f => (f.customer || '').trim().toLowerCase() === customer.toLowerCase())
        .map(f => (f.sheetGroup || '').trim()),
      ...pendingRowsForCustomer.map(row => ((pendingTabBlockForms[row.id] && pendingTabBlockForms[row.id].sheetGroup) || '').trim()),
      // THE LIVE GAP, confirmed directly against the real BINDAL test Sheet, 2026-10-14: a pending row
      // with a perfectly good Product Catalog mapping (sheetGroup "IT 500", real block "IT 500
      // CONTAINER" genuinely sitting in the Sheet) was NEVER actually checked, because nothing above
      // probes a row's catalog-suggested tab until a person has already started typing into its own
      // picker draft — which a row showing as "matched" obviously never does. Without this, every
      // first-time item (catalog-known but never before pushed/confirmed for this customer) was
      // structurally unable to ever resolve as matched, no matter how long you waited — this is NOT the
      // "still loading" race the checking-state fix addresses, it's that the real tab was simply never
      // asked for. Probing the catalog's own suggested tab for every pending row closes that gap.
      ...pendingRowsForCustomer.map(row => ((getCatalogEntryForItem(customer, row.description) || {}).sheetGroup || '').trim()),
    ].filter(Boolean)));
    // Deliberately NOT excluding a probe name just because it looks like it already matches an
    // itemGroups tab: real customer sheets routinely have trailing spaces / inconsistent casing in tab
    // names (see normalizeTabKey's comments), so a plain client-side string comparison here could
    // wrongly skip probing a tab whose REAL resolved name (only the backend actually knows it) differs
    // by exactly that kind of formatting — leaving the Block picker with nothing and no fallback. A
    // probe that turns out to duplicate an already-included tab just costs one harmless extra read.
    const newProbeNames = probeTabNames;
    const itemGroupsForPreview = [...itemGroups, ...newProbeNames.map(t => ({ tabName: t, variants: [] }))];
    // Still fire the preview call with an EMPTY itemGroups array when there's nothing routed/probed yet
    // — the backend reads the real Sheet's tab list regardless of itemGroups content (see readPushState),
    // so this is what makes existingTabNames available for the Sheet tab pickers even for a customer
    // with zero confirmed items so far, instead of only ever showing catalog-guessed tab names.
    if (!sheetId) { setReviewByCustomer(prev => ({ ...prev, [customer]: null })); return; }
    setReviewByCustomer(prev => ({ ...prev, [customer]: { ...(prev[customer] || {}), loading: true, error: '' } }));
    try {
      const res = await fetch('/api/customer-sheets/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ spreadsheetId: sheetId, itemGroups: itemGroupsForPreview }),
      });
      if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return; }
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        // Probe-only entries come back at the same positions they were appended at, in order — pull
        // their real block titles into a name -> titles map so the picker can look a typed Sheet tab
        // name up directly (exact string, same as what was sent), no tab-name re-normalization needed.
        const probedBlocksByTabName = {};
        newProbeNames.forEach((name, i) => {
          const t = (data.tabs || [])[itemGroups.length + i];
          probedBlocksByTabName[name] = (t && t.existingBlockTitles) || [];
        });
        setReviewByCustomer(prev => ({ ...prev, [customer]: { loading: false, error: '', tabs: data.tabs, existingTabNames: data.existingTabNames || [], probedBlocksByTabName } }));
      } else {
        setReviewByCustomer(prev => ({ ...prev, [customer]: { loading: false, error: data.error || `Preview failed (HTTP ${res.status}).`, tabs: [] } }));
      }
    } catch (e) {
      setReviewByCustomer(prev => ({ ...prev, [customer]: { loading: false, error: e.message || 'Network error — could not reach the server.', tabs: [] } }));
    }
  };
  // Real block titles for a customer's Sheet tab, sourced from whatever refreshReview last fetched —
  // checks an already-routed tab (`tabs`, matched by name) first, then a bare probe-only tab
  // (`probedBlocksByTabName`, keyed by the exact string sent). Shared by every Block picker in this app
  // (Customer Stock's unassigned/not-routed forms, Pending Review) so a typed Sheet tab name resolves to
  // the same real blocks no matter which form it's typed into.
  const getRealBlocksForTab = (customer, sheetGroup) => {
    const sg = (sheetGroup || '').trim();
    if (!sg) return [];
    const rev = reviewByCustomer[customer];
    if (!rev) return [];
    const matchedTab = (rev.tabs || []).find(t => t.tabName.toLowerCase() === sg.toLowerCase());
    if (matchedTab && matchedTab.existingBlockTitles) return matchedTab.existingBlockTitles;
    return (rev.probedBlocksByTabName && rev.probedBlocksByTabName[sg]) || [];
  };
  // Distinguishes "haven't actually checked this customer's real Sheet yet" from "checked it, and this
  // specific item's block genuinely isn't there" — getRealBlocksForTab itself can't tell these apart,
  // since reviewByCustomer[customer] being undefined (never fetched) and a loaded-but-genuinely-empty
  // tab both end up as []. Display-layer only: never used by anything that actually decides what gets
  // written to a Sheet (buildCustomerSheetPayloadFromRows' own check and verifyAgainstFreshBlocks are
  // untouched, and stay the real, final word on that). This exists so Pending Review can show "still
  // checking" instead of prematurely rendering "needs your input" for an item that would have matched
  // fine the moment the real data actually arrived — confirmed directly: a customer's entire pending
  // list showed every single row as needing a manual pick, including ones with a perfectly good,
  // previously-used catalog mapping, purely because the page had been open a few seconds, not because
  // any of them were actually wrong. A customer with no linked Sheet at all has nothing to check against
  // and is always considered ready — matches how push already treats that case (commits straight away).
  const isReviewReadyForCustomer = (customer) => {
    if (!customer) return false;
    if (!getCustomerSheetId(customer).trim()) return true;
    const rev = reviewByCustomer[customer];
    return !!rev && rev.loading !== true;
  };
  // Real Sheet tab names for a customer, straight from the customer's actual spreadsheet (see
  // refreshReview, which now fires even with nothing routed/probed yet purely to populate this) — used
  // ALONGSIDE whatever tab names the Product Catalog already knows, never instead of them, so a Sheet
  // tab picker always offers the real tabs even for a customer with zero catalog entries so far.
  const getRealTabNamesForCustomer = (customer) => (reviewByCustomer[customer] && reviewByCustomer[customer].existingTabNames) || [];
  // Block names already assigned to OTHER items under this same customer+Sheet tab in the Product
  // Catalog — e.g. if "Jeera Dhamal 35gm" already routes to block "jeera 35gm x 144" under tab "jeera",
  // that block should be offered as a pick for any OTHER item being routed to "jeera" too, even before
  // it's ever actually been pushed to the real Sheet (getRealBlocksForTab alone only knows about blocks
  // that already physically exist there, which a freshly-aliased-but-not-yet-pushed block never is).
  const getCatalogBlocksForTab = (customer, sheetGroup) => {
    const sg = (sheetGroup || '').trim().toLowerCase();
    if (!customer || !sg) return [];
    return Array.from(new Set(
      productCatalog
        .filter(c => c.customer === customer && (c.sheetGroup || c.item || '').trim().toLowerCase() === sg)
        .map(c => (c.block || c.item || '').trim())
    )).filter(Boolean);
  };
  // Keeps the underlying per-customer real-Sheet diff (existingTabNames/existingBlockTitles) fresh in
  // the background — the visible "Customer Ledgers" review UI this used to feed was removed (pushing
  // now happens straight from Pending Review, see pushPendingRows), but getRealTabNamesForCustomer/
  // getRealBlocksForTab still read this to populate the Sheet-tab/Block datalist suggestions there and
  // on Customer Sheets. Debounced so a burst of confirms (e.g. "Push to Sheet") triggers one preview
  // call per customer, not one per row.
  const reviewRefreshKey = JSON.stringify({
    groups: customerStockGroups.map(g => ({ c: g.customer, d: g.description, ledger: g.ledger })),
    catalog: productCatalog, sheetIds: customerSheetIds, edits: reviewEdits,
    // Sheet tab names typed into the not-yet-routed assign forms — included so pausing on a newly
    // typed tab name re-probes the real Sheet for that tab's blocks (see refreshReview).
    pendingTabs: [
      ...Object.entries(unmatchedAssignForms).map(([k, f]) => [k, f.sheetGroup || '']),
      ...Object.entries(assignForms).map(([k, f]) => [k, f.customer || '', f.sheetGroup || '']),
      ...Object.entries(pendingTabBlockForms).map(([k, f]) => [k, f.sheetGroup || '', f.block || '']),
      ...[...pendingProductionRows, ...pendingDispatchRows].map(r => [r.id, r.confirmedCustomer || '']),
    ],
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      allCustomerTabNames.forEach(customer => {
        if (getCustomerSheetId(customer).trim()) refreshReview(customer);
      });
    }, 700);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewRefreshKey]);
  // Fires the FIRST load for a customer immediately, not after the 700ms debounce above — specifically
  // for whoever already has a row sitting in Pending Review right now, since that's the moment "is this
  // actually matched" gets shown to a person, not some later background-convenience time. The general
  // debounced effect above still owns every RE-check after this (something edited, a new item appears,
  // etc.) — this only ever reaches past it for a customer reviewByCustomer has literally never heard of
  // yet, so it can't fire twice for the same customer and can't fight with the debounced effect's own
  // timing. Scoped to Pending Review specifically (not every customer in the account) so this doesn't
  // turn into a burst of Sheets reads for customers nobody is currently looking at.
  useEffect(() => {
    const neededCustomers = new Set(
      [...pendingProductionRows, ...pendingDispatchRows]
        .map(r => r.confirmedCustomer || (isKnownCustomerGuess(r) ? matchCustomer(r) : ''))
        .filter(Boolean)
    );
    neededCustomers.forEach(customer => {
      if (reviewByCustomer[customer] === undefined && getCustomerSheetId(customer).trim()) refreshReview(customer);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingProductionRows, pendingDispatchRows, customerSheetIds]);
  const persistCustomerSheetIds = (next) => {
    setCustomerSheetIds(next);
    scheduleSave('customer-sheet-ids', () => window.storage.set(CUSTOMER_SHEET_IDS_KEY, JSON.stringify(next), false).catch(() => {}));
  };
  // Lets every Sheet ID field accept either the raw ID or the full URL you'd copy straight out of the
  // browser's address bar (https://docs.google.com/spreadsheets/d/<ID>/edit#gid=0) — pulls just the ID
  // out of the URL so what's actually stored/sent to the backend is always the plain ID either way.
  // If it doesn't look like a Sheets URL, the input is trusted as-is (already a raw ID).
  const extractSheetIdFromInput = (raw) => {
    const s = (raw || '').trim();
    const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    return m ? m[1] : s;
  };
  const updateCustomerSheetId = (customer, rawInput) => {
    const sheetId = extractSheetIdFromInput(rawInput);
    const exists = customerSheetIds.some(c => c.customer === customer);
    const next = exists
      ? customerSheetIds.map(c => c.customer === customer ? { ...c, sheetId } : c)
      : [...customerSheetIds, { id: genId(), customer, sheetId }];
    persistCustomerSheetIds(next);
  };
  const getCustomerSheetId = (customer) => (customerSheetIds.find(c => c.customer === customer) || {}).sheetId || '';
  // Merges any fields (sheetId, lastImportedAt, lastPushedAt, itemCount) into a customer's tracked-sheet
  // registry entry, creating it if it doesn't exist yet. This registry entry IS the "already imported"
  // record the CRUD workflow below needs — it's the same array that already backed the manual Sheet ID
  // field for Push, just extended with tracking metadata.
  const patchCustomerSheetEntry = (customer, patch) => {
    const exists = customerSheetIds.some(c => c.customer === customer);
    const next = exists
      ? customerSheetIds.map(c => c.customer === customer ? { ...c, ...patch } : c)
      : [...customerSheetIds, { id: genId(), customer, sheetId: '', ...patch }];
    persistCustomerSheetIds(next);
  };
  // Delete: stops tracking a customer's Sheet ID (so it's no longer counted as "already imported" and
  // the manual Push field for it clears). Deliberately does NOT touch productCatalog/customerMapping —
  // those items were confirmed by a human at import time and stay until removed one-by-one from the
  // Known Product Catalog table, exactly like any other catalog edit.
  const removeCustomerSheetEntry = (customer) => {
    persistCustomerSheetIds(customerSheetIds.filter(c => c.customer !== customer));
  };
  /* -------- Customer Sheets: IMPORT direction (Create + Update/re-sync of the CRUD workflow) --------
     Reads an arbitrary customer's own Google Sheet by ID (no hardcoded per-customer identity — any
     Sheet ID can be pasted in) via the backend's /api/customer-sheets/import, and turns its item list
     into a review screen before anything is actually added — same "review before confirm" pattern as
     the existing .xlsx upload import above, just sourced from a live Sheet instead of a file.
     mode: 'create' treats every returned item as a candidate to add for a NEW (or existing) customer,
     whose name is suggested from the sheet's own title. mode: 'resync' is the "Update" half of CRUD:
     it's scoped to one already-tracked customer and keeps ONLY items that aren't already in that
     customer's catalog — additive-only, so it can never silently overwrite a sheetGroup someone edited
     by hand in the Known Product Catalog table. */
  const [sheetImportBusy, setSheetImportBusy] = useState(false);
  const [sheetImportError, setSheetImportError] = useState('');
  const [newSheetId, setNewSheetId] = useState('');
  const [sheetReview, setSheetReview] = useState(null); // { spreadsheetId, spreadsheetTitle, customerName, mode, resyncCustomer, items, skippedExisting }
  const [importResultMessage, setImportResultMessage] = useState('');
  const importSheetById = async (spreadsheetId, { mode = 'create', resyncCustomer = '' } = {}) => {
    const id = (spreadsheetId || '').trim();
    if (!id) { setSheetImportError('Paste a Google Sheet ID first.'); return; }
    setSheetImportError(''); setImportResultMessage(''); setSheetReview(null); setSheetImportBusy(true);
    try {
      const res = await fetch('/api/customer-sheets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: id }),
      });
      if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setSheetImportError(data.error || `Could not read that sheet (HTTP ${res.status}). Make sure it's been shared with the service account's email, same as your main FIMS sheet.`);
        return;
      }
      if (!data.items || !data.items.length) {
        setSheetImportError(`No items found (checked ${data.tabCount || 0} tab${data.tabCount === 1 ? '' : 's'}, excluding "summary"). Nothing to import.`);
        return;
      }
      const customerName = mode === 'resync' ? resyncCustomer : (data.spreadsheetTitle || '').trim();
      const existingItemNames = new Set(productCatalog.filter(c => c.customer === customerName).map(c => c.item.toLowerCase().trim()));
      let items = data.items.map(it => ({
        id: genId(), item: it.item, sheetGroup: it.sheetGroup || it.item, include: true,
        isNew: !existingItemNames.has(String(it.item || '').toLowerCase().trim()),
      }));
      // Full re-sync now: show every item currently in the Sheet, not just new ones — confirming below
      // REPLACES this customer's whole catalog + auto-generated mapping with exactly this list, so
      // anything stale (a block that got renamed or removed in the Sheet) drops out too, instead of
      // piling up forever. isNew is kept per item just so the review can show what's actually changed.
      const skippedExisting = mode === 'resync' ? items.filter(it => !it.isNew).length : 0;
      // Carried through to confirmSheetImport, which is where the customer name is actually finalized
      // (still editable right up to confirm) — the Customer Sheets Mirror gets tagged with whatever
      // name the person confirms, not this suggested one.
      setSheetReview({ spreadsheetId: id, spreadsheetTitle: data.spreadsheetTitle || '', customerName, mode, resyncCustomer, items, skippedExisting, mirrorRows: data.mirrorRows || [] });
    } catch (e) {
      setSheetImportError(e.message || 'Network error — could not reach the server.');
    } finally {
      setSheetImportBusy(false);
    }
  };
  const updateSheetReviewItem = (id, field, value) => {
    setSheetReview(prev => ({ ...prev, items: prev.items.map(it => it.id === id ? { ...it, [field]: value } : it) }));
  };
  // Same catalog-then-mapping confirm logic as confirmCatalogImport (exact-name rule per item, checked
  // first, plus a broader fallback keyword), then registers/updates this Sheet ID in the tracked-sheet
  // registry, then re-checks every confirmed-but-Unassigned production/dispatch row against the newly
  // widened mapping — the "if you find anything that matches in unassigned, add it to the respective
  // customer sheet" half of the request.
  // Purely additive for BOTH the catalog and Customer Mapping, resync or not — an item already in the
  // catalog (same customer + item, see catalogDedupKey) is left completely untouched: not regenerated
  // with a new id, not duplicated, not removed even if it's no longer in the Sheet. Only a genuinely
  // new item gets appended. Resync used to treat the Sheet as the source of truth and replace/drop
  // whatever wasn't currently in `included` — which meant an item temporarily missing from the Sheet (a
  // bad push undone, a row someone deleted by mistake) silently lost its catalog entry on the next
  // resync, the same class of data loss the Customer Mapping side was already fixed for. Resync and
  // import now share this identical additive logic; the only remaining difference between them is which
  // items even reach the review screen (resync shows everything currently in the Sheet, import already
  // pre-filtered to just the new ones) and the wording in the result message.
  const confirmSheetImport = () => {
    if (!sheetReview || !sheetReview.customerName.trim()) return;
    const customer = sheetReview.customerName.trim();
    const included = sheetReview.items.filter(it => it.include && it.item.trim());
    const isFullResync = sheetReview.mode === 'resync';
    const existingItems = new Set(productCatalog.map(c => catalogDedupKey(c.customer, c.item)));
    const newCatalogEntries = included
      .filter(it => !existingItems.has(catalogDedupKey(customer, it.item)))
      .map(it => ({ id: genId(), customer, item: it.item.trim(), sheetGroup: (it.sheetGroup || it.item).trim() }));
    const addedCount = newCatalogEntries.length;
    const nextCatalog = [...productCatalog, ...newCatalogEntries];
    const existingKeywords = new Set(customerMapping.map(r => mappingDedupKey(r.keyword)));
    const exactRules = [];
    const fallbackRules = [];
    included.forEach(it => {
      const exact = mappingDedupKey(it.item);
      if (exact && !existingKeywords.has(exact)) { exactRules.push({ id: genId(), keyword: exact, customer }); existingKeywords.add(exact); }
      const fallback = exact.replace(/[\d].*$/, '').trim();
      if (fallback && fallback.length > 2 && !existingKeywords.has(fallback)) { fallbackRules.push({ id: genId(), keyword: fallback, customer }); existingKeywords.add(fallback); }
    });
    const nextMapping = [...exactRules, ...customerMapping, ...fallbackRules];
    persistCatalog(nextCatalog);
    persistCustomerMapping(nextMapping);
    patchCustomerSheetEntry(customer, {
      sheetId: sheetReview.spreadsheetId,
      lastImportedAt: new Date().toISOString(),
      itemCount: nextCatalog.filter(c => c.customer === customer).length,
    });
    // Seeds/refreshes this customer's slice of the Customer Sheets Mirror with every real ledger row
    // read at import time, so global search can find it immediately — no separate sync step needed.
    replaceCustomerMirrorRows(customer, sheetReview.mirrorRows);
    // Also re-baselines the known-row-count for every block from this same fresh read — this is what
    // makes a customer's FIRST-ever import/re-sync double as syncFromSheet's safe starting point (see
    // its comment): the very first count for a block is simply whatever's really there right now, never
    // treated as "all new," so syncFromSheet only ever reports rows added AFTER this baseline.
    updateKnownCountsFromMirrorRows(customer, sheetReview.mirrorRows);
    const reassignedCount = reassignUnassignedRows();
    const verb = isFullResync ? 'Re-synced' : sheetReview.mode === 'generate' ? 'Generated' : 'Imported';
    setImportResultMessage(
      `${verb} ${customer}: added ${addedCount} new catalog item${addedCount === 1 ? '' : 's'}` +
      (sheetReview.skippedExisting ? ` (${sheetReview.skippedExisting} already known, skipped)` : '') +
      (reassignedCount ? `, reassigned ${reassignedCount} previously-Unassigned row${reassignedCount === 1 ? '' : 's'} to ${customer}` : '') + '.'
    );
    setSheetReview(null);
    setNewSheetId('');
  };
  /* -------- Customer Sheets: GENERATE a brand-new customer's tabs/blocks/summary from scratch, into a
     blank Sheet the person already created and shared with the service account (the service account
     can't create+own a new file itself — verified directly, plain service accounts have no Drive
     storage of their own). Category name -> tab, each line under it -> one item block within that tab.
     Reuses the exact same sheetReview/confirmSheetImport review-then-confirm flow as the Sheet-ID
     import above (mode: 'generate'), so a generated structure gets the same "review before it touches
     your catalog" treatment as anything else. -------- */
  const [genCustomerName, setGenCustomerName] = useState('');
  const [genSheetId, setGenSheetId] = useState('');
  const [genCategories, setGenCategories] = useState([{ id: genId(), name: '', itemsText: '' }]);
  const [genBusy, setGenBusy] = useState(false);
  const [genError, setGenError] = useState('');
  const addGenCategory = () => setGenCategories(prev => [...prev, { id: genId(), name: '', itemsText: '' }]);
  const removeGenCategory = (id) => setGenCategories(prev => prev.filter(c => c.id !== id));
  const updateGenCategory = (id, field, value) => setGenCategories(prev => prev.map(c => c.id === id ? { ...c, [field]: value } : c));
  const buildGeneratedStructure = async () => {
    const customer = genCustomerName.trim();
    const sheetId = extractSheetIdFromInput(genSheetId);
    if (!customer) { setGenError('Enter a customer name.'); return; }
    if (!sheetId) { setGenError("Paste the blank Google Sheet's link or ID (create it and share it with the service account email above first)."); return; }
    const categories = genCategories
      .map(c => ({ name: c.name.trim(), items: c.itemsText.split('\n').map(s => s.trim()).filter(Boolean) }))
      .filter(c => c.name && c.items.length);
    if (!categories.length) { setGenError('Add at least one category name with at least one item listed under it.'); return; }
    setGenError(''); setImportResultMessage(''); setGenBusy(true);
    try {
      const res = await fetch('/api/customer-sheets/generate-structure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: sheetId, categories }),
      });
      if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setGenError(data.error || `Could not build the structure (HTTP ${res.status}).`);
        return;
      }
      const items = (data.items || []).map(it => ({ id: genId(), item: it.item, sheetGroup: it.sheetGroup || it.item, include: true, isNew: true }));
      setSheetReview({ spreadsheetId: sheetId, spreadsheetTitle: customer, customerName: customer, mode: 'generate', resyncCustomer: '', items, skippedExisting: 0, mirrorRows: [] });
      setGenCustomerName(''); setGenSheetId(''); setGenCategories([{ id: genId(), name: '', itemsText: '' }]);
    } catch (e) {
      setGenError(e.message || 'Network error — could not reach the server.');
    } finally {
      setGenBusy(false);
    }
  };
  // Re-check every already-confirmed production/dispatch row still sitting as Unassigned against the
  // (possibly just-widened) customer mapping. Only PENDING rows re-evaluate matchCustomer live on every
  // render — a CONFIRMED row's confirmedCustomer is locked in at confirm-time, so a new customer's
  // rules added after that row was confirmed would never reach it without this explicit re-pass.
  // Returns the number of rows it moved off Unassigned, for the confirmation message above.
  const reassignUnassignedRows = () => {
    const reassignInRegister = (rows) => {
      let count = 0;
      const next = rows.map(r => {
        if (!r.stockConfirmed) return r;
        const current = (r.confirmedCustomer || '').trim();
        if (current && current !== 'Unassigned') return r;
        const match = matchCustomer(r);
        if (match && match !== 'Unassigned') { count++; return { ...r, confirmedCustomer: match }; }
        return r;
      });
      return { next, count };
    };
    const p = reassignInRegister(production);
    const d = reassignInRegister(customerDispatch);
    if (p.count) { setProduction(p.next); persist('production', p.next); }
    if (d.count) { setCustomerDispatch(d.next); persist('customerDispatch', d.next); }
    return p.count + d.count;
  };
  // Manual assign form for the Unassigned section (Customer Stock tab) — lets a person route a
  // stuck item straight to a customer + sheet tab + item block by hand instead of only being able
  // to fix it indirectly via a Customer Mapping keyword rule. One form per unassigned group, keyed
  // by group id, so several can be filled in without clobbering each other. (State declared earlier,
  // above refreshReview — see the comment there.)
  const updateAssignForm = (groupId, field, value) => setAssignForms(prev => ({ ...prev, [groupId]: { ...prev[groupId], [field]: value } }));
  // Same two-step fix an unassigned row already gets from a Customer Mapping rule: (1) make sure a
  // Product Catalog entry exists mapping this item to the chosen customer + sheet tab, so it lands
  // in the right block when the customer's sheet is next generated/pushed, and (2) add an exact-match
  // Customer Mapping keyword so this and any future row with the same description routes here
  // automatically. Then re-run the same reassignUnassignedRows() pass confirmSheetImport already
  // relies on to move this (and anything else now matching) off Unassigned immediately.
  //
  // Alias handling: `description` is the raw wording this row actually scanned as (e.g. "HANDLE
  // LOCK"); `item` is whatever the person typed/picked in the Block field, which may be a DIFFERENT,
  // already-known block name they're merging this row into (e.g. "Tijori Handle"). If those two
  // differ, this is exactly the "an item got scanned under an alias" case — registering only the
  // canonical `item` name would fix THIS row but leave the next dispatch bill that also says "HANDLE
  // LOCK" falling right back into Unassigned. So both spellings get registered against the same
  // customer + sheet tab: the raw alias text (so future rows with this exact wording route straight
  // through) and the canonical block name (so it's tracked too, in case it wasn't already).
  const assignUnassignedGroup = (groupId, description) => {
    const form = assignForms[groupId] || {};
    const customer = (form.customer || '').trim();
    const sheetGroup = (form.sheetGroup || '').trim();
    const rawAlias = (description || '').trim();
    const item = (form.item || rawAlias).trim();
    if (!customer || !sheetGroup || !item) return;
    registerAliases(customer, [item, rawAlias], sheetGroup, item);
    reassignUnassignedRows();
    setAssignForms(prev => { const next = { ...prev }; delete next[groupId]; return next; });
  };
  // Assign form for "unmatched" items — a confirmed row already routed to the right CUSTOMER (it
  // matched a Customer Mapping rule), but its exact wording doesn't match any Product Catalog item,
  // so buildCustomerSheetPayload has nowhere to route it and silently excludes it from what gets
  // pushed. Same underlying fix as the Unassigned assign form (register the wording as an alias), just
  // with the customer field already fixed instead of picked — there's nothing to guess there. (State
  // declared earlier, above refreshReview — see the comment there.)
  const updateUnmatchedAssignForm = (key, field, value) => setUnmatchedAssignForms(prev => ({ ...prev, [key]: { ...prev[key], [field]: value } }));
  const assignUnmatchedItem = (customer, description) => {
    const key = `${customer}::${description}`;
    const form = unmatchedAssignForms[key] || {};
    const sheetGroup = (form.sheetGroup || '').trim();
    const rawAlias = (description || '').trim();
    const item = (form.item || rawAlias).trim();
    if (!customer || !sheetGroup || !item) return;
    registerAliases(customer, [item, rawAlias], sheetGroup, item);
    setUnmatchedAssignForms(prev => { const next = { ...prev }; delete next[key]; return next; });
  };
  // Add-new-alias form for the dedicated Aliases tab.
  const [newAliasForm, setNewAliasForm] = useState({ customer: '', item: '', sheetGroup: '', block: '' });
  const updateNewAliasForm = (field, value) => setNewAliasForm(prev => ({ ...prev, [field]: value }));
  const addAliasFromForm = () => {
    const { customer, item, sheetGroup, block } = newAliasForm;
    if (!customer.trim() || !item.trim() || !sheetGroup.trim()) return;
    registerAliases(customer, [item], sheetGroup, block);
    setNewAliasForm({ customer: '', item: '', sheetGroup: '', block: '' });
  };
  // Refs, not state — pushCustomerSheetNow needs to check-and-set this synchronously, in the same tick
  // a push starts, so a second call arriving before the next render can still see it. A state update
  // wouldn't be visible until React re-renders, which is exactly the same kind of gap that let a row
  // get pushed twice in the first place — see the comment inside pushCustomerSheetNow.
  // The synchronous safety check inside buildCustomerSheetPayloadFromRows (see its own comment) compares
  // against getRealBlocksForTab, which reads whatever refreshReview's separate, DEBOUNCED background
  // effect last happened to fetch into reviewByCustomer — not a guarantee it has fetched anything for
  // THIS tab at all yet. Confirmed directly as a real duplicate block ("TOOTI FRUTI 28G * 120 PKT",
  // created fresh, right alongside the real "...PKT (new)" block the catalog should have matched): the
  // push fired before reviewByCustomer had ever been populated for that tab, so getRealBlocksForTab
  // returned [] — indistinguishable from "this tab genuinely has no blocks yet" — and the synchronous
  // check waved it through. Narrowing the window (e.g. awaiting refreshReview first) doesn't close it,
  // since reviewByCustomer only updates via a state setter the CURRENT closure can't see until a later
  // render — same class of bug as loadRegister silently treating "haven't read this yet" as "confirmed
  // empty." This instead repeats the real-vs-resolved-block comparison a second time, synchronously
  // scoped to this one push, against a response fetched right now — closing the race instead of
  // narrowing it. Per explicit instruction, a new block is NEVER created automatically — not even for a
  // tab with zero real blocks yet — only when a person deliberately assigned it; a variant whose block
  // was just explicitly picked in THIS SAME action (routingOverrides) is the one and only exemption,
  // same as the synchronous check. If the verification call itself fails (network blip,
  // server hiccup), this falls back to the synchronous check's own decision rather than blocking the
  // whole push on an unrelated failure — strictly safer than before (a real extra check now runs most of
  // the time) even though it isn't a 100%-always guarantee.
  // Pure matching logic for pushCustomerSheetNow's post-network-failure recovery check (see
  // verifyRowsActuallyWritten below) — kept separate from the fetch so it's fully unit-testable
  // without mocking the network. A tab (itemGroup) counts as verified only when EVERY row in EVERY
  // variant (block) it was trying to send is found in a freshly-read mirror of the real Sheet —
  // partial credit per block is never given, matching the same all-or-nothing-per-tab granularity the
  // server's own push response already uses (one verdict per tab — see idsToMarkByIndex). A row
  // counts as found when the mirror has a row for the same tab+block+date whose production (if this
  // row claims one — not null) and dispatch (if this row claims one) both match — the same
  // date+quantity real-world-identity test DEDUP_FIELDS already uses everywhere else in this app for
  // exactly this question ("is this genuinely the same entry"), not a new one invented just for this.
  const computeVerifiedIndexesFromMirror = (wireItemGroups, mirrorRows) => {
    const norm = (s) => normalizeForCatalogMatch(String(s || ''));
    const byTabBlockDate = new Map();
    (mirrorRows || []).forEach(r => {
      const key = `${norm(r.sheetTab)}||${norm(r.block)}||${String(r.date || '').trim().toLowerCase()}`;
      if (!byTabBlockDate.has(key)) byTabBlockDate.set(key, []);
      byTabBlockDate.get(key).push({ production: Number(r.production) || 0, dispatch: Number(r.dispatch) || 0 });
    });
    const verified = [];
    (wireItemGroups || []).forEach((g, gi) => {
      const tabOk = (g.variants || []).every(v => {
        const block = v.blockTitleOverride || v.title || '';
        return (v.rows || []).every(row => {
          const [date, , production, dispatch] = row;
          if (production === null && dispatch === null) return true; // nothing claimed here, nothing to verify
          const key = `${norm(g.tabName)}||${norm(block)}||${String(date || '').trim().toLowerCase()}`;
          const candidates = byTabBlockDate.get(key) || [];
          return candidates.some(c =>
            (production === null || c.production === Number(production)) &&
            (dispatch === null || c.dispatch === Number(dispatch))
          );
        });
      });
      if (tabOk) verified.push(gi);
    });
    return verified;
  };
  // THE LIVE BUG, confirmed directly against the real test environment, 2026-10-24: a push's fetch()
  // can fail on the client (a dropped connection, a cold-started free-tier Render dyno waking up mid-
  // request, anything) AFTER the server has already finished writing to the real Sheet — Google Sheets
  // writes take a few seconds, long enough for a lost connection to look identical, client-side, to a
  // genuine failure. Before this fix, pushCustomerSheetNow's catch block treated every network-level
  // failure as "nothing happened" and never called onConfirmed — a row that was actually already
  // written to the Sheet correctly stayed stuck in Pending Review forever, with no way back in, even
  // though the real data was fine. Confirmed directly: "M.D PLAIN" 22.10.26, 538 pieces, genuinely
  // present in the real VISHESH STOCK Sheet, still showing as pending days later.
  // This re-reads the Sheet fresh and checks whether the SPECIFIC rows this push was trying to send
  // are actually there now, before accepting the network error as final. If the re-check itself fails
  // for any reason (also offline, server still unreachable, anything) — or genuinely finds nothing —
  // this returns no verified indexes, which is indistinguishable from this fix not existing at all:
  // the row stays pending, visibly in error, exactly as before. This can only ever recover a row FROM
  // wrongly-stuck-forever; it can never mark something pushed that the fresh read doesn't actually show.
  const verifyRowsActuallyWritten = async (customer, wireItemGroups) => {
    const sheetId = getCustomerSheetId(customer).trim();
    if (!sheetId || !wireItemGroups.length) return { verifiedIndexes: [], mirrorRows: null };
    try {
      const res = await fetch('/api/customer-sheets/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ spreadsheetId: sheetId }),
      });
      if (!res.ok) return { verifiedIndexes: [], mirrorRows: null };
      const data = await res.json().catch(() => ({}));
      if (!data.ok || !Array.isArray(data.mirrorRows)) return { verifiedIndexes: [], mirrorRows: null };
      return { verifiedIndexes: computeVerifiedIndexesFromMirror(wireItemGroups, data.mirrorRows), mirrorRows: data.mirrorRows };
    } catch (e) {
      return { verifiedIndexes: [], mirrorRows: null };
    }
  };
  // FAILS CLOSED, never open — confirmed directly as a real, live gap (2026-11-21): this used to return
  // `{ safeItemGroups: itemGroups, newlyUnmatched: [] }` (the UNVERIFIED original list, completely
  // untouched) whenever the fresh check itself couldn't complete — a non-ok HTTP response, a malformed
  // body, or a thrown exception, exactly what a Google Sheets API quota error produces. The one function
  // whose entire job is "double-check nothing unsafe slips through, using data fetched right now"
  // responded to its own inability to fetch that data by skipping the check ENTIRELY rather than
  // refusing to proceed — a direct violation of "a new block is never created automatically, no matter
  // what, no matter at what stage." A transient failure here must never be silently equivalent to "looks
  // safe": every non-exempt variant is now treated as unverified and excluded (stays pending, surfaced
  // to the person to retry once the real Sheet can actually be checked) — only variants the person
  // JUST explicitly picked in this exact action (exemptBlockTitles) are still let through, since those
  // never depended on this fetch succeeding in the first place.
  const verifyAgainstFreshBlocks = async (customer, itemGroups, exemptBlockTitles) => {
    const sheetId = getCustomerSheetId(customer).trim();
    if (!sheetId || !itemGroups.length) return { safeItemGroups: itemGroups, newlyUnmatched: [] };
    const failClosed = () => {
      const newlyUnmatched = [];
      const safeItemGroups = itemGroups.map(g => {
        const safeVariants = (g.variants || []).filter(v => {
          const effectiveTitle = v.blockTitleOverride || v.title || '';
          const isExempt = exemptBlockTitles.has(normalizeForCatalogMatch(effectiveTitle));
          if (!isExempt) newlyUnmatched.push(v.title || '(blank description)');
          return isExempt;
        });
        return { ...g, variants: safeVariants };
      }).filter(g => (g.variants || []).length > 0);
      return { safeItemGroups, newlyUnmatched };
    };
    try {
      const res = await fetch('/api/customer-sheets/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ spreadsheetId: sheetId, itemGroups }),
      });
      if (!res.ok) return failClosed();
      const data = await res.json().catch(() => ({}));
      if (!data.ok || !Array.isArray(data.tabs)) return failClosed();
      const newlyUnmatched = [];
      // No "tab has zero real blocks yet, so a first block is fine" exception here either — per
      // explicit instruction, a new block is only ever created when a person deliberately assigned it
      // (routingOverrides/exemptBlockTitles), never as an automatic fallback for a genuinely empty tab.
      const safeItemGroups = itemGroups.map((g, gi) => {
        const freshRealBlocks = (data.tabs[gi] && data.tabs[gi].existingBlockTitles) || [];
        const safeVariants = (g.variants || []).filter(v => {
          const effectiveTitle = v.blockTitleOverride || v.title || '';
          const normalizedTitle = normalizeForCatalogMatch(effectiveTitle);
          if (exemptBlockTitles.has(normalizedTitle)) return true;
          const isSafe = freshRealBlocks.some(rb => normalizeForCatalogMatch(rb) === normalizedTitle);
          if (!isSafe) newlyUnmatched.push(v.title || '(blank description)');
          return isSafe;
        });
        return { ...g, variants: safeVariants };
      }).filter(g => (g.variants || []).length > 0);
      return { safeItemGroups, newlyUnmatched };
    } catch (e) {
      return failClosed();
    }
  };
  const pushInFlightRef = useRef(new Set());
  const pushQueuedRef = useRef(new Map()); // customer -> { productionRows, dispatchRows, routingOverrides, onConfirmedFns } waiting their turn
  // THE LIVE BUG, confirmed directly against a real customer's Sheet: a row queued here because a push
  // for the same customer was already in flight gets resent EXACTLY as queued once that in-flight push
  // finishes — including when the row it was queued with is one the in-flight push itself just finished
  // writing (e.g. a bulk "Push to Sheet" covering 5 items is still in flight — rows haven't been marked
  // pushed yet, so they're still clickable in Pending Review — and one of those 5 also gets clicked
  // individually while the bulk push is running; that click queues instead of sending, correctly, but
  // the retry below never re-checks whether its queued rows got covered by the push it waited behind).
  // Real, confirmed consequence: a genuine duplicate row for one item and a column-shifted row for two
  // others, all in the same real DIAMOND sheet. A plain `production`/`customerDispatch` state read in
  // the `finally` block below can't catch this — React state updates from THIS SAME call's own
  // markPushedForIndexes haven't propagated into this closure's bindings yet at that point — so this
  // tracks just-pushed ids in a ref, updated synchronously, read synchronously, no render needed.
  const pushedIdsRef = useRef(new Set());
  // Pushes EXACTLY productionRows/dispatchRows — the specific rows the caller was just handed, nothing
  // recomputed, nothing swept in from elsewhere. This used to rebuild its own payload from "everything
  // currently unpushed for this customer," which is exactly how a row confirmed in one action ended up
  // silently riding along with a completely different, later push — explicit instruction after that
  // caused real confusion and a real duplicated row: what you push is exactly and only what was just
  // confirmed, every time, no exceptions.
  // onConfirmed: called right after the confirm() dialog below is accepted, before anything is sent —
  // this is what actually commits the rows to the register (see pushPendingRows). Never called at all
  // if the dialog is cancelled, or if either early-return above it fires — so Cancel, no Sheet ID, and
  // nothing-to-send all leave the register completely untouched, exactly as before this call started.
  const pushCustomerSheetNow = async (customer, productionRows, dispatchRows, routingOverrides = {}, onConfirmed) => {
    const sheetId = getCustomerSheetId(customer).trim();
    if (!sheetId) {
      setPushStatus(prev => ({ ...prev, [customer]: { state: 'error', message: 'Add a Google Sheet ID for this customer first (see field above).' } }));
      return;
    }
    // If a push for this SAME customer is already in flight, this call's rows wait their turn instead
    // of being sent right alongside it — merged with anything else already waiting, so nothing queued
    // up in the meantime is dropped. They go out, still as their own exact set, the moment the
    // in-flight one finishes — including this call's own onConfirmed, merged alongside anyone else's
    // already waiting, so every queued caller's rows get committed exactly once, when THAT retry's own
    // confirm() dialog is accepted — never before.
    if (pushInFlightRef.current.has(customer)) {
      const existing = pushQueuedRef.current.get(customer) || { productionRows: [], dispatchRows: [], routingOverrides: {}, onConfirmedFns: [] };
      pushQueuedRef.current.set(customer, {
        productionRows: [...existing.productionRows, ...productionRows],
        dispatchRows: [...existing.dispatchRows, ...dispatchRows],
        routingOverrides: { ...existing.routingOverrides, ...routingOverrides },
        onConfirmedFns: onConfirmed ? [...existing.onConfirmedFns, onConfirmed] : existing.onConfirmedFns,
      });
      return;
    }
    // Always the CURRENT edited payload (review edits — value changes, deletions, moves, added rows —
    // applied on top of exactly the rows this call was given), so what gets written always matches
    // exactly what was just confirmed — never anything else outstanding for this customer.
    const { itemGroups: syncItemGroups, unmatched: syncUnmatched } = getEditedPayloadFromRows(customer, productionRows, dispatchRows, routingOverrides);
    // See verifyAgainstFreshBlocks' own comment -- a second, synchronously-fresh pass of the same real-
    // vs-resolved-block check, right before anything is actually written, closing the race window the
    // first (necessarily cache-dependent) pass above can't close on its own.
    const exemptBlockTitles = new Set(Object.values(routingOverrides).map(o => normalizeForCatalogMatch(o.block || '')).filter(Boolean));
    // Raw (not client-normalized) titles — the server has its own normalizer (normalizeTabKey) for its
    // own equivalent exemption check, see pushCustomerSheet's own comment. Sent alongside every push so
    // that check is never the one thing standing between a client-side bug and a block getting created
    // with nobody having actually approved it.
    const exemptBlockTitlesRaw = Object.values(routingOverrides).map(o => (o.block || '').trim()).filter(Boolean);
    const { safeItemGroups: itemGroups, newlyUnmatched } = await verifyAgainstFreshBlocks(customer, syncItemGroups, exemptBlockTitles);
    const unmatched = Array.from(new Set([...syncUnmatched, ...newlyUnmatched]));
    // newlyUnmatched means the cached reviewByCustomer data (what made Pending Review show this item as
    // already matched, no picker) disagreed with the real Sheet just now — i.e. that cache was wrong.
    // Re-fetch it right away (not awaited — this is a correction for the NEXT render, not something this
    // push needs to wait on) so Pending Review stops showing the same stale "matched" lie the moment this
    // row goes back to being genuinely pending below.
    if (newlyUnmatched.length) refreshReview(customer);
    // "Items" in this message means individual dated entries, not products/variants — confirmed
    // directly as confusing wording once before: counting itemGroups (products) instead of entries made
    // "Sent 8 items" read as if only 8 things total existed, when it actually meant "8 different
    // products," each with its own handful of dated rows. Counting rows.length here, displayed as
    // "items", is the fix: the number always means exactly how many entries just went to the Sheet —
    // exactly the productionRows/dispatchRows this call was given, nothing more.
    const totalRowsToSend = itemGroups.reduce((s, g) => s + (g.variants || []).reduce((s2, v) => s2 + (v.rows || []).length, 0), 0);
    if (!totalRowsToSend) {
      setPushStatus(prev => ({ ...prev, [customer]: { state: 'error', message: 'Nothing new to push right now.' } }));
      return;
    }
    // rowSourceIds (which Production/Customer Dispatch register row ids fed each row) is a client-only
    // bookkeeping field — collected here, per tab, so a push can mark exactly those rows pushedToSheet
    // once it's confirmed which tabs actually succeeded, then stripped before anything goes over the
    // wire, since the server has no use for it. Kept per-tab rather than one flat set because a push
    // response can report SOME tabs ok and others failed in the same call (e.g. every real data write
    // succeeded but the purely cosmetic highlighting pass afterward failed) — only the ids belonging to
    // a tab that's actually ok:true in the response may ever be marked pushed; anything else must stay
    // eligible to be sent again, since it's genuinely unknown whether the Sheet really has it yet.
    //
    // Keyed by POSITION (index into itemGroups), never by tab NAME — confirmed directly as a real bug:
    // the server resolves a sent tabName against whatever the real Sheet tab is actually called
    // (resolveTabPlansAgainstExisting, matched case/whitespace-insensitively), and reports results back
    // under THAT real name, which can differ from what this app sent — a catalog entry's sheetGroup
    // typed as "jeera" while the real tab is "JEERA", for instance. Looking that returned name back up
    // in a map keyed by the name this app sent silently found nothing, marked nothing pushed even
    // though the row had genuinely landed, and left it eligible to be sent again — which is exactly what
    // happened to a real production entry: pushed successfully, never marked, then resent whenever the
    // next push for that customer happened, duplicating it. results[] is built in the exact same order
    // tabPlans (and therefore itemGroups) were sent in, at every step of the server pipeline, so the
    // index into itemGroups is a stable, rename-proof way to match a response entry back to its rows.
    const idsToMarkByIndex = [];
    const wireItemGroups = itemGroups.map((g, gi) => {
      const tabIds = { production: new Set(), customerDispatch: new Set() };
      idsToMarkByIndex[gi] = tabIds;
      return {
        ...g,
        variants: (g.variants || []).map(v => {
          (v.rowSourceIds || []).forEach(src => {
            (src.productionIds || []).forEach(id => tabIds.production.add(id));
            (src.dispatchIds || []).forEach(id => tabIds.customerDispatch.add(id));
          });
          const { rowSourceIds, ...wireVariant } = v;
          return wireVariant;
        }),
      };
    });
    // The rows a now-successful tab just got written are never touched again by this app (see the
    // no-touching-old-entries rule) — marking them pushed is what keeps the next push from resending
    // (duplicating) them, so this has to run for every tab the response actually confirms as ok, even
    // when the overall push is reported as a partial failure.
    const idsForIndexes = (indexes) => {
      const productionIds = new Set();
      const dispatchIds = new Set();
      indexes.forEach(i => {
        const ids = idsToMarkByIndex[i];
        if (!ids) return;
        ids.production.forEach(id => productionIds.add(id));
        ids.customerDispatch.forEach(id => dispatchIds.add(id));
      });
      return { productionIds, dispatchIds };
    };
    // Still-outstanding count after this push, surfaced alongside the done/error message so it's never
    // just "sent" or "failed" with no sense of what's left — reads confirmedProductionRows/
    // confirmedDispatchRows (this function's outer closure, snapshotted at call time) directly, minus
    // whichever ids THIS push just marked pushed, rather than waiting for the setProduction/
    // setCustomerDispatch state updates above to actually flush (those are async; this needs the answer
    // for the SAME pushStatus update being set right after).
    const countStillOutstanding = (justPushedProductionIds, justPushedDispatchIds) =>
      confirmedProductionRows.filter(r => !r.pushedToSheet && !justPushedProductionIds.has(r.id) && (r.confirmedCustomer || '').trim() === customer).length +
      confirmedDispatchRows.filter(r => !r.pushedToSheet && !justPushedDispatchIds.has(r.id) && (r.confirmedCustomer || '').trim() === customer).length;
    const markPushedForIndexes = (indexes) => {
      const { productionIds, dispatchIds } = idsForIndexes(indexes);
      // Recorded synchronously, before either setState call below — see pushedIdsRef's own comment.
      // Anything landing here is real: these ids are only ever added once the server has actually
      // confirmed the write (okIndexes, computed from data.results), never speculatively.
      productionIds.forEach(id => pushedIdsRef.current.add(id));
      dispatchIds.forEach(id => pushedIdsRef.current.add(id));
      if (productionIds.size) {
        setProduction(prev => {
          const next = prev.map(r => productionIds.has(r.id) ? { ...r, pushedToSheet: true } : r);
          persist('production', next);
          return next;
        });
      }
      if (dispatchIds.size) {
        setCustomerDispatch(prev => {
          const next = prev.map(r => dispatchIds.has(r.id) ? { ...r, pushedToSheet: true } : r);
          persist('customerDispatch', next);
          return next;
        });
      }
    };
    // If anything is unmatched, say so IN the dialog, before the user commits to anything — never let
    // them accept "Send N items" believing that covers everything, then find out afterward that one of
    // them silently didn't go and got left pending anyway. They decide with full information, right here.
    const confirmMessage = unmatched.length
      ? `Send ${totalRowsToSend} item${totalRowsToSend === 1 ? '' : 's'} to ${customer}?\n\n${unmatched.length} item${unmatched.length === 1 ? '' : 's'} will NOT be sent — no matching Sheet block found — and will stay in Pending Review for you to match: ${unmatched.join(', ')}.`
      : `Send ${totalRowsToSend} item${totalRowsToSend === 1 ? '' : 's'} to ${customer}?`;
    if (!window.confirm(confirmMessage)) return;
    // Rows whose item is in `unmatched` must NOT be committed — they stay exactly as they were, still
    // pending, still visible, still offering the Tab/Block picker (see pushPendingRows' commitAll).
    //
    // THE LIVE BUG, confirmed directly against the real test environment, 2026-10-14: onConfirmed used
    // to fire RIGHT HERE — immediately after this dialog, based only on this function's own CLIENT-SIDE
    // pre-check (verifyAgainstFreshBlocks), before the server had even been asked. A real case: the
    // client's pre-check said a row matched fine, but the actual payload sent to the server (built from
    // the same routingOverrides, via a since-fixed stale-draft bug) didn't match what the server's own,
    // independent authorizeTabPlansForPush check required — the server correctly refused the whole tab,
    // but the row had ALREADY been marked confirmed a moment earlier and silently vanished from Pending
    // Review with no real Sheet write behind it, and no easy way back into view. Moving this call to
    // AFTER the real response is known — success or failure — below, means a row is only ever confirmed
    // once the server has actually agreed, never on the strength of this function's own guess alone.
    setPushStatus(prev => ({ ...prev, [customer]: { state: 'pushing', message: '', unmatched } }));
    pushInFlightRef.current.add(customer);
    try {
      const res = await fetch('/api/customer-sheets/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: sheetId, itemGroups: wireItemGroups, exemptBlockTitles: exemptBlockTitlesRaw }),
      });
      if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return; }
      const data = await res.json().catch(() => ({}));
      // i < wireItemGroups.length excludes the synthetic '(highlighting)' entry a formatting-only
      // failure appends AFTER every real per-tab result — never a stand-in for an actual itemGroups
      // entry, so it must never be looked up by index either.
      const okIndexes = (data.results || []).reduce((acc, r, i) => { if (r.ok && i < wireItemGroups.length) acc.push(i); return acc; }, []);
      const { productionIds: justPushedProductionIds, dispatchIds: justPushedDispatchIds } = idsForIndexes(okIndexes);
      if (okIndexes.length) markPushedForIndexes(okIndexes);
      const stillOutstanding = countStillOutstanding(justPushedProductionIds, justPushedDispatchIds);
      if (!(res.ok && data.ok)) {
        const failedTabs = (data.results || []).filter(r => !r.ok).map(r => `${r.tab}: ${r.error}`).join(' · ');
        const partialRows = (data.results || []).filter(r => r.ok).reduce((s, r) => s + (r.newRows || 0), 0);
        const partialNote = partialRows ? ` ${partialRows} item${partialRows === 1 ? '' : 's'} still sent.` : '';
        setPushStatus(prev => ({ ...prev, [customer]: { state: 'error', message: (failedTabs || data.error || `Push failed (HTTP ${res.status}).`) + partialNote, unmatched, stillOutstanding } }));
        // Every tab not POSITIVELY confirmed ok stays pending — confirmed directly as a real, live gap
        // (2026-11-21): this used to compute "failed" as "data.results[i].ok === false", which requires
        // data.results to actually have an entry for that position. A Google Sheets API quota error
        // thrown inside readPushState, before the server ever reaches its per-tab processing loop,
        // produces a response with NO results array at all (just a top-level error) — so this search
        // found nothing "explicitly failed" and treated a TOTAL request failure as if nothing had failed,
        // confirming every row in the push. Computed instead as "every index not in okIndexes" — which
        // already requires an explicit, in-bounds r.ok === true — so a missing, truncated, or malformed
        // results array can never be silently read as success for anything.
        const okIndexSet = new Set(okIndexes);
        const failedIndexes = itemGroups.map((_, i) => i).filter(i => !okIndexSet.has(i));
        const serverRejectedTitles = failedIndexes.flatMap(i => (itemGroups[i].variants || []).map(v => v.title));
        if (onConfirmed) onConfirmed(Array.from(new Set([...unmatched, ...serverRejectedTitles])));
        // Even on an overall-failed push, whatever DID land in the Sheet (the tabs in okIndexes) is real —
        // still worth reflecting in the mirror, re-baselining known counts, and re-diffing the review,
        // same as a full success would.
        if (okIndexes.length) {
          replaceCustomerMirrorRows(customer, data.mirrorRows || []);
          updateKnownCountsFromMirrorRows(customer, data.mirrorRows || []);
          refreshReview(customer);
        }
        return;
      }
      const rowsWritten = (data.results || []).reduce((s, r) => s + (r.newRows || 0), 0);
      // Every tab in this push's own payload succeeded (we only reach here when data.ok is true) — the
      // server has actually agreed, so it's now safe to confirm exactly the rows this function's own
      // pre-check already knew were fine.
      if (onConfirmed) onConfirmed(unmatched);
      setPushStatus(prev => ({ ...prev, [customer]: { state: 'done', message: `Sent ${rowsWritten} item${rowsWritten === 1 ? '' : 's'} to ${customer}.`, unmatched, stillOutstanding } }));
      patchCustomerSheetEntry(customer, { sheetId, lastPushedAt: new Date().toISOString() });
      // Refreshes this customer's slice of the Customer Sheets Mirror with what's really in the Sheet
      // post-push (the server re-reads it fresh — see pushCustomerSheetHandler) so search reflects the
      // just-written rows immediately, not just whatever the mirror last had at import time. Read-only,
      // same as every other mirror refresh — never itself a source of a write back to the Sheet. Also
      // re-baselines the known-row-count for every block, so syncFromSheet's next comparison starts from
      // exactly what's really there now, not from before this push's rows were added.
      replaceCustomerMirrorRows(customer, data.mirrorRows || []);
      updateKnownCountsFromMirrorRows(customer, data.mirrorRows || []);
      // The staged edits were for THIS specific diff — once it's actually written, their values are
      // now baked into the real rows the app just appended, so clear them and pull a fresh diff.
      setReviewEdits(prev => { const next = { ...prev }; delete next[customer]; return next; });
      refreshReview(customer);
    } catch (e) {
      // See verifyRowsActuallyWritten's own comment for the full live bug this closes. A network-level
      // failure here doesn't necessarily mean nothing was written — only that this client never heard
      // back. Re-check against the real Sheet before accepting that as final.
      // Defense in depth: verifyRowsActuallyWritten already fails safe internally (its own try/catch
      // returns empty rather than throwing), but we're already inside this function's OWN catch block —
      // nothing left to fall back to if this one additionally throws. Guarding it here directly means
      // the original, already-safe error behavior below is truly unconditional, not merely "safe as
      // long as a function three layers down behaves exactly as documented."
      let verifiedIndexes = [];
      let mirrorRows = null;
      try {
        ({ verifiedIndexes, mirrorRows } = await verifyRowsActuallyWritten(customer, wireItemGroups));
      } catch (verifyErr) { /* fail safe: fall through to the original error handling below */ }
      if (verifiedIndexes.length) {
        const { productionIds: justPushedProductionIds, dispatchIds: justPushedDispatchIds } = idsForIndexes(verifiedIndexes);
        markPushedForIndexes(verifiedIndexes);
        const stillOutstanding = countStillOutstanding(justPushedProductionIds, justPushedDispatchIds);
        const verifiedSet = new Set(verifiedIndexes);
        const verifiedCount = verifiedIndexes.length;
        // Same rename-proof, position-based convention as idsToMarkByIndex/failedIndexes above — a tab
        // this re-check could NOT confirm stays exactly as unconfirmed as it already was; nothing here
        // ever assumes success for a tab the fresh read didn't actually show.
        const unverifiedTitles = itemGroups.flatMap((g, i) => verifiedSet.has(i) ? [] : (g.variants || []).map(v => v.title));
        if (onConfirmed) onConfirmed(Array.from(new Set([...unmatched, ...unverifiedTitles])));
        setPushStatus(prev => ({
          ...prev,
          [customer]: {
            state: unverifiedTitles.length ? 'error' : 'done',
            message: unverifiedTitles.length
              ? `Lost connection to the server, but ${verifiedCount} item${verifiedCount === 1 ? '' : 's'} were confirmed already written to the Sheet on re-check and marked done. ${unverifiedTitles.length} item${unverifiedTitles.length === 1 ? '' : 's'} could not be confirmed and stay pending: ${unverifiedTitles.join(', ')}.`
              : `Lost connection to the server, but all ${verifiedCount} item${verifiedCount === 1 ? '' : 's'} were confirmed already written to the Sheet on re-check.`,
            unmatched, stillOutstanding,
          },
        }));
        if (mirrorRows) {
          replaceCustomerMirrorRows(customer, mirrorRows);
          updateKnownCountsFromMirrorRows(customer, mirrorRows);
          refreshReview(customer);
        }
        return;
      }
      setPushStatus(prev => ({ ...prev, [customer]: { state: 'error', message: e.message || 'Network error — could not reach the server.', unmatched, stillOutstanding: countStillOutstanding(new Set(), new Set()) } }));
    } finally {
      pushInFlightRef.current.delete(customer);
      // Anything that tried to push this same customer while this one was running gets its turn now,
      // with exactly the rows it was queued with — never re-reading state, never sweeping in anything
      // else — and its own fresh confirm().
      const queued = pushQueuedRef.current.get(customer);
      if (queued) {
        pushQueuedRef.current.delete(customer);
        // Drop anything the push that just finished already covered — see pushedIdsRef's own comment.
        // Never adds rows, never re-reads "what's outstanding" (that's the exact sweep-in-extra-rows
        // bug this function's own top comment warns about) — purely removes rows that are now stale.
        const freshProductionRows = queued.productionRows.filter(r => !pushedIdsRef.current.has(r.id));
        const freshDispatchRows = queued.dispatchRows.filter(r => !pushedIdsRef.current.has(r.id));
        if (freshProductionRows.length || freshDispatchRows.length) {
          const mergedOnConfirmed = queued.onConfirmedFns.length ? (unmatchedDescriptions) => queued.onConfirmedFns.forEach(fn => fn(unmatchedDescriptions)) : undefined;
          pushCustomerSheetNow(customer, freshProductionRows, freshDispatchRows, queued.routingOverrides, mergedOnConfirmed);
        } else if (queued.onConfirmedFns.length) {
          // Every queued row turned out to already be covered — nothing left to send, but whichever
          // row-level UI was waiting on this still needs to know it's done, not left hanging forever.
          queued.onConfirmedFns.forEach(fn => fn([]));
        }
      }
    }
  };
  // The only way to push has always been confirming a PENDING row (individually, by group, or in bulk)
  // — there was never a way to (re)push something already confirmed but never actually sent, e.g. a row
  // whose tab/block was picked and confirmed in the same action that (before the routingOverrides fix
  // above) silently missed its own push. That row is stockConfirmed, gone from Pending Review, with no
  // button left anywhere to trigger it — confirmed directly as a real dead end. This is the explicit,
  // visible way out: push exactly what's currently confirmed-but-unsent for ONE customer, nothing more
  // (same "never sweep in something from an unrelated action" rule — this IS the action, chosen on
  // purpose, not an implicit side effect of pushing something else).
  const pushOutstandingForCustomer = (customer) => {
    pushCustomerSheetNow(
      customer,
      confirmedProductionRows.filter(r => !r.pushedToSheet && !r.excludedFromPush && (r.confirmedCustomer || '').trim() === customer),
      confirmedDispatchRows.filter(r => !r.pushedToSheet && !r.excludedFromPush && (r.confirmedCustomer || '').trim() === customer),
    );
  };
  // Permanently removes an entry from "outstanding" without touching the underlying Production/Dispatch
  // register row at all — set from the Preview outstanding list, for stale/irrelevant entries that
  // shouldn't keep showing up as something to push, ever again, not just skipped this one time.
  const excludeFromOutstanding = (productionIds, dispatchIds) => {
    if ((productionIds || []).length) {
      setProduction(prev => {
        const next = prev.map(r => productionIds.includes(r.id) ? { ...r, excludedFromPush: true } : r);
        persist('production', next);
        return next;
      });
    }
    if ((dispatchIds || []).length) {
      setCustomerDispatch(prev => {
        const next = prev.map(r => dispatchIds.includes(r.id) ? { ...r, excludedFromPush: true } : r);
        persist('customerDispatch', next);
        return next;
      });
    }
  };
  // Toggles the inline "Preview outstanding" breakdown per customer — closed by default so the panel
  // stays compact, since most of the time nobody needs to look.
  const [outstandingPreviewOpen, setOutstandingPreviewOpen] = useState({});
  const [syncStatus, setSyncStatus] = useState({}); // { [customer]: { state: 'syncing'|'done'|'error', message } }
  // Finds the item name this app would normally use for a real block, so a row pulled in from the Sheet
  // groups correctly with everything else already tracked for that item instead of starting a stray
  // second group labeled by the raw block title. Falls back to the block title itself when nothing in
  // the Known Product Catalog maps to it (a block created directly in the Sheet, never catalogued) —
  // still perfectly usable, it just won't have a shorter/cleaner display name until it's catalogued.
  const describeBlockForCustomer = (customer, sheetTab, block) => {
    const norm = (s) => String(s || '').trim().toLowerCase();
    const match = productCatalog.find(c => c.customer === customer && norm(c.sheetGroup) === norm(sheetTab) && norm(c.block || c.item) === norm(block));
    return (match && match.item) || block;
  };
  // Pulls rows someone added by hand directly in a customer's real Sheet into this app's own Production
  // Register / Customer Dispatch Bills — the Sheet -> App half of the sync rule (never the other way:
  // this reads the Sheet, it NEVER writes to it). Whether a block has any new rows is judged purely by
  // ROW COUNT, not by comparing dates or numbers — comparing content is exactly the kind of "read the
  // sheet and make a decision about what disagrees" logic that caused real corruption in the push path
  // (see computeMergePatches on the server), and it's unnecessary here anyway: a block only ever grows,
  // so however many MORE rows it has than this app last knew about are, by construction, new, and they're
  // always the newest ones — the tail — since a person adding to a running ledger by hand adds at the end,
  // exactly like this app's own pushes do.
  //
  // A block this app has never looked at before (no stored count yet — including every block that
  // existed before this feature shipped) pulls nothing on its first sync: that first read just sets the
  // baseline count, safely, instead of treating a whole pre-existing history as "new" and flooding the
  // register with it. Only a SECOND sync, after the baseline exists, can ever detect and pull real
  // additions — same reasoning as the pushedToSheet migration.
  const syncFromSheet = async (customer) => {
    const sheetId = getCustomerSheetId(customer).trim();
    if (!sheetId) { setSyncStatus(prev => ({ ...prev, [customer]: { state: 'error', message: 'Add a Google Sheet ID for this customer first.' } })); return; }
    setSyncStatus(prev => ({ ...prev, [customer]: { state: 'syncing', message: '' } }));
    try {
      const res = await fetch('/api/customer-sheets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: sheetId }),
      });
      if (res.status === 401) { window.dispatchEvent(new Event('fims-unauthorized')); return; }
      const data = await res.json().catch(() => ({}));
      if (!(res.ok && data.ok)) {
        setSyncStatus(prev => ({ ...prev, [customer]: { state: 'error', message: data.error || `Sync failed (HTTP ${res.status}).` } }));
        return;
      }
      const mirrorRows = data.mirrorRows || [];
      // Groups the fresh read by real block, keeping each block's rows in the SAME physical/chronological
      // order the Sheet itself has them in (extractMirrorRowsFromGrid, server-side, already reads them
      // top-to-bottom) — required for "the extra ones are the tail" to actually mean the newest ones.
      const byBlock = new Map(); // `${sheetTab}||${block}` -> { sheetTab, block, rows: [] }
      mirrorRows.forEach(r => {
        const key = `${r.sheetTab}||${r.block}`;
        if (!byBlock.has(key)) byBlock.set(key, { sheetTab: r.sheetTab, block: r.block, rows: [] });
        byBlock.get(key).rows.push(r);
      });
      const newProductionRows = [];
      const newDispatchRows = [];
      byBlock.forEach(({ sheetTab, block, rows }) => {
        const known = customerSheetKnownCounts.find(c => c.customer === customer && c.sheetTab === sheetTab && c.block === block);
        if (!known) return; // never baselined before — this read only sets the baseline, see comment above
        if (rows.length <= known.count) return; // nothing new
        const description = describeBlockForCustomer(customer, sheetTab, block);
        rows.slice(known.count).forEach(r => {
          // stockConfirmed + pushedToSheet: true, both from the moment this row is created — it's
          // already sitting in the real Sheet (that's the whole reason it's being pulled in), so it must
          // never be treated as pending confirmation, and a later push must never send it back out and
          // duplicate it there.
          if (r.production) {
            newProductionRows.push({
              id: genId(), date: r.date, party: '', description, customerHint: '', pieces: r.production, dispatch: 0,
              confirmedCustomer: customer, stockConfirmed: true, pushedToSheet: true, pulledFromSheet: true,
            });
          }
          if (r.dispatch) {
            newDispatchRows.push({
              id: genId(), date: r.date, invoice_no: '', party: customer, buyer_order_no: '', description,
              quantity: r.dispatch, rate: '', amount: '',
              confirmedCustomer: customer, stockConfirmed: true, pushedToSheet: true, pulledFromSheet: true,
            });
          }
        });
      });
      // Routed through addRows (the same dedup gate every extraction-confirm path already uses,
      // keyed on DEDUP_FIELDS — see its own comment on exactly this "row pulled in via Sync from
      // Sheet" shape) instead of appending directly: THE LIVE BUG, confirmed directly against the
      // real test register, 2026-10-17 — this block used to append unconditionally, so a known-count
      // baseline that fell even one row behind the real Sheet (e.g. the debounced persist() for the
      // count bump losing a race with a page reload right after a push) made the next sync re-pull
      // whatever had just been pushed, landing a second, pulledFromSheet-flagged copy (raw Sheet block
      // title, so often differently-cased) right alongside the row that was already there. addRows
      // can't prevent the baseline from drifting, but it does mean a drift like that no longer creates
      // a visible duplicate — it just silently recognizes the "new" row as one already in the register.
      let productionSkipped = 0;
      let dispatchSkipped = 0;
      if (newProductionRows.length) productionSkipped = addRows('production', newProductionRows);
      if (newDispatchRows.length) dispatchSkipped = addRows('customerDispatch', newDispatchRows);
      // Re-baseline AFTER pulling the delta in, using this exact same fresh read — the counts and the
      // rows they were computed from can never drift apart this way.
      updateKnownCountsFromMirrorRows(customer, mirrorRows);
      replaceCustomerMirrorRows(customer, mirrorRows);
      const pulled = (newProductionRows.length - productionSkipped) + (newDispatchRows.length - dispatchSkipped);
      setSyncStatus(prev => ({ ...prev, [customer]: { state: 'done', message: pulled ? `Pulled in ${pulled} entr${pulled === 1 ? 'y' : 'ies'} added directly in the Sheet.` : 'Nothing new in the Sheet.' } }));
    } catch (e) {
      setSyncStatus(prev => ({ ...prev, [customer]: { state: 'error', message: e.message || 'Network error — could not reach the server.' } }));
    }
  };
  // Syncs every customer with a linked Sheet exactly once per page load — nothing more. An earlier,
  // more elaborate version of this ALSO ran a separate count-based reconciliation effect on every
  // render (keyed off confirmedProductionRows/confirmedDispatchRows/allCustomerTabNames, none of which
  // are memoized, so it re-ran constantly) and that combination visibly flickered outstanding counts.
  // Removed entirely rather than debugged further — this single, strictly-once sync (syncFromSheet
  // already handles pulling in / reconciling whatever it finds) is what was actually asked for.
  // autoSyncedRef guarantees the one-time firing even though its own dependency array changes identity
  // on every render.
  const autoSyncedRef = useRef(false);
  useEffect(() => {
    if (!loaded || autoSyncedRef.current || !allCustomerTabNames.length) return;
    autoSyncedRef.current = true;
    allCustomerTabNames.forEach(customer => {
      if (getCustomerSheetId(customer).trim()) syncFromSheet(customer);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, allCustomerTabNames]);
  /* -------- export --------
     Every export button below just packages the relevant rows/columns into a { title, sheets } object
     and hands it to the CopyExportModal — it does NOT build an .xlsx workbook or trigger a download
     itself. That's deliberate: packaging plain JS data can't fail, so the modal (with the
     always-works copy-paste view) is guaranteed to open. The actual .xlsx file is only built, on
     demand, if the person clicks "Download .xlsx" inside that modal. */
  const [copyModal, setCopyModal] = useState(null); // { title, sheets: [{name, rows, columns, kind, title}] }
  const exportSheet = (name, rows, columns) => {
    setCopyModal({ title: name, sheets: [{ name, rows, columns, kind: 'table' }] });
  };
  const exportCustomerStock = (customer) => {
    const groupsForCustomer = customerStockGroups.filter(g => g.customer === customer);
    const stockColumns = [
      { key: 'date', label: 'Date' }, { key: 'opening', label: 'Opening' }, { key: 'pieces', label: 'Production' },
      { key: 'dispatch', label: 'Dispatch' }, { key: 'closing', label: 'Closing' },
    ];
    const sheets = groupsForCustomer.length
      ? groupsForCustomer.map(g => ({ name: g.description || 'variant', title: g.description, rows: g.ledger, columns: stockColumns, kind: 'titled' }))
      : [{ name: 'No data yet', rows: [], columns: stockColumns, kind: 'table' }];
    setCopyModal({ title: `${customer} Stock`, sheets });
  };
  const exportAll = () => {
    const sheets = [];
    sheets.push({ name: 'Raw Material In', rows: rawMaterialIn, columns: COLUMNS.rawMaterialIn, kind: 'table' });
    sheets.push({ name: 'Raw Material Tukda', rows: rawMaterialLeftover, columns: COLUMNS.rawMaterialLeftover, kind: 'table' });
    sheets.push({ name: 'Consumption', rows: consumption, columns: COLUMNS.consumption, kind: 'table' });
    sheets.push({
      name: 'RM Balance', kind: 'table', rows: balanceRows, columns: [
        { key: 'size', label: 'Size' }, { key: 'gsm', label: 'GSM' },
        { key: 'weight_in', label: 'Total In (kg)' }, { key: 'weight_consumed', label: 'Total Consumed (kg)' }, { key: 'balance', label: 'Balance Left (kg)' },
      ],
    });
    sheets.push({ name: 'Production Register', rows: production, columns: COLUMNS.production, kind: 'table' });
    sheets.push({ name: 'Customer Dispatch Bills', rows: customerDispatch, columns: COLUMNS.customerDispatch, kind: 'table' });
    sheets.push({ name: 'Dabur Cutting Specs', rows: daburSpecs, columns: COLUMNS.daburSpecCutting, kind: 'table' });
    sheets.push({
      name: 'Dabur Pending PO', kind: 'table', rows: daburPOWithPending.map(r => ({ ...r, status: r.fulfilled ? 'Fulfilled' : 'Pending' })), columns: [
        ...COLUMNS.daburPO, { key: 'dispatched_qty', label: 'Dispatched Qty' }, { key: 'pending_qty', label: 'Pending Qty' }, { key: 'status', label: 'Status' },
      ],
    });
    sheets.push({ name: 'Dabur Dispatch', rows: daburDispatch, columns: COLUMNS.daburDispatch, kind: 'table' });
    customerNames.forEach(customer => {
      const rows = customerStockGroups.filter(g => g.customer === customer).flatMap(g => g.ledger.map(e => ({
        description: g.description, date: e.date, opening: e.opening, production: e.pieces, dispatch: e.dispatch, closing: e.closing,
      })));
      sheets.push({
        name: `Stock - ${customer}`, kind: 'table', rows, columns: [
          { key: 'description', label: 'Description' }, { key: 'date', label: 'Date' }, { key: 'opening', label: 'Opening' },
          { key: 'production', label: 'Production' }, { key: 'dispatch', label: 'Dispatch' }, { key: 'closing', label: 'Closing' },
        ],
      });
    });
    setCopyModal({ title: 'All Registers', sheets });
  };
  /* ============================== render ============================== */
  const counts = {
    rawMaterialIn: rawMaterialIn.length + rawMaterialLeftover.length, consumption: consumption.length, production: production.length,
    customerDispatch: customerDispatch.length, daburSpecs: daburSpecs.length, daburPO: daburPO.length, daburDispatch: daburDispatch.length,
  };
  return (
    <>
    <div className="fims-root">
      <style>{`
        .fims-root {
          --paper: #ece8df;
          --paper-raised: #f6f3ec;
          --ink: #23262b;
          --ink-soft: #5b5e63;
          --rule: #cfc9ba;
          --ledger-red: #a23b2e;
          --accent: #a97a2f;
          --accent-soft: #f0e2c4;
          --ok: #2f6f5e;
          --ok-soft: #dceae4;
          --warn-soft: #f3ddd6;
          font-family: 'IBM Plex Sans', 'Segoe UI', sans-serif;
          background: var(--paper);
          color: var(--ink);
          min-height: 100%;
          display: flex;
          border-radius: 8px;
          overflow: hidden;
          border: 1px solid var(--rule);
        }
        .fims-root * { box-sizing: border-box; }
        .fims-root h1, .fims-root h2, .fims-root h3 {
          font-family: 'Fraunces', Georgia, serif;
          margin: 0;
          color: var(--ink);
        }
        /* Rail reserves a fixed 60px in the normal flex layout, always — hovering the sidebar never
           shifts or reflows the main content next to it; the expanded sidebar instead floats OVER it as
           an absolutely-positioned overlay (see .sidebar.expanded), same pattern as a VS-Code-style
           hover-expand activity bar. */
        .sidebar-rail { width: 60px; flex-shrink: 0; position: relative; }
        .sidebar {
          position: absolute; top: 0; left: 0; bottom: 0;
          width: 60px;
          background: var(--ink);
          color: #e8e5dc;
          display: flex;
          flex-direction: column;
          padding: 20px 0;
          transition: width 0.15s ease;
          overflow: hidden;
          z-index: 50;
        }
        .sidebar.expanded { width: 232px; box-shadow: 4px 0 20px rgba(0,0,0,0.3); }
        .sidebar .nav-item { justify-content: center; padding: 10px 0; }
        .sidebar .nav-item span { display: none; }
        .sidebar.expanded .nav-item { justify-content: flex-start; padding: 10px 18px; }
        .sidebar.expanded .nav-item span { display: inline; }
        .brand {
          padding: 0 0 14px 0;
          border-bottom: 1px solid rgba(255,255,255,0.12);
          margin-bottom: 10px;
          text-align: center;
        }
        .sidebar.expanded .brand { padding: 0 18px 18px 18px; text-align: left; }
        .brand h1 { font-size: 17px; line-height: 1.3; color: #f6f3ec; }
        .brand p { font-size: 11px; color: #a7a396; margin-top: 4px; letter-spacing: 0.04em; text-transform: uppercase; }
        .nav-item {
          display: flex; align-items: center; gap: 10px;
          padding: 10px 18px;
          font-size: 13.5px;
          cursor: pointer;
          color: #cfcabd;
          border-left: 3px solid transparent;
          transition: background 0.12s, color 0.12s;
        }
        .nav-item:hover { background: rgba(255,255,255,0.05); color: #f6f3ec; }
        .nav-item.active { background: rgba(169,122,47,0.18); color: #f6f3ec; border-left-color: var(--accent); }
        .nav-count { margin-left: auto; font-size: 11px; background: rgba(255,255,255,0.12); padding: 1px 7px; border-radius: 20px; color: #e8e5dc; }
        .main {
          flex: 1;
          min-width: 0;
          display: flex;
          flex-direction: column;
          max-height: 88vh;
          overflow-y: auto;
        }
        .topbar {
          display: flex; align-items: center; justify-content: space-between;
          padding: 16px 26px;
          background: var(--paper-raised);
          border-bottom: 1px solid var(--rule);
          position: sticky; top: 0; z-index: 5;
        }
        .topbar h2 { font-size: 20px; }
        .content { padding: 24px 26px 40px 26px; }
        .panel { background: var(--paper-raised); border: 1px solid var(--rule); border-radius: 6px; padding: 20px; margin-bottom: 20px; position: relative; }
        .panel::before {
          content: ''; position: absolute; left: 14px; top: 0; bottom: 0; width: 2px; background: var(--ledger-red); opacity: 0.55;
        }
        .panel { padding-left: 30px; }
        .panel-header { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 14px; gap: 12px; }
        .subtitle { font-size: 12.5px; color: var(--ink-soft); margin-top: 4px; max-width: 560px; }
        .btn {
          font-family: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
          border-radius: 5px; padding: 8px 14px; display: inline-flex; align-items: center; gap: 6px;
          border: 1px solid transparent; transition: transform 0.08s, background 0.12s;
        }
        .btn:active { transform: scale(0.98); }
        .btn-primary { background: var(--accent); color: #fff; }
        .btn-primary:hover { background: #96692a; }
        .btn-primary:disabled { background: #c9bda0; cursor: not-allowed; }
        .btn-ghost { background: transparent; border-color: var(--rule); color: var(--ink); }
        .btn-ghost:hover { background: var(--accent-soft); }
        .btn-danger { background: var(--ledger-red); color: #fff; }
        .icon-btn { background: transparent; border: none; cursor: pointer; color: var(--ink-soft); padding: 4px; border-radius: 4px; }
        .icon-btn.danger:hover { color: var(--ledger-red); background: var(--warn-soft); }
        .table-wrap { overflow-x: auto; border: 1px solid var(--rule); border-radius: 4px; }
        table { border-collapse: collapse; width: 100%; font-family: 'IBM Plex Mono', monospace; font-size: 12.5px; }
        thead th {
          text-align: left; background: var(--accent-soft); color: #5c4419; font-family: 'IBM Plex Sans', sans-serif;
          font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; padding: 8px 10px; border-bottom: 2px solid var(--rule); white-space: nowrap;
        }
        tbody td { border-bottom: 1px solid var(--rule); padding: 2px 4px; }
        tbody tr:hover { background: rgba(169,122,47,0.06); }
        .cell-input {
          width: 100%; border: 1px solid transparent; background: transparent; font: inherit; color: var(--ink);
          padding: 6px 6px; border-radius: 3px; min-width: 70px;
        }
        .cell-input:focus { outline: none; border-color: var(--accent); background: #fff; }
        .col-action { width: 34px; text-align: center; }
        .empty-state { padding: 30px; text-align: center; color: var(--ink-soft); font-size: 13px; border: 1px dashed var(--rule); border-radius: 6px; }
        .pill { font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 20px; display: inline-block; }
        .pill-ok { background: var(--ok-soft); color: var(--ok); }
        .pill-warn { background: var(--warn-soft); color: var(--ledger-red); }
        .pill-neutral { background: var(--accent-soft); color: #5c4419; }
        .dash-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 14px; margin-bottom: 8px; }
        .dash-card {
          background: var(--paper-raised); border: 1px solid var(--rule); border-radius: 6px; padding: 16px 18px; cursor: pointer;
          transition: transform 0.1s, box-shadow 0.1s;
        }
        .dash-card:hover { transform: translateY(-2px); box-shadow: 0 4px 10px rgba(0,0,0,0.08); }
        .dash-card .num { font-family: 'Fraunces', serif; font-size: 30px; }
        .dash-card .lbl { font-size: 12px; color: var(--ink-soft); margin-top: 2px; }
        .guide-step { display: flex; gap: 14px; padding: 16px 0; border-bottom: 1px solid var(--rule); cursor: pointer; }
        .guide-step:last-child { border-bottom: none; }
        .guide-step:hover .guide-title { color: var(--accent); }
        .guide-num {
          flex-shrink: 0; width: 30px; height: 30px; border-radius: 50%; background: var(--accent); color: #fff;
          font-family: 'Fraunces', serif; font-size: 14px; display: flex; align-items: center; justify-content: center;
        }
        .guide-title { font-size: 14.5px; font-weight: 700; margin-bottom: 4px; transition: color 0.12s; }
        .guide-what { font-size: 12.5px; color: var(--ink); margin-bottom: 4px; line-height: 1.5; }
        .guide-how { font-size: 12.5px; color: var(--ink-soft); line-height: 1.5; }
        .guide-how b { color: var(--ink); font-weight: 600; }
        .upload-grid { display: grid; grid-template-columns: 1.1fr 1fr; gap: 20px; align-items: start; }
        @media (max-width: 880px) { .upload-grid { grid-template-columns: 1fr; } }
        .doc-select { width: 100%; padding: 10px 12px; border-radius: 5px; border: 1px solid var(--rule); font: inherit; font-size: 13.5px; background: #fff; margin-bottom: 6px; }
        .doc-hint { font-size: 12px; color: var(--ink-soft); margin-bottom: 16px; }
        .dropzone {
          display: flex; flex-direction: column; align-items: center; justify-content: center;
          width: 100%; box-sizing: border-box;
          border: 2px dashed var(--rule); border-radius: 8px; padding: 26px; text-align: center;
          background: #fff; cursor: pointer; transition: border-color 0.12s, background 0.12s;
        }
        .dropzone:hover { background: var(--accent-soft); border-color: var(--accent); }
        .preview-img { max-width: 100%; max-height: 70vh; object-fit: contain; border-radius: 6px; border: 1px solid var(--rule); margin-top: 12px; cursor: zoom-in; background: #fff; }
        .error-box { display: flex; gap: 8px; align-items: flex-start; background: var(--warn-soft); border: 1px solid var(--ledger-red); color: #6b241a; padding: 10px 12px; border-radius: 5px; font-size: 12.5px; margin: 10px 0; }
        .flagged-row { background: var(--warn-soft) !important; }
        /* A different tone than .flagged-row on purpose — flagged-row means "extraction wasn't
           confident," this means "confirmed, but no real customer attached yet" (still Unassigned, or
           a suggestion that didn't match anyone known). Disappears automatically the moment the row
           gets a real customer, so it's always safe to leave a row highlighted until you get to it. */
        .needs-customer-row { background: var(--accent-soft) !important; }
        /* A row on Pending Production/Dispatch Review whose customer IS known but whose item isn't in
           the Product Catalog yet — i.e. it needs a Sheet tab/Block picked by hand right here. Same
           warning tone as .flagged-row (deliberately, since it's the same "needs your attention before
           this counts" meaning) but its own class so it's never confused with extraction confidence. */
        .needs-tabblock-row { background: var(--warn-soft) !important; }
        .batch-fill-row th { background: var(--accent-soft); font-weight: 400; padding: 4px 6px; }
        .col-select { width: 26px; text-align: center; cursor: pointer; user-select: none; }
        /* A distinct tone from flagged-row/needs-customer-row's amber/red so a selected row still
           reads clearly even when it also happens to be flagged. */
        .row-selected { background: var(--ok-soft) !important; }
        .info-box { display: flex; gap: 8px; align-items: flex-start; background: var(--accent-soft); border: 1px solid var(--rule); color: var(--ink); padding: 10px 12px; border-radius: 5px; font-size: 12.5px; margin: 10px 0; }
        .field-row { display: flex; gap: 10px; align-items: center; margin-bottom: 14px; flex-wrap: wrap; }
        .text-input { padding: 8px 10px; border-radius: 5px; border: 1px solid var(--rule); font: inherit; font-size: 13px; }
        .review-box { border: 1px solid var(--accent); border-radius: 6px; padding: 16px; background: #fff; margin-top: 18px; }
        .review-actions { display: flex; gap: 10px; margin-top: 14px; }
        .section-label { font-size: 13px; font-weight: 700; margin: 18px 0 8px 0; color: var(--ink); }
        /* Customer Stock's per-customer panels are collapsible <details> so a customer with nothing
           to look at collapses to one line instead of taking up the same space as one that needs a
           decision — the page used to be a long wall of identical-looking tables no matter how much
           (or little) actually needed attention; this is the fix for that. */
        .customer-review-summary { list-style: none; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
        .customer-review-summary::-webkit-details-marker { display: none; }
        .customer-review-summary-main { display: flex; align-items: center; gap: 8px; }
        .customer-review-summary-main h2 { margin: 0; }
        .customer-review-summary-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .details-chevron { flex-shrink: 0; color: var(--ink-soft); transition: transform 0.12s; }
        .customer-review-panel[open] > .customer-review-summary .details-chevron { transform: rotate(90deg); }
        .customer-review-panel:not([open]) { padding-bottom: 20px; }
        /* Bold, high-contrast dividers between the three very different kinds of things Customer
           Stock shows (things waiting on a decision, things nobody's claimed at all, and the running
           per-customer ledgers) — distinct enough in weight that the eye can jump straight to the
           right zone instead of parsing every panel in order to find it. */
        .stock-section-divider { display: flex; align-items: baseline; gap: 10px; margin: 28px 0 12px 0; padding-bottom: 8px; border-bottom: 2px solid var(--ink); }
        .stock-section-divider:first-child { margin-top: 0; }
        .stock-section-divider-label { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--ink); }
        .spin { animation: fims-spin 1s linear infinite; }
        @keyframes fims-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        .consumption-date-row { cursor: pointer; background: var(--paper); }
        .consumption-date-row td { padding: 8px 10px; }
        .consumption-date-row:hover { background: var(--rule); }
      `}</style>
      <div className="sidebar-rail">
        <aside
          className={`sidebar ${sidebarExpanded ? 'expanded' : ''}`}
          onMouseEnter={() => setSidebarExpanded(true)}
          onMouseLeave={() => setSidebarExpanded(false)}
        >
          <div className="brand">
            {sidebarExpanded
              ? <><h1>Shyam Adarsh Pack</h1><p>Inventory &amp; Production</p></>
              : <div style={{ fontSize: 13, fontWeight: 700, color: '#f6f3ec' }} title="Shyam Adarsh Pack — Inventory & Production">SA</div>}
          </div>
          {NAV.map(item => {
            const Icon = item.icon;
            const count = counts[item.key];
            return (
              <div key={item.key} className={`nav-item ${activeTab === item.key ? 'active' : ''}`} onClick={() => setActiveTab(item.key)} title={!sidebarExpanded ? item.label : undefined}>
                <Icon size={16} />
                <span>{item.label}</span>
                {sidebarExpanded && typeof count === 'number' && <span className="nav-count">{count}</span>}
              </div>
            );
          })}
        </aside>
      </div>
      <div className="main">
        <div className="topbar">
          <h2>{activeTab === 'search' ? `Search: "${globalQuery}"` : NAV.find(n => n.key === activeTab)?.label}</h2>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <input
              className="text-input"
              placeholder="Search every register — party, item, invoice, PO no…"
              value={globalQuery}
              onChange={e => setGlobalQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && globalQuery.trim()) setActiveTab('search'); }}
              style={{ width: 280 }}
            />
            <button className="btn" onClick={() => { if (globalQuery.trim()) setActiveTab('search'); }} title="Search across every register"><Search size={15} /></button>
            <button className="btn btn-primary" onClick={exportAll}><FileSpreadsheet size={15} /> Export all to Excel</button>
          </div>
        </div>
        <div className="content">
          {Object.keys(saveFailures).length > 0 && (
            <div className="panel" style={{ borderColor: 'var(--ledger-red)', marginBottom: 16 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <AlertCircle size={18} color="var(--ledger-red)" style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>Some changes haven't saved to your Google Sheet</div>
                  <p className="subtitle" style={{ marginBottom: 8 }}>These are still safe in this browser tab, but the write to the Sheet itself failed and gave up retrying automatically. Don't close this tab until these are saved, or that data won't reach the Sheet.</p>
                  {Object.entries(saveFailures).map(([key, f]) => (
                    <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
                      <span style={{ fontSize: 13 }}><strong>{registerDisplayName(key)}</strong> — {f.message}</span>
                      <button className="btn btn-ghost" onClick={f.retry}><RefreshCw size={13} /> Retry now</button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
          {loadFailed && (
            <div className="empty-state" style={{ borderColor: 'var(--ledger-red)', color: 'var(--ledger-red)' }}>
              <strong>Couldn't load your data after several tries.</strong>
              <div style={{ marginTop: 8, color: 'var(--text)' }}>
                Nothing on this screen is safe to act on right now — no rows have been changed, but
                confirming or pushing anything from here could overwrite real data with an incomplete
                copy. Check your connection and reload the page before doing anything else.
              </div>
              <button className="btn btn-primary" style={{ marginTop: 12 }} onClick={() => window.location.reload()}>
                <RefreshCw size={15} /> Reload
              </button>
            </div>
          )}
          {!loaded && !loadFailed && <div className="empty-state">Loading your registers…</div>}
          {loaded && activeTab === 'dashboard' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 4 }}>How this system works</h2>
                <p className="subtitle" style={{ marginBottom: 6 }}>The order things usually happen in, start to finish. Click any step to jump straight to that tab.</p>
                {GUIDE_STEPS.map((step, i) => (
                  <div className="guide-step" key={i} onClick={() => setActiveTab(step.tab)}>
                    <div className="guide-num">{i + 1}</div>
                    <div>
                      <div className="guide-title">{step.title}</div>
                      <div className="guide-what">{step.what}</div>
                      <div className="guide-how"><b>Do this:</b> {step.how}</div>
                    </div>
                  </div>
                ))}
              </div>
              <p className="subtitle" style={{ marginBottom: 18 }}>Everything below is stored on this device for your account and stays put between visits. Click any card to jump to that register.</p>
              <div className="dash-grid">
                {NAV.filter(n => n.key !== 'dashboard' && n.key !== 'upload' && n.key !== 'customerStock' && n.key !== 'customerMapping' && n.key !== 'aliases' && n.key !== 'settings').map(n => (
                  <div className="dash-card" key={n.key} onClick={() => setActiveTab(n.key)}>
                    <div className="num">{counts[n.key]}</div>
                    <div className="lbl">{n.label}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {loaded && activeTab === 'upload' && (
            <div className="upload-grid">
              <div className="panel" style={{ paddingLeft: 30 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                  <h2 style={{ marginBottom: 14 }}>1. Choose document &amp; upload</h2>
                  {(queuedPages.length > 0 || fileResults.length > 0 || skippedPages.length > 0) && (
                    <button className="icon-btn" style={{ fontSize: 11.5, textDecoration: 'underline', whiteSpace: 'nowrap' }} disabled={extracting} onClick={resetUploadState}>
                      Start fresh (clear everything queued)
                    </button>
                  )}
                </div>
                {/* Switching this only changes what the NEXT upload gets tagged as — anything already
                    queued or under review keeps its own original type (see docTypeKey), so switching
                    types mid-flow to upload a different kind of document never discards what's there. */}
                <select className="doc-select" value={docType} onChange={(e) => setDocType(e.target.value)}>
                  {DOCUMENT_TYPES.map(d => <option key={d.key} value={d.key}>{d.label}</option>)}
                </select>
                <div className="doc-hint">{activeConfig.hint}</div>
                <div className="doc-hint" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: -8 }}>
                  {(trainingExamples[docType]?.length || 0) > 0
                    ? <>
                        <span>📚 {trainingExamples[docType].length} correction{trainingExamples[docType].length === 1 ? '' : 's'} learned for this document type.</span>
                        <button className="icon-btn" style={{ textDecoration: 'underline', fontSize: 11.5 }} onClick={clearTrainingForType}>reset</button>
                      </>
                    : <span>No corrections learned yet for this document type — edits you make in the review step below will be remembered for next time.</span>}
                </div>
                <label className="dropzone" htmlFor="fileInput">
                  <Upload size={22} style={{ marginBottom: 6 }} />
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>Click to upload photos, scans, or PDFs</div>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-soft)', marginTop: 4 }}>JPG, PNG, or PDF — select multiple files at once if you like. Emailed or hard-copy docs — scan, photograph, or save the PDF, then upload here.</div>
                </label>
                <input id="fileInput" type="file" accept="image/*,application/pdf" multiple style={{ display: 'none' }} onChange={(e) => handleFiles(e.target.files)} />
                {pdfLoading && <div className="doc-hint" style={{ marginTop: 10 }}><Loader2 size={13} className="spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />Reading file(s)…</div>}
                {preview && (
                  <div style={{ position: 'relative', display: 'inline-block' }}>
                    <img src={preview} alt="preview" className="preview-img" title="Click to enlarge" onClick={() => setZoomedImage(preview)} />
                    {/* The thumbnail grid below (with its own × per page) only renders once there are
                        2+ queued pages — with exactly one left, this was the only preview shown and it
                        had no way to drop it at all, confirmed directly as a real dead end: "Start
                        fresh" was the only option, which also discards anything already extracted, not
                        just this one queued page. Mirrors the same removeQueuedPage/× control the
                        multi-page grid already has, just for the single-page case it never covered. */}
                    {queuedPages.length === 1 && (
                      <button
                        title="Remove from queue"
                        onClick={(e) => { e.stopPropagation(); removeQueuedPage(queuedPages[0].id); }}
                        style={{ position: 'absolute', top: -8, right: -8, width: 22, height: 22, borderRadius: '50%', border: 'none', background: 'var(--ledger-red)', color: '#fff', fontSize: 13, lineHeight: '22px', textAlign: 'center', padding: 0, cursor: 'pointer' }}>
                        ×
                      </button>
                    )}
                  </div>
                )}
                {queuedPages.length > 1 && (
                  <div style={{ marginTop: 10 }}>
                    <div className="doc-hint">{queuedIndex + 1} of {queuedPages.length}: {queuedPages[queuedIndex]?.label} ({docTypeLabel(queuedPages[queuedIndex]?.docTypeKey)}) — click a thumbnail to preview it, click × to drop it from the queue (works anytime, even mid-extraction), or extract everything at once.</div>
                    {new Set(queuedPages.map(p => p.docTypeKey)).size > 1 && (
                      <div className="doc-hint" style={{ marginBottom: 4 }}>This queue has more than one document type in it — each page still extracts and confirms as its own type, hover a thumbnail to check which.</div>
                    )}
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                      {queuedPages.map((p, idx) => (
                        <div key={p.id} style={{ position: 'relative' }}>
                          <img src={p.dataUrl} alt={p.label} title={`${p.label} (${docTypeLabel(p.docTypeKey)})`}
                            onClick={() => selectQueuedPage(idx)}
                            style={{ width: 54, height: 54, objectFit: 'cover', borderRadius: 4, cursor: 'pointer', border: idx === queuedIndex ? '2px solid var(--accent)' : '1px solid var(--rule)' }} />
                          <button
                            title="Remove from queue"
                            onClick={(e) => { e.stopPropagation(); removeQueuedPage(p.id); }}
                            style={{ position: 'absolute', top: -6, right: -6, width: 18, height: 18, borderRadius: '50%', border: 'none', background: 'var(--ledger-red)', color: '#fff', fontSize: 11, lineHeight: '18px', textAlign: 'center', padding: 0, cursor: 'pointer' }}>
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {skippedPages.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div className="doc-hint" style={{ marginBottom: 4 }}>Auto-skipped as duplicate/e-Way Bill pages (no API call used) — click + to queue one anyway if you actually need it:</div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {skippedPages.map(p => (
                        <div key={p.id} style={{ position: 'relative' }}>
                          <img src={p.dataUrl} alt={p.label} title={`${p.label} (${p.copyLabel})`}
                            style={{ width: 54, height: 54, objectFit: 'cover', borderRadius: 4, opacity: 0.5, border: '1px dashed var(--rule)' }} />
                          <button
                            title="Queue this page anyway"
                            onClick={() => restoreSkippedPage(p.id)}
                            style={{ position: 'absolute', top: -6, right: -6, width: 18, height: 18, borderRadius: '50%', border: 'none', background: 'var(--accent)', color: '#fff', fontSize: 12, lineHeight: '18px', textAlign: 'center', padding: 0, cursor: 'pointer' }}>
                            +
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {errorMsg && <div className="error-box"><AlertCircle size={16} /><span>{errorMsg}</span></div>}
                <div style={{ marginTop: 14, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button className="btn btn-primary" disabled={!base64Img || extracting} onClick={runExtraction}>
                    {extracting ? <Loader2 size={15} className="spin" /> : <ImageIcon size={15} />}
                    {extracting ? 'Reading document…' : queuedPages.length > 1 ? `Extract this one only` : 'Extract data'}
                  </button>
                  {queuedPages.length > 1 && (
                    <button className="btn btn-ghost" disabled={extracting} onClick={runExtractionAllQueued}>
                      <FileText size={15} /> Extract all {queuedPages.length}
                    </button>
                  )}
                  {extracting && (
                    <button className="btn btn-danger" onClick={cancelExtraction}>
                      <XCircle size={15} /> Cancel
                    </button>
                  )}
                </div>
              </div>
              <div className="panel" style={{ paddingLeft: 30 }}>
                <h2 style={{ marginBottom: 14 }}>2. Review &amp; confirm</h2>
                {!fileResults.length && <div className="empty-state">Extracted rows will show up here for you to check and correct before they're added to the register. Nothing is saved automatically.</div>}
                {fileResults.length > 0 && (() => {
                  // A page whose extraction genuinely found nothing (a non-spec page — blank, wrong
                  // layout, unrelated) needs no review at all: nothing to fix, nothing to confirm. It
                  // stays in fileResults (still counts toward doneCount, still excluded from
                  // confirmAllPages the same way it always was), but is skipped entirely in the browser
                  // below — never its own tab to click past, never something to land on.
                  const isEmptyResolvedPage = (r) => r && r.status === 'done' && !r.rows.length;
                  const visibleIndices = fileResults.map((_, i) => i).filter(i => !isEmptyResolvedPage(fileResults[i]));
                  const skippedCount = fileResults.length - visibleIndices.length;
                  const rawIdx = Math.min(activeResultIndex, fileResults.length - 1);
                  // If the page actually pointed at has nothing to review, show the nearest one after
                  // it that does instead (falling back to the last visible one, or — only when EVERY
                  // page in the whole batch turned out empty — the raw index itself, so `page` is still
                  // defined and the existing "nothing found" empty-state UI still renders).
                  const posRaw = visibleIndices.indexOf(rawIdx);
                  const idx = posRaw !== -1 ? rawIdx : (visibleIndices.find(i => i > rawIdx) ?? visibleIndices[visibleIndices.length - 1] ?? rawIdx);
                  const page = fileResults[idx];
                  const posInVisible = visibleIndices.indexOf(idx);
                  const prevVisibleIdx = posInVisible > 0 ? visibleIndices[posInVisible - 1] : null;
                  const nextVisibleIdx = (posInVisible !== -1 && posInVisible < visibleIndices.length - 1) ? visibleIndices[posInVisible + 1] : null;
                  // Resolved from THIS page's own tag, not the dropdown's current value — a batch can
                  // now mix document types, and each page's label/columns must reflect what IT actually
                  // is, regardless of what's selected in the dropdown by the time it's being reviewed.
                  const pageConfig = DOCUMENT_TYPES.find(d => d.key === page.docTypeKey) || activeConfig;
                  const doneCount = fileResults.filter(r => r.status === 'done').length;
                  const remainingCount = fileResults.filter(r => r.status === 'pending' || r.status === 'error').length;
                  // "Confirm all" only ever bulk-confirms pages with NO flagged row on them (see
                  // confirmAllPages) — a page carrying a flag needs its own individual confirm, the
                  // same moment the flag's warning banner is actually visible. Split out here, against
                  // the SAME base set confirmAllPages itself uses (done AND has rows — a truncated-
                  // empty page is neither "clean" nor "flagged," it's just empty), so the button's own
                  // count is never misleading about how many it's actually about to touch.
                  const donePagesWithRows = fileResults.filter(r => r.status === 'done' && r.rows.length);
                  const cleanDoneCount = donePagesWithRows.filter(p => !p.rows.some(x => x.flagged)).length;
                  const flaggedDoneCount = donePagesWithRows.length - cleanDoneCount;
                  return (
                    <div>
                      {fileResults.length > 1 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
                          <button className="icon-btn" disabled={prevVisibleIdx === null} onClick={() => setActiveResultIndex(prevVisibleIdx)}>◀</button>
                          <span style={{ fontSize: 12.5 }}>
                            File {posInVisible === -1 ? 0 : posInVisible + 1} of {visibleIndices.length}
                            {skippedCount > 0 ? ` (${skippedCount} skipped — nothing to review)` : ''} — {doneCount} done so far
                          </span>
                          <button className="icon-btn" disabled={nextVisibleIdx === null} onClick={() => setActiveResultIndex(nextVisibleIdx)}>▶</button>
                          <div style={{ display: 'flex', gap: 5, marginLeft: 6, flexWrap: 'wrap' }}>
                            {visibleIndices.map(i => {
                              const r = fileResults[i];
                              return (
                                <span key={r.id} onClick={() => setActiveResultIndex(i)} title={`${r.label} (${docTypeLabel(r.docTypeKey)})`}
                                  style={{
                                    width: 22, height: 22, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                                    fontSize: 10, cursor: 'pointer', border: i === idx ? '2px solid var(--accent)' : '1px solid var(--rule)',
                                    background: r.status === 'done' ? 'var(--ok-soft)' : r.status === 'error' ? 'var(--warn-soft)' : r.status === 'extracting' ? 'var(--accent-soft)' : '#fff',
                                  }}>
                                  {r.status === 'extracting' ? <Loader2 size={11} className="spin" /> : i + 1}
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      <p className="subtitle" style={{ marginBottom: 10 }}>{page.label}</p>
                      {page.status === 'extracting' && <div className="doc-hint"><Loader2 size={13} className="spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />Reading this one…</div>}
                      {page.status === 'pending' && <div className="doc-hint">Waiting its turn…</div>}
                      {page.status === 'error' && (
                        <div>
                          <div className="error-box"><AlertCircle size={16} /><span>Failed: {page.error}</span></div>
                          <button className="btn btn-ghost" onClick={() => selectQueuedPage(idx)}>Select this file, then hit "Extract this one only" to retry</button>
                        </div>
                      )}
                      {page.status === 'done' && (
                        <div>
                          {page.truncated && (
                            <div className="error-box" style={{ marginBottom: 10 }}>
                              <AlertCircle size={16} />
                              <span>Claude's response was cut off before it finished this page — there may be more rows than the {page.rows.length} shown below. Check against the original document, then re-extract if anything's missing (a fresh attempt isn't guaranteed to hit the same cutoff).</span>
                            </div>
                          )}
                          {page.rows.some(r => r.flagged) && (
                            <div className="error-box" style={{ marginBottom: 10 }}>
                              <AlertCircle size={16} />
                              <span>{page.rows.filter(r => r.flagged).length} row(s) below are flagged (highlighted, with a warning icon on the first cell) — the model wasn't confident about a value, usually because a column looked cut off/missing or a crossed-out number was ambiguous. Check those against the original document and fix by hand; nothing was guessed for them.</span>
                            </div>
                          )}
                          {/* page.docTypeKey is this page's OWN tag from when it was queued, not whatever
                              the dropdown currently shows (see docTypeKey's own comment — switching the
                              dropdown never retags something already queued, on purpose). If those two
                              now disagree, this page was extracted using a DIFFERENT prompt than what's
                              currently selected -- confirmed directly as a real, alarming-looking result:
                              a Production Register page queued while "Mill Packing Slip" was still
                              selected got forced through that prompt's schema and came back with
                              hallucinated mill/reel data built out of real numbers from the actual page.
                              This is never silently dangerous (nothing saves without a person clicking
                              Confirm, looking straight at this warning first), but without an explicit
                              call-out it just looks like broken/random output. */}
                          {page.docTypeKey !== docType && (
                            <div className="error-box" style={{ marginBottom: 10 }}>
                              <AlertCircle size={16} />
                              <span>This file was queued as <strong>{pageConfig.label}</strong> — different from <strong>{docTypeLabel(docType)}</strong>, which is selected now. It extracted using its own original type (switching the dropdown only affects new uploads, never something already queued), so if that's not the document type this page actually is, discard it below and re-upload it with the right type selected instead of confirming.</span>
                            </div>
                          )}
                          <p className="subtitle" style={{ marginBottom: 10 }}>{page.rows.length} row(s) found for <strong>{pageConfig.label}</strong>. Fix anything that looks wrong, then confirm.</p>
                          <EditableTable columns={REVIEW_COLUMNS[pageConfig.register] || COLUMNS[pageConfig.register]} rows={page.rows}
                            onUpdate={(rowId, field, value) => updateReviewCell(idx, rowId, field, value)}
                            onDelete={(rowId) => deleteReviewRow(idx, rowId)}
                            emptyLabel="All rows removed — nothing to add."
                            sortByDate={false} showBatchFill slNoZeroMeansFour={pageConfig.register === 'consumption'} />
                          <div className="review-actions">
                            <button className="btn btn-primary" onClick={() => confirmPage(idx)} disabled={!page.rows.length}><CheckCircle2 size={15} /> Add {page.rows.length} row(s) to register</button>
                            {page.truncated && (
                              <button className="btn btn-ghost" disabled={extracting} onClick={() => reextractFile(page.id)}><RefreshCw size={15} /> Re-extract this file</button>
                            )}
                            <button className="btn btn-ghost" onClick={() => discardPage(idx)}><XCircle size={15} /> Discard this file</button>
                          </div>
                        </div>
                      )}
                      {fileResults.length > 1 && (doneCount > 0 || remainingCount > 0) && (
                        <div className="review-actions" style={{ borderTop: '1px solid var(--rule)', paddingTop: 14, marginTop: 14, flexWrap: 'wrap' }}>
                          {cleanDoneCount > 0 && <button className="btn btn-primary" onClick={confirmAllPages}><CheckCircle2 size={15} /> Confirm all {cleanDoneCount} completed file(s) at once</button>}
                          {flaggedDoneCount > 0 && <span className="doc-hint" style={{ alignSelf: 'center' }}>{flaggedDoneCount} completed file{flaggedDoneCount === 1 ? '' : 's'} flagged — review {flaggedDoneCount === 1 ? 'it' : 'them'} individually before confirming</span>}
                          {extracting && <button className="btn btn-danger" onClick={cancelExtraction}><XCircle size={15} /> Cancel</button>}
                          {!extracting && remainingCount > 0 && <button className="btn btn-ghost" onClick={runExtractionRemaining}><Upload size={15} /> Retry remaining {remainingCount}</button>}
                          <button className="btn btn-ghost" disabled={extracting} onClick={discardAllPages}><XCircle size={15} /> Discard everything</button>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
          {loaded && activeTab === 'rawMaterialIn' && (
            <div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Inward Entries (reels + tukda)</h2><p className="subtitle">One table per size, same as the physical register book, split into original mill reels and tukda (leftover) reels. Nothing is summed here — every line stays its own row. "Consumed" is left blank for now; it'll be filled in once entries are matched against consumption reports.</p></div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button className="btn btn-ghost" onClick={() => exportSheet('Raw_Material_In', rawMaterialIn, COLUMNS.rawMaterialIn)}><Download size={15} /> Export reels</button>
                    <button className="btn btn-ghost" onClick={() => exportSheet('Raw_Material_Tukda', rawMaterialLeftover, COLUMNS.rawMaterialLeftover)}><Download size={15} /> Export tukda</button>
                  </div>
                </div>
                {!!(rawMaterialIn.length || rawMaterialLeftover.length) && (
                  <div className="field-row" style={{ marginBottom: 14 }}>
                    <select className="doc-select" style={{ width: 160, marginBottom: 0 }} value={rmSizeFilter} onChange={e => setRmSizeFilter(e.target.value)}>
                      <option value="">All sizes</option>
                      {rawMaterialBySize.map(g => <option value={g.size} key={g.size}>Size {g.size}</option>)}
                    </select>
                    <select className="doc-select" style={{ width: 160, marginBottom: 0 }} value={rmGsmFilter} onChange={e => setRmGsmFilter(e.target.value)}>
                      <option value="">All GSM</option>
                      {rawMaterialGsmOptions.map(g => <option value={g} key={g}>GSM {g}</option>)}
                    </select>
                    <select className="doc-select" style={{ width: 160, marginBottom: 0 }} value={rmTypeFilter} onChange={e => setRmTypeFilter(e.target.value)}>
                      <option value="">All types</option>
                      <option value="reel">Reels</option>
                      <option value="tukda">Tukda</option>
                    </select>
                    {(rmSizeFilter || rmGsmFilter || rmTypeFilter) && (
                      <button className="btn btn-ghost" onClick={() => { setRmSizeFilter(''); setRmGsmFilter(''); setRmTypeFilter(''); }}>Clear filters</button>
                    )}
                  </div>
                )}
                {!(rawMaterialIn.length || rawMaterialLeftover.length) && <div className="empty-state">Upload some mill slips to see inward entries here.</div>}
                {!!(rawMaterialIn.length || rawMaterialLeftover.length) && !rawMaterialGroupsFiltered.length && <div className="empty-state">No entries match that filter.</div>}
                {rawMaterialGroupsFiltered.map(group => {
                  const reelRows = group.rows.filter(r => r._stockType === 'reel');
                  const tukdaRows = group.rows.filter(r => r._stockType === 'tukda');
                  return (
                    <div key={group.size} style={{ marginBottom: 20 }}>
                      <div style={{ marginBottom: 6 }}>
                        <strong>Size {group.size}</strong>
                        <span className="doc-hint" style={{ marginLeft: 8 }}>Reels: {group.reelCount} · Tukda: {group.tukdaCount}</span>
                      </div>
                      {!!reelRows.length && (
                        <div style={{ marginBottom: tukdaRows.length ? 14 : 0 }}>
                          <div className="section-label">Reels</div>
                          <EditableTable columns={RAW_MATERIAL_SIZE_COLUMNS} rows={reelRows}
                            onUpdate={updateRow('rawMaterialIn')} onDelete={deleteRow('rawMaterialIn')} suppressFlags />
                        </div>
                      )}
                      {!!tukdaRows.length && (
                        <div>
                          <div className="section-label">Tukda</div>
                          <EditableTable columns={RAW_MATERIAL_SIZE_COLUMNS} rows={tukdaRows}
                            onUpdate={updateRow('rawMaterialLeftover')} onDelete={deleteRow('rawMaterialLeftover')} suppressFlags />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {loaded && activeTab === 'consumption' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Consumption</h2>
                <p className="subtitle">Every row extracted from a Daily Consumption Report. Matching against the Raw Material Register runs automatically by Size + GSM + Weight — that fills in "Consumed" on the matching reel in Inward Entries, nothing is deleted from there. A row the automatic matcher can't resolve shows "Unmatched" with a dropdown here to pick the reel by hand.</p>
                <div className="dash-grid" style={{ marginTop: 14, marginBottom: 4 }}>
                  <div className="dash-card" style={{ cursor: 'default' }}>
                    <div className="num">{todaysConsumption.toLocaleString('en-IN')}</div>
                    <div className="lbl">Today's Consumption (kg) — Weight Consumed minus Leftover</div>
                  </div>
                  <div className="dash-card" style={{ cursor: 'default' }}>
                    <div className="num">{thisMonthsConsumption.toLocaleString('en-IN')}</div>
                    <div className="lbl">This Month's Consumption (kg) — Weight Consumed minus Leftover</div>
                  </div>
                </div>
              </div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Consumption Entries (from daily reports)</h2></div>
                  <button className="btn btn-ghost" onClick={() => exportSheet('Consumption', consumption, COLUMNS.consumption)}><Download size={15} /> Export</button>
                </div>
                {!consumption.length && <div className="empty-state">No entries yet.</div>}
                {!!consumption.length && (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          {COLUMNS.consumption.map(c => <th key={c.key}>{c.label}</th>)}
                          <th>Match</th>
                          <th className="col-action"></th>
                        </tr>
                      </thead>
                      {consumptionByDate.map(group => {
                        const isOpen = isConsumptionGroupOpen(group);
                        const renderRow = (row) => {
                          const matched = row.matchStatus === 'matched';
                          // The matched reel can be an original mill reel or a tukda reel — both
                          // registers are searched by id, which is enough since ids are unique across
                          // both (genId() doesn't reuse across registers).
                          const matchedReel = matched ? (rawMaterialIn.find(r => r.id === row.matchedRawMaterialId) || rawMaterialLeftover.find(r => r.id === row.matchedRawMaterialId)) : null;
                          // Candidate reels for a manual pick: unconsumed, same numeric size, same numeric
                          // GSM, and same shade (when both sides actually have one recorded) as this
                          // consumption row — narrows the dropdown to plausible reels instead of listing all
                          // of stock (confirmed directly: with only size filtered, a mixed-GSM stock room
                          // made for a long, hard-to-scan list of reels that could never actually be the
                          // right one). Shade is skipped as a filter when either side has no shade captured,
                          // same reasoning as weight below — better to show extra candidates than to hide the
                          // right reel because a shade code wasn't read. WEIGHT is deliberately still not
                          // filtered on — a manual pick exists specifically for rows the automatic exact
                          // matcher (size+GSM+weight) already failed to resolve, and weight is usually the
                          // one field that's off (a misread digit), so filtering on it too would hide the
                          // very reel this row is actually about. Pulled from both registers — a tukda reel
                          // is just as valid a manual pick as an original one.
                          const rowShade = String(row.shade || '').trim().toLowerCase();
                          const candidateFilter = (r) => {
                            if (r.consumed || num(r.size) !== num(row.size) || num(r.gsm) !== num(row.gsm)) return false;
                            const rShade = String(r.shade || '').trim().toLowerCase();
                            if (!rowShade || !rShade) return true;
                            return rShade === rowShade;
                          };
                          const candidates = matched ? [] : [
                            ...rawMaterialIn.filter(candidateFilter).map(r => ({ ...r, _stockType: 'reel' })),
                            ...rawMaterialLeftover.filter(candidateFilter).map(r => ({ ...r, _stockType: 'tukda' })),
                          ].sort((a, b) => num(a.weight_kg) - num(b.weight_kg));
                          return (
                            <tr key={row.id}>
                              {COLUMNS.consumption.map(c => (
                                <td key={c.key}>
                                  <BufferedCellInput className="cell-input" type={c.type === 'number' ? 'number' : 'text'}
                                    value={row[c.key]}
                                    onCommit={(v) => updateRow('consumption')(row.id, c.key, v)} />
                                </td>
                              ))}
                              <td>
                                {matched ? (
                                  <span className="pill pill-ok" title={matchedReel ? `Matched to ${matchedReel.mill || 'reel'} dated ${matchedReel.date}` : 'Matched'}>
                                    Matched{matchedReel ? ` — ${matchedReel.mill}` : ''}
                                  </span>
                                ) : (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                    <span className="pill pill-warn">Unmatched</span>
                                    <select className="doc-select" style={{ width: 210, marginBottom: 0 }}
                                      value={manualMatchPicks[row.id] || ''}
                                      onChange={(e) => setManualMatchPicks(prev => ({ ...prev, [row.id]: e.target.value }))}>
                                      <option value="">Pick a reel...</option>
                                      {candidates.map(c => (
                                        <option value={c.id} key={c.id}>{c.size} / {c.gsm}gsm{c.shade ? ` ${c.shade}` : ''} · {c.weight_kg}kg · {c.date}{c._stockType === 'tukda' ? ' · Tukda' : ''}</option>
                                      ))}
                                    </select>
                                    <button className="btn btn-ghost" disabled={!manualMatchPicks[row.id]}
                                      onClick={() => manuallyMatchConsumptionRow(row.id, manualMatchPicks[row.id])}>Match</button>
                                  </div>
                                )}
                              </td>
                              <td className="col-action">
                                <button className="icon-btn danger" title="Delete row" onClick={() => deleteRow('consumption')(row.id)}>
                                  <Trash2 size={15} />
                                </button>
                              </td>
                            </tr>
                          );
                        };
                        return (
                          <tbody key={group.date}>
                            <tr className="consumption-date-row" onClick={() => setConsumptionGroupOverrides(prev => ({ ...prev, [group.date]: !isOpen }))}>
                              <td colSpan={COLUMNS.consumption.length + 2}>
                                <span style={{ display: 'inline-block', width: 14 }}>{isOpen ? '▾' : '▸'}</span>
                                <strong>{group.date}</strong>
                                <span className="doc-hint" style={{ marginLeft: 8 }}>{group.rows.length} entr{group.rows.length === 1 ? 'y' : 'ies'} · Net consumed: {group.netWeight.toLocaleString('en-IN')} kg</span>
                                {!group.allMatched && <span className="pill pill-warn" style={{ marginLeft: 8 }}>Unmatched entries</span>}
                              </td>
                            </tr>
                            {isOpen && group.rows.map(renderRow)}
                          </tbody>
                        );
                      })}
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
          {loaded && activeTab === 'production' && (
            <RegisterPanel title="Production Register" subtitle="From handwritten daily production sheets — covers both the shade/size/GSM style and the product-description style. Rows from the description style also feed the Customer Stock tab. Dispatch bills do NOT land here — see the Customer Dispatch Bills tab." columns={COLUMNS.production} rows={production}
              onUpdate={updateRow('production')} onDelete={deleteRow('production')} onExport={() => exportSheet('Production_Register', production, COLUMNS.production)} suppressFlags highlightRow={needsCustomerHighlight} />
          )}
          {loaded && activeTab === 'customerDispatch' && (
            <RegisterPanel title="Customer Dispatch Bills" subtitle="From dispatch bills / tax invoices sent to customers (Bindal, Diamond, Anmol, or otherwise) — kept separate from the Production Register. Once confirmed on the Customer Stock tab, these reduce that customer's balance there." columns={COLUMNS.customerDispatch} rows={customerDispatch}
              onUpdate={updateRow('customerDispatch')} onDelete={deleteRow('customerDispatch')} onExport={() => exportSheet('Customer_Dispatch_Bills', customerDispatch, COLUMNS.customerDispatch)} highlightRow={needsCustomerHighlight} />
          )}
          {loaded && activeTab === 'search' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Search Results</h2>
                <p className="subtitle" style={{ marginBottom: !globalSearchResults || (globalSearchResults.stockMatches.length === 0 && globalSearchResults.registerMatches.length === 0 && globalSearchResults.mirrorMatches.length === 0) ? 0 : 16 }}>
                  Matches for “{globalQuery}” across every register, Customer Stock, and every customer's real Google Sheet — plain substring match, case-insensitive. Register rows are the real row — fix or delete right here, same as on their own tab; Customer Sheet rows are read-only (they reflect the real Sheet — fix them there, on the Customer Sheets tab).
                </p>
                {(!globalSearchResults || (globalSearchResults.stockMatches.length === 0 && globalSearchResults.registerMatches.length === 0 && globalSearchResults.mirrorMatches.length === 0)) && (
                  <p className="subtitle">No matches found.</p>
                )}
              </div>
              {globalSearchResults && globalSearchResults.stockMatches.length > 0 && (
                <div className="panel">
                  <div className="section-label">Customer Stock ({globalSearchResults.stockMatches.length})</div>
                  <div className="table-wrap">
                    <table>
                      <thead><tr><th>Customer</th><th>Item</th><th>Total Produced</th><th>Total Dispatched</th><th>Balance</th></tr></thead>
                      <tbody>
                        {globalSearchResults.stockMatches.map(g => (
                          <tr key={g.id}>
                            <td>{g.customer}</td><td>{g.description}</td>
                            <td>{g.totalProduction}</td><td>{g.totalDispatch}</td>
                            <td style={{ color: g.closingBalance > 0 ? 'var(--ok)' : 'var(--ledger-red)' }}>{g.closingBalance}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {globalSearchResults && globalSearchResults.mirrorMatches.length > 0 && (
                <div className="panel">
                  <div className="section-label">Customer Sheets — real data ({globalSearchResults.mirrorMatchesTotal})</div>
                  {globalSearchResults.mirrorMatchesTruncated && (
                    <p className="doc-hint" style={{ marginBottom: 8 }}>Showing the first {MIRROR_SEARCH_RESULT_CAP} of {globalSearchResults.mirrorMatchesTotal} matches — narrow your search to see the rest.</p>
                  )}
                  <div className="table-wrap">
                    <table>
                      <thead><tr><th>Customer</th><th>Sheet Tab</th><th>Block</th><th>Date</th><th>Opening</th><th>Production</th><th>Dispatch</th><th>Closing</th></tr></thead>
                      <tbody>
                        {globalSearchResults.mirrorMatches.map(r => (
                          <tr key={r.id}>
                            <td>{r.customer}</td><td>{r.sheetTab}</td><td>{r.block}</td><td>{r.date}</td>
                            <td>{r.opening}</td><td>{r.production}</td><td>{r.dispatch}</td><td>{r.closing}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {globalSearchResults && globalSearchResults.registerMatches.map(reg => (
                <div className="panel" key={reg.key}>
                  <div className="section-label">{reg.label} ({reg.rows.length})</div>
                  <EditableTable columns={reg.columns} rows={reg.rows} onUpdate={updateRow(reg.registerKey || reg.key)} onDelete={deleteRow(reg.registerKey || reg.key)} emptyLabel="No matches." slNoZeroMeansFour={(reg.registerKey || reg.key) === 'consumption'} />
                </div>
              ))}
            </div>
          )}
          {loaded && activeTab === 'daburSpecs' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Cutting-Spec Sheet (external)</h2>
                <p className="subtitle" style={{ marginBottom: 4 }}>Paste the Google Sheet URL where confirmed "Dabur PM Spec (cutting sheet)" extractions (box/partition/plate dimensions, paper combinations, and the derived inch/sheet-size formulas) get pushed automatically the moment you confirm. Rows are only ever appended to that sheet's first tab, never overwritten, and a row whose Item Code already exists there is skipped rather than duplicated.</p>
                <p className="subtitle" style={{ marginBottom: 10 }}>Setup, once: share that Google Sheet with the service account email below as an Editor, then paste its link below. Skipping the share step is the #1 cause of a push failing with "the caller does not have permission."</p>
                <div className="field-row" style={{ marginBottom: 4 }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>Share that Sheet with:</span>
                  {serviceAccountEmail
                    ? <code style={{ background: 'var(--accent-soft)', padding: '4px 8px', borderRadius: 4, fontSize: 12.5 }}>{serviceAccountEmail}</code>
                    : <span className="doc-hint">(couldn't read it — check GOOGLE_SERVICE_ACCOUNT_JSON on the server)</span>}
                  {serviceAccountEmail && (
                    <button className="btn btn-ghost" onClick={() => navigator.clipboard?.writeText(serviceAccountEmail)}><FileSpreadsheet size={14} /> Copy</button>
                  )}
                </div>
                <div className="field-row">
                  <input className="cell-input" style={{ flex: 1, minWidth: 260 }} placeholder="Paste the Google Sheet URL (or its ID)…"
                    value={daburSpecSheetUrlInput} onChange={e => setDaburSpecSheetUrlInput(e.target.value)} />
                  <button className="btn btn-primary" onClick={saveDaburSpecSheetUrl}>Save</button>
                </div>
                {daburSpecSheetSaveMsg && <div className="doc-hint" style={{ marginTop: 6 }}>{daburSpecSheetSaveMsg}</div>}
                {daburSpecPushMsg && <div className="doc-hint" style={{ marginTop: 6 }}>{daburSpecPushMsg}</div>}
                {!daburSpecSheetId && <div className="doc-hint" style={{ marginTop: 6 }}>Not linked yet — extractions still save locally below, but won't push anywhere until a sheet is linked here.</div>}
              </div>
              <RegisterPanel title="Dabur — Spec Master (cutting specs)" subtitle="Every confirmed row from the 'Dabur PM Spec (cutting sheet)' upload — box/partition/plate dimensions, paper combinations, and the derived inch/sheet-size fields. Also pushed to the linked sheet above." columns={COLUMNS.daburSpecCutting} rows={daburSpecs}
                onUpdate={updateRow('daburSpecs')} onDelete={deleteRow('daburSpecs')} onExport={() => exportSheet('Dabur_Spec_Master', daburSpecs, COLUMNS.daburSpecCutting)} />
            </div>
          )}
          {loaded && activeTab === 'daburPO' && (
            <div className="panel">
              <div className="panel-header">
                <div><h2>Dabur — Pending PO</h2><p className="subtitle">Pending quantity is ordered qty minus dispatches matched by PO number, with a ±10% tolerance — a PO is marked Fulfilled once dispatches reach 90% of the ordered quantity. If one PO covers several different materials, double-check against the Dabur Dispatch Log tab.</p></div>
                <button className="btn btn-ghost" onClick={() => exportSheet('Dabur_Pending_PO', daburPOWithPending.map(r => ({ ...r, status: r.fulfilled ? 'Fulfilled' : 'Pending' })), [...COLUMNS.daburPO, { key: 'dispatched_qty', label: 'Dispatched Qty' }, { key: 'pending_qty', label: 'Pending Qty' }, { key: 'status', label: 'Status' }])}><Download size={15} /> Export</button>
              </div>
              {!daburPOWithPending.length && <div className="empty-state">Upload a Dabur PO to start tracking pending quantities.</div>}
              {!!daburPOWithPending.length && (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>{COLUMNS.daburPO.map(c => <th key={c.key}>{c.label}</th>)}<th>Dispatched</th><th>Pending</th><th className="col-action"></th></tr>
                    </thead>
                    <tbody>
                      {daburPOWithPending.map(row => (
                        <tr key={row.id}>
                          {COLUMNS.daburPO.map(c => (
                            <td key={c.key}><input className="cell-input" value={row[c.key] ?? ''} onChange={e => updateRow('daburPO')(row.id, c.key, e.target.value)} /></td>
                          ))}
                          <td style={{ padding: '6px 10px' }}>{row.dispatched_qty}</td>
                          <td style={{ padding: '6px 10px' }}>
                            <Pill tone={row.fulfilled ? 'ok' : 'warn'}>{row.fulfilled ? 'Fulfilled' : row.pending_qty}</Pill>
                          </td>
                          <td className="col-action"><button className="icon-btn danger" onClick={() => deleteRow('daburPO')(row.id)}><Trash2 size={15} /></button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
          {loaded && activeTab === 'daburDispatch' && (
            <RegisterPanel title="Dabur — Dispatch Log" subtitle="From dispatch bills against Dabur POs. The PO Ref No column drives the pending-quantity calculation on the Pending PO tab." columns={COLUMNS.daburDispatch} rows={daburDispatch}
              onUpdate={updateRow('daburDispatch')} onDelete={deleteRow('daburDispatch')} onExport={() => exportSheet('Dabur_Dispatch', daburDispatch, COLUMNS.daburDispatch)} />
          )}
          {loaded && activeTab === 'customerStock' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Customer Stock</h2>
                <p className="subtitle">Review new Production and Dispatch entries here, and confirm which customer each one belongs to (guessed automatically from the Customer Mapping tab, or anything bracketed next to the item name — check it's right). Clicking "Push to Sheet" confirms the customer and sends the entry straight to their real Google Sheet in one step; anything already there is left alone, never duplicated. The Customer Sheets tab is only for adding or updating a customer's Sheet link.</p>
              </div>
              {Object.entries(pushStatus).filter(([, s]) => s && s.state && s.state !== 'idle').length > 0 && (
                <div className="panel">
                  <h2 style={{ marginBottom: 6 }}>Push Status</h2>
                  {Object.entries(pushStatus).filter(([, s]) => s && s.state && s.state !== 'idle').map(([customer, s]) => (
                    <div key={customer} style={{ marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong>{customer}:</strong>
                        {s.state === 'pushing' && <span className="doc-hint"><Loader2 size={12} className="spin" style={{ verticalAlign: 'middle', marginRight: 4 }} />pushing…</span>}
                        {s.state === 'done' && <span className="doc-hint" style={{ color: 'var(--ok)' }}>✓ {s.message}</span>}
                        {s.state === 'error' && <span style={{ color: 'var(--ledger-red)', fontSize: 12.5 }}>{s.message}</span>}
                      </div>
                      {/* Never silent: an item with no Sheet Tab mapped yet is confirmed but deliberately
                          left out of what gets sent (see buildCustomerSheetPayloadFromRows) — this is the
                          only place that ever said so. Shown for every state (pushing/done/error), since
                          it's known before the request even goes out and stays true either way. */}
                      {s.unmatched && s.unmatched.length > 0 && (
                        <div style={{ color: 'var(--ledger-red)', fontSize: 12.5, marginTop: 2 }}>
                          ⚠ Not sent — no Sheet Tab mapped yet for: {s.unmatched.join(', ')}. Map {s.unmatched.length === 1 ? 'it' : 'them'} in the Known Product Catalog, then push again.
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {(pendingProductionRows.length > 0 || pendingDispatchRows.length > 0) && (
                <SectionDivider icon={ListChecks} label="Needs your input" hint="New entries whose customer isn't confirmed yet — nothing here counts toward any balance until you confirm it." />
              )}
              {pendingProductionRows.length > 0 && (
                <div className="panel" style={{ borderColor: 'var(--accent)' }}>
                  <div className="panel-header">
                    <div><h2>Pending Production Review ({pendingProductionRows.length})</h2><p className="subtitle">New Production Register entries not yet pushed to any customer's Sheet. Check or fix the suggested customer, then push — nothing here counts toward balances or reaches the real Sheet until you do.</p></div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button className="btn btn-danger" onClick={() => { if (window.confirm(`Discard all ${pendingProductionRows.length} pending row(s)? This deletes them from the Production Register entirely — not just from this pending list.`)) deleteRows('production')(pendingProductionRows.map(r => r.id)); }}><Trash2 size={15} /> Discard all pending</button>
                      <button className="btn btn-primary" disabled={pendingProductionRows.some(r => pushStatus[r.confirmedCustomer || matchCustomer(r)]?.state === 'pushing')} title={pendingProductionRows.some(r => pushStatus[r.confirmedCustomer || matchCustomer(r)]?.state === 'pushing') ? 'A push is already in progress for one of these rows\' customers — wait for it to finish' : undefined} onClick={() => pushPendingRows('production', pendingProductionRows)}><FileSpreadsheet size={15} /> Push to Sheet</button>
                    </div>
                  </div>
                  {buildPendingGroups(pendingProductionRows).map(group => (
                    <PendingGroupBar key={group.key} group={group} guess={matchCustomer(group.rows[0])}
                      isKnownGuess={isKnownCustomerGuess(group.rows[0])} knownCustomers={allCustomerTabNames}
                      onBulkChange={updatePendingCustomerBulk('production')}
                      onConfirmGroup={() => pushPendingRows('production', group.rows)} />
                  ))}
                  {(() => {
                    const renderRow = (row) => {
                      const effectiveCustomer = row.confirmedCustomer || (isKnownCustomerGuess(row) ? matchCustomer(row) : '');
                      const catalogEntry = getCatalogEntryForItem(effectiveCustomer, row.description);
                      const reviewReady = isReviewReadyForCustomer(effectiveCustomer);
                      const needsTabBlock = effectiveCustomer && reviewReady && (!catalogEntry || !isCatalogEntryBlockReal(effectiveCustomer, catalogEntry, row.description));
                      const draft = pendingTabBlockForms[row.id];
                      const tabBlockUnresolved = needsTabBlock && (!((draft && draft.sheetGroup) || '').trim() || !((draft && draft.block) || '').trim());
                      // Once a row is already correctly catalog-matched, the picker switches to the
                      // SEPARATE manualTabBlockOverrides bucket (see its declaration) instead of `draft`
                      // above, so a leftover unresolved-state draft can never bleed into an edit made
                      // after resolving — pre-filled with the catalog's own value until actually edited.
                      const effectiveDraft = needsTabBlock ? draft : (manualTabBlockOverrides[row.id] || (catalogEntry ? { sheetGroup: catalogEntry.sheetGroup || catalogEntry.item, block: catalogEntry.block || catalogEntry.item } : undefined));
                      return (
                      <tr key={row.id} className={tabBlockUnresolved ? 'needs-tabblock-row' : ''}>
                        <td style={{ padding: '6px 10px' }}>{row.date}</td>
                        <td style={{ padding: '6px 10px' }}>{row.description}</td>
                        <td style={{ padding: '6px 10px' }}>{row.pieces || ''}</td>
                        <td>
                          <CustomerSuggestCell value={row.confirmedCustomer} guess={matchCustomer(row)}
                            isKnownGuess={isKnownCustomerGuess(row)} knownCustomers={allCustomerTabNames}
                            onChange={v => updatePendingCustomer('production')(row.id, v)} />
                        </td>
                        {effectiveCustomer && !reviewReady ? (
                          <>
                            <td className="doc-hint" style={{ fontStyle: 'italic', opacity: 0.7 }} title="Checking this customer's real Sheet before showing a final answer — this is NOT a confirmed match yet.">{catalogEntry ? (catalogEntry.sheetGroup || catalogEntry.item) : ''} (checking…)</td>
                            <td className="doc-hint" style={{ fontStyle: 'italic', opacity: 0.7 }}>{catalogEntry ? (catalogEntry.block || catalogEntry.item) : ''}</td>
                          </>
                        ) : (
                          <TabBlockPickerCells rowId={row.id} description={row.description}
                            sheetGroupOptions={Array.from(new Set([
                              ...productCatalog.filter(c => c.customer.toLowerCase() === effectiveCustomer.toLowerCase()).map(c => c.sheetGroup),
                              ...getRealTabNamesForCustomer(effectiveCustomer),
                            ])).filter(Boolean)}
                            blockOptions={Array.from(new Set([
                              ...getRealBlocksForTab(effectiveCustomer, (effectiveDraft && effectiveDraft.sheetGroup) || ''),
                              ...getCatalogBlocksForTab(effectiveCustomer, (effectiveDraft && effectiveDraft.sheetGroup) || ''),
                            ])).filter(Boolean)}
                            draft={effectiveDraft} onChange={needsTabBlock ? (field, value) => updatePendingTabBlockForm(row.id, field, value) : (field, value) => updateManualTabBlockOverride(row.id, field, value, effectiveDraft)} />
                        )}
                        <td className="col-action">
                          <button className="icon-btn" style={{ color: 'var(--ok)' }} title={effectiveCustomer && !reviewReady ? 'Still checking this customer\'s real Sheet — try again in a moment' : pushStatus[effectiveCustomer]?.state === 'pushing' ? 'A push for this customer is already in progress' : 'Confirm & push this row'} disabled={(effectiveCustomer && !reviewReady) || pushStatus[effectiveCustomer]?.state === 'pushing'} onClick={() => pushPendingRows('production', [row])}><CheckCircle2 size={16} /></button>
                          <button className="icon-btn danger" title="Delete this row entirely" onClick={() => { if (window.confirm('Delete this row from the Production Register entirely?')) deleteRow('production')(row.id); }}><Trash2 size={15} /></button>
                        </td>
                      </tr>
                      );
                    };
                    return (
                      <div className="table-wrap">
                        <table>
                          <thead><tr><th>Date</th><th>Description</th><th>Pieces</th><th>Suggested Customer</th><th>Sheet tab</th><th>Block</th><th className="col-action"></th></tr></thead>
                          <tbody>{pendingProductionRows.map(renderRow)}</tbody>
                        </table>
                      </div>
                    );
                  })()}
                </div>
              )}
              {pendingDispatchRows.length > 0 && (
                <div className="panel" style={{ borderColor: 'var(--ledger-red)' }}>
                  <div className="panel-header">
                    <div><h2>Pending Dispatch Bill Review ({pendingDispatchRows.length})</h2><p className="subtitle">New Customer Dispatch Bill entries not yet pushed to any customer's Sheet. Check or fix the suggested customer, then push — nothing here counts toward balances or reaches the real Sheet until you do.</p></div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button className="btn btn-danger" onClick={() => { if (window.confirm(`Discard all ${pendingDispatchRows.length} pending row(s)? This deletes them from the Customer Dispatch Bills register entirely — not just from this pending list.`)) deleteRows('customerDispatch')(pendingDispatchRows.map(r => r.id)); }}><Trash2 size={15} /> Discard all pending</button>
                      <button className="btn btn-primary" disabled={pendingDispatchRows.some(r => pushStatus[r.confirmedCustomer || matchCustomer(r)]?.state === 'pushing')} title={pendingDispatchRows.some(r => pushStatus[r.confirmedCustomer || matchCustomer(r)]?.state === 'pushing') ? 'A push is already in progress for one of these rows\' customers — wait for it to finish' : undefined} onClick={() => pushPendingRows('customerDispatch', pendingDispatchRows)}><FileSpreadsheet size={15} /> Push to Sheet</button>
                    </div>
                  </div>
                  {buildPendingGroups(pendingDispatchRows).map(group => (
                    <PendingGroupBar key={group.key} group={group} guess={matchCustomer(group.rows[0])}
                      isKnownGuess={isKnownCustomerGuess(group.rows[0])} knownCustomers={allCustomerTabNames}
                      onBulkChange={updatePendingCustomerBulk('customerDispatch')}
                      onConfirmGroup={() => pushPendingRows('customerDispatch', group.rows)} />
                  ))}
                  {(() => {
                    const renderRow = (row) => {
                      const effectiveCustomer = row.confirmedCustomer || (isKnownCustomerGuess(row) ? matchCustomer(row) : '');
                      const catalogEntry = getCatalogEntryForItem(effectiveCustomer, row.description);
                      const reviewReady = isReviewReadyForCustomer(effectiveCustomer);
                      const needsTabBlock = effectiveCustomer && reviewReady && (!catalogEntry || !isCatalogEntryBlockReal(effectiveCustomer, catalogEntry, row.description));
                      const draft = pendingTabBlockForms[row.id];
                      const tabBlockUnresolved = needsTabBlock && (!((draft && draft.sheetGroup) || '').trim() || !((draft && draft.block) || '').trim());
                      // Once a row is already correctly catalog-matched, the picker switches to the
                      // SEPARATE manualTabBlockOverrides bucket (see its declaration) instead of `draft`
                      // above, so a leftover unresolved-state draft can never bleed into an edit made
                      // after resolving — pre-filled with the catalog's own value until actually edited.
                      const effectiveDraft = needsTabBlock ? draft : (manualTabBlockOverrides[row.id] || (catalogEntry ? { sheetGroup: catalogEntry.sheetGroup || catalogEntry.item, block: catalogEntry.block || catalogEntry.item } : undefined));
                      return (
                      <tr key={row.id} className={tabBlockUnresolved ? 'needs-tabblock-row' : ''}>
                        <td style={{ padding: '6px 10px' }}>{row.date}</td>
                        <td style={{ padding: '6px 10px' }}>{row.invoice_no}</td>
                        <td style={{ padding: '6px 10px' }}>{row.description}</td>
                        <td style={{ padding: '6px 10px' }}>{row.quantity || ''}</td>
                        <td>
                          <CustomerSuggestCell value={row.confirmedCustomer} guess={matchCustomer(row)}
                            isKnownGuess={isKnownCustomerGuess(row)} knownCustomers={allCustomerTabNames}
                            onChange={v => updatePendingCustomer('customerDispatch')(row.id, v)} />
                        </td>
                        {effectiveCustomer && !reviewReady ? (
                          <>
                            <td className="doc-hint" style={{ fontStyle: 'italic', opacity: 0.7 }} title="Checking this customer's real Sheet before showing a final answer — this is NOT a confirmed match yet.">{catalogEntry ? (catalogEntry.sheetGroup || catalogEntry.item) : ''} (checking…)</td>
                            <td className="doc-hint" style={{ fontStyle: 'italic', opacity: 0.7 }}>{catalogEntry ? (catalogEntry.block || catalogEntry.item) : ''}</td>
                          </>
                        ) : (
                          <TabBlockPickerCells rowId={row.id} description={row.description}
                            sheetGroupOptions={Array.from(new Set([
                              ...productCatalog.filter(c => c.customer.toLowerCase() === effectiveCustomer.toLowerCase()).map(c => c.sheetGroup),
                              ...getRealTabNamesForCustomer(effectiveCustomer),
                            ])).filter(Boolean)}
                            blockOptions={Array.from(new Set([
                              ...getRealBlocksForTab(effectiveCustomer, (effectiveDraft && effectiveDraft.sheetGroup) || ''),
                              ...getCatalogBlocksForTab(effectiveCustomer, (effectiveDraft && effectiveDraft.sheetGroup) || ''),
                            ])).filter(Boolean)}
                            draft={effectiveDraft} onChange={needsTabBlock ? (field, value) => updatePendingTabBlockForm(row.id, field, value) : (field, value) => updateManualTabBlockOverride(row.id, field, value, effectiveDraft)} />
                        )}
                        <td className="col-action">
                          <button className="icon-btn" style={{ color: 'var(--ok)' }} title={effectiveCustomer && !reviewReady ? 'Still checking this customer\'s real Sheet — try again in a moment' : pushStatus[effectiveCustomer]?.state === 'pushing' ? 'A push for this customer is already in progress' : 'Confirm & push this row'} disabled={(effectiveCustomer && !reviewReady) || pushStatus[effectiveCustomer]?.state === 'pushing'} onClick={() => pushPendingRows('customerDispatch', [row])}><CheckCircle2 size={16} /></button>
                          <button className="icon-btn danger" title="Delete this row entirely" onClick={() => { if (window.confirm('Delete this row from the Customer Dispatch Bills register entirely?')) deleteRow('customerDispatch')(row.id); }}><Trash2 size={15} /></button>
                        </td>
                      </tr>
                      );
                    };
                    return (
                      <div className="table-wrap">
                        <table>
                          <thead><tr><th>Date</th><th>Invoice No</th><th>Description</th><th>Quantity</th><th>Suggested Customer</th><th>Sheet tab</th><th>Block</th><th className="col-action"></th></tr></thead>
                          <tbody>{pendingDispatchRows.map(renderRow)}</tbody>
                        </table>
                      </div>
                    );
                  })()}
                </div>
              )}
              {(() => {
                // Restores the per-item ledger table this page originally had for Unassigned entries
                // (it got collapsed to a one-line description list when the real per-customer ledgers
                // moved to the Customer Sheets tab — but Unassigned isn't a real customer with a Sheet,
                // so it never got a home over there, and lost its table in the move). Each item shown
                // here is a confirmed Production/Dispatch row that still doesn't match any Customer
                // Mapping rule, with its full production+dispatch ledger so you can see exactly what's
                // sitting unrouted before writing the keyword rule that will pick it up.
                const unassignedGroups = customerStockGroups.filter(g => g.customer === 'Unassigned');
                if (!unassignedGroups.length) return null;
                return (
                  <>
                  <SectionDivider icon={AlertCircle} label="Unassigned" hint="Confirmed, but no customer at all — nobody's claimed these yet." />
                  <div className="panel" style={{ borderColor: 'var(--ledger-red)' }}>
                    <div className="panel-header">
                      <div>
                        <h2>Unassigned ({unassignedGroups.length})</h2>
                        <p className="subtitle">Confirmed rows that didn't match any rule in Customer Mapping, so they're not attributed to any customer yet. Add a keyword rule for them in Customer Mapping, then they'll route to the right customer automatically.</p>
                      </div>
                    </div>
                    {unassignedGroups.map(g => (
                      <div key={g.id} style={{ marginBottom: 18 }}>
                        <div className="section-label">{g.description} — closing balance: <Pill tone={g.closingBalance >= 0 ? 'ok' : 'warn'}>{g.closingBalance}</Pill></div>
                        <div className="table-wrap">
                          <table>
                            <thead><tr><th>Date</th><th>Opening</th><th>Production</th><th>Dispatch</th><th>Closing</th><th className="col-action"></th></tr></thead>
                            <tbody>
                              {g.ledger.map((e, i) => (
                                <tr key={i}>
                                  <td style={{ padding: '6px 10px' }}>{e.date}</td>
                                  <td style={{ padding: '6px 10px' }}>{e.opening}</td>
                                  <td style={{ padding: '6px 10px' }}>{e.pieces || ''}</td>
                                  <td style={{ padding: '6px 10px' }}>{e.dispatch || ''}</td>
                                  <td style={{ padding: '6px 10px' }}>{e.closing}</td>
                                  <td className="col-action">
                                    <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                                      {(e.productionIds || []).map(id => (
                                        <button key={`p-${id}`} className="icon-btn danger" title="Delete this date's Production Register row" onClick={() => deleteRow('production')(id)}><Trash2 size={14} /></button>
                                      ))}
                                      {(e.dispatchIds || []).map(id => (
                                        <button key={`d-${id}`} className="icon-btn danger" title="Delete this date's Customer Dispatch Bill row" onClick={() => deleteRow('customerDispatch')(id)}><Trash2 size={14} /></button>
                                      ))}
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {(() => {
                          const form = assignForms[g.id] || {};
                          const chosenCustomer = (form.customer || '').trim();
                          const customerSheetGroups = Array.from(new Set([
                            ...productCatalog.filter(c => c.customer.toLowerCase() === chosenCustomer.toLowerCase()).map(c => c.sheetGroup),
                            ...getRealTabNamesForCustomer(chosenCustomer),
                          ])).filter(Boolean);
                          const chosenSheetGroup = (form.sheetGroup || '').trim();
                          // Both what physically already exists in the real Sheet tab, AND whatever
                          // block name other Product Catalog entries under this same tab already use
                          // (which may not be pushed to the real Sheet yet — see getCatalogBlocksForTab).
                          const existingBlocks = Array.from(new Set([
                            ...getRealBlocksForTab(chosenCustomer, chosenSheetGroup),
                            ...getCatalogBlocksForTab(chosenCustomer, chosenSheetGroup),
                          ])).filter(Boolean);
                          const canAssign = chosenCustomer && chosenSheetGroup && (form.item || g.description || '').trim();
                          return (
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                              <input
                                list={`assign-customer-${g.id}`}
                                placeholder="Customer"
                                value={form.customer || ''}
                                onChange={e => updateAssignForm(g.id, 'customer', e.target.value)}
                                style={{ width: 150 }}
                              />
                              <datalist id={`assign-customer-${g.id}`}>
                                {allCustomerTabNames.map(c => <option key={c} value={c} />)}
                              </datalist>
                              <input
                                list={`assign-sheetgroup-${g.id}`}
                                placeholder="Sheet tab"
                                value={form.sheetGroup || ''}
                                onChange={e => updateAssignForm(g.id, 'sheetGroup', e.target.value)}
                                style={{ width: 150 }}
                              />
                              <datalist id={`assign-sheetgroup-${g.id}`}>
                                {customerSheetGroups.map(s => <option key={s} value={s} />)}
                              </datalist>
                              <input
                                list={`assign-item-${g.id}`}
                                placeholder="Block (blank = new block)"
                                value={form.item || ''}
                                onChange={e => updateAssignForm(g.id, 'item', e.target.value)}
                                style={{ width: 180 }}
                              />
                              <datalist id={`assign-item-${g.id}`}>
                                {existingBlocks.map(i => <option key={i} value={i} />)}
                                <option value={g.description}>{`+ New block: "${g.description}"`}</option>
                              </datalist>
                              <button className="btn btn-primary" disabled={!canAssign} onClick={() => assignUnassignedGroup(g.id, g.description)}>
                                <Check size={15} /> Assign
                              </button>
                            </div>
                          );
                        })()}
                      </div>
                    ))}
                  </div>
                  </>
                );
              })()}
            </div>
          )}
          {loaded && activeTab === 'customerMapping' && (
            <div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Merge Duplicate Customer</h2><p className="subtitle">If a name here turns out to be a duplicate or misspelling of another customer (e.g. "Bindal technopolymer pvt. ltd." vs "BINDAL STOCK 1.08.26"), merge everything under it into the real one — moves all confirmed Production/Dispatch rows, Product Catalog entries, Mapping rules, and the Sheet ID over, then remembers the old name as an alias so it routes correctly going forward. Nothing in the underlying registers is ever deleted, only who each row is attributed to.</p></div>
                </div>
                <div className="field-row">
                  <select className="cell-input" style={{ width: 220 }} value={mergeFromCustomer} onChange={e => setMergeFromCustomer(e.target.value)}>
                    <option value="">Merge this customer…</option>
                    {allCustomerTabNames.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <span className="doc-hint">into</span>
                  <select className="cell-input" style={{ width: 220 }} value={mergeToCustomer} onChange={e => setMergeToCustomer(e.target.value)}>
                    <option value="">this real customer…</option>
                    {allCustomerTabNames.filter(c => c !== mergeFromCustomer).map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <button
                    className="btn btn-primary"
                    disabled={!mergeFromCustomer || !mergeToCustomer}
                    onClick={() => { mergeCustomerInto(mergeFromCustomer, mergeToCustomer); setMergeFromCustomer(''); setMergeToCustomer(''); }}
                  >
                    <RefreshCw size={15} /> Merge
                  </button>
                </div>
              </div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Customer Mapping</h2><p className="subtitle">Which keyword in a production-ledger item name routes to which customer. Checked top to bottom — the first match wins, so more specific keywords should sit above general ones. A bracketed customer name found right next to an item always overrides this list.</p></div>
                  <button className="btn btn-primary" onClick={addMappingRow}><Plus size={15} /> Add rule</button>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Keyword (matches anywhere in item name, case-insensitive)</th><th>Customer</th><th className="col-action"></th></tr></thead>
                    <tbody>
                      {customerMapping.map(rule => (
                        <tr key={rule.id}>
                          <td><input className="cell-input" value={rule.keyword} onChange={e => updateMappingRow(rule.id, 'keyword', e.target.value)} /></td>
                          <td><input className="cell-input" value={rule.customer} onChange={e => updateMappingRow(rule.id, 'customer', e.target.value)} /></td>
                          <td className="col-action"><button className="icon-btn danger" onClick={() => deleteMappingRow(rule.id)}><Trash2 size={15} /></button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Known Product Catalog</h2>
                <p className="subtitle" style={{ marginBottom: 14 }}>Exact item names used to correct handwriting misreads during extraction (e.g. "g" vs "9", "&" vs "8"). "Sheet Tab" is which tab this item lands under in that customer's own Google Sheet (Customer Sheets tab) — several variants of one base item (e.g. "IT 500 Lid" and "IT 500 Container") should share the same Sheet Tab name, exactly like your original files. Built from whatever you've imported via the Customer Sheets tab — edit or delete anything that's wrong.</p>
                {customerNames.length === 0 && !productCatalog.length && <div className="empty-state">No catalog items yet.</div>}
                {Array.from(new Set(productCatalog.map(c => c.customer))).map(customer => (
                  <div key={customer} style={{ marginBottom: 16 }}>
                    <div className="section-label">{customer} ({productCatalog.filter(c => c.customer === customer).length} items)</div>
                    <div className="table-wrap">
                      <table>
                        <thead><tr><th>Item name</th><th>Sheet Tab (item group)</th><th>Block (blank = same as item name)</th><th className="col-action"></th></tr></thead>
                        <tbody>
                          {productCatalog.filter(c => c.customer === customer).map(c => (
                            <tr key={c.id}>
                              <td><input className="cell-input" value={c.item} onChange={e => updateCatalogItem(c.id, 'item', e.target.value)} /></td>
                              <td><input className="cell-input" value={c.sheetGroup || ''} placeholder={c.item} onChange={e => updateCatalogItem(c.id, 'sheetGroup', e.target.value)} /></td>
                              <td><input className="cell-input" value={c.block || ''} placeholder={c.item} onChange={e => updateCatalogItem(c.id, 'block', e.target.value)} /></td>
                              <td className="col-action"><button className="icon-btn danger" onClick={() => deleteCatalogItem(c.id)}><Trash2 size={15} /></button></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {loaded && activeTab === 'aliases' && (
            <div>
              <div className="panel">
                <div className="panel-header">
                  <div>
                    <h2>Word Abbreviations</h2>
                    <p className="subtitle">Shorthand this factory writes on real pages — "J" for "Jumbo", "CONT" for "Container", and so on. Teach the app once here and it applies everywhere from then on: extraction writes the item name out in full going forward, and matching (so an item routes to the right Sheet tab / customer stock group) treats the short and long forms as the same thing, even for entries already extracted before you added the rule. No code changes needed for a new abbreviation — just add it below.</p>
                  </div>
                  <button className="btn btn-primary" onClick={addAbbreviationRow}><Plus size={15} /> Add abbreviation</button>
                </div>
                {!abbreviations.length && <div className="empty-state">None taught yet — add one above, e.g. short "J", full "Jumbo".</div>}
                {!!abbreviations.length && (
                  <div className="table-wrap">
                    <table>
                      <thead><tr><th>Short form (as written)</th><th>Full word</th><th className="col-action"></th></tr></thead>
                      <tbody>
                        {abbreviations.map(a => (
                          <tr key={a.id}>
                            <td><input className="cell-input" placeholder="J" value={a.short} onChange={e => updateAbbreviationRow(a.id, 'short', e.target.value)} /></td>
                            <td><input className="cell-input" placeholder="Jumbo" value={a.long} onChange={e => updateAbbreviationRow(a.id, 'long', e.target.value)} /></td>
                            <td className="col-action"><button className="icon-btn danger" onClick={() => deleteAbbreviationRow(a.id)}><Trash2 size={15} /></button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Aliases</h2>
                <p className="subtitle" style={{ marginBottom: 14 }}>An alias is an alternate spelling/wording for an item that should route to the same customer and the same Sheet tab as the "real" name — e.g. a dispatch bill written as "HANDLE LOCK" that should really land under Diamond's "Tijori Handle" block. Adding one here does two things together, kept in sync: it adds a Product Catalog entry (so it lands in the right Sheet tab) and an exact-match Customer Mapping keyword rule (so it routes to the right customer). Editing or deleting an alias updates both. This is the same data shown under Customer Mapping → Known Product Catalog — just a dedicated, add-capable view of it.</p>
                <div className="field-row">
                  <input className="text-input" list="alias-customers" placeholder="Customer" style={{ width: 160 }} value={newAliasForm.customer} onChange={e => updateNewAliasForm('customer', e.target.value)} />
                  <datalist id="alias-customers">{allCustomerTabNames.map(c => <option value={c} key={c} />)}</datalist>
                  <input className="text-input" placeholder="Alias / item name (as it's actually written)" style={{ minWidth: 240, flex: 1 }} value={newAliasForm.item} onChange={e => updateNewAliasForm('item', e.target.value)} />
                  <input
                    className="text-input"
                    list={`alias-sheetgroups-${(newAliasForm.customer || '').trim().toLowerCase()}`}
                    placeholder="Sheet tab it should land under"
                    style={{ width: 200 }}
                    value={newAliasForm.sheetGroup}
                    onChange={e => updateNewAliasForm('sheetGroup', e.target.value)}
                  />
                  <datalist id={`alias-sheetgroups-${(newAliasForm.customer || '').trim().toLowerCase()}`}>
                    {Array.from(new Set(productCatalog.filter(c => c.customer.toLowerCase() === (newAliasForm.customer || '').trim().toLowerCase()).map(c => c.sheetGroup))).filter(Boolean).map(s => <option value={s} key={s} />)}
                  </datalist>
                  <input
                    className="text-input"
                    list={`alias-blocks-${(newAliasForm.customer || '').trim().toLowerCase()}`}
                    placeholder="Block it should land under (blank = same as item name)"
                    style={{ width: 220 }}
                    value={newAliasForm.block}
                    onChange={e => updateNewAliasForm('block', e.target.value)}
                  />
                  <datalist id={`alias-blocks-${(newAliasForm.customer || '').trim().toLowerCase()}`}>
                    {Array.from(new Set(productCatalog.filter(c => c.customer.toLowerCase() === (newAliasForm.customer || '').trim().toLowerCase()).map(c => c.block || c.item))).filter(Boolean).map(b => <option value={b} key={b} />)}
                  </datalist>
                  <button className="btn btn-primary" disabled={!newAliasForm.customer.trim() || !newAliasForm.item.trim() || !newAliasForm.sheetGroup.trim()} onClick={addAliasFromForm}>
                    <Plus size={15} /> Add alias
                  </button>
                </div>
              </div>
              <div className="panel">
                {customerNames.length === 0 && !productCatalog.length && <div className="empty-state">No aliases yet — add one above.</div>}
                {Array.from(new Set(productCatalog.map(c => c.customer))).map(customer => (
                  <div key={customer} style={{ marginBottom: 16 }}>
                    <div className="section-label">{customer} ({productCatalog.filter(c => c.customer === customer).length})</div>
                    <div className="table-wrap">
                      <table>
                        <thead><tr><th>Alias / item name</th><th>Sheet tab</th><th>Block (blank = same as item name)</th><th className="col-action"></th></tr></thead>
                        <tbody>
                          {productCatalog.filter(c => c.customer === customer).map(c => (
                            <tr key={c.id}>
                              <td><input className="cell-input" value={c.item} onChange={e => updateCatalogItem(c.id, 'item', e.target.value)} /></td>
                              <td><input className="cell-input" value={c.sheetGroup || ''} placeholder={c.item} onChange={e => updateCatalogItem(c.id, 'sheetGroup', e.target.value)} /></td>
                              <td><input className="cell-input" value={c.block || ''} placeholder={c.item} onChange={e => updateCatalogItem(c.id, 'block', e.target.value)} /></td>
                              <td className="col-action"><button className="icon-btn danger" onClick={() => deleteCatalogItem(c.id)}><Trash2 size={15} /></button></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {loaded && activeTab === 'customerSheets' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Customer Sheets</h2>
                <p className="subtitle" style={{ marginBottom: 4 }}>Add and sync a customer's Sheet ID here — their own separate Google Sheet, not a tab on this app's main sheet — laid out the same way as your original BINDAL STOCK.xlsx / DIAMOND.xlsx / anmol stock files: one tab per base item, every variant of that item as its own side-by-side table within that tab.</p>
                <p className="subtitle" style={{ marginBottom: 4 }}>Reviewing and pushing a customer's ledger out to their Sheet now happens on the Customer Stock tab, right under their per-item preview — nothing pushes from here. Pushing only ever appends: it never touches or duplicates a row that's already in the sheet, whether it got there from a previous push or someone typed it in by hand, and new rows use the same Opening/Closing formula convention already in your sheet instead of dumping in flat numbers. The "summary" tab is never touched at all — its existing formulas already point at each item's latest row, so they keep calculating themselves.</p>
                <p className="subtitle">Setup per customer, once: create or open their Google Sheet, share it with the service account email below as an Editor, then paste that sheet's link below — you can paste the whole browser address bar URL, no need to dig out just the ID. Skipping the share step is the #1 cause of "the caller does not have permission" errors.</p>
                <div className="field-row" style={{ marginTop: 10 }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>Share every customer Sheet with:</span>
                  {serviceAccountEmail
                    ? <code style={{ background: 'var(--accent-soft)', padding: '4px 8px', borderRadius: 4, fontSize: 12.5 }}>{serviceAccountEmail}</code>
                    : <span className="doc-hint">(couldn't read it — check GOOGLE_SERVICE_ACCOUNT_JSON on the server)</span>}
                  {serviceAccountEmail && (
                    <button className="btn btn-ghost" onClick={() => navigator.clipboard?.writeText(serviceAccountEmail)}><FileSpreadsheet size={14} /> Copy</button>
                  )}
                </div>
              </div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Add a Customer Sheet</h2><p className="subtitle">Works for any customer — paste any Google Sheet ID (shared with the service account first) and it's read back to fill in the item catalog and mapping, same as before, without needing to know the customer's name ahead of time. Also tracks which Sheet IDs you've already imported.</p></div>
                </div>
                <div className="field-row">
                  <input className="text-input" style={{ minWidth: 340, flex: 1 }} placeholder="Paste the Google Sheet link or ID" value={newSheetId} onChange={e => setNewSheetId(extractSheetIdFromInput(e.target.value))} autoComplete="off" spellCheck={false} />
                  <button className="btn btn-primary" onClick={() => importSheetById(newSheetId, { mode: 'create' })} disabled={sheetImportBusy || !newSheetId.trim()}>
                    {sheetImportBusy ? <Loader2 size={15} className="spin" /> : <Link2 size={15} />} Fetch &amp; Import
                  </button>
                </div>
                {sheetImportError && <div className="error-box" style={{ marginTop: 10 }}><AlertCircle size={16} /><span>{sheetImportError}</span></div>}
                {importResultMessage && !sheetReview && <div className="doc-hint" style={{ color: 'var(--ok)', marginTop: 10 }}>✓ {importResultMessage}</div>}
                {sheetReview && (
                  <div className="review-box">
                    <p className="subtitle" style={{ marginBottom: 6 }}>
                      {sheetReview.mode === 'resync' ? `Re-syncing ${sheetReview.customerName} — this is EVERY item currently in the Sheet. Confirming replaces this customer's whole catalog with exactly this list, so anything removed or renamed there drops out too.`
                        : sheetReview.mode === 'generate' ? `Structure built in the Sheet for "${sheetReview.customerName}" — every tab, item block, and the summary tab are already written and live.`
                        : `Imported from "${sheetReview.spreadsheetTitle || sheetReview.spreadsheetId}".`}
                    </p>
                    <div className="field-row">
                      <span style={{ fontSize: 13, fontWeight: 600 }}>Customer name:</span>
                      <input className="text-input" value={sheetReview.customerName} disabled={sheetReview.mode === 'resync'} onChange={e => setSheetReview(prev => ({ ...prev, customerName: e.target.value }))} />
                    </div>
                    <p className="subtitle" style={{ marginBottom: 10 }}>
                      {sheetReview.mode === 'resync'
                        ? `${sheetReview.items.length} item${sheetReview.items.length === 1 ? '' : 's'} found in the Sheet${sheetReview.skippedExisting ? ` (${sheetReview.skippedExisting} already known)` : ''}. Uncheck anything that isn't really a product, fix any typos, adjust which Sheet Tab each lands under, then confirm the replace.`
                        : `${sheetReview.items.length} new item${sheetReview.items.length === 1 ? '' : 's'} found${sheetReview.skippedExisting ? ` (${sheetReview.skippedExisting} already known, not shown)` : ''}. Uncheck anything that isn't really a product, fix any typos, adjust which Sheet Tab each lands under, then confirm.`}
                    </p>
                    <div className="table-wrap">
                      <table>
                        <thead><tr><th style={{ width: 34 }}></th><th>Item name</th><th>Sheet Tab (item group)</th></tr></thead>
                        <tbody>
                          {sheetReview.items.map(it => (
                            <tr key={it.id}>
                              <td style={{ textAlign: 'center' }}><input type="checkbox" checked={it.include} onChange={e => updateSheetReviewItem(it.id, 'include', e.target.checked)} /></td>
                              <td><input className="cell-input" value={it.item} onChange={e => updateSheetReviewItem(it.id, 'item', e.target.value)} /></td>
                              <td><input className="cell-input" value={it.sheetGroup} onChange={e => updateSheetReviewItem(it.id, 'sheetGroup', e.target.value)} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="review-actions">
                      <button className="btn btn-primary" onClick={confirmSheetImport} disabled={!sheetReview.customerName.trim()}><CheckCircle2 size={15} /> Add new items to catalog & mapping</button>
                      <button className="btn btn-ghost" onClick={() => setSheetReview(null)}><XCircle size={15} /> Discard</button>
                    </div>
                  </div>
                )}
              </div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Generate a Brand-New Customer Sheet</h2><p className="subtitle">For a customer with no Sheet yet: create one blank Google Sheet, share it with the service account email above as an Editor, paste its link below, then list the customer's product categories and the items under each. Every tab, item block (with live Opening/Closing formulas), and a summary tab get written into that Sheet for you — same structure and formulas as every other customer here, just built from scratch instead of pushed to over time.</p></div>
                </div>
                <div className="field-row">
                  <input className="text-input" style={{ minWidth: 220 }} placeholder="Customer name" value={genCustomerName} onChange={e => setGenCustomerName(e.target.value)} autoComplete="off" spellCheck={false} />
                  <input className="text-input" style={{ minWidth: 300, flex: 1 }} placeholder="Paste the blank Google Sheet's link or ID" value={genSheetId} onChange={e => setGenSheetId(e.target.value)} autoComplete="off" spellCheck={false} />
                </div>
                <div style={{ marginTop: 10 }}>
                  {genCategories.map((cat, idx) => (
                    <div key={cat.id} style={{ display: 'flex', gap: 8, marginBottom: 8, alignItems: 'flex-start' }}>
                      <input className="text-input" style={{ minWidth: 180 }} placeholder="Category name (becomes a tab)" value={cat.name} onChange={e => updateGenCategory(cat.id, 'name', e.target.value)} autoComplete="off" spellCheck={false} />
                      <textarea className="text-input" style={{ flex: 1, minHeight: 60, resize: 'vertical', fontFamily: 'inherit' }} placeholder={'One item per line, e.g.\nIT 500 LID\nIT 500 CONTAINER'} value={cat.itemsText} onChange={e => updateGenCategory(cat.id, 'itemsText', e.target.value)} spellCheck={false} />
                      {genCategories.length > 1 && (
                        <button className="icon-btn danger" onClick={() => removeGenCategory(cat.id)} title="Remove category"><Trash2 size={15} /></button>
                      )}
                    </div>
                  ))}
                  <button className="btn btn-ghost" onClick={addGenCategory}><Plus size={15} /> Add category</button>
                </div>
                <div className="review-actions" style={{ marginTop: 10 }}>
                  <button className="btn btn-primary" onClick={buildGeneratedStructure} disabled={genBusy}>
                    {genBusy ? <Loader2 size={15} className="spin" /> : <FileSpreadsheet size={15} />} Build structure
                  </button>
                </div>
                {genError && <div className="error-box" style={{ marginTop: 10 }}><AlertCircle size={16} /><span>{genError}</span></div>}
              </div>
              {(() => {
                const unassignedGroups = customerStockGroups.filter(g => g.customer === 'Unassigned');
                if (!unassignedGroups.length) return null;
                return (
                  <div className="info-box">
                    <Info size={16} />
                    <span>{unassignedGroups.length} item{unassignedGroups.length === 1 ? '' : 's'} didn't match any customer at all, so they're not shown here: {unassignedGroups.map(g => g.description).join(', ')}. Fix this in Customer Mapping (add a keyword rule), then it'll route to the right customer automatically — nothing to push here for "Unassigned" itself.</span>
                  </div>
                );
              })()}
              {allCustomerTabNames.length === 0 && <div className="panel"><div className="empty-state">No customers yet — add one above.</div></div>}
              {allCustomerTabNames.map(customer => {
                const { itemGroups } = buildCustomerSheetPayload(customer);
                const variantCount = itemGroups.reduce((s, g) => s + (g.variants || []).length, 0);
                const outstandingRowCount = itemGroups.reduce((s, g) => s + (g.variants || []).reduce((s2, v) => s2 + (v.rows || []).length, 0), 0);
                const sheetId = getCustomerSheetId(customer);
                const registryEntry = customerSheetIds.find(c => c.customer === customer);
                return (
                  <div className="panel" key={customer}>
                    <div className="panel-header">
                      <div>
                        <h2>{customer}</h2>
                        <p className="subtitle">{itemGroups.length} item tab{itemGroups.length === 1 ? '' : 's'} · {variantCount} variant{variantCount === 1 ? '' : 's'} in the catalog
                          {registryEntry?.lastImportedAt && <> · last imported {new Date(registryEntry.lastImportedAt).toLocaleString()}</>}
                          {registryEntry?.lastPushedAt && <> · last pushed {new Date(registryEntry.lastPushedAt).toLocaleString()}</>}
                        </p>
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        {outstandingRowCount > 0 && (
                          <>
                            <button className="btn btn-ghost" onClick={() => setOutstandingPreviewOpen(prev => ({ ...prev, [customer]: !prev[customer] }))}>
                              {outstandingPreviewOpen[customer] ? 'Hide preview' : 'Preview outstanding'}
                            </button>
                            <button className="btn btn-primary" onClick={() => pushOutstandingForCustomer(customer)} disabled={!sheetId.trim() || pushStatus[customer]?.state === 'pushing'} title={pushStatus[customer]?.state === 'pushing' ? 'A push for this customer is already in progress — wait for it to finish before pushing again' : 'Push everything already confirmed for this customer that hasn\'t reached the Sheet yet — e.g. a row confirmed here but never actually sent'}>
                              <FileSpreadsheet size={15} /> Push outstanding ({outstandingRowCount})
                            </button>
                          </>
                        )}
                        <button className="btn btn-ghost" onClick={() => syncFromSheet(customer)} disabled={syncStatus[customer]?.state === 'syncing' || !sheetId.trim()} title="Read this customer's Sheet and pull in any rows added directly there by hand — never writes anything to the Sheet itself">
                          <Download size={15} /> Sync entries
                        </button>
                        <button className="btn btn-ghost" onClick={() => importSheetById(sheetId, { mode: 'resync', resyncCustomer: customer })} disabled={sheetImportBusy || !sheetId.trim()} title="Re-read this customer's Sheet fresh and replace their catalog with exactly what's in it now (removes anything renamed or deleted there) — you'll see a review + confirm before anything changes">
                          <RefreshCw size={15} /> Re-sync
                        </button>
                      </div>
                    </div>
                    {pushStatus[customer]?.state === 'pushing' && <div className="doc-hint" style={{ marginTop: 6 }}><Loader2 size={12} className="spin" style={{ verticalAlign: 'middle', marginRight: 4 }} />pushing…</div>}
                    {pushStatus[customer]?.state === 'done' && <div className="doc-hint" style={{ marginTop: 6, color: 'var(--ok)' }}>✓ {pushStatus[customer].message}</div>}
                    {pushStatus[customer]?.state === 'error' && <div style={{ marginTop: 6, color: 'var(--ledger-red)', fontSize: 12.5 }}>{pushStatus[customer].message}</div>}
                    {(pushStatus[customer]?.state === 'done' || pushStatus[customer]?.state === 'error') && typeof pushStatus[customer].stillOutstanding === 'number' && (
                      pushStatus[customer].stillOutstanding > 0 ? (
                        <div className="doc-hint" style={{ marginTop: 2, color: 'var(--ledger-red)' }}>⚠ {pushStatus[customer].stillOutstanding} entr{pushStatus[customer].stillOutstanding === 1 ? 'y' : 'ies'} still outstanding for {customer} after this push.</div>
                      ) : (
                        <div className="doc-hint" style={{ marginTop: 2 }}>Nothing left outstanding for {customer}.</div>
                      )
                    )}
                    {pushStatus[customer]?.unmatched?.length > 0 && (
                      <div style={{ marginTop: 2, color: 'var(--ledger-red)', fontSize: 12.5 }}>
                        ⚠ Not sent — no Sheet Tab mapped yet for: {pushStatus[customer].unmatched.join(', ')}. Map {pushStatus[customer].unmatched.length === 1 ? 'it' : 'them'} in the Known Product Catalog, then push again.
                      </div>
                    )}
                    {outstandingPreviewOpen[customer] && (
                      <div style={{ marginTop: 10, border: '1px solid var(--rule)', borderRadius: 6, padding: '10px 14px' }}>
                        <p className="doc-hint" style={{ marginBottom: 8 }}>Exactly what "Push outstanding" would send right now — {outstandingRowCount} row{outstandingRowCount === 1 ? '' : 's'} across {variantCount} item{variantCount === 1 ? '' : 's'}.</p>
                        {itemGroups.map(g => (
                          <div key={g.tabName} style={{ marginBottom: 14 }}>
                            <div className="section-label">Sheet tab: {g.tabName}</div>
                            {g.variants.map((v, vi) => (
                              <div key={vi} style={{ marginBottom: 10 }}>
                                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>{v.title}{v.blockTitleOverride && v.blockTitleOverride !== v.title ? ` → block "${v.blockTitleOverride}"` : ''}</div>
                                <div className="table-wrap">
                                  <table>
                                    <thead><tr>{v.header.map(h => <th key={h}>{h}</th>)}<th className="col-action"></th></tr></thead>
                                    <tbody>
                                      {v.rows.map((row, ri) => (
                                        <tr key={ri}>
                                          {row.map((cell, ci) => <td key={ci} style={{ padding: '6px 10px' }}>{cell ?? ''}</td>)}
                                          <td className="col-action">
                                            <button className="icon-btn danger" title="Remove from outstanding — keeps the entry in the register, just stops it being pushed"
                                              onClick={() => {
                                                const src = (v.rowSourceIds && v.rowSourceIds[ri]) || {};
                                                excludeFromOutstanding(src.productionIds, src.dispatchIds);
                                              }}>
                                              <Trash2 size={15} />
                                            </button>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                    {syncStatus[customer]?.state === 'syncing' && <div className="doc-hint" style={{ marginTop: 6 }}><Loader2 size={12} className="spin" style={{ verticalAlign: 'middle', marginRight: 4 }} />syncing…</div>}
                    {syncStatus[customer]?.state === 'done' && <div className="doc-hint" style={{ marginTop: 6, color: 'var(--ok)' }}>✓ {syncStatus[customer].message}</div>}
                    {syncStatus[customer]?.state === 'error' && <div style={{ marginTop: 6, color: 'var(--ledger-red)', fontSize: 12.5 }}>{syncStatus[customer].message}</div>}
                    <div className="field-row">
                      <input className="text-input" style={{ minWidth: 340, flex: 1 }} placeholder="Paste this customer's Google Sheet link or ID" value={sheetId} onChange={e => updateCustomerSheetId(customer, e.target.value)} autoComplete="off" spellCheck={false} />
                      {registryEntry && (
                        <button className="btn btn-ghost" onClick={() => { if (window.confirm(`Stop tracking ${customer}'s Sheet ID? This only removes the tracking record — nothing is deleted from the Known Product Catalog or Customer Mapping.`)) removeCustomerSheetEntry(customer); }} title="Stop tracking this Sheet ID (catalog items stay)">
                          <Trash2 size={15} /> Remove tracking
                        </button>
                      )}
                    </div>
                    {!sheetId.trim() && <div className="doc-hint" style={{ marginTop: 10 }}>Add a Sheet ID above to enable syncing and pushing (pushing itself now happens on the Customer Stock tab).</div>}
                  </div>
                );
              })}
            </div>
          )}
          {loaded && activeTab === 'settings' && (
            <div>
              <div className="panel">
                <h2 style={{ marginBottom: 6 }}>Clear App Data</h2>
                <p className="subtitle" style={{ marginBottom: 14 }}>Pick exactly what to wipe, then confirm — nothing happens until you click "Clear selected," and there's a confirmation prompt listing exactly what you picked before anything is actually deleted. This only clears data inside this app's own registers; it never touches any customer's real Google Sheet.</p>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, paddingBottom: 10, borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={CLEAR_GROUPS.every(g => !!clearSelected[g.key])}
                    ref={el => { if (el) el.indeterminate = CLEAR_GROUPS.some(g => !!clearSelected[g.key]) && !CLEAR_GROUPS.every(g => !!clearSelected[g.key]); }}
                    onChange={e => setClearSelected(CLEAR_GROUPS.every(g => !!clearSelected[g.key]) ? {} : Object.fromEntries(CLEAR_GROUPS.map(g => [g.key, true])))}
                  />
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>Select all</span>
                </label>
                {CLEAR_GROUPS.map(g => (
                  <label key={g.key} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, cursor: 'pointer' }}>
                    <input type="checkbox" checked={!!clearSelected[g.key]} onChange={() => toggleClearGroup(g.key)} />
                    <span style={{ fontSize: 13.5 }}>
                      {g.label}
                      {g.key === 'consumption' && clearSelected.consumption && !clearSelected.rawMaterialIn && (
                        <span style={{ color: 'var(--muted)', fontWeight: 400 }}> — also puts the Raw Material reels this data consumed back in stock</span>
                      )}
                    </span>
                  </label>
                ))}
                <div className="review-actions" style={{ marginTop: 10 }}>
                  <button className="btn btn-danger" disabled={clearBusy || !Object.values(clearSelected).some(Boolean)} onClick={runClearSelected}>
                    {clearBusy ? <Loader2 size={15} className="spin" /> : <Trash2 size={15} />} Clear selected
                  </button>
                </div>
                {clearMessage && <div className="doc-hint" style={{ marginTop: 10 }}>{clearMessage}</div>}
              </div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Date & Number Formatting</h2><p className="subtitle">Every date reads D.M.YY (e.g. "16.7.26"), and every size/GSM/BF is stored without extra trailing zeros (e.g. "59.5", not "59.50"), throughout every register — kept that way automatically. A row that's typed/edited by hand, or that entered a register before a normalizer bug was fixed, gets corrected in place the moment it's loaded; nothing to run manually.</p></div>
                </div>
              </div>
              <div className="panel">
                <div className="panel-header">
                  <div><h2>Shyam Adarsh Sheet — Tabs</h2><p className="subtitle">Scans the main Google Sheet and shows every tab it finds. "Internal" tabs are bookkeeping the app needs but that never shows up as a table anywhere in the app (training corrections, the customer-sheets search mirror) — checked by default, safe to delete. "Unrecognized" tabs aren't anything this app manages — look at the name before deleting one. This never touches any customer's own external Sheet.</p></div>
                  <button className="btn btn-ghost" disabled={sheetTabsBusy} onClick={scanSheetTabs}>
                    {sheetTabsBusy ? <Loader2 size={15} className="spin" /> : <Search size={15} />} Scan tabs
                  </button>
                </div>
                {sheetTabs === null && <div className="empty-state">Click "Scan tabs" to see what's currently in the Shyam Adarsh sheet.</div>}
                {sheetTabs !== null && !sheetTabs.length && <div className="empty-state">No tabs found.</div>}
                {sheetTabs !== null && !!sheetTabs.length && (
                  <>
                    {sheetTabs.map(t => (
                      <label key={t.title} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, cursor: 'pointer' }}>
                        <input type="checkbox" checked={!!tabsToDelete[t.title]} onChange={() => toggleTabToDelete(t.title)} />
                        <span style={{ fontSize: 13.5 }}>{t.title}</span>
                        <span className={`pill ${t.kind === 'internal' ? 'pill-warn' : t.kind === 'unrecognized' ? 'pill-neutral' : 'pill-ok'}`}>{t.kind}</span>
                      </label>
                    ))}
                    <div className="review-actions" style={{ marginTop: 10 }}>
                      <button className="btn btn-danger" disabled={sheetTabsBusy || !Object.values(tabsToDelete).some(Boolean)} onClick={deleteSelectedTabs}>
                        {sheetTabsBusy ? <Loader2 size={15} className="spin" /> : <Trash2 size={15} />} Delete selected tabs
                      </button>
                    </div>
                  </>
                )}
                {sheetTabsMessage && <div className="doc-hint" style={{ marginTop: 10 }}>{sheetTabsMessage}</div>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
    {copyModal && <CopyExportModal data={copyModal} onClose={() => setCopyModal(null)} />}
    {zoomedImage && <ImageZoomModal src={zoomedImage} onClose={() => setZoomedImage(null)} />}
    </>
  );
}
/* ============================== login gate ============================== */
// The whole app sits behind one shared team password (see server/lib/auth.js). This wrapper checks
// /api/session on load, shows a plain login form if there's no valid session cookie yet, and renders
// the real app once logged in. It also listens for the 'fims-unauthorized' event — dispatched by
// callClaudeExtract/window.storage above whenever the backend returns a 401 (e.g. the session cookie
// expired after 30 days, or the server restarted with a new SESSION_SECRET) — so an expired session
// mid-use drops back to the login screen instead of the app silently failing every request.
const LOGIN_PAGE_STYLE = {
  minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
  fontFamily: "'IBM Plex Sans', 'Segoe UI', sans-serif", background: '#ece8df', color: '#23262b',
};
function LoginScreen({ onLoggedIn }) {
  const [password, setPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    if (!password) return;
    setLoggingIn(true); setError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ password }),
      });
      if (res.ok) { onLoggedIn(); return; }
      const data = await res.json().catch(() => ({}));
      setError(data.error || `Login failed (HTTP ${res.status}).`);
    } catch (e) {
      setError(e.message || 'Could not reach the server — check your connection and try again.');
    } finally {
      setLoggingIn(false);
    }
  };
  return (
    <div style={LOGIN_PAGE_STYLE}>
      <form onSubmit={submit} style={{ background: '#f6f3ec', border: '1px solid #cfc9ba', borderRadius: 8, padding: 28, width: 320, boxShadow: '0 2px 10px rgba(0,0,0,0.08)' }}>
        <h1 style={{ fontSize: 18, marginBottom: 4 }}>FIMS</h1>
        <p style={{ fontSize: 12.5, color: '#5b5e63', marginBottom: 16 }}>Enter the shared team password to continue.</p>
        <input
          type="password" value={password} onChange={e => setPassword(e.target.value)}
          placeholder="Password" autoFocus autoComplete="current-password"
          style={{ width: '100%', padding: '9px 10px', borderRadius: 6, border: '1px solid #cfc9ba', fontSize: 14, marginBottom: 12, boxSizing: 'border-box' }}
        />
        <button type="submit" disabled={loggingIn || !password} style={{ width: '100%', padding: '9px 10px', borderRadius: 6, border: 'none', background: '#a97a2f', color: '#fff', fontSize: 14, fontWeight: 600, cursor: loggingIn ? 'default' : 'pointer', opacity: loggingIn ? 0.7 : 1 }}>
          {loggingIn ? 'Checking…' : 'Log in'}
        </button>
        {error && <p style={{ fontSize: 12.5, color: '#a23b2e', marginTop: 12 }}>{error}</p>}
      </form>
    </div>
  );
}
function LogoutButton({ onLoggedOut }) {
  const doLogout = async () => {
    try { await fetch('/api/logout', { method: 'POST', credentials: 'include' }); } catch (e) { /* noop */ }
    onLoggedOut();
  };
  return (
    <button
      onClick={doLogout}
      title="Log out"
      style={{ position: 'fixed', top: 10, right: 12, zIndex: 1001, padding: '5px 10px', borderRadius: 6, border: '1px solid #cfc9ba', background: '#f6f3ec', color: '#5b5e63', fontSize: 11.5, cursor: 'pointer' }}
    >
      Log out
    </button>
  );
}
export default function App() {
  const [authed, setAuthed] = useState(null); // null = still checking, then true/false
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/session', { credentials: 'include' });
        const data = await res.json();
        setAuthed(!!data.authed);
      } catch (e) {
        setAuthed(false);
      }
    })();
    const onUnauthorized = () => setAuthed(false);
    window.addEventListener('fims-unauthorized', onUnauthorized);
    return () => window.removeEventListener('fims-unauthorized', onUnauthorized);
  }, []);
  if (authed === null) {
    return <div style={LOGIN_PAGE_STYLE}>Loading…</div>;
  }
  if (!authed) {
    return <LoginScreen onLoggedIn={() => setAuthed(true)} />;
  }
  return (
    <>
      <LogoutButton onLoggedOut={() => setAuthed(false)} />
      <FIMSApp />
    </>
  );
}
