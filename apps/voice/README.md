# DawaTill Voice

The Windows build runs install.mjs to compile whisper.cpp and package the CPU helper, licence and verified English Small Q5 model with the desktop app. On Windows the build expands verified Q5 blocks losslessly to aligned 8-bit storage, checks both output hashes and runs a synthetic inference before packaging. The helper memory-maps these weights, reuses four CPU workers and selects the tiled kernel on ARM builds with dot-product support. Other CPUs use ggml’s native kernels. The Visual C++ runtime is linked into the helper, and the build stops if it is not, because a pharmacy's computer may not have it. The x64 build needs a processor with AVX2. Without one the helper cannot run and the app uses the browser's reading. Launch desktop once per login to start the helper. The Chrome app on the same machine can then use it. A Chrome site alone cannot install a system executable. Grant local network and microphone permissions if prompted.

For macOS development run `node apps/voice/install.mjs` from the repo with Node, CMake, Git and Xcode command line tools. The installer reuses the verified local model if present. Otherwise it downloads and verifies the full source model, then quantizes it. The per-user launch agent app.dawatill.voice runs at login. To stop it run `launchctl bootout gui/$(id -u)/app.dawatill.voice`. Remove the matching plist in ~/Library/LaunchAgents to disable subsequent login starts.

On a Mac with an Apple chip the helper reads on the graphics chip through ggml's Metal backend. The first start after an installation prepares the graphics code for about 20 seconds, which the installer does with `dawa-voice --check-model <model>`. Later starts take about a second. If the graphics chip cannot be used or gives up, the helper reads on the processor instead. Set `DAWA_VOICE_CPU=1` in the launch agent's environment to use only the processor. Windows is unchanged and uses the processor.

The helper binds 127.0.0.1:18796 and restricts browser origins. Only use on trusted machines. Local processes can impersonate a loopback service. It accepts 16 kHz mono signed 16-bit PCM and returns text. To recheck a doubtful order the page also sends product names and strengths from stock. The helper keeps the last recording's encoded audio and up to 20,000 tokenized names in memory until the next recording, ten quiet minutes or exit. It writes neither to disk and sends nothing anywhere. The model loads when a recording starts and later orders reuse it. After ten minutes without a recording the helper releases it, and with it nearly all of its memory, until the next one. The browser falls back to local WebAssembly if the readiness check fails. No automatic switch after recording.

## Validation

With the helper running and Node 24, run `node apps/voice/benchmark.mjs ~/dawatill-speech-test`. The local research fixtures are not distributed. The benchmark reads the original WAV files from SQLite, sends only the samples to the helper and uses the web order parser and matcher with the CSV inventory. It approximates available units from dosage form. It times audio preparation, recognition and matching, excluding browser recording, compressed audio decoding, rendering and human review. The hit count requires quantity, unit and a product ID belonging to the prompted drug in sequence. This does not validate pack size or strength. Top five is a correction aid. Evaluate detected line counts and exact baskets separately.

## In the Android app

`android/` builds this same engine as a library for the phone app: `main.cpp`, the pinned source and the patches are unchanged. `android/httplib.h` stands in for the web server library and hands each call over directly, so a phone has no open port. `android/wide.h` puts the model's 5-bit numbers into 8 bits while it loads, as `pack.mjs` does for Windows: the numbers are the same, the reading is faster and the engine needs about 90 MB more memory. It does so on phones sold with 4 GB or more that have 800 MB free at that moment. Others read the model as it is in the APK, and so does a phone where Android had to end the engine, until the app starts again. For support, `localStorage.setItem('dawa.voice.wide', 'off')` or `'on'` decides it for one phone, from the next time the engine loads the model. The app runs it in an Android process of its own (`VoiceService.kt`). `apps/desktop/scripts/android-voice.mjs` builds it for each processor and packs the verified model. See [ADR-043](../../docs/adr/043-android-voice-sale.md).

On a computer with a 64-bit ARM processor, `node apps/desktop/scripts/android-voice.mjs check <wav> <name> <words after it>` builds both ARM kinds with the phone's settings, compares every number of the model in both formats, and reads the recording with each.

To try that library on another computer, configure `apps/voice/android` with CMake and run `voice-check <model> numbers`, or `voice-check <model> <narrow or wide> <samples> <words after the name> <name in stock>...`.

## Rechecking orders against stock

Whisper writes unfamiliar medicine names as everyday words. The recording usually still separates them, so the page asks the helper how well whole orders built from stock fit the same recording. Nothing is encoded twice. `voice-search-impl.h` is compiled into whisper.cpp through `search.patch` and reuses the decoder cache.

1. `/orders` returns the text and a `take` number. A recording over 30 seconds is read in parts. `/orders/time` finds where the last order of a part starts, and that order is read again whole in the next part.
2. The page splits the text into orders. An order with a close and unrivalled name is left alone.
3. For any other order `/orders/search` scores stock names in the spoken word order, next to the words first heard. Scores are full readings and directly comparable.
4. If the result is not clear, a second look adds the closest names to the prompt and scores them again without the recording. That shows how much of a score is only the decoder's habit of writing common words.
5. An order between others that is still unclear, but has a likely answer in stock, is cut out of the recording and read once more on its own. It is accepted if that finds the same medicine in the same strength.
6. The page suggests a product only when it is more likely right than wrong. Otherwise it shows what was heard and lists possible matches. Weights were fitted on separate recordings of single orders, with each medicine in stock and with it removed.

Names in the national medicines register compete too (`apps/web/src/pos/voice-register.json`, loaded with the first recording). When one that stock does not have fits the recording best, the row says so instead of showing a stocked medicine with a similar name. The file is written from the register by a test. After `pnpm nda:build` run `pnpm --filter @dawa/web exec vitest run voice-register -u`.

The first 30 seconds of a longer recording are read while the rest is still being spoken, which leaves less to do after Stop. Nothing is shown before Stop, and if anything fails the whole recording is read afterwards as usual. Everything so far is also read in each pause of 0.4 seconds, as if it were the whole list. If nothing more is said before Stop, that reading is the result. Otherwise it is dropped and everything is read again, but rechecks of the same words are kept. `saidMore` in `voice-reread.ts` decides whether anything was said, and if in doubt it reads again. This needs a helper that can drop a reading (`X-Dawa-Stop` header, `POST /orders/stop`), so that Stop never waits for one that is no longer needed. `localStorage.setItem('dawa.voice.ahead', 'off')` switches all reading before Stop off on one computer.

A strength that was heard is never replaced by another one. The only exception is a teen and ten pair such as 14 and 40 when the heard strength is not stocked. The page then shows both. A suggestion always needs confirmation, and a unit is never derived from Each.

`/ready` still answers `dawa-native-1`. The `X-Dawa-Search` header tells the page that rechecks are available. With an older helper the page keeps the confidence fallback below. To switch rechecks off on one computer run `localStorage.setItem('dawa.voice.reread', 'off')` in the page's console.

`/orders/search` and `/orders/time` accept only JSON from the allowed origins, limit names, texts and size, and answer 409 when another recording has replaced the take.

## Confidence fallback

First decode with pharmacy vocabulary. Rank inventory name families by spelling, phonetic similarity, consonants, weighted substitutions and prefix overlap. Adjust for unit availability and the number of catalogue products per family. A match score below 0.45 on any line triggers one unprompted native pass. This threshold is a similarity score, not a probability. Merge by position only when both passes agree on quantities and units. Otherwise choose one intact reading. Require review for inferred units, phonetic collisions and second passes. Never treat a suggested pack as proof of the intended strength.
