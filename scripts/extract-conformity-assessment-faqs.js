#!/usr/bin/env node
// Extracts the Commission's "Frequently asked questions on the implementation
// of the conformity assessment regime under the Cyber Resilience Act" PDF into
// a Markdown file next to it, in the shape of the Markdown version the
// Commission publishes of its "FAQs on the Cyber Resilience Act": a bold
// title, the disclaimer, a level-1 heading per section, a level-2 heading per
// numbered question, and footnotes as [^n] references with their definitions
// at the end. src/_data/parse-conformity-assessment-faqs.js turns that file
// into FAQ pages at build time, so poppler is only needed to regenerate it.
//
// Usage: node scripts/extract-conformity-assessment-faqs.js [--check] <input.pdf>
//
// Writes <input>.md with .pdf replaced (so src/_data/X.pdf gives src/_data/X.md).
// With --check, writes nothing and fails unless the committed Markdown matches
// what the PDF produces.
//
// The extraction is deterministic and self-verifying. It exits non-zero
// unless all of the following hold:
//
//   1. Coverage: every non-whitespace character of the PDF's page text is in
//      the Markdown, apart from page numbers, which are reported.
//   2. Fidelity: the text of the rendered Markdown, with whitespace removed,
//      is identical to the text of the structure tree, in the same order.
//      Footnotes are compared as a separate stream, since they move to the
//      end of the document.
//   3. Italics: the Markdown renders exactly the characters the PDF sets in
//      italics as emphasis, no more, no less.
//   4. Numbering: questions are numbered 1..n without gaps, every section has
//      questions, and footnotes are numbered 1..n and referenced once each.
//   5. Links: every link annotation of the PDF is either a footnote reference
//      or an external link in the Markdown.
//
// Content comes from the PDF's tagged structure tree, as dumped by poppler's
// `pdfinfo -struct-text`, which gives paragraphs, lists, links and footnotes
// but no character styles. Italics come from the font changes reported by
// `pdftohtml -xml`, aligned character by character with the structure tree's
// text; that alignment also tells which page each paragraph is on, so that a
// paragraph split by a page break can be rejoined. Requires poppler
// (`pdfinfo`, `pdftohtml`) on the PATH.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const markdownIt = require("markdown-it");
const { parseStructText, readObjectStreams, linkTarget } = require("./extract-guidance.js");

const compact = (s) => s.replace(/\s+/g, "");
const collapse = (s) => s.replace(/\s+/g, " ");
const textOf = (node) => (node.text !== undefined ? node.text : (node.children || []).map(textOf).join(""));

// ---------------------------------------------------------------------------
// Page text with character styles, from pdftohtml's XML output.
// Returns one entry per text element: { page, size, segments: [{ text, italic }] }.

const decodeEntities = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");

function readStyledText(xml) {
  const sizes = new Map();
  for (const m of xml.matchAll(/<fontspec id="(\d+)" size="(\d+)"/g)) sizes.set(m[1], Number(m[2]));
  const elements = [];
  let page = 0;
  for (const m of xml.matchAll(/<page number="(\d+)"|<text [^>]*font="(\d+)">(.*?)<\/text>/g)) {
    if (m[1]) {
      page = Number(m[1]);
      continue;
    }
    const segments = [];
    let italic = 0;
    for (const part of m[3].split(/(<\/?i>|<[^>]+>)/)) {
      if (part === "<i>") italic++;
      else if (part === "</i>") italic--;
      else if (part && !part.startsWith("<")) segments.push({ text: decodeEntities(part), italic: italic > 0 });
    }
    elements.push({ page, size: sizes.get(m[2]), segments });
  }
  return elements;
}

// The page text as one sequence of non-whitespace characters, each with its page and style.
function styledChars(elements) {
  const chars = [];
  for (const { page, segments } of elements) {
    for (const { text, italic } of segments) {
      for (const ch of text) if (!/\s/.test(ch)) chars.push({ ch, italic, page });
    }
  }
  return chars;
}

// ---------------------------------------------------------------------------
// Document structure. Inline tokens are { text }, { link, text } or { footnote }.

