import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { localFilePathSource, producedFiles } from '../shared/file-paths.js'
import { collectAttachments } from './files.js'

const WEB_LINKS = [
  'https://www.zhihu.com/question/5373546020732942.html',
  'http://example.com/tmp/a.html',
  '[链接](https://news.qq.com/rain/a/LDHFLAR40515TD01.html)',
  'https://example.com/?file=/Users/a/b.png',
  '`https://example.com/?file=C:/foo.html`',
  'ftp://example.com/?label=(draft)&file=C:/foo.html',
  '[链接](https://example.com/?label=(draft)&file=C:/foo.html)',
]

test('legacy preview detection ignores URLs and their local-looking query parameters', () => {
  for (const link of WEB_LINKS) assert.deepEqual(producedFiles(link), [], link)
  assert.deepEqual(producedFiles(String.raw`C:\work\unfinished https://example.com/a.html report.html`), [])
})

test('legacy previews preserve absolute paths, first appearance, deduplication, and the four-file limit', () => {
  const report = String.raw`C:\work\report.html`
  const paths = [report, 'D:/out/img 1.png', '/Users/me/doc.pdf', String.raw`C:\a\b.html`]
  assert.deepEqual(producedFiles([
    `[链接](https://example.com/a.html)文件路径：${report}`,
    report,
    paths[1],
    paths[2],
    `结果见：${paths[3]}`,
    '/tmp/fifth.jpg',
  ].join('\n')), paths)
})

test('shared path source works for inline and whole-token matching with the existing path boundaries', () => {
  const source = localFilePathSource('html?|md|pdf')
  const inline = new RegExp(source, 'iu')
  const exact = new RegExp(`^${source}$`, 'i')
  for (const file of [String.raw`C:\dir\report.html`, String.raw`C:\dir\报告 (初稿).md`, '/Users/alice/out.pdf']) {
    assert.equal(inline.exec(`文件路径：${file}`)?.[0], file)
    assert.equal(exact.test(file), true, file)
  }
  for (const fragment of ['s://example.com/a.html', 'example.com/tmp/a.html', 'https://example.com/tmp/a.html', 'x-C:/out.md', 'C:/out.md/parts', 'C:/out.md.bak']) {
    assert.equal(inline.test(fragment), false, fragment)
    assert.equal(exact.test(fragment), false, fragment)
  }
  const withExtraRoots = new RegExp(localFilePathSource('html', ['mnt', 'workspace']))
  for (const file of ['/mnt/out.html', '/workspace/out.html']) {
    assert.equal(inline.test(file), false, file)
    assert.equal(withExtraRoots.test(file), true, file)
  }
})

test('attachment collection discards URL candidates before consulting file permissions', () => {
  const checked: string[] = []
  const items = collectAttachments(WEB_LINKS.join('\n'), [], (file) => {
    checked.push(file)
    return true
  })
  assert.deepEqual(checked, [])
  assert.deepEqual(items, [])
})

test('attachment collection still uses local text and Write/Edit activity with permission and disk checks', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-file-paths-'))
  const report = path.join(dir, '报告 (初稿).html')
  const notes = path.join(dir, 'notes.md')
  const denied = path.join(dir, 'denied.png')
  const directory = path.join(dir, 'directory.html')
  const missing = path.join(dir, 'missing.html')
  for (const file of [report, notes, denied]) writeFileSync(file, 'fixture')
  mkdirSync(directory)
  t.after(() => {
    for (const file of [report, notes, denied]) unlinkSync(file)
    rmdirSync(directory)
    rmdirSync(dir)
  })

  const items = collectAttachments(
    `${WEB_LINKS[0]}\n结果见：${report}\n${denied}\n${directory}\n${missing}`,
    [`Write ${notes}`, `Edit ${notes}`],
    (file) => file !== denied,
  )
  assert.deepEqual(items, [
    { path: notes, name: 'notes.md', mime: 'text/markdown', size: 7 },
    { path: report, name: '报告 (初稿).html', mime: 'text/html', size: 7 },
  ])
})
