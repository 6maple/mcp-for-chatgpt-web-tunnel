import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createDesktopNotifier, createNotifyTool } from '@workspace/mcp-tools-extra/notify'
import { parseEnabledToolNames } from '@workspace/mcp-tool-runtime'

const serverEntry =
  process.env.MCP_TEST_SERVER_ENTRY ?? fileURLToPath(new URL('../dist/index.mjs', import.meta.url))

async function withClient(
  toolsEnabled,
  callback,
  workspaceRootValue,
  workspaceAllowedValue,
  envOverrides = {}
) {
  const workspace = await mkdtemp(join(tmpdir(), 'mcp-server-test-'))
  const configuredRoot =
    typeof workspaceRootValue === 'function' ? workspaceRootValue(workspace) : workspaceRootValue
  const configuredEnv =
    typeof envOverrides === 'function' ? await envOverrides(workspace) : envOverrides
  const env = { ...process.env }
  delete env.TOOLS_ENABLED
  delete env.MCP_WORKSPACE_ALLOWED
  delete env.BRAIN_ENABLED
  delete env.BRAIN_ACCESS
  delete env.CARRY_ENABLED
  delete env.CARRY_SKILLS_ROOT
  Object.assign(env, {
    MCP_WORKSPACE_ROOT: configuredRoot ?? workspace,
    ...(workspaceAllowedValue ? { MCP_WORKSPACE_ALLOWED: workspaceAllowedValue(workspace) } : {}),
    CARRY_ENABLED: 'false',
    ...configuredEnv,
  })
  if (toolsEnabled !== undefined) env.TOOLS_ENABLED = toolsEnabled
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env,
    stderr: 'pipe',
  })
  const client = new Client({ name: 'mcp-server-test', version: '1.0.0' })
  try {
    await client.connect(transport)
    await callback(client, workspace)
  } finally {
    await client.close().catch(() => undefined)
    await rm(workspace, { recursive: true, force: true })
  }
}

void test('unmatched allowed globs are tolerated when the root is valid', async () => {
  await withClient(
    undefined,
    async (client) => {
      const tools = await client.listTools()
      assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
        'bash',
        'edit',
        'read',
        'write',
      ])
    },
    undefined,
    (workspace) => `${workspace},${join(workspace, 'missing-*')}`
  )
})

void test('rejects a missing primary workspace root during startup', async () => {
  await assert.rejects(
    withClient(
      undefined,
      async () => undefined,
      (workspace) => join(workspace, 'missing')
    )
  )
})

void test('TOOLS_ENABLED defaults to the four core tools', async () => {
  await withClient(undefined, async (client) => {
    const tools = await client.listTools()
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ['bash', 'edit', 'read', 'write'])
    for (const tool of tools.tools) {
      assert.ok(tool.outputSchema, `${tool.name} should expose an output schema`)
    }
  })
})

void test('successful tool calls return structured content matching the output schema', async () => {
  await withClient(undefined, async (client) => {
    await client.listTools()
    const written = await client.callTool({
      name: 'write',
      arguments: { path: 'result.txt', content: 'alpha' },
    })
    assert.notEqual(written.isError, true)
    assert.deepEqual(written.structuredContent, { path: 'result.txt', bytes: 5 })
    const edited = await client.callTool({
      name: 'edit',
      arguments: { path: 'result.txt', old_string: 'alpha', new_string: 'bravo' },
    })
    assert.notEqual(edited.isError, true)
    assert.deepEqual(edited.structuredContent, { path: 'result.txt', matches: 1 })
    const result = await client.callTool({ name: 'read', arguments: { path: 'result.txt' } })
    assert.notEqual(result.isError, true)
    assert.deepEqual(result.structuredContent, {
      path: 'result.txt',
      content: 'bravo',
      start_line: 1,
      end_line: 1,
      total_lines: 1,
      truncated: false,
    })
    const command =
      process.platform === 'win32' ? "Write-Output 'schema-check'" : "printf 'schema-check\\n'"
    const executed = await client.callTool({ name: 'bash', arguments: { command } })
    assert.notEqual(executed.isError, true)
    assert.equal(executed.structuredContent.exit_code, 0)
    assert.match(executed.structuredContent.stdout, /schema-check/)
    const missing = await client.callTool({ name: 'read', arguments: { path: 'missing.txt' } })
    assert.equal(missing.isError, true)
    assert.equal(missing.structuredContent, undefined)
    assert.equal(missing.content[0].type, 'text')
  })
})

