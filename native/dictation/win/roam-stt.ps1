# roam-stt.ps1 — the Windows side of Roam's dictation, the same child-process
# contract as the macOS helper: one JSON object per line on stdout, `stop` /
# `cancel` back on stdin.
#
# The recognizer is Windows' own (System.Speech, the desktop speech engine that
# ships with the OS and needs no install, no model download and no account). It
# is not as good as the macOS on-device models, but it is offline, free, and
# already on every machine — which is the point of using the platform's engine
# rather than bundling one.
#
# PowerShell is only the glue: a native host would be a C# project and a build
# step, and this needs neither.

param(
  [string]$Locale = "en-US",
  # Every language the take may be spoken in, comma separated, most likely
  # first. Windows' engine is one recognizer per installed language pack and
  # only one engine can hold the microphone, so unlike the macOS helper this
  # cannot listen in several at once — but it can pick the one the caller is
  # most likely to be speaking instead of whichever Windows happens to list
  # first. See SelectRecognizer.
  [string]$Locales = "",
  [switch]$Probe,
  [switch]$List,
  [string]$File = ""
)

$ErrorActionPreference = "Stop"

# Windows PowerShell 5.1 pipes stdout using the OEM code page (e.g. GBK on a
# zh-CN system), which the host decodes as UTF-8. Force UTF-8 so non-ASCII
# transcripts (and localized errors) survive the pipe.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Speech

function Emit($obj) {
  # Console.Out with an explicit flush: the parent parses line by line, and a
  # buffered partial is a word the user never sees appear.
  $json = $obj | ConvertTo-Json -Compress -Depth 5
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Fail($code, $message) {
  Emit @{ type = "error"; code = $code; message = $message }
  Emit @{ type = "end" }
  exit 2
}

$recognizers = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()

if ($List) {
  Emit @{ type = "locales"; locales = @($recognizers | ForEach-Object { $_.Culture.Name }) }
  Emit @{ type = "end" }
  exit 0
}

# The languages asked for, in the order they are worth trying. `zh_CN` and
# `zh-CN` are the same language spelled by two conventions, so both are tried.
$wanted = @()
if ($Locales) { $wanted = @($Locales -split "[,;\s]+" | Where-Object { $_ }) }
if ($wanted.Count -eq 0) { $wanted = @($Locale) }
$wanted = @($wanted | ForEach-Object { $_.Trim().Replace("_", "-") } | Where-Object { $_ })

# A wrong language does not fail here — it returns word salad — so the moment
# the language is known it is worth trying the caller's first choice before
# trusting the list order. Windows picks the engine by installed language pack,
# and a machine in a locale nobody installed simply has no recognizer: say that,
# because the fix is in Windows settings, not in this app.
function SelectRecognizer($list) {
  foreach ($w in $wanted) {
    $hit = $list | Where-Object { $_.Culture.Name -eq $w } | Select-Object -First 1
    if ($hit) { return $hit }
    # Same language, another region: still listens in that language.
    $lang = ($w -split "-")[0]
    $hit = $list | Where-Object { ($_.Culture.Name -split "-")[0] -eq $lang } | Select-Object -First 1
    if ($hit) { return $hit }
  }
  return $null
}

$info = SelectRecognizer $recognizers
if (-not $info) { $info = $recognizers | Select-Object -First 1 }
if (-not $info) { Fail "no-recognizer" "no Windows speech recognizer is installed" }

if ($Probe) {
  Emit @{ type = "probe"; speech = "authorized"; mic = "unknown"; locale = $info.Culture.Name; locales = $wanted; supported = $true; onDevice = $true }
  Emit @{ type = "end" }
  exit 0
}

try {
  $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine $info.Culture
} catch {
  Fail "engine-failed" $_.Exception.Message
}

$rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))

$script:lastText = ""
$script:stopped = $false
$script:done = $false
# Dictation arrives per utterance, so the transcript is what has already been
# accepted plus what the engine is currently hypothesising.
$script:accepted = ""
$script:localeName = $info.Culture.Name

function Finish($code, $message) {
  if ($script:done) { return }
  $script:done = $true
  try { $rec.RecognizeAsyncCancel() } catch { }
  if ($code) { Emit @{ type = "error"; code = $code; message = $message } }
  Emit @{ type = "final"; text = $script:lastText; locale = $script:localeName }
  Emit @{ type = "end" }
  exit 0
}

Register-ObjectEvent -InputObject $rec -EventName SpeechRecognized -Action {
  $text = $event.SourceEventArgs.Result.Text
  if ($text) {
    $script:accepted = ($script:accepted + " " + $text).Trim()
    $script:lastText = $script:accepted
  }
} | Out-Null

Register-ObjectEvent -InputObject $rec -EventName SpeechHypothesized -Action {
  $part = $event.SourceEventArgs.Result.Text
  if (-not $part) { return }
  $script:lastText = ($script:accepted + " " + $part).Trim()
  Emit @{ type = "partial"; text = $script:lastText }
} | Out-Null

Register-ObjectEvent -InputObject $rec -EventName RecognizeCompleted -Action {
  $script:lastText = $script:accepted
} | Out-Null

if ($File) {
  # File mode is how the engine is tested without a microphone: same recognizer,
  # same protocol, one fixed input.
  try {
    $rec.SetInputToWaveFile($File)
    Emit @{ type = "auth"; speech = "authorized"; mic = "unknown"; onDevice = $true; locale = $info.Culture.Name; locales = $wanted }
    Emit @{ type = "ready"; locale = $info.Culture.Name; locales = $wanted; file = $File }
    $res = $rec.Recognize()
    $script:lastText = if ($res) { $res.Text } else { "" }
    Finish $null $null
  } catch {
    Fail "engine-failed" $_.Exception.Message
  }
}

try {
  $rec.SetInputToDefaultAudioDevice()
} catch {
  Fail "mic-denied" $_.Exception.Message
}

try {
  $rec.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
} catch {
  Fail "engine-failed" $_.Exception.Message
}

Emit @{ type = "auth"; speech = "authorized"; mic = "granted"; onDevice = $true; locale = $info.Culture.Name; locales = $wanted }
Emit @{ type = "ready"; locale = $info.Culture.Name; locales = $wanted; onDevice = $true }

# stdin without blocking the recognition events: one async read at a time,
# polled from the main loop. A blocking ReadLine here would freeze the engine.
$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 512
$pending = $stdin.BeginRead($buffer, 0, $buffer.Length, $null, $null)
$deadline = (Get-Date).AddMinutes(5)

while (-not $script:done) {
  Start-Sleep -Milliseconds 60

  if ($pending.IsCompleted) {
    $n = $stdin.EndRead($pending)
    if ($n -le 0) {
      # Parent gone. The microphone must not outlive it.
      try { $rec.RecognizeAsyncCancel() } catch { }
      exit 3
    }
    $text = [System.Text.Encoding]::UTF8.GetString($buffer, 0, $n)
    foreach ($line in ($text -split "`n")) {
      switch ($line.Trim()) {
        "stop" { $script:stopped = $true; try { $rec.RecognizeAsyncStop() } catch { }; Finish $null $null }
        "cancel" { try { $rec.RecognizeAsyncCancel() } catch { }; exit 4 }
      }
    }
    $pending = $stdin.BeginRead($buffer, 0, $buffer.Length, $null, $null)
  }

  # Nothing keeps a mic open forever.
  if ((Get-Date) -gt $deadline) {
    $script:stopped = $true
    try { $rec.RecognizeAsyncStop() } catch { }
    Finish $null $null
  }
}

Finish $null $null