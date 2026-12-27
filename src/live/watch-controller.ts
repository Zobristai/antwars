import type { AccountStores } from "../accounts/service.js";
import { seatKeyOf, type LobbySeat } from "../mcp/game.js";
import type { LiveGame } from "../server.js";
import type { SimState } from "../sim/types.js";
import type { PrivateArchive } from "../replays/private-archive.js";
import { RETRY_DELAYS_MS } from "../records/handoff.js";
import { createActivity, slotActivity } from "../slots/activity.js";
import type { StreamAgent, StreamIdentity } from "./format.js";
import type { LiveHub, LiveHubOptions } from "./hub.js";
import { captureMatchAccess, type MatchAccess } from "./match-access.js";
import type { SeatDetails, WatchRegistry } from "./watch-registry.js";
import type { StartRating } from "../replays/history.js";
import { logUnlistedHouse } from "../rating/unlistedHouse.js";
import { seatRating } from "./seat-rating.js";
import type { TestRecordings } from "../replays/test-recordings.js";

/**
 * rd and ratedMatches come from the same pre-start read as elo and are present exactly when it is. The stream's identity
 * projection (src/live/model.ts playerIdentity) carries the display name, elo and rd, as the live catalog shows them;
 * ratedMatches stays on this server and its handover save, reaching only the match's private record input (startRatings).
 */
type SeatIdentity = StreamIdentity & { readonly identityId: string; readonly rd?: number; readonly ratedMatches?: number };
interface Prepared {
  readonly access: MatchAccess;
  /** By seat key: an identity holding several seats has one entry per seat. */
  readonly bySeat: ReadonlyMap<string, SeatIdentity>;
  /** The stream's start, the match's registry key; set once the match has started here. */
  readonly startedAt?: number;
}
/** A started lobby's watch metadata as a handover save carries it: JSON-safe. */
export interface WatchSave {
  readonly access: MatchAccess;
  readonly startedAt: number;
  readonly seats: readonly (readonly [seatKey: string, identity: SeatIdentity])[];
}
export interface WatchController {
  readonly hubOptions: LiveHubOptions;
  prepare(lobbyId: string, seats: readonly LobbySeat[]): Promise<void>;
  started(seq: number, state: SimState, live: LiveGame, hub: LiveHub): void;
  /** The watch part of a handover save of a lobby whose match started or resumed here. */
  save(lobbyId: string): WatchSave;
  /**
   * Restore a saved lobby's watch metadata on this server, so its final ratings resolve here. Returns the match access
   * and seat identities its resumed stream uses. It lists nothing: a restored match may never be this server's.
   */
  resume(meta: unknown, live: LiveGame): Promise<{ access: MatchAccess; identity: (agentId: string) => StreamIdentity | undefined }>;
  /**
   * This server's run, runId, adopted the resumed lobby's match: list it under that run (registry resumed), which the
   * registry refuses once another run holds the match. Nothing for a lobby not resumed here.
   */
  adopted(lobbyId: string, runId: string): void;
  /** Wait for finished recordings only, not a playing match or delayed stream. */
  drainRecordings(withinMs: number): Promise<void>;
  close(): void;
}

/**
 * Store work is outside the tick loop; a failed publication retries without dropping or reordering it.
 * Each job holds the slot's server busy from publish until it succeeds, across its retries.
 */
