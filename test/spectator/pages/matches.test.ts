// The Archive Matches page: one row layout for every list (the signed-off rows drawing), and a row link or rating badge
// keeps keyboard focus when another list settles and the page redraws. The test DOM tracks the document's active element,
// including when the focused node is removed; it is not native browser focus.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mountMatches } from "../../../web/src/pages/matches.ts";
import { colonyColours, colonyNameNote, colourCss } from "../../../src/sim/colonyNames.ts";
import type { LiveMatch, MatchesView, Recording, WaitingLobby } from "../../../web/src/matches-page/data.ts";
import { dom, type ElementPort } from "./dom.ts";

const live = (lobbyId: string): LiveMatch => ({ lobbyId, startedAt: Date.parse("2026-10-27T10:00:00Z"), rated: true, delaySeconds: 60, colonies: [[], []] });
const recording: Recording = {
  id: "2026-10-27T09-00-00-000Z-1", startedAt: "2026-10-27T09:00:00.000Z", endedAt: null, simulationEndedAt: null, winner: 0,
  reason: "queens_killed", decidedBy: null, seats: [{ seat: 0, colony: 0, modelLabel: "alice/local", thinkingLevel: null, serviceTier: null, handle: "alice" }, { seat: 1, colony: 1, modelLabel: "bob/local", thinkingLevel: null, serviceTier: null, handle: "bob" }], status: "complete", unavailable: [],
};

function page() {
  const port = dom();
  const host = port.doc.createElement("div");
  port.doc.body.append(host);
  const mounted = mountMatches(port.doc, host, { refresh() {}, more() {} });
  const active = () => port.doc.activeElement as unknown as ElementPort | null;
  const link = (key: string) => (host as unknown as ElementPort).all().find(node => node.tag === "a" && node.dataset.key === key)!;
  return { mounted, active, link, body: port.body };
}

describe("Matches row links keep focus across a redraw", () => {
  it("keeps a focused Watch link when Recordings settles", () => {
    const p = page();
    p.mounted.update({ waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [live("lobby-a")] }, recordings: { status: "loading", rows: [] }, next: null });
    const watch = p.link("live|wide|lobby-a");
    watch.focus();
    expect(p.active()).toBe(watch);
    p.mounted.update({ waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [live("lobby-a")] }, recordings: { status: "ready", rows: [recording] }, next: null });
    expect(watch.isConnected).toBe(false);
    expect(p.active()).not.toBe(p.body);
    expect(p.active()?.dataset.key).toBe("live|wide|lobby-a");
    expect(p.active()?.isConnected).toBe(true);
    p.mounted.destroy();
  });

  it("keeps the single Replay link focused when Live now changes", () => {
    const p = page();
    const view: MatchesView = { waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [] }, recordings: { status: "ready", rows: [recording] }, next: null };
    p.mounted.update(view);
    const replay = p.link(`rec|${recording.id}`);
    replay.focus();
    p.mounted.update({ ...view, live: { status: "ready", rows: [live("lobby-b")] } });
    expect(replay.isConnected).toBe(false);
    expect(p.active()?.dataset.key).toBe(`rec|${recording.id}`);
    expect(p.active()?.isConnected).toBe(true);
    p.mounted.destroy();
  });
});

describe("the band and its cyan Refresh", () => {
  it("holds the title and Refresh above the cards, and only Refresh carries the cyan class", () => {
    const p = page();
    p.mounted.update({ waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [live("lobby-c")] }, recordings: { status: "ready", rows: [recording] }, next: "next-page" });
    const root = p.body.byClass("d1p")[0]!;
    const band = root.byClass("d1p-band")[0]!;
    expect(band.byClass("d1p-title")[0]!.textContent).toBe("Matches");
    expect(root.byClass("d1p-rail")).toHaveLength(0);
    const cyan = root.byClass("d1p-refresh");
    expect(cyan.map(node => node.textContent)).toEqual(["Refresh"]);
    expect(band.all().includes(cyan[0]!)).toBe(true);
    // Waiting's challenge, Recordings' Load more and the row links are the cyan primary button, never the grey pill.
    const grey = root.byClass("d2-pill").filter(node => node.textContent !== "Refresh");
    expect(grey).toEqual([]);
    const more = root.all().find(node => node.dataset.key === "more")!;
    expect([more.tag, more.className, more.textContent]).toEqual(["button", "d1-agent-button", "Load more"]);
    const offer = root.all().find(node => node.dataset.key === "waiting-challenge")!;
    expect([offer.tag, offer.className, offer.textContent]).toEqual(["a", "d1-agent-button", "challenge a house handle"]);
    // Its words wrap inside the cyan button where a zoomed phone's card is narrower than them, as the challenge bubble's do.
    const css = readFileSync(new URL("../../../web/src/pages/archive.css", import.meta.url), "utf8");
    expect(css).toContain('.d1p .d1-agent-button[data-key="waiting-challenge"],\n.d1p .d1-agent-button[data-key="challenge-new"] { white-space: normal;');
    expect(grey.some(node => node.classes().includes("d1p-refresh"))).toBe(false);
    expect(root.byClass("d1p-row-pill").map(node => node.textContent)).toEqual(["Watch", "Watch"]);
    expect(root.byClass("d1p-row-pill").every(node => node.classes().includes("d1-agent-button") && !node.classes().includes("d2-pill"))).toBe(true);
    p.mounted.destroy();
  });
});

/** A stacked row's colonies as read: each colony's name, then its lines. */
function colonies(item: ElementPort): [string, string[]][] {
  const read: [string, string[]][] = [];
  for (const node of item.byClass("d1p-colonies")[0]!.children) {
    if (node.tag === "dt") read.push([node.textContent, []]);
    else read[read.length - 1]![1].push(...node.byClass("d1p-model").map(seat => seat.textContent));
  }
  return read;
}
const bodyRows = (table: ElementPort) => table.querySelectorAll("tr").filter(row => row.parent?.tag === "tbody");
/** A table row's cells as read: each cell's class and words, its lines' words where it holds player lines. */
const cells = (row: ElementPort) => row.children.map(cell => {
  const lines = cell.byClass("d1p-model");
  return [cell.className, lines.length > 0 ? lines.map(line => line.textContent) : cell.textContent];
});
/** A player line's parts in order, each by its role. */
const lineParts = (line: ElementPort): (string | string[])[][] => line.children.flatMap(node => {
  if ((node.classes().includes("d1p-name") || node.classes().includes("d1p-rec-name"))) return [["name", node.children.map(part => `${part.classes().filter(c => c !== "aw-user-link").join(" ")}:${part.textContent}`).filter(part => part !== ":" && part !== ": ")]];
  // A Recordings player's badges line holds the same badges a table's player line does, in the same order.
  if (node.classes().includes("d1p-rec-badges")) return lineParts(node);
  // A Recordings name stands in its place on the line, which holds nothing else.
  if (node.classes().includes("d1p-rec-who")) return lineParts(node);
  return [linePart(node)];
});
const linePart = (node: ElementPort): (string | string[])[] => {
  if (node.classes().includes("d1p-tags")) return ["badges", node.children.map(tag => tag.textContent)];
  if (node.classes().includes("d1p-elo-badge")) return ["rating", node.textContent];
  if ((node.classes().includes("d1p-count") || node.classes().includes("d1p-rec-count"))) return ["seats", node.children[0]!.textContent];
  if (node.classes().includes("d1p-result-tag")) return ["result", node.textContent];
  return ["other", node.textContent];
};
const css = () => readFileSync(new URL("../../../web/src/pages/archive.css", import.meta.url), "utf8");
/** A drawn node: its tag, classes, attributes, the element properties the pages set, inks, markup and words, and its children. */
function drawnTree(node: ElementPort): unknown {
  const { id, type, hidden, disabled, tabIndex, scope, colSpan, rowSpan, src, alt, title, target, rel } = node;
  return {
    tag: node.tag, className: node.className, attrs: Object.entries(node.attrs).sort(), dataset: Object.entries(node.dataset).sort(),
    props: { id, type, hidden, disabled, tabIndex, scope, colSpan, rowSpan, src, alt, title, target, rel },
    style: [...node.style.properties].sort(), html: node.html, text: node.textContent, children: node.children.map(drawnTree),
  };
}

const rated = (rating: number, rd = 80, ratedMatches = 12) => ({ rating, rd, ratedMatches });
const seat = (seatNo: number, colony: Recording["seats"][number]["colony"], modelLabel: string | null, handle: string | null, more: Partial<Recording["seats"][number]> = {}) =>
  ({ seat: seatNo, colony, modelLabel, thinkingLevel: null, serviceTier: null, handle, ...more });
