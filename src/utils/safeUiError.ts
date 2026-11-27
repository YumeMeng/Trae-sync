// 前端只显示稳定、可执行的错误提示，不把 Tauri/Rust 底层错误正文交给用户界面。

// ===== P1-4：WorkBuddy 存储根未初始化（审计 WB-AUDIT-A 附注 b）=====
// 生产目录库启动失败时 lib.rs 的 storage_root 为空，**全部** WB 命令都会报
// workbuddy_storage_unavailable。前端此前只显示通用错误卡，用户不知道去哪修。
// 文案与修复入口已核实（详见 .scratch/cmdr/P1-4-report.md）：
//   · 设置页**没有**「存储」分区，且测试已锁「不把存储根伪装成日常设置」；
//   · migrate_storage_root_command 仍被 Gate L 禁用（lib.rs:957-968）；
//   · 启动失败的四类真实成因：其它实例占用租约 / 目录库状态不完整 / 密钥解封失败 /
//     目录库写入协议不受支持。因此指引指向「关掉其它实例后重启 + 人工修复数据目录」，
//     并如实说明应用内暂无初始化/迁移入口，而不是编造一个不存在的设置入口。
export const STORAGE_UNAVAILABLE_TITLE = "存储根未初始化";
/** 稳定人话（safeUiErrorMessage 映射值；同时作为页面判定「本错误」的锚文本）。 */
export const STORAGE_UNAVAILABLE_MESSAGE =
  "存储根未初始化：本机数据目录没有完成启动校验，WorkBuddy 相关功能全部暂不可用。";
/** 可执行指引（safeUiRecommendedAction 映射值 + 状态块正文）。 */
export const STORAGE_UNAVAILABLE_ACTION =
  "先关闭其它正在运行的本应用实例并重启；仍失败说明数据目录本身需要人工修复（位于 %LOCALAPPDATA%\\Trae Sync）。应用内暂未提供存储根的初始化或迁移入口：设置页的「备份」区可查看备份位置，TRAE 下展开「查看恢复步骤」按步骤人工恢复，或升级到较新版本再试。";

