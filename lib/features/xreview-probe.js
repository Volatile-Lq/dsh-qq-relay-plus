import { randomUUID } from 'node:crypto';
import { encodeButtonData } from './button-utils.js';

const PROBE_TTL_MS = 10 * 60 * 1000;

function probeKeyboard(nonce) {
    const allow = {
        id: 'xrevprobe-allow',
        render_data: { label: '允许一次', visited_label: '已允许', style: 1 },
        action: {
            type: 1,
            permission: { type: 2 },
            click_limit: 1,
            data: encodeButtonData({ t: 'xrevprobe', n: nonce, d: 'allow' }),
        },
        group_id: 'xrevprobe',
    };
    const deny = {
        id: 'xrevprobe-deny',
        render_data: { label: '拒绝', visited_label: '已拒绝', style: 0 },
        action: {
            type: 1,
            permission: { type: 2 },
            click_limit: 1,
            data: encodeButtonData({ t: 'xrevprobe', n: nonce, d: 'deny' }),
        },
        group_id: 'xrevprobe',
    };
    return { content: { rows: [{ buttons: [allow, deny] }] } };
}

function probeText(nonce) {
    return [
        '**跨对话审批 · 测试卡片**',
        '测试，不会执行任何操作。',
        '',
        '来源：电气论文 · bash',
        '```pwsh',
        'python -m pip install --user openpyxl',
        '```',
        '要求：把 Excel 表格导出为论文配图',
        'AI（中风险）：联网并写入用户级 Python 环境。',
        `编号 #${nonce} · 10 分钟内有效，超时拒绝`,
    ].join('\n');
}

/**
 * 跨对话审批卡片的最小通路测试：发一张带按钮的 Markdown 卡片，
 * 点击后仅回一条测试回执，不接入真实审批、不执行任何动作。
 */
export class CrossReviewProbe {
    pending = new Map();
    manager;
    sender;
    config;
    logger;
    constructor(manager, sender, config, logger) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
    }
    async sendProbeCard(cmdCtx) {
        if (cmdCtx.message.kind !== 'c2c' || !cmdCtx.message.senderId) {
            return '请在私聊中使用 /xreview-test。';
        }
        await this.sendProbeCardForUser(cmdCtx.bot, cmdCtx.replyTarget, cmdCtx.message.senderId);
        return { kind: 'noop' };
    }
    async sendProbeCardForUser(bot, replyTarget, userOpenid) {
        const nonce = randomUUID().slice(0, 8).toUpperCase();
        const timer = setTimeout(() => { this.pending.delete(nonce); }, PROBE_TTL_MS);
        timer.unref?.();
        this.pending.set(nonce, {
            userOpenid,
            createdAt: Date.now(),
            timer,
        });
        await bot.sendMarkdown(replyTarget, probeText(nonce), { keyboard: probeKeyboard(nonce) });
        this.logger?.info?.(`im-qqbot: xreview probe card sent nonce=${nonce} to=${userOpenid}`);
    }
    async handleInteraction(event) {
        try {
            if (event.scene !== 'c2c' || !event.user_openid)
                return false;
            const raw = event.data?.resolved?.button_data;
            if (!raw)
                return false;
            let button;
            try {
                button = JSON.parse(raw);
            }
            catch {
                return false;
            }
            if (!button || button.t !== 'xrevprobe' || typeof button.n !== 'string')
                return false;
            const entry = this.pending.get(button.n);
            if (!entry)
                return false;
            if (entry.userOpenid !== event.user_openid)
                return false;
            this.pending.delete(button.n);
            clearTimeout(entry.timer);
            const label = button.d === 'allow' ? '允许一次' : button.d === 'deny' ? '拒绝' : '未知动作';
            const reply = [
                `**测试回执**：你点击了「${label}」`,
                `编号 #${button.n} · 未执行任何操作`,
            ].join('\n');
            await this.sender.sendMarkdown({ scope: 'c2c', targetId: event.user_openid }, reply).catch((err) => {
                this.logger?.warn?.(`im-qqbot: xreview probe reply failed: ${err instanceof Error ? err.message : String(err)}`);
            });
            this.logger?.info?.(`im-qqbot: xreview probe clicked nonce=${button.n} decision=${String(button.d)}`);
            return true;
        }
        catch (err) {
            this.logger?.warn?.(`im-qqbot: xreview probe interaction failed: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }
}
