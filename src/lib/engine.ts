import init, { Model } from "@ironcalc/wasm-xlsx";
import wasmUrl from "@ironcalc/wasm-xlsx/wasm_bg.wasm?url";

export { Model };

export const MAX_ROW = 1048576;
export const MAX_COL = 16384;

// Tipos de celda de IronCalc
export const CELL_NUMBER = 1;
export const CELL_TEXT = 2;
export const CELL_BOOL = 4;
export const CELL_ERROR = 16;

export type Lang = "es" | "en";

export async function initEngine(): Promise<void> {
  await init({ module_or_path: wasmUrl });
}

export function timezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function newModel(lang: Lang): Model {
  return new Model("Libro1", lang, timezone(), lang);
}

export function colName(col: number): string {
  let s = "";
  let c = col;
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s;
}

export function cellName(row: number, col: number): string {
  return colName(col) + row;
}

/** "B7" -> {row:7,col:2}; acepta $ y minúsculas. */
export function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^\s*\$?([a-zA-Z]{1,3})\$?(\d{1,7})\s*$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = parseInt(m[2], 10);
  if (row < 1 || row > MAX_ROW || col < 1 || col > MAX_COL) return null;
  return { row, col };
}

export function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(s);
}

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
