/********************************************************************************
 * Copyright (C) 2023 CoCreate and Contributors.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 ********************************************************************************/

// Commercial Licensing Information:
// For commercial use of this software without the copyleft provisions of the AGPLv3,
// you must obtain a commercial license from CoCreate LLC.
// For details, visit <https://CoCreateJS.com/licenses/> or contact us at sales@CoCreateJS.com.

import { getValueFromObject, ulid, ulidDecode } from '@cocreate/utils';
import { prepareChange, replaySequence, applyOperation, inverseChange, textDiff, serializeDeletions } from './sequence.js';
import { anchorSelection, resolveSelection } from './selection.js';
import { assignRun, clearRun, commitRun, reconcileRuns } from './runs.js';
import { attachCursorOverlay, publishCursorSelections } from './cursors.js';

/**
 * @typedef {Object} CRDTData
 * @property {string} array - The collection/array name.
 * @property {string} object - The document/object ID.
 * @property {string} key - The specific key/field being edited.
 * @property {string} [value] - The string value being inserted or updated.
 * @property {number} [start] - The starting index of the change.
 * @property {number} [length] - The length of the text being updated.
 * @property {string} [frameId] - The browser frame origin ID.
 * @property {string} [id] - The unique ULID for the change.
 */

const objects = Object.create(null);
// Read browser identity when creating an operation, after Socket Client initializes.
const getClientId = () => window.CoCreate?.socket?.clientId;
const getFrameId = () => window.CoCreate?.socket?.frameId;
let lastLocalId = '';
let selectionClock = 0;
function nextId(minimum = '') {
    const candidate = ulid();
    const floor = minimum > lastLocalId ? minimum : lastLocalId;
    if (candidate > floor) return (lastLocalId = candidate);
    // Advance logical time while keeping this client's random suffix. Incrementing
    // another client's complete ID could give two writers the same operation ID.
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const time = floor.slice(0, 10).split('');
    for (let i = time.length - 1; i >= 0; i--) {
        const next = alphabet.indexOf(time[i]) + 1;
        if (next < 32) {
            time[i] = alphabet[next];
            return (lastLocalId = time.join('') + candidate.slice(10));
        }
        time[i] = '0';
    }
    throw new Error('CRDT operation ID exhausted.');
}

const isRealtime = data => data.realtime === true || data.realtime === 'true';


/**
 * Retrieves the internal CRDT tracking object for a specific field.
 * If it doesn't exist locally, it queries the database for the changelog.
 *
 * @param {CRDTData} data - The document tracking configuration.
 * @returns {Promise<Object|undefined>} The tracked object containing text and changelogs.
 * @private
 * @environment client
 */
async function getObject(data) {
    if (['_id', 'organizationId'].includes(data.key)) return;
    const name = getName(data);
    const object = objects[name] ||= {};
    if (object.loading) return object.loading;
    if (object.changeLog) return object;
    object.pendingChanges = [];
    object.loading = (async () => {
        let changeLog = [];
        if (!data.scope && data.read !== 'false' && !data.newObject) {
            const response = await window.CoCreate.db.execute({
                execute: 'db.object.read', array: 'crdt',
                object: { filter: { query: { name }, limit: 1 } }
            });
            changeLog = response?.object?.[0]?.changeLog || [];
        }
        object.undoStack = [];
        object.redoStack = [];
        object.changeLog = [...new Map(changeLog.filter(Boolean).map(change => [change.id, { ...change }])).values()];
        if (data.scope && data.initialValue && !object.changeLog.length) {
            object.changeLog.push({
                id: nextId(), start: 0, length: 0, value: String(data.initialValue),
                type: 'insert', history: true, clientId: getClientId() || 'local',
                frameId: getFrameId() || 'local'
            });
        }
        object.changeIds = new Set(object.changeLog.flatMap(change => [change.id, ...(change.seenIds || [])]));
        await generateText(data, true);
        for (const change of object.pendingChanges.splice(0)) receiveChange(change);
        return object;
    })();
    try { return await object.loading; }
    catch (error) { delete object.changeLog; throw error; }
    finally { delete object.loading; }
}

/**
 * Rebuilds the current text state from the changeLog.
 * Replays stable character identities and tombstones; old logs use positional replay.
 *
 * @param {CRDTData} data - The document tracking configuration.
 * @param {boolean} flag - Whether to fetch from DB if empty.
 * @returns {Promise<string>} The rebuilt text string.
 * @private
 * @environment client
 */