function inlines(node, objects, footnotes) {
  if (node.text !== undefined) return [{ text: node.text }];
  if (node.role === "Note") {
    defineFootnote(node, objects, footnotes);
    return [];
  }
  if (node.role === "Link") {
    const target = linkTargetOf(node, objects);
    const content = node.children.filter((c) => c.obj === undefined);
    const text = content.filter((c) => c.role !== "Note").map(textOf).join("");
    if (target.uri) return [{ link: target.uri, text }];
    // An internal link whose text is a number is a footnote reference; its note may be nested in it
    if (!/^\d+$/.test(compact(text))) throw new Error(`Unsupported internal link "${text}"`);
    for (const note of content.filter((c) => c.role === "Note")) defineFootnote(note, objects, footnotes);
    return [{ footnote: Number(compact(text)) }];
  }
  return node.children.filter((c) => c.obj === undefined).flatMap((c) => inlines(c, objects, footnotes));
}

// A link wrapped over two lines has one annotation per line, all with the same target
function linkTargetOf(link, objects) {
  const targets = link.children.filter((c) => c.obj !== undefined).map((c) => linkTarget(objects, c.obj));
  if (!targets.length) throw new Error(`Link without an annotation: ${textOf(link)}`);
  if (targets.some((t) => JSON.stringify(t) !== JSON.stringify(targets[0]))) throw new Error(`Link with several targets: ${textOf(link)}`);
  return targets[0];
}

// A footnote's note holds its number and text: "3 Commission notice The ‘Blue Guide’ …"
function defineFootnote(note, objects, footnotes) {
  const tokens = trimTokens(note.children.flatMap((c) => inlines(c, objects, footnotes)));
  const m = tokens[0]?.text?.match(/^(\d+)\s*/);
  if (!m) throw new Error(`Footnote without a number: ${plain(tokens).slice(0, 60)}`);
  const number = Number(m[1]);
  if (footnotes.has(number)) throw new Error(`Footnote ${number} is defined twice`);
  footnotes.set(number, trimTokens([{ text: tokens[0].text.slice(m[0].length) }, ...tokens.slice(1)]));
}

const plain = (tokens) => tokens.map((t) => (t.footnote ? "" : t.text)).join("");

function trimTokens(tokens) {
  tokens = tokens.filter((t) => t.footnote || t.text !== "");
  const first = tokens.findIndex((t) => !t.footnote);
  if (first !== -1 && !tokens[first].link) tokens[first] = { text: tokens[first].text.replace(/^\s+/, "") };
  const last = tokens.findLastIndex((t) => !t.footnote);
  if (last !== -1 && !tokens[last].link) tokens[last] = { text: tokens[last].text.replace(/\s+$/, "") };
  return tokens.filter((t) => t.footnote || t.text !== "");
}

// Section headings are set in capitals: "GENERAL ASPECTS"
const isSectionHeading = (text) => /^[A-Z][A-Z\s,&-]+$/.test(text.trim()) && text.trim().length < 80;

