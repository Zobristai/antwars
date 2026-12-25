// What the board hands the HUD at mount (ui/types.ts HudHost), which reads and borrows nothing from the board's hidden
// overlay root. Mounted on the test port; not visual
// evidence (the served build's captures are that).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamAgent, StreamMessage } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { Overlays } from "../../web/src/overlays.ts";
import { agentShade } from "../../web/src/squads.ts";
import { AGENT_HEADING, COPIED, mcpAddress } from "../../web/src/agent.ts";
import { BACK_TEXT, OFFER_TEXT, modeCopy } from "../../web/src/replay.ts";
import { mountDeckHud } from "../../web/src/ui/deck/hud.ts";
import type { HudActions, HudHost, HudView } from "../../web/src/ui/types.ts";
import type { ModeCopy } from "../../web/src/replay.ts";
import { dom, type ElementPort } from "./pages/dom.ts";

/**
 * The real HUD by default. With `fake.on`, a mount records what the host handed it and every view it published
 * instead, so the host's own wiring (Overlays) is observed without drawing a HUD.
 */
const fake = vi.hoisted(() => ({
  on: false,
  /** The window the next recorded HUD reports from the moment it mounts. */
  nextArea: null as { x0: number; y0: number; x1: number; y1: number } | null,
  mounted: [] as { context: unknown; update: ReturnType<typeof import("vitest").vi.fn>; destroy: ReturnType<typeof import("vitest").vi.fn>; area: { x0: number; y0: number; x1: number; y1: number } | null }[],
}));
vi.mock("../../web/src/ui/deck/hud.ts", async (original) => {
  const real = await original<typeof import("../../web/src/ui/deck/hud.ts")>();
  return { ...real, mountDeckHud: (context: HudHost) => fake.on ? recordMount(context) : real.mountDeckHud(context) };
});
function recordMount(context: HudHost) {
  const mounted = { context, update: vi.fn(), destroy: vi.fn(), area: fake.nextArea };
  fake.nextArea = null;
  fake.mounted.push(mounted);
  return { update: mounted.update, destroy: mounted.destroy, boardArea: () => mounted.area ?? undefined };
}

const actions = { hover() {}, trails() {}, tilt() {}, focusMark() {}, select() {}, selectAgent() {}, openSheet() {}, pointOrder() {} } as unknown as HudActions;

type Parts = Partial<Pick<HudHost, "tips" | "replay" | "teamView" | "waiting">>;
function mount(parts: Parts = {}) {
  const port = dom({ search: "" });
  Object.assign(port.win.location, { href: "https://antwars.example/?watch=1", pathname: "/" });
  const host = port.doc.createElement("div") as unknown as ElementPort;
  port.body.append(host);
  const context = { doc: port.doc, host, tips: [], replay: null, teamView: null, waiting: null, actions, ...parts } as unknown as HudHost;
  const hud = mountDeckHud(context);
  return { port, host, hud, root: host.children[0]! };
}
const part = (port: ReturnType<typeof dom>, cls: string) => {
  const node = port.doc.createElement("div") as unknown as ElementPort;
  node.className = cls;
  return node;
};

afterEach(() => { vi.unstubAllGlobals(); fake.on = false; fake.mounted.length = 0; fake.nextArea = null; });

describe("the HUD's status line from the shared view", () => {
  // Catches: the line going blank or losing Back to live once no hidden mode line exists to read.
  it("paints the state, the match's facts, the recording style and Back to live from view.mode", () => {
    const { hud, host } = mount();
    const show = (mode: ModeCopy, agents: StreamAgent[] | null = AGENTS) => {
      const frame = new Frame();
      if (agents) {
        const playback = new Playback(), m = match(1000, agents);
        playback.push(m, m.tick * TICK_MS);
        expect(playback.sample(m.tick * TICK_MS + RENDER_DELAY_MS, frame)).toBe(true);
      }
      hud.update({ frame, connection: "", board: "3d", selected: null, selectedAgent: -1, mode, stalled: false });
      const back = host.byClass("d1-back")[0]!, metadata = host.byClass("sb-metadata")[0]!;
      return { state: host.byClass("d1-mode")[0]!.textContent, dot: host.byClass("d1-dot")[0]!.dataset.kind,
        rule: host.byClass("d1-frame")[0]!.dataset.rule, facts: metadata.hidden ? [] : metadata.byClass("sb-meta-item").map(fact => fact.textContent),
        back: back.hidden || metadata.hidden ? null : [back.textContent, back.getAttribute("href")] };
    };
    const recording = modeCopy("replay", 3, false, "/", null, true);
    expect(show(recording)).toEqual({ state: "RECORDING", dot: "recording", rule: "double", facts: ["not live", "rated match", "3 agents"], back: [BACK_TEXT, "/?watch=1"] });
    expect(show(modeCopy("live", 2, false, "/", null, true))).toEqual({ state: "LIVE", dot: "live", rule: "solid", facts: ["rated match", "300\u00a0s policy delay"], back: null });
    // Live with no agents offers the recording elsewhere, never on the line.
    const empty = modeCopy("live", 0, false, "/", null, false);
    expect(empty.link).toEqual({ text: OFFER_TEXT, href: "?replay" });
    expect(show(empty, [])).toEqual({ state: "LIVE", dot: "live", rule: "solid", facts: ["unrated match", "No agents", "60\u00a0s policy delay"], back: null });
    // No match yet: the line says so, styled as not live, whatever the mode says.
    expect(show(recording, null)).toEqual({ state: "No live match", dot: "", rule: "hairline", facts: [], back: null });
  });
});