const KNOWN_ERROR_MESSAGES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /checkin_http_disabled/i,
    "真实签到当前未启用；历史扫描和账号切换仍可正常使用。",
  ],
  [
    /login_real_mode_required/i,
    "当前运行模式不支持账号登录。",
  ],
  [
    /login_begin_failed|login_join_failed/i,
    "登录会话创建失败，请重新发起登录。",
  ],
  [
    /login_not_started/i,
    "没有进行中的登录，请先点击添加账号。",
  ],
  [
    /login_callback_invalid/i,
    "浏览器登录回调无效，请重新发起登录。",
  ],
  [
    /login_exchange_failed/i,
    "登录凭证换取失败（服务端拒绝）；详细原因已记录在当前产品的数据目录中，可重新发起登录再试一次。",
  ],
  [
    /login_exchange_device_limit/i,
    "该账号在服务端的登录设备数量已达上限，登录暂时被拒；可打开该账号的详情页，在「登录设备」中退出不用的设备后重试。",
  ],
  [
    /login_token_invalid/i,
    "服务端返回的登录凭证无效，请重新登录。",
  ],
  [
    /login_storage_failed/i,
    "登录信息保存失败，请重试。",
  ],
  [
    /login_cancelled/i,
    "登录已取消；若浏览器已关闭或未完成授权，可重新发起登录。",
  ],
  [
    /checkin_storage_unavailable/i,
    "本机登录存储不可用，请检查磁盘后重试。",
  ],
  [
    /checkin_already_running/i,
    "签到正在进行中，请等待当前批次完成后再操作。",
  ],
  [
    /device_too_new/i,
    "设备刚创建，服务端需要几分钟建立信任，请稍等后重试签到。",
  ],
  [
    /credential_refresh_failed/i,
    "登录凭据已过期或不可用，无法自动续期；请重新登录该账号以更新凭据。",
  ],
  [
    /credential_refresh_busy/i,
    "当前已有签到或凭据维护在进行，请稍后重试。",
  ],
  [
    /credential_maintenance_state_unavailable/i,
    "凭据维护状态暂时不可读取，本次未发起自动刷新；请检查本地存储后重试。",
  ],
  // ===== P19.2⑤ WorkBuddy 余额诊断（be dbd46a0 契约）：balance_error 稳定码 =====
  //（必须位于下方 /auth_mismatch/ 通用通配之前，专码优先命中）
  // 2026-10-28 真机：服务端对**无 User-Agent** 的余额请求返回 403
  // {"code":10085,"msg":"请求不合法"}——这不是凭据失效，旧文案会误导用户去
  // 重新登录。请求侧已补 UA；此处给一条不指错方向的人话兜底。
  [
    /workbuddy_balance_rejected:api_10085/i,
    "余额请求被服务端风控拒绝（请求特征不合法），请升级到最新版本后重试；这不是账号凭据问题，无需重新登录。",
  ],
  [
    /workbuddy_balance_auth_mismatch/i,
    "登录凭据已失效，请重新捕获该账号（客户端重新登录后「保存当前登录账号」或重新添加）。",
  ],
  [
    /binding_mismatch|auth_mismatch/i,
    "账号绑定信息与本机登录凭据不一致，请重新登录该账号。",
  ],
  [
    /credential_missing|credential_unavailable|credential_invalid/i,
    "本机登录凭据不可用，请重新登录该账号。",
  ],
  [
    /business_9074/i,
    "设备身份未获服务端信任（9074）；若刚登录或刚重置设备请稍等几分钟再试，否则请在账号详情重置签到设备。",
  ],
  [
    /business_9095/i,
    "该设备今日名额已用（9095），请明日再试。",
  ],
  [
    /remint_failed/i,
    "重置设备失败（网络或服务端异常），请在账号详情重试后重新签到。",
  ],
  [
    /display_name_invalid/i,
    "备注名过长，请控制在 64 字符以内。",
  ],
  [
    /mobile_format_invalid/i,
    "手机号格式不正确：请输入 11 位大陆手机号（1 开头）。",
  ],
  [
    /mobile_masked_mismatch/i,
    "手机号与该账号的服务端记录不一致（首尾号段不匹配），请核对后重新输入。",
  ],
  [
    /mobile_save_failed/i,
    "手机号保存失败，请稍后重试。",
  ],
  [
    /checkin_registry_invalid/i,
    "账号注册表不可读取，请重启应用后重试；若持续出现请保留数据目录后反馈。",
  ],
  [
    /checkin_profile_empty|checkin_profile_invalid/i,
    "请选择至少一个可用账号档案后再签到。",
  ],
  [
    /checkin_cancelled/i,
    "签到批次已取消，尚未开始的账号不会继续执行。",
  ],
  [
    /account_profile_store_busy/i,
    "另一实例正在更新账号档案，请稍后重试。",
  ],
  [
    /account_fingerprint_salt_unavailable/i,
    "账号安全摘要暂不可用，请检查本地存储权限后重试。",
  ],
  [
    /account_profile_store_salt_mismatch/i,
    "账号档案与当前安装不匹配，已停止读取；请保留现有档案后重试。",
  ],
  [
    /account_profile_store_salt_binding_required/i,
    "账号档案需要在当前安装中重新绑定，现有记录未被覆盖。",
  ],
  [
    /account_profile_store_invalid|account_profile_store_path_invalid|account_fingerprint_salt_invalid/i,
    "账号档案校验失败，已停止读取；请保留现有档案后重试。",
  ],
  [
    /catalog_write_protocol_upgrade_required|不支持的写入协议/i,
    "当前目录库采用了此版本不支持的写入协议，未写入新的历史或修改目录库。",
  ],
  [
    /catalog.?unavailable|目录库不可读|目录库运行材料不可用/i,
    "目录库不可读，请重新扫描。",
  ],
  [
    /not_authorized|未授权扫描|后端未持有显式用户授权/i,
    "当前读取授权已失效，请重新授权。",
  ],
  [
    /authorization_mismatch|授权不匹配|授权范围不一致/i,
    "读取授权与当前数据位置不一致，请重新授权。",
  ],
  [
    /account_evidence_changed|账号证据.*变化|账号指纹漂移/i,
    "当前账号信息已变化，请重新检测后再读取。",
  ],
  [
    /data_location_changed|数据位置.*变化|位置.*发生变化/i,
    "TRAE 数据位置已变化，请重新授权后再读取。",
  ],
  [
    /data_location_unavailable|APPDATA (?:未设置|必须|不可用)|TRAE 默认(?:根目录|数据库)|TRAE 数据位置身份捕获失败/i,
    "TRAE 数据位置暂不可用，请重新授权后再读取。",
  ],
  [
    /process_running|TRAE.*运行中|TRAE 正在运行/i,
    "TRAE 正在运行，请关闭后重试。",
  ],
  [
    /process_state_unknown|process_target_ambiguous|wrong_target_process/i,
    "无法确认 TRAE 的运行状态，本次操作已停止以保护数据；请关闭相关客户端后重试。",
  ],
  [
    /storage_root_unavailable|存储根.*不可用|恢复区.*不可用/i,
    "本地存储暂不可用，请检查磁盘后重试。",
  ],
  [
    /account_evidence_unavailable|账号证据.*不可用|账号证据不足/i,
    "当前账号证据不可用，请重新检测账号。",
  ],
  [
    /schema_incompatible|schema.*不兼容/i,
    "数据结构不兼容，无法完成读取。",
  ],
  [
    /gate_not_qualified|能力.*未开放|写入能力未开放/i,
    "当前能力仍保持只读，相关操作暂不可用。",
  ],
  [
    /another_operation_running|operation_lease_busy|operation_lease_unavailable|操作正在进行/i,
    "同一数据目录的另一个写入操作正在进行，请稍后重试。",
  ],
  [
    /manual_recovery_required/i,
    "当前操作需要人工恢复。",
  ],
  [
    /verification_inconclusive/i,
    "写入后验证未能形成可证明结论。",
  ],
  [
    /evidence_drift/i,
    "提交后目标证据发生变化，结果需要重新核对。",
  ],
  [
    /plan_expired/i,
    "同步计划已失效，目标或账号证据发生变化。",
  ],
  [
    /operation_failed/i,
    "操作在写入前失败，目标未应用本次变更。",
  ],
  [
    /operation_record_invalid/i,
    "操作记录不可用，不能把它当作空记录处理。",
  ],
  [
    /plan_unavailable|没有可执行的同步计划/i,
    "没有可用的同步计划，请重新核对范围后生成。",
  ],
  [
    /master_backup_running/i,
    "主库正在运行，请先关闭 TRAE 再创建备份（与切号同纪律）。",
  ],
  [
    /master_backup_failed/i,
    "主库数据备份未完成，原数据未受影响；请稍后重试。",
  ],
  // ===== P11-4 备份位置可选 + 凭据内容备份 =====
  [
    /backup_dir_invalid/i,
    "备份目录不可用：请输入一个本机可访问的完整目录路径。",
  ],
  [
    /backup_dir_unavailable/i,
    "备份目录无法创建，请检查磁盘与权限后重试。",
  ],
  [
    /backup_dir_conflicts_checkin/i,
    "备份目录不能放在账号签到材料目录内，请换一个位置。",
  ],
  [
    /master_backup_credentials_failed|master_backup_credentials_exists/i,
    "账号凭据备份未完成，主数据备份不受影响；请稍后重试。",
  ],
  [
    /master_backup_migrate_failed|master_backup_migrate_join_failed/i,
    "备份迁移未完成，原位置备份保持不变；请稍后重试。",
  ],
  [
    /backup_retention_invalid/i,
    "备份清理设置读取失败（配置文件可能损坏），已停止自动清理；请保留数据目录后反馈。",
  ],
  [
    /backup_retention_save_failed/i,
    "备份清理设置保存失败，现有设置保持不变；请稍后重试。",
  ],
  [
    /backup_retention_join_failed/i,
    "备份清理设置未能读取或保存，请稍后重试。",
  ],
  // ===== P17-A2 从备份还原主库 =====
  [
    /master_restore_running/i,
    "TRAE 正在运行且无法自动关闭，请手动关闭后重试还原。",
  ],
  [
    /master_restore_close_failed/i,
    "TRAE 自动关闭未成功，主库数据未被改动；请手动关闭 TRAE 后重试。",
  ],
  [
    /master_restore_backup_missing/i,
    "所选备份不存在或已不在备份目录内，请刷新备份列表后重试。",
  ],
  [
    /master_restore_backup_invalid/i,
    "备份校验未通过（文件损坏或与当前账号密钥不符），主库数据未被改动。",
  ],
  [
    /master_restore_failed/i,
    "主库还原未完成，请稍后重试；若反复失败请保留备份目录并反馈。",
  ],
  [
    /master_restore_relaunch_failed/i,
    "主库已还原，但 TRAE 自动启动失败；请手动打开 TRAE。",
  ],
  [
    /master_restore_join_failed/i,
    "主库还原未能执行，请稍后重试。",
  ],
  [
    /master_delete_running/i,
    "主库正在运行，真实删除需先关闭 TRAE（删除前会自动创建备份）。",
  ],
  [
    /master_archive_no_data/i,
    "主库还没有对话数据，无法执行该操作。",
  ],
  [
    /master_archive_open_failed/i,
    "主库对话库暂时无法打开，请稍后重试。",
  ],
  [
    /master_archive_unsupported/i,
    "当前主库版本不支持会话归档，请升级 TRAE 后重试。",
  ],
  [
    /master_archive_write_failed/i,
    "会话操作在提交前失败，数据库未提交修改；请稍后重试。",
  ],
  [
    /master_archive_commit_outcome_unknown/i,
    "会话操作的提交结果无法确认。请保留当前草稿和数据备份，检查数据库状态后再决定下一步，不要直接重试。",
  ],
  [
    /master_archive_committed_needs_attention/i,
    "会话操作已提交，但写后校验未通过。请保留数据备份，不要重复应用；检查数据库状态后再继续。",
  ],
  [
    /master_archive_backup_failed/i,
    "操作前的自动备份未完成，已取消本次操作；请稍后重试。",
  ],
  [
    /master_archive_busy/i,
    "主库正在生成回复，归档设置需等它完成；稍后重试即可。",
  ],
  [
    /master_archive_close_failed/i,
    "主库实例未能关闭，归档设置尚未写入；请关闭 TRAE 后重试。",
  ],
  [
    /master_archive_conflict/i,
    "同一会话同时出现在归档和恢复设置中，请调整后再应用。",
  ],
  [
    /master_archive_join_failed/i,
    "归档设置提交未完成，草稿仍保留；请稍后重试。",
  ],
  [
    /master_merge_running/i,
    "主库正在运行，合并分组需先关闭 TRAE（合并前会自动创建备份）。",
  ],
  [
    /master_merge_invalid/i,
    "分组选择已失效（分组可能已被移动或删除），请刷新列表后重试。",
  ],
  [
    /library_not_found/i,
    "未找到该对话库。",
  ],
  [
    /master_incorporate_busy/i,
    "主库正在生成回复，归入需等它完成；稍后重试即可。",
  ],
  [
    /incorporate_nothing_to_do/i,
    "主库内没有待归入的其他账号记录，无需操作。",
  ],
  [
    /incorporate_no_current_account/i,
    "当前账号信息不可用，请先在环境页确认账号后再归入。",
  ],
  [
    /master_incorporate_close_failed/i,
    "主库窗口未能关闭，本次未做任何修改；请手动关闭后重试。",
  ],
  [
    /master_incorporate_read_failed/i,
    "主库对话库暂时无法读取，请稍后重试。",
  ],
  [
    /master_incorporate_conflict/i,
    "存在同名项目的记录冲突，已停止归入以保护数据；请先在主库详情的对话列表中合并同名分组后再试。",
  ],
  [
    /master_incorporate_committed_needs_attention/i,
    "记录已归入主库，但写后校验未通过。请保留操作前备份，不要重复归入；检查主库后再继续。",
  ],
  [
    /master_incorporate_commit_outcome_unknown/i,
    "记录归入主库的提交结果无法确认。请保留操作前备份并检查主库状态，不要重复归入。",
  ],
  [
    /master_incorporate_join_failed/i,
    "归入操作未能完成，请稍后重试。",
  ],
  // ===== P5-5 清理空项目（体检诊断口径的空壳行，破坏性 + 自动备份）=====
  [
    /cleanup_master_busy/i,
    "主库正在生成回复，清理需等它完成；稍后重试即可。",
  ],
  [
    /cleanup_master_nothing_to_do/i,
    "没有可清理的空项目记录，无需操作。",
  ],
  [
    /cleanup_master_no_current_account/i,
    "当前账号信息不可用，请先在环境页确认账号后再清理。",
  ],
  [
    /cleanup_master_close_failed/i,
    "主库窗口未能关闭，本次未做任何修改；请手动关闭后重试。",
  ],
  [
    /cleanup_master_read_failed/i,
    "主库对话库暂时无法读取，请稍后重试。",
  ],
  [
    /cleanup_master_open_failed|cleanup_master_write_failed/i,
    "清理未完成，数据保持操作前状态；请稍后重试。",
  ],
  [
    /cleanup_master_backup_failed/i,
    "清理前的自动备份未完成，已取消本次操作；请稍后重试。",
  ],
  [
    /cleanup_master_join_failed/i,
    "清理操作未能完成，请稍后重试。",
  ],
  [
    /master_current_account_unavailable/i,
    "主库当前登录账号未确认，请先在环境页确认账号后重试。",
  ],
  [
    /plugin_tab_no_account/i,
    "主库当前没有已登录账号，无法读取插件状态；请先在环境页确认账号。",
  ],
  [
    /plugin_tab_credential_unavailable/i,
    "当前账号登录凭据暂不可用，请稍后重试或重新登录账号。",
  ],
  [
    /plugin_tab_cloud_unavailable/i,
    "插件云端列表暂时不可读取，请检查网络后重试。",
  ],
  [
    /plugin_tab_state_join_failed|plugin_market_join_failed|plugin_install_join_failed|plugin_uninstall_join_failed|plugin_absorb_join_failed/i,
    "插件操作未能完成，请稍后重试。",
  ],
  [
    /plugin_manifest_invalid/i,
    "主库插件清单文件损坏，已停止操作；请保留数据目录后反馈，不要手动编辑清单文件。",
  ],
  [
    /plugin_manifest_write_failed/i,
    "插件清单写入未完成，云端状态不受影响；请稍后重试。",
  ],
  [
    /plugin_market_unavailable/i,
    "插件市场目录暂时不可读取，请检查网络后重试。",
  ],
  [
    /plugin_install_failed/i,
    "安装未完成，云端状态不受影响；请稍后重试。",
  ],
  [
    /plugin_uninstall_failed/i,
    "移除未完成，云端状态不受影响；请稍后重试。",
  ],
  [
    /plugin_not_found/i,
    "该插件已不在当前账号的已装列表中，请刷新后重试。",
  ],
  [
    /plugin_builtin_uninstallable/i,
    "内置插件随客户端提供，无需也无法移除。",
  ],
  // ===== P6-4 环境管理 V2 =====
  [
    /environment_name_invalid/i,
    "环境名称不可用：请使用 1-64 个字符的名称（「主库」为保留名）。",
  ],
  [
    /environment_name_taken/i,
    "已有同名环境，请换一个名称。",
  ],
  [
    /environment_not_found/i,
    "该环境已不存在，请刷新列表后重试。",
  ],
  [
    /environment_master_immutable/i,
    "主库是默认环境，不支持改名或删除。",
  ],
  [
    /environment_master_use_switch/i,
    "主库内切换账号请在「账号」页发起。",
  ],
  [
    /environment_registry_invalid/i,
    "环境档案不可读取，请重启应用后重试；若持续出现请保留数据目录后反馈。",
  ],
  [
    /master_self_check_instance_running|master_self_check_process_unavailable/i,
    "主库仍在运行，请先关闭 TRAE 后再执行这项修复。",
  ],
  [
    /master_observed_account_unavailable/i,
    "暂时无法确认主库实际登录账号，请在 TRAE 内重新登录后再自检。",
  ],
  [
    /master_self_check_join_failed/i,
    "主库自检未能完成，请稍后重试。",
  ],
  [
    /environment_dir_unavailable/i,
    "环境目录创建失败，请检查磁盘后重试。",
  ],
  [
    /environment_delete_running/i,
    "该环境正在运行，请先关闭它的窗口再删除。",
  ],
  [
    /environment_delete_failed/i,
    "环境删除未完成，请稍后重试。",
  ],
  // ===== P11-5 环境实例关闭 + 归档草稿存储 =====
  [
    /environment_close_failed/i,
    "TRAE 实例未能关闭，请稍后重试，或在 TRAE 窗口内直接退出。",
  ],
  [
    /archive_draft_store_invalid/i,
    "归档草稿存储不可读（文件可能损坏），草稿已暂存在本机浏览器存储，未丢失。",
  ],
  [
    /archive_draft_store_unavailable/i,
    "归档草稿存储暂不可用，草稿已暂存在本机浏览器存储，未丢失。",
  ],
  [
    /archive_draft_join_failed/i,
    "归档草稿暂存未完成，请稍后重试。",
  ],
  [
    /environment_login_busy/i,
    "该环境正在生成回复，请等它完成后再切换账号。",
  ],
  [
    /environment_login_close_failed/i,
    "环境窗口未能关闭，本次未做任何修改；请手动关闭后重试。",
  ],
  [
    /environment_login_backup_failed/i,
    "切换前的自动备份未完成，已取消本次操作；请稍后重试。",
  ],
  [
    /environment_login_conflict/i,
    "该环境内存在同名项目的记录冲突，已停止切换以保护数据；请先处理同名内容后再试。",
  ],
  [
    /environment_login_db_missing/i,
    "该环境还没有对话数据，无需处理记录。",
  ],
  [
    /environment_login_db_open_failed/i,
    "该环境的对话库暂时无法打开，请稍后重试。",
  ],
  [
    /environment_login_committed_needs_attention/i,
    "环境登录信息和对话记录已切换，但写后校验未通过；当前账号档案可能尚未更新。请保留备份，不要重复登录切换，检查数据后再继续。",
  ],
  [
    /environment_login_commit_outcome_unknown/i,
    "环境登录信息已切换，但对话记录提交结果无法确认；当前账号档案可能尚未更新。请保留备份并检查环境状态，不要重复登录切换。",
  ],
  [
    /environment_login_rollback_failed/i,
    "切换未完成且自动还原失败；请不要启动该环境，保留数据目录后反馈。",
  ],
  [
    /environment_seed_unavailable/i,
    "该账号还没有可用的登录存档，请先在账号页完成一次登录。",
  ],
  [
    // 2026-11-27 文案修正：融合版切号无 E1 存档移植路径，"本地存档"表述
    // 已失效。真实原因通常是 .fused 容器 access token 过期，工具会自动
    // 续期；持续失败才需要重新登录。
    /switch_donor_login_missing/i,
    "目标账号的登录凭据已过期，暂时无法切换。工具会自动续期（每 6 小时一次），请稍后重试；若持续失败，请在账号页重新登录该账号。",
  ],
  [
    /environment_login_failed/i,
    "环境账号切换未完成，请稍后重试。",
  ],
  [
    /environment_(list|create|rename|preview|delete|launch|login)_join_failed/i,
    "环境操作未能完成，请稍后重试。",
  ],
  // ADR-0031 远程设备管理：稳定原因码映射（码只用于匹配，不进入界面）。
  [
    /remote_device_business_20401|remote_device_business_20408/i,
    "该账号在服务端的登录设备数量已达上限。",
  ],
  [
    /remote_device_local_device_targeted/i,
    "不能通过工具退出正在使用的本机设备。",
  ],
  [
    /remote_device_credential_/i,
    "登录凭据不可用，请先完成登录或刷新登录凭据。",
  ],
  [
    /remote_device_network|remote_device_http_/i,
    "网络或服务暂时不可用，请稍后重试。",
  ],
  [
    /remote_device_protocol/i,
    "服务端返回了无法识别的设备信息，请稍后重试或使用官方管理页。",
  ],
  // ===== P15-7：旧 CN 签到命令族已随产品合并移除，trae_cn_checkin_* 词表同步清退 =====
  [
    /trae_cn_account_selection_superseded/i,
    "另一个较新的账号操作正在处理，本次切换没有生效；请刷新后查看当前账号。",
  ],
  [
    /trae_cn_account_not_found|trae_cn_registry_invalid/i,
    "Trae CN 账号信息不可读取，请在「账号」页确认登录状态后重试。",
  ],
  // ===== P13-2 Trae CN 项目归并：稳定原因码映射（ADR-0033 选择性写） =====
  [
    /trae_cn_library_only/i,
    "项目归并只对 Trae CN 数据根开放。",
  ],
  [
    /trae_cn_merge_client_running/i,
    "Trae CN 正在运行，请先关闭 Trae CN 再归并（归并前会自动备份）。",
  ],
  [
    /trae_cn_merge_busy/i,
    "Trae CN 正在写入数据，归并需等它完成；稍后重试即可。",
  ],
  [
    /trae_cn_merge_nothing_to_do/i,
    "这个目录下其他账号没有可并入的会话，无需操作。",
  ],
  [
    /trae_cn_merge_not_mergeable|trae_cn_merge_project_not_found/i,
    "该项目没有关联文件夹或记录已变化，不能参与归并；请刷新列表后重试。",
  ],
  [
    /trae_cn_merge_no_current_account/i,
    "当前账号信息不可用，请先在「账号」页登录 Trae CN 后重试。",
  ],
  [
    /trae_cn_merge_committed_needs_attention/i,
    "项目归并已提交，但写后校验未通过。请保留操作前备份，不要重复归并；检查数据后再继续。",
  ],
  [
    /trae_cn_merge_commit_outcome_unknown/i,
    "项目归并的提交结果无法确认。请保留操作前备份并检查数据库状态，不要重复归并。",
  ],
  [
    /trae_cn_merge_backup_failed|trae_cn_merge_db_missing|trae_cn_merge_db_open_failed|trae_cn_merge_join_failed/i,
    "归并未完成，数据保持操作前状态；请稍后重试。",
  ],
  // ===== P17-T5 WorkBuddy 并列骨架：WorkBuddy 域专属错误码 =====
  // P1-4（WB-AUDIT-A 附注 b）：storage_root 为空时全部 WB 命令都报这个码，
  // 必须排在下方 /storage_root_unavailable/ 等通用规则之前，且给可操作指引。
  [
    /workbuddy_storage_unavailable/i,
    STORAGE_UNAVAILABLE_MESSAGE,
  ],
  [
    /workbuddy_real_mode_required/i,
    "WorkBuddy 功能只在本机真实数据模式下可用，演示模式不可用。",
  ],
  [
    /workbuddy_client_exe_not_found/i,
    "未找到 WorkBuddy 客户端安装位置，请确认已安装 WorkBuddy 桌面版。",
  ],
  [
    /workbuddy_checkin_auth_mismatch/i,
    // P19-B4/B7：签到直连不带新版客户端的 X-Device-Token 设备风控头；
    // 401/403 报因需含「客户端风控升级可能」（探查报告 b7-findings §3.3）。
    "WorkBuddy 登录会话与本机客户端身份不一致，请在 WorkBuddy 中重新登录后再试；重新登录后仍失败的话，存在客户端风控升级可能（新版客户端签到请求已加入设备风控校验）。",
  ],
  // ===== P2-1 成长中心（/v2/activity/growth/*）稳定码 =====
  [
    /workbuddy_growth_auth_mismatch/i,
    "WorkBuddy 登录会话与成长中心不一致，请在 WorkBuddy 中重新登录后再试；重新登录后仍失败的话，存在客户端风控升级可能。",
  ],
  [
    /workbuddy_growth_account_missing/i,
    "这个账号还不在账号池里，请先保存该账号再查看成长中心。",
  ],
  [
    /workbuddy_growth_task_unknown/i,
    "这个成长任务已不在当前活动里（可能刚改版），请刷新后重新查看。",
  ],
  [
    /workbuddy_growth_parse_failed/i,
    "成长中心返回的数据无法识别，请稍后刷新重试。",
  ],
  [
    /workbuddy_growth_request_failed|workbuddy_growth_overview_join_failed|workbuddy_growth_claim_join_failed/i,
    "成长中心暂时连不上，请稍后刷新重试。",
  ],
  [
    /workbuddy_growth_credentials_incomplete/i,
    "该账号凭据不完整，请重新保存账号。",
  ],
  [
    /workbuddy_session_file_missing/i,
    "未检测到 WorkBuddy 登录记录，请先在 WorkBuddy 客户端中登录。",
  ],
  [
    /workbuddy_pool_invalid/i,
    "WorkBuddy 账号池数据读取失败，请稍后重试。",
  ],
  // ===== P0-1 WB cwd 归并目标解析（WB-AUDIT-B #7）：稳定码 =====
  [
    /workbuddy_merge_target_unresolved/i,
    "没有找到对应的项目目录（目录可能已不在对话库中），请刷新后重新体检再归并。",
  ],
  [
    /workbuddy_merge_target_ambiguous/i,
    "该目录名对应多个项目目录，无法确定归并目标；请刷新后按项目重新体检再归并。",
  ],
  [
    /wb_library_merge_invalid/i,
    "归并目标已失效（目录可能已被移动或删除），请刷新后重新体检再归并。",
  ],
  // ===== P0-2 彻底删除的安全备份（WB-AUDIT-B #6）：失败即整单拒绝 =====
  [
    /workbuddy_backup_source_unavailable|workbuddy_backup_io|workbuddy_backup_target_exists/i,
    "删除前的安全备份未完成（WorkBuddy 数据目录或备份位置不可用），本次彻底删除已整单取消，数据未被改动。",
  ],
  // ===== P17-T4c⑤ WorkBuddy 凭据自持：续期/账号池错误码 =====
  [
    /workbuddy_refresh_rejected/i,
    "账号池中的登录凭据已失效（可能已被客户端刷新轮换），请在 WorkBuddy 中重新登录后重新保存账号。",
  ],
  // ===== P0-3 WB refresh 失效链熔断：自动刷新已停止，等重新登录 =====
  [
    /workbuddy_refresh_circuit_open|workbuddy_checkin_refresh_circuit_open/i,
    "这个账号的登录凭据已被服务端作废，自动刷新已暂停（避免反复使用失效凭据）。请在 WorkBuddy 中重新登录后重新保存该账号，即可恢复自动刷新。",
  ],
  [
    /workbuddy_pool_empty|workbuddy_pool_record_missing/i,
    "账号池中还没有可用的 WorkBuddy 账号，请先保存当前登录账号。",
  ],
  // ===== P1-2「刷新登录凭据 = 刷当前登录账号」：当前号不在池中 =====
  [
    /workbuddy_current_account_not_in_pool/i,
    "当前登录的 WorkBuddy 账号还不在账号池里，请先在 WorkBuddy 客户端登录该账号，再用「保存当前登录账号」加入账号池后重试。",
  ],
  [
    /workbuddy_refresh_request_failed|workbuddy_refresh_response_invalid|workbuddy_refresh_join_failed|workbuddy_pool_store_io/i,
    "凭据续期未完成，请稍后重试。",
  ],
  // ===== P17-T6/A4 WorkBuddy 切号 RPC 错误码 =====
  [
    /workbuddy_switch_client_offline|workbuddy_probe_all_ports_failed/i,
    "WorkBuddy 客户端未运行，请先打开 WorkBuddy 再切换账号。",
  ],
  [
    /workbuddy_switch_endpoint_missing/i,
    "未找到 WorkBuddy 切号通道（客户端可能刚启动或未运行），请确认客户端运行后重试。",
  ],
  [
    /workbuddy_switch_handshake_failed/i,
    "与 WorkBuddy 客户端的切号通道握手失败，请重试；反复失败请反馈。",
  ],
  [
    /workbuddy_switch_rpc_rejected/i,
    "WorkBuddy 客户端拒绝了切号请求，客户端可能停在登出状态；请在客户端重新登录或重试切换。",
  ],
  [
    /workbuddy_switch_pipe_unavailable/i,
    "当前 WorkBuddy 客户端版本未开放切号通道（wbipc 协议面无 auth 写方法），账号切换机制需要重新设计；客户端登录态未被改动。",
  ],
  // ===== FIX-19R（DIFF-1 #19）：切号验证失败的回滚两态 =====
  // 后端在验证失败时先按字节级纪律恢复 .info，再按恢复结果给码。两态语义
  // 相反，绝不能共用一句文案：回滚成功 = 客户端登录态确未改动；回滚失败 =
  // 客户端可能已登录到目标账号（必须让用户去客户端核对）。两码必须排在
  // 下方 /workbuddy_switch_verify_failed/ 之前（专码优先，防止将来加通配被截胡）。
  [
    /workbuddy_switch_rollback_failed/i,
    "切号未完成，且自动还原客户端登录记录失败——客户端当前可能已登录到目标账号，请打开 WorkBuddy 核对当前登录账号（如已切换，可再切回或重新登录）。",
  ],
  [
    /workbuddy_switch_rolled_back/i,
    "切号未完成，已自动还原客户端登录记录：客户端登录态未被改动，可安全重试。",
  ],
  [
    /workbuddy_switch_verify_failed/i,
    "切号后校验未通过（客户端登录账号与目标不符），请重试；反复失败请反馈。",
  ],
  [
    /workbuddy_switch_account_missing/i,
    "所选账号不在账号池中，请先保存该账号再切换。",
  ],
  [
    /workbuddy_switch_refresh_rejected/i,
    "账号池中的登录凭据已失效，请重新保存该账号后再切换。",
  ],
  [
    /workbuddy_switch_refresh_failed|workbuddy_switch_join_failed|workbuddy_switch_io|workbuddy_switch_frame_too_large/i,
    "切号未完成，请稍后重试。",
  ],
  // ===== P19.2⑤ WorkBuddy 余额诊断（续）：非 auth 族余额错误码 =====
  [
    // 可变后缀形态：workbuddy_balance_rejected:http_{status} / api_{code}。
    // 稳定码本身不进界面（ADR-0031），后缀业务码聚合为同一人话。
    /^workbuddy_balance_rejected:/i,
    "服务端拒绝了余额查询（可能为限流或风控），请稍后重试。",
  ],
  [
    /workbuddy_balance_parse_failed/i,
    "服务端响应异常，余额暂不可读，请稍后刷新。",
  ],
  [
    /workbuddy_balance_unreachable/i,
    "网络异常，请稍后刷新。",
  ],
  [
    /workbuddy_balance_credentials_incomplete/i,
    "该账号凭据不完整，请重新捕获。",
  ],
  // ===== P13-3 Trae CN 归档/恢复：CN 实例生命周期专属拒绝码 =====
  //（DB 层错误沿用上方 master_archive_* 既有族，同一事务原语共用词表）
  [
    /trae_cn_archive_client_running/i,
    "Trae CN 正在运行，请先关闭 Trae CN 再应用归档设置（应用前会自动备份）。",
  ],
  [
    /trae_cn_archive_busy/i,
    "Trae CN 正在写入数据，归档设置需等它完成；稍后重试即可。",
  ],
  // ===== 2026-10-28 深度复核：WB 全族错误码人话补全 =====
  // 复核发现 101 个 WB 稳定码未登记，全部落到页面通用兜底（"请稍后重试"），
  // 用户拿不到可操作信息。以下按功能族补齐；措辞原则：说清"发生了什么 + 该做什么"，
  // 不暴露内部码、不承诺做不到的事。
  // ---- 库域（读/写/事务）----
  [/wb_library_db_missing/i, "WorkBuddy 对话库尚未创建：请先打开一次 WorkBuddy 客户端生成库文件，再回来刷新。"],
  [/wb_library_db_unavailable/i, "对话库打不开（可能正被客户端独占写入）：请完全退出 WorkBuddy 客户端后重试。"],
  [/wb_library_schema_invalid/i, "对话库结构与本工具预期不符（客户端版本可能已升级）：暂不能读写该库，请更新本工具。"],
  [/wb_library_read_failed/i, "读取对话库失败，请刷新重试；若持续失败请检查库文件是否损坏。"],
  [/wb_library_write_failed/i, "写入对话库失败，库已保持操作前状态（未产生半成品改动），可稍后重试。"],
  [/wb_library_commit_outcome_unknown/i, "写入提交结果未知：请刷新列表核对实际状态后再决定是否重试（不要盲目重复操作）。"],
  [/wb_library_committed_needs_attention/i, "改动已提交但读回校验未通过：请刷新核对；如显示异常请用备份恢复。"],
  [/wb_library_close_failed/i, "关闭 WorkBuddy 客户端失败（写库前必须先关停）：请在任务管理器结束 WorkBuddy 进程后重试。"],
  [/wb_library_process_state_unknown/i, "无法确认 WorkBuddy 客户端是否已退出，为安全起见本次写操作已取消：请手动关闭客户端后重试。"],
  // ---- 过户域 ----
  [/wb_transfer_db_missing/i, "过户所需的库文件不存在：请先打开一次 WorkBuddy 客户端生成库，再重试过户。"],
  [/wb_transfer_db_unavailable/i, "过户时库文件不可用：请完全退出 WorkBuddy 客户端后重试。"],
  [/wb_transfer_schema_invalid/i, "过户时库结构校验未通过：暂不能执行过户，请更新本工具。"],
  [/wb_transfer_same_account/i, "源账号与目标账号相同，无需过户。"],
  [/wb_transfer_no_previous_account/i, "找不到上一个登录账号，无从过户：请先正常切号一次再重试。"],
  [/wb_transfer_direction_unresolved/i, "无法确定过户方向（登录日志不足）：请先在客户端手动切换一次账号以留下记录。"],
  [/wb_transfer_checkpoint_failed/i, "过户前保存断点失败，本次过户已中止（未改动任何数据）。"],
  [/wb_transfer_close_failed/i, "过户前关闭客户端失败：请在任务管理器结束 WorkBuddy 进程后重试。"],
  [/wb_transfer_process_state_unknown/i, "无法确认客户端已退出，为安全起见过户已取消：请手动关闭客户端后重试。"],
  [/wb_transfer_sql_failed/i, "过户写库失败，库保持操作前状态；可稍后重试。"],
  [/wb_transfer_verify_failed/i, "过户后校验未通过：请刷新核对会话归属；如异常请用备份恢复。"],
  [/wb_transfer_join_failed/i, "过户任务异常中止，请重试。"],
  // ---- 备份 / 恢复域 ----
  [/workbuddy_restore_backup_missing/i, "所选备份不存在或已被删除，请刷新备份列表后重选。"],
  [/workbuddy_restore_manifest_missing/i, "该备份缺少清单文件（可能不完整），无法安全恢复；请换一份备份。"],
  [/workbuddy_restore_manifest_invalid/i, "备份清单损坏，无法安全恢复；请换一份备份。"],
  [/workbuddy_restore_member_missing/i, "备份内缺少所需文件（不完整），恢复已中止；请换一份备份。"],
  [/workbuddy_restore_unsafe_path/i, "备份内存在越界路径，出于安全考虑恢复已中止。"],
  [/workbuddy_restore_verify_failed/i, "恢复后校验未通过：请重新打开客户端核对；必要时用备份再恢复一次。"],
  [/workbuddy_restore_io/i, "恢复过程读写失败（文件被占用？）：请关闭客户端后重试。"],
  [/workbuddy_backup_delete_empty_selection/i, "未选择任何备份，请先勾选要删除的备份。"],
  [/workbuddy_backup_delete_not_confirmed/i, "删除备份需要二次确认；请重新操作并确认。"],
  [/workbuddy_backup_create_join_failed/i, "创建备份任务异常中止，请重试。"],
  [/workbuddy_backup_delete_join_failed/i, "删除备份任务异常中止，请重试。"],
  [/workbuddy_backup_restore_join_failed/i, "恢复备份任务异常中止，请重试。"],
  // ---- 账号档案 / 池 ----
  [/workbuddy_account_profile_invalid/i, "账号档案文件损坏：备注名/归档状态暂不可用，重新保存该账号可重建。"],
  [/workbuddy_account_profile_io/i, "账号档案读写失败：请检查数据目录权限后重试。"],
  [/workbuddy_account_profile_name_too_long/i, "备注名过长（上限 100 字符），请缩短后保存。"],
  [/workbuddy_account_profile_join_failed/i, "账号档案操作异常中止，请重试。"],
  [/workbuddy_account_purge_join_failed/i, "删除账号任务异常中止，请重试。"],
  [/workbuddy_purge_confirmation_required/i, "删除账号需要二次确认；请重新操作并确认。"],
  // ---- 捕获 / 解密 ----
  [/workbuddy_capture_decrypt_failed/i, "解密客户端登录凭据失败：请确认 WorkBuddy 已登录且版本受支持。"],
  [/workbuddy_capture_identity_failed/i, "无法从客户端登录态识别账号身份：请在客户端重新登录后再保存。"],
  [/workbuddy_capture_session_not_capturable/i, "当前客户端登录态不可保存（可能未登录或已登出）：请先在客户端完成登录。"],
  [/workbuddy_capture_store_failed/i, "保存账号到池失败（写入磁盘出错）：请检查数据目录权限后重试。"],
  [/workbuddy_capture_uid_mismatch/i, "捕获到的账号与预期不一致：请重新登录该账号后再保存。"],
  [/workbuddy_capture_join_failed/i, "保存当前登录账号任务异常中止，请重试。"],
  [/workbuddy_decrypt_client_exe_missing/i, "找不到 WorkBuddy 客户端程序，无法解密登录凭据：请确认客户端已安装。"],
  [/workbuddy_decrypt_helper_failed/i, "解密辅助进程启动失败：请检查客户端安装完整性。"],
  [/workbuddy_decrypt_output_invalid/i, "解密结果格式异常（客户端版本可能已变更）：请更新本工具。"],
  [/workbuddy_decrypt_spawn_failed/i, "无法启动解密进程：请检查系统权限或安全软件拦截。"],
  [/workbuddy_decrypt_temp_script_failed/i, "创建解密临时脚本失败：请检查临时目录权限。"],
  // ---- 登录域 ----
  [/workbuddy_login_not_started/i, "没有进行中的登录，请先点击添加账号。"],
  [/workbuddy_login_already_completing/i, "该次登录正在收尾，请稍候。"],
  [/workbuddy_login_already_finished/i, "该次登录已结束，请重新发起。"],
  [/workbuddy_login_attempt_mismatch/i, "登录会话已过期（可能重开过弹窗）：请重新发起登录。"],
  [/workbuddy_login_cancel_too_late/i, "登录已进入收尾阶段，无法取消。"],
  [/workbuddy_login_device_id_missing/i, "本机设备标识缺失，登录流程无法开始：请重启本工具。"],
  [/workbuddy_login_state_incomplete/i, "服务端未返回完整登录参数，请重新发起登录。"],
  [/workbuddy_login_protocol_invalid/i, "登录响应格式异常：请更新本工具后重试。"],
  [/workbuddy_login_network_failed/i, "登录请求网络失败：请检查网络后重新发起。"],
  [/workbuddy_login_account_missing/i, "登录成功但读取账号信息失败：请重新发起登录。"],
  [/workbuddy_login_store_binding_mismatch/i, "登录结果与本机记录不匹配：请重新发起登录。"],
  [/workbuddy_login_store_failed/i, "保存登录凭据失败：请检查数据目录权限。"],
  [/workbuddy_login_store_invalid/i, "登录凭据存储格式异常：请重新登录该账号。"],
  [/workbuddy_login_store_io/i, "登录凭据存储读写失败：请检查磁盘空间与权限。"],
  [/workbuddy_login_store_unavailable/i, "登录凭据存储不可用：请重启本工具。"],
  [/workbuddy_login_join_failed/i, "登录任务异常中止，请重新发起。"],
  // ---- 签到 / 凭据 ----
  [/workbuddy_checkin_credentials_incomplete/i, "该账号凭据不完整，无法直连签到：请重新保存该账号。"],
  [/workbuddy_checkin_refresh_rejected/i, "刷新登录凭据被服务端拒绝：请在客户端重新登录该账号后重新保存。"],
  [/workbuddy_checkin_request_failed/i, "签到请求失败（网络或服务端异常）：请稍后重试。"],
  [/workbuddy_checkin_timeout/i, "签到请求超时：请检查网络后重试。"],
  [/workbuddy_checkin_unverified/i, "签到已提交但未能验证结果：请刷新签到状态核对。"],
  [/workbuddy_checkin_not_eligible/i, "该账号当前不满足签到条件（活动未开放或已达上限）。"],
  [/workbuddy_checkin_client_failed/i, "签到网络客户端初始化失败：请重启本工具。"],
  [/workbuddy_checkin_join_failed/i, "签到任务异常中止，请重试。"],
  [/workbuddy_checkin_claim_batch_join_failed/i, "批量签到任务异常中止，请重试。"],
  [/workbuddy_checkin_claim_profile_join_failed/i, "单账号签到任务异常中止，请重试。"],
  [/workbuddy_checkin_overview_join_failed/i, "读取签到状态异常中止，请刷新重试。"],
  [/workbuddy_verify_credential_mismatch/i, "凭据校验不匹配：请重新保存该账号。"],
  [/workbuddy_verify_envelope_encrypted/i, "客户端登录态为加密形态，本工具暂不支持直接读取：请在客户端内重新登录后保存。"],
  [/workbuddy_verify_refresh_rejected/i, "刷新校验被服务端拒绝：请在客户端重新登录该账号。"],
  [/workbuddy_verify_request_failed/i, "凭据校验请求失败：请稍后重试。"],
  [/workbuddy_verify_join_failed/i, "凭据校验任务异常中止，请重试。"],
  // ---- 切号 ----
  [/workbuddy_switch_confirmation_required/i, "切换账号需要二次确认；请重新操作并确认。"],
  [/workbuddy_switch_same_account/i, "目标账号就是当前登录账号，无需切换。"],
  [/workbuddy_switch_target_not_in_pool/i, "目标账号不在池内：请先添加该账号再切号。"],
  [/workbuddy_close_failed/i, "关闭 WorkBuddy 客户端失败：请在任务管理器结束后重试。"],
  [/workbuddy_process_state_unknown/i, "无法确认客户端是否已退出，本次操作已取消：请手动关闭客户端后重试。"],
  // ---- 环境 / 会话 ----
  [/workbuddy_data_root_unavailable/i, "找不到 WorkBuddy 数据目录：请先打开一次客户端。"],
  [/workbuddy_session_path_unavailable/i, "定位不到客户端登录态文件：请确认客户端已安装并登录。"],
  [/workbuddy_session_io/i, "读取客户端登录态失败（文件被占用？）：请关闭客户端后重试。"],
  [/workbuddy_session_malformed/i, "客户端登录态格式异常：请重新登录客户端。"],
  [/workbuddy_health_endpoint_missing/i, "找不到客户端实时通道（wbipc）：深度检测需客户端正在运行。"],
  [/workbuddy_health_join_failed/i, "深度检测任务异常中止，请重试。"],
  [/workbuddy_auto_checkin_account_missing/i, "自动签到找不到该账号（可能已从池中移除）：请刷新账号列表。"],
  [/workbuddy_auto_checkin_invalid_time/i, "自动签到时间格式无效：请重新设置触发时间。"],
  [/workbuddy_schedule_invalid/i, "自动签到配置损坏：请重新保存设置。"],
  [/workbuddy_schedule_save_failed/i, "保存自动签到设置失败：请检查数据目录权限。"],
  [/workbuddy_library_delete_join_failed/i, "删除会话任务异常中止，请重试。"],
  [/workbuddy_library_purge_join_failed/i, "彻底删除任务异常中止，请重试。"],
  [/workbuddy_library_merge_join_failed/i, "归并任务异常中止，请重试。"],
  [/workbuddy_library_restore_join_failed/i, "恢复会话任务异常中止，请重试。"],
  [/workbuddy_probe_join_failed/i, "探针任务异常中止，请刷新重试。"],
  [/workbuddy_probe_unexpected_response/i, "探针返回了预期外的响应（客户端版本可能已变更）：请更新本工具。"],
  [/workbuddy_transfer_join_failed/i, "过户任务异常中止，请重试。"],
  // ===== 2026-10-29 AUDIT-CMD：凭据容器层故障与"从未登录"分离 =====
  // 旧实现把容器损坏/DPAPI 不可用/IO 失败一律报 credential_missing，前端提示
  // "请重新登录"——但容器坏了重新登录也修不好，用户会反复失败却不知原因。
  [/credential_container_invalid/i, "登录凭据容器已损坏（文件格式不符）：重新登录可重建，若反复失败请检查磁盘。"],
  [/credential_container_unavailable/i, "本机凭据加密不可用（系统 DPAPI 异常）：请确认系统正常后再试。"],
  [/credential_io_failed/i, "凭据文件读写失败（磁盘/权限问题）：请检查磁盘空间与权限。"],
  [/credential_expired/i, "该账号的登录令牌已过期：签到时会自动续期，若续期失败请重新登录。"],
  [/health_check_failed/i, "健康检测请求被服务端拒绝（限流或服务异常）：稍后重试即可，账号本身没问题。"],
  [/business_20324/i, "服务端返回业务拒绝（20324）：通常是账号状态异常，请重新登录该账号。"],
  [/login_complete_timeout/i, "登录等待超时（后端长时间无响应）：请关闭弹窗后重新发起登录；若反复超时请重启本工具。"],
];

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown };
    // Tauri 包装错误可能同时带有通用 code 和真正的中文 message；两者都要参与判定。
    const parts = [candidate.code, candidate.message].filter(
      (part): part is string => typeof part === "string",
    );
    if (parts.length > 0) return parts.join("\n");
  }
  return "";
}

