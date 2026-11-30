// Client-only SQLite access for the outcomes database (HFNG_10k.db, ~182 MB).
//
// The file is read on demand (never fully loaded) through a read-only VFS backed
// by the uploaded File: SQLite's page reads become File.slice() byte-range reads,
// so indexed queries touch only a few KB–MB. Uses wa-sqlite (asyncify build),
// which needs no SharedArrayBuffer — safe for GitHub Pages static hosting.

import * as SQLite from "wa-sqlite";
import { Base } from "wa-sqlite/src/VFS.js";
import { matchesPattern, matchesAdvanced, type AdvancedRule } from "./reelstop";

const {
  SQLITE_OK,
  SQLITE_IOERR_SHORT_READ,
  SQLITE_NOTFOUND,
  SQLITE_OPEN_READONLY,
} = SQLite;

export interface Facade {
  facadeId: number;
  facadeKey: string;
}

export interface Award {
  awardId: number;
  facadeId: number;
  tier: number;
  amount: number;
  flags: string;
  /** Present only in Type 1 databases (Type 2's Award table has no StartState). */
  startState?: string | null;
  totalCount: number;
  sequenceStart: number;
}

/**
 * One reelStop candidate, with the PresentationId so the UI can identify its
 * source presentation for either database schema.
 */
export interface ReelStopCandidate {
  values: number[];
  presentationId?: number;
  /** Type 2 only: RNG of segments 2+ (the free-game stream) on its own. */
  fgValues?: number[];
}

/**
 * Optional inclusive bound on a candidate's RNG length. `min`/`max` are each
 * nullable: a single "300" becomes
 * `{min:300,max:300}` (exactly 300), a range "100-300" becomes
 * `{min:100,max:300}`.
 */
export interface RngLenFilter {
  min: number | null;
  max: number | null;
}

/** True when `len` satisfies the (optional) RNG-length bound. */
function rngLenOk(len: number, f: RngLenFilter | null): boolean {
  if (!f) return true;
  if (f.min != null && len < f.min) return false;
  if (f.max != null && len > f.max) return false;
  return true;
}

/**
 * Which outcomes-DB schema the uploaded file uses.
 *  • "type1": RngValues live directly on the Presentation table (e.g. HFNG_10k).
 *  • "type2": Presentation only maps to an Award; RngValues live in the Segment
 *    table, one presentation's RNG split across SegmentIndex 1,2,… rows that are
 *    concatenated (e.g. MMMP.db).
 */
export type DbType = "type1" | "type2";

export interface DbHandle {
  sqlite3: any;
  db: number;
  vfs: any;
  type: DbType;
  /**
   * Whether the Award table has a StartState column. Present on classic Type 1
   * (e.g. HFNG_10k) but absent on Type 2 and on segment-less HPP files, so it is
   * detected per-file rather than inferred from `type`.
   */
  hasStartState: boolean;
}

/**
 * Read-only VFS that serves a single uploaded File via byte-range reads.
 *
 * SQLite reads the DB one page at a time (4–8 KB), and each raw read is a
 * separate `File.slice().arrayBuffer()` round-trip. A filtered award scan reads
 * a contiguous PresentationId range — i.e. contiguous B-tree pages — so it fires
 * thousands of tiny sequential File reads. To cut that, reads go through a
 * read-ahead block cache: a page read pulls a 64 KB aligned block (≈16 pages) in
 * one File.slice, and an LRU-bounded map keeps recent blocks so adjacent and
 * repeated reads (interior B-tree / index pages) hit memory instead of the File.
 * The file is opened read-only and never mutated, so cached blocks stay valid.
 */
class FileVFS extends (Base as any) {
  name = "uploaded-file";
  private file: File;
  private fileSize: number;
  // The wa-sqlite Emscripten module. Kept so xRead can re-derive its destination
  // against the *live* WASM heap (module.HEAPU8) after awaiting — see xRead.
  private module: any;
  // 64 KB blocks; ~16 SQLite pages per File read. Aligned to block boundaries.
  private static readonly BLOCK = 65536;
  // Cap the cache at 1024 blocks (64 MB). Bounded so a huge DB can't grow it
  // without limit; sequential scans still benefit from read-ahead within it.
  private static readonly MAX_BLOCKS = 1024;
  // Insertion-ordered → used as an LRU (re-insert on hit, evict oldest key).
  private blocks = new Map<number, Uint8Array>();

