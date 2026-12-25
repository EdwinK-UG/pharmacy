//! Android stores each value as a whole. Device keys and temporary recovery records cross the
//! page boundary. The mail account and its password are replaced as one native record.
use crate::secrets::{MAX_LEN, NAMES};
use crate::smtp_core::{self, SmtpConfig};
#[cfg(target_os = "android")]
use crate::smtp_core::{EmailMessage, SmtpConfigStatus};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const RECOVERY: [&str; 3] = [
    "dawa.sync.joining.v1",
    "dawa.sync.eraseAndJoin",
    "dawa.start-over.v1",
];
const MAIL: &str = "smtp-password";

trait Vault {
    fn access(
        &self,
        action: &str,
        name: &str,
        value: Option<&str>,
    ) -> Result<Option<String>, String>;
}

fn change(store: &impl Vault, name: &str, value: Option<&str>) -> Result<(), String> {
    if (!NAMES.contains(&name) && !RECOVERY.contains(&name))
        || value.is_some_and(|s| s.len() > MAX_LEN)
    {
        return Err("Invalid device credential".into());
    }
    store.access(
        if value.is_some() { "write" } else { "delete" },
        name,
        value,
    )?;
    Ok(())
}

#[derive(Serialize)]
pub struct Snapshot {
    values: HashMap<String, String>,
    unread: Vec<String>,
    problems: Vec<String>,
}

fn snapshot(store: &impl Vault) -> Result<Snapshot, String> {
    let mut values = HashMap::new();
    for name in NAMES.into_iter().chain(RECOVERY) {
        if let Some(value) = store.access("read", name, None)? {
            values.insert(name.into(), value);
        }
    }
    Ok(Snapshot {
        values,
        unread: vec![],
        problems: vec![],
    })
}

#[derive(Serialize, Deserialize)]
struct Mail {
    config: SmtpConfig,
    password: Option<String>,
}

fn account(store: &impl Vault) -> Result<Option<Mail>, String> {
    store
        .access("read", MAIL, None)?
        .map(|raw| {
            serde_json::from_str(&raw).map_err(|_| "Could not read mail settings".to_string())
        })
        .transpose()
}

fn save_account(
    store: &impl Vault,
    config: SmtpConfig,
    password: Option<String>,
) -> Result<(), String> {
    smtp_core::validate_config(&config)?;
    let mut password = password.filter(|p| !p.is_empty());
    if password.is_none() {
        if let Some(old) = account(store)? {
            if old.password.is_some() && !smtp_core::same_account(&old.config, &config) {
                return Err("Type the mail password again for this account.".into());
            }
            password = old.password;
        }
    }
    let raw = serde_json::to_string(&Mail { config, password }).map_err(|e| e.to_string())?;
    store.access("write", MAIL, Some(&raw))?;
    Ok(())
}

// Accept only bounded text blocks from the rendered receipt, never HTML, paths or URIs.
// Each subsequent block is a tear-off slip. Reject an oversized receipt in full.
fn receipt_blocks(blocks: &[String]) -> Result<(), String> {
    if blocks.is_empty()
        || blocks.len() > 512
        || blocks
            .iter()
            .any(|b| b.trim().is_empty() || b.contains('\0'))
        || blocks.iter().map(String::len).sum::<usize>() > 256 * 1024
        || blocks
            .iter()
            .map(|b| b.split(['\r', '\n']).count())
            .sum::<usize>()
            > 6000
    {
        return Err("Invalid or oversized receipt".into());
    }
    Ok(())
}

/// A document name for the print screen and the shared file: plain letters and digits only, so it
/// can never be a path.
fn sheet_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || " .-_".contains(c) {
                c
            } else {
                '-'
            }
        })
        .take(60)
        .collect();
    let clean = clean.trim_matches([' ', '.', '-', '_']);
    if clean.len() < 3 {
        "Document".into()
    } else {
        clean.into()
    }
}

const MAX_PDF: usize = 16 * 1024 * 1024;

fn check_pdf(bytes: &[u8]) -> Result<(), String> {
    if !bytes.starts_with(b"%PDF-") || bytes.len() > MAX_PDF {
        return Err("Could not prepare the document".into());
    }
    Ok(())
}

