const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const workspace = path.resolve(root, "../..");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ||
    path.join(workspace, "modules/editor/node_modules/playwright-core"));

test("the ESM package exposes named and default attachEditorCursors APIs", async () => {
    const previousWindow = globalThis.window;
    globalThis.window = { CoCreate: { socket: { listen() {} } }, addEventListener() {}, dispatchEvent() {} };
    try {
        const module = await import(`${pathToFileURL(path.join(root, "src/index.js")).href}?cl022`);
        assert.equal(typeof module.attachEditorCursors, "function");
        assert.equal(module.attachEditorCursors.length, 3);
        assert.equal(typeof module.default, "object");
        assert.equal(module.default.attachEditorCursors, module.attachEditorCursors);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }
});

async function buildBrowserBundle(outputPath) {
    const webpack = require(path.join(root, "node_modules/webpack"));
    const { EsbuildPlugin } = require(path.join(root, "node_modules/esbuild-loader"));
    const configure = require(path.join(root, "webpack.config.js"));
    const config = await configure({}, { mode: "production" });
    config.plugins = config.plugins.filter(plugin => plugin.constructor.name !== "FileUploader");
    // The installed esbuild-loader requires explicit booleans for these options.
    config.module.rules[0].use.options.minify = false;
    config.optimization.minimizer = [new EsbuildPlugin({ target: "es2017", minify: true })];
    config.output.path = outputPath;
    config.output.library = { name: "CursorsTestBundle", type: "window" };
    delete config.output.libraryExport;
    config.devtool = false;

    const compiler = webpack(config);
    try {
        const stats = await new Promise((resolve, reject) => compiler.run((error, result) => {
            if (error) return reject(error);
            if (result.hasErrors()) return reject(new Error(result.toString({ all: false, errors: true })));
            resolve(result);
        }));
        return stats.compilation.getAssets().find(asset => asset.name.endsWith(".min.js")).name;
    } finally {
        await new Promise((resolve, reject) => compiler.close(error => error ? reject(error) : resolve()));
    }
}

