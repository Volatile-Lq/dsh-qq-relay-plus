import { classifyContentType } from '../transport/attachment.js';
import { deliverAgentBody } from '../transport/inbound.js';

const AUTO_ACK = '已缓存，发送/sent 提交';
const MANUAL_ACK = '文件收集已开启：只接收文件，不触发模型；发 /sent 提交。';
const MANUAL_HINT = '正在收集文件，请先发 /sent 提交（可附言：/sent 你的要求）。';

function batchKey(scope, peerId) {
    return `${scope}:${peerId}`;
}

/** 图片 / 视频 / 文件算作需要收集的附件；语音仍按原文本路径及时处理 */
function fileAttachments(msg) {
    if (!Array.isArray(msg.attachments))
        return [];
    return msg.attachments.filter(att => classifyContentType(att.content_type) !== 'voice');
}

function combinedBody(blocks, finalBody, finalText) {
    const parts = [
        '[QQ 文件批次]',
        '用户因 QQ 消息格式限制，分多条发来了以下文件。请把这些文件当作同一条用户输入一起处理：',
    ];
    for (const block of blocks)
        parts.push(block.body.trim());
    if (typeof finalBody === 'string' && finalBody.trim()) {
        parts.push('[用户文字]');
        parts.push(finalBody.trim());
    }
    else if (typeof finalText === 'string' && finalText.trim()) {
        parts.push('[用户文字]');
        parts.push(finalText.trim());
    }
    return parts.join('\n\n');
}

/**
 * QQ 文件批次收集器：
 * - 非文本开头的消息自动进入收集（auto）：只缓存，不触发模型；下一条文字到达时自动合并提交。
 * - /mult 开始手动收集（manual）：只收文件；/sent [附言] 才提交整批。
 * - 状态按 QQ 会话隔离，切换 ##工作区 / ##main 时清空。
 */
export class MultMode {
    batches = new Map();
    constructor(manager, config, logger) {
        this.manager = manager;
        this.config = config;
        this.logger = logger;
    }
    async ack(bot, replyTarget, text) {
        try {
            await bot.sendMarkdown(replyTarget, text);
        }
        catch (err) {
            this.logger?.warn?.(`im-qqbot: mult ack failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    push(state, body, count) {
        state.blocks.push({ body, files: count });
        state.fileCount += count;
    }
    startManual({ scope, peerId }) {
        if (scope !== 'c2c')
            return '文件收集模式仅支持私聊。';
        const key = batchKey(scope, peerId);
        const state = this.batches.get(key);
        if (state) {
            state.mode = 'manual';
            return `已在收集模式（已缓存 ${state.fileCount} 个文件）；发 /sent 提交。`;
        }
        this.batches.set(key, { mode: 'manual', blocks: [], fileCount: 0, createdAt: Date.now() });
        return MANUAL_ACK;
    }
    async submit({ scope, peerId, senderId, replyTarget, bot, text }) {
        if (scope !== 'c2c')
            return '文件收集模式仅支持私聊。';
        const key = batchKey(scope, peerId);
        const state = this.batches.get(key);
        if (!state)
            return '当前没有在收集文件。';
        if (state.blocks.length === 0)
            return '还没有收到文件。';
        this.batches.delete(key);
        const total = state.fileCount;
        const body = combinedBody(state.blocks, null, text);
        const ok = await deliverAgentBody({
            manager: this.manager,
            config: this.config,
            logger: this.logger,
            inputs: this.manager.qqInputs,
            bot,
            scope,
            peerId,
            senderId,
            replyTarget,
            agentBody: body,
            wait: false,
            compact: true,
        });
        return ok ? `已提交 ${total} 个文件。` : { kind: 'noop' };
    }
    /**
     * 入站消息处理：返回 'handled' 表示消息已被消费；'normal' 表示按原流程交给 agent。
     */
    async onInbound({ scope, peerId, senderId, replyTarget, bot, msg, agentBody }) {
        if (scope !== 'c2c')
            return 'normal';
        const key = batchKey(scope, peerId);
        const state = this.batches.get(key);
        const files = fileAttachments(msg);
        const hasFiles = files.length > 0;
        const hasText = typeof msg.content === 'string' && msg.content.trim().length > 0;
        if (state) {
            if (hasFiles) {
                this.push(state, agentBody, files.length);
                return 'handled';
            }
            if (hasText) {
                if (state.mode === 'auto') {
                    this.batches.delete(key);
                    await deliverAgentBody({
                        manager: this.manager,
                        config: this.config,
                        logger: this.logger,
                        inputs: this.manager.qqInputs,
                        bot,
                        scope,
                        peerId,
                        senderId,
                        replyTarget,
                        agentBody: combinedBody(state.blocks, agentBody, null),
                        wait: true,
                        compact: true,
                    });
                    return 'handled';
                }
                await this.ack(bot, replyTarget, MANUAL_HINT);
                return 'handled';
            }
            return 'normal';
        }
        // 本轮以非文本（图片/文件）开头：自动进入收集模式
        if (hasFiles && !hasText) {
            const batch = { mode: 'auto', blocks: [], fileCount: 0, createdAt: Date.now() };
            this.batches.set(key, batch);
            this.push(batch, agentBody, files.length);
            await this.ack(bot, replyTarget, AUTO_ACK);
            return 'handled';
        }
        return 'normal';
    }
    /** 清空某个 QQ 会话未提交的批次，返回丢弃的文件数 */
    clear(scope, peerId) {
        const key = batchKey(scope, peerId);
        const state = this.batches.get(key);
        if (!state)
            return 0;
        this.batches.delete(key);
        return state.fileCount;
    }
}

export function createMultMode(manager, config, logger) {
    return new MultMode(manager, config, logger);
}
