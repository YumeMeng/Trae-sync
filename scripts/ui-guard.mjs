#!/usr/bin/env node
// ============================================================================
// UI 护栏（docs/architecture/UI-CHARTER.md §3 硬预算 + §4 禁止模式）
// ============================================================================
//
// 八条规则（只读扫描，不改产品代码）：
//   1. 行数预算：src/app、src/features、src/ui 下单文件 > 300 行（后两者当前
//      不存在时自然跳过）。
//   2. 禁止产品分支：src/app、src/features 内出现 isWorkBuddy ? /
//      productId === "workbuddy" / WORKBUDDY_PRODUCT_ID（能力判断必须走
//      capabilities / sectionStates）。
//   3. 字面色值：src/styles 下除 tokens.css 外出现 #hex / rgb( / hsl(。
//   4. 跨 feature 深路径 import：features/<name>/<非 public> 的 from 导入。
//   5. 组件内 invoke(：src/app、src/features、src/components 与根 src/App.tsx
//      内直接调用 Tauri 命令（必须经 platform/ 适配层）。platform/ 是唯一
//      允许出现 invoke( 的层；src/types 为纯类型层，同样豁免（FIX-9）。
//   6. min-height 视口真源：`calc(100vh - …)` 形式的 min-height 全仓只允许
//      出现一处，且必须在 L3 共享控件层 src/styles/components.css（P5-3b）。
//      理由：该值决定两个主面板的高度口径，一旦被页面层再写一份，最终取值
//      就由 @import 顺序决定——四层重排后顺序变化会静默翻转，无其它断言可拦。
//   7. hook 行数预算（宪章 §3 / Standards M-11，FIX-10）：自定义 hook（文件名
//      use*.ts(x)，或位于任意 hooks/ 目录下的源码文件）> 150 行。宪章把上限写成
//      「自定义 hook 150 行 / 拆分为组合 hook」——hook 一旦兼做数据装配、副作用
//      编排与返回值整形三件事，就很难单测，也难在页面间复用。
//   8. feature 目录文件数（宪章 §3，FIX-10）：src/features/<name>/ 递归文件
//      > 25 个。目录膨胀是「同一份 UI 在两个 feature 各写一遍」的兜底信号
//      （宪章 §4.6 明说靠目录预算兜底）。
//
// 基线机制（关键）：宪章规则今天已有一批存量债务，硬拦会让 CI 立刻全红。
// 因此脚本把「当前所有违规」写进 .ui-guard-baseline.json，分两种口径：
//   - 计数型（file-line-budget / 禁止模式 / 字面色值 / invoke / min-height）：
//     按「文件 + 规则」记 count，用完即新增；
//   - 幅度型（hook-line-budget / feature-dir-budget）：记当前超标幅度 budget
//     （hook 行数 / 目录文件数），幅度变大即新增——例如 accounts 40 → 41 文件报错。
//   - 默认运行：只对「不在基线里的新增违规」返回退出码 1，并打印 新增/既有；
//   - --update-baseline：重写基线（债务只增不减必须显式记账，禁止静默漂移；
//     已有条目的 note 原因原样保留，新条目 note 为空，须手工补原因）。
// 白名单：docs/architecture/exceptions.md 里出现的文件路径一律豁免（简单
// 字符串匹配；宪章 §8 登记过的破例才有效）。
//
// 无第三方依赖；注释内容不算违规（先做注释掩码再匹配，行号不变）。
// ============================================================================

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_FILE = ".ui-guard-baseline.json";
const EXCEPTIONS_FILE = "docs/architecture/exceptions.md";
const LINE_BUDGET = 300;
// hook 行数预算（宪章 §3 / Standards M-11，FIX-10）。
const HOOK_LINE_BUDGET = 150;
// 单个 feature 目录文件数预算（宪章 §3，FIX-10）。
const FEATURE_FILE_BUDGET = 25;
// hook 扫描根：宪章把预算写在「自定义 hook」上，不限 feature——src/hooks/ 是
// 同一类债务的旧盲区（FIX-9 对 invoke 补过 App.tsx 与 components 的同类盲区）。
const HOOK_SCAN_ROOTS = ["src/features", "src/hooks"];
// hook 判定：文件名 use*.ts(x)，或位于任意 hooks/ 目录下的源码文件。
const HOOK_FILE_RE = /^use[A-Za-z0-9_-]*\.(?:ts|tsx)$/;
// feature 目录预算的扫描根（<root>/<name>/ 递归计文件）。
const FEATURE_DIR = "src/features";
// 幅度型规则：基线登记的是「当前超标幅度」（hook 行数 / 目录文件数），
// 幅度变大即视为新增债务（例如 accounts 40 文件 → 41 文件必须报错）。
const MAGNITUDE_RULES = new Set(["hook-line-budget", "feature-dir-budget"]);

