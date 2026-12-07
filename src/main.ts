import "./styles/main.css";

import { initEngine, newModel, Model, b64ToBytes, bytesToB64, MAX_ROW, MAX_COL, CELL_NUMBER, type Lang } from "./lib/engine";
import { Grid } from "./lib/grid";
import { loadState, saveState, type Settings } from "./lib/storage";
import { openWorkbook, saveXlsx, saveCsv } from "./lib/files";
import { ThemeManager } from "./components/theme-manager";
import { OpacityControl } from "./components/opacity-control";
import { ClickThrough } from "./components/click-through";
import { ToolbarToggle } from "./components/toolbar-toggle";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

class App {
  private model!: Model;
  private grid = new Grid();
  private theme = new ThemeManager();
  private opacity = new OpacityControl();
  private clickThrough = new ClickThrough();
  private toolbarToggle = new ToolbarToggle();
  private lang: Lang = "es";
  private dirty = false;
  private saving = false;

  async start(): Promise<void> {
    await initEngine();
    const saved = await loadState();
    const st: Settings = saved?.settings ?? {};
    this.lang = st.lang === "en" ? "en" : "es";

    let model: Model | null = null;
    if (saved?.workbook) {
      try { model = Model.fromBytes(b64ToBytes(saved.workbook), this.lang); } catch (err) { console.error("Libro guardado ilegible:", err); }
    }
    this.model = model ?? newModel(this.lang);
    const sheets = this.model.getWorksheetsProperties().length;
    this.grid.setModel(this.model, Math.min(st.sheet ?? 0, sheets - 1));

    if (st.theme) this.theme.setTheme(st.theme);
    this.grid.setDark(this.theme.getTheme() === "dark");
    if (st.opacity !== undefined) { this.opacity.setOpacity(st.opacity); this.applyOpacity(st.opacity); }
    if (st.zoom) this.grid.setZoom(st.zoom);
    if (st.toolbarCollapsed) $("btn-toggle-toolbar").click();
    this.updateLangButton();
    this.updateZoomLabel();

    this.grid.onChange(() => { this.dirty = true; this.renderTabs(); this.updateStats(); });
    this.grid.onSelection(() => { this.updateToolbarState(); this.updateStats(); });
    this.grid.contextMenuHandler = (x, y, area) => this.showCellMenu(x, y, area);
    this.theme.onChange((t) => { this.grid.setDark(t === "dark"); this.dirty = true; });
    this.opacity.onChange((o) => { this.applyOpacity(o); this.dirty = true; });
    this.clickThrough.onChange((a) => this.applyClickThrough(a));
    $("btn-toggle-toolbar").addEventListener("click", () => { this.dirty = true; });

    this.setupToolbar();
    this.setupFileMenu();
    this.setupTabs();
    this.setupShortcuts();
    await this.setupWindow();

    this.renderTabs();
    this.updateToolbarState();
    this.updateStats();
    this.grid.focus();

    setInterval(() => { if (this.dirty) this.save(); }, 3000);
    document.addEventListener("visibilitychange", () => { if (document.hidden && this.dirty) this.save(); });
  }

  // ───────── Persistencia ─────────

  private settings(): Settings {
    return {
      theme: this.theme.getTheme(),
      opacity: this.opacity.getOpacity(),
      zoom: this.grid.zoom,
      lang: this.lang,
      toolbarCollapsed: this.toolbarToggle.isCollapsed(),
      sheet: this.grid.sheet,
    };
  }

