/**
 * 库页「已知前后端文案不一致」登记表（FIX-COPYSYNC 新增，原 DIFF-1 #41；与 environment/config.ts 的
 * ENV_KNOWN_COPY_MISMATCHES 同族——库页此前没有这份清单，故新增）。
 *
 * 只登记、不参与渲染：登记项用于让「同一根因（P17-A3 退役自动备份/链式保留）导致的文案滞后」可追溯，
 * 避免下次又靠记忆找。auditLine = 审计文档 .scratch/cmdr/DIFF-1.md 记的行号；line = config.ts 当前行号。
 *
 * ① mergeAutoBackup / cnMergeAutoBackup（原 DIFF-1 #41，**本票已修**）：两句原写「合并前会自动备份」
 *    「归并前会自动备份」，但后端 P17-A3 已退役归并自动备份——library_archive.rs L3054-3055 明确
 *    backup_path「字段保留为前端契约兼容，恒空串」，CN 归并同（LA L1499-1502 原 backing_up 阶段与
 *    backup_path 一并退役）。现文案改为如实描述（明写「不会自动创建备份」）。
 * ② mergeBackingUpStage（登记未改）：CN 归并进度阶段文案表仍留 backing_up →「正在备份数据…」
 *    映射（components/useMergeActions.ts L45），但后端归并从不发该阶段（LA L4257 单测断言首个
 *    阶段即 "mapping"），属**不可达映射**而非用户可见谎报；保留以对齐后端 DTO 的联合类型。
 * ③ mergeAutoBackupOutsideScope（同根因，**超出本票改动边界**，只登记待办）：共享错误词表
 *    src/utils/safeUiError.ts L645 的 trae_cn_merge_client_running 仍写「（归并前会自动备份）」；
 *    用户指南 docs/GUIDE.md L236「合并前会自动备份」、L185 清理句（后者已在
 *    ENV_KNOWN_COPY_MISMATCHES ②登记）。两者属同一批滞后文案，须由后续票改。
 */

/** 库页文案与后端行为不一致的登记表（键名 = 具体文案键；status 说明当前处置）。 */
export const LIBRARY_KNOWN_COPY_MISMATCHES = {
  mergeAutoBackup: { textKeys: ["mergeBody"], auditLine: 218, line: 223, status: "fixed-in-FIX-COPYSYNC" },
  cnMergeAutoBackup: { textKeys: ["cnMergeBody"], auditLine: 220, line: 225, status: "fixed-in-FIX-COPYSYNC" },
  mergeBackingUpStage: { textKey: "stageBackingUp", auditLine: 236, line: 239, status: "dead-mapping" },
  mergeAutoBackupOutsideScope: {
    locations: ["src/utils/safeUiError.ts:645", "docs/GUIDE.md:236"],
    status: "pending-outside-ticket-scope",
  },
} as const;
