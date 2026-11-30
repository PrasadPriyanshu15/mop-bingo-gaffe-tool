"use client";

import { createPortal } from "react-dom";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  parseReelStrips,
  parseReelStripsJson,
  groupReelStripSets,
  type ReelStrip,
  type ReelStripSet,
} from "@/lib/parseReelStrips";
import type { DbHandle, Facade, MatchedReelStop } from "@/lib/db";
import { useCurrency } from "@/lib/CurrencyContext";
import {
  parsePattern,
  patternIsActive,
  parseRange,
  matchesPattern,
  matchesAdvanced,
  type AdvancedRule,
} from "@/lib/reelstop";

/** Height of one symbol block, in px — used for the grid + payline math. */
const CELL = 44;
/** Min width per reel column so symbol names stay legible in the narrow panel. */
const MIN_COL = 58;
/** How many first reelStop positions physically land on the slot grid. */
const SLOT_REELS = 5;
/** Threshold above which an RNG value is a "big value" — a SCAT / Empty_credit
 *  reveal that gets numbered 1st, 2nd, 3rd… The base-game preamble (~28-30
 *  one-to-three-digit reel stops) and the single-digit values sitting between
 *  reveals fall below this, so they are skipped automatically. "Above 4 digits"
 *  → any value with 5+ digits (|v| >= 10000). */
const BIG_VALUE_MIN = 10000;

export interface ReelStripHandle {
  /** Expand the viewer and land the first reels on these reelStop indices.
   *  `presentationId` (HPP / Type 2 candidates) lets FREE GAME auto-load that
   *  presentation's segment-2+ RNG into the free-game extractor. */
  openWithReelStops: (reelStops: number[], presentationId?: number) => void;
}

interface Props {
  /** Report whether a reelStrip .xml is loaded (enables the "slot" button). */
  onLoadedChange: (loaded: boolean) => void;
  /** Send the current offset-row positions to the DB amount search. */
  onSearch: (filter: string) => void;
  /** Current DB-search filters (reelStop pattern, RNG count, advanced rules) so
   *  the symbol search can narrow its candidates by them. */
  getDbFilters?: () => {
    pattern: string;
    maxRng: string;
    advanced: { pos: string; val: string }[];
  } | null;
  /** Open outcomes DB — lets FREE GAME pull segment-2+ RNG for HPP candidates,
   *  and powers the symbol search. */
  dbHandle: DbHandle | null;
  /** Bet lines from the open DB — the symbol search scopes to one of these. */
  facades: Facade[];
  /** Push a chosen reelStop into the main generated gaffe output (symbol-search
   *  results' "+" button). */
  onApply: (reelStops: number[]) => void;
  /** Report the set names of the loaded file (empty on failure) so the Config
   *  section can list them. */
  onSetsLoaded: (names: string[]) => void;
  /** Config values owned by the page so the Config section edits the same
   *  state: reelset position/range rules, grid rows, landing offset, RNG start. */
  setRules: { position: string; range: string }[];
  setSetRules: Dispatch<SetStateAction<{ position: string; range: string }[]>>;
  rows: number;
  setRows: Dispatch<SetStateAction<number>>;
  offset: number;
  setOffset: Dispatch<SetStateAction<number>>;
  slotStart: number;
  setSlotStart: Dispatch<SetStateAction<number>>;
  /** Slots inside the Config section where the main / free-game reelStrip file
   *  uploads are rendered (portaled). Inline fallback until the slot mounts. */
  uploadSlot?: HTMLElement | null;
  fgUploadSlot?: HTMLElement | null;
}

const wrap = (n: number, len: number) => ((n % len) + len) % len;

/** A reel symbol counts as a scatter when its name contains "SCAT" (any case),
 *  matching Scat / SCAT / SCATTER. */
const isScatter = (s: string) => s.toUpperCase().includes("SCAT");

/** A reel symbol counts as an empty-credit symbol when its name (letters only,
 *  case-insensitive) contains "EMPTYCREDIT" — so "Empty_credit", "EmptyCredit",
 *  "EMPTY_CREDIT" all match. */
const isEmptyCredit = (s: string) =>
  s.toUpperCase().replace(/[^A-Z]/g, "").includes("EMPTYCREDIT");

/**
 * Occurrence numbering for SCAT / Empty_credit symbols that runs *continuously
 * across all reels in order*: SCATs are numbered 1,2,3,… over reel 1, then
 * continue 4,5,… into reel 2, and so on; Empty_credit symbols carry their own
 * independent running counter. Cells that are neither symbol get null. Returns
 * one label array per reel (aligned to each reel's symbols) plus each reel's own
 * SCAT / Empty_credit totals for the footer.
 */
function sequenceLabels(reels: ReelStrip[]): {
  labels: (string | null)[][];
  totals: { scat: number; empty: number }[];
} {
  let scat = 0;
  let empty = 0;
  const labels: (string | null)[][] = [];
  const totals: { scat: number; empty: number }[] = [];
  for (const reel of reels) {
    let rScat = 0;
    let rEmpty = 0;
    const row = reel.symbols.map((s) => {
      if (isScatter(s)) {
        rScat++;
        return String(++scat);
      }
      if (isEmptyCredit(s)) {
        rEmpty++;
        return String(++empty);
      }
      return null;
    });
    labels.push(row);
    totals.push({ scat: rScat, empty: rEmpty });
  }
  return { labels, totals };
}

/**
 * Map an RNG value to the landing stop index for a reel.
 * - HPP (weighted .json): the RNG is 1-based (1..totalWeight) and wrapped into
 *   that range, then the symbol whose cumulative range (prevCum, cum] contains
 *   it is chosen — a value equal to a symbol's cumulative sum lands on the
 *   symbol that ends there (e.g. 131 → the stop ending at 131, not the next).
 * - APP (.xml, unweighted): direct positional wrap over the number of stops.
 */
function rngToIndex(rng: number, reel: ReelStrip): number {
  if (reel.cumWeights && reel.totalWeight) {
    const total = reel.totalWeight;
    const v = ((rng - 1) % total + total) % total + 1; // 1..total
    const cw = reel.cumWeights;
    for (let i = 0; i < cw.length; i++) if (v <= cw[i]) return i; // first cum >= v
    return cw.length - 1;
  }
  return wrap(rng, reel.symbols.length);
}

/** Where in a triggering presentation's full RNG the free-game reel stops begin:
 *  the base game + feature preamble runs ~30 values, so the free-game stops land
 *  around the 30th/31st/32nd element. We start scanning here for the first run. */
const FG_START_HINT = 29; // 0-based → the 30th element

/** Sentinel for the free-game search's symbol picker: match every scatter-type
 *  symbol (anything containing "Scat" — SCAT_FG, DScat, …) rather than one. */
const FG_ANY_SCAT = "__ANY_SCAT__";

/** How many symbol requirements the free-game search accepts in one spin. */
const MAX_FG_SYMS = 5;

/** A free-game search hit: the matched RNG plus the 1-based free-spin numbers
 *  (within the candidate) whose visible grid satisfied the searched symbols. */
interface FgMatch extends MatchedReelStop {
  spins: number[];
}

/**
 * Reconstruct the free-game spins from a candidate's full RNG value stream.
 * The free-game reel stops are 1–2 digit values (0–99); the base game and any
 * feature RNG precede them, so we scan from ~the 30th element for the first run
 * of 5 consecutive small values (a spin), then take every small value from there
 * on and chunk into groups of 5 (one spin = 5 reel stops). Long RNG numbers that
 * sit between spins are dropped, matching how the paste-box extractor resolves
 * free games. Returns [] when no such run exists (no free game was triggered).
 */
function freeSpinsFromRng(values: number[]): number[][] {
  let start = -1;
  for (let i = FG_START_HINT; i + 5 <= values.length; i++) {
    let run = true;
    for (let k = 0; k < 5; k++) {
      const v = values[i + k];
      if (!(v >= 0 && v <= 99)) {
        run = false;
        break;
      }
    }
    if (run) {
      start = i;
      break;
    }
  }
  if (start < 0) return [];
  const small = values.slice(start).filter((n) => n >= 0 && n <= 99);
  const spins: number[][] = [];
  for (let i = 0; i + 5 <= small.length; i += 5) spins.push(small.slice(i, i + 5));
  return spins;
}

