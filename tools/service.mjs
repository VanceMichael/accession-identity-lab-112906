import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadRecords } from './records.mjs';
import { Collection, CollectionError } from './collection.mjs';

const MAX_BODY = 256 * 1024;

function send(response, status, payload, extra = {}) {
    const body = payload == null ? '' : JSON.stringify(payload);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extra
    });
    response.end(body);
}

function actorFrom(request) {
    const token = request.headers['authorization'];
    if (typeof token === 'string' && token.startsWith('Bearer ')) {
        const [role, id] = token.slice(7).split(':', 2);
        if (role) return { id: id || role, role };
    }
    const id = request.headers['x-actor-id'];
    const role = request.headers['x-actor-role'];
    if (!role || typeof role !== 'string') return null;
    return { id: typeof id === 'string' && id ? id : role, role };
}

function requireActor(request) {
    const actor = actorFrom(request);
    if (!actor) throw new CollectionError('forbidden', '需要工作人员身份', { status: 403 });
    return actor;
}

function viewpointFrom(request) {
    const view = request.headers['x-viewpoint'];
    if (typeof view === 'string' && view) return view;
    const role = request.headers['x-actor-role'];
    return typeof role === 'string' && role ? role : 'reader';
}

function isStaffView(viewpoint) {
    return ['cataloger', 'preservation', 'donation-officer', 'librarian', 'staff', 'admin'].includes(viewpoint);
}

function publicUnit(collection, unit) {
    const ids = Array.isArray(unit.labels) ? unit.labels.filter(label => typeof label === 'string') : [];
    return {
        catalogId: unit.catalogId ?? collection._catalogId(unit.id),
        labels: ids.filter(label => collection._isLabelPublic(label)).map(label => collection._describeLabel(label))
    };
}

function versionView(collection, snapshot, staff) {
    const units = snapshot.units
        .filter(unit => staff || (unit.status === 'confirmed' && unit.public))
        .map(unit => {
            const labels = staff ? unit.labels : unit.labels.filter(label => collection._isLabelPublic(label));
            return { unit: unit.id, catalogId: collection._catalogId(unit.id), status: unit.status, public: unit.public, labels };
        })
        .filter(unit => staff || unit.labels.length > 0);
    return {
        version: snapshot.version,
        at: snapshot.at,
        reason: snapshot.reason ?? null,
        kind: snapshot.kind ?? null,
        units: staff ? units : units.map(unit => ({ catalogId: unit.catalogId, labels: unit.labels }))
    };
}

function pathLabel(value) {
    if (value == null) return undefined;
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

async function readBody(request) {
    const contentType = String(request.headers['content-type'] ?? '');
    if (contentType && !contentType.includes('json')) {
        throw new CollectionError('unsupported-media-type', '请求体必须是 application/json', { status: 415 });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY) {
            const error = new CollectionError('body-too-large', '请求体过大', { status: 413 });
            throw error;
        }
        chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
        const parsed = JSON.parse(raw);
        if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
        }
        return parsed;
    } catch {
        throw new CollectionError('invalid-json', '请求体必须是 JSON 对象', { status: 400 });
    }
}

function param(url, name) {
    return url.searchParams.get(name) ?? undefined;
}

const WRITE_FIELDS = {
    proposal: new Set(['kind', 'left', 'right', 'unit', 'groups', 'basis', 'note', 'evidence', 'holder', 'at']),
    decision: new Set(['decision', 'note', 'checked', 'holder', 'at']),
    activation: new Set(['at', 'note']),
    loan: new Set(['reference', 'receipt', 'donor', 'labels', 'purpose', 'at']),
    delivery: new Set(['at', 'labels', 'recipient', 'note']),
    return: new Set(['at', 'labels', 'note'])
};

