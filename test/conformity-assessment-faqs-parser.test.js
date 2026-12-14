const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { parseConformityAssessmentFAQs, parseMarkdown, PUBLISHED } = require("../src/_data/parse-conformity-assessment-faqs.js");
const { linkConformityAssessmentReferences } = require("../src/_data/utils/conformity-assessment-links.js");
const { resolveLinks } = require("../src/_data/utils/link-resolver.js");
const craReferences = require("../src/_data/eu-reg-titles.json")["2024/2847"];

const markdown = `**FAQS ON SOMETHING**

DISCLAIMER: _Prepared by the Commission services._

# GENERAL ASPECTS

## 1. What is a notified body?

A body[^1] designated under Article 43.

- The list of [notified bodies](https://example.eu);

## 2. Is it mandatory?

Not in all cases.

# MODULES

## 3. What are the modules?

Procedures[^2].

[^1]: Module B+C.
[^2]: See Annex VIII.
`;

describe("parseMarkdown", () => {
  const doc = parseMarkdown(markdown);

  test("reads the title and the disclaimer without its label and italics", () => {
    assert.equal(doc.title, "FAQS ON SOMETHING");
    assert.equal(doc.disclaimer, "Prepared by the Commission services.");
  });

  test("groups the numbered questions and their answers by section", () => {
    assert.deepEqual(
      doc.sections.map((s) => [s.title, s.questions.map((q) => [q.number, q.question, q.answer])]),
      [
        ["GENERAL ASPECTS", [["1", "What is a notified body?", ["A body[^1] designated under Article 43.", "- The list of [notified bodies](https://example.eu);"]], ["2", "Is it mandatory?", ["Not in all cases."]]]],
        ["MODULES", [["3", "What are the modules?", ["Procedures[^2]."]]]],
      ]
    );
  });

  test("collects the footnote definitions", () => {
    assert.deepEqual(doc.footnotes, { 1: "Module B+C.", 2: "See Annex VIII." });
  });
});