async function generateText(data, flag) {
    const object = objects[getName(data)];
    object.changeLog.sort((a, b) => a.id.localeCompare(b.id));
    object.sequence = replaySequence(object.changeLog);
    object.text = object.sequence.text;
    if (!data.scope && !object.changeLog.length && data.read !== 'false') {
        await checkDb(data, flag);
    }
    return object.text;
}

/**
 * Checks the database for the raw document value if no changelog is available.
 *
 * @param {CRDTData} data - The document tracking configuration.
 * @param {boolean|string} flag - Whether to insert the fetched text as a base change.
 * @returns {Promise<string>} The base text string.
 * @private
 * @environment client
 */
async function checkDb(data, flag) {
    let { array, object, key } = data;


    let string = '';
    if (data.newObject) {
        string = data.newObject;
    } else {
        let response = await window.CoCreate.db.execute({ execute: 'db.object.read', array, object: { _id: object, key } });
        string = getValueFromObject(response.object[0], key);
    }

    if (string && typeof string !== 'string') string = "";

    // Seed the CRDT with the existing string from the database
    if (string && typeof string === 'string' && flag !== false) {
        // Concurrent readers of the same uninitialized field must identify its
        // baseline characters identically. Scope and content determine this ID.
        const bytes = new TextEncoder().encode(JSON.stringify([array, object, key, string]));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
        let suffix = '';
        for (let i = 0; i < 16; i++) suffix += alphabet[digest[i] & 31];
        insertChange({ ...data, id: '0000000000' + suffix, value: string,
            start: 0, length: 0, frameId: getFrameId(), history: true });
    }

    return string || '';
}

/**
 * The core Collaborative Editing Engine.
 * Handles incoming characters, out-of-order resolution, and conflict management.
 *
 * @param {CRDTData} data - The payload containing the keystroke/change.
 *
 * @example
 * insertChange({ array: "users", object: "123", key: "bio", value: "A", start: 0 });
 * @private
 * @environment client
 */
function insertChange(data) {
    const { captureSelection, element, ...payloadData } = data;
    data = payloadData;
    const object = objects[getName(data)];
    if (!object?.changeLog) return false;
    const remote = !!data.frameId && data.frameId !== getFrameId();
    let change = {
        ...data,
        history: data.history,
        id: data.id || nextId(object.changeLog.at(-1)?.id), value: data.value || '', start: data.start,
        length: data.length || 0,
        clientId: remote ? data.clientId : getClientId() || (data.scope && 'local'),
        frameId: data.frameId || getFrameId() || (data.scope && 'local'),
        userId: data.userId || globalThis.localStorage?.getItem('userId'),
        type: data.value ? 'insert' : 'delete'
    };
    if (!Number.isInteger(change.start) || change.start < 0 ||
        !Number.isInteger(change.length) || change.length < 0 ||
        typeof change.value !== 'string') throw new RangeError('Invalid CRDT text operation.');
    if (!remote && !data.scope && !change.history && (!change.clientId || !change.frameId))
        throw new Error('Socket Client must initialize clientId and frameId before editing.');
    const log = object.changeLog;
    if (object.changeIds.has(change.id)) return false;
    if (change.format !== 2 && log[0]?.type === 'snapshot' && change.id <= log[0].id) {
        if (!remote) {
            const detail = { ...data, start: 0, length: object.text.length, value: object.text, string: object.text };
            if (element && !isRealtime(data))
                localChange({ ...detail, elements: [element] }, object.text);
            else if (isRealtime(data)) localChange(detail, object.text);
        }
        return false;
    }
    const before = object.text || '';
    let runKey;
    if (!remote) {
        if (change.format !== 2) change = prepareChange(object.sequence, change);
        runKey = JSON.stringify([change.clientId, change.frameId]);
        change = assignRun(object, change, runKey);
    }
    const append = change.id.localeCompare(log.at(-1)?.id) > 0 && change.format === 2;
    let sequence = append && applyOperation(object.sequence, change);
    let nextLog;
    if (!sequence) {
        nextLog = [...log, change].sort((a, b) => a.id.localeCompare(b.id));
        sequence = replaySequence(nextLog);
    }
    // Validate explicit post-edit selections before committing a text operation.
    if (data.selection !== undefined) {
        try {
            if (remote && !validSelectionSender(data)) throw new RangeError('Invalid selection sender.');
            anchorSelection(sequence, data.selection);
        } catch (error) {
            if (!remote) throw error;
            // Malformed ephemeral presence must not discard a valid text edit.
            data = { ...data };
            delete data.selection;
            delete data.selectionClock;
            delete change.selection;
            delete change.selectionClock;
        }
    }
    if (!remote) commitRun(object, change, runKey);
    if (remote) reconcileRuns(object, sequence.operations.get(change.id) || change, object.sequence, sequence);
    if (append && !nextLog) {
        sequence.seenIds.add(change.id);
        sequence.operations.set(change.id, change);
    }
    object.changeIds.add(change.id);
    if (nextLog) object.changeLog = nextLog;
    else log.push(change);
    object.sequence = sequence;
    object.text = object.sequence.text;
    if (!remote) {
        if (data.undoOf || data.redoOf) {
            const from = data.undoOf ? object.undoStack : object.redoStack;
            const to = data.undoOf ? object.redoStack : object.undoStack;
            const index = from.indexOf(data.undoOf || data.redoOf);
            if (index >= 0) from.splice(index, 1);
            to.push(change.id);
        } else if (!data.history) {
            object.undoStack.push(change.id);
            object.redoStack.length = 0;
        }
    }
    // Apply text first so editor adapters can report the actual resulting selection.
    const payload = { ...data, ...change };
    const detail = { ...payload, ...textDiff(before, object.text), operation: change,
        string: object.text };
    if (element && !remote && !isRealtime(data))
        localChange({ ...detail, elements: [element] }, object.text);
    else if (remote || isRealtime(data)) localChange(detail, object.text);
    let selection = data.selection;
    if (!remote && captureSelection) {
        // An adapter failure must never prevent an already-applied edit reaching peers.
        try { selection = anchorSelection(object.sequence, captureSelection()); }
        catch (error) { console.error('Unable to capture CRDT selection:', error); }
    }
    if (selection !== undefined) {
        payload.selection = anchorSelection(object.sequence, selection);
        payload.selectionClock = remote ? data.selectionClock : ++selectionClock;
        change.selection = payload.selection;
        change.selectionClock = payload.selectionClock;
        rememberSelection(object, payload);
    }
    if (!remote && isRealtime(data)) broadcastChange(payload);
    if (remote || isRealtime(data)) publishSelections(data, object);
    if (!remote && isRealtime(data) && data.save !== 'false') persistChange(data, change);
    return true;
}

