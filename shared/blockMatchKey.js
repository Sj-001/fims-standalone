// Single source of truth for "does this candidate block/tab title refer to the same real block as
// that one" — both the client's Pending Review preview/payload-building (App.jsx) and the server's
// final push-authorization guard (sheets.js) call this EXACT function, so the two can never
// disagree about a match the way they used to (confirmed real incidents: "T 50 32G * 120 PKT" vs
// "...PKT (new)", "8 NOS" vs "9 NOS", "Blacko 32g x120 (New)" vs "BLACKO 32G * 120pkt (new)" — every
// one of these was the client and server each running their OWN, separately-written version of this
// logic, with no way to guarantee they stayed in sync). Before this, the client had its own narrower
// copy of this pipeline and the server had this one; this file is that server version, moved here
// unchanged and now imported by both, rather than two versions evolving independently.
//
// Known word-level naming differences between what the Production Register calls an item and what
// the real Sheet calls it — confirmed directly by the customer, not guessed. Unlike the pack-count/
// spacing cleanup below, these are genuine different words (not formatting variants), so they can't
// be inferred automatically; each entry here was explicitly confirmed. E.g. the customer confirmed
// "Jeera Dhamal 70g"/"35g" in the register is the same item as the "jeera 70g"/"35g" block in the
// real sheet — the Sheet never uses the word "Dhamal" at all.
const TAB_KEY_ALIASES = [
  [/\bdhamal\b/gi, ''],
  // Bindal's real Sheet abbreviates "Jumbo" as a standalone "J" (e.g. "N200 J CONTAINER" vs. the
  // Production Register's "N200 Jumbo Container"). Confirmed directly against the real Sheet. Note:
  // Bindal also has "N 100 J XL Container" in the catalog, where that "J" means something else (it's
  // a distinct item from "N 100 Jumbo Container") — this alias will turn that spaced catalog entry
  // into "N 100 Jumbo XL Container" too, which won't match its real block ("N100J XL CONTAINER", no
  // space, so this alias's \b never fires on it). The catalog has a second, unspaced entry for the
  // same item ("N100J XL CONTAINER") that still matches correctly, so nothing actually breaks — but
  // flagging it here in case a Production Register entry ever logs it with the space.
  [/\bj\b/gi, 'jumbo'],
  // Bindal's E900 tab abbreviates "Container" as "CONT." (e.g. "E900 CONT." vs. the Production
  // Register's "E 900 Container"). Confirmed directly against the real Sheet.
  [/\bcont\.?(?=\s|$)/gi, 'container'],
  // Diamond's real Sheet only says "Burst" on one of the four Cream blocks ("CREAM BURST
  // 30G*140PKT") — the 60G*70PKT and 60G*60PKT blocks are just "CREAM ...", no "Burst" — while the
  // Production Register calls all Cream items "Cream Burst ...". Stripping the word (rather than
  // requiring it) lets both spellings converge on the same key. Confirmed directly against the real
  // Sheet, not guessed.
  [/\bburst\b/gi, ''],
];
const normalizeBlockMatchKey = (name) => {
  let s = String(name || '').trim().toLowerCase();
  // Fold hyphens/dashes into a plain space FIRST, before any alias or whitespace-collapse logic runs.
  // Confirmed against a real mismatch: the Production Register spells one Bindal item "T-GEL CONT"
  // (hyphen) while the real Sheet's block is titled "T GEL CONTAINER" (space) — since only whitespace
  // got collapsed below, the hyphen survived and the two never converged to the same key. Treating
  // -/–/— exactly like a space (rather than stripping it outright) keeps this symmetric with how
  // spaces are already handled everywhere else in this function.
  s = s.replace(/[-‐-―]/g, ' ');
  TAB_KEY_ALIASES.forEach(([pattern, replacement]) => { s = s.replace(pattern, replacement); });
  // Trailing "x60"/"×144"/"*120" with NOTHING after the number: an explicit multiplier symbol followed
  // immediately by digits and nothing else is unambiguous — always a pack/carton count, never part of
  // a real product code — so this bare form is always safe to strip outright.
  s = s.replace(/[x×*]\s*\d+\s*\.?\s*$/i, '').trim();
  // Trailing "x60pkt" / "×60 pkt" / "*120 nos" — same multiplier symbol, but now followed by a real
  // word. Only safe to strip when that word is a KNOWN packaging unit (pkt/ppkt/pcs/nos/ctn/etc., the
  // same whitelist the bare-number rule below uses) — accepting ANY word up to 8 letters here (the
  // previous version of this rule) silently erased a real, distinguishing word instead of packaging
  // noise: "Blacko 32g x120 new" collapsed to "blacko32g", the exact same key as the totally different,
  // unrelated item "Blacko 32g" — confirmed directly as a real misroute (the wrong item's tab absorbed
  // a real production entry meant for the "x120 new" variant's own tab).
  // Lookahead instead of a hard `$` anchor — confirmed directly as a real, live push refusal
  // (2026-11-21): the register read "T 50 32g x120PKT (NEW)" while the real existing block was titled
  // "T 50 32G * 120 PKT (new)" — same item, same pack count, just "x" vs "*" as the multiplier and a
  // trailing "(new)" qualifier on both. The old `$`-anchored version only fired when the pack count was
  // the literal last thing in the string, so neither survived to strip here; the stray "x" (a letter,
  // never touched by the later punctuation-only strip, unlike "*") was left behind in one key but not
  // the other, so the two never converged and a real, already-existing block was refused as if it were
  // an unauthorized new one.
  //
  // The unit word itself is now OPTIONAL — confirmed directly as another real, live push refusal: the
  // register read "Blacko 32g x120 (New)" (the person wrote the "(New)" qualifier but dropped "PKT"
  // entirely) while the real existing block was titled "BLACKO 32G * 120pkt (new)". With the unit word
  // required, "x120" here had no adjacent unit word to match against (only "(New)" follows, not "pkt"),
  // so it never got stripped at all, and the two keys never converged. This rule only ever removes the
  // multiplier symbol + digits themselves — never the unit word (when present) or anything after it — so
  // making the unit word optional still can't reintroduce the "x120 new" -> "blacko32g" bug above: a
  // trailing qualifier like "new"/"(new)" is always left fully intact in the output either way, it's only
  // ever the digits immediately after x/×/* that get removed.
  s = s.replace(/[x×*]\s*\d+\s*(pkt|pkts|ppkt|ppkts|pcs|nos|ctn|ctns|box|boxes|bag|bags|unit|units)?\.?(?=[^\d]*$)/i, '').trim();
  // Trailing "60 PKT" / "60pkt" style pack-count with NO multiplier symbol — ambiguous in general (a
  // bare number+word could be a real product code, e.g. "N200 Jumbo"), so only strip a known list of
  // packaging-unit words here rather than any word.
  //
  // NEVER strip this down to an empty string — confirmed directly as a real misroute on a live customer
  // Sheet (MAHESHWARI CAP): two genuinely distinct, pre-existing blocks titled exactly "8 NOS" and "9
  // NOS" both normalized to "" (the whole title IS just a number + a whitelisted unit word, with nothing
  // else to strip down to), so both collapsed to the same key and one silently absorbed writes meant for
  // the other. When the match would consume the ENTIRE string, the number+unit-word isn't pack-count
  // noise on top of a real name — it IS the whole name — so it's left untouched instead.
  s = s.replace(/\d+\s*(pkt|pkts|ppkt|ppkts|pcs|nos|ctn|ctns|box|boxes|bag|bags|unit|units)\.?\s*$/i, (m, _unit, offset) => (offset === 0 ? m : '')).trim();
  // Unit spelling: "65GM" and "65g" mean the same thing.
  s = s.replace(/(\d)\s*gm\b/gi, '$1g');
  // Blanket "pkt"/"pkts" strip, wherever it appears — not just trailing-with-a-digit-prefix like the
  // two rules above require. Real block titles have shown up with the word landing mid-string or
  // followed by more text (e.g. a trailing "(BOWL)" after the count), which the anchored `$` rules
  // above never reach. Deliberately NO word-boundary requirement before it: it's routinely glued
  // straight onto a digit with no space ("70pkt", "40pkt"), and a digit/letter join isn't a regex word
  // boundary anyway. "pkt"/"pkts" (and the "ppkt" typo seen in real sheets) is never part of a real
  // item's identity, so it's always safe to drop outright. Confirmed per explicit customer instruction:
  // "always ignore the pkt/pkts string whenever matching."
  s = s.replace(/p+kts?\.?/gi, '');
  // Collapse all remaining whitespace so "64 g" and "64g" compare equal.
  s = s.replace(/\s+/g, '');
  // Strip any remaining punctuation (parentheses, periods, commas, etc.) — confirmed directly as a real
  // gap: "T 50 32G * 120 PKT (new)" and "T 50 32G * 120 PKT new" normalized to DIFFERENT keys purely
  // because of the parentheses, so the second was treated as a brand-new item and got its own
  // redundant duplicate block instead of matching the real existing "(new)" one.
  s = s.replace(/[^a-z0-9]/g, '');
  return s;
};

module.exports = { normalizeBlockMatchKey, TAB_KEY_ALIASES };
