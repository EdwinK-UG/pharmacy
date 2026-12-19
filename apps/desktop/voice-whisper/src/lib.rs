use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};
use zeroize::Zeroizing;

pub const SAMPLE_RATE: usize = 16_000;
pub const MAX_SAMPLES: usize = 30 * SAMPLE_RATE;
pub const DEFAULT_BEAM_SIZE: u8 = 1;
pub const MAX_PCM_BYTES: usize = MAX_SAMPLES * 4;

pub struct Transcriber(WhisperContext);

impl Transcriber {
    pub fn load(path: &Path) -> Result<Self, &'static str> {
        if !cpu_supported() {
            return Err("Whisper requires AVX2, BMI2, FMA and F16C on this computer.");
        }
        // The binding's logging hooks discard Whisper and GGML logs when neither
        // logging backend feature is enabled.
        whisper_rs::install_logging_hooks();
        let mut params = WhisperContextParameters::default();
        params.use_gpu(false);
        WhisperContext::new_with_params(path, params)
            .map(Self)
            .map_err(|_| "Whisper could not load this GGML model.")
    }

    pub fn transcribe(
        &self,
        pcm: &[f32],
        prompt: &str,
        beam_size: u8,
        cancelled: Arc<AtomicBool>,
    ) -> Result<String, &'static str> {
        validate_audio(pcm)?;
        if prompt.chars().count() > 800 || prompt.contains('\0') {
            return Err("The stock name prompt is invalid.");
        }
        if !(1..=8).contains(&beam_size) {
            return Err("Beam size must be between 1 and 8.");
        }
        if cancelled.load(Ordering::Relaxed) {
            return Err("Transcription cancelled.");
        }
        let mut state = self
            .0
            .create_state()
            .map_err(|_| "Whisper could not start.")?;
        // Keep complete names, preferentially the protected suffix. Character
        // counts are not token counts, and the vocabulary depends on the model.
        let limit = (self.0.n_text_ctx() / 2 - 1).clamp(0, 223) as usize;
        let mut names = prompt;
        while !names.is_empty() {
            let tokens = self
                .0
                .tokenize(names, names.len() + 1)
                .map_err(|_| "The stock name prompt is invalid.")?;
            if tokens.len() <= limit {
                break;
            }
            names = names.split_once(", ").map_or("", |(_, tail)| tail);
        }
        let mut params = FullParams::new(if beam_size == 1 {
            SamplingStrategy::Greedy { best_of: 1 }
        } else {
            SamplingStrategy::BeamSearch {
                beam_size: i32::from(beam_size),
                patience: -1.0,
            }
        });
        let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
        params.set_n_threads(threads as i32);
        params.set_language(Some("en"));
        params.set_translate(false);
        params.set_temperature(0.0);
        params.set_temperature_inc(0.0);
        params.set_no_timestamps(true);
        params.set_no_context(true);
        // Short clips still need trailing silence for stable decoding. Bound the
        // decoder work per clip to limit repetitions on silence and noisy input.
        let encoder_steps = (pcm.len().div_ceil(SAMPLE_RATE / 50) + 32).clamp(512, 1500);
        params.set_audio_ctx(encoder_steps as i32);
        params.set_max_tokens((pcm.len().div_ceil(SAMPLE_RATE) * 7 + 16) as i32);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_special(false);
        params.set_print_timestamps(false);
        if !names.is_empty() {
            params.set_initial_prompt(names);
        }
        // The C callback is called only during full(), while this Arc holds its data alive.
        // The atomic can be read from any of Whisper's worker threads.
        unsafe {
            params.set_abort_callback(Some(abort_callback));
            params.set_abort_callback_user_data(Arc::as_ptr(&cancelled).cast_mut().cast());
        }

        let result = state.full(params, pcm);
        if cancelled.load(Ordering::Relaxed) {
            return Err("Transcription cancelled.");
        }
        result.map_err(|_| "Whisper could not transcribe this recording.")?;
        let mut transcript = String::new();
        for segment in state.as_iter() {
            transcript.push_str(
                &segment
                    .to_str_lossy()
                    .map_err(|_| "Whisper returned invalid text.")?,
            );
        }
        Ok(transcript.trim().to_owned())
    }
}

#[cfg(target_arch = "x86_64")]
pub fn cpu_supported() -> bool {
    std::is_x86_feature_detected!("avx2")
        && std::is_x86_feature_detected!("bmi2")
        && std::is_x86_feature_detected!("fma")
        && std::is_x86_feature_detected!("f16c")
        && std::is_x86_feature_detected!("sse4.2")
}

#[cfg(not(target_arch = "x86_64"))]
pub fn cpu_supported() -> bool {
    true
}

unsafe extern "C" fn abort_callback(data: *mut std::ffi::c_void) -> bool {
    unsafe { (*data.cast::<AtomicBool>()).load(Ordering::Relaxed) }
}

pub fn decode_pcm(bytes: &[u8]) -> Result<Zeroizing<Vec<f32>>, &'static str> {
    if bytes.is_empty() || bytes.len() > MAX_PCM_BYTES || bytes.len() % 4 != 0 {
        return Err("Provide up to 30 seconds of mono 16 kHz Float32 audio.");
    }
    let pcm = Zeroizing::new(
        bytes
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect::<Vec<_>>(),
    );
    validate_audio(&pcm)?;
    Ok(pcm)
}

fn validate_audio(pcm: &[f32]) -> Result<(), &'static str> {
    if pcm.is_empty() || pcm.len() > MAX_SAMPLES {
        return Err("Provide up to 30 seconds of mono 16 kHz Float32 audio.");
    }
    if pcm
        .iter()
        .any(|sample| !sample.is_finite() || sample.abs() > 1.0)
    {
        return Err("Audio samples are invalid.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_over_length_and_invalid_pcm() {
        assert!(decode_pcm(&[]).is_err());
        assert!(decode_pcm(&[0; 3]).is_err());
        assert!(decode_pcm(&vec![0; MAX_PCM_BYTES + 4]).is_err());
        assert!(decode_pcm(&f32::NAN.to_le_bytes()).is_err());
        assert!(decode_pcm(&2.0f32.to_le_bytes()).is_err());
        assert_eq!(
            decode_pcm(&0.25f32.to_le_bytes()).unwrap().as_slice(),
            &[0.25]
        );
    }
}
