/** /xreview-test — 发送跨对话审批测试卡片（不会执行任何操作） */
export function xreviewProbeCommand({ manager }) {
    return {
        name: 'xreview-test',
        category: 'qqbot',
        scope: 'all',
        description: '发送跨对话审批测试卡片（不执行任何操作）',
        usage: [
            '/xreview-test',
            '',
            '仅私聊可用。发送一张带「允许一次 / 拒绝」按钮的测试卡片，',
            '点击按钮后返回测试回执，用于验证卡片与按钮回调通道。',
        ].join('\n'),
        handler: async (cmdCtx) => {
            const probe = manager.crossReviewProbe;
            if (!probe)
                return '测试模块尚未加载（xreview probe unavailable）。';
            try {
                return await probe.sendProbeCard(cmdCtx);
            }
            catch (err) {
                return `测试卡片发送失败：${err instanceof Error ? err.message : String(err)}`;
            }
        },
    };
}
