const libtextmode = require("../libtextmode/libtextmode");
const {on, send, send_sync} = require("../senders");
const events = require("events");
const chat = require("./ui/chat");
const path = require("path");;
let doc, render;
let active_layer = 0;
let _current_frame = 0;
let _opening = false;
let _is_playing = false;
let _playback_timer = null;
let _stream_playing = false;
let _stream_timer = null;
let _stream_bytes = null;
let _stream_pos = 0;
let _stream_parser = null;
let _stream_bytes_per_tick = 200;
let _stream_display_data = null;
const actions =  {CONNECTED: 0, REFUSED: 1, JOIN: 2, LEAVE: 3, CURSOR: 4, SELECTION: 5, RESIZE_SELECTION: 6, OPERATION: 7, HIDE_CURSOR: 8, DRAW: 9, CHAT: 10, STATUS: 11, SAUCE: 12, ICE_COLORS: 13, USE_9PX_FONT: 14, CHANGE_FONT: 15, SET_CANVAS_SIZE: 16, PASTE_AS_SELECTION: 17, ROTATE: 18, FLIP_X: 19, FLIP_Y: 20, SET_BG: 21, FRAME_DRAW: 22, FRAME_ADD: 23, FRAME_DELETE: 24, FRAME_MOVE: 25, FRAME_META: 26, FRAME_CLONE: 27};
const statuses = {ACTIVE: 0, IDLE: 1, AWAY: 2, WEB: 3};
const modes = {EDITING: 0, SELECTION: 1, OPERATION: 2};
let nick, group;
let connection;
const SIXTEEN_COLORS_API_KEY = "mirebitqv2ualog65ifv2p1a5076soh9";
let retention = "8035200";
const undo_types = {INDIVIDUAL: 0, RESIZE: 1, INSERT_ROW: 2, DELETE_ROW: 3, INSERT_COLUMN: 4, DELETE_COLUMN: 5, SCROLL_CANVAS_UP: 6, SCROLL_CANVAS_DOWN: 7, SCROLL_CANVAS_LEFT: 8, SCROLL_CANVAS_RIGHT: 9};

on("nick", (event, value) => nick = value);
on("group", (event, value) => group = value);
on("retention", (event, value) => retention = value);

class NetworkCursor {
    draw() {
        const {font} = render;
        this.ctx.globalCompositeOperation = "source-over";
        this.ctx.drawImage(render.ice_color_collection[Math.floor(this.y / render.maximum_rows)], this.x * font.width, (this.y % render.maximum_rows) * font.height, font.width, font.height, 0, 0, font.width, font.height);
        this.ctx.globalCompositeOperation = "difference";
        font.draw_cursor(this.ctx, 0, font.height - 2);
        this.ctx.clearRect(0, 0, this.canvas.width, font.height - 2);
    }

    reorientate_selection() {
        const [sx, dx] = (this.selection.dx < this.selection.sx) ? [this.selection.dx, this.selection.sx] : [this.selection.sx, this.selection.dx];
        const [sy, dy] = (this.selection.dy < this.selection.sy) ? [this.selection.dy, this.selection.sy] : [this.selection.sy, this.selection.dy];
        return {sx, sy, dx, dy};
    }

    move_to(x, y) {
        if (this.hidden) this.show();
        this.x = x;
        this.y = y;
        switch (this.mode) {
            case modes.EDITING:
                this.canvas.style.left = `${x * render.font.width}px`;
                this.canvas.style.top = `${y * render.font.height}px`;
                this.draw();
                break;
            case modes.SELECTION:
                this.selection.dx = x;
                this.selection.dy = y;
                const {sx, sy, dx, dy} = this.reorientate_selection();
                this.canvas.style.left = `${sx * render.font.width}px`;
                this.canvas.style.top = `${sy * render.font.height}px`;
                this.canvas.style.width = `${(dx - sx + 1) * render.font.width}px`;
                this.canvas.style.height = `${(dy - sy + 1) * render.font.height}px`;
                break;
            case modes.OPERATION:
                this.canvas.style.left = `${x * render.font.width}px`;
                this.canvas.style.top = `${y * render.font.height}px`;
                break;
        }
    }

    resize_cursor() {
        if (this.mode == modes.OPERATION) {
            this.set_operation_mode(this.operation_blocks);
        } else {
            this.draw();
        }
    }

    constructor() {
        this.mode = modes.EDITING;
        this.canvas = document.createElement("canvas");
        if (render) {
            this.canvas.width = render.font.width;
            this.canvas.height = render.font.height;
        }
        this.canvas.classList.add("ghosted");
        this.ctx = this.canvas.getContext("2d");
        this.x = 0;
        this.y = 0;
        this.selection = {sx: 0, sy: 0, dx: 0, dy: 0};
        this.hidden = true;
    }

    start_editing_mode() {
        this.canvas.classList.remove("selection");
        this.mode = modes.EDITING;
        this.canvas.width = render.font.width;
        this.canvas.height = render.font.height;
        this.canvas.style.width = `${this.canvas.width}px`;
        this.canvas.style.height = `${this.canvas.height}px`;
    }

    start_selection_mode() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.selection = {sx: this.x, sy: this.y, dx: 0, dy: 0};
        this.canvas.classList.add("selection");
        this.mode = modes.SELECTION;
    }

    set_operation_mode(blocks) {
        if (this.mode != modes.SELECTION) this.canvas.classList.add("selection");
        this.canvas.width = blocks.columns * render.font.width;
        this.canvas.height = blocks.rows * render.font.height;
        this.canvas.style.width = `${this.canvas.width}px`;
        this.canvas.style.height = `${this.canvas.height}px`;
        this.ctx.drawImage(libtextmode.render_blocks(blocks, render.font, doc.c64_background), 0, 0);
        this.operation_blocks = blocks;
        this.mode = modes.OPERATION;
    }

    start_operation_mode() {
        const {sx, sy, dx, dy} = this.reorientate_selection();
        this.set_operation_mode(libtextmode.get_blocks(doc, sx, sy, dx, dy));
    }

    paste_as_selection(blocks) {
        this.set_operation_mode(blocks);
    }

    show() {
        document.getElementById("editing_layer").appendChild(this.canvas);
        this.hidden = false;
        this.draw();
    }

    hide() {
        if (!this.hidden) {
            document.getElementById("editing_layer").removeChild(this.canvas);
            this.hidden = true;
        }
    }

    flip_x() {
        libtextmode.flip_x(this.operation_blocks);
        this.set_operation_mode(this.operation_blocks);
    }

    flip_y() {
        libtextmode.flip_y(this.operation_blocks);
        this.set_operation_mode(this.operation_blocks);
    }

    rotate() {
        libtextmode.rotate(this.operation_blocks);
        this.set_operation_mode(this.operation_blocks);
    }
}

class Connection extends events.EventEmitter {
    set_status(status) {
        if (this.status != status) {
            this.status = status;
            this.ws.send(JSON.stringify({type: actions.STATUS, data: {id: this.id, status}}));
        }
    }

    stop_away_timers() {
        if (this.idle_timer) clearTimeout(this.idle_timer);
        if (this.away_timer) clearTimeout(this.away_timer);
    }

    start_away_timers() {
        this.stop_away_timers();
        this.idle_timer = setTimeout(() => {
            this.set_status(statuses.IDLE);
            this.away_timer = setTimeout(() => this.set_status(statuses.AWAY), 4 * 60 * 1000);
        }, 1 * 60 * 1000);
    }

    send(type, data ={}) {
        data.id = this.id;
        this.ws.send(JSON.stringify({type, data}));
        if (!this.web && type != actions.CONNECTED) {
            this.set_status(statuses.ACTIVE);
            this.start_away_timers();
        }
    }

    open(pass) {
        this.ws.send(JSON.stringify({type: actions.CONNECTED, data: {nick, group, pass}}));
    }

    disconnected()  {
        this.stop_away_timers();
        this.connected = false;
        for (const id of Object.keys(this.users)) this.leave(id, false);
        this.emit("disconnected");
    }

    join(id, nick, group, status, show_join = true) {
        if (id == this.id || nick == undefined) {
            this.users[id] = {nick, group, status};
        } else {
            this.users[id] = {nick, group, status, cursor: new NetworkCursor()};
        }
        chat.join(id, nick, group, status, show_join);
    }

    leave(id, show_leave = true) {
        const user = this.users[id];
        if (user) {
            if (user.cursor) user.cursor.hide();
            chat.leave(id, show_leave);
            delete this.users[id];
        }
    }

