// SPDX-FileCopyrightText: 2012 Florian Müllner <fmuellner@gnome.org>
// SPDX-FileCopyrightText: 2013 Giovanni Campagna <gcampagna@src.gnome.org>
// SPDX-FileCopyrightText: 2014 Sylvain Pasche <sylvain.pasche@gmail.com>
//
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Workspace Lanes: a bottom taskbar, based on GNOME Shell's Window List
// extension, that orders windows by workspace and then by where they sit
// on screen. It can either split the bar into one even-width lane per
// workspace (a "section" in the code) or show one list with the stock
// workspace switcher.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {
    ANIMATION_TIME as SLIDE_ANIMATION_TIME,
} from 'resource:///org/gnome/shell/ui/overview.js';

import {AppButton, WindowButton} from './buttons.js';
import {AppsMenuButton} from './appsMenu.js';
import {WorkspaceColors} from './colors.js';
import {LightShell} from './lightShell.js';
import {SwitcherDivider} from './divider.js';
import {PipButton, isPip} from './pip.js';
import {PipOnTop} from './pipOnTop.js';
import {SettingsWindowFocus} from './settingsWindow.js';
import {
    PaperWMWatcher, fullscreenCovers, inStrip, primaryWorkspace, reorderInStrip, secondaryWorkspaces, watchableActors, windowMonitor,
} from './paperwm.js';
import {clearCustomOrder, setCustomOrder, sortWindows} from './windowOrder.js';
import {SwitcherWatcher} from './switcher.js';
import {WorkspaceBackgrounds} from './backgrounds.js';
import {LanesExpose} from './expose.js';
import {WorkspacePreview} from './preview.js';
import {WorkspaceIndicator} from './workspaceIndicator.js';
import {WorkspaceSwipe} from './swipe.js';

// How often, at most, the bar re-sorts while windows are moving
const SYNC_INTERVAL = 80;

const DND_ACTIVATE_TIMEOUT = 500;

// Logical px: the narrowest the divider can make the switcher, and the
// room it always leaves for the window list
const SWITCHER_MIN_WIDTH = 40;
const ROW_MIN_WIDTH = 160;
const PREVIEW_CLOSE_DELAY = 250;

// Widths (logical px) a button needs before the row collapses further.
// Sections shrink labels down to SECTION_LABEL_MIN, then go icon-only,
// then group. The list layout groups as soon as buttons drop below their
// natural width, the same as Window List.
const SECTION_LABEL_MIN = 110;
const LIST_LABEL_MIN = 250;
// With fixed-width-buttons, a lane's buttons together take at most this much
// of it, however many there are, so some of the lane always stays free
const FIXED_ROW_FRACTION = 5 / 6;
// One or two buttons stop growing before that, at a third of the lane or
// this fraction of the display each, whichever is wider. The two are the
// same when a single workspace is in use
const FIXED_BUTTON_FRACTION = 1 / 3;
const MAX_BUTTON_FRACTION = 5 / 18;
const ICON_BUTTON_WIDTH = 42;

const GroupingMode = {
    NEVER: 0,
    AUTO: 1,
    ALWAYS: 2,
};

function workspaceIndex(window) {
    if (window.on_all_workspaces)
        return Infinity;
    return window.get_workspace()?.index() ?? Infinity;
}

// By workspace, then each workspace's own order
function sortByWorkspace(windows) {
    const byIndex = new Map();
    for (const window of windows) {
        const index = workspaceIndex(window);
        if (!byIndex.has(index))
            byIndex.set(index, []);
        byIndex.get(index).push(window);
    }
    return [...byIndex.keys()].sort((a, b) => a < b ? -1 : 1).flatMap(index =>
        sortWindows(byIndex.get(index), index === Infinity
            ? null : global.workspace_manager.get_workspace_by_index(index)));
}

function sameWindows(a, b) {
    return !!a && !!b && a.length === b.length && a.every(w => b.includes(w));
}

// Move @window to @workspace on monitor @monitorIndex, keeping its size
// and position
function moveWindowTo(window, workspace, monitorIndex) {
    if (window.get_monitor() !== monitorIndex)
        window.move_to_monitor(monitorIndex);
    // still on all workspaces means the user pinned it there
    if (window.on_all_workspaces)
        window.unstick();
    if (window.get_workspace() !== workspace)
        window.change_workspace(workspace);
}

function findAncestor(actor, stop, predicate) {
    for (let a = actor; a && a !== stop; a = a.get_parent()) {
        if (predicate(a))
            return a;
    }
    return null;
}

function setStyleClass(actor, name, enabled) {
    if (enabled)
        actor.add_style_class_name(name);
    else
        actor.remove_style_class_name(name);
}

// The number badge at the start of a section or band
function workspaceLabel(index, settings) {
    const label = new St.Label({
        style_class: 'lanes-section-label',
        text: `${index + 1}`,
        y_align: Clutter.ActorAlign.CENTER,
    });
    settings.bind('show-workspace-numbers', label, 'visible',
        Gio.SettingsBindFlags.GET);
    return label;
}

// Tracks every window and emits a throttled 'changed' whenever anything
// that affects placement or order changes. Bars re-read the whole state
// on each 'changed', which keeps them simple and is cheap for the few
// dozen windows a desktop has.
class TaskbarModel extends Signals.EventEmitter {
    constructor() {
        super();

        this._windows = new Set();
        this._newWindows = new Set();
        this._pips = new Set();
        this._timeoutId = 0;

        const queue = () => this.queueChanged();

        global.display.connectObject(
            'window-created', (d, w) => this._track(w, true),
            'window-entered-monitor', queue,
            'window-left-monitor', queue,
            this);
        global.workspace_manager.connectObject(
            'notify::n-workspaces', queue,
            'workspace-switched', queue,
            'workspaces-reordered', queue,
            this);
        Shell.WindowTracker.get_default().connectObject(
            'tracked-windows-changed', queue, this);

        // moving a window sideways by hand goes back to the order on
        // screen, for a workspace whose buttons were dragged around
        let grabbed = null;
        global.display.connectObject(
            'grab-op-begin', (d, window) => {
                grabbed = window ? {window, x: window.get_frame_rect().x} : null;
            },
            'grab-op-end', (d, window) => {
                if (window && window === grabbed?.window &&
                    window.get_frame_rect().x !== grabbed.x &&
                    clearCustomOrder(window.get_workspace()))
                    queue();
                grabbed = null;
            }, this);

        global.get_window_actors().forEach(a => this._track(a.meta_window, false));
    }

    get windows() {
        return [...this._windows].filter(w => !w.skip_taskbar);
    }

    _track(window, isNew) {
        if (this._windows.has(window))
            return;

        const queue = () => this.queueChanged();
        window.connectObject(
            'position-changed', queue,
            'workspace-changed', queue,
            'notify::skip-taskbar', queue,
            'notify::title', () => this._onTitleChanged(window),
            'notify::on-all-workspaces', queue,
            'unmanaged', () => this._untrack(window),
            this);
        this._windows.add(window);
        if (isNew)
            this._newWindows.add(window);
        this.queueChanged();
    }

    // a title can be what marks a picture-in-picture window
    _onTitleChanged(window) {
        const pip = isPip(window);
        if (pip !== this._pips.has(window))
            this.queueChanged();
        if (pip)
            this._pips.add(window);
        else
            this._pips.delete(window);
    }

    _untrack(window) {
        this._pips.delete(window);
        window.disconnectObject(this);
        this._windows.delete(window);
        this._newWindows.delete(window);
        this.queueChanged();
    }

    queueChanged() {
        if (this._timeoutId)
            return;

        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SYNC_INTERVAL, () => {
            this._timeoutId = 0;
            const newWindows = this._newWindows;
            this._newWindows = new Set();
            this.emit('changed', newWindows);
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;

        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        Shell.WindowTracker.get_default().disconnectObject(this);
        this._windows.forEach(w => w.disconnectObject(this));
        this._windows.clear();
        this._newWindows.clear();
    }
}

// One workspace's run of buttons in the window list layout: a hover and
// drop target like a section, with the workspace's number badge first
class WorkspaceBand extends St.BoxLayout {
    static {
        GObject.registerClass(this);
    }

    constructor(index, settings) {
        super({
            style_class: 'window-list lanes-ws-group',
            y_expand: true,
            reactive: true,
            track_hover: true,
        });

        this.index = index;
        this.label = null;
        // windows on every workspace get a band of their own, no number
        if (index === Infinity)
            return;

        this.add_style_class_name(`lanes-ws-${index}`);
        this.label = workspaceLabel(index, settings);
        this.add_child(this.label);

        global.workspace_manager.connectObject('active-workspace-changed',
            () => this._syncActive(), this);
        this._syncActive();
    }

