#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::{process::CommandChild, ShellExt};

const AEGCANVAS_URL: &str = "https://aegcanvas.vercel.app";
const TAKARIR_WEB_URL: &str = "http://localhost:3456";

struct SidecarState {
    child: Mutex<Option<CommandChild>>,
}

fn spawn_bridge(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    let mut guard = state.child.lock().unwrap();
    if let Some(old) = guard.take() {
        let _ = old.kill();
    }

    let mut cmd = match app.shell().sidecar("takarir-ai") {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Failed to prepare takarir-ai sidecar: {e}");
            return;
        }
    };

    if let Ok(res_dir) = app.path().resource_dir() {
        cmd = cmd.env("TAKARIR_RESOURCES_DIR", res_dir.to_string_lossy().to_string());
    }

    match cmd.spawn() {
        Ok((_rx, child)) => {
            *guard = Some(child);
        }
        Err(e) => {
            eprintln!("Failed to spawn takarir-ai sidecar: {e}");
        }
    }
}

fn kill_bridge(app: &AppHandle) {
    let state = app.state::<SidecarState>();
    let mut guard = state.child.lock().unwrap();
    if let Some(child) = guard.take() {
        let _ = child.kill();
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .manage(SidecarState {
            child: Mutex::new(None),
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let status_item = MenuItem::with_id(
                app,
                "status",
                "Takarir AI — Running (localhost:3456)",
                false,
                None::<&str>,
            )?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let open_item = MenuItem::with_id(app, "open", "Open AegCanvas", true, None::<&str>)?;
            let web_item = MenuItem::with_id(app, "web", "Open Takarir AI Web UI", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(app, "restart", "Restart Bridge", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[&status_item, &sep1, &open_item, &web_item, &restart_item, &sep2, &quit_item],
            )?;

            let icon = app
                .default_window_icon()
                .cloned()
                .expect("App icon must be configured in tauri.conf.json");

            let _tray = TrayIconBuilder::with_id("takarir-tray")
                .icon(icon)
                .tooltip("Takarir AI — localhost:3456")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        let _ = app.opener().open_url(AEGCANVAS_URL, None::<&str>);
                    }
                    "web" => {
                        let _ = app.opener().open_url(TAKARIR_WEB_URL, None::<&str>);
                    }
                    "restart" => {
                        spawn_bridge(app);
                    }
                    "quit" => {
                        kill_bridge(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            spawn_bridge(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Takarir AI tray app");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            kill_bridge(app_handle);
        }
    });
}
