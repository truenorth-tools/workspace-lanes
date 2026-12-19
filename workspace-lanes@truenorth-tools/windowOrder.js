// SPDX-License-Identifier: GPL-2.0-or-later
//
// The order the taskbar and the exposé show a workspace's windows in: as
// they are on screen, left to right, unless the user dragged their buttons
// into an order of their own.
//
// Under PaperWM dragging a button moves the window in the strip instead
// (paperwm.js), so the screen's order is always the one shown.

import {compareInStrip} from './paperwm.js';

// workspace -> its windows in the order the user dragged them into. Lasts
// until a window there is moved sideways by hand, or the session ends.
const customOrders = new WeakMap();

// Left to right, then top to bottom, then oldest first
function compareSpatial(a, b) {
    // PaperWM's strip order, when it tiles both
    const strip = compareInStrip(a, b);
    if (strip !== null)
        return strip;
    const ra = a.get_frame_rect();
    const rb = b.get_frame_rect();
    return ra.x - rb.x ||
        ra.y - rb.y ||
        a.get_stable_sequence() - b.get_stable_sequence();
}

// @windows, all shown on @workspace, in order
export function sortWindows(windows, workspace) {
    const spatial = [...windows].sort(compareSpatial);
    const custom = workspace ? customOrders.get(workspace) : null;
    if (!custom)
        return spatial;

    // windows opened since go after the one they're next to on screen
    const ordered = custom.filter(w => spatial.includes(w));
    spatial.forEach((window, i) => {
        if (!ordered.includes(window))
            ordered.splice(i > 0 ? ordered.indexOf(spatial[i - 1]) + 1 : 0, 0, window);
    });
    return ordered;
}

export function setCustomOrder(workspace, windows) {
    // other displays' windows on the workspace keep their order
    const others = (customOrders.get(workspace) ?? []).filter(w => !windows.includes(w));
    customOrders.set(workspace, [...windows, ...others]);
}

export function clearCustomOrder(workspace) {
    return customOrders.delete(workspace);
}
