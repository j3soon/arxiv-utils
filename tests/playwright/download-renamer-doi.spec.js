const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const { expect } = require('@playwright/test');
const { test } = require('./fixtures');
const { lastDownload, basename, saveFromViewer, newPageWithChromeDownloads, useDownloadTestHooks } = require('./download-helpers');

const acmDoiSuffix = '1234567.7654321';
const acmDoi = `10.1145/${acmDoiSuffix}`;
const crossrefWork = {
  status: 'ok',
  message: {
    DOI: acmDoi,
    title: ['Sample Proceedings Paper'],
    subtitle: ['A <i>Conference</i> Test &amp; More'],
    author: [{ given: 'Ada', family: 'Lovelace' }, { given: 'Alan', family: 'Turing' }],
    published: { 'date-parts': [[2019, 7, 5]] },
  },
};
const expectedFilename = 'Sample Proceedings Paper, A Conference Test & More, Ada Lovelace et al., 2019.pdf';

// Serves PDFs at DOI-style paths, like https://dl.acm.org/doi/pdf/10.1145/..., as real
// downloads that Chrome handles itself (Playwright routes cannot serve those).
let server;
let serverUrl;
test.beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(`<!doctype html>
        <a id="paper" href="/doi/pdf/${acmDoi}">paper</a>
        <a id="supplement" href="/doi/suppl/${acmDoi}/suppl_file/appendix.pdf">appendix</a>`);
      return;
    }
    const filename = request.url.startsWith('/doi/pdf/') ? `${acmDoiSuffix}.pdf` : 'appendix.pdf';
    response.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });
    response.end('%PDF-1.4 test');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(() => new Promise(resolve => server.close(resolve)));

// Mock Crossref: the known DOI returns a work, every other DOI is not found.
async function mockCrossref(context) {
  const lookups = [];
  await context.route('https://api.crossref.org/works/**', route => {
    const doi = decodeURIComponent(new URL(route.request().url()).pathname.replace('/works/', ''));
    lookups.push(doi);
    if (doi === acmDoi)
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(crossrefWork) });
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Resource not found.' });
  });
  return lookups;
}

// Tests that launch Chromium with the extension; only these need the download hooks,
// which use the extension fixture.
test.describe('in Chromium', () => {
  useDownloadTestHooks(test);

  test('renames ACM PDFs saved from a blob: URL by another viewer', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    const page = await newPageWithChromeDownloads(context);
    await page.goto(`https://viewer.test/?name=${acmDoiSuffix}.pdf`);
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker, 10000);
    expect(lookups).toEqual([acmDoi]);
    expect(basename(item.filename)).toBe(expectedFilename);
  });

  test('renames PDFs downloaded from a URL containing their DOI', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    const page = await newPageWithChromeDownloads(context);
    await page.goto(serverUrl);
    await page.locator('#paper').click();
    const item = await lastDownload(worker, 10000);
    expect(item.url).toBe(`${serverUrl}/doi/pdf/${acmDoi}`);
    expect(lookups).toEqual([acmDoi]);
    expect(basename(item.filename)).toBe(expectedFilename);
  });

  test('leaves supplementary files under a DOI alone', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    const page = await newPageWithChromeDownloads(context);
    await page.goto(serverUrl);
    await page.locator('#supplement').click();
    const item = await lastDownload(worker, 10000);
    expect(lookups).toEqual([]);
    expect(basename(item.filename)).toBe('appendix.pdf');
  });

  test('keeps the original name when Crossref does not know the DOI', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    const page = await newPageWithChromeDownloads(context);
    await page.goto('https://viewer.test/?name=7654321.1234567.pdf');
    await saveFromViewer(page, worker);
    // Chrome releases an unanswered download after about 15 seconds; see the arXiv spec.
    const item = await lastDownload(worker, 10000);
    expect(lookups).toEqual(['10.1145/7654321.1234567']);
    expect(item.state).toBe('complete');
    expect(basename(item.filename)).toBe('7654321.1234567.pdf');
  });
});

