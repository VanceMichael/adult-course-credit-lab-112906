import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { HttpError, fail, isPlainObject } from '../src/util.mjs';
import { createAuthenticator, parseIdentities, demoIdentities } from '../src/auth.mjs';
import { Store, audit } from '../src/store.mjs';
import { loadDataset, programForApplication, classForId } from '../src/catalog.mjs';
import {
    createApplication,
    submitEvidence,
    evidenceView,
    applicationView,
    evaluate,
    recognizeApplication,
    allocate,
    revokeAllocation,
    createPromise,
    reviewPromise,
    cancelPromise,
    closeApplication,
    createSupplementPlan,
    updatePlanStatus,
    notices,
    classRoster,
    classSeats,
    classView,
    recordLearningFact,
    updateLearningFact,
    factView,
    promiseView,
    planView,
    listApplications,
    getApplication,
    evaluationFor,
    withdrawEvidence,
    replaceEvidence,
    evaluationInputs
} from '../src/handlers/service.mjs';

const maximumBodyBytes = 1024 * 1024;

export async function loadRecords() {
    const index = JSON.parse(await readFile(new URL('../data/index.json', import.meta.url), 'utf8'));
    const streams = new Map();
    for (const [name, spec] of Object.entries(index)) {
        const raw = await readFile(new URL(`../data/${name}.json`, import.meta.url), 'utf8');
        streams.set(name, { spec, raw, records: JSON.parse(raw) });
    }
    return streams;
}

async function readBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > maximumBodyBytes) {
            fail(413, 'body_too_large', `请求体不能超过 ${maximumBodyBytes} 字节`);
        }
        chunks.push(chunk);
    }
    if (chunks.length === 0) {
        return {};
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try {
        const parsed = JSON.parse(text);
        if (!isPlainObject(parsed)) {
            fail(400, 'invalid_body', '请求体必须是 JSON 对象');
        }
        return parsed;
    } catch (error) {
        if (error instanceof HttpError) throw error;
        fail(400, 'invalid_json', '请求体不是合法 JSON');
    }
}

function send(response, status, payload, headers = {}) {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers
    });
    response.end(body);
}

function methodNotAllowed(response, allowed) {
    response.writeHead(405, { Allow: allowed.join(', ') }).end();
}