describe("parseConformityAssessmentFAQs", () => {
  test("builds a root list, a sublist per section and an FAQ per question of the current document", async () => {
    const { rootList, lists, faqs } = await parseConformityAssessmentFAQs();
    assert.equal(rootList.id, "conformity-assessment");
    assert.equal(rootList.permalink, "/faq/conformity-assessment/");
    assert.deepEqual(
      lists.map((l) => l.id),
      ["conformity-assessment", "conformity-assessment/general", "conformity-assessment/requirements", "conformity-assessment/modules", "conformity-assessment/accreditation", "conformity-assessment/operations"]
    );
    assert.deepEqual(rootList.children, lists.slice(1));
    assert.equal(faqs.length, 28);
    assert.deepEqual(faqs.map((f) => f.questionNumber), [...Array(28).keys()].map((i) => String(i + 1)));
    assert.equal(faqs[0].id, "conformity-assessment/faq_1");
    assert.equal(faqs[0].permalink, "/faq/conformity-assessment/faq_1/");
    assert.equal(faqs[0].question, "What is a CRA notified body and what are their tasks?");
    assert.equal(faqs[0].parents[0].id, "conformity-assessment/general");
    assert.equal(faqs[27].parents[0].id, "conformity-assessment/operations");
    for (const list of lists.slice(1)) assert.ok(list.children.length > 0, `${list.id} has questions`);
  });

  test("appends to an answer the definitions of the footnotes it references, and only those", async () => {
    const { faqs } = await parseConformityAssessmentFAQs();
    const byNumber = (n) => faqs.find((f) => f.questionNumber === n);
    assert.match(byNumber("1").answer, /procedures\[\^1\] under/);
    assert.match(byNumber("1").answer, /\n\n\[\^1\]: Module B\+C and module H\. See Annex VIII of the CRA\.$/);
    assert.doesNotMatch(byNumber("1").answer, /\[\^2\]/);
    assert.match(byNumber("3").answer, /\n\n\[\^2\]: The term ‘default’ category/);
    assert.doesNotMatch(byNumber("2").answer, /\[\^/);
  });

  test("attributes each FAQ to the Commission, with the document's disclaimer and the publication date", async () => {
    const { faqs, rootList } = await parseConformityAssessmentFAQs();
    for (const faq of faqs) {
      assert.equal(faq.status, "official");
      assert.equal(faq.author, "European Union");
      assert.equal(faq.license, "CC-BY-4.0");
      assert.equal(faq.licenseUrl, "https://digital-strategy.ec.europa.eu/en/pages/legal-notice#ecl-inpage-km0gezfs");
      assert.match(faq.srcUrl, /^https:\/\/digital-strategy\.ec\.europa\.eu\/en\/library\//);
      assert.match(faq.disclaimer, /^This document is prepared by the Commission services/);
      assert.match(faq.disclaimer, /original PDF/);
      assert.equal(faq.createdAt, PUBLISHED);
      assert.equal(faq.lastUpdatedAt, PUBLISHED);
      assert.equal(faq._linkResolutionContext, "conformity-assessment");
      assert.equal(faq._linkPreprocessor, linkConformityAssessmentReferences);
    }
    assert.match(rootList.description, /\*\*Published\*\*: 11 December 2026/);
  });
});

describe("linkConformityAssessmentReferences", () => {
  const links = (text) => [...text.matchAll(/\[([^\]]+)\]\(([^) ]+)(?: "([^"]*)")?\)/g)].map((m) => ({ text: m[1], url: m[2], title: m[3] }));
  const CRA = "https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32024R2847";

  test("links the CRA's articles, annexes and recitals when attributed to the CRA", () => {
    assert.deepEqual(links(linkConformityAssessmentReferences("Under Article 42(2) of the CRA, and recital (100) of the CRA.")), [
      { text: "Article 42(2)", url: `${CRA}#art_42`, title: "⚖️ Article 42 - Application for notification" },
      { text: "recital (100)", url: `${CRA}#rct_100`, title: "⚖️ Recital 100" },
    ]);
    assert.deepEqual(links(linkConformityAssessmentReferences("Annex VIII, Part II, point 3.3 of the CRA")).map((l) => [l.text, l.url]), [["Annex VIII, Part II", `${CRA}#anx_VIII`]]);
    assert.equal(linkConformityAssessmentReferences("(Article 32(2) and Annex VIII CRA)").replace(/\(https[^)]*\)/g, "(…)"), "([Article 32(2)](…) and [Annex VIII](…) CRA)");
  });

  test("links each article of a list, and a further paragraph of the article just cited", () => {
    assert.equal(linkConformityAssessmentReferences("Articles 36 to 43 of the CRA").replace(/\(https[^)]*\)/g, "(…)"), "Articles [36](…) to [43](…) of the CRA");
    assert.equal(linkConformityAssessmentReferences("Article 36(1) and (2) of the CRA").replace(/\(https[^)]*\)/g, "(…)"), "[Article 36(1)](…) and [(2)](…) of the CRA");
    assert.equal(linkConformityAssessmentReferences("(Annexes III and IV)").replace(/\(https[^)]*\)/g, "(…)"), "(Annexes [III](…) and [IV](…))");
  });

  test("reads a parenthesis holding only provisions as the CRA's", () => {
    assert.equal(linkConformityAssessmentReferences("Chapter IV of the CRA (Articles 35 to 51) applies").replace(/\(https[^)]*\)/g, "(…)"), "Chapter IV of the CRA (Articles [35](…) to [51](…)) applies");
    assert.deepEqual(links(linkConformityAssessmentReferences("elsewhere (Annex VIII, Part IV, point 3.1).")).map((l) => l.text), ["Annex VIII, Part IV"]);
  });

  test("leaves the provisions of other acts alone", () => {
    for (const text of ["Article 7(1) of that Regulation", "Article 2(13) of Regulation (EC) No 765/2008", "Articles 56, 60 and 61 of the CSA", "Article 218 TFEU", "section 5.2.1 of the Blue Guide 2022", "Article 34 to have CRA conformity assessment results"]) {
      assert.equal(linkConformityAssessmentReferences(text), text);
    }
  });

  test("links the paragraphs of the Commission's guidance it cites", () => {
    const linked = links(linkConformityAssessmentReferences("reused (paragraph 123), variants (paragraphs 174–177), and (paragraph 204)."));
    assert.deepEqual(linked.map((l) => [l.text, l.url]), [
      ["123", "/official-guidance/#pnt_123"],
      ["174", "/official-guidance/#pnt_174"],
      ["177", "/official-guidance/#pnt_177"],
      ["204", "/official-guidance/#pnt_204"],
    ]);
    assert.match(linked[0].title, /^🇪🇺 .* - point 123 \(Section /);
    assert.equal(linkConformityAssessmentReferences("paragraph 9999"), "paragraph 9999");
  });

  test("never links inside an existing link", () => {
    const text = "[Article 42 of the CRA](https://example.eu) and Article 42 of the CRA";
    assert.equal(links(linkConformityAssessmentReferences(text)).length, 2);
    assert.ok(linkConformityAssessmentReferences(text).startsWith("[Article 42 of the CRA](https://example.eu) and [Article 42]("));
  });

  test("in the current document, the shared resolver then links the acts the answers cite", async () => {
    const { faqs } = await parseConformityAssessmentFAQs();
    const resolved = faqs.map((faq) => resolveLinks(linkConformityAssessmentReferences(faq.answer), faq._linkResolutionContext, {}, craReferences, faq)).join("\n");
    const urls = links(resolved).map((l) => l.url);
    for (const celex of ["32008R0765", "32019R0881", "32008D0768", "32019R1020"]) {
      assert.ok(urls.some((u) => u.includes(`CELEX:${celex}`)), `links ${celex}`);
    }
    assert.ok(urls.some((u) => u.includes("52022XC0629")), "links the Blue Guide");
    assert.ok(urls.filter((u) => u.startsWith(CRA)).length > 50, "links the CRA's provisions");
    assert.doesNotMatch(resolved, /\[\[/, "no unresolved reference");
  });
});