describe("the board's live controls handed to the HUD", () => {
  // Catches: a control, the tooltips or the no-board message lost once the HUD no longer finds them in the overlay root.
  it("places the tooltips at its root, the transport, the point-of-view choice first among the controls, and the no-board message over the window", () => {
    const port = dom();
    const tips = [part(port, "aw-tip"), part(port, "aw-tip")];
    const replay = part(port, "aw-replay-controls"), teamView = part(port, "aw-team-view"), waiting = part(port, "aw-waiting");
    const { root, host } = mount({ tips, replay, teamView, waiting } as unknown as Parts);
    expect(tips.map(t => t.parentElement)).toEqual([root, root]);
    const transport = host.byClass("d1-transport")[0]!;
    expect(replay.parentElement).toBe(transport);
    expect(transport.hidden).toBe(false);
    const controls = host.byClass("d1-controls")[0]!;
    expect(controls.children[0] === teamView).toBe(true);
    expect(controls.hidden).toBe(false);
    // Beside the window in the frame, not in it: the window is hidden from assistive technology.
    expect(waiting.parentElement?.className).toBe("d1-frame");
    expect(host.byClass("d1-window")[0]!.nextElementSibling === waiting).toBe(true);
  });

  it("shows no transport where no replay controls are given", () => {
    expect(mount().host.byClass("d1-transport")[0]!.hidden).toBe(true);
  });

  // Catches: Bring your agent losing its address and Copy on the match page, once nothing is borrowed.
  it("builds the HUD's own address row, whose Copy copies the page's MCP address and says so", async () => {
    const writes: string[] = [];
    const port = dom();
    Object.assign(port.win.navigator, { clipboard: { writeText: async (text: string) => { writes.push(text); } } });
    const host = port.doc.createElement("div") as unknown as ElementPort;
    port.body.append(host);
    mountDeckHud({ doc: port.doc, host, tips: [], replay: null, teamView: null, waiting: null, actions } as unknown as HudHost);
    // The result's own dialog and its Share link carry the same classes.
    const dialog = host.byClass("d1-dialog").find(d => d.byClass("aw-byoa-address").length > 0)!;
    expect(dialog.open).toBe(false);
    host.byClass("d1-agent-button").find(b => b.textContent === AGENT_HEADING)!.click();
    expect(dialog.open).toBe(true);
    const row = dialog.byClass("aw-byoa-address")[0]!;
    expect(row.byClass("aw-byoa-url")[0]!.textContent).toBe(mcpAddress("https://antwars.example"));
    row.byClass("aw-byoa-copy")[0]!.click();
    await vi.waitFor(() => expect(row.byClass("aw-byoa-note")[0]!.textContent).toBe(COPIED));
    expect(writes).toEqual(["https://antwars.example/mcp"]);
  });
});

// The host's own wiring, moved from the retired dock.test.ts (its host groups) and stage-sizing.test.ts: what Overlays
// hands a HUD, publishes to it, and keeps for the board, observed through recorded mounts.
const SUB = 256;
const hudAgent = (colony: 0 | 1, order: StreamAgent["order"], x: number, y: number): StreamAgent =>
  ({ colony, modelLabel: "", joinTick: 0, lastCallTick: 1000, prevCallTick: -1, order, orderX: x, orderY: y, intent: "" });
