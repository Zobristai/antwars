import { expect, it } from "vitest";
import { decodeMessage, encodeMessage } from "../../src/live/format.ts";
import { packMessages, TICK_MS } from "../../src/live/snapshot.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";
import { Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { storyMark } from "../../web/src/colony-story.ts";
import { colonyStats, livingAnts } from "../../web/src/overlays.ts";
import { readMarks, recordingMessages } from "../../web/src/recording.ts";
import type { ReplayEvent } from "../../web/src/replay-events.ts";

it("plots playback's living population and stores at sampled ticks, including spending and the marked tick", async () => {
  const messages = scale2Packets(61).map(decodeMessage);
  for (const [tick, food] of [[29, 75], [30, 22], [58, 50]]) {
    messages[tick].events.push({ kind: "store", colony: 1, food, nextHatchTick: 100, nextCost: 10 });
  }
  for (const m of messages.slice(30)) m.ants.count--;
  messages[30].events.push({ kind: "queenLost", queen: { ...messages[0].full!.queens![0], lostTick: 29 } });
  messages[60].events.push({ kind: "end", result: { winner: 0, reason: "time_up", decidedBy: "kills", tick: 59, nextStartMs: null } });
  const bytes = packMessages(messages.map(m => encodeMessage(m)));
  const stream = () => recordingMessages(new Response(new Uint8Array(bytes)).body!);
  const { story } = await readMarks(stream(), 0);
  expect(story?.mark.index).toBe(30);
  const playback = new Playback(), frame = new Frame();
  for await (const { message } of stream()) {
    const at = message.tick * TICK_MS;
    playback.push(message, at);
    playback.sample(at + RENDER_DELAY_MS, frame);
    if (![0, 1, 29, 30, 45, 60].includes(message.tick)) continue;
    expect(frame.tick).toBe(message.tick);
    expect(story!.series.map(c => c.ants[frame.tick])).toEqual(colonyStats(frame).map(livingAnts));
    expect(story!.series.map(c => c.food[frame.tick])).toEqual(frame.board!.stores.map(s => s.food));
  }
  expect(story!.series[1].food.slice(29, 31)).toEqual([75, 22]);
});

const mark = (tick: number, kind: ReplayEvent["kind"]): ReplayEvent => ({ tick, kind, colony: kind === "fight" ? null : 1, ms: (tick - 100) * TICK_MS });
const series = () => [50, 40, 30, 20].map(count => ({ ants: Array<number>(501).fill(count), food: [] }));

it("finds the largest gain using the largest rival at each endpoint, clipping to the match and keeping the earliest tie", () => {
  const counts = series();
  counts[2].ants[0] = 45;
  counts[3].ants[200] = 43;
  counts[3].ants[500] = 48;
  counts[0].ants[500] = 62;
  const events = [mark(150, "fight"), mark(550, "food"), mark(590, "nest")];
  expect(storyMark(counts, 0, events.slice(0, 1), 100)).toEqual({ index: 50, event: events[0], swing: { before: 5, after: 7 } });
  expect(storyMark(counts, 0, events, 100)).toEqual({ index: 450, event: events[1], swing: { before: 10, after: 14 } });
});

it.each([0, null])("uses the first nest loss, first fight, last food lead or finish without a winning gain (winner %s)", winner => {
  const events = [mark(110, "food"), mark(120, "food"), mark(130, "fight"), mark(140, "fight"), mark(150, "nest"), mark(160, "nest")];
  for (const [length, index] of [[6, 4], [4, 2], [2, 1]]) {
    expect(storyMark(series(), winner, events.slice(0, length), 100)).toMatchObject({ event: events[index], swing: null });
  }
  expect(storyMark(series(), winner, [], 100)).toEqual({ index: 500, event: null, swing: null });
});
