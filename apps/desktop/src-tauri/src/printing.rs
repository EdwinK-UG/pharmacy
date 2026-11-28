//! RAW printing through the Windows print spooler (final review B, item 5).
//!
//! Many thermal printers print faster, and with no dialog, when they are sent their own command
//! language (ESC/POS for receipts, TSPL for label printers such as the Xprinter XP-365B). The
//! spooler accepts those bytes untouched when the document's data type is `RAW`:
//! `OpenPrinterW` -> `StartDocPrinterW("RAW")` -> `StartPagePrinter` -> `WritePrinter` ->
//! `EndPagePrinter` -> `EndDocPrinter` -> `ClosePrinter`.
//!
//! This module depends on nothing but `std` (and `windows-sys` on Windows), so the checks on the
//! printer name and the job are plain unit tests on every platform. The browser print dialog stays
//! the fallback: the web side falls back to it when this returns an error (printer not found,
//! switched off, not installed).

/// A receipt or a page of labels is a few kilobytes; this stops a bug from flooding the spooler.
pub const MAX_JOB_BYTES: usize = 4 * 1024 * 1024;
const MAX_PRINTER_NAME_CHARS: usize = 256;
const MAX_DOC_NAME_CHARS: usize = 64;

/// A Windows printer name as typed or picked: no empty name, no control characters, not absurdly
/// long. (A printer called `\\server\share` or `Xprinter XP-365B` is fine.)
pub fn validate_printer_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("No printer is chosen. Pick the printer in Print setup".to_string());
    }
    if trimmed.chars().count() > MAX_PRINTER_NAME_CHARS || trimmed.chars().any(char::is_control) {
        return Err("That printer name is not valid".to_string());
    }
    Ok(trimmed)
}

/// The document name the spooler shows in its queue: printable characters only, short.
pub fn sanitize_doc_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_DOC_NAME_CHARS)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        "DawaTill".to_string()
    } else {
        cleaned.to_string()
    }
}

pub fn validate_job(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("Nothing to print".to_string());
    }
    if bytes.len() > MAX_JOB_BYTES {
        return Err(format!(
            "The print job is too large ({} bytes, the limit is {MAX_JOB_BYTES})",
            bytes.len()
        ));
    }
    Ok(())
}

/// The installed printers (local and connected), by Windows name, sorted. Empty off Windows.
pub fn list_printers() -> Result<Vec<String>, String> {
    imp::list_printers()
}

