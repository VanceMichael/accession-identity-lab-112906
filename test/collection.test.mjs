import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { Collection, CollectionError } from '../tools/collection.mjs';
import { loadRecords } from '../tools/records.mjs';
import { openService } from '../tools/service.mjs';

const CLOCK = '2026-11-30T12:00:00+08:00';
const staff = { id: 'li', role: 'cataloger' };
const preservation = { id: 'wang', role: 'preservation' };
const donationOfficer = { id: 'zhao', role: 'donation-officer' };
const librarian = { id: 'chen', role: 'librarian' };

async function fresh() {
    return new Collection(await loadRecords(), { now: () => new Date(CLOCK) });
}

async function server(t) {
    const service = await openService({ now: () => new Date(CLOCK) });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => new Promise(resolve => service.close(resolve)));
    const base = `http://127.0.0.1:${service.address().port}`;
    const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
        const reply = await fetch(base + path, {
            method,
            headers: {
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                ...headers
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await reply.text();
        return { status: reply.status, headers: reply.headers, body: text ? JSON.parse(text) : null };
    };
    return { base, call, service };
}

async function approvedMerge(collection, request = { left: 'card-12', right: 'card-24' }) {
    const proposal = collection.proposeMerge(request, staff);
    collection.reviewProposal(proposal.id, {
        decision: 'approve',
        checked: proposal.labels,
        holder: 'box-B'
    }, preservation);
    if (proposal.requiresDonationSignOff) {
        collection.signProposal(proposal.id, { decision: 'sign' }, donationOfficer);
    }
    return collection.activateProposal(proposal.id, {}, staff).proposal;
}

test('编号相同只在 issuer 与 series 划定的范围内相等', async () => {
    const collection = await fresh();
    const factory = collection.resolveLabel({ issuer: '原厂', series: 'J7', tag: '007' });
    const donation = collection.resolveLabel({ issuer: '捐赠点', series: 2025, tag: '007' });
    assert.equal(factory.labelId, 'card-12');
    assert.equal(donation.labelId, 'card-24');
    assert.notEqual(factory.unit.id, donation.unit.id);
    assert.throws(
        () => collection.resolveLabel({ issuer: '捐赠点', series: 'J7', tag: '007' }),
        error => error instanceof CollectionError && error.code === 'unknown-label'
    );
    assert.throws(
        () => collection.resolveLabel({ issuer: '原厂', series: 'J7', tag: '31' }),
        error => error.code === 'unknown-label'
    );
});

test('观察只是并件依据；未启用的结论不改变当前目录', async () => {
    const collection = await fresh();
    const before = collection.catalogSnapshot();
    const proposal = collection.proposeMerge({ left: 'card-12', right: 'card-24' }, staff);
    assert.equal(proposal.status, 'pending');
    assert.equal(collection.catalogSnapshot().version, before.version);
    assert.deepEqual(collection.catalogSnapshot().units, before.units);
    assert.equal(collection.units.get(proposal._internal?.leftUnit ?? collection.membership.get('card-12')).status, 'confirmed');

    collection.reviewProposal(proposal.id, { decision: 'approve', checked: proposal.labels }, preservation);
    assert.equal(collection.catalogSnapshot().version, before.version, '核对之后仍然没有改目录');

    collection.signProposal(proposal.id, { decision: 'sign' }, donationOfficer);
    assert.equal(collection.catalogSnapshot().version, before.version);

    const activated = collection.activateProposal(proposal.id, {}, staff);
    assert.equal(collection.catalogSnapshot().version, before.version + 1);
    const merged = collection.listUnits().find(unit => unit.labels.includes('card-24'));
    assert.deepEqual(merged.labels, ['card-12', 'card-24']);
    assert.equal(activated.proposal.status, 'activated');
});

test('观察相互矛盾时不能并件', async () => {
    const collection = await fresh();
    assert.throws(
        () => collection.proposeMerge({ left: 'card-31', right: 'card-32' }, staff),
        error => error.code === 'contradictory-evidence'
    );
});

test('不同捐赠方的并件需要保存核对与捐赠签认，并记录争议范围', async () => {
    const collection = await fresh();
    const proposal = collection.proposeMerge({ left: 'card-12', right: 'card-24' }, staff);
    assert.equal(proposal.requiresDonationSignOff, true);
    assert.deepEqual(proposal.donations.sort(), ['guest-1', 'guest-2']);

    assert.throws(
        () => collection.activateProposal(proposal.id, {}, staff),
        error => error.code === 'review-required'
    );
    collection.reviewProposal(proposal.id, { decision: 'approve', checked: proposal.labels }, preservation);
    assert.throws(
        () => collection.activateProposal(proposal.id, {}, staff),
        error => error.code === 'sign-off-required'
    );
    assert.throws(
        () => collection.signProposal(proposal.id, { decision: 'sign' }, librarian),
        error => error.code === 'forbidden'
    );
    assert.equal(collection.signProposal(proposal.id, { decision: 'sign' }, donationOfficer).status, 'reviewed');
    assert.equal(collection.activateProposal(proposal.id, {}, staff).proposal.status, 'activated');
});

test('核对必须覆盖要确认的实物', async () => {
    const collection = await fresh();
    const proposal = collection.proposeMerge({ left: 'card-12', right: 'card-24' }, staff);
    assert.throws(
        () => collection.reviewProposal(proposal.id, { decision: 'approve', checked: ['card-12'] }, preservation),
        error => error.code === 'review-incomplete'
    );
    assert.equal(collection.getProposal(proposal.id).status, 'pending');
});

test('拆分后无法归位的实物进入待核，依赖它的借调挂起并列出仍可办理的部分', async () => {
    const collection = await fresh();
    const merged = await approvedMerge(collection);
    const proposal = collection.proposeSplit({
        unit: merged.result.mergedUnit,
        groups: [{ labels: ['card-12'], verified: true, holder: 'box-B' }]
    }, staff);
    assert.deepEqual(proposal.unassigned, ['card-24']);
    collection.reviewProposal(proposal.id, { decision: 'approve', checked: ['card-12'] }, preservation);
    const result = collection.activateProposal(proposal.id, {}, staff).proposal.result;

    const piece = result.pieces.find(entry => entry.labels.includes('card-12'));
    assert.equal(piece.status, 'confirmed');
    const parked = result.parked.find(entry => entry.labels.includes('card-24'));
    assert.ok(parked, '没落位的那件要单列为待核');

    const loan = collection.getLoan('L-139');
    assert.equal(loan.status, 'blocked');
    assert.deepEqual(loan.availability.parked, ['card-24']);
    assert.deepEqual(loan.availability.actionable, []);
    assert.ok(loan.holds.some(hold => hold.kind === 'unverified-piece' || hold.reason === 'legal-review-pending'));
});

test('部分可办理时仍列出独立部件与用途', async () => {
    const collection = await fresh();
    const merged = await approvedMerge(collection);
    const request = collection.requestLoan({
        donor: 'guest-1',
        labels: ['card-12', 'card-31'],
        purpose: 'exhibition'
    }, librarian);
    /* 合并后的单元混入了待定条款，整单先挂起，但独立部件仍要能列出。 */
    assert.equal(request.status, 'blocked');
    assert.deepEqual(request.scope.labels.sort(), ['card-12', 'card-24', 'card-31']);

    /* 合并里只有 card-12 经保存核对继承；card-24 未核对，进入待核。 */
    const proposal = collection.proposeSplit({
        unit: merged.result.mergedUnit,
        groups: [{ labels: ['card-12'], verified: true, holder: 'box-B' }]
    }, staff);
    collection.reviewProposal(proposal.id, { decision: 'approve', checked: ['card-12'] }, preservation);
    collection.activateProposal(proposal.id, {}, staff);

    const loan = collection.getLoan(request.reference);
    assert.equal(loan.status, 'blocked');
    assert.deepEqual(loan.availability.actionable.sort(), ['card-12', 'card-31']);
    assert.deepEqual(loan.availability.parked, ['card-24']);
    assert.equal(loan.availability.purposeForActionable.allowed, true);
    assert.deepEqual(loan.availability.purposeForActionable.allowedBy, ['terms-a']);
});

test('交付后拆分不会把仍在外的实物记成已回库', async () => {
    const collection = await fresh();
    const merged = await approvedMerge(collection);
    const delivered = collection.getLoan('L-127');
    assert.equal(delivered.status, 'partially-returned');
    assert.deepEqual(delivered.outstanding, ['card-12']);

    const proposal = collection.proposeSplit({
        unit: merged.result.mergedUnit,
        groups: [
            { labels: ['card-12'], verified: true },
            { labels: ['card-24'], verified: true }
        ]
    }, staff);
    collection.reviewProposal(proposal.id, { decision: 'approve', checked: ['card-12', 'card-24'] }, preservation);
    collection.activateProposal(proposal.id, {}, staff);

    const after = collection.getLoan('L-127');
    assert.equal(after.status, 'partially-returned');
    assert.deepEqual(after.outstanding, ['card-12']);

    const outstanding = collection.outstandingOf('L-127');
    assert.equal(outstanding.outstanding.length, 1);
    assert.equal(outstanding.outstanding[0].label.label, 'card-12');
    assert.equal(outstanding.outstanding[0].custody, 'confirmed');
    assert.equal(outstanding.outstanding[0].responsibility.clause, 'terms-a');
});

test('借用范围锁定在交付时的实物；并件后的同一实物不能借第二次', async () => {
    const collection = await fresh();
    const merged = await approvedMerge(collection);
    assert.ok(merged.result.mergedUnit);

    const again = collection.requestLoan({
        receipt: 'recv-2',
        labels: ['card-24'],
        purpose: 'exhibition'
    }, librarian);
    assert.throws(
        () => collection.deliverLoan(again.reference, {}, librarian),
        error => error.code === 'label-already-out'
    );

    const sameItemOtherDonor = collection.requestLoan({
        receipt: 'recv-1',
        labels: ['card-12'],
        purpose: 'exhibition'
    }, librarian);
    assert.throws(
        () => collection.deliverLoan(sameItemOtherDonor.reference, {}, librarian),
        error => error.code === 'label-already-out'
    );
});

test('合并后的标识不能借两次同一件：交付按当前保管单元锁定', async () => {
    const collection = await fresh();
    const first = collection.requestLoan({ receipt: 'recv-3', labels: ['card-32'], purpose: 'repair' }, librarian);
    const second = collection.requestLoan({ receipt: 'recv-3', labels: ['card-32'], purpose: 'repair' }, librarian);
    assert.equal(second.reference, first.reference);
    assert.equal(second.reused, true);
    assert.equal(collection.deliverLoan(first.reference, {}, librarian).status, 'delivered');
    const other = collection.requestLoan({ reference: 'L-900', donor: 'guest-3', labels: ['card-32'], purpose: 'repair' }, librarian);
    assert.equal(other.reference, 'L-900');
    assert.throws(
        () => collection.deliverLoan(other.reference, {}, librarian),
        error => error.code === 'label-already-out'
    );
});

test('用途不符合接收条款时不能交付，拆件后出现的更严限制只影响未交付申请', async () => {
    const collection = await fresh();
    assert.throws(
        () => collection.deliverLoan(
            collection.requestLoan({ receipt: 'recv-3', labels: ['card-32'], purpose: 'exhibition' }, librarian).reference,
            {},
            librarian
        ),
        error => error.code === 'purpose-not-permitted' && error.status === 403
    );

    const legal = collection.requestLoan({ receipt: 'recv-2', labels: ['card-24'], purpose: 'exhibition' }, librarian);
    assert.equal(legal.status, 'blocked');

    const merged = await approvedMerge(collection);
    const stillBlocked = collection.getLoan(legal.reference);
    assert.equal(stillBlocked.status, 'blocked');
    assert.ok(stillBlocked.holds.some(hold => hold.reason === 'legal-review-pending'));

    const delivered = collection.getLoan('L-127');
    assert.equal(delivered.status, 'partially-returned');
    assert.deepEqual(delivered.outstanding, ['card-12']);
    assert.equal(delivered.purpose, 'exhibition');
});

test('部分归还后按原交付单查得到仍在外的实物与保管责任', async () => {
    const collection = await fresh();
    const outstanding = collection.outstandingOf('L-127');
    assert.equal(outstanding.reference, 'L-127');
    assert.equal(outstanding.status, 'partially-returned');
    assert.deepEqual(outstanding.outstanding.map(row => row.label.label), ['card-12']);
    const responsibility = outstanding.outstanding[0].responsibility;
    assert.equal(responsibility.clause, 'terms-a');
    assert.equal(responsibility.holder, 'box-B');
    assert.equal(responsibility.donor, 'guest-1');
    assert.deepEqual(outstanding.returns[0].labels, ['card-31']);

    const returned = collection.returnLoan('L-127', { labels: ['card-12'] }, librarian);
    assert.deepEqual(returned.accepted, ['card-12']);
    assert.equal(collection.getLoan('L-127').status, 'returned');
    assert.deepEqual(collection.outstandingOf('L-127').outstanding, []);
});

test('交付单是唯一事实来源：重复申请沿用原单，归还按原单核对', async () => {
    const collection = await fresh();
    const merged = await approvedMerge(collection);
    assert.ok(merged.result.mergedUnit);

    const tail = collection.requestLoan({ donor: 'guest-1', labels: ['card-31'], purpose: 'exhibition' }, librarian);
    const delivery = collection.deliverLoan(tail.reference, {}, librarian);
    assert.equal(delivery.status, 'delivered');

    const duplicate = collection.requestLoan({ donor: 'guest-1', labels: ['card-31'], purpose: 'exhibition' }, librarian);
    assert.equal(duplicate.reference, tail.reference, JSON.stringify({ tail: tail.reference, duplicate: duplicate.reference, status: tail.status, req: tail.requestedAt }));
    assert.equal(duplicate.reused, true);

    assert.throws(
        () => collection.returnLoan(tail.reference, { labels: ['card-12'] }, librarian),
        error => error.code === 'label-not-outstanding'
    );
    const returned = collection.returnLoan(tail.reference, { labels: ['card-31'] }, librarian);
    assert.deepEqual(returned.accepted, ['card-31']);
    assert.equal(returned.status, 'returned');
    assert.deepEqual(collection.outstandingOf(tail.reference).outstanding, []);
});

test('并发读改写：旧的预条件不能改写目录', async t => {
    const { call } = await server(t);
    const staffHeaders = { 'x-actor-role': 'cataloger', 'x-actor-id': 'li' };
    const read = await call('/catalog', { headers: staffHeaders });
    const stale = read.headers.get('etag');

    const first = await call('/loans', {
        method: 'POST',
        headers: { ...staffHeaders, 'if-match': stale },
        body: { receipt: 'recv-3', labels: ['card-32'], purpose: 'repair' }
    });
    assert.equal(first.status, 201);

    const second = await call('/loans', {
        method: 'POST',
        headers: { ...staffHeaders, 'if-match': stale },
        body: { receipt: 'recv-1', labels: ['card-12'], purpose: 'exhibition' }
    });
    assert.equal(second.status, 412);
    assert.equal(second.body.error, 'precondition-failed');
});

test('目录回执与借调回执不能拼出以不适用许可借出的新单', async t => {
    const { call } = await server(t);
    const librarianHeaders = { 'x-actor-role': 'librarian', 'x-viewpoint': 'librarian' };
    const staffHeaders = { 'x-actor-role': 'cataloger', 'x-viewpoint': 'cataloger' };
    const preservationHeaders = { 'x-actor-role': 'preservation' };
    const officerHeaders = { 'x-actor-role': 'donation-officer' };

    const catalog = await call('/catalog', { headers: staffHeaders });
    const proposal = await call('/proposals', {
        method: 'POST',
        headers: { ...staffHeaders, 'if-match': catalog.headers.get('etag') },
        body: {
            kind: 'merge',
            left: { issuer: '原厂', series: 'J7', tag: '007' },
            right: { issuer: '捐赠点', series: 2025, tag: '007' }
        }
    });
    assert.equal(proposal.status, 201);
    const id = proposal.body.id;
    assert.equal((await call(`/proposals/${id}/review`, {
        method: 'POST',
        headers: preservationHeaders,
        body: { decision: 'approve', checked: ['card-12', 'card-24'] }
    })).status, 200);
    assert.equal((await call(`/proposals/${id}/sign`, {
        method: 'POST',
        headers: officerHeaders,
        body: { decision: 'sign' }
    })).status, 200);

    /* 两份并发的落库请求带着同一个旧目录回执，只有一份能生效。 */
    const current = await call('/catalog', { headers: staffHeaders });
    const etag = current.headers.get('etag');
    const results = await Promise.all([
        call(`/proposals/${id}/activate`, { method: 'POST', headers: { ...staffHeaders, 'if-match': etag }, body: {} }),
        call('/loans', {
            method: 'POST',
            headers: { ...librarianHeaders, 'if-match': etag },
            body: { receipt: 'recv-2', labels: ['card-24'], purpose: 'exhibition' }
        })
    ]);
    const statuses = results.map(result => result.status).sort();
    assert.ok(statuses.includes(412), `其中一份必须被旧的预条件挡住：${statuses}`);

    const live = await call('/catalog', { headers: staffHeaders });
    const matching = live.body.units.filter(unit => unit.labels.includes('card-24'));
    assert.equal(matching.length, 1);
});

test('旧引文：公开范围、新编号入口与不可定位时联系馆方', async () => {
    const collection = await fresh();
    const before = collection.citationView('page-71');
    assert.equal(before.status, 'locatable');
    assert.deepEqual(before.historical.scope.map(row => row.label).sort(), ['card-12', 'card-31']);
    assert.ok(before.entryPoints.length >= 1);

    const merged = await approvedMerge(collection);
    const after = collection.citationView('page-71');
    assert.equal(after.status, 'locatable');
    const mergedEntry = after.entryPoints.find(entry => entry.labels.some(row => row.label === 'card-12'));
    assert.equal(mergedEntry.catalogId.includes('cat-001'), true);
    assert.deepEqual(mergedEntry.labels.map(row => row.label), ['card-12']);
    assert.deepEqual(after.entryPoints.flatMap(entry => entry.labels.map(row => row.label)).sort(), ['card-12', 'card-31']);

    /* 合并单元再拆开时，card-12 没有核对落到哪一项，引文只剩 card-31 可继续查。 */
    const split = collection.proposeSplit({
        unit: merged.result.mergedUnit,
        groups: [
            { labels: ['card-12'] },
            { labels: ['card-24'], verified: true }
        ]
    }, staff);
    collection.reviewProposal(split.id, { decision: 'approve', checked: ['card-24'] }, preservation);
    collection.activateProposal(split.id, {}, staff);

    const partial = collection.citationView('page-71');
    assert.equal(partial.status, 'partially-locatable');
    assert.deepEqual(partial.entryPoints.map(entry => entry.labels.map(row => row.label)), [['card-31']]);
    assert.equal(partial.notice, 'partial-scope');
    assert.deepEqual(partial.publishedScope.map(row => row.label), ['card-12', 'card-31']);
    assert.equal(JSON.stringify(partial).includes('card-24'), false, '不透露其余物件');
    assert.equal(JSON.stringify(partial).includes('备用'), false);
});

test('非公开捐赠方的引文对读者只给联系馆方，不泄露编号与捐赠方', async () => {
    const collection = await fresh();
    const page = collection.citationView('page-80');
    assert.equal(page.status, 'locatable');
    const serialized = JSON.stringify(page);
    assert.equal(serialized.includes('guest-'), false);
    assert.equal(serialized.includes('card-32'), false);

    const staffView = collection.citationView('page-80', { viewpoint: 'staff' });
    assert.equal(JSON.stringify(staffView).includes('guest-'), false, '查验端也不因旧号获得捐赠方');

    const merged = await approvedMerge(collection);
    const split = collection.proposeSplit({
        unit: merged.result.mergedUnit,
        groups: [{ labels: ['card-12'], verified: true }]
    }, staff);
    collection.reviewProposal(split.id, { decision: 'approve', checked: ['card-12'] }, preservation);
    collection.activateProposal(split.id, {}, staff);

    const blocked = collection.citationView('page-80');
    assert.equal(blocked.status, 'contact-library');
    assert.deepEqual(blocked.entryPoints, []);
    assert.equal(JSON.stringify(blocked).includes('card-12'), false);
    assert.equal(JSON.stringify(blocked).includes('原厂'), false);
});

test('查验端按编号只能看到该范围内允许的保管信息', async t => {
    const { call } = await server(t);
    const reader = await call('/labels?issuer=' + encodeURIComponent('原厂') + '&series=J7&tag=007');
    assert.equal(reader.status, 403);

    const lookup = await call('/labels?issuer=' + encodeURIComponent('原厂') + '&series=J7&tag=007', {
        headers: { 'x-viewpoint': 'librarian' }
    });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.labelId, 'card-12');
    assert.equal(lookup.body.holders.length > 0, true);

    const absent = await call('/labels?issuer=' + encodeURIComponent('捐赠点') + '&series=J7&tag=007', {
        headers: { 'x-viewpoint': 'librarian' }
    });
    assert.equal(absent.status, 422);
});

