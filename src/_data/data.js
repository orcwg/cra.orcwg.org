// ============================================================================
// Dependencies
// ============================================================================
const fs = require("fs").promises;
const path = require("path");
const matter = require("gray-matter");
const markdownIt = require("markdown-it");
const plainTextPlugin = require("markdown-it-plain-text");
const markdownItFootnote = require("markdown-it-footnote");
const yaml = require("js-yaml");
const { resolveLinks, findUnresolvedReferences } = require("./utils/link-resolver.js");
const { isNew, recentlyUpdated, NEW_CONTENT_THRESHOLD, RECENTLY_UPDATED_THRESHOLD } = require("./utils/timestamp-helpers.js");
const { parseRelatedIssues } = require("./utils/issue-parser.js");
const craReferences = require("./eu-reg-titles.json")["2024/2847"];
const { execSync } = require("child_process");
const { parseOfficialFAQs } = require("./parse-official-faqs.js");
const { parseConformityAssessmentFAQs } = require("./parse-conformity-assessment-faqs.js");
const { EC_QANDA_API_URL, parseEcQandaDocument } = require("./utils/ec-qanda-parser.js");
const { SRP_FAQ_URL, parseSrpFaqPage, linkSrpCrossReferences } = require("./utils/srp-faq-parser.js");
const { fetchWithFallback, reportWarning } = require("./utils/fetch-with-fallback.js");
const { createApiArray } = require("./utils/api-formatter.js");
// The Commission's guidance, extracted from its PDF by
// scripts/extract-guidance.js (regenerate with `npm run extract-guidance`)
const officialGuidance = require("./official-guidance.json");

// ============================================================================
// Constants
// ============================================================================

const CACHE_DIR = path.join(__dirname, "..", "..", "_cache");
const FAQ_DIR = path.join(CACHE_DIR, "faq");
const ROOT_DIR = path.join(__dirname, "..", "..");
const GUIDANCE_DIR = path.join(CACHE_DIR, "faq", "pending-guidance");
const AUTHORS_PATH = path.join(FAQ_DIR, "AUTHORS.md");
const CONTRIBUTORS_PATH = path.join(ROOT_DIR, "CONTRIBUTORS.md");

const EDIT_ON_GITHUB_ROOT = "https://github.com/orcwg/cra-hub/edit/main/";
const GITHUB_ROOT = "https://github.com/orcwg/cra-hub/tree/main/";

const ROOT_LIST_ID = "faq";
const LIST_FILENAME = 'README.yml';

const FAQ = "faq";
const GUIDANCE_REQUEST = "guidance-request";
const LIST = "list";

const mdPlain = markdownIt().use(plainTextPlugin);

// Basic inline markdown renderer (no plugins needed)
const mdInline = markdownIt({
  html: true,
  linkify: true,
  typographer: false
});

// Full markdown renderer with plugins (for HTML output)
let md = markdownIt({
  html: true,
  linkify: true,
  typographer: false
}).use(markdownItFootnote);

// ============================================================================
// Utility Functions - Text Processing
// ============================================================================

// Convert markdown to plain text (used for page titles)
function markdownToPlainText(markdownText) {
  mdPlain.render(markdownText);
  return mdPlain.plainText.trim();
}

// Render simple inline markdown (titles, questions)
function renderInlineMarkdown(content) {
  if (!content) return "";
  return mdInline.renderInline(content);
}

// ============================================================================
// Utility Functions - Content Specific Extractions from Markdown Data
// ============================================================================


