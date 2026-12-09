const { expect } = require('@playwright/test');

// Mimics the Google Scholar PDF Reader: a sandboxed (origin "null") frame saves the
// PDF from a blob: URL, named after the last part of the original URL.
function scholarReaderLikeHtml(suggestedName) {
  const frame = `<body><script>
    const blob = new Blob(['%PDF-1.4 test'], { type: 'application/pdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = ${JSON.stringify(suggestedName)};
    a.id = 'save';
    a.textContent = 'save';
    document.body.appendChild(a);
  <\/script>`;
  return `<!doctype html><iframe id="reader" sandbox="allow-scripts allow-downloads"
    srcdoc="${frame.replace(/"/g, '&quot;')}"></iframe>`;
}

// Waits for the latest download to finish (or fail: downloads from arxiv.org cannot
// be served by Playwright routes, but the filename is already chosen by then).
// The Direct Download request goes to the real arxiv.org, so allow time for the network.
async function lastDownload(worker, timeout = 20000) {
  const downloads = () => worker.evaluate(async () => (await chrome.downloads.search({}))
    .map(({ url, filename, state, error }) => ({ url, filename, state, error })));
  try {
    await expect.poll(async () => {
      const items = await downloads();
      return items.length > 0 && items.every(item => item.state !== 'in_progress');
    }, { timeout }).toBe(true);
  } catch (error) {
    // Say whether no download started or one is still waiting for its name.
    error.message += `\nDownloads: ${JSON.stringify(await downloads())}`;
    throw error;
  }
  return worker.evaluate(async () =>
    (await chrome.downloads.search({ orderBy: ['-startTime'], limit: 1 }))[0]);
}

function basename(p) { return p.split(/[\\/]/).pop(); }

// Clicks the save link in the Scholar-like viewer. Chrome lists a download as soon as
// it starts, before any extension names it, but very rarely (about 1 in 250 runs) the
// click in the sandboxed frame starts nothing; click once more in that case.
async function saveFromViewer(page, worker) {
  const save = page.frameLocator('#reader').locator('#save');
  await save.click();
  const started = () => worker.evaluate(async () => (await chrome.downloads.search({})).length > 0);
  try {
    await expect.poll(started, { timeout: 5000 }).toBe(true);
  } catch {
    await save.click();
  }
}

// Playwright normally takes over downloads and stores them under random names, which
// bypasses extensions. Hand downloads back to Chrome so onDeterminingFilename runs.
// Chrome then saves them in the per-test folder set in the fixture's profile.
async function newPageWithChromeDownloads(context) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  return page;
}

// Registers the hooks shared by the download renaming specs.
function useDownloadTestHooks(test) {
  test.afterEach(async ({ extension }) => {
    await extension.worker.evaluate(async () => {
      for (const item of await chrome.downloads.search({ state: 'complete' }))
        await chrome.downloads.removeFile(item.id).catch(() => {});
      await chrome.downloads.erase({});
    });
  });

  test.beforeEach(async ({ extension }) => {
    // The fixture can hand over the service worker before background.js has finished
    // loading; downloads started before the listener exists are not renamed.
    await expect.poll(() => extension.worker.evaluate(() =>
      chrome.downloads.onDeterminingFilename.hasListeners())).toBe(true);
    await extension.context.route('https://viewer.test/**', route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: scholarReaderLikeHtml(route.request().url().split('name=')[1]) }));
  });
}

module.exports = { scholarReaderLikeHtml, lastDownload, basename, saveFromViewer, newPageWithChromeDownloads, useDownloadTestHooks };
