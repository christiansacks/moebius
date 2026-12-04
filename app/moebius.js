const electron = require("electron");
const path     = require("path");
const fs       = require("fs");

// Resolve any file arguments now, while the process is still lightweight.
const _initial_files = process.argv.slice(1).reduce((acc, arg) => {
    if (arg.startsWith("-")) return acc;
    try {
        const resolved = path.isAbsolute(arg) ? arg : path.join(process.cwd(), arg);
        if (fs.statSync(resolved).isFile()) acc.push(resolved);
    } catch (_) {}
    return acc;
}, []);

// On Windows, prevent GPU cache file lock contention between instances.
// These must run before requestSingleInstanceLock so P2 also applies them.
if (process.platform === "win32") {
    electron.app.disableHardwareAcceleration();
    electron.app.commandLine.appendSwitch("disable-gpu-shader-disk-cache");
    electron.app.commandLine.appendSwitch("disable-gpu-program-cache");
}

// Become the single instance, or hand off to the existing one and exit immediately.
if (!electron.app.requestSingleInstanceLock({files: _initial_files})) {
    electron.app.exit(0);
}

// ── Primary instance — load everything else now ───────────────────────────────
const prefs = require("./prefs");
const window = require("./window");
const menu = require("./menu");
const touchbar = require("./touchbar");
const discord = require("./discord");
const os = require("os");
const argv = require("minimist")(process.argv);
const docs = {};
let last_win_pos;
const darwin = (process.platform == "darwin");
const win32 = (process.platform == "win32");
const linux = (process.platform == "linux");
const frameless = darwin ? {frame: false, titleBarStyle: "hiddenInset"} : {frame: true};
let prevent_splash_screen_at_startup = false;
let splash_screen;
let last_open_dir = prefs.get("last_open_dir") || null;

function cleanup(id) {
    menu.cleanup(id);
    last_win_pos = docs[id].win_pos;
    delete docs[id];
    if (docs.length == 0) menu.set_application_menu();
}

function validate_bounds(bounds) {
    if (!bounds || bounds.width == null) return null;
    const displays = electron.screen.getAllDisplays();
    const visible = displays.some(d =>
        bounds.x < d.workArea.x + d.workArea.width &&
        bounds.x + bounds.width > d.workArea.x &&
        bounds.y < d.workArea.y + d.workArea.height &&
        bounds.y + bounds.height > d.workArea.y
    );
    return visible ? bounds : null;
}

async function new_document_window() {
    const saved_bounds = validate_bounds(prefs.get("window_bounds"));
    const win = await window.new_doc(saved_bounds);
    if (!saved_bounds && last_win_pos) {
        const display = electron.screen.getPrimaryDisplay();
        const [max_x, max_y] = [display.workArea.width + display.workArea.x - 1280, display.workArea.height + display.workArea.y - 800];
        const [new_x, new_y] = [last_win_pos[0] + 30, last_win_pos[1] + 30];
        if (new_x < max_x && new_y < max_y) win.setPosition(new_x, new_y);
    }
    const win_pos = win.getPosition();
    last_win_pos = win_pos;
    const debug = prefs.get("debug");
    const layers_visible = prefs.get("layers_panel_visible");
    docs[win.id] = {win, menu: menu.document_menu(win, debug, layers_visible), chat_input_menu: menu.chat_input_menu(win, debug), edited: false, win_pos, destroyed: false, open_in_current_window: false};
    touchbar.create_touch_bars(win);
    prefs.send(win);
    win.on("focus", (event) => {
        if (!docs[win.id]) return;
        if (darwin) {
            if (docs[win.id].modal && !docs[win.id].modal.isDestroyed()) {
                electron.Menu.setApplicationMenu(menu.modal_menu);
            } else {
                electron.Menu.setApplicationMenu(docs[win.id].menu);
            }
        } else {
            docs[win.id].win.setMenu(docs[win.id].menu);
        }
        // win.openDevTools({mode: "detach"});
    });
    win.on("close", (event) => {
        prefs.set("window_bounds", win.getBounds());
        if (prefs.get("unsaved_changes") && docs[win.id].edited && !docs[win.id].destroyed) {
            event.preventDefault();
            win.send("check_before_closing");
        } else {
            cleanup(win.id);
        }
    });
    return win;
}

