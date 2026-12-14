/**
 * Links the references in the answers of the Commission's "Frequently asked
 * questions on the implementation of the conformity assessment regime under
 * the Cyber Resilience Act". The wording is specific to that document, so the
 * linking lives here and runs as its FAQs' link preprocessor, before the
 * shared link resolver (which then links the EU acts and the Blue Guide).
 *
 * - CRA provisions explicitly attributed to the CRA: "Article 39(6) of the
 *   CRA", "Articles 36 to 43 of the CRA", "(Article 32(2) and Annex VIII CRA)",
 *   "Annex VIII, Part II, point 3.3 of the CRA", "recital (100) of the CRA".
 *   A parenthesis holding nothing but provisions, "(Annex VIII, Part IV,
 *   point 3.1)", "(Articles 35 to 51)", is read as the CRA's too, as in the
 *   Commission's "FAQs on the Cyber Resilience Act". Articles of other acts
 *   ("Article 7(1) of that Regulation", "Articles 56, 60 and 61 of the CSA")
 *   are left alone.
 * - "paragraph 123", "paragraphs 174–177": the points of the Commission's
 *   guidance on the application of the CRA, which the document cites that way.
 *
 * Text already inside a link is left unchanged.
 */

const { replaceOutsideLinks, craArticleLink } = require('./link-resolver.js');
const craReferences = require('../eu-reg-titles.json')['2024/2847'];
const officialGuidance = require('../official-guidance.json');

const CRA_BASE_URL = 'https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32024R2847';

const NUMBER = String.raw`\d+(?:\(\d+\))*(?:\([a-z]\))?`;
// A further paragraph of the article just cited: "Article 36(1) and (2)"
const PARAGRAPH = String.raw`\(\d+\)`;
const ARTICLE = String.raw`Articles?\s+${NUMBER}`;
const POINTS = String.raw`points?\s+\d+(?:\.\d+)*(?:\s*(?:,|and|–|-|to)\s*\d+(?:\.\d+)*)*`;
const ANNEX = String.raw`Annex(?:es)?\s+[IVX]+(?:\s+and\s+[IVX]+)?(?:,\s*Parts?\s+[IVX]+(?:\s+and\s+[IVX]+)?)?(?:,\s*${POINTS})?`;
const RECITAL = String.raw`recitals?\s+\(?\d+\)?`;
const CHAPTER = String.raw`Chapter\s+[IVX]+`;
const PROVISION = `(?:${ARTICLE}|${ANNEX}|${RECITAL}|${CHAPTER})`;
const SEPARATOR = String.raw`(?:,\s*|\s+and\s+|\s+to\s+|\s+or\s+)`;
// A run of provisions: "Article 32(2) and Annex VIII", "Articles 36 to 43", "Annexes III and IV"
const PROVISIONS = `${PROVISION}(?:${SEPARATOR}(?:${PROVISION}|${NUMBER}|${PARAGRAPH}))*`;

// "… of the CRA", "… CRA)" or alone inside a parenthesis
const CRA_PROVISIONS = new RegExp(String.raw`\b(${PROVISIONS})(\s+(?:of\s+the\s+)?CRA\b)|\((${PROVISIONS})\)`, 'g');

const mdLink = (text, url, title) => `[${text}](${url} "${title.replace(/"/g, '&quot;')}")`;

const annexLink = (text, number) =>
  mdLink(text, `${CRA_BASE_URL}#anx_${number}`, `⚖️ Annex ${number} - ${craReferences?.annexTitles?.[number] || "Unknown annex"}`);

// Links each provision of a run. A bare number continues the article list it follows
// ("Articles 36 to 43"), while the numbers of an annex's points are part of the annex.
function linkProvisions(run) {
  let articles = false; // inside "Articles …": bare numbers are articles
  let article = null; // the article last cited: "(2)" is another paragraph of it
  return run.replace(new RegExp(`${ARTICLE}|${ANNEX}|${RECITAL}|${CHAPTER}|${NUMBER}|${PARAGRAPH}`, 'g'), (match) => {
    const cited = match.match(new RegExp(String.raw`^(Articles?\s+)(${NUMBER})$`));
    if (cited) {
      articles = cited[1].startsWith('Articles');
      article = cited[2].match(/^\d+/)[0];
      return articles ? cited[1] + craArticleLink(cited[2], article, craReferences) : craArticleLink(match, article, craReferences);
    }
    if (/^\(/.test(match)) {
      return article ? craArticleLink(match, article, craReferences) : match;
    }
    if (/^\d/.test(match)) {
      if (!articles) return match;
      article = match.match(/^\d+/)[0];
      return craArticleLink(match, article, craReferences);
    }
    article = null;
    articles = false;
    const annex = match.match(/^(Annex(?:es)?)\s+([IVX]+)(?:\s+and\s+([IVX]+))?(?:,\s*(Parts?)\s+([IVX]+)((?:\s+and\s+[IVX]+)?))?(.*)$/s);
    if (annex) {
      const [, word, first, second, partsWord, part, morePart, rest] = annex;
      const parts = partsWord ? `, ${partsWord} ${part}${morePart}` : '';
      if (second) return `${word} ${annexLink(first, first)} and ${annexLink(second, second)}${parts}${rest}`;
      if (part && !morePart) return `${annexLink(`Annex ${first}, Part ${part}`, first)}${rest}`;
      return `${annexLink(`Annex ${first}`, first)}${parts}${rest}`;
    }
    const recital = match.match(/^recitals?\s+\(?(\d+)\)?$/);
    if (recital) return mdLink(match, `${CRA_BASE_URL}#rct_${recital[1]}`, `⚖️ Recital ${recital[1]}`);
    return match; // a chapter: EUR-Lex has no anchor for it
  });
}

// The guidance's points, by number
const guidancePoints = {};
(function index(sections) {
  for (const section of sections) {
    for (const item of section.content || []) {
      const point = item.cite?.match(/^point (\d+)$/);
      if (point) guidancePoints[point[1]] = { id: item.id, section };
    }
    index(section.sections || []);
  }
})(officialGuidance.sections);

function guidancePointLink(number) {
  const point = guidancePoints[number];
  if (!point) return number;
  return mdLink(number, `${officialGuidance.permalink}#${point.id}`, `🇪🇺 ${officialGuidance.shortTitle} - point ${number} (${point.section.cite} - ${point.section.title})`);
}

function linkConformityAssessmentReferences(markdown) {
  if (!markdown) return markdown;

  let result = replaceOutsideLinks(markdown, CRA_PROVISIONS, (match, run, suffix, parenthesized) => {
    return run ? linkProvisions(run) + suffix : `(${linkProvisions(parenthesized)})`;
  });

  // "paragraph 123", "paragraphs 174–177": points of the Commission's guidance
  result = replaceOutsideLinks(result, /\b(paragraphs?\s+)(\d+)(?:(\s*[–-]\s*)(\d+))?\b/g, (match, prefix, first, separator, last) => {
    return prefix + guidancePointLink(first) + (last ? separator + guidancePointLink(last) : '');
  });

  return result;
}

module.exports = { linkConformityAssessmentReferences };