export function createWatchController(options: {
  accounts: AccountStores; registry: WatchRegistry; slot: string; origin: string; archive?: PrivateArchive;
  /** Where a test match's recording is marked test before it is published (src/replays/test-recordings.ts). */
  testRecordings?: TestRecordings;
}): WatchController {
  const { accounts, registry } = options;
  const prepared = new Map<string, Prepared>();
  /** The lobby seated here, with the slot's run it begins under. */
  let current: (Prepared & { readonly runId: string }) | undefined;
  /**
   * The run each started or adopted lobby's match is this server's under, kept until its replay is saved: the registry
   * takes its playback end and replay id only from the run holding the match.
   */
  const runs = new Map<string, string>();
  /**
   * Each lobby's seat model labels by stream display name, as its delayed playback shows them (hub onReleased): a seat's
   * label reaches the catalog no earlier than spectators see that seat join. A seat that reported none is left out.
   */
  const shown = new Map<string, ShownSeats>();
  /** The labels last written for each lobby, so an unchanged set is not written again. */
  const published = new Map<string, string>();
  /** Write the lobby's shown labels once its match is this server's run's (started here, or a resumed match once adopted), so
   * a resumed match's labels are published under the run that holds it, whatever the server it came from published. */
  const publishLabels = (lobbyId: string) => {
    const seen = shown.get(lobbyId);
    if (!runs.has(lobbyId) || seen === undefined) return;
    const text = JSON.stringify(seen);
    if (published.get(lobbyId) === text) return;
    published.set(lobbyId, text);
    const { modelLabels, ...details } = seen;
    if (details.joined.length > 0 || [modelLabels, details.thinkingLevels, details.serviceTiers].some(map => Object.keys(map).length > 0)) {
      publishOwned(lobbyId, runId => registry.seatLabels(lobbyId, runId, modelLabels, details), "seat labels");
    }
  };
  /** Publish a fenced write under the lobby's run; a run that no longer holds the match leaves the entry its owner's. */
  const publishOwned = (lobbyId: string, write: (runId: string) => Promise<boolean>, what: string, settled?: () => void) => {
    const runId = runs.get(lobbyId);
    const refused = () => console.log(`antwar slot ${options.slot}: lobby ${lobbyId}'s match is not run ${runId ?? "(none)"}'s; its ${what} is left to its owner`);
    if (runId === undefined) { refused(); settled?.(); return; }
    publish(async () => { if (!await write(runId)) refused(); settled?.(); }, settled);
  };
  let closed = false;
  // A separate idle check over just finished saves and their link writes. The slot itself can still be playing.
  const recordingWork = createActivity();
  let drainingUntil = 0;
  const publicationQueue = (replayId?: string) => {
    const jobs: { readonly run: () => Promise<void>; readonly release: () => void; readonly cancel?: () => void }[] = [];
    let busy = false, failures = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const drain = async () => {
      if (busy || closed) return;
      busy = true;
      try {
        while (!closed && jobs.length) { await jobs[0]!.run(); jobs.shift()?.release(); failures = 0; }
      } catch (error) {
        if (closed) return;
        if (failures === 0) console.error(replayId === undefined ? "antwar spectator metadata publication failed; retrying"
          : `antwar recording ${replayId} replay upload failed: ${error instanceof Error ? error.message : String(error)}; retrying`);
        const delay = replayId === undefined || Date.now() < drainingUntil ? RETRY_DELAYS_MS[0]!
          : RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]!;
        failures++;
        timer = setTimeout(() => { timer = undefined; void drain(); }, delay);
      } finally { busy = false; }
    };
    return {
      publish(job: () => Promise<void>, cancel?: () => void) {
        if (closed) { cancel?.(); return; }
        jobs.push({ run: job, release: slotActivity(options.slot).hold("spectator metadata publication"), cancel });
        if (timer === undefined) void drain();
      },
      retryNow() {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        void drain();
      },
      close() { clearTimeout(timer); for (const job of jobs.splice(0)) { job.cancel?.(); job.release(); } },
    };
  };
  const metadata = publicationQueue(), ownership = publicationQueue();
  const publish = metadata.publish;
  const uploads = new Set<ReturnType<typeof publicationQueue>>();
  // Ownership must precede saving, but must not wait for playback-end publication to succeed.
  // Keep its retries independent while retaining the order of the public metadata writes.
  return {
    async drainRecordings(withinMs) {
      if (recordingWork.idle) return;
      drainingUntil = Date.now() + withinMs;
      for (const queue of uploads) queue.retryNow();
      ownership.retryNow();
      metadata.retryNow();
      let deadline: NodeJS.Timeout | undefined;
      await Promise.race([recordingWork.whenIdle(), new Promise<void>(resolve => { deadline = setTimeout(resolve, withinMs); })]);
      clearTimeout(deadline);
      if (!recordingWork.idle) console.error(`antwar slot ${options.slot}: recording upload or replay link still pending at shutdown`);
    },
    hubOptions: {
      requireMatchAccess: true,
      async finishRecording(recording) {
        // One queue per binary: a failed upload must not block another lobby or the ordered metadata writes.
        const queue = publicationQueue(recording.id);
        const release = recordingWork.hold(`recording ${recording.id}`);
        uploads.add(queue);
        try {
          return await recording.finish(create => new Promise<boolean>(resolve => {
            queue.publish(async () => { await create(); resolve(true); }, () => resolve(false));
          }));
        } finally {
          uploads.delete(queue);
          release(); // onReplaySaved has taken the link's hold before finish settles.
        }
      },
      beforeRecordingPublication(access, replayId) {
        return new Promise<void>((resolve, reject) => {
          const cancel = () => reject(new Error("Recording publication stopped"));
          ownership.publish(async () => {
            await registry.recordOwners(access.lobbyId, replayId);
            // A test match's recording is marked before any public list can see it, with or without its lobby.
            if (access.test) await options.testRecordings?.mark(replayId);
            if (closed) cancel(); else resolve();
          }, cancel);
        });
      },
      activity: slotActivity(options.slot),
      currentInvite: (id, token) => accounts.lobbies.isInviteCurrent(id, token),
      privateReplayStore: id => options.archive?.forLobby(id),
      onPlaybackFinished(access) {
        publishOwned(access.lobbyId, runId => registry.playbackFinished(access.lobbyId, runId), "playback end");
        prepared.delete(access.lobbyId);
      },
      onReleased(access, agents) {
        shown.set(access.lobbyId, releasedLabels(agents));
        publishLabels(access.lobbyId);
      },
      onReplaySaved(access, id) {
        publishOwned(access.lobbyId, runId => registry.replaySaved(access.lobbyId, runId, id), "replay id", recordingWork.hold(`link ${id}`));
        runs.delete(access.lobbyId);
        published.delete(access.lobbyId);
        shown.delete(access.lobbyId);
      },
      startRatings(access) {
        const metadata = prepared.get(access.lobbyId);
        if (metadata === undefined) return undefined;
        const starts: Record<string, StartRating> = {};
        for (const seat of metadata.bySeat.values()) {
          if (seat.elo !== undefined && seat.rd !== undefined && seat.ratedMatches !== undefined) {
            starts[seat.displayName] = { rating: seat.elo, rd: seat.rd, ratedMatches: seat.ratedMatches };
          }
        }
        return Object.keys(starts).length === 0 ? undefined : starts;
      },
      async resultRatings(access, agents) {
        const lobby = await accounts.lobbies.readLobby(access.lobbyId);
        if (!lobby.ok || lobby.value.state !== "ended") return null;
        if (lobby.value.outcome === "stopped" || lobby.value.outcome === "not_played") return [];
        const changes = await accounts.ratings.readMatchChanges(access.lobbyId);
        if (changes === null) return null;
        const metadata = prepared.get(access.lobbyId);
        if (!metadata) throw new Error("Missing spectator match metadata");
        const seated = [...metadata.bySeat.values()];
        return agents.flatMap((agent, index) => {
          // The stream carries no seat key; each seat's display name is unique within the match.
          const member = agent.identity && seated.find(seat => seat.displayName === agent.identity!.displayName);
          if (!member) throw new Error("Missing spectator seated identity");
          const change = changes.find(row => row.identityId === member.identityId);
          if (!change) throw new Error("Missing spectator rating outcome");
          return [{ agent: index, before: change.before, after: change.after }];
        });
      },
    },
    async prepare(lobbyId, seats) {
      const [lobby, instance] = await Promise.all([accounts.lobbies.readLobby(lobbyId), accounts.lobbies.resolveSlot(options.slot)]);
      if (!lobby.ok || lobby.value.state !== "holding" || lobby.value.slot !== options.slot || lobby.value.rated === null || !instance) throw new Error("Spectator lobby not ready");
      const { challenge, mode } = lobby.value;
      const members = await Promise.all(seats.map(async seat => {
        const read = await seatRating((id, ranked) => accounts.ratings.readRating(id, ranked), seat.identityId, mode ?? null,
          challenge !== undefined && seat.colony === challenge.heldColony);
        return { ...seat, ...(read === null ? {} : { elo: read.rating, rd: read.rd, ratedMatches: read.ratedMatches }) };
      }));
      if (closed) throw new Error("Spectator server closed");
      current = { access: { lobbyId, visibility: lobby.value.kind, rated: lobby.value.rated, mode: lobby.value.mode,
        ...(lobby.value.test ? { test: true as const } : {}) }, runId: instance.runId,
        bySeat: seatIdentities(members) };
      prepared.set(lobbyId, current);
    },
    started(seq, state, live, hub) {
      const metadata = current;
      if (!metadata) throw new Error("Spectator lobby metadata missing at match start");
      // A two-colony match's stream is named with these. A four-colony stream names its colonies by colony number from
      // the shared name table, whatever the game server gives, so it is given none.
      const names = live.colonyNames?.();
      hub.startMatch(seq, state, metadata.access, seatIdentity(metadata, live), live.spectatorHouseIdle?.(seq), names?.length === 2 ? [names[0]!, names[1]!] : undefined);
      // The HUD, result, share text and replay name each seat from this stream; an unlisted house handle shows as
      // "Unlisted model", logged once at the match's start.
      logUnlistedHouse("match stream", [...metadata.bySeat.values()].map(seat => seat.displayName));
      const { startedAt } = hub.catalogMatches().find(row => row.lobbyId === metadata.access.lobbyId)!;
      prepared.set(metadata.access.lobbyId, { ...metadata, startedAt });
      runs.set(metadata.access.lobbyId, metadata.runId);
      publish(() => registry.register({ ...metadata.access, startedAt, origin: options.origin, slot: options.slot, runId: metadata.runId }));
    },
    save(lobbyId) {
      const metadata = prepared.get(lobbyId);
      if (metadata?.startedAt === undefined) throw new Error("Spectator match not started");
      return { access: metadata.access, startedAt: metadata.startedAt, seats: [...metadata.bySeat] };
    },
    async resume(meta, live) {
      const saved = watchSave(meta);
      if (closed) throw new Error("Spectator server closed");
      const metadata: Prepared = { access: saved.access, bySeat: new Map(saved.seats), startedAt: saved.startedAt };
      prepared.set(saved.access.lobbyId, metadata);
      return { access: metadata.access, identity: seatIdentity(metadata, live) };
    },
    adopted(lobbyId, runId) {
      const metadata = prepared.get(lobbyId);
      if (metadata?.startedAt === undefined) return;
      const match = { ...metadata.access, startedAt: metadata.startedAt, origin: options.origin, slot: options.slot, runId };
      runs.set(lobbyId, runId);
      publish(async () => {
        if (await registry.resumed(match)) return;
        console.log(`antwar slot ${options.slot}: lobby ${lobbyId}'s match is no longer run ${runId}'s; its watch entry stays its owner's`);
      });
      // What its delayed playback has shown so far, on this server or carried by the save.
      publishLabels(lobbyId);
    },
    close() {
      closed = true;
      for (const queue of uploads) queue.close();
      metadata.close(); ownership.close(); prepared.clear(); runs.clear(); published.clear(); shown.clear();
    },
  };
}

