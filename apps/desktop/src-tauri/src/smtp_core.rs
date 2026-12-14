//! Pure SMTP logic for e-mail alerts (PLAN §8.2 option A, QUESTIONS.md Q10): validation,
//! message building and sending through the client's own mail server with `lettre`.
//! No Tauri types live here so the logic is unit-tested on its own.

use lettre::message::header::ContentType;
use lettre::message::{Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::{Message, SmtpTransport, Transport};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Security {
    /// Connect in the clear, then upgrade with STARTTLS (usually port 587).
    Starttls,
    /// TLS from the first byte (SMTPS, usually port 465).
    Tls,
}

/// The client's own SMTP account. The password is NOT part of this struct: it lives in the
/// operating system's credential store and never reaches the ledger or the browser.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub security: Security,
    pub username: String,
    pub from_address: String,
    pub from_name: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EmailMessage {
    pub to: String,
    pub subject: String,
    pub text: String,
    pub html: Option<String>,
}

/// What the UI may see: the saved settings and whether a password exists, never the password.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SmtpConfigStatus {
    pub configured: bool,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub security: Option<Security>,
    pub username: Option<String>,
    pub from_address: Option<String>,
    pub from_name: Option<String>,
    pub has_password: bool,
}

impl SmtpConfigStatus {
    pub fn none() -> Self {
        Self {
            configured: false,
            host: None,
            port: None,
            security: None,
            username: None,
            from_address: None,
            from_name: None,
            has_password: false,
        }
    }

    pub fn from_config(cfg: &SmtpConfig, has_password: bool) -> Self {
        Self {
            configured: true,
            host: Some(cfg.host.clone()),
            port: Some(cfg.port),
            security: Some(cfg.security),
            username: Some(cfg.username.clone()),
            from_address: Some(cfg.from_address.clone()),
            from_name: cfg.from_name.clone(),
            has_password,
        }
    }
}

fn parse_mailbox(name: Option<&str>, address: &str) -> Result<Mailbox, String> {
    let addr = address
        .trim()
        .parse()
        .map_err(|_| format!("'{}' is not a valid e-mail address", address.trim()))?;
    let name = name.map(str::trim).filter(|n| !n.is_empty()).map(str::to_string);
    Ok(Mailbox::new(name, addr))
}

/// A saved password belongs to one mail account on one server. True when `new` still points at
/// the account `old` was saved for, so the saved password may be kept.
pub fn same_account(old: &SmtpConfig, new: &SmtpConfig) -> bool {
    old.host.trim().eq_ignore_ascii_case(new.host.trim())
        && old.port == new.port
        && old.security == new.security
        && old.username.trim() == new.username.trim()
}

pub fn validate_config(cfg: &SmtpConfig) -> Result<(), String> {
    let host = cfg.host.trim();
    if host.is_empty() || host.contains(char::is_whitespace) || host.contains('/') {
        return Err("Enter the mail server host name, e.g. smtp.gmail.com".to_string());
    }
    if cfg.port == 0 {
        return Err("Enter the mail server port, e.g. 587 or 465".to_string());
    }
    parse_mailbox(cfg.from_name.as_deref(), &cfg.from_address)?;
    Ok(())
}

pub fn build_message(cfg: &SmtpConfig, msg: &EmailMessage) -> Result<Message, String> {
    let from = parse_mailbox(cfg.from_name.as_deref(), &cfg.from_address)?;
    let to = parse_mailbox(None, &msg.to)?;
    let builder = Message::builder().from(from).to(to).subject(msg.subject.clone());
    match &msg.html {
        Some(html) => builder
            .multipart(
                MultiPart::alternative()
                    .singlepart(SinglePart::plain(msg.text.clone()))
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_HTML)
                            .body(html.clone()),
                    ),
            )
            .map_err(|e| format!("could not build the message: {e}")),
        None => builder
            .body(msg.text.clone())
            .map_err(|e| format!("could not build the message: {e}")),
    }
}

