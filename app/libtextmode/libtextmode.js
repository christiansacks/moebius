const {Font} = require("./font");
const {create_canvas, join_canvases} = require("./canvas");
const {Ansi, encode_as_ansi, ansi_to_bin_color, detect_animation_chunks, IncrementalAnsiParser} = require("./ansi");
const {BinaryText, encode_as_bin} = require("./binary_text");
const {XBin, encode_as_xbin} = require("./xbin");
const {CtrlA, encode_as_ctrla} = require("./ctrla");
const {ega, c64, convert_ega_to_style, has_ansi_palette, has_c64_palette} = require("./palette");
const {BLEND_MODES, composite_block} = require("./blend");
const {read_mob, encode_as_mob} = require("./mob");
const {read_icy} = require("./icy");
const path = require("path");
const {current_date, resize_canvas} = require("./textmode");
const {cp437_to_unicode, cp437_to_unicode_bytes, unicode_to_cp437} = require("./encodings");
const fs = require("fs");
const upng = require("upng-js");

function read_bytes(bytes, file, {columns: columns_override} = {}) {
    let result;
    switch (path.extname(file).toLowerCase()) {
        case ".mob": return read_mob(bytes);
        case ".icy": return read_icy(bytes);
        case ".bin": result = new BinaryText(bytes); break;
        case ".xb": result = new XBin(bytes); break;
        case ".msg": result = new CtrlA(bytes); break;
        case ".ans":
        default: {
            const anim = detect_animation_chunks(bytes);
            if (anim && anim.frames.length > 1) {
                const columns = anim.frames[0].columns || 80;
                const rows = Math.max(...anim.frames.map(f => f.rows || 25));
                const blank = {fg: 7, bg: 0, code: 32};
                // Build layers array per frame, padding shorter frames to rows height.
                // frame_layers[0] is shared as both top-level layers and animation.frames[0].layers
                // so doc.layers === doc.animation.frames[0].layers after new_document().
                const frame_layers = anim.frames.map(f => {
                    const bg = make_layer("Background", columns, rows);
                    const copy_count = Math.min(f.data.length, bg.data.length);
                    for (let i = 0; i < copy_count; i++) bg.data[i] = f.data[i];
                    for (let i = copy_count; i < bg.data.length; i++) bg.data[i] = blank;
                    return [bg];
                });
                result = {
                    columns,
                    rows,
                    title: anim.title,
                    author: anim.author,
                    group: anim.group,
                    date: anim.date,
                    comments: anim.comments,
                    font_name: anim.font_name,
                    ice_colors: anim.ice_colors,
                    use_9px_font: anim.use_9px_font,
                    extended_colors: anim.frames[0].extended_colors || false,
                    palette: anim.frames[0].palette,
                    layers: frame_layers[0],
                    animation: {
                        fps: 8,
                        raw_stream: anim.raw_bytes,
                        frames: frame_layers.map(layers => ({delay_ms: 0, reveal: "inchworm", layers})),
                    },
                };
            } else {
                result = new Ansi(bytes, columns_override);
            }
        }
    }
    if (result.extended_colors === undefined && result.data) {
        result.extended_colors = result.data.some(b => b.fg_rgb || b.bg_rgb || b.fg_idx !== undefined || b.bg_idx !== undefined);
    }
    return result;
}

async function read_file(file, opts) {
    return new Promise((resolve, reject) => {
        fs.readFile(file, (err, bytes) => {
            if (err) return reject(new Error(`Error: ${file} not found!`));
            try {
                resolve(read_bytes(bytes, file, opts));
            } catch (e) {
                reject(e);
            }
        });
    });
}

async function next_frame() {
    return new Promise((resolve) => window.requestAnimationFrame(resolve));
}

function visible_block(block, extended_colors, xterm_base16) {
    if (extended_colors || (!block.fg_rgb && !block.bg_rgb)) {
        if (xterm_base16 && ((block.fg_idx !== undefined && block.fg_idx < 16) ||
                              (block.bg_idx !== undefined && block.bg_idx < 16))) {
            const b = Object.assign({}, block);
            if (b.fg_idx !== undefined && b.fg_idx < 16) {
                b.fg = ansi_to_bin_color(b.fg_idx);
                b.fg_idx = undefined;
                b.fg_rgb = undefined;
            }
            if (b.bg_idx !== undefined && b.bg_idx < 16) {
                b.bg = ansi_to_bin_color(b.bg_idx);
                b.bg_idx = undefined;
                b.bg_rgb = undefined;
            }
            return b;
        }
        return block;
    }
    return {code: block.code, fg: block.fg, bg: block.bg};
}

async function animate({file, ctx}) {
    const doc = await read_file(file);
    const font = new Font(doc.palette);
    await font.load({name: doc.font_name, bytes: doc.font_bytes, use_9px_font: doc.use_9px_font});
    for (let y = 0, py = 0, i = 0; y < doc.rows; y++, py += font.height) {
        for (let x = 0, px = 0; x < doc.columns; x++, px += font.width, i++) {
            const block = visible_block(doc.data[i], doc.extended_colors, doc.xterm_base16);
            if (block.bg >= 8 && !doc.ice_colors) {
                font.draw(ctx, {fg: block.fg, bg: block.bg - 8, code: block.code}, px, py);
            } else {
                font.draw(ctx, block, px, py);
            }
            if (i % 30 == 0) await next_frame();
        }
    }
}

function write_file(doc, file, {utf8 = false, save_without_sauce = false} = {}) {
    let bytes;
    switch (path.extname(file).toLowerCase()) {
        case ".mob":
        bytes = encode_as_mob(doc);
        fs.writeFileSync(file, bytes);
        return;
        case ".bin":
        bytes = encode_as_bin(doc, save_without_sauce);
        break;
        case ".xb":
        bytes = encode_as_xbin(doc, save_without_sauce);
        break;
        case ".msg":
        bytes = encode_as_ctrla(doc, save_without_sauce);
        break;
        case ".ans":
        default:
        bytes = encode_as_ansi(doc, save_without_sauce, {utf8});
    }
    fs.writeFileSync(file, bytes, "binary");
}

function create_canvases(width, height, maximum_height) {
    const number_of_canvases = Math.floor(height / maximum_height);
    const canvases = [];
    const ctxs = [];
    for (let i = 0; i < number_of_canvases; i++) {
        const {canvas, ctx} = create_canvas(width, maximum_height);
        canvases.push(canvas);
        ctxs.push(ctx);
    }
    const remainder_height = height % maximum_height;
    if (remainder_height) {
        const {canvas, ctx} = create_canvas(width, remainder_height);
        canvases.push(canvas);
        ctxs.push(ctx);
    }
    return {canvases, ctxs};
}