  constructor(file: File, module: any) {
    super();
    this.file = file;
    this.fileSize = file.size;
    this.module = module;
  }

  /** Fetch (or reuse) the 64 KB block containing byte offset `index * BLOCK`. */
  private async getBlock(index: number): Promise<Uint8Array> {
    const hit = this.blocks.get(index);
    if (hit) {
      // LRU touch: move to newest.
      this.blocks.delete(index);
      this.blocks.set(index, hit);
      return hit;
    }
    const bgn = index * FileVFS.BLOCK;
    const end = Math.min(bgn + FileVFS.BLOCK, this.fileSize);
    const buf = new Uint8Array(await this.file.slice(bgn, end).arrayBuffer());
    this.blocks.set(index, buf);
    if (this.blocks.size > FileVFS.MAX_BLOCKS) {
      const oldest = this.blocks.keys().next().value;
      if (oldest !== undefined) this.blocks.delete(oldest);
    }
    return buf;
  }

  xOpen(_name: string, fileId: number, _flags: number, pOutFlags: DataView) {
    return this.handleAsync(async () => {
      pOutFlags.setInt32(0, SQLITE_OPEN_READONLY, true);
      return SQLITE_OK;
    });
  }

  xClose(_fileId: number) {
    return this.handleAsync(async () => SQLITE_OK);
  }

  xRead(_fileId: number, pData: Uint8Array, iOffset: number) {
    // `pData` is a view into the WASM heap (HEAPU8.subarray) captured by wa-sqlite
    // *before* this async call runs. Because xRead is async, the Asyncify unwind
    // that suspends it — and any work the query does while suspended — can grow
    // the WASM memory, which reassigns HEAPU8 to a new ArrayBuffer and DETACHES
    // the buffer `pData` points at. Writing to it then throws "detached or
    // out-of-bounds ArrayBuffer". So capture the destination's pointer/length now
    // (still valid), do all awaits into a JS-heap buffer, then re-derive a fresh
    // view over the *current* heap and copy synchronously.
    const ptr = pData.byteOffset;
    const len = pData.byteLength;
    return this.handleAsync(async () => {
      const want = len;
      const bgn = Math.min(iOffset, this.fileSize);
      const end = Math.min(iOffset + want, this.fileSize);
      const nBytes = end - bgn;
      // Assemble the requested range into a JS-heap buffer, spanning as many
      // blocks as the read straddles (a page read can cross a 64 KB boundary).
      // All awaits happen here, before pData's heap is touched.
      const out = new Uint8Array(nBytes);
      let filled = 0;
      let pos = bgn;
      while (pos < end) {
        const index = Math.floor(pos / FileVFS.BLOCK);
        const block = await this.getBlock(index);
        const offInBlock = pos - index * FileVFS.BLOCK;
        const copyLen = Math.min(end - pos, block.byteLength - offInBlock);
        out.set(block.subarray(offInBlock, offInBlock + copyLen), filled);
        filled += copyLen;
        pos += copyLen;
      }
      // Re-derive the destination against the live heap (the pre-await view may
      // now be detached) and copy in one synchronous burst — no await follows.
      const dst = new Uint8Array(this.module.HEAPU8.buffer, ptr, len);
      dst.set(out, 0);
      if (nBytes < want) {
        dst.fill(0, nBytes);
        return SQLITE_IOERR_SHORT_READ;
      }
      return SQLITE_OK;
    });
  }

  xFileSize(_fileId: number, pSize64: DataView) {
    return this.handleAsync(async () => {
      pSize64.setBigInt64(0, BigInt(this.fileSize), true);
      return SQLITE_OK;
    });
  }