/**
 * Broadcasts a local change to other connected browser clients via WebSocket.
 *
 * @param {CRDTData} data - The change payload.
 * @private
 * @environment client
 */
function broadcastChange(data) {
    window.CoCreate.socket.send({
        execute: "crdt",
        broadcastSender: false,
        broadcastClient: true,
        data
    });
}

/**
 * Dispatches a DOM event to update the local UI (e.g., input fields, textareas).
 *
 * @param {CRDTData} data - The change payload.
 * @param {string} string - The newly calculated full text string.
 * @private
 * @environment client
 */
function localChange(data, string) {
    const localChange = new CustomEvent('cocreate-crdt-update', {
        detail: { ...data, string },
    });
    window.dispatchEvent(localChange);
}

/**
 * Saves the changeLog operation to the backend database for permanent storage.
 *
 * @param {CRDTData} data - The change payload.
 * @param {Object} change - The generated ULID change object.
 * @private
 * @environment client
 */
function persistChange(data, change) {
    let name = getName(data);
    let Data = {
        execute: 'db.object.update',
        array: 'crdt',
        object: {
            name,
            '$push.changeLog': change,
            crud: {
                array: data.array,
                object: data.object,
                key: data.key
            }
        },
        filter: {
            query: { name },
            limit: 1
        },
        upsert: true,
        namespace: data.namespace,
        room: data.room,
        broadcast: data.broadcast,
        broadcastSender: data.broadcastSender,
        broadcastClient: false,
        metadata: 'crdt-change'
    };

    window.CoCreate.db.execute(Data);
}

// WebSocket listener for incoming remote CRDT changes
function handleSocketChange(response) {
    let data = { ...response.data, socketId: response.socketId || response.data.socketId };
    let name = getName(data);
    let object = objects[name];

    if (object) {
        // Only insert if it originated from a different frame/browser
        if (data.frameId !== getFrameId()) {
            if (object.loading) object.pendingChanges.push({ ...data });
            else receiveChange({ ...data });
        }
    }
}