// 行数预算扫描范围（features / ui 暂不存在时跳过）。
const SOURCE_DIRS = ["src/app", "src/features", "src/ui"];
// 禁止模式（产品分支 / 跨 feature 深路径）扫描范围：宪章 §4.1/§4.3 只约束
// app/ 与 features/，components 与根 App.tsx 不在此列（见 INVOKE_DIRS）。
const PATTERN_DIRS = ["src/app", "src/features"];
// invoke 规则扫描范围（FIX-9 / Standards M-13）：组件与壳层同样不得直接 invoke。
// 旧扫描域只有 app/ + features/，src/components 与根 src/App.tsx 是盲区——
// 散落的直接调用因此长期逃过检查（App.tsx 读工作台状态、切号弹层强制重置、
// 设备面板列表/退出/官方文档入口）。FIX-17 再补 src/hooks 与 src/utils：
// useArchiveDraft 长期直接 invoke(set_archive_draft)，绕过了 platform/library 封装。
const INVOKE_DIRS = ["src/app", "src/features", "src/components", "src/hooks", "src/utils"];
// 目录之外的单文件入口（根 App.tsx）单独计入扫描域。
const INVOKE_ENTRY_FILES = ["src/App.tsx"];
// invoke 白名单：platform/ 是唯一允许 invoke 的层（宪章 §4.4），src/types 是
// 纯类型层（DTO / 命令名联合类型，不含运行时调用）。二者按路径前缀豁免。
const INVOKE_ALLOWED_PREFIXES = ["src/platform/", "src/types/"];
// 字面色值扫描范围（tokens.css 例外）。styles/ 之外的聚合入口
// src/styles.css 是历史盲区（P5-1b 补入）：它承载 .product-badge 家族，
// 只扫目录会让「根目录入口」的色值逃过检查。
const STYLE_DIR = "src/styles";
const STYLE_ENTRY_FILES = ["src/styles.css"];
const TOKEN_FILE = "tokens.css";
// min-height 视口真源的唯一合法归属（P5-3b 四层重排后 = L3 共享控件层）。
const VIEWPORT_MIN_HEIGHT_OWNER = "src/styles/components.css";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const STYLE_EXTENSIONS = new Set([".css"]);

const RULES = {
  "file-line-budget": "文件行数预算（上限 " + LINE_BUDGET + " 行）",
  "forbidden-product-branch": "禁止产品整页分支判断",
  "literal-color": "字面色值（tokens.css 之外）",
  "cross-feature-import": "跨 feature 深路径 import",
  "component-invoke": "组件内直接 invoke(",
  "viewport-min-height": "min-height 视口真源唯一（仅 " + VIEWPORT_MIN_HEIGHT_OWNER + "）",
  "hook-line-budget": "hook 行数预算（上限 " + HOOK_LINE_BUDGET + " 行）",
  "feature-dir-budget": "feature 目录文件数（上限 " + FEATURE_FILE_BUDGET + " 个）",
};
const RULE_ORDER = Object.keys(RULES);

