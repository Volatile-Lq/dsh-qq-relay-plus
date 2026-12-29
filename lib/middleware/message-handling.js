/**
 * 消息处理方式中间件 — 决定「会话忙时的新消息」去哪。
 *
 * - queue（默认）：concurrencyGuard merge，同 peer 串行 + 忙时缓冲合并；
 *   maxQueue 是缓冲上限，maxProcessingMs 超时释放锁并 drain（turn 不自动取消）。
 * - interrupt：不挂守卫，消息直达 handleInbound 由 agent.steer() 补充到当前
 *   任务；并发安全由宿主 inbox 保证，超时对齐宿主自身的 LLM/工具超时。
 *
 * 中转目标处于「跨对话 AI 审查」模式时，无论全局配置是什么，消息都不进入
 * 并发守卫：守卫只负责串行/缓冲，直接放行后由 handleInbound 按运行状态
 * 选择 steer 插话或 followup。不能用 SDK 的 urgentPredicate 实现，因为它在
 * 放行紧急消息时会同时清空该目标已缓冲的排队消息，模式切换时会导致旧消息丢失。
 *
 * followup/steer 的分派在 handleInbound（拿到 agent 才能读 status）。
 */
import { concurrencyGuard } from '@tencent-connect/qqbot-nodejs';
/** queue 模式返回并发守卫；interrupt 模式返回 undefined（不挂守卫）。 */
export function createMessageHandlingMiddleware(config, manager) {
    if (config.messageHandlingMode === 'interrupt')
        return undefined;
    const guard = concurrencyGuard({
        strategy: 'merge',
        maxQueue: config.maxQueue,
        maxProcessingMs: config.processingTimeoutMs,
    });
    return async (ctx, next) => {
        let priority = false;
        try {
            const target = ctx.message?.replyTarget;
            priority = !!target
                && manager?.isCrossReviewRelay?.(target.scope, target.targetId) === true;
        }
        catch {
            priority = false;
        }
        if (priority) {
            // 跨对话 AI 审查中转：绕过队列直接进入后续链路，绝不触碰已缓冲的排队消息
            await next();
            return;
        }
        await guard(ctx, next);
    };
}
//# sourceMappingURL=message-handling.js.map