function initSocket() {
    window.CoCreate.socket.listen('crdt', handleSocketChange);
}

if (window.CoCreate?.socket) initSocket();
else document.addEventListener('socketLoaded', initSocket, { once: true });

function receiveChange(data) {
    if (data.type === 'selection') {
        const object = objects[getName(data)];
        if (object?.sequence) {
            if (rememberSelection(object, data)) publishSelections(data, object);
        }
    } else insertChange(data);
}

function validSelectionSender(data) {
    return typeof data.clientId === 'string' && !!data.clientId &&
        typeof data.frameId === 'string' && !!data.frameId &&
        Number.isSafeInteger(data.selectionClock) && data.selectionClock > 0;
}

function rememberSelection(object, data) {
    if (!validSelectionSender(data)) return false;
    object.selections ||= new Map();
    const sender = JSON.stringify([data.clientId, data.frameId]);
    const previous = object.selections.get(sender);
    if (previous && previous.selectionClock >= data.selectionClock) return false;
    try {
        object.selections.set(sender, { ...data,
            selection: anchorSelection(object.sequence, data.selection),
            presence: data.presence ? { ...data.presence } : undefined });
        return true;
    } catch {
        return false;
    }
}

/** Current presence, resolved against the latest committed source. No DOM access.  * @public
 * @environment client
 */
function getSelections(data) {
    const object = objects[getName(data)];
    if (!object?.sequence) return [];
    return selectionDetails(object);
}

function selectionDetails(object) {
    const result = [];
    for (const data of object.selections?.values() || []) {
        const resolved = resolveSelection(object.sequence, data.selection);
        if (resolved === undefined) continue;
        result.push({ array: data.array, object: data.object, key: data.key,
            clientId: data.clientId, frameId: data.frameId, socketId: data.socketId,
            selection: anchorSelection(object.sequence, data.selection), resolved,
            presence: data.presence ? { ...data.presence } : undefined });
    }
    return result;
}

/** Cached local selection; undefined until reported, null after clearing.  * @public
 * @environment client
 */
function getSelection(data) {
    const object = objects[getName(data)];
    const sender = JSON.stringify([data.clientId ?? getClientId(), data.frameId ?? getFrameId()]);
    const entry = object?.selections?.get(sender);
    return entry ? resolveSelection(object.sequence, entry.selection) : undefined;
}

/** Attach remote collaborator cursors to a live collaborative field.
 * @public
 * @param {Element} element - The rendered editor surface.
 * @param {CRDTData} data - The field identity used by Collaboration.
 * @param {Function} getRange - Resolves source offsets to a native DOM Range.
 * @returns {{refresh: Function, destroy: Function}} The attachment lifecycle handle.
 * @environment client
 */
function attachEditorCursors(element, data, getRange) {
    return attachCursorOverlay(element, data, getRange, () => getSelections(data));
}

const editorCursors = new WeakMap();
window.addEventListener("cocreate-editor-cursor-init", ({ detail }) => {
    const { element, data, getRange } = detail || {};
    if (!element || !data || typeof getRange !== "function") return;
    editorCursors.get(element)?.destroy();
    editorCursors.set(element, attachEditorCursors(element, data, getRange));
});
window.addEventListener("cocreate-editor-cursor-remove", ({ detail }) => {
    const element = detail?.element;
    editorCursors.get(element)?.destroy();
    editorCursors.delete(element);
});
window.dispatchEvent(new Event("cocreate-editor-cursor-request"));

function publishSelections(data, object) {
    const details = selectionDetails(object);
    // Give snapshot-backed cursor attachments one field-level notification before
    // public listeners run, so a reentrant newer publication cannot be overwritten.
    publishCursorSelections(data, details);
    for (const detail of details) {
        window.dispatchEvent(new CustomEvent('cocreate-crdt-selection', {
            detail
        }));
    }
}

/** Share selection without modifying text, history, or persisted document data.  * @public
 * @environment client
 */
