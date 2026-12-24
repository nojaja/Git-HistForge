import { describe, expect, it } from 'vitest';
import { OperationQueue } from '../../../../src/main/services/operation-queue';

/**
 * 外から解決できる Promise を作る。
 * @returns Promise と解決・拒否の関数
 */
function deferred<T = void>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((ok, ng) => {
    resolve = ok;
    reject = ng;
  });
  return { promise, resolve, reject };
}

/** 保留中の処理を進める。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Promise が短時間で決着したかを返す。順番が解放されないと永久に待つため、テストを時間切れにせず失敗させる。
 * @param promise 対象
 * @returns 決着の状態
 */
function settle(promise: Promise<unknown>): Promise<'resolved' | 'rejected' | 'pending'> {
  return Promise.race([
    promise.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    ),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 100)),
  ]);
}

describe('OperationQueue', () => {
  it('短い操作は前の操作の完了を待って順に実行する', async () => {
    const queue = new OperationQueue();
    const order: string[] = [];
    const first = deferred();
    const a = queue.run(async () => {
      order.push('a:start');
      await first.promise;
      order.push('a:end');
    });
    const b = queue.run(async () => {
      order.push('b');
    });
    await flush();
    expect(order).toEqual(['a:start']);
    first.resolve();
    expect(await settle(Promise.all([a, b]))).toBe('resolved');
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });

  it('長時間処理は合図で順番を譲り、完了は done で伝える', async () => {
    const queue = new OperationQueue();
    const signal = deferred();
    const finish = deferred();
    const long = queue.launch(
      () => finish.promise,
      () => signal.promise,
    );
    let shortRan = false;
    const short = queue.run(async () => {
      shortRan = true;
    });
    await flush();
    expect(shortRan).toBe(false);

    signal.resolve();
    expect(await settle(long.started)).toBe('resolved');
    expect(await settle(short)).toBe('resolved');
    expect(shortRan).toBe(true);
    expect(await settle(long.done)).toBe('pending');
    finish.resolve();
    await expect(long.done).resolves.toBeUndefined();
  });

  it.each([
    { name: '非同期の失敗', operation: () => Promise.reject(new Error('NG')) },
    {
      name: '同期的な例外',
      operation: (): Promise<void> => {
        throw new Error('NG');
      },
    },
  ])('開始前の$nameは started の拒否として伝え、順番を解放する', async ({ operation }) => {
    const queue = new OperationQueue();
    const failed = queue.launch(operation, () => new Promise<void>(() => undefined));
    expect(await settle(failed.started)).toBe('rejected');
    await expect(failed.started).rejects.toThrow('NG');
    await expect(failed.done).rejects.toThrow('NG');
    const next = queue.run(async () => 'next');
    expect(await settle(next)).toBe('resolved');
    await expect(next).resolves.toBe('next');
  });

  it('合図の後の失敗は started を変えず、done だけが拒否される', async () => {
    const queue = new OperationQueue();
    const signal = deferred();
    const finish = deferred();
    const long = queue.launch(
      () => finish.promise,
      () => signal.promise,
    );
    signal.resolve();
    expect(await settle(long.started)).toBe('resolved');
    await expect(long.started).resolves.toBeUndefined();
    finish.reject(new Error('後で失敗'));
    await expect(long.done).rejects.toThrow('後で失敗');
  });
});
