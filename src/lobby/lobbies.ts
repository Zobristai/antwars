/// <reference types="node" />
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Identities } from "../identity/identities.js";
import type { ColonyId } from "../sim/types.js";
import { isClassicColonyNames, lobbyColonyNames, quadrantColonyNames, type ColonyNamePair } from "../sim/colonyNames.js";
import { COLONY_NAMES, PUBLIC_CONFIG, TERRAIN_RULES, type MapDefinition } from "../sim/config.js";
import { isQuadrantRotation } from "../sim/mapBoard.js";
import { quadrantMatchMaps } from "../sim/mapShapes.js";
import { ffaRatingWrites } from "../rating/ffa.js";
import { parseFfaFinish, type FfaFinish } from "../sim/ffaFinish.js";
import { isValidId, matchTime, ratingWrites, type ModelLabels, type RankedMode, type ServiceTiers, type ThinkingLevels, type Winner } from "../rating/ratings.js";
import { noteSlotTaken } from "../slots/wake.js";
import type { Fields, Store, TransactionRead, Write } from "../store/firestore.js";
import { HOUSE_USERNAME } from "../identity/houseOwnership.js";
import { builderLeftWrite, CHALLENGE_SCAN_PAGE_SIZE, createChallengeSteps, HELD_COLONY, type ChallengeOutcome, type ChallengeState, type ChallengeStatus, type LaunchOutcome, type OpponentList, type OpponentListForUsername } from "./challenges.js";
import { joinQueueStep, lacksQuadrantMap, leaveQueueStep, queueEntryPath, queueStatusStep, queueTtl, queueWait, waitingEntries, type QueueMode, type QueueStatus } from "./queue.js";
import {
  endedLobbyWaitWrites, endedWrite, isFinal, isOwnLiveWait, isWaitToken, LEFT_LOBBY, leftLobbyWaitWrites, lobbyWait, lobbyWaitWrites, prunedLobbyWaitWrites, queueWaitWrite,
  replacedWaitWrites, repointWrites, seatKeyPath, sweepAllExpiredWaits, waitIndexes, waitPath, withPairedLobby, type WaitIndexes, type WaitState,
} from "./waits.js";
import { lobbyPageUrl } from "./site.js";

/**
 * Public and private lobbies with keyed seats, invite links, match slots and a
 * 12-hour expiry (15 minutes for a house challenge lobby), in the shared store.
 *
 * Lifecycle: open -> (last seat fills, or the creator starts early) -> holding a
 * slot of its kind, or waiting for one -> ended when its slot is released. An open
 * or waiting lobby is expired from 12 hours after creation (a house challenge lobby,
 * challengeId set, from 15 minutes); expiry is derived
 * from the clock, never written, and is checked by every transition, so an expired
 * lobby can never take a slot.
 *
 * A queue-made lobby is created already seated and started by
 * queuedMatchWrites in its caller's transaction: public, rated, with its ranked
 * mode, and absent from listings/public. It never expires, so a paired match
 * waiting for a public slot keeps its place until the slot frees.
 *
 * Documents, under the store's namespace (string fields only):
 *   lobbies/{uuid}      { kind, size, creatorId, createdAt, state, rated, slot,
 *                         seats (JSON [{id, displayName, colony}]), inviteVerifier,
 *                         startsAt, matchRunId, outcome, mode, colonyNames }
 *                       mode is the ranked mode of a queue-made lobby, "" (or absent,
 *                       in lobbies stored before modes) for a player-created one;
 *                       colonyNames is the pair its begun match plays under, JSON, or ""
 *                       for the rated names, written when the match begins or is adopted
 *                       (absent on a match an older server began, which kept the rated names);
 *                       resultFailure, written with rated "false" only when a Free-for-all
 *                       match's finish was malformed at release (result is omitted), is why;
 *                       ratingFailure, written with rated "false" only when a rated Free-for-all
 *                       match's rating step refused its result at release, is why
 *   slots/{kind}-{n}    { lobbyId }  present only while the slot is held
 *   queues/{kind}       { lobbies }  waiting lobby ids, earliest first
 *   listings/public     { lobbies }  public lobby ids, pruned of ended/expired ones
 *   instances/{slot}    { runId, mcpUrl, spectatorUrl, revision, heartbeatAt, heardAt }  the
 *                       slot's serving instance; revision is its Cloud Run revision ("" unknown),
 *                       heartbeatAt the last time it proved alive, heardAt the last
 *                       time a request arrived at it, as of its last heartbeat
 *   queueEntries/{id}, queueWaiting/{mode}  the ranked queue (src/lobby/queue.ts)
 *   challenge*                             house challenges (src/lobby/challenges.ts)
 *   waits/{token}                          waiting tokens (src/lobby/waits.ts)
 *   lobbySeats/{identityId} { lobbyId }  the lobby the identity last joined, written by every successful join and
 *                       never removed; request_challenge reads it, so a join and a challenge request for one identity
 *                       touch one document and cannot both commit. It may be stale and names only the latest join.
 *   withheld/{kind}-{n} { }  present while the slot is withheld from new matches;
 *                       any fields are ignored. Written and removed outside the app, by
 *                       deploy/cloud-run/deploy.sh over Firestore REST (PATCH to set,
 *                       DELETE to clear), never by this module.
 *
 * A house challenge lobby is a public 1v1 player lobby created by request_challenge with rated "false",
 * its builder already seated in colony 1 and colony 0 held for one House-table handle, plus the lobby fields
 * challengeId (its request), heldFor (the canonical handle) and challenge ("house"), plus heldAbsent ("true"), written
 * only when its match ended abandoned because the held colony never joined it. Only the antwars username's handle
 * of that name may take the held seat, the builder included when it is that handle (a mirror game); every other rule
 * is an ordinary player lobby's. A failed house launch ends it, still open, with outcome not_played.
 *
 * Withholding: settleSlots, the one allocator behind every lobby start,
 * queue pairing and release, never hands a withheld slot to a lobby. A match already
 * on it plays to the end and is released and rated as usual; the released slot is
 * deleted rather than handed on, and waiters take another free slot or keep waiting.
 * Because no transaction runs when a mark is removed, readLobby and locate settle the
 * slots of a waiting lobby's kind, so a waiter takes the restored slot when it is
 * next looked at, writing nothing when no slot pairs.
 *
 * Stale holds: a slot's server is started only by its wake, so a wake lost
 * even after retries would leave a lobby holding its slot with no server. With
 * staleHoldGraceMs set (the deployed server's STALE_HOLD_GRACE_MS), a holding lobby
 * whose match never began, once the grace has passed since its countdown's end and
 * since its slot instance's last heartbeat, is stale: settleSlots releases it, not
 * played and unrated, whenever a lobby needs a slot no free one gives, and readLobby
 * and locate release it when it is itself read. Its slot is handed on, waking its
 * server, or deleted, exactly as a released slot is.
 *
 * Match slots: taking a slot sets startsAt, the countdown's end. The
 * instance registered for the slot (the last to boot) begins the match, stamping
 * its runId as matchRunId, and releases it with its outcome. A starting instance
 * defers to a live owner of its own revision: while the registered
 * instance's heartbeat is fresh and the slot's lobby holds the match it began,
 * registering writes nothing; a deploy (another revision) or a stale heartbeat
 * still takes the slot, and so does a starter whose claim bounds how long the owner
 * may have heard no request, once it has heard none for that long. Begin and release
 * check the registration inside their transaction, so a superseded instance can
 * neither begin nor end a match; its successor releases a match another run began
 * as not_played,
 * unless it resumes that run's save and adopts the match first: adoption
 * makes the successor the match's owner, so its natural result is rated as usual.
 * Seats and the creator are stable identity ids; no key or key verifier is stored
 * here. An invite token is returned once; only its SHA-256 verifier is stored, and
 * "" means revoked.
 */

export type LobbyKind = "public" | "private";
/** Agents per colony; a match has two colonies, or four in a quadrants lobby. */
export type LobbySize = 1 | 2 | 3 | 4;
export type LobbyState = "open" | "waiting" | "holding" | "ended" | "expired";
/** A colony a seat may be joined to: player-created lobbies have two. */
export type Colony = 0 | 1;
/** A stored seat's colony: 2 and 3 only in a quadrants lobby. */
type SeatColony = 0 | 1 | 2 | 3;

export interface Seat {
  readonly id: string;
  readonly displayName: string;
}

export interface Lobby {
  readonly id: string;
  readonly kind: LobbyKind;
  readonly size: LobbySize;
  readonly state: LobbyState;
  /** null until start; then false for every player-created lobby: only queue-made matches are rated. */
  readonly rated: boolean | null;
  /** The slot held, such as "public-0", or null. */
  readonly slot: string | null;
  readonly creatorId: string;
  readonly createdAt: number;
  /** When an open or waiting player-created lobby expires; irrelevant once it holds a slot, and for a queue-made lobby. */
  readonly expiresAt: number;
  /**
   * The queue mode of a queue-made lobby, which never expires; null for a player-created lobby, except a four-colony test
   * lobby (create_lobby test: true, mode quadrants), which carries quadrants and expires like any player-created lobby.
   */
  readonly mode: QueueMode | null;
  /** Seated identities by colony, in seating order: two colonies, or four in a quadrants lobby. */
  readonly colonies: readonly (readonly Seat[])[];
  /** When its match starts: the countdown's end, set when the lobby takes a slot. */
  readonly startsAt: number | null;
  /** How its match ended, once its slot is released. */
  readonly outcome: MatchOutcome | null;
  /** Present only on a house challenge lobby: an unrated house challenge whose heldColony seat is held for heldFor. */
  readonly challenge?: LobbyChallenge;
  /**
   * Present only where its match plays under drawn names: the pair its begun match recorded, or, before it begins, the pair
   * an unrated lobby's match draws from its id. Absent on a rated lobby and on a match begun under the rated names.
   * A quadrants lobby's are its four stored names, by colony.
   */
  readonly colonyNames?: readonly string[];
  /**
   * Present, true, only on a test lobby: one its creator made with create_lobby or request_challenge test: true. Its match
   * is of type test (src/replays/recorded-match-type.ts) and is left out of every public list; its direct links still serve.
   */
  readonly test?: true;
  /**
   * Present only on a four-colony test lobby created with a named map (create_lobby map): the id of the quadrants
   * rotation map its match starts on, instead of the map its seed draws. Every other lobby's map is drawn.
   */
  readonly map?: string;
}

/** A house challenge lobby's label: always unrated, its held seat for one antwars/<handle>. */
export interface LobbyChallenge {
  readonly kind: "house";
  readonly heldFor: string;
  readonly heldColony: Colony;
}

/**
 * A natural result (a colony won, or a draw), the operator stop, or not played:
 * the match was replaced by a restarted instance or failed to start. Only a natural
 * result of a rated lobby is rated.
 */
export type MatchOutcome = "colony_0_won" | "colony_1_won" | "colony_2_won" | "colony_3_won" | "draw" | "stopped" | "not_played" | "abandoned";
const OUTCOMES: readonly MatchOutcome[] = ["colony_0_won", "colony_1_won", "colony_2_won", "colony_3_won", "draw", "stopped", "not_played", "abandoned"];