async function updateSelection(data) {
    // Loaded fields anchor immediately, before a remote edit can change offsets.
    let object = objects[getName(data)];
    if (!object?.sequence || object.loading) object = await getObject(data);
    if (!object) return;
    if (isRealtime(data) && (!getClientId() || !getFrameId()))
        throw new Error('Socket Client must initialize before sharing selection.');
    const payload = { array: data.array, object: data.object, key: data.key,
        clientId: getClientId() || 'local', frameId: getFrameId() || 'local',
        realtime: data.realtime, type: 'selection', presence: data.presence,
        selection: anchorSelection(object.sequence, data.selection) };
    const previous = object.selections?.get(JSON.stringify([payload.clientId, payload.frameId]));
    const samePosition = previous && JSON.stringify(previous.selection) === JSON.stringify(payload.selection);
    if (samePosition && JSON.stringify(previous.presence) === JSON.stringify(payload.presence)) return;
    payload.selectionClock = ++selectionClock;
    if (!samePosition) clearRun(object, payload.clientId, payload.frameId);
    rememberSelection(object, payload);
    if (isRealtime(data)) {
        broadcastChange(payload);
        publishSelections(data, object);
    }
}

/**
 * Helper to fetch the current full text of a tracked field.
 *
 * @param {CRDTData} data - The document tracking configuration.
 * @returns {Promise<string>} The current text value.
 * @public
 * @environment client
 */
async function getText(data) {
    const object = await getObject(data);
    return object?.text;
}

/**
 * Replaces the entire contents of the text state with a new string.
 * Used for copy/paste or programmatic overwrites.
 *
 * @param {CRDTData} data - Payload containing the new replacement string.
 * @public
 * @environment client
 */
async function replaceText(data) {
    const object = await getObject(data);
    if (!object) return;
    return updateText({ ...data, start: 0, length: object.text.length, runBreak: true, runEnd: true });
}

/**
 * Wraps insertChange and additionally broadcasts a standard object update
 * for systems not listening to raw CRDT streams.
 *
 * @param {CRDTData} data - The change payload.
 * @public
 * @environment client
 */
async function updateText(data) {
    if (['_id', 'organizationId'].includes(data.key)) return;
    let object = objects[getName(data)];
    if (!object?.sequence || !object.changeLog || object.loading) object = await getObject(data);
    if (object) {
        if (!insertChange({ ...data })) return;

        if (isRealtime(data) && data.crud !== 'false' && data.save !== 'false') {
            if (data.upsert === undefined) data.upsert = true;

            let wholestring = await getText(data);
            return window.CoCreate.db.execute({
                execute: 'db.object.update',
                array: data.array,
                object: {
                    _id: data.object,
                    [data.key]: wholestring
                },
                upsert: data.upsert,
                namespace: data.namespace,
                room: data.room,
                broadcast: data.broadcast,
                broadcastSender: false,
                broadcastClient: true,
                metadata: 'crdt-updateobject'
            });
        }
    }
}

/**
 * Inverts an operation to facilitate undo functionality.
 * A deletion becomes an insertion, and an insertion becomes a deletion.
 *
 * @param {CRDTData} data - The data context.
 * @param {Object} change - The change object to invert.
 * @returns {Object} An object containing the inverted data and change payloads.
 * @private
 * @environment client
 */
function createChange(data, object, change) {
    return inverseChange(object.sequence, object.sequence.operations.get(change.id) || change,
        nextId(object.changeLog.at(-1)?.id), data);
}

/** Undo only characters and deletion markers owned by a local edit.  * @public
 * @environment client
 */
async function undoText(data) {
    const object = await getObject(data);
    const id = object?.undoStack.at(-1);
    if (!id) return;
    const change = object.changeLog.find(entry => entry.id === id);
    if (!change) return;
    const inverse = createChange(data, object, change);
    return updateText({ ...inverse, undoOf: id });
}

/** Redo by inverting the previous undo operation.  * @public
 * @environment client
 */
async function redoText(data) {
    const object = await getObject(data);
    const id = object?.redoStack.at(-1);
    if (!id) return;
    const change = object.changeLog.find(entry => entry.id === id);
    if (!change) return;
    const inverse = createChange(data, object, change);
    return updateText({ ...inverse, redoOf: id });
}

/**
 * Reconstructs the document state up to a specific historical version index.
 * Useful for time-travel debugging and version history viewing.
 *
 * @param {CRDTData} data - Contains version number target.
 * @returns {Promise<Object>} The rebuilt document state at that point in time.
 * @private
 * @environment client
 */
async function viewVersion(data) {
    try {
        let name = getName(data);
        let object = objects[name];
        let changeLog = object.changeLog;
        const log = data.version !== undefined ? changeLog.slice(0, data.version) : changeLog;
        const string = replaySequence(log).text;

        data.value = string;
        return data;
    } catch (e) {
        console.error(e);
    }
}

