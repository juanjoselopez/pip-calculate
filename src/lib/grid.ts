import type { Model } from "./engine";
import {
  MAX_ROW, MAX_COL, CELL_NUMBER, CELL_TEXT, CELL_BOOL, CELL_ERROR,
  colName, cellName, parseCellRef,
} from "./engine";

export interface Selection {
  ar: number; ac: number; // celda activa
  r1: number; c1: number; r2: number; c2: number; // rango normalizado
}

interface InternalClip {
  sheet: number;
  range: [number, number, number, number];
  data: any;
  text: string;
  cut: boolean;
}

type DragMode =
  | { kind: "none" }
  | { kind: "select"; anchorR: number; anchorC: number }
  | { kind: "rows"; anchor: number }
  | { kind: "cols"; anchor: number }
  | { kind: "resize-col"; col: number; startX: number; startW: number }
  | { kind: "resize-row"; row: number; startY: number; startH: number }
  | { kind: "fill"; targetR: number; targetC: number }
  | { kind: "point"; anchorR: number; anchorC: number };

const BASE = 0.8; // escala base: las celdas por defecto de IronCalc (90x25) quedan en 72x20
const OPERATORS = "=(;,+-*/^&<>:";

/** Rejilla de hoja de cálculo dibujada en <canvas>: solo pinta las celdas visibles. */
export class Grid {
  model!: Model;
  sheet = 0;
  sel: Selection = { ar: 1, ac: 1, r1: 1, c1: 1, r2: 1, c2: 1 };
  top = 1;
  left = 1;
  zoom = 1;

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private container: HTMLElement;
  private editor: HTMLTextAreaElement;
  private formulaInput: HTMLInputElement;
  private nameBox: HTMLInputElement;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private pending = false;
  private drag: DragMode = { kind: "none" };
  private autoScrollTimer: number | null = null;
  private lastMouse = { x: 0, y: 0 };

  // Edición
  editing = false;
  private editMode: "enter" | "edit" = "enter";
  private editSource: "cell" | "bar" = "cell";
  private editRow = 1;
  private editCol = 1;
  private pointSpan: { start: number; end: number } | null = null;

  private clip: InternalClip | null = null;
  private dark = true;

  private changeListeners: Array<() => void> = [];
  private selectionListeners: Array<() => void> = [];
  contextMenuHandler: ((x: number, y: number, area: "cell" | "row" | "col") => void) | null = null;

