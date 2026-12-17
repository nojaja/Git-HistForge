/**
 * 1. 処理名: 二分ヒープによる優先度付きキュー
 * 2. 処理概要: 比較関数で最小となる要素を O(log n) で取り出せるキュー。
 * 3. 実装理由: 数万コミットのトポロジカルソートで、決定論的な順序（日時 → SHA）を効率よく選ぶため。
 */
export class MinHeap<T> {
  private readonly items: T[] = [];

  /**
   * 1. 処理名: ヒープ生成
   * 2. 処理概要: 要素の大小を決める比較関数を受け取ってヒープを生成する。
   * 3. 実装理由: 要素型に依存せず並び順を呼び出し側で定義できるようにするため。
   * @param compare a が b より先なら負、後なら正を返す比較関数
   */
  constructor(private readonly compare: (a: T, b: T) => number) {}

  /**
   * 1. 処理名: 要素数取得
   * 2. 処理概要: キューに残っている要素数を返す。
   * 3. 実装理由: 取り出しループの終了判定に使うため。
   * @returns 要素数
   */
  get size(): number {
    return this.items.length;
  }

  /**
   * 1. 処理名: 要素追加
   * 2. 処理概要: 要素を追加し、ヒープ条件を満たすよう上方へ移動する。
   * 3. 実装理由: 処理可能になったコミットを順序付きで保持するため。
   * @param item 追加する要素
   */
  push(item: T): void {
    this.items.push(item);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.before(index, parent)) break;
      this.swap(index, parent);
      index = parent;
    }
  }

  /**
   * 1. 処理名: 最小要素取り出し
   * 2. 処理概要: 最小の要素を取り出し、ヒープ条件を回復する。空なら undefined。
   * 3. 実装理由: 次に処理すべきコミットを決定論的に選ぶため。
   * @returns 最小の要素（空なら undefined）
   */
  pop(): T | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  /**
   * 1. 処理名: 下方移動
   * 2. 処理概要: 指定位置の要素を子要素と比較し、ヒープ条件を満たす位置まで下げる。
   * 3. 実装理由: 取り出し後のヒープ条件回復を行うため。
   * @param start 開始位置
   */
  private sinkDown(start: number): void {
    let index = start;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < this.items.length && this.before(left, smallest)) smallest = left;
      if (right < this.items.length && this.before(right, smallest)) smallest = right;
      if (smallest === index) return;
      this.swap(index, smallest);
      index = smallest;
    }
  }

  /**
   * 1. 処理名: 順序比較
   * 2. 処理概要: 位置 a の要素が位置 b の要素より先かを返す。
   * 3. 実装理由: ヒープ操作内の比較を簡潔に書くため。
   * @param a 位置 a
   * @param b 位置 b
   * @returns a が先なら true
   */
  private before(a: number, b: number): boolean {
    return this.compare(this.items[a] as T, this.items[b] as T) < 0;
  }

  /**
   * 1. 処理名: 要素交換
   * 2. 処理概要: 2つの位置の要素を入れ替える。
   * 3. 実装理由: ヒープ操作の共通処理として使うため。
   * @param a 位置 a
   * @param b 位置 b
   */
  private swap(a: number, b: number): void {
    const temp = this.items[a] as T;
    this.items[a] = this.items[b] as T;
    this.items[b] = temp;
  }
}
