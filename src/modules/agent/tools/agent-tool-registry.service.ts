import { Injectable, Logger } from '@nestjs/common';
import { throwIfAborted } from '../../../common/cancellation.js';
import {
  assertToolSchema,
  invalidToolArguments,
} from './tool-arguments-validator.js';
import { toolErrorResult } from './tool-error-result.js';
import type {
  AgentTool,
  AgentToolContext,
  AgentToolDefinition,
  AgentToolResult,
} from '../interfaces/agent-tool.interface.js';

@Injectable()
export class AgentToolRegistryService {
  private readonly logger = new Logger(AgentToolRegistryService.name);
  private readonly tools = new Map<string, AgentTool>();

  register(tool: AgentTool): void {
    if (this.tools.has(tool.definition.name)) {
      throw new Error(`Agent tool already registered: ${tool.definition.name}`);
    }
    assertToolSchema(tool.definition.parameters);
    this.tools.set(tool.definition.name, tool);
  }

  getDefinitions(): AgentToolDefinition[] {
    return [...this.tools.values()].map((tool) => tool.definition);
  }

  isConcurrencySafe(name: string, args: unknown): boolean {
    try {
      const tool = this.tools.get(name);
      return (
        !!tool &&
        !invalidToolArguments(tool.definition, args) &&
        tool.isConcurrencySafe?.(args) === true
      );
    } catch {
      return false;
    }
  }

  async execute(
    name: string,
    args: unknown,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    throwIfAborted(context.signal);
    const tool = this.tools.get(name);
    if (!tool) {
      return toolErrorResult('UNKNOWN_TOOL', `未知工具：${name}`);
    }
    const invalid = invalidToolArguments(tool.definition, args);
    if (invalid) return invalid;

    try {
      const result = await tool.execute(args, context);
      throwIfAborted(context.signal);
      return result;
    } catch {
      throwIfAborted(context.signal);
      this.logger.error(`Agent tool failed: ${name}; code=UPSTREAM_ERROR`);
      return toolErrorResult('UPSTREAM_ERROR', '工具执行失败，请稍后再试。');
    }
  }
}
