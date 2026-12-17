#!/usr/bin/env node
/**
 * 数学「学习依赖」只读分析。
 *
 * 计划出处：plan/数学学习依赖完善/2026-11-23-数学学习依赖完善计划.md
 * 只读 dep-map/data/graph.json 并打印，不写任何文件。
 *
 * 改了 knowledge/*.yaml 先重建，再用项目规定的 Node 跑本脚本：
 *   node dep-map/scripts/build.mjs
 *   "<localappdata>\nvm\v20.19.1\node.exe" plan/数学学习依赖完善/analyze.mjs [subject]
 *
 * 产出 7 段：
 *   1 规模与边类型
 *   2 入度为 0 的节点（真入口 vs 只是没人指使）
 *   3 必需前置闭包：词汇量（含全部传递）与区分度（只数有区分作用的）
 *   4 有区分作用的源边：哪些边真的在区分后继
 *   5 死胡同（有前置、却没贡献任何必需小边）
 *   6 跨学科中心度
 *   7 学段关系（同段 / 前置更早 / 前置更晚）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
<parameter name="command">continue</parameter>
