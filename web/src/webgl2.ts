/**
 * Whether the page starts the 3D board, its only board, and what stands in the board's place when it cannot run.
 *
 * - The board needs WebGL2. Without it no board starts: the page says the game view needs WebGL where the board would
 *   be, logs nothing, and the client's ready promise rejects with that reason (no error with WebGL off).
 * - A board that fails to load twice (3d-recovery.ts), fails to start, throws while running, or loses its graphics
 *   context again on the same match within LOST_AGAIN_MS leaves BOARD_FAILED_TEXT in its area. The error is logged and ready rejects.
 *   So does a page with no WebGL2 context left after such a failure: WebGL worked, so it does not say WebGL is off.
 * - A first lost context reloads the page on 3D at the same match and position (source.ts). A board that is only too
 *   slow stays, at the lowest quality (web/src/board3d/quality.ts).
 * - In every case the rest of the page works. An old link's board parameter is ignored.
 */
import { wallClockNow } from "./clock.ts";
import { NO_BOARD_PARAM } from "./3d-recovery.ts";
import { PAGE_COPY } from "./story.ts";

/** Whether a WebGL2 context can be made here. The test context is released at once. */
export function hasWebGL2(doc: Pick<Document, "createElement">): boolean {
  try {
    const gl = doc.createElement("canvas").getContext("webgl2");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export interface Starters {
  /** WebGL2 available (hasWebGL2). */
  probe2(): boolean;
  start3d(): Promise<void>;
  /** Whether this tab's board lost its graphics context just now (lostContextLately). */
  lostContext(): boolean;
  /** Put the needs-WebGL message on the page, and run the rest of it. */
  show(): void;
  /** Run the page with BOARD_FAILED_TEXT in the board's area: the 3D board failed, in this document or the one before it. */
  startWithoutBoard(): void;
  log(e: unknown): void;
  /** Reject the client's ready promise. */
  reject(e: unknown): void;
}

/** Start the 3D board, or the page without one: no WebGL2, a board that already failed (NO_BOARD_PARAM), or a failed start. */
export async function runBoard(params: URLSearchParams, s: Starters): Promise<void> {
  let failed = params.has(NO_BOARD_PARAM);
  // A browser that has just lost a context may refuse the next one: that is the board's failure, not WebGL turned off.
  if (!failed && !s.probe2()) {
    if (!s.lostContext()) {
      s.show();
      s.reject(new Error(NEEDS_WEBGL_HEADING));
      return;
    }
    failed = true;
  }
  if (failed) {
    s.startWithoutBoard();
    s.reject(new Error("The 3D board failed"));
    return;
  }
  try {
    await s.start3d();
  } catch (e) {
    s.log(e);
    s.startWithoutBoard();
    s.reject(e);
  }
}

/** The graphics contexts this tab's boards lost within LOST_AGAIN_MS (ContextLoss[]). */
export const CONTEXT_LOST_KEY = "antwar-context-lost";
/** A match's context lost again this soon is not worth another reload. */
export const LOST_AGAIN_MS = 60_000;
/** The match on the board (null while it is not yet known, or when it has no id), the page's address, and the wall clock. */
interface ContextLoss { match: string | null; address: string; at: number }

/** The recorded losses within LOST_AGAIN_MS, whatever their match; throws without storage. */
function recentLosses(storage: Storage, now: number): ContextLoss[] {
  const raw = storage.getItem(CONTEXT_LOST_KEY);
  if (raw === null) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(value)) return [];
  return value.filter((loss: unknown): loss is ContextLoss => typeof loss === "object" && loss !== null &&
    "match" in loss && (loss.match === null || typeof loss.match === "string") &&
    "address" in loss && typeof loss.address === "string" &&
    "at" in loss && typeof loss.at === "number" && Math.abs(now - loss.at) < LOST_AGAIN_MS);
}

/** Whether this tab's board lost its graphics context within LOST_AGAIN_MS, whatever the match: WebGL worked until then.
 * False when storage cannot say. */
export function lostContextLately(view: Pick<Window, "sessionStorage">): boolean {
  try { return recentLosses(view.sessionStorage, wallClockNow()).length > 0; } catch { return false; }
}

/**
 * Note a lost graphics context; whether to reload the board for it: not when the same match's was lost within
 * LOST_AGAIN_MS, even with other matches' losses in between. A loss before the match was known is told by the page's
 * address: were it never the same as a loss on the opened match, losses before and after the match opens would each get
 * a reload. Without storage nothing can tell a second loss from the first, so it never reloads.
 */
export function reloadAfterContextLoss(view: Pick<Window, "sessionStorage" | "location">, match: string | null): boolean {
  try {
    const at = wallClockNow(), address = view.location.pathname + view.location.search;
    const losses = recentLosses(view.sessionStorage, at);
    const again = losses.some(loss => loss.match !== null && match !== null ? loss.match === match : loss.address === address);
    view.sessionStorage.setItem(CONTEXT_LOST_KEY, JSON.stringify([...losses, { match, address, at }] satisfies ContextLoss[]));
    return !again;
  } catch { return false; }
}

/** What the board's area says when the 3D board failed though WebGL works. */
export const BOARD_FAILED_TEXT = "The 3D board couldn't start in this browser. Try reloading.";

export const NEEDS_WEBGL_HEADING = "The game view needs WebGL";
/** A fact, not instructions. */
export const NEEDS_WEBGL_TEXT = "WebGL is off or not supported in this browser.";

/**
 * Replace the blank board and the waiting panel's words with the message for the board's place. data-needs-webgl marks
 * the panel as standing for good, whichever message it carries: its style (index.html, the HUDs' CSS) and the loading
 * words (replay.ts) leave it so.
 */
function standInForBoard(doc: Document, mark: "1" | "failed", heading: string | null, text: string): HTMLElement {
  for (const c of doc.querySelectorAll("canvas")) c.remove();
  let panel = doc.getElementById("aw-waiting");
  if (!panel) {
    panel = doc.createElement("div");
    panel.id = "aw-waiting";
    panel.className = "aw-waiting";
    doc.body.append(panel);
  }
  const lines = [heading, text].filter(line => line !== null).map(line => {
    const p = doc.createElement("p");
    p.textContent = line;
    return p;
  });
  if (heading !== null) lines[0]!.className = "aw-heading";
  panel.replaceChildren(...lines);
  panel.setAttribute("role", "alert");
  panel.dataset.needsWebgl = mark;
  panel.hidden = false;
  return panel;
}

export const showNeedsWebGL = (doc: Document): HTMLElement => standInForBoard(doc, "1", NEEDS_WEBGL_HEADING, NEEDS_WEBGL_TEXT);
/** The 3D board failed: said at once, not after the match or recording has loaded. */
export const showBoardFailed = (doc: Document): HTMLElement => standInForBoard(doc, "failed", null, BOARD_FAILED_TEXT);

/**
 * With no board, the message's panel is the whole page until the HUD mounts: while the match or recording loads,
 * while a lobby waits for its first frame, and for good when it cannot be opened (an error, or no stored matches).
 * Throughout, it carries the way home: a link to the landing at / with no query, in the bright ink visited or not
 * (index.html .aw-board-home).
 */
export function linkNeedsWebGLHome(doc: Document): void {
  const panel = doc.getElementById("aw-waiting");
  if (!panel || panel.querySelector(".aw-board-home")) return;
  const home = doc.createElement("a");
  home.className = "aw-board-home";
  home.href = "/";
  home.textContent = PAGE_COPY.home;
  home.style.cssText = "display:inline-flex;align-items:center;min-width:44px;min-height:44px";
  const line = doc.createElement("div");
  line.className = "aw-board-home-line";
  line.append(home);
  panel.append(line);
  panel.hidden = false;
}

/** The HUD has mounted and carries its own home link: the panel's goes. */
export function unlinkNeedsWebGLHome(doc: Document): void {
  doc.getElementById("aw-waiting")?.querySelector(".aw-board-home-line")?.remove();
}
