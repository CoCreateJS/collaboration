// Stable identities belong to source characters, not transient numeric positions.
// Indexes use UTF-16 code units to match String.slice and existing editor APIs.
const tokenId = (operation, index) => `${operation}:${index}`;
export function hasDeletions(markers) { return typeof markers === 'string' || !!markers?.size; }
function addDeletion(node, id) { const current = node.deletedBy; if (current == null) node.deletedBy = id; else if (typeof current === 'string') { if (current !== id) node.deletedBy = new Set([current, id]); } else current.add(id); }
function removeDeletion(node, id) { const current = node.deletedBy; if (current === id) node.deletedBy = null; else if (current instanceof Set) { current.delete(id); if (!current.size) node.deletedBy = null; else if (current.size === 1) node.deletedBy = current.values().next().value; } }
function restoreDeletions(value) { if (!value?.length) return null; return value.length === 1 ? value[0] : new Set(value); }
export function serializeDeletions(value) { return value == null ? [] : typeof value === 'string' ? [value] : [...value]; }

function compareBranches(a, b, parent) {
    const continuing = node => !!node.runId && node.runId === parent?.runId && node.clientId === parent?.clientId;
    if (continuing(a) !== continuing(b)) return continuing(a) ? -1 : 1;
    if (a.runId && b.runId) {
        // Code-unit comparison is locale-independent across clients.
        if (a.clientId !== b.clientId) return a.clientId < b.clientId ? -1 : 1;
        if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
    }
    return a.operation > b.operation ? -1 : a.operation < b.operation ? 1 : b.index - a.index;
}

function orderBranches(list, parentId, nodes) {
    if (list.length < 2) return list;
    // Observed placement takes precedence over concurrent client priority. If a
    // user inserts before existing content, retain that explicit right boundary.
    const edges = new Map(list.map(node => [node.id, new Set()]));
    const incoming = new Map(list.map(node => [node.id, 0]));
    for (const node of list) {
        let right = nodes.get(node.right);
        const visited = new Set();
        while (right && right.after !== parentId && !visited.has(right.id)) {
            visited.add(right.id);
            right = nodes.get(right.after);
        }
        if (right && right.id !== node.id && incoming.has(right.id) && !edges.get(node.id).has(right.id)) {
            edges.get(node.id).add(right.id);
            incoming.set(right.id, incoming.get(right.id) + 1);
        }
    }
    const compare = (a, b) => compareBranches(a, b, nodes.get(parentId));
    const ready = list.filter(node => incoming.get(node.id) === 0).sort(compare);
    const byId = new Map(list.map(node => [node.id, node]));
    const result = [];
    while (ready.length) {
        const node = ready.shift();
        result.push(node);
        for (const id of edges.get(node.id)) {
            incoming.set(id, incoming.get(id) - 1);
            if (incoming.get(id) === 0) { ready.push(byId.get(id)); ready.sort(compare); }
        }
    }
    if (result.length !== list.length) throw new Error('Conflicting CRDT insertion boundaries.');
    return result;
}

function visibleState(nodes) {
    const children = new Map();
    for (const node of nodes.values()) {
        let list = children.get(node.after);
        if (!list) children.set(node.after, list = []);
        list.push(node);
    }
    for (const [parent, list] of children) children.set(parent, orderBranches(list, parent, nodes));
    const stack = [...(children.get(null) || [])].reverse();
    const visible = [], order = [];
    while (stack.length) {
        const node = stack.pop();
        order.push(node);
        if (!hasDeletions(node.deletedBy)) visible.push(node);
        const descendants = children.get(node.id) || [];
        for (let i = descendants.length - 1; i >= 0; i--) stack.push(descendants[i]);
    }
    return { nodes, visible, order, text: visible.map(node => node.value).join('') };
}

