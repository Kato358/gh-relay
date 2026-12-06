// The display face carries the headline only; everything else uses the system
// CJK and native monospace stacks. The subset woff2 is inlined at build time:
// the page makes zero third-party font requests, which is the point in
// mainland China.

import displayWoff2 from '../assets/display.woff2';

const FONT_CSS = `@font-face{font-family:"Headline";src:url(data:font/woff2;base64,${displayWoff2}) format("woff2");font-weight:700;font-style:normal;font-display:swap}:root{--display:"Headline","Alibaba PuHuiTi","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei","Noto Sans SC",sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}`;

/** @returns {string} */
export function displayFontCss() {
  return FONT_CSS;
}