/** 归档提交异常要先刷新列表核对，不能直接再次应用同一草稿。 */
export function masterArchiveCommitFailure(error: unknown): "unknown" | "committed" | null {
  const text = errorText(error);
  if (/master_archive_commit_outcome_unknown/i.test(text)) return "unknown";
  if (/master_archive_committed_needs_attention/i.test(text)) return "committed";
  return null;
}

/**
 * FIX-19R（DIFF-1 #19）切号回滚两态判定：后端按「验证失败后的恢复结果」给码。
 * - `"rolled_back"`：`.info` 已逐字节恢复原内容，客户端登录态确未改动；
 * - `"rollback_failed"`：恢复失败，客户端可能已是目标账号（必须人工核对）；
 * - `null`：不是回滚两态（调用方走通用映射）。
 */
export function workbuddySwitchRollbackState(
  error: unknown,
): "rolled_back" | "rollback_failed" | null {
  const text = errorText(error);
  if (/workbuddy_switch_rollback_failed/i.test(text)) return "rollback_failed";
  if (/workbuddy_switch_rolled_back/i.test(text)) return "rolled_back";
  return null;
}

/**
 * FIX-19R：WB 切号失败的整句文案（按回滚两态分档；返回「切换未完成…」全句，
 * 调用方只加产品前缀）。
 *
 * 为什么要单独一层：旧实现的兜底句是「客户端登录态未被改动」——在「后端已写入
 * 目标凭据、验证失败且回滚失败」的现场，这句话与事实相反（双重误导）。只有
 * 明确收到「已回滚」码时才可以声称登录态未被改动；其余一律要求用户自行核对。
 */
