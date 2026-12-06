/**
 * The homepage: one tool, no chrome.
 *
 * - Warm paper ground with marker-yellow highlighter accent (#ffd43b).
 * - Routing dots mirror the Worker's X-Proxy-Rule classes.
 * - No-JS contract: real GET form (`name="q"`) answered with 301 at `/?q=…`.
 */

import { displayFontCss } from './font.js';
import homeCss from './home.css';
import clientScript from './home-client.js?raw';

export const HTML_HEAD = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fffdf6">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#14120d">
<meta name="description" content="GitHub 文件中转：release、raw、archive、gist、API 与只读 git clone。">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<title>GitHub 文件中转</title>`;

export const HTML_TAIL = `</body>
</html>`;

const STYLE_BLOCK = `<style>${homeCss}${displayFontCss()}</style>`;

/** Match a host-table pattern to the X-Proxy-Rule class the Worker would emit. */
function ruleOf(pattern) {
  if (/info\/lfs/.test(pattern)) return 'lfs';
  if (/\.git$/.test(pattern)) return 'git';
  if (/releases\/download|archive\//.test(pattern)) return 'immutable';
  if (/raw\.|codeload\./.test(pattern)) return 'refresh';
  if (/api\./.test(pattern)) return 'api';
  return 'standard';
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

export function bodyMarkup(copy) {
  const [line1, line2] = copy.headline;
  const rows = copy.hostTable
    .map(
      ([pattern, note]) =>
        `<div class="row"><dt><i class="dot dot--${ruleOf(pattern)}" aria-hidden="true"></i>${escapeHtml(pattern)}</dt><dd>${escapeHtml(note)}</dd></div>`,
    )
    .join('\n        ');
  const prefixRows = (copy.prefixTable || [])
    .map(
      ([pattern, note]) =>
        `<div class="row"><dt>${escapeHtml(pattern)}</dt><dd>${escapeHtml(note)}</dd></div>`,
    )
    .join('\n        ');
  const varRows = (copy.variables || [])
    .map(
      ([name, note]) =>
        `<div class="row"><dt>${escapeHtml(name)}</dt><dd>${escapeHtml(note)}</dd></div>`,
    )
    .join('\n        ');
  const hostsAttr = escapeHtml((copy.hosts || []).join(','));
  const prefill = escapeHtml(copy.prefill || '');

  return `
<a class="skip" href="#tool">跳到中转工具</a>
<main class="page">
  <header class="masthead">
    <span class="wordmark">${escapeHtml(copy.wordmark)}</span>
    <span class="status${copy.rateLimit ? ' status--on' : ''}">${escapeHtml(copy.rateLimit ? '限流已启用' : '限流未启用')}</span>
  </header>

  <section class="hero">
    <h1 class="headline"><span class="l1">${escapeHtml(line1)}</span><span class="hl">${escapeHtml(line2)}</span></h1>
    <p class="lead">${escapeHtml(copy.lead)}</p>

    <form class="tool" method="get" action="/" id="tool" data-hosts="${hostsAttr}" tabindex="-1">
      <div class="field">
        <label class="field-label" for="source">GitHub 地址</label>
        <div class="input-shell">
          <input id="source" name="q" type="text" value="${prefill}" inputmode="url" spellcheck="false"
                 autocomplete="off" autocapitalize="off"
                 placeholder="https://github.com/owner/repo/releases/download/v1.2.0/app.zip">
          <button class="ghost-button" type="submit">中转</button>
        </div>
      </div>

      <div class="result">
        <div class="result-label">
          <span>可访问地址</span>
        </div>
        <output class="result-box" id="result" for="source">
          <span class="result-text" id="result-text" aria-live="polite">
            <span class="result-empty">粘贴后这里显示可以直接下载的地址。</span>
          </span>
          <button class="ghost-button" type="button" id="copy" aria-label="复制可访问地址" hidden>复制</button>
        </output>
        <p class="error" id="error" role="alert" hidden></p>
        <p class="sr-only" id="copied" aria-live="polite"></p>
      </div>

      <div class="commands">
        <div class="tabs" role="group" aria-label="命令格式">
          <button aria-pressed="true" data-command="curl" type="button">curl</button>
          <button aria-pressed="false" data-command="wget" type="button">wget</button>
          <button aria-pressed="false" data-command="git" type="button">git clone</button>
        </div>
        <div class="command">
          <code id="command"><span class="placeholder">粘贴地址后这里显示命令。</span></code>
          <button class="ghost-button" type="button" id="copy-command" aria-label="复制命令" hidden>复制</button>
        </div>
      </div>
    </form>
  </section>

  <section class="support" aria-labelledby="support-title">
    <h2 id="support-title">支持的地址</h2>
    <p class="hint">左边是你粘贴的地址，右边是代理对它的处理。圆点对应缓存行为。</p>
    <p class="legend">
      <span><i class="dot dot--immutable" aria-hidden="true"></i>缓存一年</span>
      <span><i class="dot dot--refresh" aria-hidden="true"></i>60 秒重验</span>
      <span><i class="dot dot--standard" aria-hidden="true"></i>常规透传</span>
      <span><i class="dot dot--api" aria-hidden="true"></i>API 120 秒</span>
      <span><i class="dot dot--git" aria-hidden="true"></i>只读 git</span>
      <span><i class="dot dot--lfs" aria-hidden="true"></i>LFS</span>
    </p>
    <dl>
        ${rows}
    </dl>
  </section>

  <section class="support support--prefix" aria-labelledby="prefix-title">
    <h2 id="prefix-title">短写法</h2>
    <p class="hint">前缀指定主机，后面的路径原样拼上去。</p>
    <dl>
        ${prefixRows}
    </dl>
  </section>

  <section class="support support--vars" aria-labelledby="vars-title">
    <h2 id="vars-title">部署开关</h2>
    <p class="hint">以下变量都可选。</p>
    <dl>
        ${varRows}
    </dl>
  </section>
</main>`;
}

export function renderHomepage(copy) {
  return `${HTML_HEAD}
${STYLE_BLOCK}
</head>
<body>
${bodyMarkup(copy)}
<script>${clientScript}</script>
${HTML_TAIL}`;
}
