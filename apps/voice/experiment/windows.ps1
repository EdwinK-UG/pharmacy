# Run only on a disposable Windows test machine. All files stay under the test directory.
param([Parameter(Mandatory)][string]$Work)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$voice = Split-Path $PSScriptRoot
$revision = '96ec4d9823e9d0211944172da35f9f29134af990'
New-Item -ItemType Directory -Path $Work | Out-Null
Set-Location $Work
function Assert-FileHash($File, $Hash) {
  if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Hash) { throw "Unexpected hash for $File" }
}
# Only the stock helper and the packed model are changed between launches.
curl.exe --retry 3 -fsSL https://downloads.dawatill.app/DawaTill-Setup-0.5.5.exe -o setup.exe
Assert-FileHash setup.exe 500993dc242e2dc239e7b8ff5f6ea6af943eebd9c29e0246bb19fff37f242a2d
$dir = Join-Path $Work 'app'
$setup = Start-Process "$Work/setup.exe" -ArgumentList '/S', "/D=$dir" -Wait -PassThru
if ($setup.ExitCode) { throw 'Installation failed' }
$app = Get-ChildItem $dir -Filter *.exe | Where-Object { $_.Name -notmatch 'uninstall' } | Select-Object -First 1
if (!$app) { throw 'Application not found' }
$resource = Join-Path $dir 'voice'
Assert-FileHash "$resource/small.weights" 5e1903603902a70e1c735de6b07fb21c705e39fd1d8e6a44e2cb97c4670eac0d
# Generate six synthetic takes locally. No fixture download or artifact uploads.
curl.exe --retry 3 -fsSL https://registry.npmjs.org/mespeak/-/mespeak-2.0.2.tgz -o synth.tgz
$hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes("$Work/synth.tgz")))
if ($hash -cne 'vrSqilK/IXXpgPqyFQjuJLqwO6TYgVXd84hGj76F1jQ/DEBna4wjSntyTz/zlaH/6oJm8cRj50AkpKcLzQiuxQ==') { throw 'Bad speech generator' }
New-Item -ItemType Directory -Path node_modules/mespeak -Force | Out-Null
tar -xzf synth.tgz -C node_modules/mespeak --strip-components=1
Copy-Item "$PSScriptRoot/generate.mjs" .
node generate.mjs
function Measure-Voice([string]$Label) {
  Write-Host "Testing $Label"
  $shell = Start-Process $app.FullName -PassThru
  try {
    Start-Sleep 12
    $shell.Refresh()
    if ($shell.HasExited -or !$shell.MainWindowHandle) { throw 'No desktop window' }
    $ready = Invoke-RestMethod 'http://127.0.0.1:18796/ready' -Headers @{ Origin = 'http://tauri.localhost' } -TimeoutSec 5
    if ($ready -ne 'dawa-native-1') { throw 'Helper unavailable' }
    # Snapshot only this launch's process tree. Track new child processes each sample.
    $peak = 0
    $privatePeak = 0
    $helperPeak = 0
    $samples = 0
    $test = Start-Process node.exe -ArgumentList "`"$PSScriptRoot/run.mjs`"" -PassThru -NoNewWindow
    do {
      $all = Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount
      $ids = @($shell.Id)
      do {
        $added = @($all | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids } | Select-Object -ExpandProperty ProcessId)
        $ids += $added
      } while ($added.Count)
      $tree = @($all | Where-Object { $_.ProcessId -in $ids })
      $helper = @($tree | Where-Object Name -eq 'dawa-voice.exe')
      if ($helper.Count -ne 1) { throw 'Missing voice process' }
      $peak = [math]::Max([double]$peak, [double](($tree | Measure-Object WorkingSetSize -Sum).Sum))
      $privatePeak = [math]::Max([double]$privatePeak, [double](($tree | Measure-Object PrivatePageCount -Sum).Sum))
      $helperPeak = [math]::Max([double]$helperPeak, [double]$helper[0].WorkingSetSize)
      $samples++
      Start-Sleep -Milliseconds 250
    } while (!$test.HasExited)
    $test.WaitForExit()
    if ($test.ExitCode) { throw 'Load test failed' }
    if (!($tree.Name -contains 'msedgewebview2.exe')) { throw 'Missing WebView2' }
    Write-Host "$Label samples=$samples processes=$($tree.Count) peakWorkingSetMB=$($peak/1e6) peakPrivateCommitMB=$($privatePeak/1e6) peakHelperWorkingSetMB=$($helperPeak/1e6)"
  } finally {
    if (!$shell.HasExited) { Stop-Process -Id $shell.Id -Force }
    Start-Sleep 3
  }
}
Measure-Voice 'release'
git init --quiet src
git -C src fetch --depth 1 https://github.com/ggml-org/whisper.cpp.git $revision
git -C src checkout --detach FETCH_HEAD
Push-Location src
cmake -P "$voice/apply-windows.cmake"
git apply --ignore-space-change "$PSScriptRoot/last-token.patch"
Pop-Location
cmake -S $voice -B build "-DFETCHCONTENT_SOURCE_DIR_WHISPER_SRC=$Work/src" -DGGML_LLAMAFILE=ON
cmake --build build --config Release --target dawa-voice whisper-quantize --parallel 3
cmake --install build --config Release --component Voice --prefix $resource
Measure-Voice 'tiled'
curl.exe --retry 3 -fsSL https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin -o original.bin
Assert-FileHash original.bin c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d
& ./build/tools/whisper-quantize.exe original.bin q5.bin q5_0
Copy-Item "$voice/pack.mjs" .
node --input-type=module -e "import {pack} from './pack.mjs'; pack('q5.bin','app/voice',{compact:true})"
Measure-Voice 'tiled-compact'