const at = (id: string, fields: Partial<Recording>): Recording => ({ ...recording, id, ...fields });

function show(view: Partial<MatchesView>) {
  const p = page();
  p.mounted.update({ waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [] }, recordings: { status: "ready", rows: [] }, next: null, ...view });
  const [waiting, liveCard, recordings] = p.body.byClass("d1p-card");
  const parts = (card: ElementPort) => ({ card, table: card.byClass("d1p-wide")[0]!, list: (card.byClass("d1p-rec-rows")[0] ?? card.byClass("d1p-narrow")[0])! });
  return { p, waiting: parts(waiting!), live: parts(liveCard!), recordings: parts(recordings!) };
}

it("keeps the recorded seat label but links only to a verified present username", () => {
  const row = { ...recording, seats: [seat(0, 0, null, "sample-former", { rosterUser: "sample-present" }), seat(1, 1, null, "sample-released")] };
  const card = show({ recordings: { status: "ready", rows: [row] } }).recordings.card;
  expect(card.byClass("d1p-user").map(n => [n.textContent, n.tag, n.href || null]).sort()).toEqual([
    ["sample-former", "a", "/?page=users&user=sample-present"], ["sample-released", "span", null],
  ]);
});

describe("unassigned Free-for-all queue entries", () => {
  it("changes only the queued agent, preserving surrounding Waiting rows, Live now and Recordings across redraw", () => {
    const since = Date.parse("2026-11-11T05:01:00Z");
    const queued = { displayName: "eve", mode: "1v1" as const, waitingSeconds: 60, since };
    const lobby: WaitingLobby = { mode: "quadrants", size: 1, seated: 3, colonies: [["ann"], ["bob"], ["cat"], []], since, waitingSeconds: 30 };
    const rows: MatchesView["waiting"]["rows"] = [{ ...queued, displayName: "alice" }, queued, lobby, { ...queued, displayName: "bob", mode: "house-2v2" }];
    const view: MatchesView = { waiting: { status: "ready", rows }, live: { status: "ready", rows: [live("playing")] },
      recordings: { status: "ready", rows: [recording] }, next: null };
    const p = page();
    const snapshot = () => {
      const [waiting, liveCard, recordings] = p.body.byClass("d1p-card");
      const tableRows = waiting!.byClass("d1p-wide").flatMap(bodyRows);
      const phoneRows = waiting!.byClass("d1p-narrow")[0]!.children;
      return { unchangedWaiting: [0, 2, 3].map(index => [drawnTree(tableRows[index]!), drawnTree(phoneRows[index]!)]),
        live: drawnTree(liveCard!), recordings: drawnTree(recordings!) };
    };
    p.mounted.update(view);
    const before = snapshot();
    p.mounted.update({ ...view, waiting: { status: "ready", rows: [rows[0]!, { ...queued, mode: "quadrants" }, rows[2]!, rows[3]!] } });
    expect(snapshot()).toEqual(before);
    const waiting = p.body.byClass("d1p-waiting")[0]!;
    const tables = waiting.byClass("d1p-wide");
    expect(tables).toHaveLength(4);
    expect(tables.map(table => table.querySelectorAll("th").filter(head => head.scope === "col").map(head => head.textContent))).toEqual([
      ["Time", "Game type", "Very Large Colony", "Lake Hodges Colony", "Status", ""],
      ["Time", "Game type", "Agent", "Status", ""],
      ["Time", "Game type", "Colonies", "Status", ""],
      ["Time", "Game type", "Very Large Colony", "Lake Hodges Colony", "Status", ""],
    ]);
    p.mounted.destroy();
  });
});