    message(message) {
        const {type, data} = message;
        if (!this.ready) {
            if (type == actions.CONNECTED) {
                this.connected = true;
                this.id = data.id;
                this.status = data.status;
                this.users = {};
                chat.welcome(data.doc.comments, data.chat_history);
                for (const user of data.users) this.join(user.id, user.nick, user.group, user.status, false);
                this.join(data.id, nick, group, data.status);
                this.ready = true;
                let connected_doc = libtextmode.uncompress(data.doc);
                try {
                    if (data.animation) {
                        this.animation_server = true;
                        const frames = data.animation.frames.map(f => {
                            const cell_doc = libtextmode.uncompress(f.doc);
                            return {
                                delay_ms: f.delay_ms,
                                reveal: f.reveal || "inchworm",
                                scene_break: f.scene_break,
                                layers: [{name: "Background", visible: true, locked: false, opacity: 1.0, blend_mode: "normal", offset_x: 0, offset_y: 0, data: cell_doc.data}],
                            };
                        });
                        connected_doc.animation = {fps: data.animation.fps, frames};
                        connected_doc.layers = frames[0].layers;
                    } else {
                        this.animation_server = false;
                        connected_doc = libtextmode.new_document(connected_doc);
                    }
                } catch (e) {
                    console.error("Error building animation doc from server:", e);
                    this.animation_server = false;
                }
                this.emit("connected", connected_doc);
                for (const message of this.queued_messages) this.message(message);
                chat.show();
                this.ws.addEventListener("close", () => this.disconnected());
            } else if (type == actions.REFUSED) {
                this.emit("refused");
            } else {
                this.queued_messages.push(message);
            }
        } else {
            const user = this.users[data.id];
            switch (type) {
                case actions.JOIN:
                    this.join(data.id, data.nick, data.group, data.status);
                    break;
                case actions.LEAVE:
                    this.leave(data.id);
                    break;
                case actions.CURSOR:
                    if (user && user.cursor) {
                        if (user.cursor.mode != modes.EDITING) user.cursor.start_editing_mode();
                        user.cursor.move_to(data.x, data.y);
                    }
                    break;
                case actions.SELECTION:
                    if (user && user.cursor) {
                        if (user.cursor.mode != modes.SELECTION) user.cursor.start_selection_mode();
                        user.cursor.move_to(data.x, data.y);
                    }
                    break;
                case actions.OPERATION:
                    if (user && user.cursor) {
                        if (user.cursor.mode != modes.OPERATION) user.cursor.start_operation_mode();
                        user.cursor.move_to(data.x, data.y);
                    }
                    break;
                case actions.HIDE_CURSOR:
                    if (user && user.cursor) user.cursor.hide();
                    break;
                case actions.DRAW:
                    doc.data[data.y * doc.columns + data.x] = Object.assign(data.block);
                    libtextmode.render_at(render, data.x, data.y, data.block, doc.c64_background);
                    if (user) this.users[data.id].last_row = data.y;
                    break;
                case actions.FRAME_DRAW: {
                    if (!doc.animation) break;
                    const anim_frame = doc.animation.frames[data.frame_idx];
                    if (anim_frame && anim_frame.layers[0]) {
                        const idx = data.y * doc.columns + data.x;
                        anim_frame.layers[0].data[idx] = Object.assign(data.block);
                        if (data.frame_idx === _current_frame) {
                            doc.data[idx] = data.block;
                            libtextmode.render_at(render, data.x, data.y, data.block, doc.c64_background);
                        }
                        if (user) this.users[data.id].last_row = data.y;
                    }
                    break;
                }
                case actions.FRAME_ADD:
                    this.emit("remote_frame_added", data.after_idx, data.scene_break);
                    break;
                case actions.FRAME_DELETE:
                    this.emit("remote_frame_deleted", data.frame_idx);
                    break;
                case actions.FRAME_MOVE:
                    this.emit("remote_frame_moved", data.from, data.drop_before);
                    break;
                case actions.FRAME_META:
                    this.emit("remote_frame_meta", data.frame_idx, {delay_ms: data.delay_ms, reveal: data.reveal, scene_break: data.scene_break});
                    break;
                case actions.FRAME_CLONE:
                    this.emit("remote_frame_cloned", data.after_idx, data.delay_ms, data.frame_doc);
                    break;
                case actions.CHAT:
                    if (user) chat.chat(data.id, data.nick, data.group, data.text, data.time);
                    break;
                case actions.STATUS:
                    if (user) chat.status(data.id, data.status);
                    break;
                case actions.SAUCE:
                    this.emit("sauce", data.title, data.group, data.author, data.comments);
                    chat.sauce(data.id);
                    break;
                case actions.ICE_COLORS:
                    this.emit("ice_colors", data.value);
                    chat.ice_colors(data.id, data.value);
                    break;
                case actions.USE_9PX_FONT:
                    this.emit("use_9px_font", data.value);
                    chat.use_9px_font(data.id, data.value);
                    break;
                case actions.CHANGE_FONT:
                    this.emit("change_font", data.font_name);
                    chat.change_font(data.id, data.font_name);
                    break;
                case actions.SET_CANVAS_SIZE:
                    this.emit("set_canvas_size", data.columns, data.rows);
                    chat.set_canvas_size(data.id, data.columns, data.rows);
                    break;
                case actions.PASTE_AS_SELECTION:
                    if (user && user.cursor) user.cursor.paste_as_selection(data.blocks);
                    break;
                case actions.ROTATE:
                    if (user && user.cursor) user.cursor.rotate();
                    break;
                case actions.FLIP_X:
                    if (user && user.cursor) user.cursor.flip_x();
                    break;
                case actions.FLIP_Y:
                    if (user && user.cursor) user.cursor.flip_y();
                    break;
                case actions.SET_BG:
                    this.emit("set_bg", data.value);
                    break;
            }
        }
    }

    cursor(x, y) {this.send(actions.CURSOR, {x, y});}
    selection(x, y) {this.send(actions.SELECTION, {x, y});}
    operation(x, y) {this.send(actions.OPERATION, {x, y});}
    hide_cursor() {this.send(actions.HIDE_CURSOR);}
    draw(x, y, block) {
        if (this.animation_server) {
            this.send(actions.FRAME_DRAW, {x, y, block, frame_idx: _current_frame});
        } else {
            this.send(actions.DRAW, {x, y, block});
        }
    }
    frame_add(after_idx, scene_break) {this.send(actions.FRAME_ADD, {after_idx, scene_break});}
    frame_delete(frame_idx) {this.send(actions.FRAME_DELETE, {frame_idx});}
    frame_move(from, drop_before) {this.send(actions.FRAME_MOVE, {from, drop_before});}
    frame_meta(frame_idx, meta) {this.send(actions.FRAME_META, {...meta, frame_idx});}
    frame_clone(after_idx, delay_ms, frame_doc) {this.send(actions.FRAME_CLONE, {after_idx, delay_ms, frame_doc});}
    sauce(title, author, group, comments) {this.send(actions.SAUCE, {title, author, group, comments});}
    ice_colors(value) {this.send(actions.ICE_COLORS, {value});}
    use_9px_font(value) {this.send(actions.USE_9PX_FONT, {value});}
    change_font(font_name) {this.send(actions.CHANGE_FONT, {font_name});}
    set_canvas_size(columns, rows) {this.send(actions.SET_CANVAS_SIZE, {columns, rows});}
    paste_as_selection(blocks) {this.send(actions.PASTE_AS_SELECTION, {blocks});}
    rotate() {this.send(actions.ROTATE);}
    flip_x() {this.send(actions.FLIP_X);}
    flip_y() {this.send(actions.FLIP_Y);}
    chat(text) {
        this.send(actions.CHAT, {nick, group, text});
        chat.chat(this.id, nick, group, text, Date.now());
    }
    resize_cursors() {
        for (const id of Object.keys(this.users)) {
            if (this.users[id].cursor) this.users[id].cursor.resize_cursor();
        }
    }
    set_bg(value) {this.send(actions.SET_BG, {value});}

    constructor(server, pass, web = false) {
        super();
        chat.removeAllListeners("goto_user");
        this.connected = false;
        this.animation_server = false;
        this.server = server;
        this.pass = pass;
        chat.on("goto_user", (id) => {
            if (id == this.id) {
                this.emit("goto_self");
            } else if (this.users[id] && this.users[id].last_row) {
                this.emit("goto_row", this.users[id].last_row);
            }
        });
        try {
            const {groups} = (/(?<host>[^\/:]+):?(?<port>[\d]*)\/?(?<path>[^\/]*)\/?/).exec(server);
            this.host = groups.host;
            this.port = groups.port;
            this.path = groups.path;;
            if (!this.port) this.port = 8000;
            this.web = web;
            this.queued_messages = [];
            this.ready = false;
            this.ws = new WebSocket(`ws://${encodeURI(groups.host)}:${this.port}/${encodeURI(groups.path)}`);
            this.ws.addEventListener("open", () => this.open(pass));
            this.ws.addEventListener("error", () => this.emit("unable_to_connect"));
            this.ws.addEventListener("message", (resp) => this.message(JSON.parse(resp.data)));
        } catch (err) {
            this.emit("unable_to_connect");
        }
    }
}

class UndoHistory extends events.EventEmitter {
    has_latest_undo_got_this_block(x, y) {
        for (const undo of this.undo_buffer[undo_buffer.length - 1]) {
            if (undo.x == x && undo.y == y) return true;
        }
        return false;
    }

    reset_redos() {
        this.redo_buffer = [];
        send("disable_redo");
    }

    reset_undos() {
        this.undo_buffer = [];
        send("disable_undo");
        this.reset_redos();
    }

    start_chunk(type = undo_types.INDIVIDUAL, data = []) {
        this.reset_redos();
        this.undo_buffer.push({type, data});
        send("enable_undo");
        if (!connection) send("document_changed");
    }

    push_resize() {
        this.start_chunk(undo_types.RESIZE, libtextmode.get_all_blocks(doc));
    }

