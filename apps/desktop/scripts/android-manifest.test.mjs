import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patchManifest } from './android-manifest.mjs';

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
  assert.match(out, /<activity android:name="\.MainActivity" \/>/);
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
