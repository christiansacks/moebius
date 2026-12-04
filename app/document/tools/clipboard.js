const electron = require("electron");
const libtextmode = require("../../libtextmode/libtextmode");
const doc = require("../doc");
const palette = require("../palette");

async function copy(blocks) {
    const text = [];
    for (let y = 0, i = 0; y < blocks.rows; y++) {
        text.push("");
        for (let x = 0; x < blocks.columns; x++, i++) {
            text[text.length - 1] += libtextmode.cp437_to_unicode(blocks.data[i].code);
        }
    }
    // Blocks travel as base64 in a data attribute: HTML clipboards get re-wrapped / re-escaped
    // by the OS (notably macOS), which breaks raw JSON but leaves base64 untouched.
    const payload = Buffer.from(JSON.stringify(blocks), "utf8").toString("base64");
    await electron.ipcRenderer.invoke("clipboard_write", {text: text.join("\r\n"), html: `<div data-moebius-blocks="${payload}"></div>`});
}

function valid_blocks(blocks) {
    return blocks && blocks.columns && blocks.rows && Array.isArray(blocks.data) && (blocks.data.length == blocks.columns * blocks.rows);
}

function read_clipboard_blocks(html) {
    if (!html) return;
    try {
        const match = html.match(/data-moebius-blocks=["']([A-Za-z0-9+/=]+)["']/);
        // legacy format (raw JSON after a leading tag) still accepted
        const json = match ? Buffer.from(match[1], "base64").toString("utf8") : html.replace(/^<[^>]+>/, "");
        const blocks = JSON.parse(json);
        if (valid_blocks(blocks)) return blocks;
    } catch (err) {
        // not a Moebius payload, fall through to plain text
    }
}

async function paste_blocks() {
    const {text, html} = await electron.ipcRenderer.invoke("clipboard_read");
    const clipboard_blocks = read_clipboard_blocks(html);
    if (clipboard_blocks) return clipboard_blocks;
    {
        if (text.length) {
            const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
            if (!lines.length) return;
            const columns = Math.max.apply(null, lines.map((line) => line.length));
            const rows = lines.length;
            const data = new Array(columns * rows);
            const {fg, bg} = palette;
            for (let y = 0, i = 0; y < rows; y++) {
                for (let x = 0; x < columns; x++, i++) {
                    data[i] = {code: (x >= lines[y].length) ? 32 : lines[y].charCodeAt(x), fg, bg};
                }
            }
            return {columns, rows, data};
        }
    }
}

async function paste(x, y) {
    const blocks = await paste_blocks();
    if (!blocks) return;
    doc.place(blocks, x, y);
}

module.exports = {copy, paste_blocks, paste};
