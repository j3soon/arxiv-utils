// Renames arXiv PDFs that were saved by something other than this extension's
// "Direct Download" link, e.g. the download button of the Google Scholar PDF Reader
// or Chrome's built-in PDF viewer.
//
// The Scholar PDF Reader saves the PDF from a `blob:` URL and names it after the last
// part of the original URL, so an arXiv paper arrives as e.g. `2401.02524v2.pdf`.
// We recognise that name, look the paper up in the arXiv API and suggest the
// filename built from the user's filename format.
//
// PDFs from other publishers (e.g., ACM, Springer, IEEE conference proceedings) are
// recognised by their DOI, either in the download URL or, for `blob:` downloads,
// from a DOI-style filename such as ACM's `3292500.3330701.pdf`, and looked up in
// the Crossref API.
//
// Some sites need a rule of their own, because their PDF URLs carry no DOI:
// - ACL Anthology PDFs (e.g., 2023.acl-long.1.pdf or P19-1001.pdf) are named after
//   their Anthology ID, from which the paper's ACL DOI is rebuilt for Crossref.
// - bioRxiv and medRxiv PDFs carry their DOI with a version suffix
//   (e.g., 2023.01.01.522434v1.full.pdf), which is removed before the lookup.
// - PMLR PDFs are looked up in the citation metadata of the paper's page, which, like
//   the APIs above, allows cross-origin requests without a host permission.
//
// Any other PDF (e.g., from NeurIPS, OpenReview or CVF) is looked up in the citation
// metadata of its paper's page when the user has granted the optional permission for
// all sites; see buildVenueFilenameAsync.
//
// The filename helpers below mirror the ones in content.js (which is a classic
// content script and cannot be imported from this module).

const LOG_PREFIX = "[arXiv-utils]";
const DEFAULT_FILENAME_FORMAT = '${title}, ${firstAuthor} et al., ${publishedYear}, v${version}.pdf';
const DEFAULT_FILENAME_REPLACEMENT_RULES = '[]';
// Chrome gives up on a listener that has not answered after about 15 seconds and keeps
// the original name, so all lookups for one download must finish well before that.
// The arXiv API often takes 5-10 seconds, so arXiv papers are first read from their
// abstract page, which is served quickly; the API is only the fallback.
const ARXIV_PAGE_TIMEOUT_MS = 4000;
const API_TIMEOUT_MS = 9000;

