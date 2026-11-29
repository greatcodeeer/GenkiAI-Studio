/**
 * iOS app 检测 — 项目是否有可跑进模拟器的 iOS 应用（house 惯例：${project}/ios）。
 * 模拟器会话的开启门禁：没有 iOS 应用就没有 Preview 场景，不给 boot。
 */
import { join } from "node:path";
import { unitFsFor } from "../../units/fs.js";

/** 2026-09-24 uid 隔离：项目树经 `unitFsFor` 列目录（async；关着 = 平台直连）。 */
export async function hasIosApp(projectPath: string): Promise<boolean> {
  try {
    const entries = await unitFsFor(projectPath).readdir(join(projectPath, "ios"));
    return entries.some(
      ({ name }) => name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace") || name === "Package.swift" || name === "project.yml",
    );
  } catch {
    return false;
  }
}
