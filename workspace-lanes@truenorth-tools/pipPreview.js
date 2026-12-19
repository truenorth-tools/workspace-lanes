// SPDX-License-Identifier: GPL-2.0-or-later
//
// Hovering a picture-in-picture button shows this: the video, live, with
// its title and the player's basic controls.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// The video fits in this, in logical pixels
const MAX_WIDTH = 300;
const MAX_HEIGHT = 200;
const GAP = 6;
const MARGIN = 6;
const FADE_TIME = 120;
const SEEK_STEP = 10; // seconds

export class PipPreview extends St.BoxLayout {
    static [GObject.signals] = {
        // a method of the MPRIS player interface, and for Seek how far
        'control': {param_types: [GObject.TYPE_STRING, GObject.TYPE_INT]},
    };

    static {
        GObject.registerClass(this);
    }

    constructor(window) {
        super({
            style_class: 'lanes-preview lanes-pip-preview',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            visible: false,
            opacity: 0,
        });

        this._window = window;
        this._isOpen = false;
        this._clone = null;

        this._video = new Clutter.Actor({
            clip_to_allocation: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._video);

        this._title = this._addLabel('lanes-preview-title');
        this._source = this._addLabel('lanes-pip-source');

        this._controls = new St.BoxLayout({
            style_class: 'lanes-pip-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._controls);
        this._previous = this._addControl('media-skip-backward-symbolic',
            _('Previous'), 'Previous');
        this._back = this._addControl('media-seek-backward-symbolic',
            _('Back 10 seconds'), 'Seek', -SEEK_STEP);
        this._play = this._addControl('media-playback-start-symbolic',
            _('Play'), 'PlayPause');
        this._forward = this._addControl('media-seek-forward-symbolic',
            _('Forward 10 seconds'), 'Seek', SEEK_STEP);
        this._next = this._addControl('media-skip-forward-symbolic',
            _('Next'), 'Next');

        window.connectObject('size-changed', () => this._place(), this);
        Main.layoutManager.addTopChrome(this);
    }

    get isOpen() {
        return this._isOpen;
    }

    _addLabel(styleClass) {
        const label = new St.Label({style_class: styleClass});
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.add_child(label);
        return label;
    }

    _addControl(icon, name, method, seconds = 0) {
        const button = new St.Button({
            style_class: 'lanes-pip-control',
            icon_name: icon,
            accessible_name: name,
        });
        button.connect('clicked', () => this.emit('control', method, seconds));
        this._controls.add_child(button);
        return button;
    }

    // @media: see MediaPlayers.find(), @source: where it plays, in words
    setMedia(media, title, source) {
        this._title.text = title;
        this._source.text = source;
        this._source.visible = !!source;

        this._controls.visible = !!media?.canControl;
        if (media) {
            const playing = media.status === 'Playing';
            this._play.icon_name = playing
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            this._play.accessible_name = playing ? _('Pause') : _('Play');
            this._previous.visible = media.canGoPrevious;
            this._next.visible = media.canGoNext;
            this._back.visible = media.canSeek;
            this._forward.visible = media.canSeek;
        }
        this._place();
    }

    // Centred above @anchor
    open(anchor) {
        const actor = this._window.get_compositor_private();
        if (this._isOpen || !actor)
            return;

        this._isOpen = true;
        this._anchor = anchor;
        this._video.destroy_all_children();
        // the window's contents, without effects other extensions put on
        // the window itself (rounded corners sized for the real one)
        this._clone = new Clutter.Clone({source: actor.get_first_child() ?? actor});
        this._video.add_child(this._clone);

        this.remove_all_transitions();
        this.visible = true;
        this._place();
        this.ease({
            opacity: 255,
            duration: FADE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    close() {
        if (!this._isOpen)
            return;

        this._isOpen = false;
        this.remove_all_transitions();
        this.ease({
            opacity: 0,
            duration: FADE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                this.visible = false;
                // so nothing keeps painting off-screen
                this._video.destroy_all_children();
                this._clone = null;
            },
        });
    }

    _place() {
        if (!this._isOpen)
            return;

        const frame = this._window.get_frame_rect();
        const buffer = this._window.get_buffer_rect();
        const monitor = Main.layoutManager.findMonitorForActor(this._anchor);
        if (!monitor || !frame.width || !frame.height)
            return;

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const scale = Math.min(MAX_WIDTH * scaleFactor / frame.width,
            MAX_HEIGHT * scaleFactor / frame.height);
        this._video.set_size(Math.round(frame.width * scale), Math.round(frame.height * scale));
        this._clone.set_position((buffer.x - frame.x) * scale, (buffer.y - frame.y) * scale);
        this._clone.set_size(buffer.width * scale, buffer.height * scale);

        const [anchorX, anchorY] = this._anchor.get_transformed_position();
        const [anchorWidth] = this._anchor.get_transformed_size();
        const [, width] = this.get_preferred_width(-1);
        const [, height] = this.get_preferred_height(width);
        this.set_position(
            Math.round(Math.clamp(anchorX + (anchorWidth - width) / 2,
                monitor.x + MARGIN, monitor.x + monitor.width - width - MARGIN)),
            Math.round(anchorY - height - GAP));
    }
}