void test('all plugin business tools advertise their actual structured result fields', async () => {
  const fields = {
    read: ['path', 'content', 'start_line', 'end_line', 'total_lines', 'truncated'],
    write: ['path', 'bytes'],
    edit: ['path', 'matches'],
    bash: ['exit_code', 'stdout', 'stderr', 'truncated'],
    read_many: ['results'],
    edit_many: ['results'],
    read_image: [
      'path',
      'mimeType',
      'bytes',
      'originalBytes',
      'originalWidth',
      'originalHeight',
      'width',
      'height',
      'compressed',
      'metrics',
    ],
    notify: ['notified', 'platform', 'title', 'message'],
  }
  await withClient(Object.keys(fields).join(','), async (client, workspace) => {
    const listed = await client.listTools()
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      Object.keys(fields).sort((a, b) => a.localeCompare(b))
    )
    for (const tool of listed.tools) {
      assert.equal(tool.outputSchema.type, 'object', tool.name)
      assert.equal(tool.outputSchema.additionalProperties, false, tool.name)
      assert.deepEqual(
        Object.keys(tool.outputSchema.properties).sort((a, b) => a.localeCompare(b)),
        [...fields[tool.name]].sort((a, b) => a.localeCompare(b)),
        tool.name
      )
    }
    await writeFile(join(workspace, 'batch.txt'), 'alpha')
    const edited = await client.callTool({
      name: 'edit_many',
      arguments: { edits: [{ path: 'batch.txt', old_string: 'alpha', new_string: 'bravo' }] },
    })
    assert.notEqual(edited.isError, true)
    assert.deepEqual(edited.structuredContent, { results: [{ path: 'batch.txt', matches: 1 }] })
    const read = await client.callTool({
      name: 'read_many',
      arguments: { files: [{ path: 'batch.txt' }] },
    })
    assert.notEqual(read.isError, true)
    assert.equal(read.structuredContent.results[0].content, 'bravo')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64'
    )
    await writeFile(join(workspace, 'pixel.png'), png)
    const image = await client.callTool({ name: 'read_image', arguments: { path: 'pixel.png' } })
    assert.notEqual(image.isError, true)
    assert.equal(image.structuredContent.mimeType, 'image/png')
    assert.equal(image.structuredContent.width, 1)
    assert.equal(image.structuredContent.height, 1)
    assert.equal(image.content[0].type, 'image')
    assert.equal(image.structuredContent.data, undefined)
  })
})

void test('notification output matches its advertised schema without sending a notification', async () => {
  const server = new McpServer({ name: 'notify-schema-test', version: '1.0.0' })
  const notifier = createDesktopNotifier(
    async () => '',
    'win32',
    async () => undefined
  )
  createNotifyTool(notifier).register(server)
  const client = new Client({ name: 'notify-schema-client', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    await client.listTools()
    const result = await client.callTool({
      name: 'notify',
      arguments: { title: 'Build', message: 'Done' },
    })
    assert.notEqual(result.isError, true)
    assert.deepEqual(result.structuredContent, {
      notified: true,
      platform: 'Windows',
      title: 'Build',
      message: 'Done',
    })
  } finally {
    await client.close()
    await server.close()
  }
})

void test('extensions are opt-in and can run without core tools', async () => {
  await withClient('read_many', async (client, workspace) => {
    await writeFile(join(workspace, 'a.txt'), 'alpha')
    const tools = await client.listTools()
    assert.deepEqual(
      tools.tools.map((tool) => tool.name),
      ['read_many']
    )
    const result = await client.callTool({
      name: 'read_many',
      arguments: { files: [{ path: 'a.txt' }] },
    })
    assert.equal(result.content[0].type, 'text')
    assert.deepEqual(JSON.parse(result.content[0].text), {
      results: [
        {
          path: 'a.txt',
          content: 'alpha',
          start_line: 1,
          end_line: 1,
          total_lines: 1,
          truncated: false,
        },
      ],
    })
  })
})

void test('TOOLS_ENABLED registers read_image alongside core tools', async () => {
  await withClient('read,write,edit,bash,read_image', async (client) => {
    const tools = await client.listTools()
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      'bash',
      'edit',
      'read',
      'read_image',
      'write',
    ])
  })
})

