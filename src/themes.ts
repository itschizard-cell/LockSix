// Plain appearance only. Existing decorative preferences remain untouched on disk.
import "./themes.css";
const modes = [["classic", "Light"], ["dark", "Dark"]] as const;
type Appearance = typeof modes[number][0];
let profile: string | null = null;
let current: Appearance = "classic";
const valid = (value: unknown): value is Appearance => value === "classic" || value === "dark";
const key = (name: string) => "securevault-appearance-profile-" + name;

function apply() {
  document.documentElement.dataset.theme = current;
  document.querySelectorAll<HTMLSelectElement>("[data-theme-picker]").forEach(p => p.value = current);
}

export function setThemeProfile(username: string | null) {
  profile = username;
  current = "classic";
  if (profile) {
    try {
      const saved = localStorage.getItem(key(profile));
      if (valid(saved)) current = saved;
      else {
        // Read only the legacy plain color choice; do not load pictures or overwrite saved artwork.
        const old = JSON.parse(localStorage.getItem("securevault-theme-profile-" + profile) ?? "null");
        const legacy = old?.current ?? (profile === "owner" ? localStorage.getItem("securevault-theme") : null);
        if (valid(legacy)) current = legacy;
      }
    } catch { /* Corrupt or inaccessible preferences fall back to light. */ }
  }
  apply();
}

document.addEventListener("change", event => {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement) || !target.matches("[data-theme-picker]") || !profile || !valid(target.value)) return;
  try {
    localStorage.setItem(key(profile), target.value);
    current = target.value;
    apply();
  } catch {
    apply();
    alert("Appearance could not be saved on this device.");
  }
});

export function themePicker() {
  const box = document.createElement("div");
  box.className = "theme-picker";
  const label = document.createElement("label");
  label.textContent = "Appearance";
  const select = document.createElement("select");
  select.dataset.themePicker = "";
  select.setAttribute("aria-label", "Choose light or dark appearance");
  for (const [id, name] of modes) select.add(new Option(name, id));
  select.value = current;
  label.append(select);
  box.append(label);
  return box;
}

setThemeProfile(null);