pub fn build_transport(cfg: &SmtpConfig, password: Option<&str>) -> Result<SmtpTransport, String> {
    validate_config(cfg)?;
    let host = cfg.host.trim();
    let builder = match cfg.security {
        Security::Starttls => SmtpTransport::starttls_relay(host),
        Security::Tls => SmtpTransport::relay(host),
    }
    .map_err(|e| format!("could not set up a secure connection to {host}: {e}"))?;
    let mut builder = builder.port(cfg.port).timeout(Some(Duration::from_secs(20)));
    if !cfg.username.trim().is_empty() {
        let pw = password
            .filter(|p| !p.is_empty())
            .ok_or_else(|| "No SMTP password is saved. Enter it in Alert settings.".to_string())?;
        builder = builder.credentials(Credentials::new(cfg.username.trim().to_string(), pw.to_string()));
    }
    Ok(builder.build())
}

/// Sends one message. Errors are plain sentences; they never contain the password.
pub fn send_message(
    cfg: &SmtpConfig,
    password: Option<&str>,
    msg: &EmailMessage,
) -> Result<(), String> {
    let message = build_message(cfg, msg)?;
    let transport = build_transport(cfg, password)?;
    deliver(&transport, &message)
}

fn deliver(transport: &SmtpTransport, message: &Message) -> Result<(), String> {
    transport
        .send(message)
        .map(|_| ())
        .map_err(|e| format!("The mail server did not accept the message: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_saved_password_stays_only_with_the_same_account() {
        let old = cfg();
        let mut same = cfg();
        same.host = "  SMTP.Example.UG ".into();
        same.from_name = Some("Alerts".into());
        same.from_address = "alerts@example.ug".into();
        assert!(same_account(&old, &same));

        let mut other_host = cfg();
        other_host.host = "smtp.other.example".into();
        let mut other_port = cfg();
        other_port.port = 465;
        let mut other_security = cfg();
        other_security.security = Security::Tls;
        let mut other_user = cfg();
        other_user.username = "someone@example.ug".into();
        for changed in [other_host, other_port, other_security, other_user] {
            assert!(!same_account(&old, &changed));
        }
    }

    fn cfg() -> SmtpConfig {
        SmtpConfig {
            host: "smtp.example.ug".into(),
            port: 587,
            security: Security::Starttls,
            username: "owner@example.ug".into(),
            from_address: "owner@example.ug".into(),
            from_name: Some("Sample Ridge Pharmacy".into()),
        }
    }

    fn msg() -> EmailMessage {
        EmailMessage {
            to: "boss@example.ug".into(),
            subject: "[Sample Ridge] Alert: 2 batches expiring".into(),
            text: "plain".into(),
            html: Some("<b>html</b>".into()),
        }
    }

    #[test]
    fn validates_config() {
        assert!(validate_config(&cfg()).is_ok());
        assert!(validate_config(&SmtpConfig { host: " ".into(), ..cfg() }).is_err());
        assert!(validate_config(&SmtpConfig { host: "smtp x.com".into(), ..cfg() }).is_err());
        assert!(validate_config(&SmtpConfig { host: "https://smtp.x.com".into(), ..cfg() }).is_err());
        assert!(validate_config(&SmtpConfig { port: 0, ..cfg() }).is_err());
        assert!(validate_config(&SmtpConfig { from_address: "nope".into(), ..cfg() }).is_err());
    }

    #[test]
    fn builds_multipart_message_with_sender_name() {
        let raw = String::from_utf8(build_message(&cfg(), &msg()).unwrap().formatted()).unwrap();
        assert!(raw.contains("From: \"Sample Ridge Pharmacy\" <owner@example.ug>"));
        assert!(raw.contains("To: boss@example.ug"));
        assert!(raw.contains("multipart/alternative"));
        assert!(raw.contains("text/plain"));
        assert!(raw.contains("text/html"));
    }

    #[test]
    fn builds_plain_message_without_html() {
        let m = EmailMessage { html: None, ..msg() };
        let raw = String::from_utf8(build_message(&cfg(), &m).unwrap().formatted()).unwrap();
        assert!(!raw.contains("multipart/alternative"));
    }

    #[test]
    fn rejects_bad_recipient() {
        let m = EmailMessage { to: "not an address".into(), ..msg() };
        assert!(build_message(&cfg(), &m).is_err());
    }

    #[test]
    fn subject_cannot_inject_headers() {
        let m = EmailMessage {
            subject: "hi\r\nBcc: evil@example.com".into(),
            ..msg()
        };
        let raw = String::from_utf8(build_message(&cfg(), &m).unwrap().formatted()).unwrap();
        assert!(!raw.contains("\r\nBcc:"));
    }

    #[test]
    fn needs_a_password_when_a_username_is_set() {
        let err = build_transport(&cfg(), None).unwrap_err();
        assert!(err.contains("password"));
        assert!(build_transport(&cfg(), Some("secret")).is_ok());
        let no_auth = SmtpConfig { username: String::new(), ..cfg() };
        assert!(build_transport(&no_auth, None).is_ok());
    }

    #[test]
    fn status_never_carries_a_password() {
        let json = serde_json::to_string(&SmtpConfigStatus::from_config(&cfg(), true)).unwrap();
        assert!(json.contains("\"hasPassword\":true"));
        assert!(!json.to_lowercase().contains("\"password\""));
        assert!(json.contains("\"fromName\""));
        assert_eq!(
            serde_json::to_string(&Security::Starttls).unwrap(),
            "\"starttls\""
        );
    }

    #[test]
    fn config_round_trips_the_camel_case_the_ui_sends() {
        let ui = r#"{"host":"smtp.x.com","port":465,"security":"tls","username":"u","fromAddress":"a@b.com","fromName":null}"#;
        let c: SmtpConfig = serde_json::from_str(ui).unwrap();
        assert_eq!(c.security, Security::Tls);
        assert_eq!(c.from_name, None);
    }

    /// A minimal SMTP server on localhost: greets, accepts one message and returns what it
    /// received. Plain text only (the shipped transports always use TLS), so the test drives
    /// lettre's real send path through `deliver` with an unencrypted test transport.
    fn fake_smtp_server(reject_data: bool) -> (u16, std::thread::JoinHandle<String>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut writer = stream.try_clone().unwrap();
            let mut reader = BufReader::new(stream);
            let mut received = String::new();
            writer.write_all(b"220 fake.local ESMTP\r\n").unwrap();
            let mut in_data = false;
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                if in_data {
                    if line == ".\r\n" {
                        in_data = false;
                        let reply: &[u8] = if reject_data {
                            b"554 5.7.1 rejected\r\n"
                        } else {
                            b"250 2.0.0 queued\r\n"
                        };
                        writer.write_all(reply).unwrap();
                    } else {
                        received.push_str(&line);
                    }
                    continue;
                }
                let upper = line.to_ascii_uppercase();
                received.push_str(&format!("CMD {}", line));
                if upper.starts_with("EHLO") {
                    writer.write_all(b"250-fake.local\r\n250 8BITMIME\r\n").unwrap();
                } else if upper.starts_with("DATA") {
                    in_data = true;
                    writer.write_all(b"354 go ahead\r\n").unwrap();
                } else if upper.starts_with("QUIT") {
                    writer.write_all(b"221 bye\r\n").unwrap();
                    break;
                } else {
                    writer.write_all(b"250 ok\r\n").unwrap();
                }
            }
            received
        });
        (port, handle)
    }

    #[test]
    fn delivers_a_message_to_a_mock_smtp_server() {
        let (port, server) = fake_smtp_server(false);
        let transport = SmtpTransport::builder_dangerous("127.0.0.1").port(port).build();
        let message = build_message(&cfg(), &msg()).unwrap();
        deliver(&transport, &message).unwrap();
        drop(transport);
        let got = server.join().unwrap();
        assert!(got.contains("MAIL FROM:<owner@example.ug>"));
        assert!(got.contains("RCPT TO:<boss@example.ug>"));
        assert!(got.contains("Subject: [Sample Ridge] Alert: 2 batches expiring"));
        assert!(got.contains("plain"));
    }

    #[test]
    fn reports_a_rejection_from_the_mock_server() {
        let (port, server) = fake_smtp_server(true);
        let transport = SmtpTransport::builder_dangerous("127.0.0.1").port(port).build();
        let message = build_message(&cfg(), &msg()).unwrap();
        let err = deliver(&transport, &message).unwrap_err();
        assert!(err.contains("did not accept"));
        drop(transport);
        let _ = server.join();
    }

    #[test]
    fn unreachable_server_returns_a_plain_error() {
        // Port 1 on localhost refuses connections; the error must not leak the password.
        let c = SmtpConfig { host: "localhost".into(), port: 1, ..cfg() };
        let err = send_message(&c, Some("hunter2"), &msg()).unwrap_err();
        assert!(!err.contains("hunter2"));
    }
}