// 产品分支三连（宪章 §4.1）。注释已掩码，只匹配真实代码。
const PRODUCT_PATTERNS = [
  { label: "isWorkBuddy ?", re: /\bisWorkBuddy\s*\?/ },
  { label: 'productId === "workbuddy"', re: /productId\s*===\s*["']workbuddy["']/ },
  { label: "WORKBUDDY_PRODUCT_ID", re: /\bWORKBUDDY_PRODUCT_ID\b/ },
];
// 组件内直接 invoke（import { invoke } 不算调用）。
const INVOKE_RE = /\binvoke\s*\(/;
// min-height 视口高度：calc(100vh - …)，空格容错（calc(100vh-120px) 也算）。
const VIEWPORT_MIN_HEIGHT_RE = /min-height\s*:\s*calc\(\s*100vh\s*-/;
// 字面色值：#hex（3-8 位）/ rgb( / hsl(（含 rgba/hsla）。
const HEX_COLOR_RE = /#(?:[0-9a-fA-F]{3,8})\b/;
const COLOR_FN_RE = /\b(?:rgb|hsl)a?\s*\(/;
// 跨 feature 深路径：from "…features/<name>/<非 public>…"（含动态 import）。
const CROSS_FEATURE_RE = /(?:from\s+|import\s*\(\s*)["']([^"']*\bfeatures\/[a-z-]+\/(?!public)[^"']*)["']/g;

// ============================================================================
// 文件遍历与注释掩码
// ============================================================================

/**
 * 列出目录下源码文件（绝对路径，排序稳定）；目录缺失时 missing = true。
 * extensions 传 null 表示不过滤扩展名（目录预算要数「所有文件」）。
 */
function listFiles(dirRel, extensions) {
  const absDir = join(ROOT, dirRel);
  if (!existsSync(absDir)) return { files: [], missing: true };
  const files = [];
  const stack = [absDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = join(current, entry.name);
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile() && (!extensions || extensions.has(extname(entry.name).toLowerCase()))) {
        files.push(child);
      }
    }
  }
  return { files: files.sort(), missing: false };
}

/** 仓库相对路径（统一 posix 分隔符，基线跨平台可比）。 */
function toRel(absPath) {
  return relative(ROOT, absPath).split(sep).join("/");
}

/** 行数（末尾换行不额外计一行）。 */
function countLines(source) {
  const lines = source.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

/**
 * 注释掩码：把注释字符替换为空格（保留换行，行号不变），字符串字面量原样
 * 保留。lineComments=false 用于 CSS（CSS 无 // 行注释，避免把 url:// 当注释）。
 * 这样「注释里提到 isWorkBuddy ?」不会误判，真实代码照旧命中。
 */
function maskComments(source, lineComments) {
  const out = source.split("");
  const BACKTICK = "\x60";
  let state = "code";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "code") {
      // 行注释：前面紧跟冒号的 // 是协议前缀（https://），不当作注释。
      if (lineComments && ch === "/" && next === "/" && source[i - 1] !== ":") {
        state = "line";
        out[i] = " ";
        out[i + 1] = " ";
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out[i] = " ";
        out[i + 1] = " ";
        i += 1;
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === BACKTICK) state = "template";
      continue;
    }
    if (state === "line") {
      if (ch === "\n") state = "code";
      else out[i] = " ";
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        i += 1;
        state = "code";
      } else if (ch !== "\n") {
        out[i] = " ";
      }
      continue;
    }
    // 字符串状态：保留原文，只跟踪转义与结束引号。
    if (ch === "\\") i += 1;
    else if (state === "single" && ch === "'") state = "code";
    else if (state === "double" && ch === '"') state = "code";
    else if (state === "template" && ch === BACKTICK) state = "code";
  }
  return out.join("");
}

/**
 * 字符串内容掩码：把字符串/模板字面量的内容替换为空格（保留引号与换行）。
 * 仅用于「组件内 invoke(」判定——避免把 `const s = "invoke("` 这类字符串
 * 字面量误判成真实调用；跨 feature 深路径规则需要读字符串内容，故不套用。
 */
function maskStringBodies(source) {
  const out = source.split("");
  const BACKTICK = "\x60";
  let state = "code";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (state === "code") {
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === BACKTICK) state = "template";
      continue;
    }
    if (ch === "\\") {
      out[i] = " ";
      if (i + 1 < source.length) out[i + 1] = " ";
      i += 1;
      continue;
    }
    if (state === "single" && ch === "'") state = "code";
    else if (state === "double" && ch === '"') state = "code";
    else if (state === "template" && ch === BACKTICK) state = "code";
    else if (ch !== "\n") out[i] = " ";
  }
  return out.join("");
}

