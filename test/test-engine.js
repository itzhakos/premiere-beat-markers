// Node test harness: synthetic click tracks + real files through the decoder.
// Usage: node test/test-engine.js [audio files...]
const path = require('path');
const fs = require('fs');
const os = require('os');
const child_process = require('child_process');
const Engine = require('../extension/js/beat-engine.js');
const Decode = require('../extension/js/decode.js');
const nm = { fs, os, path, child_process, platform: process.platform };

function synth(bpm, seconds, sr, opts = {}) {
    const n = Math.floor(seconds * sr);
    const x = new Float32Array(n);
    const period = 60 / bpm;
    const offset = opts.offset || 0.137;
    // sustained "pad" + noise bed so it is not a pure click track
    for (let i = 0; i < n; i++) {
        const t = i / sr;
        x[i] = 0.08 * Math.sin(2 * Math.PI * 220 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.25 * t)) + (Math.random() - 0.5) * 0.02;
    }
    // kick on every beat, snare-ish noise burst on 2 and 4, hats on 8ths
    let k = 0;
    for (let t0 = offset; t0 < seconds; t0 += period, k++) {
        const s0 = Math.floor(t0 * sr);
        const kickLen = Math.floor(0.12 * sr);
        for (let i = 0; i < kickLen && s0 + i < n; i++) {
            const tt = i / sr;
            x[s0 + i] += 0.8 * Math.exp(-tt * 25) * Math.sin(2 * Math.PI * (60 + 80 * Math.exp(-tt * 40)) * tt);
        }
        if (k % 2 === 1) {
            const snLen = Math.floor(0.08 * sr);
            for (let i = 0; i < snLen && s0 + i < n; i++) x[s0 + i] += 0.4 * Math.exp(-i / sr * 40) * (Math.random() - 0.5);
        }
        const h0 = Math.floor((t0 + period / 2) * sr), hLen = Math.floor(0.03 * sr);
        for (let i = 0; i < hLen && h0 + i < n; i++) x[h0 + i] += 0.15 * Math.exp(-i / sr * 120) * (Math.random() - 0.5);
    }
    return { samples: x, sr, truth: { bpm, offset } };
}

function writeWavStereo(file, mono, sr) {
    const n = mono.length, bytes = 44 + n * 4;
    const b = Buffer.alloc(bytes);
    b.write('RIFF', 0); b.writeUInt32LE(bytes - 8, 4); b.write('WAVE', 8);
    b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
    b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
    b.write('data', 36); b.writeUInt32LE(n * 4, 40);
    for (let i = 0; i < n; i++) {
        const v = Math.max(-1, Math.min(1, mono[i])) * 32767;
        b.writeInt16LE(v | 0, 44 + i * 4); b.writeInt16LE((v * 0.7) | 0, 46 + i * 4);
    }
    fs.writeFileSync(file, b);
}

function report(label, res, truth) {
    const g = res.grid;
    let line = `${label}: tempo=${res.tempo.bpm} (strength ${res.tempo.strength.toFixed(2)}) beats=${res.beats.length}`;
    if (g) line += ` gridBPM=${g.bpm.toFixed(2)} phase=${g.phase.toFixed(3)}s resid=${g.residualMs.toFixed(1)}ms`;
    line += ` cands=[${res.tempo.candidates.map(c => c.bpm).join(', ')}]`;
    console.log(line);
    if (truth) {
        // accept any octave of the true tempo; beats must land on the finer of the two grids
        let bpmOk = false;
        for (const m of [0.25, 0.5, 1, 2, 4]) if (Math.abs(g.bpm - truth.bpm * m) < 0.5) bpmOk = true;
        const fine = Math.max(truth.bpm, g.bpm), period = 60 / fine;
        let errs = [];
        for (const b of res.beats) {
            const k = Math.round((b - truth.offset) / period);
            errs.push(Math.abs(b - (truth.offset + k * period)) * 1000);
        }
        errs.sort((a, b) => a - b);
        const med = errs[errs.length >> 1], max = errs[errs.length - 1];
        const gridOk = g.residualMs < 25;
        // strict: when the tempo is not doubled, beats must sit ON the true beats (not between them)
        let strictOk = true, strictTxt = '';
        if (g.bpm < truth.bpm * 1.5) {
            const on = onBeatShare(res.beats, truth);
            strictOk = on >= 0.95;
            strictTxt = `, on the beat ${(on * 100).toFixed(0)}%`;
        }
        const ok = bpmOk && med < 25 && gridOk && strictOk;
        console.log(`   truth ${truth.bpm} BPM: steady=${g.steady} beat error median ${med.toFixed(1)}ms max ${max.toFixed(1)}ms, grid resid ${g.residualMs.toFixed(1)}ms${strictTxt} -> ${ok ? 'PASS' : 'FAIL'}`);
        return ok;
    }
    return true;
}

