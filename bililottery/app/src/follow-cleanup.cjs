const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { splitList, writeJsonAtomic } = require('./config.cjs');
const { readLedger } = require('./cleanup.cjs');
const { validDynamicId, validUid, requestBili, verifyAccount, unfollowUser } = require('./bili-api.cjs');

const DAY = 86400000;
const ledgerPath = runtime => path.join(runtime, 'follow-ledger.json');
const isFollowing = relation => [2, 6].includes(relation.attribute);
const validFollowTime = time => Number.isSafeInteger(time) && time > 0;

function loadFollows(runtime) {
    try {
        const ledger = JSON.parse(fs.readFileSync(ledgerPath(runtime), 'utf8'));
        if (ledger.version === 1 && Array.isArray(ledger.records)) return ledger;
    } catch (error) {
        if (error.code === 'ENOENT') return { version: 1, records: [] };
    }
    throw new Error('抽奖关注记录损坏，无法自动取关');
}

function includeDraw(record, task, summaryUid) {
    if (!validDynamicId(task.dyid) || !Number.isFinite(Date.parse(task.drawAt))) return false;
    const existing = record.draws.find(draw => draw.dyid === task.dyid);
    if (!existing) {
        record.draws.push({ dyid: task.dyid, drawAt: task.drawAt, summaryUid });
        return true;
    }
    if (Date.parse(task.drawAt) > Date.parse(existing.drawAt)) {
        existing.drawAt = task.drawAt;
        return true;
    }
    return false;
}

async function getRelation(request, uid, cookie, signal) {
    const result = await request('/x/relation?fid=' + uid, cookie, signal);
    if (String(result?.mid) !== uid || !Number.isInteger(result.attribute)) {
        throw new Error('B站关注状态响应不完整，无法确认关注来源');
    }
    return result;
}

function installFollowTracking(bili, runtime, {
    uid, summaryUid, cookie, following, tagId, simulation,
    now = Date.now, request = requestBili, onOutput = () => {}
}) {
    if (simulation) return (_task, _uids, execute) => execute();

    const ownerUid = String(uid);
    const ledger = loadFollows(runtime);
    const active = new Map(ledger.records.filter(record => record.ownerUid === ownerUid && !record.closedAt)
        .map(record => [record.uid, record]));
    const save = () => writeJsonAtomic(ledgerPath(runtime), ledger);
    const autoAttention = bili.autoAttention;
    const reportUnknown = target => onOutput(`[自动取关] 无法确认 ${target} 是工具新增的关注，本次关注保留\n`);
    let current;

    bili.autoAttention = async function (value) {
        const target = String(value);
        if (!current || !current.uids.has(target)) return autoAttention.apply(this, arguments);
        if (following.has(target)) return 6;

        let before;
        try { before = await getRelation(request, target, cookie); }
        catch { reportUnknown(target); }
        if (before && isFollowing(before)) {
            following.add(target);
            return 6;
        }

        const startedAt = now();
        const status = await autoAttention.apply(this, arguments);
        if (status === 0 || status === 6) following.add(target);
        if (status !== 0 || before?.attribute !== 0) return status;

        try {
            const after = await getRelation(request, target, cookie);
            const time = after.mtime;
            if (!isFollowing(after) || !validFollowTime(time)
                || time < Math.floor(startedAt / 1000) - 5 || time > Math.ceil(now() / 1000) + 5) {
                reportUnknown(target);
                return status;
            }
            const previous = active.get(target);
            const record = { ownerUid, uid: target, followedAt: time, tagId: String(tagId || ''),
                draws: [...(previous?.draws || [])] };
            if (!includeDraw(record, current.task, String(summaryUid)) && !record.draws.length) return status;
            const records = previous ? ledger.records.map(entry => entry === previous ? record : entry)
                : [...ledger.records, record];
            writeJsonAtomic(ledgerPath(runtime), { ...ledger, records });
            ledger.records = records;
            active.set(target, record);
            onOutput(`[自动取关] 已记录工具新增关注 ${target}\n`);
        } catch {
            reportUnknown(target);
        }
        return status;
    };

    return async function track(task, taskUids, execute) {
        const uids = new Set(taskUids.map(String).filter(validUid));
        let changed = false;
        for (const target of uids) {
            const record = active.get(target);
            if (record && includeDraw(record, task, String(summaryUid))) changed = true;
        }
        if (changed) save();
        current = { task, uids };
        try { return await execute(); }
        finally { current = null; }
    };
}

