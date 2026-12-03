#!/bin/sh
# Runs Chromium pinned to ONE CPU core (core 3). With three busy loops pinned to the same core (see
# e2e-testbuild/cold-start.spec.ts, COLD_UNIFORM=1) every Chromium thread, workers included, gets
# about a quarter of a core: a uniform ~4x slowdown, closer to an ordinary laptop with many tabs
# open than CDP's main-thread-only throttle. Test tooling only.
exec taskset -c 3 "${DAWA_REAL_CHROMIUM:?set DAWA_REAL_CHROMIUM}" "$@"