  xAccess(name: string, _flags: number, pResOut: DataView) {
    return this.handleAsync(async () => {
      // The main db "exists"; sidecar journal/wal files do not.
      const exists = /-(wal|journal)$/.test(name) ? 0 : 1;
      pResOut.setInt32(0, exists, true);
      return SQLITE_OK;
    });
  }

  xFileControl(_fileId: number, _op: number, _pArg: DataView) {
    return SQLITE_NOTFOUND;
  }
}

// Native dynamic import that webpack won't try to bundle (the emscripten module
// is served from /public and located at runtime).
const nativeImport: (url: string) => Promise<any> = new Function(
  "u",
  "return import(u)"
) as any;

function assetBase(): string {
  return process.env.NEXT_PUBLIC_BASE_PATH ?? "";
}

/** Initialise wa-sqlite over the uploaded file and open it read-only. */
export async function openDatabase(
  file: File,
  type: DbType = "type1"
): Promise<DbHandle> {
  const base = assetBase();
  const { default: SQLiteESMFactory } = await nativeImport(
    `${base}/wa-sqlite/wa-sqlite-async.js`
  );
  const module = await SQLiteESMFactory({
    locateFile: () => `${base}/wa-sqlite/wa-sqlite-async.wasm`,
  });
  const rawSqlite3 = SQLite.Factory(module);

  // wa-sqlite's asyncify build is single-connection and NOT re-entrant: starting
  // a query while another is still awaiting throws SQLITE_MISUSE ("bad parameter
  // or other API misuse"). The UI can fire overlapping queries (e.g. the reelStop
  // finder's amount flag + an auto-find, or the DB amount search) against this one
  // handle, so serialize every parametrised query through a FIFO promise chain. A
  // failed query still releases the chain so it never wedges later queries.
  //
  // Shadow execWithParams on a delegating wrapper rather than mutating the raw
  // object (its methods may be read-only, and reassigning would throw in a module's
  // strict mode). All other methods fall through to the original via the prototype.
  const rawExecWithParams = rawSqlite3.execWithParams.bind(rawSqlite3);
  let chain: Promise<unknown> = Promise.resolve();
  const sqlite3 = Object.create(rawSqlite3);
  sqlite3.execWithParams = (dbArg: number, sql: string, params: unknown[]) => {
    const run = () => rawExecWithParams(dbArg, sql, params);
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const vfs = new FileVFS(file, module);
  sqlite3.vfs_register(vfs, false);

  const db = await sqlite3.open_v2("main.db", SQLITE_OPEN_READONLY, vfs.name);
  // Read-only, and give SQLite a large page cache (~64 MiB) plus in-memory temp
  // storage so repeated scans reuse pages instead of hitting the (async) VFS.
  // All safe for a read-only DB — nothing is written back to the uploaded file.
  await sqlite3.exec(
    db,
    "PRAGMA query_only=1; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY;"
  );

  // HPP games ship in two shapes: some carry a Segment table (RngValues split
  // across SegmentIndex rows — the Type 2 path), some don't. When a file marked
  // Type 2 has no Segment table, its RngValues live directly on the Presentation
  // table just like App / Type 1 games, so fall back to the Type 1 read path.
  let effectiveType = type;
  if (type === "type2" && !(await tableExists(sqlite3, db, "Segment"))) {
    effectiveType = "type1";
  }

  // StartState exists on classic Type 1 Award tables but not on Type 2 or on
  // segment-less HPP files, so probe the actual columns instead of assuming.
  const hasStartState = await columnExists(sqlite3, db, "Award", "StartState");

  return { sqlite3, db, vfs, type: effectiveType, hasStartState };
}

/** True when the open database has a table (not view) named `name`. */
async function tableExists(
  sqlite3: any,
  db: number,
  name: string
): Promise<boolean> {
  const { rows } = await sqlite3.execWithParams(
    db,
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
    [name]
  );
  return rows.length > 0;
}

/** True when `table` in the open database has a column named `column`. */
async function columnExists(
  sqlite3: any,
  db: number,
  table: string,
  column: string
): Promise<boolean> {
  // PRAGMA table_info can't be parametrised; the table name is a fixed literal
  // from our own code, so it is safe to inline.
  const { rows } = await sqlite3.execWithParams(
    db,
    `PRAGMA table_info(${table})`,
    []
  );
  return rows.some((r: any[]) => String(r[1]) === column);
}

export async function closeDatabase(h: DbHandle): Promise<void> {
  try {
    await h.sqlite3.close(h.db);
  } catch {
    /* ignore */
  }
}

export async function listFacades(h: DbHandle): Promise<Facade[]> {
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    // Only FacadeKey is present in every DB variant; FitPaytableKey is absent in
    // some, so it is not selected here (nothing consumes it anyway).
    "SELECT FacadeId, FacadeKey FROM Facade ORDER BY FacadeId",
    []
  );
  return rows.map((r: any[]) => ({
    facadeId: Number(r[0]),
    facadeKey: String(r[1]),
  }));
}

