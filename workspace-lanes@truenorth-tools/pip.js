// SPDX-License-Identifier: GPL-2.0-or-later
//
// Picture-in-picture windows on the taskbar: a small button of their own
// beside the workspace switcher, with the logo of the website it's playing
// from and a badge for the app. Hovering it shows the video and its controls
// (pipPreview.js).
//
// What's playing is read from the media players on the session bus (MPRIS),
// the same source as GNOME's media controls, and only while there is such a
// window.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {BaseButton, WindowContextMenu} from './buttons.js';
import {PipPreview} from './pipPreview.js';

const PLAYER_PREFIX = 'org.mpris.MediaPlayer2';
const PLAYER_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const REFRESH_DELAY = 100; // ms
const MAX_RETRIES = 5;
const PREVIEW_CLOSE_DELAY = 250; // ms
const APP_ICON_SIZE = 24;
const SITE_ICON_SIZE = 16;
const BADGE_SIZE = 14;

// Websites with a logo in sites/ (from Simple Icons), by the name they put
// in their page titles, in lower case with only letters and digits
const SITES = Object.fromEntries([
    'bilibili', 'channel4', 'coursera', 'crunchyroll', 'dailymotion',
    'discord', 'facebook', 'instagram', 'jellyfin', 'kick', 'max', 'mubi',
    'nebula', 'netflix', 'odysee', 'patreon', 'peertube', 'plex', 'reddit',
    'soundcloud', 'spotify', 'ted', 'tiktok', 'twitch', 'udemy', 'vimeo',
    'x', 'youtube', 'zoom',
].map(name => [name, name]).concat([
    ['appletv', 'appletv'], ['googledrive', 'googledrive'],
    ['googlemeet', 'googlemeet'], ['hbomax', 'hbomax'], ['itvx', 'itvx'],
    ['paramountplus', 'paramountplus'], ['paramount', 'paramountplus'],
    ['tedtalk', 'ted'], ['youtubemusic', 'youtubemusic'],
]));
const MAX_SITE_NAME = 24;

// Browsers mark these windows only by their title or class
export function isPip(window) {
    if (window.get_window_type() !== Meta.WindowType.NORMAL)
        return false;
    const named = /^picture.?in.?picture$/i;
    if ([window.get_wm_class(), window.get_wm_class_instance(), window.title?.trim()]
        .some(name => name && named.test(name)))
        return true;
    // "Video - Picture in Picture", but not an ordinary window about it
    return window.is_above() && /picture.?in.?picture$/i.test(window.title?.trim() ?? '');
}

// One that follows the user from workspace to workspace. Previews of
// workspaces leave it out: it's with the user, not on each of them
export function isFollowingPip(window) {
    return window.on_all_workspaces && isPip(window);
}

// Signals:
// - 'changed': a player started, stopped or plays something else
class MediaPlayers extends Signals.EventEmitter {
    constructor() {
        super();

        this._players = [];
        this._refreshId = 0;
        this._retries = 0;
        this._cancellable = new Gio.Cancellable();
        const queue = () => this._queueRefresh();
        this._subscriptions = [
            Gio.DBus.session.signal_subscribe(null,
                'org.freedesktop.DBus.Properties', 'PropertiesChanged',
                PLAYER_PATH, PLAYER_IFACE, Gio.DBusSignalFlags.NONE, queue),
            Gio.DBus.session.signal_subscribe('org.freedesktop.DBus',
                'org.freedesktop.DBus', 'NameOwnerChanged',
                '/org/freedesktop/DBus', PLAYER_PREFIX,
                Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE, queue),
        ];
        this._refresh();
    }

    // What @window, of the app called @appName, is playing: {title, artist,
    // status, ...} as _readPlayer() gives it, or null. The player is the one
    // in the window's own process, else one named like the app (a Flatpak's
    // is seen through a proxy process), else the only one there is
    find(window, appName) {
        const app = appName.toLowerCase();
        const sameName = ({identity}) => app && identity &&
            (app.includes(identity.toLowerCase()) || identity.toLowerCase().includes(app));
        let candidates = this._players.filter(p => p.pid === window.get_pid());
        if (!candidates.length)
            candidates = this._players.filter(sameName);
        if (!candidates.length && this._players.length === 1)
            candidates = this._players;
        return candidates.find(p => p.status === 'Playing') ?? candidates[0] ?? null;
    }

