const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { parseStructText } = require("../scripts/extract-guidance.js");
const { readStyledText, buildDocument, alignDocument, rejoinSplitParagraphs, renderMarkdown, extract, outputPath } = require("../scripts/extract-conformity-assessment-faqs.js");

// Builds `pdfinfo -struct-text` output from [indent, line] pairs.
const struct = (lines) => lines.map(([indent, line]) => `${" ".repeat(indent * 2)}${line}`).join("\n");

// A question as the structure tree holds it: a numbered list item
const question = (number, text) => [
  [1, "L (block):"],
  [2, "   /ListNumbering /Decimal"],
  [2, "LI (block)"],
  [3, "Lbl (block)"],
  [4, `"${number}."`],
  [3, "LBody (block)"],
  [4, `" ${text} "`],
];

const document = (lines) =>
  parseStructText(
    struct([
      [0, "Document"],
      [1, "P (block)"],
      [2, '"FREQUENTLY ASKED QUESTIONS "'],
      [1, "P (block)"],
      [2, '"DISCLAIMER: This document is prepared by the Commission services. "'],
      [1, "P (block)"],
      [2, '"GENERAL ASPECTS "'],
      ...lines,
    ])
  );

// pdftohtml's XML for one page: each entry is a text element, "<i>…</i>" marking italics
const pageXml = (pages) =>
  `<pdf2xml><fontspec id="0" size="17"/><fontspec id="1" size="10"/>${pages
    .map((texts, i) => `<page number="${i + 1}">${texts.map((t) => `<text top="0" left="0" width="1" height="1" font="${/^\d+$/.test(t) ? 1 : 0}">${t}</text>`).join("")}</page>`)
    .join("")}</pdf2xml>`;

// The page text of the document's preamble, the disclaimer in italics after its label
const BODY = ["FREQUENTLY ASKED QUESTIONS", "DISCLAIMER: <i>This document is prepared by the Commission services.</i>", "GENERAL ASPECTS"];

describe("readStyledText", () => {
  test("keeps the italic runs of each text element", () => {
    const [element] = readStyledText(pageXml([["as <i>a body that</i> performs"]]));
    assert.equal(element.page, 1);
    assert.equal(element.size, 17);
    assert.deepEqual(element.segments, [
      { text: "as ", italic: false },
      { text: "a body that", italic: true },
      { text: " performs", italic: false },
    ]);
  });

  test("decodes entities and ignores other tags", () => {
    const [element] = readStyledText(pageXml([['The <a href="x">&#8216;Blue Guide&#8217;</a> &amp; more']]));
    assert.deepEqual(element.segments, [
      { text: "The ", italic: false },
      { text: "‘Blue Guide’", italic: false },
      { text: " & more", italic: false },
    ]);
  });
});

describe("buildDocument", () => {
  test("reads the title, the disclaimer, the sections and their numbered questions", () => {
    const doc = buildDocument(document([...question(1, "What is a notified body?"), [1, "P (block)"], [2, '"A body. "'], [1, "P (block)"], [2, '"MODULES "'], ...question(2, "What are the modules?"), [1, "P (block)"], [2, '"Procedures. "']]), new Map());
    assert.deepEqual(doc.title, [{ text: "FREQUENTLY ASKED QUESTIONS" }]);
    assert.equal(doc.disclaimer[0].text, "DISCLAIMER: This document is prepared by the Commission services.");
    assert.deepEqual(
      doc.sections.map((s) => ({ title: s.title[0].text, questions: s.questions.map((q) => [q.number, q.question[0].text, q.body.map((b) => b.p[0].text)]) })),
      [
        { title: "GENERAL ASPECTS", questions: [[1, "What is a notified body?", ["A body."]]] },
        { title: "MODULES", questions: [[2, "What are the modules?", ["Procedures."]]] },
      ]
    );
  });

  test("turns a footnote nested in its reference link into a [^n] reference and a definition", () => {
    const doc = buildDocument(
      document([
        ...question(1, "Q?"),
        [1, "P (block)"],
        [2, '"Procedures"'],
        [2, "Link (inline)"],
        [3, "Object 7 0"],
        [3, "Span (inline)"],
        [4, '"1"'],
        [3, "Note <Note 1> (inline)"],
        [4, "P (block)"],
        [5, '"1 Module B+C. "'],
        [2, '" under the law. "'],
      ]),
      new Map([[7, "<</Dest[3 0 R/XYZ 1 2 0]/Subtype/Link>>"]])
    );
    assert.deepEqual(doc.sections[0].questions[0].body[0].p, [{ text: "Procedures" }, { footnote: 1 }, { text: " under the law." }]);
    assert.deepEqual(doc.footnotes.get(1), [{ text: "Module B+C." }]);
  });

  test("reads external links and bullet lists", () => {
    const doc = buildDocument(
      document([
        ...question(1, "Q?"),
        [1, "L (block):"],
        [2, "   /ListNumbering /Disc"],
        [2, "LI (block)"],
        [3, "Lbl (block)"],
        [4, '"•"'],
        [3, "LBody (block)"],
        [4, '" The list of "'],
        [4, "Link (inline)"],
        [5, "Object 9 0"],
        [5, "Span (inline)"],
        [6, '"notified bodies"'],
        [4, '"; "'],
      ]),
      new Map([[9, "<</A<</S/URI/URI(https://example.eu/nando)>>/Subtype/Link>>"]])
    );
    const [item] = doc.sections[0].questions[0].body[0].list;
    assert.deepEqual([...item], [{ p: [{ text: "The list of " }, { link: "https://example.eu/nando", text: "notified bodies" }, { text: ";" }] }]);
    assert.deepEqual(item.label, { text: "•" });
  });

  test("rejects a paragraph that belongs to no question", () => {
    assert.throws(() => buildDocument(document([[1, "P (block)"], [2, '"Stray text. "']]), new Map()), /Paragraph outside a question/);
  });
});

