/// <reference types="node" />
import { createHash, randomUUID } from "node:crypto";
import { SPECTATOR_SAVE_META_BYTES, type SpectatorSave } from "../live/handover.js";
import { lobbyPath } from "../lobby/lobbies.js";
import { createGcsInputStore } from "../records/input-store.js";
import { createGcsReplayStore } from "../replays/store.js";
import type { Fields, Store } from "../store/firestore.js";
import { decodeGameSave, encodeGameSave, type GameSave } from "./matchSave.js";

/** One handover save of a lobby's begun match. */
export interface MatchSave {
  readonly format: 1;
  readonly lobbyId: string;
  readonly revision: string;        // K_REVISION of the saving server
  readonly savedByRunId: string;    // the runner that advanced the match last
  readonly tick: number;            // GameSave.tick
  readonly savedAt: number;
  readonly game: GameSave;
  readonly spectator: SpectatorSave | null;
  /**
   * Set on a save of an open nest-pick window made while its server runs on, in case that server is lost. A save
   * without it is a stop-time save: the match stopped for it, so it is the run's last word on the match.
   */
  readonly interim?: true;
}

/** Saves by lobby. The store does not judge whether a save is resumable; the runner does. */
export interface MatchSaves {
  /**
   * All-or-nothing; rejects on any failure. Refused once the lobby names another run as its match's owner, or once
   * another run has taken this run's interim save; an interim save is also refused once the same run's stop-time save
   * is stored. Otherwise it replaces the lobby's latest save.
   */
  write(save: MatchSave): Promise<void>;
  read(lobbyId: string): Promise<MatchSave | null>;      // latest complete save, digests verified, or null
  /**
   * Settles which save of that run a successor, byRunId, may resume: if the lobby's latest is an interim one by
   * savedByRunId, that run can neither replace nor remove it from now on. Any other latest save stays as it is. The next
   * read returns what was settled; a later successor may take the same save again.
   */
  takeInterim(lobbyId: string, savedByRunId: string, byRunId: string): Promise<void>;
  /** Removes the lobby's latest save if it is an interim save by that run which no successor has taken; any other save stays. */
  dropInterim(lobbyId: string, savedByRunId: string): Promise<void>;
}

/** The bulky parts of a save: objects in the private record-input bucket. */
export interface SaveObjects {
  /** Create-only: an existing object of that name is a failure. */
  put(name: string, body: Uint8Array): Promise<void>;
  /** null means the object is missing. */
  get(name: string): Promise<Uint8Array | null>;
}

/** One stored object as the manifest lists it. */
interface ObjectEntry {
  readonly object: string;
  readonly bytes: number;
  readonly sha256: string;
}

const PART_NAME = /^[a-z0-9-]{1,64}$/;
/** Lobby and run ids name a Firestore document and object folders. */
const ID = /^[A-Za-z0-9_-]{1,128}$/;

const manifestPath = (lobbyId: string) => `matchSaves/${lobbyId}`;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Every bulky part (the encoded game save and each spectator part) is an object under
 * handover/<lobbyId>/<savedByRunId>/, written first; the Firestore manifest matchSaves/<lobbyId>, written
 * last with the same fields every time, is the save's single validity marker. Objects are create-only and a
 * run saves an open window many times, so each interim save's objects have a folder of their own below that
 * one. No bucket: write rejects.
 */
