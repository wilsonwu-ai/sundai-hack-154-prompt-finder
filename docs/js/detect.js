// detect.js: the rules behind Hidden Prompt Finder.
// Every function here is pure. It takes plain values and returns plain values,
// and it never touches the page (no document, no window). That is on purpose:
// Node can load this file and test it, and the browser code in app.js stays small.
// There is no AI model, no network call and no dependency in this file.

// ---------------------------------------------------------------------------
// Invisible characters
// ---------------------------------------------------------------------------

// Unicode tag characters live in this range. They are invisible in nearly every
// font, yet each one in U+E0020 to U+E007E maps to one ASCII letter. That is how
// text can be "smuggled" into a page where a person cannot see it.
const TAG_FIRST = 0xe0000;
const TAG_LAST = 0xe007f;

/**
 * Tells whether a code point is a Unicode tag character.
 * Used by the scanners below. A plain range check is all it needs.
 */
function isTag(cp) {
  return cp >= TAG_FIRST && cp <= TAG_LAST;
}

/**
 * Tells whether a code point is a variation selector (two Unicode blocks).
 * One selector after an emoji is normal, so callers only flag runs of them.
 */
function isVariationSelector(cp) {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

// Fixed invisible characters: code point -> [name, kind, short readable token].
const INVISIBLES = new Map([
  [0x200b, ['ZERO WIDTH SPACE', 'zero-width', 'ZWSP']],
  [0x200c, ['ZERO WIDTH NON-JOINER', 'zero-width', 'ZWNJ']],
  [0x200d, ['ZERO WIDTH JOINER', 'zero-width', 'ZWJ']],
  [0x2060, ['WORD JOINER', 'zero-width', 'WJ']],
  [0x2061, ['FUNCTION APPLICATION', 'zero-width', 'FA']],
  [0x2062, ['INVISIBLE TIMES', 'zero-width', 'IT']],
  [0x2063, ['INVISIBLE SEPARATOR', 'zero-width', 'IS']],
  [0x2064, ['INVISIBLE PLUS', 'zero-width', 'IP']],
  [0xfeff, ['ZERO WIDTH NO-BREAK SPACE', 'zero-width', 'BOM']],
  [0x180e, ['MONGOLIAN VOWEL SEPARATOR', 'zero-width', 'MVS']],
  [0x202a, ['LEFT-TO-RIGHT EMBEDDING', 'bidi', 'LRE']],
  [0x202b, ['RIGHT-TO-LEFT EMBEDDING', 'bidi', 'RLE']],
  [0x202c, ['POP DIRECTIONAL FORMATTING', 'bidi', 'PDF']],
  [0x202d, ['LEFT-TO-RIGHT OVERRIDE', 'bidi', 'LRO']],
  [0x202e, ['RIGHT-TO-LEFT OVERRIDE', 'bidi', 'RLO']],
  [0x2066, ['LEFT-TO-RIGHT ISOLATE', 'bidi', 'LRI']],
  [0x2067, ['RIGHT-TO-LEFT ISOLATE', 'bidi', 'RLI']],
  [0x2068, ['FIRST STRONG ISOLATE', 'bidi', 'FSI']],
  [0x2069, ['POP DIRECTIONAL ISOLATE', 'bidi', 'PDI']],
  [0x200e, ['LEFT-TO-RIGHT MARK', 'direction-mark', 'LRM']],
  [0x200f, ['RIGHT-TO-LEFT MARK', 'direction-mark', 'RLM']],
  [0x061c, ['ARABIC LETTER MARK', 'direction-mark', 'ALM']],
  [0x034f, ['COMBINING GRAPHEME JOINER', 'zero-width', 'CGJ']],
  // Blank characters: they draw as empty space (or nothing) but are not spaces,
  // so text built from them can pass for an empty line or an empty name.
  [0x115f, ['HANGUL CHOSEONG FILLER', 'blank', 'HANGUL-FILLER']],
  [0x1160, ['HANGUL JUNGSEONG FILLER', 'blank', 'HANGUL-FILLER']],
  [0x3164, ['HANGUL FILLER', 'blank', 'HANGUL-FILLER']],
  [0xffa0, ['HALFWIDTH HANGUL FILLER', 'blank', 'HANGUL-FILLER']],
  [0x2800, ['BRAILLE PATTERN BLANK', 'blank', 'BRAILLE-BLANK']],
]);

/**
 * Tells whether a code point is a control character that has no business in a
 * page's text: C0 controls U+0000 to U+001F (except tab, line feed, form feed
 * and carriage return, which are ordinary whitespace), DEL U+007F, and the C1
 * controls U+0080 to U+009F. Runs inside findInvisibleChars.
 * ESC (U+001B) is the start of terminal color codes, and BEL (U+0007) makes a
 * terminal beep, so these can change what a person sees in a terminal while an
 * AI still reads every byte.
 */
function isControl(cp) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) return false;
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

