// SPDX-License-Identifier: GPL-2.0-or-later
//
// With PaperWM, carry on to the next workspace when its "switch to the
// left/right window" shortcuts (Super+Left/Right) run out of windows, as if
// the workspaces' strips were joined end to end.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const {LEFT, RIGHT} = Meta.MotionDirection;
const ACTIONS = {'switch-left': LEFT, 'switch-right': RIGHT};

export class StripEdge {
    // @modules: PaperWM's tiling, navigator and keybindings modules,
    // @injections: undone by the caller
    constructor(settings, modules, injections) {
        this._settings = settings;
        this._modules = modules;
        this._idleId = 0;
        this._relaxed = [];

        // eslint-disable-next-line consistent-this
        const self = this;
        const space = modules.tiling.Space?.prototype;
        for (const [name, direction] of [['switchLeft', LEFT], ['switchRight', RIGHT]]) {
            if (!space?.[name])
                continue;
            // returns whether there was a window to switch to
            injections.overrideMethod(space, name, original => function (loop, ...args) {
                const switched = original.call(this, loop, ...args);
                // scrolling over the strip comes here too
                const scrolled = Clutter.get_current_event()?.type() === Clutter.EventType.SCROLL;
                if (!switched && !loop && !scrolled)
                    self._queueMove(this, direction);
                return switched;
            });
        }

        // PaperWM skips these shortcuts when the strip has no window, which
        // would leave the user stuck on an empty workspace
        for (const name of Object.keys(ACTIONS)) {
            const options = modules.keybindings.byMutterName?.(name)?.options;
            if (!options?.mutterFlags)
                continue;
            this._relaxed.push([options, options.mutterFlags]);
            options.mutterFlags &= ~Meta.KeyBindingFlags.PER_WINDOW;
        }
        // and with no window focused either, mutter leaves the keys to us
        global.stage.connectObject('captured-event',
            (stage, event) => this._onStageEvent(event), this);
    }

    get _enabled() {
        return this._settings.get_boolean('strip-edge-workspaces');
    }

    _onStageEvent(event) {
        if (event.type() !== Clutter.EventType.KEY_PRESS || !this._enabled ||
            global.display.focus_window || Main.modalCount > 0 || Main.overview.visible)
            return Clutter.EVENT_PROPAGATE;

        const id = global.display.get_keybinding_action(event.get_key_code(), event.get_state());
        const direction = id === Meta.KeyBindingAction.NONE
            ? undefined : ACTIONS[this._modules.keybindings.byId(id)?.name];
        const space = this._modules.tiling.spaces?.activeSpace;
        if (direction === undefined || !space || space.length > 0)
            return Clutter.EVENT_PROPAGATE;

        this._queueMove(space, direction);
        return Clutter.EVENT_STOP;
    }

    // Once PaperWM is done with the key press
    _queueMove(space, direction) {
        if (!this._enabled || this._modules.tiling.inGrab || this._idleId)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            try {
                this._move(space, direction);
            } catch (e) {
                console.warn(`Workspace Lanes: can't go on to the next workspace: ${e}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // The next workspace that isn't already showing on another display
    _neighbour(space, direction) {
        const {spaces} = this._modules.tiling;
        const shown = [...spaces.monitors.values()];
        const manager = global.workspace_manager;
        const step = direction === RIGHT ? 1 : -1;
        for (let i = space.workspace.index() + step; i >= 0 && i < manager.n_workspaces; i += step) {
            const next = spaces.spaceOf(manager.get_workspace_by_index(i));
            if (next && !shown.includes(next))
                return next;
        }
        return null;
    }

    _move(space, direction) {
        const {navigator} = this._modules;
        const next = this._neighbour(space, direction);
        if (!next && space.length > 0)
            return;

        // end PaperWM's navigation as releasing Super does; the next press
        // starts another
        navigator.finishDispatching();
        navigator.finishNavigation();
        if (!next)
            return;

        // in at the near end: the first window going right, the last going
        // left
        const column = direction === RIGHT ? next[0] : next[next.length - 1];
        const window = column?.includes(next.selectedWindow) ? next.selectedWindow : column?.[0];
        next.activateWithFocus(window ?? null);
    }

    destroy() {
        if (this._idleId)
            GLib.source_remove(this._idleId);
        this._idleId = 0;
        global.stage.disconnectObject(this);
        this._relaxed.forEach(([options, flags]) => (options.mutterFlags = flags));
        this._relaxed = [];
    }
}