  private async save(): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    this.dirty = false;
    try {
      await saveState(bytesToB64(this.model.toBytes()), this.settings());
    } catch (err) {
      console.error("Error al guardar:", err);
      this.dirty = true;
    } finally {
      this.saving = false;
    }
  }

  private async saveAndExit(): Promise<void> {
    if (this.grid.editing) this.grid.commitEdit(0, 0, false);
    this.dirty = true;
    this.saving = false;
    await this.save();
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("exit_app");
  }

  private setModel(model: Model): void {
    this.model = model;
    this.grid.setModel(model, 0);
    this.dirty = true;
    this.renderTabs();
    this.updateToolbarState();
    this.updateStats();
  }

  // ───────── Ventana ─────────

  private applyOpacity(o: number): void {
    $("app").style.opacity = String(o);
  }

  private async applyClickThrough(active: boolean): Promise<void> {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setIgnoreCursorEvents(active);
    } catch (err) {
      console.error(err);
    }
  }

  private async setupWindow(): Promise<void> {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const { listen } = await import("@tauri-apps/api/event");
    const win = getCurrentWindow();

    $("titlebar").addEventListener("mousedown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("#window-controls")) return;
      win.startDragging().catch(() => {});
    });
    $("btn-close").addEventListener("click", () => this.saveAndExit());
    $("btn-minimize").addEventListener("click", async () => { await this.save(); await win.hide(); });

    await listen("clickthrough-off", () => {
      if (this.clickThrough.isActive()) this.clickThrough.toggle();
    });
    await listen("save-and-exit", () => this.saveAndExit());
    await listen("tauri://focus", () => { if (!this.grid.editing) this.grid.focus(); });
  }

  // ───────── Barra de herramientas ─────────

  private activeStyle(): any {
    try { return this.model.getCellStyle(this.grid.sheet, this.grid.sel.ar, this.grid.sel.ac).style; } catch { return null; }
  }

  private setStyle(path: string, value: string): void {
    if (this.grid.editing) this.grid.commitEdit(0, 0);
    const s = this.grid.sel;
    // Filas/columnas completas: limitamos al área usada para no tocar millones de celdas
    const area = this.grid.area();
    if (s.r2 === MAX_ROW || s.c2 === MAX_COL) {
      const b = this.grid.usedBounds();
      area.height = Math.max(1, Math.min(area.height, b.rows - s.r1 + 1));
      area.width = Math.max(1, Math.min(area.width, b.cols - s.c1 + 1));
    }
    try {
      this.model.updateRangeStyle(area, path, value);
      this.grid.changed();
      this.updateToolbarState();
    } catch (err) {
      console.error("Estilo no aplicado:", path, value, err);
    }
  }

  private toggleFont(key: "b" | "i" | "u"): void {
    const st = this.activeStyle();
    this.setStyle(`font.${key}`, String(!st?.font?.[key]));
  }

  private changeDecimals(delta: number): void {
    let fmt: string = this.activeStyle()?.num_fmt || "general";
    if (fmt === "general") fmt = delta > 0 ? "0.0" : "0";
    else {
      const idx = fmt.lastIndexOf("0");
      if (delta > 0) {
        fmt = fmt.includes(".") ? fmt.replace(/\.(0+)/, (_, z) => "." + z + "0") : fmt.slice(0, idx + 1) + ".0" + fmt.slice(idx + 1);
      } else if (fmt.includes(".")) {
        fmt = fmt.replace(/\.(0+)/, (_, z) => (z.length > 1 ? "." + z.slice(1) : ""));
      }
    }
    this.setStyle("num_fmt", fmt);
  }

  private setupToolbar(): void {
    document.querySelectorAll<HTMLButtonElement>("#toolbar [data-cmd]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault()); // no robar el foco
      btn.addEventListener("click", () => {
        switch (btn.dataset.cmd) {
          case "undo": this.grid.undo(); break;
          case "redo": this.grid.redo(); break;
          case "bold": this.toggleFont("b"); break;
          case "italic": this.toggleFont("i"); break;
          case "underline": this.toggleFont("u"); break;
          case "align-left": this.setStyle("alignment.horizontal", "left"); break;
          case "align-center": this.setStyle("alignment.horizontal", "center"); break;
          case "align-right": this.setStyle("alignment.horizontal", "right"); break;
          case "dec-more": this.changeDecimals(1); break;
          case "dec-less": this.changeDecimals(-1); break;
          case "zoom-in": this.zoomBy(0.1); break;
          case "zoom-out": this.zoomBy(-0.1); break;
        }
        this.grid.focus();
      });
    });

    $("toolbar").addEventListener("wheel", (e) => {
      $("toolbar").scrollLeft += e.deltaY || e.deltaX;
    }, { passive: true });

    const numfmt = $<HTMLSelectElement>("numfmt-select");
    numfmt.addEventListener("change", () => { this.setStyle("num_fmt", numfmt.value); this.grid.focus(); });

    const pickers: Array<[string, string, string]> = [["btn-fill", "fill-picker", "fill.color"], ["btn-color", "color-picker", "font.color"]];
    for (const [btnId, pickId, path] of pickers) {
      const btn = $(btnId), picker = $(pickId);
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        document.querySelectorAll(".color-picker").forEach((p) => p !== picker && p.classList.add("hidden"));
        const r = btn.getBoundingClientRect();
        picker.style.left = Math.max(2, Math.min(r.left, window.innerWidth - 146)) + "px";
        picker.style.top = r.bottom + 2 + "px";
        picker.classList.toggle("hidden");
      });
      picker.querySelectorAll<HTMLButtonElement>("[data-color]").forEach((sw) => {
        sw.addEventListener("mousedown", (e) => e.preventDefault());
        sw.addEventListener("click", (e) => {
          e.stopPropagation();
          picker.classList.add("hidden");
          this.setStyle(path, sw.dataset.color || "");
          this.grid.focus();
        });
      });
    }
    document.addEventListener("click", () => document.querySelectorAll(".color-picker").forEach((p) => p.classList.add("hidden")));

    $("btn-lang").addEventListener("click", () => {
      if (this.grid.editing) this.grid.commitEdit(0, 0);
      this.lang = this.lang === "es" ? "en" : "es";
      this.model.setLanguage(this.lang);
      this.model.setLocale(this.lang);
      this.updateLangButton();
      this.grid.changed();
      this.grid.focus();
    });
  }

  private updateLangButton(): void {
    const b = $("btn-lang");
    b.textContent = this.lang.toUpperCase();
    b.title = this.lang === "es"
      ? "Fórmulas en español: =SUMA(A1;B1). Clic para inglés"
      : "Formulas in English: =SUM(A1,B1). Clic para español";
  }

  private zoomBy(d: number): void {
    this.grid.setZoom(this.grid.zoom + d);
    this.updateZoomLabel();
    this.dirty = true;
  }

  private updateZoomLabel(): void {
    $("zoom-level").textContent = Math.round(this.grid.zoom * 100) + "%";
  }

  private updateToolbarState(): void {
    const st = this.activeStyle();
    const set = (cmd: string, on: boolean) => document.querySelector(`[data-cmd="${cmd}"]`)?.classList.toggle("active", on);
    set("bold", !!st?.font?.b);
    set("italic", !!st?.font?.i);
    set("underline", !!st?.font?.u);
    const h = st?.alignment?.horizontal;
    set("align-left", h === "left");
    set("align-center", h === "center");
    set("align-right", h === "right");
    const sel = $<HTMLSelectElement>("numfmt-select");
    const fmt = st?.num_fmt || "general";
    const opt = Array.from(sel.options).find((o) => o.value === fmt);
    if (opt) sel.value = fmt;
    else {
      let custom = sel.querySelector<HTMLOptionElement>("option[data-custom]");
      if (!custom) { custom = document.createElement("option"); custom.dataset.custom = "1"; sel.appendChild(custom); }
      custom.value = fmt;
      custom.textContent = "Personalizado";
      sel.value = fmt;
    }
    this.updateZoomLabel();
  }

  // ───────── Archivo ─────────

  private setupFileMenu(): void {
    const btn = $("btn-file"), dd = $("file-dropdown");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const r = btn.getBoundingClientRect();
      dd.style.top = r.bottom + 2 + "px";
      dd.style.left = Math.max(2, Math.min(r.left, window.innerWidth - 220)) + "px";
      dd.classList.toggle("visible");
    });
    document.addEventListener("click", () => dd.classList.remove("visible"));
    dd.querySelectorAll<HTMLButtonElement>("[data-file]").forEach((b) => {
      b.addEventListener("click", async (e) => {
        e.stopPropagation();
        dd.classList.remove("visible");
        await this.fileAction(b.dataset.file!);
      });
    });
  }

  private async fileAction(action: string): Promise<void> {
    if (this.grid.editing) this.grid.commitEdit(0, 0);
    try {
      if (action === "open") {
        const m = await openWorkbook(this.lang);
        if (m) this.setModel(m);
      } else if (action === "save-xlsx") {
        await saveXlsx(this.model);
      } else if (action === "save-csv") {
        await saveCsv(this.model, this.grid.sheet, this.grid.usedBounds(), this.lang);
      } else if (action === "new") {
        if (confirm("¿Empezar un libro nuevo? El actual se perderá si no lo guardaste como .xlsx.")) this.setModel(newModel(this.lang));
      }
    } catch (err) {
      console.error(err);
      alert("No se pudo completar la operación:\n" + err);
    }
    this.grid.focus();
  }

  // ───────── Pestañas de hojas ─────────

  private setupTabs(): void {
    $("btn-add-sheet").addEventListener("click", () => {
      this.model.newSheet();
      const n = this.model.getWorksheetsProperties().length;
      this.grid.setSheet(n - 1);
      this.grid.changed();
      this.grid.focus();
    });
  }

  private renderTabs(): void {
    const box = $("sheet-tabs");
    const props = this.model.getWorksheetsProperties();
    box.innerHTML = "";
    props.forEach((p, i) => {
      if (p.state !== "visible") return;
      const t = document.createElement("div");
      t.className = "sheet-tab" + (i === this.grid.sheet ? " active" : "");
      t.textContent = p.name;
      t.title = "Doble clic para renombrar · clic derecho para más opciones";
      t.addEventListener("click", () => {
        if (i !== this.grid.sheet) { this.grid.setSheet(i); this.renderTabs(); this.dirty = true; this.updateStats(); }
        this.grid.focus();
      });
      t.addEventListener("dblclick", () => this.renameTab(t, i, p.name));
      t.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showMenu(e.clientX, e.clientY, [
          ["Renombrar", () => this.renameTab(t, i, p.name)],
          ["Duplicar", () => { this.model.duplicateSheet(i); this.grid.changed(); }],
          ["Eliminar hoja", () => {
            if (props.length <= 1) return;
            if (!confirm(`¿Eliminar la hoja "${p.name}"?`)) return;
            this.model.deleteSheet(i);
            this.grid.setSheet(Math.max(0, i - 1));
            this.grid.changed();
          }],
        ]);
      });
      box.appendChild(t);
      if (i === this.grid.sheet) t.scrollIntoView({ inline: "nearest" });
    });
  }

  private renameTab(tab: HTMLElement, idx: number, current: string): void {
    const input = document.createElement("input");
    input.value = current;
    tab.textContent = "";
    tab.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (ok && name && name !== current) {
        try { this.model.renameSheet(idx, name); this.grid.changed(); } catch (err) { alert("Nombre de hoja no válido: " + err); }
      }
      this.renderTabs();
      this.grid.focus();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  }

  // ───────── Menú contextual ─────────

  private showMenu(x: number, y: number, items: Array<[string, () => void, string?] | "-">): void {
    const menu = $("context-menu");
    menu.innerHTML = "";
    for (const it of items) {
      if (it === "-") { menu.appendChild(document.createElement("hr")); continue; }
      const [label, fn, shortcut] = it;
      const b = document.createElement("button");
      b.textContent = label;
      if (shortcut) { const s = document.createElement("span"); s.className = "shortcut"; s.textContent = shortcut; b.appendChild(s); }
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => { menu.classList.add("hidden"); fn(); this.grid.focus(); });
      menu.appendChild(b);
    }
    menu.classList.remove("hidden");
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(0, Math.min(x, window.innerWidth - r.width - 4)) + "px";
    menu.style.top = Math.max(0, Math.min(y, window.innerHeight - r.height - 4)) + "px";
    const close = (e: MouseEvent) => {
      if (!menu.contains(e.target as Node)) { menu.classList.add("hidden"); document.removeEventListener("mousedown", close); }
    };
    setTimeout(() => document.addEventListener("mousedown", close), 0);
  }

  private showCellMenu(x: number, y: number, area: "cell" | "row" | "col"): void {
    const g = this.grid;
    const s = g.sel;
    const sh = () => g.sheet;
    const nRows = s.r2 - s.r1 + 1, nCols = s.c2 - s.c1 + 1;
    const items: Array<[string, () => void, string?] | "-"> = [
      ["Cortar", () => { g.focus(); document.execCommand("cut"); }, "Ctrl+X"],
      ["Copiar", () => { g.focus(); document.execCommand("copy"); }, "Ctrl+C"],
      ["Pegar", () => this.pasteFromMenu(), "Ctrl+V"],
      "-",
    ];
    if (area !== "col") {
      items.push([`Insertar ${nRows > 1 && nRows < MAX_ROW ? nRows + " filas" : "fila"} arriba`, () => { this.model.insertRows(sh(), s.r1, Math.min(nRows, 1000)); g.changed(); }]);
      items.push([`Eliminar ${nRows > 1 ? "filas" : "fila"}`, () => { this.model.deleteRows(sh(), s.r1, Math.min(nRows, 100000)); g.changed(); }]);
    }
    if (area !== "row") {
      items.push([`Insertar ${nCols > 1 && nCols < MAX_COL ? nCols + " columnas" : "columna"} a la izquierda`, () => { this.model.insertColumns(sh(), s.c1, Math.min(nCols, 100)); g.changed(); }]);
      items.push([`Eliminar ${nCols > 1 ? "columnas" : "columna"}`, () => { this.model.deleteColumns(sh(), s.c1, Math.min(nCols, 1000)); g.changed(); }]);
    }
    if (area === "col") items.push(["Autoajustar ancho", () => { for (let c = s.c1; c <= Math.min(s.c2, s.c1 + 50); c++) g.autoFitColumn(c); }]);
    items.push("-");
    items.push(["Borrar contenido", () => { this.model.rangeClearContents(sh(), s.r1, s.c1, s.r2, s.c2); g.changed(); }, "Supr"]);
    items.push(["Borrar formato", () => { this.model.rangeClearFormatting(sh(), s.r1, s.c1, s.r2, s.c2); g.changed(); }]);
    this.showMenu(x, y, items);
  }

  private async pasteFromMenu(): Promise<void> {
    let text = "";
    try { text = await navigator.clipboard.readText(); } catch { /* sin permiso: usamos el portapapeles interno */ }
    if (!text) {
      const internal = (this.grid as any).clip;
      if (internal) text = internal.text;
    }
    if (text) this.grid.pasteText(text);
  }

  // ───────── Atajos ─────────

  private setupShortcuts(): void {
    document.addEventListener("keydown", (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl || e.altKey) return;
      const k = e.key.toLowerCase();
      const inField = document.activeElement?.id === "formula-input" || document.activeElement?.id === "name-box";
      if (k === "o") { e.preventDefault(); this.fileAction("open"); return; }
      if (k === "g") { e.preventDefault(); this.fileAction("save-xlsx"); return; }
      if (k === "+" || k === "=") { e.preventDefault(); this.zoomBy(0.1); return; }
      if (k === "-") { e.preventDefault(); this.zoomBy(-0.1); return; }
      if (k === "0") { e.preventDefault(); this.grid.setZoom(1); this.updateZoomLabel(); this.dirty = true; return; }
      if (this.grid.editing || inField || e.shiftKey) return;
      // Negrita / cursiva / subrayado: atajos de Excel en inglés y en español
      if (k === "b" || k === "n") { e.preventDefault(); this.toggleFont("b"); }
      else if (k === "i" || k === "k") { e.preventDefault(); this.toggleFont("i"); }
      else if (k === "u" || k === "s") { e.preventDefault(); this.toggleFont("u"); }
    });
    document.addEventListener("contextmenu", (e) => {
      if (!(e.target as HTMLElement).closest("input, textarea")) e.preventDefault();
    });
  }

  // ───────── Estadísticas de la selección ─────────

  private updateStats(): void {
    const el = $("sel-stats");
    const g = this.grid, s = g.sel;
    if (s.r1 === s.r2 && s.c1 === s.c2) { el.textContent = ""; return; }
    let sum = 0, nums = 0, count = 0;
    const lastC = Math.min(s.c2, s.c1 + 500);
    for (let c = s.c1; c <= lastC; c++) {
      const rows = this.model.getRowsWithData(g.sheet, c);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r < s.r1 || r > s.r2) continue;
        count++;
        if (this.model.getCellType(g.sheet, r, c) === CELL_NUMBER) {
          const v = parseLocaleNumber(this.model.getFormattedCellValue(g.sheet, r, c), this.lang);
          if (v !== null) { sum += v; nums++; }
        }
      }
    }
    if (!count) { el.textContent = ""; return; }
    const fmt = (n: number) => n.toLocaleString(this.lang === "es" ? "es-ES" : "en-US", { maximumFractionDigits: 4 });
    el.textContent = nums
      ? `Suma: ${fmt(sum)}   Promedio: ${fmt(sum / nums)}   Recuento: ${count}`
      : `Recuento: ${count}`;
  }
}

/** Convierte un valor mostrado ("1.234,50 €", "15%") a número. */
function parseLocaleNumber(text: string, lang: Lang): number | null {
  let t = text.trim();
  const pct = t.endsWith("%");
  const neg = /^\(.*\)$/.test(t) || t.includes("-");
  t = t.replace(/[^\d.,]/g, "");
  if (!t) return null;
  if (lang === "es") t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(/,/g, "");
  let v = parseFloat(t);
  if (isNaN(v)) return null;
  if (neg) v = -v;
  return pct ? v / 100 : v;
}

document.addEventListener("DOMContentLoaded", () => {
  new App().start().catch((err) => {
    console.error(err);
    document.body.insertAdjacentHTML("beforeend", `<pre style="color:#f38ba8;padding:8px">Error al iniciar: ${String(err)}</pre>`);
  });
});
