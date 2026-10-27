param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]] $TauriArgument
)

$ErrorActionPreference = "Stop"

# 直接使用真实用户目录：这是本机自用工具，dev 就是正式使用环境，
# 不做 APPDATA / LOCALAPPDATA / TEMP 重定向——否则读不到真实账号池与库，
# 会出现「查询失败」的假象（真实数据在 %LOCALAPPDATA%\Trae Sync\data）。
#
# 仅清除外部残留的 fixture 变量，确保进入真实模式而不是空 fixture 模式。
Remove-Item Env:TRAE_SYNC_FIXTURE_RAW_KEY -ErrorAction SilentlyContinue
Remove-Item Env:TRAE_SYNC_FIXTURE_STORAGE_ROOT -ErrorAction SilentlyContinue

& pnpm tauri dev @TauriArgument
exit $LASTEXITCODE