// ============================================================================
// 白名单（docs/architecture/exceptions.md 中出现的文件路径）
// ============================================================================

function loadWhitelist() {
  const abs = join(ROOT, EXCEPTIONS_FILE);
  if (!existsSync(abs)) return { paths: new Set(), text: "" };
  const text = readFileSync(abs, "utf8");
  const paths = new Set();
  const re = /src\/[A-Za-z0-9_./-]+/g;
  let match = re.exec(text);
  while (match !== null) {
    paths.add(match[0].replace(/[.,;]+$/, ""));
    match = re.exec(text);
  }
  return { paths, text };
}

function isWhitelisted(file, whitelist) {
  if (whitelist.paths.has(file)) return true;
  // 简单字符串匹配兜底：路径出现在例外文件正文里即豁免。
  return whitelist.text.includes(file);
}

// ============================================================================
// 规则执行
// ============================================================================

const violations = [];

function record(file, line, rule, text, magnitude) {
  violations.push({
    file,
    line,
    rule,
    text: String(text || "").trim().slice(0, 120),
    // 幅度型规则（hook 行数 / 目录文件数）带实际数值，供基线按「幅度」比对。
    magnitude: MAGNITUDE_RULES.has(rule) ? Number(magnitude) || 0 : undefined,
  });
}

function runLineBudget(scanned) {
  for (const dirRel of SOURCE_DIRS) {
    const { files, missing } = listFiles(dirRel, CODE_EXTENSIONS);
    scanned.push({ dir: dirRel, count: files.length, missing });
    for (const abs of files) {
      const lines = countLines(readFileSync(abs, "utf8"));
      if (lines > LINE_BUDGET) {
        // 文件级违规：定位记第 1 行，正文写明实际行数与预算。
        record(toRel(abs), 1, "file-line-budget", "共 " + lines + " 行（上限 " + LINE_BUDGET + "）");
      }
    }
  }
}

/** 读源码并产出两套掩码行（注释掩码 / 注释 + 字符串内容双掩码），供各规则共用。 */
function readMasked(abs) {
  const masked = maskComments(readFileSync(abs, "utf8"), true);
  return {
    lines: masked.split(/\r?\n/),
    // invoke 判定用「注释 + 字符串内容」双掩码：字符串里的 "invoke(" 不算调用。
    invokeLines: maskStringBodies(masked).split(/\r?\n/),
  };
}

function runPatternRules(scanned) {
  for (const dirRel of PATTERN_DIRS) {
    const { files, missing } = listFiles(dirRel, CODE_EXTENSIONS);
    scanned.push({ dir: dirRel, count: files.length, missing, patterns: true });
    for (const abs of files) {
      const file = toRel(abs);
      const { lines } = readMasked(abs);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        for (const pattern of PRODUCT_PATTERNS) {
          if (pattern.re.test(line)) record(file, index + 1, "forbidden-product-branch", pattern.label);
        }
        CROSS_FEATURE_RE.lastIndex = 0;
        let match = CROSS_FEATURE_RE.exec(line);
        while (match !== null) {
          record(file, index + 1, "cross-feature-import", match[1]);
          match = CROSS_FEATURE_RE.exec(line);
        }
      }
    }
  }
}

/**
 * invoke 规则（宪章 §4.4 / Standards M-13）：app/、features/、components/ 与
 * 根 App.tsx 都不得直接 invoke——必须经 platform/ 适配层。
 *
 * 为什么单独一条扫描域：产品分支与跨 feature 深路径规则的约束面只到 app/、
 * features/，而 invoke 的归属约束是全前端（组件与壳层同样不许）。旧实现把三条
 * 规则挤在同一份 PATTERN_DIRS 里，于是「补 components」会连带把 ProductBadge
 * 这类合法的产品展示判断也判违规；拆开后扫描域各自独立、互不牵连。
 */