async function cleanupExpiredFollows(runtime, settings, latestDraws, options = {}) {
    const { signal, now = Date.now(), request = requestBili, verify = verifyAccount,
        remove = unfollowUser, onOutput = () => {} } = options;
    signal?.throwIfAborted();
    if (!settings.cleanupExpired || settings.dryRun || options.previewOnly) return 0;

    const ledger = loadFollows(runtime);
    const ownerUid = String(settings.uid);
    const held = new Set(splitList(settings.cleanupKeepIds));
    if (held.size) {
        for (const repost of readLedger(runtime).records) {
            if (repost.ownerUid === ownerUid && held.has(repost.repostId)) held.add(repost.originalId);
        }
    }
    const recent = new Map(latestDraws.map(draw => [draw.dyid, draw]));
    const pending = [];
    let changed = false;
    for (const record of ledger.records) {
        if (record.ownerUid !== ownerUid || record.closedAt || !validUid(record.uid)
            || !validFollowTime(record.followedAt) || !Array.isArray(record.draws) || !record.draws.length) continue;
        let eligible = true;
        for (const draw of record.draws) {
            const latest = recent.get(draw.dyid);
            if (latest && draw.summaryUid === String(settings.summaryUid)) {
                if (includeDraw(record, latest, draw.summaryUid)) changed = true;
                if (!Number.isFinite(Date.parse(latest.drawAt))) eligible = false;
            }
            if (!validDynamicId(draw.dyid) || held.has(draw.dyid) || !(now - Date.parse(draw.drawAt) > DAY)) eligible = false;
        }
        if (eligible) pending.push(record);
    }
    if (changed) writeJsonAtomic(ledgerPath(runtime), ledger);
    if (!pending.length) return 0;

    const { uid, cookie } = await verify(runtime, settings, { request, signal });
    if (uid !== ownerUid) throw new Error('取关账号核对失败');
    let removed = 0;
    for (const [index, record] of pending.entries()) {
        if (index) await pause(options.interval ?? Math.max(2000, Number(settings.searchWaitMs) || 2000), undefined, { signal });
        signal?.throwIfAborted();
        const relation = await getRelation(request, record.uid, cookie, signal);
        const sameFollow = isFollowing(relation) && relation.mtime === record.followedAt;
        const unchangedGroup = relation.tag === null || (Array.isArray(relation.tag)
            && relation.tag.every(tag => String(tag) === record.tagId || tag === 0));
        if (sameFollow && relation.special === 0 && unchangedGroup) {
            await remove(record.uid, cookie, signal);
            removed++;
            onOutput(`[自动取关] 已取消关注 ${record.uid}\n`);
        } else if (sameFollow && (![0, 1].includes(relation.special)
            || (relation.tag !== null && !Array.isArray(relation.tag)))) {
            throw new Error('B站关注分组响应不完整，已暂停取关');
        } else if (isFollowing(relation) && !validFollowTime(relation.mtime)) {
            throw new Error('B站关注时间响应不完整，已暂停取关');
        } else {
            onOutput(`[自动取关] ${record.uid} 的关注状态已变化，保留当前状态\n`);
        }
        record.closedAt = new Date(now).toISOString();
        writeJsonAtomic(ledgerPath(runtime), ledger);
    }
    return removed;
}

module.exports = { installFollowTracking, cleanupExpiredFollows };