async function new_document({columns, rows, title, author, group, date, palette, font_name, use_9px_font, ice_colors, comments, data} = {}) {
    const win = await new_document_window();
    if (!author) author = prefs.get("nick");
    if (!group) group = prefs.get("group");
    if (!rows) {
        const num = Number.parseInt(prefs.get("new_document_rows"));
        rows = (num >= 1 && num <=3000) ? num : 25;
    }
    win.send("new_document", {columns, rows, title, author, group, date, palette, font_name, use_9px_font, ice_colors, comments, data});
}

const ZIP_EXTRACT_DIR = path.join(os.tmpdir(), "moebius_extract");

function set_file(id, file) {
    docs[id].file = file;
    docs[id].win.setRepresentedFilename(file);
    docs[id].win.setTitle(path.basename(file));
    docs[id].win.setDocumentEdited(false);
    docs[id].edited = false;
    if (!file.startsWith(ZIP_EXTRACT_DIR + path.sep)) {
        electron.app.addRecentDocument(file);
        const recent = (prefs.get("recent_files") || []).filter(f => f !== file);
        recent.unshift(file);
        prefs.set("recent_files", recent.slice(0, 20));
    }
}

electron.ipcMain.on("set_file", (event, {id, file}) => set_file(id, file));

menu.on("new_document", new_document);
electron.ipcMain.on("new_document", (event, opts) => new_document(opts));

function check_if_file_is_already_open(file) {
    for (const id of Object.keys(docs)) {
        if (docs[id].file == file) {
            docs[id].win.show();
            return true;
        }
    }
    return false;
}

async function open_file(file, columns) {
    if (check_if_file_is_already_open(file)) return;
    const win = await new_document_window();
    win.send("open_file", file, columns);
}

function open_in_new_window(win) {
    if (win && docs[win.id].open_in_current_window) {
        return false;
    }
    return !win || docs[win.id].network || docs[win.id].file || docs[win.id].edited;
}

async function open(win) {
    let start_dir = last_open_dir;
    if (!start_dir && win && docs[win.id] && docs[win.id].file) {
        start_dir = path.dirname(docs[win.id].file);
    }
    const picker = await window.new_modal("app/html/file_picker.html", {
        width: 900, height: 580,
        parent: win || undefined,
    });
    if (win) docs[win.id].modal = picker;
    if (darwin && win) add_darwin_window_menu_handler(win.id);
    const recent_files = prefs.get("recent_files") || [];
    picker.send("file_picker_init", {
        win_id: win ? win.id : null,
        recent_files,
        start_dir: start_dir || os.homedir(),
    });
}

// Electron 42+ only exposes the clipboard to the main process (async, ClipboardItem based).
electron.ipcMain.handle("clipboard_write", async (event, {text, html}) => {
    await electron.clipboard.write([new electron.ClipboardItem({"text/plain": text, "text/html": html})]);
});

electron.ipcMain.handle("clipboard_read", async () => {
    const result = {text: "", html: ""};
    for (const item of await electron.clipboard.read()) {
        if (!result.html && item.types.includes("text/html")) result.html = await (await item.getType("text/html")).text();
        if (!result.text && item.types.includes("text/plain")) result.text = await (await item.getType("text/plain")).text();
    }
    return result;
});

electron.ipcMain.on("file_picker_open", (event, {files, win_id, last_dir, extracted_from_zip, columns}) => {
    if (last_dir && !extracted_from_zip) {
        last_open_dir = last_dir;
        prefs.set("last_open_dir", last_dir);
    }
    const win = (win_id && docs[win_id] && !docs[win_id].destroyed) ? docs[win_id].win : null;
    for (const file of files) {
        if (extracted_from_zip && win) {
            docs[win.id].file = file;
            win.send("open_file_extracted", file, columns);
        } else if (win && !check_if_file_is_already_open(file) && !open_in_new_window(win)) {
            win.send("open_file", file, columns);
            docs[win.id].file = file;
        } else {
            open_file(file, columns);
        }
    }
});