test("browser cursor rendering, authoritative selections, clipping, and lifecycle", async t => {
    const outputPath = fs.mkdtempSync(path.join(os.tmpdir(), "cursors-tests-"));
    let browser;
    let server;
    try {
        const filename = await buildBrowserBundle(outputPath);
        const bundle = fs.readFileSync(path.join(outputPath, filename));
        server = http.createServer((request, response) => {
            if (request.url === "/bundle.js") {
                response.writeHead(200, { "content-type": "application/javascript" });
                return response.end(bundle);
            }
            response.writeHead(200, { "content-type": "text/html" });
            response.end("<!doctype html><html><body></body></html>");
        });
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        const result = await page.evaluate(async () => {
            const roots = [];
            const last = list => list[list.length - 1];
            const nativeAttachShadow = Element.prototype.attachShadow;
            Element.prototype.attachShadow = function (options) {
                const root = nativeAttachShadow.call(this, options);
                roots.push(root);
                return root;
            };
            const requests = [];
            window.addEventListener("cocreate-editor-cursor-request", () => requests.push(true));
            const nativeWindowAdd = window.addEventListener.bind(window);
            const retiredEvents = new Set(["cocreate-editor-cursor-init", "cocreate-editor-cursor-remove",
                "cocreate-editor-cursor-request"]);
            let selectionListenerAdds = 0, lifecycleListenerAdds = 0;
            window.addEventListener = (type, ...args) => {
                if (type === "cocreate-crdt-selection") selectionListenerAdds++;
                if (retiredEvents.has(type)) lifecycleListenerAdds++;
                return nativeWindowAdd(type, ...args);
            };
            await new Promise((resolve, reject) => {
                const script = document.createElement("script");
                script.src = "/bundle.js";
                script.onload = resolve;
                script.onerror = reject;
                document.head.append(script);
            });
            const cursorSelectionListenerAdds = selectionListenerAdds;
            const cursorLifecycleListenerAdds = lifecycleListenerAdds;
            window.addEventListener = nativeWindowAdd;
            const api = window.CursorsTestBundle;
            const moduleApi = api.default || api;
            const attach = moduleApi.attachEditorCursors || api.attachEditorCursors;
            if (typeof attach !== "function") throw new Error("bundle did not expose attachEditorCursors");
            window.CoCreate ||= {};
            let receiveCollaborativeChange;
            window.CoCreate.db = { execute: async () => ({ object: [] }) };
            window.CoCreate.socket = {
                clientId: "local-client", frameId: "local-frame",
                listen: (name, callback) => { if (name === "crdt") receiveCollaborativeChange = callback; },
                send() {}
            };
            document.dispatchEvent(new Event("socketLoaded"));

            const makeHost = (id, text = "one two three four five six seven eight") => {
                const clip = document.createElement("div");
                clip.className = "clip";
                clip.style.cssText = "position:fixed;left:20px;top:20px;width:90px;height:45px;overflow:hidden";
                const host = document.createElement("div");
                host.id = id;
                host.contentEditable = "true";
                host.setAttribute("collaboration", "true");
                host.style.cssText = "position:relative;white-space:pre;overflow:visible;width:400px;font:16px monospace;line-height:20px";
                host.innerHTML = `<span>${text}</span>`;
                clip.append(host);
                document.body.append(clip);
                return { clip, host };
            };
            const rangeCalls = [];
            const getRange = (element, start, end) => {
                rangeCalls.push({ element, start, end });
                const doc = element.tagName === "IFRAME" ? element.contentDocument : element.ownerDocument;
                const text = element.tagName === "IFRAME"
                    ? doc.querySelector("#frame-text").firstChild
                    : element.querySelector("span").firstChild;
                const range = doc.createRange();
                range.setStart(text, start);
                range.setEnd(text, end);
                return range;
            };
            const field = (key = "body") => ({ array: "docs", object: "note", key });
            const seededFields = new Set();
            const fieldId = data => JSON.stringify([data.array, data.object, data.key]);
            const seedField = async data => {
                const id = fieldId(data);
                if (seededFields.has(id)) return;
                await moduleApi.updateText({ ...data, start: 0, length: 0,
                    value: "one two three four five six seven eight", realtime: false,
                    save: "false", crud: "false" });
                seededFields.add(id);
            };
            const selectionClocks = new Map();
            const publishRemoteSelection = async detail => {
                await seedField(detail);
                const id = JSON.stringify([fieldId(detail), detail.clientId, detail.frameId]);
                const selectionClock = (selectionClocks.get(id) || 0) + 1;
                selectionClocks.set(id, selectionClock);
                receiveCollaborativeChange({ socketId: detail.socketId, data: {
                    array: detail.array, object: detail.object, key: detail.key, type: "selection",
                    clientId: detail.clientId, frameId: detail.frameId, selectionClock,
                    selection: detail.selection === null ? null : {
                        anchor: detail.resolved.anchor, head: detail.resolved.head
                    }, presence: detail.presence
                }});
            };
            const selection = (key, clientId, frameId, anchor, head, extra = {}) => ({
                ...field(key), socketId: `${clientId}-${frameId}`, clientId, frameId,
                selection: { anchor: { left: null, right: null, affinity: "left" },
                    head: { left: null, right: null, affinity: "left" } },
                resolved: { anchor, head, start: Math.min(anchor, head), end: Math.max(anchor, head) },
                presence: { userName: clientId, color: "rgb(30, 60, 90)" }, ...extra
            });
            const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const markerCount = root => root.children.length;

            // Real Collaboration publications notify each matching snapshot-backed
            // attachment once, while public participant events retain their contract.
            const liveField = { array: "docs", object: "live", key: "body",
                scope: "cursor-refresh-test", realtime: true, save: "false", crud: "false" };
            await moduleApi.updateText({ ...liveField, start: 0, value: "one two three four five six seven eight" });
            seededFields.add(fieldId(liveField));
            const liveHostA = makeHost("host-live-a"), liveHostB = makeHost("host-live-b");
            const liveA = attach(liveHostA.host, liveField, getRange);
            const liveRootA = last(roots);
            const liveB = attach(liveHostB.host, liveField, getRange);
            const liveRootB = last(roots);
            await frame();
            let livePublicEvents = 0, reentered = false;
            const reentrantListener = ({ detail }) => {
                if (detail.clientId !== "remote-peer") return;
                livePublicEvents++;
                if (reentered) return;
                reentered = true;
                receiveCollaborativeChange({ socketId: "remote-socket", data: {
                    ...liveField, type: "selection", clientId: "remote-peer", frameId: "remote-frame",
                    selectionClock: 2, selection: { anchor: 5, head: 5 },
                    presence: { userName: "newest-publication", color: "rgb(10, 20, 30)" }
                }});
            };
            window.addEventListener("cocreate-crdt-selection", reentrantListener);
            receiveCollaborativeChange({ socketId: "remote-socket", data: {
                ...liveField, type: "selection", clientId: "remote-peer", frameId: "remote-frame",
                selectionClock: 1, selection: { anchor: 1, head: 1 },
                presence: { userName: "older-publication", color: "rgb(30, 40, 50)" }
            }});
            receiveCollaborativeChange({ socketId: "other-socket", data: {
                ...liveField, type: "selection", clientId: "other-peer", frameId: "other-frame",
                selectionClock: 1, selection: { anchor: 3, head: 3 },
                presence: { userName: "other-peer", color: "rgb(60, 70, 80)" }
            }});
            await moduleApi.updateText({ ...liveField, start: 0, value: "!" });
            await frame();
            window.removeEventListener("cocreate-crdt-selection", reentrantListener);
            const liveResolved = moduleApi.getSelections(liveField);
            const fieldRefreshLatestSnapshot = livePublicEvents === 4 &&
                liveRootA.children.length === 2 && liveRootB.children.length === 2 &&
                liveRootA.children[0]?.querySelector("span")?.textContent === "newest-publication" &&
                liveRootB.children[0]?.querySelector("span")?.textContent === "newest-publication" &&
                liveResolved.find(data => data.clientId === "remote-peer")?.resolved.anchor === 6;
            await moduleApi.updateText({ ...liveField, realtime: false, start: 0, length: 0, value: "?" });
            const currentAnchor = moduleApi.getSelections(liveField)
                .find(data => data.clientId === "remote-peer")?.resolved.anchor;
            const rangeCallStart = rangeCalls.length;
            liveA.refresh();
            await frame();
            const nonPublicationUsesCurrentSnapshot = currentAnchor === 7 &&
                rangeCalls.slice(rangeCallStart).some(call => call.element === liveHostA.host &&
                    call.start === currentAnchor && call.end === currentAnchor) &&
                liveRootA.children[0]?.querySelector("span")?.textContent === "newest-publication";
            receiveCollaborativeChange({ socketId: "remote-socket", data: {
                ...liveField, type: "selection", clientId: "remote-peer", frameId: "remote-frame",
                selectionClock: 3, selection: null,
                presence: { userName: "newest-publication", color: "rgb(10, 20, 30)" }
            }});
            await frame();
            const fieldRefreshClearSnapshot = liveRootA.children.length === 1 && liveRootB.children.length === 1;
            receiveCollaborativeChange({ socketId: "other-socket", data: {
                ...liveField, type: "selection", clientId: "other-peer", frameId: "other-frame",
                selectionClock: 2, selection: null,
                presence: { userName: "other-peer", color: "rgb(60, 70, 80)" }
            }});
            await frame();
            const allFieldSelectionsCleared = liveRootA.children.length === 0 && liveRootB.children.length === 0;
            liveA.destroy(); liveB.destroy(); liveHostA.clip.remove(); liveHostB.clip.remove();

            // Import-time handshake and direct public API lifecycle.
            const importRequestDispatched = requests.length === 1;
            const a = makeHost("host-a");
            const b = makeHost("host-b");
            b.host.setAttribute("cursors", "false");
            const instanceA = attach(a.host, field("body"), getRange);
            const instanceB = attach(b.host, field("other"), getRange);
            const rootA = roots[roots.length - 2], rootB = last(roots);
            await frame();
            const methodsReturned = typeof instanceA.refresh === "function" && typeof instanceA.destroy === "function";

            await publishRemoteSelection(selection("body", "peer-one", "remote-a", 1, 1));
            await publishRemoteSelection(selection("body", "peer-two", "remote-b", 0, 6));
            await moduleApi.updateSelection({ ...field("body"), realtime: true,
                selection: { anchor: 2, head: 2 }, presence: { userName: "local-user" } });
            await publishRemoteSelection(selection("other", "other-field", "remote-c", 1, 1));
            await frame();
            const multipleCollaborators = markerCount(rootA) === 3;
            const localParticipantExcluded = [...rootA.children].every(node =>
                node.querySelector("span")?.textContent !== "local-client");
            const collapsedCaretHasLabel = rootA.children[0]?.querySelector("span")?.textContent === "peer-one";
            const expandedRangeHasRangeAndCaret = rootA.children[1]?.style.opacity === "0.22" &&
                rootA.children[2]?.style.width === "2px";
            const fieldAndFrameFiltering = markerCount(rootB) === 0;
            const clipRect = a.clip.getBoundingClientRect();
            const clippedMarkers = [...rootA.children].every(node => {
                const left = parseFloat(node.style.left), width = parseFloat(node.style.width);
                return left >= clipRect.left - 1 && left + width <= clipRect.right + 1;
            });

            // Existing CRDT payload shape supports an update and a null-selection removal.
            await publishRemoteSelection(selection("body", "peer-one", "remote-a", 4, 4));
            await frame();
            const updatedCaretLabel = [...rootA.children].some(node => node.querySelector("span")?.textContent === "peer-one");
            await publishRemoteSelection(selection("body", "peer-one", "remote-a", 0, 0,
                { selection: null, resolved: null }));
            await frame();
            const collaboratorRemoved = markerCount(rootA) === 2;

            // Cursor attachments read the current authoritative field snapshot directly.
            const c = makeHost("host-snapshot");
            await publishRemoteSelection(selection("snap", "snapshot-user", "remote-s", 2, 2));
            const snapshotInstance = attach(c.host, field("snap"), getRange);
            const snapshotRoot = last(roots);
            await frame();
            const snapshotRendered = markerCount(snapshotRoot) === 1;
            await publishRemoteSelection(selection("snap", "snapshot-user", "remote-s", 0, 0,
                { selection: null, resolved: null }));
            snapshotInstance.refresh();
            await frame();
            const snapshotCleared = markerCount(snapshotRoot) === 0;

            // Attribute, document scroll, and resize events schedule real repaint work.
            let paintCount = 0;
            const nativeReplace = rootA.replaceChildren.bind(rootA);
            rootA.replaceChildren = (...nodes) => { paintCount++; return nativeReplace(...nodes); };
            a.host.setAttribute("cursors", "false");
            await frame();
            const attributeRefreshCleared = markerCount(rootA) === 0;
            a.host.setAttribute("cursors", "true");
            instanceA.refresh();
            await frame();
            const beforeStylePaints = paintCount;
            a.host.style.color = "rgb(10, 20, 30)";
            await frame();
            const styleAttributeRefresh = paintCount > beforeStylePaints;
            const beforeClassPaints = paintCount;
            a.host.classList.add("cursor-test-class");
            await frame();
            const classAttributeRefresh = paintCount > beforeClassPaints;
            const beforeScrollPaints = paintCount;
            document.dispatchEvent(new Event("scroll", { bubbles: true }));
            await frame();
            const scrollRefreshed = paintCount > beforeScrollPaints;
            const beforeResizePaints = paintCount;
            window.dispatchEvent(new Event("resize"));
            await frame();
            const resizeRefreshed = paintCount > beforeResizePaints;
            const scrollResizeRefreshed = scrollRefreshed && resizeRefreshed;

            // Disconnected hosts are not drawn; reattachment permits a later refresh.
            a.host.remove();
            instanceA.refresh();
            await frame();
            const disconnectedNotRendered = markerCount(rootA) === 0;
            a.clip.append(a.host);
            document.body.append(a.clip);
            instanceA.refresh();
            await frame();
            const reconnectedRendered = markerCount(rootA) > 0;

            // Explicit handle destruction and reattachment replace the old event bridge.
            const d = makeHost("host-direct-lifecycle");
            const firstAttachment = attach(d.host, field("init"), getRange);
            const firstInitOverlay = last(document.querySelectorAll("[data-editor-cursors]"));
            firstAttachment.destroy();
            const currentInitAttachment = attach(d.host, field("init"), getRange);
            const currentInitOverlay = last(document.querySelectorAll("[data-editor-cursors]"));
            const directReplacementSingleOverlay = document.querySelectorAll("[data-editor-cursors]").length === 4 &&
                firstInitOverlay?.isConnected === false && currentInitOverlay?.isConnected === true;

            // Disabled cursor attachments must retain the live selection snapshot
            // so an attribute transition can render without another remote event.
            const disabledHost = makeHost("host-disabled-direct");
            disabledHost.host.setAttribute("cursors", "false");
            await publishRemoteSelection(selection("disabled-init", "existing-peer", "remote-existing", 2, 2));
            const disabledAttachment = attach(disabledHost.host, field("disabled-init"), getRange);
            const disabledInitRoot = last(roots);
            await frame();
            const disabledInitHidden = markerCount(disabledInitRoot) === 0;
            disabledHost.host.setAttribute("cursors", "true");
            await frame();
            const enabledWithoutSelectionEvent = markerCount(disabledInitRoot) === 1;
            disabledHost.host.setAttribute("cursors", "false");
            await frame();
            const disabledTransitionCleared = markerCount(disabledInitRoot) === 0;
            disabledHost.host.removeAttribute("cursors");
            await frame();
            const removedAttributeRestored = markerCount(disabledInitRoot) === 1;
            disabledHost.host.setAttribute("cursors", "false");
            await frame();
            disabledHost.host.setAttribute("cursors", "true");
            await frame();
            const repeatedTransitionsSingleOverlay = document.querySelectorAll("[data-editor-cursors]").length === 5 &&
                markerCount(disabledInitRoot) === 1;

            // Every attachment reads authoritative selections without allocating a
            // per-attachment positions Map or listening to participant events.
            const snapshotMapEntry = selection("snapshot-map", "snapshot-peer", "remote-snapshot", 2, 2);
            await publishRemoteSelection(snapshotMapEntry);
            const NativeMap = window.Map;
            const nativeSet = NativeMap.prototype.set;
            const nativeClear = NativeMap.prototype.clear;
            const nativeDelete = NativeMap.prototype.delete;
            const mapMetrics = { allocations: 0, sets: 0, clears: 0, deletes: 0 };
            NativeMap.prototype.set = function (...args) { mapMetrics.sets++; return nativeSet.apply(this, args); };
            NativeMap.prototype.clear = function (...args) { mapMetrics.clears++; return nativeClear.apply(this, args); };
            NativeMap.prototype.delete = function (...args) { mapMetrics.deletes++; return nativeDelete.apply(this, args); };
            window.Map = class extends NativeMap {
                constructor(...args) { super(...args); mapMetrics.allocations++; }
            };
            const snapshotMapHost = makeHost("host-snapshot-map");
            const snapshotMapBefore = { ...mapMetrics };
            const snapshotMapInstance = attach(snapshotMapHost.host, field("snapshot-map"), getRange);
            await frame();
            const snapshotMapOperations = Object.fromEntries(Object.keys(mapMetrics).map(key =>
                [key, mapMetrics[key] - snapshotMapBefore[key]]));
            snapshotMapInstance.destroy();
            snapshotMapHost.clip.remove();
            window.Map = NativeMap;
            NativeMap.prototype.set = nativeSet;
            NativeMap.prototype.clear = nativeClear;
            NativeMap.prototype.delete = nativeDelete;
            const snapshotAvoidedPositionsMap = snapshotMapOperations.allocations === 0 &&
                snapshotMapOperations.sets === 0 && snapshotMapOperations.clears === 0 &&
                snapshotMapOperations.deletes === 0;

            // Verify iframe geometry and the parent-propagated scroll event path.
            const iframe = document.createElement("iframe");
            iframe.style.cssText = "position:fixed;left:180px;top:20px;width:180px;height:60px";
            iframe.setAttribute("collaboration", "true");
            document.body.append(iframe);
            iframe.contentDocument.body.innerHTML = '<span id="frame-text">iframe selection text</span>';
            let frameLoadHandler, frameLoadAdds = 0, frameLoadRemoves = 0;
            const nativeFrameAdd = iframe.addEventListener.bind(iframe);
            const nativeFrameRemove = iframe.removeEventListener.bind(iframe);
            iframe.addEventListener = (type, listener, options) => {
                if (type === "load") {
                    if (!frameLoadHandler) frameLoadHandler = listener;
                    if (listener === frameLoadHandler) frameLoadAdds++;
                }
                return nativeFrameAdd(type, listener, options);
            };
            iframe.removeEventListener = (type, listener, options) => {
                if (type === "load" && listener === frameLoadHandler) frameLoadRemoves++;
                return nativeFrameRemove(type, listener, options);
            };
            let iframePaints = 0;
            const iframeInstance = attach(iframe, field("iframe"), getRange);
            const iframeRoot = last(roots);
            await frame();
            await publishRemoteSelection(selection("iframe", "iframe-peer", "remote-i", 0, 6));
            await frame();
            const iframeRendered = markerCount(iframeRoot) === 2;
            const iframeReplace = iframeRoot.replaceChildren.bind(iframeRoot);
            iframeRoot.replaceChildren = (...nodes) => { iframePaints++; return iframeReplace(...nodes); };
            const beforePropagatedScroll = iframePaints;
            iframe.dispatchEvent(new CustomEvent("scroll", {
                bubbles: true, detail: { document: iframe.contentDocument }
            }));
            await frame();
            const iframeScrollRefreshed = iframePaints > beforePropagatedScroll;

            const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, { once: true }));
            iframe.srcdoc = '<!doctype html><html><body><span id="frame-text">replacement selection text</span><iframe id="nested-frame" srcdoc="&lt;!doctype html&gt;&lt;html&gt;&lt;body&gt;nested&lt;/body&gt;&lt;/html&gt;"></iframe></body></html>';
            await loaded;
            await frame();
            const replacementDocument = iframe.contentDocument;
            const iframeRuntimeAbsent = typeof iframe.contentWindow.CoCreate === "undefined";
            await publishRemoteSelection(selection("iframe", "iframe-peer", "remote-i", 0, 6));
            await frame();
            const iframeRenderedAfterReplacement = markerCount(iframeRoot) === 2;
            const nestedIframePresent = !!replacementDocument.querySelector("#nested-frame")?.contentDocument;
            const beforeResize = iframePaints;
            replacementDocument.defaultView.dispatchEvent(new Event("resize"));
            await frame();
            const replacementWindowResizeRefreshed = iframePaints > beforeResize;
            const beforeRepeatedLoads = iframePaints;
            iframe.dispatchEvent(new Event("load"));
            iframe.dispatchEvent(new Event("load"));
            await frame();
            const repeatedLoadCoalesced = iframePaints - beforeRepeatedLoads === 1;

            const pendingFrame = document.createElement("iframe");
            document.body.append(pendingFrame);
            const overlaysBeforePendingLoad = document.querySelectorAll("[data-editor-cursors]").length;
            const pendingInstance = attach(pendingFrame, field("pending-load"), getRange);
            await frame();
            const pendingLoaded = new Promise(resolve => pendingFrame.addEventListener("load", resolve, { once: true }));
            pendingFrame.srcdoc = "<!doctype html><html><body>late load</body></html>";
            pendingInstance.destroy();
            await pendingLoaded;
            await frame();
            const destroyBeforeLoadStayedDestroyed =
                document.querySelectorAll("[data-editor-cursors]").length === overlaysBeforePendingLoad;
            pendingFrame.remove();

            const unavailableFrame = document.createElement("iframe");
            document.body.append(unavailableFrame);
            const overlaysBeforeUnavailable = document.querySelectorAll("[data-editor-cursors]").length;
            Object.defineProperty(unavailableFrame, "contentDocument", {
                configurable: true,
                get() { throw new DOMException("Frame document is unavailable", "SecurityError"); }
            });
            const unavailableInstance = attach(unavailableFrame, field("unavailable"), getRange);
            unavailableFrame.dispatchEvent(new Event("load"));
            await frame();
            const unavailableDocumentHandled =
                document.querySelectorAll("[data-editor-cursors]").length === overlaysBeforeUnavailable + 1;
            unavailableInstance.destroy();
            unavailableFrame.remove();

            const e = makeHost("host-scroll-clip");
            e.clip.style.width = "30px";
            const viewportInstance = attach(e.host, field("viewport"), getRange);
            const viewportRoot = last(roots);
            await frame();
            await publishRemoteSelection(selection("viewport", "viewport-peer", "remote-v", 0, 6));
            await frame();
            const scrollClip = e.clip.getBoundingClientRect();
            const viewportMarkersClipped = [...viewportRoot.children].length > 0 &&
                [...viewportRoot.children].every(node => {
                    const left = parseFloat(node.style.left), width = parseFloat(node.style.width);
                    return left >= scrollClip.left - 1 && left + width <= scrollClip.right + 1;
                });
            const f = makeHost("host-viewport-clip");
            f.clip.style.left = "-20px";
            f.clip.style.width = "50px";
            const viewportInstance2 = attach(f.host, field("viewport-2"), getRange);
            const viewportRoot2 = last(roots);
            await frame();
            await publishRemoteSelection(selection("viewport-2", "viewport-peer-2", "remote-v2", 0, 6));
            await frame();
            const viewportRight = f.clip.getBoundingClientRect().right;
            const viewportClipped = [...viewportRoot2.children].length > 0 &&
                [...viewportRoot2.children].every(node => {
                    const left = parseFloat(node.style.left), width = parseFloat(node.style.width);
                    return left >= -1 && left + width <= viewportRight + 1;
                });

            // Observe listener removal, observer disconnection, and pending-frame cancellation.
            const tracked = makeHost("host-destroy");
            const added = [], removed = [];
            const add = tracked.host.addEventListener.bind(tracked.host);
            const remove = tracked.host.removeEventListener.bind(tracked.host);
            tracked.host.addEventListener = (type, listener, options) => { added.push(type); return add(type, listener, options); };
            tracked.host.removeEventListener = (type, listener, options) => { removed.push(type); return remove(type, listener, options); };
            const observerDisconnects = [];
            for (const name of ["ResizeObserver", "MutationObserver"]) {
                const Native = window[name];
                window[name] = class extends Native {
                    disconnect() { observerDisconnects.push(name); return super.disconnect(); }
                };
            }
            const destroyInstance = attach(tracked.host, field("destroy"), getRange);
            const destroyRoot = last(roots);
            const trackedOverlay = last(document.querySelectorAll("[data-editor-cursors]"));
            const overlayExistedBeforeDestroy = trackedOverlay?.isConnected === true;
            await frame();
            let postDestroyPaints = 0;
            const destroyReplace = destroyRoot.replaceChildren.bind(destroyRoot);
            destroyRoot.replaceChildren = (...nodes) => { postDestroyPaints++; return destroyReplace(...nodes); };
            const beforeDestroyPaints = postDestroyPaints;
            destroyInstance.refresh();
            destroyInstance.destroy();
            await frame();
            await publishRemoteSelection(selection("destroy", "late-peer", "remote-late", 1, 1));
            await frame();
            const cleanupComplete = added.length === 1 && removed.length === 1 && added[0] === "input" &&
                added.every(type => removed.includes(type)) &&
                observerDisconnects.includes("ResizeObserver") &&
                observerDisconnects.includes("MutationObserver");
            const noPaintAfterDestroy = postDestroyPaints === beforeDestroyPaints;

            instanceA.destroy(); instanceB.destroy(); snapshotInstance.destroy(); viewportInstance.destroy();
            viewportInstance2.destroy();
            iframeInstance.destroy();
            const iframeLoadListenerRemoved = frameLoadRemoves === 1;
            const overlayRemoved = overlayExistedBeforeDestroy && trackedOverlay?.isConnected === false;
            currentInitAttachment.destroy();
            disabledAttachment.destroy();
            const directDestroyClearedOverlay = currentInitOverlay?.isConnected === false;
            return {
                startupRequestNotDispatched: requests.length === 0,
                noHistoricalLifecycleListeners: cursorLifecycleListenerAdds === 0,
                methodsReturned, multipleCollaborators, collapsedCaretHasLabel,
                expandedRangeHasRangeAndCaret, fieldAndFrameFiltering, clippedMarkers, updatedCaretLabel,
                localParticipantExcluded,
                collaboratorRemoved, snapshotRendered, snapshotCleared, attributeRefreshCleared,
                styleAttributeRefresh, classAttributeRefresh,
                scrollResizeRefreshed, disconnectedNotRendered, reconnectedRendered,
                directReplacementSingleOverlay, disabledInitHidden, enabledWithoutSelectionEvent,
                disabledTransitionCleared, removedAttributeRestored, repeatedTransitionsSingleOverlay,
                snapshotAvoidedPositionsMap, noCursorSelectionListener: cursorSelectionListenerAdds === 0,
                fieldRefreshLatestSnapshot, nonPublicationUsesCurrentSnapshot,
                fieldRefreshClearSnapshot, allFieldSelectionsCleared,
                iframeRendered, iframeScrollRefreshed,
                iframeRenderedAfterReplacement, nestedIframePresent, iframeRuntimeAbsent,
                replacementWindowResizeRefreshed, repeatedLoadCoalesced,
                iframeLoadListenerRemoved,
                frameLoadRegisteredOnce: frameLoadAdds === 1,
                destroyBeforeLoadStayedDestroyed, unavailableDocumentHandled,
                viewportMarkersClipped, viewportClipped, cleanupComplete, overlayRemoved, noPaintAfterDestroy,
                directDestroyClearedOverlay
            };
        });
        assert.deepEqual(errors, [], "browser scenario should not raise page errors");
        for (const [name, value] of Object.entries(result))
            assert.equal(value, true, `${name} should pass: ${JSON.stringify(result)}`);
        await t.test("browser scenario exercised actual rendering and lifecycle", () => {
            assert.equal(Object.values(result).every(Boolean), true);
        });
        await page.close();
    } finally {
        await browser?.close();
        if (server) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        fs.rmSync(outputPath, { recursive: true, force: true });
    }
});