function applyChange(nodes, change, deletions, restorations) {
    let after = change.left;
    for (let index = 0; index < change.value.length; index++) {
        const id = tokenId(change.id, index);
        nodes.set(id, { id, operation: change.id, index, after, value: change.value[index],
            clientId: change.clientId, runId: change.runId, right: change.right, deletedBy: null });
        after = id;
    }
    for (const id of change.targets || []) {
        deletions.push([id, change.id]);
        const node = nodes.get(id); if (node) addDeletion(node, change.id);
    }
    for (const restore of change.restores || []) {
        restorations.push(restore);
        const node = nodes.get(restore.target); if (node) removeDeletion(node, restore.deletion);
    }
}

export function applyOperation(state, change) {
    if (change.format !== 2 || typeof change.id !== 'string' || typeof change.value !== 'string' ||
        !Array.isArray(change.targets || []) || !Array.isArray(change.restores || [])) return;
    const hasNode = id => id === null || (typeof id === 'string' && state.nodes.has(id));
    if (!hasNode(change.left) || !hasNode(change.right)) return;
    for (const id of change.targets || []) if (!hasNode(id) || id === null) return;
    for (const restore of change.restores || []) {
        if (!restore || !hasNode(restore.target) || restore.target === null || typeof restore.deletion !== 'string') return;
        const markers = state.nodes.get(restore.target).deletedBy;
        const present = markers === restore.deletion || markers instanceof Set && markers.has(restore.deletion);
        if (!present && !state.seenIds.has(restore.deletion)) return;
    }
    for (let index = 0; index < change.value.length; index++)
        if (state.nodes.has(tokenId(change.id, index))) return;
    const adjacentVisibleCut = change.value.length && change.right !== null && !(change.targets || []).length &&
        !(change.restores || []).length && state.order.length === state.visible.length &&
        Number.isInteger(change.start) && change.start >= 0 && change.start <= state.visible.length &&
        (change.left === null ? change.start === 0 : state.visible[change.start - 1]?.id === change.left) &&
        (change.right === null ? change.start === state.visible.length : state.visible[change.start]?.id === change.right);
    if (adjacentVisibleCut) {
        const nodes = new Map(state.nodes), pending = [];
        applyChange(nodes, change, pending, pending);
        const inserted = Array.from({ length: change.value.length }, (_, index) =>
            nodes.get(tokenId(change.id, index)));
        const visible = [...state.visible.slice(0, change.start), ...inserted, ...state.visible.slice(change.start)];
        const order = [...state.order.slice(0, change.start), ...inserted, ...state.order.slice(change.start)];
        return { nodes, visible, order,
            text: state.text.slice(0, change.start) + change.value + state.text.slice(change.start),
            seenIds: state.seenIds, operations: state.operations };
    }
    if (change.value.length && !(change.targets || []).length && !(change.restores || []).length &&
        (state.order.length ? change.left === state.order.at(-1).id && change.right === null :
            change.left === null && change.right === null)) {
        const nodes = new Map(state.nodes), pending = [];
        applyChange(nodes, change, pending, pending);
        const inserted = Array.from({ length: change.value.length }, (_, index) =>
            nodes.get(tokenId(change.id, index)));
        return { nodes, visible: [...state.visible, ...inserted], order: [...state.order, ...inserted],
            text: state.text + change.value, seenIds: state.seenIds, operations: state.operations };
    }
    const nodes = new Map(state.nodes), cloned = new Set();
    const cloneTarget = id => {
        if (cloned.has(id)) return;
        const node = nodes.get(id);
        nodes.set(id, { ...node, deletedBy: node.deletedBy instanceof Set ? new Set(node.deletedBy) : node.deletedBy });
        cloned.add(id);
    };
    for (const id of change.targets || []) cloneTarget(id);
    for (const restore of change.restores || []) cloneTarget(restore.target);
    const deletions = [], restorations = [];
    applyChange(nodes, change, deletions, restorations);
    if (!change.value.length) {
        const order = state.order.map(node => nodes.get(node.id));
        const visible = order.filter(node => !hasDeletions(node.deletedBy));
        return { nodes, visible, order, text: visible.map(node => node.value).join(''),
            seenIds: state.seenIds, operations: state.operations };
    }
    return { ...visibleState(nodes), seenIds: state.seenIds, operations: state.operations };
}