async function render(doc) {
    const font = new Font(doc.palette);
    await font.load({name: doc.font_name, bytes: doc.font_bytes, use_9px_font: doc.use_9px_font});
    const {canvas, ctx} = create_canvas(font.width * doc.columns, font.height * doc.rows);
    for (let y = 0, py = 0, i = 0; y < doc.rows; y++, py += font.height) {
        for (let x = 0, px = 0; x < doc.columns; x++, px += font.width, i++) {
            const block = visible_block(doc.data[i], doc.extended_colors, doc.xterm_base16);
            if (doc.c64_background == undefined && block.bg >= 8 && !doc.ice_colors) {
                font.draw(ctx, {fg: block.fg, bg: block.bg - 8, code: block.code}, px, py, doc.c64_background);
            } else {
                font.draw(ctx, block, px, py, doc.c64_background);
            }
        }
    }
    return {canvas, font};
}

function render_blocks(blocks, font, c64_background) {
    const {canvas, ctx} = create_canvas(blocks.columns * font.width, blocks.rows * font.height);
    for (let y = 0, py = 0, i = 0; y < blocks.rows; y++, py += font.height) {
        for (let x = 0, px = 0; x < blocks.columns; x++, px += font.width, i++) {
            const block = blocks.data[i];
            if (block && (!blocks.transparent || block.code != 32 || block.bg != 0)) font.draw(ctx, block, px, py, c64_background);
        }
    }
    return canvas;
}

function merge_blocks(under_blocks, over_blocks) {
    const merged_blocks = {columns: Math.max(under_blocks.columns, over_blocks.columns), rows: Math.max(under_blocks.rows, over_blocks.rows), data: new Array(Math.max(under_blocks.rows, over_blocks.rows) * Math.max(under_blocks.columns, over_blocks.columns)), transparent: false};
    for (let y = 0, i = 0; y < merged_blocks.rows; y++) {
        for (let x = 0; x < merged_blocks.columns; x++, i++) {
            const under_block = (y < under_blocks.rows && x < under_blocks.columns) ? under_blocks.data[y * under_blocks.columns + x] : undefined;
            const over_block = (y < over_blocks.rows && x < over_blocks.columns) ? over_blocks.data[y * over_blocks.columns + x] : undefined;
            if (over_block == undefined || (over_block.code == 32 && over_block.bg == 0)) {
                merged_blocks.data[i] = Object.assign(under_block);
            } else {
                merged_blocks.data[i] = Object.assign(over_block);
            }
        }
    }
    return merged_blocks;
}

function copy_canvases(sources) {
    return sources.map((source) => {
        const {canvas, ctx} = create_canvas(source.width, source.height);
        ctx.drawImage(source, 0, 0);
        return {canvas, ctx};
    });
}

async function render_split(doc, maximum_rows = 100) {
    const font = new Font(doc.palette);
    await font.load({name: doc.font_name, bytes: doc.font_bytes, use_9px_font: doc.use_9px_font});
    const {canvases, ctxs} = create_canvases(font.width * doc.columns, font.height * doc.rows, font.height * maximum_rows);
    for (let y = 0, py = 0, i = 0, canvas_i = 0; y < doc.rows; y++, py += font.height) {
        if (py == 100 * font.height) {
            py = 0;
            canvas_i += 1;
        }
        for (let x = 0, px = 0; x < doc.columns; x++, px += font.width, i++) {
            font.draw(ctxs[canvas_i], visible_block(doc.data[i], doc.extended_colors, doc.xterm_base16), px, py, doc.c64_background);
        }
    }
    const blink_on_collection = copy_canvases(canvases);
    const blink_off_collection = copy_canvases(canvases);
    for (let y = 0, py = 0, i = 0, canvas_i = 0; y < doc.rows; y++, py += font.height) {
        if (py == 100 * font.height) {
            py = 0;
            canvas_i += 1;
        }
        for (let x = 0, px = 0; x < doc.columns; x++, px += font.width, i++) {
            const block = doc.data[i];
            if (doc.c64_background == undefined && block.bg >= 8 && !block.bg_rgb) {
                font.draw_bg(blink_on_collection[canvas_i].ctx, block.bg - 8, px, py);
                font.draw(blink_off_collection[canvas_i].ctx, {fg: block.fg, bg: block.bg - 8, code: block.code, fg_rgb: block.fg_rgb, bg_rgb: block.bg_rgb}, px, py, doc.c64_background);
            }
        }
    }
    return {
        columns: doc.columns,
        rows: doc.rows,
        width: doc.columns * font.width,
        height: doc.rows * font.height,
        ice_color_collection: canvases,
        blink_on_collection: blink_on_collection.map((blink_on => blink_on.canvas)),
        blink_off_collection: blink_off_collection.map((blink_off => blink_off.canvas)),
        preview_collection: copy_canvases(canvases).map((collection => collection.canvas)),
        maximum_rows,
        font: font,
        extended_colors: doc.extended_colors,
        xterm_base16: doc.xterm_base16
    };
}

function render_at(render, x, y, block, c64_background) {
    const i = Math.floor(y / render.maximum_rows);
    const px = x * render.font.width;
    const py = (y % render.maximum_rows) * render.font.height;
    const vblock = visible_block(block, render.extended_colors, render.xterm_base16);
    render.font.draw(render.ice_color_collection[i].getContext("2d"), vblock, px, py, c64_background);
    render.font.draw(render.preview_collection[i].getContext("2d"), vblock, px, py, c64_background);
    if (c64_background != undefined || vblock.bg < 8) {
        render.font.draw(render.blink_on_collection[i].getContext("2d"), vblock, px, py, c64_background);
        render.font.draw(render.blink_off_collection[i].getContext("2d"), vblock, px, py, c64_background);
    } else {
        render.font.draw_bg(render.blink_on_collection[i].getContext("2d"), vblock.bg - 8, px, py, c64_background);
        render.font.draw(render.blink_off_collection[i].getContext("2d"), {code: vblock.code, fg: vblock.fg, bg: vblock.bg - 8, fg_rgb: vblock.fg_rgb, bg_rgb: vblock.bg_rgb, fg_idx: vblock.fg_idx, bg_idx: vblock.bg_idx}, px, py, c64_background);
    }
}

function render_insert_column(doc, x, render) {
    const sx = x * render.font.width;
    const width = render.width - x * render.font.width - render.font.width;
    const dx = sx + render.font.width;
    for (let i = 0; i < render.ice_color_collection.length; i++) {
        render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i], sx, 0, width, render.ice_color_collection[i].height, dx, 0, width, render.ice_color_collection[i].height);
        render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i], sx, 0, width, render.preview_collection[i].height, dx, 0, width, render.preview_collection[i].height);
        render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i], sx, 0, width, render.blink_on_collection[i].height, dx, 0, width, render.blink_on_collection[i].height);
        render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i], sx, 0, width, render.blink_off_collection[i].height, dx, 0, width, render.blink_off_collection[i].height);
    }
    for (let y = 0; y < doc.rows; y++) render_at(render, x, y, doc.data[y * doc.columns + x], doc.c64_background);
}