test('HTTP 服务：馆员登记、交付、部分归还与库房查询', async t => {
    const { call } = await server(t);
    const headers = { 'x-actor-role': 'librarian', 'x-viewpoint': 'librarian' };

    /* 先把历史交付单上仍在外的 card-12 回库，再登记一次新的交付。 */
    const prior = await call('/loans/L-127/return', {
        method: 'POST',
        headers,
        body: { labels: ['card-12'] }
    });
    assert.equal(prior.status, 200);
    assert.equal(prior.body.status, 'returned');

    const request = await call('/loans', {
        method: 'POST',
        headers,
        body: { receipt: 'recv-1', labels: ['card-12', 'card-31'], purpose: 'exhibition' }
    });
    assert.equal(request.status, 201);
    assert.equal(request.body.status, 'approved');
    const reference = request.body.reference;

    const delivered = await call(`/loans/${reference}/deliver`, { method: 'POST', headers, body: {} });
    assert.equal(delivered.status, 200);
    assert.deepEqual(delivered.body.outstanding.sort(), ['card-12', 'card-31']);

    const partial = await call(`/loans/${reference}/return`, {
        method: 'POST',
        headers,
        body: { labels: ['card-31'] }
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.status, 'partially-returned');

    const outstanding = await call(`/loans/${reference}/outstanding`, { headers });
    assert.deepEqual(outstanding.body.outstanding.map(row => row.label.label), ['card-12']);
    assert.equal(outstanding.body.outstanding[0].responsibility.clause, 'terms-a');

    const ledger = await call(`/loans/${reference}`, { headers: { 'x-viewpoint': 'staff' } });
    assert.equal(ledger.body.status, 'partially-returned');
    assert.deepEqual(ledger.body.returns[0].labels, ['card-31']);

    const readerLedger = await call(`/loans/${reference}`);
    assert.equal(readerLedger.status, 403);
});

test('HTTP 服务：只读资料接口与根路径保持不变', async t => {
    const { call } = await server(t);
    const list = await call('/records');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, ['labels', 'receipts', 'clauses', 'loan-slips', 'citations', 'label-evidence']);
    const entry = await call('/');
    assert.deepEqual(entry.body, list.body);
    assert.equal((await call('/records/labels')).body.length, 4);
    assert.equal((await call('/records/absent')).status, 404);
    assert.equal((await call('/records', { method: 'POST' })).status, 405);
    const service = await call('/service');
    assert.equal(service.status, 200);
});

