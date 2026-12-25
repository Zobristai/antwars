// Queens in a four-colony match's HUD: an order aimed at a queen names her and her colony, a guard for an agent's own, on
// the agent's card and in its colony's History; a queen founded there draws a crown in her own colony's ink. Mounted on
// the test port; reads the words and markup written, not pixels.
import { describe, expect, it } from "vitest";
import { Frame, type Board, type CommandEntry } from "../../../web/src/buffer.ts";
import { SUB_TILE } from "../../../src/live/format.ts";
import { SUPERCOLONY_NAMES } from "../../../src/sim/colonyNames.ts";
import { mountDeckHud } from "../../../web/src/ui/deck/hud.ts";
import type { HudActions, HudHost, HudView } from "../../../web/src/ui/types.ts";
import { dom, type ElementPort } from "../pages/dom.ts";

const TICK = 4000;
/** Each colony's queen tile on the four-colony board. */
const QUEEN_TILES = [[8, 8], [56, 8], [8, 56], [56, 56]] as const;
/** Each colony's ink, as the page's stylesheet names it. */
const INKS = ["var(--aw-k0, var(--aw-c0))", "var(--aw-k1, var(--aw-c1))", "var(--aw-k2)", "var(--aw-k3)"];
/** An order at each colony's queen by an agent of colony 0: a guard of its own, an attack on the rest. */
const ORDERS = ["guard Very Large Colony's Queen 1", "attack Lake Hodges Colony's Queen 1", "attack Sweetwater Colony's Queen 1", "attack Lake Skinner Colony's Queen 1"];

/** A four-colony frame with four agents, each of the colony given for it and each aiming an order at one colony's queen, 0 to 3. */
function frameOf(colonies: readonly number[], commands: readonly CommandEntry[] = []): Frame {
  const f = new Frame();
  f.tick = TICK; f.targetMs = TICK * 100; f.match = 1;
  const agent = (colony: number, target: number) => ({ colony, modelLabel: `m-${target}`, joinTick: 0, lastCallTick: TICK - 5, prevCallTick: TICK - 10,
    order: target === colony ? "go_to" : "attack", orderX: QUEEN_TILES[target]![0], orderY: QUEEN_TILES[target]![1], intent: "" });
  f.board = {
    setup: { mapW: 64, mapH: 64, ticksPerSecond: 10, matchTicks: 18000, idleTicks: 1800, overrunRadiusTiles: 3, rated: false, rules: "redesign",
      queens: QUEEN_TILES.map(([x, y]) => [x * SUB_TILE, y * SUB_TILE]), colonyNames: SUPERCOLONY_NAMES.map(n => n.label), colonies: 4 },
    queens: QUEEN_TILES.map(([x, y], colony) => ({ id: 0, colony, x: x * SUB_TILE, y: y * SUB_TILE, foundedTick: 0, lostTick: null, overrun: 0, hp: 40000 })),
    territory: new Uint8Array(0), held: [0, 0, 0, 0], marks: [], agents: colonies.map(agent),
    overrun: [0, 0, 0, 0], overrunRequired: 100, deaths: [0, 0, 0, 0], result: null,
    food: new Uint32Array(0), hatch: { cost: 3, intervalTicks: 20, cap: 512 },
    stores: [0, 1, 2, 3].map(() => ({ food: 5, nextHatchTick: TICK + 10, nextCost: 3 })),
  } as unknown as Board;
  f.commands.push(...commands);
  return f;
}

const actions = { hover() {}, select() {}, selectAgent() {}, focusMark() {}, pointOrder() {}, openSheet() {} } as unknown as HudActions;

function mount() {
  const port = dom({ search: "", wide: true });
  Object.assign(port.win.location, { href: "https://antwars.example/?watch=1", pathname: "/" });
  const host = port.doc.createElement("div") as unknown as ElementPort;
  port.body.append(host);
  const hud = mountDeckHud({ doc: port.doc, host, tips: [], replay: null, teamView: null, waiting: null, actions } as unknown as HudHost);
  const show = (frame: Frame, selectedAgent = -1, mode: HudView["mode"] = null) => hud.update({ frame, connection: "live", board: "3d", selected: null, selectedAgent, mode, stalled: false } as HudView);
  /** A colony's History rows. */
  const rows = (colony: number) => host.byClass("d1-timeline")[colony]!.byClass("d1-log");
  return { host, show, rows };
}
/** Whether a node and every ancestor is shown. */
const shown = (node: ElementPort) => { for (let at: ElementPort | null = node; at; at = at.parent) if (at.hidden) return false; return true; };
/** The ink of each crown drawn in a node, in order. */
const crowns = (node: ElementPort) => node.all().flatMap(part => [...part.html.matchAll(/<svg[^>]*stroke="([^"]*)"[^>]*><path d="M4 18h16/g)].map(match => match[1]));

describe("queens in the HUD with four colonies", () => {
  it("name each order's queen in words on the agent's card, colonies 2 and 3 included", () => {
    const { host, show } = mount();
    const said = [0, 1, 2, 3].map(agent => {
      show(frameOf([0, 0, 0, 0]), agent);
      const cards = host.byClass("d1-selected").filter(shown);
      expect(cards).toHaveLength(1);
      return cards[0]!.byClass("d1-sel-order")[0]!.byClass("d1-sel-line")[0]!.textContent;
    });
    expect(said).toEqual(ORDERS.map(order => `Squad order: ${order}`));
  });

  it("name each order's queen in words in History, colonies 2 and 3 included", () => {
    const { show, rows } = mount();
    show(frameOf([0, 0, 0, 0], QUEEN_TILES.map(([tileX, tileY], target) => ({ id: target + 1, tick: TICK - 40 + target, agent: target, colony: 0, call: "order", accepted: true,
      order: { kind: target === 0 ? "go_to" : "attack", tileX, tileY, intent: "" } }))));
    // Newest first.
    expect(rows(0).map(row => row.byClass("d1-log-text")[0]!.textContent).reverse()).toEqual(ORDERS);
    // A live viewer who arrives later reads each agent's standing order.
    const late = mount();
    late.show(frameOf([0, 0, 0, 0]), -1, { label: "LIVE · unrated match", detail: "", link: null });
    expect(late.rows(0).map(row => [row.classes().includes("is-arrival"), row.byClass("d1-log-text")[0]!.textContent])).toEqual(ORDERS.map(order => [true, order]));
  });

  it("draw a founded queen's crown in her own colony's ink in its History, and none for a refused founding", () => {
    const { show, rows } = mount();
    const found = (colony: number, accepted: boolean) => ({ id: colony * 2 + (accepted ? 2 : 1), tick: TICK - 40 + (accepted ? 1 : 0), agent: colony, colony, call: "found_queen", accepted }) as CommandEntry;
    show(frameOf([0, 1, 2, 3], [0, 1, 2, 3].flatMap(colony => [found(colony, false), found(colony, true)])));
    // Newest first: the founding, then the refusal before it.
    expect([0, 1, 2, 3].map(colony => rows(colony).map(crowns))).toEqual(INKS.map(ink => [[ink], []]));
  });
});
