import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkBuddyBackupChainDto } from "../../../types/workbuddyBackup";
import type { WorkBuddyAutoCheckinStatusDto } from "../../../platform/workbuddyAdapter";
import type { WorkBuddyCheckinParticipationDto } from "../../../types/product";
import { fetchWorkBuddyBackupChain } from "../../../platform/settings";
import { notify } from "../../../platform/notify";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { SettingsSnapshotOf } from "../registry";
import type { SettingsPageData } from "./useSettings";
import {
  createWbBackup, deleteWbBackups, participateAllWb, readWbAuto, restoreWbBackup,
  saveWbAuto, toggleWbAccount, wbCreateConfirmText, wbDeleteConfirmText,
} from "./settingsActionsWb";
import type { ConfirmDialogState, SettingsActions, SettingsReadOutcome } from "./settingsTypes";

/**
 * WB 设置页读取与动作 hook（P4f-5）：自动签到两路（status + 参与集，旧
 * WorkBuddyAutoCheckinSettings L24-31）+ 备份链（旧 WorkBuddyBackupSection L31-45）。
 * 读取门禁取 TRAE 口径——**旧 WB 是挂载即读，本票改为可见才读**（有意行为变更，见 KNOWN-ISSUES K-11）。
 * 四个备份动作、逐账号参与与批量参与均经 settingsActionsWb（命令经 platform/settings）。
 *
 * FIX-7（Standards M-9）：两路读取失败不再伪装成「没有」——失败路保留上次读到的数据（不清成
 * null/[]），并把原因经 notify.error 如实上屏；备份链失败仍走既有 loadError 错误卡 + 重试入口。
 */
const READ_FAILURE_CHAIN = "备份链暂时不可读取，请稍后重试。";
const PREFIX = "WorkBuddy";

