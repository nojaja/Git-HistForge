import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFileError, readJsonFile, writeJsonAtomic } from '../../src/main/infra/json-file';
import { appendJsonl, JsonlCorruptError, readJsonl, repairJsonlTail } from '../../src/main/infra/jsonl-file';
import { createTempDir } from '../helpers/temp-dir';

describe('JSON / JSONL 永続化（docs/architecture.md 3章）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;

  beforeEach(async () => {
    temp = await createTempDir();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  describe('JSON のアトミック書き込み', () => {
    it('書き込んだ値を読み出せ、一時ファイルが残らない', async () => {
      const file = join(temp.path, 'session.json');
      await writeJsonAtomic(file, { state: 'PLANNING', n: 1 });
      await writeJsonAtomic(file, { state: 'REPLAYING', n: 2 });
      await expect(readJsonFile(file)).resolves.toEqual({ state: 'REPLAYING', n: 2 });
      expect(await readdir(temp.path)).toEqual(['session.json']);
    });

    it('UTF-8・改行 LF・末尾改行付きの整形 JSON で書き込む', async () => {
      const file = join(temp.path, 'a.json');
      await writeJsonAtomic(file, { name: '日本語' });
      expect(await readFile(file, 'utf8')).toBe('{\n  "name": "日本語"\n}\n');
    });

    it.each([
      ['存在しない', null, 'NOT_FOUND'],
      ['破損している', '{"broken": ', 'PARSE_ERROR'],
    ])('%s JSON ファイルは JsonFileError（%s）', async (_title, content, code) => {
      const file = join(temp.path, 'x.json');
      if (content !== null) await writeFile(file, content);
      const error = await readJsonFile(file).catch((e) => e);
      expect(error).toBeInstanceOf(JsonFileError);
      expect(error).toMatchObject({ code });
    });
  });

  describe('JSONL の追記と復旧', () => {
    it('1行1JSONで追記し、順に読み出せる', async () => {
      const file = join(temp.path, 'commit-map.jsonl');
      await appendJsonl(file, { seq: 1 });
      await appendJsonl(file, { seq: 2, text: '改行\nを含む' });
      expect(await readFile(file, 'utf8')).toBe('{"seq":1}\n{"seq":2,"text":"改行\\nを含む"}\n');
      await expect(readJsonl(file)).resolves.toEqual({
        records: [{ seq: 1 }, { seq: 2, text: '改行\nを含む' }],
        truncatedBytes: 0,
      });
    });

    it('ファイルが存在しない場合は空として扱う', async () => {
      await expect(readJsonl(join(temp.path, 'none.jsonl'))).resolves.toEqual({ records: [], truncatedBytes: 0 });
    });

    it('強制終了で途中まで書かれた最終行は切り捨てて読み、修復できる', async () => {
      const file = join(temp.path, 'log.jsonl');
      await appendJsonl(file, { seq: 1 });
      await appendFile(file, '{"seq":2,"te');
      const read = await readJsonl(file);
      expect(read).toEqual({ records: [{ seq: 1 }], truncatedBytes: 12 });

      await expect(repairJsonlTail(file)).resolves.toBe(12);
      await appendJsonl(file, { seq: 2 });
      await expect(readJsonl(file)).resolves.toEqual({ records: [{ seq: 1 }, { seq: 2 }], truncatedBytes: 0 });
    });

    it('途中の行が破損している場合は JsonlCorruptError（行番号付き）', async () => {
      const file = join(temp.path, 'bad.jsonl');
      await writeFile(file, '{"seq":1}\nnot-json\n{"seq":3}\n');
      const error = await readJsonl(file).catch((e) => e);
      expect(error).toBeInstanceOf(JsonlCorruptError);
      expect(error).toMatchObject({
        name: 'JsonlCorruptError',
        line: 2,
        path: file,
        message: `JSONL ファイルの 2 行目を解析できません: ${file}`,
      });
    });

    it('改行まで書かれていても解析できない最終行は書きかけとして切り捨てる', async () => {
      const file = join(temp.path, 'tail.jsonl');
      await writeFile(file, '{"seq":1}\n{"se\n');
      await expect(readJsonl(file)).resolves.toEqual({ records: [{ seq: 1 }], truncatedBytes: 5 });
    });
  });
});
