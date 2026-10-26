// ============================================================================
// Playwright mock 命令边界（库对话面板，G21/G22 + ADR-0025 库实例参数化）
// ============================================================================
//
// 关键约束：
// - 使用确定性 mock 命令边界，绝不启动 Tauri 或访问真实 TRAE 数据
// - 通过 page.addInitScript 在应用加载前安装 window.__TAURI_INTERNALS__.invoke
// - 所有返回数据为合成 fixture，不含真实账号/会话/认证正文
// - 库命令（get_master_history / archive / merge 等）全部带 libraryId 参数，
//   mock 按 libraryId === "master" 路由（V1 唯一库实例）
//
// Tauri 2 中 @tauri-apps/api/core 的 invoke 最终调用
// window.__TAURI_INTERNALS__.invoke(cmd, args, options)，因此 mock 该入口即可。

import type { Page } from "@playwright/test";
import type { ProductOperationSnapshotDto, OperationReadiness } from "../src/types/product";

type MockProductOperationId =
  | "library.archive"
  | "library.delete"
  | "library.work_project_merge"
  | "library.trae_cn_project_merge";

// P5-5 主库历史读取状态（get_master_history.status 同构）。
export type MasterHistoryMode =
  | "ready"
  | "no_master_data"
  | "no_current_account"
  | "read_failed";

// 场景配置：每个场景决定各命令的返回
export interface MockScenario {
  // RealReadPreview：生产只读 workspace，使用默认位置与命令。
  production?: boolean;
  // 真实签到能力 mock：让账号页显示凭据维护入口，但仍只调用合成命令。
  realHttp?: boolean;
  // P5-5：主库历史读取状态（默认 ready，两栏数据可见）。
  masterHistory?: MasterHistoryMode;
  // 会话消息窗口：bulk = 首页 2000 条，滚到顶部可继续取一页更早消息。
  sessionMessages?: "normal" | "bulk";
  // 指定测试场景下模拟已验收的操作；未配置的 Trae CN 写操作保持 pending。
  operationReadiness?: Partial<Record<MockProductOperationId, OperationReadiness>>;
  // P2b：启用产品切换器（list/get/set_current_product）+ WorkBuddy 域命令桩。
  // 缺省关闭——既有 4 个 spec 的"无切换器/未模拟命令"契约一字不动。
  workbuddy?: boolean;
}

/**
 * 在页面加载前安装 mock invoke。
 * 测试通过 setScenario 切换场景，避免每个测试重新加载页面。
 */