/**
 * FacadeIds that have at least one Award for `amount`. One indexed query over
 * all facades — used to flag which bet lines have results in the picker.
 */
export async function findFacadesWithAmount(
  h: DbHandle,
  amount: number
): Promise<number[]> {
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT DISTINCT FacadeId FROM Award WHERE Amount=? ORDER BY FacadeId",
    [amount]
  );
  return rows.map((r: any[]) => Number(r[0]));
}

/**
 * FacadeIds that have at least one Award whose amount falls in [lo, hi]. Used to
 * gate the pattern search to bet lines where a searched range actually occurs.
 */
export async function findFacadesWithAmountInRange(
  h: DbHandle,
  lo: number,
  hi: number
): Promise<number[]> {
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT DISTINCT FacadeId FROM Award WHERE Amount>=? AND Amount<=? ORDER BY FacadeId",
    [lo, hi]
  );
  return rows.map((r: any[]) => Number(r[0]));
}

/**
 * Distinct award amounts, optionally scoped to a facade and/or an inclusive
 * [lo, hi] amount range. Used by the custom search to list which amounts exist
 * (e.g. everything in 500–1000) before drilling in.
 */
export async function listAmounts(
  h: DbHandle,
  facadeId: number | null,
  lo: number | null,
  hi: number | null
): Promise<number[]> {
  const where: string[] = [];
  const params: any[] = [];
  if (facadeId != null) {
    where.push("FacadeId=?");
    params.push(facadeId);
  }
  if (lo != null) {
    where.push("Amount>=?");
    params.push(lo);
  }
  if (hi != null) {
    where.push("Amount<=?");
    params.push(hi);
  }
  const sql =
    "SELECT DISTINCT Amount FROM Award" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY Amount";
  const { rows } = await h.sqlite3.execWithParams(h.db, sql, params);
  return rows.map((r: any[]) => Number(r[0]));
}

/**
 * Smallest and largest Award.Amount for one bet line, optionally restricted to
 * awards that have at least one reelStop matching a positional pattern.
 *
 * • No pattern → a single MIN/MAX aggregate over the facade's awards.
 * • Pattern → positional matching can't be expressed in SQL (RngValues is a
 *   variable-width comma string — see findMatchingReelStops), so walk the
 *   facade's distinct amounts inward from both ends: the lowest amount with a
 *   matching award is the min, the highest is the max. Each end stops at its
 *   first hit, keeping the scan bounded.
 *
 * Returns null when no qualifying award exists.
 */
export async function findMinMaxAmount(
  h: DbHandle,
  facadeId: number,
  pattern: (number | null)[] | null,
  rngLen: RngLenFilter | null = null,
  advanced: AdvancedRule[] = []
): Promise<{ min: number; max: number } | null> {
  const active =
    (pattern != null && pattern.some((v) => v != null)) ||
    rngLen != null ||
    advanced.length > 0;
  if (!active) {
    const { rows } = await h.sqlite3.execWithParams(
      h.db,
      "SELECT MIN(Amount), MAX(Amount) FROM Award WHERE FacadeId=?",
      [facadeId]
    );
    const r = rows[0];
    if (!r || r[0] == null || r[1] == null) return null;
    return { min: Number(r[0]), max: Number(r[1]) };
  }

  const amounts = await listAmounts(h, facadeId, null, null);
  let min: number | null = null;
  for (let i = 0; i < amounts.length; i++) {
    if (
      await awardMatchesPattern(h, facadeId, amounts[i], pattern, rngLen, advanced)
    ) {
      min = amounts[i];
      break;
    }
  }
  if (min == null) return null; // nothing matched at all
  let max = min;
  for (let i = amounts.length - 1; i >= 0 && amounts[i] > min; i--) {
    if (
      await awardMatchesPattern(h, facadeId, amounts[i], pattern, rngLen, advanced)
    ) {
      max = amounts[i];
      break;
    }
  }
  return { min, max };
}

