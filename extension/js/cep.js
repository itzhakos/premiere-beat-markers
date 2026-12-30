/*
 * Minimal CEP bridge (replaces Adobe's CSInterface.js for the few calls we need).
 * Everything goes through window.__adobe_cep__, which Premiere injects into the panel.
 */
(function () {
    'use strict';
    var cep = window.__adobe_cep__ || null;

    function evalScript(code) {
        return new Promise(function (resolve, reject) {
            if (!cep) return reject(new Error('Not running inside Premiere Pro'));
            try {
                cep.evalScript(code, function (res) {
                    if (res === 'EvalScript error.') reject(new Error('ExtendScript error (see host.jsx)'));
                    else resolve(res);
                });
            } catch (e) { reject(e); }
        });
    }

    function hostEnvironment() {
        if (!cep) return null;
        try { return JSON.parse(cep.getHostEnvironment()); } catch (e) { return null; }
    }

    function onThemeChange(cb) {
        if (!cep) return;
        try {
            cep.addEventListener('com.adobe.csxs.events.ThemeColorChanged', function () { cb(hostEnvironment()); }, null);
        } catch (e) {}
    }

    function extensionPath() {
        if (!cep) return '';
        try { return cep.getSystemPath('extension'); } catch (e) { return ''; }
    }

    function nodeModules() {
        var req = null, platform = 'darwin';
        if (window.cep_node && window.cep_node.require) {
            req = window.cep_node.require;
            try { platform = window.cep_node.process.platform; } catch (e) {}
        } else if (typeof window.require === 'function') {
            req = window.require;
            try { platform = process.platform; } catch (e2) {}
        }
        if (!req) return null;
        try {
            return { fs: req('fs'), os: req('os'), path: req('path'), child_process: req('child_process'), platform: platform };
        } catch (e3) { return null; }
    }

    window.CEP = {
        available: !!cep,
        evalScript: evalScript,
        hostEnvironment: hostEnvironment,
        onThemeChange: onThemeChange,
        extensionPath: extensionPath,
        nodeModules: nodeModules
    };
})();
