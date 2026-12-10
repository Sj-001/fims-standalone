// A catalog entry's resolved block can point at a block that doesn't actually exist in the customer's
// real Sheet tab (typo, stale mapping, a punctuation mismatch like the normalizeTabKey case) -- nothing
// used to check that, so the row sailed through Pending Review with no picker and silently got a
// brand-new duplicate block on push. Two-part fix, both covered here:
//   - isCatalogEntryBlockReal: extends needsTabBlock in Pending Review to force the picker when a
//     catalog entry's block matches nothing real.
//   - the push-time hard backstop inside buildCustomerSheetPayloadFromRows: routes to `unmatched`
//     instead of creating a block, unless the item was just explicitly routed via routingOverrides.
// Per explicit instruction (confirmed live, 2026-10-12, "TOOTI FRUTI 28G * 120 PKT" created fresh
// alongside the real "...PKT (new)" block): a new block is NEVER created automatically, not even for a
// tab with zero real blocks yet -- the earlier version of this fix carved out exactly that exception
// ("nothing to be ambiguous with yet"), which is what let TOOTI FRUTI through. Both checks now require
// an explicit routingOverrides pick before any new block, with no "brand new tab" exemption.
const path = require('path');
const { extractBlock, extractLine, buildFromSource } = require('../lib/extract');
const { makeRecorder } = require('../lib/assert');

const APP_JSX = path.join(__dirname, '..', '..', 'client', 'src', 'App.jsx');

const normalizeForCatalogMatch = (s) => String(s || '')
  .toLowerCase()
  .replace(/pkt\.?/g, '')
  .replace(/\s*[x×*]\s*\d+\s*$/i, '')
  .replace(/(\d)\s*gm\b/g, '$1g')
  .replace(/\bcont\.?\b/g, 'container')
  .replace(/[^a-z0-9]/g, '');

const t = makeRecorder('catalog-block-ambiguity');

/* ===== 1. isCatalogEntryBlockReal ===== */
{
  const block = extractBlock(
    APP_JSX,
    'const isCatalogEntryBlockReal = (customer, catalogEntry, description) => {',
    (l) => l.trim() === '};',
  );
  function run(customer, catalogEntry, description, realBlocksFor) {
    const getRealBlocksForTab = (c, sg) => realBlocksFor[`${c}||${sg}`] || [];
    const fn = buildFromSource(block, 'isCatalogEntryBlockReal', ['getRealBlocksForTab', 'normalizeForCatalogMatch'], [getRealBlocksForTab, normalizeForCatalogMatch]);
    return fn(customer, catalogEntry, description);
  }

  // *** THE EXACT REPORTED CASE ***: catalog points at "T 50 32G * 120 PKT new" (no parens), real tab
  // only has "T 50 32G * 120 PKT (new)" (with parens) -- normalizeForCatalogMatch strips all
  // punctuation, so these DO match once compared properly.
  t.assertEqual(
    run('DIAMOND', { sheetGroup: 'T 50', block: 'T 50 32G * 120 PKT new' }, 'irrelevant',
      { 'DIAMOND||T 50': ['T 50 32G * 120 PKT', 'T 50 64G * 60 PKT', 'T 50 32G * 120 PKT (new)'] }),
    true, 'EXACT CASE: punctuation-only difference is recognized as real, no picker forced'
  );
  t.assertEqual(
    run('DIAMOND', { sheetGroup: 'T 50', block: 'Totally Different Block' }, 'irrelevant',
      { 'DIAMOND||T 50': ['T 50 32G * 120 PKT', 'T 50 64G * 60 PKT'] }),
    false, 'GENUINE MISMATCH: a block that matches nothing real forces the picker'
  );
  t.assertEqual(run('DIAMOND', null, 'X', {}), true, 'NO ENTRY: returns true, caller handles it separately');
  t.assertEqual(
    run('DIAMOND', { sheetGroup: 'CREAM', block: '' }, 'Cream 30g (new)', { 'DIAMOND||CREAM': ['CREAM 30G (NEW)'] }),
    true, 'BLANK BLOCK: falls back to description, matches the real block via normalization'
  );
  t.assertEqual(
    run('DIAMOND', { sheetGroup: 'NEWTAB', block: 'Whatever New Item' }, 'irrelevant', {}),
    false, 'POLICY CHANGE: a tab with zero real blocks yet is NO LONGER auto-fine -- forces the picker too, same as any other mismatch'
  );
}

