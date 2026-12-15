// This content script modifies the title of the abstract page once it has finished loading.
// The PDF page title is not modified here due to the limitations of Firefox.
// Ref: https://bugzilla.mozilla.org/show_bug.cgi?id=1457500

// Regular expressions for parsing arXiv IDs from URLs.
// Ref: https://info.arxiv.org/help/arxiv_identifier_for_services.html#urls-for-standard-arxiv-functions
const ID_REGEXP_REPLACE = [
  [/^.*:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/abs\/(\S*?)\/*(\?.*?)?(\#.*?)?$/, "$1", "Abstract"],
  [/^.*:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/pdf\/(\S*?)(?:\.pdf)?\/*(\?.*?)?(\#.*?)?$/, "$1", "PDF"],
  [/^.*:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/ftp\/(?:arxiv\/|([^\/]*\/))papers\/.*?([^\/]*?)\.pdf(\?.*?)?(\#.*?)?$/, "$1$2", "PDF"],
  [/^.*:\/\/ar5iv\.labs\.arxiv\.org\/html\/(\S*?)\/*(\?.*?)?(\#.*?)?$/, "$1", "HTML5"],
  // For external PDF viewer
  [/^.*:\/\/mozilla\.github\.io\/pdf\.js\/web\/viewer\.html\?file=https:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/pdf\/(\S*?)(?:\.pdf)?\/*(?:#zoom=.*)?$/, "$1"],
];
// All console logs should start with this prefix.
const LOG_PREFIX = "[arXiv-utils]";
// Element IDs for injected links
const DIRECT_DOWNLOAD_LI_ID = "arxiv-utils-direct-download-li";
const DIRECT_DOWNLOAD_A_ID = "arxiv-utils-direct-download-a";
const MOBILE_DIRECT_DOWNLOAD_A_ID = "arxiv-utils-mobile-direct-download-a";
const EXTRA_SERVICES_DIV_ID = "arxiv-utils-extra-services-div";
const DEFAULT_FILENAME_FORMAT = '${title}, ${firstAuthor} et al., ${publishedYear}, v${version}.pdf';
const DEFAULT_FILENAME_REPLACEMENT_RULES = '[]';

// Return the id parsed from the url.
function getId(url) {
  for (const [regexp, replacement, pageType] of ID_REGEXP_REPLACE) {
    if (regexp.test(url))
      return url.replace(regexp, replacement);
  }
  return null;
}
// Return the page type according to the URL.
function getPageType(url) {
  for (const [regexp, replacement, pageType] of ID_REGEXP_REPLACE) {
    if (regexp.test(url))
      return pageType;
  }
  return null;
}
// On abstract pages, read the article info from the page's own citation meta tags, which
// needs no request, instead of waiting for the arXiv API (which often takes 5-10 seconds
// or fails). The fields match the API's: `citation_date` is the first version's date,
// `citation_online_date` the shown version's, and the shown version is the one in the
// submission history that is not a link. Returns undefined if the page lacks any of them.
function getArticleInfoFromPage(pageType) {
  const metaContents = (name) => [...document.querySelectorAll(`meta[name="${name}"]`)]
    .map((el) => el.content.replace(/\s+/g, " ").trim()).filter(Boolean);
  const title = metaContents("citation_title")[0];
  const dateRegexp = /^(\d{4})\/(\d{2})\/(\d{2})$/;
  const publishedMatch = (metaContents("citation_date")[0] || "").match(dateRegexp);
  const updatedMatch = (metaContents("citation_online_date")[0] || "").match(dateRegexp) || publishedMatch;
  const versionEl = [...document.querySelectorAll(".submission-history strong")]
    .find((el) => !el.querySelector("a") && /^\[v\d+\]$/.test(el.textContent.trim()));
  if (!title || !publishedMatch || !versionEl)
    return;
  // Authors are given as "Last, First".
  const names = metaContents("citation_author").map((author) => {
    const commaIndex = author.indexOf(",");
    return commaIndex === -1 ? author : `${author.slice(commaIndex + 1).trim()} ${author.slice(0, commaIndex).trim()}`;
  });
  const firstAuthor = names[0] || "";
  const firstAuthorFamilyName = firstAuthor.split(" ").pop();
  const [, publishedYear, publishedMonth, publishedDay] = publishedMatch;
  const [, updatedYear, updatedMonth, updatedDay] = updatedMatch;
  console.log(LOG_PREFIX, "Read article info from the abstract page.");
  return {
    escapedTitle: title,
    newTitle: `${title} | ${pageType}`,
    firstAuthor,
    firstAuthorFamilyName,
    firstAuthorFamilyNameLowerCase: firstAuthorFamilyName.toLowerCase(),
    authors: names.join(", "),
    publishedYear,
    updatedYear,
    publishedYear2Digits: publishedYear.slice(-2),
    updatedYear2Digits: updatedYear.slice(-2),
    publishedMonth,
    updatedMonth,
    publishedDay,
    updatedDay,
    version: versionEl.textContent.trim().slice(2, -1),
  };
}
// Get article information through arXiv API asynchronously.
// Ref: https://info.arxiv.org/help/api/user-manual.html#31-calling-the-api
async function getArticleInfoAsync(id, pageType) {
  console.log(LOG_PREFIX, "Retrieving title through ArXiv API request...");
  const response = await fetch(`https://export.arxiv.org/api/query?id_list=${id}`);
  if (!response.ok) {
    console.error(LOG_PREFIX, "Error: ArXiv API request failed.");
    return;
  }
  const xmlDoc = await response.text();
  const parsedXML = new DOMParser().parseFromString(xmlDoc, 'text/xml');
  const entry = parsedXML.getElementsByTagName("entry")[0];
  if (!entry) {
    console.error(LOG_PREFIX, "Error: ArXiv API response has no entry.");
    return;
  }
  // title[0] is query string, title[1] is paper name.
  const title = entry.getElementsByTagName("title")[0].textContent;
  // Long titles will be split into multiple lines, with all lines except the first one starting with two spaces.
  const escapedTitle = title.replace("\n", "").replace("  ", " ");
  // TODO: May need to escape special characters in title?
  const newTitle = `${escapedTitle} | ${pageType}`;
  const firstAuthor = entry.getElementsByTagName("name")[0].textContent;
  const firstAuthorFamilyName = firstAuthor.split(' ').pop();
  const firstAuthorFamilyNameLowerCase = firstAuthorFamilyName.toLowerCase();
  const authors = [...entry.getElementsByTagName("name")].map((el) => el.textContent).join(", ");
  const publishedDateSplit = entry.getElementsByTagName("published")[0].textContent.split('-');
  const updatedDateSplit = entry.getElementsByTagName("updated")[0].textContent.split('-');
  const publishedYear = publishedDateSplit[0];
  const updatedYear = updatedDateSplit[0];
  const publishedYear2Digits = publishedYear.slice(-2);
  const updatedYear2Digits = updatedYear.slice(-2);
  const publishedMonth = publishedDateSplit[1];
  const updatedMonth = updatedDateSplit[1];
  const publishedDay = publishedDateSplit[2].split('T')[0];
  const updatedDay = updatedDateSplit[2].split('T')[0];
  const versionRegexp = /^.*:\/\/(?:export\.|browse\.|www\.)?arxiv\.org\/abs\/.*v([0-9]*)$/;
  var version = '';
  for (const el of entry.getElementsByTagName("link")) {
    const match = el.getAttribute("href").match(versionRegexp);
    if (match && match[1])
      version = match[1];
  }
  return {
    escapedTitle,
    newTitle,
    firstAuthor,
    firstAuthorFamilyName,
    firstAuthorFamilyNameLowerCase,
    authors,
    publishedYear,
    updatedYear,
    publishedYear2Digits,
    updatedYear2Digits,
    publishedMonth,
    updatedMonth,
    publishedDay,
    updatedDay,
    version,
  }
}

function getFilenameReplacementRules(rulesText) {
  const rules = JSON.parse(rulesText);
  if (!Array.isArray(rules))
    throw new Error("Filename replacement rules must be an array.");
  for (const [index, rule] of rules.entries()) {
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule))
      throw new Error(`Filename replacement rule ${index + 1} must be an object.`);
    if (typeof rule.from !== 'string' || typeof rule.to !== 'string')
      throw new Error(`Filename replacement rule ${index + 1} must have string \`from\` and \`to\` fields.`);
    if (rule.from === '')
      throw new Error(`Filename replacement rule ${index + 1} \`from\` cannot be empty.`);
  }
  return rules;
}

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
  // Substitute in one pass so values are literal and cannot expand later placeholders.
  // Only the first occurrence of each placeholder is replaced.
  const replaced = new Set();
  return filenameFormat.replace(/\$\{(\w+)\}/g, (placeholder, name) => {
    if (!values.has(name) || replaced.has(name))
      return placeholder;
    replaced.add(name);
    return values.get(name);
  });
}

function applyFilenameReplacementRules(fileName, rules) {
  const MAX_FILENAME_BYTES = 255;
  // Keep the PDF extension even when the format has trailing whitespace.
  const pdfSuffix = fileName.match(/(\.pdf)\s*$/i);
  if (pdfSuffix)
    fileName = fileName.slice(0, -pdfSuffix[0].length);
  const suffix = pdfSuffix?.[1] || '';
  // Match the original text once, so one rule's output cannot trigger another rule.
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
  // Firefox rejects filename components beginning or ending with a dot.
  base = base.replace(/^\.+|\.+$/g, '_');
  return (base || 'download') + suffix;
}

function parseFilenameReplacementRules(rulesText) {
  try {
    return getFilenameReplacementRules(rulesText);
  } catch (error) {
    console.error(LOG_PREFIX, "Error: Invalid filename replacement rules. Falling back to default rules.", error);
    return getFilenameReplacementRules(DEFAULT_FILENAME_REPLACEMENT_RULES);
  }
}
// Add custom links in abstract page.
function addCustomLinksAsync(id) {
  document.getElementById(DIRECT_DOWNLOAD_LI_ID)?.remove();
  const directDownloadHTML = ` \
    <li id="${DIRECT_DOWNLOAD_LI_ID}"> \
      <a id="${DIRECT_DOWNLOAD_A_ID}" class="abs-button">Direct Download</a> \
    </li>`;
  const downloadUL = document.querySelector(".full-text > ul");
  if (!downloadUL) {
    console.error(LOG_PREFIX, "Error: Cannot find the unordered list inside the Download section at the right side of the abstract page.");
    return;
  }
  downloadUL.innerHTML += directDownloadHTML;
  console.log(LOG_PREFIX, "Added direct download link.")
  document.getElementById(MOBILE_DIRECT_DOWNLOAD_A_ID)?.remove();
  const mobileDownloadLinks = document.querySelectorAll("#abs > a.mobile-submission-download");
  if (mobileDownloadLinks.length) {
    const mobileDownloadA = document.createElement("a");
    mobileDownloadA.id = MOBILE_DIRECT_DOWNLOAD_A_ID;
    mobileDownloadA.className = "mobile-submission-download";
    mobileDownloadA.textContent = "Direct Download";
    mobileDownloadLinks[mobileDownloadLinks.length - 1].after(mobileDownloadA);
  }
  // Add extra services links.
  const elExtraRefCite = document.querySelector(".extra-ref-cite");
  if (!elExtraRefCite) {
    console.error(LOG_PREFIX, "Error: Cannot find the References & Citations section at the right side of the abstract page.");
    return;
  }
  document.getElementById(EXTRA_SERVICES_DIV_ID)?.remove();
  const extraServicesDiv = document.createElement("div");
  extraServicesDiv.classList.add('extra-ref-cite');
  extraServicesDiv.id = EXTRA_SERVICES_DIV_ID;
  extraServicesDiv.innerHTML = ` \
    <h3>Extra Services</h3> \
    <ul> \
      <li><a class="abs-button abs-button-small" href="https://ar5iv.labs.arxiv.org/html/${id}">ar5iv (HTML 5)</a></li> \
      <li><a class="abs-button abs-button-small" href="https://alphaxiv.org/abs/${id}">alphaXiv</a></li> \
      <li><a class="abs-button abs-button-small" href="https://huggingface.co/papers/${id.replace(/v\d+$/, '')}">Hugging Face Papers</a></li> \
      <li><a class="abs-button abs-button-small" href="https://export.arxiv.org/api/query/id_list/${id}">RSS feed</a></li> \
    </ul>`;
  elExtraRefCite.after(extraServicesDiv);
  console.log(LOG_PREFIX, "Added extra services links.")
}

// Return the Direct Download filename and save-as option for the article.
async function getDirectDownloadOptionsAsync(id, articleInfo) {
  const result = await browser.storage.sync.get({
    'filename_format': DEFAULT_FILENAME_FORMAT,
    'filename_replacement_rules': DEFAULT_FILENAME_REPLACEMENT_RULES,
    'download_save_as': false,
  });
  const filenameReplacementRules = parseFilenameReplacementRules(result.filename_replacement_rules);
  const fileName = applyFilenameReplacementRules(
    formatFileName(result.filename_format, id, articleInfo),
    filenameReplacementRules
  );
  return { fileName, saveAs: result.download_save_as };
}

// Make the Direct Download links work right away. `optionsPromise` resolves to the
// result of getDirectDownloadOptionsAsync once the article info is known, or to
// undefined if it could not be found.
function enableDirectDownload(id, optionsPromise) {
  const directURL = `https://arxiv.org/pdf/${id}.pdf`;
  for (const downloadA of [DIRECT_DOWNLOAD_A_ID, MOBILE_DIRECT_DOWNLOAD_A_ID].map(id => document.getElementById(id)).filter(Boolean)) {
    downloadA.addEventListener('click', async function (e) {
      e.preventDefault();
      // The link works before the article info arrives: wait for the filename, or fall
      // back to the paper ID if there is none.
      const options = await optionsPromise;
      const fileName = options?.fileName ?? applyFilenameReplacementRules(`${id}.pdf`, []);
      try {
        const response = await browser.runtime.sendMessage({
          url: directURL,
          filename: fileName,
          saveAs: options?.saveAs ?? false,
        });
        if (response?.downloadSupported !== false) {
          console.log(LOG_PREFIX, `Sending download message to download: ${fileName} from ${directURL}.`);
          return;
        }
      } catch (error) {
        console.warn(LOG_PREFIX, "Native download failed, trying a browser download.", error);
      }
      // Firefox for Android may expose downloads.download without a working
      // download delegate. A blob link also avoids the extension's PDF redirect.
      try {
        const response = await fetch(directURL);
        if (!response.ok) {
          throw new Error(`PDF request failed: ${response.status}`);
        }
        const blobURL = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = blobURL;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        // Give the browser time to consume the blob before releasing it.
        setTimeout(() => URL.revokeObjectURL(blobURL), 60000);
      } catch (error) {
        console.error(LOG_PREFIX, "PDF download failed.", error);
      }
    });
    downloadA.href = "#";
  }
  console.log(LOG_PREFIX, "Enabled direct download.")
}

async function mainAsync() {
  console.log(LOG_PREFIX, "Extension initialized.");
  const url = location.href;
  const pageType = getPageType(url);
  const id = getId(url);
  if (!id) {
    console.error(LOG_PREFIX, "Error: Failed to get paper ID, aborted.");
    return;
  }
  let resolveDownloadOptions = () => {};
  if (pageType === "Abstract") {
    addCustomLinksAsync(id);
    enableDirectDownload(id, new Promise(resolve => { resolveDownloadOptions = resolve; }));
  }
  const articleInfo = (pageType === "Abstract" && getArticleInfoFromPage(pageType))
    || await getArticleInfoAsync(id, pageType).catch(error => {
      console.error(LOG_PREFIX, "Error: Failed to read the arXiv API response.", error);
    });
  if (!articleInfo) {
    console.error(LOG_PREFIX, "Error: Failed to get article info, aborted.");
    resolveDownloadOptions(undefined);
    return;
  }
  document.title = articleInfo.newTitle;
  console.log(LOG_PREFIX, `Set document title to: ${articleInfo.newTitle}.`);
  if (pageType === "Abstract")
    resolveDownloadOptions(await getDirectDownloadOptionsAsync(id, articleInfo).catch(error => {
      console.error(LOG_PREFIX, "Error: Failed to build the download filename.", error);
    }));
}

// Execute main logic.
mainAsync();