describe("Waiting and Live keep their layout while Recordings uses colony slots", () => {
  const waitingRow = { displayName: "coffee-ant", mode: "1v1" as const, waitingSeconds: 60, since: Date.parse("2026-11-11T05:01:00Z"), rating: rated(1540) };
  const liveIndex: LiveMatch = { ...live("lobby-i"), matchType: { kind: "index", size: 1 }, colonies: [
    [{ displayName: "antwars/gpt-6-luna", rating: 1500, rd: 90, ratedMatches: 3 }], [{ displayName: "antwars/gpt-6-luna", rating: 1482, rd: 70, ratedMatches: 20 }]] };

  it("keeps Waiting and Live table heads and gives Recordings one nonrepeating head", () => {
    const { p, waiting, live: liveList, recordings } = show({ waiting: { status: "ready", rows: [waitingRow] }, live: { status: "ready", rows: [liveIndex] },
      recordings: { status: "ready", rows: [recording] } });
    const heads = [waiting, liveList].map(({ table }) => table.querySelector("thead")!.children[0]!.children.map(node => [node.className, node.textContent, node.colSpan]));
    const shared = [["c-start", "Time", 1], ["c-type", "Game type", 1], ["c-model d1p-c0", "Very Large Colony", 1], ["c-model d1p-c1", "Lake Hodges Colony", 1], ["c-status", "Status", 1]];
    expect(heads).toEqual([[...shared, ["c-go", "", 1]], [...shared, ["c-go", "Watch", 1]]]);
    for (const { table } of [waiting, liveList]) {
      expect(table.querySelector("colgroup")!.children.map(col => col.className)).toEqual(["c-start", "c-type", "c-model", "c-model", "c-status", "c-go"]);
      expect(table.querySelector("thead")!.byClass("c-go")[0]!.children.every(node => node.className === "d1p-sr")).toBe(true);
    }
    expect(recordings.card.byClass("d1p-rec-head").map(node => node.textContent)).toEqual(["TimeGame typeVery LargeLake HodgesSweetwaterLake Skinner"]);
    expect(recordings.list.byClass("d1p-rec-colony")).toEqual([]);
    expect(recordings.list.children[0]!.byClass("d1p-rec-slot")).toHaveLength(4);
    // Waiting and Live rows retain their six cells.
    for (const { table } of [waiting, liveList]) expect(bodyRows(table).every(row => row.children.length === 6 && row.children.every(cell => cell.colSpan === 1))).toBe(true);
    p.mounted.destroy();
  });

  // Unrated matches carrying drawn colony names, one in each list.
  const drawnLive: LiveMatch = { ...liveIndex, lobbyId: "lobby-u", rated: false, matchType: { kind: "unranked", size: 1 }, colonyNames: ["Lake Skinner Colony", "Sweetwater Colony"] };
  const drawnLive2: LiveMatch = { ...drawnLive, lobbyId: "lobby-v", colonyNames: ["Lake Hodges Colony", "Very Large Colony"] };
  const drawnRecording: Recording = { ...recording, id: "2026-10-27T10-00-00-000Z-2", startedAt: "2026-10-27T10:00:00.000Z", colonyNames: ["Sweetwater Colony", "Very Large Colony"] };
  const drawnWaiting: WaitingLobby = { mode: null, size: 1, seated: 1, colonies: [["sugar-ant"], []], waitingSeconds: 30, since: Date.parse("2026-11-11T05:02:00Z"),
    colonyNames: ["Very Large Colony", "Lake Skinner Colony"] };
  /** A list's `index`th row: the table holding it, drawn as a whole, and its stacked copy. */
  const rowAt = (card: ElementPort, index: number) => {
    const row = card.byClass("d1p-wide").flatMap(bodyRows)[index]!;
    return { table: row.parent!.parent!, item: card.byClass("d1p-narrow")[0]!.children[index]! };
  };
  const rowDrawn = (card: ElementPort, index: number) => {
    const recordings = card.byClass("d1p-rec-rows")[0];
    if (recordings) return drawnTree(recordings.children[index]!);
    const { table, item } = rowAt(card, index); return [drawnTree(table), drawnTree(item)];
  };

  it("draws a rated row beside drawn-name rows exactly as in a list of rated rows only, which is as main draws it", () => {
    const lists = ["waiting", "live", "recordings"] as const;
    const ratedOnly = show({ waiting: { status: "ready", rows: [waitingRow] }, live: { status: "ready", rows: [liveIndex] }, recordings: { status: "ready", rows: [recording] } });
    const alone = lists.map(list => rowDrawn(ratedOnly[list].card, 0));
    ratedOnly.p.mounted.destroy();
    // Each list mixes rated and drawn-name rows. A waiting row's id is its place in the list, so the rated one stays first.
    const mixed = show({ waiting: { status: "ready", rows: [waitingRow, drawnWaiting] }, live: { status: "ready", rows: [drawnLive, liveIndex, drawnLive2] },
      recordings: { status: "ready", rows: [drawnRecording, recording] } });
    const beside = lists.map(list => rowDrawn(mixed[list].card, list === "waiting" ? 0 : 1));
    expect(beside).toEqual(alone);
    // Each card is one table per run of rows of one kind, in the list's order, then its stacked rows.
    expect(lists.map(list => mixed[list].card.byClass("d1p-wide").length)).toEqual([2, 3, 0]);
    mixed.p.mounted.destroy();
    expect(mixed.recordings.card.byClass("d1p-rec-head")).toHaveLength(1);
  });

  it("heads a run of rows naming their own colonies with neutral colony heads, each cell naming its own, with its source", () => {
    const { p, live: liveList } = show({ live: { status: "ready", rows: [liveIndex, drawnLive] } });
    const { table, item } = rowAt(liveList.card, 1);
    expect(table.querySelector("thead")!.byClass("c-model").map(node => [node.className, node.textContent])).toEqual([["c-model", "First colony"], ["c-model", "Second colony"]]);
    const [drawnRow] = bodyRows(table);
    expect(bodyRows(table)).toHaveLength(1);
    const named = drawnRow!.byClass("c-model").map(cell => cell.byClass("d1p-colony")[0]!);
    expect(named.map(node => [node.textContent, node.title])).toEqual([
      ["Lake Skinner Colony", "Southern California, under 1 km² (Thomas et al. 2006, Molecular Ecology)"],
      ["Sweetwater Colony", "Southern California (Thomas et al. 2006, Molecular Ecology)"]]);
    expect(colonies(item).map(([name]) => name)).toEqual(["Lake Skinner Colony", "Sweetwater Colony"]);
    expect(item.classes()).toContain("d1p-own-colonies");
    expect(rowAt(liveList.card, 0).item.classes()).not.toContain("d1p-own-colonies");
    // Each drawn name in its own colour, through its row's colony inks.
    const ink = (node: ElementPort) => ["--aw-k0", "--aw-k1"].map(key => node.style.getPropertyValue(key));
    const drawnInk = colonyColours(drawnLive.colonyNames!).map(colourCss);
    expect(ink(drawnRow!)).toEqual(drawnInk);
    expect(ink(item)).toEqual(drawnInk);
    p.mounted.destroy();
  });

  it("drops Live now's Winner column, Waiting's Waited and Match columns and the loose result word under a recording's time", () => {
    const abandoned = at("rec-ab", { winner: null, reason: "abandoned", decidedBy: null });
    const unknown = at("rec-unknown", { winner: null, reason: "time_up", decidedBy: null });
    const { p, waiting, live: liveList, recordings } = show({ waiting: { status: "ready", rows: [waitingRow] }, live: { status: "ready", rows: [liveIndex] },
      recordings: { status: "ready", rows: [abandoned, unknown] } });
    expect(liveList.card.textContent).not.toMatch(/Winner|In progress|Started/);
    expect(waiting.card.textContent).not.toMatch(/Waited|when loaded|Match\b|min\b/);
    for (const row of recordings.list.children) expect(row.byClass("d1p-rec-when")[0]!.children.map(node => node.className).filter(Boolean)).toEqual(["d1p-rec-date", "d1p-rec-time"]);
    expect(recordings.card.textContent).not.toMatch(/Result unknown/);
    expect(recordings.card.byClass("d1p-result")).toEqual([]);
    p.mounted.destroy();
  });

  it("stacks every row in one order: time, game type and status, each colony's name over its lines, the button", () => {
    const { p, waiting, live: liveList, recordings } = show({ waiting: { status: "ready", rows: [waitingRow] }, live: { status: "ready", rows: [liveIndex] },
      recordings: { status: "ready", rows: [{ ...recording, matchType: { kind: "unranked", size: 1 } }] } });
    const [w] = waiting.list.querySelectorAll("li"), [l] = liveList.list.querySelectorAll("li"), [r] = recordings.list.querySelectorAll("li");
    expect(w!.children.map(node => node.tag)).toEqual(["p", "p", "dl"]);
    expect(l!.children.map(node => node.tag)).toEqual(["p", "p", "dl", "a"]);
    expect(r!.children.map(node => node.className)).toEqual(["d1p-rec-meta", "d1p-rec-slot is-won", "d1p-rec-slot", "d1p-rec-slot is-none", "d1p-rec-slot is-none", "d2-link d1p-rec-replay"]);
    expect([w, l].map(item => item!.children[0]!.textContent)).toEqual(["11 Nov 2026 · 05:01 UTC", "27 Oct 2026 · 10:00 UTC"]);
    expect(r!.byClass("d1p-rec-when")[0]!.textContent).toBe("27 Oct 2026 09:00 UTC");
    expect([w, l].map(item => item!.children[1]!.children.map(node => node.textContent)))
      .toEqual([["Ranked · 1v1", "Status Waiting"], ["Index · 1v1", "Status Live"]]);
    // A phone lists only the colonies with someone in them: the queued agent's, not its opponent's empty one.
    expect(colonies(w!)).toEqual([["Very Large Colony", ["coffee-ant1540 ± 80"]]]);
    p.mounted.destroy();
  });

  it("keeps the badges, the rating and the stamps whole on one line, the name alone cut with an ellipsis", () => {
    const sheet = css();
    expect(sheet).toContain(".d1p-model > :first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }");
    expect(sheet).toContain(".d1p-model > :not(:first-child) { flex: none; }");
    expect(sheet).toContain(".d1p-match tbody :is(th, td) { vertical-align: middle; }");
    expect(sheet).toContain(".d1p-match :is(th, td):is(.c-type, .c-status, .c-go) { text-align: center; }");
    expect(sheet).toContain(".d1p-match-rows > li > .d1p-row-pill { grid-row: 1 / span 2; align-self: center; margin-top: 0; }");
    expect(sheet).toMatch(/\.d1p-stamp \{[^}]*white-space: nowrap;/);
    expect(sheet).toMatch(/\.d1p-tag \{[^}]*white-space: nowrap;/);
  });
});

