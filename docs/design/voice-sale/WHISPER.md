# On-device Whisper for Voice sale

## Browser test

In the preview, sign in as an owner and open `/?experiments=whisper-browser`.
On the Voice sale settings screen, choose **Download Whisper speech model**.
Keep the screen open while the progress bar runs. Completed files survive retries
in this browser profile on this origin. Clearing site storage, switching profiles
or using another preview origin requires another download.

The URL only exposes the test. Voice sale keeps its existing separate on/off
setting. On Sell, wait for the Whisper indicator and use the usual talk button
or shortcut. Check every medicine and quantity against the original request.
Seconds measure the time from handing off the recording to receiving text.
Reopen without the query to end the test. Desktop selection is unchanged.

The Pages function serves only pinned model files on GET. It forwards no browser
headers, request body or query to the upstream model host. The worker reads
weights from the origin-private file system and loads the GPU runtime from the
app. It receives mono PCM and the same stock hints as desktop. It never sends
either to a server. On failure, discard the clip. A new press can use verified
local English browser speech. Typing remains available.

### Browser model and timing

The [medium.en ONNX export](https://huggingface.co/Xenova/whisper-medium.en/tree/4fbcf6e6deb6b1af698e6925bfe00730bd4be715/onnx)
uses `encoder_model_fp16.onnx` (615,033,351 bytes) and
`decoder_model_merged_q4f16.onnx` (337,394,895 bytes). The seven verified files
total 954,562,154 bytes, about 955 MB. The app serves the WebGPU runtime
separately on demand. Use a recent Chrome with WebGPU, shader-f16, WebAssembly
JSPI and origin-private storage. The worker omits unused attention outputs
from the pinned encoder in memory to avoid allocating an extra 3.46 GB.
Review the graph offsets and runtime glue before updating either dependency.

On an 8 GB Apple M1 Mac, the built worker in headless Chrome 159 took 5.37 s
to load from browser storage. Three synthetic English orders padded with silence
to 10 s each took 7.24, 4.90 and 4.42 s to transcribe, in that order. All three
included Panadol, cetirizine and amoxicillin, with all three names in the prompt.
The transcripts contained all nine names and the quantities. The first transcript
separated “500 mg” from amoxicillin with a full stop. Check strength attachment
in the order review. This timed the worker alone. Recheck the preview download,
microphone, talk key, local fallback and real-world accuracy with test orders
before drawing conclusions about counter use.

### Browser speed (19 Dec 2026)

Three changes, none of which changes the model or its accuracy:

- **Warm-up after load.** WebGPU compiles its shaders on a model's first run, which is why the first clip above took 7.24 s against 4.90 and 4.42 s for the next two. The worker now runs one second of silence through the encoder and one decoder step right after loading, while the panel still says it is checking Whisper. Expected gain: about 2.3 to 2.8 s off the first recording after the panel opens, based on the timings above. Not re-measured, because the cloud computer has no WebGPU.
- **Model kept between panel opens.** The loaded worker now stays for 10 minutes after the panel closes (`WHISPER_IDLE_MS`), so reopening Voice sale skips the 5.37 s load from browser storage. A recording in progress is still discarded with its worker; the idle worker holds only model weights.
- **Hints tokenized once.** The stock-name prompt is tokenized once per prompt, not per recording. A few milliseconds.

What stays: about 4.4 to 4.9 s per 10 s clip on the M1 once warm. Whisper always encodes a 30 s window, so trimming silence or shortening the clip doesn't make the encoder faster, and a lower `max_new_tokens` only helps when decoding runs away. Faster options would change accuracy and need Edwin's decision and a test first: a smaller model (small.en, which he found clearly worse) or a distilled medium.en. The desktop app runs whisper.cpp natively and took about 1.7 s on the same Mac, so Windows tills should use the desktop app; its timing on the minimum Windows hardware is still unmeasured.

### Browser dependencies

The web app adds `@huggingface/transformers` 4.3.2 for inference and uses the
workspace's existing `@noble/hashes` 2.2.0 directly for streamed SHA-256 checks.
New transitive lockfile entries are `@huggingface/jinja`, `@huggingface/tokenizers`,
`adm-zip`, `global-agent`, `matcher`, `onnxruntime-common`, `onnxruntime-node`,
`onnxruntime-web`, `serialize-error` and `type-fest`. The worker uses the web
runtime. OCR keeps its separate CPU runtime.

## Install on a till

The default model family is [OpenAI Whisper](https://github.com/openai/whisper#license). Use a
quantised whisper.cpp GGML file. Each till starts with an empty model configuration. OpenAI
Whisper medium.en Q5_0 with beam 1 is the provisional starting point. It matched all six expected
products with hints on three synthetic clips, and its 10-second clip took 2.17 seconds on a
four-thread Apple M1 run. Measure the four candidates on the target Windows laptop before
selecting the deployment size.

The Windows bundle includes `VOICE-NOTICES.txt`. Include that notice with separately
distributed model files. Keep distribution disabled without an approved origin and an
independently supplied SHA-256. [Release checklist](ROLLOUT.md).

1. Obtain or quantise the chosen OpenAI checkpoint outside the repository. Keep the MIT
   copyright and licence notices with any copy you distribute.
2. Serve the file directly on the HTTPS host already configured for desktop updates
   in the packaged build. Use port 443, no redirects, credentials, tokens or query strings.
   A build without a configured HTTPS update host refuses installation.
3. Sign in as the active owner with settings access. Confirm the owner password if
   prompted. The desktop checks a fresh, single-use signed authorization for each
   install or removal. The app creates its local model directory automatically.
4. Compute the file's hash in PowerShell using
   `(Get-FileHash -Algorithm SHA256 'C:\DawaModels\ggml-medium.en-q5_0.bin').Hash`.
5. In **More → Voice sale**, confirm owner access, enter the direct **Model URL** and **Expected
   SHA-256**, then select **Install speech model**. Wait for **Verified Whisper model installed**.
   A mismatch keeps the previous model selected and discards the temporary download. A verified
   model is kept under the till's app data directory. Use **Remove model** to clear it.

Model configuration is device-local. The model URL and hash form starts empty. The verified file
and its hash stay on the till. Roll out the updated app to every till before the first change to the
synced Voice sale switch. [ADR-038](../../adr/038-voice-sale.md)

The panel selects verified desktop Whisper, then the browser's strictly local English recognizer,
then typing. The owner screen gives the active engine and the reason for a fallback. Test from
**Sell → Voice sale** with F6 or the hold-to-talk button. Capture is capped at 30 seconds and
downmixed and resampled in a WebView AudioWorklet. The release sends 16 kHz mono Float32 over
local IPC. English, temperature zero, and CPU inference are fixed. Close, add, sign-out and lock
discard live capture and pending results. Stock names are assembled in memory and used as the
initial prompt. The native tokenizer drops whole names from the front to stay within
the model context, up to 223 tokens. The bounded warning names come last. Check the
actual tokenizer again whenever the list or vocabulary changes. Parsing, stock matching, sound-alike flags and confirmation use the same flow as
typed text. Windows x64 needs an AVX2-era CPU with BMI2, FMA and F16C for Whisper. Older
computers can use the existing fallback order.

## Model preparation

Use [whisper.cpp v1.8.3](https://github.com/ggml-org/whisper.cpp/tree/v1.8.3)
and an OpenAI Whisper source checkout at C:/src/whisper. Install torch and
numpy outside the till app. Place the four OpenAI checkpoints in C:/DawaModels
under the model names below with a .pt extension. From a Visual Studio
developer PowerShell in the whisper.cpp checkout, run the following.

```powershell
git switch --detach v1.8.3
if ($LASTEXITCODE) { throw 'Missing whisper.cpp v1.8.3' }
cmake -S . -B build -G "Visual Studio 17 2022" -A x64
if ($LASTEXITCODE) { throw 'CMake configuration failed' }
cmake --build build --config Release --target whisper-quantize
if ($LASTEXITCODE) { throw 'Quantizer build failed' }
foreach ($name in @('small','small.en','medium.en','large-v3-turbo')) {
  $q = if ($name -in @('small','small.en')) { 'q5_1' } else { 'q5_0' }
  $dir = "C:/DawaModels/converted/$name"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  python models/convert-pt-to-ggml.py "C:/DawaModels/$name.pt" C:/src/whisper $dir
  if ($LASTEXITCODE) { throw "Conversion failed for $name" }
  ./build/bin/Release/whisper-quantize.exe "$dir/ggml-model.bin" "C:/DawaModels/ggml-$name-$q.bin" $q
  if ($LASTEXITCODE) { throw "Quantization failed for $name" }
}
```

For a local Transformers checkpoint, install `transformers` as well and run the other converter
with the checkpoint and original OpenAI Whisper checkout. Put each model's output in its own
directory.

```powershell
python models/convert-h5-to-ggml.py C:/DawaModels/local-transformers-checkpoint C:/src/whisper C:/DawaModels/converted
./build/bin/Release/whisper-quantize.exe C:/DawaModels/converted/ggml-model.bin C:/DawaModels/converted/model-q5_0.bin q5_0
```

Record the quantisation used for each candidate. Try `q8_0` as a comparison if
accuracy is the constraint. The benchmark optionally accepts a local Sunbird SALT large v3
conversion after Edwin has confirmed the download terms. It is an evaluation candidate only.
Keep every checkpoint and converted file outside the repository. [whisper.cpp conversion
scripts](https://github.com/ggml-org/whisper.cpp/tree/master/models)

## Run the benchmark on Windows

Return to the pharmacy repository root.

Open a Visual Studio developer PowerShell with C++ build tools, CMake, LLVM/libclang, the
repository-pinned Rust toolchain, pnpm and Node. Where LLVM is installed separately, set
`$env:LIBCLANG_PATH = 'C:\Program Files\LLVM\bin'`. Build the same Rust engine that the Tauri
app calls. The example expects the privately held recordings and stock fixture described in
[the recording guide](RECORDING-GUIDE.md).

```powershell
pnpm install --frozen-lockfile
pnpm --filter '@dawa/web^...' run build
cargo build --locked --release --manifest-path apps/desktop/voice-whisper/Cargo.toml
node scripts/voice-eval/evaluate.mjs --lines --repeat 3 --data C:/DawaVoiceEval --transcriber apps/desktop/voice-whisper/target/release/dawa-voice-eval.exe --model small=C:/DawaModels/ggml-small-q5_1.bin --model small.en=C:/DawaModels/ggml-small.en-q5_1.bin --model medium.en=C:/DawaModels/ggml-medium.en-q5_0.bin --model large-v3-turbo=C:/DawaModels/ggml-large-v3-turbo-q5_0.bin --beam 1 --beam 3 --out perf/voice-windows.json
pnpm --filter @dawa/desktop build:windows
```

Every model and beam is evaluated with and without hints. Add
`--model sunbird-salt-v3=C:/DawaModels/salt-v3-q5_0.bin` only after the download terms are resolved.
The JSON contains aggregate word error rate (case and punctuation folded), drug-name accuracy
after Voice sale matching, the number of product rows requiring a choice, model loading time,
and the measured times for 10-second clips. Accuracy compares the best eligible candidate for
each parsed line with the expected brand, generic, or product ID, in spoken order. Extra and
missing products count as errors. The confirmation screen preselects the top compatible product and shows an amber
advisory for sound-alike and close matches. Count these as preselected when evaluating errors.

On a four-core CPU machine, compare the median and slowest 10-second inference times with the
three-second budget. Keep cold start separate. Compare the joint line results, omissions,
unsupported requests and unsafe automatic selections with locally approved criteria.
An exact name can still have the wrong quantity. Record the number of independent
speakers and scripts separately from repeated timing passes. During
the installed-app check, repeat with the microphone to cover WebView2 capture and IPC.
