// The watch and replay screen's colony panels, mounted in the test DOM port: each agent row and the one-player heading
// read one player line in the Matches order, the rating is the cyan figure with its "± RD" in the tip on hover, tap or
// focus, and the colony's result joins the line once the match has ended. Not rendering evidence.
import { describe, expect, it } from "vitest";
import { Frame, type Board } from "../../../web/src/buffer.ts";
import { SUB_TILE, type StreamAgent, type StreamResult } from "../../../src/live/format.ts";
import { mountTeams } from "../../../web/src/ui/deck/pane.ts";
import type { HudActions, HudView } from "../../../web/src/ui/types.ts";
import { dom, ElementPort } from "../pages/dom.ts";

const TICK = 600;
function agent(colony: 0 | 1, identity: StreamAgent["identity"] | null, model: string, extra: Partial<StreamAgent> = {}): StreamAgent {
  return { ...(identity === null ? {} : { identity }), colony, modelLabel: model, joinTick: 0, lastCallTick: TICK - 20, prevCallTick: TICK - 40,
    order: "forage", orderX: 0, orderY: 0, intent: "", ...extra };
}
function frameOf(agents: StreamAgent[], result: StreamResult | null = null): Frame {
  const f = new Frame();
  f.tick = TICK; f.targetMs = TICK * 100;
  const b: Board = {
    setup: { mapW: 64, mapH: 48, ticksPerSecond: 10, matchTicks: 18000, idleTicks: 1800, overrunRadiusTiles: 3,
      queens: [[8 * SUB_TILE, 20 * SUB_TILE], [50 * SUB_TILE, 20 * SUB_TILE]], rated: true, rules: "redesign" },
    queens: [], territory: new Uint8Array(0), held: [0, 0], marks: [], agents, overrun: [0, 0], overrunRequired: 100, deaths: [0, 0],
    result, food: new Uint32Array(0), hatch: { cost: 3, intervalTicks: 20, cap: 512 },
    stores: [{ food: 0, nextHatchTick: TICK + 10, nextCost: 3 }, { food: 0, nextHatchTick: TICK + 10, nextCost: 3 }],
  } as unknown as Board;
  f.board = b;
  return f;
}

function mounted(panel?: ElementPort) {
  const port = dom();
  const picked: number[] = [];
  const actions = { hover() {}, pointOrder() {}, select() {}, selectAgent: (index: number) => picked.push(index), focusMark() {} } as unknown as HudActions;
  const economy = [port.doc.createElement("div"), port.doc.createElement("div")] as unknown as [HTMLElement, HTMLElement];
  const teams = mountTeams(port.doc, actions, { search: () => "", economy, ...(panel ? { narrowScroller: panel as unknown as HTMLElement } : {}) });
  // On a phone the colonies sit in the panel that scrolls below the board.
  const holder = panel ?? port.body;
  if (panel) port.body.append(panel);
  for (const team of teams.teams) holder.append(team as unknown as ElementPort);
  const update = (frame: Frame, rosterHandles: ReadonlyMap<string, string> | undefined = new Map([["kite", "kite"]])) => teams.update({ frame, rosterHandles, connection: "live", board: "3d", selected: null, selectedAgent: picked.at(-1) ?? -1, mode: null, stalled: false } as HudView, false);
  const team = (colony: 0 | 1) => teams.teams[colony] as unknown as ElementPort;
  /** A part's visible words: hidden parts and screen-reader-only text left out. */
  const parts = (node: ElementPort): string => node.hidden ? "" : node.tag === "#text" ? node.textContent
    : node.children.length === 0 ? node.textContent : node.children.map(parts).filter(Boolean).join(" ");
  const shown = (node: ElementPort): string => parts(node).replace(/\s+/g, " ").trim();
  const tip = () => team(0).byClass("d1-tip")[0]!;
  return { port, update, team, shown, tip, picked };
}

const kite = { displayName: "kite", elo: 1540.4, rd: 87.2 };
const house = { displayName: "antwars/gpt-6-luna", elo: 1979 };