const AGENTS = [hudAgent(0, "attack", 50, 24), hudAgent(0, "forage", 0, 0), hudAgent(1, "hold", 10, 10)];
function match(tick: number, agents: StreamAgent[] = AGENTS): StreamMessage {
  return {
    tick,
    ants: { count: 0, id: new Uint32Array(0), x: new Uint16Array(0), y: new Uint16Array(0), heading: new Uint8Array(0), colony: new Uint8Array(0), agent: new Int16Array(0) },
    full: {
      match: 1,
      setup: { mapW: 64, mapH: 48, ticksPerSecond: 10, matchTicks: 18000, idleTicks: 300, overrunRadiusTiles: 2, queens: [[8 * SUB, 24 * SUB], [55 * SUB, 24 * SUB]] },
      territory: new Uint8Array(64 * 48), agents, marks: [], overrun: [0, 0], overrunRequired: 100, deaths: [0, 0], result: null,
    },
    events: [],
  };
}
/** A host on the test port with recorded HUDs, the board's handlers recorded, shown the opening board. */
function host(board: "3d" | "unavailable" = "3d") {
  fake.on = true;
  const port = dom();
  vi.stubGlobal("document", port.doc);
  vi.stubGlobal("window", port.win);
  const parent = port.doc.createElement("div") as unknown as ElementPort;
  port.body.append(parent);
  // The port's elements carry no ownerDocument; the page's parent is body.
  Object.assign(parent, { ownerDocument: port.doc });
  const targets: ([number, number] | null)[] = [], colours: number[] = [], hovers: number[] = [], calls: string[] = [];
  const overlays = new Overlays(parent as unknown as HTMLElement, {
    hover: (agent) => { hovers.push(agent); calls.push(`hover ${agent}`); },
    focusMark() {},
    target: (tile, colour) => { targets.push(tile); colours.push(colour); calls.push(`target ${tile}`); },
  }, board);
  const playback = new Playback();
  const frame = new Frame();
  const show = (m: StreamMessage) => {
    playback.push(m, m.tick * TICK_MS);
    expect(playback.sample(m.tick * TICK_MS + RENDER_DELAY_MS, frame)).toBe(true);
    overlays.update(frame);
    return frame;
  };
  show(match(1000));
  const mount = () => {
    overlays.mountHud({ deck: true, replay: null, teamView: null, waiting: null });
    return fake.mounted.at(-1)!;
  };
  return { port, parent, overlays, show, frame, mount, targets, colours, hovers, calls };
}
const lastView = (m: { update: ReturnType<typeof vi.fn> }) => m.update.mock.calls.at(-1)![0] as HudView;