export async function openApp({
    dataDirectory = null,
    stateFile = null,
    identities = null,
    now = () => new Date()
} = {}) {
    const dataset = dataDirectory ? await loadDatasetFrom(dataDirectory) : await loadDataset();
    const store = await Store.open({ file: stateFile });
    const authenticate = createAuthenticator(
        identities ? parseIdentities(JSON.stringify(identities)) : new Map(Object.entries(demoIdentities))
    );
    const clock = () => {
        const value = now();
        return (value instanceof Date ? value : new Date(value)).toISOString();
    };

    const server = createServer(async (request, response) => {
        try {
            await route(request, response);
        } catch (error) {
            if (error instanceof HttpError) {
                send(response, error.status, {
                    error: { code: error.code, message: error.message, details: error.details ?? null }
                });
                return;
            }
            if (error?.code === 'ENOENT') {
                send(response, 404, { error: { code: 'not_found', message: '资源不存在' } });
                return;
            }
            console.error(error);
            send(response, 500, { error: { code: 'internal_error', message: '服务内部错误' } });
        }
    });

    async function route(request, response) {
        const url = new URL(request.url, 'http://localhost');
        const path = url.pathname;
        const method = request.method;

        if (path === '/' || path === '/records') {
            if (method !== 'GET') return methodNotAllowed(response, ['GET']);
            return send(response, 200, dataset.recordsByStream ? Object.keys(dataset.recordsByStream) : []);
        }
        const recordName = path.match(/^\/records\/([a-z][a-z0-9-]+)$/)?.[1];
        if (recordName) {
            if (method !== 'GET') return methodNotAllowed(response, ['GET']);
            const raw = dataset.rawByStream?.[recordName];
            if (raw === undefined) return send(response, 404, { error: { code: 'not_found', message: '资料不存在' } });
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(raw);
            return;
        }
        if (path === '/health') {
            if (method !== 'GET') return methodNotAllowed(response, ['GET']);
            return send(response, 200, { ok: true, at: clock() });
        }

        // /api/... is the transactional transfer-credit service.
        if (!path.startsWith('/api/')) {
            fail(404, 'not_found', '接口不存在');
        }
        if (!['GET', 'POST'].includes(method)) {
            return methodNotAllowed(response, ['GET', 'POST']);
        }
        const actor = authenticate(request);
        const body = method === 'POST' ? await readBody(request) : {};
        const idempotencyKey = typeof request.headers['idempotency-key'] === 'string'
            ? request.headers['idempotency-key'].slice(0, 200)
            : null;
        const segments = path.split('/').filter(Boolean).slice(1);

        const mutate = operation => store.transaction(async state => {
            const result = await operation(state);
            audit(state, actor, `${method} ${path}`, result?.target ?? null);
            return result;
        });

        const read = operation => store.read(state => operation(state));

        // GET /api/applications
        if (segments.length === 1 && segments[0] === 'applications') {
            if (method === 'GET') {
                return send(response, 200, await read(state => listApplications({ state, actor })));
            }
            const result = await mutate(state => createApplication({
                state,
                dataset,
                actor,
                body,
                idempotencyKey
            }));
            return send(response, result.replayed ? 200 : 201, result.body);
        }

        // GET /api/classes, /api/classes/<id>, /api/classes/<id>/seats, /api/classes/<id>/roster
        if (segments[0] === 'classes') {
            if (segments.length === 1 && method === 'GET') {
                if (actor.role !== 'academic' && actor.role !== 'teacher') {
                    fail(403, 'forbidden', '只有教务或教师可以查看班级');
                }
                const classes = dataset.classes
                    .filter(cls => actor.role === 'academic' || actor.classes.includes(cls.id));
                return send(response, 200, await read(state => classes.map(cls => classView(state, cls, clock()))));
            }
            const cls = classForId(dataset, segments[1]);
            if (segments.length === 2 && method === 'GET') {
                return send(response, 200, await read(state => classView(state, cls, clock())));
            }
            if (segments[2] === 'seats' && method === 'GET') {
                return send(response, 200, await read(state => classSeats({ state, dataset, actor, classId: cls.id, now: clock() })));
            }
            if (segments[2] === 'roster' && method === 'GET') {
                const learner = url.searchParams.get('learner') ?? undefined;
                return send(response, 200, await read(state => classRoster({ state, dataset, actor, classId: cls.id, learner, now: clock() })));
            }
            if (segments[2] === 'learning' && segments.length === 3 && method === 'POST') {
                const result = await mutate(state => recordLearningFact({ state, dataset, actor, body, now: clock() }));
                return send(response, 201, result);
            }
            fail(404, 'not_found', '班级接口不存在');
        }

        // POST /api/learning/<id> correction
        if (segments[0] === 'learning' && segments.length === 2 && method === 'POST') {
            const result = await mutate(state => updateLearningFact({
                state,
                dataset,
                actor,
                factId: segments[1],
                body,
                now: clock()
            }));
            return send(response, 200, result);
        }

        if (segments[0] === 'applications' && segments[1]) {
            const applicationId = segments[1];
            const action = segments[2];

            if (segments.length === 2 && method === 'GET') {
                return send(response, 200, await read(state => getApplication({
                    state,
                    actor,
                    applicationId,
                    now: clock()
                })));
            }
            if (action === 'evidence' && segments.length === 3 && method === 'POST') {
                const result = await mutate(state => submitEvidence({
                    state,
                    dataset,
                    actor,
                    applicationId,
                    body,
                    idempotencyKey
                }));
                return send(response, result.replayed ? 200 : 201, result.body);
            }
            if (action === 'evidence' && segments.length === 4 && method === 'POST') {
                const evidenceId = segments[3];
                if (body.action === 'withdraw') {
                    const result = await mutate(state => withdrawEvidence({
                        state,
                        actor,
                        applicationId,
                        evidenceId,
                        now: clock()
                    }));
                    return send(response, 200, result);
                }
                const result = await mutate(state => replaceEvidence({
                    state,
                    dataset,
                    actor,
                    applicationId,
                    evidenceId,
                    body,
                    now: clock()
                }));
                return send(response, 200, result);
            }
            if (action === 'recognize' && method === 'POST') {
                return send(response, 200, await mutate(state => recognizeApplication({
                    state,
                    actor,
                    applicationId,
                    body,
                    now: clock()
                })));
            }
            if (action === 'evaluate' && method === 'GET') {
                return send(response, 200, await read(state => evaluate({
                    state,
                    actor,
                    applicationId,
                    now: clock()
                })));
            }
            if (action === 'allocations' && segments.length === 3 && method === 'POST') {
                return send(response, 201, await mutate(state => allocate({
                    state,
                    actor,
                    applicationId,
                    body,
                    now: clock()
                })));
            }
            if (action === 'allocations' && segments.length === 4 && method === 'POST') {
                return send(response, 200, await mutate(state => revokeAllocation({
                    state,
                    actor,
                    applicationId,
                    allocationId: segments[3],
                    now: clock()
                })));
            }
            if (action === 'promise' && method === 'POST') {
                return send(response, 201, await mutate(state => createPromise({
                    state,
                    dataset,
                    actor,
                    applicationId,
                    body,
                    now: clock()
                })));
            }
            if (action === 'promise' && method === 'GET') {
                return send(response, 200, await read(state => {
                    const app = state.applications.find(item => item.id === applicationId);
                    if (!app) fail(404, 'application_not_found', `申请 ${applicationId} 不存在`);
                    const promise = state.promises.find(item => item.id === app.promiseId);
                    return {
                        promise: promiseView(promise, clock()),
                        evaluation: evaluationFor(state, app, clock())
                    };
                }));
            }
            if (action === 'review' && method === 'POST') {
                return send(response, 200, await mutate(state => reviewPromise({
                    state,
                    dataset,
                    actor,
                    applicationId,
                    now: clock()
                })));
            }
            if (action === 'close' && method === 'POST') {
                return send(response, 200, await mutate(state => closeApplication({
                    state,
                    actor,
                    applicationId,
                    now: clock()
                })));
            }
            if (action === 'cancel' && method === 'POST') {
                return send(response, 200, await mutate(state => cancelPromise({
                    state,
                    dataset,
                    actor,
                    applicationId,
                    now: clock()
                })));
            }
            if (action === 'plan' && method === 'POST') {
                return send(response, 201, await mutate(state => createSupplementPlan({
                    state,
                    dataset,
                    actor,
                    applicationId,
                    body,
                    now: clock()
                })));
            }
            if (action === 'notices' && method === 'GET') {
                return send(response, 200, await read(state => notices({
                    state,
                    actor,
                    applicationId,
                    now: clock()
                })));
            }
            if (action === 'plan' && segments.length === 3 && method === 'GET') {
                return send(response, 200, await read(state => {
                    const plan = state.plans.find(item => item.applicationId === applicationId && item.status !== 'cancelled');
                    return { plan: planView(plan) };
                }));
            }
        }

        if (segments[0] === 'plans' && segments[1] && segments[2] === 'status' && method === 'POST') {
            return send(response, 200, await mutate(state => updatePlanStatus({
                state,
                actor,
                planId: segments[1],
                status: body.status,
                now: clock()
            })));
        }

        if (segments[0] === 'allocations' && segments.length === 4 && segments[3] === 'revoke' && method === 'POST') {
            return send(response, 200, await mutate(state => revokeAllocation({
                state,
                actor,
                applicationId: segments[1],
                allocationId: segments[2],
                now: clock()
            })));
        }

        fail(404, 'not_found', '接口不存在');
    }

    server.store = store;
    server.dataset = dataset;
    server.clock = clock;
    return server;
}

