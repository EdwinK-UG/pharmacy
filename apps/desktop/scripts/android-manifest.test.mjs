import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patchApp, patchGradle, patchManifest } from './android-manifest.mjs';

const GENERATED = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />

    <application
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:theme="@style/Theme.dawa_desktop"
        android:usesCleartextTraffic="\${usesCleartextTraffic}">
        <activity android:name=".MainActivity" />
    </application>
</manifest>
`;

test('adds the camera permission, an optional camera and no cloud backup', () => {
  const out = patchManifest(GENERATED);
  assert.match(out, /android\.permission\.CAMERA/);
  assert.match(out, /android\.hardware\.camera" android:required="false"/);
  assert.match(out, /<application\s+android:allowBackup="false"/);
  assert.match(out, /android\.permission\.INTERNET/);
  assert.match(out, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.match(out, /android:fullBackupContent="false"/);
  assert.match(
    out,
    /<activity android:windowSoftInputMode="adjustResize" android:name="\.MainActivity" \/>/,
  );
});

test('Bluetooth printers on old and new Android, with no scanning and no location', () => {
  const out = patchManifest(GENERATED);
  // Up to Android 11 the permission comes with the install; from Android 12 the user is asked.
  assert.match(out, /android\.permission\.BLUETOOTH" android:maxSdkVersion="30"/);
  assert.match(out, /android\.permission\.BLUETOOTH_CONNECT"/);
  assert.match(out, /android\.hardware\.bluetooth" android:required="false"/);
  assert.doesNotMatch(out, /BLUETOOTH_SCAN|BLUETOOTH_ADVERTISE|LOCATION/);
});

test('USB printers are optional and do not open the app by themselves', () => {
  const out = patchManifest(GENERATED);
  assert.match(out, /android\.hardware\.usb\.host" android:required="false"/);
  assert.doesNotMatch(out, /USB_DEVICE_ATTACHED/);
});

test('running it twice changes nothing the second time', () => {
  const once = patchManifest(GENERATED);
  assert.equal(patchManifest(once), once);
});

test('an allowBackup="true" from the template is turned off, not doubled', () => {
  const withBackup = GENERATED.replace('<application', '<application android:allowBackup="true"');
  const out = patchManifest(withBackup);
  assert.equal((out.match(/android:allowBackup=/g) ?? []).length, 1);
  assert.match(out, /android:allowBackup="false"/);
});

test('refuses a file that is not a manifest', () => {
  assert.throws(() => patchManifest('<html></html>'), /Not an Android manifest/);
});

test('the phone excludes both backup paths and exposes no raw credential plugin', async () => {
  const { readFileSync } = await import('node:fs');
  const source = (name) => readFileSync(new URL('../src-tauri/' + name, import.meta.url), 'utf8');
  const rules = source('android/data_extraction_rules.xml');
  for (const path of ['cloud-backup', 'device-transfer']) {
    const body = rules.split('<' + path + '>')[1].split('</' + path + '>')[0];
    for (const domain of [
      'root',
      'database',
      'sharedpref',
      'file',
      'external',
      'device_root',
      'device_file',
      'device_database',
      'device_sharedpref',
    ]) {
      assert.ok(body.includes('<exclude domain="' + domain + '" path="." />'));
    }
  }
  const phone = JSON.parse(source('capabilities/android.json'));
  assert.deepEqual(phone.platforms, ['android']);
  assert.deepEqual(
    phone.permissions.map((p) => p.identifier),
    ['opener:allow-open-url'],
  );
  assert.ok(!JSON.parse(source('capabilities/default.json')).platforms.includes('android'));
});

test('the shell keeps the last Jackson that runs on Android 7, in every module, once', () => {
  const generated = 'buildscript {\n}\n\nallprojects {\n    repositories {\n    }\n}\n';
  const out = patchGradle(generated);
  assert.ok(out.startsWith(generated.trimEnd()));
  assert.match(out, /startsWith\("com\.fasterxml\.jackson"\)\) useVersion\("2\.13\.5"\)/);
  assert.equal(patchGradle(out), out);
  assert.throws(() => patchGradle('plugins {}'), /build\.gradle/);
});

test('Voice sale: the microphone, and an engine in its own process that other apps cannot reach', () => {
  const out = patchManifest(GENERATED);
  assert.match(out, /android\.permission\.RECORD_AUDIO"/);
  assert.match(out, /android\.hardware\.microphone" android:required="false"/);
  assert.match(
    out,
    /<service android:name="\.VoiceService" android:process=":voice" android:exported="false" \/>\s*<\/application>/,
  );
  assert.equal((patchManifest(out).match(/VoiceService/g) ?? []).length, 1);
});

test('the speech model is kept uncompressed in the APK, once', () => {
  const generated = 'plugins {\n}\n\nandroid {\n    compileSdk = 36\n}\n';
  const out = patchApp(generated);
  assert.ok(out.startsWith(generated.trimEnd()));
  assert.match(out, /noCompress \+= "bin"/);
  assert.equal(patchApp(out), out);
  assert.throws(() => patchApp('plugins {}'), /build\.gradle/);
});
