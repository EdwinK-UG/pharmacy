#!/usr/bin/env bash
# Runs in a fresh CI emulator only: a short start-and-sell check of one APK on an older Android.
# Never run it against a phone: it clears the app's data and may replace a system app.
#
#   android-older-phone.sh <apk> <abi> [<webview.apk> <version> [newer]]
#
# With a WebView APK, the emulator's own one is first shown to be too old for DawaTill (the app must
# say so in plain words), then replaced the way an update from the Play Store would on a real phone.
# CHECK names another check than the short one (see android-smoke.mjs).
# `newer` puts in a newer one than the emulator has. There the app must open with no message.
set -Eeuo pipefail

apk=$1
abi=$2
webview=${3:-}
wanted=${4:-}
newer=${5:-}
here=$(dirname "$0")
pkg=$(apkanalyzer manifest application-id "$apk")

# On any failure: the last screen, the open windows and why the app stopped, if it did.
problem() {
  trap - ERR
  adb exec-out screencap -p >"android-old-$abi-problem.png" || true
  screen | grep -oE 'text="[^"]+"' >&2 || true
  adb logcat -d -b crash 2>/dev/null | tail -60 >&2 || true
  adb logcat -d -s AndroidRuntime:E DEBUG:F libc:F RustStdoutStderr:V Tauri:V art:E 2>/dev/null |
    tail -80 >&2 || true
}
trap problem ERR

# Every call has a limit: an emulator that stops answering fails this check in minutes, not half an hour.
adb() { timeout --foreground 180 "$(type -P adb)" "$@"; }
ready() {
  adb wait-for-device
  for _ in $(seq 1 90); do
    if [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] &&
      adb shell pm path android 2>/dev/null | grep -q package:; then
      return 0
    fi
    sleep 2
  done
  echo "The emulator did not come back" >&2
  return 1
}
# Android's side of the connection restarts for this, and may drop out for a moment before or after it.
become_root() {
  for _ in 1 2 3; do
    adb root || true
    sleep 3
    ready
    if [ "$(adb shell id -u 2>/dev/null | tr -d '\r')" = 0 ]; then return 0; fi
    echo 'Not root yet; trying again'
  done
  return 1
}
describe() {
  echo "Android $(adb shell getprop ro.build.version.release | tr -d '\r')" \
    "(API $(adb shell getprop ro.build.version.sdk | tr -d '\r')," \
    "$(adb shell getprop ro.product.cpu.abilist | tr -d '\r'))"
  adb shell dumpsys webviewupdate | grep -i 'current webview' || true
}
open_app() { adb shell monkey -p "$pkg" -c android.intent.category.LAUNCHER 1 >/dev/null; }
# Text of the native window on screen, or nothing.
screen() {
  adb shell uiautomator dump /sdcard/dawa.xml >/dev/null 2>&1 || true
  adb shell cat /sdcard/dawa.xml 2>/dev/null || true
}
# Taps the middle of the element with this text.
tap_text() {
  local at left top right bottom
  at=$(screen | grep -oiE "text=\"$1\"[^>]*bounds=\"[^\"]*\"" | grep -oE '[0-9]+' | tail -4) || return 1
  read -r left top right bottom <<<"$(tr '\n' ' ' <<<"$at")"
  adb shell input tap $(((left + right) / 2)) $(((top + bottom) / 2))
}
expect_text() {
  local seen
  for _ in $(seq 1 30); do
    seen=$(screen)
    if grep -q "$1" <<<"$seen"; then return 0; fi
    # A slow emulator's own home screen sometimes freezes, and its window lies over the app.
    if grep -oiE 'text="[^"]* responding[^"]*"' <<<"$seen" | grep -qvi dawa; then
      tap_text Wait || true
    fi
    sleep 2
  done
  echo "Not on the screen: $1" >&2
  return 1
}

# This old emulator's own installer sometimes stops for good. A second try then works.
install() {
  for _ in 1 2 3; do
    if timeout --foreground 60 "$(type -P adb)" install -r --no-streaming --abi "$abi" "$apk"; then
      return 0
    fi
    echo 'The install did not finish; trying again'
    timeout --foreground 20 "$(type -P adb)" kill-server || true
    ready
  done
  return 1
}

ready
describe
install
adb shell dumpsys package "$pkg" | grep -E 'primaryCpuAbi|versionName' || true

if [ -n "$newer" ]; then
  become_root
  folder=$(adb shell pm path com.android.webview | tr -d '\r' | sed 's/^package://; s#/[^/]*$##')
  test -n "$folder"
  # Laid over the emulator's own folder, which newer versions do not let anyone change.
  adb shell mkdir -p /data/local/tmp/webview
  adb push "$webview" "/data/local/tmp/webview/webview.apk" >/dev/null
  adb shell "chmod 755 /data/local/tmp/webview && chmod 644 /data/local/tmp/webview/webview.apk"
  adb shell chcon -R u:object_r:system_file:s0 /data/local/tmp/webview
  adb shell setprop sys.boot_completed 0
  adb shell stop
  adb shell nsenter -t 1 -m -- mount -o bind /data/local/tmp/webview "$folder"
  adb shell "rm -rf /data/system/package_cache/*"
  adb shell start
  ready
  describe
  grep "versionName=$wanted" <<<"$(adb shell dumpsys package com.android.webview)" | head -1
elif [ -n "$webview" ]; then
  open_app
  expect_text 'cannot open on this phone yet'
  adb exec-out screencap -p >android-too-old.png
  echo 'An outdated WebView gets a plain message, not a blank screen'
  adb shell am force-stop "$pkg"

  become_root
  adb remount
  # x86 images keep it in /system/app/webview; a stale compiled copy must go with it.
  folder=$(adb shell pm path com.android.webview | tr -d '\r' | sed 's/^package://; s#/[^/]*$##')
  test "$folder" = /system/app/webview
  adb shell "rm -rf $folder/oat $folder/lib"
  adb push "$webview" "$folder/webview.apk"
  # Android unpacks the libraries of an installed app. For one put on the system disk, nobody does.
  mkdir -p webview-lib
  unzip -oqj "$webview" "lib/$abi/*" -d webview-lib
  adb shell mkdir -p "$folder/lib/$abi"
  for library in webview-lib/*.so; do adb push "$library" "$folder/lib/$abi/"; done
  adb shell "chmod 755 $folder/lib $folder/lib/$abi && chmod 644 $folder/webview.apk $folder/lib/$abi/*"
  # Android reads its system apps again when its own software starts. A full reboot of this old
  # emulator sometimes never comes back.
  adb shell setprop sys.boot_completed 0
  adb shell stop
  adb shell start
  ready
  describe
  grep "versionName=$wanted" <<<"$(adb shell dumpsys package com.android.webview)" | head -1
  adb shell pm clear "$pkg"
fi

adb shell pm grant "$pkg" android.permission.CAMERA
if [ -n "$newer" ]; then adb shell pm grant "$pkg" android.permission.BLUETOOTH_CONNECT; fi
open_app
if [ -z "$webview" ]; then
  # Too old for the camera reader, new enough to sell.
  expect_text 'cannot read barcodes with this phone'
  adb exec-out screencap -p >android-warning.png
  # The window's second button.
  tap_text continue
fi
timeout --foreground 900 node "$here/android-smoke.mjs" "$pkg" "${CHECK:-quick}"
adb exec-out screencap -p >"android-old-$abi.png"
crashes=$(adb logcat -d -b crash)
if grep -q "$pkg" <<<"$crashes"; then
  echo 'The app crashed during the check' >&2
  echo "$crashes" >&2
  exit 1
fi
