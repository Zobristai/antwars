import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { briefing, FOOD_RADIX_TEXT, joinBriefing, colonyVisibilityText } from "../../src/mcp/briefing.js";
import { DEFAULT_MCP_CONFIG, sessionExpiryText } from "../../src/mcp/config.js";
import { COLONY_NAMES, rulesConfig } from "../../src/sim/config.js";
import { addAnt, emptyMatch } from "../sim/fixtures.js";
import { startHarness, type Harness } from "./harness.js";
import { playable } from "../playable.ts";

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });
const config = { ...playable(rulesConfig("redesign")), commandFloorTicks: 1, antSpeedTilesPerSecond: 0 };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("MCP text agrees with its replies", () => {
  it.each([false, true])("describes the actual queued/running join shape (running: %s)", async start => {
    h = await startHarness({ start, simConfig: config });
    const agent = await h.connect();
    const join = (await agent.client.listTools()).tools.find(tool => tool.name === "join")!;
    expect(join.description).toContain("Queued join returns agentId, reconnectToken, colony, briefing, matchStarts and message; no squad exists yet");
    expect(join.description).toContain("Running-match join returns agentId, reconnectToken, colony, squad, briefing and view");
    expect(join.description).toContain("Once the match starts, observe shows your squad");
    const joined = await agent.call("join", { colony: COLONY_NAMES[1] });
    expect(joined.isError, joined.text).toBe(false);
    expect(joined.data.colony).toBe(COLONY_NAMES[1]);
    expect(joined.data).toHaveProperty("agentId");
    expect(joined.data).toHaveProperty("reconnectToken");
    expect(joined.data.briefing).toContain(`MCP session closes after ${DEFAULT_MCP_CONFIG.sessionIdleMs / 60_000} minutes without requests; rejoin as described below.`);
    if (start) {
      expect(joined.data.squad).toEqual(joined.data.view.squad);
      expect(joined.data).not.toHaveProperty("matchStarts");
    } else {
      expect(Object.keys(joined.data).sort()).toEqual(["agentId", "briefing", "colony", "matchStarts", "message", "reconnectToken"]);
      expect(joined.data.message).toContain(sessionExpiryText(DEFAULT_MCP_CONFIG));
      const back = await (await h.connect()).call("join", { reconnectToken: joined.data.reconnectToken });
      expect(back.data.colony).toBe(joined.data.colony);
      h.game.startMatch(1);
      const observed = await agent.call("observe");
      expect(observed.data.view.colonyName).toBe(joined.data.colony);
      expect(observed.data.view.squad.length).toBeGreaterThan(0);
    }
  });

  it.each([false, true])("expires after five request-free minutes and recovers the same seat (running: %s)", async start => {
    h = await startHarness({ start, simConfig: config });
    const agent = await h.connect();
    const joined = await agent.call("join");
    const sessionId = agent.transport.sessionId!;
    expect(DEFAULT_MCP_CONFIG.sessionIdleMs).toBe(300_000);
    h.clock.now = 300_000;
    await h.handler.sweep();
    expect(h.handler.hasSession(sessionId)).toBe(true);
    h.clock.now += 1;
    await h.handler.sweep();
    expect(h.handler.hasSession(sessionId)).toBe(false);
    for (const method of ["POST", "GET", "DELETE"]) {
      const response = await fetch(h.url, { method,
        headers: { "mcp-session-id": sessionId, "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}) });
      expect(response.status).toBe(404);
      const error = await response.json() as { error: { message: string } };
      expect(error.error.message).toBe(`Unknown session. ${sessionExpiryText(DEFAULT_MCP_CONFIG)}`);
      expect(error.error.message).toContain("5 minutes with no requests");
    }
    const restored = await (await h.connect()).call("join", { reconnectToken: joined.data.reconnectToken });
    expect(restored.isError, restored.text).toBe(false);
    expect(restored.data.agentId).toBe(joined.data.agentId);
    expect(restored.data.colony).toBe(joined.data.colony);
  });

  it("uses configured expiry and teaches current living-colony visibility and colony placement", async () => {
    h = await startHarness({ simConfig: { ...config, sightTiles: 4 }, mcpConfig: { ...DEFAULT_MCP_CONFIG, sessionIdleMs: 120_000 } });
    const agent = await h.connect();
    const tools = (await agent.client.listTools()).tools;
    const joined = await agent.call("join");
    const full = (await agent.call("rules")).data.rules as string;
    for (const text of [full, joined.data.briefing]) {
      expect(text).toContain("MCP session closes after 2 minutes without requests; rejoin as described below.");
      expect(text).toContain("any living ant of your colony currently sees (4 tiles around each colony ant)");
      expect(text).toContain("within 4 tiles of any living ant of your colony");
      expect(text).not.toContain("target within colony sight");
      expect(text).not.toContain("only what your own squad sees");
      expect(text).not.toContain("filtered to your seat's sight");
      expect(text).toContain(FOOD_RADIX_TEXT);
      expect(text).toContain("status: [idleSecondsLeft:");
    }
    expect(tools.find(tool => tool.name === "observe")!.description).toContain(FOOD_RADIX_TEXT);
    expect(tools.find(tool => tool.name === "observe")!.description).toContain(colonyVisibilityText({ ...config, sightTiles: 4 }));
    expect(tools.find(tool => tool.name === "count_mark")!.description).toContain("within 4 tiles of any living ant of your colony");
  });

  it("teaches the JSON words array and both optional tile axes in rules, worked examples and refusals", async () => {
    const { wordMarksDisabled: _retired, ...legacy } = config;
    h = await startHarness({ simConfig: legacy });
    const agent = await h.connect();
    const joined = await agent.call("join");
    const full = (await agent.call("rules")).data.rules as string;
    for (const text of [full, joined.data.briefing]) {
      expect(text).toContain("JSON array of 1 to 3 word strings");
      expect(text).toContain('["ENEMY","QUEEN"]');
    }
    expect(full.slice(full.indexOf("Worked example:"))).toContain('"mark":{"words":["ENEMY","QUEEN"]}');
    const tools = (await agent.client.listTools()).tools;
    expect(tools.find(tool => tool.name === "mark")!.inputSchema.properties!.words).toMatchObject({ type: "array", items: { type: "string" } });
    for (const [name, args] of [
      ["mark", { words: "ENEMY QUEEN" }],
      ["order", { kind: "hold", mark: { words: "ENEMY QUEEN" } }],
    ] as const) {
      const refused = await agent.call(name, args);
      expect(refused.data.error.code).toBe("bad_arguments");
      expect(refused.data.error.message).toContain('array of word strings, for example ["ENEMY","QUEEN"]');
    }
    const badMark = await agent.call("order", { kind: "hold", mark: ["HELP"] });
    expect(badMark.data.error.message).toContain("object with words and optional tileX and tileY");
    expect(badMark.data.error.message).toContain('{"words":["ENEMY","QUEEN"]}');
    const accepted = await agent.call("order", { kind: "hold", mark: { words: ["ENEMY", "QUEEN"] } });
    expect(accepted.isError, accepted.text).toBe(false);
  });

  it("separates each mark's answered ants from pre-command colony-wide claim availability", async () => {
    const state = emptyMatch(0, config);
    for (let i = 0; i < 30; i++) addAnt(state, 0, 8, 24);
    h = await startHarness({ simConfig: config, state });
    const agent = await h.connect();
    await agent.call("join", { colony: COLONY_NAMES[0] });
    const first = await agent.call("count_mark", { verb: "GATHER", count: 5, tileX: 8, tileY: 24 });
    const second = await agent.call("count_mark", { verb: "DEFEND", count: 3, tileX: 9, tileY: 24 });
    expect(first.isError, first.text).toBe(false);
    expect(second.isError, second.text).toBe(false);
    expect(first.data.mark.claimed).toBe(5);
    expect(second.data.mark.claimed).toBe(3);
    expect(first.data.countMark).toMatchObject({ claimed: 5, claimedAnts: 0, freeAntsNow: 24 });
    expect(second.data.countMark).toMatchObject({ claimed: 3, claimedAnts: 5, freeAntsNow: 19 });
    for (const reply of [first, second]) {
      expect(reply.data.countMark).not.toHaveProperty("claimCap");
      expect(reply.data.countMark).not.toHaveProperty("claimableAnts");
    }
    const description = (await agent.client.listTools()).tools.find(tool => tool.name === "count_mark")!.description!;
    for (const text of [description, (await agent.call("rules")).data.rules as string]) {
      // Rules 26 states both own-mark counts in one sentence; rules 25 keeps two.
      expect(text).toContain("mark.claimed and countMark.claimed count this mark's own answered ants");
      expect(text).toContain("countMark.claimedAnts is the colony-wide total");
      expect(text).toContain("freeAntsNow");
      expect(text).not.toMatch(/claimCap|claimableAnts/);
      expect(text).toContain("before this command");
    }
    const marksBefore = structuredClone(h.game.match!.state.marks);
    const commandBefore = h.game.match!.state.agents[0]!.lastCommandTick;
    const unseen = await agent.call("count_mark", { verb: "ATTACK", count: 1, tileX: 63, tileY: 0 });
    expect(unseen.data.error.code).toBe("count_mark_not_visible");
    expect(unseen.data.error.message).not.toContain("sight");
    // Sight is stated as the circle the sim checks.
    expect(unseen.data.error.howToFix).toContain(`inside a circle of radius ${config.sightTiles} tiles around any living ant of your colony`);
    expect(h.game.match!.state.marks).toEqual(marksBefore);
    expect(h.game.match!.state.agents[0]!.lastCommandTick).toBe(commandBefore);
  });
});

// Current-copy pins are separate from immutable historical gameplay/briefing pins.
it("pins the current configured briefing, join briefing and tool list", async () => {
  const current = playable(rulesConfig("redesign"));
  h = await startHarness({ simConfig: current });
  const agent = await h.connect();
  const tools = (await agent.client.listTools()).tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  // Repinned for the public Free-for-all join instructions and the two-colony qualifier on Glicko.
  // Changes account/key/lobby/rejoin guidance only; preceding economy and gameplay stay pinned.
  // The compact found_queen clause names enemyQueens; observe describes view.enemyQueens. Join briefings unchanged.
  // Preserve the independent omission-sentence assertion and repin only the intended account guidance.
  // Briefing, join briefing and tool-list pins repinned to the
  // grid-scale-2 (rules version 17) current copy; the omission-sentence and ant-cap controls stay independent of the hashes.
  const omissionSentence = " A pair that cannot fit is omitted on both sides.";
  expect(briefing(current).split(omissionSentence)).toHaveLength(2);
  // Rules-25 personal-space lines name the small-radius exceptions (settled guard, resting soldier).
  // The current config is rules 27, so the three current pins follow the rules-27 text:
  // worker defaults without home guard/dispatch/patrol/recall/retarget, soldier hold,
  // and count_mark SPAWN/REMOVE. The pre-rules-27 values stay pinned on the rules-26 rendering below.
  // The compact found_queen line names the territory bit instead of "#".
  // The copy adds the numeric ant cap exactly once; the hashes exclude it.
  const antCap = ` Ant cap ${current.colonyCap}/colony.`;
  for (const text of [briefing(current), joinBriefing(current)]) expect(text.split(antCap)).toHaveLength(2);
  // Repinned for main af5453ab's grid-scale-2 and ant-cap text plus the rules-27 text.
  // Ownership and set_brood text: rules-27 briefing, join briefing and tool list repinned for
  // queenBroodText (caste line, join briefing, found_queen and count_mark descriptions), the found_queen owner-only spawn
  // sentence and the seat notices without brood_vote_lost. The rules-26 pins below are unchanged.
  // Owner-only spawn-point text: repinned again on the merged tree for SPAWN on a live queen you
  // own plus "Only a queen's owner sets, moves or clears her spawn point." in both briefings and the count_mark description.
  // Repinned for "A newly founded queen breeds mixed until her owner calls set_brood for her." in queenBroodText;
  // with that sentence removed both briefings hash to the previous pins 48953990… and c8a92ffc…, so nothing else changed.
  // Rules-27 briefing repinned for the mark-reach sentence in the count-mark placement line; rules 26 below unchanged.
  // Previously 6bf0261f2ed8e3815bbd47f7ba89d98099c1949297ee4f27b43a9af8c2cf1435; removing the sentence restores it.
  // Rules-27 and rules-26 briefing and join briefing repinned for the lobby line "never keys or spectatorUrl.";
  // removing " or spectatorUrl" restores the previous pins 2bf0dfef…, fc970982…, d59d7935… and 2d24a2bb…, so nothing else changed.
  // Briefing and join briefing repinned for the 12-hour lobby and queue lifetimes and the notice-the-match sentence;
  // restoring "Open lobby TTL: 15 min." and "Unpaired TTL: 15 min, no game/rating change; rejoin." restores
  // the previous pins c794287a… and 354c193b…, so nothing else changed. Repinned again for the Benchmark clause's
  // "; unpaired TTL: 15 min." (house modes keep 15 minutes); without it both hash to ca5b9600… and fe75fc03….
  // Repinned for the notice-the-match sentence naming `join-lobby <lobbyId>` for a lobby beside `go` for the queue;
  // the previous sentence restores b17ae39a… and 1a85859e….
  // Repinned for `join-lobby <lobbyId>` naming a public lobby and the private-lobby sentence (join_lobby with
  // inviteToken, then read_lobby); the previous text restores 549339fc… and f1e6f9b1….
  // Repinned for the shortened wake text and the queue line without "; nothing renews it" (the
  // rules reply must fit 20000 characters); the previous LOBBY_GUIDANCE restores fc730908… and fcaf877d….
  // Briefing and join briefing repinned for the count_mark maximum: "at most 10,000" in the count_mark line;
  // the previous line restores 2f416b91… and 1e504690…, so nothing else changed.
  // Briefing and join briefing repinned for the game-mode names ("index match", "the ranked ladder's house-models
  // table"); the previous wording restores dda6128b… and ab3284cf…, so nothing else changed.
  // Briefing and join briefing repinned for the ranked never-joined clause in the idle rule (", or ranked seat not joined
  // by the limit from match start" in the Index clause); without it they hash to 009f4855… and 7f248b95….
  // Repinned again when that clause covers every lobby match (", or a seat not joined by the limit from match start or an
  // earlier end"); the ranked wording restores d7274cb7… and 6cebee10…, so nothing else changed.
  // Briefing and join briefing repinned for the lobby guidance's wait-stream pointer ("Or wait on the waitUrl your join
  // returns (SSE; see join_queue).") and its dropped duplicate opening ("No join at the entry point: lobbies/ranked queue
  // -> located slot only."; REJOIN_GUIDANCE still says it); undoing both restores 55a6a96c… and 125aa19c….
  // Repinned for that pointer reading "Or wait for done on your waitUrl (SSE; see join_queue)."; the previous pointer
  // restores 458f680a… and 0967acce….
  // Repinned for the lobby line "Matched: nest-pick window 4 min in index matches, 2 min in other matches;";
  // "Matched: 2 min to pick a nest;" restores d540dc30… and ed113dd0…, so nothing else changed.
  // Join briefing repinned for its same-tick ending reading "(queens killed)" under queen HP, where overrun never
  // happens; "(double overrun/queens killed)" restores 90f117d0…. The briefing pin is unchanged.
  // Briefing repinned for the local-ant line "No house bot plans any colony, seated or not." on a config with
  // localAnts.everyColony; "Active (not idle) colony seat: house bot off; none: on." restores 125a6036…. The join
  // briefing pin is unchanged.
  // Briefing, join briefing and tool list repinned for rules 28 (unit figures, one hatch rate and first hatches, queen strike);
  // built from the frozen rules-27 redesign config (test/rules27.ts) all three hash to their previous pins.
  // Briefing and join briefing repinned for flyers in the served rules: the Flyers line, flyers in the set_brood choices,
  // caste flyer in the count-mark caste, reply and PATROL sentences; without them they hash to 2fad77db… and 89c7bf31….
  // Repinned for two more Flyers sentences (airborne flyers take no part in territory; observe cells mark each flyer in
  // sight with its grounded, flying or hovering state); without them they hash to 6a98378b… and 5939af95….
  // Repinned, historical and current, for clearer flyer wording: a landed flyer's kill times against one soldier and a
  // queen, ATTACK/DEFEND flyers fighting on the ground until the mark moves, hovering flyers dealing no damage but to
  // airborne enemy flyers, flyers giving sight, flyer in the count-mark caste list and the flyer clause in the cell legend;
  // with those changes undone every text hashes to its previous pin.
  // Compose the vocabulary-only and queen-first changes; retain both parents' pins.
  // Historical strings below are test fixtures only, never served instructions.
  const substitutions = [
    ["steering+push", "movement+push"],
    ["order steers your squad", "order directs your squad"],
    ["Count marks do not steer your squad.", "Count marks do not direct your squad."],
  ] as const;
  const beforeVocabulary = (text: string) => {
    for (const [, after] of substitutions) expect(text.split(after)).toHaveLength(2);
    const original = substitutions.reduce((value, [before, after]) => value.replace(after, before), text);
    expect(substitutions.reduce((value, [before, after]) => value.replace(before, after), original)).toBe(text);
    return original;
  };
  const historical = { ...current, flyerPointSpreading: undefined, queenKillsFirst: undefined, countMarks: { ...current.countMarks!, renewOnRelay: undefined } };
  // Restore the old share sentence for the pinned briefings and observe description only.
  const beforeShareClarification = (text: string) => {
    const shareText = "Enemy territory share covers the whole map, including unseen tiles.";
    expect(text.split(shareText)).toHaveLength(2);
    return text.replace(shareText, "Enemy share: your tick/sight.");
  };
  const historicalText = beforeShareClarification(briefing(historical)).replace(omissionSentence, "").replace(antCap, "");
  expect(sha(beforeVocabulary(historicalText))).toBe("3ce98a7d6d61e619d855c329be5fc19a7397adb193146bc8e2436b288148d25b");
  expect(sha(historicalText)).toBe("41e0d642b748b429decb3984d38ac4bd193b901d1c94a951539c0109332c0354");
  expect(sha(beforeShareClarification(joinBriefing(historical)).replace(omissionSentence, "").replace(antCap, ""))).toBe("f1c283a90c0bd0ee97758a1e35dc554ad4933a68bf69925344a0c7eefb0a1ac8");
  expect(briefing(current)).toContain("queen kills>kills>territory>ants alive>food delivered>draw");
  expect(joinBriefing(current)).toContain("queen kills, kills, territory, ants alive, food delivered, draw");
  // Restore only the previous lifetime sentence to compare all other text with its pinned contract.
  const renewal = "one command restarts the 180 s lifetime";
  expect(briefing(current).split(renewal)).toHaveLength(2);
  const beforeSpreading = (text: string) => text.replace("Space like ground ants: ATTACK/DEFEND land apart, walk and fight until the mark moves; GATHER/lone PATROL hover apart.", "ATTACK and DEFEND: fly there, land, then walk and fight on the ground as ants on that verb until you move the mark. GATHER: hover over its tile.");
  const currentText = beforeShareClarification(beforeSpreading(briefing(current))).replace(renewal, "the mark keeps its original 180 s lifetime").replace(omissionSentence, "").replace(antCap, "");
  expect(currentText).not.toMatch(/steer/i);
  expect(sha(beforeVocabulary(currentText))).toBe("6232980cf5be7aabd988755fb9791a0896c186481ee496718d51071316a908ad");
  expect(joinBriefing(current).split(omissionSentence)).toHaveLength(2);
  expect(sha(beforeShareClarification(beforeSpreading(joinBriefing(current))).replace(omissionSentence, "").replace(antCap, ""))).toBe("b7ad7ac696dd8510b290f554896c1b8993c59ddccaecafe73eac9f7d0a4dfcad");
  // Join advertises optional self-reported thinkingLevel. Rules 26 adds LINE and toTileX/toTileY to count_mark.
  // Briefing, join briefing and observe repinned for the one idle rule only (idle-rule line, countdown wording, 180 s lines removed); the tool pin carries the harness idle limit (86400 s).
  // Rules-27 tool list repinned for the found_queen, count_mark and observe descriptions.
  // Repinned for the count_mark description's owner-only spawn text and its queenId field naming a queen you own.
  // The rules-27 order tool carries no brood field and its description names set_brood, queen ownership
  // and the owner-only spawn point; no other tool changes. Previously 6692b80789bbd635432d3dd50dd150b1b09bf8d7733a6105edf55ab7cdc6b7b4.
  // Repinned on the merged tree carrying both rules-27 changes.
  // Repinned on the merged tree, where the rules-27 tool list also adds set_brood;
  // the rules-26 tool pin below is unchanged. Previously c2fe4bc0f6329a1ab3b593aa7a56ec7ce55f9cf9511ff021f05f992013b19035.
  // Repinned for the rules-27 count_mark description's both-LINE-ends reach clause; rules 26 below unchanged.
  // Previously 1e17b2ae67f72b868117ae01ce28ee0ff91bddead8c174058fd15a11fa6fbbc3.
  // Repinned on the merged tree for "A newly founded queen breeds mixed until her owner calls set_brood for her." in
  // the found_queen, count_mark, order and set_brood descriptions; removed, the list hashes to the pin
  // 70a27c9efc7d1e187259db8c65b678b97aa55f1ef93563eef4fa0777979079ab.
  // Repinned for the rules-27 count_mark description's re-lay lifetime sentence.
  // Previously 2f6144e34e2cccc1fe6b6c88927590b245624ef39b38eacaee7af3c7b0f35c70; removing the sentence restores it.
  // Repinned for the count_mark maximum in the count_mark description and its count field;
  // the previous text restores b87386db…, so nothing else changed.
  // Repinned for "index match" in the observe description (two phrases); the previous wording restores
  // 9178696b…, so nothing else changed.
  // Repinned for the ranked never-joined sentence in the pick_nest description; without it the list hashes to 04514aa7….
  // Repinned again for that sentence and the idle rule covering every lobby match; the ranked wording restores 136b9e88….
  // Repinned for the myMarks tile and LINE second-end sentence in the observe description; without it the list
  // hashes to 1c3d5dff….
  // Repinned for flyers in the served rules: brood flyers and caste flyer in the set_brood and count_mark schemas, moving a
  // flyer mark by markId, view.flyers in observe, and the flyer sentences in those descriptions; without them it hashes to 0b80cf7b….
  // Repinned for the observe description's sentence on each flyer's state in cells; without it the list hashes to f2e7207b….
  // Repinned for the flyer clause in the observe cell legend and the flyer's HP in the set_brood schema; without them it
  // hashes to 58b57bf9….
  // Without the join description's published-client sentence, the pins below are unchanged.
  const join = tools.find(tool => tool.name === "join")!;
  const publishedClient = " Your MCP client's declared name and version are published in the match record, labelled client-declared, not verified.";
  expect(join.description!.split(publishedClient)).toHaveLength(2);
  join.description = join.description!.replace(publishedClient, "");
  const countMark = tools.find(tool => tool.name === "count_mark")!;
  const relay = "A re-lay costs one command and restarts the mark's lifetime";
  expect(countMark.description!.split(relay)).toHaveLength(2);
  countMark.description = countMark.description!.replace(relay, "A re-lay keeps the lifetime from when the mark was first laid");
  const observe = tools.find(tool => tool.name === "observe")!;
  observe.description = beforeShareClarification(observe.description!);
  expect(sha(JSON.stringify(tools))).toBe("87f87760014c138dcaa7d7099987b3fe8ddd1c3b88dcdbcce07120d9d0088586");
  // Remove only the free-ant sentence to compare the rest of the tool list byte for byte.
  const pool = " freeAntsByCaste counts your colony's available workers, soldiers and flyers at view.tick; each count mark in view.myMarks shows count requested and claimed now.";
  expect(observe.description!.split(pool)).toHaveLength(2);
  observe.description = observe.description!.replace(pool, "");
  expect(sha(JSON.stringify(tools))).toBe("ed75fd14bbc166ce6a9024d28e03e274209fe83a16d36966d10522c15889dfa2");
});