menu.on("open", open);
electron.ipcMain.on("open", (event) => open());

menu.on("open_in_current_window", (win) => {
    docs[win.id].open_in_current_window = true;
    open(win);
});

async function preferences() {
    const preferences = await window.static("app/html/preferences.html", {width: 480, height: 690});
    preferences.send("prefs", prefs.get_all());
}
menu.on("preferences", preferences);
electron.ipcMain.on("preferences", (event) => preferences());

async function show_new_connection() {
    const new_connection = await window.static("app/html/new_connection.html", {width: 480, height: 340}, touchbar.new_connection);
    const server = prefs.get("server");
    const pass = prefs.get("pass");
    const saved_servers = prefs.get("saved_servers");
    if (server) {
        new_connection.send("saved_servers", {server, pass, saved_servers});
    }
}
menu.on("show_new_connection_window", show_new_connection);
electron.ipcMain.on("show_new_connection_window", (event) => show_new_connection());

async function connect_to_server(server, pass = "") {
    const win = await new_document_window();
    docs[win.id].network = true;
    win.setTitle(server);
    win.send("connect_to_server", {server, pass});
}
electron.ipcMain.on("connect_to_server", (event, {server, pass}) => connect_to_server(server, pass));

async function show_splash_screen() {
    splash_screen = await window.static("app/html/splash_screen.html", {width: 720, height: 600, ...frameless}, touchbar.splash_screen, {preferences, new_document, open});
    const server = prefs.get('server');
    const pass = prefs.get('pass');
    if (server) {
        splash_screen.send("saved_server", {server, pass});
    }
}

menu.on("show_cheatsheet", () => window.static("app/html/cheatsheet.html", {width: 640, height: 816, ...frameless}));
menu.on("show_acknowledgements", () => window.static("app/html/acknowledgements.html", {width: 640, height: 688, ...frameless}));
menu.on("show_numpad_mappings", () => window.static("app/html/numpad_mappings.html", {width: 640, height: 400, ...frameless}));
menu.on("show_changelog", () => window.static("app/html/changelog.html", {width: 352, height: 576, ...frameless}));

function has_documents_open() {
    return Object.keys(docs).length > 0;
}

electron.ipcMain.on("get_canvas_size", async (event, {id, columns, rows}) => {
    docs[id].modal = await window.new_modal("app/html/resize.html", {width: 300, height: 190, parent: docs[id].win, frame: false, ...get_centered_xy(id, 300, 190)}, touchbar.get_canvas_size);
    if (darwin) add_darwin_window_menu_handler(id);
    docs[id].modal.send("set_canvas_size", {columns, rows});
    event.returnValue = true;
});

electron.ipcMain.on("document_changed", (event, {id}) => {
    if (!docs[id].network) {
        docs[id].edited = true;
        docs[id].win.setDocumentEdited(true);
    }
});

electron.ipcMain.on("destroy", (event, {id}) => {
    docs[id].destroyed = true;
    docs[id].win.close();
});

function update_prefs(key, value) {
    prefs.set(key, value);
    for (const id of Object.keys(docs)) docs[id].win.send(key, value);
}

electron.ipcMain.on("update_prefs", (event, {key, value}) => update_prefs(key, value));

electron.ipcMain.on("discord", (event, {value}) => {
    prefs.set("discord", value);
    if (value) {
        discord.login();
    } else {
        discord.destroy();
    }
});

electron.ipcMain.on("show_rendering_modal", async (event, {id}) => {
    docs[id].modal = await window.new_modal("app/html/rendering.html", {width: 200, height: 80, parent: docs[id].win, frame: false, ...get_centered_xy(id, 200, 80)});
    if (darwin) add_darwin_window_menu_handler(id);
    event.returnValue = true;
});

electron.ipcMain.on("show_connecting_modal", async (event, {id}) => {
    docs[id].modal = await window.new_modal("app/html/connecting.html", {width: 200, height: 80, parent: docs[id].win, frame: false, ...get_centered_xy(id, 200, 80)});
    if (darwin) add_darwin_window_menu_handler(id);
    event.returnValue = true;
});

