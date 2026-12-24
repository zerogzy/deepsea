// 后台 API 的请求、响应和路由类型（p2-manager design.md 决策 7）。
//
// - 出错的响应都是 `{error, message, ...}`：error 是给程序判断的英文代码，message 是页面直接显示的中文，对照表只在
//   ERROR_MESSAGES 这一份；页面不自己翻译。
// - 请求体是 JSON（最多 MAX_BODY_BYTES，超过回 413 too_large），解析失败回 400 bad_request。错误响应不回显收到的值。

export const MAX_BODY_BYTES = 1024 * 1024;

/** 已登录的管理员。 */
export interface AdminPrincipal {
  adminId: number;
  username: string;
  /** 这次请求用的会话凭据的 SHA-256（改密码时保留当前会话用）。 */
  sessionHash: string;
}

export interface ApiRequest {
  method: string;
  /** 路径（不含查询串），已按路由匹配。 */
  path: string;
  /** 路由里 `:name` 部分的值（已 decodeURIComponent）。 */
  params: Record<string, string>;
  query: URLSearchParams;
  /** JSON 请求体；没有请求体时为 undefined。 */
  body: unknown;
  /** 需要登录的路由才有。 */
  admin?: AdminPrincipal;
}

export interface ApiResponse {
  status: number;
  /** JSON 响应体。和 text 二选一；都没有时没有响应体。 */
  body?: unknown;
  /** 非 JSON 的响应体（下载 CA 证书）。 */
  text?: { contentType: string; content: string };
  /** 二进制的响应体（下载使用端安装包）。和 body、text 三选一，优先于它们。 */
  bytes?: { contentType: string; content: Buffer };
  /** 额外的响应头（Set-Cookie 等）。 */
  headers?: Record<string, string | string[]>;
}

export type ApiHandler = (req: ApiRequest) => ApiResponse | Promise<ApiResponse>;

export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** 例如 `/admin/api/admins/:id`。 */
  pattern: string;
  /** 默认 true：要登录，没登录回 401。 */
  auth?: boolean;
  handler: ApiHandler;
}

/** 错误代码到中文提示的对照表。各组加自己的代码。 */
export const ERROR_MESSAGES: Record<string, string> = {
  bad_request: '请求格式不对',
  too_large: '请求太大',
  not_found: '没有找到',
  method_not_allowed: '不支持这个操作',
  misdirected: '请求的地址不对',
  bad_origin: '请求来源不对，请从后台页面操作',
  missing_header: '请求缺少后台页面的标记，请从后台页面操作',
  unauthorized: '请先登录',
  bad_credentials: '用户名或密码不对',
  locked: '错误次数太多，账号已暂时锁定，请稍后再试',
  busy: '服务器正忙，请稍后再试',
  bad_username: '用户名不合规：3 到 32 个字符，只能有字母、数字和 _ . -',
  weak_password: '密码不合规：8 到 128 个字符',
  username_taken: '用户名已被占用',
  cannot_delete_self: '不能删除自己',
  last_admin: '不能删除最后一个管理员',
  bad_setting: '设置的值不合规',
  bad_spec: 'VM 的参数不合规：名字 1 到 64 个字符，CPU 至少 1 个，内存至少 1024 MiB，磁盘至少 16 GiB',
  name_taken: '已有同名的 VM',
  no_provider: '这台管理端没有建 VM 的能力',
  destroyed: '这台 VM 已销毁',
  create_failed: '这台 VM 建失败了，只能删除',
  destroying: '这台 VM 正在销毁',
  already_assigned: '这台 VM 已分配，不能改给别人',
  not_ready: '这台 VM 还没就绪',
  no_such_sub_account: '没有这个子账号',
  sub_account_disabled: '这个子账号已停用',
  already_has_vm: '这个子账号已经有一台 VM',
  restart_failed: '重启失败',
  confirm_mismatch: '输入的名字不对，没有执行',
  destroy_failed: '销毁失败，可以重试',
  agent_offline: '这台 VM 的中转端不在线',
  agent_timeout: 'VM 没有回应，请稍后再试',
  bad_agent_result: 'VM 的回应格式不对',
  bad_link: '中转端交回的授权链接不对，没有显示',
  no_link: '没有拿到授权链接，请重新开始授权',
  bad_code: 'code 的格式不对：不能有空格、换行，最长 4096 个字符',
  incomplete_code: 'code 不完整：要整段复制，包括中间的 #',
  code_rejected: 'Claude 没有接受这个 code，请重新开始授权',
  not_started: '没有进行中的授权，请重新开始授权',
  timeout: '授权已超时，请重新开始授权',
  cancelled: '授权已取消',
  sign_in_failed: '授权失败',
  // p3b-vm-access
  image_building: '镜像还在准备，好了才能新建 VM',
  image_failed: '镜像准备失败，到"基础设施"页看原因、重新构建',
  network_not_ready: 'VM 网络还没装好，到"基础设施"页看状态',
  hyperv_unavailable: '这台机器上用不了 Hyper-V',
  up_to_date: '这台 VM 的中转端已经是最新',
  upgrade_in_progress: '这台 VM 正在升级',
  unsupported: '这台 VM 的中转端没有报版本，不能在线升级',
  upgrade_unavailable: '管理端算不出这份代码的中转端版本，升级功能关闭',
  vms_exist: '还有未销毁的 VM，不能改 VM 根目录',
  internal: '服务器内部错误',
};

/** 构造错误响应：{error, message, ...extra}。message 取对照表，没有的用 error 本身。 */
export function apiError(status: number, error: string, extra: Record<string, unknown> = {}): ApiResponse {
  return { status, body: { ...extra, error, message: ERROR_MESSAGES[error] ?? error } };
}
