import { afterEach, expect, it, vi } from "vitest";
import type { RecordingLobby } from "../../src/replays/history-routes.ts";
import { attributeRoster, type CurrentRosterSeats } from "../../src/replays/roster-ownership.ts";

const seatId = "fixture-seat-id", name = "sample-orbit";
const rows = ["replay-1", "replay-2"].map(id => ({ id, seats: [{ handle: name, colony: 0 }, { handle: null, colony: 1 }] }));
const lobby = async (): Promise<RecordingLobby> => ({ kind: "public", mode: null, size: 1, colonies: [[{ id: seatId, displayName: name }], []] });
const failing: CurrentRosterSeats = async () => { throw Error(`owner read failed for ${name} ${seatId}`); };
const warning = "antwar match list owner lookup failed; showing names without roster links";

afterEach(() => { vi.restoreAllMocks(); });

it("keeps archive names as plain text and logs one data-free warning when the owner lookup fails", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await attributeRoster(rows, lobby, failing, new AbortController().signal, "archive");
  expect(result).toEqual(rows);
  expect(result[0]!.seats[0]).not.toHaveProperty("rosterUser");
  expect(warn.mock.calls).toEqual([[warning]]);
});

it("still fails a directory build without a warning when the owner lookup fails", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(attributeRoster(rows, lobby, failing, new AbortController().signal, "directory")).rejects.toThrow("owner read failed");
  expect(warn).not.toHaveBeenCalled();
});

it("rejects a cancelled archive read without a warning", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const aborts = new AbortController();
  const current: CurrentRosterSeats = async () => { aborts.abort(); throw Error("owner read cancelled"); };
  await expect(attributeRoster(rows, lobby, current, aborts.signal, "archive")).rejects.toThrow();
  expect(warn).not.toHaveBeenCalled();
});
