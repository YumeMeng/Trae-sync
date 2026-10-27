import { LIBRARY_TEXTS, fillLibraryText, type CheckupView, type LibraryActionView } from "../config";

/**
 * WB 库体检卡（P4e-8b-1，从 LibraryPage 抽出）：五项 + 归并候选入口 + 立即体检。
 * WB 无库信息 tab，故本卡落正文（旧 WorkBuddyLibraryPage WB421-481）；文案、锚点、禁用理由全部取自视图。
 * 本层只渲染并回调 onAction，不取数、不判断产品。
 *
 * P2-345（WB-AUDIT-B §二.6）：归并入口此前只渲染 candidates、丢弃 builder 产出的
 * mergeEntries（含 disabledReason/testId），导致归并进行中按钮不转禁用、锚点也另起一套。
 * 现与其它按钮同口径：disabledReason 非空即禁用 + 悬浮说明（title 优先 disabledReason，其次 hint）。
 */

/** 归并入口缺省派生（视图未给 mergeEntries 时沿用旧 WB447-463 的锚点与文案口径）。 */
const mergesOf = (view: CheckupView): readonly LibraryActionView[] => view.mergeEntries ?? view.candidates.map((group) => ({
  id: `merge-${group.canonical}`, label: fillLibraryText(LIBRARY_TEXTS.wbMergeEntry, { cwd: group.canonical }), kind: "ghost",
  testId: `workbuddy-library-merge-${group.variants.length + 1}`, disabledReason: null, busyLabel: null,
  hint: fillLibraryText(LIBRARY_TEXTS.wbMergeHint, { count: group.variants.length, cwd: group.canonical }),
}));

export function WbCheckupCard({ view, onAction }: { readonly view: CheckupView; readonly onAction: (actionId: string) => void }) {
  const merges = mergesOf(view);
  return (
    <div className="workbuddy-card" data-testid={view.testId}>
      <div className="workbuddy-card__title">{view.title}</div>
      {view.items.length > 0 ? (
        <ul className="account-center__checkin-results">
          {view.items.map((item) => (
            <li key={item.id} title={item.hint ?? undefined}><strong>{item.label}</strong><span>{item.value}</span></li>
          ))}
        </ul>
      ) : <p className="account-item__meta">{view.idleNote}</p>}
      <div className="workbuddy-card__actions">
        {merges.map((merge) => (
          <button key={merge.id} className="btn" type="button" onClick={() => onAction(merge.id)}
            disabled={merge.disabledReason !== null} title={merge.disabledReason ?? merge.hint ?? undefined}
            data-testid={merge.testId}>
            {merge.disabledReason !== null ? merge.busyLabel ?? merge.label : merge.label}
          </button>
        ))}
        <button className="btn" type="button" onClick={() => onAction(view.action.id)}
          disabled={view.action.disabledReason !== null} title={view.action.disabledReason ?? undefined}
          data-testid={view.action.testId}>
          {view.action.label}
        </button>
      </div>
    </div>
  );
}