    undo_individual(undos) {
        const redos = [];
        for (let undo_i = undos.length - 1; undo_i >= 0; undo_i--) {
            const undo = undos[undo_i];
            const i = doc.columns * undo.y + undo.x;
            if (doc.layers.length > 1) {
                const layer_data = doc.layers[active_layer].data;
                const cur = layer_data[i];
                const redo_block = cur !== null && cur !== undefined
                    ? {...Object.assign(cur), x: undo.x, y: undo.y}
                    : {x: undo.x, y: undo.y, code: 32, fg: 7, bg: 0, _was_transparent: true};
                if (undo.cursor) redo_block.cursor = Object.assign(undo.cursor);
                redos.push(redo_block);
                if (undo._was_transparent) {
                    layer_data[i] = null;
                } else {
                    layer_data[i] = {code: undo.code, fg: undo.fg, bg: undo.bg, fg_rgb: undo.fg_rgb, bg_rgb: undo.bg_rgb, fg_idx: undo.fg_idx, bg_idx: undo.bg_idx};
                }
                const composited = libtextmode.composite_cell_at(doc.layers, i, doc.extended_colors);
                doc.data[i] = composited;
                libtextmode.render_at(render, undo.x, undo.y, composited, doc.c64_background);
                if (connection) connection.draw(undo.x, undo.y, composited);
            } else {
                const block = doc.data[i];
                if (undo.cursor) {
                    redos.push({...Object.assign(block), x: undo.x, y: undo.y, cursor: Object.assign(undo.cursor)});
                } else {
                    redos.push({...Object.assign(block), x: undo.x, y: undo.y});
                }
                block.code = undo.code;
                block.fg = undo.fg;
                block.bg = undo.bg;
                block.fg_rgb = undo.fg_rgb;
                block.bg_rgb = undo.bg_rgb;
                block.fg_idx = undo.fg_idx;
                block.bg_idx = undo.bg_idx;
                libtextmode.render_at(render, undo.x, undo.y, block, doc.c64_background);
                if (connection) connection.draw(undo.x, undo.y, block);
            }
            if (undo.cursor) this.emit("move_to", undo.cursor.prev_x, undo.cursor.prev_y);
        }
        this.redo_buffer.push({type: undo_types.INDIVIDUAL, data: redos});
    }

    redo_individual(redos) {
        const undos = [];
        for (let redo_i = redos.length - 1; redo_i >= 0; redo_i--) {
            const redo = redos[redo_i];
            const i = doc.columns * redo.y + redo.x;
            if (doc.layers.length > 1) {
                const layer_data = doc.layers[active_layer].data;
                const cur = layer_data[i];
                const undo_block = cur !== null && cur !== undefined
                    ? {...Object.assign(cur), x: redo.x, y: redo.y}
                    : {x: redo.x, y: redo.y, code: 32, fg: 7, bg: 0, _was_transparent: true};
                if (redo.cursor) undo_block.cursor = Object.assign(redo.cursor);
                undos.push(undo_block);
                if (redo._was_transparent) {
                    layer_data[i] = null;
                } else {
                    layer_data[i] = {code: redo.code, fg: redo.fg, bg: redo.bg, fg_rgb: redo.fg_rgb, bg_rgb: redo.bg_rgb, fg_idx: redo.fg_idx, bg_idx: redo.bg_idx};
                }
                const composited = libtextmode.composite_cell_at(doc.layers, i, doc.extended_colors);
                doc.data[i] = composited;
                libtextmode.render_at(render, redo.x, redo.y, composited, doc.c64_background);
                if (connection) connection.draw(redo.x, redo.y, composited);
            } else {
                const block = doc.data[i];
                if (redo.cursor) {
                    undos.push({...Object.assign(block), x: redo.x, y: redo.y, cursor: Object.assign(redo.cursor)});
                } else {
                    undos.push({...Object.assign(block), x: redo.x, y: redo.y});
                }
                block.code = redo.code;
                block.fg = redo.fg;
                block.bg = redo.bg;
                block.fg_rgb = redo.fg_rgb;
                block.bg_rgb = redo.bg_rgb;
                block.fg_idx = redo.fg_idx;
                block.bg_idx = redo.bg_idx;
                libtextmode.render_at(render, redo.x, redo.y, block, doc.c64_background);
                if (connection) connection.draw(redo.x, redo.y, block);
            }
            if (redo.cursor) this.emit("move_to", redo.cursor.post_x, redo.cursor.post_y);
        }
        this.undo_buffer.push({type: undo_types.INDIVIDUAL, data: undos});
    }

    copy_blocks(blocks) {
        doc.columns = blocks.columns;
        doc.rows = blocks.rows;
        doc.data = new Array(doc.columns * doc.rows);
        for (let i = 0; i < doc.data.length; i++) doc.data[i] = Object.assign(blocks.data[i]);
        if (doc.layers && doc.layers.length === 1) doc.layers[0].data = doc.data;
    }

    undo_resize(blocks) {
        this.redo_buffer.push({type: undo_types.RESIZE, data: libtextmode.get_all_blocks(doc)});
        this.copy_blocks(blocks);
        this.emit("resize");
    }

    redo_resize(blocks) {
        this.undo_buffer.push({type: undo_types.RESIZE, data: libtextmode.get_all_blocks(doc)});
        this.copy_blocks(blocks);
        this.emit("resize");
    }

    push_insert_row(y, blocks) {
        this.start_chunk(undo_types.INSERT_ROW, {y, blocks});
    }

    push_delete_row(y, blocks) {
        this.start_chunk(undo_types.DELETE_ROW, {y, blocks});
    }

    push_insert_column(x, blocks) {
        this.start_chunk(undo_types.INSERT_COLUMN, {x, blocks});
    }

    push_delete_column(x, blocks) {
        this.start_chunk(undo_types.DELETE_COLUMN, {x, blocks});
    }

    push_scroll_canvas_up() {
        this.start_chunk(undo_types.SCROLL_CANVAS_UP);
    }

    push_scroll_canvas_down() {
        this.start_chunk(undo_types.SCROLL_CANVAS_DOWN);
    }

    push_scroll_canvas_left() {
        this.start_chunk(undo_types.SCROLL_CANVAS_LEFT);
    }

    push_scroll_canvas_right() {
        this.start_chunk(undo_types.SCROLL_CANVAS_RIGHT);
    }

    undo_insert_row(data) {
        this.redo_buffer.push({type: undo_types.DELETE_ROW, data: {y: data.y, blocks: libtextmode.delete_row(doc, data.y, data.blocks)}});
        libtextmode.render_delete_row(doc, data.y, render);
    }

    undo_delete_row(data) {
        this.redo_buffer.push({type: undo_types.INSERT_ROW, data: {y: data.y, blocks: libtextmode.insert_row(doc, data.y, data.blocks)}});
        libtextmode.render_insert_row(doc, data.y, render);
    }

    undo_insert_column(data) {
        this.redo_buffer.push({type: undo_types.DELETE_COLUMN, data: {x: data.x, blocks: libtextmode.delete_column(doc, data.x, data.blocks)}});
        libtextmode.render_delete_column(doc, data.x, render);
    }

    undo_delete_column(data) {
        this.redo_buffer.push({type: undo_types.INSERT_COLUMN, data: {x: data.x, blocks: libtextmode.insert_column(doc, data.x, data.blocks)}});
        libtextmode.render_insert_column(doc, data.x, render);
    }

    undo_scroll_canvas_up() {
        libtextmode.scroll_canvas_down(doc);
        this.redo_buffer.push({type: undo_types.SCROLL_CANVAS_DOWN, data: []});
        libtextmode.render_scroll_canvas_down(doc, render);
    }

    undo_scroll_canvas_down() {
        libtextmode.scroll_canvas_up(doc);
        this.redo_buffer.push({type: undo_types.SCROLL_CANVAS_UP, data: []});
        libtextmode.render_scroll_canvas_up(doc, render);
    }

    undo_scroll_canvas_left() {
        libtextmode.scroll_canvas_right(doc);
        this.redo_buffer.push({type: undo_types.SCROLL_CANVAS_RIGHT, data: []});
        libtextmode.render_scroll_canvas_right(doc, render);
    }

    undo_scroll_canvas_right() {
        libtextmode.scroll_canvas_left(doc);
        this.redo_buffer.push({type: undo_types.SCROLL_CANVAS_LEFT, data: []});
        libtextmode.render_scroll_canvas_left(doc, render);
    }

    redo_scroll_canvas_up() {
        libtextmode.scroll_canvas_down(doc);
        this.undo_buffer.push({type: undo_types.SCROLL_CANVAS_DOWN, data: []});
        libtextmode.render_scroll_canvas_down(doc, render);
    }

    redo_scroll_canvas_down() {
        libtextmode.scroll_canvas_up(doc);
        this.undo_buffer.push({type: undo_types.SCROLL_CANVAS_UP, data: []});
        libtextmode.render_scroll_canvas_up(doc, render);
    }

    redo_scroll_canvas_left() {
        libtextmode.scroll_canvas_right(doc);
        this.undo_buffer.push({type: undo_types.SCROLL_CANVAS_RIGHT, data: []});
        libtextmode.render_scroll_canvas_right(doc, render);
    }

    redo_scroll_canvas_right() {
        libtextmode.scroll_canvas_left(doc);
        this.undo_buffer.push({type: undo_types.SCROLL_CANVAS_LEFT, data: []});
        libtextmode.render_scroll_canvas_left(doc, render);
    }

    redo_insert_row(data) {
        this.undo_buffer.push({type: undo_types.DELETE_ROW, data: {y: data.y, blocks: libtextmode.delete_row(doc, data.y, data.blocks)}});
        libtextmode.render_delete_row(doc, data.y, render);
    }

    redo_delete_row(data) {
        this.undo_buffer.push({type: undo_types.INSERT_ROW, data: {y: data.y, blocks: libtextmode.insert_row(doc, data.y, data.blocks)}});
        libtextmode.render_insert_row(doc, data.y, render);
    }