electron.ipcMain.on("close_modal", (event, {id}) => {
    if (docs[id].modal && !docs[id].modal.isDestroyed()) docs[id].modal.close();
});

electron.ipcMain.on("chat_input_focus", (event, {id}) => {
    if (darwin) electron.Menu.setApplicationMenu(docs[id].chat_input_menu);
});

electron.ipcMain.on("chat_input_blur", (event, {id}) => {
    if (darwin) {
        if (docs[id] && docs[id].modal && !docs[id].modal.isDestroyed()) {
            electron.Menu.setApplicationMenu(menu.modal_menu);
        } else {
            electron.Menu.setApplicationMenu(docs[id].menu);
        }
    }
});

electron.ipcMain.on("set_modal_menu", (event, {id}) => {
    if (darwin && docs[id]) electron.Menu.setApplicationMenu(menu.modal_menu);
});

electron.ipcMain.on("set_doc_menu", (event, {id}) => {
    if (darwin && docs[id]) electron.Menu.setApplicationMenu(docs[id].menu);
});

function add_darwin_window_menu_handler(id) {
    docs[id].modal.on("close", () => electron.Menu.setApplicationMenu(docs[id].menu));
    electron.Menu.setApplicationMenu(menu.modal_menu);
}

electron.ipcMain.on("get_sauce_info", async (event, {id, title, author, group, comments}) => {
    docs[id].modal = await window.new_modal("app/html/sauce.html", {width: 600, height: 340, parent: docs[id].win, frame: false, ...get_centered_xy(id, 350, 340)}, touchbar.get_sauce_info);
    if (darwin) add_darwin_window_menu_handler(id);
    docs[id].modal.send("set_sauce_info", {title, author, group, comments});
    event.returnValue = true;
});

electron.ipcMain.on("update_sauce", (event, {id, title, author, group, comments}) => {
    if (docs[id] && docs[id].modal && !docs[id].modal.isDestroyed()) docs[id].modal.send("set_sauce_info", {title, author, group, comments});
});

function get_centered_xy(id, width, height) {
    const pos = docs[id].win.getPosition();
    const size = docs[id].win.getSize();
    const x = pos[0] + Math.floor((size[0] - width) / 2);
    const y = pos[1] + Math.floor((size[1] - height) / 2);
    return {x, y};
}

electron.ipcMain.on("select_attribute", async (event, {id, fg, bg, palette}) => {
    if (docs[id].modal && !docs[id].modal.isDestroyed()) {
        docs[id].modal.close();
        event.returnValue = true;
        return;
    }
    docs[id].modal = await window.new_modal("app/html/select_attribute.html", {width: 340, height: 340, parent: docs[id].win, frame: false, ...get_centered_xy(id, 340, 340)}, touchbar.select_attribute);
    if (darwin) add_darwin_window_menu_handler(id);
    docs[id].modal.send("select_attribute", {fg, bg, palette});
    event.returnValue = true;
});

electron.ipcMain.on("fkey_prefs", async (event, {id, num, fkey_index, current, bitmask, font_height}) => {
    if (docs[id].modal && !docs[id].modal.isDestroyed()) {
        docs[id].modal.close();
        event.returnValue = true;
        return;
    }
    const width = 16 * 8 * 2;
    const height = 16 * font_height * 2;
    docs[id].modal = await window.new_modal("app/html/fkey_prefs.html", {width, height, parent: docs[id].win, frame: false, ...get_centered_xy(id, width, height)});
    if (darwin) add_darwin_window_menu_handler(id);
    docs[id].modal.send("fkey_prefs", {num, fkey_index, current, bitmask, font_height});
    event.returnValue = true;
});

electron.ipcMain.on("set_fkey", async (event, {id, num, fkey_index, code}) => {
    const fkeys = prefs.get("fkeys");
    if (num == -1) {
        docs[id].win.send("set_custom_block", code);
    } else {
        fkeys[fkey_index][num] = code;
        update_prefs("fkeys", fkeys);
    }
});

electron.ipcMain.on("ready", async (event, {id}) => {
    if (splash_screen && !splash_screen.isDestroyed()) splash_screen.close();
    if (prefs.get("smallscale_guide")) docs[id].win.send("toggle_smallscale_guide", true);
});