function runInvokeRule(scanned) {
  const targets = [];
  for (const dirRel of INVOKE_DIRS) {
    const { files, missing } = listFiles(dirRel, CODE_EXTENSIONS);
    scanned.push({ dir: dirRel, count: files.length, missing, invoke: true });
    targets.push(...files);
  }
  // 目录之外的单文件入口（根 App.tsx）单独计入扫描域，缺失时同样跳过。
  for (const entryRel of INVOKE_ENTRY_FILES) {
    const absEntry = join(ROOT, entryRel);
    const present = existsSync(absEntry);
    scanned.push({ dir: entryRel, count: present ? 1 : 0, missing: !present, invoke: true });
    if (present) targets.push(absEntry);
  }
  for (const abs of targets) {
    const file = toRel(abs);
    // platform/ 是唯一允许 invoke 的层；src/types 为纯类型层。
    if (INVOKE_ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
    const { lines, invokeLines } = readMasked(abs);
    for (let index = 0; index < lines.length; index += 1) {
      if (INVOKE_RE.test(invokeLines[index] || "")) {
        record(file, index + 1, "component-invoke", lines[index].trim());
      }
    }
  }
}

function runLiteralColors(scanned) {
  const { files, missing } = listFiles(STYLE_DIR, STYLE_EXTENSIONS);
  scanned.push({ dir: STYLE_DIR, count: files.length, missing });
  // 聚合入口（目录外单文件）单独计入扫描域，缺失时同样跳过。
  for (const entryRel of STYLE_ENTRY_FILES) {
    const absEntry = join(ROOT, entryRel);
    const present = existsSync(absEntry);
    scanned.push({ dir: entryRel, count: present ? 1 : 0, missing: !present });
    if (present) files.push(absEntry);
  }
  for (const abs of files) {
    if (basename(abs).toLowerCase() === TOKEN_FILE) continue;
    const file = toRel(abs);
    // CSS 只有块注释；注释里提到色值不算违规。
    const masked = maskComments(readFileSync(abs, "utf8"), false);
    const lines = masked.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (HEX_COLOR_RE.test(line) || COLOR_FN_RE.test(line)) {
        record(file, index + 1, "literal-color", line.trim());
      }
    }
  }
}

/**
 * min-height 视口真源唯一（P5-3b 护栏）：`calc(100vh - …)` 形式的 min-height
 * 全仓只允许出现在 VIEWPORT_MIN_HEIGHT_OWNER 一处。
 *
 * 为什么需要静态断言：该值同时作用于 .workbench / .settings-panel 两个主面板，
 * 四层重排后同一选择器若在页面层再写一份，最终取值就由 @import 顺序决定——
 * 顺序一变结果就翻转，而现有 e2e 没有该属性的计算值断言。故在静态层把
 * 「只能有一处」钉死：多出第二处即失败，归属文件不符也失败。
 */
function runViewportMinHeight(scanned) {
  const { files, missing } = listFiles(STYLE_DIR, STYLE_EXTENSIONS);
  scanned.push({ dir: STYLE_DIR, count: files.length, missing, minHeight: true });
  for (const entryRel of STYLE_ENTRY_FILES) {
    const absEntry = join(ROOT, entryRel);
    if (existsSync(absEntry)) files.push(absEntry);
  }
  const hits = [];
  for (const abs of files) {
    const file = toRel(abs);
    // CSS 只有块注释：注释里提到 calc(100vh - 120px) 不算声明。
    const masked = maskComments(readFileSync(abs, "utf8"), false);
    const lines = masked.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (VIEWPORT_MIN_HEIGHT_RE.test(lines[index])) hits.push({ file, line: index + 1, text: lines[index] });
    }
  }
  if (hits.length === 0) {
    record(VIEWPORT_MIN_HEIGHT_OWNER, 1, "viewport-min-height", "缺失：未找到 calc(100vh - …) 的 min-height 真源");
    return;
  }
  if (hits.length > 1) {
    // 只保留第一处合法（若在归属文件内），其余全部记为违规。
    const ownerHits = hits.filter((hit) => hit.file === VIEWPORT_MIN_HEIGHT_OWNER);
    const offenders = ownerHits.length > 0 ? hits.filter((hit) => hit !== ownerHits[0]) : hits;
    for (const hit of offenders) {
      record(hit.file, hit.line, "viewport-min-height", hit.text);
    }
    return;
  }
  const only = hits[0];
  if (only.file !== VIEWPORT_MIN_HEIGHT_OWNER) {
    record(only.file, only.line, "viewport-min-height", "唯一真源必须在 " + VIEWPORT_MIN_HEIGHT_OWNER + "：" + only.text);
  }
}

