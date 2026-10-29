/**
 * Promise 看门狗（2026-10-29 AUDIT-STATE）。
 *
 * 审计发现全仓 `Promise.race` / `AbortController` 命中数为 0——前端没有任何超时兜底。
 * 后果：后端命令挂起（IPC 卡死 / 进程异常）时，忙碌位永不复位，页面按钮永久禁用，
 * 用户只能重启工具。本模块提供统一看门狗，超时抛出稳定错误码。
 *
 * 设计要点：
 * - 定时器在 settled（成功/失败/超时）**三种路径都清理**，不泄漏；
 * - 超时用字符串错误码（与既有 safeUiError 词表一致，不引入新错误类型）；
 * - 不取消底层命令（IPC 无取消通道），只让调用方提前收位——命令迟到返回时由
 *   调用方的代次守卫/忙碌位判定丢弃。
 */
export async function withWatchdog<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(timeoutCode), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}