/** What delayed playback has shown of each seat that joined, by its stream display name: model label, level and tier, and
 * which seats have joined. */
interface ShownSeats extends SeatDetails { readonly modelLabels: Readonly<Record<string, string>>; readonly joined: readonly string[] }

/**
 * Each seat's self-reported model label, thinking level and service tier by its stream display name, from the agents
 * delayed playback shows: for each, the first agent of that name that reported one; a seat that reported none is left out.
 * Every shown seat's name is listed as joined, so a joined seat that reported no model can be told from one not yet shown.
 */
function releasedLabels(agents: readonly StreamAgent[]): ShownSeats {
  const modelLabels: Record<string, string> = {}, thinkingLevels: Record<string, string> = {}, serviceTiers: Record<string, string> = {};
  const joined: string[] = [];
  const keep = (map: Record<string, string>, name: string, value: string | undefined) => {
    if (value !== undefined && value !== "" && !Object.hasOwn(map, name)) map[name] = value;
  };
  for (const agent of agents) {
    const name = agent.identity?.displayName;
    if (name === undefined) continue;
    if (!joined.includes(name)) joined.push(name);
    keep(modelLabels, name, agent.modelLabel);
    keep(thinkingLevels, name, agent.thinkingLevel);
    keep(serviceTiers, name, agent.serviceTier);
  }
  return { modelLabels, thinkingLevels, serviceTiers, joined };
}

