// normalizeTabKey (server/lib/sheets.js) matches a push's item title against existing Sheet block
// titles. Root cause of a real duplicate block ("T 50 32G * 120 PKT (new)" vs "...new" with no
// parens): it never stripped punctuation, only whitespace, so a parenthesis difference alone made two
// identical blocks look like two different ones and the second got silently recreated. Fixed by adding
// a final strip-all-non-alphanumeric step. This file guards that fix plus every alias/pattern this
// function is already relied on for, so a future change to this function can't silently re-break one
// while fixing another.
const { makeRecorder } = require('../lib/assert');

// normalizeTabKey is no longer its own copy of this logic — it's a direct alias for
// shared/blockMatchKey.js's normalizeBlockMatchKey, the single implementation both the server
// (sheets.js) and the client (App.jsx's normalizeForCatalogMatch) call. Requiring the real shared
// module directly (rather than extracting a text block out of sheets.js) tests the actual code every
// caller actually runs, not a copy of it.
const { normalizeBlockMatchKey: normalizeTabKey } = require('../../shared/blockMatchKey');

const t = makeRecorder('normalize-tab-key');

// *** THE EXACT REPORTED CASE ***
t.assertEqual(normalizeTabKey('T 50 32G * 120 PKT (new)'), normalizeTabKey('T 50 32G * 120 PKT new'), 'PARENS: "(new)" and "new" now match');

// The ORIGINAL (parens-less, no "new" at all) block must stay DISTINCT from the "(new)" variant.
t.assertNotEqual(normalizeTabKey('T 50 32G * 120 PKT'), normalizeTabKey('T 50 32G * 120 PKT (new)'), 'PARENS: the original (no "new") stays distinct from the "(new)" variant');
t.assertNotEqual(normalizeTabKey('T 50 32G * 120 PKT'), normalizeTabKey('T 50 32G * 120 PKT new'), 'PARENS: the original also stays distinct from the parens-less "new" variant');

t.assertEqual(normalizeTabKey('CREAM 30G*144PKT (new)'), normalizeTabKey('CREAM 30G*144PKT new'), 'PARENS: CREAM (new) variant also matches');

// *** THE EXACT REPORTED CASE (2026-11-21): a real push was refused as "creating an unauthorized new
// block" even though the person had explicitly picked the real, already-existing block — because the
// register's own text used "x" as the multiplier while the real block's title used "*", AND both had a
// trailing "(new)"/"(NEW)" qualifier after the pack count. The old `$`-anchored rule only stripped
// "x120pkt"/"*120 pkt" when that was the literal end of the string, so with "(new)" trailing after it,
// neither side got stripped — leaving the bare letter "x" behind in one key (never touched by the later
// punctuation-only strip, unlike "*"), so the two never converged. ***
t.assertEqual(normalizeTabKey('T 50 32g x120PKT (NEW)'), normalizeTabKey('T 50 32G * 120 PKT (new)'), 'X-VS-STAR: multiplier symbol + trailing "(new)" no longer keeps two spellings of the same real block apart');

// --- Regression: every previously-confirmed alias/pattern still works exactly as before ---
t.assertEqual(normalizeTabKey('Jeera Dhamal 70g'), normalizeTabKey('jeera 70g'), 'REGR: dhamal stripped, still matches');
t.assertEqual(normalizeTabKey('N200 Jumbo Container'), normalizeTabKey('N200 J CONTAINER'), 'REGR: J -> Jumbo alias still works');
t.assertEqual(normalizeTabKey('E 900 Container'), normalizeTabKey('E900 CONT.'), 'REGR: CONT. -> Container alias still works');
t.assertEqual(normalizeTabKey('Cream Burst 30g x140 pkt'), normalizeTabKey('CREAM 30G*140PKT'), 'REGR: burst-stripping + pack-count stripping still works together');
t.assertEqual(normalizeTabKey('T-GEL CONT'), normalizeTabKey('T GEL CONTAINER'), 'REGR: hyphen-to-space + CONT alias still works');
t.assertEqual(normalizeTabKey('Blacko 32g x120 new'), normalizeTabKey('Blacko 32g x120 new'), 'REGR: identical strings still match (sanity)');
t.assertNotEqual(normalizeTabKey('Blacko 32g x120 new'), normalizeTabKey('Blacko 32g'), 'REGR: "x120 new" variant still stays distinct from the base "Blacko 32g" item');
t.assertEqual(normalizeTabKey('65GM x 70 pkt'), normalizeTabKey('65g'), 'REGR: gm->g + trailing pack-count-with-unit stripping still works');

// *** THE EXACT REPORTED CASE (real live misroute, MAHESHWARI CAP): two genuinely distinct, pre-existing
// blocks titled exactly "8 NOS" and "9 NOS" both normalized to "" (the whole title IS just a number plus
// a whitelisted unit word, nothing else to strip down to) -- colliding on the same key, so a push
// approved in the preview for "9 NOS" could silently land in "8 NOS" instead. A title that's PURELY
// "<number> <unit-word>" is now left untouched instead of emptied. ***
t.assertNotEqual(normalizeTabKey('8 NOS'), normalizeTabKey('9 NOS'), 'BARE NUMBER+UNIT: "8 NOS" and "9 NOS" no longer collide on an empty key');
t.assertTrue(normalizeTabKey('8 NOS').length > 0, 'BARE NUMBER+UNIT: a title that is purely a number + unit word is never stripped to empty');
t.assertEqual(normalizeTabKey('8 NOS'), normalizeTabKey('8NOS'), 'BARE NUMBER+UNIT: still collapses whitespace/punctuation variants of the same bare title');
t.assertEqual(normalizeTabKey('8 nos.'), normalizeTabKey('8 NOS'), 'BARE NUMBER+UNIT: still case/period-insensitive for the same bare title');
// --- Regression: the rule still strips genuine trailing pack-count noise when something real precedes it ---
t.assertEqual(normalizeTabKey('Golden Cap 65g 120 NOS'), normalizeTabKey('Golden Cap 65g'), 'REGR: trailing bare pack-count is still stripped when it is noise on top of a real name');

// *** THE EXACT REPORTED CASE (real live push refusal, DIAMOND): the register read "Blacko 32g x120
// (New)" (no unit word between the pack count and the "(New)" qualifier) while the real existing block
// was titled "BLACKO 32G * 120pkt (new)". Because the old rule required a known unit word immediately
// after the digits, and none was adjacent here (only "(New)" follows), "x120" never got stripped and the
// two keys never converged -- a real, already-existing block was refused as an unauthorized new one. ***
t.assertEqual(normalizeTabKey('Blacko 32g x120 (New)'), normalizeTabKey('BLACKO 32G * 120pkt (new)'), 'BARE MULTIPLIER, NO UNIT WORD: "x120 (New)" with no unit word still matches the real "* 120pkt (new)" block');
t.assertNotEqual(normalizeTabKey('Blacko 32g x120 (New)'), normalizeTabKey('BLACKO 32G'), 'BARE MULTIPLIER, NO UNIT WORD: the "(New)" variant still stays distinct from the plain base block');
// --- Regression: the previously-fixed "x120 new" vs "Blacko 32g" collision (the bug this optional-unit-
// word change could have reintroduced) still does not happen -- the qualifier is preserved, not erased ---
t.assertNotEqual(normalizeTabKey('Blacko 32g x120 new'), normalizeTabKey('Blacko 32g'), 'REGR: "x120 new" variant still stays distinct from the base "Blacko 32g" item');

module.exports = t.summary();