const canonicalSkills = fileURLToPath(new URL('../../../.carry-source/skills/', import.meta.url))
async function sharedPrompt(name) {
  return (
    await readFile(join(canonicalSkills, 'carry-cognition', 'references', name), 'utf8')
  ).trimEnd()
}

void test('Carry exposes only the stateless stage tool with the enabled core tools', async () => {
  await withClient(
    'bash',
    async (client, workspace) => {
      const guidance = client.getInstructions()
      assert.ok(guidance.includes(await sharedPrompt('stage-c1.md')))
      assert.ok(guidance.includes(await sharedPrompt('memory-read.md')))
      assert.match(guidance, /carry-memory paths --no-project/)
      assert.match(guidance, /--host chatgpt/)
      assert.match(guidance, /carry-remember\/SKILL\.md/)
      assert.ok(guidance.includes(workspace.replaceAll('\\', '/')))
      const { tools } = await client.listTools()
      assert.deepEqual(tools.map((t) => t.name).sort(), ['bash', 'carry_step'])
      const step = tools.find((t) => t.name === 'carry_step')
      assert.deepEqual(step.inputSchema.properties.stage.enum, ['c2', 'c3', 'c4'])
      assert.deepEqual(step.inputSchema.required, ['stage'])
      assert.equal(step.inputSchema.additionalProperties, false)
      assert.equal(step.outputSchema, undefined)
      const call = async (stage) => {
        const result = await client.callTool({ name: 'carry_step', arguments: { stage } })
        assert.notEqual(result.isError, true, result.content?.[0]?.text)
        assert.equal(result.content.length, 1)
        assert.equal(result.content[0].type, 'text')
        assert.equal(result.structuredContent, undefined)
        assert.ok(result.content[0].text.includes(await sharedPrompt('stage-' + stage + '.md')))
        return result.content[0].text
      }
      assert.match(await call('c2'), /stage: "c3"/)
      assert.match(await call('c3'), /stage: "c4"/)
      assert.match(await call('c4'), /交付前对照用户最新有效要求/)
      assert.equal(await call('c2'), await call('c2'))
      for (const args of [
        {},
        { stage: 'c1' },
        { stage: 'c2', thought: 'obsolete' },
        { stage: 'unknown' },
      ]) {
        assert.equal((await client.callTool({ name: 'carry_step', arguments: args })).isError, true)
      }
      assert.deepEqual(await readdir(workspace), [])
    },
    undefined,
    undefined,
    { CARRY_ENABLED: 'true' }
  )
})