    redo_insert_column(data) {
        this.undo_buffer.push({type: undo_types.DELETE_COLUMN, data: {x: data.x, blocks: libtextmode.delete_column(doc, data.x, data.blocks)}});
        libtextmode.render_delete_column(doc, data.x, render);
    }

    redo_delete_column(data) {
        this.undo_buffer.push({type: undo_types.INSERT_COLUMN, data: {x: data.x, blocks: libtextmode.insert_column(doc, data.x, data.blocks)}});
        libtextmode.render_insert_column(doc, data.x, render);
    }

    undo() {
        if (this.undo_buffer.length) {
            const undo = this.undo_buffer.pop();
            switch(undo.type) {
                case undo_types.INDIVIDUAL: this.undo_individual(undo.data); break;
                case undo_types.RESIZE: this.undo_resize(undo.data); break;
                case undo_types.INSERT_ROW: this.undo_insert_row(undo.data); break;
                case undo_types.DELETE_ROW: this.undo_delete_row(undo.data); break;
                case undo_types.INSERT_COLUMN: this.undo_insert_column(undo.data); break;
                case undo_types.DELETE_COLUMN: this.undo_delete_column(undo.data); break;
                case undo_types.SCROLL_CANVAS_UP: this.undo_scroll_canvas_up(); break;
                case undo_types.SCROLL_CANVAS_DOWN: this.undo_scroll_canvas_down(); break;
                case undo_types.SCROLL_CANVAS_LEFT: this.undo_scroll_canvas_left(); break;
                case undo_types.SCROLL_CANVAS_RIGHT: this.undo_scroll_canvas_right(); break;
            }
            send("enable_redo");
            if (this.undo_buffer.length == 0) send("disable_undo");
        }
    }

    redo() {
        if (this.redo_buffer.length) {
            const redo = this.redo_buffer.pop();
            switch(redo.type) {
                case undo_types.INDIVIDUAL: this.redo_individual(redo.data); break;
                case undo_types.RESIZE: this.redo_resize(redo.data); break;
                case undo_types.INSERT_ROW: this.redo_insert_row(redo.data); break;
                case undo_types.DELETE_ROW: this.redo_delete_row(redo.data); break;
                case undo_types.INSERT_COLUMN: this.redo_insert_column(redo.data); break;
                case undo_types.DELETE_COLUMN: this.redo_delete_column(redo.data); break;
                case undo_types.SCROLL_CANVAS_UP: this.redo_scroll_canvas_up(); break;
                case undo_types.SCROLL_CANVAS_DOWN: this.redo_scroll_canvas_down(); break;
                case undo_types.SCROLL_CANVAS_LEFT: this.redo_scroll_canvas_left(); break;
                case undo_types.SCROLL_CANVAS_RIGHT: this.redo_scroll_canvas_right(); break;
            }
            send("enable_undo");
            if (this.redo_buffer.length == 0) send("disable_redo");
        }
    }

    push(x, y, block, cursor) {
        if (cursor) {
            this.undo_buffer[this.undo_buffer.length - 1].data.push({x, y, ...Object.assign(block), cursor: Object.assign(cursor)});
        } else {
            this.undo_buffer[this.undo_buffer.length - 1].data.push({x, y, ...Object.assign(block)});
        }
    }

    constructor(undo_move_to) {
        super();
        this.undo_move_to = undo_move_to;
        on("undo", (event) => this.undo());
        on("redo", (event) => this.redo());
        this.undo_buffer = [];
        this.redo_buffer = [];
    }
}

class TextModeDoc extends events.EventEmitter {
    async start_rendering() {
        const big_data = (doc.data.length > 80 * 1000);
        if (big_data) this.emit("start_rendering");
        render = await libtextmode.render_split(doc);
        if (big_data) this.emit("end_rendering");
        if (connection) connection.resize_cursors();
        this.emit("render");
    }

    ready() {
        if (!this.init) {
            this.emit("ready");
            this.init = true;
        }
    }

    async new_document({columns, rows, title, author, group, date, palette, font_name, use_9px_font, ice_colors, extended_colors, comments, data}) {
        this.stop_playback();
        this.stop_stream_playback();
        doc = libtextmode.new_document({columns, rows, title, author, group, date, palette, font_name, use_9px_font, ice_colors, extended_colors, comments, data});
        doc.animation = null;
        active_layer = 0;
        _current_frame = 0;
        await this.start_rendering();
        this.emit("new_document");
        this.ready();
    }

    connect_to_server(server, pass) {
        this.emit("connecting");
        connection = new Connection(server, pass);
        connection.on("connected", async (remote_doc) => {
            try {
                this.emit("connected");
                doc = remote_doc;
                _current_frame = 0;
                active_layer = 0;
                await this.start_rendering();
                this.emit("new_document");
            } catch (e) {
                console.error("Error during server connection setup:", e);
            } finally {
                this.ready();
            }
        });
        connection.on("refused", () => this.emit("refused"));
        connection.on("disconnected", () => this.emit("disconnected"));
        connection.on("unable_to_connect", () => this.emit("unable_to_connect"));
        connection.on("ice_colors", (value) => {
            doc.ice_colors = value;
            this.emit("ice_colors", doc.ice_colors);
        });
        connection.on("use_9px_font", (value) => {
            doc.use_9px_font = value;
            this.start_rendering().then(() => this.emit("use_9px_font", doc.use_9px_font));
        });
        connection.on("change_font", (font_name) => {
            doc.font_name = font_name;
            if (font_name == "C64 PETSCII unshifted" || font_name == "C64 PETSCII shifted") {
                if (libtextmode.has_ansi_palette(doc.palette)) {
                    doc.palette = libtextmode.c64;
                    this.emit("update_swatches");
                }
            } else {
                if (libtextmode.has_c64_palette(doc.palette)) {
                    doc.palette = libtextmode.ega;
                    this.emit("update_swatches");
                }
            }
            this.start_rendering().then(() => this.emit("change_font", doc.font_name));
        });
        connection.on("sauce", (title, author, group, comments) => {
            doc.title = title;
            doc.author = author;
            doc.group = group;
            doc.comments = comments;
            send("update_sauce", {title, author, group, comments});
        });
        connection.on("set_canvas_size", (columns, rows) => {
            this.undo_history.reset_undos();
            libtextmode.resize_canvas(doc, columns, rows);
            document.getElementById("drawing_grid").classList.add("hidden");
            send("uncheck_all_guides");
            this.start_rendering();
        });
        connection.on("goto_row", (line_no) => this.emit("goto_row", line_no));
        connection.on("goto_self", (line_no) => this.emit("goto_self"));
        connection.on("set_bg", (value) => this.emit("set_bg", value));
        connection.on("remote_frame_added", (after_idx, scene_break) => {
            if (!doc.animation) return;
            const layer_size = doc.columns * doc.rows;
            const bg_layer = libtextmode.make_layer("Background", doc.columns, doc.rows);
            bg_layer.data = bg_layer.data.map(() => ({fg: 7, bg: 0, code: 32}));
            doc.animation.frames.splice(after_idx + 1, 0, {layers: [bg_layer], delay_ms: 0, scene_break: !!scene_break});
            if (_current_frame > after_idx) _current_frame++;
            this.emit("animation_changed");
        });
        connection.on("remote_frame_deleted", (frame_idx) => {
            if (!doc.animation || doc.animation.frames.length <= 1) return;
            doc.animation.frames.splice(frame_idx, 1);
            if (_current_frame >= frame_idx) {
                const new_idx = Math.min(_current_frame, doc.animation.frames.length - 1);
                _current_frame = -1;
                this.goto_frame(new_idx);
            }
            this.emit("animation_changed");
        });
        connection.on("remote_frame_moved", (from, drop_before) => {
            if (!doc.animation) return;
            const frames = doc.animation.frames;
            const was_current = _current_frame;
            const [frame] = frames.splice(from, 1);
            const insert_at = drop_before > from ? drop_before - 1 : drop_before;
            frames.splice(insert_at, 0, frame);
            if (was_current === from) {
                _current_frame = insert_at;
            } else if (from < was_current && insert_at >= was_current) {
                _current_frame--;
            } else if (from > was_current && insert_at <= was_current) {
                _current_frame++;
            }
            this.emit("animation_changed");
        });
        connection.on("remote_frame_meta", (frame_idx, meta) => {
            if (!doc.animation) return;
            const frame = doc.animation.frames[frame_idx];
            if (!frame) return;
            if (meta.delay_ms !== undefined) frame.delay_ms = Math.max(0, meta.delay_ms);
            if (meta.reveal !== undefined) frame.reveal = meta.reveal;
            if (meta.scene_break !== undefined && frame_idx > 0) frame.scene_break = !!meta.scene_break;
            this.emit("animation_changed");
        });
        connection.on("remote_frame_cloned", (after_idx, delay_ms, frame_doc) => {
            if (!doc.animation) return;
            const cell_doc = libtextmode.uncompress(frame_doc);
            const bg_layer = libtextmode.make_layer("Background", doc.columns, doc.rows);
            bg_layer.data = cell_doc.data;
            doc.animation.frames.splice(after_idx + 1, 0, {layers: [bg_layer], delay_ms: delay_ms || 0, scene_break: false});
            if (_current_frame > after_idx) _current_frame++;
            this.emit("animation_changed");
        });
    }