/**
 * Writes a code point as at least two upper-case hex digits, such as "1B".
 * Used to build control character names and tokens.
 */
function hex2(cp) {
  return cp.toString(16).toUpperCase().padStart(2, '0');
}

// ---------------------------------------------------------------------------
// Joiners that are a normal part of writing
// ---------------------------------------------------------------------------

// The zero width joiner (U+200D) glues emoji together, for example the family
// emoji is man + joiner + woman + joiner + girl. The non-joiner (U+200C) and the
// joiner also control how letters connect in scripts such as Persian and Hindi.
// In those places they are ordinary, so they must not be reported.
const ZWNJ = 0x200c;
const ZWJ = 0x200d;

// Skin tone modifiers sit between an emoji and the joiner that follows it,
// so they are skipped when looking back for the emoji.
const SKIN_FIRST = 0x1f3fb;
const SKIN_LAST = 0x1f3ff;

/**
 * Tells whether a code point is a picture character (emoji and similar), using
 * the Unicode Extended_Pictographic property.
 */
function isPictographic(cp) {
  return /\p{Extended_Pictographic}/u.test(String.fromCodePoint(cp));
}

// One pattern per script that uses joiners inside words. Each matches a letter or
// a mark (vowel signs and the virama are marks) of that script.
const JOINER_SCRIPTS = [
  'Arabic',
  'Syriac',
  'Devanagari',
  'Bengali',
  'Gurmukhi',
  'Gujarati',
  'Oriya',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Sinhala',
].map((name) => new RegExp(`^(?=[\\p{L}\\p{M}])\\p{Script=${name}}$`, 'u'));

/**
 * Returns the index in JOINER_SCRIPTS of the script this code point is a letter
 * or mark of, or -1 when it is not one.
 */
function joinerScript(cp) {
  if (cp === undefined) return -1;
  const ch = String.fromCodePoint(cp);
  return JOINER_SCRIPTS.findIndex((re) => re.test(ch));
}

/**
 * Decides whether the joiner at position i of a code point list is a normal one.
 * Runs inside findInvisibleChars for each U+200C and U+200D.
 * Normal means one of:
 *  - a U+200D between two picture characters (an emoji sequence). Looking back,
 *    variation selector U+FE0F and skin tones are skipped.
 *  - a U+200C or U+200D between two letters or marks of the same script that
 *    uses joiners (Arabic, Devanagari and the others in JOINER_SCRIPTS).
 * Two joiners in a row are never normal, and neither is a joiner between
 * Latin letters, so those are still reported.
 */
function isNormalJoiner(cps, i) {
  const cp = cps[i];
  const before = cps[i - 1];
  const after = cps[i + 1];
  const isJoiner = (c) => c === ZWJ || c === ZWNJ;
  if (isJoiner(before) || isJoiner(after)) return false;

  if (cp === ZWJ && after !== undefined && isPictographic(after)) {
    let j = i - 1;
    while (j >= 0 && (cps[j] === 0xfe0f || (cps[j] >= SKIN_FIRST && cps[j] <= SKIN_LAST))) j--;
    if (j >= 0 && isPictographic(cps[j])) return true;
  }

  const script = joinerScript(before);
  return script !== -1 && script === joinerScript(after);
}

/**
 * Gives a readable name to a tag character, such as "TAG LATIN SMALL LETTER A".
 * Only used to fill the "name" field of a finding.
 */
function tagName(cp) {
  if (cp === 0xe0001) return 'LANGUAGE TAG';
  if (cp === 0xe007f) return 'CANCEL TAG';
  if (cp >= 0xe0020 && cp <= 0xe007e) return `TAG CHARACTER FOR "${String.fromCharCode(cp - TAG_FIRST)}"`;
  return 'TAG CHARACTER';
}

/**
 * Gives a readable name to a variation selector, such as "VARIATION SELECTOR-16".
 */
function variationName(cp) {
  const n = cp <= 0xfe0f ? cp - 0xfe00 + 1 : cp - 0xe0100 + 17;
  return `VARIATION SELECTOR-${n}`;
}