describe("the HUD's host", () => {
  // The HUD's Agents rows lit an order only on pointer enter/leave, so a pointer held still
  // over a row kept an old tile lit. One owner (Overlays) holds the pointed agent and reads its tile from every frame.
  it("keeps the HUD's pointed order on the order each frame shows, and lets it go with its agent, the board or the pointer", () => {
    const { overlays, mount, show, targets, colours, frame } = host();
    const { pointOrder } = (mount().context as HudHost).actions;
    pointOrder(0);
    expect(targets.at(-1)).toEqual([50, 24]);
    // Lit in its agent's hue, not the page's ink.
    expect(colours.at(-1)).toBe(agentShade(0, 0, frame.board!.agents));
    expect(colours.at(-1)).not.toBe(0xffffff);
    // The pointer stays still while the order moves, then changes to one that goes nowhere, then targets again.
    show(match(1001, [hudAgent(0, "go_to", 40, 30), AGENTS[1]!, AGENTS[2]!]));
    expect(targets.at(-1)).toEqual([40, 30]);
    show(match(1002, [hudAgent(0, "forage", 0, 0), AGENTS[1]!, AGENTS[2]!]));
    expect(targets.at(-1)).toBeNull();
    show(match(1003, [hudAgent(0, "hold", 12, 13), AGENTS[1]!, AGENTS[2]!]));
    expect(targets.at(-1)).toEqual([12, 13]);
    pointOrder(-1);
    expect(targets.at(-1)).toBeNull();
    // Its agent leaves the stream: the light goes and does not come back with a later agent at that place.
    pointOrder(2);
    expect(targets.at(-1)).toEqual([10, 10]);
    show(match(1004, [AGENTS[0]!, AGENTS[1]!]));
    expect(targets.at(-1)).toBeNull();
    show(match(1005));
    expect(targets.at(-1)).toBeNull();
    // The board goes (stream lost): the light goes with it.
    pointOrder(2);
    expect(targets.at(-1)).toEqual([10, 10]);
    overlays.update(new Frame());
    expect(targets.at(-1)).toBeNull();
  });

  // Catches: a removed agent's squad left highlighted, or its selection kept, once no hidden roster rebuild clears them.
  it("lets a removed agent's hover and selection go with it, hover first, before the board's tile is sent", () => {
    const { overlays, mount, show, hovers, calls } = host();
    const { pointOrder } = (mount().context as HudHost).actions;
    overlays.selectAgent(2);
    overlays.setHover(2);
    pointOrder(2);
    expect(overlays.selectedAgent).toBe(2);
    calls.length = 0;
    // Agents 1 and 2 leave, 2 hovered, selected and pointed: its hover goes (the selection still lit), then its selection.
    show(match(1001, [AGENTS[0]!]));
    expect(overlays.selectedAgent).toBe(-1);
    expect(calls).toEqual(["hover 2", "hover -1", "target null"]);
    expect(hovers.at(-1)).toBe(-1);
    // An agent that stays keeps both.
    overlays.selectAgent(0);
    overlays.setHover(0);
    calls.length = 0;
    show(match(1002, [AGENTS[0]!]));
    expect(overlays.selectedAgent).toBe(0);
    expect(calls).toEqual([]);
  });

  // Regression caught: setOptions({ overlays: false }) hid only the overlay root, leaving the visible HUD showing.
  it("hides and shows the HUD with its controls, without unmounting it", () => {
    const { overlays, mount } = host();
    const mounted = mount();
    const node = (mounted.context as HudHost).host as unknown as ElementPort;
    expect(node.className).toBe("aw-hud");
    overlays.setVisible(false);
    expect(node.hidden).toBe(true);
    overlays.setVisible(true);
    expect(node.hidden).toBe(false);
    expect(mounted.destroy).not.toHaveBeenCalled();
    overlays.mountHud({ deck: true, replay: null, teamView: null, waiting: null });
    expect(fake.mounted).toHaveLength(1);
  });

  // The board and the page without one mount the shared Score Band and hand it the page's mode line and
  // playback stall from the board's own state.
  it.each(["3d", "unavailable"] as const)("mounts Score Band for %s and publishes the mode line and stall on change", (board) => {
    const { overlays, mount } = host(board);
    const m = mount();
    expect(lastView(m)).toMatchObject({ mode: null, stalled: false, board });
    const copy = { label: "LIVE · rated match", detail: "300 s behind the match", link: null };
    overlays.setMode(copy);
    expect(lastView(m)).toMatchObject({ mode: copy, stalled: false });
    const calls = m.update.mock.calls.length;
    overlays.setMode({ ...copy });
    overlays.setStalled(false);
    expect(m.update.mock.calls).toHaveLength(calls);
    overlays.setStalled(true);
    expect(lastView(m)).toMatchObject({ mode: copy, stalled: true, board });
  });

  // The board sets the stream line every frame; the HUD hears it only on a change,
  // while every frame still reaches the HUD through update.
  it("publishes the stream line to the HUD only when it changes, and every frame regardless", () => {
    const { overlays, mount, frame } = host();
    const { update } = mount();
    overlays.setLink("connecting");
    expect(update.mock.calls.at(-1)![0]).toMatchObject({ connection: "connecting" });
    const calls = update.mock.calls.length;
    overlays.setLink("connecting");
    expect(update.mock.calls).toHaveLength(calls);
    overlays.setLink("open");
    expect(update.mock.calls).toHaveLength(calls + 1);
    expect(update.mock.calls.at(-1)![0]).toMatchObject({ connection: "open" });
    overlays.update(frame);
    expect(update.mock.calls).toHaveLength(calls + 2);
    expect(update.mock.calls.at(-1)![0]).toMatchObject({ frame, connection: "open" });
  });

  // Catches: the board fitted to, or its labels kept clear of, the wrong area: the whole screen once a HUD has its
  // window, or a stale area after the HUD's window changes.
  it("gives the board the whole screen before the HUD mounts and the HUD's window after, with every other part blocked", () => {
    const { overlays, mount } = host();
    expect(overlays.boardArea(1440, 900)).toEqual({ x0: 0, y0: 0, x1: 1440, y1: 900 });
    expect(overlays.blocked()).toEqual([]);
    const mounted = mount();
    mounted.area = { x0: 24, y0: 100, x1: 1000, y1: 800 };
    expect(overlays.boardArea(1440, 900)).toEqual(mounted.area);
    expect(overlays.blocked()).toEqual([
      { x0: 0, y0: 0, x1: 1440, y1: 100 },
      { x0: 0, y0: 800, x1: 1440, y1: 900 },
      { x0: 0, y0: 100, x1: 24, y1: 800 },
      { x0: 1000, y0: 100, x1: 1440, y1: 800 },
    ]);
    mounted.area = { x0: 0, y0: 0, x1: 1440, y1: 700 };
    overlays.boardArea(1440, 900);
    expect(overlays.blocked()).toEqual([{ x0: 0, y0: 700, x1: 1440, y1: 900 }]);
  });

  // Catches: the first frame's labels placed under the HUD because its window is measured only on a later resize.
  it("measures the HUD's window as it mounts, so the first frame's labels keep clear of it", () => {
    const { overlays, mount } = host();
    overlays.boardArea(1440, 900);
    fake.nextArea = { x0: 0, y0: 50, x1: 1440, y1: 850 };
    mount();
    expect(overlays.blocked()).toEqual([{ x0: 0, y0: 0, x1: 1440, y1: 50 }, { x0: 0, y0: 850, x1: 1440, y1: 900 }]);
  });
});
