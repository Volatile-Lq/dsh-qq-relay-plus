import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PLUGIN_HOME } from '../shared/dirs.js';
import { chunkMarkdownText } from '../transport/chunker.js';

const PREFS_FILE = join(PLUGIN_HOME, 'relay-prefs.json');

function normalize(value) {
    return String(value ?? '').trim().toLowerCase();
}

function shortId(id) {
    const s = String(id ?? '');
    return s.length > 18 ? `${s.slice(0, 17)}…` : s;
}

function clip(value, max) {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function formatDate(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms))
        return '';
    const d = new Date(ms);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * QQ 通道内的 su/中转控制：解析 ##工作区 与 ##main、解析目标会话、
 * 让 SessionManager 切换该 QQ 会话的投递目标。所有流量继续走既有入站/出站通道。
 *
 * 多会话工作区：首次进入时列出编号并要求回复数字选择；选择结果按工作区+QQ 会话记住，
 * 下次 ##工作区 直接进入上次选择；##switch 退出当前会话并重新列出该工作区的会话。
 */
export function createRelayController(ctx, manager, config, logger) {
    const safeGet = (name) => {
        try {
            return ctx.get(name);
        }
        catch {
            return undefined;
        }
    };
    /** 待选择状态：chatKey → { workspaceId, workspaceTitle, sessionIds, createdAt } */
    const pending = new Map();
    /** 上次选择：{ [chatKey]: { [workspaceId]: sessionId } } */
    let prefs = {};

    function loadPrefs() {
        try {
            if (!existsSync(PREFS_FILE))
                return {};
            const parsed = JSON.parse(readFileSync(PREFS_FILE, 'utf8'));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        }
        catch (err) {
            logger?.warn?.(`im-qqbot: relay prefs read failed: ${err instanceof Error ? err.message : String(err)}`);
            return {};
        }
    }
    function savePrefs() {
        try {
            mkdirSync(dirname(PREFS_FILE), { recursive: true });
            writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2), 'utf8');
        }
        catch (err) {
            logger?.warn?.(`im-qqbot: relay prefs write failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    function chatKeyFor(scope, peerId) {
        return `${config.appId ?? ''}:${scope}:${peerId}`;
    }
    function getSaved(chatKey, workspaceId) {
        const saved = prefs?.[chatKey]?.[workspaceId];
        return typeof saved === 'string' && saved.length > 0 ? saved : undefined;
    }
    function remember(chatKey, workspaceId, sessionId) {
        if (!prefs[chatKey] || typeof prefs[chatKey] !== 'object')
            prefs[chatKey] = {};
        prefs[chatKey][workspaceId] = sessionId;
        savePrefs();
    }
    async function sendText(bot, replyTarget, content, chunkLimit = config.textChunkLimit || 4000) {
        for (const chunk of chunkMarkdownText(String(content), chunkLimit)) {
            try {
                await bot.sendMarkdown(replyTarget, chunk);
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            catch (err) {
                logger?.warn?.(`im-qqbot: relay reply failed: ${err instanceof Error ? err.message : String(err)}`);
                return;
            }
        }
    }
    function listWorkspaces() {
        const registry = safeGet('workspaceRegistry');
        if (!registry || typeof registry.list !== 'function')
            return [];
        let workspaces;
        try {
            workspaces = registry.list();
        }
        catch {
            return [];
        }
        const archived = new Set(Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []);
        const environments = registry.environments;
        return workspaces.map((workspace) => {
            let path = '';
            try {
                path = environments?.mainDirectory?.(workspace.defaultEnvironmentId) ?? '';
            }
            catch { /* main directory unavailable */ }
            const createdAt = new Map();
            try {
                for (const header of workspace.getSessionHeaders?.() ?? [])
                    createdAt.set(String(header.id), header.createdAt);
            }
            catch { /* headers unavailable */ }
            return {
                id: String(workspace.id),
                title: workspace.title,
                path,
                basename: path ? basename(path) : '',
                sessionIds: Array.isArray(workspace.sessionIds)
                    ? workspace.sessionIds.filter(id => !archived.has(id))
                    : [],
                createdAt,
            };
        });
    }
    async function fetchTitles(sessionIds) {
        const titles = new Map();
        if (sessionIds.length === 0)
            return titles;
        const query = safeGet('sessionQuery');
        if (query && typeof query.readTitleSnapshots === 'function') {
            let signal;
            try {
                signal = AbortSignal.timeout(3000);
            }
            catch { /* no timeout support */ }
            try {
                const results = await query.readTitleSnapshots(sessionIds, signal);
                for (const result of Array.isArray(results) ? results : []) {
                    if (result?.status !== 'fulfilled')
                        continue;
                    const title = result.value?.title?.title;
                    if (typeof title === 'string' && title.trim())
                        titles.set(String(result.sessionId), title.trim());
                }
            }
            catch (err) {
                logger?.warn?.(`im-qqbot: relay title read failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        // 取不到持久标题时，至少给活跃会话用内存标题服务补一下
        const titleService = safeGet('sessionTitle');
        for (const id of sessionIds) {
            if (titles.has(String(id)))
                continue;
            const live = manager.agents.get(id);
            if (!live?.session || typeof titleService?.get !== 'function')
                continue;
            try {
                const title = titleService.get(live.session)?.title;
                if (typeof title === 'string' && title.trim())
                    titles.set(String(id), title.trim());
            }
            catch { /* ignore */ }
        }
        return titles;
    }
    async function buildSessionList(workspace, currentSessionId) {
        const ids = workspace.sessionIds;
        const titles = await fetchTitles(ids);
        const lines = [`「${workspace.title}」有 ${ids.length} 个会话，请回复编号进入：`];
        ids.forEach((id, index) => {
            const title = titles.get(String(id));
            const created = formatDate(workspace.createdAt?.get(String(id)));
            const live = manager.agents.get(id);
            const marks = [];
            if (currentSessionId && String(id) === String(currentSessionId))
                marks.push('当前');
            if (live)
                marks.push(live.status === 'running' ? '运行中' : '在线');
            const parts = [title ? clip(title, 28) : '（无标题）', shortId(id)];
            if (created)
                parts.push(created);
            lines.push(`${index + 1}. ${parts.join(' · ')}${marks.length > 0 ? ` [${marks.join('，')}]` : ''}`);
        });
        lines.push('回复数字选择；发 ##main 取消。');
        return lines.join('\n');
    }
    async function leaveAndClear(scope, peerId) {
        const left = await manager.leaveRelay(scope, peerId);
        const dropped = manager.multMode?.clear(scope, peerId) ?? 0;
        return { left, dropped };
    }
    async function enterTarget({ scope, peerId, senderId, replyTarget, bot, workspace, sessionId }) {
        const chatKey = chatKeyFor(scope, peerId);
        try {
            await manager.enterRelay(scope, peerId, senderId, replyTarget, sessionId, workspace.title, workspace.id);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            pending.delete(chatKey);
            await sendText(bot, replyTarget, `进入「${workspace.title}」会话失败：${message}`);
            return false;
        }
        pending.delete(chatKey);
        remember(chatKey, workspace.id, String(sessionId));
        const dropped = manager.multMode?.clear(scope, peerId) ?? 0;
        const titles = await fetchTitles([String(sessionId)]);
        const sessionTitle = titles.get(String(sessionId));
        const displayName = sessionTitle ? clip(sessionTitle, 32) : '未命名会话';
        const suffix = dropped > 0 ? `（已丢弃未提交的 ${dropped} 个文件）` : '';
        await sendText(bot, replyTarget, `> **#${workspace.title}>>**\n\n已进入会话 ${displayName}；发 ##switch 换会话，##main 返回。${suffix}`);
        return true;
    }
    async function handleCommand({ scope, peerId, senderId, replyTarget, bot, text }) {
        // NFKC 归一化：兼容全角符号/字母/数字（如 ##？ → ##?、
        // ##ｌｉｓｔ → ##list、全角数字选择编号）
        const trimmed = String(text ?? '').normalize('NFKC').trim();
        if (!trimmed.startsWith('##'))
            return false;
        const rawCode = trimmed.slice(2);
        // "## 标题" 之类的 Markdown 标题不作命令处理，按普通消息交给当前会话
        if (!rawCode || /\s/.test(rawCode))
            return false;
        if (scope !== 'c2c')
            return false;
        const code = rawCode.trim();
        const lower = code.toLowerCase();
        const chatKey = chatKeyFor(scope, peerId);
        const reply = (content) => sendText(bot, replyTarget, content, config.textChunkLimit);
        if (lower === 'main') {
            const hadPending = pending.delete(chatKey);
            const { left, dropped } = await leaveAndClear(scope, peerId);
            const suffix = dropped > 0 ? `（已丢弃未提交的 ${dropped} 个文件）` : '';
            const prefix = hadPending ? '已取消选择，回到主对话。' : left ? '已回到主对话。' : '当前已在主对话。';
            await reply(prefix + suffix);
            return true;
        }
        const workspaces = listWorkspaces();
        if (lower === 'list' || lower === '?') {
            const lines = ['可用工作区：', ...workspaces.map(workspace => `##${workspace.title}${workspace.sessionIds.length === 0 ? '（无会话）' : ''}`)];
            await reply(lines.join('\n'));
            return true;
        }
        if (lower === 'switch' || code === '切换' || code === '换') {
            const record = manager.getRelay?.(scope, peerId);
            if (!record) {
                await reply('当前不在任何会话中；先用 ##工作区 进入。');
                return true;
            }
            const workspace = workspaces.find(workspace => workspace.id === String(record.relayWorkspaceId))
                ?? workspaces.find(workspace => workspace.sessionIds.includes(record.sessionId));
            if (!workspace) {
                await reply('找不到当前会话所属的工作区，无法切换。');
                return true;
            }
            if (workspace.sessionIds.length <= 1) {
                await reply(`「${workspace.title}」只有一个会话，无法切换。`);
                return true;
            }
            const currentSessionId = record.sessionId;
            const { dropped } = await leaveAndClear(scope, peerId);
            pending.set(chatKey, {
                workspaceId: workspace.id,
                workspaceTitle: workspace.title,
                sessionIds: [...workspace.sessionIds],
                createdAt: Date.now(),
            });
            const list = await buildSessionList(workspace, currentSessionId);
            const suffix = dropped > 0 ? `\n（已丢弃未提交的 ${dropped} 个文件）` : '';
            await reply(list + suffix);
            return true;
        }
        const matches = workspaces.filter(workspace => normalize(workspace.title) === lower || normalize(workspace.basename) === lower);
        if (matches.length === 0) {
            const names = workspaces.map(workspace => `##${workspace.title}`).join('  ');
            await reply(names ? `未找到工作区「${code}」。\n可用：${names}` : `未找到工作区「${code}」。`);
            return true;
        }
        const workspace = matches[0];
        const ids = workspace.sessionIds;
        if (ids.length === 0) {
            await reply(`工作区「${workspace.title}」还没有会话。`);
            return true;
        }
        if (ids.length === 1) {
            await enterTarget({ scope, peerId, senderId, replyTarget, bot, workspace, sessionId: ids[0] });
            return true;
        }
        const saved = getSaved(chatKey, workspace.id);
        if (saved && ids.includes(saved)) {
            await enterTarget({ scope, peerId, senderId, replyTarget, bot, workspace, sessionId: saved });
            return true;
        }
        // 多会话且没有有效的上次选择：退出当前会话，先列出列表等用户回复编号
        const { dropped } = await leaveAndClear(scope, peerId);
        pending.set(chatKey, {
            workspaceId: workspace.id,
            workspaceTitle: workspace.title,
            sessionIds: [...ids],
            createdAt: Date.now(),
        });
        const list = await buildSessionList(workspace, undefined);
        const notes = [
            saved ? '上次选择的会话已不存在，请重新选择。' : '',
            dropped > 0 ? `（已丢弃未提交的 ${dropped} 个文件）` : '',
        ].filter(Boolean);
        await reply((notes.length > 0 ? `${notes.join('\n')}\n` : '') + list);
        return true;
    }
    /** 待选择状态下处理用户的数字回复；存在待选择状态时吞掉其他消息并提示 */
    async function handlePendingInput({ scope, peerId, senderId, replyTarget, bot, text }) {
        if (scope !== 'c2c')
            return false;
        const chatKey = chatKeyFor(scope, peerId);
        const state = pending.get(chatKey);
        if (!state)
            return false;
        const reply = (content) => sendText(bot, replyTarget, content, config.textChunkLimit);
        const trimmed = String(text ?? '').normalize('NFKC').trim();
        const match = /^(\d+)$/.exec(trimmed);
        if (!match) {
            await reply(`请回复编号（1-${state.sessionIds.length}）选择会话；发 ##main 取消。`);
            return true;
        }
        const index = Number(match[1]);
        if (!Number.isInteger(index) || index < 1 || index > state.sessionIds.length) {
            await reply(`编号无效，请回复 1-${state.sessionIds.length}；发 ##main 取消。`);
            return true;
        }
        const workspaces = listWorkspaces();
        const workspace = workspaces.find(workspace => workspace.id === String(state.workspaceId));
        if (!workspace) {
            pending.delete(chatKey);
            await reply('该工作区已不存在，已取消选择。');
            return true;
        }
        await enterTarget({
            scope,
            peerId,
            senderId,
            replyTarget,
            bot,
            workspace,
            sessionId: state.sessionIds[index - 1],
        });
        return true;
    }
    prefs = loadPrefs();
    return { handleCommand, handlePendingInput, listWorkspaces };
}
