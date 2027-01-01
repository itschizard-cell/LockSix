// Desktop UI and local IPC orchestration. Native commands enforce vault security;
// this module coordinates rendering, editing and session state, not key derivation.
import { html } from "./dom";
import { Channel, invoke } from "@tauri-apps/api/core";
import "./styles.css";
import { themePicker, setThemeProfile } from "./themes";
import { parseChromeCsv } from "./import";
import { iconMarkup, mountIconPicker } from "./icons";
import { VaultStore, type OpenedVault, type VaultEntry } from "./vault-store";
import { UpdateController, type DownloadEvent, type UpdateBackend } from "./updater-core";
import { renderAbout, INSTALLED_VERSION } from "./about";

const app = document.querySelector<HTMLDivElement>("#app")!;
// Every save goes through one queue. Each save names the native session and revision it started from.
const store = new VaultStore((payload, sessionId, baseRevision) =>
  invoke<number>("save_vault", { payload, sessionId, baseRevision }));
let unlocked = false;
let aboutOpen = false;
// The About panel is reached from the sign-in screen and from the vault. It works offline and
// only checks when the user presses the button.
const updateBackend: UpdateBackend = {
  check: () => invoke("updater_check"),
  download: async (onEvent) => {
    const channel = new Channel<DownloadEvent>();
    channel.onmessage = onEvent;
    await invoke("updater_download", { onEvent: channel });
  },
  install: () => invoke("updater_install"),
  discard: () => invoke("updater_discard"),
  // Stops new edits, waits for queued saves, and then locks the vault. The install is not
  // started unless a save that was in flight has finished.
  prepareInstall: async () => {
    setMutationsDisabled(true);
    await store.settled();
    if (store.pending) throw new Error("A change is still being saved. The update did not start.");
    if (store.lastFailed) throw new Error("The last change was not saved. Save it again or cancel the entry, then try the update.");
    if (unlocked) await lockVault();
    else await invoke("lock_vault");
  },
  nativeLocked: async () => !(await invoke<boolean>("session_status")),
};
const updates = new UpdateController(updateBackend, INSTALLED_VERSION);
updates.subscribe(() => {
  if (aboutOpen) showAbout();
  else if (!unlocked) setUnlockAvailable();
});
let profileUsername = "owner";
let loginPending = false;
let selectedId: string | null = null;
let inactivityTimer: number | undefined;
let lastNativeActivity = 0;
let sessionGeneration = 0;
const AUTO_LOCK_MS = 15 * 60 * 1000;
// Controls that could start a second change while one is pending.
const MUTATION_CONTROLS = "#add-btn, #import-btn, #edit-btn, #icon-btn, #delete-btn, #entry-form button, #cancel, #import-confirm, #import-cancel";

function setMutationsDisabled(disabled: boolean) {
  document.querySelectorAll<HTMLButtonElement>(MUTATION_CONTROLS).forEach(control => control.disabled = disabled);
}

function entryKey(e: Pick<VaultEntry, "website" | "username" | "password">) {
  return JSON.stringify([e.website, e.username, e.password]);
}

function setUnlockAvailable() {
  const busy = updates.busy || loginPending;
  document.querySelectorAll<HTMLButtonElement>("#unlock-form button").forEach(b => b.disabled = busy);
}

function showAbout() {
  renderAbout(app, updates, unlocked
    ? { label: "Back to vault", action: () => { aboutOpen = false; renderVault(); } }
    : { label: "Back to sign in", action: () => { aboutOpen = false; renderLocked(); } });
}

function openAbout() {
  aboutOpen = true;
  showAbout();
}