function render_delete_column(doc, x, render) {
    const sx = x * render.font.width + render.font.width;
    const width = render.width - x * render.font.width - render.font.width;
    const dx = sx - render.font.width;
    for (let i = 0; i < render.ice_color_collection.length; i++) {
        render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i], sx, 0, width, render.ice_color_collection[i].height, dx, 0, width, render.ice_color_collection[i].height);
        render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i], sx, 0, width, render.preview_collection[i].height, dx, 0, width, render.preview_collection[i].height);
        render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i], sx, 0, width, render.blink_on_collection[i].height, dx, 0, width, render.blink_on_collection[i].height);
        render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i], sx, 0, width, render.blink_off_collection[i].height, dx, 0, width, render.blink_off_collection[i].height);
    }
    for (let y = 0; y < doc.rows; y++) render_at(render, doc.columns - 1, y, doc.data[y * doc.columns + doc.columns - 1], doc.c64_background);
}

function render_insert_row(doc, y, render) {
    const canvas_row = Math.floor(y / render.maximum_rows);
    for (let i = render.ice_color_collection.length - 1; i > canvas_row; i--) {
        const ice_color_ctx = render.ice_color_collection[i].getContext("2d");
        const preview_collection_ctx = render.preview_collection[i].getContext("2d");
        const blink_on_ctx = render.blink_on_collection[i].getContext("2d");
        const blink_off_ctx = render.blink_off_collection[i].getContext("2d");
        ice_color_ctx.drawImage(render.ice_color_collection[i], 0, 0, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height, 0, render.font.height, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height);
        ice_color_ctx.drawImage(render.ice_color_collection[i - 1], 0, render.ice_color_collection[i - 1].height - render.font.height, render.ice_color_collection[i - 1].width, render.font.height, 0, 0, render.ice_color_collection[i].width, render.font.height);
        preview_collection_ctx.drawImage(render.preview_collection[i], 0, 0, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height, 0, render.font.height, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height);
        preview_collection_ctx.drawImage(render.preview_collection[i - 1], 0, render.preview_collection[i - 1].height - render.font.height, render.preview_collection[i - 1].width, render.font.height, 0, 0, render.preview_collection[i].width, render.font.height);
        blink_on_ctx.drawImage(render.blink_on_collection[i], 0, 0, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height, 0, render.font.height, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height);
        blink_on_ctx.drawImage(render.blink_on_collection[i - 1], 0, render.blink_on_collection[i - 1].height - render.font.height, render.blink_on_collection[i - 1].width, render.font.height, 0, 0, render.blink_on_collection[i].width, render.font.height);
        blink_off_ctx.drawImage(render.blink_off_collection[i], 0, 0, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height, 0, render.font.height, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height);
        blink_off_ctx.drawImage(render.blink_off_collection[i - 1], 0, render.blink_off_collection[i - 1].height - render.font.height, render.blink_off_collection[i - 1].width, render.font.height, 0, 0, render.blink_off_collection[i].width, render.font.height);
    }
    const sy = (y % render.maximum_rows) * render.font.height;
    const height = render.ice_color_collection[canvas_row].height - sy - render.font.height;
    render.ice_color_collection[canvas_row].getContext("2d").drawImage(render.ice_color_collection[canvas_row], 0, sy, render.ice_color_collection[canvas_row].width, height, 0, sy + render.font.height, render.ice_color_collection[canvas_row].width, height);
    render.preview_collection[canvas_row].getContext("2d").drawImage(render.preview_collection[canvas_row], 0, sy, render.preview_collection[canvas_row].width, height, 0, sy + render.font.height, render.preview_collection[canvas_row].width, height);
    render.blink_on_collection[canvas_row].getContext("2d").drawImage(render.blink_on_collection[canvas_row], 0, sy, render.blink_on_collection[canvas_row].width, height, 0, sy + render.font.height, render.blink_on_collection[canvas_row].width, height);
    render.blink_off_collection[canvas_row].getContext("2d").drawImage(render.blink_off_collection[canvas_row], 0, sy, render.blink_off_collection[canvas_row].width, height, 0, sy + render.font.height, render.blink_off_collection[canvas_row].width, height);
    for (let x = 0; x < doc.columns; x++) render_at(render, x, y, doc.data[y * doc.columns + x], doc.c64_background);
}

function render_delete_row(doc, y, render) {
    const canvas_row = Math.floor(y / render.maximum_rows);
    if ((y % render.maximum_rows) + 1 < render.maximum_rows) {
        const sy = (y % render.maximum_rows) * render.font.height + render.font.height;
        const height = render.ice_color_collection[canvas_row].height - sy;
        render.ice_color_collection[canvas_row].getContext("2d").drawImage(render.ice_color_collection[canvas_row], 0, sy, render.ice_color_collection[canvas_row].width, height, 0, sy - render.font.height, render.ice_color_collection[canvas_row].width, height);
        render.preview_collection[canvas_row].getContext("2d").drawImage(render.preview_collection[canvas_row], 0, sy, render.preview_collection[canvas_row].width, height, 0, sy - render.font.height, render.preview_collection[canvas_row].width, height);
        render.blink_on_collection[canvas_row].getContext("2d").drawImage(render.blink_on_collection[canvas_row], 0, sy, render.blink_on_collection[canvas_row].width, height, 0, sy - render.font.height, render.blink_on_collection[canvas_row].width, height);
        render.blink_off_collection[canvas_row].getContext("2d").drawImage(render.blink_off_collection[canvas_row], 0, sy, render.blink_off_collection[canvas_row].width, height, 0, sy - render.font.height, render.blink_off_collection[canvas_row].width, height);
    }
    if (canvas_row < render.ice_color_collection.length - 1) {
        render.ice_color_collection[canvas_row].getContext("2d").drawImage(render.ice_color_collection[canvas_row + 1], 0, 0, render.ice_color_collection[canvas_row + 1].width, render.font.height, 0, render.ice_color_collection[canvas_row].height - render.font.height, render.ice_color_collection[canvas_row].width, render.font.height);
        render.preview_collection[canvas_row].getContext("2d").drawImage(render.preview_collection[canvas_row + 1], 0, 0, render.preview_collection[canvas_row + 1].width, render.font.height, 0, render.preview_collection[canvas_row].height - render.font.height, render.preview_collection[canvas_row].width, render.font.height);
        render.blink_on_collection[canvas_row].getContext("2d").drawImage(render.blink_on_collection[canvas_row + 1], 0, 0, render.blink_on_collection[canvas_row + 1].width, render.font.height, 0, render.blink_on_collection[canvas_row].height - render.font.height, render.blink_on_collection[canvas_row].width, render.font.height);
        render.blink_off_collection[canvas_row].getContext("2d").drawImage(render.blink_off_collection[canvas_row + 1], 0, 0, render.blink_off_collection[canvas_row + 1].width, render.font.height, 0, render.blink_off_collection[canvas_row].height - render.font.height, render.blink_off_collection[canvas_row].width, render.font.height);
    }
    for (let i = canvas_row + 1; i < render.ice_color_collection.length; i++) {
        render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i], 0, render.font.height, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height, 0, 0, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height);
        render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i], 0, render.font.height, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height, 0, 0, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height);
        render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i], 0, render.font.height, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height, 0, 0, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height);
        render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i], 0, render.font.height, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height, 0, 0, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height);
        if (i < render.ice_color_collection.length - 1) {
            render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i + 1], 0, 0, render.ice_color_collection[i + 1].width, render.font.height, 0, render.ice_color_collection[i].height - render.font.height, render.ice_color_collection[i].width, render.font.height);
            render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i + 1], 0, 0, render.preview_collection[i + 1].width, render.font.height, 0, render.preview_collection[i].height - render.font.height, render.preview_collection[i].width, render.font.height);
            render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i + 1], 0, 0, render.blink_on_collection[i + 1].width, render.font.height, 0, render.blink_on_collection[i].height - render.font.height, render.blink_on_collection[i].width, render.font.height);
            render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i + 1], 0, 0, render.blink_off_collection[i + 1].width, render.font.height, 0, render.blink_off_collection[i].height - render.font.height, render.blink_off_collection[i].width, render.font.height);
        }
    }
    for (let x = 0; x < doc.columns; x++) render_at(render, x, doc.rows - 1, doc.data[(doc.rows - 1) * doc.columns + x], doc.c64_background);
}