    // Call @method of the player interface on @player
    async control(player, method, seconds) {
        const args = method === 'Seek'
            ? new GLib.Variant('(x)', [seconds * 1000000]) : null;
        try {
            await this._call(player.name, PLAYER_PATH, PLAYER_IFACE, method, args);
        } catch (e) {
            if (!this._cancellable.is_cancelled())
                console.debug(`Workspace Lanes: ${method} failed: ${e}`);
        }
    }

    _queueRefresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFRESH_DELAY, () => {
            this._refreshId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _call(name, path, iface, method, args = null) {
        return new Promise((resolve, reject) => {
            Gio.DBus.session.call(name, path, iface, method, args, null,
                Gio.DBusCallFlags.NO_AUTO_START, 1000, this._cancellable,
                (connection, result) => {
                    try {
                        resolve(connection.call_finish(result).recursiveUnpack());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _callBus(method, args = null) {
        return this._call('org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', method, args);
    }

    async _readPlayer(name) {
        const properties = iface => this._call(name, PLAYER_PATH,
            'org.freedesktop.DBus.Properties', 'GetAll', new GLib.Variant('(s)', [iface]));
        try {
            const [[player], [app], [pid]] = await Promise.all([
                properties(PLAYER_IFACE),
                // only its name comes from here, so do without if need be
                properties(PLAYER_PREFIX).catch(e => {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT))
                        throw e;
                    return [{}];
                }),
                this._callBus('GetConnectionUnixProcessID', new GLib.Variant('(s)', [name])),
            ]);
            // players get these wrong often enough to check
            const text = value => typeof value === 'string' ? value.trim() : '';
            const metadata = player.Metadata ?? {};
            const can = name => player[name] === true;
            const artists = metadata['xesam:artist'];
            return {
                name,
                pid,
                canControl: can('CanControl') && (can('CanPause') || can('CanPlay')),
                canSeek: can('CanSeek'),
                canGoNext: can('CanGoNext'),
                canGoPrevious: can('CanGoPrevious'),
                status: text(player.PlaybackStatus),
                title: text(metadata['xesam:title']),
                artist: Array.isArray(artists) ? artists.map(text).filter(a => a).join(', ') : '',
                identity: text(app.Identity),
            };
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT))
                return null; // gone
            // busy: go by what it said last, and ask again
            return {...this._players.find(p => p.name === name), name, late: true};
        }
    }

    async _refresh() {
        const refresh = this._latest = {};
        try {
            const [names] = await this._callBus('ListNames');
            const players = await Promise.all(names
                // playerctld repeats what another player says
                .filter(n => n.startsWith(`${PLAYER_PREFIX}.`) && !n.endsWith('.playerctld'))
                .map(n => this._readPlayer(n)));
            if (refresh !== this._latest || this._cancellable.is_cancelled())
                return;
            const late = players.some(p => p?.late);
            this._players = players.filter(p => p?.pid);
            this._retries = late ? this._retries + 1 : 0;
            if (late && this._retries <= MAX_RETRIES)
                this._queueRefresh();
            this.emit('changed');
        } catch (e) {
            if (!this._cancellable.is_cancelled())
                console.debug(`Workspace Lanes: can't read media players: ${e}`);
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._subscriptions.forEach(id => Gio.DBus.session.signal_unsubscribe(id));
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        this._refreshId = 0;
    }
}

// Shared by the buttons, and gone with the last of them
let players = null;
let playersUsers = 0;

function usePlayers() {
    playersUsers++;
    players ??= new MediaPlayers();
    return players;
}

function releasePlayers() {
    if (--playersUsers > 0)
        return;
    players.destroy();
    players = null;
}

// The other windows of @window's process
function siblingsOf(window) {
    const pid = window.get_pid();
    return global.get_window_actors()
        .map(a => a.meta_window)
        .filter(w => w && w !== window && w.get_pid() === pid);
}

const siteKey = name => name.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, '');
const splitTitle = title => title.split(/\s+[-–—|·•]\s+/).map(t => t.trim()).filter(t => t);

// The name of the website @media plays from, or null. Players don't say, but
// a browser window showing the page does in its title: "Video - YouTube -
// Firefox"
function siteOf(window, media, appNames) {
    if (!media?.title)
        return null;

    const isApp = name => appNames.some(app => name.toLowerCase().includes(app.toLowerCase()));
    for (const {title} of siblingsOf(window)) {
        const at = title?.indexOf(media.title) ?? -1;
        if (at < 0)
            continue;
        // starts with a separator, so there's nothing before it to keep
        const parts = splitTitle(` ${title.slice(at + media.title.length)}`);
        if (parts.length && isApp(parts.at(-1)))
            parts.pop();
        const name = parts.at(-1)?.replace(/^[-–—|·•]\s*/, '');
        if (name && name.length <= MAX_SITE_NAME)
            return name;
    }
    // some sites put their name in the video's title
    const last = splitTitle(media.title).at(-1);
    return last && Object.hasOwn(SITES, siteKey(last)) ? last : null;
}

// The app @window belongs to. Browsers often leave these windows without
// one, so fall back to the app of another window of the same process
function appOf(window) {
    const tracker = Shell.WindowTracker.get_default();
    return [window, ...siblingsOf(window)]
        .map(w => tracker.get_window_app(w))
        .find(app => app && !app.is_window_backed()) ?? null;
}

// A click hides the window, another brings it back
export class PipButton extends BaseButton {
    static [GObject.signals] = {
        'preview-opened': {},
    };

    static {
        GObject.registerClass(this);
    }

    constructor(metaWindow, switcher, settings, extensionDir) {
        super(switcher);

        this.metaWindow = metaWindow;
        this._settings = settings;
        this._sitesDir = extensionDir.get_child('sites');
        this._site = null;
        this._watched = new Set();
        this._preview = null;
        this._openId = 0;
        this._closeId = 0;
        this._button.add_style_class_name('lanes-pip-button');

        this._picture = new St.Widget({
            style_class: 'lanes-pip-picture',
            layout_manager: new Clutter.BinLayout(),
            // not taken from the icons inside, which expand
            x_expand: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._button.set_child(new St.Bin({child: this._picture}));

        this._contextMenu = new WindowContextMenu(this, metaWindow);
        this._contextMenu.actor.hide();
        this._contextMenuManager.addMenu(this._contextMenu);
        Main.uiGroup.add_child(this._contextMenu.actor);

        this._players = usePlayers();
        this._players.connectObject('changed', () => this._sync(), this);
        global.display.connectObject('notify::focus-window', () => {
            this._updateStyle();
            this._sync();
        }, this);
        metaWindow.connectObject('notify::minimized',
            () => this._updateStyle(), this);
        this._updateStyle();
        this._sync();
    }

    getWindowList() {
        return [this.metaWindow];
    }

    _sync() {
        // the page's title can turn up later, when its tab is looked at
        for (const window of siblingsOf(this.metaWindow)) {
            if (this._watched.has(window))
                continue;
            this._watched.add(window);
            window.connectObject(
                'notify::title', () => this._sync(),
                'unmanaged', () => this._watched.delete(window),
                this);
        }

        const app = appOf(this.metaWindow);
        const media = this._players.find(this.metaWindow, app?.get_name() ?? '');
        const appName = app?.get_name() || media?.identity || '';
        // the window stays with its page, so once known the site is kept
        // while other tabs are showing
        this._site = siteOf(this.metaWindow, media,
            [appName, media?.identity].filter(n => n)) ?? this._site;
        this._media = media;

        this._syncPicture(app);

        // Firefox gives the page's title, with the site's name at the end
        const parts = splitTitle(media?.title ?? '');
        const title = parts.length > 1 && parts.at(-1) === this._site
            ? media.title.slice(0, media.title.lastIndexOf(this._site)).replace(/\s+[-–—|·•]\s+$/, '')
            : media?.title || _('Picture-in-Picture');
        const source = [media?.artist, this._site, appName].filter(t => t);
        this._button.accessible_name = [title, ...source].join(' · ');
        this._preview?.setMedia(media, title, source.join(' · '));
        this._previewText = [title, source.join(' · ')];
    }

    // The website's logo, or its initial if there isn't one here, with the
    // app's icon in the corner; only the app's icon if the site isn't known
    _syncPicture(app) {
        const key = `${this._site}/${app?.get_id()}`;
        if (key === this._pictureKey)
            return;
        this._pictureKey = key;
        this._picture.destroy_all_children();

        if (this._site) {
            const logo = SITES[siteKey(this._site)];
            this._picture.add_child(new St.Bin({
                style_class: 'lanes-pip-site',
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
                child: logo
                    ? new St.Icon({
                        gicon: new Gio.FileIcon({file: this._sitesDir.get_child(`${logo}.svg`)}),
                        icon_size: SITE_ICON_SIZE,
                    })
                    : new St.Label({
                        text: [...this._site][0].toUpperCase(),
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    }),
            }));
        }

        const size = this._site ? BADGE_SIZE : APP_ICON_SIZE;
        const icon = app?.create_icon_texture(size) ?? (this._site ? null : new St.Icon({
            icon_name: 'video-x-generic-symbolic',
            icon_size: size,
        }));
        if (icon) {
            icon.set({
                x_expand: true,
                y_expand: true,
                x_align: this._site ? Clutter.ActorAlign.END : Clutter.ActorAlign.CENTER,
                y_align: this._site ? Clutter.ActorAlign.END : Clutter.ActorAlign.CENTER,
            });
            this._picture.add_child(icon);
        }
    }

    // The preview takes the place of the buttons' tooltips

    showLabel() {
        this._clearTimeouts();
        if (this._preview?.isOpen)
            return;
        this._openId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._settings.get_int('preview-delay'), () => {
                this._openId = 0;
                if (!this._contextMenu.isOpen)
                    this._openPreview();
                return GLib.SOURCE_REMOVE;
            });
    }

    hideLabel() {
        this._clearTimeouts();
        if (!this._preview?.isOpen)
            return;
        // time to move onto the preview
        this._closeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PREVIEW_CLOSE_DELAY, () => {
            this._closeId = 0;
            if (!this._preview.hover && !this._button.hover)
                this._preview.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    closePreview() {
        this._clearTimeouts();
        this._preview?.close();
    }

    _openPreview() {
        if (!this._preview) {
            this._preview = new PipPreview(this.metaWindow);
            this._preview.connect('notify::hover', () => {
                if (this._preview.hover)
                    this._clearTimeouts();
                else
                    this.hideLabel();
            });
            this._preview.connect('control', (preview, method, seconds) => {
                if (this._media)
                    this._players.control(this._media, method, seconds);
            });
        }
        this._preview.setMedia(this._media, ...this._previewText);
        this._preview.open(this);
        this.emit('preview-opened');
    }

    _clearTimeouts() {
        if (this._openId)
            GLib.source_remove(this._openId);
        if (this._closeId)
            GLib.source_remove(this._closeId);
        this._openId = this._closeId = 0;
    }

    _openMenu(menu) {
        this.closePreview();
        super._openMenu(menu);
    }

    _onClicked(actor, button) {
        if (this._contextMenu.isOpen) {
            this._contextMenu.close();
            return;
        }

        const window = this.metaWindow;
        if (button && button !== 1)
            this._openMenu(this._contextMenu);
        else if (!window.minimized && window.can_minimize())
            window.minimize();
        else
            window.activate(global.get_current_time());
    }

    _updateStyle() {
        super._updateStyle();

        if (this.metaWindow.minimized)
            this._button.add_style_class_name('minimized');
        else
            this._button.remove_style_class_name('minimized');
    }

    _onDestroy() {
        super._onDestroy();
        this._clearTimeouts();
        this._preview?.destroy();
        this._preview = null;
        this._players.disconnectObject(this);
        releasePlayers();
        this._contextMenu.destroy();
    }
}