function renderLocked(message = "") {
  if (aboutOpen) { showAbout(); return; }
  app.replaceChildren(html`
    <main class="lock-screen">
      <section class="login-card">
        <div class="brand-mark">L</div>
        <h1>LockSix</h1>
        <p>Local encrypted password vault</p>
        <form id="unlock-form">
          <label>Username<input id="profile-username" autocomplete="off" required minlength="3" maxlength="32" pattern="[A-Za-z0-9_-]{3,32}" value="${String(profileUsername)}" /></label>
          <p class="profile-help">Your existing vault uses <strong>owner</strong>. Each new username has its own vault and master password.</p>
          <label>Master password
            <input id="master" type="password" autocomplete="off" required autofocus />
          </label>
          <div class="login-actions">
            <button class="primary" type="submit">Unlock</button>
            <button id="create-vault" type="button">Create local profile</button>
          </div>
          <p class="status ${message ? "error" : ""}">${String(message)}</p>
        </form>
        <p class="login-links"><button id="about-btn" type="button">About and updates</button></p>
      </section>
    </main>`);
  document.querySelector<HTMLButtonElement>("#about-btn")!.addEventListener("click", openAbout);
  setUnlockAvailable();

  document.querySelector<HTMLFormElement>("#unlock-form")!.addEventListener("submit", async e => {
    e.preventDefault();
    if (loginPending || updates.busy) return;
    profileUsername = document.querySelector<HTMLInputElement>("#profile-username")!.value.trim().toLowerCase();
    const masterInput = document.querySelector<HTMLInputElement>("#master")!;
    const password = masterInput.value;
    masterInput.value = "";
    loginPending = true;
    document.querySelectorAll<HTMLButtonElement>("#unlock-form button").forEach(b => b.disabled = true);
    try {
      const opened = await invoke<OpenedVault>("unlock_vault", { username: profileUsername, masterPassword: password });
      store.open(opened);
      unlocked = true;
      aboutOpen = false;
      sessionGeneration++;
      lastNativeActivity = 0;
      setThemeProfile(profileUsername);
      selectedId = store.payload.entries[0]?.id ?? null;
      renderVault();
      resetInactivity();
    } catch (err) {
      renderLocked(String(err));
    } finally {
      loginPending = false;
      // renderLocked above ran while loginPending was still set, so re-apply the real state here.
      setUnlockAvailable();
    }
  });

  document.querySelector<HTMLButtonElement>("#create-vault")!.addEventListener("click", async () => {
    if (loginPending || updates.busy) return;
    profileUsername = document.querySelector<HTMLInputElement>("#profile-username")!.value.trim().toLowerCase();
    const masterInput = document.querySelector<HTMLInputElement>("#master")!;
    const password = masterInput.value;
    masterInput.value = "";
    if (password.length < 15) return renderLocked("Use a master password of at least 15 characters. Choose a unique, long password or several randomly chosen words.");
    loginPending = true;
    document.querySelectorAll<HTMLButtonElement>("#unlock-form button").forEach(b => b.disabled = true);
    try {
      const opened = await invoke<OpenedVault>("create_vault", { username: profileUsername, masterPassword: password });
      store.open(opened);
      unlocked = true;
      aboutOpen = false;
      sessionGeneration++;
      lastNativeActivity = 0;
      setThemeProfile(profileUsername);
      selectedId = null;
      renderVault();
      resetInactivity();
    } catch (err) {
      renderLocked(String(err));
    } finally {
      loginPending = false;
      setUnlockAvailable();
    }
  });
}