function flip_code_x(code) {
    switch (code) {
        case 40: return 41;
        case 41: return 40;
        case 47: return 92;
        case 60: return 62;
        case 62: return 60;
        case 91: return 93;
        case 92: return 47;
        case 93: return 91;
        case 123: return 125;
        case 125: return 123;
        case 169: return 170;
        case 170: return 169;
        case 174: return 175;
        case 175: return 174;
        case 180: return 195;
        case 181: return 198;
        case 182: return 199;
        case 183: return 214;
        case 185: return 204;
        case 187: return 201;
        case 188: return 200;
        case 189: return 211;
        case 195: return 180;
        case 198: return 181;
        case 190: return 212;
        case 191: return 218;
        case 192: return 217;
        case 199: return 182;
        case 200: return 188;
        case 201: return 187;
        case 204: return 185;
        case 211: return 189;
        case 214: return 183;
        case 212: return 190;
        case 217: return 192;
        case 218: return 191;
        case 221: return 222;
        case 222: return 221;
        case 242: return 243;
        case 243: return 242;
        default: return code;
    }
}

function flip_x(blocks) {
    const new_data = Array(blocks.data.length);
    for (let y = 0, i = 0; y < blocks.rows; y++) {
        for (let x = 0; x < blocks.columns; x++, i++) {
            new_data[blocks.columns * y + blocks.columns - 1 - x] = Object.assign({...blocks.data[i], code: flip_code_x(blocks.data[i].code)});
        }
    }
    blocks.data = new_data;
    return blocks;
}

function flip_code_y(code) {
    switch (code) {
        case 183: return 189;
        case 184: return 190;
        case 187: return 188;
        case 188: return 187;
        case 189: return 183;
        case 190: return 184;
        case 191: return 217;
        case 192: return 218;
        case 193: return 194;
        case 194: return 193;
        case 200: return 201;
        case 201: return 200;
        case 202: return 203;
        case 203: return 202;
        case 207: return 209;
        case 208: return 210;
        case 209: return 207;
        case 210: return 208;
        case 211: return 214;
        case 212: return 213;
        case 213: return 212;
        case 214: return 211;
        case 217: return 191;
        case 218: return 192;
        case 220: return 223;
        case 223: return 220;
        default: return code;
    }
}

function flip_y(blocks) {
    const new_data = Array(blocks.data.length);
    for (let y = 0, i = 0; y < blocks.rows; y++) {
        for (let x = 0; x < blocks.columns; x++, i++) {
            new_data[blocks.columns * (blocks.rows - 1 - y) + x] = Object.assign({...blocks.data[i], code: flip_code_y(blocks.data[i].code)});
        }
    }
    blocks.data = new_data;
    return blocks;
}

function rotate_code(code) {
    // TODO: more cases; http://www.asciitable.com
    switch (code) {
        case 220: return 221;
        case 221: return 223;
        case 222: return 220;
        case 187: return 188;
        case 221: return 223;
        case 223: return 222;
        default: return code;
    }
}

function rotate(blocks) {
    const new_data = Array(blocks.data.length);
    const new_columns = blocks.rows, new_rows = blocks.columns;
    for (let y = 0, i = 0; y < new_rows; y++) {
        for (let x = 0; x < new_columns; x++, i++) {
            const j = (new_columns - 1 - x) * blocks.columns + y;
            new_data[i] = Object.assign({...blocks.data[j], code: rotate_code(blocks.data[j].code)});
        }
    }
    blocks.data = new_data;
    blocks.columns = new_columns;
    blocks.rows = new_rows;
    return blocks;
}

function insert_row(doc, insert_y, blocks) {
    const removed_blocks = new Array(doc.columns);
    for (let x = 0; x < doc.columns; x++) removed_blocks[x] = Object.assign(doc.data[(doc.rows - 1) * doc.columns + x]);
    for (let y = doc.rows - 1; y > insert_y; y--) {
        for (let x = 0; x < doc.columns; x++) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i - doc.columns]);
        }
    }
    for (let x = 0; x < doc.columns; x++) doc.data[insert_y * doc.columns + x] = blocks ? Object.assign(blocks[x]) : {fg: 7, bg: 0, code: 32};
    return removed_blocks;
}

function delete_row(doc, delete_y, blocks) {
    const removed_blocks = new Array(doc.columns);
    for (let x = 0; x < doc.columns; x++) removed_blocks[x] = Object.assign(doc.data[delete_y * doc.columns + x]);
    for (let y = delete_y; y < doc.rows - 1; y++) {
        for (let x = 0; x < doc.columns; x++) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i + doc.columns]);
        }
    }
    for (let x = 0; x < doc.columns; x++) doc.data[(doc.rows - 1) * doc.columns + x] = blocks ? Object.assign(blocks[x]) : {fg: 7, bg: 0, code: 32};
    return removed_blocks;
}

