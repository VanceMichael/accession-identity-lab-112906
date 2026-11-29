import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { loadRecords, openRecords } from '../tools/records.mjs';

test('每类来源保有完整字段和唯一记录标识', async () => {
    const streams = await loadRecords();
    for (const [name, { spec, records }] of streams) {
        assert.ok(records.length > 0, name);
        assert.equal(new Set(records.map(row => row.id)).size, records.length, name);
        for (const row of records) {
            assert.equal(typeof row.id, 'string', name);
            assert.deepEqual(Object.keys(row), Object.keys(spec.fields), row.id);
            for (const [field, target] of Object.entries(spec.fields)) {
                if (target) {
                    const keys = new Set(streams.get(target).records.map(item => item.id));
                    for (const key of Array.isArray(row[field]) ? row[field] : [row[field]]) {
                        assert.ok(keys.has(key), `${row.id} 的 ${field} 引用了不存在的 ${key}`);
                    }
                }
            }
        }
    }
});

test('输入资料通过真实 HTTP 入口按原记录传输', async t => {
    const streams = await loadRecords();
    const server = await openRecords();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const list = await fetch(base + '/records');
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), [...streams.keys()]);
    const entry = await fetch(base + '/');
    assert.equal(entry.status, 200);
    assert.deepEqual(await entry.json(), [...streams.keys()]);
    for (const [name, source] of streams) {
        const reply = await fetch(base + '/records/' + name);
        assert.equal(reply.status, 200);
        assert.equal(await reply.text(), source.raw);
    }
    const missing = await fetch(base + '/records/absent');
    assert.equal(missing.status, 404);
    const write = await fetch(base + '/records', { method: 'POST' });
    assert.equal(write.status, 405);
});
