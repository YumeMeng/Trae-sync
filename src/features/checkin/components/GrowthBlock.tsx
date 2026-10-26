import type { CheckinSnapshot } from "../../../platform/checkin";
import { workbuddyGrowthView } from "../workbuddyGrowth";
import { GrowthSection } from "./GrowthSection";

/**
 * P2-1 成长中心区块的接缝（签到页挂载点）：按快照**数据域**取成长视图，
 * 页面不做产品判断、不持有成长数据。
 *
 * 返回 null 的情形一律静默不渲染（快照未到位 / 非 WB 数据域 / 无成长数据）：
 * 成长中心是签到页的增量区块，读不到不占用主视野。
 */
export function GrowthBlock({
  snapshot,
  onReload,
}: {
  readonly snapshot: CheckinSnapshot | null;
  readonly onReload: () => void;
}) {
  const growth = snapshot !== null && snapshot.kind === "workbuddy"
    ? workbuddyGrowthView(snapshot.workbuddy.growth)
    : null;
  return <GrowthSection growth={growth} onReload={onReload} />;
}