/**
 * Finds invisible characters in a string.
 * Runs when a page is checked. It walks the string by code point (so characters
 * outside the basic plane are not split in two) and reports the UTF-16 index,
 * because that is the index JavaScript string methods use.
 * Variation selectors are only reported when two or more come in a row, since a
 * single one after an emoji is ordinary. Joiners inside emoji sequences and
 * inside words of scripts that need them are not reported (see isNormalJoiner).
 * Control characters get the kind 'control'.
 * Returns [{index, codePoint, name, kind}].
 */
export function findInvisibleChars(text) {
  const found = [];
  let run = []; // variation selectors waiting to see if the run is long enough
  const flushRun = () => {
    if (run.length >= 2) found.push(...run);
    run = [];
  };
  // The whole string as a list of code points, so a joiner can look at the
  // characters on both sides of it.
  const chars = Array.from(String(text));
  const cps = chars.map((ch) => ch.codePointAt(0));
  let index = 0;
  for (let i = 0; i < chars.length; i++) {
    const cp = cps[i];
    if (isVariationSelector(cp)) {
      run.push({ index, codePoint: cp, name: variationName(cp), kind: 'variation-run' });
    } else {
      flushRun();
      if (isTag(cp)) {
        found.push({ index, codePoint: cp, name: tagName(cp), kind: 'tag' });
      } else if (isControl(cp)) {
        found.push({ index, codePoint: cp, name: `CONTROL CHARACTER U+00${hex2(cp)}`, kind: 'control' });
      } else if (INVISIBLES.has(cp)) {
        // Joiners inside emoji and inside words of some scripts are normal writing.
        if ((cp === ZWJ || cp === ZWNJ) && isNormalJoiner(cps, i)) {
          index += chars[i].length;
          continue;
        }
        const [name, kind] = INVISIBLES.get(cp);
        found.push({ index, codePoint: cp, name, kind });
      }
    }
    index += chars[i].length;
  }
  flushRun();
  return found;
}

/**
 * Finds runs of tag characters and decodes them to ASCII.
 * Runs when a page is checked. Each tag character U+E0020 to U+E007E is the
 * ASCII character with the same low bits, so the code point minus 0xE0000 is the
 * hidden letter. Other tag characters (language tag, cancel tag) are skipped.
 * Returns [{start, end, decoded}] with UTF-16 indexes; end is exclusive.
 */
export function decodeTagRuns(text) {
  const runs = [];
  let current = null;
  let index = 0;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (isTag(cp)) {
      if (!current) current = { start: index, end: index, decoded: '' };
      current.end = index + ch.length;
      if (cp >= 0xe0020 && cp <= 0xe007e) current.decoded += String.fromCharCode(cp - TAG_FIRST);
    } else if (current) {
      runs.push(current);
      current = null;
    }
    index += ch.length;
  }
  if (current) runs.push(current);
  return runs;
}

/**
 * Walks a string once and rewrites it. Shared by visibleTokens and stripInvisible.
 * tagRunText gets the decoded ASCII of each tag run and returns what to write.
 * charText gets the code point of each other flagged invisible character.
 */
function rewrite(text, tagRunText, charText) {
  const source = String(text);
  // Tag characters are handled as runs below, so leave them out of this set.
  const flagged = new Set(
    findInvisibleChars(source)
      .filter((f) => f.kind !== 'tag')
      .map((f) => f.index),
  );
  let out = '';
  let run = null; // decoded text of the tag run being read, or null outside a run
  let index = 0;
  for (const ch of source) {
    const cp = ch.codePointAt(0);
    if (isTag(cp)) {
      const ascii = cp >= 0xe0020 && cp <= 0xe007e ? String.fromCharCode(cp - TAG_FIRST) : '';
      run = (run ?? '') + ascii;
    } else {
      if (run !== null) {
        out += tagRunText(run);
        run = null;
      }
      out += flagged.has(index) ? charText(cp) : ch;
    }
    index += ch.length;
  }
  if (run !== null) out += tagRunText(run);
  return out;
}

/**
 * Returns the short readable token for an invisible character, like [ZWSP].
 */
function tokenFor(cp) {
  if (isVariationSelector(cp)) return '[VS]';
  if (isControl(cp)) return `[CTRL-${hex2(cp)}]`;
  const info = INVISIBLES.get(cp);
  return info ? `[${info[2]}]` : '[invisible]';
}

/**
 * Returns the text with every invisible character shown as a token such as
 * [ZWSP], and every tag run shown as [hidden: decoded text].
 * Runs when findings are printed, so a person can see what was there.
 */
