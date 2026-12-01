const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { installFollowTracking, cleanupExpiredFollows } = require('../src/follow-cleanup.cjs');

const owner = '1', target = '2', summary = '3';
const day = 86400000;
const now = Date.parse('2026-11-28T07:00:00Z');
const entry = (number, draw) => ({ dyid: '12345678901234567' + number, drawAt: new Date(draw).toISOString() });

function fixture(t, { prior = false, simulation = false, status = 0 } = {}) {
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-follows-test-'));
    t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
    const file = path.join(runtime, 'follow-ledger.json');
    const view = { mid: Number(target), attribute: prior ? 2 : 0, mtime: prior ? 1 : 0, special: 0, tag: null };
    let attempts = 0;
    const bili = { async autoAttention() {
        attempts++;
        if (status === 0) Object.assign(view, { attribute: 2, mtime: now / 1000, tag: [7] });
        return status;
    } };
    const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)).records : [];
    const removed = [];
    const request = async endpoint => {
        assert.equal(endpoint, '/x/relation?fid=' + target);
        return { ...view };
    };
    const tracking = installFollowTracking(bili, runtime, {
        uid: owner, summaryUid: summary, cookie: 'mock', following: new Set(prior ? [target] : []),
        tagId: 7, simulation, now: () => now, request
    });
    const track = (task = entry(0, now + day), follow = true) =>
        tracking(task, [target], () => follow && bili.autoAttention(target));
    const clean = (time, { keep = '', dryRun = false, draws = [], uid = owner, remove, verify, enabled = true } = {}) =>
        cleanupExpiredFollows(runtime, { uid, summaryUid: summary, cleanupExpired: enabled, dryRun, cleanupKeepIds: keep },
            draws, { now: time, interval: 0, request, verify: verify || (async () => ({ uid, cookie: 'mock' })),
                remove: remove || (async id => { removed.push(id); view.attribute = 0; }) });
    return { read, track, clean, removed, view, attempts: () => attempts };
}

test('only successful new follows have a cleanup record', async t => {
    const fresh = fixture(t);
    assert.equal(await fresh.track(), 0);
    assert.equal(fresh.read().length, 1);
    assert.equal(fresh.read()[0].uid, target);
    assert.equal(fresh.read()[0].followedAt, now / 1000);

    const prior = fixture(t, { prior: true });
    assert.equal(await prior.track(), 6);
    assert.equal(prior.attempts(), 0);
    assert.deepEqual(prior.read(), []);

    const failed = fixture(t, { status: 6 });
    assert.equal(await failed.track(), 6);
    assert.deepEqual(failed.read(), []);
    const dry = fixture(t, { simulation: true });
    await dry.track(undefined, false);
    assert.deepEqual(dry.read(), []);
});

test('unfollow waits for every associated draw, honours held IDs, and runs once', async t => {
    const f = fixture(t);
    const first = entry(0, now + day), last = entry(1, now + 2 * day);
    await f.track(first);
    await f.track(last, false);
    await f.clean(now + 3 * day);
    await f.clean(now + 3 * day + 1, { keep: last.dyid });
    await f.clean(now + 3 * day + 1, { dryRun: true });
    await f.clean(now + 3 * day + 1, { enabled: false });
    await f.clean(now + 3 * day + 1, { uid: '19' });
    assert.deepEqual(f.removed, []);
    await f.clean(now + 3 * day + 1);
    await f.clean(now + 3 * day + 2);
    assert.deepEqual(f.removed, [target]);
});

test('later draw updates persist and account verification failure leaves the record retryable', async t => {
    const f = fixture(t);
    await f.track();
    await f.clean(now + 2 * day + 1, { draws: [entry(0, now + 4 * day)] });
    await assert.rejects(f.clean(now + 5 * day + 1, { verify: async () => { throw new Error('wrong account'); } }), /wrong account/);
    await assert.rejects(f.clean(now + 5 * day + 1, { remove: async () => { throw new Error('network'); } }), /network/);
    assert.deepEqual(f.removed, []);
    await f.clean(now + 5 * day + 2);
    assert.deepEqual(f.removed, [target]);
});