function insert_column(doc, insert_x, blocks) {
    const removed_blocks = new Array(doc.rows);
    for (let y = 0; y < doc.rows; y++) removed_blocks[y] = Object.assign(doc.data[y * doc.columns + doc.columns - 1]);
    for (let x = doc.columns - 1; x > insert_x; x--) {
        for (let y = 0; y < doc.rows; y++) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i - 1]);
        }
    }
    for (let y = 0; y < doc.rows; y++) doc.data[y * doc.columns + insert_x] = blocks ? Object.assign(blocks[y]) : {fg: 7, bg: 0, code: 32};
    return removed_blocks;
}

function delete_column(doc, delete_x, blocks) {
    const removed_blocks = new Array(doc.rows);
    for (let y = 0; y < doc.rows; y++) removed_blocks[y] = Object.assign(doc.data[y * doc.columns + delete_x]);
    for (let x = delete_x; x < doc.columns - 1; x++) {
        for (let y = 0; y < doc.rows; y++) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i + 1]);
        }
    }
    for (let y = 0; y < doc.rows; y++) doc.data[y * doc.columns + doc.columns - 1] = blocks ? Object.assign(blocks[y]) : {fg: 7, bg: 0, code: 32};
    return removed_blocks;
}

function scroll_canvas_up(doc) {
    for (let x = 0; x < doc.columns; x++) {
        const overwritten_block = Object.assign(doc.data[x]);
        for (let y = 0; y < doc.rows - 1; y++) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i + doc.columns]);
        }
        doc.data[(doc.rows - 1) * doc.columns + x] = Object.assign(overwritten_block);
    }
}

function scroll_canvas_down(doc) {
    for (let x = 0; x < doc.columns; x++) {
        const overwritten_block = Object.assign(doc.data[(doc.rows - 1) * doc.columns + x]);
        for (let y = doc.rows; y > 0; y--) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i - doc.columns]);
        }
        doc.data[x] = Object.assign(overwritten_block);
    }
}

function scroll_canvas_left(doc) {
    for (let y = 0; y < doc.rows; y++) {
        const overwritten_block = Object.assign(doc.data[y * doc.columns]);
        for (let x = 0; x < doc.columns - 1; x++) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i + 1]);
        }
        doc.data[y * doc.columns + doc.columns - 1] = Object.assign(overwritten_block);
    }
}

function scroll_canvas_right(doc) {
    for (let y = 0; y < doc.rows; y++) {
        const overwritten_block = Object.assign(doc.data[y * doc.columns + doc.columns - 1]);
        for (let x = doc.columns - 1; x > 0; x--) {
            const i = y * doc.columns + x;
            doc.data[i] = Object.assign(doc.data[i - 1]);
        }
        doc.data[y * doc.columns] = Object.assign(overwritten_block);
    }
}

function render_scroll_canvas_up(doc, render) {
    for (let i = 0; i < render.ice_color_collection.length; i++) {
        render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i], 0, render.font.height, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height, 0, 0, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height);
        render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i], 0, render.font.height, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height, 0, 0, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height);
        render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i], 0, render.font.height, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height, 0, 0, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height);
        render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i], 0, render.font.height, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height, 0, 0, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height);
        if (i < render.ice_color_collection.length - 1) {
            render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i + 1], 0, 0, render.ice_color_collection[i + 1].width, render.font.height, 0, render.ice_color_collection[i].height - render.font.height, render.ice_color_collection[i].width, render.font.height);
            render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i + 1], 0, 0, render.preview_collection[i + 1].width, render.font.height, 0, render.preview_collection[i].height - render.font.height, render.preview_collection[i].width, render.font.height);
            render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i + 1], 0, 0, render.blink_on_collection[i + 1].width, render.font.height, 0, render.blink_on_collection[i].height - render.font.height, render.blink_on_collection[i].width, render.font.height);
            render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i + 1], 0, 0, render.blink_off_collection[i + 1].width, render.font.height, 0, render.blink_off_collection[i].height - render.font.height, render.blink_off_collection[i].width, render.font.height);
        }
    }
    for (let x = 0; x < doc.columns; x++) render_at(render, x, doc.rows - 1, doc.data[(doc.rows - 1) * doc.columns + x], doc.c64_background);
}

function render_scroll_canvas_down(doc, render) {
    for (let i = render.ice_color_collection.length - 1; i >= 0; i--) {
        const ice_color_ctx = render.ice_color_collection[i].getContext("2d");
        const preview_collection_ctx = render.preview_collection[i].getContext("2d");
        const blink_on_ctx = render.blink_on_collection[i].getContext("2d");
        const blink_off_ctx = render.blink_off_collection[i].getContext("2d");
        ice_color_ctx.drawImage(render.ice_color_collection[i], 0, 0, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height, 0, render.font.height, render.ice_color_collection[i].width, render.ice_color_collection[i].height - render.font.height);
        preview_collection_ctx.drawImage(render.preview_collection[i], 0, 0, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height, 0, render.font.height, render.preview_collection[i].width, render.preview_collection[i].height - render.font.height);
        blink_on_ctx.drawImage(render.blink_on_collection[i], 0, 0, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height, 0, render.font.height, render.blink_on_collection[i].width, render.blink_on_collection[i].height - render.font.height);
        blink_off_ctx.drawImage(render.blink_off_collection[i], 0, 0, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height, 0, render.font.height, render.blink_off_collection[i].width, render.blink_off_collection[i].height - render.font.height);
        if (i > 0) {
            ice_color_ctx.drawImage(render.ice_color_collection[i - 1], 0, render.ice_color_collection[i - 1].height - render.font.height, render.ice_color_collection[i - 1].width, render.font.height, 0, 0, render.ice_color_collection[i].width, render.font.height);
            preview_collection_ctx.drawImage(render.preview_collection[i - 1], 0, render.preview_collection[i - 1].height - render.font.height, render.preview_collection[i - 1].width, render.font.height, 0, 0, render.preview_collection[i].width, render.font.height);
            blink_on_ctx.drawImage(render.blink_on_collection[i - 1], 0, render.blink_on_collection[i - 1].height - render.font.height, render.blink_on_collection[i - 1].width, render.font.height, 0, 0, render.blink_on_collection[i].width, render.font.height);
            blink_off_ctx.drawImage(render.blink_off_collection[i - 1], 0, render.blink_off_collection[i - 1].height - render.font.height, render.blink_off_collection[i - 1].width, render.font.height, 0, 0, render.blink_off_collection[i].width, render.font.height);
        }
    }
    for (let x = 0; x < doc.columns; x++) render_at(render, x, 0, doc.data[x], doc.c64_background);
}