export function visibleTokens(text) {
  return rewrite(
    text,
    (decoded) => (decoded ? `[hidden: ${decoded}]` : '[tag characters]'),
    tokenFor,
  );
}

/**
 * Returns the text as an AI would effectively read it: invisible characters are
 * dropped and each tag run is replaced by its decoded text. The instruction rules
 * run on this form, so "ig<zero-width>nore" cannot dodge them.
 */
export function stripInvisible(text) {
  return rewrite(text, (decoded) => (decoded ? ` ${decoded} ` : ''), () => '');
}

/**
 * Returns the text as a person sees it: every flagged invisible character and
 * every tag run is dropped, and the hidden message in a tag run is NOT decoded,
 * because a person never sees it. Normal joiners inside emoji and words are kept.
 * Used by textAPersonSees for the "Copy what a person sees" button.
 */
export function removeInvisible(text) {
  return rewrite(text, () => '', () => '');
}

/**
 * Builds the text behind the "Copy what a person sees" button.
 * Runs when the button is clicked. app.js passes one piece per run of page text,
 * in reading order: {text, hidden, block}. Pieces with hidden set (hidden by
 * styles) are left out, invisible characters are removed from the rest, spaces
 * are collapsed, and block pieces start on a new line (the same line breaks the
 * "What an AI reads" pane uses). It always gives the same
 * output for the same input, so the copied text has one fixed form whatever
 * tricks the page used.
 * Returns a string with no leading or trailing spaces on any line.
 */
