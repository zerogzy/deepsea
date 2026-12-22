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
  // 桩（任务 8.1）：暂停状态还没有实现，行为同 backlogOnlyFlow
  return { ...backlogOnlyFlow(backlog), setPaused: () => {}, forget: () => {}, forgetAll: () => {} };
}