// share of beats within 40 ms of a true beat
function onBeatShare(beats, truth) {
    const period = 60 / truth.bpm;
    let on = 0;
    for (const b of beats) {
        const k = Math.round((b - truth.offset) / period);
        if (Math.abs(b - (truth.offset + k * period)) < 0.04) on++;
    }
    return beats.length ? on / beats.length : 0;
}

function addKick(x, sr, t0, gain) {
    const s0 = Math.floor(t0 * sr), len = Math.floor(0.12 * sr);
    for (let i = 0; i < len && s0 + i < x.length; i++) {
        const tt = i / sr;
        x[s0 + i] += gain * Math.exp(-tt * 25) * Math.sin(2 * Math.PI * (60 + 80 * Math.exp(-tt * 40)) * tt);
    }
}
function addHat(x, sr, t0, gain) {
    const s0 = Math.floor(t0 * sr), len = Math.floor(0.04 * sr);
    let prev = 0;
    for (let i = 0; i < len && s0 + i < x.length; i++) {
        const r = Math.random() - 0.5;
        x[s0 + i] += gain * Math.exp(-i / sr * 90) * (r - prev); // differenced noise = bright
        prev = r;
    }
}

// The case that fooled v1.0 on a real song: steady tempo, kick on the beat, loud hi-hat between
// the beats, and long sections where the kick is much quieter than the hat.
function synthOffbeatTrap(bpm, seconds, sr) {
    const n = Math.floor(seconds * sr), x = new Float32Array(n), period = 60 / bpm, offset = 0.21;
    for (let i = 0; i < n; i++) x[i] = (Math.random() - 0.5) * 0.01 + 0.05 * Math.sin(2 * Math.PI * 330 * i / sr);
    const quiet = t => (t > 20 && t < 42) || (t > 46 && t < 70) || t > 82;
    for (let t0 = offset; t0 < seconds - 0.3; t0 += period) {
        addKick(x, sr, t0, quiet(t0) ? 0.1 : 0.8);
        addHat(x, sr, t0 + period / 2, 0.7);
    }
    return { samples: x, sr, truth: { bpm, offset } };
}

// Tempo that keeps speeding up: a constant grid must NOT be forced onto this.
function synthAccelerando(bpmFrom, bpmTo, seconds, sr) {
    const n = Math.floor(seconds * sr), x = new Float32Array(n), times = [];
    for (let i = 0; i < n; i++) x[i] = (Math.random() - 0.5) * 0.01;
    let t = 0.2;
    while (t < seconds - 0.3) {
        times.push(t);
        addKick(x, sr, t, 0.8);
        const bpm = bpmFrom + (bpmTo - bpmFrom) * (t / seconds);
        addHat(x, sr, t + 30 / bpm, 0.2);
        t += 60 / bpm;
    }
    return { samples: x, sr, times };
}

