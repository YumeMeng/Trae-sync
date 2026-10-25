import { useEffect, useState } from "react";
import type { AutoCheckinStatusDto } from "../../../types/account_switch";
import type { BackupRetentionDto, MasterBackupChainDto } from "../../../types/masterLibrary";
import {
  readAutoCheckinStatus, readBackupRetention, readMasterBackupChain,
} from "../../../platform/settings";
import { notify } from "../../../platform/notify";
import type { SettingsSnapshotOf } from "../registry";
import { useSlot, type SettingsPageData } from "./useSettings";
import {
  changeTraeLocation, createTraeBackup, restoreTraeBackup, saveTraeAuto, saveTraeRetention,
} from "./settingsActionsTrae";
import type { LocationDialogState, SettingsActions, SettingsReadOutcome } from "./settingsTypes";

/**
 * TRAE 设置页读取与动作 hook（P4f-5）：自动签到 / 备份链 / 保留三路独立读取（逐路代次守卫，旧
 * TraeSettingsVariant L84-131）+ 五条动作（旧 L136-258，命令经 platform/settings）。
 * 本层只管忙碌位、弹层开关与刷新时机。
 *
 * FIX-7（Standards M-9）：三路读取失败**不再 `.catch(() => undefined)` 静默**——失败保留上次读到的
 * 数据（不清空，不伪装成「尚未读到」），并 notify.error 如实报因；动作路径的刷新失败原样抛回，
 * 保存成功但重读失败时仍报「保存失败」，绝不把读失败报成成功。
 */
const READ_FAILURE = {
  auto: "自动签到设置暂时不可读取，请稍后重试。",
  retention: "备份清理设置暂时不可读取，请稍后重试。",
  chain: "备份链暂时不可读取，请稍后重试。",
} as const;
const PREFIX = "TRAE";

/** 读取失败上屏（成功路径零输出）。 */
const announce = (outcome: SettingsReadOutcome<unknown>, fallback: string): void => {
  if (!outcome.ok) notify.error(`${PREFIX}：${outcome.error || fallback}`);
};

export function useTraeSettings(active: boolean): SettingsPageData {
  const [auto, loadAuto] = useSlot<AutoCheckinStatusDto>(active);
  // 链槽允许 null 值：读取失败保留上次值（首次失败即 null → 可插拔降级，与「尚未读到」同形但已上屏报因）。
  const [chain, loadChain] = useSlot<MasterBackupChainDto | null>(active);
  const [retention, loadRetention] = useSlot<BackupRetentionDto>(active);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [busyAuto, setBusyAuto] = useState(false);
  const [busyCreate, setBusyCreate] = useState(false);
  const [busyRetention, setBusyRetention] = useState(false);
  const [restoreStamp, setRestoreStamp] = useState<number | null>(null);
  const [busyRestore, setBusyRestore] = useState(false);
  const [location, setLocation] = useState<LocationDialogState | null>(null);
  // 三路各读一次（旧实现：保留独立一效、签到与链同效）；页面失活即不发起。
  useEffect(() => {
    if (!active) return;
    void loadRetention(readBackupRetention, READ_FAILURE.retention)
      .then((outcome) => announce(outcome, READ_FAILURE.retention));
  }, [active, loadRetention]);
  useEffect(() => {
    if (!active) return;
    void loadAuto(readAutoCheckinStatus, READ_FAILURE.auto)
      .then((outcome) => announce(outcome, READ_FAILURE.auto));
    void loadChain(readMasterBackupChain, READ_FAILURE.chain)
      .then((outcome) => announce(outcome, READ_FAILURE.chain));
  }, [active, loadAuto, loadChain]);
  /** 动作后的刷新：读失败原样抛回，保存类动作的 try/catch 据此仍报「保存失败」（不报成成功）。 */
  const requireRead = async <T,>(outcome: Promise<SettingsReadOutcome<T>>): Promise<SettingsReadOutcome<T>> => {
    const result = await outcome;
    if (!result.ok) throw new Error(result.error);
    return result;
  };
  const io = {
    reloadAuto: () => requireRead(loadAuto(readAutoCheckinStatus, READ_FAILURE.auto)),
    reloadChain: () => requireRead(loadChain(readMasterBackupChain, READ_FAILURE.chain)),
    reloadRetention: () => requireRead(loadRetention(readBackupRetention, READ_FAILURE.retention)),
  };
  const actions: SettingsActions = {
    toggleAuto: (enabled) => {
      setBusyAuto(true);
      void saveTraeAuto(enabled, auto?.daily_time_hhmm ?? "", io).finally(() => setBusyAuto(false));
    },
    changeTime: (time) => {
      setBusyAuto(true);
      void saveTraeAuto(auto?.enabled === true, time, io).finally(() => setBusyAuto(false));
    },
    toggleParticipation: () => undefined, // TRAE 逐账号参与开关在账号详情页（设置页无该清单）
    participateAll: () => undefined,
    createBackup: () => {
      setBusyCreate(true);
      void createTraeBackup(includeCredentials, io).finally(() => setBusyCreate(false));
    },
    startRestore: (stamp) => setRestoreStamp(stamp),
    toggleSelect: () => undefined, // TRAE 无链上多选删除（delete_master_backups 前端零引用）
    deleteSelected: () => undefined,
    openLocation: () => setLocation({
      value: { targetDir: "", migrateExisting: true }, busy: false,
      onChange: (value) => setLocation((current) => (current === null ? null : { ...current, value })),
      onCancel: () => setLocation(null),
      onConfirm: (intent) => {
        setLocation((current) => (current === null ? null : { ...current, busy: true }));
        void changeTraeLocation(intent, io).then((done) => {
          setLocation((current) => (done || current === null ? null : { ...current, busy: false }));
        });
      },
    }),
    toggleCredentials: setIncludeCredentials,
    changeRetention: (enabled) => {
      if (retention === null || busyRetention) return;
      setBusyRetention(true);
      void saveTraeRetention(enabled, retention.keep, io).finally(() => setBusyRetention(false));
    },
    retry: () => { void loadChain(readMasterBackupChain, READ_FAILURE.chain).then((outcome) => announce(outcome, READ_FAILURE.chain)); },
  };
  // 忙碌动作 id：创建按钮据此改词「备份中…」，保留下拉据此禁用（旧 L338/L414 两个独立 busy）。
  const busyIds = [
    ...(busyCreate ? ["master-backup-create"] : []),
    ...(busyRetention ? ["backup-retention-enabled-select"] : []),
  ];
  // FIX-12b：按产品构造判别联合的合法一支（productId 与载荷键同名同值），不再由页面拼装。
  const snapshot: SettingsSnapshotOf<"trae_cn"> = {
    productId: "trae_cn",
    trae: {
      autoCheckin: auto, backupChain: chain, retention, includeCredentials,
      busy: { autoCheckin: busyAuto, backupCreate: busyCreate, location: location?.busy === true, restore: busyRestore },
    },
  };
  return {
    snapshot, actions, location, confirm: null, busyIds,
    restore: restoreStamp === null ? null : {
      stamp: restoreStamp, busy: busyRestore,
      onCancel: () => { if (!busyRestore) setRestoreStamp(null); },
      onConfirm: () => {
        setBusyRestore(true);
        void restoreTraeBackup(restoreStamp, io)
          .then((done) => { if (done) setRestoreStamp(null); })
          .finally(() => setBusyRestore(false));
      },
    },
  };
}
