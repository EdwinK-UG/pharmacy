# On-device Whisper for Voice sale

## Install on a till

The default model family is [OpenAI Whisper](https://github.com/openai/whisper#license). Use a
quantised whisper.cpp GGML file. Each till starts with an empty model configuration. OpenAI
Whisper medium.en Q5_0 with beam 1 is the provisional starting point. It matched all six expected
products with hints on three synthetic clips, and its 10-second clip took 2.17 seconds on a
four-thread Apple M1 run. Measure the four candidates on the target Windows laptop before
selecting the deployment size.

1. Obtain or quantise the chosen OpenAI checkpoint outside the repository. Keep the MIT
   copyright and licence notices with any copy you distribute.
2. Host that file on a domain you control. A bucket behind a dedicated HTTPS hostname works.
   Serve the object directly with a content length if available. The desktop installer uses
   HTTPS on port 443, with an exact host match and zero redirects. Put access controls at the
   hosting layer without embedding credentials or signed links in the URL.
3. On each Windows till create the `voice` folder under the Tauri local application data
   directory, normally `%LOCALAPPDATA%\ug.dawa.pharmacy.pos\voice`. If the installer uses a
   different application identifier, use that identifier. Add `allowed-hosts.json` in that folder
   as a JSON array of lowercase hostnames, for example `["models.example.com"]`. Leave existing
   application policy files and network allowlists as supplied.
4. Compute the file's hash in PowerShell using
   `(Get-FileHash -Algorithm SHA256 'C:\DawaModels\ggml-medium.en-q5_0.bin').Hash`.
5. In **More → Voice sale**, confirm owner access, enter the direct **Model URL** and **Expected
   SHA-256**, then select **Install speech model**. Wait for **Verified Whisper model installed**.
   A mismatch keeps the previous model selected and discards the temporary download. A verified
   model is kept under the till's app data directory. Use **Remove model** to clear it.

Model configuration is device-local. The model URL and hash form starts empty. The verified file
and its hash stay on the till. Roll out the updated app to every till before enabling the existing
synced Voice sale switch. [ADR-038](../../adr/038-voice-sale.md)

The panel selects verified desktop Whisper, then the browser's strictly local English recognizer,
then typing. The owner screen gives the active engine and the reason for a fallback. Test from
**Sell → Voice sale** with F6 or the hold-to-talk button. Capture is capped at 30 seconds and
downmixed and resampled in a WebView AudioWorklet. The release sends 16 kHz mono Float32 over
local IPC. English, temperature zero, and CPU inference are fixed. Close, add, sign-out and lock
discard live capture and pending results. Stock names are assembled in memory and used as the
initial prompt. Parsing, stock matching, sound-alike flags and confirmation use the same flow as
typed text. Windows x64 needs an AVX2-era CPU with BMI2, FMA and F16C for Whisper. Older
computers can use the existing fallback order.

## Model preparation

For a native OpenAI `.pt` checkpoint, install the converter's Python dependencies
(`torch` and `numpy`) in an environment outside DawaTill and run from whisper.cpp. Use
`small`, `small.en`, `medium.en` and `large-v3-turbo` as model names when preparing the matrix.

```powershell
python models/convert-pt-to-ggml.py C:/DawaModels/small.en.pt C:/src/whisper C:/DawaModels
cmake -S . -B build
cmake --build build --config Release --target whisper-quantize
./build/bin/Release/whisper-quantize.exe C:/DawaModels/ggml-small.en.bin C:/DawaModels/ggml-small.en-q5_0.bin q5_0
```

For a local Transformers checkpoint, install `transformers` as well and run the other converter
with the checkpoint and original OpenAI Whisper checkout. Put each model's output in its own
directory.

```powershell
python models/convert-h5-to-ggml.py C:/DawaModels/local-transformers-checkpoint C:/src/whisper C:/DawaModels/converted
./build/bin/Release/whisper-quantize.exe C:/DawaModels/converted/ggml-model.bin C:/DawaModels/converted/model-q5_0.bin q5_0
```

Use the same quantisation for each comparable candidate. Try `q8_0` as a comparison if
accuracy is the constraint. The benchmark optionally accepts a local Sunbird SALT large v3
conversion after Edwin has confirmed the download terms. It is an evaluation candidate only.
Keep every checkpoint and converted file outside the repository. [whisper.cpp conversion
scripts](https://github.com/ggml-org/whisper.cpp/tree/master/models)

## Run the benchmark on Windows

Open a Visual Studio developer PowerShell with C++ build tools, CMake, LLVM/libclang, the
repository-pinned Rust toolchain, pnpm and Node. Where LLVM is installed separately, set
`$env:LIBCLANG_PATH = 'C:\Program Files\LLVM\bin'`. Build the same Rust engine that the Tauri
app calls. The example expects the privately held recordings and stock fixture described in
[the recording guide](RECORDING-GUIDE.md).

```powershell
pnpm install --frozen-lockfile
pnpm --filter '@dawa/web^...' run build
cargo build --locked --release --manifest-path apps/desktop/voice-whisper/Cargo.toml
node scripts/voice-eval/evaluate.mjs --data C:/DawaVoiceEval --transcriber apps/desktop/voice-whisper/target/release/dawa-voice-eval.exe --model small=C:/DawaModels/ggml-small-q5_0.bin --model small.en=C:/DawaModels/ggml-small.en-q5_0.bin --model medium.en=C:/DawaModels/ggml-medium.en-q5_0.bin --model large-v3-turbo=C:/DawaModels/ggml-large-v3-turbo-q5_0.bin --beam 1 --beam 3 --out perf/voice-windows.json
pnpm --filter @dawa/desktop build:windows
```

Every model and beam is evaluated with and without hints. Add
`--model sunbird-salt-v3=C:/DawaModels/salt-v3-q5_0.bin` only after the download terms are resolved.
The JSON contains aggregate word error rate (case and punctuation folded), drug-name accuracy
after Voice sale matching, the number of product rows requiring a choice, model loading time,
and the measured times for 10-second clips. Accuracy compares the best eligible candidate for
each parsed line with the expected brand, generic, or product ID, in spoken order. Extra and
missing products count as errors. The confirmation screen still requires selection on sound-alike
and close matches.

On a four-core CPU machine, compare the median and slowest 10-second inference times with the
three-second budget. Include more than one 10-second clip and prefer the highest hinted drug-name
accuracy among configurations meeting the budget. If accuracy is tied, prefer lower word error
rate and then the smaller install. Update the deployment instructions and the default beam from
that run. Greedy decoding (beam 1) matched the hinted product accuracy of beam 3 for medium.en in
the synthetic run and was faster on the 10-second clip. During
the installed-app check, repeat with the microphone to cover WebView2 capture and IPC.