export function workbuddySwitchFailureCopy(error: unknown): string {
  const state = workbuddySwitchRollbackState(error);
  if (state === "rollback_failed") {
    return "切换未完成，且自动还原客户端登录记录失败——客户端当前可能已登录到目标账号，请打开 WorkBuddy 核对当前登录账号（如已切换，可再切回或重新登录）。";
  }
  if (state === "rolled_back") {
    return "切换未完成，已自动还原客户端登录记录：客户端登录态未被改动，可安全重试。";
  }
  return `切换未完成——${safeUiErrorMessage(error, "请稍后重试；若客户端登录账号与预期不符，请在 WorkBuddy 中重新登录。")}`;
}

/**
 * 将后端异常映射为不会暴露路径、密钥或认证正文的界面提示。
 * 例外（P11-5）：副环境删除残留目录的错误码自带完整路径
 * （environment_delete_failed_residue:{path}）——路径就是用户手动清理的
 * 目标，必须原样带出；须先于固定词表判定，否则 delete_failed 规则会
 * 截胡并丢掉路径。
 */
export function safeUiErrorMessage(error: unknown, fallback: string): string {
  const text = errorText(error);
  const residueMatch = /environment_delete_failed_residue:(.+)/i.exec(text);
  if (residueMatch) {
    return `环境已移除，但目录删除失败，请手动清理：${residueMatch[1].trim()}`;
  }
  for (const [pattern, message] of KNOWN_ERROR_MESSAGES) {
    if (pattern.test(text)) return message;
  }
  return fallback;
}

