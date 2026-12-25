# ADR-043 · Voice sale inside the Android app

- **Status:** Proposed (Android phase 8, moved forward; TEST builds only)
- **PLAN references:** `docs/android/PLAN.md` roadmap step 8, `apps/voice/README.md`

## Context

Voice sale checks doubtful orders against the pharmacy's stock in the recording itself. Only the
native engine in `apps/voice` can do that; the browser engine cannot. On Windows that engine is a
separate program with a small web server on this computer. Android does not let an app start such a
program reliably, and any other app on the phone could reach a local port.

The engine needs almost 400 MB while it works, or almost 480 in its faster form. Low-cost phones have 2 to 4 GB in all, and
the till must never stop because of it.

## Decision

1. **The same engine, called inside the app.** `apps/voice/android` compiles the same `main.cpp`,
   pinned whisper.cpp and patches with the NDK. A small stand-in for its web server library hands
   the calls over directly, so there is no port. `main.cpp` itself is unchanged.
2. **A process of its own.** `VoiceService` runs in a private Android process. When memory runs
   short, Android ends that process and the till goes on. The page then says that Voice sale
   stopped; the cart stays, and the next order starts the engine again. An engine that gives no
   answer within 85 seconds is ended the same way. The shared code sends an order in pieces of at most
   30 seconds, so this is the limit for one piece.
3. **The shared voice code is unchanged.** It keeps calling its usual address with `fetch`. On the
   phone only, `pos/phone-voice.ts` answers calls to that one address through the shell. The shell
   accepts the engine's eight calls and nothing else, each with a size limit.
4. **Off until the owner turns it on, on each phone.** Sell → **More actions** → **Voice sale on
   this phone**, for people who may change settings. Turning it on runs the engine on silence, once
   to load the model and once to time it.
   A phone that needs more than 20 seconds for a short order is told so, and it stays off.
5. **Which phones.** A 64-bit processor and about 3 GB of memory or more. Other phones get a
   sentence with the reason. A phone that is short of memory at the moment is told to close other
   apps. There are two builds of the engine, and the quicker one is used where the processor reports
   the instructions it needs. If a processor reports them wrongly, the engine would stop each time and
   the message would blame memory. The till is not affected.
6. **The microphone** is asked for at the talk button, never at the start of the app. A refusal is
   explained before the person has said anything.
7. **Memory is given back** when the app has been in the background for 8 seconds, when Android
   reports that memory is critical and nothing is being read (newer Android versions may not report
   it; they end the engine themselves), and after ten minutes without an
   order, as on Windows.
8. **The speech model is inside the APK**, uncompressed, and read from there. The build makes it from
   the published model and checks its size and SHA-256. It is never committed.
9. **It reads in the pauses, as on a computer** (#328), and a reading that is no longer needed ends at
   once (`apps/voice/drop.cpp`, shared with computers since #329). A "stop" may overtake its recording on
   the way to the engine, so the page repeats it until the reading has ended.
10. **The model's numbers get more room where the phone has it.** The model is stored in 5 bits a number,
   which a phone's processor is slow to unpack. On phones sold with 4 GB or more, with 800 MB free at
   that moment, the engine puts them into 8 bits while it loads the model (`apps/voice/android/wide.h`),
   as the Windows build does when it is made. The numbers are exactly the same, and the APK does not
   grow. The engine needs about 90 MB more. Other phones read the model as it is in the APK, as before.
   So does every phone on which the engine ended while the till was in use, until the app starts again:
   the phone may have been short of memory. `localStorage` `dawa.voice.wide` = `on` or `off` overrules
   all this on one phone.

## Measured

Everything here comes from GitHub's computers and computer voices. A real phone will differ; the owner's
check says how long it takes there.

One short order, with the model as it is in the APK and with its numbers widened:

| | As in the APK | Widened |
|---|---|---|
| Android 15 emulator, 4 GB: reading | 10.3 s | 2.6 s |
| The same: one stock check | 0.9 s | 0.3 s |
| The same: memory of the engine at most | 388 MB | 474 MB |
| Android 15 emulator, 3 GB: reading | 10.8 s | 3.1 s |
| The same: memory of the engine at most | 369 MB | 454 MB |
| ARM server, library for newer processors: reading | 1.2 s | 0.4 s |
| ARM server, library for every processor: reading | 1.7 s | 1.2 s |

In the emulator with 4 GB, **Stop & review** to the review took 3.9 seconds for one order and 8.9 for
two. Before, that was 9 to 16 and 43. The emulators have an Intel processor, so the ARM server is the
better guide to a phone.

Reading in the pauses saves the time between the last pause and **Stop & review**. With the small model in
the emulator and four seconds of silence before the tap, the wait was 8.9 seconds instead of 13.0. It does
not make the reading itself faster, and it is more work for the processor: up to about three and a half
times as much for a list of six orders with a pause after each, because each pause reads the list again
from the start. For a short order it is about the same. A dropped reading ended in 30 to 149 ms, and the
same sound read before and after one gave the same words 36 times out of 36. Battery use was not measured.

## Consequences

- No change to the schema, ops, sync, or the Chrome and Windows app.
- Two more Android permissions, `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS`. No new library: the
  engine is already part of DawaTill. Its licences are in the APK (`apps/voice/android/NOTICE.txt`).
- The TEST APK grows by about 180 MB. How real users should get the model is Edwin's decision.
- Recordings stay in memory, are never written to storage and never leave the phone.
- Phones with a 32-bit system get no Voice sale, even when the processor could run 64-bit.
