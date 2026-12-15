const path = require('path');
const { pathToFileURL } = require('url');
const { expect } = require('@playwright/test');
const { test } = require('./fixtures');
const { lastDownload, basename, saveFromViewer, newPageWithChromeDownloads, useDownloadTestHooks } = require('./download-helpers');

// A paper page with the citation meta tags most venues use.
function paperPageHtml({ title = 'Sample Venue Paper', pdfUrl, date = '2023-12-15', doi } = {}) {
  return `<!doctype html><html><head><title>${title}</title>
    <meta name="citation_title" content="${title}">
    <meta name="citation_author" content="Hopper, Grace">
    <meta name="citation_author" content="Turing, Alan">
    <meta name="citation_publication_date" content="${date}">
    ${pdfUrl ? `<meta name="citation_pdf_url" content="${pdfUrl}">` : ''}
    ${doi ? `<meta name="citation_doi" content="${doi}">` : ''}
  </head><body>${title}</body></html>`;
}

const neuripsHash = '0123456789abcdef0123456789abcdef';
const neuripsPdfUrl = `https://proceedings.neurips.cc/paper_files/paper/2023/file/${neuripsHash}-Paper-Conference.pdf`;
const neuripsPageUrl = `https://proceedings.neurips.cc/paper_files/paper/2023/hash/${neuripsHash}-Abstract-Conference.html`;
const venueFilename = 'Sample Venue Paper, Grace Hopper et al., 2023.pdf';

// Serves `pages` (URL -> HTML) and counts how often each was requested, including by
// the extension's service worker.
async function routePages(context, pages) {
  const requests = new Map();
  for (const [url, html] of Object.entries(pages)) {
    await context.route(url, route => {
      requests.set(url, (requests.get(url) || 0) + 1);
      return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    });
  }
  return requests;
}

// Opens the PDF's URL in a tab (served as a page, like Chrome's viewer showing it), then
// saves it from a blob: URL, as the Google Scholar PDF Reader does.
async function saveBlobOfOpenPdf(context, worker, pdfUrl) {
  const pdfTab = await context.newPage();
  await pdfTab.goto(pdfUrl);
  const page = await newPageWithChromeDownloads(context);
  await page.goto(`https://viewer.test/?name=${basename(new URL(pdfUrl).pathname)}`);
  await saveFromViewer(page, worker);
  return lastDownload(worker, 15000);
}

// Tests that launch Chromium with the extension; only these need the download hooks,
// which use the extension fixture.
test.describe('in Chromium', () => {
  useDownloadTestHooks(test);

  test.describe('with access to all sites', () => {
    test.use({ allSitesAccess: true });

    test('renames NeurIPS PDFs from their abstract page', async ({ extension }) => {
      const { context, worker } = extension;
      const requests = await routePages(context, {
        [neuripsPdfUrl]: '<title>PDF</title>',
        [neuripsPageUrl]: paperPageHtml({ pdfUrl: neuripsPdfUrl }),
      });
      const item = await saveBlobOfOpenPdf(context, worker, neuripsPdfUrl);
      expect(requests.get(neuripsPageUrl)).toBe(1);
      expect(basename(item.filename)).toBe(venueFilename);
    });

    test('reads an open paper page of the same site when the PDF URL has no known pattern', async ({ extension }) => {
      const { context, worker } = extension;
      const pdfUrl = 'https://www.usenix.org/system/files/osdi22-hopper.pdf';
      const paperUrl = 'https://www.usenix.org/conference/osdi22/presentation/hopper';
      const otherUrl = 'https://www.usenix.org/conference/osdi22/presentation/turing';
      const requests = await routePages(context, {
        [pdfUrl]: '<title>PDF</title>',
        [paperUrl]: paperPageHtml({ pdfUrl, date: '2022' }),
        [otherUrl]: paperPageHtml({ title: 'Another Paper', pdfUrl: 'https://www.usenix.org/system/files/osdi22-turing.pdf' }),
      });
      for (const url of [paperUrl, otherUrl])
        await (await context.newPage()).goto(url);
      const item = await saveBlobOfOpenPdf(context, worker, pdfUrl);
      // Read from the open tabs, not fetched again.
      expect(requests.get(paperUrl)).toBe(1);
      expect(requests.get(otherUrl)).toBe(1);
      expect(basename(item.filename)).toBe('Sample Venue Paper, Grace Hopper et al., 2022.pdf');
    });

    test('keeps the name of PDFs whose page cannot be found', async ({ extension }) => {
      const { context, worker } = extension;
      const pdfUrl = 'https://example.test/files/notes.pdf';
      await routePages(context, {
        [pdfUrl]: '<title>PDF</title>',
        'https://example.test/': '<title>No citation tags</title>',
      });
      await (await context.newPage()).goto('https://example.test/');
      const item = await saveBlobOfOpenPdf(context, worker, pdfUrl);
      expect(item.state).toBe('complete');
      expect(basename(item.filename)).toBe('notes.pdf');
    });

    test('shows the permission as granted on the options page', async ({ extension }) => {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.id}/options.html`);
      await expect(page.locator('#new-rename-other-sites')).toBeChecked();
      await expect(page.locator('#rename-other-sites')).toHaveText('Yes');
    });
  });

  test('leaves PDFs from other sites alone without access to all sites', async ({ extension }) => {
    const { context, worker } = extension;
    const requests = await routePages(context, {
      [neuripsPdfUrl]: '<title>PDF</title>',
      [neuripsPageUrl]: paperPageHtml({ pdfUrl: neuripsPdfUrl }),
    });
    const item = await saveBlobOfOpenPdf(context, worker, neuripsPdfUrl);
    expect(requests.get(neuripsPageUrl)).toBeUndefined();
    expect(item.state).toBe('complete');
    expect(basename(item.filename)).toBe(`${neuripsHash}-Paper-Conference.pdf`);
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extension.id}/options.html`);
    await expect(options.locator('#new-rename-other-sites')).not.toBeChecked();
    await expect(options.locator('#rename-other-sites')).toHaveText('No');
  });
});