/**
 * hook 判定（两条并集）：
 *   - 文件名命中 use*.ts(x)——正则锚定结尾，故 useFoo.test.ts 这类测试文件不算；
 *   - 路径上任意一级目录名为 hooks（src/hooks、features/<name>/hooks 等）。
 */
function isHookFile(file) {
  const segments = file.split("/");
  const name = segments[segments.length - 1];
  if (HOOK_FILE_RE.test(name)) return true;
  return segments.slice(0, -1).includes("hooks");
}

/**
 * hook 行数预算（宪章 §3 / Standards M-11，FIX-10）：自定义 hook > 150 行。
 *
 * 扫描域为什么是「文件名 use*」+「hooks/ 目录」两条：仓库里 hook 既有平铺在
 * components/ 下的 useXxx.ts（历史习惯），也有 src/hooks/ 这类集中目录。只按
 * 目录扫会漏掉前者（本次实测 14 个超标项里 13 个在 components/），只按文件名
 * 扫会漏掉 hooks/ 下的非 use 前缀工具文件。
 */
function runHookLineBudget(scanned) {
  for (const rootRel of HOOK_SCAN_ROOTS) {
    const { files, missing } = listFiles(rootRel, CODE_EXTENSIONS);
    scanned.push({ dir: rootRel, count: files.length, missing, hook: true });
    for (const abs of files) {
      const file = toRel(abs);
      if (!isHookFile(file)) continue;
      const lines = countLines(readFileSync(abs, "utf8"));
      if (lines > HOOK_LINE_BUDGET) {
        record(file, 1, "hook-line-budget", "共 " + lines + " 行（上限 " + HOOK_LINE_BUDGET + "）", lines);
      }
    }
  }
}

/**
 * feature 目录文件数预算（宪章 §3，FIX-10）：src/features/<name>/ 递归 > 25 个。
 *
 * 计数口径 = 目录下所有文件（含样式/测试夹具；隐藏文件与 node_modules 跳过）。
 * 只数源码会让「CSS 与 fixture 塞满目录」这种真实膨胀隐形；宪章写的是
 * 「单个 feature 目录 25 文件」，按文件数理解。
 *
 * 幅度型基线：登记的是当前文件数（例如 accounts 40），目录再涨到 41 即新增。
 */
