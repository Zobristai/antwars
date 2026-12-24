/**
 * antwar spectator client (extends the prototype): follows a
 * live match from the server's stream, or plays a recorded one, through the
 * delayed-playback buffer, on the 3D board (board3d/main3d.ts, loaded only when a
 * board starts). Overlays are HTML over the canvas.
 *
 * URL parameters:
 *   lobby=ID       follow a specific lobby (default: random ongoing public match)
 *   replay         play the shipped recorded agent match, labelled as a recording
 *   recording=NAME play recordings/NAME.bin instead (capture; shown as the live view)
 *   capture        no animation loop; the harness calls frame() after stepping Playwright's clock
 *   trails=0       traffic trails off
 *   frametime=1    report the client's frame times (window.__antwar.frameTimes())
 */
import { loadIcons } from "./icons/textures.ts";
import { mountIconDom } from "./icons/dom.ts";
import { ReplayFrames } from "./replay-frame.ts";
import { Playback } from "./buffer.ts";
import { createClock } from "./clock.ts";
import type { Deficiency } from "./effects.ts";
import type { MarkStats, Rect } from "./words.ts";
import type { View } from "./camera.ts";
import { Overlays } from "./overlays.ts";
import { openSource } from "./source.ts";
import { mountReplayControls } from "./replay-controls.ts";
import { colonyNamesOf } from "../../src/sim/colonyNames.ts";
import type { RecordingStats } from "./recording.ts";
import { linkLine } from "./compose.ts";
import { excerptEnded, modeCopy } from "./replay.ts";
import { hasWebGL2, linkNeedsWebGLHome, lostContextLately, reloadAfterContextLoss, runBoard, showBoardFailed, showNeedsWebGL, unlinkNeedsWebGLHome } from "./webgl2.ts";
import { clear3dMarkersUrl, start3dWithRecovery, withoutBoardUrl } from "./3d-recovery.ts";
import { setMatchColonies } from "./colony-palette.ts";

/** After the result is shown, look for the next match this often. */
const NEXT_MATCH_POLL_MS = 30_000;

export interface ClientInfo {
  rendererString: string;
  webgl2: boolean;
  rendererName: string;
  cssSize: [number, number];
  canvasSize: [number, number];
  resolution: number;
  source: string;
  mapW: number;
  mapH: number;
  fontLicence: string;
  /** Colour-blindness simulation matrices for checking the colony colours (3x3, row-major, on sRGB values). */
  cvdMatrices: Record<Deficiency, readonly number[]>;
}

export interface FrameResult {
  clockMs: number;
  playbackMs: number;
  playbackTick: number;
  underrun: boolean;
  /** Board items drawn this frame: squad badges and mark markers (markers carry no text). */
  labels: number;
  marks: MarkStats;
  /** Chat lines playback has reached. */
  chat: number;
  squadTags: { full: number; squads: number };
  agents: number;
  intentLines: number;
  /** Effects on screen this frame: fight shockwaves, fading corpses, timeline places marked. */
  fights: number;
  corpses: number;
  placeMarks: number;
  /** Real-time costs, present only when a capture tool's timing source is installed. */
  ingestMs?: number;
  /** Elapsed decode/preparation work reported by the worker, separate from main-thread phase costs. */
  workerMs?: number;
  /** Main-thread worker-message delivery (including lazy event.data decoding), outside the frame phase. */
  deliveryMs?: number;
  updateMs?: number;
  renderMs?: number;
}

export interface SceneOptions {
  trails?: boolean;
  ants?: boolean;
  words?: boolean;
  markLabels?: boolean;
  front?: boolean;
  battles?: boolean;
  overlays?: boolean;
}

