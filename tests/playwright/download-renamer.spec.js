const { expect } = require('@playwright/test');
const { test, paperId, abstractUrl } = require('./fixtures');
const { lastDownload, basename, saveFromViewer, newPageWithChromeDownloads, useDownloadTestHooks } = require('./download-helpers');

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
  // Right after installation the content script can be injected twice (by the manifest
  // and by onInstalled), so one click may start two downloads. Chrome then adds " (1)"
  // to the second name. Every download must still use the extension's filename.
  const items = await worker.evaluate(() => chrome.downloads.search({}));
  expect(items.length).toBeGreaterThan(0);
  for (const item of items)
    expect(basename(item.filename)).toMatch(/^Sample Paper, A Test, Jane Doe et al\., 2025, v2(?: \(\d+\))?\.pdf$/);
});
