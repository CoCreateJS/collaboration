const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const workspace = path.resolve(__dirname, "../../..");
const editorEntry = require.resolve("@cocreate/editor", { paths: [workspace] });
const crdtEntry = path.resolve(__dirname, "../src/index.js");
const editorSource = path.dirname(editorEntry);
const field = { array: "notes", object: "record", key: "content", read: "false", realtime: true };

function setup({ frame = "local", client = frame } = {}) {
    let counter = 0;
    const events = [], packets = [], requests = [], listeners = {};
    const socket = {
        clientId: client,
        frameId: frame,
        listen: (name, fn) => listeners[name] = fn,
        send: packet => packets.push(structuredClone(packet))
    };
    const db = { execute: async request => {
        requests.push(structuredClone(request));
        return { object: [] };
    } };
    const context = vm.createContext({
        getValueFromObject: (object, key) => object?.[key],
        uuid: () => "uuid",
        ulid: () => String(++counter).padStart(26, "0"),
        ulidDecode: id => Number(id.slice(0, 10)),
        localStorage: { getItem: () => "user" },
        console,
        crypto: require("node:crypto").webcrypto,
        TextEncoder,
        CustomEvent: class {
            constructor(name, options) { this.type = name; this.detail = options.detail; }
        },
        attachCursorOverlay() {},
        publishCursorSelections() {},
        window: { CoCreate: { db, socket },
            dispatchEvent: event => events.push(event) }
    });
    const source = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8")
        .replace(/^import .*;\n/gm, "")
        .replace(/^export \{ attachEditorCursors \};\n/gm, "")
        .replace(/export default (.*);/, "globalThis.api = $1;");
    const sequence = fs.readFileSync(path.join(__dirname, "../src/sequence.js"), "utf8")
        .replace(/^export /gm, "");
    const selection = fs.readFileSync(path.join(__dirname, "../src/selection.js"), "utf8")
        .replace(/^export /gm, "")
        .replace(/^import .*;\n/gm, "");
    const runs = fs.readFileSync(path.join(__dirname, "../src/runs.js"), "utf8")
        .replace(/^export /gm, "");
    vm.runInContext(`${sequence}\n${selection}\n${runs}\n${source}`, context);
    return {
        api: context.api,
        events,
        packets,
        requests,
        remote: (data, socketId) => listeners.crdt({ data: structuredClone(data), socketId })
    };
}

test("the current Editor input adapter captures async selection and CRDT avoids a duplicate selection packet", async () => {
    const { bindEditorInput } = await import(pathToFileURL(path.join(editorSource, "events.js")));
    const crdt = setup();
    await crdt.api.updateText({ ...field, start: 0, value: "ab" });
    crdt.packets.length = 0;
    crdt.events.length = 0;
    let value = "ab";
    let submitted;
    let finishUpdate;
    const updateFinished = new Promise(resolve => finishUpdate = resolve);
    const element = new EventTarget();
    const binding = bindEditorInput(element, {
        readValue: () => value,
        getSelection: async () => ({ start: 2, end: 2, anchor: 2, head: 2 }),
        onUpdate: async change => {
            submitted = change;
            try {
                await crdt.api.updateText({ ...field, start: change.start, length: change.length,
                    value: change.value, string: change.string,
                    captureSelection: () => ({ anchor: 3, head: 3 }) });
            } finally {
                finishUpdate();
            }
        }
    });
    element.dispatchEvent(new Event("beforeinput", { cancelable: true }));
    value = "abx";
    const input = new Event("input");
    Object.assign(input, { inputType: "insertText", data: "x" });
    element.dispatchEvent(input);
    await updateFinished;
    await crdt.api.updateSelection({ ...field, selection: { anchor: 3, head: 3 } });
    binding.disconnect();

    assert.deepEqual({ start: submitted.start, length: submitted.length, value: submitted.value },
        { start: 2, length: 0, value: "x" });
    assert.equal(await crdt.api.getText(field), "abx");
    assert.equal(crdt.packets.length, 1, "the same post-edit selection is not broadcast twice");
    assert.deepEqual({ ...crdt.events.find(event => event.type === "cocreate-crdt-selection").detail.resolved },
        { anchor: 3, head: 3, start: 3, end: 3 });
});