/** A quadrants match's result beside its outcome: why it ended, and the tick each eliminated colony was eliminated at. */
export interface MatchResult {
  readonly ffa?: import("../sim/ffaFinish.js").FfaFinish;
  readonly reason: string;
  readonly eliminations: readonly { readonly colony: number; readonly tick: number }[];
}

/** The instance serving a slot. */
export interface SlotInstance {
  readonly runId: string;
  readonly mcpUrl: string;
  readonly spectatorUrl: string;
}

/** How a starting instance defers to a live owner of its own revision. */
export interface InstanceClaim {
  /** This instance's revision (Cloud Run K_REVISION); never empty. */
  readonly revision: string;
  /** An owner's heartbeat at least this old is stale: the owner is taken to be gone. */
  readonly staleMs: number;
  /**
   * An owner that has heard no request for at least this long is unreachable and taken
   * to be gone: measured from its heardAt, else its heartbeatAt. Absent, only
   * the heartbeat counts.
   */
  readonly unheardMs?: number;
}

/** Registered, or deferred to the live owner named. */
export type Registration = { readonly registered: true } | { readonly registered: false; readonly ownerRunId: string };

/** Where a lobby's match is played: its slot and that slot's addresses, null until it holds one. */
export interface MatchLocation {
  readonly slot: string | null;
  readonly mcpUrl: string | null;
  readonly spectatorUrl: string | null;
}

/** The lobby holding a slot, as its instance needs it. */
export interface SlotHolder {
  readonly lobbyId: string;
  /** The queue's mode; null for an unrated player-created lobby. */
  readonly mode: QueueMode | null;
  readonly startsAt: number;
  /** The run that began its match; null during the countdown. */
  readonly matchRunId: string | null;
  readonly colonies: readonly (readonly Seat[])[];
  /** The map its match starts on (Lobby.map); absent where the seed draws it. */
  readonly map?: string;
}

export type LobbyRefusal =
  | "unknown_key" | "invalid_kind" | "invalid_size" | "no_such_lobby" | "invalid_invite"
  | "already_seated" | "full" | "started" | "expired" | "not_creator" | "colony_empty"
  | "not_private" | "not_holding" | "superseded" | "invalid_mode" | "already_queued" | "colony_full"
  /** A house mode was joined by an identity other than a handle of the antwars username. */
  | "not_house"
  /** Adopting a saved match the lobby no longer holds this slot with. */
  | "stale_save"
  /** A house challenge's held seat, taken by an identity other than its handle. */
  | "seat_held"
  /** A leave by an identity with no seat in the lobby, or of a lobby that does not exist. */
  | "not_seated"
  /** A queue or lobby join by an identity whose latest challenge's lobby is live (another lobby, for a lobby join). */
  | "live_challenge"
  /** A quadrants queue join, or a four-colony test lobby's creation, while the quadrants map rotation holds no quadrant map. */
  | "no_quadrant_map"
  /** A four-colony lobby created without test: true or of a size other than one agent per colony. */
  | "test_only"
  /** A lobby created with a named map that is not a four-colony test lobby: every other lobby's map is drawn. */
  | "map_test_only"
  /** A four-colony test lobby created with a map the quadrants map rotation does not hold. */
  | "invalid_map";
/** also: a further refusal that applies too, reported with reason (a live-challenge quadrants join while no quadrant map is available). */
export type LobbyOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: LobbyRefusal; readonly also?: "no_quadrant_map" };

export interface CreatedLobby {
  readonly lobby: Lobby;
  /** Private lobbies only: the invite token, returned only here. */
  readonly inviteToken?: string;
}

export interface Lobbies {
  /** The countdown from taking a slot to the match's start (COUNTDOWN_MS unless configured). */
  readonly countdownMs: number;
  /**
   * test: a test lobby (Lobby.test); a queue never makes one. mode quadrants, only with test and size 1: a four-colony test
   * lobby of four one-seat colonies, played as a Free-for-all match, always unrated. map, only on a four-colony test
   * lobby: the id of a quadrants rotation map its match starts on (Lobby.map); without it the seed draws the map.
   */
  createLobby(key: string, kind: LobbyKind, size: LobbySize, options?: { readonly test?: boolean; readonly mode?: "quadrants"; readonly map?: string }): Promise<LobbyOutcome<CreatedLobby>>;
  /**
   * inviteToken is required for a private lobby and ignored for a public one. With
   * colony, the joiner takes a seat in that colony or is refused colony_full and stays
   * unseated; without it, the colony with fewer seats, colony 0 on a tie.
   * With waitToken, a successful join also records it as a lobby wait (src/lobby/waits.ts) in the same transaction.
   */
  join(lobbyId: string, key: string, inviteToken?: string, colony?: Colony, waitToken?: string): Promise<LobbyOutcome<Lobby>>;
  /** Creator only; a revoked token is never current again. */
  revokeInvite(lobbyId: string, creatorKey: string): Promise<LobbyOutcome<null>>;
  /** Creator only; replaces any current token. */
  issueInvite(lobbyId: string, creatorKey: string): Promise<LobbyOutcome<{ readonly inviteToken: string }>>;
  /** Whether token is a private lobby's current invite token. */
  isInviteCurrent(lobbyId: string, token: string): Promise<boolean>;
  /** Creator only, once each colony has a seated identity. */
  startEarly(lobbyId: string, creatorKey: string): Promise<LobbyOutcome<Lobby>>;
  /**
   * Removes the key's identity's seat from an open lobby, before its match starts; nothing is rated or charged.
   * When the last seat leaves, the lobby ends unplayed (outcome not_played, no startsAt); a house challenge's request is
   * marked builderLeft in the same commit, so challenge_status reads expired, builder_left.
   * Refused not_seated, with nothing written, when the lobby is missing or holds no seat of this identity (the two
   * read alike); expired when it expired; started once it no longer accepts joins (any state but open).
   */
  leave(lobbyId: string, key: string): Promise<LobbyOutcome<Lobby>>;
  /**
   * Ends a lobby's hold on its slot when its match ends and hands the slot to the
   * earliest-waiting live lobby of that kind, whose id is returned (null if none).
   * Refused with no change unless the lobby currently holds its slot, so a repeated
   * release never evicts a successor.
   */
  releaseSlot(lobbyId: string): Promise<LobbyOutcome<{ readonly next: string | null }>>;
  /**
   * releaseSlot by the slot's instance, recording the match's outcome. Refused as superseded unless runId is the
   * slot's registered instance; a natural or stopped outcome also needs runId to have begun the match.
   * A natural result of a rated lobby is rated in the same transaction, in the lobby's mode ("1v1" when it has none),
   * teams by colony with each identity once; nothing else is rated.
   * An abandoned house challenge whose absentColonies (the colonies whose seat never joined) include its held colony
   * records heldAbsent; no other lobby records absentColonies.
   * A quadrants lobby also stores result when given; no other lobby stores it. Only the checked Free-for-all finish
   * fields (version, order, territoryWinnerFirst, rateable) are stored; any other field of result.ffa is dropped.
   * A malformed Free-for-all finish releases the slot all the same, omitting result and leaving the lobby unrated
   * with resultFailure recorded (skipping rating).
   * A rated Free-for-all result its rating step refuses (anything but a failed store read, which rejects the call so
   * it is retried) releases the slot all the same, leaving the lobby unrated with ratingFailure recorded; a result
   * already rated identically is not refused.
   */
  endMatch(lobbyId: string, runId: string, outcome: MatchOutcome, thinkingLevels?: ThinkingLevels, serviceTiers?: ServiceTiers,
    modelLabels?: ModelLabels, absentColonies?: readonly ColonyId[], result?: MatchResult): Promise<LobbyOutcome<{ readonly next: string | null }>>;
  /**
   * Registers runId as the slot's instance, replacing any earlier one: the last to
   * boot wins. With claim, nothing is written and the owner is returned while the
   * registered instance is of claim's revision, its heartbeat is younger than
   * claim.staleMs, and the slot's lobby holds the match that instance began,
   * and, with claim.unheardMs, it heard a request less than that long ago.
   */
  registerInstance(slot: string, instance: SlotInstance, claim?: InstanceClaim): Promise<Registration>;
  /**
   * Refreshes runId's heartbeat, and with heardAt when a request last arrived at it;
   * false, with nothing written, unless runId is the slot's registered instance.
   */
  heartbeat(slot: string, runId: string, heardAt?: number): Promise<boolean>;
  /** The slot's registered instance, or null. */
  resolveSlot(slot: string): Promise<SlotInstance | null>;
  /** The lobby's slot and the owning instance's addresses; nothing else about the lobby. A waiting lobby is settled first. */
  locate(lobbyId: string): Promise<LobbyOutcome<MatchLocation>>;
  /** The lobby holding the slot, or null. */
  slotHolder(slot: string): Promise<SlotHolder | null>;
  /**
   * Begins the holder's match as runId, refreshing its heartbeat; refused as superseded unless runId is registered, or started if already begun.
   * colonyNames: the names the match plays under, recorded on the lobby; omitted, nothing is recorded.
   */
  beginMatch(lobbyId: string, slot: string, runId: string, colonyNames?: ColonyNamePair): Promise<LobbyOutcome<null>>;
  /**
   * A successor takes over the begun match fromRunId advanced last, once it has restored
   * that run's save: sets the lobby's matchRunId to runId and refreshes its
   * heartbeat, so its natural result releases and rates as runId's own. Refused as
   * superseded unless runId is the slot's registered instance, and stale_save unless the
   * lobby holds the slot with fromRunId's match; repeated by runId after it committed, it
   * succeeds again, so a lost reply is retried safely. colonyNames: the names the restored match plays under, recorded
   * on the lobby as at a begin; omitted, the lobby's record is left as it was.
   */
  adoptMatch(lobbyId: string, slot: string, runId: string, fromRunId: string, colonyNames?: ColonyNamePair): Promise<LobbyOutcome<null>>;
  /** The lobby; a waiting one is settled first, taking a free unwithheld slot if one exists. */
  readLobby(lobbyId: string, signal?: AbortSignal): Promise<LobbyOutcome<Lobby>>;
  /** Public lobbies that are open, waiting or holding a slot, oldest first; a test lobby (Lobby.test) is left out. */
  listPublic(): Promise<readonly Lobby[]>;
  /**
   * A queue pairing's match, inside the caller's transaction on this store: creates
   * a public lobby of that mode with the seats as given (size is the colony
   * length; the creator is the first colony-0 seat) and starts it through
   * settleSlots, holding a free public slot or waiting for one. It is not listed in
   * listings/public. A quadrants match has four named one-seat colonies and is rated only with ffaLiveEnabled; other queue matches are rated.
   */
  queuedMatchWrites(
    read: TransactionRead,
    match: { readonly mode: QueueMode; readonly colonies: readonly (readonly Seat[])[] },
    at: number,
  ): Promise<{ readonly writes: readonly Write[]; readonly lobby: Lobby }>;
  /**
   * Joins the ranked queue in a mode: waits, or pairs at once with a waiting entry. With waitToken, a successful
   * join also records it as a queue wait for this join (src/lobby/waits.ts) in the same transaction.
   */
  joinQueue(key: string, mode: string, waitToken?: string): Promise<LobbyOutcome<QueueStatus>>;
  queueStatus(key: string): Promise<LobbyOutcome<QueueStatus>>;
  /** Removes the identity's waiting entry; any other status is returned unchanged. */
  leaveQueue(key: string): Promise<LobbyOutcome<QueueStatus>>;
  /**
   * Every live waiting queue entry across all modes, oldest first, by the identity's current public display name.
   * Read-only; an entry whose identity no longer resolves is left out.
   */
  listWaiting(): Promise<readonly WaitingAgent[]>;
  /**
   * Every public lobby with a seated agent whose match has not begun, oldest first: a player-created lobby
   * that is open, waiting for a slot or holding one in its countdown, and a queue pairing's match waiting for or holding
   * a slot. Read from listings/public, queues/public and the public slots only, so a private lobby is never read.
   * Read-only, from one consistent snapshot of those indexes: unlike readLobby, a waiting lobby is not settled. Seats
   * are named by their identities' current display names.
   */
  listUnstarted(): Promise<readonly UnstartedLobby[]>;
  /** House challenges (src/lobby/challenges.ts). */
  /** With waitToken, an admitted request also records it as a lobby wait on the challenge's lobby, in the same transaction. */
  /** test: a test challenge, whose lobby is a test lobby (Lobby.test). */
  requestChallenge(key: string, opponent: string, waitToken?: string, options?: { readonly test?: boolean }): Promise<ChallengeOutcome<{ readonly requestId: string; readonly lobbyId: string; readonly seat: number }>>;
  /**
   * Removes every expired wait record of every kind (src/lobby/waits.ts, sweepAllExpiredWaits); the server runs it on a
   * timer (startWaitSweep), never on a join. Safe beside other instances sweeping at once. Returns how many it removed.
   */
  sweepWaits(): Promise<number>;
  listChallengeOpponents(): Promise<OpponentList>;
  listChallengeOpponentsFor(key: string): Promise<ChallengeOutcome<OpponentListForUsername>>;
  setChallengeAvailability(key: string, handle: string, available: boolean): Promise<ChallengeOutcome<{ readonly handle: string; readonly available: boolean }>>;
  reportChallengeLaunch(key: string, requestId: string, outcome: LaunchOutcome, reason?: string): Promise<ChallengeOutcome<{ readonly requestId: string; readonly launchReport: LaunchOutcome; readonly state: ChallengeState }>>;
  challengeStatus(key: string, requestId?: string): Promise<ChallengeOutcome<ChallengeStatus>>;
  /**
   * The current state of the wait a waiting token names, or null for no such token. A lobby wait is read as readLobby
   * reads it, so a waiting lobby is settled first; a queue wait reads the entry only, and once found paired is re-pointed
   * to a lobby wait on the paired lobby. Nothing else is read or returned.
   */
  waitStatus(token: string): Promise<WaitState | null>;
  /**
   * The token of identityId's own live wait (isOwnLiveWait): on "queue", the wait of its current queue entry, a queue
   * wait of that join or the lobby wait it was re-pointed to; on a lobby, the wait its seat key on that lobby names.
   * Undefined when it holds none. Read by exact path from identityId's own documents only, so another identity's token
   * is never found.
   */
  ownWaitToken(identityId: string, on: "queue" | { readonly lobbyId: string }): Promise<string | undefined>;
}

