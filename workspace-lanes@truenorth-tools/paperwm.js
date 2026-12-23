// SPDX-License-Identifier: GPL-2.0-or-later
//
// Reads PaperWM's own state while it is running, for the two places where
// GNOME's view of a window is not what the user sees:
//
// - PaperWM lays each workspace out as a strip wider than the display and
//   parks the windows scrolled out of view beyond its edges, which can be
//   over another display. GNOME then counts them as on that display, so
//   their buttons would jump to its taskbar. windowMonitor() gives the
//   display of the window's strip instead.
// - PaperWM's own window switching (its live Alt+Tab, and moving through
//   windows with Super+arrows while Super is held) doesn't use GNOME's
//   switchers, so it reports the window it has selected through
//   'switcher-select' and 'navigator-select'.
//
// - PaperWM shows a workspace of its own on each display. With Workspace
//   Keeper each secondary display keeps one workspace, and the primary
//   works through the rest, as GNOME does with workspaces on the primary
//   display only. secondaryWorkspaces() and primaryWorkspace() tell the
//   taskbars which is where.
//
// PaperWM's modules are already loaded, so importing them gives the live
// ones rather than copies. Nothing here changes what PaperWM does.

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';

import {StripAlign} from './stripAlign.js';
import {StripEdge} from './stripEdge.js';

const PAPERWM_UUID = 'paperwm@paperwm.github.com';

const STRIP_CHANGES = ['monitor-changed', 'swapped', 'window-added', 'window-removed'];

let active = null;

// The index of the display @window belongs to: the one its PaperWM strip
// is on for windows PaperWM tiles, else the one GNOME reports
export function windowMonitor(window) {
    const tiling = active?.tiling;
    if (tiling) {
        try {
            const space = tiling.spaces?.spaceOfWindow(window);
            if (space && space.indexOf(window) !== -1 && space.monitor)
                return space.monitor.index;
        } catch (e) {
            console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        }
    }
    return window.get_monitor();
}

// The workspaces PaperWM shows on displays other than the primary, while
// it runs with more than one display (else an empty set)
export function secondaryWorkspaces() {
    const monitors = active?.tiling?.spaces?.monitors;
    const primary = Main.layoutManager.primaryMonitor;
    if (!monitors || Main.layoutManager.monitors.length < 2)
        return new Set();
    try {
        return new Set([...monitors]
            .filter(([monitor, space]) => monitor !== primary && space?.workspace)
            .map(([, space]) => space.workspace));
    } catch (e) {
        console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        return new Set();
    }
}

// The workspace PaperWM shows on the primary display, or null without
// PaperWM. With PaperWM the active workspace is the one under the pointer,
// which may be a secondary display's.
export function primaryWorkspace() {
    try {
        return active?.tiling?.spaces?.monitors
            ?.get(Main.layoutManager.primaryMonitor)?.workspace ?? null;
    } catch (e) {
        console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        return null;
    }
}

// Whether a fullscreen window covers @monitor (one of
// Main.layoutManager.monitors), so its taskbar should hide. GNOME counts
// a display as in fullscreen while a fullscreen window on it isn't
// minimized, even when the user has moved on to another window of the
// strip. So a window PaperWM tiles counts only while it is the selected
// window of the strip the display shows, the rule PaperWM hides the top
// bar by. Its position and visibility can't be used: it becomes fullscreen
// before it has grown to the display's size, and PaperWM then hides it
// behind a clone, for as long as nothing else moves the strip. Without
// PaperWM, GNOME's answer stands.
export function fullscreenCovers(monitor) {
    if (!monitor.inFullscreen)
        return false;
    const spaces = active?.tiling?.spaces;
    if (!spaces)
        return true;
    try {
        const selected = spaces.monitors?.get(monitor)?.selectedWindow;
        if (selected?.is_fullscreen() && !selected.minimized)
            return true;
    } catch (e) {
        console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        return true;
    }
    // floating windows, which PaperWM leaves where they are
    const workspace = global.workspace_manager.get_active_workspace();
    return global.display.list_all_windows().some(window =>
        window.is_fullscreen() && !window.minimized && !inStrip(window) &&
        window.get_monitor() === monitor.index &&
        window.located_on_workspace(workspace) &&
        window.get_compositor_private()?.visible);
}

