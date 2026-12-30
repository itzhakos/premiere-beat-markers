/*
 * Beat Markers - Premiere Pro host script (ExtendScript, ES3 only).
 * Every public function returns a JSON string: {ok:true,...} or {ok:false,error:"..."}.
 */

var BM_TAG = "BeatMarkers"; // written into marker.comments so we can find our own markers later

// ---------- minimal JSON encoder (ExtendScript has no JSON object) ----------
function BM_esc(s) {
    s = String(s);
    var out = "";
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        var code = s.charCodeAt(i);
        if (c === '"') out += '\\"';
        else if (c === '\\') out += '\\\\';
        else if (c === '\n') out += '\\n';
        else if (c === '\r') out += '\\r';
        else if (c === '\t') out += '\\t';
        else if (code < 32) out += '\\u' + ('000' + code.toString(16)).slice(-4);
        else out += c;
    }
    return '"' + out + '"';
}
function BM_json(v) {
    if (v === null || v === undefined) return "null";
    var t = typeof v;
    if (t === "number") return isFinite(v) ? String(v) : "null";
    if (t === "boolean") return v ? "true" : "false";
    if (t === "string") return BM_esc(v);
    if (v instanceof Array) {
        var a = [];
        for (var i = 0; i < v.length; i++) a.push(BM_json(v[i]));
        return "[" + a.join(",") + "]";
    }
    var parts = [];
    for (var k in v) {
        if (v.hasOwnProperty(k) && typeof v[k] !== "function") parts.push(BM_esc(k) + ":" + BM_json(v[k]));
    }
    return "{" + parts.join(",") + "}";
}
function BM_parse(json) {
    // payload always comes from our own panel, so eval is acceptable here
    return eval("(" + json + ")");
}
function BM_ok(o) { o.ok = true; return BM_json(o); }
function BM_err(msg) { return BM_json({ ok: false, error: String(msg) }); }

function BM_secs(timeObj) {
    try { if (timeObj && typeof timeObj.seconds === "number") return timeObj.seconds; } catch (e) {}
    return null;
}

// ---------- project item lookup ----------
function BM_findItemByNodeId(root, nodeId) {
    if (!root) return null;
    try { if (root.nodeId === nodeId) return root; } catch (e) {}
    var kids = null;
    try { kids = root.children; } catch (e2) {}
    if (!kids) return null;
    for (var i = 0; i < kids.numItems; i++) {
        var hit = BM_findItemByNodeId(kids[i], nodeId);
        if (hit) return hit;
    }
    return null;
}

function BM_describeTrackItem(ti, trackIndex, kind) {
    var pi = null;
    try { pi = ti.projectItem; } catch (e) {}
    var path = "";
    try { if (pi) path = pi.getMediaPath(); } catch (e1) {}
    var speed = 1;
    try { speed = ti.getSpeed(); } catch (e2) {}
    if (!speed || !isFinite(speed)) speed = 1;
    var piNode = "";
    try { if (pi) piNode = pi.nodeId; } catch (e3) {}
    var isSeq = false;
    try { if (pi) isSeq = pi.isSequence(); } catch (e4) {}
    var name = "";
    try { name = ti.name; } catch (e5) {}
    var nodeId = "";
    try { nodeId = ti.nodeId; } catch (e6) {}
    var mediaDuration = null;
    try {
        // outPoint of a fresh clip is the media duration; projectItem has no direct duration,
        // so we read the clip's own out point as a lower bound and let the panel use the decoded length.
        mediaDuration = BM_secs(pi.getOutPoint ? pi.getOutPoint() : null);
    } catch (e7) {}
    return {
        kind: kind,
        trackIndex: trackIndex,
        name: name,
        nodeId: nodeId,
        projectItemNodeId: piNode,
        mediaPath: path,
        isSequence: isSeq,
        start: BM_secs(ti.start),
        end: BM_secs(ti.end),
        inPoint: BM_secs(ti.inPoint),
        outPoint: BM_secs(ti.outPoint),
        speed: speed,
        mediaOut: mediaDuration
    };
}