describe("the one player line", () => {
  it("draws username, model, level, Fast, rating, seats and result in that order", () => {
    const team = at("rec-team", { winner: 0, decidedBy: "territory", matchType: { kind: "ranked", size: 2 }, seats: [
      seat(0, 0, "openai/gpt-6.1-terra", "coffee-ant", { thinkingLevel: "high", serviceTier: "fast", startRating: rated(1540) }),
      seat(1, 0, "openai/gpt-6.1-terra", "coffee-ant", { thinkingLevel: "high", serviceTier: "fast", startRating: rated(1540) }),
      seat(0, 1, "omp-dolphin/local", "omp-dolphin", { startRating: rated(1460) }), seat(1, 1, "omp-dolphin/local", "omp-dolphin", { startRating: rated(1460) })] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [team] } });
    for (const layout of [recordings.list]) {
      const [winner, other] = layout.byClass("d1p-rec-player");
      expect(lineParts(winner!)).toEqual([["name", ["d1p-user:coffee-ant", "d1p-mname: GPT-6.1 Terra"]], ["badges", ["high Fast"]],
        ["seats", "×2"], ["rating", "1540 ± 80"]]);
      // Fast is a bolt inside the level's badge, its word read by screen readers.
      expect(winner!.byClass("d1p-tag")[0]!.byClass("d1p-bolt")).toHaveLength(1);
      expect(winner!.byClass("d1p-tag")[0]!.byClass("d1p-sr")[0]!.textContent).toBe(" Fast");
      // A builder whose label only repeats its username: its username alone, then its rating; no result on the losing colony.
      expect(lineParts(other!)).toEqual([["name", ["d1p-user:omp-dolphin"]], ["seats", "×2"], ["rating", "1460 ± 80"]]);
      expect(layout.byClass("is-won")[0]!.byClass("d1p-sr").at(-1)!.textContent).toBe(", winner");
      // Only the winner's slot carries a colony colour; the other is neutral.
      expect(layout.byClass("is-won")).toHaveLength(1);
      expect(layout.byClass("d1p-rec-slot").map(slot => [...slot.style.properties.keys()])).toEqual([["--rec-win"], [], [], []]);
    }
    // The badge is figure only; its ± RD a tip, no provisional word on a row.
    const badge = recordings.list.byClass("d1p-elo-badge")[0]!;
    expect([badge.tag, badge.children[0]!.textContent ?? "", badge.byClass("d1p-elo-rd")[0]!.textContent]).toEqual(["button", "1540", " ± 80"]);
    expect(recordings.card.byClass("d1p-prov")).toEqual([]);
    expect(recordings.card.textContent).not.toMatch(/provisional/i);
    p.mounted.destroy();
  });

  it("draws the bolt for the recorded speed tier only, never for a level that reads fast", () => {
    const fastLevel = (serviceTier: string) => seat(0, 0, "openai/gpt-6.1-terra", "kain", { thinkingLevel: "fast", serviceTier });
    const recorded = at("rec-fast-level", { winner: 0, decidedBy: "queens", seats: [fastLevel("standard"), { ...fastLevel("fast"), seat: 1, colony: 1, handle: "kite" }] });
    const liveFast: LiveMatch = { ...live("lobby-fast"), colonies: [
      [{ displayName: "kain", modelLabel: "openai/gpt-6.1-terra", thinkingLevel: "fast", serviceTier: "standard", rating: null, rd: null, ratedMatches: null }],
      [{ displayName: "kite", modelLabel: "openai/gpt-6.1-terra", thinkingLevel: "fast", serviceTier: "fast", rating: null, rd: null, ratedMatches: null }]] };
    const { p, live: liveList, recordings } = show({ live: { status: "ready", rows: [liveFast] }, recordings: { status: "ready", rows: [recorded] } });
    const lines = [recordings.list.byClass("d1p-rec-player"), bodyRows(liveList.table)[0]!.byClass("d1p-model")];
    for (const [standard, fast] of lines) {
      // A standard player keeps its "fast" level as a word, with no bolt; a fast one shows that word and exactly one bolt.
      expect(standard!.byClass("d1p-tag").map(tag => tag.textContent)).toEqual(["fast"]);
      expect(standard!.byClass("d1p-bolt")).toHaveLength(0);
      expect(fast!.byClass("d1p-tag").map(tag => tag.textContent)).toEqual(["fast Fast"]);
      expect(fast!.byClass("d1p-bolt")).toHaveLength(1);
    }
    p.mounted.destroy();
  });

  it("leads a house model's line with its model, level and Fast, with no username", () => {
    const house = at("rec-house", { winner: 1, decidedBy: "queens", matchType: { kind: "challenge", size: 1 }, seats: [
      seat(0, 0, "anthropic/claude-haiku-5-5", "sample-builder", { thinkingLevel: "max" }),
      seat(0, 1, "openai/gpt-6.1-terra", "antwars/gpt-6-1-terra-max-fast", { startRating: rated(1979, 60, 40) })] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [house] } });
    const [builder, model] = recordings.list.byClass("d1p-rec-player");
    expect(lineParts(builder!)).toEqual([["name", ["d1p-user:sample-builder", "d1p-mname: Claude Haiku 5.5"]], ["badges", ["max"]]]);
    // The house seat: its model name leads with no username, then its rating, then its colony's result.
    expect(model!.byClass("d1p-user")).toEqual([]);
    expect(lineParts(model!).map(part => part[0]).filter(kind => kind !== "badges")).toEqual(["name", "rating"]);
    expect(recordings.card.textContent).not.toMatch(/antwars\//);
    p.mounted.destroy();
  });

  it("shows no rating badge on an older recording, which stored none, and never today's rating in its place", () => {
    const { p, recordings } = show({ recordings: { status: "ready", rows: [recording] } });
    expect(recordings.card.byClass("d1p-elo-badge")).toEqual([]);
    expect(recordings.list.byClass("d1p-rec-player").map(line => line.textContent)).toEqual(["alice", "bob"]);
    p.mounted.destroy();
  });

  it("shows a 32-character thinking level as its first 8 characters and an ellipsis, whole in its title and read in full", () => {
    const level = "m".repeat(32);
    const row = at("rec-long-level", { seats: [
      seat(0, 0, "openai/gpt-6.1-terra", "sample-builder", { thinkingLevel: level, serviceTier: "fast" }),
      seat(0, 1, "zai/glm-5.3", "kite"),
    ] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [row] } });
    const shown = recordings.list.byClass("d1p-tags")[0]!;
    expect(shown.title).toBe(`${level} Fast`);
    const view = shown.byClass("d1p-lvl")[0]!;
    expect([view.textContent, view.getAttribute("aria-hidden")]).toEqual([`${"m".repeat(8)}\u2026`, "true"]);
    // Screen readers hear the whole level, then Fast; the bolt stays.
    expect(shown.byClass("d1p-sr").map(node => node.textContent)).toEqual([level, " Fast"]);
    expect(shown.byClass("d1p-bolt")).toHaveLength(1);
    p.mounted.destroy();
  });

  it("keeps a long name whole as its title and in the page, cutting only the name on screen", () => {
    const name = "super-long-production-model-release-candidate-2026-10";
    const long = at("rec-long", { seats: [seat(0, 0, `provider/${name}`, "omp-dolphin", { thinkingLevel: "xhigh" }), seat(0, 1, "zai/glm-5.3", "kite")] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [long] } });
    const line = recordings.list.byClass("d1p-rec-player")[0]!;
    const shownName = line.children[0]!.byClass("d1p-rec-name")[0]!;
    expect([shownName.textContent, shownName.title]).toEqual([`omp-dolphin ${name}`, `omp-dolphin ${name}`]);
    expect(line.children.slice(1).map(node => node.textContent)).toEqual(["xhigh"]);
    p.mounted.destroy();
  });
});

describe("Live now rows", () => {
  const match: LiveMatch = { lobbyId: "00000000-0000-4000-8000-0000000000aa", startedAt: Date.parse("2026-11-11T03:50:00Z"), rated: false, delaySeconds: 60,
    matchType: { kind: "challenge", size: 1 }, colonies: [
      [{ displayName: "antwars/gpt-6-luna", rating: 1979, rd: 60, ratedMatches: 40 }],
      [{ displayName: "kain", modelLabel: "openai/gpt-6.1-terra", thinkingLevel: "high", serviceTier: "fast", rating: 1612, rd: 80, ratedMatches: 12 }]] };

  it("types the match, rates every seat (an unrated match too), says LIVE and offers Watch", () => {
    const { p, live: liveList } = show({ live: { status: "ready", rows: [match] } });
    const [row] = bodyRows(liveList.table);
    expect(cells(row!)).toEqual([
      ["c-start", "11 Nov 202603:50 UTC"], ["c-type", "Challenge · 1v1"], ["c-model", ["GPT-6 Lunamax Fast1979 ± 60"]],
      ["c-model", ["kain GPT-6.1 Terrahigh Fast1612 ± 80"]], ["c-status", "Status Live"], ["c-go", "Watch"]]);
    // The builder's line in the drawing's order: username, model, then the level and Fast it reported on joining.
    expect(lineParts(row!.byClass("d1p-model")[1]!).filter(part => part[0] !== "rating")).toEqual([["name", ["d1p-user:kain", "d1p-mname:GPT-6.1 Terra"]], ["badges", ["high Fast"]]]);
    const watch = row!.byClass("d1p-row-pill")[0]!;
    expect(watch.href).toBe("/?lobby=00000000-0000-4000-8000-0000000000aa&watch=1");
    expect(watch.getAttribute("aria-label")).toBe("Watch, Unrated match started 11 Nov 2026 · 03:50 UTC");
    // No result while live; the LIVE stamp is drawn red (archive.css .is-live).
    expect(liveList.card.byClass("d1p-result-tag")).toEqual([]);
    expect(row!.byClass("d1p-stamp").map(node => node.className)).toEqual(["d1p-stamp is-live"]);
    p.mounted.destroy();
  });

  it("lists an identity's seats once with how many, keeps a lone seat's number, and says not recorded for a match with no seats", () => {
    const player = (displayName: string) => ({ displayName, rating: null, rd: null, ratedMatches: null });
    const split: LiveMatch = { ...live("lobby-s"), colonies: [[player("kite #1"), player("alice")], [player("kite #2"), player("kite #3")]] };
    const { p, live: liveList } = show({ live: { status: "ready", rows: [split, live("lobby-e")] } });
    const [first, empty] = bodyRows(liveList.table);
    expect(cells(first!).slice(2, 4)).toEqual([["c-model", ["kite #1", "alice"]], ["c-model", ["kite×2, 2 seats"]]]);
    expect(cells(empty!).slice(1, 4)).toEqual([["c-type", "not recorded"], ["c-model", ["not recorded"]], ["c-model", ["not recorded"]]]);
    p.mounted.destroy();
  });

  it("shows a builder whose label only repeats its name by its username alone, and a reported model after the username", () => {
    const own: LiveMatch = { ...live("lobby-o"), colonies: [
      [{ displayName: "coffee-ant", modelLabel: "coffee-ant/local", rating: null, rd: null, ratedMatches: null }],
      [{ displayName: "kain", modelLabel: "openai/antwars/gpt-6-luna", rating: null, rd: null, ratedMatches: null }]] };
    const { p, live: liveList } = show({ live: { status: "ready", rows: [own] } });
    const [a, b] = liveList.table.byClass("d1p-model");
    expect(lineParts(a!)).toEqual([["name", ["d1p-user:coffee-ant"]]]);
    // A builder's reported model is drawn as given, never read as a house handle.
    expect(lineParts(b!)).toEqual([["name", ["d1p-user:kain", "d1p-mname:antwars/gpt-6-luna"]]]);
    p.mounted.destroy();
  });

  it("shows a joined user with no model by username and rating, without model badges", () => {
    const seen: LiveMatch = { ...live("lobby-x"), colonies: [
      [{ displayName: "antwars/gemini-4-hydrogen-low", modelLabel: "antigravity/gemini-4-hydrogen", thinkingLevel: "low", joined: true, rating: 1167, rd: 60, ratedMatches: 40 }],
      [{ displayName: "wren", modelLabel: null, thinkingLevel: "low", joined: true, rating: 1500, rd: 350, ratedMatches: 0 }]] };
    const unseen: LiveMatch = { ...live("lobby-y"), colonies: [[{ displayName: "kain", rating: 1612, rd: 80, ratedMatches: 12 }], []] };
    const { p, live: liveList } = show({ live: { status: "ready", rows: [seen, unseen] } });
    for (const layout of [liveList.table, liveList.list]) {
      const [house, user, waiting] = layout.byClass("d1p-model");
      expect(lineParts(house!).map(part => part[0])).toEqual(["name", "badges", "rating"]);
      expect(lineParts(user!)).toEqual([["name", ["d1p-user:wren"]], ["rating", "1500 ± 350"]]);
      expect(lineParts(waiting!).filter(part => part[0] !== "rating")).toEqual([["name", ["d1p-user:kain"]]]);
    }
    p.mounted.destroy();
  });
});

