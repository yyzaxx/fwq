const crypto = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { extractCookie } = require('./config.cjs');
const { requestBili, verifyAccount, validUid, unfollowUser } = require('./bili-api.cjs');

const PREVIEW_LIFETIME = 15 * 60 * 1000;
const uidOf = value => Number.isSafeInteger(value) || typeof value === 'string' ? String(value) : '';
const validTime = value => Number.isSafeInteger(value) && value > 0;
const emptyReport = () => ({ state: 'idle', checked: 0, mutual: 0, count: 0, removed: 0,
    simulated: 0, skipped: 0, dryRun: true, error: null });

class ManualUnfollow {
    constructor(runtime, getSettings, options = {}) {
        this.runtime = runtime;
        this.getSettings = getSettings;
        this.request = options.request || requestBili;
        this.remove = options.remove || unfollowUser;
        this.interval = options.interval;
        this.pageSize = options.pageSize ?? 50;
        this.report = emptyReport();
        this.grant = null;
    }

    getState() {
        const grant = this.grant && Date.now() < this.grant.expiresAt ? this.grant : null;
        const expired = this.report.state === 'preview' && !grant;
        return { ...this.report, state: expired ? 'expired' : this.report.state,
            previewId: grant?.id ?? null,
            items: grant?.items.map(({ uid, name }) => ({ uid, name })) ?? [] };
    }

    currentSettings(account, dryRun) {
        const settings = this.getSettings();
        const signature = crypto.createHash('sha256').update(extractCookie(this.runtime)).digest('hex');
        if (String(settings.uid) !== account.uid || signature !== account.signature
            || (settings.dryRun !== false) !== dryRun) {
            throw new Error('账号、登录凭证或模拟模式已变化，请重新读取名单');
        }
        return settings;
    }

    checkIdle() {
        if (['scanning', 'running'].includes(this.report.state)) throw new Error('已有取关操作进行中');
    }

    fail(error, signal) {
        this.grant = null;
        this.report.state = signal?.aborted ? 'cancelled' : 'failed';
        this.report.error = signal?.aborted ? null : error.message;
    }

    async preview({ signal } = {}) {
        this.checkIdle();
        this.grant = null;
        const settings = this.getSettings();
        const dryRun = settings.dryRun !== false;
        this.report = { ...emptyReport(), state: 'scanning', dryRun };
        try {
            const account = await verifyAccount(this.runtime, settings, { request: this.request, signal });
            this.report.uid = account.uid;
            const seen = new Set(), items = [];
            let total;
            for (let page = 1; ; page++) {
                if (page > 1000) throw new Error('关注列表超过扫描上限，请重新核对');
                signal?.throwIfAborted();
                this.currentSettings(account, dryRun);
                const data = await this.request(`/x/relation/followings?vmid=${account.uid}&pn=${page}&ps=${this.pageSize}`, account.cookie, signal);
                if (total === undefined) total = data?.total;
                if (!Number.isSafeInteger(total) || total < 0 || data?.total !== total
                    || !Array.isArray(data.list) || data.list.length !== Math.min(this.pageSize, total - seen.size)) {
                    throw new Error('关注列表分页不完整或已变化，请重新读取');
                }
                for (const entry of data.list) {
                    const uid = uidOf(entry?.mid);
                    if (!validUid(uid) || uid === account.uid || seen.has(uid) || ![2, 6].includes(entry.attribute)
                        || (entry.attribute === 2 && !validTime(entry.mtime))) {
                        throw new Error('关注列表存在重复或未能核对的账号，请重新读取');
                    }
                    seen.add(uid);
                    if (entry.attribute === 6) this.report.mutual++;
                    else items.push({ uid, followedAt: entry.mtime, name: String(entry.uname ?? '').slice(0, 100) });
                }
                this.report.checked = seen.size;
                if (seen.size === total) break;
                const interval = this.interval ?? Math.max(2000, Number(settings.searchWaitMs) || 2000);
                if (interval > 0) await pause(interval, undefined, { signal });
            }
            signal?.throwIfAborted();
            this.currentSettings(account, dryRun);
            this.grant = { id: crypto.randomBytes(24).toString('hex'), uid: account.uid, signature: account.signature,
                items, dryRun, expiresAt: Date.now() + PREVIEW_LIFETIME };
            Object.assign(this.report, { state: 'preview', count: items.length });
        } catch (error) {
            this.fail(error, signal);
            throw error;
        }
        return this.getState();
    }

    async execute(previewId, { signal } = {}) {
        this.checkIdle();
        const grant = this.grant;
        if (!grant || !grant.items.length || previewId !== grant.id || Date.now() >= grant.expiresAt) {
            throw new Error('取关预览已失效，请重新读取名单');
        }
        this.grant = null;
        this.report.state = 'running';
        try {
            const settings = this.currentSettings(grant, grant.dryRun);
            const account = await verifyAccount(this.runtime, settings, { request: this.request, signal });
            if (account.signature !== grant.signature || account.uid !== grant.uid) throw new Error('登录凭证已变化，请重新读取名单');
            const interval = this.interval ?? Math.max(2000, Number(settings.searchWaitMs) || 2000);
            for (const [index, item] of grant.items.entries()) {
                if (index && interval > 0) await pause(interval, undefined, { signal });
                signal?.throwIfAborted();
                this.currentSettings(grant, grant.dryRun);
                const relation = await this.request('/x/relation?fid=' + item.uid, account.cookie, signal);
                signal?.throwIfAborted();
                this.currentSettings(grant, grant.dryRun);
                if (uidOf(relation?.mid) !== item.uid || ![0, 2, 6, 128].includes(relation.attribute)
                    || (relation.attribute === 2 && !validTime(relation.mtime))) throw new Error('B站关注状态无法核对，已停止');
                if (relation.attribute !== 2 || relation.mtime !== item.followedAt) {
                    this.report.skipped++;
                } else if (grant.dryRun) {
                    this.report.simulated++;
                } else {
                    await this.remove(item.uid, account.cookie, signal);
                    this.report.removed++;
                }
            }
            this.report.state = grant.dryRun ? 'simulated' : 'completed';
        } catch (error) {
            this.fail(error, signal);
            throw error;
        }
        return this.getState();
    }

}

module.exports = { ManualUnfollow };
