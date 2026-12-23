import { COLONY_NAMES } from "../../src/sim/config.ts";
import { colonyNameNote, isClassicColonyNames } from "../../src/sim/colonyNames.ts";
import { PLAYBACK_RATES, type PlaybackRate, type Recording } from "./recording.ts";
import type { ReplayEvent } from "./replay-events.ts";
import "./replay-marks.css";

export function replayTime(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const KIND_NAMES = { fight: "Fight", nest: "Nest lost", food: "Food lead" } as const;
/** The native thumb's half width: its centre travels this far inside each end of the track. */
const THUMB_INSET = 8;
/** How long a mark's label stays after a tap or a chosen line. */
const LABEL_MS = 2000;
/** A list's gap over the row, its inner padding top and bottom (replay-marks.css), and the room it leaves at the window's top. */
const LIST_GAP = 6;
const LIST_PADDING = 8;
const LIST_MARGIN = 8;
/** The board's area the row stands in: the 2D board's stage (ui.css) or the 3D deck's board frame (deck.css). */
const BOARD_AREA = ".d2-stage, .d1-frame";
// Static markup (no recording data): a diamond, a downward triangle and a dot, outlined dark so each reads on the
// track's filled and empty parts alike (replay-marks.css colours them).
const GLYPHS = {
  fight: '<path d="M0 -6L6 0L0 6L-6 0Z"/>',
  nest: '<path d="M-6.5 -5.5L6.5 -5.5L0 6.5Z"/>',
  food: '<circle r="5.5"/>',
} as const;
const glyphMarkup = (kind: ReplayEvent["kind"]) =>
  `<svg class="aw-mark-glyph" viewBox="-8 -8 16 16" aria-hidden="true" focusable="false">${GLYPHS[kind]}</svg>`;

/** The words a mark is read by: its kind, its colony by the match's own name where it has one, and its match time. */
export function markWords(e: ReplayEvent, names: readonly string[] = COLONY_NAMES): string[] {
  return [KIND_NAMES[e.kind], ...(e.colony === null ? [] : [names[e.colony]]), replayTime(e.ms)];
}

/** Where a moment stands along a track of `width` px: the thumb's centre at that position. */
export function markX(ms: number, duration: number, width: number): number {
  return THUMB_INSET + Math.min(1, Math.max(0, ms / duration)) * Math.max(0, width - 2 * THUMB_INSET);
}

/** Marks closer than `gap` px along a track of `width` px join one group, chained left to right. */
export function groupMarks(events: readonly ReplayEvent[], duration: number, width: number, gap: number): { x: number; events: ReplayEvent[] }[] {
  const groups: { xs: number[]; events: ReplayEvent[] }[] = [];
  for (const e of events) {
    const x = markX(e.ms, duration, width);
    const last = groups.at(-1);
    if (last && x - last.xs.at(-1)! < gap) { last.xs.push(x); last.events.push(e); }
    else groups.push({ xs: [x], events: [e] });
  }
  return groups.map(g => ({ x: Math.min(width - THUMB_INSET, Math.max(THUMB_INSET, g.xs.reduce((s, x) => s + x, 0) / g.xs.length)), events: g.events }));
}

const FOCUS_RING = 4; // 2px outline and 2px offset on the painted mark.
const countX = (x: number, width: number, radius: number) => {
  const inset = Math.min(radius, width / 2);
  return Math.max(inset, Math.min(width - inset, x));
};

/** On very narrow tracks, moving a count inward can put it over its neighbour. Combine only
 * groups whose outlines actually intersect. Keep the original times and weighted centre. */
export function joinOverlappingMarks(groups: ReturnType<typeof groupMarks>, width: number, radius: (count: number) => number) {
  const kept: typeof groups = [];
  const drawnX = (g: typeof groups[number]) => g.events.length === 1 ? g.x : countX(g.x, width, radius(g.events.length));
  for (let next of groups) {
    while (kept.length) {
      const prev = kept.at(-1)!;
      if (drawnX(prev) + radius(prev.events.length) <= drawnX(next) - radius(next.events.length)) break;
      kept.pop();
      const events = prev.events.concat(next.events);
      next = { x: (prev.x * prev.events.length + next.x * next.events.length) / events.length, events };
    }
    kept.push(next);
  }
  return kept;
}

/** Native range/select controls provide keyboard, pointer and touch behavior without a custom drag handler.
 * The caller mounts only for explicit replays, never the live page's stand-in recording; the HUD places `el` (HudHost.replay).
 * Once the recording's marks are read (Recording.events), they stand on the slider's track as buttons: a click or tap
 * jumps there, marks too close to tell apart join a counted group that opens a list (replay-marks.css). Marks name
 * colonies by `names`, the match's own colony names by colony id (two, or four), each in its colony's colour
 * (replay-marks.css); a drawn name (unrated, or any of a four-colony match's) carries its one-line source note as its
 * tooltip, and the pointer can reach it in a label and in a list. */
export function mountReplayControls(doc: Document, recording: Recording, names: readonly string[] = COLONY_NAMES): { el: HTMLDivElement; update(): void; close(): void } {
  const el = doc.createElement("div");
  el.className = "aw-replay-controls";
  el.setAttribute("role", "group");
  el.setAttribute("aria-label", "Replay playback");
  const label = doc.createElement("label");
  label.textContent = "Speed ";
  const speed = doc.createElement("select");
  speed.setAttribute("aria-label", "Replay speed");
  for (const rate of PLAYBACK_RATES) {
    const option = doc.createElement("option");
    option.value = String(rate);
    option.textContent = `${rate}×`;
    speed.append(option);
  }
  speed.value = String(recording.rate);
  speed.onchange = () => recording.setRate(Number(speed.value) as PlaybackRate);
  label.append(speed);
  const seek = doc.createElement("input");
  seek.type = "range";
  seek.min = "0";
  seek.max = "0";
  seek.step = "100";
  seek.value = "0";
  seek.setAttribute("aria-label", "Replay position");
  const time = doc.createElement("output");
  time.className = "aw-replay-time";
  const state = doc.createElement("span");
  state.className = "aw-replay-state";
  state.setAttribute("role", "status");
  let interacting = false;
  const preview = () => {
    const position = replayTime(Number(seek.value));
    const duration = recording.duration === null ? "…" : replayTime(recording.duration);
    time.textContent = `${position} / ${duration}`;
    seek.setAttribute("aria-valuetext", `${position} of ${duration}`);
  };
  seek.onpointerdown = () => { interacting = true; };
  seek.oninput = preview;
  seek.onchange = () => { interacting = false; recording.seek(Number(seek.value)); };
  seek.onpointerup = seek.onpointercancel = seek.onblur = () => { interacting = false; };
  el.append(label, seek, time, state);

  // ---- the marks: a layer over the slider, a label chip and a group's list over the row
  const layer = doc.createElement("div");
  layer.className = "aw-marks";
  const chip = doc.createElement("div");
  chip.className = "aw-mark-label";
  chip.hidden = true;
  const list = doc.createElement("div");
  list.className = "aw-mark-list";
  list.setAttribute("role", "menu");
  list.hidden = true;
  let events: readonly ReplayEvent[] | null = null;
  let laidOut: readonly ReplayEvent[] | null = null;
  let laidDuration = 0;
  let trackWidth = 0;
  /** The slider's box the marks were last laid out on: only a change to it moves them. */
  let laidBox = "";
  /** Where the thumb's centre stood along the track when the covered marks were last marked. */
  let laidThumb = NaN;
  // Re-laid out only when the slider's box changes, never measured every frame. The row is watched too, because the
  // slider can move inside it without changing size; a row that only changes width (its time growing a digit, say)
  // leaves the slider's box, and so the marks, the label and an open list, as they are.
  let dirty = true;
  const Observer = doc.defaultView?.ResizeObserver;
  const resized = Observer ? new Observer(() => { dirty = true; }) : null;
  resized?.observe(el);
  resized?.observe(seek);
  let items: { x: number; events: ReplayEvent[]; button: HTMLButtonElement; reach: number }[] = [];
  let openItem: (typeof items)[number] | null = null;
  /** A list a mouse opened by pointing stays open when that mouse then clicks; only a list a click opened toggles. */
  let openedByPointing = false;
  /** The mark the label shows, so a new layout can move the label with it. */
  let chipEvent: ReplayEvent | null = null;
  /** True while a new layout swaps the marks and gives focus back: that focus move is not a person's, so it shows no
   * label and closes no list. */
  let relaying = false;
  let chipTimer: ReturnType<typeof setTimeout> | null = null;
  /** A pointed-at label that names a drawn colony stays a moment after the mouse leaves its mark, so the mouse can reach
   * the name and its note; a label without one hides at once, as it always has. */
  let chipLeaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** The match's drawn colony names, whose words carry their source notes; none for the rated names. */
  const drawn = names.length === 2 && isClassicColonyNames(names) ? null : names;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  const px = (name: string, fallback: number) => {
    const value = parseFloat(doc.defaultView?.getComputedStyle(el).getPropertyValue(name) ?? "");
    return Number.isFinite(value) ? value : fallback;
  };
  /** A chip or list over the row, centred on x but ending left of the Seeking chip's place, inside the row. */
  const place = (node: HTMLElement, x: number) => {
    const width = node.offsetWidth;
    const right = el.clientWidth - px("--aw-mark-reserve", 84);
    node.style.left = `${Math.max(0, Math.min(seek.offsetLeft + x - width / 2, right - width))}px`;
  };
  /** A group's list stands on the line over the row and grows upward over the board: it is held to the room between the
   * row's top and the board's top (or the window's, if higher), never under two and a half lines, and scrolls inside
   * past that (replay-marks.css), so every line of a long group stays reachable and none hides under the panels above
   * the board. */
  const fitList = (x: number) => {
    // Below the board the list is in flow; the containing panel scrolls, not the list.
    if (el.closest?.(".d1-below")) {
      list.style.maxHeight = "";
      list.style.left = "";
      return;
    }
    const board = el.closest?.(BOARD_AREA)?.getBoundingClientRect().top ?? 0;
    const room = el.getBoundingClientRect().top - Math.max(0, board) - LIST_GAP - LIST_MARGIN;
    const row = list.children[0] as HTMLElement;
    const least = row.offsetHeight * 2.5 + LIST_PADDING;
    list.style.maxHeight = `${Math.floor(Math.max(least, room))}px`;
    place(list, x);
  };
  // The panel can move under an open label (scrolling or the facts row collapsing during a seek).
  // Refit on clipping rather than reading layout on every playback frame.
  const fitChipSide = () => {
    const panel = el.closest?.(".d1-below");
    if (!panel || chip.hidden) return;
    const bounds = panel.getBoundingClientRect(), row = el.getBoundingClientRect();
    const below = Math.min(bounds.bottom, doc.defaultView!.innerHeight) - row.bottom;
    const above = row.top - Math.max(bounds.top, 0);
    chip.classList.toggle("is-above", below < chip.getBoundingClientRect().height + 4 && above > below);
  };
  const Intersection = doc.defaultView?.IntersectionObserver;
  const chipVisibility = Intersection ? new Intersection(entries => {
    if (entries.some(e => e.intersectionRatio < 1)) fitChipSide();
  }, { threshold: [0, 1] }) : null;
  const words = (node: HTMLElement, e: ReplayEvent) => {
    node.replaceChildren();
    const glyph = doc.createElement("span");
    glyph.className = `aw-mark-icon ${e.kind}${e.colony === null ? "" : ` c${e.colony}`}`;
    glyph.innerHTML = glyphMarkup(e.kind);
    const text = doc.createElement("span");
    text.className = "aw-mark-words";
    const [kind, ...rest] = markWords(e, names);
    const at = rest.pop()!;
    const label = doc.createElement("span");
    label.className = "aw-mark-kind";
    label.textContent = `${kind} · `;
    text.append(label);
    if (rest.length) {
      const colony = doc.createElement("span");
      colony.className = `aw-mark-colony c${e.colony}`;
      colony.textContent = rest[0]!;
      const note = drawn ? colonyNameNote(rest[0]!) : null;
      if (note) colony.setAttribute("title", note);
      const separator = doc.createElement("span");
      separator.className = "aw-mark-separator";
      separator.textContent = " · ";
      text.append(colony, separator);
    }
    const when = doc.createElement("b");
    when.textContent = at;
    text.append(when);
    node.append(glyph, text);
  };
  const showChip = (e: ReplayEvent, x: number, forMs: number | null) => {
    if (chipTimer) clearTimeout(chipTimer);
    chipTimer = null;
    if (chipLeaveTimer) clearTimeout(chipLeaveTimer);
    chipLeaveTimer = null;
    closeList();
    words(chip, e);
    chipEvent = e;
    chip.hidden = false;
    place(chip, x);
    fitChipSide();
    chipVisibility?.observe(chip);
    if (forMs !== null) chipTimer = setTimeout(hideChip, forMs);
  };
  const hideChip = () => {
    if (chipTimer) clearTimeout(chipTimer);
    if (chipLeaveTimer) clearTimeout(chipLeaveTimer);
    chipVisibility?.unobserve(chip);
    chipTimer = chipLeaveTimer = null; chipEvent = null; chip.hidden = true;
  };
  /** The mouse left a mark: a label naming a drawn colony waits for it (laterClose's wait), any other hides now. */
  const leaveChip = () => {
    const noted = drawn !== null && chipEvent !== null && chipEvent.colony !== null;
    if (!noted) return hideChip();
    if (chipLeaveTimer) clearTimeout(chipLeaveTimer);
    chipLeaveTimer = setTimeout(hideChip, 200);
  };
  chip.onpointerenter = (event: PointerEvent) => { if (mouse(event) && chipLeaveTimer) { clearTimeout(chipLeaveTimer); chipLeaveTimer = null; } };
  chip.onpointerleave = (event: PointerEvent) => { if (mouse(event) && !chipTimer) hideChip(); };
  const jump = (e: ReplayEvent, x: number) => {
    recording.seek(e.ms);
    showChip(e, x, LABEL_MS);
  };
  const closeList = (refocus = false) => {
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = null;
    if (!openItem) return;
    openItem.button.setAttribute("aria-expanded", "false");
    if (refocus) openItem.button.focus();
    openItem = null;
    list.hidden = true;
    list.replaceChildren();
  };
  const openList = (item: (typeof items)[number]) => {
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = null;
    if (openItem === item) return;
    closeList();
    hideChip();
    openItem = item;
    openedByPointing = false;
    item.button.setAttribute("aria-expanded", "true");
    for (const e of item.events) {
      const row = doc.createElement("button");
      row.type = "button";
      row.className = "aw-mark-row";
      row.setAttribute("role", "menuitem");
      const parts = markWords(e, names);
      row.setAttribute("aria-label", parts.join(", "));
      row.title = parts.join(" · ");
      words(row, e);
      // The group as now laid out: a new layout may have moved it since its list opened.
      row.onclick = () => { const at = openItem ?? item; closeList(); at.button.focus(); jump(e, at.x); };
      list.append(row);
    }
    list.hidden = false;
    fitList(item.x);
    list.scrollTop = 0;
  };
  const laterClose = () => { if (closeTimer) clearTimeout(closeTimer); closeTimer = setTimeout(() => closeList(), 200); };
  // Pointing (a mouse, not a touch, whose taps also report entering) opens a group's list and shows a mark's label.
  const mouse = (event: PointerEvent) => event.pointerType === "mouse";
  list.onpointerenter = (event: PointerEvent) => { if (mouse(event) && closeTimer) { clearTimeout(closeTimer); closeTimer = null; } };
  list.onpointerleave = (event: PointerEvent) => { if (mouse(event)) laterClose(); };
  list.onkeydown = (event: KeyboardEvent) => { if (event.key === "Escape") closeList(true); };
  const outside = (event: Event) => {
    const target = event.target as Node | null;
    if (openItem && target && !list.contains(target) && !openItem.button.contains(target)) closeList();
  };
  doc.addEventListener?.("pointerdown", outside);
  const layout = () => {
    const duration = recording.duration;
    if (!events || !duration) return;
    if (!dirty && laidOut === events && laidDuration === duration) return;
    dirty = false;
    const fitOutlines = px("--aw-fit-mark-outlines", 0) === 1;
    const textSize = fitOutlines ? doc.defaultView!.getComputedStyle(el).fontSize : "";
    const box = `${seek.offsetLeft},${seek.offsetTop},${seek.offsetWidth},${seek.offsetHeight},${textSize}`;
    if (box === laidBox && laidOut === events && laidDuration === duration) return;
    laidBox = box;
    laidOut = events;
    laidDuration = duration;
    laidThumb = NaN;
    const width = trackWidth = seek.offsetWidth;
    // An open list and a shown label stay open across a new layout and move with their marks (below); the mark that
    // held focus keeps it.
    const wasOpen = openItem?.events ?? null;
    const focused = items.find(item => item.button === doc.activeElement)?.events ?? null;
    // The glyph fills 12 of its 16-unit box; the thumb covers a mark (or a group's count) its own half width overlaps.
    const glyphReach = THUMB_INSET + px("--aw-mark-size", 16) * 0.375;
    layer.style.left = `${seek.offsetLeft}px`;
    layer.style.width = `${width}px`;
    // The marks being replaced say nothing as they go: losing focus by removal is not a person moving it.
    for (const item of items) item.button.onfocus = item.button.onblur = null;
    layer.replaceChildren();
    let groups = groupMarks(events, duration, width, px("--aw-mark-gap", 18));
    if (fitOutlines && groups.length > 1) {
      // Measure the same badge the reader sees, including padding and extra digits, before
      // binding the final buttons and their menus. Counts use tabular digits.
      const probe = doc.createElement("button"), count = doc.createElement("span");
      probe.className = "aw-mark group"; count.className = "aw-mark-count";
      probe.append(count); layer.append(probe); el.append(layer);
      const radii = new Map<number, number>();
      groups = joinOverlappingMarks(groups, width, n => {
        if (n === 1) return px("--aw-mark-size", 16) / 2 + FOCUS_RING;
        const digits = String(n).length;
        if (!radii.has(digits)) {
          count.textContent = String(n);
          radii.set(digits, count.getBoundingClientRect().width / 2 + FOCUS_RING);
        }
        return radii.get(digits)!;
      });
      probe.remove();
    }
    items = groups.map(group => {
      const button = doc.createElement("button");
      button.type = "button";
      button.style.left = `${group.x}px`;
      const first = group.events[0]!;
      if (group.events.length === 1) {
        button.className = `aw-mark ${first.kind}${first.colony === null ? "" : ` c${first.colony}`}`;
        button.setAttribute("aria-label", markWords(first, names).join(", "));
        button.innerHTML = glyphMarkup(first.kind);
      } else {
        button.className = "aw-mark group";
        button.setAttribute("aria-label", `${group.events.length} marks, ${replayTime(first.ms)} to ${replayTime(group.events.at(-1)!.ms)}`);
        button.setAttribute("aria-haspopup", "menu");
        button.setAttribute("aria-expanded", "false");
        const count = doc.createElement("span");
        count.className = "aw-mark-count";
        count.textContent = String(group.events.length);
        button.append(count);
      }
      const item = { ...group, button, reach: glyphReach };
      if (group.events.length === 1) {
        button.onclick = () => jump(first, group.x);
        button.onpointerenter = (event: PointerEvent) => { if (mouse(event)) showChip(first, group.x, null); };
        button.onpointerleave = (event: PointerEvent) => { if (mouse(event) && !chipTimer) leaveChip(); };
        button.onfocus = () => { if (!relaying) showChip(first, group.x, null); };
        button.onblur = () => { if (!relaying && !chipTimer) hideChip(); };
      } else {
        // A keyboard press (a click with no pointer detail) also moves focus into the list, to its first line.
        button.onclick = (event: MouseEvent) => {
          if (openItem === item && event.detail !== 0 && !openedByPointing) return closeList();
          openList(item);
          openedByPointing = false;
          if (event.detail === 0) (list.children[0] as HTMLElement | undefined)?.focus();
        };
        button.onpointerenter = (event: PointerEvent) => {
          if (!mouse(event)) return;
          const opening = openItem !== item;
          openList(item);
          if (opening) openedByPointing = true;
        };
        button.onpointerleave = (event: PointerEvent) => { if (mouse(event)) laterClose(); };
        button.onkeydown = (event: KeyboardEvent) => { if (event.key === "Escape") closeList(true); };
      }
      layer.append(button);
      return item;
    });
    el.append(layer, chip, list);
    // Read the laid-out badges together, after insertion: their em size and digit count both affect the reach.
    const counts = items.filter(item => item.events.length > 1).map(item => {
      const badge = item.button.children[0] as HTMLElement;
      return { item, half: (fitOutlines ? badge.getBoundingClientRect().width : badge.offsetWidth) / 2, height: badge.offsetHeight };
    });
    // Keep the painted pill (including its 2px outline and 2px offset) in the masked layer.
    // Only its visual centre moves: list entries still seek to the recorded event times.
    let height = seek.offsetHeight;
    for (const { item, half, height: badgeHeight } of counts) {
      item.x = countX(item.x, width, half + FOCUS_RING);
      item.button.style.left = `${item.x}px`;
      item.reach = THUMB_INSET + half;
      height = Math.max(height, badgeHeight + 2 * FOCUS_RING);
    }
    layer.style.top = `${seek.offsetTop + (seek.offsetHeight - height) / 2}px`;
    layer.style.height = `${height}px`;
    const same = (a: readonly ReplayEvent[], b: readonly ReplayEvent[]) => a.length === b.length && a.every((e, i) => e === b[i]);
    if (focused) {
      relaying = true;
      try { items.find(item => same(item.events, focused))?.button.focus(); } finally { relaying = false; }
    }
    if (wasOpen) {
      // The group may have joined or split at the new width; a list for a group that no longer exists closes.
      const now = items.find(item => same(item.events, wasOpen));
      if (now) {
        openItem = now;
        now.button.setAttribute("aria-expanded", "true");
        fitList(now.x);
      } else {
        openItem = null;
        list.hidden = true;
        list.replaceChildren();
      }
    }
    const shown = chipEvent;
    if (shown && !chip.hidden) place(chip, items.find(item => item.events.includes(shown))?.x ?? markX(shown.ms, duration, width));
  };
  /** The marks stop being valid while a corrected-length read is pending (Recording.events and duration go null): the
   * old buttons, an open list and a shown label go with them, and the next marks are laid out afresh on the new length. */
  const clearMarks = () => {
    if (!items.length && laidOut === null) return;
    closeList();
    hideChip();
    // The marks going say nothing as they go: losing focus by removal is not a person moving it.
    for (const item of items) item.button.onfocus = item.button.onblur = null;
    layer.replaceChildren();
    items = [];
    laidOut = null;
    laidThumb = NaN;
  };
  /** As drawn, the marks lie on the track under the thumb: the layer is cut away in the thumb's shape, and a mark the
   * thumb covers takes no pointer, so the thumb stays the target there. Keyboard focus still reaches it. */
  const underThumb = () => {
    const duration = recording.duration;
    if (!duration || !items.length) return;
    const thumb = markX(Number(seek.value), duration, trackWidth);
    if (Math.abs(thumb - laidThumb) < 0.25) return;
    laidThumb = thumb;
    layer.style.setProperty("--aw-thumb-x", `${thumb.toFixed(1)}px`);
    for (const item of items) item.button.classList.toggle("is-covered", Math.abs(item.x - thumb) < item.reach);
  };
  const update = () => {
    const duration = recording.duration;
    speed.disabled = recording.error !== null;
    seek.disabled = duration === null || duration === 0 || recording.error !== null;
    seek.max = String(duration ?? 0);
    if (!interacting) seek.value = String(recording.seekTarget ?? recording.position);
    preview();
    // Keep this line's height reserved from mount, so discovery and seeking move no other controls.
    const text = recording.error ? "Recording unavailable" : recording.seeking ? "Seeking…" : duration === null
      ? recording.durationError ? "Duration unavailable — playback continues" : "Loading replay duration…" : "";
    if (state.textContent !== text) state.textContent = text;
    el.setAttribute("aria-busy", String(recording.seeking));
    events = recording.events;
    if (recording.error) return;
    if (events && events.length && duration) { layout(); underThumb(); }
    else clearMarks();
  };
  update();
  return { el, update, close: () => {
    if (chipTimer) clearTimeout(chipTimer);
    if (chipLeaveTimer) clearTimeout(chipLeaveTimer);
    if (closeTimer) clearTimeout(closeTimer);
    doc.removeEventListener?.("pointerdown", outside);
    chipVisibility?.disconnect();
    resized?.disconnect();
    el.remove();
  } };
}