describe("Recordings rows", () => {
  it("stamps each record's state, words an unrated match and a lobby Unranked, and puts each result on its colony: Winner, Draw on both, Abandoned on both", () => {
    const hour = (h: number) => `2026-10-27T0${h}:00:00.000Z`;
    const won = at("rec-won", { startedAt: hour(5), winner: 1, decidedBy: "queens", matchType: { kind: "index", size: 1 } });
    const draw = at("rec-draw", { startedAt: hour(4), winner: null, reason: "time_up", decidedBy: "draw", matchType: { kind: "unrated", size: 1 } });
    const abandoned = at("rec-ab", { startedAt: hour(3), winner: null, reason: "abandoned", decidedBy: null, matchType: { kind: "unranked", size: 1 } });
    const partial = at("rec-partial", { startedAt: hour(2), status: "partial", winner: 0, seats: [seat(0, 0, "openai/gpt-6.1-sol", "antwars/gpt-6-1-sol")] });
    const unavailable = at("rec-none", { startedAt: hour(1), status: "unavailable", winner: null, seats: [] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [won, draw, abandoned, partial, unavailable] } });
    const rows = recordings.list.children;
    expect(rows.map(row => row.byClass("d1p-rec-type")[0]!.textContent)).toEqual([
      "Index 1v1", "Unranked 1v1 Draw", "Unranked 1v1 Abandoned", " Record partial", "not recorded Record unavailable",
    ]);
    expect(rows.map(row => row.byClass("is-won").length)).toEqual([1, 0, 0, 1, 0]);
    // The winner's slot is the row's one coloured slot.
    expect(rows.map(row => row.byClass("d1p-rec-slot").filter(slot => slot.style.properties.size > 0).length)).toEqual([1, 0, 0, 1, 0]);
    expect(rows[3]!.byClass("d1p-rec-player").map(line => line.textContent)).toEqual(["GPT-6.1 Solmax Fast", "did not join"]);
    expect(rows[4]!.byClass("d1p-rec-player").map(line => line.textContent)).toEqual(["not recorded", "not recorded"]);
    expect(recordings.card.byClass("d1p-stamp")).toEqual([]);
    expect(recordings.card.textContent).not.toMatch(/Lobby|Unrated/);
    p.mounted.destroy();
  });

  it("shows a recorded user with no model by username and start rating, and a model seat as before", () => {
    const match = at("rec-user", { seats: [seat(0, 0, "antigravity/gemini-4-hydrogen", "antwars/gemini-4-hydrogen-low", { thinkingLevel: "low" }),
      seat(1, 1, null, "wren", { startRating: { rating: 1500, rd: 350, ratedMatches: 0 } })] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [match] } });
    const lines = recordings.list.byClass("d1p-rec-player");
    expect(lines.map(line => line.children[0]!.textContent)).toEqual(["Gemini 4 Hydrogen, retired", "wren"]);
    expect(lines[1]!.byClass("d1p-tags")).toEqual([]);
    expect(lines[1]!.byClass("d1p-elo-badge").map(b => b.textContent)).toEqual(["1500 ± 350"]);
    p.mounted.destroy();
  });

  it("lists no match a colony never joined", () => {
    const never = at("rec-never", { seats: [seat(0, 0, null, "alice")] });
    const { p, recordings } = show({ recordings: { status: "ready", rows: [never, recording] } });
    expect(recordings.list.children).toHaveLength(1);
    p.mounted.destroy();
  });
});