describe("a colony panel's player line", () => {
  it("keeps unconfirmed public-looking names as plain text, then links only the confirmed seat", () => {
    const m = mounted(), frame = frameOf([agent(0, {displayName: "sample-orbit"}, ""), agent(1, {displayName: "sample-ray"}, "")]);
    m.update(frame, new Map());
    expect(m.team(0).byClass("aw-user-link")).toHaveLength(0);
    m.update(frame, new Map([["sample-ray", "sample-wing"]]));
    expect(m.team(0).byClass("aw-user-link")).toHaveLength(0);
    expect(m.team(1).byClass("aw-user-link").map(a => a.href)).toContain("/?page=users&user=sample-wing");
  });

  it("reads name, model, level and Fast, then the cyan figure alone, in each agent row; no Rating word, no quiet level", () => {
    const m = mounted();
    m.update(frameOf([agent(0, house, "openai/gpt-6-luna"), agent(1, kite, "openai/gpt-6.1-terra", { thinkingLevel: "high", serviceTier: "fast" })]));
    const rows = [0, 1].map(colony => m.team(colony as 0 | 1).byClass("d1-who")[0]!);
    expect(rows.map(m.shown)).toEqual(["GPT-6 Luna max Fast 1979", "kite GPT-6.1 Terra high Fast 1540"]);
    expect(rows[1]!.children.filter(part => !part.hidden).map(part => part.className)).toEqual(["d1-title-box", "d1-model-box", "d1-tag d1-elo"]);
    const builder = m.team(1).byClass("aw-user-link")[0]!;
    expect(builder.href).toBe("/?page=users&user=kite");
    const pick = m.team(1).byClass("d1-agent-pick")[0]!;
    expect(pick.getAttribute("aria-label")).toMatch(/^Select agent.*Rating 1540.*badge/);
    expect(pick.getAttribute("aria-label")).not.toContain("kite");
    expect(rows[1]!.byClass("d1-title")[0]!.getAttribute("aria-hidden")).toBeNull();
    expect(rows[0]!.byClass("d1-title")[0]!.getAttribute("aria-hidden")).toBe("true");
    expect(pick.contains(builder)).toBe(false); pick.click(); expect(m.picked).toEqual([1]);
    expect(m.team(0).byClass("aw-user-link").length).toBe(0);
    const all = m.team(0).textContent + m.team(1).textContent;
    expect(all).not.toContain("Rating");
    expect(all).not.toContain("(high)");
    // A label with nothing after its provider prefix keeps the whole label, with its level and Fast.
    const bare = mounted();
    bare.update(frameOf([agent(0, house, "openai/gpt-6-luna"), agent(1, kite, "local/", { thinkingLevel: "high", serviceTier: "fast" })]));
    expect(bare.shown(bare.team(1).byClass("d1-who")[0]!)).toBe("kite local/ high Fast 1540");
    // Only whitespace after the prefix is nothing too: the whole label shows, badges kept.
    const spaced = mounted();
    spaced.update(frameOf([agent(0, house, "openai/gpt-6-luna"), agent(1, kite, "local/ ", { thinkingLevel: "high", serviceTier: "fast" })]));
    expect(spaced.shown(spaced.team(1).byClass("d1-who")[0]!)).toMatch(/^kite local\/\s+high Fast 1540$/);
    // One seat a colony: no heading line, from the first frame on.
    expect([0, 1].map(colony => m.team(colony as 0 | 1).byClass("d1-team-player")[0]!.hidden)).toEqual([true, true]);
  });

  it("shows the rating's ± RD in the tip on hover and keyboard focus, and also opens its card on tap", () => {
    const m = mounted();
    const frame = frameOf([agent(0, house, "openai/gpt-6-luna"), agent(1, kite, "openai/gpt-6.1-terra")]);
    m.update(frame);
    const rowElo = (colony: 0 | 1) => m.team(colony).byClass("d1-who")[0]!.byClass("d1-elo")[0]!;
    const elo = rowElo(1);
    expect(elo.getAttribute("data-rd")).toBe("");
    elo.fire("pointerenter", { pointerType: "mouse" });
    expect([m.tip().hidden, m.tip().textContent]).toEqual([false, "± 87"]);
    elo.fire("pointerleave", { pointerType: "mouse", relatedTarget: null });
    expect(m.tip().hidden).toBe(true);
    const row = m.team(1).byClass("d1-agent-pick")[0]! as ElementPort & { matches(selector: string): boolean };
    row.matches = selector => selector === ":focus-visible";
    row.fire("focus");
    expect([m.tip().hidden, m.tip().textContent]).toEqual([false, "± 87"]);
    // A rating without an RD (an older stream) shows the figure with no tip.
    const plain = rowElo(0);
    expect(plain.getAttribute("data-rd")).toBeNull();
    row.fire("blur");
    plain.fire("pointerenter", { pointerType: "mouse" });
    expect(m.tip().hidden).toBe(true);
    expect(m.picked).toEqual([]);
    elo.fire("click", { stopPropagation() {} });
    m.update(frame);
    expect(m.picked).toEqual([1]);
    expect(row.getAttribute("aria-current")).toBe("true");
    const card = m.team(1).byClass("d1-selected")[0]!;
    expect(card.focused).toBe(true);
    // Focusing the card can scroll the tag out from under the pointer.
    row.fire("blur");
    elo.fire("pointerleave", { pointerType: "mouse", relatedTarget: card });
    expect([m.tip().hidden, m.tip().textContent]).toEqual([false, "± 87"]);
    m.port.events.fire("pointerdown", { target: card });
    expect(m.tip().hidden).toBe(true);
  });

  it("gives one player holding every seat its line once in the heading: name, model, badges, rating, ×N, its rating focusable", () => {
    const m = mounted();
    const seats = (colony: 0 | 1, name: string, identity: { elo: number; rd?: number }, model: string, extra: Partial<StreamAgent> = {}) =>
      [1, 2, 3, 4].map(seat => agent(colony, { elo: identity.elo, ...(identity.rd === undefined ? {} : { rd: identity.rd }), displayName: `${name} #${seat}` }, model, extra));
    m.update(frameOf([...seats(0, "antwars/k3-1-pro-highspeed", { elo: 1662, rd: 60 }, "k"), ...seats(1, "kite", kite, "openai/gpt-6.1-terra", { thinkingLevel: "max" })]));
    const head = (colony: 0 | 1) => m.team(colony).byClass("d1-team-player")[0]!;
    expect([m.shown(head(0)), m.shown(head(1))]).toEqual(["K3.1 Pro Highspeed high 1662 ×4", "kite GPT-6.1 Terra max 1540 ×4"]);
    expect(head(1).byClass("aw-user-link")[0]!.href).toBe("/?page=users&user=kite");
    expect(m.team(0).byClass("d1-agent")).toHaveLength(0);
    expect(m.team(0).byClass("d1-member")).toHaveLength(4);
    const elo = head(1).byClass("d1-elo")[0]!;
    expect([elo.tabIndex, elo.getAttribute("aria-label")]).toEqual([0, "Rating 1540 ± 87"]);
    elo.fire("focus");
    expect([m.tip().hidden, m.tip().textContent]).toEqual([false, "± 87"]);
    elo.fire("blur");
    elo.fire("click", { stopPropagation() {} });
    expect([m.tip().hidden, m.tip().textContent, m.picked]).toEqual([false, "± 87", []]);
  });

  it("adds WINNER, DRAW or ABANDONED in the colony's ink once the match has ended, and nothing before", () => {
    const m = mounted();
    const agents = [agent(0, house, "openai/gpt-6-luna"), agent(1, kite, "openai/gpt-6.1-terra")];
    const results = (colony: 0 | 1) => m.team(colony).byClass("d1-who")[0]!.byClass("d1-outcome").filter(node => !node.hidden).map(node => [node.textContent, node.className]);
    m.update(frameOf(agents));
    expect([results(0), results(1)]).toEqual([[], []]);
    const end = (result: Partial<StreamResult>) => ({ winner: null, reason: "time_up", decidedBy: "territory", tick: TICK, nextStartMs: null, ...result }) as StreamResult;
    m.update(frameOf(agents, end({ winner: 1 })));
    expect([results(0), results(1)]).toEqual([[], [["Winner", "d1-tag d1-outcome c1"]]]);
    m.update(frameOf(agents, end({ decidedBy: "draw" })));
    expect([results(0), results(1)]).toEqual([[["Draw", "d1-tag d1-outcome c0"]], [["Draw", "d1-tag d1-outcome c1"]]]);
    m.update(frameOf(agents, end({ winner: 0, reason: "abandoned" })));
    expect([results(0), results(1)]).toEqual([[["Abandoned", "d1-tag d1-outcome c0"]], [["Abandoned", "d1-tag d1-outcome c1"]]]);
  });

  it("shows a builder whose label only repeats its own name by its name alone, as a Matches line does", () => {
    const m = mounted();
    m.update(frameOf([agent(0, { displayName: "omp-dolphin", elo: 1351 }, "omp-dolphin/local"), agent(1, kite, "x")]));
    expect(m.shown(m.team(0).byClass("d1-who")[0]!)).toBe("omp-dolphin 1351");
  });

  it("keeps a tapped tip beside its rating tag or asterisk when the opened card scrolls the phone panel", () => {
    const box = (top: number, bottom: number, left = 0) => ({ top, bottom, left, right: left + 33, width: 33, height: bottom - top });
    const panel = Object.assign(new ElementPort(), { scrollHeight: 1200, clientHeight: 495, getBoundingClientRect: () => box(349, 844) });
    const m = mounted(panel);
    const frame = frameOf([agent(0, null, "anthropic/claude-haiku-5-5"), agent(1, kite, "openai/gpt-6.1-terra")]);
    m.update(frame);
    Object.assign(m.tip(), { offsetWidth: 60, offsetHeight: 30 });
    const at = (node: ElementPort, top: number) => { node.getBoundingClientRect = () => box(top, top + 14, 175); };
    const placed = () => [m.tip().hidden, m.tip().style.left, m.tip().style.top];
    for (const [colony, part, words] of [[1, "d1-elo", "± 87"], [0, "d1-ast-mark", "Self-reported:"]] as const) {
      const tag = m.team(colony).byClass("d1-who")[0]!.byClass(part)[0]!;
      at(tag, 674);
      tag.fire("click", { stopPropagation() {} });
      expect(placed()).toEqual([false, "163px", "694px"]);
      m.update(frame);
      const card = m.team(colony).byClass("d1-selected")[0]!;
      expect(card.focused).toBe(true);
      // The card taking focus scrolls the panel: the tip follows its tag, still open past the pointer leaving.
      at(tag, 374);
      panel.fire("scroll");
      expect(placed()).toEqual([false, "163px", "394px"]);
      expect(m.tip().textContent).toContain(words);
      tag.fire("pointerleave", { pointerType: "mouse", relatedTarget: card });
      expect(m.tip().hidden).toBe(false);
      // Wholly out of the panel's view, the tip hides with its tag and returns beside it.
      at(tag, 330);
      panel.fire("scroll");
      expect(m.tip().hidden).toBe(true);
      at(tag, 500);
      panel.fire("scroll");
      expect(placed()).toEqual([false, "163px", "520px"]);
      // Escape closes it, even while it is hidden with its tag; a later scroll leaves it closed.
      at(tag, 330);
      panel.fire("scroll");
      m.port.events.fire("keydown", { key: "Escape" });
      at(tag, 500);
      panel.fire("scroll");
      expect(m.tip().hidden).toBe(true);
    }
    // A panel that does not scroll (the desktop layout) never hides the tip.
    Object.assign(panel, { scrollHeight: 0, clientHeight: 0 });
    const elo = m.team(1).byClass("d1-who")[0]!.byClass("d1-elo")[0]!;
    at(elo, 200);
    elo.fire("pointerenter", { pointerType: "mouse" });
    expect(placed()).toEqual([false, "163px", "220px"]);
    // A tap elsewhere still closes it.
    m.port.events.fire("pointerdown", { target: panel });
    expect(m.tip().hidden).toBe(true);
  });

  it("keeps the asterisk after a self-reported model and the seat icons' tips", () => {
    const m = mounted();
    const frame = frameOf([agent(0, null, "anthropic/claude-haiku-5-5", { thinkingLevel: "medium" }), agent(1, kite, "x")]);
    m.update(frame);
    const who = m.team(0).byClass("d1-who")[0]!;
    expect(m.shown(who)).toBe("Claude Haiku 5.5 medium *");
    const ast = who.byClass("d1-ast-mark")[0]!;
    ast.fire("pointerenter", { pointerType: "mouse" });
    expect(m.tip().textContent).toContain("Self-reported:");
    expect(m.picked).toEqual([]);
    ast.fire("pointerleave", { pointerType: "mouse", relatedTarget: null });
    expect(m.tip().hidden).toBe(true);
    ast.fire("click", { stopPropagation() {} });
    m.update(frame);
    expect(m.picked).toEqual([0]);
    const card = m.team(0).byClass("d1-selected")[0]!;
    expect(card.focused).toBe(true);
    ast.fire("pointerleave", { pointerType: "mouse", relatedTarget: card });
    expect(m.tip().hidden).toBe(false);
    expect(m.tip().textContent).toContain("Self-reported:");
    m.port.events.fire("keydown", { key: "Escape" });
    expect(m.tip().hidden).toBe(true);
    const icon = m.team(1).byClass("d1-member")[0]!;
    icon.fire("pointerenter", { pointerType: "mouse" });
    expect(m.tip().textContent).toContain("Rating 1540");
  });
});