/** A live waiting queue entry by its identity's current display name, with its identity id for server-side reads only. */
export interface WaitingAgent { readonly identityId: string; readonly displayName: string; readonly mode: QueueMode; readonly joinedAt: number }

/** A seated identity of a lobby not yet begun, with how many of its colony's seats it holds. */
export interface UnstartedSeat extends Seat { readonly seats: number }

/** A public lobby not yet begun (listUnstarted): each colony's distinct seated identities by current name, in seating
 * order, each with how many seats it holds there; two colonies, or four in a quadrants lobby. */
export interface UnstartedLobby {
  /** The queue pairing's mode; null for a player-created lobby. */
  readonly mode: QueueMode | null;
  readonly size: LobbySize;
  readonly createdAt: number;
  /** Seats taken, of colonies × size. A queue pairing's identity holds every seat of its colony, so it is always full. */
  readonly seated: number;
  readonly colonies: readonly (readonly UnstartedSeat[])[];
  /** Present only on a house challenge lobby, which the Waiting card labels. */
  readonly challenge?: "house";
  /** Present only on a player-created lobby or house challenge, the colony names its unrated match draws from its id, and
   * on a quadrants lobby, its four colonies' names. */
  readonly colonyNames?: readonly string[];
}

export interface LobbySettings {
  /** Rate public Free-for-all queue matches at pairing and apply ratings on release. Default off. */
  readonly ffaLiveEnabled?: boolean;
  /** Match slots per kind; the launch cap is one of each. */
  readonly publicSlots?: number;
  readonly privateSlots?: number;
  /** Countdown from taking a slot to the match's start. */
  readonly countdownMs?: number;
  /**
   * How long past its countdown's end, or past its slot instance's last heartbeat if later, a holding
   * lobby whose match never began keeps its slot; unset, holds are never released as stale.
   * The deployed server passes STALE_HOLD_GRACE_MS (src/main.ts).
   */
  readonly staleHoldGraceMs?: number;
  readonly now?: () => number;
  /** The queue's uniform random pick, in [0, 1); Math.random unless a test injects one. */
  readonly random?: () => number;
  /** Recent lobbies per page of the challenge seated-elsewhere scan (CHALLENGE_SCAN_PAGE_SIZE unless a test pages it). */
  readonly challengeScanPageSize?: number;
  /** The quadrants map rotation (quadrantMatchMaps() unless a test supplies one); quadrants is joinable only while it is a quadrant rotation. */
  readonly quadrantMaps?: readonly MapDefinition[];
}

/** A player-created lobby's lifetime, open or waiting: 12 hours, renewed by nothing. */
export const LOBBY_TTL_MS = 12 * 60 * 60 * 1000;
/** A house challenge lobby (challengeId set) keeps 15 minutes, so an unjoined house seat never holds daily places for long. */
export const CHALLENGE_LOBBY_TTL_MS = 15 * 60 * 1000;
/** The visible countdown before a lobby's match starts. */
export const COUNTDOWN_MS = 10_000;
/**
 * The deployed stale-hold grace: above a fully retried lost wake (three 60 s attempts
 * and their 6 s of backoff, src/slots/wake.ts), a cold start, and a late server's fresh countdown.
 */
export const STALE_HOLD_GRACE_MS = 5 * 60_000;
export const SLOT = /^(public|private)-(\d+)$/;
const LOBBY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LISTING = "listings/public";

interface StoredSeat { readonly id: string; readonly displayName: string; readonly colony: SeatColony }

const refuse = (reason: LobbyRefusal) => ({ ok: false, reason }) as const;
const ok = <T>(value: T) => ({ ok: true, value }) as const;
const verifierOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
/** The lobby document, whose matchRunId names the run that owns its begun match; the handover save store reads it too. */
export const lobbyPath = (id: string) => `lobbies/${id}`;
const seatPointerPath = (identityId: string) => `lobbySeats/${identityId}`;
const ids = (list: string | undefined) => (list ?? "").split(" ").filter(Boolean);
const KINDS: readonly LobbyKind[] = ["public", "private"];
const SIZES: readonly LobbySize[] = [1, 2, 3, 4];
/** The states a lobby document stores; expired is derived on read. */
const STORED_STATES: readonly LobbyState[] = ["open", "waiting", "holding", "ended"];

/**
 * A lobby's stored seats, or null when they do not parse as [{id, displayName, colony: 0 | 1}] with valid ids (as lobbySeats,
 * ratings.ts); colony 2 or 3 too where the lobby has four colonies.
 */
function storedSeats(stored: string, colonies: 2 | 4): StoredSeat[] | null {
  let seats: unknown;
  try { seats = JSON.parse(stored); } catch { return null; }
  const isSeat = (seat: unknown): seat is StoredSeat => typeof seat === "object" && seat !== null
    && isValidId((seat as { id?: unknown }).id) && typeof (seat as { displayName?: unknown }).displayName === "string"
    && [0, 1, 2, 3].slice(0, colonies).includes((seat as { colony?: unknown }).colony as number);
  return Array.isArray(seats) && seats.every(isSeat) ? seats : null;
}

/**
 * The checked kind, size, state and seats of the lobby document lobbies/{id}: operators and deploy scripts
 * write these documents directly, so a malformed one throws an error naming its path and field, never a cast value.
 */
function lobbyDocument(id: string, fields: Fields): { kind: LobbyKind; size: LobbySize; state: LobbyState; seats: StoredSeat[] } {
  const malformed = (field: string) => new Error(`malformed lobby document ${lobbyPath(id)}: ${field} ${JSON.stringify(fields[field] ?? null)}`);
  const seats = storedSeats(fields.seats ?? "[]", colonyCount(fields));
  if (seats === null) throw malformed("seats");
  const kind = KINDS.find((known) => known === fields.kind);
  if (kind === undefined) throw malformed("kind");
  const state = STORED_STATES.find((known) => known === fields.state);
  if (state === undefined) throw malformed("state");
  const size = SIZES.find((known) => known === Number(fields.size));
  if (size === undefined) throw malformed("size");
  return { kind, size, state, seats };
}

const QUADRANTS = "quadrants" satisfies QueueMode;
/** A lobby's colonies: four in a quadrants lobby, two in every other. */
const colonyCount = (fields: Fields): 2 | 4 => fields.mode === QUADRANTS ? 4 : 2;

const seatsOf = (id: string, fields: Fields): StoredSeat[] => lobbyDocument(id, fields).seats;
const capacity = (id: string, fields: Fields) => colonyCount(fields) * lobbyDocument(id, fields).size;

/** A lobby's lifetime from creation: CHALLENGE_LOBBY_TTL_MS for a house challenge lobby, LOBBY_TTL_MS otherwise. */
const lobbyTtl = (fields: Fields) => fields.challengeId ? CHALLENGE_LOBBY_TTL_MS : LOBBY_TTL_MS;
/** A lobby's own limit, the expiresAt toLobby reports: a lobby wait's record expires a grace after it. */
const lobbyLimit = (fields: Fields) => Number(fields.createdAt) + lobbyTtl(fields);

/**
 * The one expiry rule: a player-created lobby, open or waiting, at or after its lifetime from creation; a queue-made lobby
 * never expires. A test lobby is player-created, even a four-colony one carrying the quadrants mode.
 */
export function isExpired(fields: Fields, now: number): boolean {
  return (!fields.mode || fields.test === "true") && (fields.state === "open" || fields.state === "waiting") && now >= Number(fields.createdAt) + lobbyTtl(fields);
}

/** Ended and expired are both irreversible. */
const isTerminal = (fields: Fields, now: number) => fields.state === "ended" || isExpired(fields, now);

/** Whether a lobby, read in the caller's transaction, is gone, ended or expired: a wait on it can only be final. */
const lobbyDone = (read: TransactionRead, now: number) => async (lobbyId: string): Promise<boolean> => {
  const fields = (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId));
  return !fields || isTerminal(fields, now);
};