    get connection() {return connection;}
    get render() {return render;}
    get font() {return render.font;}
    get font_bytes() {return render.font.bitmask;}
    get font_height() {return render.font.height;}
    get columns() {return doc.columns;}
    get rows() {return doc.rows;}
    get title() {return doc.title;}
    get author() {return doc.author;}
    get group() {return doc.group;}
    get date() {return doc.date;}
    get comments() {return doc.comments;}
    get palette() {return doc.palette;}
    get font_name() {return doc.font_name;}
    get ice_colors() {return doc.ice_colors;}
    get extended_colors() {return doc.extended_colors;}
    get xterm_base16() {return doc.xterm_base16;}
    get use_9px_font() {return doc.use_9px_font;}
    get data() { return doc?.data; }
    get composite() { return doc ? doc.data : null; }
    get is_layered() { return doc && doc.layers && doc.layers.length > 1; }
    get active_layer() { return active_layer; }
    get layers() { return doc ? doc.layers : null; }
    get animation() { return doc ? doc.animation : null; }
    get animation_mode() { return !!(doc && doc.animation); }
    get current_frame() { return _current_frame; }
    get frame_count() { return doc && doc.animation ? doc.animation.frames.length : 0; }
    get animation_fps() { return doc && doc.animation ? doc.animation.fps : 8; }
    get is_playing() { return _is_playing; }
    get c64_background() {return doc.c64_background;}
    set c64_background(value) {doc.c64_background = value;}

    set_sauce(title, author, group, comments) {
        doc.title = title;
        doc.author = author;
        doc.group = group;
        doc.comments = comments;
        send("update_sauce", {title, author, group, comments});
        if (connection) connection.sauce(doc.title, doc.author, doc.group, doc.comments);
    }

    set font_name(font_name) {
        doc.font_name = font_name;
        doc.font_bytes = undefined;
        if (font_name == "C64 PETSCII unshifted" || font_name == "C64 PETSCII shifted") {
            if (libtextmode.has_ansi_palette(doc.palette)) {
                doc.palette = libtextmode.c64;
                this.emit("update_swatches");
            }
        } else {
            if (libtextmode.has_c64_palette(doc.palette)) {
                doc.palette = libtextmode.ega;
                this.emit("update_swatches");
            }
        }
        this.start_rendering().then(() => this.emit("change_font", doc.font_name));
        if (connection) connection.change_font(doc.font_name);
    }

    set use_9px_font(value) {
        doc.use_9px_font = value;
        this.start_rendering().then(() => this.emit("use_9px_font", doc.use_9px_font));
        if (connection) connection.use_9px_font(doc.use_9px_font);
    }

    set ice_colors(value) {
        doc.ice_colors = value;
        this.emit("ice_colors", doc.ice_colors);
        if (connection) connection.ice_colors(doc.ice_colors);
    }

    set extended_colors(value) {
        doc.extended_colors = value;
        if (render) render.extended_colors = value;
        this.start_rendering().then(() => this.emit("extended_colors", doc.extended_colors));
    }

    set xterm_base16(value) {
        doc.xterm_base16 = value;
        if (render) render.xterm_base16 = value;
        this.start_rendering().then(() => this.emit("xterm_base16", doc.xterm_base16));
    }

    at(x, y) {
        if (x < 0 || x >= doc.columns || y < 0 || y >= doc.rows) return;
        return doc.data[y * doc.columns + x];
    }

    get_blocks(sx, sy, dx, dy, opts) {
        if (doc.layers && doc.layers.length > 1) {
            const layer_doc = Object.assign({}, doc, {data: doc.layers[active_layer].data});
            return libtextmode.get_blocks(layer_doc, sx, sy, dx, dy, opts);
        }
        return libtextmode.get_blocks(doc, sx, sy, dx, dy, opts);
    }

    change_data(x, y, code, fg, bg, prev_cursor, cursor, mirrored = true, {fg_rgb, bg_rgb, fg_idx, bg_idx} = {}) {
        if (x < 0 || x >= doc.columns || y < 0 || y >= doc.rows) return;
        const i = doc.columns * y + x;
        if (doc.layers.length > 1) {
            const layer_data = doc.layers[active_layer].data;
            const prev = layer_data[i];
            const undo_block = prev !== null && prev !== undefined
                ? Object.assign({}, prev)
                : {fg: 7, bg: 0, code: 32, _was_transparent: true};
            if (prev_cursor) {
                this.undo_history.push(x, y, undo_block, {prev_x: prev_cursor.prev_x, prev_y: prev_cursor.prev_y, post_x: cursor.x, post_y: cursor.y});
            } else {
                this.undo_history.push(x, y, undo_block);
            }
            layer_data[i] = {code, fg, bg, fg_rgb, bg_rgb, fg_idx, bg_idx};
            const composited = libtextmode.composite_cell_at(doc.layers, i, doc.extended_colors);
            doc.data[i] = composited;
            libtextmode.render_at(render, x, y, composited, doc.c64_background);
            if (connection) connection.draw(x, y, layer_data[i]);
        } else {
            if (prev_cursor) {
                this.undo_history.push(x, y, doc.data[i], {prev_x: prev_cursor.prev_x, prev_y: prev_cursor.prev_y, post_x: cursor.x, post_y: cursor.y});
            } else {
                this.undo_history.push(x, y, doc.data[i]);
            }
            doc.data[i] = {code, fg, bg, fg_rgb, bg_rgb, fg_idx, bg_idx};
            libtextmode.render_at(render, x, y, doc.data[i], doc.c64_background);
            if (connection) connection.draw(x, y, doc.data[i]);
        }
        if (this.mirror_mode && mirrored) {
            const opposing_x = Math.floor(doc.columns / 2) - (x - Math.ceil(doc.columns / 2)) - 1;
            this.change_data(opposing_x, y, libtextmode.flip_code_x(code), fg, bg, undefined, undefined, false, {fg_rgb, bg_rgb, fg_idx, bg_idx});
        }
    }

    clear_at(x, y, prev_cursor, cursor) {
        this.change_data(x, y, 32, 7, 0, prev_cursor, cursor);
    }

    start_undo() {
        this.undo_history.start_chunk();
    }

    get_half_block(x, y) {
        const text_y = Math.floor(y / 2);
        const is_top = (y % 2 == 0);
        const block = doc.data[doc.columns * text_y + x];
        let upper_block_color = 0, lower_block_color = 0;
        let upper_block_rgb, lower_block_rgb, upper_block_idx, lower_block_idx;
        let left_block_color = 0, right_block_color = 0;
        let left_block_rgb, right_block_rgb, left_block_idx, right_block_idx;
        let is_blocky = false, is_vertically_blocky = false;
        switch (block.code) {
        case 0: case 32: case 255:
            upper_block_color = block.bg; lower_block_color = block.bg; is_blocky = true;
            upper_block_rgb = block.bg_rgb; lower_block_rgb = block.bg_rgb;
            upper_block_idx = block.bg_idx; lower_block_idx = block.bg_idx;
            break;
        case 220: // ▄ lower solid: fg=lower, bg=upper
            upper_block_color = block.bg; lower_block_color = block.fg; is_blocky = true;
            upper_block_rgb = block.bg_rgb; lower_block_rgb = block.fg_rgb;
            upper_block_idx = block.bg_idx; lower_block_idx = block.fg_idx;
            break;
        case 223: // ▀ upper solid: fg=upper, bg=lower
            upper_block_color = block.fg; lower_block_color = block.bg; is_blocky = true;
            upper_block_rgb = block.fg_rgb; lower_block_rgb = block.bg_rgb;
            upper_block_idx = block.fg_idx; lower_block_idx = block.bg_idx;
            break;
        case 219: // █ full: fg=both
            upper_block_color = block.fg; lower_block_color = block.fg; is_blocky = true;
            upper_block_rgb = block.fg_rgb; lower_block_rgb = block.fg_rgb;
            upper_block_idx = block.fg_idx; lower_block_idx = block.fg_idx;
            break;
        case 221:
            left_block_color = block.fg; right_block_color = block.bg; is_vertically_blocky = true;
            left_block_rgb = block.fg_rgb; right_block_rgb = block.bg_rgb;
            left_block_idx = block.fg_idx; right_block_idx = block.bg_idx;
            break;
        case 222:
            left_block_color = block.bg; right_block_color = block.fg; is_vertically_blocky = true;
            left_block_rgb = block.bg_rgb; right_block_rgb = block.fg_rgb;
            left_block_idx = block.bg_idx; right_block_idx = block.fg_idx;
            break;
        default:
            if (block.fg == block.bg) {
                is_blocky = true;
                upper_block_color = block.fg; lower_block_color = block.fg;
                upper_block_rgb = block.fg_rgb; lower_block_rgb = block.fg_rgb;
                upper_block_idx = block.fg_idx; lower_block_idx = block.fg_idx;
            } else {
                is_blocky = false;
            }
        }
        return {x, y, text_y, is_blocky, is_vertically_blocky, upper_block_color, lower_block_color, upper_block_rgb, lower_block_rgb, upper_block_idx, lower_block_idx, left_block_color, right_block_color, left_block_rgb, right_block_rgb, left_block_idx, right_block_idx, is_top, fg: block.fg, bg: block.bg, fg_rgb: block.fg_rgb, bg_rgb: block.bg_rgb, fg_idx: block.fg_idx, bg_idx: block.bg_idx};
    }