async function loadDatasetFrom(directory) {
    const { readFile } = await import('node:fs/promises');
    const { buildDataset } = await import('../src/catalog.mjs');
    const names = ['index', 'attendance', 'exams', 'programs', 'classes', 'learning'];
    const raw = Object.fromEntries(await Promise.all(
        names.map(async name => [name, await readFile(`${directory}/${name}.json`, 'utf8')])
    ));
    const loaded = Object.fromEntries(names.map(name => [name, JSON.parse(raw[name])]));
    const dataset = buildDataset(loaded);
    dataset.recordsByStream = Object.fromEntries(
        names.filter(name => name !== 'index').map(name => [name, loaded[name]])
    );
    dataset.rawByStream = Object.fromEntries(
        names.filter(name => name !== 'index').map(name => [name, raw[name]])
    );
    return dataset;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 8090);
    const stateFile = process.env.STATE_FILE ?? null;
    const identities = process.env.RECORDS_IDENTITIES ?? null;
    const server = await openApp({
        stateFile,
        identities: identities ? JSON.parse(identities) : null
    });
    server.listen(port, '127.0.0.1', () => {
        console.log(`资料接口 http://127.0.0.1:${server.address().port}/records`);
        console.log(`转学服务 http://127.0.0.1:${server.address().port}/api/applications`);
    });
}
