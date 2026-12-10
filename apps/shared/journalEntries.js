'use strict';

/* ═══════════════════════════════════════════════════════════════════════
   SmartERP JOURNAL / GENERAL LEDGER SYNC
   ═══════════════════════════════════════════════════════════════════════

   Source: accounting/get_entry/{id} — a real, already-authorized SmartERP V3
   read endpoint (see SMARTLIFE_DETAIL_RESOURCES.accounts in
   integrationPlatform.js). It was previously assumed unusable because it
   takes a single numeric id and SmartERP publishes no "list entries"
   endpoint. Verified live against the real company: entry ids are DENSE
   SEQUENTIAL INTEGERS, so the ledger IS enumerable by walking ids — no
   scraping, no undocumented path, no fabricated data.

   Verified response shape (real example, entry 10202):
     { id, related_id, date, description, confirm_by, created_by,
       modified_by, date_time, number, type, branch_id, year, branch_name,
       editable, none_editable_note, reference_number,
       details: [ { account_id, type: 'debit' | 'credite', value,
                    branch_id, account_num, name, cost_center_id,
                    cost_center_name, cost_center_number, statement } ],
       files: [] }

   Note `'credite'` — SmartERP's own spelling for the credit side. Both
   spellings are normalized to 'credit' here; nothing else is transformed.

   Verified entry `type` vocabulary (real values observed in this company's
   ledger): sales, purchases, return_sales, return_purchases, receipt,
   catch_receipt, manual, transfers, stock_supply_orders,
   stock_exchange_orders.
   'catch_receipt' is SmartERP's key for a CASH receipt.

   Ids that return an empty payload (deleted/never-used) are skipped, never
   invented — a gap in the id sequence is simply absent from the ledger.

   The copy is kept EQUAL to SmartERP for every id range a run walks, not
   merely added to: an entry is replaced together with all of its lines, an
   entry SmartERP no longer has is removed (under the checks in
   confirmAndRemove), and old ids are re-read a slice per run because
   SmartERP changes old entries without marking them as updated. Measured
   on the stored copy before this was in place (2026-12-10, 11,120 stored
   entries against SmartERP's 11,133): 9 entries deleted in SmartERP still
   stored, 371 entries with different amounts, 478 with a line moved to
   another account, 87 with a different date, 10 with leftover lines from
   an earlier, longer version (one of them no longer balanced), and 5,991
   lines carrying an account number SmartERP has since changed. */

const { readSmartLifeDetail } = require('./integrationPlatform');

const TENANT_ID = 'alfarooque';
const SOURCE_SYSTEM = 'smartlife';

/* One entry by id.
     - returns the entry when SmartERP has one
     - returns null ONLY when SmartERP genuinely has no entry at that id
     - THROWS on any transport/auth/server failure

   That distinction is critical and was a real bug when it was missing: a
   transient failure swallowed as "no entry here" makes the ledger silently
   skip real money and, worse, can look like the end of the id sequence and
   stop the walk early (observed live — a concurrent backfill lost every
   entry past id ~1618 while those ids read back fine one at a time).

   SmartERP signals "no such entry" as HTTP 200 with no parseable body,
   which readSmartLifeDetail surfaces as an error carrying status 200 —
   that, and only that, is treated as a genuine gap. */
async function readJournalEntry(sb, id) {
  let result;
  try {
    result = await readSmartLifeDetail(sb, 'accounts', String(id));
  } catch (error) {
    if (error?.status === 200) return null;
    throw error;
  }
  const data = result?.providerPayload?.data;
  if (!data || typeof data !== 'object' || !data.id) return null;
  assertEntryMatchesRequest(data, id);
  return data;
}

/* The entry is stored under the id SmartERP reports inside the payload. If
   that is not the id that was asked for, the answer belongs to another
   entry: storing it would attach one entry's lines to a different request
   and, in a range reconcile, make the requested id look deleted. Never
   stored, never treated as a gap — the walk stops and reports it. */
function assertEntryMatchesRequest(entry, requestedId) {
  if (Number(entry?.id) === Number(requestedId)) return;
  const error = new Error(`SmartERP returned journal entry ${String(entry?.id)} for a request for entry ${String(requestedId)}.`);
  error.isJournalIdMismatch = true;
  throw error;
}