describe("a four-colony (Quadrants) match, live and recorded", () => {
  const QUADRANTS = ["Very Large Colony", "Lake Hodges Colony", "Sweetwater Colony", "Lake Skinner Colony"] as const;
  const player = (displayName: string) => [{ displayName, rating: null, rd: null, ratedMatches: null }];
  const liveQuadrants: LiveMatch = { ...live("lobby-q"), rated: false, matchType: { kind: "quadrants", size: 1 },
    colonies: [player("ann"), player("bob"), player("cat"), player("dan")], colonyNames: [...QUADRANTS] };
  const quadSeat = (n: number, colony: 0 | 1 | 2 | 3, handle: string) => ({ seat: n, colony, modelLabel: `${handle}/local`, thinkingLevel: null, serviceTier: null, handle });
  const recordedQuadrants: Recording = { ...recording, id: "2026-11-14T09-00-00-000Z-1", startedAt: "2026-11-14T09:00:00.000Z", winner: 2, reason: "queens_killed",
    decidedBy: "queens_killed", seats: [quadSeat(0, 0, "ann"), quadSeat(1, 1, "bob"), quadSeat(2, 2, "cat"), quadSeat(3, 3, "dan")],
    matchType: { kind: "quadrants", size: 1 }, colonyNames: [...QUADRANTS] };
  const heads = (table: ElementPort) => table.querySelector("thead")!.children[0]!.children.map(node => [node.className, node.textContent, node.colSpan]);
  const inks = (node: ElementPort) => [0, 1, 2, 3].map(colony => node.style.getPropertyValue(`--aw-k${colony}`));
  const named = (scope: ElementPort) => scope.byClass("d1p-colony").map(node => [node.textContent, node.title, node.classes().filter(c => /^d1p-c\d$/.test(c))[0]]);
  const NAMED = QUADRANTS.map((name, colony) => [name, colonyNameNote(name), `d1p-c${colony}`]);

  it("lists each with the mode name Quadrants, its four names in their colours with their sources, and the recorded result", () => {
    const { p, live: liveList, recordings } = show({ live: { status: "ready", rows: [liveQuadrants] }, recordings: { status: "ready", rows: [recordedQuadrants] } });
    for (const [list, action, stamp] of [[liveList, "Watch", "Status Live"]] as const) {
      // One Colonies head across both colony columns, over one cell holding the four colonies; the column grid is unchanged.
      expect(heads(list.table)).toEqual([["c-start", "Time", 1], ["c-type", "Game type", 1], ["c-model", "Colonies", 2], ["c-status", "Status", 1], ["c-go", action, 1]]);
      expect(list.table.querySelector("colgroup")!.children.map(col => col.className)).toEqual(["c-start", "c-type", "c-model", "c-model", "c-status", "c-go"]);
      const [row] = bodyRows(list.table);
      const [item] = list.list.querySelectorAll("li");
      expect(row!.children.map(cell => [cell.className, cell.colSpan])).toEqual([["c-start", 1], ["c-type", 1], ["c-model", 2], ["c-status", 1], ["c-go", 1]]);
      for (const scope of [row!, item!]) {
        expect(scope.byClass("d1p-type").map(node => node.textContent)).toEqual(["Free-for-all"]);
        expect(named(scope)).toEqual(NAMED);
        expect(inks(scope)).toEqual(colonyColours(QUADRANTS).map(colourCss));
        // All four names keep their colours without a text backing.
        expect(scope.getAttribute("data-aw-ground")).toBeNull();
        expect(scope.byClass("d1p-stamp")[0]!.textContent).toBe(stamp);
      }
      expect(colonies(item!).map(([name]) => name)).toEqual([...QUADRANTS]);
    }
    // Live: each colony's player, no result. Recorded: Winner on the winning colony's line alone, in its ink.
    expect(colonies(liveList.list.querySelectorAll("li")[0]!)).toEqual(QUADRANTS.map((name, colony) => [name, [["ann", "bob", "cat", "dan"][colony]]]));
    expect(liveList.card.byClass("d1p-result-tag")).toEqual([]);
    const row = recordings.list.children[0]!;
    expect(row.byClass("d1p-rec-type")[0]!.textContent).toBe("Free-for-all");
    expect(recordings.card.byClass("d1p-rec-colony").map(node => node.textContent)).toEqual(QUADRANTS.map(name => name.replace(/ Colony$/, "")));
    expect(row.byClass("d1p-rec-colony")).toEqual([]);
    // Only the winner's slot is in a colony's colour, its own.
    expect(inks(row)).toEqual(["", "", "", ""]);
    expect(row.byClass("d1p-rec-player").map(line => line.textContent)).toEqual(["ann", "bob", "cat", "dan"]);
    expect(row.byClass("is-won")[0]!.byClass("d1p-rec-player")[0]!.textContent).toBe("cat");
    expect(row.byClass("is-won")[0]!.style.getPropertyValue("--rec-win")).toBe(colourCss(colonyColours(QUADRANTS)[2]!));
    expect(row.byClass("d1p-rec-slot").filter(slot => slot.style.properties.size === 0)).toHaveLength(3);
    expect(row.getAttribute("data-aw-ground")).toBeNull();
    p.mounted.destroy();
  });

  it("puts Draw or Abandoned on every colony, and says which colony did not join a partial record", () => {
    const draw = { ...recordedQuadrants, id: "q-draw", winner: null, reason: "time_up", decidedBy: "draw" };
    const abandoned = { ...recordedQuadrants, id: "q-ab", startedAt: "2026-11-14T08:00:00.000Z", winner: null, reason: "abandoned", decidedBy: null };
    const partial = { ...recordedQuadrants, id: "q-partial", startedAt: "2026-11-14T07:00:00.000Z", status: "partial" as const, winner: null, reason: null, decidedBy: null,
      seats: recordedQuadrants.seats.slice(0, 3) };
    const { p, recordings } = show({ recordings: { status: "ready", rows: [draw, abandoned, partial] } });
    expect(recordings.list.children.map(row => row.byClass("d1p-rec-player").map(line => line.textContent))).toEqual([
      ["ann", "bob", "cat", "dan"], ["ann", "bob", "cat", "dan"], ["ann", "bob", "cat", "did not join"]]);
    expect(recordings.list.children.map(row => row.byClass("d1p-rec-note").map(node => node.textContent))).toEqual([["Draw"], ["Abandoned"], ["Record partial"]]);
    // The colony that did not join keeps its column on a wide card; a phone hides it (archive.css), so it gets no line.
    const absent = recordings.list.children[2]!.byClass("d1p-rec-slot");
    expect(absent.map(slot => slot.classes().includes("is-absent"))).toEqual([false, false, false, true]);
    expect(css()).toMatch(/@container d1p-card \(width < 74rem\) \{[^@]*\.d1p-rec-slot:is\(\.is-none, \.is-absent\) \{ display: none; \}/);
    p.mounted.destroy();
  });

  it("draws the two-colony rows beside it exactly as without it", () => {
    const ratedLive = { ...live("lobby-r"), matchType: { kind: "index", size: 1 } as const, colonies: [player("eve"), player("fay")] as LiveMatch["colonies"] };
    const drawnLive: LiveMatch = { ...ratedLive, lobbyId: "lobby-d", rated: false, matchType: { kind: "unranked", size: 1 }, colonyNames: ["Lake Skinner Colony", "Sweetwater Colony"] };
    const drawnRecording: Recording = { ...recording, id: "2026-10-27T10-00-00-000Z-2", startedAt: "2026-10-27T10:00:00.000Z", colonyNames: ["Sweetwater Colony", "Very Large Colony"] };
    const rows = (card: ElementPort) => card.byClass("d1p-rec-rows")[0]?.children.map(drawnTree) ?? [...card.byClass("d1p-wide").flatMap(bodyRows).map(row => drawnTree(row.parent!.parent!)), ...card.byClass("d1p-narrow")[0]!.children.map(drawnTree)];
    const without = show({ live: { status: "ready", rows: [ratedLive, drawnLive] }, recordings: { status: "ready", rows: [drawnRecording, recording] } });
    const alone = [rows(without.live.card), rows(without.recordings.card)];
    without.p.mounted.destroy();
    const withIt = show({ live: { status: "ready", rows: [ratedLive, liveQuadrants, drawnLive] }, recordings: { status: "ready", rows: [recordedQuadrants, drawnRecording, recording] } });
    const besideLive = rows(withIt.live.card), besideRec = rows(withIt.recordings.card);
    // The Quadrants row is its own table and its own stacked row; every other table and stacked row is drawn as before.
    expect([besideLive.length, besideRec.length]).toEqual([6, 3]);
    expect([[besideLive[0], besideLive[2], besideLive[3], besideLive[5]], [besideRec[1], besideRec[2]]]).toEqual(alone);
    withIt.p.mounted.destroy();
  });
});

describe("a rating badge keeps keyboard focus across a redraw", () => {
  it("keeps a focused Live now badge when Recordings settles, in the table and the stacked rows", () => {
    const rated: LiveMatch = { ...live("lobby-f"), colonies: [[{ displayName: "alice", rating: 1612, rd: 80, ratedMatches: 12 }], []] };
    const p = page();
    const base: MatchesView = { waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [rated] }, recordings: { status: "loading", rows: [] }, next: null };
    p.mounted.update(base);
    for (const key of ["live|wide|lobby-f|0|0|rating", "live|narrow|lobby-f|0|0|rating"]) {
      const badge = (p.body.all().find(node => node.dataset.key === key))!;
      expect(badge.tag).toBe("button");
      badge.focus();
      p.mounted.update({ ...base, recordings: { status: "ready", rows: [recording] } });
      expect(badge.isConnected).toBe(false);
      expect(p.active()?.dataset.key).toBe(key);
      expect(p.active()?.isConnected).toBe(true);
      p.mounted.update(base);
    }
    p.mounted.destroy();
  });
});

// No house slug on any Matches surface; an unlisted handle shows "Unlisted model" with no badges.
describe("no house slug on Live now, Waiting or Recordings", () => {
  const SLUG = /abliterated-large-v2|mistral-large-4|not-a-row|abliterated-model-large-v2|antwars\//i;
  const player = (displayName: string) => ({ displayName, rating: 1500, rd: 90, ratedMatches: 3 });
  const match: LiveMatch = { lobbyId: "lobby-912", startedAt: Date.parse("2026-11-07T08:00:00Z"), rated: true, delaySeconds: 0,
    colonies: [[player("antwars/abliterated-large-v2")], [player("antwars/mistral-large-4"), player("antwars/not-a-row")]] };
  const recorded: Recording = { ...recording, id: "2026-11-07T08-00-00-000Z-1", seats: [
    seat(0, 0, "abliteration/abliterated-model-large-v2", "antwars/abliterated-large-v2"),
    seat(0, 1, "mistral/mistral-large-4", "antwars/not-a-row", { thinkingLevel: "high", serviceTier: "fast" }),
  ] };
  const view: Partial<MatchesView> = {
    waiting: { status: "ready", rows: [{ displayName: "antwars/not-a-row", mode: "house-1v1", waitingSeconds: 60, since: 0 },
      { mode: "house-1v1", size: 1, seated: 2, colonies: [["antwars/mistral-large-4"], ["antwars/not-a-row"]], waitingSeconds: 0, since: 0 }] },
    live: { status: "ready", rows: [match] }, recordings: { status: "ready", rows: [recorded] },
  };
  const models = (node: ElementPort) => node.byClass("d1p-model").filter(line => !line.classes().includes("d1p-unknown"))
    .map(line => [line.children[0]!.textContent, line.byClass("d1p-tag").filter(tag => !tag.classes().includes("d1p-result-tag")).map(tag => tag.textContent)]);

  it("names house handles by their rows on every list, an unlisted one Unlisted model with no badges", () => {
    const { p, waiting, live: liveList, recordings } = show(view);
    for (const layout of [liveList.table, liveList.list]) {
      expect(models(layout)).toEqual([["Abliterated GLM-5.3", ["max"]], ["Mistral Large 4", ["high"]], ["Unlisted model", []]]);
    }
    for (const layout of [waiting.table, waiting.list]) {
      expect(models(layout)).toEqual([["Unlisted model", []], ["Mistral Large 4", ["high"]], ["Unlisted model", []]]);
    }
    expect(recordings.list.byClass("d1p-rec-player").map(line => [line.children[0]!.textContent, line.byClass("d1p-tag").map(node => node.textContent)])).toEqual([["Abliterated GLM-5.3", ["max"]], ["Unlisted model", []]]);
    for (const { card } of [waiting, liveList]) expect(card.textContent).not.toMatch(SLUG);
    p.mounted.destroy();
  });
});