// Builds { title, disclaimer, sections: [{ title, questions: [{ number, question, body }] }], footnotes }
// from the structure tree. A body is a list of blocks, { p: tokens } or { list: [body, …] }.
function buildDocument(tree, objects) {
  const footnotes = new Map();
  const doc = { title: null, disclaimer: null, sections: [], footnotes };
  const inline = (node) => trimTokens(inlines(node, objects, footnotes));

  const listItems = (l) =>
    l.children.map((li) => {
      const body = [];
      let run = [];
      const lbl = li.children.find((c) => c.role === "Lbl");
      if (lbl) body.label = { text: textOf(lbl) };
      const flush = () => {
        const tokens = trimTokens(run);
        if (tokens.length) body.push({ p: tokens });
        run = [];
      };
      for (const lbody of li.children.filter((c) => c.role === "LBody")) {
        for (const child of lbody.children) {
          if (child.role === "L") {
            flush();
            body.push({ list: listItems(child) });
          } else {
            run.push(...inlines(child, objects, footnotes));
          }
        }
      }
      flush();
      return body;
    });

  let section = null;
  let question = null;
  for (const node of tree.children) {
    if (node.role === "Note") {
      defineFootnote(node, objects, footnotes);
    } else if (node.role === "P") {
      const tokens = inline(node);
      if (!tokens.length) continue;
      const text = plain(tokens);
      if (!doc.title) doc.title = tokens;
      else if (/^DISCLAIMER:/.test(text) && !doc.disclaimer) doc.disclaimer = tokens;
      else if (isSectionHeading(text)) {
        section = { title: tokens, questions: [] };
        doc.sections.push(section);
        question = null;
      } else if (question) question.body.push({ p: tokens });
      else throw new Error(`Paragraph outside a question: ${text.slice(0, 60)}`);
    } else if (node.role === "L" && node.attrs.ListNumbering === "Decimal") {
      if (!section) throw new Error("Numbered question before the first section");
      for (const li of node.children) {
        const label = compact(textOf(li.children.find((c) => c.role === "Lbl") || { text: "" }));
        const m = label.match(/^(\d+)\.$/);
        if (!m) throw new Error(`Unexpected list label "${label}"`);
        const body = listItems({ children: [li] })[0];
        if (body.length !== 1 || !body[0].p) throw new Error(`Question ${label} has more than a title`);
        question = { number: Number(m[1]), label: body.label, question: body[0].p, body: [] };
        section.questions.push(question);
      }
    } else if (node.role === "L") {
      if (!question) throw new Error("List outside a question");
      question.body.push({ list: listItems(node) });
    } else {
      throw new Error(`Unsupported block: ${node.role}`);
    }
  }
  if (!doc.title) throw new Error("No title found");
  if (!doc.disclaimer) throw new Error("No disclaimer found");
  return doc;
}