/* Read one id, retrying only genuine failures. A gap returns null on the
   first look; a failure is retried and, if it still fails, rethrown so the
   caller aborts instead of recording a false gap. */
const ID_RETRY_DELAYS_MS = [300, 900, 2500];
async function readJournalEntryWithRetry(sb, id) {
  let lastError;
  for (let attempt = 0; attempt <= ID_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await readJournalEntry(sb, id);
    } catch (error) {
      lastError = error;
      if (attempt === ID_RETRY_DELAYS_MS.length) break;
      await new Promise(resolve => setTimeout(resolve, ID_RETRY_DELAYS_MS[attempt]));
    }
  }
  throw lastError;
}

function normalizeSide(rawSide) {
  const side = String(rawSide || '').trim().toLowerCase();
  if (side.startsWith('deb')) return 'debit';
  if (side.startsWith('cred')) return 'credit';
  return side || 'unknown';
}

function textOrNull(value) {
  const text = value == null ? '' : String(value).trim();
  return text === '' ? null : text;
}

/* Posted or draft. Only an explicit statement by the source is used:
   `status: 'posted' | 'unposted'` and the boolean `posted`, the vocabulary
   SmartERP's own connector reports. The verified accounting/get_entry/{id}
   payload documented above carries neither field (and `confirm_by` is filled
   on drafts too, so it is NOT a posting signal), so for those reads the
   result is null = "the source did not say". Null is never turned into
   'posted' or 'unposted' here, and the database keeps a status it already
   holds when a later read reports none. */
function postingStatusOf(entry) {
  const status = String(entry?.status ?? '').trim().toLowerCase();
  if (status === 'posted') return 'posted';
  if (status === 'unposted') return 'unposted';
  const flag = entry?.posted;
  if (flag === true || flag === 1 || flag === '1') return 'posted';
  if (flag === false || flag === 0 || flag === '0') return 'unposted';
  return null;
}

/* SmartERP dates arrive as 'YYYY-MM-DD' and 'YYYY-MM-DD HH:MM:SS' (server
   local time, no zone marker). The date column keeps the plain calendar
   date exactly as reported; the timestamp column only gets a value when
   SmartERP actually supplied a time component. Never invent a time. */
function normalizeEntry(entry) {
  const entryId = textOrNull(entry?.id);
  if (!entryId) return null;
  const date = textOrNull(entry?.date);
  const dateTime = textOrNull(entry?.date_time);
  return {
    tenant_id: TENANT_ID,
    source_system: SOURCE_SYSTEM,
    entry_id: entryId,
    entry_number: textOrNull(entry?.number),
    entry_date: date ? date.slice(0, 10) : null,
    entry_datetime: dateTime && /\d{2}:\d{2}/.test(dateTime) ? dateTime.replace(' ', 'T') + 'Z' : null,
    entry_type: textOrNull(entry?.type),
    description: textOrNull(entry?.description),
    reference_number: textOrNull(entry?.reference_number),
    branch_id: textOrNull(entry?.branch_id),
    branch_name: textOrNull(entry?.branch_name),
    fiscal_year: textOrNull(entry?.year),
    related_id: textOrNull(entry?.related_id),
    posting_status: postingStatusOf(entry),
    raw_payload: entry,
    last_synced_at: new Date().toISOString(),
  };
}

function normalizeLines(entry) {
  const entryId = textOrNull(entry?.id);
  if (!entryId) return [];
  const details = Array.isArray(entry?.details) ? entry.details : [];
  return details.map((line, index) => ({
    tenant_id: TENANT_ID,
    source_system: SOURCE_SYSTEM,
    entry_id: entryId,
    line_index: index,
    side: normalizeSide(line?.type),
    value: Number(line?.value) || 0,
    account_id: textOrNull(line?.account_id),
    account_number: textOrNull(line?.account_num),
    account_name: textOrNull(line?.name),
    cost_center_id: textOrNull(line?.cost_center_id),
    cost_center_name: textOrNull(line?.cost_center_name),
    cost_center_number: textOrNull(line?.cost_center_number),
    statement: textOrNull(line?.statement),
    branch_id: textOrNull(line?.branch_id),
  }));
}