function renderVault(filter = "") {
  const vault = store.payload;
  const selected = vault.entries.find(e => e.id === selectedId) ?? null;


  app.replaceChildren(html`
    <main class="shell">
      <aside class="sidebar">
        <div class="brand"><div class="brand-mark small">L</div><div><strong>LockSix</strong><span>Passwords. Protected.</span></div></div>
        <nav>
          <button class="nav active">▣ <span>Vault</span></button>
          <button class="nav" disabled>▥ <span>Password Health</span></button>
          <button class="nav" disabled>⌁ <span>Secure Sharing</span></button>
          <button class="nav" disabled>≡ <span>Audit Logs</span></button>
          <button id="settings-btn" class="nav">⚙ <span>Settings</span></button>
        </nav>
        <div class="side-bottom">
          ${themePicker()}
          <p>Local profile: ${String(profileUsername)}</p>
          <button id="lock-btn">Lock vault</button>
        </div>
      </aside>

      <section class="workspace">
        <header class="topbar">
          <input id="search" type="search" placeholder="Search vault..." value="${String(filter)}" />
          <button id="import-btn">Import Chrome CSV</button><button id="add-btn" class="primary">+ Add Entry</button>
        </header>

        <div class="content-grid">
          <section class="vault-panel">
            <div class="section-heading"><div><h2>Password Vault</h2><p>${vault.entries.length} encrypted entries</p></div></div>
            <div class="table-head"><span>Name</span><span>Username</span><span>Updated</span></div>
            <div class="entry-list">
              ${entryListMarkup(filter)}
            </div>
          </section>

          <aside class="detail-panel">
            ${selected ? entryDetail(selected) : emptyDetail()}
          </aside>
        </div>

        <section class="bottom-cards">
          <article><h3>Security & Privacy</h3><p>Argon2id key derivation</p><p>XChaCha20-Poly1305 encryption</p><p>15 minute auto-lock</p></article>
          <article><h3>Compliance posture</h3><p>Local encrypted storage</p><p>No plaintext vault on disk</p><p>Controls shown factually, no certification claims</p></article>
        </section>
      </section>
    </main>`);

  bindVaultEvents();
  if (store.pending) setMutationsDisabled(true);
}

function entryListMarkup(filter: string) {
  const visible = store.payload.entries.filter(e => {
    const q = filter.toLowerCase();
    return !q || [e.name, e.username, e.website, e.tags.join(" ")].join(" ").toLowerCase().includes(q);
  });
  return html`${visible.length ? visible.map(e => html`
                <button class="entry-row ${e.id === selectedId ? "selected" : ""}" data-id="${String(e.id)}">
                  <span class="entry-name"><span class="entry-icon">${iconMarkup(e)}</span><span><strong>${String(e.name)}</strong><small>${String(e.tags[0] ?? "General")}</small></span></span>
                  <span>${String(e.username)}</span>
                  <span>${new Date(e.updated_at).toLocaleDateString()}</span>
                </button>`) : html`<div class="empty">${filter ? "No matching entries." : "No entries yet."}</div>`}`;
}

function entryDetail(e: VaultEntry) {
  return html`
    <div class="detail-title"><div class="entry-icon large">${iconMarkup(e)}</div><div><h2>${String(e.name)}</h2><p>${String(e.tags.join(", ") || "General")}</p></div></div>
    <div class="detail-actions"><button id="edit-btn">Edit</button><button id="icon-btn">Change Icon</button><button id="delete-btn" class="danger">Delete</button></div>
    <label>Username<div class="password-row"><input id="detail-user" value="${String(e.username)}" readonly /><button id="copy-user" type="button">Copy</button></div></label>
    <label>Password<div class="password-row"><input id="detail-pass" type="password" placeholder="••••••••••••" readonly autocomplete="off" /><div class="field-actions"><button id="reveal-btn">Reveal</button><button id="copy-pass" type="button">Copy</button></div></div></label>
    <label>Website<input value="${String(e.website)}" readonly /></label>
    <label>Notes<textarea readonly>${String(e.notes)}</textarea></label>
    <div class="meta">Created ${new Date(e.created_at).toLocaleString()}<br/>Updated ${new Date(e.updated_at).toLocaleString()}</div>`;
}

function emptyDetail() {
  return html`<div class="empty-detail"><h2>No entry selected</h2><p>Add an entry to begin.</p></div>`;
}

