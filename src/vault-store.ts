import type { EntryIcon } from "./icons";

export type VaultEntry = {
  icon?: EntryIcon | null;
  id: string;
  name: string;
  username: string;
  password: string;
  website: string;
  notes: string;
  tags: string[];
  created_at: string;
  updated_at: string;
};

export type VaultPayload = { entries: VaultEntry[] };

// Returned by unlock_vault and create_vault. The session id and revision travel with every save.
export type OpenedVault = { sessionId: number; revision: number; payload: VaultPayload };

// Resolves to the revision the native side now holds for this session.
export type SaveFn = (payload: VaultPayload, sessionId: number, baseRevision: number) => Promise<number>;

type Snapshot = { sessionId: number; revision: number; payload: VaultPayload };

// Holds the last committed vault state and runs every change one at a time.
// A change is computed from the latest committed payload when its turn comes,
// not from the screen state that existed when the user clicked. A save that
// fails, or that finishes after the vault was locked, leaves the committed
// state exactly as it was.
export class VaultStore {
  readonly #save: SaveFn;
  #snapshot: Snapshot | null = null;
  #epoch = 0;
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #lastFailed = false;

  constructor(save: SaveFn) {
    this.#save = save;
  }

  get payload(): VaultPayload {
    return this.#snapshot?.payload ?? { entries: [] };
  }

  get isOpen(): boolean {
    return this.#snapshot !== null;
  }

  get pending(): boolean {
    return this.#pending > 0;
  }

  // True when the most recent change failed and no later change has saved. Such a change is not on disk.
  get lastFailed(): boolean {
    return this.#lastFailed;
  }

  open(opened: OpenedVault): void {
    this.#snapshot = { sessionId: opened.sessionId, revision: opened.revision, payload: opened.payload };
    // A new session starts clean. A failed save from the old session no longer blocks installs.
    this.#lastFailed = false;
    this.#epoch++;
  }

  // Queued changes still run, but they see the closed epoch and reject without saving.
  close(): void {
    this.#snapshot = null;
    this.#epoch++;
  }

  // Resolves once every change queued so far has finished, whether it saved or failed.
  async settled(): Promise<void> {
    await this.#tail;
  }

  update(change: (current: VaultPayload) => VaultPayload): Promise<VaultPayload> {
    const epoch = this.#epoch;
    this.#pending++;
    const run = async (): Promise<VaultPayload> => {
      try {
        const base = this.#snapshot;
        if (epoch !== this.#epoch || !base) throw new Error("Vault is locked");
        const next = change(base.payload);
        const revision = await this.#save(next, base.sessionId, base.revision);
        if (epoch !== this.#epoch || this.#snapshot !== base) {
          throw new Error("Vault was locked while saving. The change was not shown; unlock the vault to check it.");
        }
        this.#snapshot = { sessionId: base.sessionId, revision, payload: next };
        this.#lastFailed = false;
        return next;
      } catch (err) {
        this.#lastFailed = true;
        throw err;
      } finally {
        this.#pending--;
      }
    };
    const result = this.#tail.then(run, run);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}