function runFeatureDirBudget(scanned) {
  const absFeatures = join(ROOT, FEATURE_DIR);
  if (!existsSync(absFeatures)) {
    scanned.push({ dir: FEATURE_DIR, count: 0, missing: true, featureDir: true });
    return;
  }
  const names = readdirSync(absFeatures, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  scanned.push({ dir: FEATURE_DIR, count: names.length, missing: false, featureDir: true });
  for (const name of names) {
    const dirRel = FEATURE_DIR + "/" + name;
    const { files } = listFiles(dirRel, null);
    if (files.length > FEATURE_FILE_BUDGET) {
      record(dirRel, 1, "feature-dir-budget", "共 " + files.length + " 个文件（上限 " + FEATURE_FILE_BUDGET + "）", files.length);
    }
  }
}

// ============================================================================
// 基线读写与比对
// ============================================================================

function keyOf(item) {
  return item.file + "::" + item.rule;
}

/** 条目键（file::rule）拆回 { file, rule }。 */
function splitKey(key) {
  const splitAt = key.lastIndexOf("::");
  return { file: key.slice(0, splitAt), rule: key.slice(splitAt + 2) };
}

function countByFileRule(items) {
  const counts = new Map();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

/**
 * 读基线。每条登记为 { file, rule, count, budget?, note? }：
 *   - 计数型规则（file-line-budget 等）用 count：该「文件+规则」允许的违规次数；
 *   - 幅度型规则（hook-line-budget / feature-dir-budget）用 budget：允许的最大
 *     幅度（hook 行数 / 目录文件数）。债务只允许收敛——幅度涨了就是新增；
 *   - note：超标原因（宪章 §5 债务账本口径），--update-baseline 时原样保留。
 */
function loadBaseline() {
  const abs = join(ROOT, BASELINE_FILE);
  if (!existsSync(abs)) return { entries: new Map(), exists: false };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8"));
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    console.error("[ui-guard] 基线文件无法解析：" + BASELINE_FILE + "（" + message + "）");
    process.exit(2);
  }
  const entries = new Map();
  for (const entry of Array.isArray(parsed.entries) ? parsed.entries : []) {
    if (!entry || typeof entry.file !== "string" || typeof entry.rule !== "string") continue;
    const count = Number(entry.count) || 0;
    const budget = Number(entry.budget);
    const record = {
      count,
      budget: Number.isFinite(budget) ? budget : undefined,
      note: typeof entry.note === "string" ? entry.note : undefined,
    };
    const key = entry.file + "::" + entry.rule;
    if (MAGNITUDE_RULES.has(entry.rule)) {
      if (record.budget !== undefined) entries.set(key, record);
    } else if (count > 0) {
      entries.set(key, record);
    }
  }
  return { entries, exists: true };
}

function writeBaseline(active, previous) {
  const entries = [];
  const seen = new Set();
  for (const item of active) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const { file, rule } = splitKey(key);
    const kept = previous.get(key);
    if (MAGNITUDE_RULES.has(rule)) {
      entries.push({
        file,
        rule,
        count: 1,
        budget: item.magnitude,
        note: (kept && kept.note) || "",
      });
    } else {
      entries.push({
        file,
        rule,
        count: active.filter((other) => keyOf(other) === key).length,
        note: (kept && kept.note) || "",
      });
    }
  }
  entries.sort((a, b) => (a.file === b.file ? a.rule.localeCompare(b.rule) : a.file.localeCompare(b.file)));
  const payload = {
    version: 2,
    generatedBy: "scripts/ui-guard.mjs --update-baseline",
    note: "UI-CHARTER §3/§4 债务基线。计数型规则按「文件 + 规则」计数；幅度型规则（hook-line-budget / feature-dir-budget）登记当前超标幅度 budget，只允许收敛。note 字段写超标原因。债务只允许收敛；新增违规必须修掉或按宪章 §8 登记例外，禁止重写基线掩盖。",
    totalViolations: entries.reduce((sum, entry) => sum + entry.count, 0),
    entries,
  };
  writeFileSync(join(ROOT, BASELINE_FILE), JSON.stringify(payload, null, 2) + "\n", "utf8");
  return payload;
}

// ============================================================================
// 主流程
// ============================================================================

