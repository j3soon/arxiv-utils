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
// The filename helpers below mirror the ones in content.js (which is a classic
// content script and cannot be imported from this module).

const LOG_PREFIX = "[arXiv-utils]";
const DEFAULT_FILENAME_FORMAT = '${title}, ${firstAuthor} et al., ${publishedYear}, v${version}.pdf';
const DEFAULT_FILENAME_REPLACEMENT_RULES = '[]';
const API_TIMEOUT_MS = 8000;

// New-style arXiv ids (0704.0001 onwards), optionally with a version and .pdf suffix.
const ARXIV_FILENAME_REGEXP = /^(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/i;
const ARXIV_URL_REGEXP = /^https?:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/pdf\//i;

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
];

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
  return match ? match[1] : null;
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
      return doi;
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

function decodeXmlEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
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
  const firstAuthor = names[0] || '';
  const firstAuthorFamilyName = cleanCrossrefText(work.author?.[0]?.family) || firstAuthor.split(' ').pop();
  const [year, month, day] = ((work.published || work.issued)?.['date-parts']?.[0] || [])
    .map(part => String(part));
  const pad = part => part ? part.padStart(2, '0') : '';
  return {
    escapedTitle: subtitle ? `${title}: ${subtitle}` : title,
    firstAuthor,
    firstAuthorFamilyName,
    firstAuthorFamilyNameLowerCase: firstAuthorFamilyName.toLowerCase(),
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

async function fetchTextWithTimeout(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok)
      throw new Error(`HTTP ${response.status}`);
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

export async function buildFilenameAsync(id, fetchImpl = fetch, storage = chrome.storage.sync) {
  const xml = await fetchTextWithTimeout(`https://export.arxiv.org/api/query?id_list=${id}`, fetchImpl);
  const articleInfo = parseArticleInfo(xml);
  if (!articleInfo)
    throw new Error('No article found in arXiv API response');
  return formatWithUserOptions(id, articleInfo, storage);
}

export async function buildDoiFilenameAsync(doi, fetchImpl = fetch, storage = chrome.storage.sync) {
  const text = await fetchTextWithTimeout(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, fetchImpl);
  const articleInfo = parseCrossrefWork(JSON.parse(text));
  if (!articleInfo)
    throw new Error('No work found in Crossref API response');
  return formatWithUserOptions(doi, articleInfo, storage);
}

// Return how to look up this download's paper, or null to leave it alone.
function findPaperLookup(item) {
  const arxivId = getArxivIdFromDownload(item);
  if (arxivId)
    return { id: arxivId, buildFilename: () => buildFilenameAsync(arxivId) };
  const doi = getDoiFromDownload(item);
  if (doi)
    return { id: doi, buildFilename: () => buildDoiFilenameAsync(doi) };
  return null;
}

// Listener for chrome.downloads.onDeterminingFilename.
export function onDeterminingFilename(item, suggest) {
  // Keep the name this extension chose for its own "Direct Download" link.
  if (item.byExtensionId === chrome.runtime.id) {
    const ownFilename = takeOwnDownloadFilename(item.url);
    if (ownFilename) {
      suggest({ filename: ownFilename, conflictAction: 'uniquify' });
      return;
    }
    suggest();
    return;
  }
  const lookup = findPaperLookup(item);
  if (!lookup) {
    suggest();
    return;
  }
  const { id } = lookup;
  lookup.buildFilename().then(filename => {
    console.log(LOG_PREFIX, `Renaming downloaded ${basename(item.filename)} to: ${filename}`);
    suggest({ filename, conflictAction: 'uniquify' });
  }).catch(error => {
    console.error(LOG_PREFIX, `Could not rename download of ${id}, keeping original name.`, error);
    suggest();
  });
  // Tell Chrome we will call suggest asynchronously.
  return true;
}