// The window actors to watch for changes to fullscreenCovers() that GNOME
// doesn't report (none without PaperWM)
export function watchableActors() {
    if (!active?.tiling)
        return [];
    return global.display.list_all_windows()
        .map(w => w.get_compositor_private())
        .filter(Boolean);
}

// Where @window sits in its PaperWM strip, as [x, y] relative to the
// display showing the strip at its current scroll, or null unless PaperWM
// tiles it. Windows scrolled out of view are parked at the display's edge,
// so their frames don't say where they are in the strip.
export function stripPosition(window) {
    const tiling = active?.tiling;
    if (!tiling)
        return null;
    try {
        const space = tiling.spaces?.spaceOfWindow(window);
        const clone = window.clone;
        if (!space || space.indexOf(window) === -1 || !clone)
            return null;
        const x = space.targetX + clone.targetX;
        const y = clone.targetY;
        return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
    } catch (e) {
        console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        return null;
    }
}

// The order of @a and @b in their PaperWM strip (column, then top to
// bottom), or null unless PaperWM tiles both in the same strip. Their
// positions don't give it: PaperWM parks every window scrolled out of
// view at the same spot just past the display's edge.
export function compareInStrip(a, b) {
    const tiling = active?.tiling;
    if (!tiling)
        return null;
    try {
        const space = tiling.spaces?.spaceOfWindow(a);
        if (!space || space !== tiling.spaces.spaceOfWindow(b))
            return null;
        const ca = space.indexOf(a);
        const cb = space.indexOf(b);
        if (ca === -1 || cb === -1)
            return null;
        return ca - cb || space[ca].indexOf(a) - space[cb].indexOf(b);
    } catch (e) {
        console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        return null;
    }
}

// Whether PaperWM tiles @window in a strip
export function inStrip(window) {
    try {
        const space = active?.tiling?.spaces?.spaceOfWindow(window);
        return !!space && space.indexOf(window) !== -1;
    } catch (e) {
        console.debug(`Workspace Lanes: can't read PaperWM's layout: ${e}`);
        return false;
    }
}

// Move @window within its PaperWM strip so the strip's windows come in the
// order @windows has them. It becomes a column of its own, unless it lands
// between two windows stacked in one column, or next to one it's already
// stacked with.
export function reorderInStrip(window, windows) {
    const tiling = active?.tiling;
    if (!tiling || !inStrip(window))
        return false;
    try {
        const space = tiling.spaces.spaceOfWindow(window);
        const tiled = windows.filter(w => space.indexOf(w) !== -1);
        const index = tiled.indexOf(window);
        const previous = tiled[index - 1];
        const next = tiled[index + 1];
        if (index === -1 || (!previous && !next))
            return false;

        const own = space[space.indexOf(window)];
        const shared = previous && next && space.indexOf(previous) === space.indexOf(next)
            ? space[space.indexOf(next)]
            : null;
        const stack = shared ??
            (next && own.includes(next) || previous && own.includes(previous) ? own : null);

        own.splice(own.indexOf(window), 1);
        if (own.length === 0)
            space.splice(space.findIndex(column => column === own), 1);
        if (stack)
            stack.splice(next && stack.includes(next) ? stack.indexOf(next) : stack.indexOf(previous) + 1, 0, window);
        else
            space.splice(next ? space.indexOf(next) : space.indexOf(previous) + 1, 0, [window]);

        space.layout();
        if (space.selectedWindow)
            tiling.ensureViewport(space.selectedWindow, space, {force: true});
        return true;
    } catch (e) {
        console.warn(`Workspace Lanes: can't move a window in PaperWM's strip: ${e}`);
        return false;
    }
}

// Signals:
// - 'changed': PaperWM started or stopped, a strip changed order or
//   moved to another display, or a display shows another workspace
// - 'switcher-select' (popup, window): PaperWM's Alt+Tab selected @window
// - 'strip-select': a strip selected another window
// - 'navigator-select' (window): moving with Super held selected @window,
//   or null when it finished
export class PaperWMWatcher extends Signals.EventEmitter {
    constructor(settings) {
        super();

        this._settings = settings;
        this._stripEdge = null;
        this._stripAlign = null;
        this.tiling = null;
        this._topbar = null;
        this._injections = new InjectionManager();
        this._loading = 0;
        active = this;

        Main.extensionManager.connectObject('extension-state-changed',
            (_manager, extension) => {
                if (extension.uuid === PAPERWM_UUID)
                    this._load();
            }, this);
        // GNOME's own handler is connected first, so this runs after it
        global.display.connectObject('in-fullscreen-changed',
            () => this._fixTopBar(), this);
        this._load();
    }

