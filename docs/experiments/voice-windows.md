# Offline Voice Sale on Windows

These tests compare engineering options on synthetic speech. They do not measure order accuracy. Keep the experimental helper separate from the shipping Windows build until a representative, independently scored evaluation is available.

## Reproduction

On a disposable Windows x64 runner with Node 24, Git, CMake, Visual Studio C++ and PowerShell 7, start in the repository root and run the following command. Use a fresh directory. The script installs a temporary copy of DawaTill 0.5.5 and launches its first-run window. Never point it at an existing installation.

```powershell
./apps/voice/experiment/windows.ps1 -Work "$env:RUNNER_TEMP/voice-test"
```

The script checks the published installer, downloads pinned dependencies, synthesizes six generic clips locally and measures the release helper before rebuilding. The experiment uses a temporary copy of the C++ entry point and the pinned whisper.cpp revision. It enables GGML_LLAMAFILE, computes the vocabulary projection for the requested final row in greedy prompts and allocates scratch buffers in 256-frame increments. It retains the length and prompt selection of each request. The compact variant keeps the original Q5 blocks. The VNNI build is only for compatible AVX-512 CPUs. Do not distribute it as a universal executable. Retain the upstream kernel license if packaging an experimental binary.

The harness runs the web recovery and matching code with a 19-row synthetic catalogue. It times all local helper requests, including retries and the first model load, with six clips played twice. It uses predecoded 16 kHz PCM in Node. It excludes browser codec work, rendering and review. It samples the summed working sets of the desktop, its WebView2 descendants and the helper. Shared pages can count several times and the polling interval can miss peaks. The driver is outside the app tree. A fresh desktop window is different from an active, stocked POS.

## Observations

[First complete comparison](https://github.com/EdwinK-UG/pharmacy/actions/runs/50913111372) and [repeat with the updated matcher](https://github.com/EdwinK-UG/pharmacy/actions/runs/50914516551) both used four logical processors. Compare variants within each run.

| Helper | Mean seconds, first / repeat | Peak app MB, first / repeat |
|---|---:|---:|
| Release | 2.218 / 1.608 | 879 / 877 |
| Small tiled | 1.791 / 1.267 | 822 / 814 |
| Small tiled compact | 2.205 / 1.517 | 731 / 723 |
| Small VNNI compact | 1.646 / 1.145 | 731 / 727 |
| Small VNNI expanded | 1.479 / 1.047 | 814 / 810 |
| Base compact | 0.822 / 0.552 | 551 / 550 |

The repeat checked product, quantity, unit, strength and review flags together. Every Small variant agreed with the stock helper on the first suggestions across six unique clips, even though full results differed on one. Base agreed on only two. Agreement is not a correctness score. Neither low-memory WebView2 settings nor software rendering brought the sampled app tree below 500 MB. Keep the current human review step.
