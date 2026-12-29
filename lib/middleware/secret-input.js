import { cacheMsgId } from "../transport/msgid-cache.js";
/**
 * 密钥输入截获（在 slashCommand 之前）：
 * 仅当当前私聊的中转会话正处于「跨对话 AI 审查」且有一个等待用户确认/输入的
 * 密钥请求时生效。`/secret <值>`、`/secret-cancel` 以及等待期间的普通文本都在
 * 这里消费，不进入 handleInbound、模型或 DSH 会话日志；其他斜杠命令（如 /stop）
 * 放行给斜杠命令处理。
 */
export function secretInput(manager) {
    return async (ctx, next) => {
        const bridge = manager.secretBridge;
        if (!bridge) {
            await next();
            return;
        }
        const scope = ctx.replyTarget?.scope;
        const targetId = ctx.replyTarget?.targetId;
        if (scope !== 'c2c' || !targetId) {
            await next();
            return;
        }
        let reply;
        try {
            reply = await bridge.interceptInbound(scope, targetId, ctx.message?.content ?? '');
        }
        catch (err) {
            manager.logger?.warn?.(`im-qqbot: secret input middleware failed: ${err instanceof Error ? err.message : String(err)}`);
            // 有待处理密钥请求时宁可消费消息并提示，也不让可能含密钥的内容进入模型
            reply = bridge.hasPending?.(scope, targetId)
                ? '处理密钥输入失败，请重试；取消请发送 `/secret-cancel`。'
                : undefined;
        }
        if (reply === undefined) {
            await next();
            return;
        }
        // 与 questionAnswer 一致：补录 msgId，供被动回复超限时切换
        cacheMsgId(scope, targetId, ctx.replyTarget.msgId);
        try {
            await ctx.bot.sendText(ctx.replyTarget, reply);
        }
        catch { /* reply is best-effort; still consume the message */ }
        ctx.stop('secret-input');
    };
}
//# sourceMappingURL=secret-input.js.map
