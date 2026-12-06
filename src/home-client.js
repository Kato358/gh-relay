(function () {
  var form = document.getElementById('tool');
  if (!form) return;
  var source = document.getElementById('source');
  var resultText = document.getElementById('result-text');
  var copyButton = document.getElementById('copy');
  var copyCommand = document.getElementById('copy-command');
  var commandOut = document.getElementById('command');
  var errorOut = document.getElementById('error');
  var copiedOut = document.getElementById('copied');
  var origin = location.origin;
  var prefix = origin + '/';
  var mode = 'curl';
  var current = null;
  var copyTimers = new WeakMap();
  var reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  var DEFAULT_HOSTS = [
    'github.com', 'api.github.com', 'raw.githubusercontent.com',
    'gist.githubusercontent.com', 'gist.github.com', 'codeload.github.com',
    'media.githubusercontent.com', 'release-assets.githubusercontent.com',
    'objects.githubusercontent.com', 'github-releases.githubusercontent.com',
    'github.githubassets.com',
  ];
  var dataHosts = (form.getAttribute('data-hosts') || '').split(',').filter(Boolean);
  var HOSTS = dataHosts.length ? dataHosts : DEFAULT_HOSTS;
  var PREFIX_HOSTS = {
    gh: 'github.com',
    raw: 'raw.githubusercontent.com',
    api: 'api.github.com',
    lfs: 'media.githubusercontent.com',
  };
  var SAFE_SHELL = /^[A-Za-z0-9_./:@%-]+$/;

  function shellQuote(arg) {
    if (SAFE_SHELL.test(arg)) return arg;
    return "'" + arg.replace(/'/g, "'\\''") + "'";
  }

  function parse(raw) {
    var text = String(raw || '').trim();
    if (!text) return { ok: false, reason: 'empty' };
    if (text.length > 4096) return { ok: false, reason: 'too-long' };
    var pfx = text.match(/^\/(gh|raw|api|lfs)\/(?=\S)/i);
    if (pfx) {
      text = 'https://' + PREFIX_HOSTS[pfx[1].toLowerCase()] + '/' + text.slice(pfx[0].length);
    } else {
      text = text.replace(/^(?:https?):\/+/i, 'https://');
      if (!/^https:\/\//i.test(text)) text = 'https://' + text.replace(/^\/+/, '');
    }
    var url;
    try { url = new URL(text); } catch (e) { return { ok: false, reason: 'bad-url' }; }
    if (url.protocol !== 'https:') return { ok: false, reason: 'insecure' };
    if (url.username || url.password) return { ok: false, reason: 'userinfo' };
    if (url.port) return { ok: false, reason: 'bad-port' };
    var host = url.hostname.toLowerCase();
    if (HOSTS.indexOf(host) === -1) return { ok: false, reason: 'unsupported-host' };
    if (!url.pathname || url.pathname === '/') return { ok: false, reason: 'missing-path' };
    url.hash = '';
    return { ok: true, href: url.href, host: host };
  }

  function command(nextMode, href) {
    if (nextMode === 'git') {
      var u = new URL(href);
      if (u.hostname.toLowerCase() !== 'github.com') return null;
      var segs = u.pathname.split('/').filter(Boolean);
      if (segs.length < 2) return null;
      var repo = segs[0] + '/' + segs[1].replace(/\.git$/, '') + '.git';
      return 'git clone ' + shellQuote(prefix + 'https://github.com/' + repo);
    }
    if (nextMode === 'wget') return 'wget ' + shellQuote(prefix + href);
    return 'curl -L -O ' + shellQuote(prefix + href);
  }

  function hostOnly() {
    return location.host + '/';
  }

  function paint(href) {
    var host = document.createElement('span');
    host.className = 'prefix';
    host.textContent = hostOnly();
    var rest = document.createElement('span');
    rest.className = 'rest';
    rest.textContent = href;
    resultText.textContent = '';
    resultText.appendChild(host);
    resultText.appendChild(rest);
    if (!reduceMotion) host.classList.add('flash');
  }

  function clear() {
    current = null;
    resultText.textContent = '';
    var empty = document.createElement('span');
    empty.className = 'result-empty';
    empty.textContent = '粘贴后这里显示可以直接下载的地址。';
    resultText.appendChild(empty);
    copyButton.hidden = true;
    commandOut.textContent = '';
    var hint = document.createElement('span');
    hint.className = 'placeholder';
    hint.textContent = '粘贴地址后这里显示命令。';
    commandOut.appendChild(hint);
    copyCommand.hidden = true;
  }

  var MESSAGES = {
    empty: '粘贴一个 GitHub 链接。',
    'too-long': '地址超过 4096 个字符。',
    'bad-url': '这个地址无法解析。检查域名拼写，或补上 https://。',
    'missing-path': '请粘贴完整的文件或仓库路径，而不仅是域名。',
    'unsupported-host': '这个主机不在支持范围内。',
    userinfo: '地址里不能包含用户名或密码。',
    insecure: '只支持 https 地址。',
    'bad-port': '地址里不能指定端口。',
  };

  function update() {
    var parsed = parse(source.value);
    if (!parsed.ok) {
      if (source.value.trim()) {
        errorOut.textContent = MESSAGES[parsed.reason] || MESSAGES['bad-url'];
        errorOut.hidden = false;
      } else {
        errorOut.hidden = true;
      }
      clear();
      return;
    }
    errorOut.hidden = true;
    current = parsed.href;
    paint(current);
    copyButton.hidden = false;
    paintCommand();
  }

  function paintCommand() {
    if (!current) { commandOut.textContent = ''; return; }
    var text = command(mode, current);
    commandOut.textContent = '';
    if (!text) {
      var note = document.createElement('span');
      note.className = 'placeholder';
      note.textContent = 'git clone 仅适用于 github.com 仓库地址。';
      commandOut.appendChild(note);
      copyCommand.hidden = true;
      return;
    }
    var marker = prefix;
    var cut = text.indexOf(marker);
    copyCommand.hidden = false;
    if (cut === -1) { commandOut.textContent = text; return; }
    var head = document.createElement('span');
    head.textContent = text.slice(0, cut);
    var badge = document.createElement('span');
    badge.className = 'prefix';
    badge.textContent = marker;
    var tail = document.createElement('span');
    tail.textContent = text.slice(cut + marker.length);
    commandOut.appendChild(head);
    commandOut.appendChild(badge);
    commandOut.appendChild(tail);
  }

  function setMode(next) {
    mode = next;
    var tabs = form.querySelectorAll('[data-command]');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].setAttribute('aria-pressed', tabs[i].getAttribute('data-command') === next ? 'true' : 'false');
    }
    if (current) paintCommand();
  }

  function flashLabel(button, label) {
    if (button.getAttribute('data-label') === null) {
      button.setAttribute('data-label', button.textContent);
      var aria = button.getAttribute('aria-label');
      if (aria) button.setAttribute('data-aria', aria);
    }
    button.textContent = label;
    var stored = button.getAttribute('data-aria');
    if (stored) button.setAttribute('aria-label', label + stored.slice(2));
    button.setAttribute('data-done', 'true');
    copiedOut.textContent = label;
    clearTimeout(copyTimers.get(button));
    copyTimers.set(button, setTimeout(function () {
      button.textContent = button.getAttribute('data-label');
      if (stored) button.setAttribute('aria-label', stored);
      button.removeAttribute('data-done');
      copiedOut.textContent = '';
    }, 1600));
  }

  function copyText(text, button, label) {
    if (!text) return;
    var done = function () { flashLabel(button, label); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallback(text, done); });
    } else {
      fallback(text, done);
    }
  }

  function fallback(text, done) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); done(); } catch (e) {}
    document.body.removeChild(area);
  }

  source.addEventListener('input', update);
  source.addEventListener('paste', function () { setTimeout(update, 0); });
  form.addEventListener('submit', function (e) {
    var parsed = parse(source.value);
    if (!parsed.ok) {
      e.preventDefault();
      errorOut.textContent = MESSAGES[parsed.reason] || MESSAGES['bad-url'];
      errorOut.hidden = false;
      source.focus();
    }
  });
  copyButton.addEventListener('click', function () {
    if (!current) return;
    copyText(prefix + current, copyButton, '已复制');
  });
  copyCommand.addEventListener('click', function () {
    if (!current) return;
    var text = command(mode, current);
    if (text) copyText(text, copyCommand, '已复制');
  });
  form.querySelectorAll('[data-command]').forEach(function (tab) {
    tab.addEventListener('click', function () { setMode(tab.getAttribute('data-command')); });
  });

  update();
})();
