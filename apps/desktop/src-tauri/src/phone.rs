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

#[cfg(target_os = "android")]
pub mod native {
    use super::*;
    use tauri::{
        plugin::{Builder, PluginHandle, TauriPlugin},
        Manager, State, Wry,
    };

    pub struct Phone(PluginHandle<Wry>);

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new("dawa-phone")
            .setup(|app, api| {
                app.manage(Phone(
                    api.register_android_plugin("ug.dawa.pharmacy.pos", "PhonePlugin")?,
                ));
                Ok(())
            })
            .build()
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
