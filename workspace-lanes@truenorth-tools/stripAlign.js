// SPDX-License-Identifier: GPL-2.0-or-later
//
// With PaperWM, where a strip that doesn't fill the display sits on it: at
// the left, in the centre (PaperWM's own choice) or at the right.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class StripAlign {
    // @modules: PaperWM's tiling and settings modules, @injections: undone
    // by the caller
    constructor(settings, modules, injections) {
        this._settings = settings;
        this._modules = modules;

        // eslint-disable-next-line consistent-this
        const self = this;
        const space = modules.tiling.Space?.prototype;
        if (space?.layout) {
            injections.overrideMethod(space, 'layout', original => function (animate = true, ...args) {
                const result = original.call(this, animate, ...args);
                self._align(this, animate);
                return result;
            });
        }
        settings.connectObject('changed::strip-alignment', () => this._alignAll(), this);
        this._alignAll();
    }

    _alignAll() {
        this._modules.tiling.spaces?.forEach(space => this._align(space, true));
    }

    _align(space, animate) {
        try {
            const x = this._targetFor(space);
            if (x === null || x === space.targetX)
                return;
            const window = space[0][0];
            this._modules.tiling.move_to(space, window, {
                x: x + window.clone.targetX,
                animate: animate && !Main.overview.visible,
            });
        } catch (e) {
            console.warn(`Workspace Lanes: can't align PaperWM's strip: ${e}`);
        }
    }

    // Where @space's strip should start on its display, or null to leave it
    _targetFor(space) {
        const {tiling, settings: {prefs}} = this._modules;
        // still filling up, being dragged around, or set to centre or edge
        // each window as it's selected
        if (!space._populated || space._inLayout || space.length === 0 ||
            tiling.inGrab || space.focusMode !== 0)
            return null;

        const area = space.workArea();
        const gap = prefs.window_gap;
        // PaperWM nudges windows off the very edge
        const margin = prefs.horizontal_margin || prefs.minimum_margin;
        // the strip has a gap at both ends
        const strip = space.cloneContainer.width;
        const windows = strip - 2 * gap;
        if (area.width <= 0 || windows > area.width - 2 * margin)
            return null;
        // PaperWM centres a window about this wide whenever it's selected
        if (space.length === 1 &&
            windows > area.width * 0.9 - 2 * (prefs.horizontal_margin + gap))
            return null;

        switch (this._settings.get_string('strip-alignment')) {
        case 'left':
            return area.x + margin - gap;
        case 'right':
            return area.x + area.width - margin - (strip - gap);
        default:
            return area.x + Math.round((area.width - strip) / 2);
        }
    }

    destroy() {
        this._settings.disconnectObject(this);
    }
}
