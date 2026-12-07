import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { Model, b64ToBytes, bytesToB64, timezone, type Lang, MAX_COL } from "./engine";

/** Abre un .xlsx/.csv y devuelve un modelo nuevo (o null si se cancela). */
export async function openWorkbook(lang: Lang): Promise<Model | null> {
  const path = await open({
    multiple: false,
    filters: [
      { name: "Hojas de cálculo", extensions: ["xlsx", "csv", "tsv", "txt"] },
    ],
  });
  if (!path || Array.isArray(path)) return null;
  const bytes = b64ToBytes(await invoke<string>("read_user_file", { path }));
  const name = (path.split(/[\\/]/).pop() || "Libro").replace(/\.[^.]+$/, "");
  if (/\.xlsx$/i.test(path)) {
    return Model.fromXlsx(bytes, name, lang, timezone(), lang);
  }
  const text = decodeText(bytes);
  const model = new Model(name, lang, timezone(), lang);
  const rows = parseDelimited(text);
  model.pauseEvaluation();
  rows.forEach((row, i) => {
    row.forEach((v, j) => {
      if (v !== "" && j < MAX_COL) model.setUserInput(0, i + 1, j + 1, v);
    });
  });
  model.resumeEvaluation();
  model.evaluate();
  return model;
}

export async function saveXlsx(model: Model): Promise<string | null> {
  const path = await save({ defaultPath: "libro.xlsx", filters: [{ name: "Excel", extensions: ["xlsx"] }] });
  if (!path) return null;
  const finalPath = /\.xlsx$/i.test(path) ? path : path + ".xlsx";
  await invoke("write_user_file", { path: finalPath, data: bytesToB64(model.toXlsx()) });
  return finalPath;
}

export async function saveCsv(model: Model, sheet: number, bounds: { rows: number; cols: number }, lang: Lang): Promise<string | null> {
  const path = await save({ defaultPath: "hoja.csv", filters: [{ name: "CSV", extensions: ["csv"] }] });
  if (!path) return null;
  const finalPath = /\.csv$/i.test(path) ? path : path + ".csv";
  const sep = lang === "es" ? ";" : ",";
  const lines: string[] = [];
  for (let r = 1; r <= bounds.rows; r++) {
    const cells: string[] = [];
    for (let c = 1; c <= bounds.cols; c++) {
      let v = model.getFormattedCellValue(sheet, r, c);
      if (v.includes(sep) || v.includes('"') || v.includes("\n")) v = '"' + v.replace(/"/g, '""') + '"';
      cells.push(v);
    }
    lines.push(cells.join(sep));
  }
  // BOM para que Excel reconozca UTF-8 (tildes y ñ)
  const bytes = new TextEncoder().encode("﻿" + lines.join("\r\n"));
  await invoke("write_user_file", { path: finalPath, data: bytesToB64(bytes) });
  return finalPath;
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** CSV/TSV con comillas; detecta el separador (tab, ; o ,). */
export function parseDelimited(text: string): string[][] {
  const first = text.split(/\r?\n/, 1)[0] || "";
  const count = (ch: string) => first.split(ch).length - 1;
  const sep = count("\t") > 0 ? "\t" : count(";") >= count(",") && count(";") > 0 ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
    } else if (ch === '"' && cur === "") q = true;
    else if (ch === sep) { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); rows.push(row); row = []; cur = "";
    } else cur += ch;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
