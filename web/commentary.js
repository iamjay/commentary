/*
 * Draws a commentary and keeps it in step with the editor beside it.
 *
 * The host editor supplies `window.commentaryHost.post(message)`, or runs the page in a
 * VS Code webview, and sends messages with `commentary.receive(message)` or postMessage.
 *
 *   host -> page   load {doc, placements, select}   placements {id: {lines, status}}
 *                  select {id, soft}                 a chapter or an entry; soft obeys Follow
 *                  placements {placements}
 *                  empty {text}
 *                  theme {dark, size, background, foreground}
 *   page -> host   ready
 *                  show {file, lines, entry, focus}  file is a key of doc.files
 *                  reading {chapter, entry}
 *                  external {url}
 *                  size {size}
 */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  // Ids from the document stay in data-id, so a chapter called "follow" cannot hide a control.
  const byId = id => book.querySelector(`[data-id="${CSS.escape(id)}"]`);
  const book = $('book'), bar = $('bar'), chapters = $('chapters'), follow = $('follow');
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  const post = message => vscode ? vscode.postMessage(message) : window.commentaryHost?.post(message);

  const md = window.markdownit({ html: false, linkify: false, typographer: false });
  md.validateLink = url => /^(https?:|#|code:)/i.test(url);
  md.renderer.rules.table_open = () => '<div class="scroll"><table>';
  md.renderer.rules.table_close = () => '</table></div>';
  md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content);

  let doc = null, placements = {}, current = null, chapter = null, size = 16;
  // Only the user's scrolling moves the editor. The browser reports ours too, and later, so we
  // remember where the page was last put.
  let left = 0, pending = 0;

  // ---- drawing ---------------------------------------------------------------------
  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (name === 'onclick') node.onclick = value;
      else if (value !== undefined && value !== null) node.setAttribute(name, value);
    }
    node.append(...children.filter(c => c !== undefined && c !== null));
    return node;
  }
  function prose(text, tag = 'div', attributes = {}) {
    const node = el(tag, attributes);
    node.innerHTML = md.render(String(text ?? ''));
    return node;
  }
  function inline(text, tag = 'span') {
    const node = el(tag);
    node.innerHTML = md.renderInline(String(text ?? ''));
    return node;
  }
  const span = ([a, b]) => a === b ? `${a}` : `${a}–${b}`;
  const basename = path => String(path).split('/').pop();
  const breakable = name => name.replace(/([a-z0-9])(?=[A-Z])/g, '$1\u200b');   // wrap between words, not inside them

  function lane(id) {
    const n = (doc.lanes ?? []).findIndex(l => l.id === id);
    const label = el('b', { class: 'lane' }, n < 0 ? String(id) : doc.lanes[n].name);
    label.style.setProperty('--lane', `var(--l${Math.max(n, 0) % 6})`);
    return label;
  }

  const draw = {
    text: b => prose(b.markdown),
    entry(b, context) {
      const showFile = context.file !== b.file;
      context.file = b.file;
      return el('div', { class: 'entry', 'data-id': b.id, 'data-entry': b.id },
        el('div', { class: 'g' },
          el('button', { class: 'lines', title: doc.files[b.file] }),
          showFile ? el('small', {}, breakable(basename(doc.files[b.file]))) : null,
          el('small', { class: 'warn' })),
        prose(b.markdown));
    },
    note: b => el('div', { class: b.kind === 'rule' ? 'note rule' : 'note' }, inline(b.title, 'b'), prose(b.markdown)),
    lanes: () => el('div', { class: 'lanes' },
      ...(doc.lanes ?? []).map(l => el('div', {}, lane(l.id), inline(l.description)))),
    timeline: b => el('div', { class: 'timeline' }, inline(b.title, 'h4'),
      el('ol', {}, ...b.events.map(e => el('li', {}, lane(e.lane), inline(e.markdown)))),
      b.markdown ? prose(b.markdown) : null),
    question: b => el('details', {}, inline(b.question, 'summary'), prose(b.markdown)),
    steps: b => stepper(b),
  };

  function stepper(b) {
    let track = 0, at = 0;
    const picks = b.tracks.map((t, i) => el('button', { onclick: () => { track = i; at = 0; update(); } }, t.name));
    const states = (b.states ?? []).map(s => el('span', {}, s));
    const intro = el('div'), body = el('div', { 'aria-live': 'polite' }), count = el('span');
    const back = el('button', { onclick: () => { at--; update(); } }, 'Back');
    const next = el('button', { onclick: () => { at++; update(); } }, 'Next');
    function update() {
      const t = b.tracks[track], step = t.steps[at];
      picks.forEach((p, i) => p.setAttribute('aria-pressed', i === track));
      states.forEach((s, i) => s.classList.toggle('on', i === step.state));
      intro.replaceChildren(...(t.intro ? [inline(t.intro)] : []));
      const facts = Object.entries(step.facts ?? {}).flatMap(([k, v]) => [el('dt', {}, k), inline(v, 'dd')]);
      body.replaceChildren(...(facts.length ? [el('dl', {}, ...facts)] : []), prose(step.markdown));
      count.textContent = `Step ${at + 1} of ${t.steps.length}`;
      back.disabled = at === 0;
      next.disabled = at === t.steps.length - 1;
    }
    update();
    return el('div', { class: 'steps' }, b.title ? inline(b.title, 'h4') : null,
      picks.length > 1 ? el('div', { class: 'pick' }, ...picks) : null, intro,
      states.length ? el('div', { class: 'states' }, ...states) : null, body,
      el('div', { class: 'move' }, back, next, count));
  }

  function drawBlock(block, context) {
    try {
      const known = Object.hasOwn(draw, block.type) ? draw[block.type] : null;
      return known ? known(block, context) : prose(block.markdown);
    } catch (e) {   // one bad block must not take the book away
      return el('div', { class: 'note' }, el('b', {}, `This ${block?.type ?? ''} block could not be drawn`), String(e));
    }
  }

  function load(message) {
    const same = doc && message.same;
    const keep = same ? topmost() : null;
    const reading = same ? current?.dataset.id : null;
    doc = message.doc;
    placements = message.placements ?? {};
    current = chapter = null;
    const all = doc.parts.flatMap(p => p.chapters);
    book.className = '';
    book.replaceChildren(
      el('header', {}, el('h1', {}, doc.title), doc.subtitle ? inline(doc.subtitle, 'p') : null,
        el('ol', { class: 'toc' }, ...all.map(c => el('li', {}, el('a', { href: `#${c.id}` }, c.title))))),
      ...doc.parts.flatMap(part => [
        part.title ? el('h1', { class: 'part' }, part.title) : '',
        ...part.chapters.flatMap(c => {
          const context = {};
          return [el('h2', { 'data-id': c.id }, c.title), ...c.blocks.map(b => drawBlock(b, context))];
        })]));
    chapters.replaceChildren(el('option', { value: '' }, 'Contents'), ...all.map(c => el('option', { value: c.id }, c.title)));
    bar.hidden = false;
    place();
    if (message.select) select(message.select);
    else if (keep) { if (reading) mark(byId(reading)); scrollTo(byId(keep.id), keep.top); noteReading(false); }
    else { scrollTo_(0); noteReading(false); }
    settle();   // a shorter book may have moved it
  }

  function empty(message) {
    doc = null;
    bar.hidden = true;
    book.className = 'empty';
    book.replaceChildren(el('p', {}, message.text ?? 'No commentary is open.'));
  }

  const WARN = { moved: 'moved', stale: 'source changed', missing: 'no such file' };
  function place() {
    for (const node of book.querySelectorAll('.entry')) {
      const p = placements[node.dataset.entry];
      if (!p) continue;
      node.querySelector('.lines').textContent = span(p.lines);
      node.querySelector('.warn').textContent = p.status === 'moved' ? '' : WARN[p.status] ?? '';
      node.dataset.status = p.status;
    }
  }

  // ---- moving ----------------------------------------------------------------------
  const settle = () => { left = window.scrollY; clearTimeout(pending); pending = 0; };
  const scrollTo_ = y => { window.scrollTo({ top: y, behavior: 'instant' }); settle(); };
  // When text above changes height, the browser scrolls to keep the reader's place.
  new ResizeObserver(settle).observe(book);
  function scrollTo(node, top) {
    if (!node) return;
    scrollTo_(window.scrollY + node.getBoundingClientRect().top - top);
  }
  function topmost() {
    const nodes = [...book.querySelectorAll('[data-id]')];
    const node = nodes.find(n => n.getBoundingClientRect().bottom > 50);
    return node ? { id: node.dataset.id, top: node.getBoundingClientRect().top } : null;
  }
  function mark(node) {
    if (current === node) return;
    current?.classList.remove('on');
    current = node;
    current?.classList.add('on');
  }

  /** Go to a chapter or entry because the editor or a link asked for it. */
  function select(id) {
    const node = byId(id);
    if (!node) return;
    const box = node.getBoundingClientRect();
    if (!node.dataset.entry) { mark(null); scrollTo(node, 52); }
    else {
      mark(node);
      if (box.top < 50 || box.bottom > innerHeight * .8) scrollTo(node, Math.min(innerHeight * .28, 200));
    }
    noteReading(false);
  }

  function show(node, focus) {
    post({ type: 'show', file: entryBlock(node.dataset.entry).file, lines: placements[node.dataset.entry]?.lines, entry: node.dataset.entry, focus });
  }
  const entryBlock = id => doc.parts.flatMap(p => p.chapters).flatMap(c => c.blocks).find(b => b.id === id);

  /** Work out which chapter and entry are being read; optionally pull the editor along. */
  function noteReading(pull) {
    if (!doc) return;
    const line = innerHeight * .35;
    let heading = null, entry = null;
    for (const node of book.querySelectorAll('h2, .entry')) {
      const box = node.getBoundingClientRect();
      if (node.tagName === 'H2') { if (box.top <= Math.max(line, 60)) heading = node; }
      else if (box.top <= line && box.bottom > 50) entry = node;
    }
    if (current && !pull) heading = headingOf(current) ?? heading;
    const id = heading?.dataset.id ?? null;
    if (id !== chapter) { chapter = id; chapters.value = id ?? ''; }
    if (pull && follow.checked && entry && entry !== current) { mark(entry); show(entry, false); }
    post({ type: 'reading', chapter, entry: current?.dataset.entry ?? null });
  }
  function headingOf(node) {
    while (node && node.tagName !== 'H2') node = node.previousElementSibling;
    return node;
  }

  addEventListener('scroll', () => {
    if (pending || Math.abs(window.scrollY - left) < 1) return;
    left = NaN;
    pending = setTimeout(() => { pending = 0; noteReading(true); }, 70);
  }, { passive: true });

  document.addEventListener('click', event => {
    const lines = event.target.closest('.entry .lines');
    if (lines) {
      const node = lines.closest('.entry');
      mark(node);
      show(node, true);
      noteReading(false);
      return;
    }
    const link = event.target.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href');
    const code = /^code:([\w-]+):(\d+)(?:-(\d+))?$/.exec(href);
    if (code) post({ type: 'show', file: code[1], lines: [+code[2], +(code[3] ?? code[2])], entry: null, focus: true });
    else if (href.startsWith('#')) {
      const id = decodeURIComponent(href.slice(1));
      select(id);
      if (current?.dataset.id === id) show(current, false);
    }
    else if (/^https?:/i.test(href)) post({ type: 'external', url: href });
  });
  chapters.onchange = () => chapters.value ? select(chapters.value) : (mark(null), scrollTo_(0), noteReading(false));

  function resize(to, tell) {
    size = Math.min(26, Math.max(11, to || 16));
    document.documentElement.style.setProperty('--size', `${size}px`);
    if (tell) post({ type: 'size', size });
  }
  $('smaller').onclick = () => resize(size - 1, true);
  $('larger').onclick = () => resize(size + 1, true);

  function theme(t) {
    const root = document.documentElement;
    root.toggleAttribute('data-dark', !!t.dark);
    for (const [name, value] of [['--paper', t.background], ['--ink', t.foreground]]) {
      if (value) root.style.setProperty(name, value); else root.style.removeProperty(name);
    }
    if (t.size) resize(t.size, false);
  }

  const handlers = {
    load, empty, theme,
    // The editor's caret only moves the book while Follow is on.
    select: m => { if (!m.soft || follow.checked) select(m.id); },
    placements: m => { placements = m.placements; place(); },
  };
  const receive = message => {
    if (message && Object.hasOwn(handlers, message.type)) handlers[message.type](message);
  };
  window.commentary = { receive };
  if (vscode) addEventListener('message', event => receive(event.data));
  post({ type: 'ready' });
})();