// Returns the selected clips in the active sequence (audio first).
function BM_getSelection() {
    try {
        var seq = app.project.activeSequence;
        if (!seq) return BM_err("No active sequence.");
        var sel = null;
        try { sel = seq.getSelection(); } catch (e) { sel = null; }
        var audio = [], video = [];
        if (sel && sel.length) {
            for (var i = 0; i < sel.length; i++) {
                var ti = sel[i];
                var mt = "";
                try { mt = ti.mediaType; } catch (e1) {}
                if (mt === "Audio") audio.push(BM_describeTrackItem(ti, -1, "audio"));
                else video.push(BM_describeTrackItem(ti, -1, "video"));
            }
        } else {
            // Older hosts: fall back to scanning tracks for isSelected()
            for (var t = 0; t < seq.audioTracks.numTracks; t++) {
                var tr = seq.audioTracks[t];
                for (var c = 0; c < tr.clips.numItems; c++) {
                    var cl = tr.clips[c];
                    var s = false;
                    try { s = cl.isSelected(); } catch (e2) {}
                    if (s) audio.push(BM_describeTrackItem(cl, t, "audio"));
                }
            }
            for (var v = 0; v < seq.videoTracks.numTracks; v++) {
                var vtr = seq.videoTracks[v];
                for (var vc = 0; vc < vtr.clips.numItems; vc++) {
                    var vcl = vtr.clips[vc];
                    var vs = false;
                    try { vs = vcl.isSelected(); } catch (e3) {}
                    if (vs) video.push(BM_describeTrackItem(vcl, v, "video"));
                }
            }
        }
        var fps = null;
        try { fps = 1 / seq.getSettings().videoFrameRate.seconds; } catch (e4) {}
        return BM_ok({
            sequenceName: seq.name,
            sequenceId: seq.sequenceID,
            fps: fps,
            audio: audio,
            video: video
        });
    } catch (err) {
        return BM_err(err);
    }
}

// ---------- markers ----------
function BM_getMarkerCollection(target, projectItemNodeId) {
    if (target === "sequence") {
        var seq = app.project.activeSequence;
        if (!seq) throw new Error("No active sequence.");
        return seq.markers;
    }
    var pi = BM_findItemByNodeId(app.project.rootItem, projectItemNodeId);
    if (!pi) throw new Error("Could not find the clip in the project (nodeId " + projectItemNodeId + ").");
    if (!pi.getMarkers) throw new Error("This Premiere version does not expose clip markers to scripts.");
    var mc = pi.getMarkers();
    if (!mc) throw new Error("Clip has no marker collection.");
    return mc;
}

function BM_removeTagged(markers) {
    var removed = 0;
    var m = null;
    try { m = markers.getFirstMarker(); } catch (e) { m = null; }
    var guard = 0;
    while (m && guard < 100000) {
        guard++;
        var next = null;
        try { next = markers.getNextMarker(m); } catch (e1) { next = null; }
        var isOurs = false;
        try { isOurs = (m.comments === BM_TAG); } catch (e2) {}
        if (isOurs) {
            try { markers.deleteMarker(m); removed++; } catch (e3) {}
        }
        m = next;
    }
    return removed;
}

/*
 * payload = {
 *   target: "clip" | "sequence",
 *   projectItemNodeId: "...",
 *   times: [seconds, ...],         // clip: media time; sequence: sequence time
 *   names: ["Beat 1", ...],        // optional, same length as times
 *   colorIndex: 0..7 | -1,         // -1 = leave default
 *   clearFirst: true|false
 * }
 */
function BM_addMarkers(json) {
    try {
        var p = BM_parse(json);
        var markers = BM_getMarkerCollection(p.target, p.projectItemNodeId);
        var removed = 0;
        if (p.clearFirst) removed = BM_removeTagged(markers);
        var added = 0, colorOk = true;
        for (var i = 0; i < p.times.length; i++) {
            var t = p.times[i];
            if (typeof t !== "number" || !isFinite(t) || t < 0) continue;
            var mk = markers.createMarker(t);
            if (!mk) continue;
            try { mk.name = (p.names && p.names[i]) ? p.names[i] : ("Beat " + (i + 1)); } catch (e1) {}
            try { mk.comments = BM_TAG; } catch (e2) {}
            if (p.colorIndex !== undefined && p.colorIndex !== null && p.colorIndex >= 0) {
                try { mk.setColorByIndex(p.colorIndex); } catch (e3) { colorOk = false; }
            }
            added++;
        }
        return BM_ok({ added: added, removed: removed, colorOk: colorOk });
    } catch (err) {
        return BM_err(err);
    }
}

function BM_clearMarkers(json) {
    try {
        var p = BM_parse(json);
        var markers = BM_getMarkerCollection(p.target, p.projectItemNodeId);
        var removed = BM_removeTagged(markers);
        return BM_ok({ removed: removed });
    } catch (err) {
        return BM_err(err);
    }
}

function BM_ping() {
    try {
        return BM_ok({ app: app.appName, version: app.version, project: app.project.name });
    } catch (err) {
        return BM_err(err);
    }
}