electron.ipcMain.on("show_controlcharacters", async (event, {id, method, destroy_when_done}) => {
    docs[id].modal = await window.new_modal("app/html/controlcharacters.html", {width: 640, height: 400, parent: docs[id].win, frame: false, ...get_centered_xy(id, 640, 400)});
    if (darwin) add_darwin_window_menu_handler(id);
    docs[id].modal.send("get_save_data", {method, destroy_when_done});
    event.returnValue = true;
});

electron.ipcMain.on("get_pref", (event, {key}) => {
    event.returnValue = prefs.get(key) || null;
});

electron.ipcMain.on("set_pref", (event, {key, value}) => {
    prefs.set(key, value);
});

electron.ipcMain.on("open_dir_dialog", (event, {title}) => {
    const result = electron.dialog.showOpenDialogSync({title, properties: ["openDirectory"]});
    event.returnValue = (result && result[0]) || null;
});

electron.ipcMain.handle("build_font_index", async (event, {dir}) => {
    const {build_font_index} = require("./libtextmode/tdf");
    return build_font_index(dir);
});

if (darwin) {
    electron.app.on("will-finish-launching", (event) => {
        electron.app.on("open-file", (event, file) => {
            if (electron.app.isReady()) {
                open_file(file);
            } else {
                prevent_splash_screen_at_startup = true;
                electron.app.whenReady().then(() => open_file(file));
            }
        });
    });
    electron.app.on("activate", (event) => {
        if (!has_documents_open()) show_splash_screen();
    });
}

// Route subsequent launches into this process instead of spawning a new one.
// additionalData carries the pre-resolved file list from the secondary process;
// fall back to argv parsing for any older builds that don't send it.
electron.app.on("second-instance", (event, argv_new, working_dir, additionalData) => {
    const files = (additionalData && Array.isArray(additionalData.files) && additionalData.files.length > 0)
        ? additionalData.files
        : argv_new.slice(1).reduce((acc, arg) => {
            if (arg.startsWith("-")) return acc;
            const resolved = path.isAbsolute(arg) ? arg : path.join(working_dir, arg);
            try { if (fs.statSync(resolved).isFile()) acc.push(resolved); } catch (_) {}
            return acc;
        }, []);
    if (files.length > 0) {
        files.forEach((file) => open_file(file));
    } else {
        const had_file_args = argv_new.slice(1).some(a => !a.startsWith("-") && a !== ".");
        if (!had_file_args) new_document();
    }
});

electron.app.on("ready", (event) => {
    const files = process.argv.slice(1).reduce((acc, arg) => {
        if (arg.startsWith("-")) return acc;
        const resolved = path.isAbsolute(arg) ? arg : path.join(process.cwd(), arg);
        try { if (fs.statSync(resolved).isFile()) acc.push(resolved); } catch (_) {}
        return acc;
    }, []);
    if (files.length > 0) {
        files.forEach((file) => open_file(file));
    } else {
        if (!prevent_splash_screen_at_startup) show_splash_screen();
    }
    if (darwin) electron.app.dock.setMenu(menu.dock_menu);
    if (prefs.get("discord")) {
        discord.login();
    }
});

electron.app.on("window-all-closed", (event) => {
    if (darwin) {
        menu.set_application_menu();
    } else {
        electron.app.quit();
    }
});

if (win32 && prefs.get("ignore_hdpi")) {
    electron.app.commandLine.appendSwitch("high-dpi-support", "true");
    electron.app.commandLine.appendSwitch("force-device-scale-factor", "1");
}

if (win32) {
    electron.app.commandLine.appendSwitch("disable-gpu-shader-disk-cache");
    electron.app.commandLine.appendSwitch("disable-gpu-program-cache");
}

if (darwin) {
    electron.systemPreferences.setUserDefault("NSDisabledDictationMenuItem", "boolean", true);
    electron.systemPreferences.setUserDefault("NSDisabledCharacterPaletteMenuItem", "boolean", true);
}

// if (linux) electron.app.disableHardwareAcceleration();