/* ── Writing ─────────────────────────────────────────────────────────────
   An entry is REPLACED together with its lines, never merged into what is
   already stored. The earlier code upserted headers and lines separately,
   keyed on (entry_id, line_index): an entry SmartERP now returns with fewer
   lines kept its old higher-numbered lines (a stored entry stopped
   balancing by exactly one such leftover line), and nothing was ever
   removed.

   Preferred path: the database function erp_smartlife_replace_journal_entries
   (supabase/erp-schema-v02-journal-status.sql) — one transaction per call,
   so a reader can never see an entry with a mix of old and new lines.

   Fallback, only while that migration has not been applied: the same end
   state through plain table calls (header upsert, line upsert, then delete
   of every line past the entry's current line count). Not transactional,
   but each step is idempotent and re-running the walk completes it. The
   posting_status column belongs to the same migration, so it is left out
   of the fallback writes. */
const REPLACE_RPC = 'erp_smartlife_replace_journal_entries';
const REPLACE_CHUNK = 100;
const rpcUnavailable = new WeakSet();

function isMissingReplaceRpc(error) {
  const code = String(error?.code || '');
  if (code === 'PGRST202' || code === '42883') return true;
  return /could not find the function|function .* does not exist/i.test(String(error?.message || ''));
}

function scoped(query) {
  return query.eq('tenant_id', TENANT_ID).eq('source_system', SOURCE_SYSTEM);
}

async function replaceChunkLegacy(sb, headers, lines, removeIds) {
  if (headers.length) {
    const legacyHeaders = headers.map(({ posting_status, ...rest }) => rest);
    const { error } = await sb.from('erp_smartlife_journal_entries').upsert(legacyHeaders, {
      onConflict: 'tenant_id,source_system,entry_id', ignoreDuplicates: false,
    });
    if (error) throw error;
    for (let offset = 0; offset < lines.length; offset += 500) {
      const { error: lineError } = await sb.from('erp_smartlife_journal_lines').upsert(lines.slice(offset, offset + 500), {
        onConflict: 'tenant_id,source_system,entry_id,line_index', ignoreDuplicates: false,
      });
      if (lineError) throw lineError;
    }
    /* Drop every stored line past the entry's current line count. Grouped
       by line count so a batch costs a handful of deletes, not one each. */
    const countByEntry = new Map(headers.map(h => [h.entry_id, 0]));
    for (const line of lines) countByEntry.set(line.entry_id, (countByEntry.get(line.entry_id) || 0) + 1);
    const idsByCount = new Map();
    for (const [entryId, count] of countByEntry) {
      if (!idsByCount.has(count)) idsByCount.set(count, []);
      idsByCount.get(count).push(entryId);
    }
    for (const [count, ids] of idsByCount) {
      const { error: trimError } = await scoped(sb.from('erp_smartlife_journal_lines').delete())
        .in('entry_id', ids).gte('line_index', count);
      if (trimError) throw trimError;
    }
  }
  if (removeIds.length) {
    const { error: lineError } = await scoped(sb.from('erp_smartlife_journal_lines').delete()).in('entry_id', removeIds);
    if (lineError) throw lineError;
    const { error } = await scoped(sb.from('erp_smartlife_journal_entries').delete()).in('entry_id', removeIds);
    if (error) throw error;
  }
}

async function replaceChunk(sb, headers, lines, removeIds) {
  if (!rpcUnavailable.has(sb) && typeof sb.rpc === 'function') {
    const { error } = await sb.rpc(REPLACE_RPC, {
      p_tenant_id: TENANT_ID, p_source_system: SOURCE_SYSTEM,
      p_entries: headers, p_lines: lines, p_remove_entry_ids: removeIds,
    });
    if (!error) return;
    if (!isMissingReplaceRpc(error)) throw error;
    rpcUnavailable.add(sb);
  }
  await replaceChunkLegacy(sb, headers, lines, removeIds);
}

/* Replace `entries` (each with all of its lines) and remove `removeIds`
   (each with all of its lines). `removeIds` must already be confirmed gone
   by the caller — see confirmAndRemove(). An id present in both lists is
   kept: a positive read always wins over a removal. */