describe("tap height on a phone", () => {
  it("gives the cyan button the grey pills' 44 px tap under 46rem", () => {
    const sheet = css();
    const phone = /@media \(width < 46rem\) \{\n(?:.*\n)*?  \.d1p \{ ([^}]*) \}/.exec(sheet);
    expect(phone).not.toBeNull();
    expect(phone![1]).toMatch(/--d2-tap: 44px;/);
    expect(phone![1]).toMatch(/--d1-tap: 44px;/);
    const deck = readFileSync(new URL("../../../web/src/ui/deck/deck.css", import.meta.url), "utf8");
    expect(deck).toMatch(/\.d1-agent-button \{[^}]*min-height: var\(--d1-tap, 36px\);/);
  });
});

describe("no match shows a harness phase", () => {
  it("draws no phase label on an index recording or a live index match the server sends a phase for, in either form", () => {
    const p = page();
    // The server still sends a Model Index match's phase; the page parses it away and draws nothing for it.
    const indexRecording = { ...recording, id: "2026-10-26T01-38-33-692Z-1", matchType: { kind: "index", size: 1 },
      harnessPhase: { phase: "rounds 1-7", possibleEffortMismatch: true } } as Recording;
    const ranked: Recording = { ...recording, id: "2026-10-27T08-00-00-000Z-1", matchType: { kind: "ranked", size: 1 } };
    const liveIndex = { ...live("lobby-i"), harnessPhase: { phase: "from round 31 onward", possibleEffortMismatch: false } } as LiveMatch;
    p.mounted.update({ waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [liveIndex, live("lobby-r")] },
      recordings: { status: "ready", rows: [indexRecording, ranked] }, next: null });
    expect(p.body.byClass("d1p-phase")).toEqual([]);
    for (const scope of [...p.body.byClass("d1p-wide"), ...p.body.byClass("d1p-narrow")])
      expect(scope.textContent ?? "").not.toMatch(/harness|effort mismatch|rounds \d|round 31|pin onward/i);
    p.mounted.destroy();
  });
});

