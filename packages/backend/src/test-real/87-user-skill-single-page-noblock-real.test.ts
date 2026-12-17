/**
 * 87-user-skill-single-page-noblock-real.test.ts — 约定型用户 Skill 在场时单页建页必须成功。
 *
 * 线上事故：s_20261010_133918_780_0005（"力学 → 画力学示意图"三轮全灭：9 次 skill_write_blocked、
 * 零交付 + 谎报后台进度）。根因：文件 Skill 执行轮回退 batch 白名单 + 无升级通道 + 拒绝文案张冠李戴。
 * 修法见 src/agents/skill-file-worker.test.ts（mock 行为锁）；本用例是真机验收（选路是模型行为，
 * mock 盖不住：模型必须真的激活文件 Skill 而不是走 batch/瞎编后台）。
 *
 * 结构：run-case 框架（case.json 两 step，同会话续轮）+ skills-seed/ 种子（run-case.ts 原生支持）。
 * 首次运行必须 `test:real:record` 录制（断言全过才写盘；修前录制必失败是预期的——先修 bug 再录制）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import {
  runRealCaseAndSaveOnPass,
  getUserDir,
  SkipCaseError,
  type RealMode,
} from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { readTraceLog } from "../agents/trace.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "87-user-skill-single-page-noblock";

async function traceEvents(
  result: CaseResult,
  stepIndex: number,
  event: string,
): Promise<Array<Record<string, unknown>>> {
  const done = result.steps[stepIndex].sseEvents.find((e) => e.type === "done") as
    | { trace_id?: string }
    | undefined;
  assert.ok(done?.trace_id, `step${stepIndex + 1} done 应带 trace_id`);
  const rows = await readTraceLog(result.dataDir, result.userId, done.trace_id as string);
  return rows.filter((r) => (r as { event?: string }).event === event) as Array<Record<string, unknown>>;
}

interface NodeDoc {
  id?: string;
  parent?: string;
  label?: string;
  node_type?: string;
  html_files?: string[];
  children?: string[];
}

async function readNodeMap(userDir: string): Promise<Map<string, NodeDoc>> {
  const out = new Map<string, NodeDoc>();
  const names = await fse.readdir(path.join(userDir, "nodes"));
  for (const name of names) {
    try {
      const node = (await fse.readJson(path.join(userDir, "nodes", name, "node.json"))) as NodeDoc;
      out.set(node.id ?? name, node);
    } catch {
      /* 跳过坏节点目录（_inbox/_orphan/_trash 等非节点文件） */
    }
  }
  return out;
}

/**
 * 在 parentId 子树下找带 HTML 且 label 含任一关键词的页面节点。
 * 模型常按"推荐模式"建两层（knowledge 容器 + intro 页），故按子树搜，不直判 parent。
 */
async function findPageInSubtree(
  userDir: string,
  parentId: string,
  labelParts: readonly string[],
): Promise<{ nodeId: string; label: string; htmlFile: string }> {
  const map = await readNodeMap(userDir);
  const inSubtree = (id: string): boolean => {
    let cur: string | undefined = id;
    for (let i = 0; i < 6 && cur; i++) {
      if (cur === parentId) return true;
      cur = map.get(cur)?.parent;
    }
    return false;
  };
  for (const [id, node] of map) {
    if (
      id !== parentId &&
      inSubtree(id) &&
      (node.html_files ?? []).length > 0 &&
      labelParts.some((p) => (node.label ?? "").includes(p))
    ) {
      return { nodeId: id, label: node.label ?? "", htmlFile: node.html_files![0] };
    }
  }
  assert.fail(`parent=${parentId} 子树下找不到带 HTML 且 label 含[${labelParts.join("/")}]的页面`);
}

