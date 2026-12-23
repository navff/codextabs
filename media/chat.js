// CodexTabs chat webview. Renders Codex app-server events as a chat transcript.
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const $ = (sel) => document.querySelector(sel);
  const messagesEl = $('#messages');
  const scroller = $('#scroller');
  const input = $('#input');
  const composer = $('#composer');
  const sendBtn = $('#send');
  const statusEl = $('#status');
  const statusText = $('#status-text');
  const requestsEl = $('#requests');
  const attachmentsEl = $('#attachments');
  const modelSel = $('#model');
  const effortSel = $('#effort');
  const modeSel = $('#mode');
  const contextEl = $('#context');

  const state = {
    threadId: undefined,
    cwd: undefined,
    busy: false,
    models: [],
    attachments: [],
    items: new Map(), // itemId -> { el, item, refresh }
    turns: new Map(), // turnId -> { el, startedAt }
    currentTurnEl: null,
    turnStartedAt: 0,
    retryText: '',
    auth: { signedIn: true },
  };

  // ------------------------------------------------------------------ helpers

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function basename(p) {
    return String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
  }

  function relPath(p) {
    if (!p) return '';
    const cwd = state.cwd;
    if (!cwd) return p;
    // Windows paths arrive as C:\x, C:/x or c:\x: compare them normalized.
    const norm = (x) => (/^[a-zA-Z]:[\\/]|\\/.test(x) ? x.replace(/\\/g, '/').toLowerCase() : x);
    const base = norm(cwd).replace(/\/+$/, '');
    const np = norm(p);
    if (np === base) return p;
    if (np.startsWith(base + '/')) return p.slice(base.length + 1);
    return p;
  }

  function fmtDuration(ms) {
    if (!ms || ms < 1000) return '';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    return m + 'm ' + (s % 60) + 's';
  }

  function nearBottom() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  }

  let stick = true;
  scroller.addEventListener('scroll', () => {
    stick = nearBottom();
  });
  function scrollDown(force) {
    if (force || stick) {
      requestAnimationFrame(() => {
        scroller.scrollTop = scroller.scrollHeight;
      });
    }
  }

  function post(msg) {
    vscode.postMessage(msg);
  }

  // ------------------------------------------------------------------ markdown

  const md = new marked.Marked({ gfm: true, breaks: false });
  md.use({
    renderer: {
      html(token) {
        return escapeHtml(token.text || token.raw || '');
      },
      code(token) {
        const lang = (token.lang || '').split(/\s/)[0];
        return (
          '<div class="code"><div class="code-head"><span>' +
          escapeHtml(lang || 'text') +
          '</span><button class="copy-btn" data-copy>Copy</button></div><pre><code>' +
          escapeHtml(token.text) +
          '</code></pre></div>'
        );
      },
      link(token) {
        const text = this.parser.parseInline(token.tokens);
        const href = String(token.href || '');
        if (/^\s*(javascript|data|vbscript):/i.test(href)) return text;
        return '<a data-href="' + escapeHtml(href) + '" title="' + escapeHtml(token.title || href) + '">' + text + '</a>';
      },
      image(token) {
        return '<a data-href="' + escapeHtml(token.href || '') + '">' + escapeHtml(token.text || token.href || 'image') + '</a>';
      },
    },
  });

  function renderMarkdown(target, text) {
    try {
      target.innerHTML = md.parse(text || '');
    } catch (e) {
      target.textContent = text || '';
    }
  }

  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t instanceof Element)) return;
    const copy = t.closest('[data-copy]');
    if (copy) {
      const code = copy.closest('.code')?.querySelector('code')?.textContent ?? copy.getAttribute('data-copy-text') ?? '';
      navigator.clipboard.writeText(code).then(() => {
        const old = copy.textContent;
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = old), 1200);
      });
      return;
    }
    const a = t.closest('[data-href]');
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('data-href') || '';
      if (/^https?:\/\//i.test(href)) post({ type: 'openLink', url: href });
      else if (href && !href.startsWith('#')) post({ type: 'openFile', path: href });
      return;
    }
    const f = t.closest('[data-file]');
    if (f) {
      e.preventDefault();
      e.stopPropagation();
      post({ type: 'openFile', path: f.getAttribute('data-file') });
      return;
    }
    const head = t.closest('.step-head');
    if (head) {
      const step = head.parentElement;
      if (step && !step.classList.contains('no-body')) step.classList.toggle('open');
    }
  });

  // ------------------------------------------------------------------ transcript structure

  function clearEmpty() {
    const empty = messagesEl.querySelector('.empty');
    if (empty) empty.remove();
  }

  function showEmpty() {
    if (messagesEl.children.length) return;
    const box = el('div', 'empty');
    const logo = document.body.getAttribute('data-logo');
    if (logo) {
      const img = el('img');
      img.src = logo;
      img.alt = '';
      box.appendChild(img);
    }
    box.appendChild(el('h2', '', 'What should Codex do?'));
    box.appendChild(el('p', '', 'Describe a task, ask a question or paste a screenshot. Codex works in your project folder and asks before risky actions.'));
    if (state.cwd) box.appendChild(el('div', 'cwd', state.cwd));
    messagesEl.appendChild(box);
  }

  function turnContainer(turnId) {
    if (turnId && state.turns.has(turnId)) return state.turns.get(turnId).el;
    if (!turnId && state.currentTurnEl) return state.currentTurnEl;
    clearEmpty();
    const t = el('div', 'turn');
    messagesEl.appendChild(t);
    if (turnId) state.turns.set(turnId, { el: t });
    state.currentTurnEl = t;
    return t;
  }

  // Server messages may embed whole HTML error pages (proxies, Cloudflare). Make them readable.
  function cleanText(raw) {
    let t = String(raw || '');
    t = t.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ');
    // A cut-off HTML page usually runs until ", url: …" — keep what follows it.
    t = t.replace(/<!doctype[^>]*>|<(html|head|style|script)\b[\s\S]*?(?=,\s*url:|$)/gi, ' [HTML page] ');
    t = t.replace(/<[^>]*>/g, ' ');
    t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    return t.replace(/\s+/g, ' ').replace(/(\s*\[HTML page\])+/g, ' [HTML page]').replace(/\s+([,.;:])/g, '$1').trim();
  }

  function httpStatus(text) {
    const m = /\bstatus (\d{3})(?: ([A-Z][A-Za-z ]{1,40}?))?(?=[:.,]|\s*\[|$)/.exec(text) || /\b(\d{3}) (Unauthorized|Forbidden|Not Found|Too Many Requests|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)\b/.exec(text);
    return m ? 'HTTP ' + m[1] + (m[2] ? ' ' + m[2].trim() : '') : '';
  }

  /** A one-line summary plus the full (cleaned) text for the details view. */
  function summarize(raw, fallback) {
    const text = cleanText(raw) || fallback || '';
    const status = httpStatus(text);
    if (/Falling back from WebSockets? to HTTPS/i.test(text)) {
      return { summary: 'Switched to HTTPS: the WebSocket connection was refused' + (status ? ' (' + status + ')' : '') + '. Codex keeps working.', details: text };
    }
    // "unexpected status 401 Unauthorized: Missing bearer…" -> "Missing bearer…" (+ the status in brackets)
    const body = text.replace(/^(?:[\w ]*?:\s*)?unexpected status \d{3}[A-Za-z ]*:?\s*/i, '');
    let head = body.split(/\s*(?:unexpected status|\[HTML page\]|,\s*url:)/i)[0];
    if (/\b401\b/.test(status)) head = 'Codex is not signed in or the sign-in expired' + (head ? ': ' + head.replace(/\.$/, '') : '') + '.';
    const sentence = /^(.{8,180}?[.!?])(\s|$)/.exec(head);
    head = sentence ? sentence[1] : head.length > 160 ? head.slice(0, 157).trimEnd() + '…' : head;
    head = head.replace(/[:,]\s*$/, '');
    if (status && !head.includes(status.slice(5, 8))) head += ' (' + status + ')';
    return { summary: head || fallback || 'Unknown error', details: text.length > head.length + 3 ? text : '' };
  }

  const seenNotices = new Set();

  /** Compact notice: icon + summary; details and an optional file link fold out on click. */
  function addNotice(summary, opts) {
    opts = opts || {};
    const key = (opts.cls || '') + '|' + summary;
    if (opts.dedupe !== false && seenNotices.has(key)) return;
    seenNotices.add(key);
    const n = el('div', 'notice' + (opts.cls ? ' ' + opts.cls : ''));
    const head = el('div', 'notice-head');
    if (opts.icon) head.appendChild(el('span', 'notice-icon', opts.icon));
    head.appendChild(el('span', 'notice-sum', summary));
    n.appendChild(head);
    for (const a of opts.actions || []) {
      const link = el('span', 'notice-more notice-action', a.label);
      link.addEventListener('click', (e) => {
        e.stopPropagation();
        a.onClick(n);
      });
      head.appendChild(link);
    }
    if (opts.details || opts.file) {
      head.appendChild(el('span', 'notice-more', 'Details'));
      head.classList.add('clickable');
      const body = el('div', 'notice-body');
      if (opts.details) body.appendChild(el('pre', '', opts.details));
      if (opts.file) {
        const link = el('span', 'file-link', opts.fileLabel || opts.file);
        link.setAttribute('data-file', opts.file);
        body.appendChild(link);
      }
      n.appendChild(body);
      head.addEventListener('click', () => n.classList.toggle('open'));
    }
    (opts.turnId || state.currentTurnEl ? turnContainer(opts.turnId) : messagesEl).appendChild(n);
    scrollDown();
  }

  /** "Don't show again" for warnings about specific config keys (saved in codexTabs.hiddenConfigWarnings). */
  function hideActions(text) {
    const keys = [...new Set([...String(text || '').matchAll(/`([A-Za-z_][\w-]*(?:\.[\w-]+)+)`/g)].map((m) => m[1]))];
    if (!keys.length) return [];
    return [{ label: "Don't show again", onClick: (node) => { post({ type: 'hideWarning', keys }); node.remove(); } }];
  }

  function addError(title, details, turnId) {
    const s = summarize(title, 'Something went wrong');
    const full = [s.details, cleanText(details)].filter(Boolean).join('\n\n');
    const card = el('div', 'error-card');
    card.appendChild(el('div', 'title', s.summary));
    if (/HTTP 401/.test(s.summary)) {
      const row = el('div', 'btn-row error-actions');
      row.appendChild(button('Sign in with ChatGPT', 'primary', () => post({ type: 'login', kind: 'chatgpt' })));
      row.appendChild(button('Use API key', '', () => post({ type: 'login', kind: 'apiKey' })));
      card.appendChild(row);
    }
    if (full && full !== s.summary) {
      if (full.length <= 200) {
        card.appendChild(el('div', 'details', full));
      } else {
        const more = el('div', 'notice-more clickable', 'Details');
        const body = el('pre', 'error-body', full);
        body.hidden = true;
        more.addEventListener('click', () => {
          body.hidden = !body.hidden;
          more.textContent = body.hidden ? 'Details' : 'Hide details';
        });
        card.append(more, body);
      }
    }
    (turnId || state.currentTurnEl ? turnContainer(turnId) : messagesEl).appendChild(card);
    scrollDown(true);
  }

  // A collapsible step in the timeline.
  function makeStep(container) {
    const step = el('div', 'step no-body');
    const head = el('div', 'step-head');
    const chev = el('span', 'chev', '▶');
    const title = el('span', 'title');
    const detail = el('span', 'detail');
    const meta = el('span', 'meta');
    head.append(chev, title, detail, meta);
    const body = el('div', 'step-body');
    step.append(head, body);
    container.appendChild(step);
    return { step, head, title, detail, meta, body };
  }

  function setStatus(step, status) {
    step.classList.remove('running', 'ok', 'fail', 'declined');
    const map = { inProgress: 'running', completed: 'ok', failed: 'fail', declined: 'declined' };
    step.classList.add(map[status] || 'ok');
  }

  function ioBox(rows) {
    const io = el('div', 'io');
    for (const [label, text] of rows) {
      if (text === undefined || text === null || text === '') continue;
      const row = el('div', 'io-row');
      row.appendChild(el('span', 'io-label', label));
      row.appendChild(el('pre', '', text));
      io.appendChild(row);
    }
    return io;
  }

  /** Split a POSIX-quoted command line (how Codex joins argv) into words. Returns null if it does not parse. */
  function shellSplit(line) {
    const words = [];
    let cur = '';
    let has = false;
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "'") {
        const end = line.indexOf("'", i + 1);
        if (end < 0) return null;
        cur += line.slice(i + 1, end);
        has = true;
        i = end + 1;
      } else if (ch === '"') {
        i++;
        while (i < line.length && line[i] !== '"') {
          if (line[i] === '\\' && i + 1 < line.length && '\\"$`\n'.includes(line[i + 1])) i++;
          cur += line[i++];
        }
        if (i >= line.length) return null;
        has = true;
        i++;
      } else if (ch === '\\' && i + 1 < line.length) {
        cur += line[i + 1];
        has = true;
        i += 2;
      } else if (/\s/.test(ch)) {
        if (has) words.push(cur);
        cur = '';
        has = false;
        i++;
      } else {
        cur += ch;
        has = true;
        i++;
      }
    }
    if (has) words.push(cur);
    return words;
  }

  /** The command the agent actually meant, without shell wrappers and environment preambles. */
  function cleanCommand(cmd) {
    const raw = Array.isArray(cmd) ? cmd.join(' ') : String(cmd || '').trim();
    const argv = Array.isArray(cmd) ? cmd.map(String) : shellSplit(raw);
    if (!argv || !argv.length) return raw;
    const exe = basename(argv[0]).toLowerCase().replace(/\.exe$/, '');
    let script = null;
    if (/^(ba|z|da)?sh$/.test(exe)) {
      const i = argv.findIndex((a, k) => k > 0 && /^-[a-z]*c$/.test(a));
      if (i > 0 && argv[i + 1] !== undefined) script = argv.slice(i + 1).join(' ');
    } else if (exe === 'powershell' || exe === 'pwsh') {
      const i = argv.findIndex((a, k) => k > 0 && /^-(c|command)$/i.test(a));
      if (i > 0 && argv[i + 1] !== undefined) script = argv.slice(i + 1).join(' ');
    } else if (exe === 'cmd') {
      const i = argv.findIndex((a, k) => k > 0 && /^\/[ck]$/i.test(a));
      if (i > 0) script = argv.slice(i + 1).join(' ');
    }
    if (script === null) return Array.isArray(cmd) ? raw : argv.length === 1 ? argv[0] : raw;
    // Drop `$env:NAME='x';` / `set NAME=x &&` / `export NAME=x;` preambles that are only noise in a summary.
    return script
      .replace(/^(\s*\$env:\w+\s*=\s*('[^']*'|"[^"]*"|[^;]*);)+\s*/i, '')
      .replace(/^(\s*set\s+"?\w+=[^&]*&&)+\s*/i, '')
      .replace(/^(\s*export\s+\w+=('[^']*'|"[^"]*"|\S*)\s*[;&]+)+\s*/, '')
      .trim();
  }

  /** Friendly title for common PowerShell commands, which Codex does not classify. */
  function guessAction(script) {
    const first = script.split(/\s*(?:;|\|\||&&|\|)\s*/)[0];
    // PowerShell/cmd words: quotes group, backslashes are literal (Windows paths).
    const words = [];
    first.replace(/'([^']*)'|"([^"]*)"|(\S+)/g, (_m, a, b, c) => {
      words.push(a !== undefined ? a : b !== undefined ? b : c);
      return '';
    });
    if (!words.length) return null;
    const verb = words[0].toLowerCase();
    const pathArg = () => {
      for (let i = 1; i < words.length; i++) {
        if (/^-(literalpath|path|filepath)$/i.test(words[i])) return words[i + 1];
      }
      return words.slice(1).find((w) => !w.startsWith('-') && !/^\/[a-z?]$/i.test(w) && !/^\d+$/.test(w));
    };
    if (/^(get-content|gc|cat|type)$/.test(verb)) {
      const p = pathArg();
      return p ? { title: 'Read', detail: relPath(p) } : null;
    }
    if (/^(get-childitem|gci|dir|ls)$/.test(verb)) {
      return { title: 'Listed', detail: relPath(pathArg() || '.') };
    }
    if (/^(select-string|sls|rg|findstr|grep)$/.test(verb)) {
      let pattern = null;
      for (let i = 1; i < words.length; i++) {
        if (/^-(pattern|e)$/i.test(words[i])) pattern = words[i + 1];
      }
      pattern = pattern || words.slice(1).find((w) => !w.startsWith('-'));
      return pattern ? { title: 'Searched', detail: '“' + pattern + '”' } : null;
    }
    return null;
  }

  function diffStats(change) {
    let add = 0;
    let del = 0;
    const lines = String(change.diff || '').split('\n');
    const kind = change.kind && change.kind.type;
    const unified = lines.some((l) => l.startsWith('@@'));
    if (!unified && kind === 'add') return { add: lines.filter((l) => l !== '').length, del: 0 };
    if (!unified && kind === 'delete') return { add: 0, del: lines.filter((l) => l !== '').length };
    for (const l of lines) {
      if (l.startsWith('+++') || l.startsWith('---')) continue;
      if (l.startsWith('+')) add++;
      else if (l.startsWith('-')) del++;
    }
    return { add, del };
  }

  function renderDiff(change) {
    const box = el('div', 'diff');
    const kind = change.kind && change.kind.type;
    const lines = String(change.diff || '').replace(/\n$/, '').split('\n');
    const unified = lines.some((l) => l.startsWith('@@'));
    for (const l of lines) {
      if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff --git') || l.startsWith('index ')) continue;
      let cls = '';
      let text = l;
      if (!unified && kind === 'add') {
        cls = 'add';
        text = '+' + l;
      } else if (!unified && kind === 'delete') {
        cls = 'del';
        text = '-' + l;
      } else if (l.startsWith('+')) cls = 'add';
      else if (l.startsWith('-')) cls = 'del';
      else if (l.startsWith('@@')) cls = 'hunk';
      box.appendChild(el('div', cls, text || ' '));
    }
    return box;
  }

  function fileLink(p) {
    const a = el('span', 'file-link', relPath(p));
    a.setAttribute('data-file', p);
    return a;
  }

  // ------------------------------------------------------------------ item renderers

  const ATTACH_START = '<attached_files>';
  const ATTACH_END = '</attached_files>';

  /** Files listed in our <attached_files> text block, or null for ordinary text. */
  function parseAttachmentBlock(text) {
    const t = String(text || '').trim();
    if (!t.startsWith(ATTACH_START) || !t.endsWith(ATTACH_END)) return null;
    const files = [];
    for (const line of t.split('\n')) {
      const m = /^- (.+?)(?: \(([^()]*)\))?: (.+)$/.exec(line.trim());
      if (m) files.push({ name: m[1], size: m[2], path: m[3] });
    }
    return files;
  }

  function userText(content) {
    return (content || [])
      .filter((c) => c.type === 'text' && !parseAttachmentBlock(c.text))
      .map((c) => c.text)
      .join('\n');
  }

  function fileIcon(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (/^(png|jpe?g|gif|webp|bmp|svg)$/.test(ext)) return '🖼';
    if (ext === 'pdf') return '📕';
    if (/^(xlsx?|csv|tsv|ods)$/.test(ext)) return '📊';
    if (/^(docx?|odt|rtf|md|txt)$/.test(ext)) return '📝';
    if (/^(zip|rar|7z|tar|gz|tgz)$/.test(ext)) return '🗜';
    if (/^(mp3|wav|m4a|ogg|flac)$/.test(ext)) return '🎵';
    return '📄';
  }

  function fmtBytes(n) {
    if (n === undefined || n === null) return '';
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i++;
    }
    return (v < 10 ? v.toFixed(1) : Math.round(v)) + ' ' + u[i];
  }


  const renderers = {
    userMessage(item, container) {
      const box = el('div', 'user-msg');
      const text = userText(item.content);
      if (text) box.appendChild(document.createTextNode(text));
      const files = [];
      for (const c of item.content || []) {
        if (c.type === 'text') files.push(...(parseAttachmentBlock(c.text) || []));
      }
      const extras = (item.content || []).filter((c) => c.type !== 'text');
      if (extras.length || files.length) {
        const chips = el('div', 'chips');
        for (const f of files) {
          const chip = el('span', 'chip file-chip', fileIcon(f.name) + ' ' + f.name + (f.size ? ' · ' + f.size : ''));
          chip.setAttribute('data-file', f.path);
          chip.title = f.path;
          chips.appendChild(chip);
        }
        for (const c of extras) {
          if (c.type === 'image' && c.url && c.url.startsWith('data:')) {
            const img = el('img', 'thumb');
            img.src = c.url;
            chips.appendChild(img);
          } else if (c.type === 'localImage' || c.type === 'image') {
            const chip = el('span', 'chip' + (c.path ? ' file-chip' : ''), '🖼 ' + basename(c.path || 'image'));
            if (c.path) {
              chip.setAttribute('data-file', c.path);
              chip.title = c.path;
            }
            chips.appendChild(chip);
          } else if (c.type === 'mention' || c.type === 'skill') {
            chips.appendChild(el('span', 'chip', '@' + c.name));
          }
        }
        box.appendChild(chips);
      }
      container.appendChild(box);
      return { el: box, refresh() {} };
    },

    agentMessage(item, container) {
      const box = el('div', 'agent-msg md');
      container.appendChild(box);
      const r = {
        el: box,
        text: item.text || '',
        refresh(it) {
          if (it && typeof it.text === 'string' && it.text.length >= r.text.length) r.text = it.text;
          renderMarkdown(box, r.text);
        },
      };
      r.refresh();
      return r;
    },

    reasoning(item, container) {
      const s = makeStep(container);
      s.step.classList.add('thinking');
      s.title.textContent = 'Thinking';
      const body = el('div', 'md');
      s.body.appendChild(body);
      const r = {
        el: s.step,
        summary: (item.summary || []).slice(),
        refresh(it, done) {
          if (it && Array.isArray(it.summary) && it.summary.join('').length >= r.summary.join('').length) r.summary = it.summary.slice();
          const text = r.summary.join('\n\n').trim();
          const firstLine = (text.match(/\*\*(.+?)\*\*/) || [])[1] || text.split('\n')[0] || '';
          s.detail.textContent = firstLine.replace(/\*\*/g, '');
          renderMarkdown(body, text);
          s.step.classList.toggle('no-body', !text);
          setStatus(s.step, done ? 'completed' : 'inProgress');
        },
      };
      r.refresh(item, !!item.completedAtMs);
      return r;
    },

    commandExecution(item, container) {
      const s = makeStep(container);
      const r = {
        el: s.step,
        output: item.aggregatedOutput || '',
        refresh(it) {
          it = it || r.item || item;
          if (typeof it.aggregatedOutput === 'string' && it.aggregatedOutput.length >= r.output.length) r.output = it.aggregatedOutput;
          const actions = it.commandActions || [];
          const cmd = cleanCommand(it.command);
          let title = 'Ran';
          let detail = cmd;
          if (actions.length && actions.every((a) => a.type === 'read')) {
            title = 'Read';
            detail = actions.map((a) => relPath(a.path) || a.name).join(', ');
          } else if (actions.length === 1 && actions[0].type === 'search') {
            title = 'Searched';
            detail = (actions[0].query ? '“' + actions[0].query + '”' : '') + (actions[0].path ? ' in ' + relPath(actions[0].path) : '');
          } else if (actions.length === 1 && actions[0].type === 'listFiles') {
            title = 'Listed';
            detail = relPath(actions[0].path) || '.';
          } else {
            const guess = guessAction(cmd);
            if (guess) {
              title = guess.title;
              detail = guess.detail;
            }
          }
          s.title.textContent = title;
          s.detail.textContent = detail;
          s.head.title = String(it.command || '');
          const bits = [];
          if (it.exitCode !== null && it.exitCode !== undefined && it.exitCode !== 0) bits.push('exit ' + it.exitCode);
          if (it.durationMs) bits.push(fmtDuration(it.durationMs));
          s.meta.textContent = bits.join(' · ');
          s.body.innerHTML = '';
          s.body.appendChild(ioBox([['IN', cmd], ['OUT', r.output.length > 20000 ? '…' + r.output.slice(-20000) : r.output]]));
          s.step.classList.remove('no-body');
          setStatus(s.step, it.status === 'completed' && it.exitCode && it.exitCode !== 0 ? 'failed' : it.status);
        },
      };
      r.refresh(item);
      return r;
    },

    fileChange(item, container) {
      const s = makeStep(container);
      const r = {
        el: s.step,
        refresh(it) {
          it = it || r.item || item;
          const changes = it.changes || [];
          let add = 0;
          let del = 0;
          for (const c of changes) {
            const st = diffStats(c);
            add += st.add;
            del += st.del;
          }
          const kinds = new Set(changes.map((c) => c.kind && c.kind.type));
          s.title.textContent = kinds.size === 1 && kinds.has('add') ? 'Created' : kinds.size === 1 && kinds.has('delete') ? 'Deleted' : 'Edited';
          s.detail.innerHTML = '';
          changes.slice(0, 4).forEach((c, i) => {
            if (i) s.detail.appendChild(document.createTextNode(', '));
            s.detail.appendChild(fileLink(c.path));
          });
          if (changes.length > 4) s.detail.appendChild(document.createTextNode(' +' + (changes.length - 4) + ' more'));
          s.meta.innerHTML = '';
          if (add) s.meta.appendChild(el('span', 'stat-add', '+' + add + ' '));
          if (del) s.meta.appendChild(el('span', 'stat-del', '−' + del));
          s.body.innerHTML = '';
          for (const c of changes) {
            const io = el('div', 'io');
            const head = el('div', 'io-row');
            head.appendChild(fileLink(c.path));
            io.appendChild(head);
            io.appendChild(renderDiff(c));
            s.body.appendChild(io);
          }
          s.step.classList.toggle('no-body', !changes.length);
          const st = it.status === 'completed' ? 'completed' : it.status === 'failed' ? 'failed' : it.status === 'declined' ? 'declined' : 'inProgress';
          setStatus(s.step, st);
        },
      };
      r.refresh(item);
      return r;
    },

    mcpToolCall(item, container) {
      const s = makeStep(container);
      const r = {
        el: s.step,
        refresh(it) {
          it = it || r.item || item;
          s.title.textContent = 'Called';
          s.detail.textContent = it.server + ' › ' + it.tool;
          s.meta.textContent = it.durationMs ? fmtDuration(it.durationMs) : '';
          let out = '';
          if (it.error) out = it.error.message || JSON.stringify(it.error);
          else if (it.result) {
            const parts = (it.result.content || []).map((c) => (c.type === 'text' ? c.text : '[' + c.type + ']'));
            out = parts.length ? parts.join('\n') : JSON.stringify(it.result.structuredContent ?? it.result, null, 2);
          }
          s.body.innerHTML = '';
          s.body.appendChild(ioBox([['IN', JSON.stringify(it.arguments ?? {}, null, 2)], ['OUT', out]]));
          s.step.classList.remove('no-body');
          setStatus(s.step, it.error ? 'failed' : it.status);
        },
      };
      r.refresh(item);
      return r;
    },

    dynamicToolCall(item, container) {
      const s = makeStep(container);
      const r = {
        el: s.step,
        refresh(it) {
          it = it || r.item || item;
          s.title.textContent = 'Tool';
          s.detail.textContent = (it.namespace ? it.namespace + ' › ' : '') + it.tool;
          const out = (it.contentItems || []).map((c) => c.text || '[' + c.type + ']').join('\n');
          s.body.innerHTML = '';
          s.body.appendChild(ioBox([['IN', JSON.stringify(it.arguments ?? {}, null, 2)], ['OUT', out]]));
          s.step.classList.remove('no-body');
          setStatus(s.step, it.success === false ? 'failed' : it.status);
        },
      };
      r.refresh(item);
      return r;
    },

    webSearch(item, container) {
      const s = makeStep(container);
      const r = {
        el: s.step,
        refresh(it, done) {
          it = it || r.item || item;
          s.title.textContent = 'Searched the web';
          const action = it.action || {};
          s.detail.textContent = it.query || action.query || (action.queries || []).join(', ') || action.url || '';
          setStatus(s.step, done ? 'completed' : 'inProgress');
        },
      };
      r.refresh(item, !!item.completedAtMs);
      return r;
    },

    plan(item, container) {
      const box = el('div', 'agent-msg md');
      container.appendChild(box);
      const r = {
        el: box,
        text: item.text || '',
        refresh(it) {
          if (it && typeof it.text === 'string' && it.text.length >= r.text.length) r.text = it.text;
          renderMarkdown(box, r.text);
        },
      };
      r.refresh();
      return r;
    },

    imageView(item, container) {
      const s = makeStep(container);
      s.title.textContent = 'Viewed image';
      s.detail.appendChild(fileLink(item.path));
      setStatus(s.step, 'completed');
      return { el: s.step, refresh() {} };
    },

    contextCompaction(item, container) {
      const d = el('div', 'divider', 'Context compacted');
      container.appendChild(d);
      return { el: d, refresh() {} };
    },

    enteredReviewMode(item, container) {
      const d = el('div', 'divider', 'Code review started');
      container.appendChild(d);
      return { el: d, refresh() {} };
    },

    exitedReviewMode(item, container) {
      const box = el('div', 'agent-msg md');
      renderMarkdown(box, item.review || '');
      container.appendChild(box);
      return { el: box, refresh() {} };
    },

    collabAgentToolCall(item, container) {
      const s = makeStep(container);
      const r = {
        el: s.step,
        refresh(it) {
          it = it || r.item || item;
          s.title.textContent = 'Sub-agent';
          s.detail.textContent = (it.tool || '') + (it.prompt ? ': ' + it.prompt : '');
          setStatus(s.step, it.status === 'completed' ? 'completed' : it.status === 'failed' ? 'failed' : 'inProgress');
        },
      };
      r.refresh(item);
      return r;
    },

    subAgentActivity(item, container) {
      const s = makeStep(container);
      s.title.textContent = 'Sub-agent';
      s.detail.textContent = (item.agentPath || '') + ' · ' + (item.kind || '');
      setStatus(s.step, 'completed');
      return { el: s.step, refresh() {} };
    },

    imageGeneration(item, container) {
      const s = makeStep(container);
      s.title.textContent = 'Generated image';
      setStatus(s.step, 'completed');
      return { el: s.step, refresh() {} };
    },
  };

  function upsertItem(item, turnId, done) {
    if (!item || !item.id) return;
    const existing = state.items.get(item.id);
    if (existing) {
      existing.item = item;
      existing.refresh(item, done);
      scrollDown();
      return existing;
    }
    const render = renderers[item.type];
    if (!render) return;
    const container = turnContainer(turnId);
    const r = render(item, container);
    r.item = item;
    state.items.set(item.id, r);
    if (done) r.refresh(item, true);
    scrollDown(item.type === 'userMessage');
    return r;
  }

  let pendingRender = new Set();
  let renderScheduled = false;
  function scheduleRefresh(r) {
    pendingRender.add(r);
    if (renderScheduled) return;
    renderScheduled = true;
    setTimeout(() => {
      renderScheduled = false;
      const list = pendingRender;
      pendingRender = new Set();
      for (const x of list) x.refresh(null, false);
      scrollDown();
    }, 50);
  }

  // ------------------------------------------------------------------ plan (turn/plan/updated)

  const planCards = new Map();
  function renderPlan(turnId, explanation, steps) {
    let card = planCards.get(turnId);
    if (!card) {
      card = el('div', 'plan');
      turnContainer(turnId).appendChild(card);
      planCards.set(turnId, card);
    }
    card.innerHTML = '';
    card.appendChild(el('div', 'plan-title', 'Plan'));
    if (explanation) card.appendChild(el('div', 'plan-expl', explanation));
    const ul = el('ul');
    for (const s of steps || []) {
      const li = el('li', s.status);
      li.appendChild(el('span', 'box', s.status === 'completed' ? '✓' : s.status === 'inProgress' ? '●' : '○'));
      li.appendChild(el('span', '', s.step));
      ul.appendChild(li);
    }
    card.appendChild(ul);
    scrollDown();
  }

  // ------------------------------------------------------------------ turns

  function turnFooter(turn) {
    const container = turnContainer(turn.id);
    if (turn.status === 'failed' && turn.error) {
      addError(turn.error.message || 'Turn failed', turn.error.additionalDetails, turn.id);
    } else if (turn.status === 'interrupted') {
      container.appendChild(el('div', 'turn-foot', 'Interrupted'));
    }
    const ms = turn.durationMs || (turn.completedAt && turn.startedAt ? (turn.completedAt - turn.startedAt) * 1000 : 0);
    if (ms && turn.status === 'completed') container.appendChild(el('div', 'turn-foot', 'Worked for ' + fmtDuration(ms)));
  }

  function renderHistory(turns, more) {
    messagesEl.innerHTML = '';
    state.items.clear();
    state.turns.clear();
    state.currentTurnEl = null;
    if (more) messagesEl.appendChild(el('div', 'notice', 'Older messages are not shown.'));
    for (const turn of turns) {
      turnContainer(turn.id);
      for (const item of turn.items || []) upsertItem(item, turn.id, true);
      if (turn.status !== 'inProgress') turnFooter(turn);
    }
    if (!turns.length) showEmpty();
    scrollDown(true);
  }

  // ------------------------------------------------------------------ status line

  let statusTimer = null;
  function updateStatus() {
    if (!state.busy) {
      statusEl.hidden = true;
      return;
    }
    statusEl.hidden = false;
    const secs = state.turnStartedAt ? Math.floor((Date.now() - state.turnStartedAt) / 1000) : 0;
    statusText.textContent = state.retryText || 'Working… ' + (secs ? secs + 's' : '');
  }

  function setBusy(busy) {
    state.busy = busy;
    if (busy && !state.turnStartedAt) state.turnStartedAt = Date.now();
    if (!busy) {
      state.turnStartedAt = 0;
      state.retryText = '';
    }
    if (busy && !statusTimer) statusTimer = setInterval(updateStatus, 1000);
    if (!busy && statusTimer) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
    updateStatus();
    updateSendButton();
  }

  // ------------------------------------------------------------------ server events

  function onEvent(method, p) {
    switch (method) {
      case 'turn/started':
        state.turnStartedAt = Date.now();
        turnContainer(p.turn && p.turn.id);
        setBusy(true);
        break;
      case 'turn/completed':
        if (p.turn) turnFooter(p.turn);
        setBusy(false);
        break;
      case 'item/started':
        upsertItem(p.item, p.turnId, false);
        break;
      case 'item/completed':
        upsertItem(p.item, p.turnId, true);
        break;
      case 'item/agentMessage/delta':
      case 'item/plan/delta': {
        const r = state.items.get(p.itemId);
        if (r) {
          r.text = (r.text || '') + p.delta;
          scheduleRefresh(r);
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta': {
        const r = state.items.get(p.itemId);
        if (r && r.summary) {
          const i = p.summaryIndex || 0;
          while (r.summary.length <= i) r.summary.push('');
          r.summary[i] += p.delta;
          scheduleRefresh(r);
        }
        break;
      }
      case 'item/reasoning/summaryPartAdded': {
        const r = state.items.get(p.itemId);
        if (r && r.summary) r.summary.push('');
        break;
      }
      case 'item/commandExecution/outputDelta': {
        const r = state.items.get(p.itemId);
        if (r) {
          r.output = (r.output || '') + p.delta;
          scheduleRefresh(r);
        }
        break;
      }
      case 'item/fileChange/patchUpdated': {
        const r = state.items.get(p.itemId);
        if (r && p.changes) {
          r.item = Object.assign({}, r.item, { changes: p.changes });
          r.refresh(r.item);
        }
        break;
      }
      case 'turn/plan/updated':
        renderPlan(p.turnId, p.explanation, p.plan);
        break;
      case 'thread/tokenUsage/updated': {
        const u = p.tokenUsage;
        if (u && u.modelContextWindow) {
          const used = Math.min(100, Math.round((u.last.totalTokens / u.modelContextWindow) * 100));
          contextEl.textContent = used + '% context';
          contextEl.title = u.last.totalTokens.toLocaleString() + ' of ' + u.modelContextWindow.toLocaleString() + ' tokens in context';
        }
        break;
      }
      case 'error':
        if (p.willRetry) {
          state.retryText = summarize(p.error && p.error.message, 'Reconnecting…').summary;
          updateStatus();
        } else {
          addError(p.error?.message || 'Error', p.error?.additionalDetails, p.turnId);
        }
        break;
      case 'warning':
      case 'guardianWarning': {
        const s = summarize(p.message, 'Warning');
        addNotice(s.summary, { cls: 'warn', icon: '⚠', details: s.details, turnId: p.turnId, actions: hideActions(p.message) });
        break;
      }
      case 'configWarning':
      case 'deprecationNotice': {
        const s = summarize(p.summary, method === 'configWarning' ? 'Configuration warning' : 'Deprecated setting');
        const details = [s.details, cleanText(p.details)].filter(Boolean).join('\n\n');
        const line = p.range && p.range.start ? p.range.start.line : 0;
        addNotice(s.summary, {
          cls: 'warn',
          icon: '⚠',
          details,
          file: p.path ? p.path + (line ? ':' + line : '') : undefined,
          fileLabel: p.path ? 'Open ' + basename(p.path) + (line ? ':' + line : '') : undefined,
          turnId: p.turnId,
          actions: hideActions([p.summary, p.details].join('\n')),
        });
        break;
      }
      case 'model/rerouted':
        addNotice('Model switched from ' + (p.fromModel || 'the requested model') + ' to ' + (p.toModel || 'another model') + (p.reason ? ' (' + p.reason + ')' : ''), { icon: 'ℹ', turnId: p.turnId });
        break;
      case 'thread/compacted':
        turnContainer(p.turnId).appendChild(el('div', 'divider', 'Context compacted'));
        break;
      case 'item/mcpToolCall/progress':
        if (p.message) {
          state.retryText = p.message;
          updateStatus();
        }
        break;
    }
  }

  // ------------------------------------------------------------------ approvals and questions

  function button(label, cls, onClick) {
    const b = el('button', 'btn' + (cls ? ' ' + cls : ''), label);
    b.addEventListener('click', onClick);
    return b;
  }

  function answer(id, result) {
    post({ type: 'answer', id, result });
    removeRequest(id);
  }

  function removeRequest(id) {
    const card = requestsEl.querySelector('[data-request="' + CSS.escape(id) + '"]');
    if (card) card.remove();
  }

  function stripNulls(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) if (v !== null && v !== undefined) out[k] = v;
    return out;
  }

  function showRequest(id, method, p) {
    const card = el('div', 'request');
    card.setAttribute('data-request', id);
    const btns = el('div', 'btn-row');

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const legacy = method === 'execCommandApproval';
      const network = p.networkApprovalContext;
      card.appendChild(el('div', 'q', network ? 'Allow network access?' : 'Allow Codex to run this command?'));
      if (p.reason) card.appendChild(el('div', 'reason', p.reason));
      const cmd = cleanCommand(p.command);
      card.appendChild(ioBox([['CMD', cmd || (network ? network.host || JSON.stringify(network) : '')], ['CWD', p.cwd ? relPath(p.cwd) || p.cwd : '']]));
      btns.appendChild(button('Allow', 'primary', () => answer(id, { decision: legacy ? 'approved' : 'accept' })));
      btns.appendChild(button('Allow for this session', '', () => answer(id, { decision: legacy ? 'approved_for_session' : 'acceptForSession' })));
      if (!legacy && p.proposedExecpolicyAmendment) {
        const prefix = Array.isArray(p.proposedExecpolicyAmendment) ? p.proposedExecpolicyAmendment.join(' ') : '';
        btns.appendChild(
          button('Always allow' + (prefix ? ' “' + prefix + '”' : ''), '', () =>
            answer(id, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: p.proposedExecpolicyAmendment } } }),
          ),
        );
      }
      btns.appendChild(button('Deny', 'danger', () => answer(id, { decision: legacy ? 'denied' : 'decline' })));
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const legacy = method === 'applyPatchApproval';
      card.appendChild(el('div', 'q', 'Allow Codex to apply these changes?'));
      if (p.reason) card.appendChild(el('div', 'reason', p.reason));
      if (p.grantRoot) card.appendChild(el('div', 'reason', 'Requests write access to ' + p.grantRoot));
      const item = state.items.get(p.itemId);
      const changes = (item && item.item && item.item.changes) || [];
      for (const c of changes.slice(0, 6)) {
        const io = el('div', 'io');
        const head = el('div', 'io-row');
        head.appendChild(fileLink(c.path));
        io.appendChild(head);
        io.appendChild(renderDiff(c));
        card.appendChild(io);
      }
      btns.appendChild(button('Allow', 'primary', () => answer(id, { decision: legacy ? 'approved' : 'accept' })));
      btns.appendChild(button('Allow for this session', '', () => answer(id, { decision: legacy ? 'approved_for_session' : 'acceptForSession' })));
      btns.appendChild(button('Deny', 'danger', () => answer(id, { decision: legacy ? 'denied' : 'decline' })));
    } else if (method === 'item/permissions/requestApproval') {
      card.appendChild(el('div', 'q', 'Codex asks for additional permissions'));
      if (p.reason) card.appendChild(el('div', 'reason', p.reason));
      card.appendChild(ioBox([['REQ', JSON.stringify(stripNulls(p.permissions), null, 2)]]));
      const granted = stripNulls(p.permissions);
      btns.appendChild(button('Allow for this turn', 'primary', () => answer(id, { permissions: granted, scope: 'turn' })));
      btns.appendChild(button('Allow for this session', '', () => answer(id, { permissions: granted, scope: 'session' })));
      btns.appendChild(button('Deny', 'danger', () => answer(id, { permissions: {}, scope: 'turn' })));
    } else if (method === 'item/tool/requestUserInput') {
      card.appendChild(el('div', 'q', 'Codex has a question'));
      const getters = {};
      for (const q of p.questions || []) {
        const field = el('div', 'field');
        field.appendChild(el('label', '', q.header || q.question));
        if (q.header && q.question) field.appendChild(el('div', 'hint', q.question));
        let selected = null;
        let text = null;
        if (q.options && q.options.length) {
          const opts = el('div', 'options');
          for (const o of q.options) {
            const b = button(o.label, '', () => {
              selected = o.label;
              opts.querySelectorAll('.btn').forEach((x) => x.classList.remove('selected'));
              b.classList.add('selected');
            });
            if (o.description) b.title = o.description;
            opts.appendChild(b);
          }
          field.appendChild(opts);
        }
        if (!q.options || !q.options.length || q.isOther) {
          text = el('input');
          text.type = q.isSecret ? 'password' : 'text';
          text.placeholder = q.options && q.options.length ? 'Other…' : 'Your answer';
          field.appendChild(text);
        }
        getters[q.id] = () => {
          const v = text && text.value.trim() ? text.value.trim() : selected;
          return { answers: v ? [v] : [] };
        };
        card.appendChild(field);
      }
      btns.appendChild(
        button('Submit', 'primary', () => {
          const answers = {};
          for (const [k, g] of Object.entries(getters)) answers[k] = g();
          answer(id, { answers });
        }),
      );
      btns.appendChild(button('Skip', '', () => answer(id, { answers: {} })));
    } else if (method === 'mcpServer/elicitation/request') {
      card.appendChild(el('div', 'q', (p.serverName || 'MCP server') + ' needs your input'));
      if (p.message) card.appendChild(el('div', 'reason', p.message));
      const inputs = {};
      if (p.mode === 'url' && p.url) {
        btns.appendChild(button('Open link', '', () => post({ type: 'openLink', url: p.url })));
      } else if (p.requestedSchema && p.requestedSchema.properties) {
        for (const [key, prop] of Object.entries(p.requestedSchema.properties)) {
          const field = el('div', 'field');
          field.appendChild(el('label', '', prop.title || key));
          if (prop.description) field.appendChild(el('div', 'hint', prop.description));
          const i = el('input');
          i.type = 'text';
          field.appendChild(i);
          inputs[key] = { el: i, type: prop.type };
          card.appendChild(field);
        }
      }
      btns.appendChild(
        button(p.mode === 'url' ? 'Done' : 'Submit', 'primary', () => {
          const content = {};
          for (const [k, v] of Object.entries(inputs)) {
            const raw = v.el.value;
            content[k] = v.type === 'number' || v.type === 'integer' ? Number(raw) : v.type === 'boolean' ? raw === 'true' : raw;
          }
          answer(id, { action: 'accept', content: Object.keys(inputs).length ? content : null, _meta: null });
        }),
      );
      btns.appendChild(button('Decline', 'danger', () => answer(id, { action: 'decline', content: null, _meta: null })));
    } else {
      card.appendChild(el('div', 'q', 'Codex request: ' + method));
      card.appendChild(ioBox([['', JSON.stringify(p, null, 2)]]));
      btns.appendChild(button('Dismiss', '', () => answer(id, {})));
    }
    card.appendChild(btns);
    requestsEl.appendChild(card);
    scrollDown(true);
  }

  // ------------------------------------------------------------------ toolbar

  function fillModels(models, current, effort) {
    state.models = models || [];
    modelSel.innerHTML = '';
    const def = state.models.find((m) => m.isDefault);
    modelSel.appendChild(new Option(def ? def.displayName + ' (default)' : 'Default model', ''));
    for (const m of state.models) {
      if (m === def) continue;
      const o = new Option(m.displayName, m.id);
      o.title = m.description;
      modelSel.appendChild(o);
    }
    modelSel.value = current || '';
    modelSel.hidden = !state.models.length;
    fillEfforts(effort);
  }

  function fillEfforts(current) {
    const m = state.models.find((x) => x.id === modelSel.value) || state.models.find((x) => x.isDefault);
    effortSel.innerHTML = '';
    effortSel.appendChild(new Option(m && m.defaultEffort ? 'Effort: ' + m.defaultEffort : 'Default effort', ''));
    for (const e of (m && m.efforts) || []) {
      if (m && e === m.defaultEffort) continue;
      effortSel.appendChild(new Option('Effort: ' + e, e));
    }
    effortSel.value = current && [...effortSel.options].some((o) => o.value === current) ? current : '';
    effortSel.hidden = !m || !(m.efforts || []).length;
  }

  modelSel.addEventListener('change', () => {
    fillEfforts('');
    post({ type: 'setModel', model: modelSel.value, effort: effortSel.value });
  });
  effortSel.addEventListener('change', () => post({ type: 'setModel', model: modelSel.value, effort: effortSel.value }));
  modeSel.addEventListener('change', () => post({ type: 'setMode', mode: modeSel.value }));

  // ------------------------------------------------------------------ composer

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px';
  }

  function updateSendButton() {
    const hasContent = input.value.trim().length > 0 || state.attachments.length > 0;
    const stop = state.busy && !hasContent;
    sendBtn.classList.toggle('stop', stop);
    sendBtn.title = stop ? 'Stop (Esc)' : state.busy ? 'Send to the running turn' : 'Send (Enter)';
    sendBtn.disabled = !stop && !hasContent;
  }

  const MAX_INLINE_BYTES = 50 * 1024 * 1024;

  function renderAttachments() {
    attachmentsEl.innerHTML = '';
    state.attachments.forEach((a, i) => {
      const box = el('div', a.kind === 'image' && a.dataUrl ? 'att' : 'att att-file');
      if (a.kind === 'image' && a.dataUrl) {
        const img = el('img');
        img.src = a.dataUrl;
        img.title = a.name;
        box.appendChild(img);
      } else {
        box.appendChild(el('span', 'att-icon', fileIcon(a.name)));
        const meta = el('span', 'att-meta');
        meta.appendChild(el('span', 'att-name', a.name));
        if (a.size !== undefined) meta.appendChild(el('span', 'att-size', fmtBytes(a.size)));
        box.appendChild(meta);
        box.title = a.path || a.name;
      }
      const x = el('button', '', '×');
      x.title = 'Remove';
      x.addEventListener('click', () => {
        state.attachments.splice(i, 1);
        renderAttachments();
      });
      box.appendChild(x);
      attachmentsEl.appendChild(box);
    });
    updateSendButton();
  }

  /** Files from the clipboard or an OS drag: no path is available in a webview, so send their bytes. */
  function addFiles(files) {
    for (const f of files) {
      if (f.size > MAX_INLINE_BYTES) {
        addNotice(f.name + ' is larger than ' + fmtBytes(MAX_INLINE_BYTES) + '. Attach it with the + button instead, which passes the path without copying.', { cls: 'warn', icon: '⚠', dedupe: false });
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const image = f.type.startsWith('image/');
        const name = f.name && f.name !== 'image.png' ? f.name : image ? 'pasted-image.' + (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg') : 'file';
        state.attachments.push({ kind: image ? 'image' : 'file', name, dataUrl: reader.result, size: f.size });
        renderAttachments();
      };
      reader.readAsDataURL(f);
    }
  }

  function send() {
    const text = input.value;
    if (!text.trim() && !state.attachments.length) return;
    if (!state.auth.signedIn) {
      addError('Sign in to Codex first', 'Use the buttons above to sign in with ChatGPT or an API key.');
      return;
    }
    post({
      type: 'send',
      text,
      attachments: state.attachments.map((a) => ({ kind: a.kind, name: a.name, size: a.size, path: a.path, dataUrl: a.path ? undefined : a.dataUrl })),
    });
    input.value = '';
    state.attachments = [];
    renderAttachments();
    autosize();
    stick = true;
    if (!state.busy) {
      state.turnStartedAt = Date.now();
      setBusy(true);
    }
  }

  sendBtn.addEventListener('click', () => {
    if (sendBtn.classList.contains('stop')) post({ type: 'interrupt' });
    else send();
  });
  $('#attach').addEventListener('click', () => post({ type: 'pickFiles' }));

  input.addEventListener('input', () => {
    autosize();
    updateSendButton();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener('focus', () => composer.classList.add('focused'));
  input.addEventListener('blur', () => composer.classList.remove('focused'));
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });
  composer.addEventListener('dragover', (e) => {
    e.preventDefault();
    composer.classList.add('drag');
  });
  composer.addEventListener('dragleave', () => composer.classList.remove('drag'));
  composer.addEventListener('drop', (e) => {
    e.preventDefault();
    composer.classList.remove('drag');
    // From VS Code's Explorer (Shift+drag) we get URIs of files on disk; from the OS we get File objects.
    const uriList = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('application/vnd.code.uri-list') || '';
    const uris = uriList.split(/\r?\n/).map((u) => u.trim()).filter((u) => u && !u.startsWith('#') && u.startsWith('file:'));
    if (uris.length) post({ type: 'dropUris', uris });
    else addFiles([...(e.dataTransfer?.files || [])]);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.busy) {
      e.preventDefault();
      post({ type: 'interrupt' });
    }
  });

  // ------------------------------------------------------------------ auth banner

  function renderAuth() {
    const old = messagesEl.querySelector('.banner');
    if (old) old.remove();
    if (state.auth.signedIn) return;
    clearEmpty();
    const b = el('div', 'banner');
    b.appendChild(el('h3', '', 'Sign in to Codex'));
    b.appendChild(el('p', '', 'Use your ChatGPT plan or an OpenAI API key.'));
    const row = el('div', 'btn-row');
    row.appendChild(button('Sign in with ChatGPT', 'primary', () => post({ type: 'login', kind: 'chatgpt' })));
    row.appendChild(button('Use API key', '', () => post({ type: 'login', kind: 'apiKey' })));
    b.appendChild(row);
    messagesEl.prepend(b);
  }

  // ------------------------------------------------------------------ Codex CLI banner

  function renderCli(missing, message) {
    const old = messagesEl.querySelector('.cli-banner');
    if (old) old.remove();
    if (missing === null) return;
    clearEmpty();
    const b = el('div', 'banner cli-banner');
    b.appendChild(el('h3', '', missing ? 'Codex CLI is not installed' : 'Codex could not start'));
    b.appendChild(
      el('p', '', missing
        ? 'CodexTabs runs the Codex CLI on your machine. Install it once with npm, then click Retry. If it is installed in an unusual place, set its path in Settings.'
        : message || 'See the CodexTabs log for details.'),
    );
    const row = el('div', 'btn-row');
    if (missing) row.appendChild(button('Install with npm', 'primary', () => post({ type: 'installCli' })));
    row.appendChild(button('Retry', missing ? '' : 'primary', () => post({ type: 'retryCli' })));
    row.appendChild(button('Set path…', '', () => post({ type: 'openSettings' })));
    b.appendChild(row);
    messagesEl.prepend(b);
  }

  // ------------------------------------------------------------------ host messages

  window.addEventListener('message', (e) => {
    const m = e.data;
    switch (m.type) {
      case 'init':
        state.threadId = m.threadId;
        state.cwd = m.cwd;
        state.auth = m.auth || { signedIn: true };
        vscode.setState({ threadId: m.threadId, cwd: m.cwd });
        fillModels(m.models, m.model, m.effort);
        modeSel.value = m.mode || 'default';
        if (m.cliOk !== false) renderCli(null);
        if (!m.threadId && m.cliOk !== false) showEmpty();
        renderAuth();
        input.focus();
        break;
      case 'thread':
        state.threadId = m.threadId;
        vscode.setState({ threadId: m.threadId, cwd: state.cwd });
        break;
      case 'loading':
        if (m.loading) {
          messagesEl.innerHTML = '';
          messagesEl.appendChild(el('div', 'loading', 'Loading conversation…'));
        } else {
          const l = messagesEl.querySelector('.loading');
          if (l) l.remove();
        }
        break;
      case 'history':
        renderHistory(m.turns || [], m.more);
        renderAuth();
        break;
      case 'event':
        onEvent(m.method, m.params || {});
        break;
      case 'request':
        showRequest(m.id, m.method, m.params || {});
        break;
      case 'requestResolved':
        removeRequest(m.id);
        break;
      case 'busy':
        setBusy(!!m.busy);
        break;
      case 'error':
        addError(m.message || 'Something went wrong');
        break;
      case 'auth':
        state.auth = m.auth;
        renderAuth();
        break;
      case 'cli':
        renderCli(!!m.missing, m.message);
        setBusy(false);
        break;
      case 'images':
        state.attachments.push(...(m.images || []).map((url) => ({ kind: 'image', name: 'image', dataUrl: url })));
        renderAttachments();
        break;
      case 'attachments':
        state.attachments.push(...(m.items || []));
        renderAttachments();
        break;
    }
  });

  autosize();
  updateSendButton();
  post({ type: 'ready' });
})();