/* ===== 2. buildCustomerSheetPayloadFromRows push-time safety net ===== */
{
  const startLine = extractLine(APP_JSX, "if (!sheetGroup) { unmatched.push(g.description || '(blank description)'); return; }");
  const block = extractBlock(
    APP_JSX,
    (l) => l === startLine,
    (l) => l.includes('const itemGroups = Object.entries(tabsMap)'),
    { endExclusive: true },
  );

  // catalogByKey mocks getCatalogEntryForItem — one single source of truth, same function Pending
  // Review's own display and the stillNeedsPicker gate both call. Confirmed directly as a real live
  // bug (2026-12-10): this test used to feed buildCustomerSheetPayloadFromRows its own independent
  // sheetGroupByItem/blockByItem maps (built by a different, now-removed forEach that silently let the
  // LAST catalog row sharing a fuzzy key win over an EARLIER, different row for the same key) — which
  // could disagree with whatever the UI displayed via getCatalogEntryForItem's `.find()` (the FIRST
  // match). Wiring the test to the same single lookup function the real code now calls is what makes
  // this test actually catch that class of bug instead of silently assuming the two never diverge.
  function run({ customer, groups, catalogByKey, routingOverrides, realBlocksFor }) {
    const getRealBlocksForTab = (c, sg) => realBlocksFor[`${c}||${sg}`] || [];
    const getCatalogEntryForItem = (c, description) => (catalogByKey || {})[normalizeForCatalogMatch(description)] || null;
    const unmatched = [];
    const tabsMap = {};
    const fn = new Function(
      'customer', 'groups', 'routingOverrides', 'unmatched', 'tabsMap',
      'normalizeForCatalogMatch', 'getRealBlocksForTab', 'getCatalogEntryForItem', 'normalizeDateToDots',
      `groups.forEach(g => {
        const key = normalizeForCatalogMatch(g.description);
        const override = routingOverrides[key];
        const catalogEntry = getCatalogEntryForItem(customer, g.description);
        const sheetGroup = (override && override.sheetGroup) || (catalogEntry && (catalogEntry.sheetGroup || catalogEntry.item || '').trim());
        ${block}
      return { unmatched, tabsMap };`
    );
    return fn(customer, groups, routingOverrides, unmatched, tabsMap, normalizeForCatalogMatch, getRealBlocksForTab, getCatalogEntryForItem, (d) => d);
  }

  {
    const groups = [{ description: 'T 50 32G * 120 PKT new', customer: 'DIAMOND', ledger: [] }];
    const { unmatched, tabsMap } = run({
      customer: 'DIAMOND', groups,
      catalogByKey: { [normalizeForCatalogMatch('T 50 32G * 120 PKT new')]: { sheetGroup: 'T 50', block: 'T 50 32G * 120 PKT new' } },
      routingOverrides: {},
      realBlocksFor: { 'DIAMOND||T 50': ['T 50 32G * 120 PKT', 'T 50 64G * 60 PKT', 'T 50 32G * 120 PKT (new)'] },
    });
    t.assertEqual(unmatched.length, 0, 'PARENS: client-side normalizer already reconciles this, proceeds normally');
    t.assertEqual(Object.keys(tabsMap).length, 1, 'PARENS: pushes correctly, matching the real "(new)" block');
  }
  {
    const groups = [{ description: 'Some Other Totally Unrelated Item', customer: 'DIAMOND', ledger: [] }];
    const key = normalizeForCatalogMatch('Some Other Totally Unrelated Item');
    const { unmatched, tabsMap } = run({
      customer: 'DIAMOND', groups,
      catalogByKey: { [key]: { sheetGroup: 'T 50', block: 'Some Other Totally Unrelated Item' } }, routingOverrides: {},
      realBlocksFor: { 'DIAMOND||T 50': ['T 50 32G * 120 PKT', 'T 50 64G * 60 PKT', 'T 50 32G * 120 PKT (new)'] },
    });
    t.assertEqual(Object.keys(tabsMap).length, 0, 'PUSH SAFETY: nothing gets queued to push for an item that matches no real block');
    t.assertEqual(unmatched.length, 1, 'PUSH SAFETY: the item is reported as unmatched instead of silently creating a block');
  }
  {
    const groups = [{ description: 'Genuinely Brand New Item', customer: 'DIAMOND', ledger: [] }];
    const key = normalizeForCatalogMatch('Genuinely Brand New Item');
    const { unmatched, tabsMap } = run({
      customer: 'DIAMOND', groups,
      catalogByKey: { [key]: { sheetGroup: 'T 50' } },
      routingOverrides: { [key]: { sheetGroup: 'T 50', block: 'Genuinely Brand New Item' } },
      realBlocksFor: { 'DIAMOND||T 50': ['T 50 32G * 120 PKT'] },
    });
    t.assertEqual(unmatched.length, 0, 'EXPLICIT ROUTE: a just-picked routingOverride is trusted, not blocked');
    t.assertEqual(Object.keys(tabsMap).length, 1, 'EXPLICIT ROUTE: proceeds to push normally');
  }
  {
    const groups = [{ description: 'T 50 64G * 60 PKT', customer: 'DIAMOND', ledger: [] }];
    const key = normalizeForCatalogMatch('T 50 64G * 60 PKT');
    const { unmatched } = run({
      customer: 'DIAMOND', groups, catalogByKey: { [key]: { sheetGroup: 'T 50' } }, routingOverrides: {},
      realBlocksFor: { 'DIAMOND||T 50': ['T 50 64G * 60 PKT'] },
    });
    t.assertEqual(unmatched.length, 0, 'NORMAL: a correctly-matching item is never blocked');
  }
  // *** THE EXACT LIVE CASE, PUSH-TIME ***: TOOTI FRUTI's catalog block doesn't match the tab's one
  // real block -- must route to unmatched, never silently create "TOOTI FRUTI 28G * 120 PKT" fresh.
  {
    const groups = [{ description: 'TOOTI FRUTI 28G * 120 PKT', customer: 'DIAMOND', ledger: [] }];
    const key = normalizeForCatalogMatch('TOOTI FRUTI 28G * 120 PKT');
    const { unmatched, tabsMap } = run({
      customer: 'DIAMOND', groups,
      catalogByKey: { [key]: { sheetGroup: 'TOOTI FRUTI', block: 'TOOTI FRUTI 28G * 120 PKT' } }, routingOverrides: {},
      realBlocksFor: { 'DIAMOND||TOOTI FRUTI': ['TOOTI FRUTI 28G * 120 PKT (new)'] },
    });
    t.assertEqual(Object.keys(tabsMap).length, 0, 'LIVE CASE: nothing gets queued to push for TOOTI FRUTI');
    t.assertEqual(unmatched.length, 1, 'LIVE CASE: reported as unmatched instead of creating a duplicate block');
  }
  // *** POLICY CHANGE ***: a tab with ZERO real blocks yet must also route to unmatched when not
  // explicitly routed -- no more "first block for an empty tab is automatically fine" exception.
  {
    const groups = [{ description: 'Genuinely First Item For This Tab', customer: 'DIAMOND', ledger: [] }];
    const key = normalizeForCatalogMatch('Genuinely First Item For This Tab');
    const { unmatched, tabsMap } = run({
      customer: 'DIAMOND', groups,
      catalogByKey: { [key]: { sheetGroup: 'BRAND NEW TAB' } }, routingOverrides: {},
      realBlocksFor: {}, // tab genuinely has zero real blocks
    });
    t.assertEqual(Object.keys(tabsMap).length, 0, 'POLICY CHANGE: an empty tab still requires an explicit pick, nothing auto-created');
    t.assertEqual(unmatched.length, 1, 'POLICY CHANGE: reported as unmatched, waiting for a deliberate assignment');
  }
  // *** THE NEW LIVE BUG this whole rewrite fixes (2026-12-10) ***: two catalog rows for the same
  // customer share the same fuzzy match key ("T 50 32g x120PKT" vs "T 50 32g X120 PKT" -- different
  // raw spelling/casing, same item once normalized) but disagree on Block. getCatalogEntryForItem's
  // `.find()` always resolves to the FIRST one in catalog order -- this test asserts the push payload
  // agrees with that exact same resolution, proving there is no second, independent lookup left that
  // could ever pick the other (later) one instead.
  {
    const groups = [{ description: 'T 50 32g x120PKT', customer: 'DIAMOND', ledger: [] }];
    const key = normalizeForCatalogMatch('T 50 32g x120PKT');
    // Simulates duplicate catalog rows for the same fuzzy key: getCatalogEntryForItem (a `.find()`,
    // first-match) would only ever see the FIRST one -- there is no "second" entry reachable here,
    // which is the point: one single resolved entry, not two maps that could disagree.
    const { unmatched, tabsMap } = run({
      customer: 'DIAMOND', groups,
      catalogByKey: { [key]: { sheetGroup: 'T 50', block: 'T 50 32G * 120 PKT' } }, routingOverrides: {},
      realBlocksFor: { 'DIAMOND||T 50': ['T 50 32G * 120 PKT', 'T 50 32G * 120 PKT (new)'] },
    });
    t.assertEqual(Object.keys(tabsMap).length, 1, 'DUPLICATE-KEY SAFETY: resolves and pushes using the one resolved catalog entry');
    t.assertEqual(
      (tabsMap['T 50'] || [])[0] && tabsMap['T 50'][0].blockTitleOverride,
      'T 50 32G * 120 PKT',
      'DUPLICATE-KEY SAFETY: the block actually written matches exactly what a single getCatalogEntryForItem lookup resolved -- never a different, independently-derived value'
    );
    t.assertEqual(unmatched.length, 0, 'DUPLICATE-KEY SAFETY: not reported as unmatched');
  }
}

module.exports = t.summary();
