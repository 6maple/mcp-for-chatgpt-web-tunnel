import { readFile, stat } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

export function resolveCarryEnabled(value = process.env.CARRY_ENABLED): boolean {
  if (value !== undefined && value !== 'true' && value !== 'false')
    throw new Error('CARRY_ENABLED must be true or false')
  if (value === undefined && process.env.BRAIN_ENABLED === 'true')
    throw new Error(
      'Replace BRAIN_ENABLED with CARRY_ENABLED and initialize Carry before starting Tunnel'
    )
  return value === 'true'
}

const stageFiles = [
  'stage-c1.md',
  'stage-c2.md',
  'stage-c3.md',
  'stage-c4.md',
  'memory-read.md',
] as const
type StageFile = (typeof stageFiles)[number]

async function loadSkills(root: string) {
  const paths = stageFiles.map((name) => join(root, 'carry-cognition', 'references', name))
  const remember = join(root, 'carry-remember', 'SKILL.md')
  const texts = await Promise.all(
    [...paths, remember].map(async (path) => {
      if (!(await stat(path)).isFile()) throw new Error('Carry resource is not a file: ' + path)
      const text = await readFile(path, 'utf8')
      if (!text.trim()) throw new Error('Carry resource is empty: ' + path)
      return text.trimEnd()
    })
  )
  const prompts = Object.fromEntries(
    stageFiles.map((name, index) => [name, texts[index]])
  ) as Record<StageFile, string>
  return { prompts, remember }
}

export async function loadCarryGuidance(
  workspaceRoot: string,
  configured = process.env.CARRY_SKILLS_ROOT
) {
  const candidates =
    configured !== undefined
      ? [resolve(configured)]
      : [
          fileURLToPath(new URL('./assets/carry/', import.meta.url)),
          fileURLToPath(new URL('../assets/carry/', import.meta.url)),
          fileURLToPath(new URL('../../../.carry-source/skills/', import.meta.url)),
        ]
  let skills: Awaited<ReturnType<typeof loadSkills>> | undefined
  for (const root of candidates) {
    try {
      skills = await loadSkills(root)
      break
    } catch (error) {
      if (configured !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
  }
  if (!skills)
    throw new Error('Carry skills not found. Run pnpm init:carry or set CARRY_SKILLS_ROOT.')
  const { prompts, remember } = skills
  const instructions = [
    '收到新的用户委托时，先完成下方 C1，再依次调用 carry_step 取得并完成 C2、C3、C4。完成当前阶段后再领取下一阶段。',
    '明确属于简单问答或交流时直接处理；拿不准时按上述认知流程处理。',
    '用户回答待确认的问题时，继续当前阶段。用户补充或纠正要求时，修正受影响的认识和工作；另行提出新委托或实质改变委托时，重新从 C1 开始。',
    '即使直接处理简单问答，也按下方记忆读取方法查用记忆。用户明确要求记住、更新或遗忘长期记忆，或工作中确认了未来新会话忘掉就会做错、返工或反复问用户的认识时，读取 ' +
      remember.replaceAll('\\', '/') +
      ' 并按其要求提交。',
    '工具默认工作目录：' + workspaceRoot.replaceAll('\\', '/') + '。',
    '有明确所属项目时，运行 carry-memory paths --workspace "<实际项目绝对路径>" 取得全局及对应项目记忆入口；没有明确所属项目时，运行 carry-memory paths --no-project。提交记忆时同样使用对应的 --workspace 或 --no-project，并指定 --host chatgpt。文件工具无法读取相关记忆或 Skill 正文时，用 bash 读取对应文件。',
    prompts['stage-c1.md'],
    prompts['memory-read.md'],
  ].join('\n\n')
  const fallback = '当前宿主无法调用独立 Subagent。按下面的检视要点，对照原始材料自行核查。'
  const stages = {
    c2: [prompts['stage-c2.md'], '完成上述工作后，调用 carry_step，传入 stage: "c3"。'].join(
      '\n\n'
    ),
    c3: [
      fallback,
      prompts['stage-c3.md'],
      '如有待用户确认的问题，收到实际答复并完成相应修正后，再调用 carry_step，传入 stage: "c4"；否则直接调用。',
    ].join('\n\n'),
    c4: [
      fallback,
      prompts['stage-c4.md'],
      '根据最终任务指令，在用户授权范围内完成本次委托。交付前对照用户最新有效要求核验实际结果，修正发现的问题；仍未完成或无法验证的事项，说明其对交付的影响。',
    ].join('\n\n'),
  }
  return { instructions, stages }
}

export function registerCarryStep(
  server: McpServer,
  guidance: Awaited<ReturnType<typeof loadCarryGuidance>>
) {
  server.registerTool(
    'carry_step',
    {
      description: '取得指定 Carry 认知阶段的工作指引。',
      inputSchema: z.strictObject({
        stage: z
          .enum(['c2', 'c3', 'c4'])
          .describe('c2：理解与调查；c3：检视与修正；c4：形成任务指令。'),
      }),
    },
    ({ stage }) => ({ content: [{ type: 'text', text: guidance.stages[stage] }] })
  )
}
