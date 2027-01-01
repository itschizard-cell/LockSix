import { html } from "./dom";
import type { Status, UpdateController } from "./updater-core";

declare const __APP_VERSION__: string;
export const INSTALLED_VERSION: string = __APP_VERSION__;

function statusText(status: Status): string {
  switch (status.kind) {
    case "idle": return status.note ?? "Updates are checked only when you press Check for updates.";
    case "checking": return "Checking the update feed...";
    case "current": return `LockSix ${status.currentVersion} is the newest version.`;
    case "available": return `Version ${status.offer.version} is available.`;
    case "confirming": return `Confirm to install version ${status.offer.version}.`;
    case "preparing": return "Saving pending changes and locking the vault...";
    case "downloading": return `Downloading version ${status.offer.version}...`;
    case "installing": return "The installer is starting. LockSix will close.";
    case "error": return status.message;
  }
}

function progressMarkup(status: Extract<Status, { kind: "downloading" }>) {
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  const total = status.total;
  const label = total ? `${mb(status.downloaded)} of ${mb(total)} MB` : `${mb(status.downloaded)} MB`;
  if (total && total > 0) {
    const percent = Math.min(100, Math.round((status.downloaded / total) * 100));
    return html`<div><progress value="${String(percent)}" max="100" aria-label="Download progress"></progress><p role="status">${label}</p></div>`;
  }
  return html`<div><progress aria-label="Download progress"></progress><p role="status">${label}</p></div>`;
}

// Renders the About and Updates panel into container. The panel is the same on the sign-in
// screen and in the vault. The update state lives in the controller and is not part of the vault.
export function renderAbout(container: HTMLElement, controller: UpdateController, back: { label: string; action: () => void }) {
  const status = controller.status;
  const offer = "offer" in status && status.offer ? status.offer : null;
  const checkDisabled = controller.busy || status.kind === "confirming";

  const offerBlock = offer && (status.kind === "available" || status.kind === "error" || status.kind === "confirming")
    ? html`<section aria-label="Release notes"><h2>Version ${offer.version}</h2><div class="notes">${offer.notes || "No release notes were provided."}</div></section>`
    : "";

  const installBlock = status.kind === "available"
    ? html`<div class="field-actions"><button id="upd-install" class="primary" type="button">Install version ${offer?.version ?? ""}...</button></div>`
    : "";

  const confirmBlock = status.kind === "confirming"
    ? html`<section aria-label="Confirm install"><p>This locks the vault, downloads the signed installer, checks its signature, and then closes LockSix to run it. Save or cancel any open entry first, because unsaved text in an open form is lost. The vault stays locked after the update until you unlock it.</p>
        <div class="field-actions"><button id="upd-confirm" class="primary" type="button">Confirm and install</button><button id="upd-decline" type="button">Not now</button></div></section>`
    : "";

  const progressBlock = status.kind === "downloading"
    ? html`<section aria-label="Download">${progressMarkup(status)}<div class="field-actions"><button id="upd-cancel" type="button">Cancel download</button></div></section>`
    : "";

  const card = html`<main class="editor-wrap"><section class="about-card">
      <div class="editor-head"><div><h1>About LockSix</h1><p>Installed version ${INSTALLED_VERSION}</p></div><button id="upd-back" type="button">${back.label}</button></div>
      <h2>Updates</h2>
      <p role="status" aria-live="polite">${statusText(status)}</p>
      <div class="field-actions"><button id="upd-check" class="primary" type="button">Check for updates</button></div>
      ${installBlock}
      ${offerBlock}
      ${confirmBlock}
      ${progressBlock}
      <p class="privacy">LockSix works offline. A check sends only this app version and the Windows platform to the update feed. It does not send vault contents, usernames, passwords or other identifiers. Updates are never downloaded or installed without your confirmation.</p>
    </section></main>`;

  container.replaceChildren(card);
  container.querySelector<HTMLButtonElement>("#upd-back")!.addEventListener("click", back.action);
  const check = container.querySelector<HTMLButtonElement>("#upd-check")!;
  check.disabled = checkDisabled;
  check.addEventListener("click", () => void controller.check());
  container.querySelector<HTMLButtonElement>("#upd-install")?.addEventListener("click", () => controller.requestInstall());
  container.querySelector<HTMLButtonElement>("#upd-decline")?.addEventListener("click", () => controller.declineInstall());
  container.querySelector<HTMLButtonElement>("#upd-confirm")?.addEventListener("click", () => void controller.approveInstall());
  container.querySelector<HTMLButtonElement>("#upd-cancel")?.addEventListener("click", () => void controller.cancel());
}