export function useWorkBuddySettings(active: boolean): SettingsPageData {
  const [auto, setAuto] = useState<WorkBuddyAutoCheckinStatusDto | null>(null);
  const [participation, setParticipation] = useState<readonly WorkBuddyCheckinParticipationDto[]>([]);
  const [chain, setChain] = useState<WorkBuddyBackupChainDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedStamps, setSelectedStamps] = useState<readonly number[]>([]);
  const [busyAuto, setBusyAuto] = useState(false);
  const [busyBackup, setBusyBackup] = useState(false);
  const [restoreStamp, setRestoreStamp] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<ConfirmDialogState | null>(null);
  // 自动签到两路的读取代次：晚到的旧响应不覆盖新值（与 TRAE 槽同法）。
  const generation = useRef(0);
  // 上次读到的两路值：单路失败时沿用（不清空，FIX-7「失败不伪装成没有」）。
  const previous = useRef<{
    status: WorkBuddyAutoCheckinStatusDto | null;
    participation: readonly WorkBuddyCheckinParticipationDto[];
  }>({ status: null, participation: [] });
  const loadAuto = useCallback(async (): Promise<SettingsReadOutcome<unknown>> => {
    const ticket = ++generation.current;
    const next = await readWbAuto(previous.current);
    previous.current = { status: next.status, participation: next.participation };
    if (ticket === generation.current) { setAuto(next.status); setParticipation(next.participation); }
    // 失败路已在 readWbAuto 内保留上次值：此处只把原因上屏，绝不报成成功。
    for (const error of next.errors) notify.error(`${PREFIX}：${error}`);
    return next.errors.length === 0
      ? { ok: true, value: null }
      : { ok: false, error: next.errors.join("；") };
  }, []);
  const loadChain = useCallback(async (): Promise<SettingsReadOutcome<unknown>> => {
    setLoading(true);
    try {
      const next = await fetchWorkBuddyBackupChain();
      setChain(next);
      setLoadError(null);
      return { ok: true, value: null };
    } catch (reason: unknown) {
      // 读失败保留上次链（不清空），原因进 loadError 错误卡（带重试入口）。
      const message = safeUiErrorMessage(reason, READ_FAILURE_CHAIN);
      setLoadError(message);
      return { ok: false, error: message };
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void loadAuto();
    void loadChain();
  }, [active, loadAuto, loadChain]);
  // 动作路径的刷新：读失败原样抛回，保存类动作的 try/catch 据此仍报失败（不报成成功）。
  const requireRead = async (outcome: Promise<SettingsReadOutcome<unknown>>): Promise<SettingsReadOutcome<unknown>> => {
    const result = await outcome;
    if (!result.ok) throw new Error(result.error);
    return result;
  };
  const io = { reloadAuto: () => requireRead(loadAuto()), reloadChain: () => requireRead(loadChain()) };
  const pending = participation.filter((account) => !account.enabled).map((account) => account.profile_id);
  /** 备份动作收尾：成功才清多选与恢复目标（失败保留现场供重试）。 */
  const runBackup = (run: () => Promise<boolean>) => {
    setBusyBackup(true);
    void run().then((done) => {
      if (done) { setSelectedStamps([]); setRestoreStamp(null); }
    }).finally(() => setBusyBackup(false));
  };
  const actions: SettingsActions = {
    toggleAuto: (enabled) => {
      setBusyAuto(true);
      void saveWbAuto(enabled, auto?.daily_time_hhmm ?? "09:30", io).finally(() => setBusyAuto(false));
    },
    changeTime: (time) => {
      setBusyAuto(true);
      void saveWbAuto(auto?.enabled === true, time, io).finally(() => setBusyAuto(false));
    },
    toggleParticipation: (profileId, enabled) => {
      setBusyAuto(true);
      void toggleWbAccount(profileId, enabled, io).finally(() => setBusyAuto(false));
    },
    participateAll: () => {
      if (pending.length === 0 || busyAuto) return;
      setBusyAuto(true);
      void participateAllWb(pending, io).finally(() => setBusyAuto(false));
    },
    createBackup: () => setConfirm({
      ...wbCreateConfirmText(), busy: busyBackup,
      onCancel: () => { if (!busyBackup) setConfirm(null); },
      onConfirm: () => { setConfirm(null); runBackup(() => createWbBackup(io)); },
    }),
    startRestore: (stamp) => setRestoreStamp(stamp),
    toggleSelect: (stamp, selected) => setSelectedStamps((current) => (selected
      ? current.includes(stamp) ? current : [...current, stamp]
      : current.filter((item) => item !== stamp))),
    deleteSelected: () => {
      if (selectedStamps.length === 0) return;
      setConfirm({
        ...wbDeleteConfirmText(selectedStamps.length), busy: busyBackup,
        onCancel: () => { if (!busyBackup) setConfirm(null); },
        onConfirm: () => { setConfirm(null); runBackup(() => deleteWbBackups(selectedStamps, true, io)); }, // 确认层「确认」分支：confirmed=true 显式给后端
      });
    },
    openLocation: () => undefined, // WB 固定 storage_root/workbuddy-backups（无位置变更能力）
    toggleCredentials: () => undefined, // WB 固定含凭据（P19 决策 1）
    changeRetention: () => undefined, // WB 滚动单份在 create 内（无保留设置）
    retry: () => { void loadChain(); },
  };
  // FIX-12b：按产品构造判别联合的合法一支（productId 与载荷键同名同值），不再由页面拼装。
  const snapshot: SettingsSnapshotOf<"workbuddy"> = {
    productId: "workbuddy",
    workbuddy: {
      autoCheckin: auto, participation, backupChain: chain, backupLoading: loading,
      backupLoadError: loadError, selectedStamps, busy: { autoCheckin: busyAuto, backup: busyBackup },
    },
  };
  return {
    snapshot, actions, location: null, confirm, busyIds: [],
    restore: restoreStamp === null ? null : {
      stamp: restoreStamp, busy: busyBackup,
      onCancel: () => { if (!busyBackup) setRestoreStamp(null); },
      // 旧 WB 确认即关弹层（旧 WB L70 setRestoreTarget(null) 先于执行）；TRAE 才是弹层留到完成。
      onConfirm: () => { setRestoreStamp(null); runBackup(() => restoreWbBackup(restoreStamp, io)); },
    },
  };
}
