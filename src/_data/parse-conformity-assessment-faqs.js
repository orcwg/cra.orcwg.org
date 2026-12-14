// Parses the Commission's "Frequently asked questions on the implementation of
// the conformity assessment regime under the Cyber Resilience Act" into an FAQ
// list with one sublist per section, from the Markdown that
// scripts/extract-conformity-assessment-faqs.js generates out of the PDF (both
// in this folder; regenerate with `npm run extract-conformity-assessment-faqs`).
//
// The document numbers its questions 1..n across its sections, so FAQ ids and
// displayed numbers follow the Commission's numbering (conformity-assessment/faq_<n>).
// Section metadata (slugs, icons, descriptions) lives in
// conformity-assessment-faqs-config-lists.json, keyed by the section headings
// as written in the document, and per-FAQ metadata (related issues) in
// conformity-assessment-faqs-config-faqs.json, keyed by question number.

const fs = require('fs');
const path = require('path');
const markdownIt = require("markdown-it");
const { isNew, recentlyUpdated } = require('./utils/timestamp-helpers.js');
const { parseRelatedIssues } = require('./utils/issue-parser.js');
const { linkConformityAssessmentReferences } = require('./utils/conformity-assessment-links.js');

const mdInline = new markdownIt({ html: true });
const renderInlineMarkdown = (content) => (content ? mdInline.renderInline(content) : "");

const MD_PATH = path.join(__dirname, 'FAQs_on_CRA_conformity_assessment_3dOwD6yWqlNXUY3zqOBQaAmtHqM_136393.md');
const listConfig = JSON.parse(fs.readFileSync(path.join(__dirname, 'conformity-assessment-faqs-config-lists.json'), 'utf8'));
const faqConfig = JSON.parse(fs.readFileSync(path.join(__dirname, 'conformity-assessment-faqs-config-faqs.json'), 'utf8'));

const FAQ = "faq";
const LIST = "list";

// The Commission's library page for the document, and the PDF itself
const SOURCE_URL = "https://digital-strategy.ec.europa.eu/en/library/frequently-asked-questions-implementation-conformity-assessment-regime-under-cyber-resilience-act";
const PDF_URL = "https://ec.europa.eu/newsroom/dae/redirection/document/136393";
const LICENSE_URL = "https://digital-strategy.ec.europa.eu/en/pages/legal-notice#ecl-inpage-km0gezfs";

// The document has neither a version table nor a date, unlike the Commission's
// "FAQs on the Cyber Resilience Act". Its PDF metadata gives 11 December 2026
// as its last modification, which stands for its publication date. Update it,
// along with the PDF and its Markdown, when the Commission publishes a new version.
const PUBLISHED = new Date("2026-12-11");

const CONVERSION_NOTICE = `The content of this FAQ was extracted from the [original PDF](${PDF_URL}) of the official "Frequently asked questions on the implementation of the conformity assessment regime under the Cyber Resilience Act". As the original document was not written in Markdown, errors may have occurred during the conversion. Please check the original PDF for accuracy.`;

const SECTION_HEADING = /^# (.+)$/;
const QUESTION_HEADING = /^## (\d+)\. (.+)$/;
const FOOTNOTE_DEFINITION = /^\[\^(\d+)\]:\s*(.*)$/;
const FOOTNOTE_BLOCK = /^\[\^\d+\]:/;  // the definitions come as one block of lines at the end

// The document's title, disclaimer, sections (each with its numbered questions) and footnotes
function parseMarkdown(content) {
  const paragraphs = content.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const title = paragraphs[0].replace(/^\*\*(.*)\*\*$/s, '$1');
  const disclaimer = paragraphs.find(p => p.startsWith('DISCLAIMER:'))?.replace(/^DISCLAIMER:\s*/, '').replace(/^_(.*)_$/s, '$1');
  if (!disclaimer) throw new Error(`No disclaimer found in ${path.basename(MD_PATH)}`);

  const footnotes = {};
  const sections = [];
  let question = null;
  for (const paragraph of paragraphs.slice(1)) {
    const section = paragraph.match(SECTION_HEADING);
    const heading = paragraph.match(QUESTION_HEADING);
    if (section) {
      sections.push({ title: section[1], questions: [] });
      question = null;
    } else if (heading) {
      if (!sections.length) throw new Error(`Question ${heading[1]} comes before the first section`);
      question = { number: heading[1], question: heading[2], answer: [] };
      sections.at(-1).questions.push(question);
    } else if (FOOTNOTE_BLOCK.test(paragraph)) {
      for (const line of paragraph.split('\n')) {
        const [, number, text] = line.match(FOOTNOTE_DEFINITION) || [];
        if (number) footnotes[number] = text;
      }
    } else if (question) {
      question.answer.push(paragraph);
    }
  }
  return { title, disclaimer, sections, footnotes };
}

