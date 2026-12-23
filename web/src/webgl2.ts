/**
 * Whether the page starts the 3D board, its only board, and what stands in the board's place when it cannot run.
 *
 * - The board needs WebGL2. Without it no board starts: the page says the game view needs WebGL where the board would
 *   be, logs nothing, and the client's ready promise rejects with that reason (no error with WebGL off).
 * - A board that fails to load twice (3d-recovery.ts), fails to start, throws while running, or loses its graphics
 *   context again within LOST_AGAIN_MS leaves BOARD_FAILED_TEXT in its area. The error is logged and ready rejects.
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
  if (!s.probe2()) {
    s.show();
    s.reject(new Error(NEEDS_WEBGL_HEADING));
    return;
  }
  if (params.has(NO_BOARD_PARAM)) {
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

/** When this tab's board last lost its graphics context, on the wall clock. */
export const CONTEXT_LOST_KEY = "antwar-context-lost";
/** A context lost again this soon is not worth another reload. */
export const LOST_AGAIN_MS = 60_000;

/**
 * Note a lost graphics context; whether to reload the board for it: not when one was lost within LOST_AGAIN_MS. Without
 * storage nothing can tell a second loss from the first, so it never reloads, rather than reload for ever.
 */
export function reloadAfterContextLoss(view: Pick<Window, "sessionStorage">): boolean {
  try {
    const now = wallClockNow();
    const last = view.sessionStorage.getItem(CONTEXT_LOST_KEY);
    view.sessionStorage.setItem(CONTEXT_LOST_KEY, String(now));
    return last === null || !(Math.abs(now - Number(last)) < LOST_AGAIN_MS);
  } catch { return false; }
}

/** What the board's area says when the 3D board failed though WebGL works. */
export const BOARD_FAILED_TEXT = "The 3D board couldn't start in this browser. Try reloading.";

/** The panel for the board's area when the 3D board failed, styled as the needs-WebGL message (index.html .aw-waiting). */
export function boardFailedPanel(doc: Document): HTMLElement {
  const panel = doc.createElement("div");
  panel.className = "aw-waiting";
  const text = doc.createElement("p");
  text.textContent = BOARD_FAILED_TEXT;
  panel.append(text);
  panel.setAttribute("role", "alert");
  return panel;
}

export const NEEDS_WEBGL_HEADING = "The game view needs WebGL";
/** A fact, not instructions. */
export const NEEDS_WEBGL_TEXT = "WebGL is off or not supported in this browser.";

/** Replace the blank board and the waiting panel with the needs-WebGL message. */
export function showNeedsWebGL(doc: Document): void {
  for (const c of doc.querySelectorAll("canvas")) c.remove();
  let panel = doc.getElementById("aw-waiting");
  if (!panel) {
    panel = doc.createElement("div");
    panel.id = "aw-waiting";
    panel.className = "aw-waiting";
    doc.body.append(panel);
  }
  const heading = doc.createElement("p");
  heading.className = "aw-heading";
  heading.textContent = NEEDS_WEBGL_HEADING;
  const text = doc.createElement("p");
  text.textContent = NEEDS_WEBGL_TEXT;
  panel.replaceChildren(heading, text);
  panel.setAttribute("role", "alert");
  panel.dataset.needsWebgl = "1";
  panel.hidden = false;
}

/**
 * With no board, the needs-WebGL panel is the whole page until the HUD mounts: while the match or recording loads,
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
