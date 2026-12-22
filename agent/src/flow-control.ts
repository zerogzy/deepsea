// 整个中转端共用的流控对象（p1b-files-and-streams design.md 决策 10；第 8 组的游标推送用）。
//
// - 连接层收到 client_flow 时调 setPaused(cid, paused)；收到 client_gone 时调 forget(cid)；
//   和管理端断开时调 forgetAll()。forget、forgetAll 不触发恢复通知。
// - events.ts 的推送：isPaused(cid) 为真时不向这个 cid 发事件，onResume 等它恢复；backlog() 不低于
//   1 MiB 时也先不发。

export interface FlowControl {
  /** 这个 cid 是否被管理端暂停（client_flow paused: true 之后、paused: false 之前）。 */
  isPaused(cid: string): boolean;
  /** 到管理端的发送积压（字节）。 */
  backlog(): number;
  /**
   * 这个 cid 恢复（paused: false）时通知一次，之后自动注销。返回取消注册的函数。
   * cid 被 forget 时不通知，监听也一并丢掉。
   */
  onResume(cid: string, listener: () => void): () => void;
}

/** 连接层用来更新状态的那一面。 */
export interface FlowControlUpdater {
  setPaused(cid: string, paused: boolean): void;
  forget(cid: string): void;
  forgetAll(): void;
}

/** 只有积压、从不暂停的 FlowControl：没有管理端流控的场合（单元测试、只关心积压的调用方）用。 */
export function backlogOnlyFlow(backlog: () => number): FlowControl {
  return { isPaused: () => false, backlog, onResume: () => () => {} };
}

/** 整个中转端共用的流控对象：backlog 取到管理端的发送积压，暂停状态由连接层按 client_flow 更新。 */
export function createFlowControl(backlog: () => number): FlowControl & FlowControlUpdater {
  const paused = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    isPaused: (cid) => paused.has(cid),
    backlog,
    onResume(cid, listener) {
      let set = listeners.get(cid);
      if (set === undefined) listeners.set(cid, (set = new Set()));
      // 包一层：同一个函数注册两次也各算一次
      const entry = (): void => listener();
      set.add(entry);
      return () => {
        const s = listeners.get(cid);
        if (s === undefined) return;
        s.delete(entry);
        if (s.size === 0) listeners.delete(cid);
      };
    },
    setPaused(cid, value) {
      if (value) {
        paused.add(cid);
        return;
      }
      paused.delete(cid);
      const set = listeners.get(cid);
      listeners.delete(cid);
      // 监听在通知前全部注销：监听里再次暂停、再注册的，等下一次恢复
      for (const l of set ?? []) l();
    },
    forget(cid) {
      paused.delete(cid);
      listeners.delete(cid);
    },
    forgetAll() {
      paused.clear();
      listeners.clear();
    },
  };
}