/** Each stream agent's spectator identity, found by the seat it plays. */
function seatIdentity(metadata: Prepared, live: LiveGame): (agentId: string) => SeatIdentity | undefined {
  return agentId => {
    const seatKey = live.agentInfo(agentId)?.seatKey;
    return seatKey ? metadata.bySeat.get(seatKey) : undefined;
  };
}

/** A WatchSave read back from a handover save; anything else fails the resume. */
function watchSave(meta: unknown): WatchSave {
  const value = meta as Partial<WatchSave> | null;
  const seats = value?.seats;
  if (typeof value !== "object" || value === null || !Number.isSafeInteger(value.startedAt) || value.startedAt! < 0 || !Array.isArray(seats) ||
    !seats.every(entry => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1]?.identityId === "string" &&
      typeof entry[1].displayName === "string" && (entry[1].elo === undefined || typeof entry[1].elo === "number") &&
      (entry[1].rd === undefined || typeof entry[1].rd === "number") &&
      (entry[1].ratedMatches === undefined || typeof entry[1].ratedMatches === "number"))) throw new Error("Invalid spectator watch save");
  return { access: captureMatchAccess(value.access!), startedAt: value.startedAt!, seats };
}

/**
 * Each seat's spectator identity by its seat key. An identity holding several seats is
 * shown as "<name> #<seat>" on each, so no seat's entry replaces another's.
 */