// Extract the "Guidance Needed" section from markdown content
function extractGuidanceText(content) {
  const lines = content.split('\n');

  const guidanceStart = lines.findIndex(line =>
    line.trim().match(/^#+\s*Guidance Needed/i)
  );

  const guidanceEnd = lines.findIndex((line, index) =>
    index > guidanceStart && line.trim().match(/^#+\s/)
  );

  const endIndex = guidanceEnd === -1 ? lines.length : guidanceEnd;
  const guidanceLines = lines
    .slice(guidanceStart + 1, endIndex)
    .filter(line => line);

  const rawText = guidanceLines.join(' ');
  return markdownToPlainText(rawText).trim();
}

// Splits raw Markdown at the first H1, returns [h1, body]
function splitMarkdownAtFirstH1(content) {
  const firsth1 = content.match(/^#\s+(.+)$/m);
  const h1 = firsth1[1].trim();
  const body = content.replace(firsth1[0], '').trim();

  return [h1, body];
}

function toPosixPath(p) {
  return p.split(path.sep).join("/");
}

// ============================================================================
// Utility Functions - Timestamp Helpers
// ============================================================================


function generateTimestamps(faqs) {
  let createdAt = new Date(0);
  let lastUpdatedAt = new Date(0);

  if (faqs.length > 0) {
    createdAt = new Date(Math.max(...faqs.map(faq => faq.createdAt.getTime())));
    lastUpdatedAt = new Date(Math.max(...faqs.map(faq => faq.lastUpdatedAt.getTime())));
  }
  return { createdAt, lastUpdatedAt };
}

// ============================================================================
// Utility Functions - Git Operations
// ============================================================================

const getTimestampsForObj = (function initTimestampsFetcher(cacheDir) {
  const timestampMap = new Map();

  // Every commit, oldest first, with the files it added, modified, renamed or deleted
  const logOutput = execSync('git log --reverse --format="commit %ad" --date=iso --name-status -M', {
    cwd: cacheDir,
    encoding: 'utf8'
  });

  let currentDate = null;
  for (const line of logOutput.split('\n')) {
    if (line.startsWith('commit ')) {
      currentDate = new Date(line.slice('commit '.length));
      continue;
    }
    if (!line) continue;

    const [status, filePath, renamedTo] = line.split('\t');
    if (status.startsWith('R')) {
      // A moved file keeps its dates. Moving it isn't an update, even with the small edits a move
      // comes with (a `canonical-id` to keep its URL, relative links), since PRs are squash-merged
      timestampMap.set(renamedTo, timestampMap.get(filePath));
      timestampMap.delete(filePath);
    } else if (status === 'D') {
      timestampMap.delete(filePath);
    } else if (timestampMap.has(filePath)) {
      timestampMap.get(filePath).lastUpdatedAt = currentDate;
    } else {
      timestampMap.set(filePath, { createdAt: currentDate, lastUpdatedAt: currentDate });
    }
  }

  return function getTimestampsForObj(posixPath) {
    return timestampMap.get(posixPath);
  };
})(CACHE_DIR);

// ============================================================================
// Utility Functions - File Operations
// ============================================================================

async function getFile(file) {
  const fullPath = path.join(file.parentPath, file.name);
  const rawContent = await fs.readFile(fullPath, "utf-8");
  const relativePath = path.relative(CACHE_DIR, fullPath);
  const posixPath = toPosixPath(relativePath);
  const { createdAt, lastUpdatedAt } = getTimestampsForObj(posixPath);

  return {
    _filename: file.name,
    _path: path.relative(CACHE_DIR, file.parentPath),
    _fullPath: fullPath,
    _posixPath: posixPath,
    _rawContent: rawContent,
    editOnGithubUrl: new URL(posixPath, EDIT_ON_GITHUB_ROOT).href,
    srcUrl: new URL(posixPath, GITHUB_ROOT).href,
    license: "CC-BY-4.0",
    licenseUrl: new URL("LICENSE.md", GITHUB_ROOT).href,
    author: "ORC WG Authors",
    authorUrl: "https://cra.orcwg.org/acknowledgements/",
    createdAt,
    lastUpdatedAt,
    _isNew: isNew(createdAt),
    _recentlyUpdated: recentlyUpdated(createdAt, lastUpdatedAt)
  };
}

async function getMarkdownFile(entry) {
  const file = await getFile(entry);
  const parsed = matter(file._rawContent);
  file._frontmatter = parsed.data;
  file._content = parsed.content.trim();

  const posixPathWithoutExt = file._posixPath.replace(/\.md$/, "");
  file.permalink = "/" + posixPathWithoutExt + "/";
  file.id = posixPathWithoutExt.replace(/^faq\/pending-guidance\//, "").replace(/^faq\//, "");
  file._linkResolutionContext = file.id.replace(/\/[^\/]+$/, ""); // Extract context path for resolving relative links
  return file;
}

async function getREADME(entry) { // cra-hub uses README.yml files to define FAQ lists
  const file = await getFile(entry);
  file._yaml = yaml.load(file._rawContent);

  const posixDirPath = file._posixPath.replace(/\/README\.yml$/, "");
  file.permalink = "/" + posixDirPath + "/";
  file.id = posixDirPath.replace(/^faq\//, "");
  return file;
}

// ============================================================================
// FAQ Processing
// ============================================================================

// Create internal link index for cross-referencing content
function createInternalLinkIndex(faqs, lists, guidanceRequests) {
  const index = {};

  faqs.forEach(faq => {
    index[faq.id] = faq;
    if (faq._pathId) {
      index[faq._pathId] = faq;
    }
  });

  lists.forEach(list => {
    index[`lists/${list.id}`] = list;
  });

  guidanceRequests.forEach(guidanceRequest => {
    index[`guidance-requests/${guidanceRequest.id}`] = guidanceRequest;
    // The id content authors write, [[pending-guidance/custom-dev]]: the request's path in the hub and on the site
    index[`pending-guidance/${guidanceRequest.id}`] = guidanceRequest;
  });

  return index;
}

function isFaq(file) {
  return file.parentPath !== GUIDANCE_DIR &&  // Reject pending-guidance files
    file.parentPath !== FAQ_DIR &&     // Reject files at the root of the FAQ
    file.isFile() &&                     // Reject directories
    file.name.endsWith('.md');           // Keep only markdown files
}

// Two FAQs with the same id would be served at the same URL
function assertUniqueFaqIds(faqs) {
  const paths = new Map();
  for (const faq of faqs) {
    if (paths.has(faq.id)) {
      throw new Error(`FAQ id "${faq.id}" is used by both ${paths.get(faq.id)} and ${faq._posixPath}`);
    }
    paths.set(faq.id, faq._posixPath);
  }
}

function createFaq(file) {

  // Normalize status
  const status = file._frontmatter.Status.replace(/^(⚠️|🛑|✅)\s*/, '').replace(" ", "-").trim().toLowerCase();
  const _needsRefactoring = (/>\s*\[!WARNING\]\s*\n>\s*.*needs\s+refactoring/).test(file._content);

  // Extract question and answer
  const [question, answer] = splitMarkdownAtFirstH1(file._content);

  // Set guidance ID
  const guidanceId = file._frontmatter["guidance-id"] ? file._frontmatter["guidance-id"].trim() : false;

  // An FAQ moved to another folder (into a sublist, say) keeps the id, and so the URL, it had before
  // by giving it as `canonical-id`. Lists and relative links still find it by where the file is (`_pathId`).
  const id = file._frontmatter["canonical-id"] ? file._frontmatter["canonical-id"].trim() : file.id;

  return {
    ...file,
    id,
    _pathId: file.id,
    permalink: `/faq/${id}/`,
    type: FAQ,
    status,
    _needsRefactoring,
    relatedIssues: parseRelatedIssues(file._frontmatter["Related issue"] || file._frontmatter["Related issues"]),
    _pageTitle: markdownToPlainText(question),
    question,
    answer,
    disclaimer: `The information contained in this FAQ is of a general nature only
      and is not intended to address the specific circumstances of any particular individual or entity.
      It is not necessarily comprehensive, complete, accurate, or up to date.
      It does not constitute professional or legal advice.
      If you need specific advice, you should consult a suitably qualified professional.`,
    disclaimerHtml: renderInlineMarkdown(`The information contained in this FAQ is of a general nature only
      and is not intended to address the specific circumstances of any particular individual or entity.
      It is not necessarily comprehensive, complete, accurate, or up to date.
      It does not constitute professional or legal advice.
      If you need specific advice, you should consult a suitably qualified professional.`),
    questionHtml: renderInlineMarkdown(question),
    answerHtml: "",
    _answerMissing: (answer.length == 0),
    guidanceId,
    parents: []
  };
}

// ============================================================================
// Guidance Request Processing
// ============================================================================

function isGuidance(file) {
  return file.parentPath === GUIDANCE_DIR &&
    file.isFile() &&
    file.name.endsWith('.md');
}

function createGuidanceRequest(file) {
  // Normalize status
  const status = file._frontmatter.status.replace(/^(⚠️|🛑|✅)\s*/, '').replace(" ", "-").trim().toLowerCase();

  // Extract title and body
  const [title, body] = splitMarkdownAtFirstH1(file._content);

  return {
    ...file,
    permalink: file.permalink.replace(/^\/faq/, ""),
    type: GUIDANCE_REQUEST,
    status,
    _pageTitle: markdownToPlainText(title),
    title,
    titleHtml: renderInlineMarkdown(title),
    body,
    bodyHtml: "",
    relatedFaqs: [],
  };
}

// ============================================================================
// YAML List Processing
// ============================================================================

function normalizeReferenceIds(relativeIds = [], listId) {
  return relativeIds.map(id => {
    if (!listId || id.includes('/')) {
      return id;
    }
    return `${listId}/${id}`;
  });
}

function isList(file) {
  return file.isFile() && file.name === LIST_FILENAME;
}

// Create a list from a YAML file
function createList(file) {
  const _isRoot = file.id === ROOT_LIST_ID;

  return {
    ...file,
    type: LIST,
    _pageTitle: markdownToPlainText(file._yaml.title),
    title: file._yaml.title,
    icon: file._yaml.icon,
    description: file._yaml.description,
    descriptionHtml: "",
    _isRoot,
    children: [],
    _showQuestionNumbers: file._yaml['show-question-numbers'] || false,
    parents: [],
    faqCount: 0,
    listCount: 0
  }
}

// ============================================================================
// Authors Processing
// ============================================================================


// Read and return AUTHORS.md/CONTRIBUTORS.md content
async function fetchAcknowledgementsFile(path) {
  const rawContent = await fs.readFile(path, "utf-8");
  const parsed = matter(rawContent);
  const content = parsed.content.trim();

  if (!content) {
    throw new Error(`File at ${path} is empty or has no content after frontmatter.`);
  }

  return content;
}

async function processAcknowledgements(authorsPath, contribPath) {
  // Extract the different names list in the bodies into arrays
  let content;
  content = await fetchAcknowledgementsFile(authorsPath);
  const faqAuthors = extractNames(content);
  content = await fetchAcknowledgementsFile(contribPath);
  const websiteContributors = extractNames(content);
  return { faqAuthors, websiteContributors };
}

function extractNames(content) {
  const names = content.match(/^\*\s+(.+)$/gm);

  //Remove the * in the beginning
  return names.map(name => name.replace(/^\*\s+/, '').trim());
}

// ============================================================================
// Cross referencing functions
// ============================================================================

// Cross reference FAQs and their related guidance requests
function crossReferenceFaqsAndGuidanceRequests(faqs, guidanceRequests) {
  guidanceRequests.forEach(guidanceRequest => {
    guidanceRequest.relatedFaqs = [];
    relatedFaqs = faqs.filter(faq => (faq.guidanceId == guidanceRequest.id));
    relatedFaqs.forEach(relatedFaq => {
      guidanceRequest.relatedFaqs.push(relatedFaq);
      relatedFaq.relatedGuidanceRequest = guidanceRequest;
    })
  });
};

// Cross-reference YAML-based lists with their FAQs and sublists (bidirectional).
// Returns a message for each entry of a list that names neither a list nor an FAQ.
function crossReferenceListsAndFaqs(lists, faqs) {
  const problems = [];
  lists.forEach(list => {
    const childRefs = list._yaml ? normalizeReferenceIds(list._yaml.faqs, list._isRoot ? null : list.id) : [];
    childRefs.forEach(itemRef => {
      // Check if it's a  list reference
      const sublist = lists.find(l => l.id === itemRef);
      if (sublist) {
        sublist.parents.push(list);
        list.children.push(sublist);
      } else {
        const faqObject = faqs.find(faq => faq.id === itemRef || faq._pathId === itemRef);
        if (faqObject) {
          faqObject.parents.push(list);
          faqObject._listed = true;  // Tag FAQ as listed in a YAML-based list
          list.children.push(faqObject);
        } else {
          problems.push(`${list._posixPath} lists "${itemRef}", which is neither an FAQ nor a list`);
        }
      }
    });
  });
  return problems;
}

// ============================================================================
// Dynamic Lists
// ============================================================================

// Dynamic list configurations
// Each list has metadata and filter functions to determine behavior

const HIDE_IF_EMPTY = "hide if empty";

const DYNAMIC_LISTS = [
  {
    id: 'new',
    title: 'New FAQs',
    icon: '🌟',
    description: `FAQs added within the last ${NEW_CONTENT_THRESHOLD} days`,
    emptyMsg: "It seems there aren't any newly created FAQs",
    insertAt: 'top',
    inclusionFilter: (faq) => faq._isNew,
    sortChildren: (a, b) => b.createdAt - a.createdAt,  // Newest first
    hideInAllFaqs: true,
    hideInTopics: HIDE_IF_EMPTY
  },
  {
    id: 'recently-updated',
    title: 'Recently Updated FAQs',
    icon: '💫',
    description: `FAQs updated within the last ${RECENTLY_UPDATED_THRESHOLD} days`,
    emptyMsg: "It seems there aren't any recently updated FAQs",
    insertAt: 'top',
    inclusionFilter: (faq) => faq._recentlyUpdated,
    sortChildren: (a, b) => b.lastUpdatedAt - a.lastUpdatedAt,  // Most recently updated first
    hideInAllFaqs: true,
    hideInTopics: HIDE_IF_EMPTY
  },
  {
    id: 'cra-basics',
    title: 'CRA Basics',
    icon: '🏛️',
    description: 'Official questions and answers from the European Commission',
    emptyMsg: 'EC content is currently unavailable',
    insertAt: 'top',
    inclusionFilter: (faq) => faq._linkResolutionContext === 'cra-basics',
    sortChildren: null,  // Maintain original order
    hideInAllFaqs: HIDE_IF_EMPTY,
    hideInTopics: HIDE_IF_EMPTY
  },
  {
    id: 'srp',
    title: 'Single Reporting Platform (SRP)',
    icon: '🚨',
    description: 'Official questions and answers from ENISA about the CRA Single Reporting Platform (SRP)',  // Replaced by the page's intro when available
    emptyMsg: 'ENISA content is currently unavailable',
    insertAt: 'end',  // After the official FAQs
    inclusionFilter: (faq) => faq._linkResolutionContext === 'srp',
    sortChildren: null,  // Maintain ENISA's numbering order
    _showQuestionNumbers: true,
    hideInAllFaqs: HIDE_IF_EMPTY,
    hideInTopics: HIDE_IF_EMPTY
  },
  {
    id: 'unlisted',
    title: 'Unlisted FAQs',
    icon: '❌',
    description: 'FAQs not yet assigned to any list',
    emptyMsg: 'Great news! All FAQs are properly assigned to lists. There are currently no unlisted FAQs.',
    insertAt: 'bottom',
    inclusionFilter: (faq) => !faq._listed,
    sortChildren: null,  // No sorting
    hideInAllFaqs: HIDE_IF_EMPTY,
    hideInTopics: HIDE_IF_EMPTY
  }
];

// Create a dynamic list from configuration
function initializeDynamicList(config) {
  return {
    type: LIST,
    ...config,
    permalink: `/faq/${config.id}/`,
    _pageTitle: config.title,
    children: [], // Populated after cross-referencing
    parents: [], // Populated after cross-referencing
    faqCount: 0,
    listCount: 0
  };
}

// Create dynamic lists, populate them, and insert into root list
// Lists to insert at the very end are returned, to be added after all other lists
function createAndInsertDynamicLists(lists, rootList, faqs) {
  const topLists = [];
  const bottomLists = [];
  const endLists = [];

  // Create and populate each dynamic list
  DYNAMIC_LISTS.forEach(config => {
    const list = initializeDynamicList(config);
    lists.push(list);

    // Cross reference matching faqs
    const matchingFaqs = faqs.filter(config.inclusionFilter);
    list.children.push(...matchingFaqs);

    matchingFaqs.forEach(faq => faq.parents.push(list));

    // Sort children if configured
    if (config.sortChildren) {
      list.children.sort(config.sortChildren);
    }

    // Calculate metadata from children
    const { createdAt, lastUpdatedAt } = generateTimestamps(list.children);
    list.createdAt = createdAt;
    list.lastUpdatedAt = lastUpdatedAt;
    list.isNew = isNew(createdAt);
    list.recentlyUpdated = recentlyUpdated(createdAt, lastUpdatedAt);

    if (config.hideInTopics == HIDE_IF_EMPTY) {
      list.hideInTopics = list.children.length === 0;
    }
    if (config.hideInAllFaqs == HIDE_IF_EMPTY) {
      list.hideInAllFaqs = list.children.length === 0;
    }

    // Categorize by insertion position
    if (config.insertAt === 'top') {
      topLists.push(list);
    } else if (config.insertAt === 'end') {
      endLists.push(list);
    } else {
      bottomLists.push(list);
    }

    list.parents.push(rootList);
  });

  // Insert into root list with proper ordering
  rootList.children.unshift(...topLists);
  rootList.children.push(...bottomLists);

  return endLists;
}

// ============================================================================
// List Utilities
// ============================================================================

// Recursively count all descendants (FAQs and lists) at all nesting levels
function countListChildElementsRecursively(list) {
  let faqCount = 0;
  let listCount = 0;

  list.children.forEach(item => {
    if (item.type === 'faq') {
      faqCount++;
    } else if (item.type === 'list') {
      listCount++;
      // Recursively count descendants of nested lists
      const nestedCounts = countListChildElementsRecursively(item);
      faqCount += nestedCounts.faqCount;
      listCount += nestedCounts.listCount;
    }
  });

  return { faqCount, listCount };
}

// Format count text for display
function createCountText(faqCount, listCount) {
  const faqText = `${faqCount} FAQ${faqCount !== 1 ? 's' : ''}`;
  if (listCount > 0) {
    const listText = `${listCount} list${listCount !== 1 ? 's' : ''}`;
    return `${faqText} organised in ${listText}`;
  }
  return faqText;
}

// Calculate counts for all lists
function calculateListCounts(lists) {
  lists.forEach(list => {
    const counts = countListChildElementsRecursively(list);
    list.faqCount = counts.faqCount;
    list.listCount = counts.listCount;
    list.countText = createCountText(counts.faqCount, counts.listCount);
  });
}

// Resolve links and render markdown in a single pass.
// Returns a message for each double-bracket reference that doesn't resolve.
async function resolveLinksThenRenderMarkdown(items, sourceField, targetField, internalLinkIndex) {
  const problems = [];
  const { default: markdownItGitHubAlerts } = await import("markdown-it-github-alerts");
  md = md.use(markdownItGitHubAlerts, {
    markers: ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION", "ORC_REC"],
    titles: { "orc_rec": "ORC WG Recommendation" }
  });

  for (const item of items) {
    if (item[sourceField]) {
      // Source-specific links (e.g. cross-references between ENISA's SRP FAQs) are added by the item's own preprocessor
      const source = item._linkPreprocessor ? item._linkPreprocessor(item[sourceField], internalLinkIndex) : item[sourceField];
      const resolved = resolveLinks(source, item._linkResolutionContext, internalLinkIndex, craReferences, item);
      const env = {};
      const tokens = md.parse(resolved, env);
      for (const reference of findUnresolvedReferences(tokens)) {
        problems.push(`${item._posixPath || item.id} has a reference that doesn't resolve: ${reference}`);
      }
      item[targetField] = md.renderer.render(tokens, md.options, env);
    }
  }
  return problems;
}

// A reference that doesn't resolve would be published as literal brackets, and a list entry that
// names nothing would silently drop an FAQ from its list, so neither is ever deployed
function assertNoBrokenReferences(problems) {
  if (problems.length) {
    throw new Error(`${problems.length} broken reference(s) in the content:\n- ${problems.join("\n- ")}`);
  }
}

// ============================================================================
// Main Pipeline
// ============================================================================

// Create URL-friendly slug from text
function createSlug(text) {
  return text
    .toLowerCase()
    .replace("cyber resilience act", "cra")
    .replace(/[^\w\s-]/g, "") // Remove special characters except spaces and hyphens
    .replace(/\s+/g, "-")     // Replace spaces with hyphens
    .replace(/-+/g, "-")      // Replace multiple hyphens with single hyphen
    .replace(/^-|-$/g, "");   // Remove leading/trailing hyphens
}

// Fetch and process EC content, adding FAQs directly to main FAQ array
// (falls back to the last-known-good snapshot, see utils/fetch-with-fallback.js)
async function fetchAndAddECFaqs(faqs) {
  const _linkResolutionContext = "cra-basics";
  const { data: { createdAt, lastUpdatedAt, items } } = await fetchWithFallback({
    name: "The Commission's \"Cyber Resilience Act - Questions and Answers\"",
    url: EC_QANDA_API_URL,
    snapshotFile: "ec-qanda.json",
    parse: (body) => parseEcQandaDocument(JSON.parse(body))
  });

  for (const { question, answer } of items) {
    const slug = createSlug(question);
    const id = `${_linkResolutionContext}/${slug}`;

    faqs.push({
      id,
      type: FAQ,
      status: "official",
      _pageTitle: question,
      question,
      questionHtml: renderInlineMarkdown(question),
      answer,
      answerHtml: "",
      parents: [],
      _listed: true,
      permalink: `/faq/${id}/`,
      _linkResolutionContext,
      createdAt,
      lastUpdatedAt,
      _isNew: isNew(createdAt),
      _recentlyUpdated: recentlyUpdated(createdAt, lastUpdatedAt),
      author: "European Union",
      license: "CC-BY-4.0",
      licenseUrl: "https://commission.europa.eu/legal-notice_en#copyright-notice",
      srcUrl: "https://ec.europa.eu/commission/presscorner/detail/en/qanda_22_5375",
      source: "\"Cyber Resilience Act - Questions and Answers\"",
      disclaimer: "This FAQ is subject to the [disclaimer](https://commission.europa.eu/legal-notice_en#disclaimer) published on the European Commission's website.",
      disclaimerHtml: renderInlineMarkdown("This FAQ is subject to the [disclaimer](https://commission.europa.eu/legal-notice_en#disclaimer) published on the European Commission's website.")
    });
  }
}

// Fetch and process ENISA's Single Reporting Platform (SRP) FAQs, adding them directly to main FAQ array
// (falls back to the last-known-good snapshot, see utils/fetch-with-fallback.js)
// Returns the list description built from the page's intro (null if the page has none)
// ENISA's page doesn't expose its publication date, only the date of its last update.
// It was reported as launched on 26 February 2026:
// https://www.lexisnexis.com/en-gb/legal/news/enisa-publishes-faq-page-on-cyber-resilience-act-single-reporting-platform
const SRP_FAQ_PUBLISHED = new Date("2026-02-26");

async function fetchAndAddSrpFaqs(faqs) {
  const _linkResolutionContext = "srp";
  const { data: { lastUpdatedAt: pageUpdatedAt, intro, items } } = await fetchWithFallback({
    name: "ENISA's SRP FAQ page",
    url: SRP_FAQ_URL,
    snapshotFile: "enisa-srp-faq.html",
    parse: (html) => parseSrpFaqPage(html, SRP_FAQ_URL)
  });

  const createdAt = SRP_FAQ_PUBLISHED;
  const lastUpdatedAt = pageUpdatedAt || createdAt;  // Last update of the page as a whole

  // Quote the first paragraph of ENISA's intro, like the Commission's intro on
  // the official FAQs list (the following paragraph only points to the
  // Commission's FAQ). Links are reduced to their text: list descriptions are
  // displayed inside card links on the Topics page, and links can't be nested.
  let description = null;
  if (intro) {
    const dateStr = lastUpdatedAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const introText = intro
      .split(/\n\s*\n/)[0]
      .replace(/\[([^\]]*)\]\((?:\\.|[^()\\]|\([^()]*\))*\)/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    description = `**Message from ENISA**: _"${introText}"_\n\n**Last updated**: ${dateStr}`;
  }

  // Questions numbered like an earlier one can't be identified by their number
  // (ENISA once numbered a new question with an existing number): the first
  // question keeps the `faq_<n>` id, the others are identified by their
  // question slug, like unnumbered questions. Warn, as the numbering is
  // likely a mistake that ENISA will fix, changing those ids.
  const duplicates = items.filter(item => item.duplicateNumber);
  if (duplicates.length > 0) {
    reportWarning({
      title: "Duplicate question numbers on ENISA's SRP FAQ page",
      message: `ENISA's SRP FAQ page (${SRP_FAQ_URL}) numbers several questions alike; ` +
        duplicates.map(item => {
          const first = items.find(other => other.questionNumber === item.questionNumber);
          return `question ${item.questionNumber} "${item.question}" has the number of "${first.question}" and is identified by its question slug instead`;
        }).join("; ") + "."
    });
  }

  for (const { questionNumber, duplicateNumber, question, updated, added, answer } of items) {
    const id = questionNumber && !duplicateNumber
      ? `${_linkResolutionContext}/faq_${questionNumber}`
      : `${_linkResolutionContext}/${createSlug(question)}`;

    // Questions ENISA marked "[NEW]" were added in the page's last update
    const faqCreatedAt = added ? lastUpdatedAt : createdAt;
    // Only questions ENISA marked "[UPDATED]" changed in the page's last update
    const faqLastUpdatedAt = updated ? lastUpdatedAt : faqCreatedAt;

    faqs.push({
      id,
      type: FAQ,
      status: "official",
      _pageTitle: question,
      question,
      questionHtml: renderInlineMarkdown(question),
      questionNumber,
      answer,
      answerHtml: "",
      parents: [],
      _listed: true,
      permalink: `/faq/${id}/`,
      _linkResolutionContext,
      _linkPreprocessor: linkSrpCrossReferences,  // "FAQ 21", "subsection 5.1"
      createdAt: faqCreatedAt,
      lastUpdatedAt: faqLastUpdatedAt,
      _isNew: isNew(faqCreatedAt),
      _recentlyUpdated: recentlyUpdated(faqCreatedAt, faqLastUpdatedAt),
      author: "European Union Agency for Cybersecurity (ENISA)",
      authorUrl: "https://www.enisa.europa.eu/",
      license: "ENISA legal notice",
      licenseUrl: "https://www.enisa.europa.eu/about-enisa/legal-notice",
      srcUrl: SRP_FAQ_URL,
      source: "\"All you need to know about the CRA SRP\"",
      disclaimer: "This FAQ is subject to the [legal notice](https://www.enisa.europa.eu/about-enisa/legal-notice) published on ENISA's website. Its content was extracted from ENISA's web page when this website was built; please check the original page for accuracy.",
      disclaimerHtml: renderInlineMarkdown("This FAQ is subject to the [legal notice](https://www.enisa.europa.eu/about-enisa/legal-notice) published on ENISA's website. Its content was extracted from ENISA's web page when this website was built; please check the original page for accuracy.")
    });
  }

  return { description };
}

// Add the FAQs and lists of a Commission document parsed from its PDF, returning its root list
async function addOfficialDocument(parse, faqs, lists, rootList) {
  const result = await parse();
  faqs.push(...result.faqs);
  lists.push(...result.lists);
  result.rootList.parents.push(rootList);
  return result.rootList;
}

// Orchestrate the complete data processing pipeline
async function processAllContent() {
  const entries = await fs.readdir(FAQ_DIR, { withFileTypes: true, recursive: true });

  const faqs = [], guidanceRequests = [], lists = [];
  let rootList;

  for (const entry of entries) {
    if (isFaq(entry)) {
      const file = await getMarkdownFile(entry);
      const faq = createFaq(file);
      faqs.push(faq);
    } else if (isGuidance(entry)) {
      const file = await getMarkdownFile(entry);
      const guidanceRequest = createGuidanceRequest(file);
      guidanceRequests.push(guidanceRequest);
    } else if (isList(entry)) {
      const file = await getREADME(entry);
      const list = createList(file);
      lists.push(list);
      if (list.id === ROOT_LIST_ID) { rootList = list; }
    }
  }

  assertUniqueFaqIds(faqs);

  // Fetch and add EC content (now handled by dynamic list system)
  await fetchAndAddECFaqs(faqs);

  // Fetch and add ENISA's SRP FAQs (also handled by dynamic list system)
  const srpFaqs = await fetchAndAddSrpFaqs(faqs);

  // Add the Commission's "FAQs on the Cyber Resilience Act" (Markdown version of the PDF)
  const officialFaqList = await addOfficialDocument(parseOfficialFAQs, faqs, lists, rootList);

  // Add the Commission's FAQs on the conformity assessment regime (Markdown extracted from the PDF)
  const conformityAssessmentFaqList = await addOfficialDocument(parseConformityAssessmentFAQs, faqs, lists, rootList);

  crossReferenceFaqsAndGuidanceRequests(faqs, guidanceRequests);

  // Cross-reference YAML-based lists and FAQs
  const problems = crossReferenceListsAndFaqs(lists, faqs);

  // Create, populate, and insert dynamic lists
  const endDynamicLists = createAndInsertDynamicLists(lists, rootList, faqs);

  // Describe the SRP FAQs list with the intro of ENISA's page
  const srpList = lists.find(list => list.id === 'srp');
  if (srpList && srpFaqs.description) {
    srpList.description = srpFaqs.description;
  }

  rootList.children.push(officialFaqList, conformityAssessmentFaqList, ...endDynamicLists);

  calculateListCounts(lists);

  const internalLinkIndex = createInternalLinkIndex(faqs, lists, guidanceRequests);

  // Resolve links and render markdown to HTML
  problems.push(
    ...await resolveLinksThenRenderMarkdown(faqs, 'answer', 'answerHtml', internalLinkIndex),
    ...await resolveLinksThenRenderMarkdown(guidanceRequests, 'body', 'bodyHtml', internalLinkIndex),
    ...await resolveLinksThenRenderMarkdown(lists, 'description', 'descriptionHtml', internalLinkIndex)
  );
  assertNoBrokenReferences(problems);

  const acknowledgements = await processAcknowledgements(AUTHORS_PATH, CONTRIBUTORS_PATH);

  // Create simple JSON API
  const api = createApiArray({ faqs, "guidance-requests": guidanceRequests, lists, documents: [officialGuidance] });

  return {
    faqs,
    guidanceRequests,
    lists,
    rootList,
    acknowledgements,
    api
  };
}

// ============================================================================
// Module Export
// ============================================================================

// Main entry point for 11ty data processing

module.exports = processAllContent;