test("current Editor selection APIs preserve rich anchor direction and expose native text offsets", async () => {
    const { getSelection } = await import(pathToFileURL(path.join(editorSource, "selection.js")));
    const input = { selectionStart: 1, selectionEnd: 4, selectionDirection: "backward" };
    assert.deepEqual(getSelection(input), { start: 1, end: 4 });

    const textNode = { data: "abcd" };
    const root = { ownerDocument: null, contains: node => node === textNode };
    const nativeSelection = { rangeCount: 1, anchorNode: textNode, anchorOffset: 4,
        focusNode: textNode, focusOffset: 1 };
    const document = {
        getSelection: () => nativeSelection,
        createRange: () => ({
            selectNodeContents() {},
            setEnd(node, offset) { this.node = node; this.offset = offset; },
            toString() { return this.node.data.slice(0, this.offset); }
        })
    };
    root.ownerDocument = document;
    assert.deepEqual(getSelection(root), { start: 1, end: 4, anchor: 4, head: 1 });
});

test("CRDT publishes field identity, collaborator presence, and resolved selections for Cursors", async () => {
    const previousWindow = globalThis.window;
    const cursorListeners = new Map();
    const dispatches = [];
    globalThis.window = {
        CoCreate: { socket: { listen() {} } },
        addEventListener: (name, listener) => cursorListeners.set(name, listener),
        dispatchEvent: event => { dispatches.push(event); return true; }
    };
    try {
        const crdt = await import(`${pathToFileURL(crdtEntry).href}?cl031`);
        assert.equal(typeof crdt.attachEditorCursors, "function");
        assert.equal(crdt.default.attachEditorCursors, crdt.attachEditorCursors);
        assert.equal(cursorListeners.has("cocreate-crdt-selection"), false);
        assert.equal(cursorListeners.has("cocreate-editor-cursor-init"), false);
        assert.equal(cursorListeners.has("cocreate-editor-cursor-remove"), false);
        assert.equal(cursorListeners.has("cocreate-editor-cursor-request"), false);
        assert.equal(dispatches.some(event => event.type === "cocreate-editor-cursor-request"), false);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    const writer = setup({ frame: "writer-frame", client: "writer-client" });
    const viewer = setup({ frame: "viewer-frame", client: "viewer-client" });
    await writer.api.updateText({ ...field, start: 0, value: "abcd",
        selection: { anchor: 3, head: 1 }, presence: { userName: "Alice", color: "blue" } });
    await viewer.api.getText(field);
    viewer.remote(writer.packets[0].data, "socket-writer");

    const event = viewer.events.filter(item => item.type === "cocreate-crdt-selection").at(-1).detail;
    assert.deepEqual({ array: event.array, object: event.object, key: event.key },
        { array: field.array, object: field.object, key: field.key });
    assert.equal(event.socketId, "socket-writer");
    assert.equal(event.clientId, "writer-client");
    assert.equal(event.frameId, "writer-frame");
    assert.deepEqual({ ...event.resolved }, { anchor: 3, head: 1, start: 1, end: 3 });
    assert.equal(event.presence.userName, "Alice");
    assert.equal(viewer.api.getSelections({ ...field, key: "another-field" }).length, 0);

    await writer.api.updateSelection({ ...field, selection: null });
    viewer.remote(writer.packets[1].data, "socket-writer");
    const cleared = viewer.events.filter(item => item.type === "cocreate-crdt-selection").at(-1).detail;
    assert.equal(cleared.selection, null);
    assert.equal(cleared.resolved, null);
});

test("clearing a CRDT selection allows the same position to be shared again", async () => {
    const client = setup();
    await client.api.updateText({ ...field, start: 0, value: "abcd" });
    client.packets.length = 0;
    client.events.length = 0;
    const position = { ...field, selection: { anchor: 3, head: 1 } };
    await client.api.updateSelection(position);
    await client.api.updateSelection({ ...field, selection: null });
    assert.equal(client.api.getSelection(field), null);
    await client.api.updateSelection(position);

    assert.equal(client.packets.length, 3);
    assert.deepEqual({ ...client.api.getSelection(field) }, { anchor: 3, head: 1, start: 1, end: 3 });
    const events = client.events.filter(event => event.type === "cocreate-crdt-selection");
    assert.equal(events.length, 3);
    assert.equal(events[1].detail.selection, null);
    assert.deepEqual({ ...events[2].detail.resolved }, { anchor: 3, head: 1, start: 1, end: 3 });
});