function toLobby(id: string, fields: Fields, now: number): Lobby {
  const { kind, size, state, seats } = lobbyDocument(id, fields);
  const createdAt = Number(fields.createdAt);
  const colonies: Seat[][] = Array.from({ length: colonyCount(fields) }, () => []);
  for (const seat of seats) colonies[seat.colony]!.push({ id: seat.id, displayName: seat.displayName });
  return {
    id,
    kind,
    size,
    state: isExpired(fields, now) ? "expired" : state,
    rated: fields.rated === "" ? null : fields.rated === "true",
    slot: fields.slot || null,
    creatorId: fields.creatorId!,
    createdAt,
    expiresAt: createdAt + lobbyTtl(fields),
    colonies,
    startsAt: fields.startsAt ? Number(fields.startsAt) : null,
    outcome: OUTCOMES.includes(fields.outcome as MatchOutcome) ? fields.outcome as MatchOutcome : null,
    mode: fields.mode ? fields.mode as QueueMode : null,
    ...(fields.challengeId ? { challenge: { kind: "house", heldFor: `${HOUSE_USERNAME}/${fields.heldFor}`, heldColony: HELD_COLONY } } : {}),
    ...matchNames(id, fields),
    ...(fields.test === "true" ? { test: true as const } : {}),
    ...(fields.mapId ? { map: fields.mapId } : {}),
  };
}

/** The match's names as its record holds them (Lobby.colonyNames): present only where they are drawn names. */
function matchNames(id: string, fields: Fields): { colonyNames?: readonly string[] } {
  if (fields.mode === QUADRANTS) return { colonyNames: storedQuadrantNames(fields.colonyNames) };
  let names: ColonyNamePair;
  if (fields.mode) names = COLONY_NAMES;
  else if (fields.colonyNames !== undefined) names = recordedNames(fields.colonyNames);
  // Begun by an older server, which named every match with the rated names.
  else if (fields.matchRunId) names = COLONY_NAMES;
  else names = lobbyColonyNames(id, false);
  return isClassicColonyNames(names) ? {} : { colonyNames: names };
}

/** A recorded pair: "" (or anything not two names) is the rated names. */
function recordedNames(value: string): ColonyNamePair {
  try {
    const parsed: unknown = value === "" ? null : JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((name) => typeof name === "string" && name.length > 0)) return [parsed[0], parsed[1]];
  } catch { /* the rated names */ }
  return COLONY_NAMES;
}

/** A quadrants lobby's names as its document stores them, by colony: four names, or (anything else) the table's four. */
function storedQuadrantNames(value: string | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    if (Array.isArray(parsed) && parsed.length === 4 && parsed.every((name) => typeof name === "string" && name.length > 0)) return parsed;
  } catch { /* the table's names */ }
  return quadrantColonyNames();
}

/** The lobby fields recording a match's names (Lobby.colonyNames); none when the caller gave none. */
function namesField(names: ColonyNamePair | undefined): Fields {
  return names === undefined ? {} : { colonyNames: isClassicColonyNames(names) ? "" : JSON.stringify([names[0], names[1]]) };
}

const instancePath = (slot: string) => `instances/${slot}`;
/** The withholding mark of the slot at slots/{slot}. */
const withheldPathOf = (slotPath: string) => `withheld/${slotPath.slice("slots/".length)}`;

function toInstance(fields: Fields | null): SlotInstance | null {
  return fields && fields.runId ? { runId: fields.runId, mcpUrl: fields.mcpUrl ?? "", spectatorUrl: fields.spectatorUrl ?? "" } : null;
}

/** Winner "a" is colony 0; stopped, abandoned and not played have no result to rate. */
function ratedWinner(outcome: MatchOutcome): Winner | null {
  return outcome === "colony_0_won" ? "a" : outcome === "colony_1_won" ? "b" : outcome === "draw" ? "draw" : null;
}

function slotCount(value: number | undefined, name: string): number {
  const count = value ?? 1;
  if (!Number.isInteger(count) || count < 1) throw new Error(`${name} must be a positive integer`);
  return count;
}