export function prepareChange(state, change) {
    const start = change.start, length = change.length || 0;
    if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0 ||
        start + length > state.visible.length) throw new RangeError('Invalid CRDT text range.');
    const targets = state.visible.slice(start, start + length);
    return {
        ...change, format: 2,
        left: state.visible[start - 1]?.id || null,
        right: state.visible[start + length]?.id || null,
        targets: targets.map(node => node.id),
        restores: [],
        removedValue: targets.map(node => node.value).join(''),
        previousCharacter: state.visible[start - 1]?.value || '',
        nextCharacter: state.visible[start + length]?.value || ''
    };
}

export function replaySequence(log) {
    const snapshot = log.filter(change => change.type === 'snapshot').sort((a, b) => b.id.localeCompare(a.id))[0];
    const nodes = new Map();
    const seen = new Set(snapshot?.seenIds || []);
    const applied = new Set();
    const operations = new Map();
    if (snapshot?.sequence) {
        for (const node of snapshot.sequence) nodes.set(node.id, { ...node, deletedBy: restoreDeletions(node.deletedBy) });
    } else if (snapshot) {
        let after = null;
        for (let index = 0; index < snapshot.value.length; index++) {
            const id = tokenId(snapshot.id, index);
            nodes.set(id, { id, operation: snapshot.id, index, after, value: snapshot.value[index], deletedBy: null });
            after = id;
        }
    }
    const deletions = [], restorations = [];
    const sorted = log.filter(change => change.type !== 'snapshot').slice().sort((a, b) => a.id.localeCompare(b.id));
    for (const raw of sorted) {
        if (seen.has(raw.id) || applied.has(raw.id)) continue;
        applied.add(raw.id);
        // Historical positional operations can only be interpreted in their old
        // deterministic replay order. New operations always carry author identities.
        let change = raw;
        if (raw.format !== 2) {
            const current = visibleState(nodes);
            change = prepareChange(current, { ...raw,
                start: Math.min(raw.start, current.visible.length),
                length: Math.min(raw.length || 0, Math.max(0, current.visible.length - raw.start)) });
        }
        operations.set(change.id, change);
        applyChange(nodes, change, deletions, restorations);
    }
    // Preserve deletes/restores delivered before the insertion they reference.
    for (const [id, deletion] of deletions) { const node = nodes.get(id); if (node) addDeletion(node, deletion); }
    for (const { target, deletion } of restorations) { const node = nodes.get(target); if (node) removeDeletion(node, deletion); }
    return { ...visibleState(nodes), seenIds: new Set([...seen, ...applied]), operations };
}

export function inverseChange(state, change, id, data) {
    const inserted = Array.from({ length: change.value.length }, (_, index) => tokenId(change.id, index));
    const targets = [...inserted, ...(change.restores || []).map(restore => restore.target)];
    let indexes;
    if (targets.length > 8) {
        const targetIds = new Set(targets), positions = new Map();
        for (let index = 0; index < state.visible.length; index++) {
            const target = state.visible[index].id;
            if (targetIds.has(target)) positions.set(target, index);
        }
        indexes = targets.map(target => positions.get(target)).filter(index => index !== undefined);
    } else indexes = targets.map(target => state.visible.findIndex(node => node.id === target)).filter(index => index >= 0);
    return {
        ...data, id, frameId: undefined, history: true, format: 2,
        start: indexes.length ? Math.min(...indexes) : change.start,
        length: indexes.length, value: '', left: change.left, right: change.right,
        targets, restores: (change.targets || []).map(target => ({ target, deletion: change.id })),
        removedValue: indexes.map(index => state.visible[index].value).join('')
    };
}

export function textDiff(before, after) {
    let start = 0, oldEnd = before.length, newEnd = after.length;
    while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
    return { start, length: oldEnd - start, value: after.slice(start, newEnd) };
}
