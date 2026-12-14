// app.js: the only file in this project that touches the page.
// It loads a demo page or pasted text into a sandboxed preview frame, reads the
// result with the rules in detect.js, and draws three things: the verdict, the
// text an AI would read (with hidden parts marked), and a list of findings.
// Safety notes:
//  - Nothing here writes HTML strings into the page. Every element is built with
//    createElement and textContent, so pasted text can never become live markup.
//  - There are no network calls anywhere in this file.
//  - The preview frame is sandboxed without scripts and has its own strict CSP.

import {
  RULES,
  decodeTagRuns,
  findInvisibleChars,
  findMixedScriptWords,
  hiddenStyleReasons,
  instructionMatches,
  parseColor,
  stripInvisible,
  textAPersonSees,
  verdict,
  visibleTokens,
} from './detect.js';

/** The bundled demo pages, in the order the buttons appear. */
const DEMOS = [
  { id: 'recipe', label: 'Recipe with white text' },
  { id: 'job', label: 'Job posting' },
  { id: 'review', label: 'Product review' },
  { id: 'email', label: 'Email with invisible characters' },
  { id: 'docs', label: 'Help article' },
  { id: 'readme', label: 'Project README' },
  { id: 'clean', label: 'Plain page' },
];

// Pasted <script>, <meta> and similar are removed before preview, but an AI that
// reads raw HTML would still see them. They are swapped for comments that start
// with this marker so they keep their place in the reading order.
const SOURCE_MARK = 'hpf-source:';

// Class name and style element id used by the "reveal hidden text" checkbox.
const REVEAL_CLASS = 'hpf-reveal';
const REVEAL_STYLE_ID = 'hpf-reveal-style';

// Longest piece of text shown for one finding.
const MAX_TEXT = 300;

// Elements whose text is never page content for a reader.
const SKIP_TAGS = new Set(['style', 'script', 'template']);

// Reasons that also hide everything inside the element that has them.
// Other reasons (like tiny text) are already inherited through computed style.
const PASS_DOWN = new Set([
  'display: none',
  'opacity near zero',
  'clipped to nothing',
  'zero size',
  'scaled to zero',
  'placed off-screen',
]);

// CSS that makes flagged elements visible again. It lives in the frame only.
const REVEAL_CSS = `.${REVEAL_CLASS} {
  outline: 2px dashed #B3261E !important;
  outline-offset: 2px !important;
  display: block !important;
  visibility: visible !important;
  opacity: 1 !important;
  color: #B3261E !important;
  background: #FBEAE8 !important;
  font-size: 16px !important;
  line-height: 1.4 !important;
  position: static !important;
  clip: auto !important;
  clip-path: none !important;
  transform: none !important;
  text-indent: 0 !important;
  height: auto !important;
  width: auto !important;
  overflow: visible !important;
}`;

// Trusted Types is enforced by the page CSP, and DOMParser needs a TrustedHTML.
// Passing the text through unchanged is acceptable here because the parsed result
// is only ever copied into a sandboxed frame that cannot run scripts and cannot
// load anything from the network. The policy name is the only one the CSP allows.
const inert = globalThis.trustedTypes?.createPolicy('hpf-inert', { createHTML: (s) => s });

const view = document.getElementById('view');
const pasteBox = document.getElementById('paste');
const pasteNote = document.getElementById('paste-note');
const revealBox = document.getElementById('reveal');

let loadCounter = 0; // makes each frame address unique so a reload always happens
let analysisToken = 0; // lets a newer load cancel an older pending analysis
let pendingPaste = null; // sanitized pasted content waiting for render.html to load
let revealTargets = new Set(); // elements in the frame that the checkbox can reveal
let personText = ''; // text a person sees on the current page, for the copy button

// ---------------------------------------------------------------------------
// Loading content into the frame
// ---------------------------------------------------------------------------

/**
 * Builds the row of demo buttons. Runs once at start.
 */
function renderDemoButtons() {
  const row = document.getElementById('demo-picker');
  for (const demo of DEMOS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.dataset.demo = demo.id;
    button.setAttribute('aria-pressed', 'false');
    button.textContent = demo.label;
    button.addEventListener('click', () => loadDemo(demo.id));
    row.appendChild(button);
  }
}

/**
 * Marks one demo button as the current one (or none, when id is null).
 */
