//! Tauri commands for direct printing. The work is in `printing.rs`; these only move it off the
//! UI thread: the spooler can block for seconds (a printer that is off, a network printer), and a
//! plain command runs on the main thread, which would freeze the window.

use crate::printing;

/// The installed printers, by Windows name (empty off Windows).
#[tauri::command]
pub async fn print_list_printers() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(printing::list_printers)
        .await
        .map_err(|e| format!("printer list task failed: {e}"))?
}

/// Sends RAW bytes (ESC/POS for a receipt, TSPL for a label) to the named printer.
#[tauri::command]
pub async fn print_raw(printer: String, doc_name: String, bytes: Vec<u8>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || printing::write_raw(&printer, &doc_name, &bytes))
        .await
        .map_err(|e| format!("print task failed: {e}"))?
}
