import type { McpToolDefinition } from './tools/tool-types.js';

export interface AionPluginPermission {
  readonly name: string;
  readonly reason: string;
}

export interface AionSkillDescriptor {
  readonly id: string;
  readonly description: string;
  readonly tags: readonly string[];
}

export interface AionRecipeDescriptor {
  readonly name: string;
  readonly steps: readonly string[];
}

export interface AionPlugin {
  readonly id: string;
  readonly version: string;
  readonly tools?: readonly McpToolDefinition[];
  readonly hooks?: readonly string[];
  readonly skills?: readonly AionSkillDescriptor[];
  readonly recipes?: readonly AionRecipeDescriptor[];
  readonly requiredPermissions?: readonly AionPluginPermission[];
}

/** @deprecated Use AionPluginPermission. Retained as a source compatibility alias. */
export type LnwjudPluginPermission = AionPluginPermission;
/** @deprecated Use AionSkillDescriptor. Retained as a source compatibility alias. */
export type LnwjudSkillDescriptor = AionSkillDescriptor;
/** @deprecated Use AionRecipeDescriptor. Retained as a source compatibility alias. */
export type LnwjudRecipeDescriptor = AionRecipeDescriptor;
/** @deprecated Use AionPlugin. Retained as a source compatibility alias. */
export type LnwjudPlugin = AionPlugin;