/**
 * True when some award for (facadeId, amount) has at least one reelStop matching
 * the positional pattern. Shared by findMinMaxAmount and listAmountsMatchingPattern.
 */
async function awardMatchesPattern(
  h: DbHandle,
  facadeId: number,
  amount: number,
  pattern: (number | null)[] | null,
  rngLen: RngLenFilter | null = null,
  advanced: AdvancedRule[] = []
): Promise<boolean> {
  const awards = await findAwardsByAmount(h, facadeId, amount);
  for (const award of awards) {
    const rs = await findMatchingReelStops(
      h,
      award,
      pattern ?? [],
      2000,
      rngLen,
      advanced
    );
    if (rs.length > 0) return true;
  }
  return false;
}

/**
 * Distinct amounts for one bet line within [lo, hi], optionally restricted to
 * amounts that have at least one award whose reelStop matches a positional
 * pattern. When the pattern is null/all-wildcard this is just listAmounts.
 */
export async function listAmountsMatchingPattern(
  h: DbHandle,
  facadeId: number,
  lo: number | null,
  hi: number | null,
  pattern: (number | null)[] | null,
  rngLen: RngLenFilter | null = null,
  advanced: AdvancedRule[] = []
): Promise<number[]> {
  const amounts = await listAmounts(h, facadeId, lo, hi);
  const active =
    (pattern != null && pattern.some((v) => v != null)) ||
    rngLen != null ||
    advanced.length > 0;
  if (!active) return amounts;
  const out: number[] = [];
  for (const amount of amounts) {
    if (await awardMatchesPattern(h, facadeId, amount, pattern, rngLen, advanced)) {
      out.push(amount);
    }
  }
  return out;
}

/**
 * Awards for `amount`. When `facadeId` is a number the result is scoped to that
 * bet line; when it is null the query spans every facade in one indexed pass
 * (ordered by FacadeId) — used by the "All bet lines" search, which would
 * otherwise fire one query per facade through the serialized connection.
 */
export async function findAwardsByAmount(
  h: DbHandle,
  facadeId: number | null,
  amount: number
): Promise<Award[]> {
  // Some Award tables (Type 2, and segment-less HPP files) have no StartState
  // column, so select it only when the probe found it.
  const cols = h.hasStartState
    ? "AwardId,FacadeId,Tier,Amount,Flags,StartState,TotalCount,SequenceStart"
    : "AwardId,FacadeId,Tier,Amount,Flags,TotalCount,SequenceStart";
  const where = facadeId == null ? "Amount=?" : "FacadeId=? AND Amount=?";
  const params = facadeId == null ? [amount] : [facadeId, amount];
  // With no facade scope, order by FacadeId so results stay grouped per bet line.
  const order = facadeId == null ? "ORDER BY FacadeId,AwardId" : "ORDER BY AwardId";
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    `SELECT ${cols} FROM Award WHERE ${where} ${order}`,
    params
  );
  return rows.map((r: any[]) =>
    h.hasStartState
      ? {
          awardId: Number(r[0]),
          facadeId: Number(r[1]),
          tier: Number(r[2]),
          amount: Number(r[3]),
          flags: String(r[4]),
          startState: r[5] == null ? null : String(r[5]),
          totalCount: Number(r[6]),
          sequenceStart: Number(r[7]),
        }
      : {
          awardId: Number(r[0]),
          facadeId: Number(r[1]),
          tier: Number(r[2]),
          amount: Number(r[3]),
          flags: String(r[4]),
          totalCount: Number(r[5]),
          sequenceStart: Number(r[6]),
        }
  );
}