test('HTTP 服务：角色与并发限制', async t => {
    const { call } = await server(t);
    assert.equal((await call('/proposals', { method: 'POST', body: { kind: 'merge', left: 'card-12', right: 'card-24' } })).status, 403);
    assert.equal((await call('/proposals', {
        method: 'POST',
        headers: { 'x-actor-role': 'reader' },
        body: { kind: 'merge', left: 'card-12', right: 'card-24' }
    })).status, 403);
    const pendingReview = await call('/loans', {
        method: 'POST',
        headers: { 'x-actor-role': 'librarian', 'content-type': 'application/json' },
        body: { receipt: 'recv-3', labels: ['card-32'], purpose: 'exhibition' }
    });
    assert.equal(pendingReview.status, 201);
    assert.equal(pendingReview.body.status, 'blocked');
    assert.equal((await call(`/loans/${pendingReview.body.reference}/deliver`, {
        method: 'POST',
        headers: { 'x-actor-role': 'librarian', 'content-type': 'application/json' },
        body: {}
    })).status, 403);
    assert.equal((await call('/proposals', {
        method: 'POST',
        headers: { 'x-actor-role': 'staff' },
        body: { kind: 'merge', left: 'card-12', right: 'card-24' }
    })).status, 201);
    assert.equal((await call('/loans', {
        method: 'POST',
        headers: { 'x-actor-role': 'librarian', 'content-type': 'text/plain' },
        body: 'nope'
    })).status, 415);
    assert.equal((await call('/nowhere')).status, 404);
});

