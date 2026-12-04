const electron = require("electron");
const os = require("os");
const path = require("path");
const {on, send, send_sync, msg_box, save_box} = require("./senders");
const doc = require("./document/doc");
const {tools} = require("./document/ui/ui");
const {HourlySaver} = require("./hourly_saver");
const {remove_ice_colors} = require("./libtextmode/libtextmode");
let hourly_saver, backup_folder;
require("./document/ui/canvas");
const layers_panel = require("./document/ui/layers_panel");
const animation_panel = require("./document/ui/animation_panel");
require("./document/tools/select");
require("./document/tools/brush");
require("./document/tools/shifter");
require("./document/tools/line");
require("./document/tools/rectangle_filled");
require("./document/tools/rectangle_outline");
require("./document/tools/ellipse_filled");
require("./document/tools/ellipse_outline");
require("./document/tools/fill");
require("./document/tools/sample");
require("./document/tools/font");
const font_panel = require("./document/ui/font_panel");

doc.on("start_rendering", () => send_sync("show_rendering_modal"));
doc.on("end_rendering", () => send("close_modal"));
doc.on("connecting", () => send_sync("show_connecting_modal"));
doc.on("connected", () => send("close_modal"));
doc.on("unable_to_connect", () => {
    const choice = msg_box("Connect to Server", "Cannot connect to Server", {buttons: ["Retry", "Cancel"], defaultId: 0, cancelId: 1});
    if (choice == 1) send("destroy");
    doc.connect_to_server(doc.connection.server, doc.connection.pass);
});
doc.on("refused", () => {
    msg_box("Connect to Server", "Incorrect password!");
    send("destroy");
});
doc.on("disconnected", () => {
    const choice = msg_box("Disconnected", "You were disconnected from the server.", {buttons: ["Retry", "Cancel"], defaultId: 0, cancelId: 1});
    if (choice == 1) send("destroy");
    doc.connect_to_server(doc.connection.server, doc.connection.pass);
});
doc.on("ready", () => {
    send("ready");
    tools.start(tools.modes.SELECT);
    layers_panel.init();
    font_panel.init();
    animation_panel.init();
});

doc.on("new_document", () => {
    animation_panel.show(doc.animation_mode);
    if (doc.animation_mode) animation_panel.update();
    send("update_animation_menu", {enabled: doc.animation_mode});
});
doc.on("animation_mode_changed", (enabled) => {
    animation_panel.show(enabled);
    if (enabled) animation_panel.update();
    send("update_animation_menu", {enabled});
});
doc.on("animation_changed", () => animation_panel.update());
doc.on("frame_changed", (idx) => animation_panel.update_frame(idx));
doc.on("playback_started", () => animation_panel.set_playing(true));
doc.on("playback_stopped", () => animation_panel.set_playing(false));
doc.on("stream_playback_started", () => animation_panel.set_stream_playing(true));
doc.on("stream_playback_stopped", () => animation_panel.set_stream_playing(false));
doc.on("stream_progress", (p) => animation_panel.set_stream_progress(p));

async function process_save(method = 'save', destroy_when_done = false, ignore_controlcharacters = false) {
    var ctrl = false;
    (doc.composite || []).forEach((block) => {
        if (block && (block.code == 9 || block.code == 10 || block.code == 13 || block.code == 26)) ctrl = true;
    });
    if (ctrl && ignore_controlcharacters == false) {
        send("show_controlcharacters", {method, destroy_when_done});
    } else {
        switch (method) {
            case "save_as":
                save_as(destroy_when_done);
                break;
            case "save_without_sauce":
                save_without_sauce();
                break;
            default:
                save(destroy_when_done);
                break;
        }
    }
}

const ZIP_EXTRACT_DIR = path.join(os.tmpdir(), "moebius_extract");

function is_zip_extract(file) {
    return file && file.startsWith(ZIP_EXTRACT_DIR + path.sep);
}

function save(destroy_when_done = false, save_without_sauce = false) {
    const read_only_ext = new Set([".icy"]);
    if (!doc.file || is_zip_extract(doc.file) || read_only_ext.has(path.extname(doc.file).toLowerCase())) {
        save_as(destroy_when_done);
    } else if ((doc.is_layered || doc.animation_mode) && !doc.file.endsWith(".mob")) {
        const reason = doc.animation_mode ? "animation frames" : "multiple layers";
        const choice = msg_box(
            "Layered document",
            `"${path.basename(doc.file)}" has ${reason}.\n\nSave as .mob to preserve this, or flatten and overwrite the original file?`,
            {buttons: ["Save as .mob…", "Flatten and overwrite", "Cancel"], defaultId: 0, cancelId: 2}
        );
        if (choice === 0) {
            save_as(destroy_when_done);
        } else if (choice === 1) {
            doc.flatten();
            doc.edited = false;
            doc.save(save_without_sauce);
            if (destroy_when_done) send("destroy");
        }
    } else {
        doc.edited = false;
        doc.save(save_without_sauce);
        if (destroy_when_done) send("destroy");
    }
}

function save_as(destroy_when_done = false) {
    const read_only_ext = new Set([".icy"]);
    const src_ext = doc.file ? path.extname(doc.file).toLowerCase() : "";
    const use_mob = doc.is_layered || doc.animation_mode || read_only_ext.has(src_ext);
    const default_ext = use_mob ? "mob" : "ans";
    const mob_filter = {name: "Moebius Layered", extensions: ["mob"]};
    const ans_filter = {name: "ANSI Art", extensions: ["ans", "asc", "diz", "nfo", "txt"]};
    const filters = [
        ...(use_mob ? [mob_filter, ans_filter] : [ans_filter, mob_filter]),
        {name: "Synchronet MSG", extensions: ["msg"]},
        {name: "XBin", extensions: ["xb"]},
        {name: "Binary Text", extensions: ["bin"]},
    ];
    const file = save_box(doc.file, default_ext, {filters});
    if (file) {
        doc.file = file;
        doc.edited = false;
        save(destroy_when_done);
    }
}

