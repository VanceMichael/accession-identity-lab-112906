import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export async function loadRecords() {
    const index = JSON.parse(await readFile(new URL('../data/index.json', import.meta.url), 'utf8'));
    const streams = new Map();
    for (const [name, spec] of Object.entries(index)) {
        const raw = await readFile(new URL(`../data/${name}.json`, import.meta.url), 'utf8');
        streams.set(name, { spec, raw, records: JSON.parse(raw) });
    }
    return streams;
}

export async function openRecords() {
    const streams = await loadRecords();
    return createServer((request, response) => {
        const url = new URL(request.url, 'http://localhost');
        if (request.method !== 'GET') {
            response.writeHead(405, { Allow: 'GET' }).end();
            return;
        }
        if (url.pathname === '/' || url.pathname === '/records') {
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
                .end(JSON.stringify([...streams.keys()]));
            return;
        }
        const name = url.pathname.match(/^\/records\/([a-z][a-z0-9-]+)$/)?.[1];
        const source = streams.get(name);
        if (!source) {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(source.raw);
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 8090);
    const server = await openRecords();
    server.listen(port, '127.0.0.1', () => {
        console.log(`资料接口 http://127.0.0.1:${server.address().port}/records`);
    });
}
