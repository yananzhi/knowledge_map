import type { NoteOutlineState, NoteOutlineStatePutBody } from "@knowledge-world/shared";

/**
 * 笔记大纲折叠状态（仅存后端进程内存）。
 *
 * - 按 userId + noteUid 隔离；同一进程内跨请求/跨端共享；
 * - 进程重启后清空（默认全部展开）；
 * - 不读写磁盘，也不接 git auto-commit。
 */
export class NoteOutlineStateService {
  private readonly states = new Map<string, readonly string[]>();

  private keyOf(userId: string, noteUid: string): string {
    return `${userId}:${noteUid}`;
  }

  get(userId: string, noteUid: string): NoteOutlineState {
    const keys = this.states.get(this.keyOf(userId, noteUid));
    return { collapsedKeys: keys ? [...keys] : [] };
  }

  put(userId: string, noteUid: string, body: NoteOutlineStatePutBody): NoteOutlineState {
    const deduped = [...new Set(body.collapsedKeys)];
    const key = this.keyOf(userId, noteUid);
    if (deduped.length === 0) {
      this.states.delete(key);
    } else {
      this.states.set(key, deduped);
    }
    return { collapsedKeys: [...deduped] };
  }
}