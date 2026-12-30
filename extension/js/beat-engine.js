/*
 * Beat Markers - beat detection engine (pure JavaScript, no dependencies).
 * Works in the CEP panel (browser) and in Node (tests).
 *
 * Pipeline (modelled on librosa.beat.beat_track / Ellis 2007):
 *   mono PCM -> STFT -> mel power (dB) -> SuperFlux onset envelope
 *   -> autocorrelation tempo estimate with a log-normal prior
 *   -> dynamic-programming beat tracking -> grid fit (precise BPM + phase)
 */
(function (factory) {
    // CEP panels with Node enabled define BOTH window and module, so the usual UMD test
    // ("module exists -> CommonJS") would leave window.BeatEngine undefined. Prefer the window.
    var api = factory();
    if (typeof window !== 'undefined') window.BeatEngine = api;
    else if (typeof self !== 'undefined') self.BeatEngine = api;
    if (typeof window === 'undefined' && typeof module === 'object' && module && module.exports) module.exports = api;
})(function () {
    'use strict';

    // ------------------------------------------------------------------ FFT
    function FFT(n) {
        this.n = n;
        this.rev = new Uint32Array(n);
        var bits = Math.round(Math.log(n) / Math.LN2);
        for (var i = 0; i < n; i++) {
            var r = 0, x = i;
            for (var b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
            this.rev[i] = r;
        }
        this.cos = new Float64Array(n / 2);
        this.sin = new Float64Array(n / 2);
        for (var k = 0; k < n / 2; k++) {
            this.cos[k] = Math.cos(-2 * Math.PI * k / n);
            this.sin[k] = Math.sin(-2 * Math.PI * k / n);
        }
    }
    // in-place complex FFT
    FFT.prototype.forward = function (re, im) {
        var n = this.n, rev = this.rev;
        for (var i = 0; i < n; i++) {
            var j = rev[i];
            if (j > i) {
                var tr = re[i]; re[i] = re[j]; re[j] = tr;
                var ti = im[i]; im[i] = im[j]; im[j] = ti;
            }
        }
        var cosT = this.cos, sinT = this.sin;
        for (var size = 2; size <= n; size <<= 1) {
            var half = size >> 1, step = n / size;
            for (var start = 0; start < n; start += size) {
                var k = 0;
                for (var p = start; p < start + half; p++) {
                    var q = p + half;
                    var wr = cosT[k], wi = sinT[k];
                    var xr = re[q] * wr - im[q] * wi;
                    var xi = re[q] * wi + im[q] * wr;
                    re[q] = re[p] - xr; im[q] = im[p] - xi;
                    re[p] += xr; im[p] += xi;
                    k += step;
                }
            }
        }
    };

    // ------------------------------------------------------------- helpers
    function hzToMel(f) { return 2595 * Math.log(1 + f / 700) / Math.LN10; }
    function melToHz(m) { return 700 * (Math.pow(10, m / 2595) - 1); }

    // Sparse triangular mel filterbank over nFft/2+1 power bins.
    function melFilterbank(nBands, nFft, sr, fmin, fmax) {
        var nBins = nFft / 2 + 1;
        var binHz = sr / nFft;
        var mMin = hzToMel(fmin), mMax = hzToMel(fmax);
        var centers = [];
        for (var i = 0; i < nBands + 2; i++) centers.push(melToHz(mMin + (mMax - mMin) * i / (nBands + 1)));
        var filters = [];
        for (var b = 0; b < nBands; b++) {
            var lo = centers[b], mid = centers[b + 1], hi = centers[b + 2];
            var startBin = Math.max(0, Math.floor(lo / binHz));
            var endBin = Math.min(nBins - 1, Math.ceil(hi / binHz));
            var w = new Float32Array(endBin - startBin + 1);
            var sum = 0;
            for (var k = startBin; k <= endBin; k++) {
                var f = k * binHz, v = 0;
                if (f >= lo && f <= mid && mid > lo) v = (f - lo) / (mid - lo);
                else if (f > mid && f <= hi && hi > mid) v = (hi - f) / (hi - mid);
                w[k - startBin] = v; sum += v;
            }
            if (sum <= 0) { // filter narrower than one bin: take the nearest bin
                var nb = Math.min(nBins - 1, Math.round(mid / binHz));
                startBin = nb; w = new Float32Array([1]); sum = 1;
            }
            for (var j = 0; j < w.length; j++) w[j] /= sum; // area-normalise
            filters.push({ start: startBin, w: w, hz: mid });
        }
        return filters;
    }

    function nextPow2(x) { return Math.pow(2, Math.ceil(Math.log(x) / Math.LN2)); }
    function yieldNow() { return new Promise(function (r) { setTimeout(r, 0); }); }

    function median(arr) {
        if (!arr.length) return 0;
        var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
        var m = a.length >> 1;
        return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]);
    }
    function stdev(arr) {
        var n = arr.length; if (n < 2) return 1;
        var s = 0; for (var i = 0; i < n; i++) s += arr[i];
        var mean = s / n, v = 0;
        for (var j = 0; j < n; j++) { var d = arr[j] - mean; v += d * d; }
        return Math.sqrt(v / (n - 1)) || 1;
    }

    // ---------------------------------------------------- onset envelope
    /*
     * Returns { env, bass, hopSec, frames } where env is a Float32Array of
     * SuperFlux onset strength per frame and bass the same restricted to <160 Hz.
     */
    async function onsetEnvelope(samples, sr, opts, onProgress) {
        opts = opts || {};
        var win = opts.win || nextPow2(sr * 0.0464);  // ~46 ms -> 1024 @ 22050
        var hop = opts.hop || (win >> 2);
        var nBands = opts.melBands || 40;
        var hopSec = hop / sr;
        var N = samples.length;
        var nFrames = Math.max(1, Math.floor(N / hop) + 1);
        var half = win >> 1;

        var window = new Float64Array(win);
        for (var i = 0; i < win; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / win);

        var fb = melFilterbank(nBands, win, sr, 30, Math.min(sr / 2, 11025));
        var bassBands = 0;
        while (bassBands < nBands && fb[bassBands].hz < 160) bassBands++;
        if (bassBands < 2) bassBands = 2;

        var fft = new FFT(win);
        var re = new Float64Array(win), im = new Float64Array(win);
        var powA = new Float64Array(half + 1), powB = new Float64Array(half + 1);
        var logmel = new Float32Array(nFrames * nBands);
        var gmax = -Infinity;

        function melFrame(pow, frame) {
            var base = frame * nBands;
            for (var b = 0; b < nBands; b++) {
                var f = fb[b], s = 0, w = f.w, st = f.start;
                for (var k = 0; k < w.length; k++) s += w[k] * pow[st + k];
                var db = 10 * Math.log(s + 1e-10) / Math.LN10;
                logmel[base + b] = db;
                if (db > gmax) gmax = db;
            }
        }

        // two real frames per complex FFT
        var yieldEvery = opts.yieldEvery || 600;
        for (var t = 0; t < nFrames; t += 2) {
            var c0 = t * hop - half, c1 = (t + 1) * hop - half;
            var hasB = (t + 1) < nFrames;
            for (var n = 0; n < win; n++) {
                var ia = c0 + n, ib = c1 + n;
                re[n] = (ia >= 0 && ia < N) ? samples[ia] * window[n] : 0;
                im[n] = (hasB && ib >= 0 && ib < N) ? samples[ib] * window[n] : 0;
            }
            fft.forward(re, im);
            for (var k = 0; k <= half; k++) {
                var k2 = (win - k) & (win - 1);
                var ar = 0.5 * (re[k] + re[k2]), ai = 0.5 * (im[k] - im[k2]);
                var br = 0.5 * (im[k] + im[k2]), bi = -0.5 * (re[k] - re[k2]);
                powA[k] = ar * ar + ai * ai;
                powB[k] = br * br + bi * bi;
            }
            melFrame(powA, t);
            if (hasB) melFrame(powB, t + 1);
            if (onProgress && (t % yieldEvery) === 0) {
                onProgress(t / nFrames, 'spectrum');
                await yieldNow();
            }
        }

        // clamp to top 80 dB (like librosa power_to_db top_db=80)
        var floor = gmax - 80;
        for (var q = 0; q < logmel.length; q++) if (logmel[q] < floor) logmel[q] = floor;

        // SuperFlux: positive difference against the max-filtered previous frame
        var env = new Float32Array(nFrames), bass = new Float32Array(nFrames);
        for (var fr = 1; fr < nFrames; fr++) {
            var cur = fr * nBands, prev = (fr - 1) * nBands;
            var acc = 0, accBass = 0;
            for (var b2 = 0; b2 < nBands; b2++) {
                var m = logmel[prev + b2];
                if (b2 > 0 && logmel[prev + b2 - 1] > m) m = logmel[prev + b2 - 1];
                if (b2 < nBands - 1 && logmel[prev + b2 + 1] > m) m = logmel[prev + b2 + 1];
                var d = logmel[cur + b2] - m;
                if (d > 0) { acc += d; if (b2 < bassBands) accBass += d; }
            }
            env[fr] = acc / nBands;
            bass[fr] = accBass / bassBands;
        }
        if (onProgress) onProgress(1, 'spectrum');
        return { env: env, bass: bass, hopSec: hopSec, frames: nFrames, sr: sr, win: win, hop: hop };
    }

    // ------------------------------------------------------------ tempo
    function estimateTempo(env, hopSec, opts) {
        opts = opts || {};
        var minBpm = opts.searchMinBpm || 40, maxBpm = opts.searchMaxBpm || 260;
        var priorBpm = opts.priorBpm || 120, priorStd = opts.priorStd || 1.0;
        var N = env.length;
        var mean = 0;
        for (var i = 0; i < N; i++) mean += env[i];
        mean /= N;
        var x = new Float64Array(N);
        for (var j = 0; j < N; j++) x[j] = env[j] - mean;

        var minLag = Math.max(1, Math.floor(60 / (maxBpm * hopSec)));
        var maxLag = Math.min(N - 2, Math.ceil(60 / (minBpm * hopSec)));
        var ac = new Float64Array(maxLag + 2);
        var ac0 = 0;
        for (var a = 0; a < N; a++) ac0 += x[a] * x[a];
        if (ac0 <= 0) ac0 = 1;
        for (var lag = minLag - 1; lag <= maxLag + 1; lag++) {
            if (lag < 1) continue;
            var s = 0;
            for (var t = 0; t + lag < N; t++) s += x[t] * x[t + lag];
            ac[lag] = s / ac0;
        }
        var scores = [];
        var best = -Infinity, bestLag = minLag;
        for (var L = minLag; L <= maxLag; L++) {
            var bpm = 60 / (L * hopSec);
            var lw = Math.log(bpm / priorBpm) / Math.LN2 / priorStd;
            var w = Math.exp(-0.5 * lw * lw);
            var sc = ac[L] * w;
            scores[L] = sc;
            if (sc > best) { best = sc; bestLag = L; }
        }
        // candidates: local maxima of the weighted score
        var cands = [];
        for (var L2 = minLag + 1; L2 < maxLag; L2++) {
            if (scores[L2] > scores[L2 - 1] && scores[L2] >= scores[L2 + 1] && ac[L2] > 0) {
                cands.push({ lag: refineLag(ac, L2), score: scores[L2], ac: ac[L2] });
            }
        }
        cands.sort(function (p, q) { return q.score - p.score; });
        var candidates = [];
        for (var c = 0; c < cands.length && candidates.length < 5; c++) {
            var cb = 60 / (cands[c].lag * hopSec);
            var dup = false;
            for (var d = 0; d < candidates.length; d++) if (Math.abs(candidates[d].bpm - cb) < 1.5) dup = true;
            if (!dup) candidates.push({ bpm: Math.round(cb * 100) / 100, score: cands[c].score, strength: cands[c].ac });
        }
        var lagRef = refineLag(ac, bestLag);
        var bpmBest = 60 / (lagRef * hopSec);
        var strength = ac[bestLag]; // normalised autocorrelation, 0..1
        return { bpm: Math.round(bpmBest * 100) / 100, lag: lagRef, strength: strength, candidates: candidates };
    }
    function refineLag(ac, L) {
        var a = ac[L - 1], b = ac[L], c = ac[L + 1];
        var den = a - 2 * b + c;
        if (!isFinite(den) || Math.abs(den) < 1e-12 || isNaN(a) || isNaN(c)) return L;
        var delta = 0.5 * (a - c) / den;
        if (delta > 0.5 || delta < -0.5) delta = 0;
        return L + delta;
    }

    // ------------------------------------------------- DP beat tracking
    /*
     * Ellis dynamic-programming beat tracker. Returns beat times in seconds.
     */
    function trackBeats(env, hopSec, bpm, opts) {
        opts = opts || {};
        var tightness = opts.tightness || 100;
        var N = env.length;
        if (N < 4 || !bpm) return [];
        var period = 60 / (bpm * hopSec); // frames per beat (float)

        // local score: envelope normalised by std, smoothed with a narrow gaussian
        var sd = stdev(env);
        var norm = new Float64Array(N);
        for (var i = 0; i < N; i++) norm[i] = env[i] / sd;
        var halfW = Math.max(1, Math.round(period));
        var g = new Float64Array(2 * halfW + 1);
        for (var k = -halfW; k <= halfW; k++) { var z = k * 32 / period; g[k + halfW] = Math.exp(-0.5 * z * z); }
        var local = new Float64Array(N);
        for (var t = 0; t < N; t++) {
            var s = 0;
            for (var k2 = -halfW; k2 <= halfW; k2++) {
                var idx = t + k2; if (idx < 0 || idx >= N) continue;
                var gw = g[k2 + halfW]; if (gw < 1e-4) continue;
                s += norm[idx] * gw;
            }
            local[t] = s;
        }
        var maxLocal = 0;
        for (var m = 0; m < N; m++) if (local[m] > maxLocal) maxLocal = local[m];

        var pMin = -Math.round(2 * period), pMax = -Math.round(period / 2);
        var nP = pMax - pMin + 1;
        var txwt = new Float64Array(nP);
        for (var p = 0; p < nP; p++) { var lr = Math.log(-(pMin + p) / period); txwt[p] = -tightness * lr * lr; }

        var cum = new Float64Array(N);
        var back = new Int32Array(N);
        var firstBeat = true;
        for (var i2 = 0; i2 < N; i2++) {
            var best = -Infinity, bestP = 0;
            for (var p2 = 0; p2 < nP; p2++) {
                var j = i2 + pMin + p2;
                var v = txwt[p2] + (j >= 0 ? cum[j] : 0);
                if (v > best) { best = v; bestP = p2; }
            }
            cum[i2] = local[i2] + best;
            if (firstBeat && local[i2] < 0.01 * maxLocal) back[i2] = -1;
            else { back[i2] = i2 + pMin + bestP; firstBeat = false; }
        }

        // last beat: last local max of cum whose value*2 > median of local maxima
        var maxVals = [];
        var isMax = new Uint8Array(N);
        for (var q = 0; q < N; q++) {
            var prev = q > 0 ? cum[q - 1] : -Infinity, next = q < N - 1 ? cum[q + 1] : -Infinity;
            if (cum[q] > prev && cum[q] >= next) { isMax[q] = 1; maxVals.push(cum[q]); }
        }
        if (!maxVals.length) return [];
        var med = median(maxVals);
        var tail = -1;
        for (var r = N - 1; r >= 0; r--) if (isMax[r] && cum[r] * 2 > med) { tail = r; break; }
        if (tail < 0) return [];
        var beats = [tail];
        var guard = 0;
        while (back[beats[beats.length - 1]] >= 0 && guard++ < N) beats.push(back[beats[beats.length - 1]]);
        beats.reverse();

        // trim weak leading/trailing beats
        var boe = new Float64Array(beats.length);
        var hann5 = [0.0, 0.5, 1.0, 0.5, 0.0];
        for (var b = 0; b < beats.length; b++) {
            var acc = 0;
            for (var h = -2; h <= 2; h++) { var bi = b + h; if (bi >= 0 && bi < beats.length) acc += local[beats[bi]] * hann5[h + 2]; }
            boe[b] = acc;
        }
        var rms = 0;
        for (var b2 = 0; b2 < boe.length; b2++) rms += boe[b2] * boe[b2];
        rms = Math.sqrt(rms / boe.length);
        var thr = 0.5 * rms, lo = -1, hi = -1;
        for (var b3 = 0; b3 < boe.length; b3++) if (boe[b3] > thr) { if (lo < 0) lo = b3; hi = b3; }
        if (lo < 0) return [];
        var out = [];
        for (var b4 = lo; b4 <= hi; b4++) out.push(beats[b4] * hopSec);
        return out;
    }

    // ------------------------------------------------------- onsets
    /*
     * Transient (onset) detection by peak picking on the onset envelope.
     * sensitivity 0..1 (1 = most sensitive). Returns seconds.
     */
    function pickOnsets(env, hopSec, sensitivity) {
        if (sensitivity === undefined) sensitivity = 0.5;
        var N = env.length; if (!N) return [];
        var mn = Infinity, mx = -Infinity;
        for (var i = 0; i < N; i++) { if (env[i] < mn) mn = env[i]; if (env[i] > mx) mx = env[i]; }
        var range = (mx - mn) || 1;
        var x = new Float64Array(N);
        for (var j = 0; j < N; j++) x[j] = (env[j] - mn) / range;
        var preMax = Math.max(1, Math.round(0.03 / hopSec)), postMax = 1;
        var preAvg = Math.max(1, Math.round(0.10 / hopSec)), postAvg = preAvg;
        var wait = Math.max(1, Math.round(0.03 / hopSec));
        var delta = 0.02 + (1 - sensitivity) * 0.28; // 0.02 (sensitive) .. 0.30 (strict)
        var out = [], last = -wait - 1;
        for (var t = 0; t < N; t++) {
            if (t - last <= wait) continue;
            var v = x[t], ok = true;
            for (var k = Math.max(0, t - preMax); k <= Math.min(N - 1, t + postMax); k++) if (x[k] > v) { ok = false; break; }
            if (!ok) continue;
            var s = 0, c = 0;
            for (var a = Math.max(0, t - preAvg); a <= Math.min(N - 1, t + postAvg); a++) { s += x[a]; c++; }
            if (v >= s / c + delta) { out.push(t * hopSec); last = t; }
        }
        return out;
    }

    // ------------------------------------------------------- grid fit
    /*
     * Fits a constant-tempo grid to detected beats (robust to missed beats).
     * Returns { period, phase, bpm, residualMs, count }.
     */
    function fitGrid(beats, bpmHint) {
        if (!beats || beats.length < 2) return null;
        var period;
        if (bpmHint > 0) period = 60 / bpmHint;
        else {
            var diffs = [];
            for (var i = 1; i < beats.length; i++) diffs.push(beats[i] - beats[i - 1]);
            period = median(diffs);
        }
        if (!(period > 0)) return null;
        var n = beats.length, t0 = beats[0], ks = new Float64Array(n);
        for (var iter = 0; iter < 3; iter++) {
            // assign beat indices incrementally (robust to drift and missed beats)
            ks[0] = 0;
            for (var j = 1; j < n; j++) {
                var step = Math.round((beats[j] - beats[j - 1]) / period);
                ks[j] = ks[j - 1] + (step < 1 ? 1 : step);
            }
            var sn = 0, st = 0, snn = 0, snt = 0;
            for (var q = 0; q < n; q++) { sn += ks[q]; st += beats[q]; snn += ks[q] * ks[q]; snt += ks[q] * beats[q]; }
            var den = n * snn - sn * sn;
            if (Math.abs(den) < 1e-9) break;
            var slope = (n * snt - sn * st) / den;
            if (!(slope > 0)) break;
            period = slope; t0 = (st - slope * sn) / n;
        }
        var res = 0;
        for (var r = 0; r < n; r++) { var d = beats[r] - (t0 + ks[r] * period); res += d * d; }
        res = Math.sqrt(res / n) * 1000;
        var phase = t0 - Math.floor(t0 / period) * period; // first grid point >= 0
        return { period: period, phase: phase, bpm: 60 / period, residualMs: res, count: n };
    }

    // ------------------------------------------------- steady-tempo grid
    /*
     * Most produced music has a constant tempo. For that case a grid fitted straight to
     * the onset envelope is far more reliable than the beat tracker, which can slip onto
     * the off-beat (hi-hat) for whole sections. The fit uses "epoch folding": for a
     * candidate beat period every onset is wrapped onto one period, and at the true
     * period the beats pile up at a single phase.
     */

    // onset events: local maxima of an envelope, with sub-frame time and height
    function envPeaks(env, hopSec) {
        var n = env.length, mean = 0, i;
        for (i = 0; i < n; i++) mean += env[i];
        mean = n ? mean / n : 0;
        var thr = 0.5 * mean, t = [], w = [];
        for (i = 1; i < n - 1; i++) {
            var c = env[i];
            if (c > thr && c > env[i - 1] && c >= env[i + 1]) {
                var l = env[i - 1], r = env[i + 1], den = l - 2 * c + r;
                var off = den < 0 ? 0.5 * (l - r) / den : 0;
                if (off > 0.5) off = 0.5; else if (off < -0.5) off = -0.5;
                t.push((i + off) * hopSec); w.push(c);
            }
        }
        return { t: t, w: w };
    }

    // wrap events [from, to) onto one period P, into B phase bins (bin b = phase b/B * P)
    function foldEvents(ev, P, B, bins, from, to) {
        for (var i = 0; i < B; i++) bins[i] = 0;
        var t = ev.t, w = ev.w;
        for (var j = from; j < to; j++) {
            var x = t[j] / P; x = (x - Math.floor(x)) * B;
            var b = x | 0; if (b >= B) b = B - 1;
            var fr = x - b, b1 = b + 1; if (b1 >= B) b1 = 0;
            bins[b] += w[j] * (1 - fr); bins[b1] += w[j] * fr;
        }
    }

    // strongest run of `width` adjacent bins (circular)
    function bestWindow(bins, B, width) {
        var best = -1, bi = 0;
        for (var i = 0; i < B; i++) {
            var sm = 0;
            for (var k = 0; k < width; k++) sm += bins[(i + k) % B];
            if (sm > best) { best = sm; bi = i; }
        }
        return { sum: best, start: bi };
    }

    // onset weight landing within [phase - before, phase + after] of the grid, and its mean offset
    function phaseEnergy(ev, P, phase, before, after) {
        var t = ev.t, w = ev.w, sum = 0, off = 0;
        for (var j = 0; j < t.length; j++) {
            var d = (t[j] - phase) / P; d = (d - Math.round(d)) * P;
            if (d >= -before && d <= after) { sum += w[j]; off += w[j] * d; }
        }
        return { sum: sum, offset: sum > 0 ? off / sum : 0 };
    }

    function wrapPhase(phase, P) { return phase - Math.floor(phase / P) * P; }

    /*
     * opts.exact  keep the period at exactly 60/bpm and only fit the phase
     * opts.range  relative period search range (default 0.04 = +-4 %)
     * Returns { period, phase, bpm, steady, steadiness, sharpness, flipped, events } or null.
     *   steadiness  share of the song's sections whose pulse sits on this grid (0..1)
     *   flipped     the bass (kick) sat half a beat away from the loudest onsets, so the
     *               grid was moved onto the bass
     */
    function fitSteadyGrid(env, bass, hopSec, bpm, opts) {
        opts = opts || {};
        if (!(bpm > 0)) return null;
        var ev = envPeaks(env, hopSec), n = ev.t.length;
        if (n < 8) return null;
        var P0 = 60 / bpm, span = ev.t[n - 1] - ev.t[0];
        var nBeats = span / P0;
        if (nBeats < 6 || nBeats > 8000) return null;
        // fine bins of ~6 ms whatever the tempo, so a 3-bin pile is ~17 ms wide
        var FB = Math.max(32, Math.min(192, Math.round(P0 / 0.0057)));
        var fine = new Float64Array(FB), P = P0, bestScore = -1, i, j;

        function fineScore(p) { foldEvents(ev, p, FB, fine, 0, n); return bestWindow(fine, FB, 3).sum; }

        if (!opts.exact) {
            // stage A: coarse scan, each step drifts the last beat by one coarse bin (P/16)
            var range = opts.range || 0.04, dA = P0 / (16 * nBeats), coarse = new Float64Array(16), list = [];
            for (var p = P0 * (1 - range); p <= P0 * (1 + range); p += dA) {
                foldEvents(ev, p, 16, coarse, 0, n);
                list.push({ p: p, s: bestWindow(coarse, 16, 2).sum });
            }
            var tops = [];
            for (i = 0; i < list.length; i++) {
                if ((i === 0 || list[i].s >= list[i - 1].s) && (i === list.length - 1 || list[i].s > list[i + 1].s)) tops.push(list[i]);
            }
            tops.sort(function (a, b) { return b.s - a.s; });
            // stage B: fine scan around the best coarse peaks
            var dB = dA / 24;
            for (i = 0; i < Math.min(3, tops.length); i++) {
                for (var q = tops[i].p - dA; q <= tops[i].p + dA; q += dB) {
                    var sc = fineScore(q);
                    if (sc > bestScore) { bestScore = sc; P = q; }
                }
            }
            // music is usually produced at a round tempo: take it when the data cannot tell the difference
            var b0 = 60 / P, tol = Math.max(0.06, b0 * 0.015 / span), tries = [Math.round(b0), Math.round(b0 * 2) / 2];
            for (i = 0; i < tries.length; i++) {
                var dd = Math.abs(tries[i] - b0);
                if (dd > 1e-9 && dd < tol && fineScore(60 / tries[i]) >= 0.985 * bestScore) { P = 60 / tries[i]; break; }
            }
        }

        // phase: centre of the strongest pile, refined by the mean position of the onsets in it
        foldEvents(ev, P, FB, fine, 0, n);
        var w3 = bestWindow(fine, FB, 3), total = 0;
        for (j = 0; j < n; j++) total += ev.w[j];
        if (!(total > 0)) return null;
        var hw = Math.max(0.015, P / 24);
        var phase = ((w3.start + 1) / FB) * P;
        phase += phaseEnergy(ev, P, phase, hw, hw).offset;
        var sharpness = w3.sum / total;

        // Which subdivision is the beat? The loudest onsets may be a hi-hat between the beats
        // (or, at half tempo, a quarter of the period away), while kick and bass sit on the
        // beat. Score the four quarter-phases by onset share plus bass share; ties keep the loudest.
        var flipped = false, bv = null, bt = 0;
        if (bass && bass.length === env.length) {
            bv = envPeaks(bass, hopSec);
            for (j = 0; j < bv.t.length; j++) bt += bv.w[j];
            if (!(bt > 0) || bv.t.length < nBeats / 4) bv = null;   // too little bass to judge
        }
        if (bv) {
            var bestJ = 0, bestVal = -Infinity;
            for (var cj = 0; cj < 4; cj++) {
                var ph = phase + cj * P / 4;
                var val = phaseEnergy(ev, P, ph, P / 12, P / 12).sum / total + 1.5 * phaseEnergy(bv, P, ph, P / 12, P / 8).sum / bt;
                if (val > bestVal + 1e-9) { bestVal = val; bestJ = cj; }
            }
            if (bestJ !== 0) {
                phase += bestJ * P / 4;
                phase += phaseEnergy(ev, P, phase, hw, hw).offset;
                flipped = true;
            }
        }

        // steadiness: does each section of the song keep this tempo and this phase?
        // A section counts as rhythmic when SOME tempo near P gives it a clear pulse; it agrees
        // when P itself does nearly as well and its pulse sits on a quarter-phase of the grid
        // (the loudest thing in a section may be an off-beat hat, or at half tempo a 16th).
        // Sections without any pulse (breaks, pads) are ignored.
        var winLen = Math.max(8, 12 * P), clear = 0, agree = 0, wb = new Float64Array(48), j0 = 0;
        function sectionPulse(pp, from, to) {
            foldEvents(ev, pp, 48, wb, from, to);
            var tot = 0;
            for (var z = 0; z < 48; z++) tot += wb[z];
            var bw = bestWindow(wb, 48, 3);
            return { share: tot > 0 ? bw.sum / tot : 0, center: ((bw.start + 1) / 48) * pp };
        }
        var dW = P / (48 * (winLen / P));
        for (var ws = ev.t[0]; ws < ev.t[n - 1]; ws += winLen) {
            var j1 = j0;
            while (j1 < n && ev.t[j1] < ws + winLen) j1++;
            if (j1 - j0 >= 8) {
                var here = sectionPulse(P, j0, j1), localBest = here.share;
                for (var pw = P * 0.96; pw <= P * 1.04; pw += dW) {
                    var sh = sectionPulse(pw, j0, j1).share;
                    if (sh > localBest) localBest = sh;
                }
                if (localBest >= 0.2) {
                    clear++;
                    var d = (here.center - phase) / (P / 4);
                    d = Math.abs(d - Math.round(d)) * (P / 4);
                    if (here.share >= 0.75 * localBest && d <= Math.max(P / 24, 0.015)) agree++;
                }
            }
            j0 = j1;
        }
        var steadiness = clear ? agree / clear : 0;
        return {
            period: P, phase: wrapPhase(phase, P), bpm: 60 / P,
            steady: clear >= 1 && steadiness >= 0.8, steadiness: steadiness,
            sharpness: sharpness, flipped: flipped, events: ev
        };
    }

    /*
     * Decides what the beats are: the steady grid when the song keeps a constant tempo,
     * otherwise the beats found by the tracker. Fills result.beats / grid / bpm.
     */
    function settle(result, tracked, bpm, opts) {
        opts = opts || {};
        result.trackedBeats = tracked;
        result._unshifted = null;
        var sg = fitSteadyGrid(result.env, result.bass, result.hopSec, bpm, opts);
        if (sg && sg.steady && tracked.length >= 2) {
            var P = sg.period, ev = sg.events, i;
            // grid beats cover the stretch the tracker marked as music...
            var kLo = Math.round((tracked[0] - sg.phase) / P), kHi = Math.round((tracked[tracked.length - 1] - sg.phase) / P);
            // ...extended outwards while there are onsets on the grid
            var onW = 0, onN = 0;
            for (i = 0; i < ev.t.length; i++) {
                var d0 = (ev.t[i] - sg.phase) / P; d0 = Math.abs(d0 - Math.round(d0)) * P;
                if (d0 <= P / 10) { onW += ev.w[i]; onN++; }
            }
            var need = onN ? 0.25 * onW / onN : Infinity;
            function hasOnset(k) {
                var t = sg.phase + k * P;
                if (t < -1e-6 || t > result.duration) return false;
                for (var e = 0; e < ev.t.length; e++) {
                    if (ev.t[e] > t + P / 10) break;
                    if (ev.t[e] >= t - P / 10 && ev.w[e] >= need) return true;
                }
                return false;
            }
            var miss = 0, k;
            for (k = kLo - 1; miss < 2 && sg.phase + k * P >= -1e-6; k--) { if (hasOnset(k)) { kLo = k; miss = 0; } else miss++; }
            miss = 0;
            for (k = kHi + 1; miss < 2 && sg.phase + k * P <= result.duration; k++) { if (hasOnset(k)) { kHi = k; miss = 0; } else miss++; }
            var beats = [];
            // onsets are detected a few ms early, so a beat on the very first sample is predicted
            // just before 0: keep it, at 0 (music files and loops usually start on a beat)
            var tPrev = sg.phase + (kLo - 1) * P;
            if (tPrev < 0 && tPrev >= -0.03) beats.push(0);
            for (k = kLo; k <= kHi; k++) { var tt = sg.phase + k * P; if (tt >= 0 && tt <= result.duration) beats.push(tt < 1e-9 ? 0 : tt); }
            result.beats = beats;
            result.grid = {
                period: P, phase: sg.phase, bpm: 60 / P, residualMs: 0, count: beats.length,
                steady: true, steadiness: sg.steadiness, sharpness: sg.sharpness, flipped: sg.flipped
            };
            result.bpm = opts.exact ? bpm : 60 / P;
        } else {
            result.beats = tracked;
            var g = fitGrid(tracked, bpm);
            if (g) { g.steady = false; g.steadiness = sg ? sg.steadiness : 0; g.sharpness = sg ? sg.sharpness : 0; g.flipped = false; }
            result.grid = g;
            result.bpm = bpm;
        }
        return result;
    }

    /*
     * Moves every beat by half a beat (toggle). For the cases where the markers land
     * exactly between the beats: the automatic on-beat / off-beat choice is a heuristic.
     */
    function shiftHalfBeat(result) {
        var g = result.grid, b = result.beats;
        if (!b || b.length < 2) return result;
        if (result._unshifted) {
            result.beats = result._unshifted.beats;
            if (g) g.phase = result._unshifted.phase;
            result._unshifted = null;
            return result;
        }
        var out = [];
        for (var i = 0; i < b.length - 1; i++) out.push(0.5 * (b[i] + b[i + 1]));
        var last = b[b.length - 1] + 0.5 * (b[b.length - 1] - b[b.length - 2]);
        if (last <= result.duration) out.push(last);
        result._unshifted = { beats: b, phase: g ? g.phase : 0 };
        result.beats = out;
        if (g) g.phase = wrapPhase(g.phase + g.period / 2, g.period);
        return result;
    }

    // --------------------------------------------------- downbeat guess
    /*
     * Picks which beat index (0..every-1) is most likely the downbeat using
     * low-frequency onset energy at beat positions. Low confidence heuristic.
     */
    function guessDownbeat(beats, bass, env, hopSec, every) {
        if (!beats.length || every <= 1) return 0;
        var N = bass.length, scores = new Float64Array(every);
        for (var i = 0; i < beats.length; i++) {
            var f = Math.round(beats[i] / hopSec), v = 0;
            for (var k = -1; k <= 1; k++) { var idx = f + k; if (idx >= 0 && idx < N) v = Math.max(v, bass[idx] + 0.5 * env[idx]); }
            scores[i % every] += v;
        }
        var best = 0;
        for (var e = 1; e < every; e++) if (scores[e] > scores[best]) best = e;
        return best;
    }

    // ------------------------------------------------------- octave fold
    /*
     * Doubles / halves a tempo until it lies in [lo, hi). Autocorrelation often
     * locks onto the 2-beat (snare) period, so folding into a plausible range
     * fixes most octave errors; the UI offers x2 / /2 for the rest.
     */
    function foldBpm(bpm, lo, hi) {
        if (!(bpm > 0)) return bpm;
        var guard = 0;
        while (bpm < lo && guard++ < 6) bpm *= 2;
        while (bpm >= hi && guard++ < 12) bpm /= 2;
        return Math.round(bpm * 100) / 100;
    }

    // ------------------------------------------------------- analyze
    async function analyze(samples, sr, opts, onProgress) {
        opts = opts || {};
        var lo = opts.minBpm || 70, hi = opts.maxBpm || 150;
        var oe = await onsetEnvelope(samples, sr, opts, onProgress);
        if (onProgress) onProgress(0, 'tempo');
        var tempo = estimateTempo(oe.env, oe.hopSec, opts);
        tempo.rawBpm = tempo.bpm;
        tempo.bpm = foldBpm(tempo.bpm, lo, hi);
        var folded = [];
        for (var ci = 0; ci < tempo.candidates.length; ci++) {
            var fb = foldBpm(tempo.candidates[ci].bpm, lo, hi), dup = false;
            for (var cj = 0; cj < folded.length; cj++) if (Math.abs(folded[cj].bpm - fb) < 1.5) dup = true;
            if (!dup) folded.push({ bpm: fb, score: tempo.candidates[ci].score, strength: tempo.candidates[ci].strength });
        }
        tempo.candidates = folded;
        var bpm = opts.bpm || tempo.bpm;
        if (onProgress) onProgress(0, 'beats');
        var tracked = trackBeats(oe.env, oe.hopSec, bpm, opts);
        var result = {
            sr: sr,
            duration: samples.length / sr,
            hopSec: oe.hopSec,
            env: oe.env,
            bass: oe.bass,
            tempo: tempo,
            bpm: bpm,
            beats: tracked,
            grid: null
        };
        // opts.bpm is a tempo the caller insists on: keep it exact and only fit the phase
        settle(result, tracked, bpm, { exact: !!opts.bpm });
        if (onProgress) onProgress(1, 'done');
        return result;
    }

    /*
     * Re-runs beat placement for another tempo (after /2, x2, picking a candidate or typing one).
     * opts.exact = true keeps that tempo to the digit; otherwise it is refined against the audio.
     */
    function retrack(result, bpm, opts) {
        opts = opts || {};
        var tracked = trackBeats(result.env, result.hopSec, bpm, opts);
        return settle(result, tracked, bpm, { exact: !!opts.exact });
    }

    return {
        version: '1.1.0',
        FFT: FFT,
        onsetEnvelope: onsetEnvelope,
        estimateTempo: estimateTempo,
        trackBeats: trackBeats,
        pickOnsets: pickOnsets,
        fitGrid: fitGrid,
        fitSteadyGrid: fitSteadyGrid,
        shiftHalfBeat: shiftHalfBeat,
        guessDownbeat: guessDownbeat,
        foldBpm: foldBpm,
        analyze: analyze,
        retrack: retrack
    };
});
