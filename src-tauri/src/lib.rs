use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// Estado persistido: el libro (bytes de IronCalc en base64) + ajustes de la UI en JSON.
#[derive(Debug, Serialize, Deserialize)]
pub struct AppState {
    pub workbook: String,
    pub settings: String,
}

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut path = app.path().app_data_dir().map_err(|e| e.to_string())?;
    path.push("data");
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path)
}

fn get_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
}

fn toggle_window(app: &tauri::AppHandle) {
    if let Some(window) = get_window(app) {
        if window.is_visible().unwrap_or(true) {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn check_ext(path: &str, allowed: &[&str]) -> Result<(), String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if allowed.contains(&ext.as_str()) {
        Ok(())
    } else {
        Err("Extensión de archivo no permitida".into())
    }
}

/// Escritura atómica: escribe en .tmp y renombra, para no corromper el guardado si se corta.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_state(app: tauri::AppHandle, state: AppState) -> Result<(), String> {
    let dir = data_dir(&app)?;
    let bytes = B64.decode(state.workbook.as_bytes()).map_err(|e| e.to_string())?;
    write_atomic(&dir.join("libro.bin"), &bytes)?;
    write_atomic(&dir.join("ajustes.json"), state.settings.as_bytes())?;
    Ok(())
}

#[tauri::command]
fn load_state(app: tauri::AppHandle) -> Result<Option<AppState>, String> {
    let dir = data_dir(&app)?;
    let wb = dir.join("libro.bin");
    if !wb.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(&wb).map_err(|e| e.to_string())?;
    let settings = std::fs::read_to_string(dir.join("ajustes.json")).unwrap_or_else(|_| "{}".into());
    Ok(Some(AppState {
        workbook: B64.encode(bytes),
        settings,
    }))
}

/// Lee un archivo elegido por el usuario en el diálogo de abrir (solo xlsx/csv/tsv/txt).
#[tauri::command]
fn read_user_file(path: String) -> Result<String, String> {
    check_ext(&path, &["xlsx", "csv", "tsv", "txt"])?;
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 50 * 1024 * 1024 {
        return Err("Archivo demasiado grande (máx. 50 MB)".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(B64.encode(bytes))
}

/// Escribe un archivo elegido por el usuario en el diálogo de guardar (solo xlsx/csv/tsv/txt).
#[tauri::command]
fn write_user_file(path: String, data: String) -> Result<(), String> {
    check_ext(&path, &["xlsx", "csv", "tsv", "txt"])?;
    let bytes = B64.decode(data.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::write(&path, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Ctrl+Shift+K: salir del modo click-through aunque la ventana no tenga el foco.
    let ct_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyK);
    // Ctrl+Alt+S: mostrar / ocultar la hoja desde cualquier aplicación.
    let toggle_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyS);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if shortcut == &ct_shortcut {
                        if let Some(w) = get_window(app) {
                            let _ = w.set_ignore_cursor_events(false);
                            let _ = w.emit("clickthrough-off", ());
                        }
                    } else if shortcut == &toggle_shortcut {
                        toggle_window(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            // Si otro programa ya tiene el atajo, seguimos sin él.
            let _ = app.global_shortcut().register(ct_shortcut);
            let _ = app.global_shortcut().register(toggle_shortcut);

            let show = MenuItem::with_id(app, "pip_show", "Mostrar/Ocultar (Ctrl+Alt+S)", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "pip_quit", "Salir", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;

            let icon = Image::from_bytes(include_bytes!("../icons/icon.png"))
                .expect("failed to load tray icon");

            TrayIconBuilder::new()
                .icon(icon)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("PiP Calculate")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "pip_show" => toggle_window(app),
                    "pip_quit" => {
                        if let Some(w) = get_window(app) {
                            // Pide a la UI que guarde antes de salir.
                            let _ = w.emit("save-and-exit", ());
                        } else {
                            app.exit(0);
                        }
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_window(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            save_state,
            load_state,
            read_user_file,
            write_user_file,
            exit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
