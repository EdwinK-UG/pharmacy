# DawaTill Voice

The Windows build runs install.mjs to compile whisper.cpp and package the CPU helper, licence and verified English Small Q5 model with the desktop app. Launch desktop once per login to start the helper. The Chrome app on the same machine can then use it. A Chrome site alone cannot install a system executable. Grant local network and microphone permissions if prompted.

For macOS development run `node apps/voice/install.mjs` from the repo with Node, CMake, Git and Xcode command line tools. The installer reuses the verified local model if present. Otherwise it downloads and verifies the full source model, then quantizes it. The per-user launch agent app.dawatill.voice runs at login. To stop it run `launchctl bootout gui/$(id -u)/app.dawatill.voice`. Remove the matching plist in ~/Library/LaunchAgents to disable subsequent login starts.

The helper binds 127.0.0.1:18796 and restricts browser origins. Only use on trusted machines. Local processes can impersonate a loopback service. It accepts 16 kHz mono signed 16-bit PCM and returns text. It does not persist recordings or receive the catalogue. The first order loads the model. Later orders reuse it. The browser falls back to local WebAssembly if the readiness check fails. No automatic switch after recording.

## Validation

With the helper running and Node 24, run `node apps/voice/benchmark.mjs ~/dawatill-speech-test`. The local research fixtures are not distributed. The benchmark reads the original WAV files from SQLite, sends only the samples to the helper and uses the web order parser and matcher with the CSV inventory. It approximates available units from dosage form. It times audio preparation, recognition and matching, excluding browser recording, compressed audio decoding, rendering and human review. The hit count requires quantity, unit and a product ID belonging to the prompted drug in sequence. This does not validate pack size or strength. Top five is a correction aid. Evaluate detected line counts and exact baskets separately.

## Confidence fallback

First decode with pharmacy vocabulary. Rank inventory name families by spelling, phonetic similarity, consonants, weighted substitutions and prefix overlap. Adjust for unit availability and the number of catalogue products per family. A match score below 0.45 on any line triggers one unprompted native pass. This threshold is a similarity score, not a probability. Merge by position only when both passes agree on quantities and units. Otherwise choose one intact reading. Require review for inferred units, phonetic collisions and second passes. Never treat a suggested pack as proof of the intended strength.