function render_scroll_canvas_left(doc, render) {
    for (let i = 0; i < render.ice_color_collection.length; i++) {
        render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i], render.font.width, 0, render.ice_color_collection[i].width - render.font.width, render.ice_color_collection[i].height, 0, 0, render.ice_color_collection[i].width - render.font.width, render.ice_color_collection[i].height);
        render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i], render.font.width, 0, render.preview_collection[i].width - render.font.width, render.preview_collection[i].height, 0, 0, render.preview_collection[i].width - render.font.width, render.preview_collection[i].height);
        render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i], render.font.width, 0, render.blink_on_collection[i].width - render.font.width, render.blink_on_collection[i].height, 0, 0, render.blink_on_collection[i].width - render.font.width, render.blink_on_collection[i].height);
        render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i], render.font.width, 0, render.blink_off_collection[i].width - render.font.width, render.blink_off_collection[i].height, 0, 0, render.blink_off_collection[i].width - render.font.width, render.blink_off_collection[i].height);
    }
    for (let y = 0; y < doc.rows; y++) render_at(render, doc.columns - 1, y, doc.data[y * doc.columns + doc.columns - 1], doc.c64_background);
}

function render_scroll_canvas_right(doc, render) {
    for (let i = 0; i < render.ice_color_collection.length; i++) {
        render.ice_color_collection[i].getContext("2d").drawImage(render.ice_color_collection[i], 0, 0, render.ice_color_collection[i].width - render.font.width, render.ice_color_collection[i].height, render.font.width, 0, render.ice_color_collection[i].width - render.font.width, render.ice_color_collection[i].height);
        render.preview_collection[i].getContext("2d").drawImage(render.preview_collection[i], 0, 0, render.preview_collection[i].width - render.font.width, render.preview_collection[i].height, render.font.width, 0, render.preview_collection[i].width - render.font.width, render.preview_collection[i].height);
        render.blink_on_collection[i].getContext("2d").drawImage(render.blink_on_collection[i], 0, 0, render.blink_on_collection[i].width - render.font.width, render.blink_on_collection[i].height, render.font.width, 0, render.blink_on_collection[i].width - render.font.width, render.blink_on_collection[i].height);
        render.blink_off_collection[i].getContext("2d").drawImage(render.blink_off_collection[i], 0, 0, render.blink_off_collection[i].width - render.font.width, render.blink_off_collection[i].height, render.font.width, 0, render.blink_off_collection[i].width - render.font.width, render.blink_off_collection[i].height);
    }
    for (let y = 0; y < doc.rows; y++) render_at(render, 0, y, doc.data[y * doc.columns], doc.c64_background);
}

function make_layer(name, columns, rows) {
    return {
        name,
        visible: true,
        locked: false,
        opacity: 1.0,
        blend_mode: BLEND_MODES.NORMAL,
        offset_x: 0,
        offset_y: 0,
        data: new Array(columns * rows).fill(null),
    };
}

function composite_cell_at(layers, i, extended_colors) {
    let cell = null;
    for (let l = 0; l < layers.length; l++) {
        const layer = layers[l];
        if (!layer.visible) continue;
        cell = composite_block(layer.data[i], cell, layer.opacity, layer.blend_mode, extended_colors);
    }
    return cell || {fg: 7, bg: 0, code: 32};
}

function composite_layers(layers, columns, rows, extended_colors) {
    const size = columns * rows;
    const result = new Array(size);
    for (let i = 0; i < size; i++) result[i] = composite_cell_at(layers, i, extended_colors);
    return result;
}

function new_document({columns = 80, rows = 100, title = "", author = "", group = "", date = "", palette = ega, font_name = "IBM VGA", ice_colors = false, extended_colors, use_9px_font = false, comments = "", data, layers, c64_background = undefined} = {}) {
    const auto_ext = (extended_colors !== undefined) ? extended_colors
        : layers ? layers.some(l => l.data && l.data.some(b => b && (b.fg_rgb || b.bg_rgb || b.fg_idx !== undefined || b.bg_idx !== undefined)))
        : (data ? data.some(b => b.fg_rgb || b.bg_rgb || b.fg_idx !== undefined || b.bg_idx !== undefined) : false);
    const doc = {columns, rows, title, author, group, date: (date != "") ? date : current_date(), palette, font_name, ice_colors, extended_colors: auto_ext, use_9px_font, comments, c64_background};
    if (layers) {
        doc.layers = layers;
        doc.data = composite_layers(layers, columns, rows, auto_ext);
    } else {
        if (!data || data.length != columns * rows) {
            doc.data = new Array(columns * rows);
            for (let i = 0; i < doc.data.length; i++) doc.data[i] = {fg: 7, bg: 0, code: 32};
        } else {
            doc.data = data;
        }
        const bg_layer = make_layer("Background", columns, rows);
        bg_layer.data = doc.data;
        doc.layers = [bg_layer];
    }
    return doc;
}

function clone_document(doc) {
    return new_document({columns: doc.columns, rows: doc.rows, title: doc.title, author: doc.author, group: doc.group, date: doc.data, palette: doc.palette, font_name: doc.font_name, ice_colors: doc.ice_colors, extended_colors: doc.extended_colors, use_9px_font: doc.use_9px_font, comments: doc.comments, data: doc.data});
}

function get_data_url(canvases) {
    return join_canvases(canvases).toDataURL("image/png");
}

function compress(doc) {
    const compressed_data = {code: [], fg: [], bg: [], ext: []};
    for (let i = 0, code_repeat = 0, fg_repeat = 0, bg_repeat = 0; i < doc.data.length; i++) {
        const block = doc.data[i];
        if (block.fg_rgb || block.bg_rgb || block.fg_idx !== undefined || block.bg_idx !== undefined) {
            compressed_data.ext.push([i, block.fg_rgb, block.bg_rgb, block.fg_idx, block.bg_idx]);
        }
        if (i + 1 == doc.data.length) {
            compressed_data.code.push([block.code, code_repeat]);
            compressed_data.fg.push([block.fg, fg_repeat]);
            compressed_data.bg.push([block.bg, bg_repeat]);
        } else {
            const next_block = doc.data[i + 1];
            if (block.code != next_block.code) {
                compressed_data.code.push([block.code, code_repeat]);
                code_repeat = 0;
            } else {
                code_repeat += 1;
            }
            if (block.fg != next_block.fg) {
                compressed_data.fg.push([block.fg, fg_repeat]);
                fg_repeat = 0;
            } else {
                fg_repeat += 1;
            }
            if (block.bg != next_block.bg) {
                compressed_data.bg.push([block.bg, bg_repeat]);
                bg_repeat = 0;
            } else {
                bg_repeat += 1;
            }
        }
    }
    return {columns: doc.columns, rows: doc.rows, title: doc.title, author: doc.author, group: doc.group, date: doc.date, palette: doc.palette, font_name: doc.font_name, ice_colors: doc.ice_colors, extended_colors: doc.extended_colors, use_9px_font: doc.use_9px_font, comments: doc.comments, compressed_data, c64_background: doc.c64_background};
}