    optimize_block(x, y) {
        const block = this.at(x, y);
        if (block.fg_rgb || block.bg_rgb) return;
        if (block.fg == 0) {
            if (block.bg == 0 || block.code == 219) {
                this.change_data(x, y, 32, 7, 0);
            } else {
                switch (block.code) {
                    case 220: this.change_data(x, y, 223, block.bg, block.fg); break;
                    case 223: this.change_data(x, y, 220, block.bg, block.fg); break;
                }
            }
        } else if (block.fg < 8 && block.bg >= 8) {
            const half_block = this.get_half_block(x, y);
            if (half_block.is_blocky) {
                switch (block.code) {
                    case 220: this.change_data(x, y, 223, block.bg, block.fg); break;
                    case 223: this.change_data(x, y, 220, block.bg, block.fg); break;
                }
            } else if (half_block.is_vertically_blocky) {
                switch (block.code) {
                    case 221: this.change_data(x, y, 222, block.bg, block.fg); break;
                    case 222: this.change_data(x, y, 221, block.bg, block.fg); break;
                }
            }
        }
    }

    set_half_block(x, y, col, col_rgb = undefined, col_idx = undefined) {
        if (x < 0 || x >= doc.columns || y < 0 || y >= doc.rows * 2) return;
        const block = this.get_half_block(x, y);
        const same_color = (a, a_rgb, b, b_rgb) =>
            (a_rgb || b_rgb)
                ? (a_rgb && b_rgb && a_rgb.r === b_rgb.r && a_rgb.g === b_rgb.g && a_rgb.b === b_rgb.b)
                : (a === b);
        if (block.is_blocky) {
            if ((block.is_top && same_color(col, col_rgb, block.lower_block_color, block.lower_block_rgb)) ||
                (!block.is_top && same_color(col, col_rgb, block.upper_block_color, block.upper_block_rgb))) {
                this.change_data(x, block.text_y, 219, col, 0, undefined, undefined, true, {fg_rgb: col_rgb, fg_idx: col_idx});
            } else if (block.is_top) {
                this.change_data(x, block.text_y, 223, col, block.lower_block_color, undefined, undefined, true, {fg_rgb: col_rgb, fg_idx: col_idx, bg_rgb: block.lower_block_rgb, bg_idx: block.lower_block_idx});
            } else {
                this.change_data(x, block.text_y, 220, col, block.upper_block_color, undefined, undefined, true, {fg_rgb: col_rgb, fg_idx: col_idx, bg_rgb: block.upper_block_rgb, bg_idx: block.upper_block_idx});
            }
        } else {
            if (block.is_top) {
                this.change_data(x, block.text_y, 223, col, block.bg, undefined, undefined, true, {fg_rgb: col_rgb, fg_idx: col_idx, bg_rgb: block.bg_rgb, bg_idx: block.bg_idx});
            } else {
                this.change_data(x, block.text_y, 220, col, block.bg, undefined, undefined, true, {fg_rgb: col_rgb, fg_idx: col_idx, bg_rgb: block.bg_rgb, bg_idx: block.bg_idx});
            }
        }
        this.optimize_block(block.x, block.text_y);
    }

    resize(columns, rows) {
        if (!connection) {
            this.undo_history.push_resize();
        } else {
            this.undo_history.reset_undos();
        }
        if (doc.layers && doc.layers.length > 1) {
            const old_columns = doc.columns;
            const old_rows = doc.rows;
            const min_rows = Math.min(old_rows, rows);
            const min_cols = Math.min(old_columns, columns);
            for (const layer of doc.layers) {
                const new_data = new Array(columns * rows).fill(null);
                for (let y = 0; y < min_rows; y++) {
                    for (let x = 0; x < min_cols; x++) {
                        new_data[y * columns + x] = layer.data[y * old_columns + x];
                    }
                }
                layer.data = new_data;
            }
            doc.columns = columns;
            doc.rows = rows;
            doc.data = libtextmode.composite_layers(doc.layers, columns, rows, doc.extended_colors);
        } else {
            libtextmode.resize_canvas(doc, columns, rows);
        }
        document.getElementById("drawing_grid").classList.add("hidden");
        send("uncheck_all_guides");
        this.start_rendering();
        if (connection) connection.set_canvas_size(columns, rows);
    }

    count_left(y) {
        for (let x = 0; x < doc.columns; x++) {
            const half_block = this.get_half_block(x, y * 2);
            if (!half_block.is_blocky || half_block.lower_block_color != 0 || half_block.lower_block_color != 0) return x;
        }
        return 0;
    }

    count_right(y) {
        for (let x = 0; x < doc.columns; x++) {
            const half_block = this.get_half_block(doc.columns - 1 - x, y * 2);
            if (!half_block.is_blocky || half_block.lower_block_color != 0 || half_block.lower_block_color != 0) return x;
        }
        return 0;
    }

    left_justify_line(y) {
        const count = this.count_left(y);
        if (count) {
            this.undo_history.start_chunk();
            for (let x = 0; x < doc.columns - count; x++) {
                const block = doc.data[y * doc.columns + x + count];
                this.change_data(x, y, block.code, block.fg, block.bg, undefined, undefined, true, {fg_rgb: block.fg_rgb, bg_rgb: block.bg_rgb, fg_idx: block.fg_idx, bg_idx: block.bg_idx});
            }
            for (let x = doc.columns - count; x < doc.columns; x++) this.change_data(x, y, 32, 7, 0);
        }
    }

    right_justify_line(y) {
        const count = this.count_right(y);
        if (count) {
            this.undo_history.start_chunk();
            for (let x = doc.columns - 1; x > count - 1; x--) {
                const block = doc.data[y * doc.columns + x - count];
                this.change_data(x, y, block.code, block.fg, 0, undefined, undefined, true, {fg_rgb: block.fg_rgb, fg_idx: block.fg_idx});
            }
            for (let x = count - 1; x >= 0; x--) this.change_data(x, y, 32, 7, 0);
        }
    }

    center_line(y) {
        const left = this.count_left(y);
        const right = this.count_right(y);
        if (left || right) {
            this.undo_history.start_chunk();
            const blocks = new Array(doc.columns - right - left);
            for (let i = 0; i < blocks.length; i++) blocks[i] = Object.assign(doc.data[y * doc.columns + left + i]);
            const new_left = Math.floor((left + right) / 2);
            for (let x = 0; x < new_left; x++) this.change_data(x, y, 32, 7, 0);
            for (let x = 0; x < blocks.length; x++) this.change_data(new_left + x, y, blocks[x].code, blocks[x].fg, blocks[x].bg, undefined, undefined, true, {fg_rgb: blocks[x].fg_rgb, bg_rgb: blocks[x].bg_rgb, fg_idx: blocks[x].fg_idx, bg_idx: blocks[x].bg_idx});
            for (let x = 0; x < doc.columns - new_left - blocks.length; x++) this.change_data(new_left + blocks.length + x, y, 32, 7, 0);
        }
    }

    erase_line(y) {
        this.undo_history.start_chunk();
        for (let x = 0; x < doc.columns; x++) this.change_data(x, y, 32, 7, 0);
    }

    erase_to_start_of_line(x, y) {
        this.undo_history.start_chunk();
        for (let dx = 0; dx <= x; dx++) this.change_data(dx, y, 32, 7, 0);
    }

    erase_to_end_of_line(x, y) {
        this.undo_history.start_chunk();
        for (let dx = x; dx < doc.columns; dx++) this.change_data(dx, y, 32, 7, 0);
    }

    erase_column(x) {
        this.undo_history.start_chunk();
        for (let y = 0; y < doc.rows; y++) this.change_data(x, y, 32, 7, 0);
    }

    erase_to_start_of_column(x, y) {
        this.undo_history.start_chunk();
        for (let dy = 0; dy <= y; dy++) this.change_data(x, dy, 32, 7, 0);
    }

    erase_to_end_of_column(x, y) {
        this.undo_history.start_chunk();
        for (let dy = y; dy < doc.rows; dy++) this.change_data(x, dy, 32, 7, 0);
    }

    place(blocks, dx, dy, single_undo) {
        const mid_point = Math.floor(doc.columns / 2);
        const dont_mirror = dx < mid_point && dx + blocks.columns > mid_point;
        if (!single_undo) this.undo_history.start_chunk();
        for (let y = 0; y + dy < doc.rows && y < blocks.rows; y++) {
            for (let x = 0; x + dx < doc.columns && x < blocks.columns; x++) {
                const block = blocks.data[y * blocks.columns + x];
                if (block === null) continue;
                if (!blocks.transparent || block.code != 32 || block.bg != 0) this.change_data(dx + x, dy + y, block.code, block.fg, block.bg, undefined, undefined, !dont_mirror, {fg_rgb: block.fg_rgb, bg_rgb: block.bg_rgb, fg_idx: block.fg_idx, bg_idx: block.bg_idx});
            }
        }
    }

    fill_with_code(sx, sy, dx, dy, code, fg, bg) {
        this.undo_history.start_chunk();
        for (let y = sy; y <= dy; y++) {
            for (let x = sx; x <= dx; x++) {
                this.change_data(x, y, code, fg, bg);
            }
        }
    }

    erase(sx, sy, dx, dy) {
        if (doc.layers && doc.layers.length > 1) {
            this.undo_history.start_chunk();
            const layer_data = doc.layers[active_layer].data;
            for (let y = sy; y <= dy; y++) {
                for (let x = sx; x <= dx; x++) {
                    const i = doc.columns * y + x;
                    const prev = layer_data[i];
                    if (prev === null) continue;
                    this.undo_history.push(x, y, Object.assign({}, prev));
                    layer_data[i] = null;
                    const composited = libtextmode.composite_cell_at(doc.layers, i, doc.extended_colors);
                    doc.data[i] = composited;
                    libtextmode.render_at(render, x, y, composited, doc.c64_background);
                }
            }
            this.start_rendering();
        } else {
            this.fill_with_code(sx, sy, dx, dy, 32, 7, 0);
        }
    }