function checkFields(body, allowed, action) {
    const unknown = Object.keys(body).filter(key => !allowed.has(key));
    if (unknown.length > 0) {
        throw new CollectionError('unknown-field', `${action} 不认识的字段`, { status: 400, details: { unknown } });
    }
}

function truthy(value) {
    if (value == null) return undefined;
    return ['1', 'true', 'yes'].includes(String(value).toLowerCase());
}

export function createService(collection, { records = null, now = () => new Date() } = {}) {
    const stamp = () => `"rev-${collection.revision}"`;

    function precondition(request) {
        const header = request.headers['if-match'];
        if (typeof header !== 'string' || header === '') return;
        if (header.trim() !== '*' && header.trim() !== stamp()) {
            throw new CollectionError('precondition-failed', '目录在你读取之后已经变化，请重新读取再提交', {
                status: 412,
                details: { current: stamp() }
            });
        }
    }

    async function dispatch(request, response) {
        const url = new URL(request.url, 'http://localhost');
        const method = request.method;
        const parts = url.pathname.split('/').filter(Boolean);
        const actor = actorFrom(request);
        const viewpoint = viewpointFrom(request);

        if (parts.length === 0 || (parts.length === 1 && parts[0] === 'records')) {
            if (method !== 'GET') throw new CollectionError('method-not-allowed', '资料接口只读', { status: 405 });
            if (!records) throw new CollectionError('unavailable', '资料接口未配置', { status: 503 });
            if (parts.length === 0) {
                send(response, 200, [...records.keys()]);
            } else {
                const names = [...records.keys()];
                send(response, 200, names);
            }
            return;
        }

        if (parts[0] === 'records') {
            if (method !== 'GET') throw new CollectionError('method-not-allowed', '资料接口只读', { status: 405 });
            const name = parts[1];
            const source = records?.get(name);
            if (!source) throw new CollectionError('not-found', '没有这类资料', { status: 404 });
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            response.end(source.raw);
            return;
        }

        if (parts[0] === 'service') {
            if (method !== 'GET') throw new CollectionError('method-not-allowed', '只读', { status: 405 });
            send(response, 200, {
                name: '馆藏登记与查验服务',
                version: 1,
                roles: ['cataloger', 'preservation', 'donation-officer', 'librarian', 'staff', 'admin', 'reader'],
                description: '标签编号只在 issuer 与 series 划定的范围内有效',
                sources: records ? [...records.keys()] : []
            });
            return;
        }

        if (method === 'GET' && parts.length === 1 && parts[0] === 'catalog') {
            send(response, 200, collection.catalogSnapshot({ publicOnly: !isStaffView(viewpoint) }));
            return;
        }

        if (parts.length === 2 && parts[0] === 'catalog' && method === 'GET') {
            const version = Number(parts[1]);
            const snapshot = collection.versions?.[version];
            if (!snapshot) throw new CollectionError('not-found', '没有这个目录版本', { status: 404 });
            send(response, 200, {
                version: snapshot.version,
                at: snapshot.at,
                reason: snapshot.reason,
                kind: snapshot.kind,
                units: snapshot.units.map(unit => ({
                    unit: unit.id,
                    catalogId: collection._catalogId(unit.id),
                    status: unit.status,
                    public: unit.public,
                    labels: unit.labels
                }))
            });
            return;
        }

        if (['proposals', 'history', 'discrepancies'].includes(parts[0]) && !isStaffView(viewpoint)) {
            throw new CollectionError('forbidden', '该接口只对工作人员开放', { status: 403 });
        }

        if (parts[0] === 'units') {
            if (method === 'GET' && parts.length === 1) {
                const units = collection.listUnits({
                    status: param(url, 'status'),
                    label: param(url, 'label'),
                    public: truthy(param(url, 'public'))
                });
                send(response, 200, isStaffView(viewpoint)
                    ? units
                    : units.filter(unit => unit.status === 'confirmed' && unit.public)
                        .map(unit => publicUnit(collection, unit))
                        .filter(entry => entry.labels.length > 0));
                return;
            }
            if (method === 'GET' && parts.length === 2) {
                const view = collection.unitView(pathLabel(parts[1]));
                if (!isStaffView(viewpoint) && !(view.status === 'confirmed' && view.public)) {
                    throw new CollectionError('not-found', '没有这个公开条目', { status: 404 });
                }
                send(response, 200, isStaffView(viewpoint) ? view : publicUnit(collection, view));
                return;
            }
        }

        if (parts[0] === 'labels' && method === 'GET' && parts.length === 1) {
            if (!isStaffView(viewpoint)) {
                throw new CollectionError('forbidden', '按编号反查保管单元只对工作人员开放', { status: 403 });
            }
            const issuer = param(url, 'issuer');
            const series = param(url, 'series');
            const tag = param(url, 'tag');
            send(response, 200, collection.resolveLabel({
                issuer,
                series: series != null && /^\d+$/.test(series) ? Number(series) : series,
                tag
            }));
            return;
        }

        if (parts[0] === 'citations' && method === 'GET' && parts.length === 2) {
            send(response, 200, collection.citationView(pathLabel(parts[1]), { viewpoint }));
            return;
        }

        if (parts[0] === 'proposals') {
            if (method === 'GET' && parts.length === 1) {
                send(response, 200, collection.listProposals({
                    status: param(url, 'status'),
                    kind: param(url, 'kind'),
                    unit: param(url, 'unit')
                }));
                return;
            }
            if (method === 'GET' && parts.length === 2) {
                send(response, 200, collection.getProposal(pathLabel(parts[1])));
                return;
            }
            if (method === 'POST' && parts.length === 1) {
                requireStaff(actor);
                precondition(request);
                const body = await readBody(request);
                checkFields(body, WRITE_FIELDS.proposal, '提案');
                if (body.kind != null && body.kind !== 'split' && body.kind !== 'merge') {
                    throw new CollectionError('invalid-input', 'kind 必须是 merge 或 split', { status: 400 });
                }
                const result = body.kind === 'split'
                    ? collection.proposeSplit(body, actor)
                    : collection.proposeMerge(body, actor);
                send(response, 201, result);
                return;
            }
            if (method === 'POST' && parts.length === 3) {
                const id = pathLabel(parts[1]);
                const action = parts[2];
                requireStaff(actor);
                precondition(request);
                const body = await readBody(request);
                let result;
                if (action === 'review') {
                    checkFields(body, WRITE_FIELDS.decision, '核对');
                    result = collection.reviewProposal(id, body, actor);
                } else if (action === 'sign') {
                    checkFields(body, WRITE_FIELDS.decision, '签认');
                    result = collection.signProposal(id, body, actor);
                } else if (action === 'activate') {
                    checkFields(body, WRITE_FIELDS.activation, '启用');
                    result = collection.activateProposal(id, body, actor);
                } else {
                    throw new CollectionError('not-found', '没有这个审批动作', { status: 404 });
                }
                send(response, 200, result);
                return;
            }
            throw new CollectionError('method-not-allowed', '不支持的方法', { status: 405 });
        }

        if (parts[0] === 'loans' && !isStaffView(viewpoint)) {
            throw new CollectionError('forbidden', '借调台账只对工作人员开放', { status: 403 });
        }

        if (parts[0] === 'loans') {
            if (method === 'GET' && parts.length === 1) {
                send(response, 200, collection.listLoans({
                    status: param(url, 'status'),
                    receipt: param(url, 'receipt'),
                    reference: param(url, 'reference'),
                    label: param(url, 'label'),
                    purpose: param(url, 'purpose')
                }));
                return;
            }
            if (method === 'POST' && parts.length === 1) {
                requireStaff(actor);
                precondition(request);
                const body = await readBody(request);
                checkFields(body, WRITE_FIELDS.loan, '借调登记');
                const result = collection.requestLoan(body, actor);
                send(response, 201, result);
                return;
            }
            if (method === 'GET' && parts.length === 3 && parts[2] === 'outstanding') {
                send(response, 200, collection.outstandingOf(pathLabel(parts[1])));
                return;
            }
            if (method === 'GET' && parts.length === 2) {
                send(response, 200, collection.getLoan(pathLabel(parts[1])));
                return;
            }
            if (method === 'POST' && parts.length === 3) {
                const reference = pathLabel(parts[1]);
                requireStaff(actor);
                precondition(request);
                const body = await readBody(request);
                const action = parts[2];
                let result;
                if (action === 'deliver') {
                    checkFields(body, WRITE_FIELDS.delivery, '交付');
                    result = collection.deliverLoan(reference, body, actor);
                } else if (action === 'return') {
                    checkFields(body, WRITE_FIELDS.return, '归还');
                    result = collection.returnLoan(reference, body, actor);
                } else {
                    throw new CollectionError('not-found', '没有这个借调动作', { status: 404 });
                }
                send(response, 200, result);
                return;
            }
            throw new CollectionError('method-not-allowed', '不支持的方法', { status: 405 });
        }

        if (parts[0] === 'history' && method === 'GET' && parts.length === 1) {
            send(response, 200, collection.history(param(url, 'reference')));
            return;
        }

        if (parts[0] === 'assignment' && method === 'GET' && parts.length === 2) {
            const resolved = collection.resolveLabel({ issuer: param(url, 'issuer'), series: param(url, 'series'), tag: param(url, 'tag') });
            send(response, 200, collection.currentAssignment(resolved.labelId));
            return;
        }

        if (parts[0] === 'labels' && method === 'GET' && parts.length === 2) {
            const resolved = collection.resolveLabel({
                issuer: param(url, 'issuer'),
                series: param(url, 'series') != null && /^\d+$/.test(param(url, 'series')) ? Number(param(url, 'series')) : param(url, 'series'),
                tag: param(url, 'tag')
            });
            if (!isStaffView(viewpoint) && resolved.labelId) {
                throw new CollectionError('forbidden', '按编号反查保管单元只对工作人员开放', { status: 403 });
            }
            send(response, 200, resolved);
            return;
        }

        if (parts[0] === 'discrepancies' && method === 'GET' && parts.length === 1) {
            send(response, 200, collection.discrepancyReport());
            return;
        }

        throw new CollectionError('not-found', '没有这个资源', { status: 404 });
    }

    function requireStaff(actor) {
        if (!actor) throw new CollectionError('forbidden', '需要工作人员身份', { status: 403 });
    }

    /* 写操作串行执行，避免两个请求各自读到同一份目录后互相覆盖。 */
    let queue = Promise.resolve();
    function serialize(task) {
        const run = queue.then(task, task);
        queue = run.then(() => undefined, () => undefined);
        return run;
    }

    return createServer((request, response) => {
        response.setHeader('ETag', stamp());
        const isWrite = request.method !== 'GET' && request.method !== 'HEAD';
        const handle = () => dispatch(request, response)
            .catch(error => {
                if (error instanceof CollectionError) {
                    send(response, error.status, {
                        error: error.code,
                        message: error.message,
                        ...(error.details ? { details: error.details } : {})
                    }, { ETag: stamp() });
                    return;
                }
                send(response, 500, { error: 'internal', message: '服务内部错误' }, { ETag: stamp() });
            });
        if (isWrite) serialize(handle);
        else handle();
    });
}

export async function openService(options = {}) {
    const records = options.records ?? await loadRecords();
    const collection = options.collection ?? new Collection(records, options);
    return createService(collection, { records, ...options });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 8090);
    const server = await openService();
    server.listen(port, '127.0.0.1', () => {
        console.log(`馆藏服务 http://127.0.0.1:${server.address().port}/service`);
    });
}