const ReelStripViewer = forwardRef<ReelStripHandle, Props>(
  function ReelStripViewer(
    {
      onLoadedChange,
      onSearch,
      getDbFilters,
      dbHandle,
      facades,
      onApply,
      onSetsLoaded,
      setRules,
      setSetRules,
      rows,
      setRows,
      offset,
      setOffset,
      slotStart,
      setSlotStart,
      uploadSlot,
      fgUploadSlot,
    },
    ref
  ) {
    const inputRef = useRef<HTMLInputElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const colRefs = useRef<(HTMLDivElement | null)[]>([]);
    // Pending imperative scroll target, applied after render via slotSeq effect.
    // `undefined` at an index means "leave that reel where it is".
    const scrollTargetRef = useRef<(number | undefined)[] | null>(null);

    const { fmt } = useCurrency();
    const [open, setOpen] = useState(false);
    const [fileName, setFileName] = useState<string | null>(null);
    // All reelStrip sets parsed from the uploaded file (one file can hold
    // several sets of the same game), plus which one is active. `reels` below is
    // derived from the active set — the rest of the component works off `reels`.
    const [sets, setSets] = useState<ReelStripSet[] | null>(null);
    const [setIdx, setSetIdx] = useState(0);
    const [autoSetOpen, setAutoSetOpen] = useState(false);
    const reels = useMemo(
      () => (sets ? sets[setIdx]?.reels ?? null : null),
      [sets, setIdx]
    );
    const [error, setError] = useState<string | null>(null);
    // rows / offset / slotStart come from props (shared with the Config section).
    // slotStart: which position in the RNG stream the slot's reel stops start
    // from. The slot shows SLOT_REELS consecutive values beginning here (default
    // 0 = the start of the stream). Lets a candidate whose base-game stops are
    // preceded by preamble values in the RNG land the correct 5 values on the grid.
    // Index at the offset (landing) row, per reel.
    const [positions, setPositions] = useState<number[]>([]);
    // Raw RNG values (weighted strips), preserved so SEARCH matches the DB on
    // the real RNG rather than the cumulative-mapped stop index.
    const [rawValues, setRawValues] = useState<(number | undefined)[]>([]);
    const [slotSeq, setSlotSeq] = useState(0);
    // Which value in the RNG readout is flashing (a big-value index), and its
    // auto-clear timer. Set when a footer SCAT/Empty_credit count is clicked.
    const [flashIdx, setFlashIdx] = useState<number | null>(null);
    // Transient note shown by the readout when a click can't be satisfied
    // (no RNG loaded, or the Nth big value doesn't exist).
    const [flashMsg, setFlashMsg] = useState<string | null>(null);
    const flashTimer = useRef<number | undefined>(undefined);
    // One span per readout value, so a flashed value can be scrolled into view.
    const valSpanRefs = useRef<(HTMLSpanElement | null)[]>([]);

    // Free-game workflow -------------------------------------------------
    const fgInputRef = useRef<HTMLInputElement>(null);
    // Manual arm: enables FREE GAME even without 3+ scatters on the grid.
    const [freeGameArmed, setFreeGameArmed] = useState(false);
    // Whether the free-game section (upload + paste + results) is expanded.
    const [fgOpen, setFgOpen] = useState(false);
    // The uploaded free-game reel strips, grouped into sets exactly like the
    // main viewer's `sets`/`setIdx` (a file may carry several reel types —
    // reel1_A..reel5_A, reel1_B..reel5_B, …). `fgReels` below is derived from
    // the active set so the rest of the free-game code keeps working off a
    // flat reel list.
    const [fgReelSets, setFgReelSets] = useState<ReelStripSet[] | null>(null);
    const [fgReelSetIdx, setFgReelSetIdx] = useState(0);
    const [fgAutoSetOpen, setFgAutoSetOpen] = useState(false);
    const [fgSetRules, setFgSetRules] = useState<
      { position: string; range: string }[]
    >([]);
    const fgReels = useMemo(
      () => (fgReelSets ? fgReelSets[fgReelSetIdx]?.reels ?? null : null),
      [fgReelSets, fgReelSetIdx]
    );
    const [fgFileName, setFgFileName] = useState<string | null>(null);
    const [fgError, setFgError] = useState<string | null>(null);
    // Raw pasted number list (mixed reel stops + long RNG numbers). Auto-filled
    // from the loaded candidate's segment-2+ RNG when available, but freely
    // editable — clear it and paste custom data if the auto data is wrong.
    const [fgText, setFgText] = useState("");
    // PresentationId of the candidate loaded via `openWithReelStops` (HPP /
    // Type 2 only), so FREE GAME can pull that presentation's free-game RNG.
    const [fgPid, setFgPid] = useState<number | null>(null);
    // Status of an auto-load of segment-2+ RNG from the DB.
    const [fgAutoLoading, setFgAutoLoading] = useState(false);
    const [fgAutoNote, setFgAutoNote] = useState<string | null>(null);
    // Slot grid controls for the free-game viewer (mirrors the main viewer).
    const [fgRows, setFgRows] = useState(3);
    const [fgOffset, setFgOffset] = useState(1);

    // Custom (weighted-symbol) free-game layout — an alternative to the
    // default "5 consecutive 0-99 values = one spin" extractor, for games
    // whose free-game symbols are weighted (so the reelStop values aren't
    // plain small direct indices and need the same cumWeights mapping the
    // main viewer uses). Off by default; the existing default behaviour is
    // unchanged when this is off.
    const [fgCustomMode, setFgCustomMode] = useState(false);
    // 0-based index where the 1st free spin's interval starts/ends in the
    // pasted RNG stream (inclusive) — e.g. 17-34 = an 18-value spin interval.
    const [fgFeatureStart, setFgFeatureStart] = useState(0);
    const [fgFeatureEnd, setFgFeatureEnd] = useState(0);
    // 0-based index where the 5 reelStop values for the 1st spin start; later
    // spins reuse the same (featureEnd - featureStart + 1) interval.
    const [fgReelStopsStart, setFgReelStopsStart] = useState(0);
    // Per-spin reelStrip-set override (index into `fgReelSets`), for games
    // whose free spins progress through different reel types. Falls back to
    // `fgReelSetIdx` when a spin has no override.
    const [fgSpinReelIdx, setFgSpinReelIdx] = useState<number[]>([]);

    // Symbol search -----------------------------------------------------
    // Whether the symbol-search section is expanded.
    const [symOpen, setSymOpen] = useState(false);
    // Whether the symbol-search results list is expanded.
    const [symResultsOpen, setSymResultsOpen] = useState(true);
    // Result rows (by key) the user has expanded; rows start collapsed.
    const [symRowsOpen, setSymRowsOpen] = useState<Set<string>>(new Set());
    // Which game's reel strips the symbol search scans.
    const [symGame, setSymGame] = useState<"base" | "feature">("base");
    // Selected target symbol per reel (null = any). Length tracks reels.length.
    const [symSel, setSymSel] = useState<(string | null)[]>([]);
    // Exact symbol counts required across the whole visible slot grid.
    const [symAnywhereSyms, setSymAnywhereSyms] = useState<string[]>([""]);
    // Bet line (DB facadeId) the symbol search scopes to.
    const [symFacadeId, setSymFacadeId] = useState<number | null>(null);
    const [symSearching, setSymSearching] = useState(false);
    const [symError, setSymError] = useState<string | null>(null);
    const [symResults, setSymResults] = useState<
      (MatchedReelStop & { spins?: number[] })[] | null
    >(null);
    const [symCapped, setSymCapped] = useState(false);
    const [symScanCapped, setSymScanCapped] = useState(false);
    const [symProgress, setSymProgress] = useState<{
      done: number;
      total: number;
      found: number;
    } | null>(null);
    const [symCopied, setSymCopied] = useState<string | null>(null);
    const [symApplied, setSymApplied] = useState<string | null>(null);
    const [symUsedKey, setSymUsedKey] = useState<string | null>(null);
    const [symHighlightPos, setSymHighlightPos] = useState("");
    // Bumped on every new symbol search / cancel; a running scan bails when it
    // sees its id is stale.
    const symRunId = useRef(0);

    // Free-game symbol search -------------------------------------------
    // Scans the DB (a selected bet line) for RNG whose reconstructed free-game
    // spins show a set of chosen symbols together in one spin's visible grid.
    // Bet line (DB facadeId) this free-game search scopes to.
    const [fgSearchFacadeId, setFgSearchFacadeId] = useState<number | null>(null);
    // Two search shapes, user-selectable:
    //  • "count": the original — one symbol that must appear ≥ N times in a spin.
    //  • "set": up to MAX_FG_SYMS symbols that must all appear (each on its own
    //    cell) in a single spin.
    const [fgSearchMode, setFgSearchMode] = useState<
      "count" | "set" | "presentation"
    >("set");
    const [fgSearchPresentationId, setFgSearchPresentationId] = useState("");
    const [fgLookupLoadedId, setFgLookupLoadedId] = useState<number | null>(null);
    // Set mode: symbol requirements. Each entry is "" (unused), a symbol name,
    // or FG_ANY_SCAT (any scatter). Repeating a symbol requires that many cells.
    const [fgSearchSyms, setFgSearchSyms] = useState<string[]>([""]);
    // Count mode: one symbol and the minimum number of it a single spin must show.
    const [fgCountSym, setFgCountSym] = useState<string>("");
    const [fgCountN, setFgCountN] = useState(2);
    const [fgSearching, setFgSearching] = useState(false);
    // Free-game results: whole list open/closed, plus expanded rows (by index).
    const [fgResultsOpen, setFgResultsOpen] = useState(true);
    const [fgRowsOpen, setFgRowsOpen] = useState<Set<number>>(new Set());
    const [fgSearchError, setFgSearchError] = useState<string | null>(null);
    const [fgSearchResults, setFgSearchResults] = useState<FgMatch[] | null>(
      null
    );
    const [fgSearchCapped, setFgSearchCapped] = useState(false);
    const [fgSearchProgress, setFgSearchProgress] = useState<{
      done: number;
      total: number;
      found: number;
    } | null>(null);
    // Bumped on every new free-game search / cancel; a running scan bails when
    // it sees its id is stale.
    const fgSearchRunId = useRef(0);

    // Default the symbol-search bet line to the first facade once the DB opens.
    useEffect(() => {
      if (symFacadeId == null && facades.length > 0)
        setSymFacadeId(facades[0].facadeId);
    }, [facades, symFacadeId]);

    // Same default for the free-game search's bet line.
    useEffect(() => {
      if (fgSearchFacadeId == null && facades.length > 0)
        setFgSearchFacadeId(facades[0].facadeId);
    }, [facades, fgSearchFacadeId]);

    // Distinct symbols across the loaded free-game reels, for the search dropdown.
    const fgSymOptions = useMemo(
      () =>
        Array.from(new Set((fgReels ?? []).flatMap((r) => r.symbols))).sort(
          (a, b) => a.localeCompare(b)
        ),
      [fgReels]
    );

    // Whether the loaded free-game reels contain any scatter-type symbol, so the
    // "Any scatter" search option (which aggregates SCAT_FG + DScat + …) shows.
    const fgHasScatter = useMemo(
      () => fgSymOptions.some((s) => isScatter(s)),
      [fgSymOptions]
    );

    // When the free-game reel file loads (or changes), drop any picked symbols
    // no longer in the file and seed one useful default when nothing valid is
    // left ("Any scatter" if the strips carry a scatter, else the first symbol).
    useEffect(() => {
      if (fgSymOptions.length === 0) return;
      setFgSearchSyms((prev) => {
        const cleaned = prev.map((s) =>
          s === FG_ANY_SCAT
            ? fgHasScatter
              ? s
              : ""
            : s && fgSymOptions.includes(s)
            ? s
            : ""
        );
        if (!cleaned.some((s) => s))
          cleaned[0] = fgHasScatter ? FG_ANY_SCAT : fgSymOptions[0];
        return cleaned.length ? cleaned : [""];
      });
      // Count mode's single symbol: keep a valid pick, else default like above.
      setFgCountSym((prev) => {
        if (prev === FG_ANY_SCAT) return fgHasScatter ? prev : fgSymOptions[0];
        if (prev && fgSymOptions.includes(prev)) return prev;
        return fgHasScatter ? FG_ANY_SCAT : fgSymOptions[0];
      });
    }, [fgSymOptions, fgHasScatter]);

    // Slot editors for the up-to-5 symbol requirements.
    function setFgSlot(i: number, value: string) {
      setFgSearchSyms((prev) => prev.map((s, j) => (j === i ? value : s)));
    }
    function addFgSlot() {
      setFgSearchSyms((prev) =>
        prev.length < MAX_FG_SYMS ? [...prev, ""] : prev
      );
    }
    function removeFgSlot(i: number) {
      setFgSearchSyms((prev) =>
        prev.length > 1 ? prev.filter((_, j) => j !== i) : prev
      );
    }

    // Distinct symbols per reel, for the dropdowns (sorted for scanning).
    const symSrcReels = symGame === "feature" ? fgReels : reels;
    const symOptions = useMemo(
      () =>
        (symSrcReels ?? []).map((r) =>
          Array.from(new Set(r.symbols)).sort((a, b) => a.localeCompare(b))
        ),
      [symSrcReels]
    );
    const symAnywhereOptions = useMemo(
      () =>
        Array.from(
          new Set((symSrcReels ?? []).flatMap((r) => r.symbols))
        ).sort((a, b) => a.localeCompare(b)),
      [symSrcReels]
    );

    // Occurrence number for each SCAT / Empty_credit cell, numbered continuously
    // across all reels (reel 1: 1..n, reel 2 continues n+1..), shown as a small
    // badge beside the symbol so a landing scatter/empty-credit is identifiable
    // ("the 3rd SCAT"). Also yields each reel's own SCAT/Empty_credit totals for
    // the footer. Recomputed only when reels change.
    const { labels: seqLabels, totals: seqTotals } = useMemo(
      () => sequenceLabels(reels ?? []),
      [reels]
    );

    // Landing strip index shown in each slot column. The RNG value feeding
    // column i is rawValues[slotStart + i], so `slotStart` shifts which slice
    // of the stream lands on the grid (default 0 = the first values). Falls
    // back to the reel's own manual position when no RNG value covers it (fresh
    // upload, or a start position past the end of the stream).
    const slotLandings = useMemo(() => {
      if (!reels) return [] as number[];
      return reels.map((r, i) => {
        const rng = rawValues[slotStart + i];
        return rng != null ? rngToIndex(rng, r) : positions[i] ?? 0;
      });
    }, [reels, rawValues, slotStart, positions]);

    // Count scatter symbols visible in the slot area (rows × all reels). The
    // visible cell at row k of reel i is the strip index landing at `offset`
    // shifted up by k — the same window the scroll math (below) renders.
    const scatterCount = useMemo(() => {
      if (!reels) return 0;
      let count = 0;
      reels.forEach((r, i) => {
        const L = r.symbols.length;
        const landing = slotLandings[i] ?? 0;
        for (let k = 0; k < rows; k++) {
          if (isScatter(r.symbols[wrap(landing - offset + k, L)])) count++;
        }
      });
      return count;
    }, [reels, slotLandings, offset, rows]);

    const canFreeGame = freeGameArmed || scatterCount >= 3;

    // Every number in the pasted/loaded box, in order, unfiltered — the raw
    // RNG stream. The default extractor below filters this to 0–99 values;
    // custom mode (weighted symbols) slices it directly by position instead.
    const fgNumsAll = useMemo(
      () => fgText.split(/[^0-9]+/).filter(Boolean).map(Number),
      [fgText]
    );

    // Split the pasted list into free-spin sets: keep only 1–2 digit numbers
    // (0–99 reel stops), drop the long RNG numbers, then chunk into groups of 5.
    const fgSets = useMemo(() => {
      const small = fgNumsAll.filter((n) => n <= 99);
      const sets: number[][] = [];
      for (let i = 0; i + 5 <= small.length; i += 5) sets.push(small.slice(i, i + 5));
      return sets;
    }, [fgNumsAll]);

    // Custom mode: chunk the raw stream into fixed-size spin intervals keyed
    // off the two user-given positions. The 1st spin runs
    // [featureStart, featureEnd] inclusive (interval length = end-start+1);
    // later spins reuse that same interval, both for the shown values and for
    // where that spin's reelStops begin.
    const fgInterval = fgFeatureEnd - fgFeatureStart + 1;
    const fgCustomSpins = useMemo(() => {
      if (!fgCustomMode || fgInterval <= 0 || fgFeatureStart < 0) return [];
      const count = Math.max(
        0,
        Math.floor((fgNumsAll.length - fgFeatureStart) / fgInterval)
      );
      const out: { values: number[]; reelStopsStart: number }[] = [];
      for (let i = 0; i < count; i++) {
        const s = fgFeatureStart + i * fgInterval;
        out.push({
          values: fgNumsAll.slice(s, s + fgInterval),
          reelStopsStart: fgReelStopsStart + i * fgInterval,
        });
      }
      return out;
    }, [fgCustomMode, fgNumsAll, fgFeatureStart, fgInterval, fgReelStopsStart]);

    function getMatchingFgSetIndex(values: number[]): number | null {
      if (!fgReelSets) return null;
      for (let i = 0; i < fgReelSets.length; i++) {
        const rule = fgSetRules[i];
        if (!rule?.position.trim() || !rule.range.trim()) continue;
        const position = Number(rule.position);
        const range = rule.range.match(/^(\d+)\s*-\s*(\d+)$/);
        if (!Number.isInteger(position) || position < 0 || !range) continue;
        const value = values[position];
        if (value == null) continue;
        const first = Number(range[1]);
        const second = Number(range[2]);
        if (value >= Math.min(first, second) && value <= Math.max(first, second))
          return i;
      }
      return null;
    }

    // Feature-game spins for a DB candidate, each with its landing index per
    // reel and the reel strips it reads. Default extractor, or — with the
    // custom weighted/advanced mapping on — the viewer's interval/start
    // parameters and per-spin set rules. Shared by both feature searches.
    function featureSpinTests(
      values: number[],
      fgValues: number[] | undefined,
      baseReels: ReelStrip[]
    ): { l: number[]; rs: ReelStrip[] }[] {
      if (fgCustomMode) {
        const nums = fgValues ?? values;
        const interval = fgFeatureEnd - fgFeatureStart + 1;
        if (interval <= 0 || fgFeatureStart < 0) return [];
        const out: { l: number[]; rs: ReelStrip[] }[] = [];
        const count = Math.max(
          0,
          Math.floor((nums.length - fgFeatureStart) / interval)
        );
        for (let i = 0; i < count; i++) {
          const s0 = fgFeatureStart + i * interval;
          const stops = fgReelStopsStart + i * interval;
          const setI =
            getMatchingFgSetIndex(nums.slice(s0, s0 + interval)) ??
            fgReelSetIdx;
          const rs = fgReelSets?.[setI]?.reels ?? baseReels;
          out.push({
            rs,
            l: rs.map((r, j) => rngToIndex(nums[stops + j] ?? 0, r)),
          });
        }
        return out;
      }
      return freeSpinsFromRng(values).map((spin) => ({
        rs: baseReels,
        l: baseReels.map((_, j) => spin[j] ?? 0),
      }));
    }

    // Parse the Config-section DB-search filters (reelStop pattern, RNG count,
    // advanced rules) into a candidate check, or an error message.
    function buildDbFilterCheck():
      | { pass: (values: number[]) => boolean }
      | { error: string } {
      const dbFilters = getDbFilters?.() ?? null;
      const pat = parsePattern(dbFilters?.pattern ?? "");
      const patActive = patternIsActive(pat);
      const advRules: AdvancedRule[] = [];
      for (const r of dbFilters?.advanced ?? []) {
        const pos = parseRange(r.pos);
        const val = parseRange(r.val);
        if (r.pos.trim() === "" && r.val.trim() === "") continue;
        if (!pos || !val)
          return {
            error:
              "Advanced filter: position and value must each be a number or a range like 20-30.",
          };
        advRules.push({ pos, val });
      }
      let lenMin: number | null = null;
      let lenMax: number | null = null;
      const lenStr = (dbFilters?.maxRng ?? "").trim();
      if (lenStr !== "") {
        const m = lenStr.match(/^(\d+)\s*-\s*(\d+)$/);
        if (m) {
          lenMin = Math.min(Number(m[1]), Number(m[2]));
          lenMax = Math.max(Number(m[1]), Number(m[2]));
        } else if (/^\d+$/.test(lenStr)) {
          lenMax = Number(lenStr);
        } else {
          return {
            error: "RNG count must be a positive number or range like 100-300.",
          };
        }
      }
      return {
        pass: (values) =>
          (lenMin == null || values.length >= lenMin) &&
          (lenMax == null || values.length <= lenMax) &&
          (!patActive || matchesPattern(values, pat)) &&
          matchesAdvanced(values, advRules),
      };
    }

    async function handleFgFile(file: File) {
      setFgError(null);
      try {
        const text = await file.text();
        const isJson = file.name.toLowerCase().endsWith(".json");
        // In default mode the free-game stops are a direct 0-based position
        // into each reel's symbol list, so any weights parsed from a JSON
        // file are ignored there; custom mode (below) uses them via the same
        // cumWeights mapping the main viewer applies.
        const parsed = isJson ? parseReelStripsJson(text) : parseReelStrips(text);
        // A file may hold several reel types (reel1_A..reel5_A, reel1_B..,
        // …) — group them exactly like the main viewer and let the user pick
        // the active one (and, in custom mode, override it per spin).
        const grouped = groupReelStripSets(parsed);
        setFgReelSets(grouped);
        setFgReelSetIdx(0);
        setFgSetRules(grouped.map(() => ({ position: "", range: "" })));
        setFgSpinReelIdx([]);
        setFgFileName(file.name);
      } catch (e) {
        setFgReelSets(null);
        setFgReelSetIdx(0);
        setFgSetRules([]);
        setFgFileName(null);
        setFgError(
          e instanceof Error
            ? e.message
            : "Failed to parse the free-game reel file (.xml / .json)."
        );
      }
    }

    // Pull this presentation's free-game RNG (segment index 2+) from the DB and
    // drop it into the paste box. `force` overwrites whatever is there; without
    // it, existing text (a manual paste or a previous auto-load) is left alone.
    async function autoFillFreeGame(force = false) {
      if (!dbHandle || fgPid == null) return;
      if (!force && fgText.trim() !== "") return;
      setFgAutoLoading(true);
      setFgAutoNote(null);
      try {
        const db = await import("@/lib/db");
        const rng = await db.getFreeGameRng(dbHandle, fgPid);
        if (rng.trim() === "") {
          setFgAutoNote(
            `No free-game segment (index 2+) for P#${fgPid} — paste data manually.`
          );
        } else {
          setFgText(rng);
          setFgAutoNote(`Loaded free-game RNG from P#${fgPid}, segment 2+.`);
        }
      } catch (e) {
        setFgAutoNote(
          e instanceof Error
            ? `Free-game auto-load failed: ${e.message}`
            : "Free-game auto-load failed — paste data manually."
        );
      } finally {
        setFgAutoLoading(false);
      }
    }

    // Open the free-game extractor and, for HPP candidates, auto-load the
    // segment-2+ RNG (only when the box is empty, so manual edits are kept).
    function openFreeGame() {
      setFgOpen(true);
      if (fgPid != null && fgText.trim() === "") void autoFillFreeGame();
    }

    // Symbol search: scan the selected bet line's RNG candidates and keep those
    // whose reel i shows the chosen symbol anywhere in its visible window (the
    // current rows × offset the grid renders), for every reel that has a choice.
    // The RNG value still drives the landing (offset) row; the match just looks
    // across the whole visible window rather than only that row.
    async function runSymbolSearch(anywhereSymbols?: string[]) {
      if (!dbHandle) return;
      const feature = symGame === "feature";
      const srcReels = feature ? fgReels : reels;
      if (!srcReels) {
        setSymError(
          feature
            ? "Load the free-game reel file above first."
            : "Load a reel file first."
        );
        return;
      }
      if (symFacadeId == null) {
        setSymError("Select a bet line to search.");
        return;
      }
      if (feature && fgCustomMode && (fgFeatureEnd < fgFeatureStart || fgFeatureStart < 0)) {
        setSymError(
          "Custom feature mapping: “Feature ends at” must be ≥ “Feature starts from”."
        );
        return;
      }
      const wanted = srcReels.map((_, i) => symSel[i] ?? null);
      const exactCounts = anywhereSymbols ? new Map<string, number>() : null;
      for (const symbol of anywhereSymbols ?? []) {
        if (symbol) exactCounts?.set(symbol, (exactCounts.get(symbol) ?? 0) + 1);
      }
      if (exactCounts ? exactCounts.size === 0 : !wanted.some((s) => s != null)) {
        setSymError("Choose at least one symbol in the dropdowns below the grid.");
        return;
      }

      // Snapshot the grid window so the predicate is stable for this run.
      // `start` mirrors the grid's "RNG start (slot)": reel i reads the RNG
      // value at values[start + i], so pointing the slot window at a feature
      // segment (later in the stream) searches that feature's landings, not the
      // base game's first values.
      const win = feature
        ? { rows: fgRows, offset: fgOffset, start: 0 }
        : { rows, offset, start: slotStart };

      // Honor the DB-search filters (reelStop pattern, RNG count, advanced
      // rules). When they're all empty this stays a no-op.
      const filterCheck = buildDbFilterCheck();
      if ("error" in filterCheck) {
        setSymError(filterCheck.error);
        return;
      }
      const passesDbFilters = filterCheck.pass;

      // Spins to test for a candidate, each with the landing index per reel
      // and the reel strips that spin reads. Base game: one spin (the
      // candidate's own set rule). Feature game: default extractor, or — when
      // the custom weighted/advanced mapping is on — the same interval/start
      // parameters and per-spin set rules the free-game viewer uses.
      type SpinTest = { l: (number | undefined)[]; rs: ReelStrip[] };
      const spinsOf = (values: number[], fgValues?: number[]): SpinTest[] => {
        if (!feature) {
          const rs =
            sets?.[getMatchingSetIndex(values) ?? setIdx]?.reels ?? srcReels;
          return [
            {
              rs,
              l: rs.map((r, i) => {
                const rng = values[win.start + i];
                return rng == null ? undefined : rngToIndex(rng, r);
              }),
            },
          ];
        }
        return featureSpinTests(values, fgValues, srcReels);
      };

      const spinOk = (
        landings: (number | undefined)[],
        rs: ReelStrip[]
      ): boolean => {
        if (exactCounts) {
          const counts = new Map<string, number>();
          let scatTotal = 0;
          for (let i = 0; i < rs.length; i++) {
            const landing = landings[i];
            if (landing == null) return false;
            const reel = rs[i];
            for (let k = 0; k < win.rows; k++) {
              const symbol =
                reel.symbols[
                  wrap(landing - win.offset + k, reel.symbols.length)
                ];
              counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
              if (isScatter(symbol)) scatTotal++;
            }
          }
          return Array.from(exactCounts).every(
            ([symbol, count]) =>
              (symbol === FG_ANY_SCAT
                ? scatTotal
                : counts.get(symbol) ?? 0) === count
          );
        }
        for (let i = 0; i < rs.length; i++) {
          const want = wanted[i];
          if (!want) continue;
          const p = landings[i];
          if (p == null) return false;
          const reel = rs[i];
          const L = reel.symbols.length;
          let found = false;
          for (let k = 0; k < win.rows; k++) {
            const cell = reel.symbols[wrap(p - win.offset + k, L)];
            if (want === FG_ANY_SCAT ? isScatter(cell) : cell === want) {
              found = true;
              break;
            }
          }
          if (!found) return false;
        }
        return true;
      };

      // 1-based spin numbers that satisfy the search (base game: just [1]).
      const matchingSpins = (
        values: number[],
        fgValues?: number[]
      ): number[] => {
        const hits: number[] = [];
        spinsOf(values, fgValues).forEach(({ l, rs }, si) => {
          if (spinOk(l, rs)) hits.push(si + 1);
        });
        return hits;
      };

      const predicate = (values: number[], fgValues?: number[]): boolean =>
        passesDbFilters(values) && matchingSpins(values, fgValues).length > 0;

      const myId = ++symRunId.current;
      const stale = () => symRunId.current !== myId;
      setSymSearching(true);
      setSymError(null);
      setSymResults(null);
      setSymResultsOpen(true);
      setSymRowsOpen(new Set());
      setSymUsedKey(null);
      setSymCapped(false);
      setSymScanCapped(false);
      setSymProgress({ done: 0, total: 0, found: 0 });
      try {
        const db = await import("@/lib/db");
        const { results, capped, scanCapped } = await db.findReelStopsMatching(
          dbHandle,
          symFacadeId,
          predicate,
          {
            maxResults: 100,
            // Scan every presentation of every award — no per-award or total cap.
            perAwardCap: Infinity,
            onProgress: (done, total, found) => {
              if (!stale()) setSymProgress({ done, total, found });
            },
            shouldStop: stale,
          }
        );
        if (stale()) return;
        setSymResults(
          feature
            ? results.map((m) => ({
                ...m,
                spins: matchingSpins(m.values, m.fgValues),
              }))
            : results
        );
        setSymCapped(capped);
        setSymScanCapped(scanCapped);
      } catch (e) {
        if (!stale())
          setSymError(e instanceof Error ? e.message : "Symbol search failed.");
      } finally {
        if (!stale()) {
          setSymSearching(false);
          setSymProgress(null);
        }
      }
    }

    function cancelSymbolSearch() {
      symRunId.current++;
      setSymSearching(false);
      setSymProgress(null);
    }

    // Free-game symbol search: scan the selected bet line's RNG candidates,
    // reconstruct each one's free-game spins, and keep those where any single
    // spin shows at least `fgSearchCount` of the chosen symbol in its visible
    // grid (fgRows × fgOffset). Needs the free-game reel file loaded to resolve
    // stop indices → symbols.
    async function runFgSearch() {
      if (!dbHandle) {
        setFgSearchError("Open the outcomes DB (panel 5) to search.");
        return;
      }
      if (fgSearchMode === "presentation") {
        const presentationId = Number(fgSearchPresentationId);
        if (
          !fgSearchPresentationId.trim() ||
          !Number.isSafeInteger(presentationId) ||
          presentationId < 0
        ) {
          setFgSearchError("Enter a valid non-negative presentation ID.");
          return;
        }
        setFgSearching(true);
        setFgSearchError(null);
        setFgSearchResults(null);
        setFgSearchProgress(null);
        setFgAutoNote(null);
        setFgLookupLoadedId(null);
        try {
          const db = await import("@/lib/db");
          const rng = await db.getPresentationFreeGameRng(
            dbHandle,
            presentationId
          );
          if (rng.trim() === "") {
            setFgText("");
            setFgPid(null);
            setFgAutoNote(
              `No free-game RNG found for presentation P#${presentationId}.`
            );
          } else {
            setFgText(rng);
            setFgPid(dbHandle.type === "type2" ? presentationId : null);
            setFgLookupLoadedId(presentationId);
            setFgAutoNote(
              `Loaded presentation P#${presentationId} into the extractor.`
            );
          }
        } catch (e) {
          setFgSearchError(
            e instanceof Error
              ? e.message
              : "Presentation lookup failed."
          );
        } finally {
          setFgSearching(false);
        }
        return;
      }
      if (!fgReels) {
        setFgSearchError("Load the free-game reel file above first.");
        return;
      }
      if (fgSearchFacadeId == null) {
        setFgSearchError("Select a bet line to search.");
        return;
      }
      const matcherFor = (s: string) =>
        s === FG_ANY_SCAT
          ? (x: string) => isScatter(x)
          : (x: string) => x === s;

      // Build the per-spin predicate for the active mode.
      let spinMatches: (cells: string[]) => boolean;
      if (fgSearchMode === "count") {
        // Original mode: one symbol, ≥ N occurrences in a single spin's grid.
        if (!fgCountSym) {
          setFgSearchError("Choose a free-game symbol to search for.");
          return;
        }
        const need = Math.max(1, Math.floor(fgCountN || 1));
        const match = matcherFor(fgCountSym);
        spinMatches = (cells) =>
          cells.reduce((n, c) => n + (match(c) ? 1 : 0), 0) >= need;
      } else {
        // Set mode: exact counts. Each picked symbol must appear in a single
        // spin exactly as many times as it was selected (DScat + SCAT_FG +
        // SCAT_FG ⇒ exactly 1 DScat and exactly 2 SCAT_FG). Unselected symbols
        // are unconstrained.
        const wanted = fgSearchSyms.filter((s) => s);
        if (wanted.length === 0) {
          setFgSearchError(
            "Choose at least one free-game symbol to search for."
          );
          return;
        }
        const reqCounts = new Map<string, number>();
        for (const s of wanted) reqCounts.set(s, (reqCounts.get(s) ?? 0) + 1);
        const reqs = Array.from(reqCounts.entries()).map(([sel, count]) => ({
          match: matcherFor(sel),
          count,
        }));
        spinMatches = (cells) =>
          reqs.every(
            ({ match, count }) =>
              cells.reduce((n, c) => n + (match(c) ? 1 : 0), 0) === count
          );
      }

      if (fgCustomMode && (fgFeatureEnd < fgFeatureStart || fgFeatureStart < 0)) {
        setFgSearchError(
          "Custom feature mapping: “Feature ends at” must be ≥ “Feature starts from”."
        );
        return;
      }
      const filterCheck = buildDbFilterCheck();
      if ("error" in filterCheck) {
        setFgSearchError(filterCheck.error);
        return;
      }
      const passesDbFilters = filterCheck.pass;
      const reelsFg = fgReels;
      // Snapshot the grid window so the predicate is stable for this run.
      const win = { rows: fgRows, offset: fgOffset };

      // Symbols visible in one spin's grid (all reels × the offset window).
      const spinCells = (t: { l: number[]; rs: ReelStrip[] }): string[] => {
        const cells: string[] = [];
        for (let j = 0; j < t.rs.length; j++) {
          const reel = t.rs[j];
          const L = reel.symbols.length;
          const landing = t.l[j] ?? 0;
          for (let k = 0; k < win.rows; k++)
            cells.push(reel.symbols[wrap(landing - win.offset + k, L)]);
        }
        return cells;
      };

      // 1-based numbers of the candidate's free spins that satisfy the search.
      // Empty ⇒ candidate doesn't match.
      const matchingSpins = (
        values: number[],
        fgValues?: number[]
      ): number[] => {
        const hits: number[] = [];
        featureSpinTests(values, fgValues, reelsFg).forEach((t, si) => {
          if (spinMatches(spinCells(t))) hits.push(si + 1);
        });
        return hits;
      };

      const predicate = (values: number[], fgValues?: number[]): boolean =>
        passesDbFilters(values) && matchingSpins(values, fgValues).length > 0;

      const myId = ++fgSearchRunId.current;
      const stale = () => fgSearchRunId.current !== myId;
      setFgSearching(true);
      setFgResultsOpen(true);
      setFgRowsOpen(new Set());
      setFgSearchError(null);
      setFgSearchResults(null);
      setFgSearchCapped(false);
      setFgSearchProgress({ done: 0, total: 0, found: 0 });
      try {
        const db = await import("@/lib/db");
        const { results, capped } = await db.findReelStopsMatching(
          dbHandle,
          fgSearchFacadeId,
          predicate,
          {
            maxResults: 100,
            onProgress: (done, total, found) => {
              if (!stale()) setFgSearchProgress({ done, total, found });
            },
            shouldStop: stale,
          }
        );
        if (stale()) return;
        // Tag each hit with the free-spin number(s) where the match was seen.
        setFgSearchResults(
          results.map((m) => ({
            ...m,
            spins: matchingSpins(m.values, m.fgValues),
          }))
        );
        setFgSearchCapped(capped);
      } catch (e) {
        if (!stale())
          setFgSearchError(
            e instanceof Error ? e.message : "Free-game search failed."
          );
      } finally {
        if (!stale()) {
          setFgSearching(false);
          setFgSearchProgress(null);
        }
      }
    }

    function cancelFgSearch() {
      fgSearchRunId.current++;
      setFgSearching(false);
      setFgSearchProgress(null);
    }

    async function copySym(text: string, rowKey?: string) {
      if (rowKey != null) setSymUsedKey(rowKey);
      try {
        await navigator.clipboard.writeText(text);
        setSymCopied(text);
        setTimeout(() => setSymCopied(null), 1200);
      } catch {
        /* ignore */
      }
    }

    function applySym(rs: number[], text: string, rowKey?: string) {
      if (rowKey != null) setSymUsedKey(rowKey);
      onApply(rs);
      setSymApplied(text);
      setTimeout(() => setSymApplied(null), 1200);
    }

    // Apply a requested imperative scroll once the columns are in the DOM.
    useEffect(() => {
      const target = scrollTargetRef.current;
      if (!target || !reels) return;
      scrollTargetRef.current = null;
      reels.forEach((r, i) => {
        const el = colRefs.current[i];
        if (!el) return;
        const t = target[i];
        if (t == null) return; // this reel is not being landed this time
        const L = r.symbols.length;
        // Strip is rendered 3× (see below); land on the middle copy so there is
        // room to scroll either way.
        el.scrollTop = (L + wrap(t, L) - offset) * CELL;
      });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [slotSeq]);

    function requestScroll(pos: (number | undefined)[]) {
      scrollTargetRef.current = pos;
      setSlotSeq((s) => s + 1);
    }

    async function handleFile(file: File) {
      setError(null);
      try {
        const text = await file.text();
        const isJson = file.name.toLowerCase().endsWith(".json");
        const parsed = isJson
          ? parseReelStripsJson(text)
          : parseReelStrips(text);
        // A file may hold several reelStrip sets of the same game; load the
        // first and let the user switch sets from the selector.
        const grouped = groupReelStripSets(parsed);
        const first = grouped[0].reels;
        const pos = first.map(() => 0);
        setSets(grouped);
        setSetIdx(0);
        setSetRules(grouped.map(() => ({ position: "", range: "" })));
        setPositions(pos);
        setRawValues(first.map(() => undefined));
        setSlotStart(0);
        setFileName(file.name);
        setOpen(true);
        onLoadedChange(true);
        onSetsLoaded(grouped.map((s, i) => s.name || `Set ${i + 1}`));
        requestScroll(pos);
        // A new strip changes the symbol set — clear any symbol search state.
        setSymSel(first.map(() => null));
        setSymAnywhereSyms([""]);
        setSymResults(null);
        setSymError(null);
        setSymProgress(null);
      } catch (e) {
        setSets(null);
        setSetIdx(0);
        setSetRules([]);
        setPositions([]);
        setRawValues([]);
        onLoadedChange(false);
        onSetsLoaded([]);
        setError(
          e instanceof Error
            ? e.message
            : "Failed to parse the reelStrip file (.xml / .json)."
        );
      }
    }

    // Switch the active reelStrip set: reset the grid landing and any symbol
    // search state to match the newly selected set's reels.
    function selectSet(idx: number) {
      if (!sets || idx === setIdx || !sets[idx]) return;
      const r = sets[idx].reels;
      const pos = r.map(() => 0);
      setSetIdx(idx);
      setPositions(pos);
      setRawValues(r.map(() => undefined));
      requestScroll(pos);
      setSymSel(r.map(() => null));
      setSymAnywhereSyms([""]);
      setSymResults(null);
      setSymError(null);
      setSymProgress(null);
    }

    function getMatchingSetIndex(reelStops: number[]): number | null {
      if (!sets) return null;
      for (let i = 0; i < sets.length; i++) {
        const rule = setRules[i];
        if (!rule?.position.trim() || !rule.range.trim()) continue;
        const position = Number(rule.position);
        const range = rule.range.match(/^(\d+)\s*-\s*(\d+)$/);
        if (!Number.isInteger(position) || position < 0 || !range) continue;
        const value = reelStops[position];
        if (value == null) continue;
        const first = Number(range[1]);
        const second = Number(range[2]);
        if (value >= Math.min(first, second) && value <= Math.max(first, second))
          return i;
      }
      return null;
    }

    // Land an RNG candidate on the slot grid. Shared by the imperative handle
    // (used by the DB finders' "slot" buttons) and the symbol-search results.
    function loadReelStops(reelStops: number[], presentationId?: number) {
      const matchedSetIdx = getMatchingSetIndex(reelStops);
      const targetSetIdx = matchedSetIdx ?? setIdx;
      const targetReels = sets?.[targetSetIdx]?.reels ?? reels;
      if (!targetReels) return;
      if (matchedSetIdx != null && matchedSetIdx !== setIdx) {
        setSetIdx(matchedSetIdx);
        // Keep the searched results and chosen symbols when slotting a
        // candidate; only drop a per-reel choice the new set's reel lacks.
        setSymSel((prev) =>
          targetReels.map((r, i) =>
            prev[i] && r.symbols.includes(prev[i]!) ? prev[i] : null
          )
        );
      }
      // A fresh candidate: remember its presentation for FREE GAME auto-load
      // and clear any previous free-game paste/notes so it re-fills cleanly.
      setFgPid(presentationId ?? null);
      setFgText("");
      setFgAutoNote(null);
      setFgOpen(false);
      // Carry the FULL candidate into the viewer (every reelStop value), so
      // the readout and SEARCH reflect all reels — not just the first 5.
      // Each RNG value is mapped to a landing stop index: cumulative weights
      // for HPP (.json) strips, direct positional wrap for APP (.xml).
      const pos = reelStops.map((v, i) =>
        targetReels[i] ? rngToIndex(v ?? 0, targetReels[i]) : v
      );
      setOpen(true);
      setPositions(pos);
      // Keep the current RNG-start window — it persists across candidates and
      // resets only when a new reelStrip file is loaded.
      // Preserve the raw RNG values so SEARCH can send them for HPP strips.
      setRawValues(reelStops.slice());
      // Only the first SLOT_REELS reels physically land on the slot grid; the
      // remaining values stay in `positions` (leave those reels untouched).
      // Honour the persisted RNG-start window: column i lands on the value at
      // reelStops[slotStart + i], not the 1:1 position.
      requestScroll(
        targetReels.map((r, i) => {
          if (i >= SLOT_REELS) return undefined;
          const rng = reelStops[slotStart + i];
          return rng != null ? rngToIndex(rng, r) : undefined;
        })
      );
      requestAnimationFrame(() =>
        panelRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        })
      );
    }

    useImperativeHandle(ref, () => ({
      openWithReelStops: loadReelStops,
    }));

    // Read back which strip index sits on the offset row after a manual scroll.
    function onReelScroll(i: number) {
      const el = colRefs.current[i];
      if (!el || !reels) return;
      const L = reels[i].symbols.length;
      const raw = Math.round(el.scrollTop / CELL);
      const idx = wrap(raw + offset, L);
      setPositions((prev) =>
        prev[i] === idx ? prev : prev.map((v, j) => (j === i ? idx : v))
      );
      // For weighted strips a manually chosen stop no longer maps to the loaded
      // RNG, so make SEARCH use a representative raw value: the stop's own
      // cumulative sum (its upper boundary), which maps back to this stop under
      // the 1-based (prevCum, cum] rule.
      const reel = reels[i];
      if (reel.cumWeights) {
        const rngRep = reel.cumWeights[idx];
        setRawValues((prev) =>
          prev[i] === rngRep ? prev : prev.map((v, j) => (j === i ? rngRep : v))
        );
      }
    }

    function changeRows(v: number) {
      const n = Math.max(1, Math.min(50, Math.floor(v || 1)));
      setRows(n);
      if (offset > n - 1) {
        setOffset(n - 1);
        requestScroll(positions);
      }
    }

    function changeOffset(v: number) {
      setOffset(v);
      // Keep the same reelStop values landing on the new offset row.
      requestScroll(positions);
    }

    // Move the slot's RNG window: land the SLOT_REELS values starting at the new
    // position on the grid. Keep the start independent of the currently loaded
    // stream so it can be set before a full RNG candidate is loaded.
    function changeSlotStart(v: number) {
      setSlotStart(Math.max(0, Math.floor(Number.isFinite(v) ? v : 0)));
    }

    // The Config section can change rows / offset without going through
    // changeRows / changeOffset, so re-land the grid when either moves.
    useEffect(() => {
      if (!reels) return;
      requestScroll(positions);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [rows, offset]);

    // Re-land the grid whenever the RNG window moves.
    useEffect(() => {
      if (!reels) return;
      requestScroll(
        slotLandings.map((v, i) => (i < SLOT_REELS ? v : undefined))
      );
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [slotStart]);

    // SEARCH sends every reel position to the DB amount search — not just the
    // first 5 that land on the slot grid. For HPP (weighted) strips the DB is
    // matched against raw RNG values, so send those instead of the stop index.
    const weighted = !!reels?.some((r) => r.cumWeights);
    const filterStr = (
      weighted
        ? reels!.map((_, i) => rawValues[i] ?? positions[i])
        : positions
    ).join(",");

    // The RNG stream shown in the readout: the loaded candidate's real RNG value
    // per position when available (so the big SCAT/Empty_credit reveals are
    // visible), else the manually scrolled stop index.
    const rngStream = useMemo(
      () => positions.map((p, i) => rawValues[i] ?? p),
      [positions, rawValues]
    );
    // Stream indices of the "big" values — the reveals numbered 1st, 2nd, 3rd…
    // in order from the start of the RNG. Everything below BIG_VALUE_MIN (the
    // preamble and single-digit fillers) is skipped.
    const bigIndices = useMemo(() => {
      const out: number[] = [];
      rngStream.forEach((v, i) => {
        if (typeof v === "number" && Math.abs(v) >= BIG_VALUE_MIN) out.push(i);
      });
      return out;
    }, [rngStream]);

    // Flash the Nth big value (1-based) in the readout for 3s and scroll it into
    // view. `n` is a footer SCAT / Empty_credit count, e.g. "20 Empty_credit" →
    // the 20th big value from the start of the RNG.
    function flashBigValue(n: number) {
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
      const idx = bigIndices[n - 1];
      if (idx == null) {
        // Nothing to highlight — tell the user why (no RNG loaded, or the
        // strip has more of this symbol than the RNG has big values).
        setFlashIdx(null);
        setFlashMsg(
          bigIndices.length === 0
            ? "No big RNG values in the readout — load a result (a search “slot” button) first."
            : `No #${n} big value — this RNG has only ${bigIndices.length}.`
        );
        flashTimer.current = window.setTimeout(() => setFlashMsg(null), 3000);
        return;
      }
      setFlashMsg(null);
      setFlashIdx(idx);
      requestAnimationFrame(() =>
        valSpanRefs.current[idx]?.scrollIntoView({
          behavior: "smooth",
          inline: "center",
          block: "nearest",
        })
      );
      flashTimer.current = window.setTimeout(() => setFlashIdx(null), 3000);
    }

    // Clear the flash timer if the component unmounts mid-flash.
    useEffect(
      () => () => {
        if (flashTimer.current) window.clearTimeout(flashTimer.current);
      },
      []
    );

    const mainUpload = (
      <div className="upload-row">
        <button
          type="button"
          className="btn"
          onClick={() => inputRef.current?.click()}
        >
          Choose reelStrip .xml / .json…
        </button>
        <input
          ref={inputRef}
          type="file"
          accept=".xml,.json,text/xml,application/xml,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = "";
          }}
        />
        {fileName && <span className="loaded-name">{fileName}</span>}
      </div>
    );
    const fgUpload = (
      <div className="upload-row">
        <button
          type="button"
          className="btn"
          onClick={() => fgInputRef.current?.click()}
        >
          Choose free-game reels .xml / .json…
        </button>
        <input
          ref={fgInputRef}
          type="file"
          accept=".xml,.json,text/xml,application/xml,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFgFile(f);
            e.target.value = "";
          }}
        />
        {fgFileName && <span className="loaded-name">{fgFileName}</span>}
      </div>
    );

    const mainGridUi = reels && (
      <div className="db-controls">
        <div className="db-field">
          <span className="db-label">Reels (columns)</span>
          <div className="db-amount">{reels.length}</div>
        </div>
        <label className="db-field">
          <span className="db-label">Rows</span>
          <input
            className="select reelstrip-rows"
            type="number"
            min={1}
            max={50}
            value={rows}
            onChange={(e) => changeRows(Number(e.target.value))}
          />
        </label>
        <label className="db-field">
          <span className="db-label">Offset (landing row)</span>
          <select
            className="select"
            value={offset}
            onChange={(e) => changeOffset(Number(e.target.value))}
          >
            {Array.from({ length: rows }, (_, i) => i).map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        </label>
        <label className="db-field">
          <span className="db-label">RNG start (slot)</span>
          <input
            className="select reelstrip-rows"
            type="number"
            min={0}
            value={slotStart}
            onChange={(e) => changeSlotStart(Number(e.target.value))}
            title="Which position in the RNG the slot's reel stops start from (default 0). The grid shows the values beginning at this position (e.g. 1 = start from the 2nd RNG value)."
          />
        </label>
      </div>
    );

    const mainAdvUi = sets && sets.length > 1 && (
      <>
                <div className="reelset-advanced">
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => setAutoSetOpen((value) => !value)}
                    aria-expanded={autoSetOpen}
                  >
                    {autoSetOpen ? "▾" : "▸"} Advanced reelStrip mapping
                  </button>
                  {autoSetOpen && (
                    <div className="reelset-rules">
                      {sets.map((s, i) => (
                        <div className="reelset-rule" key={i}>
                          <strong className="reelset-rule-name">
                            {s.name || `Set ${i + 1}`}
                          </strong>
                          <label className="db-field">
                            <span className="db-label">Position (0-based)</span>
                            <input
                              className="select reelstrip-rows"
                              type="number"
                              min={0}
                              value={setRules[i]?.position ?? ""}
                              onChange={(e) =>
                                setSetRules((prev) =>
                                  prev.map((rule, j) =>
                                    j === i
                                      ? { ...rule, position: e.target.value }
                                      : rule
                                  )
                                )
                              }
                            />
                          </label>
                          <label className="db-field">
                            <span className="db-label">RNG range</span>
                            <input
                              className="select db-search"
                              type="text"
                              placeholder="e.g. 100-200"
                              value={setRules[i]?.range ?? ""}
                              onChange={(e) =>
                                setSetRules((prev) =>
                                  prev.map((rule, j) =>
                                    j === i
                                      ? { ...rule, range: e.target.value }
                                      : rule
                                  )
                                )
                              }
                            />
                          </label>
                        </div>
                      ))}
                      <p className="muted small">
                        On slot, the first matching range selects its reelStrip set.
                        No match keeps the current selection.
                      </p>
                    </div>
                  )}
                </div>
      </>
    );

    const fgConfigUi = fgReels && (
      <>
                        <div className="db-controls">
                          <div className="db-field">
                            <span className="db-label">Reels (columns)</span>
                            <div className="db-amount">{fgReels.length}</div>
                          </div>
                          <label className="db-field">
                            <span className="db-label">Rows</span>
                            <input
                              className="select reelstrip-rows"
                              type="number"
                              min={1}
                              max={50}
                              value={fgRows}
                              onChange={(e) => {
                                const n = Math.max(
                                  1,
                                  Math.min(50, Math.floor(Number(e.target.value) || 1))
                                );
                                setFgRows(n);
                                if (fgOffset > n - 1) setFgOffset(n - 1);
                              }}
                            />
                          </label>
                          <label className="db-field">
                            <span className="db-label">Offset (landing row)</span>
                            <select
                              className="select"
                              value={fgOffset}
                              onChange={(e) => setFgOffset(Number(e.target.value))}
                            >
                              {Array.from({ length: fgRows }, (_, i) => i).map(
                                (i) => (
                                  <option key={i} value={i}>
                                    {i}
                                  </option>
                                )
                              )}
                            </select>
                          </label>
                        </div>
                    {fgReels && (
                      <label
                        className="free-game-arm"
                        title="For games whose free-game symbols are weighted (not plain 0-99 direct stops). Uses the same cumulative-weight mapping as the main reelStrip viewer, driven by a feature interval and a reelStops position instead of auto-detected 5-value runs."
                      >
                        <input
                          type="checkbox"
                          checked={fgCustomMode}
                          onChange={(e) => setFgCustomMode(e.target.checked)}
                        />
                        Custom (weighted symbols)
                      </label>
                    )}
        {(fgCustomMode || fgSets.length > 0) && (
          <>
            {fgCustomMode && (
              <>
                            <div className="db-controls">
                              <label className="db-field">
                                <span className="db-label">
                                  Feature starts from
                                </span>
                                <input
                                  className="select reelstrip-rows"
                                  type="number"
                                  min={0}
                                  value={fgFeatureStart}
                                  onChange={(e) =>
                                    setFgFeatureStart(
                                      Math.max(0, Math.floor(Number(e.target.value) || 0))
                                    )
                                  }
                                  title="0-based position in the pasted RNG where the 1st free spin's interval starts"
                                />
                              </label>
                              <label className="db-field">
                                <span className="db-label">
                                  Feature ends at
                                </span>
                                <input
                                  className="select reelstrip-rows"
                                  type="number"
                                  min={0}
                                  value={fgFeatureEnd}
                                  onChange={(e) =>
                                    setFgFeatureEnd(
                                      Math.max(0, Math.floor(Number(e.target.value) || 0))
                                    )
                                  }
                                  title="0-based position (inclusive) where the 1st free spin's interval ends — sets the interval length reused for every later spin"
                                />
                              </label>
                              <label className="db-field">
                                <span className="db-label">
                                  reelStops starts from
                                </span>
                                <input
                                  className="select reelstrip-rows"
                                  type="number"
                                  min={0}
                                  value={fgReelStopsStart}
                                  onChange={(e) =>
                                    setFgReelStopsStart(
                                      Math.max(0, Math.floor(Number(e.target.value) || 0))
                                    )
                                  }
                                  title="0-based position in the pasted RNG where the 1st spin's reelStops (consecutive values, one per reel) start"
                                />
                              </label>
                            </div>
                            {fgReelSets && fgReelSets.length > 1 && (
                              <div className="reelset-advanced">
                                <button
                                  type="button"
                                  className="btn btn-small"
                                  onClick={() =>
                                    setFgAutoSetOpen((value) => !value)
                                  }
                                  aria-expanded={fgAutoSetOpen}
                                >
                                  {fgAutoSetOpen ? "▾" : "▸"} Advanced reelStrip mapping
                                </button>
                                {fgAutoSetOpen && (
                                  <div className="reelset-rules">
                                    {fgReelSets.map((set, i) => (
                                      <div className="reelset-rule" key={i}>
                                        <strong className="reelset-rule-name">
                                          {set.name || `Set ${i + 1}`}
                                        </strong>
                                        <label className="db-field">
                                          <span className="db-label">
                                            Position (0-based)
                                          </span>
                                          <input
                                            className="select reelstrip-rows"
                                            type="number"
                                            min={0}
                                            value={fgSetRules[i]?.position ?? ""}
                                            onChange={(e) =>
                                              setFgSetRules((prev) =>
                                                prev.map((rule, j) =>
                                                  j === i
                                                    ? { ...rule, position: e.target.value }
                                                    : rule
                                                )
                                              )
                                            }
                                          />
                                        </label>
                                        <label className="db-field">
                                          <span className="db-label">RNG range</span>
                                          <input
                                            className="select db-search"
                                            type="text"
                                            placeholder="e.g. 100-200"
                                            value={fgSetRules[i]?.range ?? ""}
                                            onChange={(e) =>
                                              setFgSetRules((prev) =>
                                                prev.map((rule, j) =>
                                                  j === i
                                                    ? { ...rule, range: e.target.value }
                                                    : rule
                                                )
                                              )
                                            }
                                          />
                                        </label>
                                      </div>
                                    ))}
                                    <p className="muted small">
                                      For each spin, the first matching range at
                                      the given position in its feature interval
                                      selects the reelStrip set. No match uses
                                      the selected default set.
                                    </p>
                                  </div>
                                )}
                              </div>
                            )}
              </>
            )}
          </>
        )}
      </>
    );

    return (
      <div className="panel" ref={panelRef}>
        {uploadSlot && createPortal(<>{mainUpload}{mainGridUi}{mainAdvUi}</>, uploadSlot)}
        {fgUploadSlot && createPortal(<>{fgUpload}{fgConfigUi}</>, fgUploadSlot)}
        <button
          type="button"
          className="panel-title panel-title-toggle"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span>{open ? "▾" : "▸"} reelStrip viewer</span>
          <span className="muted small">slot grid</span>
        </button>

        {open && (
          <div className="reelstrip">
            {error && <p className="error">{error}</p>}

            {sets && sets.length > 1 && (
              <>
                <div className="db-controls">
                  <label className="db-field db-field-grow">
                    <span className="db-label">
                      reelStrip set ({sets.length} in file)
                    </span>
                    <select
                      className="select"
                      value={setIdx}
                      onChange={(e) => selectSet(Number(e.target.value))}
                    >
                      {sets.map((s, i) => (
                        <option key={i} value={i}>
                          {s.name ? s.name : `Set ${i + 1}`} — {s.reels.length}{" "}
                          reels
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </>
            )}

            {reels && (
              <>
                <div className="reelstrip-scroll">
                  <div
                    className="reelstrip-inner"
                    style={{ minWidth: reels.length * MIN_COL }}
                  >
                    <div className="reelstrip-head">
                      {reels.map((r, i) => (
                        <div key={i} className="reelstrip-head-cell">
                          {r.name}
                        </div>
                      ))}
                    </div>

                    <div className="reel-strips" style={{ height: rows * CELL }}>
                      <div
                        className="reel-payline"
                        style={{ top: offset * CELL, height: CELL }}
                      />
                      {reels.map((r, i) => (
                        <div
                          key={i}
                          className="reel-col"
                          style={{ height: rows * CELL }}
                          ref={(el) => {
                            colRefs.current[i] = el;
                          }}
                          onScroll={() => onReelScroll(i)}
                        >
                          {[0, 1, 2].map((copy) =>
                            r.symbols.map((s, j) => {
                              const landed =
                                copy === 1 && j === slotLandings[i];
                              const seq = seqLabels[i]?.[j] ?? null;
                              // A numbered SCAT / Empty_credit cell is clickable:
                              // it flashes the same-numbered big value in the RNG
                              // readout (the #20 Empty_credit → the 20th big value).
                              const seqNum = seq ? Number(seq) : null;
                              return (
                                <div
                                  key={copy * r.symbols.length + j}
                                  className={
                                    "reel-cell" +
                                    (landed ? " landed" : "") +
                                    (seqNum != null ? " reel-cell-seq" : "")
                                  }
                                  style={{ height: CELL }}
                                  role={seqNum != null ? "button" : undefined}
                                  onClick={
                                    seqNum != null
                                      ? () => flashBigValue(seqNum)
                                      : undefined
                                  }
                                  title={
                                    seqNum != null
                                      ? `${s} — ${
                                          isScatter(s) ? "SCAT" : "Empty_credit"
                                        } #${seq} — click to flash the ${seq}th big RNG value (of ${
                                          bigIndices.length
                                        })`
                                      : s
                                  }
                                >
                                  {s}
                                  {seq && (
                                    <span
                                      className="reel-seq"
                                      title={`${
                                        isScatter(s) ? "SCAT" : "Empty_credit"
                                      } #${seq} (numbered across all reels)`}
                                    >
                                      {seq}
                                    </span>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      ))}
                    </div>

                    {seqTotals.some((t) => t.scat > 0 || t.empty > 0) && (
                      <div className="reelstrip-foot">
                        {reels.map((_, i) => {
                          const t = seqTotals[i] ?? { scat: 0, empty: 0 };
                          return (
                            <div key={i} className="reelstrip-foot-cell">
                              {t.scat > 0 && (
                                <button
                                  type="button"
                                  className="reel-foot-tag reel-foot-scat"
                                  onClick={() => flashBigValue(t.scat)}
                                  title={`${t.scat} SCAT symbol${
                                    t.scat === 1 ? "" : "s"
                                  } in this reel — click to flash the ${
                                    t.scat
                                  }th big RNG value (of ${bigIndices.length})`}
                                >
                                  SCAT {t.scat}
                                </button>
                              )}
                              {t.empty > 0 && (
                                <button
                                  type="button"
                                  className="reel-foot-tag reel-foot-empty"
                                  onClick={() => flashBigValue(t.empty)}
                                  title={`${t.empty} Empty_credit symbol${
                                    t.empty === 1 ? "" : "s"
                                  } in this reel — click to flash the ${
                                    t.empty
                                  }th big RNG value (of ${bigIndices.length})`}
                                >
                                  Empty {t.empty}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="sym-search">
                  <button
                    type="button"
                    className="panel-title panel-title-toggle sym-search-toggle"
                    onClick={() => setSymOpen((v) => !v)}
                    aria-expanded={symOpen}
                  >
                    <span>
                      {symOpen ? "▾" : "▸"} Search by symbol — matches anywhere
                      in the visible grid ({rows} row{rows === 1 ? "" : "s"})
                      {sets && sets.length > 1 && (
                        <>
                          {" "}
                          · set:{" "}
                          <strong>
                            {sets[setIdx]?.name || `Set ${setIdx + 1}`}
                          </strong>
                        </>
                      )}
                    </span>
                  </button>

                  {symOpen && (
                  <>
                  <div
                    className="sym-game-toggle"
                    role="group"
                    aria-label="Game to search"
                    style={{ display: "flex", gap: 6, margin: "8px 0" }}
                  >
                    {(["base", "feature"] as const).map((g) => (
                      <button
                        key={g}
                        type="button"
                        className={
                          "btn btn-small" + (symGame === g ? " active" : "")
                        }
                        aria-pressed={symGame === g}
                        style={
                          symGame === g
                            ? {
                                fontWeight: 700,
                                outline: "2px solid currentColor",
                              }
                            : undefined
                        }
                        disabled={symSearching}
                        onClick={() => {
                          if (symGame === g) return;
                          setSymGame(g);
                          setSymSel([]);
                          setSymAnywhereSyms([""]);
                          setSymResults(null);
                          setSymError(null);
                        }}
                      >
                        {g === "base" ? "Base game" : "Feature game"}
                      </button>
                    ))}
                  </div>
                  {symGame === "feature" && !fgReels && (
                    <p className="muted small">
                      Load the free-game reel strips (Free-game section) to
                      search the feature game.
                    </p>
                  )}
                  <div className="sym-dropdowns">
                    {(symSrcReels ?? []).map((r, i) => (
                      <label key={i} className="db-field">
                        <span className="db-label">{r.name}</span>
                        <select
                          className="select"
                          value={symSel[i] ?? ""}
                          onChange={(e) => {
                            const v = e.target.value || null;
                            setSymSel((prev) => {
                              const next = (symSrcReels ?? []).map(
                                (_, j) => prev[j] ?? null
                              );
                              next[i] = v;
                              return next;
                            });
                          }}
                        >
                          <option value="">(any)</option>
                          {symOptions[i]?.some((x) => isScatter(x)) && (
                            <option value={FG_ANY_SCAT}>Any scatter</option>
                          )}
                          {symOptions[i]?.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>

                  <div className="sym-search-controls">
                    <label className="db-field db-field-grow">
                      <span className="db-label">Facade (bet line)</span>
                      <select
                        className="select"
                        value={symFacadeId ?? ""}
                        onChange={(e) =>
                          setSymFacadeId(
                            e.target.value ? Number(e.target.value) : null
                          )
                        }
                      >
                        {facades.map((f) => (
                          <option key={f.facadeId} value={f.facadeId}>
                            {f.facadeKey}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void runSymbolSearch()}
                      disabled={symSearching}
                      title="Find RNG whose reels show the selected symbols anywhere in the visible grid (any amount, this bet line)"
                    >
                      {symSearching ? "Searching…" : "Search symbols"}
                    </button>
                    {symSearching && (
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={cancelSymbolSearch}
                      >
                        Cancel
                      </button>
                    )}
                    {(symSel.some((s) => s) ||
                      symAnywhereSyms.some((s) => s) ||
                      symResults) && (
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => {
                          setSymSel([]);
                          setSymAnywhereSyms([""]);
                          setSymResults(null);
                          setSymError(null);
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>

                  <p className="muted small">
                    {symGame === "feature" ? (
                      <>
                        Scans the feature-game reels: a candidate matches when
                        any single free spin shows the symbols (exact counts
                        within that one spin, never summed across spins) in
                        the feature grid ({fgRows} row{fgRows === 1 ? "" : "s"}).
                      </>
                    ) : (
                      <>
                        Scans the active set (
                        <strong>
                          {sets && sets.length > 1
                            ? sets[setIdx]?.name || `Set ${setIdx + 1}`
                            : "loaded reels"}
                        </strong>
                        ) reading each reel from RNG start {slotStart}.
                      </>
                    )}
                  </p>

                  <div className="sym-anywhere-search">
                    <span className="db-label">
                      Search exact symbol counts across any reel
                    </span>
                    <div className="fg-sym-slots">
                      {symAnywhereSyms.map((symbol, i) => (
                        <div key={i} className="fg-sym-slot">
                          <select
                            className="select"
                            value={symbol}
                            aria-label={`Symbol requirement ${i + 1}`}
                            onChange={(e) =>
                              setSymAnywhereSyms((prev) =>
                                prev.map((value, j) =>
                                  j === i ? e.target.value : value
                                )
                              )
                            }
                          >
                            <option value="">Choose symbol</option>
                            {symAnywhereOptions.some((x) => isScatter(x)) && (
                              <option value={FG_ANY_SCAT}>
                                Any scatter (SCAT, DScat, …)
                              </option>
                            )}
                            {symAnywhereOptions.map((option) => (
                              <option key={option} value={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                          {symAnywhereSyms.length > 1 && (
                            <button
                              type="button"
                              className="btn btn-small fg-sym-del"
                              onClick={() =>
                                setSymAnywhereSyms((prev) =>
                                  prev.filter((_, j) => j !== i)
                                )
                              }
                              title="Remove this symbol requirement"
                            >
                              ×
                            </button>
                          )}
                        </div>
                      ))}
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() =>
                          setSymAnywhereSyms((prev) => [...prev, ""])
                        }
                        title="Add another exact symbol requirement"
                      >
                        + symbol
                      </button>
                    </div>
                    <div className="sym-search-controls">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void runSymbolSearch(symAnywhereSyms)}
                        disabled={symSearching}
                        title="Find RNG with these exact symbol counts across the visible slot grid"
                      >
                        {symSearching ? "Searching…" : "Search anywhere"}
                      </button>
                    </div>
                    <p className="muted small">
                      Repeating a symbol requires exactly that many in the
                      visible grid; other symbols are unrestricted.
                    </p>
                  </div>

                  {symProgress && (
                    <p className="muted small">
                      Scanned {symProgress.done} / {symProgress.total} awards ·{" "}
                      {symProgress.found} found…
                    </p>
                  )}
                  {symError && <p className="error">{symError}</p>}

                  {symResults &&
                    (symResults.length === 0 ? (
                      <p className="muted small">
                        No RNG in this bet line shows those symbols in the
                        visible grid.
                      </p>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="panel-title panel-title-toggle"
                          onClick={() => setSymResultsOpen((v) => !v)}
                          aria-expanded={symResultsOpen}
                        >
                          <span>
                            {symResultsOpen ? "▾" : "▸"} Results —{" "}
                            {symResults.length} match
                            {symResults.length === 1 ? "" : "es"}
                            {symCapped ? " (first 100)" : ""}
                            {symScanCapped && " (scan limit reached)"}
                          </span>
                        </button>
                        {symResultsOpen && (
                        <>
                        <div className="rng-pos-bar">
                          <button
                            type="button"
                            className="btn btn-small"
                            onClick={() =>
                              setSymRowsOpen(
                                symRowsOpen.size > 0
                                  ? new Set()
                                  : new Set(
                                      symResults.map(
                                        (m, i) =>
                                          `${m.awardId}:${
                                            m.presentationId ?? "none"
                                          }:${i}`
                                      )
                                    )
                              )
                            }
                          >
                            {symRowsOpen.size > 0 ? "Collapse all" : "Expand all"}
                          </button>
                          <label htmlFor="sym-rng-pos-input">
                            Highlight RNG position
                          </label>
                          <input
                            id="sym-rng-pos-input"
                            type="number"
                            min={0}
                            inputMode="numeric"
                            placeholder="0-based index"
                            value={symHighlightPos}
                            onChange={(e) =>
                              setSymHighlightPos(e.target.value)
                            }
                            className="rng-pos-input"
                          />
                          {symHighlightPos.trim() !== "" && (
                            <button
                              type="button"
                              className="rng-pos-clear"
                              onClick={() => setSymHighlightPos("")}
                              title="Clear highlight"
                            >
                              clear
                            </button>
                          )}
                        </div>
                        <div className="reelstop-list">
                          {symResults.map((m, i) => {
                            const text = `[${m.values.join(",")}]`;
                            const rowKey = `${m.awardId}:${
                              m.presentationId ?? "none"
                            }:${i}`;
                            const highlightPos =
                              symHighlightPos.trim() === ""
                                ? -1
                                : Number.parseInt(symHighlightPos, 10);
                            const rowOpen = symRowsOpen.has(rowKey);
                            return (
                              <div
                                key={i}
                                className={
                                  "reelstop sym-result" +
                                  (symUsedKey === rowKey ? " used" : "")
                                }
                              >
                                <div className="sym-result-meta">
                                  <button
                                    type="button"
                                    className="reelstop-btn"
                                    aria-expanded={rowOpen}
                                    title={rowOpen ? "Collapse" : "Expand"}
                                    onClick={() =>
                                      setSymRowsOpen((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(rowKey)) next.delete(rowKey);
                                        else next.add(rowKey);
                                        return next;
                                      })
                                    }
                                  >
                                    {rowOpen ? "▾" : "▸"}
                                  </button>
                                  <span
                                    className="reelstop-pid"
                                    title="Award amount"
                                  >
                                    amt {fmt(m.amount)}
                                  </span>
                                  <span
                                    className="reelstop-pid"
                                    title="AwardId"
                                  >
                                    A#{m.awardId}
                                  </span>
                                  {m.presentationId != null && (
                                    <span
                                      className="reelstop-pid"
                                      title="PresentationId"
                                    >
                                      P#{m.presentationId}
                                    </span>
                                  )}
                                  {m.spins && m.spins.length > 0 && (
                                    <span
                                      className="reelstop-pid"
                                      title="Free spin number(s) showing the match"
                                    >
                                      FS {m.spins.join(",")}
                                    </span>
                                  )}
                                </div>
                                {rowOpen && (
                                <>
                                <span className="reelstop-vals" title={text}>
                                  [
                                  {m.values.map((value, position) => (
                                    <span key={position}>
                                      {position > 0 ? "," : ""}
                                      {position === highlightPos ? (
                                        <span className="reelstop-val-hl">
                                          {value}
                                        </span>
                                      ) : (
                                        value
                                      )}
                                    </span>
                                  ))}
                                  ]
                                </span>
                                <button
                                  type="button"
                                  className="reelstop-btn reelstop-apply"
                                  onClick={() =>
                                    applySym(m.values, text, rowKey)
                                  }
                                  title="Use in gaffe result"
                                >
                                  {symApplied === text ? "✓" : "+"}
                                </button>
                                <button
                                  type="button"
                                  className="reelstop-btn"
                                  onClick={() => void copySym(text, rowKey)}
                                  title="Copy reelStops"
                                >
                                  {symCopied === text ? "✓" : "copy"}
                                </button>
                                <button
                                  type="button"
                                  className="reelstop-btn reelstop-slot"
                                  onClick={() => {
                                    setSymUsedKey(rowKey);
                                    loadReelStops(m.values, m.presentationId)
                                  }}
                                  title="Land this RNG on the slot grid above"
                                >
                                  slot
                                </button>
                                </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                        </>
                        )}
                      </>
                    ))}
                  </>
                  )}
                </div>

                <div className="reelstrip-result">
                  <div className="db-field">
                    <span className="db-label">
                      reelStop @ offset (all reels)
                    </span>
                    <code className="result-val rng-readout">
                      [
                      {rngStream.map((v, i) => (
                        <span
                          key={i}
                          ref={(el) => {
                            valSpanRefs.current[i] = el;
                          }}
                          className={
                            "rng-val" + (flashIdx === i ? " flash" : "")
                          }
                        >
                          {v}
                          {i < rngStream.length - 1 ? ", " : ""}
                        </span>
                      ))}
                      ]
                    </code>
                    <span className="muted small">
                      {bigIndices.length} big RNG value
                      {bigIndices.length === 1 ? "" : "s"} (&gt; 4 digits) — click
                      a SCAT / Empty count below to flash the matching one
                      {flashMsg && (
                        <>
                          {" · "}
                          <strong className="rng-flash-msg">{flashMsg}</strong>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="reelstrip-actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onSearch(filterStr)}
                      title="Copy these positions into the DB amount search filter and search"
                    >
                      SEARCH
                    </button>
                    <button
                      type="button"
                      className={"btn" + (canFreeGame ? " free-game-armed" : "")}
                      disabled={!canFreeGame}
                      onClick={openFreeGame}
                      title={
                        canFreeGame
                          ? "Open the free-game symbol extractor"
                          : "Land 3+ scatters on the grid, or arm manually, to enable"
                      }
                    >
                      FREE GAME
                    </button>
                    <label className="free-game-arm" title="Enable FREE GAME without 3+ scatters">
                      <input
                        type="checkbox"
                        checked={freeGameArmed}
                        onChange={(e) => setFreeGameArmed(e.target.checked)}
                      />
                      arm
                    </label>
                  </div>
                </div>

                <p className="muted small">
                  Scatters in view: {scatterCount}
                  {scatterCount >= 3 ? " — FREE GAME triggered" : ""}
                </p>

                {fgOpen && (
                  <div className="free-game">
                    <div className="panel-title">
                      Free game — symbol extractor
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => setFgOpen(false)}
                      >
                        Close
                      </button>
                    </div>

                    {fgPid != null && (
                      <div className="upload-row">
                        <button
                          type="button"
                          className="btn btn-small"
                          disabled={fgAutoLoading}
                          onClick={() => void autoFillFreeGame(true)}
                          title="Reload this presentation's segment-2+ RNG (overwrites the box)"
                        >
                          {fgAutoLoading
                            ? "Loading…"
                            : "Auto-load segment 2+ RNG"}
                        </button>
                        <span className="reelstop-pid" title="PresentationId">
                          P#{fgPid}
                        </span>
                        {fgAutoNote && fgSearchMode !== "presentation" && (
                          <span className="muted small">{fgAutoNote}</span>
                        )}
                      </div>
                    )}

                    {fgError && <p className="error">{fgError}</p>}

                    {fgReelSets && fgReelSets.length > 1 && (
                      <div className="db-controls">
                        <label className="db-field db-field-grow">
                          <span className="db-label">
                            Free-game reelStrip set ({fgReelSets.length} in
                            file)
                          </span>
                          <select
                            className="select"
                            value={fgReelSetIdx}
                            onChange={(e) =>
                              setFgReelSetIdx(Number(e.target.value))
                            }
                          >
                            {fgReelSets.map((s, i) => (
                              <option key={i} value={i}>
                                {s.name ? s.name : `Set ${i + 1}`} —{" "}
                                {s.reels.length} reels
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}

                    <div className="sym-search fg-symbol-search">
                      <div className="panel-title">
                        Search free-game RNG by symbol (from DB)
                      </div>
                      {!dbHandle ? (
                        <p className="muted small">
                          Open the outcomes DB (panel 5) to scan for matching RNG.
                        </p>
                      ) : (
                        <>
                          {!fgReels && (
                            <p className="muted small">
                              Load the free-game reel file above to search by
                              symbols. Presentation ID lookup can be used now.
                            </p>
                          )}
                          <div className="db-field">
                            <span className="db-label">Match</span>
                            <div className="seg">
                              <button
                                type="button"
                                className={
                                  "seg-btn" +
                                  (fgSearchMode === "count" ? " on" : "")
                                }
                                onClick={() => setFgSearchMode("count")}
                              >
                                Count of one symbol
                              </button>
                              <button
                                type="button"
                                className={
                                  "seg-btn" +
                                  (fgSearchMode === "set" ? " on" : "")
                                }
                                onClick={() => setFgSearchMode("set")}
                              >
                                Set of symbols
                              </button>
                              <button
                                type="button"
                                className={
                                  "seg-btn" +
                                  (fgSearchMode === "presentation" ? " on" : "")
                                }
                                onClick={() => setFgSearchMode("presentation")}
                              >
                                Presentation ID
                              </button>
                            </div>
                          </div>
                          {fgSearchMode !== "presentation" && (
                          <p className="muted small">
                            {fgSearchMode === "count" ? (
                              <>
                                {/* Grab RNG from the selected bet line whose
                                free-game spins show at least the chosen count of
                                one symbol in any single spin. */}
                              </>
                            ) : (
                              <>
                                {/* Grab RNG whose free-game spins contain the chosen
                                symbols in one spin with those <em>exact</em>{" "}
                                counts (e.g. DScat + SCAT_FG + SCAT_FG ⇒ exactly
                                1 DScat and 2 SCAT_FG); other symbols are
                                unconstrained. */}
                              </>
                            )}{" "}
                            Visible grid: {fgRows} row{fgRows === 1 ? "" : "s"},
                            offset {fgOffset}. Free spins are auto-detected from
                            the RNG (first run of 5 one/two-digit values, ~30th
                            element on).
                          </p>
                          )}
                          <div className="sym-search-controls">
                            {fgSearchMode === "presentation" ? (
                              <label className="db-field db-field-grow">
                                <span className="db-label">Presentation ID</span>
                                <input
                                  className="select"
                                  type="number"
                                  min={0}
                                  step={1}
                                  value={fgSearchPresentationId}
                                  onChange={(e) =>
                                    setFgSearchPresentationId(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && !fgSearching)
                                      void runFgSearch();
                                  }}
                                  placeholder="e.g. 123456"
                                />
                              </label>
                            ) : (
                            <label className="db-field db-field-grow">
                              <span className="db-label">Facade (bet line)</span>
                              <select
                                className="select"
                                value={fgSearchFacadeId ?? ""}
                                onChange={(e) =>
                                  setFgSearchFacadeId(
                                    e.target.value
                                      ? Number(e.target.value)
                                      : null
                                  )
                                }
                              >
                                {facades.map((f) => (
                                  <option key={f.facadeId} value={f.facadeId}>
                                    {f.facadeKey}
                                  </option>
                                ))}
                              </select>
                            </label>
                              )}
                            {fgSearchMode === "count" && (
                              <>
                                <label className="db-field">
                                  <span className="db-label">Symbol</span>
                                  <select
                                    className="select"
                                    value={fgCountSym}
                                    onChange={(e) =>
                                      setFgCountSym(e.target.value)
                                    }
                                  >
                                    {fgHasScatter && (
                                      <option value={FG_ANY_SCAT}>
                                        ★ Any scatter (contains “Scat”)
                                      </option>
                                    )}
                                    {fgSymOptions.map((opt) => (
                                      <option key={opt} value={opt}>
                                        {opt}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                <label className="db-field">
                                  <span className="db-label">
                                    Count (per spin ≥)
                                  </span>
                                  <input
                                    className="select reelstrip-rows"
                                    type="number"
                                    min={1}
                                    max={15}
                                    value={fgCountN}
                                    onChange={(e) =>
                                      setFgCountN(
                                        Math.max(
                                          1,
                                          Math.floor(Number(e.target.value) || 1)
                                        )
                                      )
                                    }
                                  />
                                </label>
                              </>
                            )}
                            {fgSearchMode === "set" && (
                            <div className="db-field db-field-grow">
                              <span className="db-label">
                                Symbols in one spin (up to {MAX_FG_SYMS}, exact
                                count — repeat for more)
                              </span>
                              <div className="fg-sym-slots">
                                {fgSearchSyms.map((s, i) => (
                                  <div key={i} className="fg-sym-slot">
                                    <select
                                      className="select"
                                      value={s}
                                      onChange={(e) =>
                                        setFgSlot(i, e.target.value)
                                      }
                                    >
                                      <option value="">(any / unused)</option>
                                      {fgHasScatter && (
                                        <option value={FG_ANY_SCAT}>
                                          ★ Any scatter (contains “Scat”)
                                        </option>
                                      )}
                                      {fgSymOptions.map((opt) => (
                                        <option key={opt} value={opt}>
                                          {opt}
                                        </option>
                                      ))}
                                    </select>
                                    {fgSearchSyms.length > 1 && (
                                      <button
                                        type="button"
                                        className="btn btn-small fg-sym-del"
                                        onClick={() => removeFgSlot(i)}
                                        title="Remove this symbol"
                                      >
                                        ×
                                      </button>
                                    )}
                                  </div>
                                ))}
                                {fgSearchSyms.length < MAX_FG_SYMS && (
                                  <button
                                    type="button"
                                    className="btn btn-small"
                                    onClick={addFgSlot}
                                    title="Add another symbol requirement"
                                  >
                                    + symbol
                                  </button>
                                )}
                              </div>
                            </div>
                            )}
                            <button
                              type="button"
                              className="btn"
                              onClick={() => void runFgSearch()}
                              disabled={fgSearching}
                              title={
                                fgSearchMode === "presentation"
                                  ? "Load this presentation's free-game RNG into the extractor"
                                  : "Scan this bet line's RNG for free games where one spin shows the chosen symbols"
                              }
                            >
                              {fgSearching
                                ? fgSearchMode === "presentation"
                                  ? "Loading…"
                                  : "Searching…"
                                : fgSearchMode === "presentation"
                                  ? "Load presentation"
                                  : "Search RNG"}
                            </button>
                            {fgSearching && fgSearchMode !== "presentation" && (
                              <button
                                type="button"
                                className="btn btn-small"
                                onClick={cancelFgSearch}
                              >
                                Cancel
                              </button>
                            )}
                            {fgSearchResults && (
                              <button
                                type="button"
                                className="btn btn-small"
                                onClick={() => {
                                  setFgSearchResults(null);
                                  setFgSearchError(null);
                                }}
                              >
                                Clear
                              </button>
                            )}
                          </div>

                          {fgSearchProgress && (
                            <p className="muted small">
                              Scanned {fgSearchProgress.done} /{" "}
                              {fgSearchProgress.total} awards ·{" "}
                              {fgSearchProgress.found} found…
                            </p>
                          )}
                          {fgSearchError && (
                            <p className="error">{fgSearchError}</p>
                          )}
                          {fgSearchMode === "presentation" && fgAutoNote && (
                            <p
                              className={
                                "muted small" +
                                (fgLookupLoadedId == null ? " error" : "")
                              }
                            >
                              {fgAutoNote}
                            </p>
                          )}

                          {fgSearchResults &&
                            (fgSearchResults.length === 0 ? (
                              <p className="muted small">
                                {fgSearchMode === "count" ? (
                                  <>
                                    No RNG in this bet line has a free spin
                                    showing {fgCountN}+{" "}
                                    {fgCountSym === FG_ANY_SCAT
                                      ? "scatters"
                                      : fgCountSym}
                                    .
                                  </>
                                ) : (
                                  <>
                                    No RNG in this bet line has a single free
                                    spin with exactly:{" "}
                                    {fgSearchSyms
                                      .filter((s) => s)
                                      .map((s) =>
                                        s === FG_ANY_SCAT ? "any scatter" : s
                                      )
                                      .join(", ")}
                                    .
                                  </>
                                )}
                              </p>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="panel-title panel-title-toggle"
                                  onClick={() => setFgResultsOpen((v) => !v)}
                                  aria-expanded={fgResultsOpen}
                                >
                                  <span>
                                    {fgResultsOpen ? "▾" : "▸"} Results —{" "}
                                    {fgSearchResults.length} match
                                    {fgSearchResults.length === 1 ? "" : "es"}
                                    {fgSearchCapped ? " (first 100)" : ""}
                                  </span>
                                </button>
                                {fgResultsOpen && (
                                <>
                                <div className="rng-pos-bar">
                                  <button
                                    type="button"
                                    className="btn btn-small"
                                    onClick={() =>
                                      setFgRowsOpen(
                                        fgRowsOpen.size > 0
                                          ? new Set()
                                          : new Set(
                                              fgSearchResults.map((_, i) => i)
                                            )
                                      )
                                    }
                                  >
                                    {fgRowsOpen.size > 0
                                      ? "Collapse all"
                                      : "Expand all"}
                                  </button>
                                </div>
                                <div className="reelstop-list">
                                  {fgSearchResults.map((m, i) => {
                                    const text = `[${m.values.join(",")}]`;
                                    const preview =
                                      m.values.length > 8
                                        ? `[${m.values
                                            .slice(0, 8)
                                            .join(",")}, …+${
                                            m.values.length - 8
                                          }]`
                                        : text;
                                    const rowOpen = fgRowsOpen.has(i);
                                    return (
                                      <div
                                        key={i}
                                        className="reelstop sym-result"
                                      >
                                        <div className="sym-result-meta">
                                          <button
                                            type="button"
                                            className="reelstop-btn"
                                            aria-expanded={rowOpen}
                                            title={rowOpen ? "Collapse" : "Expand"}
                                            onClick={() =>
                                              setFgRowsOpen((prev) => {
                                                const next = new Set(prev);
                                                if (next.has(i)) next.delete(i);
                                                else next.add(i);
                                                return next;
                                              })
                                            }
                                          >
                                            {rowOpen ? "▾" : "▸"}
                                          </button>
                                          <span
                                            className="reelstop-pid"
                                            title="Award amount"
                                          >
                                            amt {fmt(m.amount)}
                                          </span>
                                          <span
                                            className="reelstop-pid"
                                            title="AwardId"
                                          >
                                            A#{m.awardId}
                                          </span>
                                          {m.presentationId != null && (
                                            <span
                                              className="reelstop-pid"
                                              title="PresentationId"
                                            >
                                              P#{m.presentationId}
                                            </span>
                                          )}
                                          {m.spins.length > 0 && (
                                            <span
                                              className="reelstop-pid fg-spin-badge"
                                              title="Free spin(s) where all searched symbols appear"
                                            >
                                              {m.spins.length === 1
                                                ? `spin ${m.spins[0]}`
                                                : `spins ${m.spins.join(", ")}`}
                                            </span>
                                          )}
                                        </div>
                                        {rowOpen && (
                                        <>
                                        <span
                                          className="reelstop-vals"
                                          title={text}
                                        >
                                          {preview}
                                        </span>
                                        <button
                                          type="button"
                                          className="reelstop-btn reelstop-apply"
                                          onClick={() =>
                                            applySym(m.values, text)
                                          }
                                          title="Use in gaffe result"
                                        >
                                          {symApplied === text ? "✓" : "+"}
                                        </button>
                                        <button
                                          type="button"
                                          className="reelstop-btn"
                                          onClick={() => copySym(text)}
                                          title="Copy reelStops"
                                        >
                                          {symCopied === text ? "✓" : "copy"}
                                        </button>
                                        <button
                                          type="button"
                                          className="reelstop-btn reelstop-slot"
                                          onClick={() => {
                                            if (fgCustomMode) {
                                              // Custom mode slices the raw
                                              // stream by position (feature
                                              // start/end + reelStops start),
                                              // so load every value as-is.
                                              setFgText((m.fgValues ?? m.values).join(","));
                                            } else {
                                              const spins = freeSpinsFromRng(
                                                m.values
                                              );
                                              setFgText(
                                                spins
                                                  .map((s) => s.join(","))
                                                  .join(", ")
                                              );
                                            }
                                            setFgPid(m.presentationId ?? null);
                                            setFgAutoNote(null);
                                          }}
                                          title={
                                            fgCustomMode
                                              ? "Load this candidate's full RNG into the extractor below (custom mode)"
                                              : "Load this candidate's detected free spins into the extractor below"
                                          }
                                        >
                                          load
                                        </button>
                                        </>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                                </>
                                )}
                              </>
                            ))}
                        </>
                      )}
                    </div>

                    <textarea
                      className="ws-textarea"
                      value={fgText}
                      onChange={(e) => setFgText(e.target.value)}
                      placeholder="Paste the free-game data (comma/space separated). 5 consecutive 1–2 digit numbers make one spin; long RNG numbers are ignored."
                      spellCheck={false}
                    />

                    {!fgReels && fgText.trim() !== "" && (
                      <p className="muted small">
                        Upload the free-game reel file above to resolve symbols.
                      </p>
                    )}

                    {fgReels && (fgCustomMode || fgSets.length > 0) && (
                      <>
                        {fgCustomMode ? (
                          <>
                            {fgInterval <= 0 ? (
                              <p className="error">
                                “Feature ends at” must be ≥ “Feature starts
                                from”.
                              </p>
                            ) : (
                              <div className="free-game-count">
                                interval {fgInterval} · {fgCustomSpins.length}{" "}
                                free spin{fgCustomSpins.length === 1 ? "" : "s"}
                              </div>
                            )}

                            <div className="free-game-sets">
                              {fgCustomSpins.map((spin, si) => {
                                const mappedSetIdx = getMatchingFgSetIndex(
                                  spin.values
                                );
                                const spinSetIdx =
                                  fgSpinReelIdx[si] ??
                                  mappedSetIdx ??
                                  fgReelSetIdx;
                                const spinReels =
                                  fgReelSets?.[spinSetIdx]?.reels ?? fgReels;
                                // The 5 (per-reel) consecutive values for this
                                // spin's reelStops, mapped to a landing index
                                // the same way the main viewer does —
                                // cumulative weights for HPP strips, direct
                                // positional wrap otherwise.
                                const reelStopVals = fgNumsAll.slice(
                                  spin.reelStopsStart,
                                  spin.reelStopsStart + spinReels.length
                                );
                                const landings = spinReels.map((r, j) =>
                                  rngToIndex(reelStopVals[j] ?? 0, r)
                                );
                                let scat = 0;
                                spinReels.forEach((r, j) => {
                                  const L = r.symbols.length;
                                  for (let k = 0; k < fgRows; k++) {
                                    if (
                                      isScatter(
                                        r.symbols[
                                          wrap(landings[j] - fgOffset + k, L)
                                        ]
                                      )
                                    )
                                      scat++;
                                  }
                                });
                                return (
                                  <div key={si} className="free-game-set">
                                    <div className="free-game-set-head">
                                      <span className="reelstop-pid">
                                        Spin {si + 1}
                                      </span>
                                      <code className="free-game-seq">
                                        {spin.values.join(", ")}
                                      </code>
                                      {fgReelSets && fgReelSets.length > 1 && (
                                        <select
                                          className="select"
                                          value={spinSetIdx}
                                          onChange={(e) => {
                                            const v = Number(e.target.value);
                                            setFgSpinReelIdx((prev) => {
                                              const next = prev.slice();
                                              next[si] = v;
                                              return next;
                                            });
                                          }}
                                          title="reelStrip type used to resolve this spin's symbols"
                                        >
                                          {fgReelSets.map((s, k) => (
                                            <option key={k} value={k}>
                                              {s.name
                                                ? s.name
                                                : `Set ${k + 1}`}
                                            </option>
                                          ))}
                                        </select>
                                      )}
                                      {scat >= 2 && (
                                        <span className="free-game-scat-badge">
                                          {scat} SCAT
                                        </span>
                                      )}
                                    </div>
                                    <div
                                      className={
                                        "fg-grid" +
                                        (scat >= 2 ? " has-scatter" : "")
                                      }
                                      style={{
                                        gridTemplateColumns: `repeat(${spinReels.length}, minmax(0, 1fr))`,
                                      }}
                                    >
                                      {spinReels.map((r, j) => (
                                        <div
                                          key={`h${j}`}
                                          className="fg-grid-head"
                                        >
                                          {r.name}
                                        </div>
                                      ))}
                                      {Array.from(
                                        { length: fgRows },
                                        (_, k) => k
                                      ).map((k) =>
                                        spinReels.map((r, j) => {
                                          const L = r.symbols.length;
                                          const sym =
                                            r.symbols[
                                              wrap(
                                                landings[j] - fgOffset + k,
                                                L
                                              )
                                            ];
                                          const landed = k === fgOffset;
                                          const scatCell = isScatter(sym);
                                          return (
                                            <div
                                              key={`${k}-${j}`}
                                              className={
                                                "fg-cell" +
                                                (landed ? " landed" : "") +
                                                (scatCell ? " scat" : "")
                                              }
                                              title={sym}
                                            >
                                              {sym}
                                            </div>
                                          );
                                        })
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="free-game-count">
                              {fgSets.length} free spin
                              {fgSets.length === 1 ? "" : "s"}
                            </div>

                            <div className="free-game-sets">
                              {fgSets.map((set, si) => {
                                // Landing strip index per reel for this spin.
                                const landings = fgReels.map((_, j) => set[j] ?? 0);
                                // Count scatters visible in this spin's slot window.
                                let scat = 0;
                                fgReels.forEach((r, j) => {
                                  const L = r.symbols.length;
                                  for (let k = 0; k < fgRows; k++) {
                                    if (
                                      isScatter(
                                        r.symbols[wrap(landings[j] - fgOffset + k, L)]
                                      )
                                    )
                                      scat++;
                                  }
                                });
                                return (
                                  <div key={si} className="free-game-set">
                                    <div className="free-game-set-head">
                                      <span className="reelstop-pid">Set {si + 1}</span>
                                      <code className="free-game-seq">
                                        {set.join(", ")}
                                      </code>
                                      {scat >= 2 && (
                                        <span className="free-game-scat-badge">
                                          {scat} SCAT
                                        </span>
                                      )}
                                    </div>
                                    <div
                                      className={
                                        "fg-grid" + (scat >= 2 ? " has-scatter" : "")
                                      }
                                      style={{
                                        gridTemplateColumns: `repeat(${fgReels.length}, minmax(0, 1fr))`,
                                      }}
                                    >
                                      {fgReels.map((r, j) => (
                                        <div key={`h${j}`} className="fg-grid-head">
                                          {r.name}
                                        </div>
                                      ))}
                                      {Array.from({ length: fgRows }, (_, k) => k).map(
                                        (k) =>
                                          fgReels.map((r, j) => {
                                            const L = r.symbols.length;
                                            const sym =
                                              r.symbols[wrap(landings[j] - fgOffset + k, L)];
                                            const landed = k === fgOffset;
                                            const scatCell = isScatter(sym);
                                            return (
                                              <div
                                                key={`${k}-${j}`}
                                                className={
                                                  "fg-cell" +
                                                  (landed ? " landed" : "") +
                                                  (scatCell ? " scat" : "")
                                                }
                                                title={sym}
                                              >
                                                {sym}
                                              </div>
                                            );
                                          })
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    );
  }
);

export default ReelStripViewer;