function save_without_sauce() {
    const file = save_box(doc.file, "ans", {filters: [{name: "Moebius Layered", extensions: ["mob"]}, {name: "ANSI Art", extensions: ["ans", "asc", "diz", "nfo", "txt"]}, {name: "Synchronet MSG", extensions: ["msg"]}, {name: "XBin", extensions: ["xb"]}, {name: "Binary Text", extensions: ["bin"]}]});
    if (file) {
        doc.file = file;
        doc.edited = false;
        save(false, true);
    }
}

async function share_online() {
    const url = await doc.share_online();
    if (url) electron.shell.openExternal(url);
}

function check_before_closing() {
    const choice = msg_box("Save this document?", "This document contains unsaved changes.", {buttons: ["Save", "Cancel", "Don't Save"], defaultId: 0, cancelId: 1});
    if (choice == 0) {
        save(true);
    } else if (choice == 2) {
        send("destroy");
    }
}

function export_as_utf8() {
    const file = save_box(doc.file, "utf8ans", {filters: [{name: "ANSI Art ", extensions: ["utf8ans"]}]});
    if (file) doc.export_as_utf8(file);
}

function export_as_png() {
    const file = save_box(doc.file, "png", {filters: [{name: "Portable Network Graphics ", extensions: ["png"]}]});
    if (file) doc.export_as_png(file);
}

function export_as_apng() {
    const file = save_box(doc.file, "png", {filters: [{name: "Animated Portable Network Graphics ", extensions: ["png"]}]});
    if (file) doc.export_as_apng(file);
}

function export_as_ansimation() {
    const file = save_box(doc.file, "ans", {filters: [{name: "ANSImation", extensions: ["ans"]}]});
    if (file) doc.export_as_ansimation(file);
}

function hourly_save() {
    if (doc.connection && !doc.connection.connected) return;
    const file = (doc.connection) ? `${doc.connection.server}.ans` : (doc.file ? doc.file : "Untitled.ans");
    const timestamped_file = hourly_saver.filename(backup_folder, file);
    doc.save_backup(timestamped_file);
    hourly_saver.keep_if_changes(timestamped_file);
}

function use_backup(value) {
    if (value) {
        hourly_saver = new HourlySaver();
        hourly_saver.start();
        hourly_saver.on("save", hourly_save);
    } else if (hourly_saver) {
        hourly_saver.stop();
    }
}

on("new_document", (event, opts) => doc.new_document(opts));
on("revert_to_last_save", (event, opts) => doc.open(doc.file));
on("show_file_in_folder", (event, opts) => electron.shell.showItemInFolder(doc.file));
on("duplicate", (event, opts) => send("new_document", {columns: doc.columns, rows: doc.rows, data: doc.data, palette: doc.palette, font_name: doc.font_name, use_9px_font: doc.use_9px_font, ice_colors: doc.ice_colors}));
on("process_save", (event, {method, destroy_when_done, ignore_controlcharacters}) => process_save(method, destroy_when_done, ignore_controlcharacters));
on("save", (event, opts) => {
    if (doc.connection) {
        process_save('save_as');
    } else {
        process_save('save');
    }
});
on("save_as", (event, opts) => process_save('save_as'));
on("open_file_extracted", (event, file, columns) => doc.open(file, columns));
on("save_without_sauce", (event, opts) => process_save('save_without_sauce'));
on("share_online", (event, opts) => share_online());
on("open_file", (event, file, columns) => doc.open(file, columns));
on("check_before_closing", (event) => check_before_closing());
on("export_as_utf8", (event) => export_as_utf8());
on("export_as_png", (event) => export_as_png());
on("export_as_apng", (event) => export_as_apng());
on("export_as_ansimation", (event) => export_as_ansimation());
on("remove_ice_colors", (event) => send("new_document", remove_ice_colors(doc)));
on("connect_to_server", (event, {server, pass}) => doc.connect_to_server(server, pass));
on("backup_folder", (event, folder) => backup_folder = folder);
on("use_backup", (event, value) => use_backup(value));
on("show_layers_panel", (event, visible) => {
    layers_panel.show_layers_panel(visible);
    send("set_pref", {key: "layers_panel_visible", value: visible});
});
on("layers_panel_visible", (event, visible) => layers_panel.show_layers_panel(visible));
on("anim_panel_dock", (event, state) => animation_panel.apply_dock_state(state));
on("font_open_picker", () => font_panel.open_picker());
on("layer_add", () => doc.add_layer());
on("layer_duplicate", () => doc.duplicate_layer());
on("layer_delete", () => { if (doc.layers && doc.layers.length > 1) doc.delete_layer(doc.active_layer); });
on("layer_move_up", () => doc.move_layer_up(doc.active_layer));
on("layer_move_down", () => doc.move_layer_down(doc.active_layer));
on("layer_merge_down", () => doc.merge_layer_down(doc.active_layer));
on("layer_merge_all", () => { if (doc.layers && doc.layers.length > 1) doc.merge_all_layers(); });
on("toggle_animation_mode", () => {
    if (doc.animation_mode) doc.disable_animation_mode();
    else doc.enable_animation_mode();
});