async function replaceEntries(sb, entries, removeIds = []) {
  const byId = new Map();
  for (const entry of entries || []) {
    const header = normalizeEntry(entry);
    if (header) byId.set(header.entry_id, { header, lines: normalizeLines(entry) });
  }
  const remove = [...new Set((removeIds || []).map(id => String(id)))].filter(id => id && !byId.has(id));
  const items = [...byId.values()];
  for (let offset = 0; offset < items.length; offset += REPLACE_CHUNK) {
    const chunk = items.slice(offset, offset + REPLACE_CHUNK);
    await replaceChunk(sb, chunk.map(item => item.header), chunk.flatMap(item => item.lines), []);
  }
  for (let offset = 0; offset < remove.length; offset += REPLACE_CHUNK) {
    await replaceChunk(sb, [], [], remove.slice(offset, offset + REPLACE_CHUNK));
  }
  return { written: items.length, removed: remove.length };
}

/* Kept for existing callers: same signature and return value as before, now
   with replace semantics (no stale lines left behind). */
async function upsertEntries(sb, entries) {
  const { written } = await replaceEntries(sb, entries, []);
  return written;
}

/* Highest entry id already stored, resolved IN THE DATABASE via the
   generated numeric entry_seq column (migration
   add_journal_entry_seq_column) — never by pulling ids into JS and taking a
   max there. That earlier approach was a real bug: PostgREST caps a
   response at 1000 rows, so once the ledger passed 1000 entries the "max"
   froze (~1915) and every incremental sync restarted from the same place
   forever, never reaching the newer entries. entry_id is text, so ordering
   must use entry_seq — a text sort would put '999' above '10205'. */