    fill(sx, sy, dx, dy, col) {
        if (col == 0) {
            this.erase(sx, sy, dx, dy);
        } else {
            this.fill_with_code(sx, sy, dx, dy, 219, col, 0);
        }
    }

    undo() {
        this.undo_history.undo();
    }

    redo() {
        this.undo_history.redo();
    }

    insert_row(y) {
        if (connection) return;
        this.undo_history.push_insert_row(y, libtextmode.insert_row(doc, y));
        libtextmode.render_insert_row(doc, y, render);
    }

    delete_row(y) {
        if (connection) return;
        this.undo_history.push_delete_row(y, libtextmode.delete_row(doc, y));
        libtextmode.render_delete_row(doc, y, render);
    }

    insert_column(x) {
        if (connection) return;
        this.undo_history.push_insert_column(x, libtextmode.insert_column(doc, x));
        libtextmode.render_insert_column(doc, x, render);
    }

    delete_column(x) {
        if (connection) return;
        this.undo_history.push_delete_column(x, libtextmode.delete_column(doc, x));
        libtextmode.render_delete_column(doc, x, render);
    }

    scroll_canvas_up() {
        if (connection) return;
        libtextmode.scroll_canvas_up(doc);
        libtextmode.render_scroll_canvas_up(doc, render);
        this.undo_history.push_scroll_canvas_up();
    }

    scroll_canvas_down() {
        if (connection) return;
        libtextmode.scroll_canvas_down(doc);
        libtextmode.render_scroll_canvas_down(doc, render);
        this.undo_history.push_scroll_canvas_down();
    }

    scroll_canvas_left() {
        if (connection) return;
        libtextmode.scroll_canvas_left(doc);
        libtextmode.render_scroll_canvas_left(doc, render);
        this.undo_history.push_scroll_canvas_left();
    }

    scroll_canvas_right() {
        if (connection) return;
        libtextmode.scroll_canvas_right(doc);
        libtextmode.render_scroll_canvas_right(doc, render);
        this.undo_history.push_scroll_canvas_right();
    }

    _recomposite_all() {
        if (doc.layers.length === 1) {
            doc.data = doc.layers[0].data;
            return;
        }
        const composite = libtextmode.composite_layers(doc.layers, doc.columns, doc.rows, doc.extended_colors);
        for (let i = 0; i < composite.length; i++) doc.data[i] = composite[i];
    }

    set active_layer(idx) {
        if (!doc || !doc.layers || idx < 0 || idx >= doc.layers.length) return;
        active_layer = idx;
        this.undo_history.reset_undos();
        this.emit("layers_changed");
    }