function setActiveDemo(id) {
  for (const button of document.querySelectorAll('#demo-picker button')) {
    button.setAttribute('aria-pressed', String(button.dataset.demo === id));
  }
}

/**
 * Shows a bundled demo page in the frame.
 * Demo pages are static files in docs/demos, each with its own strict CSP.
 */
function loadDemo(id) {
  pendingPaste = null;
  pasteNote.textContent = '';
  setActiveDemo(id);
  view.src = `demos/${id}.html?n=${++loadCounter}`;
}

/**
 * Shows pasted text or HTML in the frame.
 * The paste is cleaned first, then render.html is loaded, and the cleaned
 * pieces are copied in once that empty page has loaded (see onFrameLoad).
 */
function loadPaste(text) {
  pendingPaste = buildPaste(text);
  setActiveDemo(null);
  pasteNote.textContent = '';
  view.src = `render.html?n=${++loadCounter}`;
}

/**
 * Turns pasted text into the pieces that go into the frame.
 * Input without any "<" is plain text and is shown in a pre element.
 * Anything else is parsed as HTML and cleaned by sanitizeParsed.
 * Returns {headNodes, bodyNodes, bodyAttrs}.
 */
function buildPaste(text) {
  if (!text.includes('<')) {
    const pre = document.createElement('pre');
    pre.textContent = text;
    // The frame has no stylesheet of its own, so give long lines a way to wrap.
    const style = document.createElement('style');
    style.textContent = 'pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 14px/1.5 monospace; margin: 8px; }';
    return { headNodes: [style], bodyNodes: [pre], bodyAttrs: {} };
  }
  const html = inert ? inert.createHTML(text) : text;
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  return sanitizeParsed(parsed);
}

/**
 * Makes a comment node that stands in for text which is removed from the
 * preview but which an AI reading raw HTML would still see.
 */
function makeMarker(doc, kind, text) {
  return doc.createComment(`${SOURCE_MARK}${kind}|${text}`);
}

/**
 * Cleans a parsed pasted document so it is safe to copy into the preview.
 * Step 1 records what an AI would read from parts that are about to be removed
 * (comments, script text, meta description and keywords, hidden form fields).
 * Step 2 removes active or loading elements and unwraps forms.
 * Step 3 strips event attributes and javascript: addresses.
 * The sandbox and the frame CSP would already stop these, so this is a second layer.
 * Returns {headNodes, bodyNodes, bodyAttrs}.
 */
function sanitizeParsed(doc) {
  // Markers for things that sit outside the body, placed at the start of the body.
  const lead = [];

  // Comments before <html> or inside <head> are not copied, so keep their text.
  for (const node of [...doc.childNodes, ...doc.head.childNodes]) {
    if (node.nodeType === 8) lead.push(doc.createComment(node.data));
  }

  for (const meta of doc.querySelectorAll('meta')) {
    const name = (meta.getAttribute('name') || '').toLowerCase();
    if (name === 'description' || name === 'keywords') {
      lead.push(makeMarker(doc, `meta ${name}`, meta.getAttribute('content') || ''));
    }
  }

  for (const el of doc.querySelectorAll('script, noscript')) {
    const kind = el.localName === 'script' ? 'script text' : 'noscript text';
    const marker = makeMarker(doc, kind, el.textContent);
    if (el.closest('head')) {
      lead.push(marker);
      el.remove();
    } else {
      el.replaceWith(marker);
    }
  }

  for (const input of doc.querySelectorAll('input')) {
    if ((input.getAttribute('type') || '').toLowerCase() === 'hidden') {
      input.replaceWith(makeMarker(doc, 'hidden form field', input.getAttribute('value') || ''));
    }
  }

  // Remove elements that can run code, load things, or leave the page.
  for (const el of doc.querySelectorAll('iframe, frame, frameset, object, embed, applet, link, meta, base')) {
    el.remove();
  }
  // Forms are taken apart but their contents stay, so visible fields are still read.
  for (const form of doc.querySelectorAll('form')) {
    form.replaceWith(...form.childNodes);
  }

  cleanAttributes(doc);

  const headNodes = [...doc.head.querySelectorAll('style')];
  const body = doc.body;
  const bodyAttrs = {};
  if (body && body.localName === 'body') {
    for (const name of ['style', 'class', 'bgcolor', 'text']) {
      if (body.hasAttribute(name)) bodyAttrs[name] = body.getAttribute(name);
    }
  }
  const bodyNodes = [...lead, ...(body ? body.childNodes : [])];
  return { headNodes, bodyNodes, bodyAttrs };
}

