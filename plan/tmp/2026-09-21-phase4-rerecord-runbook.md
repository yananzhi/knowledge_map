# Phase 4 全量串行重录 Runbook（muse-spark，2026-09-21 定稿）

> 目标：`only-cached` 61 个真消费者 `skipped=0`（`51/52/53` 无消费者、`39` 不走 `runCase`、
> `v3b-rerun` 直连真机不计入）。基线：run1 `sha256:22c13dc7…`、run2-learning `sha256:0ec1fdeb…`
> （见 `src/agents/guided-learning-hash.test.ts`）。
> 教训（2026-09-21 实测）：额度枯竭时重录产出 62 个空壳（rounds 全 0），必须先探额度；
> 且额度枯竭期间**任何真机单跑都会覆盖录制**（诊断只读 trace/data-test，不跑真机测试）。

## 0. 前置（必须全绿才起跑）

1. 额度探针（最小 token，真机，只读）：
   ```powershell
   cd packages/backend
   & "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" --import tsx -e "
   import('ai').then(async ({streamText})=>{
     const {createModel}=await import('./src/services/llm/llm.ts');
     const fs=await import('node:fs');
     const cfg=JSON.parse(fs.readFileSync('data/default/config.json','utf8'));
     const entry=cfg.llms['open go muse-spark-1.3-contributor'];
     const model=createModel(entry);
     const r=streamText({model, system:'你是助手', messages:[{role:'user',content:'hi'}], maxOutputTokens:20});
     console.log('SPARK-OK:',JSON.stringify((await r.text).slice(0,60)));
   });"
   ```
   输出 `SPARK-OK` 才继续；`AI_APICallError` ⇒ 停，等额度。
2. 工作树干净 + 与 origin/dev 同步（`git status -sb` 无后缀，`rev-list --count HEAD...origin/dev` = `0  0`）。
3. 代理在听：`Test-NetConnection 127.0.0.1 -Port 18889` → `TcpTestSucceeded: True`。
4. `test-config.json` 确认为 muse-spark（`model: muse-spark-1.3-contributor`，`max_tokens: 130000`）。
   H-串行已默认：record 模式未传 `--test-concurrency` 即串行（见 `scripts/run-tests.ts` H-串行段）。

## 1. 起跑（后台，约 1.5h，无人值守）

```powershell
cd packages/backend
& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" --import tsx scripts/run-tests.ts --scope real --real-mode force-real-and-record
```

## 2. 收录判定（跑完后）

1. 空壳检查（必须先做）：
   ```powershell
   & "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" -e "
   const fs=require('node:fs'),path=require('node:path');
   const dir='packages/backend/src/test-cases';
   let empty=[];
   for(const e of fs.readdirSync(dir,{withFileTypes:true})){
     if(!e.isDirectory())continue;
     const f=path.join(dir,e.name,'recorded-responses.json');
     if(!fs.existsSync(f))continue;
     const j=JSON.parse(fs.readFileSync(f,'utf8'));
     const n=(((j.steps||[])[0]||{}).rounds||[]).length;
     if(n===0)empty.push(e.name);
   }
   console.log('EMPTY:',empty.length, empty.join(','));
   "
   ```
   `EMPTY > 0` ⇒ 当轮额度中途耗尽：`git checkout --`  revert 空壳（只 revert rounds=0 的文件），
   等额度恢复后**只重跑空壳对应的 case**（逐文件 `--test` 单跑 force-record），不要全量重来。
2. hash 检查：全部录制 `prompt_hash` 应为新基线（run1 系 `sha256:22c13dc7…`），`OLD(e482871f)` 应为 0。
3. 回放验证：
   ```powershell
   & "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" --import tsx scripts/run-tests.ts --scope real --real-mode only-cached --test-concurrency 1
   ```
   收口判据：61 真消费者 **`skipped=0`**。
4. flaky 政策（沿用既定，不深挖）：`19/82` 单跑 pass 即放行；`m6-trigger-batch` 只看串行结果；
   “方差流固化”（一次偶发失败被写进录制导致回放恒红）→ 单条重录（先确认非行为变化）。

## 3. 提交（录制进 git，`.gitattributes` 已锁 LF）

作用域提交（只含 `recorded-responses.json`，禁 `-A`）→ `git show --name-status` 自证 →
rebase origin/dev → smoke 全绿 → amend 补 `[测试:smoke:passed,real:passed]` → push。

## 5. Mock 侧验证状态（2026-09-21 实测，无需重跑）

- `smoke`（shared + backend:manifest + frontend:manifest + electron + audit）：**TOTAL PASS**（172.5s）。
- `backend:slow`：**PASS**（807.8s）。
- `smoke-slow` TOTAL FAIL 的唯一原因是预先存在的 `SettingsPanel.add-repeat-save.test.tsx`
  placeholder 失败（`4814205` LLM 表单重排改掉了 `http://127.0.0.1:7890` placeholder，
  用例没跟上；与本计划零交集，不修——那是别的 session 的活儿）。
- Phase 3 七组锁：78/78 绿（基线 run1 `22c13dc7…`/run2 `0ec1fdeb…` 零漂移）。
- B-2 TDD：5/5 绿。Phase 5 前端：28/28 绿。

## 6. 行为变化预警（Phase 3 可能导致真机选路变化，非 flaky）

- D-M13-9(a)：推荐模式搬回 BASE 后 `08` 无歧义 S2 请求应直建；若仍走 learning，属选路回归，先查 trace 再定。
- T11：run1 不再含条件段；single-file 用例走 runN 取段，回放恒红先看录制 rounds 是否为空（空=额度问题，非行为问题）。