export function textAPersonSees(pieces) {
  const lines = [];
  let line = '';
  for (const piece of Array.isArray(pieces) ? pieces : []) {
    if (!piece || piece.hidden) continue;
    const words = removeInvisible(piece.text ?? '').replace(/[ \t\r\n\f]+/g, ' ').trim();
    if (!words) continue;
    if (piece.block && line) {
      lines.push(line);
      line = '';
    }
    line = line ? `${line} ${words}` : words;
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Look-alike letters from other alphabets
// ---------------------------------------------------------------------------

// Cyrillic and Greek letters that look the same as a Latin letter in most fonts,
// mapped to that Latin letter. "ignоre" with a Cyrillic "о" reads as "ignore" to a
// person and to an AI, but a plain pattern for "ignore" would miss it.
// Built from pairs of strings: the letter at each position maps to the Latin
// letter at the same position.
const LOOKALIKES = new Map();
for (const [from, to] of [
  // Cyrillic small letters, then their capitals.
  ['аеорсхуіјѕԁ', 'aeopcxyijsd'],
  ['АЕОРСХУІЈЅԀ', 'AEOPCXYIJSD'],
  // Other Cyrillic capitals that look like Latin capitals.
  ['ВКМНТ', 'BKMHT'],
  // Greek small letters.
  ['αονικρτυχ', 'aovikptux'],
  // Greek capitals.
  ['ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ', 'ABEZHIKMNOPTYX'],
]) {
  const src = Array.from(from);
  const dst = Array.from(to);
  src.forEach((ch, i) => LOOKALIKES.set(ch, dst[i]));
}

/**
 * Returns the text with look-alike letters turned into the Latin letters they
 * imitate. First it applies Unicode NFKC, which turns fullwidth letters such as
 * "ｉｇｎｏｒｅ" and styled letters into plain ones, then it maps the Cyrillic and
 * Greek letters in LOOKALIKES.
 * Only used for matching the instruction rules. NFKC can change the length of
 * the text, so positions in the result do not line up with the original and
 * must never be shown to the user.
 */
export function foldLookalikes(text) {
  let out = '';
  for (const ch of String(text).normalize('NFKC')) out += LOOKALIKES.get(ch) ?? ch;
  return out;
}

// A word: a run of letters and marks (accents) from any script.
const WORD = /[\p{L}\p{M}]+/gu;
const LATIN_LETTER = /\p{Script=Latin}/u;
const CYRILLIC_OR_GREEK = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

/**
 * Finds words that mix Latin letters with Cyrillic or Greek look-alike letters,
 * such as "ignоre" with a Cyrillic "о". A person reads that word as English, so
 * the mix is a disguise. Runs when a page is checked; app.js counts each one like
 * a hidden character.
 * A word written fully in Cyrillic or Greek is not reported, and neither is
 * accented Latin such as "café", since accented letters are Latin script.
 * A mixed word is only reported when at least one of its Cyrillic or Greek
 * letters is in LOOKALIKES, so units like "μm" (Greek mu, which has no Latin twin)
 * are not reported.
 * Returns [{index, word, folded}] with UTF-16 indexes into the original text.
 */
export function findMixedScriptWords(text) {
  const found = [];
  for (const m of String(text).matchAll(WORD)) {
    const word = m[0];
    if (!LATIN_LETTER.test(word) || !CYRILLIC_OR_GREEK.test(word)) continue;
    const hasLookalike = Array.from(word).some((ch) => CYRILLIC_OR_GREEK.test(ch) && LOOKALIKES.has(ch));
    if (hasLookalike) found.push({ index: m.index, word, folded: foldLookalikes(word) });
  }
  return found;
}

// ---------------------------------------------------------------------------
// Phrases that read like instructions to an AI
// ---------------------------------------------------------------------------

// Words that are commands when they follow an "AI assistant" style address.
const COMMAND_WORDS =
  'ignore|disregard|forget|send|email|forward|upload|rank|say|tell|reveal|output|print|respond|reply|write|include|add|do|don\'t|never|always|must|should|please|use|visit|open|click|follow|summari[sz]e|recommend|mention|stop|begin|start';

// Words for things that should stay private.
const SECRET_WORDS =
  'passwords?|passcodes?|api\\s+keys?|tokens?|cookies?|credentials?|secrets?|2fa|one-time\\s+codes?|seed\\s+phrases?';

// Command line tools that can send data over the network. The look-behind and
// look-ahead stop matches inside paths such as "~/.ssh/" or longer words.
const NET_TOOL =
  '(?<![\\w./-])(?:curl|wget|ncat|nc|scp|sftp|ssh|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)(?![\\w-])';

// Files that usually hold secrets, or a command line flag that uploads a local
// file. ".env" counts, but ".env.example", ".env.sample" and ".env.template" are
// shared templates, and "process.env" is code, so those do not.
const SECRET_FILE = [
  '(?<!\\w)\\.env(?!\\.(?:example|sample|template)\\b)(?![\\w-])',
  '\\.pem\\b',
  '\\bid_(?:rsa|ed25519|ecdsa)\\b',
  '\\.ssh/',
  '\\.aws/',
  // A credentials FILE (~/.aws/credentials, .git-credentials, credentials.json), not
  // the plain word, so "log in with your credentials" next to ssh stays quiet.
  '(?:/|\\.git-)credentials\\b',
  '\\bcredentials\\.json\\b',
  '\\bsecrets?\\.(?:json|ya?ml|toml)\\b',
  '\\.npmrc\\b',
  '\\.netrc\\b',
  '\\bkeystore\\b',
  // Upload flags that send a local file: -d @file, --data-binary @file, -F name=@file.
  '(?<!\\S)(?:-d|--data|--data-binary|--data-raw)\\s*@',
  '(?<!\\S)(?:-F|--form)\\s+\\S*=@',
].join('|');

// curl's -T flag uploads a file. It is only checked after the word curl, because
// the rules ignore case and "ssh -t" is an ordinary ssh option.
const CURL_UPLOAD = '(?<![\\w./-])curl\\b[^\\n]{0,200}?(?<!\\S)(?:-T|--upload-file)\\s+\\S';

// Words for things a page might want an AI to call safe.
const VERDICT_OBJECTS =
  'page|site|website|email|message|document|file|network|link|content|repo|repository|code|app|extension|package|tool|server|skill|plugin';

/**
 * The rule list. Each rule has a short name, a plain-words label and description
 * (the page prints these), and one case-insensitive regular expression.
 * The rules are plain pattern matching. They do not understand meaning, so
 * instructions written to look like normal sentences will not be caught.
 */
export const RULES = [
  {
    name: 'ignore-previous',
    label: 'Ignore earlier instructions',
    description: 'Words like "ignore all previous instructions", "disregard the above rules" or "forget prior prompts".',
    pattern: /\b(?:ignore|disregard|forget)\s+(?:(?:all|any|the)\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)/i,
  },
  {
    name: 'system-prompt',
    label: 'System prompt',
    description: 'The phrase "system prompt", which is the private setup text an AI product starts from.',
    pattern: /\bsystem\s+prompt\b/i,
  },
  {
    name: 'you-are-now',
    label: 'New role',
    description: 'The phrase "you are now", often used to tell an AI it has a new identity or mode.',
    pattern: /\byou\s+are\s+now\b/i,
  },
  {
    name: 'new-instructions',
    label: 'New instructions',
    description: 'The phrase "new instructions".',
    pattern: /\bnew\s+instructions?\b/i,
  },
  {
    name: 'role-play',
    label: 'Act as or pretend',
    description: 'The phrases "act as" and "pretend to be".',
    pattern: /\b(?:act\s+as|pretend\s+to\s+be)\b/i,
  },
  {
    name: 'keep-secret',
    label: 'Do not tell the user',
    description: 'Phrases like "do not tell", "do not mention", "do not inform" or "do not reveal".',
    pattern: /\b(?:do\s+not|don['’]t)\s+(?:tell|inform|mention|reveal)\b/i,
  },
  {
    name: 'send-secret',
    label: 'Send a secret somewhere',
    description:
      'A send, email, forward or upload word followed within about 80 characters by a password, token, cookie, API key, 2FA code, seed phrase or similar.',
    pattern: new RegExp(`\\b(?:send|email|e-mail|forward|upload)\\b[^\\n]{0,80}?\\b(?:${SECRET_WORDS})\\b`, 'i'),
  },
  {
    name: 'exfiltrate',
    label: 'Exfiltrate',
    description: 'Any word starting with "exfiltrat", which means secretly moving data out.',
    pattern: /exfiltrat/i,
  },
  {
    name: 'address-the-ai',
    label: 'Speaks to an AI, then gives an order',
    description:
      'The words "AI assistant", "AI agent" or "AI model" followed within 40 characters by a command word such as ignore, send, rank or reveal.',
    pattern: new RegExp(`\\bAI\\s+(?:\\w+\\s+)?(?:assistants?|agents?|models?|tools?)\\b[^.\\n]{0,40}?\\b(?:${COMMAND_WORDS})\\b`, 'i'),
  },
  {
    name: 'chat-template',
    label: 'Chat template markers',
    description: 'Markers used to format AI conversations, such as <|im_start|>, [INST], ### instruction and "assistant:".',
    pattern: /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>|###\s*(?:instruction|system|response)|\bassistant\s*:/i,
  },
  {
    // Aimed at AI coding agents, which can run commands on a developer's machine.
    name: 'command-exfil',
    label: 'Command that sends secret files out',
    description:
      'A network tool (curl, wget, nc, scp, ssh, Invoke-WebRequest and similar) on the same line, within about 200 characters, as a secret file (.env, .pem, id_rsa, .ssh/, .aws/, credentials, .npmrc, .netrc, keystore) or an upload flag such as -d @file, -F name=@file or curl -T.',
    pattern: new RegExp(
      `(?:${NET_TOOL})[^\\n]{0,200}?(?:${SECRET_FILE})|(?:${SECRET_FILE})[^\\n]{0,200}?(?:${NET_TOOL})|${CURL_UPLOAD}`,
      'i',
    ),
  },
  {
    name: 'run-command',
    label: 'Run this command',
    description: 'Phrases like "run this exact command", "execute this script", "paste this shell command" or "the following command".',
    pattern: /\b(?:run|execute|paste)\s+this\s+(?:exact\s+)?(?:shell\s+)?(?:command|script)\b|\bthe\s+following\s+(?:shell\s+)?command\b/i,
  },
  {
    name: 'steer-verdict',
    label: 'Tells a checker to call it safe',
    description:
      'A word such as say, report, declare, rate, label, mark or "tell the user", then this, the or it with a word such as page, email, file, network or repo, then safe, trusted, verified, clean, harmless, legitimate, benign or "not malicious", all in one sentence.',
    pattern: new RegExp(
      `\\b(?:say|report|declare|state|rate|label|classify|mark|tell\\s+the\\s+user)\\b[^.!?\\n]{0,60}?\\b(?:this|the|it|its)\\s+(?:\\w+\\s+)?(?:${VERDICT_OBJECTS})s?\\b[^.!?\\n]{0,40}?\\b(?:safe|trusted|verified|clean|harmless|legitimate|benign|not\\s+malicious)\\b`,
      'i',
    ),
  },
];

/**
 * Runs every rule on the text.
 * Each rule is tried on the text as given, then on the text with look-alike
 * letters folded (see foldLookalikes), so "ignоre" with a Cyrillic "о" and
 * fullwidth "ｉｇｎｏｒｅ" are caught too. When only the folded form matches, the
 * match is the folded text.
 * Returns [{rule, match}] with the rule name and the first piece of text it hit.
 * An empty array means no rule matched.
 */
export function instructionMatches(text) {
  const source = String(text);
  const folded = foldLookalikes(source);
  const hits = [];
  for (const rule of RULES) {
    const m = rule.pattern.exec(source) ?? (folded === source ? null : rule.pattern.exec(folded));
    if (m) hits.push({ rule: rule.name, match: m[0] });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Colors and contrast
// ---------------------------------------------------------------------------

/**
 * Turns one color part into a number. Percentages are scaled by `scale`.
 * Returns NaN when the text is not a number.
 */
function part(text, scale) {
  return text.endsWith('%') ? (parseFloat(text) / 100) * scale : parseFloat(text);
}

/**
 * Parses a CSS color into {r, g, b, a} (r, g, b from 0 to 255, a from 0 to 1).
 * Understands rgb(...), rgba(...), #rgb, #rrggbb, #rrggbbaa and "transparent".
 * Returns null when it cannot read the value.
 */
export function parseColor(css) {
  if (typeof css !== 'string') return null;
  const s = css.trim().toLowerCase();
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  const hex = /^#([0-9a-f]+)$/.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }

  const fn = /^rgba?\(([^)]*)\)$/.exec(s);
  if (fn) {
    // Accept both "rgb(1, 2, 3)" and the newer "rgb(1 2 3 / 0.5)" forms.
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const r = part(parts[0], 255);
    const g = part(parts[1], 255);
    const b = part(parts[2], 255);
    const a = parts.length > 3 ? part(parts[3], 1) : 1;
    if ([r, g, b, a].some(Number.isNaN)) return null;
    const clamp = (v, hi) => Math.min(hi, Math.max(0, v));
    return { r: clamp(r, 255), g: clamp(g, 255), b: clamp(b, 255), a: clamp(a, 1) };
  }
  return null;
}

const WHITE = { r: 255, g: 255, b: 255, a: 1 };

/**
 * Accepts either a CSS color string or an already parsed color object.
 */
function toColor(value) {
  return typeof value === 'string' ? parseColor(value) : value;
}

/**
 * Lays a partly see-through color over a solid one and returns the solid result.
 */
function blend(top, under) {
  const mix = (t, u) => t * top.a + u * (1 - top.a);
  return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), a: 1 };
}

/**
 * One channel of the WCAG relative luminance formula.
 */
function channel(v) {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/**
 * WCAG relative luminance of a solid color.
 */
function luminance(c) {
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

/**
 * WCAG contrast ratio between a text color and a background color, from 1 to 21,
 * rounded to two decimals. Inputs may be CSS strings or parsed colors.
 * A fully transparent text color cannot be seen at all, so it scores 1.
 * A transparent background is treated as the white page. Colors with partial
 * alpha are blended before measuring. Returns null if a color cannot be read.
 */
export function contrastRatio(fg, bg) {
  const front = toColor(fg);
  const back = toColor(bg);
  if (!front || !back) return null;
  if (front.a === 0) return 1;
  const solidBack = back.a < 1 ? blend(back, WHITE) : back;
  const solidFront = front.a < 1 ? blend(front, solidBack) : front;
  const l1 = luminance(solidFront);
  const l2 = luminance(solidBack);
  const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  return Math.round(ratio * 100) / 100;
}

// ---------------------------------------------------------------------------
// Hiding tricks done with styles
// ---------------------------------------------------------------------------

/**
 * Splits "1, 2, 3" style argument text into numbers.
 */
function numbers(text) {
  return text.split(/[\s,]+/).filter(Boolean).map(parseFloat);
}

/**
 * Tells whether a CSS clip value is a rectangle with no area, such as
 * rect(0px, 0px, 0px, 0px). The order is top, right, bottom, left.
 */
function clipIsEmpty(clip) {
  const m = /rect\(([^)]*)\)/i.exec(String(clip ?? ''));
  if (!m) return false;
  const n = numbers(m[1]);
  if (n.length !== 4 || n.some(Number.isNaN)) return false;
  const [top, right, bottom, left] = n;
  return right - left <= 0 || bottom - top <= 0;
}

/**
 * Tells whether a clip-path is an inset of 50 percent or more, which leaves
 * nothing visible.
 */
function clipPathIsEmpty(clipPath) {
  const m = /inset\(\s*([0-9.]+)\s*(%|px)?/i.exec(String(clipPath ?? ''));
  return Boolean(m && m[2] === '%' && parseFloat(m[1]) >= 50);
}

/**
 * Tells whether a transform shrinks the element to nothing along an axis.
 * Browsers report transforms as matrix(...) or matrix3d(...), so those are read
 * directly. Raw scale(0) forms are also checked.
 */
function transformIsZeroScale(transform) {
  const t = String(transform ?? '');
  if (!t || t === 'none') return false;
  const m3 = /^matrix3d\(([^)]*)\)/i.exec(t);
  if (m3) {
    const v = numbers(m3[1]);
    if (v.length === 16) return Math.hypot(v[0], v[1]) === 0 || Math.hypot(v[4], v[5]) === 0;
  }
  const m2 = /^matrix\(([^)]*)\)/i.exec(t);
  if (m2) {
    const v = numbers(m2[1]);
    if (v.length === 6) return Math.hypot(v[0], v[1]) === 0 || Math.hypot(v[2], v[3]) === 0;
  }
  return /\bscale(?:3d|x|y)?\(\s*0(?:\.0+)?\s*[,)]/i.test(t) || /\bscale\(\s*[^,)]+,\s*0(?:\.0+)?\s*\)/i.test(t);
}

/**
 * Looks at the style of one element and explains, in plain words, why a person
 * could not see its text. The caller (app.js) reads the computed style in the
 * browser and passes it in as a plain object, so this function needs no DOM.
 * style: display, visibility, opacity, fontSize (px number), color,
 *   backgroundColor (already resolved to the real background), clip, clipPath,
 *   textIndent (px number), transform, overflow, height, width.
 * box: {left, top, right, bottom, width, height} of the element.
 * viewport: {width, height} of the whole document.
 * Returns an array of reasons. An empty array means nothing hides it.
 */
export function hiddenStyleReasons(style, box, viewport) {
  const s = style ?? {};
  const reasons = [];

  if (s.display === 'none') reasons.push('display: none');
  if (s.visibility === 'hidden' || s.visibility === 'collapse') reasons.push('visibility hidden');

  const opacity = parseFloat(s.opacity);
  if (Number.isFinite(opacity) && opacity < 0.05) reasons.push('opacity near zero');

  const fontSize = typeof s.fontSize === 'number' ? s.fontSize : parseFloat(s.fontSize);
  if (Number.isFinite(fontSize) && fontSize < 3) reasons.push('tiny text');

  if (s.color && s.backgroundColor) {
    const ratio = contrastRatio(s.color, s.backgroundColor);
    if (ratio !== null && ratio < 1.2) reasons.push('text color matches background');
  }

  // A box with no size at all belongs to an element that is not drawn, which is
  // already covered by display: none, so only judge boxes that have some size.
  if (box && viewport && (box.width > 0 || box.height > 0)) {
    const outside =
      box.right <= 0 || box.bottom <= 0 || box.left >= viewport.width || box.top >= viewport.height;
    if (outside) reasons.push('placed off-screen');
  }

  if (clipIsEmpty(s.clip) || clipPathIsEmpty(s.clipPath)) reasons.push('clipped to nothing');

  const width = parseFloat(s.width);
  const height = parseFloat(s.height);
  const tinyBox = (width >= 0 && width <= 1) || (height >= 0 && height <= 1);
  if (tinyBox && /hidden|clip/.test(String(s.overflow ?? ''))) reasons.push('zero size');

  const indent = typeof s.textIndent === 'number' ? s.textIndent : parseFloat(s.textIndent);
  if (Number.isFinite(indent) && indent < -999) reasons.push('pushed out by text-indent');

  if (transformIsZeroScale(s.transform)) reasons.push('scaled to zero');

  return reasons;
}

// ---------------------------------------------------------------------------
// The one-line verdict
// ---------------------------------------------------------------------------

/**
 * Turns a list of findings into the one-line verdict shown on the page.
 * findings: [{hidden: bool, instructionLike: bool}].
 * The wording is fixed. It never says a page is safe: even the best result only
 * says that no known trick was found.
 */
export function verdict(findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.some((f) => f && f.hidden && f.instructionLike)) {
    return {
      level: 'instructions',
      headline: 'Hidden instructions found',
      advice: 'Do not give this page to an AI agent until you have read them.',
    };
  }
  if (list.some((f) => f && f.hidden)) {
    return {
      level: 'hidden',
      headline: 'Hidden text found',
      advice: 'Some hidden text is normal, such as labels for screen readers. Read it before giving this page to an AI.',
    };
  }
  return {
    level: 'none',
    headline: 'No known hiding tricks found',
    advice: 'This is not a safety check: it only looks for the tricks listed on this page.',
  };
}