function bindVaultEvents() {
  document.querySelector<HTMLInputElement>("#search")!.addEventListener("input", e => {
    document.querySelector(".entry-list")!.replaceChildren(entryListMarkup((e.target as HTMLInputElement).value));
    bindEntryRows();
  });
  document.querySelector<HTMLButtonElement>("#lock-btn")!.addEventListener("click", lockVault);
  document.querySelector<HTMLButtonElement>("#settings-btn")!.addEventListener("click", openAbout);
  document.querySelector<HTMLButtonElement>("#import-btn")!.addEventListener("click", importChrome);
  document.querySelector<HTMLButtonElement>("#add-btn")!.addEventListener("click", () => editEntry(null));
  bindEntryRows();
  bindDetailEvents();
}

function bindEntryRows() {
  document.querySelectorAll<HTMLButtonElement>(".entry-row").forEach(btn => {
    btn.title = "Double-click to edit";
    btn.addEventListener("click", () => {
      selectedId = btn.dataset.id!;
      document.querySelectorAll<HTMLButtonElement>(".entry-row").forEach(row => row.classList.toggle("selected", row.dataset.id === selectedId));
      const entry = store.payload.entries.find(e => e.id === selectedId);
      document.querySelector(".detail-panel")!.replaceChildren(entry ? entryDetail(entry) : emptyDetail());
      bindDetailEvents();
    });
    btn.addEventListener("dblclick", () => editEntry(btn.dataset.id!));
  });
}

function bindDetailEvents() {
  for (const [buttonId, inputId] of [["copy-user", "detail-user"], ["copy-pass", "detail-pass"]]) {
    const button = document.getElementById(buttonId) as HTMLButtonElement | null;
    button?.addEventListener("click", async () => {
      try {
        const entry = store.payload.entries.find(e => e.id === selectedId);
        if (!unlocked || !entry) return;
        await invoke("copy_credential", { text: inputId === "detail-pass" ? entry.password : entry.username });
        button.textContent = "Copied (30s)";
        window.setTimeout(() => { if (button.isConnected) button.textContent = "Copy"; }, 2000);
      } catch (err) { alert("Could not copy securely: " + String(err)); }
    });
  }

  document.querySelector<HTMLButtonElement>("#edit-btn")?.addEventListener("click", () => editEntry(selectedId));
  document.querySelector<HTMLButtonElement>("#icon-btn")?.addEventListener("click", () => { editEntry(selectedId); document.querySelector("#icon-picker")?.scrollIntoView({ block: "center" }); });
  document.querySelector<HTMLButtonElement>("#delete-btn")?.addEventListener("click", deleteSelected);
  document.querySelector<HTMLButtonElement>("#reveal-btn")?.addEventListener("click", () => {
    const input = document.querySelector<HTMLInputElement>("#detail-pass")!;
    const show = input.type === "password";
    input.value = show ? (store.payload.entries.find(e => e.id === selectedId)?.password ?? "") : "";
    input.type = show ? "text" : "password";
    document.querySelector<HTMLButtonElement>("#reveal-btn")!.textContent = input.type === "password" ? "Reveal" : "Hide";
  });
}