export async function installMockBridge(
  page: Page,
  scenario: MockScenario = {},
) {
  // 把场景容器序列化注入页面，作为初始 bridge 状态。
  await page.addInitScript(({ scenario: initialScenario }) => {
    // 场景容器——测试运行时可通过 window.__setScenario 更新
    (window as any).__activeScenario = initialScenario;
    (window as any).__setScenario = (s: unknown) => {
      (window as any).__activeScenario = s;
    };
    // 记录命令名，供 E2E 验证刷新凭据没有误触发 OAuth 登录。
    (window as any).__mockCommandCalls = [];

    // 预定义合成数据
    const PRODUCTION_LOCATION = "C:\\TRAE\\ModularData";
    const PRODUCTION_WS = {
      platform: {
        platform_id: "work_cn",
        display_name: "TRAE",
        adapter_implemented: true,
      },
      data_location: {
        selected: true,
        display_name: PRODUCTION_LOCATION,
        unavailable_reason: null,
      },
      current_account: {
        detected: false,
        user_fingerprint: null,
        unavailable_reason: "not_detected",
      },
      history: { account_count: 0, project_count: 0, session_count: 0 },
      capabilities: {
        scan_enabled: true,
        sync_enabled: false,
        backup_enabled: false,
        restore_enabled: false,
      },
      honest_status: "RealReadPreview fixture mock",
    };

    const WS = {
      platform: {
        platform_id: "work_cn",
        display_name: "TRAE",
        adapter_implemented: false,
      },
      data_location: {
        selected: false,
        display_name: null,
        unavailable_reason: "not_selected",
      },
      current_account: {
        detected: false,
        user_fingerprint: null,
        unavailable_reason: "not_detected",
      },
      history: { account_count: 0, project_count: 0, session_count: 0 },
      capabilities: {
        scan_enabled: true,
        sync_enabled: false,
        backup_enabled: false,
        restore_enabled: false,
      },
      honest_status: "真实能力尚未启用",
    };

    // 账号中心只提供非敏感档案，供设置页 E2E 验证实际挂载和重新检测入口。
    const MANAGED_ACCOUNT_STATE: any = {
      saved_accounts: [
        {
          profile_id: "profile-current",
          display_name: "工作账号 A",
          region: "cn",
          data_location_id: "loc-fixture",
          last_verified_at: "2025-07-01T00:00:00.000Z",
          verification_state: "verified",
        },
        {
          profile_id: "profile-target",
          display_name: "工作账号 B",
          region: "cn",
          data_location_id: "loc-fixture",
          last_verified_at: "2025-07-01T00:00:00.000Z",
          verification_state: "verified",
        },
      ],
      current_account: {
        profile_id: "profile-current",
        display_name: "工作账号 A",
        region: "cn",
        data_location_id: "loc-fixture",
        verification_state: "verified",
        observed_at: "2025-07-01T00:00:00.000Z",
        reason: null,
      },
      recent_verification: {
        verification_state: "verified",
        checked_at: "2025-07-01T00:00:00.000Z",
        reason: null,
      },
      switch_state: null,
      handoff_intent: null,
      history_is_separate: true,
    };

    // init script 内共享时间基准（P5-5 fixture 相对时间都用它）。
    const NOW_LOCAL = Math.floor(Date.now() / 1000);
    const DAY = 86400;

    // 签到页/账号页总览 fixture（结构与 CheckinOverviewEntryDto 同构）。
    const CHECKIN_OVERVIEW = [
      {
        profile_id: "profile-current",
        account_id: "user-B",
        screen_name: "工作账号 B",
        created_at: "2026-08-01T00:00:00Z",
        last_verified_at: "2026-08-26T00:00:00Z",
        credits: 200,
        credits_cached_at: "2026-08-26T01:00:00Z",
        usage_remaining_credits: 1600,
        usage_cached_at: "2026-08-26T01:00:00Z",
        checked_in: true,
        access_token_expires_at_unix_seconds: NOW_LOCAL + 15 * 86400,
        refresh_token_expires_at_unix_seconds: NOW_LOCAL + 179 * 86400,
        device_tail: "9012",
        device_id: "5569646294624771",
        display_name: null,
        masked_mobile: "156******19",
        auto_checkin_enabled: true,
      },
      {
        profile_id: "profile-target",
        account_id: "user-A",
        screen_name: "工作账号 A",
        created_at: "2026-08-02T00:00:00Z",
        last_verified_at: "2026-08-26T00:00:00Z",
        credits: 200,
        credits_cached_at: "2026-08-26T01:00:00Z",
        usage_remaining_credits: 1400,
        usage_cached_at: "2026-08-26T01:00:00Z",
        checked_in: false,
        access_token_expires_at_unix_seconds: NOW_LOCAL + 8 * 86400,
        refresh_token_expires_at_unix_seconds: NOW_LOCAL + 170 * 86400,
        device_tail: "7701",
        device_id: "2229155200000002",
        display_name: null,
        masked_mobile: "158******27",
        auto_checkin_enabled: true,
      },
    ];

    // ===== 库历史 fixture（G21 两栏式）：三项目 + 六会话（含一条三跳接力链）=====
    // 项目覆盖三种树分组形态：具名双会话（p1）/ 具名单会话（p2）/ 空名项目
    // （p5 → 「未关联文件夹」末位合并组，G19）。

    // 环境页 mock 用的账号名录（profile ↔ user_id ↔ 显示名）。
    const ACCOUNTS = [
      { profile_id: "profile-current", account_id: "user-B", screen_name: "工作账号 B" },
      { profile_id: "profile-target", account_id: "user-A", screen_name: "工作账号 A" },
    ];

    // 会话 s1 的三跳接力链：A→B（s1-a）、B→A（s1-b）、A→B（s1）。
    // 结束腿主人 = user-B = 主库当前账号（与可见性过滤口径一致）。
    const RELAY_LEDGER = [
      {
        session_id: "s1-a",
        from_session_id: null,
        project_id: "p1",
        from_user_id: "user-A",
        from_account_name: "工作账号 A",
        to_user_id: "user-B",
        to_account_name: "工作账号 B",
        message_count_at_switch: 4,
        switched_at_unix_seconds: NOW_LOCAL - 6 * DAY,
      },
      {
        session_id: "s1-b",
        from_session_id: "s1-a",
        project_id: "p1",
        from_user_id: "user-B",
        from_account_name: "工作账号 B",
        to_user_id: "user-A",
        to_account_name: "工作账号 A",
        message_count_at_switch: 7,
        switched_at_unix_seconds: NOW_LOCAL - 5 * DAY,
      },
      {
        session_id: "s1",
        from_session_id: "s1-b",
        project_id: "p1",
        from_user_id: "user-A",
        from_account_name: "工作账号 A",
        to_user_id: "user-B",
        to_account_name: "工作账号 B",
        message_count_at_switch: 9,
        switched_at_unix_seconds: NOW_LOCAL - DAY,
      },
    ];

    // 显式注解：hidden_status 归档/恢复会在 mock 命令中改写为 null，不能收窄为 string。
    const MASTER_HISTORY_READY: {
      status: string;
      current_user_id: string;
      projects: Array<{ project_id: string; name: string; absolute_path: string | null }>;
      sessions: Array<{
        session_id: string;
        project_id: string;
        title: string;
        message_count: number;
        updated_at_unix_seconds: number;
        deleted: boolean;
        hidden_status: string | null;
        work_mode: string | null;
      }>;
      fingerprint: object;
    } = {
      status: "ready",
      current_user_id: "user-B",
      projects: [
        { project_id: "p1", name: "项目阿尔法", absolute_path: null },
        { project_id: "p2", name: "项目贝塔", absolute_path: null },
        // 空名项目：会话归并「未关联文件夹」末位分组（G19）。
        { project_id: "p5", name: "", absolute_path: null },
      ],
      sessions: [
        {
          session_id: "s1",
          project_id: "p1",
          title: "会话一 关于构建稳定的历史库",
          message_count: 12,
          updated_at_unix_seconds: NOW_LOCAL - 5600,
          deleted: false,
          hidden_status: null,
          work_mode: "code",
        },
        {
          session_id: "s2",
          project_id: "p1",
          title: "会话二 软删除与版本图",
          message_count: 5,
          updated_at_unix_seconds: NOW_LOCAL - 2 * DAY,
          deleted: false,
          hidden_status: null,
          work_mode: "code",
        },
        {
          // p2 的正常会话：让 p2 出现在项目树（也作为合并源断言数据）。
          session_id: "s5",
          project_id: "p2",
          title: "会话五 环境目录扫描",
          message_count: 4,
          updated_at_unix_seconds: NOW_LOCAL - 5 * DAY,
          deleted: false,
          hidden_status: null,
          work_mode: "work",
        },
        {
          // 空名项目 p5 的会话：归并「未关联文件夹」组。
          session_id: "s6",
          project_id: "p5",
          title: "零散会话 无项目落点",
          message_count: 2,
          updated_at_unix_seconds: NOW_LOCAL - 6 * DAY,
          deleted: false,
          hidden_status: null,
          work_mode: null,
        },
        {
          // p2 的归档会话：不入主列表，进归档视图（G22 删除用例与合并源断言数据）。
          session_id: "s3",
          project_id: "p2",
          title: "旧归档会话",
          message_count: 5,
          updated_at_unix_seconds: NOW_LOCAL - 40 * DAY,
          deleted: false,
          // P5-8a：voice_discussion 借用为归档 → 不入主列表，进归档视图。
          hidden_status: "voice_discussion",
          work_mode: "work",
        },
        {
          // 已删除会话：树内必须过滤（deleted 会话不入任何视图）。
          session_id: "s4",
          project_id: "p1",
          title: "已删除会话",
          message_count: 2,
          updated_at_unix_seconds: NOW_LOCAL - 5600,
          deleted: true,
          hidden_status: null,
          work_mode: null,
        },
      ],
      fingerprint: {
        db: { mtime_secs: NOW_LOCAL - 60, mtime_nanos: 0, size: 1024 },
        wal: { mtime_secs: NOW_LOCAL - 60, mtime_nanos: 0, size: 512 },
        shm: null,
      },
    };

    // P13-2：Trae CN 库历史 fixture（详情页宿主读路径；与 master 分库独立）。
    const TRAE_CN_HISTORY_READY: {
      status: string;
      current_user_id: string;
      projects: Array<{ project_id: string; name: string; absolute_path: string | null }>;
      sessions: Array<{
        session_id: string;
        project_id: string;
        title: string;
        message_count: number;
        updated_at_unix_seconds: number;
        deleted: boolean;
        hidden_status: string | null;
        work_mode: string | null;
      }>;
      fingerprint: object;
    } = {
      status: "ready",
      current_user_id: "user-cn-current",
      projects: [{ project_id: "p-t1", name: "Trae 项目", absolute_path: "C:\\work\\trae-demo" }],
      sessions: [
        {
          session_id: "s-cn-1",
          project_id: "p-t1",
          title: "CN 会话一 项目树冒烟",
          message_count: 3,
          updated_at_unix_seconds: NOW_LOCAL - 3600,
          deleted: false,
          hidden_status: null,
          work_mode: "code",
        },
      ],
      fingerprint: {
        db: { mtime_secs: NOW_LOCAL - 30, mtime_nanos: 0, size: 2048 },
        wal: { mtime_secs: NOW_LOCAL - 30, mtime_nanos: 0, size: 256 },
        shm: null,
      },
    };

    // 主库消息预览 fixture（s1 文本 + 任务轨迹两种形态；其余会话单条文本）。
    function makeMasterMessages(sessionId: string) {
      if (sessionId === "s1") {
        return {
          session_id: sessionId,
          status: "ready",
          messages: [
            {
              message_id: "m1",
              role: "user",
              message_type: "general",
              created_at_unix_seconds: NOW_LOCAL - 2 * DAY,
              content: { kind: "text", text: "如何跨账号接力这条会话？", step_count: 0, thoughts: [] },
            },
            {
              message_id: "m2",
              role: "assistant",
              message_type: "general",
              created_at_unix_seconds: NOW_LOCAL - 2 * DAY + 60,
              content: { kind: "text", text: "通过主库交接把记录转移给接收账号。", step_count: 0, thoughts: [] },
            },
            {
              message_id: "m5",
              role: "assistant",
              message_type: "task",
              created_at_unix_seconds: NOW_LOCAL - DAY,
              content: {
                kind: "task_trace",
                text: "",
                step_count: 2,
                thoughts: ["检索主库会话索引", "写入接力台账"],
              },
            },
          ],
        };
      }
      return {
        session_id: sessionId,
        status: "ready",
        messages: [
          {
            message_id: `m-${sessionId}`,
            role: "user",
            message_type: "general",
            created_at_unix_seconds: NOW_LOCAL - DAY,
            content: { kind: "text", text: `会话 ${sessionId} 的合成消息。`, step_count: 0, thoughts: [] },
          },
        ],
      };
    }

    // P5-2：主库环境档案 mock（get_environment_state / launch_master_library /
    // switch_master_account）。切号成功后当前账号原地转移，供「使用中」标记断言。
    let envCurrentProfileId: string | null = "profile-current";
    // P5-4：主库备份链 mock（初始 2 份；手动备份追加）。
    const NOW = Math.floor(Date.now() / 1000);
    let masterBackups = [
      { stamp_unix_seconds: NOW - 86400, total_bytes: 2 * 1024 * 1024, has_wal: true },
      { stamp_unix_seconds: NOW - 5 * 86400, total_bytes: 512 * 1024, has_wal: false },
    ];

    // P5-8b：插件 tab 可变状态（装/卸/吸收直接改，刷新后列表与对账条联动）。
    // 必须声明在 mockInvoke 外：函数体内的 let 每次调用都会重新初始化，
    // 状态无法跨调用保持（对账吸收断言会失败）。
    let pluginInstalled = [
      {
        record_id: "plug-rec-1",
        marketplace_plugin_id: "plug-uuid-1",
        name: "lark-suite",
        display_name: "飞书协作",
        version: "1.4.0",
        registry: "trae-remote-official",
        builtin: false,
      },
      {
        record_id: "plug-rec-2",
        marketplace_plugin_id: null,
        name: "builtin-browser",
        display_name: "浏览器控制",
        version: "0.0.0",
        registry: "builtin",
        builtin: true,
      },
      // 仅此账号：云端已装但不在环境清单（in_manifest=false → 仅此账号标签）。
      {
        record_id: "plug-rec-3",
        marketplace_plugin_id: "plug-uuid-3",
        name: "seedance",
        display_name: "视频生成",
        version: "1.0.2",
        registry: "trae-remote-official",
        builtin: false,
      },
    ];
    let pluginManifest = [
      {
        marketplace_plugin_id: "plug-uuid-1",
        name: "lark-suite",
        display_name: "飞书协作",
        version: "1.4.0",
        registry: "trae-remote-official",
        installed_in_cloud: true,
      },
      // 对账偏移：TRAE 内手动卸（清单有、云端无）。
      {
        marketplace_plugin_id: "plug-uuid-4",
        name: "seedream",
        display_name: "图片生成",
        version: "0.9.1",
        registry: "trae-remote-official",
        installed_in_cloud: false,
      },
    ];
    const PLUGIN_MARKET = [
      {
        plugin_id: "plug-uuid-1",
        name: "lark-suite",
        display_name: "飞书协作",
        description: "合成市场条目：消息、文档与审批",
        registry: "trae-remote-official",
        categories: ["collaboration"],
        category_key: "collaboration",
        category_name: "协作工具",
      },
      {
        plugin_id: "plug-uuid-5",
        name: "code-graph",
        display_name: "代码图谱",
        description: "合成市场条目：仓库结构可视化",
        registry: "trae-remote-official",
        categories: ["devtools"],
        category_key: "devtools",
        category_name: "开发工具",
      },
    ];

    // ADR-0031 登录设备面板 fixture：两行设备（一本机一非本机），保证任何 e2e
    // 流程碰到面板不挂；device_id 仅作为内部定位，不进入断言与截图文案。
    // 可变状态（必须在 mockInvoke 外声明）：clear_remote_device 退出成功后
    // 删除对应行，供「列表刷新后少一行」断言（与 pluginInstalled 同理）。
    let remoteDevices = [
      {
        device_id: "dev-mock-local",
        device_type: "IDE_PC",
        device_name: "本机设备",
        bound_products: ["Trae CN", "TRAE SOLO"],
        last_active_at: Date.now(),
        is_local: true,
      },
      {
        device_id: "dev-mock-mobile",
        device_type: "MOBILE",
        device_name: "移动设备",
        bound_products: ["TRAE 移动端"],
        last_active_at: Date.now() - 3 * 3600 * 1000,
        is_local: false,
      },
    ];

    // P13-2：Trae CN 归并可变状态（必须在 mockInvoke 外声明）——
    // 归并成功后入口行从清单移除。P15-10：归并 e2e 随只读根 UI 入口删除，
    // 场景开关（原 traeCnMergeEntry）一并移除；fixture 清单保持空，
    // 归并命令 mock 保留以镜像后端命令契约。
    let traeCnForeignProjects: Array<{
      project_id: string;
      name: string;
      absolute_path: string;
      session_count: number;
      message_count: number;
    }> = [];

    // ===== P2b WorkBuddy 域 fixture（场景开关 workbuddy: true 才启用）=====
    // 既有 4 个 spec 不传该开关：产品切换器与下列命令保持"未模拟"状态，
    // 原有行为一字不动（未知命令照旧抛错，切换器照旧不渲染）。
    const WB_ACCOUNTS = [
      {
        profile_id: "wb-profile-1",
        account_id: "wb-uid-1",
        screen_name: "WB 账号甲",
        domain: "workbuddy.example",
        access_token_expires_at_unix_seconds: NOW_LOCAL + 10 * DAY,
        refresh_token_expires_at_unix_seconds: NOW_LOCAL + 100 * DAY,
        minted_at_unix_seconds: NOW_LOCAL - 5 * DAY,
        last_updated_at_unix_seconds: NOW_LOCAL - DAY,
        display_name: "",
        archived: false,
        masked_phone: "133****1304",
      },
      {
        profile_id: "wb-profile-2",
        account_id: "wb-uid-2",
        screen_name: "WB 账号乙",
        domain: "workbuddy.example",
        access_token_expires_at_unix_seconds: NOW_LOCAL + 4 * DAY,
        refresh_token_expires_at_unix_seconds: NOW_LOCAL + 90 * DAY,
        minted_at_unix_seconds: NOW_LOCAL - 3 * DAY,
        last_updated_at_unix_seconds: NOW_LOCAL - 2 * DAY,
        display_name: "备用号",
        archived: false,
        masked_phone: "",
      },
    ];
    const WB_PARTICIPATION = [
      { profile_id: "wb-profile-1", screen_name: "WB 账号甲", enabled: true },
      { profile_id: "wb-profile-2", screen_name: "WB 账号乙", enabled: false },
    ];
    const WB_CHECKIN_OVERVIEW = [
      {
        profile_id: "wb-profile-1",
        screen_name: "WB 账号甲",
        today_checked_in: true,
        streak_days: 3,
        daily_credit: 200,
        total_credits: 600,
        credits_balance: 1600,
        credits_total: 2000,
        balance_error: null,
        checkin_dates: ["2026-10-22"],
        masked_phone: "133****1304",
        error: null,
      },
      {
        profile_id: "wb-profile-2",
        screen_name: "WB 账号乙",
        today_checked_in: false,
        streak_days: 1,
        daily_credit: 200,
        total_credits: 200,
        credits_balance: 400,
        credits_total: 600,
        balance_error: null,
        checkin_dates: [],
        masked_phone: null,
        error: null,
      },
    ];
    const WB_SESSION_HEALTH = {
      status: "active",
      uid: "wb-uid-1",
      uin: "10001",
      access_expires_at_unix_seconds: NOW_LOCAL + 10 * DAY,
      refresh_expires_at_unix_seconds: NOW_LOCAL + 100 * DAY,
      domain: "workbuddy.example",
      captured_in_pool: true,
    };
    const WB_LIBRARY_STATS = {
      account_count: 2,
      session_count: 16,
      soft_deleted_session_count: 1,
      project_count: 4,
      projects_dir_bytes: 32768,
      last_active_unix_seconds: NOW_LOCAL - 3600,
    };
    const WB_LIBRARY_GROUPS = [
      {
        cwd: "C:\\work\\alpha",
        escaped_dir: "c--work-alpha",
        session_count: 2,
        last_active_unix_seconds: NOW_LOCAL - 7200,
        sessions: [
          { session_id: "wb-s1", title: "会话甲", transport: "local", deleted: false, last_active_unix_seconds: NOW_LOCAL - 7200 },
          { session_id: "wb-s2", title: "会话乙", transport: "cloud", deleted: false, last_active_unix_seconds: NOW_LOCAL - 9000 },
        ],
      },
    ];
    // 当前产品指针（可变）：set_current_product 写入，get_current_product 回读。
    let currentProductId = "trae_cn";

    // mock invoke 实现：根据 activeScenario 返回合成数据
    async function mockInvoke(cmd: string, args?: any) {
      const scn = (window as any).__activeScenario || {};
      (window as any).__mockCommandCalls.push(cmd);
      // ADR-0025 库实例参数化：所有库命令按 libraryId 路由（V1 唯一 master）。
      const assertMasterLibrary = () => {
        if (args?.libraryId !== "master") {
          throw new Error(`mock bridge: 未知库实例 ${args?.libraryId}`);
        }
      };
      if (cmd === "get_workspace_state") {
        if (scn.production) return PRODUCTION_WS;
        return WS;
      }
      // ===== P2b 产品切换器 + WorkBuddy 域命令桩（仅 workbuddy 场景启用）=====
      // 开关关闭时保持"未模拟命令"语义（抛错），既有 spec 行为不变。
      if (scn.workbuddy) {
        if (cmd === "list_products") {
          return [
            { product_id: "trae_cn", display_name: "TRAE" },
            { product_id: "workbuddy", display_name: "WorkBuddy" },
          ];
        }
        if (cmd === "get_current_product") {
          return {
            product_id: currentProductId,
            display_name: currentProductId === "workbuddy" ? "WorkBuddy" : "TRAE",
          };
        }
        if (cmd === "set_current_product") {
          // 只写指针（与后端语义一致：不动任何凭据/账号数据）。
          currentProductId = String(args?.productId ?? "trae_cn");
          return null;
        }
        // ---- WorkBuddy 账号页 ----
        if (cmd === "get_workbuddy_session_health") return WB_SESSION_HEALTH;
        if (cmd === "check_workbuddy_login_health") {
          return { status: WB_SESSION_HEALTH.status, live_status: "verified" };
        }
        if (cmd === "list_workbuddy_accounts") return WB_ACCOUNTS;
        if (cmd === "get_workbuddy_checkin_overview") {
          // profileId 为空 = 全池批查；非空 = 单账号（不在池内整体报错，与后端一致）。
          if (args?.profileId == null) return WB_CHECKIN_OVERVIEW;
          const row = WB_CHECKIN_OVERVIEW.find((item) => item.profile_id === args.profileId);
          if (!row) throw new Error("workbuddy_auto_checkin_account_missing");
          return [row];
        }
        if (cmd === "list_workbuddy_checkin_accounts") return WB_PARTICIPATION;
        if (cmd === "get_workbuddy_auto_checkin_status") {
          return {
            enabled: true,
            daily_time_hhmm: "09:30",
            ledger: { date: "2026-10-22", running: false, total: 2, completed: 1, failed: 0, skipped: 1 },
            accounts: WB_PARTICIPATION,
          };
        }
        // ---- WorkBuddy 总览 / 库页 ----
        if (cmd === "get_workbuddy_library_stats") return WB_LIBRARY_STATS;
        // includeDeleted / userId 过滤在本 fixture 中不改变结果（单组两会话，
        // 软删行不参与本批断言）；保留入参读取以镜像命令契约。
        if (cmd === "get_workbuddy_library_history") {
          void args?.userId;
          void args?.includeDeleted;
          return WB_LIBRARY_GROUPS;
        }
        if (cmd === "get_workbuddy_session_messages") {
          return {
            session_id: String(args?.sessionId ?? ""),
            messages: [
              { index: 0, kind: "user", role: "user", timestamp_unix_ms: NOW_LOCAL * 1000, text: "合成提问" },
              { index: 1, kind: "assistant", role: "assistant", timestamp_unix_ms: NOW_LOCAL * 1000 + 1, text: "合成回答" },
            ],
            skipped_lines: 0,
            body_missing: false,
          };
        }
        if (cmd === "get_workbuddy_library_checkup") {
          return {
            orphan_body_files: [],
            missing_body_count: 0,
            missing_body_samples: [],
            soft_deleted_session_count: 1,
            foreign_dirs: [],
            cwd_merge_candidates: [],
          };
        }
        if (cmd === "get_workbuddy_probe_info") {
          return {
            running: true,
            process_count: 1,
            app: "WorkBuddy",
            version: "1.0.0-mock",
            platform: "windows",
            install_path: "C:\\Program Files\\WorkBuddy",
            install_source: "common_path",
            data_root: "C:\\Users\\fixture\\.workbuddy\\app",
          };
        }
        // ---- WorkBuddy 备份链 ----
        if (cmd === "list_workbuddy_backups") {
          return { backup_dir: "C:\\TRAE\\storage\\workbuddy-backups", backups: [] };
        }
        // ---- 写命令（本批 spec 不触发，保留桩以镜像命令契约）----
        if (cmd === "capture_workbuddy_account") return WB_ACCOUNTS[0];
        if (cmd === "refresh_workbuddy_account") {
          // P1-2：只刷当前登录账号，回执带目标账号标识。
          return {
            renewed: false,
            access_expires_at_unix_seconds: NOW_LOCAL + 10 * DAY,
            refresh_expires_at_unix_seconds: NOW_LOCAL + 100 * DAY,
            account_id: WB_ACCOUNTS[0].account_id,
            display_name: WB_ACCOUNTS[0].screen_name,
          };
        }
        if (cmd === "set_workbuddy_account_display_name") return WB_ACCOUNTS[0];
        if (cmd === "set_workbuddy_account_archived") return WB_ACCOUNTS[0];
        if (cmd === "set_workbuddy_account_auto_checkin") return null;
        if (cmd === "set_workbuddy_auto_checkin_settings") return null;
      }
      if (cmd === "get_product_identity_state") {
        return [
          {
            product_id: "work_cn",
            display_name: "TRAE",
            identity_status: "recognized",
            credential_status: "managed_by_work",
            relation_to_work: "current_product",
          },
          {
            product_id: "trae_cn",
            display_name: "TRAE",
            identity_status: "unknown",
            credential_status: "need_authorization",
            relation_to_work: "unknown",
          },
        ];
      }
      if (cmd === "get_product_operation_states") {
        const productId = args?.productId === "trae_cn" ? "trae_cn" : "work_cn";
        const libraryId = typeof args?.libraryId === "string" ? args.libraryId : null;
        const defaults: Partial<Record<MockProductOperationId, OperationReadiness>> =
          productId === "trae_cn"
            ? {
                "library.archive": "pending",
                "library.delete": "absent",
                "library.work_project_merge": "absent",
                "library.trae_cn_project_merge": "pending",
              }
            : {
                "library.archive": "ready",
                "library.delete": "ready",
                "library.work_project_merge": "ready",
                "library.trae_cn_project_merge": "absent",
              };
        const operations = (
          [
            "library.archive",
            "library.delete",
            "library.work_project_merge",
            "library.trae_cn_project_merge",
          ] as const
        ).flatMap((operationId) => {
          const state = scn.operationReadiness?.[operationId] ?? defaults[operationId];
          return state
            ? [{
                operation_id: operationId,
                state,
                reason: state === "ready" ? "测试场景已配置此操作可用。" : "当前测试场景未验收此操作。",
                evidence_ref: null,
              }]
            : [];
        });
        return {
          product_id: productId,
          library_id: libraryId,
          operations,
        } satisfies ProductOperationSnapshotDto;
      }
      // P15-10 单产品塌缩：适配器账号路径不再由生产 UI 触达（remote-devices
      // e2e 已改走完整账号事务路径），此处仅保留空契约避免未知命令报错。
      if (cmd === "list_trae_cn_accounts") return [];
      if (cmd === "check_trae_cn_account_health") return [];
      if (cmd === "begin_trae_cn_login") {
        return { login_url: "https://www.trae.cn/authorization?auth_from=trae", attempt_id: 1 };
      }
      if (cmd === "complete_trae_cn_login") {
        return { profile_id: "trae-cn-profile", screen_name: "Trae CN 测试账号", avatar_url: "" };
      }
      if (cmd === "switch_trae_cn_account") return [];
      // ADR-0031 登录设备面板：设备行取自可变 fixture（退出后少一行）。
      if (cmd === "list_remote_devices") {
        return {
          profile_id: "trae-cn-profile",
          account_label: "Trae CN 测试账号",
          used_count: remoteDevices.length,
          max_count: 10,
          devices: remoteDevices,
        };
      }
      // ADR-0031 决策 3/4 后端防线模拟：目标是本机设备直接拒绝（稳定原因码），
      // 其余设备从 fixture 删除（下次 list 即少一行）。
      if (cmd === "clear_remote_device") {
        const targetId = String(args?.deviceId ?? "");
        if (targetId === "dev-mock-local") {
          throw new Error("remote_device_local_device_targeted");
        }
        if (!remoteDevices.some((device) => device.device_id === targetId)) {
          throw new Error("remote_device_device_not_found");
        }
        remoteDevices = remoteDevices.filter((device) => device.device_id !== targetId);
        return null;
      }
      if (cmd === "get_managed_account_state") return MANAGED_ACCOUNT_STATE;
      if (cmd === "get_checkin_capability") {
        const realHttpEnabled = scn.realHttp === true;
        return {
          enabled: !scn.production || realHttpEnabled,
          transport: realHttpEnabled ? "real_http" : scn.production ? "disabled" : "fixture",
          real_http_enabled: realHttpEnabled,
          message: realHttpEnabled
            ? "真实签到能力已启用；凭据刷新使用当前设备换发，不会打开新的 OAuth 登录。"
            : scn.production
            ? "真实签到未启用；当前版本只开放主库历史与账号切换。"
            : "当前为 fixture transport，仅用于验收签到流程；不会访问远程服务。",
        };
      }
      if (cmd === "get_checkin_overview") return CHECKIN_OVERVIEW;
      if (cmd === "refresh_checkin_credentials") {
        if (scn.realHttp !== true) throw new Error("checkin_http_disabled");
        const ids = Array.isArray(args?.profileIds) ? args.profileIds : [];
        return ids.map((profileId: string) => {
          const entry = CHECKIN_OVERVIEW.find((item) => item.profile_id === profileId);
          return {
            profile_id: profileId,
            screen_name: entry?.screen_name ?? "",
            refreshed: Boolean(entry),
            error_code: entry ? null : "credential_missing",
          };
        });
      }
      if (cmd === "get_trae_instance_states") {
        return (args?.profileIds ?? []).map((profileId: string) => ({
          profile_id: profileId,
          running: false,
          login_state: "uninitialized",
        }));
      }
      if (cmd === "launch_trae_instance") {
        return { outcome: "launched", login_state: "logged_in" };
      }
      if (cmd === "close_trae_instance") {
        return { outcome: "closed" };
      }
      // P5-2：主库环境命令（环境页数据源 + 切号弹层回执）。
      if (cmd === "get_environment_state") {
        const current = ACCOUNTS.find((entry) => entry.profile_id === envCurrentProfileId);
        return {
          env_id: "master",
          current_profile_id: envCurrentProfileId,
          current_account_name: current?.screen_name ?? null,
          observed_profile_id: envCurrentProfileId,
          data_dir: "C:\\TraeSync\\data\\environments\\master",
          running: false,
          login_state: "logged_in",
          created_at_unix_seconds: 1750000000,
        };
      }
      if (cmd === "launch_master_library") {
        return { outcome: "launched", login_state: "logged_in" };
      }
      if (cmd === "preview_master_switch_plugins") {
        // 默认无差异（aborted）：弹层静默直过切号；确认分支由组件测试覆盖。
        return {
          source_count: 0,
          target_count: 0,
          install_names: [],
          remove_names: [],
          aborted: true,
        };
      }
      if (cmd === "switch_master_account") {
        const target = ACCOUNTS.find((entry) => entry.profile_id === args?.profileId);
        if (!target) throw new Error("trae_profile_invalid");
        const fromProfileId = envCurrentProfileId;
        envCurrentProfileId = target.profile_id;
        return {
          profile_id: target.profile_id,
          to_user_id: target.account_id,
          from_user_id: fromProfileId,
          transferred_projects: 2,
          removed_mirror_rows: 0,
          switched_sessions: 5,
          backup_path: "C:\\TraeSync\\data\\environments\\master\\.switch-bak-20260851",
          relay_ledger_written: true,
          plugin_sync: {
            source_count: 0,
            installed: 0,
            removed: 0,
            failed: 0,
            skipped: 0,
            aborted: false,
          },
          relaunch_outcome: "launched",
        };
      }
      // P5-4 主库统计与备份链（环境页统计格 / 设置页备份分区数据源）。
      if (cmd === "get_master_library_stats") {
        return {
          status: "ready",
          current_user_id: ACCOUNTS.find((entry) => entry.profile_id === envCurrentProfileId)?.account_id ?? null,
          project_count: 4,
          session_count: 16,
          message_count: 128,
          participating_account_count: 5,
          last_active_unix_seconds: Math.floor(Date.now() / 1000) - 5600,
          size_bytes: 712 * 1024 * 1024,
        };
      }
      if (cmd === "get_master_backup_chain") {
        return { backups: [...masterBackups], backup_dir: "C:\\TraeSync\\data\\environments\\master\\ModularData\\ai-agent", keep_policy: 5 };
      }
      if (cmd === "create_master_backup") {
        // 手动备份语义：追加新条目（create_new 永不覆盖），徽章计数随之 +1。
        masterBackups.push({
          stamp_unix_seconds: Math.floor(Date.now() / 1000),
          total_bytes: 5 * 1024 * 1024,
          has_wal: false,
        });
        return "C:\\TraeSync\\data\\environments\\master\\ModularData\\ai-agent\\.switch-bak-manual";
      }
      // ===== 库对话面板（G21/G22，ADR-0025：命令带 libraryId）=====
      if (cmd === "get_master_history") {
        const mode = scn.masterHistory ?? "ready";
        // P13-2：Trae CN 库分流（详情页宿主读路径，独立 fixture）。
        if (args?.libraryId === "trae_cn") {
          if (
            mode === "ready" &&
            args?.previous &&
            JSON.stringify(args.previous) === JSON.stringify(TRAE_CN_HISTORY_READY.fingerprint)
          ) {
            return {
              status: "unchanged",
              current_user_id: null,
              projects: [],
              sessions: [],
              fingerprint: TRAE_CN_HISTORY_READY.fingerprint,
            };
          }
          if (mode === "ready") {
            return {
              ...TRAE_CN_HISTORY_READY,
              sessions: TRAE_CN_HISTORY_READY.sessions.map((session) => ({ ...session })),
            };
          }
          return {
            status: mode,
            current_user_id: null,
            projects: [],
            sessions: [],
            fingerprint: TRAE_CN_HISTORY_READY.fingerprint,
          };
        }
        assertMasterLibrary();
        // 指纹预检：previous 与当前指纹一致 → unchanged（前端维持现有列表）。
        if (
          mode === "ready" &&
          args?.previous &&
          JSON.stringify(args.previous) === JSON.stringify(MASTER_HISTORY_READY.fingerprint)
        ) {
          return {
            status: "unchanged",
            current_user_id: null,
            projects: [],
            sessions: [],
            fingerprint: MASTER_HISTORY_READY.fingerprint,
          };
        }
        if (mode === "ready") {
          // 返回浅拷贝（新引用）：归档/恢复/删除/合并 mock 会改写 sessions，
          // 同一引用会被 React 状态比较 bail out，列表不刷新。
          return {
            ...MASTER_HISTORY_READY,
            sessions: MASTER_HISTORY_READY.sessions.map((session) => ({ ...session })),
          };
        }
        return {
          status: mode,
          current_user_id: null,
          projects: [],
          sessions: [],
          fingerprint: MASTER_HISTORY_READY.fingerprint,
        };
      }
      if (cmd === "get_relay_ledger") {
        // P13-2：CN 详情页加载即随行拉台账——mock 返回空（只读浏览形态）。
        if (args?.libraryId === "trae_cn") return [];
        assertMasterLibrary();
        return RELAY_LEDGER;
      }
      // ===== 会话批量操作（归档 / 恢复 / 删除 / 合并，均带 libraryId）=====
      // 可变副本：归档/恢复只在一次 apply 中改 hidden_status，刷新后两栏联动。
      if (cmd === "apply_master_archive_changes") {
        // P13-3：归档/恢复对 trae_cn 库放行（可变状态改 CN fixture 的
        // hidden_status，与 master 先例同构）；其余非 master 库仍拒绝
        // （守卫镜像与后端同构：CN 仅开放归档，删除/合并命令仍 master-only）。
        const isTraeCn = args?.libraryId === "trae_cn";
        if (!isTraeCn) assertMasterLibrary();
        const target = isTraeCn ? TRAE_CN_HISTORY_READY : MASTER_HISTORY_READY;
        const archiveIds = new Set(
          Array.isArray(args?.archiveSessionIds) ? args.archiveSessionIds : [],
        );
        const restoreIds = new Set(
          Array.isArray(args?.restoreSessionIds) ? args.restoreSessionIds : [],
        );
        let archived = 0;
        let restored = 0;
        for (const session of target.sessions) {
          if (
            archiveIds.has(session.session_id) &&
            !session.deleted &&
            session.hidden_status === null
          ) {
            session.hidden_status = "voice_discussion";
            archived += 1;
          } else if (
            restoreIds.has(session.session_id) &&
            session.hidden_status === "voice_discussion"
          ) {
            session.hidden_status = null;
            restored += 1;
          }
        }
        return {
          archived_sessions: archived,
          restored_sessions: restored,
          relaunch_outcome: "launched",
        };
      }
      if (cmd === "delete_master_sessions") {
        assertMasterLibrary();
        const ids = new Set(Array.isArray(args?.sessionIds) ? args.sessionIds : []);
        let deletedMessages = 0;
        MASTER_HISTORY_READY.sessions = MASTER_HISTORY_READY.sessions.filter(
          (session: { session_id: string; message_count: number }) => {
            if (ids.has(session.session_id)) {
              deletedMessages += session.message_count;
              return false;
            }
            return true;
          },
        );
        return {
          deleted_sessions: ids.size,
          deleted_messages: deletedMessages,
          removed_projects: 0,
          backup_path: "C:\\TraeSync\\data\\environments\\master\\ModularData\\ai-agent\\.switch-bak-del",
        };
      }
      if (cmd === "merge_master_projects") {
        // G22 项目合并：源项目全部会话改挂保留项目，移空的项目清理。
        // 移动量口径与前端弹层规模一致（mergeSessionCounts：含已归档、不含已删除）。
        assertMasterLibrary();
        const sourceIds = new Set(Array.isArray(args?.sourceProjectIds) ? args.sourceProjectIds : []);
        const targetId = String(args?.targetProjectId ?? "");
        if (sourceIds.size === 0 || !targetId || sourceIds.has(targetId)) {
          throw new Error("mock bridge: merge_master_projects 参数不合法");
        }
        let moved = 0;
        for (const session of MASTER_HISTORY_READY.sessions) {
          if (sourceIds.has(session.project_id) && !session.deleted) {
            session.project_id = targetId;
            moved += 1;
          }
        }
        const before = MASTER_HISTORY_READY.projects.length;
        MASTER_HISTORY_READY.projects = MASTER_HISTORY_READY.projects.filter(
          (project: { project_id: string }) => !sourceIds.has(project.project_id),
        );
        return {
          moved_sessions: moved,
          removed_projects: before - MASTER_HISTORY_READY.projects.length,
        };
      }
      if (cmd === "get_master_session_messages") {
        assertMasterLibrary();
        // bulk 场景：按 offset 模拟后端分页，覆盖 2000 条窗口与向上加载。
        if (scn.sessionMessages === "bulk") {
          const offset = Number(args?.offset ?? 0);
          if (offset > 0) {
            return {
              session_id: String(args?.sessionId ?? ""),
              status: "ready",
              has_more: false,
              messages: [
                {
                  message_id: "bulk-older-0",
                  role: "user",
                  message_type: "general",
                  created_at_unix_seconds: NOW_LOCAL - 2001 * 60,
                  content: { kind: "text", text: "更早的合成消息", step_count: 0, thoughts: [] },
                },
              ],
            };
          }
          return {
            session_id: String(args?.sessionId ?? ""),
            status: "ready",
            has_more: true,
            messages: Array.from({ length: 2000 }, (_, index) => ({
              message_id: `bulk-${index}`,
              role: index % 2 === 0 ? "user" : "assistant",
              message_type: "general",
              created_at_unix_seconds: NOW_LOCAL - (2000 - index) * 60,
              content: { kind: "text", text: `合成消息 ${index + 1}`, step_count: 0, thoughts: [] },
            })),
          };
        }
        return makeMasterMessages(String(args?.sessionId ?? ""));
      }
      // ===== P5-8b 插件 tab（ADR-0025 环境插件清单）=====
      // 状态与市场目录见 mockInvoke 外的 pluginInstalled/pluginManifest/PLUGIN_MARKET。
      if (cmd === "get_plugin_tab_state") {
        const manifestIds = new Set(pluginManifest.map((entry) => entry.marketplace_plugin_id));
        const cloudIds = new Set(
          pluginInstalled
            .map((item) => item.marketplace_plugin_id)
            .filter((id) => id !== null),
        );
        return {
          installed: pluginInstalled.map((item) => ({
            ...item,
            in_manifest:
              item.marketplace_plugin_id !== null &&
              manifestIds.has(item.marketplace_plugin_id),
          })),
          manifest: pluginManifest.map((entry) => ({
            ...entry,
            installed_in_cloud: cloudIds.has(entry.marketplace_plugin_id),
          })),
          // ADR-0026：卸载确认文案的账号数（已知账号 = mock 池 2 个）。
          known_account_count: 2,
        };
      }
      if (cmd === "browse_plugin_market") return PLUGIN_MARKET;
      if (cmd === "install_plugin") {
        const pluginId = String(args?.pluginId ?? "");
        const market = PLUGIN_MARKET.find((entry) => entry.plugin_id === pluginId);
        if (!market) throw new Error("plugin_install_failed");
        pluginInstalled = [
          ...pluginInstalled,
          {
            record_id: `plug-rec-${pluginId}`,
            marketplace_plugin_id: pluginId,
            name: market.name,
            display_name: market.display_name,
            version: "1.0.0",
            registry: market.registry,
            builtin: false,
          },
        ];
        pluginManifest = [
          ...pluginManifest,
          {
            marketplace_plugin_id: pluginId,
            name: market.name,
            display_name: market.display_name,
            version: "1.0.0",
            registry: market.registry,
            installed_in_cloud: true,
          },
        ];
        return null;
      }
      if (cmd === "uninstall_plugin_everywhere") {
        // ADR-0026 决策 2：当前账号卸载 + 清单移除 + 其他账号逐个 fail-soft 传播。
        const recordId = String(args?.recordId ?? "");
        const item = pluginInstalled.find((entry) => entry.record_id === recordId);
        if (!item) throw new Error("plugin_not_found");
        if (item.builtin) throw new Error("plugin_builtin_uninstallable");
        pluginInstalled = pluginInstalled.filter((entry) => entry.record_id !== recordId);
        pluginManifest = pluginManifest.filter(
          (entry) => entry.marketplace_plugin_id !== item.marketplace_plugin_id,
        );
        // 逐账号回执：与 mock 账号池一致（2 账号全成功）。
        return {
          accounts: ACCOUNTS.map((entry) => ({
            display_name: entry.screen_name,
            removed: true,
            failed: false,
            error_code: null,
          })),
        };
      }
      // 自动签到设置 + 今日台账（U-4 A1：签到页状态行 e2e 数据源，结构与 AutoCheckinStatusDto 同构）。
      if (cmd === "get_auto_checkin_settings") {
        return {
          enabled: true,
          daily_time_hhmm: "10:00",
          ledger: {
            date: new Date().toISOString().slice(0, 10),
            running: true,
            total: 3,
            completed: 1,
            failed: 0,
            skipped: 0,
          },
        };
      }
      if (cmd === "set_auto_checkin_settings") {
        // 回写后按传入值返回（设置页切换开关后的回读结果）。
        return {
          enabled: !!args?.enabled,
          daily_time_hhmm: String(args?.dailyTimeHhmm ?? "10:00"),
          ledger: null,
        };
      }
      if (cmd === "run_checkin") {
        if (scn.production) throw new Error("checkin_http_disabled");
        const ids = Array.isArray(args?.profileIds) ? args.profileIds : [];
        return {
          total: ids.length,
          completed: ids.length,
          failed: 0,
          cancelled: 0,
          results: ids.map((profileId: string) => ({
            profile_id: profileId,
            outcome: "claimed",
            state: "completed",
            claim_attempted: true,
            before: { enabled: true, checked_in: false, credits: 0, business_code: 0 },
            after: { enabled: true, checked_in: true, credits: 10, business_code: 0 },
            detail_code: null,
            started_at: "2025-07-01T00:00:00.000Z",
            finished_at: "2025-07-01T00:00:01.000Z",
          })),
        };
      }
      if (cmd === "cancel_checkin") return true;
      // ===== P13-2 Trae CN 项目归并：入口清单/规模预览/归并（仅 trae_cn 库） =====
      // 后端守卫在 mock 侧同构：非 trae_cn libraryId 直接拒绝。
      const assertTraeCnLibrary = () => {
        if (args?.libraryId !== "trae_cn") {
          throw new Error("mock bridge: 非法库实例（归并仅开放 trae_cn）");
        }
      };
      if (cmd === "list_trae_cn_foreign_projects") {
        assertTraeCnLibrary();
        return traeCnForeignProjects;
      }
      if (cmd === "preview_trae_cn_project_merge") {
        assertTraeCnLibrary();
        const foreign = traeCnForeignProjects.find(
          (project: { project_id: string }) => project.project_id === String(args?.projectId ?? ""),
        );
        if (!foreign) throw new Error("trae_cn_merge_project_not_found");
        return {
          absolute_path: foreign.absolute_path,
          target_account_name: "Trae CN 测试账号",
          target_exists: false,
          target_session_count: 0,
          sources: [
            {
              user_id: "u-cn-source",
              account_name: "其他来源账号",
              session_count: foreign.session_count,
              message_count: foreign.message_count,
            },
          ],
          total_sessions: foreign.session_count,
          total_messages: foreign.message_count,
        };
      }
      if (cmd === "merge_trae_cn_project") {
        assertTraeCnLibrary();
        const projectId = String(args?.projectId ?? "");
        if (!traeCnForeignProjects.some((project: { project_id: string }) => project.project_id === projectId)) {
          throw new Error("trae_cn_merge_project_not_found");
        }
        traeCnForeignProjects = traeCnForeignProjects.filter(
          (project: { project_id: string }) => project.project_id !== projectId,
        );
        return {
          transferred_projects: 1,
          removed_mirror_rows: 0,
          switched_sessions: 2,
          moved_messages: 9,
          backup_path: "C:\\Trae CN\\ModularData\\ai-agent\\.switch-bak-p13",
          relay_ledger_written: true,
        };
      }
      if (cmd === "refresh_managed_current_account") return MANAGED_ACCOUNT_STATE;
      // ===== P11-5 主库体检整合区块（环境页）：只读报告，静态健康数据 =====
      if (cmd === "get_master_checkup") {
        const current = ACCOUNTS.find((entry) => entry.profile_id === envCurrentProfileId);
        return {
          status: "ready",
          current_account_name: current?.screen_name ?? null,
          accounts: current
            ? [
                {
                  user_id: current.account_id,
                  account_name: current.screen_name,
                  registered: true,
                  current: true,
                  project_count: 3,
                  session_count: 5,
                  empty_project_count: 0,
                },
              ]
            : [],
          orphan_project_count: 0,
          orphan_session_count: 0,
        };
      }
      if (cmd === "get_master_self_check") {
        return {
          level: "healthy",
          checks: [
            { key: "read", status: "passed", summary: "登录数据可读取" },
            { key: "consistency", status: "passed", summary: "工具记录与实际登录一致" },
            { key: "switchability", status: "passed", summary: "主库已关闭，可进行切换" },
            { key: "deep", status: "passed", summary: "接力记录可读取" },
          ],
          current_account_name: null,
          observed_account_name: null,
          can_repair: false,
        };
      }
      // ===== P11-5 库归档草稿（工具管理数据 mock：页面级内存 map，每库一键）=====
      if (cmd === "get_archive_draft") {
        const drafts: Map<string, unknown> =
          (window as any).__archiveDrafts ?? new Map();
        return (
          drafts.get(args?.libraryId) ?? { archive_session_ids: [], restore_session_ids: [] }
        );
      }
      if (cmd === "set_archive_draft") {
        const drafts: Map<string, unknown> =
          (window as any).__archiveDrafts ?? new Map();
        (window as any).__archiveDrafts = drafts;
        // 空草稿 = 两个意图列表都为空（与后端 ArchiveDraftRecord::is_empty 同义）。
        const hasArchive = Array.isArray(args?.archiveSessionIds) && args.archiveSessionIds.length > 0;
        const hasRestore = Array.isArray(args?.restoreSessionIds) && args.restoreSessionIds.length > 0;
        if (!hasArchive && !hasRestore) {
          drafts.delete(args?.libraryId);
        } else {
          drafts.set(args?.libraryId, {
            archive_session_ids: hasArchive ? [...args.archiveSessionIds] : [],
            restore_session_ids: hasRestore ? [...args.restoreSessionIds] : [],
          });
        }
        return true;
      }
      // Tauri event 插件 command 只返回句柄，不产生真实事件；页面会继续用轮询兜底。
      if (cmd === "plugin:event|listen") return 0;
      if (cmd === "plugin:event|unlisten") return null;
      throw new Error(`mock bridge: 未模拟命令 ${cmd}`);
    }

    // 安装 Tauri internals mock——Tauri 2 invoke 通过此入口
    const tauriEventCallbacks = new Map<number, (event: unknown) => void>();
    let tauriCallbackId = 0;
    (window as any).__TAURI_INTERNALS__ = {
      invoke: mockInvoke,
      // @tauri-apps/api/event 的 listen 在 invoke('plugin:event|listen') 前求值
      // transformCallback 注册事件回调——缺失会使 await listen 整体拒绝（P13-2）。
      transformCallback: (callback: (event: unknown) => void, once?: boolean) => {
        const id = ++tauriCallbackId;
        tauriEventCallbacks.set(id, once
          ? (event: unknown) => {
              tauriEventCallbacks.delete(id);
              callback(event);
            }
          : callback);
        return id;
      },
      // 其他可能被 @tauri-apps/api 调用的入口
      convertFileSrc: (p: string) => p,
    };
    // 事件退订入口（P2b）：@tauri-apps/api/event 的 _unlisten 直接调用
    // window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener；缺这个全局时
    // 组件卸载/产品切换触发的 unlisten 会抛 TypeError（console error）。
    // 与官方 @tauri-apps/api/mocks 同形：按 id 摘掉回调即可，不影响命令返回。
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (event: string, eventId: number) => {
        void event;
        tauriEventCallbacks.delete(eventId);
      },
    };
  },
  { scenario },
);
}

/**
 * 在测试运行时切换场景（不重新加载页面）。
 */
export async function setScenario(page: Page, scenario: MockScenario) {
  await page.evaluate((scn) => {
    (window as any).__setScenario(scn);
  }, scenario);
}