function main() {
  const args = process.argv.slice(2);
  const updateBaseline = args.includes("--update-baseline");

  const scanned = [];
  runLineBudget(scanned);
  runPatternRules(scanned);
  runInvokeRule(scanned);
  runLiteralColors(scanned);
  runViewportMinHeight(scanned);
  runHookLineBudget(scanned);
  runFeatureDirBudget(scanned);

  const whitelist = loadWhitelist();
  const exempt = violations.filter((item) => isWhitelisted(item.file, whitelist));
  const active = violations.filter((item) => !isWhitelisted(item.file, whitelist));
  const currentCounts = countByFileRule(active);

  // 同一目录可能被行数预算与禁止模式两条规则各扫一次：合并为一行展示。
  const scopeByDir = new Map();
  for (const entry of scanned) {
    const previous = scopeByDir.get(entry.dir);
    if (previous === undefined || (previous.missing && !entry.missing)) {
      scopeByDir.set(entry.dir, entry);
    }
  }
  const scope = [...scopeByDir.values()]
    .map((entry) => entry.dir + (entry.missing ? "（缺失，跳过）" : "（" + entry.count + " 文件）"))
    .join(" · ");
  console.log("[ui-guard] 扫描：" + scope);
  console.log("[ui-guard] 规则：" + RULE_ORDER.map((rule) => RULES[rule]).join(" / "));
  console.log(
    "[ui-guard] 白名单：" + EXCEPTIONS_FILE + " 豁免 " + exempt.length + " 处（" +
      new Set(exempt.map((item) => item.file)).size + " 个文件）",
  );

  const previousBaseline = loadBaseline().entries;

  if (updateBaseline) {
    const payload = writeBaseline(active, previousBaseline);
    console.log(
      "[ui-guard] 基线已写入 " + BASELINE_FILE + "：" + payload.entries.length +
        " 条目 / " + payload.totalViolations + " 处违规",
    );
    return 0;
  }

  // 逐条比对基线：
  //   - 计数型规则：每条「文件+规则」有 count 次豁免，用完之后即为新增；
  //   - 幅度型规则：实际幅度 ≤ 基线 budget 视为既有债务（哪怕行数/文件数微调），
  //     超过 budget 即新增——这就是「只对新增超标报错」。
  const budget = new Map(previousBaseline);
  const fresh = [];
  for (const item of active) {
    const key = keyOf(item);
    const allowed = budget.get(key);
    if (allowed === undefined) {
      fresh.push(item);
      continue;
    }
    if (MAGNITUDE_RULES.has(item.rule)) {
      const limit = allowed.budget;
      if (limit === undefined || item.magnitude > limit) fresh.push(item);
      continue;
    }
    if (allowed.count > 0) {
      budget.set(key, { ...allowed, count: allowed.count - 1 });
    } else {
      fresh.push(item);
    }
  }
  const freshSet = new Set(fresh);

  // 违规明细（按文件分组，新增项前缀 +）。
  const byFile = new Map();
  for (const item of active) {
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }
  if (byFile.size > 0) {
    console.log("[ui-guard] 违规明细：");
    let printed = 0;
    const limit = 80;
    for (const [file, items] of byFile) {
      if (printed >= limit) break;
      const freshCount = items.filter((item) => freshSet.has(item)).length;
      console.log(
        file + "（" + items.length + " 处" + (freshCount > 0 ? "，新增 " + freshCount : "") + "）",
      );
      printed += 1;
      for (const item of items) {
        if (printed >= limit) break;
        const mark = freshSet.has(item) ? "+ " : "  ";
        console.log("  " + mark + ":" + item.line + " [" + item.rule + "] " + item.text);
        printed += 1;
      }
    }
    if (printed >= limit) console.log("… 明细过长，其余省略（用 --update-baseline 前请先修违规）");
  }

  const existing = active.length - fresh.length;
  console.log("[ui-guard] 违规 " + active.length + " 处 / " + currentCounts.size + " 个「文件+规则」条目");
  console.log("[ui-guard] 新增 " + fresh.length + " / 既有 " + existing);

  const baseline = { entries: previousBaseline, exists: existsSync(join(ROOT, BASELINE_FILE)) };
  if (!baseline.exists) {
    console.log(
      "[ui-guard] 基线缺失（" + BASELINE_FILE + "）：当前所有违规都按新增计算；" +
        "先运行 pnpm guard -- --update-baseline 建立基线。",
    );
  } else {
    let shrunk = 0;
    for (const [key, entry] of baseline.entries.entries()) {
      const now = currentCounts.get(key) || 0;
      if (MAGNITUDE_RULES.has(entry.rule)) {
        // 幅度型：条目消失（降到预算内或文件被删）= 收敛。
        if (now === 0) shrunk += 1;
        continue;
      }
      if (now < entry.count) shrunk += entry.count - now;
    }
    console.log(
      "[ui-guard] 基线 " + BASELINE_FILE + "：" + baseline.entries.size + " 条目" +
        (shrunk > 0 ? "（已收敛 " + shrunk + " 处，可 --update-baseline 收缩）" : ""),
    );
  }

  if (fresh.length > 0) {
    console.log(
      "[ui-guard] 失败：新增 " + fresh.length + " 处违规不在基线内" +
        "（修掉它们，或按宪章 §8 在 " + EXCEPTIONS_FILE + " 登记例外）",
    );
    return 1;
  }
  console.log("[ui-guard] 通过：无新增债务（既有 " + existing + " 处已在基线登记）");
  return 0;
}

process.exit(main());
