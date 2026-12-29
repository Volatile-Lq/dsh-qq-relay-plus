import { getScopePeer } from "../shared/index.js";
/** /mult — 开始收集文件；期间只收文件，不触发模型 */
export function multCommand({ manager }) {
    return {
        name: 'mult',
        category: 'qqbot',
        scope: 'all',
        description: '开始收集文件（只收文件，不触发模型；/sent 提交）',
        handler: (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            if (!manager.isCrossReviewRelay?.(scope, peerId))
                return '仅在「跨对话 AI 审查」中转模式下可用。';
            if (!manager.multMode)
                return '文件收集模块未加载。';
            return manager.multMode.startManual({ scope, peerId });
        },
    };
}
/** /sent [附言] — 把 /mult 或自动收集期间的文件一次性提交给模型 */
export function sentCommand({ manager }) {
    return {
        name: 'sent',
        category: 'qqbot',
        scope: 'all',
        description: '提交已收集的文件；可带附言（用法: /sent [附言]）',
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            if (!manager.isCrossReviewRelay?.(scope, peerId))
                return '仅在「跨对话 AI 审查」中转模式下可用。';
            if (!manager.multMode)
                return '文件收集模块未加载。';
            const text = (cmdCtx.command?.raw ?? '').trim();
            return await manager.multMode.submit({
                scope,
                peerId,
                senderId: cmdCtx.message.senderId,
                replyTarget: cmdCtx.replyTarget,
                bot: cmdCtx.bot,
                text,
            });
        },
    };
}