(async () => {
    let allOk = true;
    for (const [bpm, secs] of [[128, 60], [92, 60], [174, 45], [70, 60]]) {
        const s = synth(bpm, secs, 22050);
        const t = Date.now();
        const res = await Engine.analyze(s.samples, s.sr, {}, null);
        allOk = report(`synthetic ${bpm}bpm ${secs}s (${Date.now() - t}ms)`, res, s.truth) && allOk;
    }
    // decoder round trip: stereo 44.1k WAV -> afconvert -> mono 22050
    const wav = path.join(os.tmpdir(), 'bm_test_stereo.wav');
    const s = synth(120, 30, 44100);
    writeWavStereo(wav, s.samples, 44100);
    try {
        const dec = await Decode.decodeFile(nm, wav, 22050, m => console.log('   ' + m));
        console.log(`decoder=${dec.decoder} sr=${dec.sr} samples=${dec.samples.length} (expected ~${30 * 22050})`);
        const res = await Engine.analyze(dec.samples, dec.sr, {}, null);
        allOk = report('decoded stereo wav 120bpm', res, s.truth) && allOk;
        const dec2 = await Decode.decodeWithFfmpeg(nm, wav, 22050);
        console.log(`ffmpeg path ok: sr=${dec2.sr} samples=${dec2.samples.length}`);
    } finally { try { fs.unlinkSync(wav); } catch (e) {} }

    // long-file timing (10 minutes synthetic)
    const long = synth(126, 600, 22050);
    let t0 = Date.now();
    const resLong = await Engine.analyze(long.samples, long.sr, {}, null);
    allOk = report(`synthetic 126bpm 600s (${Date.now() - t0}ms)`, resLong, long.truth) && allOk;

    // steady song with a loud off-beat hi-hat: beats must stay on the kick, tempo must be exact
    {
        const trap = synthOffbeatTrap(109, 100, 22050);
        const res = await Engine.analyze(trap.samples, trap.sr, {}, null);
        const rawOn = onBeatShare(res.trackedBeats, trap.truth);
        console.log(`off-beat trap 109bpm 100s: raw tracker on the beat ${(rawOn * 100).toFixed(0)}% (this is what v1.0 used)`);
        let ok = report('off-beat trap 109bpm 100s', res, trap.truth);
        if (!res.grid.steady) { console.log('   expected a steady grid -> FAIL'); ok = false; }
        if (Math.abs(res.bpm - 109) > 0.05) { console.log(`   expected 109 BPM, got ${res.bpm} -> FAIL`); ok = false; }
        // half-beat toggle moves the beats between the true beats, and back again
        const before = res.beats.slice();
        Engine.shiftHalfBeat(res);
        const shifted = onBeatShare(res.beats, trap.truth);
        Engine.shiftHalfBeat(res);
        const restored = res.beats.length === before.length && res.beats.every((b, i) => b === before[i]);
        console.log(`   half-beat shift: on the beat ${(shifted * 100).toFixed(0)}% while shifted, restored=${restored} -> ${shifted < 0.05 && restored ? 'PASS' : 'FAIL'}`);
        if (!(shifted < 0.05 && restored)) ok = false;
        // a tempo typed by the user is kept to the digit
        Engine.retrack(res, 109.5, { exact: true });
        if (res.bpm !== 109.5) { console.log(`   typed tempo not kept: ${res.bpm} -> FAIL`); ok = false; }
        // the half-tempo button lands on a steady grid at half the tempo
        Engine.retrack(res, 54.5, {});
        const halfOk = res.grid.steady && Math.abs(res.bpm - 54.5) < 0.05 && onBeatShare(res.beats, trap.truth) >= 0.95;
        console.log(`   /2 -> ${res.bpm.toFixed(2)} BPM steady=${res.grid.steady} -> ${halfOk ? 'PASS' : 'FAIL'}`);
        allOk = ok && halfOk && allOk;
    }

    // tempo that drifts: no steady grid, beats come from the tracker
    {
        const acc = synthAccelerando(100, 114, 60, 22050);
        const res = await Engine.analyze(acc.samples, acc.sr, {}, null);
        const usesTracker = res.beats === res.trackedBeats;
        let near = 0;
        for (const b of res.beats) if (acc.times.some(t => Math.abs(t - b) < 0.05)) near++;
        const share = res.beats.length ? near / res.beats.length : 0;
        const ok = !res.grid.steady && usesTracker;
        console.log(`accelerando 100->114bpm 60s: steady=${res.grid.steady} steadiness=${res.grid.steadiness.toFixed(2)} tracker beats=${res.beats.length}, ${(share * 100).toFixed(0)}% on real beats -> ${ok ? 'PASS' : 'FAIL'}`);
        allOk = ok && allOk;
    }

    // onset picking sanity
    const on = Engine.pickOnsets(resLong.env, resLong.hopSec, 0.5);
    console.log(`onsets on 600s @126bpm: ${on.length} (beats+hats ~ ${Math.round(600 / 60 * 126 * 2)})`);

    // real files passed on the command line
    for (const f of process.argv.slice(2)) {
        try {
            const dec = await Decode.decodeFile(nm, f, 22050, null);
            const res = await Engine.analyze(dec.samples, dec.sr, {}, null);
            report(`${path.basename(f)} [${dec.decoder}, ${dec.samples.length / dec.sr | 0}s]`, res, null);
            const db = Engine.guessDownbeat(res.beats, res.bass, res.env, res.hopSec, 4);
            console.log(`   bpm=${res.bpm.toFixed(2)} steady=${res.grid.steady} steadiness=${res.grid.steadiness.toFixed(2)} flipped=${res.grid.flipped}  first beats: ${res.beats.slice(0, 6).map(b => b.toFixed(3)).join(' ')}  downbeat idx=${db}`);
        } catch (e) { console.log(`${f}: ERROR ${e.message}`); allOk = false; }
    }
    console.log(allOk ? '\nALL OK' : '\nSOME FAILURES');
    process.exit(allOk ? 0 : 1);
})();