    get workspace() {
        return this.index === Infinity
            ? null
            : global.workspace_manager.get_workspace_by_index(this.index);
    }

    get buttons() {
        return this.get_children().filter(c => c !== this.label && !c.animatingOut);
    }

    get empty() {
        return this.get_children().every(c => c === this.label);
    }

    _syncActive() {
        setStyleClass(this, 'active', !!this.workspace?.active);
    }
}

// A row of buttons for an ordered list of windows. It picks how compact
// to be from its own width: full labels, shrunk labels, icons only, and
// finally one button per app.
class ButtonRow extends St.Widget {
    static [GObject.signals] = {
        'button-hover': {param_types: [GObject.TYPE_JSOBJECT]},
        'button-drag-begin': {},
        'button-drag-end': {},
        'band-created': {param_types: [GObject.TYPE_OBJECT]},
    };

    static {
        GObject.registerClass(this);
    }

    constructor(settings, switcher, {iconStage, labelMin, tooltips, fill = false,
        groupWorkspaces = false}) {
        super({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            clip_to_allocation: true,
        });

        this._settings = settings;
        this._switcher = switcher;
        this._iconStage = iconStage;
        this._labelMin = labelMin;
        this._tooltips = tooltips;
        this._fill = fill;
        // buttons of each workspace sit together in their own box, which
        // colour coding turns into one band per workspace
        this._groupWorkspaces = groupWorkspaces;
        this._wsGroups = new Map();

        // with fill, buttons share the whole width equally
        this._box = new St.BoxLayout({
            style_class: 'window-list',
            x_align: fill ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.START,
            x_expand: true,
            y_expand: true,
        });
        this._box.layout_manager.homogeneous = fill;
        this.add_child(this._box);

        this._windows = [];
        this._buttons = new Map();
        this._stage = null;
        this._laterId = 0;
        this._lastWidth = -1;

        this.connect('notify::allocation', () => {
            const {width} = this;
            if (width === this._lastWidth)
                return;
            this._lastWidth = width;
            this._queueSync();
        });
        this.connect('destroy', () => {
            if (this._laterId)
                global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        });
    }

    // Never ask for more room than we're given; buttons collapse instead
    vfunc_get_preferred_width(forHeight) {
        const [, natWidth] = super.vfunc_get_preferred_width(forHeight);
        return [0, natWidth];
    }

    get buttons() {
        return this._box.get_children()
            .flatMap(c => c instanceof WorkspaceBand ? c.buttons : [c])
            .filter(c => !c.animatingOut);
    }

    get bands() {
        return [...this._wsGroups.values()];
    }

    _wsGroup(index) {
        let group = this._wsGroups.get(index);
        if (!group) {
            group = new WorkspaceBand(index, this._settings);
            this._wsGroups.set(index, group);
            this.emit('band-created', group);
        }
        return group;
    }

    // Put @child in @parent, right after @prev (first if null)
    _place(parent, child, prev) {
        const current = child.get_parent();
        if (current !== parent) {
            current?.remove_child(child);
            parent.add_child(child);
        }
        if (prev === null) {
            if (parent.get_first_child() !== child)
                parent.set_child_below_sibling(child, null);
        } else if (prev.get_next_sibling() !== child) {
            parent.set_child_above_sibling(child, prev);
        }
    }

    setWindows(windows, newWindows = null) {
        this._windows = windows;
        this._sync(newWindows);
    }

    resync() {
        this._sync(null);
    }

    _queueSync() {
        if (this._laterId)
            return;

        // allocation is in progress; change children afterwards
        const laters = global.compositor.get_laters();
        this._laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._sync(null);
            return GLib.SOURCE_REMOVE;
        });
    }

    _groups() {
        const tracker = Shell.WindowTracker.get_default();
        const groups = [];
        const byApp = new Map();
        for (const window of this._windows) {
            const app = tracker.get_window_app(window);
            // with workspace bands, an app's windows on different
            // workspaces stay apart so each band shows its own
            const ws = this._groupWorkspaces ? workspaceIndex(window) : 0;
            const groupKey = app ? `${app.get_id()}@${ws}` : null;
            let group = groupKey ? byApp.get(groupKey) : null;
            if (!group) {
                group = {app, ws, windows: []};
                groups.push(group);
                if (groupKey)
                    byApp.set(groupKey, group);
            }
            group.windows.push(window);
        }
        return groups;
    }

    // In a filling row, cap the buttons' width so they don't stretch
    // across all of it: the box of buttons is allocated only as wide as
    // _cappedWidth() says, see vfunc_allocate
    _applyButtonCap() {
        const capped = this._fill && this._settings.get_boolean('fixed-width-buttons');
        if (capped === !!this._capped)
            return;
        this._capped = capped;
        this.queue_relayout();
    }

    // How much of a row @width wide its @n buttons take
    _cappedWidth(n, width) {
        let bar = this.get_parent();
        while (bar && !(bar instanceof Bar))
            bar = bar.get_parent();
        const maxButton = (bar?._monitor.width ?? 0) * MAX_BUTTON_FRACTION;
        return Math.round(Math.min(width * FIXED_ROW_FRACTION,
            n * Math.max(width * FIXED_BUTTON_FRACTION, maxButton)));
    }

    vfunc_allocate(box) {
        super.vfunc_allocate(box);
        if (!this._capped)
            return;
        const n = this._box.get_children().filter(c => c.visible).length;
        if (n === 0)
            return;
        const width = box.get_width();
        const [boxMin] = this._box.get_preferred_width(box.get_height());
        const wanted = Math.max(this._cappedWidth(n, width), Math.ceil(boxMin));
        if (wanted >= width)
            return;
        const childBox = this._box.get_allocation_box();
        if (this.get_text_direction() === Clutter.TextDirection.RTL)
            childBox.x1 = childBox.x2 - wanted;
        else
            childBox.x2 = childBox.x1 + wanted;
        this._box.allocate(childBox);
    }

    _computeStage(groups) {
        const nWindows = this._windows.length;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const width = this.width;
        const fits = (count, minWidth) => count * minWidth * scale <= width;
        const mode = this._settings.get_enum('grouping-mode');

        if (mode !== GroupingMode.ALWAYS) {
            if (fits(nWindows, this._labelMin))
                return {grouped: false, iconOnly: false};
            if (this._iconStage && fits(nWindows, ICON_BUTTON_WIDTH))
                return {grouped: false, iconOnly: true};
            if (mode === GroupingMode.NEVER)
                return {grouped: false, iconOnly: this._iconStage};
        }

        return {
            grouped: true,
            iconOnly: this._iconStage && !fits(groups.length, this._labelMin),
        };
    }

    _sync(newWindows) {
        const groups = this._groups();
        const stage = this._computeStage(groups);
        const stageChanged = this._stage !== null &&
            (stage.grouped !== this._stage.grouped ||
             stage.iconOnly !== this._stage.iconOnly);
        this._stage = stage;

        // single windows keep the same key in both stages so their
        // buttons survive a switch between grouped and ungrouped
        const items = [];
        for (const {app, ws, windows} of groups) {
            if (stage.grouped && app && windows.length > 1) {
                items.push({key: `app:${app.get_id()}@${ws}`, app, windows});
            } else {
                for (const window of windows)
                    items.push({key: `window:${window.get_id()}`, window});
            }
        }
        if (!stage.grouped) {
            const position = new Map(this._windows.map((w, i) => [w, i]));
            items.sort((a, b) => position.get(a.window) - position.get(b.window));
        }

        const keep = new Set(items.map(i => i.key));
        for (const [key, button] of this._buttons) {
            if (keep.has(key))
                continue;
            this._buttons.delete(key);
            if (stageChanged)
                button.destroy();
            else
                button.animateOutAndDestroy();
        }

        const minimizeOnClick = this._settings.get_boolean('minimize-on-click');
        const prevIn = new Map();
        const usedGroups = new Set();
        for (const item of items) {
            let button = this._buttons.get(item.key);
            if (!button) {
                button = item.app
                    ? new AppButton(item.app, this._switcher)
                    : new WindowButton(item.window, this._switcher);
                if (this._fill)
                    button.x_align = Clutter.ActorAlign.FILL;
                button.connect('hover-changed', (b, hover) =>
                    this.emit('button-hover', hover ? b.getWindowList() : null));
                button.connect('drag-begin', () => this.emit('button-drag-begin'));
                button.connect('drag-end', () => this.emit('button-drag-end'));
                this._buttons.set(item.key, button);
            }

            let parent = this._box;
            if (this._groupWorkspaces) {
                const index = workspaceIndex(item.window ?? item.windows[0]);
                parent = this._wsGroup(index);
                if (!usedGroups.has(parent)) {
                    this._place(this._box, parent, prevIn.get(this._box) ?? null);
                    prevIn.set(this._box, parent);
                    usedGroups.add(parent);
                }
            }

            const isNew = !button.get_parent();
            // in a band, buttons follow the number badge
            this._place(parent, button, prevIn.get(parent) ?? parent.label ?? null);
            prevIn.set(parent, button);
            if (isNew) {
                const animate = !stageChanged &&
                    !!item.window && !!newWindows?.has(item.window);
                button.show(animate);
            }

            if (item.app)
                button.setWindows(item.windows);
            button.tooltipsEnabled = this._tooltips;
            button.minimizeOnClick = minimizeOnClick;
            button.setIconOnly(stage.iconOnly);
        }
        this._applyButtonCap();

        // drop bands left empty (ones still holding a closing button
        // go next time)
        for (const [index, group] of this._wsGroups) {
            if (!usedGroups.has(group) && group.empty) {
                group.destroy();
                this._wsGroups.delete(index);
            }
        }
    }
}