test('HTTP 服务：预条件在提案、核对、交付上都生效', async t => {
    const { call } = await server(t);
    const staffHeaders = { 'x-actor-role': 'cataloger', 'x-viewpoint': 'cataloger' };
    const preservationHeaders = { 'x-actor-role': 'preservation', 'x-viewpoint': 'preservation' };
    const librarianHeaders = { 'x-actor-role': 'librarian', 'x-viewpoint': 'librarian' };

    const first = await call('/proposals', {
        method: 'POST',
        headers: staffHeaders,
        body: { kind: 'merge', left: 'card-12', right: 'card-24' }
    });
    assert.equal(first.status, 201);
    const staleTag = '"rev-0"';

    const staleReview = await call(`/proposals/${first.body.id}/review`, {
        method: 'POST',
        headers: { ...preservationHeaders, 'if-match': staleTag },
        body: { decision: 'approve', checked: ['card-12', 'card-24'] }
    });
    assert.equal(staleReview.status, 412);

    const fresh = await call('/proposals', { headers: staffHeaders });
    assert.equal(fresh.status, 200);
    const tag = (await call('/service')).headers.get('etag');
    const review = await call(`/proposals/${first.body.id}/review`, {
        method: 'POST',
        headers: { ...preservationHeaders, 'if-match': tag },
        body: { decision: 'approve', checked: ['card-12', 'card-24'], holder: 'box-B' }
    });
    assert.equal(review.status, 200);

    const loan = await call('/loans', {
        method: 'POST',
        headers: librarianHeaders,
        body: { receipt: 'recv-3', labels: ['card-32'], purpose: 'repair' }
    });
    assert.equal(loan.status, 201);
    const staleDeliver = await call(`/loans/${loan.body.reference}/deliver`, {
        method: 'POST',
        headers: { ...librarianHeaders, 'if-match': tag },
        body: {}
    });
    assert.equal(staleDeliver.status, 412);
});

test('HTTP 服务：未知字段与非法参数被拒绝', async t => {
    const { call } = await server(t);
    const staffHeaders = { 'x-actor-role': 'cataloger' };
    assert.equal((await call('/proposals', {
        method: 'POST',
        headers: staffHeaders,
        body: { kind: 'merge', left: 'card-12', right: 'card-24', activate: true }
    })).status, 400);
    assert.equal((await call('/proposals', {
        method: 'POST',
        headers: staffHeaders,
        body: { kind: 'rename', left: 'card-12', right: 'card-24' }
    })).status, 400);
    assert.equal((await call('/proposals/absent', { headers: staffHeaders })).status, 404);
    assert.equal((await call('/citations/absent')).status, 404);
    assert.equal((await call('/catalog/99')).status, 404);
});
