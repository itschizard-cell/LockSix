// State machine for the About and Updates panel. It has no Tauri imports, so the tests can run it
// with a fake backend. The real backend calls the four updater commands in src-tauri/src/updater.rs.
// The frontend supplies no URL, bytes or path. It only chooses when to check, when to start, and
// whether to cancel.

export type Offer = { version: string; notes: string };
export type CheckResult = { currentVersion: string; available: Offer | null };
export type DownloadEvent =
  | { event: "started"; data: { contentLength: number | null } }
  | { event: "chunk"; data: { length: number; downloaded: number } }
  | { event: "finished" };

export interface UpdateBackend {
  check(): Promise<unknown>;
  download(onEvent: (event: DownloadEvent) => void): Promise<void>;
  install(): Promise<void>;
  discard(): Promise<void>;
  // Disables edit controls, waits for queued saves, and locks the native vault. Rejects if a
  // save is still pending after the wait, or if the lock fails.
  prepareInstall(): Promise<void>;
  // Checks the native session. Returns true when the vault key is absent.
  nativeLocked(): Promise<boolean>;
}

export type Status =
  | { kind: "idle"; currentVersion: string; note?: string }
  | { kind: "checking"; currentVersion: string }
  | { kind: "current"; currentVersion: string }
  | { kind: "available"; currentVersion: string; offer: Offer }
  | { kind: "confirming"; currentVersion: string; offer: Offer }
  | { kind: "preparing"; currentVersion: string; offer: Offer }
  | { kind: "downloading"; currentVersion: string; offer: Offer; downloaded: number; total: number | null }
  | { kind: "installing"; currentVersion: string; offer: Offer }
  | { kind: "error"; currentVersion: string; offer: Offer | null; message: string };