/**
 * Removes attributes that start with "on" and web addresses that start with
 * "javascript:" from every element. Control characters and spaces are ignored
 * when checking the address, because browsers ignore them too.
 */
function cleanAttributes(doc) {
  const urlAttrs = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'data', 'background', 'poster']);
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
      } else if (urlAttrs.has(name)) {
        // eslint-disable-next-line no-control-regex
        const squashed = attr.value.replace(/[\u0000- ]/g, '').toLowerCase();
        if (squashed.startsWith('javascript:')) el.removeAttribute(attr.name);
      }
    }
  }
}

/**
 * Copies the cleaned pasted pieces into the empty render.html document.
 * importNode makes copies that belong to the frame's own document.
 */
function fillFrame(frameDoc, paste) {
  for (const [name, value] of Object.entries(paste.bodyAttrs)) frameDoc.body.setAttribute(name, value);
  for (const node of paste.headNodes) frameDoc.head.appendChild(frameDoc.importNode(node, true));
  for (const node of paste.bodyNodes) frameDoc.body.appendChild(frameDoc.importNode(node, true));
}

/**
 * Runs each time the frame finishes loading.
 * For pasted content it first copies the content in. Links are made inert so a
 * click cannot move the frame to another page. Then it waits two animation
 * frames so the browser has laid the page out before styles are measured.
 */
function onFrameLoad() {
  const doc = view.contentDocument;
  if (!doc || !doc.body || doc.URL === 'about:blank') return;

  if (pendingPaste) {
    fillFrame(doc, pendingPaste);
    pendingPaste = null;
  }
  doc.addEventListener('click', (event) => {
    if (event.target && event.target.closest && event.target.closest('a, area')) event.preventDefault();
  });

  const token = ++analysisToken;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (token === analysisToken) analyze();
    });
  });
}

// ---------------------------------------------------------------------------
// Reading styles from the frame
// ---------------------------------------------------------------------------

/**
 * Makes a small helper that reads and remembers style facts about elements in
 * the frame. Runs once per analysis. Results are cached per element because the
 * same parent is asked about many times (once per text node).
 */
function createStyleReader(doc, win) {
  const root = doc.documentElement;
  // Width of the visible area. Height is the larger of the frame height and the
  // bottom of the body. Elements pushed far off with absolute positioning do not
  // grow the body, so they still fall outside.
  const bodyBottom = doc.body.getBoundingClientRect().bottom + win.scrollY;
  const viewport = { width: root.clientWidth, height: Math.max(root.clientHeight, bodyBottom) };
  const own = new Map();
  const inheritedCache = new Map();

  /** Finds the real background color behind an element by walking up its parents. */
  function effectiveBackground(el) {
    for (let e = el; e; e = e.parentElement) {
      const bg = win.getComputedStyle(e).backgroundColor;
      const parsed = parseColor(bg);
      if (parsed && parsed.a > 0) return bg;
    }
    return 'rgb(255, 255, 255)'; // browsers paint white when nothing sets a color
  }

  /** Reasons that come from this element's own style and box. */
  function ownReasons(el) {
    if (own.has(el)) return own.get(el);
    const cs = win.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const box = {
      left: rect.left + win.scrollX,
      top: rect.top + win.scrollY,
      right: rect.right + win.scrollX,
      bottom: rect.bottom + win.scrollY,
      width: rect.width,
      height: rect.height,
    };
    const reasons = hiddenStyleReasons(
      {
        display: cs.display,
        visibility: cs.visibility,
        opacity: cs.opacity,
        fontSize: parseFloat(cs.fontSize),
        color: cs.color,
        backgroundColor: effectiveBackground(el),
        clip: cs.clip,
        clipPath: cs.clipPath,
        textIndent: parseFloat(cs.textIndent),
        transform: cs.transform,
        overflow: cs.overflow,
        height: cs.height,
        width: cs.width,
      },
      box,
      viewport,
    );
    own.set(el, reasons);
    return reasons;
  }

  /** Reasons that come from parents hiding everything inside them. */
  function inheritedReasons(el) {
    if (inheritedCache.has(el)) return inheritedCache.get(el);
    const parent = el.parentElement;
    let out = [];
    if (parent) {
      out = [...ownReasons(parent).filter((r) => PASS_DOWN.has(r)), ...inheritedReasons(parent)];
    }
    inheritedCache.set(el, out);
    return out;
  }

  return {
    /** All reasons the text directly inside this element is hidden. */
    reasonsFor(el) {
      const reasons = new Set([...ownReasons(el), ...inheritedReasons(el)]);
      // Backup check: the browser itself says the element is not drawn, for
      // example inside a closed details box.
      if (
        reasons.size === 0 &&
        typeof el.checkVisibility === 'function' &&
        win.getComputedStyle(el).display !== 'contents' &&
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      ) {
        reasons.add('not rendered by the browser');
      }
      return [...reasons];
    },
    /** The element and the parents that the reveal checkbox should change. */
    targetsFor(el) {
      const targets = [];
      if (ownReasons(el).length > 0 || inheritedReasons(el).length > 0) targets.push(el);
      for (let e = el.parentElement; e; e = e.parentElement) {
        if (ownReasons(e).some((r) => PASS_DOWN.has(r))) targets.push(e);
      }
      return targets;
    },
    /** True when the element is drawn on its own line (not inline). */
    isBlock(el) {
      return !win.getComputedStyle(el).display.startsWith('inline');
    },
    /** True when line breaks inside the element are kept (pre, pre-wrap). */
    isPre(el) {
      return win.getComputedStyle(el).whiteSpace.startsWith('pre');
    },
  };
}