// The lookup, checked directly in Node with mocked browser APIs.
test.describe('venue rules', () => {
  let renamer;
  test.beforeAll(async () => {
    globalThis.chrome = { runtime: { id: 'test' } };
    renamer = await import(pathToFileURL(path.resolve(__dirname, '../../chrome/download_renamer.js')).href);
  });

  const storage = { get: async defaults => defaults };
  const download = (url, filename, extra = {}) => ({ url, finalUrl: url, filename: `/downloads/${filename}`, mime: 'application/pdf', ...extra });

  // Runs the lookup with the given pages (URL -> HTML) on the network and open tabs.
  async function lookUp(item, { pages = {}, tabs = [], granted = true, timeoutMs } = {}) {
    const fetched = [];
    const fetchImpl = async url => {
      fetched.push(url);
      return url in pages ? new Response(pages[url]) : new Response('Not found', { status: 404 });
    };
    const scripting = {
      executeScript: async ({ target }) => {
        const tab = tabs.find(tab => tab.id === target.tabId);
        const pairs = [...(tab.html || '').matchAll(/<meta name="([^"]+)" content="([^"]*)">/g)].map(m => [m[1], m[2]]);
        return [{ result: pairs }];
      },
    };
    const filename = await renamer.buildVenueFilenameAsync(item, {
      fetchImpl,
      storage,
      permissions: { contains: async () => granted },
      tabs: { query: async () => tabs },
      scripting,
      timeoutMs,
    });
    return { filename, fetched };
  }

  test('finds the paper pages of known venues', async () => {
    const cases = [
      [neuripsPdfUrl, neuripsPageUrl],
      [`https://papers.nips.cc/paper/2017/file/${neuripsHash}-Paper.pdf`, `https://papers.nips.cc/paper/2017/hash/${neuripsHash}-Abstract.html`],
      [`https://proceedings.neurips.cc/paper_files/paper/2023/file/${neuripsHash}-Paper-Datasets_and_Benchmarks.pdf`,
        `https://proceedings.neurips.cc/paper_files/paper/2023/hash/${neuripsHash}-Abstract-Datasets_and_Benchmarks.html`],
      ['https://openreview.net/pdf?id=YicbFdNTTy', 'https://openreview.net/forum?id=YicbFdNTTy'],
      ['https://openaccess.thecvf.com/content/ICCV2023/papers/Kirillov_Segment_Anything_ICCV_2023_paper.pdf',
        'https://openaccess.thecvf.com/content/ICCV2023/html/Kirillov_Segment_Anything_ICCV_2023_paper.html'],
      ['https://openaccess.thecvf.com/content_cvpr_2016/papers/He_Deep_Residual_Learning_CVPR_2016_paper.pdf',
        'https://openaccess.thecvf.com/content_cvpr_2016/html/He_Deep_Residual_Learning_CVPR_2016_paper.html'],
      ['https://openaccess.thecvf.com/content/CVPR2023W/ABAW/papers/Sample_Paper_CVPRW_2023_paper.pdf',
        'https://openaccess.thecvf.com/content/CVPR2023W/ABAW/html/Sample_Paper_CVPRW_2023_paper.html'],
      ['https://www.ijcai.org/proceedings/2023/0001.pdf', 'https://www.ijcai.org/proceedings/2023/1'],
      ['https://jmlr.org/papers/volume24/22-1144/22-1144.pdf', 'https://jmlr.org/papers/v24/22-1144.html'],
      ['https://ojs.aaai.org/index.php/AAAI/article/download/26000/25772', 'https://ojs.aaai.org/index.php/AAAI/article/view/26000'],
    ];
    for (const [pdfUrl, pageUrl] of cases) {
      const { filename, fetched } = await lookUp(download(pdfUrl, 'paper.pdf'), { pages: { [pageUrl]: paperPageHtml() } });
      expect(fetched, pdfUrl).toEqual([pageUrl]);
      expect(filename, pdfUrl).toBe(venueFilename);
    }
  });

  test('ignores supplements of known venues', async () => {
    for (const pdfUrl of [
      `https://proceedings.neurips.cc/paper_files/paper/2023/file/${neuripsHash}-Supplemental-Conference.pdf`,
      'https://openaccess.thecvf.com/content/ICCV2023/supplemental/Kirillov_Segment_Anything_ICCV_2023_supplemental.pdf',
    ]) {
      const { filename, fetched } = await lookUp(download(pdfUrl, 'supplement.pdf'));
      expect(fetched, pdfUrl).toEqual([]);
      expect(filename, pdfUrl).toBeNull();
    }
  });

  test('does nothing without the permission for the site', async () => {
    const { filename, fetched } = await lookUp(download(neuripsPdfUrl, 'paper.pdf'),
      { pages: { [neuripsPageUrl]: paperPageHtml() }, granted: false });
    expect(fetched).toEqual([]);
    expect(filename).toBeNull();
  });

  test('takes the referring page only when it names this PDF', async () => {
    const pdfUrl = 'https://papers.example.org/files/42.pdf';
    const referrer = 'https://papers.example.org/paper/42';
    const named = await lookUp(download(pdfUrl, '42.pdf', { referrer }),
      { pages: { [referrer]: paperPageHtml({ pdfUrl: 'http://www.papers.example.org/files/42.pdf', doi: '10.1234/ex.42' }) } });
    expect(named.filename).toBe(venueFilename);
    const relative = await lookUp(download(pdfUrl, '42.pdf', { referrer }),
      { pages: { [referrer]: paperPageHtml({ pdfUrl: '/files/42.pdf' }) } });
    expect(relative.filename).toBe(venueFilename);
    const other = await lookUp(download(pdfUrl, '42.pdf', { referrer }),
      { pages: { [referrer]: paperPageHtml({ pdfUrl: 'https://papers.example.org/files/43.pdf' }) } });
    expect(other.filename).toBeNull();
    const untagged = await lookUp(download(pdfUrl, '42.pdf', { referrer }),
      { pages: { [referrer]: paperPageHtml() } });
    expect(untagged.filename).toBeNull();
  });

  test('uses the DOI or file name as the paper id', async () => {
    const pdfUrl = 'https://papers.example.org/files/42.pdf';
    const referrer = 'https://papers.example.org/paper/42';
    const idStorage = { get: async defaults => ({ ...defaults, filename_format: '${paperid}.pdf' }) };
    const run = html => renamer.buildVenueFilenameAsync(download(pdfUrl, '42.pdf', { referrer }), {
      fetchImpl: async () => new Response(html),
      storage: idStorage,
      permissions: { contains: async () => true },
      tabs: { query: async () => [] },
    });
    expect(await run(paperPageHtml({ pdfUrl, doi: '10.1234/ex.42' }))).toBe('10.1234,ex.42.pdf');
    expect(await run(paperPageHtml({ pdfUrl }))).toBe('42.pdf');
  });

  test('reads open tabs of the same site, most recently used first', async () => {
    const pdfUrl = 'https://www.usenix.org/system/files/osdi22-hopper.pdf';
    const tabs = [
      { id: 1, url: 'https://www.usenix.org/conference/osdi22/presentation/turing', lastAccessed: 3,
        html: paperPageHtml({ title: 'Wrong Paper', pdfUrl: 'https://www.usenix.org/system/files/osdi22-turing.pdf' }) },
      { id: 2, url: 'https://usenix.org/conference/osdi22/presentation/hopper', lastAccessed: 2, html: paperPageHtml({ pdfUrl }) },
      { id: 3, url: 'https://example.org/paper', lastAccessed: 4, html: paperPageHtml({ title: 'Other Site', pdfUrl }) },
    ];
    const { filename, fetched } = await lookUp(download(pdfUrl, 'osdi22-hopper.pdf'), { tabs });
    expect(fetched).toEqual([]);
    expect(filename).toBe(venueFilename);
  });

  test('traces blob: downloads to the tab showing the PDF', async () => {
    const tabs = [
      { id: 1, url: 'https://example.org/unrelated.pdf', lastAccessed: 5 },
      { id: 2, url: neuripsPdfUrl, lastAccessed: 1 },
    ];
    const { filename, fetched } = await lookUp(
      download('blob:https://viewer.test/abc', `${neuripsHash}-Paper-Conference.pdf`),
      { tabs, pages: { [neuripsPageUrl]: paperPageHtml() } });
    expect(fetched).toEqual([neuripsPageUrl]);
    expect(filename).toBe(venueFilename);
    const untraced = await lookUp(download('blob:https://viewer.test/abc', 'unknown.pdf'), { tabs });
    expect(untraced.filename).toBeNull();
  });

  test('gives up when the paper page does not answer in time', async () => {
    const started = Date.now();
    const filename = await renamer.buildVenueFilenameAsync(download(neuripsPdfUrl, 'paper.pdf'), {
      fetchImpl: (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      storage,
      permissions: { contains: async () => true },
      tabs: { query: async () => [] },
      timeoutMs: 300,
    });
    expect(filename).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
