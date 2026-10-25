import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { SettingsSnapshot } from "../registry";
import type { ConfirmDialogState, LocationDialogState, RestoreDialogState, SettingsActions, SettingsReadOutcome } from "./settingsTypes";

/**
 * 设置页读取槽与页面数据形状（P4f-5 共用件，FIX-12b 收口）：两个产品 hook
 * （useTraeSettings / useWorkBuddySettings）各返回同一个 SettingsPageData，其中 snapshot 是 registry
 * 判别联合的**合法一支**（trae_cn↔trae、workbuddy↔workbuddy）——页面不再按「哪路有数据」拼装快照，
 * 也不再伪造「只有 productId、没有载荷」的非法快照。
 *
 * 未登记产品不产出数据面：读取门两路全关，页面取 null 并直接渲染 EMPTY_SETTINGS_VIEW（不伪造快照）。
 * 读取槽取旧 TraeSettingsVariant L65-112 的代次 + 可见性守卫：晚到的旧快照不覆盖新值，页面失活不发 IPC。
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
  /** 产品快照：各 hook 按自己的产品构造合法一支（判别字段与载荷同名同值）。 */
  readonly snapshot: SettingsSnapshot;
  readonly actions: SettingsActions;
  readonly location: LocationDialogState | null;
  readonly restore: RestoreDialogState | null;
  readonly confirm: ConfirmDialogState | null;
  readonly busyIds: readonly string[];
}