    async _load() {
        const loading = ++this._loading;
        const extension = Main.extensionManager.lookup(PAPERWM_UUID);
        let modules = null;
        if (extension?.state === ExtensionState.ACTIVE) {
            const load = name => import(extension.dir.get_child(name).get_uri());
            try {
                modules = await Promise.all(
                    ['tiling.js', 'navigator.js', 'liveAltTab.js',
                        'keybindings.js', 'settings.js', 'topbar.js'].map(load));
            } catch (e) {
                console.debug(`Workspace Lanes: can't read PaperWM's state: ${e}`);
            }
        }
        // destroyed, or PaperWM's state changed again while importing
        if (active !== this || loading !== this._loading)
            return;

        this._stripEdge?.destroy();
        this._stripEdge = null;
        this._stripAlign?.destroy();
        this._stripAlign = null;
        this._injections.clear();
        this.tiling = null;
        this._topbar = null;
        if (modules) {
            const [tiling, navigator, liveAltTab, keybindings, settings, topbar] = modules;
            this.tiling = tiling;
            this._topbar = topbar;
            this._inject(tiling, navigator, liveAltTab);
            this._stripEdge = new StripEdge(this._settings,
                {tiling, navigator, keybindings}, this._injections);
            this._stripAlign = new StripAlign(this._settings,
                {tiling, settings}, this._injections);
        }
        this.emit('changed');
    }

    // GNOME hides the top bar while the workspace has any fullscreen window,
    // even one elsewhere in the strip. PaperWM shows it again when another
    // window gets focus, but on coming from another workspace GNOME notices
    // the fullscreen window after that, and hides the bar for good. So have
    // PaperWM apply its rule once more.
    _fixTopBar() {
        try {
            this._topbar?.fixTopBar?.();
        } catch (e) {
            console.debug(`Workspace Lanes: can't update the top bar: ${e}`);
        }
    }

    _inject(tiling, navigator, liveAltTab) {
        // eslint-disable-next-line consistent-this
        const self = this;

        // A Space is one workspace's strip. It emits 'select' whenever
        // its selected window changes, 'monitor-changed' when it moves to
        // another display, and the others when its order changes (a
        // swap of two windows parked out of view moves neither).
        const space = tiling.Space?.prototype;
        if (space?.emit) {
            this._injections.overrideMethod(space, 'emit',
                original => function (name, ...args) {
                    const result = original.call(this, name, ...args);
                    try {
                        if (name === 'select')
                            self.emit('strip-select');
                        if (name === 'select' && navigator.navigating)
                            self.emit('navigator-select', this.selectedWindow ?? null);
                        else if (STRIP_CHANGES.includes(name))
                            self.emit('changed');
                    } catch (e) {
                        console.debug(`Workspace Lanes: ${e}`);
                    }
                    return result;
                });
        }

        // PaperWM records which workspace each display shows here, on
        // every workspace switch and display change
        const spaces = tiling.Spaces?.prototype;
        if (spaces?.setMonitors) {
            this._injections.overrideMethod(spaces, 'setMonitors',
                original => function (...args) {
                    const result = original.apply(this, args);
                    self.emit('changed');
                    return result;
                });
        }

        // Releasing Super ends the navigation and focuses the window
        const nav = navigator.Navigator?.prototype;
        if (nav?.destroy) {
            this._injections.overrideMethod(nav, 'destroy',
                original => function (...args) {
                    try {
                        return original.apply(this, args);
                    } finally {
                        self.emit('navigator-select', null);
                    }
                });
        }

        const alt = liveAltTab.LiveAltTab?.prototype;
        if (alt?._select) {
            this._injections.overrideMethod(alt, '_select',
                original => function (num, ...args) {
                    const result = original.call(this, num, ...args);
                    self.emit('switcher-select', this,
                        this._switcherList?.windows?.[this._selectedIndex] ?? null);
                    return result;
                });
        }
    }

    destroy() {
        global.display.disconnectObject(this);
        Main.extensionManager.disconnectObject(this);
        this._stripEdge?.destroy();
        this._stripEdge = null;
        this._stripAlign?.destroy();
        this._stripAlign = null;
        this._injections.clear();
        this.tiling = null;
        if (active === this)
            active = null;
    }
}