// The empty lane's width while one workspace is busy, as a fraction of a
// busy lane's, by single-lane-width ('half' = even lanes)
const SPARE_RATIO = {
    'half': 1,
    'two-thirds': 1 / 2, // busy ⅔ of the bar, empty ⅓
    'five-sixths': 1 / 5, // busy ⅚, empty ⅙
};
// Each extra busy workspace closes this much of the remaining gap between
// the empty lane and a busy one, so it grows slowly towards the same width
// without ever reaching it
const SPARE_GROWTH = 0.2;
// An empty lane never gets narrower than this (logical pixels), so it
// stays easy to click and drop onto
const MIN_EMPTY_LANE = 96;
// How long the pointer rests on a lane's empty space before the hint shows
// what clicking does (ms)
const CLICK_HINT_DELAY = 600;

// Open the desktop's own list of applications. Kept in one place so other
// launchers can be slotted in later.
function showApplications() {
    if (Main.overview.visible && Main.overview.dash?.showAppsButton?.checked)
        Main.overview.hide();
    else
        Main.overview.showApps();
}

// How long lanes take to slide to new widths (ms)
const LANE_RESIZE_TIME = 250;

// Lays children out side by side. Lanes in use are all the same width;
// empty lanes are a fraction of that, set with setWeights(). Changes slide
// into place rather than jump.
class EqualColumnsLayout extends Clutter.LayoutManager {
    static {
        GObject.registerClass(this);
    }

    _counts = null;
    _ratio = 1;
    _keys = [];
    // what each key's column shows now, and where a slide started
    _current = new Map();
    _from = null;
    _progress = 1;
    _timeline = null;

    // @counts: per visible child, in order, > 0 when the lane is in use;
    // @keys: something identifying each lane across rebuilds (its
    // workspace), so a slide can follow lanes that come and go; @ratio: an
    // empty lane's width as a fraction of a busy one's, while one is busy;
    // @actor: the container, which drives the slide
    setWeights(counts, ratio, keys, actor) {
        if (ratio === this._ratio &&
            counts.length === this._counts?.length &&
            counts.every((c, i) => c === this._counts[i]) &&
            keys.every((k, i) => k === this._keys[i]))
            return;

        // start from what's on screen; new lanes grow from nothing
        const from = keys.map(k => this._current.get(k) ?? 0);
        const total = from.reduce((a, b) => a + b, 0);
        this._counts = counts;
        this._ratio = ratio;
        this._keys = keys;

        const {enableAnimations, slowDownFactor} = St.Settings.get();
        const duration = LANE_RESIZE_TIME * slowDownFactor;
        if (total <= 0 || !enableAnimations || !actor.mapped || duration <= 0) {
            this._timeline?.stop();
            this._from = null;
            this._progress = 1;
            this.layout_changed();
            return;
        }

        this._from = from.map(f => f / total);
        this._progress = 0;
        this._timeline?.stop();
        this._timeline = new Clutter.Timeline({actor, duration});
        this._timeline.set_progress_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
        this._timeline.connect('new-frame', t => {
            this._progress = t.get_progress();
            this.layout_changed();
        });
        this._timeline.connect('completed', () => {
            this._progress = 1;
            this._from = null;
            this._timeline = null;
            this.layout_changed();
        });
        this._timeline.start();
    }

    // Each column's resting width as a fraction of @width
    _target(n, width) {
        const counts = this._counts;
        const even = Array(n).fill(1 / n);
        if (this._ratio >= 1 || counts?.length !== n)
            return even;

        const busy = counts.filter(c => c > 0).length;
        const empty = n - busy;
        if (busy === 0 || empty === 0)
            return even;

        // 1/5, 0.36, 0.49, 0.59 … of a busy lane, with ⅙ to start
        const ratio = 1 - (1 - this._ratio) * (1 - SPARE_GROWTH) ** (busy - 1);
        let busyShare = 1 / (busy + empty * ratio);
        let emptyShare = busyShare * ratio;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const minShare = Math.min(MIN_EMPTY_LANE * scale / width, 1 / n);
        if (emptyShare < minShare) {
            emptyShare = minShare;
            busyShare = (1 - empty * emptyShare) / busy;
        }
        return counts.map(c => c > 0 ? busyShare : emptyShare);
    }

    // Where the columns are this frame, part way through any slide
    _fractions(n, width) {
        const target = this._target(n, width);
        const from = this._from?.length === n ? this._from : null;
        const p = this._progress;
        const fractions = from ? target.map((t, i) => from[i] + (t - from[i]) * p) : target;
        if (this._keys.length === n) {
            this._current = new Map();
            this._keys.forEach((k, i) => this._current.set(k, fractions[i]));
        }
        return fractions;
    }

    vfunc_get_preferred_width(_container, _forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(container, _forWidth) {
        let min = 0, nat = 0;
        for (const child of container) {
            const [childMin, childNat] = child.get_preferred_height(-1);
            min = Math.max(min, childMin);
            nat = Math.max(nat, childNat);
        }
        return [min, nat];
    }

    vfunc_allocate(container, box) {
        const children = container.get_children().filter(c => c.visible);
        const n = children.length;
        if (n === 0)
            return;

        const rtl = container.get_text_direction() === Clutter.TextDirection.RTL;
        const width = box.get_width();
        const fractions = this._fractions(n, width);
        if (rtl)
            fractions.reverse();
        // where each column starts, as a fraction of the width
        const edges = [0];
        fractions.forEach(f => edges.push(edges.at(-1) + f));
        edges[n] = 1;
        children.forEach((child, i) => {
            const column = rtl ? n - 1 - i : i;
            const x1 = Math.round(edges[column] * width);
            const x2 = Math.round(edges[column + 1] * width);
            const childBox = new Clutter.ActorBox();
            childBox.set_origin(box.x1 + x1, box.y1);
            childBox.set_size(x2 - x1, box.get_height());
            child.allocate(childBox);
        });
    }
}

// One workspace's slice of the bar
class Section extends St.Widget {
    // clicked while already the current workspace
    static [GObject.signals] = {
        'clicked-active': {},
    };

    static {
        GObject.registerClass(this);
    }

    // @number is the workspace's place on the primary display, which skips
    // the workspaces secondary displays keep under PaperWM
    constructor(index, settings, switcher, number = index) {
        super({
            style_class: 'lanes-section',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            track_hover: true,
            x_expand: true,
            y_expand: true,
        });

        this.index = index;
        this.workspace = global.workspace_manager.get_workspace_by_index(index);
        this._settings = settings;
        this._hint = null;
        this._hintId = 0;
        this.connect('destroy', () => this._hideHint());

        const box = new St.BoxLayout({x_expand: true, y_expand: true});
        this.add_child(box);

        this.add_style_class_name(`lanes-ws-${index}`);
        box.add_child(workspaceLabel(number, settings));

        this.row = new ButtonRow(settings, switcher, {
            iconStage: true,
            labelMin: SECTION_LABEL_MIN,
            tooltips: false,
            fill: true,
        });
        box.add_child(this.row);

        this.workspace.connectObject('notify::active',
            () => this._syncActive(), this);
        this._syncActive();

        this._pressed = false;
    }

    get buttons() {
        return this.row.buttons;
    }

    // With PaperWM the active workspace follows the pointer onto other
    // displays; the primary's taskbar marks the one the primary shows
    get shown() {
        return (primaryWorkspace() ?? global.workspace_manager.get_active_workspace()) ===
            this.workspace;
    }

    _syncActive() {
        setStyleClass(this, 'active', this.shown);
    }

    _onEmptySpace(event) {
        const target = global.stage.get_event_actor(event);
        return !findAncestor(target, this, a => a instanceof St.Button);
    }

