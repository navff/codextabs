import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { attachmentBlock, buildInput, formatSize, parseAttachmentBlock, previewTitle, saveDataUrl } from '../attachments';

test('attachment block round-trips, including Windows paths and names with brackets', () => {
  const files = [
    { name: 'report (final).pdf', path: 'C:\\Users\\navff\\Docs\\report (final).pdf', size: 1536000 },
    { name: 'notes.md', path: '/home/me/notes.md' },
  ];
  const block = attachmentBlock(files);
  assert.ok(block.startsWith('<attached_files>') && block.endsWith('</attached_files>'));
  assert.deepStrictEqual(parseAttachmentBlock(block), [
    { name: 'report (final).pdf', size: '1.5 MB', path: 'C:\\Users\\navff\\Docs\\report (final).pdf' },
    { name: 'notes.md', size: undefined, path: '/home/me/notes.md' },
  ]);
  assert.strictEqual(parseAttachmentBlock('just a message'), undefined);
  assert.strictEqual(formatSize(512), '512 B');
  assert.strictEqual(formatSize(2048), '2.0 KB');
});

test('saveDataUrl keeps the file name and contents in a fresh folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codextabs-att-'));
  try {
    const a = saveDataUrl('data:application/pdf;base64,' + Buffer.from('%PDF-1.7').toString('base64'), 'Отчёт.pdf', root)!;
    assert.strictEqual(path.basename(a), 'Отчёт.pdf');
    assert.strictEqual(fs.readFileSync(a, 'utf8'), '%PDF-1.7');
    const b = saveDataUrl('data:image/png;base64,AAAA', '../../evil', root)!;
    assert.ok(b.startsWith(root + path.sep), 'stays inside the temp root');
    assert.strictEqual(path.basename(b), 'evil.png');
    assert.strictEqual(saveDataUrl('not a data url', 'x', root), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildInput: text first, images as localImage, other files in one block', () => {
  const saved: string[] = [];
  const save = (_d: string, name: string) => {
    saved.push(name);
    return '/tmp/x/' + name;
  };
  const input = buildInput(
    'Сравни эти файлы',
    [
      { kind: 'image', name: 'shot.png', dataUrl: 'data:image/png;base64,AA' },
      { kind: 'file', name: 'a.xlsx', path: '/data/a.xlsx', size: 10 },
      { kind: 'file', name: 'b.log', dataUrl: 'data:text/plain;base64,AA', size: 2 },
    ],
    save,
  ) as any[];
  assert.deepStrictEqual(input[0], { type: 'text', text: 'Сравни эти файлы', text_elements: [] });
  assert.deepStrictEqual(input[1], { type: 'localImage', path: '/tmp/x/shot.png' });
  assert.strictEqual(input[2].type, 'text');
  assert.deepStrictEqual(parseAttachmentBlock(input[2].text)!.map((f) => f.path), ['/data/a.xlsx', '/tmp/x/b.log']);
  assert.deepStrictEqual(saved, ['shot.png', 'b.log'], 'files with a path are not copied');
  assert.deepStrictEqual(buildInput('  ', [], save), []);
});

test('previewTitle drops the attachment block Codex glues onto the preview', () => {
  const block = attachmentBlock([{ name: 'Отчёт.pdf', path: '/x/Отчёт.pdf', size: 13 }, { name: 'log.txt', path: '/x/log.txt' }]);
  assert.strictEqual(previewTitle('Что в этих файлах?' + block), 'Что в этих файлах?');
  assert.strictEqual(previewTitle(block), '📎 Отчёт.pdf, log.txt');
  assert.strictEqual(previewTitle('plain'), 'plain');
  assert.strictEqual(previewTitle(''), '');
});
