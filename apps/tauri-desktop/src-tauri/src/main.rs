// Windows GUI subsystem: never attach a console; the app lives in the tray and window.
// Windows builds keep the console in dev so panics are visible unless packaged.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tiklive_tauri_desktop::run()
}
