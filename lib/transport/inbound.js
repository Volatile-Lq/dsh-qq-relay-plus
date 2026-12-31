import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { classifySessionError } from "../session/errors.js";
import { classifyContentType, isVoiceContentType, } from "./attachment.js";
import { clearGroupHistory } from "../features/history-store.js";
import { ARCHIVED_SESSION_NOTICE, SESSION_BUSY_NOTICE } from "../shared/session-notice.js";
// ── 主处理函数 ──
/**
 * 入站失败时的用户可见提示。
 *
 * 归档与占用都要说清"消息没有处理"并给出下一步；其余失败原因未知，
 * 只说没成功、请重发，不把内部错误文本抛给用户。
 */
export function sessionFailureReply(err) {
    switch (classifySessionError(err)) {
        case 'session-archived':
            return ARCHIVED_SESSION_NOTICE;
        case 'session-busy':
            return SESSION_BUSY_NOTICE;
        default:
            return '⚠️ 这条消息没有处理成功，请稍后再发一次。\n'
                + '如果一直这样，可以在 DSH 里看看服务是否正常。';
    }
}
/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 */
export async function handleInbound(ctx, manager, config, logger, inputs) {
    const msg = ctx.message;
    const mwState = ctx.state;
    const { bot } = ctx;
    const scope = msg.kind === 'group' ? 'group' : 'c2c';
    const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
    const replyTarget = {
        scope,
        targetId: peerId,
        msgId: msg.messageId,
    };
    // 引用兜底：SDK quoteRef 未给出原文时，从原始 msg_elements 再解析一次
    ensureQuoteFallback(msg, mwState);
    // ── su/中转命令：##工作区 切换、##main 返回（仅私聊；命中后不再交给当前会话） ──
    const commandText = (msg.content ?? '').trim();
    // NFKC 归一化仅用于识别中转指令，不改变普通消息原文（##？ 与 ##? 等价）
    const relayCommandText = commandText.normalize('NFKC');
    if (scope === 'c2c' && relayCommandText.startsWith('##') && manager.relayController) {
        const handled = await manager.relayController.handleCommand({
            scope,
            peerId,
            senderId: msg.senderId,
            replyTarget,
            bot,
            text: relayCommandText,
        });
        if (handled)
            return;
    }
    // ── 等待用户回复编号选择会话：期间只接受数字与 ## 命令 ──
    if (scope === 'c2c' && typeof manager.relayController?.handlePendingInput === 'function') {
        const handledPending = await manager.relayController.handlePendingInput({
            scope,
            peerId,
            senderId: msg.senderId,
            replyTarget,
            bot,
            text: relayCommandText,
        });
        if (handledPending)
            return;
    }
    // ── 组装 agentBody（下载结果经 mwState.downloadedFiles 提供） ──
    const agentBody = assembleAgentBody(msg, mwState, scope, logger);
    if (!agentBody)
        return;
    // 收到 QQ 入站消息：自动把当前中转目标切到「跨对话 AI 审查」。
    // 这条规则属于插件传输层，不受目标会话当前权限模式影响；主对话（无中转）不受影响。
    if (scope === 'c2c' && typeof manager.enableCrossReviewForRelay === 'function')
        manager.enableCrossReviewForRelay(scope, peerId);
    // ── 文件批次：非文本开头自动收集；文字触发自动提交；/sent 手动提交 ──
    if (scope === 'c2c' && manager.multMode) {
        const reviewRelay = manager.isCrossReviewRelay?.(scope, peerId) === true;
        if (reviewRelay) {
            const disposition = await manager.multMode.onInbound({
                scope,
                peerId,
                senderId: msg.senderId,
                replyTarget,
                bot,
                msg,
                agentBody,
            });
            if (disposition === 'handled')
                return;
        }
        else {
            // 切换到其他权限模式后，文件批次规则不再生效；清掉残留批次
            manager.multMode.clear(scope, peerId);
        }
    }
    logger.info(`Processing: scope=${scope} peerId=${peerId} body="${agentBody.slice(0, 200)}"`);
    // 群消息计入上下文后清空历史缓存（避免下次 @ 时重复组包）
    if (scope === 'group') {
        clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
    }
    await deliverAgentBody({
        manager,
        config,
        logger,
        inputs,
        bot,
        scope,
        peerId,
        senderId: msg.senderId,
        replyTarget,
        agentBody,
        wait: true,
        compact: false,
    });
}
/**
 * 把一段文本作为用户消息送进该 QQ 会话对应的 agent。
 * 复用原 handleInbound 的会话创建、入站登记、followup/steer 与错误提示语义。
 */
