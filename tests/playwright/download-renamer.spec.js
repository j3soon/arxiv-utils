const { expect } = require('@playwright/test');
const path = require('path');
const { pathToFileURL } = require('url');
const { test, paperId, abstractUrl, abstractHtml, abstractHtmlWithCitationMeta, pageFilename } = require('./fixtures');
const { lastDownload, basename, saveFromViewer, newPageWithChromeDownloads, useDownloadTestHooks } = require('./download-helpers');

// Tests that launch Chromium with the extension; only these need the download hooks,
// which use the extension fixture.
test.describe('in Chromium', () => {
  useDownloadTestHooks(test);

  test('renames arXiv PDFs saved from a blob: URL by another viewer', async ({ extension }) => {
    const { context, worker } = extension;
    const page = await newPageWithChromeDownloads(context);
    await page.goto(`https://viewer.test/?name=${paperId}v2.pdf`);
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker);
    expect(item.url).toMatch(/^blob:/);
    expect(basename(item.filename)).toBe('Sample Paper, A Test, Jane Doe et al., 2025, v2.pdf');
  });

  test('uses the configured filename format', async ({ extension }) => {
    const { context, worker } = extension;
    await worker.evaluate(() => chrome.storage.sync.set({ filename_format: '${title}.pdf' }));
    const page = await newPageWithChromeDownloads(context);
    await page.goto(`https://viewer.test/?name=${paperId}.pdf`);
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker);
    expect(basename(item.filename)).toBe('Sample Paper, A Test.pdf');
  });

  // The listener answers asynchronously, so it must still release the download when the
  // arXiv lookup fails; otherwise the download would wait forever.
  for (const [failure, respond] of [
    ['an HTTP error', route => route.fulfill({ status: 503, body: 'Service Unavailable' })],
    ['an invalid response', route => route.fulfill({ status: 200, contentType: 'application/xml', body: '<feed></feed>' })],
    ['an aborted request', route => route.abort('failed')],
  ]) {
    test(`keeps the original name when the arXiv lookup gets ${failure}`, async ({ extension }) => {
      const { context, worker } = extension;
      let lookups = 0;
      // Registered after the fixture's route, so it takes precedence.
      await context.route('https://export.arxiv.org/api/query**', route => { lookups++; return respond(route); });
      const page = await newPageWithChromeDownloads(context);
      await page.goto(`https://viewer.test/?name=${paperId}v2.pdf`);
      await saveFromViewer(page, worker);
      // Chrome releases a download whose listener never answers after about 15 seconds,
      // so require the fallback to finish sooner; the mocked failures resolve immediately.
      const item = await lastDownload(worker, 10000);
      expect(lookups).toBe(1);
      expect(item.state).toBe('complete');
      expect(basename(item.filename)).toBe(`${paperId}v2.pdf`);
    });
  }

  test('leaves non-arXiv blob downloads alone', async ({ extension }) => {
    const { context, worker } = extension;
    const page = await newPageWithChromeDownloads(context);
    await page.goto('https://viewer.test/?name=document.pdf');
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker);
    expect(basename(item.filename)).toBe('document.pdf');
  });

  test('real Direct Download still uses its own filename', async ({ extension }) => {
    const { context, worker } = extension;
    const page = await newPageWithChromeDownloads(context);
    await page.goto(abstractUrl);
    await expect(page.locator('#arxiv-utils-direct-download-a')).toHaveAttribute('href', '#');
    await page.locator('#arxiv-utils-direct-download-a').click();
    await lastDownload(worker);
    // The content script runs once even if it is also injected by the background script,
    // so one click starts one download.
    const items = await worker.evaluate(() => chrome.downloads.search({}));
    expect(items).toHaveLength(1);
    expect(basename(items[0].filename)).toBe('Sample Paper, A Test, Jane Doe et al., 2025, v2.pdf');
  });

  test('names a Direct Download itself when the page had no article info', async ({ extension }) => {
    const { context, worker } = extension;
    // The abstract page has no metadata and the API fails, so the content script has no
    // filename. Later requests for the abstract page (by the renamer) get the metadata.
    let abstractRequests = 0;
    await context.route('https://arxiv.org/abs/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: abstractRequests++ ? abstractHtmlWithCitationMeta : abstractHtml,
    }));
    await context.route('https://export.arxiv.org/api/query**', route => route.fulfill({ status: 503, body: 'Service Unavailable' }));
    const page = await newPageWithChromeDownloads(context);
    await page.goto(abstractUrl);
    await page.locator('#arxiv-utils-direct-download-a').click();
    const item = await lastDownload(worker);
    expect(basename(item.filename)).toBe(pageFilename);
  });

  test('reads arXiv papers from their abstract page without the API', async ({ extension }) => {
    const { context, worker } = extension;
    const apiRequests = [];
    await context.route('https://arxiv.org/abs/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: abstractHtmlWithCitationMeta }));
    await context.route('https://export.arxiv.org/api/query**', route => { apiRequests.push(route.request().url()); });
    const page = await newPageWithChromeDownloads(context);
    await page.goto(`https://viewer.test/?name=${paperId}v3.pdf`);
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker, 10000);
    expect(basename(item.filename)).toBe(pageFilename);
    expect(apiRequests).toEqual([]);
  });
});

