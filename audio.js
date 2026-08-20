const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { EdgeTTS } = require("node-edge-tts");

const execFileAsync = promisify(execFile);

const TMP_DIR = path.join(__dirname, "tmp");

function ensureTmpDir() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
}

async function synthesizeSpeech(text, outFile, options = {}) {
  ensureTmpDir();
  const tts = new EdgeTTS({
    voice: options.voice || "en-US-AriaNeural",
    lang: options.lang || "en-US",
    outputFormat: "audio-24khz-48kbitrate-mono-mp3",
    rate: options.rate || "+10%",
  });
  await tts.ttsPromise(text, outFile);
  return outFile;
}

async function playMp3(filePath) {
  const abs = path.resolve(filePath).replace(/'/g, "''");
  const script = `
    Add-Type -AssemblyName presentationCore
    $player = New-Object System.Windows.Media.MediaPlayer
    $player.Open([Uri]::new('${abs}'))
    $player.Volume = 1
    $player.Play()
    $deadline = (Get-Date).AddSeconds(10)
    while (-not $player.NaturalDuration.HasTimeSpan) {
      if ((Get-Date) -gt $deadline) { throw 'Timed out waiting for audio duration' }
      Start-Sleep -Milliseconds 50
    }
    Start-Sleep -Seconds ($player.NaturalDuration.TimeSpan.TotalSeconds + 0.4)
    $player.Stop()
    $player.Close()
  `;
  await execFileAsync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
    windowsHide: true,
  });
}

module.exports = {
  TMP_DIR,
  ensureTmpDir,
  synthesizeSpeech,
  playMp3,
};