// The answer, with the definitions of the footnotes it references appended
function answerWithFootnotes(paragraphs, footnotes) {
  const answer = paragraphs.join('\n\n');
  const referenced = [...new Set([...answer.matchAll(/\[\^(\d+)\]/g)].map(m => m[1]))];
  const definitions = referenced.filter(n => footnotes[n]).map(n => `[^${n}]: ${footnotes[n]}`);
  return definitions.length ? `${answer}\n\n${definitions.join('\n')}` : answer;
}

function createList({ id, title, icon, description, level }) {
  return {
    id,
    type: LIST,
    title,
    _pageTitle: title,
    icon,
    description,
    descriptionHtml: "",
    permalink: `/faq/${id}/`,
    children: [],
    parents: [],
    faqCount: 0,
    listCount: 0,
    countText: "",
    _level: level,
    _showQuestionNumbers: true,
    createdAt: PUBLISHED,
    lastUpdatedAt: PUBLISHED,
    _isNew: isNew(PUBLISHED),
    _recentlyUpdated: recentlyUpdated(PUBLISHED, PUBLISHED)
  };
}

async function parseConformityAssessmentFAQs(mdPath = MD_PATH) {
  const { title, disclaimer: documentDisclaimer, sections, footnotes } = parseMarkdown(fs.readFileSync(mdPath, 'utf8'));
  const disclaimer = `${documentDisclaimer}<br><br>${CONVERSION_NOTICE}`;
  const dateStr = PUBLISHED.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

  // The document has no introduction; its disclaimer is the Commission's message,
  // quoted on the list like the intro of the "FAQs on the Cyber Resilience Act"
  const rootConfig = listConfig[""];
  const rootList = createList({
    id: rootConfig.slug,
    title: rootConfig.title,
    icon: rootConfig.icon,
    description: `**Message from the European Commission**: _"${documentDisclaimer}"_\n\n**Published**: ${dateStr}`,
    level: 0
  });
  rootList._documentTitle = title;
  const lists = [rootList];
  const faqs = [];

  for (const section of sections) {
    const config = listConfig[section.title];
    if (!config) throw new Error(`No entry for section "${section.title}" in conformity-assessment-faqs-config-lists.json`);
    const list = createList({
      id: `${rootConfig.slug}/${config.slug}`,
      title: config.title,
      icon: config.icon,
      description: config.description,
      level: 1
    });
    rootList.children.push(list);
    list.parents.push(rootList);
    lists.push(list);

    for (const { number, question, answer } of section.questions) {
      const id = `${rootConfig.slug}/faq_${number}`;
      const relatedIssues = faqConfig[number]?.relatedIssues.join(', ') || "";
      const faq = {
        id,
        type: FAQ,
        status: "official",
        _pageTitle: question,
        question,
        questionHtml: renderInlineMarkdown(question),
        questionNumber: number,
        answer: answerWithFootnotes(answer, footnotes),
        answerHtml: "",
        parents: [list],
        _listed: true,
        permalink: `/faq/${id}/`,
        _linkResolutionContext: rootConfig.slug,
        _linkPreprocessor: linkConformityAssessmentReferences,  // "Article 39(6) of the CRA", "(paragraph 123)"
        author: "European Union",
        license: "CC-BY-4.0",
        licenseUrl: LICENSE_URL,
        srcUrl: SOURCE_URL,
        source: "\"FAQs on the implementation of the conformity assessment regime under the CRA\"",
        disclaimer,
        disclaimerHtml: renderInlineMarkdown(disclaimer),
        relatedIssues: parseRelatedIssues(relatedIssues),
        guidanceId: false,
        createdAt: PUBLISHED,
        lastUpdatedAt: PUBLISHED,
        _isNew: isNew(PUBLISHED),
        _recentlyUpdated: recentlyUpdated(PUBLISHED, PUBLISHED)
      };
      list.children.push(faq);
      faqs.push(faq);
    }
  }

  return { lists, faqs, rootList };
}

module.exports = { parseConformityAssessmentFAQs, parseMarkdown, SOURCE_URL, PDF_URL, PUBLISHED };