export function createMatchSaves(store: Store, objects: SaveObjects | undefined): MatchSaves {
  return {
    async write(save) {
      if (objects === undefined) throw new Error("match saves need ANTWAR_RECORD_INPUT_BUCKET");
      if (save.format !== 1 || !ID.test(save.lobbyId) || !ID.test(save.savedByRunId) || save.tick !== save.game.tick
        || !Number.isSafeInteger(save.savedAt)) throw new Error("invalid match save");
      const folder = `handover/${save.lobbyId}/${save.savedByRunId}/${save.interim === true ? `interim-${randomUUID()}/` : ""}`;
      const bodies = new Map<string, Uint8Array>([[`${folder}game`, encodeGameSave(save.game)]]);
      const parts: (ObjectEntry & { readonly name: string })[] = [];
      if (save.spectator !== null) {
        if (Buffer.byteLength(save.spectator.meta, "utf8") > SPECTATOR_SAVE_META_BYTES) throw new Error("spectator save meta is too large");
        for (const [name, body] of save.spectator.parts) {
          if (!PART_NAME.test(name)) throw new Error(`invalid spectator save part name ${JSON.stringify(name)}`);
          bodies.set(`${folder}spectator/${name}`, body);
          parts.push({ name, object: `${folder}spectator/${name}`, bytes: body.byteLength, sha256: sha256(body) });
        }
      }
      await Promise.all([...bodies].map(([name, body]) => objects.put(name, body)));
      const game = bodies.get(`${folder}game`)!;
      const fields: Fields = {
        format: "1", lobbyId: save.lobbyId, revision: save.revision, savedByRunId: save.savedByRunId,
        tick: String(save.tick), savedAt: String(save.savedAt),
        game: JSON.stringify({ object: `${folder}game`, bytes: game.byteLength, sha256: sha256(game) } satisfies ObjectEntry),
        // Empty for a save without a spectator side; otherwise the JSON list of its parts.
        spectatorParts: save.spectator === null ? "" : JSON.stringify(parts),
        spectatorMeta: save.spectator?.meta ?? "",
        interim: save.interim === true ? "true" : "",
        takenBy: "",
      };
      const path = manifestPath(save.lobbyId), lobby = lobbyPath(save.lobbyId);
      await store.transaction(async read => {
        const docs = await read([path, lobby]);
        const existing = docs.get(path) ?? null, owner = docs.get(lobby)?.matchRunId;
        if (owner && owner !== save.savedByRunId) throw new Error("another run owns the lobby's match");
        if (existing?.takenBy && existing.savedByRunId === save.savedByRunId) throw new Error("another run has taken this run's interim save");
        if (save.interim === true && existing !== null && existing.savedByRunId === save.savedByRunId && existing.interim !== "true") {
          throw new Error("this run's stop-time save is already stored");
        }
        return { result: undefined, writes: [{ op: existing === null ? "create" : "update", path, fields }] };
      });
    },

    async read(lobbyId) {
      if (!ID.test(lobbyId)) return null;
      const fields = await store.get(manifestPath(lobbyId));
      if (fields === null || fields.format !== "1") return null;
      if (objects === undefined) throw new Error("match saves need ANTWAR_RECORD_INPUT_BUCKET");
      const game = JSON.parse(fields.game ?? "null") as ObjectEntry;
      const parts = fields.spectatorParts ? JSON.parse(fields.spectatorParts) as (ObjectEntry & { name: string })[] : null;
      const entries = [game, ...(parts ?? [])];
      const bodies = await Promise.all(entries.map(async entry => {
        const body = await objects.get(entry.object);
        return body !== null && body.byteLength === entry.bytes && sha256(body) === entry.sha256 ? body : null;
      }));
      if (bodies.some(body => body === null)) return null;
      return {
        format: 1, lobbyId: fields.lobbyId!, revision: fields.revision!, savedByRunId: fields.savedByRunId!,
        tick: Number(fields.tick), savedAt: Number(fields.savedAt), game: decodeGameSave(bodies[0]!),
        spectator: parts === null ? null : { meta: fields.spectatorMeta ?? "", parts: new Map(parts.map((part, i) => [part.name, bodies[i + 1]!])) },
        ...(fields.interim === "true" ? { interim: true as const } : {}),
      };
    },

    async takeInterim(lobbyId, savedByRunId, byRunId) {
      if (!ID.test(lobbyId) || !ID.test(byRunId)) throw new Error("invalid lobby or run id");
      const path = manifestPath(lobbyId);
      await store.transaction(async read => {
        const existing = (await read([path])).get(path) ?? null;
        const take = existing !== null && existing.interim === "true" && existing.savedByRunId === savedByRunId;
        return { result: undefined, writes: take ? [{ op: "update", path, fields: { takenBy: byRunId } }] : [] };
      });
    },

    async dropInterim(lobbyId, savedByRunId) {
      if (!ID.test(lobbyId)) throw new Error("invalid lobby id");
      const path = manifestPath(lobbyId);
      await store.transaction(async read => {
        const existing = (await read([path])).get(path) ?? null;
        const drop = existing !== null && existing.interim === "true" && existing.savedByRunId === savedByRunId && !existing.takenBy;
        // Its objects stay in the bucket, as every save's do; without the manifest nothing reads them.
        return { result: undefined, writes: drop ? [{ op: "delete", path }] : [] };
      });
    },
  };
}

/** The private record-input bucket, through the Cloud Run service identity. */
export function gcsSaveObjects(bucket: string, request: typeof fetch = fetch): SaveObjects {
  const writer = createGcsReplayStore(bucket, request);
  const reader = createGcsInputStore(bucket, request);
  return {
    put: (name, body) => writer.create({ name, body, contentType: "application/octet-stream", ifGenerationMatch: 0 }),
    get: name => reader.get(name),
  };
}

export function matchSavesFromEnv(env: Readonly<Record<string, string | undefined>>, store: Store): MatchSaves {
  const bucket = env.ANTWAR_RECORD_INPUT_BUCKET;
  return createMatchSaves(store, bucket ? gcsSaveObjects(bucket) : undefined);
}
