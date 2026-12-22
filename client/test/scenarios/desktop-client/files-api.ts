// 第 13 组「上传文件」「下载文件」在主进程里、集成层要测的两个函数（tasks 13.1，13.0 的 S3、S5），由写场景测试的子代理提出、
// 主代理确认。原来写在 main.js 的 app:saveTemp、files:downloadDir 里；实现时挪进 client/src/main/files.ts。
// 实现之前 tsc 也要能过，所以经 filesApi() 动态加载，按 FilesApi 调用；实现之后导出的签名应与这里一致。
//
// - saveTemp         粘贴内容（没有本地路径）存成临时文件：root 是本次运行的临时目录，在它下面新建一个子目录写进去，
//                    返回文件路径（调用方再登记进上传白名单）。name 来自渲染层，含 `..`、`/`、`\` 等时也只能写在 root 里；
// - downloadDirInto  把 VM 上的文件夹下载到本地 localParent 下（保存框选的文件夹），本地名字取 VM 上文件夹本身的名字，
//                    已有同名时加序号；文件夹本身或里面任何一项的名字在本机不能用时抛 UnusableLocalNameError，
//                    一个文件也不写（13.0 的 S5：原来 files:downloadDir 没检查文件夹本身的名字）。
// 单个文件的下载直接用 AgentRemote.download（名字不能用时抛 UnusableLocalNameError，不写文件）。
import type { AgentRemote } from '../../../src/main/agent-remote.ts';

export interface FilesApi {
  saveTemp(root: string, name: string, data: Uint8Array): Promise<{ path: string }>;
  downloadDirInto(r: AgentRemote, remoteDir: string, localParent: string): Promise<{ localPath: string; files: number; bytes: number }>;
}

const MODULE = new URL('../../../src/main/files.ts', import.meta.url).href;

/** 加载 files.ts（还没实现时这里抛"找不到模块"）。 */
export async function filesApi(): Promise<FilesApi> {
  return (await import(/* @vite-ignore */ MODULE)) as FilesApi;
}
