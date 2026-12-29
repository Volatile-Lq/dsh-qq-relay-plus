/**
 * DSH Markdown → QQ 官方 Markdown 子集的规范化。
 *
 * QQ 客户端实测可渲染：标题（#/##）、加粗/斜体/删除线、链接、图片、
 * 有序/无序/嵌套列表、引用、分割线、代码块、行内代码、GFM 表格。
 * 这里只做 QQ 解析器需要的规范化，不做内容降级：
 * - 表格原样保留；表格两侧必须有真正的空行，QQ 才会识别为表格卡片
 * - 三级及以下标题 → 加粗行（QQ 只支持两级标题）
 * - 列表缩进统一为 4 空格层级；列表块前后补空行以满足 QQ 的识别要求
 */

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HEADING_LINE = /^#{1,6}\s/;
const HORIZONTAL_RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const BLOCKQUOTE = /^\s*>/;
const ZERO_WIDTH_ONLY = /^[\s\u200B]+$/;

function isBlankLine(line) {
    return line === '' || line === '\u200B';
}

function cleanInline(text) {
    let s = String(text ?? '');
    s = s.replace(/<br\s*\/?>/gi, ' ');
    s = s.replace(/<\/?(?:details|summary)\b[^>]*>/gi, '');
    return s;
}

/** 拆一行表格；尊重 `\|` 转义与反引号代码片段内的 | */
function splitTableRow(line) {
    let s = String(line ?? '').trim();
    if (s.startsWith('|'))
        s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|'))
        s = s.slice(0, -1);
    const cells = [];
    let current = '';
    let codeRun = 0;
    for (let i = 0; i < s.length; i += 1) {
        const ch = s[i];
        if (ch === '\\' && s[i + 1] === '|') {
            current += '|';
            i += 1;
            continue;
        }
        if (ch === '`') {
            let run = 1;
            while (s[i + run] === '`')
                run += 1;
            if (codeRun === 0)
                codeRun = run;
            else if (codeRun === run)
                codeRun = 0;
            current += '`'.repeat(run);
            i += run - 1;
            continue;
        }
        if (ch === '|' && codeRun === 0) {
            cells.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    cells.push(current);
    return cells.map(cell => cell.trim());
}

function isTableSeparator(line) {
    const s = String(line ?? '').trim();
    if (!s.includes('|'))
        return false;
    const cells = splitTableRow(s);
    return cells.length > 0 && cells.every(cell => /^:?-{1,}:?$/.test(cell.trim()));
}

export function normalizeQQMarkdown(input) {
    if (typeof input !== 'string' || input.length === 0)
        return input;
    const lines = input.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let listStack = [];
    const resetList = () => { listStack = []; };
    const ensureBlank = () => {
        if (out.length > 0 && !isBlankLine(out[out.length - 1]))
            out.push('');
    };
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        // 围栏代码块：QQ 客户端支持渲染，原样保留（含语言标签）
        const fence = FENCE_OPEN.exec(line);
        if (fence) {
            const marker = fence[1];
            const fenceChar = marker[0];
            const fenceLen = marker.length;
            resetList();
            ensureBlank();
            out.push(line);
            i += 1;
            while (i < lines.length) {
                const close = FENCE_CLOSE.exec(lines[i]);
                out.push(lines[i]);
                i += 1;
                if (close && close[1][0] === fenceChar && close[1].length >= fenceLen)
                    break;
            }
            out.push('');
            continue;
        }
        // GFM 表格：原样保留（QQ 客户端原生渲染表格卡片）。
        // 注意：表格两侧必须是真正的空行（不能放零宽占位），否则 QQ 不会识别表格。
        if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            resetList();
            ensureBlank();
            while (i < lines.length) {
                const rowLine = lines[i];
                if (rowLine.trim() === '' || !rowLine.includes('|'))
                    break;
                if (FENCE_OPEN.test(rowLine))
                    break;
                out.push(rowLine);
                i += 1;
            }
            out.push('');
            continue;
        }
        if (line.trim() === '' || ZERO_WIDTH_ONLY.test(line)) {
            out.push('');
            i += 1;
            continue;
        }
        if (HORIZONTAL_RULE.test(line)) {
            resetList();
            ensureBlank();
            out.push('***');
            out.push('');
            i += 1;
            continue;
        }
        const item = LIST_ITEM.exec(line);
        if (item) {
            const rawIndent = item[1].replace(/\t/g, '    ').length;
            if (rawIndent === 0)
                listStack = [0];
            else if (listStack.length === 0)
                listStack = [rawIndent];
            else if (rawIndent > listStack[listStack.length - 1])
                listStack.push(rawIndent);
            else {
                while (listStack.length > 0 && listStack[listStack.length - 1] > rawIndent)
                    listStack.pop();
                if (listStack.length === 0)
                    listStack = [rawIndent];
                else if (listStack[listStack.length - 1] < rawIndent)
                    listStack.push(rawIndent);
            }
            const depth = Math.max(0, listStack.length - 1);
            let marker = item[2];
            marker = /^[-*+]$/.test(marker) ? '-' : marker.replace(/\)$/, '.');
            let content = item[3];
            content = content.replace(/^\[ \]\s+/, '☐ ').replace(/^\[[xX]\]\s+/, '☑ ');
            content = cleanInline(content);
            const prev = out[out.length - 1];
            if (depth === 0 && prev !== undefined && !isBlankLine(prev) && !LIST_LINE.test(prev) && !HEADING_LINE.test(prev) && prev !== '***')
                out.push('');
            out.push(`${'    '.repeat(depth)}${marker} ${content}`);
            i += 1;
            continue;
        }
        // 列表块后紧跟普通内容时补一个空行，避免被 QQ 吞进列表项
        if (out.length > 0 && LIST_LINE.test(out[out.length - 1] ?? ''))
            out.push('');
        resetList();
        const heading = HEADING.exec(line);
        if (heading) {
            ensureBlank();
            const level = heading[1].length;
            const text = cleanInline(heading[2].trim());
            if (level <= 2)
                out.push(`${'#'.repeat(level)} ${text}`);
            else
                out.push(`**${text}**`);
            i += 1;
            continue;
        }
        if (BLOCKQUOTE.test(line)) {
            out.push(cleanInline(line));
            i += 1;
            continue;
        }
        out.push(cleanInline(line));
        i += 1;
    }
    const final = [];
    for (const line of out) {
        if (isBlankLine(line) && final.length > 0 && isBlankLine(final[final.length - 1])) {
            if (final[final.length - 1] === '' && line === '\u200B')
                final[final.length - 1] = '\u200B';
            continue;
        }
        final.push(line);
    }
    while (final.length > 0 && isBlankLine(final[0]))
        final.shift();
    while (final.length > 0 && isBlankLine(final[final.length - 1]))
        final.pop();
    return final.join('\n');
}