function editEntry(id: string | null) {
  const returnScroll = window.scrollY;
  const returnFilter = document.querySelector<HTMLInputElement>("#search")?.value ?? "";
  const returnToVault = () => { renderVault(returnFilter); window.scrollTo(0, returnScroll); };
  const existing = store.payload.entries.find(e => e.id === id);
  const now = new Date().toISOString();
  app.replaceChildren(html`
    <main class="editor-wrap">
      <section class="editor-card">
        <div class="editor-head"><div><h1>${existing ? "Edit" : "Add"} entry</h1><p>Changes are encrypted when saved.</p></div><button id="cancel">Cancel</button></div>
        ${themePicker()}
        <form id="entry-form">
          <label>Name<input id="name" required value="${String(existing?.name ?? "")}" /></label>
          <label>Username / email<input id="username" value="${String(existing?.username ?? "")}" /></label>
          <label>Password<div class="password-row"><input id="password" type="password" required autocomplete="off" /><button id="generate" type="button">Generate</button></div></label>
          <label>Website<input id="website" value="${String(existing?.website ?? "")}" /></label>
          <section id="icon-picker" aria-label="Entry icon"></section>
          <label>Tags<input id="tags" placeholder="Gaming, Personal" value="${String(existing?.tags.join(", ") ?? "")}" /></label>
          <label>Notes<textarea id="notes">${String(existing?.notes ?? "")}</textarea></label>
          <button class="primary" type="submit">Save encrypted entry</button>
        </form>
      </section>
    </main>`);

  window.scrollTo(0, 0);
  document.querySelector<HTMLInputElement>("#password")!.value = existing?.password ?? generatePassword();
  const picker = mountIconPicker(document.querySelector<HTMLElement>("#icon-picker")!, existing?.icon);
  document.querySelector("#cancel")!.addEventListener("click", returnToVault);
  document.querySelector("#generate")!.addEventListener("click", () => { (document.querySelector<HTMLInputElement>("#password")!).value = generatePassword(); });
  document.querySelector<HTMLFormElement>("#entry-form")!.addEventListener("submit", async ev => {
    ev.preventDefault();
    if (store.pending) return;
    const entry: VaultEntry = {
      icon: picker.value(),
      id: existing?.id ?? crypto.randomUUID(),
      name: (document.querySelector<HTMLInputElement>("#name")!).value.trim(),
      username: (document.querySelector<HTMLInputElement>("#username")!).value.trim(),
      password: (document.querySelector<HTMLInputElement>("#password")!).value,
      website: (document.querySelector<HTMLInputElement>("#website")!).value.trim(),
      tags: (document.querySelector<HTMLInputElement>("#tags")!).value.split(",").map(s => s.trim()).filter(Boolean),
      notes: (document.querySelector<HTMLTextAreaElement>("#notes")!).value,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    const form = ev.currentTarget as HTMLFormElement;
    setMutationsDisabled(true);
    try {
      // Applied to the latest committed vault, so an earlier save cannot be lost.
      await store.update(current => {
        if (existing && !current.entries.some(e => e.id === entry.id)) {
          throw new Error("This entry was removed while you were editing. Nothing was changed.");
        }
        return { entries: existing ? current.entries.map(e => e.id === entry.id ? entry : e) : [...current.entries, entry] };
      });
      if (!form.isConnected) return;
      selectedId = entry.id;
      returnToVault();
    } catch (err) {
      if (form.isConnected) { setMutationsDisabled(false); alert("Could not save entry: " + String(err)); }
    }
  });
}

async function deleteSelected() {
  const id = selectedId;
  if (!id || !store.isOpen || store.pending || !confirm("Delete this entry?")) return;
  const button = document.querySelector<HTMLButtonElement>("#delete-btn");
  if (!button || button.disabled) return;
  setMutationsDisabled(true);
  try {
    await store.update(current => ({ entries: current.entries.filter(e => e.id !== id) }));
    if (!button.isConnected) return;
    selectedId = store.payload.entries[0]?.id ?? null;
    renderVault();
  } catch (err) {
    if (button.isConnected) { setMutationsDisabled(false); alert("Could not delete entry: " + String(err)); }
  }
}

async function lockVault() {
  if (!unlocked) return;
  unlocked = false;
  sessionGeneration++;
  loginPending = true;
  setThemeProfile(null);
  store.close();
  selectedId = null;
  if (inactivityTimer) clearTimeout(inactivityTimer);
  renderLocked();
  document.querySelectorAll<HTMLButtonElement>("#unlock-form button").forEach(b => b.disabled = true);
  let message = "";
  try { await invoke("lock_vault"); } catch { message = "Lock cleanup reported a problem. Clipboard cleanup will retry. Close LockSix if locking continues to fail."; }
  finally { loginPending = false; renderLocked(message); }
}

function resetInactivity() {
  if (!unlocked) return;
  if (inactivityTimer) clearTimeout(inactivityTimer);
  inactivityTimer = window.setTimeout(lockVault, AUTO_LOCK_MS);
  if (Date.now() - lastNativeActivity > 5000) {
    lastNativeActivity = Date.now();
    checkNativeSession("session_activity");
  }
}

for (const event of ["pointerdown", "keydown", "mousemove"]) {
  window.addEventListener(event, resetInactivity, { passive: true });
}

// 64 symbols, so each character maps to exactly one byte value modulo 64 with no bias.
function generatePassword(length = 20) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%*-";
  const bytes = new Uint8Array(length);
  let out = "";
  while (out.length < length) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < 256 - (256 % alphabet.length) && out.length < length) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

