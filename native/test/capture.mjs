// Plays two quiet tones from two processes, records only one of them and checks what was heard
import { spawn } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { tmpdir } from "os";
import { join } from "path";

const capture = createRequire(import.meta.url)("../build/Release/voice_capture.node");
const RATE = 48000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const dir = mkdtempSync(join(tmpdir(), "voice-capture-"));
let failed = false;

function check(name, ok, detail) {
    console.log(`${ok ? "ok  " : "FAIL"} ${name} (${detail})`);
    failed ||= !ok;
}

function play(hz, seconds) {
    const frames = RATE * seconds;
    const wav = Buffer.alloc(44 + frames * 2);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + frames * 2, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(RATE, 24);
    wav.writeUInt32LE(RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(frames * 2, 40);
    for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(250 * Math.sin(2 * Math.PI * hz * i / RATE)), 44 + i * 2);
    const file = join(dir, `${hz}.wav`);
    writeFileSync(file, wav);
    return spawn("powershell", ["-NoProfile", "-Command", `Start-Sleep 1; (New-Object Media.SoundPlayer '${file}').PlaySync()`]);
}

// Goertzel: how strong one frequency is
function strength(samples, hz) {
    const k = 2 * Math.cos(2 * Math.PI * hz / RATE);
    let a = 0, b = 0;
    for (const sample of samples) [a, b] = [sample + k * a - b, a];
    return Math.sqrt(Math.max(0, a * a + b * b - k * a * b)) * 2 / samples.length;
}

const target = play(440, 3), other = play(1500, 3);
const exited = new Promise(resolve => target.on("exit", resolve));
const openedAt = Date.now();
await capture.open(target.pid);
check("opens quickly", Date.now() - openedAt < 1000, `${Date.now() - openedAt} ms`);

const runs = [];
const timer = setInterval(() => runs.push(...capture.drain().runs), 250);
await exited;
await sleep(200);
clearInterval(timer);
capture.close();
const closedAt = Date.now();
const last = capture.drain();
runs.push(...last.runs);

// Windows adds a dither of one step to silence, so only louder samples belong to the tone
const recorded = runs.flatMap(run => [...run.samples]);
const loud = sample => Math.abs(sample) > 5;
const samples = recorded.slice(recorded.findIndex(loud), recorded.findLastIndex(loud) + 1);
const seconds = samples.length / RATE;
check("whole sound recorded", Math.abs(seconds - 3) < 0.05, `${seconds.toFixed(2)} s of 3 s in ${runs.length} runs`);
check("target process heard", Math.abs(strength(samples, 440) - 250) < 25, `440 Hz at ${strength(samples, 440).toFixed(1)}`);
check("other process not heard", strength(samples, 1500) < strength(samples, 440) / 100, `1500 Hz at ${strength(samples, 1500).toFixed(2)}`);

const end = runs.at(-1).startMs + runs.at(-1).samples.length * 1000 / RATE;
let worst = 0;
for (let i = 1; i < runs.length; i++) worst = Math.max(worst, Math.abs(runs[i].startMs - runs[i - 1].startMs - runs[i - 1].samples.length * 1000 / RATE));
// The clock of the stream shifts once, by up to a few packets, when the process starts playing
check("runs follow each other", worst < 40, `largest gap ${worst.toFixed(2)} ms`);
check("same clock as Date.now()", Math.abs(end - closedAt) < 60, `ends ${(closedAt - end).toFixed(0)} ms before closing`);
check("stopped", !last.recording && !last.error, `recording ${last.recording}, error ${last.error}`);

for (let i = 0; i < 20; i++) {
    const opening = capture.open(process.pid).catch(() => { });
    if (i % 2) await opening;
    capture.close();
    await opening;
}
check("open and close 20 times", !capture.drain().recording, "no hang");

other.kill();
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failed ? 1 : 0);