void test('Carry memory CLI runs through the MCP shell with explicit project scope and durable receipts', async () => {
  const cli = fileURLToPath(
    new URL('../../../.carry-source/code/carry-memory-cli/bin/carry-memory.mjs', import.meta.url)
  )
  const quote = (value) =>
    process.platform === 'win32'
      ? "'" + value.replaceAll("'", "''") + "'"
      : "'" + value.replaceAll("'", "'\"'\"'") + "'"
  const shell = (args) =>
    (process.platform === 'win32' ? '& ' : '') +
    [process.execPath, cli, ...args].map(quote).join(' ')
  await withClient(
    'bash',
    async (client, workspace) => {
      const actual = join(workspace, 'actual-project')
      const root = join(workspace, 'memory-test')
      await mkdir(actual)
      const call = async (...args) => {
        const response = await client.callTool({
          name: 'bash',
          arguments: { command: shell(args) },
        })
        assert.notEqual(response.isError, true, response.content?.[0]?.text)
        assert.equal(response.structuredContent.exit_code, 0, response.structuredContent.stderr)
        return response.structuredContent.stdout.trim()
      }
      const paths = JSON.parse(
        await call('paths', '--workspace', actual, '--brain-root', root, '--json')
      )
      const global = JSON.parse(await call('paths', '--no-project', '--brain-root', root, '--json'))
      assert.equal(paths.globalCore, global.globalCore)
      assert.equal(global.projectCore, null)
      assert.notEqual(paths.projectCore, null)
      assert.notEqual(paths.workspace, workspace)
      const accepted = await call(
        'explicit',
        'isolated project fixture',
        '--workspace',
        actual,
        '--host',
        'chatgpt',
        '--brain-root',
        root
      )
      assert.match(accepted, /queued; not yet saved/)
      const id = accepted.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)[0]
      const receipt = JSON.parse(await call('status', id, '--brain-root', root, '--json'))
      assert.equal(receipt.state, 'queued')
      const submitted = JSON.parse(await readFile(join(root, 'submissions', id + '.json'), 'utf8'))
      assert.equal(submitted.workspace, paths.workspace)
      assert.equal(submitted.workspaceId, paths.workspaceId)
      assert.equal(submitted.host, 'chatgpt')
      assert.equal(submitted.text, 'isolated project fixture')
      await assert.rejects(readFile(paths.projectCore), { code: 'ENOENT' })
    },
    undefined,
    undefined,
    { CARRY_ENABLED: 'true' }
  )
})

void test('Carry stages remain available after reconnect, without a server-side phase record', async () => {
  let first
  await withClient(
    'bash',
    async (client) => {
      first = (await client.callTool({ name: 'carry_step', arguments: { stage: 'c4' } })).content[0]
        .text
    },
    undefined,
    undefined,
    { CARRY_ENABLED: 'true' }
  )
  await withClient(
    'bash',
    async (client) => {
      const result = await client.callTool({ name: 'carry_step', arguments: { stage: 'c4' } })
      assert.notEqual(result.isError, true)
      assert.equal(result.content[0].text, first)
    },
    undefined,
    undefined,
    { CARRY_ENABLED: 'true' }
  )
})

void test('Carry startup rejects missing resources, disabled bash, and invalid configuration', async () => {
  await assert.rejects(
    withClient(
      'bash',
      async () => {},
      undefined,
      undefined,
      (workspace) => ({ CARRY_ENABLED: 'true', CARRY_SKILLS_ROOT: join(workspace, 'missing') })
    )
  )
  await assert.rejects(
    withClient('read', async () => {}, undefined, undefined, { CARRY_ENABLED: 'true' })
  )
  await assert.rejects(
    withClient('bash', async () => {}, undefined, undefined, { CARRY_ENABLED: 'maybe' })
  )
})

void test('Carry and notify guidance compose while ordinary tool selection is retained', async () => {
  await withClient(
    'bash,notify',
    async (client) => {
      assert.match(client.getInstructions(), /C1/)
      assert.match(client.getInstructions(), /call the notify tool exactly once/)
      assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
        'bash',
        'carry_step',
        'notify',
      ])
    },
    undefined,
    undefined,
    { CARRY_ENABLED: 'true' }
  )
})

void test('an empty allowlist exposes no tools and unknown names fail before startup', async () => {
  await withClient('', async (client) => {
    await assert.rejects(client.listTools(), /Method not found/)
  })
  assert.throws(
    () => parseEnabledToolNames('unknown', ['read'], ['notify']),
    /Unknown tool name\(s\) in TOOLS_ENABLED: unknown/
  )
})

void test('Windows notifier reads an external PowerShell script source', async () => {
  const calls = []
  const notifier = createDesktopNotifier(
    async () => '$title = $env:MCP_NOTIFY_TITLE',
    'win32',
    async (command) => calls.push(command)
  )
  await notifier.notify({ title: 'Build', message: 'Done' })
  assert.equal(calls[0].command, 'powershell.exe')
  assert.equal(calls[0].env.MCP_NOTIFY_TITLE, 'Build')
  const script = Buffer.from(calls[0].args.at(-1), 'base64').toString('utf16le')
  assert.match(script, /MCP_NOTIFY_TITLE/)
})