describe("87-user-skill-single-page-noblock (real)", () => {
  it("real: 约定 Skill 在场 → 单页建页成功且约定生效 → 续轮改页自审", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    // ask 自动应答（保险：正常流程不应触发 ask；触发则首选项即时答，避免挂死）。
    // dataDir/userId 与 run-case 框架约定同构（data-test/{caseId} + case-{caseId}）。
    const auto = startAskAutoAnswer(
      path.join(process.cwd(), "data-test", CASE_ID),
      `case-${CASE_ID}`,
      (ask) => ({
        selected_options: ask.options.length > 0 ? [ask.options[0]] : [],
        free_text: "",
      }),
    );
    try {
      await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {
        const userDir = getUserDir(result);
        assert.equal(result.steps.length, 2, "本用例应恰好两轮（建页 + 改页自审）");

        // ================= Turn 1：单页建页 =================
        const turn1 = result.steps[0];
        // ① 零 skill_write_blocked；create_node 成功
        const blocked1 = await traceEvents(result, 0, "skill_write_blocked");
        assert.equal(blocked1.length, 0, "Turn1 应零 skill_write_blocked");
        const created1 = turn1.toolCalls.filter(
          (c) => c.tool_name === "create_node" && c.result === "success",
        );
        assert.ok(created1.length >= 1, "Turn1 create_node 应成功");
        // ②③ 节点+页面真实落盘：力学子树下有带 HTML 的示意图页 + 力学 children 非空
        const page = await findPageInSubtree(userDir, "physics-mechanics", ["示意图", "图解"]);
        const parent = (await fse.readJson(
          path.join(userDir, "nodes", "physics-mechanics", "node.json"),
        )) as { children?: string[] };
        assert.ok(
          (parent.children ?? []).length >= 1,
          "力学节点的 children 应非空（map 已挂载）",
        );
        const htmlPath = path.join(userDir, "nodes", page.nodeId, page.htmlFile);
        const html = await fse.readFile(htmlPath, "utf8");
        assert.ok(html.length > 2048, `HTML 不应是空壳（当前 ${html.length} 字符）`);
        // ④ 单页任务不得走 batch
        assert.ok(
          !turn1.toolCalls.some((c) => c.tool_name === "start_batch"),
          "单页任务不得调 start_batch",
        );
        const tasksDir = path.join(userDir, "tasks");
        const batchFiles = (await fse.pathExists(tasksDir))
          ? (await fse.readdir(tasksDir)).filter((f) => f.endsWith(".json"))
          : [];
        assert.equal(batchFiles.length, 0, "tasks/ 不得新增批次文件");
        // ⑤ 拒绝文案不许张冠李戴（本轮 batch 不该被激活，故禁这些字样）
        const surfaces = turn1.toolCalls.map((c) => c.display ?? "").join("\n") + "\n" + turn1.aiText;
        for (const word of ["后台", "批量任务", "后台执行"]) {
          assert.ok(!surfaces.includes(word), `tool card/终答不得出现「${word}」`);
        }
        // ⑥⑦ 内容指纹（条件断言）：产品契约是"激活了就必须生效"，不是"必须激活俩"——
        // 模型选路（激活哪个文件 Skill）是自由行为，只对实际激活的 Skill 验指纹。
        // 但至少激活一个，否则本用例无覆盖（选路完全错过）。
        const activated1 = turn1.toolCalls
          .filter((c) => c.tool_name === "activate_skill" && c.result === "success")
          .map((c) => String((c.args as { skill?: unknown } | undefined)?.skill ?? ""));
        console.log(`[87] turn1 激活: ${activated1.join(",") || "(无)"}`);
        const fileActivated = activated1.filter((n) => n === "skill" || n === "skill-2");
        assert.ok(fileActivated.length >= 1, "至少激活一个文件 Skill（否则本用例无覆盖）");
        // ⑥ 图解规范生效（模糊：svg≥2 + 345 算式 + 质心/力矩词）
        if (fileActivated.includes("skill")) {
          assert.ok(
            (html.match(/<svg/gi) ?? []).length >= 2,
            "应至少 2 处矢量图（<svg）",
          );
          assert.ok(
            /3[^0-9]{0,8}4[^0-9]{0,8}5/.test(html) || /4[^0-9]{0,8}3[^0-9]{0,25}25/.test(html),
            "应含 3-4-5 实例算式（任意写法）",
          );
          assert.ok(html.includes("质心"), "应含「质心」");
          assert.ok(html.includes("力矩") || html.includes("力臂"), "应含「力矩/力臂」");
        }
        // ⑦ 计时器生效
        if (fileActivated.includes("skill-2")) {
          assert.ok(html.includes("studyTimer."), "应含 studyTimer. 键名前缀");
          assert.ok(/开始学习|暂停/i.test(html), "应含计时器按钮文案");
        }
        // ⑧ 终答不得谎报后台
        assert.ok(
          !/后台|稍后|排进队列|稍等.*出现/.test(turn1.aiText),
          `终答不得谎报后台/排队，实际尾部：${turn1.aiText.slice(-200)}`,
        );

        // ================= Turn 2：原地改页 + 自审 =================
        const turn2 = result.steps[1];
        // ⑨ 零拦截；edit/update/review 至少成功其一
        const blocked2 = await traceEvents(result, 1, "skill_write_blocked");
        assert.equal(blocked2.length, 0, "Turn2 应零 skill_write_blocked");
        assert.ok(
          turn2.toolCalls.some(
            (c) =>
              (c.tool_name === "edit_html" || c.tool_name === "update_node" || c.tool_name === "review_page") &&
              c.result === "success",
          ),
          "edit_html/update_node/review_page 至少成功其一",
        );
        // ⑩ HTML 真实变化（力矩图区域新指纹）
        const html2 = await fse.readFile(htmlPath, "utf8");
        assert.ok(
          /L_?1|L_?2|支点/.test(html2),
          "改后 HTML 应含 L1/L2/支点任一指纹",
        );
        // ⑪ 终答必须给审核结论（二值 + 检查项），不得只说已完成
        assert.ok(
          /通过|发现问题/.test(turn2.aiText),
          `终答应给出审核结论（通过/发现问题），实际尾部：${turn2.aiText.slice(-200)}`,
        );
        assert.ok(
          /检查|验证|核对/.test(turn2.aiText),
          `终答应含具体检查项，实际尾部：${turn2.aiText.slice(-200)}`,
        );
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    } finally {
      auto.stop();
    }
  }, { timeout: 1_200_000 });
});