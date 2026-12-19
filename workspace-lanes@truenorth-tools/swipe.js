// SPDX-License-Identifier: GPL-2.0-or-later
//
// Four-finger left/right touchpad swipe = Super+Alt+Left/Right.
//
// GNOME normally switches workspaces with its own 3+ finger swipe, but
// PaperWM switches that swipe tracker off. This runs the same action as the
// keyboard shortcut instead (one switch per swipe, with GNOME's popup), so it
// works whatever else has claimed the touchpad gestures.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const FINGERS = 4;
// Same as GNOME's swipe tracker: travel before deciding the direction
const DECIDE_DISTANCE = 16;
// Unaccelerated travel along the swipe before switching (GNOME treats 400
// as a full swipe)
const SWITCH_DISTANCE = 70;

const Phase = Clutter.TouchpadGesturePhase;

export class WorkspaceSwipe {
    constructor(settings) {
        this._settings = settings;
        this._touchpad = new Gio.Settings({
            schema_id: 'org.gnome.desktop.peripherals.touchpad',
        });
        this._reset();
        // captured-event runs before GNOME's and PaperWM's bubbling handlers
        global.stage.connectObject('captured-event',
            (_actor, event) => this._onEvent(event), this);
    }

    _reset() {
        this._state = 'pending';
        this._x = 0;
        this._y = 0;
    }

    _onEvent(event) {
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const phase = event.get_gesture_phase();
        if (phase === Phase.BEGIN)
            this._reset();

        if (event.get_touchpad_gesture_finger_count() !== FINGERS ||
            !this._settings.get_boolean('four-finger-workspace-swipe'))
            return Clutter.EVENT_PROPAGATE;

        if (phase === Phase.END || phase === Phase.CANCEL) {
            const ours = this._state === 'swiping' || this._state === 'done';
            this._reset();
            return ours ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        if (this._state === 'ignored')
            return Clutter.EVENT_PROPAGATE;
        if (this._state === 'done')
            return Clutter.EVENT_STOP;

        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();
        this._x += dx;
        this._y += dy;

        if (this._state === 'pending') {
            if (Math.hypot(this._x, this._y) < DECIDE_DISTANCE)
                return Clutter.EVENT_PROPAGATE;
            // Vertical swipes, and swipes in the overview, lock screen or
            // popups, stay with GNOME
            if (Math.abs(this._x) <= Math.abs(this._y) ||
                Main.actionMode !== Shell.ActionMode.NORMAL) {
                this._state = 'ignored';
                return Clutter.EVENT_PROPAGATE;
            }
            this._state = 'swiping';
        }

        // Same sense as GNOME's swipe: with natural scrolling the workspaces
        // follow the fingers, so swiping left goes to the workspace on the right
        const travel = this._touchpad.get_boolean('natural-scroll') ? -this._x : this._x;
        if (Math.abs(travel) >= SWITCH_DISTANCE) {
            this._state = 'done';
            this._switch(travel > 0 ? 'right' : 'left');
        }
        return Clutter.EVENT_STOP;
    }

    _switch(direction) {
        const name = `switch-to-workspace-${direction}`;
        try {
            // GNOME's own handler for the shortcut, so it behaves exactly
            // like Super+Alt+Left/Right, popup included
            Main.wm._showWorkspaceSwitcher(global.display, null, null,
                {get_name: () => name});
        } catch (e) {
            logError(e, 'Workspace Lanes: falling back to a plain workspace switch');
            const ws = global.workspace_manager.get_active_workspace().get_neighbor(
                direction === 'left' ? Meta.MotionDirection.LEFT : Meta.MotionDirection.RIGHT);
            Main.wm.actionMoveWorkspace(ws);
        }
    }

    destroy() {
        global.stage.disconnectObject(this);
        this._touchpad = null;
        this._settings = null;
    }
}
