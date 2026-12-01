// A speech.listen engine for the tests: prints the WAV's sample rate, length and loudness
// instead of a transcript, which proves what audio arrived without a model.
import { readFileSync } from "node:fs";

const b = readFileSync(process.argv[2]);
const rate = b.readUInt32LE(24);
const samples = (b.length - 44) / 2;
let sum = 0;
for (let i = 0; i < samples; i++) sum += (b.readInt16LE(44 + i * 2) / 32768) ** 2;
console.log(`rate ${rate} seconds ${(samples / rate).toFixed(2)} rms ${Math.sqrt(sum / samples).toFixed(3)}`);
