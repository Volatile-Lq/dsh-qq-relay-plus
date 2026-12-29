/**
 * 权限预设自动恢复：
 * 在 Harness（Web 客户端）发来人工消息时，若会话当前处于「跨对话 AI 审查」，
 * 自动切回进入审查前的上一个非审查预设（例如「自动审查」）。
 *
 * - 只处理 Harness Web 客户端提交的 user/message（带 rpcId 或 clientTimeZone）；
 *   QQ 入站消息（无这些字段，且消息 id 已在 QqInputRegistry 登记）不会触发。
 * - 记住最近一次非 cross-review 的 permission/preset；插件重载后可从会话历史
 *   （permission/preset 事件）补齐。
 * - 没有任何历史可参考时，按用户约定兜底切回「自动审查」(auto)。
 * - 切换必须在 session/event 发布结束后（微任务）执行：宿主禁止在事件追加
 *   回调里再次 append 事件，同步调用 presets.set 会被拒绝。
 * - 该规则独立于其他审查模式 gating，不受当前预设影响。
 */

const CROSS_REVIEW = 'cross-review';
const FALLBACK_PRESET = 'auto';

function isHarnessClientSource(source) {
    if (!source || source.kind !== 'user')
        return false;
    // Harness Web 客户端提交的消息带 rpcId / clientTimeZone；QQ 入站与系统注入没有
    return (typeof source.rpcId === 'string' && source.rpcId.length > 0)
        || (typeof source.clientTimeZone === 'string' && source.clientTimeZone.length > 0);
}

export class PresetAutoRestore {
    /** sessionId → 最近一次非 cross-review 预设 */
    lastNonReview = new Map();
    offListen;
    constructor(ctx, manager, logger, qqInputs) {
        this.ctx = ctx;
        this.manager = manager;
        this.logger = logger;
        this.qqInputs = qqInputs ?? manager?.qqInputs;
    }
    install() {
        this.offListen = this.ctx.on('session/event', (session, raw) => {
            try {
                this.handle(session, raw);
            }
            catch (err) {
                this.logger?.warn?.(`preset auto-restore failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }, { global: true });
    }
    uninstall() {
        this.offListen?.();
        this.offListen = undefined;
    }
    handle(session, raw) {
        const sessionId = String(session?.header?.id ?? session?.id ?? '');
        if (!sessionId || !raw)
            return;
        if (raw.type === 'permission/preset') {
            const preset = raw.data?.preset;
            if (typeof preset === 'string' && preset !== CROSS_REVIEW)
                this.lastNonReview.set(sessionId, preset);
            return;
        }
        if (raw.type !== 'user/message')
            return;
        const data = raw.data ?? {};
        if (!isHarnessClientSource(data.source))
            return;
        const id = typeof data.id === 'string' ? data.id : '';
        if (id && this.qqInputs?.has?.(id))
            return;
        let presets;
        try {
            presets = this.ctx.get('permissionPresets');
        }
        catch {
            return;
        }
        if (!presets || typeof presets.current !== 'function' || typeof presets.set !== 'function')
            return;
        if (presets.current(session) !== CROSS_REVIEW)
            return;
        const last = this.lastNonReview.get(sessionId) ?? this.seedLast(sessionId, session) ?? FALLBACK_PRESET;
        if (typeof last !== 'string' || !last || last === CROSS_REVIEW)
            return;
        this.lastNonReview.set(sessionId, last);
        // 不能在 session/event 发布回调里同步 append（宿主会报 reenter），推迟到微任务
        queueMicrotask(() => {
            try {
                const livePresets = this.ctx.get('permissionPresets');
                if (!livePresets || typeof livePresets.current !== 'function' || typeof livePresets.set !== 'function')
                    return;
                if (livePresets.current(session) !== CROSS_REVIEW)
                    return;
                livePresets.set(session, last);
                this.logger?.info?.(`Harness message: restored preset ${last} from cross-review session=${sessionId}`);
            }
            catch (err) {
                this.logger?.warn?.(`preset auto-restore failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
    }
    /** 首次见到会话时，从其历史里找最近一次非审查预设 */
    seedLast(sessionId, session) {
        let events;
        try {
            events = session?.snapshotEvents?.() ?? session?.ownEvents?.() ?? [];
        }
        catch {
            events = [];
        }
        for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (ev?.type !== 'permission/preset')
                continue;
            const preset = ev.data?.preset;
            if (typeof preset === 'string' && preset !== CROSS_REVIEW) {
                this.lastNonReview.set(sessionId, preset);
                return preset;
            }
        }
        return undefined;
    }
}