/// Sends `bytes` to the named printer as a RAW document. Blocking: call it from a worker thread.
pub fn write_raw(printer: &str, doc_name: &str, bytes: &[u8]) -> Result<(), String> {
    let printer = validate_printer_name(printer)?;
    validate_job(bytes)?;
    imp::write_raw(printer, &sanitize_doc_name(doc_name), bytes)
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Graphics::Printing::{
        ClosePrinter, EndDocPrinter, EndPagePrinter, EnumPrintersW, OpenPrinterW, StartDocPrinterW,
        StartPagePrinter, WritePrinter, DOC_INFO_1W, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL,
        PRINTER_HANDLE, PRINTER_INFO_4W,
    };

    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_INVALID_PRINTER_NAME: u32 = 1801;
    const ERROR_PRINTER_NOT_FOUND: u32 = 3012;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn describe(step: &str, code: u32, printer: &str) -> String {
        match code {
            ERROR_INVALID_PRINTER_NAME | ERROR_PRINTER_NOT_FOUND => format!(
                "Printer \"{printer}\" was not found. Check the name in Print setup, and that the printer is installed"
            ),
            ERROR_ACCESS_DENIED => format!("Windows would not let this app use \"{printer}\" (access denied)"),
            _ => format!("Printing to \"{printer}\" failed at {step} (Windows error {code})"),
        }
    }

    /// Closes the printer handle on every exit path.
    struct Printer(PRINTER_HANDLE);
    impl Drop for Printer {
        fn drop(&mut self) {
            // SAFETY: the handle came from a successful OpenPrinterW and is closed exactly once.
            unsafe {
                ClosePrinter(self.0);
            }
        }
    }

    pub fn write_raw(printer: &str, doc_name: &str, bytes: &[u8]) -> Result<(), String> {
        let name = wide(printer);
        let mut doc = wide(doc_name);
        let mut datatype = wide("RAW");
        let mut handle = PRINTER_HANDLE::default();
        // SAFETY: `name` is NUL-terminated and outlives the call; `handle` is a valid out pointer;
        // a null PRINTER_DEFAULTS asks for the default access.
        let opened = unsafe { OpenPrinterW(name.as_ptr(), &mut handle, null()) };
        if opened == 0 {
            // SAFETY: plain thread-local error read, no pointers.
            return Err(describe("opening the printer", unsafe { GetLastError() }, printer));
        }
        let guard = Printer(handle);

        let info = DOC_INFO_1W {
            pDocName: doc.as_mut_ptr(),
            pOutputFile: null_mut(),
            pDatatype: datatype.as_mut_ptr(),
        };
        // SAFETY: `info` and the strings it points to live until the end of this function.
        let job = unsafe { StartDocPrinterW(guard.0, 1, &info) };
        if job == 0 {
            return Err(describe("starting the document", unsafe { GetLastError() }, printer));
        }
        let result = (|| {
            // SAFETY: the document was started on this handle.
            if unsafe { StartPagePrinter(guard.0) } == 0 {
                return Err(describe("starting the page", unsafe { GetLastError() }, printer));
            }
            let mut offset = 0usize;
            while offset < bytes.len() {
                let chunk = &bytes[offset..];
                let len = u32::try_from(chunk.len()).unwrap_or(u32::MAX);
                let mut written: u32 = 0;
                // SAFETY: `chunk` is valid for `len` bytes; `written` is a valid out pointer.
                let ok = unsafe {
                    WritePrinter(guard.0, chunk.as_ptr() as *const c_void, len, &mut written)
                };
                if ok == 0 || written == 0 {
                    return Err(describe("sending the data", unsafe { GetLastError() }, printer));
                }
                offset += written as usize;
            }
            // SAFETY: matches the StartPagePrinter above.
            if unsafe { EndPagePrinter(guard.0) } == 0 {
                return Err(describe("ending the page", unsafe { GetLastError() }, printer));
            }
            Ok(())
        })();
        // The document is ended whether or not the page worked, so a failed job never stays open
        // in the spooler (an open job blocks the next one).
        // SAFETY: matches the StartDocPrinterW above.
        let ended = unsafe { EndDocPrinter(guard.0) };
        result?;
        if ended == 0 {
            return Err(describe("ending the document", unsafe { GetLastError() }, printer));
        }
        Ok(())
    }

    pub fn list_printers() -> Result<Vec<String>, String> {
        let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
        let mut needed: u32 = 0;
        let mut returned: u32 = 0;
        // SAFETY: a null buffer of size 0 only asks how many bytes are needed.
        let first = unsafe { EnumPrintersW(flags, null(), 4, null_mut(), 0, &mut needed, &mut returned) };
        if first == 0 {
            // SAFETY: plain error read.
            let code = unsafe { GetLastError() };
            if code != ERROR_INSUFFICIENT_BUFFER {
                return Err(format!("Could not list the printers (Windows error {code})"));
            }
        }
        if needed == 0 {
            return Ok(Vec::new());
        }
        // u64 elements keep the buffer 8-byte aligned, as PRINTER_INFO_4W (it holds pointers) needs.
        let words = (needed as usize).div_ceil(8);
        let mut buf = vec![0u64; words];
        // SAFETY: `buf` is at least `needed` bytes and suitably aligned.
        let second = unsafe {
            EnumPrintersW(
                flags,
                null(),
                4,
                buf.as_mut_ptr() as *mut u8,
                needed,
                &mut needed,
                &mut returned,
            )
        };
        if second == 0 {
            return Err(format!("Could not list the printers (Windows error {})", unsafe {
                GetLastError()
            }));
        }
        // SAFETY: Windows wrote `returned` PRINTER_INFO_4W structs at the start of `buf`; each
        // `pPrinterName` points to a NUL-terminated string inside the same buffer.
        let infos =
            unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const PRINTER_INFO_4W, returned as usize) };
        let mut names: Vec<String> = infos
            .iter()
            .filter(|i| !i.pPrinterName.is_null())
            .map(|i| {
                let mut len = 0usize;
                // SAFETY: NUL-terminated wide string inside `buf`.
                unsafe {
                    while *i.pPrinterName.add(len) != 0 {
                        len += 1;
                    }
                    String::from_utf16_lossy(std::slice::from_raw_parts(i.pPrinterName, len))
                }
            })
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        names.dedup();
        Ok(names)
    }
}

#[cfg(not(windows))]
mod imp {
    const UNSUPPORTED: &str = "Direct printing works in the Windows desktop app only. Use the print dialog";

    pub fn write_raw(_printer: &str, _doc_name: &str, _bytes: &[u8]) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn list_printers() -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn printer_names_are_checked() {
        assert_eq!(validate_printer_name("  Xprinter XP-365B "), Ok("Xprinter XP-365B"));
        assert_eq!(validate_printer_name("\\\\till\\EPSON TM-T20"), Ok("\\\\till\\EPSON TM-T20"));
        assert!(validate_printer_name("").is_err());
        assert!(validate_printer_name("   ").is_err());
        assert!(validate_printer_name("a\0b").is_err());
        assert!(validate_printer_name("a\nb").is_err());
        assert!(validate_printer_name(&"x".repeat(257)).is_err());
        assert!(validate_printer_name(&"x".repeat(256)).is_ok());
    }

    #[test]
    fn document_names_are_cleaned() {
        assert_eq!(sanitize_doc_name("Receipt R-001"), "Receipt R-001");
        assert_eq!(sanitize_doc_name("a\u{0}b\nc"), "abc");
        assert_eq!(sanitize_doc_name("   "), "DawaTill");
        assert_eq!(sanitize_doc_name(&"y".repeat(200)).chars().count(), 64);
    }

    #[test]
    fn jobs_are_bounded() {
        assert!(validate_job(&[]).is_err());
        assert!(validate_job(&[0x1b, 0x40]).is_ok());
        assert!(validate_job(&vec![0u8; MAX_JOB_BYTES]).is_ok());
        assert!(validate_job(&vec![0u8; MAX_JOB_BYTES + 1]).is_err());
    }

    #[test]
    fn a_bad_request_is_refused_before_any_printer_is_touched() {
        assert!(write_raw("", "x", &[1]).is_err());
        assert!(write_raw("P", "x", &[]).is_err());
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_there_is_no_printer_and_a_clear_message() {
        assert_eq!(list_printers(), Ok(Vec::new()));
        let err = write_raw("Any", "x", &[1]).unwrap_err();
        assert!(err.contains("Windows desktop app"));
    }
}