export async function deliverAgentBody({ manager, config, logger, inputs, bot, scope, peerId, senderId, replyTarget, agentBody, wait = true, compact = false }) {
    let record;
    try {
        record = await manager.getOrCreate(scope, peerId, senderId, replyTarget);
    }
    catch (err) {
        logger.error(`ERROR creating session: ${err instanceof Error ? err.message : String(err)}`);
        // 同一会话同一种原因连续失败时只提示一次：用户刚收到过同样的说明，
        // 再刷几条只会淹没有效信息（日志仍然逐条记录）。
        const kind = classifySessionError(err);
        if (!manager.shouldNotifyFailure(scope, peerId, kind)) {
            logger.info(`failure notice suppressed (repeated ${kind}): key=${scope}:${peerId}`);
            return false;
        }
        // 兜底回复：会话创建失败时告知用户，避免静默无响应
        try {
            await bot.sendMarkdown(replyTarget, sessionFailureReply(err));
        }
        catch (sendErr) {
            logger.error(`fallback reply failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
        }
        return false;
    }
    // 批次提交前检查上下文压力，超过阈值时默认自动压缩
    if (compact) {
        try {
            if (typeof manager.compactIfNeeded === 'function')
                await manager.compactIfNeeded(record);
        }
        catch (err) {
            logger.warn(`compactIfNeeded failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // ── 构建 UserMessage → followup / steer ──
    const content = [{ type: 'text', text: agentBody }];
    const message = createUserMessage({
        content,
        source: { kind: 'user' },
    });
    // 按宿主保证跨边界不变的 Message.id 登记 QQ 入站，出站据此认领回合归属
    //（不在 source 上写非契约字段，也不在 SessionRecord 上抢标记）。
    inputs?.register(String(message.id));
    // 插话模式且任务运行中 → steer 补充到当前任务；否则 followup 开新任务。
    // 中转目标处于「跨对话 AI 审查」模式时，总是优先插话，不受全局 queue 配置限制。
    const crossReviewRelay = manager.isCrossReviewRelay?.(scope, peerId) === true;
    const interject = record.agent.status === 'running'
        && (config.messageHandlingMode === 'interrupt' || crossReviewRelay);
    if (interject) {
        record.agent.steer(message);
        logger.info(`→ steer sent: key=${scope}:${peerId}`);
        return true; // fire-and-forget：宿主在下一步边界消费
    }
    record.agent.followup(message);
    logger.info(`→ followup sent: key=${scope}:${peerId}`);
    // 等待 turn 收敛；排队模式下这也是并发守卫释放锁的时机
    if (wait) {
        try {
            await record.agent.whenIdle();
        }
        catch (err) {
            logger.warn(`whenIdle rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return true;
}
// ══════════════════════════════════════════════════════════════
// Body Assembly（5 层组装）
// ══════════════════════════════════════════════════════════════
/**
 * 组装 agentBody — AI 实际看到的完整上下文
 */
function assembleAgentBody(msg, state, scope, logger) {
    const isGroup = scope === 'group';
    const wasMentioned = state.mention?.wasMentioned ?? false;
    const userContent = buildUserContent(msg, state, logger);
    if (isEmptyMessage(userContent, msg.attachments, isGroup, wasMentioned))
        return null;
    const quotePart = buildQuotePart(state.quote);
    const userMessage = buildUserMessage(userContent, quotePart, msg.senderId, msg.senderName, isGroup, wasMentioned);
    const dynamicCtx = buildDynamicCtx(msg, state);
    const base = dynamicCtx ? `${dynamicCtx}${userMessage}` : userMessage;
    const agentBody = buildAgentBody(base, state.history, isGroup, wasMentioned);
    return agentBody;
}
/**
 * 判断消息是否为空：无文本/语音/附件，且非群聊 @。
 * 群聊被 @ 视为有效触发信号，即使内容为空也保留给 agent。
 */
function isEmptyMessage(userContent, attachments, isGroup, wasMentioned) {
    if (userContent)
        return false;
    if (attachments && attachments.length > 0)
        return false;
    if (isGroup && wasMentioned)
        return false;
    return true;
}
/**
 * Layer 1: 用户文本内容 + 语音转录 + 附件类型标签（媒体路径由 buildDynamicCtx 提供）
 */
function buildUserContent(msg, state, logger) {
    const parts = [];
    const text = (msg.content ?? '').trim();
    if (text) {
        parts.push(text);
    }
    const voiceTexts = extractVoiceTexts(msg.attachments, state.processedAttachments, logger);
    if (voiceTexts.length > 0) {
        for (const vt of voiceTexts) {
            const durationTag = vt.duration ? ` (${vt.duration}s)` : '';
            parts.push(`[Voice message${durationTag}] ${vt.text}`);
        }
    }
    // 附件类型标签（媒体路径由 buildDynamicCtx 提供，这里只提示「带了什么」）
    const attachmentTags = buildAttachmentTags(msg.attachments);
    if (attachmentTags) {
        parts.push(attachmentTags);
    }
    return parts.join('\n');
}
/**
 * Layer 2: 引用消息块
 */
function buildQuotePart(quote) {
    const text = quote?.text || quote?.entry?.content;
    if (!text && !quote?.refKey)
        return '';
    const quoteText = text || '[引用了一条消息，但原文不可用]';
    return `[Quoted message begins]\n${quoteText}\n[Quoted message ends]\n[Current message]\n`;
}
/** 递归提取 msg_elements 中携带的被引消息文本 / 附件类型 */
function extractElementsText(elements) {
    if (!Array.isArray(elements))
        return '';
    const parts = [];
    for (const el of elements) {
        if (!el || typeof el !== 'object')
            continue;
        if (typeof el.content === 'string' && el.content.trim())
            parts.push(el.content.trim());
        if (Array.isArray(el.attachments)) {
            for (const att of el.attachments) {
                if (!att || typeof att !== 'object')
                    continue;
                const ct = String(att.content_type ?? att.contentType ?? '').toLowerCase();
                if (ct === 'image' || ct.startsWith('image/'))
                    parts.push('[图片]');
                else if (ct === 'video' || ct.startsWith('video/'))
                    parts.push('[视频]');
                else if (ct === 'voice' || ct.startsWith('audio/'))
                    parts.push(att.asr_refer_text ? `[语音] ${att.asr_refer_text}` : '[语音]');
                else
                    parts.push(att.filename ? `[文件: ${att.filename}]` : '[文件]');
            }
        }
        if (Array.isArray(el.msg_elements)) {
            const nested = extractElementsText(el.msg_elements);
            if (nested)
                parts.push(nested);
        }
    }
    return parts.join('\n');
}
/** 从 message_scene.ext（key=value 字符串数组）找 ref_msg_idx */
function extractRefKey(msg) {
    const existing = msg?.refMsgIdx;
    if (typeof existing === 'string' && existing)
        return existing;
    const raw = msg?.raw;
    const rawRef = raw?.ref_msg_idx;
    if (typeof rawRef === 'string' && rawRef)
        return rawRef;
    const ext = Array.isArray(msg?.messageScene?.ext)
        ? msg.messageScene.ext
        : (Array.isArray(raw?.message_scene?.ext) ? raw.message_scene.ext : []);
    for (const entry of ext) {
        if (typeof entry !== 'string')
            continue;
        const eq = entry.indexOf('=');
        if (eq < 0)
            continue;
        const key = entry.slice(0, eq).trim();
        const value = entry.slice(eq + 1).trim();
        if (value && (key === 'ref_msg_idx' || key === 'refMsgIdx'))
            return value;
    }
    return undefined;
}
/**
 * 补齐引用信息。QQ 私聊引用可能只在事件里给引用索引（ref_msg_idx），
 * SDK quoteRef 查不到缓存且 msg_elements 为空时会丢弃；这里优先从原始
 * msg_elements 还原原文，拿不到原文时至少保留「有引用」这一事实。
 */
function ensureQuoteFallback(msg, state) {
    if (!state)
        return;
    const quote = state.quote;
    const existingText = typeof quote?.text === 'string' ? quote.text.trim() : '';
    const existingEntryText = typeof quote?.entry?.content === 'string' ? quote.entry.content.trim() : '';
    const hasRealText = (existingText && existingText !== '[empty message]') || existingEntryText;
    if (hasRealText)
        return;
    const refKey = quote?.refKey ?? extractRefKey(msg) ?? msg?.raw?.message_reference?.message_id;
    const elements = Array.isArray(msg.msgElements)
        ? msg.msgElements
        : (Array.isArray(msg?.raw?.msg_elements) ? msg.raw.msg_elements : []);
    const msgType = msg?.msgType ?? msg?.raw?.message_type;
    const isQuoteMessage = msgType === 103 || !!refKey || elements.some(el => el && typeof el === 'object' && el.msg_idx);
    if (!isQuoteMessage)
        return;
    const elementsText = extractElementsText(elements).trim();
    if (elementsText) {
        state.quote = {
            ...(quote ?? {}),
            refKey,
            source: quote?.source && quote.source !== 'none' ? quote.source : 'msg_elements',
            text: elementsText,
        };
    }
    else if (refKey || quote) {
        state.quote = { ...(quote ?? {}), refKey, source: quote?.source ?? 'none', text: '[引用了一条消息，但原文不可用]' };
    }
}
/**
 * Layer 3: 带发送者标签的用户消息
 */
function buildUserMessage(userContent, quotePart, senderId, senderName, isGroup, wasMentioned) {
    if (!isGroup) {
        return `${quotePart}${userContent}`;
    }
    const mentionTag = wasMentioned ? ' (@you)' : '';
    const displayName = senderName ?? shortSenderId(senderId);
    const senderTag = `[${displayName} (${senderId})]`;
    return `${quotePart}${senderTag} ${userContent}${mentionTag}`;
}
/**
 * Layer 4: 媒体元数据上下文（图片/视频/文件本地路径 + 语音 ASR + 引用附件）
 */
function buildDynamicCtx(msg, state) {
    const lines = [];
    if (msg.attachments && msg.attachments.length > 0) {
        const downloadedByFilename = new Map((state.downloadedFiles ?? []).map(d => [d.filename, d]));
        const voices = [];
        // 一次遍历归类 + 生成媒体行
        for (const att of msg.attachments) {
            const kind = classifyContentType(att.content_type);
            if (kind === 'voice') {
                voices.push(att);
                continue;
            }
            const d = downloadedByFilename.get(att.filename);
            lines.push(`- ${renderMediaLine(kind, att.filename, d?.localPath, att.url, att.size)}`);
        }
        // 语音：有 ASR 文本才带文本，否则只带链接（纯文本模型无法消费音频）
        if (voices.length > 0) {
            const asrTexts = voices.map(a => a.asr_refer_text).filter(Boolean);
            if (asrTexts.length > 0) {
                lines.push(`- ASR: ${asrTexts.join(' | ')}`);
            }
            else {
                const urls = voices.map(a => a.url).filter(Boolean);
                if (urls.length > 0)
                    lines.push(`- Voice: ${urls.join(', ')}`);
            }
        }
    }
    // 引用消息的附件（独立于当前消息媒体，不受上一步为空影响）
    const quoteAttachments = state.quote?.attachments;
    if (quoteAttachments && quoteAttachments.length > 0) {
        const downloadedQuote = new Map((state.downloadedQuoteFiles ?? []).map(d => [d.filename, d]));
        lines.push('[Reference attachments]');
        for (const qa of quoteAttachments) {
            const kind = classifyContentType(qa.contentType);
            const d = downloadedQuote.get(qa.filename ?? '');
            if (kind === 'voice') {
                if (qa.asrText)
                    lines.push(`  - Voice: ${qa.asrText}`);
                continue;
            }
            lines.push(`  - ${renderMediaLine(kind, qa.filename, d?.localPath, qa.url, undefined)}`);
        }
    }
    return lines.length > 0 ? lines.join('\n') + '\n\n' : '';
}
/**
 * 渲染单个媒体附件（image/video/file）的上下文行内容，不含列表前缀。
 * 当前消息与引用消息共用，保证附件格式统一。语音不在此处理（见 buildDynamicCtx）。
 */
function renderMediaLine(kind, filename, localPath, url, size) {
    switch (kind) {
        case 'image':
            return localPath
                ? `Image: ${localPath}`
                : `Image: ${url ?? filename ?? 'image'}`;
        case 'video':
            return localPath
                ? `Video: ${localPath}`
                : `Video: ${filename ?? 'video'} (download failed)`;
        case 'file':
            return localPath
                ? `File: ${localPath}`
                : `File: ${filename ?? 'file'} (${formatFileSize(size ?? 0)})`;
    }
}
/**
 * Layer 5: 最终 agentBody 拼合
 */
function buildAgentBody(base, history, isGroup, wasMentioned) {
    if (!isGroup || !wasMentioned || !history || history.length === 0) {
        return base;
    }
    const historyLines = history.map(h => {
        const name = h.senderName ?? shortSenderId(h.senderId);
        return `[${name} (${h.senderId})] ${h.content}`;
    });
    return [
        '[Chat history begins]',
        ...historyLines,
        '',
        '[Chat history ends]',
        '[Current message]',
        base,
    ].join('\n');
}
function extractVoiceTexts(attachments, processed, _logger) {
    const results = [];
    if (processed) {
        for (const pa of processed) {
            if (pa.type === 'voice' && pa.voiceText) {
                results.push({
                    text: pa.voiceText,
                    duration: pa.duration,
                    source: pa.voiceSource ?? 'stt',
                });
            }
        }
    }
    if (results.length === 0 && attachments) {
        for (const att of attachments) {
            if (isVoiceContentType(att.content_type) && att.asr_refer_text) {
                results.push({
                    text: att.asr_refer_text.trim(),
                    source: 'asr',
                });
            }
        }
    }
    return results;
}
/**
 * 附件类型标签（Layer 1 用户消息主体里的轻量提示）。
 * 只标注「带了什么类型的附件」，去重；媒体本地路径在 buildDynamicCtx 提供。
 */
function buildAttachmentTags(attachments) {
    if (!attachments || attachments.length === 0)
        return '';
    const labels = {
        image: '[图片]',
        video: '[视频]',
        file: '[文件]',
    };
    const seen = new Set();
    const tags = [];
    for (const att of attachments) {
        const kind = classifyContentType(att.content_type);
        if (kind === 'voice' || seen.has(kind))
            continue;
        seen.add(kind);
        const label = labels[kind];
        if (label)
            tags.push(label);
    }
    return tags.join(' ');
}
function formatFileSize(bytes) {
    if (bytes < 1024)
        return `${bytes}B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
/** 发送者短标识长度（openid 前 N 位，无昵称时兜底） */
const SENDER_SHORT_ID_LEN = 8;
/** 无昵称时用 openid 前 N 位作为匿名标识 */
function shortSenderId(senderId) {
    return senderId.slice(0, SENDER_SHORT_ID_LEN);
}
//# sourceMappingURL=inbound.js.map