export interface AntwarApi {
  ready: Promise<ClientInfo>;
  /** Step to the clock's time and draw; render false updates without drawing, for catching up. */
  frame(render?: boolean): FrameResult;
  setOptions(o: SceneOptions): void;
  /** Render the current clock time again and return SHA-256 of the full frame's pixels. */
  hashFrame(): Promise<string>;
  /** Render the current clock time again and read one pixel at CSS coordinates. */
  samplePixel(x: number, y: number): [number, number, number, number];
  tileToScreen(tx: number, ty: number): [number, number];
  /** The client's frame times as one line with frametime=1 in the address (frame interval and client work medians; the board's tier); null without it. */
  frameTimes(): string | null;
  /** The screen area the board is fitted to now, in CSS px: the HUD's window, or the whole screen before the HUD mounts. */
  boardArea(): Rect;
  /** Highlight one agent's squad as hovering its roster row does (-1 for none). */
  hover(agent: number): void;
  /**
   * Ants drawn tinted and ringed this frame, the selected squad's agent (Squads.selected: the agent
   * hovered or selected in the roster, else pointed at or tapped on the board; -1 for none) and its ants.
   */
  highlighted(): { tinted: number[]; ringed: number; agent: number; squad: number[] };
  /** The mark whose tooltip shows now (pointer, tap or a chosen log line), or null. */
  focusedMark(): number | null;
  /** Select the ant nearest a screen point, as a mouse click does; returns its id or null. */
  clickAt(x: number, y: number): number | null;
  /** The ant a click or tap at a screen point would pick, without picking it; its id or null. */
  antAt(x: number, y: number): number | null;
  /** Every board label's screen rect this frame (the squad badges), for overlap checks. */
  labelRects(): Rect[];
  /**
   * Screen bounds of everything drawn now with text or a badge, from what is on
   * screen: squad badges (tag) and the hover or tap tooltips (tooltip), which may
   * cover the board by design. Marks are markers with no text.
   */
  drawnLabels(): { kind: "tag" | "tooltip"; rect: Rect }[];
  /** Each mark's marker drawn now, in screen px. */
  markers(): { id: number; x: number; y: number; answered: number }[];
  /** Each airborne flyer's line to its destination drawn now: its dashes and its end, in screen px. */
  flightLines(): readonly never[];
  /** Each mark's label drawn now (a count mark's reading on its plate beside its marker), with its box in screen px: the mark's own tap target. */
  markLabels(): { id: number; text: string; rect: Rect }[];
  /** The queen bite cues drawn now (queen-bites.ts layoutCues): count stacks, tabs and brackets, in screen px. */
  queenCues(): { stacks: { rect: Rect; rows: { text: string; x: number; y: number; w: number }[]; rowH: number }[]; tabs: { text: string; rect: Rect }[]; brackets: { x: number; y: number; side: number }[] };
  zoomAt(factor: number, x: number, y: number): void;
  panBy(dx: number, dy: number): void;
  view(): View;
  playback(): { resets: number; newestTick: number };
  recording(): { stats: Readonly<RecordingStats>; complete: boolean; lastTick: number; time: number; error: string | null } | null;
  /** Whether trails and the marks' labels are on now. */
  options(): { trails: boolean; markLabels: boolean };
  /** What the delayed playback's board says now. */
  board(): { tick: number; held: [number, number]; overrun: [number, number]; deaths: [number, number]; winner: number | null; ended: boolean; intents: string[] } | null;
  /** Screen positions of an agent's squad ants; with onOwnMark, of those standing on or beside a mark of its own, the nearest to its marker first. */
  squadAnts(agent: number, onOwnMark?: boolean): [number, number][];
  /**
   * Each queen the stream lists (a legacy recording's derived from its setup): her colony, whether she is lost, and her
   * own box on the screen through the board's camera — her tile and QUEEN_FRAME_TILES around, her mound and emblem
   * (words.ts nestZoneRect) — for the stills' fall check; [] without a board.
   */
  nests(): { colony: number; id: number; lost: boolean; rect: Rect }[];
}

declare global {
  interface Window {
    __antwar: AntwarApi;
  }
}

let resolveReady!: (i: ClientInfo) => void;
let rejectReady!: (e: unknown) => void;
const ready = new Promise<ClientInfo>((res, rej) => {
  resolveReady = res;
  rejectReady = rej;
});
// Handled by default: a page with no board rejects it (webgl2.ts) with nothing awaiting it, and a visitor's console
// shows no uncaught rejection; the capture tools attach their own handlers and still read the reason.
ready.catch(() => undefined);
const notReady = () => {
  throw new Error("antwar client not ready");
};
window.__antwar = {
  ready,
  frame: notReady,
  setOptions: notReady,
  hashFrame: notReady,
  samplePixel: notReady,
  tileToScreen: notReady,
  frameTimes: notReady,
  boardArea: notReady,
  hover: notReady,
  highlighted: notReady,
  focusedMark: notReady,
  clickAt: notReady,
  antAt: notReady,
  labelRects: notReady,
  drawnLabels: notReady,
  markers: notReady,
  flightLines: notReady,
  markLabels: notReady,
  queenCues: notReady,
  zoomAt: notReady,
  panBy: notReady,
  view: notReady,
  playback: notReady,
  recording: notReady,
  options: notReady,
  board: notReady,
  squadAnts: notReady,
  nests: notReady,
};

/**
 * No board (webgl2.ts runBoard): the rest of the page still works — the stream or recording is read as a board would
 * read it, the overlays mount and follow playback (the score, the timeline, the agents, the rules). `message`,
 * web/index.html's waiting panel, says why from the start (webgl2.ts), and then stands where the board would be.
 */
