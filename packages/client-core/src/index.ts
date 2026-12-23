// 客户端连接、RPC、订阅和重连补发
export * from './client.ts';
// 流：流式执行、下载、上传（p1b design.md 决策 11）
export type { DownloadHandle, ExecStreamHandle, ExecStreamParams, ExecStreamResult, UploadHandle, UploadOptions } from './streams.ts';
export { isUsableLocalName } from './local-name.ts';
// 子账号 API：登录、换票据、退出、改密码（p2-manager design.md 决策 16）
export * as accountApi from './account-api.ts';
export type { AccountEndpoint, AccountFailure, AccountResult, RefreshGrant, TicketGrant } from './account-api.ts';
export { AccountApiError, accountApiBase } from './account-api.ts';