const NOTES_LIMIT = 4000;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseVersion(text: unknown): [number, number, number] | null {
  if (typeof text !== "string") return null;
  const match = VERSION.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// Strictly newer only. Equal and older versions are downgrades.
export function isStrictlyNewer(offered: string, installed: string): boolean {
  const a = parseVersion(offered);
  const b = parseVersion(installed);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

// Keeps printable text and newlines, and caps the length. The panel shows the notes as text only.
export function cleanNotes(text: unknown): string {
  if (typeof text !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(0, NOTES_LIMIT);
}

// Turns a response into an offer, or returns a reason it was rejected. Malformed or
// downgrade responses never reach the install step.
export function readCheckResult(raw: unknown, installed: string): { offer: Offer | null; error?: string } {
  if (typeof raw !== "object" || raw === null) return { offer: null, error: "The update feed returned an invalid response." };
  const { currentVersion, available } = raw as Record<string, unknown>;
  if (currentVersion !== installed) return { offer: null, error: "The update check did not match this installed version. Nothing was installed." };
  if (available === null || available === undefined) return { offer: null };
  if (typeof available !== "object") return { offer: null, error: "The update feed returned an invalid response." };
  const { version, notes } = available as Record<string, unknown>;
  if (!parseVersion(version)) return { offer: null, error: "The update feed sent an invalid version. Nothing was installed." };
  if (!isStrictlyNewer(version as string, installed)) {
    return { offer: null, error: `The update feed offered version ${String(version)}, which is not newer than ${installed}. Nothing was installed.` };
  }
  return { offer: { version: version as string, notes: cleanNotes(notes) } };
}

export class UpdateController {
  readonly #backend: UpdateBackend;
  readonly #installed: string;
  #status: Status;
  #listeners = new Set<(status: Status) => void>();
  #cancelRequested = false;

  constructor(backend: UpdateBackend, installedVersion: string) {
    this.#backend = backend;
    this.#installed = installedVersion;
    this.#status = { kind: "idle", currentVersion: installedVersion };
  }

  get status(): Status {
    return this.#status;
  }

  // True while a check, preparation, download or install runs. The unlock form stays disabled then.
  get busy(): boolean {
    const k = this.#status.kind;
    return k === "checking" || k === "preparing" || k === "downloading" || k === "installing";
  }

  subscribe(listener: (status: Status) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #set(status: Status) {
    this.#status = status;
    for (const listener of this.#listeners) listener(status);
  }

  #message(err: unknown, fallback: string): string {
    const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
    return text.trim() ? text : fallback;
  }

  async check(): Promise<void> {
    if (this.busy || this.#status.kind === "confirming") return;
    const offer = this.#status.kind === "available" ? this.#status.offer : null;
    this.#set({ kind: "checking", currentVersion: this.#installed });
    let raw: unknown;
    try {
      raw = await this.#backend.check();
    } catch (err) {
      this.#set({ kind: "error", currentVersion: this.#installed, offer, message: this.#message(err, "Update check failed. Nothing was installed.") });
      return;
    }
    const result = readCheckResult(raw, this.#installed);
    if (result.error) {
      this.#set({ kind: "error", currentVersion: this.#installed, offer: null, message: result.error });
    } else if (result.offer) {
      this.#set({ kind: "available", currentVersion: this.#installed, offer: result.offer });
    } else {
      this.#set({ kind: "current", currentVersion: this.#installed });
    }
  }

  // Step one of installing. It asks the user to confirm. Nothing is locked or downloaded yet.
  requestInstall(): void {
    if (this.#status.kind !== "available") return;
    this.#set({ kind: "confirming", currentVersion: this.#installed, offer: this.#status.offer });
  }

  declineInstall(): void {
    if (this.#status.kind !== "confirming") return;
    this.#set({ kind: "available", currentVersion: this.#installed, offer: this.#status.offer });
  }

  // Step two, after the user confirmed. The state changes first, so a second click is ignored.
  async approveInstall(): Promise<void> {
    if (this.#status.kind !== "confirming") return;
    const offer = this.#status.offer;
    this.#cancelRequested = false;
    this.#set({ kind: "preparing", currentVersion: this.#installed, offer });
    try {
      await this.#backend.prepareInstall();
    } catch (err) {
      this.#set({ kind: "error", currentVersion: this.#installed, offer, message: this.#message(err, "Could not finish saving, so the update did not start. The vault is still open.") });
      return;
    }
    if (this.#cancelRequested) {
      this.#set({ kind: "idle", currentVersion: this.#installed, note: "Update cancelled. Nothing was installed." });
      return;
    }
    if (!(await this.#backend.nativeLocked().catch(() => false))) {
      this.#set({ kind: "error", currentVersion: this.#installed, offer, message: "The vault is still unlocked, so the update did not start." });
      return;
    }

    let downloaded = 0;
    let total: number | null = null;
    this.#set({ kind: "downloading", currentVersion: this.#installed, offer, downloaded, total });
    try {
      await this.#backend.download((event) => {
        if (event.event === "started") {
          total = event.data.contentLength;
        } else if (event.event === "chunk") {
          downloaded = event.data.downloaded;
        }
        if (this.#status.kind === "downloading") {
          this.#set({ kind: "downloading", currentVersion: this.#installed, offer, downloaded, total });
        }
      });
    } catch (err) {
      await this.#backend.discard().catch(() => undefined);
      if (this.#cancelRequested) {
        this.#set({ kind: "idle", currentVersion: this.#installed, note: "Update cancelled. Nothing was installed." });
      } else {
        this.#set({ kind: "error", currentVersion: this.#installed, offer, message: this.#message(err, "The download failed. Nothing was installed.") });
      }
      return;
    }
    if (this.#cancelRequested) {
      await this.#backend.discard().catch(() => undefined);
      this.#set({ kind: "idle", currentVersion: this.#installed, note: "Update cancelled. Nothing was installed." });
      return;
    }

    this.#set({ kind: "installing", currentVersion: this.#installed, offer });
    try {
      await this.#backend.install();
      // On Windows the installer takes over and the app exits, so this line normally does not run.
    } catch (err) {
      this.#set({ kind: "error", currentVersion: this.#installed, offer, message: this.#message(err, "The installer did not start. Nothing was installed.") });
    }
  }

  // Cancel works before the install step starts. The download's bytes are dropped on the Rust side.
  async cancel(): Promise<void> {
    const kind = this.#status.kind;
    if (kind === "confirming") {
      this.declineInstall();
      return;
    }
    if (kind === "downloading" || kind === "preparing") {
      this.#cancelRequested = true;
      await this.#backend.discard().catch(() => undefined);
    }
  }

  dismiss(): void {
    if (this.busy) return;
    this.#set({ kind: "idle", currentVersion: this.#installed });
  }
}