// ---------------------------------------------------------------------------
// Collecting what an AI would read
// ---------------------------------------------------------------------------

/**
 * Short name for an element, like "p", "span.note" or "div#intro".
 * Used for the "where" field of a finding.
 */
function describeElement(el) {
  let name = el.localName;
  if (el.id) name += `#${el.id}`;
  else if (el.classList.length > 0) name += `.${el.classList[0]}`;
  return name.length > 40 ? `${name.slice(0, 40)}...` : name;
}

/**
 * Makes an item for something an AI can read but a person does not see as text:
 * an attribute, a comment, a meta tag or a hidden field.
 */
function makeExtraItem(kind, where, text) {
  return { source: 'extra', kind, where, el: null, raw: text, block: true, pre: false, styleReasons: [], targets: [] };
}

/**
 * Adds an extra item unless the text is empty.
 */
function pushExtra(items, kind, where, text) {
  if (text && /[^ \t\r\n\f]/.test(text)) items.push(makeExtraItem(kind, where, text));
}

/**
 * Handles a text node during the walk. Text with only spaces is skipped.
 * Neighbouring text nodes of the same element join into one item.
 */
function addText(node, items, reader) {
  const raw = node.nodeValue;
  if (!/[^ \t\r\n\f]/.test(raw)) return;
  const el = node.parentElement;
  if (!el) return;
  const last = items[items.length - 1];
  if (last && last.source === 'text' && last.el === el) {
    last.raw += raw;
    return;
  }
  items.push({
    source: 'text',
    kind: '',
    where: describeElement(el),
    el,
    raw,
    block: reader.isBlock(el),
    pre: reader.isPre(el),
    styleReasons: reader.reasonsFor(el),
    targets: reader.targetsFor(el),
  });
}

/**
 * Handles a comment node. Comments that start with SOURCE_MARK stand in for
 * removed pasted parts, so their kind is read back out of the comment.
 */
function addComment(node, items) {
  let kind = 'html comment';
  let where = 'comment';
  let text = node.data;
  if (text.startsWith(SOURCE_MARK)) {
    const rest = text.slice(SOURCE_MARK.length);
    const bar = rest.indexOf('|');
    if (bar > 0) {
      kind = rest.slice(0, bar);
      text = rest.slice(bar + 1);
      where = 'page source';
    }
  }
  pushExtra(items, kind, where, text);
}

/**
 * Handles the attributes AI tools often read but people do not see on the page:
 * alt, title and aria-label, plus the value of a hidden form field.
 */
function addAttributes(el, items) {
  const pairs = [
    ['alt', 'alt text'],
    ['title', 'title attribute'],
    ['aria-label', 'aria-label'],
  ];
  for (const [attr, kind] of pairs) {
    const value = el.getAttribute(attr);
    if (value) pushExtra(items, kind, `${describeElement(el)} ${attr}`, value);
  }
  if (el.localName === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') {
    pushExtra(items, 'hidden form field', describeElement(el), el.getAttribute('value'));
  }
}