/**
 * Every award for a bet line, regardless of amount — used by the reelStrip
 * viewer's symbol search, which ignores amount and scans the whole facade.
 * Ordered by amount so results span the payout range. Column selection mirrors
 * findAwardsByAmount (StartState only when the probe found it).
 */
export async function findAwardsByFacade(
  h: DbHandle,
  facadeId: number
): Promise<Award[]> {
  if (!h.hasStartState) {
    const { rows } = await h.sqlite3.execWithParams(
      h.db,
      "SELECT AwardId,FacadeId,Tier,Amount,Flags,TotalCount,SequenceStart " +
        "FROM Award WHERE FacadeId=? ORDER BY Amount,AwardId",
      [facadeId]
    );
    return rows.map((r: any[]) => ({
      awardId: Number(r[0]),
      facadeId: Number(r[1]),
      tier: Number(r[2]),
      amount: Number(r[3]),
      flags: String(r[4]),
      totalCount: Number(r[5]),
      sequenceStart: Number(r[6]),
    }));
  }
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT AwardId,FacadeId,Tier,Amount,Flags,StartState,TotalCount,SequenceStart " +
      "FROM Award WHERE FacadeId=? ORDER BY Amount,AwardId",
    [facadeId]
  );
  return rows.map((r: any[]) => ({
    awardId: Number(r[0]),
    facadeId: Number(r[1]),
    tier: Number(r[2]),
    amount: Number(r[3]),
    flags: String(r[4]),
    startState: r[5] == null ? null : String(r[5]),
    totalCount: Number(r[6]),
    sequenceStart: Number(r[7]),
  }));
}

/** One reelStop candidate the symbol search kept, with the award context needed
 *  to show its amount and reuse it downstream. */
export interface MatchedReelStop {
  values: number[];
  presentationId?: number;
  fgValues?: number[];
  amount: number;
  awardId: number;
}

/**
 * Scan a bet line's awards (any amount) for reelStop candidates that satisfy a
 * caller-supplied predicate — used by the reelStrip viewer's symbol search,
 * where "does symbol X show anywhere in reel i's visible window" can't be
 * expressed in SQL (it depends on the loaded reelStrip + weights). Reads up to
 * `perAwardCap` presentations per award, stops at `maxResults` total, reports
 * progress per award, and bails when `shouldStop` turns true (cancel).
 */