export function createLobbies(store: Store, identities: Identities, settings: LobbySettings = {}): Lobbies {
  const slots: Record<LobbyKind, number> = {
    public: slotCount(settings.publicSlots, "publicSlots"),
    private: slotCount(settings.privateSlots, "privateSlots"),
  };
  const now = settings.now ?? Date.now;
  const random = settings.random ?? Math.random;
  // The engine's own four-colony rule: a non-empty rotation of quadrant maps only.
  const quadrantMaps = settings.quadrantMaps ?? quadrantMatchMaps();
  const quadrantMapReady = isQuadrantRotation({ ...PUBLIC_CONFIG, terrain: { ...TERRAIN_RULES, maps: quadrantMaps } });
  const countdownMs = settings.countdownMs ?? COUNTDOWN_MS;
  const staleHoldGraceMs = settings.staleHoldGraceMs;

  /** Whether a holding lobby's unbegun match is past its countdown and the grace, ignoring its instance. */
  const holdLapsed = (fields: Fields, at: number) => staleHoldGraceMs !== undefined && fields.state === "holding"
    && !fields.matchRunId && at >= Number(fields.startsAt || 0) + staleHoldGraceMs;

  /**
   * The occupied slots among slotPaths whose holder is stale: its match never began, and the
   * grace has passed since its countdown's end and since its slot instance's last heartbeat. A
   * registration stamps that heartbeat, so a server that registered late keeps the hold for the grace.
   */
  async function staleHolds(read: TransactionRead, slotPaths: readonly string[], docs: ReadonlyMap<string, Fields | null>, at: number) {
    const held = slotPaths.flatMap((path) => {
      const lobbyId = docs.get(path)?.lobbyId;
      return lobbyId ? [{ path, slot: path.slice("slots/".length), lobbyId }] : [];
    });
    if (held.length === 0) return [];
    const found = await read(held.flatMap(({ slot, lobbyId }) => [lobbyPath(lobbyId), instancePath(slot)]));
    return held.filter(({ slot, lobbyId }) => {
      const lobby = found.get(lobbyPath(lobbyId));
      const heartbeatAt = Number(found.get(instancePath(slot))?.heartbeatAt || 0);
      return !!lobby && lobby.slot === slot && holdLapsed(lobby, at) && at >= heartbeatAt + staleHoldGraceMs!;
    });
  }

  async function identityOf(key: string) {
    const resolved = await identities.resolveKey(key);
    return resolved.ok ? resolved.value : undefined;
  }

  /**
   * Hands free slots of a kind to waiting lobbies in queue order, inside the
   * caller's transaction. starting is a lobby that has just started (it queues
   * last, with its other field updates merged into its write); freed is a slot
   * being released by its holder. Waiters that have ended, expired or vanished are
   * skipped and pruned from the queue. A withheld slot is never handed
   * out; a withheld freed slot is deleted, so it is free once its mark is removed.
   * With staleHoldGraceMs, when a lobby needs a slot no free one gives, or with
   * reclaim, a stale holder's slot is freed too: the holder ends not
   * played, unrated, and its slot is handed on or deleted like a released one.
   */
  async function settleSlots(
    read: TransactionRead, kind: LobbyKind, at: number,
    starting?: { readonly id: string; readonly update: Record<string, string> },
    freed?: string,
    reclaim = false,
  ): Promise<{ writes: Write[]; startingSlot: string | null; handedTo: string[]; released: string[] }> {
    const slotPaths = Array.from({ length: slots[kind] }, (_, n) => `slots/${kind}-${n}`);
    const queuePath = `queues/${kind}`;
    // The marks are read in this transaction, so a mark written before it commits
    // conflicts with it rather than being missed.
    const docs = await read([...slotPaths, ...slotPaths.map(withheldPathOf), queuePath]);
    // A reclaimed slot is held now but handed on or deleted here: the freed one, and any stale hold's.
    const reclaimed = new Set(freed ? [freed] : []);
    const free = () => slotPaths.filter((path) => (reclaimed.has(path) || docs.get(path) === null) && docs.get(withheldPathOf(path)) === null);
    const queueDoc = docs.get(queuePath) ?? null;
    const queued = ids(queueDoc?.lobbies);
    const queuedDocs = queued.length > 0 ? await read(queued.map(lobbyPath)) : new Map<string, Fields | null>();
    const waiters = queued.filter((id) => {
      const fields = queuedDocs.get(lobbyPath(id));
      return fields?.state === "waiting" && !isExpired(fields, at);
    });
    const order = starting ? [...waiters, starting.id] : waiters;
    const stale = staleHoldGraceMs !== undefined && (reclaim || order.length > free().length)
      ? await staleHolds(read, slotPaths.filter((path) => !reclaimed.has(path)), docs, at)
      : [];
    for (const hold of stale) reclaimed.add(hold.path);
    const pairs = free().slice(0, order.length).map((path, i) => ({ path, lobbyId: order[i]! }));

    const writes: Write[] = [];
    let startingSlot: string | null = null;
    // Every way a lobby takes a slot starts its countdown here.
    const startsAt = String(at + countdownMs);
    for (const { path, lobbyId } of pairs) {
      const slot = path.slice("slots/".length);
      // Its server is woken once this transaction commits.
      noteSlotTaken(read, slot);
      writes.push(reclaimed.has(path)
        ? { op: "update", path, fields: { lobbyId } }
        : { op: "create", path, fields: { lobbyId } });
      if (lobbyId === starting?.id) {
        startingSlot = slot;
        writes.push({ op: "update", path: lobbyPath(lobbyId), fields: { ...starting.update, state: "holding", slot, startsAt } });
      } else {
        writes.push({ op: "update", path: lobbyPath(lobbyId), fields: { state: "holding", slot, startsAt } });
      }
    }
    for (const path of reclaimed) if (!pairs.some((pair) => pair.path === path)) writes.push({ op: "delete", path });
    // A stale holder's match was never played, so it ends unrated with nothing to rate.
    for (const { lobbyId } of stale) writes.push({ op: "update", path: lobbyPath(lobbyId), fields: { state: "ended", slot: "", outcome: "not_played" } });
    if (starting && startingSlot === null) {
      writes.push({ op: "update", path: lobbyPath(starting.id), fields: { ...starting.update, state: "waiting" } });
    }
    const remaining = order.slice(pairs.length).join(" ");
    if (queueDoc === null) {
      if (remaining) writes.push({ op: "create", path: queuePath, fields: { lobbies: remaining } });
    } else if (remaining !== queueDoc.lobbies) {
      writes.push({ op: "update", path: queuePath, fields: { lobbies: remaining } });
    }
    return {
      writes,
      startingSlot,
      handedTo: pairs.map((pair) => pair.lobbyId).filter((id) => id !== starting?.id),
      released: stale.map((hold) => hold.lobbyId),
    };
  }

  /**
   * A lobby's fields after settling its kind's slots when it is waiting: a
   * slot whose mark was removed outside the app, or a stale holder's, is
   * handed to waiters in queue order. A holding lobby past its countdown and the stale
   * grace is settled too, so a stale hold is released when its own lobby is read.
   * Commits only when a waiter takes a slot or a stale hold is released; otherwise
   * nothing is written, not even queue pruning, and the fields read are returned unchanged.
   */
  async function settledIfWaiting(lobbyId: string, fields: Fields, signal?: AbortSignal): Promise<Fields> {
    const unsettled = (lobby: Fields, at: number) => (lobby.state === "waiting" && !isExpired(lobby, at)) || holdLapsed(lobby, at);
    if (!unsettled(fields, now())) return fields;
    return store.transaction<Fields>(async (read) => {
      const at = now();
      const current = (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId));
      if (!current || !unsettled(current, at)) return { result: current ?? fields, writes: [] };
      const settled = await settleSlots(read, current.kind as LobbyKind, at, undefined, undefined, current.state === "holding");
      if (settled.handedTo.length === 0 && settled.released.length === 0) return { result: current, writes: [] };
      const own = settled.writes.find((write) => write.path === lobbyPath(lobbyId));
      return { result: own?.op === "update" ? { ...current, ...own.fields } : current, writes: settled.writes };
    }, signal);
  }

  /** Starts an open player-created lobby in the caller's transaction, always unrated. */
  async function start(read: TransactionRead, id: string, fields: Fields, seats: StoredSeat[], at: number) {
    const update = { seats: JSON.stringify(seats), rated: "false" };
    const settled = await settleSlots(read, fields.kind as LobbyKind, at, { id, update });
    const next: Fields = {
      ...fields, ...update, state: settled.startingSlot ? "holding" : "waiting", slot: settled.startingSlot ?? "",
      ...(settled.startingSlot ? { startsAt: String(at + countdownMs) } : {}),
    };
    return { writes: settled.writes, lobby: toLobby(id, next, at) };
  }

  /**
   * Ends a lobby's hold on its slot and hands the slot on, inside the caller's
   * transaction. With an ending, only the slot's registered instance may release,
   * a natural or stopped ending only for the match its own run began, and a rated
   * lobby's natural result is rated in the same commit.
   */
  async function release(read: TransactionRead, lobbyId: string, ending?: {
    readonly runId: string; readonly outcome: MatchOutcome; readonly thinkingLevels?: ThinkingLevels; readonly serviceTiers?: ServiceTiers;
    readonly modelLabels?: ModelLabels; readonly absentColonies?: readonly ColonyId[]; readonly result?: MatchResult;
  }) {
    type Released = LobbyOutcome<{ readonly next: string | null }>;
    const at = now();
    const fields = (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId));
    if (!fields || fields.state !== "holding" || !fields.slot) return { result: refuse("not_holding") as Released, writes: [] };
    const slotPath = `slots/${fields.slot}`;
    const docs = await read([slotPath, instancePath(fields.slot)]);
    if (docs.get(slotPath)?.lobbyId !== lobbyId) return { result: refuse("not_holding") as Released, writes: [] };
    const writes: Write[] = [];
    let outcome = "";
    let heldAbsent = false;
    let result: Fields = {};
    let resultFailure: string | null = null;
    let ratingFailure: string | null = null;
    if (ending) {
      if (docs.get(instancePath(fields.slot))?.runId !== ending.runId) return { result: refuse("superseded") as Released, writes: [] };
      if (ending.outcome !== "not_played" && fields.matchRunId !== ending.runId) return { result: refuse("superseded") as Released, writes: [] };
      outcome = ending.outcome;
      heldAbsent = outcome === "abandoned" && !!fields.challengeId && (ending.absentColonies ?? []).includes(HELD_COLONY);
      let ffaFinish: FfaFinish | undefined;
      if (ending.result !== undefined && fields.mode === QUADRANTS) {
        // A malformed Free-for-all finish would fail on every poll retry and hold the slot for ever;
        // release the slot, omit result, leave the match unrated and record why. No store read runs here,
        // so temporary store failures during release still throw and retry.
        try {
          if (typeof ending.result !== "object" || ending.result === null || Array.isArray(ending.result)) throw new Error("invalid Free-for-all finish");
          if (ending.result.ffa !== undefined) ffaFinish = parseFfaFinish(ending.result.ffa);
          // Only the checked finish fields are stored: parseFfaFinish drops any other field of result.ffa.
          const stored = ffaFinish === undefined ? ending.result : { ...ending.result, ffa: ffaFinish };
          const encoded = JSON.stringify(stored);
          if (typeof encoded !== "string") throw new Error("invalid Free-for-all finish");
          result = { result: encoded };
        } catch (error) {
          ffaFinish = undefined;
          resultFailure = error instanceof Error ? error.message : String(error);
          console.error(`antwar lobby ${lobbyId}: Free-for-all finish malformed, releasing without storing result: ${resultFailure}`);
        }
      }
      const winner = ratedWinner(ending.outcome);
      if (fields.mode === QUADRANTS) {
        // Never route four participants through the two-colony Glicko or Model Index paths.
        // An old/missing finish cannot be rated; an explicit gate never backfills past results.
        if (settings.ffaLiveEnabled === true && fields.rated === "true" && ffaFinish !== undefined &&
            (ending.outcome === "draw" || /^colony_[0-3]_won$/.test(ending.outcome))) {
          const finish = ffaFinish, reason = ending.result!.reason;
          // A failed store read is temporary: it is rethrown and the whole release retried. Any other
          // failure of the rating step rejects this match on every retry, so the slot is released and
          // the match left unrated with the failure recorded, rather than held for ever.
          let storeFailed = false;
          const storeRead: TransactionRead = (paths) => read(paths).catch((error: unknown) => { storeFailed = true; throw error; });
          try {
            const seats = seatsOf(lobbyId, fields);
            const participants = [0, 1, 2, 3].map(colony => {
              const members = seats.filter(seat => seat.colony === colony);
              if (members.length !== 1) throw new Error("Free-for-all needs one identity per colony");
              return members[0]!.id;
            });
            writes.push(...(await ffaRatingWrites(storeRead, { matchId: lobbyId, participants, reason, finish })).writes);
          } catch (error) {
            if (storeFailed) throw error;
            ratingFailure = error instanceof Error ? error.message : String(error);
            console.error(`antwar lobby ${lobbyId}: Free-for-all rating refused, releasing the match unrated: ${ratingFailure}`);
          }
        }
      } else if (winner !== null && fields.rated === "true") {
        // In a ranked team mode one identity holds every seat of its colony, so each
        // colony is rated as its distinct identities, in the lobby's mode.
        const seats = seatsOf(lobbyId, fields);
        const teams = [0, 1].map((colony) => [...new Set(seats.filter((seat) => seat.colony === colony).map((seat) => seat.id))]) as [string[], string[]];
        const mode = (fields.mode || "1v1") as RankedMode;
        // The match time Glicko measures inactivity by.
        const matchAt = matchTime(fields);
        writes.push(...(await ratingWrites(read, { matchId: lobbyId, mode, teams, winner, ...(matchAt === null ? {} : { at: matchAt }),
          thinkingLevels: ending.thinkingLevels, serviceTiers: ending.serviceTiers, modelLabels: ending.modelLabels })).writes);
      }
    }
    const settled = await settleSlots(read, fields.kind as LobbyKind, at, undefined, slotPath);
    return {
      result: ok({ next: settled.handedTo[0] ?? null }) as Released,
      writes: [{ op: "update", path: lobbyPath(lobbyId), fields: { state: "ended", slot: "", outcome, ...(outcome === "abandoned" ? { rated: "false" } : {}),
        ...(resultFailure !== null ? { rated: "false", resultFailure } : {}),
        ...(ratingFailure !== null ? { rated: "false", ratingFailure } : {}), ...(heldAbsent ? { heldAbsent: "true" } : {}), ...result } }, ...settled.writes, ...writes] as Write[],
    };
  }

  async function queuedMatchWrites(
    read: TransactionRead,
    { mode: queue, colonies }: { readonly mode: QueueMode; readonly colonies: readonly (readonly Seat[])[] },
    at: number,
  ): Promise<{ readonly writes: readonly Write[]; readonly lobby: Lobby }> {
    // House admission changes who can pair, not the match the slot plays or its rating pool.
    const mode = queue === "house-quadrants" ? QUADRANTS : queue;
    const quadrants = mode === QUADRANTS;
    const rated = !quadrants || settings.ffaLiveEnabled === true;
    const size = colonies[0]?.length ?? 0;
    if (quadrants) {
      if (colonies.length !== 4 || colonies.some((colony) => colony.length !== 1)) throw new Error("a quadrants match needs four colonies of one seat each");
    } else if (colonies.length !== 2 || ![1, 2, 3, 4].includes(size) || colonies[1]!.length !== size) throw new Error("a queue-made match needs two colonies of 1-4 seats each");
    const id = randomUUID();
    const seats: StoredSeat[] = colonies.flatMap((colony, index) =>
      colony.map((seat) => ({ id: seat.id, displayName: seat.displayName, colony: index as SeatColony })));
    const fields: Fields = {
      kind: "public", size: String(size), creatorId: colonies[0]![0]!.id, createdAt: String(at), state: "open",
      rated: String(rated), slot: "", seats: JSON.stringify(seats), inviteVerifier: "", startsAt: "", matchRunId: "", outcome: "", mode,
      ...(quadrants ? { colonyNames: JSON.stringify(quadrantColonyNames()) } : {}),
    };
    // settleSlots writes the starting lobby once, as an update holding or waiting (and
    // notes a taken slot for its wake); the lobby is new, so that write becomes its
    // create, carrying every field.
    const path = lobbyPath(id);
    const settled = await settleSlots(read, "public", at, { id, update: fields });
    const own = settled.writes.find((write) => write.path === path);
    if (own?.op !== "update") throw new Error("queue-made lobby was not started");
    const writes = settled.writes.map((write): Write => write === own ? { op: "create", path, fields: own.fields } : write);
    return { writes, lobby: toLobby(id, own.fields, at) };
  }

  async function queueIdentity(key: string) {
    const identity = await identityOf(key);
    return identity ? { id: identity.id, displayName: identity.displayName } : undefined;
  }

  /** Reads a lobby and checks its creator inside a transaction. */
  async function creatorLobby(read: TransactionRead, lobbyId: string, creatorId: string) {
    const fields = (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId));
    if (!fields) return refuse("no_such_lobby");
    if (fields.creatorId !== creatorId) return refuse("not_creator");
    return ok(fields);
  }

  /**
   * Decides a queue wait whose plain reads gave a final state, from one consistent transaction: the token and its
   * entry are read together, so a stream that read the token before another re-pointed it never reports an entry
   * replaced after the pairing as ended. A token already re-pointed is returned as its lobby wait. A queue wait still
   * paired here is re-pointed to a lobby wait on its paired lobby, only while the token is that queue wait and only
   * with the lobbyId of the stored entry read here; repeating it writes nothing.
   */
  type QueueDecision = { readonly state: WaitState } | { readonly lobbyId: string; readonly paired: boolean } | null;
  async function decideQueueWait(token: string): Promise<QueueDecision> {
    return store.transaction<QueueDecision>(async (read) => {
      const wait = (await read([waitPath(token)])).get(waitPath(token));
      // Its identity left the lobby (Lobbies.leave).
      if (wait?.kind === "lobby" && wait.ended === "true") return { result: { state: LEFT_LOBBY }, writes: [] };
      // Re-pointed by its pairing but not yet read: this read reports paired, once.
      if (wait?.kind === "lobby" && wait.lobbyId && wait.paired === "unread") {
        return { result: { state: { state: "paired", lobbyId: wait.lobbyId, lobbyWait: true } }, writes: [{ op: "update", path: waitPath(token), fields: { paired: "true" } }] };
      }
      if (wait?.kind === "lobby" && wait.lobbyId) return { result: { lobbyId: wait.lobbyId, paired: wait.paired === "true" }, writes: [] };
      if (wait?.kind !== "queue" || !wait.identityId || !wait.joinedAt) return { result: null, writes: [] };
      const entry = (await read([queueEntryPath(wait.identityId)])).get(queueEntryPath(wait.identityId)) ?? null;
      const at = now();
      const state = queueWait(entry, wait.joinedAt, at);
      if (state.state !== "paired") return { result: { state }, writes: isFinal(state) ? endedWrite(token, wait, at) : [] };
      const lobby = (await read([lobbyPath(state.lobbyId)])).get(lobbyPath(state.lobbyId));
      const indexes = waitIndexes(read);
      const writes = await repointWrites(read, indexes, token, state.lobbyId, wait.identityId, lobby ? lobbyLimit(lobby) : at);
      return { result: { state }, writes: [...writes, ...(await indexes.writes())] };
    });
  }

  /**
   * The writes ending the wait of the identity's current queue entry, which this transaction's join replaces or leave
   * deletes: only while its record is still that join's queue wait. A matched entry's wait is re-pointed to its paired lobby
   * with paired "unread": a record still of kind queue never reported paired (decideQueueWait reports it only in the
   * transaction that re-points), so its next read reports paired once, then follows the lobby. Any other could only read ended: a replaced one is deleted, a left one is kept until a grace after
   * the leave (endedWrite) so a reconnect learns expired: ended, then swept.
   */
  async function replacedQueueWait(read: TransactionRead, indexes: WaitIndexes, identityId: string, at: number, how: "replaced" | "left" = "replaced"): Promise<Write[]> {
    const entry = (await read([queueEntryPath(identityId)])).get(queueEntryPath(identityId));
    const token = entry?.waitToken;
    if (!entry || !token || !isWaitToken(token)) return [];
    const wait = (await read([waitPath(token)])).get(waitPath(token));
    if (wait?.kind !== "queue" || wait.joinedAt !== entry.joinedAt) return [];
    if (entry.state === "matched" && entry.lobbyId) {
      const lobby = (await read([lobbyPath(entry.lobbyId)])).get(lobbyPath(entry.lobbyId));
      return repointWrites(read, indexes, token, entry.lobbyId, identityId, lobby ? lobbyLimit(lobby) : at, "unread");
    }
    // A left wait stays readable as ended for the grace, so a stream cut before the leave learns it on reconnect.
    return how === "left" ? endedWrite(token, wait, at) : [{ op: "delete", path: waitPath(token) }];
  }

  /**
   * join_lobby's wait: its record and seat key, listed in the identity's lobby index, with the identity's ended lobby
   * records removed and its live ones, on lobbies it still sits in, kept (src/lobby/waits.ts).
   */
  async function joinedLobbyWaitWrites(read: TransactionRead, token: string, lobbyId: string, identityId: string, limit: number, at: number): Promise<Write[]> {
    const indexes = waitIndexes(read);
    const pruned = await prunedLobbyWaitWrites(read, indexes, identityId, at, lobbyDone(read, at), seatKeyPath(lobbyId, identityId));
    const created = await lobbyWaitWrites(read, indexes, token, lobbyId, identityId, limit);
    return [...pruned, ...created, ...(await indexes.writes())];
  }

  /** A lobby wait's state, with the paired lobby's id when the token was re-pointed from a queue pairing. */
  async function lobbyWaitStatus(token: string, lobbyId: string, paired: boolean): Promise<WaitState> {
    const lobby = await readLobby(lobbyId);
    const read: WaitState = lobby.ok ? lobbyWait(lobby.value) : { state: "expired", reason: "ended" };
    // A final state is decided only after this lobby read, against the record as it stands then (endLobbyWait).
    const state = isFinal(read) ? await endLobbyWait(token, lobbyId, read) : read;
    return paired ? withPairedLobby(state, lobbyId) : state;
  }

  /**
   * Decides a lobby wait whose lobby was just read final, in one transaction begun after that read: when its holder has
   * left (the leave marks the record ended in the same transaction that changes the seats), the wait ended, whatever the
   * lobby reads now; otherwise the lobby's state, with the record and its seat key lowered to expire WAIT_GRACE_MS from
   * now, only while the record is still that lobby's wait. A failed transaction fails the read: no final state is
   * reported without it, and the stream's next connect decides again (src/accounts/waitStream.ts).
   */
  async function endLobbyWait(token: string, lobbyId: string, state: WaitState): Promise<WaitState> {
    return store.transaction<WaitState>(async (read) => {
      const wait = (await read([waitPath(token)])).get(waitPath(token));
      // A record gone or replaced since the stream read it was removed only once its wait ended (pruned at a join,
      // replaced, or swept after expiry): the wait ended, whatever the lobby reads now. A fresh connect finds no record and gets 404.
      if (wait?.kind !== "lobby" || wait.lobbyId !== lobbyId || wait.ended === "true") return { result: LEFT_LOBBY, writes: [] };
      return { result: state, writes: await endedLobbyWaitWrites(read, token, wait, now()) };
    });
  }

  /** The lobby; a waiting one is settled first (Lobbies.readLobby). */
  async function readLobby(lobbyId: string, signal?: AbortSignal): Promise<LobbyOutcome<Lobby>> {
    const fields = await store.get(lobbyPath(lobbyId), signal);
    return fields ? ok(toLobby(lobbyId, await settledIfWaiting(lobbyId, fields, signal), now())) : refuse("no_such_lobby");
  }

  /** Whether identityId is the antwars username's handle named handle, by stored owner, in the caller's transaction. */
  async function holdsHeldSeat(read: TransactionRead, identityId: string, handle: string): Promise<boolean> {
    const docs = await read([`identities/${identityId}`, `usernames/${HOUSE_USERNAME}`]);
    const identity = docs.get(`identities/${identityId}`);
    const houseId = docs.get(`usernames/${HOUSE_USERNAME}`)?.identityId;
    return !!identity && !!houseId && identity.kind === "handle" && identity.ownerId === houseId && identity.canonical === handle;
  }

  const challenges = createChallengeSteps(store, identities, {
    countdownMs,
    lobbyTtlMs: CHALLENGE_LOBBY_TTL_MS,
    now,
    scanPageSize: settings.challengeScanPageSize ?? CHALLENGE_SCAN_PAGE_SIZE,
    scanLookbackMs: LOBBY_TTL_MS,
    isExpired,
    slotPaths: (["public", "private"] as const).flatMap((kind) => Array.from({ length: slots[kind] }, (_, n) => `slots/${kind}-${n}`)),
    seatPointerPath,
    async challengeLobbyWrites(read, { id, requestId, handle, builder, at, test }) {
      const seats: StoredSeat[] = [{ id: builder.id, displayName: builder.displayName, colony: 1 }]; // the colony not held
      const fields: Fields = {
        kind: "public", size: "1", creatorId: builder.id, createdAt: String(at), state: "open",
        rated: "false", slot: "", seats: JSON.stringify(seats), inviteVerifier: "", startsAt: "", matchRunId: "", outcome: "", mode: "",
        challengeId: requestId, heldFor: handle, challenge: "house", ...(test ? { test: "true" } : {}),
      };
      const listing = (await read([LISTING])).get(LISTING) ?? null;
      const lobbies = [...ids(listing?.lobbies), id].join(" ");
      return [
        listing ? { op: "update", path: LISTING, fields: { lobbies } } : { op: "create", path: LISTING, fields: { lobbies } },
        { op: "create", path: lobbyPath(id), fields },
      ];
    },
    closeWrite: (lobbyId) => ({ op: "update", path: lobbyPath(lobbyId), fields: { state: "ended", outcome: "not_played" } }),
  });

  return {
    countdownMs,

    requestChallenge: (key, opponent, waitToken, options) => challenges.requestChallenge(key, opponent, waitToken, options),

    sweepWaits: () => sweepAllExpiredWaits(store, now()),
    listChallengeOpponents: challenges.listOpponents,
    listChallengeOpponentsFor: challenges.listOpponentsFor,
    setChallengeAvailability: challenges.setAvailability,
    reportChallengeLaunch: challenges.reportLaunch,
    challengeStatus: challenges.status,

    async createLobby(key, kind, size, options = {}) {
      if (kind !== "public" && kind !== "private") return refuse("invalid_kind");
      if (![1, 2, 3, 4].includes(size)) return refuse("invalid_size");
      // A four-colony lobby is only ever a test of one agent per colony; the queue alone makes other four-colony matches.
      const quadrants = options.mode === QUADRANTS;
      if (options.mode !== undefined && !quadrants) return refuse("invalid_mode");
      if (quadrants && (options.test !== true || size !== 1)) return refuse("test_only");
      if (quadrants && !quadrantMapReady) return refuse("no_quadrant_map");
      // Only a four-colony test lobby names its map; every other lobby's map is drawn as always.
      if (options.map !== undefined && !quadrants) return refuse("map_test_only");
      if (options.map !== undefined && !quadrantMaps.some(map => map.id === options.map)) return refuse("invalid_map");
      const creator = await identityOf(key);
      if (!creator) return refuse("unknown_key");
      const id = randomUUID();
      const createdAt = now();
      const inviteToken = kind === "private" ? newToken() : undefined;
      const fields: Fields = {
        kind, size: String(size), creatorId: creator.id, createdAt: String(createdAt), state: "open",
        rated: "", slot: "", seats: "[]", inviteVerifier: inviteToken ? verifierOf(inviteToken) : "",
        startsAt: "", matchRunId: "", outcome: "", mode: quadrants ? QUADRANTS : "", ...(options.test ? { test: "true" } : {}),
        ...(quadrants ? { colonyNames: JSON.stringify(quadrantColonyNames()) } : {}),
        ...(options.map !== undefined ? { mapId: options.map } : {}),
      };
      const created = { op: "create", path: lobbyPath(id), fields } as const;
      if (kind === "private") {
        await store.transaction(async () => ({ result: null, writes: [created] }));
        return ok({ lobby: toLobby(id, fields, createdAt), inviteToken });
      }
      // Liveness is read outside the transaction, so creating never locks other
      // lobbies; only ids already observed terminal are pruned, and terminal is final.
      const listed = ids((await store.get(LISTING))?.lobbies);
      const observed = await Promise.all(listed.map(async (listedId) => ({ listedId, fields: await store.get(lobbyPath(listedId)) })));
      const dead = new Set(observed.filter(({ fields }) => !fields || isTerminal(fields, createdAt)).map(({ listedId }) => listedId));
      await store.transaction(async (read) => {
        const listing = (await read([LISTING])).get(LISTING) ?? null;
        const lobbies = [...ids(listing?.lobbies).filter((listedId) => !dead.has(listedId)), id].join(" ");
        return {
          result: null,
          writes: [
            listing ? { op: "update", path: LISTING, fields: { lobbies } } : { op: "create", path: LISTING, fields: { lobbies } },
            created,
          ],
        };
      });
      return ok({ lobby: toLobby(id, fields, createdAt) });
    },

    async join(lobbyId, key, inviteToken, chosen, waitToken) {
      const joiner = await identityOf(key);
      if (!joiner) return refuse("unknown_key");
      return store.transaction<LobbyOutcome<Lobby>>(async (read) => {
        const at = now();
        const fields = (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId));
        if (!fields) return { result: refuse("no_such_lobby"), writes: [] };
        if (fields.kind === "private" && !(inviteToken && fields.inviteVerifier && verifierOf(inviteToken) === fields.inviteVerifier)) {
          return { result: refuse("invalid_invite"), writes: [] };
        }
        if (isExpired(fields, at)) return { result: refuse("expired"), writes: [] };
        // A live challenge keeps its builder out of every other lobby; its own lobby keeps the rules below.
        const challengeLobby = await challenges.liveChallenge(read, joiner.id, at);
        if (challengeLobby !== undefined && challengeLobby !== lobbyId) return { result: refuse("live_challenge"), writes: [] };
        const seats = seatsOf(lobbyId, fields);
        const seated = (colony: SeatColony) => seats.filter((seat) => seat.colony === colony).length;
        // A house challenge's held seat is its handle's alone; that handle may hold it beside its own
        // builder seat in a mirror game.
        const holder = fields.heldFor ? await holdsHeldSeat(read, joiner.id, fields.heldFor) : false;
        const mirror = holder && seated(HELD_COLONY) === 0;
        if (seats.some((seat) => seat.id === joiner.id) && !mirror) return { result: refuse("already_seated"), writes: [] };
        if (seats.length >= capacity(lobbyId, fields)) return { result: refuse("full"), writes: [] };
        if (fields.state !== "open") return { result: refuse("started"), writes: [] };
        if (chosen !== undefined && seated(chosen) >= Number(fields.size)) return { result: refuse("colony_full"), writes: [] };
        // Unchosen: the colony with fewest seats, the lowest on a tie (of two, or a four-colony test lobby's four); it has a
        // free seat whenever the lobby is not full.
        const colonies = Array.from({ length: colonyCount(fields) }, (_, index) => index as SeatColony);
        const colony: SeatColony = chosen ?? colonies.reduce((fewest, next) => seated(next) < seated(fewest) ? next : fewest);
        if (fields.heldFor && colony === HELD_COLONY && !holder) return { result: refuse("seat_held"), writes: [] };
        const next = [...seats, { id: joiner.id, displayName: joiner.displayName, colony }];
        const wait: Write[] = waitToken === undefined ? [] : await joinedLobbyWaitWrites(read, waitToken, lobbyId, joiner.id, lobbyLimit(fields), at);
        // Every successful join, with or without a waiting token, points the joiner's seat pointer at this lobby.
        const pointer = (await read([seatPointerPath(joiner.id)])).get(seatPointerPath(joiner.id));
        const seatPointer: Write = { op: pointer ? "update" : "create", path: seatPointerPath(joiner.id), fields: { lobbyId } };
        if (next.length === capacity(lobbyId, fields)) {
          const started = await start(read, lobbyId, fields, next, at);
          return { result: ok(started.lobby), writes: [...started.writes, ...wait, seatPointer] };
        }
        const update = { seats: JSON.stringify(next) };
        return { result: ok(toLobby(lobbyId, { ...fields, ...update }, at)), writes: [{ op: "update", path: lobbyPath(lobbyId), fields: update }, ...wait, seatPointer] };
      });
    },

    async revokeInvite(lobbyId, creatorKey) {
      const creator = await identityOf(creatorKey);
      if (!creator) return refuse("unknown_key");
      return store.transaction<LobbyOutcome<null>>(async (read) => {
        const found = await creatorLobby(read, lobbyId, creator.id);
        if (!found.ok) return { result: found, writes: [] };
        if (found.value.kind !== "private") return { result: refuse("not_private"), writes: [] };
        if (found.value.inviteVerifier === "") return { result: ok(null), writes: [] };
        return { result: ok(null), writes: [{ op: "update", path: lobbyPath(lobbyId), fields: { inviteVerifier: "" } }] };
      });
    },

    async issueInvite(lobbyId, creatorKey) {
      const creator = await identityOf(creatorKey);
      if (!creator) return refuse("unknown_key");
      return store.transaction<LobbyOutcome<{ readonly inviteToken: string }>>(async (read) => {
        const found = await creatorLobby(read, lobbyId, creator.id);
        if (!found.ok) return { result: found, writes: [] };
        if (found.value.kind !== "private") return { result: refuse("not_private"), writes: [] };
        const inviteToken = newToken();
        return { result: ok({ inviteToken }), writes: [{ op: "update", path: lobbyPath(lobbyId), fields: { inviteVerifier: verifierOf(inviteToken) } }] };
      });
    },

    async isInviteCurrent(lobbyId, token) {
      const fields = await store.get(lobbyPath(lobbyId));
      return !!fields && fields.kind === "private" && !!fields.inviteVerifier && verifierOf(token) === fields.inviteVerifier;
    },

    async startEarly(lobbyId, creatorKey) {
      const creator = await identityOf(creatorKey);
      if (!creator) return refuse("unknown_key");
      return store.transaction<LobbyOutcome<Lobby>>(async (read) => {
        const at = now();
        const found = await creatorLobby(read, lobbyId, creator.id);
        if (!found.ok) return { result: found, writes: [] };
        const fields = found.value;
        if (isExpired(fields, at)) return { result: refuse("expired"), writes: [] };
        if (fields.state !== "open") return { result: refuse("started"), writes: [] };
        const seats = seatsOf(lobbyId, fields);
        // Every colony: two, or a four-colony test lobby's four.
        if (Array.from({ length: colonyCount(fields) }, (_, colony) => colony).some((colony) => !seats.some((seat) => seat.colony === colony))) {
          return { result: refuse("colony_empty"), writes: [] };
        }
        const started = await start(read, lobbyId, fields, seats, at);
        return { result: ok(started.lobby), writes: started.writes };
      });
    },

    async leave(lobbyId, key) {
      const leaver = await identityOf(key);
      if (!leaver) return refuse("unknown_key");
      return store.transaction<LobbyOutcome<Lobby>>(async (read) => {
        const at = now();
        const fields = (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId));
        if (!fields) return { result: refuse("not_seated"), writes: [] };
        const seats = seatsOf(lobbyId, fields);
        if (!seats.some((seat) => seat.id === leaver.id)) return { result: refuse("not_seated"), writes: [] };
        if (isExpired(fields, at)) return { result: refuse("expired"), writes: [] };
        // Starting is where joins stop: any state but open.
        if (fields.state !== "open") return { result: refuse("started"), writes: [] };
        const remaining = seats.filter((seat) => seat.id !== leaver.id);
        // Exactly the leaver's lobby wait ends, found by its seat key; every other seat's wait is left as it is.
        const leftWait = await leftLobbyWaitWrites(read, lobbyId, leaver.id, at);
        if (remaining.length > 0) {
          const update = { seats: JSON.stringify(remaining) };
          return { result: ok(toLobby(lobbyId, { ...fields, ...update }, at)), writes: [{ op: "update", path: lobbyPath(lobbyId), fields: update }, ...leftWait] };
        }
        // The last seat out closes the lobby unplayed, as a failed house launch does, with no startsAt and so no
        // challenge place. A house challenge's request records that its builder left, for challenge_status.
        const update = { seats: "[]", state: "ended", outcome: "not_played" };
        const writes: Write[] = [{ op: "update", path: lobbyPath(lobbyId), fields: update }, ...leftWait];
        if (fields.challengeId && (await read([`challengeRequests/${fields.challengeId}`])).get(`challengeRequests/${fields.challengeId}`)) {
          writes.push(builderLeftWrite(fields.challengeId));
        }
        return { result: ok(toLobby(lobbyId, { ...fields, ...update }, at)), writes };
      });
    },

    async releaseSlot(lobbyId) {
      return store.transaction((read) => release(read, lobbyId));
    },

    async endMatch(lobbyId, runId, outcome, thinkingLevels, serviceTiers, modelLabels, absentColonies, result) {
      if (!OUTCOMES.includes(outcome)) throw new Error(`invalid match outcome ${outcome}`);
      return store.transaction((read) => release(read, lobbyId, { runId, outcome, thinkingLevels, serviceTiers, modelLabels, absentColonies, result }));
    },

    async registerInstance(slot, instance, claim) {
      if (!SLOT.test(slot)) throw new Error(`invalid slot ${slot}`);
      return store.transaction<Registration>(async (read) => {
        const at = now();
        const docs = await read([instancePath(slot), `slots/${slot}`]);
        const existing = docs.get(instancePath(slot));
        const heardAt = Number(existing?.heardAt || existing?.heartbeatAt);
        if (claim !== undefined && existing?.runId && existing.revision === claim.revision && at - Number(existing.heartbeatAt) < claim.staleMs
          && (claim.unheardMs === undefined || at - heardAt < claim.unheardMs)) {
          const lobbyId = docs.get(`slots/${slot}`)?.lobbyId;
          const lobby = lobbyId ? (await read([lobbyPath(lobbyId)])).get(lobbyPath(lobbyId)) : null;
          if (lobby && lobby.state === "holding" && lobby.slot === slot && lobby.matchRunId === existing.runId) {
            return { result: { registered: false, ownerRunId: existing.runId }, writes: [] };
          }
        }
        const fields = { runId: instance.runId, mcpUrl: instance.mcpUrl, spectatorUrl: instance.spectatorUrl, revision: claim?.revision ?? "", heartbeatAt: String(at), heardAt: String(at) };
        return { result: { registered: true }, writes: [{ op: existing ? "update" : "create", path: instancePath(slot), fields }] };
      });
    },

    async heartbeat(slot, runId, heardAt) {
      if (!SLOT.test(slot)) return false;
      return store.transaction<boolean>(async (read) => {
        if ((await read([instancePath(slot)])).get(instancePath(slot))?.runId !== runId) return { result: false, writes: [] };
        const fields = { heartbeatAt: String(now()), ...(heardAt === undefined ? {} : { heardAt: String(heardAt) }) };
        return { result: true, writes: [{ op: "update", path: instancePath(slot), fields }] };
      });
    },

    async resolveSlot(slot) {
      return SLOT.test(slot) ? toInstance(await store.get(instancePath(slot))) : null;
    },

    async locate(lobbyId) {
      // Any caller may ask: only a lobby id is ever read, never another path.
      if (!LOBBY_ID.test(lobbyId)) return refuse("no_such_lobby");
      const read = await store.get(lobbyPath(lobbyId));
      if (!read) return refuse("no_such_lobby");
      const fields = await settledIfWaiting(lobbyId, read);
      const slot = fields.state === "holding" && fields.slot ? fields.slot : null;
      const instance = slot === null ? null : toInstance(await store.get(instancePath(slot)));
      // The match page is the lobby's own page on the site, never the slot's address, from the
      // moment the lobby holds a slot; only mcpUrl waits for the slot's server to register.
      return ok({ slot, mcpUrl: instance?.mcpUrl ?? null, spectatorUrl: slot === null ? null : lobbyPageUrl(lobbyId) });
    },

    async slotHolder(slot) {
      if (!SLOT.test(slot)) return null;
      const lobbyId = (await store.get(`slots/${slot}`))?.lobbyId;
      const fields = lobbyId ? await store.get(lobbyPath(lobbyId)) : null;
      if (!lobbyId || !fields || fields.state !== "holding" || fields.slot !== slot) return null;
      const lobby = toLobby(lobbyId, fields, now());
      return { lobbyId, mode: lobby.mode, startsAt: lobby.startsAt ?? 0, matchRunId: fields.matchRunId || null, colonies: lobby.colonies,
        ...(lobby.map === undefined ? {} : { map: lobby.map }) };
    },

    async beginMatch(lobbyId, slot, runId, colonyNames) {
      return store.transaction<LobbyOutcome<null>>(async (read) => {
        const docs = await read([instancePath(slot), `slots/${slot}`, lobbyPath(lobbyId)]);
        if (docs.get(instancePath(slot))?.runId !== runId) return { result: refuse("superseded"), writes: [] };
        const fields = docs.get(lobbyPath(lobbyId));
        if (docs.get(`slots/${slot}`)?.lobbyId !== lobbyId || !fields || fields.state !== "holding" || fields.slot !== slot) {
          return { result: refuse("not_holding"), writes: [] };
        }
        if (fields.matchRunId) return { result: refuse("started"), writes: [] };
        const writes: Write[] = [
          { op: "update", path: lobbyPath(lobbyId), fields: { matchRunId: runId, ...(fields.mode === QUADRANTS ? {} : namesField(colonyNames)) } },
          // The begun match's owner is alive and reached now.
          { op: "update", path: instancePath(slot), fields: { heartbeatAt: String(now()), heardAt: String(now()) } },
        ];
        return { result: ok(null), writes };
      });
    },

    async adoptMatch(lobbyId, slot, runId, fromRunId, colonyNames) {
      return store.transaction<LobbyOutcome<null>>(async (read) => {
        const docs = await read([instancePath(slot), `slots/${slot}`, lobbyPath(lobbyId)]);
        if (docs.get(instancePath(slot))?.runId !== runId) return { result: refuse("superseded"), writes: [] };
        const fields = docs.get(lobbyPath(lobbyId));
        if (docs.get(`slots/${slot}`)?.lobbyId !== lobbyId || !fields || fields.state !== "holding" || fields.slot !== slot
          || !fields.matchRunId || (fields.matchRunId !== fromRunId && fields.matchRunId !== runId)) {
          return { result: refuse("stale_save"), writes: [] };
        }
        const at = String(now());
        const writes: Write[] = [
          { op: "update", path: lobbyPath(lobbyId), fields: { matchRunId: runId, ...(fields.mode === QUADRANTS ? {} : namesField(colonyNames)) } },
          // The adopted match's owner is alive and reached now, as at a begin.
          { op: "update", path: instancePath(slot), fields: { heartbeatAt: at, heardAt: at } },
        ];
        return { result: ok(null), writes };
      });
    },

    readLobby,

    queuedMatchWrites,

    async joinQueue(key, mode, waitToken) {
      const joiner = await queueIdentity(key);
      if (!joiner) return refuse("unknown_key");
      return store.transaction(async (read) => {
        const at = now();
        // Refused before any queue or wait write: a live challenge keeps its builder out of the queue. A quadrants join
        // while no quadrant map is available reports that too, so the builder is not told to join once its challenge ends.
        if (await challenges.liveChallenge(read, joiner.id, at) !== undefined) {
          return { result: lacksQuadrantMap(mode, quadrantMapReady) ? { ...refuse("live_challenge"), also: "no_quadrant_map" } : refuse("live_challenge"), writes: [] };
        }
        const indexes = waitIndexes(read);
        const step = await joinQueueStep(read, joiner, mode, at, random, queuedMatchWrites, indexes, waitToken, quadrantMapReady);
        if (!step.result.ok) return step;
        const replaced = await replacedQueueWait(read, indexes, joiner.id, at);
        const writes = [...step.writes, ...replaced];
        if (waitToken !== undefined) {
          // The identity's previous queue record goes, live or left (unless replacedQueueWait already wrote it), and so do
          // its ended lobby records, so a queue-only player's finished pairings are removed by its next join.
          const handled = new Set(replaced.flatMap((write) => write.path.startsWith("waits/") ? [write.path.slice("waits/".length)] : []));
          writes.push(...(await replacedWaitWrites(read, indexes, "queue", joiner.id, handled)), ...(await prunedLobbyWaitWrites(read, indexes, joiner.id, at, lobbyDone(read, at))));
          // A join matched at once already wrote its wait as a lobby wait on the paired lobby (joinQueueStep).
          if (step.result.value.state !== "matched") writes.push(queueWaitWrite(indexes, waitToken, joiner.id, at, at + queueTtl(mode)));
        }
        return { result: step.result, writes: [...writes, ...(await indexes.writes())] };
      });
    },

    async waitStatus(token) {
      if (!isWaitToken(token)) return null;
      const wait = await store.get(waitPath(token));
      if (wait?.kind === "queue" && wait.identityId && wait.joinedAt) {
        // Two plain reads suffice while waiting; a final state is decided from one consistent read.
        const state = queueWait(await store.get(queueEntryPath(wait.identityId)), wait.joinedAt, now());
        if (state.state === "waiting") return state;
        const decided = await decideQueueWait(token);
        if (decided === null || "state" in decided) return decided?.state ?? null;
        return lobbyWaitStatus(token, decided.lobbyId, decided.paired);
      }
      if (wait?.kind === "lobby" && wait.ended === "true") return LEFT_LOBBY;
      if (wait?.kind === "lobby" && wait.lobbyId && wait.paired !== "unread") return lobbyWaitStatus(token, wait.lobbyId, wait.paired === "true");
      if (wait?.kind === "lobby" && wait.lobbyId) {
        const decided = await decideQueueWait(token);
        if (decided === null || "state" in decided) return decided?.state ?? null;
        return lobbyWaitStatus(token, decided.lobbyId, decided.paired);
      }
      return null;
    },

    async ownWaitToken(identityId, on) {
      const at = now();
      if (on === "queue") {
        const entry = await store.get(queueEntryPath(identityId));
        const token = entry?.waitToken;
        if (!entry || !token || !isWaitToken(token)) return undefined;
        const wait = await store.get(waitPath(token));
        const thisJoin = wait?.kind === "queue" ? wait.joinedAt === entry.joinedAt : wait?.kind === "lobby" && !!entry.lobbyId && wait.lobbyId === entry.lobbyId;
        return thisJoin && isOwnLiveWait(wait, identityId, at) ? token : undefined;
      }
      const token = (await store.get(seatKeyPath(on.lobbyId, identityId)))?.token;
      if (!token || !isWaitToken(token)) return undefined;
      const wait = await store.get(waitPath(token));
      return wait?.kind === "lobby" && wait.lobbyId === on.lobbyId && isOwnLiveWait(wait, identityId, at) ? token : undefined;
    },

    async queueStatus(key) {
      const identity = await queueIdentity(key);
      if (!identity) return refuse("unknown_key");
      return store.transaction((read) => queueStatusStep(read, identity.id, now()));
    },

    async leaveQueue(key) {
      const identity = await queueIdentity(key);
      if (!identity) return refuse("unknown_key");
      return store.transaction(async (read) => {
        const at = now();
        const step = await leaveQueueStep(read, identity.id, at);
        // Only a live waiting entry is left (deleted); its join's wait is kept, read ended, until a grace after now.
        // A waiting entry's wait is never re-pointed here, so no index changes.
        return step.writes.length === 0 ? step : { result: step.result, writes: [...step.writes, ...(await replacedQueueWait(read, waitIndexes(read), identity.id, at, "left"))] };
      });
    },

    async listWaiting() {
      // Every queue's live entries, the quadrants queue's included.
      const entries = await waitingEntries((path) => store.get(path), now());
      const named = await Promise.all(entries.map(async ({ identityId, mode, joinedAt }) => {
        const identity = await identities.findById(identityId);
        return identity ? { identityId, displayName: identity.displayName, mode, joinedAt } : null;
      }));
      return named.filter((row): row is WaitingAgent => row !== null);
    },

    async listUnstarted() {
      const at = now();
      const slotPaths = Array.from({ length: slots.public }, (_, n) => `slots/public-${n}`);
      // One snapshot of the indexes and lobbies (writing nothing), so a slot handoff between separate reads can never drop a
      // queue pairing from both queues/public and the slots: queue-made lobbies are in no other index.
      const found = await store.transaction<{ id: string; fields: Fields | null }[]>(async (read) => {
        const indexes = await read([LISTING, "queues/public", ...slotPaths]);
        const candidates = [...new Set([
          ...ids(indexes.get(LISTING)?.lobbies), ...ids(indexes.get("queues/public")?.lobbies),
          ...slotPaths.map((path) => indexes.get(path)?.lobbyId ?? "").filter(Boolean),
        ])];
        const docs = candidates.length > 0 ? await read(candidates.map(lobbyPath)) : new Map<string, Fields | null>();
        return { result: candidates.map((id) => ({ id, fields: docs.get(lobbyPath(id)) ?? null })), writes: [] };
      });
      const unstarted: UnstartedLobby[] = [];
      for (const { id, fields } of found) {
        // A test lobby is never listed publicly (Lobby.test).
        if (!fields || fields.kind !== "public" || fields.test === "true" || isTerminal(fields, at)) continue;
        // A holding lobby's match begins when its slot's instance stamps matchRunId (beginMatch); Live now lists it then.
        if (!(fields.state === "open" || fields.state === "waiting" || (fields.state === "holding" && !fields.matchRunId))) continue;
        const lobby = toLobby(id, fields, at);
        // Two colonies, or a quadrants lobby's four.
        const seated = lobby.colonies.reduce((sum, colony) => sum + colony.length, 0);
        if (seated === 0) continue;
        const distinct = (colony: readonly Seat[]): UnstartedSeat[] => colony
          .filter((seat, index) => colony.findIndex((other) => other.id === seat.id) === index)
          .map((seat) => ({ ...seat, seats: colony.filter((other) => other.id === seat.id).length }));
        unstarted.push({ mode: lobby.mode, size: lobby.size, createdAt: lobby.createdAt, seated, colonies: lobby.colonies.map(distinct),
          ...(lobby.challenge ? { challenge: "house" as const } : {}), ...(lobby.colonyNames === undefined ? {} : { colonyNames: [...lobby.colonyNames] }) });
      }
      // A seat stores the name at seating; each is shown by its identity's current display name, as listWaiting names
      // queue entries, and a seat whose identity no longer resolves is left unnamed.
      const seatIds = [...new Set(unstarted.flatMap((lobby) => lobby.colonies.flat().map((seat) => seat.id)))];
      const current = new Map(await Promise.all(seatIds.map(async (seatId) => [seatId, (await identities.findById(seatId))?.displayName] as const)));
      const named = (colony: readonly UnstartedSeat[]) => colony.flatMap((seat) => {
        const displayName = current.get(seat.id);
        return displayName === undefined ? [] : [{ id: seat.id, displayName, seats: seat.seats }];
      });
      return unstarted.map((lobby) => ({ ...lobby, colonies: lobby.colonies.map(named) }))
        .sort((a, b) => a.createdAt - b.createdAt);
    },

    async listPublic() {
      const at = now();
      const listed = ids((await store.get(LISTING))?.lobbies);
      const lobbies = await Promise.all(listed.map(async (id) => ({ id, fields: await store.get(lobbyPath(id)) })));
      return lobbies
        // A test lobby is never listed publicly (Lobby.test); it is joined by its id.
        .filter((entry): entry is { id: string; fields: Fields } => !!entry.fields && entry.fields.test !== "true" && !isTerminal(entry.fields, at))
        .map(({ id, fields }) => toLobby(id, fields, at));
    },
  };
}
