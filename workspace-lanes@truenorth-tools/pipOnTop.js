// SPDX-License-Identifier: GPL-2.0-or-later
//
// Keeps picture-in-picture windows in front of fullscreen ones. "Always on
// top" does that by itself, except under PaperWM: it makes fullscreen windows
// always on top as well and raises them whenever they get focus.

import {isPip} from './pip.js';

export class PipOnTop {
    constructor() {
        global.display.connectObject(
            // the window was raised just before this, and the new order isn't
            // on screen yet: doing it now saves a frame without the video
            'notify::focus-window', () => this._onFocus(),
            'restacked', () => this._sync(), this);
        this._sync();
    }

    destroy() {
        global.display.disconnectObject(this);
    }

    // The windows to keep in front, bottom to top. One that isn't always on
    // top is where the user wants it
    _pips(windows) {
        return windows.filter(w =>
            w?.is_above() && !w.minimized && !w.fullscreen && isPip(w));
    }

    _onFocus() {
        const focus = global.display.focus_window;
        if (!focus?.fullscreen)
            return;
        this._pips(this._windows())
            .filter(w => w.get_monitor() === focus.get_monitor())
            .forEach(w => w.raise());
    }

    // Raising restacks again, but then nothing is left to raise
    _sync() {
        const windows = this._windows();
        const workspace = global.workspace_manager.get_active_workspace();
        this._pips(windows)
            .filter(pip => windows.slice(windows.indexOf(pip) + 1).some(w =>
                w?.fullscreen && !w.minimized &&
                w.get_monitor() === pip.get_monitor() &&
                w.located_on_workspace(workspace)))
            .forEach(pip => pip.raise());
    }

    // Bottom to top, as on screen
    _windows() {
        return global.get_window_actors().map(a => a.meta_window);
    }
}
