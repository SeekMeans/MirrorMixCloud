import type { ToolId, WorkflowInput, WorkflowStep } from "./api";
import { newId } from "./workflowSteps";

/** What a new workflow can start from, picked in the 新建工作流 dialog. */
export interface FlowTemplate {
  id: string;
  name: string;
  /** One line under the name in the dialog. */
  lead: string;
  /** The AI tools it uses, shown as marks on its card. */
  tools: ToolId[];
  make: () => { inputs: WorkflowInput[]; steps: WorkflowStep[] };
}

export const TEMPLATES: FlowTemplate[] = [
  {
    id: "blank",
    name: "空白",
    lead: "从一个空的开始节点自己搭",
    tools: [],
    make: () => ({ inputs: [{ key: "需求", type: "text", required: true }], steps: [] }),
  },
  {
    id: "split",
    name: "需求 → 后端 → 界面",
    lead: "Claude 出需求分析、技术方案和 UI 规范，Codex 按方案写后端，Antigravity 按规范做界面",
    tools: ["claude", "codex", "antigravity"],
    make: () => {
      const design = newId();
      return {
        inputs: [
          { key: "需求", type: "text", required: true, hint: "要做什么，越具体越好" },
          { key: "前端框架", type: "enum", options: ["React", "Vue", "原生 HTML"], default: "React" },
          { key: "后端端口", type: "int", default: "8080" },
          { key: "需要界面", type: "bool", default: "true", hint: "关掉就只做到后端" },
        ],
        steps: [
          {
            id: design,
            kind: "ai",
            name: "需求分析",
            tool: "claude",
            session: "new",
            prompt:
              "根据下面的需求做需求分析和技术设计，只写文档，不写代码。\n\n需求：{{输入.需求}}\n前端框架：{{输入.前端框架}}\n后端端口：{{输入.后端端口}}",
            writes: [
              { path: "docs/需求分析.md", note: "功能拆解、用户流程、验收标准" },
              { path: "docs/技术方案.md", note: "后端接口（路径、参数、返回）、数据结构、目录约定，前后端都按它来" },
              { path: "docs/UI规范.md", note: "页面清单、布局、组件、配色字号、交互和空/错状态" },
            ],
          },
          {
            id: newId(),
            kind: "ai",
            name: "后端实现",
            tool: "codex",
            session: "new",
            prompt: "按技术方案实现后端服务，代码放在 server/ 目录，监听 {{输入.后端端口}} 端口，写好能跑通的启动方式。",
            reads: ["docs/需求分析.md", "docs/技术方案.md"],
            writes: [{ path: "server/README.md", note: "启动命令、接口列表和与技术方案不一致的地方" }],
          },
          {
            id: newId(),
            kind: "if",
            name: "要不要界面",
            condition: { source: "{{输入.需要界面}}", op: "equals", value: "true" },
            then: [
              {
                id: newId(),
                kind: "ai",
                name: "界面开发",
                tool: "antigravity",
                session: "new",
                prompt: "按 UI 规范用 {{输入.前端框架}} 实现界面，代码放在 web/ 目录，接口按技术方案和后端说明对接。",
                reads: ["docs/UI规范.md", "docs/技术方案.md", "server/README.md"],
                writes: [{ path: "web/README.md", note: "启动命令、页面清单和还没做完的地方" }],
              },
            ],
            else: [],
          },
        ],
      };
    },
  },
];
