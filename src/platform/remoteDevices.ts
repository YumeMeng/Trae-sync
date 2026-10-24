import { invoke } from "@tauri-apps/api/core";
import type { RemoteDeviceSnapshot } from "../types/product";

/**
 * 远程设备域命令的类型化封装（FIX-9 / Standards M-13）：components/RemoteDevicesPanel
 * 只引用本文件，组件内不出现 invoke( 与命令名（ui-guard component-invoke 规则）。
 * 本文件只做 invoke 转接——不实现编排、不吞错误（失败原样抛出，由调用方按
 * safeUiError 词表映射文案）、不改后端命令契约（参数名逐条对照
 * src-tauri/src/remote_devices.rs 的命令签名）。
 */

/** 读取账号的远程设备占用列表（只读，ADR-0031 决策 5：按账号全量展示）。 */
export function listRemoteDevices(
  { productId, profileId }: { readonly productId: string; readonly profileId: string },
): Promise<RemoteDeviceSnapshot> {
  return invoke<RemoteDeviceSnapshot>("list_remote_devices", { productId, profileId });
}

/**
 * 退出目标设备并清除其刷新令牌（破坏性操作：单次确认由调用方负责；
 * 本机目标由后端协议层拒绝，为第二道防线）。
 */
export function clearRemoteDevice(
  {
    productId,
    profileId,
    deviceId,
  }: { readonly productId: string; readonly profileId: string; readonly deviceId: string },
): Promise<void> {
  return invoke<void>("clear_remote_device", { productId, profileId, deviceId });
}

/** 打开官方设备管理文档页（ADR-0031 决策 2：原生列表不可用时的兜底入口）。 */
export function openDeviceManagementDocs(): Promise<void> {
  return invoke<void>("open_device_management_docs");
}