test('a manually re-followed, specially followed or regrouped account is preserved', async t => {
    for (const change of [{ mtime: now / 1000 + 90 }, { special: 1 }, { tag: [7, 8] }]) {
        const f = fixture(t);
        await f.track();
        Object.assign(f.view, change);
        await f.clean(now + 2 * day + 1);
        assert.deepEqual(f.removed, []);
    }
});

test('web start sends a scoped form request for a recorded expired follow even when no new draws remain', async t => {
    const { createWebServer } = require('../web/server.cjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-follow-web-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const runtime = path.join(dir, 'runtime');
    const original = entry(0, Date.now() - 2 * day).dyid;
    const source = entry(1, now).dyid;
    fs.mkdirSync(runtime);
    fs.writeFileSync(path.join(runtime, 'env.js'), "module.exports={COOKIE:'DedeUserID=1; SESSDATA=fake; bili_jct=csrf;'}");
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
        uid: owner, summaryUid: summary, summarySource: true, cleanupExpired: true, dryRun: false
    }));
    fs.writeFileSync(path.join(runtime, 'follow-ledger.json'), JSON.stringify({ version: 1, records: [{
        ownerUid: owner, uid: target, followedAt: 1, tagId: '', draws: [{
            dyid: original, drawAt: new Date(Date.now() - 2 * day).toISOString(), summaryUid: summary
        }]
    }] }));

    const api = createWebServer({ dataDir: dir, seedRoot: null });
    const base = await api.listen(0);
    const fetch = global.fetch;
    t.after(async () => { global.fetch = fetch; await api.close(); });
    const bootstrap = await (await fetch(base + '/api/bootstrap')).json();
    const forms = [];
    global.fetch = async (url, options) => {
        const endpoint = new URL(url);
        assert.equal(endpoint.hostname, 'api.bilibili.com');
        switch (endpoint.pathname) {
            case '/x/polymer/web-dynamic/v1/feed/space':
                return Response.json({ code: 0, data: { items: [{
                    id_str: source, modules: {
                        module_dynamic: { major: { opus: { title: '互动抽奖' } } },
                        module_author: { pub_ts: Math.floor(Date.now() / 1000) }
                    }
                }] } });
            case '/x/polymer/web-dynamic/v1/opus/detail':
                return Response.json({ code: 0, data: { item: { id_str: source,
                    basic: { uid: summary, title: '互动抽奖' },
                    modules: [{ module_content: { paragraphs: [{ text: { nodes: [{ word: { words: '互动抽奖' } }] } }] } }]
                } } });
            case '/x/web-interface/nav':
                return Response.json({ code: 0, data: { isLogin: true, mid: Number(owner) } });
            case '/x/relation':
                assert.equal(endpoint.searchParams.get('fid'), target);
                return Response.json({ code: 0, data: { mid: Number(target), attribute: 2, mtime: 1, tag: null, special: 0 } });
            case '/x/relation/modify':
                assert.equal(options.method, 'POST');
                assert.equal(options.redirect, 'error');
                forms.push(Object.fromEntries(options.body));
                return Response.json({ code: 0 });
            default: throw Error('Unexpected test endpoint ' + endpoint.pathname);
        }
    };
    const result = await fetch(base + '/api/run', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-Web-Token': bootstrap.webToken
    }, body: JSON.stringify({ action: 'start' }) });
    assert.match((await result.json()).error, /没有可处理的未到期条目/);
    assert.deepEqual(forms, [{ fid: target, act: '2', re_src: '0', csrf: 'csrf' }]);
    assert.ok(JSON.parse(fs.readFileSync(path.join(runtime, 'follow-ledger.json'))).records[0].closedAt);
});
