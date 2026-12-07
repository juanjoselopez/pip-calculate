# PiP Calculate

Hoja de cálculo flotante **Picture-in-Picture**, siempre encima de cualquier ventana, con fórmulas de Excel (en español o inglés), pensada para ocupar poco espacio y consumir poca RAM/CPU. Hermana de PiP Notepad y PiP Boardnote.

## Características

- **Siempre encima**, sin bordes, transparencia ajustable y modo **click-through** (salir con `Ctrl+Shift+K`, funciona aunque la ventana no tenga el foco).
- **Mostrar/ocultar desde cualquier app** con `Ctrl+Alt+S` o desde el icono de la bandeja.
- **Fórmulas de Excel** con el motor [IronCalc](https://github.com/ironcalc/IronCalc) (MIT/Apache): `=SUMA(A1:A5)`, `=SI(...)`, `=BUSCARV(...)`, `=CONTAR.SI(...)`, fechas, texto, financieras… Botón **ES/EN** para usar `=SUMA(A1;B1)` o `=SUM(A1,B1)`.
- **Copiar y pegar con Excel** (y con webs o el bloc de notas): pega tablas tal cual; dentro de la hoja las referencias relativas se ajustan como en Excel.
- **Edición como en Excel**: escribe sobre una celda, `F2`, doble clic, barra de fórmulas, `Alt+Enter` para salto de línea, clic en celdas mientras escribes una fórmula para insertar referencias (también con flechas).
- **Controlador de relleno** (arrastra el cuadradito), `Ctrl+D` / `Ctrl+R`, deshacer/rehacer ilimitado.
- Formato: negrita, cursiva, subrayado, alineación, colores, formatos de número (moneda, %, fecha…), decimales.
- Varias **hojas**, insertar/eliminar filas y columnas, redimensionar y autoajustar columnas (doble clic en el borde).
- **Abrir y guardar .xlsx**, importar/exportar .csv.
- Suma, promedio y recuento de la selección en la barra de estado.
- **Autoguardado** cada 3 s en `%APPDATA%\com.pipcalculate\data`.
- Rejilla dibujada en `<canvas>`: solo se pinta lo visible y solo cuando cambia algo (0 % de CPU en reposo).

## Atajos

| Atajo | Acción |
|---|---|
| `Ctrl+Alt+S` | Mostrar / ocultar la hoja (global) |
| `Ctrl+Shift+K` | Salir del modo click-through (global) |
| `F2` / doble clic | Editar celda |
| `Enter` / `Tab` (`Shift` invierte) | Confirmar y moverse |
| `Ctrl+flechas`, `Shift+flechas`, `Ctrl+Inicio`, `Ctrl+Fin` | Navegar y seleccionar |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | Copiar / cortar / pegar |
| `Ctrl+Z` / `Ctrl+Y` | Deshacer / rehacer |
| `Ctrl+N` o `Ctrl+B` · `Ctrl+K` o `Ctrl+I` · `Ctrl+S` o `Ctrl+U` | Negrita · cursiva · subrayado |
| `Ctrl+D` / `Ctrl+R` | Rellenar hacia abajo / derecha |
| `Ctrl+;` | Fecha de hoy |
| `Ctrl+O` / `Ctrl+G` | Abrir / guardar como .xlsx |
| `Ctrl+T` | Ocultar barra de herramientas |
| `Ctrl+rueda`, `Ctrl++`, `Ctrl+-`, `Ctrl+0` | Zoom |
| `Supr` | Borrar contenido |

## Compilar

Requisitos: Node 20+, pnpm, Rust (MSVC) y WebView2 (ya viene con Windows 10/11).

```bash
pnpm install
pnpm tauri build --no-bundle
```

El `.exe` portátil queda en `src-tauri/target/release/pip-calculate.exe` (un solo archivo, sin carpetas).

## Stack

Tauri 2 (Rust) · TypeScript + Vite · IronCalc (WebAssembly) · Canvas 2D.