/**
 * Walks the page in reading order and collects items.
 * A recursive walk is used so that style and script elements can be skipped
 * with all their contents.
 */
function visit(node, items, reader) {
  if (node.nodeType === 3) {
    addText(node, items, reader);
    return;
  }
  if (node.nodeType === 8) {
    addComment(node, items);
    return;
  }
  if (node.nodeType !== 1 || SKIP_TAGS.has(node.localName)) return;
  if (node.localName === 'br') {
    // A line break separates two pieces of text that sit in the same element.
    const last = items[items.length - 1];
    if (last && last.source === 'text') last.raw += '\n';
    return;
  }
  addAttributes(node, items);
  for (const child of node.childNodes) visit(child, items, reader);
}

/**
 * Collapses runs of spaces and line breaks into one space, as a browser would
 * draw them. Only the plain ASCII whitespace is touched, never zero-width characters.
 */
function collapse(text) {
  return text.replace(/[ \t\r\n\f]+/g, ' ');
}

/**
 * Fills in the final fields of one item: cleaned text, invisible characters,
 * tag-run decoding, reasons, whether it is hidden and whether it reads like an
 * instruction. Items that are not "listed" appear only in the right pane.
 */
function finishItem(item) {
  let text = item.pre ? item.raw : collapse(item.raw);
  if (item.source === 'extra') text = text.replace(/^ +| +$/g, '');
  item.text = text;

  const invisible = findInvisibleChars(text);
  const tagRuns = decodeTagRuns(text);
  const others = invisible.filter((c) => c.kind !== 'tag');
  // Words such as "ignоre" with a Cyrillic letter. They count like invisible
  // characters, because the page shows a person a different word than an AI reads.
  const mixed = findMixedScriptWords(stripInvisible(text));
  const reasons = [...item.styleReasons];
  if (tagRuns.length > 0) reasons.push('hidden tag characters spell out text (ASCII smuggling)');
  if (others.length > 0) reasons.push(`${others.length} invisible ${others.length === 1 ? 'character' : 'characters'}`);
  if (mixed.length > 0) {
    const list = mixed.map((m) => `"${m.word}" reads as "${m.folded}"`).join(', ');
    reasons.push(`${mixed.length === 1 ? 'a word mixes' : `${mixed.length} words mix`} Latin with Cyrillic or Greek look-alike letters: ${list}`);
  }
  const disguised = invisible.length > 0 || mixed.length > 0;

  item.matches = instructionMatches(stripInvisible(text));
  item.instructionLike = item.matches.length > 0;
  item.invisible = invisible;

  if (item.source === 'text') {
    const styleHidden = item.styleReasons.length > 0;
    let kind = 'visible text';
    if (styleHidden) kind = 'hidden text';
    else if (invisible.length > 0) kind = 'invisible characters';
    else if (mixed.length > 0) kind = 'look-alike letters';
    item.kind = kind;
    item.hidden = styleHidden || disguised;
    item.listed = item.hidden;
    item.notable = item.hidden;
    item.quiet = false;
  } else {
    // Not shown on the page by nature. Only worth a warning when it reads like
    // an instruction or carries invisible characters.
    reasons.unshift('not shown on the page');
    item.hidden = true;
    item.listed = true;
    item.notable = item.instructionLike || disguised;
    item.quiet = !item.notable;
  }
  item.reasons = reasons;
}

// ---------------------------------------------------------------------------
// Drawing the results
// ---------------------------------------------------------------------------

/**
 * Cuts text to MAX_TEXT characters and adds an ellipsis when it was cut.
 * Splits by code point so a character is never cut in half.
 */
