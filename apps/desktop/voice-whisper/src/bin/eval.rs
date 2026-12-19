use dawa_voice_whisper::{decode_pcm, Transcriber, MAX_PCM_BYTES};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::{atomic::AtomicBool, Arc};
use std::time::Instant;
use zeroize::Zeroizing;

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let file = args
        .next()
        .ok_or("Usage: dawa-voice-eval MODEL BEAM_SIZE PROMPT")?;
    let beam: u8 = args
        .next()
        .ok_or("Missing beam size")?
        .to_string_lossy()
        .parse()?;
    let prompt = args
        .next()
        .ok_or("Missing prompt (pass an empty argument for no hints)")?;
    let prompt = prompt.to_str().ok_or("Prompt must be UTF-8")?;
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    let start = Instant::now();
    let model = Transcriber::load(Path::new(&file))?;
    writeln!(
        out,
        "{}",
        serde_json::json!({ "loadSeconds": start.elapsed().as_secs_f64() })
    )?;
    out.flush()?;
    loop {
        let mut len = [0; 4];
        if input.read(&mut len[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut len[1..])?;
        let len = u32::from_le_bytes(len) as usize;
        if len > MAX_PCM_BYTES {
            return Err("Clip exceeds the 30-second limit".into());
        }
        let mut bytes = Zeroizing::new(vec![0; len]);
        input.read_exact(&mut bytes)?;
        let pcm = decode_pcm(&bytes)?;
        drop(bytes);
        let start = Instant::now();
        let text = model.transcribe(&pcm, prompt, beam, Arc::new(AtomicBool::new(false)))?;
        let seconds = start.elapsed().as_secs_f64();
        writeln!(
            out,
            "{}",
            serde_json::json!({ "text": text, "seconds": seconds })
        )?;
        out.flush()?;
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
