import { html } from "./dom";
import { invoke } from "@tauri-apps/api/core";
export type EntryIcon = { mode: "suggested" | "builtin" | "custom" | "website" | "fallback"; builtin?: string; data?: string };
export function iconMarkup(entry: {name: string; website: string; icon?: EntryIcon | null}) {
  const icon = entry.icon;
  let src = "";
  // Legacy suggested/built-in entries display initials without rewriting their stored metadata.
  if ((icon?.mode === "custom" || icon?.mode === "website") && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(icon.data ?? "")) src = icon.data!;
  if (!src) return document.createTextNode(entry.name.slice(0,1).toUpperCase() || "?");
  const image=document.createElement("img"); image.alt=""; image.src=src; return image;
}
async function normalize(blob: Blob) {
  if (blob.size > 2 * 1024 * 1024) throw new Error("Choose an image smaller than 2 MB.");
  const bitmap = await createImageBitmap(blob);
  try {
    if (bitmap.width > 4096 || bitmap.height > 4096) throw new Error("Image dimensions must be at most 4096 × 4096.");
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 96;
    const ctx = canvas.getContext("2d")!;
    const scale = Math.min(96 / bitmap.width, 96 / bitmap.height);
    const w = bitmap.width * scale, h = bitmap.height * scale;
    ctx.drawImage(bitmap, (96-w)/2, (96-h)/2, w, h);
    return canvas.toDataURL("image/png");
  } finally { bitmap.close(); }
}
export function mountIconPicker(container: HTMLElement, initial?: EntryIcon | null) {
  let current: EntryIcon = initial ? {...initial} : {mode:"suggested"};
  let pending = false;
  const name = document.querySelector<HTMLInputElement>("#name")!;
  const website = document.querySelector<HTMLInputElement>("#website")!;
  const save = document.querySelector<HTMLButtonElement>('#entry-form button[type="submit"]')!;
  container.replaceChildren(html`<div class="icon-heading"><span class="entry-icon large" id="icon-preview"></span><div><strong>Entry icon</strong><p id="icon-mode"></p></div></div><p>Use a plain initial or a locally saved image.</p><div class="icon-options"><button type="button" id="use-initial">Use initial</button></div><label>Upload custom image<input id="icon-upload" type="file" accept="image/png,image/jpeg,image/webp" /></label><button type="button" id="fetch-icon">Fetch website icon</button><p class="icon-help">Fetch contacts only the website you enter when you click. Images are saved locally inside your encrypted vault.</p><p id="icon-status" role="status"></p>`);
  const status = container.querySelector<HTMLElement>("#icon-status")!;
  const update = () => {
    if (!container.isConnected) return;
    container.querySelector("#icon-preview")!.replaceChildren(iconMarkup({name:name.value,website:website.value,icon:current}));
    container.querySelector("#icon-mode")!.textContent = ({suggested:"Initial",builtin:"Initial (legacy logo not bundled)",custom:"Custom image",website:"Saved website icon",fallback:"Initial"})[current.mode];

  };
  const busy = (value: boolean) => { pending=value; save.disabled=value; container.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>("button,input,select").forEach(e=>e.disabled=value); update(); };
  container.querySelector("#use-initial")!.addEventListener("click",()=>{current={mode:"fallback"};update();});
  container.querySelector<HTMLInputElement>("#icon-upload")!.onchange=async ev=>{
    const input=ev.target as HTMLInputElement; const file=input.files?.[0]; if(!file)return;
    busy(true); status.textContent="Preparing image…";
    try { if(!["image/png","image/jpeg","image/webp"].includes(file.type)) throw new Error("Use a PNG, JPEG, or WebP image."); const data=await normalize(file); if(container.isConnected){current={mode:"custom",data};status.textContent="Image ready. Save the entry to keep it.";} }
    catch(e){status.textContent=String(e);} finally{input.value="";busy(false);}
  };
  container.querySelector("#fetch-icon")!.addEventListener("click",async()=>{
    busy(true);status.textContent="Fetching website icon…";
    try {
      const bytes = await invoke<number[]>("fetch_website_icon",{website:website.value});
      const data=await normalize(new Blob([new Uint8Array(bytes)]));
      if(container.isConnected){current={mode:"website",data};status.textContent="Icon cached. Save the entry to keep it.";}
    } catch(e){status.textContent=String(e);} finally{busy(false);}
  });
  name.addEventListener("input",update);website.addEventListener("input",update);update();
  return {value:()=>current};
}