async function startWithoutBoard(message: HTMLElement): Promise<void> {
  // The HUD remains usable without a GPU; mask loading needs no renderer.
  mountIconDom(document);
  void loadIcons();
  const params = new URLSearchParams(location.search);
  const clock = createClock();
  // Until the HUD mounts, and for good if the source never opens, the message's panel is the page: it links home (webgl2.ts).
  linkNeedsWebGLHome(document);
  const input = await openSource(params, clock, document, rejectReady);
  if (!input) return;
  const { replay, head, linkState } = input;
  setMatchColonies(colonyNamesOf(head.full!.setup), document);
  const overlays = new Overlays(document.body, { hover() {}, focusMark() {} }, "unavailable");
  // The HUD's window, where the board would be: the one part of the board's API a page without one has.
  window.__antwar.boardArea = () => overlays.area();
  overlays.setShare(input.share);
  const mode = replay ? "replay" : "live";
  overlays.setMode(modeCopy(mode, head.full!.agents.length, false, location.pathname, input.storedId, head.full!.setup.rated, input.delaySeconds));
  const controls = params.has("replay") && input.recording
    ? mountReplayControls(document, input.recording, colonyNamesOf(head.full!.setup)) : null;
  window.addEventListener("pagehide", () => controls?.close(), { once: true });
  // The message stands in the HUD's window, where the board would be; its join panel is the HUD's.
  message.querySelector(".aw-byoa")?.remove();
  unlinkNeedsWebGLHome(document);
  let playback = new Playback({ live: !input.recorded });
  const frames = new ReplayFrames();
  let frame = frames.frame;
  let resultShownAt: number | null = null;
  const step = () => {
    const realMs = clock.now();
    for (const arrival of input.take(realMs)) {
      if (input.recording && frames.restart(input.recording.generation)) playback = new Playback();
      if (arrival.kind === "prepared") playback.pushPrepared(arrival.prepared, arrival.at);
      else playback.push(arrival.m, arrival.at);
    }
    const now = input.now(realMs);
    frames.sample(playback, now, input.recording?.seeking ?? false);
    frame = frames.frame;
    controls?.update();
    const board = frame.board;
    if (board) {
      const ended = replay && excerptEnded(frame.tick, input.lastTick);
      overlays.setMode(modeCopy(mode, board.agents.length, ended, location.pathname, input.storedId, board.setup.rated, input.delaySeconds));
    }
    if (board?.result) {
      resultShownAt ??= realMs;
      if (realMs - resultShownAt >= NEXT_MATCH_POLL_MS) input.nextMatch();
    } else resultShownAt = null;
    overlays.update(frame);
    overlays.setLink(linkLine(input.recorded ? "open" : linkState(), !!board?.result));
  };
  overlays.mountHud({ deck: false, replay: controls?.el ?? null, teamView: null, waiting: message });
  if (!params.has("capture")) {
    const loop = () => {
      step();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
}

/** This document is being replaced because its board failed: the next one keeps its match and position (source.ts). */
let recovering = false;
/** Hands a live match to the next document, once the 3D board's source has opened one. */
let handOver: (() => void) | undefined;
/** The match the 3D board shows or waits for, once it is known. */
let shownMatch: string | null = null;
const clean3dMarkers = () => {
  const href = clear3dMarkersUrl(location.href);
  if (href !== location.href) history.replaceState(history.state, "", href);
};
/** The 3D board failed with its canvases and listeners in place: a fresh document runs the page without a board. */
const reloadWithoutBoard = (why: string) => {
  if (recovering) return;
  recovering = true;
  handOver?.();
  console.warn(`3D board: ${why}; reloading without a board`);
  location.replace(withoutBoardUrl(location.href));
};
const contextLost = (why: string) => {
  if (recovering) return;
  if (!reloadAfterContextLoss(window, shownMatch)) { reloadWithoutBoard(why); return; }
  recovering = true;
  handOver?.();
  console.warn(`3D board: ${why}; reloading`);
  location.reload();
};
/** Whether the 3D board's code loaded and began to start; until then the document holds nothing of it. */
let begun = false;
runBoard(new URLSearchParams(location.search), {
  probe2: () => hasWebGL2(document),
  lostContext: () => lostContextLately(window),
  // The 3D board's code (and Babylon) loads only here, so a page without a board never downloads it.
  start3d: () => start3dWithRecovery({
    load: () => import("./board3d/main3d.ts"),
    start: (module) => {
      begun = true;
      return module.start3d({ ready, resolveReady, rejectReady, contextLost, failed: reloadWithoutBoard, matchKnown: id => { shownMatch = id; }, keepMatch: keep => { handOver = keep; }, isRecoveryReload: () => recovering });
    },
    href: () => location.href,
    replace: (href) => location.replace(href),
    clean: clean3dMarkers,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }),
  show: () => {
    clean3dMarkers();
    // The rest of the page works without a board: the overlays follow the stream or recording.
    startWithoutBoard(showNeedsWebGL(document)).catch((e) => console.error(e));
  },
  startWithoutBoard: () => {
    if (begun) { reloadWithoutBoard("it failed to start"); return; }
    clean3dMarkers();
    startWithoutBoard(showBoardFailed(document)).catch((e) => console.error(e));
  },
  log: (e) => console.error(e),
  reject: (e) => rejectReady(e),
});