async function highestSyncedEntryId(sb) {
  const { data, error } = await sb.from('erp_smartlife_journal_entries')
    .select('entry_seq')
    .eq('tenant_id', TENANT_ID).eq('source_system', SOURCE_SYSTEM)
    .not('entry_seq', 'is', null)
    .order('entry_seq', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const highest = Number(data?.entry_seq);
  return Number.isFinite(highest) && highest > 0 ? highest : 0;
}

/* Walk a bounded window of ids concurrently, returning both the entries
   found AND the ids SmartERP genuinely has no entry for — the caller needs
   the real gap count to detect the end of the ledger, and it must never be
   inflated by failures. A hard failure propagates: better to abort a sync
   run and report it than to write a ledger with holes in it.

   Concurrency is deliberately low: this hits the vendor's production API,
   and a higher fan-out is what triggered the transient failures in the
   first place. */
async function fetchIdWindow(sb, ids, concurrency = 4, reader = readJournalEntryWithRetry) {
  const found = [];
  let gaps = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length) {
      const id = ids[cursor];
      cursor += 1;
      const entry = await reader(sb, id);
      if (entry) { assertEntryMatchesRequest(entry, id); found.push(entry); } else gaps += 1;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return { found, gaps };
}

/* Entry ids stored for an id range, read in the database through entry_seq
   and paged, so PostgREST's per-response row cap can never hide a stored
   entry from the reconcile below. */
async function storedEntryIdsInRange(sb, fromId, toId) {
  const ids = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await scoped(sb.from('erp_smartlife_journal_entries').select('entry_id, entry_seq'))
      .gte('entry_seq', fromId).lte('entry_seq', toId)
      .order('entry_seq', { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) {
      if (error.code === 'PGRST103' || /range not satisfiable/i.test(error.message || '')) break;
      throw error;
    }
    if (!data || !data.length) break;
    for (const row of data) ids.push(String(row.entry_id));
    if (data.length < PAGE) break;
  }
  return ids;
}

/* The stored entry that has gone longest without being re-read, below
   `belowId`. Drives the rolling refresh: no cursor to persist, and a run
   that fails simply leaves the same entries oldest for the next run. */
async function oldestSyncedEntryId(sb, belowId) {
  const { data, error } = await scoped(sb.from('erp_smartlife_journal_entries').select('entry_seq, last_synced_at'))
    .not('entry_seq', 'is', null)
    .lt('entry_seq', belowId)
    .order('last_synced_at', { ascending: true })
    .order('entry_seq', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const oldest = Number(data?.entry_seq);
  return Number.isFinite(oldest) && oldest > 0 ? oldest : null;
}

/* Walk one contiguous id range. Every window is fetched in full BEFORE
   anything is written for it — a read failure throws out of the walk with
   that window untouched. For a window that was read in full:
     - every entry SmartERP returned is replaced together with its lines;
     - every entry stored in that window that SmartERP did NOT return is
       recorded as a removal candidate. Nothing is removed here: removal is
       decided once, at the end of a run that completed (confirmAndRemove). */
async function walkRange(sb, run, { start, maxId = null, maxEntries = Infinity, missStreak = Infinity }) {
  let cursor = start;
  let consecutiveGaps = 0;
  let written = 0;
  let totalGaps = 0;
  const batchSize = Math.max(run.concurrency, 20);
  while (written < maxEntries && consecutiveGaps < missStreak) {
    if (maxId != null && cursor > Number(maxId)) break;
    const ids = [];
    for (let i = 0; i < batchSize; i += 1) {
      const id = cursor + i;
      if (maxId != null && id > Number(maxId)) break;
      ids.push(id);
    }
    if (!ids.length) break;
    cursor += ids.length;
    const { found, gaps } = await fetchIdWindow(sb, ids, run.concurrency, run.reader);
    totalGaps += gaps;
    const foundIds = new Set(found.map(entry => String(Number(entry.id))));
    const stored = await storedEntryIdsInRange(sb, ids[0], ids[ids.length - 1]);
    for (const storedId of stored) {
      if (foundIds.has(String(Number(storedId)))) run.removalCandidates.delete(storedId);
      else run.removalCandidates.add(storedId);
    }
    if (found.length) {
      written += (await replaceEntries(sb, found)).written;
      run.lastFoundId = Number(found[found.length - 1].id);
      /* Any real entry in the window proves the ledger continues, so the
         end-of-ledger streak resets. */
      consecutiveGaps = 0;
    } else {
      consecutiveGaps += gaps;
    }
  }
  return { written, gaps: totalGaps, lastIdProbed: cursor - 1, startedFrom: start };
}

/* Removing ledger entries is the one destructive thing this module does,
   so "SmartERP did not return it" is not accepted on a single look:
     1. more candidates than `maxRemovals` in one run is treated as a
        source problem, not as that many real deletions — nothing is
        removed and the run reports it;
     2. every candidate is read a SECOND time; one that answers now is an
        entry, and is written instead of removed;
     3. after those reads, an entry known to exist is read again. If
        SmartERP no longer returns it, its "no entry" answers cannot be
        trusted (an expired session or a closed account can answer every id
        with an empty page) and nothing is removed.
   Only then are the confirmed ids removed, each with its lines. Skipped
   removals leave the stored entries exactly as they were. */
async function confirmAndRemove(sb, run, { maxRemovals }) {
  const candidates = [...run.removalCandidates].sort((a, b) => Number(a) - Number(b));
  const outcome = { removed: 0, removedIds: [], removalsSkipped: 0, removalSkipReason: null, rewritten: 0 };
  if (!candidates.length) return outcome;
  const skip = reason => ({ ...outcome, removalsSkipped: candidates.length, removalSkipReason: reason });
  if (candidates.length > maxRemovals) return skip('over_limit');

  const gone = [];
  const back = [];
  for (const id of candidates) {
    const again = await run.reader(sb, Number(id));
    if (again) { assertEntryMatchesRequest(again, id); back.push(again); } else gone.push(id);
  }
  if (back.length) outcome.rewritten = (await replaceEntries(sb, back)).written;
  if (!gone.length) return outcome;

  let referenceId = run.lastFoundId;
  if (referenceId == null) {
    const { data, error } = await scoped(sb.from('erp_smartlife_journal_entries').select('entry_id, entry_seq'))
      .not('entry_seq', 'is', null)
      .order('entry_seq', { ascending: false })
      .limit(gone.length + 1);
    if (error) throw error;
    const goneSet = new Set(gone);
    const row = (data || []).find(candidate => !goneSet.has(String(candidate.entry_id)));
    referenceId = row ? Number(row.entry_seq) : null;
  }
  const leftAlone = reason => ({ ...outcome, removalsSkipped: gone.length, removalSkipReason: reason });
  if (referenceId == null) return leftAlone('no_reference_entry');
  const reference = await run.reader(sb, referenceId);
  if (!reference) return leftAlone('source_not_answering');
  assertEntryMatchesRequest(reference, referenceId);

  await replaceEntries(sb, [], gone);
  return { ...outcome, removed: gone.length, removedIds: gone };
}

/* Synchronize the ledger copy. One run does up to three things, and after
   it the copy equals SmartERP for every id range the run walked:

   1. HEAD — walks forward from the highest id already stored (re-reading
      the newest `recheckRecent` ids first) until MISS_STREAK consecutive
      ids come back empty, which is how the end of the ledger is detected
      (SmartERP exposes no count). `maxEntries` bounds it.
   2. ROLLING REFRESH — re-reads the next `refreshOldest` ids starting at
      the stored entry that has gone longest without a re-read. SmartERP
      rewrites old entries (re-costing, account re-mapping, edits, date
      changes) WITHOUT stamping them as updated, and offers no "changed
      since" read, so walking the whole ledger again a slice per run is the
      only way a later change to an old entry ever reaches the copy. Pass
      `refreshOldest: 0` to switch it off.
   3. REMOVAL — entries stored in a fully walked range that SmartERP no
      longer returns are removed with their lines, under the checks in
      confirmAndRemove(). A run that throws anywhere removes nothing.

   Explicit range (`fromId`, optionally `maxId`): walks ids fromId + 1 up to
   maxId (`fromId` is "the last id already done", so 0 starts at the first
   id) with no re-check window and no rolling refresh — this is the full
   re-walk. Pass `missStreak: Infinity` with `maxId` to cover a range that
   contains long runs of unused ids.

   Returns counts only; never throws for a single missing id. `reader` is
   the per-id read (tests and offline rebuilds inject one); it must return
   the entry, return null only for a genuine "no entry", and throw on any
   failure. */
const MISS_STREAK = 60;
const DEFAULT_REFRESH_OLDEST = 100;
const DEFAULT_MAX_REMOVALS = 25;
async function syncJournalEntries(sb, {
  maxEntries = 400, recheckRecent = 40, concurrency = 4, fromId = null, maxId = null, missStreak = MISS_STREAK,
  refreshOldest = DEFAULT_REFRESH_OLDEST, maxRemovals = DEFAULT_MAX_REMOVALS, reader = readJournalEntryWithRetry,
} = {}) {
  const run = { reader, concurrency, lastFoundId: null, removalCandidates: new Set() };
  const highest = fromId != null ? Number(fromId) : await highestSyncedEntryId(sb);
  const start = Math.max(1, highest - (fromId != null ? 0 : recheckRecent) + 1);
  const head = await walkRange(sb, run, { start, maxId, maxEntries, missStreak });

  let refreshed = null;
  if (fromId == null && Number(refreshOldest) > 0 && start > 1) {
    const oldest = await oldestSyncedEntryId(sb, start);
    if (oldest != null) {
      const to = Math.min(oldest + Number(refreshOldest) - 1, start - 1);
      const walk = await walkRange(sb, run, { start: oldest, maxId: to });
      refreshed = { from: oldest, to, written: walk.written, gaps: walk.gaps };
    }
  }

  const removal = await confirmAndRemove(sb, run, { maxRemovals });
  return {
    written: head.written + (refreshed ? refreshed.written : 0) + removal.rewritten,
    gaps: head.gaps,
    lastIdProbed: head.lastIdProbed,
    startedFrom: head.startedFrom,
    removed: removal.removed,
    removedIds: removal.removedIds,
    removalsSkipped: removal.removalsSkipped,
    removalSkipReason: removal.removalSkipReason,
    refreshed,
  };
}

module.exports = {
  readJournalEntry, readJournalEntryWithRetry, syncJournalEntries, upsertEntries, replaceEntries, highestSyncedEntryId,
  __testables: { normalizeEntry, normalizeLines, normalizeSide, postingStatusOf, fetchIdWindow, storedEntryIdsInRange, oldestSyncedEntryId },
};