/// Only the calls the voice engine answers (apps/voice/main.cpp), within its own limits: 91 seconds
/// of recording, or a question of a million characters.
fn check_voice(path: &str, hint: &str, data: &str) -> Result<(), String> {
    const PATHS: [&str; 8] = [
        "/ready",
        "/orders",
        "/orders/plain",
        "/orders/strength",
        "/orders/hint",
        "/orders/time",
        "/orders/search",
        "/orders/stop",
    ];
    if !PATHS.contains(&path) || hint.len() > 200 || data.len() > 16_000 * 2 * 91 * 4 / 3 + 4 {
        return Err("Voice sale could not read this".into());
    }
    Ok(())
}

#[cfg(target_os = "android")]
pub mod native {
    use super::*;
    use crate::phone_print::{self, Busy, Report, Target};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tauri::{
        plugin::{Builder, PluginHandle, TauriPlugin},
        Manager, State, Wry,
    };

    pub struct Phone(PluginHandle<Wry>);

    #[derive(Deserialize)]
    struct Ticket {
        ticket: String,
    }

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new("dawa-phone")
            .setup(|app, api| {
                app.manage(Phone(
                    api.register_android_plugin("ug.dawa.pharmacy.pos", "PhonePlugin")?,
                ));
                app.manage(Busy::default());
                Ok(())
            })
            .build()
    }

    #[tauri::command(async)]
    pub fn prepare_receipt_pdf(
        store: State<'_, Phone>,
        blocks: Vec<String>,
    ) -> Result<String, String> {
        receipt_blocks(&blocks)?;
        store
            .0
            .run_mobile_plugin::<Ticket>("prepareReceipt", serde_json::json!({ "blocks": blocks }))
            .map(|result| result.ticket)
            .map_err(|_| "Could not prepare receipt".into())
    }

    #[tauri::command(async)]
    pub fn share_receipt_pdf(store: State<'_, Phone>, ticket: String) -> Result<(), String> {
        store
            .0
            .run_mobile_plugin::<serde_json::Value>(
                "shareReceipt",
                serde_json::json!({ "ticket": ticket }),
            )
            .map(|_| ())
            .map_err(|_| "Could not share receipt".into())
    }

    /// The document on the page (its print styles are on), as an A4 PDF held in memory. A `secret`
    /// one can be printed but never shared.
    #[tauri::command(async)]
    pub fn prepare_page_pdf(
        store: State<'_, Phone>,
        name: String,
        secret: bool,
    ) -> Result<String, String> {
        let args = serde_json::json!({ "name": sheet_name(&name), "secret": secret });
        store
            .0
            .run_mobile_plugin::<Ticket>("preparePage", args)
            .map(|result| result.ticket)
            .map_err(|_| "Could not prepare the document".into())
    }

    /// The same for a PDF the page made itself (a report).
    #[tauri::command(async)]
    pub fn prepare_file_pdf(
        store: State<'_, Phone>,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<String, String> {
        check_pdf(&bytes)?;
        let args = serde_json::json!({ "name": sheet_name(&name), "data": STANDARD.encode(bytes) });
        store
            .0
            .run_mobile_plugin::<Ticket>("prepareFile", args)
            .map(|result| result.ticket)
            .map_err(|_| "Could not prepare the document".into())
    }

    #[tauri::command(async)]
    pub fn print_pdf(store: State<'_, Phone>, ticket: String) -> Result<(), String> {
        store
            .0
            .run_mobile_plugin::<serde_json::Value>(
                "printSheet",
                serde_json::json!({ "ticket": ticket }),
            )
            .map(|_| ())
            .map_err(|_| "Could not open printing".into())
    }

    #[tauri::command(async)]
    pub fn share_pdf(store: State<'_, Phone>, ticket: String) -> Result<(), String> {
        store
            .0
            .run_mobile_plugin::<serde_json::Value>(
                "shareSheet",
                serde_json::json!({ "ticket": ticket }),
            )
            .map(|_| ())
            .map_err(|_| "Could not share the document".into())
    }

    /// The paired Bluetooth devices, or the reason there is no list. Asks for the permission.
    #[tauri::command(async)]
    pub fn phone_bluetooth_printers(store: State<'_, Phone>) -> Result<serde_json::Value, String> {
        store
            .0
            .run_mobile_plugin("bluetoothPrinters", serde_json::json!({}))
            .map_err(|_| "Could not list the paired printers".into())
    }

    /// The printers on a USB cable, or the reason there is no list.
    #[tauri::command(async)]
    pub fn phone_usb_printers(store: State<'_, Phone>) -> Result<serde_json::Value, String> {
        store
            .0
            .run_mobile_plugin("usbPrinters", serde_json::json!({}))
            .map_err(|_| "Could not list the USB printers".into())
    }

    /// One print job. An error means the job was refused here and nothing was sent.
    #[tauri::command]
    pub async fn phone_print(
        app: tauri::AppHandle,
        printer: Target,
        bytes: Vec<u8>,
    ) -> Result<Report, String> {
        phone_print::check(&printer, &bytes)?;
        tauri::async_runtime::spawn_blocking(move || {
            let busy = app.state::<Busy>();
            let Some(_turn) = busy.take(&printer) else {
                return Report::not_sent("busy");
            };
            let data = STANDARD.encode(&bytes);
            let (command, job) = match &printer {
                Target::Network { address } => return phone_print::send_network(address, &bytes),
                Target::Bluetooth { address } => (
                    "printBluetooth",
                    serde_json::json!({ "address": address, "data": data }),
                ),
                Target::Usb { address, name } => (
                    "printUsb",
                    serde_json::json!({ "address": address, "name": name, "data": data }),
                ),
            };
            app.state::<Phone>()
                .0
                .run_mobile_plugin::<Report>(command, job)
                // No answer from the phone: some of it may have been sent.
                .unwrap_or_else(|_| Report::uncertain("lost"))
        })
        .await
        .or_else(|_| Ok(Report::uncertain("lost")))
    }

    /// Why Voice sale cannot run on this phone now (`reason`), or an empty answer.
    #[tauri::command(async)]
    pub fn phone_voice_problem(store: State<'_, Phone>) -> Result<serde_json::Value, String> {
        store
            .0
            .run_mobile_plugin("voiceProblem", serde_json::json!({}))
            .map_err(|_| "Voice sale could not start".into())
    }

    /// Asks for the microphone if it is not allowed yet. Only the talk button calls this.
    #[tauri::command(async)]
    pub fn phone_voice_microphone(store: State<'_, Phone>) -> Result<serde_json::Value, String> {
        store
            .0
            .run_mobile_plugin("voiceMicrophone", serde_json::json!({}))
            .map_err(|_| "Voice sale could not start".into())
    }

    /// One call of the page to the voice engine (`VoiceService.kt`), and its answer.
    #[tauri::command]
    pub async fn phone_voice(
        app: tauri::AppHandle,
        path: String,
        hint: String,
        data: String,
    ) -> Result<serde_json::Value, String> {
        check_voice(&path, &hint, &data)?;
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<Phone>().0.run_mobile_plugin(
                "voice",
                serde_json::json!({ "path": path, "hint": hint, "data": data }),
            )
        })
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| "Voice sale stopped. Try again.".into())
    }

    impl Vault for Phone {
        fn access(
            &self,
            action: &str,
            name: &str,
            value: Option<&str>,
        ) -> Result<Option<String>, String> {
            #[derive(Deserialize)]
            struct Reply {
                value: Option<String>,
            }
            let payload = serde_json::json!({ "name": name, "action": action, "value": value });
            self.0
                .run_mobile_plugin::<Reply>("credential", payload)
                .map(|reply| reply.value)
                .map_err(|_| "Android secure storage is unavailable".into())
        }
    }

    #[tauri::command(async)]
    pub fn secrets_read_all(store: State<'_, Phone>) -> Result<Snapshot, String> {
        snapshot(&*store)
    }

    #[tauri::command(async)]
    pub fn secrets_write(
        store: State<'_, Phone>,
        name: String,
        value: String,
    ) -> Result<(), String> {
        change(&*store, &name, Some(&value))
    }

    #[tauri::command(async)]
    pub fn secrets_delete(store: State<'_, Phone>, name: String) -> Result<(), String> {
        change(&*store, &name, None)
    }

    #[tauri::command(async)]
    pub fn smtp_status(store: State<'_, Phone>) -> Result<SmtpConfigStatus, String> {
        Ok(match account(&*store)? {
            Some(mail) => SmtpConfigStatus::from_config(&mail.config, mail.password.is_some()),
            None => SmtpConfigStatus::none(),
        })
    }

    #[tauri::command(async)]
    pub fn smtp_save_config(
        store: State<'_, Phone>,
        config: SmtpConfig,
        password: Option<String>,
    ) -> Result<(), String> {
        save_account(&*store, config, password)
    }

    pub fn clear_mail(app: &tauri::AppHandle) -> Result<(), String> {
        app.state::<Phone>().access("delete", MAIL, None)?;
        Ok(())
    }

    #[tauri::command(async)]
    pub fn smtp_clear_config(store: State<'_, Phone>) -> Result<(), String> {
        store.access("delete", MAIL, None)?;
        Ok(())
    }

    #[tauri::command(async)]
    pub fn smtp_send(store: State<'_, Phone>, message: EmailMessage) -> Result<(), String> {
        let mail = account(&*store)?.ok_or("Set up mail first.")?;
        smtp_core::send_message(&mail.config, mail.password.as_deref(), &message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn accepts_complete_receipts_and_rejects_invalid_blocks() {
        assert!(receipt_blocks(&[
            "TEST — NOT FOR SALE\nTotal 2,500".into(),
            "Dose slip".into()
        ])
        .is_ok());
        assert!(receipt_blocks(&[]).is_err());
        assert!(receipt_blocks(&["  ".into()]).is_err());
        assert!(receipt_blocks(&["x\0y".into()]).is_err());
        assert!(receipt_blocks(&["x".repeat(256 * 1024 + 1)]).is_err());
        assert!(receipt_blocks(&["x\n".repeat(6001)]).is_err());
        assert!(receipt_blocks(&["x\r".repeat(6001)]).is_err());
        assert!(receipt_blocks(&vec!["x".into(); 513]).is_err());
    }

    #[test]
    fn a_document_name_is_never_a_path() {
        assert_eq!(sheet_name("Invoice INV-0001"), "Invoice INV-0001");
        assert_eq!(sheet_name("../../etc/passwd"), "etc-passwd");
        assert_eq!(sheet_name("Delivery note\0 é/7"), "Delivery note- --7");
        assert_eq!(sheet_name(""), "Document");
        assert_eq!(sheet_name("//"), "Document");
        assert_eq!(sheet_name(&"x".repeat(200)).len(), 60);
    }

    #[test]
    fn only_a_pdf_of_a_sensible_size_is_taken() {
        assert!(check_pdf(b"%PDF-1.7 ...").is_ok());
        assert!(check_pdf(b"<html>").is_err());
        assert!(check_pdf(b"").is_err());
        let mut big = b"%PDF-".to_vec();
        big.resize(MAX_PDF + 1, 0);
        assert!(check_pdf(&big).is_err());
    }

    #[test]
    fn the_voice_engine_gets_only_its_own_calls() {
        assert!(check_voice("/ready", "", "").is_ok());
        assert!(check_voice("/orders", "", &"A".repeat(1_280_000)).is_ok());
        assert!(check_voice("/orders/search", "", "e30=").is_ok());
        assert!(check_voice("/orders/stop", "", "").is_ok());
        for path in ["", "/", "/orders/", "/orders/other", "http://127.0.0.1/ready"] {
            assert!(check_voice(path, "", "").is_err(), "{path}");
        }
        assert!(check_voice("/orders/hint", &"a".repeat(201), "").is_err());
        assert!(check_voice("/orders", "", &"A".repeat(4_000_000)).is_err());
    }

    #[derive(Default)]
    struct Fake(RefCell<HashMap<String, String>>);
    impl Vault for Fake {
        fn access(
            &self,
            action: &str,
            name: &str,
            value: Option<&str>,
        ) -> Result<Option<String>, String> {
            let mut items = self.0.borrow_mut();
            match action {
                "read" => return Ok(items.get(name).cloned()),
                "write" => {
                    items.insert(name.into(), value.unwrap().into());
                }
                "delete" => {
                    items.remove(name);
                }
                _ => return Err("unavailable".into()),
            }
            Ok(None)
        }
    }
    #[test]
    fn only_device_values_reach_the_page() {
        let vault = Fake::default();
        let value = "é".repeat(MAX_LEN / 2);
        for name in NAMES.into_iter().chain(RECOVERY) {
            change(&vault, name, Some(&value)).unwrap();
            assert_eq!(snapshot(&vault).unwrap().values[name], value);
            assert!(change(&vault, name, Some(&(value.clone() + "a"))).is_err());
            change(&vault, name, None).unwrap();
        }
        assert!(change(&vault, MAIL, None).is_err());
        assert!(change(&vault, "other", Some("x")).is_err());
        let mut cfg = SmtpConfig {
            host: "mail.example.org".into(),
            port: 465,
            security: smtp_core::Security::Tls,
            username: "test".into(),
            from_address: "test@example.org".into(),
            from_name: None,
        };
        save_account(&vault, cfg.clone(), Some("test".into())).unwrap();
        assert!(snapshot(&vault).unwrap().values.is_empty());
        save_account(&vault, cfg.clone(), None).unwrap();
        assert_eq!(
            account(&vault).unwrap().unwrap().password.as_deref(),
            Some("test")
        );
        cfg.host = "different.example.org".into();
        assert!(save_account(&vault, cfg, None).is_err());
    }
}