// The detection and formatting rules, checked directly in Node without a browser.
test.describe('DOI rules', () => {
  let renamer;
  test.beforeAll(async () => {
    globalThis.chrome = { runtime: { id: 'test' } };
    renamer = await import(pathToFileURL(path.resolve(__dirname, '../../chrome/download_renamer.js')).href);
  });

  const doiOf = (url, filename, finalUrl = url) =>
    renamer.getDoiFromDownload({ url, finalUrl, filename: `/downloads/${filename}` });

  test('finds DOIs in publisher URLs whose filename is the DOI suffix', () => {
    expect(doiOf('https://dl.acm.org/doi/pdf/10.1145/3292500.3330701', '3292500.3330701.pdf')).toBe('10.1145/3292500.3330701');
    expect(doiOf('https://dl.acm.org/doi/pdf/10.1145/3292500.3330701?download=true', '3292500.3330701.pdf')).toBe('10.1145/3292500.3330701');
    expect(doiOf('https://link.springer.com/content/pdf/10.1007/978-3-030-58452-8_13.pdf', '978-3-030-58452-8_13.pdf')).toBe('10.1007/978-3-030-58452-8_13');
    expect(doiOf('https://doi.org/10.1145/3292500.3330701', '3292500.3330701.pdf', 'https://dl.acm.org/doi/pdf/10.1145/3292500.3330701')).toBe('10.1145/3292500.3330701');
  });

  test('ignores downloads not named after the DOI', () => {
    expect(doiOf('https://dl.acm.org/doi/suppl/10.1145/3292500.3330701/suppl_file/appendix.pdf', 'appendix.pdf')).toBeNull();
    expect(doiOf('https://dl.acm.org/doi/suppl/10.1145/3292500.3330701/suppl_file/3292500.3330701.pdf', '3292500.3330701.pdf')).toBeNull();
    expect(doiOf('https://example.com/viewer?doi=10.1145/3292500.3330701', '3292500.3330701.pdf')).toBeNull();
    expect(doiOf('https://example.com/files/3292500.3330701.pdf?ref=/doi/10.1145/3292500.3330701', '3292500.3330701.pdf')).toBeNull();
    expect(doiOf('https://example.com/%E0%A4%A?doi=10.1145/3292500.3330701', '3292500.3330701.pdf')).toBeNull();
    expect(doiOf('https://dl.acm.org/doi/pdf/10.1145/3292500.3330701', 'slides.pdf')).toBeNull();
    expect(doiOf('https://example.com/files/2010.12345/x.pdf', 'x.pdf')).toBeNull();
    expect(doiOf('https://example.com/3292500.3330701.pdf', '3292500.3330701.pdf')).toBeNull();
    expect(doiOf('blob:https://viewer.test/abc', '3292500.3330701 (1).pdf')).toBeNull();
    expect(doiOf('blob:https://viewer.test/abc', 'document.pdf')).toBeNull();
  });

  test('inserts metadata as literal text', async () => {
    const work = { message: { ...crossrefWork.message, title: ['Cost $& of ${firstAuthor} in $$'], subtitle: [] } };
    const fetchWork = async () => new Response(JSON.stringify(work));
    const storage = { get: async defaults => ({ ...defaults, filename_format: '${title} - ${firstAuthor}.pdf' }) };
    expect(await renamer.buildDoiFilenameAsync(acmDoi, fetchWork, storage))
      .toBe('Cost $& of ${firstAuthor} in $$ - Ada Lovelace.pdf');
  });

  test('drops the version from the filename format', async () => {
    const fetchWork = async () => new Response(JSON.stringify(crossrefWork));
    const storage = format => ({ get: async defaults => ({ ...defaults, filename_format: format }) });
    expect(await renamer.buildDoiFilenameAsync(acmDoi, fetchWork, storage('${title}_v${version}.pdf')))
      .toBe('Sample Proceedings Paper, A Conference Test & More.pdf');
    expect(await renamer.buildDoiFilenameAsync(acmDoi, fetchWork, storage('${firstAuthorFamilyName}${publishedYear}-${publishedMonth} ${paperid}.pdf')))
      .toBe('Lovelace2019-07 10.1145,1234567.7654321.pdf');
  });
});
