/*
 * Beat Markers - panel controller.
 * Reads the timeline selection from Premiere (host.jsx), decodes the clip's media locally,
 * runs BeatEngine, and writes markers back through host.jsx.
 */
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var MOCK = /[?&]mock=1/.test(location.search);
    var nm = window.CEP ? window.CEP.nodeModules() : null;

    var state = {
        clip: null, fps: null,
        analysis: null, bpm: null, phase: 0,
        mode: 'beats', every: 1, downbeat: 'auto', sensitivity: 0.5,
        offsetMs: 0, target: 'clip', color: 0, name: 'Beat', number: true,
        clearFirst: true, onlyUsed: true, snap: true,
        minBpm: 70, maxBpm: 150, tightness: 100,
        busy: false
    };
    var cache = {}; // mediaPath -> analysis result
    var PERSIST = ['mode', 'every', 'downbeat', 'offsetMs', 'target', 'color', 'name', 'number', 'clearFirst', 'onlyUsed', 'snap', 'minBpm', 'maxBpm', 'tightness', 'sensitivity'];

    // ------------------------------------------------------------ settings
    function loadSettings() {
        try {
            var s = JSON.parse(localStorage.getItem('beatmarkers.settings') || '{}');
            for (var i = 0; i < PERSIST.length; i++) if (s.hasOwnProperty(PERSIST[i])) state[PERSIST[i]] = s[PERSIST[i]];
        } catch (e) {}
    }
    function saveSettings() {
        var s = {};
        for (var i = 0; i < PERSIST.length; i++) s[PERSIST[i]] = state[PERSIST[i]];
        try { localStorage.setItem('beatmarkers.settings', JSON.stringify(s)); } catch (e) {}
    }

    // --------------------------------------------------------------- theme
    function applyTheme(env) {
        var c = env && env.appSkinInfo && env.appSkinInfo.panelBackgroundColor && env.appSkinInfo.panelBackgroundColor.color;
        if (!c) return;
        var r = Math.round(c.red), g = Math.round(c.green), b = Math.round(c.blue);
        var root = document.documentElement.style;
        root.setProperty('--bg', 'rgb(' + r + ',' + g + ',' + b + ')');
        var lum = 0.299 * r + 0.587 * g + 0.114 * b;
        function shade(d) { return 'rgb(' + clamp(r + d) + ',' + clamp(g + d) + ',' + clamp(b + d) + ')'; }
        function clamp(v) { return Math.max(0, Math.min(255, v)); }
        if (lum > 128) {
            root.setProperty('--panel', shade(-10)); root.setProperty('--panel-2', shade(-22));
            root.setProperty('--border', shade(-45)); root.setProperty('--text', '#1b1b1b'); root.setProperty('--muted', '#555');
        } else {
            root.setProperty('--panel', shade(8)); root.setProperty('--panel-2', shade(16));
            root.setProperty('--border', shade(28)); root.setProperty('--text', '#e6e6e6'); root.setProperty('--muted', '#9a9a9a');
        }
    }

    // ---------------------------------------------------------------- host
    async function host(fn, payload) {
        if (MOCK) return mockHost(fn, payload);
        var code = payload === undefined ? fn + '()' : fn + '(' + JSON.stringify(JSON.stringify(payload)) + ')';
        var raw = await window.CEP.evalScript(code);
        var obj;
        try { obj = JSON.parse(raw); } catch (e) { throw new Error('Unexpected reply from Premiere: ' + String(raw).slice(0, 160)); }
        if (!obj.ok) throw new Error(obj.error || 'Unknown error in Premiere');
        return obj;
    }

    // ----------------------------------------------------------- utilities
    function fmtTime(sec) {
        if (sec === null || sec === undefined || !isFinite(sec)) return '--:--';
        var m = Math.floor(sec / 60), s = sec - m * 60;
        return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
    }
    function baseName(p) { return (p || '').split(/[\\/]/).pop(); }
    function setStatus(msg, cls) { var el = $('status'); el.textContent = msg || ''; el.className = 'status' + (cls ? ' ' + cls : ''); }
    function setStatus2(msg, cls) { var el = $('status2'); el.textContent = msg || ''; el.className = 'status' + (cls ? ' ' + cls : ''); }
    function showProgress(frac) {
        var p = $('progress');
        if (frac === null) { p.style.display = 'none'; return; }
        p.style.display = 'block'; $('progressBar').style.width = Math.round(frac * 100) + '%';
    }
    function sameClip(a, b) {
        if (!a || !b) return a === b;
        return a.nodeId === b.nodeId && a.projectItemNodeId === b.projectItemNodeId && a.mediaPath === b.mediaPath &&
            a.start === b.start && a.inPoint === b.inPoint && a.outPoint === b.outPoint && a.speed === b.speed;
    }

    // ----------------------------------------------------------- selection
    var selectionNote = '';
    async function refreshSelection() {
        if (state.busy) return;
        if (!MOCK && !(window.CEP && window.CEP.available)) {
            setStatus('Open this panel inside Premiere Pro: Window > Extensions > Beat Markers', 'warn');
            return;
        }
        try {
            var r = await host('BM_getSelection');
            state.fps = r.fps || null;
            var items = r.audio.length ? r.audio : r.video.filter(function (v) { return v.mediaPath && !v.isSequence; });
            var clip = items[0] || null;
            selectionNote = items.length > 1 ? (items.length + ' clips selected, using the first') : '';
            if (!sameClip(clip, state.clip)) {
                state.clip = clip;
                state.analysis = clip && cache[clip.mediaPath] ? cache[clip.mediaPath] : null;
                if (state.analysis) { state.bpm = state.analysis.bpm; state.phase = state.analysis.grid ? state.analysis.grid.phase : 0; }
                renderAll();
                if (clip && !state.analysis) setStatus('Ready. Click Analyze.', '');
                if (!clip) setStatus('Select an audio clip in the timeline.', '');
            } else {
                renderClip();
            }
        } catch (e) {
            setStatus(e.message, 'err');
        }
    }

    // ------------------------------------------------------------- analyze
    async function analyze() {
        var clip = state.clip;
        if (!clip || state.busy) return;
        if (!clip.mediaPath) { setStatus('This clip has no media file on disk (nested sequence or merged clip?).', 'err'); return; }
        state.busy = true; setBusy(true); showProgress(0); setStatus2('');
        var t0 = Date.now();
        try {
            if (!window.BeatEngine || !window.BeatDecode) throw new Error('Panel scripts did not load (beat-engine.js / decode.js). Close and reopen the panel.');
            var dec = MOCK ? mockDecode() : await window.BeatDecode.decodeFile(nm, clip.mediaPath, 22050, function (s) { setStatus(s); });
            setStatus('Analyzing ' + fmtTime(dec.samples.length / dec.sr) + ' of audio...');
            var res = await window.BeatEngine.analyze(dec.samples, dec.sr,
                { minBpm: state.minBpm, maxBpm: state.maxBpm, tightness: state.tightness },
                function (frac, stage) { showProgress(stage === 'spectrum' ? frac * 0.9 : 0.95); });
            res.decoder = dec.decoder || 'mock';
            res.mediaPath = clip.mediaPath;
            cache[clip.mediaPath] = res;
            state.analysis = res;
            state.bpm = res.bpm;
            state.phase = res.grid ? res.grid.phase : (res.beats[0] || 0);
            renderAll();
            var secs = ((Date.now() - t0) / 1000).toFixed(1);
            setStatus('Done in ' + secs + 's: ' + res.beats.length + ' beats, ' + fmtBpm(res.bpm) + ' BPM, '
                + (res.grid && res.grid.steady ? 'steady tempo' : 'tempo varies') + ' (' + res.decoder + ')', 'ok');
        } catch (e) {
            setStatus(e && e.message ? e.message : String(e), 'err');
        } finally {
            state.busy = false; setBusy(false); showProgress(null);
        }
    }
    function setBusy(b) {
        $('analyzeBtn').disabled = b || !state.clip;
        $('analyzeBtn').textContent = b ? 'Analyzing...' : (state.analysis ? 'Re-analyze' : 'Analyze');
        $('addBtn').disabled = b || !state.analysis || !state.clip;
    }

    // exact = true: a tempo the user typed, kept to the digit (only the beat position is fitted).
    // Otherwise (/2, x2, a candidate) the tempo is refined against the audio.
    function setBpm(bpm, exact) {
        bpm = parseFloat(bpm);
        if (!(bpm > 10 && bpm < 500)) return;
        state.bpm = bpm;
        if (state.analysis) {
            window.BeatEngine.retrack(state.analysis, bpm, { tightness: state.tightness, exact: !!exact });
            state.bpm = state.analysis.bpm;
            state.phase = state.analysis.grid ? state.analysis.grid.phase : (state.analysis.beats[0] || 0);
        }
        renderResult(); renderCount();
    }
    function fmtBpm(b) { return String(Math.round(b * 100) / 100); }
    function shiftHalf() {
        var a = state.analysis;
        if (!a) return;
        window.BeatEngine.shiftHalfBeat(a);
        state.phase = a.grid ? a.grid.phase : (a.beats[0] || 0);
        renderResult(); renderCount();
    }

    // ------------------------------------------------------- marker times
    function rangeLimits() {
        var a = state.analysis, c = state.clip;
        var useRange = state.target === 'sequence' || state.onlyUsed;
        var lo = useRange && c && c.inPoint !== null ? c.inPoint : 0;
        var hi = useRange && c && c.outPoint !== null ? c.outPoint : (a ? a.duration : 0);
        return { lo: lo, hi: Math.min(hi, a ? a.duration + 0.05 : hi) };
    }
    function resolvedDownbeat() {
        var a = state.analysis;
        if (!a) return 0;
        if (state.downbeat === 'auto') return window.BeatEngine.guessDownbeat(a.beats, a.bass, a.env, a.hopSec, state.every);
        var k = parseInt(state.downbeat, 10);
        return isNaN(k) ? 0 : (k % state.every);
    }
    // marker positions in media time (seconds), before range filtering
    function rawMediaTimes() {
        var a = state.analysis;
        if (!a) return [];
        var off = (state.offsetMs || 0) / 1000, times = [], i;
        if (state.mode === 'beats') {
            var k = resolvedDownbeat();
            for (i = k; i < a.beats.length; i += state.every) times.push(a.beats[i] + off);
        } else if (state.mode === 'grid') {
            var period = 60 / state.bpm, step = period * state.every;
            // line the grid's "every N" up with the same beats that Beats mode would mark
            var ref = 0;
            if (a.beats.length) {
                var i0 = (a.beats[0] === 0 && a.beats.length > 1) ? 1 : 0;
                ref = Math.round((a.beats[i0] - (state.phase || 0)) / period) - i0;
            }
            var start = (state.phase || 0) + (ref + resolvedDownbeat()) * period;
            start = start - Math.floor(start / step) * step;
            for (var t = start; t <= a.duration; t += step) times.push(t + off);
        } else {
            var on = window.BeatEngine.pickOnsets(a.env, a.hopSec, state.sensitivity);
            for (i = 0; i < on.length; i++) times.push(on[i] + off);
        }
        return times;
    }
    function mediaTimes() {
        var r = rangeLimits(), all = rawMediaTimes(), out = [];
        for (var i = 0; i < all.length; i++) if (all[i] >= r.lo - 1e-6 && all[i] <= r.hi + 1e-6 && all[i] >= 0) out.push(all[i]);
        return out;
    }
    function toSequenceTime(t) {
        var c = state.clip, speed = c.speed || 1;
        var s = c.start + (t - c.inPoint) / speed;
        if (state.snap && state.fps) s = Math.round(s * state.fps) / state.fps;
        return s;
    }
    function buildPayload() {
        var mt = mediaTimes(), times = [], names = [];
        var unitName = state.name || 'Beat';
        for (var i = 0; i < mt.length; i++) {
            var t = state.target === 'sequence' ? toSequenceTime(mt[i]) : mt[i];
            if (t < 0) continue;
            times.push(Math.round(t * 1e6) / 1e6);
            names.push(state.number ? unitName + ' ' + (i + 1) : unitName);
        }
        return {
            target: state.target,
            projectItemNodeId: state.clip.projectItemNodeId,
            times: times, names: names,
            colorIndex: parseInt(state.color, 10),
            clearFirst: !!state.clearFirst
        };
    }

    async function addMarkers() {
        if (!state.analysis || !state.clip || state.busy) return;
        var payload = buildPayload();
        if (!payload.times.length) { setStatus2('Nothing to add in the selected range.', 'warn'); return; }
        $('addBtn').disabled = true; setStatus2('Adding ' + payload.times.length + ' markers...');
        try {
            var r = await host('BM_addMarkers', payload);
            var msg = 'Added ' + r.added + ' ' + (state.target === 'clip' ? 'clip' : 'sequence') + ' markers';
            if (r.removed) msg += ', replaced ' + r.removed + ' old';
            if (!r.colorOk) msg += ' (marker color not supported by this Premiere version)';
            setStatus2(msg, 'ok');
        } catch (e) {
            setStatus2(e.message, 'err');
        } finally { $('addBtn').disabled = !state.analysis; }
    }
    async function clearMarkers() {
        if (!state.clip) return;
        try {
            var r = await host('BM_clearMarkers', { target: state.target, projectItemNodeId: state.clip.projectItemNodeId });
            setStatus2('Removed ' + r.removed + ' markers.', 'ok');
        } catch (e) { setStatus2(e.message, 'err'); }
    }

    // -------------------------------------------------------------- render
    function renderClip() {
        var c = state.clip, card = $('clipCard');
        if (!c) {
            card.className = 'clip none';
            $('clipName').textContent = 'Select an audio clip in the timeline';
            $('clipMeta').innerHTML = '&nbsp;';
        } else {
            card.className = 'clip';
            $('clipName').textContent = c.name || baseName(c.mediaPath) || '(unnamed clip)';
            $('clipName').title = c.mediaPath || '';
            var meta = baseName(c.mediaPath) || 'no media path';
            meta += '  |  in ' + fmtTime(c.inPoint) + ' - out ' + fmtTime(c.outPoint);
            if (c.speed && Math.abs(c.speed - 1) > 1e-6) meta += '  |  speed ' + Math.round(c.speed * 100) + '%';
            if (selectionNote) meta += '  |  ' + selectionNote;
            $('clipMeta').textContent = meta;
            $('clipMeta').title = c.mediaPath || '';
        }
        setBusy(state.busy);
    }

    function renderResult() {
        var a = state.analysis, sec = $('resultSection');
        if (!a) { sec.classList.add('hidden'); return; }
        sec.classList.remove('hidden');
        if (document.activeElement !== $('bpmInput')) $('bpmInput').value = fmtBpm(state.bpm);
        $('shiftBtn').classList.toggle('on', !!a._unshifted);
        var st = a.tempo.strength || 0;
        $('confidence').textContent = st > 0.45 ? 'strong pulse' : st > 0.25 ? 'medium confidence' : 'weak pulse';
        var chips = $('candidates'); chips.innerHTML = '';
        a.tempo.candidates.forEach(function (c) {
            var el = document.createElement('span');
            el.className = 'chip' + (Math.abs(c.bpm - state.bpm) < 0.75 ? ' active' : '');
            el.textContent = c.bpm.toFixed(1);
            el.title = 'Use ' + c.bpm + ' BPM';
            el.onclick = function () { setBpm(c.bpm); };
            chips.appendChild(el);
        });
        var g = a.grid, info;
        if (g && g.steady) {
            info = 'Steady tempo: ' + a.beats.length + ' beats on an even ' + fmtBpm(g.bpm) + ' BPM grid, first beat at ' + g.phase.toFixed(3) + ' s';
            if (g.flipped) info += '  |  placed on the kick/bass, not on the loudest hits';
        } else {
            info = 'Tempo varies: ' + a.beats.length + ' beats followed by ear over ' + fmtTime(a.duration);
            if (g) info += '  |  average ' + g.bpm.toFixed(2) + ' BPM, drift ' + g.residualMs.toFixed(0) + ' ms (BPM grid mode will not fit well)';
        }
        if (a._unshifted) info += '  |  shifted by half a beat';
        $('beatInfo').textContent = info;
        if (document.activeElement !== $('phaseInput')) $('phaseInput').value = (state.phase || 0).toFixed(3);
        drawViz();
    }

    function renderOptions() {
        document.querySelectorAll('#modeSeg button').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-v') === state.mode); });
        document.querySelectorAll('#targetSeg button').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-v') === state.target); });
        $('everyRow').classList.toggle('hidden', state.mode === 'onsets');
        $('downbeatRow').classList.toggle('hidden', state.mode === 'onsets' || state.every === 1);
        $('gridRow').classList.toggle('hidden', state.mode !== 'grid');
        $('sensRow').classList.toggle('hidden', state.mode !== 'onsets');
        $('onlyUsedRow').classList.toggle('hidden', state.target !== 'clip');
        $('snapRow').classList.toggle('hidden', state.target !== 'sequence');
        $('everySel').value = String(state.every);
        var db = $('downbeatSel'), want = state.every;
        if (db.options.length !== want + 1) {
            db.innerHTML = '<option value="auto">Auto (strongest)</option>';
            for (var i = 0; i < want; i++) { var o = document.createElement('option'); o.value = String(i); o.textContent = 'Beat ' + (i + 1); db.appendChild(o); }
        }
        db.value = state.downbeat === 'auto' || parseInt(state.downbeat, 10) >= want ? 'auto' : String(state.downbeat);
        $('sensInput').value = Math.round(state.sensitivity * 100); $('sensVal').textContent = Math.round(state.sensitivity * 100);
        $('offsetInput').value = state.offsetMs;
        $('colorSel').value = String(state.color);
        $('nameInput').value = state.name; $('numberChk').checked = !!state.number;
        $('clearChk').checked = !!state.clearFirst; $('onlyUsedChk').checked = !!state.onlyUsed; $('snapChk').checked = !!state.snap;
        $('minBpmInput').value = state.minBpm; $('maxBpmInput').value = state.maxBpm; $('tightInput').value = state.tightness;
    }

    function renderCount() {
        if (!state.analysis || !state.clip) { $('count').textContent = ''; return; }
        var mt = mediaTimes();
        var txt = 'Will add ' + mt.length + ' marker' + (mt.length === 1 ? '' : 's');
        if (state.mode !== 'onsets' && state.bpm) txt += ' (every ' + (60 / state.bpm * state.every).toFixed(3) + ' s)';
        if (state.mode === 'beats' && state.every > 1 && state.downbeat === 'auto') txt += ', start on beat ' + (resolvedDownbeat() + 1);
        $('count').textContent = txt;
        drawViz();
    }

    function drawViz() {
        var cv = $('viz'), a = state.analysis;
        if (!cv || !a) return;
        var ctx = cv.getContext('2d'), W = cv.width, H = cv.height;
        ctx.clearRect(0, 0, W, H);
        var r = rangeLimits();
        var lo = Math.max(0, r.lo), hi = Math.min(a.duration, r.hi);
        if (state.target === 'clip' && !state.onlyUsed) { lo = 0; hi = a.duration; }
        if (hi <= lo) { lo = 0; hi = a.duration; }
        var env = a.env, hop = a.hopSec;
        var f0 = Math.floor(lo / hop), f1 = Math.min(env.length - 1, Math.ceil(hi / hop));
        var perPx = Math.max(1, (f1 - f0) / W), mx = 1e-6;
        var col = new Float32Array(W);
        for (var x = 0; x < W; x++) {
            var s = f0 + Math.floor(x * perPx), e = f0 + Math.floor((x + 1) * perPx), m = 0;
            for (var f = s; f < e && f <= f1; f++) if (env[f] > m) m = env[f];
            col[x] = m; if (m > mx) mx = m;
        }
        ctx.fillStyle = 'rgba(120,180,255,0.55)';
        for (var px = 0; px < W; px++) { var h = (col[px] / mx) * (H - 6); ctx.fillRect(px, H - h, 1, h); }
        var times = mediaTimes();
        var every = state.every;
        ctx.fillStyle = 'rgba(255,200,60,0.95)';
        for (var i = 0; i < times.length; i++) {
            var t = times[i]; if (t < lo || t > hi) continue;
            var xx = Math.round((t - lo) / (hi - lo) * (W - 1));
            var tall = (state.mode !== 'onsets' && every > 1) ? false : true;
            ctx.fillRect(xx, 0, 1, tall ? H : H);
        }
        // in/out shading when showing the whole media
        if (state.target === 'clip' && !state.onlyUsed && state.clip && state.clip.inPoint !== null) {
            ctx.fillStyle = 'rgba(0,0,0,0.35)';
            var xi = (state.clip.inPoint - lo) / (hi - lo) * W, xo = (state.clip.outPoint - lo) / (hi - lo) * W;
            if (xi > 0) ctx.fillRect(0, 0, xi, H);
            if (xo < W) ctx.fillRect(xo, 0, W - xo, H);
        }
    }

    function renderAll() { renderClip(); renderOptions(); renderResult(); renderCount(); }

    // -------------------------------------------------------------- wiring
    function on(id, ev, fn) { $(id).addEventListener(ev, fn); }
    function wire() {
        on('analyzeBtn', 'click', analyze);
        on('refreshBtn', 'click', function () { state.clip = null; refreshSelection(); });
        on('addBtn', 'click', addMarkers);
        on('clearBtn', 'click', clearMarkers);
        on('bpmInput', 'change', function (e) { setBpm(e.target.value, true); });
        on('bpmInput', 'keydown', function (e) { if (e.key === 'Enter') e.target.blur(); });
        on('shiftBtn', 'click', shiftHalf);
        on('halfBtn', 'click', function () { setBpm(state.bpm / 2); });
        on('doubleBtn', 'click', function () { setBpm(state.bpm * 2); });
        document.querySelectorAll('#modeSeg button').forEach(function (b) {
            b.addEventListener('click', function () { state.mode = b.getAttribute('data-v'); saveSettings(); renderOptions(); renderCount(); });
        });
        document.querySelectorAll('#targetSeg button').forEach(function (b) {
            b.addEventListener('click', function () { state.target = b.getAttribute('data-v'); saveSettings(); renderOptions(); renderCount(); });
        });
        on('everySel', 'change', function (e) { state.every = parseInt(e.target.value, 10) || 1; saveSettings(); renderOptions(); renderCount(); });
        on('downbeatSel', 'change', function (e) { state.downbeat = e.target.value; saveSettings(); renderCount(); });
        on('phaseInput', 'change', function (e) { var v = parseFloat(e.target.value); if (v >= 0) state.phase = v; renderCount(); });
        on('sensInput', 'input', function (e) { state.sensitivity = parseInt(e.target.value, 10) / 100; $('sensVal').textContent = e.target.value; saveSettings(); renderCount(); });
        on('offsetInput', 'change', function (e) { state.offsetMs = parseFloat(e.target.value) || 0; saveSettings(); renderCount(); });
        on('colorSel', 'change', function (e) { state.color = parseInt(e.target.value, 10); saveSettings(); });
        on('nameInput', 'input', function (e) { state.name = e.target.value; saveSettings(); });
        on('numberChk', 'change', function (e) { state.number = e.target.checked; saveSettings(); });
        on('clearChk', 'change', function (e) { state.clearFirst = e.target.checked; saveSettings(); });
        on('onlyUsedChk', 'change', function (e) { state.onlyUsed = e.target.checked; saveSettings(); renderCount(); });
        on('snapChk', 'change', function (e) { state.snap = e.target.checked; saveSettings(); });
        on('minBpmInput', 'change', function (e) { state.minBpm = parseFloat(e.target.value) || 70; saveSettings(); refold(); });
        on('maxBpmInput', 'change', function (e) { state.maxBpm = parseFloat(e.target.value) || 150; saveSettings(); refold(); });
        on('tightInput', 'change', function (e) { state.tightness = parseFloat(e.target.value) || 100; saveSettings(); if (state.bpm) setBpm(state.bpm); });
        window.addEventListener('resize', drawViz);
    }
    function refold() {
        if (!state.analysis) return;
        var folded = window.BeatEngine.foldBpm(state.analysis.tempo.rawBpm || state.bpm, state.minBpm, state.maxBpm);
        setBpm(folded);
    }

    // ---------------------------------------------------------------- mock
    // Open index.html?mock=1 in a normal browser to exercise the UI without Premiere.
    var mockState = { markers: [] };
    function mockHost(fn) {
        if (fn === 'BM_getSelection') return { ok: true, fps: 25, audio: [{ kind: 'audio', name: 'Demo Song.wav', nodeId: 'ti1', projectItemNodeId: 'pi1', mediaPath: '/mock/Demo Song.wav', isSequence: false, start: 12.0, end: 57.0, inPoint: 5.0, outPoint: 50.0, speed: 1, mediaOut: 60 }], video: [] };
        if (fn === 'BM_addMarkers') { var p = arguments[1]; var removed = p.clearFirst ? mockState.markers.length : 0; mockState.markers = p.times.slice(); return { ok: true, added: p.times.length, removed: removed, colorOk: true }; }
        if (fn === 'BM_clearMarkers') { var n = mockState.markers.length; mockState.markers = []; return { ok: true, removed: n }; }
        return { ok: true };
    }
    function mockDecode() {
        var sr = 22050, bpm = 124, seconds = 60, n = seconds * sr, x = new Float32Array(n), period = 60 / bpm;
        for (var i = 0; i < n; i++) x[i] = 0.05 * Math.sin(2 * Math.PI * 220 * i / sr) + (Math.random() - 0.5) * 0.02;
        var k = 0;
        for (var t0 = 0.21; t0 < seconds; t0 += period, k++) {
            var s0 = Math.floor(t0 * sr), len = Math.floor(0.1 * sr);
            for (var j = 0; j < len && s0 + j < n; j++) { var tt = j / sr; x[s0 + j] += 0.8 * Math.exp(-tt * 25) * Math.sin(2 * Math.PI * (60 + 80 * Math.exp(-tt * 40)) * tt); }
            if (k % 4 === 0) for (var q = 0; q < len && s0 + q < n; q++) x[s0 + q] += 0.5 * Math.exp(-q / sr * 30) * (Math.random() - 0.5);
        }
        return { samples: x, sr: sr, decoder: 'mock' };
    }

    // ---------------------------------------------------------------- init
    loadSettings();
    wire();
    renderAll();
    if (window.CEP && window.CEP.available) {
        applyTheme(window.CEP.hostEnvironment());
        window.CEP.onThemeChange(applyTheme);
        if (!nm) setStatus('Node.js is not enabled for this panel; audio decoding will fail.', 'warn');
    }
    refreshSelection();
    setInterval(refreshSelection, 1500);
})();
