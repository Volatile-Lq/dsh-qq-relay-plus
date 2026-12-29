/**
 * QQ 端密钥输入桥（仅「跨对话 AI 审查」的中转会话）。
 *
 * 背景：Host 的 `request_secret` 由 dsh-composer-plus 提供，卡片只在其网页端
 * 渲染，QQ 插件没有可转发的用户交互事件。这里在 `tools/execute` 拦截
 * `request_secret`，用 QQ 风险确认卡片 + `/secret <值>` 文本指令实现等价流程：
 *
 * 1. 每次请求都先发风险提示卡片，用户点击「继续输入」后才进入输入状态；
 * 2. 密钥只经私聊文本送进来，由中间件截获，不进入 handleInbound / 模型 / 会话日志；
 * 3. 值写入 `~/.dsh-qqbot/secrets/<随机名>`（仅当前用户可读），模型只拿到路径；
 * 4. 后续工具结果里出现的密钥原文替换为 `[secret]`，文件工具不能直接打开它；
 * 5. 回合结束、取消、超时或插件卸载时删除临时文件。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, constants, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { PLUGIN_HOME } from '../shared/dirs.js';
import { decodeButtonData, encodeButtonData } from './button-utils.js';

export const SECRET_TOOL = 'request_secret';
export const SECRET_MAX = 8192;
const SECRET_LABEL_MAX = 80;
const SECRET_PURPOSE_MAX = 300;
const SECRET_FILE_RE = /^[0-9a-f]{32}$/;
const SECRET_MARK = '[secret]';
const CONFIRM_TTL_MS = 5 * 60 * 1000;
const INPUT_TTL_MS = 5 * 60 * 1000;

const DECLINED_TEXT = 'The user did not give this secret. Go on without it, or ask the user what to do.';
const STOPPED_TEXT = 'The request was stopped before the user answered.';

const PROTECT_READS = { read: 'file_path', read_image: 'file_path', grep: 'path' };
const PROTECT_WRITES = { write: 'file_path', edit: 'file_path' };
const PATCH_HEADS = ['*** Add File: ', '*** Delete File: ', '*** Update File: '];

function parseSecretAsk(args) {
    const label = typeof args?.label === 'string' ? args.label.trim() : '';
    const purpose = typeof args?.purpose === 'string' ? args.purpose.trim() : '';
    if (label === '' || label.length > SECRET_LABEL_MAX || /[\0\r\n]/.test(label))
        return { error: `label must be 1 to ${SECRET_LABEL_MAX} characters on one line` };
    if (purpose.length > SECRET_PURPOSE_MAX || purpose.includes('\0'))
        return { error: `purpose must be at most ${SECRET_PURPOSE_MAX} characters` };
    return { label, purpose };
}

function argsOf(raw) {
    if (typeof raw !== 'string')
        return raw;
    try {
        return JSON.parse(raw);
    }
    catch {
        return undefined;
    }
}

function maskSecrets(blocks, values) {
    if (!Array.isArray(blocks) || values.length === 0)
        return undefined;
    const sorted = [...values].sort((a, b) => b.length - a.length);
    let changed = false;
    const out = blocks.map((b) => {
        if (b?.type !== 'text' || typeof b.text !== 'string')
            return b;
        let text = b.text;
        for (const v of sorted)
            if (text.includes(v))
                text = text.split(v).join(SECRET_MARK);
        if (text === b.text)
            return b;
        changed = true;
        return { ...b, text };
    });
    return changed ? out : undefined;
}

function relativeInside(root, path) {
    if (path === root)
        return '';
    const prefix = root.endsWith(sep) ? root : root + sep;
    return path.startsWith(prefix) ? path.slice(prefix.length).split(sep).join('/') : undefined;
}

const WHITE = /\p{White_Space}/u;
function patchTrim(text, start = true) {
    let a = 0;
    let b = text.length;
    while (start && a < b && WHITE.test(text[a]))
        a += 1;
    while (b > a && WHITE.test(text[b - 1]))
        b -= 1;
    return text.slice(a, b);
}

function patchPaths(input) {
    if (typeof input !== 'string')
        return undefined;
    const paths = [];
    let update = false;
    for (const raw of input.split(/\r?\n/)) {
        const line = patchTrim(raw);
        const head = PATCH_HEADS.find((h) => line.startsWith(h));
        const move = patchTrim(raw, false);
        if (head !== undefined) {
            paths.push(line.slice(head.length));
            update = head === '*** Update File: ';
        }
        else if (update && move.startsWith('*** Move to: ')) {
            paths.push(move.slice('*** Move to: '.length));
        }
    }
    return paths.filter((p) => p !== '');
}

async function toolTarget(cwd, raw) {
    const path = process.platform === 'win32' ? resolve(cwd, raw) : isAbsolute(raw) ? raw : `${cwd}${sep}${raw}`;
    try {
        return await realpath(path);
    }
    catch (error) {
        if (error?.code !== 'ENOENT')
            return undefined;
    }
    const missing = [basename(path)];
    for (let p = dirname(path);; p = dirname(p)) {
        try {
            const real = await realpath(p);
            return missing.includes('..') ? undefined : join(real, ...missing);
        }
        catch (error) {
            if (error?.code !== 'ENOENT' || dirname(p) === p)
                return undefined;
            missing.unshift(basename(p));
        }
    }
}

function toolFiles(name, args) {
    if (name === 'apply_patch')
        return (patchPaths(args?.input) ?? []).map((file_path) => ['write', { file_path }]);
    return [[name, args]];
}

function sessionIdOf(exec) {
    const raw = exec?.agent?.session?.id ?? exec?.agent?.id;
    return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

function expireAtText(ttlMs) {
    const d = new Date(Date.now() + ttlMs);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function riskCardText({ nonce, label, purpose, expiresAt }) {
    const lines = [
        '**密钥请求 · 需你确认**',
        '',
        `模型请求获取密钥：**${label.replace(/\s+/g, ' ')}**`,
    ];
    if (purpose)
        lines.push(`用途：${purpose.replace(/\s+/g, ' ')}`);
    lines.push('',
        '**风险提示**',
        '- 密钥将在 QQ 私聊中发送，会经过 QQ 服务器和聊天记录，安全性低于 Harness 网页的密钥输入卡片。',
        '- 只有点击「继续输入」后，才会提示你用 `/secret <你的值>` 发送。',
        '- 插件只把值写入本机仅当前用户可读的临时文件，并把文件路径交给模型；不会写入 DSH 会话日志或模型输入。',
        '- 输入完成后建议删除 QQ 中含密钥的那条消息；文件在回合结束时删除。',
        '- 每次请求都需要重新确认，不会记住上一次的允许。',
        '',
        `编号 #${nonce} · ${expiresAt} 前有效，超时自动取消`);
    return lines.join('\n');
}

function riskKeyboard(nonce) {
    const button = (id, label, visited, style, decision) => ({
        id,
        render_data: { label, visited_label: visited, style },
        action: {
            type: 1,
            permission: { type: 2 },
            click_limit: 1,
            data: encodeButtonData({ t: 'secret', n: nonce, d: decision }),
        },
        // 不设置 group_id：QQ API 会校验该字段格式（含大写/长度不合规时返回
        // “rows.buttons.group_id 无效”）。这两个按钮不需要分组互斥，
        // 状态机本身会忽略重复点击与旧卡片按钮。
    });
    return {
        content: {
            rows: [
                {
                    buttons: [
                        button(`secret-${nonce}-confirm`, '继续输入', '已确认', 1, 'confirm'),
                        button(`secret-${nonce}-decline`, '取消', '已取消', 0, 'decline'),
                    ],
                },
            ],
        },
    };
}

function inputPromptText(ttlMinutes) {
    return [
        '**请输入密钥**',
        '',
        '请直接发送：`/secret <你的值>`',
        '（例如 `/secret ghp_xxxx`；不要把值发成普通消息）',
        '',
        `发送 \`/secret-cancel\` 取消；约 ${ttlMinutes} 分钟内有效。`,
        '输入完成后建议删除 QQ 中含密钥的那条消息。',
    ].join('\n');
}

export class SecretBridge {
    pending = new Map();
    values = new Map();
    offListen = [];
    uninstalled = false;
    constructor(manager, sender, config, logger, targets, options = {}) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.targets = targets;
        this.confirmTtlMs = options.confirmTtlMs ?? CONFIRM_TTL_MS;
        this.inputTtlMs = options.inputTtlMs ?? INPUT_TTL_MS;
        this.folder = options.folder ?? join(PLUGIN_HOME, 'secrets');
        this.ctx = undefined;
    }

    install(ctx) {
        this.ctx = ctx;
        this.uninstalled = false;
        if (typeof ctx?.on === 'function') {
            this.offListen.push(ctx.on('tools/execute', (exec, next) => this.executeSecret(exec, next)));
            this.offListen.push(ctx.on('tools/pre-execute', (exec, next) => this.preExecute(exec, next)));
            this.offListen.push(ctx.on('agent/status', (payload) => this.onAgentStatus(payload)));
            // 与 dsh-composer-plus 保持同一注册方式：tools 服务内的 post-execute 包装
            if (typeof ctx.inject === 'function') {
                try {
                    const fiber = ctx.inject(['tools'], (sub) => {
                        if (this.uninstalled)
                            return;
                        const off = sub.on('tools/post-execute', (exec, result, next) => this.postExecute(exec, result, next));
                        if (typeof off === 'function')
                            this.offListen.push(off);
                    });
                    if (typeof fiber === 'function')
                        this.offListen.push(fiber);
                    else if (fiber && typeof fiber.dispose === 'function')
                        this.offListen.push(() => fiber.dispose());
                }
                catch (err) {
                    this.logger?.warn?.(`im-qqbot: secret post-execute listener inject failed: ${err instanceof Error ? err.message : String(err)}`);
                    this.offListen.push(ctx.on('tools/post-execute', (exec, result, next) => this.postExecute(exec, result, next)));
                }
            }
            else {
                this.offListen.push(ctx.on('tools/post-execute', (exec, result, next) => this.postExecute(exec, result, next)));
            }
        }
        // 启动时清理上一次运行残留的密钥文件
        void this.sweep(undefined).catch(() => { });
        this.logger?.info?.('im-qqbot: QQ secret input bridge installed (cross-review relay only)');
    }

    uninstall() {
        this.uninstalled = true;
        for (const entry of [...this.pending.values()])
            this.settle(entry, { status: 'stopped' });
        this.pending.clear();
        for (const off of this.offListen.splice(0)) {
            try {
                off?.();
            }
            catch { /* ignore */ }
        }
        void this.sweep(undefined).catch(() => { });
    }

    // ── tools/execute 拦截 ──
    async executeSecret(exec, next) {
        if (exec?.name !== SECRET_TOOL)
            return next();
        if (!exec.agent || exec.parent !== undefined)
            return next();
        const sessionId = sessionIdOf(exec);
        if (!sessionId)
            return next();
        const relay = this.manager?.findBySessionId?.(sessionId);
        if (!relay || relay.relay !== true)
            return next();
        const owner = relay.peerId ?? relay.replyTarget?.targetId;
        if (typeof owner !== 'string' || owner === '')
            return next();
        if (this.manager.isCrossReviewSession?.(exec.agent.session) !== true)
            return next();
        const target = this.resolveRelayTarget(sessionId, relay, owner);
        if (!target)
            return next();
        const key = relay.sessionKey ?? this.manager?.sessionKey?.('c2c', owner);
        if (typeof key !== 'string' || key === '')
            return next();

        // 参数校验与 composer-plus 保持一致；错误直接抛给模型
        const ask = parseSecretAsk(typeof exec.arguments === 'string' ? argsOf(exec.arguments) : exec.arguments);
        if (ask.error !== undefined)
            throw new Error(ask.error);

        // 同一会话同时只允许一个请求（与宿主行为一致）
        if ([...this.pending.values()].some((a) => a.sessionId === sessionId))
            throw new Error('one secret request at a time: wait for the open one');

        if (exec.signal?.aborted)
            return { value: STOPPED_TEXT };
        if (this.uninstalled)
            return { value: STOPPED_TEXT };

        let nonce = randomUUID().slice(0, 8).toUpperCase();
        while ([...this.pending.values()].some((a) => a.nonce === nonce))
            nonce = randomUUID().slice(0, 8).toUpperCase();

        const entry = {
            key,
            nonce,
            sessionId,
            owner,
            target,
            label: ask.label,
            purpose: ask.purpose,
            state: 'confirm',
            resolve: undefined,
            timer: undefined,
            signal: exec.signal,
            onAbort: undefined,
        };
        const answerPromise = new Promise((resolvePromise) => {
            entry.resolve = resolvePromise;
        });
        this.pending.set(key, entry);
        this.resetTimer(entry, this.confirmTtlMs);
        const onAbort = () => {
            if (this.pending.get(entry.key) !== entry)
                return;
            if (this.settle(entry, { status: 'stopped' }))
                void this.sweep(entry.sessionId).catch(() => { });
        };
        if (exec.signal) {
            if (exec.signal.aborted)
                onAbort();
            else {
                exec.signal.addEventListener('abort', onAbort, { once: true });
                entry.onAbort = onAbort;
            }
        }

        // 先注册确认卡再等待，确保点击确认时 pending 已就绪
        const card = riskCardText({
            nonce,
            label: ask.label,
            purpose: ask.purpose,
            expiresAt: expireAtText(this.confirmTtlMs),
        });
        try {
            await this.sender.sendMarkdown(target, card, { keyboard: riskKeyboard(nonce) });
        }
        catch (err) {
            this.settle(entry, { status: 'declined' });
            const msg = err instanceof Error ? err.message : String(err);
            this.logger?.warn?.(`im-qqbot: secret risk card send failed key=${key}: ${msg}`);
            throw new Error(`failed to send the secret confirmation card to QQ: ${msg}`);
        }
        if (exec.signal?.aborted) {
            this.settle(entry, { status: 'stopped' });
            return { value: STOPPED_TEXT };
        }
        this.logger?.info?.(`im-qqbot: secret risk card sent to QQ nonce=${nonce} session=${sessionId.slice(0, 8)}`);
        const answer = await answerPromise;
        return { value: resultTextFor(answer, ask.label) };
    }

    resolveRelayTarget(sessionId, relay, owner) {
        const candidate = this.targets?.targetFor?.(sessionId);
        if (candidate && candidate.scope === 'c2c' && candidate.targetId === owner)
            return candidate;
        const fallback = relay?.replyTarget;
        if (fallback && fallback.scope === 'c2c' && fallback.targetId === owner)
            return fallback;
        return undefined;
    }

    // ── 回调：风险确认卡按钮 ──
    handleInteraction(event) {
        try {
            if (event?.scene !== 'c2c' || !event.user_openid)
                return false;
            const raw = event.data?.resolved?.button_data;
            if (!raw)
                return false;
            const button = decodeButtonData(raw);
            if (!button || button.t !== 'secret' || typeof button.n !== 'string')
                return false;
            const clicker = event.user_openid;
            const entry = button.n ? [...this.pending.values()].find((e) => e.nonce === button.n) : undefined;
            if (!entry)
                return false;
            if (entry.owner !== clicker) {
                this.logger?.warn?.(`im-qqbot: secret card rejected (clicker mismatch) nonce=${button.n}`);
                return false;
            }
            const access = this.manager?.accountAccess?.currentAccess?.() ?? this.config?.access;
            if (access?.c2cMode === 'allowlist' && !(access.c2cAllow ?? []).includes(clicker)) {
                this.logger?.warn?.(`im-qqbot: secret card rejected (clicker not allowlisted) nonce=${button.n}`);
                return false;
            }
            const relay = this.manager?.getRelay?.('c2c', clicker);
            if (!relay || relay.sessionId !== entry.sessionId || this.manager?.isCrossReviewSession?.(relay.agent?.session) !== true) {
                if (this.settle(entry, { status: 'declined' })) {
                    void this.sendSafe({ scope: 'c2c', targetId: clicker }, '该密钥请求已失效（会话或权限模式已变化），未获取任何内容。');
                }
                return true;
            }
            if (button.d === 'confirm') {
                if (entry.state !== 'confirm')
                    return true;
                entry.state = 'input';
                this.resetTimer(entry, this.inputTtlMs);
                this.logger?.info?.(`im-qqbot: secret confirmed nonce=${entry.nonce} session=${entry.sessionId.slice(0, 8)}`);
                void this.sendSafe({ scope: 'c2c', targetId: clicker }, inputPromptText(Math.round(this.inputTtlMs / 60000)));
                return true;
            }
            if (button.d === 'decline') {
                if (this.settle(entry, { status: 'declined' })) {
                    this.logger?.info?.(`im-qqbot: secret declined nonce=${entry.nonce} session=${entry.sessionId.slice(0, 8)}`);
                    void this.sendSafe({ scope: 'c2c', targetId: clicker }, '已取消本次密钥请求，未获取任何内容。');
                }
                return true;
            }
            return true;
        }
        catch {
            return false;
        }
    }

    // ── 入站中间件：消费 /secret、/secret-cancel 与等待期间的普通消息 ──
    /** 该私聊是否有未结束的密钥请求（含等待确认/输入/保存），供中间件异常时兜底消费 */
    hasPending(scope, peerId) {
        if (scope !== 'c2c' || !peerId)
            return false;
        const relay = this.manager?.getRelay?.(scope, peerId);
        if (relay) {
            const entry = this.pending.get(relay.sessionKey);
            if (entry && entry.owner === peerId)
                return true;
        }
        return [...this.pending.values()].some((e) => e.owner === peerId);
    }

    async interceptInbound(scope, peerId, content) {
        if (scope !== 'c2c' || !peerId)
            return undefined;
        const relay = this.manager?.getRelay?.(scope, peerId);
        if (!relay) {
            const stale = [...this.pending.values()].filter((e) => e.owner === peerId);
            if (stale.length > 0) {
                for (const e of stale)
                    this.settle(e, { status: 'declined' });
                return '该密钥请求已失效（会话已退出），未获取任何内容。';
            }
            return undefined;
        }
        const entry = this.pending.get(relay.sessionKey);
        if (!entry || entry.sessionId !== relay.sessionId) {
            // 会话已切换：旧请求失效并通知，当前消息仍交给新会话处理
            const stale = [...this.pending.values()].filter((e) => e.owner === peerId
                && (e.key !== relay.sessionKey || e.sessionId !== relay.sessionId));
            for (const e of stale) {
                if (this.settle(e, { status: 'declined' }))
                    void this.sendSafe({ scope: 'c2c', targetId: peerId }, '该密钥请求已失效（会话已切换），未获取任何内容。');
            }
            return undefined;
        }
        if (entry.owner !== peerId)
            return undefined;
        if (this.manager?.isCrossReviewSession?.(relay.agent?.session) !== true) {
            if (this.settle(entry, { status: 'declined' })) {
                void this.sendSafe({ scope: 'c2c', targetId: peerId }, '该密钥请求已失效（权限模式已变化），未获取任何内容。');
            }
            return undefined;
        }
        const text = String(content ?? '').trim();
        const isSlash = text.startsWith('/');
        const cancel = /^\/secret-cancel(?:\s|$)/i.test(text);
        const secret = /^\/secret(?:\s+([\s\S]*))?$/i.exec(text);
        // 其他斜杠命令（如 /stop）放行：由斜杠命令或未知识别处理，不会进入模型
        if (isSlash && !cancel && !secret)
            return undefined;

        if (cancel) {
            if (this.settle(entry, { status: 'declined' }))
                return '已取消本次密钥请求，未获取任何内容。';
            return '密钥请求已结束。';
        }
        if (entry.state === 'saving')
            return '正在保存密钥，请稍候。';
        if (entry.state === 'confirm') {
            return '请先点击风险提示卡片上的「继续输入」确认，再发送 `/secret <你的值>`；点击「取消」可放弃本次请求。';
        }
        if (secret) {
            const value = (secret[1] ?? '').trim();
            if (!value)
                return '请发送 `/secret <你的值>`（值不能为空）；取消请发送 `/secret-cancel`。';
            if (value.length > SECRET_MAX || value.includes('\0'))
                return `密钥格式无效或过长（上限 ${SECRET_MAX} 个字符），请重试；取消请发送 \`/secret-cancel\`。`;
            return await this.acceptValue(entry, value);
        }
        // 非斜杠普通文本或图片/附件：不能进入模型，也不能误当密钥
        return '正在等待密钥输入：请发送 `/secret <你的值>`；取消请发送 `/secret-cancel`。不要把密钥直接发成普通消息。';
    }

    async acceptValue(entry, value) {
        const key = entry.key;
        entry.state = 'saving';
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        let savedPath;
        try {
            savedPath = await this.save(entry.sessionId, value);
        }
        catch (err) {
            this.logger?.warn?.(`im-qqbot: secret save failed key=${key}: ${err && typeof err === 'object' && 'code' in err ? String(err.code) : 'write-error'}`);
            if (this.pending.get(key) !== entry)
                return '密钥请求已取消，未保存内容。';
            entry.state = 'input';
            this.resetTimer(entry, this.inputTtlMs);
            return '保存密钥失败，请重试或发送 `/secret-cancel` 取消。';
        }
        // 写文件期间被取消/中止/卸载：不回传密钥，并删掉刚写入的文件
        if (this.pending.get(key) !== entry) {
            await this.deleteValues(entry.sessionId, savedPath).catch(() => { });
            return '密钥请求已取消，未保存内容。';
        }
        this.pending.delete(key);
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        this.removeAbort(entry);
        entry.resolve({ status: 'saved', path: savedPath });
        this.logger?.info?.(`im-qqbot: secret saved nonce=${entry.nonce} session=${entry.sessionId.slice(0, 8)}`);
        return '已收到密钥并写入临时文件交给模型。请删除刚才包含密钥的 QQ 消息。';
    }

    // ── 定时器 / 中止 / 结算 ──
    resetTimer(entry, ttlMs) {
        if (entry.timer)
            clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this.onTimeout(entry), ttlMs);
        entry.timer.unref?.();
    }

    onTimeout(entry) {
        if (this.pending.get(entry.key) !== entry)
            return;
        this.settle(entry, { status: 'declined' });
        void this.sendSafe({ scope: 'c2c', targetId: entry.owner }, '密钥请求已超时，已取消，未获取任何内容。');
        this.logger?.info?.(`im-qqbot: secret request timed out nonce=${entry.nonce}`);
    }

    settle(entry, outcome) {
        if (this.pending.get(entry.key) !== entry)
            return false;
        this.pending.delete(entry.key);
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        this.removeAbort(entry);
        entry.resolve?.(outcome);
        return true;
    }

    removeAbort(entry) {
        if (entry.onAbort && entry.signal) {
            try {
                entry.signal.removeEventListener('abort', entry.onAbort);
            }
            catch { /* ignore */ }
        }
        entry.onAbort = undefined;
    }

    async sendSafe(target, content, opts) {
        try {
            await this.sender.sendMarkdown(target, content, opts);
        }
        catch (err) {
            this.logger?.warn?.(`im-qqbot: secret message send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    // ── 临时文件存储 ──
    async save(sessionId, value) {
        await mkdir(this.folder, { recursive: true, mode: 0o700 });
        const info = await lstat(this.folder);
        if (!info.isDirectory())
            throw Object.assign(new Error('the secrets folder is not a folder'), { code: 'SECRET_DIR' });
        if ((info.mode & 0o077) !== 0)
            await chmod(this.folder, 0o700);
        const name = randomBytes(16).toString('hex');
        const path = join(this.folder, name);
        const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
            await handle.writeFile(value);
        }
        finally {
            await handle.close();
        }
        if (!this.values.has(sessionId))
            this.values.set(sessionId, new Map());
        this.values.get(sessionId).set(name, value);
        return path;
    }

    async deleteValues(sessionId, path) {
        const name = basename(path);
        const map = this.values.get(sessionId);
        if (map) {
            map.delete(name);
            if (map.size === 0)
                this.values.delete(sessionId);
        }
        if (SECRET_FILE_RE.test(name))
            await unlink(path).catch(() => { });
    }

    /** 删除某会话（或全部）的临时密钥文件，并清除脱敏用的内存值。 */
    async sweep(sessionId) {
        const names = sessionId === undefined ? [] : [...(this.values.get(sessionId)?.keys() ?? [])];
        if (sessionId === undefined)
            this.values.clear();
        else
            this.values.delete(sessionId);
        const info = await lstat(this.folder).catch(() => undefined);
        if (!info?.isDirectory())
            return;
        const all = sessionId === undefined ? await readdir(this.folder).catch(() => []) : names;
        for (const name of all)
            if (SECRET_FILE_RE.test(name))
                await unlink(join(this.folder, name)).catch(() => { });
    }

    valuesOf(sessionId) {
        return [...(this.values.get(sessionId)?.values() ?? [])];
    }

    // ── 文件工具保护 & 工具结果脱敏 ──
    async preExecute(exec, next) {
        const decision = await next();
        try {
            if (decision?.kind !== 'allow' && decision?.kind !== 'ask')
                return decision;
            const raws = toolFiles(exec.name, argsOf(exec.arguments)).map(([name, args]) => {
                const key = name === 'str_replace_editor' ? 'path' : PROTECT_READS[name] ?? PROTECT_WRITES[name];
                return key === undefined ? undefined : args?.[key];
            }).filter((raw) => typeof raw === 'string' && raw !== '');
            if (raws.length === 0)
                return decision;
            const session = exec.agent?.session;
            let cwd;
            try {
                cwd = this.ctx?.get?.('workingDirectory')?.get?.(session);
            }
            catch {
                cwd = undefined;
            }
            cwd ??= session?.header?.cwd;
            if (typeof cwd !== 'string' || !isAbsolute(cwd))
                return decision;
            let root = this.folder;
            try {
                root = await realpath(this.folder);
            }
            catch { /* not made yet: nothing to read */ }
            const inside = (p) => p !== undefined && relativeInside(root, p) !== undefined;
            let hit = false;
            for (const raw of raws) {
                if ((hit = inside(resolve(cwd, raw)) || inside(await toolTarget(cwd, raw))))
                    break;
            }
            if (!hit)
                return decision;
            return { kind: 'deny', reason: 'This file holds a secret from QQ secret input. Use it only as input in a shell command; do not open it with a file tool.' };
        }
        catch (err) {
            this.logger?.warn?.(`im-qqbot: secret pre-execute check failed: ${err instanceof Error ? err.message : String(err)}`);
            return decision;
        }
    }

    async postExecute(exec, result, next) {
        const decision = await next();
        try {
            const list = this.valuesOf(sessionIdOf(exec));
            if (list.length === 0 || decision?.kind !== 'accept' || decision.value !== undefined)
                return decision;
            const content = maskSecrets(decision.content ?? result?.content, list);
            return content === undefined ? decision : { ...decision, content };
        }
        catch {
            return decision;
        }
    }

    onAgentStatus(payload) {
        const status = payload?.status;
        if (status === 'running')
            return;
        const agent = payload?.agent;
        const ids = new Set([agent?.id, agent?.session?.id].filter((v) => typeof v === 'string' && v !== ''));
        for (const id of ids)
            void this.sweep(id).catch(() => { });
    }
}

function resultTextFor(answer, label) {
    if (answer?.status === 'saved' && typeof answer.path === 'string') {
        return `The user saved "${label}" to ${answer.path} (owner-only). Use it only as input in a shell command, for example "$(cat ${answer.path})" or "< ${answer.path}". Do not print, echo, log or copy its content. The file is deleted when this turn ends.`;
    }
    if (answer?.status === 'stopped')
        return STOPPED_TEXT;
    return DECLINED_TEXT;
}

export { DECLINED_TEXT, STOPPED_TEXT };