describe("alignment and rendering", () => {
  const tree = document([
    ...question(1, "What is a notified body?"),
    [1, "P (block)"],
    [2, '"Article 3(29) defines a ‘notified body’ as ‘a conformity assessment body’. "'],
    [1, "P (block)"],
    [2, '"Example 1: A CAB is established in Member State A and it has a "'],
    [1, "P (block)"],
    [2, '"subsidiary in Member State B. "'],
    [1, "P (block)"],
    [2, '"1. Assessment of the CAB "'],
    [1, "P (block)"],
    [2, '"The assessment follows. "'],
  ]);
  const xml = pageXml([
    [...BODY, "1.", "What is a notified body?", "Article 3(29) defines a ‘<i>notified body’</i> as ‘<i>a conformity assessment body’</i>.", "Example 1: <i>A CAB is established in Member State A and it has a</i>", "1"],
    ["<i>subsidiary in Member State B.</i>", "1. Assessment of the CAB", "The assessment follows.", "2"],
  ]);

  test("marks the characters the page text sets in italics, within quotes included", () => {
    const doc = buildDocument(tree, new Map());
    alignDocument(doc, readStyledText(xml));
    rejoinSplitParagraphs(doc);
    const markdown = renderMarkdown(doc);
    assert.match(markdown, /defines a ‘_notified body’_ as ‘_a conformity assessment body’_\./);
  });

  test("rejoins a paragraph split by a page break, but not two paragraphs on one page", () => {
    const doc = buildDocument(tree, new Map());
    alignDocument(doc, readStyledText(xml));
    rejoinSplitParagraphs(doc);
    const markdown = renderMarkdown(doc);
    assert.match(markdown, /Example 1: _A CAB is established in Member State A and it has a subsidiary in Member State B\._/);
    assert.match(markdown, /\n\n1\\\. Assessment of the CAB\n\nThe assessment follows\./, "a heading-like line is escaped and kept apart from the next paragraph");
  });

  test("reports page numbers as the only page text left out", () => {
    const doc = buildDocument(tree, new Map());
    const { unused } = alignDocument(doc, readStyledText(xml));
    assert.deepEqual(unused, ["1", "2"]);
  });

  test("renders the document as sections, numbered questions and footnote definitions", () => {
    const doc = buildDocument(
      document([
        ...question(1, "Q?"),
        [1, "P (block)"],
        [2, '"Text"'],
        [2, "Link (inline)"],
        [3, "Object 7 0"],
        [3, "Span (inline)"],
        [4, '"1"'],
        [3, "Note <Note 1> (inline)"],
        [4, "P (block)"],
        [5, '"1 A note. "'],
        [2, '". "'],
      ]),
      new Map([[7, "<</Dest[3 0 R/XYZ 1 2 0]/Subtype/Link>>"]])
    );
    assert.equal(renderMarkdown(doc), "**FREQUENTLY ASKED QUESTIONS**\n\nDISCLAIMER: This document is prepared by the Commission services.\n\n# GENERAL ASPECTS\n\n## 1. Q?\n\nText[^1].\n\n[^1]: A note.\n");
  });
});

// End-to-end run against the Commission's PDF, when it and poppler are available.
const PDF = path.join(__dirname, "../src/_data/FAQs_on_CRA_conformity_assessment_3dOwD6yWqlNXUY3zqOBQaAmtHqM_136393.pdf");
const hasPoppler = (() => {
  try {
    execFileSync("pdfinfo", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("extract", { skip: !(fs.existsSync(PDF) && hasPoppler) && "conformity assessment FAQ PDF or poppler not available" }, () => {
  test("the committed Markdown is what the PDF produces, and passes every check", () => {
    const { markdown, problems, doc } = extract(PDF);
    assert.deepEqual(problems, []);
    assert.equal(markdown, fs.readFileSync(outputPath(PDF), "utf8"));
    assert.equal(doc.sections.length, 5);
    assert.equal(doc.sections.flatMap((s) => s.questions).length, 28);
  });
});
