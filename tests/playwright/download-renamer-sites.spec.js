const path = require('path');
const { pathToFileURL } = require('url');
const { expect } = require('@playwright/test');
const { test } = require('./fixtures');
const { lastDownload, basename, saveFromViewer, newPageWithChromeDownloads, useDownloadTestHooks } = require('./download-helpers');

// Crossref works for ACL Anthology DOIs, keyed by DOI.
const crossrefWorks = {
  '10.18653/v1/2023.acl-long.1': {
    title: ['Sample ACL Paper'],
    author: [{ given: 'Grace', family: 'Hopper' }, { given: 'Alan', family: 'Turing' }],
    published: { 'date-parts': [[2023, 7]] },
  },
  '10.3115/v1/D14-1162': {
    title: ['Sample EMNLP Paper'],
    author: [{ given: 'Ada', family: 'Lovelace' }],
    published: { 'date-parts': [[2014, 10]] },
  },
};

// Mock Crossref: known DOIs return a work, every other DOI is not found.
async function mockCrossref(context) {
  const lookups = [];
  await context.route('https://api.crossref.org/works/**', route => {
    const doi = decodeURIComponent(new URL(route.request().url()).pathname.replace('/works/', ''));
    lookups.push(doi);
    const work = crossrefWorks[doi];
    if (work)
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok', message: work }) });
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Resource not found.' });
  });
  return lookups;
}

// Tests that launch Chromium with the extension; only these need the download hooks,
// which use the extension fixture.
test.describe('in Chromium', () => {
  useDownloadTestHooks(test);

  test('renames ACL Anthology PDFs saved from a blob: URL by another viewer', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    const page = await newPageWithChromeDownloads(context);
    await page.goto('https://viewer.test/?name=2023.acl-long.1v2.pdf');
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker, 10000);
    expect(lookups).toEqual(['10.18653/v1/2023.acl-long.1']);
    expect(basename(item.filename)).toBe('Sample ACL Paper, Grace Hopper et al., 2023.pdf');
  });

  test('tries the older ACL DOI prefix for papers from 2014 and 2015', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    await worker.evaluate(() => chrome.storage.sync.set({ filename_format: '${paperid} ${title}.pdf' }));
    const page = await newPageWithChromeDownloads(context);
    await page.goto('https://viewer.test/?name=D14-1162.pdf');
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker, 10000);
    expect(lookups).toEqual(['10.3115/v1/D14-1162']);
    expect(basename(item.filename)).toBe('D14-1162 Sample EMNLP Paper.pdf');
  });

  test('keeps the original name of ACL Anthology papers without a DOI', async ({ extension }) => {
    const { context, worker } = extension;
    const lookups = await mockCrossref(context);
    const page = await newPageWithChromeDownloads(context);
    await page.goto('https://viewer.test/?name=P05-1001.pdf');
    await saveFromViewer(page, worker);
    const item = await lastDownload(worker, 10000);
    expect(lookups).toEqual(['10.3115/v1/P05-1001', '10.18653/v1/P05-1001']);
    expect(item.state).toBe('complete');
    expect(basename(item.filename)).toBe('P05-1001.pdf');
  });
});