/**
 * 判断错误（或已经过 safeUiErrorMessage 映射的文案）是否为「存储根未初始化」。
 * 页面据此把通用错误卡换成专用状态块：原始错误码与映射文案两种形态都要认，
 * 因为读取 hook 落进 state 的已经是映射后的文案。
 */
export function isStorageUnavailableError(error: unknown): boolean {
  const text = errorText(error);
  if (/workbuddy_storage_unavailable/i.test(text)) return true;
  return text.includes(STORAGE_UNAVAILABLE_MESSAGE);
}

/** 只返回固定的后续动作，避免把后端 recommended_action 原文带到 UI。 */
export function safeUiRecommendedAction(error: unknown, fallback: string): string {
  const text = errorText(error);
  // P1-4：必须排在下方 /storage_root_unavailable/ 之前——WB 的码是它的子串形态？
  // 不是子串（workbuddy_storage_unavailable 不含 storage_root_unavailable），
  // 但仍显式前置，避免将来词表增补时被通用「检查存储根」截胡成含糊指引。
  if (/workbuddy_storage_unavailable/i.test(text)) return STORAGE_UNAVAILABLE_ACTION;
  if (/checkin_http_disabled/i.test(text)) {
    return "继续使用历史扫描或账号切换；真实签到需等待独立能力 Gate 开放。";
  }
  // FIX-19R：回滚两态各给一个可执行动作（回滚失败必须人工核对客户端）。
  if (/workbuddy_switch_rollback_failed/i.test(text)) {
    return "打开 WorkBuddy 核对当前登录账号；如已切到目标账号，可再切回原账号或重新登录。";
  }
  if (/workbuddy_switch_rolled_back/i.test(text)) {
    return "客户端登录态未被改动，可直接重试切号。";
  }
  if (/account_profile_store_busy/i.test(text)) {
    return "等待另一实例完成账号档案更新后再重试。";
  }
  if (/account_fingerprint_salt_unavailable/i.test(text)) {
    return "检查本地存储权限和磁盘状态；不要删除账号档案或安全摘要文件。";
  }
  if (/account_profile_store_salt_mismatch|account_profile_store_salt_binding_required/i.test(text)) {
    return "保留现有账号档案，不要手动覆盖或删除；使用同一安装环境重试。";
  }
  if (/account_profile_store_invalid|account_profile_store_path_invalid|account_fingerprint_salt_invalid/i.test(text)) {
    return "保留现有账号档案和失败证据，不要手动编辑档案文件。";
  }
  if (/catalog_write_protocol_upgrade_required|不支持的写入协议/i.test(text)) {
    return "保留目录库及其 sidecar；不要手动删除 WAL/SHM，等待后续目录库旁路升级功能。";
  }
  if (/storage_root_unavailable/i.test(text)) return "检查存储根和恢复区后重试。";
  if (/operation_state_unavailable/i.test(text)) {
    return "保留现有证据，稍后重新打开操作页重试。";
  }
  if (/another_operation_running|operation_lease_busy|operation_lease_unavailable/i.test(text)) {
    return "等待当前操作结束后再重试。";
  }
  if (/plan_unavailable|没有可执行的同步计划/i.test(text)) {
    return "重新核对目标账号和范围，再生成计划。";
  }
  if (/gate_not_qualified/i.test(text)) {
    return "当前保持只读；待对应 Gate 通过后再使用。";
  }
  if (/manual_recovery_required/i.test(text)) {
    return "不要覆盖现有数据库，使用保留的备份和失败证据恢复。";
  }
  if (/evidence_drift/i.test(text)) {
    return "不要启动 TRAE；保留备份并重新读取操作状态。";
  }
  if (/plan_expired/i.test(text)) {
    return "重新确认目标账号和数据位置，再生成计划。";
  }
  if (/verification_inconclusive/i.test(text)) {
    return "不要启动 TRAE；保留失败现场并进入人工恢复。";
  }
  if (/operation_failed/i.test(text)) {
    return "保留备份并检查操作记录后重试。";
  }
  if (/operation_record_invalid/i.test(text)) {
    return "保留恢复区内容并进入人工恢复。";
  }
  return fallback;
}

/** 判断读取上下文是否已经失效；失效后 UI 必须清空旧内容并撤销本地授权。 */
export function isReadAuthorizationInvalidationError(error: unknown): boolean {
  return /authorization_mismatch|授权不匹配|请求范围与授权范围不一致|data_location_changed|data_location_unavailable|APPDATA (?:未设置|必须|不可用)|TRAE 默认(?:根目录|数据库)|TRAE 数据位置身份捕获失败|account_evidence_changed|account_evidence_unavailable|not_authorized|未授权扫描|后端未持有显式用户授权/i.test(
    errorText(error),
  );
}