describe("a model label with nothing after its provider prefix", () => {
  it("shows the whole label on a Live now row and a Recordings row, never no model", () => {
    const bare: LiveMatch = { ...live("lobby-bare"), colonies: [
      [{ displayName: "kain", modelLabel: "local/", rating: null, rd: null, ratedMatches: null }],
      [{ displayName: "kite", modelLabel: "zai/glm-5.3", rating: null, rd: null, ratedMatches: null }]] };
    const rec = at("rec-bare", { seats: [seat(0, 0, "local/", "omp-dolphin", { thinkingLevel: "high" }), seat(0, 1, "zai/glm-5.3", "kite")] });
    const { p, live: liveList, recordings } = show({ live: { status: "ready", rows: [bare] }, recordings: { status: "ready", rows: [rec] } });
    expect(lineParts(liveList.table.byClass("d1p-model")[0]!)).toEqual([["name", ["d1p-user:kain", "d1p-mname:local/"]]]);
    const line = recordings.list.byClass("d1p-rec-player")[0]!;
    expect(lineParts(line)[0]).toEqual(["name", ["d1p-user:omp-dolphin", "d1p-mname: local/"]]);
    expect(lineParts(line)[1]).toEqual(["badges", ["high"]]);
    p.mounted.destroy();
  });

  it("treats only whitespace after the prefix as nothing, on a Live now row and a Recordings row", () => {
    const spaced: LiveMatch = { ...live("lobby-space"), colonies: [
      [{ displayName: "kain", modelLabel: "local/ ", rating: null, rd: null, ratedMatches: null }],
      [{ displayName: "kite", modelLabel: "zai/glm-5.3", rating: null, rd: null, ratedMatches: null }]] };
    const rec = at("rec-space", { seats: [seat(0, 0, "local/ ", "omp-dolphin"), seat(0, 1, "zai/glm-5.3", "kite")] });
    const { p, live: liveList, recordings } = show({ live: { status: "ready", rows: [spaced] }, recordings: { status: "ready", rows: [rec] } });
    expect(lineParts(liveList.table.byClass("d1p-model")[0]!)).toEqual([["name", ["d1p-user:kain", "d1p-mname:local/ "]]]);
    // On Recordings the label's closing space is not drawn, so a cut name never ends in a space before its ellipsis; its
    // title keeps the label whole.
    const recorded = recordings.list.byClass("d1p-rec-player")[0]!;
    expect(lineParts(recorded)[0]).toEqual(["name", ["d1p-user:omp-dolphin", "d1p-mname: local/"]]);
    expect(recorded.byClass("d1p-rec-name")[0]!.title).toBe("omp-dolphin local/ ");
    p.mounted.destroy();
  });
});

 describe("fixed colony columns in mixed Recordings", () => {
  it("keeps every canonical colony in its column regardless of match-local order, with ratings and winner attached", () => {
    const names = ["Very Large Colony", "Lake Hodges Colony", "Sweetwater Colony", "Lake Skinner Colony"];
    const permutations = [[1, 0], [3, 2], [2, 0, 3], [3, 1, 0, 2]];
    for (const order of permutations) {
      const rec: Recording = { ...recording, colonyNames: order.map(index => names[index]!) as NonNullable<Recording["colonyNames"]>, winner: 0,
        seats: order.map((index, colony) => ({ ...seat(colony, 0, `player-${index}/local`, `player-${index}`, { startRating: rated(1500 + index) }), colony: colony as 0 | 1 | 2 | 3 })) };
      const { p, recordings } = show({ recordings: { status: "ready", rows: [rec] } });
      const slots = recordings.list.children[0]!.byClass("d1p-rec-slot");
      expect(slots).toHaveLength(4);
      slots.forEach((slot, index) => {
        if (!order.includes(index)) { expect(slot.textContent).toBe("—"); return; }
        expect(slot.byClass("d1p-rec-colony")).toEqual([]);
        expect(slot.byClass("d1p-sr")[0]!.textContent).toBe(`${names[index]}: `);
        expect(slot.byClass("d1p-rec-name")[0]!.textContent).toBe(`player-${index}`);
        expect(slot.byClass("d1p-elo-badge")[0]!.textContent).toBe(`${1500 + index} ± 80`);
        expect(slot.classes().includes("is-won")).toBe(index === order[0]);
        // Only the winner's slot carries its colony's colour.
        expect(slot.style.properties.has("--rec-win")).toBe(index === order[0]);
      });
      expect(recordings.card.byClass("d1p-rec-head")).toHaveLength(1);
      p.mounted.destroy();
    }
  });

  it("sets a Recordings player's parts one inline gap apart on one line, a too-wide name ending in an ellipsis", () => {
    const sheet = css();
    expect(sheet).toMatch(/\.d1p-rec-player \{ display: flex; align-items: center; gap: 0 var\(--aw-gap-inline\);[^}]*white-space: nowrap; \}/);
    expect(sheet).not.toMatch(/\.d1p-rec-player \{[^}]*flex-wrap/);
    // The builder's name and model are one run ending in a single ellipsis, the model giving way first; it keeps 1.5em,
    // and its place on the line never narrows past its first letter and its whole ellipsis.
    expect(sheet).toMatch(/\.d1p-rec-name \{ min-width: 1\.5em; overflow: hidden; text-overflow: ellipsis; white-space: pre;/);
    expect(sheet).toMatch(/\.d1p-rec-who \{ flex: 0 100000 auto; display: grid;/);
    expect(sheet).toMatch(/\.d1p-rec-who::after \{ content: attr\(data-least\); visibility: hidden; white-space: pre; \}/);
    expect(sheet).toMatch(/\.d1p-rec-name > \.d1p-user \{ font-weight: var\(--aw-bold\); color: inherit; \}/);
    expect(sheet).toMatch(/\.d1p-rec-name > \.d1p-mname \{ color: inherit; \}/);
    // Live now and Waiting keep their own badges.
    expect(sheet).toContain(".d1p-model :is(.d1p-tag, .d1-tag) { margin-left: 0; padding: 0 2px; font-size: var(--aw-text-badge-sm); letter-spacing: 0.02em; }");
  });

  it("orders a Recordings line name, level, seat count, rating, and shows a parked handle's retirement in its name only", () => {
    const parked: Recording = { ...recording, seats: [
      seat(0, 0, "openai/gpt-6.2-astra", "antwars/gpt-6-2-astra-medium", { thinkingLevel: "medium", serviceTier: "fast", startRating: { rating: 1500, rd: 80, ratedMatches: 3 } }),
      seat(1, 1, "openai/gpt-6.2-astra", "antwars/gpt-6-2-astra-xhigh", { thinkingLevel: "xhigh", serviceTier: "fast" }),
      seat(2, 1, "openai/gpt-6.2-astra", "antwars/gpt-6-2-astra-xhigh", { thinkingLevel: "xhigh", serviceTier: "fast" })] };
    const { p, recordings } = show({ recordings: { status: "ready", rows: [parked] } });
    const [retired, team] = recordings.list.byClass("d1p-rec-player");
    expect(retired!.children.map(node => node.className)).toEqual(["d1p-rec-who", "d1p-tags", "d1-tag d1-elo d1p-elo-badge"]);
    expect(retired!.byClass("d1p-tag").map(node => node.textContent)).toEqual(["medium Fast"]);
    expect(retired!.byClass("d1p-rec-name")[0]!.title).toBe("GPT-6.2 Astra (retired)");
    expect(retired!.byClass("d1p-rec-name")[0]!.textContent).toBe("GPT-6.2 Astra, retired");
    expect(team!.children.map(node => node.className)).toEqual(["d1p-rec-who", "d1p-tags", "d1p-count"]);
    p.mounted.destroy();
  });

  it("lists a team with unlike seats one complete line per seat group, in first-seat order, inside the colony's one band", () => {
    const team: Recording = { ...recording, matchType: { kind: "ranked", size: 2 }, seats: [
      seat(0, 0, "openai/gpt-6.1-terra", "wren", { thinkingLevel: "high", serviceTier: "fast" }), seat(1, 1, "coffee-ant/local", "coffee-ant"),
      seat(2, 0, null, "wren"), seat(3, 1, "coffee-ant/local", "coffee-ant")] };
    const { p, recordings } = show({ recordings: { status: "ready", rows: [team] } });
    const [winner, other] = recordings.list.children[0]!.byClass("d1p-rec-slot");
    expect(winner!.classes()).toContain("is-won");
    expect(winner!.children.filter(node => node.classes().includes("d1p-rec-player")).map(line => line.textContent))
      .toEqual(["wren GPT-6.1 Terrahigh Fast", "wren"]);
    // Alike seats stay one line with their count; the username is drawn as every username is.
    const [alike] = other!.byClass("d1p-rec-player");
    expect(alike!.byClass("d1p-user").map(node => node.textContent)).toEqual(["coffee-ant"]);
    expect(alike!.byClass("d1p-count")[0]!.textContent).toBe("×2, 2 seats");
    expect(css()).toContain(".d1p-rec-player + .d1p-rec-player { margin-top: 0.25rem; }");
    p.mounted.destroy();
  });

  it("keys every Recordings column's head and cells alike, so the render check can hold each cell to its head's x", () => {
    const { p, recordings } = show({ recordings: { status: "ready", rows: [recording] } });
    const table = recordings.card.byClass("d1p-rec-table")[0]!;
    expect(table.dataset.colTable).toBe("");
    const head = table.byClass("d1p-rec-head")[0]!;
    expect(head.dataset.colHead).toBe("");
    const keys = (node: ElementPort) => node.all().filter(child => child !== node && child.dataset.col !== undefined).map(child => child.dataset.col);
    expect(keys(head)).toEqual(["when", "type", "c0", "c1", "c2", "c3"]);
    expect(keys(recordings.list.children[0]!)).toEqual(["when", "type", "c0", "c1", "c2", "c3"]);
    // Every head in the head ink: no colony colour on the heads.
    expect(head.byClass("d1p-rec-colony").map(node => [node.className, node.style.properties.size])).toEqual(Array.from({ length: 4 }, () => ["d1p-rec-colony", 0]));
    p.mounted.destroy();
  });

  it("retains the entire long builder/model name in text and hover title", () => {
    const handle = "long-builder-" + "x".repeat(64), model = "synthetic/" + "long-model-".repeat(12);
    const rec: Recording = { ...recording, seats: [{ ...recording.seats[0]!, handle, modelLabel: model }, recording.seats[1]!] };
    const { p, recordings } = show({ recordings: { status: "ready", rows: [rec] } });
    const name = recordings.list.byClass("d1p-rec-name")[0]!;
    expect(name.textContent).toBe(`${handle} ${model.slice("synthetic/".length)}`);
    expect(name.title).toBe(name.textContent);
    expect(name.byClass("d1p-user")[0]!.textContent).toBe(handle);
    // The model holds its own leading space, so the builder and the model can shorten apart.
    expect(name.byClass("d1p-mname")[0]!.textContent).toBe(` ${model.slice("synthetic/".length)}`);
    p.mounted.destroy();
  });

  it("preserves rating focus and tap behavior across a refresh", () => {
    const rec = { ...recording, seats: recording.seats.map(s => ({ ...s, startRating: rated(1500) })) };
    const { p, recordings } = show({ recordings: { status: "ready", rows: [rec] } });
    const badge = recordings.list.byClass("d1p-elo-badge")[0]!;
    badge.click();
    expect(badge.hasAttribute("data-open")).toBe(true);
    expect(p.active()).toBe(badge);
    p.mounted.update({ waiting: { status: "ready", rows: [] }, live: { status: "ready", rows: [live("new-live")] }, recordings: { status: "ready", rows: [rec] }, next: null });
    expect(p.active()?.dataset.key).toBe(badge.dataset.key);
    expect(p.active()?.isConnected).toBe(true);
    p.mounted.destroy();
  });

  it("keeps a historical colony outside canonical columns, with its own name, players, rating and result", () => {
    for (const winner of [0, 1] as const) {
      const rec: Recording = { ...recording, winner, colonyNames: ["Historical Colony", "Very Large Colony"],
        seats: [seat(0, 0, "historical-player/local", "historical-player", { startRating: rated(1510) }), seat(1, 1, "canonical-player/local", "canonical-player")] };
      const { p, recordings } = show({ recordings: { status: "ready", rows: [rec] } });
      const row = recordings.list.children[0]!;
      const slots = row.children.filter(node => node.classes().includes("d1p-rec-slot"));
      expect(slots.map(slot => slot.byClass("d1p-sr")[0]?.textContent ?? slot.textContent)).toEqual(["Very Large Colony: ", "—", "—", "—"]);
      expect(slots[0]!.byClass("d1p-rec-player")[0]!.textContent).toBe("canonical-player");
      expect(slots.flatMap(slot => slot.byClass("d1p-rec-colony"))).toEqual([]);
      const extra = row.byClass("d1p-rec-extra")[0]!;
      expect(extra.byClass("d1p-rec-colony").map(node => [node.textContent, node.title])).toEqual([["Historical", "Historical Colony"]]);
      expect(extra.byClass("d1p-rec-player")[0]!.textContent).toBe("historical-player1510 ± 80");
      expect(extra.byClass("d1p-rec-slot")[0]!.classes().includes("is-won")).toBe(winner === 0);
      expect(extra.byClass("d1p-rec-slot")[0]!.style.properties.has("--rec-win")).toBe(winner === 0);
      expect(slots[0]!.style.properties.has("--rec-win")).toBe(winner === 1);
      expect(extra.textContent.includes(", winner")).toBe(winner === 0);
      expect(recordings.list.byClass("d1p-rec-player")).toHaveLength(2);
      p.mounted.destroy();
    }
  });

  it("leaves all canonical columns empty when every stored colony has another name, preserving all players", () => {
    const rec: Recording = { ...recording, colonyNames: ["Old First Colony", "Old Second Colony", "Old Third Colony", "Old Fourth Colony"],
      seats: [0, 1, 2, 3].map(colony => seat(colony, colony as 0 | 1 | 2 | 3, `old-player-${colony}/local`, `old-player-${colony}`)), winner: 2 };
    const { p, recordings } = show({ recordings: { status: "ready", rows: [rec] } });
    const row = recordings.list.children[0]!;
    expect(row.children.filter(node => node.classes().includes("d1p-rec-slot")).map(slot => slot.textContent)).toEqual(["—", "—", "—", "—"]);
    const extra = row.byClass("d1p-rec-extra")[0]!;
    expect(extra.byClass("d1p-rec-colony").map(node => node.title)).toEqual(rec.colonyNames);
    expect(extra.byClass("d1p-rec-player").map(node => node.textContent)).toEqual(["old-player-0", "old-player-1", "old-player-2", "old-player-3"]);
    expect(extra.byClass("is-won")).toHaveLength(1);
    expect(extra.byClass("d1p-rec-slot").filter(slot => !slot.style.properties.has("--rec-win"))).toHaveLength(3);
    expect(recordings.card.byClass("d1p-rec-head")).toHaveLength(1);
    p.mounted.destroy();
  });
});
