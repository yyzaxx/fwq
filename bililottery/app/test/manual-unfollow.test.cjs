const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ManualUnfollow } = require('../src/manual-unfollow.cjs');

const follower = (mid, attribute, mtime = 123) => ({ mid, attribute, mtime, uname: 'User ' + mid });
function fixture(t, responses = [[follower(24, 2), follower(25, 6), follower(26, 2), follower(27, 2), follower(28, 2)]]) {
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-unfollow-test-'));
    t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
    const envFile = path.join(runtime, 'env.js');
    const cookie = value => fs.writeFileSync(envFile, `module.exports={COOKIE:'DedeUserID=123; SESSDATA=${value}; bili_jct=fake;'}`);
    cookie('test');
    const settings = { uid: '123', dryRun: false };
    const requests = [], removed = [], relations = new Map();
    const options = { pageSize: responses[0].length, interval: 0,
        request: async endpoint => {
            requests.push(endpoint);
            if (endpoint === '/x/web-interface/nav') return { isLogin: true, mid: 123 };
            const url = new URL(endpoint, 'https://api.bilibili.com');
            if (url.pathname === '/x/relation/followings') {
                assert.equal(url.searchParams.get('vmid'), '123');
                return { total: responses.flat().length, list: responses[Number(url.searchParams.get('pn')) - 1] };
            }
            if (url.pathname === '/x/relation') {
                const uid = url.searchParams.get('fid');
                const r = relations.get(uid);
                if (r instanceof Error) throw r;
                return r || follower(Number(uid), 2);
            }
            throw new Error('Unexpected test endpoint');
        },
        remove: async uid => { removed.push(uid); }
    };
    const job = new ManualUnfollow(runtime, () => settings, options);
    return { runtime, cookie, settings, requests, removed, relations, options, job };
}

test('preview reads all pages and only confirms non-mutual accounts with current evidence', async t => {
    const f = fixture(t, [[follower(24, 2), follower(25, 6), follower(26, 2)], [follower(27, 2), follower(28, 2), follower(29, 6)]]);
    f.relations.set('26', follower(26, 6));
    f.relations.set('27', follower(27, 0, 0));
    f.relations.set('28', follower(28, 2, 456));
    const scanned = await f.job.preview();
    assert.equal(scanned.checked, 6);
    assert.deepEqual(scanned.items.map(x => x.uid), ['24', '26', '27', '28']);
    assert.equal(scanned.mutual, 2);
    assert.deepEqual(f.removed, []);
    const result = await f.job.execute(scanned.previewId);
    assert.equal(result.state, 'completed');
    assert.equal(result.removed, 1);
    assert.equal(result.skipped, 3);
    assert.deepEqual(f.removed, ['24']);
    await assert.rejects(f.job.execute(scanned.previewId), /预览/);
});

test('an incomplete or duplicated follow list cannot be confirmed', async t => {
    for (const pages of [[[follower(24, 2)], [follower(24, 2)]], [[follower(24, undefined)]]]) {
        const f = fixture(t, pages);
        await assert.rejects(f.job.preview(), /关注列表/);
        assert.equal(f.job.getState().previewId, null);
        assert.deepEqual(f.removed, []);
    }
});

test('dry-run, changed credentials and upstream failures do not trigger unintended removals', async t => {
    const f = fixture(t);
    f.settings.dryRun = true;
    let preview = await f.job.preview();
    assert.equal((await f.job.execute(preview.previewId)).simulated, 4);
    f.settings.dryRun = false;
    preview = await f.job.preview();
    f.cookie('different');
    await assert.rejects(f.job.execute(preview.previewId), /凭证/);
    preview = await f.job.preview();
    f.relations.set('26', Error('B站限制请求'));
    await assert.rejects(f.job.execute(preview.previewId), /B站限制请求/);
    assert.deepEqual(f.removed, ['24']);
    assert.equal(f.job.getState().removed, 1);
});

test('only the management listener accepts unfollow routes', async t => {
    const { createWebServer } = require('../web/server.cjs');
    const f = fixture(t);
    fs.writeFileSync(path.join(f.runtime, 'settings.json'), JSON.stringify(f.settings));
    fs.mkdirSync(path.join(f.runtime, 'runtime'));
    fs.copyFileSync(path.join(f.runtime, 'env.js'), path.join(f.runtime, 'runtime', 'env.js'));
    const web = createWebServer({ dataDir: f.runtime, seedRoot: null, unfollowOptions: f.options });
    t.after(() => web.close());
    const publicBase = await web.listen(0), protectedBase = await web.listenManagement(0);
    const loadBootstrap = async base => (await fetch(base + '/api/bootstrap')).json();
    const [publicState, protectedState] = await Promise.all([loadBootstrap(publicBase), loadBootstrap(protectedBase)]);
    assert.equal(publicState.canManageFollows, false);
    assert.equal(protectedState.canManageFollows, true);
    const preview = (base, token) => fetch(base + '/api/unfollow/preview', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Web-Token': token }, body: '{}' });
    assert.equal((await preview(publicBase, publicState.webToken)).status, 403);
    assert.equal((await fetch(publicBase + '/api/unfollow/status')).status, 403);
    assert.equal((await preview(protectedBase, 'bad token')).status, 403);
    assert.equal((await preview(protectedBase, protectedState.webToken)).status, 202);
    const status = async () => (await fetch(protectedBase + '/api/unfollow/status')).json();
    let view = await status();
    assert.equal(view.state, 'preview');
    assert.equal(view.count, 4);
    const execute = (base, token) => fetch(base + '/api/unfollow/execute', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Web-Token': token },
        body: JSON.stringify({ previewId: view.previewId }) });
    assert.equal((await execute(publicBase, publicState.webToken)).status, 403);
    assert.deepEqual(f.removed, []);
    assert.equal((await execute(protectedBase, protectedState.webToken)).status, 202);
    view = await status();
    assert.equal(view.state, 'completed');
    assert.deepEqual(f.removed, ['24', '26', '27', '28']);
});

test('stopping during verification prevents the current and remaining unfollows', async t => {
    const f = fixture(t);
    const abort = new AbortController();
    const request = f.job.request;
    f.job.request = async (...args) => {
        const relation = await request(...args);
        if (args[0] === '/x/relation?fid=26') abort.abort(new Error('已停止'));
        return relation;
    };
    const view = await f.job.preview();
    await assert.rejects(f.job.execute(view.previewId, { signal: abort.signal }), /已停止/);
    assert.equal(f.job.getState().state, 'cancelled');
    assert.deepEqual(f.removed, ['24']);
});