// The lookup rules, checked directly in Node without a browser.
test.describe('arXiv rules', () => {
  let renamer;
  test.beforeAll(async () => {
    globalThis.chrome = { runtime: { id: 'test' } };
    renamer = await import(pathToFileURL(path.resolve(__dirname, '../../chrome/download_renamer.js')).href);
  });
  const defaultStorage = { get: async defaults => defaults };

  test('reads the abstract page like the API', () => {
    expect(renamer.parseArxivAbsPage(abstractHtmlWithCitationMeta)).toEqual({
      escapedTitle: 'Paper From The Page',
      firstAuthor: 'Ada Lovelace',
      firstAuthorFamilyName: 'Lovelace',
      firstAuthorFamilyNameLowerCase: 'lovelace',
      authors: 'Ada Lovelace, Alan Turing',
      publishedYear: '2024',
      updatedYear: '2024',
      publishedYear2Digits: '24',
      updatedYear2Digits: '24',
      publishedMonth: '03',
      updatedMonth: '06',
      publishedDay: '05',
      updatedDay: '07',
      version: '3',
    });
    expect(renamer.parseArxivAbsPage(abstractHtml)).toBeNull();
  });

  test('falls back to the API when the abstract page fails', async () => {
    const { articleXml } = require('./fixtures');
    const urls = [];
    const fetchImpl = async url => {
      urls.push(url);
      return url.includes('/abs/') ? new Response('busy', { status: 503 }) : new Response(articleXml);
    };
    expect(await renamer.buildFilenameAsync(`${paperId}v2`, fetchImpl, defaultStorage))
      .toBe('Sample Paper, A Test, Jane Doe et al., 2025, v2.pdf');
    expect(urls).toEqual([`https://arxiv.org/abs/${paperId}v2`, `https://export.arxiv.org/api/query?id_list=${paperId}v2`]);
  });

  test('finds old-style arXiv ids in arxiv.org URLs', () => {
    const idOf = (url, filename) => renamer.getArxivIdFromDownload({ url, finalUrl: url, filename: `/downloads/${filename}` });
    expect(idOf('https://arxiv.org/pdf/hep-th/9901001v1', '9901001v1.pdf')).toBe('hep-th/9901001v1');
    expect(idOf('https://arxiv.org/pdf/hep-th/9901001', '9901001v2.pdf')).toBe('hep-th/9901001v2');
    expect(idOf('https://arxiv.org/pdf/math.GT/0309136v1.pdf', '0309136v1.pdf')).toBe('math.GT/0309136v1');
    expect(idOf('https://arxiv.org/pdf/hep-th/9901001v1', '9901002v1.pdf')).toBeNull();
    expect(idOf('blob:https://viewer.test/abc', '9901001v1.pdf')).toBeNull();
  });
});