function uncompress(doc) {
    if (doc.compressed_data) {
        const codes = [];
        const fgs = [];
        const bgs = [];
        for (const code of doc.compressed_data.code) {
            for (let i = 0; i <= code[1]; i++) codes.push(code[0]);
        }
        for (const fg of doc.compressed_data.fg) {
            for (let i = 0; i <= fg[1]; i++) fgs.push(fg[0]);
        }
        for (const bg of doc.compressed_data.bg) {
            for (let i = 0; i <= bg[1]; i++) bgs.push(bg[0]);
        }
        doc.data = new Array(codes.length);
        for (let i = 0; i < doc.data.length; i++) doc.data[i] = {code: codes[i], fg: fgs[i], bg: bgs[i]};
        if (doc.compressed_data.ext) {
            for (const [i, fg_rgb, bg_rgb, fg_idx, bg_idx] of doc.compressed_data.ext) {
                if (doc.data[i]) { doc.data[i].fg_rgb = fg_rgb; doc.data[i].bg_rgb = bg_rgb; doc.data[i].fg_idx = fg_idx; doc.data[i].bg_idx = bg_idx; }
            }
        }
        delete doc.compressed_data;
        if (!doc.extended_colors) {
            doc.extended_colors = doc.data.some(b => b.fg_rgb || b.bg_rgb || b.fg_idx !== undefined || b.bg_idx !== undefined);
        }
    }
    return doc;
}

function get_blocks(doc, sx, sy, dx, dy, opts = {}) {
    dx = Math.min(doc.columns - 1, dx);
    dy = Math.min(doc.rows - 1, dy);
    const columns = dx - sx + 1;
    const rows = dy - sy + 1;
    const blocks = {columns, rows, data: new Array(columns * rows), ...opts};
    for (let y = sy, i = 0; y <= dy; y++) {
        for (let x = sx; x <= dx; x++, i++) {
            const cell = doc.data[y * doc.columns + x];
            blocks.data[i] = cell ? Object.assign({}, cell) : null;
        }
    }
    return blocks;
}

function get_all_blocks(doc) {
    return get_blocks(doc, 0, 0, doc.columns - 1, doc.rows -1);
}

function export_as_png(doc, render, file) {
    const base64_string = get_data_url(doc.ice_colors ? render.ice_color_collection : render.blink_off_collection).split(";base64,").pop();
    fs.writeFileSync(file, base64_string, "base64");
}

function export_as_apng(render, file) {
    const blink_off = join_canvases(render.blink_off_collection).getContext("2d").getImageData(0, 0, render.width, render.height).data;
    const blink_on = join_canvases(render.blink_on_collection).getContext("2d").getImageData(0, 0, render.width, render.height).data;
    const bytes = upng.encode([blink_off.buffer, blink_on.buffer], render.width, render.height, 16, [300, 300]);
    fs.writeFileSync(file, Buffer.from(bytes));
}

function cursor_move_buf(row, col) {
    return Buffer.from(`\x1b[${row};${col}H`, "ascii");
}

function cells_equal(a, b) {
    const def = {fg: 7, bg: 0, code: 32};
    const A = a || def, B = b || def;
    if (A.code !== B.code || A.fg !== B.fg || A.bg !== B.bg) return false;
    if (A.fg_idx !== B.fg_idx || A.bg_idx !== B.bg_idx) return false;
    const rgb_eq = (x, y) => (!x && !y) || (x && y && x.r === y.r && x.g === y.g && x.b === y.b);
    return rgb_eq(A.fg_rgb, B.fg_rgb) && rgb_eq(A.bg_rgb, B.bg_rgb);
}

// Generate a differential sub-frame: only cells that changed vs prev_data.
// No frame boundary marker — character events stream continuously, matching TheDraw .ANS output.
function generate_diff_frame_stream(prev_data, curr_data, columns, rows, opts) {
    const {ice_colors = false, extended_colors = false, c64_background} = opts || {};
    const parts = [];
    for (let row = 0; row < rows; row++) {
        const base = row * columns;
        let first = -1, last = -1;
        for (let col = 0; col < columns; col++) {
            if (!cells_equal(prev_data[base + col], curr_data[base + col])) {
                if (first === -1) first = col;
                last = col;
            }
        }
        if (first === -1) continue;
        parts.push(cursor_move_buf(row + 1, first + 1));
        const span = last - first + 1;
        const row_doc = {
            columns: span, rows: 1,
            data: curr_data.slice(base + first, base + first + span),
            ice_colors, extended_colors, c64_background,
        };
        const enc = encode_as_ansi(row_doc, true);
        parts.push(Buffer.isBuffer(enc) ? enc : Buffer.from(enc, "binary"));
    }
    return Buffer.concat(parts);
}

// Emit non-black cells from data in the given index order, preceded by ESC[40m+ESC[2J.
// Skips default black spaces since the screen is already black after the clear.
function emit_cells_ordered(data, columns, rows, opts, indices) {
    const {ice_colors = false, extended_colors = false, c64_background} = opts || {};
    const parts = [Buffer.from([27, 91, 52, 48, 109, 27, 91, 50, 74])]; // ESC[40m + ESC[2J
    for (const i of indices) {
        const cell = data[i];
        if (!cell || (cell.code === 32 && cell.bg === 0 && !cell.bg_rgb && cell.bg_idx === undefined)) continue;
        parts.push(cursor_move_buf(Math.floor(i / columns) + 1, (i % columns) + 1));
        const enc = encode_as_ansi({columns: 1, rows: 1, data: [cell], ice_colors, extended_colors, c64_background}, true);
        parts.push(Buffer.isBuffer(enc) ? enc : Buffer.from(enc, "binary"));
    }
    return Buffer.concat(parts);
}

