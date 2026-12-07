import { invoke } from "@tauri-apps/api/core";

export interface Settings {
  theme?: "dark" | "light";
  opacity?: number;
  zoom?: number;
  lang?: "es" | "en";
  toolbarCollapsed?: boolean;
  sheet?: number;
}

export interface Saved {
  workbook: string; // base64
  settings: Settings;
}

export async function loadState(): Promise<Saved | null> {
  try {
    const s = await invoke<{ workbook: string; settings: string } | null>("load_state");
    if (!s) return null;
    let settings: Settings = {};
    try { settings = JSON.parse(s.settings); } catch { /* ajustes corruptos: por defecto */ }
    return { workbook: s.workbook, settings };
  } catch (err) {
    console.error("No se pudo cargar el estado:", err);
    return null;
  }
}

export async function saveState(workbook: string, settings: Settings): Promise<void> {
  await invoke("save_state", { state: { workbook, settings: JSON.stringify(settings) } });
}