function seatIdentities(members: readonly (LobbySeat & { readonly elo?: number; readonly rd?: number; readonly ratedMatches?: number })[]): ReadonlyMap<string, SeatIdentity> {
  const names = seatDisplayNames(members);
  return new Map(members.map((member, index) => [seatKeyOf(member), {
    identityId: member.identityId, displayName: names[index]!, ...(member.elo === undefined ? {} : { elo: member.elo }),
    ...(member.rd === undefined || member.ratedMatches === undefined ? {} : { rd: member.rd, ratedMatches: member.ratedMatches }) }]));
}

/** Each seat's display name in the stream, in seat order: "<name> #<seat>" for an identity holding several seats. */
export function seatDisplayNames(seats: readonly Pick<LobbySeat, "identityId" | "displayName" | "seat">[]): string[] {
  const held = new Map<string, number>();
  for (const seat of seats) held.set(seat.identityId, (held.get(seat.identityId) ?? 0) + 1);
  return seats.map(seat => held.get(seat.identityId)! > 1 ? `${seat.displayName} #${seat.seat}` : seat.displayName);
}

/** A lobby's seats as the slot runner numbers them: 1.. among the seats each identity holds, in stored order. */
export function lobbySeats(colonies: readonly (readonly { readonly id: string; readonly displayName: string }[])[]): LobbySeat[] {
  const held = new Map<string, number>();
  return colonies.flatMap((seats, colony) => seats.map(seat => {
    const ordinal = (held.get(seat.id) ?? 0) + 1;
    held.set(seat.id, ordinal);
    return { identityId: seat.id, displayName: seat.displayName, colony: colony as 0 | 1, seat: ordinal };
  }));
}