/**
 * Intelligent Garbage Collection & Log Compaction (Watermark Strategy).
 * Compresses history safely by respecting active users' last known states,
 * falling back to a time limit for inactive users.
 *
 * @param {CRDTData} data - The document tracking configuration.
 * @param {number} [countThreshold=5000] - Minimum log size before triggering snapshot.
 * @param {number} [timeGracePeriodMs=604800000] - 7 days in ms. Older offline users lose their anchor.
 * @returns {Promise<Array|undefined>} The newly compressed changelog.
 * @private
 * @environment client
 */
async function createSnapshot(data, countThreshold = 5000, timeGracePeriodMs = 7 * 24 * 60 * 60 * 1000) {
    let name = getName(data);
    let object = objects[name];

    // Only compress if the log is large enough to warrant it
    if (!object || !object.changeLog || object.changeLog.length < countThreshold) return;

    object.changeLog.sort((a, b) => a.id.localeCompare(b.id));

    const now = Date.now();
    const latestUserChanges = new Map();

    // 1. Find the high-water mark (latest change) for each unique user
    for (let i = 0; i < object.changeLog.length; i++) {
        let change = object.changeLog[i];
        if (change && change.type !== 'snapshot') {
            let identifier = change.userId || change.clientId || 'system';
            // Overwrites previous entries, leaving only the very last known index per user
            latestUserChanges.set(identifier, { index: i, timestamp: ulidDecode(change.id) });
        }
    }

    // 2. Determine the safe boundary for compression.
    let safeCompressionIndex = object.changeLog.length - 1;

    for (const [userId, record] of latestUserChanges.entries()) {
        let isStale = (now - record.timestamp) > timeGracePeriodMs;
        if (!isStale) {
            // User is active! We must protect their last known anchor point.
            if (record.index < safeCompressionIndex) {
                safeCompressionIndex = record.index;
            }
        }
    }

    const snapshotIndex = object.changeLog.findLastIndex(change => change.type === 'snapshot');
    if (safeCompressionIndex <= 0 || safeCompressionIndex <= snapshotIndex) return;

    // 3. Split the log at the safe boundary
    let logToCompress = object.changeLog.slice(0, safeCompressionIndex);
    let retainedLog = object.changeLog.slice(safeCompressionIndex);

    const prefix = replaySequence(logToCompress);
    const lastCompressedChange = logToCompress[logToCompress.length - 1];
    const snapshotChange = {
        id: lastCompressedChange.id, type: 'snapshot', format: 2,
        value: prefix.text, start: 0, length: 0, clientId: getClientId(), frameId: getFrameId(),
        sequence: [...prefix.nodes.values()].map(node => ({ ...node, deletedBy: serializeDeletions(node.deletedBy) })),
        seenIds: [...prefix.seenIds], version: true
    };
    object.changeLog = [snapshotChange, ...retainedLog];
    object.changeIds = new Set([...prefix.seenIds, snapshotChange.id, ...retainedLog.map(change => change.id)]);
    object.sequence = replaySequence(object.changeLog);
    object.text = object.sequence.text;
    object.undoStack.length = 0;
    object.redoStack.length = 0;

    // 5. Persist the newly compressed array to the database
    if (isRealtime(data) && data.save !== "false") {
        window.CoCreate.db.execute({
            execute: 'db.object.update',
            array: 'crdt',
            object: {
                name,
                '$push.changeLog': snapshotChange,
                crud: { array: data.array, object: data.object, key: data.key }
            },
            filter: { query: { name }, limit: 1 },
            upsert: true,
            metadata: 'crdt-snapshot'
        });
    }

    return object.changeLog;
}

/**
 * Helper to generate a unique string key representing a specific tracked document field.
 *
 * @param {CRDTData} data - The routing payload.
 * @returns {string} Concatenated namespace/document/key string.
 * @private
 * @environment client
 */
function getName(data) {
    const name = `${data.array}${data.object}${data.key}`;
    return data.scope ? `${name}\0${data.scope}` : name;
}

/** End the current local typing run after an explicit caret move, blur or action.  * @public
 * @environment client
 */
function endRun(data) {
    clearRun(objects[getName(data)], getClientId() || (data.scope && 'local'),
        getFrameId() || (data.scope && 'local'));
}

export { attachEditorCursors };
export default { getText, updateText, replaceText, undoText, redoText, updateSelection, getSelection, getSelections, endRun, attachEditorCursors };

/**
 * CoCreate Collaboration
 *
 * @module collaboration
 * @environment client
 */
