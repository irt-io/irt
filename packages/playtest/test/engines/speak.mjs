// A speech.speak engine for the tests: writes a 440 Hz tone at 24 kHz, 60 ms for each
// character of the text on stdin, instead of speech. A text that starts with "slowly" takes a
// second to synthesise.
import { readFileSync, writeFileSync } from "node:fs";

const text = readFileSync(0, "utf8");
const rate = 24_000;
const n = Math.round(rate * 0.06 * text.length);
const b = Buffer.alloc(44 + n * 2);
b.write("RIFF", 0);
b.writeUInt32LE(36 + n * 2, 4);
b.write("WAVEfmt ", 8);
b.writeUInt32LE(16, 16);
b.writeUInt16LE(1, 20);
b.writeUInt16LE(1, 22);
b.writeUInt32LE(rate, 24);
b.writeUInt32LE(rate * 2, 28);
b.writeUInt16LE(2, 32);
b.writeUInt16LE(16, 34);
b.write("data", 36);
b.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.5 * 32767), 44 + i * 2);
setTimeout(() => writeFileSync(process.argv[2], b), text.startsWith("slowly") ? 1000 : 0);