// The document's text tokens in reading order: body first, then footnotes.
function bodyTokens(doc) {
  const tokens = [];
  const walkBody = (body) => {
    if (body.label) tokens.push(body.label);
    for (const block of body) {
      if (block.p) tokens.push(...block.p);
      else for (const item of block.list) walkBody(item);
    }
  };
  tokens.push(...doc.title, ...doc.disclaimer);
  for (const section of doc.sections) {
    tokens.push(...section.title);
    for (const q of section.questions) {
      tokens.push(q.label, ...q.question);
      walkBody(q.body);
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Alignment of the structure tree's text with the page text, which carries
// the styles. Each text token gets `styles`, the page and italic flag of each
// of its non-whitespace characters. The structure tree reads the body in
// order, with the footnotes inline where they are referenced; the page text
// has the footnotes at the bottom of each page and page numbers in between.
// So a token is matched at the cursor when possible, and otherwise further
// ahead, skipping what sits in between (a footnote, a page number); what was
// skipped is checked afterwards.

const KEY_LENGTH = 24;

function alignTokens(tokens, chars, start, used) {
  let cursor = start;
  for (const token of tokens) {
    if (token.footnote) {
      // The reference is a superscript digit in the page text
      token.styles = matchText(String(token.footnote), chars, cursor, used);
      cursor = token.styles.at(-1).index + 1;
      continue;
    }
    token.styles = matchText(token.text, chars, cursor, used);
    if (token.styles.length) cursor = token.styles.at(-1).index + 1;
  }
  return cursor;
}

// Matches `text` (whitespace ignored) in `chars` from `cursor` on, marking the
// characters used, and returns their styles. The text may be split by a
// footnote or a page break: each piece is matched where it is next found.
function matchText(text, chars, cursor, used) {
  const wanted = compact(text);
  const styles = [];
  let i = 0;
  while (i < wanted.length) {
    let length = 0;
    while (i + length < wanted.length && cursor + length < chars.length && chars[cursor + length].ch === wanted[i + length]) length++;
    if (length === 0) {
      const key = wanted.slice(i, i + KEY_LENGTH);
      const found = indexOfChars(chars, key, cursor);
      if (found === -1) throw new Error(`Page text not found for "${wanted.slice(i, i + 40)}" (after "${wanted.slice(Math.max(0, i - 20), i)}")`);
      cursor = found;
      continue;
    }
    for (let k = 0; k < length; k++) {
      const c = chars[cursor + k];
      if (used[cursor + k]) throw new Error(`Page text matched twice at "${wanted.slice(i, i + 20)}"`);
      used[cursor + k] = true;
      styles.push({ index: cursor + k, page: c.page, italic: c.italic });
    }
    cursor += length;
    i += length;
  }
  return styles;
}

function indexOfChars(chars, key, from) {
  outer: for (let i = from; i + key.length <= chars.length; i++) {
    for (let k = 0; k < key.length; k++) if (chars[i + k].ch !== key[k]) continue outer;
    return i;
  }
  return -1;
}

function alignDocument(doc, elements) {
  const chars = styledChars(elements);
  const used = new Array(chars.length).fill(false);
  const body = bodyTokens(doc);
  alignTokens(body, chars, 0, used);
  // Each footnote sits at the bottom of the page of its reference, so after it, its number just before its text
  let cursor = 0;
  for (const [number, tokens] of [...doc.footnotes].sort((a, b) => a[0] - b[0])) {
    const reference = body.find((t) => t.footnote === number);
    if (!reference) throw new Error(`Footnote ${number} is never referenced`);
    cursor = alignTokens(tokens, chars, Math.max(cursor, reference.styles[0].index + 1), used);
    const first = tokens.find((t) => t.styles?.length).styles[0].index;
    const label = String(number);
    for (let k = 0; k < label.length; k++) {
      const at = first - label.length + k;
      if (chars[at]?.ch !== label[k] || used[at]) throw new Error(`Footnote ${number} is not labelled ${label} in the page text`);
      used[at] = true;
    }
  }
  // Whatever the Markdown doesn't hold must be page furniture: page numbers
  const unused = [];
  let run = "";
  for (let i = 0; i < chars.length; i++) {
    if (!used[i]) run += chars[i].ch;
    else if (run) {
      unused.push(run);
      run = "";
    }
  }
  if (run) unused.push(run);
  return { chars, unused };
}

// Rejoins paragraphs that a page break split in two: a paragraph that ends
// mid-sentence, followed by one on the next page.
function rejoinSplitParagraphs(doc) {
  const firstPage = (tokens) => tokens.find((t) => t.styles?.length)?.styles[0].page;
  const lastPage = (tokens) => tokens.findLast((t) => t.styles?.length)?.styles.at(-1).page;
  const rejoin = (body) => {
    for (let i = 1; i < body.length; i++) {
      const prev = body[i - 1];
      const next = body[i];
      if (prev.p && next.p && !/[.:;!?’”)]$/.test(plain(prev.p)) && lastPage(prev.p) < firstPage(next.p)) {
        prev.p = [...prev.p, { text: " " }, ...next.p];
        body.splice(i, 1);
        i--;
      }
    }
    for (const block of body) if (block.list) block.list.forEach(rejoin);
  };
  for (const section of doc.sections) for (const q of section.questions) rejoin(q.body);
}

// ---------------------------------------------------------------------------
// Markdown

const ESCAPED = /[\\`*_\[\]<]/g;
const escapeText = (s) => s.replace(ESCAPED, "\\$&");
// A paragraph starting like a heading, quote, list item or rule would be read as one
const escapeLineStart = (s) => s.replace(/^(\d+)([.)])(?=\s)/, "$1\\$2").replace(/^([#>+-])/, "\\$1");

// A text token as Markdown, with the characters the PDF sets in italics inside _…_.
// Whitespace between two italic characters is italic; leading and trailing whitespace is not.
function renderText(token) {
  const text = collapse(token.text);
  if (!token.styles) return escapeText(text);
  const italic = [];
  let k = 0;
  for (const ch of text) italic.push(/\s/.test(ch) ? null : token.styles[k++]?.italic || false);
  for (let i = 0; i < italic.length; i++) {
    if (italic[i] !== null) continue;
    let j = i;
    while (j < italic.length && italic[j] === null) j++;
    const inside = i > 0 && j < italic.length && italic[i - 1] && italic[j];
    for (let n = i; n < j; n++) italic[n] = inside;
    i = j;
  }
  let out = "";
  let open = false;
  [...text].forEach((ch, i) => {
    if (italic[i] && !open) {
      out += "_";
      open = true;
    } else if (!italic[i] && open) {
      out += "_";
      open = false;
    }
    out += escapeText(ch);
  });
  if (open) out += "_";
  return out;
}

function renderTokens(tokens) {
  return tokens
    .map((t) => {
      if (t.footnote) return `[^${t.footnote}]`;
      if (t.link) return `[${escapeText(collapse(t.text))}](${t.link})`;
      return renderText(t);
    })
    .join("")
    .replace(/_ _/g, " ") // adjacent italic runs separated by a space
    .trim();
}

function renderBody(body, indent = "") {
  return body.map((block) => {
    if (block.p) return indent + escapeLineStart(renderTokens(block.p));
    return block.list.map((item) => renderBody(item, `${indent}  `).join("\n").replace(/^\s*/, `${indent}- `)).join("\n");
  });
}

function renderMarkdown(doc) {
  const parts = [`**${renderTokens(doc.title)}**`, renderTokens(doc.disclaimer)];
  for (const section of doc.sections) {
    parts.push(`# ${renderTokens(section.title)}`);
    for (const q of section.questions) {
      parts.push(`## ${q.number}. ${renderTokens(q.question)}`);
      parts.push(...renderBody(q.body));
    }
  }
  const footnotes = [...doc.footnotes].sort((a, b) => a[0] - b[0]).map(([n, tokens]) => `[^${n}]: ${renderTokens(tokens)}`);
  if (footnotes.length) parts.push(footnotes.join("\n"));
  return `${parts.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Verification

const md = markdownIt({ html: false });

// The rendered Markdown's body and footnote text, footnote markers reduced to their number
function renderedStreams(markdown) {
  const definitions = markdown.match(/^\[\^\d+\]: .*$/gm) || [];
  const body = markdown.replace(/^\[\^\d+\]: .*$/gm, "");
  const text = (s) => compact(decodeEntities(md.render(s).replace(/<[^>]+>/g, " ")));
  return {
    body: text(body.replace(/\[\^(\d+)\]/g, "$1")),
    notes: text(definitions.map((d) => d.replace(/^\[\^(\d+)\]: /, "$1 ")).join("\n\n")),
    italic: compact(decodeEntities([...md.render(markdown).matchAll(/<em>(.*?)<\/em>/gs)].map((m) => m[1].replace(/<[^>]+>/g, "")).join(""))),
  };
}

function firstDifference(expected, actual) {
  let i = 0;
  while (i < expected.length && expected[i] === actual[i]) i++;
  return i === expected.length && i === actual.length
    ? null
    : `at character ${i}: expected "…${expected.slice(Math.max(0, i - 40), i + 40)}…", got "…${actual.slice(Math.max(0, i - 40), i + 40)}…"`;
}

function verify({ tree, doc, markdown, chars, unused, objects }) {
  const problems = [];
  const report = [];
  const check = (name, fn) => {
    const result = fn();
    if (result) problems.push(`${name}: ${result}`);
    else report.push(`${name}: ok`);
  };

  check("coverage", () => {
    const furniture = unused.filter((s) => /^\d+$/.test(s));
    const other = unused.filter((s) => !/^\d+$/.test(s));
    report.push(`coverage: ${furniture.length} page numbers skipped`);
    return other.length ? `page text missing from the Markdown: ${other.map((s) => `"${s.slice(0, 40)}"`).join(", ")}` : null;
  });

  check("fidelity", () => {
    const structNotes = collectNotes(tree);
    const structBody = compact(textOf(stripNotes(tree))).replace(/•/g, "");
    const rendered = renderedStreams(markdown);
    return firstDifference(structBody, rendered.body) || firstDifference(structNotes, rendered.notes);
  });

  check("italics", () => {
    const expected = chars.filter((c) => c.italic && c.page).map((c) => c.ch).join("");
    const expectedUsed = compact(expected);
    const actual = renderedStreams(markdown).italic;
    return expectedUsed === actual ? null : firstDifference(expectedUsed, actual);
  });

  check("numbering", () => {
    const numbers = doc.sections.flatMap((s) => s.questions.map((q) => q.number));
    for (let i = 0; i < numbers.length; i++) if (numbers[i] !== i + 1) return `question ${i + 1} is numbered ${numbers[i]}`;
    const empty = doc.sections.filter((s) => !s.questions.length);
    if (empty.length) return `section without questions: ${plain(empty[0].title)}`;
    const notes = [...doc.footnotes.keys()].sort((a, b) => a - b);
    for (let i = 0; i < notes.length; i++) if (notes[i] !== i + 1) return `footnote ${i + 1} is numbered ${notes[i]}`;
    const references = bodyTokens(doc).filter((t) => t.footnote).map((t) => t.footnote);
    for (const n of notes) {
      const count = references.filter((r) => r === n).length;
      if (count !== 1) return `footnote ${n} is referenced ${count} times`;
    }
    if (references.length !== notes.length) return `${references.length} footnote references for ${notes.length} footnotes`;
    report.push(`numbering: ${numbers.length} questions in ${doc.sections.length} sections, ${notes.length} footnotes`);
    return null;
  });

  check("links", () => {
    const links = [];
    const walk = (node) => {
      if (node.role === "Link") links.push(linkTargetOf(node, objects));
      for (const c of node.children || []) walk(c);
    };
    walk(tree);
    const external = links.filter((t) => t.uri).length;
    const internal = links.length - external;
    const rendered = (markdown.match(/\]\((https?:[^)]+)\)/g) || []).length;
    report.push(`links: ${external} external, ${internal} footnote references`);
    if (rendered !== external) return `${rendered} links in the Markdown for ${external} external links in the PDF`;
    if (internal !== doc.footnotes.size) return `${internal} internal links for ${doc.footnotes.size} footnotes`;
    return null;
  });

  return { problems, report };
}

// The structure tree's footnotes, in order, and the tree without them
function collectNotes(tree) {
  const notes = [];
  const walk = (node) => {
    if (node.role === "Note") notes.push(compact(textOf(node)));
    else for (const c of node.children || []) walk(c);
  };
  walk(tree);
  return notes.join("");
}

function stripNotes(node) {
  if (node.text !== undefined || node.obj !== undefined) return node;
  return { ...node, children: node.children.filter((c) => c.role !== "Note").map(stripNotes) };
}

// ---------------------------------------------------------------------------

function extract(input) {
  const pdf = fs.readFileSync(input);
  const run = (cmd, args) => execFileSync(cmd, args, { maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
  const tree = parseStructText(run("pdfinfo", ["-struct-text", input]));
  const elements = readStyledText(run("pdftohtml", ["-xml", "-i", "-q", "-stdout", input]));
  const objects = readObjectStreams(pdf);
  const doc = buildDocument(tree, objects);
  const { chars, unused } = alignDocument(doc, elements);
  rejoinSplitParagraphs(doc);
  const markdown = renderMarkdown(doc);
  const { problems, report } = verify({ tree, doc, markdown, chars, unused, objects });
  return { doc, markdown, problems, report };
}

function outputPath(input) {
  return input.replace(/\.pdf$/i, "") + ".md";
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const input = args.find((a) => !a.startsWith("--"));
  if (!input) {
    console.error("Usage: node scripts/extract-conformity-assessment-faqs.js [--check] <input.pdf>");
    process.exit(2);
  }
  const { markdown, problems, report } = extract(input);
  for (const line of report) console.log(`  ${line}`);
  if (problems.length) {
    for (const p of problems) console.error(`FAILED: ${p}`);
    process.exit(1);
  }
  const output = outputPath(input);
  if (check) {
    if (!fs.existsSync(output) || fs.readFileSync(output, "utf8") !== markdown) {
      console.error(`${path.relative(process.cwd(), output)} is out of date; run: node scripts/extract-conformity-assessment-faqs.js ${input}`);
      process.exit(1);
    }
    console.log("Verification passed; committed output matches the PDF.");
    return;
  }
  fs.writeFileSync(output, markdown);
  console.log(`Verification passed. Wrote ${path.relative(process.cwd(), output)}`);
}

if (require.main === module) main();

module.exports = { readStyledText, buildDocument, alignDocument, rejoinSplitParagraphs, renderMarkdown, verify, extract, outputPath };