    // A label above the pointer saying what a click on the active lane's
    // empty space does, once the pointer rests there
    vfunc_motion_event(event) {
        if (this.shown && this._onEmptySpace(event)) {
            if (!this._hint && !this._hintId) {
                this._hintId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLICK_HINT_DELAY, () => {
                    this._hintId = 0;
                    this._showHint();
                    return GLib.SOURCE_REMOVE;
                });
            }
        } else {
            this._hideHint();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_leave_event(event) {
        this._hideHint();
        return super.vfunc_leave_event(event);
    }

    _showHint() {
        if (!this.hover || !this.shown || Main.overview.visible)
            return;
        const text = this._settings.get_string('active-lane-click') === 'apps'
            ? _('Show apps') : _('Show windows');
        this._hint = new St.Label({style_class: 'dash-label lanes-click-hint', text, opacity: 0});
        Main.layoutManager.addTopChrome(this._hint);

        const [px] = global.get_pointer();
        const [, sy] = this.get_transformed_position();
        const [, , natWidth, natHeight] = this._hint.get_preferred_size();
        const monitor = Main.layoutManager.findMonitorForActor(this);
        let x = Math.round(px - natWidth / 2);
        if (monitor)
            x = Math.max(monitor.x, Math.min(x, monitor.x + monitor.width - natWidth));
        this._hint.set_position(x, Math.round(sy - natHeight - 6));
        this._hint.ease({opacity: 255, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    _hideHint() {
        if (this._hintId)
            GLib.source_remove(this._hintId);
        this._hintId = 0;
        this._hint?.destroy();
        this._hint = null;
    }

    vfunc_button_press_event(event) {
        this._hideHint();
        this._pressed = event.get_button() === Clutter.BUTTON_PRIMARY &&
            this._onEmptySpace(event);
        return this._pressed ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
    }

    vfunc_button_release_event(event) {
        if (!this._pressed)
            return Clutter.EVENT_PROPAGATE;

        this._pressed = false;
        if (event.get_button() === Clutter.BUTTON_PRIMARY && this._onEmptySpace(event)) {
            if (this.workspace.active && this.shown)
                this.emit('clicked-active');
            else
                this.workspace.activate(event.get_time());
        }
        return Clutter.EVENT_STOP;
    }
}

class BottomWorkspaceIndicator extends WorkspaceIndicator {
    static {
        GObject.registerClass(this);
    }

    setMenu(menu) {
        super.setMenu(menu);

        if (!menu)
            return;

        this.menu.actor.updateArrowSide(St.Side.BOTTOM);
        this.menu.actor.remove_style_class_name('panel-menu');
    }
}

class Bar extends St.Widget {
    static {
        GObject.registerClass(this);
    }

    // @shared holds what all bars use: the window model, this extension's
    // settings and mutter's, and the window switching watcher
    constructor({model, settings, mutterSettings, switcher, backgrounds}, perMonitor, monitor, extension) {
        super({
            name: 'panel',
            style_class: 'bottom-panel solid',
            reactive: true,
            track_hover: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this.connect('destroy', this._onDestroy.bind(this));

        this._model = model;
        this._perMonitor = perMonitor;
        this._monitor = monitor;
        this._extension = extension;
        this._settings = settings;
        this._mutterSettings = mutterSettings;
        this._switcher = switcher;
        this._backgrounds = backgrounds;

        this._box = new St.BoxLayout({x_expand: true, y_expand: true});
        this.add_child(this._box);

        this._menuManager = new PopupMenu.PopupMenuManager(this);

        this._row = null;
        this._sections = null;
        this._workspaceIndicator = null;
        this._divider = null;
        this._preview = null;
        this._previewSection = null;
        this._expose = null;
        this._suppressedSection = null;
        this._suppressedWindows = null;
        this._hoveredWindows = null;
        this._openTimeoutId = 0;
        this._closeTimeoutId = 0;

        const inOverview = Main.overview.visible ||
            (Main.layoutManager._startingUp && Main.sessionMode.hasOverview);

        // Hiding for fullscreen windows is done here (_updateFullscreen)
        // rather than by GNOME's trackFullscreen, which is fooled by
        // fullscreen windows PaperWM has hidden to show other windows
        Main.layoutManager.addChrome(this, {affectsStruts: true});
        this._tracksFullscreen = !inOverview;
        this._watchedActors = new Set();

        Main.uiGroup.set_child_above_sibling(this, Main.layoutManager.panelBox);
        Main.ctrlAltTabManager.addGroup(this, _('Workspace Lanes'), 'start-here-symbolic');

        this.visible = !inOverview;
        this._updateFullscreen();

        this.width = this._monitor.width;
        this.connect('notify::height', this._updatePosition.bind(this));
        this._updatePosition();

        // Hack: OSK gesture is tied to visibility, piggy-back on that
        Main.keyboard._bottomDragGesture.connectObject('notify::enabled',
            action => {
                const visible = !action.enabled;
                if (visible) {
                    Main.uiGroup.set_child_above_sibling(
                        this, Main.layoutManager.keyboardBox);
                } else {
                    Main.uiGroup.set_child_above_sibling(
                        this, Main.layoutManager.panelBox);
                }
                this._updateKeyboardAnchor();
            }, this);

        Main.overview.connectObject(
            'showing', () => {
                this._hidePreview();
                this._tracksFullscreen = false;
                this._slideOut();
                this._updateKeyboardAnchor();
            },
            'hiding', () => {
                this._slideIn();
            },
            'hidden', () => {
                this._tracksFullscreen = true;
                this._updateFullscreen();
                this._updateKeyboardAnchor();
            }, this);

        global.display.connectObject('in-fullscreen-changed', () => {
            this._updateFullscreen();
            this._updateKeyboardAnchor();
        }, this);
        Main.sessionMode.connectObject('updated',
            () => this._updateFullscreen(), this);

        Main.xdndHandler.connectObject(
            'drag-begin', () => this._monitorXdndDrag(),
            'drag-end', () => this._stopMonitoringXdndDrag(),
            this);
        this._xdndDragMonitor = {
            dragMotion: this._onXdndDragMotion.bind(this),
        };
        this._dndTimeoutId = 0;
        this._dndTarget = null;

        this._dropIndicator = null;
        // where a button dragged along its own workspace would go
        this._dropLine = new St.Widget({style_class: 'lanes-drop-line', visible: false});
        Main.uiGroup.add_child(this._dropLine);
        Shell.util_set_hidden_from_pick(this._dropLine, true);
        this.connect('destroy', () => this._dropLine.destroy());
        this._windowDragActive = false;
        this._dragHoverSection = null;
        this._dragHoverTimeoutId = 0;
        this._itemDragMonitor = {
            dragMotion: dragEvent => {
                if (!this.contains(dragEvent.targetActor))
                    this._setDropIndicator(null);
                const targets = this._targets();
                if (!findAncestor(dragEvent.targetActor, this, a => targets.includes(a)))
                    this._setDragHoverSection(null);
                return DND.DragMotionResult.CONTINUE;
            },
            dragDrop: () => {
                this._setDropIndicator(null);
                return DND.DragDropResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._itemDragMonitor);

        this.connect('scroll-event', this._onScrollEvent.bind(this));
        this.connect('captured-event', this._onCapturedEvent.bind(this));

        this._mutterSettings.connectObject(
            'changed::workspaces-only-on-primary', () => this._rebuild(),
            'changed::dynamic-workspaces', () => this._updateWorkspaceIndicatorVisibility(),
            this);

        this._settings.connectObject(
            'changed::layout', () => this._rebuild(),
            'changed::show-apps-menu', () => this._rebuild(),
            'changed::pip-position', () => this._rebuild(),
            'changed::grouping-mode', () => this._resyncRows(),
            'changed::minimize-on-click', () => this._resyncRows(),
            'changed::fixed-width-buttons', () => this._resyncRows(),
            'changed::display-all-workspaces', () => this.sync(null),
            'changed::color-workspaces', () => this._syncColors(),
            'changed::switcher-width', () => this._applySwitcherWidth(),
            'changed::embed-previews', () => this._updateDividerVisibility(),
            'changed::single-lane-width', () => this._updateLaneWidths(),
            this);
        this._syncColors();

        switcher.connectObject('changed',
            () => this._syncThumbnailHighlight(), this);

        global.workspace_manager.connectObject('active-workspace-changed',
            () => this._updateLaneWidths(), this);

        model.connectObject('changed',
            (m, newWindows) => {
                this.sync(newWindows);
                // PaperWM moving a fullscreen window in or out of view
                this._updateFullscreen();
            }, this);

        this._rebuild();
    }

    get_transformed_position() {
        // HACK: Remove translation we use for animations
        //       to keep struts stable
        const [x, y] = super.get_transformed_position();
        return [x, y - this.translation_y];
    }

    _syncColors() {
        const enabled = this._settings.get_boolean('color-workspaces');
        setStyleClass(this, 'lanes-colors', enabled);
        this._preview?.setColorsEnabled(enabled);
        this._expose?.setColorsEnabled(enabled);
    }

    // Whether this monitor has workspaces of its own (only the primary
    // does when workspaces are on the primary display only)
    // (only the primary does when workspaces are on the primary display
    // only, or with PaperWM showing a secondary display a workspace of its
    // own: see paperwm.js)
    get _hasWorkspaces() {
        return this._monitor === Main.layoutManager.primaryMonitor ||
            (!this._mutterSettings.get_boolean('workspaces-only-on-primary') &&
             !this._keepsOwnWorkspace);
    }

    // A secondary display that PaperWM gives a workspace of its own
    get _keepsOwnWorkspace() {
        return this._monitor !== Main.layoutManager.primaryMonitor &&
            secondaryWorkspaces().size > 0;
    }

    // The workspaces this bar shows a section for: on the primary, all but
    // the ones secondary displays keep
    _sectionWorkspaces() {
        const manager = global.workspace_manager;
        const elsewhere = this._monitor === Main.layoutManager.primaryMonitor
            ? secondaryWorkspaces() : new Set();
        const workspaces = [];
        for (let i = 0; i < manager.n_workspaces; i++) {
            const workspace = manager.get_workspace_by_index(i);
            if (!elsewhere.has(workspace))
                workspaces.push(workspace);
        }
        return workspaces;
    }

    get _useSections() {
        return this._hasWorkspaces && this._settings.get_string('layout') === 'sections';
    }

    // Build the bar contents for the current layout
    _rebuild() {
        this._builtHasWorkspaces = this._hasWorkspaces;
        this._hidePreview();
        this._box.destroy_all_children();
        this._appsButton = null;
        this._row = null;
        this._sections = null;
        this._workspaceIndicator = null;
        this._divider = null;

        // the applications menu, like a Start menu, in the corner
        if (this._settings.get_boolean('show-apps-menu')) {
            this._appsButton = new AppsMenuButton(this._menuManager);
            // panel buttons live in a container of their own
            this._box.add_child(this._appsButton.container);
        }

        // picture-in-picture windows' small buttons
        this._pipButtons = new Map();
        this._pipPosition = this._settings.get_string('pip-position');
        // x_expand is set explicitly, or the buttons' own would make this
        // box take a share of the bar's spare width
        this._pipBox = new St.BoxLayout({
            style_class: 'window-list lanes-pips',
            x_expand: false,
            y_expand: true,
        });
        if (this._pipPosition !== 'right')
            this._box.add_child(this._pipBox);

        if (this._useSections) {
            this._sectionsBox = new St.Widget({
                style_class: 'lanes-sections',
                layout_manager: new EqualColumnsLayout(),
                x_expand: true,
                y_expand: true,
            });
            this._box.add_child(this._sectionsBox);
            if (this._pipPosition === 'right')
                this._box.add_child(this._pipBox);
            this._rebuildSections();
        } else {
            this._row = new ButtonRow(this._settings, this._switcher, {
                iconStage: false,
                labelMin: LIST_LABEL_MIN,
                tooltips: false,
                // one workspace only, so no numbered groups
                groupWorkspaces: !this._keepsOwnWorkspace,
            });
            this._box.add_child(this._row);
            this._watchRowDrags(this._row);
            // past the last button, or with no bands to drop on
            this._row._delegate = {
                handleDragOver: source => this._reorderDragOver(this._rowTarget(source), source),
                acceptDrop: source => this._reorderAcceptDrop(this._rowTarget(source), source),
            };
            this._row.connect('band-created', (row, band) => {
                band.connect('notify::hover', () => this._onSectionHover(band));
                // a band goes when its workspace's last window does
                band.connect('destroy', () => {
                    if (this._previewSection === band)
                        this._hidePreview();
                    if (this._suppressedSection === band)
                        this._suppressedSection = null;
                    if (this._dragHoverSection === band)
                        this._setDragHoverSection(null);
                });
                this._setupSectionDrops(band);
            });
            this._row.connect('button-hover', (row, windows) =>
                this._onButtonHover(row.bands.find(b => b.hover) ?? null, windows));

            if (this._pipPosition === 'right')
                this._box.add_child(this._pipBox);

            this._divider = new SwitcherDivider(
                () => this._workspaceIndicator.switcherWidth);
            this._box.add_child(this._divider);
            this._divider.connect('drag-width', (d, width) =>
                this._workspaceIndicator.setSwitcherWidth(this._clampSwitcherWidth(width)));
            this._divider.connect('drag-done', () => this._settings.set_int('switcher-width',
                Math.round(this._clampSwitcherWidth(this._workspaceIndicator.switcherWidth))));
            this._divider.connect('reset', () => this._settings.set_int('switcher-width', 0));

            // set x_expand explicitly: otherwise the switcher's own
            // expanding child makes this box take half of any spare width,
            // leaving a gap between the divider and the switcher
            const indicatorsBox = new St.BoxLayout({
                x_align: Clutter.ActorAlign.END,
                x_expand: false,
            });
            this._box.add_child(indicatorsBox);

            this._workspaceIndicator = new BottomWorkspaceIndicator({
                baseStyleClass: 'window-list-workspace-indicator',
                extension: this._extension,
                settings: this._settings,
            });
            indicatorsBox.add_child(this._workspaceIndicator.container);
            this._workspaceIndicator.connectObject('menu-set',
                () => this._onWorkspaceMenuSet(), this);
            this._onWorkspaceMenuSet();
            this._workspaceIndicator.connectObject('notify::visible',
                () => this._updateDividerVisibility(), this);
            this._updateWorkspaceIndicatorVisibility();
            this._applySwitcherWidth();
        }

        this.sync(null);
    }

    // The divider is only useful when the switcher shows previews
    _updateDividerVisibility() {
        if (!this._divider)
            return;
        this._divider.visible = this._workspaceIndicator.visible &&
            this._settings.get_boolean('embed-previews');
    }

    _clampSwitcherWidth(width) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const max = Math.max(SWITCHER_MIN_WIDTH,
            this._monitor.width / scale - ROW_MIN_WIDTH);
        return Math.min(Math.max(width, SWITCHER_MIN_WIDTH), max);
    }

    _applySwitcherWidth() {
        if (!this._workspaceIndicator || this._divider?.dragging)
            return;
        const width = this._settings.get_int('switcher-width');
        this._workspaceIndicator.setSwitcherWidth(
            width > 0 ? this._clampSwitcherWidth(width) : 0);
        this._updateDividerVisibility();
    }

    _rebuildSections() {
        this._hidePreview();
        this._sectionsBox.destroy_all_children();
        this._sections = [];

        this._sectionWorkspaces().forEach((workspace, number) => {
            const section = new Section(workspace.index(), this._settings,
                this._switcher, number);
            section.connect('notify::hover', () => this._onSectionHover(section));
            section.connect('clicked-active', () => this._onActiveClicked(section.workspace));
            section.row.connect('button-hover',
                (row, windows) => this._onButtonHover(section, windows));
            this._watchRowDrags(section.row);
            this._setupSectionDrops(section);
            this._sectionsBox.add_child(section);
            this._sections.push(section);
        });
    }

    // Size the lanes by what they hold: see EqualColumnsLayout
    _updateLaneWidths(buckets = this._lastBuckets) {
        this._lastBuckets = buckets;
        if (!this._sections || !this._sectionsBox || !buckets)
            return;
        // the workspace on screen counts as in use, so clicking the spare
        // lane widens it straight away
        const counts = this._sections.map(s =>
            (buckets.get(s.workspace)?.length ?? 0) + (s.shown ? 1 : 0));
        const ratio = SPARE_RATIO[this._settings.get_string('single-lane-width')] ?? 1;
        this._sectionsBox.layout_manager.setWeights(counts, ratio,
            this._sections.map(s => s.workspace), this._sectionsBox);
    }

    _sectionsStale() {
        const workspaces = this._sectionWorkspaces();
        return this._sections.length !== workspaces.length ||
            this._sections.some((s, i) =>
                s.workspace !== workspaces[i] || s.index !== workspaces[i].index());
    }

    _onMonitor(window) {
        return !this._perMonitor || windowMonitor(window) === this._monitor.index;
    }

    // Re-read every window and hand each row its sorted share
    sync(newWindows) {
        // PaperWM started or stopped, or a display was given a workspace
        // of its own
        if (this._builtHasWorkspaces !== this._hasWorkspaces) {
            this._rebuild();
            return;
        }

        const all = this._model.windows.filter(w => this._onMonitor(w));
        const pips = this._pipPosition === 'normal' ? [] : all.filter(isPip);
        const windows = all.filter(w => !pips.includes(w));
        this._syncPips(pips, newWindows);
        const {workspaceManager} = global;

        if (this._sections) {
            if (this._sectionsStale())
                this._rebuildSections();

            const buckets = new Map(this._sections.map(s => [s.workspace, []]));
            const current = this._sections.find(s => s.shown)?.workspace;
            for (const window of windows) {
                // windows on every workspace live in the current section
                const workspace = window.on_all_workspaces ? current : window.get_workspace();
                buckets.get(workspace)?.push(window);
            }
            this._sections.forEach(section => {
                section._syncActive();
                section.row.setWindows(sortWindows(buckets.get(section.workspace), section.workspace),
                    newWindows);
            });
            this._updateLaneWidths(buckets);
        } else if (this._row) {
            const workspace = workspaceManager.get_active_workspace();
            const showAll = this._settings.get_boolean('display-all-workspaces') ||
                this._keepsOwnWorkspace;
            const shown = windows.filter(w => showAll || w.located_on_workspace(workspace));
            this._row.setWindows(sortByWorkspace(shown), newWindows);
            this._updateWorkspaceIndicatorVisibility();
        }

        this._workspaceIndicator?._thumbnails?.refreshShown?.();
        this._preview?.refresh();
        this._expose?.refresh();
    }

    _syncPips(windows, newWindows) {
        for (const [window, button] of this._pipButtons) {
            if (windows.includes(window))
                continue;
            this._pipButtons.delete(window);
            button.destroy();
        }
        for (const window of windows) {
            if (this._pipButtons.has(window))
                continue;
            const button = new PipButton(window, this._switcher,
                this._settings, this._extension.dir);
            button.connect('preview-opened', () => this._hidePreview());
            this._pipButtons.set(window, button);
            this._pipBox.add_child(button);
            button.show(!!newWindows?.has(window));
        }
        this._pipBox.visible = windows.length > 0;
    }

    _resyncRows() {
        this._row?.resync();
        this._sections?.forEach(s => s.row.resync());
    }

    _onWorkspaceMenuSet() {
        if (this._workspaceIndicator.menu)
            this._menuManager.addMenu(this._workspaceIndicator.menu);
    }

    _updateWorkspaceIndicatorVisibility() {
        if (!this._workspaceIndicator)
            return;

        const severalWorkspaces = this._mutterSettings.get_boolean('dynamic-workspaces') ||
            global.workspace_manager.n_workspaces > 1;
        this._workspaceIndicator.visible = severalWorkspaces && this._hasWorkspaces;
    }

    // Hover previews. A "target" is anything that previews a workspace on
    // hover and takes dropped windows: a section, a workspace's band in
    // the window list, or a switcher thumbnail. Each has .workspace,
    // .hover and .buttons

    _targets() {
        const thumbnails = this._workspaceIndicator?._thumbnails?._thumbnailsBox
            ?.get_children() ?? [];
        return [...this._sections ?? [], ...this._row?.bands ?? [], ...thumbnails];
    }

    _hoveredTarget() {
        return this._targets().find(t => t.hover) ?? null;
    }

    // Called by switcher thumbnails, which live in workspaceIndicator.js
    _lanesOnTargetHover(target) {
        this._onSectionHover(target);
    }

    // Called by a switcher thumbnail clicked while its workspace is
    // already the current one
    _lanesOnActiveTargetClicked(target) {
        this._onActiveClicked(target.workspace);
    }

    // The current workspace's lane or thumbnail clicked again: its windows
    // spread out, or the app list, by active-lane-click
    _onActiveClicked(workspace) {
        if (this._settings.get_string('active-lane-click') === 'apps')
            showApplications();
        else
            this._toggleExpose(workspace);
    }

    // Lanes exposé (expose.js): the current workspace's windows spread
    // out, opened by clicking its lane or thumbnail a second time
    _toggleExpose(workspace) {
        if (!this._expose) {
            this._expose = new LanesExpose(this._monitor, this._backgrounds);
            this._expose.setColorsEnabled(this._settings.get_boolean('color-workspaces'));
            this._expose.connect('opened', () => this._hidePreview());
        }
        this._expose.toggle(workspace);
    }

    _lanesOnTargetDragOver(target, source) {
        if (source?.metaWindow)
            this._setDragHoverSection(target);
    }

    // The switcher thumbnails highlight the window selected in GNOME's
    // window switching, else the hovered button's window, or while a
    // preview is open, whatever the preview highlights
    _syncThumbnailHighlight() {
        const selected = this._switcher.window;
        const windows = (selected ? [selected] : null) ?? this._hoveredWindows ??
            (this._previewSection ? this._preview.highlight : null);
        this._workspaceIndicator?.setHighlight(windows);
    }

    _onButtonHover(target, windows) {
        this._hoveredWindows = windows;
        this._syncThumbnailHighlight();
        if (!target)
            return;

        // the last button hovered stays highlighted after the pointer
        // leaves it, e.g. heading up into the preview
        if (windows && this._previewSection === target) {
            this._preview.setHighlight(windows);
            this._syncThumbnailHighlight();
        }

        // after a click, moving on to another button brings the preview
        // back
        if (windows && this._suppressedSection === target &&
            !sameWindows(windows, this._suppressedWindows)) {
            this._suppressedSection = null;
            this._scheduleOpen(target);
        }
    }

    _onSectionHover(section) {
        // the band for windows on every workspace has nothing to preview
        if (!section.workspace)
            return;

        if (section.hover) {
            this._clearCloseTimeout();
            if (this._suppressedSection === section)
                return;
            if (this._previewSection)
                this._showPreview(section);
            else
                this._scheduleOpen(section);
        } else {
            if (this._suppressedSection === section)
                this._suppressedSection = null;
            this._clearOpenTimeout();
            if (this._previewSection)
                this._scheduleClose();
        }
    }

    _scheduleOpen(section) {
        this._clearOpenTimeout();
        // the exposé already shows the workspace
        if (this._expose?.isOpen)
            return;
        const delay = this._settings.get_int('preview-delay');
        this._openTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._openTimeoutId = 0;
            if (section.hover && !this._menuManager.activeMenu)
                this._showPreview(section);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleClose() {
        if (this._closeTimeoutId)
            return;
        this._closeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PREVIEW_CLOSE_DELAY, () => {
            this._closeTimeoutId = 0;
            if (!this._preview?.hover && !this._windowDragActive &&
                !this._hoveredTarget())
                this._hidePreview();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearOpenTimeout() {
        if (this._openTimeoutId)
            GLib.source_remove(this._openTimeoutId);
        this._openTimeoutId = 0;
    }

    _clearCloseTimeout() {
        if (this._closeTimeoutId)
            GLib.source_remove(this._closeTimeoutId);
        this._closeTimeoutId = 0;
    }

    _ensurePreview() {
        if (this._preview)
            return;

        this._preview = new WorkspacePreview(this._monitor, this._backgrounds);
        this._preview.setColorsEnabled(this._settings.get_boolean('color-workspaces'));
        this._preview.connect('notify::hover', () => {
            if (this._preview.hover)
                this._clearCloseTimeout();
            else
                this._scheduleClose();
        });
        this._preview.connect('drag-begin', () => this._onWindowDragBegin());
        this._preview.connect('drag-end', () => this._onWindowDragEnd());
        this._preview.connect('window-dropped',
            (preview, window, x, y, centre) => this._placeDroppedWindow(window, x, y, centre));
        this._preview.connect('activated', () => {
            this._suppressedSection = this._hoveredTarget();
            this._suppressedWindows = null;
            this._hidePreview();
        });
    }

    _showPreview(section) {
        if (this._expose?.isOpen)
            return;
        this._ensurePreview();
        this._pipButtons.forEach(b => b.closePreview());
        this._previewSection = section;
        const [, barY] = this.get_transformed_position();
        this._preview.open(section.workspace, section, barY);

        // the button, or window in a switcher thumbnail, the pointer is on
        // picks the highlighted window
        const hovered = section.hoveredWindows ??
            section.buttons.find(b => b.hovered)?.getWindowList();
        if (hovered)
            this._preview.setHighlight(hovered);
        this._syncThumbnailHighlight();
    }

    _hidePreview() {
        this._clearOpenTimeout();
        this._clearCloseTimeout();
        this._previewSection = null;
        this._preview?.close();
        this._syncThumbnailHighlight();
    }

    _onCapturedEvent(actor, event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            // a click means the user has made their choice; don't pop the
            // preview back up until they move to another button or section
            this._suppressedSection = this._hoveredTarget();
            this._suppressedWindows = this._hoveredWindows;
            this._hidePreview();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Only presses that nothing else handled (buttons, the workspace
    // switcher) reach the bar itself
    vfunc_button_press_event(event) {
        this._secondaryPressed = event.get_button() === Clutter.BUTTON_SECONDARY &&
            this._onEmptySpace(event);
        return this._secondaryPressed ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
    }

    vfunc_button_release_event(event) {
        if (!this._secondaryPressed)
            return Clutter.EVENT_PROPAGATE;

        this._secondaryPressed = false;
        if (event.get_button() === Clutter.BUTTON_SECONDARY && this._onEmptySpace(event))
            this._openLayoutMenu(event);
        return Clutter.EVENT_STOP;
    }

    _onEmptySpace(event) {
        const target = global.stage.get_event_actor(event);
        return !findAncestor(target, this, a =>
            a instanceof St.Button || a === this._workspaceIndicator ||
            a === this._appsButton);
    }

    // Right-click on empty space: switch layout or open settings
    _openLayoutMenu(event) {
        if (!this._menuAnchor) {
            this._menuAnchor = new St.Widget({width: 1});
            Main.uiGroup.add_child(this._menuAnchor);

            this._layoutMenu = new PopupMenu.PopupMenu(this._menuAnchor, 0.5, St.Side.BOTTOM);
            this._layoutMenu.actor.hide();
            Main.uiGroup.add_child(this._layoutMenu.actor);
            this._menuManager.addMenu(this._layoutMenu);

            this._sectionsItem = this._layoutMenu.addAction(_('Workspace lanes'),
                () => this._settings.set_string('layout', 'sections'));
            this._listItem = this._layoutMenu.addAction(_('Window list'),
                () => this._settings.set_string('layout', 'list'));
            this._layoutMenu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._layoutMenu.addAction(_('Settings'),
                () => this._extension.openPreferences());
        }

        const layout = this._settings.get_string('layout');
        this._sectionsItem.setOrnament(layout === 'sections'
            ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        this._listItem.setOrnament(layout === 'list'
            ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);

        const [x] = event.get_coords();
        const [, y] = this.get_transformed_position();
        this._menuAnchor.set_position(Math.round(x), y);
        this._menuAnchor.height = this.height;
        this._layoutMenu.open();
    }

    _onScrollEvent(actor, event) {
        if (this._sections)
            return Main.wm.handleWorkspaceScroll(event);

        // Step through windows in bar order (by workspace, then left to
        // right), one window at a time even where buttons are grouped, so
        // a group never opens its menu and stops the scroll. Minimized
        // windows are skipped rather than restored.
        const direction = event.get_scroll_direction();
        let diff;
        if (direction === Clutter.ScrollDirection.DOWN ||
            direction === Clutter.ScrollDirection.RIGHT)
            diff = 1;
        else if (direction === Clutter.ScrollDirection.UP ||
                 direction === Clutter.ScrollDirection.LEFT)
            diff = -1;
        else
            return Clutter.EVENT_PROPAGATE;

        const windows = (this._row?.buttons ?? [])
            .filter(b => b.visible)
            .flatMap(b => b.getWindowList())
            .filter(w => !w.minimized);
        if (windows.length === 0)
            return Clutter.EVENT_PROPAGATE;

        const focus = global.display.focus_window;
        let index = windows.indexOf(focus);
        if (index < 0 && focus?.get_transient_for())
            index = windows.indexOf(focus.get_transient_for());
        const next = index < 0
            ? (diff > 0 ? 0 : windows.length - 1)
            : Math.max(0, Math.min(index + diff, windows.length - 1));
        if (next !== index)
            Main.activateWindow(windows[next]);
        return Clutter.EVENT_STOP;
    }

    _updatePosition() {
        this.set_position(
            this._monitor.x,
            this._monitor.y + this._monitor.height - this.height);
    }

    // Hide while a fullscreen window covers this display, as GNOME's
    // trackFullscreen does (only outside the overview, which shows the bar)
    _updateFullscreen() {
        this._watchFullscreen();
        if (!this._tracksFullscreen)
            return;
        this.visible = !(global.window_group.visible &&
                         fullscreenCovers(this._monitor));
    }

    // GNOME doesn't report a floating fullscreen window being shown or
    // hidden, one of several entering or leaving fullscreen, or one
    // leaving and coming straight back, so watch the windows for it
    _watchFullscreen() {
        const actors = new Set(watchableActors());
        for (const actor of this._watchedActors) {
            if (!actors.has(actor)) {
                actor.disconnectObject(this);
                actor.meta_window?.disconnectObject(this);
                this._watchedActors.delete(actor);
            }
        }
        for (const actor of actors) {
            if (this._watchedActors.has(actor))
                continue;
            actor.connectObject(
                'notify::visible', () => {
                    if (actor.meta_window?.is_fullscreen())
                        this._updateFullscreen();
                },
                'destroy', () => this._watchedActors.delete(actor),
                this);
            actor.meta_window.connectObject(
                'notify::fullscreen', () => this._updateFullscreen(), this);
            this._watchedActors.add(actor);
        }
    }

    _slideIn() {
        this.visible = !fullscreenCovers(this._monitor);
        this.ease({
            translation_y: 0,
            duration: SLIDE_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _slideOut() {
        this.visible = !fullscreenCovers(this._monitor);
        this.ease({
            translation_y: this.height,
            duration: SLIDE_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this.hide(),
        });
    }

    _updateKeyboardAnchor() {
        const translationY = Main.overview.visible ? 0 : this.height;
        Main.layoutManager.keyboardBox.translation_y = -translationY;
    }

    // Drop a window's button anywhere on another workspace's section to
    // move the window there; it keeps its size and position

    _setupSectionDrops(section) {
        section._delegate = {
            handleDragOver: source => this._sectionDragOver(section, source),
            acceptDrop: source => this._sectionAcceptDrop(section, source),
        };
    }

    _canMoveToSection(window, section) {
        return !!window && !!section.workspace &&
            window.get_workspace() !== section.workspace;
    }

    _sectionDragOver(section, source) {
        if (source?.metaWindow && section.workspace)
            this._setDragHoverSection(section);

        if (!this._canMoveToSection(source?.metaWindow, section)) {
            return this._reorderDragOver(section, source);
        }

        this._setDropIndicator(section, 'lanes-drop-target');
        return DND.DragMotionResult.MOVE_DROP;
    }

    _sectionAcceptDrop(section, source) {
        const window = source?.metaWindow;
        if (!this._canMoveToSection(window, section))
            return this._reorderAcceptDrop(section, source);

        this._setDropIndicator(null);
        moveWindowTo(window, section.workspace, this._monitor.index);
        return true;
    }

    // Drop a window's button between others of its own workspace to change
    // their order

    // What holds the buttons of @source's workspace in the window list
    _rowTarget(source) {
        const workspace = source?.metaWindow?.get_workspace();
        return this._row.bands.find(b => b.workspace === workspace) ??
            (this._row.bands.length === 0 ? this._row : null);
    }

    // Where dropping @source at the pointer would put it among @target's
    // buttons: {windows, x}, with the line's stage position, or null where
    // it can't go. windows is null when it would stay where it is.
    _reorderSlot(target, source) {
        const window = source?.metaWindow;
        if (!target || !window || window.on_all_workspaces ||
            (target.workspace && target.workspace !== window.get_workspace()))
            return null;

        const buttons = target.buttons.filter(b => b.visible);
        const from = buttons.findIndex(b => b.metaWindow === window);
        if (from === -1 || buttons.length < 2)
            return null;
        // PaperWM orders the windows it tiles; one floating above them has
        // no place among them
        if (!inStrip(window) && buttons.some(b => b.getWindowList().some(inStrip)))
            return null;

        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        const [pointerX] = global.get_pointer();
        const edges = buttons.map(b => {
            const [x] = b.get_transformed_position();
            const [width] = b.get_transformed_size();
            return rtl ? [x + width, x] : [x, x + width];
        });
        const to = edges.filter(([start, end]) => {
            const middle = (start + end) / 2;
            return rtl ? middle > pointerX : middle < pointerX;
        }).length;
        if (to === from || to === from + 1)
            return {windows: null, x: 0};

        const x = to === 0 ? edges[0][0]
            : to === buttons.length ? edges[to - 1][1]
                : (edges[to - 1][1] + edges[to][0]) / 2;
        const order = [...buttons];
        order.splice(to, 0, null);
        const windows = order
            .filter(b => b !== buttons[from])
            .flatMap(b => b ? b.getWindowList() : [window]);
        return {windows, x};
    }

    _reorderDragOver(target, source) {
        this._setDropIndicator(null);
        const slot = this._reorderSlot(target, source);
        if (!slot)
            return DND.DragMotionResult.CONTINUE;

        if (slot.windows) {
            const [, y] = this.get_transformed_position();
            const width = this._dropLine.get_preferred_width(-1)[1];
            this._dropLine.set_position(Math.round(slot.x - width / 2), Math.round(y));
            this._dropLine.height = this.height;
            // over the button being dragged, which would hide it
            Main.uiGroup.set_child_above_sibling(this._dropLine, null);
            this._dropLine.show();
        }
        return DND.DragMotionResult.MOVE_DROP;
    }

    _reorderAcceptDrop(target, source) {
        this._setDropIndicator(null);
        const windows = this._reorderSlot(target, source)?.windows;
        if (!windows)
            return false;

        const window = source.metaWindow;
        if (inStrip(window)) {
            if (!reorderInStrip(window, windows))
                return false;
        } else {
            setCustomOrder(window.get_workspace(), windows);
        }
        this._model.queueChanged();
        return true;
    }

    _watchRowDrags(row) {
        row.connect('button-drag-begin', () => this._onWindowDragBegin());
        row.connect('button-drag-end', () => {
            this._setDropIndicator(null);
            this._onWindowDragEnd();
        });
    }

    _onWindowDragBegin() {
        this._windowDragActive = true;
        this._clearOpenTimeout();
        this._clearCloseTimeout();
    }

    _onWindowDragEnd() {
        this._windowDragActive = false;
        this._setDragHoverSection(null);
        // hover states settle once the drag's grab is gone
        if (this._previewSection)
            this._scheduleClose();
    }

    // Holding a dragged window over a section opens (or switches) the
    // preview to that workspace, so the window can be dropped at a spot
    _setDragHoverSection(section) {
        if (section === this._dragHoverSection)
            return;

        this._dragHoverSection = section;
        if (this._dragHoverTimeoutId)
            GLib.source_remove(this._dragHoverTimeoutId);
        this._dragHoverTimeoutId = 0;

        if (!section || section === this._previewSection)
            return;

        const delay = this._settings.get_int('preview-delay');
        this._dragHoverTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._dragHoverTimeoutId = 0;
            if (this._dragHoverSection === section)
                this._showPreview(section);
            return GLib.SOURCE_REMOVE;
        });
    }

    // A window dropped on the preview: move it to the preview's workspace,
    // with its frame at x, y (or centred there), kept on screen
    _placeDroppedWindow(window, x, y, centre) {
        const workspace = this._preview.workspace;
        if (!workspace)
            return;

        moveWindowTo(window, workspace, this._monitor.index);

        // maximized, tiled and fullscreen windows keep their placement
        if (window.maximized_horizontally || window.maximized_vertically ||
            window.is_fullscreen())
            return;

        const frame = window.get_frame_rect();
        if (centre) {
            x -= frame.width / 2;
            y -= frame.height / 2;
        }
        const area = workspace.get_work_area_for_monitor(this._monitor.index);
        x = Math.clamp(x, area.x, Math.max(area.x, area.x + area.width - frame.width));
        y = Math.clamp(y, area.y, Math.max(area.y, area.y + area.height - frame.height));
        window.move_frame(true, Math.round(x), Math.round(y));
    }

    _setDropIndicator(actor, styleClass = null) {
        this._dropLine.hide();
        const current = this._dropIndicator;
        if (current?.actor === actor && current?.styleClass === styleClass)
            return;

        current?.actor.remove_style_class_name(current.styleClass);
        this._dropIndicator = actor ? {actor, styleClass} : null;
        actor?.add_style_class_name(styleClass);
    }

    // Dragging a file over a window button raises that window; over an
    // empty section, switches to that workspace

    _monitorXdndDrag() {
        DND.addDragMonitor(this._xdndDragMonitor);
    }

    _stopMonitoringXdndDrag() {
        DND.removeDragMonitor(this._xdndDragMonitor);
        this._removeActivateTimeout();
    }

    _onXdndDragMotion(dragEvent) {
        if (Main.overview.visible || !this.contains(dragEvent.targetActor)) {
            this._removeActivateTimeout();
            return DND.DragMotionResult.CONTINUE;
        }

        const holder = findAncestor(dragEvent.targetActor, this,
            a => a.metaWindow || a instanceof Section || a instanceof WorkspaceBand);
        const target = holder?.metaWindow ?? holder?.workspace ?? null;
        if (!target || this._dndTarget === target)
            return DND.DragMotionResult.CONTINUE;

        this._removeActivateTimeout();

        this._dndTarget = target;
        this._dndTimeoutId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT,
            DND_ACTIVATE_TIMEOUT, () => {
                this._dndTimeoutId = 0;
                this._dndTarget?.activate(global.get_current_time());
                this._dndTarget = null;
            });

        return DND.DragMotionResult.CONTINUE;
    }

    _removeActivateTimeout() {
        if (this._dndTimeoutId)
            GLib.source_remove(this._dndTimeoutId);
        this._dndTimeoutId = 0;
        this._dndTarget = null;
    }

    _onDestroy() {
        this._watchedActors.forEach(a => {
            a.disconnectObject(this);
            a.meta_window?.disconnectObject(this);
        });
        this._watchedActors.clear();
        this._hidePreview();
        this._expose?.destroy();
        this._expose = null;
        if (this._preview) {
            Main.layoutManager.removeChrome(this._preview);
            this._preview.destroy();
            this._preview = null;
        }

        this._layoutMenu?.destroy();
        this._menuAnchor?.destroy();

        Main.ctrlAltTabManager.removeGroup(this);

        this._stopMonitoringXdndDrag();
        DND.removeDragMonitor(this._itemDragMonitor);
        this._setDragHoverSection(null);

        this._model.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        this._switcher.disconnectObject(this);
        this._mutterSettings.disconnectObject(this);
        this._settings.disconnectObject(this);

        global.get_window_actors().forEach(a => a.metaWindow.set_icon_geometry(null));
    }
}

export default class WorkspaceLanesExtension extends Extension {
    constructor(metadata) {
        super(metadata);

        this._bars = null;
    }

    enable() {
        this._model = new TaskbarModel();
        this._bars = [];
        this._settings = this.getSettings();
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._colors = new WorkspaceColors(this._settings, this._interfaceSettings);
        this._lightShell = new LightShell(this._settings);
        this._backgrounds = new WorkspaceBackgrounds(this._settings, this._interfaceSettings);
        this._paperwm = new PaperWMWatcher(this._settings);
        // PaperWM starting, stopping or moving a strip can change which
        // display a window's button belongs on
        this._paperwm.connectObject('changed',
            () => this._model.queueChanged(),
            'strip-select',
            () => this._bars?.forEach(bar => bar._updateFullscreen()), this);
        this._switcher = new SwitcherWatcher(this._paperwm);
        this._settingsWindowFocus = new SettingsWindowFocus();
        this._swipe = new WorkspaceSwipe(this._settings);
        this._pipOnTop = new PipOnTop();

        this._settings.connectObject('changed::show-on-all-monitors',
            () => this._buildBars(), this);

        Main.layoutManager.connectObject('monitors-changed',
            () => this._buildBars(), this);

        this._buildBars();
    }

    _buildBars() {
        this._bars.forEach(bar => bar.destroy());
        this._bars = [];

        const showOnAllMonitors = this._settings.get_boolean('show-on-all-monitors');
        const shared = {
            model: this._model,
            settings: this._settings,
            mutterSettings: this._mutterSettings,
            switcher: this._switcher,
            backgrounds: this._backgrounds,
        };

        Main.layoutManager.monitors.forEach(monitor => {
            if (showOnAllMonitors || monitor === Main.layoutManager.primaryMonitor)
                this._bars.push(new Bar(shared, showOnAllMonitors, monitor, this));
        });
    }

    disable() {
        if (!this._bars)
            return;

        Main.layoutManager.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._settings = null;

        this._bars.forEach(bar => {
            bar.hide();
            bar.destroy();
        });
        this._bars = null;

        this._model.destroy();
        this._model = null;

        this._switcher.destroy();
        this._switcher = null;

        this._paperwm.disconnectObject(this);
        this._paperwm.destroy();
        this._paperwm = null;

        this._settingsWindowFocus.destroy();
        this._settingsWindowFocus = null;

        this._swipe.destroy();
        this._swipe = null;

        this._pipOnTop.destroy();
        this._pipOnTop = null;

        this._backgrounds.destroy();
        this._backgrounds = null;

        this._lightShell.destroy();
        this._lightShell = null;

        this._colors.destroy();
        this._colors = null;

        this._mutterSettings = null;
        this._interfaceSettings = null;
    }
}
