/*
 * Beat Markers - audio decoding to mono Float32 PCM.
 * Strategy: afconvert (macOS, built in) -> ffmpeg (if on PATH) -> Web Audio decodeAudioData.
 * Node modules are injected so the same file runs in the CEP panel and in Node tests.
 */
(function (factory) {
    // CEP panels with Node enabled define BOTH window and module, so the usual UMD test
    // ("module exists -> CommonJS") would leave window.BeatDecode undefined. Prefer the window.
    var api = factory();
    if (typeof window !== 'undefined') window.BeatDecode = api;
    else if (typeof self !== 'undefined') self.BeatDecode = api;
    if (typeof window === 'undefined' && typeof module === 'object' && module && module.exports) module.exports = api;
})(function () {
    'use strict';

    // ---- WAV parser (PCM 8/16/24/32-bit int, 32-bit float) -> mono Float32Array
    function parseWav(buf) {
        var isAB = (buf instanceof ArrayBuffer) || Object.prototype.toString.call(buf) === '[object ArrayBuffer]';
        var dv = isAB ? new DataView(buf) : new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        function tag(off) { return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3)); }
        if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');
        var pos = 12, fmt = null, dataOff = -1, dataLen = 0;
        while (pos + 8 <= dv.byteLength) {
            var id = tag(pos), size = dv.getUint32(pos + 4, true);
            if (id === 'fmt ') {
                fmt = {
                    format: dv.getUint16(pos + 8, true),
                    channels: dv.getUint16(pos + 10, true),
                    sr: dv.getUint32(pos + 12, true),
                    bits: dv.getUint16(pos + 22, true)
                };
                if (fmt.format === 0xFFFE && size >= 26) fmt.format = dv.getUint16(pos + 8 + 24, true); // WAVE_FORMAT_EXTENSIBLE
            } else if (id === 'data') {
                dataOff = pos + 8; dataLen = Math.min(size, dv.byteLength - dataOff);
                break;
            }
            pos += 8 + size + (size & 1);
        }
        if (!fmt || dataOff < 0) throw new Error('WAV missing fmt/data chunk');
        var ch = fmt.channels, bytes = fmt.bits / 8;
        var frames = Math.floor(dataLen / (bytes * ch));
        var out = new Float32Array(frames);
        var isFloat = fmt.format === 3;
        var p = dataOff;
        for (var i = 0; i < frames; i++) {
            var acc = 0;
            for (var c = 0; c < ch; c++) {
                var v;
                if (isFloat && bytes === 4) v = dv.getFloat32(p, true);
                else if (bytes === 2) v = dv.getInt16(p, true) / 32768;
                else if (bytes === 3) { var b0 = dv.getUint8(p), b1 = dv.getUint8(p + 1), b2 = dv.getInt8(p + 2); v = ((b2 << 16) | (b1 << 8) | b0) / 8388608; }
                else if (bytes === 4) v = dv.getInt32(p, true) / 2147483648;
                else if (bytes === 1) v = (dv.getUint8(p) - 128) / 128;
                else throw new Error('Unsupported WAV bit depth ' + fmt.bits);
                acc += v; p += bytes;
            }
            out[i] = acc / ch;
        }
        return { samples: out, sr: fmt.sr, channels: ch };
    }

    function tmpWavPath(nm) {
        return nm.path.join(nm.os.tmpdir(), 'beatmarkers_' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '.wav');
    }

    function run(nm, cmd, args) {
        return new Promise(function (resolve, reject) {
            nm.child_process.execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, function (err, stdout, stderr) {
                if (err) reject(new Error((stderr || err.message || String(err)).toString().trim().split('\n').slice(-3).join(' | ')));
                else resolve(stdout);
            });
        });
    }

    async function decodeWithAfconvert(nm, inPath, sr) {
        var out = tmpWavPath(nm);
        try {
            await run(nm, '/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@' + sr, '-c', '1', '--mix', inPath, out]);
            var buf = nm.fs.readFileSync(out);
            return parseWav(buf);
        } finally {
            try { nm.fs.unlinkSync(out); } catch (e) {}
        }
    }

    function findFfmpeg(nm) {
        var cands = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', 'ffmpeg', 'ffmpeg.exe'];
        for (var i = 0; i < cands.length; i++) {
            try { if (cands[i].indexOf('/') >= 0 || cands[i].indexOf('\\') >= 0) { if (nm.fs.existsSync(cands[i])) return cands[i]; } } catch (e) {}
        }
        return nm.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    }

    async function decodeWithFfmpeg(nm, inPath, sr) {
        var out = tmpWavPath(nm);
        try {
            await run(nm, findFfmpeg(nm), ['-v', 'error', '-y', '-i', inPath, '-vn', '-ac', '1', '-ar', String(sr), '-acodec', 'pcm_s16le', '-f', 'wav', out]);
            var buf = nm.fs.readFileSync(out);
            return parseWav(buf);
        } finally {
            try { nm.fs.unlinkSync(out); } catch (e) {}
        }
    }

    async function decodeWithWebAudio(arrayBuffer, sr) {
        var Ctx = (typeof OfflineAudioContext !== 'undefined') ? OfflineAudioContext
            : (typeof webkitOfflineAudioContext !== 'undefined' ? webkitOfflineAudioContext : null);
        if (!Ctx) throw new Error('Web Audio is not available');
        var ctx = new Ctx(1, 1, sr);
        var audio = await new Promise(function (resolve, reject) {
            var p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
            if (p && p.then) p.then(resolve, reject);
        });
        var ch = audio.numberOfChannels, n = audio.length;
        var out = new Float32Array(n);
        for (var c = 0; c < ch; c++) {
            var d = audio.getChannelData(c);
            for (var i = 0; i < n; i++) out[i] += d[i] / ch;
        }
        return { samples: out, sr: audio.sampleRate, channels: ch };
    }

    /*
     * nm = { fs, os, path, child_process, platform } (Node modules) or null.
     * Returns { samples, sr, channels, decoder }.
     */
    async function decodeFile(nm, filePath, sr, onStatus) {
        sr = sr || 22050;
        var errors = [];
        function note(s) { if (onStatus) onStatus(s); }
        if (nm) {
            if (!nm.fs.existsSync(filePath)) throw new Error('Media file not found: ' + filePath);
            if (nm.platform === 'darwin') {
                try { note('Decoding with afconvert...'); var r1 = await decodeWithAfconvert(nm, filePath, sr); r1.decoder = 'afconvert'; return r1; }
                catch (e1) { errors.push('afconvert: ' + e1.message); }
            }
            try { note('Decoding with ffmpeg...'); var r2 = await decodeWithFfmpeg(nm, filePath, sr); r2.decoder = 'ffmpeg'; return r2; }
            catch (e2) { errors.push('ffmpeg: ' + e2.message); }
            try {
                note('Decoding with Web Audio...');
                var buf = nm.fs.readFileSync(filePath);
                var ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
                var r3 = await decodeWithWebAudio(ab, sr); r3.decoder = 'webaudio'; return r3;
            } catch (e3) { errors.push('webaudio: ' + (e3 && e3.message ? e3.message : e3)); }
        } else {
            errors.push('Node is not available in this panel (check --enable-nodejs in the manifest).');
        }
        throw new Error('Could not decode audio. ' + errors.join(' / '));
    }

    return {
        parseWav: parseWav,
        decodeWithAfconvert: decodeWithAfconvert,
        decodeWithFfmpeg: decodeWithFfmpeg,
        decodeWithWebAudio: decodeWithWebAudio,
        decodeFile: decodeFile
    };
});