    duplicate_layer() {
        const src = doc.layers[active_layer];
        const copy = {
            name: `${src.name} copy`,
            visible: src.visible,
            locked: src.locked,
            opacity: src.opacity,
            blend_mode: src.blend_mode,
            offset_x: src.offset_x,
            offset_y: src.offset_y,
            data: src.data.map(b => b ? Object.assign({}, b) : null),
        };
        if (doc.layers.length === 1) {
            const detached = new Array(doc.columns * doc.rows);
            for (let i = 0; i < detached.length; i++) detached[i] = Object.assign({}, doc.layers[0].data[i]);
            doc.data = detached;
        }
        doc.layers.splice(active_layer + 1, 0, copy);
        active_layer = active_layer + 1;
        this.undo_history.reset_undos();
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    add_layer(name = null) {
        const layer_name = name || `Layer ${doc.layers.length + 1}`;
        const new_layer = libtextmode.make_layer(layer_name, doc.columns, doc.rows);
        if (doc.layers.length === 1) {
            const composite = new Array(doc.columns * doc.rows);
            for (let i = 0; i < composite.length; i++) composite[i] = Object.assign({}, doc.layers[0].data[i]);
            doc.data = composite;
        }
        doc.layers.push(new_layer);
        active_layer = doc.layers.length - 1;
        this.undo_history.reset_undos();
        this.emit("layers_changed");
    }

    delete_layer(idx) {
        if (!doc.layers || doc.layers.length <= 1) return;
        doc.layers.splice(idx, 1);
        if (active_layer >= doc.layers.length) active_layer = doc.layers.length - 1;
        this.undo_history.reset_undos();
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    move_layer_up(idx) {
        if (!doc.layers || idx >= doc.layers.length - 1) return;
        [doc.layers[idx], doc.layers[idx + 1]] = [doc.layers[idx + 1], doc.layers[idx]];
        if (active_layer === idx) active_layer = idx + 1;
        else if (active_layer === idx + 1) active_layer = idx;
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    move_layer_down(idx) {
        if (!doc.layers || idx <= 0) return;
        [doc.layers[idx - 1], doc.layers[idx]] = [doc.layers[idx], doc.layers[idx - 1]];
        if (active_layer === idx) active_layer = idx - 1;
        else if (active_layer === idx - 1) active_layer = idx;
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    move_layer_to(from, to) {
        if (!doc.layers || from === to || from < 0 || to < 0 || from >= doc.layers.length || to >= doc.layers.length) return;
        doc.layers.splice(to, 0, doc.layers.splice(from, 1)[0]);
        if (active_layer === from) {
            active_layer = to;
        } else if (from < to && active_layer > from && active_layer <= to) {
            active_layer--;
        } else if (from > to && active_layer >= to && active_layer < from) {
            active_layer++;
        }
        this.undo_history.reset_undos();
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    rename_layer(idx, name) {
        if (!doc.layers || idx < 0 || idx >= doc.layers.length) return;
        doc.layers[idx].name = name;
        this.emit("layers_changed");
    }

    set_layer_visible(idx, visible) {
        if (!doc.layers || idx < 0 || idx >= doc.layers.length) return;
        doc.layers[idx].visible = visible;
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    set_layer_locked(idx, locked) {
        if (!doc.layers || idx < 0 || idx >= doc.layers.length) return;
        doc.layers[idx].locked = locked;
        this.emit("layers_changed");
    }

    set_layer_opacity(idx, opacity) {
        if (!doc.layers || idx < 0 || idx >= doc.layers.length) return;
        doc.layers[idx].opacity = Math.max(0, Math.min(1, opacity));
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    set_layer_blend_mode(idx, mode) {
        if (!doc.layers || idx < 0 || idx >= doc.layers.length) return;
        doc.layers[idx].blend_mode = mode;
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    merge_layer_down(idx) {
        if (!doc.layers || idx <= 0) return;
        const top = doc.layers[idx];
        const bot = doc.layers[idx - 1];
        for (let i = 0; i < bot.data.length; i++) {
            const {composite_block} = require("../libtextmode/blend");
            bot.data[i] = composite_block(top.data[i], bot.data[i], top.opacity, top.blend_mode, doc.extended_colors) || {fg: 7, bg: 0, code: 32};
        }
        doc.layers.splice(idx, 1);
        if (active_layer >= doc.layers.length) active_layer = doc.layers.length - 1;
        this.undo_history.reset_undos();
        this._recomposite_all();
        this.start_rendering();
        this.emit("layers_changed");
    }

    merge_all_layers() {
        const merged = libtextmode.composite_layers(doc.layers, doc.columns, doc.rows, doc.extended_colors);
        const bg_layer = libtextmode.make_layer("Background", doc.columns, doc.rows);
        bg_layer.data = merged;
        doc.layers = [bg_layer];
        doc.data = merged;
        active_layer = 0;
        this.undo_history.reset_undos();
        this.start_rendering();
        this.emit("layers_changed");
    }

    flatten() {
        this.merge_all_layers();
    }

    enable_animation_mode() {
        if (!doc || doc.animation) return;
        doc.animation = {fps: 8, frames: [{layers: doc.layers, delay_ms: 0, scene_break: true}]};
        _current_frame = 0;
        this.emit("animation_mode_changed", true);
        this.emit("animation_changed");
    }

    disable_animation_mode() {
        if (!doc || !doc.animation) return;
        this.stop_playback();
        doc.animation = null;
        _current_frame = 0;
        this.emit("animation_mode_changed", false);
        this.emit("animation_changed");
    }

    goto_frame(idx) {
        if (!doc || !doc.animation) return;
        const frames = doc.animation.frames;
        if (idx < 0 || idx >= frames.length) return;
        _current_frame = idx;
        doc.layers = frames[idx].layers;
        active_layer = Math.min(active_layer, doc.layers.length - 1);
        this.undo_history.reset_undos();
        this._recomposite_all();
        this.start_rendering().then(() => {
            this.emit("frame_changed", _current_frame);
            this.emit("layers_changed");
        });
    }

    clone_frame(idx) {
        if (!doc || !doc.animation) return;
        const src = doc.animation.frames[idx];
        const clone = {
            layers: src.layers.map(l => ({...l, data: l.data.map(b => b ? {...b} : null)})),
            delay_ms: src.delay_ms,
            scene_break: false,
        };
        doc.animation.frames.splice(idx + 1, 0, clone);
        this.goto_frame(idx + 1);
        this.emit("animation_changed");
        if (connection && connection.animation_server) {
            const frame_doc = libtextmode.compress({data: src.layers[0].data, columns: doc.columns, rows: doc.rows});
            connection.frame_clone(idx, src.delay_ms, frame_doc);
        }
    }

    add_blank_frame(after_idx, scene_break = false) {
        if (!doc || !doc.animation) return;
        const bg_layer = libtextmode.make_layer("Background", doc.columns, doc.rows);
        bg_layer.data = bg_layer.data.map(() => ({fg: 7, bg: 0, code: 32}));
        doc.animation.frames.splice(after_idx + 1, 0, {layers: [bg_layer], delay_ms: 0, scene_break});
        this.goto_frame(after_idx + 1);
        this.emit("animation_changed");
        if (connection && connection.animation_server) connection.frame_add(after_idx, scene_break);
    }

    delete_frame(idx) {
        if (!doc || !doc.animation || doc.animation.frames.length <= 1) return;
        doc.animation.frames.splice(idx, 1);
        const new_idx = Math.min(idx, doc.animation.frames.length - 1);
        _current_frame = -1;
        this.goto_frame(new_idx);
        this.emit("animation_changed");
        if (connection && connection.animation_server) connection.frame_delete(idx);
    }

    move_frame(from, drop_before) {
        if (!doc || !doc.animation) return;
        const frames = doc.animation.frames;
        if (from < 0 || from >= frames.length) return;
        if (drop_before === from || drop_before === from + 1) return;
        const [frame] = frames.splice(from, 1);
        const insert_at = drop_before > from ? drop_before - 1 : drop_before;
        frames.splice(insert_at, 0, frame);
        _current_frame = -1;
        this.goto_frame(insert_at);
        this.emit("animation_changed");
        if (connection && connection.animation_server) connection.frame_move(from, drop_before);
    }

    set_frame_delay(idx, delay_ms) {
        if (!doc || !doc.animation) return;
        doc.animation.frames[idx].delay_ms = Math.max(0, delay_ms);
        this.emit("animation_changed");
        if (connection && connection.animation_server) connection.frame_meta(idx, {delay_ms});
    }

    set_frame_reveal(idx, reveal) {
        if (!doc || !doc.animation) return;
        const frame = doc.animation.frames[idx];
        if (!frame) return;
        frame.reveal = reveal;
        this.emit("animation_changed");
        if (connection && connection.animation_server) connection.frame_meta(idx, {reveal});
    }

    set_scene_break(idx, value) {
        if (!doc || !doc.animation) return;
        if (idx === 0) return; // first frame is always a scene break
        doc.animation.frames[idx].scene_break = !!value;
        this.emit("animation_changed");
        if (connection && connection.animation_server) connection.frame_meta(idx, {scene_break: !!value});
    }

    set_animation_fps(fps) {
        if (!doc || !doc.animation) return;
        doc.animation.fps = Math.max(1, Math.min(60, fps));
        this.emit("animation_changed");
    }

    start_playback() {
        if (!doc || !doc.animation || _is_playing) return;
        _is_playing = true;
        this.emit("playback_started");
        const tick = () => {
            if (!_is_playing) return;
            const next = (_current_frame + 1) % doc.animation.frames.length;
            this.goto_frame(next);
            const frame = doc.animation.frames[_current_frame];
            const delay = frame.delay_ms > 0 ? frame.delay_ms : Math.round(1000 / doc.animation.fps);
            _playback_timer = setTimeout(tick, delay);
        };
        const first = doc.animation.frames[_current_frame];
        const first_delay = first.delay_ms > 0 ? first.delay_ms : Math.round(1000 / doc.animation.fps);
        _playback_timer = setTimeout(tick, first_delay);
    }

    stop_playback() {
        if (!_is_playing) return;
        _is_playing = false;
        if (_playback_timer) {clearTimeout(_playback_timer); _playback_timer = null;}
        this.emit("playback_stopped");
    }

    start_stream_playback() {
        if (!doc || !doc.animation || _stream_playing) return;
        // Use original bytes if imported from .ans, otherwise synthesise from frames
        _stream_bytes = doc.animation.raw_stream || libtextmode.generate_animation_stream(this);
        if (!_stream_bytes || !_stream_bytes.length) return;
        _stream_playing = true;
        _stream_pos = 0;
        _stream_parser = new libtextmode.IncrementalAnsiParser(doc.columns);
        _stream_display_data = new Array(doc.rows * doc.columns).fill(null);
        this.emit("stream_playback_started");
        _stream_timer = setInterval(() => {
            if (_stream_pos >= _stream_bytes.length) {
                this.stop_stream_playback();
                return;
            }
            const end = Math.min(_stream_pos + _stream_bytes_per_tick, _stream_bytes.length);
            _stream_parser.feed(_stream_bytes.slice(_stream_pos, end));
            _stream_pos = end;
            const new_data = _stream_parser.get_data();
            for (let i = 0; i < new_data.length && i < doc.rows * doc.columns; i++) {
                const cell = new_data[i];
                const old_cell = _stream_display_data[i];
                if (!old_cell || cell.code !== old_cell.code || cell.fg !== old_cell.fg || cell.bg !== old_cell.bg) {
                    const x = i % doc.columns;
                    const y = Math.floor(i / doc.columns);
                    libtextmode.render_at(render, x, y, cell, doc.c64_background);
                    _stream_display_data[i] = cell;
                }
            }
            const progress = _stream_pos / _stream_bytes.length;
            this.emit("stream_progress", progress);
        }, 16);
    }

    stop_stream_playback() {
        if (!_stream_playing) return;
        _stream_playing = false;
        if (_stream_timer) {clearInterval(_stream_timer); _stream_timer = null;}
        _stream_bytes = null;
        _stream_parser = null;
        // Restore canvas for any cells painted during stream playback
        if (_stream_display_data) {
            for (let i = 0; i < doc.rows * doc.columns; i++) {
                if (_stream_display_data[i]) {
                    const x = i % doc.columns;
                    const y = Math.floor(i / doc.columns);
                    libtextmode.render_at(render, x, y, doc.data[i], doc.c64_background);
                }
            }
            _stream_display_data = null;
        }
        this.emit("stream_playback_stopped");
    }

    set stream_speed(bytes_per_tick) {
        _stream_bytes_per_tick = Math.max(50, Math.min(5000, bytes_per_tick));
    }

    get stream_speed() { return _stream_bytes_per_tick; }
    get stream_playing() { return _stream_playing; }

    async open(file, columns) {
        if (_opening) return;
        _opening = true;
        try {
            this.stop_playback();
            this.stop_stream_playback();
            const parsed = await libtextmode.read_file(file, {columns});
            doc = libtextmode.new_document(parsed);
            doc.animation = parsed.animation || null;
            active_layer = 0;
            _current_frame = 0;
            this.undo_history.reset_undos();
            this.file = file;
            await this.start_rendering();
            this.emit("new_document");
            this.ready();
            send("set_file", {file: this.file});
        } catch (e) {
            console.error("Failed to open file:", e);
        } finally {
            _opening = false;
        }
    }

    async save(save_without_sauce) {
        if (!this.file) return;
        await libtextmode.write_file(this, this.file, {save_without_sauce});
        if (!connection) send("set_file", {file: this.file});
    }

    async share_online() {
        const default_palette = libtextmode.has_ansi_palette(doc.palette);
        const bytes = default_palette ? libtextmode.encode_as_ansi(doc) : libtextmode.encode_as_xbin(doc);
        const extension = (default_palette) ? "ans" : "xb";
        const filename = (this.file) ? path.basename(this.file) : "unknown" + '.' + extension;
        const req = await fetch(`https://api.16colo.rs/v1/paste?key=${SIXTEEN_COLORS_API_KEY}&extension=${extension}&retention=${retention}&filename=${filename}`, {
            body: `file=${Buffer.from(bytes).toString("base64")}`,
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
            },
            method: "POST"
        });
        const resp = await req.json();
        if (resp.results) return resp.results.gallery;
    }

    async save_backup(file) {
        await libtextmode.write_file(this, file);
    }

    async export_as_utf8(file) {
        await libtextmode.write_file(this, file, {utf8: true});
    }

    export_as_png(file) {
        libtextmode.export_as_png(this, render, file);
    }

    export_as_apng(file) {
        libtextmode.export_as_apng(render, file);
    }

    export_as_ansimation(file) {
        libtextmode.export_as_ansimation(this, file);
    }

    constructor() {
        super();
        this.init = false;
        this.mirror_mode = false;
        this.undo_history = new UndoHistory();
        this.undo_history.on("resize", () => this.start_rendering());
        on("ice_colors", (event, value) => this.ice_colors = value);
        on("extended_colors", (event, value) => this.extended_colors = value);
        on("xterm_base16", (event, value) => this.xterm_base16 = value);
        on("use_9px_font", (event, value) => this.use_9px_font = value);
        on("change_font", (event, font_name) => this.font_name = font_name);
        on("get_sauce_info", (event) => send_sync("get_sauce_info", {title: doc.title, author: doc.author, group: doc.group, comments: doc.comments}));
        on("get_canvas_size", (event) => send_sync("get_canvas_size", {columns: doc.columns, rows: doc.rows}));
        on("set_canvas_size", (event, {columns, rows}) => this.resize(columns, rows));
        on("set_sauce_info", (event, {title, author, group, comments}) => this.set_sauce(title, author, group, comments));
        on("mirror_mode", (event, value) => this.mirror_mode = value);
        chat.on("goto_row", (line_no) => this.emit("goto_row", line_no));
    }
}

module.exports = new TextModeDoc();