export async function findReelStopsMatching(
  h: DbHandle,
  facadeId: number,
  predicate: (values: number[], fgValues?: number[]) => boolean,
  opts?: {
    maxResults?: number;
    perAwardCap?: number;
    maxScannedCandidates?: number;
    onProgress?: (done: number, total: number, found: number) => void;
    shouldStop?: () => boolean;
  }
): Promise<{ results: MatchedReelStop[]; capped: boolean; scanCapped: boolean }> {
  const maxResults = opts?.maxResults ?? 100;
  const perAwardCap = opts?.perAwardCap ?? 500;
  const maxScannedCandidates = opts?.maxScannedCandidates ?? Infinity;
  const awards = await findAwardsByFacade(h, facadeId);
  const results: MatchedReelStop[] = [];
  let capped = false;
  let scannedCandidates = 0;
  let scanCapped = false;
  for (let i = 0; i < awards.length; i++) {
    if (opts?.shouldStop?.()) break;
    const award = awards[i];
    const remaining = maxScannedCandidates - scannedCandidates;
    if (remaining <= 0) {
      scanCapped = true;
      break;
    }
    const awardLimit = Math.min(perAwardCap, remaining, award.totalCount);
    // Read the award in bounded batches so a huge award (millions of
    // presentations) never loads into memory at once, and yield between
    // batches so the UI stays responsive and Cancel/Exit takes effect.
    const BATCH = 2000;
    for (let off = 0; off < awardLimit && !capped; off += BATCH) {
      if (opts?.shouldStop?.()) break;
      const n = Math.min(BATCH, awardLimit - off);
      const cands = await getReelStops(h, {
        ...award,
        sequenceStart: award.sequenceStart + off,
        totalCount: n,
      });
      for (const c of cands) {
        scannedCandidates++;
        if (predicate(c.values, c.fgValues)) {
          results.push({
            values: c.values,
            fgValues: c.fgValues,
            presentationId: c.presentationId,
            amount: award.amount,
            awardId: award.awardId,
          });
          if (results.length >= maxResults) {
            capped = true;
            break;
          }
        }
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    if (
      scannedCandidates >= maxScannedCandidates &&
      (i < awards.length - 1 || award.totalCount > awardLimit)
    ) {
      scanCapped = true;
    }
    opts?.onProgress?.(i + 1, awards.length, results.length);
    if (capped || scanCapped) break;
  }
  return { results, capped, scanCapped };
}

/** Parse a RngValues string like "36,28,14,4,31,0,0," into reel stops. */
function parseRng(value: unknown): number[] {
  return String(value ?? "")
    .split(",")
    .filter((s) => s !== "")
    .map((s) => Number(s));
}

/**
 * ReelStop candidates for an award. Each award owns a contiguous PresentationId
 * range [SequenceStart, SequenceStart+TotalCount-1], so this is a fast PK-range
 * read — no scan of the 5M-row table. Type 2 reconstructs each presentation's
 * RNG from the Segment table instead (see getSegmentReelStops).
 *
 * `limit` bounds how many presentations are read; pass null (the default) to
 * load every presentation in the award's range. Callers that just want a preview
 * pass a small number.
 */
export async function getReelStops(
  h: DbHandle,
  award: Award,
  limit: number | null = null,
  rngLen: RngLenFilter | null = null
): Promise<ReelStopCandidate[]> {
  if (h.type === "type2")
    return getSegmentReelStops(h, award, limit ?? award.totalCount, null, rngLen);
  const hi = award.sequenceStart + award.totalCount - 1;
  // SQLite treats a negative LIMIT as "no limit", so null → -1 loads the whole
  // award range.
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT PresentationId,RngValues FROM Presentation WHERE PresentationId BETWEEN ? AND ? LIMIT ?",
    [award.sequenceStart, hi, limit ?? -1]
  );
  return rows
    .map((r: any[]) => ({ presentationId: Number(r[0]), values: parseRng(r[1]) }))
    .filter((c: ReelStopCandidate) => rngLenOk(c.values.length, rngLen));
}

/**
 * ReelStop candidates for an award that match a positional pattern. `pattern`
 * is one constraint per reel position: a number the stop must equal, or null =
 * wildcard (any value). Scans the award's PresentationId range up to `scanCap`
 * rows and filters by the pattern in JS — RngValues is a comma string of
 * variable-width numbers, so a positional match is unreliable in SQL. The cap
 * bounds work since award ranges can be large.
 */
export async function findMatchingReelStops(
  h: DbHandle,
  award: Award,
  pattern: (number | null)[],
  scanCap = 2000,
  rngLen: RngLenFilter | null = null,
  advanced: AdvancedRule[] = []
): Promise<ReelStopCandidate[]> {
  if (h.type === "type2")
    return getSegmentReelStops(h, award, scanCap, pattern, rngLen, advanced);
  const hi = award.sequenceStart + award.totalCount - 1;
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT PresentationId,RngValues FROM Presentation WHERE PresentationId BETWEEN ? AND ? LIMIT ?",
    [award.sequenceStart, hi, scanCap]
  );
  const matches: ReelStopCandidate[] = [];
  for (const r of rows as any[][]) {
    const presentationId = Number(r[0]);
    const values = parseRng(r[1]);
    if (!rngLenOk(values.length, rngLen)) continue;
    if (!matchesPattern(values, pattern)) continue;
    if (advanced.length && !matchesAdvanced(values, advanced)) continue;
    matches.push({ values, presentationId });
  }
  return matches;
}

