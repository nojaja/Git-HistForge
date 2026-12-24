import { describe, expect, it } from 'vitest';
import {
  BINARY_SNIFF_BYTES,
  classifyContent,
  containsNulByte,
  hasDeniedExtension,
  isLfsPointer,
} from '../../../../src/main/domain/content-class';

const LFS_POINTER = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n';

describe('バイナリ判定（docs/domain.md 3.1）', () => {
  it('先頭 8,000 バイト以内に NUL を含むとバイナリと判定する', () => {
    expect(BINARY_SNIFF_BYTES).toBe(8000);
    expect(containsNulByte(Buffer.from([0x41, 0x00, 0x42]))).toBe(true);
    expect(containsNulByte(Buffer.from('plain text\n'))).toBe(false);
  });

  it('8,000 バイトより後ろの NUL は判定に使わない', () => {
    const late = Buffer.alloc(9000, 0x41);
    late[8500] = 0;
    expect(containsNulByte(late)).toBe(false);
    late[7999] = 0;
    expect(containsNulByte(late)).toBe(true);
  });

  it('LFS ポインタファイルを検出する', () => {
    expect(isLfsPointer(Buffer.from(LFS_POINTER))).toBe(true);
    expect(isLfsPointer(Buffer.from('version 1.0\n'))).toBe(false);
  });

  it.each([
    ['assets/logo.PNG', ['png'], true],
    ['assets/logo.png', ['.png'], true],
    ['assets/logo.png', ['jpg'], false],
    ['Makefile', ['png'], false],
    ['archive.tar.gz', ['gz'], true],
    ['config/.psd', ['psd'], false],
  ])('拡張子の除外リスト判定（%s, %o）', (path, denylist, expected) => {
    expect(hasDeniedExtension(path, denylist)).toBe(expected);
  });

  it.each([
    ['submodule', { mode: '160000', path: 'vendor/lib' }, null, 'submodule'],
    ['内容を読めた submodule', { mode: '160000', path: 'vendor/lib' }, Buffer.from('x'), 'submodule'],
    ['symlink', { mode: '120000', path: 'link' }, Buffer.from('target'), 'symlink'],
    ['拡張子除外', { mode: '100644', path: 'a.psd' }, Buffer.from('text'), 'denied_extension'],
    ['LFS ポインタ', { mode: '100644', path: 'big.bin' }, Buffer.from(LFS_POINTER), 'lfs_pointer'],
    ['バイナリ', { mode: '100644', path: 'a.dat' }, Buffer.from([1, 0, 2]), 'binary'],
    ['テキスト', { mode: '100755', path: 'run.sh' }, Buffer.from('#!/bin/sh\n'), 'text'],
  ] as const)('%s を分類する', (_title, entry, content, expected) => {
    expect(classifyContent(entry, content, ['psd'])).toBe(expected);
  });
});