// The detection and parsing rules, checked directly in Node without a browser.
test.describe('site rules', () => {
  let renamer;
  test.beforeAll(async () => {
    globalThis.chrome = { runtime: { id: 'test' } };
    renamer = await import(pathToFileURL(path.resolve(__dirname, '../../chrome/download_renamer.js')).href);
  });

  const item = (url, filename) => ({ url, finalUrl: url, filename: `/downloads/${filename}` });
  const defaultStorage = { get: async defaults => defaults };

  test('finds ACL Anthology IDs', () => {
    const aclIdOf = (url, filename) => renamer.getAclIdFromDownload(item(url, filename));
    expect(aclIdOf('https://aclanthology.org/2023.acl-long.1.pdf', '2023.acl-long.1.pdf')).toBe('2023.acl-long.1');
    expect(aclIdOf('https://aclanthology.org/2024.findings-acl.12v2.pdf', '2024.findings-acl.12v2.pdf')).toBe('2024.findings-acl.12');
    expect(aclIdOf('https://aclanthology.org/P19-1001.pdf', 'P19-1001.pdf')).toBe('P19-1001');
    expect(aclIdOf('https://www.aclweb.org/anthology/P19-1001.pdf', 'P19-1001.pdf')).toBe('P19-1001');
    expect(aclIdOf('https://www.aclweb.org/anthology/P/P19/P19-1001.pdf', 'P19-1001.pdf')).toBe('P19-1001');
    expect(aclIdOf('blob:https://viewer.test/abc', '2020.emnlp-main.5.pdf')).toBe('2020.emnlp-main.5');
  });

  test('ignores ACL volumes, attachments and other sites', () => {
    const aclIdOf = (url, filename) => renamer.getAclIdFromDownload(item(url, filename));
    expect(aclIdOf('https://aclanthology.org/2023.acl-long.pdf', '2023.acl-long.pdf')).toBeNull();
    expect(aclIdOf('https://aclanthology.org/2023.acl-long.1.OptionalSupplementaryMaterial.pdf', '2023.acl-long.1.OptionalSupplementaryMaterial.pdf')).toBeNull();
    expect(aclIdOf('https://example.com/2023.acl-long.1.pdf', '2023.acl-long.1.pdf')).toBeNull();
    expect(aclIdOf('https://aclanthology.org/2023.acl-long.1.pdf', 'paper.pdf')).toBeNull();
    expect(aclIdOf('blob:https://viewer.test/abc', '2401.02524v2.pdf')).toBeNull();
    expect(aclIdOf('blob:https://viewer.test/abc', '2023.01.01.522434v1.full.pdf')).toBeNull();
    expect(aclIdOf('blob:https://viewer.test/abc', '2023.acl-long.1 (1).pdf')).toBeNull();
  });

  test('lists the DOIs an ACL paper may have', () => {
    expect(renamer.getAclDois('2023.acl-long.1')).toEqual(['10.18653/v1/2023.acl-long.1']);
    expect(renamer.getAclDois('n19-1423')).toEqual(['10.18653/v1/N19-1423']);
    expect(renamer.getAclDois('D15-1166')).toEqual(['10.3115/v1/D15-1166', '10.18653/v1/D15-1166']);
  });

  test('does not retry other ACL DOIs when Crossref fails', async () => {
    const urls = [];
    const failingFetch = async url => { urls.push(url); return new Response('busy', { status: 503 }); };
    await expect(renamer.buildAclFilenameAsync('D14-1162', failingFetch, defaultStorage)).rejects.toThrow('HTTP 503');
    expect(urls).toHaveLength(1);
  });

  test('removes the version from bioRxiv and medRxiv DOIs', () => {
    const doiOf = (url, filename) => renamer.getDoiFromDownload(item(url, filename));
    expect(doiOf('https://www.biorxiv.org/content/10.1101/2020.03.22.002386v3.full.pdf', '2020.03.22.002386v3.full.pdf')).toBe('10.1101/2020.03.22.002386');
    expect(doiOf('https://www.medrxiv.org/content/10.1101/2020.04.14.20062463v2.full.pdf', '2020.04.14.20062463v2.full.pdf')).toBe('10.1101/2020.04.14.20062463');
    expect(doiOf('blob:https://viewer.test/abc', '2020.03.22.002386v3.full.pdf')).toBe('10.1101/2020.03.22.002386');
    expect(doiOf('blob:https://viewer.test/abc', '2020.04.14.20062463v2.full.pdf')).toBe('10.1101/2020.04.14.20062463');
    expect(doiOf('blob:https://viewer.test/abc', '2020.04.14.20062463v2.pdf')).toBe('10.1101/2020.04.14.20062463');
    // Neither 6 nor 8 digits, or no version: not a bioRxiv or medRxiv PDF name.
    expect(doiOf('blob:https://viewer.test/abc', '2020.04.14.2006246v2.full.pdf')).toBeNull();
    expect(doiOf('blob:https://viewer.test/abc', '2020.04.14.20062463.pdf')).toBeNull();
  });

  test('finds PMLR paper pages', () => {
    const pmlrOf = (url, filename) => renamer.getPmlrPageFromDownload(item(url, filename));
    expect(pmlrOf('https://proceedings.mlr.press/v202/zhang23a/zhang23a.pdf', 'zhang23a.pdf'))
      .toEqual({ id: 'zhang23a', pageUrl: 'https://proceedings.mlr.press/v202/zhang23a.html' });
    expect(pmlrOf('http://proceedings.mlr.press/v37/ioffe15.pdf', 'ioffe15.pdf'))
      .toEqual({ id: 'ioffe15', pageUrl: 'https://proceedings.mlr.press/v37/ioffe15.html' });
    expect(pmlrOf('https://proceedings.mlr.press/v202/zhang23a/zhang23a-supp.pdf', 'zhang23a-supp.pdf')).toBeNull();
    expect(pmlrOf('https://proceedings.mlr.press/v37/ioffe15-supp.pdf', 'ioffe15-supp.pdf')).toBeNull();
    expect(pmlrOf('https://proceedings.mlr.press/v202/zhang23a/zhang23a.pdf', 'other.pdf')).toBeNull();
    expect(pmlrOf('https://example.com/v202/zhang23a/zhang23a.pdf', 'zhang23a.pdf')).toBeNull();
  });

  test('builds filenames from citation meta tags', async () => {
    const html = `<html><head>
      <meta name="citation_title" content="Offline Learning &amp; <i>Markov</i> Games">
      <meta content="Yuheng Zhang" name="citation_author">
      <meta name='citation_author' content='Bai, Yu'>
      <meta name="citation_publication_date" content="2023/07/03">
      <meta name="description" content="citation_title should not be read from here">
    </head></html>`;
    const pageFetch = async () => new Response(html);
    const storage = { get: async defaults => ({ ...defaults, filename_format: '${title}, ${firstAuthorFamilyName}, ${authors}, ${publishedYear}-${publishedMonth}-${publishedDay}, ${paperid} v${version}.pdf' }) };
    expect(await renamer.buildCitationPageFilenameAsync('zhang23a', 'https://proceedings.mlr.press/v202/zhang23a.html', pageFetch, storage))
      .toBe('Offline Learning & Markov Games, Zhang, Yuheng Zhang, Yu Bai, 2023-07-03, zhang23a.pdf');
    const lastFirst = renamer.parseCitationMeta('<meta name="citation_title" content="T"><meta name="citation_author" content="Bai, Yu"><meta name="citation_date" content="2021">');
    expect([lastFirst.firstAuthor, lastFirst.firstAuthorFamilyName, lastFirst.publishedYear, lastFirst.publishedMonth]).toEqual(['Yu Bai', 'Bai', '2021', '']);
    expect(renamer.parseCitationMeta('<meta name="description" content="no citation">')).toBeNull();
  });
});
