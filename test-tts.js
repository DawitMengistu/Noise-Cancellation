const path = require("path");
const { synthesizeSpeech, playMp3, TMP_DIR, ensureTmpDir } = require("./audio");

const OUT_FILE = path.join(TMP_DIR, "test.mp3");
const SAMPLE = "Alex said: hello, this is a voice test.";

async function main() {
  ensureTmpDir();
  console.log("Generating speech...");
  await synthesizeSpeech(SAMPLE, OUT_FILE);
  console.log(`Saved: ${OUT_FILE}`);
  console.log(`Speaking: "${SAMPLE}"`);
  console.log("Playing on your speakers...");
  await playMp3(OUT_FILE);
  console.log("Done. Voice test finished.");
}

main().catch((err) => {
  console.error("Voice test failed:", err.message || err);
  process.exit(1);
});
