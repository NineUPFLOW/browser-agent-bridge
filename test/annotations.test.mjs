/**
 * Hosts and directories read the four MCP hints to decide whether to warn before
 * a call. OpenAI's directory rejects a server where any tool omits one, and a
 * read-only tool marked destructive trains the model to avoid it. So the rules
 * are tested, not just the presence of the fields.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  ANNOTATION_GROUPS
} from '../bridge/lib/tools.mjs';

const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

test('every tool carries all four hints as real booleans', () => {
  assert.ok(TOOL_DEFINITIONS.length >= 36, 'the catalog shrank unexpectedly');
  for (const tool of TOOL_DEFINITIONS) {
    assert.ok(tool.annotations, `${tool.name} has no annotations`);
    assert.deepEqual(Object.keys(tool.annotations).sort(), [...HINTS].sort(), `${tool.name} hint set`);
    for (const hint of HINTS) {
      assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name}.${hint} must be boolean`);
    }
  }
});

test('every tool is classified exactly once, so a new tool cannot slip through', () => {
  const { READ_ONLY, SAFE_WRITES, DESTRUCTIVE } = ANNOTATION_GROUPS;
  for (const name of TOOL_NAMES) {
    const buckets = [READ_ONLY, SAFE_WRITES, DESTRUCTIVE].filter((set) => set.has(name));
    assert.equal(buckets.length, 1, `${name} is in ${buckets.length} buckets`);
  }
  for (const set of [READ_ONLY, SAFE_WRITES, DESTRUCTIVE]) {
    for (const name of set) assert.ok(TOOL_NAMES.includes(name), `${name} is not a tool`);
  }
});

test('the hints do not contradict each other', () => {
  for (const tool of TOOL_DEFINITIONS) {
    const a = tool.annotations;
    if (a.readOnlyHint) assert.equal(a.destructiveHint, false, `${tool.name}: read-only cannot be destructive`);
    if (a.destructiveHint) assert.equal(a.readOnlyHint, false, `${tool.name}: destructive cannot be read-only`);
  }
});

test('reading is marked read-only, acting is not', () => {
  const byName = Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.name, t.annotations]));

  for (const name of ['status', 'tabs_context', 'read_page', 'get_page_text', 'find',
    'screenshot', 'zoom', 'page_logs', 'read_console_messages', 'read_network_requests',
    'downloads', 'workflow_list', 'schedule_list', 'memory_get']) {
    assert.equal(byName[name].readOnlyHint, true, `${name} should be read-only`);
  }

  // These can submit a form, buy something, close a tab or run code.
  for (const name of ['click', 'type', 'form_input', 'press_key', 'select_option',
    'computer', 'browser_batch', 'eval', 'javascript_tool', 'upload_file',
    'navigate', 'tab_close', 'tabs_close', 'tab_open', 'tabs_create',
    'workflow_save', 'workflow_run', 'workflow_delete', 'schedule_add',
    'schedule_remove', 'memory_set', 'memory_clear']) {
    assert.equal(byName[name].readOnlyHint, false, `${name} changes the page`);
    assert.equal(byName[name].destructiveHint, true, `${name} can destroy state`);
  }

  // Harmless writes: nothing is submitted, closed or deleted.
  for (const name of ['scroll', 'hover', 'wait_for', 'resize_window', 'tab_activate',
    'tabs_select', 'tab_group', 'notify', 'record', 'workflow_record']) {
    assert.equal(byName[name].readOnlyHint, false, `${name} writes`);
    assert.equal(byName[name].destructiveHint, false, `${name} destroys nothing`);
  }
});

test('every tool is named in a test', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const text = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('\n');
  for (const name of TOOL_NAMES) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(text), `${name} is never mentioned in a test`);
  }
});
