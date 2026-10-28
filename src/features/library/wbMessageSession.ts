/**
 * WB 会话消息子链（WB-GAP-1）：打开 / 关闭 / 「加载更早」三条动作与它们的忙碌位。
 *
 * 为什么单独成文件：useWbLibrary 已贴 150 行 hook 预算，再塞分页链必然超标；
 * 而 features/library/components 目录也已贴 25 文件预算，新增文件只能落在 feature 根目录。
 * 本文件只承载消息链（代次票 + 三态 + 分页），零产品判断、零 invoke（命令经 platform/library）。
 *
 * 分页口径（与后端 read_session_messages_page 同源）：offset = 已加载的最近条数，
 * 由后端回执的 message_offset 给出；前端**不自行累加**，避免两处口径漂移。
 * 失败纪律与旧实现一致：打开失败即收起展开（不留「暂无内容」的假空态）；
 * 加载更早失败保留当前窗口，只收忙碌位（不清已读内容）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWorkBuddySessionMessages } from "../../platform/workbuddyAdapter";
import type { WorkBuddySessionMessagesDto } from "../../types/workbuddyLibrary";
import { safeUiErrorMessage } from "../../utils/safeUiError";

/** 读取结果：与既有 hook 一致的 ok/error 双态（失败原因交回调用方提示）。 */
export type WbMessagesOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string };
const READ_OK: WbMessagesOutcome = { ok: true };
const MESSAGES_FAILURE = "消息读取未完成"; // 旧 WB105 前缀逐字，原因由 safeUiError 词表补

/** 消息链状态（进 WorkBuddyLibrarySnapshot 的三项）。 */
export interface WbMessageState {
  readonly openSessionId: string | null;
  readonly messages: WorkBuddySessionMessagesDto | null;
  readonly messagesLoading: boolean;
  readonly loadingOlder: boolean;
}
const IDLE: WbMessageState = { openSessionId: null, messages: null, messagesLoading: false, loadingOlder: false };

export interface WbMessageSession {
  readonly state: WbMessageState;
  readonly open: (sessionId: string) => Promise<WbMessagesOutcome>;
  readonly close: () => void;
  /** 「加载更早」：用回执的 message_offset 作下一页 offset，新页**前置**拼接。 */
  readonly loadOlder: () => Promise<WbMessagesOutcome>;
}

/** uidFilter 一变即整链复位（旧实现同口径：换账号过滤后旧正文不再属于当前视图）。 */
export function useWbMessageSession(uidFilter: string): WbMessageSession {
  const [state, setState] = useState<WbMessageState>(IDLE);
  const ticket = useRef(0);
  const latest = useRef(state);
  latest.current = state; // 渲染期写入：loadOlder 取最新窗口，state 不进依赖

  useEffect(() => {
    ticket.current += 1; // 换代作废在途请求
    setState(IDLE);
  }, [uidFilter]);

  const open = useCallback(async (sessionId: string): Promise<WbMessagesOutcome> => {
    const ticketNow = ++ticket.current;
    setState({ ...IDLE, openSessionId: sessionId, messagesLoading: true });
    try {
      const messages = await fetchWorkBuddySessionMessages(sessionId, uidFilter === "" ? null : uidFilter);
      if (ticketNow === ticket.current) setState((previous) => ({ ...previous, messages }));
      return READ_OK;
    } catch (reason: unknown) {
      // 失败即收起展开（旧 WB104-108 同口径），原因经返回值交回调用方提示。
      if (ticketNow === ticket.current) setState(IDLE);
      return { ok: false, error: `${MESSAGES_FAILURE}——${safeUiErrorMessage(reason, "请稍后重试。")}` };
    } finally {
      if (ticketNow === ticket.current) setState((previous) => ({ ...previous, messagesLoading: false }));
    }
  }, [uidFilter]);

  const close = useCallback(() => {
    ticket.current += 1;
    setState(IDLE);
  }, []);

  const loadOlder = useCallback(async (): Promise<WbMessagesOutcome> => {
    const current = latest.current;
    // 只有「已打开 + 首屏已到 + 后端说还有更早 + 不在加载中」才允许翻页（与查看器出口同一判据）。
    if (current.openSessionId === null || current.messages === null
      || !current.messages.has_more || current.loadingOlder || current.messagesLoading) return READ_OK;
    const ticketNow = ++ticket.current;
    const sessionId = current.openSessionId;
    setState((previous) => ({ ...previous, loadingOlder: true }));
    try {
      const page = await fetchWorkBuddySessionMessages(sessionId, uidFilter === "" ? null : uidFilter,
        current.messages.message_offset);
      // 只有新页到达才前置拼接；失败保留当前窗口，只收忙碌位（不把 messages 清空）。
      if (ticketNow === ticket.current) {
        setState((previous) => (previous.messages === null ? previous : {
          ...previous, loadingOlder: false,
          messages: { ...page, messages: [...page.messages, ...previous.messages.messages] },
        }));
      }
      return READ_OK;
    } catch (reason: unknown) {
      if (ticketNow === ticket.current) setState((previous) => ({ ...previous, loadingOlder: false }));
      return { ok: false, error: `${MESSAGES_FAILURE}——${safeUiErrorMessage(reason, "请稍后重试。")}` };
    }
  }, [uidFilter]);

  return { state, open, close, loadOlder };
}
