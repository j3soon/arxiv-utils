const fs = require('fs');
const path = require('path');
const { test: base, chromium } = require('@playwright/test');

const extensionPath = path.resolve(__dirname, '../../chrome');
const paperId = '2501.00001';
const abstractUrl = `https://arxiv.org/abs/${paperId}`;
const pdfUrl = `https://arxiv.org/pdf/${paperId}`;
const ar5ivUrl = `https://ar5iv.labs.arxiv.org/html/${paperId}`;

// Preserve arXiv's layout ancestors so its responsive selectors apply.
const arxivStyles = ['arxiv.css', 'abs.css'].map(filename =>
  fs.readFileSync(path.join(__dirname, 'fixtures', filename), 'utf8')).join('\n');
const desktopLinksHtml = `
  <div class="extra-services">
    <div class="full-text"><h2>Access Paper:</h2><ul>
      <li><a class="abs-button download-pdf" href="/pdf/${paperId}">View PDF</a></li>
    </ul></div>
    <div class="extra-ref-cite"><h3>References &amp; Citations</h3><ul>
      <li><a class="abs-button abs-button-small" href="#">NASA ADS</a></li>
    </ul></div>
  </div>`;
const abstractHtml = `<!doctype html>
<html>
<head>
  <title>[${paperId}] Sample Paper</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>${arxivStyles}</style>
</head>
<body>
  <main><div id="content"><div id="abs-outer">
    <div class="leftcolumn"><div id="content-inner"><div id="abs">
      <h1 class="title">Sample Paper</h1>
      <a class="mobile-submission-download" href="/pdf/${paperId}">View PDF</a>
      <a class="mobile-submission-download" href="/html/${paperId}">HTML (experimental)</a>
      <blockquote class="abstract">Abstract text</blockquote>
    </div></div></div>
    ${desktopLinksHtml}
  </div></div></main>
</body>
</html>`;

// The abstract page as arXiv serves it, with citation meta tags and a submission history
// (the shown version is the one that is not a link). Its metadata differs from
// articleXml, so tests can tell which source the extension used.
const pageFilename = 'Paper From The Page, Ada Lovelace et al., 2024, v3.pdf';
const abstractHtmlWithCitationMeta = abstractHtml
  .replace('</head>', `
  <meta name="citation_title" content="Paper From The Page" />
  <meta name="citation_author" content="Lovelace, Ada" />
  <meta name="citation_author" content="Turing, Alan" />
  <meta name="citation_date" content="2024/03/05" />
  <meta name="citation_online_date" content="2024/06/07" />
</head>`)
  .replace('<blockquote class="abstract">', `<div class="submission-history"><h2>Submission history</h2>
      <strong><a href="/abs/${paperId}v1">[v1]</a></strong> Tue, 5 Mar 2024 10:00:00 UTC<br/>
      <strong><a href="/abs/${paperId}v2">[v2]</a></strong> Wed, 6 Mar 2024 10:00:00 UTC<br/>
      <strong>[v3]</strong> Fri, 7 Jun 2024 10:00:00 UTC<br/>
    </div>
      <blockquote class="abstract">`);

const articleXml = `<feed><entry>
  <title>Sample Paper: A Test</title>
  <author><name>Jane Doe</name></author>
  <published>2025-01-01T00:00:00Z</published>
  <updated>2025-01-02T00:00:00Z</updated>
  <link href="${abstractUrl}v2" />
</entry></feed>`;

// Loads the extension from `dir`. With `allSitesAccess`, a copy is loaded whose
// manifest asks for the optional all-sites permission up front, because tests cannot
// accept the browser's permission prompt.
function prepareExtension(allSitesAccess, testInfo) {
  if (!allSitesAccess)
    return extensionPath;
  const dir = testInfo.outputPath('extension');
  fs.cpSync(extensionPath, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = [...manifest.host_permissions, ...manifest.optional_host_permissions];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

const test = base.extend({
  allSitesAccess: [false, { option: true }],
  extension: async ({ allSitesAccess }, use, testInfo) => {
    const extensionDir = prepareExtension(allSitesAccess, testInfo);
    // Give each test its own profile and download folder, so downloads that Chrome
    // handles itself never land in ~/Downloads or collide between parallel workers.
    const userDataDir = testInfo.outputPath('user-data');
    fs.mkdirSync(path.join(userDataDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'Default', 'Preferences'), JSON.stringify({
      download: { default_directory: testInfo.outputPath('downloads'), prompt_for_download: false },
    }));
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
      ],
    });
    try {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      const id = worker.url().split('/')[2];
      await context.route('https://arxiv.org/abs/**', route =>
        route.fulfill({ status: 200, contentType: 'text/html', body: abstractHtml }));
      await context.route('https://arxiv.org/pdf/**', route =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<title>PDF fixture</title>' }));
      await context.route('https://ar5iv.labs.arxiv.org/html/**', route =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<title>HTML fixture</title>' }));
      await context.route('https://export.arxiv.org/api/query**', route =>
        route.fulfill({ status: 200, contentType: 'application/xml', body: articleXml }));
      await use({ context, worker, id });
    } finally {
      await context.close();
    }
  },
});

module.exports = { test, paperId, abstractUrl, pdfUrl, ar5ivUrl, abstractHtml, abstractHtmlWithCitationMeta, pageFilename, articleXml };