// New-style arXiv ids (0704.0001 onwards), optionally with a version and .pdf suffix.
const ARXIV_FILENAME_REGEXP = /^(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/i;
const ARXIV_URL_REGEXP = /^https?:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/pdf\//i;
// Old-style arXiv ids (e.g., hep-th/9901001v1) in a PDF URL's path. arXiv names these
// PDFs after the number only (9901001v1.pdf), so the archive is taken from the URL.
const ARXIV_OLD_ID_PATH_REGEXP = /^\/pdf\/([a-z-]+(?:\.[a-z]{2})?)\/(\d{7})(?:v\d+)?(?:\.pdf)?\/?$/i;
const ARXIV_OLD_FILENAME_REGEXP = /^(\d{7}(?:v\d+)?)(?:\.pdf)?$/i;

// A DOI at the end of a URL's path, e.g. https://dl.acm.org/doi/pdf/10.1145/3292500.3330701.
// It is matched against the pathname only, so a DOI in a query parameter is ignored.
// Only single-segment suffixes are matched, and the DOI must end the path, so a file
// under it (e.g. a supplementary file under .../10.1145/xxx/suppl_file/) is not taken
// for the paper, even when it is named after the DOI suffix.
const DOI_IN_PATH_REGEXP = /\b(10\.\d{4,9}\/[^?#\s/]+)$/;
// DOI suffixes that publishers use as the PDF filename, so the DOI can be rebuilt from
// a `blob:` download's name alone.
const DOI_FILENAME_RULES = [
  { prefix: '10.1145', regexp: /^(\d{7}\.\d{7})(?:\.pdf)?$/i },  // ACM
  // bioRxiv DOIs end with 6 digits after the date, medRxiv DOIs with 8.
  { prefix: '10.1101', regexp: /^(\d{4}\.\d{2}\.\d{2}\.\d{6}(?:\d{2})?)v\d+(?:\.full)?(?:\.pdf)?$/i },  // bioRxiv, medRxiv
];
// bioRxiv and medRxiv PDF URLs end with the DOI plus a version, e.g.
// https://www.biorxiv.org/content/10.1101/2023.01.01.522434v1.full.pdf.
const BIORXIV_DOI_VERSION_REGEXP = /^(10\.1101\/.+?)v\d+(?:\.full)?$/i;

// ACL Anthology IDs, new style (2023.acl-long.1, 2024.findings-acl.12) and old style
// (P19-1001), optionally followed by a revision (2023.acl-long.1v2). Volumes
// (2023.acl-long.pdf) and attachments (2023.acl-long.1.Software.zip) do not match.
const ACL_ID_REGEXP = /^(\d{4}\.[a-z0-9]+(?:-[a-z0-9]+)*\.\d+|[a-z]\d{2}-\d{4})(?:v\d+)?(?:\.pdf)?$/i;
// e.g. https://aclanthology.org/2023.acl-long.1.pdf, https://www.aclweb.org/anthology/P19-1001.pdf
const ACL_URL_REGEXP = /^https?:\/\/(?:(?:www\.)?aclanthology\.org|(?:www\.)?aclweb\.org\/anthology)\//i;

// PMLR PDFs, e.g. https://proceedings.mlr.press/v202/zhang23a/zhang23a.pdf, or in older
// volumes https://proceedings.mlr.press/v37/ioffe15.pdf. Their pages are at
// https://proceedings.mlr.press/v202/zhang23a.html. Supplements (zhang23a-supp.pdf) do
// not match.
const PMLR_PDF_PATH_REGEXP = /^\/(v\d+)\/(?:([^/]+)\/)?([^/]+)\.pdf$/i;

// Filenames this extension already chose for its own downloads, keyed by URL. Each URL
// keeps a queue, because the same PDF can be requested again before the first
// download reaches onDeterminingFilename (e.g., a double click, or the content script
// being injected twice right after installation).
const ownDownloadFilenames = new Map();

// Returns a function that removes this entry again, for when the download fails to
// start and onDeterminingFilename will never consume it.
export function rememberOwnDownload(url, filename) {
  const entry = { filename };
  const queue = ownDownloadFilenames.get(url) || [];
  queue.push(entry);
  ownDownloadFilenames.set(url, queue);
  return () => {
    const current = ownDownloadFilenames.get(url);
    const index = current ? current.indexOf(entry) : -1;
    if (index === -1)
      return;
    current.splice(index, 1);
    if (!current.length)
      ownDownloadFilenames.delete(url);
  };
}

function takeOwnDownloadFilename(url) {
  const queue = ownDownloadFilenames.get(url);
  if (!queue)
    return undefined;
  const entry = queue.shift();
  if (!queue.length)
    ownDownloadFilenames.delete(url);
  return entry.filename;
}

function basename(path) {
  return (path || '').split(/[\\/]/).pop();
}

// Return the arXiv id if this download looks like an arXiv PDF, otherwise null.
export function getArxivIdFromDownload(item) {
  const url = item.finalUrl || item.url || '';
  const fromBlob = url.startsWith('blob:');
  const fromArxiv = ARXIV_URL_REGEXP.test(url);
  if (!fromBlob && !fromArxiv)
    return null;
  const match = basename(item.filename).match(ARXIV_FILENAME_REGEXP);
  if (match)
    return match[1];
  if (!fromArxiv)
    return null;
  const oldId = getUrlPath(url).match(ARXIV_OLD_ID_PATH_REGEXP);
  const oldFilename = basename(item.filename).match(ARXIV_OLD_FILENAME_REGEXP);
  if (oldId && oldFilename && oldFilename[1].startsWith(oldId[2]))
    return `${oldId[1]}/${oldFilename[1]}`;
  return null;
}

function getUrlPath(url) {
  try {
    return new URL(url).pathname;
  } catch (error) {
    return '';
  }
}

function getDoiFromUrl(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch (error) {
    return null;
  }
  try {
    path = decodeURIComponent(path);
  } catch (error) { /* keep the encoded pathname */ }
  const match = path.match(DOI_IN_PATH_REGEXP);
  return match ? match[1].replace(/\.pdf$/i, '') : null;
}

// Return the DOI if this download looks like a paper PDF named after its DOI,
// otherwise null. The filename must be the DOI's last part (e.g. `3292500.3330701.pdf`
// for 10.1145/3292500.3330701), so supplementary files under the same DOI are skipped.
export function getDoiFromDownload(item) {
  const filename = basename(item.filename).replace(/\.pdf$/i, '').toLowerCase();
  if (!filename)
    return null;
  for (const url of [item.finalUrl, item.url]) {
    const doi = url && !url.startsWith('blob:') ? getDoiFromUrl(url) : null;
    if (doi && doi.split('/').pop().toLowerCase() === filename)
      return doi.replace(BIORXIV_DOI_VERSION_REGEXP, '$1');
  }
  if ((item.finalUrl || item.url || '').startsWith('blob:')) {
    for (const rule of DOI_FILENAME_RULES) {
      const match = basename(item.filename).match(rule.regexp);
      if (match)
        return `${rule.prefix}/${match[1]}`;
    }
  }
  return null;
}

function getUrlPathBasename(url) {
  try {
    const name = new URL(url).pathname.split('/').pop();
    try {
      return decodeURIComponent(name);
    } catch (error) {
      return name;
    }
  } catch (error) {
    return '';
  }
}

// Return the ACL Anthology ID (without a revision suffix) if this download is an ACL
// Anthology paper PDF, otherwise null. From aclanthology.org the filename must be the
// URL's last part; a `blob:` download is recognised by its filename alone.
export function getAclIdFromDownload(item) {
  const filename = basename(item.filename);
  const match = filename.match(ACL_ID_REGEXP);
  if (!match)
    return null;
  if ((item.finalUrl || item.url || '').startsWith('blob:'))
    return match[1];
  for (const url of [item.finalUrl, item.url]) {
    if (url && ACL_URL_REGEXP.test(url) && getUrlPathBasename(url).toLowerCase() === filename.toLowerCase())
      return match[1];
  }
  return null;
}

// The DOIs an ACL Anthology paper may have, most likely first. Papers from 2014 and
// some from 2015 have DOIs under 10.3115, later ones under 10.18653. Many papers, e.g.
// from older venues and some workshops, have none.
export function getAclDois(aclId) {
  const oldStyle = aclId.match(/^[a-z](\d{2})-/i);
  if (!oldStyle)
    return [`10.18653/v1/${aclId}`];
  const id = aclId.toUpperCase();
  return Number(oldStyle[1]) <= 15 ? [`10.3115/v1/${id}`, `10.18653/v1/${id}`] : [`10.18653/v1/${id}`];
}

// Return the PMLR paper's key and page URL if this download is a PMLR paper PDF named
// after the URL's last part, otherwise null.
export function getPmlrPageFromDownload(item) {
  const filename = basename(item.filename).toLowerCase();
  for (const candidate of [item.finalUrl, item.url]) {
    let url;
    try {
      url = new URL(candidate);
    } catch (error) {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || url.hostname !== 'proceedings.mlr.press')
      continue;
    const match = url.pathname.match(PMLR_PDF_PATH_REGEXP);
    if (!match)
      continue;
    const [, volume, folder, key] = match;
    if (folder ? folder !== key : /-supp$/i.test(key))
      continue;
    if (`${key}.pdf`.toLowerCase() !== filename)
      continue;
    return { id: key, pageUrl: `https://proceedings.mlr.press/${volume}/${key}.html` };
  }
  return null;
}

function decodeXmlEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function getTagText(xml, tag) {
  const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlEntities(match[1]).trim() : '';
}

// Service workers have no DOMParser, so the Atom response is read with regular expressions.
export function parseArticleInfo(xml) {
  const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/);
  if (!entryMatch)
    return null;
  const entry = entryMatch[1];
  const escapedTitle = getTagText(entry, 'title').replace(/\s+/g, ' ');
  if (!escapedTitle || escapedTitle === 'Error')
    return null;
  const names = [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map(m => decodeXmlEntities(m[1]).trim());
  const firstAuthor = names[0] || '';
  const firstAuthorFamilyName = firstAuthor.split(' ').pop();
  const published = getTagText(entry, 'published').split('-');
  const updated = getTagText(entry, 'updated').split('-');
  const versionMatch = entry.match(/href="[^"]*arxiv\.org\/abs\/[^"]*v(\d+)"/);
  return {
    escapedTitle,
    firstAuthor,
    firstAuthorFamilyName,
    firstAuthorFamilyNameLowerCase: firstAuthorFamilyName.toLowerCase(),
    authors: names.join(', '),
    publishedYear: published[0] || '',
    updatedYear: updated[0] || '',
    publishedYear2Digits: (published[0] || '').slice(-2),
    updatedYear2Digits: (updated[0] || '').slice(-2),
    publishedMonth: published[1] || '',
    updatedMonth: updated[1] || '',
    publishedDay: (published[2] || '').split('T')[0],
    updatedDay: (updated[2] || '').split('T')[0],
    version: versionMatch ? versionMatch[1] : '',
  };
}

function cleanCrossrefText(text) {
  // Crossref titles may contain markup such as <i>…</i> and HTML entities.
  return decodeXmlEntities(String(text || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Build the fields used by the filename format for a paper without an arXiv version.
function makeArticleInfo({ title, names, firstAuthorFamilyName, year, month, day }) {
  const firstAuthor = names[0] || '';
  const familyName = firstAuthorFamilyName || firstAuthor.split(' ').pop();
  const pad = part => part ? part.padStart(2, '0') : '';
  return {
    escapedTitle: title,
    firstAuthor,
    firstAuthorFamilyName: familyName,
    firstAuthorFamilyNameLowerCase: familyName.toLowerCase(),
    authors: names.join(', '),
    publishedYear: year || '',
    updatedYear: year || '',
    publishedYear2Digits: (year || '').slice(-2),
    updatedYear2Digits: (year || '').slice(-2),
    publishedMonth: pad(month),
    updatedMonth: pad(month),
    publishedDay: pad(day),
    updatedDay: pad(day),
    version: '',
  };
}

// Read a Crossref /works/{doi} response into the fields used by the filename format.
// DOI papers have no arXiv version, so `version` is empty.
export function parseCrossrefWork(json) {
  const work = json && json.message;
  const title = cleanCrossrefText(work?.title?.[0]);
  if (!title)
    return null;
  const subtitle = cleanCrossrefText(work.subtitle?.[0]);
  const names = (work.author || [])
    .map(author => cleanCrossrefText(author.name || [author.given, author.family].filter(Boolean).join(' ')))
    .filter(Boolean);
  const [year, month, day] = ((work.published || work.issued)?.['date-parts']?.[0] || [])
    .map(part => String(part));
  return makeArticleInfo({
    title: subtitle ? `${title}: ${subtitle}` : title,
    names,
    firstAuthorFamilyName: cleanCrossrefText(work.author?.[0]?.family),
    year, month, day,
  });
}

// Read the Highwire `citation_*` meta tags of a paper's page (as used by Google Scholar)
// into a map from tag name to contents. Service workers have no DOMParser, so the
// tags are read with regular expressions.
function readCitationMeta(html) {
  const pairs = [];
  for (const [tag] of String(html || '').matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attributes = new Map();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g))
      attributes.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted);
    pairs.push([attributes.get('name'), attributes.get('content')]);
  }
  return citationMetaFromPairs(pairs);
}

// Collect [name, content] pairs of meta tags into a map from citation tag name to contents.
function citationMetaFromPairs(pairs) {
  const meta = new Map();
  for (const [rawName, rawContent] of pairs) {
    const name = String(rawName || '').toLowerCase();
    if (!name.startsWith('citation_') || typeof rawContent !== 'string')
      continue;
    const content = cleanCrossrefText(rawContent);
    if (content)
      meta.set(name, [...(meta.get(name) || []), content]);
  }
  return meta;
}

// Authors are given as "First Last" or "Last, First".
function readCitationAuthors(meta) {
  return (meta.get('citation_author') || []).map(author => {
    const [family, given] = author.split(/\s*,\s*/, 2);
    return given ? { name: `${given} ${family}`, family } : { name: author };
  });
}

// Split a date such as "2023/07/03", "2023-07" or "2023" into its parts.
function splitCitationDate(date) {
  const [year, month, day] = String(date || '').split(/[\/-]/);
  return {
    year: /^\d{4}$/.test(year || '') ? year : '',
    month: /^\d{1,2}$/.test(month || '') ? month : '',
    day: /^\d{1,2}$/.test(day || '') ? day : '',
  };
}

// Read a paper page's citation meta tags into the fields used by the filename format.
export function parseCitationMeta(html) {
  return citationMetaToArticleInfo(readCitationMeta(html));
}

function citationMetaToArticleInfo(meta) {
  const title = meta.get('citation_title')?.[0];
  if (!title)
    return null;
  const authors = readCitationAuthors(meta);
  const date = (meta.get('citation_publication_date') || meta.get('citation_date') || meta.get('citation_online_date') || [])[0];
  return makeArticleInfo({
    title,
    names: authors.map(author => author.name),
    firstAuthorFamilyName: authors[0]?.family,
    ...splitCitationDate(date),
  });
}

// Read an arXiv abstract page (https://arxiv.org/abs/<id>) into the same fields as
// parseArticleInfo gives for the arXiv API: `citation_date` is the first version's date,
// `citation_online_date` the shown version's date, and the shown version is the only
// one in the submission history that is not a link. As in content.js, the first
// author's family name is the last word of the name.
export function parseArxivAbsPage(html) {
  const meta = readCitationMeta(html);
  const title = meta.get('citation_title')?.[0];
  const published = splitCitationDate(meta.get('citation_date')?.[0]);
  const online = splitCitationDate(meta.get('citation_online_date')?.[0]);
  const updated = online.year ? online : published;
  const version = String(html || '').match(/<strong>\s*\[v(\d+)\]\s*<\/strong>/i)?.[1];
  if (!title || !published.year || !version)
    return null;
  const names = readCitationAuthors(meta).map(author => author.name);
  const firstAuthor = names[0] || '';
  const firstAuthorFamilyName = firstAuthor.split(' ').pop();
  const pad = part => part ? part.padStart(2, '0') : '';
  return {
    escapedTitle: title,
    firstAuthor,
    firstAuthorFamilyName,
    firstAuthorFamilyNameLowerCase: firstAuthorFamilyName.toLowerCase(),
    authors: names.join(', '),
    publishedYear: published.year,
    updatedYear: updated.year,
    publishedYear2Digits: published.year.slice(-2),
    updatedYear2Digits: updated.year.slice(-2),
    publishedMonth: pad(published.month),
    updatedMonth: pad(updated.month),
    publishedDay: pad(published.day),
    updatedDay: pad(updated.day),
    version,
  };
}

// Without a version (DOI papers), drop "v${version}" and the separator before it, so
// the default format gives "..., 2019.pdf" instead of "..., 2019, v.pdf".
function removeEmptyVersion(filenameFormat) {
  return filenameFormat.replace(/[\s,._-]*v\$\{version\}/g, '').replace(/\$\{version\}/g, '');
}

// Placeholders are replaced in one pass with a callback, so metadata is inserted as
// literal text: a title containing `$&` or `${firstAuthor}` is not read as a
// replacement pattern or placeholder. As in content.js, only the first occurrence of
// each placeholder is replaced.
function formatFileName(filenameFormat, id, articleInfo) {
  const values = new Map([
    ['title', articleInfo.escapedTitle],
    ['firstAuthor', articleInfo.firstAuthor],
    ['firstAuthorFamilyName', articleInfo.firstAuthorFamilyName],
    ['firstAuthorFamilyNameLowerCase', articleInfo.firstAuthorFamilyNameLowerCase],
    ['authors', articleInfo.authors],
    ['publishedYear', articleInfo.publishedYear],
    ['updatedYear', articleInfo.updatedYear],
    ['publishedYear2Digits', articleInfo.publishedYear2Digits],
    ['updatedYear2Digits', articleInfo.updatedYear2Digits],
    ['publishedMonth', articleInfo.publishedMonth],
    ['updatedMonth', articleInfo.updatedMonth],
    ['publishedDay', articleInfo.publishedDay],
    ['updatedDay', articleInfo.updatedDay],
    ['version', articleInfo.version],
    ['paperid', id],
  ]);
  const replaced = new Set();
  return filenameFormat.replace(/\$\{(\w+)\}/g, (placeholder, name) => {
    if (!values.has(name) || replaced.has(name))
      return placeholder;
    replaced.add(name);
    return values.get(name);
  });
}

function parseFilenameReplacementRules(rulesText) {
  try {
    const rules = JSON.parse(rulesText);
    if (Array.isArray(rules) && rules.every(r => r && typeof r.from === 'string' && r.from !== '' && typeof r.to === 'string'))
      return rules;
  } catch (error) { /* fall through */ }
  console.error(LOG_PREFIX, "Error: Invalid filename replacement rules. Falling back to default rules.");
  return [];
}

function applyFilenameReplacementRules(fileName, rules) {
  const MAX_FILENAME_BYTES = 255;
  const pdfSuffix = fileName.match(/(\.pdf)\s*$/i);
  if (pdfSuffix)
    fileName = fileName.slice(0, -pdfSuffix[0].length);
  const suffix = pdfSuffix?.[1] || '';
  if (rules.length) {
    const replacements = new Map();
    for (const rule of rules)
      if (!replacements.has(rule.from)) replacements.set(rule.from, rule.to);
    const pattern = new RegExp(rules.map(rule => rule.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gu');
    fileName = fileName.replace(pattern, match => replacements.get(match));
  }
  fileName = fileName
    .replace(/[/:]/g, ',')
    .replace(/[\\?*|"<>]/g, '_')
    .replace(/\n/g, '');
  const encoder = new TextEncoder();
  const maxBaseBytes = MAX_FILENAME_BYTES - encoder.encode(suffix).length;
  let base = '';
  let bytes = 0;
  for (const char of fileName) {
    const charBytes = encoder.encode(char).length;
    if (bytes + charBytes > maxBaseBytes) break;
    base += char;
    bytes += charBytes;
  }
  base = base.replace(/^\.+|\.+$/g, '_');
  return (base || 'download') + suffix;
}

async function fetchTextWithTimeout(url, fetchImpl, timeoutMs = API_TIMEOUT_MS, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response.ok)
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function formatWithUserOptions(id, articleInfo, storage) {
  const options = await storage.get({
    'filename_format': DEFAULT_FILENAME_FORMAT,
    'filename_replacement_rules': DEFAULT_FILENAME_REPLACEMENT_RULES,
  });
  const filenameFormat = articleInfo.version ? options.filename_format : removeEmptyVersion(options.filename_format);
  return applyFilenameReplacementRules(
    formatFileName(filenameFormat, id, articleInfo),
    parseFilenameReplacementRules(options.filename_replacement_rules)
  );
}

async function fetchArxivArticleInfoAsync(id, fetchImpl) {
  try {
    const html = await fetchTextWithTimeout(`https://arxiv.org/abs/${id}`, fetchImpl, ARXIV_PAGE_TIMEOUT_MS);
    const articleInfo = parseArxivAbsPage(html);
    if (articleInfo)
      return articleInfo;
    console.warn(LOG_PREFIX, `No citation metadata on the arXiv page of ${id}, trying the arXiv API.`);
  } catch (error) {
    console.warn(LOG_PREFIX, `Could not read the arXiv page of ${id}, trying the arXiv API.`, error);
  }
  const xml = await fetchTextWithTimeout(`https://export.arxiv.org/api/query?id_list=${id}`, fetchImpl);
  const articleInfo = parseArticleInfo(xml);
  if (!articleInfo)
    throw new Error('No article found in arXiv API response');
  return articleInfo;
}

export async function buildFilenameAsync(id, fetchImpl = fetch, storage = chrome.storage.sync) {
  return formatWithUserOptions(id, await fetchArxivArticleInfoAsync(id, fetchImpl), storage);
}

// `id` is the paper id for ${paperid}; it defaults to the DOI.
export async function buildDoiFilenameAsync(doi, fetchImpl = fetch, storage = chrome.storage.sync, id = doi) {
  const text = await fetchTextWithTimeout(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, fetchImpl);
  const articleInfo = parseCrossrefWork(JSON.parse(text));
  if (!articleInfo)
    throw new Error('No work found in Crossref API response');
  return formatWithUserOptions(id, articleInfo, storage);
}

// Try each DOI the ACL Anthology paper may have, moving on only when Crossref does not
// know one, so a slow or failing Crossref is not asked again.
export async function buildAclFilenameAsync(aclId, fetchImpl = fetch, storage = chrome.storage.sync) {
  const dois = getAclDois(aclId);
  for (const [index, doi] of dois.entries()) {
    try {
      return await buildDoiFilenameAsync(doi, fetchImpl, storage, aclId);
    } catch (error) {
      if (error.status !== 404 || index === dois.length - 1)
        throw error;
    }
  }
}

export async function buildCitationPageFilenameAsync(id, pageUrl, fetchImpl = fetch, storage = chrome.storage.sync) {
  const articleInfo = parseCitationMeta(await fetchTextWithTimeout(pageUrl, fetchImpl));
  if (!articleInfo)
    throw new Error(`No citation metadata found in ${pageUrl}`);
  return formatWithUserOptions(id, articleInfo, storage);
}

// Papers from other venues (NeurIPS, OpenReview, CVF, IJCAI, JMLR, USENIX, AAAI and
// other Open Journal Systems sites, ...). Their pages describe the paper with the same
// citation meta tags as PMLR, but do not allow cross-origin requests, so this needs the
// optional permission for all sites, which the user grants on the options page.
// The paper's page is found
// - from the PDF's URL, for sites whose PDF and page URLs follow a known pattern;
// - otherwise in the page the PDF was opened from (the download's referrer) or in an
//   open tab of the same site, taken only if its citation_pdf_url is this PDF.
// A page that is open in a tab is read from the tab, which also works on sites that
// challenge automated requests (e.g., OpenReview); other pages are fetched.
// A `blob:` download (e.g., from the Google Scholar PDF Reader) is traced back to the
// open tab whose URL ends with the downloaded file's name.
export const ALL_SITES_ORIGINS = ['http://*/*', 'https://*/*'];
const VENUE_LOOKUP_TIMEOUT_MS = 10000;
const VENUE_PAGE_TIMEOUT_MS = 5000;
const MAX_SAME_SITE_TABS = 3;

// Each rule returns the URL of the page of the paper whose PDF is at `url`, or null.
const PAPER_PAGE_RULES = [
  // NeurIPS: .../paper_files/paper/2023/file/<hash>-Paper-Conference.pdf has its page at
  // .../paper_files/paper/2023/hash/<hash>-Abstract-Conference.html. The hash alone is
  // not unique across years. Supplements (<hash>-Supplemental-Conference.pdf) do not match.
  url => {
    if (!/^(?:proceedings\.neurips\.cc|papers\.(?:nips|neurips)\.cc)$/i.test(url.hostname))
      return null;
    const match = url.pathname.match(/^(.*)\/file\/([0-9a-f]{32})-Paper((?:-\w+)*)\.pdf$/i);
    return match && `${url.origin}${match[1]}/hash/${match[2]}-Abstract${match[3]}.html`;
  },
  // OpenReview: /pdf?id=<id> has its page at /forum?id=<id>.
  url => {
    const id = url.searchParams.get('id');
    if (!/^(?:www\.)?openreview\.net$/i.test(url.hostname) || url.pathname !== '/pdf' || !id)
      return null;
    return `${url.origin}/forum?id=${encodeURIComponent(id)}`;
  },
  // CVF: /content/ICCV2023/papers/<name>_paper.pdf has its page at
  // /content/ICCV2023/html/<name>_paper.html (likewise /content_cvpr_2016/... and
  // workshops). Supplements are under /supplemental/ and do not match.
  url => {
    if (!/^openaccess\.thecvf\.com$/i.test(url.hostname))
      return null;
    const match = url.pathname.match(/^(\/content.*?)\/papers\/([^/]+_paper)\.pdf$/i);
    return match && `${url.origin}${match[1]}/html/${match[2]}.html`;
  },
  // IJCAI: /proceedings/2023/0001.pdf has its page at /proceedings/2023/1.
  url => {
    if (!/^(?:www\.)?ijcai\.org$/i.test(url.hostname))
      return null;
    const match = url.pathname.match(/^\/proceedings\/(\d{4})\/(\d+)\.pdf$/i);
    return match && `${url.origin}/proceedings/${match[1]}/${Number(match[2])}`;
  },
  // JMLR: /papers/volume24/22-1144/22-1144.pdf has its page at /papers/v24/22-1144.html.
  url => {
    if (!/^(?:www\.)?jmlr\.org$/i.test(url.hostname))
      return null;
    const match = url.pathname.match(/^\/papers\/volume(\d+)\/([^/]+)\/\2\.pdf$/i);
    return match && `${url.origin}/papers/v${match[1]}/${match[2]}.html`;
  },
  // Open Journal Systems (e.g., AAAI at ojs.aaai.org): .../article/download/26000/25772
  // (or .../article/view/26000/25772) has its page at .../article/view/26000.
  url => {
    const match = url.pathname.match(/^(.*\/article)\/(?:download|view)\/(\d+)\/\d+(?:\/\d+)?$/i);
    return match && `${url.origin}${match[1]}/view/${match[2]}`;
  },
];

function getHttpUrl(text, base) {
  try {
    const url = new URL(text, base);
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch (error) {
    return null;
  }
}

function isPdfDownload(item) {
  return item.mime === 'application/pdf' || /\.pdf$/i.test(basename(item.filename));
}

// The site a URL belongs to, for matching a PDF with tabs of the same site.
function getSite(url) {
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

// Compare URLs regardless of protocol, `www.` and a trailing slash.
function getComparableUrl(url) {
  return `${getSite(url)}${url.pathname.replace(/\/$/, '')}${url.search}`;
}

// Return the http(s) URLs the PDF was downloaded from. A `blob:` download is traced back
// to the most recently used tab whose URL ends with the file's name.
function getPdfSourceUrls(item, openTabs) {
  const urls = [item.finalUrl, item.url].map(url => getHttpUrl(url)).filter(Boolean);
  if (urls.length)
    return urls.filter((url, index) => urls.findIndex(other => other.href === url.href) === index);
  if (!(item.finalUrl || item.url || '').startsWith('blob:'))
    return [];
  const filename = basename(item.filename).toLowerCase();
  for (const tab of openTabs) {
    const name = getUrlPathBasename(tab.url).toLowerCase();
    if (name && (name === filename || `${name}.pdf` === filename))
      return [getHttpUrl(tab.url)];
  }
  return [];
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

// Read the citation meta tags of a page, from its tab when it is open.
async function readPageCitationMeta(url, openTabs, { fetchImpl, scripting }, timeoutMs) {
  const tab = openTabs.find(tab => tab.url === url.href && !tab.discarded);
  if (tab) {
    try {
      const [injection] = await withTimeout(scripting.executeScript({
        target: { tabId: tab.id },
        func: () => [...document.querySelectorAll('meta[name^="citation_" i]')]
          .map(meta => [meta.getAttribute('name'), meta.getAttribute('content')]),
      }), timeoutMs, `Timed out reading tab ${tab.id}`);
      const meta = citationMetaFromPairs(injection?.result || []);
      if (meta.size)
        return meta;
    } catch (error) {
      console.warn(LOG_PREFIX, `Could not read the open tab of ${url.href}, fetching it instead.`, error);
    }
  }
  // Send the site's cookies, which some sites need to tell a browser from a bot.
  return readCitationMeta(await fetchTextWithTimeout(url.href, fetchImpl, timeoutMs, { credentials: 'include' }));
}

// Look the PDF's paper up on its page. Resolves to null when it cannot be found, or the
// permission for the site was not granted, so the download keeps its name.
export async function buildVenueFilenameAsync(item, {
  fetchImpl = fetch,
  storage = chrome.storage.sync,
  permissions = chrome.permissions,
  tabs = chrome.tabs,
  scripting = chrome.scripting,
  timeoutMs = VENUE_LOOKUP_TIMEOUT_MS,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  const hasPermission = url => permissions.contains({ origins: [`${url.origin}/*`] });
  const openTabs = (await tabs.query({}))
    .filter(tab => getHttpUrl(tab.url))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const pdfUrls = [];
  for (const url of getPdfSourceUrls(item, openTabs))
    if (await hasPermission(url))
      pdfUrls.push(url);
  if (!pdfUrls.length)
    return null;

  const candidates = [];
  const addCandidate = (pageUrl, trusted) => {
    const url = getHttpUrl(pageUrl);
    if (url && ![...pdfUrls, ...candidates.map(candidate => candidate.url)].some(other => other.href === url.href))
      candidates.push({ url, trusted });
  };
  for (const pdfUrl of pdfUrls)
    for (const rule of PAPER_PAGE_RULES)
      addCandidate(rule(pdfUrl), true);
  addCandidate(item.referrer, false);
  const pdfSites = new Set(pdfUrls.map(getSite));
  openTabs.filter(tab => pdfSites.has(getSite(getHttpUrl(tab.url))))
    .slice(0, MAX_SAME_SITE_TABS)
    .forEach(tab => addCandidate(tab.url, false));

  const pdfKeys = new Set(pdfUrls.map(getComparableUrl));
  for (const { url, trusted } of candidates) {
    const remainingMs = Math.min(VENUE_PAGE_TIMEOUT_MS, deadline - Date.now());
    if (remainingMs <= 0)
      break;
    if (!await hasPermission(url))
      continue;
    let meta;
    try {
      meta = await readPageCitationMeta(url, openTabs, { fetchImpl, scripting }, remainingMs);
    } catch (error) {
      console.warn(LOG_PREFIX, `Could not read the paper page ${url.href}.`, error);
      continue;
    }
    const pdfOfPage = (meta.get('citation_pdf_url') || [])
      .map(pdfUrl => getHttpUrl(pdfUrl, url))
      .filter(Boolean);
    if (!trusted && !pdfOfPage.some(pdfUrl => pdfKeys.has(getComparableUrl(pdfUrl))))
      continue;
    const articleInfo = citationMetaToArticleInfo(meta);
    if (!articleInfo)
      continue;
    const id = meta.get('citation_doi')?.[0] || basename(item.filename).replace(/\.pdf$/i, '');
    return formatWithUserOptions(id, articleInfo, storage);
  }
  return null;
}

// Return how to look up this download's paper, or null to leave it alone.
function findPaperLookup(item) {
  const arxivId = getArxivIdFromDownload(item);
  if (arxivId)
    return { id: arxivId, buildFilename: () => buildFilenameAsync(arxivId) };
  const aclId = getAclIdFromDownload(item);
  if (aclId)
    return { id: aclId, buildFilename: () => buildAclFilenameAsync(aclId) };
  const pmlr = getPmlrPageFromDownload(item);
  if (pmlr)
    return { id: pmlr.id, buildFilename: () => buildCitationPageFilenameAsync(pmlr.id, pmlr.pageUrl) };
  const doi = getDoiFromDownload(item);
  if (doi)
    return { id: doi, buildFilename: () => buildDoiFilenameAsync(doi) };
  if (isPdfDownload(item))
    return { id: basename(item.filename), buildFilename: () => buildVenueFilenameAsync(item) };
  return null;
}

// Listener for chrome.downloads.onDeterminingFilename.
export function onDeterminingFilename(item, suggest) {
  // Keep the name this extension chose for its own "Direct Download" link. A Direct
  // Download without a name (its article info was unavailable) is looked up below.
  if (item.byExtensionId === chrome.runtime.id) {
    const ownFilename = takeOwnDownloadFilename(item.url);
    if (ownFilename) {
      suggest({ filename: ownFilename, conflictAction: 'uniquify' });
      return;
    }
  }
  const lookup = findPaperLookup(item);
  if (!lookup) {
    suggest();
    return;
  }
  const { id } = lookup;
  lookup.buildFilename().then(filename => {
    if (!filename) {
      suggest();
      return;
    }
    console.log(LOG_PREFIX, `Renaming downloaded ${basename(item.filename)} to: ${filename}`);
    suggest({ filename, conflictAction: 'uniquify' });
  }).catch(error => {
    console.error(LOG_PREFIX, `Could not rename download of ${id}, keeping original name.`, error);
    suggest();
  });
  // Tell Chrome we will call suggest asynchronously.
  return true;
}