/**
 * Type 2 reelStop candidates. An award's presentations are the contiguous
 * PresentationId range [SequenceStart, SequenceStart+TotalCount-1]; each
 * presentation's RngValues live in the Segment table, possibly split across
 * SegmentIndex 1,2,… rows. This reads the first `maxPresentations` presentations
 * of that range in one indexed Segment scan, groups by presentation, and
 * concatenates each group's RngValues in SegmentIndex order to reconstruct the
 * full RNG. When `pattern` is set, only concatenated candidates matching it are
 * kept.
 */
async function getSegmentReelStops(
  h: DbHandle,
  award: Award,
  maxPresentations: number,
  pattern: (number | null)[] | null,
  rngLen: RngLenFilter | null = null,
  advanced: AdvancedRule[] = []
): Promise<ReelStopCandidate[]> {
  const start = award.sequenceStart;
  const rangeHi = start + award.totalCount - 1;
  // Bound the scan to the first N presentations (each has few segments), so the
  // display cap / scanCap translates into a small PresentationId sub-range.
  const hi = Math.min(rangeHi, start + maxPresentations - 1);
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT PresentationId,SegmentIndex,RngValues FROM Segment " +
      "WHERE PresentationId BETWEEN ? AND ? ORDER BY PresentationId,SegmentIndex",
    [start, hi]
  );
  // Group segments per presentation, preserving SegmentIndex order (the query
  // sorts by it), then concatenate each group's comma-separated RngValues.
  const byPid = new Map<number, string[]>();
  const fgByPid = new Map<number, string[]>();
  const order: number[] = [];
  for (const r of rows as any[][]) {
    const pid = Number(r[0]);
    let arr = byPid.get(pid);
    if (!arr) {
      arr = [];
      byPid.set(pid, arr);
      order.push(pid);
    }
    arr.push(String(r[2] ?? ""));
    if (Number(r[1]) >= 2) {
      let fa = fgByPid.get(pid);
      if (!fa) fgByPid.set(pid, (fa = []));
      fa.push(String(r[2] ?? ""));
    }
  }
  const out: ReelStopCandidate[] = [];
  for (const pid of order) {
    const values = parseRng(byPid.get(pid)!.join(","));
    if (!rngLenOk(values.length, rngLen)) continue;
    if (pattern && !matchesPattern(values, pattern)) continue;
    if (advanced.length && !matchesAdvanced(values, advanced)) continue;
    const fg = fgByPid.get(pid);
    out.push({
      values,
      presentationId: pid,
      fgValues: fg ? parseRng(fg.join(",")) : undefined,
    });
  }
  return out;
}

/**
 * The free-game RNG values for one presentation (HPP / Type 2). A presentation's
 * RNG is split across Segment rows: SegmentIndex 1 is the base game, 2+ is the
 * free-game continuation. This reads that presentation's segments with
 * SegmentIndex >= fromIndex (default 2) in SegmentIndex order and concatenates
 * their RngValues, returning the raw comma-separated string — the same shape the
 * free-game extractor would otherwise have pasted in by hand. Empty when the
 * presentation has no such segment (no free game was triggered) or the DB is not
 * Type 2.
 */
export async function getFreeGameRng(
  h: DbHandle,
  presentationId: number,
  fromIndex = 2
): Promise<string> {
  if (h.type !== "type2") return "";
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT RngValues FROM Segment WHERE PresentationId=? AND SegmentIndex>=? " +
      "ORDER BY SegmentIndex",
    [presentationId, fromIndex]
  );
  return rows
    .map((r: any[]) => String(r[0] ?? "").trim())
    .filter(Boolean)
    .join(",");
}

/** RNG data for a presentation entered directly in the free-game viewer.
 * Type 2 stores free-game continuation in SegmentIndex 2+; Type 1 stores the
 * complete RNG stream on Presentation, which the viewer's extractor parses. */
export async function getPresentationFreeGameRng(
  h: DbHandle,
  presentationId: number
): Promise<string> {
  if (h.type === "type2") return getFreeGameRng(h, presentationId);
  const { rows } = await h.sqlite3.execWithParams(
    h.db,
    "SELECT RngValues FROM Presentation WHERE PresentationId=?",
    [presentationId]
  );
  return rows.map((r: any[]) => String(r[0] ?? "").trim()).filter(Boolean).join(",");
}