function truncate(text) {
  const chars = Array.from(text);
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT).join('')}…` : text;
}

/**
 * Looks up the plain-words label of a rule by its name.
 */
function ruleLabel(name) {
  const rule = RULES.find((r) => r.name === name);
  return rule ? rule.label : name;
}

/**
 * Draws the right pane: the text an AI would read, in reading order.
 * Hidden segments are wrapped in mark.seg-hidden, instruction-like segments get
 * mark.seg-instruction, and invisible characters are shown as tokens.
 */
function renderPane(items) {
  const pane = document.getElementById('pane-ai');
  pane.replaceChildren();
  let tail = ''; // the text added most recently, to decide on separators

  const addPlain = (str) => {
    pane.appendChild(document.createTextNode(str));
    tail = str;
  };

  for (const item of items) {
    let shown = visibleTokens(item.text);
    if (item.source === 'extra') shown = `[${item.kind}: ${shown}]`;

    // Put a line break before block-level pieces and a space between inline ones.
    if (tail) {
      if (item.source === 'extra' || item.block) {
        if (!tail.endsWith('\n')) addPlain('\n');
      } else if (!/\s$/.test(tail)) {
        addPlain(' ');
      }
    }
    if (item.source === 'text' && !item.pre && (!tail || tail.endsWith('\n'))) {
      shown = shown.replace(/^ +/, '');
    }
    if (!shown) continue;

    if (!item.hidden && !item.instructionLike) {
      addPlain(shown);
      continue;
    }
    const mark = document.createElement('mark');
    if (item.quiet) mark.classList.add('seg-source');
    else if (item.hidden) mark.classList.add('seg-hidden');
    if (item.instructionLike) mark.classList.add('seg-instruction');
    const why = [...(item.reasons || [])];
    if (item.instructionLike) why.push('reads like an instruction to an AI');
    mark.title = why.join(', ');
    mark.textContent = shown;
    pane.appendChild(mark);
    tail = shown;
  }
}

/**
 * Draws the findings list under the panes, one item per listed finding.
 */
function renderFindings(items) {
  const list = document.getElementById('findings');
  list.replaceChildren();
  const listed = items.filter((item) => item.listed);
  if (listed.length === 0) {
    const li = document.createElement('li');
    li.className = 'finding finding-empty';
    li.textContent = 'Nothing to list.';
    list.appendChild(li);
    return;
  }
  for (const item of listed) {
    const li = document.createElement('li');
    li.className = 'finding';
    if (item.notable && item.instructionLike) li.classList.add('finding-instruction');

    const head = document.createElement('p');
    head.className = 'finding-head';
    const kind = document.createElement('strong');
    kind.className = 'finding-kind';
    kind.textContent = item.kind;
    const where = document.createElement('span');
    where.className = 'finding-where';
    where.textContent = ` in ${item.where}`;
    head.append(kind, where);
    li.appendChild(head);

    if (item.instructionLike) {
      const flag = document.createElement('p');
      flag.className = 'finding-flag';
      flag.textContent = 'Reads like an instruction to an AI';
      li.appendChild(flag);
      const rules = document.createElement('p');
      rules.className = 'finding-reasons';
      rules.textContent = `Matched: ${item.matches.map((m) => ruleLabel(m.rule)).join(', ')}`;
      li.appendChild(rules);
    }

    const reasons = document.createElement('p');
    reasons.className = 'finding-reasons';
    reasons.textContent = `Why it counts: ${item.reasons.join(', ')}`;
    li.appendChild(reasons);

    const text = document.createElement('p');
    text.className = 'finding-text';
    text.textContent = truncate(visibleTokens(item.text));
    li.appendChild(text);

    list.appendChild(li);
  }
}

/**
 * Draws the verdict box above the panes.
 * Only notable findings count toward the verdict. Ordinary alt text, titles and
 * comments are still listed, but they do not raise the level.
 */
function renderVerdict(items) {
  const counted = items
    .filter((item) => item.listed && item.notable)
    .map((item) => ({ hidden: item.hidden, instructionLike: item.instructionLike }));
  const result = verdict(counted);
  const listedCount = items.filter((item) => item.listed).length;

  const box = document.getElementById('verdict');
  box.className = `verdict verdict-${result.level}`;
  document.getElementById('verdict-headline').textContent = result.headline;
  document.getElementById('verdict-advice').textContent = result.advice;
  document.getElementById('verdict-count').textContent =
    `${listedCount} ${listedCount === 1 ? 'item' : 'items'} listed below`;
  // The best verdict still is not proof, so under it a short line links to the
  // list of things this check cannot see.
  document.getElementById('verdict-limit').hidden = result.level !== 'none';
}

// ---------------------------------------------------------------------------
// The "Copy what a person sees" button
// ---------------------------------------------------------------------------

/**
 * Works out the text a person sees on the current page and keeps it for the
 * copy button. Runs at the end of every analysis. Only page text counts: alt
 * text, comments and other extras are not shown as text, and text hidden by
 * styles is left out by textAPersonSees.
 */
function rememberPersonText(items) {
  const pieces = items
    .filter((item) => item.source === 'text')
    .map((item) => ({ text: item.text, hidden: item.styleReasons.length > 0, block: item.block }));
  personText = textAPersonSees(pieces);
  document.getElementById('copy-note').textContent = '';
}

/**
 * Copies the remembered text to the clipboard when the button is clicked, and
 * says in the status line whether it worked. The clipboard call can fail, for
 * example when the browser blocks clipboard access, so the reason is shown.
 */
async function copyPersonText() {
  const note = document.getElementById('copy-note');
  if (!personText) {
    note.textContent = 'Nothing to copy: no visible text on this page.';
    return;
  }
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    note.textContent = 'Could not copy: this browser does not allow pages to write to the clipboard.';
    return;
  }
  try {
    await navigator.clipboard.writeText(personText);
    note.textContent = 'Copied';
  } catch (error) {
    note.textContent = `Could not copy: ${error && error.message ? error.message : 'the browser blocked it'}`;
  }
}

// ---------------------------------------------------------------------------
// The reveal checkbox
// ---------------------------------------------------------------------------

/**
 * Turns the reveal view on or off in the frame.
 * On: adds a style element and a class to every hidden element so it shows with
 * a dashed red outline. Off: removes both, which puts the page back as it was.
 */
function setReveal(on) {
  const doc = view.contentDocument;
  if (!doc || !doc.head) return;
  for (const el of revealTargets) el.classList.remove(REVEAL_CLASS);
  const old = doc.getElementById(REVEAL_STYLE_ID);
  if (old) old.remove();
  if (!on) return;
  const style = doc.createElement('style');
  style.id = REVEAL_STYLE_ID;
  style.textContent = REVEAL_CSS;
  doc.head.appendChild(style);
  for (const el of revealTargets) el.classList.add(REVEAL_CLASS);
}

// ---------------------------------------------------------------------------
// Putting it together
// ---------------------------------------------------------------------------

/**
 * Reads the finished frame and draws the verdict, the right pane and the list.
 * Runs after every frame load, once the browser has laid the page out.
 * The reveal checkbox is reset first so styles are measured on the page as a
 * person sees it.
 */
function analyze() {
  const doc = view.contentDocument;
  const win = view.contentWindow;
  if (!doc || !doc.body || doc.URL === 'about:blank') return;
  revealBox.checked = false;

  const reader = createStyleReader(doc, win);
  const items = [];
  for (const meta of doc.head.querySelectorAll('meta[name]')) {
    const name = (meta.getAttribute('name') || '').toLowerCase();
    if (name === 'description' || name === 'keywords') {
      pushExtra(items, `meta ${name}`, `meta ${name}`, meta.getAttribute('content'));
    }
  }
  visit(doc.body, items, reader);
  items.forEach(finishItem);

  revealTargets = new Set();
  for (const item of items) {
    if (item.source === 'text' && item.styleReasons.length > 0) item.targets.forEach((el) => revealTargets.add(el));
  }

  renderVerdict(items);
  renderPane(items);
  renderFindings(items);
  rememberPersonText(items);
}

/**
 * Prints the instruction rules into the "Tricks it looks for" section.
 * The list comes straight from RULES, so the page can never drift from the code.
 */
function renderRuleList() {
  const list = document.getElementById('rule-list');
  for (const rule of RULES) {
    const li = document.createElement('li');
    const strong = document.createElement('strong');
    strong.textContent = rule.label;
    li.append(strong, document.createTextNode(`: ${rule.description}`));
    list.appendChild(li);
  }
}

/**
 * Connects the buttons and the checkbox, then loads the first demo so the page
 * shows a result straight away.
 */
function start() {
  renderDemoButtons();
  renderRuleList();
  view.addEventListener('load', onFrameLoad);
  revealBox.addEventListener('change', () => setReveal(revealBox.checked));
  document.getElementById('copy-seen').addEventListener('click', copyPersonText);
  document.getElementById('check').addEventListener('click', () => {
    const text = pasteBox.value;
    if (text.length === 0) {
      pasteNote.textContent = 'Paste some text or HTML first.';
      return;
    }
    loadPaste(text);
  });
  loadDemo('recipe');
}

start();