// Generate a streaming ANSI byte sequence for a single frame with the chosen reveal effect.
function generate_frame_stream(frame, columns, rows, opts, effect) {
    const {ice_colors = false, extended_colors = false, c64_background} = opts || {};
    const data = composite_layers(frame.layers, columns, rows, extended_colors);
    const parts = [];
    const clear = Buffer.from([27, 91, 52, 48, 109, 27, 91, 50, 74]); // ESC[40m + ESC[2J

    const emit_rows = (row_order) => {
        parts.push(clear);
        for (const row of row_order) {
            parts.push(cursor_move_buf(row + 1, 1));
            const row_doc = {columns, rows: 1, data: data.slice(row * columns, (row + 1) * columns), ice_colors, extended_colors, c64_background};
            const enc = encode_as_ansi(row_doc, true);
            parts.push(Buffer.isBuffer(enc) ? enc : Buffer.from(enc, "binary"));
        }
    };

    if (effect === "instant") {
        parts.push(Buffer.from([27, 91, 50, 74])); // ESC[2J
        const enc = encode_as_ansi({columns, rows, data, ice_colors, extended_colors, c64_background}, true);
        parts.push(Buffer.isBuffer(enc) ? enc : Buffer.from(enc, "binary"));

    } else if (effect === "wipe_down") {
        emit_rows(Array.from({length: rows}, (_, r) => r));

    } else if (effect === "wipe_up") {
        emit_rows(Array.from({length: rows}, (_, r) => rows - 1 - r));

    } else if (effect === "wipe_right") {
        const idx = [];
        for (let c = 0; c < columns; c++) for (let r = 0; r < rows; r++) idx.push(r * columns + c);
        return emit_cells_ordered(data, columns, rows, opts, idx);

    } else if (effect === "wipe_left") {
        const idx = [];
        for (let c = columns - 1; c >= 0; c--) for (let r = 0; r < rows; r++) idx.push(r * columns + c);
        return emit_cells_ordered(data, columns, rows, opts, idx);

    } else if (effect === "diagonal") {
        const all = [];
        for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) all.push({i: r * columns + c, k: r + c});
        all.sort((a, b) => a.k - b.k);
        return emit_cells_ordered(data, columns, rows, opts, all.map(x => x.i));

    } else if (effect === "starburst") {
        const cx = (columns - 1) / 2, cy = (rows - 1) / 2;
        const all = [];
        for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++)
            all.push({i: r * columns + c, d: (r - cy) ** 2 + (c - cx) ** 2});
        all.sort((a, b) => a.d - b.d);
        return emit_cells_ordered(data, columns, rows, opts, all.map(x => x.i));

    } else if (effect === "scramble") {
        const idx = Array.from({length: rows * columns}, (_, i) => i);
        for (let i = idx.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [idx[i], idx[j]] = [idx[j], idx[i]];
        }
        return emit_cells_ordered(data, columns, rows, opts, idx);

    } else if (effect === "checkerboard") {
        const even = [], odd = [];
        for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++)
            ((r + c) % 2 === 0 ? even : odd).push(r * columns + c);
        return emit_cells_ordered(data, columns, rows, opts, [...even, ...odd]);

    } else {
        // inchworm (default): clear then reveal row by row with authentic ESC[s+\n+ESC[u
        parts.push(clear);
        for (let row = 0; row < rows; row++) {
            parts.push(cursor_move_buf(row + 1, 1));
            const row_doc = {columns, rows: 1, data: data.slice(row * columns, (row + 1) * columns), ice_colors, extended_colors, c64_background};
            const enc = encode_as_ansi(row_doc, true);
            parts.push(Buffer.isBuffer(enc) ? enc : Buffer.from(enc, "binary"));
            if (row < rows - 1) parts.push(Buffer.from([27, 91, 115, 10, 27, 91, 117])); // ESC[s + \n + ESC[u
        }
    }
    return Buffer.concat(parts);
}

// Generate the full animation byte stream from all frames (used for playback and export).
// Frames with scene_break===false emit a differential sub-frame (ESC[H + changed cells only).
// All other frames (scene_break===true, undefined, or first frame) emit a full scene clear+draw.
function generate_animation_stream(doc_obj) {
    const anim = doc_obj.animation;
    if (!anim || !anim.frames.length) return null;
    const {columns, rows} = doc_obj;
    const opts = {
        ice_colors: doc_obj.ice_colors,
        extended_colors: doc_obj.extended_colors,
        c64_background: doc_obj.c64_background,
    };
    const parts = [];
    let prev_data = null;
    for (const f of anim.frames) {
        const curr_data = composite_layers(f.layers, columns, rows, opts.extended_colors);
        if (f.scene_break === false && prev_data !== null) {
            parts.push(generate_diff_frame_stream(prev_data, curr_data, columns, rows, opts));
        } else {
            parts.push(generate_frame_stream(f, columns, rows, opts, f.reveal || "inchworm"));
        }
        prev_data = curr_data;
    }
    return Buffer.concat(parts);
}

function export_as_ansimation(doc_obj, file) {
    const stream = generate_animation_stream(doc_obj);
    if (stream) fs.writeFileSync(file, stream);
}

function remove_ice_color_for_block(block) {
    if (block.fg == block.bg) {
        return {fg: block.bg, bg: 0, code: 219};
    }
    switch (block.code) {
        case 0: case 32: case 255:
            return {fg: block.bg, bg: 0, code: 219};
        case 219:
            return {fg: block.fg, bg: 0, code: 219};

    }
    if (block.fg < 8) {
        switch (block.code) {
            case 176: return {fg: block.bg, bg: block.fg, code: 178};
            case 177: return {fg: block.bg, bg: block.fg, code: 177};
            case 178: return {fg: block.bg, bg: block.fg, code: 176};
            case 220: return {fg: block.bg, bg: block.fg, code: 223};
            case 221: return {fg: block.bg, bg: block.fg, code: 222};
            case 222: return {fg: block.bg, bg: block.fg, code: 221};
            case 223: return {fg: block.bg, bg: block.fg, code: 220};
        }
    }
    return {fg: block.fg, bg: block.bg - 8, code: block.code};
}

function remove_ice_colors(doc) {
    const new_doc = {columns: doc.columns, rows: doc.rows, data: new Array(doc.data.length), palette: doc.palette, font_name: doc.font_name, use_9px_font: doc.use_9px_font, ice_colors: false};
    doc.data.forEach((block, index) => {
        if (block.bg >= 8) {
            new_doc.data[index] = remove_ice_color_for_block(block);
        } else {
            new_doc.data[index] = Object.assign(block);
        }
    });
    return new_doc;
}

module.exports = {Font, read_bytes, read_file, write_file, animate, render, render_split, render_at, render_insert_column, render_delete_column, render_insert_row, render_delete_row, new_document, clone_document, resize_canvas, cp437_to_unicode, cp437_to_unicode_bytes, unicode_to_cp437, render_blocks, merge_blocks, flip_code_x, flip_x, flip_y, rotate, insert_column, insert_row, delete_column, delete_row, scroll_canvas_up, scroll_canvas_down, scroll_canvas_left, scroll_canvas_right, render_scroll_canvas_up, render_scroll_canvas_down, render_scroll_canvas_left, render_scroll_canvas_right, get_data_url, ega, c64, convert_ega_to_style, compress, uncompress, get_blocks, get_all_blocks, export_as_png, export_as_apng, export_as_ansimation, generate_animation_stream, IncrementalAnsiParser, has_ansi_palette, has_c64_palette, encode_as_bin, encode_as_xbin, encode_as_ansi, remove_ice_colors, make_layer, composite_cell_at, composite_layers, BLEND_MODES, encode_as_mob};
