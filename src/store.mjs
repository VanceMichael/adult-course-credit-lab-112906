import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const STATE_VERSION = 1;

export function initialState() {
    return {
        version: STATE_VERSION,
        counters: {
            application: 0,
            evidence: 0,
            allocation: 0,
            promise: 0,
            notice: 0,
            plan: 0,
            planItem: 0,
            learning: 0,
            audit: 0,
            idempotency: 0
        },
        applications: [],
        evidence: [],
        allocations: [],
        promises: [],
        notices: [],
        plans: [],
        learning: [],
        idempotency: [],
        audit: []
    };
}

const collections = ['applications', 'evidence', 'allocations', 'promises', 'notices', 'plans', 'learning', 'idempotency', 'audit'];

function hydrate(raw) {
    const base = initialState();
    if (!raw || typeof raw !== 'object') {
        return base;
    }
    if (raw.version !== STATE_VERSION) {
        throw new Error(`不支持的状态版本 ${raw.version}，需要 ${STATE_VERSION}`);
    }
    const hydrated = {
        ...base,
        ...raw,
        counters: { ...base.counters, ...(raw.counters ?? {}) }
    };
    for (const name of collections) {
        hydrated[name] = Array.isArray(raw[name]) ? raw[name] : [];
    }
    return hydrated;
}

export class Store {
    #file;
    #data;
    #queue = Promise.resolve();
    #temporary = null;

    constructor({ file = null, data } = {}) {
        this.#file = file;
        this.#data = hydrate(data);
    }

    static async open({ file = null } = {}) {
        let raw;
        if (file) {
            try {
                raw = JSON.parse(await readFile(file, 'utf8'));
            } catch (error) {
                if (error.code !== 'ENOENT') {
                    throw error;
                }
            }
        }
        return new Store({ file, data: raw });
    }

    get data() {
        return this.#data;
    }

    async #persist() {
        if (!this.#file) {
            return;
        }
        await mkdir(dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(temporary, `${JSON.stringify(this.#data, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, this.#file);
    }

    /** Serialize all mutations so interleaved async requests cannot double-book seats. */
    transaction(operation) {
        const run = this.#queue.then(async () => {
            const backup = structuredClone(this.#data);
            let result;
            try {
                result = await operation(this.#data);
                await this.#persist();
            } catch (error) {
                this.#data = backup;
                throw error;
            }
            return result;
        });
        this.#queue = run.catch(() => {});
        return run;
    }

    async read(operation) {
        await this.#queue;
        return operation(this.#data);
    }

    async reset() {
        this.#data = initialState();
        await this.#persist();
    }
}

export function count(state, collection) {
    state.counters[collection] = (state.counters[collection] ?? 0) + 1;
    return state.counters[collection];
}

export function newId(state, collection, prefix) {
    const value = count(state, collection);
    return `${prefix}-${String(value).padStart(4, '0')}`;
}

export function audit(state, actor, action, target, detail = undefined) {
    const id = newId(state, 'audit', 'audit');
    state.audit.push({
        id,
        at: detail?.at ?? new Date().toISOString(),
        actor: actor ? { role: actor.role, id: actor.id } : null,
        action,
        target,
        detail
    });
    if (state.audit.length > 5000) {
        state.audit.splice(0, state.audit.length - 5000);
    }
    return id;
}
