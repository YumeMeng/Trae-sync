import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { TraeSettingsSnapshot } from "../traeSettings";
import type { WorkBuddySettingsSnapshot } from "../workbuddySettings";
import type { ConfirmDialogState, LocationDialogState, RestoreDialogState, SettingsActions, SettingsReadOutcome } from "./settingsTypes";

/**
 * 设置页读取槽与页面数据形状（P4f-5 共用件）：两个产品 hook（useTraeSettings / useWorkBuddySettings）
 * 产出同一个 SettingsPageData，页面据此零产品判断地装配。读取槽取旧 TraeSettingsVariant L65-112 的
 * 代次 + 可见性守卫：晚到的旧快照不覆盖新值，页面失活不发 IPC。
 *
 * FIX-7（Standards M-9 核心）：读取失败**保留上次读到的数据**（一次瞬时 IPC 失败不得把设置区清空），
 * 原因经 outcome 返回值交回调用方，由各产品 hook 用 notify.error 如实上屏——失败不再静默。
 */
export function useSlot<T>(active: boolean) {
  const [value, setValue] = useState<T | null>(null);
  const version = useRef(0);
  const live = useRef(active);
  useLayoutEffect(() => { live.current = active; }, [active]);
  const load = useCallback(async (read: () => Promise<T>, failure: string): Promise<SettingsReadOutcome<T>> => {
    if (!live.current) return { ok: true, value: null }; // 页面失活：不发起读取（避免后台 IPC）
    const ticket = ++version.current;
    try {
      const snapshot = await read();
      if (version.current === ticket && live.current) setValue(snapshot);
      return { ok: true, value: snapshot };
    } catch (reason: unknown) {
      return { ok: false, error: safeUiErrorMessage(reason, failure) };
    }
  }, []);
  return [value, load] as const;
}

/** 页面可渲染的设置数据（两产品同形：快照 + 动作 + 弹层状态 + 忙碌动作 id）。 */
export interface SettingsPageData {
  readonly trae: TraeSettingsSnapshot | null;
  readonly workbuddy: WorkBuddySettingsSnapshot | null;
  readonly actions: SettingsActions;
  readonly location: LocationDialogState | null;
  readonly restore: RestoreDialogState | null;
  readonly confirm: ConfirmDialogState | null;
  readonly busyIds: readonly string[];
}