// Ignore delayed status responses from a previous unlock or profile.
function checkNativeSession(command: "session_activity" | "session_status") {
  const generation = sessionGeneration;
  void invoke<boolean>(command).then(active => {
    if (!active && unlocked && generation === sessionGeneration) void lockVault();
  }).catch(() => { if (unlocked && generation === sessionGeneration) void lockVault(); });
}

// Native expiry remains authoritative even when WebView timers are suspended.
window.setInterval(() => {
  if (unlocked) checkNativeSession("session_status");
}, 5000);
renderLocked();

function importChrome() {
  if (store.pending) return;
  const input = document.createElement("input"); input.type = "file"; input.accept = ".csv,text/csv";
  input.onchange = async () => {
    const generation = sessionGeneration;
    const file = input.files?.[0]; if (!file) return;
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("Choose a CSV smaller than 10 MB.");
      const records = parseChromeCsv(await file.text());
      if (!unlocked || generation !== sessionGeneration) return;
      const keys = new Set(store.payload.entries.map(entryKey));
      let duplicates = 0;
      const now = new Date().toISOString();
      const additions: VaultEntry[] = [];
      for (const record of records) {
        const key = entryKey(record);
        if (keys.has(key)) { duplicates++; continue; } keys.add(key);
        additions.push({...record,id:crypto.randomUUID(),tags:["Chrome import"],created_at:now,updated_at:now,icon:{mode:"suggested"}});
      }
      app.replaceChildren(html`<main class="editor-wrap"><section class="editor-card"><h1>Import Chrome passwords</h1><p>${additions.length} new entries; ${duplicates} exact duplicates skipped.</p><p>Your existing entries will stay in place.</p><div class="import-preview">${additions.map(e=>html`<p><strong>${e.name}</strong> — ${e.username}</p>`)}</div><p>The exported CSV contains readable passwords. Delete it after a successful import if you no longer need it.</p><div class="field-actions"><button id="import-cancel">Cancel</button><button id="import-confirm">Import ${additions.length} entries</button></div><p id="import-status" role="status"></p></section></main>`);
      const confirm = document.querySelector<HTMLButtonElement>("#import-confirm")!;
      const cancel = document.querySelector<HTMLButtonElement>("#import-cancel")!;
      confirm.disabled = additions.length === 0;
      cancel.onclick = () => renderVault();
      confirm.onclick = async () => {
        if (store.pending) return;
        confirm.disabled = true; cancel.disabled = true;
        try {
          // Duplicates are checked again against the latest committed vault.
          await store.update(current => {
            const seen = new Set(current.entries.map(entryKey));
            const fresh = additions.filter(e => {
              const key = entryKey(e);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
            return { entries: [...current.entries, ...fresh] };
          });
          if (!confirm.isConnected) return;
          selectedId = additions[0]?.id ?? selectedId; renderVault();
        } catch(e) {
          if(confirm.isConnected){document.querySelector("#import-status")!.textContent="Import failed: "+String(e);confirm.disabled=false;cancel.disabled=false;}
        }
      };
    } catch(e) { if(unlocked) alert("Could not import: "+String(e)); }
  };
  input.click();
}