  constructor() {
    this.canvas = document.getElementById("grid-canvas") as HTMLCanvasElement;
    this.ctx = this.canvas.getContext("2d", { alpha: true })!;
    this.container = document.getElementById("grid-container")!;
    this.editor = document.getElementById("cell-editor") as HTMLTextAreaElement;
    this.formulaInput = document.getElementById("formula-input") as HTMLInputElement;
    this.nameBox = document.getElementById("name-box") as HTMLInputElement;

    this.editor.classList.remove("hidden");
    this.setIdleEditor();

    new ResizeObserver(() => this.resize()).observe(this.container);
    this.canvas.addEventListener("mousedown", (e) => this.onMouseDown(e));
    this.canvas.addEventListener("dblclick", (e) => this.onDblClick(e));
    this.canvas.addEventListener("mousemove", (e) => this.onHover(e));
    this.canvas.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.canvas.addEventListener("contextmenu", (e) => this.onContextMenu(e));
    window.addEventListener("mousemove", (e) => this.onMouseMove(e));
    window.addEventListener("mouseup", () => this.onMouseUp());

    this.editor.addEventListener("keydown", (e) => this.onEditorKey(e));
    this.editor.addEventListener("input", () => this.onEditorInput());
    this.editor.addEventListener("copy", (e) => this.onCopy(e, false));
    this.editor.addEventListener("cut", (e) => this.onCopy(e, true));
    this.editor.addEventListener("paste", (e) => this.onPaste(e));
    this.editor.addEventListener("blur", () => {
      // Si el foco se va a otro sitio que no es la barra de fórmulas, confirmamos la edición.
      setTimeout(() => {
        const a = document.activeElement;
        if (this.editing && this.editSource === "cell" && a !== this.editor && a !== this.formulaInput) {
          this.commitEdit(0, 0);
        }
      }, 0);
    });

    this.formulaInput.addEventListener("focus", () => this.beginBarEdit());
    this.formulaInput.addEventListener("input", () => this.onBarInput());
    this.formulaInput.addEventListener("keydown", (e) => this.onBarKey(e));
    this.formulaInput.addEventListener("blur", () => {
      setTimeout(() => {
        const a = document.activeElement;
        if (this.editing && this.editSource === "bar" && a !== this.formulaInput && a !== this.editor) {
          this.commitEdit(0, 0, false);
        }
      }, 0);
    });

    this.nameBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.goTo(this.nameBox.value);
        this.focus();
      } else if (e.key === "Escape") {
        this.updateFormulaBar();
        this.focus();
      }
    });
    this.nameBox.addEventListener("focus", () => this.nameBox.select());
  }

  // ───────────────────────── API pública ─────────────────────────

  setModel(model: Model, sheet = 0): void {
    this.model = model;
    this.sheet = sheet;
    this.clip = null;
    this.selectCell(1, 1);
    this.top = 1;
    this.left = 1;
    this.render();
  }

  setDark(dark: boolean): void {
    this.dark = dark;
    this.render();
  }

  setZoom(z: number): void {
    this.zoom = Math.min(2, Math.max(0.5, Math.round(z * 10) / 10));
    this.positionEditor();
    this.render();
  }

  setSheet(sheet: number): void {
    if (this.editing) this.commitEdit(0, 0);
    this.sheet = sheet;
    this.top = 1;
    this.left = 1;
    this.selectCell(1, 1);
    this.render();
  }

  onChange(fn: () => void): void { this.changeListeners.push(fn); }
  onSelection(fn: () => void): void { this.selectionListeners.push(fn); }

  focus(): void {
    this.editor.focus({ preventScroll: true });
  }

  /** Avisa de que el modelo cambió (para guardar y refrescar). */
  changed(): void {
    this.changeListeners.forEach((f) => f());
    this.updateFormulaBar();
    this.render();
  }

  render(): void {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.draw();
    });
  }

  area() {
    const s = this.sel;
    return { sheet: this.sheet, row: s.r1, column: s.c1, width: s.c2 - s.c1 + 1, height: s.r2 - s.r1 + 1 };
  }

  /** Sincroniza la selección con el modelo (necesario para copiar/pegar/autorrellenar). */
  syncModelSelection(): void {
    const s = this.sel;
    this.model.setSelectedSheet(this.sheet);
    this.model.setSelectedCell(s.ar, s.ac);
    this.model.setSelectedRange(s.r1, s.c1, s.r2, s.c2);
  }

  selectCell(r: number, c: number): void {
    this.setSelection(r, c, r, c, r, c);
  }

  setSelection(ar: number, ac: number, r1: number, c1: number, r2: number, c2: number): void {
    const clampR = (v: number) => Math.min(MAX_ROW, Math.max(1, v));
    const clampC = (v: number) => Math.min(MAX_COL, Math.max(1, v));
    this.sel = {
      ar: clampR(ar), ac: clampC(ac),
      r1: clampR(Math.min(r1, r2)), c1: clampC(Math.min(c1, c2)),
      r2: clampR(Math.max(r1, r2)), c2: clampC(Math.max(c1, c2)),
    };
    this.updateFormulaBar();
    this.selectionListeners.forEach((f) => f());
    this.render();
  }

  goTo(ref: string): void {
    const parts = ref.split(":");
    const a = parseCellRef(parts[0]);
    if (!a) return;
    const b = parts[1] ? parseCellRef(parts[1]) : null;
    if (b) this.setSelection(a.row, a.col, a.row, a.col, b.row, b.col);
    else this.selectCell(a.row, a.col);
    this.scrollIntoView(a.row, a.col);
  }

  // ───────────────────────── Geometría ─────────────────────────

  private get hdrW(): number { return Math.round(38 * this.zoom); }
  private get hdrH(): number { return Math.round(18 * this.zoom); }

  colW(c: number): number {
    return Math.round(this.model.getColumnWidth(this.sheet, c) * BASE * this.zoom);
  }
  rowH(r: number): number {
    return Math.round(this.model.getRowHeight(this.sheet, r) * BASE * this.zoom);
  }

  private colX(c: number): number | null {
    let x = this.hdrW;
    if (c < this.left) return null;
    for (let i = this.left; i < c; i++) {
      x += this.colW(i);
      if (x > this.width) return null;
    }
    return x;
  }
  private rowY(r: number): number | null {
    let y = this.hdrH;
    if (r < this.top) return null;
    for (let i = this.top; i < r; i++) {
      y += this.rowH(i);
      if (y > this.height) return null;
    }
    return y;
  }

  private hit(x: number, y: number): { row: number; col: number } {
    let col = this.left;
    let cx = this.hdrW;
    if (x >= this.hdrW) {
      while (col < MAX_COL) {
        const w = this.colW(col);
        if (x < cx + w) break;
        cx += w;
        col++;
      }
    } else col = Math.max(1, this.left - 1);
    let row = this.top;
    let cy = this.hdrH;
    if (y >= this.hdrH) {
      while (row < MAX_ROW) {
        const h = this.rowH(row);
        if (y < cy + h) break;
        cy += h;
        row++;
      }
    } else row = Math.max(1, this.top - 1);
    return { row, col };
  }

  private visibleRows(): number {
    let y = this.hdrH, n = 0, r = this.top;
    while (y < this.height && r <= MAX_ROW) { y += this.rowH(r++); n++; }
    return n;
  }
  private visibleCols(): number {
    let x = this.hdrW, n = 0, c = this.left;
    while (x < this.width && c <= MAX_COL) { x += this.colW(c++); n++; }
    return n;
  }

  scrollIntoView(r: number, c: number): void {
    if (r < this.top) this.top = r;
    else {
      while (true) {
        const y = this.rowY(r);
        if (y !== null && y + this.rowH(r) <= this.height) break;
        if (this.top >= r) break;
        this.top++;
      }
    }
    if (c < this.left) this.left = c;
    else {
      while (true) {
        const x = this.colX(c);
        if (x !== null && x + this.colW(c) <= this.width) break;
        if (this.left >= c) break;
        this.left++;
      }
    }
    this.positionEditor();
    this.render();
  }

  private resize(): void {
    const rect = this.container.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.canvas.style.width = rect.width + "px";
    this.canvas.style.height = rect.height + "px";
    this.positionEditor();
    if (this.model) this.draw();
  }

  // ───────────────────────── Dibujo ─────────────────────────

  private colors() {
    return this.dark
      ? { bg: "#1e1e2e", grid: "#363849", hdr: "#181825", hdrSel: "#2b3550", hdrText: "#a6adc8",
          hdrTextSel: "#89b4fa", text: "#cdd6f4", sel: "rgba(137,180,250,0.16)", accent: "#89b4fa", err: "#f38ba8" }
      : { bg: "#ffffff", grid: "#e1e3e8", hdr: "#f3f4f6", hdrSel: "#d6e4fa", hdrText: "#555",
          hdrTextSel: "#1d5bbf", text: "#1a1a1a", sel: "rgba(47,111,208,0.12)", accent: "#2f6fd0", err: "#c62828" };
  }

  private resolve(color: any): string | null {
    if (color === undefined || color === null || color === "") return null;
    try { return this.model.resolveColor(color); } catch { return typeof color === "string" ? color : null; }
  }

  private draw(): void {
    if (!this.model) return;
    const ctx = this.ctx;
    const C = this.colors();
    const W = this.width, H = this.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, H);

    // Columnas y filas visibles
    const cols: { c: number; x: number; w: number }[] = [];
    for (let c = this.left, x = this.hdrW; x < W && c <= MAX_COL; c++) {
      const w = this.colW(c);
      cols.push({ c, x, w });
      x += w;
    }
    const rows: { r: number; y: number; h: number }[] = [];
    for (let r = this.top, y = this.hdrH; y < H && r <= MAX_ROW; r++) {
      const h = this.rowH(r);
      rows.push({ r, y, h });
      y += h;
    }

    // Valores visibles (+ unas columnas extra a la derecha para el desbordamiento de texto)
    const vals: string[][] = [];
    const types: number[][] = [];
    for (const { r } of rows) {
      const vr: string[] = [], tr: number[] = [];
      for (const { c } of cols) {
        vr.push(this.model.getFormattedCellValue(this.sheet, r, c));
        tr.push(this.model.getCellType(this.sheet, r, c));
      }
      vals.push(vr);
      types.push(tr);
    }

    // Rellenos
    const styles: any[][] = [];
    for (let i = 0; i < rows.length; i++) {
      const sr: any[] = [];
      for (let j = 0; j < cols.length; j++) {
        let st: any = null;
        try { st = this.model.getCellStyle(this.sheet, rows[i].r, cols[j].c).style; } catch { /* vacía */ }
        sr.push(st);
        const fill = st ? this.resolve(st.fill?.color) : null;
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fillRect(cols[j].x, rows[i].y, cols[j].w, rows[i].h);
        }
      }
      styles.push(sr);
    }

    // Líneas de rejilla
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const { x, w } of cols) { const xx = Math.floor(x + w) + 0.5; ctx.moveTo(xx, this.hdrH); ctx.lineTo(xx, H); }
    for (const { y, h } of rows) { const yy = Math.floor(y + h) + 0.5; ctx.moveTo(this.hdrW, yy); ctx.lineTo(W, yy); }
    ctx.stroke();

    // Texto
    const basePx = 11 * this.zoom;
    const pad = 3 * this.zoom;
    ctx.textBaseline = "middle";
    for (let i = 0; i < rows.length; i++) {
      const { y, h } = rows[i];
      for (let j = 0; j < cols.length; j++) {
        const v = vals[i][j];
        if (v === "") continue;
        const { x, w } = cols[j];
        const st = styles[i][j];
        const t = types[i][j];
        const font = st?.font;
        const sizePx = font?.sz ? Math.max(6, (font.sz / 13) * basePx) : basePx;
        ctx.font = `${font?.i ? "italic " : ""}${font?.b ? "bold " : ""}${sizePx.toFixed(1)}px Segoe UI, system-ui, sans-serif`;
        const color = this.resolve(font?.color);
        ctx.fillStyle = t === CELL_ERROR ? C.err : color && !(this.dark && /^#?0{6}$/i.test(color.replace("#", ""))) ? color : C.text;

        let align = st?.alignment?.horizontal || "general";
        if (align === "general") align = t === CELL_NUMBER ? "right" : t === CELL_BOOL || t === CELL_ERROR ? "center" : "left";

        // Ancho disponible: el texto alineado a la izquierda puede desbordar a celdas vacías
        let avail = w;
        if (align === "left" && t === CELL_TEXT) {
          for (let k = j + 1; k < cols.length && vals[i][k] === ""; k++) avail += cols[k].w;
        }
        let text = v;
        const tw = ctx.measureText(text).width;
        if (t === CELL_NUMBER && tw > w - pad * 2) text = "#".repeat(Math.max(1, Math.floor((w - pad * 2) / ctx.measureText("#").width)));

        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, align === "left" ? avail : w, h);
        ctx.clip();
        let tx = x + pad;
        if (align === "right") { ctx.textAlign = "right"; tx = x + w - pad; }
        else if (align === "center") { ctx.textAlign = "center"; tx = x + w / 2; }
        else ctx.textAlign = "left";
        const ty = y + h / 2 + 0.5;
        ctx.fillText(text, tx, ty);
        if (font?.u || font?.strike) {
          const mw = ctx.measureText(text).width;
          const sx = ctx.textAlign === "right" ? tx - mw : ctx.textAlign === "center" ? tx - mw / 2 : tx;
          ctx.fillRect(sx, font.u ? ty + sizePx / 2 : ty, mw, 1);
        }
        ctx.restore();
      }
    }

    this.drawSelection(cols, rows, C);
    this.drawHeaders(cols, rows, C);
  }

  private drawSelection(cols: { c: number; x: number; w: number }[], rows: { r: number; y: number; h: number }[], C: any): void {
    const ctx = this.ctx;
    const s = this.sel;
    const rect = (r1: number, c1: number, r2: number, c2: number) => {
      const firstC = cols[0]?.c ?? 1, lastC = cols[cols.length - 1]?.c ?? 1;
      const firstR = rows[0]?.r ?? 1, lastR = rows[rows.length - 1]?.r ?? 1;
      if (c2 < firstC || c1 > lastC || r2 < firstR || r1 > lastR) return null;
      const cc1 = Math.max(c1, firstC), cc2 = Math.min(c2, lastC);
      const rr1 = Math.max(r1, firstR), rr2 = Math.min(r2, lastR);
      const a = cols[cc1 - firstC], b = cols[cc2 - firstC];
      const p = rows[rr1 - firstR], q = rows[rr2 - firstR];
      return {
        x: c1 < firstC ? this.hdrW - 2 : a.x, y: r1 < firstR ? this.hdrH - 2 : p.y,
        x2: b.x + b.w, y2: q.y + q.h, clippedEnd: c2 > lastC || r2 > lastR,
      };
    };

    const R = rect(s.r1, s.c1, s.r2, s.c2);
    if (R) {
      if (s.r1 !== s.r2 || s.c1 !== s.c2) {
        ctx.fillStyle = C.sel;
        ctx.fillRect(R.x, R.y, R.x2 - R.x, R.y2 - R.y);
        // La celda activa queda sin sombrear, como en Excel
        const A = rect(s.ar, s.ac, s.ar, s.ac);
        if (A) {
          ctx.fillStyle = this.colors().bg;
          ctx.globalAlpha = 0.0;
          ctx.globalAlpha = 1;
          ctx.save();
          ctx.beginPath();
          ctx.rect(A.x + 1, A.y + 1, A.x2 - A.x - 2, A.y2 - A.y - 2);
          ctx.clip();
          ctx.clearRect(A.x + 1, A.y + 1, A.x2 - A.x - 2, A.y2 - A.y - 2);
          ctx.restore();
          this.redrawCell(s.ar, s.ac, A);
        }
      }
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 2;
      ctx.strokeRect(R.x + 1, R.y + 1, R.x2 - R.x - 1, R.y2 - R.y - 1);
      if (!R.clippedEnd && !this.editing) {
        const hs = Math.max(5, 6 * this.zoom);
        ctx.fillStyle = C.accent;
        ctx.fillRect(R.x2 - hs / 2, R.y2 - hs / 2, hs, hs);
        ctx.strokeStyle = this.colors().bg;
        ctx.lineWidth = 1;
        ctx.strokeRect(R.x2 - hs / 2 - 0.5, R.y2 - hs / 2 - 0.5, hs + 1, hs + 1);
      }
    }

    // Vista previa del autorrelleno
    if (this.drag.kind === "fill") {
      const t = this.fillTarget();
      if (t) {
        const F = rect(t.r1, t.c1, t.r2, t.c2);
        if (F) {
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = C.accent;
          ctx.lineWidth = 1;
          ctx.strokeRect(F.x + 0.5, F.y + 0.5, F.x2 - F.x - 1, F.y2 - F.y - 1);
          ctx.setLineDash([]);
        }
      }
    }

    // "Hormigas" del rango copiado
    if (this.clip && this.clip.sheet === this.sheet) {
      const [r1, c1, r2, c2] = this.clip.range;
      const K = rect(r1, c1, r2, c2);
      if (K) {
        ctx.setLineDash([5, 3]);
        ctx.strokeStyle = C.accent;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(K.x + 1, K.y + 1, K.x2 - K.x - 2, K.y2 - K.y - 2);
        ctx.setLineDash([]);
      }
    }
  }

  /** Repinta una sola celda (la activa dentro de un rango seleccionado). */
  private redrawCell(r: number, c: number, A: { x: number; y: number; x2: number; y2: number }): void {
    const ctx = this.ctx;
    const C = this.colors();
    let st: any = null;
    try { st = this.model.getCellStyle(this.sheet, r, c).style; } catch { /* */ }
    ctx.fillStyle = this.resolve(st?.fill?.color) || C.bg;
    ctx.fillRect(A.x + 1, A.y + 1, A.x2 - A.x - 2, A.y2 - A.y - 2);
    const v = this.model.getFormattedCellValue(this.sheet, r, c);
    if (!v) return;
    const t = this.model.getCellType(this.sheet, r, c);
    const basePx = 11 * this.zoom;
    const font = st?.font;
    const sizePx = font?.sz ? Math.max(6, (font.sz / 13) * basePx) : basePx;
    ctx.font = `${font?.i ? "italic " : ""}${font?.b ? "bold " : ""}${sizePx.toFixed(1)}px Segoe UI, system-ui, sans-serif`;
    ctx.fillStyle = t === CELL_ERROR ? C.err : this.resolve(font?.color) || C.text;
    let align = st?.alignment?.horizontal || "general";
    if (align === "general") align = t === CELL_NUMBER ? "right" : t === CELL_BOOL || t === CELL_ERROR ? "center" : "left";
    const pad = 3 * this.zoom;
    ctx.save();
    ctx.beginPath();
    ctx.rect(A.x, A.y, A.x2 - A.x, A.y2 - A.y);
    ctx.clip();
    ctx.textBaseline = "middle";
    ctx.textAlign = align === "right" ? "right" : align === "center" ? "center" : "left";
    const tx = align === "right" ? A.x2 - pad : align === "center" ? (A.x + A.x2) / 2 : A.x + pad;
    ctx.fillText(v, tx, (A.y + A.y2) / 2 + 0.5);
    ctx.restore();
  }

  private drawHeaders(cols: { c: number; x: number; w: number }[], rows: { r: number; y: number; h: number }[], C: any): void {
    const ctx = this.ctx;
    const s = this.sel;
    const W = this.width, H = this.height;
    ctx.fillStyle = C.hdr;
    ctx.fillRect(0, 0, W, this.hdrH);
    ctx.fillRect(0, 0, this.hdrW, H);
    ctx.font = `${(10 * this.zoom).toFixed(1)}px Segoe UI, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;

    for (const { c, x, w } of cols) {
      const on = c >= s.c1 && c <= s.c2;
      if (on) { ctx.fillStyle = C.hdrSel; ctx.fillRect(x, 0, w, this.hdrH); }
      ctx.fillStyle = on ? C.hdrTextSel : C.hdrText;
      ctx.fillText(colName(c), x + w / 2, this.hdrH / 2 + 0.5);
      ctx.beginPath(); ctx.moveTo(Math.floor(x + w) + 0.5, 0); ctx.lineTo(Math.floor(x + w) + 0.5, this.hdrH); ctx.stroke();
    }
    for (const { r, y, h } of rows) {
      const on = r >= s.r1 && r <= s.r2;
      if (on) { ctx.fillStyle = C.hdrSel; ctx.fillRect(0, y, this.hdrW, h); }
      ctx.fillStyle = on ? C.hdrTextSel : C.hdrText;
      ctx.fillText(String(r), this.hdrW / 2, y + h / 2 + 0.5);
      ctx.beginPath(); ctx.moveTo(0, Math.floor(y + h) + 0.5); ctx.lineTo(this.hdrW, Math.floor(y + h) + 0.5); ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(0, this.hdrH - 0.5); ctx.lineTo(W, this.hdrH - 0.5);
    ctx.moveTo(this.hdrW - 0.5, 0); ctx.lineTo(this.hdrW - 0.5, H);
    ctx.stroke();
    // Esquina: seleccionar todo
    ctx.fillStyle = C.hdr;
    ctx.fillRect(0, 0, this.hdrW - 1, this.hdrH - 1);
    ctx.fillStyle = C.hdrText;
    ctx.beginPath();
    ctx.moveTo(this.hdrW - 4, this.hdrH - 4);
    ctx.lineTo(this.hdrW - 4, this.hdrH - 4 - 7 * this.zoom);
    ctx.lineTo(this.hdrW - 4 - 7 * this.zoom, this.hdrH - 4);
    ctx.fill();
  }

  // ───────────────────────── Ratón ─────────────────────────

  private local(e: MouseEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private borderHit(x: number, y: number): { kind: "col" | "row"; idx: number } | null {
    if (y < this.hdrH && x > this.hdrW) {
      let cx = this.hdrW;
      for (let c = this.left; cx < this.width; c++) {
        cx += this.colW(c);
        if (Math.abs(x - cx) <= 4) return { kind: "col", idx: c };
      }
    }
    if (x < this.hdrW && y > this.hdrH) {
      let cy = this.hdrH;
      for (let r = this.top; cy < this.height; r++) {
        cy += this.rowH(r);
        if (Math.abs(y - cy) <= 3) return { kind: "row", idx: r };
      }
    }
    return null;
  }

  private fillHandleHit(x: number, y: number): boolean {
    const s = this.sel;
    const x2 = this.colX(s.c2), y2 = this.rowY(s.r2);
    if (x2 === null || y2 === null) return false;
    const hx = x2 + this.colW(s.c2), hy = y2 + this.rowH(s.r2);
    return Math.abs(x - hx) <= 5 && Math.abs(y - hy) <= 5;
  }

  private onHover(e: MouseEvent): void {
    if (this.drag.kind !== "none") return;
    const { x, y } = this.local(e);
    const b = this.borderHit(x, y);
    if (b) this.canvas.style.cursor = b.kind === "col" ? "col-resize" : "row-resize";
    else if (this.fillHandleHit(x, y)) this.canvas.style.cursor = "crosshair";
    else if (x < this.hdrW && y >= this.hdrH) this.canvas.style.cursor = "e-resize";
    else if (y < this.hdrH && x >= this.hdrW) this.canvas.style.cursor = "s-resize";
    else this.canvas.style.cursor = "cell";
  }

  private canPoint(): boolean {
    if (!this.editing) return false;
    const input = this.activeInput();
    const v = input.value;
    if (!v.startsWith("=")) return false;
    const pos = input.selectionStart ?? v.length;
    if (this.pointSpan && this.pointSpan.end === pos) return true;
    const before = v.slice(0, pos).trimEnd();
    return before.length > 0 && OPERATORS.includes(before[before.length - 1]);
  }

  private onMouseDown(e: MouseEvent): void {
    this.hideMenus();
    const { x, y } = this.local(e);
    this.lastMouse = { x, y };
    if (e.button === 2) {
      // Clic derecho: si cae fuera de la selección, seleccionamos esa celda
      const h = this.hit(x, y);
      const s = this.sel;
      if (y >= this.hdrH && x >= this.hdrW && (h.row < s.r1 || h.row > s.r2 || h.col < s.c1 || h.col > s.c2)) {
        if (this.editing) this.commitEdit(0, 0);
        this.selectCell(h.row, h.col);
      }
      return;
    }
    if (e.button !== 0) return;

    // Modo "señalar": insertar referencias en la fórmula que se está escribiendo
    if (this.canPoint() && x >= this.hdrW && y >= this.hdrH) {
      e.preventDefault();
      const h = this.hit(x, y);
      this.drag = { kind: "point", anchorR: h.row, anchorC: h.col };
      this.insertRef(h.row, h.col, h.row, h.col);
      return;
    }

    if (this.editing) this.commitEdit(0, 0);
    e.preventDefault();
    this.focus();

    const b = this.borderHit(x, y);
    if (b) {
      if (b.kind === "col") this.drag = { kind: "resize-col", col: b.idx, startX: x, startW: this.model.getColumnWidth(this.sheet, b.idx) };
      else this.drag = { kind: "resize-row", row: b.idx, startY: y, startH: this.model.getRowHeight(this.sheet, b.idx) };
      return;
    }
    if (x < this.hdrW && y < this.hdrH) {
      this.setSelection(this.top, this.left, 1, 1, MAX_ROW, MAX_COL);
      this.sel.ar = 1; this.sel.ac = 1;
      return;
    }
    const h = this.hit(x, y);
    if (y < this.hdrH) {
      const anchor = e.shiftKey ? this.sel.ac : h.col;
      this.setSelection(1, anchor, 1, anchor, MAX_ROW, h.col);
      this.drag = { kind: "cols", anchor };
      return;
    }
    if (x < this.hdrW) {
      const anchor = e.shiftKey ? this.sel.ar : h.row;
      this.setSelection(anchor, 1, anchor, 1, h.row, MAX_COL);
      this.drag = { kind: "rows", anchor };
      return;
    }
    if (this.fillHandleHit(x, y)) {
      this.drag = { kind: "fill", targetR: this.sel.r2, targetC: this.sel.c2 };
      return;
    }
    if (e.shiftKey) {
      this.setSelection(this.sel.ar, this.sel.ac, this.sel.ar, this.sel.ac, h.row, h.col);
      this.drag = { kind: "select", anchorR: this.sel.ar, anchorC: this.sel.ac };
    } else {
      this.selectCell(h.row, h.col);
      this.drag = { kind: "select", anchorR: h.row, anchorC: h.col };
    }
  }

  private onMouseMove(e: MouseEvent): void {
    if (this.drag.kind === "none") return;
    const { x, y } = this.local(e);
    this.lastMouse = { x, y };
    this.applyDrag(x, y);
    const outside = x < this.hdrW || y < this.hdrH || x > this.width || y > this.height;
    const scrollable = ["select", "fill", "point", "rows", "cols"].includes(this.drag.kind);
    if (outside && scrollable && this.autoScrollTimer === null) {
      this.autoScrollTimer = window.setInterval(() => this.autoScroll(), 60);
    } else if (!outside && this.autoScrollTimer !== null) {
      clearInterval(this.autoScrollTimer);
      this.autoScrollTimer = null;
    }
  }

  private autoScroll(): void {
    const { x, y } = this.lastMouse;
    if (y > this.height) this.top = Math.min(MAX_ROW, this.top + 1);
    if (y < this.hdrH && this.top > 1) this.top--;
    if (x > this.width) this.left = Math.min(MAX_COL, this.left + 1);
    if (x < this.hdrW && this.left > 1) this.left--;
    this.applyDrag(Math.min(Math.max(x, this.hdrW + 1), this.width - 1), Math.min(Math.max(y, this.hdrH + 1), this.height - 1));
  }

  private applyDrag(x: number, y: number): void {
    const d = this.drag;
    const h = this.hit(Math.max(x, this.hdrW), Math.max(y, this.hdrH));
    switch (d.kind) {
      case "select":
        this.setSelection(d.anchorR, d.anchorC, d.anchorR, d.anchorC, h.row, h.col);
        break;
      case "cols":
        this.setSelection(1, d.anchor, 1, d.anchor, MAX_ROW, h.col);
        break;
      case "rows":
        this.setSelection(d.anchor, 1, d.anchor, 1, h.row, MAX_COL);
        break;
      case "resize-col": {
        const w = Math.max(8, d.startW + (x - d.startX) / (BASE * this.zoom));
        this.model.setColumnsWidth(this.sheet, d.col, d.col, w);
        this.render();
        break;
      }
      case "resize-row": {
        const hh = Math.max(8, d.startH + (y - d.startY) / (BASE * this.zoom));
        this.model.setRowsHeight(this.sheet, d.row, d.row, hh);
        this.render();
        break;
      }
      case "fill":
        d.targetR = h.row;
        d.targetC = h.col;
        this.render();
        break;
      case "point":
        this.insertRef(d.anchorR, d.anchorC, h.row, h.col);
        break;
    }
  }

  /** Rango que se rellenará al soltar el controlador de relleno. */
  private fillTarget(): { r1: number; c1: number; r2: number; c2: number; dir: "down" | "up" | "right" | "left" } | null {
    if (this.drag.kind !== "fill") return null;
    const s = this.sel;
    const { targetR, targetC } = this.drag;
    const dDown = targetR - s.r2, dUp = s.r1 - targetR, dRight = targetC - s.c2, dLeft = s.c1 - targetC;
    const best = Math.max(dDown, dUp, dRight, dLeft);
    if (best <= 0) return null;
    if (best === dDown) return { r1: s.r1, c1: s.c1, r2: targetR, c2: s.c2, dir: "down" };
    if (best === dUp) return { r1: targetR, c1: s.c1, r2: s.r2, c2: s.c2, dir: "up" };
    if (best === dRight) return { r1: s.r1, c1: s.c1, r2: s.r2, c2: targetC, dir: "right" };
    return { r1: s.r1, c1: targetC, r2: s.r2, c2: s.c2, dir: "left" };
  }

  private onMouseUp(): void {
    if (this.autoScrollTimer !== null) {
      clearInterval(this.autoScrollTimer);
      this.autoScrollTimer = null;
    }
    const d = this.drag;
    if (d.kind === "fill") {
      const t = this.fillTarget();
      this.drag = { kind: "none" };
      if (t) {
        try {
          this.syncModelSelection();
          const a = this.area();
          if (t.dir === "down") this.model.autoFillRows(a, t.r2);
          else if (t.dir === "up") this.model.autoFillRows(a, t.r1);
          else if (t.dir === "right") this.model.autoFillColumns(a, t.c2);
          else this.model.autoFillColumns(a, t.c1);
          this.setSelection(this.sel.ar, this.sel.ac, t.r1, t.c1, t.r2, t.c2);
          this.changed();
        } catch (err) {
          console.error(err);
        }
      }
      this.render();
      return;
    }
    if (d.kind === "resize-col" || d.kind === "resize-row") this.changed();
    if (d.kind === "point") this.activeInput().focus();
    this.drag = { kind: "none" };
  }

  private onDblClick(e: MouseEvent): void {
    const { x, y } = this.local(e);
    const b = this.borderHit(x, y);
    if (b && b.kind === "col") {
      this.autoFitColumn(b.idx);
      return;
    }
    if (x < this.hdrW || y < this.hdrH) return;
    const h = this.hit(x, y);
    this.selectCell(h.row, h.col);
    this.beginEdit("edit");
  }

  autoFitColumn(col: number): void {
    const rows = this.model.getRowsWithData(this.sheet, col);
    const ctx = this.ctx;
    ctx.font = `11px Segoe UI, system-ui, sans-serif`;
    let max = 30;
    const n = Math.min(rows.length, 5000);
    for (let i = 0; i < n; i++) {
      const v = this.model.getFormattedCellValue(this.sheet, rows[i], col);
      max = Math.max(max, ctx.measureText(v).width + 10);
    }
    this.model.setColumnsWidth(this.sheet, col, col, max / BASE);
    this.changed();
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    if (e.ctrlKey) {
      this.setZoom(this.zoom + (e.deltaY < 0 ? 0.1 : -0.1));
      this.changeListeners.forEach((f) => f());
      return;
    }
    const lines = e.deltaMode === 1 ? e.deltaY : e.deltaY / 33;
    const linesX = e.deltaMode === 1 ? e.deltaX : e.deltaX / 50;
    if (e.shiftKey) {
      this.left = Math.min(MAX_COL, Math.max(1, this.left + Math.sign(lines) * Math.max(1, Math.round(Math.abs(lines) / 2))));
    } else {
      if (Math.abs(lines) >= 0.5) this.top = Math.min(MAX_ROW, Math.max(1, this.top + Math.round(lines) || Math.sign(lines)));
      if (Math.abs(linesX) >= 0.5) this.left = Math.min(MAX_COL, Math.max(1, this.left + Math.round(linesX)));
    }
    this.positionEditor();
    this.render();
  }

  private onContextMenu(e: MouseEvent): void {
    e.preventDefault();
    const { x, y } = this.local(e);
    const area = y < this.hdrH ? "col" : x < this.hdrW ? "row" : "cell";
    this.contextMenuHandler?.(e.clientX, e.clientY, area);
  }

  private hideMenus(): void {
    document.getElementById("context-menu")?.classList.add("hidden");
  }

  // ───────────────────────── Edición ─────────────────────────

  private activeInput(): HTMLInputElement | HTMLTextAreaElement {
    return this.editSource === "bar" ? this.formulaInput : this.editor;
  }

  private setIdleEditor(): void {
    const ed = this.editor;
    ed.style.opacity = "0";
    ed.style.pointerEvents = "none";
    ed.style.width = "1px";
    ed.style.height = "1px";
    ed.style.left = this.hdrW + "px";
    ed.style.top = this.hdrH + "px";
    ed.value = "";
  }

  private positionEditor(): void {
    if (!this.editing || !this.model) return;
    const ed = this.editor;
    const x = this.colX(this.editCol), y = this.rowY(this.editRow);
    if (x === null || y === null) {
      ed.style.left = "-9999px";
      return;
    }
    const st = (() => { try { return this.model.getCellStyle(this.sheet, this.editRow, this.editCol).style; } catch { return null; } })();
    const sizePx = st?.font?.sz ? (st.font.sz / 13) * 11 * this.zoom : 11 * this.zoom;
    ed.style.font = `${st?.font?.b ? "bold " : ""}${sizePx.toFixed(1)}px Segoe UI, system-ui, sans-serif`;
    ed.style.left = x - 1 + "px";
    ed.style.top = y - 1 + "px";
    ed.style.opacity = "1";
    ed.style.pointerEvents = "auto";
    ed.style.minWidth = this.colW(this.editCol) + 3 + "px";
    ed.style.height = Math.max(this.rowH(this.editRow) + 3, ed.scrollHeight) + "px";
    // Ancho ajustado al contenido
    const ctx = this.ctx;
    ctx.font = ed.style.font;
    const longest = ed.value.split("\n").reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
    ed.style.width = Math.min(this.width - x, Math.max(this.colW(this.editCol) + 3, longest + 16)) + "px";
  }

  beginEdit(mode: "enter" | "edit", initial?: string): void {
    if (this.editing) return;
    this.editing = true;
    this.editMode = mode;
    this.editSource = "cell";
    this.editRow = this.sel.ar;
    this.editCol = this.sel.ac;
    this.pointSpan = null;
    this.scrollIntoView(this.editRow, this.editCol);
    const ed = this.editor;
    ed.value = initial !== undefined ? initial : this.model.getCellContent(this.sheet, this.editRow, this.editCol);
    this.formulaInput.value = ed.value;
    this.positionEditor();
    ed.focus({ preventScroll: true });
    const end = ed.value.length;
    ed.setSelectionRange(end, end);
    this.render();
  }

  private beginBarEdit(): void {
    if (this.editing && this.editSource === "bar") return;
    if (this.editing) {
      // Ya se editaba en la celda: pasamos a la barra con el mismo texto
      this.editSource = "bar";
      this.formulaInput.value = this.editor.value;
      return;
    }
    this.editing = true;
    this.editMode = "edit";
    this.editSource = "bar";
    this.editRow = this.sel.ar;
    this.editCol = this.sel.ac;
    this.pointSpan = null;
    this.formulaInput.value = this.model.getCellContent(this.sheet, this.editRow, this.editCol);
    this.editor.value = this.formulaInput.value;
    this.positionEditor();
    this.render();
  }

  /** Confirma la edición y mueve la selección (dr, dc). */
  commitEdit(dr: number, dc: number, refocus = true): void {
    if (!this.editing) return;
    const value = this.activeInput().value;
    this.editing = false;
    this.pointSpan = null;
    const r = this.editRow, c = this.editCol;
    const old = this.model.getCellContent(this.sheet, r, c);
    if (value !== old) {
      try {
        this.model.setUserInput(this.sheet, r, c, value);
      } catch (err) {
        console.error(err);
      }
    }
    this.setIdleEditor();
    if (dr || dc) this.moveActive(dr, dc);
    if (value !== old) this.changed();
    else { this.updateFormulaBar(); this.render(); }
    if (refocus) this.focus();
  }

  cancelEdit(): void {
    if (!this.editing) return;
    this.editing = false;
    this.pointSpan = null;
    this.setIdleEditor();
    this.updateFormulaBar();
    this.render();
    this.focus();
  }

  private insertRef(r1: number, c1: number, r2: number, c2: number): void {
    const input = this.activeInput();
    const ref = r1 === r2 && c1 === c2
      ? cellName(r1, c1)
      : cellName(Math.min(r1, r2), Math.min(c1, c2)) + ":" + cellName(Math.max(r1, r2), Math.max(c1, c2));
    let v = input.value;
    let start: number, end: number;
    if (this.pointSpan) {
      start = this.pointSpan.start;
      end = this.pointSpan.end;
    } else {
      start = input.selectionStart ?? v.length;
      end = input.selectionEnd ?? start;
    }
    v = v.slice(0, start) + ref + v.slice(end);
    input.value = v;
    this.pointSpan = { start, end: start + ref.length };
    input.setSelectionRange(this.pointSpan.end, this.pointSpan.end);
    if (input === this.editor) this.formulaInput.value = v;
    else this.editor.value = v;
    this.positionEditor();
  }

  private onEditorInput(): void {
    if (!this.editing) {
      // Se empezó a escribir sobre una celda: entramos en edición con lo tecleado
      const typed = this.editor.value;
      this.editor.value = "";
      this.beginEdit("enter", typed);
      return;
    }
    this.pointSpan = null;
    this.formulaInput.value = this.editor.value;
    this.positionEditor();
  }

  private onBarInput(): void {
    this.pointSpan = null;
    this.editor.value = this.formulaInput.value;
    this.positionEditor();
  }

  private onBarKey(e: KeyboardEvent): void {
    if (e.key === "Enter") {
      e.preventDefault();
      this.commitEdit(e.shiftKey ? -1 : 1, 0);
    } else if (e.key === "Tab") {
      e.preventDefault();
      this.commitEdit(0, e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      this.cancelEdit();
    }
  }

  private onEditorKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (this.editing) {
      this.onEditingKey(e);
      return;
    }
    this.onNavKey(e);
  }

  private onEditingKey(e: KeyboardEvent): void {
    const k = e.key;
    if (k === "Enter" && e.altKey) {
      // Alt+Enter: salto de línea dentro de la celda
      e.preventDefault();
      const ed = this.editor;
      const s = ed.selectionStart, en = ed.selectionEnd;
      ed.value = ed.value.slice(0, s) + "\n" + ed.value.slice(en);
      ed.setSelectionRange(s + 1, s + 1);
      this.onEditorInput();
      return;
    }
    if (k === "Enter") { e.preventDefault(); this.commitEdit(e.shiftKey ? -1 : 1, 0); return; }
    if (k === "Tab") { e.preventDefault(); this.commitEdit(0, e.shiftKey ? -1 : 1); return; }
    if (k === "Escape") { e.preventDefault(); this.cancelEdit(); return; }
    if (k === "F2") { e.preventDefault(); this.editMode = this.editMode === "enter" ? "edit" : "enter"; return; }
    if (this.editMode === "enter" && k.startsWith("Arrow") && !e.shiftKey) {
      if (this.canPoint()) {
        // En una fórmula, las flechas señalan celdas como en Excel
        e.preventDefault();
        const base = this.pointSpan ? this.pointRefCell() : { row: this.editRow, col: this.editCol };
        const dr = k === "ArrowDown" ? 1 : k === "ArrowUp" ? -1 : 0;
        const dc = k === "ArrowRight" ? 1 : k === "ArrowLeft" ? -1 : 0;
        const r = Math.min(MAX_ROW, Math.max(1, base.row + dr)), c = Math.min(MAX_COL, Math.max(1, base.col + dc));
        this.insertRef(r, c, r, c);
        return;
      }
      if (!this.editor.value.startsWith("=")) {
        e.preventDefault();
        const dr = k === "ArrowDown" ? 1 : k === "ArrowUp" ? -1 : 0;
        const dc = k === "ArrowRight" ? 1 : k === "ArrowLeft" ? -1 : 0;
        this.commitEdit(dr, dc);
      }
    }
  }

  private pointRefCell(): { row: number; col: number } {
    const v = this.activeInput().value;
    if (!this.pointSpan) return { row: this.editRow, col: this.editCol };
    const txt = v.slice(this.pointSpan.start, this.pointSpan.end).split(":").pop() || "";
    return parseCellRef(txt) ?? { row: this.editRow, col: this.editCol };
  }

  // ───────────────────────── Teclado (navegación) ─────────────────────────

  moveActive(dr: number, dc: number): void {
    const s = this.sel;
    const multi = s.r1 !== s.r2 || s.c1 !== s.c2;
    if (multi && (Math.abs(dr) + Math.abs(dc) === 1)) {
      // Enter/Tab dentro de un rango seleccionado recorre el rango
      let r = s.ar + dr, c = s.ac + dc;
      if (c > s.c2) { c = s.c1; r++; } else if (c < s.c1) { c = s.c2; r--; }
      if (r > s.r2) { r = s.r1; c = dc ? c : c + 1 > s.c2 ? s.c1 : c + 1; } else if (r < s.r1) { r = s.r2; }
      this.sel.ar = r; this.sel.ac = c;
      this.updateFormulaBar();
      this.scrollIntoView(r, c);
      return;
    }
    const r = Math.min(MAX_ROW, Math.max(1, s.ar + dr));
    const c = Math.min(MAX_COL, Math.max(1, s.ac + dc));
    this.selectCell(r, c);
    this.scrollIntoView(r, c);
  }

  private isEmpty(r: number, c: number): boolean {
    return this.model.getCellContent(this.sheet, r, c) === "";
  }

  /** Ctrl+flecha: salta al borde del bloque de datos. */
  private edge(r: number, c: number, dr: number, dc: number): { r: number; c: number } {
    const inb = (rr: number, cc: number) => rr >= 1 && rr <= MAX_ROW && cc >= 1 && cc <= MAX_COL;
    if (dr !== 0) {
      const rows = Array.from(this.model.getRowsWithData(this.sheet, c));
      if (dr > 0) {
        const curFilled = !this.isEmpty(r, c), nextFilled = inb(r + 1, c) && !this.isEmpty(r + 1, c);
        if (curFilled && nextFilled) { let rr = r; while (inb(rr + 1, c) && !this.isEmpty(rr + 1, c)) rr++; return { r: rr, c }; }
        const nxt = rows.find((x) => x > r);
        return { r: nxt ?? MAX_ROW, c };
      } else {
        const curFilled = !this.isEmpty(r, c), prevFilled = inb(r - 1, c) && !this.isEmpty(r - 1, c);
        if (curFilled && prevFilled) { let rr = r; while (inb(rr - 1, c) && !this.isEmpty(rr - 1, c)) rr--; return { r: rr, c }; }
        const prv = rows.filter((x) => x < r).pop();
        return { r: prv ?? 1, c };
      }
    }
    const cols = Array.from(this.model.getColumnsWithData(this.sheet, r));
    if (dc > 0) {
      const curFilled = !this.isEmpty(r, c), nextFilled = inb(r, c + 1) && !this.isEmpty(r, c + 1);
      if (curFilled && nextFilled) { let cc = c; while (inb(r, cc + 1) && !this.isEmpty(r, cc + 1)) cc++; return { r, c: cc }; }
      const nxt = cols.find((x) => x > c);
      return { r, c: nxt ?? MAX_COL };
    } else {
      const curFilled = !this.isEmpty(r, c), prevFilled = inb(r, c - 1) && !this.isEmpty(r, c - 1);
      if (curFilled && prevFilled) { let cc = c; while (inb(r, cc - 1) && !this.isEmpty(r, cc - 1)) cc--; return { r, c: cc }; }
      const prv = cols.filter((x) => x < c).pop();
      return { r, c: prv ?? 1 };
    }
  }

  /** Último rango con datos de la hoja (para Ctrl+Fin y estadísticas). */
  usedBounds(): { rows: number; cols: number } {
    let maxR = 0, maxC = 0;
    // Recorre columnas hasta encontrar varias vacías seguidas
    let emptyRun = 0;
    for (let c = 1; c <= MAX_COL && emptyRun < 50; c++) {
      const rows = this.model.getRowsWithData(this.sheet, c);
      if (rows.length) { maxC = c; maxR = Math.max(maxR, rows[rows.length - 1]); emptyRun = 0; } else emptyRun++;
    }
    return { rows: maxR, cols: maxC };
  }

  private onNavKey(e: KeyboardEvent): void {
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const s = this.sel;
    const arrows: Record<string, [number, number]> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };

    if (arrows[k]) {
      e.preventDefault();
      const [dr, dc] = arrows[k];
      if (e.shiftKey) {
        // Extiende el extremo opuesto a la celda activa
        let er = s.ar === s.r1 ? s.r2 : s.r1;
        let ec = s.ac === s.c1 ? s.c2 : s.c1;
        if (ctrl) { const p = this.edge(er, ec, dr, dc); er = p.r; ec = p.c; }
        else { er += dr; ec += dc; }
        this.setSelection(s.ar, s.ac, s.ar, s.ac, er, ec);
        this.scrollIntoView(Math.min(MAX_ROW, Math.max(1, er)), Math.min(MAX_COL, Math.max(1, ec)));
      } else if (ctrl) {
        const p = this.edge(s.ar, s.ac, dr, dc);
        this.selectCell(p.r, p.c);
        this.scrollIntoView(p.r, p.c);
      } else {
        this.moveActive(dr, dc);
      }
      return;
    }

    switch (k) {
      case "Enter": e.preventDefault(); this.moveActive(e.shiftKey ? -1 : 1, 0); return;
      case "Tab": e.preventDefault(); this.moveActive(0, e.shiftKey ? -1 : 1); return;
      case "F2": e.preventDefault(); this.beginEdit("edit"); return;
      case "Delete":
        e.preventDefault();
        this.model.rangeClearContents(this.sheet, s.r1, s.c1, s.r2, s.c2);
        this.changed();
        return;
      case "Backspace":
        e.preventDefault();
        this.model.rangeClearContents(this.sheet, s.ar, s.ac, s.ar, s.ac);
        this.changed();
        this.beginEdit("enter", "");
        return;
      case "Escape":
        if (this.clip) { this.clip = null; this.render(); }
        return;
      case "Home": {
        e.preventDefault();
        const r = ctrl ? 1 : s.ar;
        this.selectCell(r, 1);
        this.scrollIntoView(r, 1);
        return;
      }
      case "End": {
        if (!ctrl) return;
        e.preventDefault();
        const b = this.usedBounds();
        this.selectCell(Math.max(1, b.rows), Math.max(1, b.cols));
        this.scrollIntoView(Math.max(1, b.rows), Math.max(1, b.cols));
        return;
      }
      case "PageDown":
      case "PageUp": {
        e.preventDefault();
        const n = Math.max(1, this.visibleRows() - 1) * (k === "PageDown" ? 1 : -1);
        this.top = Math.min(MAX_ROW, Math.max(1, this.top + n));
        this.moveActive(n, 0);
        return;
      }
    }

    if (ctrl) {
      const key = k.toLowerCase();
      switch (key) {
        case "z": e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return;
        case "y": e.preventDefault(); this.redo(); return;
        case "a": e.preventDefault(); this.setSelection(s.ar, s.ac, 1, 1, MAX_ROW, MAX_COL); return;
        case "d": e.preventDefault(); this.fillDown(); return;
        case "r": e.preventDefault(); this.fillRight(); return;
        case ";": case ",": {
          if (key === ",") return;
          e.preventDefault();
          const d = new Date();
          this.beginEdit("enter", `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`);
          return;
        }
      }
    }
    // El resto de teclas imprimibles caen en el textarea y disparan 'input' → edición
  }

  undo(): void {
    if (this.model.canUndo()) { this.model.undo(); this.changed(); }
  }
  redo(): void {
    if (this.model.canRedo()) { this.model.redo(); this.changed(); }
  }

  fillDown(): void {
    const s = this.sel;
    if (s.r1 === s.r2) {
      if (s.r1 === 1) return;
      this.copyRange(s.r1 - 1, s.c1, s.r1 - 1, s.c2, s.r1, s.c1);
      return;
    }
    this.copyRange(s.r1, s.c1, s.r1, s.c2, s.r1 + 1, s.c1, s.r2 - s.r1);
  }

  fillRight(): void {
    const s = this.sel;
    if (s.c1 === s.c2) {
      if (s.c1 === 1) return;
      this.copyRange(s.r1, s.c1 - 1, s.r2, s.c1 - 1, s.r1, s.c1);
      return;
    }
    this.copyRange(s.r1, s.c1, s.r2, s.c1, s.r1, s.c1 + 1, 0, s.c2 - s.c1);
  }

  /** Copia un rango (ajustando referencias) a destino; repetido n veces hacia abajo o a la derecha. */
  private copyRange(r1: number, c1: number, r2: number, c2: number, dr: number, dc: number, timesDown = 0, timesRight = 0): void {
    const saved = { ...this.sel };
    this.model.setSelectedSheet(this.sheet);
    this.model.setSelectedCell(r1, c1);
    this.model.setSelectedRange(r1, c1, r2, c2);
    const cb = this.model.copyToClipboard();
    const reps = Math.max(1, timesDown || timesRight || 1);
    for (let i = 0; i < reps; i++) {
      const tr = dr + (timesDown ? i * (r2 - r1 + 1) : 0);
      const tc = dc + (timesRight ? i * (c2 - c1 + 1) : 0);
      this.model.setSelectedCell(tr, tc);
      this.model.setSelectedRange(tr, tc, tr, tc);
      this.model.pasteFromClipboard(this.sheet, [r1, c1, r2, c2], cb.data, false);
    }
    this.sel = saved;
    this.changed();
  }

  // ───────────────────────── Portapapeles ─────────────────────────

  copySelection(cut: boolean): string {
    this.syncModelSelection();
    const cb = this.model.copyToClipboard();
    const s = this.sel;
    this.clip = { sheet: this.sheet, range: [s.r1, s.c1, s.r2, s.c2], data: cb.data, text: cb.csv, cut };
    this.render();
    return cb.csv;
  }

  private onCopy(e: ClipboardEvent, cut: boolean): void {
    if (this.editing) return; // copiar texto dentro de la celda: comportamiento normal
    e.preventDefault();
    const s = this.sel;
    if ((s.r2 - s.r1 + 1) * (s.c2 - s.c1 + 1) > 2_000_000) return;
    const text = this.copySelection(cut);
    e.clipboardData?.setData("text/plain", text);
  }

  private onPaste(e: ClipboardEvent): void {
    if (this.editing) return;
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain") ?? "";
    this.pasteText(text);
  }

  pasteText(text: string): void {
    const s = this.sel;
    try {
      this.model.setSelectedSheet(this.sheet);
      this.model.setSelectedCell(s.r1, s.c1);
      this.model.setSelectedRange(s.r1, s.c1, s.r2, s.c2);
      if (this.clip && normalize(text) === normalize(this.clip.text)) {
        // Copiado desde esta misma hoja: pegamos con formatos y referencias relativas
        this.model.pasteFromClipboard(this.clip.sheet, this.clip.range, this.clip.data, this.clip.cut);
        const [r1, c1, r2, c2] = this.clip.range;
        const h = r2 - r1, w = c2 - c1;
        if (this.clip.cut) this.clip = null;
        this.setSelection(s.r1, s.c1, s.r1, s.c1, s.r1 + h, s.c1 + w);
      } else if (text) {
        // Texto de fuera (Excel, web, bloc de notas): filas separadas por saltos, columnas por tabuladores
        const clean = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
        this.model.pasteCsvText({ sheet: this.sheet, row: s.r1, column: s.c1, width: 1, height: 1 }, clean);
        const lines = clean.split("\n");
        const w = Math.max(...lines.map((l) => l.split("\t").length));
        this.setSelection(s.r1, s.c1, s.r1, s.c1, s.r1 + lines.length - 1, s.c1 + w - 1);
      }
      this.changed();
    } catch (err) {
      console.error("Error al pegar:", err);
    }
  }

  // ───────────────────────── Barra de fórmulas ─────────────────────────

  updateFormulaBar(): void {
    if (!this.model) return;
    const s = this.sel;
    const full = s.r1 === 1 && s.r2 === MAX_ROW;
    const fullC = s.c1 === 1 && s.c2 === MAX_COL;
    if (s.r1 === s.r2 && s.c1 === s.c2) this.nameBox.value = cellName(s.ar, s.ac);
    else if (full && fullC) this.nameBox.value = "Todo";
    else if (full) this.nameBox.value = `${colName(s.c1)}:${colName(s.c2)}`;
    else if (fullC) this.nameBox.value = `${s.r1}:${s.r2}`;
    else this.nameBox.value = `${s.r2 - s.r1 + 1}F x ${s.c2 - s.c1 + 1}C`;
    if (!this.editing) this.formulaInput.value = this.model.getCellContent(this.sheet, s.ar, s.ac);
  }
}

function normalize(t: string): string {
  return t.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}
