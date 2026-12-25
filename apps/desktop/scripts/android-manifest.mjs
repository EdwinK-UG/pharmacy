import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The Android phone app's manifest additions. `tauri android init` writes the Android project into
 * src-tauri/gen/android (git-ignored, like every generated folder); the APK workflow
 * (.github/workflows/android-apk.yml) runs this script after it, so the generated manifest also:
 *
 * - may use the camera (barcode and invoice photos in the page; Android asks the user once), and
 *   still installs on a phone without one;
 * - may talk to Bluetooth printers the person paired in the phone's settings. Android 12 and later
 *   ask the user (BLUETOOTH_CONNECT, asked in Print setup only); before that the older permission
 *   comes with the install. There is no scanning, so no location permission;
 * - may use the microphone for Voice sale (asked when the person presses the talk button), and runs
 *   its engine in a process of its own that no other app can reach (VoiceService.kt);
 * - may use a printer on a USB cable, and still installs on a phone that cannot. This needs no
 *   permission of the app: Android asks the user about each printer when it is plugged in and used;
 * - keeps the app's data out of Android's automatic cloud backup: the ledger and this device's
 *   keys live in the app's own storage, and a pharmacy's records must not go to a Google account
 *   by themselves.
 *
 * It also pins one library of the shell in the generated Gradle project (`patchGradle`), and keeps
 * the speech model uncompressed in the APK so it can be read from there (`patchApp`).
 *
 * Idempotent: running it twice changes nothing the second time.
 */

const ADDITIONS = [
  '<uses-permission android:name="android.permission.CAMERA" />',
  '<uses-feature android:name="android.hardware.camera" android:required="false" />',
  '<uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />',
  '<uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />',
  '<uses-feature android:name="android.hardware.bluetooth" android:required="false" />',
  '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
  '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
  '<uses-feature android:name="android.hardware.microphone" android:required="false" />',
  '<uses-feature android:name="android.hardware.usb.host" android:required="false" />',
];
const VOICE =
  '<service android:name=".VoiceService" android:process=":voice" android:exported="false" />';

/** Returns the manifest text with the additions; throws when the shape is not the one expected. */
export function patchManifest(xml) {
  if (!/<manifest\b[^>]*>/.test(xml) || !/<application\b/.test(xml)) {
    throw new Error('Not an Android manifest (no <manifest> or <application>)');
  }
  let out = xml;
  const missing = ADDITIONS.filter((line) => !out.includes(line));
  if (missing.length > 0) {
    out = out.replace(/(<manifest\b[^>]*>\r?\n?)/, (open) => {
      const nl = open.endsWith('\n') ? '' : '\n';
      return `${open}${nl}${missing.map((l) => `    ${l}\n`).join('')}`;
    });
  }
  out = out.replace(/<application\b[^>]*?>/s, (tag) => {
    if (/android:allowBackup\s*=/.test(tag)) {
      return tag.replace(/android:allowBackup\s*=\s*"[^"]*"/, 'android:allowBackup="false"');
    }
    return tag.replace(/<application\b/, '<application\n        android:allowBackup="false"');
  });
  if (!out.includes('android:dataExtractionRules=')) {
    out = out.replace(
      'android:allowBackup="false"',
      'android:allowBackup="false"\n        android:fullBackupContent="false"\n        android:dataExtractionRules="@xml/data_extraction_rules"',
    );
  }
  if (!out.includes(VOICE)) {
    out = out.replace(/([ \t]*)<\/application>/, `$1    ${VOICE}\n$1</application>`);
  }
  return out.replace(/<activity\b[^>]*>/g, (tag) => {
    if (
      !tag.includes('android:name=".MainActivity"') ||
      tag.includes('android:windowSoftInputMode=')
    )
      return tag;
    return tag
      .replace('<activity ', '<activity android:windowSoftInputMode="adjustResize" ')
      .replace('<activity\n', '<activity android:windowSoftInputMode="adjustResize"\n');
  });
}

/**
 * Tauri reads its plugin messages with Jackson 2.15, which needs Android 8 and stops the app at once
 * on Android 7 (`NoClassDefFoundError: java.lang.BootstrapMethodError`). 2.13 is the last line made
 * for Android 7 (SDK 24), the oldest Android this app installs on. Same library, same licence.
 */
const JACKSON = '2.13.5';

/** Returns the generated project's top-level build.gradle.kts with that pin at its end. */
export function patchGradle(gradle) {
  if (!/\ballprojects\s*\{/.test(gradle)) throw new Error('Not the generated build.gradle.kts');
  if (gradle.includes('com.fasterxml.jackson')) return gradle;
  return `${gradle.trimEnd()}

allprojects {
    configurations.all {
        resolutionStrategy.eachDependency {
            if (requested.group.startsWith("com.fasterxml.jackson")) useVersion("${JACKSON}")
        }
    }
}
`;
}

/** Returns the app's build.gradle.kts with the speech model left as it is. */
export function patchApp(gradle) {
  if (!/\bandroid\s*\{/.test(gradle)) throw new Error('Not the generated app/build.gradle.kts');
  if (gradle.includes('noCompress')) return gradle;
  return `${gradle.trimEnd()}

android {
    androidResources {
        noCompress += "bin"
    }
}
`;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  const path =
    process.argv[2] ?? resolve(here, '../src-tauri/gen/android/app/src/main/AndroidManifest.xml');
  const before = readFileSync(path, 'utf8');
  const after = patchManifest(before);
  if (after !== before) writeFileSync(path, after);
  const main = dirname(path);
  const gradle = resolve(main, '../../../build.gradle.kts');
  writeFileSync(gradle, patchGradle(readFileSync(gradle, 'utf8')));
  const app = resolve(main, '../../build.gradle.kts');
  writeFileSync(app, patchApp(readFileSync(app, 'utf8')));
  for (const [file, folder] of [
    ['PhonePlugin.kt', 'java/ug/dawa/pharmacy/pos'],
    ['BluetoothPrinters.kt', 'java/ug/dawa/pharmacy/pos'],
    ['UsbPrinters.kt', 'java/ug/dawa/pharmacy/pos'],
    ['PagePdf.kt', 'java/android/print'],
    ['VoiceLine.kt', 'java/ug/dawa/pharmacy/pos'],
    ['VoiceService.kt', 'java/ug/dawa/pharmacy/pos'],
    ['data_extraction_rules.xml', 'res/xml'],
  ]) {
    mkdirSync(resolve(main, folder), { recursive: true });
    copyFileSync(resolve(here, '../src-tauri/android', file), resolve(main, folder, file));
  }
  console.log(`Android manifest ready: ${path}`);
}
